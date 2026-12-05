/// <reference types="bun" />

import type {goke} from 'goke'

import type {ActionCtx} from '../../../lib/action-ctx'
import type {CommandResult} from '../setup-core/gh'
import type {SystematicWiringReport} from '../setup-core/workflow-analyzer'
import type {FetchLike, PreparedProfilePayload, ProfileSchema} from './systematic-profile'
import type {StepVersionCheck} from './systematic-version-check'

import {z} from 'zod'

import {applyGhValue, assertGhAuthenticated, assertRepoAccess, runGh} from '../setup-core/gh'
import {
  checkSystematicWiring,
  describeSystematicNote,
  describeSystematicWiringState,
  summarizeSystematicWiring,
} from '../setup-core/workflow-analyzer'
import {
  describeProfileError,
  loadProfileSchema,
  loadUserConfig,
  parseProviderAllowlist,
  prepareProfilePayload,
  SystematicProfileError,
} from './systematic-profile'
import {
  createVersionChecker,
  describeRejection,
  describeVersionChecks,
  rejectedChecks,
} from './systematic-version-check'

/**
 * `agent plugin systematic`: publish a named Systematic routing profile from the operator's user
 * config as each target repository's `FRO_BOT_SYSTEMATIC_CONFIG` variable.
 *
 * Two phases, split the way `agent storage` splits them:
 *   - prepare: resolve targets, load the user config and schema once, validate every payload, then
 *     per repository check access, read the current value and diff it. No writes. Any validation
 *     failure ends the run here, before the first write.
 *   - apply (skipped with `--plan`): set the variable for each changed repository and read it back.
 *
 * Each repository's pinned `fro-bot/agent` is also checked: the Systematic it loads must parse the
 * payload (`systematic-version-check.ts`). A plan warns; an apply fails the repository before its write.
 *
 * The payload is routing only and holds no secrets, so it is passed to `gh variable set --body`
 * like infra's other variables. The command never edits a target repository's workflows; wiring
 * gaps are reported, not fixed.
 */

// ─── Constants ────────────────────────────────────────────────────────────────

export const SYSTEMATIC_VARIABLE_NAME = 'FRO_BOT_SYSTEMATIC_CONFIG'

/**
 * Repositories processed at once. Each wiring check fans out five workflow fetches of its own
 * (Unit 2), so three repositories keep the `gh` subprocess count near fifteen.
 */
const REPO_CONCURRENCY = 3

const REPO_FORMAT = /^[A-Z\d][\w.-]*\/[\w.-]+$/i

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SystematicSyncOptions {
  /** `OWNER/REPO` targets: repeatable, each entry may also be a comma list. Required with `profile`. */
  repo?: readonly string[] | string | undefined
  /** Profile published to every `--repo` target. Required with `repo`. */
  profile?: string | undefined
  /** Systematic user config file; default `~/.config/opencode/systematic.{jsonc,json}`. */
  userConfig?: string | undefined
  /** Comma-separated provider allowlist; default `anthropic,openai`. */
  providers?: string | undefined
  /** Local copy of Systematic's config schema, for offline use. */
  schemaFile?: string | undefined
  plan?: boolean | undefined
  dryRun?: boolean | undefined
  /** Print one JSON document on stdout instead of the text report. */
  json?: boolean | undefined
}

export interface SystematicSyncDeps {
  /** The `gh` seam used to list variables. */
  runGh?: (args: string[]) => Promise<CommandResult>
  applyGhValue?: typeof applyGhValue
  assertGhAuthenticated?: () => Promise<void>
  assertRepoAccess?: (repo: string) => Promise<void>
  checkWiring?: (repo: string) => Promise<SystematicWiringReport>
  /** Schema fetch seam. */
  fetch?: FetchLike
  /** Returns the file text, or `undefined` when the file does not exist. */
  readText?: (path: string) => Promise<string | undefined>
  concurrency?: number
  /**
   * Payloads an earlier run already validated, keyed by profile (`SystematicSyncResult.payloads`).
   * They are written as they are: the user config and schema are not read again, so a write
   * publishes exactly what the operator was shown. The remote variable is still read to diff and to verify.
   */
  payloads?: ReadonlyMap<string, PreparedProfilePayload>
}

