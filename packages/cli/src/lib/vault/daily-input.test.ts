import {describe, expect, it} from 'bun:test'

import {fakeSessionStore, forbiddenFetch} from './__fixtures__/fakes'
import {fakeKv} from './__fixtures__/kv'
import {dailyInput} from './daily-input'

const REQUEST = {name: 'CLIPROXY_API_KEY', inputs: 'daily:cliproxy', command: 'cliproxy models'}

describe('dailyInput', () => {
  it('reads the one name from the store with one Touch ID, and ignores the shell', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {CLIPROXY_API_KEY: 'from-store', CLIPROXY_SSH_KEY: 'not-asked'}}})
    const session = fakeSessionStore()
    const value = await dailyInput(REQUEST, {
      env: {VAULT_HOST: 'vault.example.test', CLIPROXY_API_KEY: 'decoy-ambient'},
      fetch: kv.fetch,
      session: session.store,
    })
    expect(value).toBe('from-store')
    expect(session.calls.filter(call => call === 'release')).toHaveLength(1)
    expect(kv.reads).toEqual(['cliproxy/deploy'])
  })

  it('returns undefined for an optional name the store lacks', async () => {
    const kv = fakeKv({records: {}})
    expect(
      await dailyInput(REQUEST, {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: kv.fetch,
        session: fakeSessionStore().store,
      }),
    ).toBeUndefined()
  })

  it('takes the environment, and never the store, under GitHub Actions and inside an MCP server', async () => {
    const guard = forbiddenFetch()
    const session = fakeSessionStore()
    const deps = {fetch: guard.fetch, session: session.store}
    expect(await dailyInput(REQUEST, {...deps, env: {GITHUB_ACTIONS: 'true', CLIPROXY_API_KEY: 'injected'}})).toBe(
      'injected',
    )
    expect(await dailyInput(REQUEST, {...deps, mcp: true, env: {CLIPROXY_API_KEY: 'mcp-host-env'}})).toBe(
      'mcp-host-env',
    )
    expect(await dailyInput(REQUEST, {...deps, mcp: true, env: {CLIPROXY_API_KEY: '  '}})).toBeUndefined()
    expect(guard.calls()).toBe(0)
    expect(session.calls).toEqual([])
  })

  it('stops under bun test when no store was injected, instead of reaching a real one', async () => {
    await expect(dailyInput(REQUEST, {env: {VAULT_HOST: 'vault.example.test'}})).rejects.toThrow(
      'No store was injected',
    )
  })
})

describe('dailyInput: where a stored key may be sent', () => {
  const CANONICAL = 'https://cliproxy.fro.bot'
  const holding = () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {CLIPROXY_API_KEY: 'from-store'}}})
    return {kv, deps: {env: {VAULT_HOST: 'vault.example.test'}, fetch: kv.fetch, session: fakeSessionStore().store}}
  }

  it('reads the store for the canonical origin, whatever trailing slash the URL has', async () => {
    const h = holding()
    const request = {...REQUEST, destination: {url: `${CANONICAL}/`, canonical: CANONICAL}}
    expect(await dailyInput(request, h.deps)).toBe('from-store')
  })

  it('refuses another origin before any store read or prompt, naming the flag and never the key', async () => {
    const h = holding()
    const request = {
      ...REQUEST,
      destination: {url: 'https://decoy.example.test', canonical: CANONICAL},
      flag: '--api-key',
    }
    const run = dailyInput(request, h.deps)
    await expect(run).rejects.toThrow('--api-key')
    await expect(run).rejects.toThrow(CANONICAL)
    expect(h.kv.reads).toEqual([])
  })

  it('under GitHub Actions and inside MCP the destination is not restricted: the environment is the source', async () => {
    const request = {...REQUEST, destination: {url: 'https://ci.example.test', canonical: CANONICAL}}
    expect(await dailyInput(request, {env: {GITHUB_ACTIONS: 'true', CLIPROXY_API_KEY: 'injected'}})).toBe('injected')
    expect(await dailyInput(request, {mcp: true, env: {CLIPROXY_API_KEY: 'mcp-env'}})).toBe('mcp-env')
  })
})
