import type {ActionCtx} from '../lib/action-ctx'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {certFixture, recordingSpawn, statusScriptOutput, STORE_HOSTS} from '../lib/__fixtures__/cert-access'
import {createCapturedCtx} from '../lib/mcp-ctx-fixture'
import {makeStatusDependencies, withStatusEnv} from './__fixtures__/status-dependencies'
import {cliproxyModelsAction} from './cliproxy/models'
import {cliproxyStatusAction, getCliproxyStatusSummary} from './cliproxy/status'
import {dashboardStatusAction} from './dashboard/status'
import {gatewayStatusAction} from './gateway/status'
import {unifiedStatusAction} from './status'
import {tracesStatusAction} from './traces/status'
import {umamiStatusAction} from './umami/status'
import {vpnStatusAction} from './vpn/status'

/**
 * The MCP server runs status-only (`ctx.isMcpToolCall`). `--no-env-file` stops Bun loading `.env`, but the process still
 * inherits whatever its parent passed, so these tests set the credentials a careless parent could pass (an agent socket,
 * a static key for every host, the proxy keys) and prove no tool uses them: no ssh spawn on the static path, no request
 * to the proxy that carries a credential.
 */

const DECOY = {
  SSH_AUTH_SOCK: '/tmp/decoy-agent.sock',
  GATEWAY_SSH_KEY: 'DECOY-GATEWAY-KEY',
  UMAMI_SSH_KEY: 'DECOY-UMAMI-KEY',
  DASHBOARD_SSH_KEY: 'DECOY-DASHBOARD-KEY',
  VPN_SSH_KEY: 'DECOY-VPN-KEY',
  TRACES_SSH_KEY: 'DECOY-TRACES-KEY',
  CLIPROXY_SSH_KEY: 'DECOY-CLIPROXY-KEY',
  CLIPROXY_API_KEY: 'decoy-api-key',
  CLIPROXY_MANAGEMENT_KEY: 'decoy-management-key',
  GATEWAY_HOST: 'gateway.example.test',
  UMAMI_DOMAIN: 'umami.example.test',
  DASHBOARD_DOMAIN: 'dashboard.example.test',
  VPN_HOST: 'vpn.example.test',
  TRACES_HOST: 'traces.example.test',
} as const

const savedEnv = new Map<string, string | undefined>()
const originalFetch = globalThis.fetch
let requests: {url: string; headers: Headers}[]

beforeEach(() => {
  for (const [key, value] of Object.entries(DECOY)) {
    savedEnv.set(key, process.env[key])
    process.env[key] = value
  }
  requests = []
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({url: String(input), headers: new Headers(init?.headers)})
      return new Response('{}', {status: 200})
    },
    {preconnect: originalFetch.preconnect},
  )
})
afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  globalThis.fetch = originalFetch
})

/** A captured ctx the way goke builds one for an MCP tool call. */
function mcpCtx() {
  const captured = createCapturedCtx()
  return {...captured, ctx: {...captured.ctx, isMcpToolCall: true}}
}
const output = (captured: ReturnType<typeof createCapturedCtx>['captured']): string =>
  [...captured.stdout, ...captured.stderr].join('\n')

async function run(action: () => Promise<unknown>): Promise<void> {
  try {
    await action()
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'MockProcessExit') throw error
  }
}