export type RepoOutcome =
  | {kind: 'unchanged'}
  | {kind: 'created'; applied: boolean; note?: string}
  | {kind: 'updated'; applied: boolean; note?: string}
  /** `outcomeUnknown`: a write may have landed, and the readback could not say. */
  | {kind: 'failed'; reason: string; outcomeUnknown?: boolean}
  | {kind: 'skipped'; reason: string}

export type WiringResult = {kind: 'checked'; report: SystematicWiringReport} | {kind: 'failed'; reason: string}

export interface RepoResult {
  repo: string
  profile: string
  outcome: RepoOutcome
  wiring: WiringResult
  /** One entry per agent step that would receive the profile; empty when none, or the wiring is unknown. */
  versionCheck: readonly StepVersionCheck[]
}

export interface SystematicSyncResult {
  mode: 'plan' | 'apply'
  repos: readonly RepoResult[]
  /** The validated payload per profile, ready to pass back as `SystematicSyncDeps.payloads`. */
  payloads: ReadonlyMap<string, PreparedProfilePayload>
}

export class SystematicSyncAbort extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SystematicSyncAbort'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ─── Targets ──────────────────────────────────────────────────────────────────

export interface Target {
  repo: string
  profile: string
}

/** `--repo` is repeatable and each entry may be a comma list; empty entries and duplicates drop out. */
export function parseRepoList(input: readonly string[] | string | undefined): string[] {
  if (input === undefined) return []
  const entries = (typeof input === 'string' ? [input] : input)
    .flatMap(entry => entry.split(','))
    .map(entry => entry.trim())
    .filter(Boolean)

  const invalid = entries.filter(entry => !REPO_FORMAT.test(entry))
  if (invalid.length > 0) {
    throw new SystematicSyncAbort(`--repo must be in OWNER/REPO format: ${invalid.join(', ')}`)
  }

  const seen = new Set<string>()
  return entries.filter(entry => {
    const key = entry.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Decide which repositories to publish to and with which profile. The command has one mode: every
 * `--repo` target gets the `--profile` profile, and both are required. Every failure here is a
 * usage error raised before any `gh` call.
 */
export function resolveTargets(options: SystematicSyncOptions): Target[] {
  const repos = parseRepoList(options.repo)
  const profile = options.profile?.trim()

  if (options.repo === undefined && options.profile === undefined) {
    throw new SystematicSyncAbort(
      'Name what to publish: pass --repo OWNER/REPO and --profile NAME. --repo is repeatable, or takes a comma list.',
    )
  }
  if (options.repo !== undefined && repos.length === 0) {
    throw new SystematicSyncAbort('--repo names no repository; pass OWNER/REPO (repeatable, or a comma list).')
  }
  if (options.profile !== undefined && profile === '') {
    throw new SystematicSyncAbort('--profile must not be empty.')
  }
  if (repos.length === 0) {
    throw new SystematicSyncAbort('--repo OWNER/REPO is required with --profile.')
  }
  if (profile === undefined) {
    throw new SystematicSyncAbort('--profile NAME is required with --repo.')
  }
  return repos.map(repo => ({repo, profile}))
}

// ─── Payload validation (no writes) ───────────────────────────────────────────

/**
 * Prepare every distinct profile once. Any failure aborts the run, naming every repository that
 * would have used a failing profile; nothing has been written at this point.
 */
export function preparePayloads(
  targets: readonly Target[],
  config: unknown,
  schema: ProfileSchema,
  providers: readonly string[] | undefined,
): Map<string, PreparedProfilePayload> {
  const prepared = new Map<string, PreparedProfilePayload>()
  const failures: {profile: string; repos: string[]; message: string}[] = []

  for (const profile of new Set(targets.map(target => target.profile))) {
    try {
      prepared.set(
        profile,
        prepareProfilePayload({profile, config, schema, ...(providers === undefined ? {} : {providers})}),
      )
    } catch (error) {
      if (!(error instanceof SystematicProfileError)) throw error
      failures.push({
        profile,
        repos: targets.filter(target => target.profile === profile).map(target => target.repo),
        message: describeProfileError(error.detail),
      })
    }
  }

  if (failures.length > 0) {
    throw new SystematicSyncAbort(
      [
        `Profile validation failed; nothing was written.`,
        ...failures.flatMap(failure => [`Used by ${failure.repos.join(', ')}:`, failure.message]),
      ].join('\n'),
    )
  }
  return prepared
}

// ─── Variable state ───────────────────────────────────────────────────────────

const variableListSchema = z.array(z.object({name: z.string(), value: z.string()}))

export type VariableRead = {ok: true; value: string | undefined} | {ok: false; reason: string}

/**
 * Read the current value. A failed or malformed listing is a failure, never "absent": an empty
 * answer from a broken listing must not turn an update into a create.
 */
export async function readSystematicVariable(
  repo: string,
  gh: (args: string[]) => Promise<CommandResult>,
): Promise<VariableRead> {
  let result: CommandResult
  try {
    result = await gh(['variable', 'list', '--repo', repo, '--json', 'name,value'])
  } catch (error) {
    return {ok: false, reason: `unable to list variables: ${errorMessage(error)}`}
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      reason: `unable to list variables: ${result.stderr.trim() || `gh exited with code ${result.exitCode}`}`,
    }
  }

  let json: unknown
  try {
    json = JSON.parse(result.stdout)
  } catch {
    return {ok: false, reason: 'variable list was not valid JSON'}
  }
  const parsed = variableListSchema.safeParse(json)
  if (!parsed.success) return {ok: false, reason: 'variable list had an unexpected shape'}

  const wanted = SYSTEMATIC_VARIABLE_NAME.toUpperCase()
  const entry = parsed.data.find(variable => variable.name.toUpperCase() === wanted)
  return {ok: true, value: entry?.value}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Semantic JSON equality: object key order is irrelevant, array order is not. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]))
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a)
    return (
      keys.length === Object.keys(b).length &&
      keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key], b[key]))
    )
  }
  return false
}

