import type {CommandResult} from './gh'

import {parseDocument} from 'yaml'
import {z} from 'zod'

import {runGh} from './gh'

// ─── Types ────────────────────────────────────────────────────────────────────

export type FroBotWorkflowCheck =
  | {kind: 'missing'}
  | {kind: 'unreachable'; reason: string}
  | {kind: 'no-agent-step'}
  | {
      kind: 'analyzed'
      stepsWithGaps: readonly {stepOrdinal: number; missingInputs: readonly string[]}[]
    }

// ─── Constants ────────────────────────────────────────────────────────────────

// github-token and prompt are intentionally excluded from this check:
// github-token is harness-agnostic (PAT wiring, not secret-routing) and prompt is
// workflow-defined (the user's prompt body, not a harness default).
//
// NOTE: `enable-omo: true` is NOT a required input.
// For proxy-routed providers configured via OPENCODE_CONFIG.provider.<name>.options.baseURL,
// the fro-bot/agent action honors auth.json directly (regardless of oMo state).
// Source: fro-bot/agent@v0.44.3+ action.yaml lines 99-104; verified by librarian 2026-05-25.
const REQUIRED_OPENCODE_INPUTS = ['auth-json', 'opencode-config', 'model'] as const
type RequiredOpencodeInput = (typeof REQUIRED_OPENCODE_INPUTS)[number]

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Slice the workflow content into one entry per `fro-bot/agent` step. Handles
 * both the `- name:\n  uses: ...` and `- uses: ...` step shapes. Returns an
 * empty array if no fro-bot/agent step is present.
 *
 * Step-scoped slicing prevents false-passes where a same-named input key in a
 * sibling step (strategy.matrix, custom actions, reusable workflow with:
 * blocks) could mask a genuine gap in fro-bot/agent's wiring.
 */
export function findFroBotAgentStepBodies(content: string): {stepOrdinal: number; body: string}[] {
  const bodies: {stepOrdinal: number; body: string}[] = []
  const pattern = /^(\s*(?:-\s+)?)uses:\s*fro-bot\/agent@/gm

  for (const match of content.matchAll(pattern)) {
    if (match.index === undefined || match[1] === undefined) continue

    const stepBodyIndent = match[1].length
    const dashIndent = Math.max(0, stepBodyIndent - 2)
    const lines = content.slice(match.index).split('\n')
    const stepLines: string[] = [lines[0] ?? '']

    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      if (!line.trim()) {
        stepLines.push(line)
        continue
      }
      const firstNonSpace = line.search(/\S/)
      if (firstNonSpace === dashIndent && line.trimStart().startsWith('-')) break
      if (firstNonSpace < dashIndent) break
      stepLines.push(line)
    }

    bodies.push({stepOrdinal: bodies.length + 1, body: stepLines.join('\n')})
  }

  return bodies
}

// ─── Exports ──────────────────────────────────────────────────────────────────

export function analyzeFroBotWorkflow(workflowContent: string): FroBotWorkflowCheck {
  const steps = findFroBotAgentStepBodies(workflowContent)

  if (steps.length === 0) {
    return {kind: 'no-agent-step'}
  }

  const stepsWithGaps = steps
    .map(step => ({
      stepOrdinal: step.stepOrdinal,
      missingInputs: REQUIRED_OPENCODE_INPUTS.filter(input => {
        const inputPattern = new RegExp(String.raw`^\s+${input}:`, 'm')
        return !inputPattern.test(step.body)
      }),
    }))
    .filter(step => step.missingInputs.length > 0)

  return {kind: 'analyzed', stepsWithGaps}
}

/**
 * Extracted pure helper: turn a `gh api /repos/.../contents/<file>` result into
 * a FroBotWorkflowCheck. Separated from checkFroBotWorkflow so tests can exercise
 * the 404-vs-transport-error logic without mocking Bun.spawn.
 */
export function interpretGhContentResult(result: CommandResult): FroBotWorkflowCheck {
  if (result.exitCode === 0) {
    return analyzeFroBotWorkflow(result.stdout)
  }

  // gh prints `gh: Not Found (HTTP 404)` on 404; anything else is auth/network/5xx.
  if (/HTTP 404/.test(result.stderr)) {
    return {kind: 'missing'}
  }

  return {
    kind: 'unreachable',
    reason: result.stderr.trim() || `gh api exited with code ${result.exitCode}`,
  }
}

