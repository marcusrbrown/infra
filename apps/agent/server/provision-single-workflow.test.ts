import {mkdir, mkdtemp, rm, stat, symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {KEY_LAYOUT_VERSION} from '../src/key-layout'
import {
  AGENT_REPOSITORY_ID,
  AGENT_REPOSITORY_NAME,
  AGENT_REPOSITORY_OWNER,
  AGENT_REPOSITORY_OWNER_ID,
  auditAgentStorageUsers,
  buildAgentRoleName,
  buildAgentStoragePolicy,
  buildAgentUserName,
  buildGitHubOidcTrustPolicy,
  ensureAgentStorageUser,
  ensureAgentUserAccessKey,
  ensureAgentUserPolicy,
  main,
  performSingleWorkflowProvisioning,
  performSingleWorkflowTeardown,
  reportTeardownResult,
  type AgentBucketConfig,
  type AgentRepositoryConfig,
  type AgentSingleWorkflowManifest,
  type IAMClientLike,
  type S3ClientLike,
} from './provision'

interface CommandShape {
  constructor: {name: string}
  input: Record<string, unknown>
}

interface FakeCall {
  name: string
  input: Record<string, unknown>
}

const SECRET_SENTINEL = 'sentinel/SECRET+access/key/0123456789ABCDEFGHIJ'
const KEY_ID = 'AKIAFIXTURE000000001'
const ACCOUNT = '111122223333'

const repository: AgentRepositoryConfig = {
  owner: 'marcusrbrown',
  repo: 'infra',
  repositoryId: '1200110668',
  repositoryOwnerId: '831617',
  workflow: 'Fro Bot',
}

const bucketConfig: AgentBucketConfig = {
  bucket: 'fro-bot-agent-state-fixture',
  region: 'us-west-2',
  expectedBucketOwner: ACCOUNT,
  s3Prefix: 'fro-bot-state',
  sessionPrefix: 'fro-bot-state/github/marcusrbrown/infra',
  metadataArtifactsPrefix: 'fro-bot-state/github/marcusrbrown/infra/metadata',
}

const USER_NAME = 'fro-bot-agent-storage-marcusrbrown-infra'
const USER_ARN = `arn:aws:iam::${ACCOUNT}:user/${USER_NAME}`

function namedError(name: string, message = name): Error {
  const error = new Error(message)
  error.name = name
  return error
}

function managedTags(): {Key: string; Value: string}[] {
  return [
    {Key: 'owner', Value: repository.owner},
    {Key: 'repo', Value: repository.repo},
    {Key: 'repository_id', Value: repository.repositoryId},
    {Key: 'repository_owner_id', Value: repository.repositoryOwnerId},
    {Key: 'managed-by', Value: 'fro-bot-agent-storage'},
  ]
}

function canonicalPolicyDocument(): Record<string, unknown> {
  return buildAgentStoragePolicy({
    roleName: USER_NAME,
    bucket: bucketConfig.bucket,
    owner: repository.owner,
    repo: repository.repo,
    s3Prefix: bucketConfig.s3Prefix,
  }).document
}

interface FakeKey {
  AccessKeyId: string
  Status: 'Active' | 'Inactive'
  CreateDate: Date
}

interface IamState {
  user?: {UserName: string; Arn: string; Tags: {Key: string; Value: string}[]}
  policies: Map<string, string>
  attached: string[]
  groups: string[]
  keys: FakeKey[]
}

function makeIam(initial: Partial<IamState> = {}): {client: IAMClientLike; calls: FakeCall[]; state: IamState} {
  const state: IamState = {
    user: initial.user,
    policies: initial.policies ?? new Map(),
    attached: initial.attached ?? [],
    groups: initial.groups ?? [],
    keys: initial.keys ?? [],
  }
  const calls: FakeCall[] = []
  let nextKey = 100
  const send = async (command: CommandShape): Promise<unknown> => {
    const name = command.constructor.name
    const input = command.input
    calls.push({name, input})
    switch (name) {
      case 'GetUserCommand':
        if (!state.user) throw namedError('NoSuchEntity')
        return {User: state.user}
      case 'CreateUserCommand':
        state.user = {
          UserName: String(input.UserName),
          Arn: `arn:aws:iam::${ACCOUNT}:user/${String(input.UserName)}`,
          Tags: input.Tags as {Key: string; Value: string}[],
        }
        return {User: state.user}
      case 'TagUserCommand':
        if (!state.user) throw namedError('NoSuchEntity')
        state.user = {...state.user, Tags: input.Tags as {Key: string; Value: string}[]}
        return {}
      case 'ListUserPoliciesCommand':
        return {PolicyNames: [...state.policies.keys()], IsTruncated: false}
      case 'GetUserPolicyCommand': {
        const document = state.policies.get(String(input.PolicyName))
        if (document === undefined) throw namedError('NoSuchEntity')
        return {UserName: input.UserName, PolicyName: input.PolicyName, PolicyDocument: encodeURIComponent(document)}
      }
      case 'PutUserPolicyCommand':
        state.policies.set(String(input.PolicyName), String(input.PolicyDocument))
        return {}
      case 'DeleteUserPolicyCommand':
        state.policies.delete(String(input.PolicyName))
        return {}
      case 'ListAttachedUserPoliciesCommand':
        return {AttachedPolicies: state.attached.map(PolicyArn => ({PolicyArn})), IsTruncated: false}
      case 'ListGroupsForUserCommand':
        return {Groups: state.groups.map(GroupName => ({GroupName})), IsTruncated: false}
      case 'ListAccessKeysCommand':
        return {
          AccessKeyMetadata: state.keys.map(key => ({UserName: input.UserName, ...key})),
          IsTruncated: false,
        }
      case 'CreateAccessKeyCommand': {
        nextKey += 1
        const key: FakeKey = {
          AccessKeyId: `AKIAFIXTURE${String(nextKey).padStart(9, '0')}`,
          Status: 'Active',
          CreateDate: new Date(),
        }
        state.keys.push(key)
        return {
          AccessKey: {
            UserName: input.UserName,
            AccessKeyId: key.AccessKeyId,
            SecretAccessKey: SECRET_SENTINEL,
            Status: 'Active',
          },
        }
      }
      case 'DeleteAccessKeyCommand':
        state.keys = state.keys.filter(key => key.AccessKeyId !== input.AccessKeyId)
        return {}
      case 'DeleteUserCommand':
        if (state.keys.length > 0 || state.policies.size > 0) throw namedError('DeleteConflict')
        state.user = undefined
        return {}
      case 'ListUsersCommand':
        return {Users: state.user ? [{UserName: state.user.UserName}] : [], IsTruncated: false}
      case 'ListUserTagsCommand':
        return {Tags: state.user?.Tags ?? [], IsTruncated: false}
      default:
        throw new Error(`Unexpected IAM command: ${name}`)
    }
  }
  return {client: {send: send as unknown as IAMClientLike['send']}, calls, state}
}

const canonicalLifecycleRules = [
  {
    ID: 'fro-bot-agent-session-90d',
    Filter: {Prefix: 'fro-bot-state/github/marcusrbrown/infra/'},
    Status: 'Enabled',
    Expiration: {Days: 90},
  },
  {
    ID: 'fro-bot-agent-metadata-30d',
    Filter: {Prefix: 'fro-bot-state/github/marcusrbrown/infra/metadata/'},
    Status: 'Enabled',
    Expiration: {Days: 30},
  },
  {
    ID: 'fro-bot-agent-noncurrent-30d',
    Filter: {Prefix: ''},
    Status: 'Enabled',
    NoncurrentVersionExpiration: {NoncurrentDays: 30},
  },
  {
    ID: 'fro-bot-agent-abort-mpu-7d',
    Filter: {Prefix: ''},
    Status: 'Enabled',
    AbortIncompleteMultipartUpload: {DaysAfterInitiation: 7},
  },
]

function makeS3(failOn: ReadonlySet<string> = new Set()): {
  client: S3ClientLike
  calls: FakeCall[]
  deleted: Record<string, unknown>[]
} {
  const calls: FakeCall[] = []
  const deleted: Record<string, unknown>[] = []
  const send = async (command: CommandShape): Promise<unknown> => {
    const name = command.constructor.name
    calls.push({name, input: command.input})
    if (failOn.has(name)) throw namedError('AccessDenied', `${name} denied`)
    switch (name) {
      case 'HeadBucketCommand':
        return {BucketRegion: bucketConfig.region}
      case 'GetPublicAccessBlockCommand':
        return {
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        }
      case 'GetBucketVersioningCommand':
        return {Status: 'Enabled'}
      case 'GetBucketEncryptionCommand':
        return {
          ServerSideEncryptionConfiguration: {Rules: [{ApplyServerSideEncryptionByDefault: {SSEAlgorithm: 'AES256'}}]},
        }
      case 'GetBucketPolicyCommand':
        return {
          Policy: JSON.stringify({
            Version: '2012-10-17',
            Statement: [
              {
                Sid: 'DenyInsecureTransport',
                Effect: 'Deny',
                Principal: '*',
                Action: 's3:*',
                Resource: [`arn:aws:s3:::${bucketConfig.bucket}`, `arn:aws:s3:::${bucketConfig.bucket}/*`],
                Condition: {Bool: {'aws:SecureTransport': 'false'}},
              },
            ],
          }),
        }
      case 'GetBucketLifecycleConfigurationCommand':
        return {Rules: canonicalLifecycleRules}
      case 'DeleteObjectCommand':
      case 'DeleteObjectsCommand':
        deleted.push(command.input)
        return {}
      case 'ListObjectVersionsCommand':
        return {Versions: [{Key: 'fro-bot-state/github/marcusrbrown/infra/s.json', VersionId: 'v1'}], DeleteMarkers: []}
      default:
        throw new Error(`Unexpected S3 command: ${name}`)
    }
  }
  return {client: {send: send as unknown as S3ClientLike['send']}, calls, deleted}
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agent-single-workflow-'))
})
afterEach(async () => {
  await rm(dir, {recursive: true, force: true})
})

