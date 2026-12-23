import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SshAccessDeps} from '../../lib/ssh-identity'
import type {StatusSpawn} from '../../lib/status-ssh'
import type {AppCollection} from '../../status/collect'
import type {RemoteDeps, RemoteResult, SpawnFn} from './remote'

import {z} from 'zod'

import {fetchStatusSections, resolveStatusHost} from '../../lib/status-ssh'
import {servicesFact} from '../../status/collect'
import {EXPECTED_SERVICES, missingServiceRows} from '../../status/expected-services'
import {resolveTracesHost, validateTracesHost} from './host'
import {DETAIL_SENTINEL, REMOTE_COMMANDS, runRemote, withRemoteSession} from './remote'

declare const process: {
  env: Record<string, string | undefined>
}

// ─── Compose state ────────────────────────────────────────────────────────────

interface ComposePsEntry {
  Name?: string
  Service?: string
  State: string
  Health: string
}

export type HealthStatus = 'healthy' | 'unhealthy' | 'starting' | 'n-a'

export interface ServiceRow {
  service: string
  state: string
  health: HealthStatus
}

export interface TracesComposeResult {
  ok: boolean
  services: ServiceRow[]
  error?: string
  /** The status tier could not read the host: why, and what to do. The static path never sets it. */
  unavailable?: {reason: string; remediation: string}
}

function normalizeHealth(raw: string): HealthStatus {
  return raw === 'healthy' || raw === 'unhealthy' || raw === 'starting' ? raw : 'n-a'
}

/** `docker compose ps --format json`: one JSON array (old compose) or one object per line (current). */
export function parseComposePsOutput(stdoutText: string): ComposePsEntry[] {
  const trimmed = stdoutText.trim()
  if (trimmed.length === 0) return []
  if (trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed)
    return Array.isArray(parsed) ? (parsed as ComposePsEntry[]) : []
  }
  return trimmed
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as ComposePsEntry)
}

export function parseComposePs(entries: ComposePsEntry[]): ServiceRow[] {
  return entries.map(entry => ({
    service: entry.Service ?? entry.Name ?? 'unknown',
    state: entry.State,
    health: normalizeHealth(entry.Health),
  }))
}

export function isAllRunning(rows: ServiceRow[]): boolean {
  return rows.every(row => row.state === 'running' && (row.health === 'healthy' || row.health === 'n-a'))
}

export async function getTracesComposeStatus(
  host: string,
  remote: RemoteDeps = {},
  signal?: AbortSignal,
): Promise<TracesComposeResult> {
  const result = await runRemote(host, REMOTE_COMMANDS.composePs, {...remote, signal})

  return composeResultFrom(result)
}

/** The compose result for one `docker compose ps` run, however it was reached. */
function composeResultFrom(result: RemoteResult): TracesComposeResult {
  if (result.exitCode !== 0) {
    return {
      ok: false,
      services: [],
      error: `SSH command failed (exit ${result.exitCode}): ${result.stderr || 'unknown error'}`,
    }
  }

  let entries: ComposePsEntry[]
  try {
    entries = parseComposePsOutput(result.stdout)
  } catch {
    return {ok: false, services: [], error: 'Failed to parse docker compose ps output'}
  }

  // `ps --all` lists an exited container, but not a service that has no container at all.
  const services = [...parseComposePs(entries), ...missingServiceRows(entries, EXPECTED_SERVICES.traces)]
  return {ok: isAllRunning(services), services}
}

// ─── The reporter's detail ────────────────────────────────────────────────────

/**
 * The counts block of the reporter's detail: totals since the collector started. It is optional because an older
 * reporter does not send it, and a block that does not match is dropped (`catch`), never allowed to cost the
 * verdict next to it.
 */
const ingestSchema = z.object({
  groups: z.record(z.string(), z.object({acceptedSpans: z.number(), refusedSpans: z.number()})),
  requests: z.record(z.string(), z.number()),
  note: z.string(),
})

export type IngestCounts = z.infer<typeof ingestSchema>

const detailSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string(),
  intervalMs: z.number(),
  ran: z.boolean(),
  stale: z.boolean(),
  /** The ingest verdict alone: what `ingest open` reads. A failing Grafana or Prometheus is not in it. */
  ok: z.boolean(),
  /** Grafana and Prometheus. Absent from a reporter that predates the split. */
  monitoringOk: z.boolean().optional(),
  at: z.string().nullable(),
  checks: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['pass', 'warn', 'fail', 'unknown']),
      detail: z.string(),
      scope: z.enum(['ingest', 'monitoring']).optional(),
    }),
  ),
  ingest: ingestSchema.nullish().catch(null),
})

export type ReporterDetail = z.infer<typeof detailSchema>

export type DetailOutcome = {ok: true; detail: ReporterDetail} | {ok: false; reason: 'ssh-failed' | 'unreadable'}

/**
 * Read the reporter's answer out of the remote output. It needs exit 0, the sentinel line that proves the
 * command ran to its end, and a body that matches the schema. Anything else is a failure to read, never a
 * passing verdict.
 */