export async function checkFroBotWorkflow(repo: string): Promise<FroBotWorkflowCheck> {
  const result = await runGh([
    'api',
    '--header',
    'Accept: application/vnd.github.raw',
    `/repos/${repo}/contents/.github/workflows/fro-bot.yaml`,
  ])

  return interpretGhContentResult(result)
}

// Snippet uses 10-space indent to match the canonical `with:` block depth
// in marcusrbrown/infra/.github/workflows/fro-bot.yaml, so users can paste
// directly under their step's `with:` key without re-indenting.
export function formatWorkflowSnippet(missingInputs: readonly string[]): string {
  /* eslint-disable no-template-curly-in-string -- GitHub Actions expression syntax, not JS template literals */
  const inputMap = {
    'auth-json': 'auth-json: ${{ secrets.OPENCODE_AUTH_JSON }}',
    'opencode-config': 'opencode-config: ${{ secrets.OPENCODE_CONFIG }}',
    model: 'model: ${{ vars.FRO_BOT_MODEL }}',
  } satisfies Record<RequiredOpencodeInput, string>
  /* eslint-enable no-template-curly-in-string */
  return missingInputs.map(input => `          ${(inputMap as Record<string, string>)[input]}`).join('\n')
}

// ─── Systematic wiring report ─────────────────────────────────────────────────
//
// Report-only check, separate from the credential-input check above: does each
// `fro-bot/agent` step in a target repository pass `systematic-config` from
// `vars.FRO_BOT_SYSTEMATIC_CONFIG`? Nothing here writes to the repository.

/**
 * First `fro-bot/agent` tag whose `action.yaml` declares the `systematic-config`
 * input. Found by bisecting the sorted semver tags and spot-checking the rest
 * (`gh api repos/fro-bot/agent/contents/action.yaml?ref=<tag>`): v0.35.0 lacks
 * it, v0.36.0 has it, and every later tag checked still declares it.
 */
export const SYSTEMATIC_CONFIG_MIN_AGENT_VERSION = 'v0.36.0'

const SYSTEMATIC_CONFIG_INPUT = 'systematic-config'
const SYSTEMATIC_CONFIG_VARIABLE = 'FRO_BOT_SYSTEMATIC_CONFIG'
const PROJECT_CONFIG_PATHS = [
  '.systematic.jsonc',
  '.systematic.json',
  '.opencode/systematic.jsonc',
  '.opencode/systematic.json',
] as const
const WORKFLOWS_DIR = '.github/workflows'
const FETCH_CONCURRENCY = 5

export type SystematicWiringState =
  | {state: 'wired'}
  | {state: 'missing'}
  | {state: 'other-value'; value: string}
  | {state: 'intentionally-separate'; evidence: string}
  | {state: 'unknown'; reason: string}

export type SystematicWiringNote =
  | {kind: 'old-pin'; pin: string; version: string; minimum: string}
  | {kind: 'pin-unverified'; pin: string}
  /** An earlier step names the user's Systematic config but nothing shows it writing it. */
  | {kind: 'own-config-unverified'; evidence: string}

export type SystematicRepoNote =
  | {kind: 'project-profile'; path: string}
  /** `"profile": null` is an explicit pick of the base config, distinct from an absent key. */
  | {kind: 'project-profile-null'; path: string}
  | {kind: 'project-config-unreadable'; path: string; reason: string}

export interface SystematicStepReport {
  workflow: string
  job: string
  /** 1-based position among the workflow's agent steps (direct or composite), in document order. */
  stepOrdinal: number
  stepName?: string
  /** The step's `uses:` as written. */
  uses: string
  /** Path of the local composite action file the agent step was found in, when reached through one. */
  composite?: string
  wiring: SystematicWiringState
  notes: readonly SystematicWiringNote[]
}

export type SystematicWorkflowReport =
  | {kind: 'analyzed'; path: string; steps: readonly SystematicStepReport[]}
  /** The workflow could not be fetched or parsed, so whether it runs the agent is unknown. */
  | {kind: 'unknown'; path: string; reason: string}

