import {existsSync, mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  fakeSessionStore,
  fakeStore,
  forbiddenFetch,
  refusal,
  SESSION_TOKEN_TEXT,
  type FakeSessionOptions,
  type RouteHandler,
} from '../../lib/vault/__fixtures__/fakes'
import {statusTokenPath, writeStatusToken} from '../../lib/vault/status-token-file'
import {
  runStatusTokenIssue,
  runStatusTokenList,
  runStatusTokenRevoke,
  statusTokenIssueAction,
  statusTokenListAction,
} from './status-token'

const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000
const NEW_TOKEN = 'hvs.new-status-token-0000000001'
const OLD_TOKEN = 'hvs.old-status-token-0000000001'
const NINETY_DAYS_SECONDS = 90 * 86_400

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'status-token-test-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function harness(options: {routes?: Record<string, RouteHandler>; session?: FakeSessionOptions} = {}) {
  const store = fakeStore({
    'POST auth/token/create/status': {
      status: 200,
      body: {auth: {client_token: NEW_TOKEN, accessor: 'acc-new', lease_duration: NINETY_DAYS_SECONDS}},
    },
    'GET kv/data/config/hosts': {status: 200, body: {data: {data: {GATEWAY_HOST: 'gateway.example.test'}}}},
    'POST auth/token/revoke-accessor': {status: 204},
    'POST auth/token/lookup-accessor': {
      status: 200,
      body: {data: {policies: ['status'], meta: {consumer: 'workstation'}, creation_time: 1_700_000_000}},
    },
    ...options.routes,
  })
  const session = fakeSessionStore(options.session)
  return {
    store,
    session,
    deps: {
      env: {VAULT_HOST: 'vault.example.test'},
      fetch: store.fetch,
      session: session.store,
      home,
      now: () => NOW,
    },
  }
}

function seedFile(consumer: string, accessor: string, expiresInDays: number): void {
  writeStatusToken(
    statusTokenPath(home, consumer),
    {
      version: 1,
      consumer,
      accessor,
      token: OLD_TOKEN,
      issuedAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + expiresInDays * DAY).toISOString(),
    },
    {replace: false},
  )
}