describe('buildAgentUserName', () => {
  it('matches the role naming and hashes names beyond the IAM limit', () => {
    expect(buildAgentUserName('marcusrbrown', 'infra')).toBe(USER_NAME)
    const long = buildAgentUserName('marcusrbrown', 'a-very-long-repository-name-that-exceeds-the-iam-limit')
    expect(long.length).toBeLessThanOrEqual(64)
    expect(long).toBe(buildAgentRoleName('marcusrbrown', 'a-very-long-repository-name-that-exceeds-the-iam-limit'))
  })
})

describe('repository name validation', () => {
  const trust = (owner: string, repo: string) =>
    buildGitHubOidcTrustPolicy({...repository, owner, repo}, 'arn:aws:iam::111122223333:oidc-provider/fixture')

  it.each(['.github', '.dotfiles', 'a', 'infra', 'my.repo', 'my_repo', 'a-b', 'repo.', 'x'.repeat(100)])(
    'accepts repository name %s',
    repo => {
      expect(() => trust('marcusrbrown', repo)).not.toThrow()
    },
  )

  it.each(['.', '..', 'a/b', '*', '?', 'a*', '', 'x'.repeat(101), 'a b', 'a@b', '.github/'])(
    'rejects repository name %j',
    repo => {
      expect(() => trust('marcusrbrown', repo)).toThrow(/repo must be a single GitHub path segment/)
    },
  )

  it.each(['.github', '-a', 'a-', 'a/b', '*', '?', ''])('rejects owner %j', owner => {
    expect(() => trust(owner, 'infra')).toThrow(/owner must be a single GitHub path segment/)
  })

  it.each(['marcusrbrown', 'fro-bot', 'a', 'a'.repeat(39)])('still accepts owner %s', owner => {
    expect(() => trust(owner, 'infra')).not.toThrow()
  })
})

