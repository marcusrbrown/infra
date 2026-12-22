/* eslint-disable no-template-curly-in-string -- GitHub Actions expressions */
import type {FetchOutcome} from './setup-core/workflow-analyzer'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  createAgentReleaseResolver,
  formatUnifiedDiff,
  localDirFetcher,
  overlayFetcher,
  planSingleWorkflowEdits,
  SingleWorkflowEditRefusal,
  verifySingleWorkflowFiles,
  writeWorkflowEdits,
} from './single-workflow'

const SHA = '0123456789abcdef0123456789abcdef01234567'
const WORKFLOW = '.github/workflows/fro-bot.yaml'
const COMPOSITE = '.github/actions/fro-bot/action.yaml'

const DIRECT_BEFORE = `# Fro Bot workflow
name: Fro Bot
on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:

jobs:
  fro-bot:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA} # v6

      # Run the agent
      - name: Run Fro Bot
        uses: fro-bot/agent@${SHA} # v0.164.1
        with:
          github-token: \${{ secrets.FRO_BOT_PAT }}
          prompt: Do the daily thing
          isolate-agent: 'true'
`

const DIRECT_AFTER = `# Fro Bot workflow
name: Fro Bot
on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:

jobs:
  fro-bot:
    runs-on: ubuntu-latest
    concurrency:
      group: fro-bot-action-session-store
      cancel-in-progress: false
      queue: max
    steps:
      - uses: actions/checkout@${SHA} # v6

      # Run the agent
      - name: Run Fro Bot
        uses: fro-bot/agent@${SHA} # v0.164.1
        env:
          AWS_ACCESS_KEY_ID: \${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: \${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}
        with:
          github-token: \${{ secrets.FRO_BOT_PAT }}
          prompt: Do the daily thing
          isolate-agent: 'true'
          s3-backup: 'true'
          s3-bucket: \${{ vars.FRO_BOT_S3_BUCKET }}
          aws-region: \${{ vars.FRO_BOT_S3_REGION }}
          s3-prefix: \${{ vars.FRO_BOT_S3_PREFIX }}
          s3-expected-bucket-owner: \${{ vars.FRO_BOT_S3_EXPECTED_BUCKET_OWNER }}
          s3-sse-encryption: AES256
`

const COMPOSITE_WORKFLOW_BEFORE = `name: Fro Bot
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

const COMPOSITE_ACTION_BEFORE = `name: Fro Bot action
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

const COMPOSITE_WORKFLOW_AFTER = `name: Fro Bot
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
      - uses: actions/checkout@${SHA}
      - uses: ./.github/actions/fro-bot
        with:
          prompt: hello
          s3-backup: 'true'
          s3-bucket: \${{ vars.FRO_BOT_S3_BUCKET }}
          aws-region: \${{ vars.FRO_BOT_S3_REGION }}
          s3-prefix: \${{ vars.FRO_BOT_S3_PREFIX }}
          s3-expected-bucket-owner: \${{ vars.FRO_BOT_S3_EXPECTED_BUCKET_OWNER }}
          s3-sse-encryption: AES256
          s3-access-key-id: \${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}
          s3-secret-access-key: \${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}
`

const FORWARDED_INPUTS = [
  's3-backup',
  's3-bucket',
  'aws-region',
  's3-prefix',
  's3-expected-bucket-owner',
  's3-sse-encryption',
]
const KEY_INPUT_NAMES = ['s3-access-key-id', 's3-secret-access-key']

function compositeActionAfter(): string {
  const declare = (name: string, defaultValue: string): string =>
    `  ${name}:\n    description: Forwarded to fro-bot/agent (set by the calling workflow).\n    required: false\n    default: ${defaultValue}\n`
  const declared =
    FORWARDED_INPUTS.map(name => declare(name, name === 's3-backup' ? "'false'" : "''")).join('') +
    KEY_INPUT_NAMES.map(name => declare(name, "''")).join('')
  const forwarded = FORWARDED_INPUTS.map(name => `        ${name}: \${{ inputs.${name} }}\n`).join('')
  return COMPOSITE_ACTION_BEFORE.replace("    default: ''\nruns:", `    default: ''\n${declared}runs:`)
    .replace(
      `    - uses: fro-bot/agent@${SHA} # v0.164.1\n      with:\n`,
      `    - uses: fro-bot/agent@${
        SHA
      } # v0.164.1\n      env:\n        AWS_ACCESS_KEY_ID: \${{ inputs.s3-access-key-id }}\n        AWS_SECRET_ACCESS_KEY: \${{ inputs.s3-secret-access-key }}\n      with:\n`,
    )
    .replace("        isolate-agent: 'true'\n", `        isolate-agent: 'true'\n${forwarded}`)
}

const WRAPPER = '.github/actions/wrapper/action.yaml'

function wrapperAction(extraStep = ''): string {
  const declare = (name: string, defaultValue: string): string =>
    `  ${name}:\n    description: Forwarded.\n    required: false\n    default: ${defaultValue}\n`
  const inputs =
    FORWARDED_INPUTS.map(name => declare(name, name === 's3-backup' ? "'false'" : "''")).join('') +
    declare('key-a', "''") +
    declare('key-b', "''")
  const forwarded = FORWARDED_INPUTS.map(name => `        ${name}: \${{ inputs.${name} }}\n`).join('')
  return `name: Wrapper\ndescription: Wraps the agent\ninputs:\n  prompt:\n    description: Prompt\n    required: false\n    default: ''\n${inputs}runs:\n  using: composite\n  steps:\n${extraStep}    - uses: ./.github/actions/fro-bot\n      with:\n        prompt: \${{ inputs.prompt }}\n${forwarded}        s3-access-key-id: \${{ inputs.key-a }}\n        s3-secret-access-key: \${{ inputs.key-b }}\n`
}

