// ─── Remote execution seam ────────────────────────────────────────────────────
//
// Provisioning and the deploy reach the host through one injected `Runner`, so tests assert on every argv and every
// stdin byte and nothing in a test touches DigitalOcean or a host. Every remote step shares one SSH control master:
// the droplet image runs `ufw limit 22/tcp`, which refuses a source after six new connections in 30 seconds.
//
// Rules every remote step follows:
//   - small, idempotent, and ends by printing a sentinel the caller must recognise
//   - the caller requires exit 0 AND a recognised last line; anything else fails closed
//   - a secret travels over SSH stdin only, never argv
//   - no redirect to the null device (a past incident deleted a host's /dev/null)
//   - `rm` only inside /tmp (temp files)
//
// The same shape lives in apps/traces/server/provision.ts. This is the second copy; extract a shared module on the third.

import type {MaterializedIdentity} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import {chmodSync, mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {SSH_CONTROL_PERSIST} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import {certControlPersist, sshIdentityArgs} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'

export interface RunResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface RunOptions {
  /** Bytes written to the child's stdin. Secrets and file contents go here, never into argv. */
  stdin?: string
}

/** Runs one command. Never throws on a non-zero exit; the caller decides what that means. */
export type Runner = (argv: readonly string[], options?: RunOptions) => Promise<RunResult>

export const spawnRunner: Runner = async (argv, options) => {
  const proc = Bun.spawn([...argv], {
    stdin: options?.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return {exitCode, stdout, stderr}
}

/** Runs a remote command (one string, run by the remote shell) with an optional stdin payload. */
export type RemoteExec = (command: string, stdin?: string) => Promise<RunResult>

export interface SshTarget {
  /** A DNS name or an IPv4 address. Checked before it reaches an argv. */
  host: string
  user: string
  /** Private-key file for CI. Unset where the agent carries the identity. */
  identityFile: string | undefined
  /** Socket every step shares, so one TCP and auth handshake serves the whole run. */
  controlPath: string
  /** The pinned host keys. In CI the workflow copies them to `~/.ssh/known_hosts`, so this is unset there. */
  knownHostsFile: string | undefined
  /**
   * Reads no user ssh config (`-F /dev/null`) and no system known_hosts, so nothing in `~/.ssh/config` (a `HostName`, a
   * `ProxyCommand`, an `IdentityFile`) can change where the connection goes. The agent and the default identity files stay.
   */
  isolated?: boolean | undefined
  /**
   * The recovery deploy's offline kit identity: no user config and no system known_hosts (`-F /dev/null`), the pinned host
   * keys (required), only the kit's key file with the agent switched off (or the agent alone when the kit has no key), and
   * no shared connection (`ControlMaster=no`), so nothing a stale master or a user config holds can carry the run.
   */
  offlineKit?: boolean | undefined
}

const SSH_HOST_RE = /^[a-z\d][a-z\d.-]*$/i

function assertSshHost(host: string): void {
  // A host starting with `-` is read by ssh as an option (`-oProxyCommand=` runs a local command).
  if (!SSH_HOST_RE.test(host)) throw new Error('Invalid SSH host: expected a DNS name or an IPv4 address')
}

/**
 * Host keys are always checked (`StrictHostKeyChecking=yes`): the run that initialises the store carries its share and
 * root token over this connection, so a key that is not pinned must stop it, not be accepted on first use.
 */
function offlineKitArgs(target: SshTarget): string[] {
  if (target.knownHostsFile === undefined) {
    throw new Error('The offline kit deploy needs the pinned known_hosts file, and it is missing.')
  }
  return [
    '-F',
    '/dev/null',
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    // A kit key is the only identity, and the agent is off. With no kit key the agent is, so `IdentityFile=none` stops ssh
    // from also offering whatever default key (`~/.ssh/id_*`) sits in the operator's home directory.
    ...(target.identityFile === undefined
      ? ['-o', 'IdentityFile=none']
      : ['-i', target.identityFile, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none']),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    `UserKnownHostsFile=${target.knownHostsFile}`,
    '-o',
    'ControlMaster=no',
  ]
}

function baseSshArgs(target: SshTarget): string[] {
  if (target.offlineKit === true) return offlineKitArgs(target)
  return [
    ...(target.isolated === true ? ['-F', '/dev/null', '-o', 'GlobalKnownHostsFile=/dev/null'] : []),
    ...sshIdentityArgs(target.identityFile),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=30',
    ...(target.knownHostsFile === undefined ? [] : ['-o', `UserKnownHostsFile=${target.knownHostsFile}`]),
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPath=${target.controlPath}`,
    '-o',
    `ControlPersist=${certControlPersist(SSH_CONTROL_PERSIST)}`,
  ]
}

/** The ssh argv for one remote command. The host is validated; the command is a fixed script, never a secret. */
export function sshArgv(target: SshTarget, command: string): string[] {
  assertSshHost(target.host)
  return ['ssh', ...baseSshArgs(target), `${target.user}@${target.host}`, command]
}

/** `ssh -O exit` through the same socket, with the same options as the steps; it opens no new connection. */
export function closeMasterArgv(target: SshTarget): string[] {
  assertSshHost(target.host)
  return ['ssh', ...baseSshArgs(target), '-O', 'exit', `${target.user}@${target.host}`]
}

/** Every step goes through the control socket in `target`, so the whole run is one SSH connection. */
export function createRemoteExec(run: Runner, target: SshTarget): RemoteExec {
  return async (command, stdin) => {
    const argv = sshArgv(target, command)
    return stdin === undefined ? run(argv) : run(argv, {stdin})
  }
}

export interface ControlDir {
  path: string
  cleanup: () => void
}

/**
 * A private (0700) directory directly under /tmp, independent of `os.tmpdir()`: the macOS temp directory is long, and a
 * unix socket path is limited to about 104 bytes. The socket is `<path>/cm`.
 */
export function makeControlDir(): ControlDir {
  const path = mkdtempSync('/tmp/vt-cm-')
  chmodSync(path, 0o700)
  return {path, cleanup: () => rmSync(path, {recursive: true, force: true})}
}

export interface RemoteDeps {
  run: Runner
  materializeIdentity: (privateKey: string) => MaterializedIdentity
  makeControlDir: () => ControlDir
}

/**
 * Runs `fn` with one shared SSH master and closes it afterwards, by returning or by throwing. The key (when there is
 * one) is a 0600 temp file removed on exit; with none, ssh uses the agent.
 */
export async function withRemote<T>(
  deps: RemoteDeps,
  input: {
    privateKey: string | undefined
    remoteUser: string
    knownHostsFile?: string | undefined
    isolated?: boolean | undefined
    offlineKit?: boolean | undefined
  },
  host: string,
  fn: (exec: RemoteExec, target: SshTarget) => Promise<T>,
): Promise<T> {
  const control = deps.makeControlDir()
  let identity: MaterializedIdentity | undefined
  let target: SshTarget | undefined
  try {
    identity =
      input.privateKey && input.privateKey.trim().length > 0 ? deps.materializeIdentity(input.privateKey) : undefined
    target = {
      host,
      user: input.remoteUser,
      identityFile: identity?.path,
      controlPath: join(control.path, 'cm'),
      knownHostsFile: input.knownHostsFile,
      isolated: input.isolated,
      offlineKit: input.offlineKit,
    }
    return await fn(createRemoteExec(deps.run, target), target)
  } finally {
    // The offline kit run opens no shared connection, so there is no master to close.
    if (target !== undefined && target.offlineKit !== true) {
      try {
        // Finds no master when no step got as far as connecting; that is fine, it opens no connection.
        await deps.run(closeMasterArgv(target))
      } catch {
        // The master also exits on its own after ControlPersist.
      }
    }
    identity?.cleanup()
    control.cleanup()
  }
}

// ─── Command building ─────────────────────────────────────────────────────────

const SAFE_PATH_RE = /^\/[\w./-]+$/

export function safePath(path: string): string {
  if (!SAFE_PATH_RE.test(path) || path.includes('..')) {
    throw new Error(`Unsafe remote path: ${path}`)
  }
  return path
}

/** Single-quotes a value for the remote shell. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`
}

/** Wraps a script as one argument-safe command. `pipefail` makes a failing pipeline stage fail the step. */
export function bashCommand(script: string): string {
  return `bash -o pipefail -c ${shellQuote(script)}`
}

function excerpt(text: string): string {
  return text.trim().slice(0, 300)
}

export function nonEmptyLines(text: string): string[] {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
}

/** Requires exit 0 and a recognised sentinel as the last stdout line. Anything else fails closed. */
export function expectSentinel<T extends string>(result: RunResult, accepted: readonly T[], label: string): T {
  if (result.exitCode !== 0) {
    throw new Error(
      `${label} failed (exit ${result.exitCode}): ${excerpt(result.stderr) || excerpt(result.stdout) || 'no output'}`,
    )
  }
  const last = nonEmptyLines(result.stdout).at(-1)
  const match = accepted.find(sentinel => sentinel === last)
  if (match === undefined) {
    throw new Error(`${label}: unrecognised answer from the host (expected one of ${accepted.join(', ')})`)
  }
  return match
}

export async function runStep<T extends string>(
  exec: RemoteExec,
  label: string,
  script: string,
  accepted: readonly T[],
  stdin?: string,
): Promise<T> {
  return expectSentinel(await exec(bashCommand(script), stdin), accepted, label)
}

// ─── Managed files ────────────────────────────────────────────────────────────

export interface ManagedFile {
  path: string
  mode: string
  content: string
  /** Shell run only when the file changed, after it is installed. */
  afterChange?: string
}

export const FILE_SENTINELS = ['VAULT_FILE_CHANGED', 'VAULT_FILE_UNCHANGED'] as const

/** Managed files belong to root: the provisioning and the deploy both connect as root. */
const MANAGED_OWNER = {uid: 0, gid: 0}

/**
 * Writes stdin to `path` with `mode` and root as owner, unless the file already has the same bytes, mode and owner. A
 * file with the right bytes and the wrong mode or owner is rewritten: the `.env` holds secrets, and its mode is what
 * keeps them from other users. The content never appears in the script or argv.
 */
export function managedFileScript(file: ManagedFile): string {
  const path = safePath(file.path)
  if (!/^[0-7]{3,4}$/.test(file.mode)) throw new Error(`Unsafe file mode: ${file.mode}`)
  const {uid, gid} = MANAGED_OWNER
  // `stat -c %a` prints the mode without its leading zero.
  const wanted = `${file.mode.replace(/^0+(?=\d)/, '')}:${uid}:${gid}`
  return `set -eu
# vault-step:file:${path}
t=$(mktemp /tmp/vault-prov.XXXXXX)
cat > "$t"
if [ -e ${path} ] && cmp -s "$t" ${path} && [ "$(stat -c '%a:%u:%g' ${path})" = '${wanted}' ]; then
  rm -f "$t"
  echo VAULT_FILE_UNCHANGED
else
  install -D -m ${file.mode} -o ${uid} -g ${gid} "$t" ${path}
  rm -f "$t"
  ${file.afterChange ?? ':'}
  echo VAULT_FILE_CHANGED
fi`
}

/** Returns true when the file changed. */
export async function applyManagedFile(exec: RemoteExec, file: ManagedFile): Promise<boolean> {
  const sentinel = await runStep(exec, `write ${file.path}`, managedFileScript(file), FILE_SENTINELS, file.content)
  return sentinel === 'VAULT_FILE_CHANGED'
}
