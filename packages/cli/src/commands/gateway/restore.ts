import type {goke} from 'goke'

import {mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'

import {z} from 'zod'

import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess, type SshAccessDeps} from '../../lib/ssh-identity'
import {hostForCommand} from '../../lib/status-ssh'
import {validateGatewayHost} from './host'
import {checkVolumeProbeResult, MITMPROXY_CERTS_VOLUME, volumeProbeCommand} from './volume'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const CA_CERT_FILE = 'mitmproxy-ca-cert.pem'
const CA_KEY_FILE = 'mitmproxy-ca.pem'
const COMPOSE_PROJECT_DIR = '/opt/gateway/deploy'
const EXPECTED_ARCHIVE_FILES = new Set([CA_CERT_FILE, CA_KEY_FILE])

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RestoreSpawnOptions {
  env: Record<string, string>
  stdout: 'pipe'
  stderr: 'pipe'
  /** Aborting kills the child. Only the close carries one: it is the one call the restore stops waiting for. */
  signal?: AbortSignal
}

export type RestoreSpawnFn = (
  cmd: string[],
  opts: RestoreSpawnOptions,
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
}

export interface RestoreOpts {
  host: string
  input: string
  includeCa: boolean
}

export type RestoreResult = {ok: true; confirmed: true} | {ok: false; error: string}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * How long the master outlives the last call that used it. The master is closed explicitly when the restore ends,
 * so this only matters when the process is killed first. A running step (the compose restart) holds the connection
 * open; this only bridges the local gap between two calls.
 */
const CONTROL_PERSIST = '30s'

/** The most the `ssh -O exit` may take before the restore stops waiting for it. */
export const CLOSE_TIMEOUT_MS = 5000

/** Short and under `/tmp`: a unix socket path is limited to about 104 bytes on macOS, and `os.tmpdir()` is long there. */
const CONTROL_ROOT = '/tmp'

/** Host-key options every ssh and scp call carries, the close included. Pinned keys only, never weakened. */
function hostKeyArgs(): string[] {
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', ...buildKnownHostsArgs()]
}

/**
 * The droplet runs `ufw limit 22/tcp`: the sixth new connection from one source within 30 seconds is refused. A
 * restore makes eight ssh calls and one scp, so every call shares the master at `controlPath` (`ControlMaster=auto`:
 * the first call opens it, the rest ride it) and the restore is one connection.
 */
