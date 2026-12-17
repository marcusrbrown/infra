/// <reference types="bun" />

import type {SpinnerResult} from '@clack/prompts'

import type {ProfileChoice, RunSetupDeps, SetupOptions} from './index'
import type {ClackCancel} from './prompts'

import * as clack from '@clack/prompts'
import {afterEach, beforeEach, describe, expect, it, mock, spyOn} from 'bun:test'

import {runSetupCommand} from './index'

// `agent setup` flag handling. Every boundary is injected: `gh`, the proxy, the management key store, the
// prompts and the TTY check. Nothing here reaches GitHub, the proxy or a terminal. The fake records the label of
// every prompt that would have appeared, so each case asserts exactly which prompts fire.

const REPO = 'owner/repo'
const KEY = 'sk-existing-key-0123456789'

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
  ghCalls: number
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
      note: () => {},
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
      assertProxyReachable: async () => {},
      assertProxyKeyWorks: async () => {},
      verifyModelsAvailable: async (_baseUrl: string, _key: string, _providers: string[], model: string) => {
        world.verifiedModels.push(model)
      },
    },
    workflow: {checkFroBotWorkflow: async () => ({kind: 'analyzed' as const, stepsWithGaps: []})},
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
    expect(world.verifiedModels).toEqual([])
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

describe('agent setup flags: non-interactive (no TTY)', () => {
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
