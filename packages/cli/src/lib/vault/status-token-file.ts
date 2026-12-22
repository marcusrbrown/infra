import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import {dirname, join} from 'node:path'
import {z} from 'zod'

import {isVaultOrigin} from './origin'

/**
 * The status token on this workstation: one 0600 JSON file per consumer under `~/.config/infra/`. It holds the token
 * plus its accessor and its issue and expiry times, so `status-token list` can show age and expiry and the client can
 * warn before the token lapses. A status token is non-renewable and lives 90 days.
 *
 * It also records the origin of the vault that issued it, and the client refuses to send the token anywhere else. A file
 * with no origin (written before origins were recorded) is refused too: it cannot show where it may be sent.
 */

export const STATUS_TOKEN_DAYS = 90
export const EXPIRY_WARNING_DAYS = 14
export const DEFAULT_CONSUMER = 'workstation'

const DAY_MS = 86_400_000
const CONSUMER_PATTERN = /^[a-z][a-z0-9-]{0,30}$/
const TOKEN_PATTERN = /^[\u0021-\u007E]{8,8192}$/

export function isConsumerName(name: string): boolean {
  return CONSUMER_PATTERN.test(name)
}

const recordSchema = z.object({
  version: z.literal(1),
  consumer: z.string().regex(CONSUMER_PATTERN),
  origin: z.string().refine(isVaultOrigin),
  accessor: z.string().min(1).max(256),
  token: z.string().regex(TOKEN_PATTERN),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
})

/** A record without its origin: the format of a file written before origins were recorded. */
const legacyRecordSchema = recordSchema.omit({origin: true})

export type StatusTokenRecord = z.infer<typeof recordSchema>

export function statusTokenPath(home: string, consumer: string): string {
  return join(home, '.config', 'infra', `status-token-${consumer}.json`)
}

/**
 * A service token's file: the same record, written by the same flow, for a token that reads one declared record for one
 * job (the Discord MCP launcher's). It is a different file from a status token, so a status command can never pick it up.
 */
export function serviceTokenPath(home: string, service: string): string {
  return join(home, '.config', 'infra', `service-token-${service}.json`)
}

export type ReadStatusToken =
  | {ok: true; record: StatusTokenRecord}
  | {ok: false; reason: 'missing' | 'unreadable' | 'invalid' | 'insecure-mode' | 'no-origin' | 'expired'}

/**
 * Reads and checks the file. A file other users can read is refused, as ssh refuses such a key, and nothing read from a
 * file that does not parse is ever echoed. The expiry instant itself counts as expired.
 */
export function readStatusToken(path: string, now: Date): ReadStatusToken {
  if (!existsSync(path)) return {ok: false, reason: 'missing'}
  let text: string
  try {
    if ((statSync(path).mode & 0o077) !== 0) return {ok: false, reason: 'insecure-mode'}
    text = readFileSync(path, 'utf8')
  } catch {
    return {ok: false, reason: 'unreadable'}
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return {ok: false, reason: 'invalid'}
  }
  const parsed = recordSchema.safeParse(raw)
  if (!parsed.success) {
    // A well-formed record that only lacks `origin` is an older file: say so, so the client can give the recovery steps.
    const hasOrigin = typeof raw === 'object' && raw !== null && 'origin' in raw
    return {ok: false, reason: !hasOrigin && legacyRecordSchema.safeParse(raw).success ? 'no-origin' : 'invalid'}
  }
  if (Date.parse(parsed.data.expiresAt) <= now.getTime()) return {ok: false, reason: 'expired'}
  return {ok: true, record: parsed.data}
}

/** The file operations a write uses. A test replaces them to make one step fail. */
export interface FsIo {
  openSync: (path: string, flags: string, mode: number) => number
  /** Writes `bytes` from `offset` to the end and returns how many bytes it took, which can be fewer than asked. */
  writeSync: (fd: number, bytes: Uint8Array, offset: number) => number
  fchmodSync: (fd: number, mode: number) => void
  closeSync: (fd: number) => void
  renameSync: (from: string, to: string) => void
  unlinkSync: (path: string) => void
}

export const nodeIo: FsIo = {
  openSync,
  writeSync: (fd, bytes, offset) => writeSync(fd, bytes, offset, bytes.length - offset),
  fchmodSync,
  closeSync,
  renameSync,
  unlinkSync,
}

/** Writes every byte. A write can take less than it was given; one that takes nothing will not take the rest. */
function writeAll(io: FsIo, fd: number, body: string): void {
  const bytes = new TextEncoder().encode(body)
  let offset = 0
  while (offset < bytes.length) {
    const written = io.writeSync(fd, bytes, offset)
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`The token file write made no progress after ${offset} of ${bytes.length} bytes.`)
    }
    offset += written
  }
}

/**
 * Creates `target` exclusively (`wx`) and writes the body. If the create fails there is nothing of ours to clean up,
 * and an existing file is never touched. If the create succeeds and a later step fails, the file is ours (the exclusive
 * create proves it) and is removed, so a failed write leaves no partial token behind.
 */
