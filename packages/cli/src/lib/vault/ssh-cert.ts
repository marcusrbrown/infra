import type {VaultReply} from './client'

/**
 * Asks the store to sign a public key. Key generation, the temp directory and the ssh arguments belong to the SSH
 * identity seam; this is the one store call.
 *
 * The request carries the public key and nothing else. The status policy denies `ttl`, `key_id`, `valid_principals`,
 * `extensions` and `critical_options`, and the operator role fixes its own principal, extensions and 5-minute lifetime,
 * so a parameter here could only get the request refused.
 */

export type CertRole = 'operator' | 'status'

/** One ed25519 public key line: type, base64 body and an optional comment. */
const PUBLIC_KEY = /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA[A-Za-z\d+/]{44}(?: [\u0020-\u007E]{1,128})?$/
const ED25519_CERT_PREFIX = 'ssh-ed25519-cert-v01@openssh.com '

export type SignFailure = 'invalid-key' | 'denied' | 'unreachable' | 'unexpected'

export type SignResult = {ok: true; certificate: string} | {ok: false; reason: SignFailure}

type SignApi = (method: 'POST', path: string, body?: unknown) => Promise<VaultReply>

export async function signCertificate(api: SignApi, role: CertRole, publicKey: string): Promise<SignResult> {
  if (!PUBLIC_KEY.test(publicKey)) return {ok: false, reason: 'invalid-key'}
  const reply = await api('POST', `ssh/sign/${role}`, {public_key: publicKey})
  if (reply.kind === 'unreachable') return {ok: false, reason: 'unreachable'}
  if (reply.status === 403) return {ok: false, reason: 'denied'}
  if (reply.status !== 200) return {ok: false, reason: 'unexpected'}
  const signed = (reply.body as {data?: {signed_key?: unknown}} | null)?.data?.signed_key
  if (typeof signed !== 'string' || !signed.startsWith(ED25519_CERT_PREFIX)) return {ok: false, reason: 'unexpected'}
  return {ok: true, certificate: `${signed.trim()}\n`}
}
