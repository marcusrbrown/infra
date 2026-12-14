#!/usr/bin/env bun

import {createHash} from 'node:crypto'
import {mkdir, open, rm, type FileHandle} from 'node:fs/promises'
import {homedir} from 'node:os'
import {dirname, join} from 'node:path'
import {
  AddClientIDToOpenIDConnectProviderCommand,
  CreateAccessKeyCommand,
  CreateOpenIDConnectProviderCommand,
  CreateRoleCommand,
  CreateUserCommand,
  DeleteAccessKeyCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DeleteUserCommand,
  DeleteUserPolicyCommand,
  GetOpenIDConnectProviderCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  GetUserCommand,
  GetUserPolicyCommand,
  IAMClient,
  ListAccessKeysCommand,
  ListAttachedUserPoliciesCommand,
  ListGroupsForUserCommand,
  ListOpenIDConnectProvidersCommand,
  ListRolesCommand,
  ListUserPoliciesCommand,
  ListUsersCommand,
  ListUserTagsCommand,
  PutRolePolicyCommand,
  PutUserPolicyCommand,
  TagRoleCommand,
  TagUserCommand,
  UpdateAssumeRolePolicyCommand,
  UpdateRoleCommand,
} from '@aws-sdk/client-iam'
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketEncryptionCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketPolicyCommand,
  GetBucketVersioningCommand,
  GetPublicAccessBlockCommand,
  HeadBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutBucketVersioningCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  type BucketLocationConstraint,
  type LifecycleRule,
} from '@aws-sdk/client-s3'
import {buildAgentStoragePolicy, type AgentStoragePolicyConfig} from '@marcusrbrown/infra-shared/agent/storage-policy'
import {assertKnownKeyLayout, buildAgentKeyLayout, type AgentKeyLayout} from '../src/key-layout'

export {buildAgentStoragePolicy, type AgentStoragePolicyConfig}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const GITHUB_OIDC_PROVIDER_URL = 'https://token.actions.githubusercontent.com'
export const GITHUB_OIDC_AUDIENCE = 'sts.amazonaws.com'
const GITHUB_OIDC_PROVIDER_READBACK_HOST = 'token.actions.githubusercontent.com'
export const AGENT_AWS_ACCESS_KEY_ID = 'AGENT_AWS_ACCESS_KEY_ID'
export const AGENT_AWS_SECRET_ACCESS_KEY = 'AGENT_AWS_SECRET_ACCESS_KEY'
export const AGENT_AWS_SESSION_TOKEN = 'AGENT_AWS_SESSION_TOKEN'
export const AGENT_AWS_REGION = 'AGENT_AWS_REGION'
export const AGENT_S3_BUCKET = 'AGENT_S3_BUCKET'
export const AGENT_S3_EXPECTED_BUCKET_OWNER = 'AGENT_S3_EXPECTED_BUCKET_OWNER'
export const AGENT_S3_PREFIX = 'AGENT_S3_PREFIX'
export const AGENT_S3_SESSION_PREFIX = 'AGENT_S3_SESSION_PREFIX'
export const AGENT_S3_METADATA_ARTIFACTS_PREFIX = 'AGENT_S3_METADATA_ARTIFACTS_PREFIX'
export const AGENT_REPOSITORY_OWNER = 'AGENT_REPOSITORY_OWNER'
export const AGENT_REPOSITORY_NAME = 'AGENT_REPOSITORY_NAME'
export const AGENT_REPOSITORY_ID = 'AGENT_REPOSITORY_ID'
export const AGENT_REPOSITORY_OWNER_ID = 'AGENT_REPOSITORY_OWNER_ID'
export const AGENT_WORKFLOW_NAME = 'AGENT_WORKFLOW_NAME'

export const AGENT_STORAGE_ENVIRONMENT = 'fro-bot-storage'
export const AGENT_ROLE_MANAGED_BY = 'fro-bot-agent-storage'
export const AGENT_ROLE_MAX_SESSION_DURATION = 7200

export const AGENT_LIFECYCLE_RULE_IDS = [
  'fro-bot-agent-session-90d',
  'fro-bot-agent-metadata-30d',
  'fro-bot-agent-noncurrent-30d',
  'fro-bot-agent-abort-mpu-7d',
] as const

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Narrow IAM client seam used by the provisioner and its boundary tests. */
export type IAMClientLike = Pick<IAMClient, 'send'>

/** Narrow S3 client seam used by the provisioner and its boundary tests. */
export type S3ClientLike = Pick<S3Client, 'send'>

export interface RedactionSecret {
  name: string
  content: string
}

export interface OidcProviderProvisionResult {
  classification: 'current' | 'absent'
  changed: boolean
  providerArn: string
}

export interface AgentBucketConfig {
  bucket: string
  region: string
  expectedBucketOwner: string
  s3Prefix: string
  sessionPrefix?: string
  metadataArtifactsPrefix?: string
}

export interface AgentBucketProvisionOptions {
  force?: boolean
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
}

export interface AgentBucketProvisionResult {
  classification: 'current' | 'absent'
  changed: boolean
  bucket: string
  bucketRegion: string
  expectedBucketOwner: string
  s3Prefix: string
  sessionPrefix: string
}

export interface AgentRepositoryConfig {
  owner: string
  repo: string
  repositoryId: string
  repositoryOwnerId: string
  workflow: string
}

export interface AgentRoleProvisionOptions {
  force?: boolean
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
}

export interface AgentRoleProvisionResult {
  classification: 'current' | 'absent' | 'managed-drift' | 'foreign-drift'
  changed: boolean
  roleName: string
  roleArn: string
}

export interface AgentStoragePolicyProvisionOptions {
  force?: boolean
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
}

export interface AgentStoragePolicyProvisionResult {
  classification: 'current' | 'absent' | 'managed-drift'
  changed: boolean
  policyName: string
  keyLayoutVersion: string
  sessionPrefix: string
  lockKey: string
}

interface OidcProviderDetails {
  providerArn: string
  url: string
  clientIds: string[]
  thumbprints: string[]
}

export interface ProvisionDeps {
  /** Injected IAM client; omitted only by the real operator entrypoint. */
  client?: IAMClientLike
  /** Injected S3 client; omitted only by the real operator entrypoint. */
  s3Client?: S3ClientLike
  /** Explicit bucket configuration; otherwise read from AGENT_S3_* env vars. */
  bucket?: AgentBucketConfig
  /** Explicit consumer repository identity; otherwise read from AGENT_REPOSITORY_* env vars. */
  repository?: AgentRepositoryConfig
  /** Apply managed drift instead of warning and halting. */
  force?: boolean
  /** Read current state and report intended changes without mutating AWS. */
  plan?: boolean
  /** Environment source used to construct the default IAM client. */
  env?: Partial<Record<string, string | undefined>>
  /** Replaces stdout in tests; defaults to console.log. */
  printLine?: (line: string) => void
  /** Credential values to redact from AWS error messages. */
  redactionSecrets?: RedactionSecret[]
}

export interface AgentTeardownDeps {
  /** Same handoff manifest emitted by provisioning. */
  manifest: AgentHandoffManifest
  /** Live repository identity used to validate the role trust boundary. */
  repository: AgentRepositoryConfig
  client?: IAMClientLike
  s3Client?: S3ClientLike
  purgeState?: boolean
  /** Remove only this profile's IAM identity; leave locks and session objects. Incompatible with purgeState. */
  identityOnly?: boolean
  plan?: boolean
  env?: Partial<Record<string, string | undefined>>
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
}

export interface AgentTeardownResult {
  planned: boolean
  roleDeleted: boolean
  policyDeleted: boolean
  lockDeleted: boolean
  sessionObjectsPurged: boolean
  stateRetained: boolean
  statePurgeImpossible: boolean
  /** What teardown could not finish (failed lock deletes, failed purge); empty when complete. */
  incomplete: string[]
  sharedResourcesPreserved: boolean
}

export interface AgentStorageAuditDeps {
  client?: IAMClientLike
  s3Client?: S3ClientLike
  bucket: AgentBucketConfig
  env?: Partial<Record<string, string | undefined>>
  now?: Date
  /** Defaults to two hours plus fifteen minutes of teardown grace. */
  staleLockThresholdMs?: number
  /** Return true when the repository still has the five S3 GitHub variables. */
  hasRepoVariables?: (repository: string) => Promise<boolean>
  redactionSecrets?: RedactionSecret[]
}

export interface AgentStorageAuditResult {
  candidateRoles: string[]
  strandedRoles: string[]
  staleLocks: string[]
  incompleteMultipartUploads: string[]
  orphanedNoncurrentVersions: string[]
}

/** Cross-artifact contract emitted by the AWS provisioner. */
export interface AgentHandoffManifest {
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
  action_ref_verified: boolean
  key_layout_version: string
  oidc_provider_arn: string
}

// ---------------------------------------------------------------------------
// Error and environment helpers
// ---------------------------------------------------------------------------