describe('dot-prefixed repository (fro-bot/.github)', () => {
  const dotRepository: AgentRepositoryConfig = {...repository, owner: 'fro-bot', repo: '.github'}
  const dotUserName = 'fro-bot-agent-storage-fro-bot-.github'
  const dotBucket: AgentBucketConfig = {
    ...bucketConfig,
    sessionPrefix: 'fro-bot-state/github/fro-bot/.github',
    metadataArtifactsPrefix: 'fro-bot-state/github/fro-bot/.github/metadata',
  }

  it('derives the IAM user name within the 64 character limit', () => {
    expect(buildAgentUserName('fro-bot', '.github')).toBe(dotUserName)
    expect(dotUserName.length).toBeLessThanOrEqual(64)
  })

  it('scopes the policy to the verbatim session prefix and lock keys', () => {
    const {layout, document} = buildAgentStoragePolicy({
      roleName: dotUserName,
      bucket: bucketConfig.bucket,
      owner: 'fro-bot',
      repo: '.github',
      s3Prefix: 'fro-bot-state',
    })
    expect(layout.sessionPrefix).toBe('fro-bot-state/github/fro-bot/.github/')
    expect(layout.lockKey).toBe('fro-bot-state/coordination/fro-bot/.github/locks/repo.json')
    expect(layout.actionLockKey).toBe('fro-bot-state/coordination/fro-bot/.github/locks/action.json')
    const resources = JSON.stringify(document)
    expect(resources).toContain(`arn:aws:s3:::${bucketConfig.bucket}/fro-bot-state/github/fro-bot/.github/*`)
    expect(resources).toContain(
      `arn:aws:s3:::${bucketConfig.bucket}/fro-bot-state/coordination/fro-bot/.github/locks/repo.json`,
    )
  })

  it('plans end to end with injected clients and no mutation', async () => {
    const iam = makeIam()
    const s3 = makeS3()
    const printed: string[] = []
    const logs: string[] = []
    const manifest = await performSingleWorkflowProvisioning({
      client: iam.client,
      s3Client: s3.client,
      repository: dotRepository,
      bucket: dotBucket,
      keyFile: join(dir, 'dot-key.json'),
      plan: true,
      env: {},
      printLine: line => printed.push(line),
      log: line => logs.push(line),
    })
    expect(iam.calls.filter(call => /^(?:Create|Put|Tag|Delete)/.test(call.name))).toEqual([])
    expect(manifest).toMatchObject({
      owner: 'fro-bot',
      repo: '.github',
      user_name: dotUserName,
      user_arn: `arn:aws:iam::${ACCOUNT}:user/${dotUserName}`,
      policy_name: dotUserName,
      session_prefix: 'fro-bot-state/github/fro-bot/.github/',
      lock_key: 'fro-bot-state/coordination/fro-bot/.github/locks/repo.json',
    })
    expect(logs.join('\n')).toContain(dotUserName)
  })
})

