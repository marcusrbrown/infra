import type {goke} from 'goke'

import {registerAgentPluginSystematic} from './systematic'

export function registerAgentPluginCommands(cli: ReturnType<typeof goke>): void {
  registerAgentPluginSystematic(cli)
}
