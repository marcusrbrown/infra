import type {CertApp, CertHostFlags} from './cert-hosts'

/**
 * Test fixtures for the per-host certificate flags. A test that must not depend on which hosts have been cut over (it
 * must pass whatever `CERT_HOSTS` ships, with or without the test preload) injects these instead of reading
 * `CERT_HOSTS`. Typed as a full record, so a new host type is a compile error here and not a silent gap.
 */

/** Every host on the static path. */
export const NO_CERT_HOSTS: CertHostFlags = {
  gateway: false,
  umami: false,
  dashboard: false,
  cliproxy: false,
  broker: false,
  traces: false,
  vpn: false,
  vault: false,
}

/** Only the named host on a certificate. */
export function certHostsOn(...apps: CertApp[]): CertHostFlags {
  return {...NO_CERT_HOSTS, ...Object.fromEntries(apps.map(app => [app, true]))}
}
