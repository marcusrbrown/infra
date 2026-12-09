import type {HelperFailure, HelperFailureKind, ReleaseOutcome, TouchIdHelper} from '../../auth/helper'
import type {SessionStore, SessionToken} from '../../auth/session-store'
import type {FetchFn} from '../client'

import {parseSessionToken} from '../../auth/session-store'

/**
 * Test doubles for the store client: an OpenBao that answers from a route table, and a session store that records what
 * it was asked. Nothing here opens a socket, a browser or the Keychain.
 */

export interface RecordedCall {
  method: string
  path: string
  query: string
  token: string | undefined
  body: unknown
}

export interface FakeReply {
  status: number
  body?: unknown
}

export type RouteHandler = FakeReply | ((call: RecordedCall) => FakeReply | Promise<FakeReply>)

/**
 * Routes are keyed `METHOD path` with no query string (`GET`/`POST`/`PUT`, and `LIST` for `GET path?list=true`).
 * A request with no route is answered 404 and recorded as `unrouted`.
 */
export function fakeStore(routes: Record<string, RouteHandler>) {
  const calls: RecordedCall[] = []
  /** Session renewals on release (`auth/token/renew-self`) are recorded here, apart from the command's own calls. */
  const renewals: RecordedCall[] = []
  const unrouted: string[] = []
  const handlers = new Map(Object.entries(routes))

  const fetch: FetchFn = async (url, init) => {
    const parsed = new URL(String(url))
    const path = parsed.pathname.replace(/^\/v1\//, '')
    const list = parsed.searchParams.get('list') === 'true'
    const method = list ? 'LIST' : (init?.method ?? 'GET')
    const headers = new Headers(init?.headers)
    const call: RecordedCall = {
      method,
      path,
      query: list ? '' : parsed.search.replace(/^\?/, ''),
      token: headers.get('x-vault-token') ?? undefined,
      body: typeof init?.body === 'string' && init.body !== '' ? JSON.parse(init.body) : undefined,
    }
    const renewal = path === 'auth/token/renew-self' && method === 'POST'
    ;(renewal ? renewals : calls).push(call)
    const handler = handlers.get(`${method} ${path}`)
    if (renewal && handler === undefined) {
      return new Response(JSON.stringify({auth: {client_token: '', lease_duration: 3600, renewable: true}}), {
        status: 200,
      })
    }
    if (handler === undefined) {
      unrouted.push(`${method} ${path}`)
      return new Response(JSON.stringify({errors: ['no route']}), {status: 404})
    }
    const reply = typeof handler === 'function' ? await handler(call) : handler
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {status: reply.status})
  }

  return {fetch, calls, renewals, unrouted, set: (key: string, handler: RouteHandler) => handlers.set(key, handler)}
}

/** A fetch that cannot reach the store. */
export const unreachableFetch: FetchFn = async () => {
  throw Object.assign(new Error('connection refused'), {code: 'ECONNREFUSED'})
}

/** A fetch that must never be called. */
export function forbiddenFetch(): {fetch: FetchFn; calls: () => number} {
  let count = 0
  return {
    fetch: async () => {
      count += 1
      throw new Error('no network call is allowed here')
    },
    calls: () => count,
  }
}

export const SESSION_TOKEN_TEXT = 'hvs.operator-session-token-for-tests-0001'
/** The origin the fake Keychain item records, and the one `VAULT_HOST: 'vault.example.test'` resolves to. */
export const FAKE_ORIGIN = 'https://vault.example.test'

export function sessionToken(text: string = SESSION_TOKEN_TEXT): SessionToken {
  const parsed = parseSessionToken(text)
  if (parsed === undefined) throw new Error('test token is not a valid session token')
  return parsed
}

export function refusal(kind: HelperFailureKind, message = `helper says ${kind}`): {ok: false; failure: HelperFailure} {
  return {ok: false, failure: {kind, message}}
}

export interface FakeSessionOptions {
  confirm?: ReturnType<typeof refusal> | {ok: true}
  /** `origin` is the vault that issued the stored session. Default `FAKE_ORIGIN`. */
  release?: ReturnType<typeof refusal> | {ok: true; token: SessionToken; origin?: string}
  save?: ReturnType<typeof refusal> | {ok: true}
  clear?: ReturnType<typeof refusal> | {ok: true}
}

export function fakeSessionStore(options: FakeSessionOptions = {}) {
  const calls: string[] = []
  const saved: string[] = []
  const savedOrigins: string[] = []
  const reasons: string[] = []
  const invalidated: string[] = []
  let generation = 0
  const store: SessionStore = {
    async save(token, origin) {
      calls.push('save')
      const outcome = options.save ?? {ok: true as const}
      if (outcome.ok) {
        saved.push(token)
        savedOrigins.push(origin)
        generation += 1
      }
      return outcome
    },
    async release(request) {
      calls.push('release')
      reasons.push(`${request.command}${request.target === undefined ? '' : ` on ${request.target}`}`)
      const outcome = options.release ?? {ok: true as const, token: sessionToken()}
      return outcome.ok
        ? {ok: true as const, token: outcome.token, origin: outcome.origin ?? FAKE_ORIGIN, generation}
        : outcome
    },
    async confirm(request) {
      calls.push('confirm')
      reasons.push(request.command)
      return options.confirm ?? {ok: true as const}
    },
    invalidate(token) {
      invalidated.push(token)
      generation += 1
    },
    generation: () => generation,
    async clear() {
      calls.push('clear')
      const outcome = options.clear ?? {ok: true as const}
      if (outcome.ok) generation += 1
      return outcome
    },
  }
  return {store, calls, saved, savedOrigins, reasons, invalidated}
}

export interface FakeHelperOptions {
  /** The replies to successive releases. The last one repeats. Default: the fake session, issued by `FAKE_ORIGIN`. */
  releases?: ReleaseOutcome[]
}

/** The Keychain value for a session: the versioned envelope the helper stores and releases. */
export function fakeEnvelope(token: string = SESSION_TOKEN_TEXT, origin: string = FAKE_ORIGIN): string {
  return JSON.stringify({v: 1, origin, token})
}

/**
 * A Touch ID helper that records every prompt. Nothing here reaches the Keychain or the real helper, which refuses to run
 * under `bun test`. `releases` counts the Touch ID prompts a command would have shown.
 */
export function fakeTouchIdHelper(options: FakeHelperOptions = {}) {
  const releases: string[] = []
  const replies = [...(options.releases ?? [{ok: true as const, token: fakeEnvelope()}])]
  const helper: TouchIdHelper = {
    async ensureBuilt() {
      return {ok: true, path: '/fake/helper', built: false}
    },
    async store() {
      return {ok: true}
    },
    async release(reason) {
      releases.push(reason)
      const reply = replies.length > 1 ? replies.shift() : replies[0]
      return reply ?? {ok: true, token: fakeEnvelope()}
    },
    async confirm() {
      return {ok: true}
    },
    async clear() {
      return {ok: true}
    },
  }
  return {helper, releases}
}
