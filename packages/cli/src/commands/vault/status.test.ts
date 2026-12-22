import type {FetchFn} from './status'

import {describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {classifySealResponse, readFailedUnits, readSnapshotAge, readVaultStatus, vaultStatusAction} from './status'

const ORIGIN = 'https://vault.example.test'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {status})
}

function text(body: string, status = 200): Response {
  return new Response(body, {status})
}

const NOW = new Date('2026-12-06T12:00:00.000Z')
const hoursAgo = (hours: number): string =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString().replace('.000Z', 'Z')

interface Route {
  seal?: () => Response | Promise<Response>
  mounts?: () => Response | Promise<Response>
  marker?: () => Response | Promise<Response>
  failedUnits?: () => Response | Promise<Response>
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
    if (target.endsWith('/snapshot-marker')) return (routes.marker ?? (() => text(`${hoursAgo(3)}\n`)))()
    if (target.endsWith('/failed-units')) return (routes.failedUnits ?? (() => text(`${hoursAgo(3)} 0\n`)))()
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
    await vaultStatusAction(options, ctx, {env, fetch: fetcher(routes).fetch, now: () => NOW})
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
    expect(JSON.parse(good.text)).toEqual({
      ok: true,
      state: 'unsealed',
      audit: 'writable',
      snapshot: {state: 'fresh', at: hoursAgo(3), ageHours: 3},
      failedUnits: {state: 'none', count: 0, at: hoursAgo(3)},
    })
    expect(good.exit).toBeNull()

    const sealed = await run({seal: () => json({initialized: true, sealed: true})}, {json: true})
    expect(JSON.parse(sealed.text)).toEqual({
      ok: false,
      state: 'sealed',
      audit: 'not-checked',
      snapshot: {state: 'fresh', at: hoursAgo(3), ageHours: 3},
      failedUnits: {state: 'none', count: 0, at: hoursAgo(3)},
    })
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
      now: () => NOW,
      fetch: async url => {
        seen.push(String(url))
        if (String(url).endsWith('snapshot-marker')) return text(`${hoursAgo(1)}\n`)
        if (String(url).endsWith('failed-units')) return text(`${hoursAgo(1)} 0\n`)
        return String(url).endsWith('seal-status') ? json({initialized: true, sealed: false}) : json({}, 403)
      },
    })
    expect(seen.every(url => url.startsWith('https://vault.example.test/'))).toBe(true)
    expect(seen.filter(url => !url.includes('/v1/sys/'))).toEqual([
      'https://vault.example.test/snapshot-marker',
      'https://vault.example.test/failed-units',
    ])
  })
})

describe('readSnapshotAge', () => {
  const read = (marker: () => Response | Promise<Response>) =>
    readSnapshotAge(ORIGIN, {fetch: fetcher({marker}).fetch, now: () => NOW})

  it('reports a fresh marker with its timestamp and age in whole hours', async () => {
    expect(await read(() => text(`${hoursAgo(5)}\n`))).toEqual({state: 'fresh', at: hoursAgo(5), ageHours: 5})
  })

  it('reports a marker older than 36 hours as stale, with the age', async () => {
    expect(await read(() => text(`${hoursAgo(40)}\n`))).toEqual({state: 'stale', at: hoursAgo(40), ageHours: 40})
    expect((await read(() => text(`${hoursAgo(35)}\n`))).state).toBe('fresh')
  })

  it('reports a 404 as a missing marker', async () => {
    expect(await read(() => text('not found', 404))).toEqual({state: 'missing'})
  })

  it('reports anything else as unreadable: another status, a body that is not one timestamp, or no answer', async () => {
    for (const marker of [
      () => text('', 500),
      () => text('<html>nope</html>'),
      () => text(`${hoursAgo(1)}\nextra`),
      () => text(hoursAgo(-2)),
      () => {
        throw new Error('down')
      },
    ]) {
      expect((await read(marker)).state).toBe('unreadable')
    }
  })

  it('reads over plain GET with no credential, at the shared marker path', async () => {
    const routes = fetcher({})
    await readSnapshotAge(ORIGIN, {fetch: routes.fetch, now: () => NOW})

    expect(routes.requests).toEqual([{url: `${ORIGIN}/snapshot-marker`, method: 'GET', auth: null}])
  })
})

describe('readFailedUnits', () => {
  const read = (failedUnits: () => Response | Promise<Response>) =>
    readFailedUnits(ORIGIN, {fetch: fetcher({failedUnits}).fetch, now: () => NOW})

  it('tells no failed unit from some, with the count and its time', async () => {
    expect(await read(() => text(`${hoursAgo(5)} 0\n`))).toEqual({state: 'none', count: 0, at: hoursAgo(5)})
    expect(await read(() => text(`${hoursAgo(5)} 2\n`))).toEqual({state: 'failed', count: 2, at: hoursAgo(5)})
  })

  it('gives no count for one older than 36 hours, a 404, or anything else', async () => {
    expect(await read(() => text(`${hoursAgo(40)} 0\n`))).toEqual({state: 'stale', at: hoursAgo(40)})
    expect(await read(() => text('not found', 404))).toEqual({state: 'missing'})
    for (const failedUnits of [
      () => text('', 500),
      () => text('<html>nope</html>'),
      () => text(`${hoursAgo(1)}\n`),
      () => {
        throw new Error('down')
      },
    ]) {
      expect(await read(failedUnits)).toEqual({state: 'unreadable'})
    }
  })

  it('reads over plain GET with no credential, at the shared path', async () => {
    const routes = fetcher({})
    await readFailedUnits(ORIGIN, {fetch: routes.fetch, now: () => NOW})

    expect(routes.requests).toEqual([{url: `${ORIGIN}/failed-units`, method: 'GET', auth: null}])
  })
})

