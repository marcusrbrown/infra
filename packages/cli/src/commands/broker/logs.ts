import type {goke} from 'goke'

import {z} from 'zod'

import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess, type SshAccessDeps} from '../../lib/ssh-identity'
import {hostForCommand} from '../../lib/status-ssh'
import {validateBrokerHost} from './host'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
  stderr: {write: (msg: string) => void}
}

const SENSITIVE_WARNING =
  'Warning: Logs may contain run identities, minted key prefixes, or other sensitive broker information. Treat output as sensitive; do not capture in shared logs or chat.'

// ─── Injectable spawn type ────────────────────────────────────────────────────

export type LogsSpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'inherit'; stderr: 'inherit'},
) => {
  exited: Promise<number>
}

export interface StreamBrokerLogsOpts {
  host: string
  tail: number
  service: string
  allowCi: boolean
}

export interface StreamBrokerLogsResult {
  refused: boolean
  exitCode?: number
}

function defaultLogsSpawn(
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'inherit'; stderr: 'inherit'},
): {exited: Promise<number>} {
  return Bun.spawn(cmd, opts)
}

export async function streamBrokerLogs(
  opts: StreamBrokerLogsOpts,
  spawn: LogsSpawnFn = defaultLogsSpawn,
  printOut?: (msg: string) => void,
  printErr?: (msg: string) => void,
  access?: SshAccessDeps,
): Promise<StreamBrokerLogsResult> {
  const isCI = process.env.CI === 'true'

  if (isCI && !opts.allowCi) {
    const msg = 'Refusing to stream logs in CI without --allow-ci. Logs may contain sensitive broker data.'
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

  validateBrokerHost(opts.host)

  // The operator tier: with the host's certificate flag on, this is where Touch ID is asked.
  // The host pins come first: with none, nothing is signed and no key is made.
  const knownHostsArgs = buildKnownHostsArgs()
  const opened = await openSshAccess(
    {app: 'broker', tier: 'operator', command: 'broker logs', target: opts.service},
    access,
  )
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
    ...ssh.args,
    `${ssh.user}@${opts.host}`,
    `docker compose -f /opt/broker/docker-compose.yaml logs ${opts.service} --no-log-prefix --tail ${opts.tail}`,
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

export function registerBrokerLogs(cli: ReturnType<typeof goke>): void {
  cli
    .command('broker logs', 'Stream credential broker service logs via SSH.')
    .option('--tail [n]', z.number().default(100).describe('Number of log lines to tail.'))
    .option(
      '--service [service]',
      z.string().default('broker').describe('Docker Compose service name to stream logs from.'),
    )
    .option(
      '--allow-ci',
      z
        .boolean()
        .default(false)
        .describe('Allow log streaming in CI environments. Logs may contain sensitive broker data.'),
    )
    .option(
      '--key [key]',
      z
        .string()
        .describe(
          "Environment variable name holding the SSH host. Reads the environment only; without --key the host is BROKER_HOST or BROKER_DOMAIN, or the store's BROKER_DOMAIN when both are unset.",
        ),
    )
    .action(async options => {
      // `config/hosts` holds the broker as BROKER_DOMAIN (apps/vault/config/hosts.json), so that is the field the store
      // fallback asks for. BROKER_HOST is the env name the deploy has always used.
      const resolved = await hostForCommand({
        app: 'broker',
        label: 'Broker',
        storeKey: 'BROKER_DOMAIN',
        envKeys: ['BROKER_HOST', 'BROKER_DOMAIN'],
        key: options.key,
        env: process.env,
      })
      if (!resolved.ok) {
        console.error(resolved.message)
        process.exitCode = 1
        return
      }
      const {host} = resolved

      const tail = typeof options.tail === 'number' ? options.tail : 100
      const service = typeof options.service === 'string' ? options.service : 'broker'
      const allowCi = options.allowCi === true

      const result = await streamBrokerLogs({host, tail, service, allowCi})

      if (result.refused) {
        process.exitCode = 1
        return
      }

      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode ?? 1
      }
    })
}
