#!/usr/bin/env bun

import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {collectRun, ensureCaTrust, type CaTrustDeployOption} from '@marcusrbrown/infra-shared/server/ssh-ca-reconcile'
import {
  certControlPersist,
  certModeActive,
  SSH_CERT_DIR_ENV,
  sshIdentityArgs,
  useCertPolicy,
} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'
import {closeControlMaster, trackSshUse} from '@marcusrbrown/infra-shared/server/ssh-control'

import {validateUmamiHost} from './host'

// ─── Umami API endpoint constants ─────────────────────────────────────────────
// Verified against the umami-software/umami source for the pinned deploy
// image: POST /api/auth/login {username,password} → 200 {token} on success,
// 401 on bad credentials. POST /api/me/password {currentPassword,newPassword} →
// 200 on success, 400 on bad current password, 401 unauthenticated.
const UMAMI_LOGIN_PATH = '/api/auth/login'
const UMAMI_PASSWORD_PATH = '/api/me/password'

// ─── Remote paths ─────────────────────────────────────────────────────────────

const REMOTE_DIR = '/opt/umami'
const REMOTE_ENV_PATH = `${REMOTE_DIR}/.env`
const REMOTE_COMPOSE_PATH = `${REMOTE_DIR}/docker-compose.yaml`
const REMOTE_CONFIG_DIR = `${REMOTE_DIR}/config`
const REMOTE_CADDYFILE_PATH = `${REMOTE_CONFIG_DIR}/Caddyfile`
const REMOTE_FINGERPRINT_PATH = `${REMOTE_DIR}/.db-password-fingerprint`
const REMOTE_RETENTION_DIR = `${REMOTE_DIR}/retention`
const REMOTE_RETENTION_RELEASES_DIR = `${REMOTE_RETENTION_DIR}/releases`
const REMOTE_RETENTION_STAGING_DIR = `${REMOTE_RETENTION_DIR}/staging`
const REMOTE_RETENTION_SYSTEMD_STAGING_DIR = `${REMOTE_RETENTION_DIR}/systemd-staging`
const REMOTE_RETENTION_CURRENT_PATH = `${REMOTE_RETENTION_DIR}/current`
const REMOTE_RETENTION_SERVICE_PATH = '/etc/systemd/system/umami-retention.service'
const REMOTE_RETENTION_TIMER_PATH = '/etc/systemd/system/umami-retention.timer'
const DEFAULT_REMOTE_USER = 'root'

// ─── Fingerprint salt ─────────────────────────────────────────────────────────
// A fixed salt so the fingerprint is deterministic across deploys but not a
// raw hash of the password (adds a tiny bit of preimage resistance).
const FINGERPRINT_SALT = 'umami-db-pw-v1'

// ─── Shell metacharacter deny-list ────────────────────────────────────────────
// These characters are dangerous when interpolated into remote shell context.
const SHELL_METACHAR_RE = /[\n\r`$|;&'"\\]/

// ─── Types ───────────────────────────────────────────────────────────────────

/** Minimal subset of Bun.Subprocess used by this script. */
export interface SpawnResult {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  stdin?: {write: (data: Uint8Array) => void; end: () => void}
  exited: Promise<number>
}

export interface SpawnOpts {
  env: DeployEnv
  stdout: 'pipe'
  stderr: 'pipe'
  stdin?: 'pipe'
}

/** Injectable spawn function — defaults to Bun.spawn. */
export type SpawnFn = (cmd: string[], opts: SpawnOpts) => SpawnResult

export interface DeployEnv {
  readonly [key: string]: string
  PATH: string
  HOME: string
  UMAMI_DOMAIN: string
}

export interface DeployOpts {
  /**
   * Directory with the issued key and certificate of a certificate run (`INFRA_SSH_CERT_DIR`). Absent: the static
   * identity, as before.
   */
  sshCertDir?: string | undefined
  env?: Record<string, string>
  spawn?: SpawnFn
  /** Injectable parent root for the deploy workspace; defaults to os.tmpdir(). */
  tempRoot?: string
  /** Injectable DNS resolver — throws if host doesn't resolve. */
  resolve?: (host: string) => Promise<void>
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  sleep?: (ms: number) => Promise<void>
  /** Number of public HTTPS probe attempts (default: 6). */
  probeAttempts?: number
  /** Interval between probe attempts in ms (default: 10_000). */
  probeIntervalMs?: number
  /**
   * Keeps the host's CA trust current once the deploy is done (see `ssh-ca-reconcile.ts`). Absent: trust is left alone.
   * The entry point passes it; a test that calls `deploy()` does not touch the network.
   */
  caTrust?: CaTrustDeployOption
}

// ─── Exported helpers ─────────────────────────────────────────────────────────

/**
 * Validates that a secret value contains no shell metacharacters that would be
 * dangerous when interpolated into a remote shell context.
 *
 * @throws {Error} with the variable name and the offending character.
 */
export function validateSecretValue(value: string, name: string): void {
  const match = SHELL_METACHAR_RE.exec(value)
  if (match) {
    throw new Error(`${name} contains a disallowed shell metacharacter. Remove shell metacharacters before deploying.`)
  }
}

/** Validated, typed environment required for deploy. */
export interface ValidatedEnv {
  PATH: string
  HOME: string
  UMAMI_DOMAIN: string
  UMAMI_APP_SECRET: string
  UMAMI_DB_PASSWORD: string
  UMAMI_ADMIN_PASSWORD: string
  SSH_AUTH_SOCK?: string
  UMAMI_SSH_KEY?: string
}

/**
 * Validates all required environment variables are present and well-formed.
 * Calls validateUmamiHost on UMAMI_DOMAIN before any SSH argv is constructed.
 *
 * @throws {Error} with a specific message naming the missing/invalid variable.
 * @returns A typed ValidatedEnv with all required fields guaranteed non-empty.
 */
export function validateEnv(env: Record<string, string>): ValidatedEnv {
  const path = env.PATH
  if (!path) {
    throw new Error('PATH is required for deploy')
  }

  const home = env.HOME
  if (!home) {
    throw new Error('HOME is required for deploy')
  }

  // SSH context: local mode needs SSH_AUTH_SOCK; CI mode needs UMAMI_SSH_KEY
  // A certificate run carries its identity in the issued key and certificate: it needs neither an agent nor a static key.
  if (!certModeActive() && !env.SSH_AUTH_SOCK && !env.UMAMI_SSH_KEY) {
    throw new Error('SSH context is required: set SSH_AUTH_SOCK (local mode) or UMAMI_SSH_KEY (CI mode)')
  }

  const domain = env.UMAMI_DOMAIN
  if (!domain) {
    throw new Error('UMAMI_DOMAIN is required for deploy')
  }

  const appSecret = env.UMAMI_APP_SECRET
  if (!appSecret) {
    throw new Error('UMAMI_APP_SECRET is required for deploy')
  }

  const dbPassword = env.UMAMI_DB_PASSWORD
  if (!dbPassword) {
    throw new Error('UMAMI_DB_PASSWORD is required for deploy')
  }

  const adminPassword = env.UMAMI_ADMIN_PASSWORD
  if (!adminPassword) {
    throw new Error('UMAMI_ADMIN_PASSWORD is required for deploy')
  }

  if (adminPassword.length < 8) {
    throw new Error(
      'UMAMI_ADMIN_PASSWORD must be at least 8 characters — Umami v3.1.0 rejects shorter passwords on the password-change endpoint',
    )
  }

  // Validate host before any SSH argv construction
  validateUmamiHost(domain)

  return {
    PATH: path,
    HOME: home,
    UMAMI_DOMAIN: domain,
    UMAMI_APP_SECRET: appSecret,
    UMAMI_DB_PASSWORD: dbPassword,
    UMAMI_ADMIN_PASSWORD: adminPassword,
    ...(env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: env.SSH_AUTH_SOCK} : {}),
    ...(env.UMAMI_SSH_KEY ? {UMAMI_SSH_KEY: env.UMAMI_SSH_KEY} : {}),
  }
}

/**
 * Builds the contents of the remote .env file.
 * Secrets travel via SSH stdin — this function only assembles the string.
 *
 * G4: The DB password is percent-encoded in DATABASE_URL (URL-reserved chars
 * like @ : / # % would corrupt the connection string if left raw).
 * POSTGRES_PASSWORD stays raw — Postgres reads it literally from env.
 */
export function buildEnvFileContents(opts: {appSecret: string; dbPassword: string; domain: string}): string {
  const encodedDbPassword = encodeURIComponent(opts.dbPassword)
  return (
    `APP_SECRET=${opts.appSecret}\n` +
    `POSTGRES_PASSWORD=${opts.dbPassword}\n` +
    `DATABASE_URL=postgresql://umami:${encodedDbPassword}@db:5432/umami\n` +
    `UMAMI_DOMAIN=${opts.domain}\n`
  )
}

