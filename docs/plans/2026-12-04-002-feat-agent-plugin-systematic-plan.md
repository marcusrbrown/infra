---
title: "feat: Sync Systematic routing profiles to Fro Bot repositories with agent plugin systematic"
type: feat
status: active
date: 2026-12-04
---

# feat: Sync Systematic routing profiles to Fro Bot repositories with agent plugin systematic

## Overview

A new `infra agent plugin systematic` command publishes a named Systematic routing profile from the operator's user config as each target repository's `FRO_BOT_SYSTEMATIC_CONFIG` variable, driven by a committed repository-to-profile mapping. It validates every payload before the first write, reports drift and wiring gaps, and is offered from `infra agent setup` for the repository being set up.

## Problem Frame

Fro Bot runs Systematic with one model for every agent unless the run receives a Systematic profile. `marcusrbrown/systematic` now passes `vars.FRO_BOT_SYSTEMATIC_CONFIG` to the `fro-bot/agent` Action's `systematic-config` input, which writes user-level `systematic.json` on the runner. Its first routed review ran reviewers on a lighter model and the explorer on the smallest one, while the root kept the Action's `model` input.

Routing profiles already live in the operator's `~/.config/opencode/systematic.jsonc`. Copying one into 24 repositories by hand drifts immediately, and a committed project file cannot carry routing: Systematic treats per-agent `model` and `variant` as user-owned. Of the 24 repositories that run Fro Bot, only `marcusrbrown/systematic` passes `systematic-config` today, so the variable does nothing elsewhere until that repository's `fro-bot/agent` step gains one input line.

## Requirements Trace

- R1. Publish a named profile from the operator's user config as `FRO_BOT_SYSTEMATIC_CONFIG` on each mapped repository, as strict JSON `{"profile":"<name>","profiles":{"<name>":<body>}}` carrying only that profile.
- R2. Choose each repository's profile from a committed mapping file; `--repo` limits a run or names a repository the committed file must not list, and `--profile` names the profile for `--repo` targets.
- R3. Validate every payload before any write: the profile exists, it conforms to Systematic's published config schema, every model uses an allowed provider, and every model id is well-formed.
- R4. Report per repository whether the variable is unchanged, created, updated, failed or skipped; `--plan` reports without writing.
- R5. Report, without changing anything, whether each `fro-bot/agent` step passes `systematic-config` from the variable, following local composite actions, and flag conditions that would stop the profile from applying.
- R6. Offer the profile from interactive `infra agent setup` for the repository being set up, checked against the providers setup installs.
- R7. Pilot on `marcusrbrown/infra` and `marcusrbrown/systematic`, confirmed by a routed run's per-agent models.

## Scope Boundaries

- Report-only for wiring: the command never edits a target repository's workflows.
- No organization-level variables.
- No credentials: the payload is routing only, and secrets stay with `agent setup`.
- No deletion: removing a repository from the mapping leaves its variable in place; the runbook covers deleting it by hand.
- No changes to `fro-bot/agent` or Systematic.
- `agent storage` and `cliproxy setup` behavior is unchanged.

### Deferred to Separate Tasks

- Wiring the remaining 22 Fro Bot repositories: one-line PR per repository, at the operator's pace after the pilot.
- Orphan detection or a `--prune` mode: only if removing repositories from the mapping becomes common.

## Context & Research

### Relevant Code and Patterns

