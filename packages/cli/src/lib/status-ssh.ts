import type {SectionOutput} from '@marcusrbrown/infra-shared/server/status-script'

import type {CertApp} from './cert-hosts'
import type {SshAccess, SshAccessDeps, SshAccessFailure} from './ssh-identity'

import {parseStatusSections} from '@marcusrbrown/infra-shared/server/status-script'

import {CERT_HOSTS, certHostEnabled, statusHostTypeFor} from './cert-hosts'
import {buildKnownHostsArgs} from './known-hosts'
import {openSshAccess} from './ssh-identity'
import {openSession} from './vault/client'
import {readHosts, readSecret, VPN_ADDRESS_FIELD, VPN_ADDRESS_PATH, type SecretRead} from './vault/secrets'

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
  denied: 'status-token-refused',
  unreachable: 'store-unreachable',
}

function defaultSpawn(cmd: string[], options: StatusSpawnOptions): ReturnType<StatusSpawn> {
  return Bun.spawn(cmd, options) as ReturnType<StatusSpawn>
}

export async function fetchStatusSections(app: CertApp, host: string, deps: StatusSshDeps = {}): Promise<StatusFetch> {
  // The host pins come first: with none, nothing is signed and no key is made. A host on its static path needs none here.
  let pinArgs: string[] = []
  if (
    certHostEnabled(app, deps.access?.flags ?? CERT_HOSTS) &&
    (deps.access?.env ?? process.env).GITHUB_ACTIONS !== 'true'
  ) {
    try {
      pinArgs = buildKnownHostsArgs()
    } catch (error) {
      return {
        kind: 'unavailable',
        reason: 'status-access',
        remediation: error instanceof Error ? error.message : CONNECTION_FAILED,
      }
    }
  }
  // The deadline covers certificate preparation and the whole connection, and combines with the caller's signal. The
  // abort kills the key generator and the child, and removes the key; the race makes the wait end even for a step (a
  // signing request, a child, a stream) that ignores the abort.
  const controller = new AbortController()
  const signal = deps.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, deps.signal])
  const timedOut = (): StatusFetch => ({kind: 'unavailable', reason: 'status-timeout', remediation: TIMED_OUT})
  if (signal.aborted) return timedOut()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve('expired')
    }, deps.deadlineMs ?? STATUS_SSH_DEADLINE_MS)
    signal.addEventListener('abort', () => resolve('expired'), {once: true})
  })

  let access: SshAccess | undefined
  try {
    const opening = openSshAccess({app, tier: 'status', command: `${app} status`}, {...deps.access, signal})
    // An open abandoned at the cutoff has already removed its key; its late result is not an error.
    opening.catch(() => undefined)
    const opened = await Promise.race([opening, expired])
    if (opened === 'expired') return timedOut()
    if (!opened.ok) {
      if (opened.reason === 'cancelled') return timedOut()
      return {
        kind: 'unavailable',
        reason: ACCESS_REASONS[opened.reason] ?? 'status-access',
        remediation: opened.message,
      }
    }
    const certificate = opened.access
    access = certificate
    if (certificate.mode === 'static') return {kind: 'static'}

    const argv = [
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ConnectTimeout=10',
      ...pinArgs,
      ...certificate.args,
      `${certificate.user}@${host}`,
      'status',
    ]
    let child: ReturnType<StatusSpawn> | undefined
    const read = async (): Promise<{stdout: string; exitCode: number}> => {
      child = (deps.spawn ?? defaultSpawn)(argv, {env: certificate.env, stdout: 'pipe', stderr: 'pipe', signal})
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
      return timedOut()
    }
    const {stdout, exitCode} = outcome
    if (exitCode === SSH_FAILURE) return {kind: 'unavailable', reason: 'status-cert-refused', remediation: CERT_REFUSED}
    if (exitCode !== 0) return {kind: 'unavailable', reason: 'status-unreadable', remediation: UNREADABLE}
    const parsed = parseStatusSections(stdout, statusHostTypeFor(app))
    if (!parsed.ok) return {kind: 'unavailable', reason: 'status-unreadable', remediation: UNREADABLE}
    return {kind: 'sections', sections: parsed.sections, warning: certificate.warning}
  } finally {
    clearTimeout(timer)
    access?.cleanup()
  }
}

// ─── Host lookup ──────────────────────────────────────────────────────────────

/** One host a status command needs: its env value (which always wins) and the `config/hosts` key it would come from. */
export interface HostRequest {
  app: CertApp
  envKey: string
  envValue: string | undefined
}

export interface HostResolution {
  host: string | undefined
  /** Why there is no host, in words for a terminal. Set only when a lookup was tried and failed. */
  message?: string
  /** The same, as a slug for an observation's `detail.reason`. */
  reason?: string
}

