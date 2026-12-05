import type {Configuration, ConfigureDeps, ConfigureInputs, TokenKind} from './configure'

import {describe, expect, it} from 'bun:test'

import {FakeOpenBao, SECRET_SEED} from './__fixtures__/fake-openbao'
import {applyConfiguration, createBaoApi, loadConfiguration, runConfigure, validateConfiguration} from './configure'

const OIDC_SECRET = 'oidc-client-secret-for-tests-only-0000000000'

const config = (): Configuration => loadConfiguration()

interface Harness {
  fake: FakeOpenBao
  log: string[]
  shown: {seed: string; uri: string}[]
  deps: ConfigureDeps
}

function harness(options: {fake?: FakeOpenBao; terminal?: boolean} = {}): Harness {
  const fake = options.fake ?? new FakeOpenBao()
  const log: string[] = []
  const shown: {seed: string; uri: string}[] = []
  const deps: ConfigureDeps = {
    api: fake.api,
    log: line => log.push(line),
    showEnrolment: enrolment => shown.push(enrolment),
    enrolmentTerminal: options.terminal ?? true,
  }
  return {fake, log, shown, deps}
}

const inputs = (overrides: Partial<ConfigureInputs> = {}): ConfigureInputs => ({
  host: 'vault.example.test',
  oidcClientSecret: OIDC_SECRET,
  ...overrides,
})

async function apply(h: Harness, kind: TokenKind, extra: Partial<ConfigureInputs> = {}, cfg = config()) {
  h.fake.issue(kind)
  return applyConfiguration(cfg, inputs(extra), kind, h.deps)
}

/** A fully configured store, reached the way production reaches it: one root run. */
async function configured(): Promise<Harness> {
  const h = harness()
  await apply(h, 'root')
  h.fake.requests.length = 0
  h.log.length = 0
  h.shown.length = 0
  return h
}

describe('loadConfiguration', () => {
  it('reads the policies, roles and host names from apps/vault/config', () => {
    const loaded = config()
    expect(Object.keys(loaded.policies).toSorted()).toEqual(['operator', 'snapshot', 'status'])
    expect(loaded.policies.status).toContain('ssh/sign/status')
    expect(loaded.oidcRole.user_claim).toBe('/federated_claims/user_id')
    expect(loaded.hosts.VAULT_HOST).toBe('vault.fro.bot')
    expect(loaded.githubUserId).toMatch(/^\d+$/)
  })
})

describe('validateConfiguration: refused before any request', () => {
  const withRole = (patch: Record<string, unknown>): Configuration => {
    const base = config()
    return {...base, oidcRole: {...base.oidcRole, ...patch}}
  }

  it('rejects an OIDC role with no GitHub-ID binding', () => {
    for (const bound of [
      {},
      {'/federated_claims/connector_id': 'github'},
      {'/federated_claims/user_id': '831617'},
      {'/federated_claims/connector_id': 'github', '/federated_claims/user_id': 'marcusrbrown'},
      {'/federated_claims/connector_id': 'github', '/federated_claims/user_id': ''},
    ]) {
      expect(() => validateConfiguration(withRole({bound_claims: bound})), JSON.stringify(bound)).toThrow(
        /GitHub user ID|connector/,
      )
    }
  })

  it('rejects a role that reads the user from a flat claim, or not as a JSON pointer', () => {
    expect(() => validateConfiguration(withRole({user_claim: 'sub'}))).toThrow('user_claim')
    expect(() => validateConfiguration(withRole({user_claim_json_pointer: false}))).toThrow('user_claim')
  })

  it('rejects a role whose scopes include offline_access, which would make Dex keep a GitHub refresh token', () => {
    expect(() => validateConfiguration(withRole({oidc_scopes: ['federated:id', 'offline_access']}))).toThrow(
      'offline_access',
    )
  })

  it('rejects a role without the federated:id scope, without which the numeric ID never reaches the token', () => {
    expect(() => validateConfiguration(withRole({oidc_scopes: []}))).toThrow('federated:id')
  })

  it('rejects a status policy that has lost any of its denied parameters', () => {
    for (const name of ['critical_options', 'extensions', 'valid_principals', 'ttl', 'key_id']) {
      const base = config()
      const weakened = base.policies.status?.replace(new RegExp(String.raw`\s*"${name}"\s*=\s*\[\]`), '') ?? ''
      expect(weakened, name).not.toBe(base.policies.status)
      expect(() => validateConfiguration({...base, policies: {...base.policies, status: weakened}}), name).toThrow(name)
    }
  })

  it('rejects host names that are not DNS names (an IP address, a key that is VPN_HOST)', () => {
    const base = config()
    expect(() => validateConfiguration({...base, hosts: {...base.hosts, GATEWAY_HOST: '203.0.113.7'}})).toThrow(
      'GATEWAY_HOST',
    )
    expect(() => validateConfiguration({...base, hosts: {...base.hosts, VPN_HOST: 'vpn.example.test'}})).toThrow(
      'VPN_HOST',
    )
  })

  it('accepts the checked-in configuration', () => {
    expect(() => validateConfiguration(config())).not.toThrow()
  })
})

