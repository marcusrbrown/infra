/// <reference types="bun" />

import type {CommandResult} from './gh'

import {describe, expect, it} from 'bun:test'

import {
  analyzeFroBotWorkflow,
  checkSystematicWiring,
  describeSystematicNote,
  projectConfigNullsProfile,
  projectConfigSetsProfile,
  summarizeSystematicWiring,
  SYSTEMATIC_CONFIG_MIN_AGENT_VERSION,
} from './workflow-analyzer'

// ─── Fixtures ─────────────────────────────────────────────────────────────────
// Trimmed from marcusrbrown/systematic: .github/workflows/fro-bot.yaml,
// .github/workflows/connect.yaml and .github/actions/fro-bot-agent/action.yml.

/* eslint-disable no-template-curly-in-string -- GitHub Actions expression syntax, not JS template literals */

const COMPOSITE_ACTION = `name: Fro Bot agent
description: Runs the fro-bot/agent action with the settings the Fro Bot and Connect workflows share.

inputs:
  model:
    description: Parent agent model, as provider/model.
    required: true
  auth-json:
    description: Provider credentials, a JSON object keyed by provider ID.
    required: true
  systematic-config:
    description: Systematic plugin configuration as a JSON object. Empty writes nothing.
    required: false
    default: ""
  prompt:
    description: Prompt for the agent.
    required: true

runs:
  using: composite
  steps:
    - name: Run the agent
      uses: fro-bot/agent@f69d2efdd346531825749faea71d2462c01ef263 # v0.161.1
      env:
        OPENCODE_PROMPT_ARTIFACT: "true"
      with:
        model: \${{ inputs.model }}
        auth-json: \${{ inputs.auth-json }}
        systematic-config: \${{ inputs.systematic-config }}
        prompt: \${{ inputs.prompt }}
        timeout: 0
`

const COMPOSITE_WITHOUT_FORWARDING = COMPOSITE_ACTION.replace(
  '        systematic-config: ${{ inputs.systematic-config }}\n',
  '',
)

const COMPOSITE_WITHOUT_AGENT = `name: Setup
description: Install dependencies.
runs:
  using: composite
  steps:
    - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
    - run: bun install --frozen-lockfile
      shell: bash
`

const FRO_BOT_VIA_COMPOSITE = `name: Fro Bot
on:
  pull_request:
jobs:
  fro-bot:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - name: Run Fro Bot
        uses: ./.github/actions/fro-bot-agent
        env:
          PROMPT: hello
        with:
          auth-json: \${{ secrets.OPENCODE_AUTH_JSON }}
          model: \${{ vars.FRO_BOT_MODEL }}
          # Routes subagents through a Systematic profile; the root session keeps \`model\`.
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
          prompt: \${{ env.PROMPT }}
`

const CALLER_WITHOUT_INPUT = FRO_BOT_VIA_COMPOSITE.replace(
  '          systematic-config: ${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}\n',
  '',
)

const CONNECT_WORKFLOW = `name: Connect
on:
  workflow_call:
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - name: Check out the shared agent action
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          repository: \${{ job.workflow_repository }}
          path: .fro-bot-actions
      # The runner-local allow list and the researcher model overlay.
      - name: Write runner config
        run: |
          config_dir="$HOME/.config/opencode"
          mkdir -p "$config_dir"
          jq -n '{connect: {allow_projects: []}}' > "$config_dir/systematic.jsonc"
      - name: Run ce:connect
        id: agent
        uses: ./.fro-bot-actions/.github/actions/fro-bot-agent
        with:
          auth-json: \${{ secrets.OPENCODE_AUTH_JSON }}
          model: \${{ inputs.parent-model }}
          prompt: connect
`

const DIRECT_WITH_INPUT = `name: Fro Bot
on: [issues]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - uses: fro-bot/agent@v0.161.1
        with:
          auth-json: \${{ secrets.OPENCODE_AUTH_JSON }}
          opencode-config: \${{ secrets.OPENCODE_CONFIG }}
          model: \${{ vars.FRO_BOT_MODEL }}
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
`

const DIRECT_WITHOUT_INPUT = DIRECT_WITH_INPUT.replace(
  '          systematic-config: ${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}\n',
  '',
)

const THREE_AGENT_STEPS = `name: Fro Bot
on: [schedule]
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Review
        uses: fro-bot/agent@v0.161.1
        with:
          model: \${{ vars.FRO_BOT_MODEL }}
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
      - name: Triage
        uses: fro-bot/agent@v0.161.1
        with:
          model: \${{ vars.FRO_BOT_MODEL }}
  daily:
    runs-on: ubuntu-latest
    steps:
      - name: Daily
        uses: fro-bot/agent@v0.161.1
        with:
          model: \${{ vars.FRO_BOT_MODEL }}
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
`

const NO_AGENT_WORKFLOW = `name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: ./.github/actions/setup
`

// A composite with two agent steps: the first forwards the input, the second does not.
const COMPOSITE_TWO_AGENT_STEPS = `name: Two agents
inputs:
  systematic-config:
    required: false
runs:
  using: composite
  steps:
    - name: Review
      uses: fro-bot/agent@v0.161.1
      with:
        model: m
        systematic-config: \${{ inputs.systematic-config }}
    - name: Triage
      uses: fro-bot/agent@v0.161.1
      with:
        model: m
`

const CALLER_OF_TWO_AGENT_STEPS = FRO_BOT_VIA_COMPOSITE.replace(
  './.github/actions/fro-bot-agent',
  './.github/actions/two-agents',
)

/** A composite that only calls another local composite, passing `config` as the inner `systematic-config`. */
function wrapperComposite(inner: string, config: string | undefined): string {
  return `name: Wrapper
inputs:
  systematic-config:
    required: false
runs:
  using: composite
  steps:
    - uses: ./.github/actions/${inner}
      with:
        model: m
${config === undefined ? '' : `        systematic-config: ${config}\n`}`
}

