/// <reference types="bun" />

import type {CommandResult} from '../setup-core/gh'
import type {SystematicStepReport, SystematicWiringReport} from '../setup-core/workflow-analyzer'
import type {SystematicSyncDeps, SystematicSyncOptions} from './systematic'

import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn} from 'bun:test'
import {goke, GokeError, GokeProcessExit} from 'goke'

import {createCapturedCtx, MockProcessExit} from '../../../lib/mcp-ctx-fixture'
import {checkSystematicWiring} from '../setup-core/workflow-analyzer'
import {
  agentPluginSystematicAction,
  countFailures,
  jsonEqual,
  parseMapping,
  parseRepoList,
  registerAgentPluginSystematic,
  runSystematicSync,
  SYSTEMATIC_VARIABLE_NAME,
} from './systematic'

// Tests never touch the network or the real `gh`: every GitHub boundary is a seam in `deps`, and the
// schema is the vendored copy used by systematic-profile.test.ts.
const SCHEMA_FILE = join(import.meta.dir, '__fixtures__', 'systematic-config.schema.json')

const MIXED_BODY = {
  categories: {review: {model: 'openai/gpt-test-1', variant: 'high'}},
  agents: {
    'correctness-reviewer': {model: 'openai/gpt-test-1', opencode: {model: 'openai/gpt-test-1'}},
    explorer: {model: 'anthropic/claude-test-1'},
  },
}
const OTHER_BODY = {agents: {fixer: {model: 'anthropic/claude-other-1'}}}
const GO_BODY = {agents: {explorer: {model: 'opencode-go/glm-test-1'}}}

const USER_CONFIG = {
  disabled_skills: ['ce:plan'],
  profiles: {mixed: MIXED_BODY, other: OTHER_BODY, gogo: GO_BODY},
}

function payloadJson(name: string, body: unknown): string {
  return JSON.stringify({profile: name, profiles: {[name]: body}})
}
const MIXED_JSON = payloadJson('mixed', MIXED_BODY)
const OTHER_JSON = payloadJson('other', OTHER_BODY)

let dir: string
let userConfigPath: string
let counter = 0

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'systematic-sync-'))
  userConfigPath = join(dir, 'systematic.jsonc')
  // JSONC on purpose: the operator's file has comments and trailing commas.
  await writeFile(
    userConfigPath,
    `// operator config\n${JSON.stringify(USER_CONFIG, null, 2).replace(/\n\}$/, ',\n}')}\n`,
  )
})

afterAll(async () => {
  await rm(dir, {recursive: true, force: true})
})

async function writeMap(mapping: unknown): Promise<string> {
  counter += 1
  const path = join(dir, `map-${counter}.json`)
  await writeFile(path, typeof mapping === 'string' ? mapping : JSON.stringify(mapping))
  return path
}

// ─── A fake GitHub ────────────────────────────────────────────────────────────

interface FakeGithub {
  /** repo → current value of FRO_BOT_SYSTEMATIC_CONFIG (absent key = variable not set). */
  vars: Map<string, string>
  sets: {repo: string; name: string; value: string}[]
  ghCalls: string[][]
  failList: Set<string>
  failSet: Map<string, string>
  /** repo → value the readback returns instead of what was written. */
  corruptReadback: Map<string, string>
  noAccess: Map<string, string>
  wiring: Map<string, SystematicWiringReport>
  authChecks: number
}

function createFake(initial: Record<string, string> = {}): FakeGithub {
  return {
    vars: new Map(Object.entries(initial)),
    sets: [],
    ghCalls: [],
    failList: new Set(),
    failSet: new Map(),
    corruptReadback: new Map(),
    noAccess: new Map(),
    wiring: new Map(),
    authChecks: 0,
  }
}

function emptyWiring(repo: string): SystematicWiringReport {
  return {repo, listing: {kind: 'listed'}, workflows: [], repoNotes: []}
}

function depsFor(fake: FakeGithub): SystematicSyncDeps {
  return {
    runGh: mock(async (args: string[]) => {
      fake.ghCalls.push(args)
      const [group, verb] = args
      const repo = args[args.indexOf('--repo') + 1] ?? ''
      if (group !== 'variable' || verb !== 'list') return {stdout: '', stderr: 'unexpected gh command', exitCode: 1}
      if (fake.failList.has(repo)) return {stdout: '', stderr: 'HTTP 502: Bad Gateway', exitCode: 1}
      const entries = [{name: 'FRO_BOT_MODEL', value: 'anthropic/claude-test-1'}]
      const value = fake.vars.get(repo)
      if (value !== undefined) entries.push({name: SYSTEMATIC_VARIABLE_NAME, value})
      return {stdout: JSON.stringify(entries), stderr: '', exitCode: 0}
    }),
    applyGhValue: mock(async (kind, name, repo, value) => {
      expect(kind).toBe('variable')
      const failure = fake.failSet.get(repo)
      if (failure !== undefined) throw new Error(`gh variable set ${name} failed: ${failure}`)
      fake.sets.push({repo, name, value})
      fake.vars.set(repo, fake.corruptReadback.get(repo) ?? value)
    }),
    assertGhAuthenticated: mock(async () => {
      fake.authChecks += 1
    }),
    assertRepoAccess: mock(async (repo: string) => {
      const reason = fake.noAccess.get(repo)
      if (reason !== undefined) throw new Error(reason)
    }),
    checkWiring: mock(async (repo: string) => fake.wiring.get(repo) ?? emptyWiring(repo)),
  }
}

function baseOptions(map: string, extra: SystematicSyncOptions = {}): SystematicSyncOptions {
  return {map, userConfig: userConfigPath, schemaFile: SCHEMA_FILE, ...extra}
}

async function outcomes(options: SystematicSyncOptions, deps: SystematicSyncDeps): Promise<Record<string, string>> {
  const result = await runSystematicSync(options, deps)
  return Object.fromEntries(result.repos.map(entry => [entry.repo, entry.outcome.kind]))
}

// ─── Sync ─────────────────────────────────────────────────────────────────────

