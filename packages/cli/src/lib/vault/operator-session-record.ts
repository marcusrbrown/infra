import {mkdirSync, readFileSync, statSync, unlinkSync} from 'node:fs'
import {userInfo} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {z} from 'zod'

import {UNDER_BUN_TEST_ENV} from '../auth/helper'
import {isVaultOrigin} from './origin'
import {replaceFile} from './status-token-file'

/**
 * A non-secret note of the operator session, beside the status token files: which vault issued it, when the operator
 * signed in and when it expires. Never the token, its accessor or its policies. It lets `infra auth status` answer, and
 * `openSession` refuse an expired session, with no Touch ID prompt.
 *
 * It is a local note, not proof: a session revoked elsewhere still reads as active until its next use. Keeping it is best
 * effort, so nothing here throws.
 */

const recordSchema = z.strictObject({
  version: z.literal(1),
  origin: z.string().refine(isVaultOrigin),
  signedInAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
})

export type SessionRecord = z.infer<typeof recordSchema>

export type SessionState =
  | {state: 'active'; record: SessionRecord; minutesLeft: number}
  | {state: 'expired'; record: SessionRecord}
  | {state: 'signed-out'}
  | {state: 'unknown'; reason: 'unreadable' | 'invalid' | 'insecure-mode' | 'other-vault'}

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * `undefined` under `bun test` for the real account's home, whatever `HOME` says: a test that forgot to pass a temporary
 * one then reads no record and writes none.
 */
export function sessionRecordPath(home: string): string | undefined {
  if (process.env[UNDER_BUN_TEST_ENV] === '1' && resolve(home) === resolve(userInfo().homedir)) return undefined
  return join(home, '.config', 'infra', 'operator-session.json')
}

const isMissing = (error: unknown): boolean => (error as {code?: string}).code === 'ENOENT'

type Loaded = {record: SessionRecord} | {absent: true} | {reason: 'unreadable' | 'invalid' | 'insecure-mode'}

function load(home: string): Loaded {
  const path = sessionRecordPath(home)
  if (path === undefined) return {absent: true}
  let text: string
  try {
    if ((statSync(path).mode & 0o077) !== 0) return {reason: 'insecure-mode'}
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return isMissing(error) ? {absent: true} : {reason: 'unreadable'}
  }
  try {
    const parsed = recordSchema.safeParse(JSON.parse(text))
    return parsed.success ? {record: parsed.data} : {reason: 'invalid'}
  } catch {
    return {reason: 'invalid'}
  }
}

/**
 * What the record says about the session for the vault at `origin` (`undefined` when `VAULT_HOST` does not resolve). The
 * expiry instant itself counts as expired.
 */
export function readSessionState(home: string, origin: string | undefined, now: Date): SessionState {
  const loaded = load(home)
  if ('absent' in loaded) return {state: 'signed-out'}
  if ('reason' in loaded) return {state: 'unknown', reason: loaded.reason}
  const {record} = loaded
  if (record.origin !== origin) return {state: 'unknown', reason: 'other-vault'}
  const left = Date.parse(record.expiresAt) - now.getTime()
  return left > 0 ? {state: 'active', record, minutesLeft: Math.ceil(left / 60_000)} : {state: 'expired', record}
}

export function writeSessionRecord(home: string, record: Omit<SessionRecord, 'version'>): boolean {
  const path = sessionRecordPath(home)
  if (path === undefined) return true
  try {
    const checked = recordSchema.parse({version: 1, ...record})
    mkdirSync(dirname(path), {recursive: true, mode: 0o700})
    replaceFile(path, `${JSON.stringify(checked, undefined, 2)}\n`)
    return true
  } catch {
    return false
  }
}

export function removeSessionRecord(home: string): boolean {
  const path = sessionRecordPath(home)
  if (path === undefined) return true
  try {
    unlinkSync(path)
    return true
  } catch (error) {
    return isMissing(error)
  }
}

/** `undefined` when the store's `lease_duration` is not a usable number of seconds. */
function expiryAfter(now: Date, seconds: unknown): string | undefined {
  if (typeof seconds !== 'number' || !(seconds > 0)) return undefined
  const expiry = new Date(now.getTime() + seconds * 1000)
  return Number.isNaN(expiry.getTime()) ? undefined : expiry.toISOString()
}

/**
 * Records a sign-in whose session was just saved. When it cannot, the earlier record is removed, because it describes a
 * session the Keychain no longer holds; `stale` names it when even that failed.
 */
export function recordSignIn(
  home: string,
  origin: string,
  leaseSeconds: unknown,
  now: Date,
): {recorded: true} | {recorded: false; stale: string | undefined} {
  const expiresAt = expiryAfter(now, leaseSeconds)
  if (expiresAt !== undefined && writeSessionRecord(home, {origin, signedInAt: now.toISOString(), expiresAt})) {
    return {recorded: true}
  }
  return {recorded: false, stale: removeSessionRecord(home) ? undefined : sessionRecordPath(home)}
}

/** The record on disk, only if it is still the sign-in `seen`: an `infra login` since then keeps its own. */
function sameSignIn(home: string, seen: SessionRecord | undefined): SessionRecord | undefined {
  const loaded = load(home)
  if (seen === undefined || !('record' in loaded)) return undefined
  const {record} = loaded
  return record.signedInAt === seen.signedInAt && record.origin === seen.origin ? record : undefined
}

/**
 * A renewal moved the expiry. If that cannot be written the record is removed: a stale expiry would refuse a live
 * session.
 */
export function extendSession(home: string, seen: SessionRecord | undefined, leaseSeconds: number, now: Date): void {
  const current = sameSignIn(home, seen)
  const expiresAt = expiryAfter(now, leaseSeconds)
  if (current === undefined || expiresAt === undefined) return
  if (!writeSessionRecord(home, {origin: current.origin, signedInAt: current.signedInAt, expiresAt})) {
    removeSessionRecord(home)
  }
}

/** `seen` is dead: the store refused to renew it, or the Keychain holds no session this build can use. */
export function forgetSession(home: string, seen: SessionRecord | undefined): void {
  if (sameSignIn(home, seen) !== undefined) removeSessionRecord(home)
}
