---
title: 'Tests that pass against something other than the real condition: a mocked gh argv and a consumed changeset'
date: 2026-12-21
category: test-failures
module: packages/cli
problem_type: test_failure
component: testing_framework
severity: medium
symptoms:
  - 'The first real agent storage teardown failed with unknown flag: --yes before changing anything'
  - 'The unit test mocked gh and asserted the same unsupported argv, so it passed'
  - 'The release PR failed with ENOENT on a consumed .changeset file while main stayed green'
root_cause: missing_validation
resolution_type: code_fix
related_components:
  - tooling
  - development_workflow
tags:
  - bun-test
  - mocks
  - gh-cli
  - argv
  - plan-mode
  - changesets
  - release-pr
  - agent-storage
---

# Tests that pass against something other than the real condition: a mocked gh argv and a consumed changeset

## Problem

Two tests passed while what they covered was broken or about to break. One pinned a `gh` command that `gh` rejects. The other read a file that exists only until the next release.

## Symptoms

- `agent storage teardown` failed with `gh variable delete … unknown flag: --yes` while its unit test passed.
- Release PR #2383 failed its Test job with `ENOENT` on `.changeset/keeweb-store-fed.md`. `main` stayed green.

## What Didn't Work

- **The mocked unit test.** It faked `gh` and asserted the argv the code built. Code and test were written together in #1001 with the same wrong argv, which stayed until #2394.
- **`--plan`.** `unwireGhNames` in `packages/cli/src/commands/agent/storage.ts` logs and continues before the delete call, so a plan run never sends it.
- **Extending the function to secrets.** #2307 gave secret deletes the correct argv and kept `--yes` for variables.
- **Fixing the first changeset failure in one place.** #2240 removed the same kind of read from the vault tests on 2026-12-05. Nothing recorded the rule, and the KeeWeb wording guard repeated it two weeks later.

## Solution

`gh variable delete` has no `--yes` flag, and neither does `gh secret delete` (checked with `--help`, gh 2.102.0). #2394 builds the same argv for both kinds:

```ts
    const deleteResult = await gh([kind, 'delete', name, '--repo', repo])
```

The test in `storage.test.ts` now expects that argv:

```ts
    expect(calls.filter(args => args[1] === 'delete')).toEqual(
      Object.values(STORAGE_VARIABLE_NAMES).map(name => ['variable', 'delete', name, '--repo', 'owner/repo']),
    )
```

#2395 removed the changeset path from the wording guard's `FILES` list in `packages/cli/src/conventions.test.ts`. The guard still checks the workflow, docs and code. It does not follow the text into the changelog, because a changeset lives only until the release and the changelog is history.

## Why This Works

- A mock of an external tool shows what the code sends, not that the tool accepts it. An expected value copied from the code repeats the code's mistake. The tool's own help output is an independent source.
- Changesets deletes each changeset when it writes the release. A permanent test that names one fails first on the release PR, where the deletion happens, and blocks the release.

## Prevention

- When writing an argv that a mock will pin, run `<tool> <subcommand> --help` and check each flag.
- `--plan` does not exercise the write call. The first real run is the first test of that call.
- Name only permanent files in permanent tests. To check pending changesets, glob `.changeset/*.md`, as the test `no changeset mixes private and publishable packages` does in `conventions.test.ts`.
- To test for a consumed changeset before the release does it, move the file away and run the suite.

Nothing automated enforces any of this. No check compares an argv with the installed `gh`; #2394 corrected the expected argv only.

## Related Issues

- [Gateway first deploy cascade](../workflow-issues/gateway-first-deploy-cascade-2026-05-20.md): a parser test mocked past the boundary that failed
- [Tests that read a shipped default flag reach real Touch ID](./shipped-default-flags-leak-real-touch-id-into-tests-2026-12-08.md): prove the test reached the step it guards
- [Verify delegated findings against primary source](../workflow-issues/primary-source-verification-for-delegated-findings-2026-09-12.md)
- #1001, #2307, #2394
- #2240, #2383, #2385, #2395
