import type {BaoApi} from './configure'

import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {describe, expect, it} from 'bun:test'

import {applyConfiguration, createBaoApi, loadConfiguration} from './configure'

// Integration tests against a REAL, local OpenBao store. They check what the stand-in in __fixtures__/fake-openbao.ts
// only models: that a second apply makes no writes against the shapes OpenBao really reads back, and the status and
// snapshot token boundaries the policies promise.
//
// They never contact the production store: the address must be loopback, and without one every test here is skipped.
//
// What the store has to be, started by the operator (the apps/vault compose with a local override works):
//   - OpenBao 2.7.3, initialised and unsealed, with nothing configured and the declared `file` audit device
//   - Dex reachable at https://$VAULT_INTEGRATION_HOST/dex, because OpenBao checks the OIDC discovery URL when the
//     client config is written
//   - VAULT_INTEGRATION_ADDR (http://127.0.0.1:8200), VAULT_INTEGRATION_ROOT_TOKEN, VAULT_INTEGRATION_HOST
//
// The init root token is only the parent of the tokens the tests use: the apply revokes a child root token, as it
// revokes the init token in production, and the parent stays to issue the status, snapshot and operator tokens.
//
// Not run in CI, and not run by the author of this change: the local Docker daemon was down.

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
  const publicKey = async (): Promise<string> => {
    const proc = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(keyDir, 'k')], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    if ((await proc.exited) !== 0) throw new Error('ssh-keygen is required')
    return (await Bun.file(join(keyDir, 'k.pub')).text()).trim()
  }

  describe('against a local store', () => {
    const config = loadConfiguration()
    const shown: string[] = []

    it('applies from a fresh store, enrols once and revokes the token it was given', async () => {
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
      expect(result.rootRevoked).toBe(true)
      expect(result.enrolled).toBe(true)
      expect((await withToken(child)('LIST', 'sys/policies/acl')).status).toBe(403)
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

    it('lets a status token read config/hosts and no other KV path', async () => {
      await parent('POST', 'kv/data/vpn/canary', {data: {value: 'not-a-secret'}})
      const status = withToken(await issue('auth/token/create/status', {ttl: '1h', explicit_max_ttl: '1h'}))
      expect((await status('GET', 'kv/data/config/hosts')).status).toBe(200)
      expect((await status('GET', 'kv/data/vpn/canary')).status).toBe(403)
      expect((await status('POST', 'ssh/sign/operator', {public_key: await publicKey()})).status).toBe(403)
      expect((await status('GET', 'auth/token/lookup-self')).status).toBe(403)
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
