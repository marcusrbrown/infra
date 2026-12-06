import type {TcpConnect} from './tcp-probe'

import {afterEach, describe, expect, it} from 'bun:test'
import {observationSchema} from './observation'
import {
  httpGet,
  MAX_BODY_CHARS,
  probeBroker,
  probeCliproxy,
  probeDashboard,
  probeGateway,
  probeKeeweb,
  probeTraces,
  probeUmami,
  probeVault,
  probeVpn,
  PUBLIC_PROBES,
  VPN_PROBE_PORT,
  vpnProbeHost,
  type ProbeOptions,
} from './public-probes'

const originalFetch = globalThis.fetch
const NOW = new Date('2026-11-01T12:00:00.000Z')

type FetchHandler = (url: string, init: RequestInit | undefined, call: number) => Promise<Response>

interface FetchRecorder {
  urls: string[]
}

function installFetch(handler: FetchHandler): FetchRecorder {
  const recorder: FetchRecorder = {urls: []}
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      if (typeof input !== 'string') {
        throw new TypeError(`Unexpected non-string fetch input: ${String(input)}`)
      }
      recorder.urls.push(input)
      return handler(input, init, recorder.urls.length)
    },
    {preconnect: originalFetch.preconnect},
  )
  return recorder
}

function hangUntilAborted(init: RequestInit | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal
    if (!signal) {
      reject(new Error('test fetch invoked without an abort signal'))
      return
    }
    signal.addEventListener('abort', () => reject(signal.reason))
  })
}

const baseOptions: ProbeOptions = {now: () => NOW}

afterEach(() => {
  globalThis.fetch = originalFetch
})

interface ProbeCase {
  name: string
  probe: (options?: ProbeOptions) => ReturnType<typeof probeBroker>
  url: string
  okBody: string
}

const probeCases: ProbeCase[] = [
  {name: 'keeweb', probe: probeKeeweb, url: 'https://kw.igg.ms/', okBody: '<html></html>'},
  {name: 'cliproxy', probe: probeCliproxy, url: 'https://cliproxy.fro.bot/healthz', okBody: 'ok'},
  {name: 'broker', probe: probeBroker, url: 'https://broker.fro.bot/healthz', okBody: '{"status":"ok"}'},
  {name: 'umami', probe: probeUmami, url: 'https://metrics.fro.bot/api/heartbeat', okBody: '{"ok":true}'},
  {name: 'dashboard', probe: probeDashboard, url: 'https://dashboard.fro.bot/api/healthz', okBody: '{"ok":true}'},
  {
    name: 'traces',
    probe: probeTraces,
    url: 'https://traces.fro.bot/healthz',
    okBody: '{"ok":true,"at":"2026-11-01T11:58:00.000Z"}',
  },
  {
    name: 'gateway',
    probe: probeGateway,
    url: 'https://dashboard.fro.bot/operator/health',
    okBody: '{"contractVersion":"2026-10-01"}',
  },
]

describe('PUBLIC_PROBES', () => {
  it('has one probe for each app that can be probed, including the vpn TCP probe', () => {
    expect(Object.keys(PUBLIC_PROBES).toSorted()).toEqual([
      'broker',
      'cliproxy',
      'dashboard',
      'gateway',
      'keeweb',
      'traces',
      'umami',
      'vault',
      'vpn',
    ])
  })
})

