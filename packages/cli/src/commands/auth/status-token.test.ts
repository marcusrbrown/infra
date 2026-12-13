import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  fakeSessionStore,
  fakeStore,
  forbiddenFetch,
  refusal,
  SESSION_TOKEN_TEXT,
  unreachableFetch,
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
  statusTokenRevokeAction,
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

/**
 * Makes the token file's create fail after the lock is taken: a dangling symlink where the file goes. `existsSync` says
 * no, and the exclusive create is refused because something is there.
 */
function blockCreate(consumer: string): void {
  mkdirSync(dirname(statusTokenPath(home, consumer)), {recursive: true, mode: 0o700})
  symlinkSync(join(home, 'nowhere'), statusTokenPath(home, consumer))
}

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

function seedFile(
  consumer: string,
  accessor: string,
  expiresInDays: number,
  origin = 'https://vault.example.test',
): void {
  writeStatusToken(
    statusTokenPath(home, consumer),
    {
      version: 1,
      consumer,
      origin,
      accessor,
      token: OLD_TOKEN,
      issuedAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + expiresInDays * DAY).toISOString(),
    },
    {replace: false},
  )
}

/** A file written before origins were recorded: a valid record with no `origin`. */
function seedLegacyFile(consumer: string, accessor: string): void {
  mkdirSync(join(home, '.config', 'infra'), {recursive: true, mode: 0o700})
  writeFileSync(
    statusTokenPath(home, consumer),
    JSON.stringify({
      version: 1,
      consumer,
      accessor,
      token: OLD_TOKEN,
      issuedAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
    }),
    {mode: 0o600},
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
    const fileHeldAtRevoke: unknown[] = []
    const h = harness({
      routes: {
        'POST auth/token/revoke-accessor': call => {
          // The old token may be revoked only once the file already holds the new one.
          fileHeldAtRevoke.push({
            revoking: (call.body as {accessor: string}).accessor,
            file: JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8')).accessor,
          })
          return {status: 204}
        },
      },
    })
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.store.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST auth/token/create/status',
      'GET kv/data/config/hosts',
      'POST auth/token/revoke-accessor',
    ])
    expect(h.store.calls[2]?.body).toEqual({accessor: 'acc-old'})
    expect(JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8'))).toMatchObject({accessor: 'acc-new'})
    expect(fileHeldAtRevoke).toEqual([{revoking: 'acc-old', file: 'acc-new'}])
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

  it.each([[404], [500], [204]] as const)(
    'does not accept an HTTP %s read of config/hosts as proof: the new token is revoked and the old file kept',
    async status => {
      seedFile('workstation', 'acc-old', 60)
      const h = harness({routes: {'GET kv/data/config/hosts': {status}}})
      const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
      expect(result.ok === false && result.message).toContain('did not verify')
      expect(h.store.calls.at(-1)).toMatchObject({path: 'auth/token/revoke-accessor', body: {accessor: 'acc-new'}})
      expect(JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8'))).toMatchObject({
        accessor: 'acc-old',
      })
    },
  )

  it('says the new token was revoked only when the store confirmed it, and otherwise how to revoke it', async () => {
    const confirmed = harness({routes: {'GET kv/data/config/hosts': {status: 404}}})
    const first = await runStatusTokenIssue({consumer: 'workstation', replace: false}, confirmed.deps)
    expect(first.ok === false && first.message).toContain('It was revoked')
    const unconfirmed = harness({
      routes: {'GET kv/data/config/hosts': {status: 404}, 'POST auth/token/revoke-accessor': {status: 500}},
    })
    const second = await runStatusTokenIssue({consumer: 'workstation', replace: false}, unconfirmed.deps)
    expect(second.ok === false && second.message).not.toContain('It was revoked')
    expect(second.ok === false && second.message).toContain('infra auth status-token revoke acc-new')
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

describe('status-token issue: partial and failed outcomes', () => {
  it('keeps the new token and its file, and reports a failed revoke of the old one as a partial result', async () => {
    seedFile('workstation', 'acc-old', 60)
    const h = harness({routes: {'POST auth/token/revoke-accessor': {status: 500}}})
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
    expect(result.ok).toBe(false)
    expect('partial' in result && result.partial).toBe(true)
    const message = result.ok ? '' : result.message
    expect(message).toContain('acc-new')
    expect(message).toContain('acc-old')
    expect(message).toContain('infra auth status-token revoke acc-old')
    expect(JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8'))).toMatchObject({accessor: 'acc-new'})
    expect(message).not.toContain(NEW_TOKEN)
  })

  it('exits 1 for the partial result, with the old accessor and the command on stderr', async () => {
    seedFile('workstation', 'acc-old', 60)
    const h = harness({routes: {'POST auth/token/revoke-accessor': {status: 500}}})
    const {ctx, captured} = createCapturedCtx()
    await expect(statusTokenIssueAction({consumer: 'workstation', replace: true}, ctx, h.deps)).rejects.toBeInstanceOf(
      MockProcessExit,
    )
    expect(captured.stderr.join('\n')).toContain('infra auth status-token revoke acc-old')
    expect(captured.stdout.join('\n')).not.toContain('acc-old')
  })

  it('revokes the new token when the file appears between the check and the write (EEXIST), and says nothing was kept', async () => {
    const h = harness({
      routes: {
        'POST auth/token/create/status': () => {
          seedFile('workstation', 'acc-raced', 60)
          return {
            status: 200,
            body: {auth: {client_token: NEW_TOKEN, accessor: 'acc-new', lease_duration: NINETY_DAYS_SECONDS}},
          }
        },
      },
    })
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.message).toContain('issued then revoked, nothing kept')
    expect(result.ok === false && result.message).toContain('already exists')
    expect(h.store.calls.at(-1)).toMatchObject({path: 'auth/token/revoke-accessor', body: {accessor: 'acc-new'}})
    expect(JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8'))).toMatchObject({
      accessor: 'acc-raced',
    })
  })

  it('revokes the new token when the file cannot be written at all, and exits 1 through the action', async () => {
    blockCreate('workstation')
    const h = harness()
    const {ctx, captured} = createCapturedCtx()
    await expect(statusTokenIssueAction({consumer: 'workstation', replace: false}, ctx, h.deps)).rejects.toBeInstanceOf(
      MockProcessExit,
    )
    expect(captured.stderr.join('\n')).toContain('issued then revoked, nothing kept')
    expect(h.store.calls.at(-1)).toMatchObject({path: 'auth/token/revoke-accessor', body: {accessor: 'acc-new'}})
    expect(captured.stderr.join('\n')).not.toContain(NEW_TOKEN)
  })

  it('prints the accessor and the revoke command when the new token cannot be revoked after a failed write', async () => {
    blockCreate('workstation')
    const h = harness({routes: {'POST auth/token/revoke-accessor': {status: 500}}})
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).not.toContain('issued then revoked')
    expect(message).toContain('acc-new')
    expect(message).toContain('infra auth status-token revoke acc-new')
    expect(message).toContain('may still be valid')
  })

  it('revokes the new token and touches nothing else when a rotation cannot write the new file', async () => {
    // A directory where the file belongs: the lock and the temporary file are fine, the rename over it is not.
    mkdirSync(statusTokenPath(home, 'workstation'), {recursive: true})
    const h = harness()
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
    expect(result.ok === false && result.message).toContain('issued then revoked, nothing kept')
    expect(statSync(statusTokenPath(home, 'workstation')).isDirectory()).toBe(true)
    // The new token is revoked; nothing else is.
    expect(h.store.calls.map(call => (call.body as {accessor?: string} | undefined)?.accessor).filter(Boolean)).toEqual(
      ['acc-new'],
    )
  })

  it('stops before any prompt or request when the directory cannot be written, so no token is made to be thrown away', async () => {
    writeFileSync(join(home, '.config'), 'not a directory')
    const h = harness()
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('Nothing was changed')
    expect(h.store.calls).toEqual([])
    expect(h.session.calls).toEqual([])
  })
})

