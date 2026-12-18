/// <reference types="bun" />

import type {SpinnerResult} from '@clack/prompts'

import type {ProfileChoice, RunSetupDeps, SetupOptions} from './index'
import type {ClackCancel} from './prompts'

import {join} from 'node:path'

import * as clack from '@clack/prompts'
import {afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn} from 'bun:test'

import {runSetupCommand} from './index'
import {verifyModelsAvailable} from './validation'

// `agent setup` flag handling. Every boundary is injected: `gh`, the proxy, the management key store, the
// prompts and the TTY check. Nothing here reaches GitHub, the proxy or a terminal. The fake records the label of
// every prompt that would have appeared, so each case asserts exactly which prompts fire.

const REPO = 'owner/repo'
const KEY = 'sk-existing-key-0123456789'

// The Systematic profile flag reads the operator's user config and Systematic's schema; both are served from
// memory (the vendored schema copy the plugin tests use), so no file or network is touched.
const SCHEMA_FILE = join(import.meta.dir, '..', 'plugin', '__fixtures__', 'systematic-config.schema.json')
const MIXED_BODY = {agents: {explorer: {model: 'anthropic/claude-test-1'}, fixer: {model: 'openai/gpt-test-1'}}}
const GO_BODY = {agents: {explorer: {model: 'opencode-go/glm-test-1'}}}
const USER_CONFIG = JSON.stringify({profiles: {mixed: MIXED_BODY, gogo: GO_BODY}})
const PROFILE_VARIABLE = 'FRO_BOT_SYSTEMATIC_CONFIG'

let schemaText = ''

beforeAll(async () => {
  schemaText = await Bun.file(SCHEMA_FILE).text()
  expect(schemaText.length).toBeGreaterThan(1000)
})

interface Harness {
  /** Label of each prompt that fired, in order. */
  prompts: string[]
  /** Secret and variable writes, `name=value`. */
  writes: string[]
  createdKeys: string[]
  deletedKeys: string[]
  /** Answers for confirms, by label prefix; any confirm not listed answers `true`. */
  confirmAnswers: Record<string, boolean>
  /** Names already present on the repository. */
  existingSecrets: string[]
  existingVariables: string[]
  /** Models the fake proxy check was asked about. */
  verifiedModels: string[]
  /** Calls that reach GitHub or the proxy; zero means a run failed before touching either. */
  ghCalls: number
  /** Setup summary notes, which a confirmation never replaces. */
  notes: string[]
  /** The Systematic user config text; `undefined` = no file. */
  userConfig: string | undefined
  /** Value `FRO_BOT_SYSTEMATIC_CONFIG` already holds on the repository; `undefined` = not set. */
  profileVariable: string | undefined
  /** Make listing repository variables through `gh` fail. */
  variableListFails: boolean
}

const PROMPT = {
  providers: 'providers',
  model: 'model',
  keyName: 'Name this new CLIProxyAPI key',
  repo: 'Target GitHub repository',
  harness: 'Choose the harness to configure',
  profile: 'profile picker',
  proceed: 'Proceed with GitHub secret and variable updates?',
  overwrite: 'Overwrite the existing GitHub values?',
  keyReuse: 'key-reuse',
} as const

function makeSpinner(): SpinnerResult {
  return {
    message: () => {},
    start: () => {},
    stop: () => {},
    cancel: () => {},
    error: () => {},
    clear: () => {},
    isCancelled: false,
  }
}

function makeHarness(overrides: Partial<Harness> = {}): Harness {
  return {
    prompts: [],
    writes: [],
    createdKeys: [],
    deletedKeys: [],
    confirmAnswers: {},
    existingSecrets: [],
    existingVariables: [],
    verifiedModels: [],
    ghCalls: 0,
    notes: [],
    userConfig: USER_CONFIG,
    profileVariable: undefined,
    variableListFails: false,
    ...overrides,
  }
}

