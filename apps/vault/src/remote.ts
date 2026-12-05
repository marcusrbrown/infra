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

import type {MaterializedIdentity, SshExecOptions} from '@marcusrbrown/infra-shared/server/droplet-helpers'

import {chmodSync, mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {ssh, SSH_CONTROL_PERSIST} from '@marcusrbrown/infra-shared/server/droplet-helpers'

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

/** Options for every remote step of one run: the identity (if any) and the one shared control socket. */
function remoteSshOptions(identityFile: string | undefined, controlPath: string): SshExecOptions {
  return {...(identityFile ? {identityFile} : {}), control: {path: controlPath, persist: SSH_CONTROL_PERSIST}}
}

/** Every step goes through the control socket at `controlPath`, so the whole run is one SSH connection. */
export function createRemoteExec(
  run: Runner,
  host: string,
  user: string,
  identityFile: string | undefined,
  controlPath: string,
): RemoteExec {
  return async (command, stdin) => {
    const argv = ssh(host, command, user, remoteSshOptions(identityFile, controlPath))
    return stdin === undefined ? run(argv) : run(argv, {stdin})
  }
}

/** `ssh -O exit` through the same socket, with the same options as the steps; it opens no new connection. */
export function closeMasterArgv(host: string, user: string, identityFile: string | undefined, controlPath: string) {
  const argv = ssh(host, 'unused', user, remoteSshOptions(identityFile, controlPath))
  return [...argv.slice(0, -2), '-O', 'exit', `${user}@${host}`]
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
  input: {privateKey: string | undefined; remoteUser: string},
  host: string,
  fn: (exec: RemoteExec, identityFile: string | undefined) => Promise<T>,
): Promise<T> {
  const control = deps.makeControlDir()
  const controlPath = join(control.path, 'cm')
  let identity: MaterializedIdentity | undefined
  let started = false
  try {
    identity =
      input.privateKey && input.privateKey.trim().length > 0 ? deps.materializeIdentity(input.privateKey) : undefined
    started = true
    return await fn(createRemoteExec(deps.run, host, input.remoteUser, identity?.path, controlPath), identity?.path)
  } finally {
    if (started) {
      try {
        // Finds no master when no step got as far as connecting; that is fine, it opens no connection.
        await deps.run(closeMasterArgv(host, input.remoteUser, identity?.path, controlPath))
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

/** Writes stdin to `path` with `mode`, only when it differs. The content never appears in the script or argv. */
export function managedFileScript(file: ManagedFile): string {
  const path = safePath(file.path)
  return `set -eu
# vault-step:file:${path}
t=$(mktemp /tmp/vault-prov.XXXXXX)
cat > "$t"
if [ -e ${path} ] && cmp -s "$t" ${path}; then
  rm -f "$t"
  echo VAULT_FILE_UNCHANGED
else
  install -D -m ${file.mode} "$t" ${path}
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
