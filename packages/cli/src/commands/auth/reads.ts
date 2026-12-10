import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SshAccessDeps} from '../../lib/ssh-identity'
import type {ClientDeps, VaultApi} from '../../lib/vault/client'
import type {SshRun} from '../vault/snapshot-token'

import {z} from 'zod'

import {sharedSessionStore} from '../../lib/auth/session-store'
import {CERT_HOSTS, certHostEnabled} from '../../lib/cert-hosts'
import {openSshAccess} from '../../lib/ssh-identity'
import {describeReply, openSession} from '../../lib/vault/client'
import {resolveVaultHost} from '../vault/host'
import {defaultSsh, sshArgv} from '../vault/snapshot-token'

/**
 * `infra auth reads <accessor>`: what did this token read? After a compromise it answers "which secrets do I rotate".
 *
 * OpenBao's audit log holds an HMAC of every accessor, so the command hashes the accessor with `sys/audit-hash`, sends
 * only that hash to the vault host over an operator-certificate SSH session, and searches the audit files there. The
 * SSH session is a `RemoteRunner`: `productionRemote` is the real one, and tests inject a stub. There is no static-key
 * fallback: with the vault host's certificate flag off (`CERT_HOSTS.vault`), the command refuses before it asks for
 * Touch ID.
 *
 * A search is COMPLETE only when it can show it covered the token's whole life: every audit file readable, the oldest
 * record at or before the token's creation, no rotated file missing from the weekly sequence since then, and no restore
 * of the store after that creation. Anything else is PARTIAL,
 * and a PARTIAL search never reports "none": it says to rotate everything the token's policies could read.
 */

/** The audit directory on the vault host. `docker-compose.yaml` mounts it at `/openbao/logs`. */
export const AUDIT_LOG_DIR = '/mnt/vault/openbao/logs'

/**
 * Runs on the vault host. The hash arrives on stdin, so it is never in argv or in the script text. It reaches grep on a
 * pipe from `printf` (a builtin), as the pattern file `-f -`, so no process on the host is given it as an argument. A rotated file
 * (`audit.log-<date>`) is listed with the time of its first record. A file grep cannot read is named, not skipped, and
 * `INFRA_AUDIT_DONE` is the last line: output without it is inconclusive.
 *
 * grep runs with `-a`: a NUL byte in an audit file would otherwise make it print "binary file matches" and no line, and the
 * read would vanish from a search that still ends cleanly.
 *
 * `restored-at`, when present, holds the time the store was last restored from a snapshot.
 */
export const AUDIT_SEARCH_SCRIPT = String.raw`set -eu
d=${AUDIT_LOG_DIR}
read -r h
printf '%s' "$h" | grep -Eq '^hmac-sha256:[0-9a-f]{64}$' || exit 64
echo INFRA_AUDIT_BEGIN
for f in "$d"/audit.log "$d"/audit.log-*; do
  [ -f "$f" ] || continue
  n=$(basename "$f")
  echo "INFRA_AUDIT_FILE $n"
  t=$(head -n 1 "$f" | sed -n 's/^{"time":"\([^"]*\)".*/\1/p')
  [ -z "$t" ] || echo "INFRA_AUDIT_FIRST $t"
  printf '%s\n' "$h" | grep -a -F -f - -- "$f" || { [ "$?" -eq 1 ] || echo "INFRA_AUDIT_ERROR $n"; }
done
if [ -f "$d/restored-at" ]; then echo "INFRA_AUDIT_RESTORED $(head -c 40 "$d/restored-at" | tr -d '\n')"; fi
echo INFRA_AUDIT_DONE`

export interface RemoteRunner {
  /** Runs `script` on the vault host with `stdin` on its standard input. */
  run: (request: {script: string; stdin: string}) => Promise<{exitCode: number | null; stdout: string; stderr: string}>
}

