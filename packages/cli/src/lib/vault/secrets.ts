import type {VaultReply} from './client'

import {isIP} from 'node:net'

/**
 * Reads and writes of KV v2 paths through the store. A command declares the paths it touches; this module handles one
 * path at a time. The status token can read `config/hosts` and the VPN address record and nothing else, and the store
 * enforces it: a refused read is `denied`, never a retry on another path.
 *
 * Writes are never blind. A record is created with check-and-set `cas: 0` (it must not exist), and an existing record is
 * changed with `cas: <the version just read>`, keeping every field the change does not name. A lost response is followed
 * by a read-back before anything is sent again, so a retry cannot overwrite what the first attempt wrote.
 */

export const KV_MOUNT = 'kv'
/** Host names, not secrets. Both tiers can read it. */
export const HOSTS_PATH = 'config/hosts'

/** `<app>/<name>[/<more>]`: lower-case app, then segments with no dot-only part, so `..` cannot leave the mount. */
const SECRET_PATH = /^[a-z][a-z\d-]*(?:\/[A-Za-z\d][\w.-]*)+$/

export type SecretReadFailure = 'invalid-path' | 'denied' | 'not-found' | 'unreachable' | 'unexpected'

export type SecretRead = {ok: true; values: Record<string, string>} | {ok: false; reason: SecretReadFailure}

type ReadApi = (method: 'GET', path: string) => Promise<VaultReply>

export async function readSecret(api: ReadApi, path: string): Promise<SecretRead> {
  if (!SECRET_PATH.test(path) || path.split('/').some(segment => segment === '.' || segment === '..')) {
    return {ok: false, reason: 'invalid-path'}
  }
  const reply = await api('GET', `${KV_MOUNT}/data/${path}`)
  if (reply.kind === 'unreachable') return {ok: false, reason: 'unreachable'}
  if (reply.status === 403) return {ok: false, reason: 'denied'}
  if (reply.status === 404) return {ok: false, reason: 'not-found'}
  if (reply.status !== 200) return {ok: false, reason: 'unexpected'}
  const data = (reply.body as {data?: {data?: unknown}} | null)?.data?.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return {ok: false, reason: 'unexpected'}
  const values: Record<string, string> = {}
  for (const [name, value] of Object.entries(data)) {
    if (typeof value === 'string') values[name] = value
  }
  return {ok: true, values}
}

export function readHosts(api: ReadApi): Promise<SecretRead> {
  return readSecret(api, HOSTS_PATH)
}

// ─── Writes ───

/** The VPN box's address lives in this record and nowhere else. */
export const VPN_ADDRESS_PATH = 'vpn/address'
export const VPN_ADDRESS_FIELD = 'VPN_HOST'

type RecordApi = (method: 'GET' | 'PUT', path: string, body?: unknown) => Promise<VaultReply>

/** One record as the store holds it: every field (not only strings, so a write keeps them all) and its version. */
export type SecretRecord =
  {ok: true; fields: Record<string, unknown>; version: number} | {ok: false; reason: SecretReadFailure}

export type SecretWriteFailure =
  | SecretReadFailure
  /** The value or field may not go in this record at all: an address in `config/hosts`, or the VPN address elsewhere. */
  | 'refused'
  /** A create found the record already there (`cas: 0` was refused). */
  | 'exists'
  /** The record changed between the read and the write (`cas` did not match). */
  | 'conflict'
  /** The request was sent and its answer lost, and the read-back could not say what the store holds. */
  | 'unknown-outcome'

export type SecretWrite = {ok: true; version: number | undefined} | {ok: false; reason: SecretWriteFailure}

function validPath(path: string): boolean {
  return SECRET_PATH.test(path) && !path.split('/').some(segment => segment === '.' || segment === '..')
}

/**
 * The two placement rules for an address. The VPN address is never in `config/hosts` or any record but its own, and
 * `config/hosts` holds host NAMES, so an IP literal there is refused whatever the field is called. A refusal is by
 * field name: the value is never shown.
 */
export function refuseField(path: string, name: string, value: string): boolean {
  if (name === VPN_ADDRESS_FIELD && path !== VPN_ADDRESS_PATH) return true
  if (path === HOSTS_PATH && isIP(value.trim()) !== 0) return true
  return false
}