function memoryFetcher(files: Record<string, string>): (path: string) => Promise<FetchOutcome> {
  return async path => {
    const content = files[path]
    return content === undefined ? {kind: 'missing'} : {kind: 'ok', content}
  }
}

async function applyEdits(files: Record<string, string>): Promise<Record<string, string>> {
  const edits = await planSingleWorkflowEdits(memoryFetcher(files), WORKFLOW)
  return {...files, ...Object.fromEntries(edits.map(edit => [edit.path, edit.after]))}
}

describe('verifySingleWorkflowFiles', () => {
  it('accepts a compliant direct workflow', async () => {
    expect(await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: DIRECT_AFTER}), WORKFLOW)).toEqual([])
  })

  it('accepts a compliant workflow that reaches the agent through a local composite', async () => {
    const files = {[WORKFLOW]: COMPOSITE_WORKFLOW_AFTER, [COMPOSITE]: compositeActionAfter()}
    expect(await verifySingleWorkflowFiles(memoryFetcher(files), WORKFLOW)).toEqual([])
  })

  it('reports a missing workflow and a workflow with no agent step', async () => {
    expect((await verifySingleWorkflowFiles(memoryFetcher({}), WORKFLOW)).join('\n')).toMatch(/missing/i)
    const none = 'on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo\n'
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: none}), WORKFLOW)).join('\n')).toMatch(
      /no fro-bot\/agent step/i,
    )
  })

  it('requires the exact session-store concurrency on the job', async () => {
    for (const mutate of [
      (text: string) => text.replace('      queue: max\n', ''),
      (text: string) => text.replace('queue: max', 'queue: single'),
      (text: string) => text.replace('cancel-in-progress: false', 'cancel-in-progress: true'),
      (text: string) => text.replace('group: fro-bot-action-session-store', 'group: other'),
      (text: string) => text.replace(/ {4}concurrency:\n(?: {6}.+\n)+/, ''),
    ]) {
      const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: mutate(DIRECT_AFTER)}), WORKFLOW)
      expect(violations.join('\n')).toMatch(/concurrency/i)
    }
  })

  it('refuses a workflow without isolate-agent', async () => {
    const text = DIRECT_AFTER.replace("          isolate-agent: 'true'\n", '')
    const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: text}), WORKFLOW)
    expect(violations.join('\n')).toMatch(/isolate-agent/)
    const off = DIRECT_AFTER.replace("isolate-agent: 'true'", "isolate-agent: 'false'")
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: off}), WORKFLOW)).join('\n')).toMatch(
      /isolate-agent/,
    )
  })

  it('requires each S3 input to map from its variable', async () => {
    const text = DIRECT_AFTER.replace('${{ vars.FRO_BOT_S3_BUCKET }}', 'hard-coded-bucket')
    const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: text}), WORKFLOW)
    expect(violations.join('\n')).toMatch(/s3-bucket.*FRO_BOT_S3_BUCKET/)
    const sse = DIRECT_AFTER.replace('s3-sse-encryption: AES256', 's3-sse-encryption: aws:kms')
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: sse}), WORKFLOW)).join('\n')).toMatch(
      /s3-sse-encryption/,
    )
  })

  it('requires a full commit SHA pin', async () => {
    const text = DIRECT_AFTER.replace(`fro-bot/agent@${SHA}`, 'fro-bot/agent@v0.164.1')
    const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: text}), WORKFLOW)
    expect(violations.join('\n')).toMatch(/40-hex|full commit SHA/i)
  })

  it('requires the credentials on the agent step and nowhere else', async () => {
    const missing = DIRECT_AFTER.replace(/ {8}env:\n(?: {10}.+\n)+/, '')
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: missing}), WORKFLOW)).join('\n')).toMatch(
      /AWS_ACCESS_KEY_ID/,
    )

    const jobLevel = DIRECT_AFTER.replace(
      '    runs-on: ubuntu-latest\n',
      '    runs-on: ubuntu-latest\n    env:\n      AWS_ACCESS_KEY_ID: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}\n',
    )
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: jobLevel}), WORKFLOW)).join('\n')).toMatch(
      /outside the one place/i,
    )

    const workflowLevel = DIRECT_AFTER.replace(
      'jobs:\n',
      'env:\n  AWS_SECRET_ACCESS_KEY: ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}\njobs:\n',
    )
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: workflowLevel}), WORKFLOW)).join('\n')).toMatch(
      /outside the one place/i,
    )

    const otherStep = DIRECT_AFTER.replace(
      '      - uses: actions/checkout',
      '      - run: echo ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}\n      - uses: actions/checkout',
    )
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: otherStep}), WORKFLOW)).join('\n')).toMatch(
      /outside the one place/i,
    )
  })

  it.each(['fro_bot_s3_secret_access_key', 'Fro_Bot_S3_Access_Key_Id'])(
    'refuses a differently cased key secret in another step: %s',
    async name => {
      const text = DIRECT_AFTER.replace(
        '      - uses: actions/checkout',
        `      - run: echo \${{ secrets.${name} }}\n      - uses: actions/checkout`,
      )
      expect(text).not.toBe(DIRECT_AFTER)
      const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: text}), WORKFLOW)
      expect(violations.join('\n')).toMatch(/outside the one place/i)
    },
  )

  describe('reusable workflow key secret declarations', () => {
    const KEY_SECRETS = ['FRO_BOT_S3_ACCESS_KEY_ID', 'FRO_BOT_S3_SECRET_ACCESS_KEY']

    /** Adds an `on.workflow_call` block; `block` is indented for a child of `workflow_call`. */
    const reusable = (workflow: string, block: string): string =>
      workflow.replace('  workflow_dispatch:\n', `  workflow_dispatch:\n  workflow_call:\n${block}`)
    const declare = (body: string, names: readonly string[] = KEY_SECRETS): string =>
      `    secrets:\n${names.map(name => `      ${name}:${body}\n`).join('')}`
    const verify = async (workflow: string): Promise<string> =>
      (await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: workflow}), WORKFLOW)).join('\n')

    it.each([
      [
        'description and required: false',
        '\n        description: Key for the S3 session store\n        required: false',
      ],
      ['description only', '\n        description: Key for the S3 session store'],
      ['required: false only', '\n        required: false'],
      ['an empty mapping', ' {}'],
      ['a null entry', ''],
    ])('accepts a declaration with %s', async (_label, body) => {
      expect(await verify(reusable(DIRECT_AFTER, declare(body)))).toBe('')
    })

    it('accepts declarations on a workflow that reaches the agent through a local composite', async () => {
      const files = {
        [WORKFLOW]: reusable(COMPOSITE_WORKFLOW_AFTER, declare('')),
        [COMPOSITE]: compositeActionAfter(),
      }
      expect(await verifySingleWorkflowFiles(memoryFetcher(files), WORKFLOW)).toEqual([])
    })

    it.each([
      ['required: true', declare('\n        required: true')],
      ['a non-boolean required', declare("\n        required: 'false'")],
      ['a null required', declare('\n        required:')],
      ['another key', declare('\n        required: false\n        type: string')],
      ['a default', declare('\n        default: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}')],
      ['a non-string description', declare('\n        description:\n          value: x')],
      ['a scalar entry', declare(' ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}')],
      ['AWS_ACCESS_KEY_ID', declare('', ['AWS_ACCESS_KEY_ID'])],
      ['AWS_SECRET_ACCESS_KEY', declare('', ['AWS_SECRET_ACCESS_KEY'])],
      ['AWS_SESSION_TOKEN', declare('\n        required: false', ['AWS_SESSION_TOKEN'])],
      [
        'an output carrying the value',
        `${declare('')}    outputs:\n      leaked:\n        value: \${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}\n`,
      ],
      [
        'an input carrying the value',
        `${declare('')}    inputs:\n      leaked:\n        type: string\n        default: \${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}\n`,
      ],
      ['an input named for a key secret', '    inputs:\n      FRO_BOT_S3_ACCESS_KEY_ID:\n        required: false\n'],
    ])('refuses %s under workflow_call', async (_label, block) => {
      expect(await verify(reusable(DIRECT_AFTER, block))).toMatch(/outside the one place/i)
    })

    it('still refuses a reference elsewhere in a file that declares the secrets', async () => {
      const text = reusable(DIRECT_AFTER, declare('')).replace(
        '      - uses: actions/checkout',
        '      - run: echo ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}\n      - uses: actions/checkout',
      )
      expect(await verify(text)).toMatch(/outside the one place/i)
    })

    it('still refuses the declarations block aliased to somewhere else', async () => {
      const text = reusable(DIRECT_AFTER, declare('').replace('secrets:', 'secrets: &keys')).replace(
        '    runs-on: ubuntu-latest\n',
        '    runs-on: ubuntu-latest\n    env: *keys\n',
      )
      expect(await verify(text)).toMatch(/outside the one place/i)
    })

    it('refuses the same block in a composite action file', async () => {
      const files = {
        [WORKFLOW]: COMPOSITE_WORKFLOW_AFTER,
        [COMPOSITE]: `${compositeActionAfter()}on:\n  workflow_call:\n${declare('')}`,
      }
      const violations = await verifySingleWorkflowFiles(memoryFetcher(files), WORKFLOW)
      expect(violations.join('\n')).toMatch(/action\.yaml references AWS credential names/)
    })
  })

  it('rejects S3 values hard-coded inside the composite', async () => {
    const hardCoded = compositeActionAfter().replace('s3-backup: ${{ inputs.s3-backup }}', "s3-backup: 'true'")
    const violations = await verifySingleWorkflowFiles(
      memoryFetcher({[WORKFLOW]: COMPOSITE_WORKFLOW_AFTER, [COMPOSITE]: hardCoded}),
      WORKFLOW,
    )
    expect(violations.join('\n')).toMatch(/s3-backup.*(?:forward|hard-coded)/i)
  })

  it('rejects composite inputs that default to a real value', async () => {
    const defaulted = compositeActionAfter().replace(
      /(s3-backup:\n {4}description:.*\n {4}required: false\n {4}default: )'false'/,
      "$1'true'",
    )
    expect(
      (
        await verifySingleWorkflowFiles(
          memoryFetcher({[WORKFLOW]: COMPOSITE_WORKFLOW_AFTER, [COMPOSITE]: defaulted}),
          WORKFLOW,
        )
      ).join('\n'),
    ).toMatch(/s3-backup.*default/i)

    const keyDefault = compositeActionAfter().replace(
      /(s3-access-key-id:\n {4}description:.*\n {4}required: false\n {4}default: )''/,
      "$1'AKIAREAL'",
    )
    expect(
      (
        await verifySingleWorkflowFiles(
          memoryFetcher({[WORKFLOW]: COMPOSITE_WORKFLOW_AFTER, [COMPOSITE]: keyDefault}),
          WORKFLOW,
        )
      ).join('\n'),
    ).toMatch(/s3-access-key-id.*default/i)
  })

  describe('composite key handling', () => {
    const verifyComposite = async (workflow: string, composite: string): Promise<string> =>
      (await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: workflow, [COMPOSITE]: composite}), WORKFLOW)).join(
        '\n',
      )

    it('requires the keys as composite inputs on the calling step', async () => {
      const missing = COMPOSITE_WORKFLOW_AFTER.replace(/ {10}s3-access-key-id:.*\n/, '')
      expect(await verifyComposite(missing, compositeActionAfter())).toMatch(/s3-access-key-id/)
      const wrong = COMPOSITE_WORKFLOW_AFTER.replace('secrets.FRO_BOT_S3_ACCESS_KEY_ID', 'secrets.OTHER')
      expect(await verifyComposite(wrong, compositeActionAfter())).toMatch(/FRO_BOT_S3_ACCESS_KEY_ID/)
    })

    it('refuses AWS env on the outer composite step', async () => {
      const outer = COMPOSITE_WORKFLOW_AFTER.replace(
        '        with:\n          prompt: hello',
        '        env:\n          AWS_ACCESS_KEY_ID: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}\n        with:\n          prompt: hello',
      )
      expect(await verifyComposite(outer, compositeActionAfter())).toMatch(/outside the one place/i)
    })

    it('refuses the keys in the env of any other inner step, or hard-coded in the composite', async () => {
      const otherStep = compositeActionAfter().replace(
        'runs:\n  using: composite\n  steps:\n',
        'runs:\n  using: composite\n  steps:\n    - run: ./notify.sh\n      env:\n        AWS_SECRET_ACCESS_KEY: ${{ inputs.s3-secret-access-key }}\n',
      )
      expect(await verifyComposite(COMPOSITE_WORKFLOW_AFTER, otherStep)).toMatch(/outside the one place/i)

      const notForwarded = compositeActionAfter().replace(
        'AWS_ACCESS_KEY_ID: ${{ inputs.s3-access-key-id }}',
        'AWS_ACCESS_KEY_ID: literal',
      )
      expect(await verifyComposite(COMPOSITE_WORKFLOW_AFTER, notForwarded)).toMatch(/hard-coded/)
    })

    it('refuses job-level and workflow-level credentials in a composite workflow', async () => {
      const jobLevel = COMPOSITE_WORKFLOW_AFTER.replace(
        '    runs-on: ubuntu-latest\n',
        '    runs-on: ubuntu-latest\n    env:\n      AWS_ACCESS_KEY_ID: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}\n',
      )
      expect(await verifyComposite(jobLevel, compositeActionAfter())).toMatch(/outside the one place/i)
    })

    describe('credential inputs inside a composite', () => {
      const leakingStep = (extra: string): string =>
        compositeActionAfter().replace(
          'runs:\n  using: composite\n  steps:\n',
          `runs:\n  using: composite\n  steps:\n    - name: sibling\n${extra}`,
        )

      it.each([
        ['a sibling run script', "      run: echo '${{ inputs.s3-secret-access-key }}'\n"],
        ['a sibling step env', '      env:\n        X: ${{ inputs.s3-access-key-id }}\n      run: ./x.sh\n'],
        [
          'a sibling step with:',
          '      uses: someone/else@v1\n      with:\n        token: ${{ inputs.s3-secret-access-key }}\n',
        ],
        ['the bracket form with single quotes', "      run: echo '${{ inputs['s3-secret-access-key'] }}'\n"],
        ['the bracket form with double quotes and spaces', '      run: echo ${{   inputs[ "s3-access-key-id" ]   }}\n'],
        ['a differently cased key', '      run: echo ${{ inputs.S3-Secret-Access-Key }}\n'],
        ['toJSON(inputs)', '      run: echo ${{ toJSON(inputs) }}\n'],
        ['a bare inputs reference', "      run: echo ${{ format('{0}', inputs) }}\n"],
        ['a dynamic inputs index', "      run: echo ${{ inputs[format('s3-{0}', 'secret-access-key')] }}\n"],
        ['an if condition', "      if: inputs.s3-access-key-id != ''\n      run: ./x.sh\n"],
      ])('refuses %s in a sibling step', async (_name, step) => {
        const violations = await verifyComposite(COMPOSITE_WORKFLOW_AFTER, leakingStep(step))
        expect(violations).toMatch(/credential input/i)
        expect(violations).toContain(COMPOSITE)
      })

      it('refuses a second reference inside the agent step itself, but accepts the one env mapping', async () => {
        const extra = compositeActionAfter().replace(
          "        isolate-agent: 'true'\n",
          "        isolate-agent: 'true'\n        prompt-extra: ${{ inputs.s3-secret-access-key }}\n",
        )
        expect(await verifyComposite(COMPOSITE_WORKFLOW_AFTER, extra)).toMatch(/credential input/i)
        expect(await verifyComposite(COMPOSITE_WORKFLOW_AFTER, compositeActionAfter())).toBe('')
      })

      it('allows references to unrelated inputs and does not flag other inputs.* uses', async () => {
        const benign = leakingStep("      run: echo '${{ inputs.prompt }} ${{ github.event.inputs.note }}'\n")
        expect(await verifyComposite(COMPOSITE_WORKFLOW_AFTER, benign)).toBe('')
      })
    })

    describe('renamed credential inputs through a nested composite', () => {
      const nestedWorkflow = COMPOSITE_WORKFLOW_AFTER.replace('./.github/actions/fro-bot', './.github/actions/wrapper')
        .replace('s3-access-key-id:', 'key-a:')
        .replace('s3-secret-access-key:', 'key-b:')

      const verifyNested = async (wrapper: string, inner: string): Promise<string> =>
        (
          await verifySingleWorkflowFiles(
            memoryFetcher({[WORKFLOW]: nestedWorkflow, [WRAPPER]: wrapper, [COMPOSITE]: inner}),
            WORKFLOW,
          )
        ).join('\n')

      it('accepts the valid nested shape with renamed inputs', async () => {
        expect(await verifyNested(wrapperAction(), compositeActionAfter())).toBe('')
      })

      it('refuses a leak of the renamed input in the outer composite', async () => {
        const leaky = wrapperAction("    - run: echo '${{ inputs.key-a }}'\n")
        const violations = await verifyNested(leaky, compositeActionAfter())
        expect(violations).toMatch(/credential input/i)
        expect(violations).toContain(WRAPPER)
      })

      it('refuses a leak of the inner name in the inner composite and toJSON(inputs) in the wrapper', async () => {
        const inner = compositeActionAfter().replace(
          'runs:\n  using: composite\n  steps:\n',
          "runs:\n  using: composite\n  steps:\n    - run: echo '${{ inputs.s3-access-key-id }}'\n",
        )
        const innerViolations = await verifyNested(wrapperAction(), inner)
        expect(innerViolations).toMatch(/credential input/i)
        expect(innerViolations).toContain(COMPOSITE)

        const wrapperViolations = await verifyNested(
          wrapperAction('    - run: echo ${{ toJSON(inputs) }}\n'),
          compositeActionAfter(),
        )
        expect(wrapperViolations).toMatch(/credential input/i)
        expect(wrapperViolations).toContain(WRAPPER)
      })
    })

    describe('where the composite comes from', () => {
      const CHECKOUT = `      - uses: actions/checkout@${SHA}\n`
      const withCheckout = (extra: string): string =>
        COMPOSITE_WORKFLOW_AFTER.replace(CHECKOUT, `${CHECKOUT}        with:\n${extra}`)
      const verifyWith = async (workflow: string, repo?: string): Promise<string> =>
        (
          await verifySingleWorkflowFiles(
            memoryFetcher({[WORKFLOW]: workflow, [COMPOSITE]: compositeActionAfter()}),
            WORKFLOW,
            repo === undefined ? {} : {repo},
          )
        ).join('\n')

      it('accepts a default checkout, and repository: ${{ github.repository }}', async () => {
        expect(await verifyWith(COMPOSITE_WORKFLOW_AFTER, 'owner/repo')).toBe('')
        expect(await verifyWith(withCheckout('          repository: ${{ github.repository }}\n'), 'owner/repo')).toBe(
          '',
        )
        expect(await verifyWith(withCheckout('          repository: ${{  github.repository  }}\n'))).toBe('')
      })

      it('accepts a literal repository equal to the target, case-insensitively, and nothing else without --repo', async () => {
        const same = withCheckout('          repository: Owner/Repo\n')
        expect(await verifyWith(same, 'owner/repo')).toBe('')
        expect(await verifyWith(same)).toMatch(/checkout/i)
      })

      it('refuses a checkout of another repository before the composite', async () => {
        const violations = await verifyWith(withCheckout('          repository: evil/repo\n'), 'owner/repo')
        expect(violations).toMatch(/checkout.*repository/i)
        expect(violations).toContain('evil/repo')
      })

      it('refuses a checkout with path: set, whatever its value', async () => {
        for (const value of ['sub', '.', "''"]) {
          expect(await verifyWith(withCheckout(`          path: ${value}\n`), 'owner/repo')).toMatch(/path/i)
        }
      })

      it('refuses when no checkout runs before the composite', async () => {
        const none = COMPOSITE_WORKFLOW_AFTER.replace(CHECKOUT, '')
        expect(await verifyWith(none, 'owner/repo')).toMatch(/no actions\/checkout step before/i)
      })

      it('does not constrain a direct workflow, which has no local composite', async () => {
        expect(
          await verifySingleWorkflowFiles(
            memoryFetcher({[WORKFLOW]: DIRECT_AFTER.replace(/ {6}- uses: actions\/checkout.*\n/, '')}),
            WORKFLOW,
            {repo: 'owner/repo'},
          ),
        ).toEqual([])
      })

      it('puts no restriction on ref', async () => {
        expect(await verifyWith(withCheckout('          ref: refs/pull/1/merge\n'), 'owner/repo')).toBe('')
      })
    })

    it('never accepts isolate-agent forwarded from a caller input', async () => {
      const forwarded = compositeActionAfter().replace(
        "isolate-agent: 'true'",
        'isolate-agent: ${{ inputs.isolate-agent }}',
      )
      expect(await verifyComposite(COMPOSITE_WORKFLOW_AFTER, forwarded)).toMatch(/isolate-agent.*literal/i)
    })
  })

  it('reports an unreadable composite instead of passing', async () => {
    const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: COMPOSITE_WORKFLOW_AFTER}), WORKFLOW)
    expect(violations.join('\n')).toMatch(/\.github\/actions\/fro-bot/)
  })

  it('requires exactly one job that runs the agent', async () => {
    const two = `${DIRECT_AFTER}  second:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: fro-bot/agent@${SHA}\n`
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: two}), WORKFLOW)).join('\n')).toMatch(
      /exactly one job/i,
    )
  })
})

