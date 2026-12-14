/// <reference types="bun" />

import type {goke} from 'goke'

import {lstat, readFile, rm} from 'node:fs/promises'

import {log} from '@clack/prompts'
import {buildAgentStoragePolicy, storagePolicyMatches} from '@marcusrbrown/infra-shared/agent/storage-policy'
import {workflowNameProblem} from '@marcusrbrown/infra-shared/agent/workflow-name'
import {z} from 'zod'

import {loadInputManifest} from '../../lib/vault/input-manifest'
import {resolveOperatorInputs, type OperatorInputsDeps} from '../../lib/vault/operator-inputs'
import {isKnownKeyLayoutVersion, KEY_LAYOUT_VERSION} from './key-layout'
import {applyGhValue, runCommand, runGh, type CommandResult} from './setup-core/gh'
import {createFileFetcher, type FileFetcher} from './setup-core/workflow-analyzer'
import {
  createAgentReleaseResolver,
  formatUnifiedDiff,
  localDirFetcher,
  overlayFetcher,
  planSingleWorkflowEdits,
  SingleWorkflowEditRefusal,
  verifySingleWorkflowFiles,
  writeWorkflowEdits,
} from './single-workflow'
import {verifyWorkflow} from './workflow-verify'

// These names intentionally mirror the fro-bot/agent action inputs. They are
// repository VARIABLES, never secrets, and are the only GitHub values this
// module writes.
export const STORAGE_VARIABLE_NAMES = {
  roleToAssume: 'FRO_BOT_S3_ROLE_TO_ASSUME',
  bucket: 'FRO_BOT_S3_BUCKET',
  region: 'FRO_BOT_S3_REGION',
  prefix: 'FRO_BOT_S3_PREFIX',
  expectedBucketOwner: 'FRO_BOT_S3_EXPECTED_BUCKET_OWNER',
} as const

/** Repository secrets written by the single-workflow profile from the provisioner's key file. */
export const STORAGE_SECRET_NAMES = {
  accessKeyId: 'FRO_BOT_S3_ACCESS_KEY_ID',
  secretAccessKey: 'FRO_BOT_S3_SECRET_ACCESS_KEY',
} as const

export const STORAGE_PROFILES = ['single-workflow', 'fro-bot-storage'] as const
export type StorageProfile = (typeof STORAGE_PROFILES)[number]
const STORAGE_PROFILE_SET: ReadonlySet<string> = new Set(STORAGE_PROFILES)
export const DEFAULT_STORAGE_PROFILE: StorageProfile = 'single-workflow'
const DEFAULT_WORKFLOW_PATH = '.github/workflows/fro-bot.yaml'

/** The four variables the single-workflow profile owns; the role variable belongs to the OIDC profile. */
const SINGLE_WORKFLOW_VARIABLE_NAMES = [
  STORAGE_VARIABLE_NAMES.bucket,
  STORAGE_VARIABLE_NAMES.region,
  STORAGE_VARIABLE_NAMES.prefix,
  STORAGE_VARIABLE_NAMES.expectedBucketOwner,
] as const

/** OIDC profile manifest (`profile` absent or `fro-bot-storage`). */
export interface StorageManifest {
  profile?: 'fro-bot-storage'
  owner: string
  repo: string
  repository_id: string
  repository_owner_id: string
  bucket: string
  bucket_region: string
  expected_bucket_owner: string
  s3_prefix: string
  session_prefix: string
  lock_key: string
  role_name: string
  role_arn: string
  policy_name: string
  action_ref_verified: true
  key_layout_version: string
  /** The workflow's display name, when a handoff records one. The provisioner's current handoff does not. */
  workflow_name?: string
}

/** Single-workflow profile manifest: a per-repo IAM user instead of a role. Never carries key material. */
export interface SingleWorkflowStorageManifest {
  profile: 'single-workflow'
  owner: string
  repo: string
  repository_id: string
  repository_owner_id: string
  bucket: string
  bucket_region: string
  expected_bucket_owner: string
  s3_prefix: string
  session_prefix: string
  lock_key: string
  user_name: string
  user_arn: string
  policy_name: string
  access_key_fingerprint?: string
  action_ref_verified: true
  key_layout_version: string
}

export type AnyStorageManifest = StorageManifest | SingleWorkflowStorageManifest

export interface StorageOptions {
  /** Handoff manifest path, or '-' to read JSON from stdin. */
  manifest?: string
  /**
   * Profile the caller expects. When set, a manifest for the other profile is refused. The CLI
   * defaults it to single-workflow; programmatic callers that omit it follow the manifest.
   */
  profile?: StorageProfile
  /** single-workflow: the 0600 key file the provisioner wrote. Deleted once both secrets are set. */
  keyFile?: string
  /** single-workflow: workflow path in the repository; defaults to .github/workflows/fro-bot.yaml. */
  workflow?: string
  /**
   * single-workflow: a local checkout of the consumer repository. Switches the run to a local-only step:
   * the workflow files are edited and re-verified in place, and nothing is written to GitHub or AWS.
   * Commit and push the edits, then run again without it to wire the repository.
   */
  writeWorkflow?: string
  /** Verify all preconditions and report writes without mutating GitHub. */
  plan?: boolean
  /** Rejected deliberately; credentials are never accepted as options (argv leaks). Use the key file. */
  staticAwsAccessKeyId?: string
  /** Rejected deliberately; credentials are never accepted as options (argv leaks). Use the key file. */
  staticAwsSecretAccessKey?: string
  /** Compatibility spelling for callers attempting to pass static credentials. */
  awsAccessKeyId?: string
  /** Compatibility spelling for callers attempting to pass static credentials. */
  awsSecretAccessKey?: string
  /** Environment-style spelling is accepted only so it can be refused explicitly. */
  AWS_ACCESS_KEY_ID?: string
  /** Environment-style spelling is accepted only so it can be refused explicitly. */
  AWS_SECRET_ACCESS_KEY?: string
}

export interface StorageTeardownOptions extends StorageOptions {
  purgeState?: boolean
  /**
   * Remove only the manifest profile's IAM identity and that profile's own GitHub values; leave the
   * shared variables, lock objects and session objects. The migration path between profiles.
   */
  identityOnly?: boolean
  plan?: boolean
  /**
   * The workflow's display name (its `name:`), which the `fro-bot-storage` provisioner needs: its OIDC trust policy matches
   * it. Wins over the manifest's `workflow_name` and the store's `AGENT_WORKFLOW_NAME`. Not used by `single-workflow`.
   */
  workflowName?: string
}

export interface StorageSetupDeps {
  runGh?: typeof runGh
  applyGhValue?: typeof applyGhValue
  readManifest?: (source: string) => Promise<string>
  verifyResources?: (manifest: StorageManifest) => Promise<void>
  /** single-workflow resource readback; returns the active access key ids (metadata only). */
  verifyUserResources?: (manifest: SingleWorkflowStorageManifest) => Promise<{activeAccessKeyIds: readonly string[]}>
  /** Removes the key file after both secrets are set; injectable so tests can fail it. */
  deleteKeyFile?: (path: string) => Promise<void>
  runAws?: (args: string[]) => Promise<CommandResult>
  runAwsCommand?: AwsCommandRunner
  /** Explicit test/operator override; production defaults to the effective-job-graph verifier. */
  verifyWorkflow?: (repo: string, manifest: StorageManifest) => Promise<void>
  /** Injected provisioner boundary used by teardown tests and operator wrappers. */
  runProvisioner?: (manifest: string, options: ProvisionerTeardownOptions) => Promise<void>
  /** The child spawner `runProvisionerCommand` uses when no `runProvisioner` is injected. */
  spawn?: typeof Bun.spawn
  /**
   * The environment the AWS readback and the provisioner child read their `AGENT_*` inputs from. Given, it is used as it
   * is. Otherwise a run that reaches the default AWS or provisioner path resolves it: from the store (one Touch ID) on a
   * workstation, from the injected environment under GitHub Actions. Never from the shell or a `.env` locally.
   */
  sourceEnv?: Record<string, string | undefined>
  /** How the store is reached for that resolution: the environment, fetch, session store and home (tests inject them). */
  inputs?: OperatorInputsDeps
  log?: (message: string) => void
}

const RUNTIME_BASICS = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LANGUAGE'])

/** The credentials the AWS readback reads: the only declared inputs `agent storage` (wiring) needs. */
const WIRING_INPUT_NAMES = [
  'AGENT_AWS_ACCESS_KEY_ID',
  'AGENT_AWS_SECRET_ACCESS_KEY',
  'AGENT_AWS_SESSION_TOKEN',
  'AGENT_AWS_REGION',
] as const

