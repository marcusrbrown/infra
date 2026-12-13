import type {goke} from 'goke'

import type {ActionCtx} from '../../lib/action-ctx'
import type {SshAccessDeps} from '../../lib/ssh-identity'
import type {StoreSession} from '../../lib/vault/client'
import type {SecretReadFailure} from '../../lib/vault/secrets'
import type {InputsDeps, InputsResult, Refusal} from './inputs'
import type {
  AppRead,
  BundleName,
  FileOutcome,
  FindingResult,
  InputRecovery,
  RecoverApp,
  VariableRead,
  VariableScope,
} from './recover-sources'

import {z} from 'zod'

import {sharedSessionStore} from '../../lib/auth/session-store'
import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess} from '../../lib/ssh-identity'
import {loadInputManifest} from '../../lib/vault/input-manifest'
import {ensureFields, HOSTS_PATH, readSecret, readSecretRecord} from '../../lib/vault/secrets'
import {storeReady} from '../../lib/vault/store-ready'
import {validateDashboardHost} from '../dashboard/host'
import {validateGatewayHost} from '../gateway/host'
import {validateTracesHost} from '../traces/host'
import {describeRefusal, fail, operatorSession, report} from './inputs'
import {
  buildReadScript,
  BUNDLES,
  filesForApp,
  HOST_INPUT,
  INPUT_RECOVERIES,
  NOT_RECOVERABLE,
  parseReadOutput,
  planRecovery,
  readsForApp,
  RECOVER_APPS,
  scopesForApps,
  sourceApp,
} from './recover-sources'

/**
 * `infra vault inputs recover [--app gateway|dashboard|traces] [--dry-run]`: fills the store with the operator inputs that
 * live only on a deploy host or in a GitHub variable. `inputs import` fills what the repo `.env` holds; a GitHub secret is
 * write-only, but every deploy materialises its inputs on the host, so the host holds the bytes and this reads them back.
 *
 * One operator session covers everything: the Touch ID prompt is answered once, and the same kept session signs the SSH
 * certificate for each host and then makes the writes. CLI-only, never MCP.
 *
 * - **Host reads** are one read-only script per host (`buildReadScript`): it tests, prints files base64-encoded between
 *   markers and writes nothing. A failed connection, an unknown marker or a file that cannot be read is `unreadable`; only
 *   a proven missing file or empty value is `unset on host`.
 * - **GitHub reads** are `gh variable list --json name,value` (a GitHub secret cannot be read). The output is held in
 *   memory, never logged, and `gh` runs with PATH, HOME and GH_CONFIG_DIR only.
 * - **Writes** are create-only, the same helper `inputs import` uses: a field already stored with the same value is
 *   `already present`, a different one is a `conflict` (left alone, exit 1), and a record's fields go in one write.
 *
 * Every line printed is a name, a record, a source or a count. No value is ever in a line, an error or a log.
 */

export interface RecoverOptions {
  app?: string | undefined
  dryRun?: boolean | undefined
}

export interface ProcessResult {
  exitCode: number
  stdout: string
  /** The child wrote more than the cap and was stopped: `stdout` is then empty, because a cut-off answer is no answer. */
  overflow?: boolean
}

export type RunProcess = (argv: string[], env: Record<string, string>) => Promise<ProcessResult>

export interface RecoverDeps extends InputsDeps {
  /** The SSH access seam: certificate flags, key generator, directory. The client and session come from `InputsDeps`. */
  ssh?: SshAccessDeps | undefined
  /** Runs the one `ssh` command per host. Default: `Bun.spawn` with a deadline, stderr discarded. */
  runRemote?: RunProcess | undefined
  /** Runs `gh`. Default: `Bun.spawn` with a deadline, stderr discarded. */
  runGh?: RunProcess | undefined
  /** The pinned host-key arguments. Default: the repo's known_hosts. */
  pins?: (() => string[]) | undefined
}

