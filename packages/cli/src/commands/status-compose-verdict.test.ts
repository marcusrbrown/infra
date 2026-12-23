/**
 * What keeps a status reader from OK. `docker compose ps` lists only containers that are up, so a stopped or
 * never-created service has no row: every reader must name such a service and fail. A listed gateway service that is
 * unhealthy or still starting fails too. Both hold over the static-key path and over the certificate status script.
 * Fixtures use the real shape: `Name` is the container, `Service` is the compose service.
 */

import type {ActionCtx} from '../lib/action-ctx'
import type {CertApp} from '../lib/cert-hosts'

import {afterEach, describe, expect, it} from 'bun:test'

import {certFixture, recordingSpawn, statusScriptOutput} from '../lib/__fixtures__/cert-access'
import {dashboardStatusAction, getDashboardStatusSummary} from './dashboard/status'
import {workspaceStdout} from './gateway/__fixtures__/workspace-probe'
import {gatewayStatusAction, getGatewayStatusSummary} from './gateway/status'
import {getTracesStatusSummary, tracesStatusAction} from './traces/status'
import {getUmamiStatusSummary, umamiStatusAction} from './umami/status'

const HOST_ENV = 'STATUS_MISSING_TEST_HOST'

interface RowOptions {
  health?: string
  publishedPorts?: number[]
}

function row(service: string, options: RowOptions = {}): string {
  return JSON.stringify({
    Name: `project-${service}-1`,
    Service: service,
    State: 'running',
    Health: options.health ?? '',
    Publishers: (options.publishedPorts ?? []).map(port => ({
      URL: '10.0.0.3',
      TargetPort: port,
      PublishedPort: port,
      Protocol: 'tcp',
    })),
  })
}

const psOf = (services: string[]): string => services.map(service => row(service)).join('\n')

function captureCtx() {
  const lines: string[] = []
  const exits: number[] = []
  const ctx: ActionCtx = {
    console: {
      log: (...args) => lines.push(args.join(' ')),
      error: (...args) => lines.push(args.join(' ')),
    },
    process: {
      stdout: {write: chunk => lines.push(chunk)},
      stderr: {write: chunk => lines.push(chunk)},
      exit: code => {
        exits.push(code)
      },
    },
  }
  return {ctx, lines, exits, text: () => lines.join('\n')}
}

const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  delete process.env[HOST_ENV]
})

const PATHS = ['static key', 'certificate'] as const
type Path = (typeof PATHS)[number]

/** A host's access deps and a spawn that answers as that path does, for the given `compose ps` output. */
function connect(app: CertApp, path: Path, ps: string) {
  const fixture = certFixture(app, {flagOff: path === 'static key'})
  disposers.push(fixture.dispose)
  process.env[HOST_ENV] = `${app}.example.invalid`
  const {spawn} =
    path === 'certificate'
      ? recordingSpawn(
          statusScriptOutput(app, {
            compose: ps,
            ...(app === 'gateway' ? {workspace: workspaceStdout()} : {}),
          }),
        )
      : recordingSpawn(ps)
  return {spawn, access: fixture.access, host: `${app}.example.invalid`}
}

const APPS = [
  {
    app: 'umami',
    services: ['caddy', 'umami', 'db'],
    dropped: 'db',
    action: umamiStatusAction,
    summary: getUmamiStatusSummary,
  },
  {
    app: 'dashboard',
    services: ['caddy', 'dashboard'],
    dropped: 'dashboard',
    action: dashboardStatusAction,
    summary: getDashboardStatusSummary,
  },
] as const

async function gatewayStatus(path: Path, ps: string, options: {json?: boolean}) {
  const {spawn, access} = connect('gateway', path, ps)
  const run = captureCtx()
  await gatewayStatusAction({key: HOST_ENV, ...options}, run.ctx, spawn, undefined, access)
  return run
}

