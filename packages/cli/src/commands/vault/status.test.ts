import type {FetchFn} from './status'

import {describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {classifySealResponse, readVaultStatus, vaultStatusAction} from './status'

const ORIGIN = 'https://vault.example.test'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {status})
}

interface Route {
  seal?: () => Response | Promise<Response>
  mounts?: () => Response | Promise<Response>
}

function fetcher(routes: Route): {fetch: FetchFn; requests: {url: string; method: string; auth: string | null}[]} {
  const requests: {url: string; method: string; auth: string | null}[] = []
  const fetch: FetchFn = async (url, init) => {
    const target = String(url)
    requests.push({
      url: target,
      method: init?.method ?? 'GET',
      auth: new Headers(init?.headers).get('x-vault-token') ?? new Headers(init?.headers).get('authorization'),
    })
    if (target.endsWith('/v1/sys/seal-status'))
      return (routes.seal ?? (() => json({initialized: true, sealed: false})))()
    if (target.endsWith('/v1/sys/mounts'))
      return (routes.mounts ?? (() => json({errors: ['permission denied']}, 403)))()
    throw new Error(`unexpected request: ${target}`)
  }
  return {fetch, requests}
}

describe('classifySealResponse', () => {
  it('maps a seal-status body to a state, checking initialised before sealed', () => {
    expect(classifySealResponse(200, {initialized: true, sealed: false})).toBe('unsealed')
    expect(classifySealResponse(200, {initialized: true, sealed: true})).toBe('sealed')
    expect(classifySealResponse(200, {initialized: false, sealed: true})).toBe('uninitialized')
  })

  it('maps a proxy error to unreachable and any other non-200 to unknown', () => {
    for (const status of [502, 503, 504]) expect(classifySealResponse(status, undefined)).toBe('unreachable')
    for (const status of [301, 403, 404, 500]) expect(classifySealResponse(status, undefined)).toBe('unknown')
  })

  it('claims nothing from a body that is not exactly two booleans', () => {
    for (const body of [undefined, null, 'ok', [], {}, {sealed: false}, {initialized: 'yes', sealed: false}]) {
      expect(classifySealResponse(200, body), JSON.stringify(body)).toBe('unknown')
    }
  })
})

describe('readVaultStatus', () => {
  it('reports an unsealed store whose audit device writes', async () => {
    const {fetch} = fetcher({})
    expect(await readVaultStatus(ORIGIN, {fetch})).toEqual({state: 'unsealed', audit: 'writable'})
  })

  it('reports a sealed store, and does not probe audit: the device loads only when unsealed', async () => {
    const {fetch, requests} = fetcher({seal: () => json({initialized: true, sealed: true})})
    expect(await readVaultStatus(ORIGIN, {fetch})).toEqual({state: 'sealed', audit: 'not-checked'})
    expect(requests).toHaveLength(1)
  })

  it('reports an uninitialised store before it reports sealed: it also says sealed', async () => {
    const {fetch} = fetcher({seal: () => json({initialized: false, sealed: true})})
    expect(await readVaultStatus(ORIGIN, {fetch})).toEqual({state: 'uninitialized', audit: 'not-checked'})
  })

  it('reports audit blocked when the unauthenticated probe is refused with a server error', async () => {
    const {fetch} = fetcher({mounts: () => json({errors: ['internal error']}, 500)})
    expect(await readVaultStatus(ORIGIN, {fetch})).toEqual({state: 'unsealed', audit: 'blocked'})
  })

  it('reports audit unknown, not writable, when the probe gets an answer it does not understand', async () => {
    for (const status of [200, 404, 301]) {
      const {fetch} = fetcher({mounts: () => json({}, status)})
      expect((await readVaultStatus(ORIGIN, {fetch})).audit, String(status)).toBe('unknown')
    }
    const {fetch} = fetcher({
      mounts: () => {
        throw new Error('connection reset')
      },
    })
    expect((await readVaultStatus(ORIGIN, {fetch})).audit).toBe('unknown')
  })

  it('reports unreachable on a network error or a gateway failure', async () => {
    const down = fetcher({
      seal: () => {
        throw new Error('connect ECONNREFUSED')
      },
    })
    expect(await readVaultStatus(ORIGIN, {fetch: down.fetch})).toEqual({state: 'unreachable', audit: 'not-checked'})

    for (const status of [502, 503, 504]) {
      const gateway = fetcher({seal: () => json({}, status)})
      expect((await readVaultStatus(ORIGIN, {fetch: gateway.fetch})).state, String(status)).toBe('unreachable')
    }
  })

  it('reports unknown when the answer is not OpenBao: another status, not JSON, or the wrong shape', async () => {
    for (const seal of [
      () => json({}, 404),
      () => new Response('<html>', {status: 200}),
      () => json({initialized: 'yes', sealed: false}),
      () => json({sealed: false}),
      () => json([]),
    ]) {
      const {fetch} = fetcher({seal})
      expect(await readVaultStatus(ORIGIN, {fetch})).toEqual({state: 'unknown', audit: 'not-checked'})
    }
  })

  it('sends no token and no credential of any kind', async () => {
    const {fetch, requests} = fetcher({})
    await readVaultStatus(ORIGIN, {fetch})
    expect(requests.length).toBeGreaterThan(0)
    for (const request of requests) {
      expect(request.method).toBe('GET')
      expect(request.auth).toBeNull()
    }
  })

  it('maps each state to a distinct result', async () => {
    const results = await Promise.all(
      [
        {seal: () => json({initialized: true, sealed: false})},
        {seal: () => json({initialized: true, sealed: true})},
        {
          seal: () => {
            throw new Error('down')
          },
        },
        {mounts: () => json({}, 500)},
      ].map(async routes => JSON.stringify(await readVaultStatus(ORIGIN, {fetch: fetcher(routes).fetch}))),
    )
    expect(new Set(results).size).toBe(4)
  })
})

