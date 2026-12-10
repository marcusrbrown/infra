import type {StatusHostType} from '@marcusrbrown/infra-shared/server/status-script'

/**
 * The per-host certificate flag. A host whose flag is off keeps today's static-key path exactly. A host whose flag is on
 * connects with a short-lived certificate from the store and never reads a static key.
 *
 * Every flag ships off. Unit 9 flips a host's flag as part of that host's cutover, once the host trusts the CA and has
 * the `infra-status` account, and deletes this file with the last static-key code path.
 */

export const CERT_APPS = ['gateway', 'umami', 'dashboard', 'cliproxy', 'broker', 'traces', 'vpn', 'vault'] as const
export type CertApp = (typeof CERT_APPS)[number]

export type CertHostFlags = Readonly<Record<CertApp, boolean>>

export const CERT_HOSTS: CertHostFlags = {
  gateway: false,
  umami: false,
  dashboard: false,
  cliproxy: false,
  broker: false,
  traces: false,
  vpn: false,
  vault: true,
}

export function certHostEnabled(app: CertApp, flags: CertHostFlags = CERT_HOSTS): boolean {
  return flags[app]
}

/** The host's existing login user. The operator role signs for that principal only. */
export function loginUserFor(app: CertApp): string {
  return app === 'vpn' ? 'ubuntu' : 'root'
}

/** Which status script the host runs. One host type per app today; kept as a function so a split stays local. */
export function statusHostTypeFor(app: CertApp): StatusHostType {
  return app
}

/** The environment variable each app's deploy reads its host from. */
export const HOST_ENV_VAR: Readonly<Record<CertApp, string>> = {
  gateway: 'GATEWAY_HOST',
  umami: 'UMAMI_DOMAIN',
  dashboard: 'DASHBOARD_DOMAIN',
  cliproxy: 'CLIPROXY_DOMAIN',
  broker: 'BROKER_HOST',
  traces: 'TRACES_HOST',
  vpn: 'VPN_HOST',
  vault: 'VAULT_HOST',
}

/** The one host with a default: the store's public name. */
export const VAULT_DEFAULT_HOST = 'vault.fro.bot'