export type SystematicWorkflowListing = {kind: 'listed'} | {kind: 'missing'} | {kind: 'unreachable'; reason: string}

export interface SystematicWiringReport {
  repo: string
  ref?: string
  listing: SystematicWorkflowListing
  /** Only workflows that run the agent (or could not be read). */
  workflows: readonly SystematicWorkflowReport[]
  repoNotes: readonly SystematicRepoNote[]
}

export interface SystematicWiringDeps {
  runGh?: (args: string[]) => Promise<CommandResult>
}

export interface SystematicWiringOptions extends SystematicWiringDeps {
  /** Branch, tag or SHA to read from; defaults to the repository's default branch. */
  ref?: string
}

type FetchOutcome = {kind: 'ok'; content: string} | {kind: 'missing'} | {kind: 'unreachable'; reason: string}
type FileFetcher = (path: string) => Promise<FetchOutcome>

const workflowFileSchema = z.object({
  jobs: z.record(z.string(), z.object({steps: z.array(z.unknown()).nullish()})).nullish(),
})
const compositeFileSchema = z.object({
  runs: z.object({steps: z.array(z.unknown()).nullish()}).nullish(),
})
const stepSchema = z.object({
  name: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  with: z.record(z.string(), z.unknown()).nullish(),
})
const dirListingSchema = z.array(z.object({name: z.string(), type: z.string()}))

type Step = z.infer<typeof stepSchema>

interface ParsedStep {
  index: number
  step: Step
  /** Trailing comment on the `uses:` value, e.g. ` v0.161.1`. */
  usesComment: string | undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Same 404-vs-everything-else split as interpretGhContentResult, for a fetch
 * that returns file content rather than an analysis.
 */
function classifyGhFetch(result: CommandResult): FetchOutcome {
  if (result.exitCode === 0) return {kind: 'ok', content: result.stdout}
  if (/HTTP 404/.test(result.stderr)) return {kind: 'missing'}
  return {kind: 'unreachable', reason: result.stderr.trim() || `gh api exited with code ${result.exitCode}`}
}

function createFileFetcher(
  repo: string,
  ref: string | undefined,
  gh: (args: string[]) => Promise<CommandResult>,
): FileFetcher {
  const cache = new Map<string, Promise<FetchOutcome>>()

  return async path => {
    const cached = cache.get(path)
    if (cached) return cached

    const query = ref === undefined ? '' : `?ref=${encodeURIComponent(ref)}`
    const pending = gh([
      'api',
      '--header',
      'Accept: application/vnd.github.raw',
      `/repos/${repo}/contents/${path}${query}`,
    ])
      .then(classifyGhFetch)
      .catch((error: unknown): FetchOutcome => ({kind: 'unreachable', reason: errorMessage(error)}))
    cache.set(path, pending)
    return pending
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({length: items.length})
  let next = 0

  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await run(items[index] as T)
    }
  }

  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker))
  return results
}

function isAgentUses(uses: string | undefined): uses is string {
  return uses !== undefined && uses.startsWith('fro-bot/agent@')
}

/** `./.github/actions/<dir>` or `./<checkout path>/.github/actions/<dir>`; returns the in-repo directory. */
function localCompositeDir(uses: string | undefined): string | undefined {
  if (uses === undefined) return undefined
  const match = /^\.\/(?:[^@]*\/)?\.github\/actions\/([^/@]+)\/?$/.exec(uses)
  return match?.[1] === undefined ? undefined : `.github/actions/${match[1]}`
}

function parseSteps(
  document: ReturnType<typeof parseDocument>,
  pathToSteps: readonly (string | number)[],
  rawSteps: readonly unknown[],
): ParsedStep[] {
  const parsed: ParsedStep[] = []
  for (const [index, raw] of rawSteps.entries()) {
    const result = stepSchema.safeParse(raw)
    if (!result.success) continue
    const usesNode = document.getIn([...pathToSteps, index, 'uses'], true)
    const comment =
      typeof usesNode === 'object' && usesNode !== null && 'comment' in usesNode && typeof usesNode.comment === 'string'
        ? usesNode.comment
        : undefined
    parsed.push({index, step: result.data, usesComment: comment})
  }
  return parsed
}