/** The most the one `config/hosts` read may take, from the session to the last byte. */
export const HOSTS_LOOKUP_DEADLINE_MS = 10_000

const hasValue = (value: string | undefined): value is string => value !== undefined && value !== ''

/**
 * Whether a lookup would be tried for this host: its certificate flag is on, there is no env value, and this is not
 * GitHub Actions (which has the injected env and no store).
 */
export function needsHostLookup(request: HostRequest, access?: SshAccessDeps): boolean {
  if (hasValue(request.envValue)) return false
  if (!certHostEnabled(request.app, access?.flags ?? CERT_HOSTS)) return false
  return (access?.env ?? process.env).GITHUB_ACTIONS !== 'true'
}

/**
 * The env value a VPN status command may use. The VPN address lives in the store's `vpn/address` and nowhere else, so on
 * a workstation whose vpn flag is on the shell's `VPN_HOST` is not an address source: it is read only under GitHub
 * Actions (the injected env, no store) or while the flag is off (the static path). A command's explicit `--key` is the
 * caller's own choice and does not go through here.
 */
export function vpnEnvValue(env: Record<string, string | undefined>, access?: SshAccessDeps): string | undefined {
  const injected = (access?.env ?? env).GITHUB_ACTIONS === 'true'
  return injected || !certHostEnabled('vpn', access?.flags ?? CERT_HOSTS) ? env.VPN_HOST : undefined
}

/** The VPN address is not in `config/hosts`: it has its own record, which the status token can read. */
const isVpn = (request: HostRequest): boolean => request.app === 'vpn'

/**
 * The hosts a status run talks to. An env value always wins. The rest, for hosts whose certificate flag is on, come from
 * the store: public names from `config/hosts` and the VPN address from `vpn/address` (both of which the status token can
 * read). ONE session serves every host that needs it, one read per record, run together, and the whole lookup is bounded
 * by `deadlineMs`. Each record's answer is kept as it arrives: at the deadline only the record still unanswered times out
 * (`hosts-timeout` for the hosts, `vpn-address-timeout` for the VPN address), and a session that never opened times out
 * every host. A host whose flag is off is env only, as it always was.
 *
 * It never throws and never waits longer than the bound. A session or deadline failure gives each host that needed it the
 * same `message` and `reason`; a refused or failed record read affects only the hosts that record serves; a host with no
 * failure and no value (the key is not in the record, or the VPN record does not exist) has neither.
 */
export async function resolveStatusHosts(
  requests: readonly HostRequest[],
  access?: SshAccessDeps,
  deadlineMs: number = HOSTS_LOOKUP_DEADLINE_MS,
): Promise<Record<string, HostResolution>> {
  const resolved: Record<string, HostResolution> = {}
  const pending: HostRequest[] = []
  for (const request of requests) {
    if (hasValue(request.envValue)) resolved[request.app] = {host: request.envValue}
    else if (needsHostLookup(request, access)) pending.push(request)
    else resolved[request.app] = {host: undefined}
  }
  if (pending.length === 0) return resolved

  const failAll = (reason: string, message: (request: HostRequest) => string): Record<string, HostResolution> => {
    for (const request of pending) resolved[request.app] = {host: undefined, reason, message: message(request)}
    return resolved
  }
  const unknownHost = (request: HostRequest, why: string): string =>
    isVpn(request)
      ? `${why}, so the ${request.envKey} address is unknown. Check \`infra vault status\`, or store it with \`infra vault inputs set ${request.envKey}\`.`
      : `${why}, so the ${request.envKey} address is unknown. Check \`infra vault status\`, or set ${request.envKey}.`

  const env = access?.env ?? process.env
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>(resolve => {
    timer = setTimeout(() => resolve('expired'), deadlineMs)
  })
  const wantsHosts = pending.some(request => !isVpn(request))
  const wantsAddress = pending.some(isVpn)
  // Each record's answer is kept as it settles, so a record that stalls to the deadline costs only the hosts it serves:
  // the other record's answer, already in, is still used.
  const state: {
    session?: {ok: true; store: boolean} | {ok: false; failure: string; message: string}
    hosts?: SecretRead
    address?: SecretRead
  } = {}
  const lookup = (async (): Promise<void> => {
    const opened = await openSession(
      {tier: 'status', command: 'status'},
      {...access?.client, env: access?.client?.env ?? env},
    )
    if (!opened.ok) {
      state.session = {ok: false, failure: opened.reason, message: opened.message}
      return
    }
    state.session = {ok: true, store: opened.session.kind === 'store'}
    if (opened.session.kind !== 'store') return
    const {api} = opened.session
    // One read per record, only for the records a pending host needs, started together.
    await Promise.all([
      wantsHosts
        ? readHosts(api).then(result => {
            state.hosts = result
          })
        : undefined,
      wantsAddress
        ? readSecret(api, VPN_ADDRESS_PATH).then(result => {
            state.address = result
          })
        : undefined,
    ])
  })()
  // A lookup abandoned at the deadline must not surface its late failure as unhandled.
  lookup.catch(() => undefined)

  const resolveVpn = (request: HostRequest): HostResolution => {
    const {address} = state
    if (address === undefined) {
      return {
        host: undefined,
        reason: 'vpn-address-timeout',
        message: unknownHost(request, 'The store did not answer vpn/address in time'),
      }
    }
    if (!address.ok && address.reason === 'not-found') return {host: undefined}
    if (!address.ok) {
      return {
        host: undefined,
        reason: `vpn-address-${address.reason}`,
        message: unknownHost(request, `Could not read vpn/address from the store (${address.reason})`),
      }
    }
    return {host: address.values[VPN_ADDRESS_FIELD]}
  }
  const resolveHost = (request: HostRequest): HostResolution => {
    const {hosts} = state
    if (hosts === undefined) {
      return {
        host: undefined,
        reason: 'hosts-timeout',
        message: unknownHost(request, 'The store did not answer config/hosts in time'),
      }
    }
    if (hosts.ok) return {host: hosts.values[request.envKey]}
    return {
      host: undefined,
      reason: `hosts-${hosts.reason}`,
      message: unknownHost(request, `Could not read config/hosts from the store (${hosts.reason})`),
    }
  }

  try {
    await Promise.race([lookup, expired])
    const {session} = state
    // No session by the deadline: every host waited on it.
    if (session === undefined) {
      return failAll('hosts-timeout', request => unknownHost(request, 'The store did not answer config/hosts in time'))
    }
    if (!session.ok) return failAll(session.failure, () => session.message)
    for (const request of pending) {
      if (session.store) {
        resolved[request.app] = isVpn(request) ? resolveVpn(request) : resolveHost(request)
      } else {
        resolved[request.app] = {host: undefined}
      }
    }
    return resolved
  } catch {
    return failAll('hosts-unexpected', request => unknownHost(request, 'The store lookup failed'))
  } finally {
    clearTimeout(timer)
  }
}

