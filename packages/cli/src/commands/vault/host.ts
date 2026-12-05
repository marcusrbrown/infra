// ─── Vault host validation and resolution ─────────────────────────────────────
//
// This is the CLI-side copy of `apps/vault/src/host.ts` (`packages/` never imports `apps/`); `host.test.ts` pins the
// default name and the validator to that file. The host goes into a URL here and into an ssh argv and a Caddyfile in
// the app, so a value ssh would read as an option (`-oProxyCommand=`) is refused before anything is built from it.

/** A lower-case DNS name with at least two labels. */
const VALID_HOST_RE = /^(?=.{4,253}$)[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

/** The public name of the store. */
export const VAULT_DEFAULT_HOST = 'vault.fro.bot'

/**
 * Validates a candidate VAULT_HOST against a strict DNS-name allowlist.
 *
 * @throws {Error} when empty or not a valid DNS name. The rejected value is never included in the message (it may be
 *   a misdirected secret).
 * @returns The validated host string (unchanged).
 */
export function validateVaultHost(host: string): string {
  if (!host) {
    throw new Error('Invalid VAULT_HOST: value is empty')
  }

  if (!VALID_HOST_RE.test(host) || IPV4_RE.test(host)) {
    throw new Error(
      'Invalid VAULT_HOST: value is not a valid DNS name (lower-case letters, digits, dots and hyphens, at least two labels)',
    )
  }

  return host
}

export interface HostEnv {
  [key: string]: string | undefined
}

/** The store's name: `VAULT_HOST` if set, else the public name. The result is validated. */
export function resolveVaultHost(env: HostEnv): string {
  const configured = env.VAULT_HOST?.trim()
  return validateVaultHost(configured === undefined || configured === '' ? VAULT_DEFAULT_HOST : configured)
}

/** The origin the operator reaches: `https://` plus a validated name. Never plain HTTP. */
export function resolveVaultOrigin(env: HostEnv): string {
  return `https://${resolveVaultHost(env)}`
}