function stringifyInputValue(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  return JSON.stringify(value) ?? String(value)
}

function isVariableReference(value: string): boolean {
  return new RegExp(String.raw`^\$\{\{\s*vars\.${SYSTEMATIC_CONFIG_VARIABLE}\s*\}\}$`).test(value.trim())
}

function evaluateInputValue(value: unknown): SystematicWiringState {
  if (value === undefined || value === null) return {state: 'missing'}
  const text = stringifyInputValue(value)
  if (isVariableReference(text)) return {state: 'wired'}
  return {state: 'other-value', value: text}
}

/** Wiring of one agent step inside a composite, given the caller's `with:` values. */
function evaluateCompositeStep(compositeStep: Step, callerWith: Record<string, unknown>): SystematicWiringState {
  const value = compositeStep.with?.[SYSTEMATIC_CONFIG_INPUT]
  if (value === undefined || value === null) return {state: 'missing'}

  const text = stringifyInputValue(value)
  const forwarded = /^\$\{\{\s*inputs\.([\w-]+)\s*\}\}$/.exec(text)
  if (forwarded?.[1] !== undefined) return evaluateInputValue(callerWith[forwarded[1]])

  return evaluateInputValue(text)
}

/**
 * What an earlier run step does with the user's Systematic config: `write` has positive evidence
 * (see `OWN_CONFIG_WRITE_PATTERNS`); `mention` only names the file (a `test -f`, a `cat`, a copy out
 * of it), which proves nothing about who writes it.
 */
interface OwnConfigStep {
  kind: 'write' | 'mention'
  evidence: string
}

// A command-line token naming `systematic.json(c)` itself, not `.systematic.jsonc` or `systematic.jsonc.bak`.
const SYSTEMATIC_FILE = String.raw`["']?(?:[^\s"'|;&<>]*/)?systematic\.jsonc?`
const OWN_CONFIG_WRITE_PATTERNS: readonly RegExp[] = [
  // `>`/`>>` redirects, which also cover `echo ... >`, `jq ... >` and `cat >`.
  new RegExp(String.raw`>>?\s*${SYSTEMATIC_FILE}(?![\w.-])`),
  new RegExp(String.raw`\btee\b[^\n;&|]*?\s${SYSTEMATIC_FILE}(?![\w.-])`),
  // The file is the destination: the last argument of the command.
  new RegExp(String.raw`\b(?:cp|mv|install)\b[^\n;&|<>]*\s${SYSTEMATIC_FILE}["']?\s*(?:$|[;&|])`, 'm'),
]

/**
 * The run steps before the agent step that name a Systematic file in the OpenCode config directory:
 * the first one that demonstrably writes it, else the first that only mentions it.
 */
function findOwnConfigStep(steps: readonly ParsedStep[], beforeIndex: number): OwnConfigStep | undefined {
  let mention: OwnConfigStep | undefined
  for (const {index, step} of steps) {
    if (index >= beforeIndex) break
    const run = step.run
    if (run === undefined) continue
    if (!/(?<![\w.-])systematic\.jsonc?\b/.test(run) || !/opencode|XDG_CONFIG_HOME/i.test(run)) continue

    const evidence = step.name === undefined ? `step ${index + 1}` : `step "${step.name}"`
    if (OWN_CONFIG_WRITE_PATTERNS.some(pattern => pattern.test(run))) return {kind: 'write', evidence}
    mention ??= {kind: 'mention', evidence}
  }
  return mention
}

function unverifiedOwnConfigNotes(
  own: OwnConfigStep | undefined,
  wiring: SystematicWiringState,
): SystematicWiringNote[] {
  return own?.kind === 'mention' && wiring.state !== 'wired'
    ? [{kind: 'own-config-unverified', evidence: own.evidence}]
    : []
}

