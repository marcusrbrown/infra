# Agent Systematic Routing Profiles

This runbook covers publishing a Systematic routing profile to repositories that run `fro-bot/agent`: the publish command, the one-line workflow wiring each repository needs, confirming a routed run, and removing a repository. The command writes one non-secret repository variable per target and never edits a repository's workflows.

Systematic treats per-agent `model` and `variant` as user-owned, so a committed project file cannot carry routing. The `fro-bot/agent` Action takes the profile from its `systematic-config` input (first released in `v0.36.0`) and writes it as user-level `systematic.json` on the runner. The command publishes the profile as the repository variable `FRO_BOT_SYSTEMATIC_CONFIG`; a step passes it to the Action.

---

## How it works

The variable holds strict JSON: `{"profile":"<name>","profiles":{"<name>":<body>}}`. It carries only the chosen profile, copied from `~/.config/opencode/systematic.jsonc`. Other profiles and top-level keys in that file never leave the machine. The payload is routing only and holds no credentials.

Each run has two phases:

1. **Prepare.** Resolve targets, load the user config and the schema once, and validate every payload. Then, per repository, check access and read the current value. Any validation failure ends the run before the first write.
2. **Apply** (skipped with `--plan`). Set the variable for each repository whose value differs, then read it back. A write failure affects only that repository; the run reports it and exits `1`. Re-running converges.

Validation covers:

- the profile exists in the user config (a missing name is an error that lists the available profiles; Systematic itself would silently fall back to a default);
- the profile conforms to Systematic's published config schema (`https://fro.bot/systematic/schemas/v3/systematic-config.schema.json`), which rejects unknown agents and non-routing fields;
- every `model`, `opencode.model` and `pi.model` under `categories.*` and `agents.*` is well-formed (`null` means inherit and is skipped) and uses an allowed provider; and
- the payload fits GitHub's 48 KB variable limit.

The published schema is the latest one. A repository's pinned `fro-bot/agent` may load an older Systematic, so the command also checks the profile against that version (see [Version check](#version-check)).

---

## Prerequisites

1. `gh` is installed and authenticated as an account that can set variables on every target repository. Run `gh auth status` first. A repository `gh` cannot reach is reported as skipped, not failed, and still makes the run exit `1`.
2. The profile exists in `~/.config/opencode/systematic.jsonc` (or `.json`). Pass `--user-config PATH` to read another file. The file may contain comments and trailing commas.
3. Bun 1.3.6 or later. The command reads the config with `Bun.JSONC`.
4. Name the target. `--repo OWNER/REPO` and `--profile NAME` are both required. A run with neither, or with only one, prints a usage error naming both flags and exits `1` before any `gh` call.

   ```bash
   bunx @marcusrbrown/infra agent plugin systematic --help
   ```

   From a checkout of `marcusrbrown/infra`, run `bun packages/cli/src/cli.ts agent plugin systematic` instead.

The command fetches the schema over HTTPS on every run and fails if it cannot. Pass `--schema-file PATH` with a local copy to work offline. Validation cannot be skipped.

---

## Choosing targets

The command holds no repository list. Name each target on the command line:

```bash
bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile mixed
```

`--repo` is repeatable and accepts a comma list. `--profile` applies to every `--repo` target, so publish one profile per run. Each flag is an error without the other. There is no committed repository-to-profile file and no `--map` option; keep your own list of targets outside the repository.

---

## Publishing

Run `--plan` first. It does the whole prepare phase, including reading current values, and writes nothing:

```bash
bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile mixed --plan
```

Each repository gets one line, `OWNER/REPO  profile=NAME  <outcome>`, where the outcome is one of:

| Outcome                    | Meaning                                                                  |
| -------------------------- | ------------------------------------------------------------------------ |
| `unchanged`                | The current value parses to the same payload; no write is made           |
| `created` / `would create` | The variable did not exist                                               |
| `updated` / `would update` | The value differs (a note says when the current value is not valid JSON) |
| `FAILED: …`                | A listing, write or readback failed                                      |
| `skipped: …`               | The repository is unreachable and was not updated; the others proceed   |

Then publish:

```bash
bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile mixed
```

The exit code is `1` when any repository failed or was skipped, or the run stopped before writing. The report still prints every outcome, and the repositories that could be updated are. An exit `0` means every repository is `unchanged`, created or updated. After a partial failure the report says how many variables were written and kept.

