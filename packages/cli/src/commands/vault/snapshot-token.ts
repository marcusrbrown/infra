import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SshAccessDeps} from '../../lib/ssh-identity'
import type {ClientDeps} from '../../lib/vault/client'

import {z} from 'zod'

import {createSessionStore} from '../../lib/auth/session-store'
import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess} from '../../lib/ssh-identity'
import {revokeAccessor} from '../../lib/vault/accessors'
import {describeReply, openSession} from '../../lib/vault/client'
import {resolveVaultHost} from './host'

/**
 * `infra vault snapshot-token`: issues the snapshot-only token the host's Raft snapshot timer reads, installs it on the
 * vault host, proves it there, and revokes the token it replaces.
 *
 * - The token is issued through the orphan, non-renewable `snapshot` token role, so it outlives the operator session that
 *   made it. The role's maximum is a ceiling the store never stamps on a token, so this command sends `ttl` and
 *   `explicit_max_ttl` itself and refuses an answer whose lifetime is shorter.
 * - It reaches the host over SSH on stdin, as the accessor line then the token line. The remote script is fixed; the
 *   token is in no argv and no output.
 * - On the host the script writes the token as a curl header file beside the new accessor (root-owned, 0600), reads the
 *   snapshot endpoint with it first, and replaces the installed token only when that read works. A failed install
 *   leaves the old token in place, and this command revokes the new one.
 * - It then starts the snapshot service once, which refreshes the freshness marker.
 *
 * `--address` is the connect address only. The host name stays the pinned one for host-key checks, so a workstation that
 * resolves the name to a forward during a restore can still reach the droplet.
 */

/** Mirrors `VAULT_SNAPSHOT_TOKEN_FILE` and `VAULT_SNAPSHOT_TOKEN_ACCESSOR_FILE` in `apps/vault/src/host.ts` (a test pins them). */
export const SNAPSHOT_TOKEN_PATH = '/opt/vault/snapshot-token'
export const SNAPSHOT_TOKEN_ACCESSOR_PATH = '/opt/vault/snapshot-token.accessor'

const SNAPSHOT_SERVICE = 'vault-raft-snapshot.service'
const LIFETIME_DAYS = 360
const LIFETIME = `${LIFETIME_DAYS * 24}h`
/** A token stamped with less than this is not the lifetime that was asked for. */
const MIN_LIFETIME_SECONDS = (LIFETIME_DAYS - 5) * 86_400
const LOOPBACK = 'http://127.0.0.1:8200'
const INSTALLED = 'INFRA_SNAPSHOT_TOKEN_INSTALLED'

/** One ssh invocation. Injected, so tests run no process. */
export type SshRun = (
  argv: readonly string[],
  request: {stdin: string; env: Record<string, string>},
) => Promise<{exitCode: number | null; stdout: string; stderr: string}>