describe('every allowlisted MCP status tool, with the decoy environment and every host flag off', () => {
  const tools: [
    string,
    (
      ctx: ReturnType<typeof mcpCtx>['ctx'],
      spawn: ReturnType<typeof recordingSpawn>['spawn'],
      access: ReturnType<typeof certFixture>['access'],
    ) => Promise<unknown>,
  ][] = [
    ['gateway status', (ctx, spawn, access) => gatewayStatusAction({}, ctx, spawn, undefined, access)],
    ['umami status', (ctx, spawn, access) => umamiStatusAction({}, ctx, spawn, access)],
    ['dashboard status', (ctx, spawn, access) => dashboardStatusAction({}, ctx, spawn, access)],
    ['vpn status', (ctx, spawn, access) => vpnStatusAction({}, ctx, spawn, access)],
    ['traces status', (ctx, spawn, access) => tracesStatusAction({}, ctx, spawn, access)],
    [
      'cliproxy status',
      (ctx, spawn, access) =>
        cliproxyStatusAction({url: 'https://cliproxy.fro.bot'}, ctx, spawn, undefined, undefined, access),
    ],
  ]

  it.each(tools)(
    '%s makes no static-key or agent ssh call and no authenticated request, and reports unknown',
    async (_name, call) => {
      // The fixture's flags are all off here, and its env carries no agent: the tool must not reach for the process's.
      const fixture = certFixture([], {noToken: true})
      try {
        const spawn = recordingSpawn('')
        const {ctx, captured} = mcpCtx()
        await run(() => call(ctx, spawn.spawn, {...fixture.access, env: {...fixture.access.env, ...DECOY}}))

        expect(spawn.calls).toEqual([])
        expect(requests.filter(request => request.headers.has('authorization'))).toEqual([])
        expect(fixture.store.calls).toEqual([])
        expect(fixture.session.calls).toEqual([])
        expect(output(captured).toLowerCase()).toContain('unknown')
        expect(output(captured)).not.toContain('decoy')
      } finally {
        fixture.dispose()
      }
    },
  )

  it('the unified status tool passes the mode to every host collector and the cliproxy collector, and reads the mcp token for its warning', async () => {
    const seen: Record<string, unknown> = {}
    const empty = {observations: [], facts: {}}
    const dependencies = makeStatusDependencies({
      getGatewayStatusSummary: async (_host, _signal, access) => {
        seen.gateway = access?.mode
        return empty
      },
      getUmamiStatusSummary: async (_host, _signal, access) => {
        seen.umami = access?.mode
        return empty
      },
      getDashboardStatusSummary: async (_host, _signal, access) => {
        seen.dashboard = access?.mode
        return empty
      },
      getVpnStatusSummary: async (_host, _signal, access) => {
        seen.vpn = access?.mode
        return empty
      },
      getTracesStatusSummary: async (_host, _signal, access) => {
        seen.traces = access?.mode
        return empty
      },
      getCliproxyStatusSummary: async (_url, key, _signal, access) => {
        seen.cliproxy = [key, access?.mode]
        return empty
      },
      statusTokenWarning: undefined,
    })
    const {ctx} = mcpCtx()
    await withStatusEnv(() => unifiedStatusAction({json: true}, ctx, dependencies))
    expect(seen).toEqual({
      gateway: 'status-only',
      umami: 'status-only',
      dashboard: 'status-only',
      vpn: 'status-only',
      traces: 'status-only',
      cliproxy: ['', 'status-only'],
    })
  })

  it('a direct status call passes no mode at all', async () => {
    const seen: unknown[] = []
    const dependencies = makeStatusDependencies({
      getGatewayStatusSummary: async (_host, _signal, access) => {
        seen.push(access)
        return {observations: [], facts: {}}
      },
      statusTokenWarning: () => undefined,
    })
    const {ctx} = createCapturedCtx()
    await withStatusEnv(() => unifiedStatusAction({json: true}, ctx, dependencies))
    expect(seen).toEqual([undefined])
  })
})

describe('status-only with the host flag off and the host variable unset', () => {
  const unsetEnv = ['GATEWAY_HOST', 'UMAMI_DOMAIN', 'DASHBOARD_DOMAIN', 'VPN_HOST'] as const
  beforeEach(() => {
    for (const key of unsetEnv) delete process.env[key]
  })

  const cases = [
    [
      'gateway',
      (ctx: ActionCtx, spawn: never, access: never) => gatewayStatusAction({}, ctx, spawn, undefined, access),
    ],
    ['umami', (ctx: ActionCtx, spawn: never, access: never) => umamiStatusAction({}, ctx, spawn, access)],
    ['dashboard', (ctx: ActionCtx, spawn: never, access: never) => dashboardStatusAction({}, ctx, spawn, access)],
    ['vpn', (ctx: ActionCtx, spawn: never, access: never) => vpnStatusAction({}, ctx, spawn, access)],
  ] as const

  it.each(cases)(
    '%s: MCP reports the unknown remediation, not "host not set", and spawns nothing',
    async (app, call) => {
      const fixture = certFixture([], {noToken: true})
      try {
        const spawn = recordingSpawn('')
        const {ctx, captured} = mcpCtx()
        await run(() => call(ctx, spawn.spawn as never, fixture.access as never))
        const text = output(captured)
        expect(text).toContain('unknown')
        expect(text).toContain('certificate SSH')
        expect(text).toContain(`infra ${app} status`)
        expect(text).not.toContain('host not set')
        expect(spawn.calls).toEqual([])
        expect(fixture.store.calls).toEqual([])
      } finally {
        fixture.dispose()
      }
    },
  )

  it.each(cases)('%s: a direct call keeps the host-not-set error', async (app, call) => {
    const fixture = certFixture([], {noToken: true})
    try {
      const {ctx, captured} = createCapturedCtx()
      await run(() => call(ctx, recordingSpawn('').spawn as never, fixture.access as never))
      expect(output(captured)).toMatch(new RegExp(`${app} host not set`, 'i'))
    } finally {
      fixture.dispose()
    }
  })
})