/**
 * The environment the default AWS or provisioner path reads its `AGENT_*` inputs from, resolved through the same store
 * resolver `infra run provision:agent` uses and the manifest's `provision:agent` declared set. It runs before the first
 * GitHub or AWS change, so a missing input, a sealed store or a refused session stops the command with nothing changed.
 *
 * - `wiring` reads the AWS credentials only. The readback needs nothing else.
 * - `teardown` reads the provisioner's declared set except the repository identity, which the verified manifest supplies.
 */
async function resolveStorageSourceEnv(
  purpose: 'wiring' | 'teardown',
  deps: StorageSetupDeps,
): Promise<Record<string, string | undefined>> {
  const inputsDeps = deps.inputs ?? {}
  const manifest = inputsDeps.manifest ?? loadInputManifest()
  const only =
    purpose === 'wiring'
      ? [...WIRING_INPUT_NAMES]
      : Object.values(manifest.inputs)
          .filter(input => input.uses.includes('provision:agent') && !input.name.startsWith('AGENT_REPOSITORY_'))
          .map(input => input.name)
  const resolved = await resolveOperatorInputs(
    {
      inputs: 'provision:agent',
      command: purpose === 'wiring' ? 'agent storage' : 'agent storage teardown',
      only,
    },
    {...inputsDeps, manifest},
  )
  if (!resolved.ok) throw new Error(resolved.message)
  if (resolved.source === 'actions') return resolved.env
  // The store holds the declared names only. The `aws` and provisioner children also need the process basics to run at
  // all (PATH, HOME, locale); those come from the shell, and no `AGENT_*` or `AWS_*` name does.
  const shell = inputsDeps.env ?? process.env
  const basics: Record<string, string> = {}
  for (const [name, value] of Object.entries(shell)) {
    if (value === undefined || value === '') continue
    if (RUNTIME_BASICS.has(name) || name.startsWith('LC_')) basics[name] = value
  }
  return {...basics, ...resolved.values}
}

export interface ProvisionerTeardownOptions {
  purgeState?: boolean
  identityOnly?: boolean
  plan?: boolean
  /** Verified manifest; lets the hermetic spawn derive the repository identity. */
  manifest?: AnyStorageManifest
  /** The `AGENT_*` inputs the child reads, resolved from the store before any change. Defaults to `process.env`. */
  sourceEnv?: Record<string, string | undefined>
  /** Forwarded to the child as `--workflow-name`; settled and validated before any change (`fro-bot-storage` only). */
  workflowName?: string
}

/**
 * The workflow name the `fro-bot-storage` provisioner is given, settled BEFORE any GitHub or AWS change: the flag, then the
 * handoff manifest's `workflow_name` if it records one, then the store's `AGENT_WORKFLOW_NAME`. The provisioner needs it
 * (the OIDC trust policy matches the display name) and fails without it, which on a teardown would be after the variables
 * were already unwired. The shared rule judges it, the same one the provisioner applies.
 */
function settleWorkflowName(
  flag: string | undefined,
  manifest: StorageManifest,
  sourceEnv: Record<string, string | undefined> | undefined,
): string {
  const fromManifest = manifest.workflow_name
  const candidates = [
    {where: '--workflow-name', value: flag},
    {where: "the handoff manifest's workflow_name", value: fromManifest},
    {where: "the store's AGENT_WORKFLOW_NAME", value: sourceEnv?.AGENT_WORKFLOW_NAME},
  ]
  // An empty value is a value that fails the rule, not an absent one: it is never skipped for a later source.
  const chosen = candidates.find(candidate => candidate.value !== undefined)
  if (chosen === undefined) {
    throw new Error(
      `The fro-bot-storage teardown needs the workflow's display name (its \`name:\`, e.g. "Fro Bot"): pass --workflow-name "NAME", or store it with \`infra vault inputs set AGENT_WORKFLOW_NAME\`. Nothing was changed.`,
    )
  }
  const value = chosen.value ?? ''
  const problem = workflowNameProblem(value)
  if (problem !== undefined) {
    throw new Error(
      `--workflow-name ${problem} (from ${chosen.where}); it is the workflow's display name (its \`name:\`). Nothing was changed.`,
    )
  }
  return value
}

interface PreparedBase {
  repo: string
  variables: readonly {name: string; value: string}[]
}

export interface PreparedOidcStorageSetup extends PreparedBase {
  profile: 'fro-bot-storage'
  manifest: StorageManifest
}

export interface PreparedSingleWorkflowStorageSetup extends PreparedBase {
  profile: 'single-workflow'
  manifest: SingleWorkflowStorageManifest
  /**
   * Path of the key file, kept to delete it and to name it in messages. The proven key pair is held
   * out of band (see `provenKeys`), not on this object, so it cannot be serialized or logged.
   */
  keyFile: string
  /** The `agent storage` invocation that retries this wiring (the key file is kept on failure). */
  retryCommand: string
}

export type PreparedStorageSetup = PreparedOidcStorageSetup | PreparedSingleWorkflowStorageSetup

const idSchema = z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String)

const baseManifestShape = {
  owner: z.string().min(1),
  repo: z.string().min(1),
  repository_id: idSchema,
  repository_owner_id: idSchema,
  bucket: z.string().min(1),
  bucket_region: z.string().min(1),
  expected_bucket_owner: idSchema,
  s3_prefix: z.string().min(1),
  session_prefix: z.string().min(1),
  lock_key: z.string().min(1),
  policy_name: z.string().min(1),
  action_ref_verified: z.literal(true),
  key_layout_version: z.string().min(1),
}

const oidcManifestSchema = z.object({
  ...baseManifestShape,
  profile: z.literal('fro-bot-storage').optional(),
  role_name: z.string().min(1),
  role_arn: z.string().min(1),
  /** The workflow's display name, when a handoff records one. The provisioner's current handoff does not. */
  workflow_name: z.string().optional(),
})

const singleWorkflowManifestSchema = z.object({
  ...baseManifestShape,
  profile: z.literal('single-workflow'),
  user_name: z.string().min(1),
  user_arn: z.string().min(1),
  access_key_fingerprint: z
    .string()
    .regex(/^[\da-f]{16}$/)
    .optional(),
})

const liveRepoSchema = z.object({
  id: z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String),
  name: z.string().min(1),
  owner: z.object({
    login: z.string().min(1),
    id: z.union([z.string().min(1), z.number().int().nonnegative()]).transform(String),
  }),
})

const oidcSubjectSchema = z
  .object({
    use_default: z.boolean(),
    use_immutable_subject: z.boolean(),
  })
  .passthrough()

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function assertRepoFormat(repo: string): {owner: string; name: string} {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(repo)
  if (!match || !match[1] || !match[2]) {
    throw new Error(`Repository must be in owner/repo format: ${repo}`)
  }
  return {owner: match[1], name: match[2]}
}

function assertCanonicalPath(field: string, value: string, mustEndWithSlash: boolean): void {
  if (value.startsWith('/') || value.includes('*') || value.includes('?') || value.includes('//')) {
    throw new Error(`Handoff manifest ${field} is not canonical; refusing to wire storage.`)
  }

  if (mustEndWithSlash && !value.endsWith('/')) {
    throw new Error(`Handoff manifest ${field} must have one normalized trailing slash; refusing to wire storage.`)
  }

  if (!mustEndWithSlash && value.endsWith('/')) {
    throw new Error(`Handoff manifest ${field} must not have a trailing slash; refusing to wire storage.`)
  }
}

function validateCommonManifest(manifest: AnyStorageManifest): void {
  if (!isKnownKeyLayoutVersion(manifest.key_layout_version)) {
    throw new Error(
      `Unknown handoff manifest key_layout_version '${manifest.key_layout_version}'; expected ${KEY_LAYOUT_VERSION}.`,
    )
  }
  assertRepoFormat(`${manifest.owner}/${manifest.repo}`)
  assertCanonicalPath('s3_prefix', manifest.s3_prefix, false)
  assertCanonicalPath('session_prefix', manifest.session_prefix, true)
  assertCanonicalPath('lock_key', manifest.lock_key, false)
}

function validateManifest(manifest: AnyStorageManifest): void {
  validateCommonManifest(manifest)

  if (manifest.profile === 'single-workflow') {
    if (!/^arn:aws:iam::\d{12}:user\//.test(manifest.user_arn)) {
      throw new Error('Handoff manifest user_arn is not a canonical IAM user ARN; refusing to wire storage.')
    }
    return
  }
  if (!/^arn:aws:iam::\d{12}:role\//.test(manifest.role_arn)) {
    throw new Error('Handoff manifest role_arn is not a canonical IAM role ARN; refusing to wire storage.')
  }
}

async function readManifest(source: string): Promise<string> {
  const trimmed = source.trim()
  if (trimmed.startsWith('{')) {
    return source
  }

  if (source === '-') {
    return new Response(Bun.stdin).text()
  }

  const file = Bun.file(source)
  if (!(await file.exists())) {
    throw new Error(`Handoff manifest not found at ${source}. Run the provisioner first.`)
  }
  return file.text()
}