Providers default to `anthropic` and `openai`, the providers Fro Bot's CI auth carries. A repository with other credentials needs a wider list, for example `--providers anthropic,openai,opencode-go`. A model whose provider is not on the list is rejected with the agent and model named.

**Run one publish at a time.** GitHub variables have no lock or compare-and-swap, so concurrent runs against the same repository resolve last-write-wins.

### Machine-readable output

`--json` prints one JSON object on stdout in place of the text report, for agents and scripts. It works with `--plan` and with a real publish:

```bash
bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile mixed --plan --json
```

```json
{
  "version": 1,
  "mode": "plan",
  "repos": [
    {
      "repo": "OWNER/REPO",
      "profile": "mixed",
      "outcome": {"kind": "updated", "applied": false},
      "wiring": {
        "kind": "checked",
        "summary": {"wired": 1, "missing": 0, "other-value": 0, "intentionally-separate": 0, "unknown": 0},
        "report": {"repo": "OWNER/REPO", "listing": {"kind": "listed"}, "workflows": [], "repoNotes": []}
      }
    }
  ]
}
```

- `outcome.kind` is `unchanged`, `created`, `updated`, `failed` or `skipped`. `created` and `updated` carry `applied` (`false` in plan mode) and an optional `note`; `failed` and `skipped` carry `reason`, and `failed` may add `outcomeUnknown: true` when a write may have landed.
- `wiring.kind` is `checked` (with the per-workflow, per-step `report` and a `summary` of counts by state) or `failed` (with `reason`).
- `versionCheck` lists one entry per agent step that would receive the profile: `{label, agentRef?, agentVersion?, systematicVersion?, verdict}`, where `verdict` is `{kind: "parses"}`, `{kind: "rejected", issues: [{path, code, keys?}]}` or `{kind: "unknown", reason}`. `agentRef` is the exact ref the constants were read at and `agentVersion` is the display label. It is empty when the repository has no such step.
- `version` changes only when a field is renamed, retyped or removed.
- Stdout holds the JSON and nothing else. A run that stops before any write (a bad flag, a profile that does not validate) prints its message on stderr, prints nothing on stdout and exits `1`. The exit code follows the same rules as the text report, so a failed or skipped repository still exits `1` after the JSON is printed.

---

## Wiring a repository

The variable does nothing until a `fro-bot/agent` step passes it. The command only reports this; the change is a one-line PR in each repository:

```yaml
- uses: fro-bot/agent@<pinned SHA> # v0.36.0 or later
  with:
    systematic-config: ${{ vars.FRO_BOT_SYSTEMATIC_CONFIG }}
```

A workflow that calls the Action through a local composite (`uses: ./.github/actions/...`) must declare a `systematic-config` input on the composite and forward it to `fro-bot/agent`. The report follows local composites, including composites in nested directories (`./.github/actions/team/inner`) and composites that call other local composites (up to four levels, with cycle detection). A composite that calls the Action more than once gets one report line per `fro-bot/agent` step, each naming the workflow step, the composite file and the composite step. A local path that cannot be followed (it climbs out of the repository or carries an `@ref`), a composite that cannot be read, repeats an earlier one or nests deeper than four levels is `unknown`, never "no agent step". A repository that runs its own root action with `uses: ./` (as `fro-bot/agent` does) counts each such step as an agent step, not a composite, when its root `action.yml` or `action.yaml` is a non-composite action that declares the `systematic-config` input; an unwired one carries a "local action" note in place of a pin note. Only a `uses: ./` step written directly in a workflow is recognized this way; a local composite that itself calls `uses: ./` is not counted.

### Reading the wiring report

Under each repository line the report summarizes the state of every `fro-bot/agent` step, direct or through a local composite. It lists each direct step that is not `wired`, and every step reached through a composite, wired or not, because the caller step alone cannot tell a composite's steps apart:

```text
    - .github/workflows/fro-bot.yaml job fro-bot step 1 "Wrapper" via .github/actions/two-agents/action.yml step 1 "Review": wired
    - .github/workflows/fro-bot.yaml job fro-bot step 1 "Wrapper" via .github/actions/two-agents/action.yml step 2 "Triage": missing (no systematic-config input)
```

A composite step without a `name:` is identified by its position only (`step 3`).

When the composite reaches the agent through other composites, the line names every hop, outermost first, so a wrapper that calls one action from two steps gives two different lines:

