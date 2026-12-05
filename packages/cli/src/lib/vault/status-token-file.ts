import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {z} from 'zod'

/**
 * The status token on this workstation: one 0600 JSON file per consumer under `~/.config/infra/`. It holds the token
 * plus its accessor and its issue and expiry times, so `status-token list` can show age and expiry and the client can
 * warn before the token lapses. A status token is non-renewable and lives 90 days.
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
  accessor: z.string().min(1).max(256),
  token: z.string().regex(TOKEN_PATTERN),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
})

export type StatusTokenRecord = z.infer<typeof recordSchema>

export function statusTokenPath(home: string, consumer: string): string {
  return join(home, '.config', 'infra', `status-token-${consumer}.json`)
}

export type ReadStatusToken =
  | {ok: true; record: StatusTokenRecord}
  | {ok: false; reason: 'missing' | 'unreadable' | 'invalid' | 'insecure-mode' | 'expired'}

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
  if (!parsed.success) return {ok: false, reason: 'invalid'}
  if (Date.parse(parsed.data.expiresAt) <= now.getTime()) return {ok: false, reason: 'expired'}
  return {ok: true, record: parsed.data}
}

/**
 * Writes the record 0600 in a 0700 directory. Without `replace` an existing file is an error and stays as it was. With
 * it the new file is written beside the old one and renamed over it, so a reader never sees a half-written token.
 */
export function writeStatusToken(path: string, record: StatusTokenRecord, options: {replace: boolean}): void {
  const checked = recordSchema.parse(record)
  const directory = dirname(path)
  mkdirSync(directory, {recursive: true, mode: 0o700})
  const body = `${JSON.stringify(checked, undefined, 2)}\n`
  if (!options.replace) {
    try {
      writeFileSync(path, body, {flag: 'wx', mode: 0o600})
    } catch (error) {
      if ((error as {code?: string}).code === 'EEXIST') {
        throw new Error(`${path} already exists. Pass --replace to rotate it.`)
      }
      throw error
    }
    return
  }
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  writeFileSync(temporary, body, {flag: 'wx', mode: 0o600})
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
}

/** The warning the client and `status` print when 14 days or less remain. Absent when more remain. */
export function expiryWarning(record: StatusTokenRecord, now: Date): string | undefined {
  const days = Math.ceil((Date.parse(record.expiresAt) - now.getTime()) / DAY_MS)
  if (days > EXPIRY_WARNING_DAYS) return undefined
  return `The ${record.consumer} status token expires in ${days} ${days === 1 ? 'day' : 'days'}. Rotate it with \`infra auth status-token issue --consumer ${record.consumer} --replace\`.`
}

/**
 * The accessor a file records, whatever its expiry or mode: rotation and revocation need it to end a token whose file
 * has lapsed. `undefined` when the file is absent or is not a status token record.
 */
export function peekAccessor(path: string): string | undefined {
  try {
    const parsed = recordSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    return parsed.success ? parsed.data.accessor : undefined
  } catch {
    return undefined
  }
}
