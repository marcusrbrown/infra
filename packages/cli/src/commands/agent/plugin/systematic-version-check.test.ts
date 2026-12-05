/// <reference types="bun" />

import type {CommandResult} from '../setup-core/gh'
import type {SystematicAgentRef, SystematicStepReport, SystematicWiringReport} from '../setup-core/workflow-analyzer'
import type {SystematicSyncDeps, SystematicSyncOptions} from './systematic'
import type {ProfileBody, ProfilePayload} from './systematic-profile'

import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterAll, beforeAll, describe, expect, it, mock} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../../lib/mcp-ctx-fixture'
import {agentPluginSystematicAction, runSystematicSync, SYSTEMATIC_VARIABLE_NAME} from './systematic'
import {compileSchema} from './systematic-profile'
import {createVersionChecker} from './systematic-version-check'

// No network: `gh` is a fake that serves the two GitHub reads the check makes (the agent's constants file
// at a ref, and Systematic's schema at a tag). Schemas come from the vendored copy.
const SCHEMA_FILE = join(import.meta.dir, '__fixtures__', 'systematic-config.schema.json')

/** Agent names Systematic added in 3.40.0; the 3.39.0 schema is strict and does not know them. */
const AGENTS_ADDED_IN_3_40 = ['orchestrator', 'oracle', 'councillor', 'explorer', 'designer', 'fixer']

function stripNewAgents(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripNewAgents)
  if (typeof node !== 'object' || node === null) return node
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !AGENTS_ADDED_IN_3_40.includes(key))
      .map(([key, value]) => [key, stripNewAgents(value)]),
  )
}

const PROFILE_WITH_NEW_AGENT: ProfileBody = {
  agents: {
    'correctness-reviewer': {model: 'openai/gpt-test-1'},
    orchestrator: {model: 'anthropic/claude-secret-value-1'},
  },
}
const PROFILE_WITH_OLD_AGENT: ProfileBody = {agents: {'correctness-reviewer': {model: 'openai/gpt-test-1'}}}

const SHA_158 = '1111111111111111111111111111111111111111'
const SHA_161 = '2222222222222222222222222222222222222222'
const WORKFLOW = '.github/workflows/fro-bot.yaml'

let dir: string
let userConfigPath: string
let currentSchemaText: string
let oldSchemaText: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'systematic-version-check-'))
  userConfigPath = join(dir, 'systematic.jsonc')
  await writeFile(
    userConfigPath,
    JSON.stringify({profiles: {mixed: PROFILE_WITH_NEW_AGENT, plain: PROFILE_WITH_OLD_AGENT}}),
  )
  currentSchemaText = await readFile(SCHEMA_FILE, 'utf8')
  oldSchemaText = JSON.stringify(stripNewAgents(JSON.parse(currentSchemaText)))
})

afterAll(async () => {
  await rm(dir, {recursive: true, force: true})
})

// ─── A fake GitHub ────────────────────────────────────────────────────────────

const NOT_FOUND: CommandResult = {stdout: '', stderr: 'gh: Not Found (HTTP 404)', exitCode: 1}
const ok = (stdout: string): CommandResult => ({stdout, stderr: '', exitCode: 0})

interface FakeGh {
  /** Exact agent ref (a SHA, a tag or a branch) → text of its `constants.ts`; a missing ref is a 404. */
  constants: Record<string, string>
  /** Systematic version → schema text; a missing version is a 404. */
  schemas: Record<string, string>
  calls: string[]
}

function constantsText(version: string): string {
  return `export const DEFAULT_SYSTEMATIC_VERSION = '${version}'\n`
}

function createFakeGh(): FakeGh {
  return {
    constants: {
      [SHA_158]: constantsText('3.39.0'),
      [SHA_161]: constantsText('3.40.2'),
      'v0.158.1': constantsText('3.39.0'),
      'v0.161.1': constantsText('3.40.2'),
    },
    schemas: {'3.39.0': oldSchemaText, '3.40.2': currentSchemaText},
    calls: [],
  }
}