function parseVersion(text: string): [number, number, number] | undefined {
  const match = /(?<![\w.])v?(\d+)\.(\d+)\.(\d+)(?![\w.])/.exec(text)
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

function pinNotes(uses: string, comment: string | undefined): SystematicWiringNote[] {
  const pin = uses.slice(uses.indexOf('@') + 1)
  const minimum = parseVersion(SYSTEMATIC_CONFIG_MIN_AGENT_VERSION)
  if (minimum === undefined) return []

  // A tag ref names the version itself; a SHA ref carries it in the trailing comment.
  const isCommitSha = /^[\da-f]{7,40}$/i.test(pin)
  const versionText = isCommitSha ? comment?.trim() : pin
  const version = versionText === undefined ? undefined : parseVersion(versionText)

  if (version === undefined) {
    // `main` and a bare major such as `v0` float, so only an unlabelled SHA is unverifiable.
    return isCommitSha ? [{kind: 'pin-unverified', pin}] : []
  }
  if (compareVersions(version, minimum) < 0) {
    return [{kind: 'old-pin', pin, version: `v${version.join('.')}`, minimum: SYSTEMATIC_CONFIG_MIN_AGENT_VERSION}]
  }
  return []
}

interface CompositeAnalysis {
  path: string
  agentSteps: readonly ParsedStep[]
}

type CompositeLookup =
  {kind: 'found'; analysis: CompositeAnalysis} | {kind: 'no-agent'} | {kind: 'unknown'; reason: string}

async function lookupComposite(dir: string, fetchFile: FileFetcher): Promise<CompositeLookup> {
  const attempted: string[] = []

  for (const file of ['action.yml', 'action.yaml']) {
    const path = `${dir}/${file}`
    const outcome = await fetchFile(path)
    if (outcome.kind === 'missing') {
      attempted.push(path)
      continue
    }
    if (outcome.kind === 'unreachable') return {kind: 'unknown', reason: `${path}: ${outcome.reason}`}

    const document = parseDocument(outcome.content)
    if (document.errors.length > 0) {
      return {kind: 'unknown', reason: `${path}: invalid YAML (${document.errors[0]?.message ?? 'parse error'})`}
    }
    const parsed = compositeFileSchema.safeParse(document.toJS())
    if (!parsed.success) return {kind: 'unknown', reason: `${path}: unexpected action shape`}

    const rawSteps = parsed.data.runs?.steps ?? []
    const agentSteps = parseSteps(document, ['runs', 'steps'], rawSteps).filter(({step}) => isAgentUses(step.uses))
    return agentSteps.length === 0 ? {kind: 'no-agent'} : {kind: 'found', analysis: {path, agentSteps}}
  }

  return {kind: 'unknown', reason: `composite action not found (${attempted.join(', ')})`}
}

/**
 * Wiring report for one workflow file. `fetchFile` reads sibling files (composite
 * actions) from the same repository and ref.
 */
export async function analyzeSystematicWorkflow(
  path: string,
  content: string,
  fetchFile: FileFetcher,
): Promise<SystematicWorkflowReport> {
  const document = parseDocument(content)
  if (document.errors.length > 0) {
    return {kind: 'unknown', path, reason: `invalid YAML (${document.errors[0]?.message ?? 'parse error'})`}
  }
  const parsed = workflowFileSchema.safeParse(document.toJS())
  if (!parsed.success) return {kind: 'unknown', path, reason: 'unexpected workflow shape'}

  const reports: SystematicStepReport[] = []

  for (const [job, jobBody] of Object.entries(parsed.data.jobs ?? {})) {
    const steps = parseSteps(document, ['jobs', job, 'steps'], jobBody.steps ?? [])

    for (const parsedStep of steps) {
      const {step, index, usesComment} = parsedStep
      const base = {
        workflow: path,
        job,
        stepOrdinal: reports.length + 1,
        uses: step.uses ?? '',
        ...(step.name === undefined ? {} : {stepName: step.name}),
      }
      const callerWith = step.with ?? {}

      if (isAgentUses(step.uses)) {
        const own = findOwnConfigStep(steps, index)
        const direct = evaluateInputValue(callerWith[SYSTEMATIC_CONFIG_INPUT])
        const wiring = resolveSeparate(direct, own)
        reports.push({
          ...base,
          wiring,
          notes: [...pinNotes(step.uses, usesComment), ...unverifiedOwnConfigNotes(own, wiring)],
        })
        continue
      }

      const dir = localCompositeDir(step.uses)
      if (dir === undefined) continue

      const lookup = await lookupComposite(dir, fetchFile)
      if (lookup.kind === 'no-agent') continue
      if (lookup.kind === 'unknown') {
        reports.push({...base, wiring: {state: 'unknown', reason: lookup.reason}, notes: []})
        continue
      }

      const own = findOwnConfigStep(steps, index)
      const results = lookup.analysis.agentSteps.map(agent => ({
        wiring: resolveSeparate(evaluateCompositeStep(agent.step, callerWith), own),
        notes: isAgentUses(agent.step.uses) ? pinNotes(agent.step.uses, agent.usesComment) : [],
      }))
      // One state per caller step: the first agent step that is not wired decides it.
      const decisive = results.find(result => result.wiring.state !== 'wired') ?? results[0]
      const wiring = decisive?.wiring ?? {state: 'missing'}
      reports.push({
        ...base,
        composite: lookup.analysis.path,
        wiring,
        notes: [...results.flatMap(result => result.notes), ...unverifiedOwnConfigNotes(own, wiring)],
      })
    }
  }

  return {kind: 'analyzed', path, steps: reports}
}

function resolveSeparate(wiring: SystematicWiringState, own: OwnConfigStep | undefined): SystematicWiringState {
  if (wiring.state === 'wired' || own?.kind !== 'write') return wiring
  return {state: 'intentionally-separate', evidence: own.evidence}
}

function stripJsonc(text: string): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    const char = text[index] as string
    const next = text[index + 1]
    if (char === '"') {
      const start = index
      index += 1
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1
      index += 1
      out += text.slice(start, index)
    } else if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 2
    } else {
      out += char
      index += 1
    }
  }
  return out.replaceAll(/,(\s*[}\]])/g, '$1')
}

