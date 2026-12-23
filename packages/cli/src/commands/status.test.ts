import type {StatusEnvelope} from '../status/observation'
import type {ProbeOptions} from '../status/public-probes'
import type {SpawnFn} from './gateway/status'
import {afterEach, describe, expect, it, spyOn} from 'bun:test'
import {goke} from 'goke'
import {createCapturedCtx} from '../lib/mcp-ctx-fixture'
import {observe} from '../status/collect'
import {DECLARED_OBSERVATIONS} from '../status/declared'
import {readDeployStates} from '../status/deploy-state'
import {readMonitorState} from '../status/monitor-state'
import {STATUS_SCHEMA_VERSION, statusEnvelopeSchema} from '../status/observation'
import {probeVpn} from '../status/public-probes'
import * as tcpProbe from '../status/tcp-probe'
import {
  deployObservation,
  EXPECTED_OBSERVATION_IDS,
  FIXED_NOW,
  goRouteObservation,
  healthyGateway,
  healthyUmami,
  makeStatusDependencies,
  okWorkspace,
  probeObservation,
  routeObservation,
  vpnProbeObservation,
  withStatusEnv,
} from './__fixtures__/status-dependencies'
import {DEGRADED_BODY, LIMIT_BYTES, workspaceStdout} from './gateway/__fixtures__/workspace-probe'
import {getGatewayStatusSummary} from './gateway/status'
import {registerStatus, unifiedStatusAction} from './status'

// NOTE: dashboard is included in the unified status table alongside the other apps.

const APPS = ['keeweb', 'cliproxy', 'gateway', 'umami', 'dashboard', 'vpn', 'broker', 'traces', 'vault'] as const

function proc(stdout: string, exitCode = 0): ReturnType<SpawnFn> {
  const encoder = new TextEncoder()
  return {
    stdout: new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode(stdout))
        c.close()
      },
    }),
    stderr: new ReadableStream({
      start(c) {
        c.close()
      },
    }),
    exited: Promise.resolve(exitCode),
  }
}

/** A child that never exits on its own; like Bun's `signal` option, aborting kills it and lets `exited` settle. */
function hangingProc(signal: AbortSignal | undefined, onKill: () => void): ReturnType<SpawnFn> {
  const exited = new Promise<number>(resolve => {
    signal?.addEventListener('abort', () => {
      onKill()
      resolve(143)
    })
  })

  return {stdout: new ReadableStream({}), stderr: new ReadableStream({}), exited}
}

async function runJson(overrides?: Parameters<typeof makeStatusDependencies>[0]) {
  const {ctx, captured} = createCapturedCtx()
  await withStatusEnv(() => unifiedStatusAction({json: true}, ctx, makeStatusDependencies(overrides)))
  expect(captured.stdout).toHaveLength(1)
  const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))
  return {envelope, captured}
}

function appOf(envelope: StatusEnvelope, app: (typeof APPS)[number]) {
  const entry = envelope.apps.find(candidate => candidate.app === app)
  if (entry === undefined) throw new Error(`missing app ${app}`)
  return entry
}

function observation(envelope: StatusEnvelope, app: (typeof APPS)[number], id: string) {
  const found = appOf(envelope, app).observations.find(candidate => candidate.id === id)
  if (found === undefined) throw new Error(`missing observation ${app}/${id}`)
  return found
}

async function runTable(overrides?: Parameters<typeof makeStatusDependencies>[0]) {
  const {ctx, captured} = createCapturedCtx()
  await withStatusEnv(() => unifiedStatusAction({}, ctx, makeStatusDependencies(overrides)))
  return captured
}

async function runWithGateway(workspaceOutput: () => ReturnType<SpawnFn>, composeOutput: () => ReturnType<SpawnFn>) {
  const spawn: SpawnFn = cmd =>
    cmd.at(-1)?.includes('ps --format json') === true ? composeOutput() : workspaceOutput()
  const {envelope} = await runJson({getGatewayStatusSummary: host => getGatewayStatusSummary(host, spawn)})
  return appOf(envelope, 'gateway')
}

function result(gateway: ReturnType<typeof appOf>, id: string) {
  return gateway.observations.find(entry => entry.id === id)
}

