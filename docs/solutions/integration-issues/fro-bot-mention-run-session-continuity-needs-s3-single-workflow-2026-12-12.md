---
title: 'Fro Bot mention runs lost the PR review session: the Actions cache is ref-scoped, so continuity needs S3'
date: 2026-12-12
category: integration-issues
module: agent-storage
problem_type: integration_issue
component: tooling
severity: medium
symptoms:
  - 'An @fro-bot mention on a PR (issue_comment) started a new OpenCode session instead of continuing the PR review session'
  - 'Mention run log: Cache save did not persist (read-only cache token)'
  - 'The PR that enables S3 fails its own review run: Invalid inputs: s3-bucket is required'
  - 'A mention on a PR whose head predates the change loads the old composite, which defaulted isolate-agent to false'
root_cause: scope_issue
resolution_type: tooling_addition
related_components:
  - development_workflow
tags:
  - fro-bot
  - session-continuity
  - actions-cache
  - s3
  - single-workflow
  - isolate-agent
  - concurrency
  - iam
---

# Fro Bot mention runs lost the PR review session: the Actions cache is ref-scoped, so continuity needs S3

## Problem

In `marcusrbrown/systematic`, an `@fro-bot` mention on PR #1637 (`issue_comment`, run 47466429433) started a new OpenCode session instead of continuing the review session from run 47465293956. The reply had none of the review's context.

## Symptoms

- The mention run created a new session. The session key `pr-<n>` is shared by `pull_request` and `issue_comment` on the same PR, so the key was not the problem.
- The mention run logged `Cache save did not persist`.
- The repository passed no `s3-*` inputs (`s3Backup: false`). An audit found 26 of the 28 repositories running `fro-bot/agent` had no S3.

## What Didn't Work

- Treating it as a session-key mismatch: the key already matches across both events.
- Tuning the Actions cache: no cache setting lets an `issue_comment` run read a PR-scoped entry or save its own (see Why This Works).

## Solution