const COMMAND = 'vault inputs recover'
const REPOSITORY = 'marcusrbrown/infra'
const REMOTE_DEADLINE_MS = 60_000
const GH_DEADLINE_MS = 30_000
const MAX_OUTPUT_BYTES = 2_000_000

const HOST_VALIDATORS: Readonly<Record<RecoverApp, (host: string) => string>> = {
  gateway: validateGatewayHost,
  dashboard: validateDashboardHost,
  traces: validateTracesHost,
}

// ─── Running processes ────────────────────────────────────────────────────────

/**
 * Runs a child and reads its output as it comes, up to `maxBytes`. Past the cap the child is killed and the answer is
 * dropped (`overflow`): the whole output is never held, so a host or `gh` that will not stop cannot fill memory.
 */
export async function spawnCaptured(
  argv: string[],
  env: Record<string, string>,
  deadlineMs: number,
  maxBytes: number = MAX_OUTPUT_BYTES,
): Promise<ProcessResult & {overflow: boolean}> {
  const child = Bun.spawn(argv, {
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    signal: AbortSignal.timeout(deadlineMs),
  })
  const decoder = new TextDecoder()
  const reader = child.stdout.getReader()
  let received = 0
  let text = ''
  let overflow = false
  try {
    for (;;) {
      const {done, value} = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > maxBytes) {
        overflow = true
        child.kill()
        await reader.cancel().catch(() => undefined)
        break
      }
      text += decoder.decode(value, {stream: true})
    }
  } finally {
    reader.releaseLock()
  }
  const exitCode = await child.exited
  return {exitCode, stdout: overflow ? '' : text + decoder.decode(), overflow}
}

const defaultRemote: RunProcess = (argv, env) => spawnCaptured(argv, env, REMOTE_DEADLINE_MS)
const defaultGh: RunProcess = (argv, env) => spawnCaptured(argv, env, GH_DEADLINE_MS)

/** `gh` gets the three names it needs to find its own configuration and nothing else: no token, no store, no secret. */
function ghEnv(env: Record<string, string | undefined>): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of ['PATH', 'HOME', 'GH_CONFIG_DIR']) {
    const value = env[name]
    if (value !== undefined && value !== '') picked[name] = value
  }
  return picked
}

// ─── Reads ────────────────────────────────────────────────────────────────────

interface AppReadResult {
  read: AppRead
  /** One sentence for the report when the host could not be read. Never a value. */
  problem?: string
}

async function readApp(app: RecoverApp, host: string | undefined, deps: RecoverDeps): Promise<AppReadResult> {
  const unread = (problem: string): AppReadResult => ({read: {ok: false}, problem})
  if (host === undefined || host.trim() === '') {
    return unread(`${HOST_INPUT[app]} is not in config/hosts: run \`bun packages/cli/src/cli.ts vault configure\``)
  }
  try {
    HOST_VALIDATORS[app](host)
  } catch {
    return unread(`${HOST_INPUT[app]} in config/hosts is not a host name this command will connect to`)
  }

  let pins: string[]
  try {
    pins = (deps.pins ?? buildKnownHostsArgs)()
  } catch {
    return unread('the pinned SSH host keys were not found, so no connection was made')
  }

  const files = filesForApp(app)
  const reads = readsForApp(app, files)
  const script = buildReadScript(reads)

  // The operator tier: the kept session answers, so this asks no second Touch ID. The certificate lives five minutes and
  // is removed as soon as the one command ends.
  const opened = await openSshAccess(
    {app, tier: 'operator', command: COMMAND, target: app},
    {
      ...deps.ssh,
      client: {
        ...deps.ssh?.client,
        env: deps.ssh?.client?.env ?? deps.env,
        fetch: deps.ssh?.client?.fetch ?? deps.fetch,
        session: deps.ssh?.client?.session ?? deps.session,
        timeoutMs: deps.ssh?.client?.timeoutMs ?? deps.timeoutMs,
      },
    },
  )
  if (!opened.ok) return unread(`no SSH access was opened (${opened.reason})`)
  const ssh = opened.access
  // This command never connects on a static key or the agent: only the operator certificate it just signed.
  if (ssh.mode !== 'certificate') {
    ssh.cleanup()
    return unread(
      'no operator certificate was issued for this host (its certificate flag is off), so nothing was run: this command never uses a static key or the agent',
    )
  }

  try {
    const argv = [
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ConnectTimeout=15',
      ...pins,
      ...ssh.args,
      `${ssh.user}@${host}`,
      script,
    ]
    let result: ProcessResult
    try {
      result = await (deps.runRemote ?? defaultRemote)(argv, ssh.env)
    } catch {
      return unread('the SSH connection could not be run')
    }
    if (result.exitCode !== 0) return unread(`the SSH connection failed (exit ${result.exitCode})`)
    if (result.overflow === true || result.stdout.length > MAX_OUTPUT_BYTES) {
      return unread('the host answered with more than a deploy can have written, so the connection was stopped')
    }

    const parsed = parseReadOutput(
      result.stdout,
      reads.map(read => read.id),
    )
    const byFile = new Map<string, FileOutcome>()
    for (const [index, file] of files.entries()) {
      const outcome = parsed.get(reads[index]?.id ?? '')
      byFile.set(file, outcome ?? {kind: 'unreadable'})
    }
    return {read: {ok: true, files: byFile}}
  } finally {
    ssh.cleanup()
  }
}