describe.each(PATHS)('a service missing from compose ps (%s)', path => {
  describe.each(APPS)('$app status', ({app, services, dropped, action, summary}) => {
    const without = services.filter(service => service !== dropped)

    it('names the missing service, is not OK and exits nonzero', async () => {
      const {spawn, access} = connect(app, path, psOf(without))
      const run = captureCtx()
      await action({key: HOST_ENV}, run.ctx, spawn, access)

      expect(run.text()).toMatch(new RegExp(String.raw`^${dropped}\s+missing\s+n-a$`, 'm'))
      expect(run.text()).toContain('Status: DEGRADED')
      expect(run.text()).not.toContain('Status: OK')
      expect(run.exits).toEqual([1])
    })

    it('stays OK when every service is listed', async () => {
      const {spawn, access} = connect(app, path, psOf([...services]))
      const run = captureCtx()
      await action({key: HOST_ENV}, run.ctx, spawn, access)

      expect(run.text()).toContain('Status: OK')
      expect(run.text()).not.toContain('missing')
      expect(run.exits).toEqual([])
    })

    it('an empty listing names every service and is not OK', async () => {
      const {spawn, access} = connect(app, path, '')
      const run = captureCtx()
      await action({key: HOST_ENV}, run.ctx, spawn, access)

      for (const service of services) expect(run.text()).toMatch(new RegExp(String.raw`^${service}\s+missing`, 'm'))
      expect(run.text()).not.toContain('Status: OK')
      expect(run.exits).toEqual([1])
    })

    it('fails the unified status observation and lists the service in facts', async () => {
      const {spawn, access, host} = connect(app, path, psOf(without))
      const collection = await summary(host, spawn, undefined, access)

      expect(collection.observations[0]).toMatchObject({result: 'fail', detail: {reason: 'degraded'}})
      expect(collection.facts.services).toContainEqual({service: dropped, state: 'missing', health: 'n-a'})
    })

    it('keeps the no-services reason for an empty listing', async () => {
      const {spawn, access, host} = connect(app, path, '')
      const collection = await summary(host, spawn, undefined, access)

      expect(collection.observations[0]).toMatchObject({result: 'fail', detail: {reason: 'no-services'}})
    })
  })

  describe('gateway status', () => {
    const operatorGateway = row('gateway', {publishedPorts: [9300]})
    const status = (ps: string, options: {json?: boolean} = {}) => gatewayStatus(path, ps, options)

    it('names a missing workspace, is not OK and exits nonzero', async () => {
      const run = await status(psOf(['gateway', 'mitmproxy']))

      expect(run.text()).toMatch(/^workspace\s+missing\s+n-a$/m)
      expect(run.text()).toContain('Status: DEGRADED')
      expect(run.exits).toEqual([1])
    })

    it('an empty listing names every required service and is not OK', async () => {
      const run = await status('')

      for (const service of ['gateway', 'workspace', 'mitmproxy']) {
        expect(run.text()).toMatch(new RegExp(String.raw`^${service}\s+missing`, 'm'))
      }
      expect(run.text()).not.toContain('Status: OK')
      expect(run.exits).toEqual([1])
    })

    it('is OK without caddy when no operator port is published, and says caddy is optional', async () => {
      const run = await status(psOf(['gateway', 'workspace', 'mitmproxy']))

      expect(run.text()).toContain('Status: OK')
      expect(run.text()).toContain('caddy: not listed')
      expect(run.exits).toEqual([])
    })

    it('says nothing about caddy when it is listed', async () => {
      const run = await status(psOf(['gateway', 'workspace', 'mitmproxy', 'caddy']))

      expect(run.text()).toContain('Status: OK')
      expect(run.text()).not.toContain('caddy: not listed')
    })

    it('requires caddy when the gateway publishes the operator port', async () => {
      const run = await status([operatorGateway, row('workspace'), row('mitmproxy')].join('\n'))

      expect(run.text()).toMatch(/^caddy\s+missing\s+n-a$/m)
      expect(run.text()).not.toContain('caddy: not listed')
      expect(run.exits).toEqual([1])
    })

    it('does not take an exposed, unpublished port for the operator listener', async () => {
      const exposed = row('gateway', {publishedPorts: [0]})
      const run = await status([exposed, row('workspace'), row('mitmproxy')].join('\n'))

      expect(run.text()).toContain('Status: OK')
    })

    it('--json keeps its keys, adds the missing row and names an absent optional service', async () => {
      const run = await status(psOf(['gateway', 'mitmproxy']), {json: true})
      const body = JSON.parse(run.lines[0] ?? '') as Record<string, unknown>

      expect(body.ok).toBe(false)
      expect(body.services).toContainEqual({service: 'workspace', state: 'missing', health: 'n-a'})
      expect(body.optionalAbsent).toEqual(['caddy'])
      expect(body).toHaveProperty('workspace')
      expect(run.exits).toEqual([1])
    })

    it('fails the unified status observation', async () => {
      const {spawn, access, host} = connect('gateway', path, psOf(['gateway', 'mitmproxy']))
      const collection = await getGatewayStatusSummary(host, spawn, undefined, access)

      expect(collection.observations[0]).toMatchObject({id: 'compose-services', result: 'fail'})
      expect(collection.facts.services).toContainEqual({service: 'workspace', state: 'missing', health: 'n-a'})
    })
  })
})

