/// <reference types="bun" />

import {createHash} from 'node:crypto'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {log as clackLog} from '@clack/prompts'
import {buildAgentStoragePolicy} from '@marcusrbrown/infra-shared/agent/storage-policy'
import {afterEach, beforeEach, describe, expect, it, mock, spyOn} from 'bun:test'

import {planSingleWorkflowEdits} from './single-workflow'
import {
  applyStorageSetup,
  buildKeyProofEnv,
  buildProvisionerChildEnv,
  buildProvisionerSpawnArgs,
  prepareStorageSetup,
  runProvisionerCommand,
  runStorageSetup,
  runStorageTeardown,
  STORAGE_VARIABLE_NAMES,
  verifySingleWorkflowResources,
  type ProvisionerTeardownOptions,
  type SingleWorkflowStorageManifest,
  type StorageSetupDeps,
} from './storage'

const SECRET = 'sentinel/SECRET+access/key/0123456789ABCDEFGHIJ'
const KEY_ID = 'AKIAFIXTURE000000001'
const SHA = '0123456789abcdef0123456789abcdef01234567'
const WORKFLOW = '.github/workflows/fro-bot.yaml'

const manifest: SingleWorkflowStorageManifest = {
  profile: 'single-workflow',
  owner: 'owner',
  repo: 'repo',
  repository_id: '12345',
  repository_owner_id: '67890',
  bucket: 'fro-bot-agent-state',
  bucket_region: 'us-east-1',
  expected_bucket_owner: '111122223333',
  s3_prefix: 'fro-bot-state',
  session_prefix: 'fro-bot-state/github/owner/repo/',
  lock_key: 'fro-bot-state/coordination/owner/repo/locks/repo.json',
  user_name: 'fro-bot-agent-storage-owner-repo',
  user_arn: 'arn:aws:iam::111122223333:user/fro-bot-agent-storage-owner-repo',
  policy_name: 'fro-bot-agent-storage-owner-repo',
  access_key_fingerprint: createHash('sha256').update(KEY_ID).digest('hex').slice(0, 16),
  action_ref_verified: true,
  key_layout_version: 'fro-bot-agent-s3-layout/1',
}

const WORKFLOW_BEFORE = `name: Fro Bot
on:
  workflow_dispatch:
jobs:
  fro-bot:
    runs-on: ubuntu-latest
    steps:
      - uses: fro-bot/agent@${SHA} # v0.164.1
        with:
          prompt: hello
          isolate-agent: 'true'
`

const WORKFLOW_BEFORE_NO_ISOLATE_HINT = WORKFLOW_BEFORE

const WORKFLOW_COMPLIANT = `name: Fro Bot
on:
  workflow_dispatch:
jobs:
  fro-bot:
    runs-on: ubuntu-latest
    concurrency:
      group: fro-bot-action-session-store
      cancel-in-progress: false
      queue: max
    steps:
      - uses: fro-bot/agent@${SHA} # v0.164.1
        env:
          AWS_ACCESS_KEY_ID: \${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: \${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}
        with:
          prompt: hello
          isolate-agent: 'true'
          s3-backup: 'true'
          s3-bucket: \${{ vars.FRO_BOT_S3_BUCKET }}
          aws-region: \${{ vars.FRO_BOT_S3_REGION }}
          s3-prefix: \${{ vars.FRO_BOT_S3_PREFIX }}
          s3-expected-bucket-owner: \${{ vars.FRO_BOT_S3_EXPECTED_BUCKET_OWNER }}
          s3-sse-encryption: AES256
`

function ghResult(stdout: string, exitCode = 0, stderr = '') {
  return {stdout, stderr, exitCode}
}

interface Write {
  kind: string
  name: string
  value: string
}

interface Fixture {
  dir: string
  keyFile: string
  writes: Write[]
  logs: string[]
}

let fixture: Fixture

function writeKeyFile(path: string, overrides: Record<string, string> = {}, mode = 0o600): void {
  mkdirSync(dirname(path), {recursive: true})
  writeFileSync(
    path,
    `${JSON.stringify({user_name: manifest.user_name, access_key_id: KEY_ID, secret_access_key: SECRET, ...overrides})}\n`,
    {mode},
  )
  chmodSync(path, mode)
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-storage-sw-'))
  const keyFile = join(dir, 'keys', 'key.json')
  writeKeyFile(keyFile)
  fixture = {dir, keyFile, writes: [], logs: []}
})

afterEach(() => {
  rmSync(fixture.dir, {recursive: true, force: true})
})

const HEAD_SHA = 'abcdef0123456789abcdef0123456789abcdef01'

const RELEASED_AT_FLOOR = [{name: 'v0.164.1', commit: {sha: SHA}}]

function makeDeps(
  files: Record<string, string> = {[WORKFLOW]: WORKFLOW_COMPLIANT},
  overrides: Partial<StorageSetupDeps> = {},
  agentTags: readonly unknown[] = RELEASED_AT_FLOOR,
  subject: SingleWorkflowStorageManifest = manifest,
): StorageSetupDeps {
  const runGh = mock(async (args: string[]) => {
    if (args[0] !== 'api') return ghResult('', 1, 'unexpected gh command')
    const target = args.at(-1) ?? ''
    if (target.startsWith('/repos/fro-bot/agent/tags')) {
      return ghResult(JSON.stringify(target.endsWith('&page=1') ? agentTags : []))
    }
    if (target === `/repos/${subject.owner}/${subject.repo}/commits/main`)
      return ghResult(JSON.stringify({sha: HEAD_SHA}))
    const contents = /\/contents\/([^?]+)(?:\?.*)?$/.exec(target)?.[1]
    if (contents !== undefined) {
      const content = files[contents]
      return content === undefined ? ghResult('', 1, 'gh: Not Found (HTTP 404)') : ghResult(content)
    }
    return ghResult(
      JSON.stringify({
        id: Number(subject.repository_id),
        name: subject.repo,
        default_branch: 'main',
        owner: {login: subject.owner, id: Number(subject.repository_owner_id)},
      }),
    )
  })
  return {
    runGh,
    readManifest: mock(async () => JSON.stringify(subject)),
    verifyUserResources: mock(async () => ({activeAccessKeyIds: [KEY_ID]})),
    runAwsCommand: mock(async () =>
      ghResult(JSON.stringify({UserId: 'AIDAFIXTURE', Account: '123456789012', Arn: subject.user_arn})),
    ),
    applyGhValue: mock(async (kind: 'secret' | 'variable', name: string, _repo: string, value: string) => {
      fixture.writes.push({kind, name, value})
    }),
    log: (message: string) => fixture.logs.push(message),
    ...overrides,
  }
}

