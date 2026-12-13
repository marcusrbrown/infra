import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SshAccessDeps} from '../../lib/ssh-identity'
import {z} from 'zod'

import {needsHostLookup, resolveStatusHost, vpnEnvValue} from '../../lib/status-ssh'
import {validateVpnHost} from './host'
import {getVpnWgStatus, type SpawnFn} from './shared'

export {getVpnStatusSummary} from './shared'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

// ─── Action (exported for direct testing) ────────────────────────────────────

export async function vpnStatusAction(
  options: {key?: string | undefined},
  ctx: ActionCtx,
  spawn?: SpawnFn,
  access?: SshAccessDeps,
): Promise<void> {
  // Locally the address is the store's `vpn/address`, read with the status token (no prompt). The shell's VPN_HOST is
  // used only under GitHub Actions, or while the host's certificate flag is off. `--key` names an env variable to use
  // instead: the caller's explicit choice.
  const hostEnvKey = options.key ?? 'VPN_HOST'
  const envValue = options.key === undefined ? vpnEnvValue(process.env, access) : process.env[options.key]
  const resolved = await resolveStatusHost('vpn', 'VPN_HOST', envValue, access)
  const host = resolved.host

  if (!host) {
    const fromStore = needsHostLookup({app: 'vpn', envKey: 'VPN_HOST', envValue}, access)
    ctx.console.error(
      resolved.message ??
        (fromStore
          ? 'VPN address not found in the store (vpn/address). Store it with `infra vault inputs set VPN_HOST`, or pass --key <env-name> pointing to a set variable.'
          : `VPN host not set. Export ${hostEnvKey} or pass --key <env-name> pointing to a set variable.`),
    )
    ctx.process.exit(1)
    return
  }

  try {
    validateVpnHost(host)
  } catch (error) {
    ctx.console.error(error instanceof Error ? error.message : String(error))
    ctx.process.exit(1)
    return
  }

  ctx.console.log('VPN status')
  ctx.console.log('')

  const result = await getVpnWgStatus(host, spawn, undefined, access)

  if (!result.ok && !result.wgShow) {
    ctx.console.error(`Error: ${result.error ?? 'Unknown error'}`)
    ctx.process.exit(1)
    return
  }

  const wgShow = result.wgShow

  if (wgShow?.serverPublicKey) {
    ctx.console.log(`Server public key: ${wgShow.serverPublicKey}`)
  }

  ctx.console.log(`Peers: ${wgShow?.peerCount ?? 0}`)
  ctx.console.log('')

  if (result.ok && wgShow?.interfaceUp) {
    ctx.console.log('Status: OK')
  } else {
    ctx.console.log('Status: DEGRADED (WireGuard interface not up)')
    ctx.process.exit(1)
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerVpnStatus(cli: ReturnType<typeof goke>): void {
  cli
    .command('vpn status', 'Show operational health of the VPN box via SSH and wg show.')
    .option(
      '--key [key]',
      z
        .string()
        .describe(
          'Environment variable name holding the SSH host, used instead of the store. When omitted the address comes from the store (vpn/address); under GitHub Actions VPN_HOST.',
        ),
    )
    .action((options, ctx) => vpnStatusAction(options, ctx))
}
