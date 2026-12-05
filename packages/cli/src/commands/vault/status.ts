import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'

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

export interface StatusDeps {
  env?: Record<string, string | undefined>
  fetch?: FetchFn
  timeoutMs?: number
}

const PROBE_TIMEOUT_MS = 10_000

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
  if (response.status === 502 || response.status === 503 || response.status === 504) {
    return {state: 'unreachable', audit: 'not-checked'}
  }
  if (response.status !== 200) return {state: 'unknown', audit: 'not-checked'}

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return {state: 'unknown', audit: 'not-checked'}
  }
  if (typeof body !== 'object' || body === null) return {state: 'unknown', audit: 'not-checked'}
  const {initialized, sealed} = body as {initialized?: unknown; sealed?: unknown}
  if (typeof initialized !== 'boolean' || typeof sealed !== 'boolean') return {state: 'unknown', audit: 'not-checked'}

  // An uninitialised store also reports sealed, so this comes first.
  if (!initialized) return {state: 'uninitialized', audit: 'not-checked'}
  if (sealed) return {state: 'sealed', audit: 'not-checked'}

  const probe = await get(fetchFn, `${origin}/v1/sys/mounts`, timeoutMs)
  if (probe === undefined) return {state: 'unsealed', audit: 'unknown'}
  if (probe.status === 403) return {state: 'unsealed', audit: 'writable'}
  if (probe.status >= 500) return {state: 'unsealed', audit: 'blocked'}
  return {state: 'unsealed', audit: 'unknown'}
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

  const status = await readVaultStatus(origin, deps)
  const usable = isVaultUsable(status)

  if (options.json === true) {
    ctx.console.log(JSON.stringify({ok: usable, state: status.state, audit: status.audit}))
    if (!usable) ctx.process.exit(1)
    return
  }

  ctx.console.log('Vault status')
  ctx.console.log('')
  ctx.console.log(`Store: ${status.state}`)
  ctx.console.log(`Audit: ${status.audit}`)
  ctx.console.log('')

  if (usable) {
    ctx.console.log('Status: OK')
    return
  }

  for (const line of [REMEDIATION[status.state], AUDIT_REMEDIATION[status.audit]]) {
    if (line) ctx.console.error(line)
  }
  ctx.console.log('Status: DEGRADED')
  ctx.process.exit(1)
}

export function registerVaultStatus(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault status',
      'Show whether the secret store is reachable, sealed or unsealed, and whether its audit device writes. Reads over public HTTPS and needs no token.',
    )
    .option('--json', z.boolean().describe('Output one JSON object with ok, state and audit.'))
    .example('# Check the store')
    .example('infra vault status')
    .action((options, ctx) => vaultStatusAction(options, ctx))
}