describe('dot-prefixed repository names', () => {
  const dotManifest: SingleWorkflowStorageManifest = {
    ...manifest,
    owner: 'fro-bot',
    repo: '.github',
    session_prefix: 'fro-bot-state/github/fro-bot/.github/',
    lock_key: 'fro-bot-state/coordination/fro-bot/.github/locks/repo.json',
    user_name: 'fro-bot-agent-storage-fro-bot-.github',
    user_arn: 'arn:aws:iam::111122223333:user/fro-bot-agent-storage-fro-bot-.github',
    policy_name: 'fro-bot-agent-storage-fro-bot-.github',
  }

  it('wires storage from a .github manifest and matches the canonical policy layout', async () => {
    writeKeyFile(fixture.keyFile, {user_name: dotManifest.user_name})
    const deps = makeDeps(undefined, {}, RELEASED_AT_FLOOR, dotManifest)
    await runStorageSetup('fro-bot/.github', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps)
    expect(fixture.writes.filter(write => write.kind === 'secret')).toHaveLength(2)
    const built = buildAgentStoragePolicy({
      roleName: dotManifest.policy_name,
      bucket: dotManifest.bucket,
      owner: dotManifest.owner,
      repo: dotManifest.repo,
      s3Prefix: dotManifest.s3_prefix,
    })
    expect(built.layout.sessionPrefix).toBe(dotManifest.session_prefix)
    expect(built.layout.lockKey).toBe(dotManifest.lock_key)
  })
})

describe('key pair proof (aws sts get-caller-identity)', () => {
  type ProofRunner = NonNullable<StorageSetupDeps['runAwsCommand']>
  const proofCalls = (deps: StorageSetupDeps) => (deps.runAwsCommand as ReturnType<typeof mock>).mock.calls

  it('runs sts get-caller-identity with the key in the child env only, never in argv', async () => {
    const deps = makeDeps()
    await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps)
    const call = proofCalls(deps)[0] as [string[], Record<string, string>, readonly string[]]
    const [args, env, redact] = call
    expect(args).toEqual(['sts', 'get-caller-identity', '--output', 'json'])
    expect(args.join(' ')).not.toContain(SECRET)
    expect(args.join(' ')).not.toContain(KEY_ID)
    expect(env.AWS_ACCESS_KEY_ID).toBe(KEY_ID)
    expect(env.AWS_SECRET_ACCESS_KEY).toBe(SECRET)
    expect(env.AWS_REGION).toBe(manifest.bucket_region)
    expect(env.AWS_CONFIG_FILE).toBe('/dev/null')
    expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe('/dev/null')
    expect(redact).toContain(SECRET)
    expect(fixture.writes.filter(write => write.kind === 'secret')).toHaveLength(2)
  })

  it('builds the proof env from an allowlist: no operator AGENT_AWS_* credentials, no ambient AWS_* or tokens', () => {
    const env = buildKeyProofEnv(
      manifest,
      {accessKeyId: KEY_ID, secretAccessKey: SECRET},
      {
        PATH: '/bin',
        HOME: '/home/op',
        LANG: 'C',
        AGENT_AWS_ACCESS_KEY_ID: 'operator-id',
        AGENT_AWS_SECRET_ACCESS_KEY: 'operator-secret',
        AGENT_AWS_SESSION_TOKEN: 'operator-token',
        AWS_PROFILE: 'ambient',
        AWS_SESSION_TOKEN: 'ambient-token',
        GITHUB_TOKEN: 'ghp_ambient',
      },
    )
    expect(Object.keys(env).toSorted()).toEqual(
      [
        'AWS_ACCESS_KEY_ID',
        'AWS_CONFIG_FILE',
        'AWS_DEFAULT_REGION',
        'AWS_REGION',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SHARED_CREDENTIALS_FILE',
        'HOME',
        'LANG',
        'PATH',
      ].toSorted(),
    )
    expect(Object.values(env)).not.toContain('operator-secret')
  })

  it('refuses a key that authenticates as a different principal, before any write', async () => {
    const deps = makeDeps(undefined, {
      runAwsCommand: mock(async () =>
        ghResult(JSON.stringify({Arn: 'arn:aws:iam::123456789012:user/someone-else'})),
      ) as ProofRunner,
    })
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
    ).rejects.toThrow(/authenticates as .*someone-else.*expected/i)
    expect(fixture.writes).toEqual([])
    expect(existsSync(fixture.keyFile)).toBe(true)
  })

  it('refuses when sts fails or answers with junk, without printing key material', async () => {
    for (const result of [
      ghResult('', 255, `InvalidClientTokenId for ${KEY_ID} / ${SECRET}`),
      ghResult('not json'),
      ghResult(JSON.stringify({Account: '123456789012'})),
    ]) {
      const deps = makeDeps(undefined, {runAwsCommand: mock(async () => result) as ProofRunner})
      let failure: unknown
      try {
        await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps)
      } catch (error) {
        failure = error
      }
      const message = failure instanceof Error ? failure.message : ''
      expect(message).toMatch(/sts get-caller-identity|key pair/i)
      expect(message).not.toContain(SECRET)
      expect(message).not.toContain(KEY_ID)
      expect(fixture.writes).toEqual([])
    }
  })

  it('still proves the key under --plan, because --plan already reads and validates the key file', async () => {
    const deps = makeDeps()
    await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile, plan: true}, deps)
    expect(proofCalls(deps)).toHaveLength(1)
    expect(fixture.writes).toEqual([])
    expect(fixture.logs.join('\n')).not.toContain(SECRET)
  })
})