type CurrentState = {action: 'unchanged'} | {action: 'create'} | {action: 'update'; note?: string}

function compareCurrent(current: string | undefined, desired: PreparedProfilePayload): CurrentState {
  if (current === undefined) return {action: 'create'}
  let parsed: unknown
  try {
    parsed = JSON.parse(current)
  } catch {
    return {action: 'update', note: 'current value is not valid JSON'}
  }
  return jsonEqual(parsed, desired.payload) ? {action: 'unchanged'} : {action: 'update'}
}

// ─── Prepare, per repository ──────────────────────────────────────────────────

type PreparedRepo =
  | {kind: 'write'; target: Target; desired: PreparedProfilePayload; action: 'create' | 'update'; note?: string}
  | {kind: 'done'; target: Target; outcome: RepoOutcome}

async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({length: items.length})
  let next = 0
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next
      next += 1
      const item = items[index]
      if (item === undefined) continue
      results[index] = await run(item)
    }
  }
  await Promise.all(Array.from({length: Math.min(Math.max(limit, 1), items.length)}, worker))
  return results
}

async function prepareRepo(
  target: Target,
  desired: PreparedProfilePayload,
  gh: (args: string[]) => Promise<CommandResult>,
  deps: SystematicSyncDeps,
): Promise<PreparedRepo> {
  try {
    await (deps.assertRepoAccess ?? assertRepoAccess)(target.repo)
  } catch (error) {
    return {kind: 'done', target, outcome: {kind: 'skipped', reason: errorMessage(error)}}
  }

  const current = await readSystematicVariable(target.repo, gh)
  if (!current.ok) return {kind: 'done', target, outcome: {kind: 'failed', reason: current.reason}}

  const state = compareCurrent(current.value, desired)
  if (state.action === 'unchanged') return {kind: 'done', target, outcome: {kind: 'unchanged'}}
  return {
    kind: 'write',
    target,
    desired,
    action: state.action,
    ...(state.action === 'update' && state.note !== undefined ? {note: state.note} : {}),
  }
}

// ─── Apply, per repository ────────────────────────────────────────────────────