describe.each(probeCases)('$name probe', ({name, probe, url, okBody}) => {
  it('probes the expected public endpoint and returns a pass reachability observation', async () => {
    const recorder = installFetch(async () => new Response(okBody, {status: 200}))

    const observation = await probe(baseOptions)

    expect(recorder.urls).toEqual([url])
    expect(observation.kind).toBe('reachability')
    expect(observation.result).toBe('pass')
    expect(observation.source).toBe('http')
    expect(observation.observedAt).toBe('2026-11-01T12:00:00.000Z')
    expect(observation.detail?.statusCode).toBe(200)
    expect(observation.detail?.durationMs).toBeGreaterThanOrEqual(0)
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it('reports fail on a 5xx without retrying, and never copies the response body', async () => {
    const recorder = installFetch(async () => new Response('SECRET-UPSTREAM-BODY', {status: 503}))

    const observation = await probe(baseOptions)

    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(503)
    expect(recorder.urls).toHaveLength(1)
    expect(JSON.stringify(observation)).not.toContain('SECRET-UPSTREAM-BODY')
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it('reports fail on a 404', async () => {
    installFetch(async () => new Response('nope', {status: 404}))

    const observation = await probe(baseOptions)

    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(404)
  })

  it('reports unknown after exactly one retry on a network error, without leaking the error text', async () => {
    const recorder = installFetch(async () => {
      throw new Error('getaddrinfo ENOTFOUND secret-host.internal')
    })

    const observation = await probe(baseOptions)

    expect(observation.result).toBe('unknown')
    expect(observation.detail?.reason).toBe(name === 'gateway' ? 'dependency-unreachable' : 'network-error')
    expect(recorder.urls).toHaveLength(2)
    const serialized = JSON.stringify(observation)
    expect(serialized).not.toContain('ENOTFOUND')
    expect(serialized).not.toContain('secret-host')
    expect(observation.observedAt).toBe('2026-11-01T12:00:00.000Z')
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it('recovers when the retry succeeds', async () => {
    const recorder = installFetch(async (_url, _init, call) => {
      if (call === 1) {
        throw new Error('connection reset')
      }
      return new Response(okBody, {status: 200})
    })

    const observation = await probe(baseOptions)

    expect(observation.result).toBe('pass')
    expect(recorder.urls).toHaveLength(2)
  })

  it('reports unknown with a timeout reason when the request hangs, after one retry', async () => {
    const recorder = installFetch(async (_url, init) => hangUntilAborted(init))

    const observation = await probe({...baseOptions, timeoutMs: 15})

    expect(observation.result).toBe('unknown')
    // The gateway is observed through the dashboard, so any unreachable result is a dependency problem.
    expect(observation.detail?.reason).toBe(name === 'gateway' ? 'dependency-unreachable' : 'timeout')
    expect(recorder.urls).toHaveLength(2)
  })

  it('passes an abort signal to every request', async () => {
    let sawSignal = false
    installFetch(async (_url, init) => {
      sawSignal = init?.signal instanceof AbortSignal
      return new Response(okBody, {status: 200})
    })

    await probe(baseOptions)

    expect(sawSignal).toBe(true)
  })

  it('honours a baseUrl override', async () => {
    const recorder = installFetch(async () => new Response(okBody, {status: 200}))

    await probe({...baseOptions, baseUrl: 'https://probe.example.test'})

    expect(recorder.urls).toHaveLength(1)
    expect(new URL(recorder.urls[0] ?? '').origin).toBe('https://probe.example.test')
  })
})

describe('umami probe body predicate', () => {
  it('fails on 200 with {ok:false}', async () => {
    installFetch(async () => new Response('{"ok":false}', {status: 200}))
    const observation = await probeUmami(baseOptions)
    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(200)
  })

  it.each(['not json', '[]', 'null', '{"ok":"true"}', '{}', ''])('fails on 200 with body %j', async body => {
    installFetch(async () => new Response(body, {status: 200}))
    expect((await probeUmami(baseOptions)).result).toBe('fail')
  })

  it('does not retry on a bad body', async () => {
    const recorder = installFetch(async () => new Response('{"ok":false}', {status: 200}))
    await probeUmami(baseOptions)
    expect(recorder.urls).toHaveLength(1)
  })
})

describe('gateway probe', () => {
  it('passes on 200 with a non-empty contractVersion and carries it in detail', async () => {
    installFetch(async () => new Response('{"contractVersion":"2026-10-01","extra":"ignored"}', {status: 200}))

    const observation = await probeGateway(baseOptions)

    expect(observation.result).toBe('pass')
    expect(observation.detail?.contractVersion).toBe('2026-10-01')
    expect(JSON.stringify(observation)).not.toContain('ignored')
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it.each([
    ['empty string', '{"contractVersion":""}'],
    ['whitespace', '{"contractVersion":"   "}'],
    ['missing', '{}'],
    ['non-string', '{"contractVersion":2}'],
    ['null', '{"contractVersion":null}'],
    ['not json', 'upstream connect error'],
    ['array', '[]'],
    ['oversized', `{"contractVersion":"${'v'.repeat(65)}"}`],
    ['control characters', String.raw`{"contractVersion":"v1\nINJECTED"}`],
  ])('fails on 200 with %s contractVersion', async (_name, body) => {
    installFetch(async () => new Response(body, {status: 200}))

    const observation = await probeGateway(baseOptions)

    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(200)
    expect(observation.detail?.contractVersion).toBeUndefined()
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it('is unknown with a dependency reason when the dashboard cannot be reached', async () => {
    const recorder = installFetch(async () => {
      throw new Error('connect ECONNREFUSED')
    })

    const observation = await probeGateway(baseOptions)

    expect(observation.result).toBe('unknown')
    expect(observation.detail?.reason).toBe('dependency-unreachable')
    expect(recorder.urls).toHaveLength(2)
    expect(JSON.stringify(observation)).not.toContain('ECONNREFUSED')
  })

  it('is unknown with a dependency reason when the dashboard request times out', async () => {
    installFetch(async (_url, init) => hangUntilAborted(init))

    const observation = await probeGateway({...baseOptions, timeoutMs: 15})

    expect(observation.result).toBe('unknown')
    expect(observation.detail?.reason).toBe('dependency-unreachable')
  })

  it('fails on a 502 from the dashboard route', async () => {
    installFetch(async () => new Response('bad gateway', {status: 502}))
    const observation = await probeGateway(baseOptions)
    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(502)
  })
})

describe('httpGet', () => {
  it('does not retry by default', async () => {
    const recorder = installFetch(async () => {
      throw new Error('boom')
    })

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000})

    expect(attempt.kind).toBe('network-error')
    expect(recorder.urls).toHaveLength(1)
  })

  it('retries network errors up to the requested count', async () => {
    const recorder = installFetch(async () => {
      throw new Error('boom')
    })

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, retries: 2})

    expect(attempt.kind).toBe('network-error')
    expect(recorder.urls).toHaveLength(3)
  })

  it('keeps the response and measures duration on success', async () => {
    installFetch(async () => new Response('hi', {status: 200, statusText: 'OK'}))

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000})

    expect(attempt.kind).toBe('response')
    if (attempt.kind === 'response') {
      expect(attempt.status).toBe(200)
      expect(attempt.response.statusText).toBe('OK')
      expect(attempt.durationMs).toBeGreaterThanOrEqual(0)
      expect(attempt.body).toBeUndefined()
    }
  })

  it('reads the body only when asked', async () => {
    installFetch(async () => new Response('hello', {status: 200}))

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, readBody: true})

    expect(attempt.kind === 'response' ? attempt.body : null).toBe('hello')
  })

  it('classifies an abort as a timeout and keeps the error for callers that format messages', async () => {
    installFetch(async (_url, init) => hangUntilAborted(init))

    const attempt = await httpGet('https://example.test/', {timeoutMs: 10})

    expect(attempt.kind).toBe('network-error')
    if (attempt.kind === 'network-error') {
      expect(attempt.timedOut).toBe(true)
      expect(attempt.error).toBeInstanceOf(Error)
    }
  })

  it('classifies a plain error as not timed out', async () => {
    installFetch(async () => {
      throw new Error('boom')
    })

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000})

    expect(attempt.kind === 'network-error' ? attempt.timedOut : null).toBe(false)
  })
})

