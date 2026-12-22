import {mkdtempSync, rmSync} from 'node:fs'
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
  sessionToken,
  unreachableFetch,
  type FakeSessionOptions,
  type RouteHandler,
} from '../../lib/vault/__fixtures__/fakes'
import {readSessionState, writeSessionRecord} from '../../lib/vault/operator-session-record'
import {logoutAction, runLogout} from './logout'

function harness(options: {session?: FakeSessionOptions; routes?: Record<string, RouteHandler>} = {}) {
  const store = fakeStore({'POST auth/token/revoke-self': {status: 204}, ...options.routes})
  const session = fakeSessionStore(options.session)
  return {
    store,
    session,
    deps: {env: {VAULT_HOST: 'vault.example.test'}, fetch: store.fetch, session: session.store},
  }
}

describe('runLogout', () => {
  it('revokes the token itself, then clears the Keychain item', async () => {
    const h = harness()
    const result = await runLogout(h.deps)
    expect(result).toMatchObject({ok: true, remote: 'revoked', cleared: true})
    expect(h.store.calls).toEqual([
      {method: 'POST', path: 'auth/token/revoke-self', query: '', token: SESSION_TOKEN_TEXT, body: undefined},
    ])
    expect(h.session.calls).toEqual(['release', 'clear'])
    expect(h.session.reasons).toEqual(['logout'])
  })

  it('sends nothing, keeps the Keychain item and fails when the session came from another vault', async () => {
    const h = harness({
      session: {release: {ok: true, token: sessionToken(), origin: 'https://other.example.test'}},
    })
    const result = await runLogout(h.deps)
    expect(result).toMatchObject({ok: false, remote: 'not-done', cleared: false})
    expect(result.message).toContain(
      'session was issued by https://other.example.test, but VAULT_HOST resolves to https://vault.example.test: log in again, or unset VAULT_HOST',
    )
    expect(result.message).toContain('The Keychain item was kept')
    expect(h.store.calls).toEqual([])
    expect(h.store.renewals).toEqual([])
    expect(h.session.calls).toEqual(['release'])
  })

  it('exits 1 through the action when the session came from another vault', async () => {
    const h = harness({
      session: {release: {ok: true, token: sessionToken(), origin: 'https://other.example.test'}},
    })
    const {ctx, captured} = createCapturedCtx()
    await expect(logoutAction({}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.stderr.join('\n')).toContain('log in again, or unset VAULT_HOST')
    expect(h.store.calls).toEqual([])
  })

  it('treats an item in a format it does not read as a session it cannot revoke: it is cleared and says so', async () => {
    const h = harness({
      session: {
        release: refusal(
          'session-unusable',
          'The stored session is in a format this CLI does not read. Run `infra login`.',
        ),
      },
    })
    const result = await runLogout(h.deps)
    expect(result).toMatchObject({ok: false, remote: 'not-done', cleared: true})
    expect(result.message).toContain('Cleared locally')
    expect(result.message).toContain('expires on its own')
    expect(result.message).not.toContain('infra auth revoke-all')
    expect(h.store.calls).toEqual([])
    expect(h.session.calls).toEqual(['release', 'clear'])
  })

  it('clears locally and says remote revocation did not happen when the store is unreachable', async () => {
    const h = harness()
    const result = await runLogout({...h.deps, fetch: unreachableFetch})
    expect(result).toMatchObject({ok: false, remote: 'not-done', cleared: true})
    expect(result.message).toContain('Cleared locally')
    expect(result.message).toContain('did not happen')
    expect(h.session.calls).toEqual(['release', 'clear'])
  })

  it('does not take a 403 from revoke-self as proof: it is unconfirmed, the item is cleared and the exit is nonzero', async () => {
    const h = harness({routes: {'POST auth/token/revoke-self': {status: 403}}})
    const result = await runLogout(h.deps)
    expect(result).toMatchObject({ok: false, remote: 'not-done', cleared: true})
    expect(result.message).toContain('Remote revoke unconfirmed (403: expired, revoked or refused)')
    expect(result.message).toContain('Cleared locally')
    expect(result.message).toContain('infra auth revoke-all')
    expect(h.session.calls).toEqual(['release', 'clear'])
  })

  it('exits 1 for a 403, as it does for an unreachable store', async () => {
    const h = harness({routes: {'POST auth/token/revoke-self': {status: 403}}})
    const {ctx, captured} = createCapturedCtx()
    await expect(logoutAction({}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.stderr.join('\n')).toContain('Remote revoke unconfirmed')
  })

  it('reports an unexpected status as not done, and still clears', async () => {
    const h = harness({routes: {'POST auth/token/revoke-self': {status: 500}}})
    expect(await runLogout(h.deps)).toMatchObject({ok: false, remote: 'not-done', cleared: true})
  })

  it('has nothing to revoke when no session is stored, and clears anyway', async () => {
    const network = forbiddenFetch()
    const h = harness({session: {release: refusal('no-session')}})
    const result = await runLogout({...h.deps, fetch: network.fetch})
    expect(result).toMatchObject({ok: true, remote: 'no-session', cleared: true})
    expect(network.calls()).toBe(0)
    expect(h.session.calls).toEqual(['release', 'clear'])
  })

  it('clears locally and sends nothing when Touch ID is refused', async () => {
    const network = forbiddenFetch()
    const h = harness({session: {release: refusal('cancelled')}})
    const result = await runLogout({...h.deps, fetch: network.fetch})
    expect(result).toMatchObject({ok: false, remote: 'not-done', cleared: true})
    expect(result.message).toContain('infra auth revoke-all')
    expect(network.calls()).toBe(0)
    expect(h.session.calls).toEqual(['release', 'clear'])
  })

  it('fails when the local item cannot be cleared', async () => {
    const h = harness({session: {clear: refusal('keychain-error', 'The Keychain refused the request.')}})
    const result = await runLogout(h.deps)
    expect(result).toMatchObject({ok: false, remote: 'revoked', cleared: false})
    expect(result.message).toContain('Keychain')
  })

  it('does nothing in GitHub Actions: no helper call and no request', async () => {
    const network = forbiddenFetch()
    const h = harness()
    const result = await runLogout({...h.deps, env: {GITHUB_ACTIONS: 'true'}, fetch: network.fetch})
    expect(result).toMatchObject({ok: true, remote: 'no-session', cleared: false})
    expect(h.session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })
})

describe('logoutAction', () => {
  it('prints the outcome and exits 1 when remote revocation did not happen', async () => {
    const h = harness()
    const {ctx, captured} = createCapturedCtx()
    await expect(logoutAction({}, ctx, {...h.deps, fetch: unreachableFetch})).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.stderr.join('\n')).toContain('Cleared locally')
  })

  it('returns normally after a full logout', async () => {
    const h = harness()
    const {ctx, captured} = createCapturedCtx()
    await logoutAction({}, ctx, h.deps)
    expect(captured.stdout.join('\n')).toContain('Signed out')
    expect(captured.exit).toBeNull()
  })
})

describe('logout and the local session record', () => {
  const origin = 'https://vault.example.test'
  const now = new Date('2026-12-05T12:00:00.000Z')
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'logout-record-'))
    writeSessionRecord(home, {origin, signedInAt: now.toISOString(), expiresAt: '2026-12-05T13:00:00.000Z'})
  })
  afterEach(() => {
    rmSync(home, {recursive: true, force: true})
  })

  const state = () => readSessionState(home, origin, now).state
  const signOut = (options: Parameters<typeof harness>[0] = {}) => {
    const h = harness(options)
    return {...h, deps: {...h.deps, home}}
  }

  it.each([
    ['the token was revoked', {}],
    ['there was no session', {session: {release: refusal('no-session')}}],
    ['the revoke was unconfirmed but the item was cleared', {routes: {'POST auth/token/revoke-self': {status: 403}}}],
    ['the token was revoked but the item was not cleared', {session: {clear: refusal('keychain-error')}}],
  ] as const)('removes it when %s', async (_label, options) => {
    await runLogout(signOut(options).deps)
    expect(state()).toBe('signed-out')
  })

  it.each([
    [
      'the session is for another vault',
      {session: {release: {ok: true, token: sessionToken(), origin: 'https://other.example.test'}}},
    ],
    ['nothing was revoked or cleared', {session: {release: refusal('denied'), clear: refusal('keychain-error')}}],
  ] as const)('keeps it when %s', async (_label, options) => {
    await runLogout(signOut(options).deps)
    expect(state()).toBe('active')
  })

  it('still releases and clears a session the record says has expired', async () => {
    writeSessionRecord(home, {origin, signedInAt: '2026-12-05T10:00:00.000Z', expiresAt: '2026-12-05T11:00:00.000Z'})
    const h = signOut()
    await runLogout(h.deps)
    expect(h.session.calls).toEqual(['release', 'clear'])
    expect(state()).toBe('signed-out')
  })

  it('does not touch it in GitHub Actions', async () => {
    const h = signOut()
    await runLogout({...h.deps, env: {GITHUB_ACTIONS: 'true'}})
    expect(state()).toBe('active')
  })
})
