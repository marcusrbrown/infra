// ─── Raft snapshot timer ──────────────────────────────────────────────────────
//
// A systemd timer on the vault host writes a Raft snapshot to the volume, then the freshness marker. The marker is the
// time of the last successful snapshot and nothing else, so a failed run leaves the old one and a stopped timer shows
// as a stale marker. Caddy serves the marker (`config/Caddyfile`); the status probe and the daily report read it
// (`packages/shared/status/vault-snapshot-marker.ts`).
//
// The timer reads a snapshot-only token from a root-owned 0600 file on the host. This module never reads, writes or
// names a token value: `infra vault snapshot-token` installs it over SSH stdin, and the deploy only installs the
// script and the units.

import type {ManagedFile, RemoteExec} from './remote'

import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {VAULT_SNAPSHOT_MARKER_PATH} from '@marcusrbrown/infra-shared/status/vault-snapshot-marker'

import {
  VAULT_LOOPBACK_URL,
  VAULT_MARKER_DATA_DIR,
  VAULT_MARKER_DIR,
  VAULT_SENTINEL_CONTENT,
  VAULT_SENTINEL_PATH,
  VAULT_SNAPSHOT_DIR,
  VAULT_SNAPSHOT_KEEP,
  VAULT_SNAPSHOT_SCRIPT,
  VAULT_SNAPSHOT_TOKEN_FILE,
  VAULT_SNAPSHOT_UNIT,
} from './host'
import {applyManagedFile, runStep, safePath} from './remote'

/** Where the marker file lives: the marker directory plus the name of the public path Caddy serves it at. */
export const VAULT_MARKER_FILE = `${VAULT_MARKER_DIR}${VAULT_SNAPSHOT_MARKER_PATH}`

const UNIT_DIR = '/etc/systemd/system'
const SNAPSHOT_API = '/v1/sys/storage/raft/snapshot'

export interface SnapshotScriptOptions {
  sentinel: string
  snapshotDir: string
  markerFile: string
  tokenFile: string
  /** How many snapshots stay after a successful run. */
  keep: number
  /** The OpenBao listener the snapshot is read from. */
  baseUrl: string
}

const DEFAULTS: SnapshotScriptOptions = {
  sentinel: VAULT_SENTINEL_PATH,
  snapshotDir: VAULT_SNAPSHOT_DIR,
  markerFile: VAULT_MARKER_FILE,
  tokenFile: VAULT_SNAPSHOT_TOKEN_FILE,
  keep: VAULT_SNAPSHOT_KEEP,
  baseUrl: VAULT_LOOPBACK_URL,
}

const MAX_KEEP = 365

/**
 * The script the snapshot service runs. In order: check the volume and the token file, read the snapshot into a partial
 * file, require it to be non-empty, move it into place, write the marker, then prune. A failure at any step stops the
 * script before the marker, so the old marker stands. The token reaches curl as a header file, never in argv.
 *
 * Every path is validated before it is placed in the script, and the options are overridable only so a test can run the
 * script against a temporary directory with a stubbed curl.
 */