describe('status-token issue', () => {
  it('sends ttl and explicit_max_ttl of 90 days itself, with no renewal, through the status role', async () => {
    const h = harness()
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(result.ok).toBe(true)
    const create = h.store.calls.find(call => call.path === 'auth/token/create/status')
    expect(create?.token).toBe(SESSION_TOKEN_TEXT)
    expect(create?.body).toMatchObject({
      ttl: '2160h',
      explicit_max_ttl: '2160h',
      renewable: false,
      no_default_policy: true,
      policies: ['status'],
      meta: {consumer: 'workstation'},
    })
    expect(h.session.reasons).toEqual(['auth status-token issue on workstation'])
  })

  it('verifies the new token against config/hosts, then writes a 0600 file with its issue and expiry times', async () => {
    const h = harness()
    await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    const verify = h.store.calls.find(call => call.path === 'kv/data/config/hosts')
    expect(verify?.token).toBe(NEW_TOKEN)
    const path = statusTokenPath(home, 'workstation')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>
    expect(record).toMatchObject({
      consumer: 'workstation',
      accessor: 'acc-new',
      token: NEW_TOKEN,
      issuedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 90 * DAY).toISOString(),
    })
  })

  it('never prints the token', async () => {
    const h = harness()
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(JSON.stringify(result)).not.toContain(NEW_TOKEN)
    expect(result.ok && result.lines.join('\n')).toContain('acc-new')
  })

  it('refuses an existing file without --replace before it asks for Touch ID', async () => {
    seedFile('workstation', 'acc-old', 60)
    const network = forbiddenFetch()
    const h = harness()
    const result = await runStatusTokenIssue(
      {consumer: 'workstation', replace: false},
      {...h.deps, fetch: network.fetch},
    )
    expect(result.ok === false && result.message).toContain('--replace')
    expect(h.session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('rotates: issues the new token, verifies it, writes it, and only then revokes the old one', async () => {
    seedFile('workstation', 'acc-old', 60)
    const h = harness()
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.store.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST auth/token/create/status',
      'GET kv/data/config/hosts',
      'POST auth/token/revoke-accessor',
    ])
    expect(h.store.calls[2]?.body).toEqual({accessor: 'acc-old'})
    expect(JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8'))).toMatchObject({accessor: 'acc-new'})
  })

  it('rotates over a lapsed file, whose accessor still has to be revoked', async () => {
    seedFile('workstation', 'acc-lapsed', -3)
    const h = harness()
    expect((await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)).ok).toBe(true)
    expect(h.store.calls.at(-1)?.body).toEqual({accessor: 'acc-lapsed'})
  })

  it('revokes the new token and keeps the old file when the new token does not verify', async () => {
    seedFile('workstation', 'acc-old', 60)
    const h = harness({routes: {'GET kv/data/config/hosts': {status: 403}}})
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
    expect(result.ok === false && result.message).toContain('did not verify')
    expect(h.store.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST auth/token/create/status',
      'GET kv/data/config/hosts',
      'POST auth/token/revoke-accessor',
    ])
    expect(h.store.calls[2]?.body).toEqual({accessor: 'acc-new'})
    expect(JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8'))).toMatchObject({accessor: 'acc-old'})
  })

  it('accepts a verification that finds no host record, since the policy already allowed the read', async () => {
    const h = harness({routes: {'GET kv/data/config/hosts': {status: 404}}})
    expect((await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)).ok).toBe(true)
  })

  it('refuses a consumer name that is not lower-case letters, digits and hyphens, before any prompt', async () => {
    const h = harness()
    for (const bad of ['Mcp', '../x', 'a b', '']) {
      const result = await runStatusTokenIssue({consumer: bad, replace: false}, h.deps)
      expect(result.ok).toBe(false)
    }
    expect(h.session.calls).toEqual([])
  })

  it('stops with `infra login` guidance on an expired session, with nothing written', async () => {
    const h = harness({routes: {'POST auth/token/create/status': {status: 403}}})
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(result.ok === false && result.message).toContain('infra login')
    expect(existsSync(statusTokenPath(home, 'workstation'))).toBe(false)
    expect(h.store.calls).toHaveLength(1)
  })

  it('stops with no network call when Touch ID is refused', async () => {
    const network = forbiddenFetch()
    const h = harness({session: {release: refusal('denied')}})
    const result = await runStatusTokenIssue(
      {consumer: 'workstation', replace: false},
      {...h.deps, fetch: network.fetch},
    )
    expect(result.ok).toBe(false)
    expect(network.calls()).toBe(0)
  })

  it('refuses a short-lived answer: a token whose lifetime is not about 90 days is revoked', async () => {
    const h = harness({
      routes: {
        'POST auth/token/create/status': {
          status: 200,
          body: {auth: {client_token: NEW_TOKEN, accessor: 'acc-new', lease_duration: 3600}},
        },
      },
    })
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(result.ok === false && result.message).toContain('lifetime')
    expect(h.store.calls.at(-1)).toMatchObject({path: 'auth/token/revoke-accessor', body: {accessor: 'acc-new'}})
    expect(existsSync(statusTokenPath(home, 'workstation'))).toBe(false)
  })
})

describe('status-token list', () => {
  const lookup =
    (answers: Record<string, unknown>): RouteHandler =>
    call => {
      const data = answers[(call.body as {accessor: string}).accessor]
      return data === undefined ? {status: 400} : {status: 200, body: {data}}
    }

  it('lists status tokens with age and expiry, and never a token string', async () => {
    seedFile('workstation', 'acc-1', 30)
    const created = Math.floor((NOW.getTime() - 10 * DAY) / 1000)
    const h = harness({
      routes: {
        'LIST auth/token/accessors': {status: 200, body: {data: {keys: ['acc-1', 'acc-op', 'acc-snap']}}},
        'POST auth/token/lookup-accessor': lookup({
          'acc-1': {
            policies: ['status'],
            meta: {consumer: 'workstation'},
            creation_time: created,
            expire_time: new Date(NOW.getTime() + 80 * DAY).toISOString(),
          },
          'acc-op': {policies: ['default', 'operator'], creation_time: created, expire_time: null},
          'acc-snap': {policies: ['snapshot'], creation_time: created, expire_time: null},
        }),
      },
    })
    const result = await runStatusTokenList({json: false}, h.deps)
    expect(result.ok).toBe(true)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('acc-1')
    expect(text).toContain('workstation')
    expect(text).toContain('10 days')
    expect(text).toContain('80 days')
    expect(text).not.toContain('acc-op')
    expect(text).not.toContain('acc-snap')
    expect(text).not.toContain(OLD_TOKEN)
    expect(text).not.toContain('hvs.')
    expect(h.session.reasons).toEqual(['auth status-token list'])
  })

  it('emits the same rows as JSON', async () => {
    const created = Math.floor((NOW.getTime() - 2 * DAY) / 1000)
    const h = harness({
      routes: {
        'LIST auth/token/accessors': {status: 200, body: {data: {keys: ['acc-1']}}},
        'POST auth/token/lookup-accessor': lookup({
          'acc-1': {
            policies: ['status'],
            meta: {consumer: 'mcp'},
            creation_time: created,
            expire_time: new Date(NOW.getTime() + 88 * DAY).toISOString(),
          },
        }),
      },
    })
    const result = await runStatusTokenList({json: true}, h.deps)
    const parsed = JSON.parse(result.ok ? result.lines.join('\n') : '{}') as {tokens: Record<string, unknown>[]}
    expect(parsed.tokens).toEqual([
      {
        accessor: 'acc-1',
        consumer: 'mcp',
        issuedAt: new Date(created * 1000).toISOString(),
        expiresAt: new Date(NOW.getTime() + 88 * DAY).toISOString(),
        ageDays: 2,
        daysLeft: 88,
      },
    ])
  })

  it('says so when there are none', async () => {
    const h = harness({routes: {'LIST auth/token/accessors': {status: 200, body: {data: {keys: []}}}}})
    const result = await runStatusTokenList({json: false}, h.deps)
    expect(result.ok && result.lines.join('\n')).toContain('No status tokens')
  })

  it('stops with login guidance on an expired session', async () => {
    const h = harness({routes: {'LIST auth/token/accessors': {status: 403}}})
    const result = await runStatusTokenList({json: false}, h.deps)
    expect(result.ok === false && result.message).toContain('infra login')
  })
})

