import {join} from 'node:path'

import {certIdentityArgs, SSH_CERT_DIR_ENV} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'

import {
  certHostEnabled,
  HOST_ENV_VAR,
  loginUserFor,
  VAULT_DEFAULT_HOST,
  type CertApp,
  type CertHostFlags,
} from './cert-hosts'
import {parseCursor, renderCursorScript} from './host-journal-cursor'
import {buildKnownHostsArgs} from './known-hosts'
import {
  NO_MULTIPLEX_ARGS,
  openSshAccess,
  type SshAccess,
  type SshAccessDeps,
  type SshAccessOutcome,
} from './ssh-identity'

/**
 * The SSH identity of an `infra <app> deploy --local` run.
 *
 * While the host's certificate flag is off, nothing changes: the deploy gets the operator's agent or `<APP>_SSH_KEY`.
 * While it is on, the run signs an operator certificate through `openSshAccess` (Touch ID, the session from `infra
 * login`) and hands the deploy the directory that holds the issued key and certificate, in `INFRA_SSH_CERT_DIR`, with
 * the static key and the agent left out of its environment. The deploy's own ssh and scp then run with `-F /dev/null`,
 * that key and certificate, `IdentitiesOnly=yes` and `IdentityAgent=none` (`packages/shared/server/ssh-cert-policy.ts`),
 * so no agent, default identity, user config or static-key control master can carry the run. The key and certificate are
 * removed when the run ends, whatever its outcome.
 *
 * An operator certificate lives 5 minutes. A deploy authenticates when it opens a connection, and each app's deploy
 * shares one control socket, so a run that has to open a new connection after that fails to authenticate and stops; it
 * does not fall back to a static key.
 */

export interface LocalDeployIdentity {
  /** Which kind of identity the run uses. */
  mode: 'static' | 'certificate'
  /** The serial of the certificate a certificate run uses (non-secret), for matching it in the host's sshd journal. */
  serial?: string | undefined
  /** The environment to run the deploy with: unchanged for a static identity; the issued directory for a certificate. */
  apply: (env: Record<string, string>) => Record<string, string>
  /** Removes the key and certificate. Safe to call twice. */
  cleanup: () => void
}

export interface LocalDeployIdentityDeps {
  flags?: CertHostFlags | undefined
  open?: ((app: CertApp, command: string) => Promise<SshAccessOutcome>) | undefined
  ssh?: SshAccessDeps | undefined
  /** Reads the serial and key ID of the issued certificate. Default: `ssh-keygen -L`. */
  describe?: ((certificateFile: string) => Promise<CertificateSummary>) | undefined
  /** Where the one line naming the certificate goes. Default: stdout. */
  log?: ((line: string) => void) | undefined
  /** The environment the host's name is read from (`UMAMI_DOMAIN`, ...). Default `process.env`. */
  env?: Record<string, string | undefined> | undefined
  /** Reads the host's journal position over the issued certificate. Default: one `ssh` call (`run`, `pins`). */
  readCursor?: ((request: {app: CertApp; host: string; access: SshAccess}) => Promise<string>) | undefined
  /** Runs the one ssh call. Default: `Bun.spawn`, with a deadline. */
  run?: ((argv: string[], env: Record<string, string>) => Promise<{exitCode: number; stdout: string}>) | undefined
  /** The pinned host-key arguments. Default: the repo's known_hosts. */
  pins?: (() => string[]) | undefined
}

const HOST_SHAPE = /^[a-z\d][a-z\d.-]*$/i
const CURSOR_TIMEOUT_MS = 20_000

/** The host this app's deploy connects to: its environment variable, or the store's public name. */
export function deployHostFor(app: CertApp, env: Record<string, string | undefined>): string {
  const name = HOST_ENV_VAR[app]
  const host = (env[name] ?? (app === 'vault' ? VAULT_DEFAULT_HOST : '')).trim()
  if (host === '') throw new Error(`No host to read the journal position from: set ${name}.`)
  if (!HOST_SHAPE.test(host)) throw new Error(`Invalid host in ${name}: expected a DNS name or an IPv4 address.`)
  return host
}

