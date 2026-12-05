# Agent Systematic Routing Profiles

This runbook covers publishing a Systematic routing profile to repositories that run `fro-bot/agent`: the mapping file, the sync command, the one-line workflow wiring each repository needs, confirming a routed run, and removing a repository. The command writes one non-secret repository variable per target and never edits a repository's workflows.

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

---

## Prerequisites

1. `gh` is installed and authenticated as an account that can set variables on every target repository. Run `gh auth status` first. A repository `gh` cannot reach is reported as skipped, not failed, and still makes the run exit `1`.
2. The profile exists in `~/.config/opencode/systematic.jsonc` (or `.json`). Pass `--user-config PATH` to read another file. The file may contain comments and trailing commas.
3. Bun 1.3.6 or later. The command reads the config with `Bun.JSONC`.
4. Run from a checkout of `marcusrbrown/infra` so the command finds the mapping file:

   ```bash
   bun packages/cli/src/cli.ts agent plugin systematic --help
   ```

   The published bundle cannot locate a checkout, so `bunx @marcusrbrown/infra agent plugin systematic` needs `--map FILE`. `--map` takes a value: a bare `--map` exits `1` before any `gh` call, and omitting it uses the checkout's mapping.

The command fetches the schema over HTTPS on every run and fails if it cannot. Pass `--schema-file PATH` with a local copy to work offline. Validation cannot be skipped.

---

## The mapping file

`apps/agent/systematic-profiles.json` maps repository to profile name:

```json
{
  "marcusrbrown/systematic": "mixed"
}
```

Edit the file in a PR, then sync. A run with no `--repo` syncs every entry.

Private repository names stay out of the committed file. Publish to one with `--repo` and `--profile`:

```bash
bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile mixed
```

`--repo` is repeatable and accepts a comma list. `--profile` applies to every `--repo` target and overrides the mapping; it is an error without `--repo`. A `--repo` target the mapping does not list needs `--profile`; the run stops before any write without it. The mapping file is never changed by a run.

---

## Syncing

Run `--plan` first. It does the whole prepare phase, including reading current values, and writes nothing:

```bash
bun packages/cli/src/cli.ts agent plugin systematic --plan
```

Each repository gets one line, `OWNER/REPO  profile=NAME  <outcome>`, where the outcome is one of:

| Outcome                    | Meaning                                                                  |
| -------------------------- | ------------------------------------------------------------------------ |
| `unchanged`                | The current value parses to the same payload; no write is made           |
| `created` / `would create` | The variable did not exist                                               |
| `updated` / `would update` | The value differs (a note says when the current value is not valid JSON) |
| `FAILED: …`                | A listing, write or readback failed                                      |
| `skipped: …`               | The repository is unreachable and was not updated; the others proceed   |

Then sync:

```bash
bun packages/cli/src/cli.ts agent plugin systematic
```

The exit code is `1` when any repository failed or was skipped, or the run stopped before writing. The report still prints every outcome, and the repositories that could be updated are. An exit `0` means every repository is `unchanged`, created or updated. After a partial failure the report says how many variables were written and kept.

Providers default to `anthropic` and `openai`, the providers Fro Bot's CI auth carries. A repository with other credentials needs a wider list, for example `--providers anthropic,openai,opencode-go`. A model whose provider is not on the list is rejected with the agent and model named.

**Run one sync at a time.** GitHub variables have no lock or compare-and-swap, so concurrent runs against the same repository resolve last-write-wins.

### Machine-readable output

`--json` prints one JSON object on stdout in place of the text report, for agents and scripts. It works with `--plan` and with a real sync:

```bash
bun packages/cli/src/cli.ts agent plugin systematic --plan --json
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

## Confirming a routed run

The sync and the wiring report do not prove routing. Static checks never do (see [`docs/solutions/workflow-issues/opencode-v2-gateway-rollout-deploy-checks-do-not-prove-provider-routing-2026-10-31.md`](../solutions/workflow-issues/opencode-v2-gateway-rollout-deploy-checks-do-not-prove-provider-routing-2026-10-31.md)). After wiring a repository, confirm from a real run's traces:

1. Wire the step, sync, and let a Fro Bot run start after both.
2. Open the run's trace (see [`trace-collection.md`](trace-collection.md); the UIs are reached through `bunx @marcusrbrown/infra traces open`).
3. Check each subagent's model against the profile: reviewers and the explorer on the models the profile names.
4. Check the root session's model. It stays the Action's `model` input; the profile routes subagents only.

If subagents run on the root's model, the step is not receiving the variable: check the wiring report, then the workflow run's inputs.

---

## Removing a repository

Removing a repository from the mapping leaves its variable in place. Delete it by hand:

```bash
gh variable delete FRO_BOT_SYSTEMATIC_CONFIG --repo OWNER/REPO
```

Then drop the `systematic-config` line from its workflow if it should no longer apply.

---

## From `agent setup`

Interactive `agent setup` with the OpenCode harness offers the profile for the repository being set up. The picker preselects the mapped profile when the mapping file is found from the checkout root; for an unmapped repository it defaults to skip (variable untouched). Cancel exits before any write.

- The profile is validated against the providers setup is installing before the confirmation prompt. A profile that routes to a provider setup is not installing stops the run, naming the agents.
- The plan shows the variable diff and the wiring status.
- The plan also warns when the profile currently published on the repository routes agents to a provider this setup removes from its credentials, naming the agents and providers. Setup writes the credentials before the profile, so a Fro Bot run that starts between the two writes fails for those agents, and so does every run if the profile write then fails. The warning adds no prompt and stages nothing: confirm, or cancel and publish a profile that avoids the provider first. It is checked only when a profile is being published; skipping the profile makes no GitHub call.
- The variable is written only after credentials and `FRO_BOT_MODEL` succeed. A failed profile write reports partial success, points to `agent plugin systematic --repo OWNER/REPO --profile NAME`, exits nonzero, and does not roll back the credentials.
- A profile that differs from the mapping is a one-off. The next fleet sync restores the mapped profile; setup never edits the mapping.

Non-interactive setup, `--dry-run` and `cliproxy setup` do not offer the picker.

---

## Related commands

| Command | Purpose |
| --- | --- |
| `bun packages/cli/src/cli.ts agent plugin systematic --plan` | Validate and report drift and wiring without writing |
| `bun packages/cli/src/cli.ts agent plugin systematic --plan --json` | The same plan as one JSON object on stdout |
| `bun packages/cli/src/cli.ts agent plugin systematic` | Sync every repository in the mapping |
| `bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile NAME` | Publish a profile to one repository, mapped or not |
| `bunx @marcusrbrown/infra agent setup` | Configure model credentials; offers the profile interactively |

`agent plugin systematic` mutates repository variables and is CLI-only; it is excluded from the MCP allowlist and denied in `opencode.jsonc`.
