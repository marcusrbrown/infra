import type {BaoApi} from '../../../../../apps/vault/src/configure'
import type {FetchFn} from '../../lib/vault/client'

import {Buffer} from 'node:buffer'
import {createHmac} from 'node:crypto'
import {existsSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {beforeAll, describe, expect, it} from 'bun:test'

import {applyConfiguration, createBaoApi, loadConfiguration} from '../../../../../apps/vault/src/configure'
import {fakeSessionStore, sessionToken} from '../../lib/vault/__fixtures__/fakes'
import {createTransport, openSession} from '../../lib/vault/client'
import {readHosts, readSecret} from '../../lib/vault/secrets'
import {signCertificate} from '../../lib/vault/ssh-cert'
import {readStatusToken, serviceTokenPath, statusTokenPath} from '../../lib/vault/status-token-file'
import {launchMcp} from '../mcp-launch'
import {runLogin} from './login'
import {runLogout} from './logout'
import {runRevokeAll} from './revoke-all'
import {runStatusTokenIssue, runStatusTokenList, runStatusTokenRevoke} from './status-token'

// Integration tests for the sign-in and token lifecycle commands against a REAL, local OpenBao 2.7.3 (with Dex), started
// from the apps/vault compose pins. They never contact a real store: the address must be loopback, and without one every
// test here is skipped.
//
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts fresh   # needs Docker; the suite needs an EMPTY store
//   . .context/vault-it/env
//   bun --env-file=/dev/null test packages/cli/src/commands/auth/auth.integration.test.ts
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts down
//
// What a local store cannot do is sign in with GitHub, so the OIDC login is covered up to Dex (the real `auth_url`, a
// real refusal of a bad code) and the MFA step is covered on a userpass mount that the real TOTP method and a real
// login enforcement guard in the same way. The last test revokes every token, the init root token included, so it
// runs last and the store needs a fresh start afterwards.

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

// ─── TOTP, as an authenticator app computes it (RFC 6238, SHA-1, 6 digits, 30 s) ───

function base32Decode(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const character of text.replaceAll('=', '').toUpperCase())
    bits += alphabet.indexOf(character).toString(2).padStart(5, '0')
  const bytes: number[] = []
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(Number.parseInt(bits.slice(index, index + 8), 2))
  return Buffer.from(bytes)
}

function totp(seed: string, at: number = Date.now()): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)))
  const digest = createHmac('sha1', base32Decode(seed)).update(counter).digest()
  const offset = (digest.at(-1) ?? 0) & 0xf
  const value = digest.readUInt32BE(offset) & 0x7f_ff_ff_ff
  return String(value % 1_000_000).padStart(6, '0')
}

