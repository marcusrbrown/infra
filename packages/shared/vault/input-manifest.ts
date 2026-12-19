/**
 * The operator-input manifest: which store record holds each input an operator command needs, who may read it, and where
 * it is recovered from when the record is missing. `apps/vault/config/inputs.json` is the checked-in file. It holds names
 * only, never a value, so every error and report built from it can say a name and never leak a secret.
 *
 * Two readers load it: `vault configure` (it must agree with the policies it applies) and the CLI (`infra vault inputs`,
 * and later the commands that resolve their inputs from the store). Neither can import the other, so the parser lives
 * here and returns one typed shape for both.
 */

/** A record is `<app>/<name>`: the path under the KV mount, as `readSecret` takes it. No `.` or `..` segment survives. */
const RECORD_PATH = /^[a-z][a-z\d-]*(?:\/[A-Za-z\d][\w.-]*)+$/
const INPUT_NAME = /^[A-Z][A-Z\d_]*$/
/**
 * `<kind>:<app>`: the command or script that reads an input. `build` is the CI step that builds before the deploy (KeeWeb's
 * `dist/` carries a secret), so the child it starts is handed only the names declared for it, not the deploy's SSH key. That
 * filters the child's environment; the step still reads the whole record with the same job identity.
 */
const COMMAND_ID = /^(?:build|deploy|provision|daily|configure):([a-z][a-z\d-]*)$/
const READER = /^(?:operator|status|(?:ci|service):[a-z][a-z\d-]*)$/

export const HOSTS_RECORD = 'config/hosts'
export const VPN_ADDRESS_RECORD = 'vpn/address'
export const VPN_ADDRESS_NAME = 'VPN_HOST'
/** The status tier reads these two records and no other. */
const STATUS_RECORDS: readonly string[] = [HOSTS_RECORD, VPN_ADDRESS_RECORD]

const REQUIREMENTS = ['required', 'optional', 'derived'] as const
const RECOVERIES = [
  'env-import',
  'host-file',
  'github-variable',
  're-entry',
  'offline-kit',
  'ci-only',
  'configure',
] as const
const SKIP_REASONS = ['unread', 'per-run-override'] as const

export type Requirement = (typeof REQUIREMENTS)[number]
/**
 * Where a missing input comes from. `env-import` is the repo `.env`, read once by `inputs import`. `host-file` is a file
 * on the host that holds it, read over an operator certificate by `inputs recover`. `github-variable` is a GitHub
 * Actions variable (not a secret), read by `inputs recover`, with the host file as the fallback where the deploy leaves
 * one. `re-entry` is `inputs set` at a hidden prompt.
 * `offline-kit` is the vault's own inputs, which never go through the store. `ci-only` exists only in a GitHub
 * Environment or a workflow, and is not stored here. `configure` is written by `vault configure` from `hosts.json`.
 */
export type Recovery = (typeof RECOVERIES)[number]
export type SkipReason = (typeof SKIP_REASONS)[number]

export interface ManifestRecord {
  /** `operator`, `status`, `ci:<app>` or `service:<name>`. Only `operator` and `status` have a policy today. */
  readers: readonly string[]
}

export interface ManifestInput {
  name: string
  /** `null` for an input the store never holds: the vault's own inputs, and what only a workflow has. */
  record: string | null
  requirement: Requirement
  recovery: Recovery
  /** The commands that resolve this input from the store, as `build:<app>`, `deploy:<app>`, `provision:<app>`, `daily:<name>`. */
  uses: readonly string[]
  /** The commands that read this input from the offline kit instead of the store. */
  offlineKit: readonly string[]
}

export interface SkippedInput {
  name: string
  reason: SkipReason
}

export interface InputManifest {
  records: Readonly<Record<string, ManifestRecord>>
  inputs: Readonly<Record<string, ManifestInput>>
  skipped: Readonly<Record<string, SkippedInput>>
}

type Rec = Record<string, unknown>

function mapping(value: unknown, label: string): Rec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} is not a mapping`)
  return value as Rec
}

function onlyKeys(value: Rec, allowed: readonly string[], label: string): void {
  const extra = Object.keys(value).filter(key => !allowed.includes(key))
  if (extra.length > 0) throw new Error(`${label} has fields no manifest declares: ${extra.join(', ')}`)
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    throw new Error(`${label} is not a list of strings`)
  }
  return value as string[]
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${label} must be one of ${allowed.join(', ')}`)
  }
  return value as T
}