function manifestProfile(manifest: AnyStorageManifest): StorageProfile {
  return manifest.profile === 'single-workflow' ? 'single-workflow' : 'fro-bot-storage'
}

function parseManifest(raw: string): AnyStorageManifest {
  try {
    const json: unknown = JSON.parse(raw)
    const profile =
      typeof json === 'object' && json !== null && 'profile' in json && json.profile !== undefined
        ? json.profile
        : 'fro-bot-storage'
    if (typeof profile !== 'string' || !STORAGE_PROFILE_SET.has(profile)) {
      throw new Error(
        `Handoff manifest profile '${String(profile)}' is unknown; expected ${STORAGE_PROFILES.join(' or ')}.`,
      )
    }
    const parsed: AnyStorageManifest =
      profile === 'single-workflow' ? singleWorkflowManifestSchema.parse(json) : oidcManifestSchema.parse(json)
    validateManifest(parsed)
    return parsed
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new Error(
        `Invalid handoff manifest: ${error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('; ')}`,
      )
    }
    throw error
  }
}

/** Refuses a manifest for the other profile; the CLI passes an explicit expectation. */
function assertProfile(expected: StorageProfile | undefined, manifest: AnyStorageManifest): void {
  const actual = manifestProfile(manifest)
  if (expected === undefined || expected === actual) return
  const hint =
    actual === 'fro-bot-storage'
      ? ' Pass --profile fro-bot-storage to wire it, or re-provision with the default single-workflow profile.'
      : ' Pass --profile single-workflow, or re-provision the OIDC profile.'
  throw new Error(`Handoff manifest is for the '${actual}' profile but '${expected}' was requested.${hint}`)
}

async function runAwsCommand(
  args: string[],
  env: Record<string, string>,
  redactValues: readonly string[],
): Promise<CommandResult> {
  return runCommand('aws', args, undefined, undefined, env, redactValues)
}

type AwsCommandRunner = typeof runAwsCommand

const AWS_CHILD_LOCALE_KEYS = new Set(['LANG', 'LANGUAGE'])

/**
 * Build the least-privileged environment used by the local AWS readback.
 * Dedicated operator credentials are required; the parent process environment
 * is never passed through wholesale.
 *
 * @internal
 */
export function buildAwsChildEnv(
  manifest: Pick<AnyStorageManifest, 'bucket_region'>,
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const accessKeyId = sourceEnv.AGENT_AWS_ACCESS_KEY_ID?.trim()
  const secretAccessKey = sourceEnv.AGENT_AWS_SECRET_ACCESS_KEY?.trim()
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      'Dedicated AWS credentials are required for agent storage preflight. Set AGENT_AWS_ACCESS_KEY_ID and AGENT_AWS_SECRET_ACCESS_KEY in the operator-local environment.',
    )
  }

  const childEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (
      value !== undefined &&
      (key === 'PATH' || key === 'HOME' || key === 'TMPDIR' || AWS_CHILD_LOCALE_KEYS.has(key) || key.startsWith('LC_'))
    ) {
      childEnv[key] = value
    }
  }

  childEnv.AWS_CONFIG_FILE = '/dev/null'
  childEnv.AWS_SHARED_CREDENTIALS_FILE = '/dev/null'
  childEnv.AWS_ACCESS_KEY_ID = accessKeyId
  childEnv.AWS_SECRET_ACCESS_KEY = secretAccessKey
  childEnv.AWS_REGION = sourceEnv.AGENT_AWS_REGION?.trim() || manifest.bucket_region
  childEnv.AWS_DEFAULT_REGION = childEnv.AWS_REGION

  const sessionToken = sourceEnv.AGENT_AWS_SESSION_TOKEN?.trim()
  if (sessionToken) childEnv.AWS_SESSION_TOKEN = sessionToken

  return childEnv
}

/**
 * Environment for proving a consumer key pair: the same allowlist as the readback, but carrying the
 * consumer key itself (never the operator's AGENT_AWS_* credentials or any ambient AWS_* value). The
 * key travels in the child env only, never in argv.
 *
 * @internal
 */
export function buildKeyProofEnv(
  manifest: Pick<SingleWorkflowStorageManifest, 'bucket_region'>,
  key: {accessKeyId: string; secretAccessKey: string},
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const childEnv: Record<string, string> = {}
  for (const [name, value] of Object.entries(sourceEnv)) {
    if (
      value !== undefined &&
      (name === 'PATH' ||
        name === 'HOME' ||
        name === 'TMPDIR' ||
        AWS_CHILD_LOCALE_KEYS.has(name) ||
        name.startsWith('LC_'))
    ) {
      childEnv[name] = value
    }
  }
  childEnv.AWS_CONFIG_FILE = '/dev/null'
  childEnv.AWS_SHARED_CREDENTIALS_FILE = '/dev/null'
  childEnv.AWS_ACCESS_KEY_ID = key.accessKeyId
  childEnv.AWS_SECRET_ACCESS_KEY = key.secretAccessKey
  childEnv.AWS_REGION = manifest.bucket_region
  childEnv.AWS_DEFAULT_REGION = manifest.bucket_region
  return childEnv
}

function scrubKey(text: string, key: KeyMaterial): string {
  return text.replaceAll(key.secretAccessKey, '[redacted]').replaceAll(key.accessKeyId, '[redacted]')
}

/**
 * Proves the key file authenticates as the manifest's IAM user before any GitHub write, so a wrong,
 * stale or foreign key never becomes a repository secret. Errors never carry key material.
 */
async function proveKeyPair(
  manifest: SingleWorkflowStorageManifest,
  key: KeyMaterial,
  awsCommand: AwsCommandRunner,
): Promise<void> {
  const refusal = (reason: string): Error =>
    new Error(
      `The key pair in the key file failed the aws sts get-caller-identity check for IAM user ${manifest.user_name}: ${scrubKey(reason, key)} Nothing was written.`,
    )
  const result = await awsCommand(['sts', 'get-caller-identity', '--output', 'json'], buildKeyProofEnv(manifest, key), [
    key.secretAccessKey,
    key.accessKeyId,
  ])
  if (result.exitCode !== 0) {
    throw refusal(`aws exited with code ${result.exitCode}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}.`)
  }
  let arn: unknown
  try {
    arn = (JSON.parse(result.stdout) as {Arn?: unknown}).Arn
  } catch {
    throw refusal('the response was not valid JSON.')
  }
  if (typeof arn !== 'string' || arn.length === 0) throw refusal('the response carried no Arn.')
  if (arn !== manifest.user_arn) {
    throw refusal(`the key authenticates as ${arn}, expected ${manifest.user_arn}.`)
  }
}

const PROVISIONER_ENTRY = 'apps/agent/server/provision.ts'
const PROVISIONER_PASSTHROUGH_KEYS = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LANGUAGE'])

/**
 * Hermetic environment for the provisioner child: the same allowlist idea as the AWS readback.
 * Ambient AWS_*, GitHub and webhook variables never reach it; only the provisioner's own AGENT_*
 * inputs do. The repository identity comes from the verified manifest when one is given.
 *
 * @internal
 */
export function buildProvisionerChildEnv(
  sourceEnv: Record<string, string | undefined> = process.env,
  manifest?: AnyStorageManifest,
): Record<string, string> {
  const childEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (
      PROVISIONER_PASSTHROUGH_KEYS.has(key) ||
      key.startsWith('LC_') ||
      key.startsWith('AGENT_AWS_') ||
      key.startsWith('AGENT_S3_') ||
      key.startsWith('AGENT_REPOSITORY_') ||
      key === 'AGENT_WORKFLOW_NAME'
    ) {
      childEnv[key] = value
    }
  }
  if (manifest) {
    childEnv.AGENT_REPOSITORY_OWNER = manifest.owner
    childEnv.AGENT_REPOSITORY_NAME = manifest.repo
    childEnv.AGENT_REPOSITORY_ID = manifest.repository_id
    childEnv.AGENT_REPOSITORY_OWNER_ID = manifest.repository_owner_id
  }
  return childEnv
}

/**
 * Runs the provisioner entry directly with `.env` loading disabled, so the child sees exactly
 * the environment built above.
 *
 * @internal
 */
export function buildProvisionerSpawnArgs(options: {
  purgeState?: boolean
  identityOnly?: boolean
  plan?: boolean
  workflowName?: string
}): string[] {
  const args = ['bun', '--env-file=/dev/null', 'run', PROVISIONER_ENTRY, '--teardown', '--manifest', '-']
  if (options.workflowName !== undefined) args.push('--workflow-name', options.workflowName)
  if (options.purgeState) args.push('--purge-state')
  if (options.identityOnly) args.push('--identity-only')
  if (options.plan) args.push('--plan')
  return args
}

