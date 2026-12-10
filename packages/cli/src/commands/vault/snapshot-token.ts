import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SshAccessDeps} from '../../lib/ssh-identity'
import type {ClientDeps} from '../../lib/vault/client'

import {z} from 'zod'

import {sharedSessionStore} from '../../lib/auth/session-store'
import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess} from '../../lib/ssh-identity'
import {revokeAccessor} from '../../lib/vault/accessors'
import {describeReply, openSession} from '../../lib/vault/client'
import {resolveVaultHost} from './host'

/**
 * `infra vault snapshot-token`: issues the snapshot-only token the host's Raft snapshot timer reads, installs it on the
 * vault host, proves it there, revokes the token it replaces and runs one snapshot.
 *
 * - The token is issued through the orphan, non-renewable `snapshot` token role, so it outlives the operator session that
 *   made it. The role's maximum is a ceiling the store never stamps on a token, so this command sends `ttl` and
 *   `explicit_max_ttl` itself and refuses an answer whose lifetime is shorter.
 * - It reaches the host over SSH on stdin, as the accessor line then the token line. The remote scripts are fixed; the
 *   token is in no argv and no output.
 *
 * The protocol is three SSH calls, each with its own sentinel (a result needs exit 0 and the sentinel as its last line):
 * 1. Install. Under a non-blocking lock the host stages the token in a temp file beside the installed one, proves it
 *    against the snapshot endpoint from the staged file, and commits with one rename. The file is the curl header file
 *    and also names the accessor it holds and the one it replaced, so token and accessor are one object. The sentinel is
 *    printed before any snapshot starts.
 * 2. Read-back, only when the install did not confirm itself (a lost response, a refusal, an unrecognised answer). It
 *    waits for the install lock, so an install still running finishes first, then reads the installed accessor. The token
 *    that is not installed is revoked; when the read-back fails or the lock wait times out, nothing is revoked and the
 *    state is reported as unknown.
 * 3. Run. After a confirmed install the previous token is revoked, then one snapshot runs. A failed run exits nonzero
 *    and says the new token is installed.
 *
 * `--address` is the connect address only. The host name stays the pinned one for host-key checks, so a workstation that
 * resolves the name to a forward during a restore can still reach the droplet.
 */

/** Mirrors `VAULT_SNAPSHOT_TOKEN_FILE` in `apps/vault/src/host.ts` (a test pins it). */
export const SNAPSHOT_TOKEN_PATH = '/opt/vault/snapshot-token'

const SNAPSHOT_SERVICE = 'vault-raft-snapshot.service'
const LIFETIME_DAYS = 360
const LIFETIME = `${LIFETIME_DAYS * 24}h`
/** A token stamped with less than this is not the lifetime that was asked for. */
const MIN_LIFETIME_SECONDS = (LIFETIME_DAYS - 5) * 86_400
const LOOPBACK = 'http://127.0.0.1:8200'
const INSTALLED = 'INFRA_SNAPSHOT_TOKEN_INSTALLED'
const READBACK_OK = 'INFRA_SNAPSHOT_READBACK_OK'
/** The install's check of the new token against the snapshot endpoint. */
const VERIFY_TIMEOUT_SECONDS = 120
/** The read-back waits for the install lock longer than an install can take: the check above, the sync and the rename. */
const READBACK_LOCK_WAIT_SECONDS = VERIFY_TIMEOUT_SECONDS + 30
const RAN = 'INFRA_SNAPSHOT_RAN'
const ACCESSOR_SHAPE = /^[\w-]{8,128}$/

/** One ssh invocation. Injected, so tests run no process. */
export type SshRun = (
  argv: readonly string[],
  request: {stdin: string; env: Record<string, string>},
) => Promise<{exitCode: number | null; stdout: string; stderr: string}>

/** Where the scripts work on the host. Overridable only so a test can run them against a temporary directory. */
export interface HostPaths {
  tokenFile: string
  lockFile: string
}

const HOST_PATHS: HostPaths = {tokenFile: SNAPSHOT_TOKEN_PATH, lockFile: '/run/infra-snapshot-token.lock'}

export interface SnapshotTokenDeps extends ClientDeps {
  ssh?: SshRun | undefined
  /** How ssh is reached. Default: the host's own access (the vault host's certificate flag is off until its cutover). */
  access?: SshAccessDeps | undefined
  hostPaths?: HostPaths | undefined
}