export function parseDetailOutput(result: RemoteResult): DetailOutcome {
  if (result.exitCode !== 0) return {ok: false, reason: 'ssh-failed'}

  const lines = result.stdout.split('\n')
  const end = lines.findIndex(line => line.trim() === DETAIL_SENTINEL)
  if (end === -1) return {ok: false, reason: 'unreadable'}

  let json: unknown
  try {
    json = JSON.parse(lines.slice(0, end).join('\n'))
  } catch {
    return {ok: false, reason: 'unreadable'}
  }

  const parsed = detailSchema.safeParse(json)
  return parsed.success ? {ok: true, detail: parsed.data} : {ok: false, reason: 'unreadable'}
}

export async function getReporterDetail(
  host: string,
  remote: RemoteDeps = {},
  signal?: AbortSignal,
): Promise<DetailOutcome> {
  const result = await runRemote(host, REMOTE_COMMANDS.reporterDetail, {...remote, signal})
  return parseDetailOutput(result)
}

/**
 * True only for an ingest verdict that ran, is fresh and passed. Everything else, including a stale pass, is not
 * passing. This is what `ingest open` reads: monitoring (Grafana, Prometheus) is not part of it, so a dead Grafana
 * never keeps an operator from opening healthy ingest.
 */
export function isPassing(detail: ReporterDetail): boolean {
  return detail.ran && !detail.stale && detail.ok
}

/** The monitoring verdict: fresh, and Grafana and Prometheus pass. A reporter that predates the split has none to fail. */
export function isMonitoringPassing(detail: ReporterDetail): boolean {
  return detail.ran && !detail.stale && detail.monitoringOk !== false
}

/** What `/healthz` answers: the ingest verdict and the monitoring verdict. `traces status` reports this. */
export function isHealthy(detail: ReporterDetail): boolean {
  return isPassing(detail) && isMonitoringPassing(detail)
}

/**
 * The checks that keep a verdict from passing, as `id: detail` lines. `scope: 'ingest'` leaves out the monitoring
 * checks, for a command that only reads the ingest verdict.
 */
export function failingLines(detail: ReporterDetail, options: {scope?: 'ingest'} = {}): string[] {
  const lines = detail.checks
    .filter(entry => options.scope !== 'ingest' || entry.scope !== 'monitoring')
    .filter(entry => entry.status === 'fail' || entry.status === 'unknown')
    .map(entry => `${entry.id}: ${entry.detail}`)
  if (!detail.ran) lines.push('the reporter has not finished a run yet')
  else if (detail.stale) lines.push('the last run is older than two intervals')
  return lines
}

/** The counts block as two lines: spans per group, then requests per status code. */
export function ingestLines(ingest: IngestCounts): string[] {
  const groups = Object.entries(ingest.groups).map(
    ([group, counts]) => `${group} ${counts.acceptedSpans} accepted / ${counts.refusedSpans} refused spans`,
  )
  const requests = Object.entries(ingest.requests).map(([status, count]) => `${status}=${count}`)
  return [
    `Ingest (since collector start): ${groups.join('; ')}`,
    `Ingest requests: ${requests.length > 0 ? requests.join(' ') : 'none'} (401 includes the monitor probe; refused spans are 429 or 503)`,
  ]
}

// ─── Unified status aggregator export ────────────────────────────────────────

/** The remote spawner as the status tier's reader expects it: both output streams always exist. */
function toStatusSpawn(spawn: SpawnFn | undefined): StatusSpawn | undefined {
  if (spawn === undefined) return undefined
  const empty = (): ReadableStream<Uint8Array> => new Response('').body as ReadableStream<Uint8Array>
  return (cmd, options) => {
    const child = spawn(cmd, options)
    return {stdout: child.stdout ?? empty(), stderr: child.stderr ?? empty(), exited: child.exited}
  }
}

/**
 * The compose state and the reporter's verdict. With the host's certificate flag off, they are read side by side over
 * one multiplexed connection, as today. With it on, the status script runs once as `infra-status` and both come from its
 * sections: one connection, no master.
 */