if (reason === undefined) {
  const parent: BaoApi = createBaoApi({origin: addr, token: rootToken})
  const withToken = (token: string): BaoApi => createBaoApi({origin: addr, token})

  /** A setup request that must succeed. The reply carries no secret worth hiding: only the status and error text. */
  const must = async (method: 'GET' | 'POST' | 'LIST', path: string, body?: unknown) => {
    const reply = await parent(method, path, body)
    if (reply.status >= 300)
      throw new Error(`${method} ${path}: HTTP ${reply.status} ${JSON.stringify(reply.body).slice(0, 300)}`)
    return reply.body as {data: Record<string, unknown>}
  }

  const issue = async (path: string, body: Record<string, unknown>): Promise<string> => {
    const reply = await parent('POST', path, body)
    const token = (reply.body as {auth?: {client_token?: string}} | null)?.auth?.client_token
    if (reply.status !== 200 || token === undefined)
      throw new Error(`could not issue a token at ${path}: HTTP ${reply.status}`)
    return token
  }

  /** The store's public name is a made-up host the compose network serves; the client reaches it on loopback. */
  const toLoopback: FetchFn = (url, init) => {
    const rewritten = String(url).replace(`https://${host}/`, `${addr}/`)
    return globalThis.fetch(rewritten, init)
  }

  const env = {VAULT_HOST: host}
  const home = mkdtempSync(join(tmpdir(), 'auth-it-'))
  const keyDir = mkdtempSync(join(tmpdir(), 'auth-it-key-'))
  let publicKeyText = ''

  /** A session store that releases one given token, the way the helper releases the Keychain item. */
  const holding = (token: string, options: Parameters<typeof fakeSessionStore>[0] = {}) =>
    fakeSessionStore({release: {ok: true, token: sessionToken(token), origin: `https://${host}`}, ...options})

  const operatorToken = () => issue('auth/token/create', {policies: ['operator'], ttl: '1h', no_parent: true})

  const depsFor = (session: ReturnType<typeof holding>) => ({env, fetch: toLoopback, session: session.store, home})

  describe('the sign-in and token lifecycle commands against a local store', () => {
    beforeAll(async () => {
      const child = await issue('auth/token/create', {policies: ['root'], ttl: '1h'})
      await applyConfiguration(
        loadConfiguration(),
        {host, oidcClientSecret: 'integration-oidc-client-secret-0000000000'},
        'root',
        {api: withToken(child), log: () => {}, showEnrolment: () => {}, enrolmentTerminal: true},
      )
      const keygen = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(keyDir, 'k')], {
        stdout: 'ignore',
        stderr: 'ignore',
      })
      if ((await keygen.exited) !== 0) throw new Error('ssh-keygen is required')
      publicKeyText = (await Bun.file(join(keyDir, 'k.pub')).text()).trim()
    })

    it('issues a status token that is orphan, not renewable, 90 days and holds only the status policy', async () => {
      const session = holding(await operatorToken())
      const result = await runStatusTokenIssue({consumer: 'workstation'}, depsFor(session))
      expect(result.ok, result.ok ? '' : result.message).toBe(true)
      const file = readStatusToken(statusTokenPath(home, 'workstation'), new Date())
      expect(file.ok).toBe(true)
      if (!file.ok) return
      const looked = await parent('POST', 'auth/token/lookup-accessor', {accessor: file.record.accessor})
      const data = (looked.body as {data: Record<string, unknown>}).data
      expect(data).toMatchObject({
        orphan: true,
        renewable: false,
        policies: ['status'],
        explicit_max_ttl: 7_776_000,
        role: 'status',
        meta: {consumer: 'workstation'},
      })
      expect(data.ttl as number).toBeGreaterThan(7_776_000 - 120)
      expect(data.ttl as number).toBeLessThanOrEqual(7_776_000)
    })

    it('lets the status token read config/hosts and no other path, and sign a status certificate only', async () => {
      await parent('POST', 'kv/data/vpn/canary', {data: {value: 'not-a-secret'}})
      const opened = await openSession({tier: 'status', command: 'status'}, {env, fetch: toLoopback, home})
      if (!opened.ok || opened.session.kind !== 'store') throw new Error('expected a status session')
      const {api} = opened.session
      expect(await readHosts(api)).toMatchObject({ok: true})
      expect(await readSecret(api, 'vpn/canary')).toEqual({ok: false, reason: 'denied'})
      const signed = await signCertificate(api, 'status', publicKeyText)
      expect(signed.ok).toBe(true)
      if (signed.ok) {
        await Bun.write(join(keyDir, 'status-cert.pub'), signed.certificate)
        const inspect = Bun.spawn(['ssh-keygen', '-L', '-f', join(keyDir, 'status-cert.pub')], {
          stdout: 'pipe',
          stderr: 'ignore',
        })
        const text = await new Response(inspect.stdout).text()
        expect(text).toMatch(/Principals:\s+infra-status\s/)
        expect(text).toMatch(/Extensions: \(none\)/)
      }
      expect(await signCertificate(api, 'operator', publicKeyText)).toEqual({ok: false, reason: 'denied'})
    })

    it('keeps the status token alive after the operator token that issued it logs out', async () => {
      const issuer = await operatorToken()
      const issued = await runStatusTokenIssue({consumer: 'survivor'}, depsFor(holding(issuer)))
      expect(issued.ok).toBe(true)
      const out = await runLogout(depsFor(holding(issuer)))
      expect(out).toMatchObject({ok: true, remote: 'revoked'})
      expect((await withToken(issuer)('GET', 'kv/data/config/hosts')).status).toBe(403)
      const opened = await openSession(
        {tier: 'status', command: 'status', consumer: 'survivor'},
        {env, fetch: toLoopback, home},
      )
      if (!opened.ok || opened.session.kind !== 'store') throw new Error('expected a status session')
      expect((await signCertificate(opened.session.api, 'status', publicKeyText)).ok).toBe(true)
    })

    it('stops the status token signing after explicit revocation, by consumer and by accessor', async () => {
      const operator = await operatorToken()
      const statusRead = async (consumer: string) => {
        const opened = await openSession({tier: 'status', command: 'status', consumer}, {env, fetch: toLoopback, home})
        if (!opened.ok || opened.session.kind !== 'store') throw new Error('expected a status session')
        return signCertificate(opened.session.api, 'status', publicKeyText)
      }
      /** Signs with a token string kept from before the revocation, not with whatever the file holds now. */
      const signWith = (token: string) =>
        signCertificate(
          (method, path, body) => createTransport({origin: addr})(method, path, {token, body}),
          'status',
          publicKeyText,
        )
      const keepToken = (consumer: string) => {
        const file = readStatusToken(statusTokenPath(home, consumer), new Date())
        if (!file.ok) throw new Error(`expected the ${consumer} token file`)
        return file.record
      }

      const survivor = keepToken('survivor')
      expect((await statusRead('survivor')).ok).toBe(true)
      expect((await signWith(survivor.token)).ok).toBe(true)
      const revoked = await runStatusTokenRevoke({consumer: 'survivor'}, depsFor(holding(operator)))
      expect(revoked.ok, revoked.ok ? '' : revoked.message).toBe(true)
      expect(existsSync(statusTokenPath(home, 'survivor'))).toBe(false)
      // By consumer: the token that was in the file is now refused, not merely missing from disk.
      expect(await signWith(survivor.token)).toEqual({ok: false, reason: 'denied'})

      const workstation = keepToken('workstation')
      expect((await statusRead('workstation')).ok).toBe(true)
      expect((await signWith(workstation.token)).ok).toBe(true)
      const byAccessor = await runStatusTokenRevoke({accessor: workstation.accessor}, depsFor(holding(operator)))
      expect(byAccessor.ok, byAccessor.ok ? '' : byAccessor.message).toBe(true)
      expect(existsSync(statusTokenPath(home, 'workstation'))).toBe(false)
      // By accessor: the same.
      expect(await signWith(workstation.token)).toEqual({ok: false, reason: 'denied'})
    })

    it('records the issuing origin in the status token file, and sends nothing to the store when the origin is another vault', async () => {
      const operator = await operatorToken()
      const issued = await runStatusTokenIssue({consumer: 'bound'}, depsFor(holding(operator)))
      expect(issued.ok, issued.ok ? '' : issued.message).toBe(true)
      const file = readStatusToken(statusTokenPath(home, 'bound'), new Date())
      if (!file.ok) throw new Error('expected the bound token file')
      expect(file.record.origin).toBe(`https://${host}`)

      // Both credentials come from `https://${host}` but VAULT_HOST now resolves to another vault: no request at all.
      let requests = 0
      const counting: FetchFn = async () => {
        requests += 1
        throw new Error('no request may leave in this test')
      }
      const elsewhere = {env: {VAULT_HOST: 'other.example.test'}, fetch: counting, home}
      const status = await openSession({tier: 'status', command: 'status', consumer: 'bound'}, elsewhere)
      expect(status).toMatchObject({ok: false, reason: 'origin-mismatch'})
      const session = holding(operator)
      const revoked = await runRevokeAll({...elsewhere, session: session.store})
      expect(revoked.ok).toBe(false)
      expect(revoked.message).toContain(
        `was issued by https://${host}, but VAULT_HOST resolves to https://other.example.test`,
      )
      const listed = await runStatusTokenList({json: false}, {...elsewhere, session: holding(operator).store})
      expect(listed.ok).toBe(false)
      expect(requests).toBe(0)
      // The token was not touched: it still reads on the vault that issued it.
      expect((await withToken(file.record.token)('GET', 'kv/data/config/hosts')).status).toBe(200)
      expect(session.calls).toEqual(['release'])
      await runStatusTokenRevoke({consumer: 'bound'}, depsFor(holding(operator)))
    })

    it('refuses to revoke an operator accessor through status-token revoke, and treats a gone accessor as gone', async () => {
      const operator = await operatorToken()
      const target = await operatorToken()
      const targetAccessor = (
        (await withToken(target)('GET', 'auth/token/lookup-self')).body as {data: {accessor: string}}
      ).data.accessor
      const refused = await runStatusTokenRevoke({accessor: targetAccessor}, depsFor(holding(operator)))
      expect(refused.ok === false && refused.message).toContain('not a status token')
      expect((await withToken(target)('GET', 'kv/data/config/hosts')).status).toBe(200)
      const gone = await runStatusTokenRevoke({accessor: 'doesnotexist-0000000000'}, depsFor(holding(operator)))
      expect(gone.ok && gone.lines.join('\n')).toContain('already')
    })

    it('rotates: the new token works, the old one is revoked, and the list shows one token and no token text', async () => {
      const operator = await operatorToken()
      const deps = depsFor(holding(operator))
      expect((await runStatusTokenIssue({consumer: 'rotating'}, deps)).ok).toBe(true)
      const first = readStatusToken(statusTokenPath(home, 'rotating'), new Date())
      if (!first.ok) throw new Error('expected a token file')
      const rotated = await runStatusTokenIssue({consumer: 'rotating', replace: true}, deps)
      expect(rotated.ok, rotated.ok ? '' : rotated.message).toBe(true)
      const second = readStatusToken(statusTokenPath(home, 'rotating'), new Date())
      if (!second.ok) throw new Error('expected a rotated token file')
      expect(second.record.accessor).not.toBe(first.record.accessor)
      expect((await withToken(first.record.token)('GET', 'kv/data/config/hosts')).status).toBe(403)
      expect((await withToken(second.record.token)('GET', 'kv/data/config/hosts')).status).toBe(200)

      const listed = await runStatusTokenList({json: false}, deps)
      expect(listed.ok).toBe(true)
      const text = listed.ok ? listed.lines.join('\n') : ''
      expect(text).toContain(second.record.accessor)
      expect(text).not.toContain(first.record.accessor)
      expect(text).not.toContain(second.record.token)
      expect(text).not.toContain(operator)
    })

    it('sends the store a real sign-in request, takes the Dex URL and gets a real refusal for a bad code', async () => {
      const session = fakeSessionStore()
      const opened: string[] = []
      const result = await runLogin({
        env,
        fetch: toLoopback,
        session: session.store,
        isTty: true,
        promptCode: async () => '000000',
        listen: () => ({
          port: 8250,
          arm: () => {},
          wait: async () => {
            await Bun.sleep(50)
            return {kind: 'timeout' as const}
          },
          close: () => {},
        }),
        openBrowser: async url => {
          opened.push(url)
          return true
        },
        callbackTimeoutMs: 50,
      })
      // The browser never returns here, so the run ends at the timeout, after a real auth_url.
      expect(result.ok === false && result.message).toContain('Timed out')
      expect(opened).toHaveLength(1)
      const url = new URL(opened[0] ?? '')
      expect(url.protocol).toBe('https:')
      expect(url.hostname).toBe(host)
      expect(url.pathname).toContain('/dex/auth')
      expect(url.searchParams.get('state')).toBeTruthy()
      expect(url.searchParams.get('code_challenge')).toBeTruthy()
      expect(url.searchParams.get('scope')).toContain('federated:id')
      expect(url.searchParams.get('scope')).not.toContain('offline_access')
      expect(session.calls).toEqual(['confirm'])
    })

    it('gets an empty sign-in URL from the store for a redirect the role does not allow', async () => {
      const reply = await fetch(`${addr}/v1/auth/oidc/oidc/auth_url`, {
        method: 'POST',
        body: JSON.stringify({role: 'operator', redirect_uri: 'http://localhost:9999/evil', client_nonce: 'n'}),
      })
      expect((await reply.json()) as {data?: {auth_url?: string}}).toMatchObject({data: {auth_url: ''}})
    })

    describe('the code step, on a userpass mount guarded by the same TOTP method', () => {
      let seed = ''
      /** A synthesized callback that signs in through userpass and returns the store's own MFA requirement. */
      const throughUserpass: FetchFn = async (url, init) => {
        const text = String(url)
        if (text.endsWith('/auth/oidc/oidc/auth_url')) {
          return new Response(JSON.stringify({data: {auth_url: `https://${host}/dex/auth?state=it-state`}}), {
            status: 200,
          })
        }
        if (text.includes('/auth/oidc/oidc/callback')) {
          return globalThis.fetch(`${addr}/v1/auth/userpass/login/alice`, {
            method: 'POST',
            body: JSON.stringify({password: 'a-password-for-tests'}),
          })
        }
        return toLoopback(url, init)
      }
      const loginWith = (code: string) => {
        const session = fakeSessionStore()
        return {
          session,
          run: () =>
            runLogin({
              env,
              fetch: throughUserpass,
              session: session.store,
              isTty: true,
              promptCode: async () => code,
              listen: () => ({
                port: 8250,
                arm: () => {},
                wait: async () => ({kind: 'callback' as const, state: 'it-state', code: 'dex-code', error: null}),
                close: () => {},
              }),
              openBrowser: async () => true,
            }),
        }
      }

      beforeAll(async () => {
        await must('POST', 'sys/auth/userpass', {type: 'userpass'})
        const mounts = (await must('GET', 'sys/auth')).data as Record<string, {accessor: string} | undefined>
        const accessor = mounts['userpass/']?.accessor ?? ''
        await must('POST', 'auth/userpass/users/alice', {
          password: 'a-password-for-tests',
          token_policies: ['operator'],
        })
        const entity = (await must('POST', 'identity/entity', {name: 'it-alice'})).data.id as string
        await must('POST', 'identity/entity-alias', {name: 'alice', canonical_id: entity, mount_accessor: accessor})
        const methodId = ((await must('LIST', 'identity/mfa/method/totp')).data.keys as string[])[0]
        if (methodId === undefined) throw new Error('the configured TOTP method is missing')
        await must('POST', 'identity/mfa/login-enforcement/it-userpass', {
          mfa_method_ids: [methodId],
          auth_method_accessors: [accessor],
        })
        const url = (
          await must('POST', 'identity/mfa/method/totp/admin-generate', {method_id: methodId, entity_id: entity})
        ).data.url as string
        seed = new URL(url).searchParams.get('secret') ?? ''
        if (seed === '') throw new Error('no TOTP seed')
      })

      it('issues no token for a wrong code, and stores nothing', async () => {
        const attempt = loginWith('000000')
        const result = await attempt.run()
        expect(result.ok).toBe(false)
        expect(result.ok === false && result.message).toContain('30-second')
        expect(attempt.session.calls).toEqual(['confirm'])
      })

      it('completes with the right code: the token is real, operator-scoped and stored only through the helper', async () => {
        const code = totp(seed)
        const attempt = loginWith(code)
        const result = await attempt.run()
        expect(result.ok, result.ok ? '' : result.message).toBe(true)
        expect(attempt.session.calls).toEqual(['confirm', 'save'])
        const [saved] = attempt.session.saved
        expect(saved).toBeDefined()
        // The session is stored with the vault that issued it: the origin the sign-in went to.
        expect(attempt.session.savedOrigins).toEqual([`https://${host}`])
        const self = await withToken(saved ?? '')('GET', 'auth/token/lookup-self')
        expect((self.body as {data: {policies: string[]}}).data.policies).toContain('operator')
        expect((await withToken(saved ?? '')('GET', 'kv/data/config/hosts')).status).toBe(200)
        // The same code, used again in its window, is refused and issues no token.
        const again = loginWith(code)
        const refused = await again.run()
        expect(refused.ok).toBe(false)
        expect(again.session.calls).toEqual(['confirm'])
      })
    })

    it('renews an operator-policy token on release: the TTL grows as time passes, is capped at the maximum, and a lapsed token is only refused', async () => {
      // A 12 second TTL under a 15 second maximum stands in for the role's 1 hour under 8 hours.
      const token = await issue('auth/token/create', {
        policies: ['operator'],
        ttl: '12s',
        explicit_max_ttl: '15s',
        no_parent: true,
      })
      const remaining = async () =>
        ((await withToken(token)('GET', 'auth/token/lookup-self')).body as {data: {ttl: number}}).data.ttl
      const release = async () => {
        const outcome = await openSession(
          {tier: 'operator', command: 'gateway deploy'},
          {env, fetch: toLoopback, session: holding(token).store, home},
        )
        if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
        return outcome.session
      }

      await Bun.sleep(4000)
      const before = await remaining()
      expect(before).toBeLessThanOrEqual(9)
      const renewed = await release()
      expect(renewed.renewal.state).toBe('renewed')
      const after = await remaining()
      expect(after).toBeGreaterThan(before)
      // The maximum binds: a full renewal would give 12 seconds, and only about 11 are left under the cap.
      expect(after).toBeLessThan(12)

      // At the maximum a renewal still succeeds (capped) and the command can run.
      const atMax = await release()
      expect(atMax.renewal.state).toBe('renewed')
      expect((await atMax.api('GET', 'kv/data/config/hosts')).kind).toBe('reply')

      // Past the maximum the token is gone: the renewal fails quietly and the command's own request is refused.
      await Bun.sleep(13_000)
      const lapsed = await release()
      expect(lapsed.renewal).toEqual({state: 'failed'})
      expect(await lapsed.api('GET', 'kv/data/config/hosts')).toMatchObject({kind: 'reply', status: 403})
    }, 60_000)

    it('makes no helper call and no store request under GITHUB_ACTIONS=true', async () => {
      const session = fakeSessionStore()
      const requests: string[] = []
      const recording: FetchFn = (url, init) => {
        requests.push(String(url))
        return toLoopback(url, init)
      }
      for (const tier of ['operator', 'status'] as const) {
        const outcome = await openSession(
          {tier, command: 'status snapshot'},
          {env: {...env, GITHUB_ACTIONS: 'true'}, fetch: recording, session: session.store, home},
        )
        expect(outcome).toEqual({ok: true, session: {kind: 'actions'}})
      }
      expect(session.calls).toEqual([])
      expect(requests).toEqual([])
    })

    describe('the Discord launcher token', () => {
      const launch = (spawned: {argv: string[]; env: Record<string, string>}[]) =>
        launchMcp('discord', {
          env,
          fetch: toLoopback,
          home,
          spawn: (argv, options) => {
            spawned.push({argv, env: options.env})
            return {exited: Promise.resolve(0), kill: () => {}}
          },
        })

      it('is not issued until its record exists, and then reads exactly that record', async () => {
        const operator = await operatorToken()
        const before = await runStatusTokenIssue({role: 'mcp-discord'}, depsFor(holding(operator)))
        expect(before.ok).toBe(false)
        expect(existsSync(serviceTokenPath(home, 'mcp-discord'))).toBe(false)

        const written = await withToken(operator)('POST', 'kv/data/mcp/discord', {
          data: {MCP_DISCORD_TOKEN: 'not-a-real-bot-token', MCP_DISCORD_GUILD_ID: '99'},
        })
        expect(written.status).toBe(200)
        await parent('POST', 'kv/data/gateway/deploy', {data: {DISCORD_TOKEN: 'not-the-gateway-bot'}})

        const issued = await runStatusTokenIssue({role: 'mcp-discord'}, depsFor(holding(operator)))
        expect(issued.ok, issued.ok ? '' : issued.message).toBe(true)
        const file = readStatusToken(serviceTokenPath(home, 'mcp-discord'), new Date())
        if (!file.ok) throw new Error('expected the service token file')
        const looked = await parent('POST', 'auth/token/lookup-accessor', {accessor: file.record.accessor})
        expect((looked.body as {data: Record<string, unknown>}).data).toMatchObject({
          orphan: true,
          renewable: false,
          policies: ['mcp-discord'],
          explicit_max_ttl: 7_776_000,
          role: 'mcp-discord',
        })
        const bound = withToken(file.record.token)
        expect((await bound('GET', 'kv/data/mcp/discord')).status).toBe(200)
        for (const path of ['kv/data/gateway/deploy', 'kv/data/config/hosts', 'kv/data/vpn/address']) {
          expect((await bound('GET', path)).status, path).toBe(403)
        }
        expect((await bound('POST', 'ssh/sign/operator', {public_key: publicKeyText})).status).toBe(403)
        expect((await bound('POST', 'auth/token/create/mcp-discord', {})).status).toBe(403)
      })

      it('lets the launcher start the container with exactly the two names from the record, over a real store', async () => {
        const spawned: {argv: string[]; env: Record<string, string>}[] = []
        const result = await launch(spawned)
        expect(result).toEqual({ok: true, exitCode: 0})
        expect(spawned).toHaveLength(1)
        expect(spawned[0]?.env.DISCORD_TOKEN).toBe('not-a-real-bot-token')
        expect(spawned[0]?.env.DISCORD_GUILD_ID).toBe('99')
        expect(JSON.stringify(spawned[0])).not.toContain('not-the-gateway-bot')
      })

      it('is listed beside the status tokens, and revoking it stops the next launch', async () => {
        const operator = await operatorToken()
        const listed = await runStatusTokenList({json: true}, depsFor(holding(operator)))
        expect(listed.ok && listed.rows.some(row => row.role === 'mcp-discord')).toBe(true)
        expect(listed.ok && JSON.stringify(listed.rows)).not.toContain('hvs.')

        const revoked = await runStatusTokenRevoke({role: 'mcp-discord'}, depsFor(holding(operator)))
        expect(revoked.ok, revoked.ok ? '' : revoked.message).toBe(true)
        expect(existsSync(serviceTokenPath(home, 'mcp-discord'))).toBe(false)
        const spawned: {argv: string[]; env: Record<string, string>}[] = []
        expect((await launch(spawned)).ok).toBe(false)
        expect(spawned).toEqual([])
      })
    })

    it('revoke-all ends every token, the caller last, and the caller is not covered by the OIDC prefix', async () => {
      const caller = await operatorToken()
      const other = await operatorToken()
      const issuer = await operatorToken()
      expect((await runStatusTokenIssue({consumer: 'sweep'}, depsFor(holding(issuer)))).ok).toBe(true)
      const sweepFile = readStatusToken(statusTokenPath(home, 'sweep'), new Date())
      if (!sweepFile.ok) throw new Error('expected the sweep token file')
      const snapshot = await issue('auth/token/create/snapshot', {ttl: '1h', explicit_max_ttl: '1h'})
      expect((await runStatusTokenIssue({role: 'mcp-discord'}, depsFor(holding(issuer)))).ok).toBe(true)
      const discordFile = readStatusToken(serviceTokenPath(home, 'mcp-discord'), new Date())
      if (!discordFile.ok) throw new Error('expected the Discord token file')
      const alive = async (token: string) => (await withToken(token)('GET', 'kv/data/config/hosts')).status

      expect(await alive(sweepFile.record.token)).toBe(200)
      expect((await withToken(discordFile.record.token)('GET', 'kv/data/mcp/discord')).status).toBe(200)
      expect(await alive(other)).toBe(200)
      const session = holding(caller)
      const result = await runRevokeAll(depsFor(session))
      expect(result.ok, result.message).toBe(true)
      expect(session.calls).toEqual(['release', 'clear'])

      // A status read and a privileged read both fail afterwards, as does every other token, the init root token included.
      expect(await alive(sweepFile.record.token)).toBe(403)
      // The Discord launcher token is orphan, so the OIDC prefix does not reach it: the accessor sweep does.
      expect((await withToken(discordFile.record.token)('GET', 'kv/data/mcp/discord')).status).toBe(403)
      expect(await alive(caller)).toBe(403)
      expect(await alive(other)).toBe(403)
      expect(await alive(issuer)).toBe(403)
      expect((await withToken(snapshot)('GET', 'sys/storage/raft/snapshot')).status).toBe(403)
      expect(await alive(rootToken)).toBe(403)
      rmSync(home, {recursive: true, force: true})
      rmSync(keyDir, {recursive: true, force: true})
    })
  })
} else {
  it.skip(`integration tests against a local store are skipped: ${reason}`, () => {})
}