async function defaultRun(argv: string[], env: Record<string, string>): Promise<{exitCode: number; stdout: string}> {
  const child = Bun.spawn(argv, {stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env})
  const timer = setTimeout(() => child.kill(), CURSOR_TIMEOUT_MS)
  try {
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return {exitCode, stdout}
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The host's own journal position, read over the certificate this run just signed. `logins` proves the deploy used a
 * certificate from the journal after this position: a position the host wrote cannot be skewed by the workstation's clock,
 * and the login that reads it is before the position, so it is never in the window.
 */
async function readHostCursor(
  request: {app: CertApp; host: string; access: SshAccess},
  deps: LocalDeployIdentityDeps,
): Promise<string> {
  const {access, host, app} = request
  const directory = access.directory
  if (directory === undefined) throw new Error('No certificate was signed.')
  const pins = (deps.pins ?? (() => buildKnownHostsArgs()))()
  const script = renderCursorScript()
  const command = `sh -c '${script.replaceAll("'", String.raw`'\''`)}'`
  const argv = [
    'ssh',
    ...certIdentityArgs(directory),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'ConnectTimeout=10',
    ...pins,
    ...NO_MULTIPLEX_ARGS,
    `${access.user}@${host}`,
    loginUserFor(app) === 'root' ? command : `sudo -n ${command}`,
  ]
  // A certificate connection never carries the agent: only what ssh needs to run.
  const {SSH_AUTH_SOCK: _agent, ...env} = access.env
  const answer = await (deps.run ?? defaultRun)(argv, {PATH: process.env.PATH ?? '/usr/bin:/bin', ...env})
  const cursor = parseCursor(answer)
  if (cursor === undefined) throw new Error('the host gave no usable journal position')
  return cursor
}

export interface CertificateSummary {
  serial: string
  keyId: string
}

/** The serial and key ID from `ssh-keygen -L`. Neither is secret. @throws {Error} when the output has no serial. */
export async function describeCertificate(certificateFile: string): Promise<CertificateSummary> {
  const child = Bun.spawn(['ssh-keygen', '-L', '-f', certificateFile], {
    stdout: 'pipe',
    stderr: 'ignore',
    env: {PATH: process.env.PATH ?? '/usr/bin:/bin'},
  })
  const [text, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
  const serial = /^\s*Serial:\s*(\d+)\s*$/m.exec(text)?.[1]
  const keyId = /^\s*Key ID:\s*"([^"]*)"\s*$/m.exec(text)?.[1] ?? ''
  if (exitCode !== 0 || serial === undefined) throw new Error('Could not read the serial of the issued certificate.')
  return {serial, keyId}
}

/** Whether this host's local deploy runs on a certificate. Read before any input is validated; it opens nothing. */
export function localDeployUsesCertificate(app: CertApp, flags?: CertHostFlags): boolean {
  return certHostEnabled(app, flags)
}

/**
 * Opens the identity for a local deploy.
 *
 * @throws {Error} when the flag is on and no certificate could be signed. The run never falls back to a static key: a
 *   host that has moved to certificates is not to be reached the old way by accident.
 */
export async function openLocalDeployIdentity(
  request: {app: CertApp; command: string},
  deps: LocalDeployIdentityDeps = {},
): Promise<LocalDeployIdentity> {
  const unchanged: LocalDeployIdentity = {mode: 'static', apply: env => env, cleanup: () => undefined}
  if (!localDeployUsesCertificate(request.app, deps.flags)) return unchanged

  const open =
    deps.open ??
    ((app: CertApp, command: string) =>
      openSshAccess(
        {app, tier: 'operator', command, target: app},
        {...deps.ssh, ...(deps.flags ? {flags: deps.flags} : {})},
      ))
  // 1. The preflight. It signs a certificate of its own, reads the host's journal position over it, and is removed. The
  //    deploy never uses it, so its serial is never the deploy's: a journal that ingests the preflight's "Accepted" line
  //    after the position was taken cannot be counted as the deploy having connected.
  const preflight = await open(request.app, request.command)
  if (!preflight.ok) throw new Error(preflight.message)
  if (preflight.access.mode !== 'certificate' || preflight.access.directory === undefined) {
    // Actions, or a flag read as off: the static identity is what the deploy was given.
    preflight.access.cleanup()
    return unchanged
  }
  let cursor: string
  try {
    // The cutoff comes from the host, before anything is deployed, and never from this machine's clock: a skewed clock
    // cannot move it. If it cannot be read the run does not start.
    const host = deployHostFor(request.app, deps.env ?? process.env)
    cursor = await (deps.readCursor ?? (read => readHostCursor(read, deps)))({
      app: request.app,
      host,
      access: preflight.access,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    throw new Error(
      `Could not read the host's journal position (${reason}), so the run cannot be proven to have used the certificate. Nothing was deployed.`,
    )
  } finally {
    preflight.access.cleanup()
  }

  // 2. The deploy's certificate, signed after the position was taken. Only the deploy's connections use it.
  const opened = await open(request.app, request.command)
  if (!opened.ok) throw new Error(opened.message)
  const {access} = opened
  if (access.mode !== 'certificate' || access.directory === undefined) {
    access.cleanup()
    throw new Error('The deploy was not given a certificate after the preflight was. Nothing was deployed.')
  }
  const {directory} = access
  let summary: CertificateSummary
  try {
    summary = await (deps.describe ?? describeCertificate)(join(directory, 'id-cert.pub'))
  } catch (error) {
    access.cleanup()
    throw error
  }
  ;(deps.log ?? console.log)(
    `Operator certificate for this run: serial ${summary.serial}, key ID ${summary.keyId}, journal cursor ${cursor}. Prove the deploy used it: bun --env-file=/dev/null packages/cli/scripts/cert-cutover.ts logins --app ${request.app} --serial ${summary.serial} --after-cursor '${cursor}' (add "--host <the same host>" if this app's host comes from .env)`,
  )
  const keyName = `${request.app.toUpperCase()}_SSH_KEY`
  let cleaned = false
  return {
    mode: 'certificate',
    serial: summary.serial,
    apply: env => {
      const kept = Object.entries(env).filter(([name]) => name !== keyName && name !== 'SSH_AUTH_SOCK')
      return {...Object.fromEntries(kept), [SSH_CERT_DIR_ENV]: directory}
    },
    cleanup: () => {
      if (cleaned) return
      cleaned = true
      access.cleanup()
    },
  }
}
