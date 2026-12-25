import type {goke} from 'goke'
import type {BackgroundDeps, BackgroundResult} from './background'

import {END_TIMEOUT_MS, endTunnel, findTools, findTunnel, NO_TOOLS} from './background'
import {TUNNEL_PORTS} from './host'

declare const process: {
  exitCode?: number
}

/** Close the tunnel `traces open --background` left running. Needs no sign-in. Nothing open is not an error. */
export async function closeTracesTunnel(deps: BackgroundDeps = {}): Promise<BackgroundResult> {
  const print = deps.print ?? (line => console.log(line))
  const printErr = deps.printErr ?? (line => console.error(line))
  const tools = deps.tools ?? findTools()
  if (tools === undefined) {
    printErr(NO_TOOLS)
    return {exitCode: 1}
  }
  const {pid, others} = findTunnel(tools, deps.ports ?? TUNNEL_PORTS)
  if (pid !== undefined && !(await endTunnel(pid))) {
    printErr(`The tunnel (pid ${pid}) did not exit within ${END_TIMEOUT_MS / 1000} seconds.`)
    return {exitCode: 1}
  }
  print(pid === undefined ? 'No background tunnel is open.' : 'The background tunnel is closed.')
  if (others.length > 0) {
    print(`Left alone, because it does not hold both ports: ssh with the tunnel's tag, pid ${others.join(', ')}.`)
  }
  return {exitCode: 0}
}

export function registerTracesClose(cli: ReturnType<typeof goke>, deps: BackgroundDeps = {}): void {
  cli
    .command('traces close', 'Close the tunnel that `traces open --background` left running. Needs no sign-in.')
    .example('infra traces close')
    .action(async () => {
      try {
        process.exitCode = (await closeTracesTunnel(deps)).exitCode
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
}
