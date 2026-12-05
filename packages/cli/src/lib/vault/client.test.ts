import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  fakeSessionStore,
  fakeStore,
  forbiddenFetch,
  refusal,
  SESSION_TOKEN_TEXT,
  unreachableFetch,
} from './__fixtures__/fakes'
import {createTransport, describeReply, openSession} from './client'
import {statusTokenPath, writeStatusToken} from './status-token-file'

const ORIGIN = 'https://vault.example.test'
const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'client-test-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function writeToken(consumer: string, expiresInDays: number): void {
  writeStatusToken(
    statusTokenPath(home, consumer),
    {
      version: 1,
      consumer,
      accessor: 'accessor-0001',
      token: 'hvs.status-token-for-tests-00000001',
      issuedAt: new Date(NOW.getTime() - 10 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + expiresInDays * DAY).toISOString(),
    },
    {replace: false},
  )
}

describe('createTransport', () => {
  it('sends the token in a header, a JSON body, and never follows a redirect', async () => {
    const store = fakeStore({'POST auth/token/create/status': {status: 200, body: {ok: true}}})
    const request = createTransport({origin: ORIGIN, fetch: store.fetch})
    const reply = await request('POST', 'auth/token/create/status', {token: 'tok', body: {ttl: '2160h'}})
    expect(reply).toEqual({kind: 'reply', status: 200, body: {ok: true}})
    expect(store.calls).toEqual([
      {method: 'POST', path: 'auth/token/create/status', query: '', token: 'tok', body: {ttl: '2160h'}},
    ])
  })

  it('turns LIST into a GET with list=true and sends no token when none is given', async () => {
    const store = fakeStore({'LIST auth/token/accessors': {status: 200, body: {data: {keys: []}}}})
    const request = createTransport({origin: ORIGIN, fetch: store.fetch})
    await request('LIST', 'auth/token/accessors', {})
    expect(store.calls[0]).toMatchObject({method: 'LIST', token: undefined})
  })

  it('answers unreachable when the connection fails, and null for a body that is not JSON', async () => {
    expect(await createTransport({origin: ORIGIN, fetch: unreachableFetch})('GET', 'sys/health', {})).toEqual({
      kind: 'unreachable',
    })
    const html = createTransport({origin: ORIGIN, fetch: async () => new Response('<html>', {status: 502})})
    expect(await html('GET', 'sys/health', {})).toEqual({kind: 'reply', status: 502, body: null})
  })
})