const bodyCheckingProbes = [
  {name: 'umami', probe: probeUmami},
  {name: 'gateway', probe: probeGateway},
] as const

interface TrackedBody {
  response: (status: number) => Response
  cancelled: () => boolean
}

function erroredBody(): TrackedBody {
  let cancelled = false
  return {
    response: status =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('stream broke: SECRET-STREAM-ERROR'))
          },
          cancel() {
            cancelled = true
          },
        }),
        {status},
      ),
    cancelled: () => cancelled,
  }
}

function stalledBody(): TrackedBody {
  let cancelled = false
  return {
    response: status =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true
          },
        }),
        {status},
      ),
    cancelled: () => cancelled,
  }
}

describe.each(bodyCheckingProbes)('$name probe response-body failures', ({probe}) => {
  it('reports fail with the original status, one request and no read, for a non-2xx whose body errors', async () => {
    const body = erroredBody()
    const recorder = installFetch(async () => body.response(503))

    const observation = await probe(baseOptions)

    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(503)
    expect(recorder.urls).toHaveLength(1)
    expect(JSON.stringify(observation)).not.toContain('SECRET-STREAM-ERROR')
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it('returns promptly with the original status for a non-2xx whose body never closes, and cancels the body', async () => {
    const body = stalledBody()
    const recorder = installFetch(async () => body.response(502))
    const started = performance.now()

    const observation = await probe({...baseOptions, timeoutMs: 5000})

    expect(performance.now() - started).toBeLessThan(1000)
    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(502)
    expect(recorder.urls).toHaveLength(1)
    expect(body.cancelled()).toBe(true)
  })

  it('reports fail keeping the status code, with one request, when a 2xx body errors', async () => {
    const body = erroredBody()
    const recorder = installFetch(async () => body.response(200))

    const observation = await probe(baseOptions)

    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(200)
    expect(observation.detail?.reason).toBeUndefined()
    expect(recorder.urls).toHaveLength(1)
    expect(JSON.stringify(observation)).not.toContain('SECRET-STREAM-ERROR')
  })

  it('reports fail keeping the status code, with one request, when a 2xx body stalls past the timeout', async () => {
    const body = stalledBody()
    const recorder = installFetch(async () => body.response(200))

    const observation = await probe({...baseOptions, timeoutMs: 30})

    expect(observation.result).toBe('fail')
    expect(observation.detail?.statusCode).toBe(200)
    expect(recorder.urls).toHaveLength(1)
    expect(body.cancelled()).toBe(true)
  })
})

describe('httpGet bounded body reads', () => {
  it('does not read or retry a non-2xx body, and returns the attempt with no body', async () => {
    const body = erroredBody()
    const recorder = installFetch(async () => body.response(500))

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, retries: 2, readBody: true})

    expect(attempt.kind).toBe('response')
    if (attempt.kind === 'response') {
      expect(attempt.status).toBe(500)
      expect(attempt.ok).toBe(false)
      expect(attempt.body).toBeUndefined()
    }
    expect(recorder.urls).toHaveLength(1)
  })

  it('does not throw when cancelling the body of a non-2xx response fails', async () => {
    installFetch(
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              throw new Error('cancel exploded')
            },
          }),
          {status: 500},
        ),
    )

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, readBody: true})

    expect(attempt.kind === 'response' ? attempt.status : null).toBe(500)
  })

  it('truncates a body larger than the limit to exactly the limit and cancels the stream', async () => {
    let cancelled = false
    let pulls = 0
    installFetch(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulls += 1
              controller.enqueue(new TextEncoder().encode('x'.repeat(10_000)))
            },
            cancel() {
              cancelled = true
            },
          }),
          {status: 200},
        ),
    )

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, readBody: true})

    expect(attempt.kind === 'response' ? attempt.body?.length : null).toBe(MAX_BODY_CHARS)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(20)
  })

  it('says whether the body was read to its end', async () => {
    installFetch(async () => new Response('{"ok":true}', {status: 200}))
    const whole = await httpGet('https://example.test/', {timeoutMs: 1000, readBody: true})
    expect(whole.kind === 'response' ? whole.bodyComplete : null).toBe(true)

    installFetch(async () => new Response('x'.repeat(MAX_BODY_CHARS + 1), {status: 200}))
    const oversized = await httpGet('https://example.test/', {timeoutMs: 1000, readBody: true})
    expect(oversized.kind === 'response' ? oversized.body?.length : null).toBe(MAX_BODY_CHARS)
    expect(oversized.kind === 'response' ? oversized.bodyComplete : null).toBe(false)
  })

  it('counts a body of exactly the limit as complete', async () => {
    installFetch(async () => new Response('x'.repeat(MAX_BODY_CHARS), {status: 200}))
    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, readBody: true})
    expect(attempt.kind === 'response' ? attempt.body?.length : null).toBe(MAX_BODY_CHARS)
    expect(attempt.kind === 'response' ? attempt.bodyComplete : null).toBe(true)
  })

  it('decodes multi-byte characters split across chunks', async () => {
    const bytes = new TextEncoder().encode('{"v":"€uro"}')
    const split = bytes.indexOf(0xe2) + 1
    installFetch(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, split))
              controller.enqueue(bytes.slice(split))
              controller.close()
            },
          }),
          {status: 200},
        ),
    )

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, readBody: true})

    expect(attempt.kind === 'response' ? attempt.body : null).toBe('{"v":"€uro"}')
  })

  it('returns a response attempt with no body when a 2xx body read fails, without retrying', async () => {
    const body = erroredBody()
    const recorder = installFetch(async () => body.response(200))

    const attempt = await httpGet('https://example.test/', {timeoutMs: 1000, retries: 2, readBody: true})

    expect(attempt.kind).toBe('response')
    if (attempt.kind === 'response') {
      expect(attempt.status).toBe(200)
      expect(attempt.body).toBeUndefined()
    }
    expect(recorder.urls).toHaveLength(1)
  })

  it('still retries when fetch itself rejects', async () => {
    const recorder = installFetch(async () => {
      throw new Error('boom')
    })

    await httpGet('https://example.test/', {timeoutMs: 1000, retries: 1, readBody: true})

    expect(recorder.urls).toHaveLength(2)
  })
})

