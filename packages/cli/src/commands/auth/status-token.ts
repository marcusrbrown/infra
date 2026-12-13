import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {ClientDeps, StoreSession} from '../../lib/vault/client'

import {existsSync, readdirSync, rmSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join} from 'node:path'
import {z} from 'zod'

import {sharedSessionStore} from '../../lib/auth/session-store'
import {isInvalidAccessor, revokeAccessor, revokeConfirmed} from '../../lib/vault/accessors'
import {describeReply, destinationOrigin, openSession} from '../../lib/vault/client'
import {HOSTS_PATH, KV_MOUNT} from '../../lib/vault/secrets'
import {
  DEFAULT_CONSUMER,
  isConsumerName,
  legacyFileGuidance,
  peekRecord,
  serviceTokenPath,
  STATUS_TOKEN_DAYS,
  statusTokenPath,
  writeStatusToken,
} from '../../lib/vault/status-token-file'
import {withTokenFileLocks, type LockDeps} from '../../lib/vault/token-file-lock'

/**
 * `infra auth status-token issue | list | revoke`: the read-only tier's long-lived token.
 *
 * - Issue goes through the scoped `status` token role, which is orphan and non-renewable, so the token outlives the
 *   operator session that made it and is ended only by accessor. A role's `token_explicit_max_ttl` is a ceiling and is
 *   never stamped on a token, so this command sends `ttl` and `explicit_max_ttl` of 90 days itself and refuses an
 *   answer whose lifetime is shorter.
 * - The token is written once to a 0600 file and never printed. `list` shows accessors, ages and expiries only.
 * - Rotation (`--replace`) issues the new token, proves it reads `config/hosts`, writes it, and only then revokes the old
 *   one, so a failed rotation leaves the working token in place.
 * - `--role mcp-discord` runs the same flow for the Discord MCP launcher's token: the `mcp-discord` role, the file
 *   `service-token-mcp-discord.json`, and a proof that reads the one record that token exists to read. It is the same
 *   token shape (orphan, non-renewable, 90 days), so list, revoke and `revoke-all` treat it like a status token.
 */

/** The token roles this command manages. A role's proof is a read its token is allowed and no other token's is. */
const ROLES = {
  status: {policy: 'status', label: 'status token'},
  'mcp-discord': {policy: 'mcp-discord', label: 'Discord launcher token'},
} as const
export type TokenRole = keyof typeof ROLES
const isRole = (value: string): value is TokenRole => Object.keys(ROLES).includes(value)
const MCP_DISCORD_RECORD = 'mcp/discord'

/** The role a looked-up token belongs to, or `undefined` for an operator token or any other. */
function roleOf(policies: readonly string[]): TokenRole | undefined {
  if (policies.includes('operator')) return undefined
  return (Object.keys(ROLES) as TokenRole[]).find(role => policies.includes(ROLES[role].policy))
}

const LIFETIME_HOURS = STATUS_TOKEN_DAYS * 24
const LIFETIME = `${LIFETIME_HOURS}h`
const MIN_LIFETIME_SECONDS = (STATUS_TOKEN_DAYS - 1) * 86_400
const DAY_MS = 86_400_000
const FILE_NAME = /^(?:status|service)-token-[a-z][a-z\d-]{0,30}\.json$/

export interface StatusTokenDeps extends ClientDeps {
  /** How the per-file lock behaves: tests inject a pid check, a hook in the window before the lock, and the file calls. */
  lock?: LockDeps | undefined
}

export interface Failure {
  ok: false
  message: string
}

/**
 * A run that did most of its work. `partial` says the new token exists and its file is written: the exit is nonzero
 * because one step the operator must know about did not complete.
 */
export interface PartialResult extends Failure {
  partial: true
}

function homeOf(deps: StatusTokenDeps): string {
  return deps.home ?? homedir()
}

function nowOf(deps: StatusTokenDeps): Date {
  return (deps.now ?? (() => new Date()))()
}