describe('the proven key bytes are the written bytes', () => {
  it('writes the pair proven during preparation even if the key file is replaced before apply', async () => {
    const deps = makeDeps()
    const prepared = await prepareStorageSetup(
      'owner/repo',
      {profile: 'single-workflow', keyFile: fixture.keyFile},
      deps,
    )

    writeKeyFile(fixture.keyFile, {
      access_key_id: 'AKIAREPLACED00000009',
      secret_access_key: 'replaced/SECRET/0123456789abcdef',
    })
    await applyStorageSetup(prepared, deps)

    const secrets = Object.fromEntries(
      fixture.writes.filter(write => write.kind === 'secret').map(write => [write.name, write.value]),
    )
    expect(secrets).toEqual({FRO_BOT_S3_ACCESS_KEY_ID: KEY_ID, FRO_BOT_S3_SECRET_ACCESS_KEY: SECRET})
    expect(existsSync(fixture.keyFile)).toBe(false)
  })

  it('does not hold the key where it would be serialized or logged', async () => {
    const prepared = await prepareStorageSetup(
      'owner/repo',
      {profile: 'single-workflow', keyFile: fixture.keyFile},
      makeDeps(),
    )
    expect(JSON.stringify(prepared)).not.toContain(SECRET)
    expect(JSON.stringify(prepared)).not.toContain(KEY_ID)
  })

  it('refuses to apply a prepared setup that carries no proven key', async () => {
    const prepared = await prepareStorageSetup(
      'owner/repo',
      {profile: 'single-workflow', keyFile: fixture.keyFile},
      makeDeps(),
    )
    await expect(applyStorageSetup({...prepared}, makeDeps())).rejects.toThrow(/no proven key/i)
    expect(fixture.writes).toEqual([])
  })
})

describe('single-workflow storage setup', () => {
  it('writes four variables, two secrets from the key file, then deletes the key file', async () => {
    await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, makeDeps())

    expect(fixture.writes.filter(write => write.kind === 'variable').map(write => write.name)).toEqual([
      STORAGE_VARIABLE_NAMES.bucket,
      STORAGE_VARIABLE_NAMES.region,
      STORAGE_VARIABLE_NAMES.prefix,
      STORAGE_VARIABLE_NAMES.expectedBucketOwner,
    ])
    expect(fixture.writes.some(write => write.name === STORAGE_VARIABLE_NAMES.roleToAssume)).toBe(false)
    expect(fixture.writes.filter(write => write.kind === 'secret')).toEqual([
      {kind: 'secret', name: 'FRO_BOT_S3_ACCESS_KEY_ID', value: KEY_ID},
      {kind: 'secret', name: 'FRO_BOT_S3_SECRET_ACCESS_KEY', value: SECRET},
    ])
    expect(existsSync(fixture.keyFile)).toBe(false)
    expect(fixture.logs.join('\n')).not.toContain(SECRET)
  })

  it('plan writes nothing, keeps the key file, and never prints key bytes', async () => {
    const deps = makeDeps()
    await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile, plan: true}, deps)

    expect(fixture.writes).toEqual([])
    expect(existsSync(fixture.keyFile)).toBe(true)
    const report = fixture.logs.join('\n')
    expect(report).toContain('FRO_BOT_S3_ACCESS_KEY_ID')
    expect(report).toContain('FRO_BOT_S3_SECRET_ACCESS_KEY')
    expect(report).not.toContain(SECRET)
    expect(report).not.toContain(KEY_ID)
  })

  it('reports a mismatched pair and the exact retry command when the second secret write fails', async () => {
    const deps = makeDeps(undefined, {
      applyGhValue: mock(async (kind: 'secret' | 'variable', name: string, _repo: string, value: string) => {
        if (name === 'FRO_BOT_S3_SECRET_ACCESS_KEY') throw new Error('gh secret set failed')
        fixture.writes.push({kind, name, value})
      }),
    })
    let failure: unknown
    try {
      await runStorageSetup(
        'owner/repo',
        {profile: 'single-workflow', manifest: 'handoff.json', keyFile: fixture.keyFile},
        deps,
      )
    } catch (error) {
      failure = error
    }
    const message = failure instanceof Error ? failure.message : ''
    expect(message).toMatch(/mismatched pair/i)
    expect(message).toMatch(/FRO_BOT_S3_ACCESS_KEY_ID was updated/)
    expect(message).toMatch(/FRO_BOT_S3_SECRET_ACCESS_KEY was not/)
    expect(message).toContain(`agent storage --repo owner/repo --manifest handoff.json --key-file ${fixture.keyFile}`)
    expect(message).not.toContain(SECRET)
    expect(existsSync(fixture.keyFile)).toBe(true)
  })

  it('reports partial variables (no mismatched-pair claim) when a variable write fails', async () => {
    const deps = makeDeps(undefined, {
      applyGhValue: mock(async (_kind: 'secret' | 'variable', name: string) => {
        if (name === STORAGE_VARIABLE_NAMES.region) throw new Error('boom')
      }),
    })
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
    ).rejects.toThrow(/partially wired: FRO_BOT_S3_BUCKET/)
    expect(existsSync(fixture.keyFile)).toBe(true)
  })

  it('fails nonzero, stating both secrets were written and the file must be deleted by hand', async () => {
    const deps = makeDeps(undefined, {
      deleteKeyFile: mock(async () => {
        throw new Error('EPERM')
      }),
    })
    let failure: unknown
    try {
      await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps)
    } catch (error) {
      failure = error
    }
    const message = failure instanceof Error ? failure.message : ''
    expect(message).toMatch(/both secrets were written successfully/i)
    expect(message).toContain(fixture.keyFile)
    expect(message).toMatch(/delete (?:it|the file) by hand/i)
    expect(message).toMatch(/do not re-run/i)
    expect(fixture.writes.filter(write => write.kind === 'secret')).toHaveLength(2)
  })

  it('requires --key-file', async () => {
    await expect(runStorageSetup('owner/repo', {profile: 'single-workflow'}, makeDeps())).rejects.toThrow(/--key-file/)
    expect(fixture.writes).toEqual([])
  })

  it.each([
    ['a group/world-readable file', () => chmodSync(fixture.keyFile, 0o644), /0600|permission/i],
    ['a different user', () => writeKeyFile(fixture.keyFile, {user_name: 'someone-else'}), /user/i],
    [
      'an inactive or unknown key',
      () => writeKeyFile(fixture.keyFile, {access_key_id: 'AKIAOTHER0000000002'}),
      /active access key|fingerprint/i,
    ],
    ['malformed JSON', () => writeFileSync(fixture.keyFile, 'not json', {mode: 0o600}), /key file/i],
  ])('refuses %s without writing or leaking the secret', async (_name, mutate, pattern) => {
    mutate()
    let failure: unknown
    try {
      await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, makeDeps())
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    const message = failure instanceof Error ? failure.message : ''
    expect(message).toMatch(pattern)
    expect(message).not.toContain(SECRET)
    expect(fixture.writes).toEqual([])
  })

  it('refuses a symlinked key file', async () => {
    const link = join(fixture.dir, 'link.json')
    symlinkSync(fixture.keyFile, link)
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: link}, makeDeps()),
    ).rejects.toThrow(/regular file/i)
  })

  it('refuses a key whose fingerprint differs from the manifest', async () => {
    const deps = makeDeps(undefined, {
      readManifest: mock(async () => JSON.stringify({...manifest, access_key_fingerprint: 'ffffffffffffffff'})),
    })
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
    ).rejects.toThrow(/fingerprint/i)
  })

  it('refuses a profile that does not match the manifest, both ways', async () => {
    await expect(runStorageSetup('owner/repo', {profile: 'fro-bot-storage'}, makeDeps())).rejects.toThrow(
      /single-workflow.*fro-bot-storage/i,
    )
    const legacy = makeDeps(undefined, {
      readManifest: mock(async () =>
        JSON.stringify({...manifest, profile: undefined, role_name: 'r', role_arn: 'arn:aws:iam::111122223333:role/r'}),
      ),
    })
    await expect(runStorageSetup('owner/repo', {profile: 'single-workflow'}, legacy)).rejects.toThrow(
      /fro-bot-storage.*--profile fro-bot-storage/is,
    )
  })

  it('rejects an unknown profile and a manifest missing user fields', async () => {
    const unknown = makeDeps(undefined, {readManifest: mock(async () => JSON.stringify({...manifest, profile: 'x'}))})
    await expect(runStorageSetup('owner/repo', {keyFile: fixture.keyFile}, unknown)).rejects.toThrow(/profile/i)
    const missing = makeDeps(undefined, {
      readManifest: mock(async () => JSON.stringify({...manifest, user_name: undefined})),
    })
    await expect(runStorageSetup('owner/repo', {keyFile: fixture.keyFile}, missing)).rejects.toThrow(/user_name/)
  })

  it('refuses a manifest whose user_arn is not an IAM user ARN', async () => {
    const deps = makeDeps(undefined, {
      readManifest: mock(async () => JSON.stringify({...manifest, user_arn: 'arn:aws:iam::111122223333:role/x'})),
    })
    await expect(
      runStorageSetup('owner/repo', {keyFile: fixture.keyFile, profile: 'single-workflow'}, deps),
    ).rejects.toThrow(/user_arn/)
  })

  it('refuses before any write when the repo identity does not match', async () => {
    const deps = makeDeps(undefined, {
      readManifest: mock(async () => JSON.stringify({...manifest, repository_id: '999'})),
    })
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
    ).rejects.toThrow(/identity mismatch/)
    expect(fixture.writes).toEqual([])
  })

  it('does not require OIDC subject checks', async () => {
    const deps = makeDeps()
    await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps)
    const gh = deps.runGh as ReturnType<typeof mock>
    expect(gh.mock.calls.some(call => String(call[0]).includes('oidc'))).toBe(false)
  })
})