function ghFor(fake: FakeGh): (args: string[]) => Promise<CommandResult> {
  return async args => {
    const endpoint = args.find(arg => arg.startsWith('/repos/')) ?? ''
    fake.calls.push(endpoint)
    const constants =
      /^\/repos\/fro-bot\/agent\/contents\/packages\/runtime\/src\/shared\/constants\.ts\?ref=(.+)$/.exec(endpoint)
    if (constants?.[1] !== undefined) {
      const text = fake.constants[decodeURIComponent(constants[1])]
      return text === undefined ? NOT_FOUND : ok(text)
    }
    const schema =
      /^\/repos\/marcusrbrown\/systematic\/contents\/docs\/public\/schemas\/v3\/systematic-config\.schema\.json\?ref=v(.+)$/.exec(
        endpoint,
      )
    if (schema?.[1] !== undefined) {
      const text = fake.schemas[decodeURIComponent(schema[1])]
      return text === undefined ? NOT_FOUND : ok(text)
    }
    return {stdout: '', stderr: `unexpected gh call ${endpoint}`, exitCode: 1}
  }
}

function step(
  agentRef: SystematicAgentRef | undefined,
  extra: Partial<SystematicStepReport> = {},
): SystematicStepReport {
  return {
    workflow: WORKFLOW,
    job: 'fro-bot',
    stepOrdinal: 1,
    uses: `fro-bot/agent@${agentRef?.pin ?? 'abc'}`,
    wiring: {state: 'wired'},
    notes: [],
    ...(agentRef === undefined ? {} : {agentRef}),
    ...extra,
  }
}

function wiringWith(repo: string, ...steps: SystematicStepReport[]): SystematicWiringReport {
  return {repo, listing: {kind: 'listed'}, workflows: [{kind: 'analyzed', path: WORKFLOW, steps}], repoNotes: []}
}

function payloadOf(profile: string, body: ProfileBody): ProfilePayload {
  return {profile, profiles: {[profile]: body}}
}

// ─── The checker ──────────────────────────────────────────────────────────────

