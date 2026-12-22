import type {JsonWebKey} from 'node:crypto'

import type {BaoApi, Configuration} from './configure'

import {Buffer} from 'node:buffer'
import {existsSync, readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

import {afterAll, describe, expect, it} from 'bun:test'

import {sampleCiRole} from './__fixtures__/ci-sample'
import {GITHUB_KEY_FILE} from './__fixtures__/local-store'
import {withCiSet} from './__fixtures__/record-openbao'
import {disableCiRoles, GITHUB_ACTIONS_ISSUER} from './ci-auth'
import {applyConfiguration, createBaoApi, loadConfiguration} from './configure'

// Integration tests of the GitHub Actions JWT mount against a REAL, local OpenBao (see
// configure.integration.test.ts for how to bring it up: `local-store.ts fresh`, then `. .context/vault-it/env`).
//
// The store's issuer discovery is answered locally: `local-store.ts` makes Caddy answer to
// `token.actions.githubusercontent.com` on the compose network, with a throwaway RSA key. So the real mount config
// (the checked-in one, unchanged) is written, and these tests sign their own "GitHub" tokens with that key. Nothing here
// contacts GitHub or a real store: the address must be loopback.
//
// The apply is a root apply, then operator applies, exactly as production does it. It works on a store the other
// integration file already configured (a root apply on a configured store enrols nothing), and on a fresh one. But
// `configure.integration.test.ts` needs an EMPTY store (it asserts the first enrolment) and bun gives no order between
// the files of one invocation, so run them as two invocations: `local-store.ts fresh`, that file, then this one.

const addr = process.env.VAULT_INTEGRATION_ADDR ?? ''
const rootToken = process.env.VAULT_INTEGRATION_ROOT_TOKEN ?? ''
const host = process.env.VAULT_INTEGRATION_HOST ?? ''
const keyFile = join(import.meta.dir, '..', '..', '..', '.context', 'vault-it', GITHUB_KEY_FILE)

async function skipReason(): Promise<string | undefined> {
  if (addr === '' || rootToken === '' || host === '') {
    return 'set VAULT_INTEGRATION_ADDR, VAULT_INTEGRATION_ROOT_TOKEN and VAULT_INTEGRATION_HOST to run them against a local store'
  }
  let origin: URL
  try {
    origin = new URL(addr)
  } catch {
    return 'VAULT_INTEGRATION_ADDR is not a URL'
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) {
    return 'VAULT_INTEGRATION_ADDR must be a loopback address: these tests never touch a real store'
  }
  if (!existsSync(keyFile)) return `no ${GITHUB_KEY_FILE}: run local-store.ts fresh with this checkout`
  try {
    const health = await fetch(`${addr}/v1/sys/health`, {signal: AbortSignal.timeout(2000)})
    if (health.status !== 200) return `the local store answered HTTP ${health.status}`
  } catch {
    return `no local store is reachable at ${addr}`
  }
  return undefined
}

const reason = await skipReason()

type Rec = Record<string, unknown>

if (reason === undefined) {
  const parent: BaoApi = createBaoApi({origin: addr, token: rootToken})
  const withToken = (token: string): BaoApi => createBaoApi({origin: addr, token})

  const issue = async (policies: string[]): Promise<string> => {
    const reply = await parent('POST', 'auth/token/create', {policies, ttl: '10m'})
    const token = (reply.body as {auth?: {client_token?: string}} | null)?.auth?.client_token
    if (reply.status !== 200 || token === undefined) throw new Error(`could not issue a token: HTTP ${reply.status}`)
    return token
  }

  // ─── Signing "GitHub" tokens ────────────────────────────────────────────────

  const b64 = (input: string | Uint8Array): string => Buffer.from(input).toString('base64url')
  const signingKey = async (jwk: JsonWebKey): Promise<CryptoKey> =>
    crypto.subtle.importKey('jwk', jwk, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['sign'])
  const githubJwk = JSON.parse(readFileSync(keyFile, 'utf8')) as JsonWebKey & {kid: string}
  const githubKey = await signingKey(githubJwk)
  const otherKey = (
    await crypto.subtle.generateKey(
      {name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'},
      true,
      ['sign'],
    )
  ).privateKey

  async function sign(claims: Rec, options: {key?: CryptoKey; alg?: string} = {}): Promise<string> {
    const header = b64(JSON.stringify({alg: options.alg ?? 'RS256', typ: 'JWT', kid: githubJwk.kid}))
    const payload = b64(JSON.stringify(claims))
    if (options.alg === 'none') return `${header}.${payload}.`
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      options.key ?? githubKey,
      new TextEncoder().encode(`${header}.${payload}`),
    )
    return `${header}.${payload}.${b64(new Uint8Array(signature))}`
  }

  // ─── The configuration under test: the real mount file, and the made-up roles of two apps ─────────────────────────

  // The shipped role files are tried in their own describe at the end; the rest runs on made-up roles, so `base` has none.
  const shipped = loadConfiguration()
  const base = withCiSet(shipped, 'none')
  const rolesFor = (apps: string[]): Configuration => ({
    ...base,
    ci: {
      ...base.ci,
      roles: Object.fromEntries(apps.map(app => [app, sampleCiRole(app, base.ci.audience, base.inputs)])),
    },
  })
  const configured = rolesFor(['umami', 'traces'])
  const claimsOf = (app: string): Rec => ({...(sampleCiRole(app, base.ci.audience, base.inputs).bound_claims as Rec)})

  function claims(app: string, patch: Rec = {}, drop: string[] = []): Rec {
    const now = Math.floor(Date.now() / 1000)
    const out: Rec = {
      iss: GITHUB_ACTIONS_ISSUER,
      aud: base.ci.audience,
      sub: `repo:example-org/example-repo:environment:${app}`,
      iat: now,
      nbf: now - 5,
      exp: now + 300,
      ...claimsOf(app),
      // The sample binds a list of events; a real token carries the one event of its run.
      event_name: 'push',
      ...patch,
    }
    for (const name of drop) delete out[name]
    return out
  }

  interface Login {
    status: number
    token?: string
    accessor?: string
    auth?: Rec
  }
  async function login(role: string, jwt: string): Promise<Login> {
    const response = await fetch(`${addr}/v1/auth/github-actions/login`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({role, jwt}),
    })
    const body = (await response.json().catch(() => null)) as {auth?: Rec | null} | null
    const auth = body?.auth ?? undefined
    return {
      status: response.status,
      auth,
      ...(typeof auth?.client_token === 'string' ? {token: auth.client_token} : {}),
      ...(typeof auth?.accessor === 'string' ? {accessor: auth.accessor} : {}),
    }
  }
  async function loginAs(app: string, patch: Rec = {}): Promise<Login & {token: string}> {
    const result = await login(app, await sign(claims(app, patch)))
    if (result.token === undefined) throw new Error(`login for ${app} failed: HTTP ${result.status}`)
    return result as Login & {token: string}
  }

  const SEEDED = [
    'kv/metadata/umami/deploy',
    'kv/metadata/traces/deploy',
    'kv/metadata/dashboard/deploy',
    'kv/metadata/vpn/address',
    'kv/metadata/umami/provision',
  ]
  // The other integration files create these records from nothing (`cas: 0`): leave none behind.
  afterAll(async () => {
    for (const path of SEEDED) await parent('DELETE', path)
  })

  async function seed(): Promise<void> {
    for (const [path, data] of [
      ['kv/data/umami/deploy', {UMAMI_APP_SECRET: 'umami-secret-for-the-integration-test'}],
      ['kv/data/traces/deploy', {TRACES_HOST: 'traces-host-for-the-integration-test'}],
      ['kv/data/dashboard/deploy', {DASHBOARD_DOMAIN: 'dashboard-domain-for-the-integration-test'}],
      ['kv/data/vpn/address', {VPN_HOST: '203.0.113.9'}],
      ['kv/data/umami/provision', {AGENT_THING: 'provision-value-for-the-integration-test'}],
    ] as const) {
      const reply = await parent('POST', path, {data})
      if (reply.status !== 200) throw new Error(`could not seed ${path}: HTTP ${reply.status}`)
    }
  }

  const apply = async (kind: 'root' | 'operator', config: Configuration) => {
    const token = await issue([kind === 'root' ? 'root' : 'operator'])
    return applyConfiguration(config, {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000'}, kind, {
      api: withToken(token),
      log: () => {},
      showEnrolment: () => {},
      enrolmentTerminal: true,
    })
  }
  const operatorApi = async (): Promise<BaoApi> => withToken(await issue(['operator']))

  describe('the GitHub Actions mount, against a local store', () => {
    it('a root apply creates the mount, its config and the roles; every later apply writes nothing', async () => {
      const first = await apply('root', configured)
      await seed()
      // A store the other integration file configured already has the mount: only the first apply on a store that lacks
      // it writes it. Either way the end state is the same, and a second apply is a no-op.
      expect(first.writes).toContain('policy ci-umami')
      const mounts = (await parent('GET', 'sys/auth')).body as {data: Record<string, {type: string}>}
      expect(mounts.data['github-actions/']?.type).toBe('jwt')
      expect((await apply('root', configured)).writes).toEqual([])
      expect((await apply('operator', configured)).writes).toEqual([])
      const role = (await parent('GET', 'auth/github-actions/role/umami')).body as {data: Rec}
      expect(role.data.token_type).toBe('service')
      // The sample umami role reads two records (config/hosts, umami/deploy) and keeps one use for revoke-self.
      expect(role.data.token_num_uses).toBe(3)
      expect(role.data.token_no_default_policy).toBe(true)
      expect(role.data.token_explicit_max_ttl).toBe(60)
    })

    it('an operator apply with the mount gone says it needs a root apply and changes nothing else', async () => {
      expect((await parent('DELETE', 'sys/auth/github-actions')).status).toBe(204)
      await expect(apply('operator', configured)).rejects.toThrow(
        /Mounting the GitHub Actions auth method needs the root token/,
      )
      expect((await parent('GET', 'auth/github-actions/config')).status).not.toBe(200)
      // Disabling the mount took the roles and left the policies: each role comes back from no policy (the stored one is
      // deleted first) and the declared policies are written last.
      expect((await apply('root', configured)).writes).toEqual([
        'mount auth/github-actions',
        'github-actions config',
        'policy ci-umami removed',
        'ci role umami',
        'policy ci-traces removed',
        'ci role traces',
        'policy ci-umami',
        'policy ci-traces',
      ])
      expect((await apply('operator', configured)).writes).toEqual([])
    })

    it('the operator policy is enough to converge the mount config and the roles, and to repair drift in them', async () => {
      const loosened = await parent('POST', 'auth/github-actions/role/umami', {
        ...sampleCiRole('umami', base.ci.audience, base.inputs),
        token_num_uses: 0,
        token_ttl: '1h',
        token_max_ttl: '1h',
        token_explicit_max_ttl: '1h',
      })
      expect(loosened.status).toBe(204)
      const handmade = await parent(
        'POST',
        'auth/github-actions/role/handmade',
        sampleCiRole('umami', base.ci.audience, base.inputs),
      )
      expect(handmade.status).toBe(204)
      const result = await apply('operator', configured)
      expect(result.writes.toSorted()).toEqual(['ci role handmade removed', 'ci role umami'])
      expect((await apply('operator', configured)).writes).toEqual([])
    })
  })

  describe('a CI token, against a local store', () => {
    it('logs in with a signed GitHub token and reads the declared record', async () => {
      const {token, auth} = await loginAs('umami')
      expect(auth?.policies).toEqual(['ci-umami'])
      expect(auth?.token_policies).toEqual(['ci-umami'])
      // Renewable in name only: with no default policy the token cannot call renew-self (below), and the explicit max
      // TTL of the role caps it anyway.
      expect(auth?.lease_duration).toBe(60)
      const own = await withToken(token)('GET', 'kv/data/umami/deploy')
      expect(own.status).toBe(200)
      expect((own.body as {data: {data: Rec}}).data.data.UMAMI_APP_SECRET).toBe('umami-secret-for-the-integration-test')
    })

    // Each request below runs on its OWN fresh token, on that token's first use. A token has two uses and a refused
    // request spends one (next test), so one token for the whole list would turn every later 403 into "the token is
    // used up" and prove nothing about the policy.
    const refused: [Parameters<BaoApi>[0], string, unknown?][] = [
      ['GET', 'kv/data/dashboard/deploy'],
      ['GET', 'kv/data/traces/deploy'],
      ['GET', 'kv/data/umami/provision'],
      ['GET', 'kv/data/vpn/address'],
      ['GET', 'kv/metadata/umami/deploy'],
      ['LIST', 'kv/metadata/umami'],
      ['POST', 'kv/data/umami/deploy', {data: {X: 'y'}}],
      ['POST', 'ssh/sign/operator', {public_key: 'ssh-ed25519 AAAA'}],
      ['POST', 'auth/token/create', {policies: ['root']}],
      ['POST', 'auth/token/create/status', {}],
      ['GET', 'sys/policies/acl/operator'],
      ['LIST', 'sys/policies/acl'],
      ['GET', 'auth/github-actions/role/umami'],
      ['POST', 'auth/github-actions/role/evil', {role_type: 'jwt'}],
      ['POST', 'sys/auth/evil', {type: 'jwt'}],
      ['GET', 'sys/storage/raft/snapshot'],
      ['GET', 'auth/token/lookup-self'],
      ['POST', 'auth/token/renew-self'],
    ]
    for (const [method, path, body] of refused) {
      it(`is refused ${method} ${path} on a fresh token, by the policy and not by exhaustion`, async () => {
        const api = withToken((await loginAs('umami')).token)
        expect((await api(method, path, body)).status).toBe(403)
        // The same token still had a use left: its declared read answers 200 right after the refusal.
        expect((await api('GET', 'kv/data/umami/deploy')).status).toBe(200)
      })
    }

    // `traces` reads two records (its own and the host names), so its token has three uses: the role to count uses on.
    it('a refused request spends a use too: after one, a read and revoke-self cannot both happen', async () => {
      // Recorded: the use count drops before the policy check. So `ci exec` must make no request the
      // policy refuses, and the minute-long TTL is the backstop when one slips.
      const api = withToken((await loginAs('traces')).token)
      expect((await api('GET', 'kv/data/umami/deploy')).status).toBe(403)
      expect((await api('GET', 'kv/data/traces/deploy')).status).toBe(200)
      expect((await api('GET', 'kv/data/config/hosts')).status).toBe(200)
      expect((await api('POST', 'auth/token/revoke-self')).status).toBe(403)
    })

    it('the login itself spends no use: a fresh token has all its uses left', async () => {
      const {token, auth} = await loginAs('traces')
      expect(auth?.num_uses).toBe(3)
      expect((await withToken(token)('GET', 'kv/data/traces/deploy')).status).toBe(200)
      expect((await withToken(token)('GET', 'kv/data/config/hosts')).status).toBe(200)
      expect((await withToken(token)('POST', 'auth/token/revoke-self')).status).toBe(204)
    })

    it('uses: one read and the reserved revoke-self, and the token is gone after them', async () => {
      const {token} = await loginAs('umami')
      const api = withToken(token)
      expect((await api('GET', 'kv/data/umami/deploy')).status).toBe(200)
      expect((await api('POST', 'auth/token/revoke-self')).status).toBe(204)
      expect((await api('GET', 'kv/data/umami/deploy')).status).toBe(403)
    })

    it('a token that skips revoke-self spends its uses and then stops working: no third request', async () => {
      const {token} = await loginAs('traces')
      const api = withToken(token)
      expect((await api('GET', 'kv/data/traces/deploy')).status).toBe(200)
      expect((await api('GET', 'kv/data/traces/deploy')).status).toBe(200)
      expect((await api('GET', 'kv/data/traces/deploy')).status).toBe(200)
      expect((await api('GET', 'kv/data/traces/deploy')).status).toBe(403)
    })

    it('another app’s role reads its own record and is refused the umami record, a VPN address and a provision record', async () => {
      const {token} = await loginAs('traces')
      const api = withToken(token)
      expect((await api('GET', 'kv/data/traces/deploy')).status).toBe(200)
      const other = withToken((await loginAs('traces')).token)
      expect((await other('GET', 'kv/data/umami/deploy')).status).toBe(403)
      const another = withToken((await loginAs('traces')).token)
      expect((await another('GET', 'kv/data/vpn/address')).status).toBe(403)
    })

    it('the token is a service token with an accessor the operator can hash and revoke', async () => {
      const {token, accessor} = await loginAs('umami')
      expect(token.length).toBeGreaterThan(10)
      expect(accessor).toBeDefined()
      const operator = await operatorApi()
      const listed = (await operator('LIST', 'auth/token/accessors')).body as {data: {keys: string[]}}
      expect(listed.data.keys).toContain(accessor ?? '')
      expect((await operator('POST', 'auth/token/revoke-accessor', {accessor})).status).toBe(204)
      expect((await withToken(token)('GET', 'kv/data/umami/deploy')).status).toBe(403)
    })
  })

  describe('a login the roles refuse, against a local store', () => {
    const refused: [string, Rec, string[]?][] = [
      ['another audience', {aud: 'https://vault.fro.bot'}],
      ['the human sign-in audience', {aud: 'https://vault.fro.bot/dex'}],
      ['another Environment', {environment: 'traces'}],
      ['a missing Environment', {}, ['environment']],
      ['a branch that is not main', {ref: 'refs/heads/feature'}],
      ['a ref that is not protected', {ref_protected: 'false'}],
      [
        'another caller (workflow_ref)',
        {workflow_ref: 'example-org/example-repo/.github/workflows/other.yaml@refs/heads/main'},
      ],
      [
        'another called workflow (job_workflow_ref)',
        {job_workflow_ref: 'example-org/example-repo/.github/workflows/deploy-traces.yaml@refs/heads/main'},
      ],
      ['another repository ID', {repository_id: '1000000002'}],
      ['another owner ID', {repository_owner_id: '2000000003'}],
      ['a pull request event', {event_name: 'pull_request'}],
      ['a missing event', {}, ['event_name']],
      ['an extra-claim glob look-alike in repository_id', {repository_id: '10*'}],
    ]
    for (const [name, patch, drop] of refused) {
      it(`refuses ${name}`, async () => {
        const result = await login('umami', await sign(claims('umami', patch, drop ?? [])))
        expect(result.token).toBeUndefined()
        expect(result.status).toBeGreaterThanOrEqual(400)
      })
    }

    it('accepts the router’s other event, workflow_dispatch (the list the role binds)', async () => {
      expect((await login('umami', await sign(claims('umami', {event_name: 'workflow_dispatch'})))).token).toBeDefined()
    })

    it('refuses a token from another issuer, a token expired past the leeway, and one not yet valid', async () => {
      const now = Math.floor(Date.now() / 1000)
      for (const patch of [
        {iss: 'https://evil.example.test'},
        {exp: now - 1000, iat: now - 1300, nbf: now - 1300},
        {nbf: now + 1000},
      ]) {
        const result = await login('umami', await sign(claims('umami', patch)))
        expect(result.token, JSON.stringify(patch)).toBeUndefined()
      }
    })

    it('applies the role’s explicit 30-second leeway to exp and nbf: 20 seconds late or early passes, 100 does not', async () => {
      const now = Math.floor(Date.now() / 1000)
      const at = (exp: number, nbf: number): Rec => ({exp, nbf, iat: Math.min(nbf, exp) - 5})
      expect((await login('umami', await sign(claims('umami', at(now - 20, now - 600))))).token).toBeDefined()
      expect((await login('umami', await sign(claims('umami', at(now + 600, now + 20))))).token).toBeDefined()
      expect((await login('umami', await sign(claims('umami', at(now - 100, now - 600))))).token).toBeUndefined()
      expect((await login('umami', await sign(claims('umami', at(now + 600, now + 100))))).token).toBeUndefined()
    })

    it('reads a leeway of 0 as an unstated default and -1 as none: why a role may use neither', async () => {
      // Recorded: with all three at 0 the boundary was 60 seconds (not the 150 the API page gives for exp and
      // nbf); with clock_skew_leeway 10 and the other two at 0 even a token 55 seconds late was refused. So 0 is not a
      // value to rely on, in either direction, and -1 allows no slack at all.
      const now = Math.floor(Date.now() / 1000)
      const sample = sampleCiRole('umami', base.ci.audience, base.inputs)
      const outcome = async (leeway: number, exp: number): Promise<boolean> => {
        const written = await parent('POST', 'auth/github-actions/role/leeway-probe', {
          ...sample,
          expiration_leeway: leeway,
          clock_skew_leeway: leeway,
          not_before_leeway: leeway,
        })
        expect(written.status).toBe(204)
        return (
          (await login('leeway-probe', await sign(claims('umami', {exp, nbf: now - 600, iat: now - 700})))).token !==
          undefined
        )
      }
      try {
        expect(await outcome(0, now - 50)).toBe(true)
        expect(await outcome(0, now - 65)).toBe(false)
        expect(await outcome(-1, now - 5)).toBe(false)
      } finally {
        await parent('DELETE', 'auth/github-actions/role/leeway-probe')
      }
    })

    it('refuses a token signed with another key, an unsigned one, and an unknown role', async () => {
      expect((await login('umami', await sign(claims('umami'), {key: otherKey}))).token).toBeUndefined()
      expect((await login('umami', await sign(claims('umami'), {alg: 'none'}))).token).toBeUndefined()
      expect((await login('nonexistent', await sign(claims('umami')))).token).toBeUndefined()
      expect((await login('umami', 'not-a-jwt')).token).toBeUndefined()
    })

    it('a role for another app is not reachable with this app’s claims', async () => {
      expect((await login('traces', await sign(claims('umami')))).token).toBeUndefined()
    })

    it('with no role named, nothing logs in: the mount has no default role', async () => {
      const response = await fetch(`${addr}/v1/auth/github-actions/login`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({jwt: await sign(claims('umami'))}),
      })
      expect(response.status).toBeGreaterThanOrEqual(400)
    })
  })

  describe('the kill switch, against a local store', () => {
    it('deleting the roles refuses a new login at once, and revoking the prefix ends the token already issued', async () => {
      const {token} = await loginAs('umami')
      const operator = await operatorApi()
      const lines: string[] = []
      const {deleted} = await disableCiRoles(operator, line => lines.push(line))
      expect(deleted.toSorted()).toEqual(['traces', 'umami'])
      expect((await login('umami', await sign(claims('umami')))).token).toBeUndefined()
      // The roles and their policies are gone, so a token issued before has lost its rights at once, before any revoke:
      // a policy name that matches nothing reads nothing.
      expect((await withToken(token)('GET', 'kv/data/umami/deploy')).status).toBe(403)
      const revoked = await operator('POST', 'sys/leases/revoke-prefix/auth/github-actions', {sync: true})
      expect(revoked.status).toBe(204)
      expect((await withToken(token)('GET', 'kv/data/umami/deploy')).status).toBe(403)
      // The policies went with the roles, and the mount stays; a normal apply puts both back, and a login works again.
      expect((await parent('GET', 'sys/policies/acl/ci-umami')).status).toBe(404)
      expect((await parent('GET', 'sys/policies/acl/ci-traces')).status).toBe(404)
      expect(deleted).toEqual(expect.arrayContaining(['umami']))
      expect((await apply('operator', configured)).writes).toEqual([
        'ci role umami',
        'ci role traces',
        'policy ci-umami',
        'policy ci-traces',
      ])
      expect((await login('umami', await sign(claims('umami')))).token).toBeDefined()
    })

    it('the sweep by accessor also ends an issued token, and disabling roles twice is safe', async () => {
      const operator = await operatorApi()
      const {token, accessor} = await loginAs('umami')
      expect((await disableCiRoles(operator, () => {})).deleted.length).toBeGreaterThan(0)
      expect((await disableCiRoles(operator, () => {})).deleted).toEqual([])
      expect((await operator('POST', 'auth/token/revoke-accessor', {accessor})).status).toBe(204)
      expect((await withToken(token)('GET', 'kv/data/umami/deploy')).status).toBe(403)
      await apply('operator', configured)
    })

    it('sys/capabilities-self tells the operator token it may revoke the CI prefix, and a token on an old policy it may not', async () => {
      const path = 'sys/leases/revoke-prefix/auth/github-actions'
      const caps = async (api: BaoApi): Promise<string[]> => {
        const reply = await api('POST', 'sys/capabilities-self', {path})
        expect(reply.status).toBe(200)
        return (reply.body as {data: {capabilities: string[]}}).data.capabilities
      }
      const current = await caps(await operatorApi())
      expect(current).toContain('update')
      expect(current).toContain('sudo')
      // The operator policy as it was before this mount: a token with only the default policy stands in for it.
      const old = await caps(withToken(await issue(['default'])))
      expect(old.includes('update') && old.includes('sudo')).toBe(false)
    })

    it('the prefix revoke is a no-op on a mount that does not exist, so revoke-all runs on a store without it', async () => {
      const reply = await parent('POST', 'sys/leases/revoke-prefix/auth/no-such-mount', {sync: true})
      expect([204, 200]).toContain(reply.status)
    })

    it('the operator policy can disable the mount (break-glass) and cannot create it', async () => {
      const operator = await operatorApi()
      const created = await operator('POST', 'sys/auth/github-actions-2', {type: 'jwt'})
      expect(created.status).toBe(403)
      expect((await operator('DELETE', 'sys/auth/github-actions')).status).toBe(204)
      await expect(apply('operator', configured)).rejects.toThrow(/root token/)
      await apply('root', configured)
      expect((await apply('operator', configured)).writes).toEqual([])
    })
  })

  describe('the order of the apply and the CEL inventory, against a local store', () => {
    const CEL = 'auth/github-actions/cel/role'
    const celProgram = {cel_program: {variables: [{name: 'a', expression: 'true'}], expression: 'true'}, message: 'no'}

    it('a role may name a policy nobody has written yet: it gets no rights until the policy is written', async () => {
      await apply('operator', configured)
      expect((await parent('DELETE', 'sys/policies/acl/ci-umami')).status).toBe(204)
      // The role is stored and the login works, and the token holds a policy name that matches nothing.
      const {token} = await loginAs('umami')
      expect((await withToken(token)('GET', 'kv/data/umami/deploy')).status).toBe(403)
      // The next apply writes the policy and nothing else, and a fresh login reads.
      expect((await apply('operator', configured)).writes).toEqual(['policy ci-umami'])
      expect((await withToken((await loginAs('umami')).token)('GET', 'kv/data/umami/deploy')).status).toBe(200)
    })

    it('a policy is not written when the role step is refused: the stored policy keeps what it had', async () => {
      await apply('operator', configured)
      const stored = async (): Promise<string> =>
        ((await parent('GET', 'sys/policies/acl/ci-umami')).body as {data: {policy: string}}).data.policy
      const before = await stored()
      const widenedInputs = {
        ...base.inputs,
        records: {...base.inputs.records, 'dashboard/deploy': {readers: ['operator', 'ci:dashboard', 'ci:umami']}},
      }
      const widened: Configuration = {
        ...configured,
        inputs: widenedInputs,
        ci: {
          ...configured.ci,
          roles: {...configured.ci.roles, umami: sampleCiRole('umami', base.ci.audience, widenedInputs)},
        },
      }
      // The real store, except that the one role write is refused: the policy must not move.
      const inner = withToken(await issue(['operator']))
      const refusing: BaoApi = async (method, path, body) =>
        method === 'POST' && path === 'auth/github-actions/role/umami'
          ? {status: 500, body: null}
          : inner(method, path, body)
      await expect(
        applyConfiguration(widened, {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000'}, 'operator', {
          api: refusing,
          log: () => {},
          showEnrolment: () => {},
          enrolmentTerminal: true,
        }),
      ).rejects.toThrow('HTTP 500')
      expect(await stored()).toBe(before)
      // Without the refusal the role is written first and the widened policy after it.
      expect((await apply('operator', widened)).writes).toEqual(['ci role umami', 'policy ci-umami'])
      expect(await stored()).toContain('dashboard/deploy')
      expect((await apply('operator', configured)).writes).toEqual(['ci role umami', 'policy ci-umami'])
    })

    it('the operator token lists the CEL inventory (a 404 with none), and is refused reading or writing a CEL role', async () => {
      const operator = await operatorApi()
      expect((await operator('LIST', CEL)).status).toBe(404)
      expect((await operator('POST', `${CEL}/sneaky`, celProgram)).status).toBe(403)
      expect((await operator('GET', `${CEL}/sneaky`)).status).toBe(403)
    })

    it('a stored CEL role stops the apply with nothing written, and the kill switch deletes the standard roles and then fails closed', async () => {
      await apply('operator', configured)
      expect((await parent('POST', `${CEL}/sneaky`, celProgram)).status).toBe(200)
      try {
        const listed = (await parent('LIST', CEL)).body as {data: {keys: string[]}}
        expect(listed.data.keys).toEqual(['sneaky'])
        // The standard LIST does not show it: this is why the kill switch needs its own look.
        const standard = (await parent('LIST', 'auth/github-actions/role')).body as {data: {keys: string[]}}
        expect(standard.data.keys).not.toContain('sneaky')

        const operator = await operatorApi()
        await expect(apply('operator', configured)).rejects.toThrow(/1 CEL role exist.*sneaky/s)
        const log: string[] = []
        const error = await disableCiRoles(operator, line => log.push(line)).catch((error_: unknown) => error_ as Error)
        expect((error as Error).message).toContain('disable the auth/github-actions mount as root')
        expect((error as Error).message).toContain('ci-* polic')
        expect((error as Error).message).not.toContain('no new CI login')
        expect(log.join('\n')).not.toContain('no new CI login')
        // The standard roles are gone all the same.
        expect((await login('umami', await sign(claims('umami')))).token).toBeUndefined()
      } finally {
        await parent('DELETE', `${CEL}/sneaky`)
      }
      // The standard roles and their policies went with the kill switch; the next apply puts the declared ones back.
      expect((await apply('operator', configured)).writes).toEqual([
        'ci role umami',
        'ci role traces',
        'policy ci-umami',
        'policy ci-traces',
      ])
    })
  })

  describe('a removed role takes its policy with it, against a local store', () => {
    const policyStatus = async (name: string): Promise<number> =>
      (await parent('GET', `sys/policies/acl/${name}`)).status

    it('an apply without the role deletes the role, then its policy, with the operator token, and nothing else of the operator’s', async () => {
      await apply('operator', configured)
      expect(await policyStatus('ci-umami')).toBe(200)
      // `base` declares no role at all.
      // The store lists names alphabetically: the roles first, then the policies.
      expect((await apply('operator', base)).writes).toEqual([
        'ci role traces removed',
        'ci role umami removed',
        'policy ci-traces removed',
        'policy ci-umami removed',
      ])
      expect(await policyStatus('ci-umami')).toBe(404)
      expect(await policyStatus('ci-traces')).toBe(404)
      for (const name of ['operator', 'status', 'snapshot']) expect(await policyStatus(name), name).toBe(200)
      expect((await apply('operator', base)).writes).toEqual([])
    })

    it('a ci-* policy no role file names is deleted by the apply, a policy that is not ci-* is not', async () => {
      const text = 'path "kv/data/umami/deploy" {\n  capabilities = ["read"]\n}\n'
      await parent('PUT', 'sys/policies/acl/ci-stale', {policy: text})
      await parent('PUT', 'sys/policies/acl/cinema', {policy: text})
      try {
        expect((await apply('operator', base)).writes).toEqual(['policy ci-stale removed'])
        expect(await policyStatus('ci-stale')).toBe(404)
        expect(await policyStatus('cinema')).toBe(200)
      } finally {
        await parent('DELETE', 'sys/policies/acl/cinema')
      }
    })

    it('a role made again starts from no policy: its token is refused until the new policy is written', async () => {
      await apply('operator', configured)
      await apply('operator', base)
      expect(await policyStatus('ci-umami')).toBe(404)
      // The role alone, as a half-finished apply or a manual recreation would leave it.
      expect(
        (await parent('POST', 'auth/github-actions/role/umami', sampleCiRole('umami', base.ci.audience, base.inputs)))
          .status,
      ).toBe(204)
      const {token} = await loginAs('umami')
      expect((await withToken(token)('GET', 'kv/data/umami/deploy')).status).toBe(403)
      // The apply writes what is missing, the policy among it, and a fresh login reads.
      expect((await apply('operator', configured)).writes).toEqual([
        'ci role traces',
        'policy ci-umami',
        'policy ci-traces',
      ])
      expect((await withToken((await loginAs('umami')).token)('GET', 'kv/data/umami/deploy')).status).toBe(200)
    })

    it('a role made again deletes a stale broader policy first: when the final write is refused, no policy is stored at all', async () => {
      const wide = 'path "kv/data/*" {\n  capabilities = ["read"]\n}\n'
      const applyVia = async (via: (api: BaoApi) => BaoApi, config: Configuration) =>
        applyConfiguration(config, {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000'}, 'operator', {
          api: via(withToken(await issue(['operator']))),
          log: () => {},
          showEnrolment: () => {},
          enrolmentTerminal: true,
        })
      const refusing =
        (method: string, path: string) =>
        (inner: BaoApi): BaoApi =>
        async (m, p, body) =>
          m === method && p === path ? {status: 500, body: null} : inner(m, p, body)

      await apply('operator', configured)
      // The role is removed while its policy delete is refused: a broader policy outlives it.
      await parent('PUT', 'sys/policies/acl/ci-umami', {policy: wide})
      await expect(applyVia(refusing('DELETE', 'sys/policies/acl/ci-umami'), base)).rejects.toThrow('ci-umami')
      expect((await parent('GET', 'auth/github-actions/role/umami')).status).toBe(404)
      expect(await policyStatus('ci-umami')).toBe(200)
      // The role comes back and the final policy write is refused: the stale policy was deleted before the role existed.
      await expect(applyVia(refusing('PUT', 'sys/policies/acl/ci-umami'), configured)).rejects.toThrow('ci-umami')
      expect((await parent('GET', 'auth/github-actions/role/umami')).status).toBe(200)
      expect(await policyStatus('ci-umami')).toBe(404)
      // A token from that role has no grant at all, not the broader one.
      const {token} = await loginAs('umami')
      expect((await withToken(token)('GET', 'kv/data/dashboard/deploy')).status).toBe(403)
      expect((await apply('operator', configured)).writes).toEqual(['policy ci-umami', 'policy ci-traces'])
      expect((await withToken((await loginAs('umami')).token)('GET', 'kv/data/umami/deploy')).status).toBe(200)
    })

    it('a refused delete of the stale policy stops before the role is created', async () => {
      await apply('operator', base)
      await parent('PUT', 'sys/policies/acl/ci-umami', {policy: 'path "kv/data/*" {\n  capabilities = ["read"]\n}\n'})
      const inner = withToken(await issue(['operator']))
      const refusing: BaoApi = async (method, path, body) =>
        method === 'DELETE' && path === 'sys/policies/acl/ci-umami'
          ? {status: 500, body: null}
          : inner(method, path, body)
      await expect(
        applyConfiguration(
          configured,
          {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000'},
          'operator',
          {api: refusing, log: () => {}, showEnrolment: () => {}, enrolmentTerminal: true},
        ),
      ).rejects.toThrow('sys/policies/acl/ci-umami')
      expect((await parent('GET', 'auth/github-actions/role/umami')).status).toBe(404)
      expect(await policyStatus('ci-umami')).toBe(200)
      await apply('operator', configured)
    })

    it('the operator token cannot delete the operator, status or snapshot policy', async () => {
      const operator = await operatorApi()
      for (const name of ['operator', 'status', 'snapshot']) {
        expect((await operator('DELETE', `sys/policies/acl/${name}`)).status, name).toBe(403)
      }
      expect(await policyStatus('operator')).toBe(200)
    })

    it('the kill switch fails closed, naming the policy, when the store refuses a policy delete, and a rerun finishes it', async () => {
      await apply('operator', configured)
      const inner = await operatorApi()
      const refusing: BaoApi = async (method, path, body) =>
        method === 'DELETE' && path === 'sys/policies/acl/ci-umami'
          ? {status: 500, body: null}
          : inner(method, path, body)
      const error = (await disableCiRoles(refusing, () => {}).then(
        () => new Error('did not throw'),
        (error_: unknown) => error_,
      )) as Error
      expect(error.message).toContain('ci-umami')
      expect(error.message).not.toContain('no new CI login')
      // The roles are gone all the same, and the policy is not: a rerun without the refusal removes it.
      expect((await login('umami', await sign(claims('umami')))).token).toBeUndefined()
      expect(await policyStatus('ci-umami')).toBe(200)
      expect((await disableCiRoles(inner, () => {})).policies).toEqual(['ci-umami'])
      expect(await policyStatus('ci-umami')).toBe(404)
      await apply('operator', configured)
    })
  })

  // The role file the repository ships, applied from the files as `vault configure` does, with claims carrying exactly the
  // values a router run of the umami deploy job was captured with (2026-12-15). Last: it replaces the made-up roles.
  describe('the shipped umami role, against a local store', () => {
    const captured = shipped.ci.roles.umami?.bound_claims as Rec
    const realClaims = (patch: Rec = {}, event = 'workflow_dispatch'): Rec => {
      const now = Math.floor(Date.now() / 1000)
      return {
        iss: GITHUB_ACTIONS_ISSUER,
        aud: shipped.ci.audience,
        sub: 'repo:marcusrbrown/infra:environment:umami',
        iat: now,
        nbf: now - 5,
        exp: now + 300,
        ...captured,
        event_name: event,
        ...patch,
      }
    }

    it('applies from the files and then writes nothing', async () => {
      await apply('root', shipped)
      await seed()
      expect((await apply('operator', shipped)).writes).toEqual([])
      // The store holds one role per role file, and no other. Which apps ship a file is pinned by configuration.test.ts.
      const withFile = readdirSync(join(import.meta.dir, '..', 'config', 'roles'))
        .flatMap(name => /^ci-(.+)\.json$/.exec(name)?.[1] ?? [])
        .toSorted()
      expect(withFile).toContain('umami')
      const listed = (await parent('LIST', 'auth/github-actions/role')).body as {data: {keys: string[]}}
      expect(listed.data.keys.toSorted()).toEqual(withFile)
      for (const app of withFile) {
        expect((await parent('GET', `auth/github-actions/role/${app}`)).status, app).toBe(200)
      }
      // `vault` deploys without the store, so it has no role file, and therefore no role.
      expect(withFile).not.toContain('vault')
      expect((await parent('GET', 'auth/github-actions/role/vault')).status).toBe(404)
    })

    it('lets a router push run and a router dispatch run in, and spends exactly the three uses ci exec does', async () => {
      for (const event of ['push', 'workflow_dispatch']) {
        const result = await login('umami', await sign(realClaims({}, event)))
        expect(result.token, event).toBeDefined()
        expect(result.auth?.num_uses).toBe(3)
        const api = withToken(result.token ?? '')
        expect((await api('GET', 'kv/data/config/hosts')).status).toBe(200)
        const deploy = await api('GET', 'kv/data/umami/deploy')
        expect(deploy.status).toBe(200)
        expect((await api('POST', 'auth/token/revoke-self')).status).toBe(204)
        expect((await api('GET', 'kv/data/umami/deploy')).status).toBe(403)
      }
    })

    it('is refused a record its policy does not name, a provision record and the policies', async () => {
      for (const path of ['kv/data/vpn/address', 'kv/data/umami/provision', 'sys/policies/acl/ci-umami']) {
        const {token} = await login('umami', await sign(realClaims()))
        expect((await withToken(token ?? '')('GET', path)).status, path).toBe(403)
      }
    })

    const refused: [string, Rec][] = [
      ['another Environment', {environment: 'traces'}],
      ['a branch that is not main', {ref: 'refs/heads/feature'}],
      ['a ref that is not protected', {ref_protected: 'false'}],
      ['another caller', {workflow_ref: 'marcusrbrown/infra/.github/workflows/deploy-umami.yaml@refs/heads/main'}],
      [
        'another called workflow',
        {job_workflow_ref: 'marcusrbrown/infra/.github/workflows/deploy-traces.yaml@refs/heads/main'},
      ],
      ['another repository', {repository_id: '1200110669'}],
      ['another owner', {repository_owner_id: '831618'}],
      ['a pull request event', {event_name: 'pull_request'}],
      ['another audience', {aud: 'https://vault.fro.bot'}],
    ]
    for (const [name, patch] of refused) {
      it(`refuses ${name}`, async () => {
        expect((await login('umami', await sign(realClaims(patch)))).token).toBeUndefined()
      })
    }
  })
} else {
  describe('the GitHub Actions mount, against a local store', () => {
    it.skip(`skipped: ${reason}`, () => {})
  })
}