/** Runs the provisioner teardown child; a nonzero exit (including an incomplete purge) is an error. */
export async function runProvisionerCommand(
  manifest: string,
  options: ProvisionerTeardownOptions,
  spawn: typeof Bun.spawn = Bun.spawn,
): Promise<void> {
  const child = spawn(buildProvisionerSpawnArgs(options), {
    stdin: new Blob([manifest]).stream(),
    stdout: 'pipe',
    stderr: 'pipe',
    env: buildProvisionerChildEnv(options.sourceEnv ?? process.env, options.manifest),
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(
      `Agent storage provisioner teardown failed or is incomplete (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`.trim(),
    )
  }
}

function parseAwsJson(result: CommandResult, operation: string): Record<string, unknown> {
  if (result.exitCode !== 0) {
    throw new Error(
      `AWS ${operation} preflight failed: ${result.stderr.trim() || `aws exited with code ${result.exitCode}`}`,
    )
  }

  try {
    const parsed: unknown = JSON.parse(result.stdout)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('response was not an object')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new Error(`AWS ${operation} preflight returned malformed JSON: ${extractErrorMessage(error)}`)
  }
}

function canonicalBucketRegion(location: unknown): string {
  if (location === null || location === undefined || location === '') return 'us-east-1'
  if (location === 'EU') return 'eu-west-1'
  return String(location)
}

type AwsExecutor = (args: string[]) => Promise<CommandResult>

function createAwsExecutor(
  manifest: Pick<AnyStorageManifest, 'bucket_region'>,
  runAws: AwsExecutor | undefined,
  awsCommand: AwsCommandRunner,
  sourceEnv?: Record<string, string | undefined>,
): AwsExecutor {
  if (runAws) return runAws
  const awsEnv = buildAwsChildEnv(manifest, sourceEnv)
  const redactValues = [awsEnv.AWS_ACCESS_KEY_ID, awsEnv.AWS_SECRET_ACCESS_KEY, awsEnv.AWS_SESSION_TOKEN].filter(
    (value): value is string => value !== undefined && value.length > 0,
  )
  return (args: string[]) => awsCommand(args, awsEnv, redactValues)
}

/** Shared bucket readback for both profiles: reachable, owned by the expected account, right region. */
async function verifyBucketReadback(manifest: AnyStorageManifest, executeAws: AwsExecutor): Promise<void> {
  const bucketResult = await executeAws([
    's3api',
    'head-bucket',
    '--bucket',
    manifest.bucket,
    '--expected-bucket-owner',
    manifest.expected_bucket_owner,
    '--no-cli-pager',
  ])
  if (bucketResult.exitCode !== 0) {
    throw new Error(
      `AWS S3 bucket ${manifest.bucket} is absent, inaccessible, or owned by another account; run the provisioner first. ${bucketResult.stderr.trim()}`.trim(),
    )
  }

  const locationResult = await executeAws([
    's3api',
    'get-bucket-location',
    '--bucket',
    manifest.bucket,
    '--expected-bucket-owner',
    manifest.expected_bucket_owner,
    '--output',
    'json',
    '--no-cli-pager',
  ])
  let locationPayload: Record<string, unknown>
  try {
    locationPayload = parseAwsJson(locationResult, 'S3 bucket location')
  } catch (error) {
    throw new Error(
      `AWS resources are not provisioned for ${manifest.owner}/${manifest.repo}; run the provisioner first. ${extractErrorMessage(error)}`,
    )
  }

  const region = canonicalBucketRegion(locationPayload.LocationConstraint)
  if (region !== manifest.bucket_region) {
    throw new Error(
      `AWS S3 bucket region ${region} does not match the handoff manifest region ${manifest.bucket_region}; run the provisioner first.`,
    )
  }
}

/**
 * Readback-based provision-first check. The command never creates or mutates
 * AWS resources and never passes credential material on the aws argv.
 */
export async function verifyProvisionedResources(
  manifest: StorageManifest,
  runAws?: (args: string[]) => Promise<CommandResult>,
  awsCommand: AwsCommandRunner = runAwsCommand,
  sourceEnv?: Record<string, string | undefined>,
): Promise<void> {
  const executeAws = createAwsExecutor(manifest, runAws, awsCommand, sourceEnv)
  const roleResult = await executeAws([
    'iam',
    'get-role',
    '--role-name',
    manifest.role_name,
    '--output',
    'json',
    '--no-cli-pager',
  ])

  let rolePayload: Record<string, unknown>
  try {
    rolePayload = parseAwsJson(roleResult, 'IAM role')
  } catch (error) {
    throw new Error(
      `AWS resources are not provisioned for ${manifest.owner}/${manifest.repo}; run the provisioner first. ${extractErrorMessage(error)}`,
    )
  }

  const role = rolePayload.Role
  const roleArn =
    typeof role === 'object' && role !== null && !Array.isArray(role) && 'Arn' in role && typeof role.Arn === 'string'
      ? role.Arn
      : undefined
  if (roleArn !== manifest.role_arn) {
    throw new Error(
      `AWS IAM role readback does not match the handoff manifest for ${manifest.owner}/${manifest.repo}; run the provisioner first.`,
    )
  }

  await verifyBucketReadback(manifest, executeAws)
}

const MANAGED_BY_TAG_VALUE = 'fro-bot-agent-storage'

function asArray(value: unknown): unknown[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The read-back inline policy must equal the canonical storage policy the provisioner builds from
 * the manifest (same builder, shared module), Deny statements and conditions included. Equality, not
 * a ceiling: a policy that drops the session-delete deny or the ListBucket prefix condition differs.
 */
function assertPolicyCanonical(document: unknown, manifest: SingleWorkflowStorageManifest): void {
  const expected = buildAgentStoragePolicy({
    roleName: manifest.policy_name,
    bucket: manifest.bucket,
    owner: manifest.owner,
    repo: manifest.repo,
    s3Prefix: manifest.s3_prefix,
  })
  if (expected.layout.sessionPrefix !== manifest.session_prefix || expected.layout.lockKey !== manifest.lock_key) {
    throw new Error('Handoff manifest key layout does not match the repository; refusing to wire storage.')
  }
  if (!storagePolicyMatches(document, expected.document)) {
    throw new Error(
      `AWS IAM user ${manifest.user_name} inline policy is not the canonical storage policy for ${manifest.owner}/${manifest.repo} (Deny statements and conditions included); re-run the provisioner with --force after reviewing the drift.`,
    )
  }
}

/**
 * single-workflow readback: the IAM user, its single inline policy (checked against the ceiling),
 * no other grants, at least one active access key (metadata only), and the shared bucket.
 */
export async function verifySingleWorkflowResources(
  manifest: SingleWorkflowStorageManifest,
  runAws?: (args: string[]) => Promise<CommandResult>,
  awsCommand: AwsCommandRunner = runAwsCommand,
  sourceEnv?: Record<string, string | undefined>,
): Promise<{activeAccessKeyIds: readonly string[]}> {
  const executeAws = createAwsExecutor(manifest, runAws, awsCommand, sourceEnv)
  const notProvisioned = (error: unknown): Error =>
    new Error(
      `AWS resources are not provisioned for ${manifest.owner}/${manifest.repo}; run the provisioner first. ${extractErrorMessage(error)}`,
    )
  const read = async (operation: string, args: string[]): Promise<Record<string, unknown>> => {
    try {
      return parseAwsJson(await executeAws([...args, '--output', 'json', '--no-cli-pager']), operation)
    } catch (error) {
      throw notProvisioned(error)
    }
  }

  const userArgs = ['--user-name', manifest.user_name]
  const userPayload = await read('IAM user', ['iam', 'get-user', ...userArgs])
  const user = userPayload.User
  if (!isRecord(user) || user.Arn !== manifest.user_arn) {
    throw new Error(
      `AWS IAM user readback does not match the handoff manifest for ${manifest.owner}/${manifest.repo}; run the provisioner first.`,
    )
  }
  const tags = new Map(
    asArray(user.Tags).flatMap(tag =>
      isRecord(tag) && typeof tag.Key === 'string' && typeof tag.Value === 'string'
        ? [[tag.Key, tag.Value] as const]
        : [],
    ),
  )
  if (tags.get('managed-by') !== MANAGED_BY_TAG_VALUE || tags.get('repository_id') !== manifest.repository_id) {
    throw new Error(
      `AWS IAM user ${manifest.user_name} is not tagged as managed by this provisioner for repository ${manifest.repository_id} (managed-by / repository_id tags); refusing to wire storage.`,
    )
  }

  const inline = asArray((await read('IAM user policies', ['iam', 'list-user-policies', ...userArgs])).PolicyNames)
  if (inline.length !== 1 || inline[0] !== manifest.policy_name) {
    throw new Error(
      `AWS IAM user ${manifest.user_name} must have exactly the inline policy ${manifest.policy_name}; found extra or missing inline policies.`,
    )
  }
  const policyPayload = await read('IAM user policy', [
    'iam',
    'get-user-policy',
    ...userArgs,
    '--policy-name',
    manifest.policy_name,
  ])
  assertPolicyCanonical(policyPayload.PolicyDocument, manifest)

  const attached = asArray(
    (await read('IAM attached policies', ['iam', 'list-attached-user-policies', ...userArgs])).AttachedPolicies,
  )
  if (attached.length > 0) {
    throw new Error(`AWS IAM user ${manifest.user_name} has attached managed policies; refusing to wire storage.`)
  }
  const groups = asArray((await read('IAM groups', ['iam', 'list-groups-for-user', ...userArgs])).Groups)
  if (groups.length > 0) {
    throw new Error(`AWS IAM user ${manifest.user_name} belongs to IAM groups; refusing to wire storage.`)
  }

  const keys = asArray((await read('IAM access keys', ['iam', 'list-access-keys', ...userArgs])).AccessKeyMetadata)
  const activeAccessKeyIds = keys.flatMap(key =>
    isRecord(key) && key.Status === 'Active' && typeof key.AccessKeyId === 'string' ? [key.AccessKeyId] : [],
  )
  if (activeAccessKeyIds.length === 0) {
    throw new Error(
      `AWS IAM user ${manifest.user_name} has no active access key; re-run the provisioner (with --rotate-key if a key was lost).`,
    )
  }

  await verifyBucketReadback(manifest, executeAws)
  return {activeAccessKeyIds}
}

const COMMIT_SHA = /^[0-9a-f]{40}$/i

/**
 * Resolves the default branch head once, so the workflow and every composite in its chain are read
 * at the same revision rather than at whatever each request finds.
 */
async function resolveDefaultBranchHead(repo: string, gh: typeof runGh): Promise<{branch: string; sha: string}> {
  const refusal = (reason: string): Error =>
    new Error(`Could not resolve the default branch head of ${repo}: ${reason} Nothing was written.`)
  const repoResult = await gh(['api', `/repos/${repo}`])
  if (repoResult.exitCode !== 0)
    throw refusal(repoResult.stderr.trim() || `gh exited with code ${repoResult.exitCode}.`)
  let branch: unknown
  try {
    branch = (JSON.parse(repoResult.stdout) as {default_branch?: unknown}).default_branch
  } catch {
    throw refusal('the repository response was not valid JSON.')
  }
  if (typeof branch !== 'string' || branch.length === 0) throw refusal('the repository has no default_branch.')

  const commit = await gh(['api', `/repos/${repo}/commits/${encodeURIComponent(branch)}`])
  if (commit.exitCode !== 0) throw refusal(commit.stderr.trim() || `gh exited with code ${commit.exitCode}.`)
  let sha: unknown
  try {
    sha = (JSON.parse(commit.stdout) as {sha?: unknown}).sha
  } catch {
    throw refusal('the commit response was not valid JSON.')
  }
  if (typeof sha !== 'string' || !COMMIT_SHA.test(sha))
    throw refusal(`the head of ${branch} did not return a commit SHA.`)
  return {branch, sha: sha.toLowerCase()}
}

async function verifyRepoIdentity(repo: string, manifest: AnyStorageManifest, gh: typeof runGh): Promise<void> {
  const result = await gh(['api', `/repos/${repo}`])
  if (result.exitCode !== 0) {
    throw new Error(`Unable to verify live GitHub repository identity for ${repo}: ${result.stderr.trim()}`.trim())
  }

  let live: z.infer<typeof liveRepoSchema>
  try {
    live = liveRepoSchema.parse(JSON.parse(result.stdout))
  } catch (error) {
    throw new Error(`Unable to verify live GitHub repository identity for ${repo}: ${extractErrorMessage(error)}`)
  }

  const expected = {
    owner: live.owner.login,
    repo: live.name,
    repository_id: live.id,
    repository_owner_id: live.owner.id,
  }
  const mismatches = (Object.keys(expected) as (keyof typeof expected)[]).filter(key => manifest[key] !== expected[key])
  if (mismatches.length > 0) {
    throw new Error(
      `Handoff manifest identity mismatch for ${repo} (${mismatches.join(', ')}); refusing to wire storage.`,
    )
  }
}

async function verifyOidcSubject(repo: string, gh: typeof runGh): Promise<void> {
  const result = await gh(['api', `/repos/${repo}/actions/oidc/customization/sub`])
  if (result.exitCode !== 0) {
    throw new Error(
      `Unable to verify GitHub OIDC subject configuration for ${repo}; explicit OIDC re-verification is required before storage can be enabled. ${result.stderr.trim()}`.trim(),
    )
  }

  let subject: z.infer<typeof oidcSubjectSchema>
  try {
    subject = oidcSubjectSchema.parse(JSON.parse(result.stdout))
  } catch (error) {
    throw new Error(
      `GitHub OIDC subject configuration for ${repo} could not be verified; explicit OIDC re-verification is required before storage can be enabled. ${extractErrorMessage(error)}`,
    )
  }

  const includeClaimKeys = subject.include_claim_keys
  const customTemplate = !subject.use_default || (Array.isArray(includeClaimKeys) && includeClaimKeys.length > 0)
  if (customTemplate || subject.use_immutable_subject) {
    const reason = subject.use_immutable_subject ? 'immutable-subject mode' : 'a custom subject template'
    throw new Error(
      `GitHub OIDC ${reason} is active for ${repo}; explicit OIDC re-verification is required before storage can be enabled.`,
    )
  }
}

function assertNoStaticCredentials(options: StorageOptions): void {
  if (
    options.staticAwsAccessKeyId !== undefined ||
    options.staticAwsSecretAccessKey !== undefined ||
    options.awsAccessKeyId !== undefined ||
    options.awsSecretAccessKey !== undefined ||
    options.AWS_ACCESS_KEY_ID !== undefined ||
    options.AWS_SECRET_ACCESS_KEY !== undefined
  ) {
    throw new Error(
      "Static AWS credentials are not supported as options (they would land in argv and shell history). The single-workflow profile reads the key from the provisioner's 0600 file via --key-file; the fro-bot-storage profile uses GitHub OIDC.",
    )
  }
}

function buildVariables(manifest: AnyStorageManifest): readonly {name: string; value: string}[] {
  const shared = [
    {name: STORAGE_VARIABLE_NAMES.bucket, value: manifest.bucket},
    {name: STORAGE_VARIABLE_NAMES.region, value: manifest.bucket_region},
    {name: STORAGE_VARIABLE_NAMES.prefix, value: manifest.s3_prefix},
    {name: STORAGE_VARIABLE_NAMES.expectedBucketOwner, value: manifest.expected_bucket_owner},
  ]
  if (manifest.profile === 'single-workflow') return shared
  return [{name: STORAGE_VARIABLE_NAMES.roleToAssume, value: manifest.role_arn}, ...shared]
}

interface KeyMaterial {
  accessKeyId: string
  secretAccessKey: string
}

const keyFileSchema = z.object({
  user_name: z.string().min(1),
  access_key_id: z.string().regex(/^[\dA-Z]{16,128}$/),
  secret_access_key: z.string().regex(/^\S{20,128}$/),
})

function fingerprintOf(accessKeyId: string): string {
  return new Bun.CryptoHasher('sha256').update(accessKeyId).digest('hex').slice(0, 16)
}

/**
 * Reads and validates the provisioner's key file. Errors name the path and the problem, never a
 * value. The file must be a regular file (not a symlink) that only its owner can access.
 */
async function readKeyFile(path: string, manifest: SingleWorkflowStorageManifest): Promise<KeyMaterial> {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    throw new Error(`Key file ${path} could not be read: ${extractErrorMessage(error)}`)
  }
  if (!info.isFile()) throw new Error(`Key file ${path} must be a regular file, not a symlink or directory.`)
  if ((info.mode & 0o077) !== 0) {
    throw new Error(
      `Key file ${path} must not be accessible by group or others (expected mode 0600). Run chmod 600 on it.`,
    )
  }

  let json: unknown
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    throw new Error(`Key file ${path} is not valid JSON.`)
  }
  const parsed = keyFileSchema.safeParse(json)
  if (!parsed.success) {
    throw new Error(
      `Key file ${path} is malformed (${[...new Set(parsed.error.issues.map(issue => issue.path.join('.')))].join(', ')}).`,
    )
  }
  if (parsed.data.user_name !== manifest.user_name) {
    throw new Error(`Key file ${path} belongs to another IAM user than the handoff manifest (${manifest.user_name}).`)
  }
  if (manifest.access_key_fingerprint && fingerprintOf(parsed.data.access_key_id) !== manifest.access_key_fingerprint) {
    throw new Error(
      `Key file ${path} does not match the handoff manifest access key fingerprint; use the key file from the same provisioner run.`,
    )
  }
  return {accessKeyId: parsed.data.access_key_id, secretAccessKey: parsed.data.secret_access_key}
}