/** A project config's top-level `profile`: a name, an explicit `null`, or neither. */
type ProjectProfile = 'named' | 'null' | 'absent'

function projectConfigProfile(content: string): ProjectProfile {
  const stripped = stripJsonc(content)
  try {
    const parsed: unknown = JSON.parse(stripped)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'absent'
    const profile = (parsed as Record<string, unknown>).profile
    if (profile === null) return 'null'
    return typeof profile === 'string' && profile.trim() !== '' ? 'named' : 'absent'
  } catch {
    if (/"profile"\s*:\s*"[^"]+"/.test(stripped)) return 'named'
    return /"profile"\s*:\s*null\b/.test(stripped) ? 'null' : 'absent'
  }
}

/** Whether a committed Systematic project config sets a top-level `profile`. */
export function projectConfigSetsProfile(content: string): boolean {
  return projectConfigProfile(content) === 'named'
}

/**
 * Whether a committed Systematic project config sets a top-level `"profile": null`. Systematic's
 * schema reads that as an explicit choice of the base config, which overrides a lower-priority
 * profile selection, so it is not the same as leaving the key out.
 */
export function projectConfigNullsProfile(content: string): boolean {
  return projectConfigProfile(content) === 'null'
}

async function readProjectConfigNotes(fetchFile: FileFetcher): Promise<SystematicRepoNote[]> {
  const notes: SystematicRepoNote[] = []
  for (const path of PROJECT_CONFIG_PATHS) {
    const outcome = await fetchFile(path)
    if (outcome.kind === 'unreachable') {
      notes.push({kind: 'project-config-unreadable', path, reason: outcome.reason})
    } else if (outcome.kind === 'ok') {
      const profile = projectConfigProfile(outcome.content)
      if (profile === 'named') notes.push({kind: 'project-profile', path})
      else if (profile === 'null') notes.push({kind: 'project-profile-null', path})
    }
  }
  return notes
}

/**
 * Report, read-only, whether each `fro-bot/agent` step in `repo` passes the
 * Systematic profile variable. Scans every `.github/workflows/*.yml|yaml` and
 * follows local `.github/actions/<dir>` composites. A fetch that fails for any
 * reason other than a 404 is `unknown`, never `missing`.
 */