/** An operator session for a lifecycle command, or the failure to show. */
async function operatorSession(
  deps: StatusTokenDeps,
  command: string,
  target?: string,
): Promise<{ok: true; session: StoreSession} | Failure> {
  const opened = await openSession(
    {tier: 'operator', command, ...(target === undefined ? {} : {target})},
    {...deps, session: deps.session ?? sharedSessionStore()},
  )
  if (!opened.ok) return {ok: false, message: opened.message}
  if (opened.session.kind !== 'store') {
    return {ok: false, message: `\`infra ${command}\` is an operator command and does not run in GitHub Actions.`}
  }
  return {ok: true, session: opened.session}
}

/**
 * A token file is revoked or replaced only through the vault that issued it. The accessor in it means something to that
 * vault alone: another vault answers "invalid accessor" for it, which would look like "already gone". So before a
 * command that reads an existing file changes anything, the file's origin must be the vault this run talks to.
 *
 * - A file with no recorded vault (from before origins were recorded) is refused: no vault is guessed. The operator
 *   revokes its accessor on the vault that issued it and deletes the file.
 * - A file from another vault is refused with the vault to sign in to.
 *
 * Both refusals send nothing, and the caller changes no file. The check is against the destination `VAULT_HOST`
 * resolves to, which is the origin the operator session is bound to, and it runs before the Touch ID prompt.
 */
function refuseFile(
  file: {accessor: string; origin: string | undefined},
  path: string,
  deps: StatusTokenDeps,
): Failure | undefined {
  if (file.origin === undefined) {
    return {
      ok: false,
      message: `${legacyFileGuidance(file.accessor, path)} Nothing was sent.`,
    }
  }
  const destination = destinationOrigin(deps)
  if (destination === undefined || destination === file.origin) return undefined
  return {
    ok: false,
    message: `This token file was issued by ${file.origin}; your session is for ${destination}: sign in to ${file.origin} to revoke or replace it. Nothing was sent.`,
  }
}

// ─── issue ────────────────────────────────────────────────────────────────────

export interface IssueOptions {
  consumer?: string | undefined
  /** `status` (the default) or `mcp-discord`. */
  role?: string | undefined
  replace?: boolean | undefined
}

export type IssueResult = {ok: true; lines: string[]} | Failure | PartialResult

export async function runStatusTokenIssue(options: IssueOptions, deps: StatusTokenDeps = {}): Promise<IssueResult> {
  const roleName = options.role ?? 'status'
  if (!isRole(roleName)) {
    return {ok: false, message: `The role is one of ${Object.keys(ROLES).join(' or ')}.`}
  }
  const role = ROLES[roleName]
  if (roleName !== 'status' && options.consumer !== undefined) {
    return {
      ok: false,
      message: `The ${role.label} has no consumer name: leave out --consumer. It is issued for ${roleName} only.`,
    }
  }
  const consumer = roleName === 'status' ? (options.consumer ?? DEFAULT_CONSUMER) : roleName
  if (!isConsumerName(consumer)) {
    return {
      ok: false,
      message:
        'The consumer name is lower-case letters, digits and hyphens, starting with a letter (31 characters at most).',
    }
  }
  const path =
    roleName === 'status' ? statusTokenPath(homeOf(deps), consumer) : serviceTokenPath(homeOf(deps), roleName)
  // One command at a time per token file, taken before the existence check and the old accessor are read: two overlapping
  // `--replace` runs would otherwise both read the same old accessor and leave a token live with no file.
  const locked = await withTokenFileLocks(
    [path],
    () => issueUnderLock({roleName, role, consumer, path, replace: options.replace === true}, deps),
    deps.lock,
  )
  return locked.ok ? locked.value : {ok: false, message: locked.message}
}

interface IssueTarget {
  roleName: TokenRole
  role: (typeof ROLES)[TokenRole]
  consumer: string
  path: string
  replace: boolean
}

