import type {SessionStore, SessionToken} from '../auth/session-store'

import {homedir} from 'node:os'

import {resolveVaultOrigin} from '../../commands/vault/host'
import {isPresenceRefusal, needsLogin} from '../auth/helper'
import {SESSION_CHANGED, sharedSessionStore} from '../auth/session-store'
import {extendSession, forgetSession, readSessionState, sessionRecordPath} from './operator-session-record'
import {checkOrigin} from './origin'
import {
  DEFAULT_CONSUMER,
  expiryWarning,
  legacyFileGuidance,
  peekRecord,
  readStatusToken,
  statusTokenPath,
  unusableFileGuidance,
} from './status-token-file'

/**
 * The store client every command goes through. It owns three things: the HTTP transport to OpenBao, the choice of
 * credential for a command, and the plain-language text for a failed call.
 *
 * Credential per command:
 * - status tier: the status token file. No prompt, no helper.
 * - operator tier: the Keychain session, released by the Touch ID helper. One process asks once: the session store keeps
 *   what it released in memory, so every later session in the same command reuses it (see `session-store.ts`).
 * - GitHub Actions (`GITHUB_ACTIONS=true`): neither. The caller uses the env Actions injected, and this module makes no
 *   helper call and no store request.
 *
 * It never falls back from one source to another, and a command with no usable source stops before any network call.
 *
 * Both credentials record the origin of the vault that issued them. Before anything is sent the recorded origin is
 * compared with the vault `VAULT_HOST` resolves to, and a mismatch stops the command with nothing sent: a token is a
 * bearer secret for one vault, and sending it to another is a leak. (The Touch ID prompt for an operator session has
 * already happened by then: the origin is inside the Keychain item the prompt releases. A session kept from an earlier open in
 * the same process is compared again on every open.)
 *
 * The one check before that prompt is the local session record (see `operator-session-record.ts`): an operator session it
 * says has expired is refused outright. With no record, or one that says nothing about this vault, nothing changes.
 */

declare const process: {
  env: Record<string, string | undefined>
}

/** Minimal fetch signature, without the `preconnect` property Bun adds to the global. */
export type FetchFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>

export type VaultMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'LIST'

/** `unreachable` covers a refused connection, a timeout and a reset: the request may or may not have arrived. */
export type VaultReply = {kind: 'reply'; status: number; body: unknown} | {kind: 'unreachable'}

export interface TransportOptions {
  origin: string
  fetch?: FetchFn | undefined
  timeoutMs?: number | undefined
}

export interface RequestOptions {
  token?: string | undefined
  body?: unknown
}

export type Transport = (method: VaultMethod, path: string, options: RequestOptions) => Promise<VaultReply>

const DEFAULT_TIMEOUT_MS = 15_000

/** The path is relative to `/v1/`. A body that is not JSON comes back as `null`; its text is never kept. */
export function createTransport(options: TransportOptions): Transport {
  const fetchFn = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return async (method, path, request) => {
    const list = method === 'LIST'
    const url = `${options.origin}/v1/${path}${list ? '?list=true' : ''}`
    const headers: Record<string, string> = {}
    if (request.body !== undefined) headers['content-type'] = 'application/json'
    if (request.token !== undefined) headers['X-Vault-Token'] = request.token
    let response: Response
    try {
      response = await fetchFn(url, {
        method: list ? 'GET' : method,
        headers,
        ...(request.body === undefined ? {} : {body: JSON.stringify(request.body)}),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      })
    } catch {
      return {kind: 'unreachable'}
    }
    let body: unknown = null
    try {
      const text = await response.text()
      body = text === '' ? null : JSON.parse(text)
    } catch {
      body = null
    }
    return {kind: 'reply', status: response.status, body}
  }
}

/** A transport with the token bound in. Commands hold this, not the token. */
export type VaultApi = (method: VaultMethod, path: string, body?: unknown) => Promise<VaultReply>

export type Tier = 'status' | 'operator'

export interface SessionRequest {
  tier: Tier
  /** The infra command, without `infra`. It names the Touch ID prompt. */
  command: string
  /** What it acts on. Never a secret. */
  target?: string | undefined
  /** Which status token file the status tier reads. Default `workstation`. */
  consumer?: string | undefined
  /** Renew the operator token after releasing it. A command that ends the session passes `false`. Default `true`. */
  renew?: boolean | undefined
}