describe('traces probe', () => {
  const at = '2026-11-01T11:58:00.000Z'

  it('passes only for a 2xx whose body says ok: true', async () => {
    installFetch(async () => new Response(JSON.stringify({ok: true, at}), {status: 200}))
    expect((await probeTraces(baseOptions)).result).toBe('pass')
  })

  it('fails a 503, which is the reporter saying the verdict is failing', async () => {
    installFetch(async () => new Response(JSON.stringify({ok: false, at}), {status: 503}))
    const observation = await probeTraces(baseOptions)
    expect(observation.result).toBe('fail')
    expect(observation.detail).toMatchObject({statusCode: 503})
  })

  it('fails a 200 whose body is not ok: true, or is not JSON', async () => {
    for (const body of ['{"ok":false}', '{"ok":"true"}', 'ok', '', '[]']) {
      installFetch(async () => new Response(body, {status: 200}))
      expect((await probeTraces(baseOptions)).result).toBe('fail')
    }
  })

  it('is unknown when the endpoint cannot be reached, and never carries the body', async () => {
    installFetch(async () => {
      throw new TypeError('connect failed')
    })
    const unreachable = await probeTraces(baseOptions)
    expect(unreachable.result).toBe('unknown')

    installFetch(async () => new Response(JSON.stringify({ok: true, at}), {status: 200}))
    expect(JSON.stringify(await probeTraces(baseOptions))).not.toContain(at)
  })
})

