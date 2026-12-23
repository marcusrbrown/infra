import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {AppCollection} from '../../status/collect'
import type {Observation} from '../../status/observation'
import {z} from 'zod'

import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {redactHost} from '../../lib/redact'
import {buildIdentityArgs, type SshAccessDeps} from '../../lib/ssh-identity'
import {fetchStatusSections, resolveStatusHost, type StatusFetch} from '../../lib/status-ssh'
import {composeObservation, observe, servicesFact} from '../../status/collect'
import {declaredObservation} from '../../status/declared'
import {gatewayServiceExpectation, missingServiceRows} from '../../status/expected-services'
// ─── Minimal ctx interface (subset of GokeExecutionContext used by this action) ─
import {validateGatewayHost} from './host'
import {
  buildWorkspaceProbeScript,
  COMPOSE_PROJECT_DIR,
  formatWorkspaceMemory,
  parseWorkspaceProbeOutput,
  unknownWorkspace,
  type WorkspaceMemoryStatus,
} from './workspace-memory'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

/** One timeout bounds the whole extra workspace SSH call so a hung probe can't stall `gateway status`. */
export const WORKSPACE_PROBE_TIMEOUT_MS = 10_000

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

export interface GatewayStatusResult {
  ok: boolean
  services: ServiceRow[]
  error?: string
  /** Optional services with no listed container. They do not affect `ok`. */
  optionalAbsent?: string[]
}

export type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
  kill?: () => void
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
    // `n-a` means the service has no healthcheck (caddy).
    health: normalizeHealth(entry.Health),
  }))
}

/** Why a row keeps the status from OK, or nothing. The health rule is the one umami, dashboard and traces apply. */
function problemWith(row: ServiceRow): string | undefined {
  if (row.state === 'missing') return 'missing or stopped'
  if (row.state !== 'running') return 'not running'
  return row.health === 'unhealthy' || row.health === 'starting' ? row.health : undefined
}

export function isAllRunning(rows: ServiceRow[]): boolean {
  return rows.every(row => problemWith(row) === undefined)
}

/** Each problem once, with the services that have it: `missing or stopped: workspace; unhealthy: a, b`. */
function describeProblems(rows: ServiceRow[]): string {
  const services = new Map<string, string[]>()
  for (const row of rows) {
    const problem = problemWith(row)
    if (problem !== undefined) services.set(problem, [...(services.get(problem) ?? []), row.service])
  }
  return [...services].map(([problem, names]) => `${problem}: ${names.join(', ')}`).join('; ')
}

/** The listed containers plus a `missing` row for each required service with none. */
function composeResult(entries: ComposePsEntry[]): GatewayStatusResult {
  const {required, optionalAbsent} = gatewayServiceExpectation(entries)
  const services = [...parseComposePs(entries), ...missingServiceRows(entries, required)]
  return {ok: isAllRunning(services), services, optionalAbsent}
}

// ─── SSH-backed status fetch ──────────────────────────────────────────────────

function defaultSpawn(
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
): ReturnType<SpawnFn> {
  return Bun.spawn(cmd, opts) as ReturnType<SpawnFn>
}