async function formatWorkflowFailure(
  repo: string,
  workflowPath: string,
  violations: readonly string[],
  fetcher: FileFetcher,
  revision: string,
): Promise<string> {
  const report = [
    `Workflow single-workflow verification failed for ${repo} (${workflowPath}, as on the default branch at ${revision}).`,
    ...violations.map(violation => `- ${violation}`),
  ]
  try {
    const edits = await planSingleWorkflowEdits(fetcher, workflowPath)
    if (edits.length > 0) {
      report.push(
        'Suggested unified diff (the workflow was not modified; apply it with --write-workflow DIR on a checkout, commit and push it to the default branch, then run this command again):',
        formatUnifiedDiff(edits),
      )
    }
  } catch (error) {
    if (!(error instanceof SingleWorkflowEditRefusal)) throw error
    report.push(`No automatic edit is possible: ${error.message}`)
  }
  return report.join('\n')
}

function quoteArg(value: string): string {
  return /^[\w./:@=+~-]+$/.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`
}

function buildRetryCommand(repo: string, options: StorageOptions, keyFile: string): string {
  const source = options.manifest ?? '-'
  const manifest = source.trim().startsWith('{') ? '<manifest.json>' : source
  const parts = [
    'bunx @marcusrbrown/infra agent storage',
    `--repo ${quoteArg(repo)}`,
    `--manifest ${quoteArg(manifest)}`,
    `--key-file ${quoteArg(keyFile)}`,
  ]
  if (options.workflow) parts.push(`--workflow ${quoteArg(options.workflow)}`)
  return parts.join(' ')
}

/**
 * The key pair read and proven in preparation, keyed by the prepared setup. Apply writes exactly
 * these bytes; the file is never re-read, so a replacement after the proof cannot reach GitHub.
 */
const provenKeys = new WeakMap<object, KeyMaterial>()

async function prepareSingleWorkflowSetup(
  repo: string,
  manifest: SingleWorkflowStorageManifest,
  options: StorageOptions,
  deps: StorageSetupDeps,
  sourceEnv: Record<string, string | undefined> | undefined,
): Promise<PreparedSingleWorkflowStorageSetup> {
  if (!options.keyFile) {
    throw new Error(
      '--key-file PATH is required for the single-workflow profile: pass the 0600 file the provisioner wrote.',
    )
  }
  const verifyUser =
    deps.verifyUserResources ??
    ((value: SingleWorkflowStorageManifest) =>
      verifySingleWorkflowResources(value, deps.runAws, deps.runAwsCommand, sourceEnv))
  const {activeAccessKeyIds} = await verifyUser(manifest)

  const key = await readKeyFile(options.keyFile, manifest)
  if (!activeAccessKeyIds.includes(key.accessKeyId)) {
    throw new Error(
      `The key in ${options.keyFile} is not an active access key of IAM user ${manifest.user_name}; it was rotated or deleted. Re-run the provisioner with --rotate-key.`,
    )
  }

  await proveKeyPair(manifest, key, deps.runAwsCommand ?? runAwsCommand)

  // The workflow must already be in place on the default branch: the secrets are useless (and the
  // run unsafe) otherwise, so verify what GitHub holds, never a local checkout.
  const workflowPath = options.workflow ?? DEFAULT_WORKFLOW_PATH
  const gh = deps.runGh ?? runGh
  const head = await resolveDefaultBranchHead(repo, gh)
  const remote = createFileFetcher(repo, head.sha, gh)
  const revision = `${repo}@${head.sha} (${head.branch})`
  const violations = await verifySingleWorkflowFiles(remote, workflowPath, {
    resolveAgentRelease: createAgentReleaseResolver(gh),
    repo,
  })
  if (violations.length > 0) {
    throw new Error(await formatWorkflowFailure(repo, workflowPath, violations, remote, revision))
  }
  ;(deps.log ?? (message => log.info(message)))(`Verified ${workflowPath} and its composite actions at ${revision}.`)

  const prepared: PreparedSingleWorkflowStorageSetup = {
    profile: 'single-workflow',
    repo,
    manifest,
    variables: buildVariables(manifest),
    keyFile: options.keyFile,
    retryCommand: buildRetryCommand(repo, options, options.keyFile),
  }
  provenKeys.set(prepared, key)
  return prepared
}

/**
 * Performs every fail-closed check without writing a GitHub value. Agent setup
 * uses this phase before model-credential setup so a failed storage preflight
 * cannot leave a partially opted-in repository behind.
 */
export async function prepareStorageSetup(
  repo: string,
  options: StorageOptions,
  deps: StorageSetupDeps = {},
): Promise<PreparedStorageSetup> {
  assertRepoFormat(repo)
  assertNoStaticCredentials(options)
  if (options.writeWorkflow) {
    throw new Error(
      '--write-workflow is a separate local step (it edits files and writes nothing to GitHub or AWS); run it first, push the result, then wire without it.',
    )
  }

  const loadManifest = deps.readManifest ?? readManifest
  const rawManifest = await loadManifest(options.manifest ?? '-')
  const manifest = parseManifest(rawManifest)
  assertProfile(options.profile, manifest)

  // The AWS readback's credentials come from the store, resolved before any GitHub or AWS call. A run whose verifier is
  // injected (or whose `aws` runner is) never reads them, so it needs no store.
  const verifierInjected =
    deps.runAws !== undefined ||
    (manifest.profile === 'single-workflow' ? deps.verifyUserResources : deps.verifyResources) !== undefined
  const sourceEnv = deps.sourceEnv ?? (verifierInjected ? undefined : await resolveStorageSourceEnv('wiring', deps))
  await verifyRepoIdentity(repo, manifest, deps.runGh ?? runGh)

  if (manifest.profile === 'single-workflow')
    return prepareSingleWorkflowSetup(repo, manifest, options, deps, sourceEnv)

  const verifyResources =
    deps.verifyResources ??
    ((value: StorageManifest) => verifyProvisionedResources(value, deps.runAws, deps.runAwsCommand, sourceEnv))
  await verifyResources(manifest)
  await verifyOidcSubject(repo, deps.runGh ?? runGh)
  const verifyWorkflowSetup =
    deps.verifyWorkflow ??
    ((value: string, handoff: StorageManifest) => verifyWorkflow(value, handoff, {runGh: deps.runGh}))
  await verifyWorkflowSetup(repo, manifest)

  return {profile: 'fro-bot-storage', repo, manifest, variables: buildVariables(manifest)}
}

async function applySingleWorkflowSetup(
  prepared: PreparedSingleWorkflowStorageSetup,
  deps: StorageSetupDeps,
): Promise<void> {
  const key = provenKeys.get(prepared)
  if (key === undefined) {
    throw new Error(
      'This prepared setup has no proven key pair; run the preparation step again. The key file is not re-read at apply time.',
    )
  }
  const apply = deps.applyGhValue ?? applyGhValue
  const written: string[] = []
  try {
    for (const variable of prepared.variables) {
      await apply('variable', variable.name, prepared.repo, variable.value)
      written.push(variable.name)
    }
    await apply('secret', STORAGE_SECRET_NAMES.accessKeyId, prepared.repo, key.accessKeyId)
    written.push(STORAGE_SECRET_NAMES.accessKeyId)
  } catch (error) {
    const partial = written.length > 0 ? written.join(', ') : 'none'
    throw new Error(
      `Repository left partially wired: ${partial}. The key file ${prepared.keyFile} was kept. Retry: ${prepared.retryCommand}. ${extractErrorMessage(error)}`,
    )
  }
  try {
    await apply('secret', STORAGE_SECRET_NAMES.secretAccessKey, prepared.repo, key.secretAccessKey)
  } catch (error) {
    throw new Error(
      `Repository now holds a mismatched pair: ${STORAGE_SECRET_NAMES.accessKeyId} was updated to the new key but ${STORAGE_SECRET_NAMES.secretAccessKey} was not, so runs will fail to authenticate until it is. The key file ${prepared.keyFile} was kept. Retry exactly: ${prepared.retryCommand}. ${extractErrorMessage(error)}`,
    )
  }

  const deleteKeyFile = deps.deleteKeyFile ?? (async (path: string) => rm(path))
  try {
    await deleteKeyFile(prepared.keyFile)
  } catch (error) {
    throw new Error(
      `Both secrets were written successfully, but the key file ${prepared.keyFile} could not be deleted (${extractErrorMessage(error)}). Delete the file by hand now; it holds the secret access key. Do not re-run this command: the secrets are already set.`,
    )
  }
}

export async function applyStorageSetup(prepared: PreparedStorageSetup, deps: StorageSetupDeps = {}): Promise<void> {
  if (prepared.profile === 'single-workflow') return applySingleWorkflowSetup(prepared, deps)

  const apply = deps.applyGhValue ?? applyGhValue
  const writtenNames: string[] = []
  try {
    for (const variable of prepared.variables) {
      await apply('variable', variable.name, prepared.repo, variable.value)
      writtenNames.push(variable.name)
    }
  } catch (error) {
    const partial = writtenNames.length > 0 ? writtenNames.join(', ') : 'none'
    throw new Error(`Repository left partially wired: ${partial}. ${extractErrorMessage(error)}`)
  }
}

/**
 * Local-only step: edit the workflow files in a checkout and verify the result. Writes nothing to
 * GitHub or AWS and needs neither manifest nor key file; the wiring run verifies what lands on the
 * default branch afterwards.
 */
async function runWriteWorkflow(repo: string, options: StorageOptions, deps: StorageSetupDeps): Promise<void> {
  const dir = options.writeWorkflow ?? ''
  if ((options.profile ?? DEFAULT_STORAGE_PROFILE) !== 'single-workflow') {
    throw new Error('--write-workflow applies only to the single-workflow profile.')
  }
  const report = deps.log ?? (message => log.info(message))
  const workflowPath = options.workflow ?? DEFAULT_WORKFLOW_PATH
  const local = localDirFetcher(dir)
  const verifyOptions = {resolveAgentRelease: createAgentReleaseResolver(deps.runGh ?? runGh), repo}

  let edits
  try {
    edits = await planSingleWorkflowEdits(local, workflowPath)
  } catch (error) {
    if (error instanceof SingleWorkflowEditRefusal) {
      throw new TypeError(`Cannot edit the workflow in ${dir}: ${error.message}`)
    }
    throw error
  }

  const violations = await verifySingleWorkflowFiles(overlayFetcher(local, edits), workflowPath, verifyOptions)
  if (violations.length > 0) {
    throw new Error(
      `The workflow in ${dir} would still fail verification for ${repo}:\n${violations.map(item => `- ${item}`).join('\n')}`,
    )
  }
  if (edits.length === 0) {
    report(`${workflowPath} in ${dir} already has the single-workflow shape; nothing to edit.`)
    return
  }
  if (options.plan) {
    report(`Would edit ${edits.map(edit => edit.path).join(', ')} in ${dir}:`)
    report(formatUnifiedDiff(edits))
    return
  }

  await writeWorkflowEdits(dir, edits)
  const after = await verifySingleWorkflowFiles(local, workflowPath, verifyOptions)
  if (after.length > 0) {
    throw new Error(`The edited workflow files still fail verification:\n${after.map(item => `- ${item}`).join('\n')}`)
  }
  report(
    `Edited ${edits.map(edit => edit.path).join(', ')} in ${dir}. Review the diff, then commit and push the change to the default branch of ${repo}. Nothing was written to GitHub or AWS. Once it has landed, run this command again without --write-workflow to set the variables and secrets.`,
  )
}

export async function runStorageSetup(
  repo: string,
  options: StorageOptions = {},
  deps: StorageSetupDeps = {},
): Promise<void> {
  assertRepoFormat(repo)
  assertNoStaticCredentials(options)
  if (options.writeWorkflow) return runWriteWorkflow(repo, options, deps)

  const prepared = await prepareStorageSetup(repo, options, deps)
  if (options.plan) {
    const report = deps.log ?? (message => log.info(message))
    for (const variable of prepared.variables) {
      report(`Would write GitHub variable ${variable.name} to ${prepared.repo}.`)
    }
    if (prepared.profile === 'single-workflow') {
      for (const name of Object.values(STORAGE_SECRET_NAMES)) {
        report(`Would set GitHub secret ${name} on ${prepared.repo} from the key file ${prepared.keyFile}.`)
      }
      report(`Would delete the key file ${prepared.keyFile} after both secrets are set.`)
    }
    return
  }
  await applyStorageSetup(prepared, deps)
}

function parseGhNames(result: CommandResult, repo: string, kind: 'variable' | 'secret'): string[] {
  if (result.exitCode !== 0) {
    throw new Error(`Unable to list GitHub ${kind}s for ${repo}. ${result.stderr.trim()}`.trim())
  }

  try {
    const parsed: unknown = JSON.parse(result.stdout)
    if (!Array.isArray(parsed)) throw new Error('response was not an array')
    return parsed.flatMap(entry => {
      if (typeof entry !== 'object' || entry === null || !('name' in entry) || typeof entry.name !== 'string') {
        throw new Error(`response contained an invalid ${kind} name`)
      }
      return [entry.name]
    })
  } catch (error) {
    throw new Error(`GitHub ${kind} list for ${repo} returned malformed JSON: ${extractErrorMessage(error)}`)
  }
}

interface UnwireDeps extends Pick<StorageSetupDeps, 'runGh' | 'log'> {
  plan?: boolean
  /** Names to remove; defaults to every variable this command has ever owned. */
  names?: readonly string[]
  /** Receives each name as it is removed, so a failure can report precisely what is gone. */
  removed?: string[]
}

async function unwireGhNames(
  repo: string,
  kind: 'variable' | 'secret',
  defaults: readonly string[],
  deps: UnwireDeps,
): Promise<void> {
  assertRepoFormat(repo)
  const gh = deps.runGh ?? runGh
  const result = await gh([kind, 'list', '--repo', repo, '--json', 'name'])
  const existingNames = parseGhNames(result, repo, kind)
  const namesToDelete = (deps.names ?? defaults).filter(name => existingNames.includes(name))

  for (const name of namesToDelete) {
    if (deps.plan) {
      deps.log?.(`Would delete GitHub ${kind} ${name} from ${repo}.`)
      continue
    }
    const args =
      kind === 'variable' ? [kind, 'delete', name, '--repo', repo, '--yes'] : [kind, 'delete', name, '--repo', repo]
    const deleteResult = await gh(args)
    if (
      deleteResult &&
      deleteResult.exitCode !== 0 &&
      !/not found|does not exist|could not find/i.test(deleteResult.stderr)
    ) {
      throw new Error(`gh ${kind} delete ${name} failed: ${deleteResult.stderr.trim()}`.trim())
    }
    deps.removed?.push(name)
  }
}

/** Removes only the S3 variables owned by this command (all five by default). */
export async function unwireStorageVariables(repo: string, deps: UnwireDeps = {}): Promise<void> {
  await unwireGhNames(repo, 'variable', Object.values(STORAGE_VARIABLE_NAMES), deps)
}

/** Removes only the two repository secrets the single-workflow profile owns. */
export async function unwireStorageSecrets(repo: string, deps: UnwireDeps = {}): Promise<void> {
  await unwireGhNames(repo, 'secret', Object.values(STORAGE_SECRET_NAMES), deps)
}

/** Values only one profile owns; the other profile's teardown must not remove them. */
const PROFILE_OWN_VARIABLES = {
  'fro-bot-storage': [STORAGE_VARIABLE_NAMES.roleToAssume],
  'single-workflow': [],
} as const
const PROFILE_OWN_SECRETS = {
  'fro-bot-storage': [],
  'single-workflow': Object.values(STORAGE_SECRET_NAMES),
} as const

/**
 * A full teardown removes the four shared variables and the lock objects, which the other profile
 * would still depend on. Refuse, before any write, while that profile's own values exist.
 */
async function assertOtherProfileAbsent(repo: string, profile: StorageProfile, gh: typeof runGh): Promise<void> {
  const other: StorageProfile = profile === 'single-workflow' ? 'fro-bot-storage' : 'single-workflow'
  const found: string[] = []
  const variables = PROFILE_OWN_VARIABLES[other]
  const secrets = PROFILE_OWN_SECRETS[other]
  if (variables.length > 0) {
    const existing = parseGhNames(await gh(['variable', 'list', '--repo', repo, '--json', 'name']), repo, 'variable')
    found.push(...variables.filter(name => existing.includes(name)))
  }
  if (secrets.length > 0) {
    const existing = parseGhNames(await gh(['secret', 'list', '--repo', repo, '--json', 'name']), repo, 'secret')
    found.push(...secrets.filter(name => existing.includes(name)))
  }
  if (found.length > 0) {
    throw new Error(
      `Refusing a full ${profile} teardown: ${repo} still has the ${other} profile's own values (${found.join(', ')}), and a full teardown would remove the shared variables and lock objects that profile depends on. Nothing was changed. To retire only the ${profile} identity, re-run with --identity-only; it leaves the shared variables, locks and sessions in place.`,
    )
  }
}