```text
    - .github/workflows/fro-bot.yaml job fro-bot step 1 "Wrapper" via .github/actions/wrapper/action.yml step 1 "Review" via .github/actions/inner/action.yml step 1 "Run agent": wired
    - .github/workflows/fro-bot.yaml job fro-bot step 1 "Wrapper" via .github/actions/wrapper/action.yml step 2 "Triage" via .github/actions/inner/action.yml step 1 "Run agent": missing (no systematic-config input)
```

In `--json`, `composite` and `compositeStep` stay the innermost hop (the file and step that hold the `fro-bot/agent` call), and the optional `via` array lists the hops above it as `{composite, step}` objects. `via` is absent when the workflow step calls that composite directly.

| State | Meaning |
| --- | --- |
| `wired` | The step passes `systematic-config` from `vars.FRO_BOT_SYSTEMATIC_CONFIG` |
| `missing` | The step has no `systematic-config` input. Add the line above |
| `other-value` | The step passes something else; the report prints it. Confirm that is intended |
| `intentionally-separate` | The workflow writes its own Systematic config before the agent step (as `connect.yaml` in `marcusrbrown/systematic` does). The variable is not meant to apply there |
| `unknown` | A workflow, the listing or a composite could not be fetched, or composites nest in a cycle or deeper than four levels. The reason is printed. This is not evidence of `missing`; re-run |

Notes attach to a step or repository:

- **Old pin.** The `fro-bot/agent` pin predates `v0.36.0`, the first release with the input. Update the pin.
- **Unverified pin.** The pin is a SHA with no version comment, so the command cannot tell whether it has the input. Add the `# vX.Y.Z` comment.
- **Project config sets `profile`.** A committed `.systematic.jsonc`, `.systematic.json`, `.opencode/systematic.jsonc` or `.opencode/systematic.json` sets `profile`. Check that it does not override the published profile.
- **Project config sets `"profile": null`.** The same files set `profile` to an explicit `null`. Systematic reads that as a choice of the base config, so it disables the published profile for that repository. An absent `profile` key raises no note.

---

## Version check

Systematic's profile schema is strict over the bundled agent names, so a Systematic release that predates an agent rejects a profile naming it. The plugin then fails to load and the Fro Bot run dies with `Required OpenCode plugin(s) not active: systematic (failed)`. This happened with `fro-bot/agent` `v0.157.1` to `v0.158.1`, which load Systematic `3.39.0`: it rejects the agents `3.40.0` added (`orchestrator`, `oracle`, `councillor`, `explorer`, `designer`, `fixer`).

For each agent step that is `wired` or `missing`, the command follows the pin to the schema that step's run uses. Resolution uses the ref that runs, the exact text after `@` in `uses:`. The trailing `# vX.Y.Z` comment is only a display label and never decides anything, so a stale comment cannot hide an old commit:

1. **Systematic version.** `DEFAULT_SYSTEMATIC_VERSION` in `packages/runtime/src/shared/constants.ts` of `fro-bot/agent`, read at that exact ref. A full SHA is read as a SHA. A tag or branch is read as written (`v0.161.1-rc.1` and `release/v0.161.1` are read as those refs, not as `v0.161.1`). A floating ref such as `main` or `v0` is read at its current commit.
2. **Schema.** `docs/public/schemas/v3/systematic-config.schema.json` in `marcusrbrown/systematic` at that version's tag, compiled the same way as the published schema, and the payload parsed against it.

A step that runs the repository's own action (`uses: ./`) names no release, so it is `unknown`. An abbreviated SHA is `unknown` too: GitHub Actions only accepts a full SHA in `uses:`, so pin the full 40 characters.

Each read is cached for the run. The report shows one line per checked step, naming the release label and the short ref that was read:

```text
    - .github/workflows/fro-bot.yaml job fro-bot step 1 "Run Fro Bot": WARNING fro-bot/agent v0.158.1 (1111111) loads Systematic 3.39.0, which cannot parse this profile (profiles.mixed.agents unrecognized_keys (orchestrator, explorer)). Update fro-bot/agent to a release that loads a newer Systematic.
    - .github/workflows/fro-bot.yaml job fro-bot step 1 "Run Fro Bot": fro-bot/agent v0.161.1 loads Systematic 3.40.2, which parses this profile
    - .github/workflows/fro-bot.yaml job fro-bot step 1 "Run Fro Bot": version check skipped (abbreviated SHA 2222222 cannot be resolved; pin the full 40-character SHA)
```

The message names the schema path, the Zod code and, for unrecognized keys, the key names. It never prints a value from the profile.