describe('ensureAgentStorageUser', () => {
  it('creates an absent user with the managed tags', async () => {
    const iam = makeIam()
    const result = await ensureAgentStorageUser(iam.client, repository)
    expect(result).toEqual({classification: 'absent', changed: true, userName: USER_NAME, userArn: USER_ARN})
    const create = iam.calls.find(call => call.name === 'CreateUserCommand')
    expect(create?.input.Tags).toEqual(managedTags())
  })

  it('is a no-op for a canonical user', async () => {
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
    const result = await ensureAgentStorageUser(iam.client, repository)
    expect(result.classification).toBe('current')
    expect(result.changed).toBe(false)
    expect(iam.calls.some(call => call.name === 'CreateUserCommand' || call.name === 'TagUserCommand')).toBe(false)
  })

  it('halts on a user not managed by this provisioner, even with force', async () => {
    const tags = managedTags().map(tag => (tag.Key === 'managed-by' ? {...tag, Value: 'someone-else'} : tag))
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: tags}})
    await expect(ensureAgentStorageUser(iam.client, repository, {force: true, log: () => {}})).rejects.toThrow(
      /foreign/i,
    )
    expect(iam.calls.some(call => call.name === 'TagUserCommand')).toBe(false)
  })

  it('halts when the user carries extra grants (other inline policy, attached policy, group)', async () => {
    for (const extra of [
      {policies: new Map([['sneaky', '{}']])},
      {attached: ['arn:aws:iam::aws:policy/AdministratorAccess']},
      {groups: ['admins']},
    ]) {
      const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}, ...extra})
      await expect(ensureAgentStorageUser(iam.client, repository, {force: true, log: () => {}})).rejects.toThrow(
        /foreign|extra|grant/i,
      )
    }
  })

  it('halts on managed drift without force and converges tags with force', async () => {
    const tags = managedTags().filter(tag => tag.Key !== 'repository_id')
    const halted = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: tags}})
    await expect(ensureAgentStorageUser(halted.client, repository, {log: () => {}})).rejects.toThrow(/--force/)
    expect(halted.calls.some(call => call.name === 'TagUserCommand')).toBe(false)

    const forced = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: tags}})
    const result = await ensureAgentStorageUser(forced.client, repository, {force: true})
    expect(result.classification).toBe('managed-drift')
    expect(forced.state.user?.Tags).toEqual(managedTags())
  })
})

describe('ensureAgentUserPolicy', () => {
  const config = {
    roleName: USER_NAME,
    bucket: bucketConfig.bucket,
    owner: repository.owner,
    repo: repository.repo,
    s3Prefix: bucketConfig.s3Prefix,
  }

  it('attaches the unchanged storage policy document as the inline policy', async () => {
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
    const result = await ensureAgentUserPolicy(iam.client, config)
    expect(result.classification).toBe('absent')
    const put = iam.calls.find(call => call.name === 'PutUserPolicyCommand')
    expect(put?.input.UserName).toBe(USER_NAME)
    expect(put?.input.PolicyName).toBe(USER_NAME)
    expect(JSON.parse(String(put?.input.PolicyDocument))).toEqual(canonicalPolicyDocument())
  })

  it('does not write when current and halts on drift without force', async () => {
    const current = makeIam({
      user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()},
      policies: new Map([[USER_NAME, JSON.stringify(canonicalPolicyDocument())]]),
    })
    expect((await ensureAgentUserPolicy(current.client, config)).changed).toBe(false)
    expect(current.calls.some(call => call.name === 'PutUserPolicyCommand')).toBe(false)

    const drifted = makeIam({
      user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()},
      policies: new Map([[USER_NAME, JSON.stringify({Version: '2012-10-17', Statement: []})]]),
    })
    await expect(ensureAgentUserPolicy(drifted.client, config, {log: () => {}})).rejects.toThrow(/--force/)
    const forced = await ensureAgentUserPolicy(drifted.client, config, {force: true})
    expect(forced.classification).toBe('managed-drift')
  })
})

function failingFileOps(overrides: {rm?: () => Promise<void>} = {}) {
  return {
    open: (async () => ({
      chmod: async () => {},
      writeFile: async () => {
        throw new Error('disk full')
      },
      sync: async () => {},
      close: async () => {},
    })) as never,
    rm: (overrides.rm ?? (async () => {})) as never,
  }
}