describe('runSystematicSync', () => {
  it('creates one repository and updates another, reading both back', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake({'acme/two': OTHER_JSON})

    const result = await runSystematicSync(baseOptions(map), depsFor(fake))

    expect(result.mode).toBe('apply')
    expect(result.repos.map(entry => [entry.repo, entry.outcome.kind])).toEqual([
      ['acme/one', 'created'],
      ['acme/two', 'updated'],
    ])
    expect(fake.sets).toEqual([
      {repo: 'acme/one', name: SYSTEMATIC_VARIABLE_NAME, value: MIXED_JSON},
      {repo: 'acme/two', name: SYSTEMATIC_VARIABLE_NAME, value: MIXED_JSON},
    ])
    // Read once to diff and once to verify, per written repository.
    const listsFor = (repo: string) => fake.ghCalls.filter(call => call.includes(repo)).length
    expect(listsFor('acme/one')).toBe(2)
    expect(listsFor('acme/two')).toBe(2)
    expect(fake.vars.get('acme/one')).toBe(MIXED_JSON)
  })

  it('publishes only the chosen profile, as strict JSON', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()

    await runSystematicSync(baseOptions(map), depsFor(fake))

    const written = JSON.parse(fake.sets[0]?.value ?? '')
    expect(Object.keys(written).toSorted()).toEqual(['profile', 'profiles'])
    expect(Object.keys(written.profiles)).toEqual(['mixed'])
    expect(JSON.stringify(written)).not.toContain('disabled_skills')
  })

  it('reports unchanged and makes no variable set call when nothing differs', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake({'acme/one': MIXED_JSON, 'acme/two': MIXED_JSON})

    expect(await outcomes(baseOptions(map), depsFor(fake))).toEqual({'acme/one': 'unchanged', 'acme/two': 'unchanged'})
    expect(fake.sets).toEqual([])
  })

  it('compares semantically: the same JSON with a different key order is unchanged', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const reordered = JSON.stringify({
      profiles: {
        mixed: {
          agents: {
            explorer: {model: 'anthropic/claude-test-1'},
            'correctness-reviewer': {opencode: {model: 'openai/gpt-test-1'}, model: 'openai/gpt-test-1'},
          },
          categories: {review: {variant: 'high', model: 'openai/gpt-test-1'}},
        },
      },
      profile: 'mixed',
    })
    expect(reordered).not.toBe(MIXED_JSON)
    const fake = createFake({'acme/one': reordered})

    expect(await outcomes(baseOptions(map), depsFor(fake))).toEqual({'acme/one': 'unchanged'})
    expect(fake.sets).toEqual([])
  })

  it('treats a current value that is not valid JSON as an update, and says so', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake({'acme/one': '{"profile":"mixed",}'})

    const result = await runSystematicSync(baseOptions(map), depsFor(fake))

    expect(result.repos[0]?.outcome).toEqual({kind: 'updated', applied: true, note: 'current value is not valid JSON'})
    expect(fake.vars.get('acme/one')).toBe(MIXED_JSON)
  })

  it('--repo limits the run to one mapped repository', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'other'})
    const fake = createFake()

    const result = await outcomes(baseOptions(map, {repo: ['acme/two']}), depsFor(fake))

    expect(result).toEqual({'acme/two': 'created'})
    expect(fake.sets.map(set => set.repo)).toEqual(['acme/two'])
    expect(fake.sets[0]?.value).toBe(OTHER_JSON)
  })

  it('accepts --repo as a comma list and matches mapped names case-insensitively', async () => {
    const map = await writeMap({'Acme/One': 'mixed', 'acme/two': 'other'})
    const fake = createFake()

    const result = await runSystematicSync(baseOptions(map, {repo: 'acme/one, acme/TWO'}), depsFor(fake))

    expect(result.repos.map(entry => entry.repo)).toEqual(['Acme/One', 'acme/two'])
  })

  it('syncs an unmapped --repo with --profile and leaves the mapping file alone', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const before = await readFile(map, 'utf8')
    const fake = createFake()

    const result = await outcomes(baseOptions(map, {repo: ['acme/private'], profile: 'other'}), depsFor(fake))

    expect(result).toEqual({'acme/private': 'created'})
    expect(fake.sets).toEqual([{repo: 'acme/private', name: SYSTEMATIC_VARIABLE_NAME, value: OTHER_JSON}])
    expect(await readFile(map, 'utf8')).toBe(before)
  })

  it('rejects an unmapped --repo without --profile before any gh call', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()

    await expect(runSystematicSync(baseOptions(map, {repo: ['acme/private']}), depsFor(fake))).rejects.toThrow(
      /acme\/private is not in the mapping file.*--profile/,
    )
    expect(fake.authChecks).toBe(0)
    expect(fake.ghCalls).toEqual([])
    expect(fake.sets).toEqual([])
  })

  it('lets --profile override the mapping for a mapped --repo', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()

    const result = await runSystematicSync(baseOptions(map, {repo: ['acme/one'], profile: 'other'}), depsFor(fake))

    expect(result.repos[0]?.profile).toBe('other')
    expect(fake.sets[0]?.value).toBe(OTHER_JSON)
  })

  it('applies --profile to every --repo target', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()

    await runSystematicSync(baseOptions(map, {repo: ['acme/one', 'acme/private'], profile: 'other'}), depsFor(fake))

    expect(fake.sets.map(set => [set.repo, set.value])).toEqual([
      ['acme/one', OTHER_JSON],
      ['acme/private', OTHER_JSON],
    ])
  })

  it('rejects --profile without --repo as a usage error', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()

    await expect(runSystematicSync(baseOptions(map, {profile: 'other'}), depsFor(fake))).rejects.toThrow(
      /--profile applies to --repo targets only/,
    )
    expect(fake.ghCalls).toEqual([])
  })

  it.each([[','], [' , '], [''], [['']], [[',', ' ']]])(
    'rejects a --repo that names no repository (%j) instead of syncing the whole mapping',
    async repo => {
      const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'other'})
      const fake = createFake()

      await expect(runSystematicSync(baseOptions(map, {repo}), depsFor(fake))).rejects.toThrow(
        /--repo names no repository/,
      )
      expect(fake.authChecks).toBe(0)
      expect(fake.ghCalls).toEqual([])
      expect(fake.sets).toEqual([])
    },
  )

  it('selects every mapped repository when --repo is omitted', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'other'})
    const fake = createFake()

    const result = await outcomes(baseOptions(map), depsFor(fake))

    expect(result).toEqual({'acme/one': 'created', 'acme/two': 'created'})
    expect(fake.sets.map(set => set.repo)).toEqual(['acme/one', 'acme/two'])
  })

  it('names --map when run outside a source checkout without one', async () => {
    const fake = createFake()
    const deps = {
      ...depsFor(fake),
      repoRoot: () => {
        throw new Error('Workspace root not found')
      },
    }

    await expect(runSystematicSync({userConfig: userConfigPath, schemaFile: SCHEMA_FILE}, deps)).rejects.toThrow(
      /Pass --map FILE/,
    )
    expect(fake.ghCalls).toEqual([])
  })

  it('does not need the mapping for --repo with --profile, even outside a checkout', async () => {
    const fake = createFake()
    const deps = {
      ...depsFor(fake),
      repoRoot: () => {
        throw new Error('Workspace root not found')
      },
    }

    const result = await outcomes(
      {userConfig: userConfigPath, schemaFile: SCHEMA_FILE, repo: ['acme/private'], profile: 'mixed'},
      deps,
    )

    expect(result).toEqual({'acme/private': 'created'})
  })

  it('finds the mapping under the checkout root by default', async () => {
    const root = await mkdtemp(join(tmpdir(), 'systematic-root-'))
    try {
      await Bun.write(join(root, 'apps', 'agent', 'systematic-profiles.json'), JSON.stringify({'acme/one': 'mixed'}))
      const fake = createFake()

      const result = await outcomes(
        {userConfig: userConfigPath, schemaFile: SCHEMA_FILE},
        {...depsFor(fake), repoRoot: () => root},
      )

      expect(result).toEqual({'acme/one': 'created'})
    } finally {
      await rm(root, {recursive: true, force: true})
    }
  })

  it('--plan reports what would change and never sets a variable', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed', 'acme/three': 'mixed'})
    const fake = createFake({'acme/two': OTHER_JSON, 'acme/three': MIXED_JSON})

    const result = await runSystematicSync(baseOptions(map, {plan: true}), depsFor(fake))

    expect(result.mode).toBe('plan')
    expect(result.repos.map(entry => entry.outcome)).toEqual([
      {kind: 'created', applied: false},
      {kind: 'updated', applied: false},
      {kind: 'unchanged'},
    ])
    expect(fake.sets).toEqual([])
    expect(fake.vars.get('acme/one')).toBeUndefined()
  })

  it('--dry-run is an alias for --plan', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()

    const result = await runSystematicSync(baseOptions(map, {dryRun: true}), depsFor(fake))

    expect(result.mode).toBe('plan')
    expect(fake.sets).toEqual([])
  })

  it('aborts before any write, and before any gh call, when one mapped profile is missing', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'nope'})
    const fake = createFake()

    const run = runSystematicSync(baseOptions(map), depsFor(fake))

    await expect(run).rejects.toThrow(/nothing was written/)
    await expect(runSystematicSync(baseOptions(map), depsFor(fake))).rejects.toThrow(/Used by acme\/two/)
    await expect(runSystematicSync(baseOptions(map), depsFor(fake))).rejects.toThrow(
      /Available profiles: gogo, mixed, other/,
    )
    expect(fake.sets).toEqual([])
    expect(fake.authChecks).toBe(0)
  })

  it('aborts when a profile uses a provider outside the allowlist, unless --providers widens it', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'gogo'})
    const fake = createFake()

    await expect(runSystematicSync(baseOptions(map), depsFor(fake))).rejects.toThrow(/opencode-go/)
    expect(fake.sets).toEqual([])

    const widened = await outcomes(baseOptions(map, {providers: 'anthropic,openai,opencode-go'}), depsFor(fake))
    expect(widened).toEqual({'acme/one': 'created', 'acme/two': 'created'})
  })

  it('aborts when the schema cannot be loaded', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    const deps = {...depsFor(fake), fetch: mock(async () => new Response('', {status: 500}))}

    await expect(runSystematicSync({map, userConfig: userConfigPath}, deps)).rejects.toThrow(
      /Unable to load the Systematic config schema/,
    )
    expect(fake.ghCalls).toEqual([])
  })

  it('keeps a successful write and reports a failed one when a later write fails', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake()
    fake.failSet.set('acme/two', 'HTTP 403: Resource not accessible')

    const result = await runSystematicSync(baseOptions(map), depsFor(fake))

    expect(result.repos[0]?.outcome).toEqual({kind: 'created', applied: true})
    expect(result.repos[1]?.outcome.kind).toBe('failed')
    expect(fake.vars.get('acme/one')).toBe(MIXED_JSON)
    expect(fake.vars.has('acme/two')).toBe(false)
  })

  describe('a write call that errors', () => {
    it('reports the repository as written when the readback shows the desired value', async () => {
      const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
      const fake = createFake({'acme/two': OTHER_JSON})
      const deps = depsFor(fake)
      // The value lands, then the call reports an error (a timeout after GitHub accepted it).
      deps.applyGhValue = async (_kind, _name, repo, value) => {
        fake.vars.set(repo, value)
        throw new Error('gh variable set timed out')
      }

      const result = await runSystematicSync(baseOptions(map), deps)

      expect(result.repos[0]?.outcome).toEqual({
        kind: 'created',
        applied: true,
        note: 'the write call errored (gh variable set timed out), but the readback shows the value is present',
      })
      expect(result.repos[1]?.outcome).toEqual({
        kind: 'updated',
        applied: true,
        note: 'the write call errored (gh variable set timed out), but the readback shows the value is present',
      })
      expect(countFailures(result)).toBe(0)
    })

    it('fails, as not written, when the readback still shows the old value', async () => {
      const map = await writeMap({'acme/one': 'mixed'})
      const fake = createFake({'acme/one': OTHER_JSON})
      fake.failSet.set('acme/one', 'HTTP 403')

      const result = await runSystematicSync(baseOptions(map), depsFor(fake))

      expect(result.repos[0]?.outcome).toEqual({
        kind: 'failed',
        reason:
          'write failed: gh variable set FRO_BOT_SYSTEMATIC_CONFIG failed: HTTP 403 (the readback shows it was not written)',
      })
      expect(fake.vars.get('acme/one')).toBe(OTHER_JSON)
    })

    it('fails with an unknown outcome when the readback also fails', async () => {
      const map = await writeMap({'acme/one': 'mixed'})
      const fake = createFake()
      const deps = depsFor(fake)
      const baseGh = deps.runGh
      let lists = 0
      deps.runGh = async args => {
        lists += 1
        if (lists > 1) return {stdout: '', stderr: 'HTTP 502', exitCode: 1}
        return baseGh ? baseGh(args) : {stdout: '', stderr: '', exitCode: 1}
      }
      deps.applyGhValue = async () => {
        throw new Error('gh variable set timed out')
      }

      const result = await runSystematicSync(baseOptions(map), deps)

      const outcome = result.repos[0]?.outcome
      expect(outcome).toMatchObject({kind: 'failed', outcomeUnknown: true})
      expect(outcome?.kind === 'failed' && outcome.reason).toContain('write outcome unknown')
      expect(outcome?.kind === 'failed' && outcome.reason).toContain('gh variable set timed out')
      expect(outcome?.kind === 'failed' && outcome.reason).toContain('HTTP 502')
    })
  })

  it('fails a repository whose readback differs from the written value', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    fake.corruptReadback.set('acme/one', OTHER_JSON)

    const result = await runSystematicSync(baseOptions(map), depsFor(fake))

    expect(result.repos[0]?.outcome).toEqual({
      kind: 'failed',
      reason: 'written, but the readback differs from the value written',
      outcomeUnknown: true,
    })
  })

  it('fails a repository whose readback listing fails', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    const deps = depsFor(fake)
    let lists = 0
    const baseGh = deps.runGh
    deps.runGh = async args => {
      lists += 1
      if (lists > 1) return {stdout: '', stderr: 'HTTP 502', exitCode: 1}
      return baseGh ? baseGh(args) : {stdout: '', stderr: '', exitCode: 1}
    }

    const result = await runSystematicSync(baseOptions(map), deps)

    expect(result.repos[0]?.outcome.kind).toBe('failed')
    expect(fake.sets).toHaveLength(1)
  })

  it('skips an inaccessible repository with its reason and carries on with the rest', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake()
    fake.noAccess.set('acme/one', 'Unable to access acme/one. Could not resolve to a Repository')

    const result = await runSystematicSync(baseOptions(map), depsFor(fake))

    expect(result.repos[0]?.outcome).toEqual({
      kind: 'skipped',
      reason: 'Unable to access acme/one. Could not resolve to a Repository',
    })
    expect(result.repos[1]?.outcome).toEqual({kind: 'created', applied: true})
    expect(fake.sets.map(set => set.repo)).toEqual(['acme/two'])
  })

  it('treats a failed variable listing as a failure, never as an absent variable', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake({'acme/one': OTHER_JSON})
    fake.failList.add('acme/one')

    const result = await runSystematicSync(baseOptions(map), depsFor(fake))

    expect(result.repos[0]?.outcome).toEqual({
      kind: 'failed',
      reason: 'unable to list variables: HTTP 502: Bad Gateway',
    })
    expect(result.repos[1]?.outcome.kind).toBe('created')
    expect(fake.sets.map(set => set.repo)).toEqual(['acme/two'])
    expect(fake.vars.get('acme/one')).toBe(OTHER_JSON)
  })

  it('treats a malformed variable listing as a failure', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    const deps = {...depsFor(fake), runGh: async () => ({stdout: '{"not":"an array"}', stderr: '', exitCode: 0})}

    const result = await runSystematicSync(baseOptions(map), deps)

    expect(result.repos[0]?.outcome).toEqual({kind: 'failed', reason: 'variable list had an unexpected shape'})
    expect(fake.sets).toEqual([])
  })

  it('records a wiring check that throws without failing the repository', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    const deps = {
      ...depsFor(fake),
      checkWiring: async (): Promise<SystematicWiringReport> => {
        throw new Error('gh CLI not found')
      },
    }

    const result = await runSystematicSync(baseOptions(map), deps)

    expect(result.repos[0]?.outcome.kind).toBe('created')
    expect(result.repos[0]?.wiring).toEqual({kind: 'failed', reason: 'gh CLI not found'})
  })

  it('processes repositories concurrently but never more than the cap', async () => {
    const mapping = Object.fromEntries(Array.from({length: 7}, (_, i) => [`acme/r${i}`, 'mixed']))
    const map = await writeMap(mapping)
    const fake = createFake()
    const deps = depsFor(fake)
    let active = 0
    let peak = 0
    deps.assertRepoAccess = async () => {
      active += 1
      peak = Math.max(peak, active)
      await Bun.sleep(5)
      active -= 1
    }

    const result = await runSystematicSync(baseOptions(map, {plan: true}), {...deps, concurrency: 3})

    expect(result.repos).toHaveLength(7)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(3)
  })
})