describe('status-token revoke', () => {
  it('revokes by accessor and removes a local file that records it', async () => {
    seedFile('mcp', 'acc-1', 60)
    const h = harness()
    const result = await runStatusTokenRevoke({accessor: 'acc-1'}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.store.calls.find(call => call.path === 'auth/token/revoke-accessor')?.body).toEqual({accessor: 'acc-1'})
    expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(false)
  })

  it('revokes by consumer using the accessor in the local file', async () => {
    seedFile('mcp', 'acc-mcp', -2)
    const h = harness()
    const result = await runStatusTokenRevoke({consumer: 'mcp'}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.store.calls.find(call => call.path === 'auth/token/revoke-accessor')?.body).toEqual({accessor: 'acc-mcp'})
    expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(false)
  })

  it('refuses to revoke an accessor that is not a status token', async () => {
    const h = harness({
      routes: {'POST auth/token/lookup-accessor': {status: 200, body: {data: {policies: ['default', 'operator']}}}},
    })
    const result = await runStatusTokenRevoke({accessor: 'acc-op'}, h.deps)
    expect(result.ok === false && result.message).toContain('not a status token')
    expect(h.store.calls.map(call => call.path)).not.toContain('auth/token/revoke-accessor')
  })

  it('treats an accessor the store no longer knows as already gone, and still removes the local file', async () => {
    seedFile('mcp', 'acc-gone', 60)
    const h = harness({
      routes: {'POST auth/token/lookup-accessor': {status: 400, body: {errors: ['invalid accessor']}}},
    })
    const result = await runStatusTokenRevoke({consumer: 'mcp'}, h.deps)
    expect(result.ok).toBe(true)
    expect(result.ok && result.lines.join('\n')).toContain('already')
    expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(false)
    expect(h.store.calls.map(call => call.path)).not.toContain('auth/token/revoke-accessor')
  })

  it('needs exactly one of an accessor or --consumer, and a local file for --consumer', async () => {
    const h = harness()
    expect((await runStatusTokenRevoke({}, h.deps)).ok).toBe(false)
    expect((await runStatusTokenRevoke({accessor: 'a', consumer: 'b'}, h.deps)).ok).toBe(false)
    expect((await runStatusTokenRevoke({consumer: 'nofile'}, h.deps)).ok).toBe(false)
    expect(h.session.calls).toEqual([])
  })

  it('keeps the local file when the revoke fails', async () => {
    seedFile('mcp', 'acc-1', 60)
    const h = harness({routes: {'POST auth/token/revoke-accessor': {status: 500}}})
    const result = await runStatusTokenRevoke({accessor: 'acc-1'}, h.deps)
    expect(result.ok).toBe(false)
    expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(true)
  })
})

describe('actions', () => {
  it('print the lines and exit 1 on failure', async () => {
    const h = harness({session: {release: refusal('denied')}})
    const {ctx, captured} = createCapturedCtx()
    await expect(statusTokenIssueAction({consumer: 'workstation', replace: false}, ctx, h.deps)).rejects.toBeInstanceOf(
      MockProcessExit,
    )
    expect(captured.stderr.join('\n')).toContain('helper says denied')
  })

  it('print the list on success', async () => {
    const h = harness({routes: {'LIST auth/token/accessors': {status: 200, body: {data: {keys: []}}}}})
    const {ctx, captured} = createCapturedCtx()
    await statusTokenListAction({json: false}, ctx, h.deps)
    expect(captured.stdout.join('\n')).toContain('No status tokens')
  })
})
