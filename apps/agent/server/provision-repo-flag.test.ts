import {describe, expect, it} from 'bun:test'

import {
  AGENT_REPOSITORY_ID,
  AGENT_REPOSITORY_NAME,
  AGENT_REPOSITORY_OWNER,
  AGENT_REPOSITORY_OWNER_ID,
  AGENT_WORKFLOW_NAME,
  applyRepositoryFlags,
  buildGitHubOidcTrustPolicy,
  main,
  parseProvisionArguments,
  parseRepositorySlug,
  performProvisioning,
  readRepositoryConfigFromEnv,
  resolveRepositoryWithGh,
  type IAMClientLike,
  type S3ClientLike,
} from './provision'

const GH_BODY = JSON.stringify({id: 987_654, name: 'Widget', owner: {id: 4242, login: 'Acme'}})

function recordingGh(stdout = GH_BODY) {
  const calls: string[][] = []
  return {
    calls,
    runGh: async (args: string[]) => {
      calls.push(args)
      return stdout
    },
  }
}

describe('parseRepositorySlug', () => {
  it.each([
    ['marcusrbrown/infra', {owner: 'marcusrbrown', repo: 'infra'}],
    ['fro-bot/.github', {owner: 'fro-bot', repo: '.github'}],
    ['a/b_c.d-e', {owner: 'a', repo: 'b_c.d-e'}],
  ])('accepts %s', (slug, expected) => {
    expect(parseRepositorySlug(slug)).toEqual(expected)
  })

  it.each([
    '',
    'infra',
    'a/b/c',
    '-oProxyCommand=x/y',
    'owner/-repo',
    'owner/..',
    'owner/.',
    'own er/repo',
    'owner/re po',
    'owner/repo;ls',
    'owner/re$po',
    '/repo',
    'owner/',
    'ow_ner/repo',
  ])('rejects %j', slug => {
    expect(() => parseRepositorySlug(slug)).toThrow(/--repo/)
  })
})

describe('resolveRepositoryWithGh', () => {
  it('asks gh for repos/OWNER/REPO and returns the numeric ids with the canonical names', async () => {
    const gh = recordingGh()
    const identity = await resolveRepositoryWithGh({owner: 'acme', repo: 'widget'}, gh.runGh)
    expect(identity).toEqual({owner: 'Acme', repo: 'Widget', repositoryId: '987654', repositoryOwnerId: '4242'})
    expect(gh.calls).toEqual([['api', 'repos/acme/widget']])
  })

  it('reaches a dot-leading repository name through one path segment', async () => {
    const gh = recordingGh()
    await resolveRepositoryWithGh({owner: 'fro-bot', repo: '.github'}, gh.runGh)
    expect(gh.calls).toEqual([['api', 'repos/fro-bot/.github']])
  })

  it('names the repository when gh fails, without echoing the failure body', async () => {
    const failing = async () => {
      throw new Error('gh: Not Found (HTTP 404)')
    }
    await expect(resolveRepositoryWithGh({owner: 'a', repo: 'b'}, failing)).rejects.toThrow(
      /Could not read repository a\/b from GitHub.*Not Found/,
    )
  })

  it.each([
    ['not json', 'nope'],
    ['no ids', JSON.stringify({name: 'x', owner: {login: 'y'}})],
    ['a non-numeric id', JSON.stringify({id: 'abc', name: 'x', owner: {id: 1, login: 'y'}})],
    ['a zero id', JSON.stringify({id: 0, name: 'x', owner: {id: 1, login: 'y'}})],
  ])('rejects a response with %s', async (_label, body) => {
    await expect(resolveRepositoryWithGh({owner: 'a', repo: 'b'}, async () => body)).rejects.toThrow(/GitHub/)
  })
})