/** Redacts credential material before an AWS error is printed to operator logs. */
export function redactAwsError(error: unknown, secrets: RedactionSecret[] = []): Error {
  const base = error instanceof Error ? error.message : String(error)
  let sanitized = base

  for (const secret of secrets) {
    if (secret.content.length === 0) continue
    const escaped = secret.content.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`)
    sanitized = sanitized.replaceAll(new RegExp(escaped, 'g'), `<redacted:${secret.name}>`)
  }

  const redacted = new Error(sanitized)
  if (error instanceof Error) redacted.name = error.name
  return redacted
}

function errorCode(error: Error): string | undefined {
  if (!('code' in error)) return undefined
  const code = error.code
  return typeof code === 'string' ? code : undefined
}

/** Matches the IAM error used when another process wins the create race. */
export function isEntityAlreadyExistsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = errorCode(error)
  const text = `${error.name} ${code ?? ''} ${error.message}`.toLowerCase()
  return (
    error.name === 'EntityAlreadyExists' ||
    code === 'EntityAlreadyExists' ||
    text.includes('entityalreadyexists') ||
    text.includes('entity already exists')
  )
}

/** Returns the dedicated operator credentials that must be present. */
export function validateRequiredEnv(env: Partial<Record<string, string | undefined>>): string[] {
  return [AGENT_AWS_ACCESS_KEY_ID, AGENT_AWS_SECRET_ACCESS_KEY].filter(key => !env[key]?.trim())
}

/**
 * Constructs an IAM client without allowing the AWS SDK to consult ambient
 * AWS_* credentials. The standard AWS_* names belong to other deploy paths.
 */
export function createIamClientFromEnv(env: Partial<Record<string, string | undefined>> = process.env): IAMClient {
  const missing = validateRequiredEnv(env)
  if (missing.length > 0) {
    throw new Error(
      `Missing dedicated operator AWS credentials: ${missing.join(', ')}. ` +
        `Set ${AGENT_AWS_ACCESS_KEY_ID} and ${AGENT_AWS_SECRET_ACCESS_KEY} in the secret store (infra vault inputs set) and run through bun run provision:agent; ` +
        'ambient AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are intentionally ignored.',
    )
  }

  const accessKeyId = env[AGENT_AWS_ACCESS_KEY_ID]
  const secretAccessKey = env[AGENT_AWS_SECRET_ACCESS_KEY]
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Dedicated operator AWS credentials are required to construct the IAM client.')
  }

  const sessionToken = env[AGENT_AWS_SESSION_TOKEN]?.trim()
  return new IAMClient({
    region: env[AGENT_AWS_REGION]?.trim() || 'us-east-1',
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken ? {sessionToken} : {}),
    },
  })
}

/** Constructs an S3 client using only the dedicated operator credentials. */
export function createS3ClientFromEnv(
  env: Partial<Record<string, string | undefined>> = process.env,
  region = env[AGENT_AWS_REGION]?.trim() || 'us-east-1',
): S3Client {
  const missing = validateRequiredEnv(env)
  if (missing.length > 0) {
    throw new Error(
      `Missing dedicated operator AWS credentials: ${missing.join(', ')}. ` +
        `Set ${AGENT_AWS_ACCESS_KEY_ID} and ${AGENT_AWS_SECRET_ACCESS_KEY} in the secret store (infra vault inputs set) and run through bun run provision:agent; ` +
        'ambient AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are intentionally ignored.',
    )
  }

  const accessKeyId = env[AGENT_AWS_ACCESS_KEY_ID]
  const secretAccessKey = env[AGENT_AWS_SECRET_ACCESS_KEY]
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Dedicated operator AWS credentials are required to construct the S3 client.')
  }

  const sessionToken = env[AGENT_AWS_SESSION_TOKEN]?.trim()
  return new S3Client({
    region,
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken ? {sessionToken} : {}),
    },
  })
}

// ---------------------------------------------------------------------------
// S3 bucket configuration and canonical state
// ---------------------------------------------------------------------------

/** Normalizes an operator-provided S3 prefix to one trailing slash. */
export function canonicalizeS3Prefix(prefix: string): string {
  const trimmed = prefix.trim()
  if (trimmed.length === 0) throw new Error('S3 prefixes must not be empty')
  if (trimmed.includes('*') || trimmed.includes('?')) {
    throw new Error('S3 prefixes must not contain wildcard characters')
  }

  const withoutLeadingOrTrailingSlashes = trimmed.replace(/^\/+/, '').replace(/\/+$/, '')
  if (withoutLeadingOrTrailingSlashes.length === 0) {
    throw new Error('S3 prefixes must contain a non-empty path segment')
  }

  const segments = withoutLeadingOrTrailingSlashes.split('/')
  if (segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new Error('S3 prefixes must contain non-empty, non-relative path segments')
  }

  return `${segments.join('/')}/`
}

function resolveBucketPrefixes(config: AgentBucketConfig): {
  s3Prefix: string
  sessionPrefix: string
  metadataArtifactsPrefix: string
} {
  const s3Prefix = canonicalizeS3Prefix(config.s3Prefix)
  const sessionPrefix = canonicalizeS3Prefix(config.sessionPrefix ?? `${s3Prefix}github`)
  const metadataArtifactsPrefix = canonicalizeS3Prefix(config.metadataArtifactsPrefix ?? `${s3Prefix}metadata`)
  return {s3Prefix, sessionPrefix, metadataArtifactsPrefix}
}

function isNamedError(error: unknown, names: readonly string[]): boolean {
  if (!(error instanceof Error)) return false
  const code = errorCode(error)
  return names.includes(error.name) || (code !== undefined && names.includes(code))
}

function isNotFoundError(error: unknown): boolean {
  if (isNamedError(error, ['NoSuchBucket', 'NotFound'])) return true
  if (error instanceof Error && '$metadata' in error) {
    const metadata = error.$metadata
    return (
      typeof metadata === 'object' &&
      metadata !== null &&
      'httpStatusCode' in metadata &&
      metadata.httpStatusCode === 404
    )
  }
  return false
}

function isMissingPublicAccessBlock(error: unknown): boolean {
  return isNamedError(error, ['NoSuchPublicAccessBlockConfiguration', 'NoSuchPublicAccessBlockConfigurationError'])
}

function isMissingEncryption(error: unknown): boolean {
  return isNamedError(error, ['ServerSideEncryptionConfigurationNotFoundError'])
}

function isMissingPolicy(error: unknown): boolean {
  return isNamedError(error, ['NoSuchBucketPolicy'])
}

function isMissingLifecycle(error: unknown): boolean {
  return isNamedError(error, ['NoSuchLifecycleConfiguration'])
}

function isBucketAlreadyOwnedByThisAccount(error: unknown): boolean {
  return isNamedError(error, ['BucketAlreadyOwnedByYou'])
}

function canonicalBucketRegion(region: string | undefined, requestedRegion: string): string {
  if (region === 'EU') return 'eu-west-1'
  return region?.trim() || requestedRegion
}

async function headAgentBucket(
  client: S3ClientLike,
  config: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<{exists: boolean; bucketRegion: string}> {
  try {
    const response = await client.send(
      new HeadBucketCommand({
        Bucket: config.bucket,
        ExpectedBucketOwner: config.expectedBucketOwner,
      }),
    )
    const typedResponse = response as {BucketRegion?: string; BucketOwner?: string}
    if (typedResponse.BucketOwner && typedResponse.BucketOwner !== config.expectedBucketOwner) {
      throw new Error(
        `S3 bucket ${config.bucket} is owned by ${typedResponse.BucketOwner}, expected ${config.expectedBucketOwner}; refusing to reuse it`,
      )
    }

    const bucketRegion = canonicalBucketRegion(typedResponse.BucketRegion, config.region)
    if (bucketRegion !== config.region) {
      throw new Error(
        `S3 bucket ${config.bucket} is in region ${bucketRegion}, but region ${config.region} was requested; refusing to reuse a mislocated bucket`,
      )
    }
    return {exists: true, bucketRegion}
  } catch (error: unknown) {
    if (isNotFoundError(error)) return {exists: false, bucketRegion: config.region}
    throw redactAwsError(error, secrets)
  }
}

function buildTlsOnlyBucketPolicy(bucket: string): Record<string, unknown> {
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'DenyInsecureTransport',
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:*',
        Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
        Condition: {Bool: {'aws:SecureTransport': 'false'}},
      },
    ],
  }
}

function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeJson)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, normalizeJson(entry)]),
  )
}

function parseBucketPolicy(policy: string): unknown {
  try {
    return JSON.parse(policy) as unknown
  } catch {
    try {
      return JSON.parse(decodeURIComponent(policy)) as unknown
    } catch {
      return undefined
    }
  }
}

function policiesEqual(actual: string | undefined, expected: Record<string, unknown>): boolean {
  if (!actual) return false
  return JSON.stringify(normalizeJson(parseBucketPolicy(actual))) === JSON.stringify(normalizeJson(expected))
}

function lifecycleRulePrefix(rule: LifecycleRule): string | undefined {
  const legacyRule = rule as LifecycleRule & {Prefix?: string}
  return rule.Filter?.Prefix ?? legacyRule.Prefix
}

function isGlobalLifecycleFilter(rule: LifecycleRule): boolean {
  const legacyRule = rule as LifecycleRule & {Prefix?: unknown}
  if (legacyRule.Prefix !== undefined) return false

  const filter = rule.Filter
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) return false

  return Object.entries(filter)
    .filter(([, value]) => value !== undefined)
    .every(([key, value]) => key === 'Prefix' && value === '')
}

function isCanonicalAgentLifecycleRule(
  rule: LifecycleRule | undefined,
  prefixes: {sessionPrefix: string; metadataArtifactsPrefix: string},
): boolean {
  if (!rule || rule.Status !== 'Enabled') return false

  switch (rule.ID) {
    case AGENT_LIFECYCLE_RULE_IDS[0]:
      return (
        lifecycleRulePrefix(rule) === prefixes.sessionPrefix &&
        rule.Expiration?.Days === 90 &&
        rule.NoncurrentVersionExpiration === undefined &&
        rule.AbortIncompleteMultipartUpload === undefined
      )
    case AGENT_LIFECYCLE_RULE_IDS[1]:
      return (
        lifecycleRulePrefix(rule) === prefixes.metadataArtifactsPrefix &&
        rule.Expiration?.Days === 30 &&
        rule.NoncurrentVersionExpiration === undefined &&
        rule.AbortIncompleteMultipartUpload === undefined
      )
    case AGENT_LIFECYCLE_RULE_IDS[2]:
      return (
        isGlobalLifecycleFilter(rule) &&
        rule.Expiration === undefined &&
        rule.NoncurrentVersionExpiration?.NoncurrentDays === 30 &&
        rule.AbortIncompleteMultipartUpload === undefined
      )
    case AGENT_LIFECYCLE_RULE_IDS[3]:
      return (
        isGlobalLifecycleFilter(rule) &&
        rule.Expiration === undefined &&
        rule.NoncurrentVersionExpiration === undefined &&
        rule.AbortIncompleteMultipartUpload?.DaysAfterInitiation === 7
      )
    default:
      return false
  }
}

function buildAgentLifecycleRules(prefixes: {sessionPrefix: string; metadataArtifactsPrefix: string}): LifecycleRule[] {
  return [
    {
      ID: AGENT_LIFECYCLE_RULE_IDS[0],
      Filter: {Prefix: prefixes.sessionPrefix},
      Status: 'Enabled',
      Expiration: {Days: 90},
    },
    {
      ID: AGENT_LIFECYCLE_RULE_IDS[1],
      Filter: {Prefix: prefixes.metadataArtifactsPrefix},
      Status: 'Enabled',
      Expiration: {Days: 30},
    },
    {
      ID: AGENT_LIFECYCLE_RULE_IDS[2],
      Filter: {Prefix: ''},
      Status: 'Enabled',
      NoncurrentVersionExpiration: {NoncurrentDays: 30},
    },
    {
      ID: AGENT_LIFECYCLE_RULE_IDS[3],
      Filter: {Prefix: ''},
      Status: 'Enabled',
      AbortIncompleteMultipartUpload: {DaysAfterInitiation: 7},
    },
  ]
}

function lifecycleRulesContainRule(rules: LifecycleRule[], expected: LifecycleRule): boolean {
  return rules.some(rule => JSON.stringify(normalizeJson(rule)) === JSON.stringify(normalizeJson(expected)))
}

async function readPublicAccessBlock(
  client: S3ClientLike,
  config: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<
  | {
      BlockPublicAcls?: boolean
      IgnorePublicAcls?: boolean
      BlockPublicPolicy?: boolean
      RestrictPublicBuckets?: boolean
    }
  | undefined
> {
  try {
    const response = await client.send(
      new GetPublicAccessBlockCommand({
        Bucket: config.bucket,
        ExpectedBucketOwner: config.expectedBucketOwner,
      }),
    )
    return response.PublicAccessBlockConfiguration
  } catch (error: unknown) {
    if (isMissingPublicAccessBlock(error)) return undefined
    throw redactAwsError(error, secrets)
  }
}

async function readBucketVersioning(
  client: S3ClientLike,
  config: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<string | undefined> {
  try {
    const response = await client.send(
      new GetBucketVersioningCommand({
        Bucket: config.bucket,
        ExpectedBucketOwner: config.expectedBucketOwner,
      }),
    )
    return response.Status
  } catch (error: unknown) {
    throw redactAwsError(error, secrets)
  }
}

async function readBucketEncryption(
  client: S3ClientLike,
  config: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<string[]> {
  try {
    const response = await client.send(
      new GetBucketEncryptionCommand({
        Bucket: config.bucket,
        ExpectedBucketOwner: config.expectedBucketOwner,
      }),
    )
    const algorithms: unknown[] = (response.ServerSideEncryptionConfiguration?.Rules ?? []).map(
      rule => rule.ApplyServerSideEncryptionByDefault?.SSEAlgorithm,
    )
    return algorithms.filter((algorithm): algorithm is string => typeof algorithm === 'string')
  } catch (error: unknown) {
    if (isMissingEncryption(error)) return []
    throw redactAwsError(error, secrets)
  }
}

async function readBucketPolicy(
  client: S3ClientLike,
  config: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<string | undefined> {
  try {
    const response = await client.send(
      new GetBucketPolicyCommand({
        Bucket: config.bucket,
        ExpectedBucketOwner: config.expectedBucketOwner,
      }),
    )
    return response.Policy
  } catch (error: unknown) {
    if (isMissingPolicy(error)) return undefined
    throw redactAwsError(error, secrets)
  }
}

async function readBucketLifecycle(
  client: S3ClientLike,
  config: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<LifecycleRule[]> {
  try {
    const response = await client.send(
      new GetBucketLifecycleConfigurationCommand({
        Bucket: config.bucket,
        ExpectedBucketOwner: config.expectedBucketOwner,
      }),
    )
    return response.Rules ?? []
  } catch (error: unknown) {
    if (isMissingLifecycle(error)) return []
    throw redactAwsError(error, secrets)
  }
}

function warnAndHalt(resource: string, message: string, options: AgentBucketProvisionOptions): never {
  const warning = `S3 bucket ${resource} managed drift detected: ${message}. Refusing to mutate; re-run with --force to apply the canonical state.`
  ;(options.log ?? (line => console.warn(line)))(warning)
  throw new Error(warning)
}

/**
 * Ensures the dedicated action-state bucket and its security controls.
 *
 * Owner and region are checked before any mutation. Managed controls converge
 * only from an absent state or with force; foreign/shared bucket ownership and
 * region mismatches always fail closed.
 */
export async function ensureAgentStateBucket(
  client: S3ClientLike,
  config: AgentBucketConfig,
  options: AgentBucketProvisionOptions = {},
): Promise<AgentBucketProvisionResult> {
  const secrets = options.redactionSecrets ?? []
  const prefixes = resolveBucketPrefixes(config)
  const existing = await headAgentBucket(client, config, secrets)
  let bucketRegion = existing.bucketRegion
  let changed = false

  if (!existing.exists) {
    try {
      await client.send(
        new CreateBucketCommand({
          Bucket: config.bucket,
          ...(config.region === 'us-east-1'
            ? {}
            : {
                CreateBucketConfiguration: {
                  LocationConstraint: config.region as BucketLocationConstraint,
                },
              }),
        }),
      )
      changed = true
    } catch (error: unknown) {
      if (!isBucketAlreadyOwnedByThisAccount(error)) throw redactAwsError(error, secrets)
    }

    const createdReadback = await headAgentBucket(client, config, secrets)
    if (!createdReadback.exists) {
      throw new Error(`S3 bucket ${config.bucket} was created but could not be verified by readback`)
    }
    bucketRegion = createdReadback.bucketRegion
  }

  const publicAccessBlock = await readPublicAccessBlock(client, config, secrets)
  const publicAccessBlockCurrent =
    publicAccessBlock?.BlockPublicAcls === true &&
    publicAccessBlock.IgnorePublicAcls === true &&
    publicAccessBlock.BlockPublicPolicy === true &&
    publicAccessBlock.RestrictPublicBuckets === true
  if (!publicAccessBlockCurrent) {
    if (publicAccessBlock !== undefined && !options.force) {
      warnAndHalt(config.bucket, 'public-access-block is not all true', options)
    }
    try {
      await client.send(
        new PutPublicAccessBlockCommand({
          Bucket: config.bucket,
          ExpectedBucketOwner: config.expectedBucketOwner,
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        }),
      )
      changed = true
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    const publicAccessBlockReadback = await readPublicAccessBlock(client, config, secrets)
    if (
      publicAccessBlockReadback?.BlockPublicAcls !== true ||
      publicAccessBlockReadback.IgnorePublicAcls !== true ||
      publicAccessBlockReadback.BlockPublicPolicy !== true ||
      publicAccessBlockReadback.RestrictPublicBuckets !== true
    ) {
      throw new Error(`S3 bucket ${config.bucket} public-access-block readback failed`)
    }
  }

  const versioningStatus = await readBucketVersioning(client, config, secrets)
  if (versioningStatus !== 'Enabled') {
    if (versioningStatus !== undefined && !options.force) {
      warnAndHalt(config.bucket, `versioning status is ${versioningStatus}`, options)
    }
    try {
      await client.send(
        new PutBucketVersioningCommand({
          Bucket: config.bucket,
          ExpectedBucketOwner: config.expectedBucketOwner,
          VersioningConfiguration: {Status: 'Enabled'},
        }),
      )
      changed = true
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    if ((await readBucketVersioning(client, config, secrets)) !== 'Enabled') {
      throw new Error(`S3 bucket ${config.bucket} versioning readback failed`)
    }
  }

  const encryptionAlgorithms = await readBucketEncryption(client, config, secrets)
  const encryptionCurrent = encryptionAlgorithms.length === 1 && encryptionAlgorithms[0] === 'AES256'
  if (!encryptionCurrent) {
    if (encryptionAlgorithms.length > 0 && !options.force) {
      warnAndHalt(
        config.bucket,
        `default encryption is ${encryptionAlgorithms.join(', ')}, expected only AES256`,
        options,
      )
    }
    try {
      await client.send(
        new PutBucketEncryptionCommand({
          Bucket: config.bucket,
          ExpectedBucketOwner: config.expectedBucketOwner,
          ServerSideEncryptionConfiguration: {
            Rules: [{ApplyServerSideEncryptionByDefault: {SSEAlgorithm: 'AES256'}}],
          },
        }),
      )
      changed = true
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    const encryptionReadback = await readBucketEncryption(client, config, secrets)
    if (encryptionReadback.length !== 1 || encryptionReadback[0] !== 'AES256') {
      throw new Error(`S3 bucket ${config.bucket} SSE-S3 readback failed: expected AES256`)
    }
  }

  const expectedPolicy = buildTlsOnlyBucketPolicy(config.bucket)
  const currentPolicy = await readBucketPolicy(client, config, secrets)
  if (!policiesEqual(currentPolicy, expectedPolicy)) {
    if (currentPolicy !== undefined && !options.force) {
      warnAndHalt(config.bucket, 'bucket policy is not the canonical TLS-only deny policy', options)
    }
    try {
      await client.send(
        new PutBucketPolicyCommand({
          Bucket: config.bucket,
          ExpectedBucketOwner: config.expectedBucketOwner,
          Policy: JSON.stringify(expectedPolicy),
        }),
      )
      changed = true
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    const policyReadback = await readBucketPolicy(client, config, secrets)
    if (!policiesEqual(policyReadback, expectedPolicy)) {
      throw new Error(`S3 bucket ${config.bucket} TLS-only policy readback failed`)
    }
  }

  const desiredLifecycleRules = buildAgentLifecycleRules(prefixes)
  const existingLifecycleRules = await readBucketLifecycle(client, config, secrets)
  const ownedLifecycleRules = existingLifecycleRules.filter(rule =>
    AGENT_LIFECYCLE_RULE_IDS.includes(rule.ID as (typeof AGENT_LIFECYCLE_RULE_IDS)[number]),
  )
  const lifecycleNeedsMutation = desiredLifecycleRules.some(
    desired =>
      ownedLifecycleRules.filter(rule => rule.ID === desired.ID).length !== 1 ||
      !isCanonicalAgentLifecycleRule(
        ownedLifecycleRules.find(rule => rule.ID === desired.ID),
        prefixes,
      ),
  )

  if (lifecycleNeedsMutation) {
    const hasManagedLifecycleDrift = ownedLifecycleRules.some(rule => {
      const canonical = desiredLifecycleRules.find(desired => desired.ID === rule.ID)
      return canonical !== undefined && !isCanonicalAgentLifecycleRule(rule, prefixes)
    })
    if (hasManagedLifecycleDrift && !options.force) {
      warnAndHalt(config.bucket, 'one or more owned lifecycle rules are not canonical', options)
    }

    const desiredWithForeignRules = [
      ...existingLifecycleRules.filter(
        rule => !AGENT_LIFECYCLE_RULE_IDS.includes(rule.ID as (typeof AGENT_LIFECYCLE_RULE_IDS)[number]),
      ),
      ...desiredLifecycleRules,
    ]
    try {
      await client.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: config.bucket,
          ExpectedBucketOwner: config.expectedBucketOwner,
          LifecycleConfiguration: {Rules: desiredWithForeignRules},
        }),
      )
      changed = true
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
  }

  const lifecycleReadback = await readBucketLifecycle(client, config, secrets)
  for (const desiredRule of desiredLifecycleRules) {
    const readbackRule = lifecycleReadback.find(rule => rule.ID === desiredRule.ID)
    if (!isCanonicalAgentLifecycleRule(readbackRule, prefixes)) {
      throw new Error(`S3 bucket ${config.bucket} lifecycle readback failed for ${desiredRule.ID}`)
    }
  }
  for (const foreignRule of existingLifecycleRules.filter(
    rule => !AGENT_LIFECYCLE_RULE_IDS.includes(rule.ID as (typeof AGENT_LIFECYCLE_RULE_IDS)[number]),
  )) {
    if (!lifecycleRulesContainRule(lifecycleReadback, foreignRule)) {
      throw new Error(`S3 bucket ${config.bucket} lifecycle readback dropped an unowned rule`)
    }
  }

  return {
    classification: existing.exists ? 'current' : 'absent',
    changed,
    bucket: config.bucket,
    bucketRegion,
    expectedBucketOwner: config.expectedBucketOwner,
    s3Prefix: prefixes.s3Prefix,
    sessionPrefix: prefixes.sessionPrefix,
  }
}

// ---------------------------------------------------------------------------
// Handoff manifest scaffolding
// ---------------------------------------------------------------------------

/** Creates the Unit 1 manifest scaffold; later units replace placeholders. */
export function createHandoffManifest(oidcProviderArn: string): AgentHandoffManifest {
  return {
    owner: '',
    repo: '',
    repository_id: '',
    repository_owner_id: '',
    bucket: '',
    bucket_region: '',
    expected_bucket_owner: '',
    s3_prefix: '',
    session_prefix: '',
    lock_key: '',
    role_name: '',
    role_arn: '',
    policy_name: '',
    action_ref_verified: false,
    key_layout_version: '',
    oidc_provider_arn: oidcProviderArn,
  }
}

/** Emits one compact JSON handoff manifest line to stdout. */
export function printManifest(
  manifest: AgentHandoffManifest,
  printLine: (line: string) => void = line => console.log(line),
): void {
  printLine(JSON.stringify(manifest))
}

// ---------------------------------------------------------------------------
// OIDC provider discovery and convergence
// ---------------------------------------------------------------------------

function canonicalizeGitHubOidcProviderReadbackUrl(url: string): string {
  if (url === GITHUB_OIDC_PROVIDER_URL || url === GITHUB_OIDC_PROVIDER_READBACK_HOST) {
    return GITHUB_OIDC_PROVIDER_URL
  }
  return url
}

async function readOidcProvider(
  client: IAMClientLike,
  providerArn: string,
  secrets: RedactionSecret[],
): Promise<OidcProviderDetails> {
  try {
    const response = await client.send(new GetOpenIDConnectProviderCommand({OpenIDConnectProviderArn: providerArn}))

    if (!response.Url) {
      throw new Error(`IAM OIDC provider ${providerArn} readback did not include a URL`)
    }

    return {
      providerArn,
      url: canonicalizeGitHubOidcProviderReadbackUrl(response.Url),
      clientIds: response.ClientIDList ?? [],
      thumbprints: response.ThumbprintList ?? [],
    }
  } catch (error: unknown) {
    throw redactAwsError(error, secrets)
  }
}

async function discoverCanonicalProvider(
  client: IAMClientLike,
  secrets: RedactionSecret[],
): Promise<OidcProviderDetails | undefined> {
  let providerArns: string[]
  try {
    const response = await client.send(new ListOpenIDConnectProvidersCommand({}))
    providerArns = (response.OpenIDConnectProviderList ?? []).map(provider => {
      if (!provider.Arn) {
        throw new Error('IAM returned an OpenID Connect provider without an ARN; refusing to continue')
      }
      return provider.Arn
    })
  } catch (error: unknown) {
    throw redactAwsError(error, secrets)
  }

  const providers = await Promise.all(providerArns.map(providerArn => readOidcProvider(client, providerArn, secrets)))
  const canonical = providers.filter(provider => provider.url === GITHUB_OIDC_PROVIDER_URL)
  const canonicalArnPath = '/token.actions.githubusercontent.com'
  const driftedCanonicalArns = providers.filter(
    provider => provider.providerArn.endsWith(canonicalArnPath) && provider.url !== GITHUB_OIDC_PROVIDER_URL,
  )

  if (driftedCanonicalArns.length > 0) {
    throw new Error(
      `IAM OIDC provider ${driftedCanonicalArns[0]?.providerArn ?? 'unknown'} URL drifted; refusing to recreate a shared provider`,
    )
  }

  if (canonical.length > 1) {
    throw new Error(
      `Found multiple GitHub OIDC providers for ${GITHUB_OIDC_PROVIDER_URL}; refusing to choose between shared resources`,
    )
  }

  return canonical[0]
}

// Exact set membership over the OIDC client-ID list. Using Set.has (not
// Array.includes) keeps the audience match an exact-equality check that CodeQL
// does not misread as URL substring sanitization on the host-shaped constant.
function hasAudience(clientIds: string[], audience: string): boolean {
  return new Set(clientIds).has(audience)
}

function assertCanonicalUrl(provider: OidcProviderDetails): void {
  if (provider.url !== GITHUB_OIDC_PROVIDER_URL) {
    throw new Error(
      `IAM OIDC provider ${provider.providerArn} URL drifted to ${provider.url}; expected ${GITHUB_OIDC_PROVIDER_URL}`,
    )
  }
}

function assertCanonicalProvider(provider: OidcProviderDetails): void {
  assertCanonicalUrl(provider)
  if (!hasAudience(provider.clientIds, GITHUB_OIDC_AUDIENCE)) {
    throw new Error(
      `IAM OIDC provider ${provider.providerArn} readback is missing the ${GITHUB_OIDC_AUDIENCE} audience`,
    )
  }
}

async function convergeExistingProvider(
  client: IAMClientLike,
  provider: OidcProviderDetails,
  secrets: RedactionSecret[],
): Promise<OidcProviderProvisionResult> {
  // Discovery already selected the canonical URL. Keeping this explicit makes
  // the read/compare boundary visible and prevents future normalization.
  assertCanonicalUrl(provider)

  let changed = false
  if (!hasAudience(provider.clientIds, GITHUB_OIDC_AUDIENCE)) {
    try {
      await client.send(
        new AddClientIDToOpenIDConnectProviderCommand({
          OpenIDConnectProviderArn: provider.providerArn,
          ClientID: GITHUB_OIDC_AUDIENCE,
        }),
      )
      changed = true
    } catch (error: unknown) {
      if (!isEntityAlreadyExistsError(error)) throw redactAwsError(error, secrets)
    }
  }

  const readback = await readOidcProvider(client, provider.providerArn, secrets)
  assertCanonicalProvider(readback)

  return {
    classification: 'current',
    changed,
    providerArn: provider.providerArn,
  }
}

/**
 * Ensures the shared GitHub OIDC provider exists without destructive changes.
 * Thumbprints and existing audiences are read-only; the sole mutation is an
 * append-only sts.amazonaws.com audience addition.
 */
export async function ensureGitHubOidcProvider(
  client: IAMClientLike,
  secrets: RedactionSecret[] = [],
): Promise<OidcProviderProvisionResult> {
  const existing = await discoverCanonicalProvider(client, secrets)
  if (existing) return convergeExistingProvider(client, existing, secrets)

  let providerArn: string | undefined
  try {
    const response = await client.send(
      new CreateOpenIDConnectProviderCommand({
        Url: GITHUB_OIDC_PROVIDER_URL,
        ClientIDList: [GITHUB_OIDC_AUDIENCE],
      }),
    )
    providerArn = response.OpenIDConnectProviderArn
    if (!providerArn) {
      throw new Error('IAM did not return an ARN after creating the GitHub OIDC provider')
    }
  } catch (error: unknown) {
    if (!isEntityAlreadyExistsError(error)) throw redactAwsError(error, secrets)

    // A concurrent operator may have created the provider after discovery. Do
    // not guess an ARN from the error: re-list and require the same canonical,
    // unambiguous shared-resource contract.
    const raced = await discoverCanonicalProvider(client, secrets)
    if (!raced) {
      throw new Error(
        `IAM reported an existing GitHub OIDC provider, but no canonical provider was returned by readback`,
      )
    }
    return convergeExistingProvider(client, raced, secrets)
  }

  const readback = await readOidcProvider(client, providerArn, secrets)
  assertCanonicalProvider(readback)

  return {
    classification: 'absent',
    changed: true,
    providerArn,
  }
}

// ---------------------------------------------------------------------------
// Per-repository role and trust-policy convergence
// ---------------------------------------------------------------------------

const IAM_ROLE_NAME_MAX_LENGTH = 64
const IAM_ROLE_READBACK_MAX_ATTEMPTS = 5
const IAM_ROLE_READBACK_DELAY_MS = 25

interface RoleTagReadback {
  Key?: string
  Value?: string
}

interface IamRoleReadback {
  Arn?: string
  RoleName?: string
  AssumeRolePolicyDocument?: string | Record<string, unknown>
  MaxSessionDuration?: number
  Tags?: RoleTagReadback[]
}

interface RoleState {
  foreignDrift: string[]
  managedDrift: string[]
}

const GITHUB_OWNER_SEGMENT = /^[A-Z0-9](?:[\w.-]*[A-Z0-9])?$/i
/** GitHub repository names may start with a dot (`.github`) but are never `.` or `..`. */
const GITHUB_REPO_NAME = /^[\w.-]{1,100}$/
const GITHUB_REPO_NAME_RESERVED: ReadonlySet<string> = new Set(['.', '..'])

const WORKFLOW_NAME_MAX_LENGTH = 100

/**
 * The one rule for a workflow name, whether it came from `--workflow-name`, `AGENT_WORKFLOW_NAME` or a built config.
 * The `workflow` OIDC claim is the workflow's display name (`name:` in the file, e.g. `Fro Bot`) and the trust
 * policy matches it exactly, so it must not contain `*` or `?`, which would read as wildcards. Spaces are
 * allowed; control, format, line-break and non-ASCII space characters, a leading `-`, and leading or trailing
 * spaces are not. Returns why the name is unusable, or undefined when it is fine.
 */
export function workflowNameProblem(value: string): string | undefined {
  if (value.length === 0) return 'must not be empty'
  if (value.length > WORKFLOW_NAME_MAX_LENGTH) return `must be at most ${WORKFLOW_NAME_MAX_LENGTH} characters`
  if (value.includes('*') || value.includes('?')) return 'must not contain wildcard characters (* or ?)'
  if (value.startsWith('-')) return "must not start with '-'"
  if (value !== value.trim()) return 'must not start or end with a space'
  if (/[\p{C}\p{Z}]/u.test(value.replaceAll(' ', ''))) {
    return 'must be printable: no control, line-break or non-ASCII space characters'
  }
  return undefined
}

function validateRepositoryConfig(repository: AgentRepositoryConfig): void {
  if (!GITHUB_OWNER_SEGMENT.test(repository.owner)) {
    throw new Error('Agent repository owner must be a single GitHub path segment without wildcard characters')
  }
  if (!GITHUB_REPO_NAME.test(repository.repo) || GITHUB_REPO_NAME_RESERVED.has(repository.repo)) {
    throw new Error('Agent repository repo must be a single GitHub path segment without wildcard characters')
  }

  for (const [label, value] of [
    ['repository_id', repository.repositoryId],
    ['repository_owner_id', repository.repositoryOwnerId],
  ] as const) {
    if (!/^\d+$/.test(value)) {
      throw new Error(`Agent repository ${label} must contain only decimal digits`)
    }
  }

  const workflowProblem = workflowNameProblem(repository.workflow)
  if (workflowProblem !== undefined) throw new Error(`Agent workflow name ${workflowProblem}`)
}

function sanitizeIamRoleSegment(value: string): string {
  return value.replaceAll(/[^\w+=,.@-]/g, '-')
}

function stableRoleNameDigest(value: string): string {
  let first = 2166136261
  let second = 2654435769
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    first = Math.imul(first ^ codePoint, 16777619)
    second = Math.imul(second ^ codePoint, 2246822519)
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`.slice(0, 12)
}

/** Builds a stable IAM-safe role name, hashing only when GitHub names exceed IAM's limit. */
export function buildAgentRoleName(owner: string, repo: string): string {
  const ownerSegment = sanitizeIamRoleSegment(owner)
  const repoSegment = sanitizeIamRoleSegment(repo)
  if (ownerSegment.length === 0 || repoSegment.length === 0) {
    throw new Error('Agent role names require non-empty owner and repository segments')
  }

  const base = `fro-bot-agent-storage-${ownerSegment}-${repoSegment}`
  if (base.length <= IAM_ROLE_NAME_MAX_LENGTH) return base

  const digest = stableRoleNameDigest(`${owner}/${repo}`)
  return `${base.slice(0, IAM_ROLE_NAME_MAX_LENGTH - digest.length - 1)}-${digest}`
}

/**
 * Builds the only supported GitHub OIDC subjects for a storage role.
 * The array is intentionally exact: no wildcard subject is ever constructed.
 */
export function buildGitHubOidcTrustPolicy(
  repository: AgentRepositoryConfig,
  oidcProviderArn: string,
): Record<string, unknown> {
  validateRepositoryConfig(repository)
  if (oidcProviderArn.trim().length === 0) throw new Error('GitHub OIDC provider ARN is required')

  const legacySubject = `repo:${repository.owner}/${repository.repo}:environment:${AGENT_STORAGE_ENVIRONMENT}`
  const immutableSubject = `repo:${repository.owner}@${repository.repositoryOwnerId}/${repository.repo}@${repository.repositoryId}:environment:${AGENT_STORAGE_ENVIRONMENT}`
  const subjects = [legacySubject, immutableSubject]

  if (subjects.some(subject => subject.includes('*') || subject.includes('?'))) {
    throw new Error('Agent trust policy subjects must never contain wildcard characters')
  }

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: {Federated: oidcProviderArn},
        Action: 'sts:AssumeRoleWithWebIdentity',
        Condition: {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': GITHUB_OIDC_AUDIENCE,
            'token.actions.githubusercontent.com:sub': subjects,
            'token.actions.githubusercontent.com:repository_id': repository.repositoryId,
            'token.actions.githubusercontent.com:repository_owner_id': repository.repositoryOwnerId,
            'token.actions.githubusercontent.com:ref': 'refs/heads/main',
            // Defense-in-depth tripwire. The environment subject and numeric
            // repository/ref pins remain the load-bearing trust boundary.
            'token.actions.githubusercontent.com:workflow': repository.workflow,
          },
        },
      },
    ],
  }
}