function commands(value: unknown, label: string): string[] {
  const list = stringList(value ?? [], label)
  const bad = list.find(entry => !COMMAND_ID.test(entry))
  if (bad !== undefined)
    throw new Error(`${label} names a command id that is not <build|deploy|provision|daily|configure>:<app>`)
  if (new Set(list).size !== list.length) throw new Error(`${label} lists a command twice`)
  return list
}

const isVaultCommand = (id: string): boolean => COMMAND_ID.exec(id)?.[1] === 'vault'

function parseRecords(value: unknown): Record<string, ManifestRecord> {
  const records: Record<string, ManifestRecord> = {}
  for (const [path, raw] of Object.entries(mapping(value, 'records'))) {
    if (!RECORD_PATH.test(path)) {
      throw new Error(`record ${path} is not a path under the KV mount (<app>/<name>, no dot segment)`)
    }
    const entry = mapping(raw, `record ${path}`)
    onlyKeys(entry, ['readers'], `record ${path}`)
    const readers = stringList(entry.readers, `record ${path} readers`)
    for (const reader of readers) {
      if (!READER.test(reader)) {
        throw new Error(
          `record ${path} has a reader that is not operator, status, ci:<app> or service:<name>: ${reader}`,
        )
      }
    }
    if (new Set(readers).size !== readers.length) throw new Error(`record ${path} lists a reader twice`)
    if (!readers.includes('operator')) throw new Error(`record ${path} must list operator among its readers`)
    if (readers.includes('status') && !STATUS_RECORDS.includes(path)) {
      throw new Error(`record ${path} names the status tier: it may read ${STATUS_RECORDS.join(' and ')} only`)
    }
    if (path.endsWith('/provision') && (readers.length !== 1 || readers[0] !== 'operator')) {
      throw new Error(`record ${path} holds provisioning inputs and is readable by the operator only`)
    }
    records[path] = {readers}
  }
  return records
}

function parseInputs(value: unknown, records: Record<string, ManifestRecord>): Record<string, ManifestInput> {
  const inputs: Record<string, ManifestInput> = {}
  for (const [name, raw] of Object.entries(mapping(value, 'inputs'))) {
    if (!INPUT_NAME.test(name)) throw new Error(`input ${name} is not an environment variable name`)
    const entry = mapping(raw, `input ${name}`)
    onlyKeys(entry, ['record', 'requirement', 'recovery', 'uses', 'offlineKit'], `input ${name}`)
    const requirement = oneOf(entry.requirement, REQUIREMENTS, `input ${name} requirement`)
    const recovery = oneOf(entry.recovery, RECOVERIES, `input ${name} recovery`)
    const record = entry.record
    if (record !== null && typeof record !== 'string')
      throw new Error(`input ${name} record is neither a path nor null`)
    const storeless = recovery === 'offline-kit' || recovery === 'ci-only'
    if (storeless && record !== null) {
      throw new Error(`input ${name} is recovered from ${recovery}, so it has no store record`)
    }
    if (!storeless && record === null) {
      throw new Error(`input ${name} needs a store record: only offline-kit and ci-only inputs have none`)
    }
    if (record !== null) {
      if (!(record in records))
        throw new Error(`input ${name} names the record ${record}, which no record entry declares`)
      if (recovery === 'configure' && record !== HOSTS_RECORD) {
        throw new Error(`input ${name}: only ${HOSTS_RECORD} is written by \`vault configure\``)
      }
    }
    if (name === VPN_ADDRESS_NAME && record !== VPN_ADDRESS_RECORD) {
      throw new Error(
        `input ${name} is the VPN address: it lives in ${VPN_ADDRESS_RECORD} and nowhere else, never in ${HOSTS_RECORD}`,
      )
    }
    if (name !== VPN_ADDRESS_NAME && record === VPN_ADDRESS_RECORD) {
      throw new Error(`input ${name} names ${VPN_ADDRESS_RECORD}, which holds the VPN address only`)
    }
    const uses = commands(entry.uses, `input ${name} uses`)
    const offlineKit = commands(entry.offlineKit, `input ${name} offlineKit`)
    if (record !== null && uses.some(isVaultCommand)) {
      throw new Error(
        `input ${name} is resolved from the store for a vault command: vault recovery takes the offline kit only`,
      )
    }
    if (record?.endsWith('/provision') === true && uses.some(id => !id.startsWith('provision:'))) {
      throw new Error(`input ${name} is in a provision record, so only provision commands may resolve it`)
    }
    inputs[name] = {name, record, requirement, recovery, uses, offlineKit}
  }
  return inputs
}