describe('applyConfiguration: the first run, with the init root token', () => {
  it('applies everything on a fresh store, enrols the operator once, and revokes the root token', async () => {
    const h = harness()
    const result = await apply(h, 'root')

    expect(h.fake.authMounts.get('oidc/')?.type).toBe('oidc')
    expect(h.fake.mounts.get('ssh/')?.type).toBe('ssh')
    expect(h.fake.mounts.get('kv/')).toMatchObject({type: 'kv', options: {version: '2'}})
    expect([...h.fake.policies.keys()].toSorted()).toEqual(['operator', 'snapshot', 'status'])
    expect(h.fake.oidcConfig).toMatchObject({
      oidc_discovery_url: 'https://vault.example.test/dex',
      oidc_client_id: 'openbao',
      oidc_client_secret: OIDC_SECRET,
      default_role: 'operator',
    })
    expect(h.fake.oidcRole).toMatchObject({user_claim: '/federated_claims/user_id', user_claim_json_pointer: true})
    expect(h.fake.caPublicKey).toStartWith('ssh-ed25519 ')
    expect([...h.fake.sshRoles.keys()].toSorted()).toEqual(['operator', 'status'])
    expect([...h.fake.tokenRoles.keys()].toSorted()).toEqual(['snapshot', 'status'])
    expect(h.fake.hosts).toMatchObject({VAULT_HOST: 'vault.fro.bot'})
    expect(result.enrolled).toBe(true)
    expect(result.rootRevoked).toBe(true)
    expect(h.fake.tokenRevoked).toBe(true)
  })

  it('enforces TOTP login MFA on the OIDC mount, and the operator entity carries the bound GitHub ID as its alias', async () => {
    const h = harness()
    await apply(h, 'root')
    const method = [...h.fake.totpMethods.keys()][0]
    expect(h.fake.enforcement).toEqual({
      mfa_method_ids: [method],
      auth_method_accessors: [h.fake.authMounts.get('oidc/')?.accessor],
    })
    expect(h.fake.alias).toEqual({name: config().githubUserId, canonicalId: h.fake.entity?.id ?? 'missing'})
  })

  it('verifies the audit device before it writes anything', async () => {
    const h = harness({fake: new FakeOpenBao({auditDevices: []})})
    await expect(apply(h, 'root')).rejects.toThrow(/audit device "file"/)
    expect(h.fake.writes).toEqual([])
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('fails when the declared audit device is a different device, not the file one', async () => {
    const h = harness({fake: new FakeOpenBao({auditDevices: ['syslog/']})})
    await expect(apply(h, 'root')).rejects.toThrow(/audit device "file"/)
    expect(h.fake.writes).toEqual([])
  })

  it('refuses a store that is sealed, before anything else', async () => {
    const fake = new FakeOpenBao()
    fake.sealed = true
    const h = harness({fake})
    await expect(apply(h, 'root')).rejects.toThrow(/sealed/)
    expect(fake.requests.map(request => request.path)).toEqual(['sys/health'])
  })

  it('refuses before any write when the enrolment could not be shown, because the seed appears once', async () => {
    const h = harness({terminal: false})
    await expect(apply(h, 'root')).rejects.toThrow(/terminal/)
    expect(h.fake.requests).toEqual([])
    expect(h.shown).toEqual([])
  })

  it('refuses without an OIDC client secret, before any write', async () => {
    const h = harness()
    h.fake.issue('root')
    await expect(applyConfiguration(config(), inputs({oidcClientSecret: undefined}), 'root', h.deps)).rejects.toThrow(
      'VAULT_OIDC_CLIENT_SECRET',
    )
    expect(h.fake.requests).toEqual([])
  })

  it('refuses a token that is not the kind the caller says, and the other way round, without a write', async () => {
    const operator = harness()
    operator.fake.issue('operator')
    await expect(applyConfiguration(config(), inputs(), 'root', operator.deps)).rejects.toThrow(/not a root token/)
    expect(operator.fake.writes).toEqual([])

    const root = harness()
    root.fake.issue('root')
    await expect(applyConfiguration(config(), inputs(), 'operator', root.deps)).rejects.toThrow(/root token/)
    expect(root.fake.writes).toEqual([])
    expect(root.fake.tokenRevoked).toBe(false)
  })
})

describe('applyConfiguration: the seed', () => {
  it('is handed to the display once, and appears in no log line and no request', async () => {
    const h = harness()
    await apply(h, 'root')
    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]?.seed).toBe(SECRET_SEED)
    expect(h.shown[0]?.uri).toStartWith('otpauth://totp/')
    expect(h.shown[0]?.uri).toContain(`secret=${SECRET_SEED}`)
    expect(h.log.join('\n')).not.toContain(SECRET_SEED)
    expect(h.log.join('\n')).not.toContain('otpauth')
    expect(h.log.join('\n')).not.toContain('barcode')
    expect(h.fake.transcript()).not.toContain(SECRET_SEED)
  })

  it('is never written anywhere else: the only write that carries it is the display', async () => {
    const h = harness()
    await apply(h, 'root')
    expect(JSON.stringify(h.fake.hosts)).not.toContain(SECRET_SEED)
    for (const stored of [h.fake.oidcConfig, h.fake.oidcRole, h.fake.enforcement, ...h.fake.sshRoles.values()]) {
      expect(JSON.stringify(stored)).not.toContain(SECRET_SEED)
    }
  })

  it('is not shown again when the entity already has one, and the run goes on', async () => {
    const h = await configured()
    await apply(h, 'root')
    expect(h.shown).toEqual([])
    expect(h.log.join('\n')).toMatch(/already enrolled/i)
    expect(h.fake.tokenRevoked).toBe(true)
  })

  it('stops, and does not revoke the root token, on an answer that is not an otpauth URL', async () => {
    const h = harness()
    h.fake.generateReply = {status: 200, body: {data: {url: 'https://example.test/not-otpauth?secret=AAAA'}}}
    await expect(apply(h, 'root')).rejects.toThrow(/enrolment/)
    expect(h.shown).toEqual([])
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('stops on a 200 that has neither a secret nor the already-enrolled warning', async () => {
    const h = harness()
    h.fake.generateReply = {status: 200, body: {data: null, warnings: ['something else']}}
    await expect(apply(h, 'root')).rejects.toThrow(/enrolment/)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('stops on any other refusal of the enrolment', async () => {
    const h = harness()
    h.fake.generateReply = {status: 400, body: {errors: ['method not found']}}
    await expect(apply(h, 'root')).rejects.toThrow(/enrol/)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('enrols last: a failure earlier leaves no seed behind', async () => {
    const h = harness()
    h.fake.fail.set('POST ssh/roles/status', 500)
    await expect(apply(h, 'root')).rejects.toThrow()
    expect(h.fake.totpEnrolled).toBe(false)
    expect(h.shown).toEqual([])
  })
})

describe('applyConfiguration: revoking the root token', () => {
  it('revokes it with revoke-self and confirms a 403 on a follow-up request with the same token', async () => {
    const h = harness()
    await apply(h, 'root')
    const paths = h.fake.requests.map(request => `${request.method} ${request.path}`)
    const revoke = paths.indexOf('POST auth/token/revoke-self')
    expect(revoke).toBeGreaterThan(-1)
    // The last request after the revocation is the confirmation, and it was refused.
    expect(paths.slice(revoke + 1)).toEqual(['LIST sys/policies/acl'])
    expect(h.log.join('\n')).toContain('403')
  })

  it('fails loudly when the root token still works afterwards', async () => {
    const h = harness()
    h.fake.revokeIsIneffective = true
    await expect(apply(h, 'root')).rejects.toThrow(/root token (is )?still/i)
  })

  it('does not revoke when a configuration step failed, so the same token can finish the work', async () => {
    const h = harness()
    h.fake.fail.set('PUT sys/policies/acl/operator', 500)
    await expect(apply(h, 'root')).rejects.toThrow('sys/policies/acl/operator')
    expect(h.fake.tokenRevoked).toBe(false)
    expect(h.fake.requests.some(request => request.path === 'auth/token/revoke-self')).toBe(false)
  })
})

describe('applyConfiguration: idempotence', () => {
  it('makes no writes on a second run with the operator token', async () => {
    const h = await configured()
    const result = await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
    expect(result.writes).toEqual([])
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('makes no writes on a second run with a recovered root token, and still revokes it', async () => {
    const h = await configured()
    const result = await apply(h, 'root')
    expect(h.fake.writes).toEqual([])
    expect(result.writes).toEqual([])
    expect(result.enrolled).toBe(false)
    expect(result.rootRevoked).toBe(true)
  })

  it('does not mistake the forms OpenBao reads durations and lists back in for drift', async () => {
    const h = await configured()
    // The fake reads ttl, max_ttl and every token_*_ttl back as seconds, and adds fields the apply never wrote.
    expect((h.fake.sshRoles.get('operator') as {ttl: string}).ttl).toBe('5m')
    await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
  })

  it('rewrites only the item that drifted', async () => {
    const h = await configured()
    h.fake.policies.set('status', 'path "kv/data/*" { capabilities = ["read"] }')
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['policy status'])
    expect(h.fake.writes).toEqual(['PUT sys/policies/acl/status'])
    expect(h.fake.policies.get('status')).toBe(config().policies.status)
  })

  it('corrects a role that someone loosened by hand', async () => {
    const h = await configured()
    const loosened = {...(h.fake.sshRoles.get('status') as Record<string, unknown>), allowed_users: '*'}
    h.fake.sshRoles.set('status', loosened)
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['ssh role status'])
    expect((h.fake.sshRoles.get('status') as {allowed_users: string}).allowed_users).toBe('infra-status')
  })

  it('compares policy text ignoring trailing whitespace', async () => {
    const h = await configured()
    h.fake.policies.set('operator', `${config().policies.operator}\n\n`)
    await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
  })
})

describe('applyConfiguration: the OIDC client config', () => {
  it('writes the client secret once, and the secret is in no log line', async () => {
    const h = harness()
    await apply(h, 'root')
    const withSecret = h.fake.requests.filter(request => JSON.stringify(request.body ?? '').includes(OIDC_SECRET))
    expect(withSecret.map(request => request.path)).toEqual(['auth/oidc/config'])
    expect(h.log.join('\n')).not.toContain(OIDC_SECRET)
  })

  it('does not rewrite it on a later run, because OpenBao cannot read the secret back', async () => {
    const h = await configured()
    await apply(h, 'operator', {oidcClientSecret: undefined})
    expect(h.fake.writes).toEqual([])
  })

  it('rewrites it when the issuer changed, and when rotation is asked for', async () => {
    const moved = await configured()
    const changed = await apply(moved, 'operator', {host: 'vault2.example.test'})
    expect(changed.writes).toEqual(['oidc config'])

    const rotated = await configured()
    const result = await apply(rotated, 'operator', {rotateOidcSecret: true})
    expect(result.writes).toEqual(['oidc config'])
  })

  it('needs the secret when it has to write the config, and says so before writing it', async () => {
    const h = await configured()
    await expect(apply(h, 'operator', {host: 'vault2.example.test', oidcClientSecret: undefined})).rejects.toThrow(
      'VAULT_OIDC_CLIENT_SECRET',
    )
    expect(h.fake.writes).toEqual([])
  })
})

describe('applyConfiguration: login MFA enforcement', () => {
  it('fails when the enforcement is accepted and not kept', async () => {
    const h = harness()
    h.fake.dropEnforcement = true
    await expect(apply(h, 'root')).rejects.toThrow(/MFA enforcement/)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('fails when the enforcement reads back as targeting another mount', async () => {
    const h = harness()
    h.fake.enforcementReadsAccessor = 'auth_userpass_deadbeef'
    await expect(apply(h, 'root')).rejects.toThrow(/MFA enforcement.*OIDC mount/s)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('repairs an enforcement that targets another mount', async () => {
    const h = await configured()
    h.fake.enforcement = {mfa_method_ids: ['gone'], auth_method_accessors: ['auth_userpass_deadbeef']}
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['login MFA enforcement'])
  })

  it('updates a TOTP method whose parameters drifted, without creating a second one', async () => {
    const h = await configured()
    const [id] = [...h.fake.totpMethods.keys()]
    h.fake.totpMethods.set(id ?? '', {...(h.fake.totpMethods.get(id ?? '') as Record<string, unknown>), digits: 8})
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['totp method operator-totp'])
    expect(h.fake.totpMethods.size).toBe(1)
  })
})

describe('applyConfiguration: with the operator token', () => {
  it('fails clearly, with no write, when a mount or the CA does not exist yet: that needs the root token', async () => {
    const h = harness()
    await expect(apply(h, 'operator')).rejects.toThrow(/root token/)
    expect(h.fake.writes).toEqual([])
  })

  it('does not touch the entity, the alias or the enrolment', async () => {
    const h = await configured()
    await apply(h, 'operator')
    expect(h.fake.requests.some(request => request.path.startsWith('identity/entity'))).toBe(false)
    expect(h.fake.requests.some(request => request.path.includes('admin-generate'))).toBe(false)
  })
})

describe('applyConfiguration: the host names', () => {
  it('seeds config/hosts on a fresh store, from the checked-in names', async () => {
    const h = harness()
    await apply(h, 'root')
    expect(h.fake.hosts).toEqual(config().hosts)
  })

  it('keeps a key the operator added that the repository does not declare, and does not rewrite when nothing changed', async () => {
    const h = await configured()
    h.fake.hosts = {...config().hosts, VPN_HOST: 'set-by-the-operator'}
    await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
    expect(h.fake.hosts?.VPN_HOST).toBe('set-by-the-operator')
  })

  it('restores a declared name that was changed, and still keeps the added key', async () => {
    const h = await configured()
    h.fake.hosts = {...config().hosts, GATEWAY_HOST: 'elsewhere.example.test', VPN_HOST: 'set-by-the-operator'}
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['config/hosts'])
    expect(h.fake.hosts).toEqual({...config().hosts, VPN_HOST: 'set-by-the-operator'})
  })
})

describe('applyConfiguration: failures', () => {
  it('names the path and the status of a refused request, and never echoes what was sent', async () => {
    const h = harness()
    h.fake.fail.set('POST auth/oidc/config', 500)
    const error = await apply(h, 'root').catch((error_: unknown) => error_)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('auth/oidc/config')
    expect(message).toContain('500')
    expect(message).not.toContain(OIDC_SECRET)
  })

  it('makes no request when the token is refused at the first lookup', async () => {
    const h = harness()
    h.fake.issue('root')
    h.fake.tokenRevoked = true
    await expect(applyConfiguration(config(), inputs(), 'root', h.deps)).rejects.toThrow(/token/)
    expect(h.fake.writes).toEqual([])
  })
})

describe('createBaoApi', () => {
  const recorder = (reply: () => Response) => {
    const seen: {url: string; method: string; headers: Headers; body: string | undefined}[] = []
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      return reply()
    }
    return {seen, fetch}
  }

  it('sends the token in a header, the body as JSON, and LIST as a GET with list=true', async () => {
    const {seen, fetch} = recorder(() => new Response(JSON.stringify({data: {keys: []}}), {status: 200}))
    const api = createBaoApi({origin: 'https://vault.example.test', token: 'tok-placeholder-0000', fetch})
    await api('LIST', 'identity/mfa/method/totp')
    await api('POST', 'sys/policies/acl/x', {policy: 'p'})
    expect(seen[0]).toMatchObject({
      url: 'https://vault.example.test/v1/identity/mfa/method/totp?list=true',
      method: 'GET',
    })
    expect(seen[0]?.headers.get('x-vault-token')).toBe('tok-placeholder-0000')
    expect(seen[1]).toMatchObject({url: 'https://vault.example.test/v1/sys/policies/acl/x', method: 'POST'})
    expect(JSON.parse(seen[1]?.body ?? '{}')).toEqual({policy: 'p'})
    expect(seen[1]?.url).not.toContain('tok-placeholder')
  })

  it('returns the status and the parsed body, and an empty body as null', async () => {
    const empty = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async () => new Response(null, {status: 204}),
    })
    expect(await empty('POST', 'x')).toEqual({status: 204, body: null})
    const refused = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async () => new Response(JSON.stringify({errors: ['permission denied']}), {status: 403}),
    })
    expect(await refused('GET', 'x')).toEqual({status: 403, body: {errors: ['permission denied']}})
  })

  it('does not follow a redirect, which would carry the token to wherever it points', async () => {
    let init: RequestInit | undefined
    const api = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async (_url, options) => {
        init = options
        return new Response(null, {status: 204})
      },
    })
    await api('GET', 'x')
    expect(init?.redirect).toBe('manual')
  })

  it('accepts https, and plain http only on loopback for a local store', () => {
    const make = (origin: string) => () => createBaoApi({origin, token: 'tok-placeholder-0000'})
    expect(make('https://vault.example.test')).not.toThrow()
    expect(make('http://127.0.0.1:8200')).not.toThrow()
    expect(make('http://localhost:8200')).not.toThrow()
    expect(make('http://vault.example.test')).toThrow('https')
    expect(make('ftp://vault.example.test')).toThrow('https')
  })

  it('reports a network failure without the token or the request body', async () => {
    const api = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async () => {
        throw new Error('socket closed: tok-placeholder-0000')
      },
    })
    const error = await api('POST', 'auth/oidc/config', {oidc_client_secret: OIDC_SECRET}).catch(
      (error_: unknown) => error_,
    )
    expect((error as Error).message).not.toContain('tok-placeholder')
    expect((error as Error).message).not.toContain(OIDC_SECRET)
    expect((error as Error).message).toContain('auth/oidc/config')
  })
})