describe('top-level status --json (typed contract)', () => {
  it('emits the versioned envelope with all 9 apps and their declared observation ids', async () => {
    const {envelope, captured} = await runJson()

    expect(envelope.schemaVersion).toBe(STATUS_SCHEMA_VERSION)
    expect(envelope.generatedAt).toBe(FIXED_NOW.toISOString())
    expect(envelope.apps.map(entry => entry.app)).toEqual([...APPS])
    for (const app of APPS) {
      expect(appOf(envelope, app).observations.map(entry => entry.id)).toEqual(EXPECTED_OBSERVATION_IDS[app])
    }
    expect(captured.stderr).toEqual([])
    expect(captured.exit).toBeNull()
  })

  it('reports every healthy observation as pass and stamps the measured ones with a time', async () => {
    const {envelope} = await runJson()

    for (const app of APPS) {
      for (const entry of appOf(envelope, app).observations) {
        if (entry.result === 'not_measured') continue
        expect(entry.result).toBe('pass')
        expect(entry.observedAt).toBe(FIXED_NOW.toISOString())
      }
    }
  })

  it('moves workspace, versions, usage and last deploy into facts', async () => {
    const {envelope} = await runJson()

    expect(appOf(envelope, 'gateway').facts.workspace).toEqual({...okWorkspace})
    expect(appOf(envelope, 'gateway').facts.services).toEqual([{service: 'app', state: 'running', health: 'healthy'}])
    expect(appOf(envelope, 'cliproxy').facts).toEqual({
      runningVersion: 'v1.2.3',
      latestVersion: 'v1.2.4',
      usage: {recent: 12, errors: 0},
      managementAccess: 'ok',
    })
    expect(appOf(envelope, 'keeweb').facts).toEqual({lastDeploy: '2026-04-12T10:00:00Z', contentHash: 'match'})
    expect(appOf(envelope, 'vpn').facts).toEqual({peerCount: 1, serverPublicKey: 'TESTKEY=='})
    // Traces: what SSH sees is facts only, so none of it reaches the public history.
    expect(appOf(envelope, 'traces').facts).toEqual({
      services: [{service: 'app', state: 'running', health: 'healthy'}],
      health: {ok: true, stale: false, at: '2026-11-01T11:58:00.000Z', failing: []},
    })
    expect(appOf(envelope, 'broker').facts).toEqual({})
  })

  it('has no top-level per-app keys and no flat summary strings', async () => {
    const {captured} = await runJson()
    const parsed = JSON.parse(captured.stdout[0] ?? '') as Record<string, unknown>

    expect(Object.keys(parsed).sort()).toEqual(['apps', 'generatedAt', 'schemaVersion'])
    expect(captured.stdout[0]).not.toContain('"http":')
    expect(captured.stdout[0]).not.toContain('errorSummary')
  })

  it('reports deploy-state from the github-api reader for every app and provider-route from the monitor', async () => {
    const {envelope} = await runJson()

    for (const app of APPS) {
      expect(observation(envelope, app, 'deploy-state')).toEqual({
        id: 'deploy-state',
        kind: 'deploy-state',
        source: 'github-api',
        result: 'pass',
        observedAt: FIXED_NOW.toISOString(),
      })
    }
    expect(observation(envelope, 'cliproxy', 'provider-route')).toMatchObject({
      kind: 'end-to-end',
      source: 'monitor',
      result: 'pass',
    })
  })

  it('hands the GITHUB_TOKEN to both readers, preferring it over GH_TOKEN', async () => {
    const seen: (string | undefined)[] = []
    const readers = {
      readDeployStates: async (options: {token: string | undefined}) => {
        seen.push(options.token)
        return {}
      },
      readMonitorState: async (options: {token: string | undefined}) => {
        seen.push(options.token)
        return [routeObservation(), goRouteObservation()]
      },
    }
    const {ctx} = createCapturedCtx()
    await withStatusEnv(async () => {
      process.env.GITHUB_TOKEN = 'primary-token'
      process.env.GH_TOKEN = 'fallback-token'
      await unifiedStatusAction({json: true}, ctx, makeStatusDependencies(readers))
    })

    expect(seen).toEqual(['primary-token', 'primary-token'])
  })

  it('falls back to GH_TOKEN, and treats a blank GITHUB_TOKEN as unset', async () => {
    const seen: (string | undefined)[] = []
    const readers = {
      readDeployStates: async (options: {token: string | undefined}) => {
        seen.push(options.token)
        return {}
      },
    }
    const {ctx} = createCapturedCtx()
    await withStatusEnv(async () => {
      process.env.GITHUB_TOKEN = '  '
      process.env.GH_TOKEN = 'fallback-token'
      await unifiedStatusAction({json: true}, ctx, makeStatusDependencies(readers))
    })

    expect(seen).toEqual(['fallback-token'])
  })

  it('keeps deploy-state and provider-route not measured (missing-config) without a token, with no request', async () => {
    const requested: string[] = []
    const {envelope} = await runJson({
      readDeployStates,
      readMonitorState,
      fetch: async input => {
        requested.push(input)
        return new Response('{}')
      },
    })

    for (const app of APPS) {
      expect(observation(envelope, app, 'deploy-state')).toEqual({
        id: 'deploy-state',
        kind: 'deploy-state',
        source: 'config',
        result: 'not_measured',
        observedAt: null,
        detail: {reason: 'missing-config'},
      })
    }
    expect(observation(envelope, 'cliproxy', 'provider-route')).toMatchObject({
      source: 'config',
      result: 'not_measured',
      detail: {reason: 'missing-config'},
    })
    expect(requested).toEqual([])
  })

  it('reads the real deploy state and monitor probe through an injected fetch when a token is set', async () => {
    const requested: string[] = []
    const fetchFn = async (input: string): Promise<Response> => {
      requested.push(input)
      const url = new URL(input)
      if (url.pathname.endsWith('/deployments')) return Response.json([{id: 7, ref: 'main'}])
      if (url.pathname.endsWith('/statuses'))
        return Response.json([{state: 'waiting', created_at: '2026-11-01T11:00:00Z'}])
      return new Response('nope', {status: 404})
    }
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(async () => {
      process.env.GITHUB_TOKEN = 'a-token'
      await unifiedStatusAction(
        {json: true},
        ctx,
        makeStatusDependencies({readDeployStates, readMonitorState, fetch: fetchFn}),
      )
    })
    const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))

    expect(observation(envelope, 'dashboard', 'deploy-state')).toMatchObject({
      source: 'github-api',
      result: 'unknown',
      detail: {reason: 'at_gate', since: '2026-11-01T11:00:00Z'},
    })
    expect(observation(envelope, 'cliproxy', 'provider-route')).toMatchObject({
      source: 'monitor',
      result: 'unknown',
      detail: {reason: 'api-error'},
    })
    expect(requested.length).toBeGreaterThan(0)
    expect(captured.stdout[0]).not.toContain('a-token')
  })

  it('makes only the GitHub observations unknown when a reader throws, leaving probes and collectors alone', async () => {
    const {envelope, captured} = await runJson({
      readDeployStates: async () => {
        throw new Error('deployments exploded')
      },
    })

    for (const app of APPS) {
      expect(observation(envelope, app, 'deploy-state')).toMatchObject({
        source: 'github-api',
        result: 'unknown',
        detail: {reason: 'check-failed'},
      })
    }
    expect(observation(envelope, 'cliproxy', 'provider-route').result).toBe('pass')
    expect(observation(envelope, 'gateway', 'public-reachability').result).toBe('pass')
    expect(observation(envelope, 'gateway', 'compose-services').result).toBe('pass')
    expect(captured.stderr).toEqual([])

    const monitorFailed = (
      await runJson({
        readMonitorState: async () => {
          throw new Error('monitor exploded')
        },
      })
    ).envelope
    expect(observation(monitorFailed, 'cliproxy', 'provider-route')).toMatchObject({
      source: 'monitor',
      result: 'unknown',
      detail: {reason: 'check-failed'},
    })
    expect(observation(monitorFailed, 'cliproxy', 'deploy-state').result).toBe('pass')
  })

  it('reports provider-route-go as its own monitor observation and keeps the Claude route separate', async () => {
    const {envelope} = await runJson({
      readMonitorState: async () => [
        routeObservation('pass', {reason: 'ok'}),
        goRouteObservation('fail', {reason: 'quota-or-billing'}),
      ],
    })

    expect(observation(envelope, 'cliproxy', 'provider-route')).toMatchObject({result: 'pass', detail: {reason: 'ok'}})
    expect(observation(envelope, 'cliproxy', 'provider-route-go')).toMatchObject({
      kind: 'end-to-end',
      source: 'monitor',
      result: 'fail',
      detail: {reason: 'quota-or-billing'},
    })
  })

  it('makes both route observations unknown when the monitor reader throws', async () => {
    const {envelope} = await runJson({
      readMonitorState: async () => {
        throw new Error('monitor exploded')
      },
    })

    for (const id of ['provider-route', 'provider-route-go']) {
      expect(observation(envelope, 'cliproxy', id)).toMatchObject({result: 'unknown', detail: {reason: 'check-failed'}})
    }
  })

  it('reports a missing reader result as unknown for just that app', async () => {
    const {envelope} = await runJson({readDeployStates: async () => ({keeweb: deployObservation('fail')})})

    expect(observation(envelope, 'keeweb', 'deploy-state').result).toBe('fail')
    expect(observation(envelope, 'gateway', 'deploy-state')).toMatchObject({
      result: 'unknown',
      detail: {reason: 'missing-result'},
    })
  })

  it('keeps the vpn egress route not measured, and reports its reachability from the TCP probe', async () => {
    const {envelope} = await runJson()

    expect(observation(envelope, 'vpn', 'egress-route')).toMatchObject({
      result: 'not_measured',
      source: 'config',
      observedAt: null,
    })
    expect(observation(envelope, 'vpn', 'public-reachability')).toMatchObject({
      kind: 'reachability',
      source: 'tcp',
      result: 'pass',
      observedAt: FIXED_NOW.toISOString(),
      detail: {durationMs: 12},
    })
  })

  it('reports vpn reachability as unknown / missing-result when no vpn probe is supplied, like any other app', async () => {
    const {publicProbes} = makeStatusDependencies()
    const {vpn: _vpn, ...withoutVpn} = publicProbes
    const {envelope} = await runJson({publicProbes: withoutVpn})

    expect(observation(envelope, 'vpn', 'public-reachability')).toMatchObject({
      result: 'unknown',
      detail: {reason: 'missing-result'},
    })
  })

  it('keeps public reachability for all six apps that have a probe, with the probe detail', async () => {
    const {envelope} = await runJson()

    for (const app of ['keeweb', 'cliproxy', 'gateway', 'umami', 'dashboard', 'broker'] as const) {
      expect(observation(envelope, app, 'public-reachability')).toMatchObject({
        kind: 'reachability',
        source: 'http',
        result: 'pass',
        detail: {statusCode: 200, durationMs: 42},
      })
    }
  })

  it('passes a failed or unknown probe through for that app only', async () => {
    const {envelope} = await runJson({
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        umami: async () => probeObservation('fail'),
        broker: async () => probeObservation('unknown'),
      },
    })

    expect(observation(envelope, 'umami', 'public-reachability').result).toBe('fail')
    expect(observation(envelope, 'broker', 'public-reachability').result).toBe('unknown')
    expect(observation(envelope, 'keeweb', 'public-reachability').result).toBe('pass')
    expect(observation(envelope, 'umami', 'compose-services').result).toBe('pass')
  })

  it('makes only the gateway collector observations unknown when it rejects, without writing to stderr', async () => {
    const baseline = (await runJson()).envelope
    const {envelope, captured} = await runJson({
      getGatewayStatusSummary: async () => {
        throw new Error('Gateway exploded')
      },
    })

    for (const id of ['compose-services', 'workspace-memory']) {
      expect(observation(envelope, 'gateway', id)).toMatchObject({
        result: 'unknown',
        source: 'ssh',
        observedAt: FIXED_NOW.toISOString(),
        detail: {reason: 'check-failed'},
      })
    }
    expect(observation(envelope, 'gateway', 'public-reachability').result).toBe('pass')
    expect(observation(envelope, 'gateway', 'deploy-state').result).toBe('pass')
    expect(appOf(envelope, 'gateway').facts).toEqual({})
    for (const app of APPS.filter(name => name !== 'gateway')) {
      expect(appOf(envelope, app)).toEqual(appOf(baseline, app))
    }
    expect(captured.stderr).toEqual([])
    expect(captured.stdout).toHaveLength(1)
    expect(captured.exit).toBeNull()
  })

  it('makes the keeweb collector failure leave its probe and the other apps untouched', async () => {
    const {envelope, captured} = await runJson({
      getKeewebStatusSummary: async () => {
        throw new Error('Keeweb exploded')
      },
    })

    expect(appOf(envelope, 'keeweb').facts).toEqual({})
    expect(observation(envelope, 'keeweb', 'public-reachability').result).toBe('pass')
    expect(appOf(envelope, 'cliproxy').facts).toMatchObject({runningVersion: 'v1.2.3'})
    expect(captured.stderr).toEqual([])
  })

  it('makes the public reachability unknown when its probe rejects, and keeps the collector observations', async () => {
    const {envelope, captured} = await runJson({
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        dashboard: async () => {
          throw new Error('probe exploded')
        },
      },
    })

    expect(observation(envelope, 'dashboard', 'public-reachability')).toMatchObject({
      result: 'unknown',
      source: 'http',
      detail: {reason: 'check-failed'},
    })
    expect(observation(envelope, 'dashboard', 'compose-services').result).toBe('pass')
    expect(captured.stderr).toEqual([])
  })

  it('reports the ssh observations as not measured from config when GATEWAY_HOST is unset, and still probes', async () => {
    const {ctx, captured} = createCapturedCtx()
    let gatewayCollected = false
    await withStatusEnv(async () => {
      delete process.env.GATEWAY_HOST
      await unifiedStatusAction(
        {json: true},
        ctx,
        makeStatusDependencies({
          getGatewayStatusSummary: async () => {
            gatewayCollected = true
            return healthyGateway
          },
        }),
      )
    })
    const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))

    expect(gatewayCollected).toBe(false)
    for (const id of ['compose-services', 'workspace-memory']) {
      expect(observation(envelope, 'gateway', id)).toEqual(
        expect.objectContaining({
          source: 'config',
          result: 'not_measured',
          observedAt: null,
          detail: {reason: 'missing-config'},
        }),
      )
    }
    expect(observation(envelope, 'gateway', 'public-reachability').result).toBe('pass')
    expect(appOf(envelope, 'gateway').facts).toEqual({})
    expect(captured.stderr).toEqual([])
  })

  it('treats every unset host variable as missing config for just that app', async () => {
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(async () => {
      delete process.env.UMAMI_DOMAIN
      delete process.env.DASHBOARD_DOMAIN
      delete process.env.VPN_HOST
      await unifiedStatusAction({json: true}, ctx, makeStatusDependencies())
    })
    const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))

    expect(observation(envelope, 'umami', 'compose-services').result).toBe('not_measured')
    expect(observation(envelope, 'dashboard', 'compose-services').result).toBe('not_measured')
    expect(observation(envelope, 'vpn', 'wireguard-interface').result).toBe('not_measured')
    expect(observation(envelope, 'gateway', 'compose-services').result).toBe('pass')
  })

  it('probes cliproxy at the configured CLIPROXY_URL without a trailing slash', async () => {
    const seen: (string | undefined)[] = []
    const {ctx} = createCapturedCtx()
    await withStatusEnv(async () => {
      process.env.CLIPROXY_URL = 'https://proxy.example.com/'
      await unifiedStatusAction(
        {json: true},
        ctx,
        makeStatusDependencies({
          publicProbes: {
            cliproxy: async options => {
              seen.push(options?.baseUrl)
              return probeObservation()
            },
          },
        }),
      )
    })

    expect(seen).toEqual(['https://proxy.example.com'])
  })

  it('drops observations a collector returns but the app did not declare, and fills ones it forgot', async () => {
    const {envelope} = await runJson({
      getUmamiStatusSummary: async () => ({
        observations: [
          {
            id: 'surprise',
            kind: 'resource',
            source: 'ssh',
            result: 'fail',
            observedAt: FIXED_NOW.toISOString(),
          },
        ],
        facts: {},
      }),
    })

    expect(appOf(envelope, 'umami').observations.map(entry => entry.id)).toEqual(EXPECTED_OBSERVATION_IDS.umami)
    expect(observation(envelope, 'umami', 'compose-services')).toMatchObject({
      result: 'unknown',
      detail: {reason: 'missing-result'},
    })
  })

  it('marks only a hung collector unknown with reason timeout, and still prints within the deadline', async () => {
    const baseline = (await runJson()).envelope
    const started = performance.now()
    const {envelope, captured} = await runJson({
      collectorDeadlineMs: 25,
      getUmamiStatusSummary: () => new Promise(() => undefined),
    })

    expect(performance.now() - started).toBeLessThan(1000)
    expect(observation(envelope, 'umami', 'compose-services')).toMatchObject({
      result: 'unknown',
      source: 'ssh',
      observedAt: FIXED_NOW.toISOString(),
      detail: {reason: 'timeout'},
    })
    expect(observation(envelope, 'umami', 'public-reachability').result).toBe('pass')
    expect(observation(envelope, 'umami', 'deploy-state').result).toBe('pass')
    expect(appOf(envelope, 'umami').facts).toEqual({})
    for (const app of APPS.filter(name => name !== 'umami')) {
      expect(appOf(envelope, app)).toEqual(appOf(baseline, app))
    }
    expect(captured.stderr).toEqual([])
    expect(captured.exit).toBeNull()
  })

  it('times out every hung collector independently', async () => {
    const hang = () => new Promise<never>(() => undefined)
    const {envelope} = await runJson({
      collectorDeadlineMs: 25,
      getGatewayStatusSummary: hang,
      getVpnStatusSummary: hang,
    })

    expect(observation(envelope, 'gateway', 'workspace-memory').detail).toEqual({reason: 'timeout'})
    expect(observation(envelope, 'vpn', 'wireguard-interface').detail).toEqual({reason: 'timeout'})
    expect(observation(envelope, 'dashboard', 'compose-services').result).toBe('pass')
  })

  it('aborts the signal of a timed-out collector, killing its ssh child, and keeps the other apps intact', async () => {
    const baseline = (await runJson()).envelope
    const killed: string[] = []
    const signals: (AbortSignal | undefined)[] = []
    const hangingSpawn: SpawnFn = (_cmd, opts) => {
      signals.push(opts.signal)
      return hangingProc(opts.signal, () => killed.push('ssh'))
    }

    const started = performance.now()
    const {envelope, captured} = await runJson({
      collectorDeadlineMs: 25,
      getGatewayStatusSummary: (host, signal) => getGatewayStatusSummary(host, hangingSpawn, signal),
    })

    expect(performance.now() - started).toBeLessThan(1000)
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(true)
    expect(killed).toEqual(['ssh'])
    expect(observation(envelope, 'gateway', 'compose-services').detail).toEqual({reason: 'timeout'})
    expect(observation(envelope, 'gateway', 'workspace-memory').detail).toEqual({reason: 'timeout'})
    for (const app of APPS.filter(name => name !== 'gateway')) {
      expect(appOf(envelope, app)).toEqual(appOf(baseline, app))
    }
    expect(captured.stderr).toEqual([])
  })

  it('aborts the workspace probe spawn too when compose finishes but the probe hangs', async () => {
    const killed: string[] = []
    const spawn: SpawnFn = (cmd, opts) =>
      cmd.at(-1)?.includes('ps --format json') === true
        ? proc(JSON.stringify([{Name: 'gateway', State: 'running', Health: 'healthy'}]))
        : hangingProc(opts.signal, () => killed.push('probe'))

    const {envelope} = await runJson({
      collectorDeadlineMs: 25,
      getGatewayStatusSummary: (host, signal) => getGatewayStatusSummary(host, spawn, signal),
    })

    expect(killed).toEqual(['probe'])
    expect(observation(envelope, 'gateway', 'compose-services').detail).toEqual({reason: 'timeout'})
  })

  it('never aborts the signal of a collector that finishes before its deadline', async () => {
    const signals: (AbortSignal | undefined)[] = []
    await runJson({
      getUmamiStatusSummary: async (_host, signal) => {
        signals.push(signal)
        return healthyUmami
      },
    })

    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)
  })

  it('does not apply the collector deadline to the public probe', async () => {
    const {envelope} = await runJson({
      collectorDeadlineMs: 10,
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        umami: async () => {
          await Bun.sleep(60)
          return probeObservation()
        },
      },
    })

    expect(observation(envelope, 'umami', 'public-reachability').result).toBe('pass')
  })

  it('ignores a collector that rejects after its deadline', async () => {
    const {envelope} = await runJson({
      collectorDeadlineMs: 10,
      getUmamiStatusSummary: async () => {
        await Bun.sleep(40)
        throw new Error('late failure')
      },
    })
    await Bun.sleep(80)

    expect(observation(envelope, 'umami', 'compose-services').detail).toEqual({reason: 'timeout'})
  })

  it('probes the broker at BROKER_DOMAIN, adding https when it has no scheme', async () => {
    for (const [domain, expected] of [
      ['broker.example.com', 'https://broker.example.com'],
      ['https://broker.example.com', 'https://broker.example.com'],
    ] as const) {
      const seen: (string | undefined)[] = []
      const {ctx} = createCapturedCtx()
      await withStatusEnv(async () => {
        process.env.BROKER_DOMAIN = domain
        await unifiedStatusAction(
          {json: true},
          ctx,
          makeStatusDependencies({
            publicProbes: {
              broker: async options => {
                seen.push(options?.baseUrl)
                return probeObservation()
              },
            },
          }),
        )
      })

      expect(seen).toEqual([expected])
    }
  })

  it('probes the broker at the default origin when BROKER_DOMAIN is unset or empty, ignoring BROKER_HOST', async () => {
    for (const domain of [undefined, '']) {
      const seen: (string | undefined)[] = []
      const {ctx} = createCapturedCtx()
      await withStatusEnv(async () => {
        process.env.BROKER_HOST = '203.0.113.7'
        if (domain !== undefined) process.env.BROKER_DOMAIN = domain
        await unifiedStatusAction(
          {json: true},
          ctx,
          makeStatusDependencies({
            publicProbes: {
              broker: async options => {
                seen.push(options?.baseUrl)
                return probeObservation()
              },
            },
          }),
        )
      })

      expect(seen).toEqual([undefined])
    }
  })

  it('exits 0 even when every observation fails', async () => {
    const failing = async () => {
      throw new Error('down')
    }
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(() =>
      unifiedStatusAction(
        {json: true},
        ctx,
        makeStatusDependencies({
          getKeewebStatusSummary: failing,
          getCliproxyStatusSummary: failing,
          getGatewayStatusSummary: failing,
          getUmamiStatusSummary: failing,
          getDashboardStatusSummary: failing,
          getVpnStatusSummary: failing,
          publicProbes: {keeweb: async () => probeObservation('fail')},
        }),
      ),
    )

    expect(captured.exit).toBeNull()
    expect(captured.stderr).toEqual([])
    expect(statusEnvelopeSchema.safeParse(JSON.parse(captured.stdout[0] ?? '')).success).toBe(true)
  })
})

