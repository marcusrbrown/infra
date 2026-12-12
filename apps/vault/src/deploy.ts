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
//   3. install the Raft snapshot timer: the snapshot and marker directories, the script and the two units, and enable
//      the timer. The directories come first because Caddy mounts the marker directory
//   4. write the compose file, the three service configs and the `.env` (the secrets travel over stdin only)
//   5. recreate Dex first when its config is newer than the running container (a crash-looping Dex fails the health
//      wait of a plain start), then start OpenBao and Dex (`docker compose up -d`, no edge profile), then read the store
//      state on the loopback. An OpenBao config change is NOT applied: a restart seals the store, so the deploy says
//      so and leaves the restart to the operator
//   6. start Caddy (the `edge` profile) only when the store is proven initialised, and recreate it if its config
//      changed. When the store is uninitialised, or its state cannot be read, a Caddy that already runs is stopped and
//      removed and the deploy proves nothing publishes 443 (`stopEdge`); a state that cannot be read then fails the run
//   7. prune unused images (a failure only warns), read the state again under the same guard as step 5, and check the
//      public route answers as OpenBao
//
// A restart of OpenBao (an image bump changes its compose definition) leaves the store sealed. The deploy reports it
// and succeeds: unsealing needs the operator's share, which the deploy never holds.
//
// Everything a host does goes through one injected `Runner`, so tests assert on every argv and every stdin byte.
//
// Rules this file keeps:
//   - a secret travels over SSH stdin only; the ssh argv and the ssh child's environment carry none
//   - the inputs are exactly `VAULT_DEPLOY_SECRETS` and `VAULT_DEPLOY_VARS`; a conventions test compares them with the
//     workflow. No root token, snapshot token or cloud API token is ever read: the timer's token is installed by
//     `infra vault snapshot-token`, never by the deploy
//   - host keys are checked (`StrictHostKeyChecking=yes`) against the pinned `.github/known_hosts`
//   - a remote probe prints a sentinel and needs exit 0 plus a recognised sentinel; anything else fails closed

import type {MaterializedIdentity} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import type {EnvLike, StackSecrets} from './inputs'
import type {ControlDir, RemoteExec, Runner} from './remote'
import type {StoreState} from './stack'
import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {materializeIdentityFile} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import {ensureCaTrust, type CaTrustDeployOption} from '@marcusrbrown/infra-shared/server/ssh-ca-reconcile'
import {certModeActive, SSH_CERT_DIR_ENV, useCertPolicy} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'

import {validateVaultHost} from './host'
import {readStackSecrets} from './inputs'
import {makeControlDir, runStep, withRemote} from './remote'
import {installSnapshotTimer} from './snapshot'
import {
  composeUp,
  configPending,
  loadStackFiles,
  probeStoreState,
  stopEdge,
  syncStack,
  verifyDataDirs,
  verifyVolume,
} from './stack'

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

export type {EnvLike}

export interface DeployInputs extends StackSecrets {
  host: string
  /** The private key for CI. Unset in local mode, where `SSH_AUTH_SOCK` carries the identity. */
  sshKey: string | undefined
}

function read(env: EnvLike, name: DeployInputName): string {
  return env[name]?.trim() ?? ''
}

