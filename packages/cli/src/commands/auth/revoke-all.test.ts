import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  fakeSessionStore,
  fakeStore,
  forbiddenFetch,
  refusal,
  SESSION_TOKEN_TEXT,
  type FakeReply,
  type RecordedCall,
} from '../../lib/vault/__fixtures__/fakes'
import {serviceTokenPath, writeStatusToken} from '../../lib/vault/status-token-file'
import {launchMcp} from '../mcp-launch'
import {revokeAllAction, runRevokeAll} from './revoke-all'

const STATUS_TOKEN = 'hvs.status-token-for-tests-00000001'
const SELF_ACCESSOR = 'acc-self'
const LATE_TOKEN = 'hvs.late-status-token-0000000001'
const DISCORD_LAUNCHER_TOKEN = 'hvs.discord-launcher-token-0000001'

/**
 * A store that remembers which tokens are alive. Each token has an accessor; revoking an accessor kills its token, and
 * revoking the OIDC prefix kills every token it issued (the caller's included).
 */
function statefulStore(
  options: {
    failAccessor?: string
    selfIsOidc?: boolean
    /** A status token is minted when the first sweep revoke happens, i.e. after the first list and before the prefix. */
    lateToken?: boolean
    /** What the lookup-self after the prefix revoke answers, instead of the real state. */
    afterPrefix?: 'unreachable' | 500 | 400
    /** What a sweep revoke of this accessor answers, instead of revoking it. */
    sweepReply?: {accessor: string; reply: {status: number; body?: unknown}}
    /** What a direct revoke-self answers, instead of revoking. */
    directRevoke?: 500 | 'unreachable'
    /** A Discord launcher token is alive too: orphan, so no OIDC prefix revoke reaches it. */
    discordToken?: boolean
  } = {},
) {
  const tokens = new Map<string, {accessor: string; oidc: boolean; alive: boolean}>([
    [SESSION_TOKEN_TEXT, {accessor: SELF_ACCESSOR, oidc: options.selfIsOidc ?? true, alive: true}],
    [STATUS_TOKEN, {accessor: 'acc-status', oidc: false, alive: true}],
    ['hvs.other-operator-token-0000001', {accessor: 'acc-other', oidc: true, alive: true}],
    ['hvs.snapshot-token-for-tests-001', {accessor: 'acc-snapshot', oidc: false, alive: true}],
  ])
  if (options.discordToken === true) {
    tokens.set(DISCORD_LAUNCHER_TOKEN, {accessor: 'acc-discord', oidc: false, alive: true})
  }
  const order: string[] = []
  let prefixed = false
  const live = (call: RecordedCall) => (call.token === undefined ? undefined : tokens.get(call.token))
  const alive = (call: RecordedCall): boolean => live(call)?.alive === true
  const denied: FakeReply = {status: 403, body: {errors: ['permission denied']}}
  const store = fakeStore({
    'GET auth/token/lookup-self': call => {
      if (prefixed && options.afterPrefix === 'unreachable') throw new Error('connection reset')
      if (prefixed && typeof options.afterPrefix === 'number') return {status: options.afterPrefix}
      return alive(call) ? {status: 200, body: {data: {accessor: live(call)?.accessor}}} : denied
    },
    'LIST auth/token/accessors': call =>
      alive(call)
        ? {status: 200, body: {data: {keys: [...tokens.values()].filter(t => t.alive).map(t => t.accessor)}}}
        : denied,
    'POST auth/token/revoke-accessor': call => {
      if (!alive(call)) return denied
      const accessor = (call.body as {accessor: string}).accessor
      order.push(`accessor:${accessor}`)
      if (options.lateToken === true && !tokens.has(LATE_TOKEN)) {
        tokens.set(LATE_TOKEN, {accessor: 'acc-late', oidc: false, alive: true})
      }
      if (accessor === options.failAccessor) return {status: 500}
      if (accessor === options.sweepReply?.accessor) return options.sweepReply.reply
      for (const token of tokens.values()) if (token.accessor === accessor) token.alive = false
      return {status: 204}
    },
    'POST sys/leases/revoke-prefix/auth/oidc': call => {
      if (!alive(call)) return denied
      order.push('prefix')
      prefixed = true
      for (const token of tokens.values()) if (token.oidc) token.alive = false
      return {status: 204}
    },
    'POST auth/token/revoke-self': call => {
      if (options.directRevoke === 'unreachable') throw new Error('connection reset')
      if (options.directRevoke === 500) return {status: 500}
      if (!alive(call)) return denied
      order.push('revoke-self')
      const token = live(call)
      if (token !== undefined) token.alive = false
      return {status: 204}
    },
    'GET kv/data/config/hosts': call => (alive(call) ? {status: 200, body: {data: {data: {}}}} : denied),
    'GET kv/data/mcp/discord': call =>
      alive(call)
        ? {
            status: 200,
            body: {
              data: {
                data: {MCP_DISCORD_TOKEN: 'discord-mcp-credential', MCP_DISCORD_GUILD_ID: '1'},
                metadata: {version: 1},
              },
            },
          }
        : denied,
    'GET kv/data/gateway/discord': call => (alive(call) ? {status: 200, body: {data: {data: {}}}} : denied),
  })
  return {store, order, tokens}
}