/**
 * Computes a salted SHA-256 fingerprint of the DB password.
 * The fingerprint is written to the remote sentinel file — never the password itself.
 */
export function computeDbPasswordFingerprint(password: string): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(`${FINGERPRINT_SALT}:${password}`)
  return hasher.digest('hex')
}

export interface RetentionRuntimeArtifacts {
  retentionScript: Uint8Array
  retentionCheckSql: Uint8Array
  retentionApplySql: Uint8Array
  retentionServiceUnit: Uint8Array
  retentionTimerUnit: Uint8Array
}

/** Computes the content address for one complete five-file retention deployment set. */
export function computeRetentionReleaseHash(artifacts: RetentionRuntimeArtifacts): string {
  const hasher = new Bun.CryptoHasher('sha256')

  for (const [name, contents] of [
    ['retention.sh', artifacts.retentionScript],
    ['retention-check.sql', artifacts.retentionCheckSql],
    ['retention.sql', artifacts.retentionApplySql],
    ['umami-retention.service', artifacts.retentionServiceUnit],
    ['umami-retention.timer', artifacts.retentionTimerUnit],
  ] as const) {
    hasher.update(`${name}\0`)
    hasher.update(contents)
    hasher.update('\0')
  }

  return hasher.digest('hex')
}

// ─── SSH helpers ──────────────────────────────────────────────────────────────

function sshCommand(host: string, command: string, keyPath?: string, controlPath?: string): string[] {
  return [
    'ssh',
    ...sshIdentityArgs(keyPath),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=yes',
    ...(controlPath
      ? [
          '-o',
          'ControlMaster=auto',
          '-o',
          `ControlPath=${controlPath}`,
          '-o',
          `ControlPersist=${certControlPersist('60s')}`,
        ]
      : []),
    `${DEFAULT_REMOTE_USER}@${host}`,
    command,
  ]
}

function scpCommand(
  localPath: string,
  host: string,
  remotePath: string,
  keyPath?: string,
  controlPath?: string,
): string[] {
  return [
    'scp',
    ...sshIdentityArgs(keyPath),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    ...(controlPath
      ? [
          '-o',
          'ControlMaster=auto',
          '-o',
          `ControlPath=${controlPath}`,
          '-o',
          `ControlPersist=${certControlPersist('60s')}`,
        ]
      : []),
    localPath,
    `${DEFAULT_REMOTE_USER}@${host}:${remotePath}`,
  ]
}

function buildDeployEnv(env: Record<string, string>): DeployEnv {
  return {
    PATH: env.PATH ?? '/usr/bin:/bin',
    HOME: env.HOME ?? '/root',
    UMAMI_DOMAIN: env.UMAMI_DOMAIN ?? '',
    ...(env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: env.SSH_AUTH_SOCK} : {}),
  }
}

function defaultSpawn(cmd: string[], opts: SpawnOpts): SpawnResult {
  return Bun.spawn(cmd, opts)
}