describe('ensureAgentUserAccessKey', () => {
  it('mints the first key into a new 0600 file and never returns key material', async () => {
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
    const keyFile = join(dir, 'nested', 'key.json')
    const logs: string[] = []
    const result = await ensureAgentUserAccessKey(iam.client, {
      userName: USER_NAME,
      keyFile,
      log: line => logs.push(line),
    })

    expect(result.minted).toBe(true)
    expect(result.keyFile).toBe(keyFile)
    expect(result.fingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(result)).not.toContain(SECRET_SENTINEL)
    expect(logs.join('\n')).not.toContain(SECRET_SENTINEL)
    expect(logs.join('\n')).toContain(keyFile)

    const info = await stat(keyFile)
    expect(info.mode & 0o777).toBe(0o600)
    const dirInfo = await stat(join(dir, 'nested'))
    expect(dirInfo.mode & 0o077).toBe(0)
    const written = JSON.parse(await Bun.file(keyFile).text()) as Record<string, string>
    expect(written.secret_access_key).toBe(SECRET_SENTINEL)
    expect(written.user_name).toBe(USER_NAME)
    expect(written.access_key_id).toMatch(/^AKIA/)
  })

  it('does not mint when a key exists unless rotation is requested', async () => {
    const existing: FakeKey = {AccessKeyId: KEY_ID, Status: 'Active', CreateDate: new Date('2026-01-01T00:00:00Z')}
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}, keys: [existing]})
    const keyFile = join(dir, 'key.json')
    const result = await ensureAgentUserAccessKey(iam.client, {userName: USER_NAME, keyFile, log: () => {}})
    expect(result).toMatchObject({minted: false, existingKeys: 1})
    expect(iam.calls.some(call => call.name === 'CreateAccessKeyCommand')).toBe(false)
    expect(await Bun.file(keyFile).exists()).toBe(false)
  })

  it('rotates by creating a second key and leaves the old one for the operator', async () => {
    const existing: FakeKey = {AccessKeyId: KEY_ID, Status: 'Active', CreateDate: new Date('2026-01-01T00:00:00Z')}
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}, keys: [existing]})
    const logs: string[] = []
    const result = await ensureAgentUserAccessKey(iam.client, {
      userName: USER_NAME,
      keyFile: join(dir, 'key.json'),
      rotate: true,
      log: line => logs.push(line),
    })
    expect(result.minted).toBe(true)
    expect(iam.state.keys).toHaveLength(2)
    expect(iam.calls.some(call => call.name === 'DeleteAccessKeyCommand')).toBe(false)
    expect(logs.join('\n')).toMatch(/delete the previous key/i)
    expect(logs.join('\n')).not.toContain(KEY_ID)
  })

  it('refuses to rotate at the two-key IAM limit', async () => {
    const keys: FakeKey[] = [
      {AccessKeyId: KEY_ID, Status: 'Active', CreateDate: new Date()},
      {AccessKeyId: `${KEY_ID}2`, Status: 'Active', CreateDate: new Date()},
    ]
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}, keys})
    await expect(
      ensureAgentUserAccessKey(iam.client, {userName: USER_NAME, keyFile: join(dir, 'key.json'), rotate: true}),
    ).rejects.toThrow(/two access keys/i)
    expect(iam.calls.some(call => call.name === 'CreateAccessKeyCommand')).toBe(false)
  })

  it('refuses an existing key file and a symlinked path before creating any key', async () => {
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
    const existingFile = join(dir, 'exists.json')
    await Bun.write(existingFile, 'x')
    await expect(ensureAgentUserAccessKey(iam.client, {userName: USER_NAME, keyFile: existingFile})).rejects.toThrow(
      /already exists/i,
    )

    const link = join(dir, 'link.json')
    await symlink(join(dir, 'elsewhere.json'), link)
    await expect(ensureAgentUserAccessKey(iam.client, {userName: USER_NAME, keyFile: link})).rejects.toThrow(
      /already exists/i,
    )
    expect(iam.calls.some(call => call.name === 'CreateAccessKeyCommand')).toBe(false)
  })

  it('removes the placeholder file when key creation fails', async () => {
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
    const failing: IAMClientLike = {
      send: (async (command: CommandShape) => {
        if (command.constructor.name === 'CreateAccessKeyCommand') throw namedError('LimitExceeded', 'nope')
        return iam.client.send(command as never)
      }) as unknown as IAMClientLike['send'],
    }
    const keyFile = join(dir, 'key.json')
    await expect(ensureAgentUserAccessKey(failing, {userName: USER_NAME, keyFile})).rejects.toThrow(/nope/)
    expect(await Bun.file(keyFile).exists()).toBe(false)
  })

  describe('rollback when the key file cannot be written', () => {
    it('deletes the new key and says so when the write fails', async () => {
      const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
      await expect(
        ensureAgentUserAccessKey(iam.client, {
          userName: USER_NAME,
          keyFile: join(dir, 'key.json'),
          fileOps: failingFileOps(),
          log: () => {},
        }),
      ).rejects.toThrow(/new access key .* was deleted/i)
      expect(iam.state.keys).toHaveLength(0)
    })

    it('names the live key and the manual revoke step when the delete also fails, without key material', async () => {
      const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
      const flaky: IAMClientLike = {
        send: (async (command: CommandShape) => {
          if (command.constructor.name === 'DeleteAccessKeyCommand') throw namedError('ServiceFailure', 'iam down')
          return iam.client.send(command as never)
        }) as unknown as IAMClientLike['send'],
      }
      let failure: unknown
      try {
        await ensureAgentUserAccessKey(flaky, {
          userName: USER_NAME,
          keyFile: join(dir, 'key.json'),
          fileOps: failingFileOps(),
          log: () => {},
        })
      } catch (error) {
        failure = error
      }
      const message = failure instanceof Error ? failure.message : ''
      const mintedId = iam.state.keys[0]?.AccessKeyId ?? 'missing'
      expect(message).toMatch(/remains active/i)
      expect(message).toContain(mintedId)
      expect(message).toContain(`aws iam delete-access-key --user-name ${USER_NAME} --access-key-id ${mintedId}`)
      expect(message).not.toContain(SECRET_SENTINEL)
      expect(message).not.toMatch(/was deleted/i)
    })

    it('still attempts the key delete when removing the file fails', async () => {
      const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
      const keyFile = join(dir, 'key.json')
      await expect(
        ensureAgentUserAccessKey(iam.client, {
          userName: USER_NAME,
          keyFile,
          fileOps: failingFileOps({
            rm: async () => {
              throw new Error('EPERM')
            },
          }),
          log: () => {},
        }),
      ).rejects.toThrow(
        new RegExp(`${keyFile.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}.*could not be removed`, 's'),
      )
      expect(iam.calls.some(call => call.name === 'DeleteAccessKeyCommand')).toBe(true)
      expect(iam.state.keys).toHaveLength(0)
    })
  })

  it('creates nothing in plan mode', async () => {
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
    const logs: string[] = []
    const keyFile = join(dir, 'key.json')
    const result = await ensureAgentUserAccessKey(iam.client, {
      userName: USER_NAME,
      keyFile,
      plan: true,
      log: line => logs.push(line),
    })
    expect(result.minted).toBe(false)
    expect(iam.calls.some(call => call.name === 'CreateAccessKeyCommand')).toBe(false)
    expect(await Bun.file(keyFile).exists()).toBe(false)
    expect(logs.join('\n')).toMatch(/would mint/i)
  })
})