export interface ReadsDeps extends ClientDeps {
  remote?: RemoteRunner | undefined
  /** One ssh invocation. Injected, so tests run no process. */
  ssh?: SshRun | undefined
  /** How the certificate session is made (the flags, the key generator, where its directory goes). */
  access?: SshAccessDeps | undefined
}

export interface ReadsOptions {
  accessor: string
  /** The policies the token held, for a token the store no longer knows. */
  policies: string[]
}

export interface AuditEntry {
  operation: string
  path: string
  count: number
  first: string
  last: string
}

export type ReadsResult =
  {ok: true; complete: boolean; entries: AuditEntry[]; lines: string[]} | {ok: false; message: string}

const ACCESSOR_SHAPE = /^[\w-]{8,128}$/
const POLICY_NAME = /^[a-z][\w-]{0,63}$/
const HASH_SHAPE = /^hmac-sha256:[\da-f]{64}$/

// ─── Policy text ──────────────────────────────────────────────────────────────

/**
 * The paths a policy can read, and the ones it can sign certificates at, from its HCL. A path whose block says `deny` is
 * skipped. This is a reader for the rotation hint, not a policy parser.
 */
export function readablePaths(policy: string): {read: string[]; sign: string[]} {
  const read: string[] = []
  const sign: string[] = []
  for (const match of policy.matchAll(/path\s+"([^"]+)"\s*\{/g)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let end = start
    while (end < policy.length && depth > 0) {
      if (policy[end] === '{') depth += 1
      else if (policy[end] === '}') depth -= 1
      end += 1
    }
    const body = policy.slice(start, end - 1)
    const capabilities = /capabilities\s*=\s*\[([^\]]*)\]/.exec(body)?.[1] ?? ''
    const granted = [...capabilities.matchAll(/"([^"]+)"/g)].map(entry => entry[1])
    const path = match[1] ?? ''
    if (granted.includes('deny')) continue
    if (granted.includes('read')) read.push(path)
    if (path.startsWith('ssh/sign/') && granted.includes('update')) sign.push(path)
  }
  return {read, sign}
}

// ─── Rotation sequence ────────────────────────────────────────────────────────

/**
 * The host rotates the audit log weekly with `dateext` (`hardeningFiles` in `apps/vault/server/provision.ts`; a test pins
 * both words), so rotated files are named `audit.log-YYYYMMDD` for the day they rotated and are about 7 days apart.
 * More than this many days between two rotated files means one between them is missing. One day of slack covers a
 * rotation that ran late.
 */
export const MAX_ROTATION_GAP_DAYS = 8

/**
 * The active log begins at the rotation that wrote the newest rotated file, so its first record falls on that file's
 * date. A rotated file that is lost leaves the active log starting about a week after the newest one that remains,
 * which `MAX_ROTATION_GAP_DAYS` lets through, so this boundary is checked on its own. One day covers a first record
 * that arrives after midnight, and one more the difference between the host's time zone and UTC.
 */
export const ACTIVE_LOG_START_TOLERANCE_DAYS = 2

const DAY_MS = 86_400_000
const ROTATED_NAME = /^audit\.log-(\d{4})(\d{2})(\d{2})$/

/** The rotation date a name carries, as midnight UTC, or `undefined` for a name that is not a valid rotation. */
function rotationDate(name: string): number | undefined {
  const match = ROTATED_NAME.exec(name)
  if (match === null) return undefined
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const time = Date.UTC(year, month - 1, day)
  const date = new Date(time)
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? time
    : undefined
}

const isoDay = (time: number): string => new Date(time).toISOString().slice(0, 10)

/**
 * Reasons the files do not form an unbroken weekly sequence. A gap that ended before the token was created is no
 * concern: no record of the token's life can have fallen in it. A rotated file whose name is not a rotation has no
 * place in the sequence, so the sequence cannot be shown whole.
 */