function harness(options: Parameters<typeof statefulStore>[0] = {}) {
  const state = statefulStore(options)
  const session = fakeSessionStore()
  return {
    ...state,
    session,
    deps: {env: {VAULT_HOST: 'vault.example.test'}, fetch: state.store.fetch, session: session.store},
  }
}

describe('runRevokeAll: the Discord launcher token', () => {
  it('ends it with every other token, and the next launch fails with the reissue step', async () => {
    const home = mkdtempSync(join(tmpdir(), 'revoke-all-discord-'))
    try {
      writeStatusToken(
        serviceTokenPath(home, 'mcp-discord'),
        {
          version: 1,
          consumer: 'mcp-discord',
          origin: 'https://vault.example.test',
          accessor: 'acc-discord',
          token: DISCORD_LAUNCHER_TOKEN,
          issuedAt: '2026-12-01T00:00:00.000Z',
          expiresAt: '2027-02-01T00:00:00.000Z',
        },
        {replace: false},
      )
      const h = harness({discordToken: true})
      const launches: string[][] = []
      const launch = () =>
        launchMcp('discord', {
          env: {VAULT_HOST: 'vault.example.test'},
          fetch: h.store.fetch,
          home,
          now: () => new Date('2026-12-05T12:00:00Z'),
          spawn: argv => {
            launches.push(argv)
            return {exited: Promise.resolve(0), kill: () => {}}
          },
        })
      // Before: the launcher token reads its record and starts the container.
      expect((await launch()).ok).toBe(true)
      expect(launches).toHaveLength(1)

      const result = await runRevokeAll(h.deps)
      expect(result.ok).toBe(true)
      // The reissue hint is the one that works over the old file: a plain `issue` refuses while the file exists.
      expect(result.message).toContain('infra auth status-token issue --role mcp-discord --replace')
      expect(h.order).toContain('accessor:acc-discord')
      expect(h.tokens.get(DISCORD_LAUNCHER_TOKEN)?.alive).toBe(false)

      // After: the next launch is refused, and nothing starts.
      const after = await launch()
      expect(after.ok).toBe(false)
      expect(after.ok ? '' : after.message).toContain('infra auth status-token issue --role mcp-discord --replace')
      expect(launches).toHaveLength(1)
    } finally {
      rmSync(home, {recursive: true, force: true})
    }
  })
})

