import type {Document} from 'yaml'

import type {CommandResult} from './setup-core/gh'
import {lstat, mkdir, readFile, realpath, writeFile} from 'node:fs/promises'
import {dirname, join, relative, resolve, sep} from 'node:path'

import {isMap, isScalar, Pair, parseDocument, Scalar, YAMLMap} from 'yaml'
import {localAction, type FetchOutcome, type FileFetcher} from './setup-core/workflow-analyzer'

/**
 * Verification and in-place editing of a consumer repository's Fro Bot workflow
 * for the `single-workflow` storage profile: one job runs `fro-bot/agent` with
 * `isolate-agent: true`, S3 inputs from repository variables, and the per-repo IAM
 * user's static keys in the env of the step that runs the agent (and nowhere else).
 *
 * The agent step is either direct or behind a local composite action. A composite
 * must only forward the S3 values (`${{ inputs.* }}`), never hard-code them: another
 * workflow may call the composite without isolation.
 */

type Mapping = Record<string, unknown>
type NodePath = readonly (string | number)[]

export const SESSION_STORE_CONCURRENCY_GROUP = 'fro-bot-action-session-store'
const MAX_COMPOSITE_DEPTH = 4
/** The fro-bot/agent release whose sandbox isolation (UID separation, env filtering) was audited. */
export const MIN_ISOLATED_AGENT_VERSION = 'v0.164.1'
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/
const MAX_TAG_PAGES = 40
const SHA_PATTERN = /^[0-9a-f]{40}$/i

const ENV_ACCESS_KEY = 'AWS_ACCESS_KEY_ID'
const ENV_SECRET_KEY = 'AWS_SECRET_ACCESS_KEY'
const SECRET_ACCESS_KEY_ID = 'FRO_BOT_S3_ACCESS_KEY_ID'
const SECRET_SECRET_ACCESS_KEY = 'FRO_BOT_S3_SECRET_ACCESS_KEY'
const CREDENTIAL_NAMES = [
  ENV_ACCESS_KEY,
  ENV_SECRET_KEY,
  'AWS_SESSION_TOKEN',
  SECRET_ACCESS_KEY_ID,
  SECRET_SECRET_ACCESS_KEY,
] as const

type InputRequirement = {literal: string} | {variable: string}

/** Agent inputs the profile pins, in the order they are written. */
const INPUT_REQUIREMENTS: readonly (readonly [string, InputRequirement])[] = [
  ['s3-backup', {literal: 'true'}],
  ['s3-bucket', {variable: 'FRO_BOT_S3_BUCKET'}],
  ['aws-region', {variable: 'FRO_BOT_S3_REGION'}],
  ['s3-prefix', {variable: 'FRO_BOT_S3_PREFIX'}],
  ['s3-expected-bucket-owner', {variable: 'FRO_BOT_S3_EXPECTED_BUCKET_OWNER'}],
  ['s3-sse-encryption', {literal: 'AES256'}],
]

/** Never forwarded: a composite shared with other workflows must not be isolated or un-isolated by a caller. */
const ISOLATE_INPUT = 'isolate-agent'
const ISOLATE_REQUIREMENT: InputRequirement = {literal: 'true'}

/**
 * The two key secrets. With a composite action they travel as composite inputs and only the inner
 * `fro-bot/agent` step turns them into env, so no other inner step can read them.
 */
const KEY_INPUTS = [
  {input: 's3-access-key-id', env: ENV_ACCESS_KEY, secret: SECRET_ACCESS_KEY_ID},
  {input: 's3-secret-access-key', env: ENV_SECRET_KEY, secret: SECRET_SECRET_ACCESS_KEY},
] as const

/** Booleans whose composite default must be 'false'; every other forwarded input defaults to empty. */
const BOOLEAN_INPUTS = new Set(['s3-backup'])

export class SingleWorkflowEditRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SingleWorkflowEditRefusal'
  }
}

export interface WorkflowEdit {
  path: string
  before: string
  after: string
}

interface ParsedFile {
  path: string
  text: string
  doc: Document
  js: Mapping
}

interface StepRef {
  file: ParsedFile
  path: NodePath
  step: Mapping
}

/** `chain[0]` is the workflow step; the last entry is the `fro-bot/agent` step itself. */
interface AgentLocation {
  jobId: string
  chain: readonly StepRef[]
}