- `packages/cli/src/commands/agent/storage.ts`: writes non-secret `FRO_BOT_S3_*` variables; split into a prepare step (all checks, no writes) and an apply step; `--plan` with a `--dry-run` alias; partial-write reporting.
- `packages/cli/src/commands/agent/setup-core/gh.ts`: `runGh`, `runCommand`, `applyGhValue`, `assertRepoAccess`, `listExistingGhNames`; the seam tests mock.
- `packages/cli/src/commands/agent/setup-core/workflow-analyzer.ts`: `findFroBotAgentStepBodies`, `analyzeFroBotWorkflow`, `interpretGhContentResult`; per-step analysis of `fro-bot.yaml` that distinguishes a 404 from an unreachable repository. It does not follow composite actions.
- `packages/cli/src/commands/agent/setup-core/providers.ts`: `PROVIDER_ORDER`, `MODEL_ID_RE`.
- `packages/cli/src/commands/agent/setup-core/index.ts`: `runSetupCommand` with interactive and non-interactive plans, key rollback, and written-name readback.
- `packages/cli/src/commands/agent/setup.ts`: registers the agent group's commands.
- `packages/cli/src/conventions.test.ts`: `AGENT_MUTATING_COMMANDS`, `SENSITIVE_MCP_COMMANDS`, MCP allowlist rules.
- Systematic side: `marcusrbrown/systematic` `.github/actions/fro-bot-agent/action.yml` and `.github/workflows/fro-bot.yaml` (the wiring this command reports on); fleet inventory in `fro-bot/.github` `metadata/repos.yaml`.

### Institutional Learnings

- `docs/solutions/integration-issues/systematic-jsonc-trailing-comma-fails-scheduled-run-plugin-gate-2026-11-08.md`: a trailing comma in Systematic config failed the Fro Bot plugin gate. Emit the variable with `JSON.stringify`, never raw JSONC.
- `docs/solutions/workflow-issues/opencode-v2-gateway-rollout-deploy-checks-do-not-prove-provider-routing-2026-10-31.md`: static checks do not prove provider routing. The pilot needs a real routed run.
- `docs/plans/2026-05-27-001-fix-cliproxy-setup-gate-reliability-plan.md`, recorded as completed: an empty or failed listing is not proof that no value exists; readback detects visibility failures, not a prior clobber.
- Systematic `docs/solutions/best-practices/share-one-composite-agent-step-between-the-headless-and-interactive-workflows-2026-11-13.md`: a missing input silently selected a default model. The wiring check distinguishes input present, variable referenced, and value consumed.
- Systematic `docs/plans/2026-09-04-002-feat-model-config-profiles-plan.md`, recorded as completed: an unknown profile selector warns and falls back at runtime. This command rejects a missing profile instead, so a typo cannot publish a default.

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "extend",
  "scope": "marcusrbrown/infra: packages/cli (src/commands/agent, src/commands/traces, src/commands/vpn, scripts), packages/shared, .github (settings.yml, workflows), apps/agent, apps/gateway/upstream.json",
  "freshness": {
    "vcs_reference": "26342c605447c1000ed3361b1b514915dd75ff3e"
  },
  "budget": {
    "max_search_passes": 8,
    "max_candidate_inspections": 12,
    "exhausted": false
  },
  "candidates": [
    {
      "path_or_symbol": "packages/cli/src/commands/agent/storage.ts (prepareStorageSetup, applyStorageSetup, runStorageSetup)",
      "description": "Verifies preconditions, then writes non-secret FRO_BOT_S3_* repository variables via gh, with --plan and partial-write reporting; single repository",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/agent/setup-core/gh.ts (runGh, runCommand, applyGhValue, listExistingGhNames, assertRepoAccess)",
      "description": "gh subprocess boundary with timeout, redaction and variable/secret apply",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/agent/setup-core/workflow-analyzer.ts (findFroBotAgentStepBodies, analyzeFroBotWorkflow, interpretGhContentResult)",
      "description": "Report-only per-step analysis of a target repository's fro-bot.yaml; checks credential inputs only and does not follow composite actions",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/agent/setup-core/providers.ts (PROVIDER_ORDER, MODEL_ID_RE)",
      "description": "Provider ids and model-id format",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/agent/workflow-verify.ts (verifyWorkflow, inspectWorkflow)",
      "description": "Storage-specific job-graph and environment verifier",
      "disposition": "insufficient",
      "insufficiency_reason": "Checks the storage job graph and OIDC reachability, not an optional input on agent steps"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/agent/setup-core/index.ts (runSetupCommand)",
      "description": "Writes FRO_BOT_MODEL and model credentials for one repository with collision gates",
      "disposition": "extend"
    }
  ]
}
```

## Key Technical Decisions

- **Command shape:** a new `agent plugin` group with a `systematic` subcommand, so later plugins get siblings and `agent storage` is untouched.
- **Mapping file:** committed JSON at `apps/agent/systematic-profiles.json` (repository → profile name), the Fro Bot provisioning home. Private repository names stay out of it; `--repo` with `--profile` covers them. The command finds the file from the checkout root when run from source; the published bundle cannot locate a checkout, so there `--map` is required.
- **User config parsing:** `Bun.JSONC`, which parses the operator's file including trailing commas, with no new dependency. The `engines.bun` floor rises to the first release that ships it.
- **Schema validation:** fetch Systematic's published JSON Schema (`https://fro.bot/systematic/schemas/v3/systematic-config.schema.json`) and convert it with Zod's `fromJSONSchema`. It rejects unknown agents and non-routing fields, and all current profiles pass. Fetch failure fails the run; `--schema-file` substitutes a local copy for offline use. Skipping validation is not offered.
- **Provider allowlist:** `anthropic` and `openai` by default, the providers Fro Bot's CI auth carries; `--providers` widens it for a repository with other credentials. Setup uses the providers it is installing. Model ids are checked for format without naming providers, then the provider prefix is checked against the allowlist; the existing `MODEL_ID_RE` hard-codes three providers and is not reused for this.
- **Models checked:** every agent and category's `model`, `opencode.model` and `pi.model`; a null value means inherit and is skipped.
- **Variable write:** `applyGhValue`, which passes the value with `--body` like infra's other variables. The payload is routing only and holds no secrets.
- **Drift:** `gh variable list --json` returns current values, so the command compares the parsed current payload with the desired one and writes only on a difference.
- **Fail before writing:** all mapping entries and payloads are resolved and validated first; any validation failure aborts the run with no writes. Write failures after that point are per repository and reported at the end.
- **Setup integration order:** setup validates the chosen profile before confirmation and writes it only after credentials and `FRO_BOT_MODEL` succeed. A profile write failure reports partial success and never enters setup's key rollback.