function makeDeps(world: Harness, interactive: boolean): RunSetupDeps {
  let listCalls = 0
  const writtenNames = () => world.writes.map(write => write.split('=')[0] ?? '')

  const touch = <T>(value: T): T => {
    world.ghCalls += 1
    return value
  }

  return {
    interactive,
    baseUrl: 'https://cliproxy.test',
    commandLabel: 'agent setup',
    resolveManagementKey: () => 'mgmt-test-key',
    gh: {
      assertGhInstalled: mock(async () => touch(undefined)),
      assertGhAuthenticated: mock(async () => touch(undefined)),
      assertRepoAccess: mock(async () => touch(undefined)),
      listExistingGhNames: mock(async (_repo: string, kind: 'secret' | 'variable') => {
        listCalls += 1
        // The first two calls are the pre-write collision check; later ones are the readback.
        if (listCalls <= 2) return kind === 'secret' ? world.existingSecrets : world.existingVariables
        return writtenNames()
      }),
      createManagementApiKey: mock(async (_baseUrl: string, _mgmtKey: string, keyValue: string) => {
        world.createdKeys.push(keyValue)
      }),
      deleteManagementApiKey: mock(async (_baseUrl: string, _mgmtKey: string, keyValue: string) => {
        world.deletedKeys.push(keyValue)
      }),
      applyGhValue: mock(async (_kind: 'secret' | 'variable', name: string, _repo: string, value: string) => {
        world.writes.push(`${name}=${value}`)
      }),
      withGhRetry: async <T>(_label: string, fn: (spinner: SpinnerResult) => Promise<T>): Promise<T> =>
        fn(makeSpinner()),
    },
    prompts: {
      promptValue: async <T>(prompt: Promise<T | ClackCancel>): Promise<T> => {
        const value = await prompt
        if (clack.isCancel(value)) throw new Error('prompt cancelled')
        return value
      },
      confirm: ((options: {message: string}) => {
        const label = options.message.startsWith('You supplied --key') ? PROMPT.keyReuse : options.message
        world.prompts.push(label)
        const answer = world.confirmAnswers[label] ?? true
        return Promise.resolve(answer)
      }) as unknown as typeof clack.confirm,
      intro: () => {},
      note: (message?: string) => {
        world.notes.push(message ?? '')
      },
      outro: () => {},
      promptForProviders: async () => {
        world.prompts.push(PROMPT.providers)
        return ['anthropic', 'openai']
      },
      promptForModel: async providers => {
        // The real prompt returns a single provider's default without asking.
        if (providers.length === 1) return `${providers[0]}/default-model`
        world.prompts.push(PROMPT.model)
        return 'openai/gpt-prompted'
      },
      promptForProfile: async (): Promise<ProfileChoice> => {
        world.prompts.push(PROMPT.profile)
        return {kind: 'skip'}
      },
    },
    smoke: {runSmokeTest: async () => ({kind: 'pass' as const, message: 'ok', runUrl: 'https://example.test/run/1'})},
    validation: {
      assertProxyReachable: async () => touch(undefined),
      assertProxyKeyWorks: async () => {},
      verifyModelsAvailable: async (
        _baseUrl: string,
        _key: string,
        _providers: string[],
        model: string | undefined,
      ) => {
        world.verifiedModels.push(model ?? '(provider default)')
      },
    },
    workflow: {checkFroBotWorkflow: async () => ({kind: 'analyzed' as const, stepsWithGaps: []})},
    systematic: {
      runGh: mock(async (args: string[]) => {
        touch(undefined)
        if (args[0] === 'variable' && args[1] === 'list') {
          if (world.variableListFails) return {stdout: '', stderr: 'HTTP 502: Bad Gateway', exitCode: 1}
          // The write is read back, so a variable written earlier in the run must be listed.
          const written = world.writes
            .filter(write => write.startsWith(`${PROFILE_VARIABLE}=`))
            .map(write => ({name: PROFILE_VARIABLE, value: write.slice(PROFILE_VARIABLE.length + 1)}))
          const current =
            world.profileVariable === undefined || written.length > 0
              ? []
              : [{name: PROFILE_VARIABLE, value: world.profileVariable}]
          return {stdout: JSON.stringify([...current, ...written]), stderr: '', exitCode: 0}
        }
        return {stdout: '', stderr: 'unexpected gh command', exitCode: 1}
      }),
      checkWiring: async repo => ({repo, listing: {kind: 'listed' as const}, workflows: [], repoNotes: []}),
      fetch: async () => new Response(schemaText),
      readText: async (path: string) => (path.endsWith('systematic.jsonc') ? world.userConfig : undefined),
    },
  }
}

/** Every flag the wizard could prompt for. `force` and `ackKeyReuse` cover the two confirmations. */
const ALL_FLAGS: SetupOptions = {
  key: KEY,
  repo: REPO,
  harness: 'opencode',
  providers: 'anthropic,openai',
  model: 'openai/gpt-5.4-mini',
  force: true,
  ackKeyReuse: true,
}

const writtenModel = (world: Harness) => world.writes.find(write => write.startsWith('FRO_BOT_MODEL='))

let warnSpy: ReturnType<typeof spyOn<typeof clack.log, 'warn'>>
let infoSpy: ReturnType<typeof spyOn<typeof clack.log, 'info'>>
let exitSpy: ReturnType<typeof spyOn<typeof process, 'exit'>>
let textSpy: ReturnType<typeof spyOn<typeof clack, 'text'>>
let selectSpy: ReturnType<typeof spyOn<typeof clack, 'select'>>
let world: Harness