describe('performSingleWorkflowProvisioning', () => {
  it('provisions user, policy and key, and emits a profile manifest without key material', async () => {
    const iam = makeIam()
    const s3 = makeS3()
    const printed: string[] = []
    const logs: string[] = []
    const keyFile = join(dir, 'key.json')

    const manifest = await performSingleWorkflowProvisioning({
      client: iam.client,
      s3Client: s3.client,
      repository,
      bucket: bucketConfig,
      keyFile,
      env: {},
      printLine: line => printed.push(line),
      log: line => logs.push(line),
    })

    expect(manifest).toMatchObject({
      profile: 'single-workflow',
      owner: 'marcusrbrown',
      repo: 'infra',
      bucket: bucketConfig.bucket,
      bucket_region: 'us-west-2',
      expected_bucket_owner: ACCOUNT,
      s3_prefix: 'fro-bot-state',
      session_prefix: 'fro-bot-state/github/marcusrbrown/infra/',
      lock_key: 'fro-bot-state/coordination/marcusrbrown/infra/locks/repo.json',
      user_name: USER_NAME,
      user_arn: USER_ARN,
      policy_name: USER_NAME,
      action_ref_verified: true,
      key_layout_version: KEY_LAYOUT_VERSION,
    })
    expect(manifest.access_key_fingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(printed).toEqual([JSON.stringify(manifest)])
    expect(JSON.stringify(manifest)).not.toContain(SECRET_SENTINEL)
    expect(printed.join('\n')).not.toContain(SECRET_SENTINEL)
    expect(logs.join('\n')).not.toContain(SECRET_SENTINEL)
    expect(logs.join('\n')).toContain(keyFile)
    expect(await Bun.file(keyFile).text()).toContain(SECRET_SENTINEL)

    const iamNames = iam.calls.map(call => call.name)
    expect(iamNames.some(name => /OpenIDConnect|Role/.test(name))).toBe(false)
  })

  it('is idempotent: a second run mints no key and changes nothing', async () => {
    const iam = makeIam()
    const s3 = makeS3()
    const deps = {client: iam.client, s3Client: s3.client, repository, bucket: bucketConfig, env: {}}
    await performSingleWorkflowProvisioning({...deps, keyFile: join(dir, 'a.json'), printLine: () => {}, log: () => {}})
    const callsBefore = iam.calls.length
    const second = await performSingleWorkflowProvisioning({
      ...deps,
      keyFile: join(dir, 'b.json'),
      printLine: () => {},
      log: () => {},
    })
    expect(second.access_key_fingerprint).toBeUndefined()
    expect(iam.state.keys).toHaveLength(1)
    const mutating = iam.calls.slice(callsBefore).filter(call => /^(?:Create|Put|Tag|Delete)/.test(call.name))
    expect(mutating).toEqual([])
    expect(await Bun.file(join(dir, 'b.json')).exists()).toBe(false)
  })

  it('plan reads state and issues no mutation or key file', async () => {
    const iam = makeIam()
    const s3 = makeS3()
    const logs: string[] = []
    const printed: string[] = []
    const keyFile = join(dir, 'key.json')
    await performSingleWorkflowProvisioning({
      client: iam.client,
      s3Client: s3.client,
      repository,
      bucket: bucketConfig,
      keyFile,
      plan: true,
      env: {},
      printLine: line => printed.push(line),
      log: line => logs.push(line),
    })
    expect(iam.calls.filter(call => /^(?:Create|Put|Tag|Delete)/.test(call.name))).toEqual([])
    expect(await Bun.file(keyFile).exists()).toBe(false)
    expect(logs.join('\n')).toMatch(/would create IAM user/i)
    expect(printed).toHaveLength(1)
  })
})

function teardownManifest(): AgentSingleWorkflowManifest {
  return {
    profile: 'single-workflow',
    owner: repository.owner,
    repo: repository.repo,
    repository_id: repository.repositoryId,
    repository_owner_id: repository.repositoryOwnerId,
    bucket: bucketConfig.bucket,
    bucket_region: bucketConfig.region,
    expected_bucket_owner: ACCOUNT,
    s3_prefix: 'fro-bot-state',
    session_prefix: 'fro-bot-state/github/marcusrbrown/infra/',
    lock_key: 'fro-bot-state/coordination/marcusrbrown/infra/locks/repo.json',
    user_name: USER_NAME,
    user_arn: USER_ARN,
    policy_name: USER_NAME,
    action_ref_verified: true,
    key_layout_version: KEY_LAYOUT_VERSION,
  }
}

function provisionedIam(): ReturnType<typeof makeIam> {
  return makeIam({
    user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()},
    policies: new Map([[USER_NAME, JSON.stringify(canonicalPolicyDocument())]]),
    keys: [{AccessKeyId: KEY_ID, Status: 'Active', CreateDate: new Date()}],
  })
}

