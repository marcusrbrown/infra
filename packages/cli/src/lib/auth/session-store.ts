import type {ConfirmOutcome, HelperFailure, TouchIdHelper} from './helper'
import {z} from 'zod'

import {isVaultOrigin} from '../vault/origin'
import {createTouchIdHelper} from './helper'

/**
 * The operator session in the Keychain, behind the Touch ID helper.
 *
 * Later units call this and nothing lower: `save` after a login, `release` before a privileged command, `confirm`
 * before `infra login`, `clear` on logout. A release runs Touch ID with a reason naming the command and target. One
 * store holds the session it released in memory, so one process (one command) asks for one touch however many sessions it
 * opens. The copy is never written anywhere: no file, no environment variable. The next process starts with none, so its
 * first privileged call prompts again, and there is no grace window between commands.
 *
 * Every outcome is a discriminated union. A failed release carries no token, and a presence refusal (`denied`,
 * `cancelled`, `no-biometry`, `no-gui-session`, `screen-locked`) is a different kind from "log in again" (`no-session`,
 * `not-trusted`). `isPresenceRefusal` and `needsLogin` in `./helper` classify them.
 */

declare const sessionTokenBrand: unique symbol

/** A token that passed `parseSessionToken`: printable ASCII with no spaces, 1 to 8192 bytes. */
export type SessionToken = string & {readonly [sessionTokenBrand]: true}

/** The helper's limit on what it will store. Mirrors `main.swift`. */
const MAX_TOKEN_BYTES = 8192
const TOKEN_PATTERN = /^[\u0021-\u007E]+$/

/**
 * Parse, don't validate: the only way to get a `SessionToken`. It does not trim, so a token with a trailing newline is
 * refused instead of quietly changed.
 */
export function parseSessionToken(raw: string): SessionToken | undefined {
  return raw.length <= MAX_TOKEN_BYTES && TOKEN_PATTERN.test(raw) ? (raw as SessionToken) : undefined
}

declare const presenceReasonBrand: unique symbol

/** The text on the Touch ID prompt. Built only by `presenceReason`. */
export type PresenceReason = string & {readonly [presenceReasonBrand]: true}

/** What the operator is being asked to approve. The command is required; the target names the host or resource. */
export interface PresenceRequest {
  /** The infra command, without the leading `infra`: `gateway deploy`, `login`. */
  command: string
  /** What it acts on: a host, an app, a repository. Never a secret. */
  target?: string
}

const MAX_REASON_LENGTH = 160
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/gu

function cleanText(text: string): string {
  return text.replaceAll(CONTROL_OR_FORMAT, '').replaceAll(/\s+/g, ' ').trim()
}

/**
 * Builds the reason shown on the prompt. It strips control, line-break and bidirectional characters so a command or
 * target cannot spoof extra lines or reorder the text, and it caps the length at what the helper shows. A blank
 * command is a bug in the caller, so this throws: the reason is mandatory and there is nothing safe to show.
 */
export function presenceReason(request: PresenceRequest): PresenceReason {
  const command = cleanText(request.command)
  if (command === '') throw new TypeError('A presence request needs a command.')
  const target = cleanText(request.target ?? '')
  const text = target === '' ? `run infra ${command}` : `run infra ${command} on ${target}`
  const characters = [...text]
  const capped =
    characters.length > MAX_REASON_LENGTH ? `${characters.slice(0, MAX_REASON_LENGTH - 1).join('')}…` : text
  return capped as PresenceReason
}

/**
 * What the Keychain item holds: a small versioned envelope, so a session carries the vault that issued it. The helper
 * stores an opaque string (1 to 8192 bytes), so the envelope is compact JSON with a printable-ASCII, space-free body.
 * Anything that is not exactly this shape is refused: a bare token from before origins were recorded, another version,
 * an extra field, an origin that is not `https://<valid host>`.
 */
const sessionEnvelope = z.strictObject({
  v: z.literal(1),
  origin: z.string().refine(isVaultOrigin),
  token: z.string(),
})

const UNUSABLE: HelperFailure = {
  kind: 'session-unusable',
  message:
    'The stored session is not in the format this CLI reads (it predates recorded origins, or it is damaged), so it was not used. Run `infra login`.',
}

/** Parse, don't validate: the envelope becomes a token and its origin, or nothing. Never echoes what it was given. */
function parseEnvelope(raw: string): {token: SessionToken; origin: string} | undefined {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return undefined
  }
  const parsed = sessionEnvelope.safeParse(json)
  if (!parsed.success) return undefined
  const token = parseSessionToken(parsed.data.token)
  return token === undefined ? undefined : {token, origin: parsed.data.origin}
}

/** What a caller is told when the session it was handed ended before it could use it. */
export const SESSION_CHANGED: HelperFailure = {
  kind: 'session-changed',
  message:
    'The operator session was replaced or cleared while Touch ID was pending, so the session it released was not used. Run the command again.',
}

/**
 * `generation` is the store's generation when the session the token belongs to was released. A caller compares it with
 * `generation()` before it sends anything: if they differ, a `save`, `clear` or refusal ended that session between the
 * release and now, and the token is not to be used.
 */
