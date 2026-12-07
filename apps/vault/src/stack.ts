// ─── The stack on the host ────────────────────────────────────────────────────
//
// What provisioning and the deploy share: the files of the stack and how they reach the host, the compose commands, and
// the probes of the volume and of the store. Every probe prints a sentinel; a caller needs exit 0 AND a recognised last
// line, and anything else fails closed.

import type {DataDir, VaultService} from './host'
import type {ManagedFile, RemoteExec} from './remote'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {
  EDGE_PROFILE,
  VAULT_APP_DIR,
  VAULT_DATA_DIRS,
  VAULT_LOOPBACK_URL,
  VAULT_MARKER_DATA_DIR,
  VAULT_SENTINEL_CONTENT,
  VAULT_SENTINEL_PATH,
  VAULT_VOLUME_MOUNT,
} from './host'
import {applyManagedFile, bashCommand, expectSentinel, nonEmptyLines, runStep, safePath} from './remote'

export interface StackInputs {
  host: string
  githubClientId: string
  githubClientSecret: string
  oidcClientSecret: string
}

/**
 * The `.env` the compose file reads. Compose interpolates `$` in it, so the deploy only accepts values made of
 * `[A-Za-z0-9._~=-]` (see `readStackSecrets` in inputs.ts). It is written over SSH stdin, mode 0600, and lives on the root disk.
 */
export function buildEnvFile(inputs: StackInputs): string {
  return `${[
    `VAULT_HOST=${inputs.host}`,
    `GITHUB_CLIENT_ID=${inputs.githubClientId}`,
    `GITHUB_CLIENT_SECRET=${inputs.githubClientSecret}`,
    `OPENBAO_OIDC_CLIENT_SECRET=${inputs.oidcClientSecret}`,
  ].join('\n')}\n`
}

/** What a changed file affects. `compose` is the compose file or `.env`: compose recreates what they change. */
export type Touch = VaultService | 'compose'

export interface StackFile extends ManagedFile {
  touches: Touch
}

/** The config file each service reads at start. A change to one is applied only by a restart of its service. */
export const SERVICE_CONFIG_PATH = {
  openbao: `${VAULT_APP_DIR}/config/openbao.hcl`,
  dex: `${VAULT_APP_DIR}/config/dex.yaml`,
  caddy: `${VAULT_APP_DIR}/config/Caddyfile`,
} as const satisfies Record<VaultService, string>

/** The files of the stack, read from the app directory of this repository. Only `.env` holds a secret. */
export function loadStackFiles(appRoot: string, inputs: StackInputs): StackFile[] {
  const local = (relative: string): string => readFileSync(join(appRoot, relative), 'utf8')
  return [
    {
      path: `${VAULT_APP_DIR}/docker-compose.yaml`,
      mode: '0644',
      content: local('docker-compose.yaml'),
      touches: 'compose',
    },
    {path: SERVICE_CONFIG_PATH.openbao, mode: '0644', content: local('config/openbao.hcl'), touches: 'openbao'},
    {path: SERVICE_CONFIG_PATH.dex, mode: '0644', content: local('config/dex.yaml'), touches: 'dex'},
    {path: SERVICE_CONFIG_PATH.caddy, mode: '0644', content: local('config/Caddyfile'), touches: 'caddy'},
    {path: `${VAULT_APP_DIR}/.env`, mode: '0600', content: buildEnvFile(inputs), touches: 'compose'},
  ]
}

/** Writes every file that differs and returns what the changed ones affect. Contents travel over stdin only. */
export async function syncStack(exec: RemoteExec, files: readonly StackFile[]): Promise<Touch[]> {
  const touched = new Set<Touch>()
  for (const file of files) {
    if (await applyManagedFile(exec, file)) touched.add(file.touches)
  }
  return [...touched]
}

// ─── Compose ──────────────────────────────────────────────────────────────────

const COMPOSE_WAIT = '--wait --wait-timeout 90'

/**
 * A remote deadline above the compose wait, which covers the image pull as well: a hung compose must not hold the SSH
 * session until the job's limit. Same shape as the `timeout` wrapper on the traces compose steps.
 */
const COMPOSE_DEADLINE_SECONDS = 300

export interface ComposeUpOptions {
  /** Adds the `edge` profile, which is what starts Caddy, the only public service. */
  edge: boolean
  /** Recreate this one service, without its dependencies. Never OpenBao: a restart seals the store. */
  recreate?: Exclude<VaultService, 'openbao'>
  /** Start this one service and nothing it depends on. A restore starts OpenBao alone to read the store first. */
  only?: Exclude<VaultService, 'caddy'>
}

/**
 * `docker compose up -d` from the app directory. No `--force-recreate` unless a service is named: OpenBao is recreated
 * only when its compose definition changes (an image bump), and that seals it, so a deploy never does it by accident.
 */
