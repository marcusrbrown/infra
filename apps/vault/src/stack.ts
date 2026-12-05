// ─── The stack on the host ────────────────────────────────────────────────────
//
// What provisioning and the deploy share: the files of the stack and how they reach the host, the compose commands, and
// the probes of the volume and of the store. Every probe prints a sentinel; a caller needs exit 0 AND a recognised last
// line, and anything else fails closed.

import type {VaultService} from './host'
import type {ManagedFile, RemoteExec} from './remote'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {
  EDGE_PROFILE,
  VAULT_APP_DIR,
  VAULT_DATA_DIRS,
  VAULT_LOOPBACK_URL,
  VAULT_SENTINEL_CONTENT,
  VAULT_SENTINEL_PATH,
  VAULT_VOLUME_MOUNT,
} from './host'
import {applyManagedFile, runStep, safePath} from './remote'

export interface StackInputs {
  host: string
  githubClientId: string
  githubClientSecret: string
  oidcClientSecret: string
}

/**
 * The `.env` the compose file reads. Compose interpolates `$` in it, so the deploy only accepts values made of
 * `[A-Za-z0-9._~-]` (see `readInputs`). It is written over SSH stdin, mode 0600, and lives on the root disk.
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
    {
      path: `${VAULT_APP_DIR}/config/openbao.hcl`,
      mode: '0644',
      content: local('config/openbao.hcl'),
      touches: 'openbao',
    },
    {path: `${VAULT_APP_DIR}/config/dex.yaml`, mode: '0644', content: local('config/dex.yaml'), touches: 'dex'},
    {path: `${VAULT_APP_DIR}/config/Caddyfile`, mode: '0644', content: local('config/Caddyfile'), touches: 'caddy'},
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

export interface ComposeUpOptions {
  /** Adds the `edge` profile, which is what starts Caddy, the only public service. */
  edge: boolean
  /** Recreate this one service, without its dependencies. Never OpenBao: a restart seals the store. */
  recreate?: Exclude<VaultService, 'openbao'>
}

/**
 * `docker compose up -d` from the app directory. No `--force-recreate` unless a service is named: OpenBao is recreated
 * only when its compose definition changes (an image bump), and that seals it, so a deploy never does it by accident.
 */
export async function composeUp(exec: RemoteExec, options: ComposeUpOptions): Promise<void> {
  const profile = options.edge ? `--profile ${EDGE_PROFILE} ` : ''
  const recreate = options.recreate === undefined ? '' : ` --force-recreate --no-deps ${options.recreate}`
  await runStep(
    exec,
    options.recreate === undefined ? 'start the stack' : `recreate ${options.recreate}`,
    `set -eu
# vault-step:compose-up
cd ${safePath(VAULT_APP_DIR)}
docker compose ${profile}up -d ${COMPOSE_WAIT}${recreate}
echo VAULT_COMPOSE_UP`,
    ['VAULT_COMPOSE_UP'],
  )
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

// ─── The store ────────────────────────────────────────────────────────────────

export type StoreState = 'uninitialized' | 'sealed' | 'unsealed'

const STATE_SENTINELS = ['VAULT_STATE_UNINITIALIZED', 'VAULT_STATE_SEALED', 'VAULT_STATE_UNSEALED'] as const

/**
 * Reads `sys/seal-status` on the droplet's loopback. An uninitialised store also reports `sealed: true`, so the
 * `initialized` check comes first. An unreachable store, or an answer that is neither, fails the step.
 */
export async function probeStoreState(exec: RemoteExec): Promise<StoreState> {
  const sentinel = await runStep(
    exec,
    'read the store state',
    `set -eu
# vault-step:store-state
body=$(curl -fsS --max-time 10 ${VAULT_LOOPBACK_URL}/v1/sys/seal-status)
if printf '%s' "$body" | grep -Eq '"initialized"[[:space:]]*:[[:space:]]*false'; then echo VAULT_STATE_UNINITIALIZED
elif printf '%s' "$body" | grep -Eq '"sealed"[[:space:]]*:[[:space:]]*true'; then echo VAULT_STATE_SEALED
elif printf '%s' "$body" | grep -Eq '"sealed"[[:space:]]*:[[:space:]]*false'; then echo VAULT_STATE_UNSEALED
else echo VAULT_STATE_UNKNOWN; exit 1; fi`,
    STATE_SENTINELS,
  )
  return sentinel === 'VAULT_STATE_UNINITIALIZED'
    ? 'uninitialized'
    : sentinel === 'VAULT_STATE_SEALED'
      ? 'sealed'
      : 'unsealed'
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

/** Creates the data directories with their owner and mode: root-owned parents first, then each service directory. */
export function dataDirsScript(): string {
  const mount = safePath(VAULT_VOLUME_MOUNT)
  const parents = [...new Set(DIRECTORIES.map(dir => dir.path.slice(0, dir.path.lastIndexOf('/'))))].filter(
    parent => parent !== VAULT_VOLUME_MOUNT,
  )
  return `set -eu
# vault-step:data-dirs
if ! mountpoint -q ${mount}; then echo VAULT_NOT_MOUNTED; exit 1; fi
grep -qx ${VAULT_SENTINEL_CONTENT} ${safePath(VAULT_SENTINEL_PATH)}
${parents.map(parent => `install -d -m 0700 -o 0 -g 0 ${safePath(parent)}`).join('\n')}
${DIRECTORIES.map(dir => `install -d -m ${dir.mode} -o ${dir.uid} -g ${dir.gid} ${safePath(dir.path)}`).join('\n')}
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
