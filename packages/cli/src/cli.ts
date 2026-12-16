#!/usr/bin/env bun

import {goke} from 'goke'
import pkg from '../package.json' with {type: 'json'}
import {registerAgentCommands} from './commands/agent'
import {registerAuthCommands} from './commands/auth'
import {registerBrokerCommands} from './commands/broker'
import {registerCiCommands} from './commands/ci'
import {registerCliproxyCommands} from './commands/cliproxy'
import {registerDashboardCommands} from './commands/dashboard'
import {registerGatewayCommands} from './commands/gateway'
import {registerKeewebCommands} from './commands/keeweb'
import {registerMcp} from './commands/mcp'
import {registerMcpLaunch} from './commands/mcp-launch'
import {registerRun} from './commands/run'
import {registerSsh} from './commands/ssh'
import {registerStatus} from './commands/status'
import {registerTracesCommands} from './commands/traces'
import {registerUmamiCommands} from './commands/umami'
import {registerVaultCommands} from './commands/vault'
import {registerVpnCommands} from './commands/vpn'

declare const process: {
  argv: string[]
  exit: (code?: number) => never
}

const cli = goke('infra')

cli.option('--verbose', 'Enable verbose output for all commands')

registerKeewebCommands(cli)
registerAgentCommands(cli)
registerAuthCommands(cli)
registerCiCommands(cli)
registerCliproxyCommands(cli)
registerBrokerCommands(cli)
registerGatewayCommands(cli)
registerUmamiCommands(cli)
registerDashboardCommands(cli)
registerVpnCommands(cli)
registerTracesCommands(cli)
registerVaultCommands(cli)
registerRun(cli)
registerSsh(cli)
registerStatus(cli)
registerMcp(cli)
registerMcpLaunch(cli)

cli.help()
cli.version(pkg.version)

try {
  cli.parse(process.argv, {run: false})
  await cli.runMatchedCommand()
} catch (error) {
  if (error instanceof Error) {
    console.error(error.message)
  }
  process.exit(1)
}
