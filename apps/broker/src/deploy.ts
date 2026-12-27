#!/usr/bin/env bun

/**
 * Broker deploy script.
 *
 * Deploys the broker stack to the broker droplet. Follows the same pattern as
 * apps/cliproxy/src/deploy.ts with these broker-specific additions:
 *
 * - Preflight: durable management key present + cliproxy management API reachable
 *   + api-keys readable — all checked BEFORE any compose change.
 * - Single SSH ControlPath threaded through all SSH/SCP calls.
 * - Secrets materialized via SSH stdin (never argv).
 * - Post-deploy GET /healthz probe.
 *
 * Broker→cliproxy reachability: the broker runs on its OWN separate DigitalOcean
 * droplet (not co-located with cliproxy). Therefore the broker reaches cliproxy
 * over the PUBLIC internet via cliproxy.fro.bot — NOT via an internal docker
 * network. The hairpin concern (DO droplets don't NAT-loopback) only applies to
 * same-host container-to-container calls; it does not apply here because the
 * broker and cliproxy are on separate droplets. The broker container calls
 * https://cliproxy.fro.bot directly.
 */

import {chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {collectRun, ensureCaTrust, type CaTrustDeployOption} from '@marcusrbrown/infra-shared/server/ssh-ca-reconcile'
import {
  certControlPersist,
  certModeActive,
  SSH_CERT_DIR_ENV,
  sshIdentityArgs,
  useCertPolicy,
} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'
import {closeControlMaster, trackSshUse} from '@marcusrbrown/infra-shared/server/ssh-control'

import {validateBrokerHost} from './host'

const DEFAULT_REMOTE_USER = process.env.REMOTE_USER ?? 'root'
const REMOTE_DIR = '/opt/broker'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DeployEnv {
  readonly [key: string]: string
  PATH: string
  HOME: string
  // SSH_AUTH_SOCK is present for a static run and absent in a certificate run, which carries its identity in the
  // issued key and certificate.
  BROKER_HOST: string
  CLIPROXY_MANAGEMENT_URL: string
  CLIPROXY_MANAGEMENT_KEY: string
  BROKER_AUD: string
}

// ---------------------------------------------------------------------------
// Injectable deps seam (for tests)
// ---------------------------------------------------------------------------

/**
 * Minimal fetch signature. Using a structural type rather than
 * `typeof globalThis.fetch` avoids requiring the `preconnect` property
 * that Bun adds to the global fetch.
 */
export type FetchFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface DeployDeps {
  /** fetch implementation — defaults to globalThis.fetch. */
  fetch?: FetchFn
  /** Bun.spawn implementation — defaults to Bun.spawn. */
  spawn?: typeof Bun.spawn
  /**
   * Keeps the host's CA trust current once the deploy is done (see `ssh-ca-reconcile.ts`). Absent: trust is left alone.
   * The entry point passes it; a test that calls `deploy()` does not touch the network.
   */
  caTrust?: CaTrustDeployOption
  /**
   * Directory with the issued key and certificate of a certificate run (`INFRA_SSH_CERT_DIR`). Absent: the static
   * identity, as before.
   */
  sshCertDir?: string | undefined
  /**
   * The static key file of a CI run (`BROKER_SSH_KEY` from the store, written by `deploy()` for the run and removed after).
   * Absent: the agent, or the certificate of a certificate run.
   */
  sshKeyPath?: string | undefined
  /** Writes the CI key file. Default: `writeFileSync`. Tests only. */
  writeFile?: typeof writeFileSync | undefined
}

// ---------------------------------------------------------------------------
// Env resolution
// ---------------------------------------------------------------------------

/**
 * The environment of a child that is not given `DeployEnv` (the bundle build): the process's own without the SSH key of a
 * CI run. A spawn with no `env` inherits the parent's whole environment, so the key would ride in on it.
 */
export function childProcessEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => entry[0] !== 'BROKER_SSH_KEY' && entry[1] !== undefined,
    ),
  )
}

