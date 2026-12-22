import type {goke} from 'goke'

import {registerLogin} from './login'
import {registerLogout} from './logout'
import {registerReads} from './reads'
import {registerRevokeAll} from './revoke-all'
import {registerAuthStatus} from './status'
import {registerStatusToken} from './status-token'

export function registerAuthCommands(cli: ReturnType<typeof goke>): void {
  registerLogin(cli)
  registerLogout(cli)
  registerRevokeAll(cli)
  registerAuthStatus(cli)
  registerStatusToken(cli)
  registerReads(cli)
}
