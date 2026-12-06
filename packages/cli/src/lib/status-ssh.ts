import type {SectionOutput} from '@marcusrbrown/infra-shared/server/status-script'

import type {CertApp} from './cert-hosts'
import type {SshAccessDeps, SshAccessFailure} from './ssh-identity'

import {parseStatusSections} from '@marcusrbrown/infra-shared/server/status-script'

import {consumerFor} from './access-mode'
import {CERT_HOSTS, certHostEnabled, statusHostTypeFor} from './cert-hosts'
import {buildKnownHostsArgs} from './known-hosts'
import {openSshAccess, statusOnlyMessage} from './ssh-identity'
import {openSession} from './vault/client'
import {readHosts} from './vault/secrets'

/**
 * The status tier's SSH read. Every status command asks this for its host's output, and it answers one of three ways:
 *
 * - `static`: the host's flag is off (or this is GitHub Actions). The caller keeps its own static-key path, unchanged.
 * - `sections`: the host's status script ran over one connection as `infra-status`, and these are its sections.
 * - `unavailable`: the status tier could not read the host. The caller reports `unknown` with this remediation.
 *
 * A status command makes one connection, authenticated by a certificate signed with the status token alone: no prompt,
 * no operator session, no secret. sshd runs the status script whatever the client sends; the one word sent here
 * (`status`) carries no meaning. Stderr is never returned: it can quote the host name.
 */

export interface StatusSpawnOptions {
  env: Record<string, string>
  stdout: 'pipe'
  stderr: 'pipe'
  signal?: AbortSignal
}

export type StatusSpawn = (
  cmd: string[],
  options: StatusSpawnOptions,
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
  /** Ends the process. A real `Bun.spawn` child has it; the abort signal already does the same for one. */
  kill?: () => void
}

/** The most one status connection may take, from spawn to the last byte. The caller's own signal can only shorten it. */
export const STATUS_SSH_DEADLINE_MS = 20_000

export interface StatusSshDeps {
  spawn?: StatusSpawn | undefined
  signal?: AbortSignal | undefined
  access?: SshAccessDeps | undefined
  /** Test seam for the deadline. Default `STATUS_SSH_DEADLINE_MS`. */
  deadlineMs?: number | undefined
}

/** Slug-shaped, so it can sit in an observation's `detail.reason`. */
export type StatusUnavailableReason =
  | 'status-token-missing'
  | 'status-token-expired'
  | 'status-token-unusable'
  | 'status-token-refused'
  | 'store-unreachable'
  | 'status-cert-refused'
  | 'status-unreadable'
  | 'status-timeout'
  | 'status-only'
  | 'status-connection-failed'
  | 'status-access'

export type StatusFetch =
  | {kind: 'static'}
  | {kind: 'sections'; sections: Map<string, SectionOutput>; warning?: string | undefined}
  | {kind: 'unavailable'; reason: StatusUnavailableReason; remediation: string}

/** What ssh exits with when it could not connect or authenticate. */
const SSH_FAILURE = 255

const CERT_REFUSED =
  'The host did not accept the status certificate, or could not be reached. Check `infra vault status`; if the store is up, the host may not trust the infra SSH CA yet.'
const TIMED_OUT =
  'The status connection did not finish in time and was stopped. The host may be down or stalled; check it with `infra <app> status` from a terminal.'
const CONNECTION_FAILED =
  'The status connection could not be run or read. Check that `ssh` is installed and the host is reachable.'
const UNREADABLE =
  "The host's status script gave output this CLI cannot read. Re-apply the CA trust for this host so its status script is current."

const ACCESS_REASONS: Partial<Record<SshAccessFailure, StatusUnavailableReason>> = {
  'no-status-token': 'status-token-missing',
  'status-token-expired': 'status-token-expired',
  'status-token-unusable': 'status-token-unusable',
  'origin-mismatch': 'status-token-unusable',
  'status-only': 'status-only',
  denied: 'status-token-refused',
  unreachable: 'store-unreachable',
}

function defaultSpawn(cmd: string[], options: StatusSpawnOptions): ReturnType<StatusSpawn> {
  return Bun.spawn(cmd, options) as ReturnType<StatusSpawn>
}