function untouchedDeps(): StorageSetupDeps {
  return makeDeps(undefined, {
    readManifest: mock(async () => {
      throw new Error('the manifest must not be read in --write-workflow mode')
    }),
    verifyUserResources: mock(async () => {
      throw new Error('AWS must not be touched in --write-workflow mode')
    }),
    applyGhValue: mock(async () => {
      throw new Error('GitHub must not be written in --write-workflow mode')
    }),
  })
}

describe('single-workflow workflow verification', () => {
  it('fails closed with the unified diff and writes nothing when the default-branch workflow is not compliant', async () => {
    const deps = makeDeps({[WORKFLOW]: WORKFLOW_BEFORE_NO_ISOLATE_HINT})
    let failure: unknown
    try {
      await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps)
    } catch (error) {
      failure = error
    }
    const message = failure instanceof Error ? failure.message : ''
    expect(message).toMatch(/concurrency/)
    expect(message).toContain(`--- a/${WORKFLOW}`)
    expect(message).toContain('+    concurrency:')
    expect(message).toMatch(/not modified/i)
    expect(fixture.writes).toEqual([])
    expect(existsSync(fixture.keyFile)).toBe(true)
  })

  it('refuses a workflow without isolate-agent and explains the editor will not add it', async () => {
    const deps = makeDeps({[WORKFLOW]: WORKFLOW_BEFORE.replace("          isolate-agent: 'true'\n", '')})
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
    ).rejects.toThrow(/isolate-agent/)
    expect(fixture.writes).toEqual([])
  })

  describe('one consistent revision', () => {
    const CHECKOUT_COMPOSITE_WORKFLOW = `name: Fro Bot
on:
  workflow_dispatch:
jobs:
  fro-bot:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA}
      - uses: ./.github/actions/fro-bot
        with:
          prompt: hello
`
    const COMPOSITE_PATH = '.github/actions/fro-bot/action.yaml'
    const COMPOSITE_ACTION = `name: Fro Bot action
description: Runs the agent
inputs:
  prompt:
    description: Prompt
    required: false
    default: ''
runs:
  using: composite
  steps:
    - uses: fro-bot/agent@${SHA} # v0.164.1
      with:
        prompt: \${{ inputs.prompt }}
        isolate-agent: 'true'
`

    async function compliantComposite(): Promise<Record<string, string>> {
      const before: Record<string, string> = {
        [WORKFLOW]: CHECKOUT_COMPOSITE_WORKFLOW,
        [COMPOSITE_PATH]: COMPOSITE_ACTION,
      }
      const edits = await planSingleWorkflowEdits(
        async path => (before[path] === undefined ? {kind: 'missing'} : {kind: 'ok', content: before[path]}),
        WORKFLOW,
      )
      return {...before, ...Object.fromEntries(edits.map(edit => [edit.path, edit.after]))}
    }

    const contentsTargets = (deps: StorageSetupDeps): string[] =>
      (deps.runGh as ReturnType<typeof mock>).mock.calls
        .map(call => String((call[0] as string[]).at(-1)))
        .filter(target => target.includes('/contents/'))

    it('resolves the default branch head once and fetches the workflow and every composite at that SHA', async () => {
      const deps = makeDeps(await compliantComposite())
      await runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps)

      const targets = contentsTargets(deps)
      expect(targets.some(target => target.includes(WORKFLOW))).toBe(true)
      expect(targets.some(target => target.includes('.github/actions/fro-bot/'))).toBe(true)
      for (const target of targets) expect(target.endsWith(`?ref=${HEAD_SHA}`)).toBe(true)
      expect(fixture.logs.join('\n')).toContain(HEAD_SHA)
      expect(fixture.writes.filter(write => write.kind === 'secret')).toHaveLength(2)
    })

    it('names the SHA in the failure report too', async () => {
      const deps = makeDeps({[WORKFLOW]: WORKFLOW_BEFORE})
      await expect(
        runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
      ).rejects.toThrow(new RegExp(HEAD_SHA))
    })

    it.each([
      ['a failed lookup', ghResult('', 1, 'HTTP 502')],
      ['a response without a sha', ghResult(JSON.stringify({}))],
      ['a malformed sha', ghResult(JSON.stringify({sha: 'main'}))],
      ['junk', ghResult('not json')],
    ])('refuses before any write on %s', async (_name, response) => {
      const base = makeDeps()
      const baseGh = base.runGh as NonNullable<StorageSetupDeps['runGh']>
      const deps = makeDeps(undefined, {
        runGh: mock(async (args: string[]) =>
          String(args.at(-1)).endsWith('/commits/main') ? response : baseGh(args),
        ) as NonNullable<StorageSetupDeps['runGh']>,
      })
      await expect(
        runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
      ).rejects.toThrow(/default branch/i)
      expect(fixture.writes).toEqual([])
      expect(existsSync(fixture.keyFile)).toBe(true)
    })
  })

  it('honours a --workflow override', async () => {
    const deps = makeDeps({'.github/workflows/agent.yaml': WORKFLOW_COMPLIANT})
    await runStorageSetup(
      'owner/repo',
      {profile: 'single-workflow', keyFile: fixture.keyFile, workflow: '.github/workflows/agent.yaml'},
      deps,
    )
    expect(fixture.writes.filter(write => write.kind === 'secret')).toHaveLength(2)
  })

  it('refuses a pin that does not resolve to a release at or above v0.164.1, naming the version', async () => {
    const older = makeDeps(undefined, {}, [{name: 'v0.163.2', commit: {sha: SHA}}])
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, older),
    ).rejects.toThrow(/v0\.163\.2.*v0\.164\.1/)
    const unknown = makeDeps(undefined, {}, [{name: 'v0.200.0', commit: {sha: 'f'.repeat(40)}}])
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, unknown),
    ).rejects.toThrow(/not a published/)
    expect(fixture.writes).toEqual([])
  })

  it('wiring verifies the default-branch workflow, not a local checkout that already has the shape', async () => {
    const checkout = join(fixture.dir, 'checkout')
    mkdirSync(join(checkout, '.github', 'workflows'), {recursive: true})
    writeFileSync(join(checkout, WORKFLOW), WORKFLOW_COMPLIANT)

    const deps = makeDeps({[WORKFLOW]: WORKFLOW_BEFORE})
    await expect(
      runStorageSetup('owner/repo', {profile: 'single-workflow', keyFile: fixture.keyFile}, deps),
    ).rejects.toThrow(/concurrency/)
    expect(fixture.writes).toEqual([])
    expect(existsSync(fixture.keyFile)).toBe(true)
  })

  describe('--write-workflow', () => {
    let checkout: string
    beforeEach(() => {
      checkout = join(fixture.dir, 'checkout')
      mkdirSync(join(checkout, '.github', 'workflows'), {recursive: true})
      writeFileSync(join(checkout, WORKFLOW), WORKFLOW_BEFORE)
    })

    it('plan prints the diff and leaves the checkout untouched', async () => {
      await runStorageSetup(
        'owner/repo',
        {profile: 'single-workflow', writeWorkflow: checkout, plan: true},
        untouchedDeps(),
      )
      expect(readFileSync(join(checkout, WORKFLOW), 'utf8')).toBe(WORKFLOW_BEFORE)
      expect(fixture.logs.join('\n')).toContain('+    concurrency:')
      expect(fixture.writes).toEqual([])
    })

    it('edits and re-verifies the local files, prints what to commit, and writes nothing remote', async () => {
      await runStorageSetup('owner/repo', {profile: 'single-workflow', writeWorkflow: checkout}, untouchedDeps())
      expect(readFileSync(join(checkout, WORKFLOW), 'utf8')).toBe(WORKFLOW_COMPLIANT)
      const report = fixture.logs.join('\n')
      expect(report).toMatch(/commit and push/i)
      expect(report).toContain(WORKFLOW)
      expect(report).toMatch(/without --write-workflow/)
      expect(fixture.writes).toEqual([])
      expect(existsSync(fixture.keyFile)).toBe(true)
    })

    it('finds nothing to edit in a reusable workflow that only declares the key secrets', async () => {
      const declared = WORKFLOW_COMPLIANT.replace(
        'jobs:\n',
        `  workflow_call:
    secrets:
      FRO_BOT_S3_ACCESS_KEY_ID:
        description: Access key ID for the S3 session store
        required: false
      FRO_BOT_S3_SECRET_ACCESS_KEY:
jobs:\n`,
      )
      expect(declared).not.toBe(WORKFLOW_COMPLIANT)
      writeFileSync(join(checkout, WORKFLOW), declared)

      await runStorageSetup('owner/repo', {profile: 'single-workflow', writeWorkflow: checkout}, untouchedDeps())

      expect(fixture.logs.join('\n')).toContain('nothing to edit')
      expect(readFileSync(join(checkout, WORKFLOW), 'utf8')).toBe(declared)
      expect(fixture.writes).toEqual([])
    })

    it('refuses and writes nothing when the job already has a different concurrency', async () => {
      writeFileSync(
        join(checkout, WORKFLOW),
        WORKFLOW_BEFORE.replace(
          '    runs-on: ubuntu-latest\n',
          '    runs-on: ubuntu-latest\n    concurrency:\n      group: mine\n',
        ),
      )
      await expect(
        runStorageSetup('owner/repo', {profile: 'single-workflow', writeWorkflow: checkout}, untouchedDeps()),
      ).rejects.toThrow(/concurrency/i)
    })

    it('refuses the OIDC profile', async () => {
      await expect(
        runStorageSetup('owner/repo', {profile: 'fro-bot-storage', writeWorkflow: checkout}, untouchedDeps()),
      ).rejects.toThrow(/single-workflow/)
    })
  })
})