describe('performSingleWorkflowTeardown', () => {
  it('deletes keys, policy, user and locks, retaining session state by default', async () => {
    const iam = provisionedIam()
    const s3 = makeS3()
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      env: {},
      log: () => {},
    })
    expect(result).toMatchObject({
      planned: false,
      userDeleted: true,
      policyDeleted: true,
      accessKeysDeleted: 1,
      lockDeleted: true,
      stateRetained: true,
      sharedResourcesPreserved: true,
    })
    expect(iam.state.user).toBeUndefined()
    const order = iam.calls.map(call => call.name)
    expect(order.indexOf('DeleteAccessKeyCommand')).toBeLessThan(order.indexOf('DeleteUserCommand'))
    expect(s3.calls.some(call => call.name === 'ListObjectVersionsCommand')).toBe(false)
  })

  it('identity-only deletes keys, policy and user, and touches no lock or session object', async () => {
    const iam = provisionedIam()
    const s3 = makeS3()
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      identityOnly: true,
      env: {},
      log: () => {},
    })
    expect(result).toMatchObject({
      planned: false,
      userDeleted: true,
      policyDeleted: true,
      accessKeysDeleted: 1,
      lockDeleted: false,
      sessionObjectsPurged: false,
      stateRetained: true,
      incomplete: [],
    })
    expect(iam.state.user).toBeUndefined()
    expect(s3.calls.some(call => /^(?:DeleteObject|DeleteObjects|ListObjectVersions)Command$/.test(call.name))).toBe(
      false,
    )
  })

  it('identity-only plan names the identity and says locks and sessions are retained', async () => {
    const iam = provisionedIam()
    const s3 = makeS3()
    const logs: string[] = []
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      identityOnly: true,
      plan: true,
      env: {},
      log: line => logs.push(line),
    })
    const text = logs.join('\n')
    expect(result.planned).toBe(true)
    expect(text).toMatch(/would delete IAM inline policy .* and user/i)
    expect(text).toMatch(/would retain.*lock/i)
    expect(text).not.toMatch(/would delete .*locks\//i)
    expect(iam.calls.some(call => call.name.startsWith('Delete'))).toBe(false)
  })

  it('identity-only with purgeState is an error before any call', async () => {
    const iam = provisionedIam()
    await expect(
      performSingleWorkflowTeardown({
        client: iam.client,
        s3Client: makeS3().client,
        manifest: teardownManifest(),
        repository,
        identityOnly: true,
        purgeState: true,
        env: {},
        log: () => {},
      }),
    ).rejects.toThrow(/identity-only.*purge-state|purge-state.*identity-only/i)
    expect(iam.calls).toHaveLength(0)
  })

  it('purges session objects only with purgeState', async () => {
    const iam = provisionedIam()
    const s3 = makeS3()
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      purgeState: true,
      env: {},
      log: () => {},
    })
    expect(result.sessionObjectsPurged).toBe(true)
    expect(result.stateRetained).toBe(false)
  })

  it('plan reports without mutating', async () => {
    const iam = provisionedIam()
    const s3 = makeS3()
    const logs: string[] = []
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      plan: true,
      env: {},
      log: line => logs.push(line),
    })
    expect(result.planned).toBe(true)
    expect(iam.calls.some(call => call.name.startsWith('Delete'))).toBe(false)
    expect(s3.calls.some(call => call.name.startsWith('Delete'))).toBe(false)
    expect(logs.join('\n')).toMatch(/would delete 1 access key/i)
  })

  it('refuses a user whose tags do not match the repository', async () => {
    const tags = managedTags().map(tag => (tag.Key === 'repository_id' ? {...tag, Value: '999'} : tag))
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: tags}})
    const s3 = makeS3()
    await expect(
      performSingleWorkflowTeardown({
        client: iam.client,
        s3Client: s3.client,
        manifest: teardownManifest(),
        repository,
        env: {},
        log: () => {},
      }),
    ).rejects.toThrow(/refus/i)
    expect(iam.calls.some(call => call.name.startsWith('Delete'))).toBe(false)
    expect(s3.calls.some(call => call.name === 'DeleteObjectCommand')).toBe(false)
  })

  it('refuses a manifest naming another user before touching AWS', async () => {
    const iam = provisionedIam()
    const s3 = makeS3()
    await expect(
      performSingleWorkflowTeardown({
        client: iam.client,
        s3Client: s3.client,
        manifest: {...teardownManifest(), user_name: 'some-other-user'},
        repository,
        env: {},
        log: () => {},
      }),
    ).rejects.toThrow(/user_name|does not match/i)
    expect(iam.calls).toEqual([])
    expect(s3.calls).toEqual([])
  })

  it('finishes the IAM cleanup and reports a failed purge as incomplete', async () => {
    const iam = provisionedIam()
    const s3 = makeS3(new Set(['ListObjectVersionsCommand']))
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      purgeState: true,
      env: {},
      log: () => {},
    })
    expect(iam.state.user).toBeUndefined()
    expect(result.userDeleted).toBe(true)
    expect(result.incomplete).toHaveLength(1)
    expect(result.incomplete[0]).toMatch(/session purge failed/)
    expect(result.incomplete[0]).toContain(teardownManifest().session_prefix)
  })

  it('reports a failed lock deletion as incomplete, naming the objects that remain', async () => {
    const iam = provisionedIam()
    const s3 = makeS3(new Set(['DeleteObjectCommand']))
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      env: {},
      log: () => {},
    })
    expect(iam.state.user).toBeUndefined()
    expect(result.incomplete.join('\n')).toMatch(/lock deletion failed/)
    expect(result.incomplete.join('\n')).toContain(teardownManifest().lock_key)
  })

  it('is safe to re-run when the user is already gone', async () => {
    const iam = makeIam()
    const s3 = makeS3()
    const result = await performSingleWorkflowTeardown({
      client: iam.client,
      s3Client: s3.client,
      manifest: teardownManifest(),
      repository,
      env: {},
      log: () => {},
    })
    expect(result.userDeleted).toBe(false)
    expect(result.accessKeysDeleted).toBe(0)
  })
})

