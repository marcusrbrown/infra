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
 * BROKER_HOST, TRACES_HOST, VPN_HOST; the vault defaults to its public name).
 *
 * Commands, in cutover order (`docs/runbooks/cert-ssh-cutover.md` has the full sequence)
 *
 *   install-trust      Step 1. Fetches the CA public key from the store's public endpoint and runs the `ssh-ca-trust` script
 *                      on the host, twice. The second run must report UNCHANGED. Static keys stay authorized. Connects with
 *                      the host's current access (the agent while its flag is off; a certificate once it is on).
 *   verify             Step 2. An operator certificate logs in; a status certificate runs only the status script and is
 *                      refused a pty and every forwarding; sshd reports the status account's settings. Needs the flag's
 *                      session (Touch ID once). Paced under the host's `ufw limit 22/tcp`.
 *   rotate-deploy-key  Step 3. Makes a new ed25519 key in a 0700 temp directory, appends its public half to the login
 *                      user's authorized_keys beside the old key, proves the new key logs in, then sets the GitHub
 *                      Environment secret <APP>_SSH_KEY with the private key on stdin of `gh secret set`. The private key is
 *                      in no argv and is never printed; the directory is removed on exit.
 *   keys list          Step 5, before. Lists the login user's authorized_keys fingerprints.
 *   keys retire        Step 5. Keeps exactly the fingerprints named by --keep (repeat the option or comma-separate) and
 *                      removes every other key. It refuses unless the connection is a certificate, every kept fingerprint
 *                      is in the file, and every line is readable; it writes nothing before those checks pass, and keeps
 *                      the old file as authorized_keys.retired-<time>.
 *   static-refused     Step 5, after. With the workstation's own agent and keys, a login is refused (no silent fallback).
 *   expired            Step 5, after. A certificate works, then, once past its expiry, is refused.
 *
 * Remote text, all of it: `sh -s` (`sudo -n sh -s` on a login that is not root) with the ssh-ca-trust script on stdin;
 * `sh -c '<fixed script>'` for the key scripts in this file, with the keep list or the new public key on stdin; `echo
 * INFRA_..._OK` for logins; `status`; and the commands that `verify-cert-ssh.ts` documents for its check steps.
 */