describe('verifySingleWorkflowResources', () => {
  const policyDocument = buildAgentStoragePolicy({
    roleName: manifest.user_name,
    bucket: manifest.bucket,
    owner: manifest.owner,
    repo: manifest.repo,
    s3Prefix: manifest.s3_prefix,
  }).document as {Version: string; Statement: Record<string, unknown>[]}

  function drifted(mutate: (document: {Version: string; Statement: Record<string, unknown>[]}) => void) {
    const copy = structuredClone(policyDocument)
    mutate(copy)
    return {'iam get-user-policy': {PolicyDocument: copy}}
  }

  function makeAws(overrides: Record<string, unknown> = {}) {
    const responses: Record<string, unknown> = {
      'iam get-user': {
        User: {
          UserName: manifest.user_name,
          Arn: manifest.user_arn,
          Tags: [
            {Key: 'managed-by', Value: 'fro-bot-agent-storage'},
            {Key: 'repository_id', Value: manifest.repository_id},
          ],
        },
      },
      'iam list-user-policies': {PolicyNames: [manifest.policy_name]},
      'iam get-user-policy': {
        UserName: manifest.user_name,
        PolicyName: manifest.policy_name,
        PolicyDocument: policyDocument,
      },
      'iam list-attached-user-policies': {AttachedPolicies: []},
      'iam list-groups-for-user': {Groups: []},
      'iam list-access-keys': {AccessKeyMetadata: [{AccessKeyId: KEY_ID, Status: 'Active'}]},
      's3api get-bucket-location': {LocationConstraint: null},
      ...overrides,
    }
    const calls: string[][] = []
    const runAws = mock(async (args: string[]) => {
      calls.push(args)
      if (args[0] === 's3api' && args[1] === 'head-bucket') return ghResult('')
      const payload = responses[`${args[0]} ${args[1]}`]
      return payload === undefined ? ghResult('', 1, 'not found') : ghResult(JSON.stringify(payload))
    })
    return {runAws, calls}
  }

  it('returns the active key ids after verifying user, policy ceiling, keys and bucket', async () => {
    const {runAws, calls} = makeAws()
    const result = await verifySingleWorkflowResources(manifest, runAws)
    expect(result.activeAccessKeyIds).toEqual([KEY_ID])
    expect(calls.some(args => args.includes('get-role'))).toBe(false)
    expect(calls.some(args => args.join(' ').includes('secret'))).toBe(false)
  })

  it.each([
    [
      'a different user ARN',
      {'iam get-user': {User: {UserName: manifest.user_name, Arn: 'arn:aws:iam::111122223333:user/other', Tags: []}}},
      /does not match/i,
    ],
    [
      'an extra inline policy',
      {'iam list-user-policies': {PolicyNames: [manifest.policy_name, 'extra']}},
      /inline polic/i,
    ],
    [
      'an attached managed policy',
      {
        'iam list-attached-user-policies': {
          AttachedPolicies: [{PolicyArn: 'arn:aws:iam::aws:policy/AdministratorAccess'}],
        },
      },
      /managed polic/i,
    ],
    ['a group membership', {'iam list-groups-for-user': {Groups: [{GroupName: 'admins'}]}}, /group/i],
    [
      'no active access key',
      {'iam list-access-keys': {AccessKeyMetadata: [{AccessKeyId: KEY_ID, Status: 'Inactive'}]}},
      /active access key/i,
    ],
    [
      'a policy wider than the canonical one',
      {
        'iam get-user-policy': {
          PolicyDocument: {Version: '2012-10-17', Statement: [{Effect: 'Allow', Action: 's3:*', Resource: '*'}]},
        },
      },
      /canonical/i,
    ],
    [
      'a session DeleteObject allow with the deny removed',
      drifted(document => {
        document.Statement = document.Statement.filter(statement => statement.Sid !== 'DenySessionDeletes')
        const session = document.Statement.find(statement => statement.Sid === 'AllowSessionObjects')
        if (session) session.Action = ['s3:GetObject', 's3:PutObject', 's3:DeleteObject']
      }),
      /canonical/i,
    ],
    [
      'a ListBucket without the prefix condition',
      drifted(document => {
        const list = document.Statement.find(statement => statement.Sid === 'AllowListRepoPrefixes')
        if (list) delete list.Condition
      }),
      /canonical/i,
    ],
    [
      'an extra statement',
      drifted(document => {
        document.Statement.push({Effect: 'Allow', Action: ['s3:GetObject'], Resource: ['arn:aws:s3:::other/*']})
      }),
      /canonical/i,
    ],
    [
      'an unmanaged user',
      {'iam get-user': {User: {UserName: manifest.user_name, Arn: manifest.user_arn, Tags: []}}},
      /managed-by|tag/i,
    ],
  ])('refuses %s', async (_name, override, pattern) => {
    const {runAws} = makeAws(override)
    await expect(verifySingleWorkflowResources(manifest, runAws)).rejects.toThrow(pattern)
  })
})