async function run(routes: Route, options: {json?: boolean} = {}, env: Record<string, string> = {}) {
  const {ctx, captured} = createCapturedCtx()
  let exit: number | null = null
  try {
    await vaultStatusAction(options, ctx, {env, fetch: fetcher(routes).fetch})
  } catch (error) {
    if (error instanceof MockProcessExit) exit = error.code
    else throw error
  }
  return {text: captured.stdout.join('\n'), errors: captured.stderr.join('\n'), exit}
}

describe('vaultStatusAction', () => {
  it('prints an unsealed store with a writable audit device and exits 0', async () => {
    const {text, exit} = await run({})
    expect(text).toContain('Store: unsealed')
    expect(text).toContain('Audit: writable')
    expect(exit).toBeNull()
  })

  it('says how to unseal a sealed store, and exits 1', async () => {
    const {text, errors, exit} = await run({seal: () => json({initialized: true, sealed: true})})
    expect(text).toContain('Store: sealed')
    expect(`${text}\n${errors}`).toContain('infra vault unseal')
    expect(exit).toBe(1)
  })

  it('says an uninitialised store was not initialised by provisioning, and exits 1', async () => {
    const {text, errors, exit} = await run({seal: () => json({initialized: false, sealed: true})})
    expect(text).toContain('Store: uninitialized')
    expect(`${text}\n${errors}`).toContain('provision')
    expect(exit).toBe(1)
  })

  it('names a blocked audit device and what that means, and exits 1', async () => {
    const {text, errors, exit} = await run({mounts: () => json({}, 500)})
    expect(text).toContain('Audit: blocked')
    expect(`${text}\n${errors}`).toMatch(/refus/i)
    expect(exit).toBe(1)
  })

  it('names an unreachable store, and exits 1', async () => {
    const {text, exit} = await run({
      seal: () => {
        throw new Error('down')
      },
    })
    expect(text).toContain('Store: unreachable')
    expect(exit).toBe(1)
  })

  it('emits one JSON object with --json, and exits 1 when the store is not usable', async () => {
    const good = await run({}, {json: true})
    expect(JSON.parse(good.text)).toEqual({ok: true, state: 'unsealed', audit: 'writable'})
    expect(good.exit).toBeNull()

    const sealed = await run({seal: () => json({initialized: true, sealed: true})}, {json: true})
    expect(JSON.parse(sealed.text)).toEqual({ok: false, state: 'sealed', audit: 'not-checked'})
    expect(sealed.exit).toBe(1)
  })

  it('refuses an invalid VAULT_HOST before it makes a request', async () => {
    const requests: string[] = []
    const {ctx, captured} = createCapturedCtx()
    let exit: number | null = null
    try {
      await vaultStatusAction({}, ctx, {
        env: {VAULT_HOST: '-oProxyCommand=x'},
        fetch: async url => {
          requests.push(String(url))
          return json({})
        },
      })
    } catch (error) {
      if (error instanceof MockProcessExit) exit = error.code
    }
    expect(requests).toEqual([])
    expect(exit).toBe(1)
    expect(captured.stderr.join('\n')).toContain('VAULT_HOST')
  })

  it('asks no token of anyone: reads the store with nothing but HTTPS', async () => {
    const seen: string[] = []
    const {ctx} = createCapturedCtx()
    await vaultStatusAction({}, ctx, {
      env: {VAULT_HOST: 'vault.example.test'},
      fetch: async url => {
        seen.push(String(url))
        return String(url).endsWith('seal-status') ? json({initialized: true, sealed: false}) : json({}, 403)
      },
    })
    expect(seen.every(url => url.startsWith('https://vault.example.test/v1/sys/'))).toBe(true)
  })
})
