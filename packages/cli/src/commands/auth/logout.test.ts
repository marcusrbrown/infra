import {describe, expect, it} from 'bun:test'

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
