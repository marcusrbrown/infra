---
title: Tests that read a shipped default flag reach real Touch ID the day the flag turns on
date: 2026-12-08
category: docs/solutions/test-failures
module: packages/cli
problem_type: test_failure
component: testing_framework
symptoms:
  - "bun test raised real macOS Touch ID prompts after one CERT_HOSTS flag was set to true"
  - "566 tests failed with every certificate host flag on"
  - "nothing showed while every flag was false, including through the review of the PR that added the flags"
root_cause: test_isolation
resolution_type: test_fix
severity: high
related_components:
  - packages/cli/src/lib/cert-hosts.ts
  - packages/cli/src/lib/auth/helper.ts
  - packages/cli/src/test-preload.ts
  - packages/cli/src/lib/cert-hosts-fixture.ts
  - packages/cli/scripts/build.test.ts
tags: [bun-test, test-isolation, feature-flag, touch-id, bunfig, preload, fail-safe, cert-ssh]
---

# Tests that read a shipped default flag reach real Touch ID the day the flag turns on

## Problem

`CERT_HOSTS` in `packages/cli/src/lib/cert-hosts.ts` switches each host from a static SSH key to a store-signed certificate. A host whose flag is on opens the operator session through the Touch ID helper, which prompts on the operator's Mac and reads the Keychain. About 500 test call sites took the shipped default through `certHostEnabled` (`packages/cli/src/lib/cert-hosts.ts:27`, `flags = CERT_HOSTS`) instead of injecting flags. While every flag was false they ran the static path, so the leak could not show until the first flag shipped as true.

## Symptoms

- Flipping `vault: true` and running `bun test packages/cli apps/vault packages/shared` locally raised one real Touch ID prompt after another.
- With every flag on, 566 tests failed.
- `packages/cli/scripts/build.test.ts` spawned the built CLI with `...process.env`. With a flag on it could read the operator's real status token under `HOME` and open a real SSH connection.

## What Didn't Work

Each of these was caught in review of the fix, not by a test:

- **A guard keyed on `NODE_ENV === 'test'`.** Bun sets it under `bun test`, but it also blocks a real CLI run from any shell that exports `NODE_ENV=test`.
- **A preload registered only in the root `bunfig.toml`.** `bun test --recursive` from the root loaded it; the package's own `bun test` in `packages/cli` does not read the root bunfig, so package-local runs stayed unprotected.
- **A build test that accepted an early failure.** It passed on a "No status token" outcome, which happens before `known_hosts` is read, so it stopped proving the packaging regression it exists for.

## Solution

PR #2266 (merge 0e3ca412):

1. **A fail-safe at the side-effect choke point.** `invoke()` calls `assertHelperMayRun` (`packages/cli/src/lib/auth/helper.ts:401`) before anything is built or spawned. It refuses the real production helper when `isBunTestRun` (`packages/cli/src/lib/auth/helper.ts:170`) is true, and lets an injected `spawn` or the `test` helper variant through.

   ```ts
   export const UNDER_BUN_TEST_ENV = "INFRA_UNDER_BUN_TEST"

   export function isBunTestRun(env = process.env, main: string = Bun.main): boolean {
     return env[UNDER_BUN_TEST_ENV] === "1" || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(main)
   }
   ```

2. **A preload that pins the default and sets the marker** (`packages/cli/src/test-preload.ts:21-24`): every `CERT_HOSTS` entry is set false and `INFRA_UNDER_BUN_TEST=1` is set, which test children inherit. It is registered in both bunfig files:

   ```toml
   # bunfig.toml
   [test]
   preload = ["./packages/cli/src/test-preload.ts"]

   # packages/cli/bunfig.toml
   [test]
   preload = ["./src/test-preload.ts"]
   ```

3. **Injected flags.** Tests that need certificate mode pass `certHostsOn('vault')` or `NO_CERT_HOSTS` from `packages/cli/src/lib/cert-hosts-fixture.ts:10-22`. `CertHostFlags` is a full record, so a new host is a compile error, not a silent gap.

4. **A hermetic build test.** It copies `dist/`, rewrites the `CERT_HOSTS` literal to all-false in the copy only (`packages/cli/scripts/build.test.ts:113`), and runs `gateway status` with `PATH=<stub dir>:/usr/bin:/bin`, an empty `HOME` and the marker, with no `...process.env`. A stub `ssh` records its argv, and the test asserts the `UserKnownHostsFile=` path (`packages/cli/scripts/build.test.ts:165`) is the packaged file, byte-equal to `src/resources/known_hosts`.

Verified with the full suite three ways (vault on alone, every flag on, every flag off): no guard hits and no failures, root 11279 pass and `packages/cli` 5590 pass.

## Why This Works

The default (static) path hid every test that read the shipped flags, so no review could see the leak. The guard sits where the real side effect starts and does not depend on tests behaving: a test the preload misses still throws instead of prompting. Keying it on a marker only the harness sets keeps real shells out of it. The preload makes the default safe for any test entry point, and injected flags make each test independent of which hosts have shipped as cut over.

## Prevention

- Before a switch whose "on" path reaches real credentials, biometrics, the network or SSH ships, run the full suite with it every way: all off, all on, and the next host alone on. If the result changes, a test is reading the shipped default. With the preload in place this shows the results do not depend on the shipped values; it does not show that every caller injects its flags, because the preload resets them all to false.
- Guard the real side effect where it starts, keyed on a marker the test harness sets, never on `NODE_ENV` or `CI`. The guard throws before any build or spawn and lets injected fakes through.
- Register a test preload in every bunfig a test entry point can resolve: the root and each package with its own `test` script. Bun does not inherit the root bunfig for a package-local run.
- Spawn a built binary from a test with an allow-listed env (PATH with stubs first, an empty HOME, the marker), never `...process.env`.
- A test that proves a regression asserts evidence that exists only after the guarded step ran, never an outcome that can happen before it.

Example assertions kept in `packages/cli/src/lib/auth/helper.test.ts`:

```ts
await expect(helper.release("infra x")).rejects.toThrow("not run under bun test")
expect(readdirSync(cacheRoot)).toEqual([]) // nothing was built
expect(isBunTestRun({NODE_ENV: "test"}, "/repo/src/cli.ts")).toBe(false)
expect(isBunTestRun({[UNDER_BUN_TEST_ENV]: "1"}, "/repo/dist/cli.js")).toBe(true)
```

## Related Issues

- [Dedicated hermetic AWS child env for CLI subprocesses](../best-practices/dedicated-hermetic-aws-child-env-for-cli-subprocess-2026-08-03.md): the same default-deny child env, for Bun-loaded `.env` credentials.
- [CLI Bun build and publish model](../best-practices/cli-bun-build-publish-model-2026-06-20.md): why the packaged `known_hosts` asset is tested from a foreign cwd.
- [OpenBao and Dex sign-in proof of concept](../best-practices/openbao-dex-signin-poc-2026-12-04.md): the Touch ID helper's design.
- PR #2262 (the flags), PR #2266 (this fix).