describe('top-level status for the vault', () => {
  it('declares the seal probe and the deploy state, and runs no collector: the store needs no token or SSH to read', async () => {
    const {envelope} = await runJson()
    expect(appOf(envelope, 'vault').observations.map(entry => entry.id)).toEqual(
      DECLARED_OBSERVATIONS.vault.map(entry => entry.id),
    )
    expect(appOf(envelope, 'vault').facts).toEqual({})
  })

  it('reports a sealed store as a failing reachability observation with its reason', async () => {
    const {envelope} = await runJson({
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        vault: async () => [
          observe({id: 'public-reachability', kind: 'reachability', source: 'http'}, 'fail', {
            now: FIXED_NOW,
            detail: {statusCode: 200, reason: 'sealed'},
          }),
        ],
      },
    })
    expect(appOf(envelope, 'vault').observations[0]).toMatchObject({
      id: 'public-reachability',
      result: 'fail',
      detail: {reason: 'sealed'},
    })
  })

  it('takes a probe that returns a list, and leaves a declared observation the list omits unknown', async () => {
    const reachability = observe({id: 'public-reachability', kind: 'reachability', source: 'http'}, 'pass', {
      now: FIXED_NOW,
    })
    const {envelope} = await runJson({
      publicProbes: {...makeStatusDependencies().publicProbes, vault: async () => [reachability]},
    })
    expect(appOf(envelope, 'vault').observations[0]).toEqual(reachability)
    expect(appOf(envelope, 'vault').observations.at(-1)).toMatchObject({id: 'deploy-state', result: 'pass'})
  })

  describe('in the table, a sealed store reads differently from an unreachable one', () => {
    const failing = (detail: {statusCode: number; reason?: string}) => ({
      ...makeStatusDependencies().publicProbes,
      vault: async () => [
        observe({id: 'public-reachability', kind: 'reachability', source: 'http'}, 'fail', {now: FIXED_NOW, detail}),
      ],
    })
    const vaultRow = (captured: Awaited<ReturnType<typeof runTable>>) =>
      captured.stdout.find(line => line.startsWith('| vault |'))

    it('names the reason on a sealed or uninitialised store and nothing on a 502', async () => {
      const sealed = vaultRow(await runTable({publicProbes: failing({statusCode: 200, reason: 'sealed'})}))
      const uninitialized = vaultRow(
        await runTable({publicProbes: failing({statusCode: 200, reason: 'uninitialized'})}),
      )
      const badGateway = vaultRow(await runTable({publicProbes: failing({statusCode: 502})}))

      expect(sealed).toBe('| vault | ❌ fail (sealed) | — | ✅ pass | — | — |')
      expect(uninitialized).toBe('| vault | ❌ fail (uninitialized) | — | ✅ pass | — | — |')
      expect(badGateway).toBe('| vault | ❌ fail | — | ✅ pass | — | — |')
    })

    it('adds no note to another app, or to a pass', async () => {
      const row = vaultRow(await runTable())
      expect(row).toBe('| vault | ✅ pass | — | ✅ pass | — | — |')
      const other = await runTable({
        publicProbes: {
          ...makeStatusDependencies().publicProbes,
          broker: async () =>
            observe({id: 'public-reachability', kind: 'reachability', source: 'http'}, 'fail', {
              now: FIXED_NOW,
              detail: {statusCode: 200, reason: 'sealed'},
            }),
        },
      })
      expect(other.stdout.find(line => line.startsWith('| broker |'))).toBe(
        '| broker | ❌ fail | — | ✅ pass | — | — |',
      )
    })

    it('leaves --json as it was: the reason is already in the observation', async () => {
      const {envelope} = await runJson({publicProbes: failing({statusCode: 200, reason: 'sealed'})})
      expect(appOf(envelope, 'vault').observations[0]).toMatchObject({
        result: 'fail',
        detail: {statusCode: 200, reason: 'sealed'},
      })
      expect(JSON.stringify(envelope)).not.toContain('(sealed)')
    })
  })

  it('shows the store in the table with its reachability and deploy cells', async () => {
    const captured = await runTable()
    expect(captured.stdout.find(line => line.startsWith('| vault |'))).toBe('| vault | ✅ pass | — | ✅ pass | — | — |')
  })
})

