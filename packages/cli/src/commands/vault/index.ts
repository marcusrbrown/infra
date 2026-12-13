import type {goke} from 'goke'

import {registerVaultConfigure} from './configure'
import {registerVaultDeploy} from './deploy'
import {registerVaultInputs} from './inputs'
import {registerVaultInputsRecover} from './recover'
import {registerVaultSnapshotToken} from './snapshot-token'
import {registerVaultStatus} from './status'
import {registerVaultUnseal} from './unseal'

export function registerVaultCommands(cli: ReturnType<typeof goke>): void {
  registerVaultStatus(cli)
  registerVaultDeploy(cli)
  registerVaultUnseal(cli)
  registerVaultConfigure(cli)
  registerVaultSnapshotToken(cli)
  registerVaultInputs(cli)
  registerVaultInputsRecover(cli)
}