async function readVariables(scope: VariableScope, deps: RecoverDeps): Promise<VariableRead> {
  const argv = [
    'gh',
    'variable',
    'list',
    '--repo',
    REPOSITORY,
    ...(scope === 'repository' ? [] : ['--env', scope]),
    '--json',
    'name,value',
  ]
  let result: ProcessResult
  try {
    result = await (deps.runGh ?? defaultGh)(argv, ghEnv(deps.env ?? process.env))
  } catch {
    return {ok: false}
  }
  if (result.exitCode !== 0 || result.overflow === true || result.stdout.length > MAX_OUTPUT_BYTES) return {ok: false}
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    return {ok: false}
  }
  const shape = z.array(z.object({name: z.string(), value: z.string()})).safeParse(parsed)
  if (!shape.success) return {ok: false}
  return {ok: true, values: new Map(shape.data.map(entry => [entry.name, entry.value]))}
}

// ─── The run ──────────────────────────────────────────────────────────────────

type Written = 'created' | 'present' | 'conflict' | 'would-create'
/** A record the store did not take: `not written` is proven, `outcome unknown` is a write whose answer was lost. */
type Failed = 'not written' | 'outcome unknown'

const RESULT_WORDS: Readonly<Record<Exclude<FindingResult, 'value' | 'disagree'>, string>> = {
  unset: 'unset on host',
  'unset-in-github': 'unset in GitHub',
  unreadable: 'unreadable',
  'not-recoverable': 'not recoverable',
}

const WRITTEN_WORDS: Readonly<Record<Written, string>> = {
  created: 'created',
  present: 'already present',
  conflict: 'conflict',
  'would-create': 'would create',
}

interface Row {
  name: string
  group: RecoverApp
  record: string
  source: string
  outcome: string
  note?: string | undefined
}

function table(rows: readonly Row[]): string[] {
  if (rows.length === 0) return []
  const width = (pick: (row: Row) => string): number => Math.max(...rows.map(row => pick(row).length))
  const nameWidth = width(row => row.name)
  const recordWidth = width(row => row.record)
  const sourceWidth = width(row => row.source)
  const outcomeWidth = width(row => row.outcome)
  return rows.map(
    row =>
      `  ${row.name.padEnd(nameWidth)}  ${row.record.padEnd(recordWidth)}  ${row.source.padEnd(sourceWidth)}  ${
        row.note === undefined ? row.outcome : `${row.outcome.padEnd(outcomeWidth)}  — ${row.note}`
      }`,
  )
}

function parseApps(app: string | undefined): RecoverApp[] | undefined {
  if (app === undefined) return [...RECOVER_APPS]
  return (RECOVER_APPS as readonly string[]).includes(app) ? [app as RecoverApp] : undefined
}