export async function checkSystematicWiring(
  repo: string,
  options: SystematicWiringOptions = {},
): Promise<SystematicWiringReport> {
  const gh = options.runGh ?? runGh
  const fetchFile = createFileFetcher(repo, options.ref, gh)
  const refFields = options.ref === undefined ? {} : {ref: options.ref}

  const repoNotesPromise = readProjectConfigNotes(fetchFile)
  const listing = await listWorkflowFiles(repo, options.ref, gh)

  if (listing.kind !== 'listed') {
    return {repo, ...refFields, listing, workflows: [], repoNotes: await repoNotesPromise}
  }

  const reports = await mapLimit(listing.files, FETCH_CONCURRENCY, async (path): Promise<SystematicWorkflowReport> => {
    const outcome = await fetchFile(path)
    if (outcome.kind === 'ok') return analyzeSystematicWorkflow(path, outcome.content, fetchFile)
    const reason = outcome.kind === 'missing' ? 'workflow file not found' : outcome.reason
    return {kind: 'unknown', path, reason}
  })

  return {
    repo,
    ...refFields,
    listing: {kind: 'listed'},
    workflows: reports.filter(report => report.kind === 'unknown' || report.steps.length > 0),
    repoNotes: await repoNotesPromise,
  }
}

type ListingOutcome = {kind: 'listed'; files: string[]} | {kind: 'missing'} | {kind: 'unreachable'; reason: string}

async function listWorkflowFiles(
  repo: string,
  ref: string | undefined,
  gh: (args: string[]) => Promise<CommandResult>,
): Promise<ListingOutcome> {
  const query = ref === undefined ? '' : `?ref=${encodeURIComponent(ref)}`
  let result: CommandResult
  try {
    result = await gh(['api', `/repos/${repo}/contents/${WORKFLOWS_DIR}${query}`])
  } catch (error) {
    return {kind: 'unreachable', reason: errorMessage(error)}
  }

  const outcome = classifyGhFetch(result)
  if (outcome.kind !== 'ok') return outcome

  let json: unknown
  try {
    json = JSON.parse(outcome.content)
  } catch {
    return {kind: 'unreachable', reason: 'workflow directory listing was not JSON'}
  }
  const listing = dirListingSchema.safeParse(json)
  if (!listing.success) return {kind: 'unreachable', reason: 'unexpected workflow directory listing'}

  const files = listing.data
    .filter(entry => entry.type === 'file' && /\.ya?ml$/.test(entry.name))
    .map(entry => `${WORKFLOWS_DIR}/${entry.name}`)
    .toSorted()
  return {kind: 'listed', files}
}

export function summarizeSystematicWiring(
  report: SystematicWiringReport,
): Record<SystematicWiringState['state'], number> {
  const counts: Record<SystematicWiringState['state'], number> = {
    wired: 0,
    missing: 0,
    'other-value': 0,
    'intentionally-separate': 0,
    unknown: 0,
  }
  for (const workflow of report.workflows) {
    if (workflow.kind === 'unknown') {
      counts.unknown += 1
      continue
    }
    for (const step of workflow.steps) counts[step.wiring.state] += 1
  }
  if (report.listing.kind === 'unreachable') counts.unknown += 1
  return counts
}

export function describeSystematicWiringState(wiring: SystematicWiringState): string {
  switch (wiring.state) {
    case 'wired':
      return 'wired'
    case 'missing':
      return 'missing (no systematic-config input)'
    case 'other-value':
      return `other value (${wiring.value})`
    case 'intentionally-separate':
      return `intentionally separate (${wiring.evidence} writes its own Systematic config)`
    case 'unknown':
      return `unknown (${wiring.reason})`
  }
}

export function describeSystematicNote(note: SystematicWiringNote | SystematicRepoNote): string {
  switch (note.kind) {
    case 'old-pin':
      return `fro-bot/agent pin ${note.version} predates ${note.minimum}, the first release with the systematic-config input`
    case 'pin-unverified':
      return `fro-bot/agent pinned to ${note.pin} with no version comment; cannot confirm it has the systematic-config input`
    case 'own-config-unverified':
      return `${note.evidence} mentions the user's systematic.json(c) but no write to it was found; not treated as intentionally separate`
    case 'project-profile':
      return `${note.path} sets \`profile\`; check it is not overriding the published profile`
    case 'project-profile-null':
      return `${note.path} sets \`"profile": null\`, which selects the base config and disables the published profile`
    case 'project-config-unreadable':
      return `${note.path} could not be read (${note.reason})`
  }
}
