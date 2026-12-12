import type {Document} from 'yaml'

import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {dirname, resolve, sep} from 'node:path'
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
  ['isolate-agent', {literal: 'true'}],
]

/** Booleans whose composite default must be 'false'; every other forwarded input defaults to empty. */
const BOOLEAN_INPUTS = new Set(['s3-backup', 'isolate-agent'])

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

function compositeInputDefaultProblem(file: ParsedFile, name: string): string | undefined {
  const declared = isMapping(file.js.inputs) ? file.js.inputs[name] : undefined
  if (!isMapping(declared)) return `composite ${file.path} must declare input '${name}'`
  if (declared.required === true) return `composite input '${name}' in ${file.path} must not be required`
  const fallback = declared.default
  if (fallback === undefined || fallback === '' || fallback === 'false' || fallback === false) return undefined
  return `composite input '${name}' in ${file.path} must default to empty or 'false', not ${JSON.stringify(fallback)}; its default must not carry the real value`
}

function checkLocation(location: AgentLocation, violations: string[]): void {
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

  for (const [input, requirement] of INPUT_REQUIREMENTS) {
    let level = location.chain.length - 1
    let value: unknown = isMapping(agent.step.with) ? agent.step.with[input] : undefined
    let stopped = false
    while (level > 0) {
      const composite = location.chain[level]
      const name = forwardedInputName(value)
      if (composite === undefined) break
      if (name === undefined) {
        violations.push(
          value === undefined
            ? `Composite ${composite.file.path} does not forward '${input}' to fro-bot/agent; add '${input}: \${{ inputs.${input} }}'.`
            : `Composite ${composite.file.path} has '${input}' hard-coded; it must forward \${{ inputs.${input} }} so other callers are not forced into S3.`,
        )
        stopped = true
        break
      }
      const problem = compositeInputDefaultProblem(composite.file, name)
      if (problem) {
        violations.push(`${problem} (input '${name}' for '${input}' default).`)
      }
      level -= 1
      const caller = location.chain[level]
      value = isMapping(caller?.step.with) ? caller.step.with[name] : undefined
    }
    if (stopped) continue

    if (value === undefined || value === null || value === '') {
      violations.push(
        `${where} must set '${input}' to ${describeRequirement(requirement)} on the step that runs the agent.`,
      )
    } else if (!matchesRequirement(value, requirement)) {
      violations.push(
        'literal' in requirement
          ? `${where} must set '${input}' to ${describeRequirement(requirement)}${input === 'isolate-agent' ? ' (required: the static keys are only safe when the agent runs isolated)' : ''}.`
          : `${where} must map '${input}' from vars.${requirement.variable}.`,
      )
    }
  }

  const env = isMapping(workflowStep.step.env) ? workflowStep.step.env : {}
  for (const [name, secret] of [
    [ENV_ACCESS_KEY, SECRET_ACCESS_KEY_ID],
    [ENV_SECRET_KEY, SECRET_SECRET_ACCESS_KEY],
  ] as const) {
    const value = env[name]
    if (typeof value !== 'string' || !expressionPattern('secrets', secret).test(value.trim())) {
      violations.push(
        `${where} must set ${name}: \${{ secrets.${secret} }} in the env of the step that runs the agent.`,
      )
    }
  }
}

function stripAgentEnv(workflow: ParsedFile, locations: readonly AgentLocation[]): Mapping {
  const copy = structuredClone(workflow.js)
  for (const location of locations) {
    const [workflowStep] = location.chain
    if (!workflowStep) continue
    const job = jobsOf(copy).find(([id]) => id === location.jobId)?.[1]
    const step = Array.isArray(job?.steps) ? job.steps[workflowStep.path.at(-1) as number] : undefined
    if (isMapping(step)) delete step.env
  }
  return copy
}

/**
 * Checks the Fro Bot workflow (and any local composite it calls) against the
 * single-workflow shape. Returns violations; an empty list means compliant.
 */
export async function verifySingleWorkflowFiles(fetchFile: FileFetcher, workflowPath: string): Promise<string[]> {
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
  for (const location of locations) checkLocation(location, violations)

  const serialized = JSON.stringify(stripAgentEnv(loaded.file, locations))
  if (CREDENTIAL_NAMES.some(name => serialized.includes(name))) {
    violations.push(
      'AWS credential names or FRO_BOT_S3 key secrets appear outside the agent step env (job-level, workflow-level or another step); keep them on the step that runs the agent only.',
    )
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

function ensureCredentialEnv(doc: Document, ref: StepRef): boolean {
  const current = isMapping(ref.step.env) ? ref.step.env : {}
  const wanted = [
    [ENV_ACCESS_KEY, SECRET_ACCESS_KEY_ID],
    [ENV_SECRET_KEY, SECRET_SECRET_ACCESS_KEY],
  ] as const
  const missing = wanted.filter(([name]) => current[name] === undefined)
  for (const [name, secret] of wanted) {
    const value = current[name]
    if (
      value !== undefined &&
      !(typeof value === 'string' && expressionPattern('secrets', secret).test(value.trim()))
    ) {
      throw new SingleWorkflowEditRefusal(
        `${stepLabel(ref)} already sets ${name} to a different value; refusing to overwrite it. Set it to \${{ secrets.${secret} }} by hand.`,
      )
    }
  }
  if (missing.length === 0) return false
  const env = ensureMap(doc, [...ref.path, 'env'], 'with')
  for (const [name, secret] of missing) setScalarKey(env, name, plain(`\${{ secrets.${secret} }}`))
  return true
}

function ensureWithValue(doc: Document, ref: StepRef, key: string, requirement: InputRequirement): boolean {
  const current = isMapping(ref.step.with) ? ref.step.with[key] : undefined
  if (matchesRequirement(current, requirement)) return false
  const withMap = ensureMap(doc, [...ref.path, 'with'])
  setScalarKey(withMap, key, requirementNode(requirement))
  return true
}

function ensureCompositeInput(doc: Document, file: ParsedFile, name: string): boolean {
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
    new Pair(new Scalar('default'), quoted(BOOLEAN_INPUTS.has(name) ? 'false' : '')),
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

    if (ensureCredentialEnv(workflow.doc, workflowStep)) touched.add(workflow)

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

/** Reads workflow files from a local checkout, never outside it. */
export function localDirFetcher(dir: string): FileFetcher {
  return async path => {
    const target = insideDir(dir, path)
    if (target === undefined) return {kind: 'unreachable', reason: `${path} is outside the checkout`}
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

export async function writeWorkflowEdits(dir: string, edits: readonly WorkflowEdit[]): Promise<void> {
  const targets = edits.map(edit => {
    const target = insideDir(dir, edit.path)
    if (target === undefined) throw new Error(`Refusing to write ${edit.path}: it is outside the checkout.`)
    return {target, edit}
  })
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