export async function runInputsRecover(options: RecoverOptions, deps: RecoverDeps = {}): Promise<InputsResult> {
  const manifest = deps.manifest ?? loadInputManifest()
  const apps = parseApps(options.app)
  if (apps === undefined) {
    return fail(`--app is one of ${RECOVER_APPS.join(', ')}, or left out for all three. Nothing was sent.`)
  }
  const dryRun = options.dryRun === true

  // The inputs this run can store: declared by the manifest, with a record. A name the manifest does not list is not ours.
  const recordOf = (name: string): string | undefined => manifest.inputs[name]?.record ?? undefined
  const inputs: InputRecovery[] = INPUT_RECOVERIES.filter(input => recordOf(input.name) !== undefined)
  const notRecoverable = Object.fromEntries(
    Object.entries(NOT_RECOVERABLE).filter(([name]) => recordOf(name) !== undefined),
  )

  const ready = await storeReady(deps, COMMAND)
  if (!ready.ok) return fail(ready.message)
  const opened = await operatorSession(deps, COMMAND)
  if (!opened.ok) return fail(opened.message)
  const session: StoreSession = opened.session
  const {api} = session

  // Every SSH step below reuses this session: `deps.session` is the store it was released from, or the shared one.
  const shared: RecoverDeps = {...deps, session: deps.session ?? sharedSessionStore()}

  const hosts = await readSecret(api, HOSTS_PATH)
  if (!hosts.ok && hosts.reason !== 'not-found') {
    return fail(
      describeRefusal(hosts.reason as Refusal, HOSTS_PATH, 'Nothing was read from a host and nothing was written.'),
    )
  }
  const hostValues = hosts.ok ? hosts.values : {}

  const reads: Parameters<typeof planRecovery>[1] = {apps: {}, variables: {}}
  const problems: string[] = []
  for (const app of apps) {
    const result = await readApp(app, hostValues[HOST_INPUT[app]], shared)
    reads.apps[app] = result.read
    if (result.problem !== undefined) problems.push(`${app}: not read — ${result.problem}`)
  }
  const unreadableScopes: VariableScope[] = []
  for (const scope of scopesForApps(apps, inputs)) {
    reads.variables[scope] = await readVariables(scope, shared)
    if (!reads.variables[scope]?.ok) {
      unreadableScopes.push(scope)
      problems.push(`gh var (${scope}): not read — \`gh\` could not list the variables`)
    }
  }

  const findings = planRecovery(apps, reads, inputs, notRecoverable)

  // What would be written, by record. Held in memory for the writes and nowhere else.
  const byRecord = new Map<string, Record<string, string>>()
  for (const finding of findings) {
    const record = recordOf(finding.name)
    if (finding.result !== 'value' || finding.value === undefined || record === undefined) continue
    byRecord.set(record, {...byRecord.get(record), [finding.name]: finding.value})
  }

  const written = new Map<string, Written>()
  const notAttempted = new Set<string>()
  const failed = new Map<string, Failed>()
  let abort: string | undefined

  // Every record is read before the first write, so a record the session may not read stops the run with nothing written.
  const held = new Map<string, Record<string, unknown>>()
  for (const record of [...byRecord.keys()].toSorted()) {
    const read = await readSecretRecord(api, record)
    if (!read.ok && read.reason !== 'not-found') {
      return fail(
        describeRefusal(read.reason as Exclude<SecretReadFailure, 'not-found'>, record, 'Nothing was written.'),
        [...problems],
      )
    }
    held.set(record, read.ok ? read.fields : {})
  }

  // A group is written whole or not at all. If the store holds any member with a different value, or only some of them,
  // none is written and the whole group is a conflict (checked here, against the records just read).
  const groupConflict = new Set<string>()
  for (const bundle of Object.keys(BUNDLES) as BundleName[]) {
    const members = findings.filter(finding => finding.bundle === bundle && finding.result === 'value')
    const states = members.map(member => {
      const current = held.get(recordOf(member.name) ?? '') ?? {}
      if (!(member.name in current)) return 'absent'
      return current[member.name] === member.value ? 'same' : 'differs'
    })
    if (states.every(state => state === 'absent') || states.every(state => state === 'same')) continue
    for (const member of members) {
      groupConflict.add(member.name)
      const fields = byRecord.get(recordOf(member.name) ?? '')
      if (fields !== undefined) delete fields[member.name]
    }
  }
  for (const [record, fields] of byRecord) if (Object.keys(fields).length === 0) byRecord.delete(record)

  if (dryRun) {
    for (const [record, fields] of byRecord) {
      const current = held.get(record) ?? {}
      for (const [name, value] of Object.entries(fields)) {
        written.set(name, name in current ? (current[name] === value ? 'present' : 'conflict') : 'would-create')
      }
    }
  } else {
    const records = [...byRecord.keys()].toSorted()
    for (const [position, record] of records.entries()) {
      const fields = byRecord.get(record) ?? {}
      const result = await ensureFields(api, record, fields)
      if (result.ok) {
        for (const [name, outcome] of Object.entries(result.outcomes)) {
          written.set(name, outcome === 'created' ? 'created' : outcome)
        }
        continue
      }
      // A lost answer says nothing about this record; every other failure is the store refusing it, so it is not written.
      for (const name of Object.keys(fields)) {
        failed.set(name, result.reason === 'unknown-outcome' ? 'outcome unknown' : 'not written')
      }
      for (const rest of records.slice(position + 1))
        for (const name of Object.keys(byRecord.get(rest) ?? {})) notAttempted.add(name)
      abort =
        result.reason === 'refused'
          ? `${record} may not hold what was asked: an address is never a host name in config/hosts, and the VPN address lives in vpn/address only. Nothing further was written.`
          : describeRefusal(
              result.reason,
              record,
              'Run `infra vault inputs recover` again: it reads each record first and every write is create-only, so a repeat cannot overwrite a stored value.',
            )
      break
    }
  }

  const rows: Row[] = findings.map(finding => {
    const record = recordOf(finding.name) ?? '—'
    const base = {name: finding.name, group: finding.group, record, source: finding.source, note: finding.note}
    if (finding.result === 'disagree') return {...base, outcome: 'conflict'}
    if (groupConflict.has(finding.name)) {
      return {
        ...base,
        outcome: 'conflict',
        note: 'it is written together with the others of its group, and the store holds a different or partial set, so none was written',
      }
    }
    if (finding.result !== 'value') return {...base, outcome: RESULT_WORDS[finding.result]}
    const failure = failed.get(finding.name)
    if (failure !== undefined) return {...base, outcome: failure}
    if (notAttempted.has(finding.name)) return {...base, outcome: 'not attempted'}
    const outcome = written.get(finding.name)
    return {...base, outcome: outcome === undefined ? 'not attempted' : WRITTEN_WORDS[outcome]}
  })

  const count = (outcome: string): number => rows.filter(row => row.outcome === outcome).length
  const names = (outcome: string): string[] => rows.filter(row => row.outcome === outcome).map(row => row.name)
  const isRequired = (name: string): boolean => manifest.inputs[name]?.requirement === 'required'

  const requiredUnreadable = rows
    .filter(row => row.outcome === 'unreadable' && isRequired(row.name))
    .map(row => row.name)
  const requiredMissing = rows
    .filter(
      row => ['unset on host', 'unset in GitHub', 'not recoverable'].includes(row.outcome) && isRequired(row.name),
    )
    .map(row => row.name)
  const conflicts = names('conflict')

  const lines: string[] = [
    `${dryRun ? 'Dry run. ' : ''}Recover ${apps.join(', ')} from ${apps.length === 1 ? 'its host' : 'their hosts'} and GitHub variables into ${ready.origin} (names, records and sources only; no value is shown)${dryRun ? '. Nothing is written.' : ''}`,
    ...problems,
    ...table(rows.filter(row => row.group === 'gateway')),
    ...table(rows.filter(row => row.group === 'dashboard')),
    ...table(rows.filter(row => row.group === 'traces')),
    `summary: ${[
      `${dryRun ? 'would create' : 'created'} ${dryRun ? count('would create') : count('created')}`,
      `already present ${count('already present')}`,
      `conflict ${count('conflict')}`,
      `unset on host ${count('unset on host')}`,
      `unset in GitHub ${count('unset in GitHub')}`,
      `unreadable ${count('unreadable')}`,
      `not recoverable ${count('not recoverable')}`,
      ...(count('not written') === 0 ? [] : [`not written ${count('not written')}`]),
      ...(count('outcome unknown') === 0 ? [] : [`outcome unknown ${count('outcome unknown')}`]),
      ...(count('not attempted') === 0 ? [] : [`not attempted ${count('not attempted')}`]),
    ].join(', ')}`,
    ...(requiredMissing.length === 0
      ? []
      : [
          `Required and not recovered: ${requiredMissing.join(', ')}. Enter each with \`infra vault inputs set <NAME>\`.`,
        ]),
  ]

  if (abort !== undefined) return fail(abort, lines)
  const failures: string[] = []
  if (conflicts.length > 0) {
    failures.push(
      `${conflicts.length} input(s) conflict, so nothing was written for them: ${conflicts.join(', ')}. Where the store holds a different value it was left unchanged: compare, then replace it with \`infra vault inputs set <NAME>\`. Where two sources disagreed, find which is current. No value is shown.`,
    )
  }
  for (const scope of unreadableScopes) {
    const dependants = inputs
      .filter(input =>
        input.sources.some(
          source => source.kind === 'variable' && source.scope === scope && apps.includes(sourceApp(source)),
        ),
      )
      .map(input => input.name)
    failures.push(
      `The GitHub variables for ${scope === 'repository' ? 'the repository' : `the ${scope} Environment`} could not be read, so these were neither stored nor ruled out (a host copy, where it was used, may differ from the original): ${dependants.join(', ')}. Check \`gh auth status\` and run this again.`,
    )
  }
  if (requiredUnreadable.length > 0) {
    failures.push(
      `${requiredUnreadable.length} required input(s) could not be read, so they were neither stored nor ruled out: ${requiredUnreadable.join(', ')}. Run this again, or enter each with \`infra vault inputs set <NAME>\`. No value is shown.`,
    )
  }
  if (failures.length > 0) return fail(failures.join(' '), lines)
  return {ok: true, lines}
}

