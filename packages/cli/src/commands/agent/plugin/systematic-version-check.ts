/// <reference types="bun" />

import type {CommandResult} from '../setup-core/gh'
import type {SystematicStepReport, SystematicWiringReport} from '../setup-core/workflow-analyzer'
import type {ProfilePayload, ProfileSchema} from './systematic-profile'

import {classifyGhFetch} from '../setup-core/workflow-analyzer'
import {compileSchema, SystematicProfileError} from './systematic-profile'

/**
 * Checks a profile payload against the Systematic version each target repository's pinned
 * `fro-bot/agent` loads, not only the latest published schema.
 *
 * Why: Systematic's profile schema is strict over the bundled agent names, so a release that loads an
 * older Systematic rejects keys a newer one added, the plugin fails to load, and the Fro Bot run dies
 * with "Required OpenCode plugin(s) not active: systematic (failed)". The chain, per agent step:
 *
 *   pin (the exact ref after `@` in `uses:`: a full SHA, a tag or a branch)
 *       -> `DEFAULT_SYSTEMATIC_VERSION` in the agent's constants file at that ref
 *       -> Systematic's config schema at that version's tag -> parse the payload.
 *
 * The ref that runs is the only input. A trailing `# vX.Y.Z` comment is a display label and can be
 * stale, so nothing resolves from it. Every link can be unknown (an abbreviated SHA, a ref that
 * predates the constants file or the schema, a failed read). Unknown never blocks; only a schema that
 * was read and rejected the payload does. Each read is cached for the run, so a hundred repositories
 * pinned to one commit cost two reads.
 */

// ─── Constants ────────────────────────────────────────────────────────────────

const AGENT_REPO = 'fro-bot/agent'
const AGENT_CONSTANTS_PATH = 'packages/runtime/src/shared/constants.ts'
const SYSTEMATIC_REPO = 'marcusrbrown/systematic'
const SYSTEMATIC_SCHEMA_PATH = 'docs/public/schemas/v3/systematic-config.schema.json'

/** Issues listed per step before the rest are counted; a stray top-level key can repeat across agents. */
const MAX_ISSUES_SHOWN = 5

const FULL_SHA = /^[\da-f]{40}$/i
const ANY_SHA = /^[\da-f]{7,40}$/i

export const VERSION_CHECK_FIX = 'Update fro-bot/agent to a release that loads a newer Systematic.'

// ─── Types ────────────────────────────────────────────────────────────────────

/** Where the payload failed and how. Never the offending value: only the path, the Zod code and key names. */
export interface VersionIssue {
  /** Dot path inside the payload, e.g. `profiles.mixed.agents`. Empty for the root. */
  path: string
  code: string
  /** The unrecognized key names, for `unrecognized_keys`. Key names come from the operator's own config. */
  keys?: readonly string[]
}

export type VersionVerdict =
  {kind: 'parses'} | {kind: 'rejected'; issues: readonly VersionIssue[]} | {kind: 'unknown'; reason: string}

export interface StepVersionCheck {
  /** The step, worded like the wiring report: workflow, job, step, and the composite hops when there are any. */
  label: string
  /** The exact ref the constants were read at: the pin from `uses:`, unchanged. Absent for a step with no agent pin. */
  agentRef?: string
  /** Release label for display (the tag, or the trailing comment on a SHA pin). Never used to resolve. */
  agentVersion?: string
  systematicVersion?: string
  verdict: VersionVerdict
}

type Resolved<T> = {ok: true; value: T} | {ok: false; reason: string}
type Gh = (args: string[]) => Promise<CommandResult>

export interface VersionChecker {
  /** One check per step that would receive the profile (`wired` or `missing`). Never throws. */
  checkSteps: (report: SystematicWiringReport, payload: ProfilePayload) => Promise<readonly StepVersionCheck[]>
}

// ─── Reads ────────────────────────────────────────────────────────────────────

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failed(reason: string): {ok: false; reason: string} {
  return {ok: false, reason}
}

async function ghSafely(gh: Gh, args: string[]): Promise<CommandResult> {
  try {
    return await gh(args)
  } catch (error) {
    return {stdout: '', stderr: errorMessage(error), exitCode: 1}
  }
}