function refuses(path: string, fields: Record<string, unknown>): boolean {
  return Object.entries(fields).some(([name, value]) => typeof value === 'string' && refuseField(path, name, value))
}

/** Reads one record whole, with its version. */
export async function readSecretRecord(api: RecordApi, path: string): Promise<SecretRecord> {
  if (!validPath(path)) return {ok: false, reason: 'invalid-path'}
  const reply = await api('GET', `${KV_MOUNT}/data/${path}`)
  if (reply.kind === 'unreachable') return {ok: false, reason: 'unreachable'}
  if (reply.status === 403) return {ok: false, reason: 'denied'}
  if (reply.status === 404) return {ok: false, reason: 'not-found'}
  if (reply.status !== 200) return {ok: false, reason: 'unexpected'}
  const body = reply.body as {data?: {data?: unknown; metadata?: {version?: unknown}}} | null
  const fields = body?.data?.data
  const version = body?.data?.metadata?.version
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields) || typeof version !== 'number') {
    return {ok: false, reason: 'unexpected'}
  }
  return {ok: true, fields: {...fields}, version}
}

type PutOutcome =
  {kind: 'ok'; version: number | undefined} | {kind: 'cas'} | {kind: 'denied'} | {kind: 'lost'} | {kind: 'other'}

async function put(api: RecordApi, path: string, fields: Record<string, unknown>, cas: number): Promise<PutOutcome> {
  const reply = await api('PUT', `${KV_MOUNT}/data/${path}`, {options: {cas}, data: fields})
  if (reply.kind === 'unreachable') return {kind: 'lost'}
  if (reply.status === 200) {
    const version = (reply.body as {data?: {version?: unknown}} | null)?.data?.version
    return {kind: 'ok', version: typeof version === 'number' ? version : undefined}
  }
  if (reply.status === 403) return {kind: 'denied'}
  // A 5xx (a proxy's 502, a store that fell over after it applied the write) does not say the write failed: it may have
  // committed. It is treated as a lost answer, so the caller reads back and either confirms it or says the outcome is
  // unknown. A 4xx other than 403 and the check-and-set mismatch is a confirmed rejection.
  if (reply.status >= 500) return {kind: 'lost'}
  // OpenBao 2.7.3 answers a check-and-set mismatch (a `cas: 0` on an existing record, a stale or future version, any
  // non-zero `cas` on a missing record) with HTTP 400 and exactly this error. A malformed `cas` is a different 400
  // (`error parsing check-and-set parameter`), so only the full sentence says the record moved.
  if (reply.status === 400) {
    const errors = (reply.body as {errors?: unknown} | null)?.errors
    const mismatch =
      Array.isArray(errors) &&
      errors.some(
        line => typeof line === 'string' && line.includes('check-and-set parameter did not match the current version'),
      )
    return mismatch ? {kind: 'cas'} : {kind: 'other'}
  }
  return {kind: 'other'}
}

const WRITE_FAILURE = {denied: 'denied', lost: 'unreachable', other: 'unexpected'} as const satisfies Record<
  'denied' | 'lost' | 'other',
  SecretWriteFailure
>

/** A create-only write: `cas: 0`, so a record that exists is never overwritten (`exists`). */
export async function createSecret(api: RecordApi, path: string, fields: Record<string, string>): Promise<SecretWrite> {
  if (!validPath(path)) return {ok: false, reason: 'invalid-path'}
  if (refuses(path, fields)) return {ok: false, reason: 'refused'}
  const outcome = await put(api, path, fields, 0)
  if (outcome.kind === 'ok') return {ok: true, version: outcome.version}
  if (outcome.kind === 'cas') return {ok: false, reason: 'exists'}
  return {ok: false, reason: WRITE_FAILURE[outcome.kind]}
}

/**
 * A version-checked write to an existing record: the record is read, `changes` are merged over every field it holds
 * (non-string ones too), and the whole is written with `cas: <the version read>`. A record that is not there is
 * `not-found` (it is the caller's to create), and one that moved in between is `conflict`. Nothing is retried here.
 */
