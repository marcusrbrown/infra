---
title: "feat: CI deploys and the gateway read their inputs from the vault over GitHub OIDC"
type: feat
status: completed
date: 2026-12-11
origin: docs/brainstorms/2026-12-04-cli-signin-secret-store-requirements.md
---

# feat: CI deploys and the gateway read their inputs from the vault over GitHub OIDC

## Overview

The store becomes the single source for app deploy inputs. GitHub Actions deploy jobs authenticate to it as themselves over GitHub OIDC and read only the records their app declares. The duplicate GitHub secrets go app by app once each workflow has deployed from the store. The gateway's deploy inputs follow the same path, and the Fro Bot agent workspace never holds a store credential.

This is the "later phase" the origin deferred: "Machine identities for Actions and the gateway build on the same store later" (see origin: `docs/brainstorms/2026-12-04-cli-signin-secret-store-requirements.md`). It supersedes R21 of `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md` for the workflows it migrates.

## Problem Frame

After Units 10a and 10b of the secret-store plan, the operator's local work reads from the store, but every deploy input still lives twice: once in the store and once as a GitHub Environment secret. A rotation is two writes, and the copies drift. The origin's goals included a shared store across workloads, and the operator restated the ask: authenticate to the vault and supply secrets wherever they are needed, locally, in CI and for the Discord agent, without gates or machinery that don't pay rent.

## Requirements Trace

- N1. Each migrated deploy job authenticates to the store with its own GitHub OIDC identity and reads only its app's deploy record and the shared records the input manifest names for it. No stored credential grants that access.
- N2. A role accepts only the exact repository, owner, protected Environment, `main` and called workflow it was made for.
- N3. Inputs reach the deploy process inside the step that reads them, never through job env, outputs, artifacts or argv, and every value is masked in the run log before the deploy starts.
- N4. A store that is sealed, unreachable or refusing fails the deploy before any host change. There is no automatic fallback to GitHub secrets.
- N5. One operator action stops new CI logins, and revoke-all ends issued CI tokens.
- N6. A CI read can be traced to its run in the audit log after the token is gone, or the lookup reports PARTIAL.
- N7. The vault's own deploy, backup, status snapshot and outage monitors never read the store.
- N8. Each app's GitHub deploy copies are deleted after its workflow has deployed from the store, except the named exceptions.
- N9. The gateway's deploy inputs come from the store byte for byte, and the agent workspace has no store credential and no route to the store.
- Carried from the origin: R12 (declared secrets only, nothing on disk), R15 and R17 (read audit and lookup), R16 and R18 (independent recovery).

## Scope Boundaries

- The vault app itself: its deploy inputs, `VAULT_SNAPSHOT_DO_TOKEN` and the offline kit stay outside the store.
- `status-snapshot.yaml`, `vault-backup.yaml`, `traces-backup.yaml`, `traces-monitor.yaml` and `cliproxy-auth-monitor.yaml` keep their GitHub inputs. `CLIPROXY_API_KEY` therefore stays in GitHub as a recorded two-copy exception: the cliproxy monitor reads it, and a rotation writes both copies.
- The daily report keeps its own GitHub inputs; its per-app checks change as each app migrates (Unit 3).
- A runtime store identity on any host. The gateway gets one only when a real Discord-triggered operation needs a fresh secret.
- Auto-unseal. Manual Shamir unseal stays.
- CI SSH keys moving to certificates. `<APP>_SSH_KEY` moves into each app's deploy record like any other input.
- GitHub writers outside deploys: `traces sender|reader add` and `agent setup` keep writing the Actions secrets their workflows need.

### Deferred to Separate Tasks

- Deleting the `CERT_HOSTS` flags and the workstation static-key path: the follow-up recorded in Unit 9 of the secret-store plan.

## Context & Research

### Relevant Code and Patterns

