import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createCapturedCtx} from '../../lib/mcp-ctx-fixture'
import {fakeSessionStore} from '../../lib/vault/__fixtures__/fakes'
import {fakeKv} from '../../lib/vault/__fixtures__/kv'
import {resolveManagementKey} from '../agent/setup-core/management'
import {cliproxyConfigGetAction, cliproxyConfigSetAction} from './config'
import {cliproxyKeysAddAction, cliproxyKeysListAction, cliproxyKeysRemoveAction} from './keys'
import {cliproxyModelsAction} from './models'
import {cliproxyResetQuotaAction} from './reset-quota'
import {cliproxyStatusAction} from './status'

// A key held in the store goes only to the canonical proxy origin. A CLIPROXY_URL (or --url) that points anywhere else
// never receives it: the command refuses before the store is read and says to pass the key explicitly.

const CANONICAL = 'https://cliproxy.fro.bot'
const DECOY_URL = 'https://decoy.example.test'
const STORE_KEYS = {
  'shared/cliproxy-management': {CLIPROXY_MANAGEMENT_KEY: 'store-management-key'},
  'cliproxy/deploy': {CLIPROXY_API_KEY: 'store-api-key'},
}

const originalFetch = globalThis.fetch
let saved: string | undefined
let requests: {url: string; key: string | null; auth: string | null}[]

function holding() {
  const kv = fakeKv({records: STORE_KEYS})
  return {kv, deps: {env: {VAULT_HOST: 'vault.example.test'}, fetch: kv.fetch, session: fakeSessionStore().store}}
}

beforeEach(() => {
  saved = process.env.CLIPROXY_URL
  requests = []
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      requests.push({
        url: String(input),
        key: headers.get('x-management-key'),
        auth: headers.get('authorization'),
      })
      return new Response('[]', {status: 200, headers: {'content-type': 'application/json'}})
    },
    {preconnect: originalFetch.preconnect},
  )
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (saved === undefined) delete process.env.CLIPROXY_URL
  else process.env.CLIPROXY_URL = saved
})

const sentAKey = (): boolean => requests.some(request => request.key !== null || request.auth !== null)

