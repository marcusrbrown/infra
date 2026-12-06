import type {goke} from 'goke'

import type {ActionCtx} from '../lib/action-ctx'
import type {CertApp} from '../lib/cert-hosts'
import type {SshAccessDeps} from '../lib/ssh-identity'
import type {AppCollection} from '../status/collect'
import type {CollectorOutcome, ProbeOutcome} from '../status/declared'
import type {FetchLike} from '../status/github-api'
import type {GithubReaders, GithubReads} from '../status/github-reads'
import type {AppId, AppStatus, ObservationKind, ObservationResult, StatusEnvelope} from '../status/observation'
import type {ProbeOptions, PublicProbeResult} from '../status/public-probes'

import {homedir} from 'node:os'
import {z} from 'zod'
import {accessModeOf, consumerFor, withAccessMode} from '../lib/access-mode'
import {resolveStatusHost} from '../lib/status-ssh'
import {DEFAULT_CONSUMER, expiryWarning, readStatusToken, statusTokenPath} from '../lib/vault/status-token-file'
import {assembleAppStatus, toProbeOutcome, worstResult} from '../status/declared'
import {NEWER_AT_GATE_REASON, readDeployStates} from '../status/deploy-state'
import {resolveGithubToken} from '../status/github-api'
import {githubObservationsFor, runGithubReads} from '../status/github-reads'
import {readMonitorState} from '../status/monitor-state'
import {APP_IDS, STATUS_SCHEMA_VERSION} from '../status/observation'
import {PUBLIC_PROBES, vpnProbeHost} from '../status/public-probes'
import {getCliproxyStatusSummary} from './cliproxy/status'
import {getDashboardStatusSummary} from './dashboard'
import {getGatewayStatusSummary} from './gateway'
import {getKeewebStatusSummary} from './keeweb/status'
import {registerStatusHistoryLocate} from './status-history-locate'
import {registerStatusSnapshot} from './status-snapshot'
import {getTracesStatusSummary} from './traces/status'
import {getUmamiStatusSummary} from './umami'
import {getVpnStatusSummary} from './vpn'

declare const process: {
  env: Record<string, string | undefined>
}

export type PublicProbeMap = Partial<Record<AppId, (options?: ProbeOptions) => Promise<PublicProbeResult>>>

/**
 * Each collector gets a signal that aborts when its deadline fires, so it can kill any child it spawned.
 * The public probes and the two GitHub readers are shared with `status snapshot`.
 */
export interface StatusDependencies extends GithubReaders {
  getKeewebStatusSummary: (signal?: AbortSignal) => Promise<AppCollection>
  getCliproxyStatusSummary: (
    baseUrl: string,
    key: string,
    signal?: AbortSignal,
    access?: SshAccessDeps,
  ) => Promise<AppCollection>
  getGatewayStatusSummary: (host: string, signal?: AbortSignal, access?: SshAccessDeps) => Promise<AppCollection>
  getUmamiStatusSummary: (host: string, signal?: AbortSignal, access?: SshAccessDeps) => Promise<AppCollection>
  getDashboardStatusSummary: (host: string, signal?: AbortSignal, access?: SshAccessDeps) => Promise<AppCollection>
  getVpnStatusSummary: (host: string, signal?: AbortSignal, access?: SshAccessDeps) => Promise<AppCollection>
  getTracesStatusSummary: (host: string, signal?: AbortSignal, access?: SshAccessDeps) => Promise<AppCollection>
  publicProbes: PublicProbeMap
  /** Where a host comes from when its env value is unset (the store's config/hosts, on the certificate path). */
  resolveHost?: (
    app: CertApp,
    envKey: string,
    envValue: string | undefined,
    access?: SshAccessDeps,
  ) => Promise<{host: string | undefined; message?: string}>
  /** A line for a status token near the end of its life, or nothing. Defaults to reading the token file. */
  statusTokenWarning?: (now: Date) => string | undefined
  /** Where the status token files are read from. Default: the user's home directory. */
  statusTokenHome?: string
  /** Transport for the GitHub readers; defaults to the global `fetch`. */
  fetch?: FetchLike
  now: () => Date
  /** Per-app collector deadline in milliseconds; the public probes have their own timeouts. */
  collectorDeadlineMs: number
}

/**
 * The expiry warning for the workstation status token, from its file alone: no store request. A missing, expired or
 * unreadable file says nothing here (a host that still uses static keys needs no token); the commands that do need
 * one name the problem themselves.
 */