async function issueUnderLock(target: IssueTarget, deps: StatusTokenDeps): Promise<IssueResult> {
  const {roleName, role, consumer, path, replace} = target
  if (existsSync(path) && !replace) {
    return {
      ok: false,
      message: `${path} already exists. Pass --replace to rotate it: the new token is issued and proven first, and the old one is revoked after.`,
    }
  }
  const previous = replace ? peekRecord(path) : undefined
  if (previous !== undefined) {
    const refused = refuseFile(previous, path, deps)
    if (refused !== undefined) return refused
  }
  const previousAccessor = previous?.accessor

  const opened = await operatorSession(deps, 'auth status-token issue', consumer)
  if (!opened.ok) return opened
  const {api, bind} = opened.session

  const created = await api('POST', `auth/token/create/${roleName}`, {
    policies: [role.policy],
    ttl: LIFETIME,
    explicit_max_ttl: LIFETIME,
    renewable: false,
    no_default_policy: true,
    display_name: roleName === 'status' ? `status-${consumer}` : roleName,
    meta: {consumer},
  })
  if (created.kind !== 'reply' || created.status !== 200) {
    return {ok: false, message: `${describeReply(created, 'operator', `issue a ${role.label}`)} Nothing was written.`}
  }
  const auth = (created.body as {auth?: {client_token?: unknown; accessor?: unknown; lease_duration?: unknown}} | null)
    ?.auth
  if (typeof auth?.client_token !== 'string' || typeof auth.accessor !== 'string') {
    return {ok: false, message: 'The store answered the issue request without a token. Nothing was written.'}
  }
  const {accessor} = auth
  const revokeCommand = `infra auth status-token revoke ${accessor}`
  /**
   * Ends the token just issued. What the message may say depends on whether the store confirmed it: only a 200 or 204
   * proves the revoke, and anything else leaves a live token the operator has to end by accessor.
   */
  const endNew = async (): Promise<{confirmed: boolean}> => revokeAccessor(api, accessor)
  const unconfirmedNew = `The new token (accessor ${accessor}) could not be revoked and may still be valid: run \`${revokeCommand}\`.`

  if (typeof auth.lease_duration !== 'number' || auth.lease_duration < MIN_LIFETIME_SECONDS) {
    const ended = await endNew()
    return {
      ok: false,
      message: `The new token's lifetime is not about ${STATUS_TOKEN_DAYS} days, so the store did not stamp the requested TTL. Nothing was written. ${ended.confirmed ? 'The token was revoked.' : unconfirmedNew}`,
    }
  }

  // Neither policy has `lookup-self`, so the proof is the one read the role allows. A status token reads `config/hosts`,
  // which configure always writes, so only a 200 proves the token works: a 404 would mean the store is not the one
  // configured. A Discord launcher token reads its own record, which an operator writes first.
  const proofRecord = roleName === 'status' ? HOSTS_PATH : MCP_DISCORD_RECORD
  const proof = await bind(auth.client_token)('GET', `${KV_MOUNT}/data/${proofRecord}`)
  if (proof.kind !== 'reply' || proof.status !== 200) {
    const ended = await endNew()
    const next =
      roleName !== 'status' && proof.kind === 'reply' && proof.status === 404
        ? ' The record is not there yet: enter the credential first with `infra vault inputs set MCP_DISCORD_TOKEN` and `infra vault inputs set MCP_DISCORD_GUILD_ID`, then issue the token again.'
        : ''
    return {
      ok: false,
      message: `The new token did not verify (it could not read ${proofRecord}).${next} ${ended.confirmed ? 'It was revoked.' : unconfirmedNew} The existing file, if any, is unchanged.`,
    }
  }

  const now = nowOf(deps)
  const expiresAt = new Date(now.getTime() + auth.lease_duration * 1000).toISOString()
  try {
    writeStatusToken(
      path,
      {
        version: 1,
        consumer,
        // The vault that issued it, so the client never sends the token to another one.
        origin: opened.session.origin,
        accessor,
        token: auth.client_token,
        issuedAt: now.toISOString(),
        expiresAt,
      },
      {replace},
    )
  } catch (error) {
    // The token exists in the store and nothing holds it. Ending it is what keeps a token nobody can name from living
    // for 90 days; the old file, if any, was not touched.
    const ended = await endNew()
    const reason = error instanceof Error ? error.message : 'the file could not be written'
    return {
      ok: false,
      message: ended.confirmed
        ? `The token file could not be written (${reason}). The token was issued then revoked, nothing kept. The existing file, if any, is unchanged.`
        : `The token file could not be written (${reason}). ${unconfirmedNew} The existing file, if any, is unchanged.`,
    }
  }

  const lines = [
    roleName === 'status' ? `Issued a status token for ${consumer}.` : `Issued a ${role.label}.`,
    `  accessor: ${accessor}`,
    `  expires:  ${expiresAt} (not renewable)`,
    `  file:     ${path} (0600). The token is in that file only and is never printed.`,
  ]
  if (previousAccessor !== undefined && previousAccessor !== accessor) {
    const old = await revokeAccessor(api, previousAccessor)
    if (old.confirmed) {
      lines.push(`Revoked the previous token (accessor ${previousAccessor}).`)
    } else {
      // A distinct outcome: the new token works and is saved, and the old one may still be valid.
      return {
        ok: false,
        partial: true,
        message: [
          ...lines,
          `The previous token (accessor ${previousAccessor}) could not be revoked and may still be valid. The new token is kept and its file is written.`,
          `Revoke the old one with: infra auth status-token revoke ${previousAccessor}`,
        ].join('\n'),
      }
    }
  }
  return {ok: true, lines}
}

