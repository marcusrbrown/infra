#!/usr/bin/env bun
/// <reference types="bun" />

/**
 * Operator-run steps of a host's cutover to certificate SSH. Not part of the published CLI, so it is not an MCP tool and
 * no agent reaches it; not run by CI. Run it with the repo `.env` kept out:
 *
 *   bun --env-file=/dev/null packages/cli/scripts/cert-cutover.ts <command> --app APP [options] [--plan]
 *
 * `--plan` prints every local command and the text sent to the host, and runs nothing. Read it first.
 * Host: `--host H`, else the app's environment variable (GATEWAY_HOST, UMAMI_DOMAIN, DASHBOARD_DOMAIN, CLIPROXY_DOMAIN,
 * BROKER_HOST, TRACES_HOST, VPN_HOST; the vault defaults to its public name), else the store: `config/hosts` (`vpn/address` for
 * the VPN box), read through the operator session the cutover opens anyway, so no extra Touch ID. `--plan` opens nothing.
 *
 * Commands, in cutover order (`docs/runbooks/cert-ssh-cutover.md` has the full sequence)
 *
 *   install-trust      Step 1. Fetches the CA public key from the store's public endpoint and runs the `ssh-ca-trust` script
 *                      on the host, twice. The second run must report UNCHANGED. Static keys stay authorized. Connects with
 *                      the host's current access (the agent while its flag is off; a certificate once it is on).
 *                      `--static` forces the pinned static path whatever the flag says: `ssh -F /dev/null` (no user ssh config),
 *                      so the identities are the ssh-agent's keys (where the kit key is loaded) and ssh's default identity
 *                      files; the repo's known_hosts and StrictHostKeyChecking=yes, and
 *                      `HostKeyAlias=<the app's configured name>` when `--host` is an address. For a host that does not trust the
 *                      store's current CA, which refuses a certificate: a replacement droplet in a restore, or a host after a CA
 *                      rotation. Only install-trust takes it, and only this script: the published CLI has no such flag.
 *   verify             Step 2. An operator certificate logs in; a status certificate runs only the status script and is
 *                      refused a pty and every forwarding; sshd reports the status account's settings. Needs the flag's
 *                      session (Touch ID once). Paced under the host's `ufw limit 22/tcp`.
 *   rotate-deploy-key  Step 3. Makes a new ed25519 key in a 0700 temp directory. One locked host step writes a rotation
 *                      marker (the new fingerprint and the host's time) and appends the public half to the login user's
 *                      authorized_keys beside the old key; the new key's login is proven; a host check, under the lock, confirms
 *                      the marker is still this rotation's and under 10 minutes old; the GitHub Environment secret
 *                      <APP>_SSH_KEY is set with the private key on stdin of `gh secret set` (killed after 2 minutes); one more
 *                      locked step clears the marker only if it is still this rotation's. While the marker exists `keys retire`
 *                      refuses. A rotation that dies leaves it; `--supersede-pending` starts a fresh rotation over it, but only
 *                      once it is more than 15 minutes old, when its rotation can no longer publish. The private key is in no
 *                      argv and is never printed; the directory is removed on exit.
 *                      For a store-fed app (`STORE_FED_APPS`: its CI deploy reads the key from the store, `infra ci exec`) the new
 *                      private key is written to the store, field <APP>_SSH_KEY of the app's deploy record (the one
 *                      `apps/vault/config/inputs.json` names), byte for byte and check-and-set on the version read before any host
 *                      change (a record another rotation wrote since is a conflict, never overwritten), under the operator
 *                      session the cutover already opens (one Touch ID). The session and the record are checked before the host is
 *                      touched; the write comes after the host's ownership check, inside the same deadline. A write the store
 *                      refuses, or whose outcome is not known, stops with the marker left. `gh secret set` runs for such an app only
 *                      with `--github-copy` (the rollback window, while the GitHub copy exists), after the store write; without it
 *                      GitHub is not touched. `--github-copy` is refused for any other app, which sets the GitHub secret as always.
 *   keys list          Step 5, before. Lists the login user's authorized_keys fingerprints.
 *   keys retire        Step 5. Keeps exactly the fingerprints named by --keep (repeat the option or comma-separate) and
 *                      removes every other key. It refuses unless the connection is a certificate, every kept fingerprint
 *                      is in the file, and every line is readable; it writes nothing before those checks pass, and keeps
 *                      the old file as authorized_keys.retired-<time>.
 *   static-refused     Step 5, after. None of the workstation's keys (every ssh-agent's, and the identity files the ssh config and
 *                      ~/.ssh/id_* name) is in the host's authorized_keys: fingerprints compared over a certificate session.
 *                      A crowded agent stops sshd at MaxAuthTries, so offering keys to sshd cannot conclude; a login attempt with
 *                      the workstation's own way in is made too, and fails the check if it logs in.
 *   expired            Step 5, after. A certificate works, then, once past its expiry, is refused.
 *   logins             Step 4. The host's sshd journal shows a login of the certificate with --serial N and no static key. The
 *                      window is --after-cursor C (the journal position the local deploy read from the host before it deployed,
 *                      so a static login made before it, such as a rotation's proof of the new CI key, is outside, and no clock
 *                      decides the edge), --since <UTC time>, or --minutes M (default 10); one of them.
 *
 * Remote text, all of it: `sh -s` (`sudo -n sh -s` on a login that is not root) with the ssh-ca-trust script on stdin;
 * `sh -c '<fixed script>'` for the key scripts in this file, with the keep list or the new public key on stdin; `echo
 * INFRA_..._OK` for logins; `status`; and the commands that `verify-cert-ssh.ts` documents for its check steps.
 */