export type SessionReleaseOutcome =
  {ok: true; token: SessionToken; origin: string; generation: number} | {ok: false; failure: HelperFailure}

export interface SessionStore {
  /**
   * Replaces this helper build's stored session with the token and the origin that issued it. A failure leaves the
   * caller's old session as it was.
   */
  save: (token: SessionToken, origin: string) => Promise<ConfirmOutcome>
  /**
   * Touch ID, then the token and the origin that issued it. The first successful release is kept in this store's memory
   * and returned to every later call without a prompt, so the caller must still compare the origin each time. A refusal
   * (denied, cancelled, no session, an item it cannot read) is never kept, so the next call asks again. Calls that start
   * together share one prompt.
   */
  release: (request: PresenceRequest) => Promise<SessionReleaseOutcome>
  /**
   * The store refused this token (HTTP 403). Forgets the kept session if it holds that token, so the next release asks
   * Touch ID again. It never prompts by itself, and another token leaves the kept session alone.
   */
  invalidate: (token: SessionToken) => void
  /**
   * Names the session in this store's memory. It advances when a kept session ends (`invalidate` of its token) and when
   * a `save` or `clear` succeeds, and never otherwise. Whatever a caller remembers about a session (the client's
   * renewal) is good only for the generation it saw, so it needs no copy of the token to know it is stale.
   */
  generation: () => number
  /** Touch ID only. Releases nothing. */
  confirm: (request: PresenceRequest) => Promise<ConfirmOutcome>
  /** Deletes this helper build's stored session. Safe to repeat. */
  clear: () => Promise<ConfirmOutcome>
}

export function createSessionStore(helper: TouchIdHelper = createTouchIdHelper()): SessionStore {
  // The one session this store has released, or the release in flight. Lives and dies with the store: the next process
  // builds its own and starts empty.
  let kept: {token: SessionToken; origin: string; generation: number} | undefined
  let pending: Promise<SessionReleaseOutcome> | undefined
  // Advances every time the session in the Keychain or in `kept` ends, so a release that was already running can tell
  // that what it reads is no longer the session. It detaches `pending` too: later callers start their own release.
  let generation = 0

  const end = (): void => {
    generation += 1
    kept = undefined
    pending = undefined
  }

  return {
    async save(token, origin) {
      if (!isVaultOrigin(origin)) {
        return {ok: false, failure: {kind: 'usage', message: 'The session origin is not an https vault origin.'}}
      }
      const envelope = JSON.stringify({v: 1, origin, token})
      if (envelope.length > MAX_TOKEN_BYTES) {
        return {ok: false, failure: {kind: 'usage', message: 'The session is too large for the Keychain item.'}}
      }
      const stored = await helper.store(envelope)
      // The Keychain item is now another session. A failed write leaves the old item, and the kept copy with it.
      if (stored.ok) end()
      return stored
    },
    async release(request) {
      // The reason is built first, so a blank command throws before anything is kept or asked.
      const reason = presenceReason(request)
      if (kept !== undefined) return {ok: true, ...kept}
      if (pending !== undefined) return pending
      const started = generation
      const attempt = (async (): Promise<SessionReleaseOutcome> => {
        const outcome = await helper.release(reason)
        if (!outcome.ok) return outcome
        // Never echo what came back.
        const session = parseEnvelope(outcome.token)
        if (session === undefined) return {ok: false, failure: UNUSABLE}
        // The session it read was cleared or replaced while Touch ID was pending. It is neither kept nor handed to the
        // callers that were waiting on it: the token may already be revoked (a logout) or superseded (a login), and a
        // caller that used it would send a dead or unintended credential. They are told to run again, which prompts.
        if (generation !== started) return {ok: false, failure: SESSION_CHANGED}
        kept = {...session, generation: started}
        return {ok: true, ...kept}
      })()
      pending = attempt
      try {
        return await attempt
      } finally {
        if (pending === attempt) pending = undefined
      }
    },
    invalidate(token) {
      if (kept?.token === token) end()
    },
    generation: () => generation,
    async confirm(request) {
      return helper.confirm(presenceReason(request))
    },
    async clear() {
      const cleared = await helper.clear()
      if (cleared.ok) end()
      return cleared
    },
  }
}

let shared: SessionStore | undefined

/**
 * The store every command in this process uses unless a test injects another. A command opens several sessions (a
 * deploy, a status read, a rotation's certificate steps), and each one must see the session the first one released, so
 * they cannot each call `createSessionStore()`. Created on first use, so a process that never asks for a session never
 * builds the helper wrapper.
 */
export function sharedSessionStore(): SessionStore {
  shared ??= createSessionStore()
  return shared
}

/**
 * For tests: drops the shared store, and with it the session it kept. Given a helper, the shared store is built over it,
 * so a test can run the default wiring over a fake `spawn` at the helper's process boundary. Nothing in the CLI calls it.
 */
export function resetSharedSessionStore(helper?: TouchIdHelper): void {
  shared = helper === undefined ? undefined : createSessionStore(helper)
}