export async function runStorageTeardown(
  repo: string,
  options: StorageTeardownOptions = {},
  deps: StorageSetupDeps = {},
): Promise<void> {
  assertRepoFormat(repo)
  assertNoStaticCredentials(options)
  if (options.identityOnly && options.purgeState) {
    throw new Error('--identity-only cannot be combined with --purge-state: identity-only leaves all state untouched.')
  }

  const loadManifest = deps.readManifest ?? readManifest
  const rawManifest = await loadManifest(options.manifest ?? '-')
  const manifest = parseManifest(rawManifest)
  assertProfile(options.profile, manifest)
  // The provisioner child's inputs come from the store, resolved before the first GitHub change: a missing input would
  // otherwise surface only after the variables are gone.
  const sourceEnv =
    deps.runProvisioner === undefined
      ? (deps.sourceEnv ?? (await resolveStorageSourceEnv('teardown', deps)))
      : undefined
  // The OIDC provisioner needs the workflow's name; settle it now, with the same rule it applies, before any gh call.
  const workflowName =
    manifest.profile === 'single-workflow' ? undefined : settleWorkflowName(options.workflowName, manifest, sourceEnv)
  const gh = deps.runGh ?? runGh
  await verifyRepoIdentity(repo, manifest, gh)

  const runProvisioner =
    deps.runProvisioner ??
    ((raw: string, runOptions: ProvisionerTeardownOptions) =>
      runProvisionerCommand(raw, {...runOptions, sourceEnv}, deps.spawn))
  const report = deps.log ?? (message => log.info(message))
  const profile: StorageProfile = manifest.profile === 'single-workflow' ? 'single-workflow' : 'fro-bot-storage'
  const identityOnly = options.identityOnly ?? false
  if (!identityOnly) await assertOtherProfileAbsent(repo, profile, gh)

  if (profile === 'fro-bot-storage') {
    // Full: every variable this command owns. Identity-only: just the role variable.
    const names = identityOnly ? PROFILE_OWN_VARIABLES['fro-bot-storage'] : undefined
    await unwireStorageVariables(repo, {
      runGh: deps.runGh,
      ...(options.plan ? {log: report, plan: true} : {}),
      ...(names ? {names} : {}),
    })
    await runProvisioner(rawManifest, {
      purgeState: options.purgeState,
      identityOnly,
      plan: options.plan ?? false,
      manifest,
      ...(workflowName === undefined ? {} : {workflowName}),
    })
    return
  }

  const removed: string[] = []
  try {
    const unwire = {runGh: deps.runGh, log: report, plan: options.plan, removed}
    if (!identityOnly) await unwireStorageVariables(repo, {...unwire, names: SINGLE_WORKFLOW_VARIABLE_NAMES})
    await unwireStorageSecrets(repo, unwire)
  } catch (error) {
    throw new Error(
      `GitHub unwiring was incomplete (removed: ${removed.length > 0 ? removed.join(', ') : 'none'}); AWS teardown was not attempted. ${extractErrorMessage(error)} Re-run the teardown once it is fixed; it is idempotent.`,
    )
  }
  try {
    await runProvisioner(rawManifest, {
      purgeState: options.purgeState,
      identityOnly,
      plan: options.plan ?? false,
      manifest: manifest as SingleWorkflowStorageManifest,
    })
  } catch (error) {
    if (options.plan) throw error
    throw new Error(
      `GitHub ${identityOnly ? 'secrets were' : 'variables and secrets were'} removed. AWS teardown failed or is incomplete: ${extractErrorMessage(error)} Re-run the teardown to finish the AWS side; it is idempotent.`,
    )
  }
}