function sequenceReasons(files: AuditFile[], created: number | undefined): string[] {
  const reasons: string[] = []
  const rotated: number[] = []
  let activeStart: number | undefined
  for (const file of files) {
    if (file.name === 'audit.log') {
      if (file.first !== null) activeStart = file.first
      continue
    }
    const date = rotationDate(file.name)
    if (date === undefined) {
      reasons.push(
        `the audit file ${file.name} is not named like a weekly rotation, so its place in the sequence is unknown`,
      )
    } else {
      rotated.push(date)
    }
  }
  rotated.sort((a, b) => a - b)
  const before = (time: number): boolean => created !== undefined && time <= created

  // Between rotated files: a week apart, with a day of slack.
  for (let index = 1; index < rotated.length; index += 1) {
    const [earlier, later] = [rotated[index - 1] ?? 0, rotated[index] ?? 0]
    if ((later - earlier) / DAY_MS <= MAX_ROTATION_GAP_DAYS || before(later)) continue
    reasons.push(
      `a rotated audit file is missing between ${isoDay(earlier)} and ${isoDay(later)} (logrotate rotates weekly)`,
    )
  }

  // The active log against the newest rotated file: it starts at that rotation, not a week after it.
  const newest = rotated.at(-1)
  // With rotated files, the active log holds everything after the newest one. When it is missing, or its first record
  // cannot be read, that span is unknown, however far back the archives reach.
  if (rotated.length > 0 && activeStart === undefined) {
    reasons.push(
      'the active audit log is missing or its first record has no readable time, so what was written after the newest rotated file cannot be checked',
    )
  }
  if (
    newest !== undefined &&
    activeStart !== undefined &&
    (activeStart - newest) / DAY_MS > ACTIVE_LOG_START_TOLERANCE_DAYS &&
    !before(activeStart)
  ) {
    reasons.push(
      `a rotated audit file is missing between ${isoDay(newest)} and ${isoDay(activeStart)} (the active log starts after the newest rotated file, not at its rotation)`,
    )
  }
  return reasons
}

// ─── Remote output ────────────────────────────────────────────────────────────

interface AuditFile {
  name: string
  first: number | null
  unreadable: boolean
}

interface ParsedAudit {
  files: AuditFile[]
  restoredAt: number | null
  done: boolean
  records: {time: string; operation: string; path: string}[]
  /** Lines that name the hash and are not JSON: a truncated or corrupt record, whose request nobody can read. */
  unparsed: number
}

function parseAuditOutput(stdout: string, hash: string): ParsedAudit {
  const parsed: ParsedAudit = {files: [], restoredAt: null, done: false, records: [], unparsed: 0}
  let current: AuditFile | undefined
  for (const text of stdout.split('\n')) {
    if (text.startsWith('INFRA_AUDIT_FILE ')) {
      current = {name: text.slice('INFRA_AUDIT_FILE '.length), first: null, unreadable: false}
      parsed.files.push(current)
    } else if (text.startsWith('INFRA_AUDIT_FIRST ')) {
      const time = Date.parse(text.slice('INFRA_AUDIT_FIRST '.length))
      if (current !== undefined && !Number.isNaN(time)) current.first = time
    } else if (text.startsWith('INFRA_AUDIT_ERROR ')) {
      if (current !== undefined) current.unreadable = true
    } else if (text.startsWith('INFRA_AUDIT_RESTORED ')) {
      const time = Date.parse(text.slice('INFRA_AUDIT_RESTORED '.length))
      parsed.restoredAt = Number.isNaN(time) ? Number.POSITIVE_INFINITY : time
    } else if (text === 'INFRA_AUDIT_DONE') {
      parsed.done = true
    } else if (text.includes(hash)) {
      try {
        const record = JSON.parse(text) as {
          time?: unknown
          type?: unknown
          auth?: {accessor?: unknown}
          request?: {operation?: unknown; path?: unknown}
        }
        // Only requests the token itself made: a response line repeats them, and a line that merely names the hash
        // (an audited lookup of this accessor) is someone else's request.
        if (
          record.type === 'request' &&
          record.auth?.accessor === hash &&
          typeof record.time === 'string' &&
          typeof record.request?.operation === 'string' &&
          typeof record.request.path === 'string'
        ) {
          parsed.records.push({time: record.time, operation: record.request.operation, path: record.request.path})
        }
      } catch {
        // The search matched this line on the hash, so it was a record of this token's request that cannot be read.
        // Dropping it would make the search look more complete than it is.
        parsed.unparsed += 1
      }
    }
  }
  return parsed
}

