/**
 * `infra traces open|close …` as its own process, for the tests that need one: the real command registration and option
 * parsing, against a test world from `TUNNEL_TEST_WORLD`. The store is the only fake; `ssh` is the real one.
 */
import type {TunnelWorld} from './local-sshd'

import {goke} from 'goke'

import {registerTracesClose} from '../close'
import {registerTracesOpen} from '../open'
import {worldDeps} from './local-sshd'

declare const process: {
  env: Record<string, string | undefined>
  argv: string[]
  on: (event: 'exit', listener: () => void) => void
}

const world = JSON.parse(process.env.TUNNEL_TEST_WORLD ?? '') as TunnelWorld
const {deps, fixture} = worldDeps(world)
// The command's own output goes to this process's streams, as it does for an operator.
deps.print = line => console.log(line)
deps.printErr = line => console.error(line)
process.on('exit', () => fixture.dispose())

const cli = goke('infra')
registerTracesOpen(cli, deps)
registerTracesClose(cli, deps)
cli.help()
cli.parse(['bun', 'infra', ...process.argv.slice(2)])