function roleTags(repository: AgentRepositoryConfig): {Key: string; Value: string}[] {
  return [
    {Key: 'owner', Value: repository.owner},
    {Key: 'repo', Value: repository.repo},
    {Key: 'repository_id', Value: repository.repositoryId},
    {Key: 'repository_owner_id', Value: repository.repositoryOwnerId},
    {Key: 'managed-by', Value: AGENT_ROLE_MANAGED_BY},
  ]
}

function parseJsonDocument(document: unknown): unknown {
  if (typeof document !== 'string') return document
  try {
    return JSON.parse(document) as unknown
  } catch {
    try {
      return JSON.parse(decodeURIComponent(document)) as unknown
    } catch {
      return undefined
    }
  }
}

function jsonDocumentsEqual(actual: unknown, expected: Record<string, unknown>): boolean {
  return JSON.stringify(normalizeJson(parseJsonDocument(actual))) === JSON.stringify(normalizeJson(expected))
}

function tagsToMap(tags: RoleTagReadback[] | undefined): Map<string, string> {
  const result = new Map<string, string>()
  for (const tag of tags ?? []) {
    if (typeof tag.Key === 'string' && typeof tag.Value === 'string') result.set(tag.Key, tag.Value)
  }
  return result
}

function classifyRoleState(
  role: IamRoleReadback,
  roleName: string,
  repository: AgentRepositoryConfig,
  expectedTrustPolicy: Record<string, unknown>,
): RoleState {
  const foreignDrift: string[] = []
  const managedDrift: string[] = []

  if (role.RoleName !== undefined && role.RoleName !== roleName) foreignDrift.push('role name')

  const tags = tagsToMap(role.Tags)
  if (tags.get('managed-by') !== AGENT_ROLE_MANAGED_BY) {
    foreignDrift.push('managed-by tag')
  }

  for (const [key, expected] of [
    ['owner', repository.owner],
    ['repo', repository.repo],
    ['repository_id', repository.repositoryId],
    ['repository_owner_id', repository.repositoryOwnerId],
  ] as const) {
    const actual = tags.get(key)
    if (actual === undefined) managedDrift.push(`${key} tag`)
    else if (actual !== expected) foreignDrift.push(`${key} tag`)
  }

  if (!jsonDocumentsEqual(role.AssumeRolePolicyDocument, expectedTrustPolicy)) {
    managedDrift.push('trust policy')
  }
  if ((role.MaxSessionDuration ?? 0) < AGENT_ROLE_MAX_SESSION_DURATION) {
    managedDrift.push('max session duration')
  }

  return {foreignDrift, managedDrift}
}

function roleIsCanonical(
  role: IamRoleReadback,
  roleName: string,
  repository: AgentRepositoryConfig,
  expectedTrustPolicy: Record<string, unknown>,
): boolean {
  const state = classifyRoleState(role, roleName, repository, expectedTrustPolicy)
  return state.foreignDrift.length === 0 && state.managedDrift.length === 0
}

function roleArn(role: IamRoleReadback, roleName: string): string {
  if (!role.Arn) throw new Error(`IAM role ${roleName} readback did not include an ARN`)
  return role.Arn
}

async function readAgentRole(
  client: IAMClientLike,
  roleName: string,
  secrets: RedactionSecret[],
): Promise<IamRoleReadback | undefined> {
  try {
    const response = await client.send(new GetRoleCommand({RoleName: roleName}))
    const role = response.Role as IamRoleReadback | undefined
    if (!role) throw new Error(`IAM role ${roleName} readback did not include a role`)
    return role
  } catch (error: unknown) {
    if (isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) return undefined
    throw redactAwsError(error, secrets)
  }
}

async function readAgentRoleAfterMutation(
  client: IAMClientLike,
  roleName: string,
  secrets: RedactionSecret[],
  matches?: (role: IamRoleReadback) => boolean,
): Promise<IamRoleReadback> {
  let lastRole: IamRoleReadback | undefined
  for (let attempt = 0; attempt < IAM_ROLE_READBACK_MAX_ATTEMPTS; attempt += 1) {
    lastRole = await readAgentRole(client, roleName, secrets)
    if (lastRole !== undefined && (matches === undefined || matches(lastRole))) return lastRole
    if (attempt + 1 < IAM_ROLE_READBACK_MAX_ATTEMPTS) {
      await new Promise(resolve => setTimeout(resolve, IAM_ROLE_READBACK_DELAY_MS))
    }
  }

  throw new Error(
    `IAM role ${roleName} readback did not converge after ${IAM_ROLE_READBACK_MAX_ATTEMPTS} attempts${
      lastRole === undefined ? '' : ' to the requested state'
    }`,
  )
}

function warnAndHaltRole(roleName: string, message: string, options: AgentRoleProvisionOptions): never {
  const warning = `IAM role ${roleName} managed drift detected: ${message}. Refusing to mutate; re-run with --force to apply the canonical state.`
  ;(options.log ?? (line => console.warn(line)))(warning)
  throw new Error(warning)
}

function haltForeignRole(roleName: string, message: string, options: AgentRoleProvisionOptions): never {
  const warning = `IAM role ${roleName} foreign/shared drift detected: ${message}. Refusing to mutate, including with --force.`
  ;(options.log ?? (line => console.warn(line)))(warning)
  throw new Error(warning)
}