describe('applyRepositoryFlags', () => {
  const stale = {
    [AGENT_REPOSITORY_OWNER]: 'old-owner',
    [AGENT_REPOSITORY_NAME]: 'old-repo',
    [AGENT_REPOSITORY_ID]: '1',
    [AGENT_REPOSITORY_OWNER_ID]: '2',
    [AGENT_WORKFLOW_NAME]: 'old.yaml',
    AGENT_S3_BUCKET: 'bucket',
  }

  it('returns the environment unchanged and resolves nothing without --repo or --workflow-name', async () => {
    const gh = recordingGh()
    const logs: string[] = []
    const env = await applyRepositoryFlags(['--plan'], stale, {runGh: gh.runGh, log: line => logs.push(line)})
    expect(env).toEqual(stale)
    expect(gh.calls).toEqual([])
    expect(logs).toEqual([])
  })

  it('fills the repository identity from GitHub when the environment has none', async () => {
    const gh = recordingGh()
    const env = await applyRepositoryFlags(['--repo', 'acme/widget'], {AGENT_S3_BUCKET: 'bucket'}, {runGh: gh.runGh})
    expect(env).toEqual({
      AGENT_S3_BUCKET: 'bucket',
      [AGENT_REPOSITORY_OWNER]: 'Acme',
      [AGENT_REPOSITORY_NAME]: 'Widget',
      [AGENT_REPOSITORY_ID]: '987654',
      [AGENT_REPOSITORY_OWNER_ID]: '4242',
    })
  })

  it('lets the flag win over disagreeing environment values and says so without printing ids', async () => {
    const gh = recordingGh()
    const logs: string[] = []
    const env = await applyRepositoryFlags(['--repo', 'acme/widget'], stale, {
      runGh: gh.runGh,
      log: line => logs.push(line),
    })
    expect(env[AGENT_REPOSITORY_OWNER]).toBe('Acme')
    expect(env[AGENT_REPOSITORY_NAME]).toBe('Widget')
    expect(env[AGENT_REPOSITORY_ID]).toBe('987654')
    expect(env[AGENT_REPOSITORY_OWNER_ID]).toBe('4242')
    expect(env[AGENT_WORKFLOW_NAME]).toBe('old.yaml')
    expect(logs.join('\n')).toMatch(/--repo acme\/widget overrides/)
    expect(logs.join('\n')).toMatch(/AGENT_REPOSITORY_OWNER/)
  })

  it('stays quiet about overrides when the environment already agrees', async () => {
    const gh = recordingGh()
    const logs: string[] = []
    await applyRepositoryFlags(
      ['--repo', 'acme/widget'],
      {
        [AGENT_REPOSITORY_OWNER]: 'Acme',
        [AGENT_REPOSITORY_NAME]: 'Widget',
        [AGENT_REPOSITORY_ID]: '987654',
        [AGENT_REPOSITORY_OWNER_ID]: '4242',
      },
      {runGh: gh.runGh, log: line => logs.push(line)},
    )
    expect(logs.join('\n')).not.toMatch(/overrides/)
  })

  it('applies --workflow-name over the environment, with or without --repo', async () => {
    const gh = recordingGh()
    const alone = await applyRepositoryFlags(['--workflow-name', 'Fro Bot'], stale, {runGh: gh.runGh})
    expect(alone[AGENT_WORKFLOW_NAME]).toBe('Fro Bot')
    expect(alone[AGENT_REPOSITORY_OWNER]).toBe('old-owner')
    expect(gh.calls).toEqual([])

    const both = await applyRepositoryFlags(['--repo', 'acme/widget', '--workflow-name', 'Fro Bot'], {}, gh)
    expect(both[AGENT_WORKFLOW_NAME]).toBe('Fro Bot')
  })

  it('rejects a malformed --repo before calling gh', async () => {
    const gh = recordingGh()
    await expect(applyRepositoryFlags(['--repo', '-oProxyCommand=x/y'], {}, gh)).rejects.toThrow(/--repo/)
    expect(gh.calls).toEqual([])
  })

  it('requires a value for --repo and --workflow-name', async () => {
    const gh = recordingGh()
    await expect(applyRepositoryFlags(['--repo'], {}, gh)).rejects.toThrow(/--repo requires a value/)
    await expect(applyRepositoryFlags(['--workflow-name', '--plan'], {}, gh)).rejects.toThrow(
      /--workflow-name requires a value/,
    )
  })

  it.each(['Fro Bot', 'CI', 'Deploy: prod (main)', 'Fro Bot 🤖', 'a.b-c_d'])(
    'accepts the workflow display name %j',
    async name => {
      const gh = recordingGh()
      const env = await applyRepositoryFlags(['--workflow-name', name], {}, gh)
      expect(env[AGENT_WORKFLOW_NAME]).toBe(name)
    },
  )

  it.each([
    ['empty', ''],
    ['leading dash', '-x'],
    ['leading double dash', '--plan'],
    ['newline', 'Fro\nBot'],
    ['carriage return', 'Fro\rBot'],
    ['tab', 'Fro\tBot'],
    ['NUL', 'Fro\0Bot'],
    ['escape', 'Fro\u001BBot'],
    ['line separator', 'Fro\u2028Bot'],
    ['non-breaking space', 'Fro\u00A0Bot'],
    ['leading space', ' Fro Bot'],
    ['trailing space', 'Fro Bot '],
    ['101 characters', 'a'.repeat(101)],
  ])('rejects a workflow name with %s', async (_label, name) => {
    const gh = recordingGh()
    await expect(applyRepositoryFlags(['--workflow-name', name], {}, gh)).rejects.toThrow(/--workflow-name/)
  })

  it('accepts a workflow name of exactly 100 characters', async () => {
    const gh = recordingGh()
    const env = await applyRepositoryFlags(['--workflow-name', 'a'.repeat(100)], {}, gh)
    expect(env[AGENT_WORKFLOW_NAME]).toBe('a'.repeat(100))
  })

  it('carries a name with spaces through argument parsing into the trust policy unchanged', async () => {
    const args = ['--profile', 'fro-bot-storage', '--repo', 'acme/widget', '--workflow-name', 'Fro Bot', '--plan']
    expect(parseProvisionArguments(args)).toMatchObject({profile: 'fro-bot-storage', plan: true})

    const env = await applyRepositoryFlags(args, {}, recordingGh())
    const repository = readRepositoryConfigFromEnv(env)
    expect(repository.workflow).toBe('Fro Bot')

    const trust = buildGitHubOidcTrustPolicy(
      repository,
      'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
    )
    const statement = (trust.Statement as {Condition: {StringEquals: Record<string, unknown>}}[])[0]
    expect(statement?.Condition.StringEquals['token.actions.githubusercontent.com:workflow']).toBe('Fro Bot')
  })

  it('does not mutate the environment it was given', async () => {
    const gh = recordingGh()
    const source = {...stale}
    await applyRepositoryFlags(['--repo', 'acme/widget'], source, {runGh: gh.runGh})
    expect(source).toEqual(stale)
  })
})

