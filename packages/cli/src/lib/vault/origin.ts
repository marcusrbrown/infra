import {validateVaultHost} from '../../commands/vault/host'

/**
 * The vault a credential belongs to. A session in the Keychain and a status token file each record the origin
 * (`https://<host>`) that issued them, and every command compares it with the vault `VAULT_HOST` resolves to before it
 * sends the credential anywhere. A credential is a bearer secret for one vault: sent to another, it is a leak.
 */

const SCHEME = 'https://'

/** `https://` plus a valid vault host name: no port, path, credentials, upper case or IP address. */
export function isVaultOrigin(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.startsWith(SCHEME)) return false
  try {
    validateVaultHost(raw.slice(SCHEME.length))
    return true
  } catch {
    return false
  }
}

export type OriginCheck = {ok: true} | {ok: false; message: string}

/** What the credential is, for the sentence that refuses it. */
export type CredentialKind =
  {kind: 'session'} | {kind: 'status-token'; consumer: string} | {kind: 'service-token'; role: string}

/**
 * Compares the origin a credential was issued by with the vault this run would send it to. The refusal says what to do,
 * and that nothing was sent.
 */
export function checkOrigin(issuedBy: string, destination: string, credential: CredentialKind): OriginCheck {
  if (issuedBy === destination) return {ok: true}
  const where = `was issued by ${issuedBy}, but VAULT_HOST resolves to ${destination}`
  if (credential.kind === 'session') {
    return {ok: false, message: `This session ${where}: log in again, or unset VAULT_HOST. Nothing was sent.`}
  }
  if (credential.kind === 'service-token') {
    return {
      ok: false,
      message: `The ${credential.role} token ${where}: point VAULT_HOST back at ${issuedBy} to use it, or sign in to ${issuedBy} and run \`infra auth status-token revoke --role ${credential.role}\` before issuing one for ${destination}. Nothing was sent.`,
    }
  }
  // `issue --replace` and `revoke --consumer` refuse a file from another vault, so neither is the way out: the token is
  // ended on the vault that issued it.
  return {
    ok: false,
    message: `The ${credential.consumer} status token ${where}: point VAULT_HOST back at ${issuedBy} to use it, or sign in to ${issuedBy} and run \`infra auth status-token revoke --consumer ${credential.consumer}\` before issuing one for ${destination}. Nothing was sent.`,
  }
}
