import type {CertApp, CertHostFlags} from './cert-hosts'
import type {ClientDeps, SessionFailureReason, Tier} from './vault/client'

import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

import {materializeIdentityFile as sharedMaterializeIdentityFile} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import {STATUS_USER} from '@marcusrbrown/infra-shared/server/status-script'

import {CERT_HOSTS, certHostEnabled, loginUserFor} from './cert-hosts'
import {openSession} from './vault/client'
import {signCertificate} from './vault/ssh-cert'

/**
 * A materialized private-key file plus a best-effort cleanup callback.
 * The cleanup removes the temp directory containing the key file.
 */
export interface MaterializedIdentity {
  path: string
  cleanup: () => void
}

/**
 * Writes a private key to a 0600 temp file (with a guaranteed single trailing
 * newline) and returns its path plus an idempotent best-effort cleanup callback.
 *
 * The trailing newline guards against env/secret injection stripping it
 * (OpenSSH rejects keys without it). Empty/whitespace-key guards live in
 * `buildIdentityArgs`; this function materializes whatever key bytes it receives.
 *
 * Delegates to the shared implementation in @marcusrbrown/infra-shared, which is
 * inlined by `bun build` — no workspace:* dep reaches the published package.
 */
export function materializeIdentityFile(privateKey: string): MaterializedIdentity {
  return sharedMaterializeIdentityFile(privateKey)
}

/**
 * Result of `buildIdentityArgs` — the SSH argv fragment plus a cleanup callback.
 * When the key is absent/empty, `args` is empty and `cleanup` is a no-op.
 */
export interface IdentityArgs {
  /** SSH argv fragment: `['-i', '<path>', '-o', 'IdentitiesOnly=yes']` or `[]`. */
  args: string[]
  /** Removes the temp key file. Idempotent and safe to call multiple times. */
  cleanup: () => void
}

/**
 * Builds the `-i <keyfile> -o IdentitiesOnly=yes` SSH argv fragment from an
 * optional private key string.
 *
 * When `privateKey` is absent, empty, or whitespace-only, returns empty args
 * and a no-op cleanup so callers fall back to ssh-agent behaviour unchanged.
 */
export function buildIdentityArgs(privateKey: string | undefined): IdentityArgs {
  if (!privateKey?.trim()) {
    return {args: [], cleanup: () => undefined}
  }

  const {path, cleanup} = materializeIdentityFile(privateKey)
  return {args: ['-i', path, '-o', 'IdentitiesOnly=yes'], cleanup}
}

// ─── Certificate access ───────────────────────────────────────────────────────

/**
 * The one seam where a host connection gets its identity. A host whose flag is off gets today's static-key arguments, the
 * agent and the login user, unchanged. A host whose flag is on gets a certificate:
 *
 * - an ed25519 key made for this command only, in a 0700 directory directly under `/tmp` (the macOS temp directory is too
 *   long for the SSH control socket, which lives in the same directory)
 * - a certificate for it from the store: the status role for the status tier (user `infra-status`, no prompt), the
 *   operator role for the operator tier (the host's login user, after Touch ID)
 * - `-i key -o CertificateFile=cert -o IdentitiesOnly=yes -o IdentityAgent=none`, and a child environment with no agent,
 *   so no static key is offered
 *
 * Status and operator never share a directory, and so never share a master. `cleanup()` removes the directory; it is
 * idempotent and safe on a path that never got as far as a key.
 *
 * In GitHub Actions (`GITHUB_ACTIONS=true`) there is no helper and no store request: the injected deploy key is the
 * static path, as today.
 */

/** Makes the key pair at `keyPath`. A generator that spawns a child ends it when `signal` aborts. */
export type KeygenFn = (keyPath: string, comment: string, signal?: AbortSignal) => Promise<{ok: boolean}>

export interface SshAccessRequest {
  app: CertApp
  tier: Tier
  /** The infra command, without `infra`. It names the Touch ID prompt. */
  command: string
  /** What it acts on. Never a secret. */
  target?: string | undefined
  /** The static private key for the flag-off path (and for Actions). */
  staticKey?: string | undefined
  /** Which status token file the status tier reads. */
  consumer?: string | undefined
}

export interface SshAccessDeps {
  flags?: CertHostFlags | undefined
  /** The environment the child inherits PATH, HOME and (static only) the agent from. Default `process.env`. */
  env?: Record<string, string | undefined> | undefined
  client?: ClientDeps | undefined
  keygen?: KeygenFn | undefined
  /** Where the per-run directory goes. Default `/tmp`. */
  root?: string | undefined
  /** A directory the caller owns and removes. The key and certificate go in it, and only they are removed. */
  directory?: string | undefined
  /**
   * Cancels the open. An abort removes the key and certificate at once, and a step that finishes later stops there and
   * returns `cancelled`. An already-aborted signal does nothing at all.
   */
  signal?: AbortSignal | undefined
}