- **Plan.** A rejection is a warning. The outcome and the exit code do not change.
- **Apply.** A rejection fails that repository before any write, and the run exits `1`. The others proceed. A repository whose variable is already current fails too, because its pinned agent still cannot load the profile. The fix is in the repository: update the `fro-bot/agent` pin to a release that loads a newer Systematic, then re-run.
- **Unknown never blocks.** The repository's own action, an abbreviated SHA, a ref that predates the constants file (for example `v0.36.0`) or that the repository does not have, a Systematic tag without the schema file, or a failed read gives a `version check skipped` note and the write goes ahead.

The check covers the schema only. It does not cover a Systematic bug that is not a schema rejection.

---

## Confirming a routed run

The publish and the wiring report do not prove routing. Static checks never do (see [`docs/solutions/workflow-issues/opencode-v2-gateway-rollout-deploy-checks-do-not-prove-provider-routing-2026-10-31.md`](../solutions/workflow-issues/opencode-v2-gateway-rollout-deploy-checks-do-not-prove-provider-routing-2026-10-31.md)). After wiring a repository, confirm from a real run's traces:

1. Wire the step, publish, and let a Fro Bot run start after both.
2. Open the run's trace (see [`trace-collection.md`](trace-collection.md); the UIs are reached through `bunx @marcusrbrown/infra traces open`).
3. Check each subagent's model against the profile: reviewers and the explorer on the models the profile names.
4. Check the root session's model. It stays the Action's `model` input; the profile routes subagents only.

If subagents run on the root's model, the step is not receiving the variable: check the wiring report, then the workflow run's inputs.

---

## Removing a repository

Two different actions get called "removing". Pick by goal:

| Goal | Do this | Effect |
| --- | --- | --- |
| Stop updating a repository's profile | Leave it out of `--repo` | Future publishes skip it. Its variable stays, so Fro Bot runs there keep using the last profile published |
| Stop a repository's Fro Bot runs from using the profile | Delete its `FRO_BOT_SYSTEMATIC_CONFIG` variable | Subsequent runs get no profile, and routing falls back to the defaults |

The command never deletes a variable. To remove the profile from a repository's runs, delete its variable by hand:

```bash
gh variable delete FRO_BOT_SYSTEMATIC_CONFIG --repo OWNER/REPO
```

Then drop the `systematic-config` line from its workflow if it should no longer apply. The line is harmless while the variable is gone, but a later publish brings the profile back.

---

## From `agent setup`

Interactive `agent setup` with the OpenCode harness offers the profile for the repository being set up. The picker lists the profiles in your user config and defaults to skip (variable untouched), so Enter never publishes by accident. Cancel exits before any write.

- The profile is validated against the providers setup is installing before the confirmation prompt. A profile that routes to a provider setup is not installing stops the run, naming the agents.
- The plan shows the variable diff and the wiring status.
- The profile is also checked against the Systematic version the repository's pinned `fro-bot/agent` loads (see [Version check](#version-check)). If that version cannot parse the profile, setup shows the rejection and does not offer to publish it: only skip and cancel remain, and nothing is written for the profile. The write checks again, from the same wiring report, so it cannot publish a profile the check rejects.
- The plan also warns when the profile currently published on the repository routes agents to a provider this setup removes from its credentials, naming the agents and providers. Setup writes the credentials before the profile, so a Fro Bot run that starts between the two writes fails for those agents, and so does every run if the profile write then fails. The warning adds no prompt and stages nothing: confirm, or cancel and publish a profile that avoids the provider first. It is checked only when a profile is being published; skipping the profile makes no GitHub call.
- The variable is written only after credentials and `FRO_BOT_MODEL` succeed. A failed profile write reports partial success, points to `agent plugin systematic --repo OWNER/REPO --profile NAME`, exits nonzero, and does not roll back the credentials.

Non-interactive setup, `--dry-run` and `cliproxy setup` do not offer the picker.

---

## Related commands

| Command | Purpose |
| --- | --- |
| `bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile NAME --plan` | Validate and report drift and wiring without writing |
| `bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile NAME --plan --json` | The same plan as one JSON object on stdout |
| `bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile NAME` | Publish a profile to one or more repositories |
| `bunx @marcusrbrown/infra agent setup` | Configure model credentials; offers the profile interactively |

`agent plugin systematic` mutates repository variables and is CLI-only; it is excluded from the MCP allowlist and denied in `opencode.jsonc`.