export async function composeUp(exec: RemoteExec, options: ComposeUpOptions): Promise<void> {
  const profile = options.edge ? `--profile ${EDGE_PROFILE} ` : ''
  const recreate = options.recreate === undefined ? '' : ` --force-recreate --no-deps ${options.recreate}`
  const only = options.only === undefined ? '' : ` --no-deps ${options.only}`
  await runStep(
    exec,
    options.recreate === undefined
      ? options.only === undefined
        ? 'start the stack'
        : `start ${options.only}`
      : `recreate ${options.recreate}`,
    `set -eu
# vault-step:compose-up
cd ${safePath(VAULT_APP_DIR)}
timeout ${COMPOSE_DEADLINE_SECONDS} docker compose ${profile}up -d ${COMPOSE_WAIT}${recreate}${only}
echo VAULT_COMPOSE_UP`,
    ['VAULT_COMPOSE_UP'],
  )
}

/**
 * Whether a service's config file was installed after the running container started, so the container has not read
 * it. This is read from the host on every run and not inferred from what this run wrote: a run that installed the file
 * and then failed leaves it installed, and the retry finds nothing to write but must still apply it.
 *
 * `false` for a service that is not running: its next start reads the installed file. Never changes anything.
 */
export async function configPending(exec: RemoteExec, service: VaultService): Promise<boolean> {
  const label = `read the ${service} config state`
  const result = await exec(
    bashCommand(`set -eu
# vault-step:config-state:${service}
cd ${safePath(VAULT_APP_DIR)}
id=$(docker compose --profile ${EDGE_PROFILE} ps -q ${service})
if [ -z "$id" ]; then echo VAULT_CONFIG_NOT_RUNNING; exit 0; fi
echo "started=$(docker inspect -f '{{.State.StartedAt}}' "$id")"
echo "mtime=$(stat -c %.3Y ${safePath(SERVICE_CONFIG_PATH[service])})"
echo VAULT_CONFIG_FACTS`),
  )
  if (
    expectSentinel(result, ['VAULT_CONFIG_FACTS', 'VAULT_CONFIG_NOT_RUNNING'], label) === 'VAULT_CONFIG_NOT_RUNNING'
  ) {
    return false
  }
  const fact = (name: string): string | undefined =>
    nonEmptyLines(result.stdout)
      .find(line => line.startsWith(`${name}=`))
      ?.slice(name.length + 1)
  const startedMs = Date.parse(fact('started') ?? '')
  const mtimeMs = Number(fact('mtime') ?? '') * 1000
  if (!Number.isFinite(startedMs) || !Number.isFinite(mtimeMs)) {
    throw new TypeError(`${label}: unrecognised answer from the host (the start time or the file time did not parse)`)
  }
  return mtimeMs > startedMs
}

/**
 * Stops and removes a running Caddy, then proves no container publishes 443. Docker-published ports bypass UFW, so
 * this is what keeps a store that may be uninitialised from sitting behind a public route during a provisioning rerun.
 * Safe on a host that never had Caddy.
 */
export async function stopEdge(exec: RemoteExec): Promise<void> {
  await runStep(
    exec,
    'stop the edge',
    `set -eu
# vault-step:edge-stop
cd ${safePath(VAULT_APP_DIR)}
docker compose --profile ${EDGE_PROFILE} rm -sf caddy
if [ -n "$(docker ps -q --filter publish=443)" ]; then echo VAULT_EDGE_STILL_UP; exit 1; fi
echo VAULT_EDGE_DOWN`,
    ['VAULT_EDGE_DOWN'],
  )
}

/**
 * Stops OpenBao and Dex and proves nothing in the stack is running. A restore uses it when the store it started is not
 * the one it expected, so nothing keeps answering on the host.
 */
export async function stopServices(exec: RemoteExec): Promise<void> {
  await runStep(
    exec,
    'stop the services',
    `set -eu
# vault-step:services-stop
cd ${safePath(VAULT_APP_DIR)}
docker compose --profile ${EDGE_PROFILE} stop
if [ -n "$(docker compose --profile ${EDGE_PROFILE} ps -q --status running)" ]; then echo VAULT_SERVICES_STILL_UP; exit 1; fi
echo VAULT_SERVICES_STOPPED`,
    ['VAULT_SERVICES_STOPPED'],
  )
}

// ─── The store ────────────────────────────────────────────────────────────────

export type StoreState = 'uninitialized' | 'sealed' | 'unsealed'

/**
 * Classifies the body of `sys/seal-status`. A state is claimed only when the body proves it: both `initialized` and
 * `sealed` are booleans, a sealed or unsealed store is `initialized: true`, and an uninitialised one is `initialized:
 * false` and sealed (OpenBao reports it so). Anything else, including a body that is not JSON, is `unknown`.
 */
