import type {goke} from 'goke'

import {z} from 'zod'

import {CERT_HOSTS, certHostEnabled, type CertHostFlags} from '../../lib/cert-hosts'
import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess, type SshAccessDeps} from '../../lib/ssh-identity'
import {dailyInput, type DailyInputDeps} from '../../lib/vault/daily-input'
import {validateVpnHost} from './host'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
  stderr: {write: (msg: string) => void}
}

const SENSITIVE_WARNING =
  'Warning: Logs may contain peer IP addresses, handshake data, or other sensitive VPN information. Treat output as sensitive; do not capture in shared logs or chat.'

// ─── Host resolution ──────────────────────────────────────────────────────────

/**
 * The VPN address for `vpn logs`, an operator-tier command. Locally it comes from the store's `vpn/address` through the
 * operator session (the one Touch ID the command's SSH certificate shares), never from the shell's `VPN_HOST` or a
 * `.env`. Under GitHub Actions, or while the vpn flag is off, the environment is the source, as before. `--key` names an
 * env variable to use instead: the caller's explicit choice.
 */
export async function resolveVpnLogsHost(
  keyOption: string | undefined,
  deps: DailyInputDeps & {flags?: CertHostFlags | undefined} = {},
): Promise<string | undefined> {
  const env = deps.env ?? process.env
  if (keyOption !== undefined) return env[keyOption]
  if (!certHostEnabled('vpn', deps.flags ?? CERT_HOSTS)) return env.VPN_HOST
  return dailyInput({name: 'VPN_HOST', inputs: 'daily:vpn', command: 'vpn logs'}, deps)
}

// ─── Injectable spawn type ────────────────────────────────────────────────────

export type LogsSpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'inherit'; stderr: 'inherit'},
) => {
  exited: Promise<number>
}

export interface StreamVpnLogsOpts {
  host: string
  tail: number
  allowCi: boolean
}

export interface StreamVpnLogsResult {
  refused: boolean
  exitCode?: number
}

function defaultLogsSpawn(
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'inherit'; stderr: 'inherit'},
): {exited: Promise<number>} {
  return Bun.spawn(cmd, opts)
}

export async function streamVpnLogs(
  opts: StreamVpnLogsOpts,
  spawn: LogsSpawnFn = defaultLogsSpawn,
  printOut?: (msg: string) => void,
  printErr?: (msg: string) => void,
  access?: SshAccessDeps,
): Promise<StreamVpnLogsResult> {
  const isCI = process.env.CI === 'true'

  if (isCI && !opts.allowCi) {
    const msg = 'Refusing to stream logs in CI without --allow-ci. Logs may contain sensitive VPN data.'
    if (printOut) {
      printOut(msg)
    } else {
      console.log(msg)
    }

    return {refused: true}
  }

  // Warn on every run — logs are sensitive regardless of context
  if (printErr) {
    printErr(SENSITIVE_WARNING)
  } else {
    console.error(SENSITIVE_WARNING)
  }

  validateVpnHost(opts.host)

  // The operator tier: with the host's certificate flag on, this is where Touch ID is asked.
  // The host pins come first: with none, nothing is signed and no key is made.
  const knownHostsArgs = buildKnownHostsArgs()
  const opened = await openSshAccess({app: 'vpn', tier: 'operator', command: 'vpn logs', target: opts.host}, access)
  if (!opened.ok) {
    if (printErr) {
      printErr(opened.message)
    } else {
      console.error(opened.message)
    }

    return {refused: true}
  }
  const ssh = opened.access

  const sshCmd = [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    ...knownHostsArgs,
    // A certificate connection trusts the repo pin alone: the system known_hosts files do not count.
    ...(ssh.mode === 'certificate' ? ['-o', 'GlobalKnownHostsFile=/dev/null'] : []),
    ...ssh.args,
    `${ssh.user}@${opts.host}`,
    `sudo journalctl -u wg-quick@wg0 --no-pager -n ${opts.tail}`,
  ]

  let exitCode: number
  try {
    const child = spawn(sshCmd, {env: ssh.env, stdout: 'inherit', stderr: 'inherit'})
    exitCode = await child.exited
  } finally {
    ssh.cleanup()
  }

  return {refused: false, exitCode}
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerVpnLogs(cli: ReturnType<typeof goke>): void {
  cli
    .command('vpn logs', 'Stream WireGuard VPN logs via SSH and journalctl.')
    .option('--tail [n]', z.number().default(100).describe('Number of log lines to tail.'))
    .option(
      '--allow-ci',
      z
        .boolean()
        .default(false)
        .describe('Allow log streaming in CI environments. Logs may contain sensitive VPN data.'),
    )
    .option(
      '--key [key]',
      z
        .string()
        .describe(
          'Environment variable name holding the SSH host, used instead of the store. When omitted the address comes from the store (vpn/address); under GitHub Actions VPN_HOST.',
        ),
    )
    .action(async options => {
      let host: string | undefined
      try {
        host = await resolveVpnLogsHost(options.key, {mcp: cli.matchedCommandName === 'mcp'})
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }

      if (!host) {
        console.error(
          options.key === undefined
            ? 'VPN address not found in the store (vpn/address). Store it with `infra vault inputs set VPN_HOST`, or pass --key <env-name> pointing to a set variable.'
            : `VPN host not set. Export ${options.key} or pass --key <env-name> pointing to a set variable.`,
        )
        process.exitCode = 1
        return
      }

      const tail = typeof options.tail === 'number' ? options.tail : 100
      const allowCi = options.allowCi === true

      const result = await streamVpnLogs({host, tail, allowCi})

      if (result.refused) {
        process.exitCode = 1
        return
      }

      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode ?? 1
      }
    })
}