describe.each(PATHS)('gateway service health (%s)', path => {
  const healthy = {health: 'healthy'}
  /** The gateway stack as production lists it: caddy has no health check, the other three do. */
  const stack = (overrides: Record<string, string> = {}): string =>
    [
      row('gateway', {publishedPorts: [9300], health: overrides.gateway ?? 'healthy'}),
      row('workspace', {health: overrides.workspace ?? 'healthy'}),
      row('mitmproxy', healthy),
      row('caddy'),
    ].join('\n')
  const statusLine = (run: ReturnType<typeof captureCtx>): string | undefined =>
    run.lines.find(line => line.startsWith('Status:'))

  it('is OK when every checked service is healthy and caddy has no health check', async () => {
    const run = await gatewayStatus(path, stack(), {})

    expect(statusLine(run)).toBe('Status: OK')
    expect(run.exits).toEqual([])
  })

  it.each(['unhealthy', 'starting'])('is not OK, and says so, when the workspace is %s', async health => {
    const run = await gatewayStatus(path, stack({workspace: health}), {})

    expect(run.text()).toMatch(new RegExp(String.raw`^project-workspace-1\s+running\s+${health}$`, 'm'))
    expect(statusLine(run)).toBe(`Status: DEGRADED (${health}: project-workspace-1)`)
    expect(run.text()).not.toContain('not running')
    expect(run.exits).toEqual([1])
  })

  it('says a missing service is missing or stopped', async () => {
    const run = await gatewayStatus(path, psOf(['gateway', 'mitmproxy']), {})

    expect(statusLine(run)).toBe('Status: DEGRADED (missing or stopped: workspace)')
  })

  it('names each problem once, with the services that have it', async () => {
    const ps = [row('gateway', {health: 'unhealthy'}), row('mitmproxy', {health: 'unhealthy'})].join('\n')
    const run = await gatewayStatus(path, ps, {})

    expect(statusLine(run)).toBe(
      'Status: DEGRADED (unhealthy: project-gateway-1, project-mitmproxy-1; missing or stopped: workspace)',
    )
  })

  it('says a listed service in another state is not running', async () => {
    const ps = stack().replace('"State":"running"', '"State":"restarting"')
    const run = await gatewayStatus(path, ps, {})

    expect(statusLine(run)).toBe('Status: DEGRADED (not running: project-gateway-1)')
  })

  it('--json reports an unhealthy service as not ok and exits nonzero', async () => {
    const run = await gatewayStatus(path, stack({workspace: 'unhealthy'}), {json: true})

    expect(JSON.parse(run.lines[0] ?? '')).toMatchObject({ok: false})
    expect(run.exits).toEqual([1])
  })

  it.each(['unhealthy', 'starting'])('fails the unified status observation when a service is %s', async health => {
    const {spawn, access, host} = connect('gateway', path, stack({workspace: health}))
    const collection = await getGatewayStatusSummary(host, spawn, undefined, access)

    expect(collection.observations[0]).toMatchObject({
      id: 'compose-services',
      result: 'fail',
      detail: {reason: 'degraded'},
    })
  })
})

describe('a service missing from compose ps: traces', () => {
  const SERVICES = [
    'caddy',
    'collector',
    'langfuse-web',
    'langfuse-worker',
    'clickhouse',
    'minio',
    'redis',
    'postgres',
    'tempo',
    'prometheus',
    'grafana',
    'embedder',
    'health-reporter',
    'reader-gate',
    'grafana-mcp',
  ]
  const detail = `${JSON.stringify({
    schemaVersion: 1,
    generatedAt: '2026-12-05T12:00:00Z',
    intervalMs: 60_000,
    ran: true,
    stale: false,
    ok: true,
    at: '2026-12-05T12:00:00Z',
    checks: [],
  })}\n`

  async function connectTraces(path: Path, services: string[]) {
    const {DETAIL_SENTINEL} = await import('./traces/remote')
    const fixture = certFixture('traces', {flagOff: path === 'static key'})
    disposers.push(fixture.dispose)
    process.env[HOST_ENV] = 'traces.example.invalid'
    const ps = psOf(services)
    const reporter = `${detail}${DETAIL_SENTINEL}\n`
    if (path === 'certificate') {
      return {
        access: fixture.access,
        spawn: recordingSpawn(statusScriptOutput('traces', {compose: ps, detail: reporter})).spawn,
      }
    }
    // The static path makes two calls: compose, then the reporter.
    return {
      access: fixture.access,
      spawn: (argv: string[], options: {env: Record<string, string>; signal?: AbortSignal}) =>
        recordingSpawn(argv.at(-1)?.includes('health-reporter wget') === true ? reporter : ps).spawn(argv, options),
    }
  }

  describe.each(PATHS)('%s', path => {
    const without = SERVICES.filter(service => service !== 'grafana-mcp')

    it('names a service with no container at all, is not OK and exits nonzero', async () => {
      const {spawn, access} = await connectTraces(path, without)
      const run = captureCtx()
      await tracesStatusAction({key: HOST_ENV}, run.ctx, spawn, access)

      expect(run.text()).toMatch(/^grafana-mcp\s+missing\s+n-a$/m)
      expect(run.text()).toContain('Status: DEGRADED')
      expect(run.exits).toEqual([1])
    })

    it('stays OK when every service is listed', async () => {
      const {spawn, access} = await connectTraces(path, SERVICES)
      const run = captureCtx()
      await tracesStatusAction({key: HOST_ENV}, run.ctx, spawn, access)

      expect(run.text()).toContain('Status: OK')
      expect(run.exits).toEqual([])
    })

    it('lists the service in the unified status facts', async () => {
      const {spawn, access} = await connectTraces(path, without)
      const collection = await getTracesStatusSummary('traces.example.invalid', spawn, undefined, access)

      expect(collection.facts.services).toContainEqual({service: 'grafana-mcp', state: 'missing', health: 'n-a'})
    })
  })
})