async function staticComposeStatus(host: string, spawn: SpawnFn, signal?: AbortSignal): Promise<GatewayStatusResult> {
  const knownHostsArgs = buildKnownHostsArgs()
  const {args: identityArgs, cleanup} = buildIdentityArgs(process.env.GATEWAY_SSH_KEY)

  const sshCmd = [
    'ssh',
    '-o',
    'BatchMode=yes',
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
    const redacted = redactHost(stderrText.trim(), host) || 'unknown error'
    return {
      ok: false,
      services: [],
      error: `SSH command failed (exit ${exitCode}): ${redacted}`,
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

/**
 * Second SSH call: workspace memory, cgroup kill counters and supervisor state. Remote failures never throw;
 * a failure, timeout or unparsable section yields an `unknown` block so compose output is unaffected.
 */
async function staticWorkspaceStatus(
  host: string,
  spawn: SpawnFn,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WorkspaceMemoryStatus> {
  const knownHostsArgs = buildKnownHostsArgs()
  const {args: identityArgs, cleanup} = buildIdentityArgs(process.env.GATEWAY_SSH_KEY)

  const sshCmd = [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    ...knownHostsArgs,
    ...identityArgs,
    `root@${host}`,
    buildWorkspaceProbeScript(),
  ]

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    ...(process.env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK} : {}),
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })

  try {
    const child = spawn(sshCmd, {env, stdout: 'pipe', stderr: 'pipe', ...(signal === undefined ? {} : {signal})})
    const collected = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    // A killed child may reject the pending reads after the race is already decided.
    collected.catch(() => undefined)

    const outcome = await Promise.race([collected, timedOut])
    if (outcome === 'timeout') {
      child.kill?.()
      return unknownWorkspace(`timed out after ${Math.round(timeoutMs / 1000)}s`)
    }

    const [stdoutText, , exitCode] = outcome
    if (exitCode !== 0) return unknownWorkspace(`SSH command failed (exit ${exitCode})`)

    return parseWorkspaceProbeOutput(stdoutText)
  } catch {
    return unknownWorkspace('SSH command could not run')
  } finally {
    clearTimeout(timer)
    cleanup()
  }
}

// ─── The status tier: reads for one command ─────────────────────────────────────

/**
 * The two reads a gateway status command makes. With the host's certificate flag off they are today's two static-key
 * SSH calls, made when asked, in the same order. With it on, the status script runs once, over one connection as
 * `infra-status`, and both reads come from its sections. When the status tier cannot read the host, `unavailable` says
 * why, and both reads answer with that.
 */
interface GatewayReads {
  compose: () => Promise<GatewayStatusResult>
  workspace: () => Promise<WorkspaceMemoryStatus>
  unavailable?: {reason: string; remediation: string}
}

function composeFromSection(
  host: string,
  section: {exitCode: number; stdout: string} | undefined,
): GatewayStatusResult {
  if (section === undefined || section.exitCode !== 0) {
    return {ok: false, services: [], error: `SSH command failed (exit ${section?.exitCode ?? 1}): unknown error`}
  }
  let entries: ComposePsEntry[]
  try {
    entries = parseComposePsOutput(section.stdout)
  } catch {
    return {
      ok: false,
      services: [],
      error: `Failed to parse docker compose ps output: ${redactHost(section.stdout.slice(0, 200), host)}`,
    }
  }
  return composeResult(entries)
}

async function openGatewayReads(
  host: string,
  spawn: SpawnFn,
  workspaceTimeoutMs: number,
  signal: AbortSignal | undefined,
  access: SshAccessDeps | undefined,
): Promise<GatewayReads> {
  validateGatewayHost(host)
  const fetched: StatusFetch = await fetchStatusSections('gateway', host, {spawn, signal, access})

  if (fetched.kind === 'static') {
    return {
      compose: () => staticComposeStatus(host, spawn, signal),
      workspace: () => staticWorkspaceStatus(host, spawn, workspaceTimeoutMs, signal),
    }
  }
  if (fetched.kind === 'unavailable') {
    return {
      compose: async () => ({ok: false, services: [], error: fetched.remediation}),
      workspace: async () => unknownWorkspace(fetched.reason),
      unavailable: {reason: fetched.reason, remediation: fetched.remediation},
    }
  }
  const {sections} = fetched
  return {
    compose: async () => composeFromSection(host, sections.get('compose')),
    workspace: async () => {
      const section = sections.get('workspace')
      if (section === undefined || section.exitCode !== 0) return unknownWorkspace('status script section failed')
      return parseWorkspaceProbeOutput(section.stdout)
    },
  }
}

export async function getGatewayComposeStatus(
  host: string,
  spawn: SpawnFn = defaultSpawn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<GatewayStatusResult> {
  return (await openGatewayReads(host, spawn, WORKSPACE_PROBE_TIMEOUT_MS, signal, access)).compose()
}

export async function getGatewayWorkspaceStatus(
  host: string,
  spawn: SpawnFn = defaultSpawn,
  timeoutMs: number = WORKSPACE_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<WorkspaceMemoryStatus> {
  return (await openGatewayReads(host, spawn, timeoutMs, signal, access)).workspace()
}

// ─── Unified status aggregator export ────────────────────────────────────────

/**
 * Memory and OOM evidence from the workspace probe: `fail` on any kernel OOM kill, a supervisor that is down
 * or degraded, or a probe skipped near the limit; `unknown` when the supervisor is starting or the probe gave
 * no usable answer. The full block is in `facts.workspace`.
 */
function workspaceObservation(workspace: WorkspaceMemoryStatus): Observation {
  const spec = declaredObservation('gateway', 'workspace-memory')

  if (workspace.status === 'unknown') return observe(spec, 'unknown', {detail: {reason: 'probe-failed'}})
  if (workspace.oomKilled || workspace.oomKills > 0) return observe(spec, 'fail', {detail: {reason: 'oom-kill'}})
  switch (workspace.opencode) {
    case 'ready':
      return observe(spec, 'pass')
    case 'down':
    case 'degraded':
      return observe(spec, 'fail', {detail: {reason: `supervisor-${workspace.opencode}`}})
    case 'skipped':
      // With a limit, a skipped probe means usage was within the probe headroom of it. With no limit there is
      // nothing to be near, so the memory evidence stands.
      return workspace.limitBytes > 0 ? observe(spec, 'fail', {detail: {reason: 'near-limit'}}) : observe(spec, 'pass')
    case 'starting':
    case 'unknown':
      return observe(spec, 'unknown', {detail: {reason: `supervisor-${workspace.opencode}`}})
  }
}

export async function getGatewayStatusSummary(
  host: string,
  spawn: SpawnFn = defaultSpawn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<AppCollection> {
  const reads = await openGatewayReads(host, spawn, WORKSPACE_PROBE_TIMEOUT_MS, signal, access)
  const result = await reads.compose()
  const compose = composeObservation(declaredObservation('gateway', 'compose-services'), result)

  // The status tier could not read the host: both observations are unknown, and the remediation is a fact.
  if (reads.unavailable !== undefined) {
    const {reason, remediation} = reads.unavailable
    return {
      observations: [
        observe(declaredObservation('gateway', 'compose-services'), 'unknown', {detail: {reason}}),
        observe(declaredObservation('gateway', 'workspace-memory'), 'unknown', {detail: {reason}}),
      ],
      facts: {services: [], statusAccess: {reason, remediation}},
    }
  }

  // No services means an SSH or compose failure: there is nothing to probe.
  if (result.services.length === 0) {
    return {
      observations: [
        compose,
        observe(declaredObservation('gateway', 'workspace-memory'), 'unknown', {
          detail: {reason: 'compose-unavailable'},
        }),
      ],
      facts: {services: []},
    }
  }

  // Probe even when a service is down: the workspace itself may still be running.
  const workspace = await reads.workspace()

  return {
    observations: [compose, workspaceObservation(workspace)],
    facts: {services: servicesFact(result.services), workspace: {...workspace}},
  }
}

// ─── Action (exported for direct testing) ────────────────────────────────────

export async function gatewayStatusAction(
  options: {key?: string | undefined; json?: boolean | undefined},
  ctx: ActionCtx,
  spawn?: SpawnFn,
  workspaceTimeoutMs?: number,
  access?: SshAccessDeps,
): Promise<void> {
  const hostEnvKey = options.key ?? 'GATEWAY_HOST'
  const resolved = await resolveStatusHost('gateway', hostEnvKey, process.env[hostEnvKey], access)
  const host = resolved.host

  if (!host) {
    ctx.console.error(
      resolved.message ??
        `Gateway host not set. Export ${hostEnvKey} or pass --key <env-name> pointing to a set variable.`,
    )
    ctx.process.exit(1)
    return
  }

  const json = options.json === true

  if (!json) {
    ctx.console.log('Gateway status')
    ctx.console.log('')
  }

  const reads = await openGatewayReads(
    host,
    spawn ?? defaultSpawn,
    workspaceTimeoutMs ?? WORKSPACE_PROBE_TIMEOUT_MS,
    undefined,
    access,
  )
  const result = await reads.compose()

  if (!result.ok && result.services.length === 0) {
    ctx.console.error(`Error: ${result.error ?? 'Unknown error'}`)
    ctx.process.exit(1)
    return
  }

  if (json) {
    // Display-only: the workspace block never influences the exit code.
    const workspace = await reads.workspace()
    const {ok, services, optionalAbsent} = result
    ctx.console.log(JSON.stringify({ok, services, workspace, ...(optionalAbsent?.length ? {optionalAbsent} : {})}))
    if (!result.ok) ctx.process.exit(1)
    return
  }

  ctx.console.log('Service          State      Health')
  ctx.console.log('─────────────────────────────────────')

  for (const row of result.services) {
    const svc = row.service.padEnd(16)
    const state = row.state.padEnd(10)
    ctx.console.log(`${svc} ${state} ${row.health}`)
  }

  for (const service of result.optionalAbsent ?? []) {
    ctx.console.log(
      `${service}: not listed (optional: it runs only with announce or the operator listener, and no operator port is published)`,
    )
  }

  ctx.console.log('')

  // Display-only: the workspace block never influences the status line or the exit code below.
  const workspace = await reads.workspace()
  for (const line of formatWorkspaceMemory(workspace)) {
    ctx.console.log(line)
  }

  ctx.console.log('')

  if (result.ok) {
    ctx.console.log('Status: OK')
  } else {
    ctx.console.log(`Status: DEGRADED (${describeProblems(result.services)})`)
    ctx.process.exit(1)
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerGatewayStatus(cli: ReturnType<typeof goke>): void {
  cli
    .command('gateway status', 'Show operational health of the gateway deployment via docker compose ps.')
    .option(
      '--key [key]',
      z.string().describe('Environment variable name holding the SSH host. Falls back to GATEWAY_HOST when omitted.'),
    )
    .option(
      '--json',
      z.boolean().describe('Output a single JSON object with ok, services and the structured workspace memory status.'),
    )
    .action((options, ctx) => gatewayStatusAction(options, ctx))
}