const GONE = {status: 400, body: {errors: ['1 error occurred:\n\t* invalid accessor\n\n']}} as const

describe('a revoke is confirmed only by a 2xx or an "invalid accessor" 400', () => {
  const GONE = {status: 400, body: {errors: ['1 error occurred:\n\t* invalid accessor\n\n']}}
  const NOT_CONFIRMED = [
    ['a 404', {status: 404}],
    ['a 400 that is something else', {status: 400, body: {errors: ['something else']}}],
    ['a 400 with no body', {status: 400}],
    ['a 500', {status: 500}],
  ] as const

  describe('rotation: the old token', () => {
    it.each(NOT_CONFIRMED)('is the partial result when the revoke answers %s', async (_name, reply) => {
      seedFile('workstation', 'acc-old', 60)
      const h = harness({routes: {'POST auth/token/revoke-accessor': reply}})
      const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
      expect('partial' in result && result.partial).toBe(true)
      expect(result.ok === false && result.message).toContain('infra auth status-token revoke acc-old')
      expect(JSON.parse(readFileSync(statusTokenPath(home, 'workstation'), 'utf8'))).toMatchObject({
        accessor: 'acc-new',
      })
    })

    it('exits 1 through the action for a 404', async () => {
      seedFile('workstation', 'acc-old', 60)
      const h = harness({routes: {'POST auth/token/revoke-accessor': {status: 404}}})
      const {ctx, captured} = createCapturedCtx()
      await expect(
        statusTokenIssueAction({consumer: 'workstation', replace: true}, ctx, h.deps),
      ).rejects.toBeInstanceOf(MockProcessExit)
      expect(captured.stderr.join('\n')).toContain('infra auth status-token revoke acc-old')
    })

    it('is a success when the old token is already gone ("invalid accessor"), and for any 2xx', async () => {
      for (const reply of [GONE, {status: 200}, {status: 204}]) {
        rmSync(join(home, '.config'), {recursive: true, force: true})
        seedFile('workstation', 'acc-old', 60)
        const h = harness({routes: {'POST auth/token/revoke-accessor': reply}})
        const result = await runStatusTokenIssue({consumer: 'workstation', replace: true}, h.deps)
        expect(result.ok, JSON.stringify(reply)).toBe(true)
      }
    })
  })

  describe('issue: the cleanup of the token it just made', () => {
    it.each(NOT_CONFIRMED)('is unconfirmed when the revoke answers %s after a failed write', async (_name, reply) => {
      blockCreate('workstation')
      const h = harness({routes: {'POST auth/token/revoke-accessor': reply}})
      const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
      const message = result.ok ? '' : result.message
      expect(message).not.toContain('issued then revoked')
      expect(message).toContain('infra auth status-token revoke acc-new')
    })

    it('is unconfirmed when the revoke answers 404 after a failed proof', async () => {
      const h = harness({
        routes: {'GET kv/data/config/hosts': {status: 404}, 'POST auth/token/revoke-accessor': {status: 404}},
      })
      const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
      expect(result.ok === false && result.message).not.toContain('It was revoked')
      expect(result.ok === false && result.message).toContain('infra auth status-token revoke acc-new')
    })
  })

  describe('status-token revoke', () => {
    it.each(NOT_CONFIRMED)('fails, and keeps the local file, when the revoke answers %s', async (_name, reply) => {
      seedFile('mcp', 'acc-1', 60)
      const h = harness({routes: {'POST auth/token/revoke-accessor': reply}})
      const result = await runStatusTokenRevoke({accessor: 'acc-1'}, h.deps)
      expect(result.ok).toBe(false)
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(true)
    })

    it('succeeds and removes the file when the revoke says the accessor is already gone', async () => {
      seedFile('mcp', 'acc-1', 60)
      const h = harness({routes: {'POST auth/token/revoke-accessor': GONE}})
      const result = await runStatusTokenRevoke({accessor: 'acc-1'}, h.deps)
      expect(result.ok).toBe(true)
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(false)
    })
  })
})