/**
 * What the renewal on release did. `renewed` carries the new remaining lifetime. `failed` is a refused or unreachable
 * renewal: the token is used as it is, and a token that has really expired is refused by the command's own request.
 * `skipped` is a tier or command that does not renew.
 */
export type Renewal = {state: 'renewed'; seconds: number} | {state: 'failed'} | {state: 'skipped'}

export interface StoreSession {
  kind: 'store'
  tier: Tier
  /** The vault this session talks to, which is the one that issued its credential. */
  origin: string
  /** The credential, for the one hand-off that needs it (the configure child reads it on stdin). Never printed. */
  token: string
  api: VaultApi
  /** The same transport with another token, to prove a token just issued before it is handed on. */
  bind: (token: string) => VaultApi
  /** The renewal on release. Only the operator tier renews. */
  renewal: Renewal
  /** Set when the status token has 14 days or less left, or the operator session has under ten minutes left. */
  warning?: string | undefined
}

export type Session = StoreSession | {kind: 'actions'}

export type SessionFailureReason =
  | 'invalid-host'
  | 'login-required'
  | 'origin-mismatch'
  | 'presence'
  | 'helper'
  | 'no-status-token'
  | 'status-token-expired'
  | 'status-token-unusable'

export type SessionOutcome = {ok: true; session: Session} | {ok: false; reason: SessionFailureReason; message: string}

export interface ClientDeps {
  env?: Record<string, string | undefined>
  fetch?: FetchFn | undefined
  session?: SessionStore | undefined
  home?: string | undefined
  now?: (() => Date) | undefined
  timeoutMs?: number | undefined
}

const RENEW_TIMEOUT_MS = 5000
const NEARLY_OVER_SECONDS = 600

const LOGIN_GUIDANCE = 'Run `infra login`.'
const STATUS_TOKEN_GUIDANCE =
  'Run `infra login`, then `infra auth status-token issue` to create one. Status commands need no prompt once it exists.'

/**
 * Slides the session: the first release of a token in a process is followed by `auth/token/renew-self`, which resets the
 * token's remaining lifetime to its TTL, capped by its maximum (8 hours from login). Renewal keeps the token string, so
 * the Keychain item is not rewritten. It is best effort by design: a refused or unreachable renewal never stops the
 * command, because a token that is still valid works as it is, and one that has expired is refused by the command's own
 * request, with `infra login` guidance. Renewing on every first release (not only below half the TTL) costs no lookup
 * request and has no threshold to tune. `refused` is a 403 from renew-self itself: the store no longer accepts the token.
 */
async function renewSession(transport: Transport, token: string): Promise<{renewal: Renewal; refused: boolean}> {
  const reply = await transport('POST', 'auth/token/renew-self', {token})
  if (reply.kind !== 'reply' || reply.status !== 200) {
    return {renewal: {state: 'failed'}, refused: reply.kind === 'reply' && reply.status === 403}
  }
  const seconds = (reply.body as {auth?: {lease_duration?: unknown}} | null)?.auth?.lease_duration
  return {
    renewal: typeof seconds === 'number' && seconds > 0 ? {state: 'renewed', seconds} : {state: 'failed'},
    refused: false,
  }
}

/**
 * The renewal of each store's kept session, for the generation of the store that renewed it. Only a success stays: a
 * failure (a 5xx, an unreachable store, a refusal) is handed to the opens that were already waiting on it and then
 * dropped, so the next open tries again with no new prompt. A run of several sessions in one command renews once, because
 * a second renewal moments later would slide nothing. The entry holds a number and a result, never the token: when the
 * store's generation moves (logout, `clear`, a new `save`, a refused token) the entry no longer matches and is replaced,
 * so a later release of the same token string cannot reuse it. Keyed by the store object, so a store built for one test
 * or one process never shares it. Memory only, like the session it describes.
 */
const renewals = new WeakMap<SessionStore, {generation: number; renewal: Promise<Renewal>}>()

