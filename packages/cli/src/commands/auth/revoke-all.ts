import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {ClientDeps} from '../../lib/vault/client'

import {createSessionStore} from '../../lib/auth/session-store'
import {describeReply, openSession} from '../../lib/vault/client'

/**
 * `infra auth revoke-all`: end every token the store has issued, with the operator's own last.
 *
 * 1. Look up the caller's accessor, so the sweep can skip it.
 * 2. Revoke every other accessor the caller can list: each status token, the host snapshot token and any other token.
 *    One failure stops here, with the session still alive, so the run can be repeated.
 * 3. Revoke the `auth/oidc` prefix. That revokes the caller's own token too, so it is the last step.
 * 4. Confirm the caller's token is dead, and revoke it directly if the prefix did not cover it.
 * 5. Clear the Keychain item.
 *
 * A recovered root token is not part of this: it revokes itself (see the vault runbook).
 */

const OIDC_PREFIX = 'sys/leases/revoke-prefix/auth/oidc'

export type RevokeAllResult = {ok: true; message: string} | {ok: false; message: string}

export type RevokeAllDeps = ClientDeps

function accessorsOf(body: unknown): string[] | undefined {
  const keys = (body as {data?: {keys?: unknown}} | null)?.data?.keys
  return Array.isArray(keys) && keys.every(key => typeof key === 'string') ? (keys as string[]) : undefined
}

export async function runRevokeAll(deps: RevokeAllDeps = {}): Promise<RevokeAllResult> {
  const store = deps.session ?? createSessionStore()
  const opened = await openSession(
    {tier: 'operator', command: 'auth revoke-all', renew: false},
    {...deps, session: store},
  )
  if (!opened.ok) return {ok: false, message: opened.message}
  if (opened.session.kind !== 'store') {
    return {ok: false, message: '`infra auth revoke-all` is an operator command and does not run in GitHub Actions.'}
  }
  const {api} = opened.session

  const self = await api('GET', 'auth/token/lookup-self')
  const own =
    self.kind === 'reply' && self.status === 200
      ? (self.body as {data?: {accessor?: unknown}} | null)?.data?.accessor
      : undefined
  if (typeof own !== 'string') {
    return {ok: false, message: `${describeReply(self, 'operator', 'identify this session')} Nothing was revoked.`}
  }

  const listed = await api('LIST', 'auth/token/accessors')
  const accessors = listed.kind === 'reply' && listed.status === 200 ? accessorsOf(listed.body) : undefined
  if (accessors === undefined) {
    return {ok: false, message: `${describeReply(listed, 'operator', 'list the token accessors')} Nothing was revoked.`}
  }

  const others = accessors.filter(accessor => accessor !== own)
  let failed = 0
  for (const accessor of others) {
    const reply = await api('POST', 'auth/token/revoke-accessor', {accessor})
    if (reply.kind !== 'reply' || (reply.status !== 204 && reply.status !== 200)) failed += 1
  }
  if (failed > 0) {
    return {
      ok: false,
      message: `${failed} of ${others.length} other tokens could not be revoked. Your session is still valid and nothing else was changed: run \`infra auth revoke-all\` again.`,
    }
  }

  const prefix = await api('POST', OIDC_PREFIX)
  if (prefix.kind !== 'reply' || (prefix.status !== 204 && prefix.status !== 200)) {
    return {
      ok: false,
      message: `The other tokens were revoked, but the ${OIDC_PREFIX} revoke failed. ${describeReply(prefix, 'operator', 'revoke the OIDC prefix')} Your session is still valid: run \`infra auth revoke-all\` again.`,
    }
  }

  // The prefix covers every token the OIDC mount issued, so the caller's own is normally dead now.
  const after = await api('GET', 'auth/token/lookup-self')
  let ownState = 'revoked with the OIDC prefix'
  if (after.kind === 'reply' && after.status === 200) {
    const direct = await api('POST', 'auth/token/revoke-self')
    ownState =
      direct.kind === 'reply' && (direct.status === 204 || direct.status === 200)
        ? 'revoked directly (the OIDC prefix did not cover it)'
        : 'NOT confirmed revoked'
  } else if (after.kind === 'unreachable') {
    ownState = 'not confirmed revoked (the store stopped answering)'
  }

  const cleared = await store.clear()
  const clearedText = cleared.ok
    ? 'The Keychain item is cleared.'
    : `${cleared.failure.message} The Keychain item was not cleared.`
  return {
    ok: cleared.ok && !ownState.startsWith('NOT'),
    message: [
      `Revoked ${others.length} other ${others.length === 1 ? 'token' : 'tokens'} (every status token and the host snapshot token included), then the ${OIDC_PREFIX.replace('sys/leases/revoke-prefix/', '')} prefix. This session's token: ${ownState}. ${clearedText}`,
      'The host snapshot token is revoked too: reissue it before the next scheduled snapshot (see the vault runbook).',
      'A root token is not covered by this: a recovered root token revokes itself.',
    ].join('\n'),
  }
}

export async function revokeAllAction(
  _options: Record<string, never>,
  ctx: ActionCtx,
  deps: RevokeAllDeps = {},
): Promise<void> {
  const result = await runRevokeAll(deps)
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  ctx.console.log(result.message)
}

export function registerRevokeAll(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'auth revoke-all',
      'End every token in the store: all other accessors (status tokens, the host snapshot token, any other token), then the auth/oidc prefix, which ends this session last. Takes a Touch ID prompt. Stops with the session intact if any other token cannot be revoked. Use after a suspected compromise or a restore.',
    )
    .example('infra auth revoke-all')
    .action((_options, ctx) => revokeAllAction({}, ctx))
}