- `apps/broker/src/oidc.ts`, `apps/broker/src/policy.ts`: GitHub OIDC verification pinning `repository_id`, `repository_owner_id`, `job_workflow_ref`, `ref`, `ref_protected`, `event_name`. The claim set to mirror.
- `apps/agent/server/provision.ts` (`buildGitHubOidcTrustPolicy`): exact immutable subjects and claim conditions for an Environment-bound job.
- `apps/vault/src/configure.ts`: declared mounts, policies and roles; root-only mount creation; drift checks that reject undeclared fields; replay tests against real 2.7.3 recordings (`apps/vault/src/__fixtures__/openbao/`).
- `packages/cli/src/lib/vault/client.ts` (`openSession`, `createTransport`), `packages/cli/src/lib/vault/secrets.ts` (`readSecret`), `packages/cli/src/commands/auth/revoke-all.ts`, `packages/cli/src/commands/auth/reads.ts`.
- `.github/workflows/deploy.yaml` (router), `.github/workflows/deploy-umami.yaml` (single job, five inputs), `.github/workflows/deploy-dashboard.yaml` (`version` and `digest` inputs), `.github/workflows/deploy-keeweb.yaml` (nginx option), `.github/workflows/fro-bot.yaml` (daily report per-app Environment checks).
- `apps/gateway/src/deploy.ts` (`buildSecretFileList`, `writeRemoteFile`, PEM normalization).
- `packages/cli/src/commands/vpn/client.ts`, `apps/vpn/config/peers.json`, `apps/vpn/src/deploy.ts`: today's roster authority and its GitHub sync.
- `apps/vault/config/inputs.json`: the names-only input manifest from Unit 10a.

### Institutional Learnings

- `docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md`: a restore resurrects revoked tokens; revoke-all follows every restore.
- `docs/solutions/workflow-issues/gateway-first-deploy-cascade-2026-05-20.md`: secret transformation and PEM final newlines broke gateway deploys; test bytes end to end.
- `docs/plans/2026-06-30-001-feat-harness-credential-broker-plan.md`, recorded as completed: claim pinning precedent. This plan uses OpenBao's JWT auth instead of the broker and does not extend the broker.
- `docs/plans/2026-07-04-001-feat-broker-github-app-token-plan.md`, recorded as superseded: a credential in a job is usable by everything in that job. The deploy job's own steps are trusted; no store credential goes near an agent job.
- The reusable-workflow permission rule in root `AGENTS.md`: a callee cannot request a scope its caller did not grant, and a job-level block must restate `contents: read`.

### External References

