/* eslint-disable no-template-curly-in-string -- GitHub Actions expressions */
import type {FetchOutcome} from './setup-core/workflow-analyzer'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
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
          s3-backup: 'true'
          s3-bucket: \${{ vars.FRO_BOT_S3_BUCKET }}
          aws-region: \${{ vars.FRO_BOT_S3_REGION }}
          s3-prefix: \${{ vars.FRO_BOT_S3_PREFIX }}
          s3-expected-bucket-owner: \${{ vars.FRO_BOT_S3_EXPECTED_BUCKET_OWNER }}
          s3-sse-encryption: AES256
          isolate-agent: 'true'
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
        env:
          AWS_ACCESS_KEY_ID: \${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: \${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}
        with:
          prompt: hello
          s3-backup: 'true'
          s3-bucket: \${{ vars.FRO_BOT_S3_BUCKET }}
          aws-region: \${{ vars.FRO_BOT_S3_REGION }}
          s3-prefix: \${{ vars.FRO_BOT_S3_PREFIX }}
          s3-expected-bucket-owner: \${{ vars.FRO_BOT_S3_EXPECTED_BUCKET_OWNER }}
          s3-sse-encryption: AES256
          isolate-agent: 'true'
`

function compositeActionAfter(): string {
  const inputs = [
    's3-backup',
    's3-bucket',
    'aws-region',
    's3-prefix',
    's3-expected-bucket-owner',
    's3-sse-encryption',
    'isolate-agent',
  ]
  const declared = inputs
    .map(name => {
      const defaultValue = name === 's3-backup' || name === 'isolate-agent' ? "'false'" : "''"
      return `  ${name}:\n    description: Forwarded to fro-bot/agent (set by the calling workflow).\n    required: false\n    default: ${defaultValue}\n`
    })
    .join('')
  const forwarded = inputs.map(name => `        ${name}: \${{ inputs.${name} }}\n`).join('')
  return COMPOSITE_ACTION_BEFORE.replace("    default: ''\nruns:", `    default: ''\n${declared}runs:`).replace(
    '        prompt: ${{ inputs.prompt }}\n',
    `        prompt: \${{ inputs.prompt }}\n${forwarded}`,
  )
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
      /job-level|outside the agent step/i,
    )

    const workflowLevel = DIRECT_AFTER.replace(
      'jobs:\n',
      'env:\n  AWS_SECRET_ACCESS_KEY: ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}\njobs:\n',
    )
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: workflowLevel}), WORKFLOW)).join('\n')).toMatch(
      /workflow-level|outside the agent step/i,
    )

    const otherStep = DIRECT_AFTER.replace(
      '      - uses: actions/checkout',
      '      - run: echo ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}\n      - uses: actions/checkout',
    )
    expect((await verifySingleWorkflowFiles(memoryFetcher({[WORKFLOW]: otherStep}), WORKFLOW)).join('\n')).toMatch(
      /outside the agent step/i,
    )
  })

  it('rejects S3 values hard-coded inside the composite', async () => {
    const hardCoded = compositeActionAfter().replace('s3-backup: ${{ inputs.s3-backup }}', "s3-backup: 'true'")
    const violations = await verifySingleWorkflowFiles(
      memoryFetcher({[WORKFLOW]: COMPOSITE_WORKFLOW_AFTER, [COMPOSITE]: hardCoded}),
      WORKFLOW,
    )
    expect(violations.join('\n')).toMatch(/s3-backup.*(?:forward|hard-coded)/i)
  })

  it('rejects composite inputs that default to the real value', async () => {
    const defaulted = compositeActionAfter().replace(
      /(isolate-agent:\n {4}description:.*\n {4}required: false\n {4}default: )'false'/,
      "$1'true'",
    )
    const violations = await verifySingleWorkflowFiles(
      memoryFetcher({[WORKFLOW]: COMPOSITE_WORKFLOW_AFTER, [COMPOSITE]: defaulted}),
      WORKFLOW,
    )
    expect(violations.join('\n')).toMatch(/isolate-agent.*default/i)
  })

  it('requires the credentials on the workflow step that calls the composite', async () => {
    const noEnv = COMPOSITE_WORKFLOW_AFTER.replace(/ {8}env:\n(?: {10}.+\n)+/, '')
    const violations = await verifySingleWorkflowFiles(
      memoryFetcher({[WORKFLOW]: noEnv, [COMPOSITE]: compositeActionAfter()}),
      WORKFLOW,
    )
    expect(violations.join('\n')).toMatch(/AWS_ACCESS_KEY_ID/)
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
    expect(diff).toContain("+          isolate-agent: 'true'")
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