const FORWARD_INPUT = '${{ inputs.systematic-config }}'
const CALLER_OF_WRAPPER = FRO_BOT_VIA_COMPOSITE.replace('./.github/actions/fro-bot-agent', './.github/actions/outer')
const CALLER_OF_WRAPPER_WITHOUT_INPUT = CALLER_OF_WRAPPER.replace(
  '          systematic-config: ${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}\n',
  '',
)

/* eslint-enable no-template-curly-in-string */

// ─── Fake gh ──────────────────────────────────────────────────────────────────

type FakeFile = string | {error: string; exitCode?: number}

interface FakeGh {
  runGh: (args: string[]) => Promise<CommandResult>
  calls: string[][]
}

/**
 * Serves `gh api /repos/<repo>/contents/<path>` from a path → content map.
 * `.github/workflows` lists the files in that directory; anything absent is a 404.
 */
function createFakeGh(files: Record<string, FakeFile>): FakeGh {
  const calls: string[][] = []

  async function runGh(args: string[]): Promise<CommandResult> {
    calls.push(args)
    const endpoint = args.at(-1) ?? ''
    const path = endpoint.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, '').replace(/\?ref=.*$/, '')

    if (path === '.github/workflows') {
      const listing = files['.github/workflows']
      if (typeof listing === 'object') {
        return {stdout: '', stderr: listing.error, exitCode: listing.exitCode ?? 1}
      }
      const entries = Object.keys(files)
        .filter(key => key.startsWith('.github/workflows/'))
        .map(key => ({
          name: key.slice('.github/workflows/'.length),
          type: key.slice(19).includes('/') ? 'dir' : 'file',
        }))
      if (entries.length === 0 && listing === undefined) {
        return {stdout: '', stderr: 'gh: Not Found (HTTP 404)', exitCode: 1}
      }
      return {stdout: JSON.stringify(entries), stderr: '', exitCode: 0}
    }

    const file = files[path]
    if (file === undefined) return {stdout: '', stderr: 'gh: Not Found (HTTP 404)', exitCode: 1}
    if (typeof file === 'object') return {stdout: '', stderr: file.error, exitCode: file.exitCode ?? 1}
    return {stdout: file, stderr: '', exitCode: 0}
  }

  return {runGh, calls}
}