async function applyRepo(
  prepared: Extract<PreparedRepo, {kind: 'write'}>,
  gh: (args: string[]) => Promise<CommandResult>,
  deps: SystematicSyncDeps,
): Promise<RepoOutcome> {
  const {target, desired} = prepared
  let writeError: string | undefined
  try {
    await (deps.applyGhValue ?? applyGhValue)('variable', SYSTEMATIC_VARIABLE_NAME, target.repo, desired.json)
  } catch (error) {
    writeError = errorMessage(error)
  }

  const readback = await readSystematicVariable(target.repo, gh)

  // A call that errored may still have landed (a timeout after GitHub accepted it), so the readback
  // decides: the desired value is a write, the old value is not, and no answer is an unknown outcome.
  if (writeError !== undefined) {
    if (!readback.ok) {
      return {
        kind: 'failed',
        reason: `write outcome unknown: the write call errored (${writeError}) and the readback failed (${readback.reason}); check the variable before relying on it`,
        outcomeUnknown: true,
      }
    }
    if (readback.value === undefined || compareCurrent(readback.value, desired).action !== 'unchanged') {
      return {kind: 'failed', reason: `write failed: ${writeError} (the readback shows it was not written)`}
    }
  } else if (!readback.ok) {
    return {
      kind: 'failed',
      reason: `written, but the readback failed (${readback.reason}); verify before relying on it`,
      outcomeUnknown: true,
    }
  } else if (readback.value === undefined) {
    return {kind: 'failed', reason: 'written, but the readback did not find the variable', outcomeUnknown: true}
  } else if (compareCurrent(readback.value, desired).action !== 'unchanged') {
    return {
      kind: 'failed',
      reason: 'written, but the readback differs from the value written',
      outcomeUnknown: true,
    }
  }

  const note = [
    ...(writeError === undefined
      ? []
      : [`the write call errored (${writeError}), but the readback shows the value is present`]),
    ...(prepared.action === 'update' && prepared.note !== undefined ? [prepared.note] : []),
  ].join('; ')
  const noteField = note === '' ? {} : {note}
  return prepared.action === 'create'
    ? {kind: 'created', applied: true, ...noteField}
    : {kind: 'updated', applied: true, ...noteField}
}

// ─── Entry point ──────────────────────────────────────────────────────────────

function describeRejectedStep(check: StepVersionCheck): string {
  return `${check.label}: ${describeRejection(check)}`
}

async function checkWiringSafely(repo: string, deps: SystematicSyncDeps): Promise<WiringResult> {
  try {
    const report = await (deps.checkWiring
      ? deps.checkWiring(repo)
      : checkSystematicWiring(repo, deps.runGh ? {runGh: deps.runGh} : {}))
    return {kind: 'checked', report}
  } catch (error) {
    return {kind: 'failed', reason: errorMessage(error)}
  }
}

/** Read the user config and schema once and validate every distinct profile (no writes). */
async function loadPayloads(
  options: SystematicSyncOptions,
  deps: SystematicSyncDeps,
  targets: readonly Target[],
  providers: readonly string[] | undefined,
): Promise<ReadonlyMap<string, PreparedProfilePayload>> {
  const loaded = await loadUserConfig({
    ...(options.userConfig === undefined ? {} : {path: options.userConfig}),
    ...(deps.readText === undefined ? {} : {readText: deps.readText}),
  })
  const schema = await loadProfileSchema({
    ...(options.schemaFile === undefined ? {} : {schemaFile: options.schemaFile}),
    ...(deps.fetch === undefined ? {} : {fetch: deps.fetch}),
    ...(deps.readText === undefined ? {} : {readText: deps.readText}),
  })
  return preparePayloads(targets, loaded.config, schema, providers)
}

/**
 * Prepare (never writes), then apply unless `--plan`. Throws `SystematicSyncAbort` or
 * `SystematicProfileError` for anything that must stop the run before a write; per-repository
 * problems come back as outcomes.
 */
