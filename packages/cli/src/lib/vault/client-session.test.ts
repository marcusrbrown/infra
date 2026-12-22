import type {RouteHandler} from './__fixtures__/fakes'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createSessionStore} from '../auth/session-store'
import {fakeStore, fakeTouchIdHelper, refusal, unreachableFetch} from './__fixtures__/fakes'
import {
  failRecordWrites,
  lockRecord,
  putRecord,
  putRecordText,
  recordText,
  unlockRecord,
} from './__fixtures__/session-record'
import {openSession, type ClientDeps} from './client'

const NOW = new Date('2026-12-05T12:00:00.000Z')
const at = (seconds: number): string => new Date(NOW.getTime() + seconds * 1000).toISOString()
const REQUEST = {tier: 'operator', command: 'gateway deploy'} as const

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'client-session-'))
})
afterEach(() => {
  unlockRecord(home)
  rmSync(home, {recursive: true, force: true})
})

const written = (): unknown => JSON.parse(recordText(home) ?? 'null')
const expiry = (seconds: number) => ({version: 1, origin: 'https://vault.example.test', expiresAt: at(seconds)})
const lease = (seconds: number): RouteHandler => ({status: 200, body: {auth: {lease_duration: seconds}}})

/** A new process: its own session store and Touch ID helper, the same home. */
function harness(routes: Record<string, RouteHandler> = {}) {
  const store = fakeStore({'GET sys/mounts': {status: 200, body: {}}, ...routes})
  const touch = fakeTouchIdHelper()
  const deps: ClientDeps = {
    env: {VAULT_HOST: 'vault.example.test'},
    fetch: store.fetch,
    session: createSessionStore(touch.helper),
    home,
    now: () => NOW,
  }
  return {store, touch, deps}
}

/** Everything a caller, the operator and the store can see of one open. */
async function observe(routes: Record<string, RouteHandler> = {}) {
  const h = harness(routes)
  const outcome = await openSession(REQUEST, h.deps)
  return {
    result: outcome.ok && outcome.session.kind === 'store' ? {renewal: outcome.session.renewal} : outcome,
    warning: outcome.ok && outcome.session.kind === 'store' ? outcome.session.warning : undefined,
    prompts: h.touch.releases,
    requests: [...h.store.renewals, ...h.store.calls].map(call => `${call.method} ${call.path}`),
  }
}

describe('openSession never depends on the record', () => {
  it.each([
    ['an expired record', () => putRecord(home, at(-3600))],
    ['a damaged record', () => putRecordText(home, '{')],
    ['a record other users can read', () => putRecordText(home, JSON.stringify(expiry(-3600)), 0o644)],
    ['a record for another vault', () => putRecord(home, at(-3600), 'https://other.example.test')],
  ])('behaves with %s exactly as with none, and leaves it correct', async (_label, arrange) => {
    const baseline = await observe()
    rmSync(join(home, '.config'), {recursive: true, force: true})
    arrange()
    expect(await observe()).toEqual(baseline)
    expect(baseline.prompts).toHaveLength(1)
    expect(written()).toEqual(expiry(3600))
  })
})