export async function updateSecret(
  api: RecordApi,
  path: string,
  changes: Record<string, string>,
): Promise<SecretWrite> {
  if (!validPath(path)) return {ok: false, reason: 'invalid-path'}
  if (refuses(path, changes)) return {ok: false, reason: 'refused'}
  const current = await readSecretRecord(api, path)
  if (!current.ok) return {ok: false, reason: current.reason}
  const outcome = await put(api, path, {...current.fields, ...changes}, current.version)
  if (outcome.kind === 'ok') return {ok: true, version: outcome.version}
  if (outcome.kind === 'cas') return {ok: false, reason: 'conflict'}
  return {ok: false, reason: WRITE_FAILURE[outcome.kind]}
}

export type FieldOutcome = 'created' | 'present' | 'conflict'

export type EnsureResult =
  | {ok: true; outcomes: Record<string, FieldOutcome>}
  | {ok: false; reason: Exclude<SecretWriteFailure, 'exists' | 'conflict' | 'not-found'>}

const ENSURE_ATTEMPTS = 3

/**
 * What a record held says about each desired field. Per field (not in a group): absent → `missing`; the desired value →
 * `present` (`created` when this call is the one that added it); a different value → `conflict`.
 *
 * A group is judged as one, against this very read: every member absent → all `missing` together; every member holding
 * the desired value → all `present`/`created`; anything else (a partial set, or any member that differs) → every member
 * `conflict`, and none is written. Members of a group that are not in `desired` are ignored.
 */
export function evaluateFields(
  held: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, string>>,
  groups: readonly (readonly string[])[] = [],
  attempted: ReadonlySet<string> = new Set(),
): {outcomes: Record<string, FieldOutcome>; missing: Record<string, string>} {
  const outcomes: Record<string, FieldOutcome> = {}
  const missing: Record<string, string> = {}
  const grouped = new Set<string>()

  for (const group of groups) {
    const members = group.filter(name => name in desired)
    for (const name of members) grouped.add(name)
    const states = members.map(name => (name in held ? (held[name] === desired[name] ? 'same' : 'differs') : 'absent'))
    if (states.every(state => state === 'absent')) {
      for (const name of members) missing[name] = desired[name] ?? ''
    } else if (states.every(state => state === 'same')) {
      for (const name of members) outcomes[name] = attempted.has(name) ? 'created' : 'present'
    } else {
      for (const name of members) outcomes[name] = 'conflict'
    }
  }

  for (const [name, value] of Object.entries(desired)) {
    if (grouped.has(name)) continue
    if (!(name in held)) missing[name] = value
    else if (held[name] === value) outcomes[name] = attempted.has(name) ? 'created' : 'present'
    else outcomes[name] = 'conflict'
  }
  return {outcomes, missing}
}

/**
 * Makes each of `desired` present in the record without ever replacing a value. Per field:
 * - `created`: the field was absent and is now there (the record is created with `cas: 0`, or the field is added with
 *   the version just read, keeping every other field);
 * - `present`: the field holds this value already;
 * - `conflict`: the field holds a different value, and is left alone (`infra vault inputs set` rotates it).
 *
 * `groups` name fields that are written whole or not at all (see `evaluateFields`). They are judged again against every
 * read, after a moved record and after a lost answer too, so a member that changes between two reads can never be
 * written alongside the others.
 *
 * A write the store refuses because the record moved is read again and worked out again, up to three times. A write
 * whose answer was lost is read back before anything is sent: a field that now holds the value this call tried to add
 * is `created`, not written twice, and a field that is still absent is tried again with a fresh version.
 */
