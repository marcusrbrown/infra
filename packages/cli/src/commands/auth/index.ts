import type {goke} from 'goke'

import {registerLogin} from './login'
import {registerLogout} from './logout'
import {registerReads} from './reads'
import {registerRevokeAll} from './revoke-all'
import {registerStatusToken} from './status-token'

export function registerAuthCommands(cli: ReturnType<typeof goke>): void {
  registerLogin(cli)
  registerLogout(cli)
  registerRevokeAll(cli)
  registerStatusToken(cli)
  registerReads(cli)
}