describe('top-level status for traces', () => {
  it('runs the SSH collector only when TRACES_HOST is set, and passes it the validated-by-the-collector host', async () => {
    const hosts: string[] = []
    await runJson({
      getTracesStatusSummary: async host => {
        hosts.push(host)
        return {observations: [], facts: {}}
      },
    })
    expect(hosts).toEqual(['traces.example.com'])
  })

  it('declares only the public probe and the deploy state, so SSH detail cannot reach the public history', async () => {
    const {envelope} = await runJson({
      // A collector that tries to add an observation of its own: it is dropped, because the app did not declare it.
      getTracesStatusSummary: async () => ({
        observations: [
          {
            id: 'compose-services',
            kind: 'container-health',
            source: 'ssh',
            result: 'pass',
            observedAt: '2026-11-01T12:00:00.000Z',
          },
        ],
        facts: {},
      }),
    })
    expect(appOf(envelope, 'traces').observations.map(entry => entry.id)).toEqual([
      'public-reachability',
      'deploy-state',
    ])
  })

  it('still reports the public observations, with no facts, when the host is not set', async () => {
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(async () => {
      delete process.env.TRACES_HOST
      await unifiedStatusAction({json: true}, ctx, makeStatusDependencies())
    })
    const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))
    expect(appOf(envelope, 'traces').facts).toEqual({})
    expect(appOf(envelope, 'traces').observations.map(entry => entry.result)).toEqual(['pass', 'pass'])
  })
})