function summarise(records: ParsedAudit['records']): AuditEntry[] {
  const byKey = new Map<string, AuditEntry>()
  for (const {time, operation, path} of records.toSorted((a, b) => a.time.localeCompare(b.time))) {
    const key = `${operation} ${path}`
    const entry = byKey.get(key)
    if (entry === undefined) byKey.set(key, {operation, path, count: 1, first: time, last: time})
    else {
      entry.count += 1
      entry.last = time
    }
  }
  return [...byKey.values()]
}

// ─── The command ──────────────────────────────────────────────────────────────

function auditDevicePath(body: unknown): string | undefined {
  const devices = (body as {data?: Record<string, {type?: unknown}>} | null)?.data
  if (typeof devices !== 'object' || devices === null) return undefined
  const entry = Object.entries(devices).find(([, device]) => device?.type === 'file')
  return entry?.[0].replace(/\/$/, '')
}

async function rotationGuidance(api: VaultApi, policies: string[]): Promise<string[]> {
  if (policies.length === 0) {
    return [
      'The token no longer resolves and no policy was given, so what it could read is unknown. Re-run with --policy <name> for each policy it held (an operator token held `operator`, a status token `status`), or rotate every secret.',
    ]
  }
  const lines = [`Policies: ${policies.join(', ')}.`]
  for (const name of policies) {
    const reply = await api('GET', `sys/policies/acl/${name}`)
    const text =
      reply.kind === 'reply' && reply.status === 200
        ? (reply.body as {data?: {policy?: unknown}} | null)?.data?.policy
        : undefined
    if (typeof text !== 'string') {
      lines.push(`The policy "${name}" could not be read, so rotate everything it could have reached.`)
      continue
    }
    const {read, sign} = readablePaths(text)
    lines.push(`Policy ${name} could read: ${read.length === 0 ? '(nothing)' : read.join(', ')}.`)
    if (sign.length > 0) lines.push(`Policy ${name} could sign SSH certificates at: ${sign.join(', ')}.`)
  }
  return lines
}

