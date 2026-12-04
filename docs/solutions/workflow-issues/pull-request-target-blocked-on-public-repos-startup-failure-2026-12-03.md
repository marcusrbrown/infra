---
title: "pull_request_target is blocked on public repositories by default: Renovate Changesets ended startup_failure"
date: 2026-12-03
category: workflow-issues
module: .github/workflows/renovate-changesets.yaml
problem_type: workflow_issue
component: development_workflow
symptoms:
  - "Every Renovate Changesets run ends startup_failure with zero jobs, no logs and no check run on the PR"
  - 'Run annotation: "GitHub restricts pull_request_target on public repositories by default. To allow the event trigger, configure an Actions policy."'
  - "The workflow file and the pinned action are unchanged between the last success and the first failure"
root_cause: config_error
resolution_type: config_change
severity: medium
tags:
  - github-actions
  - pull-request-target
  - startup-failure
  - actions-policy
  - renovate
  - changesets
  - silent-failure
---

# pull_request_target is blocked on public repositories by default: Renovate Changesets ended startup_failure

## Problem

GitHub enforces a default Actions event policy on public repositories that have no event policy of their own. Since 2026-12-02 that policy blocks workflows triggered by `pull_request_target` ([GitHub doc](https://gh.io/securely-using-pull_request_target)). `.github/workflows/renovate-changesets.yaml` used that trigger, so every run stopped before any job was created. Renovate PRs stopped getting changesets, and nothing on the PR showed it.

## Symptoms

- Every run concludes `startup_failure` with zero jobs, on every branch type, including PRs the job's `if:` would have skipped. The last success was run 46965406059 (2026-12-02 20:37Z). The first failure was run 47008001529 (2026-12-03 01:01Z).
- `gh run view <id> --log-failed` returns `log not found`, because nothing ran.
- No check run appears on the PR. The workflow is not a required check, so PRs stay mergeable and the failure is silent.
- The run page carries the only explanation, an annotation: "GitHub restricts pull_request_target on public repositories by default. To allow the event trigger, configure an Actions policy."

## What Didn't Work

- **Blaming the workflow or the action.** The workflow and the `bfra-me/.github` `renovate-changesets@0.4.0` pin had not changed, and they had succeeded after the pin landed. The action never started, so its source is not involved.
- **Reading job logs.** A run that fails at startup has none. The annotation on the run page is the evidence.
- **Allowing the event with an Actions event policy.** Rejected. It keeps a privileged trigger that checks out the PR head with write-capable secrets, which is the shape GitHub's change is aimed at.

## Solution

Trigger on `pull_request` and leave the job unchanged (#2196):

```yaml
# before
on:
  pull_request_target:
    branches: [main]
    types: [opened, synchronize, reopened]

# after
on:
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened]
```

- The job's `if:` at `.github/workflows/renovate-changesets.yaml:16-19` still requires a head repository that is not a fork (`head.repo.fork == false`), which for this non-fork repository means the PR comes from the repository itself. It also requires a PR author equal to the actor, and an actor of `renovate[bot]` or `mrbro-bot[bot]`.
- The App token step at `.github/workflows/renovate-changesets.yaml:21-28` still reads `secrets.APPLICATION_ID` and `secrets.APPLICATION_PRIVATE_KEY`. Same-repository `pull_request` runs receive repository secrets; fork runs do not.

Verification:

- The fix PR's own `pull_request` run (47169993403) started and was skipped by the guard instead of failing at startup.
- After the merge, Renovate PRs ran the job on `pull_request` and it succeeded (47172736444, 47197760587).

## Why This Works

The block applies to the event, not to the job. `pull_request` is not covered by the default policy, and a same-repository bot PR still gets the secrets the job needs. Leaving `pull_request_target` also removes the head-ref checkout under a privileged trigger.

## Prevention

- **Watch run conclusions, not PR checks.** A startup failure creates no check run, so PR status and required-check gates never show it:

  ```bash
  gh run list --workflow renovate-changesets.yaml --limit 30 --json conclusion \
    -q '[.[] | select(.conclusion == "startup_failure")] | length'
  ```

- **Audit public repositories for the trigger:** `git grep -n 'pull_request_target' -- .github/workflows`. Move each hit to `pull_request` when the job only serves same-repository PRs. Otherwise add an explicit event policy, after deciding the privileged trigger is still needed.
- **Known behaviour of `pull_request`:** GitHub does not start it on a PR with merge conflicts. Renovate rebases conflicted PRs, after which the job runs. The bot-actor guard selects which PRs the job serves; it does not stop a repository writer from changing the workflow on a branch.

## Related Issues

- `docs/solutions/workflow-issues/reusable-workflow-permission-parity-startup-failure-2026-09-01.md`: the same zero-job `startup_failure` signature with a different cause, a caller and callee permission mismatch (#1227).
- `docs/solutions/workflow-issues/renovate-changesets-monorepo-targeting-2026-04-15.md`: earlier history of this workflow.
- #2196: the trigger change.
