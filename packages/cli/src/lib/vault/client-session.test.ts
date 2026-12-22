import type {RouteHandler} from './__fixtures__/fakes'
import {chmodSync, existsSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createSessionStore} from '../auth/session-store'
import {fakeStore, fakeTouchIdHelper, forbiddenFetch, refusal, unreachableFetch} from './__fixtures__/fakes'
import {openSession, type ClientDeps} from './client'
import {readSessionState, sessionRecordPath, writeSessionRecord} from './operator-session-record'

const ORIGIN = 'https://vault.example.test'
const NOW = new Date('2026-12-05T12:00:00.000Z')
const at = (seconds: number): string => new Date(NOW.getTime() + seconds * 1000).toISOString()
const SIGNED_IN = at(-600)
const REQUEST = {tier: 'operator', command: 'gateway deploy'} as const

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'client-session-'))
})
afterEach(() => {
  const path = sessionRecordPath(home)
  if (path !== undefined && existsSync(dirname(path))) chmodSync(dirname(path), 0o700)
  rmSync(home, {recursive: true, force: true})
})

function record(expiresIn: number, origin = ORIGIN): void {
  writeSessionRecord(home, {origin, signedInAt: SIGNED_IN, expiresAt: at(expiresIn)})
}

const state = () => readSessionState(home, ORIGIN, NOW)
const lease = (seconds: number): RouteHandler => ({status: 200, body: {auth: {lease_duration: seconds}}})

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