import type {StatusHostType} from '@marcusrbrown/infra-shared/server/status-script'
import {chmodSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {
  ensureCaTrust,
  type CaTrustResult,
  type FetchLike,
  type RemoteRun,
} from '@marcusrbrown/infra-shared/server/ssh-ca-reconcile'

import {CERT_APPS, CERT_HOSTS, loginUserFor, type CertApp} from '../src/lib/cert-hosts'
import {buildKnownHostsArgs, resolveKnownHostsPath} from '../src/lib/known-hosts'
import {NO_MULTIPLEX_ARGS, openSshAccess, type SshAccess, type SshAccessOutcome} from '../src/lib/ssh-identity'
import {
  certIdentity,
  parseArgs,
  planEffectiveSettings,
  planStatus,
  planStatusRestrictions,
  runSteps,
  sshBase,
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

const HOST_ENV: Record<CertApp, string> = {
  gateway: 'GATEWAY_HOST',
  umami: 'UMAMI_DOMAIN',
  dashboard: 'DASHBOARD_DOMAIN',
  cliproxy: 'CLIPROXY_DOMAIN',
  broker: 'BROKER_HOST',
  traces: 'TRACES_HOST',
  vpn: 'VPN_HOST',
  vault: 'VAULT_HOST',
}

const VAULT_DEFAULT = 'vault.fro.bot'
const HOST_SHAPE = /^[a-z\d][a-z\d.-]*$/i

export function parseApp(value: string | undefined): CertApp {
  if (value === undefined || !(CERT_APPS as readonly string[]).includes(value)) {
    throw new Error(`--app must be one of ${CERT_APPS.join(', ')}`)
  }
  return value as CertApp
}

/** A DNS name or IPv4 address that ssh cannot read as an option. */
export function resolveHost(
  app: CertApp,
  override: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const host = (override ?? env[HOST_ENV[app]] ?? (app === 'vault' ? VAULT_DEFAULT : '')).trim()
  if (host === '') throw new Error(`No host: pass --host, or set ${HOST_ENV[app]}`)
  if (!HOST_SHAPE.test(host)) throw new Error('Invalid host: expected a DNS name or an IPv4 address')
  return host
}

export function secretNameFor(app: CertApp): string {
  return `${app.toUpperCase()}_SSH_KEY`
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

/**
 * Appends the public key on stdin unless it is already there. The file's other lines are not changed. By default it takes
 * the same lock as `renderRetireScript`; a rotation holds that lock for its whole length with `renderHoldLockScript`
 * (a second flock from here would find it busy), so it passes `lockHeld` and the append takes none.
 */
export function renderAppendKeyScript(path: string = AUTHORIZED_KEYS, options: {lockHeld?: boolean} = {}): string {
  return String.raw`set -eu
umask 077
f="${keysPath(path)}"
d=$(dirname "$f")
IFS= read -r key || true
printf '%s' "$key" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/]{40,}={0,2}( [ -~]{1,128})?$' || { echo INFRA_DEPLOYKEY_BAD_KEY; exit 1; }
mkdir -p "$d"
chmod 700 "$d"
${options.lockHeld === true ? '' : TAKE_LOCK}
touch "$f"
chmod 600 "$f"
if grep -qxF -- "$key" "$f"; then echo INFRA_DEPLOYKEY_PRESENT; exit 0; fi
if [ -s "$f" ] && [ "$(tail -c 1 "$f" | wc -l)" -eq 0 ]; then printf '\n' >> "$f"; fi
printf '%s\n' "$key" >> "$f"
echo INFRA_DEPLOYKEY_ADDED`
}

/**
 * Takes the authorized_keys lock and holds it until its stdin closes. A rotation runs this on one SSH session for its
 * whole length (the append, the new key's login, the secret), so `keys retire` cannot run in between and remove the new
 * key. There is no marker to go stale: when the rotation ends, or the workstation crashes or loses the connection, sshd
 * closes the session, `cat` sees end of input, and the kernel frees the lock.
 */
export function renderHoldLockScript(path: string = AUTHORIZED_KEYS): string {
  return `set -eu
f="${keysPath(path)}"
d=$(dirname "$f")
mkdir -p "$d"
chmod 700 "$d"
${TAKE_LOCK}
echo INFRA_KEYS_LOCKED
cat > /dev/null`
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

/** A remote command kept running on its own connection: its first line of output, and a way to end it. */
export interface HeldLock {
  /** The first line the command printed, or an empty string if it ended without printing one. */
  acknowledged: Promise<string>
  /** Closes the command's stdin (which ends it) and waits for it to finish. Safe to call twice. */
  release: () => Promise<void>
}

export type HoldFn = (argv: string[], request: {env: Record<string, string>}) => HeldLock

export type Exec = (
  argv: string[],
  request: {stdin?: string | undefined; env: Record<string, string>},
) => Promise<RunResult>

export interface CutoverDeps {
  env?: Record<string, string | undefined>
  /** Runs a process. Default: `Bun.spawn`. */
  exec?: Exec
  /** Opens the SSH identity. Default: `openSshAccess` with the repo flags, or a certificate when forced. */
  open?: (request: OpenRequest) => Promise<SshAccessOutcome>
  fetch?: FetchLike
  /** The pinned host-key arguments. Default: the repo's known_hosts. */
  pinArgs?: () => string[]
  knownHostsFile?: () => string
  sleep?: (ms: number) => Promise<void>
  /** Where the temp directory for a new deploy key goes. Default `/tmp`. */
  tempRoot?: string
  /** Starts a long-lived remote command. Default: `Bun.spawn`. */
  hold?: HoldFn
  /** How long to wait for the held lock to be confirmed. Default 20 seconds. */
  holdAckTimeoutMs?: number
  /** The SHA256 fingerprint of a public key file. Default: `ssh-keygen -lf`. */
  fingerprint?: (publicKeyFile: string) => Promise<string>
  print?: (line: string) => void
}

/** Runs `argv` with a stdin pipe and reads its first output line; `release` closes stdin and waits for it to exit. */
export const defaultHold: HoldFn = (argv, request) => {
  const child = Bun.spawn(argv, {stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: request.env})
  const acknowledged = (async () => {
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    let text = ''
    for (;;) {
      const {done, value} = await reader.read()
      if (value !== undefined) text += decoder.decode(value, {stream: true})
      const newline = text.indexOf('\n')
      if (newline !== -1) return text.slice(0, newline).trim()
      if (done) return text.trim()
    }
  })()
  let released: Promise<void> | undefined
  return {
    acknowledged,
    release: () => {
      released ??= (async () => {
        try {
          await child.stdin.end()
        } catch {
          // The connection may already be gone: then the lock is already free.
        }
        const killer = setTimeout(() => child.kill(), 5000)
        await child.exited
        clearTimeout(killer)
      })()
      return released
    },
  }
}

const defaultExec: Exec = async (argv, request) => {
  const child = Bun.spawn(argv, {
    stdin: request.stdin === undefined ? new Blob(['']) : new Blob([request.stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: request.env,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {exitCode, stdout, stderr}
}

export interface OpenRequest {
  app: CertApp
  tier: 'status' | 'operator'
  command: string
  /** A certificate whatever the host's flag says. */
  forceCertificate: boolean
}

async function defaultOpen(request: OpenRequest): Promise<SshAccessOutcome> {
  const flags = request.forceCertificate ? {...CERT_HOSTS, [request.app]: true} : CERT_HOSTS
  return openSshAccess({app: request.app, tier: request.tier, command: request.command, target: request.app}, {flags})
}

interface Session {
  access: SshAccess
  host: string
  /** The ssh argv for one remote command on this host. */
  argv: (remote: string) => string[]
  run: (remote: string, stdin?: string) => Promise<RunResult>
}

function sshArgvFor(access: SshAccess, host: string, pins: string[], remote: string): string[] {
  return [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    ...pins,
    ...access.args,
    // A certificate connection already carries these; a static one gets them here, so no step rides a master.
    ...(access.mode === 'certificate' ? [] : NO_MULTIPLEX_ARGS),
    `${access.user}@${host}`,
    remote,
  ]
}

async function withSession<T>(
  app: CertApp,
  host: string,
  options: {command: string; forceCertificate: boolean},
  deps: CutoverDeps,
  body: (session: Session) => Promise<T>,
): Promise<T> {
  const opened = await (deps.open ?? defaultOpen)({
    app,
    tier: 'operator',
    command: options.command,
    forceCertificate: options.forceCertificate,
  })
  if (!opened.ok) throw new Error(opened.message)
  const {access} = opened
  if (options.forceCertificate && access.mode !== 'certificate') {
    access.cleanup()
    throw new Error('No certificate was signed (is GITHUB_ACTIONS set?). Nothing was run.')
  }
  try {
    const pins = (deps.pinArgs ?? (() => buildKnownHostsArgs()))()
    const exec = deps.exec ?? defaultExec
    return await body({
      access,
      host,
      argv: remote => sshArgvFor(access, host, pins, remote),
      run: (remote, stdin) => exec(sshArgvFor(access, host, pins, remote), {stdin, env: access.env}),
    })
  } finally {
    access.cleanup()
  }
}

const needsSudo = (app: CertApp): boolean => loginUserFor(app) !== 'root'

// ─── install-trust ────────────────────────────────────────────────────────────

export async function installTrust(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  return withSession(
    app,
    host,
    {command: 'cert-cutover install-trust', forceCertificate: false},
    deps,
    async session => {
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
        print('Nothing was installed: the store gave no CA key. Check `infra vault status`.')
        return false
      }
      const second = await ensureCaTrust(options)
      if (second.status !== 'unchanged') {
        print(`The second run reported ${second.status}, not UNCHANGED: the host is not stable. Do not continue.`)
        return false
      }
      print('PASS the host trusts the CA, and a second run changes nothing.')
      return true
    },
  )
}

// ─── keys ─────────────────────────────────────────────────────────────────────

export async function listKeys(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  return withSession(app, host, {command: 'cert-cutover keys list', forceCertificate: false}, deps, async session => {
    const listing = parseKeysList(await session.run(remoteScript(renderKeysListScript())))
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
    const result = interpretRetire(await session.run(remoteScript(renderRetireScript()), `${keep.join('\n')}\n`))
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
}

export async function rotateDeployKey(
  app: CertApp,
  host: string,
  options: RotateOptions,
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  const exec = deps.exec ?? defaultExec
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

    // One session holds the authorized_keys lock for the whole rotation, so `keys retire` cannot run between the append
    // and the secret and remove the new key. It ends when this block does, or when this process or its connection dies.
    const rotated = await withSession(
      app,
      host,
      {command: 'cert-cutover rotate-deploy-key', forceCertificate: false},
      deps,
      async session => {
        const held = (deps.hold ?? defaultHold)(session.argv(remoteScript(renderHoldLockScript())), {
          env: session.access.env,
        })
        try {
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<string>(resolve => {
            timer = setTimeout(() => resolve(''), deps.holdAckTimeoutMs ?? 20_000)
          })
          const ack = await Promise.race([held.acknowledged, timeout]).finally(() => clearTimeout(timer))
          if (ack === 'INFRA_KEYS_LOCK_BUSY') {
            print(`FAIL ${LOCK_BUSY_MESSAGE} The secret was not changed.`)
            return false
          }
          if (ack !== 'INFRA_KEYS_LOCKED') {
            print(
              `FAIL the host did not confirm the lock on authorized_keys (${ack === '' ? 'no answer' : 'unexpected answer'}). Nothing was changed.`,
            )
            return false
          }

          const added = await session.run(
            remoteScript(renderAppendKeyScript(undefined, {lockHeld: true})),
            `${publicKey}\n`,
          )
          const last = linesOf(added.stdout).at(-1)
          if (added.exitCode !== 0 || (last !== 'INFRA_DEPLOYKEY_ADDED' && last !== 'INFRA_DEPLOYKEY_PRESENT')) {
            print(
              `FAIL the host did not confirm the new public key (exit ${added.exitCode}). The secret was not changed.`,
            )
            return false
          }
          print(`The new public key is in ${session.access.user}'s authorized_keys beside the old one (${last}).`)

          // Prove the new key logs in before anything depends on it.
          const login = await withSession(
            app,
            host,
            {command: 'cert-cutover rotate-deploy-key', forceCertificate: false},
            {
              ...deps,
              open: async () => ({ok: true as const, access: keyAccess(app, keyPath, deps.env ?? process.env)}),
            },
            async keySession => {
              const result = await keySession.run('echo INFRA_DEPLOYKEY_LOGIN_OK')
              return result.exitCode === 0 && linesOf(result.stdout).at(-1) === 'INFRA_DEPLOYKEY_LOGIN_OK'
            },
          )
          if (!login) {
            print(
              'FAIL the new key did not log in. The secret was not changed; the new public key is authorized and unused (`keys retire` removes it).',
            )
            return false
          }

          const secret = secretNameFor(app)
          const privateKey = readFileSync(keyPath, 'utf8')
          const set = await exec(['gh', 'secret', 'set', secret, '--env', app, '--repo', options.repo], {
            stdin: privateKey,
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              HOME: process.env.HOME ?? '/tmp',
              ...(process.env.GH_TOKEN === undefined ? {} : {GH_TOKEN: process.env.GH_TOKEN}),
            },
          })
          if (set.exitCode !== 0) {
            print(
              `FAIL gh could not set ${secret} (exit ${set.exitCode}). The new public key (${fingerprint}) is authorized on the host and nothing uses it: run this again, or remove it with \`keys retire\`.`,
            )
            return false
          }
          print(
            `Set the ${app} Environment secret ${secret} on ${options.repo}. Keep ${fingerprint} in the keep set for \`keys retire\`.`,
          )
          print('PASS')
          return true
        } finally {
          await held.release()
        }
      },
    )
    return rotated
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
export function renderLoginsScript(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    throw new Error('--minutes must be a whole number from 1 to 1440')
  }
  return String.raw`out=$(journalctl -u ssh -u sshd --since "-${minutes} min" --no-pager -o cat 2>/dev/null) || { echo INFRA_LOGINS_NO_JOURNAL; exit 1; }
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

function loginsCommand(app: CertApp, minutes: number): string {
  const command = remoteScript(renderLoginsScript(minutes))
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
  minutes: number,
  serial: string,
  deps: CutoverDeps,
  print: (line: string) => void,
): Promise<boolean> {
  const remote = loginsCommand(app, minutes)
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
    print(`Accepted public-key logins for ${user} in the last ${minutes} minute(s), this command's own left out:`)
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

  const operator = await (deps.open ?? defaultOpen)({
    app,
    tier: 'operator',
    command: 'cert-cutover verify',
    forceCertificate: true,
  })
  if (!operator.ok) throw new Error(operator.message)
  try {
    const status = await (deps.open ?? defaultOpen)({
      app,
      tier: 'status',
      command: 'cert-cutover verify',
      forceCertificate: true,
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

export async function checkStaticRefused(
  app: CertApp,
  host: string,
  deps: CutoverDeps,
  print: (line: string) => void,
  options: {plan?: boolean} = {},
): Promise<boolean> {
  const target = targetOf(app, host, (deps.knownHostsFile ?? resolveKnownHostsPath)())
  // This check proves the workstation's own static access is refused, so unlike every other step it offers what the
  // workstation has: its ssh-agent, its ssh config and its default identity files.
  const env = deps.env ?? process.env
  const agent = env.SSH_AUTH_SOCK
  const exec = deps.exec ?? defaultExec
  const runner = (step: Step): Promise<RunResult> =>
    exec(step.argv, {
      stdin: step.stdin,
      env: {
        PATH: env.PATH ?? '/usr/bin:/bin',
        HOME: env.HOME ?? '/tmp',
        ...(agent === undefined || agent === '' ? {} : {SSH_AUTH_SOCK: agent}),
      },
    })
  print(
    agent === undefined || agent === ''
      ? 'Offering: the user ssh config and default identity files. There is no ssh-agent in this shell, so no agent key is offered: load the workstation keys into an agent first for a full check.'
      : `Offering: the ssh-agent at ${agent}, the user ssh config and the default identity files. A static key in any of them must be refused.`,
  )
  return runSteps([planStaticRefused(target)], runner, print, {plan: options.plan})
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
  const opened = await (deps.open ?? defaultOpen)({
    app,
    tier: 'operator',
    command: 'cert-cutover expired',
    forceCertificate: true,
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
  const host = resolveHost(app, options.host, env)
  const pauseMs = options['pace-ms'] === undefined ? DEFAULT_PACE_MS : Number(options['pace-ms'])
  if (!Number.isInteger(pauseMs) || pauseMs < 0) throw new Error('--pace-ms must be a whole number of milliseconds')

  if (!(COMMANDS as readonly string[]).includes(first))
    throw new Error(`Commands: ${COMMANDS.join(', ')}. See the header of this file.`)

  const minutes = options.minutes === undefined ? 10 : Number(options.minutes)
  if (first === 'logins') {
    renderLoginsScript(minutes)
    if (options.serial === undefined || !/^\d{1,20}$/.test(options.serial)) {
      throw new Error('--serial is required: the serial the local deploy printed (digits only)')
    }
  }

  if (plan && ['install-trust', 'rotate-deploy-key', 'keys', 'logins'].includes(first)) {
    print(`PLAN ${first}${keysSub === '' ? '' : ` ${keysSub}`} on ${app} (${host}): runs nothing.`)
    if (first === 'install-trust') {
      print('  local:  GET https://vault.fro.bot/v1/ssh/public_key (public, no token)')
      print(`  remote: ${needsSudo(app) ? 'sudo -n sh -s' : 'sh -s'}  (stdin: the ssh-ca-trust script, run twice)`)
    } else if (first === 'rotate-deploy-key') {
      print('  local:  ssh-keygen -q -t ed25519 -N "" -f <0700 temp dir>/id')
      print("  remote: sh -c '<fixed script>'  (stdin: the new public key; appends it to authorized_keys)")
      print('  remote: echo INFRA_DEPLOYKEY_LOGIN_OK  (logging in with the new key alone)')
      print(
        `  local:  gh secret set ${secretNameFor(app)} --env ${app} --repo ${options.repo ?? 'marcusrbrown/infra'}  (stdin: the private key)`,
      )
    } else if (first === 'logins') {
      print(`  remote: ${loginsCommand(app, minutes)}  (reads sshd's journal; writes nothing)`)
    } else {
      print(
        `  remote: ${remoteScript('<fixed script>')}  (stdin: ${keysSub === 'retire' ? 'the keep fingerprints' : 'nothing'}; see renderKeysListScript and renderRetireScript)`,
      )
    }
    return true
  }

  switch (first) {
    case 'install-trust': {
      return installTrust(app, host, deps, print)
    }
    case 'verify': {
      return verifyHost(app, host, deps, print, {plan, pauseMs})
    }
    case 'rotate-deploy-key': {
      return rotateDeployKey(app, host, {repo: options.repo ?? 'marcusrbrown/infra'}, deps, print)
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
      return checkLogins(app, host, minutes, options.serial ?? '', deps, print)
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