async function runCommand(
  label: string,
  command: string[],
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
): Promise<{stdout: string; stderr: string}> {
  console.warn(`\u001B[1;34m==>\u001B[0m ${label}`)

  const proc = spawnFn(command, {env: deployEnv, stdout: 'pipe', stderr: 'pipe'})

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (stdout.trim()) {
    console.warn(stdout.trim())
  }

  if (exitCode !== 0) {
    console.error(`\u001B[1;31mFAILED:\u001B[0m ${label}`)
    if (stderr.trim()) {
      console.error(stderr.trim())
    }
    throw new Error(`Command failed with exit code ${exitCode}: ${command.join(' ')}`)
  }

  return {stdout, stderr}
}

async function runCommandStatus(
  label: string,
  command: string[],
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
): Promise<{stdout: string; stderr: string; exitCode: number}> {
  console.warn(`\u001B[1;34m==>\u001B[0m ${label}`)

  const proc = spawnFn(command, {env: deployEnv, stdout: 'pipe', stderr: 'pipe'})
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (stdout.trim()) {
    console.warn(stdout.trim())
  }

  return {stdout, stderr, exitCode}
}

/**
 * Writes content to a remote path via SSH stdin pipe.
 * Content is NEVER placed in the shell command argv — it flows through stdin only.
 */
async function writeRemoteFile(
  label: string,
  host: string,
  remotePath: string,
  content: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  console.warn(`\u001B[1;34m==>\u001B[0m ${label}`)

  const proc = spawnFn(sshCommand(host, `umask 077; cat > '${remotePath}'`, keyPath, controlPath), {
    env: deployEnv,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'pipe',
  })

  if (!proc.stdin) {
    throw new Error(`Spawn did not provide stdin pipe for: ${label}`)
  }

  proc.stdin.write(new TextEncoder().encode(content))
  proc.stdin.end()

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (exitCode !== 0) {
    console.error(`\u001B[1;31mFAILED:\u001B[0m ${label}`)
    if (stderr.trim()) {
      console.error(stderr.trim())
    }
    throw new Error(`Command failed with exit code ${exitCode}: ${label}`)
  }

  if (stdout.trim()) {
    console.warn(stdout.trim())
  }
}

/**
 * Reads the remote DB-password fingerprint sentinel.
 *
 * G3: Distinguishes three states:
 *   - Sentinel absent (file-not-found, exit 1 with "No such file") → returns '' (first deploy)
 *   - Sentinel present (exit 0) → returns its hash
 *   - SSH/read failure (exit non-zero for a reason other than missing file) → throws
 *
 * Runs `cat <path>` WITHOUT `|| echo ''` so the exit code is meaningful.
 */