// ─── Report and exit code ─────────────────────────────────────────────────────

describe('agentPluginSystematicAction', () => {
  const wiredAndMissing = (repo: string): SystematicWiringReport => ({
    repo,
    listing: {kind: 'listed'},
    workflows: [
      {
        kind: 'analyzed',
        path: '.github/workflows/fro-bot.yaml',
        steps: [
          {
            workflow: '.github/workflows/fro-bot.yaml',
            job: 'fro-bot',
            stepOrdinal: 1,
            uses: 'fro-bot/agent@abc',
            wiring: {state: 'wired'},
            notes: [],
          },
          {
            workflow: '.github/workflows/fro-bot.yaml',
            job: 'daily',
            stepOrdinal: 2,
            stepName: 'Run Fro Bot',
            uses: 'fro-bot/agent@abc',
            wiring: {state: 'missing'},
            notes: [],
          },
        ],
      },
    ],
    repoNotes: [{kind: 'project-profile', path: '.systematic.jsonc'}],
  })

  it('prints one line per repository with its wiring summary and exits 0 on success', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake({'acme/two': MIXED_JSON})
    fake.wiring.set('acme/one', wiredAndMissing('acme/one'))
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(baseOptions(map), ctx, depsFor(fake))

    const out = captured.stdout.join('\n')
    expect(captured.exit).toBeNull()
    expect(out).toContain('acme/one  profile=mixed  created')
    expect(out).toContain('acme/two  profile=mixed  unchanged')
    expect(out).toContain('wiring: 1 wired, 1 missing')
    expect(out).toContain(
      '.github/workflows/fro-bot.yaml job daily step 2 "Run Fro Bot": missing (no systematic-config input)',
    )
    expect(out).toContain('.systematic.jsonc sets `profile`')
    expect(out).toContain('wiring: no fro-bot/agent steps found')
    expect(out).toContain('2 repositories: 1 unchanged, 1 created.')
    expect(captured.stderr).toEqual([])
  })

  describe('steps reached through a composite', () => {
    const WORKFLOW = '.github/workflows/fro-bot.yaml'
    const COMPOSITE = '.github/actions/two-agents/action.yml'
    const viaComposite = (
      stepOrdinal: number,
      compositeStep: {ordinal: number; name?: string},
      wiring: SystematicStepReport['wiring'],
      notes: SystematicStepReport['notes'] = [],
    ): SystematicStepReport => ({
      workflow: WORKFLOW,
      job: 'fro-bot',
      stepOrdinal,
      stepName: 'Wrapper',
      uses: './.github/actions/two-agents',
      composite: COMPOSITE,
      compositeStep,
      wiring,
      notes,
    })
    /** Serves `gh api .../contents/<path>` from a path -> content map; `.github/workflows` lists `fro-bot.yaml`. */
    const fakeGh =
      (files: Record<string, string>) =>
      async (args: string[]): Promise<CommandResult> => {
        const path = (args.at(-1) ?? '').replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, '').replace(/\?ref=.*$/, '')
        if (path === '.github/workflows') {
          return {stdout: JSON.stringify([{name: 'fro-bot.yaml', type: 'file'}]), stderr: '', exitCode: 0}
        }
        const content = files[path]
        if (content === undefined) return {stdout: '', stderr: 'gh: Not Found (HTTP 404)', exitCode: 1}
        return {stdout: content, stderr: '', exitCode: 0}
      }
    const reportOf = (...steps: SystematicStepReport[]): SystematicWiringReport => ({
      repo: 'acme/one',
      listing: {kind: 'listed'},
      workflows: [{kind: 'analyzed', path: WORKFLOW, steps}],
      repoNotes: [],
    })

    it('prints every agent step in the composite with the composite file and step, wired ones included', async () => {
      const map = await writeMap({'acme/one': 'mixed'})
      const fake = createFake()
      fake.wiring.set(
        'acme/one',
        reportOf(
          viaComposite(1, {ordinal: 1, name: 'Review'}, {state: 'wired'}),
          viaComposite(1, {ordinal: 2, name: 'Triage'}, {state: 'missing'}),
        ),
      )
      const {ctx, captured} = createCapturedCtx()

      await agentPluginSystematicAction(baseOptions(map), ctx, depsFor(fake))

      const lines = captured.stdout.join('\n').split('\n')
      expect(lines).toContain('  wiring: 1 wired, 1 missing')
      expect(lines).toContain(`    - ${WORKFLOW} job fro-bot step 1 "Wrapper" via ${COMPOSITE} step 1 "Review": wired`)
      expect(lines).toContain(
        `    - ${WORKFLOW} job fro-bot step 1 "Wrapper" via ${COMPOSITE} step 2 "Triage": missing (no systematic-config input)`,
      )
    })

    it('renders what the analyzer emits for one wrapper step that runs a wired and an unwired agent step', async () => {
      const files: Record<string, string> = {
        [WORKFLOW]: `name: Fro Bot
on: [issues]
jobs:
  fro-bot:
    runs-on: ubuntu-latest
    steps:
      - name: Wrapper
        uses: ./.github/actions/two-agents
        with:
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
`,
        [COMPOSITE]: `name: Two agents
inputs:
  systematic-config:
    required: false
runs:
  using: composite
  steps:
    - name: Review
      uses: fro-bot/agent@v0.161.1
      with:
        systematic-config: \${{ inputs.systematic-config }}
    - name: Triage
      uses: fro-bot/agent@v0.161.1
`,
      }
      const runGh = fakeGh(files)
      const map = await writeMap({'acme/one': 'mixed'})
      const fake = createFake()
      const deps = {...depsFor(fake), checkWiring: (repo: string) => checkSystematicWiring(repo, {runGh})}
      const {ctx, captured} = createCapturedCtx()

      await agentPluginSystematicAction(baseOptions(map), ctx, deps)

      const lines = captured.stdout.join('\n').split('\n')
      expect(lines).toContain('  wiring: 1 wired, 1 missing')
      expect(lines).toContain(`    - ${WORKFLOW} job fro-bot step 1 "Wrapper" via ${COMPOSITE} step 1 "Review": wired`)
      expect(lines).toContain(
        `    - ${WORKFLOW} job fro-bot step 1 "Wrapper" via ${COMPOSITE} step 2 "Triage": missing (no systematic-config input)`,
      )
    })

    it('renders a repository that runs its own action (uses: ./) as agent steps, noting the local action when unwired', async () => {
      const files: Record<string, string> = {
        [WORKFLOW]: `name: Fro Bot
on: [issues]
jobs:
  fro-bot:
    runs-on: ubuntu-latest
    steps:
      - name: Run Fro Bot
        uses: ./
        with:
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
      - name: Test main action
        uses: ./
      - name: Run Fro Bot (cross-repo dispatch)
        uses: fro-bot/agent@f69d2efdd346531825749faea71d2462c01ef263 # v0.161.1
        with:
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
`,
        'action.yaml': `name: Fro Bot Agent
inputs:
  systematic-config:
    required: false
runs:
  using: node24
  main: dist/main.js
`,
      }
      const runGh = fakeGh(files)
      const map = await writeMap({'acme/one': 'mixed'})
      const deps = {...depsFor(createFake()), checkWiring: (repo: string) => checkSystematicWiring(repo, {runGh})}
      const {ctx, captured} = createCapturedCtx()

      await agentPluginSystematicAction(baseOptions(map), ctx, deps)

      const lines = captured.stdout.join('\n').split('\n')
      expect(lines).toContain('  wiring: 2 wired, 1 missing')
      expect(lines).toContain(
        `    - ${WORKFLOW} job fro-bot step 2 "Test main action": missing (no systematic-config input)`,
      )
      expect(lines).toContain(
        `    - ${WORKFLOW} job fro-bot step 2 "Test main action": runs the repository's own action (a local action, so there is no pin to check)`,
      )
    })

    describe('a wrapper that calls the same nested action twice', () => {
      const WRAPPER = '.github/actions/wrapper/action.yml'
      const INNER = '.github/actions/inner/action.yml'
      const files: Record<string, string> = {
        [WORKFLOW]: `name: Fro Bot
on: [issues]
jobs:
  fro-bot:
    runs-on: ubuntu-latest
    steps:
      - name: Wrapper
        uses: ./.github/actions/wrapper
        with:
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
`,
        [WRAPPER]: `name: Wrapper
inputs:
  systematic-config:
    required: false
runs:
  using: composite
  steps:
    - name: Review
      uses: ./.github/actions/inner
      with:
        systematic-config: \${{ inputs.systematic-config }}
    - name: Triage
      uses: ./.github/actions/inner
`,
        [INNER]: `name: Inner
inputs:
  systematic-config:
    required: false
runs:
  using: composite
  steps:
    - name: Run agent
      uses: fro-bot/agent@v0.161.1
      with:
        systematic-config: \${{ inputs.systematic-config }}
`,
      }
      const checkWiring = (repo: string) => checkSystematicWiring(repo, {runGh: fakeGh(files)})

      it('prints the call chain, so the wired and the unwired call site are different lines', async () => {
        const map = await writeMap({'acme/one': 'mixed'})
        const deps = {...depsFor(createFake()), checkWiring}
        const {ctx, captured} = createCapturedCtx()

        await agentPluginSystematicAction(baseOptions(map), ctx, deps)

        const lines = captured.stdout.join('\n').split('\n')
        expect(lines).toContain('  wiring: 1 wired, 1 missing')
        expect(lines).toContain(
          `    - ${WORKFLOW} job fro-bot step 1 "Wrapper" via ${WRAPPER} step 1 "Review" via ${INNER} step 1 "Run agent": wired`,
        )
        expect(lines).toContain(
          `    - ${WORKFLOW} job fro-bot step 1 "Wrapper" via ${WRAPPER} step 2 "Triage" via ${INNER} step 1 "Run agent": missing (no systematic-config input)`,
        )
      })

      it('carries the call chain in --json and keeps composite and compositeStep on the innermost hop', async () => {
        const map = await writeMap({'acme/one': 'mixed'})
        const deps = {...depsFor(createFake()), checkWiring}
        const {ctx, captured} = createCapturedCtx()

        await agentPluginSystematicAction(baseOptions(map, {plan: true, json: true}), ctx, deps)

        const repos = parseStdout(captured).repos as {wiring: {report: SystematicWiringReport}}[]
        const workflow = repos[0]?.wiring.report.workflows[0]
        if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
        expect(workflow.steps).toHaveLength(2)
        expect(workflow.steps[0]).toMatchObject({
          composite: INNER,
          compositeStep: {ordinal: 1, name: 'Run agent'},
          via: [{composite: WRAPPER, step: {ordinal: 1, name: 'Review'}}],
          wiring: {state: 'wired'},
        })
        expect(workflow.steps[1]).toMatchObject({
          composite: INNER,
          compositeStep: {ordinal: 1, name: 'Run agent'},
          via: [{composite: WRAPPER, step: {ordinal: 2, name: 'Triage'}}],
          wiring: {state: 'missing'},
        })
      })
    })

    it('names an unnamed composite step by its ordinal and prints its notes', async () => {
      const map = await writeMap({'acme/one': 'mixed'})
      const fake = createFake()
      fake.wiring.set(
        'acme/one',
        reportOf(viaComposite(1, {ordinal: 3}, {state: 'wired'}, [{kind: 'pin-unverified', pin: 'abc1234'}])),
      )
      const {ctx, captured} = createCapturedCtx()

      await agentPluginSystematicAction(baseOptions(map), ctx, depsFor(fake))

      const lines = captured.stdout.join('\n').split('\n')
      expect(lines).toContain(`    - ${WORKFLOW} job fro-bot step 1 "Wrapper" via ${COMPOSITE} step 3: wired`)
      expect(lines.some(line => line.includes(`via ${COMPOSITE} step 3: fro-bot/agent pinned to abc1234`))).toBe(true)
    })
  })

  it('reports --plan with "would" wording and exits 0', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake({'acme/two': OTHER_JSON})
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(baseOptions(map, {plan: true}), ctx, depsFor(fake))

    const out = captured.stdout.join('\n')
    expect(out).toContain('Plan only: no variables will be written.')
    expect(out).toContain('acme/one  profile=mixed  would create')
    expect(out).toContain('acme/two  profile=mixed  would update')
    expect(out).toContain('2 repositories: 1 to create, 1 to update.')
    expect(fake.sets).toEqual([])
    expect(captured.exit).toBeNull()
  })

  it('exits 1 after reporting everything when one write fails, keeping the earlier success', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake()
    fake.failSet.set('acme/two', 'HTTP 403')
    const {ctx, captured} = createCapturedCtx()

    await expect(agentPluginSystematicAction(baseOptions(map), ctx, depsFor(fake))).rejects.toBeInstanceOf(
      MockProcessExit,
    )

    const out = captured.stdout.join('\n')
    expect(captured.exit).toEqual({code: 1})
    expect(out).toContain('acme/one  profile=mixed  created')
    expect(out).toContain(
      'acme/two  profile=mixed  FAILED: write failed: gh variable set FRO_BOT_SYSTEMATIC_CONFIG failed: HTTP 403',
    )
    expect(out).toContain('Partial sync: 1 variable was written and kept; 1 failed. Re-run to converge.')
    expect(captured.stderr.join('\n')).toContain('1 repository failed.')
    expect(fake.vars.get('acme/one')).toBe(MIXED_JSON)
  })

  it('exits 1 after reporting everything when a repository is skipped, still writing the others', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake()
    fake.noAccess.set('acme/one', 'Unable to access acme/one.')
    const {ctx, captured} = createCapturedCtx()

    await expect(agentPluginSystematicAction(baseOptions(map), ctx, depsFor(fake))).rejects.toBeInstanceOf(
      MockProcessExit,
    )

    const out = captured.stdout.join('\n')
    expect(captured.exit).toEqual({code: 1})
    expect(out).toContain('acme/one  profile=mixed  skipped: Unable to access acme/one.')
    expect(out).toContain('acme/two  profile=mixed  created')
    expect(out).toContain('2 repositories: 1 created, 1 skipped.')
    expect(captured.stderr.join('\n')).toContain('1 repository skipped and not updated.')
    expect(fake.sets.map(set => set.repo)).toEqual(['acme/two'])
  })

  it('exits 1 in plan mode when a repository is skipped', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    fake.noAccess.set('acme/one', 'Unable to access acme/one.')
    const {ctx, captured} = createCapturedCtx()

    await expect(
      agentPluginSystematicAction(baseOptions(map, {plan: true}), ctx, depsFor(fake)),
    ).rejects.toBeInstanceOf(MockProcessExit)

    expect(captured.exit).toEqual({code: 1})
    expect(captured.stdout.join('\n')).toContain('skipped: Unable to access acme/one.')
  })

  it('names both counts on stderr when some repositories failed and others were skipped', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed', 'acme/three': 'mixed'})
    const fake = createFake()
    fake.noAccess.set('acme/one', 'Unable to access acme/one.')
    fake.failSet.set('acme/two', 'HTTP 403')
    const {ctx, captured} = createCapturedCtx()

    await expect(agentPluginSystematicAction(baseOptions(map), ctx, depsFor(fake))).rejects.toBeInstanceOf(
      MockProcessExit,
    )

    const err = captured.stderr.join('\n')
    expect(err).toContain('1 repository failed.')
    expect(err).toContain('1 repository skipped and not updated.')
  })

  it('prints an abort to stderr, writes nothing and exits 1', async () => {
    const map = await writeMap({'acme/one': 'nope'})
    const fake = createFake()
    const {ctx, captured} = createCapturedCtx()

    await expect(agentPluginSystematicAction(baseOptions(map), ctx, depsFor(fake))).rejects.toBeInstanceOf(
      MockProcessExit,
    )

    expect(captured.exit).toEqual({code: 1})
    expect(captured.stderr.join('\n')).toContain('Profile "nope" not found')
    expect(captured.stdout).toEqual([])
    expect(fake.sets).toEqual([])
  })
})

