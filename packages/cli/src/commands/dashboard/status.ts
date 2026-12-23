import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {AppCollection} from '../../status/collect'
import {z} from 'zod'
import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {redactHost} from '../../lib/redact'
import {buildIdentityArgs, type SshAccessDeps} from '../../lib/ssh-identity'
import {fetchStatusSections, resolveStatusHost} from '../../lib/status-ssh'
import {composeObservation, observe, servicesFact} from '../../status/collect'
import {declaredObservation} from '../../status/declared'
import {EXPECTED_SERVICES, missingServiceRows} from '../../status/expected-services'
import {validateDashboardHost} from './host'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const COMPOSE_PROJECT_DIR = '/opt/dashboard'

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ComposePsEntry {
  Name: string
  State: string
  Health: string
}

export type HealthStatus = 'healthy' | 'unhealthy' | 'starting' | 'n-a'

export interface ServiceRow {
  service: string
  state: string
  health: HealthStatus
}

export interface DashboardStatusResult {
  ok: boolean
  services: ServiceRow[]
  error?: string
  /** The status tier could not read the host: why, and what to do. The static path never sets it. */
  unavailable?: {reason: string; remediation: string}
}

export type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
}

// ─── Pure helpers ─────────────────────────────────────────────────────────────

export function parseComposePsOutput(stdoutText: string): ComposePsEntry[] {
  const trimmed = stdoutText.trim()
  if (trimmed.length === 0) return []

  // Legacy compose may emit a single JSON array; current versions emit NDJSON.
  if (trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed)
    return Array.isArray(parsed) ? (parsed as ComposePsEntry[]) : []
  }

  // NDJSON: one JSON object per non-empty line.
  return trimmed
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line) as ComposePsEntry)
}

function normalizeHealth(raw: string): HealthStatus {
  if (raw === 'healthy' || raw === 'unhealthy' || raw === 'starting') {
    return raw
  }

  return 'n-a'
}

export function parseComposePs(entries: ComposePsEntry[]): ServiceRow[] {
  return entries.map(entry => ({
    service: entry.Name,
    state: entry.State,
    health: normalizeHealth(entry.Health),
  }))
}

export function isAllRunning(rows: ServiceRow[]): boolean {
  return rows.every(row => row.state === 'running' && (row.health === 'healthy' || row.health === 'n-a'))
}

/** The listed containers plus a `missing` row for each expected service with none. */
function composeResult(entries: ComposePsEntry[]): DashboardStatusResult {
  const services = [...parseComposePs(entries), ...missingServiceRows(entries, EXPECTED_SERVICES.dashboard)]
  return {ok: isAllRunning(services), services}
}

// ─── SSH-backed status fetch ──────────────────────────────────────────────────

function defaultSpawn(
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
): ReturnType<SpawnFn> {
  return Bun.spawn(cmd, opts) as ReturnType<SpawnFn>
}