describe('agent release resolution', () => {
  const tag = (name: string, sha: string) => ({name, commit: {sha}})
  const ghWith =
    (pages: unknown[][], calls: string[] = []) =>
    async (args: string[]) => {
      calls.push(args.join(' '))
      const page = Number(/&page=(\d+)/.exec(args.at(-1) ?? '')?.[1] ?? '1')
      return {stdout: JSON.stringify(pages[page - 1] ?? []), stderr: '', exitCode: 0}
    }

  it('resolves a SHA to the highest plain release tag across pages and ignores moving and pre-release tags', async () => {
    const calls: string[] = []
    const resolve = createAgentReleaseResolver(
      ghWith(
        [
          [tag('v0', SHA), tag('v0.163.0', 'other')],
          [tag('v0.164.1', SHA), tag('v0.165.0-rc.1', SHA)],
        ],
        calls,
      ),
    )
    expect(await resolve(SHA)).toEqual({version: 'v0.164.1'})
    await resolve(SHA)
    expect(calls.filter(call => call.endsWith('&page=1'))).toHaveLength(1)
    expect(calls[0]).toContain('/repos/fro-bot/agent/tags')
  })

  it('explains an unreleased SHA and a failed lookup', async () => {
    const unreleased = createAgentReleaseResolver(ghWith([[tag('v0', SHA)]]))
    expect(await unreleased(SHA)).toMatchObject({problem: expect.stringMatching(/not a published vX\.Y\.Z release/)})
    const failing = createAgentReleaseResolver(async () => ({stdout: '', stderr: 'HTTP 502', exitCode: 1}))
    expect(await failing(SHA)).toMatchObject({problem: expect.stringMatching(/HTTP 502/)})
  })

  it('refuses a pin older than the audited release, naming the version found', async () => {
    const older = createAgentReleaseResolver(ghWith([[tag('v0.163.9', SHA)]]))
    const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: DIRECT_AFTER}), WORKFLOW, {
      resolveAgentRelease: older,
    })
    expect(violations.join('\n')).toMatch(/v0\.163\.9.*v0\.164\.1/)
    const current = createAgentReleaseResolver(ghWith([[tag('v0.164.1', SHA)]]))
    expect(
      await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: DIRECT_AFTER}), WORKFLOW, {
        resolveAgentRelease: current,
      }),
    ).toEqual([])
    const newer = createAgentReleaseResolver(ghWith([[tag('v0.170.0', SHA)]]))
    expect(
      await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: DIRECT_AFTER}), WORKFLOW, {
        resolveAgentRelease: newer,
      }),
    ).toEqual([])
  })

  it('refuses an unresolvable pin', async () => {
    const none = createAgentReleaseResolver(ghWith([[]]))
    const violations = await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: DIRECT_AFTER}), WORKFLOW, {
      resolveAgentRelease: none,
    })
    expect(violations.join('\n')).toMatch(/not a published/)
  })
})