export function raftSnapshotScript(options: Partial<SnapshotScriptOptions> = {}): string {
  const {sentinel, snapshotDir, markerFile, tokenFile, keep, baseUrl} = {...DEFAULTS, ...options}
  if (!Number.isInteger(keep) || keep < 1 || keep > MAX_KEEP) {
    throw new Error(`Invalid keep count: expected an integer from 1 to ${MAX_KEEP}`)
  }
  if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(baseUrl)) throw new Error('Invalid snapshot URL: expected loopback HTTP')
  return `#!/bin/bash
# Rendered by apps/vault/src/snapshot.ts and installed by the deploy. A change here is overwritten at the next deploy.
set -euo pipefail
umask 077

sentinel='${safePath(sentinel)}'
snapshot_dir='${safePath(snapshotDir)}'
marker='${safePath(markerFile)}'
token_file='${safePath(tokenFile)}'
url='${baseUrl}${SNAPSHOT_API}'
keep=${keep}

grep -qx ${VAULT_SENTINEL_CONTENT} "$sentinel" || { echo 'the vault volume is not mounted' >&2; exit 1; }
[ -s "$token_file" ] || { echo 'no snapshot token is installed' >&2; exit 1; }

stamp=$(date -u +%Y%m%dT%H%M%SZ)
partial="$snapshot_dir/.raft-$stamp.partial"
final="$snapshot_dir/raft-$stamp.snap"
trap 'rm -f -- "$partial"' EXIT

curl --fail --silent --show-error --max-time 300 --header "@$token_file" --output "$partial" "$url"
[ -s "$partial" ] || { echo 'the snapshot is empty' >&2; exit 1; }
mv -- "$partial" "$final"

# The marker is written last, and moved into place whole.
date -u +%Y-%m-%dT%H:%M:%SZ > "$marker.new"
chmod 0644 "$marker.new"
mv -f -- "$marker.new" "$marker"

# Keep the newest snapshots. Names sort by time.
find "$snapshot_dir" -maxdepth 1 -name 'raft-*.snap' | sort -r | tail -n +"$((keep + 1))" | while IFS= read -r old; do
  rm -f -- "$old"
done
`
}

/** The script and the two units, as the managed files the deploy installs. Units reload systemd when they change. */
export function loadSnapshotFiles(appRoot: string): ManagedFile[] {
  const local = (name: string): string => readFileSync(join(appRoot, 'config', name), 'utf8')
  return [
    {path: VAULT_SNAPSHOT_SCRIPT, mode: '0700', content: raftSnapshotScript()},
    {
      path: `${UNIT_DIR}/${VAULT_SNAPSHOT_UNIT}.service`,
      mode: '0644',
      content: local(`${VAULT_SNAPSHOT_UNIT}.service`),
      afterChange: 'systemctl daemon-reload',
    },
    {
      path: `${UNIT_DIR}/${VAULT_SNAPSHOT_UNIT}.timer`,
      mode: '0644',
      content: local(`${VAULT_SNAPSHOT_UNIT}.timer`),
      // A timer that is already active keeps its old schedule until it restarts.
      afterChange: `systemctl daemon-reload && systemctl try-restart ${VAULT_SNAPSHOT_UNIT}.timer`,
    },
  ]
}

/**
 * Installs the snapshot directories, the script, the units, and enables the timer. Idempotent. The directories come
 * first because Caddy bind-mounts the marker directory and a missing source stops it. The timer may fire before a token
 * is installed: the service then fails and the marker stays old, which is the alert.
 */
export async function installSnapshotTimer(exec: RemoteExec, appRoot: string): Promise<void> {
  await runStep(
    exec,
    'create the snapshot directories',
    `set -eu
# vault-step:snapshot-dirs
grep -qx ${VAULT_SENTINEL_CONTENT} ${safePath(VAULT_SENTINEL_PATH)}
install -d -m 0700 -o 0 -g 0 ${safePath(VAULT_SNAPSHOT_DIR)}
install -d -m ${VAULT_MARKER_DATA_DIR.mode} -o ${VAULT_MARKER_DATA_DIR.uid} -g ${VAULT_MARKER_DATA_DIR.gid} ${safePath(VAULT_MARKER_DATA_DIR.path)}
echo VAULT_SNAPSHOT_DIRS_OK`,
    ['VAULT_SNAPSHOT_DIRS_OK'],
  )
  for (const file of loadSnapshotFiles(appRoot)) await applyManagedFile(exec, file)
  await runStep(
    exec,
    'enable the snapshot timer',
    `set -eu
# vault-step:snapshot-timer
systemctl enable --now ${VAULT_SNAPSHOT_UNIT}.timer
if systemctl is-enabled --quiet ${VAULT_SNAPSHOT_UNIT}.timer && systemctl is-active --quiet ${VAULT_SNAPSHOT_UNIT}.timer; then
  echo VAULT_SNAPSHOT_TIMER_ACTIVE
else
  echo VAULT_SNAPSHOT_TIMER_INACTIVE
  exit 1
fi`,
    ['VAULT_SNAPSHOT_TIMER_ACTIVE'],
  )
}