function parseStdout(captured: {stdout: string[]}): Record<string, unknown> {
  expect(captured.stdout).toHaveLength(1)
  const parsed: unknown = JSON.parse(captured.stdout[0] ?? '')
  if (typeof parsed !== 'object' || parsed === null) throw new Error('expected a JSON object')
  return parsed as Record<string, unknown>
}

describe('agentPluginSystematicAction --json', () => {
  const analyzed = (repo: string): SystematicWiringReport => ({
    repo,
    listing: {kind: 'listed'},
    workflows: [
      {
        kind: 'analyzed',
        path: '.github/workflows/fro-bot.yaml',
        steps: [
          {
            workflow: '.github/workflows/fro-bot.yaml',
            job: 'fro-bot',
            stepOrdinal: 1,
            stepName: 'Run Fro Bot',
            uses: './.github/actions/fro-bot-agent',
            composite: '.github/actions/fro-bot-agent/action.yml',
            compositeStep: {ordinal: 1, name: 'Run the agent'},
            wiring: {state: 'missing'},
            notes: [{kind: 'pin-unverified', pin: 'abc1234'}],
          },
        ],
      },
    ],
    repoNotes: [{kind: 'project-profile', path: '.systematic.jsonc'}],
  })

  it('prints one JSON object for a plan, with outcome, profile and wiring, and nothing else on stdout', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake({'acme/two': OTHER_JSON})
    fake.wiring.set('acme/one', analyzed('acme/one'))
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(baseOptions(map, {plan: true, json: true}), ctx, depsFor(fake))

    const json = parseStdout(captured)
    expect(json).toEqual({
      version: 1,
      mode: 'plan',
      repos: [
        {
          repo: 'acme/one',
          profile: 'mixed',
          outcome: {kind: 'created', applied: false},
          wiring: {
            kind: 'checked',
            summary: {wired: 0, missing: 1, 'other-value': 0, 'intentionally-separate': 0, unknown: 0},
            report: analyzed('acme/one'),
          },
        },
        {
          repo: 'acme/two',
          profile: 'mixed',
          outcome: {kind: 'updated', applied: false},
          wiring: {
            kind: 'checked',
            summary: {wired: 0, missing: 0, 'other-value': 0, 'intentionally-separate': 0, unknown: 0},
            report: {repo: 'acme/two', listing: {kind: 'listed'}, workflows: [], repoNotes: []},
          },
        },
      ],
    })
    expect(captured.stderr).toEqual([])
    expect(captured.exit).toBeNull()
    expect(fake.sets).toEqual([])
  })

  it('carries the composite file and composite step on each step of the wiring report', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    fake.wiring.set('acme/one', analyzed('acme/one'))
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(baseOptions(map, {plan: true, json: true}), ctx, depsFor(fake))

    const repos = parseStdout(captured).repos as {wiring: {report: SystematicWiringReport}}[]
    const workflow = repos[0]?.wiring.report.workflows[0]
    if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
    expect(workflow.steps[0]).toMatchObject({
      composite: '.github/actions/fro-bot-agent/action.yml',
      compositeStep: {ordinal: 1, name: 'Run the agent'},
    })
  })

  it('reports an applied write and an unchanged repository in apply mode', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake({'acme/two': MIXED_JSON})
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(baseOptions(map, {json: true}), ctx, depsFor(fake))

    const json = parseStdout(captured)
    expect(json.mode).toBe('apply')
    expect((json.repos as {outcome: unknown}[]).map(entry => entry.outcome)).toEqual([
      {kind: 'created', applied: true},
      {kind: 'unchanged'},
    ])
    expect(captured.exit).toBeNull()
  })

  it('keeps the failure in the JSON, writes the count to stderr and exits 1 when a write fails', async () => {
    const map = await writeMap({'acme/one': 'mixed', 'acme/two': 'mixed'})
    const fake = createFake()
    fake.failSet.set('acme/two', 'HTTP 403')
    const {ctx, captured} = createCapturedCtx()

    await expect(
      agentPluginSystematicAction(baseOptions(map, {json: true}), ctx, depsFor(fake)),
    ).rejects.toBeInstanceOf(MockProcessExit)

    const json = parseStdout(captured)
    const repos = json.repos as {outcome: Record<string, unknown>}[]
    expect(repos[0]?.outcome).toEqual({kind: 'created', applied: true})
    expect(repos[1]?.outcome.kind).toBe('failed')
    expect(String(repos[1]?.outcome.reason)).toContain('HTTP 403')
    expect(captured.exit).toEqual({code: 1})
    expect(captured.stderr.join('\n')).toContain('1 repository failed.')
  })

  it('exits 1 for a skipped repository, with its reason in the JSON', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    fake.noAccess.set('acme/one', 'Unable to access acme/one.')
    const {ctx, captured} = createCapturedCtx()

    await expect(
      agentPluginSystematicAction(baseOptions(map, {plan: true, json: true}), ctx, depsFor(fake)),
    ).rejects.toBeInstanceOf(MockProcessExit)

    const repos = parseStdout(captured).repos as {outcome: unknown}[]
    expect(repos[0]?.outcome).toEqual({kind: 'skipped', reason: 'Unable to access acme/one.'})
    expect(captured.exit).toEqual({code: 1})
  })

  it('records a wiring check that failed as a failed wiring entry', async () => {
    const map = await writeMap({'acme/one': 'mixed'})
    const fake = createFake()
    const deps = {
      ...depsFor(fake),
      checkWiring: async (): Promise<SystematicWiringReport> => {
        throw new Error('gh CLI not found')
      },
    }
    const {ctx, captured} = createCapturedCtx()

    await agentPluginSystematicAction(baseOptions(map, {plan: true, json: true}), ctx, deps)

    const repos = parseStdout(captured).repos as {wiring: unknown}[]
    expect(repos[0]?.wiring).toEqual({kind: 'failed', reason: 'gh CLI not found'})
  })

  it('prints nothing on stdout when the run aborts, and still exits 1', async () => {
    const map = await writeMap({'acme/one': 'nope'})
    const fake = createFake()
    const {ctx, captured} = createCapturedCtx()

    await expect(
      agentPluginSystematicAction(baseOptions(map, {json: true}), ctx, depsFor(fake)),
    ).rejects.toBeInstanceOf(MockProcessExit)

    expect(captured.stdout).toEqual([])
    expect(captured.stderr.join('\n')).toContain('Profile "nope" not found')
    expect(captured.exit).toEqual({code: 1})
    expect(fake.sets).toEqual([])
  })
})