export async function runSystematicSync(
  options: SystematicSyncOptions,
  deps: SystematicSyncDeps = {},
): Promise<SystematicSyncResult> {
  const plan = Boolean(options.plan || options.dryRun)
  const gh = deps.runGh ?? runGh
  const versions = createVersionChecker(gh)

  // Usage and validation first: every check here is offline, so a bad flag, a missing target or
  // a profile that does not validate stops the run before the first `gh` call.
  const providers = options.providers === undefined ? undefined : parseProviderAllowlist(options.providers)
  const targets = resolveTargets(options)
  const payloads = deps.payloads ?? (await loadPayloads(options, deps, targets, providers))

  await (deps.assertGhAuthenticated ?? assertGhAuthenticated)()

  const prepared = await mapLimit(targets, deps.concurrency ?? REPO_CONCURRENCY, async target => {
    const desired = payloads.get(target.profile)
    if (desired === undefined) throw new SystematicSyncAbort(`No prepared payload for profile "${target.profile}".`)
    const [repo, wiring] = await Promise.all([
      prepareRepo(target, desired, gh, deps),
      checkWiringSafely(target.repo, deps),
    ])
    // A repository that was skipped or failed to list never gets a write, so its pins are not worth the reads.
    const checkable = repo.kind === 'write' || (repo.kind === 'done' && repo.outcome.kind === 'unchanged')
    const versionCheck =
      wiring.kind === 'checked' && checkable ? await versions.checkSteps(wiring.report, desired.payload) : []
    return {repo, wiring, versionCheck}
  })

  const repos: RepoResult[] = []
  for (const {repo, wiring, versionCheck} of prepared) {
    const {target} = repo
    // A rejected step fails an apply before any write. An unchanged repository fails too: its variable
    // is right, but its pinned agent still cannot load it. A plan only warns (the report lines).
    const rejected = rejectedChecks(versionCheck)
    const blocked = plan || rejected.length === 0 ? undefined : rejected.map(describeRejectedStep).join(' ')
    if (repo.kind === 'done') {
      const outcome: RepoOutcome =
        blocked !== undefined && repo.outcome.kind === 'unchanged' ? {kind: 'failed', reason: blocked} : repo.outcome
      repos.push({repo: target.repo, profile: target.profile, outcome, wiring, versionCheck})
      continue
    }
    if (blocked !== undefined) {
      repos.push({
        repo: target.repo,
        profile: target.profile,
        outcome: {kind: 'failed', reason: `not written: ${blocked}`},
        wiring,
        versionCheck,
      })
      continue
    }
    const outcome: RepoOutcome = plan
      ? repo.action === 'create'
        ? {kind: 'created', applied: false}
        : {kind: 'updated', applied: false, ...(repo.note === undefined ? {} : {note: repo.note})}
      : await applyRepo(repo, gh, deps)
    repos.push({repo: target.repo, profile: target.profile, outcome, wiring, versionCheck})
  }

  return {mode: plan ? 'plan' : 'apply', repos, payloads}
}

// ─── Report ───────────────────────────────────────────────────────────────────

function describeOutcome(outcome: RepoOutcome): string {
  switch (outcome.kind) {
    case 'unchanged':
      return 'unchanged'
    case 'created': {
      const verb = outcome.applied ? 'created' : 'would create'
      return outcome.note === undefined ? verb : `${verb} (${outcome.note})`
    }
    case 'updated': {
      const verb = outcome.applied ? 'updated' : 'would update'
      return outcome.note === undefined ? verb : `${verb} (${outcome.note})`
    }
    case 'failed':
      return `FAILED: ${outcome.reason}`
    case 'skipped':
      return `skipped: ${outcome.reason}`
  }
}

const WIRING_STATE_ORDER = ['wired', 'missing', 'other-value', 'intentionally-separate', 'unknown'] as const

export function describeWiring(wiring: WiringResult): string[] {
  if (wiring.kind === 'failed') return [`  wiring: unknown (${wiring.reason})`]

  const {report} = wiring
  if (report.listing.kind === 'missing') return ['  wiring: no .github/workflows directory']
  if (report.listing.kind === 'unreachable') {
    return [`  wiring: unknown (workflow listing failed: ${report.listing.reason})`]
  }

  const counts = summarizeSystematicWiring(report)
  const parts = WIRING_STATE_ORDER.filter(state => counts[state] > 0).map(state => `${counts[state]} ${state}`)
  const lines = [`  wiring: ${parts.length > 0 ? parts.join(', ') : 'no fro-bot/agent steps found'}`]

  for (const workflow of report.workflows) {
    if (workflow.kind === 'unknown') {
      lines.push(`    - ${workflow.path}: unknown (${workflow.reason})`)
      continue
    }
    for (const step of workflow.steps) {
      const caller = `${workflow.path} job ${step.job} step ${step.stepOrdinal}${step.stepName === undefined ? '' : ` "${step.stepName}"`}`
      // A composite can hold several agent steps, so each one names its own place in the composite file,
      // and a wired one is printed too: the caller step alone cannot tell the lines apart.
      const inner = step.compositeStep
      const hops =
        step.composite === undefined || inner === undefined
          ? []
          : [...(step.via ?? []).map(hop => ({file: hop.composite, ...hop.step})), {file: step.composite, ...inner}]
      const label = hops.reduce(
        (text, hop) => `${text} via ${hop.file} step ${hop.ordinal}${hop.name === undefined ? '' : ` "${hop.name}"`}`,
        caller,
      )
      if (step.composite !== undefined || step.wiring.state !== 'wired') {
        lines.push(`    - ${label}: ${describeSystematicWiringState(step.wiring)}`)
      }
      for (const note of step.notes) lines.push(`    - ${label}: ${describeSystematicNote(note)}`)
    }
  }
  for (const note of report.repoNotes) lines.push(`    - ${describeSystematicNote(note)}`)
  return lines
}

