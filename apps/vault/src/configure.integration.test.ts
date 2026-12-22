import type {BaoApi} from './configure'

import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {describe, expect, it} from 'bun:test'

import {withCiSet} from './__fixtures__/record-openbao'
import {applyConfiguration, createBaoApi, loadConfiguration, revokeRootToken} from './configure'

// Integration tests against a REAL, local OpenBao. They check what the replay test only reads from a recording: that
// a second apply makes no writes against what OpenBao really reads back, the first run's enrolment and revocation, and
// the status, snapshot and operator token boundaries the policies promise.
//
// They never contact the production store: the address must be loopback, and without one every test here is skipped.
//
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts fresh   # needs Docker; the suite needs an EMPTY store
//   . .context/vault-it/env
//   bun --env-file=/dev/null test apps/vault/src/configure.integration.test.ts
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts down
//
// Run it as its own invocation, before `github-actions.integration.test.ts`: both apply from a root token, and bun gives
// no order between the files of one invocation.
//
// `local-store.ts` starts the stack's own OpenBao, Dex and Caddy pins on throwaway volumes, initialised 1/1 and unsealed.
// Dex has to be there because OpenBao checks the OIDC discovery URL (`https://<host>/dex`) when the client config is
// written. By hand it takes VAULT_INTEGRATION_ADDR (http://127.0.0.1:8200), VAULT_INTEGRATION_ROOT_TOKEN and
// VAULT_INTEGRATION_HOST.
//
// The init root token is only the parent of the tokens the tests use: the tests give the apply, and the separate
// revocation, child root tokens, and the parent stays to issue the status, snapshot and operator tokens.
//
// Not run in CI: it needs a Docker daemon.

const addr = process.env.VAULT_INTEGRATION_ADDR ?? ''
const rootToken = process.env.VAULT_INTEGRATION_ROOT_TOKEN ?? ''
const host = process.env.VAULT_INTEGRATION_HOST ?? ''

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
  try {
    const health = await fetch(`${addr}/v1/sys/health`, {signal: AbortSignal.timeout(2000)})
    if (health.status !== 200)
      return `the local store answered HTTP ${health.status} (it must be initialised and unsealed)`
  } catch {
    return `no local store is reachable at ${addr}`
  }
  return undefined
}

const reason = await skipReason()

