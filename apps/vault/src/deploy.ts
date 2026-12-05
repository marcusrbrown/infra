#!/usr/bin/env bun

// ─── Vault deploy ─────────────────────────────────────────────────────────────
//
// Brings the store stack to the state this repository describes. It never initialises the store, never needs the
// root token and never writes store data: provisioning does the one, the operator does the others.
//
// Order:
//   1. validate every input, before any SSH
//   2. verify the volume is mounted and carries the sentinel, and that every data directory has its owner and mode.
//      A missing volume stops the run: nothing is written to the host
//   3. write the compose file, the three service configs and the `.env` (the secrets travel over stdin only)
//   4. start OpenBao and Dex (`docker compose up -d`, no edge profile), then read the store state on the loopback
//   5. recreate Dex, and Caddy when it runs, if their config changed. An OpenBao config change is NOT applied: a
//      restart seals the store, so the deploy says so and leaves the restart to the operator
//   6. start Caddy (the `edge` profile) only when the store is initialised. Before init the cloud firewall holds 443
//      closed and Caddy stays down
//   7. prune unused images (a failure only warns), read the state again, and check the public route answers as OpenBao
//
// A restart of OpenBao (an image bump changes its compose definition) leaves the store sealed. The deploy reports it
// and succeeds: unsealing needs the operator's share, which the deploy never holds.
//
// Everything a host does goes through one injected `Runner`, so tests assert on every argv and every stdin byte.
//
// Rules this file keeps:
//   - a secret travels over SSH stdin only; the ssh argv and the ssh child's environment carry none
//   - the inputs are exactly `VAULT_DEPLOY_SECRETS` and `VAULT_DEPLOY_VARS`; a conventions test compares them with the
//     workflow. No root token, snapshot token or cloud API token is ever read
//   - host keys are checked (`StrictHostKeyChecking=yes`) against the pinned `.github/known_hosts`
//   - a remote probe prints a sentinel and needs exit 0 plus a recognised sentinel; anything else fails closed

import type {MaterializedIdentity} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import type {ControlDir, Runner} from './remote'
import type {StoreState} from './stack'

import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {materializeIdentityFile} from '@marcusrbrown/infra-shared/server/droplet-helpers'

import {validateVaultHost} from './host'
import {makeControlDir, runStep, withRemote} from './remote'
import {composeUp, loadStackFiles, probeStoreState, syncStack, verifyDataDirs, verifyVolume} from './stack'

// ─── Inputs ───────────────────────────────────────────────────────────────────

/** Environment secrets the deploy reads. The workflow passes exactly these; a conventions test compares them. */
export const VAULT_DEPLOY_SECRETS = [
  'VAULT_SSH_KEY',
  'VAULT_HOST',
  'VAULT_DEX_GITHUB_CLIENT_ID',
  'VAULT_DEX_GITHUB_CLIENT_SECRET',
  'VAULT_OIDC_CLIENT_SECRET',
] as const

/** Environment variables (not secret). None: the store has no deploy switch. */
export const VAULT_DEPLOY_VARS = [] as const

export type DeployInputName = (typeof VAULT_DEPLOY_SECRETS)[number] | (typeof VAULT_DEPLOY_VARS)[number]

/** Ambient names the SSH child needs. They are not inputs and carry no secret. */
const AMBIENT_ENV = ['PATH', 'HOME', 'SSH_AUTH_SOCK'] as const

export type EnvLike = Readonly<Record<string, string | undefined>>

export interface DeployInputs {
  host: string
  /** The private key for CI. Unset in local mode, where `SSH_AUTH_SOCK` carries the identity. */
  sshKey: string | undefined
  githubClientId: string
  githubClientSecret: string
  oidcClientSecret: string
}

/** The values go into `.env`, which compose interpolates, so `$`, quotes and whitespace are out. */
const ENV_SAFE = /^[\w.~-]+$/

function read(env: EnvLike, name: DeployInputName): string {
  return env[name]?.trim() ?? ''
}