// TEST-NET-3 (RFC 5737): never a real address.
const PROBE_ADDRESS = '203.0.113.7'
const SSH_ADDRESS = '203.0.113.9'

/** The options the unified status command hands the vpn probe, for a given environment. */
async function vpnProbeOptions(env: Record<string, string | undefined>) {
  const seen: (ProbeOptions | undefined)[] = []
  const {ctx} = createCapturedCtx()
  await withStatusEnv(async () => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await unifiedStatusAction(
      {json: true},
      ctx,
      makeStatusDependencies({
        publicProbes: {
          ...makeStatusDependencies().publicProbes,
          vpn: async options => {
            seen.push(options)
            return vpnProbeObservation()
          },
        },
      }),
    )
  })
  return seen
}

describe('vpn TCP probe wiring (the address is sensitive)', () => {
  it('passes VPN_PROBE_HOST to the probe, ahead of VPN_HOST', async () => {
    expect(await vpnProbeOptions({VPN_PROBE_HOST: PROBE_ADDRESS, VPN_HOST: SSH_ADDRESS})).toEqual([
      {host: PROBE_ADDRESS},
    ])
  })

  it('falls back to VPN_HOST on an operator workstation', async () => {
    expect(await vpnProbeOptions({VPN_PROBE_HOST: undefined, VPN_HOST: SSH_ADDRESS})).toEqual([{host: SSH_ADDRESS}])
  })

  it('passes no host when neither variable is set, so the probe reports not measured', async () => {
    expect(await vpnProbeOptions({VPN_PROBE_HOST: undefined, VPN_HOST: undefined})).toEqual([{}])
  })

  it('reports not_measured / missing-config through the real probe when no address is set, and never connects', async () => {
    let connected = false
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(async () => {
      delete process.env.VPN_HOST
      await unifiedStatusAction(
        {json: true},
        ctx,
        makeStatusDependencies({
          publicProbes: {
            ...makeStatusDependencies().publicProbes,
            vpn: options =>
              probeVpn({
                ...options,
                connect: async () => {
                  connected = true
                },
              }),
          },
        }),
      )
    })
    const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))

    expect(observation(envelope, 'vpn', 'public-reachability')).toEqual({
      id: 'public-reachability',
      kind: 'reachability',
      source: 'config',
      result: 'not_measured',
      observedAt: null,
      detail: {reason: 'missing-config'},
    })
    expect(connected).toBe(false)
  })

  it('never prints a probe failure message in table mode: it could carry the address', async () => {
    const captured = await runTable({
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        vpn: async () => {
          throw new Error(`connect ETIMEDOUT ${PROBE_ADDRESS}:22`)
        },
      },
    })

    expect(captured.stderr).toEqual(['vpn status check failed'])
    expect(captured.stdout.join('\n')).not.toContain(PROBE_ADDRESS)
    expect(captured.stdout).toContain('| vpn | ❓ unknown | ✅ pass | ✅ pass | ⚪ not measured | — |')
  })

  it('never puts the address in the JSON envelope or on stderr, whatever the probe does', async () => {
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(async () => {
      process.env.VPN_PROBE_HOST = PROBE_ADDRESS
      process.env.VPN_HOST = SSH_ADDRESS
      await unifiedStatusAction(
        {json: true},
        ctx,
        makeStatusDependencies({
          publicProbes: {
            ...makeStatusDependencies().publicProbes,
            vpn: options =>
              probeVpn({
                ...options,
                connect: async () => {
                  throw Object.assign(new Error(`connect ECONNREFUSED ${options?.host}:22`), {code: 'ECONNREFUSED'})
                },
              }),
          },
        }),
      )
    })
    const output = [...captured.stdout, ...captured.stderr].join('\n')
    const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))

    expect(observation(envelope, 'vpn', 'public-reachability')).toMatchObject({
      result: 'fail',
      source: 'tcp',
      detail: {reason: 'refused'},
    })
    expect(output).not.toContain(PROBE_ADDRESS)
    expect(output).not.toContain(SSH_ADDRESS)
  })
})