describe('a CLIPROXY_URL that is not the canonical origin gets no stored key', () => {
  it.each([
    [
      'keys list',
      (ctx: ReturnType<typeof createCapturedCtx>['ctx'], deps: ReturnType<typeof holding>['deps']) =>
        cliproxyKeysListAction({}, ctx, deps),
    ],
    [
      'keys add',
      (ctx: ReturnType<typeof createCapturedCtx>['ctx'], deps: ReturnType<typeof holding>['deps']) =>
        cliproxyKeysAddAction('sk-new', {}, ctx, deps),
    ],
    [
      'keys remove',
      (ctx: ReturnType<typeof createCapturedCtx>['ctx'], deps: ReturnType<typeof holding>['deps']) =>
        cliproxyKeysRemoveAction('sk-old', {}, ctx, deps),
    ],
    [
      'config get',
      (ctx: ReturnType<typeof createCapturedCtx>['ctx'], deps: ReturnType<typeof holding>['deps']) =>
        cliproxyConfigGetAction({}, ctx, deps),
    ],
    [
      'config set',
      (ctx: ReturnType<typeof createCapturedCtx>['ctx'], deps: ReturnType<typeof holding>['deps']) =>
        cliproxyConfigSetAction('debug', 'true', {}, ctx, deps),
    ],
    [
      'reset-quota',
      (ctx: ReturnType<typeof createCapturedCtx>['ctx'], deps: ReturnType<typeof holding>['deps']) =>
        cliproxyResetQuotaAction(undefined, {list: true}, ctx, deps),
    ],
  ])('%s: refuses before any store read or request, and names --key', async (_name, run) => {
    process.env.CLIPROXY_URL = DECOY_URL
    const h = holding()
    const {ctx, captured} = createCapturedCtx()
    await expect(run(ctx, h.deps)).rejects.toMatchObject({name: 'MockProcessExit'})
    expect(captured.stderr.join('')).toContain('--key')
    expect(captured.stderr.join('')).not.toContain('store-management-key')
    expect(h.kv.reads).toEqual([])
    expect(requests).toEqual([])
  })

  it('--url to another origin is refused the same way', async () => {
    const h = holding()
    const {ctx, captured} = createCapturedCtx()
    await expect(cliproxyKeysListAction({url: DECOY_URL}, ctx, h.deps)).rejects.toMatchObject({name: 'MockProcessExit'})
    expect(captured.stderr.join('')).toContain('--key')
    expect(h.kv.reads).toEqual([])
    expect(requests).toEqual([])
  })

  it('the canonical origin, by default or by --url with a trailing slash, still gets the stored key', async () => {
    delete process.env.CLIPROXY_URL
    const first = holding()
    await cliproxyKeysListAction({}, createCapturedCtx().ctx, first.deps)
    const second = holding()
    await cliproxyKeysListAction({url: `${CANONICAL}/`}, createCapturedCtx().ctx, second.deps)
    expect(requests.map(request => request.key)).toEqual(['store-management-key', 'store-management-key'])
    expect(requests.every(request => new URL(request.url).origin === CANONICAL)).toBe(true)
  })

  it('an explicit --key is the operator’s choice and goes where --url says', async () => {
    process.env.CLIPROXY_URL = DECOY_URL
    const h = holding()
    await cliproxyKeysListAction({key: 'explicit-key'}, createCapturedCtx().ctx, h.deps)
    expect(requests).toEqual([{url: `${DECOY_URL}/v0/management/api-keys`, key: 'explicit-key', auth: null}])
    expect(h.kv.reads).toEqual([])
  })

  it('models: no store read, no request, and the error says to pass --key', async () => {
    process.env.CLIPROXY_URL = DECOY_URL
    const h = holding()
    const {ctx, captured} = createCapturedCtx()
    await expect(cliproxyModelsAction({}, ctx, h.deps)).rejects.toMatchObject({name: 'MockProcessExit'})
    expect(captured.stderr.join('')).toContain('--key')
    expect(h.kv.reads).toEqual([])
    expect(requests).toEqual([])
  })

  it('models: the canonical origin still gets the stored API key', async () => {
    delete process.env.CLIPROXY_URL
    const h = holding()
    await cliproxyModelsAction({}, createCapturedCtx().ctx, h.deps).catch(() => undefined)
    expect(requests[0]).toMatchObject({url: `${CANONICAL}/v1/models`, auth: 'Bearer store-api-key'})
  })

  it('status: no store read and no key sent to the decoy origin', async () => {
    process.env.CLIPROXY_URL = DECOY_URL
    const h = holding()
    const {ctx} = createCapturedCtx()
    const spawn = () => ({exited: Promise.resolve(0), stdout: new Response('').body, stderr: new Response('').body})
    await cliproxyStatusAction({}, ctx, spawn as never, undefined, undefined, undefined, h.deps).catch(() => undefined)
    expect(h.kv.reads).toEqual([])
    expect(sentAKey()).toBe(false)
  })

  it('agent setup’s management key: refused for another origin, read for the canonical one', async () => {
    const h = holding()
    await expect(resolveManagementKey(undefined, 'agent setup', h.deps, DECOY_URL)).rejects.toThrow('--key')
    expect(h.kv.reads).toEqual([])
    expect(await resolveManagementKey(undefined, 'agent setup', h.deps, `${CANONICAL}/`)).toBe('store-management-key')
  })

  it('under GitHub Actions the injected key and CLIPROXY_URL work as before', async () => {
    process.env.CLIPROXY_URL = 'https://ci-proxy.example.test'
    const env = {GITHUB_ACTIONS: 'true', CLIPROXY_MANAGEMENT_KEY: 'actions-key'}
    await cliproxyKeysListAction({}, createCapturedCtx().ctx, {env})
    expect(requests).toEqual([
      {url: 'https://ci-proxy.example.test/v0/management/api-keys', key: 'actions-key', auth: null},
    ])
  })
})