// ─── list ─────────────────────────────────────────────────────────────────────

export interface ListOptions {
  json?: boolean | undefined
}

export interface TokenRow {
  accessor: string
  role: TokenRole
  consumer: string | null
  issuedAt: string | null
  expiresAt: string | null
  ageDays: number | null
  daysLeft: number | null
}

/** `failed` is the accessors whose lookup the store neither answered nor confirmed gone: the inventory misses them. */
export type ListResult = {ok: true; lines: string[]; rows: TokenRow[]; failed: string[]} | Failure

function isoOf(value: unknown): string | null {
  if (typeof value === 'number' && value > 0) return new Date(value * 1000).toISOString()
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return null
}

export async function runStatusTokenList(options: ListOptions, deps: StatusTokenDeps = {}): Promise<ListResult> {
  const opened = await operatorSession(deps, 'auth status-token list')
  if (!opened.ok) return opened
  const {api} = opened.session

  const listed = await api('LIST', 'auth/token/accessors')
  const keys =
    listed.kind === 'reply' && listed.status === 200
      ? (listed.body as {data?: {keys?: unknown}} | null)?.data?.keys
      : undefined
  if (!Array.isArray(keys)) return {ok: false, message: describeReply(listed, 'operator', 'list the token accessors')}

  const now = nowOf(deps).getTime()
  const rows: TokenRow[] = []
  const failed: {accessor: string; why: string}[] = []
  for (const accessor of keys) {
    if (typeof accessor !== 'string') continue
    const looked = await api('POST', 'auth/token/lookup-accessor', {accessor})
    // Only the store's own "invalid accessor" proves a token is gone (revoked or expired between the list and the
    // lookup). Any other answer, or none, means this token may exist and the list does not show it.
    if (looked.kind === 'reply' && looked.status === 400 && isInvalidAccessor(looked.body)) continue
    if (looked.kind !== 'reply' || looked.status !== 200) {
      failed.push({
        accessor,
        why: looked.kind === 'unreachable' ? 'the store could not be reached' : `HTTP ${looked.status}`,
      })
      continue
    }
    const data = (
      looked.body as {
        data?: {policies?: unknown; meta?: {consumer?: unknown} | null; creation_time?: unknown; expire_time?: unknown}
      } | null
    )?.data
    // A 200 whose body cannot be read says nothing about this token. It is not skipped: it may be a status token.
    const policies = data?.policies
    if (
      typeof data !== 'object' ||
      data === null ||
      !Array.isArray(policies) ||
      !policies.every(entry => typeof entry === 'string')
    ) {
      failed.push({accessor, why: 'the answer could not be read'})
      continue
    }
    const role = roleOf(policies)
    if (role === undefined) continue
    const issuedAt = isoOf(data?.creation_time)
    const expiresAt = isoOf(data?.expire_time)
    rows.push({
      accessor,
      role,
      consumer: typeof data?.meta?.consumer === 'string' ? data.meta.consumer : null,
      issuedAt,
      expiresAt,
      ageDays: issuedAt === null ? null : Math.floor((now - Date.parse(issuedAt)) / DAY_MS),
      daysLeft: expiresAt === null ? null : Math.floor((Date.parse(expiresAt) - now) / DAY_MS),
    })
  }
  const failedAccessors = failed.map(entry => entry.accessor)

  if (options.json === true) {
    return {
      ok: true,
      rows,
      failed: failedAccessors,
      lines: [JSON.stringify({tokens: rows, complete: failed.length === 0, failed: failedAccessors}, undefined, 2)],
    }
  }
  const lines =
    rows.length === 0
      ? ['No status tokens.']
      : rows.map(
          row =>
            `${row.accessor}  ${row.role === 'status' ? '' : `role=${row.role}  `}consumer=${row.consumer ?? '-'}  age=${row.ageDays === null ? '?' : `${row.ageDays} days`}  expires=${row.expiresAt ?? '?'}${row.daysLeft === null ? '' : ` (${row.daysLeft} days left)`}`,
        )
  if (failed.length > 0) {
    lines.push(
      `INCOMPLETE: ${failed.length} of ${keys.length} token lookups failed, so this list may be missing status tokens:`,
      ...failed.map(entry => `  ${entry.accessor}: ${entry.why}`),
      'Run the command again. A status token missing from this list is still valid.',
    )
  }
  if (rows.length > 0)
    lines.push('Tokens are never shown. Revoke one with `infra auth status-token revoke <accessor>`.')
  return {ok: true, rows, failed: failedAccessors, lines}
}