## Open Questions

### Resolved During Planning

- Where the command lives: infra, not the public Systematic CLI, since the variable is Fro Bot plumbing.
- How wiring gaps are handled: report only; the pilot wires its repositories by hand.
- How a repository's profile is chosen: the committed mapping file, with `--repo` for limits and private repositories.

### Deferred to Implementation

- The first Bun release with `Bun.JSONC`: sets the `engines.bun` floor.
- The first `fro-bot/agent` release that declares `systematic-config`: sets the pin threshold the wiring report flags. v0.161.0 has it.
- Exit code values: follow the existing CLI convention for partial failure.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

```mermaid
flowchart TD
  A[mapping file + --repo] --> B[resolve targets]
  U[user systematic.jsonc] --> C[resolve profile per target]
  B --> C
  C --> D[build payload JSON]
  D --> E{schema + providers + model ids}
  E -- any invalid --> X[abort, no writes]
  E -- all valid --> F[read current variable per repo]
  F --> G[diff: unchanged / create / update]
  G -- --plan --> R[report]
  G --> H[gh variable set + readback]
  H --> R
  B --> W[wiring report per fro-bot/agent step]
  W --> R
```

## Implementation Units

- [ ] **Unit 1: Profile payload and validation**

**Goal:** Turn a profile name and the user config into a validated payload.

**Requirements:** R1, R3

**Dependencies:** None

**Files:**
- Create: `packages/cli/src/commands/agent/plugin/systematic-profile.ts`
- Test: `packages/cli/src/commands/agent/plugin/systematic-profile.test.ts`
- Modify: `packages/cli/package.json` (`engines.bun` floor)