function controlArgs(controlPath: string): string[] {
  return ['-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPath}`, '-o', `ControlPersist=${CONTROL_PERSIST}`]
}

/** How the restore reaches the host: the socket, who it logs in as, and the identity arguments (none on a static host). */
interface Control {
  path: string
  user: string
  identity: string[]
}

/** Returns the argv array for an SSH command to the given host, over the shared master. */
function sshCommand(host: string, remote: string, control: Control): string[] {
  return ['ssh', ...hostKeyArgs(), ...controlArgs(control.path), ...control.identity, `${control.user}@${host}`, remote]
}

/** `ssh -O exit` on the socket: asks the master to leave. It makes no connection of its own. */
function closeCommand(host: string, control: Control): string[] {
  return ['ssh', ...hostKeyArgs(), '-o', `ControlPath=${control.path}`, '-O', 'exit', `${control.user}@${host}`]
}

async function spawnText(
  spawn: RestoreSpawnFn,
  cmd: string[],
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<{stdout: string; stderr: string; exitCode: number}> {
  const child = spawn(cmd, {env, stdout: 'pipe', stderr: 'pipe', ...(signal === undefined ? {} : {signal})})
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {stdout, stderr, exitCode}
}

/**
 * Validates that the local tarball contains exactly the two expected CA files
 * and nothing else. Uses `tar -tf` to list contents without extracting.
 * Returns an error string if invalid, or undefined if valid.
 */
export function validateBackupArchive(
  inputPath: string,
  spawn: RestoreSpawnFn,
  env: Record<string, string>,
): Promise<string | undefined> {
  return spawnText(spawn, ['tar', '-tf', inputPath], env).then(result => {
    if (result.exitCode !== 0) {
      return `Cannot read archive (tar -tf exit ${result.exitCode}): ${result.stderr.trim() || 'unknown error'}`
    }
    const listed = result.stdout
      .split('\n')
      .map(f => f.trim())
      .filter(Boolean)
    const listedSet = new Set(listed)
    const missing = [...EXPECTED_ARCHIVE_FILES].filter(f => !listedSet.has(f))
    const extra = listed.filter(f => !EXPECTED_ARCHIVE_FILES.has(f))
    if (missing.length > 0 || extra.length > 0) {
      const parts: string[] = []
      if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`)
      if (extra.length > 0) parts.push(`unexpected: ${extra.join(', ')}`)
      return `Backup archive is malformed — ${parts.join('; ')}`
    }
    return undefined
  })
}

// ─── Core logic ───────────────────────────────────────────────────────────────

function defaultSpawn(cmd: string[], opts: RestoreSpawnOptions): ReturnType<RestoreSpawnFn> {
  return Bun.spawn(cmd, opts) as ReturnType<RestoreSpawnFn>
}

export interface RestoreRuntimeOptions {
  /** How long the restore waits for the master to close before it moves on. Defaults to `CLOSE_TIMEOUT_MS`. */
  closeTimeoutMs?: number
}

export async function restoreGatewayCa(
  opts: RestoreOpts,
  spawn: RestoreSpawnFn = defaultSpawn,
  runtime: RestoreRuntimeOptions = {},
  access?: SshAccessDeps,
): Promise<RestoreResult> {
  if (!opts.includeCa) {
    return {ok: false, error: 'Only CA restore is currently supported; --no-include-ca is not accepted'}
  }

  // Validate input file is non-empty before SSHing
  const inputFile = Bun.file(opts.input)
  const inputSize = inputFile.size

  if (inputSize === 0) {
    return {ok: false, error: `Input file is empty: ${opts.input}`}
  }

  // Validate host before any SSH invocation
  validateGatewayHost(opts.host)

  // The host pins come first: with none, nothing is signed and no directory is made.
  hostKeyArgs()

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    ...(process.env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK} : {}),
  }

  // COR1: Validate archive contents before touching the remote — fail fast before SCP
  const archiveError = await validateBackupArchive(opts.input, spawn, env)
  if (archiveError !== undefined) {
    return {ok: false, error: archiveError}
  }

  // One connection for the whole restore: the socket lives in a private (0700) directory, and the master is
  // closed and the directory removed when the restore ends, by returning or by throwing.
  const directory = mkdtempSync(join(CONTROL_ROOT, 'gw-'))
  try {
    // The operator tier: with the host's certificate flag on, this is where Touch ID is asked, once. The key and the
    // certificate go in the directory that holds the control socket, so one removal takes all three.
    const opened = await openSshAccess(
      {app: 'gateway', tier: 'operator', command: 'gateway restore', target: 'gateway'},
      {...access, directory},
    )
    if (!opened.ok) return {ok: false, error: opened.message}
    const ssh = opened.access
    const certificate = ssh.mode === 'certificate'
    const control: Control = {
      path: join(directory, 'cm'),
      user: certificate ? ssh.user : 'root',
      identity: certificate ? ssh.identityArgs : [],
    }
    // A certificate connection never carries the agent: its environment is the access's own.
    const sshEnv = certificate ? ssh.env : env
    try {
      return await restoreOverControl(opts, spawn, sshEnv, control)
    } finally {
      await closeMaster(spawn, opts.host, control, sshEnv, runtime.closeTimeoutMs ?? CLOSE_TIMEOUT_MS)
      ssh.cleanup()
    }
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
}

/**
 * Ask the master to exit, for at most `timeoutMs`. A master that is already gone, a spawner that fails, or a master
 * that stops answering is not an error: it also exits on its own, `ControlPersist` after the last call. The abort
 * kills the `ssh -O exit`; the race stops the wait even for a child that ignores the abort, so the close can never
 * hold back the restore's own result or error.
 */
async function closeMaster(
  spawn: RestoreSpawnFn,
  host: string,
  controlPath: Control,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve()
    }, timeoutMs)
  })
  try {
    await Promise.race([spawnText(spawn, closeCommand(host, controlPath), env, controller.signal), bound])
  } catch {
    // The master exits by itself, ControlPersist after the last call.
  } finally {
    clearTimeout(timer)
  }
}

async function restoreOverControl(
  opts: RestoreOpts,
  spawn: RestoreSpawnFn,
  env: Record<string, string>,
  controlPath: Control,
): Promise<RestoreResult> {
  // Fail closed: `docker run -v <missing>` would create a stray empty volume and the real CA
  // would never be restored. Probe before anything is copied to the host.
  const probeResult = await spawnText(
    spawn,
    sshCommand(opts.host, volumeProbeCommand(MITMPROXY_CERTS_VOLUME), controlPath),
    env,
  )
  const probeError = checkVolumeProbeResult(MITMPROXY_CERTS_VOLUME, probeResult)
  if (probeError !== undefined) {
    return {ok: false, error: probeError}
  }

  // SEC2: Generate an unguessable remote tmp path via mktemp on the droplet
  const mktempResult = await spawnText(
    spawn,
    sshCommand(opts.host, 'mktemp -t gateway-ca-restore-XXXXXX.tar', controlPath),
    env,
  )
  if (mktempResult.exitCode !== 0) {
    return {
      ok: false,
      error: `mktemp failed on remote (exit ${mktempResult.exitCode}): ${mktempResult.stderr.trim() || 'unknown error'}`,
    }
  }
  const tmpRemote = mktempResult.stdout.trim()

  // SCP the tarball to the unguessable remote path
  const scpCmd = [
    'scp',
    ...hostKeyArgs(),
    ...controlArgs(controlPath.path),
    ...controlPath.identity,
    opts.input,
    `${controlPath.user}@${opts.host}:${tmpRemote}`,
  ]

  let primaryError: RestoreResult | undefined

  try {
    const scpResult = await spawnText(spawn, scpCmd, env)
    if (scpResult.exitCode !== 0) {
      primaryError = {
        ok: false,
        error: `SCP failed (exit ${scpResult.exitCode}): ${scpResult.stderr.trim() || 'unknown error'}`,
      }
      return primaryError
    }

    // Defense-in-depth: chmod 600 the SCP'd file on the remote before docker run
    const chmodResult = await spawnText(spawn, sshCommand(opts.host, `chmod 600 ${tmpRemote}`, controlPath), env)
    if (chmodResult.exitCode !== 0) {
      primaryError = {
        ok: false,
        error: `chmod 600 on remote failed (exit ${chmodResult.exitCode}): ${chmodResult.stderr.trim() || 'unknown error'}`,
      }
      return primaryError
    }

    // Extract the tarball into the existing mitmproxy-certs volume (fro-bot_mitmproxy-certs)
    const extractResult = await spawnText(
      spawn,
      sshCommand(
        opts.host,
        `docker run --rm -v ${MITMPROXY_CERTS_VOLUME}:/dst -v ${tmpRemote}:/src.tar:ro alpine sh -c 'tar -xf /src.tar -C /dst'`,
        controlPath,
      ),
      env,
    )
    if (extractResult.exitCode !== 0) {
      primaryError = {
        ok: false,
        error: `docker run extract failed (exit ${extractResult.exitCode}): ${extractResult.stderr.trim() || 'unknown error'}`,
      }
      return primaryError
    }

    // Restart mitmproxy and gateway services
    const restartResult = await spawnText(
      spawn,
      sshCommand(
        opts.host,
        `docker compose --project-directory ${COMPOSE_PROJECT_DIR} restart mitmproxy gateway`,
        controlPath,
      ),
      env,
    )
    if (restartResult.exitCode !== 0) {
      primaryError = {
        ok: false,
        error: `docker compose restart failed (exit ${restartResult.exitCode}): ${restartResult.stderr.trim() || 'unknown error'}`,
      }
      return primaryError
    }

    // Byte-equal confirmation: read cert and key from inside the volume
    const [certResult, keyResult] = await Promise.all([
      spawnText(
        spawn,
        sshCommand(
          opts.host,
          `docker run --rm -v ${MITMPROXY_CERTS_VOLUME}:/src:ro alpine cat /src/${CA_CERT_FILE}`,
          controlPath,
        ),
        env,
      ),
      spawnText(
        spawn,
        sshCommand(
          opts.host,
          `docker run --rm -v ${MITMPROXY_CERTS_VOLUME}:/src:ro alpine cat /src/${CA_KEY_FILE}`,
          controlPath,
        ),
        env,
      ),
    ])

    if (certResult.exitCode !== 0 || keyResult.exitCode !== 0) {
      primaryError = {
        ok: false,
        error: `Confirmation read failed — cert exit ${certResult.exitCode}, key exit ${keyResult.exitCode}`,
      }
      return primaryError
    }

    // Extract cert and key from the local tarball for comparison
    const localCertProc = Bun.spawnSync(['tar', '-xOf', opts.input, CA_CERT_FILE])
    const localKeyProc = Bun.spawnSync(['tar', '-xOf', opts.input, CA_KEY_FILE])

    const localCert = new TextDecoder().decode(localCertProc.stdout)
    const localKey = new TextDecoder().decode(localKeyProc.stdout)

    if (certResult.stdout !== localCert || keyResult.stdout !== localKey) {
      primaryError = {
        ok: false,
        error: `Confirmation mismatch: restored CA content does not match input tarball. The volume may be in an inconsistent state.`,
      }
      return primaryError
    }

    return {ok: true, confirmed: true}
  } finally {
    // Always clean up the tmp file from the droplet; never let cleanup mask the primary failure
    try {
      await spawnText(spawn, sshCommand(opts.host, `rm -f ${tmpRemote}`, controlPath), env)
    } catch (error) {
      console.error(`Cleanup also failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerGatewayRestore(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'gateway restore',
      'Restore the mitmproxy CA certificate and private key from a local tarball into the gateway Docker volume. Restarts mitmproxy and gateway services after restore and confirms byte-equal content before reporting success.',
    )
    .option('--input <file>', z.string().describe('Path to the tarball produced by `gateway backup --include-ca`.'))
    .required()
    .option(
      '--include-ca',
      z
        .boolean()
        .default(true)
        .describe('Restore the mitmproxy CA certificate and private key. Currently the only supported restore target.'),
    )
    .example('# Restore CA from a backup tarball')
    .example('infra gateway restore --input apps/gateway/.local/mitmproxy-ca.tar')
    .example('# Restore CA from a custom path')
    .example('infra gateway restore --input /secure/backup/mitmproxy-ca.tar --include-ca')
    .action(async options => {
      const resolved = await hostForCommand({
        app: 'gateway',
        label: 'Gateway',
        storeKey: 'GATEWAY_HOST',
        envKeys: ['GATEWAY_HOST'],
        env: process.env,
      })
      if (!resolved.ok) {
        console.error(resolved.message)
        process.exitCode = 1
        return
      }
      const {host} = resolved

      const input = options.input
      const includeCa = options.includeCa !== false

      const result = await restoreGatewayCa({host, input, includeCa})

      if (!result.ok) {
        console.error(`Restore failed: ${result.error}`)
        process.exitCode = 1
        return
      }

      console.log('CA restore complete. Byte-equal confirmation passed.')
    })
}
