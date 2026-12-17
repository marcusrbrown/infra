import type {StatusHostType} from '@marcusrbrown/infra-shared/server/status-script'

/**
 * The per-host certificate flag. A host whose flag is off keeps today's static-key path exactly. A host whose flag is on
 * connects with a short-lived certificate from the store and never reads a static key.
 *
 * All eight flags are on: every host has been cut over, and a host's flag decides whether its workstation commands use
 * store certificates. The flag and the workstation static-key path are deleted after the last host (a follow-up).
 */

export const CERT_APPS = ['gateway', 'umami', 'dashboard', 'cliproxy', 'broker', 'traces', 'vpn', 'vault'] as const
export type CertApp = (typeof CERT_APPS)[number]

/**
 * The apps whose deploy reads its inputs, the SSH key among them, from the secret store in CI (`infra ci exec`): the
 * `deploy-<app>.yaml` workflows that run it. `rotate-deploy-key` writes the store for these and sets the GitHub secret only
 * with `--github-copy`, the rollback window while the GitHub copy still exists. A conventions test keeps this list equal to
 * the workflows that run `ci exec`, so an app joins it in the change that migrates its workflow.
 *
 * `keeweb` is on this list and not on `CERT_APPS`: its host is a Mail-in-a-Box server with no store certificate, so its
 * `deploy-kw` key is a static key the store holds in `keeweb/deploy`, and `rotate-deploy-key` (which signs for a
 * `CertApp`) does not rotate it. The rotation is manual (docs/runbooks/vault.md, "KeeWeb deploy key").
 */
export const STORE_FED_APPS = [
  'umami',
  'vpn',
  'traces',
  'dashboard',
  'broker',
  'cliproxy',
  'gateway',
  'keeweb',
] as const
export type StoreFedApp = (typeof STORE_FED_APPS)[number]

export function isStoreFedApp(app: string): app is StoreFedApp {
  return (STORE_FED_APPS as readonly string[]).includes(app)
}

export type CertHostFlags = Readonly<Record<CertApp, boolean>>

export const CERT_HOSTS: CertHostFlags = {
  gateway: true,
  umami: true,
  dashboard: true,
  cliproxy: true,
  broker: true,
  traces: true,
  vpn: true,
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
