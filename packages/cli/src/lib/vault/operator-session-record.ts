import {mkdirSync, readFileSync, statSync, unlinkSync} from 'node:fs'
import {userInfo} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {z} from 'zod'

import {UNDER_BUN_TEST_ENV} from '../auth/helper'
import {isVaultOrigin} from './origin'
import {replaceFile} from './status-token-file'

/**
 * A non-secret note of the operator session, beside the status token files: which vault issued it and when it expires.
 * Never the token, its accessor or its policies.
 *
 * It is a display aid for `infra auth status` and nothing else: no command reads it to decide anything. The auth paths
 * only write or remove it, best effort, so nothing here throws. It can be wrong until the next command that uses the
 * session.
 */

const recordSchema = z.strictObject({
  version: z.literal(1),
  origin: z.string().refine(isVaultOrigin),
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

/**
 * What the record says about the session for the vault at `origin` (`undefined` when `VAULT_HOST` does not resolve). The
 * expiry instant itself counts as expired.
 */
export function readSessionState(home: string, origin: string | undefined, now: Date): SessionState {
  const path = sessionRecordPath(home)
  if (path === undefined) return {state: 'signed-out'}
  let text: string
  try {
    if ((statSync(path).mode & 0o077) !== 0) return {state: 'unknown', reason: 'insecure-mode'}
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as {code?: string}).code === 'ENOENT'
      ? {state: 'signed-out'}
      : {state: 'unknown', reason: 'unreadable'}
  }
  let record: SessionRecord
  try {
    record = recordSchema.parse(JSON.parse(text))
  } catch {
    return {state: 'unknown', reason: 'invalid'}
  }
  if (record.origin !== origin) return {state: 'unknown', reason: 'other-vault'}
  const left = Date.parse(record.expiresAt) - now.getTime()
  return left > 0 ? {state: 'active', record, minutesLeft: Math.ceil(left / 60_000)} : {state: 'expired', record}
}

export function removeSessionRecord(home: string): void {
  const path = sessionRecordPath(home)
  if (path === undefined) return
  try {
    unlinkSync(path)
  } catch {
    // Nothing to remove, or it cannot be: either way the command goes on.
  }
}

/**
 * Records that the session for `origin` lasts `leaseSeconds` from `requestedAt`, the time taken before the request that
 * said so, so a slow reply never makes the expiry late. If that cannot be written, an older record is removed rather
 * than left to say something else.
 */
export function writeSessionRecord(home: string, origin: string, requestedAt: Date, leaseSeconds: unknown): void {
  const path = sessionRecordPath(home)
  if (path === undefined) return
  try {
    const seconds = z.number().positive().parse(leaseSeconds)
    const expiresAt = new Date(requestedAt.getTime() + seconds * 1000).toISOString()
    const record = recordSchema.parse({version: 1, origin, expiresAt})
    mkdirSync(dirname(path), {recursive: true, mode: 0o700})
    replaceFile(path, `${JSON.stringify(record, undefined, 2)}\n`)
  } catch {
    removeSessionRecord(home)
  }
}