function parseRelease(tag: string): [number, number, number] | undefined {
  const match = RELEASE_TAG.exec(tag)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

function compareVersions(left: string, right: string): number {
  const a = parseRelease(left) ?? [0, 0, 0]
  const b = parseRelease(right) ?? [0, 0, 0]
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Resolves a pinned commit SHA to fro-bot/agent release tags through `gh api` (the tag list reports
 * the dereferenced commit for annotated tags). Only plain `vX.Y.Z` tags count; the highest wins.
 */
export function createAgentReleaseResolver(gh: (args: string[]) => Promise<CommandResult>): AgentReleaseResolver {
  const cache = new Map<string, Promise<{version: string} | {problem: string}>>()

  async function lookup(sha: string): Promise<{version: string} | {problem: string}> {
    const releases: string[] = []
    for (let page = 1; page <= MAX_TAG_PAGES; page += 1) {
      const result = await gh(['api', `/repos/fro-bot/agent/tags?per_page=100&page=${page}`])
      if (result.exitCode !== 0) {
        return {
          problem: `Could not resolve fro-bot/agent@${sha.slice(0, 12)} to a release: ${result.stderr.trim() || `gh exited with code ${result.exitCode}`}.`,
        }
      }
      let tags: unknown
      try {
        tags = JSON.parse(result.stdout)
      } catch {
        return {problem: `Could not resolve fro-bot/agent@${sha.slice(0, 12)} to a release: malformed tag list.`}
      }
      if (!Array.isArray(tags) || tags.length === 0) break
      for (const tag of tags) {
        if (!isMapping(tag) || typeof tag.name !== 'string' || !isMapping(tag.commit)) continue
        if (typeof tag.commit.sha === 'string' && tag.commit.sha.toLowerCase() === sha && parseRelease(tag.name)) {
          releases.push(tag.name)
        }
      }
    }
    const [highest] = releases.toSorted((left, right) => compareVersions(right, left))
    if (highest === undefined) {
      return {
        problem: `fro-bot/agent pin ${sha.slice(0, 12)} is not a published vX.Y.Z release tag; pin a release commit at or above ${MIN_ISOLATED_AGENT_VERSION}.`,
      }
    }
    return {version: highest}
  }

  return sha => {
    const key = sha.toLowerCase()
    const cached = cache.get(key)
    if (cached) return cached
    const pending = lookup(key)
    cache.set(key, pending)
    return pending
  }
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAgentUses(uses: unknown): uses is string {
  return typeof uses === 'string' && uses.startsWith('fro-bot/agent@')
}

function expressionPattern(context: 'vars' | 'secrets' | 'inputs', name: string): RegExp {
  return new RegExp(String.raw`^\$\{\{\s*${context}\.${name.replaceAll('-', String.raw`\-`)}\s*\}\}$`)
}

function matchesRequirement(value: unknown, requirement: InputRequirement): boolean {
  if (typeof value !== 'string' && typeof value !== 'boolean') return false
  const text = String(value).trim()
  if ('literal' in requirement) return text === requirement.literal
  return expressionPattern('vars', requirement.variable).test(text)
}

function describeRequirement(requirement: InputRequirement): string {
  return 'literal' in requirement ? `'${requirement.literal}'` : `\${{ vars.${requirement.variable} }}`
}

function forwardedInputName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return /^\$\{\{\s*inputs\.([\w-]+)\s*\}\}$/.exec(value.trim())?.[1]
}

function unwrap(outcome: FetchOutcome, path: string): {text: string} | {problem: string} {
  if (outcome.kind === 'ok') return {text: outcome.content}
  if (outcome.kind === 'missing') return {problem: `${path} is missing`}
  return {problem: `${path} is unreachable: ${outcome.reason}`}
}

async function loadYaml(fetchFile: FileFetcher, path: string): Promise<{file: ParsedFile} | {problem: string}> {
  let outcome: FetchOutcome
  try {
    outcome = await fetchFile(path)
  } catch (error) {
    return {problem: `${path} is unreachable: ${errorMessage(error)}`}
  }
  const loaded = unwrap(outcome, path)
  if ('problem' in loaded) return loaded

  const doc = parseDocument(loaded.text, {merge: true})
  if (doc.errors.length > 0) {
    return {problem: `${path} is not valid YAML: ${doc.errors[0]?.message ?? 'parse error'}`}
  }
  const js: unknown = doc.toJS()
  if (!isMapping(js)) return {problem: `${path} must contain a YAML mapping at the top level`}
  return {file: {path, text: loaded.text, doc, js}}
}

async function loadComposite(fetchFile: FileFetcher, dir: string): Promise<{file: ParsedFile} | {problem: string}> {
  const attempted: string[] = []
  for (const name of ['action.yml', 'action.yaml']) {
    const path = dir === '.' ? name : `${dir}/${name}`
    const loaded = await loadYaml(fetchFile, path)
    if ('file' in loaded) return loaded
    if (!loaded.problem.endsWith('is missing')) return loaded
    attempted.push(path)
  }
  return {problem: `composite action not found (${attempted.join(', ')})`}
}

function jobsOf(workflow: Mapping): [string, Mapping][] {
  if (!isMapping(workflow.jobs)) return []
  return Object.entries(workflow.jobs).filter((entry): entry is [string, Mapping] => isMapping(entry[1]))
}

async function collectAgentLocations(
  fetchFile: FileFetcher,
  workflow: ParsedFile,
): Promise<{locations: AgentLocation[]; violations: string[]}> {
  const locations: AgentLocation[] = []
  const violations: string[] = []

  async function visit(jobId: string, chain: readonly StepRef[], trail: readonly string[]): Promise<void> {
    const current = chain.at(-1)
    if (!current) return
    const {uses} = current.step
    if (isAgentUses(uses)) {
      locations.push({jobId, chain})
      return
    }
    const action = localAction(typeof uses === 'string' ? uses : undefined)
    if (action.kind === 'none') return
    if (action.kind === 'unknown') {
      violations.push(`Job '${jobId}' uses a local action that cannot be followed: ${action.reason}.`)
      return
    }
    if (trail.includes(action.dir) || trail.length >= MAX_COMPOSITE_DEPTH) {
      violations.push(
        `Job '${jobId}' local action ${action.dir} is cyclic or nested deeper than ${MAX_COMPOSITE_DEPTH}.`,
      )
      return
    }
    const composite = await loadComposite(fetchFile, action.dir)
    if ('problem' in composite) {
      violations.push(`Job '${jobId}' local action could not be read: ${composite.problem}.`)
      return
    }
    const runs = composite.file.js.runs
    const steps = isMapping(runs) && Array.isArray(runs.steps) ? runs.steps : []
    for (const [index, inner] of steps.entries()) {
      if (!isMapping(inner)) continue
      await visit(
        jobId,
        [...chain, {file: composite.file, path: ['runs', 'steps', index], step: inner}],
        [...trail, action.dir],
      )
    }
  }

  for (const [jobId, job] of jobsOf(workflow.js)) {
    const steps = Array.isArray(job.steps) ? job.steps : []
    for (const [index, step] of steps.entries()) {
      if (!isMapping(step)) continue
      await visit(jobId, [{file: workflow, path: ['jobs', jobId, 'steps', index], step}], [])
    }
  }
  return {locations, violations}
}

function concurrencySatisfied(value: unknown): boolean {
  if (!isMapping(value)) return false
  const cancel = value['cancel-in-progress']
  return (
    value.group === SESSION_STORE_CONCURRENCY_GROUP && (cancel === false || cancel === 'false') && value.queue === 'max'
  )
}

function compositeInputDefaultProblem(file: ParsedFile, name: string, allowFalse: boolean): string | undefined {
  const declared = isMapping(file.js.inputs) ? file.js.inputs[name] : undefined
  if (!isMapping(declared)) return `composite ${file.path} must declare input '${name}'`
  if (declared.required === true) return `composite input '${name}' in ${file.path} must not be required`
  const fallback = declared.default
  if (fallback === undefined || fallback === '' || (allowFalse && (fallback === 'false' || fallback === false))) {
    return undefined
  }
  return `composite input '${name}' in ${file.path} must default to ${allowFalse ? "empty or 'false'" : 'empty'}, not ${JSON.stringify(fallback)}; its default must not carry the real value`
}

/** One value the verifier follows from the agent step up to the workflow step that calls the composite. */
interface TraceResult {
  value?: unknown
  problem?: string
  /** The workflow-step `with` key the value came from (composite case only). */
  topKey?: string
  /** Every composite input that carries the value, with the one place that input may be referenced. */
  carriers?: CredentialCarrier[]
}

/** A composite input that carries a credential, and its single permitted reference. */
interface CredentialCarrier {
  file: ParsedFile
  /** Input name, as declared in `file`. */
  name: string
  /** The step in `file` that may reference it, and where: `env.AWS_*` on the agent, or `with.<next input>` on a nested composite step. */
  allowed: {stepPath: NodePath; section: 'with' | 'env'; key: string}
}

/**
 * Follows `${{ inputs.x }}` references from the agent step's value up through each composite to the
 * calling workflow step. A value that is not forwarded (missing or hard-coded) is a problem.
 */
function traceThroughComposites(
  location: AgentLocation,
  start: unknown,
  input: string,
  hint: string,
  startSpot: {section: 'with' | 'env'; key: string} = {section: 'with', key: input},
): TraceResult {
  let level = location.chain.length - 1
  let value = start
  let topKey: string | undefined
  let spot = startSpot
  const carriers: CredentialCarrier[] = []
  while (level > 0) {
    const composite = location.chain[level]
    const name = forwardedInputName(value)
    if (composite === undefined) break
    if (name === undefined) {
      return {
        problem:
          value === undefined
            ? `Composite ${composite.file.path} does not forward '${input}' to fro-bot/agent; ${hint}.`
            : `Composite ${composite.file.path} has '${input}' hard-coded; it must forward \${{ inputs.${input} }} so other callers are not forced into S3.`,
      }
    }
    const problem = compositeInputDefaultProblem(composite.file, name, !KEY_INPUTS.some(key => key.input === name))
    if (problem) return {problem: `${problem} (input '${name}' for '${input}' default).`}
    carriers.push({file: composite.file, name, allowed: {stepPath: composite.path, ...spot}})
    level -= 1
    const caller = location.chain[level]
    value = isMapping(caller?.step.with) ? caller.step.with[name] : undefined
    topKey = name
    spot = {section: 'with', key: name}
  }
  return {value, topKey, carriers}
}

function isolateProblem(agent: StepRef, where: string): string | undefined {
  const value = isMapping(agent.step.with) ? agent.step.with[ISOLATE_INPUT] : undefined
  if (matchesRequirement(value, ISOLATE_REQUIREMENT)) return undefined
  return `${where} must set '${ISOLATE_INPUT}' to 'true' as a literal on the fro-bot/agent step itself (${agent.file.path}); it is never forwarded from a caller, and the static keys are only safe when the agent runs isolated.`
}

/** A credential location the verifier allows: the agent step's env keys and the workflow step's key inputs. */
interface AllowedCredential {
  file: ParsedFile
  stepPath: NodePath
  section: 'with' | 'env'
  key: string
}

const GITHUB_REPOSITORY_EXPRESSION = /^\$\{\{\s*github\.repository\s*\}\}$/

/**
 * A local composite runs from the job workspace, but the verifier reads it from the default branch.
 * That only proves what runs when the workspace holds this repository's checkout: every
 * actions/checkout before the composite step must fetch this repository, into the default path.
 * No ref restriction: a run using its own ref's composite has the same trust as the workflow file.
 */
function compositeSourceProblems(location: AgentLocation, repo: string | undefined, where: string): string[] {
  const [workflowStep] = location.chain
  if (!workflowStep || location.chain.length < 2) return []
  const stepIndex = workflowStep.path.at(-1)
  const job = jobsOf(workflowStep.file.js).find(([id]) => id === location.jobId)?.[1]
  const steps = Array.isArray(job?.steps) ? job.steps : []
  const checkouts = steps
    .slice(0, typeof stepIndex === 'number' ? stepIndex : 0)
    .filter(
      (step): step is Mapping =>
        isMapping(step) && typeof step.uses === 'string' && /^actions\/checkout(?:@|$)/.test(step.uses),
    )
  if (checkouts.length === 0) {
    return [
      `${where} calls a local composite action with no actions/checkout step before it; the composite cannot be proven to come from this repository.`,
    ]
  }
  const problems: string[] = []
  for (const checkout of checkouts) {
    const withBlock = isMapping(checkout.with) ? checkout.with : {}
    const repository = withBlock.repository
    if (repository !== undefined) {
      const text = typeof repository === 'string' ? repository.trim() : ''
      const isThisRepo =
        GITHUB_REPOSITORY_EXPRESSION.test(text) || (repo !== undefined && text.toLowerCase() === repo.toLowerCase())
      if (!isThisRepo) {
        problems.push(
          `${where} runs actions/checkout with repository: ${JSON.stringify(repository)} before the local composite; only this repository (${repo ?? 'the github.repository expression'}) may be checked out there.`,
        )
      }
    }
    if (withBlock.path !== undefined) {
      problems.push(
        `${where} runs actions/checkout with path: set before the local composite; the composite would not be read from the repository root checkout.`,
      )
    }
  }
  return problems
}

function checkLocation(
  location: AgentLocation,
  violations: string[],
  allowed: AllowedCredential[],
  carriers: CredentialCarrier[],
  repo: string | undefined,
): void {
  const [workflowStep] = location.chain
  const agent = location.chain.at(-1)
  if (!workflowStep || !agent) return
  const where = `Job '${location.jobId}'`

  const job = jobsOf(workflowStep.file.js).find(([id]) => id === location.jobId)?.[1]
  if (!concurrencySatisfied(job?.concurrency)) {
    violations.push(
      `${where} must set job-level concurrency { group: ${SESSION_STORE_CONCURRENCY_GROUP}, cancel-in-progress: false, queue: max } to serialize S3 session access.`,
    )
  }

  const uses = String(agent.step.uses)
  const ref = uses.split('@').at(-1) ?? ''
  if (!SHA_PATTERN.test(ref)) {
    violations.push(
      `${where} pins fro-bot/agent to '${ref}', which is not a full 40-hex commit SHA; pin a commit, not a moveable tag or branch.`,
    )
  }

  violations.push(...compositeSourceProblems(location, repo, where))

  const isolation = isolateProblem(agent, where)
  if (isolation) violations.push(isolation)

  for (const [input, requirement] of INPUT_REQUIREMENTS) {
    const start = isMapping(agent.step.with) ? agent.step.with[input] : undefined
    const traced = traceThroughComposites(location, start, input, `add '${input}: \${{ inputs.${input} }}'`)
    if (traced.problem) {
      violations.push(traced.problem)
      continue
    }
    const {value} = traced
    if (value === undefined || value === null || value === '') {
      violations.push(
        `${where} must set '${input}' to ${describeRequirement(requirement)} on the step that runs the agent.`,
      )
    } else if (!matchesRequirement(value, requirement)) {
      violations.push(
        'literal' in requirement
          ? `${where} must set '${input}' to ${describeRequirement(requirement)}.`
          : `${where} must map '${input}' from vars.${requirement.variable}.`,
      )
    }
  }

  const agentEnv = isMapping(agent.step.env) ? agent.step.env : {}
  for (const key of KEY_INPUTS) {
    const traced = traceThroughComposites(
      location,
      agentEnv[key.env],
      key.input,
      `set ${key.env}: \${{ inputs.${key.input} }} in the env of the fro-bot/agent step only`,
      {section: 'env', key: key.env},
    )
    if (traced.problem) {
      violations.push(traced.problem)
      continue
    }
    carriers.push(...(traced.carriers ?? []))
    const text = typeof traced.value === 'string' ? traced.value.trim() : ''
    if (!expressionPattern('secrets', key.secret).test(text)) {
      violations.push(
        location.chain.length === 1
          ? `${where} must set ${key.env}: \${{ secrets.${key.secret} }} in the env of the step that runs the agent.`
          : `${where} must pass ${traced.topKey ?? key.input}: \${{ secrets.${key.secret} }} to the composite action; only the fro-bot/agent step inside it sets ${key.env}.`,
      )
    }
    allowed.push({file: agent.file, stepPath: agent.path, section: 'env', key: key.env})
    if (traced.topKey !== undefined) {
      allowed.push({file: workflowStep.file, stepPath: workflowStep.path, section: 'with', key: traced.topKey})
    }
  }
}

function stepAt(js: Mapping, path: NodePath): Mapping | undefined {
  let current: unknown = js
  for (const part of path) {
    if (Array.isArray(current)) current = current[Number(part)]
    else if (isMapping(current)) current = current[String(part)]
    else return undefined
  }
  return isMapping(current) ? current : undefined
}

/** A `workflow_call.secrets` entry that only declares a key secret; declaring it gives no step the key. */
function isBareKeyDeclaration(name: string, entry: unknown): boolean {
  if (!KEY_INPUTS.some(key => key.secret === name)) return false
  if (entry === null) return true
  return (
    isMapping(entry) &&
    Object.entries(entry).every(([field, value]) =>
      field === 'description' ? value === null || typeof value === 'string' : field === 'required' && value === false,
    )
  )
}

/** Copies along the path instead of deleting: YAML aliases share these objects with other places. */
function withoutKeyDeclarations(js: Mapping): Mapping {
  const {on} = js
  if (!isMapping(on) || !isMapping(on.workflow_call) || !isMapping(on.workflow_call.secrets)) return js
  const secrets = Object.entries(on.workflow_call.secrets).filter(([name, entry]) => !isBareKeyDeclaration(name, entry))
  return {...js, on: {...on, workflow_call: {...on.workflow_call, secrets: Object.fromEntries(secrets)}}}
}

/** Credential names or key secrets anywhere except the allowed spots leak the keys to more than the agent step. */
function credentialLeakViolations(
  workflow: ParsedFile,
  files: readonly ParsedFile[],
  allowed: readonly AllowedCredential[],
): string[] {
  const violations: string[] = []
  for (const file of files) {
    const copy = structuredClone(file.js)
    for (const entry of allowed.filter(item => item.file === file)) {
      const step = stepAt(copy, entry.stepPath)
      const section = step?.[entry.section]
      if (isMapping(section)) delete section[entry.key]
    }
    // GitHub secret names are case-insensitive.
    const searched = JSON.stringify(file === workflow ? withoutKeyDeclarations(copy) : copy).toUpperCase()
    if (CREDENTIAL_NAMES.some(name => searched.includes(name))) {
      violations.push(
        `${file.path} references AWS credential names or the FRO_BOT_S3 key secrets outside the one place they belong (the env of the fro-bot/agent step; with a composite, the two key inputs on the calling step). Remove them from job or workflow level, from the outer composite step, and from every other step.`,
      )
    }
  }
  return violations
}

const INPUTS_REFERENCE = /(?<![\w.-])inputs(?![\w-])/g
const INPUTS_NAMED = /^(?:\s*\.\s*([\w-]+)|\s*\[\s*(?:'([^']*)'|"([^"]*)")\s*\])/

/** Names `inputs` is read by in one expression; `undefined` marks a whole-object or dynamic reference. */
function inputReferences(expression: string): (string | undefined)[] {
  const found: (string | undefined)[] = []
  for (const match of expression.matchAll(INPUTS_REFERENCE)) {
    const named = INPUTS_NAMED.exec(expression.slice(match.index + match[0].length))
    found.push(named === null ? undefined : (named[1] ?? named[2] ?? named[3])?.toLowerCase())
  }
  return found
}

/** Every `${{ }}` body in a string; a bare `if:` condition counts as one without the braces. */
function expressionBodies(value: string, bare: boolean): string[] {
  const bodies = [...value.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map(match => match[1] ?? '')
  return bare ? [...bodies, value] : bodies
}

function collectInputReferences(node: unknown, key: string | undefined, found: (string | undefined)[]): void {
  if (typeof node === 'string') {
    for (const body of expressionBodies(node, key === 'if')) found.push(...inputReferences(body))
  } else if (Array.isArray(node)) {
    for (const item of node) collectInputReferences(item, key, found)
  } else if (isMapping(node)) {
    for (const [childKey, child] of Object.entries(node)) collectInputReferences(child, childKey, found)
  }
}

/**
 * A composite that carries the key inputs may read them in exactly one place (the forwarding `with:`
 * entry on the next composite step, or the agent step's `env.AWS_*`). Any other reference, and any
 * whole-`inputs` reference such as `toJSON(inputs)`, hands the keys to a step that is not the agent.
 */
function credentialInputViolations(carriers: readonly CredentialCarrier[]): string[] {
  const violations: string[] = []
  for (const file of new Set(carriers.map(carrier => carrier.file))) {
    const own = carriers.filter(carrier => carrier.file === file)
    const names = new Set(own.map(carrier => carrier.name.toLowerCase()))
    const copy = structuredClone(file.js)
    for (const {allowed} of own) {
      const section = stepAt(copy, allowed.stepPath)?.[allowed.section]
      if (isMapping(section)) delete section[allowed.key]
    }
    const found: (string | undefined)[] = []
    collectInputReferences(copy, undefined, found)
    const whole = found.includes(undefined)
    const leaked = [...names].filter(name => found.includes(name))
    if (whole || leaked.length > 0) {
      violations.push(
        `${file.path} references a credential input (${[...names].join(', ')}) ${whole ? 'through a whole-inputs expression such as toJSON(inputs)' : 'outside the one place it may be read'}; only the forwarding with: entry on the next composite step and env.AWS_* on the fro-bot/agent step may use it. Remove every other reference so no step but the agent receives the keys.`,
      )
    }
  }
  return violations
}

/** Resolves a pinned fro-bot/agent commit to its highest release version (e.g. `v0.164.1`), or says why not. */
export type AgentReleaseResolver = (sha: string) => Promise<{version: string} | {problem: string}>

export interface VerifySingleWorkflowOptions {
  /** The target repository (`owner/repo`); a checkout of exactly this repository counts as the default checkout. */
  repo?: string
  /** When given, every pinned agent SHA must resolve to a release at or above MIN_ISOLATED_AGENT_VERSION. */
  resolveAgentRelease?: AgentReleaseResolver
}

/**
 * Checks the Fro Bot workflow (and any local composite it calls) against the
 * single-workflow shape. Returns violations; an empty list means compliant.
 */
export async function verifySingleWorkflowFiles(
  fetchFile: FileFetcher,
  workflowPath: string,
  options: VerifySingleWorkflowOptions = {},
): Promise<string[]> {
  const loaded = await loadYaml(fetchFile, workflowPath)
  if ('problem' in loaded) return [`Workflow ${loaded.problem}.`]

  const {locations, violations} = await collectAgentLocations(fetchFile, loaded.file)
  if (locations.length === 0) {
    violations.push(`No fro-bot/agent step found in ${workflowPath}, directly or behind a local composite action.`)
    return violations
  }

  const jobIds = [...new Set(locations.map(location => location.jobId))]
  if (jobIds.length > 1) {
    violations.push(`Expected exactly one job that runs fro-bot/agent; found ${jobIds.join(', ')}.`)
  }
  const allowed: AllowedCredential[] = []
  const carriers: CredentialCarrier[] = []
  for (const location of locations) checkLocation(location, violations, allowed, carriers, options.repo)

  const files = [...new Set([loaded.file, ...locations.flatMap(location => location.chain.map(step => step.file))])]
  violations.push(...credentialLeakViolations(loaded.file, files, allowed), ...credentialInputViolations(carriers))

  if (options.resolveAgentRelease) {
    const shas = new Set(
      locations.flatMap(location => {
        const ref = String(location.chain.at(-1)?.step.uses).split('@').at(-1) ?? ''
        return SHA_PATTERN.test(ref) ? [ref.toLowerCase()] : []
      }),
    )
    for (const sha of shas) {
      const release = await options.resolveAgentRelease(sha)
      if ('problem' in release) violations.push(release.problem)
      else if (compareVersions(release.version, MIN_ISOLATED_AGENT_VERSION) < 0) {
        violations.push(
          `fro-bot/agent is pinned to ${release.version} (${sha.slice(0, 12)}); isolation was audited from ${MIN_ISOLATED_AGENT_VERSION}. Pin ${MIN_ISOLATED_AGENT_VERSION} or newer.`,
        )
      }
    }
  }
  return violations
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

function quoted(value: string): Scalar {
  const scalar = new Scalar(value)
  scalar.type = Scalar.QUOTE_SINGLE
  return scalar
}

function plain(value: string): Scalar {
  const scalar = new Scalar(value)
  scalar.type = Scalar.PLAIN
  return scalar
}

function requirementNode(requirement: InputRequirement): Scalar {
  if ('variable' in requirement) return plain(`\${{ vars.${requirement.variable} }}`)
  // Booleans stay quoted strings (the Action reads them as strings); AES256 is a bare word.
  return requirement.literal === 'AES256' ? plain(requirement.literal) : quoted(requirement.literal)
}

function keyIndex(map: YAMLMap, key: string): number {
  return map.items.findIndex(pair => isScalar(pair.key) && pair.key.value === key)
}

function ensureMap(doc: Document, path: NodePath, beforeKey?: string): YAMLMap {
  const existing = doc.getIn(path, true)
  if (isMap(existing)) return existing
  const parentPath = path.slice(0, -1)
  const key = String(path.at(-1))
  const parent = doc.getIn(parentPath, true)
  if (!isMap(parent)) throw new SingleWorkflowEditRefusal(`Cannot edit ${path.join('.')}: its parent is not a mapping.`)
  const created = new YAMLMap()
  const pair = new Pair(new Scalar(key), created)
  const index = beforeKey === undefined ? -1 : keyIndex(parent, beforeKey)
  if (index === -1) parent.items.push(pair)
  else parent.items.splice(index, 0, pair)
  return created
}

function setScalarKey(map: YAMLMap, key: string, value: Scalar): void {
  const index = keyIndex(map, key)
  if (index === -1) map.items.push(new Pair(new Scalar(key), value))
  else {
    const pair = map.items[index]
    if (pair) pair.value = value
  }
}

function stepLabel(ref: StepRef): string {
  return `${ref.file.path} ${ref.path.join('.')}`
}

/** Direct workflow: the keys go in the env of the agent step. */
function ensureCredentialEnv(doc: Document, ref: StepRef): boolean {
  const current = isMapping(ref.step.env) ? ref.step.env : {}
  const missing = KEY_INPUTS.filter(key => current[key.env] === undefined)
  for (const key of KEY_INPUTS) {
    const value = current[key.env]
    if (
      value !== undefined &&
      !(typeof value === 'string' && expressionPattern('secrets', key.secret).test(value.trim()))
    ) {
      throw new SingleWorkflowEditRefusal(
        `${stepLabel(ref)} already sets ${key.env} to a different value; refusing to overwrite it. Set it to \${{ secrets.${key.secret} }} by hand.`,
      )
    }
  }
  if (missing.length === 0) return false
  const env = ensureMap(doc, [...ref.path, 'env'], 'with')
  for (const key of missing) setScalarKey(env, key.env, plain(`\${{ secrets.${key.secret} }}`))
  return true
}

/** Composite: the agent step inside it maps the key inputs to env; the outer step must carry none. */
function ensureCompositeKeyWiring(
  workflowDoc: Document,
  workflowStep: StepRef,
  composite: StepRef,
): {workflow: boolean; composite: boolean} {
  const outerEnv = isMapping(workflowStep.step.env) ? workflowStep.step.env : {}
  if (CREDENTIAL_NAMES.some(name => name in outerEnv)) {
    throw new SingleWorkflowEditRefusal(
      `${stepLabel(workflowStep)} sets AWS credential env on the step that calls the composite action, which exposes the keys to every step inside it. Remove it; the keys are passed as composite inputs instead.`,
    )
  }
  let touchedWorkflow = false
  let touchedComposite = false
  const agentEnv = isMapping(composite.step.env) ? composite.step.env : {}
  for (const key of KEY_INPUTS) {
    const current = agentEnv[key.env]
    let inputName: string = key.input
    if (current === undefined) {
      const env = ensureMap(composite.file.doc, [...composite.path, 'env'], 'with')
      setScalarKey(env, key.env, plain(`\${{ inputs.${key.input} }}`))
      touchedComposite = true
    } else {
      const forwarded = forwardedInputName(current)
      if (forwarded === undefined) {
        throw new SingleWorkflowEditRefusal(
          `${stepLabel(composite)} already sets ${key.env} to a different value; refusing to overwrite it. Set it to \${{ inputs.${key.input} }} by hand.`,
        )
      }
      inputName = forwarded
    }
    if (ensureCompositeInput(composite.file.doc, composite.file, inputName, false)) touchedComposite = true

    const existing = isMapping(workflowStep.step.with) ? workflowStep.step.with[inputName] : undefined
    if (existing === undefined) {
      const withMap = ensureMap(workflowDoc, [...workflowStep.path, 'with'])
      setScalarKey(withMap, inputName, plain(`\${{ secrets.${key.secret} }}`))
      touchedWorkflow = true
    } else if (!(typeof existing === 'string' && expressionPattern('secrets', key.secret).test(existing.trim()))) {
      throw new SingleWorkflowEditRefusal(
        `${stepLabel(workflowStep)} already sets '${inputName}' to a different value; refusing to overwrite it. Set it to \${{ secrets.${key.secret} }} by hand.`,
      )
    }
  }
  return {workflow: touchedWorkflow, composite: touchedComposite}
}

function ensureWithValue(doc: Document, ref: StepRef, key: string, requirement: InputRequirement): boolean {
  const current = isMapping(ref.step.with) ? ref.step.with[key] : undefined
  if (matchesRequirement(current, requirement)) return false
  const withMap = ensureMap(doc, [...ref.path, 'with'])
  setScalarKey(withMap, key, requirementNode(requirement))
  return true
}

function ensureCompositeInput(
  doc: Document,
  file: ParsedFile,
  name: string,
  booleanInput = BOOLEAN_INPUTS.has(name),
): boolean {
  if (isMapping(file.js.inputs) && isMapping(file.js.inputs[name])) return false
  if (!isMap(doc.get('inputs', true))) {
    const inputs = new Pair(new Scalar('inputs'), new YAMLMap())
    const root = doc.contents
    if (!isMap(root)) throw new SingleWorkflowEditRefusal(`${file.path} must contain a YAML mapping at the top level.`)
    const runsIndex = keyIndex(root, 'runs')
    if (runsIndex === -1) root.items.push(inputs)
    else root.items.splice(runsIndex, 0, inputs)
  }
  const inputs = doc.get('inputs', true)
  if (!isMap(inputs)) return false
  const declaration = new YAMLMap()
  declaration.items.push(
    new Pair(new Scalar('description'), plain('Forwarded to fro-bot/agent (set by the calling workflow).')),
    new Pair(new Scalar('required'), new Scalar(false)),
    new Pair(new Scalar('default'), quoted(booleanInput ? 'false' : '')),
  )
  inputs.items.push(new Pair(new Scalar(name), declaration))
  return true
}

function ensureForwarding(doc: Document, composite: StepRef, input: string): {name: string; changed: boolean} {
  const forwarded = forwardedInputName(isMapping(composite.step.with) ? composite.step.with[input] : undefined)
  if (forwarded !== undefined) return {name: forwarded, changed: false}
  const withMap = ensureMap(doc, [...composite.path, 'with'])
  setScalarKey(withMap, input, plain(`\${{ inputs.${input} }}`))
  return {name: input, changed: true}
}

function ensureConcurrency(workflowDoc: Document, workflow: ParsedFile, jobId: string): boolean {
  const job = jobsOf(workflow.js).find(([id]) => id === jobId)?.[1]
  if (job?.concurrency !== undefined) {
    if (concurrencySatisfied(job.concurrency)) return false
    throw new SingleWorkflowEditRefusal(
      `Job '${jobId}' already has a different concurrency setting; refusing to overwrite it. Merge ${SESSION_STORE_CONCURRENCY_GROUP} (cancel-in-progress: false, queue: max) in by hand.`,
    )
  }
  const jobMap = workflowDoc.getIn(['jobs', jobId], true)
  if (!isMap(jobMap)) throw new SingleWorkflowEditRefusal(`Job '${jobId}' is not a mapping.`)
  const concurrency = new YAMLMap()
  concurrency.items.push(
    new Pair(new Scalar('group'), plain(SESSION_STORE_CONCURRENCY_GROUP)),
    new Pair(new Scalar('cancel-in-progress'), new Scalar(false)),
    new Pair(new Scalar('queue'), plain('max')),
  )
  const pair = new Pair(new Scalar('concurrency'), concurrency)
  const stepsIndex = keyIndex(jobMap, 'steps')
  if (stepsIndex === -1) jobMap.items.push(pair)
  else jobMap.items.splice(stepsIndex, 0, pair)
  return true
}

/**
 * Computes the edits that bring the workflow (and its local composite) into the
 * single-workflow shape, without touching disk. Refuses, rather than overwrites,
 * a conflicting concurrency or credential env, and refuses nested composites.
 */
export async function planSingleWorkflowEdits(fetchFile: FileFetcher, workflowPath: string): Promise<WorkflowEdit[]> {
  const loaded = await loadYaml(fetchFile, workflowPath)
  if ('problem' in loaded) throw new SingleWorkflowEditRefusal(`Workflow ${loaded.problem}.`)
  const workflow = loaded.file

  const {locations, violations} = await collectAgentLocations(fetchFile, workflow)
  if (violations.length > 0) throw new SingleWorkflowEditRefusal(violations.join('\n'))
  if (locations.length === 0) {
    throw new SingleWorkflowEditRefusal(
      `No fro-bot/agent step found in ${workflowPath}, directly or behind a local composite action.`,
    )
  }
  const jobIds = [...new Set(locations.map(location => location.jobId))]
  if (jobIds.length > 1) {
    throw new SingleWorkflowEditRefusal(
      `Expected exactly one job that runs fro-bot/agent; found ${jobIds.join(', ')}. Edit the workflow by hand.`,
    )
  }
  if (locations.some(location => location.chain.length > 2)) {
    throw new SingleWorkflowEditRefusal(
      'The agent step sits behind more than one local composite; edit the composites by hand.',
    )
  }

  const touched = new Set<ParsedFile>()
  const jobId = jobIds[0] ?? ''
  if (ensureConcurrency(workflow.doc, workflow, jobId)) touched.add(workflow)

  for (const location of locations) {
    const [workflowStep, composite] = location.chain
    const agent = location.chain.at(-1)
    if (!workflowStep || !agent) continue

    const isolation = isolateProblem(agent, `Job '${location.jobId}'`)
    if (isolation) {
      throw new SingleWorkflowEditRefusal(
        `${isolation} The editor never adds or rewrites it; set \`${ISOLATE_INPUT}: 'true'\` on that step by hand and re-run.`,
      )
    }

    for (const [input, requirement] of INPUT_REQUIREMENTS) {
      if (composite === undefined) {
        if (ensureWithValue(workflow.doc, workflowStep, input, requirement)) touched.add(workflow)
        continue
      }
      const forwarding = ensureForwarding(composite.file.doc, composite, input)
      if (forwarding.changed) touched.add(composite.file)
      if (ensureCompositeInput(composite.file.doc, composite.file, forwarding.name)) touched.add(composite.file)
      if (ensureWithValue(workflow.doc, workflowStep, forwarding.name, requirement)) touched.add(workflow)
    }

    if (composite === undefined) {
      if (ensureCredentialEnv(workflow.doc, workflowStep)) touched.add(workflow)
    } else {
      const wired = ensureCompositeKeyWiring(workflow.doc, workflowStep, composite)
      if (wired.workflow) touched.add(workflow)
      if (wired.composite) touched.add(composite.file)
    }
  }

  return [...touched].map(file => ({
    path: file.path,
    before: file.text,
    after: file.doc.toString({lineWidth: 0}),
  }))
}

// ---------------------------------------------------------------------------
// File sources and output
// ---------------------------------------------------------------------------

function insideDir(dir: string, path: string): string | undefined {
  const root = resolve(dir)
  const target = resolve(root, path)
  return target === root || target.startsWith(`${root}${sep}`) ? target : undefined
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/**
 * Walks every path component from the checkout root down and refuses any symlink (file or directory)
 * and any target that resolves outside the checkout. Components that do not exist yet are fine: a
 * write creates them as plain directories. The root itself may be reached through a symlink.
 */
async function symlinkProblem(dir: string, path: string): Promise<string | undefined> {
  const root = resolve(dir)
  const target = insideDir(dir, path)
  if (target === undefined) return `${path} is outside the checkout`
  let realRoot: string
  try {
    realRoot = await realpath(root)
  } catch (error) {
    return `the checkout ${dir} could not be resolved: ${errorMessage(error)}`
  }
  let current = root
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part)
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        return `${path} passes through a symlink at ${relative(root, current)}; refusing to read or write through it`
      }
    } catch (error) {
      if (isNotFound(error)) return undefined
      return `${path} could not be inspected: ${errorMessage(error)}`
    }
  }
  try {
    const real = await realpath(target)
    if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) return `${path} resolves outside the checkout`
  } catch (error) {
    if (!isNotFound(error)) return `${path} could not be resolved: ${errorMessage(error)}`
  }
  return undefined
}

/** Reads workflow files from a local checkout, never outside it and never through a symlink. */
export function localDirFetcher(dir: string): FileFetcher {
  return async path => {
    const target = insideDir(dir, path)
    if (target === undefined) return {kind: 'unreachable', reason: `${path} is outside the checkout`}
    const problem = await symlinkProblem(dir, path)
    if (problem !== undefined) return {kind: 'unreachable', reason: problem}
    try {
      return {kind: 'ok', content: await readFile(target, 'utf8')}
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return {kind: 'missing'}
      }
      return {kind: 'unreachable', reason: errorMessage(error)}
    }
  }
}