const SUMMARY_ORDER: readonly {kind: RepoOutcome['kind']; label: string}[] = [
  {kind: 'unchanged', label: 'unchanged'},
  {kind: 'created', label: 'created'},
  {kind: 'updated', label: 'updated'},
  {kind: 'failed', label: 'failed'},
  {kind: 'skipped', label: 'skipped'},
]

export function countFailures(result: SystematicSyncResult): number {
  return result.repos.filter(entry => entry.outcome.kind === 'failed').length
}

export function countSkipped(result: SystematicSyncResult): number {
  return result.repos.filter(entry => entry.outcome.kind === 'skipped').length
}

/** Bump when a field of `formatSyncJson` is renamed, retyped or removed; adding fields does not need it. */
export const SYNC_JSON_VERSION = 1

type JsonWiring =
  | {kind: 'checked'; summary: ReturnType<typeof summarizeSystematicWiring>; report: SystematicWiringReport}
  | {kind: 'failed'; reason: string}

export interface SystematicSyncJson {
  version: typeof SYNC_JSON_VERSION
  mode: SystematicSyncResult['mode']
  repos: readonly {
    repo: string
    profile: string
    outcome: RepoOutcome
    wiring: JsonWiring
    versionCheck: readonly StepVersionCheck[]
  }[]
}

/**
 * The `--json` document: the sync result without the prepared payloads (a `Map`, and not part of the
 * report), plus a wiring summary per repository. Outcomes are the same values the text report renders.
 */
export function formatSyncJson(result: SystematicSyncResult): SystematicSyncJson {
  return {
    version: SYNC_JSON_VERSION,
    mode: result.mode,
    repos: result.repos.map(entry => ({
      repo: entry.repo,
      profile: entry.profile,
      outcome: entry.outcome,
      versionCheck: entry.versionCheck,
      wiring:
        entry.wiring.kind === 'checked'
          ? {kind: 'checked', summary: summarizeSystematicWiring(entry.wiring.report), report: entry.wiring.report}
          : entry.wiring,
    })),
  }
}

/** One line per repository (plus its wiring lines), then a summary. */
export function formatSyncReport(result: SystematicSyncResult): string[] {
  const lines: string[] = []
  if (result.mode === 'plan') lines.push('Plan only: no variables will be written.')

  for (const entry of result.repos) {
    lines.push(`${entry.repo}  profile=${entry.profile}  ${describeOutcome(entry.outcome)}`)
    lines.push(...describeWiring(entry.wiring), ...describeVersionChecks(entry.versionCheck))
  }

  const planned = result.mode === 'plan'
  const counts = SUMMARY_ORDER.map(({kind, label}) => ({
    label: planned && (kind === 'created' || kind === 'updated') ? `to ${label.replace(/d$/, '')}` : label,
    count: result.repos.filter(entry => entry.outcome.kind === kind).length,
  })).filter(({count}) => count > 0)
  const written = result.repos.filter(
    entry => (entry.outcome.kind === 'created' || entry.outcome.kind === 'updated') && entry.outcome.applied,
  ).length
  const failed = countFailures(result)

  lines.push(
    `${result.repos.length} ${result.repos.length === 1 ? 'repository' : 'repositories'}: ${counts.map(({label, count}) => `${count} ${label}`).join(', ')}.`,
  )
  if (failed > 0 && written > 0) {
    lines.push(
      `Partial sync: ${written} ${written === 1 ? 'variable was' : 'variables were'} written and kept; ${failed} failed. Re-run to converge.`,
    )
  }
  return lines
}

