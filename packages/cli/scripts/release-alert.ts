#!/usr/bin/env bun
/// <reference types="bun" />

/**
 * Repo-local, non-published Discord notice for the Release Alert workflow.
 *
 * Run by the `Notify Discord` step of `.github/workflows/release-alert.yaml`. The issue itself is created or commented
 * on by the workflow's own `Report failed release` step; this script only tells Discord about the CREATE transition
 * (the first failing release of an outage). The alert has no recovery path (it never closes its issue), so there is
 * no recovery message, and a later failure that only comments on the open issue posts nothing.
 *
 * Safety contract:
 * - ZERO package imports. It runs after checkout + setup-bun WITHOUT `bun install` (Bun built-ins, `node:fs` and the
 *   sibling `alert-issue.ts` and `deploy-gate-notify.ts`, which are import-free).
 * - The message is built from fixed strings and values of the `github` context. The failed run's URL is used only when
 *   it is exactly this repository's run URL; any other value is dropped.
 * - The webhook is read from the environment only and is never written anywhere. The command always exits 0: Discord
 *   is a courtesy, the issue is the record.
 *
 * Environment inputs (names are this script's contract):
 * - `ALERT_NOTIFY`          The issue step's `notify` output. Only `created` sends.
 * - `ALERT_ISSUE_NUMBER`    The issue step's `issue-number` output.
 * - `ALERT_RELEASE_RUN_URL` The failed Release run (`github.event.workflow_run.html_url`); empty for a synthetic dispatch.
 * - `CLIPROXY_AUTH_MONITOR_DISCORD_WEBHOOK`  Missing or blank => skipped.
 * - `GITHUB_EVENT_NAME`     `workflow_dispatch` marks a synthetic validation run.
 * - `GITHUB_REPOSITORY`, `GITHUB_SERVER_URL`, `GITHUB_RUN_ID`, `GITHUB_WORKFLOW`, `GITHUB_ACTOR`,
 *   `GITHUB_REPOSITORY_OWNER`, `GITHUB_STEP_SUMMARY`: set by the runner.
 */

import {
  issueUrl,
  printLine,
  readRunContext,
  realNotifyDeps,
  runDiscordStepWith,
  runUrl,
  type NotifyStepDeps,
  type NotifySummary,
  type RunContext,
} from './alert-issue'

const ALERT_NAME = 'Release alert'

/** The failed run's link, only when it is exactly one of this repository's run URLs. */
export function releaseRunUrl(context: RunContext, value: string | undefined): string | null {
  const candidate = value?.trim() ?? ''
  const prefix = `${context.serverUrl}/${context.repository}/actions/runs/`
  return candidate.startsWith(prefix) && /^\d{1,20}$/.test(candidate.slice(prefix.length)) ? candidate : null
}

/** The Discord message. Plain text built from fixed strings and the github context; embeds are suppressed on send. */
export function buildDiscordContent(
  environment: Readonly<Record<string, string | undefined>>,
  issueNumber: number | null,
): string {
  const context = readRunContext(environment)
  const synthetic = environment.GITHUB_EVENT_NAME?.trim() === 'workflow_dispatch'
  const failedRun = synthetic ? null : releaseRunUrl(context, environment.ALERT_RELEASE_RUN_URL)
  return [
    synthetic ? '**[SYNTHETIC] Release workflow failure**' : '**Release workflow failed**',
    synthetic
      ? 'Synthetic Release Alert validation: no release ran and nothing is wrong.'
      : 'The CLI release did not publish. Check the run before the next merge to main.',
    `Workflow: ${context.workflow}`,
    ...(failedRun === null ? [] : [`Failed run: ${failedRun}`]),
    `Alert run: ${runUrl(context)}`,
    ...(issueNumber === null ? [] : [`Issue: ${issueUrl(context, issueNumber)}`]),
  ].join('\n')
}

export async function runNotifyStep(
  environment: Readonly<Record<string, string | undefined>>,
  deps: NotifyStepDeps,
): Promise<NotifySummary> {
  return runDiscordStepWith({
    alertName: ALERT_NAME,
    // The alert never closes its issue, so only the create transition is sent; anything else reads as nothing to send.
    environment: {...environment, ALERT_NOTIFY: environment.ALERT_NOTIFY?.trim() === 'created' ? 'created' : ''},
    buildContent: (_kind, issueNumber) => buildDiscordContent(environment, issueNumber),
    deps,
  })
}

async function main(): Promise<void> {
  if (process.argv[2] === 'notify') {
    await runNotifyStep(process.env, realNotifyDeps())
    process.exitCode = 0
    return
  }
  printLine('::error::Usage: release-alert.ts notify')
  process.exitCode = 2
}

if (import.meta.main) {
  try {
    await main()
  } catch {
    // Fixed text only: nothing thrown here may carry a webhook or a response body.
    process.stdout.write('::warning::Release alert Discord notification failed unexpectedly\n')
    process.exitCode = 0
  }
}
