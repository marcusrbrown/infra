import type {goke} from 'goke'

import {z} from 'zod'

import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess, type SshAccessDeps} from '../../lib/ssh-identity'
import {hostForCommand} from '../../lib/status-ssh'
import {validateGatewayHost} from './host'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
  stderr: {write: (msg: string) => void}
}

const COMPOSE_PROJECT_DIR = '/opt/gateway/deploy'
const SENSITIVE_WARNING =
  'Warning: Logs may contain Discord tokens, S3 credentials, or user data. Treat output as sensitive; do not capture in shared logs or chat.'

export const VALID_SERVICES = ['gateway', 'workspace', 'mitmproxy'] as const

export type ValidService = (typeof VALID_SERVICES)[number]

// ─── Pure helpers ─────────────────────────────────────────────────────────────

export function validateService(service: string): asserts service is ValidService {
  if (!VALID_SERVICES.includes(service as ValidService)) {
    throw new Error(`Invalid service "${service}". Valid services: ${VALID_SERVICES.join(', ')}`)
  }
}

// ─── Injectable spawn type ────────────────────────────────────────────────────

export type LogsSpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'inherit'; stderr: 'inherit'},
) => {
  exited: Promise<number>
}

export interface StreamLogsOpts {
  host: string
  service: string
  tail: number
  allowCi: boolean
}

export interface StreamLogsResult {
  refused: boolean
  exitCode?: number
}

function defaultLogsSpawn(
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'inherit'; stderr: 'inherit'},
): {exited: Promise<number>} {
  return Bun.spawn(cmd, opts)
}

export async function streamGatewayLogs(
  opts: StreamLogsOpts,
  spawn: LogsSpawnFn = defaultLogsSpawn,
  printOut?: (msg: string) => void,
  printErr?: (msg: string) => void,
  access?: SshAccessDeps,
): Promise<StreamLogsResult> {
  const isCI = process.env.CI === 'true'

  if (isCI && !opts.allowCi) {
    const msg = 'Refusing to stream logs in CI without --allow-ci. Logs may contain sensitive tokens or user data.'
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

  validateGatewayHost(opts.host)

  // The operator tier: with the host's certificate flag on, this is where Touch ID is asked.
  // The host pins come first: with none, nothing is signed and no key is made.
  const knownHostsArgs = buildKnownHostsArgs()
  const opened = await openSshAccess(
    {app: 'gateway', tier: 'operator', command: 'gateway logs', target: opts.service},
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
    `docker compose --project-directory ${COMPOSE_PROJECT_DIR} logs --no-color --tail=${opts.tail} ${opts.service}`,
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

export function registerGatewayLogs(cli: ReturnType<typeof goke>): void {
  cli
    .command('gateway logs [service]', 'Stream logs from a gateway service via SSH and docker compose.')
    .option('--tail [n]', z.number().default(100).describe('Number of log lines to tail from each service.'))
    .option(
      '--allow-ci',
      z
        .boolean()
        .default(false)
        .describe('Allow log streaming in CI environments. Logs may contain sensitive credentials.'),
    )
    .option(
      '--key [key]',
      z
        .string()
        .describe(
          "Environment variable name holding the SSH host. Reads the environment only; without --key the host is GATEWAY_HOST, or the store's when that is unset.",
        ),
    )
    .action(async (service, options) => {
      const targetService = (service as string | undefined) ?? 'gateway'

      try {
        validateService(targetService)
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }

      const resolved = await hostForCommand({
        app: 'gateway',
        label: 'Gateway',
        storeKey: 'GATEWAY_HOST',
        envKeys: ['GATEWAY_HOST'],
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
      const allowCi = options.allowCi === true

      const result = await streamGatewayLogs({host, service: targetService, tail, allowCi})

      if (result.refused) {
        process.exitCode = 1
        return
      }

      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode ?? 1
      }
    })
}