describe('openSession refuses a session the record says has expired', () => {
  it.each([[0], [-3600]])('stops with no Touch ID prompt and no request (expiry %p s from now)', async expiresIn => {
    record(expiresIn)
    const h = harness()
    const network = forbiddenFetch()
    const outcome = await openSession(REQUEST, {...h.deps, fetch: network.fetch})
    expect(outcome).toMatchObject({ok: false, reason: 'login-required'})
    if (outcome.ok) return
    expect(outcome.message).toContain(`expired at ${at(expiresIn)}`)
    expect(outcome.message).toContain('infra login')
    expect(outcome.message).toContain(sessionRecordPath(home) ?? 'no path')
    expect(h.touch.releases).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('refuses a command that does not renew too', async () => {
    record(-1)
    const h = harness()
    const outcome = await openSession({...REQUEST, renew: false}, h.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'login-required'})
    expect(h.touch.releases).toEqual([])
  })

  it.each([
    ['there is no record', () => {}],
    ['the record is for another vault', () => record(-3600, 'https://other.example.test')],
    [
      'the record is unreadable',
      () => {
        record(-3600)
        chmodSync(sessionRecordPath(home) ?? '', 0o644)
      },
    ],
    ['the record is active', () => record(60)],
  ])('behaves as before when %s', async (_label, arrange) => {
    arrange()
    const h = harness()
    const outcome = await openSession(REQUEST, h.deps)
    expect(outcome.ok).toBe(true)
    expect(h.touch.releases).toHaveLength(1)
    expect(h.store.renewals).toHaveLength(1)
  })

  it('leaves the status tier and GitHub Actions alone', async () => {
    record(-3600)
    const h = harness()
    expect(await openSession({tier: 'status', command: 'status'}, h.deps)).toMatchObject({reason: 'no-status-token'})
    const actions = await openSession(REQUEST, {...h.deps, env: {GITHUB_ACTIONS: 'true'}})
    expect(actions).toMatchObject({ok: true, session: {kind: 'actions'}})
    expect(state().state).toBe('expired')
  })
})

describe('renewal keeps the record current', () => {
  it('extends the expiry by the returned lease and keeps the sign-in time', async () => {
    record(60)
    const h = harness({'POST auth/token/renew-self': lease(3600)})
    await openSession(REQUEST, h.deps)
    expect(state()).toMatchObject({state: 'active', record: {signedInAt: SIGNED_IN, expiresAt: at(3600)}})
  })

  it('shortens it when the store caps the lease at the maximum lifetime', async () => {
    record(3600)
    const h = harness({'POST auth/token/renew-self': lease(120)})
    await openSession(REQUEST, h.deps)
    expect(state()).toMatchObject({state: 'active', minutesLeft: 2, record: {expiresAt: at(120)}})
  })

  it('creates no record for a session that has none', async () => {
    const h = harness()
    await openSession(REQUEST, h.deps)
    expect(state()).toEqual({state: 'signed-out'})
  })

  it('leaves a record for another vault as it was', async () => {
    record(60, 'https://other.example.test')
    const h = harness()
    await openSession(REQUEST, h.deps)
    expect(readSessionState(home, 'https://other.example.test', NOW)).toMatchObject({record: {expiresAt: at(60)}})
  })

  it('leaves a sign-in that happened while Touch ID was pending', async () => {
    record(60)
    const h = harness({'POST auth/token/renew-self': lease(5)})
    const release = h.touch.helper.release
    h.touch.helper.release = async reason => {
      writeSessionRecord(home, {origin: ORIGIN, signedInAt: at(0), expiresAt: at(3600)})
      return release(reason)
    }
    await openSession(REQUEST, h.deps)
    expect(state()).toMatchObject({record: {signedInAt: at(0), expiresAt: at(3600)}})
  })

  it('removes the record when renew-self answers 403', async () => {
    record(60)
    const h = harness({'POST auth/token/renew-self': {status: 403}})
    const outcome = await openSession(REQUEST, h.deps)
    expect(outcome.ok).toBe(true)
    expect(state()).toEqual({state: 'signed-out'})
  })

  it.each([
    ['a 500', {status: 500}],
    ['no lease', {status: 200, body: {auth: {}}}],
  ])('leaves the record after %s from renew-self', async (_label, reply) => {
    record(60)
    await openSession(REQUEST, harness({'POST auth/token/renew-self': reply}).deps)
    expect(state()).toMatchObject({record: {expiresAt: at(60)}})
  })

  it('leaves the record when the store is unreachable', async () => {
    record(60)
    await openSession(REQUEST, {...harness().deps, fetch: unreachableFetch})
    expect(state()).toMatchObject({record: {expiresAt: at(60)}})
  })

  it('leaves the record on an ordinary 403, which can be the policy', async () => {
    record(60)
    const h = harness({'GET sys/mounts': {status: 403}, 'POST auth/token/renew-self': lease(3600)})
    const outcome = await openSession(REQUEST, h.deps)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    expect((await outcome.session.api('GET', 'sys/mounts')).kind).toBe('reply')
    expect(state()).toMatchObject({state: 'active', record: {expiresAt: at(3600)}})
  })

  it('does not fail the command when the record cannot be written or removed', async () => {
    const answers: Record<string, RouteHandler>[] = [{}, {'POST auth/token/renew-self': {status: 403}}]
    for (const routes of answers) {
      record(60)
      const directory = dirname(sessionRecordPath(home) ?? '')
      chmodSync(directory, 0o500)
      const outcome = await openSession(REQUEST, harness(routes).deps)
      expect(outcome.ok).toBe(true)
      chmodSync(directory, 0o700)
    }
  })
})

describe('a release that fails', () => {
  it.each(['no-session', 'not-trusted', 'session-unusable'] as const)(
    'removes the record on %s: the Keychain holds no session this build can use',
    async kind => {
      record(60)
      const h = harness()
      h.touch.helper.release = async () => refusal(kind)
      expect(await openSession(REQUEST, h.deps)).toMatchObject({ok: false, reason: 'login-required'})
      expect(state()).toEqual({state: 'signed-out'})
    },
  )

  it('removes it for an item the session store itself cannot read', async () => {
    record(60)
    const h = harness()
    h.touch.helper.release = async () => ({ok: true, token: 'hvs.a-bare-token-with-no-envelope'})
    expect(await openSession(REQUEST, h.deps)).toMatchObject({ok: false, reason: 'login-required'})
    expect(state()).toEqual({state: 'signed-out'})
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
    record(60)
    const h = harness()
    h.touch.helper.release = async () => refusal(kind)
    expect(await openSession(REQUEST, h.deps)).toMatchObject({ok: false, reason})
    expect(state()).toMatchObject({state: 'active', record: {expiresAt: at(60)}})
  })

  it.each([
    ['over an earlier record', () => record(60)],
    ['where there was none', () => {}],
  ])('leaves a sign-in recorded while the prompt was pending, %s', async (_label, arrange) => {
    arrange()
    const h = harness()
    h.touch.helper.release = async () => {
      writeSessionRecord(home, {origin: ORIGIN, signedInAt: at(0), expiresAt: at(3600)})
      return refusal('no-session')
    }
    await openSession(REQUEST, h.deps)
    expect(state()).toMatchObject({record: {signedInAt: at(0), expiresAt: at(3600)}})
  })
})