export function classifySealStatus(body: string): StoreState | 'unknown' {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return 'unknown'
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'unknown'
  const {initialized, sealed} = parsed as Record<string, unknown>
  if (typeof initialized !== 'boolean' || typeof sealed !== 'boolean') return 'unknown'
  if (!initialized) return sealed ? 'uninitialized' : 'unknown'
  return sealed ? 'sealed' : 'unsealed'
}

/**
 * Reads `sys/seal-status` on the droplet's loopback and classifies it here, where it can be tested: the host prints the
 * body and a sentinel. An unreachable store, or a body that does not prove a state, fails the step: the callers start
 * the public route on `initialized`, so they never act on a guess.
 */
export async function probeStoreState(exec: RemoteExec): Promise<StoreState> {
  const label = 'read the store state'
  const result = await exec(
    bashCommand(`set -eu
# vault-step:store-state
curl -fsS --max-time 10 ${VAULT_LOOPBACK_URL}/v1/sys/seal-status
echo
echo VAULT_STATE_BODY`),
  )
  expectSentinel(result, ['VAULT_STATE_BODY'], label)
  const state = classifySealStatus(nonEmptyLines(result.stdout).slice(0, -1).join('\n'))
  if (state === 'unknown') {
    throw new Error(`${label}: unrecognised store state (the answer did not prove initialized and sealed)`)
  }
  return state
}

// ─── The volume ───────────────────────────────────────────────────────────────

/** The volume is mounted and carries the sentinel. A deploy never touches a host whose volume is missing. */
export async function verifyVolume(exec: RemoteExec): Promise<void> {
  const mount = safePath(VAULT_VOLUME_MOUNT)
  const file = safePath(VAULT_SENTINEL_PATH)
  await runStep(
    exec,
    'verify the volume',
    `set -eu
# vault-step:verify-volume
if ! mountpoint -q ${mount}; then echo VAULT_NOT_MOUNTED; exit 1; fi
if [ "$(cat ${file})" = ${VAULT_SENTINEL_CONTENT} ]; then echo VAULT_VOLUME_OK; else echo VAULT_SENTINEL_UNRECOGNISED; exit 1; fi`,
    ['VAULT_VOLUME_OK'],
  )
}

const DIRECTORIES = Object.values(VAULT_DATA_DIRS)
/** What provisioning creates: the service directories and the marker directory Caddy bind-mounts. */
const CREATED_DIRECTORIES: readonly DataDir[] = [...DIRECTORIES, VAULT_MARKER_DATA_DIR]

/** Creates the data directories with their owner and mode: root-owned parents first, then each service directory. */
export function dataDirsScript(): string {
  const mount = safePath(VAULT_VOLUME_MOUNT)
  const parents = [...new Set(CREATED_DIRECTORIES.map(dir => dir.path.slice(0, dir.path.lastIndexOf('/'))))].filter(
    parent => parent !== VAULT_VOLUME_MOUNT,
  )
  return `set -eu
# vault-step:data-dirs
if ! mountpoint -q ${mount}; then echo VAULT_NOT_MOUNTED; exit 1; fi
grep -qx ${VAULT_SENTINEL_CONTENT} ${safePath(VAULT_SENTINEL_PATH)}
${parents.map(parent => `install -d -m 0700 -o 0 -g 0 ${safePath(parent)}`).join('\n')}
${CREATED_DIRECTORIES.map(dir => `install -d -m ${dir.mode} -o ${dir.uid} -g ${dir.gid} ${safePath(dir.path)}`).join('\n')}
echo VAULT_DIRS_OK`
}

export async function createDataDirs(exec: RemoteExec): Promise<void> {
  await runStep(exec, 'create the data directories', dataDirsScript(), ['VAULT_DIRS_OK'])
}

/** Every data directory exists with its owner and mode. Creates nothing: a deploy never writes store data. */
export async function verifyDataDirs(exec: RemoteExec): Promise<void> {
  const mount = safePath(VAULT_VOLUME_MOUNT)
  const checks = DIRECTORIES.map(
    dir =>
      `[ "$(stat -c '%u:%g:%a' ${safePath(dir.path)})" = '${dir.uid}:${dir.gid}:${dir.mode.slice(1)}' ] || { echo VAULT_DIR_WRONG; exit 1; }`,
  )
  await runStep(
    exec,
    'verify the data directories',
    `set -eu
# vault-step:verify-dirs
if ! mountpoint -q ${mount}; then echo VAULT_NOT_MOUNTED; exit 1; fi
${checks.join('\n')}
echo VAULT_DIRS_OK`,
    ['VAULT_DIRS_OK'],
  )
}