async function readRemoteFingerprint(
  host: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<string> {
  const proc = spawnFn(sshCommand(host, `cat '${REMOTE_FINGERPRINT_PATH}'`, keyPath, controlPath), {
    env: deployEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (exitCode === 0) {
    return stdout.trim()
  }

  // Distinguish file-not-found (first deploy) from SSH/permission failures.
  // "No such file" covers both Linux and macOS cat error messages.
  const combinedOutput = (stdout + stderr).toLowerCase()
  if (combinedOutput.includes('no such file')) {
    // Sentinel absent — legitimate first deploy
    return ''
  }

  // Any other non-zero exit is a transport or permission failure — fail closed.
  throw new Error(
    `Failed to read fingerprint sentinel from remote (exit ${exitCode}). ` +
      'This may indicate an SSH transport failure or permission error. ' +
      'Resolve the SSH connectivity issue before deploying.',
  )
}

/** Parsed result of a login-probe curl call: HTTP status and response body. */
interface LoginProbeResult {
  /** Parsed HTTP status code, or null if the trailing status line was missing/unparseable. */
  status: number | null
  /** Response body (everything before the trailing status line). */
  body: string
}

/**
 * Splits curl's stdout into the response body and the trailing HTTP status
 * code appended by `-w '\n%{http_code}'`. Returns a null status when the
 * trailer is missing or unparseable (e.g. the connection never reached an
 * HTTP response).
 */
function parseLoginProbeOutput(stdout: string): LoginProbeResult {
  const trimmed = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout
  const lastNewlineIdx = trimmed.lastIndexOf('\n')
  const statusLine = (lastNewlineIdx === -1 ? trimmed : trimmed.slice(lastNewlineIdx + 1)).trim()
  const body = lastNewlineIdx === -1 ? '' : trimmed.slice(0, lastNewlineIdx)
  const status = /^\d{3}$/.test(statusLine) ? Number(statusLine) : null
  return {status, body}
}

/** Extracts a non-empty `token` field from a JSON login response body, or null. */
function extractToken(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as {token?: string | null}
    return parsed.token ? parsed.token : null
  } catch {
    return null
  }
}

/**
 * Issues a single login-probe curl call: writes `requestBody` to stdin, reads
 * stdout to completion, and returns the curl exit code alongside the parsed
 * HTTP status/body from the `-w '\n%{http_code}'` trailer. Shared by every
 * login probe in `rotateAdminPassword` so status/body parsing is defined once.
 */
async function runLoginProbe(
  spawnFn: SpawnFn,
  cmd: string[],
  deployEnv: DeployEnv,
  requestBody: string,
): Promise<{exitCode: number} & LoginProbeResult> {
  const proc = spawnFn(cmd, {env: deployEnv, stdout: 'pipe', stderr: 'pipe', stdin: 'pipe'})

  if (!proc.stdin) {
    throw new Error('Spawn did not provide stdin pipe for admin login probe')
  }

  proc.stdin.write(new TextEncoder().encode(requestBody))
  proc.stdin.end()

  const stdout = await new Response(proc.stdout).text()
  const exitCode = await proc.exited

  return {exitCode, ...parseLoginProbeOutput(stdout)}
}

/**
 * Attempts to rotate the Umami admin password from the default 'umami' to
 * UMAMI_ADMIN_PASSWORD. Idempotent: if the default login is cleanly rejected
 * with HTTP 401, the password is already rotated — skip.
 *
 * G1 — fails CLOSED on any ambiguity, not just transport failure:
 *   - Every login probe (initial default login, new-password verification,
 *     default-password rejection verification) checks its curl exit code
 *     BEFORE interpreting the HTTP status: exit not in {0, 22} → THROW as a
 *     transport/connection failure. An unreachable container must never be
 *     misread as an HTTP status (an empty/garbled stdout could otherwise
 *     coincidentally parse as a plausible-looking status line).
 *   - HTTP 401 on the default login → skip (already rotated).
 *   - HTTP 200 with a token on the default login → proceed to update + verify.
 *   - HTTP 200 without a token (including 2FA partial-auth responses), or any
 *     other status (400/403/404/405/5xx/unparseable) → THROW. The coarse
 *     curl exit code alone cannot distinguish "wrong endpoint" from "already
 *     rotated", so every login probe checks the actual HTTP status too.
 *
 * G2 — called BEFORE Caddy starts (no public default-credential window).
 *
 * G5 — bearer token travels via stdin (curl config file), never argv.
 *
 * Exec reachability: curls run inside the umami container via
 * `docker compose exec -T umami curl ...` so port 3000 is reachable on the
 * internal compose network. The -T flag disables TTY so stdin piping works.
 */
async function rotateAdminPassword(
  host: string,
  adminPassword: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  console.warn('\u001B[1;34m==>\u001B[0m Attempting admin password rotation (idempotent)')

  // Step 1: Try default login. Append `-w '\n%{http_code}'` so the actual HTTP
  // status is the trailing line of stdout — curl's exit code alone (--fail-with-body
  // maps every HTTP >=400 to exit 22) cannot distinguish a clean 401 rejection
  // from a 404/500 that means the endpoint or server is broken. Body travels via
  // stdin; curl runs inside the umami container.
  const loginRequestBody = JSON.stringify({username: 'admin', password: 'umami'})
  const loginCmd = sshCommand(
    host,
    String.raw`cd ${REMOTE_DIR} && docker compose exec -T umami curl -s --fail-with-body -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' --data @- http://localhost:3000${UMAMI_LOGIN_PATH}`,
    keyPath,
    controlPath,
  )
  const {
    exitCode: loginExit,
    status: loginStatus,
    body: loginResponseBody,
  } = await runLoginProbe(spawnFn, loginCmd, deployEnv, loginRequestBody)

  // Non-zero exit outside {0, 22} means curl itself failed (connection refused,
  // ssh failure, etc.) before any HTTP response — credential state is unknown.
  if (loginExit !== 0 && loginExit !== 22) {
    throw new Error(
      `Cannot reach umami to verify/rotate admin credentials (exit ${loginExit}). ` +
        'Ensure the umami container is healthy before deploying.',
    )
  }

  if (loginStatus === 401) {
    // Clean HTTP auth rejection — password already rotated.
    console.warn(
      '\u001B[1;33m[info]\u001B[0m Default admin login rejected (HTTP 401) — password already rotated, skipping.',
    )
    return
  }

  if (loginStatus !== 200) {
    // Any other status (400/403/404/405/5xx) or an unparseable/missing status
    // line means we cannot tell whether the endpoint is even correct — fail closed.
    throw new Error(
      `Cannot determine admin credential state: default admin login returned HTTP ${loginStatus ?? 'unknown'}. ` +
        'Deploy failed closed rather than assume the password is already rotated.',
    )
  }

  const token = extractToken(loginResponseBody)

  if (!token) {
    // HTTP 200 without a token — e.g. a 2FA partial-auth response
    // ({requiresTwoFactor, partialToken}) — is ambiguous, not proof of rotation.
    throw new Error(
      'Cannot determine admin credential state: default admin login returned HTTP 200 without a token ' +
        '(possibly incomplete two-factor authentication). Deploy failed closed.',
    )
  }

  // Step 2: Write a curl config file inside the container via stdin so the
  // bearer token never appears in argv (G5). The config file is written to
  // /tmp/uc inside the umami container, used for the update curl, then removed.
  const curlConfigContent = `header = "Authorization: Bearer ${token}"\n`
  const writeCurlConfigCmd = sshCommand(
    host,
    `cd ${REMOTE_DIR} && docker compose exec -T umami sh -c 'umask 077; cat > /tmp/uc'`,
    keyPath,
    controlPath,
  )
  const writeCurlConfigProc = spawnFn(writeCurlConfigCmd, {
    env: deployEnv,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'pipe',
  })

  if (!writeCurlConfigProc.stdin) {
    throw new Error('Spawn did not provide stdin pipe for curl config write')
  }

  writeCurlConfigProc.stdin.write(new TextEncoder().encode(curlConfigContent))
  writeCurlConfigProc.stdin.end()

  await new Response(writeCurlConfigProc.stdout).text()
  const writeCurlConfigExit = await writeCurlConfigProc.exited

  if (writeCurlConfigExit !== 0) {
    throw new Error('Failed to write curl config file inside umami container for password update')
  }

  // Step 3: Update password. New password travels via stdin; token via curl config file.
  // Cleanup of /tmp/uc happens in the same sh -c regardless of curl exit code.
  const updateBody = JSON.stringify({currentPassword: 'umami', newPassword: adminPassword})
  const updateCmd = sshCommand(
    host,
    `cd ${REMOTE_DIR} && docker compose exec -T umami sh -c 'curl -s --fail-with-body -X POST -H '"'"'Content-Type: application/json'"'"' -K /tmp/uc --data @- http://localhost:3000${UMAMI_PASSWORD_PATH}; rc=$?; rm -f /tmp/uc; exit $rc'`,
    keyPath,
    controlPath,
  )
  const updateProc = spawnFn(updateCmd, {env: deployEnv, stdout: 'pipe', stderr: 'pipe', stdin: 'pipe'})

  if (!updateProc.stdin) {
    throw new Error('Spawn did not provide stdin pipe for password update')
  }

  updateProc.stdin.write(new TextEncoder().encode(updateBody))
  updateProc.stdin.end()

  await new Response(updateProc.stdout).text()
  const updateExit = await updateProc.exited

  if (updateExit !== 0) {
    throw new Error(`Admin password update failed (exit ${updateExit}). Deploy aborted.`)
  }

  // Step 4: Verify — re-login with the NEW password must succeed with HTTP 200
  // and a non-empty token. Any other status means rotation didn't take effect
  // as expected.
  const verifyNewRequestBody = JSON.stringify({username: 'admin', password: adminPassword})
  const verifyNewCmd = sshCommand(
    host,
    String.raw`cd ${REMOTE_DIR} && docker compose exec -T umami curl -s --fail-with-body -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' --data @- http://localhost:3000${UMAMI_LOGIN_PATH}`,
    keyPath,
    controlPath,
  )
  const {
    exitCode: verifyNewExit,
    status: verifyNewStatus,
    body: verifyNewResponseBody,
  } = await runLoginProbe(spawnFn, verifyNewCmd, deployEnv, verifyNewRequestBody)

  // Transport/connection failure must be diagnosed as such, first — an empty
  // stdout from a dropped connection would otherwise parse as an unparseable
  // status and get misreported as an HTTP problem.
  if (verifyNewExit !== 0 && verifyNewExit !== 22) {
    throw new Error(
      `Cannot reach umami to verify admin credential rotation (exit ${verifyNewExit}). ` +
        'Ensure the umami container is healthy before deploying.',
    )
  }

  if (verifyNewExit !== 0 || verifyNewStatus !== 200) {
    throw new Error(
      `Admin password rotation verification failed: new password login returned HTTP ${verifyNewStatus ?? 'unknown'} ` +
        '(expected 200). The password may not have been updated correctly. Investigate manually.',
    )
  }

  const verifyNewToken = extractToken(verifyNewResponseBody)

  if (!verifyNewToken) {
    throw new Error(
      'Admin password rotation verification failed: new password login returned no token. Investigate manually.',
    )
  }

  // Step 5: Verify — re-login with the DEFAULT password must now return exactly
  // HTTP 401. An arbitrary non-zero curl exit is not proof of rejection: a 404
  // or 5xx means verification itself is broken, not that rotation succeeded.
  const verifyDefaultRequestBody = JSON.stringify({username: 'admin', password: 'umami'})
  const verifyDefaultCmd = sshCommand(
    host,
    String.raw`cd ${REMOTE_DIR} && docker compose exec -T umami curl -s --fail-with-body -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' --data @- http://localhost:3000${UMAMI_LOGIN_PATH}`,
    keyPath,
    controlPath,
  )
  const {exitCode: verifyDefaultExit, status: verifyDefaultStatus} = await runLoginProbe(
    spawnFn,
    verifyDefaultCmd,
    deployEnv,
    verifyDefaultRequestBody,
  )

  // Transport/connection failure must be diagnosed as such, first — same
  // reasoning as step 4: an unreachable container is not proof of anything.
  if (verifyDefaultExit !== 0 && verifyDefaultExit !== 22) {
    throw new Error(
      `Cannot reach umami to verify admin credential rotation (exit ${verifyDefaultExit}). ` +
        'Ensure the umami container is healthy before deploying.',
    )
  }

  if (verifyDefaultExit === 0 && verifyDefaultStatus === 200) {
    // Default password still works — rotation did not stick.
    throw new Error(
      'Admin password rotation verification failed: default password still accepted after rotation. ' +
        'The password update may not have persisted. Investigate manually.',
    )
  }

  if (verifyDefaultExit !== 22 || verifyDefaultStatus !== 401) {
    throw new Error(
      `Admin password rotation could not be verified: default-password rejection check returned HTTP ${verifyDefaultStatus ?? 'unknown'} ` +
        '(expected 401). Investigate manually.',
    )
  }

  console.warn('\u001B[1;32m✓\u001B[0m Admin password rotated and verified successfully.')
}

/**
 * Default DNS resolver using Bun's built-in DNS.
 */
async function defaultResolve(host: string): Promise<void> {
  const results = await Bun.dns.lookup(host)
  if (!results || results.length === 0) {
    throw new Error(`DNS resolution returned no results for ${host}`)
  }
}

// ─── Main deploy orchestrator ─────────────────────────────────────────────────

/**
 * Deploys the Umami analytics stack to the remote droplet.
 *
 * Order of operations:
 * 1. Validate env (throws before any SSH on failure)
 * 2. DNS preflight
 * 3. ControlMaster SSH multiplexing setup
 * 4. Remote prep: mkdir -p /opt/umami/config
 * 5. DB-password fingerprint guard (G3: fails on SSH error, not just mismatch)
 * 6. Materialize /opt/umami/.env via SSH stdin
 * 7. scp docker-compose.yaml + Caddyfile
 * 8. docker compose pull (all images)
 * 9. docker compose up -d --wait db umami (internal only — Caddy NOT started yet)
 * 10. Admin password rotation (G1: fail-closed; G2: before Caddy; G5: token via stdin)
 * 11. docker compose up -d --wait caddy (now expose publicly)
 * 12. Write DB-password fingerprint sentinel (hash only, never password)
 * 13. Upload and validate retention artifacts and systemd units; daemon-reload;
 *     restart an active timer or start an already-enabled inactive timer
 * 14. Public HTTPS probe (warning-only on failure — Caddy ACME cert may still be issuing)
 */
export async function deploy(opts: DeployOpts = {}): Promise<void> {
  const restoreCertPolicy = useCertPolicy(opts.sshCertDir ?? process.env[SSH_CERT_DIR_ENV])
  try {
    await runDeploy(opts)
  } finally {
    restoreCertPolicy()
  }
}

async function runDeploy(opts: DeployOpts): Promise<void> {
  const env = opts.env ?? (process.env as Record<string, string>)
  const rawSpawn = opts.spawn ?? defaultSpawn
  // Tells the closing step whether any ssh ran: a deploy that stopped before its first connection has no master to end.
  const sshUse = trackSshUse(rawSpawn)
  const spawnFn = sshUse.spawn
  const resolveFn = opts.resolve ?? defaultResolve
  const fetchFn = opts.fetch ?? globalThis.fetch
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)))
  const probeAttempts = opts.probeAttempts ?? 6
  const probeIntervalMs = opts.probeIntervalMs ?? 10_000

  // Phase 1: Validate env — throws before any SSH on failure
  const validated = validateEnv(env)

  // After validateEnv passes, these are guaranteed non-empty strings
  const host = validated.UMAMI_DOMAIN
  const appSecret = validated.UMAMI_APP_SECRET
  const dbPassword = validated.UMAMI_DB_PASSWORD
  const adminPassword = validated.UMAMI_ADMIN_PASSWORD

  // Boundary-validate all secret values before any SSH
  validateSecretValue(appSecret, 'UMAMI_APP_SECRET')
  validateSecretValue(dbPassword, 'UMAMI_DB_PASSWORD')
  validateSecretValue(adminPassword, 'UMAMI_ADMIN_PASSWORD')

  // Phase 2: DNS preflight
  try {
    await resolveFn(host)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(`DNS preflight failed for ${host}: ${msg}`)
  }

  const deployEnv = buildDeployEnv(env)

  // CI mode: write UMAMI_SSH_KEY to a tmp file with mode 0o600.
  // Local mode: keyPath stays undefined; SSH_AUTH_SOCK is forwarded via deployEnv.
  let keyPath: string | undefined
  let tmpDir: string | undefined
  let closePath: string | undefined

  try {
    // Always create a tmpdir — used for ControlPath socket in both CI and local mode.
    tmpDir = mkdtempSync(join(opts.tempRoot ?? tmpdir(), 'umami-deploy-'))

    if (env.UMAMI_SSH_KEY) {
      keyPath = join(tmpDir, 'id')
      const keyContent = env.UMAMI_SSH_KEY.endsWith('\n') ? env.UMAMI_SSH_KEY : `${env.UMAMI_SSH_KEY}\n`
      writeFileSync(keyPath, keyContent, {mode: 0o600})
      // Defensive chmod in case umask narrowed the initial mode
      chmodSync(keyPath, 0o600)
    }

    // ControlPath socket lives inside tmpDir
    const controlPath = join(tmpDir, 'cm-%r@%h:%p')
    closePath = controlPath

    // Phase 3: Remote prep
    await runCommand(
      'Creating remote directories',
      sshCommand(host, `mkdir -p ${REMOTE_CONFIG_DIR}`, keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    // Phase 4: DB-password fingerprint guard (G3: SSH errors throw, not bypass)
    const currentFingerprint = computeDbPasswordFingerprint(dbPassword)
    const existingFingerprint = await readRemoteFingerprint(host, deployEnv, spawnFn, keyPath, controlPath)

    if (existingFingerprint && existingFingerprint !== currentFingerprint) {
      throw new Error(
        'DB password fingerprint mismatch: the UMAMI_DB_PASSWORD does not match the fingerprint stored on the ' +
          'droplet. Changing the Postgres password requires manual rotation — see the ALTER USER rotation runbook ' +
          'in apps/umami/AGENTS.md. Deploy aborted.',
      )
    }

    // Phase 5: Materialize /opt/umami/.env via SSH stdin
    const envContents = buildEnvFileContents({appSecret, dbPassword, domain: host})
    await writeRemoteFile(
      'Writing /opt/umami/.env',
      host,
      REMOTE_ENV_PATH,
      envContents,
      deployEnv,
      spawnFn,
      keyPath,
      controlPath,
    )

    // Phase 6: scp docker-compose.yaml and Caddyfile
    const localCompose = join(import.meta.dir, '..', 'docker-compose.yaml')
    const localCaddyfile = join(import.meta.dir, '..', 'config', 'Caddyfile')

    await runCommand(
      'Copying docker-compose.yaml',
      scpCommand(localCompose, host, REMOTE_COMPOSE_PATH, keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Copying Caddyfile',
      scpCommand(localCaddyfile, host, REMOTE_CADDYFILE_PATH, keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    // Phase 6b: Reclaim disk from unused images before pulling (best-effort; failure only warns).
    try {
      await runCommand(
        'Pruning unused images (disk reclaim)',
        sshCommand(host, 'docker image prune -af', keyPath, controlPath),
        deployEnv,
        spawnFn,
      )
    } catch (error) {
      console.warn(
        '[deploy] Image prune failed (non-fatal, continuing):',
        error instanceof Error ? error.message : error,
      )
    }

    // Phase 7: docker compose pull (all images)
    await runCommand(
      'Pulling Docker images',
      sshCommand(host, `cd ${REMOTE_DIR} && docker compose pull`, keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    // Phase 8: Start db + umami only (Caddy NOT started — no public exposure yet).
    // G2: Caddy is withheld until after admin rotation so there is no window
    // where the default admin credentials are reachable from the public internet.
    await runCommand(
      'Starting db and umami (internal only)',
      sshCommand(
        host,
        `cd ${REMOTE_DIR} && docker compose up -d --wait --wait-timeout 180 db umami`,
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    // Phase 9: Admin password rotation (G1: fail-closed; G2: before Caddy; G5: token via stdin)
    // Rotation curls run inside the umami container via `docker compose exec -T umami`
    // so port 3000 is reachable on the internal compose network.
    await rotateAdminPassword(host, adminPassword, deployEnv, spawnFn, keyPath, controlPath)

    // Phase 10: Start Caddy — now safe to expose publicly (rotation complete).
    await runCommand(
      'Starting Caddy (public exposure)',
      sshCommand(
        host,
        `cd ${REMOTE_DIR} && docker compose up -d --wait --wait-timeout 180 caddy`,
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    // Phase 11: Write fingerprint sentinel AFTER db+umami healthy
    await writeRemoteFile(
      'Writing DB password fingerprint sentinel',
      host,
      REMOTE_FINGERPRINT_PATH,
      currentFingerprint,
      deployEnv,
      spawnFn,
      keyPath,
      controlPath,
    )

    // Phase 12: upload and validate a content-addressed retention release and
    // stage systemd units away from their live paths.
    const localRetentionScript = join(import.meta.dir, '..', 'retention.sh')
    const localRetentionCheckSql = join(import.meta.dir, '..', 'retention-check.sql')
    const localRetentionApplySql = join(import.meta.dir, '..', 'retention.sql')
    const localRetentionService = join(import.meta.dir, '..', 'systemd', 'umami-retention.service')
    const localRetentionTimer = join(import.meta.dir, '..', 'systemd', 'umami-retention.timer')

    const retentionReleaseHash = computeRetentionReleaseHash({
      retentionScript: readFileSync(localRetentionScript),
      retentionCheckSql: readFileSync(localRetentionCheckSql),
      retentionApplySql: readFileSync(localRetentionApplySql),
      retentionServiceUnit: readFileSync(localRetentionService),
      retentionTimerUnit: readFileSync(localRetentionTimer),
    })
    const remoteRetentionStagingReleasePath = `${REMOTE_RETENTION_STAGING_DIR}/${retentionReleaseHash}`
    const remoteRetentionReleasePath = `${REMOTE_RETENTION_RELEASES_DIR}/${retentionReleaseHash}`
    const remoteRetentionSystemdStagingReleasePath = `${REMOTE_RETENTION_SYSTEMD_STAGING_DIR}/${retentionReleaseHash}`
    const remoteRetentionCurrentCandidatePath = `${REMOTE_RETENTION_CURRENT_PATH}.next-${retentionReleaseHash}`
    const remoteRetentionCurrentRollbackPath = `${REMOTE_RETENTION_CURRENT_PATH}.rollback-${retentionReleaseHash}`
    const remoteRetentionServiceStagingPath = `${remoteRetentionSystemdStagingReleasePath}/umami-retention.service`
    const remoteRetentionTimerStagingPath = `${remoteRetentionSystemdStagingReleasePath}/umami-retention.timer`
    const remoteRetentionServiceInstallTempPath = `${REMOTE_RETENTION_SERVICE_PATH}.tmp-${retentionReleaseHash}`
    const remoteRetentionTimerInstallTempPath = `${REMOTE_RETENTION_TIMER_PATH}.tmp-${retentionReleaseHash}`

    await runCommand(
      'Preparing retention release and unit staging directories',
      sshCommand(
        host,
        `mkdir -p '${remoteRetentionStagingReleasePath}' '${REMOTE_RETENTION_RELEASES_DIR}' '${remoteRetentionSystemdStagingReleasePath}'`,
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Copying retention runner',
      scpCommand(localRetentionScript, host, `${remoteRetentionStagingReleasePath}/retention.sh`, keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Copying retention check SQL',
      scpCommand(
        localRetentionCheckSql,
        host,
        `${remoteRetentionStagingReleasePath}/retention-check.sql`,
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Copying retention apply SQL',
      scpCommand(
        localRetentionApplySql,
        host,
        `${remoteRetentionStagingReleasePath}/retention.sql`,
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Copying retention service unit',
      scpCommand(localRetentionService, host, remoteRetentionServiceStagingPath, keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Copying retention timer unit',
      scpCommand(localRetentionTimer, host, remoteRetentionTimerStagingPath, keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    // Staged payloads and units are root-owned with explicit modes before any
    // validation. The live current link and /etc/systemd files remain untouched
    // while uploads and static runtime validation are in progress.
    await runCommand(
      'Setting retention artifact ownership and permissions',
      sshCommand(
        host,
        [
          `chown root:root '${remoteRetentionStagingReleasePath}' '${remoteRetentionStagingReleasePath}/retention.sh' '${remoteRetentionStagingReleasePath}/retention-check.sql' '${remoteRetentionStagingReleasePath}/retention.sql' '${remoteRetentionServiceStagingPath}' '${remoteRetentionTimerStagingPath}'`,
          `chmod 0755 '${remoteRetentionStagingReleasePath}' '${remoteRetentionStagingReleasePath}/retention.sh'`,
          `chmod 0644 '${remoteRetentionStagingReleasePath}/retention-check.sql' '${remoteRetentionStagingReleasePath}/retention.sql' '${remoteRetentionServiceStagingPath}' '${remoteRetentionTimerStagingPath}'`,
        ].join(' && '),
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Validating retention runner and artifact modes',
      sshCommand(
        host,
        [
          `bash -n '${remoteRetentionStagingReleasePath}/retention.sh'`,
          `test "$(stat -c '%a' '${remoteRetentionStagingReleasePath}/retention.sh')" = 755`,
          `test "$(stat -c '%a' '${remoteRetentionStagingReleasePath}/retention-check.sql')" = 644`,
          `test "$(stat -c '%a' '${remoteRetentionStagingReleasePath}/retention.sql')" = 644`,
          `test "$(stat -c '%a' '${remoteRetentionServiceStagingPath}')" = 644`,
          `test "$(stat -c '%a' '${remoteRetentionTimerStagingPath}')" = 644`,
        ].join(' && '),
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Atomically promoting retention release and verifying staged units',
      sshCommand(
        host,
        [
          'set -Eeuo pipefail',
          `staging='${remoteRetentionStagingReleasePath}'`,
          `release='${remoteRetentionReleasePath}'`,
          `current='${REMOTE_RETENTION_CURRENT_PATH}'`,
          `candidate='${remoteRetentionCurrentCandidatePath}'`,
          `rollback='${remoteRetentionCurrentRollbackPath}'`,
          'previous_target=""',
          String.raw`if [[ -L "$current" ]]; then previous_target="$(readlink "$current")"; elif [[ -e "$current" ]]; then printf 'error: retention current path is not a symlink: %s\n' "$current" >&2; exit 1; fi`,
          'restore_current() { if [[ -n "$previous_target" ]]; then rm -f "$rollback"; ln -s "$previous_target" "$rollback"; mv -Tf "$rollback" "$current"; else rm -f "$current"; fi; }',
          'rollback_on_error() { rc=$?; trap - EXIT; if ((rc != 0)); then restore_current; fi; exit "$rc"; }',
          'trap rollback_on_error EXIT',
          'if [[ "$previous_target" != "$release" ]]; then',
          '  if [[ -e "$release" || -L "$release" ]]; then',
          String.raw`    if [[ ! -d "$release" ]]; then printf 'error: retention release path is not a directory: %s\n' "$release" >&2; exit 1; fi`,
          '    rm -rf "$staging"',
          '  else',
          '    mv -T "$staging" "$release"',
          '  fi',
          '  rm -f "$candidate"',
          '  ln -s "$release" "$candidate"',
          '  mv -Tf "$candidate" "$current"',
          'else',
          '  rm -rf "$staging"',
          'fi',
          `timeout 60s systemd-analyze verify '${remoteRetentionServiceStagingPath}' '${remoteRetentionTimerStagingPath}'`,
          'trap - EXIT',
        ].join('\n'),
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Installing retention service unit atomically',
      sshCommand(
        host,
        `install -o root -g root -m 0644 '${remoteRetentionServiceStagingPath}' '${remoteRetentionServiceInstallTempPath}' && mv -Tf '${remoteRetentionServiceInstallTempPath}' '${REMOTE_RETENTION_SERVICE_PATH}'`,
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    // After verification, an install failure intentionally leaves the complete
    // new runtime current: both unit versions reference stable current, and daemon-reload has not occurred.
    await runCommand(
      'Installing retention timer unit atomically',
      sshCommand(
        host,
        `install -o root -g root -m 0644 '${remoteRetentionTimerStagingPath}' '${remoteRetentionTimerInstallTempPath}' && mv -Tf '${remoteRetentionTimerInstallTempPath}' '${REMOTE_RETENTION_TIMER_PATH}'`,
        keyPath,
        controlPath,
      ),
      deployEnv,
      spawnFn,
    )

    await runCommand(
      'Reloading systemd manager for retention units',
      sshCommand(host, 'timeout 60s systemctl daemon-reload', keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    const activeTimerStatus = await runCommandStatus(
      'Checking retention timer activity',
      sshCommand(host, 'timeout 60s systemctl is-active umami-retention.timer', keyPath, controlPath),
      deployEnv,
      spawnFn,
    )
    const activeTimerState = activeTimerStatus.stdout.trim()

    if (activeTimerStatus.exitCode === 0 && activeTimerState === 'active') {
      await runCommand(
        'Restarting active retention timer',
        sshCommand(host, 'timeout 60s systemctl restart umami-retention.timer', keyPath, controlPath),
        deployEnv,
        spawnFn,
      )
    } else {
      const inactiveState =
        activeTimerStatus.exitCode === 3 && ['inactive', 'failed', 'dead'].includes(activeTimerState)
      if (!inactiveState) {
        const detail = activeTimerStatus.stderr.trim()
        throw new Error(
          `Failed to determine retention timer activity (exit ${activeTimerStatus.exitCode}, state ${activeTimerState || 'unknown'}).${detail ? ` ${detail}` : ''}`,
        )
      }

      const enabledTimerStatus = await runCommandStatus(
        'Checking retention timer enablement',
        sshCommand(host, 'timeout 60s systemctl is-enabled umami-retention.timer', keyPath, controlPath),
        deployEnv,
        spawnFn,
      )
      const enabledTimerState = enabledTimerStatus.stdout.trim()

      if (enabledTimerStatus.exitCode === 0 && ['enabled', 'enabled-runtime'].includes(enabledTimerState)) {
        await runCommand(
          'Starting enabled retention timer',
          sshCommand(host, 'timeout 60s systemctl start umami-retention.timer', keyPath, controlPath),
          deployEnv,
          spawnFn,
        )
      } else if (enabledTimerStatus.exitCode === 1 && ['disabled', 'static', 'indirect'].includes(enabledTimerState)) {
        console.warn('\u001B[1;33m[info]\u001B[0m Retention timer is disabled; leaving first-install state unchanged.')
      } else {
        const detail = enabledTimerStatus.stderr.trim()
        throw new Error(
          `Failed to determine retention timer enablement (exit ${enabledTimerStatus.exitCode}, state ${enabledTimerState || 'unknown'}).${detail ? ` ${detail}` : ''}`,
        )
      }
    }

    // Phase 13: Public HTTPS probe (warning-only — Caddy ACME cert may still be issuing)
    let probeOk = false
    for (let attempt = 1; attempt <= probeAttempts; attempt++) {
      try {
        const response = await fetchFn(`https://${host}/api/heartbeat`, {
          signal: AbortSignal.timeout(10_000),
        })
        if (response.ok) {
          const body = (await response.json()) as {ok?: boolean}
          if (body.ok === true) {
            probeOk = true
            break
          }
        }
      } catch {
        // Transient failure — retry
      }

      if (attempt < probeAttempts) {
        await sleepFn(probeIntervalMs)
      }
    }

    if (probeOk) {
      console.warn(`\u001B[1;32m✓\u001B[0m Public HTTPS probe succeeded: https://${host}/api/heartbeat`)
    } else {
      console.warn(
        `\u001B[1;33m[warn]\u001B[0m containers healthy; TLS cert still issuing — ` +
          `verify at https://${host}/api/heartbeat`,
      )
    }

    // Last, so a trust problem never keeps the app from shipping; it still fails the run.
    if (opts.caTrust) {
      await ensureCaTrust({
        hostType: 'umami',
        mode: 'reconcile',
        fetch: opts.caTrust.fetch,
        log: message => console.warn(message),
        run: (command, stdin) =>
          collectRun(
            spawnFn(sshCommand(host, command, keyPath, controlPath), {
              env: deployEnv,
              stdout: 'pipe',
              stderr: 'pipe',
              stdin: 'pipe',
            }),
            stdin,
          ),
      })
    }

    console.warn('\u001B[1;32m✓\u001B[0m Deploy complete.')
  } finally {
    // End the shared master before its directory goes: removing the socket would leave it logged in until it idles out.
    await closeControlMaster({
      controlPath: sshUse.used() ? closePath : undefined,
      user: DEFAULT_REMOTE_USER,
      host,
      identityArgs: sshIdentityArgs(keyPath),
      run: async argv => {
        const proc = rawSpawn(argv, {env: deployEnv, stdout: 'pipe', stderr: 'pipe'})
        await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      },
    })
    // Clean up the tmp dir regardless of success or failure
    if (tmpDir) {
      rmSync(tmpDir, {recursive: true, force: true})
    }
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

if (import.meta.main) {
  deploy({caTrust: {fetch: (url, init) => globalThis.fetch(url, init)}}).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
