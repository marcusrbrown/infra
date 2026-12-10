import {appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

// ---------------------------------------------------------------------------
// Pure-logic helpers
// ---------------------------------------------------------------------------

/** Options shared by the SSH/SCP command builders. */
export interface SshCommandOptions {
  /** Path to a private-key file. When set, the command pins it with `-i` + `IdentitiesOnly=yes`. */
  identityFile?: string
  /**
   * Path to an SSH certificate for `identityFile` (a key signed by the store's CA). With it the command also passes
   * `CertificateFile` and `IdentityAgent=none`, so the agent's static keys are not offered. Ignored without
   * `identityFile`: a certificate is never offered on its own.
   */
  certificateFile?: string
}

/** OpenSSH connection multiplexing: every call that carries the same `path` shares one TCP connection. */
export interface SshControlOptions {
  /** Control socket path. Keep it short: unix socket paths are limited to about 104 bytes on macOS. */
  path: string
  /** `ControlPersist` value (e.g. `120s`): how long the master outlives its last client. */
  persist: string
}

/** Options for `ssh()` and `scp()`; `waitForSsh` never multiplexes. */
export interface SshExecOptions extends SshCommandOptions {
  control?: SshControlOptions | undefined
}

/** How long a shared master outlives its last client. Same value as the traces provisioner and deploy. */
export const SSH_CONTROL_PERSIST = '120s'

/**
 * The droplet image ships `ufw limit 22/tcp`: the sixth new connection from one source within 30 seconds is refused.
 * A key scan opens several connections, so a run waits this long before each scan and again after the last one.
 */
export const SSH_SCAN_PAUSE_MS = 35_000

// Options that make a call share (or become) the master connection at `control.path`. A certificate call with no
// `control` is one connection of its own: the operator's ssh config may say `ControlMaster auto`, and a certificate
// call must not ride (or leave) a master that outlives the certificate or that another credential opened.
function controlFlags(opts: SshExecOptions | undefined): string[] {
  const control = opts?.control
  if (control) {
    return ['-o', 'ControlMaster=auto', '-o', `ControlPath=${control.path}`, '-o', `ControlPersist=${control.persist}`]
  }
  return opts?.identityFile && opts.certificateFile ? ['-o', 'ControlMaster=no', '-o', 'ControlPath=none'] : []
}

// When an identity file is provided, pin it and stop SSH from offering agent keys
// (avoids MaxAuthTries lockout when many keys are loaded). Empty otherwise.
function identityFlags(opts?: SshCommandOptions): string[] {
  if (!opts?.identityFile) return []
  if (opts.certificateFile) {
    // `-F /dev/null`: the user's ssh config is not read, so only the issued key and certificate can be offered.
    return [
      '-F',
      '/dev/null',
      '-i',
      opts.identityFile,
      '-o',
      `CertificateFile=${opts.certificateFile}`,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
    ]
  }
  return ['-i', opts.identityFile, '-o', 'IdentitiesOnly=yes']
}

/**
 * Builds an SSH command array with standard BatchMode/StrictHostKeyChecking/ConnectTimeout flags.
 * When opts.identityFile is set, prepends `-i <path>` and `-o IdentitiesOnly=yes`.
 * When opts.control is set, adds `ControlMaster=auto`, `ControlPath` and `ControlPersist` after the other options.
 */
export function ssh(host: string, command: string, user: string, opts?: SshExecOptions): string[] {
  return [
    'ssh',
    ...identityFlags(opts),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ConnectTimeout=10',
    ...controlFlags(opts),
    `${user}@${host}`,
    command,
  ]
}

/**
 * Builds an SCP command array with standard BatchMode/StrictHostKeyChecking/ConnectTimeout flags.
 * When opts.identityFile is set, prepends `-i <path>` and `-o IdentitiesOnly=yes`.
 * When opts.control is set, adds the same multiplexing options as `ssh()`, so a copy rides the shared connection.
 */
export function scp(host: string, source: string, target: string, user: string, opts?: SshExecOptions): string[] {
  return [
    'scp',
    ...identityFlags(opts),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ConnectTimeout=10',
    ...controlFlags(opts),
    source,
    `${user}@${host}:${target}`,
  ]
}

/**
 * `ssh -O exit` on the socket: asks the master to leave. It makes no connection, so it needs neither the identity
 * nor the host keys; the host only names the master to ssh. A missing master is an error the caller tolerates.
 */
export function closeMasterArgv(host: string, user: string, controlPath: string): string[] {
  return ['ssh', '-o', 'BatchMode=yes', '-o', `ControlPath=${controlPath}`, '-O', 'exit', `${user}@${host}`]
}

/**
 * Runs `body` with one SSH master that every call carrying `control` shares, so the whole body is one connection.
 * The socket lives in a private (0700) directory directly under /tmp: the macOS temp directory is too long for a
 * unix socket path (about 104 bytes). The master is closed (`ssh -O exit`) and the directory removed when `body`
 * ends, by returning or by throwing. Nothing in `body` may end the process: `process.exit` skips that clean-up.
 */
export async function withSshControl<T>(
  host: string,
  user: string,
  body: (control: SshControlOptions) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync('/tmp/infra-cm-')
  chmodSync(directory, 0o700)
  const path = join(directory, 'cm')
  try {
    return await body({path, persist: SSH_CONTROL_PERSIST})
  } finally {
    try {
      // Finds no master when no call got as far as connecting; that opens no connection either.
      const proc = Bun.spawn(closeMasterArgv(host, user, path), {
        stdout: 'pipe',
        stderr: 'pipe',
        signal: AbortSignal.timeout(5000),
      })
      await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    } catch {
      // The master also exits on its own after ControlPersist.
    }
    rmSync(directory, {recursive: true, force: true})
  }
}

/** A materialized private-key file plus a best-effort cleanup callback. */
export interface MaterializedIdentity {
  path: string
  cleanup: () => void
}

/**
 * Writes a private key to a 0600 temp file (with a guaranteed single trailing newline)
 * and returns its path plus an idempotent best-effort cleanup callback. The trailing
 * newline guards against env/secret injection stripping it (OpenSSH rejects keys without it).
 */
export function materializeIdentityFile(privateKey: string): MaterializedIdentity {
  const dir = mkdtempSync(join(tmpdir(), 'infra-ssh-key-'))
  const path = join(dir, 'id')
  const cleanup = (): void => {
    try {
      rmSync(dir, {recursive: true, force: true})
    } catch {
      // Best-effort: a missing temp dir (already cleaned) is fine.
    }
  }
  try {
    const contents = privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`
    writeFileSync(path, contents, {mode: 0o600})
    chmodSync(path, 0o600)
  } catch (error) {
    // Don't leave a partial 0600 key (or its temp dir) behind on write failure.
    cleanup()
    throw error
  }
  return {path, cleanup}
}

/**
 * Sleeps for the given number of milliseconds.
 */
export async function sleep(ms: number): Promise<void> {
  await new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

// ---------------------------------------------------------------------------
// Spawn-based helpers
// ---------------------------------------------------------------------------

/**
 * Runs a command, streams stdout, exits process on non-zero exit code.
 */
export async function run(label: string, command: string[]): Promise<void> {
  console.log(`\u001B[1;34m==>\u001B[0m ${label}`)
  const proc = Bun.spawn(command, {stdout: 'pipe', stderr: 'pipe'})
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (stdout.trim()) console.log(stdout.trim())
  if (code !== 0) {
    console.error(`\u001B[1;31mFAILED:\u001B[0m ${label}`)
    if (stderr.trim()) console.error(stderr.trim())
    throw new Error(`${label} failed: ${stderr.trim() || `exit code ${code}`}`)
  }
}

/**
 * Runs a command and returns trimmed stdout. Throws on non-zero exit with stderr message.
 */
export async function runCapture(command: string[]): Promise<string> {
  const proc = Bun.spawn(command, {stdout: 'pipe', stderr: 'pipe'})
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) {
    throw new Error(stderr.trim() || `Command failed: ${command.join(' ')}`)
  }
  return stdout.trim()
}

export interface ValidateDoctlOptions {
  /** When true, also runs `doctl account get` to verify authentication. */
  checkAuth?: boolean
}

/**
 * Checks that doctl is available on PATH. Throws with install instructions if not.
 * When opts.checkAuth is true, also runs `doctl account get`.
 */
export async function validateDoctl(opts?: ValidateDoctlOptions): Promise<void> {
  if (!Bun.which('doctl')) {
    throw new Error(
      'doctl is required. Install it first: https://docs.digitalocean.com/reference/doctl/how-to/install/',
    )
  }

  if (opts?.checkAuth) {
    await runCapture(['doctl', 'account', 'get'])
  }
}

/**
 * Checks whether a droplet with the given name exists in the DigitalOcean account.
 */
export async function dropletExists(name: string): Promise<boolean> {
  const proc = Bun.spawn(['doctl', 'compute', 'droplet', 'list', '--format', 'Name', '--no-header'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) {
    throw new Error(stderr.trim() || 'Failed to list droplets')
  }
  const names = stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  return names.includes(name)
}

/**
 * Finds the SSH key fingerprint for the named key in the DigitalOcean account.
 * Matches by name (supports names with internal whitespace).
 * Throws a helpful error if the key is not found.
 */
export interface GetSshFingerprintOptions {
  /** Env var name to mention in the not-found error message, e.g. 'CLIPROXY_SSH_KEY_NAME'. */
  envVarName?: string
  /** Default key name to mention in the not-found error message, e.g. 'fro-bot-cliproxy'. */
  defaultKeyName?: string
}

export async function getSshFingerprint(name: string, opts?: GetSshFingerprintOptions): Promise<string> {
  const raw = await runCapture(['doctl', 'compute', 'ssh-key', 'list', '--format', 'Name,FingerPrint', '--no-header'])

  // Each row: "<Name padded with spaces>  <FingerPrint>"
  // The Name column can contain spaces, @, and dots, so we treat the last
  // whitespace-delimited token as the fingerprint and everything before it as the name.
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const lastSpace = trimmed.lastIndexOf(' ')
    if (lastSpace === -1) continue
    const rowName = trimmed.slice(0, lastSpace).trim()
    const fingerprint = trimmed.slice(lastSpace + 1).trim()
    if (rowName === name) {
      return fingerprint
    }
  }

  const remediation =
    opts?.envVarName && opts?.defaultKeyName
      ? ` or set ${opts.envVarName} to override the default ("${opts.defaultKeyName}")`
      : ''
  throw new Error(
    `SSH key named "${name}" not found in DigitalOcean account. ` +
      `Run \`doctl compute ssh-key list\` to see available keys${remediation}.`,
  )
}

export interface RetryOptions {
  maxAttempts?: number
  intervalMs?: number
}

/**
 * Polls doctl for the droplet's public IPv4 address until it appears.
 * Defaults: 20 attempts × 5000ms.
 */
export async function getDropletIpWithWait(dropletName: string, opts?: RetryOptions): Promise<string> {
  const maxAttempts = opts?.maxAttempts ?? 20
  const intervalMs = opts?.intervalMs ?? 5_000

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const ip = await runCapture([
      'doctl',
      'compute',
      'droplet',
      'get',
      dropletName,
      '--format',
      'PublicIPv4',
      '--no-header',
    ])
    if (ip) {
      return ip
    }
    await sleep(intervalMs)
  }

  throw new Error('Timed out waiting for droplet IPv4 address')
}

/** Options for `waitForSsh`: retry policy plus optional SSH identity pinning. */
export interface WaitForSshOptions extends RetryOptions, SshCommandOptions {}

/**
 * Waits for SSH connectivity to the given host.
 * Defaults: 24 attempts × 5000ms.
 */
export async function waitForSsh(host: string, user: string, opts?: WaitForSshOptions): Promise<void> {
  const maxAttempts = opts?.maxAttempts ?? 24
  const intervalMs = opts?.intervalMs ?? 5_000
  const sshOpts: SshCommandOptions = {identityFile: opts?.identityFile, certificateFile: opts?.certificateFile}

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const proc = Bun.spawn(ssh(host, 'echo ready', user, sshOpts), {stdout: 'pipe', stderr: 'pipe'})
    const code = await proc.exited
    if (code === 0) {
      return
    }
    await sleep(intervalMs)
  }

  throw new Error('Timed out waiting for SSH connectivity to droplet')
}

export interface PinHostKeysOptions {
  /** Marker line written before the key block, used for idempotency detection. */
  marker: string
  /**
   * Wait this long before EACH of the two scans. Opt-in, for hosts whose SSH is rate limited
   * (e.g. `ufw limit 22/tcp`: six connections per 30 seconds, and each scan opens one per key type).
   */
  pauseBeforeScanMs?: number
  /** Sleep used for the pause. Defaults to this module's `sleep`. */
  sleep?: (ms: number) => Promise<void>
  /** Test seam: runs one scan command and returns its output. Defaults to `runCapture`. */
  scan?: (command: string[]) => Promise<string>
  /**
   * Scans the address alone and writes only its hashed entry; `domain` is not scanned. For a copy reached by IP into a
   * temporary file: the messages name that file and do not mention `.github/known_hosts`.
   */
  ipOnly?: boolean
}

/** True when `pinHostKeys` would skip: the marker is already in the known_hosts file, so no scan connects. */
export function hostKeysPinned(knownHostsPath: string, marker: string): boolean {
  return readFileSync(knownHostsPath, 'utf-8').includes(marker)
}

/**
 * Appends domain (unhashed) and IP (hashed) host key entries to the given known_hosts file.
 * Idempotent: if the marker is already present, skips the append.
 */
export async function pinHostKeys(
  domain: string,
  ip: string,
  knownHostsPath: string,
  opts: PinHostKeysOptions,
): Promise<void> {
  const {marker} = opts

  if (hostKeysPinned(knownHostsPath, marker)) {
    console.log(`\u001B[1;34m==>\u001B[0m Host keys already pinned for ${ip}`)
    return
  }

  const scanRunner = opts.scan ?? runCapture
  const pause = opts.pauseBeforeScanMs ?? 0
  const wait = opts.sleep ?? sleep
  const scan = async (command: string[]): Promise<string> => {
    if (pause > 0) await wait(pause)
    return scanRunner(command)
  }
  const domainKeys = opts.ipOnly === true ? '' : await scan(['ssh-keyscan', domain])
  const ipKeys = await scan(['ssh-keyscan', '-H', ip])

  if (!domainKeys.trim() && !ipKeys.trim()) {
    console.warn(
      `Both ssh-keyscan calls returned empty output for domain=${domain} ip=${ip}. Skipping known_hosts pin.`,
    )
    return
  }

  if (opts.ipOnly === true) {
    appendFileSync(knownHostsPath, `\n${marker}\n${ipKeys}\n`)
    console.log(`\u001B[1;32m✓\u001B[0m Pinned host keys for ${ip} in ${knownHostsPath}`)
    return
  }
  const newBlock = `\n${marker}\n${domainKeys}\n${ipKeys}\n`
  appendFileSync(knownHostsPath, newBlock)
  console.log(`\u001B[1;32m✓\u001B[0m Pinned host keys for ${ip} / ${domain} in .github/known_hosts`)
  console.log('  Commit the updated .github/known_hosts before running CI deploy.')
}