// ─── Registration ─────────────────────────────────────────────────────────────

export async function vaultInputsRecoverAction(
  options: RecoverOptions,
  ctx: ActionCtx,
  deps: RecoverDeps = {},
): Promise<void> {
  report(ctx, await runInputsRecover(options, deps))
}

export function registerVaultInputsRecover(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault inputs recover',
      "Read back the operator inputs that live only on a deploy host or in a GitHub variable, and store them, create-only: the gateway, dashboard and trace hosts (read-only SSH over an operator certificate: the deploy's secret files, `.env`, the compose override and the PEMs) and the GitHub Environment variables (`gh variable list`; a GitHub secret cannot be read). A field already stored with the same value is already present, a different one is a conflict (left alone, exit 1), and an input a source cannot give is reported as unset on host, unset in GitHub, unreadable or not recoverable. Prints names, records and sources only, never a value. Needs the operator session: one Touch ID covers the certificate signing and the store writes. Run `infra vault inputs import` first, then this, then `infra vault inputs status`.",
    )
    .option(
      '--app [app]',
      z.string().describe('Recover one app only: gateway, dashboard or traces. Limits the SSH and GitHub reads to it.'),
    )
    .option(
      '--dry-run',
      'Read the hosts and GitHub and say what would be created, already present or conflict. Writes nothing.',
    )
    .example('infra vault inputs recover --dry-run')
    .example('infra vault inputs recover --app gateway')
    .action((options, ctx) => vaultInputsRecoverAction({app: options.app, dryRun: options.dryRun}, ctx))
}