// ─── revoke ───────────────────────────────────────────────────────────────────

export interface RevokeOptions {
  accessor?: string | undefined
  consumer?: string | undefined
  /** `mcp-discord`: the token in this machine's service file. */
  role?: string | undefined
}

export type RevokeResult = {ok: true; lines: string[]} | Failure

/**
 * The local files that record this accessor, split by what may be done with them. A file is removed only when the vault
 * that confirmed the revocation is the file's origin. A file from another vault, or with no recorded vault, is left
 * alone (and reported): the accessor in it belongs to a vault this command did not ask.
 */
function localFilesFor(
  home: string,
  accessor: string,
  origin: string,
): {remove: string[]; left: {file: string; why: string}[]} {
  const result: {remove: string[]; left: {file: string; why: string}[]} = {remove: [], left: []}
  const directory = dirname(statusTokenPath(home, DEFAULT_CONSUMER))
  if (!existsSync(directory)) return result
  for (const name of readdirSync(directory).filter(entry => FILE_NAME.test(entry))) {
    const file = join(directory, name)
    const record = peekRecord(file)
    if (record?.accessor !== accessor) continue
    if (record.origin === origin) result.remove.push(file)
    else {
      result.left.push({
        file,
        why:
          record.origin === undefined
            ? 'it records this accessor but has no recorded vault'
            : `it records this accessor but was issued by ${record.origin}, not by this vault`,
      })
    }
  }
  return result
}

