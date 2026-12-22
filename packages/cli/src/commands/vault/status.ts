import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'

import {
  classifyFailedUnits,
  classifySnapshotMarker,
  VAULT_FAILED_UNITS_PATH,
  VAULT_SNAPSHOT_MARKER_PATH,
  VAULT_SNAPSHOT_MAX_AGE_MS,
} from '@marcusrbrown/infra-shared/status/vault-snapshot-marker'
import {z} from 'zod'

import {resolveVaultOrigin} from './host'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * Minimal fetch signature. A structural type rather than `typeof globalThis.fetch`, which carries a `preconnect`
 * property Bun adds.
 */
export type FetchFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>

export type VaultState = 'unsealed' | 'sealed' | 'uninitialized' | 'unreachable' | 'unknown'

/**
 * - `writable`: an unauthenticated request was audited and answered 403, so the audit device took the record.
 * - `blocked`: that request failed with a server error. OpenBao refuses every request while no audit device can write.
 * - `unknown`: the probe got an answer that proves neither.
 * - `not-checked`: the store is not unsealed, so its audit device is not loaded.
 */
export type AuditState = 'writable' | 'blocked' | 'unknown' | 'not-checked'

export interface VaultStatus {
  state: VaultState
  audit: AuditState
}

/**
 * The last successful Raft snapshot, from the public freshness marker. The marker is served by Caddy whatever the store's
 * seal state, so the age is known while the store is sealed.
 * - `fresh` / `stale`: the marker holds one timestamp, within or beyond the shared threshold.
 * - `missing`: the route answered 404, so no snapshot has ever succeeded or the file is gone.
 * - `unreadable`: no answer, another status, or a body that is not exactly one plausible timestamp.
 */
export type SnapshotAge =
  {state: 'fresh' | 'stale'; at: string; ageHours: number} | {state: 'missing'} | {state: 'unreadable'}

/**
 * How many systemd units have failed on the host, from the public count beside the marker. Only `none` is fine: the
 * others are failures or unknowns, and an unknown never carries a count.
 */
export type FailedUnits =
  | {state: 'none' | 'failed'; count: number; at: string}
  | {state: 'stale'; at: string}
  | {state: 'missing'}
  | {state: 'unreadable'}

export interface StatusDeps {
  env?: Record<string, string | undefined>
  fetch?: FetchFn
  timeoutMs?: number
  now?: () => Date
}

const PROBE_TIMEOUT_MS = 10_000

/**
 * The store's state from one `sys/seal-status` answer: its HTTP status and parsed JSON body (`undefined` when the body
 * could not be read). Claims sealed or unsealed only from an `initialized` and a `sealed` that are both booleans, and
 * checks `initialized` first, because an uninitialised store also reports sealed. The status probe shares this.
 */
export function classifySealResponse(status: number, body: unknown): VaultState {
  if (status === 502 || status === 503 || status === 504) return 'unreachable'
  if (status !== 200) return 'unknown'
  if (typeof body !== 'object' || body === null) return 'unknown'

  const {initialized, sealed} = body as {initialized?: unknown; sealed?: unknown}
  if (typeof initialized !== 'boolean' || typeof sealed !== 'boolean') return 'unknown'
  if (!initialized) return 'uninitialized'
  return sealed ? 'sealed' : 'unsealed'
}

async function get(fetchFn: FetchFn, url: string, timeoutMs: number): Promise<Response | undefined> {
  try {
    return await fetchFn(url, {method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'manual'})
  } catch {
    return undefined
  }
}

/**
 * Reads the store with plain HTTPS GETs and no credential: `sys/seal-status` for the state, and, when unsealed, one
 * unauthenticated request to a protected path for the audit device.
 *
 * ASSUMPTION, to be confirmed against a live store: OpenBao audits a request even when its token is missing, so with a
 * working audit device the probe is answered 403 (`permission denied`), and with none able to write it is refused
 * with a server error. `sys/health` and `sys/seal-status` never reach the audit broker, so they cannot tell.
 */
