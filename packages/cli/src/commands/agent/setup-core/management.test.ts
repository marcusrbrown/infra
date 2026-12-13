import {describe, expect, it} from 'bun:test'

import {fakeSessionStore, forbiddenFetch} from '../../../lib/vault/__fixtures__/fakes'
import {fakeKv} from '../../../lib/vault/__fixtures__/kv'
import {resolveManagementKey} from './management'

const STORE_ENV = {VAULT_HOST: 'vault.example.test'}

function store(records: Record<string, Record<string, unknown>>) {
  const kv = fakeKv({records})
  const session = fakeSessionStore()
  return {kv, session, deps: {env: STORE_ENV, fetch: kv.fetch, session: session.store}}
}

describe('resolveManagementKey', () => {
  it('returns an explicit --key without touching the store', async () => {
    const guard = forbiddenFetch()
    const session = fakeSessionStore()
    expect(
      await resolveManagementKey('explicit', 'cliproxy keys list', {fetch: guard.fetch, session: session.store}),
    ).toBe('explicit')
    expect(guard.calls()).toBe(0)
    expect(session.calls).toEqual([])
  })

  it('reads the shared record locally: one Touch ID, one read, and never the ambient environment', async () => {
    const h = store({'shared/cliproxy-management': {CLIPROXY_MANAGEMENT_KEY: 'from-store', OTHER: 'not-asked'}})
    const key = await resolveManagementKey(undefined, 'agent setup', {
      ...h.deps,
      env: {...STORE_ENV, CLIPROXY_MANAGEMENT_KEY: 'decoy-ambient'},
    })
    expect(key).toBe('from-store')
    expect(h.session.reasons).toEqual(['agent setup'])
    expect(h.kv.reads).toEqual(['shared/cliproxy-management'])
  })

  it('stops with the input named and the way to store it when the store lacks it', async () => {
    const h = store({})
    const run = resolveManagementKey(undefined, 'cliproxy keys list', h.deps)
    await expect(run).rejects.toThrow('CLIPROXY_MANAGEMENT_KEY')
    await expect(run).rejects.toThrow('infra vault inputs')
  })

  it('under GitHub Actions takes the injected environment, and says so when it is missing', async () => {
    const guard = forbiddenFetch()
    const actions = {fetch: guard.fetch, session: fakeSessionStore().store}
    expect(
      await resolveManagementKey(undefined, 'cliproxy keys list', {
        ...actions,
        env: {GITHUB_ACTIONS: 'true', CLIPROXY_MANAGEMENT_KEY: 'injected'},
      }),
    ).toBe('injected')
    await expect(
      resolveManagementKey(undefined, 'cliproxy keys list', {...actions, env: {GITHUB_ACTIONS: 'true'}}),
    ).rejects.toThrow('Management API key is required')
    expect(guard.calls()).toBe(0)
  })
})