export async function ensureFields(
  api: RecordApi,
  path: string,
  desired: Record<string, string>,
  groups: readonly (readonly string[])[] = [],
): Promise<EnsureResult> {
  if (!validPath(path)) return {ok: false, reason: 'invalid-path'}
  if (refuses(path, desired)) return {ok: false, reason: 'refused'}

  /** Fields this call has tried to add: after a lost answer, a match on one of them is this call's own write. */
  const attempted = new Set<string>()
  let answerLost = false
  for (let attempt = 0; attempt < ENSURE_ATTEMPTS; attempt += 1) {
    const current = await readSecretRecord(api, path)
    if (!current.ok && current.reason !== 'not-found') {
      // After a lost answer the earlier write may have committed, so a read-back that fails for any reason (refused, an
      // error, unreachable) leaves the record's state unknown, which is its own outcome.
      return {ok: false, reason: answerLost ? 'unknown-outcome' : current.reason}
    }
    const held = current.ok ? current.fields : {}

    const {outcomes, missing} = evaluateFields(held, desired, groups, attempted)
    if (Object.keys(missing).length === 0) return {ok: true, outcomes}

    for (const name of Object.keys(missing)) attempted.add(name)
    const written = await put(api, path, {...held, ...missing}, current.ok ? current.version : 0)
    if (written.kind === 'ok') {
      for (const name of Object.keys(missing)) outcomes[name] = 'created'
      return {ok: true, outcomes}
    }
    if (written.kind === 'denied' || written.kind === 'other') {
      // Refused or odd, but an earlier write whose answer was lost may have landed: that is not "nothing was written".
      return {ok: false, reason: answerLost ? 'unknown-outcome' : WRITE_FAILURE[written.kind]}
    }
    // `cas` (the record moved) and `lost` (the answer never came) both go round again, from a read.
    if (written.kind === 'lost') answerLost = true
  }
  // Three rounds that each ended in a moved record or a lost answer: say the state is not known.
  return {ok: false, reason: 'unknown-outcome'}
}

export interface SetFieldOptions {
  /**
   * The record's version as read earlier (0 when it was not there). The write is a check-and-set on exactly this version,
   * so a rotation that was suspended past a newer writer cannot overwrite it. Without it the write is made against the
   * version read just now.
   */
  expectVersion?: number | undefined
}

export type SetResult =
  | {ok: true; created: boolean; confirmedByReadBack: boolean}
  | {ok: false; reason: 'conflict'; record: string; field: string}
  | {ok: false; reason: Exclude<SecretWriteFailure, 'exists' | 'conflict'>}

/**
 * Rotation: sets one field to a new value, version-checked, keeping the record's other fields. A record that is not
 * there is created (`cas: 0`). If the record moved between the read and the write that is `conflict`, naming the record and
 * the field: the operator's value was entered against what was there, so it is never written over anything newer.
 *
 * A lost answer is read back. A field that holds the new value counts as written. Otherwise the request is sent once more
 * with the ORIGINAL version, never one read since: if the first request did not land, the store accepts it as the same
 * write; if the record moved on in the meantime (another writer, or this very write landed and was replaced), the store
 * refuses it and the result is `conflict`. The write is never rebased onto a newer version.
 */
export async function setSecretField(
  api: RecordApi,
  path: string,
  name: string,
  value: string,
  options: SetFieldOptions = {},
): Promise<SetResult> {
  if (!validPath(path)) return {ok: false, reason: 'invalid-path'}
  if (refuses(path, {[name]: value})) return {ok: false, reason: 'refused'}

  const current = await readSecretRecord(api, path)
  if (!current.ok && current.reason !== 'not-found') return {ok: false, reason: current.reason}
  const created = !current.ok
  const held = current.ok ? current.version : 0
  const {expectVersion} = options
  const conflict: SetResult = {ok: false, reason: 'conflict', record: path, field: name}
  // Against a version read earlier, the write is made to that version and no other: a record that has moved on since
  // (or appeared, or gone) is a conflict before anything is sent.
  if (expectVersion !== undefined && held !== expectVersion) return conflict
  const original = held
  const data = {...(current.ok ? current.fields : {}), [name]: value}

  const first = await put(api, path, data, original)
  if (first.kind === 'ok') return {ok: true, created, confirmedByReadBack: false}
  if (first.kind === 'cas') return conflict
  if (first.kind !== 'lost') return {ok: false, reason: WRITE_FAILURE[first.kind]}

  // The answer was lost. Read back before anything more is sent.
  const after = await readSecretRecord(api, path)
  // Against a version read earlier, only our own write counts: the value at the version it makes. The same value at a
  // later version is someone else's, and the retry below is then refused by the store.
  const ours = expectVersion === undefined || (after.ok && after.version === expectVersion + 1)
  if (after.ok && after.fields[name] === value && ours) return {ok: true, created, confirmedByReadBack: true}
  if (!after.ok && after.reason !== 'not-found') return {ok: false, reason: 'unknown-outcome'}

  // Reachable, and the new value is not there. Send the same write once more, with the same version.
  const second = await put(api, path, data, original)
  if (second.kind === 'ok') return {ok: true, created, confirmedByReadBack: false}
  if (second.kind === 'cas') return conflict
  if (second.kind === 'lost') return {ok: false, reason: 'unknown-outcome'}
  return {ok: false, reason: WRITE_FAILURE[second.kind]}
}