/**
 * Standalone opt-in command. `agent setup` can also pass `storage` through its
 * programmatic entrypoint; this command provides the CLI surface without
 * duplicating the model-credential setup options owned by setup-core.
 */
export function registerAgentStorageCommand(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'agent storage',
      'Verify the provisioned S3 handoff and wire GitHub storage values: variables, plus the key secrets for the single-workflow profile. AWS readback requires AGENT_AWS_ACCESS_KEY_ID and AGENT_AWS_SECRET_ACCESS_KEY and ignores ambient AWS_* values.',
    )
    .option('--repo [repo]', z.string().describe('Target GitHub repository in owner/repo format.'))
    .option(
      '--manifest [manifest]',
      z.string().default('-').describe('Handoff manifest path, or - to read JSON from stdin.'),
    )
    .option(
      '--profile [profile]',
      z
        .enum(STORAGE_PROFILES)
        .default(DEFAULT_STORAGE_PROFILE)
        .describe('Storage profile: single-workflow (IAM user keys, default) or fro-bot-storage (GitHub OIDC role).'),
    )
    .option(
      '--key-file [path]',
      z
        .string()
        .optional()
        .describe('single-workflow: the 0600 key file the provisioner wrote; deleted after both secrets are set.'),
    )
    .option(
      '--workflow [path]',
      z
        .string()
        .optional()
        .describe(`single-workflow: workflow path in the repository (default ${DEFAULT_WORKFLOW_PATH}).`),
    )
    .option(
      '--write-workflow [dir]',
      z
        .string()
        .optional()
        .describe(
          'single-workflow: edit the workflow files in a local checkout and verify them; writes nothing to GitHub or AWS. Commit and push, then run again without it.',
        ),
    )
    .option('--plan', z.boolean().optional().describe('Verify and report storage writes without mutating GitHub.'))
    .option('--dry-run', z.boolean().optional().describe('Alias for --plan.'))
    .example(
      'infra agent storage --repo owner/repo --manifest handoff.json --key-file ~/.config/infra/agent-storage/user.key.json',
    )
    .example(
      'cat handoff.json | infra agent storage --repo owner/repo --manifest - --key-file KEYFILE --write-workflow ~/src/repo',
    )
    .example('infra agent storage --repo owner/repo --manifest handoff.json --profile fro-bot-storage')
    .action(async options => {
      if (!options.repo) {
        throw new Error('--repo is required for agent storage.')
      }
      const plan = options.plan || options.dryRun
      await runStorageSetup(options.repo, {
        manifest: options.manifest ?? '-',
        profile: options.profile ?? DEFAULT_STORAGE_PROFILE,
        keyFile: options.keyFile,
        workflow: options.workflow,
        writeWorkflow: options.writeWorkflow,
        plan,
      })
      if (options.writeWorkflow) {
        log.info(
          plan
            ? `Workflow edit plan complete for ${options.repo}; nothing was written.`
            : `Workflow files edited in ${options.writeWorkflow}; nothing was written to GitHub or AWS.`,
        )
      } else if (plan) log.info(`S3 storage plan complete for ${options.repo}; nothing was written.`)
      else log.success(`S3 storage wired for ${options.repo}.`)
    })

  cli
    .command(
      'agent storage teardown',
      "Unwire S3 variables (and secrets) and remove the repo-scoped storage resources. Use --identity-only to retire just the manifest profile's IAM identity and its own GitHub values (the migration path between profiles).",
    )
    .option('--repo [repo]', z.string().describe('Target GitHub repository in owner/repo format.'))
    .option(
      '--manifest [manifest]',
      z.string().default('-').describe('Handoff manifest path, or - to read JSON from stdin.'),
    )
    .option(
      '--profile [profile]',
      z
        .enum(STORAGE_PROFILES)
        .optional()
        .describe('Assert the manifest profile; by default it is read from the manifest.'),
    )
    .option(
      '--purge-state',
      z.boolean().optional().describe('Delete versioned session-prefix objects instead of retaining them.'),
    )
    .option(
      '--identity-only',
      z
        .boolean()
        .optional()
        .describe(
          "Remove only the manifest profile's IAM identity and its own GitHub values; keep the shared variables, locks and sessions. Incompatible with --purge-state.",
        ),
    )
    .option('--plan', z.boolean().optional().describe('Read back and report teardown actions without mutating.'))
    .option(
      '--workflow-name <name>',
      z
        .string()
        .optional()
        .describe(
          "The workflow's display name (its `name:`, e.g. \"Fro Bot\"), which the fro-bot-storage provisioner needs. Wins over the manifest's workflow_name and the store's AGENT_WORKFLOW_NAME. Not used by single-workflow.",
        ),
    )
    .example('infra agent storage teardown --repo owner/repo --manifest handoff.json')
    .example('infra agent storage teardown --repo owner/repo --manifest handoff.json --workflow-name "Fro Bot"')
    .example('infra agent storage teardown --repo owner/repo --manifest handoff.json --identity-only')
    .example('infra agent storage teardown --repo owner/repo --purge-state --manifest handoff.json')
    .action(async options => {
      if (!options.repo) {
        throw new Error('--repo is required for agent storage teardown.')
      }
      await runStorageTeardown(options.repo, {
        manifest: options.manifest ?? '-',
        profile: options.profile,
        purgeState: options.purgeState,
        identityOnly: options.identityOnly,
        plan: options.plan,
        ...(options.workflowName === undefined ? {} : {workflowName: options.workflowName}),
      })
      log.success(`S3 storage teardown completed for ${options.repo}.`)
    })
}