beforeEach(() => {
  world = makeHarness()
  warnSpy = spyOn(clack.log, 'warn').mockImplementation(() => {})
  infoSpy = spyOn(clack.log, 'info').mockImplementation(() => {})
  // cancelAndExit calls the global process.exit; make it unwind instead of ending the test run.
  exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`)
  }) as typeof process.exit)
  // The wizard's own text and select calls build their prompt before it reaches the injected `promptValue`.
  textSpy = spyOn(clack, 'text').mockImplementation((async (options: {message: string}) => {
    world.prompts.push(options.message)
    if (options.message === PROMPT.keyName) return 'prompted-key'
    if (options.message === PROMPT.repo) return REPO
    return 'GENERIC_SECRET'
  }) as unknown as typeof clack.text)
  selectSpy = spyOn(clack, 'select').mockImplementation((async (options: {message: string}) => {
    world.prompts.push(options.message)
    return 'opencode'
  }) as unknown as typeof clack.select)
})

afterEach(() => {
  warnSpy.mockRestore()
  infoSpy.mockRestore()
  exitSpy.mockRestore()
  textSpy.mockRestore()
  selectSpy.mockRestore()
})

async function run(
  options: SetupOptions,
  interactive: boolean,
  overrides: (deps: RunSetupDeps) => RunSetupDeps = d => d,
) {
  await runSetupCommand(options, overrides(makeDeps(world, interactive)))
}

describe('agent setup flags: interactive (TTY)', () => {
  it('asks nothing for the values given by flags (the reported bug)', async () => {
    const {force: _force, ackKeyReuse: _ack, ...flags} = ALL_FLAGS
    await run(flags, true)

    // Left: the Systematic profile picker (no flag exists for it) and the plan confirmation.
    expect(world.prompts).toEqual([PROMPT.profile, PROMPT.proceed])
    expect(writtenModel(world)).toBe('FRO_BOT_MODEL=openai/gpt-5.4-mini')
    expect(world.verifiedModels).toEqual(['openai/gpt-5.4-mini'])
  })

  it('does not ask for providers when --providers is given', async () => {
    await run({...ALL_FLAGS, model: undefined}, true)
    expect(world.prompts).not.toContain(PROMPT.providers)
    // Two providers and no model: the model is a value that was not given.
    expect(world.prompts).toContain(PROMPT.model)
  })

  it('does not ask for the model when --model is given', async () => {
    await run({...ALL_FLAGS, providers: undefined}, true)
    expect(world.prompts).toContain(PROMPT.providers)
    expect(world.prompts).not.toContain(PROMPT.model)
    expect(writtenModel(world)).toBe('FRO_BOT_MODEL=openai/gpt-5.4-mini')
  })

  it('asks nothing about the model for a single provider without --model', async () => {
    await run({...ALL_FLAGS, providers: 'anthropic', model: undefined}, true)
    expect(world.prompts).not.toContain(PROMPT.model)
    expect(world.prompts).not.toContain(PROMPT.providers)
    expect(writtenModel(world)).toBe('FRO_BOT_MODEL=anthropic/default-model')
  })

  it('asks for the repository, harness, providers, model and key name when none is given', async () => {
    await run({}, true)
    expect(world.prompts).toEqual([
      PROMPT.keyName,
      PROMPT.harness,
      PROMPT.repo,
      PROMPT.providers,
      PROMPT.model,
      PROMPT.profile,
      PROMPT.proceed,
    ])
  })

  it('asks only for the repository when it is the one value missing', async () => {
    await run({...ALL_FLAGS, repo: undefined}, true)
    expect(world.prompts).toEqual([PROMPT.repo, PROMPT.profile, PROMPT.proceed])
  })

  it('asks only for the harness when it is the one value missing', async () => {
    await run({...ALL_FLAGS, harness: undefined}, true)
    expect(world.prompts).toEqual([PROMPT.harness, PROMPT.profile, PROMPT.proceed])
  })

  it('--key skips key creation and the key-name prompt', async () => {
    await run(ALL_FLAGS, true)
    expect(world.createdKeys).toEqual([])
    expect(world.prompts).not.toContain(PROMPT.keyName)
  })

  it('without --key creates a key and asks for its name', async () => {
    await run({...ALL_FLAGS, key: undefined, ackKeyReuse: false}, true)
    expect(world.prompts).toContain(PROMPT.keyName)
    expect(world.createdKeys).toHaveLength(1)
    expect(world.createdKeys[0]).toStartWith('sk-prompted-key-')
  })

  it('skips the provider, model and profile prompts for a harness that has none', async () => {
    await run({...ALL_FLAGS, harness: 'claude-code', providers: undefined, model: undefined}, true)
    expect(world.prompts).toEqual([PROMPT.proceed])
  })

  it('rejects a --model that does not match --providers before touching GitHub', async () => {
    await expect(run({...ALL_FLAGS, providers: 'anthropic', model: 'openai/gpt-5.4-mini'}, true)).rejects.toThrow(
      /does not match selected providers/,
    )
    expect(world.ghCalls).toBe(0)
    expect(world.prompts).toEqual([])
  })

  it('rejects an unknown --providers value before touching GitHub', async () => {
    await expect(run({...ALL_FLAGS, providers: 'claude'}, true)).rejects.toThrow(/Unknown provider/)
    expect(world.ghCalls).toBe(0)
  })

  describe('overwrite confirmation', () => {
    beforeEach(() => {
      world.existingSecrets = ['OPENCODE_AUTH_JSON']
    })

    it('still asks without --force', async () => {
      await run({...ALL_FLAGS, force: false}, true)
      expect(world.prompts).toContain(PROMPT.overwrite)
      expect(writtenModel(world)).toBeDefined()
    })

    it('leaves the repository untouched when the answer is no', async () => {
      world.confirmAnswers[PROMPT.overwrite] = false
      await expect(run({...ALL_FLAGS, force: false}, true)).rejects.toThrow('process.exit(0)')
      expect(world.writes).toEqual([])
    })

    it('is skipped by --force', async () => {
      await run(ALL_FLAGS, true)
      expect(world.prompts).not.toContain(PROMPT.overwrite)
      expect(writtenModel(world)).toBeDefined()
    })
  })

  describe('key-reuse acknowledgement', () => {
    beforeEach(() => {
      world.existingSecrets = ['OPENCODE_AUTH_JSON']
    })

    it('still asks when --key is reused over an existing OPENCODE_AUTH_JSON', async () => {
      await run({...ALL_FLAGS, ackKeyReuse: false}, true)
      expect(world.prompts).toContain(PROMPT.keyReuse)
    })

    it('stops when the answer is no', async () => {
      world.confirmAnswers[PROMPT.keyReuse] = false
      await expect(run({...ALL_FLAGS, ackKeyReuse: false}, true)).rejects.toThrow('process.exit(0)')
      expect(world.writes).toEqual([])
    })

    it('is skipped by --ack-key-reuse', async () => {
      await run(ALL_FLAGS, true)
      expect(world.prompts).not.toContain(PROMPT.keyReuse)
    })
  })
})

/** Any prompt in a non-TTY run would hang a pipe: make it a failure instead. */
const forbidPrompts = (deps: RunSetupDeps): RunSetupDeps => ({
  ...deps,
  prompts: {
    promptValue: () => Promise.reject(new Error('prompted without a TTY')),
    confirm: () => Promise.reject(new Error('prompted without a TTY')),
    intro: () => {
      throw new Error('prompted without a TTY')
    },
    note: () => {
      throw new Error('prompted without a TTY')
    },
    outro: () => {
      throw new Error('prompted without a TTY')
    },
    promptForProviders: () => Promise.reject(new Error('prompted without a TTY')),
    promptForModel: () => Promise.reject(new Error('prompted without a TTY')),
    promptForProfile: () => Promise.reject(new Error('prompted without a TTY')),
  },
})

describe('agent setup flags: non-interactive (no TTY)', () => {
  it('runs with every flag given and prompts for nothing', async () => {
    await run(ALL_FLAGS, false, forbidPrompts)
    expect(world.prompts).toEqual([])
    expect(writtenModel(world)).toBe('FRO_BOT_MODEL=openai/gpt-5.4-mini')
    expect(world.createdKeys).toEqual([])
  })

  it.each([
    ['--key', {key: undefined}],
    ['--repo', {repo: undefined}],
    ['--harness', {harness: undefined}],
  ] satisfies [string, Partial<SetupOptions>][])(
    'fails fast naming %s when it is missing, without prompting or touching GitHub',
    async (flag, missing) => {
      await expect(run({...ALL_FLAGS, ...missing}, false, forbidPrompts)).rejects.toThrow(
        `${flag} is required when stdin is not a TTY`,
      )
      expect(world.prompts).toEqual([])
      expect(world.ghCalls).toBe(0)
      expect(textSpy).not.toHaveBeenCalled()
      expect(selectSpy).not.toHaveBeenCalled()
    },
  )

  it('fails fast when several providers are given without --model', async () => {
    await expect(run({...ALL_FLAGS, model: undefined}, false, forbidPrompts)).rejects.toThrow(
      'Pass --model <provider/model-id> when selecting multiple providers.',
    )
    expect(world.ghCalls).toBe(0)
  })

  it('refuses to overwrite existing values without --force', async () => {
    world.existingSecrets = ['OPENCODE_AUTH_JSON']
    await expect(run({...ALL_FLAGS, force: false, ackKeyReuse: true}, false, forbidPrompts)).rejects.toThrow(/--force/)
    expect(world.writes).toEqual([])
  })

  it('refuses key reuse without --ack-key-reuse', async () => {
    world.existingSecrets = ['OPENCODE_AUTH_JSON']
    await expect(run({...ALL_FLAGS, ackKeyReuse: false}, false, forbidPrompts)).rejects.toThrow(/Pass --ack-key-reuse/)
    expect(world.writes).toEqual([])
  })

  it('overwrites with --force and --ack-key-reuse', async () => {
    world.existingSecrets = ['OPENCODE_AUTH_JSON']
    await run(ALL_FLAGS, false, forbidPrompts)
    expect(writtenModel(world)).toBeDefined()
  })
})

// ─── --key-name, --profile and --yes: a run with no prompt at all ─────────────

/** Reuse an existing key: every value comes from a flag, so a TTY run asks nothing. */
const REUSE_KEY_FLAGS: SetupOptions = {...ALL_FLAGS, profile: 'mixed', yes: true}

/** Create a key: the name comes from `--key-name` rather than a prompt. */
const NEW_KEY_FLAGS: SetupOptions = {
  ...ALL_FLAGS,
  key: undefined,
  ackKeyReuse: undefined,
  keyName: 'my-ci',
  profile: 'none',
  yes: true,
}

const profileWrites = (world: Harness) => world.writes.filter(write => write.startsWith(`${PROFILE_VARIABLE}=`))

describe('agent setup flags: no prompts on a TTY', () => {
  it('reusing a key with every flag given fires zero prompts and publishes the profile', async () => {
    await run(REUSE_KEY_FLAGS, true)
    expect(world.prompts).toEqual([])
    expect(world.createdKeys).toEqual([])
    expect(profileWrites(world)).toHaveLength(1)
    expect(writtenModel(world)).toBe('FRO_BOT_MODEL=openai/gpt-5.4-mini')
  })

  it('creating a key with every flag given fires zero prompts', async () => {
    await run(NEW_KEY_FLAGS, true)
    expect(world.prompts).toEqual([])
    expect(world.createdKeys).toHaveLength(1)
    expect(world.createdKeys[0]).toStartWith('sk-my-ci-')
    expect(profileWrites(world)).toEqual([])
  })
})

describe('agent setup flags: --key-name', () => {
  const withoutKey: SetupOptions = {...ALL_FLAGS, key: undefined, ackKeyReuse: undefined, profile: 'none', yes: true}

  it('names the new key and skips the name prompt', async () => {
    await run({...withoutKey, keyName: 'my-ci'}, true)
    expect(world.prompts).not.toContain(PROMPT.keyName)
    expect(world.createdKeys[0]).toStartWith('sk-my-ci-')
  })

  it('is asked for when absent', async () => {
    await run(withoutKey, true)
    expect(world.prompts).toEqual([PROMPT.keyName])
    expect(world.createdKeys[0]).toStartWith('sk-prompted-key-')
  })

  it('is refused together with --key, before any GitHub or proxy call', async () => {
    await expect(run({...ALL_FLAGS, keyName: 'my-ci'}, true)).rejects.toThrow(/--key-name.*--key/)
    expect(world.ghCalls).toBe(0)
    expect(world.prompts).toEqual([])
  })

  it.each([
    ['empty', ''],
    ['blank', '   '],
  ])("rejects a %s name with the prompt's message, before any call", async (_label, keyName) => {
    await expect(run({...withoutKey, keyName}, true)).rejects.toThrow('Key name is required.')
    expect(world.ghCalls).toBe(0)
    expect(world.createdKeys).toEqual([])
  })
})

describe('agent setup flags: --profile', () => {
  const profileFlags: SetupOptions = {...ALL_FLAGS, yes: true}

  it('publishes the named profile without opening the picker', async () => {
    await run({...profileFlags, profile: 'mixed'}, true)
    expect(world.prompts).toEqual([])
    expect(profileWrites(world)).toHaveLength(1)
    expect(profileWrites(world)[0]).toContain('"profile":"mixed"')
  })

  it('opens the picker when absent', async () => {
    await run(profileFlags, true)
    expect(world.prompts).toEqual([PROMPT.profile])
    expect(profileWrites(world)).toEqual([])
  })

  it('`none` skips the profile without the picker and without reading the variable', async () => {
    await run({...profileFlags, profile: 'none'}, true)
    expect(world.prompts).toEqual([])
    expect(profileWrites(world)).toEqual([])
    expect(world.notes.join('\n')).toContain(`variable ${PROFILE_VARIABLE}: skipped`)
  })

  it.each([
    ['an unknown profile', {profile: 'nope'}, /nope/],
    ['an empty name', {profile: ''}, /must not be empty/],
    ['a profile whose models use a provider that is not installed', {profile: 'gogo'}, /opencode-go/],
    ['a profile with the claude-code harness', {profile: 'mixed', harness: 'claude-code'}, /opencode harness/],
  ] satisfies [string, Partial<SetupOptions>, RegExp][])(
    'rejects %s before any GitHub or proxy call',
    async (_label, override, message) => {
      await expect(run({...profileFlags, ...override}, true)).rejects.toThrow(message)
      expect(world.ghCalls).toBe(0)
      expect(world.writes).toEqual([])
      expect(world.prompts).toEqual([])
    },
  )

  it('rejects any profile when there is no user config, before any call', async () => {
    world.userConfig = undefined
    await expect(run({...profileFlags, profile: 'mixed'}, true)).rejects.toThrow(/No Systematic user config/)
    expect(world.ghCalls).toBe(0)
  })

  it('still lets `none` through when there is no user config', async () => {
    world.userConfig = undefined
    await run({...profileFlags, profile: 'none'}, true)
    expect(world.prompts).toEqual([])
  })

  it('checks the profile against the providers picked at the prompt, before any write', async () => {
    // Providers are not known until the prompt answers, so only existence is checked up front.
    await expect(run({...profileFlags, providers: undefined, model: undefined, profile: 'gogo'}, true)).rejects.toThrow(
      /opencode-go/,
    )
    expect(world.writes).toEqual([])
  })
})

describe('agent setup flags: --yes', () => {
  const yesFlags: SetupOptions = {...ALL_FLAGS, profile: 'none'}

  it('skips the plan confirmation and still prints the plan', async () => {
    await run({...yesFlags, yes: true}, true)
    expect(world.prompts).toEqual([])
    expect(world.notes.join('\n')).toContain(`Repository: ${REPO}`)
    expect(writtenModel(world)).toBeDefined()
  })

  it('asks for the plan confirmation when absent', async () => {
    await run(yesFlags, true)
    expect(world.prompts).toEqual([PROMPT.proceed])
  })

  it('does not imply --force: the overwrite confirmation still fires', async () => {
    world.existingSecrets = ['OPENCODE_AUTH_JSON']
    await run({...yesFlags, yes: true, force: false}, true)
    expect(world.prompts).toEqual([PROMPT.overwrite])
  })

  it('does not imply --ack-key-reuse: the key-reuse confirmation still fires', async () => {
    world.existingSecrets = ['OPENCODE_AUTH_JSON']
    await run({...yesFlags, yes: true, ackKeyReuse: false}, true)
    expect(world.prompts).toEqual([PROMPT.keyReuse])
  })

  it('does not write when the overwrite it left in place is declined', async () => {
    world.existingSecrets = ['OPENCODE_AUTH_JSON']
    world.confirmAnswers[PROMPT.overwrite] = false
    await expect(run({...yesFlags, yes: true, force: false}, true)).rejects.toThrow('process.exit(0)')
    expect(world.writes).toEqual([])
  })
})

describe('agent setup flags: new flags without a TTY', () => {
  const forbid = (deps: RunSetupDeps): RunSetupDeps => ({
    ...deps,
    prompts: {
      promptValue: () => Promise.reject(new Error('prompted without a TTY')),
      confirm: () => Promise.reject(new Error('prompted without a TTY')),
      intro: () => {
        throw new Error('prompted without a TTY')
      },
      note: () => {
        throw new Error('prompted without a TTY')
      },
      outro: () => {
        throw new Error('prompted without a TTY')
      },
    },
  })

  it('--key-name together with --key is refused', async () => {
    await expect(run({...ALL_FLAGS, keyName: 'my-ci'}, false, forbid)).rejects.toThrow(/--key-name.*--key/)
    expect(world.ghCalls).toBe(0)
  })

  it('--key-name alone is refused: a run without a terminal cannot create a key', async () => {
    await expect(run({...ALL_FLAGS, key: undefined, keyName: 'my-ci'}, false, forbid)).rejects.toThrow(
      /--key-name.*interactive/,
    )
    expect(world.ghCalls).toBe(0)
  })

  it('--profile NAME is refused and points at the sync command', async () => {
    await expect(run({...ALL_FLAGS, profile: 'mixed'}, false, forbid)).rejects.toThrow(/agent plugin systematic/)
    expect(world.ghCalls).toBe(0)
  })

  it('--profile none and --yes are accepted and change nothing', async () => {
    await run({...ALL_FLAGS, profile: 'none', yes: true}, false, forbid)
    expect(world.prompts).toEqual([])
    expect(profileWrites(world)).toEqual([])
    expect(writtenModel(world)).toBeDefined()
  })
})

// ─── The profile variable is part of the overwrite gate ───────────────────────

describe('agent setup flags: --yes with a profile that overwrites an existing variable', () => {
  const OTHER_PAYLOAD = JSON.stringify({
    profile: 'other',
    profiles: {other: {agents: {fixer: {model: 'anthropic/x-1'}}}},
  })
  const SAME_PAYLOAD = JSON.stringify({profile: 'mixed', profiles: {mixed: MIXED_BODY}})
  // Only the profile variable exists: nothing in the harness template collides, so only the profile can trip the gate.
  const gated: SetupOptions = {...ALL_FLAGS, force: false, yes: true, profile: 'mixed'}

  it('asks before replacing a different profile, even with --yes', async () => {
    world.profileVariable = OTHER_PAYLOAD
    await run(gated, true)
    expect(world.prompts).toEqual([PROMPT.overwrite])
    expect(profileWrites(world)).toHaveLength(1)
  })

  it('writes nothing at all when the answer is no', async () => {
    world.profileVariable = OTHER_PAYLOAD
    world.confirmAnswers[PROMPT.overwrite] = false
    await expect(run(gated, true)).rejects.toThrow('process.exit(0)')
    expect(world.writes).toEqual([])
    expect(world.createdKeys).toEqual([])
  })

  it('names the variable in the warning', async () => {
    world.profileVariable = OTHER_PAYLOAD
    await run(gated, true)
    expect(warnSpy.mock.calls.flat().join('\n')).toContain(PROFILE_VARIABLE)
  })

  it('--force goes through without asking', async () => {
    world.profileVariable = OTHER_PAYLOAD
    await run({...gated, force: true}, true)
    expect(world.prompts).toEqual([])
    expect(profileWrites(world)).toHaveLength(1)
  })

  it('does not gate a profile that is new', async () => {
    await run(gated, true)
    expect(world.prompts).toEqual([])
    expect(profileWrites(world)).toHaveLength(1)
  })

  it('does not gate a profile identical to the stored one, and does not rewrite it', async () => {
    world.profileVariable = SAME_PAYLOAD
    await run(gated, true)
    expect(world.prompts).toEqual([])
    expect(profileWrites(world)).toEqual([])
  })

  it('does not gate `--profile none` over an existing variable, which is left untouched', async () => {
    world.profileVariable = OTHER_PAYLOAD
    await run({...gated, profile: 'none'}, true)
    expect(world.prompts).toEqual([])
    expect(profileWrites(world)).toEqual([])
  })

  it('stops before any write when the stored value cannot be read', async () => {
    world.profileVariable = OTHER_PAYLOAD
    world.variableListFails = true
    await expect(run(gated, true)).rejects.toThrow()
    expect(world.writes).toEqual([])
  })
})

// ─── The model is checked against the proxy catalog on a TTY too ──────────────

describe('agent setup flags: model catalog check on a TTY', () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>
  let catalog: {id: string; owned_by: string}[]
  let requests: {url: string; authorization: string | undefined}[]

  /** The real catalog check, against a fake `/v1/models`: only the network is replaced. */
  const realCheck = (deps: RunSetupDeps): RunSetupDeps => ({
    ...deps,
    validation: {
      assertProxyReachable: async () => {},
      assertProxyKeyWorks: async () => {},
      verifyModelsAvailable,
    },
  })

  beforeEach(() => {
    catalog = [
      {id: 'claude-sonnet-4-6', owned_by: 'anthropic'},
      {id: 'gpt-5.4-mini', owned_by: 'openai'},
    ]
    requests = []
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init?: RequestInit) => {
      requests.push({url: String(url), authorization: new Headers(init?.headers).get('authorization') ?? undefined})
      return Response.json({data: catalog})
    }) as unknown as typeof fetch)
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  const reuseKey: SetupOptions = {...ALL_FLAGS, profile: 'none', yes: true}
  const newKey: SetupOptions = {
    ...ALL_FLAGS,
    key: undefined,
    ackKeyReuse: undefined,
    keyName: 'my-ci',
    profile: 'none',
    yes: true,
  }

  describe('with --key', () => {
    it('stops before any write when the model is missing from the catalog', async () => {
      catalog = [{id: 'gpt-other', owned_by: 'openai'}]
      await expect(run(reuseKey, true, realCheck)).rejects.toThrow(/Model "gpt-5.4-mini" not found on proxy/)
      expect(world.writes).toEqual([])
      expect(world.createdKeys).toEqual([])
      expect(requests).toHaveLength(1)
      expect(requests[0]?.authorization).toBe(`Bearer ${KEY}`)
    })

    it('fails before the plan is shown, so nobody confirms a plan that cannot run', async () => {
      catalog = []
      await expect(run({...reuseKey, yes: false, profile: undefined}, true, realCheck)).rejects.toThrow()
      expect(world.prompts).toEqual([])
      expect(world.notes).toEqual([])
    })

    it('proceeds when the model is present', async () => {
      await run(reuseKey, true, realCheck)
      expect(requests).toHaveLength(1)
      expect(writtenModel(world)).toBe('FRO_BOT_MODEL=openai/gpt-5.4-mini')
    })

    it('makes no request for an anthropic-only setup', async () => {
      await run({...reuseKey, providers: 'anthropic', model: undefined}, true, realCheck)
      expect(requests).toEqual([])
      expect(writtenModel(world)).toBeDefined()
    })
  })

  describe('with a newly minted key', () => {
    it('removes the key and writes nothing when the model is missing from the catalog', async () => {
      catalog = [{id: 'gpt-other', owned_by: 'openai'}]
      await expect(run(newKey, true, realCheck)).rejects.toThrow(/Model "gpt-5.4-mini" not found on proxy/)
      expect(world.createdKeys).toHaveLength(1)
      expect(world.deletedKeys).toEqual(world.createdKeys)
      expect(world.writes).toEqual([])
      // The check ran with the key that was just minted.
      expect(requests[0]?.authorization).toBe(`Bearer ${world.createdKeys[0]}`)
    })

    it('keeps the key and proceeds when the model is present', async () => {
      await run(newKey, true, realCheck)
      expect(world.createdKeys).toHaveLength(1)
      expect(world.deletedKeys).toEqual([])
      expect(writtenModel(world)).toBe('FRO_BOT_MODEL=openai/gpt-5.4-mini')
    })
  })
})

// ─── --dry-run validates what it is given ─────────────────────────────────────

describe('agent setup flags: --dry-run', () => {
  let output: string[]

  async function dryRun(options: SetupOptions, interactive: boolean, commandLabel = 'agent setup') {
    output = []
    const deps = makeDeps(world, interactive)
    await runSetupCommand(
      {dryRun: true, ...options},
      {
        ...deps,
        commandLabel,
        ctx: {
          console: {
            log: (...args: unknown[]) => {
              output.push(args.join(' '))
            },
            error: () => {},
          },
          process: {stdout: {write: () => true}, stderr: {write: () => true}, exit: () => undefined as never},
        },
      },
    )
  }

  it.each([true, false])('with no flags still prints a preview (interactive: %s)', async interactive => {
    await dryRun({}, interactive)
    expect(output.join('\n')).toContain('No mutations will be performed.')
    expect(output.join('\n')).not.toContain('Systematic profile')
    expect(world.ghCalls).toBe(0)
  })

  it.each([true, false])('refuses --key-name together with --key (interactive: %s)', async interactive => {
    await expect(dryRun({key: KEY, keyName: 'my-ci'}, interactive)).rejects.toThrow(/--key-name.*--key/)
    expect(output).toEqual([])
  })

  it('refuses a blank --key-name', async () => {
    await expect(dryRun({keyName: '  '}, true)).rejects.toThrow('Key name is required.')
  })

  it('accepts --key-name on its own on a terminal', async () => {
    await dryRun({keyName: 'my-ci'}, true)
    expect(output.join('\n')).toContain('No mutations will be performed.')
  })

  it.each([true, false])('applies the provider and model checks (interactive: %s)', async interactive => {
    await expect(dryRun({providers: 'anthropic', model: 'openai/gpt-5.4-mini'}, interactive)).rejects.toThrow(
      /does not match selected providers/,
    )
    await expect(dryRun({providers: 'claude'}, interactive)).rejects.toThrow(/Unknown provider/)
  })

  it('lists the requested profile as unverified: the preview stays offline', async () => {
    await dryRun({profile: 'mixed', harness: 'opencode'}, true)
    expect(output.join('\n')).toContain(
      'Systematic profile: mixed (not verified: a dry run does not read your Systematic config)',
    )
    expect(world.ghCalls).toBe(0)
  })

  it('lists --profile none as skipped', async () => {
    await dryRun({profile: 'none'}, true)
    expect(output.join('\n')).toContain('Systematic profile: none (skipped)')
  })

  it('does not read the Systematic config or the schema', async () => {
    world.userConfig = undefined
    await dryRun({profile: 'does-not-exist'}, true)
    expect(output.join('\n')).toContain('Systematic profile: does-not-exist (not verified')
  })

  it.each([
    ['an empty profile', {profile: ''}, true, /must not be empty/],
    [
      'a profile with the claude-code harness',
      {profile: 'mixed', harness: 'claude-code' as const},
      true,
      /opencode harness/,
    ],
    ['a named profile without a terminal', {profile: 'mixed'}, false, /interactive terminal/],
  ] satisfies [string, SetupOptions, boolean, RegExp][])(
    'refuses %s',
    async (_label, options, interactive, message) => {
      await expect(dryRun(options, interactive)).rejects.toThrow(message)
      expect(output).toEqual([])
    },
  )

  it('refuses --profile on cliproxy setup, which has no profile offer', async () => {
    await expect(dryRun({profile: 'mixed'}, true, 'cliproxy setup')).rejects.toThrow(
      /only available on `infra agent setup`/,
    )
  })
})

// ─── An explicit Anthropic model is checked against the catalog too ───────────

describe('agent setup flags: explicit anthropic model against the catalog', () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>
  let catalog: {id: string; owned_by: string}[]
  let requests: {authorization: string | undefined}[]

  const realCheck = (deps: RunSetupDeps): RunSetupDeps => ({
    ...deps,
    validation: {assertProxyReachable: async () => {}, assertProxyKeyWorks: async () => {}, verifyModelsAvailable},
  })
  /** No prompts and the real catalog check: what a run without a terminal does. */
  const noPromptsRealCheck = (deps: RunSetupDeps): RunSetupDeps => realCheck(forbidPrompts(deps))

  beforeEach(() => {
    catalog = [
      {id: 'claude-sonnet-4-6', owned_by: 'anthropic'},
      {id: 'gpt-5.4-mini', owned_by: 'openai'},
    ]
    requests = []
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (_url: string, init?: RequestInit) => {
      requests.push({authorization: new Headers(init?.headers).get('authorization') ?? undefined})
      return Response.json({data: catalog})
    }) as unknown as typeof fetch)
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  const MISSING = 'anthropic/claude-not-in-catalog'
  const anthropicOnly: SetupOptions = {...ALL_FLAGS, providers: 'anthropic', profile: 'none', yes: true}
  const newKey: SetupOptions = {...anthropicOnly, key: undefined, ackKeyReuse: undefined, keyName: 'my-ci'}

  it('TTY with --key: refuses a model missing from the catalog before any write', async () => {
    await expect(run({...anthropicOnly, model: MISSING}, true, realCheck)).rejects.toThrow(
      /Model "claude-not-in-catalog" not found on proxy/,
    )
    expect(world.writes).toEqual([])
    expect(requests).toHaveLength(1)
    expect(requests[0]?.authorization).toBe(`Bearer ${KEY}`)
  })

  it('TTY with a minted key: removes the key and writes nothing', async () => {
    await expect(run({...newKey, model: MISSING}, true, realCheck)).rejects.toThrow(/not found on proxy/)
    expect(world.createdKeys).toHaveLength(1)
    expect(world.deletedKeys).toEqual(world.createdKeys)
    expect(world.writes).toEqual([])
    expect(requests[0]?.authorization).toBe(`Bearer ${world.createdKeys[0]}`)
  })

  it('no TTY: refuses a model missing from the catalog before any write', async () => {
    await expect(run({...anthropicOnly, model: MISSING}, false, noPromptsRealCheck)).rejects.toThrow(
      /not found on proxy/,
    )
    expect(world.writes).toEqual([])
    expect(requests).toHaveLength(1)
  })

  it.each([
    ['TTY with --key', {...anthropicOnly}, true],
    ['TTY with a minted key', {...newKey}, true],
    ['no TTY', {...anthropicOnly}, false],
  ] satisfies [string, SetupOptions, boolean][])(
    '%s: an explicit model that is present proceeds',
    async (_label, options, interactive) => {
      await run(
        {...options, model: 'anthropic/claude-sonnet-4-6'},
        interactive,
        interactive ? realCheck : noPromptsRealCheck,
      )
      expect(requests).toHaveLength(1)
      expect(writtenModel(world)).toBe('FRO_BOT_MODEL=anthropic/claude-sonnet-4-6')
      expect(world.deletedKeys).toEqual([])
    },
  )

  it.each([
    ['TTY with --key', {...anthropicOnly}, true],
    ['TTY with a minted key', {...newKey}, true],
    ['no TTY', {...anthropicOnly}, false],
  ] satisfies [string, SetupOptions, boolean][])(
    '%s: the default with no --model makes no request',
    async (_label, options, interactive) => {
      await run({...options, model: undefined}, interactive, interactive ? realCheck : noPromptsRealCheck)
      expect(requests).toEqual([])
      expect(writtenModel(world)).toBeDefined()
    },
  )
})
