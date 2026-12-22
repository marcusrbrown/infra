import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SessionStore} from '../../lib/auth/session-store'
import type {FetchFn} from '../../lib/vault/client'

import {homedir} from 'node:os'
import {sharedSessionStore} from '../../lib/auth/session-store'
import {createTransport} from '../../lib/vault/client'
import {removeSessionRecord} from '../../lib/vault/operator-session-record'
import {checkOrigin} from '../../lib/vault/origin'
import {resolveVaultOrigin} from '../vault/host'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * `infra logout`: revoke the session token itself, then clear it from the Keychain.
 *
 * Releasing the token for the revoke takes a Touch ID prompt. The local clear never depends on it: whatever happens to
 * the remote revoke (a refused prompt, an unreachable store, an error), the Keychain item is still cleared, and the
 * result says plainly that the remote revocation did not happen.
 */

export interface LogoutDeps {
  env?: Record<string, string | undefined> | undefined
  fetch?: FetchFn | undefined
  session?: SessionStore | undefined
  /** Where the local session record is kept. */
  home?: string | undefined
}

/**
 * - `revoked`: the store revoked the token.
 * - `no-session`: nothing was stored, so nothing needed revoking.
 * - `not-done`: the token was not revoked remotely. It expires on its own; `infra auth revoke-all` ends it sooner.
 */
export type RemoteRevocation = 'revoked' | 'no-session' | 'not-done'

export interface LogoutResult {
  ok: boolean
  remote: RemoteRevocation
  cleared: boolean
  message: string
}

export async function runLogout(deps: LogoutDeps = {}): Promise<LogoutResult> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true') {
    return {ok: true, remote: 'no-session', cleared: false, message: 'No operator session exists in GitHub Actions.'}
  }
  const store = deps.session ?? sharedSessionStore()

  let remote: RemoteRevocation
  let remoteDetail = ''
  const released = await store.release({command: 'logout'})
  if (released.ok) {
    let origin: string | undefined
    try {
      origin = resolveVaultOrigin(env)
    } catch {
      origin = undefined
    }
    if (origin === undefined) {
      remote = 'not-done'
      remoteDetail = 'VAULT_HOST is not valid, so remote revocation did not happen.'
    } else {
      const bound = checkOrigin(released.origin, origin, {kind: 'session'})
      if (!bound.ok) {
        // Nothing is sent and nothing is cleared: the token is another vault's, and the item is the only way to end it
        // there once VAULT_HOST points back at that vault.
        return {
          ok: false,
          remote: 'not-done',
          cleared: false,
          message: `${bound.message} The Keychain item was kept.`,
        }
      }
      const reply = await createTransport({origin, fetch: deps.fetch})('POST', 'auth/token/revoke-self', {
        token: released.token,
      })
      if (reply.kind === 'reply' && (reply.status === 204 || reply.status === 200)) {
        remote = 'revoked'
      } else {
        remote = 'not-done'
        // A 403 does not prove the token is dead: it is what an expired token, a revoked one and a refused request all
        // get. So it is reported as unconfirmed, like an unreachable store.
        remoteDetail =
          reply.kind === 'reply' && reply.status === 403
            ? 'Remote revoke unconfirmed (403: expired, revoked or refused): the store refused the request, which does not show that the token is dead. `infra auth revoke-all` ends it if it is still valid.'
            : reply.kind === 'unreachable'
              ? 'The store could not be reached, so remote revocation did not happen. The token expires on its own; `infra auth revoke-all` ends it once the store is back.'
              : `The store answered HTTP ${reply.status}, so remote revocation did not happen. The token expires on its own; \`infra auth revoke-all\` ends it.`
      }
    }
  } else if (released.failure.kind === 'no-session') {
    remote = 'no-session'
  } else if (released.failure.kind === 'session-unusable') {
    // The item is not in a format this CLI reads, so it says nowhere it may be sent. It is not sent anywhere: it is
    // cleared, and the token it held expires on its own.
    remote = 'not-done'
    remoteDetail = `${released.failure.message} The token was not revoked remotely: it expires on its own (within 8 hours).`
  } else {
    remote = 'not-done'
    remoteDetail = `${released.failure.message} The token was not revoked remotely: it expires on its own, and \`infra auth revoke-all\` ends it now.`
  }

  const cleared = await store.clear()
  // The session is gone once it is revoked or out of the Keychain. Otherwise it is still usable, and the record stays.
  if (cleared.ok || remote === 'revoked') removeSessionRecord(deps.home ?? homedir())
  if (!cleared.ok) {
    return {
      ok: false,
      remote,
      cleared: false,
      message: `${cleared.failure.message} The Keychain item was not cleared.${remoteDetail === '' ? '' : ` ${remoteDetail}`}`,
    }
  }
  if (remote === 'not-done') return {ok: false, remote, cleared: true, message: `Cleared locally. ${remoteDetail}`}
  const what: Record<Exclude<RemoteRevocation, 'not-done'>, string> = {
    revoked: 'Signed out. The session token was revoked and the Keychain item cleared.',
    'no-session': 'No session was stored. The Keychain item is clear.',
  }
  return {ok: true, remote, cleared: true, message: what[remote]}
}

export async function logoutAction(
  _options: Record<string, never>,
  ctx: ActionCtx,
  deps: LogoutDeps = {},
): Promise<void> {
  const result = await runLogout(deps)
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  ctx.console.log(result.message)
}

export function registerLogout(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'logout',
      'Revoke the operator session token and clear it from the Keychain. Takes a Touch ID prompt to read the token for the revoke; the Keychain item is cleared even if that is refused or the store is unreachable, and the output says when the remote revocation did not happen (exit 1). A session issued by another vault than VAULT_HOST resolves to is not sent anywhere and is kept: unset VAULT_HOST and run it again.',
    )
    .example('infra logout')
    .action((_options, ctx) => logoutAction({}, ctx))
}