/** One host, for a command that needs just its own: the same rules as `resolveStatusHosts`. */
export async function resolveStatusHost(
  app: CertApp,
  envKey: string,
  envValue: string | undefined,
  access?: SshAccessDeps,
): Promise<{host: string | undefined; message?: string}> {
  const result = (await resolveStatusHosts([{app, envKey, envValue}], access))[app] ?? {host: undefined}
  return result.message === undefined ? {host: result.host} : {host: result.host, message: result.message}
}

export interface HostForCommandOptions {
  app: Exclude<CertApp, 'vpn'>
  label: string
  /** The app's own field in `config/hosts`: the one name the store is ever asked for. */
  storeKey: string
  /** The env names consulted when no `--key` was given; the first non-empty one wins. */
  envKeys: readonly string[]
  /** An explicit `--key`: the environment variable the operator named. */
  key?: string | undefined
  env: Record<string, string | undefined>
  access?: SshAccessDeps | undefined
}

/**
 * The SSH host for a command that only needs an address (`logs`, `backup`, `restore` for the apps whose name is public).
 *
 * - An explicit `--key` reads the environment only. The operator named a variable, so an unset one is a stop, never a
 *   reason to ask the store for the app's own host (that would aim the command at a host they did not choose).
 * - With no `--key`: the app's env names first, then the app's own field in `config/hosts` through the status token.
 *
 * There is no prompt. Without a host, one sentence says what is missing and why. Not for the VPN box: its address is a
 * secret in its own record, which `vpn status` and `vpn logs` read through their own paths.
 */
export async function hostForCommand(
  options: HostForCommandOptions,
): Promise<{ok: true; host: string} | {ok: false; message: string}> {
  const {label, env} = options
  if (options.key !== undefined) {
    const value = env[options.key]
    if (hasValue(value)) return {ok: true, host: value}
    return {
      ok: false,
      message: `${label} host not set. Export ${options.key} (--key reads the environment only) or leave out --key to use ${options.storeKey}.`,
    }
  }
  for (const name of options.envKeys) {
    const value = env[name]
    if (hasValue(value)) return {ok: true, host: value}
  }
  const resolved = await resolveStatusHost(options.app, options.storeKey, undefined, options.access)
  if (resolved.host !== undefined) return {ok: true, host: resolved.host}
  const base = `${label} host not set. Export ${options.envKeys.join(' or ')} or pass --key <env-name> pointing to a set variable.`
  return {ok: false, message: resolved.message === undefined ? base : `${base} ${resolved.message}`}
}
