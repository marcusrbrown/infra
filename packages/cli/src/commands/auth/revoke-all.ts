import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {ClientDeps, VaultApi} from '../../lib/vault/client'

import {sharedSessionStore} from '../../lib/auth/session-store'
import {revokeAccessor} from '../../lib/vault/accessors'
import {describeReply, openSession} from '../../lib/vault/client'

/**
 * `infra auth revoke-all`: end every token the store has issued, with the operator's own last.
 *
 * 1. Look up the caller's accessor, so the sweep can skip it.
 * 2. Revoke every other accessor the caller can list: each status token, the Discord launcher token, the host snapshot
 *    token and any other token.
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
  const store = deps.session ?? sharedSessionStore()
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

  const revoked = await sweep(
    api,
    accessors.filter(accessor => accessor !== own),
  )
  if (revoked.failed > 0) {
    return {
      ok: false,
      message: `${revoked.failed} of ${revoked.total} other tokens could not be revoked. Your session is still valid and nothing else was changed: run \`infra auth revoke-all\` again.`,
    }
  }

  // A token can be issued while the sweep runs (another operator command, a status-token issue). Look once more, so
  // anything that appeared since the first list goes before the caller does.
  const seen = new Set(accessors)
  const relisted = await api('LIST', 'auth/token/accessors')
  const latest = relisted.kind === 'reply' && relisted.status === 200 ? accessorsOf(relisted.body) : undefined
  if (latest === undefined) {
    return {
      ok: false,
      message: `The other tokens were revoked, but the second list of token accessors failed. ${describeReply(relisted, 'operator', 'list the token accessors again')} Your session is still valid: run \`infra auth revoke-all\` again.`,
    }
  }
  const late = await sweep(
    api,
    latest.filter(accessor => accessor !== own && !seen.has(accessor)),
  )
  if (late.failed > 0) {
    return {
      ok: false,
      message: `${late.total} ${late.total === 1 ? 'token' : 'tokens'} appeared during the sweep and ${late.failed} could not be revoked. Your session is still valid and nothing else was changed: run \`infra auth revoke-all\` again.`,
    }
  }

  // `sync` makes the answer come after the revocation is done, so the check below sees the real state.
  const prefix = await api('POST', OIDC_PREFIX, {sync: true})
  if (prefix.kind !== 'reply' || (prefix.status !== 204 && prefix.status !== 200)) {
    return {
      ok: false,
      message: `The other tokens were revoked, but the ${OIDC_PREFIX} revoke failed. ${describeReply(prefix, 'operator', 'revoke the OIDC prefix')} Your session is still valid: run \`infra auth revoke-all\` again.`,
    }
  }

  const outcome = await confirmOwnRevocation(api)
  // The Keychain item is the only way to retry, so it stays unless the store has confirmed this token is dead.
  const cleared = outcome.state === 'unconfirmed' ? undefined : await store.clear()
  const total = revoked.total + late.total
  const lines = [
    `Revoked ${revoked.total} other ${revoked.total === 1 ? 'token' : 'tokens'} (every status token, the Discord launcher token and the host snapshot token included), then the ${OIDC_PREFIX.replace('sys/leases/revoke-prefix/', '')} prefix.`,
    ...(late.total > 0
      ? [
          `${late.total} more ${late.total === 1 ? 'token' : 'tokens'} appeared during the sweep and ${late.total === 1 ? 'was' : 'were'} revoked (${total} in all).`,
        ]
      : []),
    describeOwn(outcome),
  ]
  if (cleared === undefined) {
    lines.push('The Keychain item was kept so that you can run `infra auth revoke-all` again.')
  } else if (cleared.ok) {
    lines.push('The Keychain item is cleared.')
  } else {
    lines.push(`${cleared.failure.message} The Keychain item was not cleared.`)
  }
  lines.push(
    'The host snapshot token is revoked too: reissue it before the next scheduled snapshot (see the vault runbook). The Discord launcher token is revoked too: a running Discord MCP container keeps running, so stop it and revoke the Discord credential itself; the next launch needs `infra auth status-token issue --role mcp-discord --replace` (the old file is still there, so a plain `issue` refuses).',
    'A root token is not covered by this: a recovered root token revokes itself.',
  )
  return {ok: cleared?.ok === true, message: lines.join('\n')}
}

/** Revokes each accessor, one by one, and counts the ones the store did not confirm. */
async function sweep(api: VaultApi, accessors: string[]): Promise<{total: number; failed: number}> {
  let failed = 0
  for (const accessor of accessors) {
    if (!(await revokeAccessor(api, accessor)).confirmed) failed += 1
  }
  return {total: accessors.length, failed}
}

/**
 * How the caller's own token ended. Only two things count as ended: the store now refuses the token (a 403 on
 * lookup-self after the prefix revoke), or a direct revoke-self it confirmed. A lost connection, a 5xx or any other
 * answer proves nothing, so it is `unconfirmed`.
 */
type OwnRevocation = {state: 'by-prefix'} | {state: 'directly'} | {state: 'unconfirmed'; why: string}

async function confirmOwnRevocation(api: VaultApi): Promise<OwnRevocation> {
  const after = await api('GET', 'auth/token/lookup-self')
  if (after.kind === 'unreachable') return {state: 'unconfirmed', why: 'the store could not be reached to check'}
  if (after.status === 403) return {state: 'by-prefix'}
  if (after.status !== 200) return {state: 'unconfirmed', why: `the store answered HTTP ${after.status} to the check`}
  // The token still works: the prefix did not cover it (it was not issued by the OIDC mount). End it directly.
  const direct = await api('POST', 'auth/token/revoke-self')
  if (direct.kind === 'reply' && (direct.status === 204 || direct.status === 200)) return {state: 'directly'}
  return {
    state: 'unconfirmed',
    why:
      direct.kind === 'unreachable'
        ? 'the direct revoke could not reach the store'
        : `the direct revoke answered HTTP ${direct.status}`,
  }
}

function describeOwn(outcome: OwnRevocation): string {
  switch (outcome.state) {
    case 'by-prefix':
      return "This session's token: revoked with the OIDC prefix (confirmed: the store now refuses it)."
    case 'directly':
      return "This session's token: revoked directly (confirmed; the OIDC prefix did not cover it)."
    case 'unconfirmed':
      return `This session's token: NOT confirmed revoked (${outcome.why}). It may still be valid: run \`infra auth revoke-all\` again once the store answers.`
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
      'End every token in the store: all other accessors (status tokens, the Discord launcher token, the host snapshot token, any other token), then the auth/oidc prefix, which ends this session last. Takes a Touch ID prompt. Stops with the session intact if any other token cannot be revoked. It covers the tokens that exist while it runs: do not issue a status token (or sign in) while it runs, because a token issued after its last check can survive it. Use after a suspected compromise or a restore.',
    )
    .example('infra auth revoke-all')
    .action((_options, ctx) => revokeAllAction({}, ctx))
}