function requireEnvSafe(env: EnvLike, name: DeployInputName, min: number, max = 128): string {
  const value = read(env, name)
  if (value === '') throw new Error(`${name} is required for deploy`)
  // The value is never echoed: a malformed secret may be the wrong secret.
  if (!ENV_SAFE.test(value)) {
    throw new Error(`${name} must use only letters, digits and the characters . _ ~ - (it goes into the host .env)`)
  }
  if (value.length < min || value.length > max) {
    throw new Error(`${name} must be ${min} to ${max} characters long`)
  }
  return value
}

/** Read and validate every input. Throws, naming the input and never its value, before any SSH argv exists. */
export function readInputs(env: EnvLike): DeployInputs {
  let host: string
  try {
    host = validateVaultHost(read(env, 'VAULT_HOST'))
  } catch {
    // VAULT_HOST is a secret: the message names it and never repeats it.
    throw new Error('VAULT_HOST is required and must be a lower-case DNS name such as vault.fro.bot')
  }

  const sshKey = read(env, 'VAULT_SSH_KEY')
  if (sshKey === '' && (env.SSH_AUTH_SOCK ?? '') === '') {
    throw new Error('SSH context is required: set VAULT_SSH_KEY (CI) or run with SSH_AUTH_SOCK set (local)')
  }

  return {
    host,
    sshKey: sshKey === '' ? undefined : sshKey,
    githubClientId: requireEnvSafe(env, 'VAULT_DEX_GITHUB_CLIENT_ID', 8, 64),
    githubClientSecret: requireEnvSafe(env, 'VAULT_DEX_GITHUB_CLIENT_SECRET', 16),
    oidcClientSecret: requireEnvSafe(env, 'VAULT_OIDC_CLIENT_SECRET', 32),
  }
}

// ─── Dependencies ─────────────────────────────────────────────────────────────

/**
 * Minimal fetch signature. A structural type rather than `typeof globalThis.fetch`, which carries a `preconnect`
 * property Bun adds.
 */
export type FetchFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface DeployDeps {
  run: Runner
  fetch: FetchFn
  materializeIdentity: (privateKey: string) => MaterializedIdentity
  makeControlDir: () => ControlDir
  /** The pinned host keys. Unset when none exist on disk, which lets ssh read `~/.ssh/known_hosts`. */
  knownHostsFile: string | undefined
  sleep: (ms: number) => Promise<void>
  log: (message: string) => void
}

/**
 * The only environment an ssh child gets. The deploy's own environment holds every secret; none of it is passed on.
 * The key reaches ssh as a file (`-i`) and the agent through its socket.
 */
export function sshChildEnv(env: EnvLike): Record<string, string> {
  const child: Record<string, string> = {}
  for (const name of AMBIENT_ENV) {
    const value = env[name]
    if (value !== undefined && value !== '') child[name] = value
  }
  if (child.PATH === undefined) child.PATH = '/usr/bin:/bin'
  if (child.HOME === undefined) child.HOME = '/tmp'
  return child
}