describe('openSession: operator tier', () => {
  it('releases the session after Touch ID with a reason naming the command and returns a bound api', async () => {
    const store = fakeStore({'GET auth/token/lookup-self': {status: 200, body: {data: {}}}})
    const session = fakeSessionStore()
    const outcome = await openSession(
      {tier: 'operator', command: 'vault configure'},
      {env: {VAULT_HOST: 'vault.example.test'}, fetch: store.fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    expect(session.reasons).toEqual(['vault configure'])
    await outcome.session.api('GET', 'auth/token/lookup-self')
    expect(store.calls[0]?.token).toBe(SESSION_TOKEN_TEXT)
  })

  it('stops with `infra login` guidance and makes no network call when there is no session', async () => {
    const network = forbiddenFetch()
    const session = fakeSessionStore({
      release: refusal('no-session', 'No operator session is stored. Run `infra login`.'),
    })
    const outcome = await openSession(
      {tier: 'operator', command: 'gateway deploy'},
      {env: {}, fetch: network.fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome).toMatchObject({ok: false, reason: 'login-required'})
    if (!outcome.ok) expect(outcome.message).toContain('infra login')
    expect(network.calls()).toBe(0)
  })

  it('stops on a presence refusal with its own reason and no network call', async () => {
    const network = forbiddenFetch()
    const session = fakeSessionStore({release: refusal('denied')})
    const outcome = await openSession(
      {tier: 'operator', command: 'gateway deploy'},
      {env: {}, fetch: network.fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome).toMatchObject({ok: false, reason: 'presence'})
    expect(network.calls()).toBe(0)
  })

  it('does not ask for Touch ID when the store host is invalid', async () => {
    const session = fakeSessionStore()
    const outcome = await openSession(
      {tier: 'operator', command: 'x'},
      {
        env: {VAULT_HOST: '-oProxyCommand=x'},
        fetch: forbiddenFetch().fetch,
        session: session.store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome).toMatchObject({ok: false, reason: 'invalid-host'})
    expect(session.calls).toEqual([])
  })
})

describe('openSession: bind', () => {
  it('sends a request with another token, so a new token can be proven before it is handed on', async () => {
    const store = fakeStore({'GET kv/data/config/hosts': {status: 200, body: {data: {data: {}}}}})
    const outcome = await openSession(
      {tier: 'operator', command: 'auth status-token issue'},
      {env: {}, fetch: store.fetch, session: fakeSessionStore().store, home, now: () => NOW},
    )
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    await outcome.session.bind('hvs.some-other-token-0000001')('GET', 'kv/data/config/hosts')
    expect(store.calls[0]?.token).toBe('hvs.some-other-token-0000001')
  })
})

describe('openSession: status tier', () => {
  it('reads the status token file and never calls the helper', async () => {
    writeToken('workstation', 60)
    const session = fakeSessionStore()
    const outcome = await openSession(
      {tier: 'status', command: 'status'},
      {env: {}, fetch: forbiddenFetch().fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    expect(outcome.session.tier).toBe('status')
    expect(outcome.session.warning).toBeUndefined()
    expect(session.calls).toEqual([])
  })

  it('reads the named consumer', async () => {
    writeToken('mcp', 60)
    const outcome = await openSession(
      {tier: 'status', command: 'status', consumer: 'mcp'},
      {env: {}, fetch: forbiddenFetch().fetch, session: fakeSessionStore().store, home, now: () => NOW},
    )
    expect(outcome.ok).toBe(true)
  })

  it('warns when 14 days or less remain, and not when more remain', async () => {
    writeToken('workstation', 14)
    const near = await openSession(
      {tier: 'status', command: 'status'},
      {env: {}, fetch: forbiddenFetch().fetch, session: fakeSessionStore().store, home, now: () => NOW},
    )
    expect(near.ok && near.session.kind === 'store' ? near.session.warning : undefined).toContain('14 days')
    rmSync(statusTokenPath(home, 'workstation'))
    writeToken('workstation', 15)
    const far = await openSession(
      {tier: 'status', command: 'status'},
      {env: {}, fetch: forbiddenFetch().fetch, session: fakeSessionStore().store, home, now: () => NOW},
    )
    expect(far.ok && far.session.kind === 'store' ? far.session.warning : 'x').toBeUndefined()
  })

  it('fails before any network call, with guidance, when there is no status token', async () => {
    const network = forbiddenFetch()
    const outcome = await openSession(
      {tier: 'status', command: 'status'},
      {env: {}, fetch: network.fetch, session: fakeSessionStore().store, home, now: () => NOW},
    )
    expect(outcome).toMatchObject({ok: false, reason: 'no-status-token'})
    if (!outcome.ok) expect(outcome.message).toContain('infra auth status-token issue')
    expect(network.calls()).toBe(0)
  })

  it('refuses an expired status token without a network call', async () => {
    writeToken('workstation', -1)
    const network = forbiddenFetch()
    const outcome = await openSession(
      {tier: 'status', command: 'status'},
      {env: {}, fetch: network.fetch, session: fakeSessionStore().store, home, now: () => NOW},
    )
    expect(outcome).toMatchObject({ok: false, reason: 'status-token-expired'})
    expect(network.calls()).toBe(0)
  })
})

describe('openSession: GitHub Actions', () => {
  it('uses neither the helper nor the store when GITHUB_ACTIONS is true', async () => {
    const network = forbiddenFetch()
    const session = fakeSessionStore()
    for (const tier of ['operator', 'status'] as const) {
      const outcome = await openSession(
        {tier, command: 'status snapshot'},
        {env: {GITHUB_ACTIONS: 'true'}, fetch: network.fetch, session: session.store, home, now: () => NOW},
      )
      expect(outcome).toEqual({ok: true, session: {kind: 'actions'}})
    }
    expect(session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('does not treat other values of GITHUB_ACTIONS as Actions', async () => {
    const session = fakeSessionStore({release: refusal('no-session')})
    const outcome = await openSession(
      {tier: 'operator', command: 'x'},
      {env: {GITHUB_ACTIONS: 'false'}, fetch: forbiddenFetch().fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome.ok).toBe(false)
    expect(session.calls).toEqual(['release'])
  })
})

describe('describeReply', () => {
  it('tells an operator whose session was refused to log in again', () => {
    expect(describeReply({kind: 'reply', status: 403, body: null}, 'operator', 'read the secret')).toContain(
      'infra login',
    )
  })

  it('tells a status caller to issue a new status token', () => {
    expect(describeReply({kind: 'reply', status: 403, body: null}, 'status', 'sign')).toContain('status-token')
  })

  it('names an unreachable store and an unexpected status without echoing the body', () => {
    expect(describeReply({kind: 'unreachable'}, 'operator', 'x')).toContain('could not be reached')
    const text = describeReply({kind: 'reply', status: 500, body: {errors: ['secret-looking-text']}}, 'operator', 'x')
    expect(text).toContain('HTTP 500')
    expect(text).not.toContain('secret-looking-text')
  })
})