export async function runReads(options: ReadsOptions, deps: ReadsDeps = {}): Promise<ReadsResult> {
  if (!ACCESSOR_SHAPE.test(options.accessor)) return {ok: false, message: 'That is not a token accessor.'}
  if (!options.policies.every(name => POLICY_NAME.test(name))) {
    return {
      ok: false,
      message: 'A --policy value is a policy name: lower-case letters, digits, hyphens and underscores.',
    }
  }
  if (deps.remote === undefined) {
    return {
      ok: false,
      message:
        "`infra auth reads` searches the audit files on the vault host over an operator-certificate SSH session, and there is no static-key fallback. The vault host's certificate flag (`CERT_HOSTS.vault` in `packages/cli/src/lib/cert-hosts.ts`) is off in this build, so no such session can be opened. Nothing was sent.",
    }
  }
  const {remote} = deps

  const opened = await openSession(
    {tier: 'operator', command: 'auth reads', target: options.accessor},
    {...deps, session: deps.session ?? sharedSessionStore()},
  )
  if (!opened.ok) return {ok: false, message: opened.message}
  if (opened.session.kind !== 'store') {
    return {ok: false, message: '`infra auth reads` is an operator command and does not run in GitHub Actions.'}
  }
  const {api} = opened.session

  const devices = await api('GET', 'sys/audit')
  if (devices.kind !== 'reply' || devices.status !== 200) {
    return {ok: false, message: describeReply(devices, 'operator', 'list the audit devices')}
  }
  const device = auditDevicePath(devices.body)
  if (device === undefined)
    return {ok: false, message: 'The store lists no file audit device, so there is nothing to search.'}

  const hashed = await api('POST', `sys/audit-hash/${device}`, {input: options.accessor})
  const hash =
    hashed.kind === 'reply' && hashed.status === 200
      ? (hashed.body as {data?: {hash?: unknown}} | null)?.data?.hash
      : undefined
  if (typeof hash !== 'string' || !HASH_SHAPE.test(hash)) {
    return {
      ok: false,
      message: `${hashed.kind === 'reply' && hashed.status === 200 ? 'The store returned a hash this command does not recognise.' : describeReply(hashed, 'operator', 'hash the accessor')} Nothing was sent to the host.`,
    }
  }

  const looked = await api('POST', 'auth/token/lookup-accessor', {accessor: options.accessor})
  let created: number | undefined
  let policies = options.policies
  if (looked.kind === 'reply' && looked.status === 200) {
    const data = (looked.body as {data?: {policies?: unknown; creation_time?: unknown}} | null)?.data
    if (typeof data?.creation_time === 'number') created = data.creation_time * 1000
    if (Array.isArray(data?.policies)) {
      policies = data.policies.filter(
        (name): name is string => typeof name === 'string' && name !== 'default' && POLICY_NAME.test(name),
      )
    }
  } else if (looked.kind === 'reply' && (looked.status === 400 || looked.status === 404)) {
    // The token is gone: its policies come from the operator.
  } else {
    return {ok: false, message: describeReply(looked, 'operator', 'look up the accessor')}
  }

  const ran = await remote.run({script: AUDIT_SEARCH_SCRIPT, stdin: `${hash}\n`})
  if (ran.exitCode !== 0) {
    const detail = ran.stderr.replaceAll(/\s+/g, ' ').trim().slice(0, 400)
    return {
      ok: false,
      message: `The audit search on the vault host failed (exit ${ran.exitCode ?? 'signal'}${detail === '' ? '' : `: ${detail}`}). Nothing was concluded.`,
    }
  }
  const parsed = parseAuditOutput(ran.stdout, hash)
  if (!ran.stdout.includes('INFRA_AUDIT_BEGIN') || !parsed.done) {
    return {
      ok: false,
      message:
        'The audit search output on the vault host was inconclusive (it did not end cleanly). Nothing was concluded: run it again.',
    }
  }

  const reasons: string[] = []
  if (parsed.files.length === 0) reasons.push('no audit files were found on the host')
  for (const file of parsed.files.filter(entry => entry.unreadable)) {
    reasons.push(`the audit file ${file.name} could not be read`)
  }
  const firsts = parsed.files.flatMap(file => (file.first === null ? [] : [file.first]))
  const earliest = firsts.length === 0 ? undefined : Math.min(...firsts)
  if (created === undefined) {
    reasons.push(
      'the token no longer resolves, so when it was created is unknown and the log cannot be shown to cover its whole life',
    )
  } else if (earliest === undefined || earliest > created) {
    reasons.push('the oldest audit record is later than the token was created: older rotated files are missing')
  }
  reasons.push(...sequenceReasons(parsed.files, created))
  if (parsed.unparsed > 0) {
    reasons.push(
      `${parsed.unparsed} matching audit ${parsed.unparsed === 1 ? 'record' : 'records'} could not be parsed`,
    )
  }
  if (parsed.restoredAt !== null && (created === undefined || parsed.restoredAt > created)) {
    reasons.push(
      'the store was restored from a snapshot after the token was created, so records between that snapshot and the restore are missing',
    )
  }

  const entries = summarise(parsed.records)
  const complete = reasons.length === 0
  const lines: string[] = []
  if (complete) {
    lines.push(
      `Search COMPLETE for accessor ${options.accessor}: ${parsed.files.length} audit ${parsed.files.length === 1 ? 'file' : 'files'}, back to before the token existed.`,
    )
  } else {
    lines.push(`Search PARTIAL for accessor ${options.accessor}. Do not read "no records" as "no reads":`)
    for (const reason of reasons) lines.push(`  - ${reason}`)
  }
  if (entries.length === 0) {
    lines.push(
      complete ? 'The token made no audited requests.' : 'No audited requests were found in what could be searched.',
    )
  } else {
    lines.push('Audited requests by this token:')
    for (const entry of entries) {
      lines.push(`  ${entry.operation.padEnd(7)} ${entry.path}  x${entry.count}  ${entry.first} .. ${entry.last}`)
    }
  }
  if (!complete) {
    lines.push("Conservative rotation: rotate everything the token's policies could read, not only the paths above.")
    lines.push(...(await rotationGuidance(api, policies)))
  }
  return {ok: true, complete, entries, lines}
}

