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
 *   pin -> agent release (`# vX.Y.Z` comment, `@vX.Y.Z` tag, or a SHA matched to a tag)
 *       -> `DEFAULT_SYSTEMATIC_VERSION` in the agent's constants file at that tag
 *       -> Systematic's config schema at that version's tag -> parse the payload.
 *
 * Every link can be unknown (an unlabelled SHA, a floating tag, a tag that predates the constants
 * file or the schema). Unknown never blocks; only a schema that was read and rejected the payload does.
 * Each read is cached for the run, so a hundred repositories pinned to one release cost three reads.
 */

// ─── Constants ────────────────────────────────────────────────────────────────

const AGENT_REPO = 'fro-bot/agent'
const AGENT_CONSTANTS_PATH = 'packages/runtime/src/shared/constants.ts'
const SYSTEMATIC_REPO = 'marcusrbrown/systematic'
const SYSTEMATIC_SCHEMA_PATH = 'docs/public/schemas/v3/systematic-config.schema.json'

/** Issues listed per step before the rest are counted; a stray top-level key can repeat across agents. */
const MAX_ISSUES_SHOWN = 5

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

const RELEASE_TAG = /^refs\/tags\/(v\d+\.\d+\.\d+)$/

/** Release tag per commit SHA. Annotated tags point at a tag object, not a commit, and are skipped. */
async function readAgentTags(gh: Gh): Promise<Resolved<ReadonlyMap<string, string>>> {
  const result = await ghSafely(gh, [
    'api',
    '--paginate',
    `/repos/${AGENT_REPO}/git/matching-refs/tags`,
    '--jq',
    '.[] | [.ref, .object.sha, .object.type] | @tsv',
  ])
  if (result.exitCode !== 0) {
    return failed(result.stderr.trim() || `gh api exited with code ${result.exitCode}`)
  }

  const bySha = new Map<string, string>()
  for (const line of result.stdout.split('\n')) {
    const [ref, sha, type] = line.trim().split('\t')
    const tag = ref === undefined ? undefined : RELEASE_TAG.exec(ref)?.[1]
    if (tag === undefined || sha === undefined || type !== 'commit') continue
    const key = sha.toLowerCase()
    if (!bySha.has(key)) bySha.set(key, tag)
  }
  return {ok: true, value: bySha}
}

function tagForSha(tags: ReadonlyMap<string, string>, pin: string): string | undefined {
  const sha = pin.toLowerCase()
  const exact = tags.get(sha)
  if (exact !== undefined) return exact
  for (const [full, tag] of tags) {
    if (full.startsWith(sha)) return tag
  }
  return undefined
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
  let tags: Promise<Resolved<ReadonlyMap<string, string>>> | undefined
  const systematicByAgent = new Map<string, Promise<Resolved<string>>>()
  const schemaBySystematic = new Map<string, Promise<Resolved<ProfileSchema>>>()

  function agentTags() {
    tags ??= readAgentTags(gh)
    return tags
  }

  async function resolveAgentVersion(pin: string, known: string | undefined): Promise<Resolved<string>> {
    if (known !== undefined) return {ok: true, value: known}
    if (!/^[\da-f]{7,40}$/i.test(pin)) {
      return failed(`agent version unknown: pin ${pin} is not a release tag or SHA`)
    }
    const listed = await agentTags()
    if (!listed.ok) return failed(`agent version unknown: unable to list ${AGENT_REPO} tags (${listed.reason})`)
    const tag = tagForSha(listed.value, pin)
    return tag === undefined
      ? failed(`agent version unknown: no ${AGENT_REPO} release tag points at ${pin}; add a # vX.Y.Z comment`)
      : {ok: true, value: tag}
  }

  function systematicVersionFor(agentVersion: string): Promise<Resolved<string>> {
    const cached = systematicByAgent.get(agentVersion)
    if (cached !== undefined) return cached
    const pending = (async (): Promise<Resolved<string>> => {
      const file = await readRepoFile(gh, AGENT_REPO, AGENT_CONSTANTS_PATH, agentVersion)
      if (!file.ok) return failed(`Systematic version loaded by ${agentVersion} unknown: ${file.reason}`)
      const version = SYSTEMATIC_VERSION_DECLARATION.exec(file.value)?.[1]
      return version === undefined
        ? failed(
            `Systematic version loaded by ${agentVersion} unknown: no DEFAULT_SYSTEMATIC_VERSION in ${AGENT_CONSTANTS_PATH}`,
          )
        : {ok: true, value: version}
    })()
    systematicByAgent.set(agentVersion, pending)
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

    const agent = await resolveAgentVersion(step.agentRef.pin, step.agentRef.version)
    if (!agent.ok) return {label, verdict: {kind: 'unknown', reason: agent.reason}}

    const systematic = await systematicVersionFor(agent.value)
    if (!systematic.ok) return {label, agentVersion: agent.value, verdict: {kind: 'unknown', reason: systematic.reason}}

    const known = {label, agentVersion: agent.value, systematicVersion: systematic.value}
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

/** The warning for a rejected step, and the cause in a failed apply. Paths, codes and key names only. */
export function describeRejection(check: StepVersionCheck): string {
  const issues = check.verdict.kind === 'rejected' ? describeIssues(check.verdict.issues) : ''
  return `fro-bot/agent ${check.agentVersion ?? '(unknown version)'} loads Systematic ${check.systematicVersion ?? '(unknown version)'}, which cannot parse this profile (${issues}). ${VERSION_CHECK_FIX}`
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
      `    - ${check.label}: fro-bot/agent ${check.agentVersion ?? '(unknown version)'} loads Systematic ${check.systematicVersion ?? '(unknown version)'}, which parses this profile`,
    ]
  })
}

export function rejectedChecks(checks: readonly StepVersionCheck[]): StepVersionCheck[] {
  return checks.filter(check => check.verdict.kind === 'rejected')
}