export interface SnapshotTokenDeps extends ClientDeps {
  ssh?: SshRun | undefined
  /** How ssh is reached. Default: the host's own access (the vault host's certificate flag is off until its cutover). */
  access?: SshAccessDeps | undefined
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

/** Runs on the host. The accessor and the token arrive on stdin, so neither is in this text. */
export const INSTALL_SCRIPT = String.raw`set -eu
umask 077
t=${SNAPSHOT_TOKEN_PATH}
a=${SNAPSHOT_TOKEN_ACCESSOR_PATH}
new="$t.new"
read -r accessor
read -r token
printf '%s' "$accessor" | grep -Eq '^[A-Za-z0-9_-]{8,128}$' || { echo INFRA_SNAPSHOT_BAD_INPUT; exit 64; }
printf '%s' "$token" | grep -Eq '^[A-Za-z0-9._-]{16,512}$' || { echo INFRA_SNAPSHOT_BAD_INPUT; exit 64; }
old=''
if [ -f "$a" ]; then old=$(head -c 128 "$a" | tr -d '\n'); fi
printf 'X-Vault-Token: %s\n' "$token" > "$new"
chmod 0600 "$new"
tmp=$(mktemp /tmp/vault-snapshot-check.XXXXXX)
if curl -fsS --max-time 120 --header "@$new" --output "$tmp" ${LOOPBACK}/v1/sys/storage/raft/snapshot && [ -s "$tmp" ]; then ok=1; else ok=0; fi
rm -f "$tmp"
if [ "$ok" != 1 ]; then rm -f "$new"; echo INFRA_SNAPSHOT_VERIFY_FAILED; exit 1; fi
mv -f "$new" "$t"
printf '%s\n' "$accessor" > "$a.new"
chmod 0600 "$a.new"
mv -f "$a.new" "$a"
echo "INFRA_SNAPSHOT_PREVIOUS $old"
if systemctl start ${SNAPSHOT_SERVICE}; then echo INFRA_SNAPSHOT_RAN; else echo INFRA_SNAPSHOT_RUN_FAILED; fi
echo ${INSTALLED}`

function quote(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`
}

function defaultSsh(): SshRun {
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

function sshArgv(options: {user: string; host: string; address: string | undefined; accessArgs: string[]}): string[] {
  return [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    ...buildKnownHostsArgs(),
    ...options.accessArgs,
    ...(options.address === undefined ? [] : ['-o', `HostName=${options.address}`]),
    `${options.user}@${options.host}`,
    `bash -o pipefail -c ${quote(INSTALL_SCRIPT)}`,
  ]
}

function remoteLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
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
    {...deps, env, session: deps.session ?? createSessionStore()},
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
    const endNew = async (): Promise<string> =>
      (await revokeAccessor(api, accessor)).confirmed
        ? 'The new token was revoked.'
        : `The new token (accessor ${accessor}) could not be revoked and may still be valid: revoke it with \`infra auth revoke-all\`, or by accessor on the vault host's operator session.`

    if (typeof auth.lease_duration !== 'number' || auth.lease_duration < MIN_LIFETIME_SECONDS) {
      return {
        ok: false,
        message: `The new token's lifetime is not about ${LIFETIME_DAYS} days, so the store did not stamp the requested TTL. Nothing was installed. ${await endNew()}`,
      }
    }

    const argv = sshArgv({user: ssh.user, host, address: options.address, accessArgs: ssh.args})
    const outcome = await (deps.ssh ?? defaultSsh())(argv, {stdin: `${accessor}\n${auth.client_token}\n`, env: ssh.env})
    const lines = remoteLines(outcome.stdout)
    if (outcome.exitCode !== 0 || lines.at(-1) !== INSTALLED) {
      const detail = lines.find(line => line.startsWith('INFRA_SNAPSHOT_'))
      return {
        ok: false,
        message: [
          `The token was not installed on the vault host${detail === undefined ? '' : ` (${detail})`}. ${outcome.exitCode === null ? 'The connection ended without an exit status.' : `ssh exited ${outcome.exitCode}.`}`,
          `${await endNew()} The previous token is unchanged.`,
        ].join(' '),
      }
    }

    const previous = lines
      .find(line => line.startsWith('INFRA_SNAPSHOT_PREVIOUS '))
      ?.slice('INFRA_SNAPSHOT_PREVIOUS '.length)
    const ran = lines.includes('INFRA_SNAPSHOT_RAN')
    const expiresAt = new Date((deps.now ?? (() => new Date()))().getTime() + auth.lease_duration * 1000).toISOString()
    const report = [
      `Installed a snapshot token on ${host}.`,
      `  accessor: ${accessor}`,
      `  expires:  ${expiresAt} (not renewable: reissue before then)`,
      `  file:     ${SNAPSHOT_TOKEN_PATH} (root, 0600). The token is on the host only and is never printed.`,
      ran
        ? 'Ran the snapshot service once: a Raft snapshot and a fresh marker are on the volume.'
        : `The token works, but the snapshot service did not complete. Check \`journalctl -u vault-raft-snapshot\` on the host.`,
    ]
    if (previous !== undefined && previous !== '' && previous !== accessor) {
      if ((await revokeAccessor(api, previous)).confirmed) {
        report.push(`Revoked the previous host snapshot token (accessor ${previous}).`)
      } else {
        return {
          ok: false,
          message: `The new token is installed and verified, but the previous one (accessor ${previous}) could not be revoked and may still be valid. Run \`infra auth revoke-all\` or revoke that accessor once the store answers.`,
        }
      }
    }
    return {ok: true, lines: report}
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
      "Issue the snapshot-only token the vault host's Raft snapshot timer reads, install it on the host over SSH stdin (root, 0600), prove it there, run one snapshot, and revoke the token it replaces. Needs the operator session (Touch ID). The token lives on the host only and is never printed. It lasts 360 days and is not renewable: reissue before then, and after every restore or revoke-all.",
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