export function readStatusTokenWarning(
  home: string,
  now: Date,
  consumer: string = DEFAULT_CONSUMER,
): string | undefined {
  const file = readStatusToken(statusTokenPath(home, consumer), now)
  return file.ok ? expiryWarning(file.record, now) : undefined
}

const DEFAULT_CLIPROXY_URL = 'https://cliproxy.fro.bot'
export const COLLECTOR_DEADLINE_MS = 30_000

const defaultDependencies: StatusDependencies = {
  getKeewebStatusSummary,
  getCliproxyStatusSummary: (baseUrl, key, signal, access) =>
    getCliproxyStatusSummary(baseUrl, key, undefined, signal, access),
  getGatewayStatusSummary: (host, signal, access) => getGatewayStatusSummary(host, undefined, signal, access),
  getUmamiStatusSummary: (host, signal, access) => getUmamiStatusSummary(host, undefined, signal, access),
  getDashboardStatusSummary: (host, signal, access) => getDashboardStatusSummary(host, undefined, signal, access),
  getVpnStatusSummary: (host, signal, access) => getVpnStatusSummary(host, undefined, signal, access),
  getTracesStatusSummary: (host, signal, access) => getTracesStatusSummary(host, undefined, signal, access),
  publicProbes: PUBLIC_PROBES,
  readDeployStates,
  readMonitorState,
  now: () => new Date(),
  collectorDeadlineMs: COLLECTOR_DEADLINE_MS,
}

const TABLE_COLUMNS: {kind: ObservationKind; label: string}[] = [
  {kind: 'reachability', label: 'Reachability'},
  {kind: 'container-health', label: 'Container'},
  {kind: 'deploy-state', label: 'Deploy'},
  {kind: 'end-to-end', label: 'End-to-end'},
  {kind: 'resource', label: 'Resource'},
]

const RESULT_CELLS: Record<ObservationResult, string> = {
  pass: '✅ pass',
  fail: '❌ fail',
  unknown: '❓ unknown',
  not_measured: '⚪ not measured',
}

/** A kind the app does not declare renders as an em dash. */
const UNDECLARED_CELL = '—'

function stripTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