describe('top-level status table (rendered from observations)', () => {
  it('pins the whole table for a healthy fleet', async () => {
    const captured = await runTable()

    expect(captured.stdout.join('\n')).toBe(
      [
        '| App | Reachability | Container | Deploy | End-to-end | Resource |',
        '| keeweb | ✅ pass | — | ✅ pass | — | — |',
        '| cliproxy | ✅ pass | ✅ pass | ✅ pass | ✅ pass | — |',
        '| gateway | ✅ pass | ✅ pass | ✅ pass | — | ✅ pass |',
        '| umami | ✅ pass | ✅ pass | ✅ pass | — | — |',
        '| dashboard | ✅ pass | ✅ pass | ✅ pass | — | — |',
        '| vpn | ✅ pass | ✅ pass | ✅ pass | ⚪ not measured | — |',
        '| broker | ✅ pass | — | ✅ pass | — | — |',
        '| traces | ✅ pass | — | ✅ pass | — | — |',
        '| vault | ✅ pass | — | ✅ pass | — | — |',
      ].join('\n'),
    )
    expect(captured.exit).toBeNull()
  })

  it.each([
    ['pass', '✅ pass'],
    ['fail', '❌ fail'],
  ] as const)(
    'keeps the gate note on a Deploy cell whose newest settled deployment is a %s, with a newer one waiting',
    async (result, cell) => {
      const behindGate = deployObservation(result, {reason: 'newer_at_gate', since: '2026-11-16T20:00:00Z'})
      const captured = await runTable({
        readDeployStates: async () => ({
          ...Object.fromEntries(APPS.map(app => [app, deployObservation()])),
          vpn: behindGate,
        }),
      })

      expect(captured.stdout).toContain(
        `| vpn | ✅ pass | ✅ pass | ${cell} (newer deployment at approval gate) | ⚪ not measured | — |`,
      )
      // Only the affected cell changes: every other row keeps its bare cell.
      expect(captured.stdout).toContain('| keeweb | ✅ pass | — | ✅ pass | — | — |')
    },
  )

  it('does not add the gate note to a deployment that itself waits, or to a plain result', async () => {
    const captured = await runTable({
      readDeployStates: async () => ({
        ...Object.fromEntries(APPS.map(app => [app, deployObservation()])),
        vpn: deployObservation('unknown', {reason: 'at_gate', since: '2026-11-16T20:00:00Z'}),
      }),
    })

    expect(captured.stdout).toContain('| vpn | ✅ pass | ✅ pass | ❓ unknown | ⚪ not measured | — |')
    expect(captured.stdout.join('\n').match(/newer deployment/g)).toBeNull()
  })

  it('leaves status --json carrying the marker in the observation detail, unchanged', async () => {
    const behindGate = deployObservation('fail', {reason: 'newer_at_gate', since: '2026-11-16T20:00:00Z'})
    const {envelope, captured} = await runJson({
      readDeployStates: async () => ({
        ...Object.fromEntries(APPS.map(app => [app, deployObservation()])),
        vpn: behindGate,
      }),
    })

    expect(observation(envelope, 'vpn', 'deploy-state')).toEqual(behindGate)
    expect(captured.stdout.join('')).not.toContain('approval gate')
  })

  it('shows fail, unknown and not measured cells for a degraded fleet, keeping the other apps', async () => {
    const captured = await runTable({
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        umami: async () => probeObservation('fail'),
        broker: async () => probeObservation('unknown'),
      },
      getDashboardStatusSummary: async () => {
        throw new Error('Dashboard exploded')
      },
    })
    const lines = captured.stdout

    expect(lines).toContain('| umami | ❌ fail | ✅ pass | ✅ pass | — | — |')
    expect(lines).toContain('| broker | ❓ unknown | — | ✅ pass | — | — |')
    expect(lines).toContain('| dashboard | ✅ pass | ❓ unknown | ✅ pass | — | — |')
    expect(lines).toContain('| keeweb | ✅ pass | — | ✅ pass | — | — |')
    expect(captured.stderr).toEqual(['dashboard status check failed: Dashboard exploded'])
  })

  it('reports a timed-out collector on stderr in table mode and keeps the other rows', async () => {
    const captured = await runTable({
      collectorDeadlineMs: 25,
      getVpnStatusSummary: () => new Promise(() => undefined),
    })

    expect(captured.stdout).toContain('| vpn | ✅ pass | ❓ unknown | ✅ pass | ⚪ not measured | — |')
    expect(captured.stdout).toContain('| keeweb | ✅ pass | — | ✅ pass | — | — |')
    expect(captured.stderr).toEqual(['vpn status check timed out after 25ms'])
  })

  it('keeps stderr lines for rejected probes in table mode', async () => {
    const captured = await runTable({
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        dashboard: async () => {
          throw new Error('probe exploded')
        },
      },
    })

    expect(captured.stderr).toEqual(['dashboard status check failed: probe exploded'])
  })

  it('shows real Deploy and End-to-end results: failed deploy, gated deploy, dead route', async () => {
    const captured = await runTable({
      readDeployStates: async () => ({
        ...Object.fromEntries(APPS.map(app => [app, deployObservation()])),
        keeweb: deployObservation('fail'),
        dashboard: deployObservation('unknown', {reason: 'at_gate'}),
      }),
      readMonitorState: async () => [routeObservation('fail', {reason: 'auth-401'}), goRouteObservation()],
    })

    expect(captured.stdout).toContain('| keeweb | ✅ pass | — | ❌ fail | — | — |')
    expect(captured.stdout).toContain('| dashboard | ✅ pass | ✅ pass | ❓ unknown | — | — |')
    expect(captured.stdout).toContain('| cliproxy | ✅ pass | ✅ pass | ✅ pass | ❌ fail | — |')
  })

  it('has the same number of cells in every row and never prints the structured workspace', async () => {
    const captured = await runTable()

    expect(captured.stdout).toHaveLength(10)
    expect(captured.stdout.every(line => line.startsWith('| ') && line.endsWith(' |'))).toBe(true)
    expect(captured.stdout.every(line => line.split(' | ').length === 6)).toBe(true)
    expect(captured.stdout.join('\n')).not.toContain('limitBytes')
  })
})

