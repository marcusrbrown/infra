import {describe, expect, it} from 'bun:test'

import {fakeStore, unreachableFetch} from './__fixtures__/fakes'
import {createTransport} from './client'
import {HOSTS_PATH, readHosts, readSecret} from './secrets'

const ORIGIN = 'https://vault.example.test'

function apiFor(fetch: Parameters<typeof createTransport>[0]['fetch'], token = 'tok') {
  const request = createTransport({origin: ORIGIN, fetch})
  return (method: 'GET', path: string) => request(method, path, {token})
}

describe('readSecret', () => {
  it('reads one KV v2 path and returns its string values', async () => {
    const store = fakeStore({
      'GET kv/data/gateway/discord': {
        status: 200,
        body: {data: {data: {DISCORD_TOKEN: 'abc', COUNT: 3, NESTED: {a: 1}}, metadata: {version: 2}}},
      },
    })
    const result = await readSecret(apiFor(store.fetch), 'gateway/discord')
    expect(result).toEqual({ok: true, values: {DISCORD_TOKEN: 'abc'}})
    expect(store.calls).toHaveLength(1)
    expect(store.calls[0]?.token).toBe('tok')
  })

  it('maps 403, 404 and a lost connection to distinct reasons', async () => {
    const denied = fakeStore({'GET kv/data/vpn/key': {status: 403, body: {errors: ['permission denied']}}})
    expect(await readSecret(apiFor(denied.fetch), 'vpn/key')).toEqual({ok: false, reason: 'denied'})
    const missing = fakeStore({'GET kv/data/vpn/key': {status: 404}})
    expect(await readSecret(apiFor(missing.fetch), 'vpn/key')).toEqual({ok: false, reason: 'not-found'})
    expect(await readSecret(apiFor(unreachableFetch), 'vpn/key')).toEqual({ok: false, reason: 'unreachable'})
  })

  it('reports an answer that is not a KV v2 read as unexpected, without its content', async () => {
    const store = fakeStore({'GET kv/data/vpn/key': {status: 200, body: {unrelated: true}}})
    expect(await readSecret(apiFor(store.fetch), 'vpn/key')).toEqual({ok: false, reason: 'unexpected'})
  })

  it('refuses a path that could leave the mount, before any request', async () => {
    const store = fakeStore({})
    for (const bad of ['../sys/seal', 'gateway/../vpn/x', '/gateway/x', 'gateway', 'gateway/', 'a b/c', '']) {
      expect(await readSecret(apiFor(store.fetch), bad)).toEqual({ok: false, reason: 'invalid-path'})
    }
    expect(store.calls).toEqual([])
  })
})

describe('readHosts', () => {
  it('reads config/hosts', async () => {
    const store = fakeStore({
      'GET kv/data/config/hosts': {status: 200, body: {data: {data: {GATEWAY_HOST: 'gateway.example.test'}}}},
    })
    expect(HOSTS_PATH).toBe('config/hosts')
    expect(await readHosts(apiFor(store.fetch))).toEqual({ok: true, values: {GATEWAY_HOST: 'gateway.example.test'}})
  })
})
