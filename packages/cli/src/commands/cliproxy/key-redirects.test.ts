import type {ActionCtx} from '../../lib/action-ctx'

import {afterAll, beforeAll, describe, expect, it} from 'bun:test'

import {createCapturedCtx} from '../../lib/mcp-ctx-fixture'
import {createManagementApiKey, deleteManagementApiKey} from '../agent/setup-core/gh'
import {assertProxyKeyWorks, verifyModelsAvailable} from '../agent/setup-core/validation'
import {cliproxyConfigGetAction} from './config'
import {cliproxyKeysAddAction, cliproxyKeysListAction, cliproxyKeysRemoveAction} from './keys'
import {cliproxyModelsAction} from './models'
import {cliproxyResetQuotaAction} from './reset-quota'
import {checkGoRoute, checkProviderAuth, checkUsageStats, checkVersion} from './status'

// A key that was stored in the vault goes to the one origin the operator named, and a redirect never carries it
// anywhere else. Two real loopback servers stand in for the proxy and for "somewhere else": the first answers every
// request with a 302 to the second, and the second records anything that reaches it. With `redirect: 'follow'` (fetch's
// default) the key would arrive at the second server on the first redirect; every request below must stop at the first.

interface Seen {
  path: string
  key: string | null
  auth: string | null
}
let elsewhere: ReturnType<typeof Bun.serve>
let proxy: ReturnType<typeof Bun.serve>
const arrivedElsewhere: Seen[] = []
const arrivedAtProxy: Seen[] = []
let base: string

const record = (request: Request): Seen => ({
  path: new URL(request.url).pathname,
  key: request.headers.get('x-management-key'),
  auth: request.headers.get('authorization'),
})

beforeAll(() => {
  elsewhere = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      arrivedElsewhere.push(record(request))
      return new Response('[]', {headers: {'content-type': 'application/json'}})
    },
  })
  proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      arrivedAtProxy.push(record(request))
      return new Response(null, {
        status: 302,
        headers: {location: `http://127.0.0.1:${elsewhere.port}${new URL(request.url).pathname}`},
      })
    },
  })
  base = `http://127.0.0.1:${proxy.port}`
})
afterAll(async () => {
  await proxy.stop(true)
  await elsewhere.stop(true)
})

const KEY = 'stored-key-must-not-travel'

async function expectStopped(run: () => Promise<unknown>): Promise<string> {
  arrivedAtProxy.length = 0
  arrivedElsewhere.length = 0
  let message = ''
  try {
    await run()
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  // Exactly one request left, it carried the key to the origin that was asked, and nothing arrived anywhere else.
  expect(arrivedAtProxy).toHaveLength(1)
  expect(arrivedAtProxy[0]?.key ?? arrivedAtProxy[0]?.auth).toContain(KEY)
  expect(arrivedElsewhere).toEqual([])
  return message
}

const exits = (fn: (ctx: ActionCtx) => Promise<unknown>) => async () => {
  const {ctx, captured} = createCapturedCtx()
  try {
    await fn(ctx)
  } catch {
    // The action exits through the captured ctx.
  }
  throw new Error(captured.stderr.join('\n'))
}

describe('a redirect is an error that names the status, and is never followed', () => {
  it('keys list', async () => {
    const message = await expectStopped(exits(ctx => cliproxyKeysListAction({url: base, key: KEY}, ctx)))
    expect(message).toMatch(/302/)
    expect(message).not.toContain(KEY)
  })
  it('keys add and remove', async () => {
    expect(await expectStopped(exits(ctx => cliproxyKeysAddAction('sk-new', {url: base, key: KEY}, ctx)))).toMatch(
      /302/,
    )
    expect(await expectStopped(exits(ctx => cliproxyKeysRemoveAction('sk-old', {url: base, key: KEY}, ctx)))).toMatch(
      /302/,
    )
  })
  it('config get', async () => {
    expect(await expectStopped(exits(ctx => cliproxyConfigGetAction({url: base, key: KEY}, ctx)))).toMatch(/302/)
  })
  it('reset-quota', async () => {
    expect(
      await expectStopped(exits(ctx => cliproxyResetQuotaAction(undefined, {url: base, key: KEY, list: true}, ctx))),
    ).toMatch(/302/)
  })
  it('models', async () => {
    expect(await expectStopped(exits(ctx => cliproxyModelsAction({url: base, key: KEY}, ctx)))).toMatch(/302/)
  })
  it.each([
    ['usage stats', (url: string) => checkUsageStats(url, KEY)],
    ['latest version', (url: string) => checkVersion(url, KEY)],
    ['provider auth', (url: string) => checkProviderAuth(url, KEY)],
    ['the Go route', (url: string) => checkGoRoute(url, KEY)],
  ])('status probe: %s sends one request, reports the redirect and follows nothing', async (_name, probe) => {
    arrivedAtProxy.length = 0
    arrivedElsewhere.length = 0
    const result = await probe(base)
    expect(arrivedAtProxy).toHaveLength(1)
    expect(arrivedAtProxy[0]?.key ?? arrivedAtProxy[0]?.auth).toContain(KEY)
    expect(arrivedElsewhere).toEqual([])
    // Some probes report an unreachable proxy as a warning and others as an error: either way it is not a pass.
    expect(['warning', 'error']).toContain(result.level)
    expect(JSON.stringify(result)).toContain('302')
    expect(JSON.stringify(result)).not.toContain(KEY)
  })
  it('agent setup: create and delete the key, verify models, verify the key', async () => {
    expect(await expectStopped(() => createManagementApiKey(base, KEY, 'sk-new'))).toMatch(/302/)
    expect(await expectStopped(() => deleteManagementApiKey(base, KEY, 'sk-old'))).toMatch(/302/)
    expect(await expectStopped(() => verifyModelsAvailable(base, KEY, ['openai'], 'openai/gpt-4o'))).toMatch(/302/)
    expect(await expectStopped(() => assertProxyKeyWorks(base, KEY))).toMatch(/302/)
  })
})