async function convergeExistingAgentRole(
  client: IAMClientLike,
  role: IamRoleReadback,
  roleName: string,
  repository: AgentRepositoryConfig,
  expectedTrustPolicy: Record<string, unknown>,
  desiredTags: {Key: string; Value: string}[],
  options: AgentRoleProvisionOptions,
): Promise<AgentRoleProvisionResult> {
  const secrets = options.redactionSecrets ?? []
  const state = classifyRoleState(role, roleName, repository, expectedTrustPolicy)
  if (state.foreignDrift.length > 0) haltForeignRole(roleName, state.foreignDrift.join(', '), options)
  if (state.managedDrift.length === 0) {
    return {
      classification: 'current',
      changed: false,
      roleName,
      roleArn: roleArn(role, roleName),
    }
  }
  if (!options.force) warnAndHaltRole(roleName, state.managedDrift.join(', '), options)

  let changed = false
  let current = role
  if (state.managedDrift.includes('trust policy')) {
    try {
      await client.send(
        new UpdateAssumeRolePolicyCommand({
          RoleName: roleName,
          PolicyDocument: JSON.stringify(expectedTrustPolicy),
        }),
      )
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    current = await readAgentRoleAfterMutation(client, roleName, secrets, candidate =>
      jsonDocumentsEqual(candidate.AssumeRolePolicyDocument, expectedTrustPolicy),
    )
    changed = true
  }

  if (state.managedDrift.includes('max session duration')) {
    try {
      await client.send(
        new UpdateRoleCommand({
          RoleName: roleName,
          MaxSessionDuration: AGENT_ROLE_MAX_SESSION_DURATION,
        }),
      )
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    current = await readAgentRoleAfterMutation(
      client,
      roleName,
      secrets,
      candidate => (candidate.MaxSessionDuration ?? 0) >= AGENT_ROLE_MAX_SESSION_DURATION,
    )
    changed = true
  }

  if (state.managedDrift.some(drift => drift.endsWith('tag'))) {
    try {
      await client.send(new TagRoleCommand({RoleName: roleName, Tags: desiredTags}))
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    current = await readAgentRoleAfterMutation(client, roleName, secrets, candidate =>
      roleIsCanonical(candidate, roleName, repository, expectedTrustPolicy),
    )
    changed = true
  }

  if (!roleIsCanonical(current, roleName, repository, expectedTrustPolicy)) {
    throw new Error(`IAM role ${roleName} readback failed to match the canonical trust and tag state`)
  }

  return {
    classification: 'managed-drift',
    changed,
    roleName,
    roleArn: roleArn(current, roleName),
  }
}

/** Ensures one repo-scoped IAM role with a pinned GitHub OIDC trust policy. */
export async function ensureAgentStorageRole(
  client: IAMClientLike,
  repository: AgentRepositoryConfig,
  oidcProviderArn: string,
  options: AgentRoleProvisionOptions = {},
): Promise<AgentRoleProvisionResult> {
  validateRepositoryConfig(repository)
  const roleName = buildAgentRoleName(repository.owner, repository.repo)
  const expectedTrustPolicy = buildGitHubOidcTrustPolicy(repository, oidcProviderArn)
  const desiredTags = roleTags(repository)
  const secrets = options.redactionSecrets ?? []
  const existing = await readAgentRole(client, roleName, secrets)

  if (existing !== undefined) {
    return convergeExistingAgentRole(client, existing, roleName, repository, expectedTrustPolicy, desiredTags, options)
  }

  try {
    await client.send(
      new CreateRoleCommand({
        RoleName: roleName,
        AssumeRolePolicyDocument: JSON.stringify(expectedTrustPolicy),
        MaxSessionDuration: AGENT_ROLE_MAX_SESSION_DURATION,
        Tags: desiredTags,
      }),
    )
  } catch (error: unknown) {
    if (!isEntityAlreadyExistsError(error)) throw redactAwsError(error, secrets)
    const raced = await readAgentRoleAfterMutation(client, roleName, secrets)
    return convergeExistingAgentRole(client, raced, roleName, repository, expectedTrustPolicy, desiredTags, options)
  }

  const created = await readAgentRoleAfterMutation(client, roleName, secrets, candidate =>
    roleIsCanonical(candidate, roleName, repository, expectedTrustPolicy),
  )
  return {
    classification: 'absent',
    changed: true,
    roleName,
    roleArn: roleArn(created, roleName),
  }
}

async function readAgentStoragePolicy(
  client: IAMClientLike,
  roleName: string,
  policyName: string,
  secrets: RedactionSecret[],
): Promise<unknown | undefined> {
  try {
    const response = await client.send(new GetRolePolicyCommand({RoleName: roleName, PolicyName: policyName}))
    if (response.PolicyDocument === undefined) {
      throw new Error(`IAM role ${roleName} inline policy ${policyName} readback did not include a policy document`)
    }
    return response.PolicyDocument
  } catch (error: unknown) {
    if (isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) return undefined
    throw redactAwsError(error, secrets)
  }
}

async function readAgentStoragePolicyAfterMutation(
  client: IAMClientLike,
  roleName: string,
  policyName: string,
  expectedPolicy: Record<string, unknown>,
  secrets: RedactionSecret[],
): Promise<void> {
  let lastPolicy: unknown
  for (let attempt = 0; attempt < IAM_ROLE_READBACK_MAX_ATTEMPTS; attempt += 1) {
    lastPolicy = await readAgentStoragePolicy(client, roleName, policyName, secrets)
    if (lastPolicy !== undefined && jsonDocumentsEqual(lastPolicy, expectedPolicy)) return
    if (attempt + 1 < IAM_ROLE_READBACK_MAX_ATTEMPTS) {
      await new Promise(resolve => setTimeout(resolve, IAM_ROLE_READBACK_DELAY_MS))
    }
  }
  throw new Error(
    `IAM role ${roleName} inline policy ${policyName} readback did not converge after ${IAM_ROLE_READBACK_MAX_ATTEMPTS} attempts`,
  )
}

function warnAndHaltStoragePolicy(
  roleName: string,
  policyName: string,
  message: string,
  options: AgentStoragePolicyProvisionOptions,
): never {
  const warning =
    `IAM role ${roleName} inline policy ${policyName} managed drift detected: ${message}. ` +
    'Refusing to mutate; re-run with --force to apply the canonical state.'
  ;(options.log ?? (line => console.warn(line)))(warning)
  throw new Error(warning)
}

/** Ensures the repo-scoped inline storage policy without widening its boundaries. */
export async function ensureAgentStoragePolicy(
  client: IAMClientLike,
  config: AgentStoragePolicyConfig,
  options: AgentStoragePolicyProvisionOptions = {},
): Promise<AgentStoragePolicyProvisionResult> {
  const built = buildAgentStoragePolicy(config)
  const secrets = options.redactionSecrets ?? []
  const current = await readAgentStoragePolicy(client, config.roleName, built.policyName, secrets)

  if (current !== undefined && jsonDocumentsEqual(current, built.document)) {
    return {
      classification: 'current',
      changed: false,
      policyName: built.policyName,
      keyLayoutVersion: built.keyLayoutVersion,
      sessionPrefix: built.layout.sessionPrefix,
      lockKey: built.layout.lockKey,
    }
  }

  if (current !== undefined && !options.force) {
    warnAndHaltStoragePolicy(config.roleName, built.policyName, 'policy document is not canonical', options)
  }

  try {
    await client.send(
      new PutRolePolicyCommand({
        RoleName: config.roleName,
        PolicyName: built.policyName,
        PolicyDocument: JSON.stringify(built.document),
      }),
    )
  } catch (error: unknown) {
    throw redactAwsError(error, secrets)
  }

  await readAgentStoragePolicyAfterMutation(client, config.roleName, built.policyName, built.document, secrets)

  return {
    classification: current === undefined ? 'absent' : 'managed-drift',
    changed: true,
    policyName: built.policyName,
    keyLayoutVersion: built.keyLayoutVersion,
    sessionPrefix: built.layout.sessionPrefix,
    lockKey: built.layout.lockKey,
  }
}

function actionFacingS3Prefix(prefix: string): string {
  const canonical = canonicalizeS3Prefix(prefix)
  return canonical.slice(0, -1)
}

interface AgentBucketPlanState {
  bucketRegion: string
  changes: string[]
}

async function readAgentBucketPlanState(
  client: S3ClientLike,
  config: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<AgentBucketPlanState> {
  const prefixes = resolveBucketPrefixes(config)
  const existing = await headAgentBucket(client, config, secrets)
  if (!existing.exists) {
    return {
      bucketRegion: config.region,
      changes: [`create S3 bucket ${config.bucket}`, 'apply bucket security controls and lifecycle rules'],
    }
  }

  const changes: string[] = []
  const publicAccessBlock = await readPublicAccessBlock(client, config, secrets)
  if (
    publicAccessBlock?.BlockPublicAcls !== true ||
    publicAccessBlock.IgnorePublicAcls !== true ||
    publicAccessBlock.BlockPublicPolicy !== true ||
    publicAccessBlock.RestrictPublicBuckets !== true
  ) {
    changes.push('converge S3 public-access-block')
  }
  if ((await readBucketVersioning(client, config, secrets)) !== 'Enabled') {
    changes.push('enable S3 bucket versioning')
  }
  if (!(await readBucketEncryption(client, config, secrets)).includes('AES256')) {
    changes.push('converge S3 AES256 encryption')
  }
  if (!policiesEqual(await readBucketPolicy(client, config, secrets), buildTlsOnlyBucketPolicy(config.bucket))) {
    changes.push('converge the S3 TLS-only bucket policy')
  }
  const lifecycleRules = await readBucketLifecycle(client, config, secrets)
  for (const desiredRule of buildAgentLifecycleRules(prefixes)) {
    if (!lifecycleRulesContainRule(lifecycleRules, desiredRule)) {
      changes.push(`converge lifecycle rule ${String(desiredRule.ID)}`)
    }
  }

  return {bucketRegion: existing.bucketRegion, changes}
}

async function planProvisioning(options: {
  client: IAMClientLike
  s3Client: S3ClientLike
  repository: AgentRepositoryConfig
  bucketConfig: AgentBucketConfig
  secrets: RedactionSecret[]
  log: (message: string) => void
}): Promise<AgentHandoffManifest> {
  const {client, s3Client, repository, bucketConfig, secrets, log} = options
  const provider = await discoverCanonicalProvider(client, secrets)
  if (!provider) {
    log('Plan: would create the shared GitHub OIDC provider.')
  } else if (hasAudience(provider.clientIds, GITHUB_OIDC_AUDIENCE)) {
    log(`Plan: GitHub OIDC provider is current (${provider.providerArn}).`)
  } else {
    log('Plan: would add sts.amazonaws.com to the shared GitHub OIDC provider.')
  }

  const bucketState = await readAgentBucketPlanState(s3Client, bucketConfig, secrets)
  for (const change of bucketState.changes) log(`Plan: would ${change}.`)
  if (bucketState.changes.length === 0) log(`Plan: S3 bucket ${bucketConfig.bucket} is current.`)

  const roleName = buildAgentRoleName(repository.owner, repository.repo)
  const expectedTrustPolicy = buildGitHubOidcTrustPolicy(repository, provider?.providerArn ?? 'planned-provider-arn')
  const role = await readAgentRole(client, roleName, secrets)
  if (role) {
    const roleState = classifyRoleState(role, roleName, repository, expectedTrustPolicy)
    if (roleState.foreignDrift.length > 0) {
      log(
        `Plan: IAM role ${roleName} has foreign drift (${roleState.foreignDrift.join(', ')}); no mutation would be attempted.`,
      )
    } else if (roleState.managedDrift.length > 0) {
      log(`Plan: would converge IAM role ${roleName} (${roleState.managedDrift.join(', ')}).`)
    } else {
      log(`Plan: IAM role ${roleName} is current.`)
    }
  } else {
    log(`Plan: would create IAM role ${roleName}.`)
  }

  const policyConfig: AgentStoragePolicyConfig = {
    roleName,
    bucket: bucketConfig.bucket,
    owner: repository.owner,
    repo: repository.repo,
    s3Prefix: bucketConfig.s3Prefix,
  }
  const builtPolicy = buildAgentStoragePolicy(policyConfig)
  const currentPolicy = await readAgentStoragePolicy(client, roleName, builtPolicy.policyName, secrets)
  if (currentPolicy === undefined) {
    log(`Plan: would attach IAM inline policy ${builtPolicy.policyName}.`)
  } else if (jsonDocumentsEqual(currentPolicy, builtPolicy.document)) {
    log(`Plan: IAM inline policy ${builtPolicy.policyName} is current.`)
  } else {
    log(`Plan: would converge IAM inline policy ${builtPolicy.policyName}.`)
  }

  const manifest = createHandoffManifest(provider?.providerArn ?? '')
  manifest.owner = repository.owner
  manifest.repo = repository.repo
  manifest.repository_id = repository.repositoryId
  manifest.repository_owner_id = repository.repositoryOwnerId
  manifest.bucket = bucketConfig.bucket
  manifest.bucket_region = bucketState.bucketRegion
  manifest.expected_bucket_owner = bucketConfig.expectedBucketOwner
  manifest.s3_prefix = actionFacingS3Prefix(bucketConfig.s3Prefix)
  manifest.session_prefix = builtPolicy.layout.sessionPrefix
  manifest.lock_key = builtPolicy.layout.lockKey
  manifest.role_name = roleName
  manifest.role_arn = role?.Arn ?? ''
  manifest.policy_name = builtPolicy.policyName
  manifest.action_ref_verified = true
  manifest.key_layout_version = builtPolicy.keyLayoutVersion
  log('Plan: no AWS mutations were issued.')
  printManifest(manifest, log)
  return manifest
}

// ---------------------------------------------------------------------------
// Per-repository teardown
// ---------------------------------------------------------------------------

function teardownLog(options: {log?: (message: string) => void}, message: string): void {
  ;(options.log ?? (line => console.log(line)))(message)
}

interface ValidatedTeardownManifest {
  manifest: AgentHandoffManifest
  roleName: string
  policyName: string
  bucketConfig: AgentBucketConfig
  layout: AgentKeyLayout
}

function validateTeardownManifest(manifest: unknown, repository: AgentRepositoryConfig): ValidatedTeardownManifest {
  validateRepositoryConfig(repository)

  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new Error('Teardown manifest must be a JSON object; refusing to mutate.')
  }
  const candidate = manifest as Record<string, unknown>

  type RequiredStringField =
    | 'owner'
    | 'repo'
    | 'repository_id'
    | 'repository_owner_id'
    | 'bucket'
    | 'bucket_region'
    | 'expected_bucket_owner'
    | 's3_prefix'
    | 'session_prefix'
    | 'lock_key'
    | 'role_name'
    | 'role_arn'
    | 'policy_name'
    | 'key_layout_version'
    | 'oidc_provider_arn'
  const requiredString = (field: RequiredStringField): string => {
    const value = candidate[field]
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Teardown manifest field ${field} is missing or invalid; refusing to mutate.`)
    }
    return value
  }
  const typedManifest: AgentHandoffManifest = {
    owner: requiredString('owner'),
    repo: requiredString('repo'),
    repository_id: requiredString('repository_id'),
    repository_owner_id: requiredString('repository_owner_id'),
    bucket: requiredString('bucket'),
    bucket_region: requiredString('bucket_region'),
    expected_bucket_owner: requiredString('expected_bucket_owner'),
    s3_prefix: requiredString('s3_prefix'),
    session_prefix: requiredString('session_prefix'),
    lock_key: requiredString('lock_key'),
    role_name: requiredString('role_name'),
    role_arn: requiredString('role_arn'),
    policy_name: requiredString('policy_name'),
    action_ref_verified: candidate.action_ref_verified === true,
    key_layout_version: requiredString('key_layout_version'),
    oidc_provider_arn: requiredString('oidc_provider_arn'),
  }

  if (typedManifest.action_ref_verified !== true) {
    throw new Error('Teardown manifest action layout was not verified; refusing to mutate.')
  }

  const expectedRoleName = buildAgentRoleName(repository.owner, repository.repo)
  if (typedManifest.owner !== repository.owner || typedManifest.repo !== repository.repo) {
    throw new Error('Teardown manifest repository identity does not match the target repository; refusing to mutate.')
  }
  if (
    typedManifest.repository_id !== repository.repositoryId ||
    typedManifest.repository_owner_id !== repository.repositoryOwnerId
  ) {
    throw new Error('Teardown manifest repository IDs do not match the target repository; refusing to mutate.')
  }
  if (typedManifest.role_name !== expectedRoleName || typedManifest.policy_name !== expectedRoleName) {
    throw new Error('Teardown manifest role or policy name does not match the target repository; refusing to mutate.')
  }
  if (typedManifest.role_arn !== `arn:aws:iam::${typedManifest.expected_bucket_owner}:role/${expectedRoleName}`) {
    throw new Error('Teardown manifest role ARN does not match the target repository; refusing to mutate.')
  }

  assertKnownKeyLayout(typedManifest.key_layout_version)
  const layout = buildAgentKeyLayout(repository.owner, repository.repo, typedManifest.s3_prefix)
  if (layout.sessionPrefix !== typedManifest.session_prefix || layout.lockKey !== typedManifest.lock_key) {
    throw new Error('Teardown manifest S3 key layout does not match the target repository; refusing to mutate.')
  }

  return {
    manifest: typedManifest,
    roleName: expectedRoleName,
    policyName: expectedRoleName,
    bucketConfig: {
      bucket: typedManifest.bucket,
      region: typedManifest.bucket_region,
      expectedBucketOwner: typedManifest.expected_bucket_owner,
      s3Prefix: typedManifest.s3_prefix,
      sessionPrefix: typedManifest.session_prefix,
    },
    layout,
  }
}

function assertTeardownRoleIdentity(
  role: IamRoleReadback,
  roleName: string,
  repository: AgentRepositoryConfig,
  providerArn: string,
  expectedRoleArn: string,
): void {
  const expectedTrustPolicy = buildGitHubOidcTrustPolicy(repository, providerArn)
  const state = classifyRoleState(role, roleName, repository, expectedTrustPolicy)
  if (state.foreignDrift.length > 0 || state.managedDrift.length > 0) {
    throw new Error(
      `IAM role ${roleName} identity/trust does not match ${repository.owner}/${repository.repo}; refusing teardown. ${[
        ...state.foreignDrift,
        ...state.managedDrift,
      ].join(', ')}`,
    )
  }
  if (roleArn(role, roleName) !== expectedRoleArn) {
    throw new Error(`IAM role ${roleName} ARN does not match the teardown manifest; refusing teardown.`)
  }
}

async function verifyTeardownSharedResources(
  client: IAMClientLike,
  s3Client: S3ClientLike,
  manifest: AgentHandoffManifest,
  bucketConfig: AgentBucketConfig,
  secrets: RedactionSecret[],
): Promise<void> {
  const provider = await readOidcProvider(client, manifest.oidc_provider_arn, secrets)
  assertCanonicalProvider(provider)

  const bucket = await headAgentBucket(s3Client, bucketConfig, secrets)
  if (!bucket.exists || bucket.bucketRegion !== manifest.bucket_region) {
    throw new Error(
      `Shared S3 bucket ${manifest.bucket} is absent or mislocated; refusing repo teardown because shared resources must be preserved.`,
    )
  }
}

async function deleteTeardownState(
  s3Client: S3ClientLike,
  manifest: Pick<AgentHandoffManifest, 'bucket' | 'expected_bucket_owner'>,
  lockKeys: readonly string[],
  sessionPrefix: string,
  purgeState: boolean,
  secrets: RedactionSecret[],
): Promise<{lockDeleted: boolean; sessionObjectsPurged: boolean; statePurgeImpossible: boolean; errors: string[]}> {
  let lockDeleted = false
  let sessionObjectsPurged = false
  let statePurgeImpossible = false
  const errors: string[] = []

  lockDeleted = true
  for (const lockKey of lockKeys) {
    try {
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: manifest.bucket,
          Key: lockKey,
          ExpectedBucketOwner: manifest.expected_bucket_owner,
        }),
      )
    } catch (error: unknown) {
      lockDeleted = false
      statePurgeImpossible = true
      errors.push(`lock deletion failed for ${lockKey}: ${redactAwsError(error, secrets).message}`)
    }
  }

  if (!purgeState) return {lockDeleted, sessionObjectsPurged, statePurgeImpossible, errors}

  try {
    const objects: {Key: string; VersionId?: string}[] = []
    let keyMarker: string | undefined
    let versionIdMarker: string | undefined
    do {
      const response = await s3Client.send(
        new ListObjectVersionsCommand({
          Bucket: manifest.bucket,
          Prefix: sessionPrefix,
          ExpectedBucketOwner: manifest.expected_bucket_owner,
          ...(keyMarker ? {KeyMarker: keyMarker} : {}),
          ...(versionIdMarker ? {VersionIdMarker: versionIdMarker} : {}),
        }),
      )
      objects.push(
        ...[...(response.Versions ?? []), ...(response.DeleteMarkers ?? [])]
          .filter(
            (entry): entry is {Key: string; VersionId?: string} =>
              typeof entry.Key === 'string' && entry.Key.startsWith(sessionPrefix),
          )
          .map(entry => ({Key: entry.Key, ...(entry.VersionId ? {VersionId: entry.VersionId} : {})})),
      )
      keyMarker = response.IsTruncated ? response.NextKeyMarker : undefined
      versionIdMarker = response.IsTruncated ? response.NextVersionIdMarker : undefined
    } while (keyMarker || versionIdMarker)

    for (let offset = 0; offset < objects.length; offset += 1000) {
      const deleteResponse = await s3Client.send(
        new DeleteObjectsCommand({
          Bucket: manifest.bucket,
          ExpectedBucketOwner: manifest.expected_bucket_owner,
          Delete: {Objects: objects.slice(offset, offset + 1000)},
        }),
      )
      if (deleteResponse.Errors && deleteResponse.Errors.length > 0) {
        throw new Error(`session object deletion returned ${deleteResponse.Errors.length} object errors`)
      }
    }
    sessionObjectsPurged = true
  } catch (error: unknown) {
    statePurgeImpossible = true
    errors.push(`session purge failed under ${sessionPrefix}: ${redactAwsError(error, secrets).message}`)
  }

  return {lockDeleted, sessionObjectsPurged, statePurgeImpossible, errors}
}

/**
 * Removes one repository's inline policy, role, lock, and optionally session
 * objects. The shared bucket and GitHub OIDC provider are read-only resources
 * here: their presence is verified before and after the scoped cleanup.
 */
const EMPTY_TEARDOWN_STATE = {
  lockDeleted: false,
  sessionObjectsPurged: false,
  statePurgeImpossible: false,
  errors: [] as string[],
}

function assertIdentityOnlyOptions(options: {identityOnly?: boolean; purgeState?: boolean}): void {
  if (options.identityOnly && options.purgeState) {
    throw new Error('--identity-only cannot be combined with --purge-state: identity-only leaves all state untouched.')
  }
}

export async function performTeardown(options: AgentTeardownDeps): Promise<AgentTeardownResult> {
  assertIdentityOnlyOptions(options)
  const env = options.env ?? process.env
  const secrets = options.redactionSecrets ?? [
    {name: 'agent-aws-access-key-id', content: env[AGENT_AWS_ACCESS_KEY_ID] ?? ''},
    {name: 'agent-aws-secret-access-key', content: env[AGENT_AWS_SECRET_ACCESS_KEY] ?? ''},
    {name: 'agent-aws-session-token', content: env[AGENT_AWS_SESSION_TOKEN] ?? ''},
  ]
  const identity = validateTeardownManifest(options.manifest, options.repository)
  const manifest = identity.manifest
  const client = options.client ?? createIamClientFromEnv(env)
  const s3Client = options.s3Client ?? createS3ClientFromEnv(env, manifest.bucket_region)

  await verifyTeardownSharedResources(client, s3Client, manifest, identity.bucketConfig, secrets)
  const role = await readAgentRole(client, identity.roleName, secrets)
  if (role !== undefined) {
    assertTeardownRoleIdentity(
      role,
      identity.roleName,
      options.repository,
      manifest.oidc_provider_arn,
      manifest.role_arn,
    )
  }
  const policy = await readAgentStoragePolicy(client, identity.roleName, identity.policyName, secrets)

  if (options.plan) {
    if (options.identityOnly) {
      teardownLog(
        options,
        `Plan: would retain ${identity.layout.lockKey} and ${identity.layout.actionLockKey} (lock objects) and session objects under ${manifest.session_prefix}; identity-only touches no S3 object.`,
      )
    } else {
      teardownLog(
        options,
        `Plan: would delete ${identity.layout.lockKey} and ${identity.layout.actionLockKey} from ${manifest.bucket}.`,
      )
      if (options.purgeState) {
        teardownLog(options, `Plan: would purge session objects under ${manifest.session_prefix}.`)
      } else {
        teardownLog(options, `Plan: would retain session objects under ${manifest.session_prefix}.`)
      }
    }
    teardownLog(options, `Plan: would delete IAM inline policy ${identity.policyName} and role ${identity.roleName}.`)
    teardownLog(options, 'Plan: would preserve the shared S3 bucket and GitHub OIDC provider.')
    return {
      planned: true,
      roleDeleted: false,
      policyDeleted: false,
      lockDeleted: false,
      sessionObjectsPurged: false,
      stateRetained: !options.purgeState,
      statePurgeImpossible: false,
      incomplete: [],
      sharedResourcesPreserved: true,
    }
  }

  let lockDeleted = false
  let sessionObjectsPurged = false
  let statePurgeImpossible = false
  const state = options.identityOnly
    ? EMPTY_TEARDOWN_STATE
    : await deleteTeardownState(
        s3Client,
        manifest,
        [identity.layout.lockKey, identity.layout.actionLockKey],
        identity.layout.sessionPrefix,
        options.purgeState ?? false,
        secrets,
      )
  lockDeleted = state.lockDeleted
  sessionObjectsPurged = state.sessionObjectsPurged
  statePurgeImpossible = state.statePurgeImpossible
  for (const error of state.errors) {
    teardownLog(options, `state purge impossible: ${error}`)
  }

  let policyDeleted = false
  if (policy !== undefined) {
    try {
      await client.send(new DeleteRolePolicyCommand({RoleName: identity.roleName, PolicyName: identity.policyName}))
      policyDeleted = true
    } catch (error: unknown) {
      if (!isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) throw redactAwsError(error, secrets)
    }
  }

  let roleDeleted = false
  if (role !== undefined) {
    try {
      await client.send(new DeleteRoleCommand({RoleName: identity.roleName}))
      roleDeleted = true
    } catch (error: unknown) {
      if (!isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) throw redactAwsError(error, secrets)
    }
  }

  if ((await readAgentRole(client, identity.roleName, secrets)) !== undefined) {
    throw new Error(`IAM role ${identity.roleName} remained after teardown readback`)
  }
  if ((await readAgentStoragePolicy(client, identity.roleName, identity.policyName, secrets)) !== undefined) {
    throw new Error(`IAM inline policy ${identity.policyName} remained after teardown readback`)
  }
  await verifyTeardownSharedResources(client, s3Client, manifest, identity.bucketConfig, secrets)

  return {
    planned: false,
    roleDeleted,
    policyDeleted,
    lockDeleted,
    sessionObjectsPurged,
    stateRetained: !(options.purgeState ?? false),
    statePurgeImpossible,
    incomplete: state.errors,
    sharedResourcesPreserved: true,
  }
}

function readAuditDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed
  }
  return undefined
}

function auditRoleRepository(tags: unknown): string | undefined {
  if (!Array.isArray(tags)) return undefined
  const tagMap = tagsToMap(
    tags.filter((tag): tag is RoleTagReadback => typeof tag === 'object' && tag !== null) as RoleTagReadback[],
  )
  const owner = tagMap.get('owner')
  const repo = tagMap.get('repo')
  return owner && repo ? `${owner}/${repo}` : undefined
}

/**
 * Report-only audit for resources left behind by a disabled repository. The
 * GitHub variable check is injected because this operator-side AWS package
 * deliberately does not own GitHub API credentials.
 */
export async function auditAgentStorageResources(options: AgentStorageAuditDeps): Promise<AgentStorageAuditResult> {
  const env = options.env ?? process.env
  const secrets = options.redactionSecrets ?? [
    {name: 'agent-aws-access-key-id', content: env[AGENT_AWS_ACCESS_KEY_ID] ?? ''},
    {name: 'agent-aws-secret-access-key', content: env[AGENT_AWS_SECRET_ACCESS_KEY] ?? ''},
    {name: 'agent-aws-session-token', content: env[AGENT_AWS_SESSION_TOKEN] ?? ''},
  ]
  const client = options.client ?? createIamClientFromEnv(env)
  const s3Client = options.s3Client ?? createS3ClientFromEnv(env, options.bucket.region)
  const now = options.now ?? new Date()
  const staleLockThresholdMs = options.staleLockThresholdMs ?? 2 * 60 * 60 * 1000 + 15 * 60 * 1000
  const rolePrefix = 'fro-bot-agent-storage-'

  const candidateRoles: string[] = []
  const strandedRoles: string[] = []
  let marker: string | undefined
  do {
    let response
    try {
      response = await client.send(new ListRolesCommand(marker ? {Marker: marker} : {}))
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    for (const role of response.Roles ?? []) {
      if (!role.RoleName?.startsWith(rolePrefix)) continue
      candidateRoles.push(role.RoleName)
      const repository = auditRoleRepository(role.Tags)
      if (repository === undefined || (options.hasRepoVariables && !(await options.hasRepoVariables(repository)))) {
        strandedRoles.push(role.RoleName)
      }
    }
    marker = response.IsTruncated ? response.Marker : undefined
  } while (marker)

  const s3Prefix = canonicalizeS3Prefix(options.bucket.s3Prefix)
  const staleLocks: string[] = []
  let continuationToken: string | undefined
  do {
    let response
    try {
      response = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: options.bucket.bucket,
          Prefix: `${s3Prefix}coordination/`,
          ExpectedBucketOwner: options.bucket.expectedBucketOwner,
          ...(continuationToken ? {ContinuationToken: continuationToken} : {}),
        }),
      )
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    for (const object of response.Contents ?? []) {
      const modified = readAuditDate(object.LastModified)
      if (
        object.Key?.includes('/locks/') &&
        modified !== undefined &&
        now.getTime() - modified.getTime() > staleLockThresholdMs
      ) {
        staleLocks.push(object.Key)
      }
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined
  } while (continuationToken)

  const incompleteMultipartUploads: string[] = []
  let keyMarker: string | undefined
  let uploadIdMarker: string | undefined
  do {
    let response
    try {
      response = await s3Client.send(
        new ListMultipartUploadsCommand({
          Bucket: options.bucket.bucket,
          Prefix: s3Prefix,
          ExpectedBucketOwner: options.bucket.expectedBucketOwner,
          ...(keyMarker ? {KeyMarker: keyMarker} : {}),
          ...(uploadIdMarker ? {UploadIdMarker: uploadIdMarker} : {}),
        }),
      )
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    for (const upload of response.Uploads ?? []) {
      if (upload.Key && upload.UploadId) incompleteMultipartUploads.push(`${upload.Key}#${upload.UploadId}`)
    }
    keyMarker = response.IsTruncated ? response.NextKeyMarker : undefined
    uploadIdMarker = response.IsTruncated ? response.NextUploadIdMarker : undefined
  } while (keyMarker || uploadIdMarker)

  const orphanedNoncurrentVersions: string[] = []
  let versionKeyMarker: string | undefined
  let versionIdMarker: string | undefined
  do {
    let response
    try {
      response = await s3Client.send(
        new ListObjectVersionsCommand({
          Bucket: options.bucket.bucket,
          Prefix: s3Prefix,
          ExpectedBucketOwner: options.bucket.expectedBucketOwner,
          ...(versionKeyMarker ? {KeyMarker: versionKeyMarker} : {}),
          ...(versionIdMarker ? {VersionIdMarker: versionIdMarker} : {}),
        }),
      )
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    const currentKeys = new Set(
      (response.Versions ?? [])
        .filter(version => version.IsLatest === true && typeof version.Key === 'string')
        .map(version => version.Key as string),
    )
    for (const version of response.Versions ?? []) {
      if (version.IsLatest !== true && version.Key && version.VersionId && !currentKeys.has(version.Key)) {
        orphanedNoncurrentVersions.push(`${version.Key}#${version.VersionId}`)
      }
    }
    versionKeyMarker = response.IsTruncated ? response.NextKeyMarker : undefined
    versionIdMarker = response.IsTruncated ? response.NextVersionIdMarker : undefined
  } while (versionKeyMarker || versionIdMarker)

  return {
    candidateRoles,
    strandedRoles,
    staleLocks,
    incompleteMultipartUploads,
    orphanedNoncurrentVersions,
  }
}

// ---------------------------------------------------------------------------
// Provisioning orchestration
// ---------------------------------------------------------------------------

function readBucketConfigFromEnv(env: Partial<Record<string, string | undefined>>): AgentBucketConfig | undefined {
  const bucketInputs = [
    AGENT_S3_BUCKET,
    AGENT_S3_EXPECTED_BUCKET_OWNER,
    AGENT_S3_PREFIX,
    AGENT_S3_SESSION_PREFIX,
    AGENT_S3_METADATA_ARTIFACTS_PREFIX,
  ]
  const hasBucketConfiguration = bucketInputs.some(key => env[key]?.trim())
  if (!hasBucketConfiguration) return undefined

  const required = [AGENT_S3_BUCKET, AGENT_S3_EXPECTED_BUCKET_OWNER, AGENT_S3_PREFIX]
  const missing = required.filter(key => !env[key]?.trim())
  if (missing.length > 0) {
    throw new Error(`Missing dedicated agent S3 configuration: ${missing.join(', ')}`)
  }

  const bucket = env[AGENT_S3_BUCKET]?.trim()
  const expectedBucketOwner = env[AGENT_S3_EXPECTED_BUCKET_OWNER]?.trim()
  const s3Prefix = env[AGENT_S3_PREFIX]?.trim()
  if (!bucket || !expectedBucketOwner || !s3Prefix) {
    throw new Error('Dedicated agent S3 bucket, expected owner, and prefix are required')
  }

  return {
    bucket,
    region: env[AGENT_AWS_REGION]?.trim() || 'us-east-1',
    expectedBucketOwner,
    s3Prefix,
    ...(env[AGENT_S3_SESSION_PREFIX]?.trim() ? {sessionPrefix: env[AGENT_S3_SESSION_PREFIX]?.trim()} : {}),
    ...(env[AGENT_S3_METADATA_ARTIFACTS_PREFIX]?.trim()
      ? {metadataArtifactsPrefix: env[AGENT_S3_METADATA_ARTIFACTS_PREFIX]?.trim()}
      : {}),
  }
}

export function readRepositoryConfigFromEnv(
  env: Partial<Record<string, string | undefined>>,
  options: {requireWorkflow?: boolean} = {},
): AgentRepositoryConfig {
  const values = {
    owner: env[AGENT_REPOSITORY_OWNER]?.trim(),
    repo: env[AGENT_REPOSITORY_NAME]?.trim(),
    repositoryId: env[AGENT_REPOSITORY_ID]?.trim(),
    repositoryOwnerId: env[AGENT_REPOSITORY_OWNER_ID]?.trim(),
    // The workflow name is an OIDC trust tripwire; the single-workflow profile has no trust policy.
    workflow: env[AGENT_WORKFLOW_NAME]?.trim() || (options.requireWorkflow === false ? 'single-workflow' : undefined),
  }
  const missing = Object.entries(values)
    .filter(([, value]) => !value)
    .map(([key]) => key)
  if (missing.length > 0) {
    throw new Error(
      `Missing dedicated agent repository configuration: ${missing.join(', ')}. ` +
        `Set ${AGENT_REPOSITORY_OWNER}, ${AGENT_REPOSITORY_NAME}, ${AGENT_REPOSITORY_ID}, ${AGENT_REPOSITORY_OWNER_ID}, and ${AGENT_WORKFLOW_NAME}, or pass --repo OWNER/REPO (and --workflow-name "WORKFLOW NAME").`,
    )
  }

  const {owner, repo, repositoryId, repositoryOwnerId, workflow} = values
  if (!owner || !repo || !repositoryId || !repositoryOwnerId || !workflow) {
    throw new Error('Dedicated agent repository configuration is incomplete')
  }
  const config = {owner, repo, repositoryId, repositoryOwnerId, workflow}
  // Before any AWS client exists: a bad value from the store must stop here, not after the shared resources converge.
  validateRepositoryConfig(config)
  return config
}

function readArgumentValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index === -1) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`)
  return value
}

async function readTeardownManifest(source: string): Promise<unknown> {
  const raw = source === '-' ? await new Response(Bun.stdin).text() : await Bun.file(source).text()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Teardown manifest is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Teardown manifest must be a JSON object')
  }
  return parsed
}

export async function performProvisioning(deps: ProvisionDeps = {}): Promise<AgentHandoffManifest> {
  const env = deps.env ?? process.env
  const secrets = deps.redactionSecrets ?? [
    {name: 'agent-aws-access-key-id', content: env[AGENT_AWS_ACCESS_KEY_ID] ?? ''},
    {name: 'agent-aws-secret-access-key', content: env[AGENT_AWS_SECRET_ACCESS_KEY] ?? ''},
    {name: 'agent-aws-session-token', content: env[AGENT_AWS_SESSION_TOKEN] ?? ''},
  ]

  const repository = deps.repository ?? readRepositoryConfigFromEnv(env)
  validateRepositoryConfig(repository)
  const bucketConfig = deps.bucket ?? readBucketConfigFromEnv(env)
  if (!bucketConfig) {
    throw new Error(
      `Missing dedicated agent S3 bucket configuration. Set ${AGENT_S3_BUCKET}, ${AGENT_S3_EXPECTED_BUCKET_OWNER}, and ${AGENT_S3_PREFIX}.`,
    )
  }

  const keyLayout = buildAgentKeyLayout(repository.owner, repository.repo, bucketConfig.s3Prefix)

  const client = deps.client ?? createIamClientFromEnv(env)
  const log = deps.printLine ?? (line => console.log(line))
  if (deps.plan) {
    const s3Client = deps.s3Client ?? createS3ClientFromEnv(env, bucketConfig.region)
    return planProvisioning({
      client,
      s3Client,
      repository,
      bucketConfig,
      secrets,
      log,
    })
  }

  const provider = await ensureGitHubOidcProvider(client, secrets)
  const manifest = createHandoffManifest(provider.providerArn)

  const s3Client = deps.s3Client ?? createS3ClientFromEnv(env, bucketConfig.region)
  const bucket = await ensureAgentStateBucket(s3Client, bucketConfig, {
    force: deps.force,
    redactionSecrets: secrets,
  })
  const role = await ensureAgentStorageRole(client, repository, provider.providerArn, {
    force: deps.force,
    redactionSecrets: secrets,
  })
  const policy = await ensureAgentStoragePolicy(
    client,
    {
      roleName: role.roleName,
      bucket: bucket.bucket,
      owner: repository.owner,
      repo: repository.repo,
      s3Prefix: bucket.s3Prefix,
    },
    {
      force: deps.force,
      redactionSecrets: secrets,
    },
  )
  manifest.owner = repository.owner
  manifest.repo = repository.repo
  manifest.repository_id = repository.repositoryId
  manifest.repository_owner_id = repository.repositoryOwnerId
  manifest.bucket = bucket.bucket
  manifest.bucket_region = bucket.bucketRegion
  manifest.expected_bucket_owner = bucket.expectedBucketOwner
  manifest.s3_prefix = actionFacingS3Prefix(bucket.s3Prefix)
  manifest.session_prefix = keyLayout.sessionPrefix
  manifest.lock_key = policy.lockKey
  manifest.role_name = role.roleName
  manifest.role_arn = role.roleArn
  manifest.policy_name = policy.policyName
  manifest.action_ref_verified = true
  manifest.key_layout_version = policy.keyLayoutVersion

  printManifest(manifest, deps.printLine)
  return manifest
}

// ---------------------------------------------------------------------------
// single-workflow profile: per-repo IAM user with one static access key
//
// Decision record: docs/runbooks/agent-s3-durable-storage.md. Every consumer
// repository runs fro-bot/agent with `isolate-agent: true`, so the agent's bash
// cannot read the step environment that carries these keys. The inline policy is
// the same identity policy the OIDC role gets; no trust policy or OIDC provider
// is involved.
// ---------------------------------------------------------------------------

export type AgentStorageProfile = 'single-workflow' | 'fro-bot-storage'
export const AGENT_STORAGE_PROFILES = ['single-workflow', 'fro-bot-storage'] as const
/** The profile `main` provisions when `--profile` is absent. `performProvisioning` stays OIDC-only. */
export const AGENT_DEFAULT_STORAGE_PROFILE: AgentStorageProfile = 'single-workflow'
/** IAM allows at most two access keys per user. */
const IAM_MAX_ACCESS_KEYS = 2

export function parseAgentStorageProfile(value: string | undefined): AgentStorageProfile {
  if (value === undefined) return AGENT_DEFAULT_STORAGE_PROFILE
  const profile = AGENT_STORAGE_PROFILES.find(candidate => candidate === value)
  if (profile === undefined) {
    throw new Error(`Unknown profile '${value}'. Supported: ${AGENT_STORAGE_PROFILES.join(', ')}`)
  }
  return profile
}

/** Handoff manifest for the single-workflow profile. Never carries key material. */
export interface AgentSingleWorkflowManifest {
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
  /** Non-secret identifier of the key minted by this run; absent when no key was minted. */
  access_key_fingerprint?: string
  action_ref_verified: true
  key_layout_version: string
}

export interface AgentUserProvisionOptions {
  force?: boolean
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
}

export interface AgentUserProvisionResult {
  classification: 'current' | 'absent' | 'managed-drift'
  changed: boolean
  userName: string
  userArn: string
}

export interface AgentAccessKeyOptions {
  userName: string
  /** Destination for the new key: created exclusively with mode 0600. */
  keyFile: string
  /** Mint a new key even when the user already has one. */
  rotate?: boolean
  plan?: boolean
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
  /** Test seam for the key file operations. */
  fileOps?: {open?: typeof open; rm?: typeof rm}
}

export interface AgentAccessKeyResult {
  minted: boolean
  existingKeys: number
  keyFile?: string
  fingerprint?: string
}

export interface SingleWorkflowProvisionDeps {
  client?: IAMClientLike
  s3Client?: S3ClientLike
  bucket?: AgentBucketConfig
  repository?: AgentRepositoryConfig
  force?: boolean
  plan?: boolean
  rotateKey?: boolean
  /** Where a newly minted key is written; defaults to a per-user path under ~/.config/infra. */
  keyFile?: string
  env?: Partial<Record<string, string | undefined>>
  /** Receives the manifest line (stdout in production). */
  printLine?: (line: string) => void
  /** Receives human progress lines (stderr in production). */
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
}

export interface SingleWorkflowTeardownDeps {
  manifest: unknown
  repository: AgentRepositoryConfig
  client?: IAMClientLike
  s3Client?: S3ClientLike
  purgeState?: boolean
  /** Remove only the IAM user, its keys and inline policy; leave locks and session objects. */
  identityOnly?: boolean
  plan?: boolean
  env?: Partial<Record<string, string | undefined>>
  log?: (message: string) => void
  redactionSecrets?: RedactionSecret[]
}

export interface SingleWorkflowTeardownResult {
  planned: boolean
  userDeleted: boolean
  policyDeleted: boolean
  accessKeysDeleted: number
  lockDeleted: boolean
  sessionObjectsPurged: boolean
  stateRetained: boolean
  statePurgeImpossible: boolean
  incomplete: string[]
  sharedResourcesPreserved: boolean
}

export interface AgentUserAuditDeps {
  client?: IAMClientLike
  env?: Partial<Record<string, string | undefined>>
  hasRepoVariables?: (repository: string) => Promise<boolean>
  redactionSecrets?: RedactionSecret[]
}

export interface AgentUserAuditResult {
  candidateUsers: string[]
  strandedUsers: string[]
}

interface IamUserReadback {
  Arn?: string
  UserName?: string
  Tags?: RoleTagReadback[]
}

/** IAM user names share the role-name rules and namespace-independent limit of 64 characters. */
export function buildAgentUserName(owner: string, repo: string): string {
  return buildAgentRoleName(owner, repo)
}

function defaultRedactionSecrets(env: Partial<Record<string, string | undefined>>): RedactionSecret[] {
  return [
    {name: 'agent-aws-access-key-id', content: env[AGENT_AWS_ACCESS_KEY_ID] ?? ''},
    {name: 'agent-aws-secret-access-key', content: env[AGENT_AWS_SECRET_ACCESS_KEY] ?? ''},
    {name: 'agent-aws-session-token', content: env[AGENT_AWS_SESSION_TOKEN] ?? ''},
  ]
}

function accessKeyFingerprint(accessKeyId: string): string {
  return createHash('sha256').update(accessKeyId).digest('hex').slice(0, 16)
}

function defaultKeyFilePath(userName: string, env: Partial<Record<string, string | undefined>>): string {
  const home = env.HOME?.trim() || homedir()
  return join(home, '.config', 'infra', 'agent-storage', `${userName}.key.json`)
}

async function readAgentUser(
  client: IAMClientLike,
  userName: string,
  secrets: RedactionSecret[],
): Promise<IamUserReadback | undefined> {
  try {
    const response = await client.send(new GetUserCommand({UserName: userName}))
    const user = response.User as IamUserReadback | undefined
    if (!user) throw new Error(`IAM user ${userName} readback did not include a user`)
    return user
  } catch (error: unknown) {
    if (isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) return undefined
    throw redactAwsError(error, secrets)
  }
}

async function readAgentUserAfterMutation(
  client: IAMClientLike,
  userName: string,
  secrets: RedactionSecret[],
  matches?: (user: IamUserReadback) => boolean,
): Promise<IamUserReadback> {
  let last: IamUserReadback | undefined
  for (let attempt = 0; attempt < IAM_ROLE_READBACK_MAX_ATTEMPTS; attempt += 1) {
    last = await readAgentUser(client, userName, secrets)
    if (last !== undefined && (matches === undefined || matches(last))) return last
    if (attempt + 1 < IAM_ROLE_READBACK_MAX_ATTEMPTS) {
      await new Promise(resolve => setTimeout(resolve, IAM_ROLE_READBACK_DELAY_MS))
    }
  }
  throw new Error(
    `IAM user ${userName} readback did not converge after ${IAM_ROLE_READBACK_MAX_ATTEMPTS} attempts${
      last === undefined ? '' : ' to the requested state'
    }`,
  )
}

function classifyUserState(
  user: IamUserReadback,
  userName: string,
  repository: AgentRepositoryConfig,
): {foreignDrift: string[]; managedDrift: string[]} {
  const foreignDrift: string[] = []
  const managedDrift: string[] = []
  if (user.UserName !== undefined && user.UserName !== userName) foreignDrift.push('user name')

  const tags = tagsToMap(user.Tags)
  if (tags.get('managed-by') !== AGENT_ROLE_MANAGED_BY) foreignDrift.push('managed-by tag')
  for (const [key, expected] of [
    ['owner', repository.owner],
    ['repo', repository.repo],
    ['repository_id', repository.repositoryId],
    ['repository_owner_id', repository.repositoryOwnerId],
  ] as const) {
    const actual = tags.get(key)
    if (actual === undefined) managedDrift.push(`${key} tag`)
    else if (actual !== expected) foreignDrift.push(`${key} tag`)
  }
  return {foreignDrift, managedDrift}
}

function userArn(user: IamUserReadback, userName: string): string {
  if (!user.Arn) throw new Error(`IAM user ${userName} readback did not include an ARN`)
  return user.Arn
}

async function listPaged<T>(
  fetchPage: (marker: string | undefined) => Promise<{items: T[]; truncated: boolean; marker: string | undefined}>,
  secrets: RedactionSecret[],
): Promise<T[]> {
  const items: T[] = []
  let marker: string | undefined
  do {
    let page
    try {
      page = await fetchPage(marker)
    } catch (error: unknown) {
      throw redactAwsError(error, secrets)
    }
    items.push(...page.items)
    marker = page.truncated ? page.marker : undefined
  } while (marker)
  return items
}

/** Grants on the user other than the one canonical inline policy; any of them widens the boundary. */
async function listExtraUserGrants(
  client: IAMClientLike,
  userName: string,
  allowedInlinePolicy: string,
  secrets: RedactionSecret[],
): Promise<string[]> {
  const inline = await listPaged(async marker => {
    const response = await client.send(
      new ListUserPoliciesCommand({UserName: userName, ...(marker ? {Marker: marker} : {})}),
    )
    return {items: response.PolicyNames ?? [], truncated: response.IsTruncated === true, marker: response.Marker}
  }, secrets)
  const attached = await listPaged(async marker => {
    const response = await client.send(
      new ListAttachedUserPoliciesCommand({UserName: userName, ...(marker ? {Marker: marker} : {})}),
    )
    return {
      items: (response.AttachedPolicies ?? []).map(policy => policy.PolicyArn ?? 'unknown'),
      truncated: response.IsTruncated === true,
      marker: response.Marker,
    }
  }, secrets)
  const groups = await listPaged(async marker => {
    const response = await client.send(
      new ListGroupsForUserCommand({UserName: userName, ...(marker ? {Marker: marker} : {})}),
    )
    return {
      items: (response.Groups ?? []).map(group => group.GroupName ?? 'unknown'),
      truncated: response.IsTruncated === true,
      marker: response.Marker,
    }
  }, secrets)

  return [
    ...inline.filter(name => name !== allowedInlinePolicy).map(name => `extra inline policy ${name}`),
    ...attached.map(arn => `attached managed policy ${arn}`),
    ...groups.map(name => `group membership ${name}`),
  ]
}

function haltUser(
  userName: string,
  kind: 'foreign/shared' | 'managed',
  message: string,
  log?: (line: string) => void,
): never {
  const warning =
    kind === 'foreign/shared'
      ? `IAM user ${userName} foreign/shared drift detected: ${message}. Refusing to mutate, including with --force.`
      : `IAM user ${userName} managed drift detected: ${message}. Refusing to mutate; re-run with --force to apply the canonical state.`
  ;(log ?? (line => console.warn(line)))(warning)
  throw new Error(warning)
}

async function convergeExistingAgentUser(
  client: IAMClientLike,
  user: IamUserReadback,
  userName: string,
  repository: AgentRepositoryConfig,
  options: AgentUserProvisionOptions,
): Promise<AgentUserProvisionResult> {
  const secrets = options.redactionSecrets ?? []
  const state = classifyUserState(user, userName, repository)
  const extraGrants = await listExtraUserGrants(client, userName, userName, secrets)
  const foreign = [...state.foreignDrift, ...extraGrants]
  if (foreign.length > 0) haltUser(userName, 'foreign/shared', foreign.join(', '), options.log)
  if (state.managedDrift.length === 0) {
    return {classification: 'current', changed: false, userName, userArn: userArn(user, userName)}
  }
  if (!options.force) haltUser(userName, 'managed', state.managedDrift.join(', '), options.log)

  try {
    await client.send(new TagUserCommand({UserName: userName, Tags: roleTags(repository)}))
  } catch (error: unknown) {
    throw redactAwsError(error, secrets)
  }
  const current = await readAgentUserAfterMutation(client, userName, secrets, candidate => {
    const next = classifyUserState(candidate, userName, repository)
    return next.foreignDrift.length === 0 && next.managedDrift.length === 0
  })
  return {classification: 'managed-drift', changed: true, userName, userArn: userArn(current, userName)}
}

/** Ensures one repo-scoped IAM user with no console access, groups or managed policies. */
export async function ensureAgentStorageUser(
  client: IAMClientLike,
  repository: AgentRepositoryConfig,
  options: AgentUserProvisionOptions = {},
): Promise<AgentUserProvisionResult> {
  validateRepositoryConfig(repository)
  const userName = buildAgentUserName(repository.owner, repository.repo)
  const secrets = options.redactionSecrets ?? []
  const existing = await readAgentUser(client, userName, secrets)
  if (existing !== undefined) return convergeExistingAgentUser(client, existing, userName, repository, options)

  try {
    await client.send(new CreateUserCommand({UserName: userName, Tags: roleTags(repository)}))
  } catch (error: unknown) {
    if (!isEntityAlreadyExistsError(error)) throw redactAwsError(error, secrets)
    const raced = await readAgentUserAfterMutation(client, userName, secrets)
    return convergeExistingAgentUser(client, raced, userName, repository, options)
  }

  const created = await readAgentUserAfterMutation(client, userName, secrets, candidate => {
    const state = classifyUserState(candidate, userName, repository)
    return state.foreignDrift.length === 0 && state.managedDrift.length === 0
  })
  return {classification: 'absent', changed: true, userName, userArn: userArn(created, userName)}
}

async function readAgentUserPolicy(
  client: IAMClientLike,
  userName: string,
  policyName: string,
  secrets: RedactionSecret[],
): Promise<unknown | undefined> {
  try {
    const response = await client.send(new GetUserPolicyCommand({UserName: userName, PolicyName: policyName}))
    if (response.PolicyDocument === undefined) {
      throw new Error(`IAM user ${userName} inline policy ${policyName} readback did not include a policy document`)
    }
    return response.PolicyDocument
  } catch (error: unknown) {
    if (isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) return undefined
    throw redactAwsError(error, secrets)
  }
}

/** Attaches the unchanged repo-scoped storage policy as the user's only inline policy. */
export async function ensureAgentUserPolicy(
  client: IAMClientLike,
  config: AgentStoragePolicyConfig,
  options: AgentStoragePolicyProvisionOptions = {},
): Promise<AgentStoragePolicyProvisionResult> {
  const built = buildAgentStoragePolicy(config)
  const secrets = options.redactionSecrets ?? []
  const userName = config.roleName
  const current = await readAgentUserPolicy(client, userName, built.policyName, secrets)
  const result = (classification: AgentStoragePolicyProvisionResult['classification'], changed: boolean) => ({
    classification,
    changed,
    policyName: built.policyName,
    keyLayoutVersion: built.keyLayoutVersion,
    sessionPrefix: built.layout.sessionPrefix,
    lockKey: built.layout.lockKey,
  })

  if (current !== undefined && jsonDocumentsEqual(current, built.document)) return result('current', false)
  if (current !== undefined && !options.force) {
    const warning =
      `IAM user ${userName} inline policy ${built.policyName} managed drift detected: policy document is not canonical. ` +
      'Refusing to mutate; re-run with --force to apply the canonical state.'
    ;(options.log ?? (line => console.warn(line)))(warning)
    throw new Error(warning)
  }

  try {
    await client.send(
      new PutUserPolicyCommand({
        UserName: userName,
        PolicyName: built.policyName,
        PolicyDocument: JSON.stringify(built.document),
      }),
    )
  } catch (error: unknown) {
    throw redactAwsError(error, secrets)
  }

  for (let attempt = 0; attempt < IAM_ROLE_READBACK_MAX_ATTEMPTS; attempt += 1) {
    const readback = await readAgentUserPolicy(client, userName, built.policyName, secrets)
    if (readback !== undefined && jsonDocumentsEqual(readback, built.document)) {
      return result(current === undefined ? 'absent' : 'managed-drift', true)
    }
    if (attempt + 1 < IAM_ROLE_READBACK_MAX_ATTEMPTS) {
      await new Promise(resolve => setTimeout(resolve, IAM_ROLE_READBACK_DELAY_MS))
    }
  }
  throw new Error(
    `IAM user ${userName} inline policy ${built.policyName} readback did not converge after ${IAM_ROLE_READBACK_MAX_ATTEMPTS} attempts`,
  )
}

interface AccessKeyMetadataReadback {
  AccessKeyId?: string
  Status?: string
  CreateDate?: Date
}

async function listAgentUserAccessKeys(
  client: IAMClientLike,
  userName: string,
  secrets: RedactionSecret[],
): Promise<AccessKeyMetadataReadback[]> {
  try {
    return await listPaged(async marker => {
      const response = await client.send(
        new ListAccessKeysCommand({UserName: userName, ...(marker ? {Marker: marker} : {})}),
      )
      return {
        items: response.AccessKeyMetadata ?? [],
        truncated: response.IsTruncated === true,
        marker: response.Marker,
      }
    }, secrets)
  } catch (error: unknown) {
    throw redactAwsError(error, secrets)
  }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

/**
 * Mints at most one access key and writes it only to a new 0600 file. The
 * secret never reaches stdout, stderr, argv, logs or the returned value. The
 * file is created before the key so a failure cannot lose a live key.
 */
export async function ensureAgentUserAccessKey(
  client: IAMClientLike,
  options: AgentAccessKeyOptions,
): Promise<AgentAccessKeyResult> {
  const secrets = options.redactionSecrets ?? []
  const log = options.log ?? (line => console.error(line))
  const keys = await listAgentUserAccessKeys(client, options.userName, secrets)
  const mustMint = keys.length === 0 || options.rotate === true

  if (!mustMint) {
    log(
      `IAM user ${options.userName} already has an access key; not minting another. Use --rotate-key to mint a new one.`,
    )
    return {minted: false, existingKeys: keys.length}
  }
  if (keys.length >= IAM_MAX_ACCESS_KEYS) {
    throw new Error(
      `IAM user ${options.userName} already has two access keys, the IAM maximum. Delete the unused one (aws iam list-access-keys, then delete-access-key) before rotating.`,
    )
  }
  if (options.plan) {
    log(`Plan: would mint an IAM access key for ${options.userName} into ${options.keyFile} (mode 0600).`)
    return {minted: false, existingKeys: keys.length}
  }

  const openFile = options.fileOps?.open ?? open
  const removeFile = options.fileOps?.rm ?? rm
  await mkdir(dirname(options.keyFile), {recursive: true, mode: 0o700})
  let handle: FileHandle
  try {
    handle = await openFile(options.keyFile, 'wx', 0o600)
  } catch (error: unknown) {
    if (isErrnoCode(error, 'EEXIST')) {
      throw new Error(
        `Key file ${options.keyFile} already exists; refusing to overwrite it. Remove it or pass another --key-file path.`,
      )
    }
    throw error
  }

  let created: {accessKeyId: string; secretAccessKey: string}
  try {
    await handle.chmod(0o600)
    const response = await client.send(new CreateAccessKeyCommand({UserName: options.userName}))
    const accessKeyId = response.AccessKey?.AccessKeyId
    const secretAccessKey = response.AccessKey?.SecretAccessKey
    if (!accessKeyId || !secretAccessKey) throw new Error('IAM CreateAccessKey returned no key material')
    created = {accessKeyId, secretAccessKey}
  } catch (error: unknown) {
    await handle.close().catch(() => undefined)
    await removeFile(options.keyFile, {force: true}).catch(() => undefined)
    throw redactAwsError(error, secrets)
  }

  try {
    await handle.writeFile(
      `${JSON.stringify({
        user_name: options.userName,
        access_key_id: created.accessKeyId,
        secret_access_key: created.secretAccessKey,
      })}\n`,
    )
    await handle.sync()
    await handle.close()
  } catch {
    await handle.close().catch(() => undefined)
    // Roll back in full, and report each step truthfully: a failed file removal must not stop the
    // key delete, and a failed key delete must say the key is still live.
    let fileProblem: string | undefined
    try {
      await removeFile(options.keyFile, {force: true})
    } catch (removeError) {
      fileProblem = errorMessageOf(removeError)
    }
    let keyProblem: string | undefined
    try {
      await client.send(new DeleteAccessKeyCommand({UserName: options.userName, AccessKeyId: created.accessKeyId}))
    } catch (deleteError) {
      keyProblem = redactAwsError(deleteError, secrets).message
    }
    const parts = [`Could not write the access key file ${options.keyFile}.`]
    parts.push(
      keyProblem === undefined
        ? `The new access key ${created.accessKeyId} was deleted.`
        : `The new access key ${created.accessKeyId} REMAINS ACTIVE (delete failed: ${keyProblem}). Revoke it manually: aws iam delete-access-key --user-name ${options.userName} --access-key-id ${created.accessKeyId}`,
    )
    if (fileProblem !== undefined) {
      parts.push(`The key file ${options.keyFile} could not be removed (${fileProblem}); delete it by hand.`)
    }
    throw new Error(parts.join(' '))
  }
  log(
    `Wrote the new access key to ${options.keyFile} (mode 0600). Pass it to 'agent storage --key-file'; the CLI deletes it after both secrets are set.`,
  )
  if (keys.length > 0) {
    log(
      'The previous access key is still active. After the repository secrets are updated, delete the previous key: ' +
        `aws iam list-access-keys --user-name ${options.userName}, then aws iam delete-access-key for the older entry.`,
    )
  }
  return {
    minted: true,
    existingKeys: keys.length,
    keyFile: options.keyFile,
    fingerprint: accessKeyFingerprint(created.accessKeyId),
  }
}

function buildSingleWorkflowManifest(input: {
  repository: AgentRepositoryConfig
  bucket: AgentBucketConfig
  bucketRegion: string
  userName: string
  userArn: string
  policy: Pick<AgentStoragePolicyProvisionResult, 'policyName' | 'keyLayoutVersion' | 'sessionPrefix' | 'lockKey'>
  fingerprint?: string
}): AgentSingleWorkflowManifest {
  return {
    profile: 'single-workflow',
    owner: input.repository.owner,
    repo: input.repository.repo,
    repository_id: input.repository.repositoryId,
    repository_owner_id: input.repository.repositoryOwnerId,
    bucket: input.bucket.bucket,
    bucket_region: input.bucketRegion,
    expected_bucket_owner: input.bucket.expectedBucketOwner,
    s3_prefix: actionFacingS3Prefix(input.bucket.s3Prefix),
    session_prefix: input.policy.sessionPrefix,
    lock_key: input.policy.lockKey,
    user_name: input.userName,
    user_arn: input.userArn,
    policy_name: input.policy.policyName,
    ...(input.fingerprint ? {access_key_fingerprint: input.fingerprint} : {}),
    action_ref_verified: true,
    key_layout_version: input.policy.keyLayoutVersion,
  }
}

async function planSingleWorkflowProvisioning(options: {
  client: IAMClientLike
  s3Client: S3ClientLike
  repository: AgentRepositoryConfig
  bucketConfig: AgentBucketConfig
  keyFile: string
  rotateKey: boolean
  secrets: RedactionSecret[]
  log: (message: string) => void
  printLine: (line: string) => void
}): Promise<AgentSingleWorkflowManifest> {
  const {client, s3Client, repository, bucketConfig, secrets, log} = options
  validateRepositoryConfig(repository)
  const bucketState = await readAgentBucketPlanState(s3Client, bucketConfig, secrets)
  for (const change of bucketState.changes) log(`Plan: would ${change}.`)
  if (bucketState.changes.length === 0) log(`Plan: S3 bucket ${bucketConfig.bucket} is current.`)

  const userName = buildAgentUserName(repository.owner, repository.repo)
  const policyConfig: AgentStoragePolicyConfig = {
    roleName: userName,
    bucket: bucketConfig.bucket,
    owner: repository.owner,
    repo: repository.repo,
    s3Prefix: bucketConfig.s3Prefix,
  }
  const builtPolicy = buildAgentStoragePolicy(policyConfig)
  const user = await readAgentUser(client, userName, secrets)
  if (user === undefined) {
    log(`Plan: would create IAM user ${userName}.`)
    log(`Plan: would attach IAM inline policy ${builtPolicy.policyName}.`)
    log(`Plan: would mint an IAM access key for ${userName} into ${options.keyFile} (mode 0600).`)
  } else {
    const state = classifyUserState(user, userName, repository)
    const extra = await listExtraUserGrants(client, userName, userName, secrets)
    if (state.foreignDrift.length > 0 || extra.length > 0) {
      log(
        `Plan: IAM user ${userName} has foreign drift (${[...state.foreignDrift, ...extra].join(', ')}); no mutation would be attempted.`,
      )
    } else if (state.managedDrift.length > 0) {
      log(`Plan: would converge IAM user ${userName} (${state.managedDrift.join(', ')}).`)
    } else {
      log(`Plan: IAM user ${userName} is current.`)
    }
    const currentPolicy = await readAgentUserPolicy(client, userName, builtPolicy.policyName, secrets)
    if (currentPolicy === undefined) log(`Plan: would attach IAM inline policy ${builtPolicy.policyName}.`)
    else if (jsonDocumentsEqual(currentPolicy, builtPolicy.document)) {
      log(`Plan: IAM inline policy ${builtPolicy.policyName} is current.`)
    } else log(`Plan: would converge IAM inline policy ${builtPolicy.policyName}.`)
    await ensureAgentUserAccessKey(client, {
      userName,
      keyFile: options.keyFile,
      rotate: options.rotateKey,
      plan: true,
      log,
      redactionSecrets: secrets,
    })
  }

  log('Plan: no AWS mutations were issued.')
  const manifest = buildSingleWorkflowManifest({
    repository,
    bucket: bucketConfig,
    bucketRegion: bucketState.bucketRegion,
    userName,
    userArn: user?.Arn ?? `arn:aws:iam::${bucketConfig.expectedBucketOwner}:user/${userName}`,
    policy: {
      policyName: builtPolicy.policyName,
      keyLayoutVersion: builtPolicy.keyLayoutVersion,
      sessionPrefix: builtPolicy.layout.sessionPrefix,
      lockKey: builtPolicy.layout.lockKey,
    },
  })
  options.printLine(JSON.stringify(manifest))
  return manifest
}

/**
 * Provisions the single-workflow profile: the shared bucket, one IAM user per
 * repository with the canonical inline policy, and (once) one access key
 * written to a 0600 file. Idempotent; never mints a second key without rotate.
 */
export async function performSingleWorkflowProvisioning(
  deps: SingleWorkflowProvisionDeps = {},
): Promise<AgentSingleWorkflowManifest> {
  const env = deps.env ?? process.env
  const secrets = deps.redactionSecrets ?? defaultRedactionSecrets(env)
  const repository = deps.repository ?? readRepositoryConfigFromEnv(env, {requireWorkflow: false})
  const bucketConfig = deps.bucket ?? readBucketConfigFromEnv(env)
  if (!bucketConfig) {
    throw new Error(
      `Missing dedicated agent S3 bucket configuration. Set ${AGENT_S3_BUCKET}, ${AGENT_S3_EXPECTED_BUCKET_OWNER}, and ${AGENT_S3_PREFIX}.`,
    )
  }

  const userName = buildAgentUserName(repository.owner, repository.repo)
  const keyFile = deps.keyFile ?? defaultKeyFilePath(userName, env)
  const log = deps.log ?? (line => console.error(line))
  const printLine = deps.printLine ?? (line => console.log(line))
  const client = deps.client ?? createIamClientFromEnv(env)
  const s3Client = deps.s3Client ?? createS3ClientFromEnv(env, bucketConfig.region)

  if (deps.plan) {
    return planSingleWorkflowProvisioning({
      client,
      s3Client,
      repository,
      bucketConfig,
      keyFile,
      rotateKey: deps.rotateKey ?? false,
      secrets,
      log,
      printLine,
    })
  }

  const bucket = await ensureAgentStateBucket(s3Client, bucketConfig, {force: deps.force, redactionSecrets: secrets})
  const user = await ensureAgentStorageUser(client, repository, {force: deps.force, redactionSecrets: secrets, log})
  const policy = await ensureAgentUserPolicy(
    client,
    {
      roleName: user.userName,
      bucket: bucket.bucket,
      owner: repository.owner,
      repo: repository.repo,
      s3Prefix: bucket.s3Prefix,
    },
    {force: deps.force, redactionSecrets: secrets, log},
  )
  const key = await ensureAgentUserAccessKey(client, {
    userName: user.userName,
    keyFile,
    rotate: deps.rotateKey,
    log,
    redactionSecrets: secrets,
  })

  const manifest = buildSingleWorkflowManifest({
    repository,
    bucket: bucketConfig,
    bucketRegion: bucket.bucketRegion,
    userName: user.userName,
    userArn: user.userArn,
    policy,
    fingerprint: key.fingerprint,
  })
  printLine(JSON.stringify(manifest))
  return manifest
}

function validateSingleWorkflowManifest(
  manifest: unknown,
  repository: AgentRepositoryConfig,
): {manifest: AgentSingleWorkflowManifest; userName: string; bucketConfig: AgentBucketConfig; layout: AgentKeyLayout} {
  validateRepositoryConfig(repository)
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new Error('Teardown manifest must be a JSON object; refusing to mutate.')
  }
  const candidate = manifest as Record<string, unknown>
  const requiredString = (field: string): string => {
    const value = candidate[field]
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Teardown manifest field ${field} is missing or invalid; refusing to mutate.`)
    }
    return value
  }
  if (candidate.profile !== 'single-workflow') {
    throw new Error('Teardown manifest profile is not single-workflow; refusing to mutate.')
  }
  const typed: AgentSingleWorkflowManifest = {
    profile: 'single-workflow',
    owner: requiredString('owner'),
    repo: requiredString('repo'),
    repository_id: requiredString('repository_id'),
    repository_owner_id: requiredString('repository_owner_id'),
    bucket: requiredString('bucket'),
    bucket_region: requiredString('bucket_region'),
    expected_bucket_owner: requiredString('expected_bucket_owner'),
    s3_prefix: requiredString('s3_prefix'),
    session_prefix: requiredString('session_prefix'),
    lock_key: requiredString('lock_key'),
    user_name: requiredString('user_name'),
    user_arn: requiredString('user_arn'),
    policy_name: requiredString('policy_name'),
    action_ref_verified: true,
    key_layout_version: requiredString('key_layout_version'),
  }
  if (candidate.action_ref_verified !== true) {
    throw new Error('Teardown manifest action layout was not verified; refusing to mutate.')
  }

  if (typed.owner !== repository.owner || typed.repo !== repository.repo) {
    throw new Error('Teardown manifest repository identity does not match the target repository; refusing to mutate.')
  }
  if (typed.repository_id !== repository.repositoryId || typed.repository_owner_id !== repository.repositoryOwnerId) {
    throw new Error('Teardown manifest repository IDs do not match the target repository; refusing to mutate.')
  }
  const expectedUserName = buildAgentUserName(repository.owner, repository.repo)
  if (typed.user_name !== expectedUserName || typed.policy_name !== expectedUserName) {
    throw new Error(
      'Teardown manifest user_name or policy_name does not match the target repository; refusing to mutate.',
    )
  }
  if (typed.user_arn !== `arn:aws:iam::${typed.expected_bucket_owner}:user/${expectedUserName}`) {
    throw new Error('Teardown manifest user_arn does not match the target repository; refusing to mutate.')
  }
  assertKnownKeyLayout(typed.key_layout_version)
  const layout = buildAgentKeyLayout(repository.owner, repository.repo, typed.s3_prefix)
  if (layout.sessionPrefix !== typed.session_prefix || layout.lockKey !== typed.lock_key) {
    throw new Error('Teardown manifest S3 key layout does not match the target repository; refusing to mutate.')
  }
  return {
    manifest: typed,
    userName: expectedUserName,
    bucketConfig: {
      bucket: typed.bucket,
      region: typed.bucket_region,
      expectedBucketOwner: typed.expected_bucket_owner,
      s3Prefix: typed.s3_prefix,
      sessionPrefix: typed.session_prefix,
    },
    layout,
  }
}

