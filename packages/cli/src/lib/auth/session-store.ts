import type {ConfirmOutcome, HelperFailure, TouchIdHelper} from './helper'
import {z} from 'zod'

import {isVaultOrigin} from '../vault/origin'
import {createTouchIdHelper} from './helper'

/**
 * The operator session in the Keychain, behind the Touch ID helper.
 *
 * Later units call this and nothing lower: `save` after a login, `release` before a privileged command, `confirm`
 * before `infra login`, `clear` on logout. A release always runs Touch ID with a reason naming the command and
 * target. The released token lives in the caller's variables for the one command and is never cached here.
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

export type SessionReleaseOutcome =
  {ok: true; token: SessionToken; origin: string} | {ok: false; failure: HelperFailure}

export interface SessionStore {
  /**
   * Replaces this helper build's stored session with the token and the origin that issued it. A failure leaves the
   * caller's old session as it was.
   */
  save: (token: SessionToken, origin: string) => Promise<ConfirmOutcome>
  /** Touch ID, then the token and the origin that issued it. Not cached: every call asks again. */
  release: (request: PresenceRequest) => Promise<SessionReleaseOutcome>
  /** Touch ID only. Releases nothing. */
  confirm: (request: PresenceRequest) => Promise<ConfirmOutcome>
  /** Deletes this helper build's stored session. Safe to repeat. */
  clear: () => Promise<ConfirmOutcome>
}

export function createSessionStore(helper: TouchIdHelper = createTouchIdHelper()): SessionStore {
  return {
    async save(token, origin) {
      if (!isVaultOrigin(origin)) {
        return {ok: false, failure: {kind: 'usage', message: 'The session origin is not an https vault origin.'}}
      }
      const envelope = JSON.stringify({v: 1, origin, token})
      if (envelope.length > MAX_TOKEN_BYTES) {
        return {ok: false, failure: {kind: 'usage', message: 'The session is too large for the Keychain item.'}}
      }
      return helper.store(envelope)
    },
    async release(request) {
      const outcome = await helper.release(presenceReason(request))
      if (!outcome.ok) return outcome
      // Never echo what came back.
      const session = parseEnvelope(outcome.token)
      return session === undefined ? {ok: false, failure: UNUSABLE} : {ok: true, ...session}
    },
    async confirm(request) {
      return helper.confirm(presenceReason(request))
    },
    clear: () => helper.clear(),
  }
}