async function readBoth(
  host: string,
  spawn: SpawnFn | undefined,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<[TracesComposeResult, DetailOutcome]> {
  validateTracesHost(host)
  const fetched = await fetchStatusSections('traces', host, {spawn: toStatusSpawn(spawn), signal, access})

  if (fetched.kind === 'unavailable') {
    return [
      {
        ok: false,
        services: [],
        error: fetched.remediation,
        unavailable: {reason: fetched.reason, remediation: fetched.remediation},
      },
      {ok: false, reason: 'ssh-failed'},
    ]
  }
  if (fetched.kind === 'sections') {
    const asResult = (name: string): RemoteResult => {
      const section = fetched.sections.get(name)
      return {exitCode: section?.exitCode ?? 1, stdout: section?.stdout ?? '', stderr: ''}
    }
    return [composeResultFrom(asResult('compose')), parseDetailOutput(asResult('detail'))]
  }

  return withRemoteSession(spawn, session =>
    Promise.all([
      getTracesComposeStatus(host, {spawn, session}, signal),
      getReporterDetail(host, {spawn, session}, signal),
    ]),
  )
}

/**
 * Facts for the unified `status` command: the compose services and a summary of the reporter's verdict.
 * The public observations for this app (the `/healthz` probe and the deploy state) come from the shared
 * probe and the GitHub reader; this collector adds what only SSH can see and declares no observation, so the
 * public status history never carries container or check detail.
 */
export async function getTracesStatusSummary(
  host: string,
  spawn?: SpawnFn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<AppCollection> {
  const [compose, detail] = await readBoth(host, spawn, signal, access)

  return {
    observations: [],
    facts: {
      services: servicesFact(compose.services),
      health: detail.ok
        ? {
            ok: isHealthy(detail.detail),
            stale: detail.detail.stale,
            at: detail.detail.at,
            failing: detail.detail.checks
              .filter(entry => entry.status === 'fail' || entry.status === 'unknown')
              .map(entry => entry.id),
          }
        : {ok: false, unreadable: true},
      ...(compose.unavailable === undefined ? {} : {statusAccess: compose.unavailable}),
    },
  }
}

// ─── Action (exported for direct testing) ────────────────────────────────────

export async function tracesStatusAction(
  options: {key?: string | undefined; json?: boolean | undefined},
  ctx: ActionCtx,
  spawn?: SpawnFn,
  access?: SshAccessDeps,
): Promise<void> {
  const json = options.json === true

  let host: string
  try {
    // With the certificate flag on, an unset TRACES_HOST comes from config/hosts. The default host is the last resort.
    const hostEnvKey = options.key ?? 'TRACES_HOST'
    const resolved = await resolveStatusHost('traces', hostEnvKey, process.env[hostEnvKey], access)
    if (resolved.host === undefined && resolved.message !== undefined) throw new Error(resolved.message)
    host = resolveTracesHost(
      {...process.env, ...(resolved.host === undefined ? {} : {[hostEnvKey]: resolved.host})},
      options.key,
    )
  } catch (error) {
    ctx.console.error(error instanceof Error ? error.message : String(error))
    ctx.process.exit(1)
    return
  }

  // The connection is closed when the reads are done; the exits below come after it, because an exit skips clean-up.
  const [compose, detail] = await readBoth(host, spawn, undefined, access)

  if (compose.services.length === 0 && !detail.ok) {
    ctx.console.error(`Error: ${compose.error ?? 'No services reported by docker compose ps'}`)
    ctx.process.exit(1)
    return
  }

  const passing = detail.ok && isHealthy(detail.detail)
  const allOk = compose.ok && passing

  if (json) {
    ctx.console.log(JSON.stringify({ok: allOk, services: compose.services, health: detail.ok ? detail.detail : null}))
    if (!allOk) ctx.process.exit(1)
    return
  }

  ctx.console.log('Traces status')
  ctx.console.log('')
  ctx.console.log('Service          State      Health')
  ctx.console.log('─────────────────────────────────────')
  for (const row of compose.services) {
    ctx.console.log(`${row.service.padEnd(16)} ${row.state.padEnd(10)} ${row.health}`)
  }
  ctx.console.log('')

  if (detail.ok) {
    ctx.console.log(`Health verdict: ${passing ? 'PASSING' : 'FAILING'} (last run ${detail.detail.at ?? 'never'})`)
    ctx.console.log('Check                  Status   Detail')
    ctx.console.log('───────────────────────────────────────────────────────────')
    for (const entry of detail.detail.checks) {
      ctx.console.log(`${entry.id.padEnd(22)} ${entry.status.padEnd(8)} ${entry.detail}`)
    }
    if (detail.detail.monitoringOk !== undefined) {
      ctx.console.log(
        `Ingest verdict: ${isPassing(detail.detail) ? 'PASSING' : 'FAILING'}; Monitoring: ${isMonitoringPassing(detail.detail) ? 'PASSING' : 'FAILING'} (a failing monitoring check fails the health path and never holds or refuses ingest)`,
      )
    }
    if (detail.detail.ingest != null) {
      for (const line of ingestLines(detail.detail.ingest)) ctx.console.log(line)
    }
    if (!passing) {
      for (const line of failingLines(detail.detail)) ctx.console.error(`not passing: ${line}`)
    }
  } else {
    ctx.console.log(
      `Health verdict: UNKNOWN (reporter ${detail.reason === 'ssh-failed' ? 'could not be reached' : 'answered something unreadable'})`,
    )
  }

  ctx.console.log('')
  if (allOk) {
    ctx.console.log('Status: OK')
  } else {
    ctx.console.log('Status: DEGRADED (a service is not running, or the health verdict is not passing)')
    ctx.process.exit(1)
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerTracesStatus(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'traces status',
      'Show operational health of the trace stack: compose service states and the health reporter verdict, read over SSH.',
    )
    .option(
      '--key [key]',
      z
        .string()
        .optional()
        .describe('Environment variable name holding the SSH host. Falls back to TRACES_HOST, then traces.fro.bot.'),
    )
    .option('--json', z.boolean().describe('Output one JSON object with ok, services and the reporter detail.'))
    .action((options, ctx) => tracesStatusAction(options, ctx))
}