**Approach:**
- Read the user config path (default `~/.config/opencode/systematic.jsonc`, then `.json`) with `Bun.JSONC`.
- A missing profile is an error naming the available profiles.
- The payload carries only `profile` and that profile's body, serialized with `JSON.stringify`.
- Validate with the fetched or file-supplied schema, then the model-id format and provider allowlist over every `model`, `opencode.model` and `pi.model` under `categories.*` and `agents.*`.
- Reject a payload over GitHub's 48 KB variable limit.

**Patterns to follow:**
- Zod parsing of external data as in `setup-core/gh.ts`; `PROVIDER_ORDER` naming in `setup-core/providers.ts`.

**Test scenarios:**
- Happy path: the operator's `mixed` profile from a JSONC fixture with comments and trailing commas → payload with exactly `profile` and `profiles.mixed`.
- Error path: unknown profile name → error lists available names; nothing else is returned.
- Error path: a profile with an `opencode-go/*` model under the default allowlist → rejected naming the agent and model; accepted with `--providers anthropic,openai,opencode-go`.
- Error path: a profile with a non-routing key (`permission`) or an unknown agent → schema rejection.
- Error path: malformed model id → rejected.
- Error path: an agent whose `opencode.model` uses a disallowed provider while its `model` is allowed → rejected naming the nested field.
- Edge case: `model: null` (inherit) → skipped, not rejected.
- Happy path: `--providers` adding a provider outside `PROVIDER_ORDER` → its models pass the format and allowlist checks.
- Error path: schema fetch fails → error; with a schema file supplied → validates offline.
- Edge case: user config contains other profiles and top-level keys → none appear in the payload.

**Verification:**
- Every current profile in the operator's config validates or fails for a stated reason.

- [ ] **Unit 2: Wiring report**

**Goal:** Report whether each `fro-bot/agent` step in a target repository passes the profile.

**Requirements:** R5

**Dependencies:** None

**Files:**
- Modify: `packages/cli/src/commands/agent/setup-core/workflow-analyzer.ts`
- Test: `packages/cli/src/commands/agent/setup-core/workflow-analyzer.test.ts`

**Approach:**
- For each workflow step that uses `fro-bot/agent@` directly or through a local `uses: ./.github/actions/...` composite, report one state: wired (passes `systematic-config` from `vars.FRO_BOT_SYSTEMATIC_CONFIG`), missing, other value, intentionally separate (the workflow writes its own Systematic config before the agent step, as `connect.yaml` does), or unknown (fetch failed).
- Attach notes to a step or repository: a pin older than the first release with the input, and a committed `.systematic.jsonc`, `.systematic.json` or `.opencode/systematic.jsonc` that sets `profile`.
- Separate from the credential-input check; existing results are unchanged.

**Patterns to follow:**
- `findFroBotAgentStepBodies` and `interpretGhContentResult` for fetch outcomes.

**Test scenarios:**
- Happy path: systematic-style workflow calling a local composite that forwards the input → wired.
- Happy path: direct `fro-bot/agent@` step with the input → wired; without → missing.
- Edge case: workflow with three agent steps where one lacks the input → per-step results, one missing.
- Edge case: workflow that writes `systematic.jsonc` before its agent step → intentionally separate.
- Edge case: committed project config with `profile` → flagged.
- Error path: workflow fetch returns an access error → unknown, not missing.
- Integration: existing `analyzeFroBotWorkflow` credential results are identical for current fixtures.

**Verification:**
- Running the report against the systematic repository shows its Fro Bot workflow wired and Connect separate.

- [ ] **Unit 3: `agent plugin systematic` command**

**Goal:** Sync mapped repositories with prepare, plan and apply phases.

**Requirements:** R1, R2, R3, R4, R5

**Dependencies:** Unit 1, Unit 2

**Files:**
- Create: `packages/cli/src/commands/agent/plugin/index.ts`
- Create: `packages/cli/src/commands/agent/plugin/systematic.ts`
- Create: `apps/agent/systematic-profiles.json`
- Modify: `packages/cli/src/commands/agent/setup.ts` (register the group)
- Test: `packages/cli/src/commands/agent/plugin/systematic.test.ts`