- OpenBao JWT auth and API, 2.7.3: https://github.com/openbao/openbao/blob/v2.7.3/website/content/docs/api/auth/jwt.mdx
- OpenBao token fields and types: https://github.com/openbao/openbao/blob/v2.7.3/website/content/docs/concepts/tokens.mdx
- OpenBao auth disable (revokes the mount's tokens): https://openbao.org/docs/commands/auth/disable
- GitHub OIDC claims and immutable subjects: https://docs.github.com/en/actions/reference/security/oidc
- GitHub OIDC with reusable workflows: https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-with-reusable-workflows
- GitHub workflow commands (`add-mask`): https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "extend",
  "scope": "repository root: apps/vault, apps/*/{src,server}, packages/cli, packages/shared, .github/workflows, opencode.jsonc",
  "freshness": {
    "vcs_reference": "87d96ddb5b25d0b37284611b5764f1372d76cce3"
  },
  "budget": {
    "max_search_passes": 8,
    "max_candidate_inspections": 16,
    "exhausted": false
  },
  "candidates": [
    {
      "path_or_symbol": "packages/cli/src/lib/vault/client.ts#openSession",
      "description": "Opens a store session by tier; short-circuits to an Actions marker when GITHUB_ACTIONS=true.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "packages/cli/src/lib/vault/secrets.ts#readSecret",
      "description": "Reads one KV v2 record and returns its string values.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "apps/vault/src/configure.ts#applyConfiguration",
      "description": "Converges mounts, policies, roles and config/hosts; mounts auth methods under a root token only.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/auth/revoke-all.ts",
      "description": "Sweeps token accessors, re-lists for late tokens, then revokes the auth/oidc lease prefix.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": ".github/workflows/deploy-*.yaml + deploy.yaml",
      "description": "Environment-gated deploy jobs that map GitHub secrets per job; no id-token permission.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "apps/broker/src/{oidc.ts,policy.ts}",
      "description": "Verifies GitHub Actions OIDC and pins repository, owner, called workflow, ref and event.",
      "disposition": "insufficient",
      "insufficiency_reason": "It mints one CLIProxyAPI credential type; it is the claim-pinning pattern, not a path to store records."
    }
  ]
}
```

## Key Technical Decisions

- **OpenBao JWT auth, not the broker:** the store already authenticates and audits; a separate JWT mount at `auth/github-actions` keeps CI apart from human login through Dex. The broker stays single-purpose.
- **One explicit role and policy per app:** templated policies from claim metadata are supported in 2.7.3 but add identity-sharing assumptions that need testing. Eight explicit roles, one per migrated app, are easier to audit and revoke. Each policy reads the app's deploy record plus the shared records the manifest lists for that app, and nothing else.
- **Bind claims, not `sub`:** roles bind `repository_id`, `repository_owner_id`, `environment`, `ref=refs/heads/main`, `ref_protected`, `job_workflow_ref` (the called deploy workflow), `workflow_ref` (the router, so a run from any other caller is refused) and `event_name` (a list of the router's events), with a store-specific audience. The subject format of this repository is not relied on.
- **Capture before binding:** a role is created only after a protected run of that app's deploy job has printed its decoded claims (names and values, never the token). The role binds those values exactly.
- **One CI trust path:** migrated apps lose direct `workflow_dispatch` on their callee. `infra <app> deploy` dispatches the router with a target app and that app's options (dashboard `version` and `digest`, KeeWeb `deploy_nginx`). A dispatch with no target keeps today's router behaviour.
- **A short service token, read and revoked in one step:** `ci exec` requests the JWT, logs in, reads the declared records, revokes its own token, masks every value in the log, and runs the deploy with exactly the declared names plus a fixed runtime allowlist and the workflow's derived values. Service tokens, not batch, so each has an accessor. The role pins `token_type=service`, `token_no_default_policy` (so the policy grants `auth/token/revoke-self` explicitly), a `token_num_uses` of the declared record reads plus one reserved for revoke-self, and a TTL covering login and read only, about a minute, as the backstop if revoke-self fails.
- **The run log is the audit record:** `ci exec` prints the token's accessor, role and run ID, never the token or JWT. An accessor is not a credential. `infra auth reads` hashes it with the operator session as it does today. Once GitHub's log retention has removed the run log, a lookup by run reports PARTIAL.
- **No automatic fallback; rollback is a revert, then the store:** each app's GitHub copies stay until its first store-sourced deploy passes. Until then, rollback is reverting that app's workflow PR. (The revert rehearsal planned for umami was dropped.) A rotation before the copies are deleted writes the GitHub copy too. After the copies are deleted, deploy access depends on the store: recovery is unsealing it or restoring it from a snapshot (rehearsed 2026-12-10), and the last resort is re-entering values from the hosts or upstream. This is an accepted single-operator dependency; no second deploy path is built.
- **Kill switch:** the first-line stop is deleting the CI roles, then running revoke-all; its accessor sweep and re-list already end CI service tokens. Re-creating the roles is a normal operator `vault configure`. Disabling the `auth/github-actions` mount is break-glass: it revokes the mount's tokens and deletes its config, and re-creating it needs a root apply.
- **Mount creation is a root apply:** the operator policy cannot mount auth methods. The first apply runs from a recovered root token, which is revoked after the operator login is proven, as in Unit 4 of the secret-store plan. Later role and policy changes are operator applies.
- **The gateway workspace gets nothing new:** the deploy job delivers the gateway's inputs over SSH stdin as today; only their source changes.

## Open Questions

### Resolved During Planning

- Direct dispatch: retired for migrated apps; the router is the only path and carries per-app options.
- GitHub-only values: recovered from hosts or re-entered in Unit 10a of the secret-store plan, before any app migrates.
- VPN roster authority: the store, from the VPN migration on, seeded from `peers.json` and checked against the live peers.
- Audit after the token is gone: the accessor in the run log, PARTIAL once the log has expired.
- Overlapping local and CI deploys of one app: forbidden by runbook during the pilot; no lock.

### Deferred to Implementation

- The exact claim values GitHub emits for router push and router dispatch runs of each callee: captured before each role is created.
- Whether the router's per-app jobs gain `id-token: write` all at once or as each app migrates: decided by the conventions test that pins caller and callee permissions.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

```mermaid
sequenceDiagram
  participant R as deploy.yaml (router)
  participant J as deploy-<app> job (Environment-gated)
  participant G as GitHub OIDC
  participant V as OpenBao auth/github-actions
  participant H as App host
  R->>J: call with id-token: write
  Note over J: Environment approval
  J->>G: request JWT (store audience)
  J->>V: login role=<app> with JWT
  V-->>J: service token (about a minute)
  J->>V: read declared records
  J->>V: revoke-self
  Note over J: add-mask every value, print accessor + run ID
  J->>H: deploy with declared names (SSH stdin)