/**
 * Removes one repository's access keys, inline policy, user, locks and
 * optionally session objects. Keys go first so the credentials die before
 * anything else. The shared bucket is only read.
 */
export async function performSingleWorkflowTeardown(
  options: SingleWorkflowTeardownDeps,
): Promise<SingleWorkflowTeardownResult> {
  assertIdentityOnlyOptions(options)
  const env = options.env ?? process.env
  const secrets = options.redactionSecrets ?? defaultRedactionSecrets(env)
  const log = (message: string): void => teardownLog(options, message)
  const identity = validateSingleWorkflowManifest(options.manifest, options.repository)
  const manifest = identity.manifest
  const client = options.client ?? createIamClientFromEnv(env)
  const s3Client = options.s3Client ?? createS3ClientFromEnv(env, manifest.bucket_region)

  const assertBucket = async (): Promise<void> => {
    const bucket = await headAgentBucket(s3Client, identity.bucketConfig, secrets)
    if (!bucket.exists) {
      throw new Error(
        `Shared S3 bucket ${manifest.bucket} is absent or mislocated; refusing repo teardown because shared resources must be preserved.`,
      )
    }
  }
  await assertBucket()

  const user = await readAgentUser(client, identity.userName, secrets)
  let keys: AccessKeyMetadataReadback[] = []
  let policy: unknown
  if (user !== undefined) {
    const state = classifyUserState(user, identity.userName, options.repository)
    const extra = await listExtraUserGrants(client, identity.userName, identity.userName, secrets)
    const problems = [...state.foreignDrift, ...state.managedDrift, ...extra]
    if (problems.length > 0) {
      throw new Error(
        `IAM user ${identity.userName} identity does not match ${options.repository.owner}/${options.repository.repo}; refusing teardown. ${problems.join(', ')}`,
      )
    }
    if (userArn(user, identity.userName) !== manifest.user_arn) {
      throw new Error(`IAM user ${identity.userName} ARN does not match the teardown manifest; refusing teardown.`)
    }
    keys = await listAgentUserAccessKeys(client, identity.userName, secrets)
    policy = await readAgentUserPolicy(client, identity.userName, manifest.policy_name, secrets)
  }

  if (options.plan) {
    log(`Plan: would delete ${keys.length} access key(s) of IAM user ${identity.userName}.`)
    if (options.identityOnly) {
      log(
        `Plan: would retain ${identity.layout.lockKey} and ${identity.layout.actionLockKey} (lock objects) and session objects under ${manifest.session_prefix}; identity-only touches no S3 object.`,
      )
    } else {
      log(`Plan: would delete ${identity.layout.lockKey} and ${identity.layout.actionLockKey} from ${manifest.bucket}.`)
      log(
        options.purgeState
          ? `Plan: would purge session objects under ${manifest.session_prefix}.`
          : `Plan: would retain session objects under ${manifest.session_prefix}.`,
      )
    }
    log(`Plan: would delete IAM inline policy ${manifest.policy_name} and user ${identity.userName}.`)
    log('Plan: would preserve the shared S3 bucket.')
    return {
      planned: true,
      userDeleted: false,
      policyDeleted: false,
      accessKeysDeleted: 0,
      lockDeleted: false,
      sessionObjectsPurged: false,
      stateRetained: !options.purgeState,
      statePurgeImpossible: false,
      incomplete: [],
      sharedResourcesPreserved: true,
    }
  }

  let accessKeysDeleted = 0
  for (const key of keys) {
    if (!key.AccessKeyId) continue
    try {
      await client.send(new DeleteAccessKeyCommand({UserName: identity.userName, AccessKeyId: key.AccessKeyId}))
      accessKeysDeleted += 1
    } catch (error: unknown) {
      if (!isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) throw redactAwsError(error, secrets)
    }
  }

  const state = options.identityOnly
    ? EMPTY_TEARDOWN_STATE
    : await deleteTeardownState(
        s3Client,
        manifest,
        [identity.layout.lockKey, identity.layout.actionLockKey],
        identity.layout.sessionPrefix,
        options.purgeState ?? false,
        secrets,
      )
  for (const error of state.errors) log(`state purge impossible: ${error}`)

  let policyDeleted = false
  if (policy !== undefined) {
    try {
      await client.send(new DeleteUserPolicyCommand({UserName: identity.userName, PolicyName: manifest.policy_name}))
      policyDeleted = true
    } catch (error: unknown) {
      if (!isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) throw redactAwsError(error, secrets)
    }
  }

  let userDeleted = false
  if (user !== undefined) {
    try {
      await client.send(new DeleteUserCommand({UserName: identity.userName}))
      userDeleted = true
    } catch (error: unknown) {
      if (!isNamedError(error, ['NoSuchEntity', 'NoSuchEntityException'])) throw redactAwsError(error, secrets)
    }
  }

  if ((await readAgentUser(client, identity.userName, secrets)) !== undefined) {
    throw new Error(`IAM user ${identity.userName} remained after teardown readback`)
  }
  await assertBucket()

  return {
    planned: false,
    userDeleted,
    policyDeleted,
    accessKeysDeleted,
    lockDeleted: state.lockDeleted,
    sessionObjectsPurged: state.sessionObjectsPurged,
    stateRetained: !(options.purgeState ?? false),
    statePurgeImpossible: state.statePurgeImpossible,
    incomplete: state.errors,
    sharedResourcesPreserved: true,
  }
}