export interface SshAccess {
  mode: 'static' | 'certificate'
  /** The login user: the host's own user, or `infra-status`. */
  user: string
  /**
   * What a single connection passes: `-F /dev/null`, the identity, then `-o ControlMaster=no -o ControlPath=none` for a
   * certificate. The
   * operator's own ssh config may say `ControlMaster auto`, and ssh takes the first value it gets, so a certificate
   * connection must not leave it open: it could ride a master that a static key or another tier opened (the
   * certificate is then never presented), and a master it opened itself outlives the certificate and revoke-all.
   * Empty for a static host with no key set, which means the agent. A static host is left as it is.
   */
  args: string[]
  /**
   * The identity alone (with `-F /dev/null`). A command that reuses one connection for many calls names its own `ControlPath` in a private
   * directory and uses this, so it never carries `ControlPath=none`. Same as `args` for a static host.
   */
  identityArgs: string[]
  /** The child environment for ssh. A certificate connection never carries the agent. */
  env: Record<string, string>
  /** Certificate mode: the directory that holds the key and certificate. */
  directory?: string | undefined
  /** Certificate mode: where a multiplexed master's socket goes (`<directory>/cm`). */
  controlPath?: string | undefined
  /** The status token or operator session is close to the end of its life. */
  warning?: string | undefined
  cleanup: () => void
}

export type SshAccessFailure =
  | SessionFailureReason
  | 'denied'
  | 'unreachable'
  | 'unexpected'
  | 'invalid-key'
  | 'keygen-failed'
  | 'directory'
  | 'cancelled'

export type SshAccessOutcome = {ok: true; access: SshAccess} | {ok: false; reason: SshAccessFailure; message: string}

/**
 * The user's ssh config is never read: a certificate connection offers the issued identity and nothing else. Without this
 * a user's `IdentityFile` and `CertificateFile` lines (or a `Host` block that names another key, a `User`, a
 * `ControlPath`) join the issued ones. With `-i`, ssh adds no default identity of its own.
 */
export const NO_USER_CONFIG_ARGS = ['-F', '/dev/null'] as const

/** One connection, no master: whatever the operator's ssh config says. */
export const NO_MULTIPLEX_ARGS = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none'] as const

const DEFAULT_ROOT = '/tmp'
const KEY_FILE = 'id'
const CERT_FILE = 'id-cert.pub'

// Cleanups of the certificate identities that are live now. A terminating signal would end the process before the caller's
// `finally` ran, so while any identity is live a handler removes them synchronously and then ends the process the way the
// signal would have. SIGHUP is one of them: closing the terminal sends it. An attached ssh child gets the terminal's
// signals itself, so nothing is forwarded.
const liveCleanups = new Set<() => void>()
const TERMINATION_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const

function onTerminationSignal(signal: (typeof TERMINATION_SIGNALS)[number]): void {
  for (const cleanup of [...liveCleanups]) cleanup()
  // The last cleanup removed this handler. Another listener, if there is one, owns the exit.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
}
const signalHandlers = TERMINATION_SIGNALS.map(signal => ({signal, handle: () => onTerminationSignal(signal)}))

function trackLiveCleanup(cleanup: () => void): void {
  liveCleanups.add(cleanup)
  if (liveCleanups.size === 1) {
    for (const {signal, handle} of signalHandlers) process.on(signal, handle)
  }
}

function untrackLiveCleanup(cleanup: () => void): void {
  if (!liveCleanups.delete(cleanup) || liveCleanups.size > 0) return
  for (const {signal, handle} of signalHandlers) process.off(signal, handle)
}

async function defaultKeygen(keyPath: string, comment: string, signal?: AbortSignal): Promise<{ok: boolean}> {
  try {
    const child = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath], {
      env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp'},
      stdout: 'pipe',
      stderr: 'pipe',
      ...(signal === undefined ? {} : {signal}),
    })
    const [, , exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return {ok: exitCode === 0}
  } catch {
    return {ok: false}
  }
}

function staticAccess(request: SshAccessRequest, env: Record<string, string | undefined>): SshAccess {
  const identity = buildIdentityArgs(request.staticKey)
  return {
    mode: 'static',
    user: loginUserFor(request.app),
    args: identity.args,
    identityArgs: identity.args,
    env: {
      PATH: env.PATH ?? '/usr/bin:/bin',
      HOME: env.HOME ?? '/tmp',
      ...(env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: env.SSH_AUTH_SOCK} : {}),
    },
    cleanup: identity.cleanup,
  }
}

const DENIED_MESSAGE: Record<Tier, string> = {
  status:
    'The store refused to sign a status certificate (HTTP 403): the status token has expired or been revoked. Issue a new one with `infra auth status-token issue`.',
  operator:
    'The store refused to sign an operator certificate (HTTP 403): the session has expired or been revoked, or the policy does not allow it. Run `infra login`.',
}

const CANCELLED_MESSAGE = 'The SSH access request was cancelled.'