// ─── CLI parsing ──────────────────────────────────────────────────────────────

// These tests drive the registered goke command with real argv, so flag parsing (`--repo` repeats and
// comma lists, `--profile`, `--plan`) is covered end to end. The command's `deps` are not injectable
// through goke, so the boundary mocked here is `Bun.spawn`: a fake `gh` answers every call, and
// `--map`, `--user-config` and `--schema-file` keep the rest offline. goke's own `stdout`, `stderr`
// and `exit` options capture the output and the exit code.

async function offlineFlags(mapping: Record<string, string>): Promise<string[]> {
  const map = await writeMap(mapping)
  return ['--map', map, '--user-config', userConfigPath, '--schema-file', SCHEMA_FILE]
}

describe('agent plugin systematic (goke command)', () => {
  interface GhCall {
    args: string[]
    isVariableSet: boolean
  }

  interface CliRun {
    stdout: string
    stderr: string
    exitCode: number | null
    ghCalls: GhCall[]
    /** Repositories passed to `gh variable set`, in call order. */
    sets: string[]
    /** Repositories whose variable was listed (the prepare phase), in first-seen order. */
    listed: string[]
  }

  let spawnSpy: ReturnType<typeof spyOn<typeof Bun, 'spawn'>> | undefined

  afterEach(() => {
    spawnSpy?.mockRestore()
    spawnSpy = undefined
  })

  function fakeProc(stdout: string, exitCode = 0, stderr = ''): ReturnType<typeof Bun.spawn> {
    const encoder = new TextEncoder()
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(text))
          controller.close()
        },
      })
    return {stdout: stream(stdout), stderr: stream(stderr), exited: Promise.resolve(exitCode)} as never
  }

  async function runCli(argv: readonly string[], initial: Record<string, string> = {}): Promise<CliRun> {
    const variables = new Map(Object.entries(initial))
    const ghCalls: GhCall[] = []
    const listed = new Set<string>()
    const sets: string[] = []

    spawnSpy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[]) => {
      const [command, group, verb] = cmd
      const args = cmd.slice(1)
      const repo = args[args.indexOf('--repo') + 1] ?? ''
      ghCalls.push({args, isVariableSet: command === 'gh' && group === 'variable' && verb === 'set'})

      if (command !== 'gh') return fakeProc('', 1, `unexpected command: ${command}`)
      if (group === 'auth') return fakeProc('')
      if (group === 'repo' && verb === 'view') {
        return fakeProc(JSON.stringify({nameWithOwner: args[2], viewerPermission: 'ADMIN'}))
      }
      if (group === 'variable' && verb === 'list') {
        listed.add(repo)
        const value = variables.get(repo)
        return fakeProc(JSON.stringify(value === undefined ? [] : [{name: SYSTEMATIC_VARIABLE_NAME, value}]))
      }
      if (group === 'variable' && verb === 'set') {
        sets.push(repo)
        variables.set(repo, args[args.indexOf('--body') + 1] ?? '')
        return fakeProc('')
      }
      // Wiring checks read workflows through `gh api`; a 404 is a clean "no workflows" answer.
      if (group === 'api') return fakeProc('', 1, 'gh: Not Found (HTTP 404)')
      return fakeProc('', 1, 'unexpected gh command')
    }) as unknown as typeof Bun.spawn)

    let stdout = ''
    let stderr = ''
    let exitCode: number | null = null
    const cli = goke('infra', {
      stdout: {
        write: text => {
          stdout += text
        },
      },
      stderr: {
        write: text => {
          stderr += text
        },
      },
      exit: code => {
        exitCode = code
      },
    })
    registerAgentPluginSystematic(cli)
    try {
      await cli.parse(['bun', 'infra', 'agent', 'plugin', 'systematic', ...argv], {run: false})
    } catch (error) {
      // On a flag-parsing failure `parse` prints the error, calls `exit(1)` (recorded above) and rejects; with the
      // real `process.exit` the rejection never surfaces.
      if (!(error instanceof GokeError)) throw error
      return {stdout, stderr, exitCode, ghCalls, sets, listed: [...listed]}
    }
    try {
      await cli.runMatchedCommand()
    } catch (error) {
      if (!(error instanceof GokeProcessExit)) throw error
    }

    return {stdout, stderr, exitCode, ghCalls, sets, listed: [...listed]}
  }

  const FLEET = {'acme/one': 'mixed', 'acme/two': 'other', 'acme/three': 'mixed'}

  it('selects the targets of repeated --repo flags and nothing else', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--repo', 'acme/one', '--repo', 'acme/two', '--plan'])

    expect(run.exitCode).toBeNull()
    expect(run.listed).toEqual(['acme/one', 'acme/two'])
    expect(run.stdout).toContain('acme/one  profile=mixed  would create')
    expect(run.stdout).toContain('acme/two  profile=other  would create')
    expect(run.stdout).not.toContain('acme/three')
  })

  it('selects the same targets from a comma-separated --repo', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--repo', 'acme/one,acme/two', '--plan'])

    expect(run.exitCode).toBeNull()
    expect(run.listed).toEqual(['acme/one', 'acme/two'])
    expect(run.stdout).toContain('2 repositories: 2 to create.')
  })

  it('selects the whole mapping when --repo is omitted', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--plan'])

    expect(run.exitCode).toBeNull()
    expect(run.listed.toSorted()).toEqual(['acme/one', 'acme/three', 'acme/two'])
  })

  it('applies --profile to every --repo target, including one the mapping does not list', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--repo', 'acme/one', '--repo', 'acme/private', '--profile', 'other'])

    expect(run.exitCode).toBeNull()
    expect(run.sets.toSorted()).toEqual(['acme/one', 'acme/private'])
    expect(run.stdout).toContain('acme/one  profile=other  created')
    expect(run.stdout).toContain('acme/private  profile=other  created')
  })

  it('writes with --repo and --profile but not with --plan', async () => {
    const flags = await offlineFlags(FLEET)

    const applied = await runCli([...flags, '--repo', 'acme/one', '--profile', 'other'])
    expect(applied.sets).toEqual(['acme/one'])

    const planned = await runCli([...flags, '--repo', 'acme/one', '--profile', 'other', '--plan'])
    expect(planned.exitCode).toBeNull()
    expect(planned.listed).toEqual(['acme/one'])
    expect(planned.ghCalls.filter(call => call.isVariableSet)).toEqual([])
    expect(planned.stdout).toContain('Plan only: no variables will be written.')
    expect(planned.stdout).toContain('acme/one  profile=other  would create')
  })

  it('makes no variable set call in plan mode for the whole mapping either', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--plan'])

    expect(run.ghCalls.filter(call => call.isVariableSet)).toEqual([])
    expect(run.ghCalls.length).toBeGreaterThan(0)
  })

  it.each([[','], [' , '], ['']])('rejects --repo %j with a usage error before any gh call', async repo => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--repo', repo])

    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('--repo names no repository')
    expect(run.ghCalls).toEqual([])
    expect(run.sets).toEqual([])
  })

  // goke reads a bare `[value]` flag as omitted, so a bare `--repo` would have synced the whole mapping.
  // `<value>` keeps omission meaning "every mapped repository" and makes a supplied flag need a value.
  it.each([
    ['at the end of argv', ['--repo']],
    ['before another flag', ['--repo', '--plan']],
  ])('rejects a bare --repo %s with a nonzero exit and no gh call', async (_label, tail) => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, ...tail])

    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('--repo')
    expect(run.stderr).toContain('needs a value')
    expect(run.ghCalls).toEqual([])
    expect(run.sets).toEqual([])
  })

  it('rejects a bare --profile with --repo, instead of falling back to the mapped profile', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--repo', 'acme/one', '--profile'])

    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('--profile')
    expect(run.stderr).toContain('needs a value')
    expect(run.ghCalls).toEqual([])
    expect(run.sets).toEqual([])
  })

  // `--map [map]` would let goke read a bare `--map` as omitted and quietly use the checkout's default mapping.
  it.each([
    ['at the end of argv', ['--map']],
    ['before another flag', ['--map', '--plan']],
  ])('rejects a bare --map %s with a nonzero exit and no gh call', async (_label, tail) => {
    const run = await runCli(['--user-config', userConfigPath, '--schema-file', SCHEMA_FILE, ...tail])

    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('--map')
    expect(run.stderr).toContain('needs a value')
    expect(run.ghCalls).toEqual([])
    expect(run.sets).toEqual([])
  })

  it('uses the checkout default mapping when --map is omitted', async () => {
    const run = await runCli(['--user-config', userConfigPath, '--schema-file', SCHEMA_FILE, '--plan'])

    const committed = parseMapping(
      await Bun.file(
        join(import.meta.dir, '..', '..', '..', '..', '..', '..', 'apps', 'agent', 'systematic-profiles.json'),
      ).text(),
      'apps/agent/systematic-profiles.json',
    )
    expect(run.exitCode).toBeNull()
    expect(run.listed.toSorted()).toEqual([...committed.values()].map(entry => entry.repo).toSorted())
  })

  it('prints exactly one JSON document with --json, and none of the text report', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--repo', 'acme/one', '--plan', '--json'])

    expect(run.exitCode).toBeNull()
    const json: unknown = JSON.parse(run.stdout)
    expect(json).toMatchObject({
      version: 1,
      mode: 'plan',
      repos: [{repo: 'acme/one', profile: 'mixed', outcome: {kind: 'created', applied: false}}],
    })
    expect(json).not.toHaveProperty('payloads')
    expect(run.stdout).not.toContain('Plan only')
    expect(run.sets).toEqual([])
  })

  it('syncs the whole mapping when --repo is omitted in apply mode', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli(flags)

    expect(run.exitCode).toBeNull()
    expect(run.sets.toSorted()).toEqual(['acme/one', 'acme/three', 'acme/two'])
  })

  it('still takes repeated and comma-separated --repo values after the declaration change', async () => {
    const flags = await offlineFlags(FLEET)

    const repeated = await runCli([...flags, '--repo', 'acme/one', '--repo', 'acme/two'])
    expect(repeated.exitCode).toBeNull()
    expect(repeated.sets.toSorted()).toEqual(['acme/one', 'acme/two'])

    const comma = await runCli([...flags, '--repo', 'acme/one,acme/three'])
    expect(comma.exitCode).toBeNull()
    expect(comma.sets.toSorted()).toEqual(['acme/one', 'acme/three'])
  })

  it('rejects --profile without --repo before any gh call', async () => {
    const flags = await offlineFlags(FLEET)

    const run = await runCli([...flags, '--profile', 'other'])

    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('--profile applies to --repo targets only')
    expect(run.ghCalls).toEqual([])
  })
})