**Approach:**
- Options: `--map`, `--repo` (repeatable or comma list), `--profile`, `--user-config`, `--providers`, `--schema-file`, `--plan` with `--dry-run` alias.
- `--profile` applies to every `--repo` target and overrides the mapping; it is required when a `--repo` target is unmapped, and invalid without `--repo`.
- Prepare: load mapping, resolve targets, build and validate every payload, check repository access, read current values. Any validation failure ends the run before writes.
- Apply: for each changed repository, set the variable through `applyGhValue` and read it back; record per-repository outcomes.
- Report: one line per repository (unchanged, created, updated, failed, skipped) plus its wiring summary; nonzero exit on any failure.

**Patterns to follow:**
- `storage.ts` prepare/apply split, `--plan` semantics, partial-write message.

**Test scenarios:**
- Happy path: two mapped repositories, one without the variable and one with a different value → created and updated, both read back.
- Happy path: re-run with no change → unchanged, no `variable set` call.
- Edge case: `--repo` limits to one mapped repository.
- Edge case: `--repo` naming an unmapped repository with `--profile` → synced; the mapping file is unchanged. Without `--profile` → error before any write.
- Edge case: `--repo` naming a mapped repository with a different `--profile` → the `--profile` value is written.
- Error path: `--profile` without `--repo` → usage error.
- Error path: `--map` omitted outside a checkout → error naming `--map`.
- Edge case: `--plan` → full report, no `variable set` call.
- Error path: one mapping entry names a missing profile → run aborts before any write.
- Error path: one repository's write fails after another succeeded → failure reported, success kept, exit nonzero.
- Error path: readback differs from the written value → reported as failed.
- Error path: repository inaccessible → skipped with reason, others proceed.

**Verification:**
- `--plan` against the real mapping lists the pilot repositories with correct current state.

- [ ] **Unit 4: Offer the profile from `agent setup`**

**Goal:** Let interactive setup publish a profile for the repository being set up.

**Requirements:** R6

**Dependencies:** Unit 1, Unit 2, Unit 3

**Files:**
- Modify: `packages/cli/src/commands/agent/setup-core/index.ts`
- Test: `packages/cli/src/commands/agent/setup-core/index.test.ts`

**Approach:**
- Interactive `agent setup` with the OpenCode harness only, after repository and provider selection: offer the profile picker, preselecting the mapped profile when the mapping file is found from the checkout root. Choices: a profile, skip (variable untouched), cancel (exit before writes).
- Validate the chosen profile against the providers setup will install, before the confirmation prompt; a profile that needs a provider setup is not installing stops here.
- Show the variable diff and wiring status in the setup plan.
- After credentials and `FRO_BOT_MODEL` succeed, write and read back the variable. A failure reports partial success, points to `agent plugin systematic --repo <repo> --profile <name>`, exits nonzero, and does not trigger key rollback.
- A profile differing from the mapping is a one-off; setup warns that the next fleet sync restores the mapped one and never edits the mapping.
- Non-interactive setup, `--dry-run`, and `cliproxy setup` are unchanged.

**Patterns to follow:**
- `buildInteractivePlan` and the written-name readback in `runSetupCommand`.

**Test scenarios:**
- Happy path: interactive setup with anthropic and openai, mapped profile preselected, accepted → credentials, model, then profile written in that order.
- Edge case: unmapped repository, or no mapping file found → picker lists local profiles with no preselection.
- Edge case: skip → no profile write, existing variable untouched.
- Error path: anthropic-only setup with a profile that routes to openai → stopped before any write with the offending agents named.
- Error path: profile write fails after credentials succeed → partial success reported, no key rollback, nonzero exit.
- Edge case: non-interactive setup and `cliproxy setup` → no picker, no profile write.
- Edge case: user config missing → picker explains and offers credential-only setup.

**Verification:**
- Existing setup tests pass unchanged; new tests cover the picker paths.

- [ ] **Unit 5: Registration, docs and runbook**

**Goal:** Register the command everywhere the repository requires and document operation.

**Requirements:** R1–R6