describe('createVersionChecker', () => {
  it('rejects a profile naming an agent the pinned release does not know, naming paths and codes but no values', async () => {
    const gh = createFakeGh()
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/old', step({pin: SHA_158, version: 'v0.158.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({
      agentRef: SHA_158,
      agentVersion: 'v0.158.1',
      systematicVersion: '3.39.0',
      verdict: {kind: 'rejected'},
    })
    const verdict = check?.verdict
    if (verdict?.kind !== 'rejected') throw new Error('expected a rejection')
    expect(verdict.issues).toEqual([{path: 'profiles.mixed.agents', code: 'unrecognized_keys', keys: ['orchestrator']}])
    expect(JSON.stringify(check)).not.toContain('claude-secret-value-1')
  })

  it('passes the same profile when the pinned release loads a Systematic that knows the agent', async () => {
    const checker = createVersionChecker(ghFor(createFakeGh()))

    const [check] = await checker.checkSteps(
      wiringWith('acme/new', step({pin: SHA_161, version: 'v0.161.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({
      agentRef: SHA_161,
      agentVersion: 'v0.161.1',
      systematicVersion: '3.40.2',
      verdict: {kind: 'parses'},
    })
  })

  it('passes a profile that only uses agents the old release knows', async () => {
    const checker = createVersionChecker(ghFor(createFakeGh()))

    const [check] = await checker.checkSteps(
      wiringWith('acme/old', step({pin: SHA_158, version: 'v0.158.1'})),
      payloadOf('plain', PROFILE_WITH_OLD_AGENT),
    )

    expect(check?.verdict.kind).toBe('parses')
  })

  it('reads the constants at the exact SHA, so a stale newer comment cannot hide an old commit', async () => {
    const gh = createFakeGh()
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/stale', step({pin: SHA_158, version: 'v0.161.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({
      agentRef: SHA_158,
      agentVersion: 'v0.161.1',
      systematicVersion: '3.39.0',
      verdict: {kind: 'rejected'},
    })
    expect(gh.calls).toContain(`/repos/fro-bot/agent/contents/packages/runtime/src/shared/constants.ts?ref=${SHA_158}`)
    expect(gh.calls.join('\n')).not.toContain('ref=v0.161.1')
  })

  it('does not need a comment on a SHA pin, and asks for no tag listing', async () => {
    const gh = createFakeGh()
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/sha', step({pin: SHA_161})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({agentRef: SHA_161, systematicVersion: '3.40.2', verdict: {kind: 'parses'}})
    expect(check?.agentVersion).toBeUndefined()
    expect(gh.calls.join('\n')).not.toContain('matching-refs')
  })

  it('treats an abbreviated SHA as unknown without asking GitHub, since Actions needs the full SHA', async () => {
    const gh = createFakeGh()
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/short', step({pin: SHA_161.slice(0, 7), version: 'v0.161.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({agentRef: SHA_161.slice(0, 7), verdict: {kind: 'unknown'}})
    expect(check?.verdict.kind === 'unknown' && check.verdict.reason).toContain('abbreviated SHA')
    expect(gh.calls).toEqual([])
  })

  it('treats a SHA the repository does not have as unknown, never as a failure', async () => {
    const checker = createVersionChecker(ghFor(createFakeGh()))

    const [check] = await checker.checkSteps(
      wiringWith('acme/odd', step({pin: '3333333333333333333333333333333333333333'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check?.verdict).toMatchObject({kind: 'unknown'})
  })

  it('reads a prerelease tag at that exact tag, not at the release it resembles', async () => {
    const gh = createFakeGh()
    gh.constants['v0.161.1-rc.1'] = constantsText('3.39.0')
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/rc', step({pin: 'v0.161.1-rc.1', version: 'v0.161.1-rc.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({agentRef: 'v0.161.1-rc.1', systematicVersion: '3.39.0', verdict: {kind: 'rejected'}})
    expect(gh.calls[0]).toContain('constants.ts?ref=v0.161.1-rc.1')
  })

  it('reads a version-like branch at that exact branch, encoded as one ref', async () => {
    const gh = createFakeGh()
    gh.constants['release/v0.161.1'] = constantsText('3.39.0')
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/branch', step({pin: 'release/v0.161.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({
      agentRef: 'release/v0.161.1',
      systematicVersion: '3.39.0',
      verdict: {kind: 'rejected'},
    })
    expect(check?.agentVersion).toBeUndefined()
    expect(gh.calls[0]).toContain('constants.ts?ref=release%2Fv0.161.1')
  })

  it('reads a floating pin such as main at that ref', async () => {
    const gh = createFakeGh()
    gh.constants.main = constantsText('3.40.2')
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/float', step({pin: 'main'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({agentRef: 'main', systematicVersion: '3.40.2', verdict: {kind: 'parses'}})
  })

  it('treats a floating pin whose constants cannot be read as unknown', async () => {
    const checker = createVersionChecker(ghFor(createFakeGh()))

    const [check] = await checker.checkSteps(
      wiringWith('acme/float', step({pin: 'v0'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check?.verdict).toMatchObject({kind: 'unknown'})
  })

  it('treats a release whose constants file is missing as unknown', async () => {
    const checker = createVersionChecker(ghFor(createFakeGh()))

    const [check] = await checker.checkSteps(
      wiringWith('acme/ancient', step({pin: 'v0.36.0', version: 'v0.36.0'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({agentRef: 'v0.36.0', agentVersion: 'v0.36.0', verdict: {kind: 'unknown'}})
    expect(check?.systematicVersion).toBeUndefined()
  })

  it('treats a constants file without the version as unknown', async () => {
    const gh = createFakeGh()
    gh.constants[SHA_158] = 'export const SOMETHING_ELSE = 1\n'
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/old', step({pin: SHA_158, version: 'v0.158.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check?.verdict).toMatchObject({kind: 'unknown'})
  })

  it('treats a Systematic tag without the schema file as unknown', async () => {
    const gh = createFakeGh()
    delete gh.schemas['3.39.0']
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/old', step({pin: SHA_158, version: 'v0.158.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check).toMatchObject({systematicVersion: '3.39.0', verdict: {kind: 'unknown'}})
  })

  it('treats a schema that is not a Systematic config schema as unknown', async () => {
    const gh = createFakeGh()
    gh.schemas['3.39.0'] = '{"type":"object"}'
    const checker = createVersionChecker(ghFor(gh))

    const [check] = await checker.checkSteps(
      wiringWith('acme/old', step({pin: SHA_158, version: 'v0.158.1'})),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check?.verdict).toMatchObject({kind: 'unknown'})
  })

  it('checks only steps that would receive the profile', async () => {
    const checker = createVersionChecker(ghFor(createFakeGh()))

    const checks = await checker.checkSteps(
      wiringWith(
        'acme/mixed',
        step({pin: SHA_158, version: 'v0.158.1'}, {wiring: {state: 'missing'}}),
        step({pin: SHA_158, version: 'v0.158.1'}, {stepOrdinal: 2, wiring: {state: 'other-value', value: 'x'}}),
        step(
          {pin: SHA_158, version: 'v0.158.1'},
          {stepOrdinal: 3, wiring: {state: 'intentionally-separate', evidence: 'step 1'}},
        ),
        step({pin: SHA_158, version: 'v0.158.1'}, {stepOrdinal: 4, wiring: {state: 'unknown', reason: 'x'}}),
      ),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(checks.map(check => check.label)).toEqual([`${WORKFLOW} job fro-bot step 1`])
  })

  it("reports a step that runs the repository's own action as unknown, without asking GitHub", async () => {
    const gh = createFakeGh()
    const checker = createVersionChecker(ghFor(gh))

    const checks = await checker.checkSteps(
      wiringWith(
        'fro-bot/agent',
        step(undefined, {uses: './', stepName: 'Run Fro Bot', wiring: {state: 'wired'}}),
        step(undefined, {stepOrdinal: 2, uses: './', wiring: {state: 'missing'}, notes: [{kind: 'local-action'}]}),
      ),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(checks).toEqual([
      {
        label: `${WORKFLOW} job fro-bot step 1 "Run Fro Bot"`,
        verdict: {kind: 'unknown', reason: expect.stringContaining("the step runs the repository's own action")},
      },
      {
        label: `${WORKFLOW} job fro-bot step 2`,
        verdict: {kind: 'unknown', reason: expect.stringContaining("the step runs the repository's own action")},
      },
    ])
    expect(gh.calls).toEqual([])
  })

  it('names the composite file and step when the agent is reached through one', async () => {
    const checker = createVersionChecker(ghFor(createFakeGh()))

    const [check] = await checker.checkSteps(
      wiringWith(
        'acme/composite',
        step(
          {pin: SHA_158, version: 'v0.158.1'},
          {
            stepName: 'Wrapper',
            uses: './.github/actions/agent',
            composite: '.github/actions/agent/action.yml',
            compositeStep: {ordinal: 2, name: 'Run'},
          },
        ),
      ),
      payloadOf('mixed', PROFILE_WITH_NEW_AGENT),
    )

    expect(check?.label).toBe(
      `${WORKFLOW} job fro-bot step 1 "Wrapper" via .github/actions/agent/action.yml step 2 "Run"`,
    )
  })

  it('fetches each constants file and schema once per run, however many steps share them', async () => {
    const gh = createFakeGh()
    const checker = createVersionChecker(ghFor(gh))
    const shaStep = (ordinal: number) => step({pin: SHA_158}, {stepOrdinal: ordinal})

    await checker.checkSteps(wiringWith('acme/a', shaStep(1), shaStep(2)), payloadOf('mixed', PROFILE_WITH_NEW_AGENT))
    await checker.checkSteps(wiringWith('acme/b', shaStep(1)), payloadOf('mixed', PROFILE_WITH_NEW_AGENT))

    expect(gh.calls).toEqual([
      `/repos/fro-bot/agent/contents/packages/runtime/src/shared/constants.ts?ref=${SHA_158}`,
      '/repos/marcusrbrown/systematic/contents/docs/public/schemas/v3/systematic-config.schema.json?ref=v3.39.0',
    ])
  })

  it('compiles the schema it is given the same way the publish check does', () => {
    expect(() => compileSchema(JSON.parse(oldSchemaText), 'test')).not.toThrow()
  })
})

function options(repos: readonly string[], extra: SystematicSyncOptions = {}): SystematicSyncOptions {
  return {repo: [...repos], profile: 'mixed', userConfig: userConfigPath, schemaFile: SCHEMA_FILE, ...extra}
}

// ─── In the sync command ──────────────────────────────────────────────────────

describe('the version check in the sync command', () => {
  interface SyncFake {
    gh: FakeGh
    sets: string[]
    vars: Map<string, string>
    wiring: Map<string, SystematicWiringReport>
  }

  function syncFake(): SyncFake {
    return {gh: createFakeGh(), sets: [], vars: new Map(), wiring: new Map()}
  }

  function depsFor(fake: SyncFake): SystematicSyncDeps {
    const versionGh = ghFor(fake.gh)
    return {
      runGh: mock(async (args: string[]) => {
        if (args[0] === 'api') return versionGh(args)
        const repo = args[args.indexOf('--repo') + 1] ?? ''
        const value = fake.vars.get(repo)
        return ok(JSON.stringify(value === undefined ? [] : [{name: SYSTEMATIC_VARIABLE_NAME, value}]))
      }),
      applyGhValue: mock(async (_kind, _name, repo, value) => {
        fake.sets.push(repo)
        fake.vars.set(repo, value)
      }),
      assertGhAuthenticated: mock(async () => {}),
      assertRepoAccess: mock(async () => {}),
      checkWiring: mock(async (repo: string) => fake.wiring.get(repo) ?? wiringWith(repo)),
    }
  }

  const OLD = 'acme/old'
  const NEW = 'acme/new'

  function pinned(fake: SyncFake): void {
    fake.wiring.set(OLD, wiringWith(OLD, step({pin: SHA_158, version: 'v0.158.1'})))
    fake.wiring.set(NEW, wiringWith(NEW, step({pin: SHA_161, version: 'v0.161.1'})))
  }

  it('warns in a plan, leaves the outcome as planned and exits 0', async () => {
    const fake = syncFake()
    pinned(fake)
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(options([OLD, NEW], {plan: true}), ctx, depsFor(fake))

    const out = captured.stdout.join('\n')
    expect(out).toContain('acme/old  profile=mixed  would create')
    expect(out).toContain('acme/new  profile=mixed  would create')
    expect(out).toContain(`${WORKFLOW} job fro-bot step 1`)
    expect(out).toContain('fro-bot/agent v0.158.1 (1111111) loads Systematic 3.39.0, which cannot parse this profile')
    expect(out).toContain('profiles.mixed.agents unrecognized_keys (orchestrator)')
    expect(out).toContain('Update fro-bot/agent')
    expect(out).toContain('fro-bot/agent v0.161.1 (2222222) loads Systematic 3.40.2, which parses this profile')
    expect(out).not.toContain('claude-secret-value-1')
    expect(captured.exit).toBeNull()
    expect(fake.sets).toEqual([])
  })

  it('fails the repository in apply before any write, still writes the others, and exits 1', async () => {
    const fake = syncFake()
    pinned(fake)
    const {ctx, captured} = createCapturedCtx()

    await expect(agentPluginSystematicAction(options([OLD, NEW]), ctx, depsFor(fake))).rejects.toBeInstanceOf(
      MockProcessExit,
    )

    const out = captured.stdout.join('\n')
    expect(out).toContain('acme/old  profile=mixed  FAILED: ')
    expect(out).toContain('fro-bot/agent v0.158.1 (1111111) loads Systematic 3.39.0, which cannot parse this profile')
    expect(out).toContain('acme/new  profile=mixed  created')
    expect(fake.sets).toEqual([NEW])
    expect(fake.vars.has(OLD)).toBe(false)
    expect(captured.stderr.join('\n')).toContain('1 repository failed.')
    expect(captured.exit).toEqual({code: 1})
  })

  it('fails the apply for a repository whose variable is already current, since its run still dies', async () => {
    const fake = syncFake()
    pinned(fake)
    fake.vars.set(OLD, JSON.stringify(payloadOf('mixed', PROFILE_WITH_NEW_AGENT)))

    const result = await runSystematicSync(options([OLD]), depsFor(fake))

    expect(result.repos[0]?.outcome).toMatchObject({kind: 'failed'})
    expect(fake.sets).toEqual([])
  })

  it('passes a release that loads a Systematic that knows the profile', async () => {
    const fake = syncFake()
    pinned(fake)

    const result = await runSystematicSync(options([NEW]), depsFor(fake))

    expect(result.repos[0]?.outcome).toMatchObject({kind: 'created', applied: true})
    expect(result.repos[0]?.versionCheck).toMatchObject([
      {agentRef: SHA_161, agentVersion: 'v0.161.1', verdict: {kind: 'parses'}},
    ])
    expect(fake.sets).toEqual([NEW])
  })

  it('notes an unresolvable pin and writes anyway', async () => {
    const fake = syncFake()
    fake.wiring.set(OLD, wiringWith(OLD, step({pin: '3333333333333333333333333333333333333333'})))
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(options([OLD]), ctx, depsFor(fake))

    const out = captured.stdout.join('\n')
    expect(out).toContain('acme/old  profile=mixed  created')
    expect(out).toContain('version check skipped')
    expect(out).toContain('Systematic version loaded by 3333333333333333333333333333333333333333 unknown')
    expect(fake.sets).toEqual([OLD])
    expect(captured.exit).toBeNull()
  })

  it("notes a repository's own action as unknown and still writes in apply", async () => {
    const fake = syncFake()
    fake.wiring.set(OLD, wiringWith(OLD, step(undefined, {uses: './', wiring: {state: 'missing'}})))
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(options([OLD]), ctx, depsFor(fake))

    const out = captured.stdout.join('\n')
    expect(out).toContain('acme/old  profile=mixed  created')
    expect(out).toContain(
      "version check skipped (no fro-bot/agent pin to resolve: the step runs the repository's own action)",
    )
    expect(fake.sets).toEqual([OLD])
    expect(fake.gh.calls).toEqual([])
    expect(captured.exit).toBeNull()
  })

  it('makes no GitHub version call for a repository with no agent step', async () => {
    const fake = syncFake()

    await runSystematicSync(options(['acme/none'], {plan: true}), depsFor(fake))

    expect(fake.gh.calls).toEqual([])
  })

  it('carries the same data in --json, with a rejected step in apply mode failing the repository', async () => {
    const fake = syncFake()
    pinned(fake)
    const {ctx, captured} = createCapturedCtx()

    await expect(agentPluginSystematicAction(options([OLD], {json: true}), ctx, depsFor(fake))).rejects.toBeInstanceOf(
      MockProcessExit,
    )

    const json = JSON.parse(captured.stdout.join('\n'))
    expect(json.repos[0].outcome.kind).toBe('failed')
    expect(json.repos[0].versionCheck).toEqual([
      {
        label: `${WORKFLOW} job fro-bot step 1`,
        agentRef: SHA_158,
        agentVersion: 'v0.158.1',
        systematicVersion: '3.39.0',
        verdict: {
          kind: 'rejected',
          issues: [{path: 'profiles.mixed.agents', code: 'unrecognized_keys', keys: ['orchestrator']}],
        },
      },
    ])
    expect(captured.exit).toEqual({code: 1})
  })
})