// ─── Helpers ──────────────────────────────────────────────────────────────────

describe('parseMapping', () => {
  it('parses a plain repository → profile object', () => {
    const mapping = parseMapping('{"acme/one": "mixed", "Acme/Two": "other"}', 'map.json')
    expect([...mapping.keys()]).toEqual(['acme/one', 'acme/two'])
    expect(mapping.get('acme/two')).toEqual({repo: 'Acme/Two', profile: 'other'})
  })

  it('rejects invalid JSON, a non-object, a bad key and an empty profile', () => {
    expect(() => parseMapping('{', 'map.json')).toThrow(/not valid JSON/)
    expect(() => parseMapping('["acme/one"]', 'map.json')).toThrow(/OWNER\/REPO → profile name/)
    expect(() => parseMapping('{"not-a-repo": "mixed"}', 'map.json')).toThrow(/not-a-repo/)
    expect(() => parseMapping('{"acme/one": ""}', 'map.json')).toThrow(/must not be empty/)
  })

  it('rejects two entries for the same repository', () => {
    expect(() => parseMapping('{"acme/one": "a", "ACME/One": "b"}', 'map.json')).toThrow(/same repository/)
  })

  it('parses the committed mapping file', async () => {
    const text = await Bun.file(
      join(import.meta.dir, '..', '..', '..', '..', '..', '..', 'apps', 'agent', 'systematic-profiles.json'),
    ).text()
    const mapping = parseMapping(text, 'apps/agent/systematic-profiles.json')
    expect(mapping.get('marcusrbrown/systematic')?.profile).toBe('mixed')
  })
})

describe('parseRepoList', () => {
  it('flattens repeats and comma lists and drops empties and duplicates', () => {
    expect(parseRepoList(['a/b, c/d', 'A/B', ''])).toEqual(['a/b', 'c/d'])
    expect(parseRepoList('a/b,c/d')).toEqual(['a/b', 'c/d'])
    expect(parseRepoList(undefined)).toEqual([])
  })

  it('rejects a name that is not OWNER/REPO', () => {
    expect(() => parseRepoList(['a/b', 'justaname'])).toThrow(/OWNER\/REPO format: justaname/)
  })
})

describe('jsonEqual', () => {
  it('ignores object key order but not array order', () => {
    expect(jsonEqual({a: 1, b: {c: [1, 2]}}, {b: {c: [1, 2]}, a: 1})).toBe(true)
    expect(jsonEqual([1, 2], [2, 1])).toBe(false)
    expect(jsonEqual({a: 1}, {a: 1, b: 2})).toBe(false)
    expect(jsonEqual({a: null}, {b: null})).toBe(false)
    expect(jsonEqual({a: 1}, [1])).toBe(false)
  })
})