export type UnsetOutcome = 'removed' | 'absent'

export type UnsetResult =
  | {
      ok: true
      outcomes: Record<string, UnsetOutcome>
      /** The record now holds no field. It is kept, with an empty data map: the operator policy has no delete. */
      emptied: boolean
      confirmedByReadBack: boolean
    }
  | {ok: false; reason: 'conflict'; record: string; fields: string[]}
  | {ok: false; reason: Exclude<SecretWriteFailure, 'exists' | 'conflict' | 'not-found'>}

/**
 * Removes the named fields from one record, version-checked, and keeps every other field exactly as it was (non-string
 * values included). The record is read once; a field that is not there is `absent` and is not an error, and when none of
 * the names is there nothing is written. The rest is written back with `cas: <the version read>`.
 *
 * A record left with no field is KEPT, written with an empty data map (checked on OpenBao 2.7.3: the write is accepted
 * and the record reads back as `{}` at the next version). The operator policy has no delete, and a record that stays
 * means a later `set` is still a version-checked update.
 *
 * A lost answer is read back: fields that are gone count as removed. Otherwise the same write is sent once more with the
 * ORIGINAL version, never one read since, so a record that moved on is refused by the store and comes back as `conflict`
 * naming the record and the fields (never a value). It is never rebased onto a newer version.
 */
export async function unsetSecretFields(api: RecordApi, path: string, names: readonly string[]): Promise<UnsetResult> {
  if (!validPath(path)) return {ok: false, reason: 'invalid-path'}

  const current = await readSecretRecord(api, path)
  if (!current.ok && current.reason !== 'not-found') return {ok: false, reason: current.reason}

  const held = current.ok ? current.fields : {}
  const outcomes: Record<string, UnsetOutcome> = {}
  const present = new Set<string>()
  for (const name of names) {
    if (Object.keys(held).includes(name)) {
      present.add(name)
      outcomes[name] = 'removed'
    } else outcomes[name] = 'absent'
  }
  if (!current.ok || present.size === 0) return {ok: true, outcomes, emptied: false, confirmedByReadBack: false}

  const remaining = Object.fromEntries(Object.entries(held).filter(([name]) => !present.has(name)))
  const emptied = Object.keys(remaining).length === 0
  const conflict: UnsetResult = {ok: false, reason: 'conflict', record: path, fields: [...present]}

  const first = await put(api, path, remaining, current.version)
  if (first.kind === 'ok') return {ok: true, outcomes, emptied, confirmedByReadBack: false}
  if (first.kind === 'cas') return conflict
  if (first.kind !== 'lost') return {ok: false, reason: WRITE_FAILURE[first.kind]}

  // The answer was lost. Read back before anything more is sent.
  const after = await readSecretRecord(api, path)
  if (after.ok && ![...present].some(name => Object.keys(after.fields).includes(name))) {
    return {ok: true, outcomes, emptied, confirmedByReadBack: true}
  }
  if (!after.ok && after.reason !== 'not-found') return {ok: false, reason: 'unknown-outcome'}

  // Reachable, and a field is still there. Send the same write once more, with the same version.
  const second = await put(api, path, remaining, current.version)
  if (second.kind === 'ok') return {ok: true, outcomes, emptied, confirmedByReadBack: false}
  if (second.kind === 'cas') return conflict
  if (second.kind === 'lost') return {ok: false, reason: 'unknown-outcome'}
  return {ok: false, reason: WRITE_FAILURE[second.kind]}
}