export function createSpawnRunner(env: EnvLike): Runner {
  const childEnv = sshChildEnv(env)
  return async (argv, options) => {
    const proc = Bun.spawn([...argv], {
      env: childEnv,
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
}

const APP_ROOT = resolve(import.meta.dir, '..')

export function defaultDeps(env: EnvLike): DeployDeps {
  const knownHosts = resolve(APP_ROOT, '..', '..', '.github', 'known_hosts')
  return {
    run: createSpawnRunner(env),
    fetch: (url, init) => globalThis.fetch(url, init),
    materializeIdentity: materializeIdentityFile,
    makeControlDir,
    knownHostsFile: existsSync(knownHosts) ? knownHosts : undefined,
    sleep: ms => new Promise(done => setTimeout(done, ms)),
    log: message => console.warn(message),
  }
}

// ─── Orchestration ────────────────────────────────────────────────────────────

const REMOTE_USER = 'root'
export const EXTERNAL_CHECK_ATTEMPTS = 6
export const EXTERNAL_CHECK_INTERVAL_MS = 5000
const EXTERNAL_CHECK_TIMEOUT_MS = 10_000

export interface DeployResult {
  state: StoreState
  /** Caddy was started (the store is initialised). */
  edgeStarted: boolean
  /** `openbao.hcl` changed on the host and is not applied: OpenBao has not restarted. */
  openbaoConfigPending: boolean
}

/** The public route answers like OpenBao: HTTP 200 with a JSON body that has a boolean `sealed`. */
async function publicRouteAnswers(host: string, deps: DeployDeps): Promise<boolean> {
  try {
    const response = await deps.fetch(`https://${host}/v1/sys/seal-status`, {
      signal: AbortSignal.timeout(EXTERNAL_CHECK_TIMEOUT_MS),
    })
    if (response.status !== 200) return false
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null && typeof (body as {sealed?: unknown}).sealed === 'boolean'
  } catch {
    return false
  }
}

async function checkPublicRoute(host: string, deps: DeployDeps): Promise<void> {
  for (let attempt = 1; attempt <= EXTERNAL_CHECK_ATTEMPTS; attempt += 1) {
    if (await publicRouteAnswers(host, deps)) return
    if (attempt < EXTERNAL_CHECK_ATTEMPTS) await deps.sleep(EXTERNAL_CHECK_INTERVAL_MS)
  }
  throw new Error(
    `The public route did not answer as OpenBao after ${EXTERNAL_CHECK_ATTEMPTS} attempts. Check DNS, Caddy's certificate and the cloud firewall (443).`,
  )
}

/**
 * Deploys the store stack. Inputs are validated before any SSH argv exists; then the shared connection and the steps in
 * the file header run in order.
 */
export async function deploy(options: {env?: EnvLike; deps?: Partial<DeployDeps>} = {}): Promise<DeployResult> {
  const env = options.env ?? process.env
  const inputs = readInputs(env)
  const deps: DeployDeps = {...defaultDeps(env), ...options.deps}
  const {log} = deps

  const result = await withRemote(
    deps,
    {privateKey: inputs.sshKey, remoteUser: REMOTE_USER, knownHostsFile: deps.knownHostsFile},
    inputs.host,
    async exec => {
      log('Checking the volume')
      await verifyVolume(exec)
      await verifyDataDirs(exec)

      log('Writing the stack files')
      const touched = new Set(await syncStack(exec, loadStackFiles(APP_ROOT, inputs)))

      log('Starting OpenBao and Dex')
      await composeUp(exec, {edge: false})
      if (touched.has('dex')) {
        log('dex.yaml changed: recreating Dex')
        await composeUp(exec, {edge: false, recreate: 'dex'})
      }

      let state = await probeStoreState(exec)
      const edgeStarted = state !== 'uninitialized'
      if (edgeStarted) {
        log('Starting Caddy (the edge profile)')
        await composeUp(exec, {edge: true})
        if (touched.has('caddy')) {
          log('Caddyfile changed: recreating Caddy')
          await composeUp(exec, {edge: true, recreate: 'caddy'})
        }
      } else {
        log('The store is not initialised: Caddy stays down. Run provisioning to initialise it before 443 opens.')
      }

      try {
        await runStep(
          exec,
          'prune unused images',
          `set -eu
# vault-step:prune
docker image prune -af
echo VAULT_PRUNED`,
          ['VAULT_PRUNED'],
        )
      } catch (error) {
        log(`Image prune failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`)
      }

      state = await probeStoreState(exec)
      return {state, edgeStarted, openbaoConfigPending: touched.has('openbao')} satisfies DeployResult
    },
  )

  if (result.edgeStarted) await checkPublicRoute(inputs.host, deps)

  if (result.openbaoConfigPending) {
    log(
      'openbao.hcl changed on the host and is not applied: OpenBao was not restarted, because a restart seals the store. It takes effect at the next restart; unseal afterwards with `infra vault unseal`.',
    )
  }
  if (result.state === 'sealed') {
    log('The store is sealed. Run `infra vault unseal` with the unseal share.')
  } else if (result.state === 'unsealed') {
    log('The store is unsealed.')
  }
  return result
}

if (import.meta.main) {
  deploy().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