if (reason === undefined) {
  const parent: BaoApi = createBaoApi({origin: addr, token: rootToken})

  const issue = async (path: string, body: Record<string, unknown>): Promise<string> => {
    const reply = await parent('POST', path, body)
    const token = (reply.body as {auth?: {client_token?: string}} | null)?.auth?.client_token
    if (reply.status !== 200 || token === undefined)
      throw new Error(`could not issue a token at ${path}: HTTP ${reply.status}`)
    return token
  }

  const withToken = (token: string): BaoApi => createBaoApi({origin: addr, token})

  const keyDir = mkdtempSync(join(tmpdir(), 'vault-it-'))
  let cachedKey: Promise<string> | undefined
  /** One throwaway key for the whole file: ssh-keygen refuses to overwrite it. */
  const publicKey = (): Promise<string> => {
    cachedKey ??= (async () => {
      const proc = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(keyDir, 'k')], {
        stdout: 'ignore',
        stderr: 'ignore',
      })
      if ((await proc.exited) !== 0) throw new Error('ssh-keygen is required')
      return (await Bun.file(join(keyDir, 'k.pub')).text()).trim()
    })()
    return cachedKey
  }

  async function inspectCertificate(signedKey: string, name: string): Promise<string> {
    await Bun.write(join(keyDir, `${name}-cert.pub`), signedKey)
    const inspect = Bun.spawn(['ssh-keygen', '-L', '-f', join(keyDir, `${name}-cert.pub`)], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    return new Response(inspect.stdout).text()
  }

  function validitySeconds(text: string): number {
    const [from, to] = /Valid: from (\S+) to (\S+)/.exec(text)?.slice(1) ?? []
    return (Date.parse(`${to}Z`) - Date.parse(`${from}Z`)) / 1000
  }

  describe('against a local store', () => {
    // No CI role here: the shipped role files are applied and tried in github-actions.integration.test.ts, and a role
    // left on this store would change what that file sees first.
    const config = withCiSet(loadConfiguration(), 'none')
    const shown: string[] = []

    it('applies from a fresh store and enrols once, and leaves the root token it was given valid', async () => {
      const child = await issue('auth/token/create', {policies: ['root'], ttl: '1h', no_parent: false})
      const result = await applyConfiguration(
        config,
        {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000'},
        'root',
        {
          api: withToken(child),
          log: () => {},
          showEnrolment: enrolment => shown.push(enrolment.seed),
          enrolmentTerminal: true,
        },
      )
      expect(result.enrolled).toBe(true)
      expect(shown).toHaveLength(1)
      expect((await withToken(child)('LIST', 'sys/policies/acl')).status).toBe(200)
    })

    it('repairs a deleted MFA enforcement before it touches a drifted role, on a real store', async () => {
      const del = await fetch(`${addr}/v1/identity/mfa/login-enforcement/oidc-operator`, {
        method: 'DELETE',
        headers: {'X-Vault-Token': rootToken},
      })
      expect(del.status).toBe(204)
      await parent('POST', 'auth/oidc/role/operator', {...config.oidcRole, token_policies: ['default']})
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      const log: string[] = []
      const result = await applyConfiguration(config, {host}, 'operator', {
        api: operator,
        log: line => log.push(line),
        showEnrolment: () => {},
        enrolmentTerminal: false,
      })
      expect(result.writes).toEqual(['login MFA enforcement', 'oidc role operator'])
      expect((await parent('GET', 'identity/mfa/login-enforcement/oidc-operator')).status).toBe(200)
      expect(
        (
          await applyConfiguration(config, {host}, 'operator', {
            api: operator,
            log: () => {},
            showEnrolment: () => {},
            enrolmentTerminal: false,
          })
        ).writes,
      ).toEqual([])
    })

    it('detects and repairs allowed_policies_glob on the status token role, allowed_domains on an SSH role and a periodic OIDC role, then makes no writes', async () => {
      const statusRole = (await parent('GET', 'auth/token/roles/status')).body as {data: Record<string, unknown>}
      expect(statusRole.data.allowed_policies_glob).toEqual([])
      await parent('POST', 'auth/token/roles/status', {...config.tokenRoles.status, allowed_policies_glob: ['*']})
      await parent('POST', 'ssh/roles/operator', {...config.sshRoles.operator, allowed_domains: '*.example.test'})
      await parent('POST', 'auth/oidc/role/operator', {...config.oidcRole, token_period: 3600})
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      const run = () =>
        applyConfiguration(config, {host}, 'operator', {
          api: operator,
          log: () => {},
          showEnrolment: () => {},
          enrolmentTerminal: false,
        })
      expect((await run()).writes.toSorted()).toEqual(['oidc role operator', 'ssh role operator', 'token role status'])
      expect((await run()).writes).toEqual([])
      const after = (await parent('GET', 'auth/token/roles/status')).body as {data: Record<string, unknown>}
      expect(after.data.allowed_policies_glob).toEqual([])
    })

    it('repairs a token role changed through the deprecated period and explicit_max_ttl fields, and then makes no writes', async () => {
      await parent('POST', 'auth/token/roles/status', {period: 3600, explicit_max_ttl: 100})
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      const run = () =>
        applyConfiguration(config, {host}, 'operator', {
          api: operator,
          log: () => {},
          showEnrolment: () => {},
          enrolmentTerminal: false,
        })
      expect((await run()).writes).toEqual(['token role status'])
      expect((await run()).writes).toEqual([])
    })

    it('re-enrols: destroys the secret, generates a new one, shows the seed once, and does not revoke', async () => {
      const child = await issue('auth/token/create', {policies: ['root'], ttl: '1h'})
      const seeds: string[] = []
      const result = await applyConfiguration(
        config,
        {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000', reenrol: true},
        'root',
        {
          api: withToken(child),
          log: () => {},
          showEnrolment: enrolment => seeds.push(enrolment.seed),
          enrolmentTerminal: true,
        },
      )
      expect(result.enrolled).toBe(true)
      expect(seeds).toHaveLength(1)
      expect(seeds[0]).toMatch(/^[A-Z2-7]{32}$/)
      expect(seeds[0]).not.toBe(shown[0])
      expect((await withToken(child)('LIST', 'sys/policies/acl')).status).toBe(200)
    })

    it('says "already enrolled" and does not revoke when a root run meets an existing enrolment', async () => {
      const child = await issue('auth/token/create', {policies: ['root'], ttl: '1h'})
      const log: string[] = []
      const result = await applyConfiguration(
        config,
        {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000'},
        'root',
        {
          api: withToken(child),
          log: line => log.push(line),
          showEnrolment: () => {
            throw new Error('no seed may be shown')
          },
          enrolmentTerminal: true,
        },
      )
      expect(result.enrolled).toBe(false)
      expect(log.join('\n')).toContain('already enrolled; if you never received the seed, run --reenrol')
      expect((await withToken(child)('LIST', 'sys/policies/acl')).status).toBe(200)
    })

    it('revokes a root token as its own step, rejects a rerun with the same token, and refuses a token that is not root', async () => {
      const child = await issue('auth/token/create', {policies: ['root'], ttl: '1h'})
      const log: string[] = []
      await revokeRootToken(withToken(child), line => log.push(line))
      expect(log.join('\n')).toContain('the root token is revoked: a follow-up request with it got HTTP 403')
      expect((await withToken(child)('LIST', 'sys/policies/acl')).status).toBe(403)
      // The rerun that follows an unknown outcome: the same token, now revoked. A 403 proves only that the store
      // rejects the token it was given, so the answer is "rejected", never "revoked", and no revoke is sent.
      const seen: string[] = []
      const recording: typeof parent = async (method, path, body) => {
        seen.push(`${method} ${path}`)
        return withToken(child)(method, path, body)
      }
      await expect(revokeRootToken(recording, () => {})).rejects.toThrow('the supplied token was rejected (HTTP 403)')
      expect(seen).toEqual(['GET auth/token/lookup-self'])
      // A mistyped token of the right shape is rejected the same way, while the real one is untouched.
      const live = await issue('auth/token/create', {policies: ['root'], ttl: '1h'})
      const mistyped = `${live.slice(0, -3)}${live.endsWith('xyz') ? 'abc' : 'xyz'}`
      await expect(revokeRootToken(withToken(mistyped), () => {})).rejects.toThrow(
        'the supplied token was rejected (HTTP 403)',
      )
      expect((await withToken(live)('LIST', 'sys/policies/acl')).status).toBe(200)
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      await expect(revokeRootToken(operator, () => {})).rejects.toThrow(/valid but is not a root token/)
      expect((await operator('GET', 'kv/data/config/hosts')).status).toBe(200)
    })

    it('makes no writes on a second run: the apply compares what OpenBao really reads back', async () => {
      const operator = await issue('auth/token/create', {policies: ['operator'], ttl: '10m'})
      const result = await applyConfiguration(config, {host}, 'operator', {
        api: withToken(operator),
        log: () => {},
        showEnrolment: () => {},
        enrolmentTerminal: false,
      })
      expect(result.writes).toEqual([])
    })

    it('checks the whole OIDC client config without the secret, stops on drift with nothing written, and repairs it with the secret', async () => {
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      const run = (inputs: {oidcClientSecret?: string}) =>
        applyConfiguration(config, {host, ...inputs}, 'operator', {
          api: operator,
          log: () => {},
          showEnrolment: () => {},
          enrolmentTerminal: false,
        })
      expect((await run({})).writes).toEqual([])
      expect((await run({oidcClientSecret: ''})).writes).toEqual([])

      const readConfig = async () =>
        ((await parent('GET', 'auth/oidc/config')).body as {data: Record<string, unknown>}).data
      await parent('POST', 'auth/oidc/config', {
        oidc_discovery_url: `https://${host}/dex`,
        oidc_client_id: 'openbao',
        oidc_client_secret: 'integration-oidc-client-secret-0000000000',
        default_role: 'operator',
        bound_issuer: 'https://elsewhere.example.test',
      })
      await parent('PUT', 'sys/policies/acl/status', {policy: 'path "kv/data/*" { capabilities = ["read"] }'})
      const drifted = await readConfig()
      await expect(run({})).rejects.toThrow('Rerun with VAULT_OIDC_CLIENT_SECRET set')
      // Nothing was written, not even the policy that is also out of date.
      expect(await readConfig()).toEqual(drifted)
      const status = (await parent('GET', 'sys/policies/acl/status')).body as {data: {policy: string}}
      expect(status.data.policy).toContain('"kv/data/*"')

      const repaired = await run({oidcClientSecret: 'integration-oidc-client-secret-0000000000'})
      expect(repaired.writes).toContain('oidc config')
      expect((await readConfig()).bound_issuer).toBe('')
      expect((await run({})).writes).toEqual([])
    })

    it('lets an operator token repair drift in a policy, an SSH role and config/hosts, and then makes no writes', async () => {
      await parent('PUT', 'sys/policies/acl/status', {policy: 'path "kv/data/*" { capabilities = ["read"] }'})
      await parent('POST', 'ssh/roles/status', {...config.sshRoles.status, allowed_users: '*'})
      await parent('POST', 'kv/data/config/hosts', {
        data: {GATEWAY_HOST: 'elsewhere.example.test', VPN_HOST: 'kept.example.test'},
      })
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      const run = () =>
        applyConfiguration(config, {host}, 'operator', {
          api: operator,
          log: () => {},
          showEnrolment: () => {},
          enrolmentTerminal: false,
        })
      expect((await run()).writes.toSorted()).toEqual(['config/hosts', 'policy status', 'ssh role status'])
      expect((await run()).writes).toEqual([])
      const hosts = (await parent('GET', 'kv/data/config/hosts')).body as {data: {data: Record<string, string>}}
      expect(hosts.data.data.VPN_HOST).toBe('kept.example.test')
    })

    it('keeps from an operator token what only the root token may do: enrol or destroy TOTP, mount, generate root', async () => {
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      const body = {method_id: 'x', entity_id: 'y'}
      expect((await operator('POST', 'identity/mfa/method/totp/admin-generate', body)).status).toBe(403)
      expect((await operator('POST', 'identity/mfa/method/totp/admin-destroy', body)).status).toBe(403)
      expect((await operator('POST', 'sys/mounts/extra', {type: 'kv'})).status).toBe(403)
      expect((await operator('POST', 'ssh/config/ca', {generate_signing_key: true})).status).toBe(403)
      expect((await operator('POST', 'ssh/sign/status', {public_key: await publicKey()})).status).toBe(403)
      expect((await operator('GET', 'kv/data/config/hosts')).status).toBe(200)
    })

    it('gives an operator token a certificate for root with pty and port forwarding for 5m30s, and refuses critical options', async () => {
      const operator = withToken(await issue('auth/token/create', {policies: ['operator'], ttl: '10m'}))
      const key = await publicKey()
      const signed = await operator('POST', 'ssh/sign/operator', {public_key: key})
      expect(signed.status).toBe(200)
      const text = await inspectCertificate((signed.body as {data: {signed_key: string}}).data.signed_key, 'operator')
      expect(text).toMatch(/Principals:\s+root\s/)
      expect(text).toMatch(/permit-pty/)
      expect(text).toMatch(/permit-port-forwarding/)
      expect(text).not.toMatch(/Critical Options: \(none\)[\s\S]*force-command/)
      expect(validitySeconds(text)).toBe(330)
      const withOption = await operator('POST', 'ssh/sign/operator', {
        public_key: key,
        critical_options: {'force-command': 'id'},
      })
      expect(withOption.status).not.toBe(200)
      const otherUser = await operator('POST', 'ssh/sign/operator', {public_key: key, valid_principals: 'ubuntu'})
      expect(otherUser.status).not.toBe(200)
    })

    it('enforces TOTP login MFA on the OIDC mount', async () => {
      const enforcement = await parent('GET', 'identity/mfa/login-enforcement/oidc-operator')
      const accessors = (enforcement.body as {data?: {auth_method_accessors?: string[]}} | null)?.data
        ?.auth_method_accessors
      const auth = await parent('GET', 'sys/auth')
      const oidc = (auth.body as {data?: Record<string, {accessor?: string}>} | null)?.data?.['oidc/']?.accessor
      expect(accessors).toEqual([oidc ?? 'missing'])
    })

    it('gives a status token a certificate with principal infra-status, 5m30s of validity and no extension', async () => {
      const status = withToken(await issue('auth/token/create/status', {ttl: '1h', explicit_max_ttl: '1h'}))
      const reply = await status('POST', 'ssh/sign/status', {public_key: await publicKey()})
      expect(reply.status).toBe(200)
      const signed = (reply.body as {data?: {signed_key?: string}} | null)?.data?.signed_key ?? ''
      await Bun.write(join(keyDir, 'cert.pub'), signed)
      const inspect = Bun.spawn(['ssh-keygen', '-L', '-f', join(keyDir, 'cert.pub')], {
        stdout: 'pipe',
        stderr: 'ignore',
      })
      const text = await new Response(inspect.stdout).text()
      expect(text).toMatch(/Principals:\s+infra-status\s/)
      expect(text).toMatch(/Extensions: \(none\)/)
      const [from, to] = /Valid: from (\S+) to (\S+)/.exec(text)?.slice(1) ?? []
      expect((Date.parse(`${to}Z`) - Date.parse(`${from}Z`)) / 1000).toBe(330)
    })

    it('refuses a status token that sets critical_options, extensions, valid_principals, ttl or key_id', async () => {
      const status = withToken(await issue('auth/token/create/status', {ttl: '1h', explicit_max_ttl: '1h'}))
      const key = await publicKey()
      for (const extra of [
        {critical_options: {}},
        {critical_options: {'force-command': 'id'}},
        {extensions: {'permit-pty': ''}},
        {valid_principals: 'root'},
        {ttl: '1h'},
        {key_id: 'chosen'},
      ]) {
        expect(
          (await status('POST', 'ssh/sign/status', {public_key: key, ...extra})).status,
          JSON.stringify(extra),
        ).toBe(403)
      }
    })

    // The policy does not see a null `ttl` as a `ttl`, so the request is allowed: it must not buy a longer certificate.
    it('gives a status token nothing longer-lived for a null ttl than for no ttl', async () => {
      const status = withToken(await issue('auth/token/create/status', {ttl: '1h', explicit_max_ttl: '1h'}))
      const key = await publicKey()
      const certificate = async (name: string, extra: Record<string, unknown>): Promise<string> => {
        const reply = await status('POST', 'ssh/sign/status', {public_key: key, ...extra})
        expect(reply.status, name).toBe(200)
        return inspectCertificate((reply.body as {data: {signed_key: string}}).data.signed_key, name)
      }
      const plain = await certificate('plain', {})
      const nulled = await certificate('null-ttl', {ttl: null})
      expect(validitySeconds(nulled)).toBeLessThanOrEqual(validitySeconds(plain))
      expect(nulled).toMatch(/Principals:\s+infra-status\s/)
      expect(nulled).toMatch(/Extensions: \(none\)/)
    })

    it('lets a status token read config/hosts and no other KV path', async () => {
      await parent('POST', 'kv/data/vpn/canary', {data: {value: 'not-a-secret'}})
      const status = withToken(await issue('auth/token/create/status', {ttl: '1h', explicit_max_ttl: '1h'}))
      expect((await status('GET', 'kv/data/config/hosts')).status).toBe(200)
      expect((await status('GET', 'kv/data/vpn/canary')).status).toBe(403)
      expect((await status('POST', 'ssh/sign/operator', {public_key: await publicKey()})).status).toBe(403)
      expect((await status('GET', 'auth/token/lookup-self')).status).toBe(403)
    })

    it('lets a Discord launcher token read mcp/discord and no other record, sign nothing and issue no token', async () => {
      await parent('POST', 'kv/data/mcp/discord', {
        data: {MCP_DISCORD_TOKEN: 'not-a-secret', MCP_DISCORD_GUILD_ID: '1'},
      })
      await parent('POST', 'kv/data/gateway/deploy', {data: {DISCORD_TOKEN: 'not-the-gateway-bot'}})
      const discord = withToken(await issue('auth/token/create/mcp-discord', {ttl: '1h', explicit_max_ttl: '1h'}))
      expect((await discord('GET', 'kv/data/mcp/discord')).status).toBe(200)
      // Not the gateway bot's token, not the hosts, not a write to its own record.
      expect((await discord('GET', 'kv/data/gateway/deploy')).status).toBe(403)
      expect((await discord('GET', 'kv/data/config/hosts')).status).toBe(403)
      expect((await discord('POST', 'kv/data/mcp/discord', {data: {MCP_DISCORD_TOKEN: 'x'}})).status).toBe(403)
      expect((await discord('POST', 'ssh/sign/operator', {public_key: await publicKey()})).status).toBe(403)
      expect((await discord('POST', 'ssh/sign/status', {public_key: await publicKey()})).status).toBe(403)
      expect((await discord('POST', 'auth/token/create/status', {})).status).toBe(403)
      expect((await discord('POST', 'auth/token/create/mcp-discord', {})).status).toBe(403)
      expect((await discord('GET', 'auth/token/lookup-self')).status).toBe(403)
    })

    it('lets a snapshot token read the Raft snapshot and nothing else', async () => {
      const snapshot = withToken(await issue('auth/token/create/snapshot', {ttl: '1h', explicit_max_ttl: '1h'}))
      expect((await snapshot('GET', 'sys/storage/raft/snapshot')).status).toBe(200)
      expect((await snapshot('GET', 'kv/data/config/hosts')).status).toBe(403)
      expect((await snapshot('POST', 'ssh/sign/operator', {public_key: await publicKey()})).status).toBe(403)
      rmSync(keyDir, {recursive: true, force: true})
    })
  })
} else {
  it.skip(`integration tests against a local store are skipped: ${reason}`, () => {})
}