describe('reportTeardownResult', () => {
  const base = {
    planned: false,
    stateRetained: true,
    sharedResourcesPreserved: true,
  }

  it('prints the result and succeeds when nothing remains', () => {
    const lines: string[] = []
    expect(() => reportTeardownResult({...base, incomplete: []}, line => lines.push(line))).not.toThrow()
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({planned: false})
  })

  it('prints the result, then fails nonzero naming what remains', () => {
    const lines: string[] = []
    expect(() =>
      reportTeardownResult({...base, incomplete: ['session purge failed: denied (prefix p/)']}, line =>
        lines.push(line),
      ),
    ).toThrow(/teardown incomplete.*session purge failed.*re-run/is)
    expect(lines).toHaveLength(1)
  })
})

describe('auditAgentStorageUsers', () => {
  it('reports stranded users and mutates nothing', async () => {
    const iam = makeIam({user: {UserName: USER_NAME, Arn: USER_ARN, Tags: managedTags()}})
    const result = await auditAgentStorageUsers({client: iam.client, env: {}, hasRepoVariables: async () => false})
    expect(result.candidateUsers).toEqual([USER_NAME])
    expect(result.strandedUsers).toEqual([USER_NAME])
    expect(iam.calls.some(call => /^(?:Create|Put|Tag|Delete)/.test(call.name))).toBe(false)
  })
})

describe('main profile dispatch', () => {
  const env = {
    [AGENT_REPOSITORY_OWNER]: repository.owner,
    [AGENT_REPOSITORY_NAME]: repository.repo,
    [AGENT_REPOSITORY_ID]: repository.repositoryId,
    [AGENT_REPOSITORY_OWNER_ID]: repository.repositoryOwnerId,
  }

  it('documents both profiles in --help', async () => {
    const output: string[] = []
    await main(['--help'], {}, line => output.push(line))
    const usage = output.join('\n')
    expect(usage).toMatch(/--profile single-workflow\|fro-bot-storage/)
    expect(usage).toMatch(/--rotate-key/)
    expect(usage).toMatch(/--key-file/)
  })

  it('rejects an unknown profile', async () => {
    await expect(main(['--profile', 'nope'], env)).rejects.toThrow(/Unknown profile/)
  })

  it('rejects key options for the OIDC profile', async () => {
    await expect(main(['--profile', 'fro-bot-storage', '--rotate-key'], env)).rejects.toThrow(/single-workflow/)
  })

  it('routes a single-workflow manifest to the user teardown and rejects malformed ones', async () => {
    const manifestPath = join(dir, 'm.json')
    await mkdir(dir, {recursive: true})
    await Bun.write(manifestPath, JSON.stringify({profile: 'single-workflow', owner: 'x'}))
    await expect(main(['--teardown', '--manifest', manifestPath], env)).rejects.toThrow(/user_name|repo|missing/i)
  })
})