export async function runStatusTokenRevoke(options: RevokeOptions, deps: StatusTokenDeps = {}): Promise<RevokeResult> {
  const named = [options.accessor, options.consumer, options.role].filter(value => value !== undefined)
  if (named.length !== 1) {
    return {ok: false, message: 'Give one of an accessor, --consumer or --role, not several and not none.'}
  }
  const home = homeOf(deps)

  // By role or consumer the file is named, so its lock is taken FIRST and the accessor is read from the file only while the
  // lock is held, through the whole revocation: an `issue --replace` that finished a moment earlier is the token this
  // revoke ends, and one that starts later is refused until it is done. Reading before locking would revoke the old
  // accessor and leave the replacement live.
  if (options.role !== undefined) {
    if (!isRole(options.role) || options.role === 'status') {
      return {
        ok: false,
        message: 'The only role with a file of its own is mcp-discord. Use --consumer for a status token.',
      }
    }
    const role = options.role
    const file = serviceTokenPath(home, role)
    const missing = `No ${ROLES[role].label} file on this machine. Pass the accessor from \`infra auth status-token list\`.`
    return revokeNamedFile(file, missing, home, deps)
  }
  if (options.consumer !== undefined) {
    if (!isConsumerName(options.consumer)) return {ok: false, message: 'That is not a consumer name.'}
    const file = statusTokenPath(home, options.consumer)
    const missing = `No status token file for ${options.consumer} on this machine. Pass the accessor from \`infra auth status-token list\`.`
    return revokeNamedFile(file, missing, home, deps)
  }

  const accessor = options.accessor
  if (accessor === undefined || !/^[\w-]{1,128}$/.test(accessor)) {
    return {ok: false, message: 'That is not an accessor.'}
  }
  // By accessor, the files that record it are found, locked, and read again under the lock: one that was replaced in the
  // meantime no longer records it, and keeps its new token.
  const candidates = filesRecording(home, accessor)
  const locked = await withTokenFileLocks(
    candidates,
    async () => {
      const stale = candidates.filter(file => peekRecord(file)?.accessor !== accessor)
      const result = await revokeUnderLock(accessor, home, deps)
      if (!result.ok || stale.length === 0) return result
      return {
        ...result,
        lines: [
          ...result.lines,
          ...stale.map(file => `Left ${file}: it no longer records this accessor (it was replaced).`),
        ],
      }
    },
    deps.lock,
  )
  return locked.ok ? locked.value : {ok: false, message: locked.message}
}

async function revokeNamedFile(
  file: string,
  missing: string,
  home: string,
  deps: StatusTokenDeps,
): Promise<RevokeResult> {
  const locked = await withTokenFileLocks(
    [file],
    async (): Promise<RevokeResult> => {
      const record = peekRecord(file)
      if (record === undefined) return {ok: false, message: missing}
      const refused = refuseFile(record, file, deps)
      if (refused !== undefined) return refused
      if (!/^[\w-]{1,128}$/.test(record.accessor)) return {ok: false, message: 'That is not an accessor.'}
      return revokeUnderLock(record.accessor, home, deps)
    },
    deps.lock,
  )
  return locked.ok ? locked.value : {ok: false, message: locked.message}
}

/** Every token file in the config directory that records this accessor, whatever vault issued it. */
function filesRecording(home: string, accessor: string): string[] {
  const directory = dirname(statusTokenPath(home, DEFAULT_CONSUMER))
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter(entry => FILE_NAME.test(entry))
    .map(entry => join(directory, entry))
    .filter(file => peekRecord(file)?.accessor === accessor)
}

async function revokeUnderLock(accessor: string, home: string, deps: StatusTokenDeps): Promise<RevokeResult> {
  const opened = await operatorSession(deps, 'auth status-token revoke', accessor)
  if (!opened.ok) return opened
  const {api} = opened.session

  const lines: string[] = []
  const looked = await api('POST', 'auth/token/lookup-accessor', {accessor})
  if (looked.kind === 'reply' && looked.status === 200) {
    const policies = (looked.body as {data?: {policies?: unknown}} | null)?.data?.policies
    const kind = Array.isArray(policies) ? roleOf(policies as string[]) : undefined
    if (kind === undefined) {
      return {
        ok: false,
        message: `That accessor is not a status token or a Discord launcher token, so this command will not revoke it. Nothing was changed.`,
      }
    }
    const revoked = await api('POST', 'auth/token/revoke-accessor', {accessor})
    if (!revokeConfirmed(revoked).confirmed) {
      return {ok: false, message: `${describeReply(revoked, 'operator', 'revoke the token')} The local file was kept.`}
    }
    lines.push(`Revoked the ${ROLES[kind].label} with accessor ${accessor}.`)
  } else if (looked.kind === 'reply' && looked.status === 400 && isInvalidAccessor(looked.body)) {
    // Only the store's own "invalid accessor" proves the token is gone. A 404 or any other 400 proves nothing, so the
    // file stays and the command fails, as it does for any other unreadable answer.
    lines.push(`The store no longer knows accessor ${accessor}: it has already been revoked or has expired.`)
  } else {
    return {ok: false, message: `${describeReply(looked, 'operator', 'look up the token')} Nothing was changed.`}
  }

  const files = localFilesFor(home, accessor, opened.session.origin)
  for (const file of files.remove) {
    rmSync(file)
    lines.push(`Removed ${file}.`)
  }
  for (const {file, why} of files.left) lines.push(`Left ${file}: ${why}.`)
  return {ok: true, lines}
}

