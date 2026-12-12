import {buildAgentKeyLayout, KEY_LAYOUT_VERSION, type AgentKeyLayout} from './key-layout'

/**
 * The repo-scoped S3 storage policy, shared by the provisioner (which attaches it) and the CLI
 * (which reads it back and requires equality). Pure: no AWS SDK imports.
 */

export interface AgentStoragePolicyConfig {
  /** Role or IAM user name; also the inline policy name. */
  roleName: string
  bucket: string
  owner: string
  repo: string
  s3Prefix: string
}

export interface BuiltAgentStoragePolicy {
  policyName: string
  keyLayoutVersion: string
  layout: AgentKeyLayout
  document: Record<string, unknown>
}

/**
 * Builds the exact S3 action set used by fro-bot/agent's pinned adapter.
 *
 * Required: ListBucket (only for the session and lock prefixes), GetObject and
 * PutObject (session + locks), and DeleteObject (the exact coordination lock
 * objects: the Action lock the Action acquires and releases, and the
 * shared-checkout lock).
 * HeadObject rides on GetObject in the pinned adapter. GetObjectAttributes,
 * GetObjectVersion, GetObjectVersionAttributes, ListBucketVersions, and
 * GetBucketLocation are not used by the pinned adapter and are explicitly
 * denied. DeleteObjectVersion is never allowed and is explicitly denied on the
 * session prefix.
 */
export function buildAgentStoragePolicy(config: AgentStoragePolicyConfig): BuiltAgentStoragePolicy {
  const layout = buildAgentKeyLayout(config.owner, config.repo, config.s3Prefix)
  const bucketArn = `arn:aws:s3:::${config.bucket}`
  const sessionObjectArn = `${bucketArn}/${layout.sessionPrefix}*`
  const lockObjectArn = `${bucketArn}/${layout.lockKey}`
  const actionLockObjectArn = `${bucketArn}/${layout.actionLockKey}`

  return {
    policyName: config.roleName,
    keyLayoutVersion: KEY_LAYOUT_VERSION,
    layout,
    document: {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'AllowListRepoPrefixes',
          Effect: 'Allow',
          Action: ['s3:ListBucket'],
          Resource: [bucketArn],
          Condition: {
            StringLike: {
              's3:prefix': layout.listBucketPrefixes.map(prefix => `${prefix}*`),
            },
          },
        },
        {
          Sid: 'AllowSessionObjects',
          Effect: 'Allow',
          Action: ['s3:GetObject', 's3:PutObject'],
          Resource: [sessionObjectArn],
        },
        {
          Sid: 'AllowCoordinationLock',
          Effect: 'Allow',
          Action: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'],
          Resource: [lockObjectArn],
        },
        {
          Sid: 'AllowActionCoordinationLock',
          Effect: 'Allow',
          Action: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'],
          Resource: [actionLockObjectArn],
        },
        {
          Sid: 'DenySessionDeletes',
          Effect: 'Deny',
          Action: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
          Resource: [sessionObjectArn],
        },
        {
          Sid: 'DenyUnsupportedS3Actions',
          Effect: 'Deny',
          Action: [
            's3:GetBucketLocation',
            's3:GetObjectAttributes',
            's3:GetObjectVersion',
            's3:GetObjectVersionAttributes',
            's3:ListBucketVersions',
          ],
          Resource: [bucketArn, `${bucketArn}/*`],
        },
      ],
    },
  }
}

/** Keys whose value is a set: a bare string equals a one-element array. */
const SET_KEYS = new Set(['Action', 'Resource', 'NotAction', 'NotResource', 's3:prefix'])

function sortedUnique(values: readonly unknown[]): unknown[] {
  return values.map(value => canonicalize(value)).toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

/** IAM reads a bare string and a one-element array identically; arrays are order-insensitive sets. */
function canonicalize(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return sortedUnique(value)
  if (typeof value !== 'object' || value === null) {
    return key !== undefined && SET_KEYS.has(key) ? [value] : value
  }
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([entryKey, entry]) => {
        const next = canonicalize(entry, entryKey)
        return [entryKey, SET_KEYS.has(entryKey) && !Array.isArray(next) ? [next] : next]
      }),
  )
}

function parseDocument(document: unknown): unknown {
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

/**
 * Equality, not a ceiling: the read-back policy must equal the canonical one, Deny statements and
 * conditions included. Statement order, key order and one-element-array vs. string are normalized.
 */
export function storagePolicyMatches(actual: unknown, expected: unknown): boolean {
  const parsed = parseDocument(actual)
  if (typeof parsed !== 'object' || parsed === null) return false
  return JSON.stringify(canonicalize(parsed)) === JSON.stringify(canonicalize(expected))
}