/**
 * Exit codes follow the CLI's convention (`ctx.process.exit(1)` after the report, as `traces`
 * commands do): 1 for any aborted run, failed repository or skipped repository, 0 otherwise. A skipped
 * repository was not updated (an access check failed), so a caller must not read exit 0 as "published".
 * The report still prints every outcome first. `--json` prints the same outcomes as one JSON document
 * on stdout in place of the text report; the exit-code rules are unchanged, and a run that aborts
 * prints nothing on stdout.
 */
export async function agentPluginSystematicAction(
  options: SystematicSyncOptions,
  ctx: ActionCtx,
  deps: SystematicSyncDeps = {},
): Promise<void> {
  let result: SystematicSyncResult
  try {
    result = await runSystematicSync(options, deps)
  } catch (error) {
    ctx.console.error(errorMessage(error))
    ctx.process.exit(1)
    return
  }

  if (options.json) ctx.console.log(JSON.stringify(formatSyncJson(result), null, 2))
  else for (const line of formatSyncReport(result)) ctx.console.log(line)

  const failed = countFailures(result)
  const skipped = countSkipped(result)
  if (failed > 0) ctx.console.error(`${failed} ${failed === 1 ? 'repository' : 'repositories'} failed.`)
  if (skipped > 0) {
    ctx.console.error(`${skipped} ${skipped === 1 ? 'repository' : 'repositories'} skipped and not updated.`)
  }
  if (failed > 0 || skipped > 0) ctx.process.exit(1)
}

// ─── Registration ─────────────────────────────────────────────────────────────

export function registerAgentPluginSystematic(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'agent plugin systematic',
      `Publish a Systematic routing profile from your user config as each named repository's ${SYSTEMATIC_VARIABLE_NAME} variable. Requires --repo and --profile. Validates every payload before the first write, reports whether each fro-bot/agent step passes the variable, and checks the profile against the Systematic version each step's pinned agent loads (a plan warns; an apply fails the repository before its write). Run one at a time.`,
    )
    .option(
      // `<repo>`, not `[repo]`: goke reads a bare `[value]` flag as omitted, which would hide a --repo given without a value.
      '--repo <repo>',
      z.array(z.string()).describe('OWNER/REPO to publish to (repeatable, or a comma list). Required, with --profile.'),
    )
    .option(
      // `<profile>` for the same reason: a bare `--profile` must not read as omitted.
      '--profile <profile>',
      z.string().describe('Profile to publish to every --repo target. Required, with --repo.'),
    )
    .option(
      '--user-config [path]',
      z.string().describe('Systematic user config. Default ~/.config/opencode/systematic.jsonc, then .json.'),
    )
    .option(
      '--providers [providers]',
      z.string().describe('Comma-separated providers a model may use. Default: anthropic,openai.'),
    )
    .option(
      '--schema-file [path]',
      z
        .string()
        .describe("Local copy of Systematic's config JSON Schema, for offline use. Validation cannot be skipped."),
    )
    .option('--plan', z.boolean().optional().describe('Validate and report what would change without writing.'))
    .option('--dry-run', z.boolean().optional().describe('Alias for --plan.'))
    .option(
      '--json',
      z
        .boolean()
        .optional()
        .describe(
          'Print one JSON object ({"version": 1, "mode", "repos": [{repo, profile, outcome, wiring, versionCheck}]}) on stdout instead of the text report. Errors go to stderr; exit codes are unchanged.',
        ),
    )
    .example('# Show what publishing a profile would change')
    .example('infra agent plugin systematic --repo owner/repo --profile mixed --plan')
    .example('# Publish a profile to a repository')
    .example('infra agent plugin systematic --repo owner/repo --profile mixed')
    .example('# Machine-readable plan for several repositories')
    .example('infra agent plugin systematic --repo owner/one,owner/two --profile mixed --plan --json')
    .action(async (options, ctx) => {
      await agentPluginSystematicAction(options, ctx)
    })
}