**Dependencies:** Unit 3, Unit 4

**Files:**
- Modify: `packages/cli/src/__snapshots__/cli.test.ts.snap`
- Modify: `packages/cli/src/conventions.test.ts` (`AGENT_MUTATING_COMMANDS`; sensitive MCP list)
- Modify: `opencode.jsonc` (matching MCP deny entry)
- Modify: `AGENTS.md`, `packages/cli/AGENTS.md`, `packages/cli/README.md`, `ARCHITECTURE.md`
- Create: `docs/runbooks/agent-plugin-systematic.md`
- Create: `.changeset/<name>.md`

**Approach:**
- Runbook: prerequisites (gh auth, user config), mapping edits, `--plan` first, the one-line wiring for a repository's `fro-bot/agent` step, how to confirm a routed run, one run at a time, and deleting the variable by hand (`gh variable delete FRO_BOT_SYSTEMATIC_CONFIG`) when a repository leaves the mapping.

**Test scenarios:**
- Test expectation: none beyond the updated help snapshot and conventions test — registration and documentation only.

**Verification:**
- Help snapshot and conventions tests pass; the command stays out of the MCP allowlist.

- [ ] **Unit 6: Pilot rollout**

**Goal:** Prove routing end to end on two repositories.

**Requirements:** R7

**Dependencies:** Unit 3, Unit 5

**Files:**
- Modify: `apps/agent/systematic-profiles.json` (`marcusrbrown/infra` and `marcusrbrown/systematic` → `mixed`)
- Modify: `.github/workflows/fro-bot.yaml` (pass `systematic-config` on both `fro-bot/agent` steps)

**Approach:**
- Run `--plan`, then sync. `marcusrbrown/systematic` should report unchanged or updated with wiring complete.
- Infra's own workflow change is a CI change and goes in this PR with the operator's approval.
- Confirm from the first routed infra run's traces that subagents use their profile models and the root keeps the `model` input.

**Test scenarios:**
- Test expectation: none in code — verified by the routed run's per-agent models.

**Verification:**
- Wiring report shows both repositories wired; a routed infra run shows profile models on subagents.

## System-Wide Impact

- **Interaction graph:** writes one repository variable per target; the `fro-bot/agent` Action reads it only where a step passes `systematic-config`.
- **Error propagation:** validation errors stop the run before writes; write errors are per repository; setup keeps credential success separate from profile outcome.
- **State lifecycle risks:** concurrent runs can overwrite each other; the runbook says one run at a time. A repository removed from the mapping keeps its variable until it is deleted by hand.
- **Unchanged invariants:** `agent storage`, `cliproxy setup`, non-interactive `agent setup`, and the existing credential-input wiring check behave as before.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| Published schema (major `v3`) drifts from the Systematic version a runner installs | Validation catches structure; the pilot's routed run confirms behavior |
| A profile valid by schema names a model the repository's credentials cannot serve | Provider allowlist; setup checks installed providers; routed-run verification for new models |
| Partial fleet write | Per-repository outcomes and nonzero exit; re-running converges |
| Operator config absent on another machine | Clear error with the path searched; `--user-config` override |
| Prompt content via the variable | Declined — only the repository owner can set variables, and that access already covers workflows and secrets |

## Documentation / Operational Notes

- Runbook covers the sync, the one-line wiring, and routed-run confirmation.
- The remaining 22 repositories are wired one PR at a time after the pilot.

## Sources & References

- Related code: `packages/cli/src/commands/agent/storage.ts`, `packages/cli/src/commands/agent/setup-core/`
- Related past work: `docs/plans/2026-08-01-001-feat-agent-s3-durable-storage-plan.md`, recorded as completed. This plan reuses its variable-writing and verify-not-mutate shape for a multi-repository sync.
- Related PRs: marcusrbrown/systematic#1637 (Fro Bot routes subagents from `FRO_BOT_SYSTEMATIC_CONFIG`)
- External: `https://fro.bot/systematic/schemas/v3/systematic-config.schema.json`
