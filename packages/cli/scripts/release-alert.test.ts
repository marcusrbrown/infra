/// <reference types="bun" />

import type {FetchLike} from './deploy-gate-notify'
import {describe, expect, it} from 'bun:test'
import {buildDiscordContent, releaseRunUrl, runNotifyStep} from './release-alert'

const WEBHOOK = 'https://discord.example/api/webhooks/1234567890/SECRET-token_value'
const REPO = 'marcusrbrown/infra'
const ALERT_RUN_URL = `https://github.com/${REPO}/actions/runs/9876543210`
const RELEASE_RUN_URL = `https://github.com/${REPO}/actions/runs/1111111111`

function baseEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    GITHUB_REPOSITORY: REPO,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '9876543210',
    GITHUB_WORKFLOW: 'Release Alert',
    GITHUB_EVENT_NAME: 'workflow_run',
    ALERT_NOTIFY: 'created',
    ALERT_ISSUE_NUMBER: '1209',
    ALERT_RELEASE_RUN_URL: RELEASE_RUN_URL,
    CLIPROXY_AUTH_MONITOR_DISCORD_WEBHOOK: WEBHOOK,
    ...overrides,
  }
}

async function notify(overrides: Record<string, string | undefined> = {}, status = 204) {
  const calls: {url: string; body: string}[] = []
  const logs: string[] = []
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push({url: String(input), body: String(init?.body ?? '')})
    return new Response(null, {status})
  }
  const summary = await runNotifyStep(baseEnv(overrides), {
    fetch: fetchImpl,
    sleep: async () => {},
    log: line => logs.push(line),
    appendSummary: line => logs.push(line),
    timeoutMs: 20,
  })
  return {calls, logs, summary}
}

describe('release alert Discord step', () => {
  it('posts one message on the create transition, with mentions off and embeds suppressed', async () => {
    const run = await notify()

    expect(run.calls).toHaveLength(1)
    expect(run.calls[0]?.url).toBe(WEBHOOK)
    const payload = JSON.parse(run.calls[0]?.body ?? '{}') as Record<string, unknown>
    expect(payload.allowed_mentions).toEqual({parse: []})
    expect(payload.flags).toBe(4)
    expect(payload.content).toBe(
      [
        '**Release workflow failed**',
        'The CLI release did not publish. Check the run before the next merge to main.',
        'Workflow: Release Alert',
        `Failed run: ${RELEASE_RUN_URL}`,
        `Alert run: ${ALERT_RUN_URL}`,
        `Issue: https://github.com/${REPO}/issues/1209`,
      ].join('\n'),
    )
    expect(run.summary.outcome).toBe('sent')
  })

  it('never posts a recovery or an unknown transition: the alert has no recovery path', async () => {
    for (const value of ['recovered', 'none', '', 'everyone', undefined]) {
      const run = await notify({ALERT_NOTIFY: value})
      expect(run.calls).toEqual([])
      expect(run.summary.outcome).toBe('skipped')
    }
  })

  it('marks a synthetic validation and leaves out the failed-run link', async () => {
    const run = await notify({GITHUB_EVENT_NAME: 'workflow_dispatch', ALERT_RELEASE_RUN_URL: ''})

    const content = (JSON.parse(run.calls[0]?.body ?? '{}') as {content: string}).content
    expect(content.startsWith('**[SYNTHETIC] Release workflow failure**')).toBe(true)
    expect(content).toContain('no release ran and nothing is wrong')
    expect(content).not.toContain('Failed run:')
  })

  it('uses the failed-run link only when it is exactly one of this repository run URLs', () => {
    const env = baseEnv()
    for (const value of [
      'https://evil.example/marcusrbrown/infra/actions/runs/1',
      `https://github.com/${REPO}/actions/runs/1](http://evil.example)`,
      `https://github.com/other/repo/actions/runs/1`,
      '',
    ]) {
      expect(buildDiscordContent({...env, ALERT_RELEASE_RUN_URL: value}, null)).not.toContain('Failed run:')
    }
    const context = {
      repository: REPO,
      serverUrl: 'https://github.com',
      runId: '1',
      workflow: 'Release Alert',
      actor: '',
      owner: '',
    }
    expect(releaseRunUrl(context, RELEASE_RUN_URL)).toBe(RELEASE_RUN_URL)
  })

  it('skips with a log line, and does not fail, when the webhook is unset or blank', async () => {
    for (const webhook of [undefined, '', '   ']) {
      const run = await notify({CLIPROXY_AUTH_MONITOR_DISCORD_WEBHOOK: webhook})
      expect(run.calls).toEqual([])
      expect(run.summary).toMatchObject({outcome: 'skipped', reason: 'webhook-unset'})
    }
  })

  it('reports a delivery failure as a fixed reason without throwing, and never logs the webhook', async () => {
    const run = await notify({}, 404)

    expect(run.summary).toMatchObject({outcome: 'failed', reason: 'http-404'})
    expect(run.logs.join('\n')).not.toContain(WEBHOOK)
    expect(run.logs.join('\n')).not.toContain('SECRET-token_value')
  })

  it('reports a malformed run context as a failed notification, never as a throw', async () => {
    const run = await notify({GITHUB_RUN_ID: 'not-a-number'})

    expect(run.calls).toEqual([])
    expect(run.summary).toMatchObject({outcome: 'failed', reason: 'invalid-run-id'})
  })
})
