import type {goke} from 'goke'
import type {SshAccessDeps} from '../../lib/ssh-identity'
import type {BackgroundDeps} from './background'
import type {SpawnFn} from './remote'

import {z} from 'zod'

import {openTracesTunnelInBackground} from './background'
import {resolveTracesHost, TUNNEL_PORTS, tunnelUrls} from './host'
import {prepareTunnelArgv, runAttached} from './remote'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

/**
 * The two local URLs the tunnel serves. The local ports must equal the host's: Langfuse's configured URL is
 * `http://localhost:3000` and Grafana's root URL is `http://localhost:3001`, so a different local port breaks
 * sign-in redirects.
 */
export const TUNNEL_URLS = tunnelUrls(TUNNEL_PORTS)

export interface OpenResult {
  exitCode: number
}

/**
 * Open the SSH tunnel to Langfuse and Grafana and keep it open until it is closed (Ctrl-C). Only the two
 * loopback ports are forwarded; no command runs on the host. Langfuse and Grafana have no public hostname.
 */
export async function openTracesTunnel(
  host: string,
  spawn?: SpawnFn,
  print: (line: string) => void = line => console.log(line),
  access?: SshAccessDeps,
  printErr: (line: string) => void = line => console.error(line),
): Promise<OpenResult> {
  // Validates the host before anything is printed or spawned. The tunnel needs the operator certificate, whose
  // extensions include `permit-port-forwarding`; with the host's flag on, this is where Touch ID is asked.
  const prepared = await prepareTunnelArgv(host, TUNNEL_PORTS, {command: 'traces open', access})
  if (!prepared.ok) {
    printErr(prepared.message)
    return {exitCode: 1}
  }
  const {argv} = prepared

  print(`Langfuse: ${TUNNEL_URLS.langfuse}`)
  print(`Grafana:  ${TUNNEL_URLS.grafana}`)
  print('Tunnel open. Press Ctrl-C to close it.')

  const exitCode = await runAttached(argv, spawn)
  return {exitCode}
}

export function registerTracesOpen(cli: ReturnType<typeof goke>, deps: BackgroundDeps = {}): void {
  cli
    .command(
      'traces open',
      'Open an SSH tunnel to Langfuse (localhost:3000) and Grafana (localhost:3001). Neither has a public hostname.',
    )
    .option(
      '--key [key]',
      z
        .string()
        .optional()
        .describe('Environment variable name holding the SSH host. Falls back to TRACES_HOST, then traces.fro.bot.'),
    )
    .option(
      '--background',
      'Keep the tunnel open in the background: return to the prompt once both ports forward. Closing the terminal does not close it.',
    )
    // A second option, not an alias: goke types an option with two long names as neither.
    .option('--bg', 'Short for --background.')
    .example('# Forward Langfuse and Grafana to localhost until Ctrl-C')
    .example('infra traces open')
    .example('# The same tunnel in the background, then close it')
    .example('infra traces open --bg')
    .example('infra traces close')
    .action(async options => {
      try {
        const background = options.background === true || options.bg === true
        const host = resolveTracesHost(process.env, options.key)
        if (background) {
          process.exitCode = (await openTracesTunnelInBackground(host, deps)).exitCode
          return
        }
        const result = await openTracesTunnel(host)
        if (result.exitCode !== 0) {
          console.error(
            `The tunnel closed with exit code ${result.exitCode}. A local port in use, or a host key mismatch, are the usual causes.`,
          )
          process.exitCode = result.exitCode
        }
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
}