describe('main with --repo', () => {
  it('documents --workflow-name as the workflow display name, not a file name', async () => {
    const output: string[] = []
    await main(['--help'], {}, line => output.push(line))
    const usage = output.join('\n')
    expect(usage).toMatch(/name:/)
    expect(usage).not.toMatch(/workflow file name/i)
  })

  it('lists --repo and --workflow-name in --help', async () => {
    const output: string[] = []
    await main(['--help'], {}, line => output.push(line))
    const usage = output.join('\n')
    expect(usage).toMatch(/--repo OWNER\/REPO/)
    expect(usage).toMatch(/--workflow-name/)
  })

  it('rejects a malformed --repo before touching AWS', async () => {
    await expect(main(['--repo', 'not a repo'], {})).rejects.toThrow(/--repo/)
  })

  it('accepts --repo during teardown argument checking and fails on the missing manifest, not the flag', async () => {
    await expect(main(['--teardown', '--repo', 'bad repo'], {})).rejects.toThrow(/--repo/)
  })
})

function recordingClients() {
  const calls: string[] = []
  const send = async (command: object): Promise<never> => {
    calls.push(command.constructor.name)
    throw new Error(`unexpected AWS request: ${command.constructor.name}`)
  }
  return {
    calls,
    client: {send} as unknown as IAMClientLike,
    s3Client: {send} as unknown as S3ClientLike,
  }
}