/**
 * Report-only audit of single-workflow users left behind by a disabled
 * repository. Kept separate from the role audit so existing callers keep the
 * IAM permissions they have.
 */
export async function auditAgentStorageUsers(options: AgentUserAuditDeps): Promise<AgentUserAuditResult> {
  const env = options.env ?? process.env
  const secrets = options.redactionSecrets ?? defaultRedactionSecrets(env)
  const client = options.client ?? createIamClientFromEnv(env)
  const userPrefix = 'fro-bot-agent-storage-'

  const users = await listPaged(async marker => {
    const response = await client.send(new ListUsersCommand(marker ? {Marker: marker} : {}))
    return {items: response.Users ?? [], truncated: response.IsTruncated === true, marker: response.Marker}
  }, secrets)

  const candidateUsers: string[] = []
  const strandedUsers: string[] = []
  for (const user of users) {
    const userName = user.UserName
    if (!userName?.startsWith(userPrefix)) continue
    candidateUsers.push(userName)
    const tags = await listPaged(async marker => {
      const response = await client.send(
        new ListUserTagsCommand({UserName: userName, ...(marker ? {Marker: marker} : {})}),
      )
      return {items: response.Tags ?? [], truncated: response.IsTruncated === true, marker: response.Marker}
    }, secrets)
    const repository = auditRoleRepository(tags)
    if (repository === undefined || (options.hasRepoVariables && !(await options.hasRepoVariables(repository)))) {
      strandedUsers.push(userName)
    }
  }
  return {candidateUsers, strandedUsers}
}

