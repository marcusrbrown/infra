import type {VaultApi, VaultReply} from './client'

/**
 * How a `revoke-accessor` answer is read, in one place. A revoke is confirmed only by:
 * - a 2xx: the store revoked the token (OpenBao answers 204, or 200 with a warning when it no longer knows the accessor);
 * - a 400 whose errors say "invalid accessor": the store has no such token, so it is already gone.
 *
 * Everything else proves nothing. A 404, any other 400, a 403, a 5xx and a lost connection all leave a token that may
 * still be valid, so a caller that reads one as "revoked" tells the operator something it does not know.
 */

export type RevokeState = 'revoked' | 'gone'

export type RevokeOutcome = {confirmed: true; state: RevokeState} | {confirmed: false}

/** The store's answer for an accessor that does not exist: HTTP 400 with "invalid accessor" in the errors. */
export function isInvalidAccessor(body: unknown): boolean {
  const errors = (body as {errors?: unknown} | null)?.errors
  return Array.isArray(errors) && errors.some(entry => typeof entry === 'string' && entry.includes('invalid accessor'))
}

export function revokeConfirmed(reply: VaultReply): RevokeOutcome {
  if (reply.kind !== 'reply') return {confirmed: false}
  if (reply.status >= 200 && reply.status < 300) return {confirmed: true, state: 'revoked'}
  if (reply.status === 400 && isInvalidAccessor(reply.body)) return {confirmed: true, state: 'gone'}
  return {confirmed: false}
}

/** Revokes one accessor and applies the rule above. */
export async function revokeAccessor(api: VaultApi, accessor: string): Promise<RevokeOutcome> {
  return revokeConfirmed(await api('POST', 'auth/token/revoke-accessor', {accessor}))
}