function renewOnce(
  store: SessionStore,
  session: {token: SessionToken; generation: number},
  renew: () => Promise<{renewal: Renewal; refused: boolean}>,
): Promise<Renewal> {
  // The generation that issued this token, handed back with it by `release`. Never read from the store here: a `save` can
  // finish between the release and this call, and the store's generation would then belong to the replacement.
  const {token, generation} = session
  const earlier = renewals.get(store)
  if (earlier?.generation === generation) return earlier.renewal
  const renewal = renew().then(({renewal: result, refused}) => {
    // The store says this token is dead: end the kept session, as a 403 on the command's own request does.
    if (refused) store.invalidate(token)
    if (result.state !== 'renewed' && renewals.get(store)?.renewal === renewal) renewals.delete(store)
    return result
  })
  renewals.set(store, {generation, renewal})
  return renewal
}

/**
 * The vault this run would talk to: `VAULT_HOST` resolved to an origin, `undefined` when it does not resolve (the session
 * open then reports that). A command that reads a local credential file can compare the file's origin with it before it
 * asks for Touch ID.
 */
export function destinationOrigin(deps: ClientDeps = {}): string | undefined {
  try {
    return resolveVaultOrigin(deps.env ?? process.env)
  } catch {
    return undefined
  }
}

export async function openSession(request: SessionRequest, deps: ClientDeps = {}): Promise<SessionOutcome> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true') return {ok: true, session: {kind: 'actions'}}

  let origin: string
  try {
    origin = resolveVaultOrigin(env)
  } catch (error) {
    return {ok: false, reason: 'invalid-host', message: error instanceof Error ? error.message : String(error)}
  }
  const transport = createTransport({origin, fetch: deps.fetch, timeoutMs: deps.timeoutMs})
  const bind =
    (token: string): VaultApi =>
    (method, path, body) =>
      transport(method, path, {token, body})

  if (request.tier === 'operator') {
    const store = deps.session ?? sharedSessionStore()
    const home = deps.home ?? homedir()
    const clock = deps.now ?? (() => new Date())
    const recorded = readSessionState(home, origin, clock())
    if (recorded.state === 'expired') {
      return {
        ok: false,
        reason: 'login-required',
        message: `The operator session expired at ${recorded.record.expiresAt}. Run \`infra login\`. Nothing was sent. (That is the local record; if you have signed in since, delete ${sessionRecordPath(home)}.)`,
      }
    }
    // Read before the prompt, so the renewal below updates this sign-in and not one made while Touch ID was pending.
    const seen = recorded.state === 'active' ? recorded.record : undefined
    const released = await store.release({
      command: request.command,
      ...(request.target === undefined ? {} : {target: request.target}),
    })
    if (!released.ok) {
      const {failure} = released
      if (needsLogin(failure)) {
        // The Keychain holds nothing usable, so the record must not go on saying `active`.
        forgetSession(home, seen)
        return {ok: false, reason: 'login-required', message: failure.message}
      }
      if (isPresenceRefusal(failure)) {
        return {ok: false, reason: 'presence', message: `${failure.message} Nothing was sent.`}
      }
      return {ok: false, reason: 'helper', message: `${failure.message} Nothing was sent.`}
    }
    // A `save`, `clear` or refusal can end the session between the release and here. Nothing has been sent yet, so a token
    // that belongs to a past session is dropped now: not renewed, not used, and not filed under the new session's memo.
    if (released.generation !== store.generation()) {
      return {ok: false, reason: 'helper', message: `${SESSION_CHANGED.message} Nothing was sent.`}
    }
    const bound = checkOrigin(released.origin, origin, {kind: 'session'})
    if (!bound.ok) return {ok: false, reason: 'origin-mismatch', message: bound.message}
    const renewal: Renewal =
      request.renew === false
        ? {state: 'skipped'}
        : await renewOnce(store, released, async () => {
            const result = await renewSession(
              createTransport({
                origin,
                fetch: deps.fetch,
                timeoutMs: Math.min(deps.timeoutMs ?? RENEW_TIMEOUT_MS, RENEW_TIMEOUT_MS),
              }),
              released.token,
            )
            if (result.renewal.state === 'renewed') extendSession(home, seen, result.renewal.seconds, clock())
            if (result.refused) forgetSession(home, seen)
            return result
          })
    const warning =
      renewal.state === 'renewed' && renewal.seconds <= NEARLY_OVER_SECONDS
        ? `The operator session ends in about ${Math.max(1, Math.round(renewal.seconds / 60))} minutes: it has reached its maximum lifetime and cannot be extended. Run \`infra login\` again.`
        : undefined
    return {
      ok: true,
      session: {
        kind: 'store',
        tier: 'operator',
        origin,
        token: released.token,
        // A refusal of the released token means the store no longer accepts it, so the kept copy goes. The reply is
        // returned as it came: the caller reports it, and nothing here retries or asks Touch ID again.
        api: async (method, path, body) => {
          const reply = await bind(released.token)(method, path, body)
          if (reply.kind === 'reply' && reply.status === 403) {
            store.invalidate(released.token)
          }
          return reply
        },
        bind,
        renewal,
        ...(warning === undefined ? {} : {warning}),
      },
    }
  }

  const home = deps.home ?? homedir()
  const consumer = request.consumer ?? DEFAULT_CONSUMER
  const now = (deps.now ?? (() => new Date()))()
  const file = readStatusToken(statusTokenPath(home, consumer), now)
  if (!file.ok) {
    switch (file.reason) {
      case 'missing':
        return {
          ok: false,
          reason: 'no-status-token',
          message: `No status token for ${consumer}. ${STATUS_TOKEN_GUIDANCE}`,
        }
      case 'no-origin': {
        const path = statusTokenPath(home, consumer)
        // `no-origin` means the file parsed without one, so the accessor is readable. The steps are the ones the
        // revoke and replace refusals give, ending with the command that issues a token that records its vault.
        const accessor = peekRecord(path)?.accessor ?? '<accessor>'
        const issue = `infra auth status-token issue${consumer === DEFAULT_CONSUMER ? '' : ` --consumer ${consumer}`}`
        return {
          ok: false,
          reason: 'status-token-unusable',
          message: `${legacyFileGuidance(accessor, path)} Then run \`${issue}\`. The ${consumer} status token was not used.`,
        }
      }
      case 'expired':
        return {
          ok: false,
          reason: 'status-token-expired',
          message: `The ${consumer} status token has expired. ${STATUS_TOKEN_GUIDANCE}`,
        }
      default:
        return {
          ok: false,
          reason: 'status-token-unusable',
          message: `${unusableFileGuidance(file.reason, statusTokenPath(home, consumer), `infra auth status-token issue${consumer === DEFAULT_CONSUMER ? '' : ` --consumer ${consumer}`}`)} ${STATUS_TOKEN_GUIDANCE}`,
        }
    }
  }
  const bound = checkOrigin(file.record.origin, origin, {kind: 'status-token', consumer})
  if (!bound.ok) return {ok: false, reason: 'origin-mismatch', message: bound.message}
  const warning = expiryWarning(file.record, now)
  return {
    ok: true,
    session: {
      kind: 'store',
      tier: 'status',
      origin,
      token: file.record.token,
      api: bind(file.record.token),
      bind,
      renewal: {state: 'skipped'},
      ...(warning === undefined ? {} : {warning}),
    },
  }
}

/**
 * One sentence for a call that did not succeed. It carries the status code and fixed text only: never the response
 * body, which can quote what was asked. A 403 is ambiguous (expired, revoked, or not allowed by the policy), and the
 * text says so.
 */
export function describeReply(reply: VaultReply, tier: Tier, doing: string): string {
  if (reply.kind === 'unreachable') {
    return `The store could not be reached while trying to ${doing}. Check \`infra vault status\`.`
  }
  if (reply.status === 403) {
    return tier === 'operator'
      ? `The store refused to ${doing} (HTTP 403): the session has expired or been revoked, or the policy does not allow it. ${LOGIN_GUIDANCE}`
      : `The store refused to ${doing} (HTTP 403): the status token has expired or been revoked. Issue a new one with \`infra auth status-token issue\`.`
  }
  return `The store answered HTTP ${reply.status} while trying to ${doing}.`
}