/**
 * Prints the teardown result and fails nonzero when something the operator asked for could not be
 * finished (a failed purge or lock delete), naming what remains. The scoped IAM cleanup has
 * already run by then, so a re-run only retries the leftovers.
 */
export function reportTeardownResult(result: {incomplete: readonly string[]}, output: (line: string) => void): void {
  output(JSON.stringify(result))
  if (result.incomplete.length > 0) {
    throw new Error(
      `Teardown incomplete: the scoped IAM cleanup finished, but ${result.incomplete.join('; ')}. Re-run the teardown to retry what remains; it is idempotent.`,
    )
  }
}

const AGENT_USAGE = `Usage:
  bun run apps/agent/server/provision.ts [--profile single-workflow|fro-bot-storage] [--repo OWNER/REPO]
      [--workflow-name NAME] [--force] [--plan|--dry-run] [--rotate-key] [--key-file <path>]
  bun run apps/agent/server/provision.ts --teardown --manifest <path|-> [--repo OWNER/REPO] [--workflow-name NAME]
      [--purge-state | --identity-only] [--plan]

Profiles (default single-workflow):
  single-workflow   One IAM user per repository with the storage policy and one static access key,
                    written ONLY to a new 0600 file (never printed). For fro-bot/agent with isolate-agent.
  fro-bot-storage   GitHub OIDC provider, per-repository role and trust policy (short-lived credentials).

Repository:
  --repo OWNER/REPO       The consumer repository. Its numeric repository and owner IDs are read from the GitHub
                          API with \`gh api repos/OWNER/REPO\` and replace AGENT_REPOSITORY_* from the environment
                          (the flag wins; the override is reported by name, never by value).
  --workflow-name NAME    The workflow's display name, exactly its \`name:\` (e.g. "Fro Bot"; quote it when it has spaces).
                          The fro-bot-storage trust policy matches it as the OIDC \`workflow\` claim.
                          Replaces AGENT_WORKFLOW_NAME.

Required environment:
  AGENT_AWS_ACCESS_KEY_ID, AGENT_AWS_SECRET_ACCESS_KEY
  AGENT_AWS_REGION, AGENT_S3_BUCKET, AGENT_S3_EXPECTED_BUCKET_OWNER, AGENT_S3_PREFIX
  Without --repo: AGENT_REPOSITORY_OWNER, AGENT_REPOSITORY_NAME, AGENT_REPOSITORY_ID,
  AGENT_REPOSITORY_OWNER_ID, and AGENT_WORKFLOW_NAME (fro-bot-storage only)
  Optional: AGENT_AWS_SESSION_TOKEN, AGENT_S3_SESSION_PREFIX,
  AGENT_S3_METADATA_ARTIFACTS_PREFIX

single-workflow options:
  --key-file <path>  Where the new access key is written (exclusive create, mode 0600).
                     Default: ~/.config/infra/agent-storage/<user>.key.json
  --rotate-key       Mint a new key although one exists; the old key stays until you delete it.

Teardown reads the profile from the handoff manifest.

Examples:
  Provision:       bun run apps/agent/server/provision.ts --repo OWNER/REPO
  OIDC profile:    bun run apps/agent/server/provision.ts --profile fro-bot-storage --repo OWNER/REPO --workflow-name "Fro Bot"
  Force drift:     bun run apps/agent/server/provision.ts --force
  Provision plan:  bun run apps/agent/server/provision.ts --plan
  Rotate key:      bun run apps/agent/server/provision.ts --rotate-key
  Teardown plan:   bun run apps/agent/server/provision.ts --teardown --manifest handoff.json --plan
  Stdin manifest:  cat handoff.json | bun run apps/agent/server/provision.ts --teardown --manifest -
  Purge state:     bun run apps/agent/server/provision.ts --teardown --manifest handoff.json --purge-state
  Identity only:   bun run apps/agent/server/provision.ts --teardown --manifest handoff.json --identity-only   (role/user, keys and policy only; locks and sessions untouched)
`