/** A fetcher that serves planned edits over a base fetcher, so plan mode can verify without writing. */
export function overlayFetcher(base: FileFetcher, edits: readonly WorkflowEdit[]): FileFetcher {
  const replaced = new Map(edits.map(edit => [edit.path, edit.after]))
  return async path => {
    const after = replaced.get(path)
    return after === undefined ? base(path) : {kind: 'ok', content: after}
  }
}

/**
 * Writes the planned edits only if every file still holds the content the plan was made from. On any
 * mismatch nothing is written: the plan is stale and must be regenerated.
 */
export async function writeWorkflowEdits(dir: string, edits: readonly WorkflowEdit[]): Promise<void> {
  const targets = edits.map(edit => {
    const target = insideDir(dir, edit.path)
    if (target === undefined) throw new Error(`Refusing to write ${edit.path}: it is outside the checkout.`)
    return {target, edit}
  })
  // Validate every target before the first write: one symlink stops the whole batch.
  const problems = (await Promise.all(targets.map(({edit}) => symlinkProblem(dir, edit.path)))).filter(
    (problem): problem is string => problem !== undefined,
  )
  if (problems.length > 0) throw new Error(`Nothing was written: ${problems.join('; ')}.`)
  const stale: string[] = []
  for (const {target, edit} of targets) {
    let current: string | undefined
    try {
      current = await readFile(target, 'utf8')
    } catch {
      current = undefined
    }
    if (current !== edit.before) stale.push(edit.path)
  }
  if (stale.length > 0) {
    throw new Error(
      `${stale.join(', ')} changed since the plan was made; nothing was written. Regenerate the plan and review the new diff.`,
    )
  }
  for (const {target, edit} of targets) {
    await mkdir(dirname(target), {recursive: true})
    await writeFile(target, edit.after)
  }
}