function teardownDeps(existing: {variables: string[]; secrets: string[]}, overrides: Partial<StorageSetupDeps> = {}) {
  const calls: string[][] = []
  const runGh = mock(async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'api') {
      return ghResult(
        JSON.stringify({
          id: Number(manifest.repository_id),
          name: manifest.repo,
          owner: {login: manifest.owner, id: Number(manifest.repository_owner_id)},
        }),
      )
    }
    if (args[1] === 'list') {
      const names = args[0] === 'variable' ? existing.variables : existing.secrets
      return ghResult(JSON.stringify(names.map(name => ({name}))))
    }
    return ghResult('')
  })
  const runProvisioner = mock(async (_raw: string, _options: ProvisionerTeardownOptions) => {})
  return {
    calls,
    runProvisioner,
    deps: {
      runGh,
      readManifest: mock(async () => JSON.stringify(manifest)),
      runProvisioner,
      log: (message: string) => fixture.logs.push(message),
      ...overrides,
    } satisfies StorageSetupDeps,
  }
}

describe('single-workflow teardown', () => {
  it('unwires the four variables and two secrets, then runs the provisioner teardown', async () => {
    const {calls, deps, runProvisioner} = teardownDeps({
      variables: [
        ...Object.values(STORAGE_VARIABLE_NAMES).filter(name => name !== STORAGE_VARIABLE_NAMES.roleToAssume),
        'UNRELATED',
      ],
      secrets: ['FRO_BOT_S3_ACCESS_KEY_ID', 'FRO_BOT_S3_SECRET_ACCESS_KEY', 'OTHER_SECRET'],
    })
    await runStorageTeardown('owner/repo', {profile: 'single-workflow'}, deps)

    const deletes = calls.filter(args => args[1] === 'delete').map(args => `${args[0]}:${args[2]}`)
    expect(deletes.toSorted()).toEqual(
      [
        'variable:FRO_BOT_S3_BUCKET',
        'variable:FRO_BOT_S3_REGION',
        'variable:FRO_BOT_S3_PREFIX',
        'variable:FRO_BOT_S3_EXPECTED_BUCKET_OWNER',
        'secret:FRO_BOT_S3_ACCESS_KEY_ID',
        'secret:FRO_BOT_S3_SECRET_ACCESS_KEY',
      ].toSorted(),
    )
    expect(runProvisioner).toHaveBeenCalledTimes(1)
  })

  it('identity-only removes only the two key secrets and the IAM identity, keeping the shared variables', async () => {
    const {calls, deps, runProvisioner} = teardownDeps({
      variables: [...Object.values(STORAGE_VARIABLE_NAMES), 'UNRELATED'],
      secrets: ['FRO_BOT_S3_ACCESS_KEY_ID', 'FRO_BOT_S3_SECRET_ACCESS_KEY'],
    })
    await runStorageTeardown('owner/repo', {identityOnly: true}, deps)
    const deletes = calls.filter(args => args[1] === 'delete').map(args => `${args[0]}:${args[2]}`)
    expect(deletes.toSorted()).toEqual(['secret:FRO_BOT_S3_ACCESS_KEY_ID', 'secret:FRO_BOT_S3_SECRET_ACCESS_KEY'])
    expect(runProvisioner.mock.calls[0]?.[1]).toMatchObject({identityOnly: true, plan: false})
    expect(runProvisioner.mock.calls[0]?.[1].purgeState).toBeFalsy()
  })

  it('identity-only is allowed while the OIDC role variable exists (the migration path)', async () => {
    const {calls, deps, runProvisioner} = teardownDeps({
      variables: [...Object.values(STORAGE_VARIABLE_NAMES)],
      secrets: ['FRO_BOT_S3_ACCESS_KEY_ID', 'FRO_BOT_S3_SECRET_ACCESS_KEY'],
    })
    await runStorageTeardown('owner/repo', {identityOnly: true}, deps)
    expect(calls.some(args => args[0] === 'variable' && args[1] === 'delete')).toBe(false)
    expect(runProvisioner).toHaveBeenCalledTimes(1)
  })

  it('identity-only --plan lists exactly the two secrets and passes plan and identity-only on', async () => {
    const {calls, deps, runProvisioner} = teardownDeps({
      variables: [...Object.values(STORAGE_VARIABLE_NAMES)],
      secrets: ['FRO_BOT_S3_ACCESS_KEY_ID', 'FRO_BOT_S3_SECRET_ACCESS_KEY'],
    })
    await runStorageTeardown('owner/repo', {identityOnly: true, plan: true}, deps)
    const text = fixture.logs.join('\n')
    expect(text).toContain('Would delete GitHub secret FRO_BOT_S3_ACCESS_KEY_ID')
    expect(text).toContain('Would delete GitHub secret FRO_BOT_S3_SECRET_ACCESS_KEY')
    expect(text).not.toContain('GitHub variable')
    expect(calls.some(args => args[1] === 'delete')).toBe(false)
    expect(runProvisioner.mock.calls[0]?.[1]).toMatchObject({identityOnly: true, plan: true})
  })

  it('full teardown refuses, before any write, while FRO_BOT_S3_ROLE_TO_ASSUME exists', async () => {
    const {calls, deps, runProvisioner} = teardownDeps({
      variables: [...Object.values(STORAGE_VARIABLE_NAMES)],
      secrets: ['FRO_BOT_S3_ACCESS_KEY_ID', 'FRO_BOT_S3_SECRET_ACCESS_KEY'],
    })
    await expect(runStorageTeardown('owner/repo', {}, deps)).rejects.toThrow(
      /FRO_BOT_S3_ROLE_TO_ASSUME.*--identity-only|--identity-only.*FRO_BOT_S3_ROLE_TO_ASSUME/s,
    )
    expect(calls.some(args => args[1] === 'delete')).toBe(false)
    expect(runProvisioner).not.toHaveBeenCalled()
    await expect(runStorageTeardown('owner/repo', {plan: true}, deps)).rejects.toThrow(/FRO_BOT_S3_ROLE_TO_ASSUME/)
  })

  it('rejects --identity-only with --purge-state before reading anything', async () => {
    const {deps} = teardownDeps({variables: [], secrets: []})
    await expect(runStorageTeardown('owner/repo', {identityOnly: true, purgeState: true}, deps)).rejects.toThrow(
      /identity-only.*purge-state|purge-state.*identity-only/i,
    )
    expect(deps.readManifest).not.toHaveBeenCalled()
  })

  it('passes --identity-only to the hermetic provisioner spawn', () => {
    expect(buildProvisionerSpawnArgs({identityOnly: true})).toContain('--identity-only')
    expect(buildProvisionerSpawnArgs({})).not.toContain('--identity-only')
  })

  it('plan mutates nothing and passes plan to the provisioner', async () => {
    const {calls, deps, runProvisioner} = teardownDeps({
      variables: [STORAGE_VARIABLE_NAMES.bucket],
      secrets: ['FRO_BOT_S3_ACCESS_KEY_ID'],
    })
    await runStorageTeardown('owner/repo', {plan: true}, deps)
    expect(calls.some(args => args[1] === 'delete')).toBe(false)
    expect(fixture.logs.join('\n')).toContain('Would delete GitHub secret FRO_BOT_S3_ACCESS_KEY_ID')
    expect(runProvisioner.mock.calls[0]?.[1]).toMatchObject({plan: true})
  })

  it('plan lists every existing GitHub variable and secret it would delete through the default logger', async () => {
    const info = spyOn(clackLog, 'info').mockImplementation(() => {})
    try {
      const {deps} = teardownDeps(
        {
          variables: [STORAGE_VARIABLE_NAMES.bucket, STORAGE_VARIABLE_NAMES.region, 'UNRELATED'],
          secrets: ['FRO_BOT_S3_ACCESS_KEY_ID', 'FRO_BOT_S3_SECRET_ACCESS_KEY'],
        },
        {log: undefined},
      )
      await runStorageTeardown('owner/repo', {plan: true}, deps)
      const printed = info.mock.calls.map(call => String(call[0])).join('\n')
      expect(printed).toContain('Would delete GitHub variable FRO_BOT_S3_BUCKET')
      expect(printed).toContain('Would delete GitHub variable FRO_BOT_S3_REGION')
      expect(printed).toContain('Would delete GitHub secret FRO_BOT_S3_ACCESS_KEY_ID')
      expect(printed).toContain('Would delete GitHub secret FRO_BOT_S3_SECRET_ACCESS_KEY')
      expect(printed).not.toContain('UNRELATED')
    } finally {
      info.mockRestore()
    }
  })

  it('reports precisely what was removed when the provisioner teardown fails', async () => {
    const {deps} = teardownDeps(
      {variables: [STORAGE_VARIABLE_NAMES.bucket], secrets: ['FRO_BOT_S3_ACCESS_KEY_ID']},
      {
        runProvisioner: mock(async () => {
          throw new Error('provisioner exploded')
        }),
      },
    )
    await expect(runStorageTeardown('owner/repo', {}, deps)).rejects.toThrow(
      /GitHub variables and secrets were removed.*AWS teardown failed.*provisioner exploded.*re-run/is,
    )
  })

  it('reports partial unwiring and skips AWS teardown when a secret delete fails', async () => {
    const calls: string[][] = []
    const runGh = mock(async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'api') {
        return ghResult(
          JSON.stringify({
            id: Number(manifest.repository_id),
            name: manifest.repo,
            owner: {login: manifest.owner, id: Number(manifest.repository_owner_id)},
          }),
        )
      }
      if (args[1] === 'list') {
        return ghResult(
          JSON.stringify((args[0] === 'variable' ? [] : ['FRO_BOT_S3_ACCESS_KEY_ID']).map(name => ({name}))),
        )
      }
      return ghResult('', 1, 'HTTP 403')
    })
    const runProvisioner = mock(async () => {})
    await expect(
      runStorageTeardown(
        'owner/repo',
        {},
        {runGh, runProvisioner, readManifest: mock(async () => JSON.stringify(manifest))},
      ),
    ).rejects.toThrow(/FRO_BOT_S3_ACCESS_KEY_ID/)
    expect(runProvisioner).not.toHaveBeenCalled()
  })

  it('refuses a profile that does not match the manifest', async () => {
    const {deps} = teardownDeps({variables: [], secrets: []})
    await expect(runStorageTeardown('owner/repo', {profile: 'fro-bot-storage'}, deps)).rejects.toThrow(/profile/i)
  })
})