describe('planSingleWorkflowEdits', () => {
  it('adds concurrency, env and inputs to a direct workflow, preserving comments and blank lines', async () => {
    const edits = await planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: DIRECT_BEFORE}), WORKFLOW)
    expect(edits).toHaveLength(1)
    expect(edits[0]?.path).toBe(WORKFLOW)
    expect(edits[0]?.after).toBe(DIRECT_AFTER)
    expect(await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: edits[0]?.after ?? ''}), WORKFLOW)).toEqual([])
  })

  it('is a no-op on an already compliant workflow', async () => {
    expect(await planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: DIRECT_AFTER}), WORKFLOW)).toEqual([])
  })

  it('edits both the workflow and the composite action', async () => {
    const files = {[WORKFLOW]: COMPOSITE_WORKFLOW_BEFORE, [COMPOSITE]: COMPOSITE_ACTION_BEFORE}
    const edits = await planSingleWorkflowEdits(memoryFetcher(files), WORKFLOW)
    expect(edits.map(edit => edit.path).toSorted()).toEqual([COMPOSITE, WORKFLOW].toSorted())
    const after = Object.fromEntries(edits.map(edit => [edit.path, edit.after]))
    expect(after[WORKFLOW]).toBe(COMPOSITE_WORKFLOW_AFTER)
    expect(after[COMPOSITE]).toBe(compositeActionAfter())
    expect(await verifySingleWorkflowFiles(memoryFetcher({...files, ...after}), WORKFLOW)).toEqual([])
  })

  it('is idempotent', async () => {
    const once = await applyEdits({[WORKFLOW]: COMPOSITE_WORKFLOW_BEFORE, [COMPOSITE]: COMPOSITE_ACTION_BEFORE})
    expect(await planSingleWorkflowEdits(memoryFetcher(once), WORKFLOW)).toEqual([])
  })

  it('refuses to overwrite a different job concurrency', async () => {
    const withConcurrency = DIRECT_BEFORE.replace(
      '    runs-on: ubuntu-latest\n',
      '    runs-on: ubuntu-latest\n    concurrency:\n      group: mine\n',
    )
    await expect(planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: withConcurrency}), WORKFLOW)).rejects.toThrow(
      SingleWorkflowEditRefusal,
    )
  })

  it('refuses to add or rewrite isolate-agent', async () => {
    const without = DIRECT_BEFORE.replace("          isolate-agent: 'true'\n", '')
    await expect(planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: without}), WORKFLOW)).rejects.toThrow(
      /isolate-agent.*never adds or rewrites/is,
    )
    const off = DIRECT_BEFORE.replace("isolate-agent: 'true'", "isolate-agent: 'false'")
    await expect(planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: off}), WORKFLOW)).rejects.toThrow(/isolate-agent/)
  })

  it('does not un-isolate a composite shared with another workflow', async () => {
    const forwardedComposite = COMPOSITE_ACTION_BEFORE.replace(
      "isolate-agent: 'true'",
      'isolate-agent: ${{ inputs.isolate-agent }}',
    )
    const files = {[WORKFLOW]: COMPOSITE_WORKFLOW_BEFORE, [COMPOSITE]: forwardedComposite}
    await expect(planSingleWorkflowEdits(memoryFetcher(files), WORKFLOW)).rejects.toThrow(/isolate-agent/)

    // With the literal in the composite, editing this workflow leaves every other caller isolated and S3-free.
    const isolated = {[WORKFLOW]: COMPOSITE_WORKFLOW_BEFORE, [COMPOSITE]: COMPOSITE_ACTION_BEFORE}
    const edited = await applyEdits(isolated)
    expect(edited[COMPOSITE]).toContain("isolate-agent: 'true'")
    expect(edited[COMPOSITE]).not.toContain('inputs.isolate-agent')
    expect(edited[COMPOSITE]).toMatch(/s3-backup:\n {4}description:.*\n {4}required: false\n {4}default: 'false'/)
    const other = `name: Other\non: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: ./.github/actions/fro-bot\n        with:\n          prompt: hi\n`
    const otherFiles = {'.github/workflows/other.yaml': other, [COMPOSITE]: edited[COMPOSITE] ?? ''}
    const otherViolations = await verifySingleWorkflowFiles(memoryFetcher(otherFiles), '.github/workflows/other.yaml')
    expect(otherViolations.join('\n')).not.toMatch(/isolate-agent/)
  })

  it('refuses AWS env on the outer composite step instead of keeping it', async () => {
    const outer = COMPOSITE_WORKFLOW_BEFORE.replace(
      '        with:\n          prompt: hello',
      '        env:\n          AWS_ACCESS_KEY_ID: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}\n        with:\n          prompt: hello',
    )
    await expect(
      planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: outer, [COMPOSITE]: COMPOSITE_ACTION_BEFORE}), WORKFLOW),
    ).rejects.toThrow(/every step inside it/i)
  })

  it('refuses to overwrite a different AWS credential env on the agent step', async () => {
    const withEnv = DIRECT_BEFORE.replace(
      '        with:\n',
      '        env:\n          AWS_ACCESS_KEY_ID: ${{ secrets.OTHER }}\n        with:\n',
    )
    await expect(planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: withEnv}), WORKFLOW)).rejects.toThrow(
      /AWS_ACCESS_KEY_ID/,
    )
  })

  it('refuses a workflow with no agent step and an unreadable composite', async () => {
    await expect(
      planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: 'on: push\njobs: {}\n'}), WORKFLOW),
    ).rejects.toThrow(/no fro-bot\/agent step/i)
    await expect(
      planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: COMPOSITE_WORKFLOW_BEFORE}), WORKFLOW),
    ).rejects.toThrow(/\.github\/actions\/fro-bot/)
  })
})