describe('status-token list: a 200 lookup that cannot be read', () => {
  const run = (answer: () => {status: number; body?: unknown}) => {
    const h = harness({
      routes: {
        'LIST auth/token/accessors': {status: 200, body: {data: {keys: ['acc-1', 'acc-2']}}},
        'POST auth/token/lookup-accessor': call =>
          (call.body as {accessor: string}).accessor === 'acc-1'
            ? {
                status: 200,
                body: {
                  data: {
                    policies: ['status'],
                    meta: {consumer: 'mcp'},
                    creation_time: 1_700_000_000,
                    expire_time: null,
                  },
                },
              }
            : answer(),
      },
    })
    return runStatusTokenList({json: false}, h.deps)
  }

  it.each([
    ['an empty body', () => ({status: 200})],
    ['a body with no data', () => ({status: 200, body: {}})],
    ['no policies', () => ({status: 200, body: {data: {meta: {}}}})],
    ['policies that are a string', () => ({status: 200, body: {data: {policies: 'status'}}})],
    ['policies that are null', () => ({status: 200, body: {data: {policies: null}}})],
    ['policies with a non-string entry', () => ({status: 200, body: {data: {policies: ['status', 7]}}})],
  ] as const)('makes the inventory incomplete for %s', async (_name, answer) => {
    const result = await run(answer)
    expect(result.ok && result.failed).toEqual(['acc-2'])
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('INCOMPLETE')
    expect(text).toContain('acc-2: the answer could not be read')
  })

  it('still lists a token whose policies are an empty array: that is a readable token with no status policy', async () => {
    const result = await run(() => ({status: 200, body: {data: {policies: []}}}))
    expect(result.ok && result.failed).toEqual([])
  })

  it('reports an unparseable (non-JSON) body the same way', async () => {
    const h = harness({
      routes: {'LIST auth/token/accessors': {status: 200, body: {data: {keys: ['acc-2']}}}},
    })
    const asText: typeof h.deps.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      return path.endsWith('lookup-accessor')
        ? new Response('<html>bad gateway</html>', {status: 200})
        : h.deps.fetch(url, init)
    }
    const result = await runStatusTokenList({json: true}, {...h.deps, fetch: asText})
    expect(result.ok && result.failed).toEqual(['acc-2'])
  })
})