describe('hermetic provisioner spawn', () => {
  const source = {
    PATH: '/bin',
    HOME: '/home/op',
    TMPDIR: '/tmp/x',
    LANG: 'C',
    LC_ALL: 'C',
    AGENT_AWS_ACCESS_KEY_ID: 'agent-id',
    AGENT_AWS_SECRET_ACCESS_KEY: 'agent-secret',
    AGENT_AWS_REGION: 'us-west-2',
    AGENT_S3_BUCKET: 'b',
    AGENT_WORKFLOW_NAME: 'Fro Bot',
    AWS_ACCESS_KEY_ID: 'ambient',
    AWS_PROFILE: 'ambient',
    GITHUB_TOKEN: 'ghp_ambient',
    DISCORD_WEBHOOK: 'https://discord.invalid/hook',
  }

  it('passes only the allowlist plus AGENT_* provisioner inputs', () => {
    const env = buildProvisionerChildEnv(source)
    expect(Object.keys(env).toSorted()).toEqual(
      [
        'AGENT_AWS_ACCESS_KEY_ID',
        'AGENT_AWS_REGION',
        'AGENT_AWS_SECRET_ACCESS_KEY',
        'AGENT_S3_BUCKET',
        'AGENT_WORKFLOW_NAME',
        'HOME',
        'LANG',
        'LC_ALL',
        'PATH',
        'TMPDIR',
      ].toSorted(),
    )
  })

  it('derives the repository identity from the verified manifest', () => {
    const env = buildProvisionerChildEnv(source, manifest)
    expect(env.AGENT_REPOSITORY_OWNER).toBe('owner')
    expect(env.AGENT_REPOSITORY_NAME).toBe('repo')
    expect(env.AGENT_REPOSITORY_ID).toBe('12345')
    expect(env.AGENT_REPOSITORY_OWNER_ID).toBe('67890')
  })

  it('runs the provisioner entry with .env loading disabled', () => {
    expect(buildProvisionerSpawnArgs({purgeState: true, plan: true})).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      'run',
      'apps/agent/server/provision.ts',
      '--teardown',
      '--manifest',
      '-',
      '--purge-state',
      '--plan',
    ])
  })
})

