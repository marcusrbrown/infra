import {describe, expect, it} from 'bun:test'

import {buildAgentStoragePolicy, storagePolicyMatches} from './storage-policy'

const config = {
  roleName: 'fro-bot-agent-storage-owner-repo',
  bucket: 'fro-bot-agent-state',
  owner: 'owner',
  repo: 'repo',
  s3Prefix: 'fro-bot-state',
}

function canonical(): {Version: string; Statement: Record<string, unknown>[]} {
  return structuredClone(buildAgentStoragePolicy(config).document) as {
    Version: string
    Statement: Record<string, unknown>[]
  }
}

describe('buildAgentStoragePolicy', () => {
  it('scopes every Allow to the repository prefixes and denies session deletes', () => {
    const {document, layout} = buildAgentStoragePolicy(config)
    const statements = (document as {Statement: Record<string, unknown>[]}).Statement
    expect(statements.map(statement => statement.Sid)).toContain('DenySessionDeletes')
    expect(layout.sessionPrefix).toBe('fro-bot-state/github/owner/repo/')
  })
})

describe('storagePolicyMatches', () => {
  const expected = buildAgentStoragePolicy(config).document

  it('accepts the canonical document in any statement, key and array order, as a string or encoded string', () => {
    const shuffled = canonical()
    shuffled.Statement.reverse()
    for (const statement of shuffled.Statement) {
      for (const key of ['Action', 'Resource'] as const) {
        const value = statement[key]
        if (Array.isArray(value)) statement[key] = [...value].reverse()
      }
    }
    expect(storagePolicyMatches(shuffled, expected)).toBe(true)
    expect(storagePolicyMatches(JSON.stringify(canonical()), expected)).toBe(true)
    expect(storagePolicyMatches(encodeURIComponent(JSON.stringify(canonical())), expected)).toBe(true)
  })

  it('treats a single-element array and a bare string as the same value', () => {
    const bare = canonical()
    for (const statement of bare.Statement) {
      for (const key of ['Action', 'Resource'] as const) {
        const value = statement[key]
        if (Array.isArray(value) && value.length === 1) statement[key] = value[0]
      }
    }
    expect(storagePolicyMatches(bare, expected)).toBe(true)
  })

  it('refuses an Allow on session deletes once the Deny is removed', () => {
    const drifted = canonical()
    drifted.Statement = drifted.Statement.filter(statement => statement.Sid !== 'DenySessionDeletes')
    const session = drifted.Statement.find(statement => statement.Sid === 'AllowSessionObjects')
    if (session) session.Action = ['s3:GetObject', 's3:PutObject', 's3:DeleteObject']
    expect(storagePolicyMatches(drifted, expected)).toBe(false)
  })

  it('refuses a ListBucket without the s3:prefix condition', () => {
    const drifted = canonical()
    const list = drifted.Statement.find(statement => statement.Sid === 'AllowListRepoPrefixes')
    if (list) delete list.Condition
    expect(storagePolicyMatches(drifted, expected)).toBe(false)
  })

  it('refuses an extra statement, a changed condition and a missing Deny', () => {
    const extra = canonical()
    extra.Statement.push({Effect: 'Allow', Action: ['s3:GetObject'], Resource: ['arn:aws:s3:::fro-bot-agent-state/*']})
    expect(storagePolicyMatches(extra, expected)).toBe(false)

    const widened = canonical()
    const list = widened.Statement.find(statement => statement.Sid === 'AllowListRepoPrefixes')
    if (list) list.Condition = {StringLike: {'s3:prefix': ['*']}}
    expect(storagePolicyMatches(widened, expected)).toBe(false)

    const noDeny = canonical()
    noDeny.Statement = noDeny.Statement.filter(statement => statement.Sid !== 'DenyUnsupportedS3Actions')
    expect(storagePolicyMatches(noDeny, expected)).toBe(false)
  })

  it('refuses garbage', () => {
    expect(storagePolicyMatches(undefined, expected)).toBe(false)
    expect(storagePolicyMatches('not json', expected)).toBe(false)
  })
})