describe('a token file is acted on only by the vault that issued it', () => {
  const A = 'https://vault-a.example.test'
  const B = 'https://vault.example.test'
  const GONE = {status: 400, body: {errors: ['1 error occurred:\n\t* invalid accessor\n\n']}}
  const MISMATCH = `This token file was issued by ${A}; your session is for ${B}: sign in to ${A} to revoke or replace it.`
  const bytes = (consumer: string) => readFileSync(statusTokenPath(home, consumer), 'utf8')
  const sent = (h: ReturnType<typeof harness>) => [...h.store.calls, ...h.store.renewals]

  describe('a file from another vault, with a session on this one', () => {
    it('revoke --consumer sends nothing, changes no file and fails, even though this vault would say "invalid accessor"', async () => {
      seedFile('mcp', 'acc-a', 60, A)
      const before = bytes('mcp')
      const h = harness({routes: {'POST auth/token/lookup-accessor': GONE}})
      const result = await runStatusTokenRevoke({consumer: 'mcp'}, h.deps)
      expect(result.ok).toBe(false)
      expect(result.ok === false && result.message).toContain(MISMATCH)
      expect(sent(h)).toEqual([])
      expect(bytes('mcp')).toBe(before)
    })

    it('issue --replace sends nothing, does not overwrite the file and does not ask this vault to revoke its accessor', async () => {
      seedFile('mcp', 'acc-a', 60, A)
      const before = bytes('mcp')
      const h = harness()
      const result = await runStatusTokenIssue({consumer: 'mcp', replace: true}, h.deps)
      expect(result.ok).toBe(false)
      expect(result.ok === false && result.message).toContain(MISMATCH)
      expect(sent(h)).toEqual([])
      expect(bytes('mcp')).toBe(before)
      expect(readdirSync(join(home, '.config', 'infra'))).toEqual(['status-token-mcp.json'])
    })

    it('stops before the Touch ID prompt: a doomed command does not ask for a fingerprint', async () => {
      seedFile('mcp', 'acc-a', 60, A)
      const h = harness()
      await runStatusTokenRevoke({consumer: 'mcp'}, h.deps)
      await runStatusTokenIssue({consumer: 'mcp', replace: true}, h.deps)
      expect(h.session.calls).toEqual([])
    })

    it('exits 1 through both actions, with the guidance on stderr', async () => {
      seedFile('mcp', 'acc-a', 60, A)
      const h = harness()
      for (const run of [
        (ctx: ReturnType<typeof createCapturedCtx>['ctx']) => statusTokenRevokeAction({consumer: 'mcp'}, ctx, h.deps),
        (ctx: ReturnType<typeof createCapturedCtx>['ctx']) =>
          statusTokenIssueAction({consumer: 'mcp', replace: true}, ctx, h.deps),
      ]) {
        const {ctx, captured} = createCapturedCtx()
        await expect(run(ctx)).rejects.toBeInstanceOf(MockProcessExit)
        expect(captured.stderr.join('\n')).toContain(MISMATCH)
      }
      expect(sent(h)).toEqual([])
    })

    it('a revoke by explicit accessor leaves the file alone, whether the lookup finds the token or says it is gone', async () => {
      for (const lookup of [GONE, {status: 200, body: {data: {policies: ['status']}}}]) {
        rmSync(join(home, '.config'), {recursive: true, force: true})
        seedFile('mcp', 'acc-a', 60, A)
        const before = bytes('mcp')
        const h = harness({routes: {'POST auth/token/lookup-accessor': lookup}})
        const result = await runStatusTokenRevoke({accessor: 'acc-a'}, h.deps)
        expect(result.ok, JSON.stringify(lookup)).toBe(true)
        const text = result.ok ? result.lines.join('\n') : ''
        expect(text).not.toContain('Removed')
        expect(text).toContain(`was issued by ${A}`)
        expect(bytes('mcp')).toBe(before)
      }
    })

    it('a revoke by explicit accessor removes only the file whose origin is this vault', async () => {
      seedFile('mcp', 'acc-1', 60, A)
      seedFile('workstation', 'acc-1', 60, B)
      const h = harness()
      const result = await runStatusTokenRevoke({accessor: 'acc-1'}, h.deps)
      expect(result.ok).toBe(true)
      expect(existsSync(statusTokenPath(home, 'workstation'))).toBe(false)
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(true)
    })
  })

  describe('with matching origins the behaviour is unchanged', () => {
    it('revoke --consumer revokes and removes the file', async () => {
      seedFile('mcp', 'acc-1', 60, B)
      const h = harness()
      const result = await runStatusTokenRevoke({consumer: 'mcp'}, h.deps)
      expect(result.ok).toBe(true)
      expect(h.store.calls.map(call => call.path)).toContain('auth/token/revoke-accessor')
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(false)
    })

    it('issue --replace rotates: the new token is written and the old accessor revoked', async () => {
      seedFile('mcp', 'acc-old', 60, B)
      const h = harness()
      const result = await runStatusTokenIssue({consumer: 'mcp', replace: true}, h.deps)
      expect(result.ok).toBe(true)
      expect(h.store.calls.at(-1)).toMatchObject({path: 'auth/token/revoke-accessor', body: {accessor: 'acc-old'}})
      expect(JSON.parse(bytes('mcp'))).toMatchObject({accessor: 'acc-new', origin: B})
    })
  })

  describe('a file with no recorded vault', () => {
    const guidance = (accessor: string, consumer: string) =>
      `This token file has no recorded vault: revoke its accessor ${accessor} from the vault that issued it with \`infra auth status-token revoke ${accessor}\`, then delete ${statusTokenPath(home, consumer)}.`

    it('is refused by revoke --consumer, which sends nothing and does not guess a vault', async () => {
      seedLegacyFile('mcp', 'acc-legacy')
      const before = bytes('mcp')
      const h = harness()
      const result = await runStatusTokenRevoke({consumer: 'mcp'}, h.deps)
      expect(result.ok).toBe(false)
      expect(result.ok === false && result.message).toContain(guidance('acc-legacy', 'mcp'))
      expect(result.ok === false && result.message).not.toContain('--replace')
      expect(sent(h)).toEqual([])
      expect(h.session.calls).toEqual([])
      expect(bytes('mcp')).toBe(before)
    })

    it('is refused by issue --replace, which sends nothing and does not overwrite it', async () => {
      seedLegacyFile('mcp', 'acc-legacy')
      const before = bytes('mcp')
      const h = harness()
      const result = await runStatusTokenIssue({consumer: 'mcp', replace: true}, h.deps)
      expect(result.ok).toBe(false)
      expect(result.ok === false && result.message).toContain(guidance('acc-legacy', 'mcp'))
      expect(sent(h)).toEqual([])
      expect(bytes('mcp')).toBe(before)
    })

    it('is left alone by a revoke of its accessor, which says why', async () => {
      seedLegacyFile('mcp', 'acc-legacy')
      const before = bytes('mcp')
      const h = harness()
      const result = await runStatusTokenRevoke({accessor: 'acc-legacy'}, h.deps)
      expect(result.ok).toBe(true)
      expect(result.ok && result.lines.join('\n')).toContain('no recorded vault')
      expect(bytes('mcp')).toBe(before)
    })
  })
})