/** `BROKER_DOMAIN` is usually a bare hostname; a value with a scheme is used as given. */
function brokerBaseUrl(domain: string | undefined): string | undefined {
  const trimmed = domain?.trim() ?? ''
  if (trimmed === '') return undefined
  return /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

function describeReason(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

type Collector =
  {kind: 'run'; run: (signal: AbortSignal) => Promise<AppCollection>} | {kind: 'missing-config'} | {kind: 'none'}

const TIMED_OUT = Symbol('collector-timed-out')

function hostCollector(
  host: string,
  run: (host: string, signal: AbortSignal, access?: SshAccessDeps) => Promise<AppCollection>,
  access?: SshAccessDeps,
): Collector {
  return host === '' ? {kind: 'missing-config'} : {kind: 'run', run: signal => run(host, signal, access)}
}

/**
 * Race a collector against its deadline. When the deadline fires, the signal handed to the collector aborts,
 * which kills any child process it spawned. A collector that settles later is ignored.
 */
async function withDeadline(
  run: Collector & {kind: 'run'},
  deadlineMs: number,
): Promise<AppCollection | typeof TIMED_OUT> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof TIMED_OUT>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(TIMED_OUT)
    }, deadlineMs)
  })

  try {
    const work = run.run(controller.signal)
    // A rejection after the deadline has no reader; keep it from surfacing as unhandled.
    work.catch(() => undefined)
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** Failure detail goes to stderr only in table mode; in JSON mode it is already inside the observation. */
async function collectApp(
  app: AppId,
  probe: (() => Promise<PublicProbeResult>) | undefined,
  collector: Collector,
  options: {ctx: ActionCtx; now: () => Date; deadlineMs: number; json: boolean; githubReads: Promise<GithubReads>},
): Promise<AppStatus> {
  const {ctx, now, deadlineMs, json, githubReads} = options
  const [probeResult, collectorResult] = await Promise.allSettled([
    probe === undefined ? Promise.resolve(undefined) : probe(),
    collector.kind === 'run' ? withDeadline(collector, deadlineMs) : Promise.resolve(undefined),
  ])

  const logFailure = (message: string): void => {
    if (!json) ctx.console.error(`${app} ${message}`)
  }

  let probeOutcome: ProbeOutcome = {kind: 'none'}
  if (probeResult.status === 'rejected') {
    // The vpn probe is handed the box address, which a thrown error could echo: print a fixed line instead.
    logFailure(app === 'vpn' ? 'status check failed' : `status check failed: ${describeReason(probeResult.reason)}`)
    probeOutcome = {kind: 'failed'}
  } else if (probeResult.value !== undefined) {
    probeOutcome = toProbeOutcome(probeResult.value)
  }

  let collectorOutcome: CollectorOutcome = {kind: collector.kind === 'run' ? 'none' : collector.kind}
  if (collectorResult.status === 'rejected') {
    logFailure(`status check failed: ${describeReason(collectorResult.reason)}`)
    collectorOutcome = {kind: 'failed'}
  } else if (collectorResult.value === TIMED_OUT) {
    logFailure(`status check timed out after ${deadlineMs}ms`)
    collectorOutcome = {kind: 'timeout'}
  } else if (collectorResult.value !== undefined) {
    collectorOutcome = {kind: 'ok', collection: collectorResult.value}
  }

  // The readers started before the collectors, so this wait is only for whatever is still outstanding.
  return assembleAppStatus(
    app,
    probeOutcome,
    collectorOutcome,
    now(),
    githubObservationsFor(app, await githubReads, now()),
  )
}

/**
 * A settled deploy result with a newer deployment waiting at its approval gate (`detail.reason`). The wording matches
 * the public site's cell note, so a pass or fail never hides the parked gate.
 */
const GATE_NOTE = ' (newer deployment at approval gate)'

function gateNote(app: AppStatus, kind: ObservationKind): string {
  const parked = app.observations.some(
    observation =>
      observation.kind === kind &&
      (observation.result === 'pass' || observation.result === 'fail') &&
      observation.detail?.reason === NEWER_AT_GATE_REASON,
  )
  return parked ? GATE_NOTE : ''
}

/** A sealed or uninitialised store is reachable but unusable: say so, so it does not read like a 502. */
function sealNote(app: AppStatus, kind: ObservationKind): string {
  if (app.app !== 'vault' || kind !== 'reachability') return ''

  const reason = app.observations.find(
    observation =>
      observation.kind === kind &&
      observation.result === 'fail' &&
      (observation.detail?.reason === 'sealed' || observation.detail?.reason === 'uninitialized'),
  )?.detail?.reason
  return reason === undefined ? '' : ` (${reason})`
}

function formatRow(app: AppStatus): string {
  const cells = TABLE_COLUMNS.map(({kind}) => {
    const worst = worstResult(app, kind)
    return worst === undefined ? UNDECLARED_CELL : `${RESULT_CELLS[worst]}${gateNote(app, kind)}${sealNote(app, kind)}`
  })

  return `| ${[app.app, ...cells].join(' | ')} |`
}

function formatHeader(): string {
  return `| ${['App', ...TABLE_COLUMNS.map(({label}) => label)].join(' | ')} |`
}

export async function unifiedStatusAction(
  options: {json?: boolean},
  ctx: ActionCtx,
  dependencies: StatusDependencies = defaultDependencies,
): Promise<void> {
  const cliproxyBaseUrl = stripTrailingSlash(process.env.CLIPROXY_URL ?? DEFAULT_CLIPROXY_URL)
  // The status tier holds no CLIProxyAPI management key: those checks report `unknown`, and run in full only through
  // `infra cliproxy status` in the operator tier.
  const cliproxyKey = ''
  // The MCP server's tool call is status-only: certificates from the `mcp` status token, or `unknown`. A direct call
  // passes no access deps at all, so it is exactly what it was.
  const access = withAccessMode(ctx, undefined as SshAccessDeps | undefined)
  const resolveHost = dependencies.resolveHost ?? resolveStatusHost
  // An unset host on the certificate path comes from the store's config/hosts. The VPN address is a secret and is not in
  // it, so that one stays env only.
  const hostFor = async (app: CertApp, envKey: string): Promise<string> =>
    (await resolveHost(app, envKey, process.env[envKey], access)).host ?? ''
  const gatewayHost = await hostFor('gateway', 'GATEWAY_HOST')
  const umamiHost = await hostFor('umami', 'UMAMI_DOMAIN')
  const dashboardHost = await hostFor('dashboard', 'DASHBOARD_DOMAIN')
  const vpnHost = process.env.VPN_HOST ?? ''
  const tracesHost = await hostFor('traces', 'TRACES_HOST')

  const collectors: Record<AppId, Collector> = {
    keeweb: {kind: 'run', run: signal => dependencies.getKeewebStatusSummary(signal)},
    cliproxy: {
      kind: 'run',
      run: signal => dependencies.getCliproxyStatusSummary(cliproxyBaseUrl, cliproxyKey, signal, access),
    },
    gateway: hostCollector(gatewayHost, dependencies.getGatewayStatusSummary, access),
    umami: hostCollector(umamiHost, dependencies.getUmamiStatusSummary, access),
    dashboard: hostCollector(dashboardHost, dependencies.getDashboardStatusSummary, access),
    vpn: hostCollector(vpnHost, dependencies.getVpnStatusSummary, access),
    broker: {kind: 'none'},
    traces: hostCollector(tracesHost, dependencies.getTracesStatusSummary, access),
    // Everything the store shows is public: no SSH collector, no token.
    vault: {kind: 'none'},
  }

  // The cliproxy URL can be overridden for the SSH and management checks, so its probe follows it.
  // BROKER_HOST is the SSH host or IP and would fail TLS, so only BROKER_DOMAIN selects the broker target.
  const probeBaseUrls: Partial<Record<AppId, string>> = {
    cliproxy: cliproxyBaseUrl,
    broker: brokerBaseUrl(process.env.BROKER_DOMAIN),
  }
  // The vpn box has no URL: its probe is a TCP connect to the address in VPN_PROBE_HOST, or VPN_HOST on a workstation.
  const vpnProbeAddress = vpnProbeHost(process.env, {fallbackToVpnHost: true})
  const json = options.json === true

  // Without a token the readers make no request and report `not_measured` (missing-config).
  const githubReads = runGithubReads(dependencies, {
    token: resolveGithubToken(process.env),
    now: dependencies.now(),
    ...(dependencies.fetch === undefined ? {} : {fetch: dependencies.fetch}),
  })

  const apps = await Promise.all(
    APP_IDS.map(app => {
      const probe = dependencies.publicProbes[app]
      const baseUrl = probeBaseUrls[app]
      let probeOptions: ProbeOptions | undefined = baseUrl === undefined ? undefined : {baseUrl}
      if (app === 'vpn') probeOptions = vpnProbeAddress === undefined ? {} : {host: vpnProbeAddress}
      return collectApp(app, probe && (() => probe(probeOptions)), collectors[app], {
        ctx,
        now: dependencies.now,
        deadlineMs: dependencies.collectorDeadlineMs,
        json,
        githubReads,
      })
    }),
  )

  // A warning goes to stderr in both modes, so stdout stays the table or the one JSON document.
  const warning = (
    dependencies.statusTokenWarning ??
    (now =>
      readStatusTokenWarning(
        dependencies.statusTokenHome ?? homedir(),
        now,
        consumerFor(accessModeOf(ctx)) ?? DEFAULT_CONSUMER,
      ))
  )(dependencies.now())

  if (json) {
    const envelope: StatusEnvelope = {
      schemaVersion: STATUS_SCHEMA_VERSION,
      generatedAt: dependencies.now().toISOString(),
      apps,
    }
    ctx.console.log(JSON.stringify(envelope))
    if (warning !== undefined) ctx.console.error(warning)
    return
  }

  ctx.console.log(formatHeader())
  for (const app of apps) {
    ctx.console.log(formatRow(app))
  }
  if (warning !== undefined) ctx.console.error(warning)
}

export function registerStatus(
  cli: ReturnType<typeof goke>,
  dependencies: StatusDependencies = defaultDependencies,
): void {
  cli
    .command('status', 'Show status of all deployments')
    .option(
      '--json',
      z
        .boolean()
        .describe(
          'Output a schema-versioned JSON envelope: schemaVersion, generatedAt, and one entry per app with typed observations (id, kind, result, observedAt, source) and facts. The gateway workspace memory status is in facts.workspace.',
        ),
    )
    .action((options, ctx) => unifiedStatusAction(options, ctx, dependencies))

  registerStatusSnapshot(cli, dependencies)
  registerStatusHistoryLocate(cli, dependencies)
}
