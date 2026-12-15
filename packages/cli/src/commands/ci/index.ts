import type {goke} from 'goke'

import {registerCiExec} from './exec'

export function registerCiCommands(cli: ReturnType<typeof goke>): void {
  registerCiExec(cli)
}