function parseSkipped(value: unknown, inputs: Record<string, ManifestInput>): Record<string, SkippedInput> {
  const skipped: Record<string, SkippedInput> = {}
  for (const [name, raw] of Object.entries(mapping(value ?? {}, 'skipped'))) {
    if (!INPUT_NAME.test(name)) throw new Error(`skipped ${name} is not an environment variable name`)
    if (name in inputs) throw new Error(`${name} is both an input and skipped`)
    const entry = mapping(raw, `skipped ${name}`)
    onlyKeys(entry, ['reason'], `skipped ${name}`)
    skipped[name] = {name, reason: oneOf(entry.reason, SKIP_REASONS, `skipped ${name} reason`)}
  }
  return skipped
}

/**
 * Parses the manifest. Throws a sentence that names the record or input at fault. The manifest holds no value, so no
 * message here can carry one.
 */
export function parseInputManifest(json: unknown): InputManifest {
  const root = mapping(json, 'the input manifest')
  onlyKeys(root, ['$comment', 'version', 'records', 'inputs', 'skipped'], 'the input manifest')
  if (root.version !== 1) throw new Error('the input manifest is not version 1')
  const records = parseRecords(root.records)
  const inputs = parseInputs(root.inputs, records)
  const skipped = parseSkipped(root.skipped, inputs)
  return {records, inputs, skipped}
}

/** The inputs a record holds, by name. */
export function inputsInRecord(manifest: InputManifest, record: string): ManifestInput[] {
  return Object.values(manifest.inputs)
    .filter(input => input.record === record)
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

/** The inputs one command resolves, by name: the declared set a command opens a session for. */
export function inputsForCommand(manifest: InputManifest, command: string): ManifestInput[] {
  return Object.values(manifest.inputs)
    .filter(input => input.uses.includes(command))
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

// ─── Policies ─────────────────────────────────────────────────────────────────

export interface PolicyPath {
  path: string
  capabilities: string[]
}

/** Reads the `path "..." { capabilities = [...] }` blocks of an ACL policy: enough HCL for `apps/vault/config/policies`. */
export function policyPaths(hcl: string): PolicyPath[] {
  const text = hcl
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')
  const paths: PolicyPath[] = []
  const header = /path\s+"([^"]+)"\s*\{/g
  for (let match = header.exec(text); match !== null; match = header.exec(text)) {
    let depth = 1
    let index = header.lastIndex
    while (depth > 0 && index < text.length) {
      if (text[index] === '{') depth += 1
      if (text[index] === '}') depth -= 1
      index += 1
    }
    const body = text.slice(header.lastIndex, index - 1)
    const capabilities = /capabilities\s*=\s*\[([^\]]*)\]/.exec(body)?.[1] ?? ''
    paths.push({
      path: match[1] ?? '',
      capabilities: [...capabilities.matchAll(/"([^"]+)"/g)].map(entry => entry[1] ?? ''),
    })
    header.lastIndex = index
  }
  return paths
}

const KV_DATA = 'kv/data/'
const OPERATOR_RECORD_CAPABILITIES = ['create', 'read', 'update'] as const
/** On a record, the operator may create, read and update. Delete would destroy a secret; deny and sudo are not for data. */
const FORBIDDEN_RECORD_CAPABILITIES = ['delete', 'deny', 'sudo']

/** The union of capabilities every block for an exact path grants, or `undefined` when the policy has no such block. */
function grantsFor(paths: readonly PolicyPath[], path: string): string[] | undefined {
  const blocks = paths.filter(entry => entry.path === path)
  return blocks.length === 0 ? undefined : [...new Set(blocks.flatMap(entry => entry.capabilities))]
}

/**
 * Where the manifest and the policies disagree, as sentences for the operator. Empty when they agree.
 *
 * A record is covered by an EXACT path block, never by the per-app glob alone: an exact block takes precedence over a
 * glob and does not add to it, so an exact `create`/`update` block without `read` would take the read away.
 */