function createExclusive(io: FsIo, target: string, body: string): void {
  const fd = io.openSync(target, 'wx', 0o600)
  let closed = false
  try {
    io.fchmodSync(fd, 0o600)
    writeAll(io, fd, body)
    closed = true
    io.closeSync(fd)
  } catch (error) {
    if (!closed) {
      try {
        io.closeSync(fd)
      } catch {
        // The original error is the one to report.
      }
    }
    removeQuietly(io, target)
    throw error
  }
}

/** Removes a file this call created. A failure to remove it must not hide the error that made it necessary. */
function removeQuietly(io: FsIo, target: string): void {
  try {
    io.unlinkSync(target)
  } catch {
    // Reported by the caller's own error.
  }
}

/**
 * Writes the record 0600 in a 0700 directory. Without `replace` an existing file is an error and stays as it was. With
 * it the new file is written beside the old one and renamed over it, so a reader never sees a half-written token.
 *
 * A failed write removes the file this call created (the destination without `replace`, the temporary file with it) and
 * never anything else: a file that existed before, or that another process created, is left alone, and with `replace`
 * the destination is untouched until the rename succeeds.
 */
export function writeStatusToken(
  path: string,
  record: StatusTokenRecord,
  options: {replace: boolean; io?: FsIo},
): void {
  const io = options.io ?? nodeIo
  const checked = recordSchema.parse(record)
  const directory = dirname(path)
  mkdirSync(directory, {recursive: true, mode: 0o700})
  const body = `${JSON.stringify(checked, undefined, 2)}\n`
  if (!options.replace) {
    try {
      createExclusive(io, path, body)
    } catch (error) {
      if ((error as {code?: string}).code === 'EEXIST') {
        throw new Error(`${path} already exists. Pass --replace to rotate it.`)
      }
      throw error
    }
    return
  }
  replaceFile(path, body, io)
}

/** Writes `body` 0600 beside `path` and renames it over, so a reader never sees a half-written file. */
export function replaceFile(path: string, body: string, io: FsIo = nodeIo): void {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  createExclusive(io, temporary, body)
  try {
    io.renameSync(temporary, path)
  } catch (error) {
    removeQuietly(io, temporary)
    throw error
  }
}

/** The warning the client and `status` print when 14 days or less remain. Absent when more remain. */
export function expiryWarning(record: StatusTokenRecord, now: Date): string | undefined {
  const days = Math.ceil((Date.parse(record.expiresAt) - now.getTime()) / DAY_MS)
  if (days > EXPIRY_WARNING_DAYS) return undefined
  return `The ${record.consumer} status token expires in ${days} ${days === 1 ? 'day' : 'days'}. Rotate it with \`infra auth status-token issue --consumer ${record.consumer} --replace\`.`
}

/**
 * The steps for a file that records no vault (written before origins were recorded). No command may infer the vault, so
 * the operator ends the token on the vault that issued it and removes the file by hand. One sentence, shared by every
 * message that refuses such a file.
 */
/**
 * What to do about a token file `readStatusToken` refused for a reason that is not a missing file, an expiry or a missing
 * vault. `issue` is the command that makes a new token without `--replace`.
 *
 * - `insecure-mode`: other users can read it. The file is fixed in place (`chmod 600`) and the token it holds is replaced:
 *   it was readable by others, and `--replace` revokes the old one by the accessor still in the file. Deleting it would
 *   leave that token live with nothing to name it.
 * - Anything else (`invalid`, `unreadable`): the accessor cannot be read from it, so the operator revokes it first if they
 *   know it, and only then deletes the file and issues a new token.
 */
export function unusableFileGuidance(reason: string, path: string, issue: string): string {
  if (reason === 'insecure-mode') {
    return `The token file ${path} can be read by other users. Run \`chmod 600 ${path}\`, then \`${issue} --replace\` to replace the token in it, which others could have read.`
  }
  return `The token file ${path} is not usable (${reason}). If you know its accessor, revoke it first with \`infra auth status-token revoke <accessor>\`; then delete the file and run \`${issue}\`.`
}

export function legacyFileGuidance(accessor: string, path: string): string {
  return `This token file has no recorded vault: revoke its accessor ${accessor} from the vault that issued it with \`infra auth status-token revoke ${accessor}\`, then delete ${path}.`
}

/**
 * The accessor and the origin a file records, whatever its expiry or mode: rotation and revocation need the accessor to
 * end a token whose file has lapsed, and the origin to know which vault may end it. `origin` is `undefined` for a file
 * written before origins were recorded (and for one whose origin is not a vault origin): such a file says nowhere it may
 * be sent, and no vault is guessed. `undefined` overall when the file is absent or is not a status token record.
 */
export function peekRecord(path: string): {accessor: string; origin: string | undefined} | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const parsed = legacyRecordSchema.safeParse(raw)
    if (!parsed.success) return undefined
    const origin = (raw as {origin?: unknown}).origin
    return {accessor: parsed.data.accessor, origin: isVaultOrigin(origin) ? origin : undefined}
  } catch {
    return undefined
  }
}