interface ProvisionArguments {
  profile: AgentStorageProfile
  force: boolean
  plan: boolean
  rotateKey: boolean
  keyFile?: string
}

export function parseProvisionArguments(args: string[]): ProvisionArguments {
  const flags = new Set(['--force', '--plan', '--dry-run', '--rotate-key'])
  const valued = new Set(['--profile', '--key-file', '--repo', '--workflow-name'])
  const unknown: string[] = []
  for (const [index, argument] of args.entries()) {
    if (flags.has(argument) || valued.has(argument)) continue
    if (index > 0 && valued.has(args[index - 1] ?? '')) continue
    unknown.push(argument)
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown provision argument(s): ${unknown.join(', ')}. Supported: --profile --repo --workflow-name --force --plan --dry-run --rotate-key --key-file`,
    )
  }

  const profile = parseAgentStorageProfile(readArgumentValue(args, '--profile'))
  const rotateKey = args.includes('--rotate-key')
  const keyFile = readArgumentValue(args, '--key-file')
  if (profile !== 'single-workflow' && (rotateKey || keyFile !== undefined)) {
    throw new Error('--rotate-key and --key-file apply only to --profile single-workflow')
  }
  return {
    profile,
    force: args.includes('--force'),
    plan: args.includes('--plan') || args.includes('--dry-run'),
    rotateKey,
    ...(keyFile === undefined ? {} : {keyFile}),
  }
}

export interface RepositorySlug {
  owner: string
  repo: string
}

export interface GitHubRepositoryIdentity extends RepositorySlug {
  repositoryId: string
  repositoryOwnerId: string
}

// GitHub owners: alphanumerics and single hyphens, never a leading hyphen (ssh and gh treat that as an option).
const OWNER_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,38}$/i
// Repository names may start with a dot (`.github`) but never a hyphen, and `.` and `..` are path segments.
const REPO_NAME_PATTERN = /^[\w.][\w.-]{0,99}$/

export function parseRepositorySlug(value: string): RepositorySlug {
  const parts = value.split('/')
  const [owner, repo] = parts
  if (
    parts.length !== 2 ||
    owner === undefined ||
    repo === undefined ||
    !OWNER_PATTERN.test(owner) ||
    !REPO_NAME_PATTERN.test(repo) ||
    repo === '.' ||
    repo === '..'
  ) {
    throw new Error(
      `--repo must be OWNER/REPO (letters, digits, '-', '_', '.'; no leading '-'); got ${JSON.stringify(value)}`,
    )
  }
  return {owner, repo}
}

function positiveIntegerString(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
}

/** Runs `gh` with these arguments and returns stdout; rejects with gh's message on a nonzero exit. */
export type GhRunner = (args: string[]) => Promise<string>

async function runGhCommand(args: string[]): Promise<string> {
  const proc = Bun.spawn(['gh', ...args], {stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'})
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) throw new Error(stderr.trim() || `gh exited with code ${exitCode}`)
  return stdout
}

/** Reads the numeric repository and owner IDs (and canonical names) from `gh api repos/OWNER/REPO`. */
export async function resolveRepositoryWithGh(
  slug: RepositorySlug,
  runGh: GhRunner = runGhCommand,
): Promise<GitHubRepositoryIdentity> {
  const label = `${slug.owner}/${slug.repo}`
  let stdout: string
  try {
    stdout = await runGh(['api', `repos/${slug.owner}/${slug.repo}`])
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not read repository ${label} from GitHub with \`gh api\`: ${reason}`)
  }
  let body: unknown
  try {
    body = JSON.parse(stdout)
  } catch {
    throw new Error(`GitHub returned a response for ${label} that is not JSON`)
  }
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  const ownerRecord =
    typeof record.owner === 'object' && record.owner !== null ? (record.owner as Record<string, unknown>) : {}
  const repositoryId = positiveIntegerString(record.id)
  const repositoryOwnerId = positiveIntegerString(ownerRecord.id)
  const owner = typeof ownerRecord.login === 'string' && ownerRecord.login !== '' ? ownerRecord.login : undefined
  const repo = typeof record.name === 'string' && record.name !== '' ? record.name : undefined
  if (!repositoryId || !repositoryOwnerId || !owner || !repo) {
    throw new Error(`GitHub's response for ${label} did not carry a repository ID, owner ID, owner login and name`)
  }
  return {owner, repo, repositoryId, repositoryOwnerId}
}

export interface RepositoryFlagDeps {
  /** Replaces the `gh` subprocess in tests. */
  runGh?: GhRunner
  /** Where the resolution notices go (stderr by default; stdout carries the manifest). */
  log?: (line: string) => void
}

/**
 * Applies `--repo OWNER/REPO` and `--workflow-name NAME` over the environment: with `--repo` the repository
 * identity comes from GitHub and replaces AGENT_REPOSITORY_*; the flag wins over disagreeing values, which
 * are reported by name only. Returns a copy; without either flag it returns the environment as it was.
 */
export async function applyRepositoryFlags(
  args: string[],
  env: Partial<Record<string, string | undefined>>,
  deps: RepositoryFlagDeps = {},
): Promise<Partial<Record<string, string | undefined>>> {
  const repoFlag = readArgumentValue(args, '--repo')
  const workflowFlag = readArgumentValue(args, '--workflow-name')
  if (repoFlag === undefined && workflowFlag === undefined) return env

  const slug = repoFlag === undefined ? undefined : parseRepositorySlug(repoFlag)
  const workflowProblem = workflowFlag === undefined ? undefined : workflowNameProblem(workflowFlag)
  if (workflowFlag !== undefined && workflowProblem !== undefined) {
    throw new Error(
      `--workflow-name ${workflowProblem}; it is the workflow's display name (its \`name:\`); got ${JSON.stringify(workflowFlag)}`,
    )
  }

  const log = deps.log ?? (line => console.error(line))
  const next = {...env}
  if (slug !== undefined) {
    const identity = await resolveRepositoryWithGh(slug, deps.runGh)
    const resolved: Record<string, string> = {
      [AGENT_REPOSITORY_OWNER]: identity.owner,
      [AGENT_REPOSITORY_NAME]: identity.repo,
      [AGENT_REPOSITORY_ID]: identity.repositoryId,
      [AGENT_REPOSITORY_OWNER_ID]: identity.repositoryOwnerId,
    }
    const overridden = Object.entries(resolved)
      .filter(([name, value]) => {
        const current = env[name]?.trim()
        return current !== undefined && current !== '' && current !== value
      })
      .map(([name]) => name)
    Object.assign(next, resolved)
    log(`Repository ${identity.owner}/${identity.repo} resolved from GitHub (repository and owner IDs by \`gh api\`).`)
    if (overridden.length > 0) {
      log(`--repo ${repoFlag} overrides ${overridden.join(', ')} from the environment.`)
    }
  }
  if (workflowFlag !== undefined) {
    const current = env[AGENT_WORKFLOW_NAME]?.trim()
    next[AGENT_WORKFLOW_NAME] = workflowFlag
    if (current !== undefined && current !== '' && current !== workflowFlag) {
      log(`--workflow-name overrides ${AGENT_WORKFLOW_NAME} from the environment.`)
    }
  }
  return next
}

export async function main(
  args: string[] = Bun.argv.slice(2),
  inputEnv: Partial<Record<string, string | undefined>> = process.env,
  output: (line: string) => void = line => console.log(line),
  flagDeps: RepositoryFlagDeps = {},
): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    output(AGENT_USAGE)
    return
  }

  if (args.includes('--teardown')) {
    assertIdentityOnlyOptions({
      identityOnly: args.includes('--identity-only'),
      purgeState: args.includes('--purge-state'),
    })
    const unknown = args.filter(
      (argument: string, index: number) =>
        ![
          '--teardown',
          '--purge-state',
          '--identity-only',
          '--plan',
          '--dry-run',
          '--manifest',
          '--repo',
          '--workflow-name',
        ].includes(argument) &&
        (index === 0 || !['--manifest', '--repo', '--workflow-name'].includes(args[index - 1] ?? '')),
    )
    if (unknown.length > 0) {
      throw new Error(
        `Unknown teardown argument(s): ${unknown.join(', ')}. Supported: --teardown --manifest <path> [--repo OWNER/REPO] [--workflow-name NAME] [--purge-state | --identity-only] [--plan]`,
      )
    }

    const env = await applyRepositoryFlags(args, inputEnv, flagDeps)
    const manifestSource = readArgumentValue(args, '--manifest')
    if (!manifestSource) throw new Error('Teardown requires --manifest <path> or --manifest - for stdin')
    const manifestSourceValue = await readTeardownManifest(manifestSource)
    const purgeState = args.includes('--purge-state')
    const identityOnly = args.includes('--identity-only')
    const plan = args.includes('--plan') || args.includes('--dry-run')

    // A manifest without a profile is the original OIDC handoff.
    if ((manifestSourceValue as {profile?: unknown}).profile === 'single-workflow') {
      const repository = readRepositoryConfigFromEnv(env, {requireWorkflow: false})
      validateSingleWorkflowManifest(manifestSourceValue, repository)
      const result = await performSingleWorkflowTeardown({
        manifest: manifestSourceValue,
        repository,
        purgeState,
        identityOnly,
        plan,
        env,
        log: line => console.error(line),
      })
      reportTeardownResult(result, output)
      return
    }

    const repository = readRepositoryConfigFromEnv(env)
    const validated = validateTeardownManifest(manifestSourceValue, repository)
    const manifest = validated.manifest
    const client = createIamClientFromEnv(env)
    const s3Client = createS3ClientFromEnv(env, manifest.bucket_region)
    const result = await performTeardown({
      client,
      s3Client,
      manifest,
      repository,
      purgeState,
      identityOnly,
      plan,
      env,
    })
    reportTeardownResult(result, output)
    return
  }

  const parsed = parseProvisionArguments(args)
  const env = await applyRepositoryFlags(args, inputEnv, flagDeps)
  if (parsed.profile === 'single-workflow') {
    await performSingleWorkflowProvisioning({
      force: parsed.force,
      plan: parsed.plan,
      rotateKey: parsed.rotateKey,
      keyFile: parsed.keyFile,
      env,
      printLine: output,
    })
    return
  }
  await performProvisioning({
    force: parsed.force,
    plan: parsed.plan,
    env,
    printLine: output,
  })
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const env = process.env
    const secrets: RedactionSecret[] = [
      {name: 'agent-aws-access-key-id', content: env[AGENT_AWS_ACCESS_KEY_ID] ?? ''},
      {name: 'agent-aws-secret-access-key', content: env[AGENT_AWS_SECRET_ACCESS_KEY] ?? ''},
      {name: 'agent-aws-session-token', content: env[AGENT_AWS_SESSION_TOKEN] ?? ''},
    ]
    console.error(redactAwsError(error, secrets).message)
    process.exit(1)
  })
}