// ─── actions and registration ─────────────────────────────────────────────────

function report(ctx: ActionCtx, result: {ok: true; lines: string[]} | Failure): void {
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  for (const line of result.lines) ctx.console.log(line)
}

export async function statusTokenIssueAction(
  options: IssueOptions,
  ctx: ActionCtx,
  deps: StatusTokenDeps = {},
): Promise<void> {
  report(ctx, await runStatusTokenIssue(options, deps))
}

export async function statusTokenListAction(
  options: ListOptions,
  ctx: ActionCtx,
  deps: StatusTokenDeps = {},
): Promise<void> {
  const result = await runStatusTokenList(options, deps)
  report(ctx, result)
  // An incomplete inventory is printed first, then fails the command: a script must not read it as the whole list.
  if (result.ok && result.failed.length > 0) ctx.process.exit(1)
}

export async function statusTokenRevokeAction(
  options: RevokeOptions,
  ctx: ActionCtx,
  deps: StatusTokenDeps = {},
): Promise<void> {
  report(ctx, await runStatusTokenRevoke(options, deps))
}

export function registerStatusToken(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'auth status-token issue',
      `Issue a read-only status token for a consumer and write it to ~/.config/infra/status-token-<consumer>.json (0600). It lives ${STATUS_TOKEN_DAYS} days, is not renewable, and survives the end of your session. It records the vault that issued it, and is refused when VAULT_HOST resolves to another one. It is never printed. Needs the operator session (Touch ID). With --replace: issue, prove, write, then revoke the old token. A file from another vault (or with no recorded vault) is refused, with nothing sent.`,
    )
    .option(
      '--consumer [name]',
      z
        .string()
        .describe(`Who reads the token, as a lower-case name. Default workstation; infra mcp reads the same file.`),
    )
    .option(
      '--role [role]',
      z
        .string()
        .describe(
          'status (default) or mcp-discord. mcp-discord issues the Discord MCP launcher token to ~/.config/infra/service-token-mcp-discord.json: same lifetime, proven by reading its one record (enter the credential with `infra vault inputs set MCP_DISCORD_TOKEN` first). Takes no --consumer.',
        ),
    )
    .option('--replace', 'Rotate an existing token file: the old token is revoked only after the new one is proven.')
    .example('infra auth status-token issue')
    .example('infra auth status-token issue --consumer workstation --replace')
    .example('infra auth status-token issue --role mcp-discord --replace')
    .action((options, ctx) =>
      statusTokenIssueAction({consumer: options.consumer, role: options.role, replace: options.replace}, ctx),
    )

  cli
    .command(
      'auth status-token list',
      'List status tokens and the Discord launcher token in the store: accessor, role, consumer, age and expiry. Never a token. Needs the operator session (Touch ID).',
    )
    .option(
      '--json',
      'Output one JSON object: tokens (accessor, role, consumer, issuedAt, expiresAt, ageDays, daysLeft).',
    )
    .action((options, ctx) => statusTokenListAction({json: options.json}, ctx))

  cli
    .command(
      'auth status-token revoke [accessor]',
      'Revoke one status token or Discord launcher token by accessor, by --consumer using the accessor in its local status file, or by --role mcp-discord using the accessor in its service file. Refuses an accessor that is neither. Removes a local file only when it records this accessor and was issued by the vault that revoked it; a file from another vault, or with no recorded vault, is left alone (by --consumer it is refused, with nothing sent).',
    )
    .option('--consumer [name]', z.string().describe("Revoke the token recorded in this consumer's local file."))
    .option(
      '--role [role]',
      z.string().describe('mcp-discord: revoke the token recorded in the Discord launcher token file.'),
    )
    .action((accessor, options, ctx) =>
      statusTokenRevokeAction({accessor, consumer: options.consumer, role: options.role}, ctx),
    )
}
