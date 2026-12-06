import type {AppCollection} from '../../status/collect'

import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {redactHost} from '../../lib/redact'
import {buildIdentityArgs, type SshAccessDeps} from '../../lib/ssh-identity'
import {fetchStatusSections} from '../../lib/status-ssh'
import {observe} from '../../status/collect'
import {declaredObservation} from '../../status/declared'
import {validateVpnHost} from './host'

declare const process: {
  env: Record<string, string | undefined>
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WgShowResult {
  interfaceUp: boolean
  serverPublicKey?: string
  peerCount: number
}

export type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
}

/** What ssh itself exits with when it could not connect or authenticate. */
const SSH_FAILURE_EXIT_CODE = 255

// ─── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * Parse `wg show wg0` output into a structured result.
 *
 * Pure function — no IO.
 */
export function parseWgShowOutput(output: string): WgShowResult {
  const trimmed = output.trim()

  if (!trimmed || !trimmed.includes('interface:')) {
    return {interfaceUp: false, peerCount: 0}
  }

  // Extract server public key from "  public key: <key>" line
  // Use a possessive-style pattern to avoid backtracking: match leading spaces,
  // then the literal label, then capture the key (non-space chars).
  const pubKeyMatch = /^ +public key: +(\S+)/m.exec(trimmed)
  const serverPublicKey = pubKeyMatch?.[1]?.trim()

  // Count peer blocks
  const peerCount = (trimmed.match(/^peer:/gm) ?? []).length

  return {
    interfaceUp: true,
    serverPublicKey,
    peerCount,
  }
}

/**
 * Reads the status script's wg summary: `interface: wg0`, the server's `public key:` line and `peer-count: N`. The
 * status tier never receives a peer's key, endpoint or tunnel address.
 */
export function parseWgStatusSummary(output: string): WgShowResult {
  const trimmed = output.trim()
  if (!trimmed.includes('interface:')) return {interfaceUp: false, peerCount: 0}
  const serverPublicKey = /^ +public key: +(\S+)/m.exec(trimmed)?.[1]?.trim()
  const count = /^peer-count: (\d{1,6})$/m.exec(trimmed)?.[1]
  return {interfaceUp: true, serverPublicKey, peerCount: count === undefined ? 0 : Number(count)}
}

// ─── SSH-backed status fetch ──────────────────────────────────────────────────

function defaultSpawn(
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
): ReturnType<SpawnFn> {
  return Bun.spawn(cmd, opts) as ReturnType<SpawnFn>
}

export interface VpnStatusResult {
  ok: boolean
  wgShow?: WgShowResult
  error?: string
  /** Exit code of the SSH command when it ran and failed; 255 is SSH itself failing. */
  exitCode?: number
  /** The status tier could not read the host: why, and what to do. The static path never sets it. */
  unavailable?: {reason: string; remediation: string}
}

/**
 * Fetch VPN status via SSH + `wg show wg0`.
 *
 * SSH-only — never calls the Lightsail/AWS API.
 * Validates host before constructing any SSH argv.
 */
export async function getVpnWgStatus(
  host: string,
  spawn: SpawnFn = defaultSpawn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<VpnStatusResult> {
  validateVpnHost(host)

  // The host's certificate flag: on, the status script runs once as infra-status; off (or Actions), the static path below.
  const fetched = await fetchStatusSections('vpn', host, {spawn, signal, access})
  if (fetched.kind === 'unavailable') {
    return {
      ok: false,
      error: fetched.remediation,
      exitCode: SSH_FAILURE_EXIT_CODE,
      unavailable: {reason: fetched.reason, remediation: fetched.remediation},
    }
  }
  if (fetched.kind === 'sections') {
    const section = fetched.sections.get('wg')
    if (section === undefined || section.exitCode !== 0) {
      return {ok: false, error: `wg show failed (exit ${section?.exitCode ?? 1})`, exitCode: section?.exitCode ?? 1}
    }
    const wgShow = parseWgStatusSummary(section.stdout)
    return {ok: wgShow.interfaceUp, wgShow}
  }

  const knownHostsArgs = buildKnownHostsArgs()
  const {args: identityArgs, cleanup} = buildIdentityArgs(process.env.VPN_SSH_KEY)

  const sshCmd = [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    ...knownHostsArgs,
    ...identityArgs,
    `ubuntu@${host}`,
    'sudo wg show wg0',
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
      error: `SSH command failed (exit ${exitCode}): ${redacted}`,
      exitCode,
    }
  }

  const wgShow = parseWgShowOutput(stdoutText)

  return {ok: wgShow.interfaceUp, wgShow}
}

// ─── Unified status aggregator export ────────────────────────────────────────

/**
 * Get the VPN's WireGuard observation and facts for the unified status command.
 *
 * SSH + `wg show` only — never calls the Lightsail/AWS API.
 * The MCP runtime needs no AWS credentials to call this function.
 * SSH exit 255 is `unknown` (the interface could not be observed). Any other nonzero exit from
 * `sudo wg show wg0`, or output without an interface, means SSH worked and wg0 is down: `fail`.
 *
 * @param host - The VPN box hostname or IP (validated before SSH).
 * @param spawn - Injectable spawn function (defaults to Bun.spawn).
 */
export async function getVpnStatusSummary(
  host: string,
  spawn?: SpawnFn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<AppCollection> {
  const result = await getVpnWgStatus(host, spawn, signal, access)
  const spec = declaredObservation('vpn', 'wireguard-interface')

  if (result.unavailable !== undefined) {
    const {reason, remediation} = result.unavailable
    return {observations: [observe(spec, 'unknown', {detail: {reason}})], facts: {statusAccess: {reason, remediation}}}
  }

  if (result.exitCode === SSH_FAILURE_EXIT_CODE) {
    return {observations: [observe(spec, 'unknown', {detail: {reason: 'ssh-failed'}})], facts: {}}
  }

  if (!result.ok || !result.wgShow) {
    return {observations: [observe(spec, 'fail', {detail: {reason: 'interface-down'}})], facts: {}}
  }

  return {
    observations: [observe(spec, 'pass')],
    facts: {peerCount: result.wgShow.peerCount, serverPublicKey: result.wgShow.serverPublicKey ?? null},
  }
}