export async function readVaultStatus(origin: string, deps: StatusDeps = {}): Promise<VaultStatus> {
  const fetchFn = deps.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS

  const response = await get(fetchFn, `${origin}/v1/sys/seal-status`, timeoutMs)
  if (response === undefined) return {state: 'unreachable', audit: 'not-checked'}

  let body: unknown
  if (response.status === 200) {
    try {
      body = await response.json()
    } catch {
      body = undefined
    }
  }
  const state = classifySealResponse(response.status, body)
  if (state !== 'unsealed') return {state, audit: 'not-checked'}

  const probe = await get(fetchFn, `${origin}/v1/sys/mounts`, timeoutMs)
  if (probe === undefined) return {state: 'unsealed', audit: 'unknown'}
  if (probe.status === 403) return {state: 'unsealed', audit: 'writable'}
  if (probe.status >= 500) return {state: 'unsealed', audit: 'blocked'}
  return {state: 'unsealed', audit: 'unknown'}
}

/** One unauthenticated GET of a public one-line file on the store's site. */
async function readPublicFile(
  url: string,
  deps: StatusDeps,
): Promise<{body: string} | {state: 'missing' | 'unreadable'}> {
  const fetchFn = deps.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const response = await get(fetchFn, url, deps.timeoutMs ?? PROBE_TIMEOUT_MS)
  if (response === undefined) return {state: 'unreadable'}
  if (response.status === 404) return {state: 'missing'}
  if (response.status !== 200) return {state: 'unreadable'}

  try {
    return {body: await response.text()}
  } catch {
    return {state: 'unreadable'}
  }
}

export async function readFailedUnits(origin: string, deps: StatusDeps = {}): Promise<FailedUnits> {
  const file = await readPublicFile(`${origin}${VAULT_FAILED_UNITS_PATH}`, deps)
  if (!('body' in file)) return file
  const verdict = classifyFailedUnits(file.body, (deps.now ?? (() => new Date()))())
  if (verdict.status === 'invalid') return {state: 'unreadable'}
  if (verdict.status === 'stale') return {state: 'stale', at: verdict.at}
  return {state: verdict.count === 0 ? 'none' : 'failed', count: verdict.count, at: verdict.at}
}

/** Reads the marker with one unauthenticated GET. */
export async function readSnapshotAge(origin: string, deps: StatusDeps = {}): Promise<SnapshotAge> {
  const file = await readPublicFile(`${origin}${VAULT_SNAPSHOT_MARKER_PATH}`, deps)
  if (!('body' in file)) return file
  const now = (deps.now ?? (() => new Date()))()
  const verdict = classifySnapshotMarker(file.body, now)
  if (verdict.status === 'invalid') return {state: 'unreadable'}
  const ageHours = Math.max(0, Math.floor((now.getTime() - Date.parse(verdict.at)) / 3_600_000))
  return {state: verdict.status, at: verdict.at, ageHours}
}

const SNAPSHOT_REMEDIATION: Partial<Record<SnapshotAge['state'], string>> = {
  stale:
    'The last Raft snapshot is older than the threshold. On the host, check `systemctl status vault-raft-snapshot.timer` and `journalctl -u vault-raft-snapshot`; if the token is the cause, run `infra vault snapshot-token`.',
  missing:
    'The marker is missing: no snapshot has succeeded, or the route is down. Check the timer on the host, and run `infra vault snapshot-token` if no token is installed.',
  unreadable: 'The snapshot marker did not answer as one timestamp. Check Caddy and the marker file on the host.',
}

const REMEDIATION: Record<VaultState, string> = {
  unsealed: '',
  sealed: 'The store is sealed. Unseal it with `infra vault unseal` (the share is in the offline kit).',
  uninitialized:
    'The store has not been initialised. Provisioning initialises it before 443 opens, so a reachable store in this state means provisioning did not finish: see apps/vault/AGENTS.md.',
  unreachable:
    'The store did not answer. Check the droplet, the cloud firewall (443 opens after init), Caddy and the DNS record.',
  unknown: 'The address answered, but not as OpenBao. Check what is serving it.',
}