function onlyStep(report: Awaited<ReturnType<typeof checkSystematicWiring>>, index = 0) {
  const workflow = report.workflows[0]
  if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
  const step = workflow.steps[index]
  if (step === undefined) throw new Error(`expected step ${index}`)
  return step
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('checkSystematicWiring', () => {
  describe('composite actions', () => {
    it('reports wired when the caller passes the variable and the composite forwards the input', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
      })

      const report = await checkSystematicWiring('marcusrbrown/systematic', {runGh: gh.runGh})

      expect(report.listing).toEqual({kind: 'listed'})
      expect(report.workflows).toHaveLength(1)
      const step = onlyStep(report)
      expect(step).toMatchObject({
        workflow: '.github/workflows/fro-bot.yaml',
        job: 'fro-bot',
        stepOrdinal: 1,
        stepName: 'Run Fro Bot',
        uses: './.github/actions/fro-bot-agent',
        composite: '.github/actions/fro-bot-agent/action.yml',
        wiring: {state: 'wired'},
      })
      expect(step.notes).toEqual([])
    })

    it('reports missing when the caller does not pass the input', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': CALLER_WITHOUT_INPUT,
        '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'missing'})
    })

    it('reports missing when the composite never forwards the input to the agent', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/actions/fro-bot-agent/action.yml': COMPOSITE_WITHOUT_FORWARDING,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'missing'})
    })

    it('finds the composite in action.yaml when action.yml is absent', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/actions/fro-bot-agent/action.yaml': COMPOSITE_ACTION,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report)).toMatchObject({
        composite: '.github/actions/fro-bot-agent/action.yaml',
        wiring: {state: 'wired'},
      })
    })

    it('ignores a local composite that does not run the agent', async () => {
      const gh = createFakeGh({
        '.github/workflows/ci.yaml': NO_AGENT_WORKFLOW,
        '.github/actions/setup/action.yml': COMPOSITE_WITHOUT_AGENT,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.workflows).toEqual([])
      expect(summarizeSystematicWiring(report)).toEqual({
        wired: 0,
        missing: 0,
        'other-value': 0,
        'intentionally-separate': 0,
        unknown: 0,
      })
    })

    it('reports unknown, not missing, when the composite file is absent', async () => {
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      const step = onlyStep(report)
      expect(step.wiring.state).toBe('unknown')
      expect(step.wiring).toMatchObject({reason: expect.stringContaining('.github/actions/fro-bot-agent/action.yml')})
    })

    it('reports unknown when the composite fetch is not a 404', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/actions/fro-bot-agent/action.yml': {error: 'gh: Bad credentials (HTTP 401)'},
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toMatchObject({
        state: 'unknown',
        reason: expect.stringContaining('HTTP 401'),
      })
    })

    it('reports unknown when the gh runner throws for the composite', async () => {
      const files = {
        '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
      }
      const inner = createFakeGh(files)
      const runGh = async (args: string[]): Promise<CommandResult> => {
        if (args.at(-1)?.includes('.github/actions/')) throw new Error('gh CLI timed out')
        return inner.runGh(args)
      }

      const report = await checkSystematicWiring('o/r', {runGh})

      expect(onlyStep(report).wiring).toMatchObject({state: 'unknown', reason: expect.stringContaining('timed out')})
    })

    describe('several agent steps in one composite', () => {
      it('reports each agent step with the caller and the composite step locations', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_TWO_AGENT_STEPS,
          '.github/actions/two-agents/action.yml': COMPOSITE_TWO_AGENT_STEPS,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        const workflow = report.workflows[0]
        if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
        expect(workflow.steps).toHaveLength(2)
        expect(workflow.steps[0]).toMatchObject({
          job: 'fro-bot',
          stepOrdinal: 1,
          stepName: 'Run Fro Bot',
          uses: './.github/actions/two-agents',
          composite: '.github/actions/two-agents/action.yml',
          compositeStep: {ordinal: 1, name: 'Review'},
          wiring: {state: 'wired'},
        })
        expect(workflow.steps[1]).toMatchObject({
          job: 'fro-bot',
          stepOrdinal: 1,
          stepName: 'Run Fro Bot',
          uses: './.github/actions/two-agents',
          composite: '.github/actions/two-agents/action.yml',
          compositeStep: {ordinal: 2, name: 'Triage'},
          wiring: {state: 'missing'},
        })
        expect(summarizeSystematicWiring(report)).toMatchObject({wired: 1, missing: 1})
      })

      it("gives every report from one workflow step that step's ordinal, and counts the next step after it", async () => {
        const workflow = `${CALLER_OF_TWO_AGENT_STEPS}      - name: Direct
        uses: fro-bot/agent@v0.161.1
        with:
          model: m
`
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': workflow,
          '.github/actions/two-agents/action.yml': COMPOSITE_TWO_AGENT_STEPS,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        const found = report.workflows[0]
        if (found?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
        expect(found.steps.map(step => [step.stepOrdinal, step.stepName, step.compositeStep?.name])).toEqual([
          [1, 'Run Fro Bot', 'Review'],
          [1, 'Run Fro Bot', 'Triage'],
          [2, 'Direct', undefined],
        ])
      })

      it('keeps the pin note on the step it belongs to', async () => {
        const composite = COMPOSITE_TWO_AGENT_STEPS.replace('fro-bot/agent@v0.161.1', 'fro-bot/agent@v0.20.0')
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_TWO_AGENT_STEPS,
          '.github/actions/two-agents/action.yml': composite,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report, 0).notes).toMatchObject([{kind: 'old-pin', version: 'v0.20.0'}])
        expect(onlyStep(report, 1).notes).toEqual([])
      })
    })

    describe('composites in nested directories', () => {
      const callerOf = (uses: string) => FRO_BOT_VIA_COMPOSITE.replace('./.github/actions/fro-bot-agent', uses)

      it('follows a workflow step that calls an action several directories below .github/actions', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': callerOf('./.github/actions/team/inner'),
          '.github/actions/team/inner/action.yml': COMPOSITE_TWO_AGENT_STEPS,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        const workflow = report.workflows[0]
        if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
        expect(workflow.steps).toHaveLength(2)
        expect(workflow.steps[0]).toMatchObject({
          uses: './.github/actions/team/inner',
          composite: '.github/actions/team/inner/action.yml',
          compositeStep: {ordinal: 1, name: 'Review'},
          wiring: {state: 'wired'},
        })
        expect(workflow.steps[1]).toMatchObject({
          composite: '.github/actions/team/inner/action.yml',
          compositeStep: {ordinal: 2, name: 'Triage'},
          wiring: {state: 'missing'},
        })
      })

      it('follows a wrapper composite that calls an action in a nested directory', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('team/inner', FORWARD_INPUT),
          '.github/actions/team/inner/action.yml': COMPOSITE_TWO_AGENT_STEPS,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(summarizeSystematicWiring(report)).toMatchObject({wired: 1, missing: 1, unknown: 0})
        expect(onlyStep(report, 1)).toMatchObject({
          uses: './.github/actions/outer',
          composite: '.github/actions/team/inner/action.yml',
          compositeStep: {ordinal: 2, name: 'Triage'},
          wiring: {state: 'missing'},
        })
      })

      it('accepts a trailing slash and a checkout-path prefix', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': callerOf('./.fro-bot-actions/.github/actions/team/inner/'),
          '.github/actions/team/inner/action.yml': COMPOSITE_TWO_AGENT_STEPS,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(summarizeSystematicWiring(report)).toMatchObject({wired: 1, missing: 1, unknown: 0})
      })

      it('normalizes `.` and `..` segments that stay inside the repository', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': callerOf('./.github/actions/other/../team/./inner'),
          '.github/actions/team/inner/action.yml': COMPOSITE_TWO_AGENT_STEPS,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).composite).toBe('.github/actions/team/inner/action.yml')
      })

      it('follows a local action outside .github/actions', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': callerOf('./tools/agent'),
          'tools/agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report)).toMatchObject({composite: 'tools/agent/action.yml', wiring: {state: 'wired'}})
      })

      it('reports unknown, without fetching, when the path climbs out of the repository', async () => {
        const gh = createFakeGh({'.github/workflows/fro-bot.yaml': callerOf('./.github/actions/../../../outside')})

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toMatchObject({
          state: 'unknown',
          reason: expect.stringContaining('outside the repository'),
        })
        expect(gh.calls.some(call => call.at(-1)?.includes('outside'))).toBe(false)
      })

      it('reports unknown when the checkout-path prefix climbs out of the repository', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': callerOf('./../elsewhere/.github/actions/team/inner'),
          '.github/actions/team/inner/action.yml': COMPOSITE_TWO_AGENT_STEPS,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toMatchObject({
          state: 'unknown',
          reason: expect.stringContaining('outside the repository'),
        })
      })

      it('reports unknown when a nested composite calls a path that climbs out of the repository', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('../../../../escape', FORWARD_INPUT),
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toMatchObject({
          state: 'unknown',
          reason: expect.stringContaining('outside the repository'),
        })
      })

      it('reports unknown for a local path with an @ref instead of dropping the step', async () => {
        const gh = createFakeGh({'.github/workflows/fro-bot.yaml': callerOf('./.github/actions/inner@v1')})

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring.state).toBe('unknown')
      })
    })

    describe('nested local composites', () => {
      it('follows a wrapper composite that forwards the input down to the agent', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('fro-bot-agent', FORWARD_INPUT),
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report)).toMatchObject({
          uses: './.github/actions/outer',
          composite: '.github/actions/fro-bot-agent/action.yml',
          compositeStep: {ordinal: 1, name: 'Run the agent'},
          wiring: {state: 'wired'},
        })
      })

      it('records each intermediate call step in `via`, outermost first, and none for a single-level composite', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('middle', FORWARD_INPUT),
          '.github/actions/middle/action.yml': wrapperComposite('fro-bot-agent', FORWARD_INPUT),
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const nested = onlyStep(await checkSystematicWiring('o/r', {runGh: gh.runGh}))

        expect(nested.via).toEqual([
          {composite: '.github/actions/outer/action.yml', step: {ordinal: 1}},
          {composite: '.github/actions/middle/action.yml', step: {ordinal: 1}},
        ])
        expect(nested.composite).toBe('.github/actions/fro-bot-agent/action.yml')

        const direct = onlyStep(
          await checkSystematicWiring('o/r', {
            runGh: createFakeGh({
              '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
              '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
            }).runGh,
          }),
        )
        expect(direct.via).toBeUndefined()
      })

      it('reports missing when the wrapper does not pass the input down', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('fro-bot-agent', undefined),
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toEqual({state: 'missing'})
      })

      it('reports missing when the caller does not set the input the wrapper forwards', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER_WITHOUT_INPUT,
          '.github/actions/outer/action.yml': wrapperComposite('fro-bot-agent', FORWARD_INPUT),
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toEqual({state: 'missing'})
      })

      it('reports other-value when the wrapper hard-codes a value', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('fro-bot-agent', "'{}'"),
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toEqual({state: 'other-value', value: '{}'})
      })

      it('follows three levels of nesting', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('middle', FORWARD_INPUT),
          '.github/actions/middle/action.yml': wrapperComposite('fro-bot-agent', FORWARD_INPUT),
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report)).toMatchObject({
          composite: '.github/actions/fro-bot-agent/action.yml',
          wiring: {state: 'wired'},
        })
      })

      it('ignores a nested composite that does not run the agent', async () => {
        const gh = createFakeGh({
          '.github/workflows/ci.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('setup', undefined),
          '.github/actions/setup/action.yml': COMPOSITE_WITHOUT_AGENT,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(report.workflows).toEqual([])
      })

      it('reports unknown, not no-agent, when the nested composite is absent', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('gone', undefined),
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toMatchObject({
          state: 'unknown',
          reason: expect.stringContaining('.github/actions/gone/action.yml'),
        })
      })

      it('reports unknown when the nested composite fetch is not a 404', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('fro-bot-agent', undefined),
          '.github/actions/fro-bot-agent/action.yml': {error: 'gh: Bad credentials (HTTP 401)'},
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toMatchObject({state: 'unknown', reason: expect.stringContaining('HTTP 401')})
      })

      it('reports unknown with a reason for a cycle instead of looping', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('inner', undefined),
          '.github/actions/inner/action.yml': wrapperComposite('outer', undefined),
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toMatchObject({state: 'unknown', reason: expect.stringContaining('cycle')})
      })

      it('reports unknown with a reason when nesting is deeper than the cap', async () => {
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': wrapperComposite('l2', undefined),
          '.github/actions/l2/action.yml': wrapperComposite('l3', undefined),
          '.github/actions/l3/action.yml': wrapperComposite('l4', undefined),
          '.github/actions/l4/action.yml': wrapperComposite('l5', undefined),
          '.github/actions/l5/action.yml': wrapperComposite('fro-bot-agent', undefined),
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).wiring).toMatchObject({
          state: 'unknown',
          reason: expect.stringContaining('deeper than'),
        })
      })

      it('reports an agent step and a nested composite in the same composite separately', async () => {
        const mixed = `name: Mixed
inputs:
  systematic-config:
    required: false
runs:
  using: composite
  steps:
    - name: Direct
      uses: fro-bot/agent@v0.161.1
      with:
        systematic-config: \${{ inputs.systematic-config }}
    - name: Nested
      uses: ./.github/actions/fro-bot-agent
      with:
        model: m
`
        const gh = createFakeGh({
          '.github/workflows/fro-bot.yaml': CALLER_OF_WRAPPER,
          '.github/actions/outer/action.yml': mixed,
          '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
        })

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report, 0)).toMatchObject({
          composite: '.github/actions/outer/action.yml',
          compositeStep: {ordinal: 1, name: 'Direct'},
          wiring: {state: 'wired'},
        })
        expect(onlyStep(report, 1)).toMatchObject({
          composite: '.github/actions/fro-bot-agent/action.yml',
          wiring: {state: 'missing'},
        })
      })
    })
  })

  describe('direct fro-bot/agent steps', () => {
    it('reports wired when the step passes the variable', async () => {
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': DIRECT_WITH_INPUT})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      const step = onlyStep(report)
      expect(step.wiring).toEqual({state: 'wired'})
      expect(step.composite).toBeUndefined()
    })

    it('reports missing when the step has no systematic-config input', async () => {
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': DIRECT_WITHOUT_INPUT})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'missing'})
    })

    it('reports the other value when the input is not the variable', async () => {
      const content = DIRECT_WITH_INPUT.replace(
        // eslint-disable-next-line no-template-curly-in-string -- GitHub Actions expression
        '${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}',
        // eslint-disable-next-line no-template-curly-in-string -- GitHub Actions expression
        '${{ vars.SOMETHING_ELSE }}',
      )
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      // eslint-disable-next-line no-template-curly-in-string -- GitHub Actions expression
      expect(onlyStep(report).wiring).toEqual({state: 'other-value', value: '${{ vars.SOMETHING_ELSE }}'})
    })

    it('reports a literal JSON value as another value', async () => {
      const content = DIRECT_WITH_INPUT.replace(
        // eslint-disable-next-line no-template-curly-in-string -- GitHub Actions expression
        '${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}',
        `'{"profile":"x"}'`,
      )
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'other-value', value: '{"profile":"x"}'})
    })

    it('reports one result per agent step, with one missing among three', async () => {
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': THREE_AGENT_STEPS})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      const workflow = report.workflows[0]
      if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
      expect(workflow.steps.map(step => [step.job, step.stepOrdinal, step.stepName, step.wiring.state])).toEqual([
        ['review', 1, 'Review', 'wired'],
        ['review', 2, 'Triage', 'missing'],
        ['daily', 3, 'Daily', 'wired'],
      ])
      expect(summarizeSystematicWiring(report)).toMatchObject({wired: 2, missing: 1})
    })
  })

  describe('a repository that runs its own action (uses: ./)', () => {
    // The shape of fro-bot/agent's root action.yaml: a node action that declares the systematic-config input.
    const ROOT_AGENT_ACTION = `name: Fro Bot Agent
inputs:
  github-token:
    required: true
  systematic-config:
    required: false
runs:
  using: node24
  main: dist/main.js
`
    // eslint-disable-next-line no-template-curly-in-string -- GitHub Actions expression
    const WIRING_LINE = '          systematic-config: ${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}\n'
    const selfStep = (withLines: string): string => `name: Fro Bot
on: [issues]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - name: Run Fro Bot
        uses: ./
        with:
          github-token: x
${withLines}`

    it('reports a wired step when the root action declares the input and the step passes the variable', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': selfStep(WIRING_LINE),
        'action.yaml': ROOT_AGENT_ACTION,
      })

      const report = await checkSystematicWiring('fro-bot/agent', {runGh: gh.runGh})

      const step = onlyStep(report)
      expect(step).toMatchObject({uses: './', stepName: 'Run Fro Bot', wiring: {state: 'wired'}})
      expect(step.composite).toBeUndefined()
      expect(step.notes).toEqual([])
      // Its own action names no fro-bot/agent release.
      expect(step.agentRef).toBeUndefined()
    })

    it('reports a missing step, with a local-action note, when the step does not pass the input', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': selfStep(''),
        'action.yml': ROOT_AGENT_ACTION,
      })

      const report = await checkSystematicWiring('fro-bot/agent', {runGh: gh.runGh})

      const step = onlyStep(report)
      expect(step.wiring).toEqual({state: 'missing'})
      expect(step.notes).toEqual([{kind: 'local-action'}])
      expect(describeSystematicNote({kind: 'local-action'})).toContain('local action')
    })

    it('counts a self-action step beside a pinned cross-repo step as two agent steps', async () => {
      const dispatch = `      - name: Run Fro Bot (cross-repo dispatch)
        uses: fro-bot/agent@f69d2efdd346531825749faea71d2462c01ef263 # v0.161.1
        with:
${WIRING_LINE}`
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': selfStep(WIRING_LINE) + dispatch,
        'action.yaml': ROOT_AGENT_ACTION,
      })

      const report = await checkSystematicWiring('fro-bot/agent', {runGh: gh.runGh})

      const workflow = report.workflows[0]
      if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
      expect(workflow.steps.map(step => [step.stepOrdinal, step.uses, step.wiring.state])).toEqual([
        [1, './', 'wired'],
        [2, 'fro-bot/agent@f69d2efdd346531825749faea71d2462c01ef263', 'wired'],
      ])
      expect(summarizeSystematicWiring(report)).toMatchObject({wired: 2, missing: 0})
      // Only the pinned step has an agent ref; the own action has none to resolve.
      expect(workflow.steps.map(step => step.agentRef)).toEqual([
        undefined,
        {pin: 'f69d2efdd346531825749faea71d2462c01ef263', version: 'v0.161.1'},
      ])
    })

    it('does not treat a root action that does not declare the input as an agent step', async () => {
      const gh = createFakeGh({
        '.github/workflows/ci.yaml': selfStep(''),
        'action.yaml': 'name: Some tool\nruns:\n  using: node24\n  main: dist/main.js\n',
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.workflows).toEqual([])
    })

    it('still follows a composite root action that declares the input', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': selfStep(''),
        'action.yml': `name: Wrapper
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
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report)).toMatchObject({composite: 'action.yml', wiring: {state: 'missing'}})
      expect(onlyStep(report).notes).toEqual([])
    })

    it('reads runs.using case-insensitively, so a root composite with `using: Composite` is still followed', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': selfStep(WIRING_LINE),
        'action.yml': `name: Wrapper
inputs:
  systematic-config:
    required: false
runs:
  using: ' Composite '
  steps:
    - name: Run agent
      uses: fro-bot/agent@v0.161.1
      with:
        systematic-config: \${{ inputs.systematic-config }}
`,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      const workflow = report.workflows[0]
      if (workflow?.kind !== 'analyzed') throw new Error('expected an analyzed workflow')
      expect(workflow.steps).toHaveLength(1)
      expect(workflow.steps[0]).toMatchObject({
        composite: 'action.yml',
        compositeStep: {ordinal: 1, name: 'Run agent'},
        wiring: {state: 'wired'},
      })
    })
  })

  describe('intentionally separate', () => {
    it('reports separate when an earlier step writes systematic.jsonc into the OpenCode config dir', async () => {
      const gh = createFakeGh({
        '.github/workflows/connect.yaml': CONNECT_WORKFLOW,
        '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
      })

      const report = await checkSystematicWiring('marcusrbrown/systematic', {runGh: gh.runGh})

      const step = onlyStep(report)
      expect(step.uses).toBe('./.fro-bot-actions/.github/actions/fro-bot-agent')
      expect(step.composite).toBe('.github/actions/fro-bot-agent/action.yml')
      expect(step.wiring).toEqual({state: 'intentionally-separate', evidence: 'step "Write runner config"'})
    })

    it('reports separate for a direct agent step that follows such a write', async () => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - name: Own config
        run: echo '{}' > ~/.config/opencode/systematic.json
      - uses: fro-bot/agent@v0.161.1
        with:
          model: m
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'intentionally-separate', evidence: 'step "Own config"'})
    })

    it('does not treat a write after the agent step, or in another job, as separate', async () => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  other:
    runs-on: ubuntu-latest
    steps:
      - run: echo '{}' > ~/.config/opencode/systematic.jsonc
  agent:
    runs-on: ubuntu-latest
    steps:
      - uses: fro-bot/agent@v0.161.1
        with:
          model: m
      - run: echo '{}' > ~/.config/opencode/systematic.jsonc
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'missing'})
    })

    it.each([
      ['test -f ~/.config/opencode/systematic.jsonc', 'a file test'],
      ['cat ~/.config/opencode/systematic.jsonc', 'a read'],
      ['cp ~/.config/opencode/systematic.jsonc /tmp/backup.jsonc', 'a copy out of it'],
      ['grep profile ~/.config/opencode/systematic.json > /tmp/out', 'a redirect elsewhere'],
    ])('keeps missing and notes an unverified mention (%s)', async command => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - name: Inspect config
        run: ${command}
      - uses: fro-bot/agent@v0.161.1
        with:
          model: m
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      const step = onlyStep(report)
      expect(step.wiring).toEqual({state: 'missing'})
      expect(step.notes).toEqual([{kind: 'own-config-unverified', evidence: 'step "Inspect config"'}])
      expect(describeSystematicNote(step.notes[0] as never)).toContain('no write to it was found')
    })

    it('keeps other-value and notes an unverified mention', async () => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - run: test -f ~/.config/opencode/systematic.jsonc
      - uses: fro-bot/agent@v0.161.1
        with:
          systematic-config: literal
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const step = onlyStep(await checkSystematicWiring('o/r', {runGh: gh.runGh}))

      expect(step.wiring).toEqual({state: 'other-value', value: 'literal'})
      expect(step.notes).toEqual([{kind: 'own-config-unverified', evidence: 'step 1'}])
    })

    it.each([
      "echo '{}' >> ~/.config/opencode/systematic.jsonc",
      "echo '{}' | tee ~/.config/opencode/systematic.json",
      'cat > ~/.config/opencode/systematic.jsonc',
      'cp ./runner-systematic.jsonc ~/.config/opencode/systematic.jsonc',
      'mv /tmp/s.jsonc "$HOME/.config/opencode/systematic.jsonc"',
    ])('treats %s as a write', async command => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - name: Own config
        run: ${command}
      - uses: fro-bot/agent@v0.161.1
        with:
          model: m
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const step = onlyStep(await checkSystematicWiring('o/r', {runGh: gh.runGh}))

      expect(step.wiring).toEqual({state: 'intentionally-separate', evidence: 'step "Own config"'})
      expect(step.notes).toEqual([])
    })

    it('prefers a later confirmed write over an earlier unverified mention', async () => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - run: test -f ~/.config/opencode/systematic.jsonc
      - name: Write it
        run: echo '{}' > ~/.config/opencode/systematic.jsonc
      - uses: fro-bot/agent@v0.161.1
        with:
          model: m
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const step = onlyStep(await checkSystematicWiring('o/r', {runGh: gh.runGh}))

      expect(step.wiring).toEqual({state: 'intentionally-separate', evidence: 'step "Write it"'})
      expect(step.notes).toEqual([])
    })

    it('does not treat a project-level .systematic.jsonc write as the user config', async () => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - run: echo '{}' > .systematic.jsonc
      - uses: fro-bot/agent@v0.161.1
        with:
          model: m
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'missing'})
    })

    it('keeps wired when the step passes the variable even if the job also writes its own config', async () => {
      const content = `name: x
on: [workflow_dispatch]
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - run: echo '{}' > ~/.config/opencode/systematic.jsonc
      - uses: fro-bot/agent@v0.161.1
        with:
          systematic-config: \${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
`
      const gh = createFakeGh({'.github/workflows/x.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).wiring).toEqual({state: 'wired'})
    })
  })

  describe('unknown versus missing', () => {
    it('reports unknown when a workflow fetch fails with an access error', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': {error: 'gh: Resource not accessible by integration (HTTP 403)'},
        '.github/workflows/other.yaml': DIRECT_WITHOUT_INPUT,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.workflows).toHaveLength(2)
      expect(report.workflows[0]).toMatchObject({
        kind: 'unknown',
        path: '.github/workflows/fro-bot.yaml',
        reason: expect.stringContaining('HTTP 403'),
      })
      // The readable workflow is still reported as missing: unknown does not leak across files.
      expect(report.workflows[1]).toMatchObject({kind: 'analyzed', path: '.github/workflows/other.yaml'})
      expect(summarizeSystematicWiring(report)).toMatchObject({unknown: 1, missing: 1})
    })

    it('reports unknown when a workflow is not valid YAML', async () => {
      const gh = createFakeGh({'.github/workflows/broken.yaml': 'jobs:\n  a: [unclosed\n'})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.workflows[0]).toMatchObject({kind: 'unknown', reason: expect.stringContaining('invalid YAML')})
    })

    it('reports an unreachable workflow listing without calling it missing', async () => {
      const gh = createFakeGh({'.github/workflows': {error: 'gh: Bad gateway (HTTP 502)'}})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.listing).toEqual({kind: 'unreachable', reason: 'gh: Bad gateway (HTTP 502)'})
      expect(report.workflows).toEqual([])
      expect(summarizeSystematicWiring(report).unknown).toBe(1)
    })

    it('reports a 404 listing as no workflows directory', async () => {
      const gh = createFakeGh({})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.listing).toEqual({kind: 'missing'})
      expect(summarizeSystematicWiring(report).unknown).toBe(0)
    })

    it('reports an unreachable listing when the gh runner throws', async () => {
      const report = await checkSystematicWiring('o/r', {
        runGh: async () => {
          throw new Error('gh CLI not found')
        },
      })

      expect(report.listing).toEqual({kind: 'unreachable', reason: 'gh CLI not found'})
    })
  })

  describe('the agent ref', () => {
    const SHA = 'f69d2efdd346531825749faea71d2462c01ef263'

    it.each([
      // [uses ref as written, trailing comment, expected agentRef]
      ['v0.161.1', '', {pin: 'v0.161.1', version: 'v0.161.1'}],
      ['v0.161.1-rc.1', '', {pin: 'v0.161.1-rc.1', version: 'v0.161.1-rc.1'}],
      ['release/v0.161.1', '', {pin: 'release/v0.161.1'}],
      ['main', '', {pin: 'main'}],
      [SHA, ' # v0.161.1', {pin: SHA, version: 'v0.161.1'}],
      [SHA, ' # v0.161.1 (stale?)', {pin: SHA, version: 'v0.161.1'}],
      [SHA, ' # v0.161.1-rc.1', {pin: SHA, version: 'v0.161.1-rc.1'}],
      [SHA, ' # latest', {pin: SHA}],
      [SHA, '', {pin: SHA}],
    ])(
      'keeps the pin exactly as written and labels it only when it names a release: %s%s',
      async (pin, comment, expected) => {
        const content = DIRECT_WITH_INPUT.replace('fro-bot/agent@v0.161.1', `fro-bot/agent@${pin}${comment}`)
        const gh = createFakeGh({'.github/workflows/fro-bot.yaml': content})

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).agentRef).toEqual(expected)
      },
    )
  })

  describe('notes', () => {
    it('notes a tag pin older than the first release with the input', async () => {
      const content = DIRECT_WITH_INPUT.replace('fro-bot/agent@v0.161.1', 'fro-bot/agent@v0.35.0')
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).notes).toEqual([
        {kind: 'old-pin', pin: 'v0.35.0', version: 'v0.35.0', minimum: SYSTEMATIC_CONFIG_MIN_AGENT_VERSION},
      ])
    })

    it('reads the version of a SHA pin from its trailing comment', async () => {
      const content = DIRECT_WITH_INPUT.replace(
        'fro-bot/agent@v0.161.1',
        'fro-bot/agent@f69d2efdd346531825749faea71d2462c01ef263 # v0.30.4',
      )
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).notes).toEqual([
        {
          kind: 'old-pin',
          pin: 'f69d2efdd346531825749faea71d2462c01ef263',
          version: 'v0.30.4',
          minimum: SYSTEMATIC_CONFIG_MIN_AGENT_VERSION,
        },
      ])
    })

    it('does not note a current pin, the first release with the input, or a floating ref', async () => {
      for (const pin of ['v0.161.1', SYSTEMATIC_CONFIG_MIN_AGENT_VERSION, 'v0', 'main']) {
        const content = DIRECT_WITH_INPUT.replace('fro-bot/agent@v0.161.1', `fro-bot/agent@${pin}`)
        const gh = createFakeGh({'.github/workflows/fro-bot.yaml': content})

        const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

        expect(onlyStep(report).notes).toEqual([])
      }
    })

    it('flags an unlabelled SHA pin as unverified', async () => {
      const sha = 'f69d2efdd346531825749faea71d2462c01ef263'
      const content = DIRECT_WITH_INPUT.replace('fro-bot/agent@v0.161.1', `fro-bot/agent@${sha}`)
      const gh = createFakeGh({'.github/workflows/fro-bot.yaml': content})

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(onlyStep(report).notes).toEqual([{kind: 'pin-unverified', pin: sha}])
    })

    it('takes the pin note from the composite agent step', async () => {
      const oldComposite = COMPOSITE_ACTION.replace('# v0.161.1', '# v0.20.0')
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/actions/fro-bot-agent/action.yml': oldComposite,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      const step = onlyStep(report)
      expect(step.wiring).toEqual({state: 'wired'})
      expect(step.notes).toMatchObject([{kind: 'old-pin', version: 'v0.20.0'}])
    })

    it('flags a committed project config that sets profile, whichever path holds it', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': DIRECT_WITH_INPUT,
        '.opencode/systematic.jsonc': '{\n  // pick one\n  "profile": "mixed",\n}\n',
        '.systematic.json': '{"disabled_skills": ["a"]}',
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.repoNotes).toEqual([{kind: 'project-profile', path: '.opencode/systematic.jsonc'}])
      expect(describeSystematicNote(report.repoNotes[0] as never)).toContain('.opencode/systematic.jsonc')
    })

    it('flags a profile set in .opencode/systematic.json, the last project-config fallback', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': DIRECT_WITH_INPUT,
        '.opencode/systematic.json': '{"profile": "mixed"}',
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.repoNotes).toEqual([{kind: 'project-profile', path: '.opencode/systematic.json'}])
      expect(describeSystematicNote(report.repoNotes[0] as never)).toContain('.opencode/systematic.json')
    })

    it('flags an explicit null profile as its own note, and an absent key as nothing', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': DIRECT_WITH_INPUT,
        '.opencode/systematic.jsonc': '{\n  // base config on purpose\n  "profile": null,\n}\n',
        '.systematic.json': '{"disabled_skills": ["a"]}',
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.repoNotes).toEqual([{kind: 'project-profile-null', path: '.opencode/systematic.jsonc'}])
      const text = describeSystematicNote(report.repoNotes[0] as never)
      expect(text).toContain('.opencode/systematic.jsonc')
      expect(text).toContain('"profile": null')
      expect(text).toContain('disables the published profile')
    })

    it('reports no project note when no project config sets or nulls profile', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': DIRECT_WITH_INPUT,
        '.systematic.json': '{"disabled_skills": ["a"]}',
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.repoNotes).toEqual([])
    })

    it('notes a project config it cannot read instead of assuming it is absent', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': DIRECT_WITH_INPUT,
        '.systematic.jsonc': {error: 'gh: Server Error (HTTP 500)'},
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.repoNotes).toEqual([
        {kind: 'project-config-unreadable', path: '.systematic.jsonc', reason: 'gh: Server Error (HTTP 500)'},
      ])
    })
  })

  describe('scanning', () => {
    it('scans every .yml and .yaml workflow and skips other files', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': DIRECT_WITH_INPUT,
        '.github/workflows/review.yml': DIRECT_WITHOUT_INPUT,
        '.github/workflows/ci.yaml': NO_AGENT_WORKFLOW,
        '.github/workflows/README.md': '# not a workflow',
        '.github/workflows/nested/inner.yaml': DIRECT_WITHOUT_INPUT,
        '.github/actions/setup/action.yml': COMPOSITE_WITHOUT_AGENT,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh})

      expect(report.workflows.map(workflow => workflow.path)).toEqual([
        '.github/workflows/fro-bot.yaml',
        '.github/workflows/review.yml',
      ])
      expect(summarizeSystematicWiring(report)).toMatchObject({wired: 1, missing: 1})
    })

    it('reads every file at the requested ref and never writes', async () => {
      const gh = createFakeGh({
        '.github/workflows/fro-bot.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
      })

      const report = await checkSystematicWiring('o/r', {runGh: gh.runGh, ref: 'feature/x'})

      expect(report.ref).toBe('feature/x')
      expect(gh.calls.length).toBeGreaterThan(0)
      for (const args of gh.calls) {
        expect(args[0]).toBe('api')
        expect(args).not.toContain('--method')
        expect(args).not.toContain('-X')
        expect(args.at(-1)).toEndWith('?ref=feature%2Fx')
      }
    })

    it('fetches a shared composite once', async () => {
      const gh = createFakeGh({
        '.github/workflows/a.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/workflows/b.yaml': FRO_BOT_VIA_COMPOSITE,
        '.github/actions/fro-bot-agent/action.yml': COMPOSITE_ACTION,
      })

      await checkSystematicWiring('o/r', {runGh: gh.runGh})

      const compositeFetches = gh.calls.filter(args => args.at(-1)?.endsWith('fro-bot-agent/action.yml'))
      expect(compositeFetches).toHaveLength(1)
    })
  })
})

describe('projectConfigNullsProfile', () => {
  it('accepts an explicit null in JSONC', () => {
    expect(projectConfigNullsProfile('{\n  // base\n  "profile": null, /* y */\n}')).toBe(true)
  })

  it('is distinct from a string profile and an absent key', () => {
    expect(projectConfigNullsProfile('{"profile": "mixed"}')).toBe(false)
    expect(projectConfigNullsProfile('{"disabled_skills": []}')).toBe(false)
    expect(projectConfigSetsProfile('{"profile": null}')).toBe(false)
  })

  it('ignores a commented-out null, a nested null and a profile-looking string', () => {
    expect(projectConfigNullsProfile('{\n  // "profile": null\n}')).toBe(false)
    expect(projectConfigNullsProfile('{"agents": {"a": {"profile": null}}}')).toBe(false)
    expect(projectConfigNullsProfile(String.raw`{"note": "\"profile\": null"}`)).toBe(false)
  })
})

describe('projectConfigSetsProfile', () => {
  it('accepts JSONC with comments and trailing commas', () => {
    expect(projectConfigSetsProfile('{\n  // x\n  "profile": "mixed", /* y */\n}')).toBe(true)
  })

  it('ignores a commented-out profile, an empty profile and the profiles map', () => {
    expect(projectConfigSetsProfile('{\n  // "profile": "mixed"\n}')).toBe(false)
    expect(projectConfigSetsProfile('{"profile": ""}')).toBe(false)
    expect(projectConfigSetsProfile('{"profiles": {"mixed": {}}}')).toBe(false)
  })

  it('ignores a nested profile key', () => {
    expect(projectConfigSetsProfile('{"agents": {"a": {"profile": "x"}}}')).toBe(false)
  })

  it('does not treat a profile-looking string value as a key', () => {
    expect(projectConfigSetsProfile(String.raw`{"note": "\"profile\": \"x\""}`)).toBe(false)
  })
})

describe('credential check is unchanged', () => {
  it('gives the same analyzeFroBotWorkflow result with or without systematic-config', () => {
    expect(analyzeFroBotWorkflow(DIRECT_WITH_INPUT)).toEqual(analyzeFroBotWorkflow(DIRECT_WITHOUT_INPUT))
    expect(analyzeFroBotWorkflow(DIRECT_WITH_INPUT)).toEqual({kind: 'analyzed', stepsWithGaps: []})
  })

  it('still reports missing credential inputs per step', () => {
    expect(analyzeFroBotWorkflow(THREE_AGENT_STEPS)).toEqual({
      kind: 'analyzed',
      stepsWithGaps: [
        {stepOrdinal: 1, missingInputs: ['auth-json', 'opencode-config']},
        {stepOrdinal: 2, missingInputs: ['auth-json', 'opencode-config']},
        {stepOrdinal: 3, missingInputs: ['auth-json', 'opencode-config']},
      ],
    })
  })

  it('does not follow composite actions', () => {
    expect(analyzeFroBotWorkflow(FRO_BOT_VIA_COMPOSITE)).toEqual({kind: 'no-agent-step'})
  })
})