```

## Implementation Units

- [x] **Unit 1: The JWT mount and the CI role rules**

**Goal:** The store has a GitHub Actions JWT mount and checked-in rules that every CI role and policy must meet. No role exists yet.

**Requirements:** N1, N2, N5.

**Dependencies:** Unit 10a of `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md`.

**Files:**
- Modify: `apps/vault/src/configure.ts`, `apps/vault/src/configure.test.ts`, `apps/vault/src/configure.replay.test.ts`, new recordings under `apps/vault/src/__fixtures__/openbao/`.
- Create: `apps/vault/config/auth/github-actions.json` (mount config). Test: `apps/vault/config/configuration.test.ts`.
- Modify: `apps/vault/config/policies/operator.hcl` (manage the mount's config and roles and the CI policies; disable the mount), `apps/vault/config/inputs.json` (each input's CI readers).
- Modify: `docs/runbooks/vault.md` (root apply, kill switch, restore steps for CI roles), `apps/vault/AGENTS.md`.

**Approach:**
- The mount is created only in a root apply. Its config is declared and drift-checked like the OIDC mount; undeclared fields fail.
- Validation refuses a CI role without every bound claim, with a glob in a bound claim, without the token limits above, or with a policy that reaches beyond the app's deploy record and the shared records the manifest names for it.
- After a restore, public 443 stays closed until CI roles and policies match the checked-in config, restored tokens are revoked, and the snapshot token is reissued.

**Execution note:** Record the real 2.7.3 responses for the mount and role calls before writing the replay tests.

**Test scenarios:**
- Happy path: a root apply creates the mount and config; a second apply writes nothing.
- Error path: an operator apply without the mount reports it as needing a root apply and changes nothing else.
- Error path: a role file missing `repository_id`, using a glob, missing a token limit, or granting a record the manifest does not name for its app fails validation.
- Integration (real store, local): a token from a test role reads its declared records and is refused every other path, signing and token creation.
- Integration (real store, local): deleting a role, then running revoke-all, ends an issued token from that role and refuses a new login.

**Verification:**
- The live store has the mount and no CI role.

- [x] **Unit 2: The umami pilot**

**Goal:** The umami deploy reads its inputs from the store through the router, and every failure mode stops before the host changes.

**Requirements:** N1–N6, N8.

**Dependencies:** Unit 1.

**Files:**
- Create: `packages/cli/src/commands/ci/exec.ts` and its test: `infra ci exec --app <app> -- <cmd>`, Actions-only, run from the checked-out source.
- Create: `apps/vault/config/roles/ci-umami.json` (the `ci-umami` policy is generated from the manifest).
- Modify: `.github/workflows/deploy-umami.yaml` (the deploy step runs through `ci exec`; `id-token: write` on the deploy job only; direct `workflow_dispatch` removed), `.github/workflows/deploy.yaml` (the umami caller job grants `contents: read` and `id-token: write`; dispatch inputs for a target app and per-app options).
- Modify: `packages/cli/src/commands/umami/deploy.ts` (dispatch the router), `packages/cli/src/commands/auth/reads.ts` (look up a CI accessor taken from a run log), `packages/cli/src/conventions.test.ts`.
- Modify: `.github/workflows/fro-bot.yaml` (umami's check becomes "the last deploy ran from the store").
- Modify: `docs/runbooks/vault.md`, `apps/umami/AGENTS.md`, root `AGENTS.md`.

**Approach:**
- First, a protected router run of the umami deploy job prints its decoded claims, never the token. The role is created from those values.
- `ci exec` emits `::add-mask::` for every line of every value before starting the child. It passes the declared names, the workflow's derived values and a fixed runtime allowlist (`PATH`, `HOME` and the `GITHUB_*` names the deploy needs). Nothing goes to `$GITHUB_ENV`, outputs or artifacts.
- Workflow preflight steps that check secrets move inside the deploy process, which already validates its inputs.
- The umami GitHub copies stay until the first store-sourced deploy passes; then they are deleted.

**Execution note:** Test-first for `ci exec`: start from a failing test that a missing declared name stops the command before the child runs.

**Test scenarios:**
- Happy path: `ci exec` with injected OIDC and store replies runs the child with exactly the five umami names plus the allowlist, emits a mask for every line of every value, prints the accessor and run ID, and revokes its token.
- Error path: a sealed, unreachable or refusing store, and a missing input, each exit non-zero before the child runs, naming the cause and never a value.
- Error path: `ci exec` outside Actions refuses.
- Integration (live, protected): a router push run and a router manual dispatch both deploy from the store.
- Integration (live): a forced echo of a declared value in the deploy step shows `***` in the run log.
- Integration (live): logins with a wrong audience, another Environment, or another called workflow are refused. Claims that cannot be produced live (another repository, a non-`main` ref under a main-only Environment) are covered by local tests against crafted claims.
- Integration (live): with the store sealed, the deploy fails before SSH, and the vault status check and status snapshot still report.
- Integration (live): `infra auth reads` finds the pilot read from the accessor in the run log after the token is gone.
- Integration (live): reverting the umami workflow PR deploys from the GitHub copies; re-applying it deploys from the store.
- Dropped (Marcus, 2026-12-15): the "store restored from a post-Unit-1 snapshot" scenario is not needed; the live runs cover the pilot. The revert rehearsal was dropped as well.
- Not run: the live checks with the store sealed, here and in Unit 4. The unit tests cover the refusal before the child starts.

**Verification:**
- Umami deploys from the store on a router dispatch (run 49722590995; the push path is proven by vpn run 50975138612), every denial case is refused in the integration tests, and the umami GitHub copies are deleted.

- [x] **Unit 3: App-by-app rollout**

**Goal:** cliproxy, broker, vpn, keeweb, dashboard and traces deploy from the store, and their GitHub deploy copies are gone except the named exceptions. Done for all six (#2355; KeeWeb #2377, its copies deleted 2026-12-20).

**Requirements:** N1–N4, N6, N8.

**Dependencies:** Unit 2.

**Files:**
- Create: `apps/vault/config/roles/ci-<app>.json` per app (each `ci-<app>` policy is generated from the manifest).
- Modify: each `.github/workflows/deploy-<app>.yaml`, `.github/workflows/deploy.yaml`, `.github/workflows/cancel-superseded-dashboard-deploys.yaml`, each `packages/cli/src/commands/<app>/deploy.ts`, `.github/workflows/fro-bot.yaml`, `packages/cli/src/conventions.test.ts`.
- Modify: `packages/cli/src/commands/vpn/client.ts` and `apps/vpn/src/deploy.ts` (roster read and written in the store; no file fallback).
- Modify: per-app `AGENTS.md`, `docs/runbooks/vpn-egress-box.md`, `docs/runbooks/vault.md`.

**Approach:**
- Same shape as the pilot, one app per PR, each with its own claim capture. Order: cliproxy, broker, vpn, keeweb, dashboard, traces. Each PR changes that app's daily-report check in `fro-bot.yaml` to "the last deploy ran from the store".
- Shared records: `CLIPROXY_MANAGEMENT_KEY` is read by the cliproxy and broker roles, and its GitHub copy is deleted once both have migrated. `GATEWAY_VPC_IP` is read by the dashboard and gateway roles. `CLIPROXY_API_KEY` stays in GitHub for the monitor (see Scope Boundaries).
- **Decided (Marcus, 2026-12-15): `VPN_PEERS` stays a GitHub Environment secret; the store is not the roster's authority, and the seed, pending-key-pair and emergency-removal machinery below is not built.** The deploy step passes it to `ci exec` as a ci-only input. (Original design, not built:) VPN roster: the roster record lives at `kv/data/vpn/deploy`. Before cutover it is seeded from `apps/vpn/config/peers.json` and compared with the live `wg show` peers; a mismatch stops the cutover. `vpn client add|remove` then writes the record with a version check. A failed add keeps the generated key pair in a 0600 pending file that a retry reuses without new keys; a failed remove changes nothing and is rerun. A missing roster record is an error, never an empty roster. Emergency removal is a runbook gate: cancel any queued or running VPN deploy, CI or local, and confirm it has stopped; then remove the peer (on the host directly if the store is sealed); then run `vpn client remove` in the store; only then deploy again. After a store restore, removals made since the snapshot are re-applied before any VPN deploy.
- KeeWeb: the build and the SSH setup are separate steps; each runs through `ci exec` with only its own names.
- Dashboard and traces: multi-job workflows; only the deploy job gets `id-token: write`. Build and scan jobs never do. Derived values such as `TRACES_COLLECTOR_IMAGE` pass through `ci exec`.
- Dashboard: `cancel-superseded-dashboard-deploys.yaml` watches direct dashboard dispatches. The cutover moves it to router runs that target the dashboard, without cancelling router runs for other apps, or retires it explicitly.

**Test scenarios:**
- Per app: the conventions test pins that the deploy job alone holds `id-token: write`, its caller grants it, and its declared names match the app's exported list and the manifest.
- Integration (live, per app): a router run deploys from the store before the copies are deleted.
- Dashboard: a router dispatch with `version` and `digest` deploys that release; KeeWeb: a router dispatch with `deploy_nginx` applies the nginx config. (No `deploy_nginx` router input: any keeweb dispatch includes the nginx config; run 50937907088.)
- VPN: removing a peer, then running a CI deploy, leaves the peer removed. (Runs 50975138612 and 50977802194, with a throwaway peer.)
- VPN: a failed roster write keeps the pending key pair and a retry publishes it without new keys. (Not built: `VPN_PEERS` stays a GitHub secret.)
- VPN: a seeded roster that differs from the live peers stops the cutover. (Not built: `VPN_PEERS` stays a GitHub secret.)
- VPN: a peer removed on the host while the store is sealed stays removed after unseal, `vpn client remove` and a CI deploy; the same holds after a restore from a snapshot taken before the removal. (Not built: `VPN_PEERS` stays a GitHub secret.)
- VPN: a deploy that had already read the old roster is cancelled by the gate before the removal, and the next deploy reads the reconciled roster. (Not built: `VPN_PEERS` stays a GitHub secret.)
- Per app: a CI role for another app is refused `kv/data/vpn/address`.
- Per app: a role refuses a login from a run whose caller is not the router.

**Verification:**
- Each app's GitHub deploy copies are deleted after its first store-sourced deploy; the daily report shows no missing-secret findings for migrated apps.

- [x] **Unit 4: Gateway deploy inputs from the store**

**Goal:** The gateway deploy reads its inputs from the store, the host files are byte-identical to the stored values, and the workspace has no store credential or route.

**Requirements:** N1–N4, N8, N9.

**Dependencies:** Unit 3.

**Files:**
- Create: `apps/vault/config/roles/ci-gateway.json` (the `ci-gateway` policy is generated from the manifest).
- Modify: `.github/workflows/deploy-gateway.yaml`, `.github/workflows/deploy.yaml`, `.github/workflows/fro-bot.yaml`, `packages/cli/src/commands/gateway/deploy.ts`, `apps/gateway/src/deploy.ts` (export the input list), `packages/cli/src/conventions.test.ts`.
- Test: `apps/gateway/src/deploy.test.ts` (byte preservation), a workspace isolation check in the gateway post-deploy verification.
- Modify: `apps/gateway/AGENTS.md`, `docs/runbooks/vault.md`.

**Approach:**
- The stored PEM form is decided once: the import canonicalizes an escaped legacy PEM to real newlines with a final newline. The deploy's existing normalization stays.
- Optional and all-or-none input groups (operator listener, webhook pair, push quartet) keep "absent" distinct from "empty" in the record.
- Only the deploy job gets `id-token: write`; `build-images` and `scan-images` do not.
- The post-deploy check reports booleans only: the workspace's environment names, mounts and files hold no store token, no OIDC request credential and no deploy secret directory, and the workspace cannot reach `vault.fro.bot`.

**Test scenarios:**
- Happy path: a synthetic PEM and a synthetic multi-line value travel store → `ci exec` → deploy → SSH stdin → host file byte for byte, final newline included.
- Edge case: an escaped legacy PEM imports as the canonical form.
- Edge case: an absent optional group stays absent and an all-or-none group with one member missing fails as today.
- Integration (live): after a store-sourced deploy, a Discord mention gets a reply and a model call succeeds.
- Integration (live): the workspace isolation check passes, and a gateway restart with the store sealed keeps running on the delivered files.

**Verification:**
- The gateway deploys from the store, the isolation check passes, and the gateway GitHub deploy copies are deleted.

## System-Wide Impact

- **Interaction graph:** the router and every migrated callee, `infra <app> deploy` dispatch, `vault configure`, revoke-all, `auth reads`, `vpn client`, the gateway deploy, the daily report.
- **Error propagation:** a sealed or unreachable store fails migrated deploys before host changes. Running services are unaffected, because their runtime inputs stay on the hosts.
- **State lifecycle risks:** a restore brings back CI roles and KV versions as they were at the snapshot. The restore runbook reconciles them to the checked-in config before 443 reopens.
- **Unchanged invariants:** the vault's own workflows and inputs, the status snapshot, the backups and monitors, the Environment approval gates, and the gateway's runtime file contract.

## Risks & Dependencies

| Risk | Mitigation |
| --- | --- |
| A sealed store blocks every migrated deploy | Manual unseal runbook; the deploy fails before host changes; vault and status workflows stay independent. Accepted for one operator. |
| A role accepts a run it shouldn't | Exact bound claims captured from real runs; live and crafted-claim denial tests. |
| A store-sourced value appears in a public run log | `ci exec` masks every line of every value before the deploy starts; a live echo test. |
| The deploy job leaks a fetched input | Inputs stay inside one step and one child process; the job's steps are SHA-pinned trusted code from `main`, installed with `--frozen-lockfile --ignore-scripts`. |
| Restore resurrects tokens or a deleted role | Restore runbook: 443 closed, reconcile, revoke restored tokens, reissue the snapshot token. |
| A rotated value diverges from its GitHub copy before deletion | A rotation writes the GitHub copy too until the copies are deleted. |
| A stale CI deploy re-adds a removed VPN peer | The roster has one authority, the store, and a missing record is an error. |
| PEM bytes change between store and host | End-to-end byte test with a synthetic PEM. |
| Replay of a captured GitHub JWT | Declined — the JWT is a short-lived bearer credential available to every step of the deploy job. Exact claim binding and trusted, pinned job steps cover it; no replay denylist for one operator. |

## Documentation / Operational Notes

- Update `docs/runbooks/vault.md` (CI roles, claim capture, kill switch, restore reconciliation, rotation before copies are deleted), root `AGENTS.md` notes for each migrated app's secrets, and each app's `AGENTS.md`.
- A changeset for each CLI-facing unit.
- Each workflow change is a CI/CD change and needs the operator's approval before it merges.

## Sources & References

- **Origin document:** [docs/brainstorms/2026-12-04-cli-signin-secret-store-requirements.md](../brainstorms/2026-12-04-cli-signin-secret-store-requirements.md)
- Predecessor plan: `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md`, recorded as active; this plan supersedes its R21 for the migrated workflows.
- Related past work: `docs/plans/2026-06-30-001-feat-harness-credential-broker-plan.md`, recorded as completed. Same claim pinning, different credential: the broker mints one CLIProxyAPI key and stays as it is.
- External docs: listed under External References.
