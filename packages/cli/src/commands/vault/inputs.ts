import type {InputManifest, ManifestInput} from '@marcusrbrown/infra-shared/vault/input-manifest'
import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {ClientDeps, StoreSession} from '../../lib/vault/client'
import type {SecretReadFailure, SecretWriteFailure} from '../../lib/vault/secrets'

import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseEnv} from 'node:util'

import {sharedSessionStore} from '../../lib/auth/session-store'
import {promptHidden} from '../../lib/prompt-hidden'
import {findRepoRoot} from '../../lib/repo-root'
import {openSession} from '../../lib/vault/client'
import {loadInputManifest} from '../../lib/vault/input-manifest'
import {ensureFields, readSecretRecord, setSecretField} from '../../lib/vault/secrets'
import {resolveVaultOrigin} from './host'
import {readVaultStatus} from './status'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * `infra vault inputs import | set | status`: how the operator's own inputs get into the store, and how to see what is
 * there. All three are CLI-only (never MCP): `import` reads the repo `.env`, `set` takes a value at a hidden prompt, and
 * every one of them opens the operator session.
 *
 * What they print is names and counts. A value is held in memory only as long as a write needs it, and no line, error or
 * log built here can carry one: the report is made from names, counts and the manifest's own words.
 *
 * Ahead of the session (and so ahead of the Touch ID prompt) each command asks the public endpoints whether the store is
 * up and unsealed. A sealed or unreachable store stops the command with the next step and nothing sent.
 */

export interface InputsDeps extends ClientDeps {
  manifest?: InputManifest | undefined
  /** Where the checkout is, for the `.env` at its root. Throws outside a checkout. */
  repoRoot?: (() => string) | undefined
  /** The text of a file, or `undefined` when there is none. Tests inject it: nothing else reads a `.env`. */
  readEnvFile?: ((path: string) => string | undefined) | undefined
  /** A hidden prompt. `undefined` is no terminal, or a cancel. */
  prompt?: ((message: string) => Promise<string | undefined>) | undefined
}

export type InputsResult = {ok: true; lines: string[]} | {ok: false; message: string; lines?: string[]}

const fail = (message: string, lines?: string[]): InputsResult => ({
  ok: false,
  message,
  ...(lines === undefined ? {} : {lines}),
})

const INPUT_NAME = /^[A-Z][A-Z\d_]*$/

// ─── The store: state, session, access ────────────────────────────────────────

async function storeReady(
  deps: InputsDeps,
  command: string,
): Promise<{ok: true; origin: string} | {ok: false; message: string}> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true') {
    return {
      ok: false,
      message: `\`infra ${command}\` is an operator command and does not run in GitHub Actions. Nothing was sent.`,
    }
  }
  let origin: string
  try {
    origin = resolveVaultOrigin(env)
  } catch (error) {
    return {ok: false, message: `${error instanceof Error ? error.message : String(error)} Nothing was sent.`}
  }
  const status = await readVaultStatus(origin, {
    ...(deps.fetch === undefined ? {} : {fetch: deps.fetch}),
    ...(deps.timeoutMs === undefined ? {} : {timeoutMs: deps.timeoutMs}),
  })
  switch (status.state) {
    case 'unreachable': {
      return {
        ok: false,
        message: 'The store could not be reached. Check it with `infra vault status`. Nothing was sent.',
      }
    }
    case 'sealed': {
      return {
        ok: false,
        message: 'The store is sealed. Unseal it with `infra vault unseal`, then run this again. Nothing was sent.',
      }
    }
    case 'uninitialized': {
      return {ok: false, message: 'The store is not initialised. Check it with `infra vault status`. Nothing was sent.'}
    }
    case 'unknown': {
      return {
        ok: false,
        message: 'The store did not answer as a running store. Check it with `infra vault status`. Nothing was sent.',
      }
    }
    case 'unsealed': {
      if (status.audit === 'blocked') {
        return {
          ok: false,
          message:
            "The store's audit device cannot write, so it refuses every request. Check it with `infra vault status`. Nothing was sent.",
        }
      }
      return {ok: true, origin}
    }
  }
}