export interface SnapshotTokenOptions {
  /** A connect address (IPv4 or DNS name) for the host, when its name does not lead there. */
  address?: string | undefined
}

export type SnapshotTokenResult = {ok: true; lines: string[]} | {ok: false; message: string}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
const DNS_NAME = /^(?=.{4,253}$)[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/

/** An IPv4 address, or a DNS name with a letter in it: a run of digits and dots that is not an address is refused. */
function validAddress(address: string): boolean {
  return IPV4.test(address) || (DNS_NAME.test(address) && !/^[\d.]+$/.test(address))
}

function safeHostPath(path: string): string {
  if (!/^\/[\w./-]+$/.test(path) || path.includes('..')) throw new Error(`Unsafe host path: ${path}`)
  return path
}

/**
 * Runs on the host, as sh (dash included). The accessor and the token arrive on stdin, so neither is in this text.
 * Everything before the final rename leaves the installed token alone; the temp files are removed on any exit the shell
 * can handle, and a run killed outright leaves them for the next run to clear under the lock.
 */
export function renderInstallScript(paths: HostPaths = HOST_PATHS): string {
  return String.raw`set -eu
umask 077
t=${safeHostPath(paths.tokenFile)}
lock=${safeHostPath(paths.lockFile)}
dir=$(dirname "$t")
exec 9>"$lock"
flock -n 9 || { echo INFRA_SNAPSHOT_LOCK_BUSY; exit 75; }
rm -f "$dir"/.snapshot-token.* "$dir"/.snapshot-check.*
accessor=''
token=''
read -r accessor || true
read -r token || true
printf '%s' "$accessor" | grep -Eq '^[A-Za-z0-9_-]{8,128}$' || { echo INFRA_SNAPSHOT_BAD_INPUT; exit 64; }
printf '%s' "$token" | grep -Eq '^[A-Za-z0-9._-]{16,255}$' || { echo INFRA_SNAPSHOT_BAD_INPUT; exit 64; }
previous=''
had=''
if [ -f "$t" ]; then
  had=1
  previous=$(sed -n 's/^X-Infra-Accessor: //p' "$t" | head -n 1)
fi
if [ -n "$previous" ] && ! printf '%s' "$previous" | grep -Eq '^[A-Za-z0-9_-]{8,128}$'; then previous=''; fi
stage=''
check=''
trap 'rm -f "$stage" "$check"' EXIT
trap 'exit 1' HUP INT TERM
stage=$(mktemp "$dir/.snapshot-token.XXXXXX")
check=$(mktemp "$dir/.snapshot-check.XXXXXX")
{
  printf 'X-Vault-Token: %s\n' "$token"
  printf 'X-Infra-Accessor: %s\n' "$accessor"
  if [ -n "$previous" ]; then printf 'X-Infra-Previous-Accessor: %s\n' "$previous"; fi
} > "$stage"
chmod 0600 "$stage"
if curl -fsS --max-time ${VERIFY_TIMEOUT_SECONDS} --header "@$stage" --output "$check" ${LOOPBACK}/v1/sys/storage/raft/snapshot && [ -s "$check" ]; then :; else echo INFRA_SNAPSHOT_VERIFY_FAILED; exit 1; fi
sync
mv -f "$stage" "$t"
if [ -n "$previous" ]; then echo "INFRA_SNAPSHOT_PREVIOUS $previous"; elif [ -n "$had" ]; then echo INFRA_SNAPSHOT_PREVIOUS_UNKNOWN; else echo INFRA_SNAPSHOT_PREVIOUS; fi
echo ${INSTALLED}`
}

/**
 * Prints the installed accessor and the one it replaced, from the installed file's accessor lines only. It takes the
 * install lock first, so an install that is still checking or committing finishes before the file is read; a lock that
 * does not free up in time is reported, never read around. Only the installed path is read: a staged file an install
 * left behind has another name.
 */
export function renderReadbackScript(paths: HostPaths = HOST_PATHS): string {
  return `set -eu
t=${safeHostPath(paths.tokenFile)}
lock=${safeHostPath(paths.lockFile)}
exec 9>"$lock"
flock -w ${READBACK_LOCK_WAIT_SECONDS} 9 || { echo INFRA_SNAPSHOT_READBACK_LOCK_TIMEOUT; exit 75; }
if [ ! -f "$t" ]; then echo INFRA_SNAPSHOT_NONE; echo ${READBACK_OK}; exit 0; fi
acc=$(sed -n 's/^X-Infra-Accessor: //p' "$t" | head -n 1)
prev=$(sed -n 's/^X-Infra-Previous-Accessor: //p' "$t" | head -n 1)
printf '%s' "$acc" | grep -Eq '^[A-Za-z0-9_-]{8,128}$' || { echo INFRA_SNAPSHOT_READBACK_UNREADABLE; exit 1; }
echo "INFRA_SNAPSHOT_ACCESSOR $acc"
if [ -n "$prev" ] && printf '%s' "$prev" | grep -Eq '^[A-Za-z0-9_-]{8,128}$'; then echo "INFRA_SNAPSHOT_PREVIOUS $prev"; fi
echo ${READBACK_OK}`
}

export function renderRunScript(): string {
  return `set -eu
if systemctl start ${SNAPSHOT_SERVICE}; then echo ${RAN}; else echo INFRA_SNAPSHOT_RUN_FAILED; exit 1; fi`
}

export const INSTALL_SCRIPT = renderInstallScript()
export const READBACK_SCRIPT = renderReadbackScript()
export const RUN_SCRIPT = renderRunScript()

function quote(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`
}

export function defaultSsh(): SshRun {
  return async (argv, request) => {
    const proc = Bun.spawn([...argv], {
      env: request.env,
      stdin: new TextEncoder().encode(request.stdin),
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

/** The ssh argv for one script: pinned host keys, strict checking, no prompt, the script as one quoted `bash -c`. */
export function sshArgv(options: {
  user: string
  host: string
  address: string | undefined
  accessArgs: string[]
  script: string
}): string[] {
  return [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    ...buildKnownHostsArgs(),
    // The pinned file is the only host-key source: the system known_hosts files do not count.
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    ...options.accessArgs,
    ...(options.address === undefined
      ? []
      : ['-o', `HostName=${options.address}`, '-o', `HostKeyAlias=${options.host}`]),
    `${options.user}@${options.host}`,
    `bash -o pipefail -c ${quote(options.script)}`,
  ]
}

interface RemoteOutcome {
  /** Exit 0 and the sentinel as the last line: the only success there is. */
  confirmed: (sentinel: string) => boolean
  has: (line: string) => boolean
  /** The text after `prefix` on the first line that starts with it. */
  value: (prefix: string) => string | undefined
  describe: () => string
}

function readRemote(outcome: {exitCode: number | null; stdout: string; stderr: string}): RemoteOutcome {
  const lines = outcome.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  return {
    confirmed: sentinel => outcome.exitCode === 0 && lines.at(-1) === sentinel,
    has: line => lines.includes(line),
    value: prefix => {
      const found = lines.find(line => line.startsWith(prefix))
      return found === undefined || found.length === prefix.length ? undefined : found.slice(prefix.length)
    },
    describe: () => {
      const detail = lines.find(
        line => line.startsWith('INFRA_SNAPSHOT_') && !line.startsWith('INFRA_SNAPSHOT_PREVIOUS'),
      )
      const exit =
        outcome.exitCode === null ? 'the connection ended without an exit status' : `ssh exited ${outcome.exitCode}`
      return detail === undefined ? exit : `${detail}, ${exit}`
    },
  }
}

export async function runSnapshotToken(
  options: SnapshotTokenOptions,
  deps: SnapshotTokenDeps = {},
): Promise<SnapshotTokenResult> {
  const env = deps.env ?? process.env
  let host: string
  try {
    host = resolveVaultHost(env)
  } catch (error) {
    return {ok: false, message: `${error instanceof Error ? error.message : 'Invalid VAULT_HOST'}. Nothing was sent.`}
  }
  if (options.address !== undefined && !validAddress(options.address)) {
    return {ok: false, message: '--address must be an IPv4 address or a lower-case DNS name. Nothing was sent.'}
  }

  const opened = await openSession(
    {tier: 'operator', command: 'vault snapshot-token', target: host},
    {...deps, env, session: deps.session ?? sharedSessionStore()},
  )
  if (!opened.ok) return {ok: false, message: opened.message}
  if (opened.session.kind !== 'store') {
    return {
      ok: false,
      message: '`infra vault snapshot-token` is an operator command and does not run in GitHub Actions.',
    }
  }
  const {api} = opened.session

  // The connection comes first: a host that cannot be reached must not leave a token behind.
  const access = await openSshAccess(
    {app: 'vault', tier: 'operator', command: 'vault snapshot-token', target: host},
    {...deps.access, env: deps.access?.env ?? env},
  )
  if (!access.ok) return {ok: false, message: `${access.message} No token was issued.`}
  const ssh = access.access

  try {
    const created = await api('POST', 'auth/token/create/snapshot', {
      policies: ['snapshot'],
      ttl: LIFETIME,
      explicit_max_ttl: LIFETIME,
      renewable: false,
      no_default_policy: true,
      display_name: 'snapshot-host',
    })
    if (created.kind !== 'reply' || created.status !== 200) {
      return {
        ok: false,
        message: `${describeReply(created, 'operator', 'issue a snapshot token')} Nothing was installed.`,
      }
    }
    const auth = (
      created.body as {auth?: {client_token?: unknown; accessor?: unknown; lease_duration?: unknown}} | null
    )?.auth
    if (typeof auth?.client_token !== 'string' || typeof auth.accessor !== 'string') {
      return {ok: false, message: 'The store answered the issue request without a token. Nothing was installed.'}
    }
    const {accessor} = auth
    const revokeNew = async (): Promise<string> =>
      (await revokeAccessor(api, accessor)).confirmed
        ? 'The new token was revoked.'
        : `The new token (accessor ${accessor}) could not be revoked and may still be valid: revoke it with \`infra auth revoke-all\`, or by accessor on the vault host's operator session.`

    if (typeof auth.lease_duration !== 'number' || auth.lease_duration < MIN_LIFETIME_SECONDS) {
      return {
        ok: false,
        message: `The new token's lifetime is not about ${LIFETIME_DAYS} days, so the store did not stamp the requested TTL. Nothing was installed. ${await revokeNew()}`,
      }
    }

    const sshRun = deps.ssh ?? defaultSsh()
    const remote = async (script: string, stdin: string): Promise<RemoteOutcome> => {
      const argv = sshArgv({user: ssh.user, host, address: options.address, accessArgs: ssh.args, script})
      try {
        return readRemote(await sshRun(argv, {stdin, env: ssh.env}))
      } catch (error) {
        return readRemote({exitCode: null, stdout: '', stderr: error instanceof Error ? error.message : String(error)})
      }
    }
    const paths = deps.hostPaths ?? HOST_PATHS

    // 1. Install. The accessor and the token go on stdin of this call only.
    const install = await remote(renderInstallScript(paths), `${accessor}\n${auth.client_token}\n`)
    let previous: string | undefined
    let recovered = false
    if (install.confirmed(INSTALLED)) {
      previous = install.value('INFRA_SNAPSHOT_PREVIOUS ')
    } else {
      // 2. The install did not confirm itself, and the commit may still have happened. Ask the host.
      const installDetail = install.describe()
      const readback = await remote(renderReadbackScript(paths), '')
      if (!readback.confirmed(READBACK_OK)) {
        return {
          ok: false,
          message: [
            `Which snapshot token is installed on ${host} could not be confirmed (install: ${installDetail}; read-back: ${readback.describe()}). Nothing was revoked.`,
            `The new token (accessor ${accessor}) may be installed, and the previous token may still be valid.`,
            `Run \`infra vault snapshot-token\` again: it installs a fresh token and revokes the one it finds. To see which accessor is installed first, run on the host: grep '^X-Infra' ${SNAPSHOT_TOKEN_PATH} (it prints accessors only, never the token).`,
            `If the new token is not the installed one, revoke accessor ${accessor} (\`infra auth revoke-all\` covers it).`,
          ].join(' '),
        }
      }
      const installed = readback.value('INFRA_SNAPSHOT_ACCESSOR ')
      if (installed === undefined && !readback.has('INFRA_SNAPSHOT_NONE')) {
        return {
          ok: false,
          message: `Which snapshot token is installed on ${host} could not be confirmed (install: ${installDetail}; the read-back named no accessor). Nothing was revoked. The new token (accessor ${accessor}) may be installed, and the previous token may still be valid. Run \`infra vault snapshot-token\` again, or check the host with: grep '^X-Infra' ${SNAPSHOT_TOKEN_PATH}`,
        }
      }
      if (installed !== accessor) {
        const state =
          installed === undefined
            ? 'no token is installed'
            : `the previous token (accessor ${installed}) is still installed`
        return {
          ok: false,
          message: `The token was not installed on the vault host (${installDetail}); ${state}. ${await revokeNew()}`,
        }
      }
      recovered = true
      previous = readback.value('INFRA_SNAPSHOT_PREVIOUS ')
    }

    // The new token is installed. The old one goes only now.
    const problems: string[] = []
    const head = [
      `Installed a snapshot token on ${host}.`,
      `  accessor: ${accessor}`,
      `  expires:  ${new Date((deps.now ?? (() => new Date()))().getTime() + auth.lease_duration * 1000).toISOString()} (not renewable: reissue before then)`,
      `  file:     ${SNAPSHOT_TOKEN_PATH} (root, 0600). The token is on the host only and is never printed.`,
    ]
    const notes: string[] = []
    if (recovered) notes.push('The install response was lost; a read-back confirmed the new token is installed.')
    if (previous === undefined || previous === accessor) {
      if (install.has('INFRA_SNAPSHOT_PREVIOUS_UNKNOWN')) {
        problems.push(
          'A previous token was installed but its accessor is unknown, so it was not revoked and may still be valid: run `infra auth revoke-all`.',
        )
      }
    } else if (!ACCESSOR_SHAPE.test(previous)) {
      problems.push(
        'The host named a previous token in a shape the store never issues, so nothing was revoked for it. A previous token may still be valid: run `infra auth revoke-all`.',
      )
    } else if ((await revokeAccessor(api, previous)).confirmed) {
      notes.push(`Revoked the previous host snapshot token (accessor ${previous}).`)
    } else {
      problems.push(
        `The previous token (accessor ${previous}) could not be revoked and may still be valid. Run \`infra auth revoke-all\` or revoke that accessor once the store answers.`,
      )
    }

    // 3. The first snapshot, separate from the install.
    const run = await remote(RUN_SCRIPT, '')
    if (run.confirmed(RAN)) {
      notes.push('Ran the snapshot service once: a Raft snapshot and a fresh marker are on the volume.')
    } else {
      problems.push(
        `The first snapshot run failed (${run.describe()}). Check \`journalctl -u vault-raft-snapshot\` on the host.`,
      )
    }

    if (problems.length === 0) return {ok: true, lines: [...head, ...notes]}
    return {
      ok: false,
      message: [`The new token IS installed on ${host} (accessor ${accessor}).`, ...notes, ...problems].join('\n'),
    }
  } finally {
    ssh.cleanup()
  }
}

export async function snapshotTokenAction(
  options: SnapshotTokenOptions,
  ctx: ActionCtx,
  deps: SnapshotTokenDeps = {},
): Promise<void> {
  const result = await runSnapshotToken(options, deps)
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  for (const line of result.lines) ctx.console.log(line)
}

export function registerVaultSnapshotToken(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault snapshot-token',
      "Issue the snapshot-only token the vault host's Raft snapshot timer reads, install it on the host over SSH stdin (root, 0600), prove it there, revoke the token it replaces once the install is confirmed, and run one snapshot (a failed run exits nonzero, with the new token installed). Needs the operator session (Touch ID). The token lives on the host only and is never printed. It lasts 360 days and is not renewable: reissue before then, and after every restore or revoke-all.",
    )
    .option(
      '--address [address]',
      z
        .string()
        .describe(
          'Connect to this IPv4 address or DNS name instead of the name VAULT_HOST resolves to. Host keys are still checked against the pinned name.',
        ),
    )
    .example('infra vault snapshot-token')
    .example('# During a restore, when vault.fro.bot resolves to a local forward')
    .example('infra vault snapshot-token --address 203.0.113.10')
    .action((options, ctx) => snapshotTokenAction({address: options.address}, ctx))
}