describe('cliproxy: the proxy credentials are ignored in status-only mode', () => {
  it('cliproxy status makes no management or provider request and marks both checks unknown', async () => {
    const fixture = certFixture([], {noToken: true})
    try {
      const {ctx, captured} = mcpCtx()
      await run(() =>
        cliproxyStatusAction(
          {key: 'explicit-management-key', apiKey: 'explicit-api-key'},
          ctx,
          recordingSpawn('').spawn,
          undefined,
          undefined,
          fixture.access,
        ),
      )
      expect(requests.filter(request => request.headers.has('authorization'))).toEqual([])
      expect(requests.filter(request => /management|v1\/(?:models|messages|chat)/.test(request.url))).toEqual([])
      const text = output(captured)
      expect(text).toMatch(/Management checks[\s\S]*unknown/i)
      expect(text).toMatch(/Upstream provider auth[\s\S]*unknown/i)
      expect(text).not.toContain('explicit-')
    } finally {
      fixture.dispose()
    }
  })

  it('the unified collector gets the management key as empty and makes no authenticated request', async () => {
    const fixture = certFixture([], {noToken: true})
    try {
      const collection = await getCliproxyStatusSummary(
        'https://cliproxy.fro.bot',
        '',
        recordingSpawn('').spawn,
        undefined,
        {...fixture.access, mode: 'status-only'},
      )
      expect(requests.filter(request => request.headers.has('authorization'))).toEqual([])
      expect(collection.facts.managementAccess).toBe('unknown')
      expect(collection.observations[0]?.result).toBe('unknown')
    } finally {
      fixture.dispose()
    }
  })

  it('cliproxy models ignores the environment key and an explicit one, makes no request, and reports unknown', async () => {
    for (const options of [{}, {key: 'explicit-api-key'}]) {
      const {ctx, captured} = mcpCtx()
      await cliproxyModelsAction(options, ctx)
      expect(requests).toEqual([])
      expect(output(captured)).toContain('unknown')
      expect(output(captured)).not.toContain('explicit-')
    }
  })

  it('cliproxy models in a terminal still uses the environment key (direct mode is unchanged)', async () => {
    const {ctx} = createCapturedCtx()
    await run(() => cliproxyModelsAction({}, ctx))
    expect(requests).toHaveLength(1)
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer decoy-api-key')
  })
})