export function getDeployEnv(): DeployEnv {
  const path = process.env.PATH
  const home = process.env.HOME
  const sshAuthSock = process.env.SSH_AUTH_SOCK
  const brokerHost = process.env.BROKER_HOST

  if (!path) throw new Error('PATH is required for deploy')
  if (!home) throw new Error('HOME is required for deploy')
  // A certificate run carries its identity in the issued key and certificate: it needs no agent. A CI run carries the
  // key itself (`BROKER_SSH_KEY`, from the store): `deploy()` writes it to a file for the run and it is never passed on.
  if (!certModeActive() && !sshAuthSock && !process.env.BROKER_SSH_KEY)
    throw new Error(
      'SSH_AUTH_SOCK or BROKER_SSH_KEY is required for deploy. Start ssh-agent and load your key first (SSH_AUTH_SOCK is required for a local run).',
    )
  if (!brokerHost) throw new Error('BROKER_HOST is required for deploy.')

  return {
    PATH: path,
    HOME: home,
    ...(sshAuthSock ? {SSH_AUTH_SOCK: sshAuthSock} : {}),
    BROKER_HOST: brokerHost,
    CLIPROXY_MANAGEMENT_URL: process.env.CLIPROXY_MANAGEMENT_URL ?? 'https://cliproxy.fro.bot',
    CLIPROXY_MANAGEMENT_KEY: process.env.CLIPROXY_MANAGEMENT_KEY ?? '',
    BROKER_AUD: process.env.BROKER_AUD ?? '',
  }
}

// ---------------------------------------------------------------------------
// File resolution
// ---------------------------------------------------------------------------

function resolveDeployFiles(): {compose: string; caddy: string; bundle: string} {
  const appRoot = resolve(import.meta.dir, '..')

  return {
    compose: resolve(appRoot, 'docker-compose.yaml'),
    caddy: resolve(appRoot, 'config/Caddyfile'),
    bundle: resolve(appRoot, 'dist/main.js'),
  }
}

function validatePreconditions(): {compose: string; caddy: string; bundle: string} {
  const files = resolveDeployFiles()

  if (!existsSync(files.compose)) {
    throw new Error(`Missing deploy file: ${files.compose}`)
  }

  if (!existsSync(files.caddy)) {
    throw new Error(`Missing deploy file: ${files.caddy}`)
  }

  getDeployEnv()

  return files
}

// ---------------------------------------------------------------------------
// SSH/SCP command builders (with ControlPath threading)
// ---------------------------------------------------------------------------

/**
 * Builds an SSH command array with a shared ControlPath socket.
 * The ControlPath allows connection multiplexing — all SSH calls in a deploy
 * share a single authenticated connection, avoiding repeated auth and
 * reducing the risk of hitting UFW's rate limit (6 connections/30s).
 */
