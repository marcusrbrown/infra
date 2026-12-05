import type {goke} from 'goke'

import {registerVaultDeploy} from './deploy'
import {registerVaultStatus} from './status'
import {registerVaultUnseal} from './unseal'

export function registerVaultCommands(cli: ReturnType<typeof goke>): void {
  registerVaultStatus(cli)
  registerVaultDeploy(cli)
  registerVaultUnseal(cli)
}