describe('a successful renewal records the expiry', () => {
  it('creates a record for a session that has none', async () => {
    await openSession(REQUEST, harness().deps)
    expect(written()).toEqual(expiry(3600))
  })

  it('shortens it when the store caps the lease at the maximum lifetime', async () => {
    putRecord(home, at(3600))
    await openSession(REQUEST, harness({'POST auth/token/renew-self': lease(120)}).deps)
    expect(written()).toEqual(expiry(120))
  })

  it('counts the expiry from before the request, not from the reply', async () => {
    let elapsed = 0
    const h = harness({
      'POST auth/token/renew-self': () => {
        elapsed += 45
        return {status: 200, body: {auth: {lease_duration: 3600}}}
      },
    })
    await openSession(REQUEST, {...h.deps, now: () => new Date(NOW.getTime() + elapsed * 1000)})
    expect(written()).toEqual(expiry(3600))
  })

  it('writes nothing for a command that does not renew, the status tier or GitHub Actions', async () => {
    const h = harness()
    await openSession({...REQUEST, renew: false}, h.deps)
    await openSession({tier: 'status', command: 'status'}, h.deps)
    await openSession(REQUEST, {...h.deps, env: {GITHUB_ACTIONS: 'true'}})
    expect(recordText(home)).toBeUndefined()
  })

  it.each([
    ['a 500', {status: 500}],
    ['no lease', {status: 200, body: {auth: {}}}],
  ])('leaves the file as it was after %s from renew-self', async (_label, reply) => {
    putRecord(home, at(60))
    await openSession(REQUEST, harness({'POST auth/token/renew-self': reply}).deps)
    expect(written()).toEqual(expiry(60))
  })

  it('leaves the file as it was when the renewal reply is lost, and the next command still runs', async () => {
    putRecord(home, at(-60))
    const lost = harness({
      'POST auth/token/renew-self': () => {
        throw new Error('connection reset after the store renewed')
      },
    })
    expect((await openSession(REQUEST, lost.deps)).ok).toBe(true)
    expect(written()).toEqual(expiry(-60))

    const next = harness()
    expect((await openSession(REQUEST, next.deps)).ok).toBe(true)
    expect(next.touch.releases).toHaveLength(1)
    expect(written()).toEqual(expiry(3600))
  })

  it('leaves the file alone when the store is unreachable', async () => {
    putRecord(home, at(60))
    await openSession(REQUEST, {...harness().deps, fetch: unreachableFetch})
    expect(written()).toEqual(expiry(60))
  })

  it('leaves the record on an ordinary 403, which can be the policy', async () => {
    const h = harness({'GET sys/mounts': {status: 403}})
    const outcome = await openSession(REQUEST, h.deps)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    await outcome.session.api('GET', 'sys/mounts')
    expect(written()).toEqual(expiry(3600))
  })

  it('removes the record when renew-self answers 403', async () => {
    putRecord(home, at(60))
    expect((await openSession(REQUEST, harness({'POST auth/token/renew-self': {status: 403}}).deps)).ok).toBe(true)
    expect(recordText(home)).toBeUndefined()
  })
})

describe('a record that cannot be kept changes nothing for the command', () => {
  it('is removed when the write fails and the removal works', async () => {
    const baseline = await observe()
    putRecord(home, at(-60))
    const rename = failRecordWrites()
    try {
      expect(await observe()).toEqual(baseline)
    } finally {
      rename.mockRestore()
    }
    expect(recordText(home)).toBeUndefined()
    expect([...new Bun.Glob('*').scanSync({cwd: join(home, '.config', 'infra'), dot: true})]).toEqual([])
  })

  it.each([
    ['a renewal', {}],
    ['a refused renewal', {'POST auth/token/renew-self': {status: 403}}],
  ] as [string, Record<string, RouteHandler>][])(
    'stays as it was after %s when the write and the removal both fail',
    async (_label, routes) => {
      const baseline = await observe(routes)
      rmSync(join(home, '.config'), {recursive: true, force: true})
      putRecord(home, at(-60))
      lockRecord(home)
      expect(await observe(routes)).toEqual(baseline)
      expect(written()).toEqual(expiry(-60))
    },
  )
})

describe('a release that fails', () => {
  it.each(['no-session', 'not-trusted', 'session-unusable'] as const)(
    'removes the record on %s: the Keychain holds no session this build can use',
    async kind => {
      putRecord(home, at(60))
      const h = harness()
      h.touch.helper.release = async () => refusal(kind)
      expect(await openSession(REQUEST, h.deps)).toMatchObject({ok: false, reason: 'login-required'})
      expect(recordText(home)).toBeUndefined()
    },
  )

  it('removes it for an item the session store itself cannot read', async () => {
    putRecord(home, at(60))
    const h = harness()
    h.touch.helper.release = async () => ({ok: true, token: 'hvs.a-bare-token-with-no-envelope'})
    expect(await openSession(REQUEST, h.deps)).toMatchObject({ok: false, reason: 'login-required'})
    expect(recordText(home)).toBeUndefined()
  })

  it.each([
    ['denied', 'presence'],
    ['cancelled', 'presence'],
    ['no-biometry', 'presence'],
    ['no-gui-session', 'presence'],
    ['screen-locked', 'presence'],
    ['keychain-error', 'helper'],
    ['helper-error', 'helper'],
    ['timed-out', 'helper'],
    ['session-changed', 'helper'],
  ] as const)('keeps the record on %s', async (kind, reason) => {
    putRecord(home, at(60))
    const h = harness()
    h.touch.helper.release = async () => refusal(kind)
    expect(await openSession(REQUEST, h.deps)).toMatchObject({ok: false, reason})
    expect(written()).toEqual(expiry(60))
  })
})