export function checkManifestAgainstPolicies(
  manifest: InputManifest,
  policies: {
    operator: string
    status: string
    /**
     * The policy of each service token role, by the name in a `service:<name>` reader. A service reads exactly the
     * records that name it, with `read` and nothing more, and no other path at all: it is one token for one job.
     */
    services?: Readonly<Record<string, string>>
  },
): string[] {
  const problems: string[] = []
  const operator = policyPaths(policies.operator)
  const status = policyPaths(policies.status)
  const services = policies.services ?? {}

  for (const [record, {readers}] of Object.entries(manifest.records)) {
    const path = `${KV_DATA}${record}`
    const granted = grantsFor(operator, path)
    if (granted === undefined) {
      problems.push(
        `record ${record}: the operator policy has no block for ${path} (it needs ${OPERATOR_RECORD_CAPABILITIES.join(', ')})`,
      )
    } else {
      const missing = OPERATOR_RECORD_CAPABILITIES.filter(capability => !granted.includes(capability))
      if (missing.length > 0) {
        problems.push(`record ${record}: the operator policy lacks ${missing.join(', ')} on ${path}`)
      }
      const forbidden = FORBIDDEN_RECORD_CAPABILITIES.filter(capability => granted.includes(capability))
      if (forbidden.length > 0) {
        problems.push(
          `record ${record}: the operator policy grants ${forbidden.join(', ')} on ${path}, which a record never gets`,
        )
      }
    }
    if (readers.includes('status')) {
      const read = grantsFor(status, path)
      if (read === undefined) problems.push(`record ${record}: the status policy has no read grant on ${path}`)
      else if (read.length !== 1 || read[0] !== 'read') {
        problems.push(
          `record ${record}: the status policy must grant read on ${path} and nothing more (found ${read.join(', ')})`,
        )
      }
    }
  }

  for (const entry of status) {
    if (!entry.path.startsWith(KV_DATA)) continue
    const record = entry.path.slice(KV_DATA.length)
    if (manifest.records[record]?.readers.includes('status') !== true) {
      problems.push(`the status policy reads ${entry.path}, which no manifest record offers the status tier`)
    }
  }
  for (const entry of operator) {
    if (!entry.path.startsWith(KV_DATA) || entry.path.includes('*')) continue
    if (!entry.capabilities.some(capability => capability === 'create' || capability === 'update')) continue
    if (!(entry.path.slice(KV_DATA.length) in manifest.records)) {
      problems.push(`the operator policy can write ${entry.path}, which no manifest record declares`)
    }
  }
  problems.push(...checkServicePolicies(manifest, services))
  return problems
}

/** The service names the manifest's records list as readers, with the records each one reads. */
function serviceReaders(manifest: InputManifest): Map<string, string[]> {
  const named = new Map<string, string[]>()
  for (const [record, {readers}] of Object.entries(manifest.records)) {
    for (const reader of readers) {
      if (!reader.startsWith('service:')) continue
      const name = reader.slice('service:'.length)
      named.set(name, [...(named.get(name) ?? []), record])
    }
  }
  return named
}

function checkServicePolicies(manifest: InputManifest, services: Readonly<Record<string, string>>): string[] {
  const problems: string[] = []
  const named = serviceReaders(manifest)
  for (const name of Object.keys(services)) {
    if (!named.has(name))
      problems.push(`there is a policy for service ${name}, which no manifest record names as a reader`)
  }
  for (const [name, records] of named) {
    const policy = services[name]
    if (policy === undefined) {
      problems.push(`service ${name} reads ${records.join(', ')} and has no policy`)
      continue
    }
    const paths = policyPaths(policy)
    const expected = records.map(record => `${KV_DATA}${record}`)
    for (const record of records) {
      const granted = grantsFor(paths, `${KV_DATA}${record}`)
      if (granted === undefined) problems.push(`service ${name}: the policy has no read grant on ${KV_DATA}${record}`)
      else if (granted.length !== 1 || granted[0] !== 'read') {
        problems.push(
          `service ${name}: the policy must grant read on ${KV_DATA}${record} and nothing more (found ${granted.join(', ')})`,
        )
      }
    }
    for (const entry of paths) {
      if (!expected.includes(entry.path)) {
        problems.push(`service ${name}: the policy grants ${entry.path}, which is not a record it reads`)
      }
    }
  }
  return problems
}