describe('a wildcard in the workflow name fails before any AWS request', () => {
  const BAD_NAMES = ['Fro Bot?', 'Fro Bot*', '*', '?', 'Fro*Bot', 'Fr?o Bot']
  const IDENTITY = {
    [AGENT_REPOSITORY_OWNER]: 'acme',
    [AGENT_REPOSITORY_NAME]: 'widget',
    [AGENT_REPOSITORY_ID]: '987654',
    [AGENT_REPOSITORY_OWNER_ID]: '4242',
  }
  const BUCKET_ENV = {
    AGENT_S3_BUCKET: 'bucket',
    AGENT_S3_EXPECTED_BUCKET_OWNER: '123456789012',
    AGENT_S3_PREFIX: 'fro-bot-state/',
  }

  it.each(BAD_NAMES)('rejects %j from --workflow-name while parsing the flag', async name => {
    const gh = recordingGh()
    await expect(applyRepositoryFlags(['--workflow-name', name], {}, gh)).rejects.toThrow(/--workflow-name.*wildcard/i)
    expect(gh.calls).toEqual([])
  })

  it.each(BAD_NAMES)('rejects %j from AGENT_WORKFLOW_NAME before the OIDC provisioner sends a request', async name => {
    const aws = recordingClients()
    await expect(
      performProvisioning({
        env: {...IDENTITY, ...BUCKET_ENV, [AGENT_WORKFLOW_NAME]: name},
        client: aws.client,
        s3Client: aws.s3Client,
        printLine: () => {},
      }),
    ).rejects.toThrow(/workflow name.*wildcard/i)
    expect(aws.calls).toEqual([])
  })

  it.each(BAD_NAMES)('rejects %j from a pre-built repository config before any request', async name => {
    const aws = recordingClients()
    await expect(
      performProvisioning({
        env: BUCKET_ENV,
        repository: {owner: 'acme', repo: 'widget', repositoryId: '1', repositoryOwnerId: '2', workflow: name},
        client: aws.client,
        s3Client: aws.s3Client,
        printLine: () => {},
      }),
    ).rejects.toThrow(/workflow name.*wildcard/i)
    expect(aws.calls).toEqual([])
  })

  it.each(BAD_NAMES)('rejects %j from the store input in main, before any client exists', async name => {
    // No bucket configuration: if the name slipped through, the run would stop at the bucket check, not on the name.
    await expect(
      main(['--profile', 'fro-bot-storage', '--plan'], {...IDENTITY, [AGENT_WORKFLOW_NAME]: name}),
    ).rejects.toThrow(/workflow name.*wildcard/i)
  })

  it.each(BAD_NAMES)('rejects %j from --workflow-name in main, before any client exists', async name => {
    await expect(
      main(['--profile', 'fro-bot-storage', '--repo', 'acme/widget', '--workflow-name', name], {}, () => {}, {
        runGh: async () => GH_BODY,
        log: () => {},
      }),
    ).rejects.toThrow(/--workflow-name.*wildcard/i)
  })

  it('gives the flag and the store input the same rules', async () => {
    for (const name of ['', ' x', 'x ', '-x', 'a\nb', 'a'.repeat(101)]) {
      const aws = recordingClients()
      await expect(applyRepositoryFlags(['--workflow-name', name], {}, recordingGh())).rejects.toThrow(
        /--workflow-name/,
      )
      await expect(
        performProvisioning({
          env: {...BUCKET_ENV},
          repository: {owner: 'acme', repo: 'widget', repositoryId: '1', repositoryOwnerId: '2', workflow: name},
          client: aws.client,
          s3Client: aws.s3Client,
          printLine: () => {},
        }),
      ).rejects.toThrow(/workflow name/i)
      expect(aws.calls).toEqual([])
    }
  })

  it('still accepts a plain display name from the store input', async () => {
    const aws = recordingClients()
    // It gets past validation and fails at the first AWS request, which the fake refuses.
    await expect(
      performProvisioning({
        env: {...IDENTITY, ...BUCKET_ENV, [AGENT_WORKFLOW_NAME]: 'Fro Bot'},
        client: aws.client,
        s3Client: aws.s3Client,
        printLine: () => {},
      }),
    ).rejects.toThrow(/unexpected AWS request/)
    expect(aws.calls.length).toBeGreaterThan(0)
  })
})