describe('vaultStatusAction: failed units on the host', () => {
  const line = (out: string): string => out.split('\n').find(row => row.startsWith('Failed units:')) ?? ''

  it('prints 0 as fine, while the store is sealed too', async () => {
    const {text: out, exit} = await run({})
    expect(line(out)).toBe(`Failed units: 0 (counted ${hoursAgo(3)})`)
    expect(out).toContain('Status: OK')
    expect(exit).toBeNull()

    const sealed = await run({seal: () => json({initialized: true, sealed: true})})
    expect(line(sealed.text)).toBe(`Failed units: 0 (counted ${hoursAgo(3)})`)
  })

  it('warns with the count and the command that lists them, and exits 1 as a stale snapshot does', async () => {
    const {text: out, exit} = await run({failedUnits: () => text(`${hoursAgo(9)} 2\n`)})

    expect(line(out)).toBe(
      `Failed units: WARNING, 2 (counted ${hoursAgo(9)}). List them: infra ssh vault -- systemctl --failed`,
    )
    expect(out).toContain('Status: DEGRADED')
    expect(exit).toBe(1)
  })

  it('reports a stale, unreadable or missing count as unknown, never as 0, and exits 1', async () => {
    for (const [failedUnits, expected] of [
      [
        () => text(`${hoursAgo(50)} 0\n`),
        `Failed units: unknown, the last count is older than 36 h (counted ${hoursAgo(50)})`,
      ],
      [() => text('garbage'), 'Failed units: unknown, /failed-units did not answer as a count'],
      [
        () => text('not found', 404),
        'Failed units: unknown, no count is served: the host is not updated, or the snapshot timer has not run since',
      ],
    ] as const) {
      const {text: out, exit} = await run({failedUnits})

      expect(line(out)).toBe(expected)
      expect(out).toContain('Status: DEGRADED')
      expect(exit).toBe(1)
    }
  })

  it('puts it in the JSON object, with ok false for failures and for every unknown', async () => {
    for (const [failedUnits, expected] of [
      [() => text(`${hoursAgo(1)} 2\n`), {state: 'failed', count: 2, at: hoursAgo(1)}],
      [() => text(`${hoursAgo(50)} 0\n`), {state: 'stale', at: hoursAgo(50)}],
      [() => text('garbage'), {state: 'unreadable'}],
      [() => text('not found', 404), {state: 'missing'}],
    ] as const) {
      const {text: out, exit} = await run({failedUnits}, {json: true})

      expect(JSON.parse(out)).toEqual({
        ok: false,
        state: 'unsealed',
        audit: 'writable',
        snapshot: {state: 'fresh', at: hoursAgo(3), ageHours: 3},
        failedUnits: expected,
      })
      expect(exit).toBe(1)
    }
  })
})

describe('vaultStatusAction: the snapshot age', () => {
  it('shows the age of the last snapshot, while the store is sealed too', async () => {
    const {text: out} = await run({
      seal: () => json({initialized: true, sealed: true}),
      marker: () => text(`${hoursAgo(7)}\n`),
    })

    expect(out).toContain('Store: sealed')
    expect(out).toContain(`Snapshot: fresh, 7 h old (${hoursAgo(7)})`)
  })

  it('names a stale marker, says what to check, and exits 1 even though the store is usable', async () => {
    const {text: out, errors, exit} = await run({marker: () => text(`${hoursAgo(50)}\n`)})

    expect(out).toContain(`Snapshot: STALE, 50 h old (${hoursAgo(50)})`)
    expect(errors).toContain('vault-raft-snapshot')
    expect(errors).toContain('infra vault snapshot-token')
    expect(out).toContain('Status: DEGRADED')
    expect(exit).toBe(1)
  })

  it('names a missing marker, and exits 1', async () => {
    const {text: out, errors, exit} = await run({marker: () => text('missing', 404)})

    expect(out).toContain('Snapshot: missing')
    expect(errors).toContain('no snapshot has succeeded')
    expect(exit).toBe(1)
  })

  it('names an unreadable marker, and exits 1', async () => {
    const {text: out, exit} = await run({marker: () => text('garbage')})

    expect(out).toContain('Snapshot: unreadable')
    expect(exit).toBe(1)
  })

  it('puts the snapshot in the JSON object, with ok false when it is stale or missing', async () => {
    const stale = await run({marker: () => text(`${hoursAgo(50)}\n`)}, {json: true})
    expect(JSON.parse(stale.text)).toMatchObject({
      ok: false,
      state: 'unsealed',
      snapshot: {state: 'stale', at: hoursAgo(50), ageHours: 50},
    })
    expect(stale.exit).toBe(1)

    const missing = await run({marker: () => text('missing', 404)}, {json: true})
    expect(JSON.parse(missing.text)).toMatchObject({ok: false, snapshot: {state: 'missing'}})
    expect(missing.exit).toBe(1)
  })
})