/** A file at a ref, read raw. A 404 and any other failure are told apart in the reason. */
async function readRepoFile(gh: Gh, repo: string, path: string, ref: string): Promise<Resolved<string>> {
  const result = await ghSafely(gh, [
    'api',
    '--header',
    'Accept: application/vnd.github.raw',
    `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
  ])
  const outcome = classifyGhFetch(result)
  if (outcome.kind === 'ok') return {ok: true, value: outcome.content}
  return failed(outcome.kind === 'missing' ? `${path} not found at ${repo}@${ref}` : outcome.reason)
}

const SYSTEMATIC_VERSION_DECLARATION = /DEFAULT_SYSTEMATIC_VERSION\s*=\s*['"](\d+\.\d+\.\d+(?:-[\w.]+)?)['"]/

function describeIssues(issues: readonly VersionIssue[]): string {
  const shown = issues.slice(0, MAX_ISSUES_SHOWN).map(issue => {
    const keys = issue.keys === undefined || issue.keys.length === 0 ? '' : ` (${issue.keys.join(', ')})`
    return `${issue.path === '' ? '(root)' : issue.path} ${issue.code}${keys}`
  })
  const more = issues.length - shown.length
  return `${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`
}

function describeStep(step: SystematicStepReport): string {
  const caller = `${step.workflow} job ${step.job} step ${step.stepOrdinal}${step.stepName === undefined ? '' : ` "${step.stepName}"`}`
  const via = (hop: {file: string; ordinal: number; name?: string | undefined}) =>
    ` via ${hop.file} step ${hop.ordinal}${hop.name === undefined ? '' : ` "${hop.name}"`}`
  if (step.composite === undefined || step.compositeStep === undefined) return caller
  return [
    ...(step.via ?? []).map(hop => ({file: hop.composite, ordinal: hop.step.ordinal, name: hop.step.name})),
    {file: step.composite, ordinal: step.compositeStep.ordinal, name: step.compositeStep.name},
  ].reduce((text, hop) => `${text}${via(hop)}`, caller)
}

// ─── Checker ──────────────────────────────────────────────────────────────────

/** One checker per run: it holds the caches. `gh` is the seam; nothing here touches the network itself. */
export function createVersionChecker(gh: Gh): VersionChecker {
  const systematicByAgent = new Map<string, Promise<Resolved<string>>>()
  const schemaBySystematic = new Map<string, Promise<Resolved<ProfileSchema>>>()

  function systematicVersionFor(agentRef: string): Promise<Resolved<string>> {
    const cached = systematicByAgent.get(agentRef)
    if (cached !== undefined) return cached
    const pending = (async (): Promise<Resolved<string>> => {
      const file = await readRepoFile(gh, AGENT_REPO, AGENT_CONSTANTS_PATH, agentRef)
      if (!file.ok) return failed(`Systematic version loaded by ${agentRef} unknown: ${file.reason}`)
      const version = SYSTEMATIC_VERSION_DECLARATION.exec(file.value)?.[1]
      return version === undefined
        ? failed(
            `Systematic version loaded by ${agentRef} unknown: no DEFAULT_SYSTEMATIC_VERSION in ${AGENT_CONSTANTS_PATH}`,
          )
        : {ok: true, value: version}
    })()
    systematicByAgent.set(agentRef, pending)
    return pending
  }

  function schemaFor(systematicVersion: string): Promise<Resolved<ProfileSchema>> {
    const cached = schemaBySystematic.get(systematicVersion)
    if (cached !== undefined) return cached
    const pending = (async (): Promise<Resolved<ProfileSchema>> => {
      const ref = `v${systematicVersion}`
      const file = await readRepoFile(gh, SYSTEMATIC_REPO, SYSTEMATIC_SCHEMA_PATH, ref)
      if (!file.ok) return failed(`Systematic ${systematicVersion} schema unavailable: ${file.reason}`)
      try {
        return {ok: true, value: compileSchema(JSON.parse(file.value), `${SYSTEMATIC_REPO}@${ref}`)}
      } catch (error) {
        const message = error instanceof SystematicProfileError ? error.message : errorMessage(error)
        return failed(`Systematic ${systematicVersion} schema unusable: ${message}`)
      }
    })()
    schemaBySystematic.set(systematicVersion, pending)
    return pending
  }

  async function checkStep(step: SystematicStepReport, payload: ProfilePayload): Promise<StepVersionCheck | undefined> {
    if (step.wiring.state !== 'wired' && step.wiring.state !== 'missing') return undefined
    const label = describeStep(step)
    // The repository's own root action names no `fro-bot/agent` release: which Systematic it loads is its own business.
    if (step.agentRef === undefined) {
      return {
        label,
        verdict: {
          kind: 'unknown',
          reason: "no fro-bot/agent pin to resolve: the step runs the repository's own action",
        },
      }
    }

    const {pin} = step.agentRef
    const base = {
      label,
      agentRef: pin,
      ...(step.agentRef.version === undefined ? {} : {agentVersion: step.agentRef.version}),
    }
    // GitHub Actions only accepts a full SHA in `uses:`, so a short one cannot be what runs: say so.
    if (ANY_SHA.test(pin) && !FULL_SHA.test(pin)) {
      return {
        ...base,
        verdict: {kind: 'unknown', reason: `abbreviated SHA ${pin} cannot be resolved; pin the full 40-character SHA`},
      }
    }

    const systematic = await systematicVersionFor(pin)
    if (!systematic.ok) return {...base, verdict: {kind: 'unknown', reason: systematic.reason}}

    const known = {...base, systematicVersion: systematic.value}
    const schema = await schemaFor(systematic.value)
    if (!schema.ok) return {...known, verdict: {kind: 'unknown', reason: schema.reason}}

    const result = schema.value.safeParse(payload)
    if (result.success) return {...known, verdict: {kind: 'parses'}}
    return {
      ...known,
      verdict: {
        kind: 'rejected',
        issues: result.error.issues.map(issue => ({
          path: issue.path.map(String).join('.'),
          code: issue.code,
          ...(issue.code === 'unrecognized_keys' ? {keys: issue.keys} : {}),
        })),
      },
    }
  }

  return {
    async checkSteps(report, payload) {
      const steps = report.workflows.flatMap(workflow => (workflow.kind === 'analyzed' ? workflow.steps : []))
      const checks = await Promise.all(steps.map(step => checkStep(step, payload)))
      return checks.filter((check): check is StepVersionCheck => check !== undefined)
    },
  }
}

// ─── Wording ──────────────────────────────────────────────────────────────────

/** The agent as the report names it: the release label and the short ref that was read, or the ref alone. */
function describeAgent(check: StepVersionCheck): string {
  const ref =
    check.agentRef === undefined
      ? undefined
      : FULL_SHA.test(check.agentRef)
        ? check.agentRef.slice(0, 7)
        : check.agentRef
  if (ref === undefined) return check.agentVersion ?? '(unknown version)'
  return check.agentVersion === undefined || check.agentVersion === ref ? ref : `${check.agentVersion} (${ref})`
}

/** The warning for a rejected step, and the cause in a failed apply. Paths, codes and key names only. */
export function describeRejection(check: StepVersionCheck): string {
  const issues = check.verdict.kind === 'rejected' ? describeIssues(check.verdict.issues) : ''
  return `fro-bot/agent ${describeAgent(check)} loads Systematic ${check.systematicVersion ?? '(unknown version)'}, which cannot parse this profile (${issues}). ${VERSION_CHECK_FIX}`
}

/** A rejected step with its place in the workflow, for a failure or a notice. */
export function describeRejectedStep(check: StepVersionCheck): string {
  return `${check.label}: ${describeRejection(check)}`
}

/** Report lines for one repository: a warning per rejected step, a note per step that could not be checked, and a line per step that parses. */
export function describeVersionChecks(checks: readonly StepVersionCheck[]): string[] {
  return checks.flatMap(check => {
    if (check.verdict.kind === 'rejected') return [`    - ${check.label}: WARNING ${describeRejection(check)}`]
    if (check.verdict.kind === 'unknown') {
      return [`    - ${check.label}: version check skipped (${check.verdict.reason})`]
    }
    // Said out loud, so a clean run is not mistaken for a run that did not check.
    return [
      `    - ${check.label}: fro-bot/agent ${describeAgent(check)} loads Systematic ${check.systematicVersion ?? '(unknown version)'}, which parses this profile`,
    ]
  })
}

export function rejectedChecks(checks: readonly StepVersionCheck[]): StepVersionCheck[] {
  return checks.filter(check => check.verdict.kind === 'rejected')
}