describe('top-level status with the real gateway collector', () => {
  const composeJson = JSON.stringify([
    {Name: 'gateway', State: 'running', Health: 'healthy'},
    {Name: 'workspace', State: 'running', Health: ''},
    {Name: 'mitmproxy', State: 'running', Health: 'healthy'},
  ])

  const composeJsonGatewayExited = JSON.stringify([
    {Name: 'gateway', State: 'exited', Health: ''},
    {Name: 'workspace', State: 'running', Health: ''},
    {Name: 'mitmproxy', State: 'running', Health: 'healthy'},
  ])

  it('passes container health and the resource check for a healthy gateway', async () => {
    const gateway = await runWithGateway(
      () => proc(workspaceStdout()),
      () => proc(composeJson),
    )

    expect(result(gateway, 'compose-services')?.result).toBe('pass')
    expect(result(gateway, 'workspace-memory')?.result).toBe('pass')
    expect(gateway.facts.workspace).toMatchObject({status: 'ok', limitBytes: LIMIT_BYTES, opencode: 'ready'})
    expect(gateway.facts.services).toEqual([
      {service: 'gateway', state: 'running', health: 'healthy'},
      {service: 'workspace', state: 'running', health: 'n-a'},
      {service: 'mitmproxy', state: 'running', health: 'healthy'},
    ])
  })

  it('reports an unknown resource check and the unknown block when the workspace call fails', async () => {
    const gateway = await runWithGateway(
      () => proc('', 255),
      () => proc(composeJson),
    )

    expect(result(gateway, 'compose-services')?.result).toBe('pass')
    expect(result(gateway, 'workspace-memory')).toMatchObject({result: 'unknown', detail: {reason: 'probe-failed'}})
    expect(gateway.facts.workspace).toEqual({status: 'unknown', reason: 'SSH command failed (exit 255)'})
  })

  it('reports a zero limit in facts and a passing resource check when no limit is set', async () => {
    const gateway = await runWithGateway(
      () => proc(workspaceStdout({memory: 0, readyzSkipped: true})),
      () => proc(composeJson),
    )

    expect(result(gateway, 'workspace-memory')?.result).toBe('pass')
    expect(gateway.facts.workspace).toMatchObject({status: 'ok', limitBytes: 0, opencode: 'skipped'})
  })

  it('fails container health but keeps facts.workspace when a service is down and the workspace runs', async () => {
    const gateway = await runWithGateway(
      () => proc(workspaceStdout()),
      () => proc(composeJsonGatewayExited),
    )

    expect(result(gateway, 'compose-services')).toMatchObject({result: 'fail', detail: {reason: 'degraded'}})
    expect(result(gateway, 'workspace-memory')?.result).toBe('pass')
    expect(gateway.facts.workspace).toMatchObject({status: 'ok', opencode: 'ready'})
  })

  it('fails the resource check on OOM kills', async () => {
    const gateway = await runWithGateway(
      () => proc(workspaceStdout({oomKill: 2})),
      () => proc(composeJson),
    )

    expect(result(gateway, 'workspace-memory')).toMatchObject({result: 'fail', detail: {reason: 'oom-kill'}})
    expect(result(gateway, 'compose-services')?.result).toBe('pass')
  })

  it('fails the resource check when the supervisor reports degraded', async () => {
    const gateway = await runWithGateway(
      () => proc(workspaceStdout({readyz: DEGRADED_BODY})),
      () => proc(composeJson),
    )

    expect(result(gateway, 'workspace-memory')).toMatchObject({
      result: 'fail',
      detail: {reason: 'supervisor-degraded'},
    })
  })

  it('makes both gateway observations unknown and omits facts.workspace when ssh compose fails', async () => {
    const gateway = await runWithGateway(
      () => proc(workspaceStdout()),
      () => proc('', 1),
    )

    expect(result(gateway, 'compose-services')).toMatchObject({result: 'unknown', detail: {reason: 'compose-failed'}})
    expect(result(gateway, 'workspace-memory')).toMatchObject({
      result: 'unknown',
      detail: {reason: 'compose-unavailable'},
    })
    expect('workspace' in gateway.facts).toBe(false)
  })

  it('fails container health when compose lists no services', async () => {
    const gateway = await runWithGateway(
      () => proc(workspaceStdout()),
      () => proc(''),
    )

    expect(result(gateway, 'compose-services')).toMatchObject({result: 'fail', detail: {reason: 'no-services'}})
  })
})

