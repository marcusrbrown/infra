/// <reference types="bun" />

import type {SpinnerResult} from '@clack/prompts'

import type {ProfileChoice, ProfilePickerRequest, RunSetupDeps} from './index'
import type {ClackCancel} from './prompts'
import type {SystematicWiringReport} from './workflow-analyzer'

import {join} from 'node:path'

import {log} from '@clack/prompts'
import {afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn} from 'bun:test'

import {SYSTEMATIC_VARIABLE_NAME} from '../plugin/systematic'
import {promptForProfile, runSetupCommand} from './index'

// The `agent setup` Systematic profile offer. Nothing here touches the network, the real `gh`, the
// operator's config or a terminal: every boundary is a seam in `deps`, the user config
// are served by a fake `readText`, and the schema is the vendored copy used by the plugin tests.
const SCHEMA_FILE = join(import.meta.dir, '..', 'plugin', '__fixtures__', 'systematic-config.schema.json')

const MIXED_BODY = {
  categories: {review: {model: 'openai/gpt-test-1', variant: 'high'}},
  agents: {
    'correctness-reviewer': {model: 'openai/gpt-test-1', opencode: {model: 'openai/gpt-test-1'}},
    explorer: {model: 'anthropic/claude-test-1'},
  },
}
const OTHER_BODY = {agents: {fixer: {model: 'anthropic/claude-other-1'}}}
const GO_BODY = {agents: {explorer: {model: 'opencode-go/glm-test-1'}}}

// JSONC on purpose: the operator's file has comments and trailing commas.
const USER_CONFIG_TEXT = `// operator config
${JSON.stringify({disabled_skills: ['ce:plan'], profiles: {mixed: MIXED_BODY, other: OTHER_BODY, gogo: GO_BODY}}, null, 2).replace(/\n\}$/, ',\n}')}
`

function payloadJson(name: string, body: unknown): string {
  return JSON.stringify({profile: name, profiles: {[name]: body}})
}
const MIXED_JSON = payloadJson('mixed', MIXED_BODY)
const OTHER_JSON = payloadJson('other', OTHER_BODY)

const REPO = 'owner/repo'

let schemaText: string

beforeAll(async () => {
  schemaText = await Bun.file(SCHEMA_FILE).text()
  expect(schemaText.length).toBeGreaterThan(1000)
})

// ─── Fakes ────────────────────────────────────────────────────────────────────

interface Write {
  kind: string
  name: string
  value: string
}

interface World {
  /** Every secret and variable write, in order. */
  writes: Write[]
  /** Current value of FRO_BOT_SYSTEMATIC_CONFIG on the repository; absent = not set. */
  variable: string | undefined
  /** Value the readback returns instead of what was written. */
  corruptReadback: string | undefined
  /** Make the profile variable write fail with this reason. */
  failProfileWrite: string | undefined
  /** Make every variable listing fail once the profile write has been attempted. */
  listFailsAfterProfileWrite: boolean
  profileWriteAttempted: boolean
  /** Called after each secret or variable write is recorded. */
  onWrite: ((write: Write) => void) | undefined
  /** User config file text; `undefined` = no file. */
  userConfig: string | undefined
  /** Make the schema fetch fail. */
  schemaFetchFails: boolean
  wiring: SystematicWiringReport
  /** Agent ref → text of `constants.ts` there, for the version check; a missing ref is a 404. */
  agentConstants: Record<string, string>
  /** Systematic version → its config schema text, for the version check; a missing version is a 404. */
  systematicSchemas: Record<string, string>
  /** Run the real `promptForProfile` instead of answering from `picks`. */
  realPicker: boolean
  /** Answers for the profile picker, one per call. */
  picks: ProfileChoice[]
  pickRequests: ProfilePickerRequest[]
  notes: string[]
  warnings: string[]
  /** Answers for `promptValue`, one per call; `true` once exhausted. */
  answers: (string | boolean)[]
  deletedKeys: string[]
  createdKeys: string[]
  ghCalls: string[][]
}

function emptyWiring(repo: string): SystematicWiringReport {
  return {repo, listing: {kind: 'listed'}, workflows: [], repoNotes: []}
}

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

function makeWorld(overrides: Partial<World> = {}): World {
  return {
    writes: [],
    variable: undefined,
    corruptReadback: undefined,
    failProfileWrite: undefined,
    listFailsAfterProfileWrite: false,
    profileWriteAttempted: false,
    onWrite: undefined,
    userConfig: USER_CONFIG_TEXT,
    schemaFetchFails: false,
    wiring: emptyWiring(REPO),
    agentConstants: {},
    systematicSchemas: {},
    realPicker: false,
    picks: [],
    pickRequests: [],
    notes: [],
    warnings: [],
    answers: [],
    deletedKeys: [],
    createdKeys: [],
    ghCalls: [],
    ...overrides,
  }
}