describe('runRevokeAll', () => {
  it('revokes the other accessors first, then the OIDC prefix, and the caller last', async () => {
    const h = harness()
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(true)
    const accessorOrder = h.order.filter(step => step.startsWith('accessor:')).toSorted()
    expect(accessorOrder).toEqual(['accessor:acc-other', 'accessor:acc-snapshot', 'accessor:acc-status'])
    expect(h.order.indexOf('prefix')).toBeGreaterThan(h.order.lastIndexOf(accessorOrder.at(-1) ?? ''))
    expect(h.order.at(-1)).toBe('prefix')
    expect(h.order).not.toContain(`accessor:${SELF_ACCESSOR}`)
    expect(h.session.calls).toEqual(['release', 'clear'])
    expect(h.session.reasons).toEqual(['auth revoke-all'])
  })

  it('leaves both a status read and a privileged read refused afterwards', async () => {
    const h = harness()
    await runRevokeAll(h.deps)
    const api = (token: string, path: string) =>
      h.store.fetch(`https://vault.example.test/v1/${path}`, {headers: {'X-Vault-Token': token}})
    expect((await api(STATUS_TOKEN, 'kv/data/config/hosts')).status).toBe(403)
    expect((await api(SESSION_TOKEN_TEXT, 'kv/data/gateway/discord')).status).toBe(403)
  })

  it('ends a caller token that the OIDC prefix does not cover, with revoke-self', async () => {
    const h = harness({selfIsOidc: false})
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(true)
    expect(h.order.at(-1)).toBe('revoke-self')
    expect(h.tokens.get(SESSION_TOKEN_TEXT)?.alive).toBe(false)
  })

  it('stops before the prefix and keeps the session when an accessor cannot be revoked', async () => {
    const h = harness({failAccessor: 'acc-other'})
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.message).toContain('1 of 3')
    expect(h.order).not.toContain('prefix')
    expect(h.session.calls).toEqual(['release'])
    expect(h.tokens.get(SESSION_TOKEN_TEXT)?.alive).toBe(true)
  })

  it('stops with `infra login` guidance and revokes nothing when the session has expired', async () => {
    const h = harness()
    const own = h.tokens.get(SESSION_TOKEN_TEXT)
    if (own !== undefined) own.alive = false
    const result = await runRevokeAll(h.deps)
    expect(result.ok === false && result.message).toContain('infra login')
    expect(h.order).toEqual([])
    expect(h.store.calls).toHaveLength(1)
  })

  it('makes no network call when Touch ID is refused', async () => {
    const network = forbiddenFetch()
    const h = harness()
    const session = fakeSessionStore({release: refusal('denied')})
    const result = await runRevokeAll({...h.deps, session: session.store, fetch: network.fetch})
    expect(result.ok).toBe(false)
    expect(network.calls()).toBe(0)
  })

  it('does not run in GitHub Actions', async () => {
    const network = forbiddenFetch()
    const h = harness()
    const result = await runRevokeAll({...h.deps, env: {GITHUB_ACTIONS: 'true'}, fetch: network.fetch})
    expect(result.ok).toBe(false)
    expect(h.session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('does not renew the session it is about to end', async () => {
    const h = harness()
    await runRevokeAll(h.deps)
    expect(h.store.renewals).toEqual([])
  })

  it('mentions the host snapshot token, which the sweep revokes too', async () => {
    const result = await runRevokeAll(harness().deps)
    expect(result.message).toContain('snapshot')
  })
})

describe('runRevokeAll: revoking the caller itself must be confirmed', () => {
  it.each([
    ['the store stops answering', {afterPrefix: 'unreachable'}, 'could not be reached'],
    ['the store answers HTTP 500', {afterPrefix: 500}, 'HTTP 500'],
    ['the store answers HTTP 400', {afterPrefix: 400}, 'HTTP 400'],
  ] as const)(
    'is not a success when after the prefix revoke %s: the Keychain item is kept',
    async (_name, options, text) => {
      const h = harness(options)
      const result = await runRevokeAll(h.deps)
      expect(result.ok).toBe(false)
      expect(result.message).toContain('NOT confirmed')
      expect(result.message).toContain(text)
      expect(result.message).toContain('infra auth revoke-all')
      expect(h.session.calls).toEqual(['release'])
    },
  )

  it('is a success on a confirmed 403 after the prefix revoke, and clears the Keychain item', async () => {
    const h = harness()
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('revoked with the OIDC prefix')
    expect(result.message).toContain('confirmed')
    expect(h.session.calls).toEqual(['release', 'clear'])
  })

  it('is a success on a confirmed direct revoke when the prefix did not cover the token', async () => {
    const h = harness({selfIsOidc: false})
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('revoked directly')
    expect(h.session.calls).toEqual(['release', 'clear'])
  })

  it.each([[500], ['unreachable']] as const)(
    'is not a success when the direct revoke answers %j: the Keychain item is kept',
    async directRevoke => {
      const h = harness({selfIsOidc: false, directRevoke})
      const result = await runRevokeAll(h.deps)
      expect(result.ok).toBe(false)
      expect(result.message).toContain('NOT confirmed')
      expect(h.session.calls).toEqual(['release'])
    },
  )

  it('sends sync=true with the prefix revoke, so the answer comes after the revocation is done', async () => {
    const h = harness()
    await runRevokeAll(h.deps)
    const prefix = h.store.calls.find(call => call.path === 'sys/leases/revoke-prefix/auth/oidc')
    expect(prefix?.body).toEqual({sync: true})
  })
})

describe('runRevokeAll: a token issued while the sweep runs', () => {
  it('lists the accessors again before the caller goes, revokes a token minted in between and reports it', async () => {
    const h = harness({lateToken: true})
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(true)
    expect(h.tokens.get(LATE_TOKEN)?.alive).toBe(false)
    expect(h.order).toContain('accessor:acc-late')
    expect(h.order.indexOf('accessor:acc-late')).toBeLessThan(h.order.indexOf('prefix'))
    expect(result.message).toContain('1 more token appeared during the sweep and was revoked')
    expect(h.store.calls.filter(call => call.method === 'LIST')).toHaveLength(2)
  })

  it('says nothing about late tokens when none appeared', async () => {
    const result = await runRevokeAll(harness().deps)
    expect(result.message).not.toContain('appeared')
  })

  it('stops with the session intact when a late token cannot be revoked', async () => {
    const h = harness({lateToken: true, failAccessor: 'acc-late'})
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('appeared during the sweep')
    expect(h.order).not.toContain('prefix')
    expect(h.session.calls).toEqual(['release'])
  })
})

describe('runRevokeAll: the sweep confirms a revoke only by a 2xx or an "invalid accessor" 400', () => {
  it.each([
    ['a 404', {status: 404}],
    ['a 400 that is something else', {status: 400, body: {errors: ['something else']}}],
    ['a 400 with no body', {status: 400}],
  ] as const)('stops with the session intact when a revoke answers %s', async (_name, reply) => {
    const h = harness({sweepReply: {accessor: 'acc-status', reply}})
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('1 of 3')
    expect(h.order).not.toContain('prefix')
    expect(h.session.calls).toEqual(['release'])
  })

  it('counts a token that is already gone ("invalid accessor") as revoked, and goes on', async () => {
    const h = harness({
      sweepReply: {
        accessor: 'acc-status',
        reply: {status: 400, body: {errors: ['1 error occurred:\n\t* invalid accessor\n\n']}},
      },
    })
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(true)
    expect(h.order).toContain('prefix')
  })
})

describe('revokeAllAction', () => {
  it('exits 1 with the message on failure', async () => {
    const h = harness({failAccessor: 'acc-other'})
    const {ctx, captured} = createCapturedCtx()
    await expect(revokeAllAction({}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.stderr.join('\n')).toContain('could not be revoked')
  })
})