async function operatorSession(
  deps: InputsDeps,
  command: string,
  target?: string,
): Promise<{ok: true; session: StoreSession} | {ok: false; message: string}> {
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

type Refusal = Exclude<SecretReadFailure, 'not-found'> | Exclude<SecretWriteFailure, 'not-found' | 'exists'>

/** One sentence for a record the store would not give or take. Names the record and the next step, never a value. */
function describeRefusal(reason: Refusal, record: string, suffix: string): string {
  switch (reason) {
    case 'denied': {
      return `The store refused access to ${record} (HTTP 403): the session has expired or been revoked, or the operator policy does not cover this record yet. Run \`infra login\`; if it persists, apply the policies with \`bun packages/cli/src/cli.ts vault configure\`. ${suffix}`
    }
    case 'unreachable': {
      return `The store could not be reached while working on ${record}. Check it with \`infra vault status\`. ${suffix}`
    }
    case 'refused': {
      return `${record} may not hold what was asked: an address is never a host name in config/hosts, and the VPN address lives in vpn/address only. ${suffix}`
    }
    case 'conflict': {
      return `${record} changed while this was being written (another write moved its version), so this command changed nothing. Run it again to set the value against the current record. ${suffix}`
    }
    case 'unknown-outcome': {
      return `The write to ${record} was sent and its answer was lost, and the store could not be read back, so it is not known whether it landed. Check \`infra vault status\`, then run this again: it reads the record first and will not write twice. ${suffix}`
    }
    case 'invalid-path': {
      return `${record} is not a path this command may use. ${suffix}`
    }
    case 'unexpected': {
      return `The store answered ${record} in a way this command does not understand. Check it with \`infra vault status\`. ${suffix}`
    }
  }
}

// ─── import ───────────────────────────────────────────────────────────────────

export interface ImportOptions {
  dryRun?: boolean | undefined
}

/** Why an input is not imported from `.env`, in the manifest's terms. */
function whyNotImported(input: ManifestInput): string {
  switch (input.recovery) {
    case 'configure': {
      return 'written by `vault configure` from apps/vault/config/hosts.json'
    }
    case 'host-file': {
      return 'recovered from the host that holds it, or entered with `infra vault inputs set`'
    }
    case 're-entry': {
      return 'enter it with `infra vault inputs set`'
    }
    case 'offline-kit': {
      return "the vault's own input: offline kit only, never stored"
    }
    case 'ci-only': {
      return 'exists only in a GitHub Environment or a workflow, not stored'
    }
    case 'env-import': {
      return 'imported'
    }
  }
}

const SKIP_WORDS = {
  unread: 'no code reads it',
  'per-run-override': 'a per-run override, never stored',
} as const

interface ImportPlan {
  /** record → the values to add. In memory for the writes only; never put in a line. */
  byRecord: Map<string, Record<string, string>>
  absent: {name: string; requirement: string}[]
  skipped: {name: string; why: string}[]
}

function planImport(manifest: InputManifest, source: Record<string, string | undefined>): ImportPlan {
  const plan: ImportPlan = {byRecord: new Map(), absent: [], skipped: []}
  for (const input of Object.values(manifest.inputs).toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (input.record === null || input.recovery !== 'env-import') {
      plan.skipped.push({name: input.name, why: whyNotImported(input)})
      continue
    }
    const value = source[input.name]
    if (value === undefined || value.trim() === '') {
      plan.absent.push({name: input.name, requirement: input.requirement === 'optional' ? 'optional' : 'required'})
      continue
    }
    const fields = plan.byRecord.get(input.record) ?? {}
    fields[input.name] = value
    plan.byRecord.set(input.record, fields)
  }
  for (const entry of Object.values(manifest.skipped).toSorted((a, b) => a.name.localeCompare(b.name))) {
    plan.skipped.push({name: entry.name, why: SKIP_WORDS[entry.reason]})
  }
  return plan
}

function skippedLines(skipped: readonly {name: string; why: string}[]): string[] {
  if (skipped.length === 0) return []
  const byWhy = new Map<string, string[]>()
  for (const {name, why} of skipped) byWhy.set(why, [...(byWhy.get(why) ?? []), name])
  return [`skipped (${skipped.length}):`, ...[...byWhy].map(([why, names]) => `  ${names.join(', ')} — ${why}`)]
}

function defaultRead(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

export async function runInputsImport(options: ImportOptions, deps: InputsDeps = {}): Promise<InputsResult> {
  const manifest = deps.manifest ?? loadInputManifest()
  let envPath: string
  try {
    envPath = join((deps.repoRoot ?? findRepoRoot)(), '.env')
  } catch {
    return fail(
      '`vault inputs import` reads the repo .env and runs from a marcusrbrown/infra checkout. Nothing was sent.',
    )
  }
  const text = (deps.readEnvFile ?? defaultRead)(envPath)
  if (text === undefined) {
    return fail(
      `There is no .env at ${envPath}, so there is nothing to import. Enter an input with \`infra vault inputs set <NAME>\`. Nothing was sent.`,
    )
  }
  const plan = planImport(manifest, parseEnv(text))

  const absentLines =
    plan.absent.length === 0
      ? []
      : [
          `absent at source (${plan.absent.length}): ${plan.absent.map(entry => `${entry.name} (${entry.requirement})`).join(', ')}`,
        ]
  const requiredAbsent = plan.absent.filter(entry => entry.requirement === 'required').map(entry => entry.name)
  const absentAdvice =
    requiredAbsent.length === 0
      ? []
      : [
          `Required and absent: ${requiredAbsent.join(', ')}. Add them to .env and run this again, or enter each with \`infra vault inputs set <NAME>\`.`,
        ]
  const header = `Import from ${envPath} (names and counts only; no value is shown)`

  if (options.dryRun === true) {
    const records = [...plan.byRecord].toSorted(([a], [b]) => a.localeCompare(b))
    return {
      ok: true,
      lines: [
        `Dry run. ${header}. Nothing is read from or sent to the store.`,
        ...(records.length === 0
          ? ['Nothing to write.']
          : [
              'Would add, create-only, to each record:',
              ...records.map(([record, fields]) => `  ${record}: ${Object.keys(fields).join(', ')}`),
            ]),
        ...absentLines,
        ...absentAdvice,
        ...skippedLines(plan.skipped),
      ],
    }
  }

  const created: string[] = []
  const present: string[] = []
  const conflict: string[] = []
  const failed = new Map<string, string[]>()
  const notAttempted: string[] = []
  const origin: {value?: string} = {}

  const report = (): string[] => [
    header + (origin.value === undefined ? '' : ` into ${origin.value}`),
    ...(created.length === 0 ? [] : [`created (${created.length}): ${created.toSorted().join(', ')}`]),
    ...(present.length === 0 ? [] : [`already present (${present.length}): ${present.toSorted().join(', ')}`]),
    ...(conflict.length === 0
      ? []
      : [
          `conflict (${conflict.length}): ${conflict.toSorted().join(', ')} — the store holds a different value; it was left as it is. Replace it with \`infra vault inputs set <NAME>\`.`,
        ]),
    ...[...failed].map(([why, names]) => `${why} (${names.length}): ${names.toSorted().join(', ')}`),
    ...(notAttempted.length === 0
      ? []
      : [`not attempted (${notAttempted.length}): ${notAttempted.toSorted().join(', ')}`]),
    ...absentLines,
    ...absentAdvice,
    ...skippedLines(plan.skipped),
  ]

  if (plan.byRecord.size === 0) {
    return {ok: true, lines: [...report(), 'Nothing to write.']}
  }

  const ready = await storeReady(deps, 'vault inputs import')
  if (!ready.ok) return fail(ready.message)
  origin.value = ready.origin
  const opened = await operatorSession(deps, 'vault inputs import')
  if (!opened.ok) return fail(opened.message)
  const {api} = opened.session

  const records = [...plan.byRecord.keys()].toSorted()
  // Every record is read before the first write: a record the session may not read (or a store that errors) stops the
  // run with nothing written, instead of half of it.
  for (const record of records) {
    const read = await readSecretRecord(api, record)
    if (!read.ok && read.reason !== 'not-found') {
      return fail(describeRefusal(read.reason as Refusal, record, 'Nothing was written.'))
    }
  }

  for (const [position, record] of records.entries()) {
    const fields = plan.byRecord.get(record) ?? {}
    const names = Object.keys(fields)
    const result = await ensureFields(api, record, fields)
    if (result.ok) {
      for (const [name, outcome] of Object.entries(result.outcomes)) {
        if (outcome === 'created') created.push(name)
        else if (outcome === 'present') present.push(name)
        else conflict.push(name)
      }
      continue
    }
    const why =
      result.reason === 'refused'
        ? 'refused (an address is not a host name, and the VPN address has its own record)'
        : `failed: ${result.reason}`
    failed.set(why, [...(failed.get(why) ?? []), ...names])
    if (result.reason !== 'refused') {
      // The store itself is in trouble: the rest are not tried, and a rerun is safe.
      for (const rest of records.slice(position + 1)) notAttempted.push(...Object.keys(plan.byRecord.get(rest) ?? {}))
      return fail(
        `${describeRefusal(result.reason, record, 'Run `infra vault inputs import` again: it reads each record first and never writes a value twice.')}`,
        report(),
      )
    }
  }
  if (failed.size > 0) {
    return fail(
      'Some names were refused and not written. Nothing else is affected. Fix them and run `infra vault inputs import` again.',
      report(),
    )
  }
  return {ok: true, lines: report()}
}

// ─── set ──────────────────────────────────────────────────────────────────────

export interface SetOptions {
  name: string
}

/** Where a name that cannot be set comes from, in the manifest's words. */
function cannotSet(manifest: InputManifest, name: string): string | undefined {
  const input = manifest.inputs[name]
  if (input === undefined) {
    const skipped = manifest.skipped[name]
    if (skipped !== undefined) return `${name} is not stored: ${SKIP_WORDS[skipped.reason]}.`
    return `${name} is not in apps/vault/config/inputs.json, so the store has no record for it. Add it to the manifest (and the policies) first.`
  }
  switch (input.recovery) {
    case 'offline-kit': {
      return `${name} is one of the vault's own inputs: it comes from the offline kit and is never stored. Pass it to the vault commands from the kit.`
    }
    case 'ci-only': {
      return `${name} exists only in a GitHub Environment or a workflow and is not stored here.`
    }
    case 'configure': {
      return `${name} is a host name \`vault configure\` writes from apps/vault/config/hosts.json. Edit that file and run \`bun packages/cli/src/cli.ts vault configure\`.`
    }
    default: {
      return undefined
    }
  }
}

export async function runInputsSet(options: SetOptions, deps: InputsDeps = {}): Promise<InputsResult> {
  const manifest = deps.manifest ?? loadInputManifest()
  const {name} = options
  if (!INPUT_NAME.test(name))
    return fail('An input name is upper-case letters, digits and underscores. Nothing was sent.')
  const refused = cannotSet(manifest, name)
  if (refused !== undefined) return fail(`${refused} Nothing was sent.`)
  const input = manifest.inputs[name]
  const record = input?.record
  if (input === undefined || record === null || record === undefined)
    return fail(`${name} has no store record. Nothing was sent.`)

  const ready = await storeReady(deps, 'vault inputs set')
  if (!ready.ok) return fail(ready.message)

  const answer = await (deps.prompt ?? promptHidden)(`Value for ${name} (hidden; it is stored in ${record})`)
  if (answer === undefined) {
    return fail(
      'No value was entered: this needs a terminal for the hidden prompt, and a cancel enters nothing. Nothing was sent.',
    )
  }
  // The terminal's own line ending is not part of the value. Nothing else is changed.
  const value = answer.replace(/[\r\n]+$/, '')
  if (value === '') return fail('No value was entered. Nothing was sent.')

  const opened = await operatorSession(deps, 'vault inputs set', name)
  if (!opened.ok) return fail(opened.message)

  const result = await setSecretField(opened.session.api, record, name, value)
  if (!result.ok) {
    if (result.reason === 'not-found') return fail(`${record} is not in the store. Nothing was written.`)
    if (result.reason === 'refused') {
      return fail(
        `${name} may not be stored in ${record}: an address is never a host name in config/hosts, and the VPN address lives in vpn/address only. Nothing was written. The value was not shown.`,
      )
    }
    return fail(describeRefusal(result.reason, record, 'The value was not shown.'))
  }
  return {
    ok: true,
    lines: [
      `${result.created ? `Created ${record} with` : 'Set'} ${name}${result.created ? '' : ` in ${record}`}${result.confirmedByReadBack ? ' (the answer was lost; a read back confirmed it)' : ''}. The value was not shown. The record's other fields are unchanged.`,
      input.uses.length === 0
        ? 'No command resolves it from the store yet.'
        : `Read by: ${input.uses.join(', ')}. See docs/runbooks/vault.md for when each picks up the change.`,
    ],
  }
}

// ─── status ───────────────────────────────────────────────────────────────────

export interface StatusOptions {
  json?: boolean | undefined
}

/** The command that fills a missing input, by its recovery source. */
function recoveryStep(recovery: string, name: string): string {
  if (recovery === 'env-import') return ` — \`infra vault inputs import\`, or \`infra vault inputs set ${name}\``
  if (recovery === 'configure') return ' — `vault configure`'
  if (recovery === 'host-file') return ` — read it from its host, or \`infra vault inputs set ${name}\``
  return ` — \`infra vault inputs set ${name}\``
}

export async function runInputsStatus(options: StatusOptions, deps: InputsDeps = {}): Promise<InputsResult> {
  const manifest = deps.manifest ?? loadInputManifest()
  const ready = await storeReady(deps, 'vault inputs status')
  if (!ready.ok) return fail(ready.message)
  const opened = await operatorSession(deps, 'vault inputs status')
  if (!opened.ok) return fail(opened.message)
  const {api} = opened.session

  interface Coverage {
    record: string
    present: string[]
    missing: {name: string; requirement: string; recovery: string}[]
  }
  const coverage: Coverage[] = []
  for (const record of Object.keys(manifest.records).toSorted()) {
    const read = await readSecretRecord(api, record)
    if (!read.ok && read.reason !== 'not-found') {
      return fail(describeRefusal(read.reason as Refusal, record, 'Nothing was written.'))
    }
    const held = read.ok ? read.fields : {}
    const entry: Coverage = {record, present: [], missing: []}
    for (const input of Object.values(manifest.inputs).filter(candidate => candidate.record === record)) {
      const value = held[input.name]
      if (typeof value === 'string' && value.trim() !== '') entry.present.push(input.name)
      else entry.missing.push({name: input.name, requirement: input.requirement, recovery: input.recovery})
    }
    entry.present.sort()
    entry.missing.sort((a, b) => a.name.localeCompare(b.name))
    coverage.push(entry)
  }

  const neverStored: Record<string, string[]> = {}
  for (const input of Object.values(manifest.inputs).toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (input.record === null) neverStored[input.recovery] = [...(neverStored[input.recovery] ?? []), input.name]
  }
  const skipped = Object.keys(manifest.skipped).toSorted()

  if (options.json === true) {
    return {ok: true, lines: [JSON.stringify({records: coverage, neverStored, skipped}, undefined, 2)]}
  }

  const lines = [`Coverage of apps/vault/config/inputs.json in ${ready.origin} (names only; no value is read out)`]
  let requiredMissing = 0
  for (const entry of coverage) {
    const total = entry.present.length + entry.missing.length
    lines.push(`${entry.record}  ${entry.present.length} of ${total} present`)
    const required = entry.missing.filter(item => item.requirement !== 'optional')
    const optional = entry.missing.filter(item => item.requirement === 'optional')
    requiredMissing += required.length
    for (const item of required) {
      lines.push(
        `  missing ${item.name} (${item.requirement}; recovery: ${item.recovery}${recoveryStep(item.recovery, item.name)})`,
      )
    }
    if (optional.length > 0) {
      lines.push(`  optional, missing: ${optional.map(item => `${item.name} (${item.recovery})`).join(', ')}`)
    }
  }
  for (const [recovery, names] of Object.entries(neverStored)) {
    lines.push(`not stored — ${recovery} (${names.length}): ${names.join(', ')}`)
  }
  if (skipped.length > 0) lines.push(`skipped (${skipped.length}): ${skipped.join(', ')}`)
  lines.push(
    requiredMissing === 0
      ? 'Every required input in the manifest is in the store.'
      : `${requiredMissing} required input(s) are missing. Fill them with \`infra vault inputs import\` or \`infra vault inputs set <NAME>\`.`,
  )
  return {ok: true, lines}
}

// ─── actions and registration ─────────────────────────────────────────────────

function report(ctx: ActionCtx, result: InputsResult): void {
  if (result.ok) {
    for (const line of result.lines) ctx.console.log(line)
    return
  }
  for (const line of result.lines ?? []) ctx.console.log(line)
  ctx.console.error(result.message)
  ctx.process.exit(1)
}

export async function vaultInputsImportAction(
  options: ImportOptions,
  ctx: ActionCtx,
  deps: InputsDeps = {},
): Promise<void> {
  report(ctx, await runInputsImport(options, deps))
}

export async function vaultInputsSetAction(options: SetOptions, ctx: ActionCtx, deps: InputsDeps = {}): Promise<void> {
  report(ctx, await runInputsSet(options, deps))
}

export async function vaultInputsStatusAction(
  options: StatusOptions,
  ctx: ActionCtx,
  deps: InputsDeps = {},
): Promise<void> {
  report(ctx, await runInputsStatus(options, deps))
}

export function registerVaultInputs(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault inputs import',
      "Write the operator inputs the manifest (apps/vault/config/inputs.json) lists from the repo .env into the store, create-only: a record is created with check-and-set, and a field already there is never overwritten (same value: already present; different: conflict, left alone). Reads the .env by name in memory and prints names and counts only. Reports created, already present, conflict, absent at source and skipped, and is safe to run again. The six keys no code reads, the vault's own inputs and anything that exists only in GitHub are skipped by name. Runs from a checkout. Needs the operator session (Touch ID once).",
    )
    .option('--dry-run', 'Show which names would be written to which record, from the .env alone. Contacts nothing.')
    .example('infra vault inputs import --dry-run')
    .example('infra vault inputs import')
    .action((options, ctx) => vaultInputsImportAction({dryRun: options.dryRun}, ctx))

  cli
    .command(
      'vault inputs set <name>',
      "Set one input in the store at a hidden prompt (the value is never an argument): a version-checked write that keeps the record's other fields, and creates the record if it is not there. Refuses an input the store never holds (the vault's own, or only in GitHub) and a host name `vault configure` owns. Needs the operator session (Touch ID once).",
    )
    .example('infra vault inputs set CLIPROXY_MANAGEMENT_KEY')
    .action((name, _options, ctx) => vaultInputsSetAction({name}, ctx))

  cli
    .command(
      'vault inputs status',
      "List the manifest's inputs by store record: how many are present, which required ones are missing and their recovery source. Names and coverage only, never a value. Needs the operator session (Touch ID once).",
    )
    .option(
      '--json',
      'Output one JSON object: records (present, missing with requirement and recovery), neverStored, skipped.',
    )
    .action((options, ctx) => vaultInputsStatusAction({json: options.json}, ctx))
}