describe('status-token list', () => {
  const lookup =
    (answers: Record<string, unknown>): RouteHandler =>
    call => {
      const data = answers[(call.body as {accessor: string}).accessor]
      return data === undefined ? GONE : {status: 200, body: {data}}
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
        role: 'status',
        consumer: 'mcp',
        issuedAt: new Date(created * 1000).toISOString(),
        expiresAt: new Date(NOW.getTime() + 88 * DAY).toISOString(),
        ageDays: 2,
        daysLeft: 88,
      },
    ])
  })

  describe('an incomplete inventory', () => {
    const keys = {'LIST auth/token/accessors': {status: 200, body: {data: {keys: ['acc-1', 'acc-2', 'acc-3']}}}}
    const good = {policies: ['status'], meta: {consumer: 'mcp'}, creation_time: 1_700_000_000, expire_time: null}
    const routes = (second: () => {status: number; body?: unknown}): Record<string, RouteHandler> => ({
      ...keys,
      'POST auth/token/lookup-accessor': call => {
        const accessor = (call.body as {accessor: string}).accessor
        if (accessor === 'acc-1') return {status: 200, body: {data: good}}
        return accessor === 'acc-2' ? second() : GONE
      },
    })

    it('skips an accessor the store says is gone (invalid accessor) and stays complete', async () => {
      const h = harness({routes: routes(() => GONE)})
      const result = await runStatusTokenList({json: true}, h.deps)
      const parsed = JSON.parse(result.ok ? result.lines.join('\n') : '{}') as Record<string, unknown>
      expect(parsed).toMatchObject({complete: true, failed: []})
      expect(result.ok && result.failed).toEqual([])
    })

    it.each([
      ['an HTTP 500', () => ({status: 500})],
      ['an HTTP 403', () => ({status: 403})],
      ['a 400 that is not an invalid accessor', () => ({status: 400, body: {errors: ['something else']}})],
      [
        'a connection that fails',
        () => {
          throw new Error('reset')
        },
      ],
    ] as const)(
      'marks the list incomplete when a lookup gets %s: text names the count and the accessor',
      async (_n, second) => {
        const h = harness({routes: routes(second)})
        const result = await runStatusTokenList({json: false}, h.deps)
        expect(result.ok && result.failed).toEqual(['acc-2'])
        const text = result.ok ? result.lines.join('\n') : ''
        expect(text).toContain('acc-1')
        expect(text).toContain('INCOMPLETE')
        expect(text).toContain('1 of 3')
        expect(text).toContain('acc-2')
        expect(text).toContain('may be missing')
      },
    )

    it('adds complete:false and the failed accessors to --json', async () => {
      const h = harness({routes: routes(() => ({status: 500}))})
      const result = await runStatusTokenList({json: true}, h.deps)
      const parsed = JSON.parse(result.ok ? result.lines.join('\n') : '{}') as {tokens: {accessor: string}[]}
      expect(parsed).toMatchObject({complete: false, failed: ['acc-2']})
      expect(parsed.tokens.map(token => token.accessor)).toEqual(['acc-1'])
    })

    it('prints what it found, then exits 1, when the inventory is incomplete', async () => {
      const h = harness({routes: routes(() => ({status: 500}))})
      const {ctx, captured} = createCapturedCtx()
      await expect(statusTokenListAction({json: false}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
      expect(captured.stdout.join('\n')).toContain('acc-1')
      expect(captured.stdout.join('\n')).toContain('INCOMPLETE')
    })

    it('exits 1 for --json too, with the JSON on stdout', async () => {
      const h = harness({routes: routes(() => ({status: 500}))})
      const {ctx, captured} = createCapturedCtx()
      await expect(statusTokenListAction({json: true}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
      expect(JSON.parse(captured.stdout.join('\n'))).toMatchObject({complete: false})
    })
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

  describe('a lookup that does not prove the token is gone', () => {
    it.each([
      ['a 404', {status: 404}],
      ['a 404 whose body says invalid accessor', {status: 404, body: {errors: ['invalid accessor']}}],
      ['an unrelated 400', {status: 400, body: {errors: ['something else']}}],
      ['a 400 with no body', {status: 400}],
      ['a 500', {status: 500}],
      ['a 403', {status: 403}],
    ] as const)('keeps the local file, revokes nothing and fails on %s', async (_name, reply) => {
      seedFile('mcp', 'acc-1', 60)
      const h = harness({routes: {'POST auth/token/lookup-accessor': reply}})
      const result = await runStatusTokenRevoke({consumer: 'mcp'}, h.deps)
      expect(result.ok).toBe(false)
      expect(result.ok === false && result.message).toContain('Nothing was changed')
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(true)
      expect(h.store.calls.map(call => call.path)).not.toContain('auth/token/revoke-accessor')
    })

    it('keeps the file and fails when the store cannot be reached for the lookup', async () => {
      seedFile('mcp', 'acc-1', 60)
      const h = harness()
      const result = await runStatusTokenRevoke({consumer: 'mcp'}, {...h.deps, fetch: unreachableFetch})
      expect(result.ok).toBe(false)
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(true)
    })

    it('exits 1 through the action for an unrelated 400', async () => {
      seedFile('mcp', 'acc-1', 60)
      const h = harness({routes: {'POST auth/token/lookup-accessor': {status: 400, body: {errors: ['nope']}}}})
      const {ctx} = createCapturedCtx()
      await expect(statusTokenRevokeAction({consumer: 'mcp'}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(true)
    })

    it('still treats "invalid accessor" as gone: the file is removed and the exit is 0', async () => {
      seedFile('mcp', 'acc-gone', 60)
      const h = harness({
        routes: {
          'POST auth/token/lookup-accessor': {
            status: 400,
            body: {errors: ['1 error occurred:\n\t* invalid accessor\n\n']},
          },
        },
      })
      const {ctx} = createCapturedCtx()
      await statusTokenRevokeAction({consumer: 'mcp'}, ctx, h.deps)
      expect(existsSync(statusTokenPath(home, 'mcp'))).toBe(false)
    })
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