/**
 * The real runner: one operator-certificate SSH session per search, to the vault host (`VAULT_HOST` or the default
 * name), with the script as the command and the hash on stdin only. `undefined` when the vault flag is off, because
 * there is no static fallback.
 *
 * Certificate signing goes through the same session store `runReads` opened its own session with, so the process asks
 * for Touch ID once. The key and certificate are removed when the search ends, whatever its outcome.
 */
export function productionRemote(deps: ReadsDeps = {}): RemoteRunner | undefined {
  const flags = deps.access?.flags ?? CERT_HOSTS
  if (!certHostEnabled('vault', flags)) return undefined
  const env = deps.env ?? process.env
  const failed = (message: string) => ({exitCode: null, stdout: '', stderr: message})
  return {
    run: async ({script, stdin}) => {
      let host: string
      try {
        host = resolveVaultHost(env)
      } catch (error) {
        return failed(error instanceof Error ? error.message : 'Invalid VAULT_HOST')
      }
      const opened = await openSshAccess(
        {app: 'vault', tier: 'operator', command: 'auth reads'},
        {
          ...deps.access,
          flags,
          env: deps.access?.env ?? env,
          client: deps.access?.client ?? {
            env,
            fetch: deps.fetch,
            timeoutMs: deps.timeoutMs,
            session: deps.session ?? sharedSessionStore(),
          },
        },
      )
      if (!opened.ok) return failed(opened.message)
      const {access} = opened
      try {
        if (access.mode !== 'certificate') {
          return failed('No operator certificate was issued, and `auth reads` never uses a static key.')
        }
        const argv = sshArgv({user: access.user, host, address: undefined, accessArgs: access.args, script})
        try {
          return await (deps.ssh ?? defaultSsh())(argv, {stdin, env: access.env})
        } catch (error) {
          return failed(error instanceof Error ? error.message : String(error))
        }
      } finally {
        access.cleanup()
      }
    },
  }
}

export async function readsAction(
  accessor: string,
  options: {policy?: string[] | undefined},
  ctx: ActionCtx,
  deps: ReadsDeps = {},
): Promise<void> {
  const result = await runReads(
    {accessor, policies: options.policy ?? []},
    {...deps, remote: deps.remote ?? productionRemote(deps)},
  )
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  for (const line of result.lines) ctx.console.log(line)
  if (!result.complete) ctx.process.exit(2)
}

export function registerReads(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'auth reads <accessor>',
      "List what a token read, from the store's audit log: the accessor is hashed with sys/audit-hash and the audit files on the vault host are searched over an operator-certificate SSH session (the vault host's certificate flag must be on; there is no static-key fallback). Needs the operator session (Touch ID, asked once). Exit 0: search complete; 2: PARTIAL (rotated files or post-restore records may be missing, so rotate everything the token's policies could read); 1: failure.",
    )
    .option(
      '--policy [name]',
      z.array(z.string()).describe('A policy the token held, for a token the store no longer knows (repeatable).'),
    )
    .action((accessor, options, ctx) => readsAction(accessor, {policy: options.policy}, ctx))
}