/** Read and validate every input. Throws, naming the input and never its value, before any SSH argv exists. */
export function readInputs(env: EnvLike, options: {certificate?: boolean} = {}): DeployInputs {
  let host: string
  try {
    host = validateVaultHost(read(env, 'VAULT_HOST'))
  } catch {
    // VAULT_HOST is a secret: the message names it and never repeats it.
    throw new Error('VAULT_HOST is required and must be a lower-case DNS name such as vault.fro.bot')
  }

  const sshKey = read(env, 'VAULT_SSH_KEY')
  // A certificate run carries its identity in the issued key and certificate: it needs neither an agent nor a static key.
  if (options.certificate !== true && sshKey === '' && (env.SSH_AUTH_SOCK ?? '') === '') {
    throw new Error('SSH context is required: set VAULT_SSH_KEY (CI) or run with SSH_AUTH_SOCK set (local)')
  }

  return {host, sshKey: sshKey === '' ? undefined : sshKey, ...readStackSecrets(env)}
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
  /** `openbao.hcl` on the host is newer than the running OpenBao, which has not restarted since: it is not applied. */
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

/** Fail closed on an unreadable store state: the probe's own error is the one the caller sees, so a failed stop is logged. */
async function stopEdgeOrWarn(exec: RemoteExec, log: DeployDeps['log']): Promise<void> {
  try {
    await stopEdge(exec)
  } catch (stopError) {
    log(
      `The edge could not be stopped (check that nothing publishes 443): ${stopError instanceof Error ? stopError.message : String(stopError)}`,
    )
  }
}

/**
 * Reads the store state, and keeps the edge down whenever the state does not prove an initialised store: a read that
 * fails stops it before the error propagates, and `uninitialized` stops it before the state is returned. Every read of
 * the state in this file goes through here, so the first check and the last apply the same policy.
 */
async function readStateGuardingEdge(exec: RemoteExec, log: DeployDeps['log']): Promise<StoreState> {
  let state: StoreState
  try {
    state = await probeStoreState(exec)
  } catch (error) {
    await stopEdgeOrWarn(exec, log)
    throw error
  }
  if (state === 'uninitialized') await stopEdge(exec)
  return state
}

/**
 * Deploys the store stack. Inputs are validated before any SSH argv exists; then the shared connection and the steps in
 * the file header run in order.
 */
export interface DeployOptions {
  env?: EnvLike
  deps?: Partial<DeployDeps>
  /**
   * Keeps the host's CA trust current once the deploy is done (see `ssh-ca-reconcile.ts`). Absent: trust is left alone.
   * The entry point passes it; a test that calls `deploy()` does not touch the network. The key is read from this
   * store's own public endpoint, which answers only while the store is unsealed: a sealed store skips the step.
   */
  caTrust?: CaTrustDeployOption
  /**
   * Directory with the issued key and certificate of a certificate run (`INFRA_SSH_CERT_DIR`). Absent: the static
   * identity, as before.
   */
  sshCertDir?: string | undefined
  /**
   * The recovery deploy, run from the offline kit (`--offline-kit` on the command line). The store may be what is being
   * rebuilt, so no certificate can be signed: the kit's `VAULT_SSH_KEY` (or the agent, when the kit has none) is the
   * identity, over `-F /dev/null`, the pinned host keys, `IdentitiesOnly`, `IdentityAgent=none` when a key file is used,
   * and no shared connection. It cannot be combined with a certificate directory. It also skips CA trust reconciliation,
   * which would fetch the CA key from the store and may change the host's trust.
   */
  offlineKit?: boolean | undefined
}

export async function deploy(options: DeployOptions = {}): Promise<DeployResult> {
  if (options.offlineKit === true && (options.sshCertDir ?? process.env[SSH_CERT_DIR_ENV]) !== undefined) {
    throw new Error('An offline kit deploy cannot use a certificate directory: it takes the kit identity only.')
  }
  const restoreCertPolicy = useCertPolicy(options.sshCertDir ?? process.env[SSH_CERT_DIR_ENV])
  try {
    return await runDeploy(options, certModeActive())
  } finally {
    restoreCertPolicy()
  }
}

async function runDeploy(options: DeployOptions, certificate: boolean): Promise<DeployResult> {
  const env = options.env ?? process.env
  const inputs = readInputs(env, {certificate})
  const deps: DeployDeps = {...defaultDeps(env), ...options.deps}
  const {log} = deps

  const result = await withRemote(
    deps,
    {
      privateKey: inputs.sshKey,
      remoteUser: REMOTE_USER,
      knownHostsFile: deps.knownHostsFile,
      ...(options.offlineKit === true ? {offlineKit: true} : {}),
    },
    inputs.host,
    async exec => {
      log('Checking the volume')
      await verifyVolume(exec)
      await verifyDataDirs(exec)

      log('Installing the snapshot timer')
      await installSnapshotTimer(exec, APP_ROOT)

      log('Writing the stack files')
      await syncStack(exec, loadStackFiles(APP_ROOT, inputs))

      // What a service still has to pick up is read from the host, never from what this run wrote: a run that installed
      // a file and stopped before recreating leaves the file installed, and the retry writes nothing.
      // A Dex that crash-loops on a bad config fails the `--wait` of a plain `up`, so a pending Dex config is applied
      // first: the recreation waits for the healthy container the new file produces.
      if (await configPending(exec, 'dex')) {
        log('dex.yaml is newer than the running Dex: recreating Dex')
        await composeUp(exec, {edge: false, recreate: 'dex'})
      }
      log('Starting OpenBao and Dex')
      await composeUp(exec, {edge: false})
      const openbaoConfigPending = await configPending(exec, 'openbao')

      // Caddy is the only public service. A start without the `edge` profile does not stop one that already runs, so
      // whenever the store is not proven initialised, the edge is stopped and removed here: the unauthenticated init
      // endpoint must never sit behind a public route.
      let state = await readStateGuardingEdge(exec, log)
      const edgeStarted = state !== 'uninitialized'
      if (edgeStarted) {
        log('Starting Caddy (the edge profile)')
        await composeUp(exec, {edge: true})
        if (await configPending(exec, 'caddy')) {
          log('The Caddyfile is newer than the running Caddy: recreating Caddy')
          await composeUp(exec, {edge: true, recreate: 'caddy'})
        }
      } else {
        log('The store is not initialised: Caddy is down. Run provisioning to initialise it before 443 opens.')
      }

      try {
        await runStep(
          exec,
          'prune unused images',
          `set -eu
# vault-step:prune
timeout 120 docker image prune -af
echo VAULT_PRUNED`,
          ['VAULT_PRUNED'],
        )
      } catch (error) {
        log(`Image prune failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`)
      }

      state = await readStateGuardingEdge(exec, log)
      if (edgeStarted && state === 'uninitialized') {
        throw new Error(
          'The store reports uninitialised after Caddy started. The edge was stopped and nothing publishes 443. Do not reopen it until the store is understood: check the volume and the data directories.',
        )
      }
      const outcome = {state, edgeStarted, openbaoConfigPending} satisfies DeployResult

      // The public route answers before trust is touched. Trust goes last, so a trust problem never keeps the store from
      // deploying (it still fails the run), and it uses this session and its control socket: no second connection. It
      // never touches `authorized_keys`, so the CI deploy key and the kit key keep working through every run.
      if (edgeStarted) await checkPublicRoute(inputs.host, deps)
      if (options.offlineKit === true) {
        // The recovery deploy needs no store: reconciling trust reads the CA key from it (`/v1/ssh/public_key`), so it is
        // skipped whatever `caTrust` says, and the host's trust is not touched. A run that can reach the store reconciles it.
        log('Offline kit deploy: host trust was left alone (no store call; run an ordinary deploy to reconcile it).')
      } else if (options.caTrust) {
        await ensureCaTrust({
          hostType: 'vault',
          mode: 'reconcile',
          fetch: options.caTrust.fetch,
          url: `https://${inputs.host}/v1/ssh/public_key`,
          log,
          run: async (command, stdin) => {
            const answer = await exec(command, stdin)
            return {exitCode: answer.exitCode, stdout: answer.stdout}
          },
        })
      }
      return outcome
    },
  )

  if (result.openbaoConfigPending) {
    log(
      'openbao.hcl on the host is newer than the running OpenBao, and is not applied: OpenBao was not restarted, because a restart seals the store. It takes effect at the next restart; unseal afterwards with `infra vault unseal`. This warning repeats until then.',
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
  deploy({
    caTrust: {fetch: (url, init) => globalThis.fetch(url, init)},
    offlineKit: process.argv.slice(2).includes('--offline-kit'),
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