function fakeSpawn(exitCode: number, stdout: string, stderr: string) {
  const stream = (text: string) => new Response(text).body
  return mock(() => ({
    stdout: stream(stdout),
    stderr: stream(stderr),
    exited: Promise.resolve(exitCode),
  })) as unknown as typeof Bun.spawn
}

describe('provisioner teardown result', () => {
  it('succeeds on exit 0 and passes the manifest on stdin with the hermetic env', async () => {
    const spawn = fakeSpawn(0, '{"incomplete":[]}', '')
    await runProvisionerCommand('{"profile":"single-workflow"}', {manifest}, spawn)
    const call = (spawn as unknown as ReturnType<typeof mock>).mock.calls[0] as unknown[]
    expect(call[0]).toEqual(buildProvisionerSpawnArgs({}))
    const spawnOptions = call[1] as {env: Record<string, string>}
    expect(spawnOptions.env.AGENT_REPOSITORY_NAME).toBe('repo')
    expect(spawnOptions.env).not.toHaveProperty('GITHUB_TOKEN')
  })

  it('surfaces the provisioner stderr and reports an incomplete teardown on a nonzero exit', async () => {
    const stderr =
      'state purge impossible: session purge failed under p/: denied\nTeardown incomplete: the scoped IAM cleanup finished, but session purge failed under p/: denied.'
    const spawn = fakeSpawn(1, '{"incomplete":["session purge failed under p/: denied"]}', stderr)
    await expect(runProvisionerCommand('{}', {manifest}, spawn)).rejects.toThrow(
      /teardown (?:failed or is )?incomplete.*session purge failed under p\//is,
    )
  })

  it('fails the CLI teardown when the provisioner reports an incomplete purge, after unwiring GitHub', async () => {
    const {deps} = teardownDeps(
      {variables: [STORAGE_VARIABLE_NAMES.bucket], secrets: ['FRO_BOT_S3_ACCESS_KEY_ID']},
      {
        runProvisioner: mock(async () => {
          throw new Error('Agent storage provisioner teardown incomplete: session purge failed under p/')
        }),
      },
    )
    await expect(runStorageTeardown('owner/repo', {purgeState: true}, deps)).rejects.toThrow(
      /variables and secrets were removed.*incomplete.*session purge failed/is,
    )
  })
})