// ─── Vault: seal state and the snapshot freshness marker ──────────────────────

const SEAL_URL = 'https://vault.fro.bot/v1/sys/seal-status'
const MARKER_URL = 'https://vault.fro.bot/snapshot-marker'
const sealBody = (initialized: boolean, sealed: boolean): string =>
  JSON.stringify({initialized, sealed, version: '2.7.3', cluster_name: 'SECRET-CLUSTER'})

// The marker probe is switched by the shared constant; these tests name the state they test.
const markerOff: ProbeOptions = {...baseOptions, snapshotMarker: false}

async function reachability(options: ProbeOptions = markerOff) {
  const [first, ...rest] = await probeVault(options)
  expect(rest).toEqual([])
  if (first === undefined) throw new Error('the vault probe returned nothing')
  return first
}

function serve(
  marker: () => Response | Promise<Response>,
  seal: () => Response = () => new Response(sealBody(true, false)),
) {
  return installFetch(async url => {
    if (url === SEAL_URL) return seal()
    if (url === MARKER_URL) return marker()
    throw new Error(`unexpected request: ${url}`)
  })
}

describe('vault probe', () => {
  it('reads the seal state from the public seal-status path with no credential', async () => {
    const recorder = installFetch(async () => new Response(sealBody(true, false), {status: 200}))

    const observation = await reachability()

    expect(recorder.urls).toEqual([SEAL_URL])
    expect(observation).toMatchObject({
      id: 'public-reachability',
      kind: 'reachability',
      source: 'http',
      result: 'pass',
      observedAt: '2026-11-01T12:00:00.000Z',
    })
    expect(observation.detail?.statusCode).toBe(200)
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it('fails a sealed store, which is reachable but unusable', async () => {
    installFetch(async () => new Response(sealBody(true, true), {status: 200}))
    expect(await reachability()).toMatchObject({result: 'fail', detail: {statusCode: 200, reason: 'sealed'}})
  })

  it('fails an uninitialised store, which also reports sealed', async () => {
    installFetch(async () => new Response(sealBody(false, true), {status: 200}))
    expect(await reachability()).toMatchObject({result: 'fail', detail: {reason: 'uninitialized'}})
  })

  it('fails a 200 that is not a seal-status answer, and never copies any of the body', async () => {
    for (const body of ['<html>SECRET-CLUSTER</html>', '{}', '{"initialized":"yes","sealed":false}', '[]', '']) {
      installFetch(async () => new Response(body, {status: 200}))
      const observation = await reachability()
      expect(observation, body).toMatchObject({result: 'fail', detail: {reason: 'unexpected-response'}})
      expect(JSON.stringify(observation)).not.toContain('SECRET-CLUSTER')
    }
  })

  it('passes only a 200: any other 2xx fails, even with a valid unsealed body', async () => {
    installFetch(async () => new Response(sealBody(true, false), {status: 201}))
    expect(await reachability()).toMatchObject({
      result: 'fail',
      detail: {statusCode: 201, reason: 'unexpected-response'},
    })

    installFetch(async () => new Response(null, {status: 204}))
    expect(await reachability()).toMatchObject({
      result: 'fail',
      detail: {statusCode: 204, reason: 'unexpected-response'},
    })
  })

  it('does not follow a redirect, and never classifies the body of one', async () => {
    const seen: RequestInit['redirect'][] = []
    const recorder = installFetch(async (_url, init) => {
      seen.push(init?.redirect)
      return new Response(sealBody(true, false), {status: 302, headers: {location: 'https://elsewhere.example.test/'}})
    })

    const observation = await reachability()

    expect(seen).toEqual(['manual'])
    expect(recorder.urls).toEqual([SEAL_URL])
    expect(observation).toMatchObject({result: 'fail', detail: {statusCode: 302}})
    expect(observation.detail?.reason).toBeUndefined()
    expect(JSON.stringify(observation)).not.toContain('elsewhere')
  })

  it('leaves the other apps probes following redirects', async () => {
    const seen: RequestInit['redirect'][] = []
    installFetch(async (_url, init) => {
      seen.push(init?.redirect)
      return new Response('ok', {status: 200})
    })
    await probeCliproxy(baseOptions)
    expect(seen).toEqual([undefined])
  })

  it('fails a body that was cut at the size limit, without parsing the prefix', async () => {
    const valid = JSON.stringify({initialized: true, sealed: false})
    const prefix = valid + ' '.repeat(MAX_BODY_CHARS - valid.length)

    // The first 64 KiB parses as an unsealed store; what follows does not.
    installFetch(async () => new Response(`${prefix}TRAILING-GARBAGE`, {status: 200}))
    const garbage = await reachability()
    expect(garbage).toMatchObject({result: 'fail', detail: {statusCode: 200, reason: 'unexpected-response'}})
    expect(JSON.stringify(garbage)).not.toContain('TRAILING-GARBAGE')

    // An oversized body that is valid JSON end to end is refused too.
    installFetch(async () => new Response(`${prefix}   `, {status: 200}))
    expect(await reachability()).toMatchObject({result: 'fail', detail: {reason: 'unexpected-response'}})
  })

  it('still passes a body of exactly the size limit that is valid unsealed JSON', async () => {
    const valid = JSON.stringify({initialized: true, sealed: false})
    installFetch(async () => new Response(valid + ' '.repeat(MAX_BODY_CHARS - valid.length), {status: 200}))
    expect((await reachability()).result).toBe('pass')
  })

  it('fails a proxy or server error without retrying it', async () => {
    for (const status of [404, 500, 502, 503]) {
      const recorder = installFetch(async () => new Response('SECRET-UPSTREAM-BODY', {status}))
      const observation = await reachability()
      expect(observation.result).toBe('fail')
      expect(observation.detail?.statusCode).toBe(status)
      expect(recorder.urls).toHaveLength(1)
      expect(JSON.stringify(observation)).not.toContain('SECRET-UPSTREAM-BODY')
    }
  })

  it('is unknown when the store cannot be reached, after one retry', async () => {
    const recorder = installFetch(async () => {
      throw new TypeError('connect failed')
    })
    expect(await reachability()).toMatchObject({result: 'unknown', detail: {reason: 'network-error'}})
    expect(recorder.urls).toHaveLength(2)
  })

  it('is unknown with a timeout reason when the store never answers', async () => {
    installFetch((_url, init) => hangUntilAborted(init))
    expect(await reachability({...markerOff, timeoutMs: 20})).toMatchObject({
      result: 'unknown',
      detail: {reason: 'timeout'},
    })
  })

  it('follows the base URL override, with the probe paths appended', async () => {
    const recorder = installFetch(async () => new Response(sealBody(true, false), {status: 200}))
    await reachability({...markerOff, baseUrl: 'https://vault.example.test/'})
    expect(recorder.urls).toEqual(['https://vault.example.test/v1/sys/seal-status'])
  })

  describe('snapshot marker', () => {
    const hoursAgo = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString()
    const on: ProbeOptions = {...baseOptions, snapshotMarker: true}

    async function freshness(options: ProbeOptions = on) {
      const observations = await probeVault(options)
      expect(observations.map(observation => observation.id)).toEqual(['public-reachability', 'snapshot-freshness'])
      const observation = observations[1]
      if (observation === undefined) throw new Error('no snapshot-freshness observation')
      expect(observationSchema.safeParse(observation).success).toBe(true)
      return observation
    }

    it('reports nothing while it is off: no marker request and no second observation', async () => {
      const recorder = serve(() => new Response(hoursAgo(1)))
      const observations = await probeVault(markerOff)
      expect(observations.map(observation => observation.id)).toEqual(['public-reachability'])
      expect(recorder.urls).toEqual([SEAL_URL])
    })

    it('passes a marker inside the threshold, and records when it was written', async () => {
      const recorder = serve(() => new Response(`${hoursAgo(3)}\n`))
      const observation = await freshness()
      expect(recorder.urls).toEqual([SEAL_URL, MARKER_URL])
      expect(observation).toMatchObject({
        kind: 'reachability',
        source: 'http',
        result: 'pass',
        detail: {statusCode: 200, since: hoursAgo(3)},
      })
    })

    it('alerts on a marker older than the threshold, even though the store and its volume snapshots are fine', async () => {
      serve(() => new Response(hoursAgo(40)))
      const observation = await freshness()
      expect(observation).toMatchObject({result: 'fail', detail: {reason: 'marker-stale', since: hoursAgo(40)}})
    })

    it('alerts on a missing marker', async () => {
      serve(() => new Response('not found', {status: 404}))
      expect(await freshness()).toMatchObject({result: 'fail', detail: {statusCode: 404, reason: 'marker-missing'}})
    })

    it('alerts on a marker that is not one timestamp, and never copies its content', async () => {
      for (const body of ['', 'SECRET-MARKER-TEXT', `${hoursAgo(1)}\nSECRET-MARKER-TEXT`]) {
        serve(() => new Response(body))
        const observation = await freshness()
        expect(observation, body).toMatchObject({result: 'fail', detail: {reason: 'marker-invalid'}})
        expect(JSON.stringify(observation)).not.toContain('SECRET-MARKER-TEXT')
      }
    })

    it('fails an oversized marker body as invalid, even when it begins with a fresh timestamp', async () => {
      serve(() => new Response(`${hoursAgo(1)}\n${' '.repeat(MAX_BODY_CHARS)}`))
      expect(await freshness()).toMatchObject({result: 'fail', detail: {statusCode: 200, reason: 'marker-invalid'}})
    })

    it('does not follow a redirect for the marker either', async () => {
      const seen: RequestInit['redirect'][] = []
      installFetch(async (url, init) => {
        seen.push(init?.redirect)
        return url === SEAL_URL
          ? new Response(sealBody(true, false))
          : new Response(hoursAgo(1), {status: 302, headers: {location: 'https://elsewhere.example.test/'}})
      })
      expect(await freshness()).toMatchObject({result: 'fail', detail: {statusCode: 302}})
      expect(seen).toEqual(['manual', 'manual'])
    })

    it('alerts on any other failure to serve the marker, and is unknown when the host cannot be reached', async () => {
      serve(() => new Response('boom', {status: 502}))
      expect(await freshness()).toMatchObject({result: 'fail', detail: {statusCode: 502}})

      installFetch(async () => {
        throw new TypeError('connect failed')
      })
      const observations = await probeVault(on)
      expect(observations.map(observation => observation.result)).toEqual(['unknown', 'unknown'])
    })

    it('reads the marker of a sealed store: the route needs no unseal', async () => {
      serve(
        () => new Response(hoursAgo(2)),
        () => new Response(sealBody(true, true)),
      )
      const observations = await probeVault(on)
      expect(observations.map(observation => observation.result)).toEqual(['fail', 'pass'])
    })
  })
})

// ─── VPN: a TCP connect to the SSH port ───────────────────────────────────────

// TEST-NET-3 (RFC 5737): no test, fixture, log line or snapshot holds a real address.
const VPN_ADDRESS = '203.0.113.7'

function refuseWith(code: string): TcpConnect {
  return async () => {
    throw Object.assign(new Error(`connect ${code} ${VPN_ADDRESS}:22`), {code})
  }
}

describe('probeVpn', () => {
  it('probes port 22 of the given host and reports pass, tagged as a TCP measurement', async () => {
    const targets: {host: string; port: number}[] = []
    const observation = await probeVpn({
      ...baseOptions,
      host: VPN_ADDRESS,
      connect: async target => {
        targets.push(target)
      },
    })

    expect(VPN_PROBE_PORT).toBe(22)
    expect(targets).toEqual([{host: VPN_ADDRESS, port: 22}])
    expect(observation).toMatchObject({
      id: 'public-reachability',
      kind: 'reachability',
      source: 'tcp',
      result: 'pass',
      observedAt: '2026-11-01T12:00:00.000Z',
    })
    expect(observation.detail?.durationMs).toBeGreaterThanOrEqual(0)
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it.each([undefined, '', '  '])('is not measured, never a failure, when the host is %p', async host => {
    let called = false
    const observation = await probeVpn({
      ...baseOptions,
      ...(host === undefined ? {} : {host}),
      connect: async () => {
        called = true
      },
    })

    expect(observation).toEqual({
      id: 'public-reachability',
      kind: 'reachability',
      source: 'config',
      result: 'not_measured',
      observedAt: null,
      detail: {reason: 'missing-config'},
    })
    expect(called).toBe(false)
  })

  it.each([
    ['a port', `${VPN_ADDRESS}:22`],
    ['a scheme', `ssh://${VPN_ADDRESS}`],
    ['a flag', '-oProxyCommand=x'],
  ])('is unknown with the fixed reason invalid-config for %s, and never echoes the value', async (_label, host) => {
    let called = false
    const observation = await probeVpn({
      ...baseOptions,
      host,
      connect: async () => {
        called = true
      },
    })

    expect(observation).toMatchObject({result: 'unknown', source: 'tcp', detail: {reason: 'invalid-config'}})
    expect(JSON.stringify(observation)).not.toContain(VPN_ADDRESS)
    expect(JSON.stringify(observation)).not.toContain('ProxyCommand')
    expect(called).toBe(false)
    expect(observationSchema.safeParse(observation).success).toBe(true)
  })

  it.each([
    ['ETIMEDOUT', 'fail', 'timeout'],
    ['ECONNREFUSED', 'fail', 'refused'],
    ['EHOSTUNREACH', 'fail', 'unreachable'],
    ['ENOTFOUND', 'unknown', 'dns'],
    ['ECONNRESET', 'unknown', 'error'],
  ])(
    'maps %s to %s with the fixed reason %s, and never carries the address or the error text',
    async (code, result, reason) => {
      const observation = await probeVpn({...baseOptions, host: VPN_ADDRESS, connect: refuseWith(code)})

      expect(observation).toMatchObject({kind: 'reachability', source: 'tcp', result, detail: {reason}})
      expect(JSON.stringify(observation)).not.toContain(VPN_ADDRESS)
      expect(JSON.stringify(observation)).not.toContain(code)
      expect(observationSchema.safeParse(observation).success).toBe(true)
    },
  )

  it('reports a connect that hangs as a timeout failure within the timeout', async () => {
    const observation = await probeVpn({
      ...baseOptions,
      host: VPN_ADDRESS,
      timeoutMs: 20,
      connect: () => new Promise<void>(() => undefined),
    })

    expect(observation).toMatchObject({result: 'fail', detail: {reason: 'timeout'}})
  })

  it('retries once after a timeout, like the HTTP probes retry a network error', async () => {
    let calls = 0
    const observation = await probeVpn({
      ...baseOptions,
      host: VPN_ADDRESS,
      connect: async () => {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('x'), {code: 'ETIMEDOUT'})
      },
    })

    expect(calls).toBe(2)
    expect(observation.result).toBe('pass')
  })

  it('does not retry a refusal', async () => {
    let calls = 0
    await probeVpn({
      ...baseOptions,
      host: VPN_ADDRESS,
      connect: async () => {
        calls += 1
        throw Object.assign(new Error('x'), {code: 'ECONNREFUSED'})
      },
    })

    expect(calls).toBe(1)
  })
})

describe('vpnProbeHost', () => {
  it('reads VPN_PROBE_HOST, and with the fallback also VPN_HOST on an operator workstation', () => {
    expect(vpnProbeHost({VPN_PROBE_HOST: ' 203.0.113.7\n'}, {fallbackToVpnHost: false})).toBe('203.0.113.7')
    expect(vpnProbeHost({VPN_PROBE_HOST: '203.0.113.7', VPN_HOST: '203.0.113.9'}, {fallbackToVpnHost: true})).toBe(
      '203.0.113.7',
    )
    expect(vpnProbeHost({VPN_HOST: '203.0.113.9'}, {fallbackToVpnHost: true})).toBe('203.0.113.9')
  })

  it('never reads VPN_HOST without the fallback: the snapshot takes its address from VPN_PROBE_HOST only', () => {
    expect(vpnProbeHost({VPN_HOST: '203.0.113.9'}, {fallbackToVpnHost: false})).toBeUndefined()
  })

  it('treats blank values as unset', () => {
    expect(vpnProbeHost({VPN_PROBE_HOST: '  ', VPN_HOST: ''}, {fallbackToVpnHost: true})).toBeUndefined()
    expect(vpnProbeHost({}, {fallbackToVpnHost: true})).toBeUndefined()
  })
})