export async function fetchStatusSections(app: CertApp, host: string, deps: StatusSshDeps = {}): Promise<StatusFetch> {
  const opened = await openSshAccess({app, tier: 'status', command: `${app} status`}, deps.access)
  if (!opened.ok) {
    return {kind: 'unavailable', reason: ACCESS_REASONS[opened.reason] ?? 'status-access', remediation: opened.message}
  }
  const {access} = opened
  if (access.mode === 'static') {
    access.cleanup()
    return {kind: 'static'}
  }

  const argv = [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    ...buildKnownHostsArgs(),
    ...access.args,
    `${access.user}@${host}`,
    'status',
  ]
  // The deadline covers the whole connection and combines with the caller's signal. The abort kills the child; the race
  // makes the wait end even for a child (or a stream) that ignores the abort.
  const controller = new AbortController()
  const signal = deps.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, deps.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve('expired')
    }, deps.deadlineMs ?? STATUS_SSH_DEADLINE_MS)
    signal.addEventListener('abort', () => resolve('expired'), {once: true})
  })

  try {
    let child: ReturnType<StatusSpawn> | undefined
    const read = async (): Promise<{stdout: string; exitCode: number}> => {
      child = (deps.spawn ?? defaultSpawn)(argv, {env: access.env, stdout: 'pipe', stderr: 'pipe', signal})
      const [stdout, , exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return {stdout, exitCode}
    }
    const pending = read()
    // A late failure of an abandoned read must not surface as an unhandled rejection.
    pending.catch(() => undefined)
    let outcome: Awaited<typeof pending> | 'expired'
    try {
      outcome = await Promise.race([pending, expired])
    } catch {
      // A failed read says nothing about the child: it may still be running. End it before the key is removed.
      controller.abort()
      try {
        child?.kill?.()
      } catch {
        // Already gone.
      }
      return {kind: 'unavailable', reason: 'status-connection-failed', remediation: CONNECTION_FAILED}
    }
    if (outcome === 'expired') {
      try {
        child?.kill?.()
      } catch {
        // Already gone.
      }
      return {kind: 'unavailable', reason: 'status-timeout', remediation: TIMED_OUT}
    }
    const {stdout, exitCode} = outcome
    if (exitCode === SSH_FAILURE) return {kind: 'unavailable', reason: 'status-cert-refused', remediation: CERT_REFUSED}
    if (exitCode !== 0) return {kind: 'unavailable', reason: 'status-unreadable', remediation: UNREADABLE}
    const parsed = parseStatusSections(stdout, statusHostTypeFor(app))
    if (!parsed.ok) return {kind: 'unavailable', reason: 'status-unreadable', remediation: UNREADABLE}
    return {kind: 'sections', sections: parsed.sections, warning: access.warning}
  } finally {
    clearTimeout(timer)
    access.cleanup()
  }
}

// ─── Host lookup ──────────────────────────────────────────────────────────────

/**
 * The MCP server's answer for a host that is not on certificate SSH yet, or `undefined` when the call may go on. A status
 * command asks it before it looks at the host variable: an unset variable is the same answer as a set one, so "host not
 * set" must not hide it. A direct call is never refused here.
 */
export function statusOnlyRefusal(app: CertApp, access?: SshAccessDeps): string | undefined {
  if (access?.mode !== 'status-only' || certHostEnabled(app, access.flags ?? CERT_HOSTS)) return undefined
  return statusOnlyMessage({app, tier: 'status', command: `${app} status`}, 'has not moved to certificate SSH')
}

/**
 * The host a status command talks to. An env value always wins. Without one, a host whose certificate flag is on asks the
 * store: `config/hosts` holds the public names, and the status token can read exactly that. A host whose flag is off is
 * env only, as it always was. The MCP server has no `.env`, so for it this lookup is the only source.
 *
 * It never throws. `message` says why there is no host, when the lookup was tried and failed.
 */
export async function resolveStatusHost(
  app: CertApp,
  envKey: string,
  envValue: string | undefined,
  access?: SshAccessDeps,
): Promise<{host: string | undefined; message?: string}> {
  if (envValue !== undefined && envValue !== '') return {host: envValue}
  // No value: say what the MCP server would say for a host it cannot reach, not "host not set".
  const refusal = statusOnlyRefusal(app, access)
  if (refusal !== undefined) return {host: undefined, message: refusal}
  if (!certHostEnabled(app, access?.flags ?? CERT_HOSTS)) return {host: undefined}

  const env = access?.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true') return {host: undefined}
  const opened = await openSession(
    {tier: 'status', command: `${app} status`, consumer: consumerFor(access?.mode)},
    {...access?.client, env: access?.client?.env ?? env},
  )
  if (!opened.ok) return {host: undefined, message: opened.message}
  if (opened.session.kind !== 'store') return {host: undefined}
  const hosts = await readHosts(opened.session.api)
  if (!hosts.ok) {
    return {
      host: undefined,
      message: `Could not read config/hosts from the store (${hosts.reason}), so the ${envKey} address is unknown. Check \`infra vault status\`, or set ${envKey}.`,
    }
  }
  return {host: hosts.values[envKey]}
}