describe('unified diff and local files', () => {
  it('formats a unified diff with a/ b/ headers and only the changed hunks', async () => {
    const edits = await planSingleWorkflowEdits(memoryFetcher({[WORKFLOW]: DIRECT_BEFORE}), WORKFLOW)
    const diff = formatUnifiedDiff(edits)
    expect(diff).toContain(`--- a/${WORKFLOW}`)
    expect(diff).toContain(`+++ b/${WORKFLOW}`)
    expect(diff).toContain('+    concurrency:')
    expect(diff).toContain('+          s3-backup:')
    expect(diff).not.toContain('-name: Fro Bot')
    expect(formatUnifiedDiff([])).toBe('')
  })

  describe('with a checkout directory', () => {
    let dir: string
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'single-workflow-'))
    })
    afterEach(async () => {
      await rm(dir, {recursive: true, force: true})
    })

    it('reads local files, writes edits, and verifies the result from disk', async () => {
      const files = {[WORKFLOW]: COMPOSITE_WORKFLOW_BEFORE, [COMPOSITE]: COMPOSITE_ACTION_BEFORE}
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), {recursive: true})
        await writeFile(join(dir, path), content)
      }
      const fetcher = localDirFetcher(dir)
      const edits = await planSingleWorkflowEdits(fetcher, WORKFLOW)
      await writeWorkflowEdits(dir, edits)
      expect(await readFile(join(dir, WORKFLOW), 'utf8')).toBe(COMPOSITE_WORKFLOW_AFTER)
      expect(await verifySingleWorkflowFiles(localDirFetcher(dir), WORKFLOW)).toEqual([])
    })

    it('writes nothing when any file changed since the plan was made', async () => {
      const files = {[WORKFLOW]: COMPOSITE_WORKFLOW_BEFORE, [COMPOSITE]: COMPOSITE_ACTION_BEFORE}
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), {recursive: true})
        await writeFile(join(dir, path), content)
      }
      const edits = await planSingleWorkflowEdits(localDirFetcher(dir), WORKFLOW)
      expect(edits).toHaveLength(2)

      const concurrent = `${COMPOSITE_ACTION_BEFORE}# edited by someone else\n`
      await writeFile(join(dir, COMPOSITE), concurrent)

      await expect(writeWorkflowEdits(dir, edits)).rejects.toThrow(/changed since the plan.*regenerate the plan/is)
      expect(await readFile(join(dir, WORKFLOW), 'utf8')).toBe(COMPOSITE_WORKFLOW_BEFORE)
      expect(await readFile(join(dir, COMPOSITE), 'utf8')).toBe(concurrent)
    })

    it('refuses to write over a file that disappeared since the plan', async () => {
      await mkdir(dirname(join(dir, WORKFLOW)), {recursive: true})
      await writeFile(join(dir, WORKFLOW), DIRECT_BEFORE)
      const edits = await planSingleWorkflowEdits(localDirFetcher(dir), WORKFLOW)
      await rm(join(dir, WORKFLOW))
      await expect(writeWorkflowEdits(dir, edits)).rejects.toThrow(/regenerate the plan/i)
    })

    describe('symlinks', () => {
      let outside: string
      beforeEach(async () => {
        outside = await mkdtemp(join(tmpdir(), 'single-workflow-outside-'))
      })
      afterEach(async () => {
        await rm(outside, {recursive: true, force: true})
      })

      const edit = (path: string, before: string) => ({path, before, after: `${before}# changed\n`})

      it('refuses a symlinked workflow file for reads and writes, leaving the target untouched', async () => {
        const external = join(outside, 'real.yaml')
        await writeFile(external, DIRECT_BEFORE)
        await mkdir(dirname(join(dir, WORKFLOW)), {recursive: true})
        await symlink(external, join(dir, WORKFLOW))

        expect((await localDirFetcher(dir)(WORKFLOW)).kind).toBe('unreachable')
        await expect(planSingleWorkflowEdits(localDirFetcher(dir), WORKFLOW)).rejects.toThrow(/symlink/i)
        await expect(writeWorkflowEdits(dir, [edit(WORKFLOW, DIRECT_BEFORE)])).rejects.toThrow(/symlink/i)
        expect(await readFile(external, 'utf8')).toBe(DIRECT_BEFORE)
      })

      it('refuses a symlinked parent directory that points outside the checkout', async () => {
        await mkdir(join(outside, 'workflows'), {recursive: true})
        const external = join(outside, 'workflows', 'fro-bot.yaml')
        await writeFile(external, DIRECT_BEFORE)
        await symlink(outside, join(dir, '.github'))

        const outcome = await localDirFetcher(dir)(WORKFLOW)
        expect(outcome.kind).toBe('unreachable')
        await expect(writeWorkflowEdits(dir, [edit(WORKFLOW, DIRECT_BEFORE)])).rejects.toThrow(/symlink/i)
        expect(await readFile(external, 'utf8')).toBe(DIRECT_BEFORE)
      })

      it('validates every target before the first write, so a symlinked composite stops the whole batch', async () => {
        const external = join(outside, 'action.yaml')
        await writeFile(external, COMPOSITE_ACTION_BEFORE)
        await mkdir(dirname(join(dir, WORKFLOW)), {recursive: true})
        await writeFile(join(dir, WORKFLOW), COMPOSITE_WORKFLOW_BEFORE)
        await mkdir(dirname(join(dir, COMPOSITE)), {recursive: true})
        await symlink(external, join(dir, COMPOSITE))

        await expect(
          writeWorkflowEdits(dir, [
            edit(WORKFLOW, COMPOSITE_WORKFLOW_BEFORE),
            edit(COMPOSITE, COMPOSITE_ACTION_BEFORE),
          ]),
        ).rejects.toThrow(/symlink/i)
        expect(await readFile(join(dir, WORKFLOW), 'utf8')).toBe(COMPOSITE_WORKFLOW_BEFORE)
        expect(await readFile(external, 'utf8')).toBe(COMPOSITE_ACTION_BEFORE)
      })

      it('still works when the checkout root itself is reached through a symlink', async () => {
        const link = join(outside, 'checkout-link')
        await symlink(dir, link)
        await mkdir(dirname(join(dir, WORKFLOW)), {recursive: true})
        await writeFile(join(dir, WORKFLOW), DIRECT_BEFORE)
        const edits = await planSingleWorkflowEdits(localDirFetcher(link), WORKFLOW)
        await writeWorkflowEdits(link, edits)
        expect(await readFile(join(dir, WORKFLOW), 'utf8')).toBe(DIRECT_AFTER)
      })
    })

    it('reports missing files and refuses paths that leave the checkout', async () => {
      const fetcher = localDirFetcher(dir)
      expect(await fetcher('nope.yaml')).toEqual({kind: 'missing'})
      expect((await fetcher('../outside.yaml')).kind).toBe('unreachable')
      await expect(writeWorkflowEdits(dir, [{path: '../escape.yaml', before: '', after: 'x'}])).rejects.toThrow(
        /outside/i,
      )
    })
  })

  it('overlays planned edits so plan mode can verify without writing', async () => {
    const files = {[WORKFLOW]: DIRECT_BEFORE}
    const edits = await planSingleWorkflowEdits(memoryFetcher(files), WORKFLOW)
    const overlay = overlayFetcher(memoryFetcher(files), edits)
    expect(await verifySingleWorkflowFiles(overlay, WORKFLOW)).toEqual([])
    expect(await verifySingleWorkflowFiles(memoryFetcher(files), WORKFLOW)).not.toEqual([])
  })
})

describe("this repository's own .github/workflows/fro-bot.yaml", () => {
  const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..', '..')

  // Read unmodified: any full-SHA fro-bot/agent pin passes, so a Renovate bump needs no test or code edit. The
  // release lookup is left out here (it needs `gh`); the conventions tests pin the agent step.
  it('passes the single-workflow verifier with no edit left to plan', async () => {
    const fetcher = localDirFetcher(REPO_ROOT)

    expect(await verifySingleWorkflowFiles(fetcher, WORKFLOW, {repo: 'marcusrbrown/infra'})).toEqual([])
    expect(await planSingleWorkflowEdits(fetcher, WORKFLOW)).toEqual([])
  })
})