const NOT_FOUND = {stdout: '', stderr: 'gh: Not Found (HTTP 404)', exitCode: 1}

/** The two GitHub reads of the version check: the agent's constants file at a ref, Systematic's schema at a tag. */
function readVersionCheckFile(world: World, args: string[]) {
  const endpoint = args.find(arg => arg.startsWith('/repos/')) ?? ''
  const constants = /^\/repos\/fro-bot\/agent\/contents\/.*\/constants\.ts\?ref=(.+)$/.exec(endpoint)
  if (constants?.[1] !== undefined) {
    const text = world.agentConstants[decodeURIComponent(constants[1])]
    return text === undefined ? NOT_FOUND : {stdout: text, stderr: '', exitCode: 0}
  }
  const schema = /^\/repos\/marcusrbrown\/systematic\/contents\/.*\?ref=v(.+)$/.exec(endpoint)
  if (schema?.[1] !== undefined) {
    const text = world.systematicSchemas[decodeURIComponent(schema[1])]
    return text === undefined ? NOT_FOUND : {stdout: text, stderr: '', exitCode: 0}
  }
  return {stdout: '', stderr: `unexpected gh call ${endpoint}`, exitCode: 1}
}

function makeDeps(
  world: World,
  providers: ('anthropic' | 'openai' | 'opencode-go')[] = ['anthropic', 'openai'],
  overrides: RunSetupDeps = {},
): RunSetupDeps {
  let listCalls = 0
  const names = (kind: string) => world.writes.filter(write => write.kind === kind).map(write => write.name)

  return {
    interactive: true,
    baseUrl: 'https://cliproxy.fro.bot',
    commandLabel: 'agent setup',
    resolveManagementKey: () => 'mgmt-test-key',
    gh: {
      assertGhInstalled: mock(async () => {}),
      assertGhAuthenticated: mock(async () => {}),
      assertRepoAccess: mock(async () => {}),
      listExistingGhNames: mock(async (_repo: string, kind: 'secret' | 'variable') => {
        listCalls += 1
        // The first two calls are the pre-write collision check; later ones are the readback.
        return listCalls <= 2 ? [] : names(kind)
      }),
      createManagementApiKey: mock(async (_baseUrl: string, _mgmtKey: string, keyValue: string) => {
        world.createdKeys.push(keyValue)
      }),
      deleteManagementApiKey: mock(async (_baseUrl: string, _mgmtKey: string, keyValue: string) => {
        world.deletedKeys.push(keyValue)
      }),
      applyGhValue: mock(async (kind: 'secret' | 'variable', name: string, _repo: string, value: string) => {
        if (name === SYSTEMATIC_VARIABLE_NAME) world.profileWriteAttempted = true
        if (name === SYSTEMATIC_VARIABLE_NAME && world.failProfileWrite !== undefined) {
          throw new Error(world.failProfileWrite)
        }
        world.writes.push({kind, name, value})
        if (name === SYSTEMATIC_VARIABLE_NAME) world.variable = world.corruptReadback ?? value
        world.onWrite?.({kind, name, value})
      }),
      withGhRetry: async <T>(_label: string, fn: (spinner: SpinnerResult) => Promise<T>): Promise<T> =>
        fn(makeSpinner()),
    },
    prompts: {
      promptValue: async <T>(_prompt: Promise<T | ClackCancel>): Promise<T> => (world.answers.shift() ?? true) as T,
      confirm: () => Promise.resolve(true) as Promise<boolean | ClackCancel>,
      intro: () => {},
      note: (message?: string) => {
        world.notes.push(message ?? '')
      },
      outro: () => {},
      promptForProviders: async () => providers,
      promptForModel: async () => (providers.length === 1 ? `${providers[0]}/model-test-1` : 'openai/gpt-5.4-mini'),
      promptForProfile: async (request: ProfilePickerRequest): Promise<ProfileChoice> => {
        world.pickRequests.push(request)
        if (world.realPicker) return promptForProfile(request)
        const choice = world.picks.shift()
        if (choice === undefined) throw new Error('the profile picker was called more often than the test expects')
        return choice
      },
    },
    smoke: {runSmokeTest: async () => ({kind: 'pass' as const, message: 'ok', runUrl: 'https://example.com/run/1'})},
    validation: {
      assertProxyReachable: async () => {},
      assertProxyKeyWorks: async () => {},
      verifyModelsAvailable: async () => {},
    },
    workflow: {checkFroBotWorkflow: async () => ({kind: 'analyzed' as const, stepsWithGaps: []})},
    systematic: {
      runGh: mock(async (args: string[]) => {
        world.ghCalls.push(args)
        if (args[0] === 'api') return readVersionCheckFile(world, args)
        if (args[0] !== 'variable' || args[1] !== 'list')
          return {stdout: '', stderr: 'unexpected gh command', exitCode: 1}
        if (world.listFailsAfterProfileWrite && world.profileWriteAttempted) {
          return {stdout: '', stderr: 'HTTP 502: Bad Gateway', exitCode: 1}
        }
        const entries = [{name: 'FRO_BOT_MODEL', value: 'anthropic/claude-test-1'}]
        if (world.variable !== undefined) entries.push({name: SYSTEMATIC_VARIABLE_NAME, value: world.variable})
        return {stdout: JSON.stringify(entries), stderr: '', exitCode: 0}
      }),
      checkWiring: mock(async () => world.wiring),
      fetch: async () => {
        if (world.schemaFetchFails) throw new Error('network unreachable')
        return new Response(schemaText)
      },
      readText: async (path: string) => {
        if (path.endsWith('systematic.jsonc')) return world.userConfig
        return undefined
      },
    },
    ...overrides,
  }
}