interface DiffOp {
  kind: ' ' | '-' | '+'
  line: string
}

function diffLines(before: readonly string[], after: readonly string[]): DiffOp[] {
  const rows = before.length + 1
  const cols = after.length + 1
  const table = Array.from({length: rows * cols}, () => 0)
  const at = (row: number, col: number): number => table[row * cols + col] ?? 0
  for (let row = before.length - 1; row >= 0; row -= 1) {
    for (let col = after.length - 1; col >= 0; col -= 1) {
      table[row * cols + col] =
        before[row] === after[col] ? at(row + 1, col + 1) + 1 : Math.max(at(row + 1, col), at(row, col + 1))
    }
  }
  const ops: DiffOp[] = []
  let row = 0
  let col = 0
  while (row < before.length && col < after.length) {
    if (before[row] === after[col]) {
      ops.push({kind: ' ', line: before[row] ?? ''})
      row += 1
      col += 1
    } else if (at(row + 1, col) >= at(row, col + 1)) {
      ops.push({kind: '-', line: before[row] ?? ''})
      row += 1
    } else {
      ops.push({kind: '+', line: after[col] ?? ''})
      col += 1
    }
  }
  for (; row < before.length; row += 1) ops.push({kind: '-', line: before[row] ?? ''})
  for (; col < after.length; col += 1) ops.push({kind: '+', line: after[col] ?? ''})
  return ops
}

function splitLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function formatFileDiff(edit: WorkflowEdit, context = 3): string[] {
  const ops = diffLines(splitLines(edit.before), splitLines(edit.after))
  const changed = ops.flatMap((op, index) => (op.kind === ' ' ? [] : [index]))
  if (changed.length === 0) return []

  // Merge changed indexes into hunks that include `context` lines either side.
  const ranges: [number, number][] = []
  for (const index of changed) {
    const start = Math.max(0, index - context)
    const end = Math.min(ops.length, index + context + 1)
    const last = ranges.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else ranges.push([start, end])
  }

  const output = [`--- a/${edit.path}`, `+++ b/${edit.path}`]
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end)
    const oldStart = ops.slice(0, start).filter(op => op.kind !== '+').length + 1
    const newStart = ops.slice(0, start).filter(op => op.kind !== '-').length + 1
    const oldCount = slice.filter(op => op.kind !== '+').length
    const newCount = slice.filter(op => op.kind !== '-').length
    output.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...slice.map(op => `${op.kind}${op.line}`))
  }
  return output
}

export function formatUnifiedDiff(edits: readonly WorkflowEdit[]): string {
  return edits.flatMap(edit => formatFileDiff(edit)).join('\n')
}