describe('top-level status command (registerStatus wiring)', () => {
  it('wires through goke without throwing', async () => {
    const cli = goke('test')

    registerStatus(cli, makeStatusDependencies())
    cli.parse(['bun', 'test', 'status'], {run: false})

    // Verify the command runs without throwing (goke uses its own ctx for output)
    await expect(cli.runMatchedCommand()).resolves.toBeUndefined()
  })
})

function sshHost(cmd: string[]): string | undefined {
  return cmd.find(arg => /^(?:root|ubuntu)@/.test(arg))?.split('@')[1]
}

describe('top-level status with the real default dependencies (production wiring)', () => {
  const originalFetch = globalThis.fetch
  let spawnSpy: ReturnType<typeof spyOn<typeof Bun, 'spawn'>> | undefined

  afterEach(() => {
    globalThis.fetch = originalFetch
    spawnSpy?.mockRestore()
    spawnSpy = undefined
  })

  const composeNdjson = (...names: string[]) =>
    names.map(name => JSON.stringify({Name: name, State: 'running', Health: 'healthy'})).join('\n')

  function remoteStdout(cmd: string[]): string {
    if (cmd[0] === 'gh') {
      return (cmd[2] ?? '').includes('/statuses')
        ? JSON.stringify([{state: 'success', created_at: '2026-10-30T09:00:00Z'}])
        : JSON.stringify([{id: 1, ref: 'main'}])
    }

    const command = cmd.at(-1) ?? ''
    switch (sshHost(cmd)) {
      case 'cliproxy.fro.bot':
        return 'eceasy/cli-proxy-api:v7.2.139\npostgres:16\n'
      case 'gateway.example.com':
        return command.includes('ps --format json')
          ? JSON.stringify([
              {Name: 'gateway', State: 'running', Health: 'healthy'},
              {Name: 'workspace', State: 'running', Health: ''},
              {Name: 'mitmproxy', State: 'running', Health: 'healthy'},
            ])
          : workspaceStdout()
      case 'umami.example.com':
        return composeNdjson('caddy', 'umami', 'db')
      case 'dashboard.example.com':
        return composeNdjson('caddy', 'dashboard')
      case 'vpn.example.com':
        return 'interface: wg0\n  public key: SERVERKEY==\n  listening port: 51820\n\npeer: PEER1==\n  allowed ips: 10.8.0.2/32\n'
      default:
        return ''
    }
  }

  function fakeFetch(): typeof fetch {
    const responses: Record<string, () => Response> = {
      'https://kw.igg.ms/': () => new Response('<html>KeeWeb</html>', {status: 200}),
      'https://cliproxy.fro.bot/healthz': () => Response.json({status: 'ok'}),
      'https://broker.fro.bot/healthz': () => Response.json({status: 'ok'}),
      'https://metrics.fro.bot/api/heartbeat': () => Response.json({ok: true}),
      'https://dashboard.fro.bot/api/healthz': () => Response.json({status: 'ok'}),
      'https://dashboard.fro.bot/operator/health': () => Response.json({contractVersion: '2.4.0'}),
    }

    return Object.assign(
      async (input: string | URL | Request) => {
        const handler = responses[String(input)]
        return handler === undefined ? new Response('not found', {status: 404}) : handler()
      },
      {preconnect: originalFetch.preconnect},
    )
  }

  it('builds a valid envelope from mocked fetch, ssh, and TCP', async () => {
    globalThis.fetch = fakeFetch()
    spawnSpy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[]) =>
      proc(remoteStdout(cmd))) as unknown as typeof Bun.spawn)
    const connectSpy = spyOn(tcpProbe, 'netConnect').mockResolvedValue(undefined)
    const {ctx, captured} = createCapturedCtx()
    const savedKey = process.env.CLIPROXY_MANAGEMENT_KEY

    try {
      await withStatusEnv(async () => {
        process.env.CLIPROXY_MANAGEMENT_KEY = ''
        await unifiedStatusAction({json: true}, ctx)
      })
    } finally {
      connectSpy.mockRestore()
      if (savedKey === undefined) delete process.env.CLIPROXY_MANAGEMENT_KEY
      else process.env.CLIPROXY_MANAGEMENT_KEY = savedKey
    }

    expect(captured.stderr).toEqual([])
    expect(captured.stdout).toHaveLength(1)
    const envelope = statusEnvelopeSchema.parse(JSON.parse(captured.stdout[0] ?? ''))

    expect(envelope.apps.map(entry => entry.app)).toEqual([...APPS])
    expect(observation(envelope, 'gateway', 'public-reachability')).toMatchObject({
      result: 'pass',
      source: 'http',
      detail: {statusCode: 200, contractVersion: '2.4.0'},
    })
    expect(observation(envelope, 'gateway', 'compose-services')).toMatchObject({result: 'pass', source: 'ssh'})
    expect(observation(envelope, 'gateway', 'workspace-memory').result).toBe('pass')
    expect(observation(envelope, 'broker', 'public-reachability')).toMatchObject({
      result: 'pass',
      source: 'http',
      detail: {statusCode: 200},
    })
    expect(observation(envelope, 'umami', 'public-reachability').result).toBe('pass')
    expect(observation(envelope, 'vpn', 'public-reachability')).toMatchObject({result: 'pass', source: 'tcp'})
    expect(observation(envelope, 'vpn', 'wireguard-interface').result).toBe('pass')
    // No token in the test env, so the real GitHub readers make no request.
    expect(observation(envelope, 'gateway', 'deploy-state')).toMatchObject({
      source: 'config',
      result: 'not_measured',
      detail: {reason: 'missing-config'},
    })
    expect(appOf(envelope, 'gateway').facts.workspace).toMatchObject({status: 'ok', limitBytes: LIMIT_BYTES})
    expect(appOf(envelope, 'cliproxy').facts).toMatchObject({runningVersion: 'v7.2.139', managementAccess: 'unknown'})
    expect(appOf(envelope, 'keeweb').facts.lastDeploy).toBe('2026-10-30T09:00:00Z')
    expect(appOf(envelope, 'vpn').facts).toEqual({peerCount: 1, serverPublicKey: 'SERVERKEY=='})
  })
})