const AUDIT_REMEDIATION: Partial<Record<AuditState, string>> = {
  blocked:
    'The audit device cannot write, and OpenBao refuses requests while that is so. Check the volume and the audit directory on the host (break-glass SSH uses the kit key).',
  unknown: 'The audit probe could not tell whether the audit device writes.',
}

export function isVaultUsable(status: VaultStatus): boolean {
  return status.state === 'unsealed' && status.audit === 'writable'
}

function describeSnapshot(snapshot: SnapshotAge): string {
  switch (snapshot.state) {
    case 'fresh':
      return `fresh, ${snapshot.ageHours} h old (${snapshot.at})`
    case 'stale':
      return `STALE, ${snapshot.ageHours} h old (${snapshot.at})`
    default:
      return snapshot.state
  }
}

function describeFailedUnits(failed: FailedUnits): string {
  switch (failed.state) {
    case 'none':
      return `0 (counted ${failed.at})`
    case 'failed':
      return `WARNING, ${failed.count} (counted ${failed.at}). List them: infra ssh vault -- systemctl --failed`
    case 'stale':
      return `unknown, the last count is older than ${VAULT_SNAPSHOT_MAX_AGE_MS / 3_600_000} h (counted ${failed.at})`
    case 'unreadable':
      return `unknown, ${VAULT_FAILED_UNITS_PATH} did not answer as a count`
    case 'missing':
      return 'unknown, no count is served: the host is not updated, or the snapshot timer has not run since'
  }
}

export async function vaultStatusAction(
  options: {json?: boolean | undefined},
  ctx: ActionCtx,
  deps: StatusDeps = {},
): Promise<void> {
  let origin: string
  try {
    origin = resolveVaultOrigin(deps.env ?? process.env)
  } catch (error) {
    ctx.console.error(error instanceof Error ? error.message : String(error))
    ctx.process.exit(1)
    return
  }

  const [status, snapshot, failedUnits] = await Promise.all([
    readVaultStatus(origin, deps),
    readSnapshotAge(origin, deps),
    readFailedUnits(origin, deps),
  ])
  // A failed or unknown count degrades the status as a stale snapshot does.
  const usable = isVaultUsable(status) && snapshot.state === 'fresh' && failedUnits.state === 'none'

  if (options.json === true) {
    ctx.console.log(JSON.stringify({ok: usable, state: status.state, audit: status.audit, snapshot, failedUnits}))
    if (!usable) ctx.process.exit(1)
    return
  }

  ctx.console.log('Vault status')
  ctx.console.log('')
  ctx.console.log(`Store: ${status.state}`)
  ctx.console.log(`Audit: ${status.audit}`)
  ctx.console.log(`Snapshot: ${describeSnapshot(snapshot)}`)
  ctx.console.log(`Failed units: ${describeFailedUnits(failedUnits)}`)
  ctx.console.log('')

  if (usable) {
    ctx.console.log('Status: OK')
    return
  }

  for (const line of [
    REMEDIATION[status.state],
    AUDIT_REMEDIATION[status.audit],
    SNAPSHOT_REMEDIATION[snapshot.state],
  ]) {
    if (line) ctx.console.error(line)
  }
  ctx.console.log('Status: DEGRADED')
  ctx.process.exit(1)
}

export function registerVaultStatus(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault status',
      'Show whether the secret store is reachable, sealed or unsealed, whether its audit device writes, how old its last Raft snapshot is (from the public freshness marker, also while sealed), and how many systemd units have failed on its host. Reads over public HTTPS and needs no token.',
    )
    .option('--json', z.boolean().describe('Output one JSON object with ok, state, audit, snapshot and failedUnits.'))
    .example('# Check the store')
    .example('infra vault status')
    .action((options, ctx) => vaultStatusAction(options, ctx))
}