**1. Provision and wire with the `single-workflow` profile** (infra #2307, the default of `infra agent storage`).

- `bun run provision:agent -- --profile single-workflow --plan`, then without `--plan`, creates the IAM user `fro-bot-agent-storage-<owner>-<repo>` with the unchanged least-privilege policy (`packages/shared/agent/storage-policy.ts`) and writes its key only to `~/.config/infra/agent-storage/<user>.key.json` (0600). The manifest goes to stdout, so redirect it: `mkdir -p ~/.config/infra/agent-storage && bun run provision:agent -- --profile single-workflow > ~/.config/infra/agent-storage/<repo>-handoff.json`.
- `infra agent storage --repo OWNER/REPO --manifest FILE --key-file FILE` then sets the variables `FRO_BOT_S3_BUCKET`, `FRO_BOT_S3_REGION`, `FRO_BOT_S3_PREFIX`, `FRO_BOT_S3_EXPECTED_BUCKET_OWNER` and the secrets `FRO_BOT_S3_ACCESS_KEY_ID`, `FRO_BOT_S3_SECRET_ACCESS_KEY` over stdin, and deletes the key file.

Before any GitHub write the CLI checks that:

- the user's policy read back equals the canonical policy;
- the key pair works (`aws sts get-caller-identity`) and belongs to the manifest's user;
- the workflow and its local composite, read at one default-branch SHA, run `fro-bot/agent` with the literal `isolate-agent: 'true'`, pinned to a release at or above `v0.164.1` (`MIN_ISOLATED_AGENT_VERSION`);
- the key inputs reach only the agent step's `AWS_*` env;
- no checkout with a foreign `repository:` or a `path:` precedes the composite.

Static keys are acceptable only because of isolation: the agent's shell runs as `fro-bot-sandbox`, cannot read the parent's `/proc` environment, and is handed no `AWS_*` variable. The keys show as `***` in run logs.

**2. Workflow shape** (systematic #1702):

```yaml
concurrency: # workflow level: keep the per-issue group, it orders runs on one PR
  group: fro-bot-${{ github.event.issue.number || github.event.pull_request.number || github.run_id }}

jobs:
  fro-bot:
    concurrency: # job level: one writer at a time for the repository's session store
      group: fro-bot-action-session-store
      cancel-in-progress: false
      queue: max
    steps:
      - uses: ./.github/actions/fro-bot-agent # composite pins fro-bot/agent by SHA
        with:
          isolate-agent: 'true' # keep passing it, see Prevention
          s3-backup: 'true'
          s3-bucket: ${{ vars.FRO_BOT_S3_BUCKET }}
          aws-region: ${{ vars.FRO_BOT_S3_REGION }}
          s3-prefix: ${{ vars.FRO_BOT_S3_PREFIX }}
          s3-expected-bucket-owner: ${{ vars.FRO_BOT_S3_EXPECTED_BUCKET_OWNER }}
          s3-sse-encryption: AES256
          s3-access-key-id: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}
          s3-secret-access-key: ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}
```

Inside the composite the two key inputs become `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` on the `fro-bot/agent` step only, and that step sets `isolate-agent: 'true'` as a literal.

**3. Operator permissions.** The provisioner's own IAM user had only the OIDC-profile permissions, so the first plan failed with `not authorized to perform: iam:GetUser`. The user and access-key actions it needs are listed under "Provisioner IAM policy" in `apps/agent/AGENTS.md` (#2311).

**Verification** (systematic, PR #1702 and the mention after merge):

- PR run 48933619015: `"s3Backup":true`, `"Listed object store keys","count":0`, `"Created new OpenCode session","sessionId":"ses_d975b8818ffehgSTKhUQTgrBoR"`, `"Object store session sync completed","uploaded":1,"failed":0`.
- PR run 48935201133: `"Listed object store keys","count":1`, `"Cache restore completed","cacheStatus":"hit","key":null`, `"Session continuity: found existing session"`, `"Continuing existing OpenCode session"` for the same ID.
- Mention run 48938068296 (`issue_comment`): `"eventType":"issue_comment","hasMention":true`, `"s3Backup":true`, `"Cache restore completed","cacheStatus":"hit","key":null`, `"Continuing existing OpenCode session","sessionId":"ses_d975b8818ffehgSTKhUQTgrBoR"`, `"Object store session sync completed","uploaded":1,"failed":0`. Its `Cache save did not persist` warning is expected. The reply quoted the first review's verdict and items.

A run skipped right after a mention is Fro Bot's own reply comment, which the workflow ignores by design.

## Why This Works

A `pull_request` run saves its cache under `refs/pull/<n>/merge`. An `issue_comment` run executes on the default branch: it cannot restore an entry scoped to the PR ref, and its cache token is read-only, so it cannot save one either. The object store has no ref scope: review and mention runs read and write the same `sessions-v2/` objects under the repository's prefix, and the job-level queue keeps two runs from writing at once.

## Prevention

Onboarding another repository, in order:

1. Run `bun run provision:agent -- --profile single-workflow --plan`, then provision with the manifest redirected: `mkdir -p ~/.config/infra/agent-storage && bun run provision:agent -- --profile single-workflow > ~/.config/infra/agent-storage/<repo>-handoff.json`. The key file is written separately and its path is printed on stderr.
2. Write the workflow PR in the shape above, on a branch, without pushing. Keep the workflow-level per-issue group: replacing it with the job-level queue lets a delayed run from an older event (for example an approval backstop) act after a newer one on the same PR. Set `s3-sse-encryption: AES256`: `fro-bot/agent` defaults to `aws:kms`, which does not match the bucket's SSE-S3 default (infra's own storage job wrote `aws:kms` objects until #2314). Keep `isolate-agent: 'true'` in every caller and keep the input declared in the composite, even though the agent step ignores it. After merge, a mention on a PR whose head predates the change checks out that head and runs its old composite; if the caller stopped passing the input, the old composite's default (`'false'`) runs the agent unisolated. With the input passed, such runs stay isolated and only lack S3 until the branch is rebased.
3. **Verify the exact head that will run before any key is installed.** A `pull_request` run uses the workflow from the PR head, so the PR's own review run reads the new inputs and gets the repository secrets; the CLI cannot check it because it refuses to wire until the default branch has the workflow. Check out that head and run `bun packages/cli/src/cli.ts agent storage --repo OWNER/REPO --profile single-workflow --write-workflow <that checkout> --plan`. It reads only local files (plus read-only `gh` release lookups), needs no manifest or key file and writes nothing to GitHub or AWS. A checkout already in shape prints `<workflow> in <dir> already has the single-workflow shape; nothing to edit.` and exits 0. A checkout that lacks the shape prints `Would edit …` with a diff and also exits 0, so treat that as not yet verified: apply the edit, commit and run it again. A shape it cannot accept exits nonzero with the violations. A clean result proves the literal `isolate-agent: 'true'`, the key routing, the agent pin and the absence of a foreign checkout. It does not prove a fork-head guard: confirm by hand that any PR-head checkout before the composite refuses fork heads (systematic's `prehead` step is the example).
4. **Only then set the four variables and two secrets, and push the PR.** With the variables unset, the PR's own review run fails with `Invalid inputs: s3-bucket is required`. Set the values directly from the manifest and key file, after proving the key with `aws sts get-caller-identity`. If the fork-head guard cannot be confirmed, stop: install no key and do not push the S3 workflow until the guard is verified or the checkout before the composite is changed to a trusted ref. The CLI wiring does not check the guard, so it cannot make that case safe later.
5. After merge, run `infra agent storage` once so the CLI verifies the default branch, rewrites the values and deletes the key file.
6. Verify on one PR: a review run, then an `@fro-bot` mention. The mention run must log `Session continuity: found existing session` and `Continuing existing OpenCode session` with the review run's session ID; `Created new OpenCode session` on the mention is a failure.

## Related

- [Agent S3 durable storage runbook](../../runbooks/agent-s3-durable-storage.md)
- [Agent S3 IAM layout drift from the action](agent-s3-iam-layout-drift-from-action-2026-08-03.md)
- [Fro Bot storage egress allowlist false outage](fro-bot-storage-egress-allowlist-false-outage-2026-08-03.md)
- [Fro Bot brokered push checkout ref](fro-bot-brokered-push-checkout-ref-2026-10-20.md)
- [Fro Bot schedule session bloat](../workflow-issues/fro-bot-schedule-session-bloat-no-op-2026-06-14.md)
- infra #2307, #2311, #2314; systematic #1702