describe('runConfigure: the entry point the CLI spawns', () => {
  const TOKEN = 'root-token-placeholder-0000000000'

  function main(
    options: {
      argv?: string[]
      stdin?: string
      env?: Record<string, string>
      stderrIsTty?: boolean
      fake?: FakeOpenBao
    } = {},
  ) {
    const fake = options.fake ?? new FakeOpenBao()
    const out: string[] = []
    const secret: string[] = []
    const tokens: string[] = []
    const origins: string[] = []
    const run = runConfigure({
      argv: options.argv ?? ['--token-kind', 'root'],
      env: options.env ?? {VAULT_HOST: 'vault.example.test', VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET},
      readStdin: async () => options.stdin ?? `${TOKEN}\n`,
      stderrIsTty: options.stderrIsTty ?? true,
      write: line => out.push(line),
      writeSecret: text => secret.push(text),
      createApi: (origin, token) => {
        origins.push(origin)
        tokens.push(token)
        fake.issue(token === TOKEN ? 'root' : 'operator')
        return fake.api
      },
    })
    return {run, fake, out, secret, tokens, origins}
  }

  it('applies with the token it read from stdin, against the validated HTTPS origin, and exits 0', async () => {
    const h = main()
    expect(await h.run).toBe(0)
    expect(h.tokens).toEqual([TOKEN])
    expect(h.origins).toEqual(['https://vault.example.test'])
    expect(h.fake.tokenRevoked).toBe(true)
  })

  it('writes the seed to the secret channel only, and tells the operator where to keep it', async () => {
    const h = main()
    await h.run
    expect(h.secret.join('')).toContain(SECRET_SEED)
    expect(h.secret.join('')).toContain('otpauth://')
    expect(h.secret.join('')).toMatch(/offline kit/i)
    expect(h.out.join('\n')).not.toContain(SECRET_SEED)
    expect(h.out.join('\n')).not.toContain(TOKEN)
    expect(h.out.join('\n')).not.toContain(OIDC_SECRET)
  })

  it('refuses a missing or unknown --token-kind, before it reads the token', async () => {
    for (const argv of [[], ['--token-kind'], ['--token-kind', 'admin'], ['--token-kind=root', '--unknown']]) {
      const h = main({argv})
      expect(await h.run, JSON.stringify(argv)).toBe(1)
      expect(h.tokens).toEqual([])
    }
  })

  it('refuses an empty stdin and a value that is not a token, without echoing it', async () => {
    for (const stdin of ['', '\n', '   \n', 'has a space in it 000000', `${TOKEN}\nsecond-line`]) {
      const h = main({stdin})
      expect(await h.run, JSON.stringify(stdin)).toBe(1)
      expect(h.tokens).toEqual([])
      expect(h.out.join('\n')).not.toContain('second-line')
    }
  })

  it('refuses an invalid VAULT_HOST before the token reaches an API client', async () => {
    const h = main({env: {VAULT_HOST: '-oProxyCommand=x', VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET}})
    expect(await h.run).toBe(1)
    expect(h.tokens).toEqual([])
    expect(h.out.join('\n')).toContain('VAULT_HOST')
  })

  it('uses the default store name when VAULT_HOST is unset', async () => {
    const h = main({env: {VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET}})
    await h.run
    expect(h.origins).toEqual(['https://vault.fro.bot'])
  })

  it('refuses a malformed client secret without echoing it', async () => {
    const h = main({env: {VAULT_HOST: 'vault.example.test', VAULT_OIDC_CLIENT_SECRET: 'bad secret with spaces'}})
    expect(await h.run).toBe(1)
    expect(h.out.join('\n')).not.toContain('bad secret')
    expect(h.fake.requests).toEqual([])
  })

  it('exits 1 with the reason, and no secret in it, when the apply fails', async () => {
    const fake = new FakeOpenBao()
    fake.fail.set('POST auth/oidc/config', 500)
    const h = main({fake})
    expect(await h.run).toBe(1)
    const text = h.out.join('\n')
    expect(text).toContain('auth/oidc/config')
    for (const value of [TOKEN, OIDC_SECRET, SECRET_SEED]) expect(text).not.toContain(value)
    expect(fake.tokenRevoked).toBe(false)
  })

  it('refuses a root run when stderr is not a terminal, because the seed is shown once', async () => {
    const h = main({stderrIsTty: false})
    expect(await h.run).toBe(1)
    expect(h.fake.requests).toEqual([])
    expect(h.out.join('\n')).toMatch(/terminal/)
  })

  it('does not need a terminal for an operator run, and never enrols or revokes', async () => {
    const fake = new FakeOpenBao()
    const first = main({fake})
    await first.run
    fake.requests.length = 0
    const h = main({
      fake,
      argv: ['--token-kind', 'operator'],
      stdin: 'operator-token-placeholder-0000\n',
      stderrIsTty: false,
    })
    expect(await h.run).toBe(0)
    expect(h.secret).toEqual([])
    expect(fake.writes).toEqual([])
  })

  it('passes --rotate-oidc-secret through', async () => {
    const fake = new FakeOpenBao()
    await main({fake}).run
    fake.requests.length = 0
    const h = main({
      fake,
      argv: ['--token-kind', 'operator', '--rotate-oidc-secret'],
      stdin: 'operator-token-placeholder-0000\n',
    })
    expect(await h.run).toBe(0)
    expect(fake.writes).toEqual(['POST auth/oidc/config'])
  })
})