describe('the certificate path: the host comes from config/hosts when no env value is set', () => {
  const noHostEnv = ['GATEWAY_HOST', 'UMAMI_DOMAIN', 'DASHBOARD_DOMAIN', 'TRACES_HOST'] as const
  beforeEach(() => {
    for (const key of noHostEnv) delete process.env[key]
  })

  const cases = [
    {
      app: 'gateway',
      call: (ctx: ReturnType<typeof createCapturedCtx>['ctx'], spawn: never, access: never) =>
        gatewayStatusAction({}, ctx, spawn, undefined, access),
      host: STORE_HOSTS.GATEWAY_HOST,
      envKey: 'GATEWAY_HOST',
    },
    {
      app: 'umami',
      call: (ctx: ReturnType<typeof createCapturedCtx>['ctx'], spawn: never, access: never) =>
        umamiStatusAction({}, ctx, spawn, access),
      host: STORE_HOSTS.UMAMI_DOMAIN,
      envKey: 'UMAMI_DOMAIN',
    },
    {
      app: 'dashboard',
      call: (ctx: ReturnType<typeof createCapturedCtx>['ctx'], spawn: never, access: never) =>
        dashboardStatusAction({}, ctx, spawn, access),
      host: STORE_HOSTS.DASHBOARD_DOMAIN,
      envKey: 'DASHBOARD_DOMAIN',
    },
    {
      app: 'traces',
      call: (ctx: ReturnType<typeof createCapturedCtx>['ctx'], spawn: never, access: never) =>
        tracesStatusAction({}, ctx, spawn, access),
      host: STORE_HOSTS.TRACES_HOST,
      envKey: 'TRACES_HOST',
    },
  ] as const

  it.each(cases)(
    '$app status: no host env, the store supplies it, and the status path signs and connects to it',
    async ({app, call, host}) => {
      const fixture = certFixture(app)
      try {
        const spawn = recordingSpawn(statusScriptOutput(app, {compose: '{"Name":"x","State":"running"}'}))
        const {ctx} = createCapturedCtx()
        await run(() => call(ctx, spawn.spawn as never, fixture.access as never))
        expect(fixture.store.calls.map(entry => `${entry.method} ${entry.path}`)).toEqual([
          'GET kv/data/config/hosts',
          'POST ssh/sign/status',
        ])
        expect(spawn.calls).toHaveLength(1)
        expect(spawn.calls[0]?.argv).toContain(`infra-status@${host}`)
      } finally {
        fixture.dispose()
      }
    },
  )

  it.each(cases)(
    '$app status: an explicit env value overrides the store, which is then not asked for the host',
    async ({app, call, envKey}) => {
      const fixture = certFixture(app)
      process.env[envKey] = 'override.example.test'
      try {
        const spawn = recordingSpawn(statusScriptOutput(app, {compose: '{"Name":"x","State":"running"}'}))
        const {ctx} = createCapturedCtx()
        await run(() => call(ctx, spawn.spawn as never, fixture.access as never))
        expect(fixture.store.calls.map(entry => entry.path)).toEqual(['ssh/sign/status'])
        expect(spawn.calls[0]?.argv).toContain('infra-status@override.example.test')
      } finally {
        fixture.dispose()
      }
    },
  )

  it('the flag-off path stays env only: no host variable means the same error as before and no store request', async () => {
    const fixture = certFixture('gateway', {flagOff: true})
    try {
      const {ctx, captured} = createCapturedCtx()
      await run(() => gatewayStatusAction({}, ctx, recordingSpawn('').spawn, undefined, fixture.access))
      expect(captured.stderr.join('\n')).toContain('Gateway host not set')
      expect(fixture.store.calls).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('a lookup that fails says why instead of asking for the env variable alone', async () => {
    const fixture = certFixture('gateway', {noToken: true})
    try {
      const {ctx, captured} = createCapturedCtx()
      await run(() => gatewayStatusAction({}, ctx, recordingSpawn('').spawn, undefined, fixture.access))
      expect(captured.stderr.join('\n')).toContain('status token')
    } finally {
      fixture.dispose()
    }
  })

  it('the unified status tool resolves the four hosts through the same lookup', async () => {
    const asked: string[] = []
    const dependencies = makeStatusDependencies({
      resolveHost: async (app, envKey, envValue) => {
        asked.push(`${app}:${envKey}:${envValue ?? '-'}`)
        return {host: `${app}.store.test`}
      },
      getGatewayStatusSummary: async host => ({observations: [], facts: {host}}),
      statusTokenWarning: () => undefined,
    })
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(async () => {
      for (const key of noHostEnv) delete process.env[key]
      await unifiedStatusAction({json: true}, ctx, dependencies)
    })
    expect(asked).toEqual([
      'gateway:GATEWAY_HOST:-',
      'umami:UMAMI_DOMAIN:-',
      'dashboard:DASHBOARD_DOMAIN:-',
      'traces:TRACES_HOST:-',
    ])
    expect(captured.stdout.join('\n')).toContain('gateway.store.test')
  })
})