const OPTIONS = {key: 'sk-test-key', repo: REPO, harness: 'opencode' as const}

const writtenNames = (world: World) => world.writes.map(write => write.name)
const profileWrites = (world: World) => world.writes.filter(write => write.name === SYSTEMATIC_VARIABLE_NAME)
const summary = (world: World) => world.notes.join('\n')

let warnSpy: ReturnType<typeof spyOn<typeof log, 'warn'>>
let exitSpy: ReturnType<typeof spyOn<typeof process, 'exit'>>

beforeEach(() => {
  warnSpy = spyOn(log, 'warn').mockImplementation(() => {})
  // cancelAndExit calls the global process.exit; make it unwind instead of ending the test run.
  exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code ?? 0})`)
  }) as typeof process.exit)
})

afterEach(() => {
  warnSpy.mockRestore()
  exitSpy.mockRestore()
})

// Pressing Enter accepts the select's `initialValue`. The test stands in for the terminal only:
// `promptForProfile` itself is the real one, so the default under test is the one it configures.
async function pressEnter() {
  const clack = await import('@clack/prompts')
  return spyOn(clack, 'select').mockImplementation(
    (async (options: {initialValue?: unknown}) => options.initialValue) as unknown as typeof clack.select,
  )
}

// ─── The offer ────────────────────────────────────────────────────────────────

describe('agent setup: Systematic profile offer', () => {
  it('writes credentials, FRO_BOT_MODEL, then the chosen profile, in that order', async () => {
    const world = makeWorld({
      picks: [{kind: 'profile', name: 'mixed'}],
      wiring: {
        repo: REPO,
        listing: {kind: 'listed'},
        workflows: [
          {
            kind: 'analyzed',
            path: '.github/workflows/fro-bot.yaml',
            steps: [
              {
                workflow: '.github/workflows/fro-bot.yaml',
                job: 'agent',
                stepOrdinal: 1,
                uses: 'fro-bot/agent@v0.36.0',
                wiring: {state: 'missing'},
                notes: [],
              },
            ],
          },
        ],
        repoNotes: [],
      },
    })

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(writtenNames(world)).toEqual([
      'OPENCODE_AUTH_JSON',
      'OPENCODE_CONFIG',
      'FRO_BOT_MODEL',
      SYSTEMATIC_VARIABLE_NAME,
    ])
    expect(profileWrites(world)[0]).toEqual({kind: 'variable', name: SYSTEMATIC_VARIABLE_NAME, value: MIXED_JSON})
    expect(world.variable).toBe(MIXED_JSON)

    // The picker lists the local profiles and preselects none.
    expect(world.pickRequests).toHaveLength(1)
    expect(world.pickRequests[0]).toMatchObject({repo: REPO, profiles: ['gogo', 'mixed', 'other']})
    expect(world.pickRequests[0]).not.toHaveProperty('preselect')

    // The plan shows the variable diff and the wiring status before anything is confirmed.
    expect(summary(world)).toContain(`- variable ${SYSTEMATIC_VARIABLE_NAME} (profile "mixed" will be created)`)
    expect(summary(world)).toContain('wiring: 1 missing')
  })

  it('publishes a profile the operator picks, with no mapping to compare it against', async () => {
    const world = makeWorld({picks: [{kind: 'profile', name: 'other'}]})

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(profileWrites(world)[0]?.value).toBe(OTHER_JSON)
  })

  it('shows an update when the variable already holds another profile', async () => {
    const world = makeWorld({variable: OTHER_JSON, picks: [{kind: 'profile', name: 'mixed'}]})

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(summary(world)).toContain('(profile "mixed" will be updated)')
    expect(world.variable).toBe(MIXED_JSON)
  })

  it('writes exactly the payload it planned, without reading the user config or the schema again', async () => {
    const world = makeWorld({picks: [{kind: 'profile', name: 'mixed'}]})
    let schemaFetches = 0
    const deps = makeDeps(world)
    deps.systematic = {
      ...deps.systematic,
      fetch: async () => {
        schemaFetches += 1
        return new Response(schemaText)
      },
    }
    // The operator edits the profile after confirming the plan; the credentials are written first.
    world.onWrite = write => {
      if (write.name === 'FRO_BOT_MODEL') {
        world.userConfig = USER_CONFIG_TEXT.replace('anthropic/claude-test-1', 'anthropic/claude-edited-1')
      }
    }

    await runSetupCommand(OPTIONS, deps)

    expect(world.userConfig).toContain('claude-edited-1')
    expect(profileWrites(world)).toEqual([{kind: 'variable', name: SYSTEMATIC_VARIABLE_NAME, value: MIXED_JSON}])
    expect(world.variable).toBe(MIXED_JSON)
    expect(schemaFetches).toBe(1)
  })

  it('leaves a current variable alone', async () => {
    const world = makeWorld({variable: MIXED_JSON, picks: [{kind: 'profile', name: 'mixed'}]})

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(summary(world)).toContain('already current, no write')
    expect(profileWrites(world)).toHaveLength(0)
    expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
  })

  it('skip writes the credentials and leaves an existing variable untouched', async () => {
    const world = makeWorld({variable: OTHER_JSON, picks: [{kind: 'skip'}]})

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
    expect(world.variable).toBe(OTHER_JSON)
    expect(summary(world)).toContain(`${SYSTEMATIC_VARIABLE_NAME}: skipped (left untouched)`)
    // Skipping never reaches the schema, the repository or the workflows.
    expect(world.ghCalls).toEqual([])
  })

  describe('the real profile picker', () => {
    it('lists the profiles and defaults to Skip, so Enter selects Skip', async () => {
      const selectSpy = await pressEnter()
      try {
        const choice = await promptForProfile({repo: REPO, profiles: ['gogo', 'mixed', 'other']})

        expect(choice).toEqual({kind: 'skip'})
        const options = selectSpy.mock.calls[0]?.[0]
        expect(options?.initialValue).toBe('skip')
        expect(options?.options.map(option => option.label)).toEqual(['gogo', 'mixed', 'other', 'Skip', 'Cancel'])
      } finally {
        selectSpy.mockRestore()
      }
    })

    it('publishes nothing when Enter is pressed with profiles available', async () => {
      const selectSpy = await pressEnter()
      try {
        // The real picker, not the fake that answers from `world.picks`.
        const world = makeWorld({realPicker: true})

        await runSetupCommand(OPTIONS, makeDeps(world))

        expect(selectSpy).toHaveBeenCalledTimes(1)
        expect(profileWrites(world)).toHaveLength(0)
        expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
        expect(world.variable).toBeUndefined()
        expect(summary(world)).toContain(`${SYSTEMATIC_VARIABLE_NAME}: skipped (left untouched)`)
        // Skipping never reaches the schema, the repository or the workflows.
        expect(world.ghCalls).toEqual([])
      } finally {
        selectSpy.mockRestore()
      }
    })
  })

  describe('a profile the pinned fro-bot/agent cannot load', () => {
    // An older Systematic whose strict profile schema knows one agent and no categories, so the
    // `mixed` profile (categories, explorer) is rejected. Fetched schemas are the real ones elsewhere.
    const OLD_SYSTEMATIC_SCHEMA = JSON.stringify({
      type: 'object',
      properties: {
        profile: {type: 'string'},
        profiles: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              agents: {type: 'object', properties: {'correctness-reviewer': {}}, additionalProperties: false},
            },
            additionalProperties: false,
          },
        },
      },
    })
    const AGENT_SHA = '1111111111111111111111111111111111111111'
    const constantsAt = (version: string) => `export const DEFAULT_SYSTEMATIC_VERSION = '${version}'\n`
    const pinnedWiring = (): SystematicWiringReport => ({
      repo: REPO,
      listing: {kind: 'listed'},
      workflows: [
        {
          kind: 'analyzed',
          path: '.github/workflows/fro-bot.yaml',
          steps: [
            {
              workflow: '.github/workflows/fro-bot.yaml',
              job: 'agent',
              stepOrdinal: 1,
              uses: `fro-bot/agent@${AGENT_SHA}`,
              wiring: {state: 'missing'},
              notes: [],
              agentRef: {pin: AGENT_SHA, version: 'v0.158.1'},
            },
          ],
        },
      ],
      repoNotes: [],
    })
    const oldAgentWorld = (overrides: Partial<World> = {}) =>
      makeWorld({
        wiring: pinnedWiring(),
        agentConstants: {[AGENT_SHA]: constantsAt('3.39.0')},
        systematicSchemas: {'3.39.0': OLD_SYSTEMATIC_SCHEMA, '3.40.2': schemaText},
        ...overrides,
      })

    it('shows the rejection and falls back to skip, writing no profile and keeping the credentials', async () => {
      const world = oldAgentWorld({picks: [{kind: 'profile', name: 'mixed'}, {kind: 'skip'}]})

      await runSetupCommand(OPTIONS, makeDeps(world))

      // The picker is asked twice: the choice, then skip or cancel only, with the rejection as its notice.
      expect(world.pickRequests).toHaveLength(2)
      expect(world.pickRequests[1]).toMatchObject({repo: REPO, profiles: []})
      const notice = world.pickRequests[1]?.notice ?? ''
      expect(notice).toContain('cannot be published')
      expect(notice).toContain(
        'fro-bot/agent v0.158.1 (1111111) loads Systematic 3.39.0, which cannot parse this profile',
      )
      expect(notice).toContain('.github/workflows/fro-bot.yaml job agent step 1')
      expect(profileWrites(world)).toHaveLength(0)
      expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
      expect(world.variable).toBeUndefined()
      expect(summary(world)).toContain(`${SYSTEMATIC_VARIABLE_NAME}: skipped (left untouched)`)
    })

    it('cancel after the rejection exits before any write', async () => {
      const world = oldAgentWorld({picks: [{kind: 'profile', name: 'mixed'}, {kind: 'cancel'}]})
      const deps = makeDeps(world)

      await expect(runSetupCommand(OPTIONS, deps)).rejects.toThrow('process.exit(0)')

      expect(world.writes).toEqual([])
      expect(world.createdKeys).toEqual([])
    })

    it('offers a profile the pinned agent can load as usual', async () => {
      const world = oldAgentWorld({
        picks: [{kind: 'profile', name: 'mixed'}],
        agentConstants: {[AGENT_SHA]: constantsAt('3.40.2')},
      })

      await runSetupCommand(OPTIONS, makeDeps(world))

      expect(world.pickRequests).toHaveLength(1)
      expect(profileWrites(world)).toHaveLength(1)
    })

    it('checks again when it writes, so a rejection after the plan still stops the profile write', async () => {
      // The plan sees a compatible agent; by the time the profile is written the pin reads as an old one.
      const world = oldAgentWorld({
        picks: [{kind: 'profile', name: 'mixed'}],
        agentConstants: {[AGENT_SHA]: constantsAt('3.40.2')},
        onWrite: write => {
          if (write.name === 'FRO_BOT_MODEL') world.agentConstants[AGENT_SHA] = constantsAt('3.39.0')
        },
      })

      const error = await runSetupCommand(OPTIONS, makeDeps(world)).then(
        () => undefined,
        (error_: unknown) => error_,
      )

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('Setup partially succeeded')
      expect((error as Error).message).toContain('which cannot parse this profile')
      expect(profileWrites(world)).toHaveLength(0)
      expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
    })
  })

  it('cancel exits before any write', async () => {
    const world = makeWorld({picks: [{kind: 'cancel'}]})
    const deps = makeDeps(world)

    await expect(runSetupCommand(OPTIONS, deps)).rejects.toThrow('process.exit(0)')

    expect(world.writes).toEqual([])
    expect(deps.gh?.listExistingGhNames).not.toHaveBeenCalled()
    expect(world.createdKeys).toEqual([])
    expect(world.notes).toEqual([])
  })
})

// ─── Validation against the providers setup installs ──────────────────────────

describe('agent setup: profile validation', () => {
  it('stops before any write when the profile needs a provider setup is not installing', async () => {
    const world = makeWorld({picks: [{kind: 'profile', name: 'mixed'}]})
    const deps = makeDeps(world, ['anthropic'])

    const error = await runSetupCommand(OPTIONS, deps).then(
      () => undefined,
      (error_: unknown) => error_,
    )

    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    // The offending agents and fields are named, and so is the provider.
    expect(message).toContain('categories.review.model')
    expect(message).toContain('agents.correctness-reviewer.model')
    expect(message).toContain('agents.correctness-reviewer.opencode.model')
    expect(message).toContain('provider "openai"')
    expect(message).toContain('Setup is installing: anthropic')
    expect(message).not.toContain('agents.explorer')
    expect(world.writes).toEqual([])
    expect(deps.gh?.listExistingGhNames).not.toHaveBeenCalled()
    // No confirmation was offered for a plan that cannot be carried out.
    expect(world.notes).toEqual([])
  })

  it('accepts an anthropic-only profile for an anthropic-only setup', async () => {
    const world = makeWorld({picks: [{kind: 'profile', name: 'other'}]})

    await runSetupCommand(OPTIONS, makeDeps(world, ['anthropic']))

    expect(profileWrites(world)[0]?.value).toBe(OTHER_JSON)
  })

  it('validates against the installed providers, so opencode-go is accepted only when installed', async () => {
    const accepted = makeWorld({picks: [{kind: 'profile', name: 'gogo'}]})
    await runSetupCommand(OPTIONS, makeDeps(accepted, ['anthropic', 'opencode-go']))
    expect(profileWrites(accepted)).toHaveLength(1)

    const rejected = makeWorld({picks: [{kind: 'profile', name: 'gogo'}]})
    await expect(runSetupCommand(OPTIONS, makeDeps(rejected, ['anthropic', 'openai']))).rejects.toThrow(
      'agents.explorer.model',
    )
    expect(rejected.writes).toEqual([])
  })
})

// ─── Providers the current profile uses and setup removes ─────────────────────

describe('agent setup: provider window', () => {
  const warningText = (world: World) => summary(world)

  it('warns in the plan when the published profile routes to a provider setup drops, before the confirmation', async () => {
    // MIXED routes categories.review and agents.correctness-reviewer to openai; setup keeps only anthropic.
    const world = makeWorld({variable: MIXED_JSON, picks: [{kind: 'profile', name: 'other'}]})

    await runSetupCommand(OPTIONS, makeDeps(world, ['anthropic']))

    const plan = warningText(world)
    expect(plan).toContain('WARNING')
    expect(plan).toContain('"mixed"')
    expect(plan).toContain('openai')
    expect(plan).toContain('categories.review')
    expect(plan).toContain('agents.correctness-reviewer')
    expect(plan).not.toContain('agents.explorer')
    expect(plan).toContain('between the credential write and the profile write')
    expect(plan).toContain('fail')
    // Setup still goes ahead on the existing confirmation: nothing extra was asked.
    expect(profileWrites(world)[0]?.value).toBe(OTHER_JSON)
  })

  it('stays out of GitHub when the profile is skipped', async () => {
    const world = makeWorld({variable: MIXED_JSON, picks: [{kind: 'skip'}]})

    await runSetupCommand(OPTIONS, makeDeps(world, ['anthropic']))

    expect(warningText(world)).not.toContain('WARNING')
    expect(world.ghCalls).toEqual([])
  })

  it('adds no warning when setup keeps every provider the published profile uses', async () => {
    const world = makeWorld({variable: MIXED_JSON, picks: [{kind: 'profile', name: 'other'}]})

    await runSetupCommand(OPTIONS, makeDeps(world, ['anthropic', 'openai']))

    expect(warningText(world)).not.toContain('WARNING')
  })

  it('adds no warning when the published profile only uses providers setup keeps', async () => {
    const world = makeWorld({variable: OTHER_JSON, picks: [{kind: 'profile', name: 'other'}]})

    await runSetupCommand(OPTIONS, makeDeps(world, ['anthropic']))

    expect(warningText(world)).not.toContain('WARNING')
  })

  it('adds no warning when nothing is published yet, or the value is not a profile', async () => {
    const none = makeWorld({picks: [{kind: 'profile', name: 'other'}]})
    await runSetupCommand(OPTIONS, makeDeps(none, ['anthropic']))
    expect(warningText(none)).not.toContain('WARNING')

    const junk = makeWorld({variable: 'not json', picks: [{kind: 'profile', name: 'other'}]})
    await runSetupCommand(OPTIONS, makeDeps(junk, ['anthropic']))
    expect(warningText(junk)).not.toContain('WARNING')
  })

  it('says so, instead of staying silent, when the published value cannot be read for the check', async () => {
    const world = makeWorld({picks: [{kind: 'profile', name: 'other'}]})
    const deps = makeDeps(world, ['anthropic'])
    const inner = deps.systematic?.runGh
    let listCalls = 0
    // The plan's own read succeeds; the check's read, made right after it, fails.
    const runGh = async (args: string[]) => {
      listCalls += 1
      return listCalls === 2 && args[1] === 'list'
        ? {stdout: '', stderr: 'HTTP 502: Bad Gateway', exitCode: 1}
        : (inner?.(args) ?? {stdout: '[]', stderr: '', exitCode: 0})
    }

    await runSetupCommand(OPTIONS, {...deps, systematic: {...deps.systematic, runGh}})

    expect(warningText(world)).toContain('could not be read')
    expect(warningText(world)).toContain('HTTP 502')
  })

  it('does not look at the published value when no profile is offered', async () => {
    const world = makeWorld({variable: MIXED_JSON})
    const deps = makeDeps(world, ['anthropic'])

    await runSetupCommand(OPTIONS, {...deps, interactive: false})

    expect(world.ghCalls).toEqual([])
  })
})

// ─── Failure after the credentials ────────────────────────────────────────────

describe('agent setup: profile write failure', () => {
  it('reports partial success with a recovery command, keeps the credentials and rolls no key back', async () => {
    const world = makeWorld({
      picks: [{kind: 'profile', name: 'mixed'}],
      failProfileWrite: 'gh variable set failed: HTTP 502',
    })
    const deps = makeDeps(world)

    const error = await runSetupCommand(OPTIONS, deps).then(
      () => undefined,
      (error_: unknown) => error_,
    )

    // Nonzero exit: the failure is thrown, and the CLI's top-level handler exits 1 on a throw.
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('Setup partially succeeded for owner/repo')
    expect(message).toContain('credentials and FRO_BOT_MODEL were written and kept (no key rollback)')
    expect(message).toContain('HTTP 502')
    expect(message).toContain('infra agent plugin systematic --repo owner/repo --profile mixed')
    expect(message).not.toContain('--providers')
    expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
    expect(world.deletedKeys).toEqual([])
  })

  it('names the installed providers in the recovery command when the default allowlist would reject the profile', async () => {
    const world = makeWorld({
      picks: [{kind: 'profile', name: 'gogo'}],
      failProfileWrite: 'boom',
    })

    await expect(runSetupCommand(OPTIONS, makeDeps(world, ['anthropic', 'opencode-go']))).rejects.toThrow(
      'infra agent plugin systematic --repo owner/repo --profile gogo --providers anthropic,opencode-go',
    )
  })

  it('does not claim the variable was not published when the write outcome is unknown', async () => {
    const world = makeWorld({
      picks: [{kind: 'profile', name: 'mixed'}],
      failProfileWrite: 'gh variable set timed out',
      listFailsAfterProfileWrite: true,
    })

    const error = await runSetupCommand(OPTIONS, makeDeps(world)).then(
      () => undefined,
      (error_: unknown) => error_,
    )

    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('Setup partially succeeded for owner/repo')
    expect(message).toContain('write outcome unknown')
    expect(message).toContain(`whether ${SYSTEMATIC_VARIABLE_NAME} was published is unknown`)
    expect(message).not.toContain('was not published')
    expect(message).toContain('infra agent plugin systematic --repo owner/repo --profile mixed')
  })

  it('treats a readback that differs from the written value as a failed profile write', async () => {
    const world = makeWorld({picks: [{kind: 'profile', name: 'mixed'}], corruptReadback: '{"profile":"tampered"}'})

    await expect(runSetupCommand(OPTIONS, makeDeps(world))).rejects.toThrow('readback differs from the value written')
    expect(writtenNames(world)).toContain('FRO_BOT_MODEL')
    expect(world.deletedKeys).toEqual([])
  })

  it('does not delete a key this run created when only the profile write fails', async () => {
    // No --key: setup mints a key (the key-name prompt answer is the first promptValue call).
    const world = makeWorld({
      picks: [{kind: 'profile', name: 'mixed'}],
      failProfileWrite: 'boom',
      answers: ['ci-key'],
    })

    await expect(runSetupCommand({repo: REPO, harness: 'opencode'}, makeDeps(world))).rejects.toThrow(
      'Setup partially succeeded',
    )

    expect(world.createdKeys).toHaveLength(1)
    expect(world.deletedKeys).toEqual([])
    expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
  })
})

// ─── Unavailable: fail closed ─────────────────────────────────────────────────

describe('agent setup: profile offer unavailable', () => {
  it('explains a missing user config and offers credential-only setup', async () => {
    const world = makeWorld({userConfig: undefined, picks: [{kind: 'skip'}]})

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(world.pickRequests).toHaveLength(1)
    expect(world.pickRequests[0]?.profiles).toEqual([])
    expect(world.pickRequests[0]?.notice).toContain('No Systematic user config found')
    expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
  })

  it('explains an unreadable user config and offers credential-only setup', async () => {
    const world = makeWorld({userConfig: '{ not json', picks: [{kind: 'skip'}]})

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(world.pickRequests[0]?.profiles).toEqual([])
    expect(world.pickRequests[0]?.notice).toContain('is invalid')
    expect(profileWrites(world)).toHaveLength(0)
    expect(writtenNames(world)).toContain('FRO_BOT_MODEL')
  })

  it('cancel on the credential-only offer exits before any write', async () => {
    const world = makeWorld({userConfig: undefined, picks: [{kind: 'cancel'}]})

    await expect(runSetupCommand(OPTIONS, makeDeps(world))).rejects.toThrow('process.exit(0)')
    expect(world.writes).toEqual([])
  })

  it('says so when the schema cannot be fetched and offers only skip or cancel', async () => {
    const world = makeWorld({schemaFetchFails: true, picks: [{kind: 'profile', name: 'mixed'}, {kind: 'skip'}]})

    await runSetupCommand(OPTIONS, makeDeps(world))

    expect(world.pickRequests).toHaveLength(2)
    // First the normal offer, then skip/cancel only.
    expect(world.pickRequests[0]?.profiles).toEqual(['gogo', 'mixed', 'other'])
    expect(world.pickRequests[1]?.profiles).toEqual([])
    expect(world.pickRequests[1]?.notice).toContain('Unable to load the Systematic config schema')
    expect(world.pickRequests[1]?.notice).toContain('never published unvalidated')
    expect(profileWrites(world)).toHaveLength(0)
    expect(writtenNames(world)).toContain('FRO_BOT_MODEL')
  })

  it('cancel after a schema failure exits before any write', async () => {
    const world = makeWorld({schemaFetchFails: true, picks: [{kind: 'profile', name: 'mixed'}, {kind: 'cancel'}]})

    await expect(runSetupCommand(OPTIONS, makeDeps(world))).rejects.toThrow('process.exit(0)')
    expect(world.writes).toEqual([])
  })

  it('offers skip or cancel when the current variable cannot be read', async () => {
    const world = makeWorld({picks: [{kind: 'profile', name: 'mixed'}, {kind: 'skip'}]})
    const deps = makeDeps(world)
    deps.systematic = {
      ...deps.systematic,
      runGh: async () => ({stdout: '', stderr: 'HTTP 502: Bad Gateway', exitCode: 1}),
    }

    await runSetupCommand(OPTIONS, deps)

    expect(world.pickRequests[1]?.notice).toContain(`Cannot check ${SYSTEMATIC_VARIABLE_NAME}`)
    expect(world.pickRequests[1]?.notice).toContain('HTTP 502')
    expect(profileWrites(world)).toHaveLength(0)
  })
})

// ─── Not offered ──────────────────────────────────────────────────────────────

describe('agent setup: the offer is interactive agent setup with OpenCode only', () => {
  it('does not offer a profile in non-interactive setup', async () => {
    const world = makeWorld()

    await runSetupCommand({...OPTIONS, force: true}, makeDeps(world, ['anthropic'], {interactive: false}))

    expect(world.pickRequests).toEqual([])
    expect(world.ghCalls).toEqual([])
    expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
  })

  it('does not offer a profile from cliproxy setup, even when interactive', async () => {
    const world = makeWorld()

    await runSetupCommand(OPTIONS, makeDeps(world, ['anthropic', 'openai'], {commandLabel: 'cliproxy setup'}))

    expect(world.pickRequests).toEqual([])
    expect(world.ghCalls).toEqual([])
    expect(writtenNames(world)).toEqual(['OPENCODE_AUTH_JSON', 'OPENCODE_CONFIG', 'FRO_BOT_MODEL'])
  })

  it('does not offer a profile when no commandLabel is given (the cliproxy default)', async () => {
    const world = makeWorld()
    const {commandLabel: _label, ...deps} = makeDeps(world)

    await runSetupCommand(OPTIONS, deps)

    expect(world.pickRequests).toEqual([])
  })

  it('does not offer a profile for other harnesses', async () => {
    const world = makeWorld()

    await runSetupCommand({...OPTIONS, harness: 'claude-code'}, makeDeps(world))

    expect(world.pickRequests).toEqual([])
    expect(profileWrites(world)).toHaveLength(0)
  })

  it('does not offer a profile when the prompts supply no picker', async () => {
    const world = makeWorld()
    const deps = makeDeps(world)
    if (deps.prompts === undefined) throw new Error('expected prompts')
    const {promptForProfile: _picker, ...prompts} = deps.prompts

    await runSetupCommand(OPTIONS, {...deps, prompts})

    expect(world.pickRequests).toEqual([])
    expect(world.ghCalls).toEqual([])
  })

  it('--dry-run stays offline and prompt-free', async () => {
    const world = makeWorld()
    const deps = makeDeps(world)
    const logs: unknown[][] = []

    await runSetupCommand(
      {dryRun: true},
      {
        ...deps,
        ctx: {
          console: {log: (...args: unknown[]) => logs.push(args), error: () => {}},
          process: {stdout: {write: () => {}}, stderr: {write: () => {}}, exit: () => undefined as never},
        },
      },
    )

    expect(world.pickRequests).toEqual([])
    expect(world.ghCalls).toEqual([])
    expect(world.writes).toEqual([])
    expect(deps.gh?.assertGhInstalled).not.toHaveBeenCalled()
    expect(String(logs[0]?.[0])).toContain('Dry run: agent setup')
  })
})