export function sshCommand(host: string, command: string, controlPath: string, keyPath?: string): string[] {
  return [
    'ssh',
    ...sshIdentityArgs(keyPath),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    `ControlPath=${controlPath}`,
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPersist=${certControlPersist('60')}`,
    `${DEFAULT_REMOTE_USER}@${host}`,
    command,
  ]
}

export function scpCommand(
  host: string,
  source: string,
  destination: string,
  controlPath: string,
  keyPath?: string,
): string[] {
  return [
    'scp',
    ...sshIdentityArgs(keyPath),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    `ControlPath=${controlPath}`,
    source,
    `${DEFAULT_REMOTE_USER}@${host}:${destination}`,
  ]
}

// ---------------------------------------------------------------------------
// ControlPath management
// ---------------------------------------------------------------------------

/**
 * Generates a unique ControlPath socket path under /tmp.
 * The path is unique per deploy invocation to avoid stale socket conflicts.
 */
export function makeControlPath(host: string): string {
  const ts = Date.now()
  return join(tmpdir(), `broker-deploy-${host}-${ts}.sock`)
}

// ---------------------------------------------------------------------------
// Command runner
// ---------------------------------------------------------------------------

async function runCommand(label: string, command: string[], env: DeployEnv, deps: DeployDeps = {}): Promise<void> {
  console.warn(`\u001B[1;34m==>\u001B[0m ${label}`)

  const spawnFn = deps.spawn ?? Bun.spawn
  const proc = spawnFn(command, {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })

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
}

// ---------------------------------------------------------------------------
// Preflight checks
// ---------------------------------------------------------------------------

/** CLIProxyAPI answers 403 `{"error":"IP banned due to too many failed attempts. …"}` while a source IP is banned. */
const MANAGEMENT_IP_BAN_MESSAGE =
  'CLIProxyAPI management API is temporarily banning this source IP after repeated bad keys (about 30 min). ' +
  'The key may be fine — wait, then retry; see #1544.'

/** True when a management 403 body carries the IP-ban text. An unreadable body is not a ban. Body is never echoed. */
async function isManagementIpBanResponse(response: Response): Promise<boolean> {
  try {
    return /ip banned/i.test((await response.text()).slice(0, 512))
  } catch {
    return false
  }
}

/**
 * Preflight: verify the cliproxy management key is present and the cliproxy
 * management API is reachable and can list api-keys.
 *
 * Aborts BEFORE any compose change if:
 *   - CLIPROXY_MANAGEMENT_KEY is not set
 *   - cliproxy management API is unreachable or returns 401/403 (a 403 ban body is reported as an IP ban, not a bad key)
 *   - api-keys list is not readable
 *
 * This is the fail-closed preflight: no compose change happens until we know
 * the management API is healthy and the keys are present.
 */
export async function preflightChecks(env: DeployEnv, deps: DeployDeps = {}): Promise<void> {
  const fetchFn: FetchFn = deps.fetch ?? globalThis.fetch

  if (!env.CLIPROXY_MANAGEMENT_KEY) {
    throw new Error('CLIPROXY_MANAGEMENT_KEY is not set — cannot verify cliproxy reachability before deploy.')
  }

  if (!env.BROKER_AUD) {
    throw new Error('BROKER_AUD is not set — cannot deploy without the OIDC audience value.')
  }

  const apiKeysUrl = `${env.CLIPROXY_MANAGEMENT_URL}/v0/management/api-keys`

  try {
    const response = await fetchFn(apiKeysUrl, {
      method: 'GET',
      headers: {'x-management-key': env.CLIPROXY_MANAGEMENT_KEY},
      signal: AbortSignal.timeout(10_000),
    })

    if (response.status === 401 || response.status === 403) {
      if (response.status === 403 && (await isManagementIpBanResponse(response))) {
        throw new Error(MANAGEMENT_IP_BAN_MESSAGE)
      }
      throw new Error('CLIPROXY_MANAGEMENT_KEY is invalid — verify it matches the cliproxy server config.')
    }

    if (!response.ok) {
      throw new Error(`cliproxy management API returned HTTP ${response.status} — resolve before deploying.`)
    }

    console.warn(
      '\u001B[1;32m✓\u001B[0m Pre-deploy validation passed: cliproxy management API reachable and api-keys readable',
    )
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error.message.includes('CLIPROXY_MANAGEMENT_KEY is invalid') ||
        error.message === MANAGEMENT_IP_BAN_MESSAGE ||
        error.message.includes('cliproxy management API returned HTTP'))
    ) {
      throw error
    }
    // Network errors (ECONNREFUSED, DNS failure, timeout) — server not yet running
    throw new Error(
      `cliproxy management API is unreachable at ${env.CLIPROXY_MANAGEMENT_URL} — resolve before deploying. (${error instanceof Error ? error.message : String(error)})`,
    )
  }
}

// ---------------------------------------------------------------------------
// Post-deploy health check
// ---------------------------------------------------------------------------

/**
 * Post-deploy health check: GET /healthz on the broker.
 * Runs after compose-up (irreversible), gives slow startup 30s room.
 */
export async function healthCheck(env: DeployEnv, deps: DeployDeps = {}): Promise<void> {
  const fetchFn: FetchFn = deps.fetch ?? globalThis.fetch
  const host = env.BROKER_HOST
  const url = `https://${host}/healthz`

  const response = await fetchFn(url, {signal: AbortSignal.timeout(30_000)})

  if (!response.ok) {
    const body = await response.text()
    throw new Error(`Health check failed (${response.status} ${response.statusText}) at ${url}: ${body}`)
  }

  console.warn(`\u001B[1;32m✓\u001B[0m Health check passed: ${url}`)
}

// ---------------------------------------------------------------------------
// Secret materialization via stdin
// ---------------------------------------------------------------------------

/**
 * Writes the broker .env file to the remote host via SSH stdin.
 * Secret bytes travel via stdin only — NEVER in argv.
 */
export async function writeRemoteEnvFile(
  host: string,
  env: DeployEnv,
  controlPath: string,
  deps: DeployDeps = {},
): Promise<void> {
  const envFile = `${[
    `BROKER_HOST=${env.BROKER_HOST}`,
    `CLIPROXY_MANAGEMENT_URL=${env.CLIPROXY_MANAGEMENT_URL}`,
    `CLIPROXY_MANAGEMENT_KEY=${env.CLIPROXY_MANAGEMENT_KEY}`,
    `BROKER_AUD=${env.BROKER_AUD}`,
  ].join('\n')}\n`

  const spawnFn = deps.spawn ?? Bun.spawn
  const proc = spawnFn(sshCommand(host, `cat > ${REMOTE_DIR}/.env`, controlPath, deps.sshKeyPath), {
    env,
    stdin: 'pipe',
    stdout: 'inherit',
    stderr: 'inherit',
  })

  proc.stdin.write(envFile)
  proc.stdin.end()

  const exitCode = await proc.exited
  if (exitCode !== 0) {
    throw new Error(`Writing remote .env file failed (exit ${exitCode})`)
  }

  console.warn('\u001B[1;34m==>\u001B[0m Writing remote .env file')
}

// ---------------------------------------------------------------------------
// Bundle build
// ---------------------------------------------------------------------------

/**
 * Builds the self-contained Bun bundle from src/main.ts.
 * Must succeed before any remote mutation — fail closed.
 */
export async function buildBundle(appRoot: string, deps: DeployDeps = {}): Promise<void> {
  const spawnFn = deps.spawn ?? Bun.spawn
  // `process.execPath`, not `bun` from PATH: PATH can hold a different Bun from the one running this deploy.
  const proc = spawnFn([process.execPath, 'build', 'src/main.ts', '--target', 'bun', '--outfile', 'dist/main.js'], {
    cwd: appRoot,
    env: childProcessEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (stdout.trim()) {
    console.warn(stdout.trim())
  }

  if (exitCode !== 0) {
    console.error('\u001B[1;31mFAILED:\u001B[0m bun build')
    if (stderr.trim()) {
      console.error(stderr.trim())
    }
    throw new Error(`bun build failed with exit code ${exitCode}`)
  }

  console.warn('\u001B[1;32m✓\u001B[0m Bundle built: dist/main.js')
}

// ---------------------------------------------------------------------------
// Main deploy orchestration
// ---------------------------------------------------------------------------

export async function deploy(deps: DeployDeps = {}): Promise<void> {
  const restoreCertPolicy = useCertPolicy(deps.sshCertDir ?? process.env[SSH_CERT_DIR_ENV])
  // A certificate run keeps its control socket in a directory of its own (0700), never in the shared temp directory.
  const controlDir = certModeActive() ? mkdtempSync(join(tmpdir(), 'broker-deploy-')) : undefined
  try {
    await runDeploy(deps, controlDir === undefined ? undefined : join(controlDir, 'cm'))
  } finally {
    if (controlDir !== undefined) rmSync(controlDir, {recursive: true, force: true})
    restoreCertPolicy()
  }
}

async function runDeploy(callerDeps: DeployDeps, privateControlPath: string | undefined): Promise<void> {
  // Tells the closing step whether any ssh ran: a deploy that stopped before its first connection has no master to end.
  const rawSpawn = callerDeps.spawn ?? Bun.spawn
  const sshUse = trackSshUse(rawSpawn)
  const files = validatePreconditions()
  const env = getDeployEnv()
  const host = env.BROKER_HOST
  const appRoot = resolve(import.meta.dir, '..')

  // Validate host before any SSH argv construction, and before a key file exists: a refused host leaves nothing on disk.
  validateBrokerHost(host)

  // Generate a single ControlPath for all SSH/SCP calls in this deploy.
  const controlPath = privateControlPath ?? makeControlPath(host)

  let keyDir: string | undefined
  let keyPath: string | undefined
  try {
    // A CI run (no agent, no certificate) writes the key from the store to a 0600 file in a directory of its own. It is made
    // and written inside this try, so the finally below removes it whatever fails, the write included. The key is in no argv
    // and no child's environment.
    const keyText = process.env.BROKER_SSH_KEY
    if (!certModeActive() && keyText) {
      keyDir = mkdtempSync(join(tmpdir(), 'broker-key-'))
      keyPath = join(keyDir, 'id')
      ;(callerDeps.writeFile ?? writeFileSync)(keyPath, keyText.endsWith('\n') ? keyText : `${keyText}\n`, {
        mode: 0o600,
      })
      // In case a umask narrowed the mode it was created with.
      chmodSync(keyPath, 0o600)
    }
    const deps: DeployDeps = {...callerDeps, spawn: sshUse.spawn, sshKeyPath: keyPath}

    // Preflight: verify management keys and cliproxy reachability BEFORE any compose change.
    await preflightChecks(env, deps)

    // Build the self-contained bundle BEFORE any remote mutation.
    await buildBundle(appRoot, deps)

    // Create remote directories.
    await runCommand(
      'Creating remote directories',
      sshCommand(host, `mkdir -p ${REMOTE_DIR}/config ${REMOTE_DIR}/dist`, controlPath, keyPath),
      env,
      deps,
    )

    // Upload compose, Caddyfile, and bundle.
    await runCommand(
      'Uploading docker-compose.yaml',
      scpCommand(host, files.compose, `${REMOTE_DIR}/docker-compose.yaml`, controlPath, keyPath),
      env,
      deps,
    )
    await runCommand(
      'Uploading config/Caddyfile',
      scpCommand(host, files.caddy, `${REMOTE_DIR}/config/Caddyfile`, controlPath, keyPath),
      env,
      deps,
    )
    await runCommand(
      'Uploading dist/main.js',
      scpCommand(host, files.bundle, `${REMOTE_DIR}/dist/main.js`, controlPath, keyPath),
      env,
      deps,
    )

    // Materialize secrets via stdin (never argv).
    await writeRemoteEnvFile(host, env, controlPath, deps)

    // Reclaim disk from unused images before pulling (best-effort; failure only warns).
    try {
      await runCommand(
        'Pruning unused images (disk reclaim)',
        sshCommand(host, 'docker image prune -af', controlPath, keyPath),
        env,
        deps,
      )
    } catch (error) {
      console.warn(
        '[deploy] Image prune failed (non-fatal, continuing):',
        error instanceof Error ? error.message : error,
      )
    }

    // Pull and start the stack.
    await runCommand(
      'Updating Docker Compose stack',
      sshCommand(
        host,
        `cd ${REMOTE_DIR} && docker compose pull && docker compose up -d --force-recreate --wait --wait-timeout 90`,
        controlPath,
        keyPath,
      ),
      env,
      deps,
    )

    // Post-deploy health check.
    await healthCheck(env, deps)

    // Last, so a trust problem never keeps the broker from shipping; it still fails the run. Same control socket as
    // every other call.
    if (deps.caTrust) {
      const spawnFn = deps.spawn ?? Bun.spawn
      await ensureCaTrust({
        hostType: 'broker',
        mode: 'reconcile',
        fetch: deps.caTrust.fetch,
        log: message => console.warn(message),
        run: (command, stdin) =>
          collectRun(
            spawnFn(sshCommand(host, command, controlPath, keyPath), {
              env,
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
            }),
            stdin,
          ),
      })
    }
  } finally {
    // End the shared master before the caller removes its directory: removing the socket would leave it logged in until it idles out.
    try {
      await closeControlMaster({
        controlPath: sshUse.used() ? controlPath : undefined,
        user: DEFAULT_REMOTE_USER,
        host,
        identityArgs: sshIdentityArgs(keyPath),
        run: async argv => {
          const proc = rawSpawn(argv, {env, stdout: 'pipe', stderr: 'pipe'})
          await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
        },
      })
    } finally {
      if (keyDir !== undefined) rmSync(keyDir, {recursive: true, force: true})
    }
  }
}

if (import.meta.main) {
  deploy({caTrust: {fetch: (url, init) => globalThis.fetch(url, init)}}).catch((error: unknown) => {
    console.error(error)
    process.exit(1)
  })
}