export async function openSshAccess(request: SshAccessRequest, deps: SshAccessDeps = {}): Promise<SshAccessOutcome> {
  const env = deps.env ?? process.env
  const {signal} = deps
  const aborted = (): boolean => signal?.aborted === true
  const cancelled = (): SshAccessOutcome => ({ok: false, reason: 'cancelled', message: CANCELLED_MESSAGE})
  if (aborted()) return cancelled()
  if (!certHostEnabled(request.app, deps.flags ?? CERT_HOSTS)) {
    return {ok: true, access: staticAccess(request, env)}
  }

  const clientDeps: ClientDeps = {...deps.client, env: deps.client?.env ?? env}
  const opened = await openSession(
    {
      tier: request.tier,
      command: request.command,
      ...(request.target === undefined ? {} : {target: request.target}),
      ...(request.consumer === undefined ? {} : {consumer: request.consumer}),
    },
    clientDeps,
  )
  if (!opened.ok) return {ok: false, reason: opened.reason, message: opened.message}
  // Actions has no helper and no store: the injected deploy key is the connection, as it is today.
  if (opened.session.kind === 'actions') return {ok: true, access: staticAccess(request, env)}
  const {session} = opened
  if (aborted()) return cancelled()

  const owned = deps.directory === undefined
  let directory: string
  try {
    directory = deps.directory ?? mkdtempSync(join(deps.root ?? DEFAULT_ROOT, 'infra-ssh-'))
    if (owned) chmodSync(directory, 0o700)
  } catch {
    return {ok: false, reason: 'directory', message: 'Could not create a private directory for the SSH key.'}
  }
  const keyPath = join(directory, KEY_FILE)
  const certPath = join(directory, CERT_FILE)
  const cleanup = (): void => {
    untrackLiveCleanup(cleanup)
    signal?.removeEventListener('abort', cleanup)
    try {
      if (owned) {
        rmSync(directory, {recursive: true, force: true})
      } else {
        for (const path of [keyPath, `${keyPath}.pub`, certPath]) rmSync(path, {force: true})
      }
    } catch {
      // Best effort: the directory is private and short-lived.
    }
  }
  trackLiveCleanup(cleanup)
  // An abort removes the key and certificate at once; each step below that finishes later then stops.
  signal?.addEventListener('abort', cleanup, {once: true})
  const fail = (reason: SshAccessFailure, message: string): SshAccessOutcome => {
    cleanup()
    return {ok: false, reason, message}
  }
  const stopIfCancelled = (): SshAccessOutcome | undefined =>
    aborted() ? fail('cancelled', CANCELLED_MESSAGE) : undefined

  const keygen = deps.keygen ?? defaultKeygen
  const generated = await keygen(keyPath, `infra-${request.tier}`, signal)
  const stoppedAfterKeygen = stopIfCancelled()
  if (stoppedAfterKeygen !== undefined) return stoppedAfterKeygen
  if (!generated.ok) {
    return fail('keygen-failed', 'ssh-keygen could not make a key for this command. Is OpenSSH installed?')
  }
  // Whatever the generator and the umask left, the private key is the user's alone before anything is signed or used.
  try {
    chmodSync(keyPath, 0o600)
  } catch {
    return fail('keygen-failed', 'The SSH key for this command could not be made private to you.')
  }
  let publicKey: string
  try {
    publicKey = (await Bun.file(`${keyPath}.pub`).text()).trim()
  } catch {
    return fail('keygen-failed', 'ssh-keygen made no public key for this command.')
  }

  const signed = await signCertificate(session.api, request.tier, publicKey)
  const stoppedAfterSigning = stopIfCancelled()
  if (stoppedAfterSigning !== undefined) return stoppedAfterSigning
  if (!signed.ok) {
    switch (signed.reason) {
      case 'denied': {
        return fail('denied', DENIED_MESSAGE[request.tier])
      }
      case 'unreachable': {
        return fail(
          'unreachable',
          `The store could not be reached while trying to sign a ${request.tier} certificate. Check \`infra vault status\`.`,
        )
      }
      default: {
        return fail('unexpected', `The store gave an answer that is not a certificate (${signed.reason}).`)
      }
    }
  }
  try {
    writeFileSync(certPath, signed.certificate, {mode: 0o600})
    // `mode` applies only to a file this call creates: a file that was already there keeps its own.
    chmodSync(certPath, 0o600)
  } catch {
    return fail('directory', 'Could not write the SSH certificate to its private directory.')
  }

  const identityArgs = [
    ...NO_USER_CONFIG_ARGS,
    '-i',
    keyPath,
    '-o',
    `CertificateFile=${certPath}`,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
  ]
  return {
    ok: true,
    access: {
      mode: 'certificate',
      user: request.tier === 'status' ? STATUS_USER : loginUserFor(request.app),
      args: [...identityArgs, ...NO_MULTIPLEX_ARGS],
      identityArgs,
      env: {PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? '/tmp'},
      directory,
      controlPath: join(directory, 'cm'),
      ...(session.warning === undefined ? {} : {warning: session.warning}),
      cleanup,
    },
  }
}
