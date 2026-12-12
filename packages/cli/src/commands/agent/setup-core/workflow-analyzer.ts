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
  /** The step runs the repository's own root action (`uses: ./`), so there is no pin to check. */
  | {kind: 'local-action'}
  /** An earlier step names the user's Systematic config but nothing shows it writing it. */
  | {kind: 'own-config-unverified'; evidence: string}

export type SystematicRepoNote =
  | {kind: 'project-profile'; path: string}
  /** `"profile": null` is an explicit pick of the base config, distinct from an absent key. */
  | {kind: 'project-profile-null'; path: string}
  | {kind: 'project-config-unreadable'; path: string; reason: string}

/** One composite step that calls the next local composite down: the file and the calling step in it. */
export interface SystematicCompositeHop {
  composite: string
  step: {ordinal: number; name?: string}
}

/**
 * What a `fro-bot/agent` step pins: the ref after `@`, exactly as written, which is what runs. `version`
 * is a display label only: the tag when the pin is a release tag, the trailing `# vX.Y.Z` comment for a
 * SHA pin. A comment can be stale, so nothing resolves from it.
 */
export interface SystematicAgentRef {
  pin: string
  version?: string
}

export interface SystematicStepReport {
  workflow: string
  job: string
  /**
   * 1-based position of the workflow step among those that run the agent (directly or through a local
   * composite), in document order. Every report from one composite step shares it; `compositeStep`
   * tells them apart.
   */
  stepOrdinal: number
  stepName?: string
  /** The step's `uses:` as written. */
  uses: string
  /**
   * Path of the local composite action file the agent step was found in, when reached through one;
   * for a nested composite this is the innermost file. `stepName` and `uses` stay the workflow's caller step.
   */
  composite?: string
  /** The agent step's place in that composite file: 1-based position among its steps, and its name. */
  compositeStep?: {ordinal: number; name?: string}
  /**
   * The composite steps between the workflow step and `composite`, outermost first: each hop is the
   * file and the step in it that called the next composite down. Absent when the workflow step calls
   * `composite` directly. Without it, a wrapper that calls one action from two steps reports the same
   * `composite` and `compositeStep` twice.
   */
  via?: readonly SystematicCompositeHop[]
  wiring: SystematicWiringState
  notes: readonly SystematicWiringNote[]
  /** The agent pin this step runs; absent when the step is the repository's own root action or a composite that could not be followed. */
  agentRef?: SystematicAgentRef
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

export type FetchOutcome = {kind: 'ok'; content: string} | {kind: 'missing'} | {kind: 'unreachable'; reason: string}
export type FileFetcher = (path: string) => Promise<FetchOutcome>

const workflowFileSchema = z.object({
  jobs: z.record(z.string(), z.object({steps: z.array(z.unknown()).nullish()})).nullish(),
})
const compositeFileSchema = z.object({
  inputs: z.record(z.string(), z.unknown()).nullish(),
  runs: z.object({using: z.string().optional(), steps: z.array(z.unknown()).nullish()}).nullish(),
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
export function classifyGhFetch(result: CommandResult): FetchOutcome {
  if (result.exitCode === 0) return {kind: 'ok', content: result.stdout}
  if (/HTTP 404/.test(result.stderr)) return {kind: 'missing'}
  return {kind: 'unreachable', reason: result.stderr.trim() || `gh api exited with code ${result.exitCode}`}
}

export function createFileFetcher(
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

/** A step's `uses:` read as a local action: not local, an in-repo directory, or a local path that cannot be followed. */
export type LocalAction = {kind: 'none'} | {kind: 'dir'; dir: string} | {kind: 'unknown'; reason: string}

/**
 * Normalizes `parts` the way a filesystem path resolves: drops `.` and empty segments and applies `..`.
 * Returns undefined when a `..` climbs above the first segment, i.e. out of the repository.
 */
function normalizeRepoPath(parts: readonly string[]): string | undefined {
  const resolved: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (resolved.pop() === undefined) return undefined
      continue
    }
    resolved.push(part)
  }
  return resolved.length === 0 ? '.' : resolved.join('/')
}

/**
 * `uses: ./<path>` as an in-repo action directory. A path through `.github/actions/` may carry a
 * checkout-path prefix (`./<checkout path>/.github/actions/<dir>`), which is dropped; any other local
 * path is read from the repository root. The directory may be nested and is normalized. A local path
 * that cannot be resolved (it carries an `@ref`, or climbs out of the repository) is `unknown`,
 * never `none`: it may run the agent.
 */
export function localAction(uses: string | undefined): LocalAction {
  if (uses === undefined || !uses.startsWith('./')) return {kind: 'none'}
  if (uses.includes('@')) return {kind: 'unknown', reason: `local action path ${uses} has an @ref`}

  const path = uses.slice(2)
  const inActions = /^(?:.*?\/)?(\.github\/actions\/.*)$/.exec(path)
  const prefix = inActions === null ? '' : path.slice(0, path.length - (inActions[1] ?? '').length)
  const dir = prefix.split('/').includes('..') ? undefined : normalizeRepoPath((inActions?.[1] ?? path).split('/'))
  if (dir === undefined) return {kind: 'unknown', reason: `local action path ${uses} points outside the repository`}
  return {kind: 'dir', dir}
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

/** A composite step's `with:` value as the composite sees it: `${{ inputs.x }}` becomes what the caller passed for `x`. */
function resolveInputValue(value: unknown, callerWith: Record<string, unknown>): unknown {
  if (value === undefined || value === null) return undefined
  const forwarded = /^\$\{\{\s*inputs\.([\w-]+)\s*\}\}$/.exec(stringifyInputValue(value))
  return forwarded?.[1] === undefined ? value : callerWith[forwarded[1]]
}

/** Wiring of one agent step inside a composite, given the caller's `with:` values. */
function evaluateCompositeStep(compositeStep: Step, callerWith: Record<string, unknown>): SystematicWiringState {
  return evaluateInputValue(resolveInputValue(compositeStep.with?.[SYSTEMATIC_CONFIG_INPUT], callerWith))
}

/** The `with:` values a composite passes to a nested composite, resolved against its own caller's values. */
function resolveNestedWith(step: Step, callerWith: Record<string, unknown>): Record<string, unknown> {
  const resolved: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(step.with ?? {})) {
    const next = resolveInputValue(value, callerWith)
    if (next !== undefined) resolved[key] = next
  }
  return resolved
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

function isCommitSha(pin: string): boolean {
  return /^[\da-f]{7,40}$/i.test(pin)
}

/** A release name as a label: `v0.161.1`, `v0.161.1-rc.1`. Anything else (`release/v0.161.1`, `main`) is not one. */
const RELEASE_LABEL = /^v\d+\.\d+\.\d+(?:[-+][\w.]+)?$/

/**
 * The pin as written, and a release label for display. The label is the tag itself or, for a SHA pin,
 * the first word of the trailing comment. It is never used to decide which commit runs: that is `pin`.
 */
function agentRefOf(uses: string, comment: string | undefined): SystematicAgentRef {
  const pin = uses.slice(uses.indexOf('@') + 1)
  const label = isCommitSha(pin) ? comment?.trim().split(/\s+/)[0] : pin
  return {pin, ...(label !== undefined && RELEASE_LABEL.test(label) ? {version: label} : {})}
}

function pinNotes(uses: string, comment: string | undefined): SystematicWiringNote[] {
  const pin = uses.slice(uses.indexOf('@') + 1)
  const minimum = parseVersion(SYSTEMATIC_CONFIG_MIN_AGENT_VERSION)
  if (minimum === undefined) return []

  // A tag ref names the version itself; a SHA ref carries it in the trailing comment.
  const versionText = isCommitSha(pin) ? comment?.trim() : pin
  const version = versionText === undefined ? undefined : parseVersion(versionText)

  if (version === undefined) {
    // `main` and a bare major such as `v0` float, so only an unlabelled SHA is unverifiable.
    return isCommitSha(pin) ? [{kind: 'pin-unverified', pin}] : []
  }
  if (compareVersions(version, minimum) < 0) {
    return [{kind: 'old-pin', pin, version: `v${version.join('.')}`, minimum: SYSTEMATIC_CONFIG_MIN_AGENT_VERSION}]
  }
  return []
}

/** Nested local composites followed below the one a workflow step calls; a deeper chain is `unknown`. */
const MAX_COMPOSITE_DEPTH = 4

/** One agent step reached through a local composite, or a nested composite that could not be followed. */
interface CompositeAgentResult {
  /** The composite file holding the step. */
  composite: string
  /** The step's 1-based position in that file and its name. */
  ordinal: number
  name: string | undefined
  /** Intermediate call steps above `composite`, outermost first; empty for the composite a workflow step calls. */
  via: readonly SystematicCompositeHop[]
  /** Wiring before the caller's own-config evidence is applied. */
  wiring: SystematicWiringState
  notes: readonly SystematicWiringNote[]
  /** Absent for a nested composite that could not be followed. */
  agentRef?: SystematicAgentRef
}

type CompositeResolution =
  {kind: 'results'; results: readonly CompositeAgentResult[]} | {kind: 'unknown'; reason: string}

type CompositeFile =
  | {
      kind: 'parsed'
      path: string
      steps: ParsedStep[]
      /**
       * A JavaScript or Docker action (`runs.using` is not `composite`) that itself declares the
       * `systematic-config` input: the agent action, not a wrapper around it.
       */
      agentAction: boolean
    }
  | {kind: 'unknown'; reason: string}

async function readCompositeFile(dir: string, fetchFile: FileFetcher): Promise<CompositeFile> {
  const attempted: string[] = []

  for (const file of ['action.yml', 'action.yaml']) {
    const path = dir === '.' ? file : `${dir}/${file}`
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

    // The runner reads `runs.using` case-insensitively.
    const runtime = parsed.data.runs?.using?.trim().toLowerCase()
    return {
      kind: 'parsed',
      path,
      steps: parseSteps(document, ['runs', 'steps'], parsed.data.runs?.steps ?? []),
      agentAction:
        runtime !== undefined && runtime !== 'composite' && SYSTEMATIC_CONFIG_INPUT in (parsed.data.inputs ?? {}),
    }
  }

  return {kind: 'unknown', reason: `composite action not found (${attempted.join(', ')})`}
}

/**
 * Every `fro-bot/agent` step reachable from the local composite in `dir`, following nested local
 * composites. `callerWith` is what the caller passes in; each level resolves `${{ inputs.x }}` against
 * it before passing values down, so the result says whether the config input survives every hop.
 * `trail` is the chain of composites already entered: a repeat is a cycle, and a chain past
 * `MAX_COMPOSITE_DEPTH` stops. Both, and any composite that cannot be read, are `unknown`: they are
 * never reported as having no agent step.
 */
async function resolveComposite(
  dir: string,
  callerWith: Record<string, unknown>,
  fetchFile: FileFetcher,
  trail: readonly string[],
): Promise<CompositeResolution> {
  if (trail.includes(dir)) return {kind: 'unknown', reason: `composite cycle: ${[...trail, dir].join(' -> ')}`}
  if (trail.length >= MAX_COMPOSITE_DEPTH) {
    return {kind: 'unknown', reason: `composite nesting deeper than ${MAX_COMPOSITE_DEPTH} levels at ${dir}`}
  }

  const file = await readCompositeFile(dir, fetchFile)
  if (file.kind === 'unknown') return file

  const results: CompositeAgentResult[] = []
  for (const {index, step, usesComment} of file.steps) {
    const location = {composite: file.path, ordinal: index + 1, name: step.name, via: []}

    if (isAgentUses(step.uses)) {
      results.push({
        ...location,
        wiring: evaluateCompositeStep(step, callerWith),
        notes: pinNotes(step.uses, usesComment),
        agentRef: agentRefOf(step.uses, usesComment),
      })
      continue
    }

    const action = localAction(step.uses)
    if (action.kind === 'none') continue

    const nested =
      action.kind === 'unknown'
        ? action
        : await resolveComposite(action.dir, resolveNestedWith(step, callerWith), fetchFile, [...trail, dir])
    if (nested.kind === 'unknown') {
      results.push({...location, wiring: {state: 'unknown', reason: nested.reason}, notes: []})
    } else {
      // This call step is a hop for everything found below it.
      const hop: SystematicCompositeHop = {
        composite: file.path,
        step: {ordinal: index + 1, ...(step.name === undefined ? {} : {name: step.name})},
      }
      results.push(...nested.results.map(result => ({...result, via: [hop, ...result.via]})))
    }
  }
  return {kind: 'results', results}
}

/**
 * Whether `uses` is `./` and the repository's root action is the agent action itself. A repository
 * that runs its own checkout this way (fro-bot/agent testing its `action.yaml`) has an agent step,
 * not a composite to recurse into. A root composite is never this: it is followed like any other.
 */
async function isRootAgentAction(uses: string | undefined, fetchFile: FileFetcher): Promise<boolean> {
  const action = localAction(uses)
  if (action.kind !== 'dir' || action.dir !== '.') return false
  const root = await readCompositeFile('.', fetchFile)
  return root.kind === 'parsed' && root.agentAction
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
  // Workflow steps that run the agent so far; a composite with several agent steps is still one.
  let callerOrdinal = 0

  for (const [job, jobBody] of Object.entries(parsed.data.jobs ?? {})) {
    const steps = parseSteps(document, ['jobs', job, 'steps'], jobBody.steps ?? [])

    for (const parsedStep of steps) {
      const {step, index, usesComment} = parsedStep
      const base = {
        workflow: path,
        job,
        stepOrdinal: callerOrdinal + 1,
        uses: step.uses ?? '',
        ...(step.name === undefined ? {} : {stepName: step.name}),
      }
      const callerWith = step.with ?? {}

      const ownAction = !isAgentUses(step.uses) && (await isRootAgentAction(step.uses, fetchFile))
      if (isAgentUses(step.uses) || ownAction) {
        const own = findOwnConfigStep(steps, index)
        const direct = evaluateInputValue(callerWith[SYSTEMATIC_CONFIG_INPUT])
        const wiring = resolveSeparate(direct, own)
        // The own action has no pin; the note only helps where the step needs a change.
        const sourceNotes: SystematicWiringNote[] = isAgentUses(step.uses)
          ? pinNotes(step.uses, usesComment)
          : wiring.state === 'wired'
            ? []
            : [{kind: 'local-action'}]
        reports.push({
          ...base,
          wiring,
          notes: [...sourceNotes, ...unverifiedOwnConfigNotes(own, wiring)],
          // The repository's own action names no fro-bot/agent release, so it has no ref to resolve.
          ...(isAgentUses(step.uses) ? {agentRef: agentRefOf(step.uses, usesComment)} : {}),
        })
        callerOrdinal += 1
        continue
      }

      const action = localAction(step.uses)
      if (action.kind === 'none') continue

      const resolution =
        action.kind === 'unknown' ? action : await resolveComposite(action.dir, callerWith, fetchFile, [])
      if (resolution.kind === 'unknown') {
        reports.push({...base, wiring: {state: 'unknown', reason: resolution.reason}, notes: []})
        callerOrdinal += 1
        continue
      }

      // One report per agent step the composite runs, each keeping the caller step and the composite step.
      const own = findOwnConfigStep(steps, index)
      for (const result of resolution.results) {
        const wiring = result.wiring.state === 'unknown' ? result.wiring : resolveSeparate(result.wiring, own)
        reports.push({
          ...base,
          composite: result.composite,
          compositeStep: {ordinal: result.ordinal, ...(result.name === undefined ? {} : {name: result.name})},
          ...(result.via.length === 0 ? {} : {via: result.via}),
          wiring,
          notes: [...result.notes, ...unverifiedOwnConfigNotes(own, wiring)],
          ...(result.agentRef === undefined ? {} : {agentRef: result.agentRef}),
        })
      }
      if (resolution.results.length > 0) callerOrdinal += 1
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
    case 'local-action':
      return "runs the repository's own action (a local action, so there is no pin to check)"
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