import type {StatusHostType} from '@marcusrbrown/infra-shared/server/status-script'
import {chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {
  ensureCaTrust,
  type CaTrustResult,
  type FetchLike,
  type RemoteRun,
} from '@marcusrbrown/infra-shared/server/ssh-ca-reconcile'

import {
  CERT_APPS,
  CERT_HOSTS,
  HOST_ENV_VAR,
  isStoreFedApp,
  loginUserFor,
  VAULT_DEFAULT_HOST,
  type CertApp,
  type CertHostFlags,
} from '../src/lib/cert-hosts'
import {isJournalCursor} from '../src/lib/host-journal-cursor'
import {buildKnownHostsArgs, resolveKnownHostsPath} from '../src/lib/known-hosts'
import {
  NO_MULTIPLEX_ARGS,
  NO_USER_CONFIG_ARGS,
  openSshAccess,
  type SshAccess,
  type SshAccessDeps,
  type SshAccessOutcome,
} from '../src/lib/ssh-identity'
import {openSession, type VaultApi} from '../src/lib/vault/client'
import {loadInputManifest} from '../src/lib/vault/input-manifest'
import {
  HOSTS_PATH,
  readSecret,
  readSecretRecord,
  setSecretField,
  VPN_ADDRESS_FIELD,
  VPN_ADDRESS_PATH,
} from '../src/lib/vault/secrets'
import {
  certIdentity,
  parseArgs,
  planEffectiveSettings,
  planStatus,
  planStatusRestrictions,
  runSteps,
  sshBase,
  validateHost,
  type RunResult,
  type Step,
  type Target,
} from './verify-cert-ssh'

declare const process: {
  argv: string[]
  env: Record<string, string | undefined>
  exitCode?: number
  stdout: {write: (text: string) => void}
}

// ─── Hosts ────────────────────────────────────────────────────────────────────

const HOST_ENV = HOST_ENV_VAR

const VAULT_DEFAULT = VAULT_DEFAULT_HOST
const HOST_SHAPE = /^[a-z\d][a-z\d.-]*$/i

export function parseApp(value: string | undefined): CertApp {
  if (value === undefined || !(CERT_APPS as readonly string[]).includes(value)) {
    throw new Error(`--app must be one of ${CERT_APPS.join(', ')}`)
  }
  return value as CertApp
}

function checkedHost(value: string): string {
  const host = value.trim()
  if (!HOST_SHAPE.test(host)) throw new Error('Invalid host: expected a DNS name or an IPv4 address')
  return host
}

/** The host `--host`, the shell or (for the vault) the public default gives, or `undefined`. */
function hostWithoutStore(
  app: CertApp,
  override: string | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const host = (override ?? env[HOST_ENV[app]] ?? (app === 'vault' ? VAULT_DEFAULT : '')).trim()
  return host === '' ? undefined : checkedHost(host)
}

/** A DNS name or IPv4 address that ssh cannot read as an option. */
export function resolveHost(
  app: CertApp,
  override: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const host = hostWithoutStore(app, override, env)
  if (host === undefined) throw new Error(`No host: pass --host, or set ${HOST_ENV[app]}`)
  return host
}

/** The store record and the fields of it that can hold an app's host, in the order tried. The VPN address is its own record. */
/** What a plan shows as the host when the store would give it. */
const STORE_HOST_PLACEHOLDER = 'host-from-the-store.invalid'

function storeHostSource(app: CertApp): {path: string; fields: string[]} {
  if (app === 'vpn') return {path: VPN_ADDRESS_PATH, fields: [VPN_ADDRESS_FIELD]}
  return {path: HOSTS_PATH, fields: app === 'broker' ? [HOST_ENV[app], 'BROKER_DOMAIN'] : [HOST_ENV[app]]}
}

/**
 * The host to connect to: `--host`, else the app's shell variable, else the store (`config/hosts`, or `vpn/address` for the
 * VPN box), read through the operator session a cutover opens anyway: its token is the session store's, so this adds no
 * Touch ID. With `--plan` nothing is opened and the host is a placeholder naming its source. A store that gives no host
 * stops the run, naming the record and the field and never a value.
 */
async function resolveCutoverHost(
  app: CertApp,
  override: string | undefined,
  env: Record<string, string | undefined>,
  deps: CutoverDeps,
  plan: boolean,
): Promise<string> {
  const given = hostWithoutStore(app, override, env)
  if (given !== undefined) return given
  const source = storeHostSource(app)
  // A name every host check accepts (a DNS-shaped label, no leading dash), so the plan prints; main says where it comes from.
  if (plan) return STORE_HOST_PLACEHOLDER
  const opened = await (deps.openStore ?? (request => defaultOpenStore(request, deps)))({
    command: 'cert-cutover host',
    target: app,
  })
  if (!opened.ok) throw new Error(`No host: pass --host, or set ${HOST_ENV[app]}. ${opened.message}`)
  const read = await readSecret(opened.api, source.path)
  if (!read.ok) {
    throw new Error(
      `No host: pass --host, or set ${HOST_ENV[app]}. The store could not give ${source.path} (${read.reason}).`,
    )
  }
  const field = source.fields.find(name => (read.values[name] ?? '').trim() !== '')
  if (field === undefined) {
    throw new Error(
      `No host: pass --host, or set ${HOST_ENV[app]}. The store holds no ${source.fields.join(' or ')} in ${source.path}.`,
    )
  }
  return checkedHost(read.values[field] ?? '')
}

export function secretNameFor(app: string): string {
  return `${app.toUpperCase()}_SSH_KEY`
}

/**
 * Where a store-fed rotation puts the key: the app's deploy record (`<app>/deploy`), for an app whose manifest declares `<APP>_SSH_KEY` in it. The vault
 * has none (its key comes from the offline kit, and its inputs never come from the store), so it is refused here. Any store-fed
 * app has one, KeeWeb included, though `rotate-deploy-key` takes a `CertApp` only: KeeWeb's key is rotated by hand.
 */
export function storeKeyTarget(app: string): {name: string; record: string} | undefined {
  const name = secretNameFor(app)
  const input = loadInputManifest().inputs[name]
  if (input === undefined || input.record !== `${app}/deploy`) return undefined
  return {name, record: input.record}
}

// ─── Remote scripts ───────────────────────────────────────────────────────────

const AUTHORIZED_KEYS = '$HOME/.ssh/authorized_keys'
const SAFE_KEYS_PATH = /^[\w$./-]+$/
const FINGERPRINT = /^SHA256:[A-Za-z\d+/]{43}$/

function keysPath(path: string): string {
  if (!SAFE_KEYS_PATH.test(path) || path.includes('..')) throw new Error(`Unsafe authorized_keys path: ${path}`)
  return path
}

/** Prints `INFRA_KEY <fingerprint line>` per key and `INFRA_KEY_UNREADABLE` per line ssh-keygen cannot read. */
export function renderKeysListScript(path: string = AUTHORIZED_KEYS): string {
  return String.raw`set -eu
f="${keysPath(path)}"
if [ ! -f "$f" ]; then echo INFRA_KEYS_NONE; echo INFRA_KEYS_DONE; exit 0; fi
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  if fp=$(printf '%s\n' "$line" | ssh-keygen -lf - 2>/dev/null); then echo "INFRA_KEY $fp"; else echo INFRA_KEY_UNREADABLE; fi
done < "$f"
echo INFRA_KEYS_DONE`
}

/**
 * The lock both scripts that change authorized_keys take, in the same directory as the file, so the login user can make
 * it and no sudo is needed (the VPN box's `ubuntu` included). `flock -n`: a second run says so and stops.
 */
export const AUTHORIZED_KEYS_LOCK = '.infra-authorized-keys.lock'

/**
 * The marker a rotation writes on the host, under the lock, before it appends the new key: one line, the new key's
 * fingerprint and the host's clock in seconds when it was written. While it exists `keys retire` refuses, so a retire can
 * never remove a key whose secret is not yet set, whatever happens to the workstation or its connection in between.
 *
 * Nothing expires the marker, and no operator command deletes it. A rotation is bound by a deadline instead:
 * - a rotation may reach `gh secret set` only while its marker is at most `ROTATION_BUDGET_SECONDS` old: checked on the host
 *   under the lock, and on the workstation's clock before the check, after it and just before `gh` starts. `gh secret set` is
 *   killed after `GH_TIMEOUT_MS` or at the deadline, whichever is first, so it never runs past the budget;
 * - a new rotation may supersede a pending marker only once it is more than `ROTATION_SUPERSEDE_AFTER_SECONDS` old, which is
 *   longer than the budget plus the `gh` timeout, so the rotation that wrote it can no longer publish.
 * The superseding rotation sets the secret itself, so when it finishes GitHub provably holds its key.
 */
export const ROTATION_MARKER = '.infra-rotation-pending'
export const ROTATION_BUDGET_SECONDS = 600
export const ROTATION_SUPERSEDE_AFTER_SECONDS = 900
export const GH_TIMEOUT_MS = 120_000
/** Less than this left in a rotation's window and `gh secret set` is not started. */
export const GH_MIN_WINDOW_MS = 10_000

const FP_SHAPE = '^SHA256:[A-Za-z0-9+/]{43}$'

const TAKE_LOCK = `command -v flock >/dev/null 2>&1 || { echo INFRA_KEYS_NO_FLOCK; exit 1; }
exec 9>"$d/${AUTHORIZED_KEYS_LOCK}"
flock -n 9 || { echo INFRA_KEYS_LOCK_BUSY; exit 75; }`

/**
 * Keeps the keys whose fingerprints arrive on stdin, one per line, and drops the rest. It takes the host's
 * authorized_keys lock, works on a snapshot of the file, and writes nothing until every check has passed: a keep list
 * with no fingerprint, a missing file, a line ssh-keygen cannot read, a kept fingerprint that is not in the file, and a
 * file that changed between the snapshot and the move (compared by hash) all stop the run with the file as it was. The
 * old file is kept beside it.
 */
export function renderRetireScript(path: string = AUTHORIZED_KEYS): string {
  return `set -eu
umask 077
f="${keysPath(path)}"
d=$(dirname "$f")
work=$(mktemp -d "\${TMPDIR:-/tmp}/infra-retire.XXXXXX")
trap 'rm -rf "$work"' EXIT
: > "$work/keep"
while IFS= read -r k || [ -n "$k" ]; do
  [ -n "$k" ] || continue
  printf '%s' "$k" | grep -Eq '^SHA256:[A-Za-z0-9+/]{43}$' || { echo INFRA_RETIRE_BAD_KEEP; exit 1; }
  printf '%s\\n' "$k" >> "$work/keep"
done
[ -s "$work/keep" ] || { echo INFRA_RETIRE_NO_KEEP; exit 1; }
[ -f "$f" ] || { echo INFRA_RETIRE_NO_FILE; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then hashof() { sha256sum < "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then hashof() { shasum -a 256 < "$1" | awk '{print $1}'; }
else echo INFRA_KEYS_NO_HASH; exit 1; fi
${TAKE_LOCK}
m="$d/${ROTATION_MARKER}"
if [ -e "$m" ]; then echo "INFRA_RETIRE_ROTATION_PENDING $(head -n 1 "$m" 2>/dev/null || true)"; exit 1; fi
cp "$f" "$work/snap"
before=$(hashof "$work/snap")
[ -n "$before" ] || { echo INFRA_KEYS_NO_HASH; exit 1; }
: > "$work/out"
: > "$work/found"
: > "$work/dropped"
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    ''|'#'*) printf '%s\\n' "$line" >> "$work/out"; continue ;;
  esac
  fp=$(printf '%s\\n' "$line" | ssh-keygen -lf - 2>/dev/null | awk '{print $2}') || fp=''
  [ -n "$fp" ] || { echo INFRA_RETIRE_UNREADABLE; exit 1; }
  if grep -qxF -- "$fp" "$work/keep"; then
    printf '%s\\n' "$line" >> "$work/out"
    printf '%s\\n' "$fp" >> "$work/found"
  else
    printf '%s\\n' "$fp" >> "$work/dropped"
  fi
done < "$work/snap"
while IFS= read -r k; do
  grep -qxF -- "$k" "$work/found" || { echo "INFRA_RETIRE_KEEP_MISSING $k"; exit 1; }
done < "$work/keep"
after=$(hashof "$f")
[ "$before" = "$after" ] || { echo INFRA_RETIRE_CHANGED; exit 1; }
stamp=$(date -u +%Y%m%dT%H%M%SZ)
cp -p "$f" "$f.retired-$stamp"
cp "$work/out" "$d/.authorized_keys.new"
chmod 600 "$d/.authorized_keys.new"
mv -f "$d/.authorized_keys.new" "$f"
while IFS= read -r fp; do echo "INFRA_RETIRE_DROP $fp"; done < "$work/dropped"
echo "INFRA_RETIRE_BACKUP $f.retired-$stamp"
echo INFRA_RETIRE_DONE`
}

/** Reads "<fingerprint> <start>" from stdin into $fp and $start, or stops with INFRA_ROTATION_BAD_INPUT. */
const READ_OWNER = `IFS=' ' read -r fp start || true
printf '%s' "$fp" | grep -Eq '${FP_SHAPE}' || { echo INFRA_ROTATION_BAD_INPUT; exit 1; }
case "$start" in ''|*[!0-9]*) echo INFRA_ROTATION_BAD_INPUT; exit 1 ;; esac`

/** The host's clock in $now, or a stop. */
const READ_CLOCK = `now=$(date +%s)
case "$now" in ''|*[!0-9]*) echo INFRA_ROTATION_NO_CLOCK; exit 1 ;; esac`

/**
 * One locked step that starts a rotation: it checks the existing marker, writes its own (fingerprint and host time), then
 * appends the public key on stdin unless it is already there. The file's other lines are not changed. Marker first: if the
 * host stops between the two, the marker stays and retire stays refused; a key with no marker could not happen.
 *
 * With another key's marker present it refuses, or, with `supersede`, replaces it, but only when that marker is older than
 * `ROTATION_SUPERSEDE_AFTER_SECONDS` (a marker with no readable start time counts as old: nothing live writes one, and a
 * clock that went backwards makes a marker look young, never old). Both keys stay authorized either way.
 */
export function renderRotationBeginScript(path: string = AUTHORIZED_KEYS, options: {supersede?: boolean} = {}): string {
  const other =
    options.supersede === true
      ? `case "$mstart" in ''|*[!0-9]*) age=${ROTATION_SUPERSEDE_AFTER_SECONDS + 1} ;; *) age=$((now - mstart)) ;; esac
    if [ "$age" -le ${ROTATION_SUPERSEDE_AFTER_SECONDS} ]; then echo "INFRA_ROTATION_TOO_FRESH $mfp $age"; exit 1; fi
    superseded="$mfp"`
      : 'echo "INFRA_ROTATION_PENDING_OTHER $mfp"; exit 1'
  return String.raw`set -eu
umask 077
f="${keysPath(path)}"
d=$(dirname "$f")
m="$d/${ROTATION_MARKER}"
IFS= read -r key || true
printf '%s' "$key" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/]{40,}={0,2}( [ -~]{1,128})?$' || { echo INFRA_DEPLOYKEY_BAD_KEY; exit 1; }
fp=$(printf '%s\n' "$key" | ssh-keygen -lf - 2>/dev/null | awk '{print $2}') || fp=''
printf '%s' "$fp" | grep -Eq '${FP_SHAPE}' || { echo INFRA_DEPLOYKEY_BAD_KEY; exit 1; }
mkdir -p "$d"
chmod 700 "$d"
${TAKE_LOCK}
${READ_CLOCK}
start="$now"
superseded=''
if [ -e "$m" ]; then
  mfp=''
  mstart=''
  read -r mfp mstart < "$m" || true
  if [ "$mfp" = "$fp" ]; then
    case "$mstart" in ''|*[!0-9]*) ;; *) start="$mstart" ;; esac
  else
    ${other}
  fi
fi
printf '%s %s\n' "$fp" "$start" > "$m.new"
chmod 600 "$m.new"
mv -f "$m.new" "$m"
touch "$f"
chmod 600 "$f"
echo "INFRA_ROTATION_PENDING $fp $start"
[ -z "$superseded" ] || echo "INFRA_ROTATION_SUPERSEDED $superseded"
if grep -qxF -- "$key" "$f"; then echo INFRA_DEPLOYKEY_PRESENT; exit 0; fi
if [ -s "$f" ] && [ "$(tail -c 1 "$f" | wc -l)" -eq 0 ]; then printf '\n' >> "$f"; fi
printf '%s\n' "$key" >> "$f"
echo INFRA_DEPLOYKEY_ADDED`
}

/**
 * The last check before `gh secret set`, on the host under the lock: the marker is still this rotation's (fingerprint and
 * start time on stdin) and is at most `ROTATION_BUDGET_SECONDS` old.
 */
export function renderRotationCheckScript(path: string = AUTHORIZED_KEYS): string {
  return `set -eu
f="${keysPath(path)}"
d=$(dirname "$f")
m="$d/${ROTATION_MARKER}"
${READ_OWNER}
mkdir -p "$d"
${TAKE_LOCK}
${READ_CLOCK}
[ -e "$m" ] || { echo INFRA_ROTATION_LOST; exit 1; }
mfp=''
mstart=''
read -r mfp mstart < "$m" || true
{ [ "$mfp" = "$fp" ] && [ "$mstart" = "$start" ]; } || { echo "INFRA_ROTATION_LOST $mfp $mstart"; exit 1; }
age=$((now - start))
if [ "$age" -lt 0 ] || [ "$age" -gt ${ROTATION_BUDGET_SECONDS} ]; then echo "INFRA_ROTATION_EXPIRED $age"; exit 1; fi
echo "INFRA_ROTATION_OWNED $age"`
}

/**
 * Ends a rotation that finished: under the lock, removes the marker only if it still holds this rotation's fingerprint and
 * start time. A marker that is gone or belongs to another rotation is a failure: this rotation was superseded or cleared.
 */
export function renderRotationCompleteScript(path: string = AUTHORIZED_KEYS): string {
  return `set -eu
f="${keysPath(path)}"
d=$(dirname "$f")
m="$d/${ROTATION_MARKER}"
${READ_OWNER}
mkdir -p "$d"
${TAKE_LOCK}
[ -e "$m" ] || { echo INFRA_ROTATION_LOST; exit 1; }
mfp=''
mstart=''
read -r mfp mstart < "$m" || true
{ [ "$mfp" = "$fp" ] && [ "$mstart" = "$start" ]; } || { echo "INFRA_ROTATION_LOST $mfp $mstart"; exit 1; }
rm -f "$m"
echo INFRA_ROTATION_COMPLETE`
}

/** One remote command that runs `script`, so the script's own stdin is free for its input. */
export function remoteScript(script: string): string {
  return `sh -c '${script.replaceAll("'", String.raw`'\''`)}'`
}

// ─── Reading remote answers ───────────────────────────────────────────────────

function linesOf(stdout: string): string[] {
  return stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
}

export interface KeyListing {
  keys: string[]
  unreadable: number
}

/** Exit 0 and `INFRA_KEYS_DONE` as the last line, or `undefined`: a partial listing is never a listing. */
export function parseKeysList(result: {exitCode: number; stdout: string}): KeyListing | undefined {
  const lines = linesOf(result.stdout)
  if (result.exitCode !== 0 || lines.at(-1) !== 'INFRA_KEYS_DONE') return undefined
  return {
    keys: lines.filter(line => line.startsWith('INFRA_KEY ')).map(line => line.slice('INFRA_KEY '.length)),
    unreadable: lines.filter(line => line === 'INFRA_KEY_UNREADABLE').length,
  }
}

const LOCK_BUSY_MESSAGE =
  'another change to authorized_keys holds the host lock (a retire or a key rotation is running). Nothing was changed; run it again once that has finished.'

export type RetireOutcome = {ok: true; dropped: string[]; backup: string} | {ok: false; reason: string}

const RETIRE_REFUSALS: Record<string, string> = {
  INFRA_RETIRE_CHANGED: 'authorized_keys changed while this ran (something else wrote it)',
  INFRA_KEYS_NO_FLOCK: 'the host has no flock, so the file cannot be locked',
  INFRA_KEYS_NO_HASH: 'the host has no sha256sum or shasum, so a change to the file cannot be detected',
  INFRA_RETIRE_BAD_KEEP: 'a --keep value is not a SHA256 fingerprint',
  INFRA_RETIRE_NO_KEEP: 'the keep set is empty',
  INFRA_RETIRE_NO_FILE: 'the login user has no authorized_keys file',
  INFRA_RETIRE_UNREADABLE: 'a line in authorized_keys could not be read, so it was not guessed at',
}

export function interpretRetire(result: {exitCode: number; stdout: string}): RetireOutcome {
  const lines = linesOf(result.stdout)
  if (result.exitCode === 0 && lines.at(-1) === 'INFRA_RETIRE_DONE') {
    const backup = lines.find(line => line.startsWith('INFRA_RETIRE_BACKUP '))?.slice('INFRA_RETIRE_BACKUP '.length)
    if (backup === undefined) return {ok: false, reason: 'the host reported no backup file, so the result is unknown'}
    return {
      ok: true,
      dropped: lines
        .filter(line => line.startsWith('INFRA_RETIRE_DROP '))
        .map(line => line.slice('INFRA_RETIRE_DROP '.length)),
      backup,
    }
  }
  if (result.exitCode === 75 && lines.includes('INFRA_KEYS_LOCK_BUSY')) {
    return {ok: false, reason: LOCK_BUSY_MESSAGE}
  }
  if (result.exitCode === 1) {
    const pending = lines.find(line => line.startsWith('INFRA_RETIRE_ROTATION_PENDING '))
    if (pending !== undefined) {
      const [fingerprint = ''] = pending.slice('INFRA_RETIRE_ROTATION_PENDING '.length).trim().split(/\s+/)
      return {
        ok: false,
        reason: `a deploy-key rotation is pending on the host (new key ${fingerprint === '' ? 'with no readable fingerprint' : fingerprint}), so retiring now could remove a key the CI secret is about to use. If it is still running, wait for it. If it was interrupted, run \`rotate-deploy-key --supersede-pending\` once its marker is more than ${ROTATION_SUPERSEDE_AFTER_SECONDS / 60} minutes old, then \`keys retire\` with the key that run prints. Nothing was changed.`,
      }
    }
    const missing = lines.find(line => line.startsWith('INFRA_RETIRE_KEEP_MISSING '))
    if (missing !== undefined) {
      return {
        ok: false,
        reason: `a key to keep is not in authorized_keys (${missing.slice('INFRA_RETIRE_KEEP_MISSING '.length)}). Nothing was changed.`,
      }
    }
    for (const [sentinel, reason] of Object.entries(RETIRE_REFUSALS)) {
      if (lines.includes(sentinel)) return {ok: false, reason: `${reason}. Nothing was changed.`}
    }
  }
  return {ok: false, reason: `the host gave no recognised answer (exit ${result.exitCode}), so the result is unknown`}
}

// ─── Connections ──────────────────────────────────────────────────────────────

export type Exec = (
  argv: string[],
  request: {stdin?: string | undefined; env: Record<string, string>; timeoutMs?: number | undefined},
) => Promise<RunResult>

export interface CutoverDeps {
  env?: Record<string, string | undefined>
  /** Runs a process. Default: `Bun.spawn`. */
  exec?: Exec
  /** Opens the SSH identity. Default: `openSshAccess` with the repo flags, a certificate when forced, or static when forced. */
  open?: (request: OpenRequest) => Promise<SshAccessOutcome>
  /** The per-host certificate flags the default opener reads. Default: the shipped `CERT_HOSTS`. */
  flags?: CertHostFlags
  /** Passed to `openSshAccess` by the default opener, so a test can fake the session store, the store and the key maker. */
  access?: SshAccessDeps
  fetch?: FetchLike
  /** The pinned host-key arguments. Default: the repo's known_hosts. */
  pinArgs?: () => string[]
  knownHostsFile?: () => string
  sleep?: (ms: number) => Promise<void>
  /** Where the temp directory for a new deploy key goes. Default `/tmp`. */
  tempRoot?: string
  /** The local clock in milliseconds. Default `Date.now`. */
  now?: () => number
  /** The SHA256 fingerprint of a public key file. Default: `ssh-keygen -lf`. */
  fingerprint?: (publicKeyFile: string) => Promise<string>
  print?: (line: string) => void
  /**
   * Opens the operator session the store write of a store-fed `rotate-deploy-key` uses. Default: `openSession` with the
   * access client's environment and session store, so the Touch ID the certificate sessions use is the same one.
   */
  openStore?: (request: {command: string; target: string}) => Promise<StoreOpened>
}

export type StoreOpened = {ok: true; api: VaultApi} | {ok: false; message: string}

async function defaultOpenStore(request: {command: string; target: string}, deps: CutoverDeps): Promise<StoreOpened> {
  const client = deps.access?.client
  const opened = await openSession(
    {tier: 'operator', command: request.command, target: request.target},
    {...client, env: client?.env ?? deps.env ?? process.env},
  )
  if (!opened.ok) return {ok: false, message: opened.message}
  if (opened.session.kind !== 'store') {
    return {ok: false, message: 'This is an operator command and does not run in GitHub Actions.'}
  }
  return {ok: true, api: opened.session.api}
}

export const defaultExec: Exec = async (argv, request) => {
  const child = Bun.spawn(argv, {
    stdin: request.stdin === undefined ? new Blob(['']) : new Blob([request.stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: request.env,
  })
  // A command with a deadline is killed when it passes, and reports exit 124 (as `timeout(1)` does): the caller treats a
  // timeout as an unknown result, never a success.
  let timedOut = false
  const timer =
    request.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true
          child.kill()
        }, request.timeoutMs)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (timer !== undefined) clearTimeout(timer)
  return {exitCode: timedOut ? 124 : exitCode, stdout, stderr}
}

export interface OpenRequest {
  app: CertApp
  tier: 'status' | 'operator'
  command: string
  /** A certificate whatever the host's flag says. */
  forceCertificate: boolean
  /** The pinned static path whatever the host's flag says: the operator's agent or ssh config, never a certificate. */
  forceStatic: boolean
}

async function defaultOpen(
  request: OpenRequest,
  base: CertHostFlags,
  env: Record<string, string | undefined> | undefined,
  access: SshAccessDeps | undefined,
): Promise<SshAccessOutcome> {
  const flags = request.forceStatic
    ? {...base, [request.app]: false}
    : request.forceCertificate
      ? {...base, [request.app]: true}
      : base
  return openSshAccess(
    {app: request.app, tier: request.tier, command: request.command, target: request.app},
    {...access, flags, ...(env === undefined ? {} : {env})},
  )
}

/** The opener a run uses: the injected one, or the real one with the run's flags and environment. */
function openerFor(deps: CutoverDeps): (request: OpenRequest) => Promise<SshAccessOutcome> {
  return deps.open ?? (request => defaultOpen(request, deps.flags ?? CERT_HOSTS, deps.env, deps.access))
}

interface Session {
  access: SshAccess
  host: string
  /** The name ssh checks the host's keys under, when the host was given by address on the static path. */
  hostKeyAlias?: string
  /** The ssh argv for one remote command on this host. */
  argv: (remote: string) => string[]
  run: (remote: string, stdin?: string) => Promise<RunResult>
}

function sshArgvFor(
  access: SshAccess,
  host: string,
  pins: string[],
  remote: string,
  staticRun?: {hostKeyAlias: string | undefined},
): string[] {
  const hostKeyAlias = staticRun?.hostKeyAlias
  return [
    'ssh',
    // A forced static run reads none of the user's ssh config: a `CertificateFile` or `IdentityFile` in it is never
    // offered, and what is left is the agent's keys and ssh's default identity files.
    ...(staticRun === undefined ? [] : [...NO_USER_CONFIG_ARGS, '-o', 'GlobalKnownHostsFile=/dev/null']),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    ...pins,
    // The pinned name for a host reached by address: the repo's known_hosts holds the name's keys.
    ...(hostKeyAlias === undefined ? [] : ['-o', `HostKeyAlias=${hostKeyAlias}`]),
    ...access.args,
    // A certificate connection already carries these; a static one gets them here, so no step rides a master.
    ...(access.mode === 'certificate' ? [] : NO_MULTIPLEX_ARGS),
    `${access.user}@${host}`,
    remote,
  ]
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

/**
 * The name whose host keys the repo's known_hosts pins, for a host given by address: the app's configured host when that
 * is a name. `undefined` when `host` is not an address, or the app has no name to pin by (the VPN box is pinned by its
 * address, and a missing name leaves ssh's strict check to refuse the unknown key).
 */
export function hostKeyAliasFor(
  app: CertApp,
  host: string,
  env: Record<string, string | undefined>,
): string | undefined {
  if (!IPV4.test(host)) return undefined
  let configured: string
  try {
    configured = resolveHost(app, undefined, env)
  } catch {
    return undefined
  }
  return IPV4.test(configured) ? undefined : configured
}

interface SessionOptions {
  command: string
  forceCertificate: boolean
  /** The pinned static path, never a certificate (install-trust --static only). */
  forceStatic?: boolean
}

async function withSession<T>(
  app: CertApp,
  host: string,
  options: SessionOptions,
  deps: CutoverDeps,
  body: (session: Session) => Promise<T>,
): Promise<T> {
  const forceStatic = options.forceStatic === true
  if (forceStatic && options.forceCertificate) throw new Error('A session cannot be both static and a certificate.')
  const request: OpenRequest = {
    app,
    tier: 'operator',
    command: options.command,
    forceCertificate: options.forceCertificate,
    forceStatic,
  }
  const opened = await openerFor(deps)(request)
  if (!opened.ok) throw new Error(opened.message)
  const {access} = opened
  if (options.forceCertificate && access.mode !== 'certificate') {
    access.cleanup()
    throw new Error('No certificate was signed (is GITHUB_ACTIONS set?). Nothing was run.')
  }
  if (forceStatic && access.mode !== 'static') {
    // A static run never presents a certificate: if the opener handed one over, nothing is sent.
    access.cleanup()
    throw new Error('A static run was handed a certificate. Nothing was run.')
  }
  try {
    const pins = (deps.pinArgs ?? (() => buildKnownHostsArgs()))()
    const exec = deps.exec ?? defaultExec
    const alias = forceStatic ? hostKeyAliasFor(app, host, deps.env ?? process.env) : undefined
    const staticRun = forceStatic ? {hostKeyAlias: alias} : undefined
    return await body({
      access,
      host,
      ...(alias === undefined ? {} : {hostKeyAlias: alias}),
      argv: remote => sshArgvFor(access, host, pins, remote, staticRun),
      run: (remote, stdin) => exec(sshArgvFor(access, host, pins, remote, staticRun), {stdin, env: access.env}),
    })
  } finally {
    access.cleanup()
  }
}

const needsSudo = (app: CertApp): boolean => loginUserFor(app) !== 'root'

// ─── install-trust ────────────────────────────────────────────────────────────

/**
 * `static: true` is for a host that does not trust the store's current CA (a replacement droplet in a restore, or any host
 * after a CA rotation): a certificate from the store would be refused there, so the run uses the pinned static path, the
 * operator's ssh-agent or ssh config where the kit key is loaded, whatever the host's flag says.
 */
export async function installTrust(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
  options: {static?: boolean} = {},
): Promise<boolean> {
  const forceStatic = options.static === true
  return withSession(
    app,
    host,
    {command: 'cert-cutover install-trust', forceCertificate: false, forceStatic},
    deps,
    async session => {
      if (forceStatic) {
        print(
          `This run used the static path, not a certificate, as ${session.access.user}@${host}. Offered: this workstation's ssh-agent's keys (SSH_AUTH_SOCK, where the kit key is loaded) and ssh's default identity files (~/.ssh/id_*), with -F /dev/null so no user ssh config is read. Host keys: the repo's pinned known_hosts, StrictHostKeyChecking=yes${session.hostKeyAlias === undefined ? '' : `, checked under the name ${session.hostKeyAlias}`}.`,
        )
      }
      const run: RemoteRun = async (command, stdin) => {
        const result = await session.run(command, stdin)
        return {exitCode: result.exitCode, stdout: result.stdout}
      }
      const options = {
        hostType: app as StatusHostType,
        loginUser: loginUserFor(app),
        sudo: needsSudo(app),
        mode: 'install' as const,
        run,
        fetch: deps.fetch ?? ((url, init) => globalThis.fetch(url, init)),
        log: print,
      }
      const first: CaTrustResult = await ensureCaTrust(options)
      if (first.status === 'skipped') {
        print(
          forceStatic
            ? 'Nothing was installed: the store gave no CA key. The store must be unsealed and reachable as https://vault.fro.bot (in a restore: the ssh forward and the hosts entry from the Restore runbook must be up). Check `infra vault status`.'
            : 'Nothing was installed: the store gave no CA key. Check `infra vault status`.',
        )
        return false
      }
      const second = await ensureCaTrust(options)
      if (second.status !== 'unchanged') {
        print(`The second run reported ${second.status}, not UNCHANGED: the host is not stable. Do not continue.`)
        return false
      }
      print(
        `PASS the host trusts the CA${forceStatic ? ' (installed over the static path)' : ''}, and a second run changes nothing.`,
      )
      return true
    },
  )
}

// ─── the other places the host reads authorized keys from ─────────────────────

const LOGIN_NAME = /^[a-z_][a-z\d_-]{0,31}$/

/**
 * Read-only. Asks sshd for the effective `authorizedkeysfile` and `authorizedkeyscommand` of the login user
 * (`sshd -T -C user=...`, so Match blocks apply for that user and a loopback client).
 *
 * `authorizedkeysfile` must be, after collapsing blanks, exactly one of two values; anything else is named and refused:
 * - `.ssh/authorized_keys .ssh/authorized_keys2`, sshd's default, where `.ssh/authorized_keys2` must be missing or empty;
 * - `.ssh/authorized_keys` alone: sshd then reads strictly less than its default, so this can only remove a source (a
 *   common hardening), never add one, and what `keys list` shows is all sshd reads.
 * It is an allowlist, not a parse: `sshd -T` prints a path with a space in it without its quotes, so splitting the line on
 * blanks would check two paths that do not exist and find nothing. `none`, `%h` and `%u` spellings, a third file and a
 * different order are refused too. `authorizedkeyscommand` must be `none`.
 */
export function renderAuthorizedKeysSourcesScript(login: string, sudo = false): string {
  if (!LOGIN_NAME.test(login)) throw new Error(`Unsafe login name: ${JSON.stringify(login)}`)
  return String.raw`user=${login}
home=$(getent passwd "$user" | cut -d: -f6)
case "$home" in ''|*'|'*|*'&'*|*'\'*) echo INFRA_AKSRC_NO_HOME; exit 1 ;; esac
sshd=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)
cfg=$(${sudo ? 'sudo -n ' : ''}"$sshd" -T -C "user=$user,host=localhost,addr=127.0.0.1" 2>/dev/null) || { echo INFRA_AKSRC_NO_SSHD; exit 1; }
files=$(printf '%s\n' "$cfg" | sed -n 's/^authorizedkeysfile //p')
cmd=$(printf '%s\n' "$cfg" | sed -n 's/^authorizedkeyscommand //p')
if [ -z "$files" ] || [ -z "$cmd" ]; then echo INFRA_AKSRC_NO_CONFIG; exit 1; fi
if [ "$cmd" != none ]; then echo "INFRA_AKCMD $cmd"; fi
norm=$(printf '%s\n' "$files" | tr '\t' ' ' | tr -s ' ' | sed -e 's/^ //' -e 's/ $//')
case "$norm" in
  '.ssh/authorized_keys .ssh/authorized_keys2') if [ -s "$home/.ssh/authorized_keys2" ]; then echo "INFRA_AKF_EXTRA $home/.ssh/authorized_keys2"; fi ;;
  '.ssh/authorized_keys') ;;
  *) echo "INFRA_AKF_UNEXPECTED $norm" ;;
esac
echo INFRA_AKSRC_DONE`
}

export interface AuthorizedKeysSources {
  /** Non-empty files other than the user's own `authorized_keys`. */
  extra: string[]
  /** `AuthorizedKeysCommand` values other than `none`. */
  commands: string[]
  /** The `authorizedkeysfile` line when it is not one of the two accepted values (blanks collapsed). */
  unexpected: string[]
}

/** Exit 0 and `INFRA_AKSRC_DONE` as the last line, or `undefined`: a partial answer is never a clean one. */
export function parseAuthorizedKeysSources(
  result: {exitCode: number; stdout: string},
  options: {partOfLonger?: boolean} = {},
): AuthorizedKeysSources | undefined {
  const lines = linesOf(result.stdout)
  // Alone: exit 0 and the sentinel last. At the head of a longer script: the sentinel is printed only once the sources part
  // finished, and the exit code and the rest are the body's.
  if (options.partOfLonger === true) {
    if (!lines.includes('INFRA_AKSRC_DONE')) return undefined
  } else if (result.exitCode !== 0 || lines.at(-1) !== 'INFRA_AKSRC_DONE') {
    return undefined
  }
  const after = (prefix: string): string[] =>
    lines.filter(line => line.startsWith(`${prefix} `)).map(line => line.slice(prefix.length + 1))
  return {extra: after('INFRA_AKF_EXTRA'), commands: after('INFRA_AKCMD'), unexpected: after('INFRA_AKF_UNEXPECTED')}
}

/**
 * The sources part first, in a function so it runs in a subshell, then the body only if nothing is refused. One script is
 * one connection: the host allows six new SSH connections per 30 seconds (`ufw limit 22/tcp`), and the step-5 commands
 * would otherwise each open two. The sources part is the only privileged part (`sudo -n` on the VPN box): the body runs as
 * the login user, whose `authorized_keys` it reads.
 */
function withAuthorizedKeysSources(login: string, sudo: boolean, body: string): string {
  return `infra_sources() {
${renderAuthorizedKeysSourcesScript(login, sudo)}
}
src=$(infra_sources) || { printf '%s\n' "$src"; exit 1; }
printf '%s\n' "$src"
case "$src" in *INFRA_AKF_EXTRA\\ *|*INFRA_AKCMD\\ *|*INFRA_AKF_UNEXPECTED\\ *) exit 3 ;; esac
${body}`
}

export function renderKeysListWithSourcesScript(login: string, sudo: boolean): string {
  return withAuthorizedKeysSources(login, sudo, renderKeysListScript())
}

export function renderRetireWithSourcesScript(login: string, sudo: boolean): string {
  return withAuthorizedKeysSources(login, sudo, renderRetireScript())
}

/**
 * Runs `script` (a `*WithSourcesScript`) over the session and reads its sources part. A refusal is the text to print when
 * the host reads authorized keys from anywhere but the login user's `authorized_keys`, or when that could not be
 * established; otherwise the whole answer is the body's, for the caller to read. A fingerprint list of that one file would
 * say nothing about a key the host accepts from another.
 */
async function runWithSources(
  session: Session,
  script: string,
  stdin?: string,
): Promise<{refusal: string} | {result: RunResult}> {
  const result = await session.run(remoteScript(script), stdin)
  const parsed = parseAuthorizedKeysSources(result, {partOfLonger: true})
  if (parsed === undefined) {
    return {
      refusal:
        "the host's authorized-keys sources (sshd -T) could not be read, so a key accepted from somewhere other than authorized_keys might exist. Nothing was concluded.",
    }
  }
  const parts = [
    ...parsed.extra.map(path => `a non-empty ${path} (sshd reads it too)`),
    ...parsed.commands.map(value => `an AuthorizedKeysCommand (${value})`),
    ...parsed.unexpected.map(line => `an AuthorizedKeysFile value that is not sshd's default (${line})`),
  ]
  return parts.length === 0
    ? {result}
    : {
        refusal: `the host accepts keys from more than authorized_keys: ${parts.join('; ')}. Empty or remove them (or the command) first. Nothing was changed.`,
      }
}

// ─── keys ─────────────────────────────────────────────────────────────────────

export async function listKeys(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  return withSession(app, host, {command: 'cert-cutover keys list', forceCertificate: false}, deps, async session => {
    const ran = await runWithSources(session, renderKeysListWithSourcesScript(session.access.user, needsSudo(app)))
    if ('refusal' in ran) {
      print(`FAIL ${ran.refusal}`)
      return false
    }
    const listing = parseKeysList(ran.result)
    if (listing === undefined) {
      print('FAIL the host gave no complete listing. Nothing was concluded.')
      return false
    }
    print(`${listing.keys.length} key(s) in ${session.access.user}'s authorized_keys on ${app}:`)
    for (const key of listing.keys) print(`  ${key}`)
    if (listing.unreadable > 0)
      print(`  ${listing.unreadable} line(s) could not be read: \`keys retire\` will refuse until fixed.`)
    return true
  })
}

export function parseKeep(values: string | undefined): string[] {
  const keep = (values ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
  if (keep.length === 0) throw new Error('--keep needs at least one SHA256 fingerprint')
  for (const fingerprint of keep) {
    if (!FINGERPRINT.test(fingerprint)) throw new Error('--keep takes SHA256:... fingerprints (see `keys list`)')
  }
  return [...new Set(keep)]
}

export async function retireKeys(
  app: CertApp,
  host: string,
  keep: string[],
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  // The full set, before the host is touched: what is not named here is removed.
  print(`Keep set (${keep.length}): ${keep.join(', ')}`)
  // A certificate session only: removing a static key over a connection that uses it would lock the operator out.
  return withSession(app, host, {command: 'cert-cutover keys retire', forceCertificate: true}, deps, async session => {
    const ran = await runWithSources(
      session,
      renderRetireWithSourcesScript(session.access.user, needsSudo(app)),
      `${keep.join('\n')}\n`,
    )
    if ('refusal' in ran) {
      print(`FAIL ${ran.refusal}`)
      return false
    }
    const result = interpretRetire(ran.result)
    if (!result.ok) {
      print(`FAIL ${result.reason}`)
      return false
    }
    for (const fingerprint of result.dropped) print(`removed ${fingerprint}`)
    print(`kept ${keep.length} key(s); the old file is ${result.backup}`)
    print('PASS')
    return true
  })
}

// ─── rotate-deploy-key ────────────────────────────────────────────────────────

export interface RotateOptions {
  repo: string
  /** Replace a pending marker that is old enough that its rotation can no longer publish, and run a normal rotation. */
  supersede?: boolean
  /**
   * Store-fed apps only (`STORE_FED_APPS`): also set the GitHub Environment secret, after the store write. The rollback
   * window, while the GitHub copy exists. Refused for any other app.
   */
  githubCopy?: boolean
}

export async function rotateDeployKey(
  app: CertApp,
  host: string,
  options: RotateOptions,
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  const exec = deps.exec ?? defaultExec

  // A store-fed app (`STORE_FED_APPS`) always writes the store, and sets the GitHub secret only with `--github-copy`; any
  // other app sets the GitHub secret as always and refuses the flag. Both are settled before the key is made or the host
  // touched: the app must declare the field, the operator session must
  // open (the one Touch ID the cutover's certificate sessions share), and the record must be readable. A rotation that
  // could not finish its store write is not started.
  let store: {api: VaultApi; name: string; record: string; version: number} | undefined
  const storeFed = isStoreFedApp(app)
  if (!storeFed && options.githubCopy === true) {
    print(
      `FAIL --github-copy is refused for ${app}: its deploy does not read ${secretNameFor(app)} from the store, so its rotation already sets the GitHub secret. Nothing was changed.`,
    )
    return false
  }
  const runGh = !storeFed || options.githubCopy === true
  if (storeFed) {
    const target = storeKeyTarget(app)
    if (target === undefined) {
      print(
        `FAIL ${app} is store-fed but no deploy record declares ${secretNameFor(app)} in apps/vault/config/inputs.json. Nothing was changed.`,
      )
      return false
    }
    const opened = await (deps.openStore ?? (request => defaultOpenStore(request, deps)))({
      command: 'cert-cutover rotate-deploy-key',
      target: app,
    })
    if (!opened.ok) {
      print(`FAIL the store could not be opened for the ${app} rotation: ${opened.message} Nothing was changed.`)
      return false
    }
    const readable = await readSecretRecord(opened.api, target.record)
    if (!readable.ok && readable.reason !== 'not-found') {
      print(
        `FAIL ${target.record} could not be read for the ${app} rotation (${readable.reason}): run \`infra login\`, check \`infra vault status\`, and apply the policies with \`vault configure\` if the operator policy does not cover it. Nothing was changed.`,
      )
      return false
    }
    // The version read here, before any host change, is the one the write is made to: 0 when the record is not there. A
    // rotation that waits past its window and then finds another writer in between must not land over it.
    store = {api: opened.api, ...target, version: readable.ok ? readable.version : 0}
  }

  const directory = mkdtempSync(join(deps.tempRoot ?? '/tmp', 'infra-ck-'))
  try {
    chmodSync(directory, 0o700)
    const keyPath = join(directory, 'id')
    const date = new Date().toISOString().slice(0, 10).replaceAll('-', '')
    const gen = await exec(
      ['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', `infra-ci-${app}-${date}`, '-f', keyPath],
      {
        env: {
          PATH: deps.env?.PATH ?? process.env.PATH ?? '/usr/bin:/bin',
          HOME: deps.env?.HOME ?? process.env.HOME ?? '/tmp',
        },
      },
    )
    if (gen.exitCode !== 0) {
      print('FAIL ssh-keygen could not make a key.')
      return false
    }
    chmodSync(keyPath, 0o600)
    const publicKey = readFileSync(`${keyPath}.pub`, 'utf8').trim()
    const printed = await exec(['ssh-keygen', '-lf', `${keyPath}.pub`], {
      env: {PATH: process.env.PATH ?? '/usr/bin:/bin'},
    })
    const fingerprint = printed.stdout.split(/\s+/)[1] ?? '(unknown)'
    print(`New CI deploy key for ${app}: ${fingerprint}`)

    const now = deps.now ?? Date.now
    // The deadline is fixed once, on this machine's clock, at a moment before the host wrote the marker, so it is never later
    // than the marker's own start plus the budget. Every later step measures against it, never against a fresh budget.
    const deadline = now() + ROTATION_BUDGET_SECONDS * 1000
    const waitMinutes = ROTATION_SUPERSEDE_AFTER_SECONDS / 60
    const budgetMinutes = ROTATION_BUDGET_SECONDS / 60
    const supersedeHint = `Run \`rotate-deploy-key --supersede-pending\` once the pending marker is more than ${waitMinutes} minutes old: that run sets a key GitHub provably holds. Then \`keys retire\` with the key it prints.`

    // Step 1, one locked remote step: check the existing marker, write this rotation's (fingerprint and host time), then
    // append the key. From here `keys retire` refuses until the marker is cleared, whatever becomes of this process.
    const owner = await withSession(
      app,
      host,
      {command: 'cert-cutover rotate-deploy-key', forceCertificate: false},
      deps,
      async session => {
        const added = await session.run(
          remoteScript(renderRotationBeginScript(undefined, {supersede: options.supersede === true})),
          `${publicKey}\n`,
        )
        const lines = linesOf(added.stdout)
        const last = lines.at(-1)
        if (added.exitCode === 75 && last === 'INFRA_KEYS_LOCK_BUSY') {
          print(`FAIL ${LOCK_BUSY_MESSAGE} The secret was not changed.`)
          return undefined
        }
        const tooFresh = lines.find(line => line.startsWith('INFRA_ROTATION_TOO_FRESH '))
        if (added.exitCode === 1 && tooFresh !== undefined) {
          const [pendingFp = '?', age = '0'] = tooFresh.slice('INFRA_ROTATION_TOO_FRESH '.length).split(/\s+/)
          const remaining = Math.max(ROTATION_SUPERSEDE_AFTER_SECONDS - Number(age) + 1, 1)
          print(
            `FAIL the pending rotation for ${pendingFp} started ${age} seconds ago and is still inside its window: it may still publish its key for ${budgetMinutes} minutes, so the host refuses to supersede it before ${waitMinutes}. Wait ${remaining} seconds and run again with --supersede-pending. The secret was not changed.`,
          )
          return undefined
        }
        const other = lines.find(line => line.startsWith('INFRA_ROTATION_PENDING_OTHER '))
        if (added.exitCode === 1 && other !== undefined) {
          print(
            `FAIL another rotation is pending on the host (key ${other.slice('INFRA_ROTATION_PENDING_OTHER '.length)}). If it was interrupted, run again with --supersede-pending once its marker is more than ${waitMinutes} minutes old; the host refuses earlier. The secret was not changed.`,
          )
          return undefined
        }
        const pending = lines.find(line => line.startsWith('INFRA_ROTATION_PENDING '))
        const [pendingFp, pendingStart] = (pending?.slice('INFRA_ROTATION_PENDING '.length) ?? '').split(/\s+/)
        if (
          added.exitCode !== 0 ||
          (last !== 'INFRA_DEPLOYKEY_ADDED' && last !== 'INFRA_DEPLOYKEY_PRESENT') ||
          pendingFp !== fingerprint ||
          !/^\d+$/.test(pendingStart ?? '')
        ) {
          print(
            `FAIL the host did not confirm the new public key and its marker (exit ${added.exitCode}). The secret was not changed.`,
          )
          return undefined
        }
        const superseded = lines.find(line => line.startsWith('INFRA_ROTATION_SUPERSEDED '))
        if (superseded !== undefined) {
          print(
            `Superseded the pending rotation for ${superseded.slice('INFRA_ROTATION_SUPERSEDED '.length)}. Both earlier keys stay authorized until \`keys retire\`.`,
          )
        }
        print(`The new public key is in ${session.access.user}'s authorized_keys beside the old one (${last}).`)
        print(`A rotation marker for ${fingerprint} now stops \`keys retire\` on the host until this rotation ends.`)
        return `${fingerprint} ${pendingStart}\n`
      },
    )
    if (owner === undefined) return false

    // Step 2: prove the new key logs in before anything depends on it.
    const login = await withSession(
      app,
      host,
      {command: 'cert-cutover rotate-deploy-key', forceCertificate: false},
      {...deps, open: async () => ({ok: true as const, access: keyAccess(app, keyPath, deps.env ?? process.env)})},
      async keySession => {
        const result = await keySession.run('echo INFRA_DEPLOYKEY_LOGIN_OK')
        return result.exitCode === 0 && linesOf(result.stdout).at(-1) === 'INFRA_DEPLOYKEY_LOGIN_OK'
      },
    )
    if (!login) {
      print(
        `FAIL the new key did not log in. The secret was not changed; the new public key (${fingerprint}) is authorized and unused, and the rotation marker stays so \`keys retire\` refuses. ${supersedeHint}`,
      )
      return false
    }

    // Step 3: the deadline. Checked on this machine's clock first, then on the host's under the lock (the marker must still be
    // this rotation's and at most the budget old), then on this machine's clock again once the host has answered: a
    // workstation that was suspended while the check was in flight has to find out before it spawns `gh`.
    const pastDeadline = (): boolean => deadline - now() <= GH_MIN_WINDOW_MS
    const abortPastDeadline = (): false => {
      print(
        `FAIL this rotation ran past its ${budgetMinutes} minutes before it could set the secret. The secret was not changed; the marker for ${fingerprint} stays. ${supersedeHint}`,
      )
      return false
    }
    if (pastDeadline()) return abortPastDeadline()
    const checked = await withSession(
      app,
      host,
      {command: 'cert-cutover rotate-deploy-key', forceCertificate: false},
      deps,
      async session => {
        const result = await session.run(remoteScript(renderRotationCheckScript()), owner)
        const last = linesOf(result.stdout).at(-1) ?? ''
        if (result.exitCode === 0 && last.startsWith('INFRA_ROTATION_OWNED ')) return 'owned' as const
        if (result.exitCode === 1 && last.startsWith('INFRA_ROTATION_EXPIRED ')) return 'expired' as const
        if (result.exitCode === 1 && last.startsWith('INFRA_ROTATION_LOST')) return 'lost' as const
        if (result.exitCode === 75 && last === 'INFRA_KEYS_LOCK_BUSY') return 'busy' as const
        return 'unknown' as const
      },
    )
    if (checked !== 'owned') {
      const why = {
        expired: `this rotation is past its ${budgetMinutes} minutes, so it may no longer set the secret`,
        lost: 'the rotation marker is gone or belongs to another rotation (superseded or cleared)',
        busy: LOCK_BUSY_MESSAGE,
        unknown: 'the host did not confirm that this rotation still owns its marker',
      }[checked]
      print(`FAIL ${why}. The secret was not changed; the marker, if it is still there, stays. ${supersedeHint}`)
      return false
    }
    if (pastDeadline()) return abortPastDeadline()

    // Step 4: the secret. Read the key, look at the clock once more, and give `gh` at most the time left in the window (and
    // never more than its own limit): a rotation that passed the check can then never be running `gh` after the time at
    // which a superseding rotation is allowed to start.
    const secret = secretNameFor(app)
    const privateKey = readFileSync(keyPath, 'utf8')
    let storeNote = ''
    if (store !== undefined) {
      // The store first, to the version the preflight read (`expectVersion`): if it takes the key and `gh` then fails, a deploy from the store works and the marker keeps
      // `keys retire` out; the other order would leave a GitHub secret the store knows nothing about. The value is the
      // file's exact text, the PEM's trailing newline included, and goes nowhere but the request body.
      const written = await setSecretField(store.api, store.record, store.name, privateKey, {
        expectVersion: store.version,
      })
      if (!written.ok) {
        const where = `${store.name} in ${store.record}`
        const kept = `The GitHub secret was not changed; the new public key (${fingerprint}) is authorized beside the old one and the rotation marker stays. ${supersedeHint}`
        if (written.reason === 'conflict') {
          print(
            `FAIL ${store.record} changed while ${store.name} was being set (another write moved the record), so the new key was not written over it: another rotation may have written it. The store was not changed. ${kept}`,
          )
        } else if (written.reason === 'unknown-outcome' || written.reason === 'unexpected') {
          print(
            `FAIL the write of ${where} was sent and its outcome is not known: the store may or may not hold the new key (${fingerprint}), and its answer cannot be read back. Check with \`infra vault inputs status\` (it shows only that the field is present, not which key). The GitHub secret was not changed; both keys stay authorized and the rotation marker stays. ${supersedeHint}`,
          )
        } else {
          print(`FAIL ${where} could not be written (${written.reason}). The store was not changed. ${kept}`)
        }
        return false
      }
      storeNote = `${written.created ? `Created ${store.record} with` : 'Set'} ${store.name}${written.created ? '' : ` in ${store.record}`}${written.confirmedByReadBack ? ' (the answer was lost; a read back confirmed it)' : ''}. The value was not shown.`
      print(storeNote)
    }
    if (runGh) {
      const remaining = deadline - now()
      if (remaining <= GH_MIN_WINDOW_MS) {
        if (store === undefined) return abortPastDeadline()
        print(
          `FAIL this rotation ran past its ${budgetMinutes} minutes after the store was written, so the store holds the new key (${fingerprint}). The GitHub secret was not changed; the marker for ${fingerprint} stays. ${supersedeHint}`,
        )
        return false
      }
      const set = await exec(['gh', 'secret', 'set', secret, '--env', app, '--repo', options.repo], {
        stdin: privateKey,
        timeoutMs: Math.min(GH_TIMEOUT_MS, remaining),
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/tmp',
          ...(process.env.GH_TOKEN === undefined ? {} : {GH_TOKEN: process.env.GH_TOKEN}),
        },
      })
      if (set.exitCode !== 0) {
        print(
          `FAIL gh could not set ${secret} (${set.exitCode === 124 ? 'it timed out' : `exit ${set.exitCode}`}), so GitHub may hold the new key (${fingerprint}) or the old one.${store === undefined ? '' : ' The store was written first, so the store holds the new key.'} Both are authorized on the host and the rotation marker stays so \`keys retire\` refuses. ${supersedeHint}`,
        )
        return false
      }
    }

    // Step 5: the secret is set, so the marker goes, under the lock again, only if it is still this rotation's.
    const cleared = await withSession(
      app,
      host,
      {command: 'cert-cutover rotate-deploy-key', forceCertificate: false},
      deps,
      async session => {
        const result = await session.run(remoteScript(renderRotationCompleteScript()), owner)
        return result.exitCode === 0 && linesOf(result.stdout).at(-1) === 'INFRA_ROTATION_COMPLETE'
      },
    )
    if (!cleared) {
      print(
        store === undefined
          ? `FAIL the ${app} secret was set, but the rotation marker for ${fingerprint} is gone, belongs to another rotation, or could not be confirmed (superseded or cleared), so GitHub may hold this key or another. \`keys retire\` is not safe until a rotation settles it. ${supersedeHint}`
          : `FAIL the ${app} key was written (${runGh ? 'the store and the GitHub secret' : 'the store'}), but the rotation marker for ${fingerprint} is gone, belongs to another rotation, or could not be confirmed (superseded or cleared), so the key that is live may be this one or another. \`keys retire\` is not safe until a rotation settles it. ${supersedeHint}`,
      )
      return false
    }
    // Only the vault host is retired from with the kit key (the store signs the certificates, and it may be sealed); every
    // other host is reached with the operator certificate.
    const retireFrom = app === 'vault' ? 'on the vault host, with the kit key' : `on the ${app} host`
    const keep = `Keep ${fingerprint} in the keep set for \`keys retire\` (${retireFrom}); that removes every other key, including any unproven one a failed rotation left.`
    if (store === undefined) {
      print(`Set the ${app} Environment secret ${secret} on ${options.repo}: GitHub holds ${fingerprint}. ${keep}`)
    } else if (runGh) {
      print(
        `Set the ${app} Environment secret ${secret} on ${options.repo} after the store write: the store holds ${fingerprint}, and GitHub holds ${fingerprint} (the rollback copy). ${keep}`,
      )
    } else {
      print(
        `Done: the store holds ${fingerprint} (${store.name} in ${store.record}). GitHub was not touched: pass --github-copy to set its rollback copy too, while that copy exists. ${keep}`,
      )
    }
    print('PASS')
    return true
  } finally {
    rmSync(directory, {recursive: true, force: true})
  }
}

/** A login with the new key alone: no agent, no config, no certificate. */
function keyAccess(app: CertApp, keyPath: string, env: Record<string, string | undefined>): SshAccess {
  const args = ['-F', '/dev/null', '-i', keyPath, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none']
  return {
    mode: 'static',
    user: loginUserFor(app),
    args,
    identityArgs: args,
    env: {PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? '/tmp'},
    cleanup: () => undefined,
  }
}

// ─── verify, static-refused, expired ──────────────────────────────────────────

function targetOf(app: CertApp, host: string, knownHostsFile: string): Target {
  return {
    host,
    hostType: app as StatusHostType,
    loginUser: loginUserFor(app),
    bootstrapUser: loginUserFor(app),
    knownHostsFile,
  }
}

const OPERATOR_OK = 'INFRA_OPERATOR_LOGIN_OK'

export function planOperatorLogin(target: Target, files: {keyFile: string; certFile: string}): Step {
  const remote = `echo ${OPERATOR_OK}; id -un`
  return {
    name: 'operator certificate logs in',
    argv: [...sshBase(target), ...certIdentity(files), `${target.loginUser}@${target.host}`, remote],
    remote,
    check: result => {
      const lines = linesOf(result.stdout)
      if (result.exitCode !== 0) return `exit ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`
      return lines[0] === OPERATOR_OK && lines[1] === target.loginUser
        ? undefined
        : 'the login did not answer as the host login user'
    },
  }
}

/** The workstation's own way in: its agent and its ssh config, nothing issued. Must be refused. */
export function planStaticRefused(target: Target): Step {
  const remote = 'true'
  return {
    name: 'a static key no longer logs in',
    argv: [
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${target.knownHostsFile}`,
      '-o',
      'ConnectTimeout=10',
      ...NO_MULTIPLEX_ARGS,
      `${target.loginUser}@${target.host}`,
      remote,
    ],
    remote,
    check: result => {
      if (result.exitCode === 0) return 'the host accepted a login with the workstation keys'
      return /Permission denied \(publickey/.test(result.stderr)
        ? undefined
        : `inconclusive: exit ${result.exitCode} without "Permission denied (publickey)", so the host may not have been reached`
    },
  }
}

export function planExpired(target: Target, files: {keyFile: string; certFile: string}): {before: Step; after: Step} {
  const remote = `echo ${OPERATOR_OK}`
  const argv = [...sshBase(target), ...certIdentity(files), `${target.loginUser}@${target.host}`, remote]
  return {
    before: {
      name: 'the certificate logs in while valid',
      argv,
      remote,
      check: result =>
        result.exitCode === 0 && linesOf(result.stdout).at(-1) === OPERATOR_OK
          ? undefined
          : `exit ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`,
    },
    after: {
      name: 'the same certificate is refused once it has expired',
      argv,
      remote,
      check: result => {
        if (result.exitCode === 0) return 'the host accepted an expired certificate'
        return /Permission denied \(publickey/.test(result.stderr)
          ? undefined
          : `inconclusive: exit ${result.exitCode} without "Permission denied (publickey)", so the host may not have been reached`
      },
    },
  }
}

// ─── logins: which identity the host saw ──────────────────────────────────────

/**
 * The host's own record of how each login authenticated: sshd's journal line for an accepted public-key login names the
 * key type (`ED25519-CERT` for a certificate, `ED25519` for a plain key), its fingerprint and, for a certificate, its ID
 * and serial. Nothing on the workstation can fake that line, which is why the cutover reads it as proof.
 */
/**
 * The journal window: the last N minutes, everything since an exact UTC time, or everything after a journal cursor. The
 * cursor is the host's own position (the local deploy reads it from the host before it deploys), so no clock decides it.
 */
export type LoginsWindow = number | {since: string} | {afterCursor: string}

/** `2026-12-09T17:04:05Z` as journalctl's `2026-12-09 17:04:05 UTC`. Exact shape, a real date, nothing else. */
function journalSince(since: string): string {
  const exact = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(since)
  if (!exact || Number.isNaN(Date.parse(since)) || new Date(since).toISOString().slice(0, 19) !== since.slice(0, 19)) {
    throw new Error('--since must be an exact UTC time like 2026-12-09T17:04:05Z')
  }
  return `${since.slice(0, 10)} ${since.slice(11, 19)} UTC`
}

export function renderLoginsScript(window: LoginsWindow): string {
  let from: string
  if (typeof window === 'number') {
    if (!Number.isInteger(window) || window < 1 || window > 1440) {
      throw new Error('--minutes must be a whole number from 1 to 1440')
    }
    from = `--since "-${window} min"`
  } else if ('afterCursor' in window) {
    if (!isJournalCursor(window.afterCursor))
      throw new Error('--after-cursor must be a journal cursor like s=...;i=...')
    from = `--after-cursor "${window.afterCursor}"`
  } else {
    from = `--since "${journalSince(window.since)}"`
  }
  return String.raw`out=$(journalctl --merge -u ssh -u sshd ${from} --no-pager -o cat 2>/dev/null) || { echo INFRA_LOGINS_NO_JOURNAL; exit 1; }
printf '%s\n' "$out" | grep -E '^Accepted publickey for ' | while IFS= read -r line; do echo "INFRA_LOGIN $line"; done
echo INFRA_LOGINS_DONE`
}

export interface HostLogin {
  user: string
  from: string
  type: string
  fingerprint: string
  certificate: boolean
  id: string | undefined
  serial: string | undefined
}

const LOGIN_LINE =
  /^Accepted publickey for (\S+) from (\S+) port \d+ ssh2: (\S+) (SHA256:\S+)(?: ID (\S+) \(serial (\d+)\) CA \S+ SHA256:\S+)?$/

/** Exit 0 and `INFRA_LOGINS_DONE` as the last line, or `undefined`: a partial journal is never evidence. */
export function parseLogins(result: {exitCode: number; stdout: string}): {logins: HostLogin[]} | undefined {
  const lines = linesOf(result.stdout)
  if (result.exitCode !== 0 || lines.at(-1) !== 'INFRA_LOGINS_DONE') return undefined
  const logins: HostLogin[] = []
  for (const line of lines) {
    if (!line.startsWith('INFRA_LOGIN ')) continue
    const match = LOGIN_LINE.exec(line.slice('INFRA_LOGIN '.length))
    if (match === null) continue
    const [, user = '', from = '', type = '', fingerprint = '', id, serial] = match
    logins.push({user, from, type, fingerprint, certificate: type.endsWith('-CERT'), id, serial})
  }
  return {logins}
}

function describeWindow(window: LoginsWindow): string {
  if (typeof window === 'number') return `in the last ${window} minute(s)`
  return 'afterCursor' in window ? 'after the journal cursor' : `since ${window.since}`
}

function loginsCommand(app: CertApp, window: LoginsWindow): string {
  const command = remoteScript(renderLoginsScript(window))
  return needsSudo(app) ? `sudo -n ${command}` : command
}

/** The journal shows a certificate login of exactly this key, as the host login user. */
export function planCertLoginProof(target: Target, loginArgs: string[], fingerprint: string): Step {
  const remote = loginsCommand(target.hostType as CertApp, 5)
  return {
    name: `the sshd journal shows this certificate logging in (ED25519-CERT ${fingerprint})`,
    argv: [...sshBase(target), ...loginArgs, `${target.bootstrapUser}@${target.host}`, remote],
    remote,
    check: result => {
      const parsed = parseLogins(result)
      if (parsed === undefined) {
        return `no complete answer from the journal (exit ${result.exitCode}): ${result.stderr.trim().slice(0, 200) || result.stdout.trim().slice(0, 100)}`
      }
      const seen = parsed.logins.some(
        login => login.user === target.loginUser && login.certificate && login.fingerprint === fingerprint,
      )
      return seen
        ? undefined
        : `no accepted certificate login of this key for ${target.loginUser} in the last 5 minutes`
    },
  }
}

async function defaultFingerprint(exec: Exec, publicKeyFile: string): Promise<string> {
  const result = await exec(['ssh-keygen', '-lf', publicKeyFile], {env: {PATH: process.env.PATH ?? '/usr/bin:/bin'}})
  const fingerprint = result.stdout.split(/\s+/)[1] ?? ''
  if (result.exitCode !== 0 || !fingerprint.startsWith('SHA256:'))
    throw new Error('Could not read the signed key fingerprint.')
  return fingerprint
}

/**
 * Step 4's second proof: after a `--local` deploy, the host's journal names how every login in the window
 * authenticated. The deploy printed the serial of the certificate it used; this passes only when a login of exactly that
 * serial is in the journal and no plain key logged in. A login of any other certificate (this command's own included)
 * proves nothing about the deploy.
 */
export async function checkLogins(
  app: CertApp,
  host: string,
  window: LoginsWindow,
  serial: string,
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  const remote = loginsCommand(app, window)
  return withSession(app, host, {command: 'cert-cutover logins', forceCertificate: true}, deps, async session => {
    const directory = session.access.directory
    if (directory === undefined) throw new Error('No certificate was signed.')
    const own = await (deps.fingerprint ?? (file => defaultFingerprint(deps.exec ?? defaultExec, file)))(
      join(directory, 'id.pub'),
    )
    const parsed = parseLogins(await session.run(remote))
    if (parsed === undefined) {
      print('FAIL the host gave no complete answer from its sshd journal. Nothing was concluded.')
      return false
    }
    const user = session.access.user
    const mine = parsed.logins.filter(login => login.user === user)
    const staticLogins = mine.filter(login => !login.certificate)
    const certificates = mine.filter(login => login.certificate && login.fingerprint !== own)
    const matched = certificates.filter(login => login.serial === serial)
    print(`Accepted public-key logins for ${user} ${describeWindow(window)}, this command's own left out:`)
    for (const login of [...staticLogins, ...certificates]) {
      print(
        `  ${login.certificate ? 'certificate' : 'STATIC KEY '}  ${login.type} ${login.fingerprint}${login.id === undefined ? '' : ` ID ${login.id} serial ${login.serial ?? '?'}`}  from ${login.from}`,
      )
    }
    if (mine.some(login => login.certificate && login.fingerprint === own && login.serial === serial)) {
      print(`FAIL serial ${serial} is this command's own certificate, which proves nothing about the deploy.`)
      return false
    }
    if (staticLogins.length > 0) {
      print('FAIL a static key logged in during the window. A deploy that used a certificate leaves none.')
      return false
    }
    if (matched.length === 0) {
      const seen = certificates.map(login => login.serial ?? '?')
      print(
        `FAIL no login of the certificate with serial ${serial} in the window. Certificate serials seen: ${seen.length === 0 ? 'none' : seen.join(', ')}.`,
      )
      return false
    }
    print(
      `PASS ${matched.length} login(s) of the certificate with serial ${serial} (key ID ${matched[0]?.id ?? '?'}) and no static key.`,
    )
    return true
  })
}

/** The operator certificate TTL is 5 minutes, signed from 30 seconds before now: past expiry after 5m30s, plus a margin. */
export const EXPIRY_WAIT_SECONDS = 340
export const DEFAULT_PACE_MS = 6500

function certificateFiles(access: SshAccess): {keyFile: string; certFile: string} {
  if (access.mode !== 'certificate' || access.directory === undefined) throw new Error('No certificate was signed.')
  return {keyFile: join(access.directory, 'id'), certFile: join(access.directory, 'id-cert.pub')}
}

async function stepRunner(deps: CutoverDeps): Promise<(step: Step) => Promise<RunResult>> {
  const exec = deps.exec ?? defaultExec
  return step =>
    exec(step.argv, {
      stdin: step.stdin,
      env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp'},
    })
}

export async function verifyHost(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
  options: {plan?: boolean; pauseMs?: number} = {},
): Promise<boolean> {
  const target = targetOf(app, host, (deps.knownHostsFile ?? resolveKnownHostsPath)())
  const placeholder = {keyFile: '<signed key>', certFile: '<signed certificate>'}
  const pace = {plan: options.plan, pauseMs: options.pauseMs ?? DEFAULT_PACE_MS, sleep: deps.sleep}
  const runner = await stepRunner(deps)

  const stepsFor = (
    operator: {keyFile: string; certFile: string},
    status: {keyFile: string; certFile: string},
    fingerprint: string,
  ): Step[] => [
    planOperatorLogin(target, operator),
    planCertLoginProof(target, certIdentity(operator), fingerprint),
    ...planStatus(target, status),
    ...planStatusRestrictions(target, status),
    planEffectiveSettings(target, certIdentity(operator)),
  ]
  if (options.plan === true)
    return runSteps(stepsFor(placeholder, placeholder, '<fingerprint of the signed key>'), runner, print, pace)

  const operator = await openerFor(deps)({
    app,
    tier: 'operator',
    command: 'cert-cutover verify',
    forceCertificate: true,
    forceStatic: false,
  })
  if (!operator.ok) throw new Error(operator.message)
  try {
    const status = await openerFor(deps)({
      app,
      tier: 'status',
      command: 'cert-cutover verify',
      forceCertificate: true,
      forceStatic: false,
    })
    if (!status.ok) throw new Error(status.message)
    try {
      const operatorFiles = certificateFiles(operator.access)
      const fingerprint = await (deps.fingerprint ?? (file => defaultFingerprint(deps.exec ?? defaultExec, file)))(
        `${operatorFiles.keyFile}.pub`,
      )
      return await runSteps(stepsFor(operatorFiles, certificateFiles(status.access), fingerprint), runner, print, pace)
    } finally {
      status.access.cleanup()
    }
  } finally {
    operator.access.cleanup()
  }
}

// ─── static-refused: which workstation keys the host would accept ─────────────

const FINGERPRINT_LINE = /^\d+ (SHA256:[A-Za-z\d+/]{43})(?: |$)/

interface WorkstationKey {
  fingerprint: string
  /** Where the key came from: `ssh-agent <socket>` or the key file's path. Never the key itself. */
  source: string
  origin: 'agent' | 'file'
}

interface WorkstationScan {
  keys: WorkstationKey[]
  /** Sources whose fingerprint could not be read. A key that cannot be read might be the authorized one. */
  unreadable: string[]
}

/** Expands a leading `~` only. */
function expandTilde(path: string, home: string): string {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}

/** What ssh lists as `identityfile` with no config at all: absent files among these are ordinary. */
const DEFAULT_IDENTITY_FILES = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_xmss', 'id_dsa']

/** The `identityfile` and `identityagent` lines of `ssh -G`: what this workstation's ssh config would offer. */
function parseSshG(stdout: string, home: string): {files: string[]; agents: string[]; badAgents: string[]} {
  const files: string[] = []
  const agents: string[] = []
  const badAgents: string[] = []
  for (const line of stdout.split('\n')) {
    const [keyword = '', ...rest] = line.trim().split(/\s+/)
    const value = rest.join(' ')
    if (value === '') continue
    if (keyword === 'identityfile') files.push(expandTilde(value, home))
    // `none`, and the SSH_AUTH_SOCK keyword or variable, name no agent beyond the shell's own.
    if (keyword === 'identityagent' && value !== 'none' && !/^\$?SSH_AUTH_SOCK$/.test(value)) {
      const socket = expandTilde(value, home)
      // A relative path, a variable or a token names no socket this tool can ask: it is reported, never dropped.
      if (socket.startsWith('/') && !socket.includes('%')) agents.push(socket)
      else badAgents.push(value)
    }
  }
  return {files, agents, badAgents}
}

/** The agent's own words for an agent with nothing in it: the only exit 1 that is "empty". */
const AGENT_EMPTY = 'The agent has no identities.'

/**
 * Every key this workstation could offer the host, as fingerprints: the ssh-agents' keys (`ssh-add -l -E sha256`: the
 * agent lists public keys only) and the identity files (the `.pub` beside a private key when there is one; a private key
 * is only ever handed to `ssh-keygen -l`, which prints its fingerprint). Nothing but a fingerprint is read into a value.
 *
 * Only these are empty: a `~/.ssh` that does not exist (ENOENT) and an agent that says "The agent has no identities."
 * Anything else that stops a source being read (an unreadable `~/.ssh`, an agent listing with no fingerprint line, any
 * other exit, an `IdentityFile` with a `%` or `${` token or a file that is not there) is reported in `unreadable`, and
 * the check fails naming it: a key that cannot be seen might be the authorized one.
 */
async function scanWorkstation(options: {
  exec: Exec
  env: Record<string, string | undefined>
  target: Target
}): Promise<WorkstationScan> {
  const {exec, env, target} = options
  const home = env.HOME ?? ''
  if (home === '') throw new Error('HOME is not set, so the workstation key files cannot be found.')
  const base = {PATH: env.PATH ?? '/usr/bin:/bin', HOME: home}
  const keys: WorkstationKey[] = []
  const unreadable: string[] = []

  const config = await exec(['ssh', '-G', `${target.loginUser}@${target.host}`], {
    env: {...base, ...(env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: env.SSH_AUTH_SOCK} : {})},
  })
  const fromConfig = config.exitCode === 0 ? parseSshG(config.stdout, home) : {files: [], agents: [], badAgents: []}
  for (const value of fromConfig.badAgents) {
    unreadable.push(`${value} (an IdentityAgent that is not an absolute socket path, which this tool does not resolve)`)
  }
  if (config.exitCode !== 0) unreadable.push('the ssh config (`ssh -G` failed)')

  const sockets = [...new Set([env.SSH_AUTH_SOCK ?? '', ...fromConfig.agents].filter(socket => socket !== ''))]
  for (const socket of sockets) {
    const listed = await exec(['ssh-add', '-l', '-E', 'sha256'], {env: {...base, SSH_AUTH_SOCK: socket}})
    const said = `${listed.stdout}\n${listed.stderr}`
    if (listed.exitCode === 1 && said.includes(AGENT_EMPTY)) continue
    if (listed.exitCode !== 0) {
      unreadable.push(`ssh-agent ${socket} (ssh-add exited ${listed.exitCode} without saying it has no identities)`)
      continue
    }
    const before = keys.length
    for (const line of listed.stdout.split('\n').filter(entry => entry.trim() !== '')) {
      const fingerprint = FINGERPRINT_LINE.exec(line.trim())?.[1]
      if (fingerprint === undefined) unreadable.push(`ssh-agent ${socket} (a line that is not a fingerprint)`)
      else keys.push({fingerprint, source: `ssh-agent ${socket}`, origin: 'agent'})
    }
    if (keys.length === before && !unreadable.some(entry => entry.startsWith(`ssh-agent ${socket}`))) {
      unreadable.push(`ssh-agent ${socket} (a listing with no fingerprint)`)
    }
  }

  const sshDirectory = join(home, '.ssh')
  let defaults: string[] = []
  try {
    defaults = readdirSync(sshDirectory)
      .filter(name => name.startsWith('id_'))
      .map(name => join(sshDirectory, name))
  } catch (error) {
    // Only a directory that is not there is empty. Anything else (permissions, a file where the directory is) hides keys.
    if ((error as {code?: string}).code !== 'ENOENT') unreadable.push(`${sshDirectory} (it could not be listed)`)
  }
  const defaultPaths = new Set(DEFAULT_IDENTITY_FILES.map(name => join(sshDirectory, name)))
  const candidates: {path: string; named: boolean}[] = [
    ...fromConfig.files.map(path => ({
      path,
      named: !defaultPaths.has(path.endsWith('.pub') ? path.slice(0, -4) : path),
    })),
    ...defaults.map(path => ({path, named: false})),
  ]
  const seen = new Set<string>()
  for (const {path: raw, named} of candidates) {
    const path = raw.endsWith('.pub') ? raw.slice(0, -4) : raw
    if (seen.has(path)) continue
    seen.add(path)
    // Tokens (`%n`, `%h`, `${VAR}`) are not expanded here: a path that still has one names no file this tool can read.
    if (path.includes('%') || path.includes('${')) {
      unreadable.push(`${path} (an IdentityFile with a token this tool does not expand)`)
      continue
    }
    const readable = existsSync(`${path}.pub`) ? `${path}.pub` : existsSync(path) ? path : undefined
    if (readable === undefined) {
      if (named) unreadable.push(`${path} (an IdentityFile that does not exist)`)
      continue
    }
    const printed = await exec(['ssh-keygen', '-lf', readable], {env: base})
    const fingerprint = printed.exitCode === 0 ? FINGERPRINT_LINE.exec(printed.stdout.trim())?.[1] : undefined
    if (fingerprint === undefined) unreadable.push(path)
    else keys.push({fingerprint, source: path, origin: 'file'})
  }
  return {keys, unreadable}
}

/**
 * Step 5, after the retire: no key this workstation holds is accepted by the host.
 *
 * The proof is a comparison. Offering the workstation's keys to sshd cannot conclude on a crowded agent: sshd stops at
 * MaxAuthTries ("Too many authentication failures", no `Permission denied`) before every key is tried. So the tool reads
 * the fingerprint of every key the workstation could offer (the agents' and the identity files', the ssh config's named
 * ones included), reads the host's `authorized_keys` fingerprints over a certificate session (`keys list`), and passes
 * only if none of the first is in the second. That is one certificate login and one comparison, not one connection per key
 * under the host's `ufw limit 22/tcp`. A last login attempt with the workstation's own way in catches any other way the
 * host might let a key in (it fails the check if it logs in), and says what it saw; it never decides a pass.
 */
export async function checkStaticRefused(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
  options: {plan?: boolean} = {},
): Promise<boolean> {
  const target = targetOf(app, host, (deps.knownHostsFile ?? resolveKnownHostsPath)())
  validateHost(target.host)
  const env = deps.env ?? process.env
  const exec = deps.exec ?? defaultExec

  if (options.plan === true) {
    print("  local:  ssh -G <login>@<host>  (the ssh config's identity files and agent; reads no host)")
    print(
      "  local:  ssh-add -l -E sha256  (for each agent: SSH_AUTH_SOCK and the config's IdentityAgent; public fingerprints only)",
    )
    print(
      '  local:  ssh-keygen -lf <key file>  (each identity file the config names and each ~/.ssh/id_*; a .pub when there is one)',
    )
    print(
      `  remote: ${remoteScript('<fixed script>')}  (certificate session: \`keys list\`, the host's authorized_keys fingerprints)`,
    )
    print(
      "  then:   pass only if no workstation fingerprint is in that list; one more login attempt with the workstation's own ssh config and agent must not be accepted",
    )
    return runSteps([planStaticRefused(target)], () => Promise.resolve({exitCode: 0, stdout: '', stderr: ''}), print, {
      plan: true,
    })
  }

  const scan = await scanWorkstation({exec, env, target})
  if (scan.unreadable.length > 0) {
    print(
      `FAIL ${scan.unreadable.length} workstation key source(s) could not be read, so a key that is authorized might be among them: ${scan.unreadable.join('; ')}. Nothing was concluded.`,
    )
    return false
  }
  if (scan.keys.length === 0) {
    print(
      'FAIL no workstation key was found (the ssh-agent is empty or absent and there is no identity file), so there is nothing to compare: a pass would prove nothing. Load the keys you are about to delete into the agent, or leave their files in ~/.ssh, and run this again before deleting them.',
    )
    return false
  }

  const listing = await withSession(
    app,
    host,
    {command: 'cert-cutover static-refused', forceCertificate: true},
    deps,
    async session => {
      const ran = await runWithSources(session, renderKeysListWithSourcesScript(session.access.user, needsSudo(app)))
      return {
        user: session.access.user,
        refusal: 'refusal' in ran ? ran.refusal : undefined,
        parsed: 'result' in ran ? parseKeysList(ran.result) : undefined,
      }
    },
  )
  if (listing.refusal !== undefined) {
    print(`FAIL ${listing.refusal}`)
    return false
  }
  if (listing.parsed === undefined || listing.parsed.unreadable > 0) {
    print(
      listing.parsed === undefined
        ? 'FAIL the host gave no complete listing of its authorized_keys. Nothing was concluded.'
        : `FAIL ${listing.parsed.unreadable} line(s) of the host's authorized_keys could not be read, so a workstation key might be among them. Nothing was concluded.`,
    )
    return false
  }
  const authorized = new Set(
    listing.parsed.keys.flatMap(entry => {
      const fingerprint = FINGERPRINT_LINE.exec(entry)?.[1]
      return fingerprint === undefined ? [] : [fingerprint]
    }),
  )
  const agentCount = scan.keys.filter(key => key.origin === 'agent').length
  print(
    `Compared ${scan.keys.length} workstation key fingerprint(s) (${agentCount} from the ssh-agent, ${scan.keys.length - agentCount} from key files) with the ${authorized.size} in ${listing.user}'s authorized_keys on ${app}.`,
  )
  const accepted = scan.keys.filter(key => authorized.has(key.fingerprint))
  for (const key of accepted) print(`  AUTHORIZED  ${key.fingerprint}  (${key.source})`)

  // The login attempt, as the workstation would make it: its ssh config, agent and default identities. It can only add
  // a failure; a crowded agent makes it inconclusive, and the comparison does not depend on it.
  const agent = env.SSH_AUTH_SOCK
  const attempt = await exec(planStaticRefused(target).argv, {
    env: {
      PATH: env.PATH ?? '/usr/bin:/bin',
      HOME: env.HOME ?? '/tmp',
      ...(agent === undefined || agent === '' ? {} : {SSH_AUTH_SOCK: agent}),
    },
  })
  if (attempt.exitCode === 0) {
    print('FAIL the host accepted a login with the workstation keys.')
    return false
  }
  if (/Permission denied \(publickey/.test(attempt.stderr)) {
    print('Login attempt with the workstation keys: refused (Permission denied (publickey)).')
  } else if (/Too many authentication failures/.test(attempt.stderr)) {
    print(
      'Login attempt with the workstation keys: sshd stopped at MaxAuthTries (Too many authentication failures) before trying every key. That is what a crowded agent does, and it is not needed: the comparison above is the proof.',
    )
  } else {
    print(
      `Login attempt with the workstation keys: no answer to read (exit ${attempt.exitCode}). The comparison above, made over a certificate session to the host, does not depend on it.`,
    )
  }
  if (accepted.length > 0) {
    print(
      `FAIL ${accepted.length} workstation key(s) are still authorized on the host. Retire them (\`keys retire\`) and run this again.`,
    )
    return false
  }
  print(
    `PASS ${scan.keys.length} workstation key fingerprint(s); none is in ${listing.user}'s authorized_keys on ${app}.`,
  )
  return true
}

export async function checkExpired(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
  options: {plan?: boolean; waitSeconds?: number} = {},
): Promise<boolean> {
  const target = targetOf(app, host, (deps.knownHostsFile ?? resolveKnownHostsPath)())
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)))
  const runner = await stepRunner(deps)
  const wait = options.waitSeconds ?? EXPIRY_WAIT_SECONDS
  if (options.plan === true) {
    const planned = planExpired(target, {keyFile: '<signed key>', certFile: '<signed certificate>'})
    print(`(waits ${wait} seconds between the two steps)`)
    return runSteps([planned.before, planned.after], runner, print, {plan: true})
  }
  const opened = await openerFor(deps)({
    app,
    tier: 'operator',
    command: 'cert-cutover expired',
    forceCertificate: true,
    forceStatic: false,
  })
  if (!opened.ok) throw new Error(opened.message)
  try {
    const steps = planExpired(target, certificateFiles(opened.access))
    if (!(await runSteps([steps.before], runner, print))) return false
    print(`waiting ${wait} seconds for the certificate to expire`)
    await sleep(wait * 1000)
    return await runSteps([steps.after], runner, print)
  } finally {
    opened.access.cleanup()
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

const COMMANDS = [
  'install-trust',
  'verify',
  'rotate-deploy-key',
  'keys',
  'static-refused',
  'expired',
  'logins',
] as const

export async function main(
  argv: string[],
  deps: CutoverDeps = {},
  print: (line: string) => void = line => process.stdout.write(`${line}\n`),
): Promise<boolean> {
  const [first = '', ...rest] = argv
  const keysSub = first === 'keys' ? (rest[0] ?? '') : ''
  const parsed = parseArgs(first === 'keys' ? [`keys-${keysSub}`, ...rest.slice(1)] : argv)
  const {options, flags} = parsed
  const plan = flags.includes('plan')
  const env = deps.env ?? process.env
  const app = parseApp(options.app)
  const host = await resolveCutoverHost(app, options.host, env, deps, plan)
  if (plan && host === STORE_HOST_PLACEHOLDER) {
    const source = storeHostSource(app)
    print(
      `PLAN host: no --host and no ${HOST_ENV[app]}, so a real run reads ${source.fields.join(' or ')} from ${source.path} in the store (${host} stands in below).`,
    )
  }
  const pauseMs = options['pace-ms'] === undefined ? DEFAULT_PACE_MS : Number(options['pace-ms'])
  if (!Number.isInteger(pauseMs) || pauseMs < 0) throw new Error('--pace-ms must be a whole number of milliseconds')

  if (!(COMMANDS as readonly string[]).includes(first))
    throw new Error(`Commands: ${COMMANDS.join(', ')}. See the header of this file.`)

  if (flags.includes('github-copy') && first !== 'rotate-deploy-key') {
    throw new Error('--github-copy applies to rotate-deploy-key only.')
  }

  if (flags.includes('static') && first !== 'install-trust') {
    throw new Error('--static applies to install-trust only: every other command needs a certificate or the repo flag.')
  }

  const minutes = options.minutes === undefined ? 10 : Number(options.minutes)
  const window: LoginsWindow =
    options['after-cursor'] === undefined
      ? options.since === undefined
        ? minutes
        : {since: options.since}
      : {afterCursor: options['after-cursor']}
  if (first === 'logins') {
    if ([options.since, options['after-cursor'], options.minutes].filter(value => value !== undefined).length > 1) {
      throw new Error('--minutes, --since and --after-cursor cannot be combined: give one window.')
    }
    renderLoginsScript(window)
    if (options.serial === undefined || !/^\d{1,20}$/.test(options.serial)) {
      throw new Error('--serial is required: the serial the local deploy printed (digits only)')
    }
  }

  if (plan && ['install-trust', 'rotate-deploy-key', 'keys', 'logins'].includes(first)) {
    print(`PLAN ${first}${keysSub === '' ? '' : ` ${keysSub}`} on ${app} (${host}): runs nothing.`)
    if (first === 'install-trust') {
      print('  local:  GET https://vault.fro.bot/v1/ssh/public_key (public, no token)')
      if (flags.includes('static')) {
        const alias = hostKeyAliasFor(app, host, env)
        print(
          `  note:   --static uses the static path, not a certificate: ssh -F /dev/null (no user ssh config), offering the ssh-agent's keys (SSH_AUTH_SOCK) and ssh's default identity files; the repo's pinned known_hosts, StrictHostKeyChecking=yes${alias === undefined ? '' : `, -o HostKeyAlias=${alias}`}`,
        )
      }
      print(`  remote: ${needsSudo(app) ? 'sudo -n sh -s' : 'sh -s'}  (stdin: the ssh-ca-trust script, run twice)`)
    } else if (first === 'rotate-deploy-key') {
      print('  local:  ssh-keygen -q -t ed25519 -N "" -f <0700 temp dir>/id')
      print(
        flags.includes('supersede-pending')
          ? `  note:   --supersede-pending supersedes a pending rotation, but only when its marker is more than ${ROTATION_SUPERSEDE_AFTER_SECONDS / 60} minutes old on the host`
          : '  note:   a pending rotation is refused; --supersede-pending replaces one that is old enough',
      )
      print("  remote: sh -c '<fixed script>'  (stdin: the new public key; writes the rotation marker, appends it)")
      print(
        `  remote: sh -c '<fixed script>'  (stdin: fingerprint and start; the marker is still ours and under ${ROTATION_BUDGET_SECONDS / 60} minutes old)`,
      )
      print('  remote: echo INFRA_DEPLOYKEY_LOGIN_OK  (logging in with the new key alone)')
      const githubCopy = flags.includes('github-copy')
      const ghLine = `  local:  gh secret set ${secretNameFor(app)} --env ${app} --repo ${options.repo ?? 'marcusrbrown/infra'}  (stdin: the private key)`
      if (isStoreFedApp(app)) {
        const target = storeKeyTarget(app)
        print(
          target === undefined
            ? `  note:   ${app} is store-fed but no deploy record declares ${secretNameFor(app)}`
            : `  store:  set ${target.name} in ${target.record}  (check-and-set on the version read first, the private key as written, never printed), after the host's ownership check; the operator session is opened first, before the host is touched`,
        )
        print(
          githubCopy
            ? ghLine
            : '  note:   GitHub is not touched; --github-copy would set its rollback copy after the store write',
        )
      } else if (githubCopy) {
        print(
          `  note:   --github-copy is refused for ${app}: its deploy does not read ${secretNameFor(app)} from the store`,
        )
        print(ghLine)
      } else {
        print(ghLine)
      }
      print(
        "  remote: sh -c '<fixed script>'  (stdin: fingerprint and start; clears the marker only if it is still ours)",
      )
    } else if (first === 'logins') {
      print(`  remote: ${loginsCommand(app, window)}  (reads sshd's journal; writes nothing)`)
    } else {
      print(
        `  remote: ${remoteScript('<fixed script>')}  (stdin: ${keysSub === 'retire' ? 'the keep fingerprints' : 'nothing'}; see renderKeysListScript and renderRetireScript)`,
      )
    }
    return true
  }

  switch (first) {
    case 'install-trust': {
      return installTrust(app, host, deps, print, {static: flags.includes('static')})
    }
    case 'verify': {
      return verifyHost(app, host, deps, print, {plan, pauseMs})
    }
    case 'rotate-deploy-key': {
      return rotateDeployKey(
        app,
        host,
        {
          repo: options.repo ?? 'marcusrbrown/infra',
          supersede: flags.includes('supersede-pending'),
          githubCopy: flags.includes('github-copy'),
        },
        deps,
        print,
      )
    }
    case 'keys': {
      if (keysSub === 'list') return listKeys(app, host, deps, print)
      if (keysSub === 'retire') return retireKeys(app, host, parseKeep(options.keep), deps, print)
      throw new Error('keys takes list or retire')
    }
    case 'static-refused': {
      return checkStaticRefused(app, host, deps, print, {plan})
    }
    case 'logins': {
      return checkLogins(app, host, window, options.serial ?? '', deps, print)
    }
    default: {
      return checkExpired(app, host, deps, print, {plan})
    }
  }
}

if (import.meta.main) {
  try {
    process.exitCode = (await main(process.argv.slice(2))) ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