export async function getDashboardComposeStatus(
  host: string,
  spawn: SpawnFn = defaultSpawn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<DashboardStatusResult> {
  validateDashboardHost(host)

  // The host's certificate flag: on, the status script runs once as infra-status; off (or Actions), the static path below.
  const fetched = await fetchStatusSections('dashboard', host, {spawn, signal, access})
  if (fetched.kind === 'unavailable') {
    return {
      ok: false,
      services: [],
      error: fetched.remediation,
      unavailable: {reason: fetched.reason, remediation: fetched.remediation},
    }
  }
  if (fetched.kind === 'sections') {
    const section = fetched.sections.get('compose')
    if (section === undefined || section.exitCode !== 0) {
      return {ok: false, services: [], error: `SSH command failed (exit ${section?.exitCode ?? 1}): unknown error`}
    }
    let sectionEntries: ComposePsEntry[]
    try {
      sectionEntries = parseComposePsOutput(section.stdout)
    } catch {
      return {
        ok: false,
        services: [],
        error: `Failed to parse docker compose ps output: ${redactHost(section.stdout.slice(0, 200), host)}`,
      }
    }
    return composeResult(sectionEntries)
  }

  const knownHostsArgs = buildKnownHostsArgs()
  const {args: identityArgs, cleanup} = buildIdentityArgs(process.env.DASHBOARD_SSH_KEY)

  const sshCmd = [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=yes',
    ...knownHostsArgs,
    ...identityArgs,
    `root@${host}`,
    `docker compose --project-directory ${COMPOSE_PROJECT_DIR} ps --format json`,
  ]

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    ...(process.env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK} : {}),
  }

  let stdoutText: string
  let stderrText: string
  let exitCode: number

  try {
    const child = spawn(sshCmd, {env, stdout: 'pipe', stderr: 'pipe', ...(signal === undefined ? {} : {signal})})
    ;[stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
  } finally {
    cleanup()
  }

  if (exitCode !== 0) {
    return {
      ok: false,
      services: [],
      error: `SSH command failed (exit ${exitCode}): ${redactHost(stderrText.trim(), host) || 'unknown error'}`,
    }
  }

  let entries: ComposePsEntry[]

  try {
    entries = parseComposePsOutput(stdoutText)
  } catch {
    return {
      ok: false,
      services: [],
      error: `Failed to parse docker compose ps output: ${redactHost(stdoutText.slice(0, 200), host)}`,
    }
  }

  return composeResult(entries)
}

// ─── Unified status aggregator export ────────────────────────────────────────

export async function getDashboardStatusSummary(
  host: string,
  spawn?: SpawnFn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<AppCollection> {
  const result = await getDashboardComposeStatus(host, spawn, signal, access)

  if (result.unavailable !== undefined) {
    const {reason, remediation} = result.unavailable
    return {
      observations: [observe(declaredObservation('dashboard', 'compose-services'), 'unknown', {detail: {reason}})],
      facts: {services: [], statusAccess: {reason, remediation}},
    }
  }

  return {
    observations: [composeObservation(declaredObservation('dashboard', 'compose-services'), result)],
    facts: {services: servicesFact(result.services)},
  }
}

// ─── Action (exported for direct testing) ────────────────────────────────────

export async function dashboardStatusAction(
  options: {key?: string | undefined},
  ctx: ActionCtx,
  spawn?: SpawnFn,
  access?: SshAccessDeps,
): Promise<void> {
  const hostEnvKey = options.key ?? 'DASHBOARD_DOMAIN'
  const resolved = await resolveStatusHost('dashboard', hostEnvKey, process.env[hostEnvKey], access)
  const host = resolved.host

  if (!host) {
    ctx.console.error(
      resolved.message ??
        'Dashboard host not set. Export DASHBOARD_DOMAIN or pass --key <env-name> pointing to a set variable.',
    )
    ctx.process.exit(1)
    return
  }

  ctx.console.log('Dashboard status')
  ctx.console.log('')

  let result: DashboardStatusResult

  try {
    result = await getDashboardComposeStatus(host, spawn, undefined, access)
  } catch (error) {
    ctx.console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
    ctx.process.exit(1)
    return
  }

  if (result.services.length === 0) {
    const msg = result.error ?? 'No services reported by docker compose ps'
    ctx.console.error(`Error: ${msg}`)
    ctx.process.exit(1)
    return
  }

  ctx.console.log('Service          State      Health')
  ctx.console.log('─────────────────────────────────────')

  for (const row of result.services) {
    const svc = row.service.padEnd(16)
    const state = row.state.padEnd(10)
    ctx.console.log(`${svc} ${state} ${row.health}`)
  }

  ctx.console.log('')

  if (result.ok) {
    ctx.console.log('Status: OK')
  } else {
    ctx.console.log('Status: DEGRADED (one or more services not running)')
    ctx.process.exit(1)
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerDashboardStatus(cli: ReturnType<typeof goke>): void {
  cli
    .command('dashboard status', 'Show operational health of the dashboard deployment via docker compose ps.')
    .option(
      '--key [key]',
      z
        .string()
        .optional()
        .describe('Environment variable name holding the SSH host. Falls back to DASHBOARD_DOMAIN when omitted.'),
    )
    .action((options, ctx) => dashboardStatusAction(options, ctx))
}
