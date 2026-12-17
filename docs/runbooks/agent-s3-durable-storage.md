# Agent S3 Durable Storage

This runbook covers provisioning, repository wiring, workflow rollout, live verification, monitoring, rollback, and teardown for `fro-bot/agent` durable S3 storage, in two profiles: `single-workflow` (default) and `fro-bot-storage` (GitHub OIDC). The provisioner is operator-run and creates AWS resources; the `agent` CLI configures GitHub and verifies the consumer workflow, and for `single-workflow` can edit a local checkout of it (`--write-workflow`). No deploy pipeline is part of this operation.

For package-level details, see [`apps/agent/AGENTS.md`](../../apps/agent/AGENTS.md).

---

## Profiles and decision record

| | `single-workflow` (default) | `fro-bot-storage` |
| --- | --- | --- |
| AWS identity | One IAM user per repository, canonical inline policy, one static access key | One IAM role per repository, OIDC trust policy, canonical inline policy |
| Credentials | Long-lived key in two Actions secrets (`FRO_BOT_S3_ACCESS_KEY_ID`, `FRO_BOT_S3_SECRET_ACCESS_KEY`) | Short-lived STS credentials via `id-token: write` |
| Workflow | One Fro Bot job; keys in the env of the `fro-bot/agent` step; `isolate-agent: 'true'` required | Separate storage job bound to the main-only `fro-bot-storage` Environment |
| Repository variables | Four: bucket, region, prefix, expected bucket owner | Five: the four plus `FRO_BOT_S3_ROLE_TO_ASSUME` |
| Rotation | `--rotate-key` (IAM allows two keys), update secrets, delete the old key | None (nothing long-lived) |

**Decision (operator-approved, supersedes the earlier "no static AWS credentials" rule).** Every consumer repository runs the published Action with `isolate-agent: true`. At `fro-bot/agent` v0.164.1 the agent's bash then runs as `fro-bot-sandbox` with UID separation (no access to the parent's `/proc/<pid>/environ`), the Action's `_temp` is ACL-protected, and `filterAgentEnv` passes no `AWS_*`, OIDC or runtime-token variables to it. Static keys in the step env are therefore out of the agent's reach. The residual risk is bounded by making each key per repository and least privilege: the policy allows only the repository's session prefix and its two lock objects, denies session deletes and version reads, and is the same policy the OIDC role gets. `agent storage` refuses to wire a workflow that lacks `isolate-agent: 'true'`, that sets the keys at job or workflow level, or that hard-codes the S3 inputs in a shared composite action. What `fro-bot-storage` still adds is short-lived credentials and the main-plus-Environment trust boundary; use it where a repository cannot guarantee isolation or must restrict storage to scheduled or main-dispatched runs. Do not run a repository on both profiles at once; tear one down before provisioning the other.

---

## Security model (`fro-bot-storage` profile)

`marcusrbrown/infra` itself moved to the `single-workflow` profile (see [Moving `marcusrbrown/infra` to `single-workflow`](#moving-marcusrbrowninfra-to-single-workflow)); this section and the rollout sequence below describe the OIDC profile for any repository that still runs it, and are the record of how `marcusrbrown/infra` ran until that move.

Durable storage under this profile is intentionally available only to trusted scheduled or manually dispatched runs on `main`. The storage job is bound to the `fro-bot-storage` GitHub Environment (main-only deployment; no required reviewer, so the scheduled run is unattended) and receives `id-token: write` at job level. Pull-request, comment, issue, discussion, `pull_request_target`, and `workflow_run` paths remain content-triggered paths with no OIDC token and no AWS storage access.

The workflow uses native GitHub OIDC → AWS STS. No static AWS credentials are written to the repository under this profile. Each consumer repository has its own IAM role and delimiter-bounded S3 prefix. The dedicated bucket is separate from the gateway bucket. The session prefix cannot be deleted by the storage role, and object version deletion is denied. This limits cross-repository access and reduces the impact of prompt-injected content, but it does not make untrusted content safe to run with AWS credentials; under this profile the content-triggered jobs must remain outside the storage path. A repository that cannot keep them out, and wants an `@fro-bot` mention to continue the session a PR review started, uses `single-workflow` instead.

---

## Prerequisites

Before provisioning:

1. Install and authenticate the AWS CLI and GitHub CLI on the operator machine. The provisioner and storage readback use dedicated `AGENT_AWS_*` variables; `agent storage` ignores ambient AWS identities and runs `aws` with a restricted child environment. `aws` must be available on `PATH`.
2. Create dedicated AWS provisioning credentials with only the IAM and S3 permissions required by the provisioner. Do not use the gateway's S3 credentials and do not rely on ambient `AWS_*` credentials for provisioning.
3. Put the dedicated operator credentials and provisioner inputs in the secret store (`bunx @marcusrbrown/infra vault inputs set|import`; `infra run provision:agent` reads them, there is no `.env` fallback). Names, shown here as `.env` lines:

   ```bash
   AGENT_AWS_ACCESS_KEY_ID=<dedicated-access-key>
   AGENT_AWS_SECRET_ACCESS_KEY=<dedicated-secret-key>
   # AGENT_AWS_SESSION_TOKEN=<optional-session-token>
   # AGENT_AWS_REGION=us-east-1
   AGENT_S3_BUCKET=<dedicated-bucket-name>
   AGENT_S3_EXPECTED_BUCKET_OWNER=<twelve-digit-account-id>
   AGENT_S3_PREFIX=fro-bot-state/
   ```

   The repository identity is per invocation, not a secret, and is not kept in the store: pass `--repo OWNER/REPO` on every provision or teardown. The provisioner reads the numeric repository and owner IDs with `gh api repos/OWNER/REPO` (the operator's `gh` must be signed in; `infra run` passes PATH and HOME to the child), so provisioning a second repository needs no store change. `--workflow-name "NAME"` supplies the workflow's display name for `fro-bot-storage`: exactly the `name:` of the workflow (for example `name: Fro Bot` gives `--workflow-name "Fro Bot"`), not its file name. It is the `workflow` OIDC claim, which the role's trust policy matches exactly; quote it when it has spaces. If `AGENT_REPOSITORY_*` or `AGENT_WORKFLOW_NAME` are also present, the flag wins and the run reports which names it overrode. Without `--repo` the provisioner still reads `AGENT_REPOSITORY_OWNER`, `AGENT_REPOSITORY_NAME`, `AGENT_REPOSITORY_ID`, `AGENT_REPOSITORY_OWNER_ID` (and `AGENT_WORKFLOW_NAME` for `fro-bot-storage`) from the environment.

   `AGENT_AWS_SESSION_TOKEN`, `AGENT_AWS_REGION`, `AGENT_S3_SESSION_PREFIX`, and `AGENT_S3_METADATA_ARTIFACTS_PREFIX` are optional. The provisioner defaults the region to `us-east-1` and derives the key layout from the root prefix unless explicit prefixes are supplied.

4. The key layout (`fro-bot-agent-s3-layout/1`) is the Action's S3 key contract and does not depend on the Action version, so a routine `fro-bot/agent` bump needs no re-provision. The workflow's `fro-bot/agent` step must be pinned to a full 40-hex commit SHA, not a tag or branch. If upstream changes the contract, the daily storage run fails with AccessDenied; update `packages/shared/agent/key-layout.ts`, bump the label, and re-provision.

The `AGENT_*` values are operator-local. They are not GitHub Environment values, workflow secrets, or repository variables.

---

## `single-workflow` profile

This profile exists so an `issue_comment` mention run can continue the PR review session: the Actions cache is ref-scoped, and only the object store is shared across events. See [Fro Bot mention runs lost the PR review session](../solutions/integration-issues/fro-bot-mention-run-session-continuity-needs-s3-single-workflow-2026-12-12.md).

### Provision

From the repository root (`--plan` previews, `--force` only after reviewing reported managed drift):

```bash
bun run provision:agent -- --profile single-workflow --repo OWNER/REPO --plan
bun run provision:agent -- --profile single-workflow --repo OWNER/REPO > handoff.json
```

The manifest (stdout) has `"profile": "single-workflow"`, `user_name`, `user_arn`, `policy_name` and a non-secret `access_key_fingerprint`; it never carries key material. Progress lines go to stderr. On first run the provisioner mints the user's only access key into a new 0600 file and prints its path (default `~/.config/infra/agent-storage/<user>.key.json`; `--key-file PATH` to choose). It never overwrites an existing file and never prints the key. A user with an unexpected extra grant or foreign tags is foreign drift and halts even with `--force`. Re-running mints nothing while a key exists.

`--workflow-name` and `AGENT_WORKFLOW_NAME` are not needed for this profile.

### Wire

Wiring is two separate steps, in this order, so the secrets never exist before the workflow that can safely use them. The first enablement in a repository has one exception, below the commands.

```bash
# 1. Local only: edit the workflow in a checkout. Touches no GitHub or AWS state.
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --write-workflow ~/src/github.com/OWNER/REPO --plan
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --write-workflow ~/src/github.com/OWNER/REPO
#    Review the diff, commit, and merge it to the default branch.

# 2. After the workflow is on the default branch: verify it there, then write variables and secrets.
bunx @marcusrbrown/infra agent storage \
  --repo OWNER/REPO --manifest handoff.json \
  --key-file ~/.config/infra/agent-storage/fro-bot-agent-storage-OWNER-REPO.key.json --plan
bunx @marcusrbrown/infra agent storage \
  --repo OWNER/REPO --manifest handoff.json \
  --key-file ~/.config/infra/agent-storage/fro-bot-agent-storage-OWNER-REPO.key.json
```

`--write-workflow DIR` only edits and re-verifies local files, prints what to commit, and exits; it refuses to read or write through any symlink (file or directory) or any path that resolves outside the checkout, validating every target before the first write; it reads no manifest and writes nothing to GitHub or AWS. The wiring run resolves the default branch head SHA once and fetches the workflow and every local composite in the chain at that SHA (`?ref=<sha>`), so the verified files are one consistent revision; it prints `repo@sha (branch)` and refuses, writing nothing, when the head cannot be resolved. It reads them through `gh api` and refuses, writing no variable or secret, when it lacks the shape below. A local checkout that already has the shape does not help: only what is on the default branch counts. A local composite runs from the job workspace, so for a credential-bearing local composite the verifier also requires an `actions/checkout` step before it in the same job, and that every such checkout fetches this repository (no `repository:` other than the target repo or `${{ github.repository }}`) into the default path (no `path:`). The verifier does not restrict the checkout `ref`. Operator constraint: a workflow whose checkout before the composite sets `ref:` to a pull request head must refuse fork heads first (for example, a step that fails the job when `head.repo.fork` is not `false`), because Actions then runs the composite from that ref with the repository secrets. Before any variable or secret is written, the wiring run proves the key file with `aws sts get-caller-identity` (the key supplied in the child environment only, never argv) and requires the returned `Arn` to equal the manifest's `user_arn`. The key file is read once; the proven pair is the pair written to the secrets, so replacing the file between the proof and the write cannot change what reaches GitHub. Both modes resolve the pinned `fro-bot/agent` commit to its release tags and require a `vX.Y.Z` tag at or above `v0.164.1` (the revision whose sandbox isolation was audited). Then the wiring run writes the four variables, sets the two secrets over stdin, and deletes the key file. If the key file cannot be deleted the command exits nonzero saying both secrets are set and the file must be deleted by hand; do not re-run it. Use `--workflow PATH` when the Fro Bot workflow is not `.github/workflows/fro-bot.yaml`.

**Bootstrap exception.** A `pull_request` run uses the workflow from the PR head, so the PR that enables S3 runs its own changed workflow and fails with `Invalid inputs: s3-bucket is required` while the variables are unset. The CLI cannot wire until the workflow is on the default branch, so for that first PR the order is verify, install, push, merge, wire. No repository AWS key is installed before the verification passes:

1. Check out the exact PR head that will run, with the workflow and every local composite it calls.
2. Verify that checkout locally:

   ```bash
   bun packages/cli/src/cli.ts agent storage --repo OWNER/REPO --profile single-workflow --write-workflow <that checkout> --plan
   ```

   It reads only the local files (plus read-only `gh` release lookups for the agent pin) and needs no manifest or key file; it writes nothing to GitHub or AWS. When the checkout already has the shape it prints `<workflow> in <dir> already has the single-workflow shape; nothing to edit.` and exits 0. When the shape is missing but the editor can add it, it prints `Would edit …` with a diff and also exits 0: the head is not yet in shape, so rerun without `--plan`, commit the edit and verify again. A shape it cannot accept or edit exits nonzero and lists each violation. A clean result proves the literal `isolate-agent: 'true'` on the agent step, that the key inputs reach only that step's `AWS_*` env, the pinned `fro-bot/agent` release, and no foreign `repository:` or `path:` checkout before the composite.

   It does not prove a fork-head guard. Confirm by hand that any PR-head checkout before the composite refuses fork heads first (for example a step that fails the job when `head.repo.fork` is not `false`, as the `prehead` step in `marcusrbrown/systematic` does).

3. Only then set the four variables and two secrets, with values from the manifest and the key file. Prove the key first with `aws sts get-caller-identity`; the returned `Arn` must equal the manifest's `user_arn`.
4. Push the PR.
5. After it merges, run the normal CLI wiring (step 2 above) once: it verifies the default branch, rewrites the values and deletes the key file.

If the fork-head guard cannot be confirmed, stop: install no key and do not push the S3 workflow until the guard is verified or the checkout before the composite is changed to a trusted ref. The CLI wiring does not check the guard, so it cannot make that case safe later.

The required workflow shape (the verifier reports each deviation):

```yaml
jobs:
  fro-bot:
    concurrency:
      group: fro-bot-action-session-store
      cancel-in-progress: false
      queue: max
    steps:
      - uses: fro-bot/agent@<40-hex-sha> # vX.Y.Z
        env:
          AWS_ACCESS_KEY_ID: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}
        with:
          isolate-agent: 'true'
          s3-backup: 'true'
          s3-bucket: ${{ vars.FRO_BOT_S3_BUCKET }}
          aws-region: ${{ vars.FRO_BOT_S3_REGION }}
          s3-prefix: ${{ vars.FRO_BOT_S3_PREFIX }}
          s3-expected-bucket-owner: ${{ vars.FRO_BOT_S3_EXPECTED_BUCKET_OWNER }}
          s3-sse-encryption: AES256
```

If the agent step sits behind a local composite action, the keys travel as composite inputs so no other step in the composite can read them:

```yaml
# workflow: the calling step
- uses: ./.github/actions/fro-bot
  with:
    isolate-agent: 'true' # keep passing it; the composite keeps the input declared
    s3-backup: 'true' # plus the five other s3-* / aws-region inputs, as above
    s3-access-key-id: ${{ secrets.FRO_BOT_S3_ACCESS_KEY_ID }}
    s3-secret-access-key: ${{ secrets.FRO_BOT_S3_SECRET_ACCESS_KEY }}

# composite action.yml: optional inputs (default '' / 'false'); only the agent step sets env
- uses: fro-bot/agent@<40-hex-sha> # vX.Y.Z
  env:
    AWS_ACCESS_KEY_ID: ${{ inputs.s3-access-key-id }}
    AWS_SECRET_ACCESS_KEY: ${{ inputs.s3-secret-access-key }}
  with:
    isolate-agent: 'true' # literal in the composite; never forwarded from a caller
    s3-backup: ${{ inputs.s3-backup }}
    # ...the other s3-* inputs forwarded the same way
```

The S3 values and key inputs must only be forwarded in the composite (empty or `'false'` defaults, never the real value), so another workflow that calls it is not forced onto S3. `isolate-agent` is the literal `'true'` on the agent step and is never forwarded from an input: the editor refuses, rather than adds or rewrites it. Callers keep passing `isolate-agent: 'true'` to the composite, and the composite keeps the input declared (ignored by the agent step). A mention on an older PR head checks out that head and runs its old composite; if the caller stopped passing the input, the old composite's default (`'false'`) would run the agent unisolated, and with the input passed it stays isolated. The verifier refuses `AWS_*` env on the outer composite step, at job or workflow level, and on any other step. Inside each composite it also traces the two key inputs (renamed or nested ones included) and refuses any reference to them other than the forwarding `with:` entry and the agent step's `env.AWS_*`, in any `${{ inputs.NAME }}` / `inputs['NAME']` form (names case-insensitive), and refuses `toJSON(inputs)` or any other whole-`inputs` expression. An existing job `concurrency` that differs is refused, not overwritten; merge by hand. If an edit is planned and a file changes before it is written, nothing is written; regenerate the plan.

### Verify

Run the workflow once with `workflow_dispatch`, then confirm session objects appear under the repository's `session_prefix` and the action lock `locks/action.json` is released. Run the Go/No-Go negative probes below that apply (a different repository's prefix is denied; session deletes are denied; the key cannot read other prefixes).

### Rotate the key

The two secrets are written one after the other, so a Fro Bot run that starts between the writes sees a mismatched pair and fails to authenticate. Before rotating, confirm no run is in progress or queued, and keep the repository quiet until the second write finishes:

```bash
gh run list --repo OWNER/REPO --workflow fro-bot.yaml --status in_progress
gh run list --repo OWNER/REPO --workflow fro-bot.yaml --status queued
```

```bash
# 1. New key file and a NEW manifest (the old manifest carries the old key's fingerprint)
bun run provision:agent -- --profile single-workflow --repo OWNER/REPO --rotate-key > handoff-rotated.json   # old key stays active until you delete it
# 2. Wire the new key with the new manifest
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest handoff-rotated.json --key-file <new key file>
# 3. After the run that uses the new key succeeds, delete the older key
aws iam list-access-keys --user-name <user_name>   # then delete-access-key for the older entry
```

Redirect the provisioner's stdout to a new file in step 1; reusing the previous `handoff.json` fails the fingerprint check. If the second secret write fails the CLI says the repository now holds a mismatched pair, names which secret was updated, and prints the exact retry command; the key file is kept, so run that command. The provisioner refuses `--rotate-key` when the user already has two keys. A lost or leaked key: delete it in IAM immediately, then `--rotate-key` and rewire.

### Teardown

```bash
bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest handoff.json --plan
bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest handoff.json
```

Teardown reads the profile from the manifest. It removes the four variables and two secrets, then (through a provisioner child run with `--env-file=/dev/null` and an allowlisted environment) deletes the user's access keys, both locks, the inline policy and the user. Session objects are retained unless you add `--purge-state`; the shared bucket is preserved. If GitHub is unwired but AWS teardown fails, or a requested purge or a lock deletion could not finish, the provisioner completes the scoped IAM cleanup and exits nonzero naming what remains, and the CLI reports the teardown incomplete (nonzero); re-run, the operation is idempotent. `--plan` lists each GitHub variable and secret it would delete. Remove the `agent` workflow edits from the repository separately.

For the `fro-bot-storage` (OIDC) profile the provisioner needs the workflow's display name (its `name:`, e.g. `Fro Bot`), because the role's trust policy matches it. Pass `--workflow-name "NAME"`; without it the command uses the handoff manifest's `workflow_name` if the manifest records one, then the stored `AGENT_WORKFLOW_NAME`. It is checked with the provisioner's own rule, and a missing or invalid name stops the command before any variable is removed. The `single-workflow` profile needs none.

A full teardown refuses, before any write, while the **other** profile's own values are on the repository: an OIDC teardown while `FRO_BOT_S3_ACCESS_KEY_ID` or `FRO_BOT_S3_SECRET_ACCESS_KEY` exist, or a single-workflow teardown while `FRO_BOT_S3_ROLE_TO_ASSUME` exists. It names them and points at `--identity-only`.

### Migrating between profiles (`--identity-only`)

`agent storage teardown --identity-only` removes only the manifest profile's IAM identity and that profile's own GitHub values, and leaves the four shared `FRO_BOT_S3_*` variables, both lock objects and every session object in place. The identity and values per profile:

| Profile | IAM identity removed | GitHub values removed |
| --- | --- | --- |
| `fro-bot-storage` | the role and its inline policy | variable `FRO_BOT_S3_ROLE_TO_ASSUME` |
| `single-workflow` | access keys, inline policy, user | secrets `FRO_BOT_S3_ACCESS_KEY_ID`, `FRO_BOT_S3_SECRET_ACCESS_KEY` |

`--purge-state` with `--identity-only` is an error. `--plan` shows exactly what each mode would remove.

Moving a repository from `fro-bot-storage` to `single-workflow` keeps its session state (same bucket and key layout):

```bash
bun run provision:agent -- --profile single-workflow --repo OWNER/REPO   # single-workflow manifest + key file; the role is untouched
# land the single-workflow workflow shape on the default branch (see Wire), then wire:
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest handoff-sw.json --key-file <key file>
# once a run has succeeded on the new profile, retire the OIDC identity:
bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest handoff-oidc.json --identity-only --plan
bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest handoff-oidc.json --identity-only
```

The reverse direction is the same with the manifests swapped: wire `--profile fro-bot-storage`, then `teardown --identity-only` with the single-workflow manifest, which deletes the user's keys, policy and user and the two secrets. Both profiles can coexist while the migration is in flight; only a full teardown is refused while they do.

---

## Moving `marcusrbrown/infra` to `single-workflow`

Why: under `fro-bot-storage` only the scheduled and main-dispatched job had S3, and the content job's `issue_comment` cache was read-only, so an `@fro-bot` mention could not continue the session a PR review started. The move gives `.github/workflows/fro-bot.yaml` one agent job (`fro-bot`) that handles every trigger and keeps its sessions in the S3 store. The bucket, prefix and key layout do not change, so the existing session state carries over.

What the workflow looks like afterwards:

- One job, `fro-bot`, with the daily pass (`schedule` and main-branch `workflow_dispatch`) and the reactive events (PR review, comments, issues) OR'd in its `if:`. The fork-head refusal, the `prehead` checkout anchor, `classify`, the freeze step and the last-step reconciler are unchanged.
- Job-level `concurrency: {group: fro-bot-action-session-store, cancel-in-progress: false, queue: max}`. A PR review can wait behind the daily pass (up to the 90-minute backstop), and the other way round. The workflow-level per-issue group stays.
- `s3-backup: 'true'`, the four `vars.FRO_BOT_S3_*` inputs, `s3-sse-encryption: AES256`, `isolate-agent: 'true'`; the two key secrets in the env of the agent step only.
- No `id-token`, no AWS role-assume step, no `FRO_BOT_S3_ROLE_TO_ASSUME`, no `environment:`. The reconciler no longer blanks `AWS_*`: the verifier refuses AWS environment on any step but the agent step, and the keys exist nowhere else.
- `.github/actionlint.yaml` ignores the one message `unexpected key "queue" for "concurrency" section`: GitHub accepts `concurrency.queue`, actionlint 1.7.12 does not know it.

Operator sequence. Do not push the PR until step 2 is done.

1. **Provision the IAM user.** The role and its OIDC trust are untouched; both identities can coexist.

   ```bash
   bun run provision:agent -- --profile single-workflow --repo marcusrbrown/infra --plan
   bun run provision:agent -- --profile single-workflow --repo marcusrbrown/infra > handoff-sw.json
   ```

   The key lands in a new 0600 file (`~/.config/infra/agent-storage/fro-bot-agent-storage-marcusrbrown-infra.key.json`); the manifest has `"profile": "single-workflow"`. Keep the old OIDC manifest (`handoff-oidc.json`) for step 6.

2. **Pre-wire the variables and the two secrets before the PR is pushed.** A pull request runs its own version of the workflow. With S3 on and no secrets it fails with `s3-bucket is required`. `agent storage` cannot do this yet: it verifies the workflow on the default branch, which is still the OIDC one. Two checks must pass before the secrets are set. Neither is replaced by the post-merge `agent storage` run in step 4: that run checks the default branch after the merge, so it cannot vouch for the workflow the PR's own run executes or for a key that has already been used by that run.

   **a. The exact PR-head workflow revision passes the single-workflow verifier.** Check out the revision you will push, or the PR head if the PR is already open, in a clean checkout and confirm the SHA, then run the local-only plan against it. It needs neither the manifest nor the key file, reads the workflow from disk and writes nothing to GitHub or AWS. It must print `already has the single-workflow shape; nothing to edit`. A `Would edit` diff, or an error listing violations, means fix the workflow first. Repeat it after every push that changes `.github/workflows/fro-bot.yaml`, because the PR head moves.

   ```bash
   git fetch origin pull/<n>/head && git checkout --detach FETCH_HEAD
   test "$(git rev-parse HEAD)" = "$(gh pr view <n> --repo marcusrbrown/infra --json headRefOid --jq .headRefOid)" && echo head-matches
   bunx @marcusrbrown/infra agent storage --repo marcusrbrown/infra --write-workflow "$PWD" --plan
   ```

   **b. `aws sts get-caller-identity` with the new key returns the manifest's `user_arn`.** Use only the new key, in a subshell, so no ambient AWS profile or the provisioner's own credentials answer for it. The key goes into the subshell's environment, never into argv:

   ```bash
   KEY=~/.config/infra/agent-storage/<key file>
   (
     unset AWS_PROFILE AWS_SESSION_TOKEN AWS_DEFAULT_PROFILE
     export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
     export AWS_ACCESS_KEY_ID="$(jq -r .access_key_id "$KEY")" AWS_SECRET_ACCESS_KEY="$(jq -r .secret_access_key "$KEY")"
     aws sts get-caller-identity --query Arn --output text
   )
   jq -r .user_arn handoff-sw.json   # the two lines must be identical
   ```

   If the lines differ, or the call is denied, stop: the key file or the manifest is the wrong one, or the key was rotated or deleted. Do not set the secrets.

   The four `FRO_BOT_S3_*` variables already exist from the OIDC wiring; check that they equal the single-workflow manifest (`bucket`, `bucket_region`, `s3_prefix`, `expected_bucket_owner`) and change none unless they differ. When both checks pass, set the two secrets from the key file, through stdin, and leave the file in place:

   ```bash
   gh variable list --repo marcusrbrown/infra | grep FRO_BOT_S3_
   jq -r .access_key_id ~/.config/infra/agent-storage/<key file> | gh secret set FRO_BOT_S3_ACCESS_KEY_ID --repo marcusrbrown/infra
   jq -r .secret_access_key ~/.config/infra/agent-storage/<key file> | gh secret set FRO_BOT_S3_SECRET_ACCESS_KEY --repo marcusrbrown/infra
   ```

   The daily run on `main` still uses the OIDC role and ignores these secrets.

3. **Merge** the workflow PR. The PR's own review run is the first run on the new shape.

4. **Wire.** This verifies the merged workflow on the default branch and the live IAM user, writes the same variables and secrets again, and deletes the key file:

   ```bash
   bunx @marcusrbrown/infra agent storage --repo marcusrbrown/infra --manifest handoff-sw.json --key-file ~/.config/infra/agent-storage/<key file> --plan
   bunx @marcusrbrown/infra agent storage --repo marcusrbrown/infra --manifest handoff-sw.json --key-file ~/.config/infra/agent-storage/<key file>
   ```

5. **Verify.** Open a PR that is not from a bot and let the review run finish; the run must restore and persist a session under `fro-bot-state/github/marcusrbrown/infra/`. Then comment `@fro-bot` on that PR; that run must resume the same session (same `session-id` output) instead of starting a new one. Dispatch `Fro Bot` on `main` with an empty prompt once, and check the daily report still opens and the reconciler converges it.

6. **Retire the OIDC role** once step 5 has passed. The identity-only teardown removes the role, its policy and the `FRO_BOT_S3_ROLE_TO_ASSUME` variable, and keeps the shared variables, locks and every session object. Then delete the Environment:

   ```bash
   bunx @marcusrbrown/infra agent storage teardown --repo marcusrbrown/infra --manifest handoff-oidc.json --identity-only --plan
   bunx @marcusrbrown/infra agent storage teardown --repo marcusrbrown/infra --manifest handoff-oidc.json --identity-only
   gh variable list --repo marcusrbrown/infra | grep FRO_BOT_S3_ROLE_TO_ASSUME   # must print nothing
   gh api -X DELETE repos/marcusrbrown/infra/environments/fro-bot-storage
   ```

Rollback before step 6: revert the workflow PR. The OIDC role, the variable and the Environment are all still in place, so the daily pass runs as before. After step 6, re-create them from the [`fro-bot-storage` rollout sequence](#fro-bot-storage-rollout-sequence) (provision, Environment, wire, workflow) or fix forward.

---

## `fro-bot-storage` rollout sequence

The order is significant. GitHub auto-creates an environment without protection when a workflow first references it, so the environment must exist with its main-only deployment-branch policy before the workflow change is applied.

### 1. Provision AWS

Run the root wrapper from the repository root. The default profile is `single-workflow`, so pass `--profile fro-bot-storage` explicitly:

```bash
bun run provision:agent -- --profile fro-bot-storage --repo OWNER/REPO --workflow-name "<workflow name:>"
```

The provisioner converges, with readback verification, on:

- the account-level GitHub OIDC provider with the `sts.amazonaws.com` audience;
- the dedicated S3 bucket with public-access block, versioning, SSE-S3, non-TLS denial, and owned lifecycle rules;
- the repository-scoped IAM role and policy; and
- the handoff manifest printed as one compact JSON line.

Save the manifest to a local operator-controlled file, for example:

```bash
bun run provision:agent -- --profile fro-bot-storage --repo OWNER/REPO --workflow-name "<workflow name:>" > handoff.json
```

If the bucket or role has managed drift, the default behavior is warn-and-halt. Review the diff and use `--force` only to reapply the canonical managed state:

```bash
bun run provision:agent -- --profile fro-bot-storage --repo OWNER/REPO --workflow-name "<workflow name:>" --force
```

Foreign or shared-resource drift is never overridden by `--force`.

### 2. Pre-create the main-only GitHub Environment

Before any workflow references the environment, create `fro-bot-storage` in the consumer repository with:

- a custom deployment-branch policy (`protected_branches: false`, `custom_branch_policies: true`) containing exactly one rule: the branch `main`. Wildcards, additional branches, and tag policies are rejected.

The environment deliberately has no required reviewer: the scheduled daily run is unattended and a reviewer gate would stall it. The boundary is main-only deployment, a protected `main`, and the IAM role's OIDC trust pinned to `environment:fro-bot-storage`. A reviewer rule, if present, is accepted but not required.

Verify the deployment-branch policy. Do not rely on the workflow's first reference to create the environment.

### 3. Wire the repository variables

Run the storage command with the saved manifest. The command defaults to `single-workflow` and refuses an OIDC manifest without `--profile fro-bot-storage`:

```bash
bunx @marcusrbrown/infra agent storage \
  --repo marcusrbrown/infra \
  --manifest handoff.json \
  --profile fro-bot-storage
```

The command performs fail-closed checks before writing any S3 variable:

- the manifest's owner, repository, repository ID, and owner ID match live GitHub metadata;
- the IAM role and S3 bucket exist, have the expected owner, and have the manifest's region;
- the repository uses the approved default OIDC subject configuration;
- static AWS credential options are absent; and
- the workflow and the main-only environment satisfy the storage contract.

The AWS readback requires `AGENT_AWS_ACCESS_KEY_ID` and `AGENT_AWS_SECRET_ACCESS_KEY`; `AGENT_AWS_SESSION_TOKEN` and `AGENT_AWS_REGION` are optional. Credential bytes are never placed in AWS argv, error text, logs, or repository values. If any precheck or workflow verification fails, no repository variables are written.

The `aws` subprocess runs in a hermetic, default-deny child environment sourced only from these dedicated `AGENT_AWS_*` values (plus `PATH`/`HOME`/`TMPDIR`/locale), with `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` forced to `/dev/null`. This is deliberate: because Bun auto-loads the repo-root `.env`, any ambient `AWS_*` values there (for example the object-only gateway identity) would otherwise be inherited by `aws` and silently win over the dedicated identity, failing the readback closed in a way that looks like a resource problem. Preserving `HOME` alone is not enough — without the `/dev/null` overrides the AWS CLI still reads `~/.aws/config` and `~/.aws/credentials`. See [`../solutions/best-practices/dedicated-hermetic-aws-child-env-for-cli-subprocess-2026-08-03.md`](../solutions/best-practices/dedicated-hermetic-aws-child-env-for-cli-subprocess-2026-08-03.md).

After all checks pass it writes exactly these non-secret repository variables:

| Variable                           | Value                            |
| ---------------------------------- | -------------------------------- |
| `FRO_BOT_S3_ROLE_TO_ASSUME`        | Manifest `role_arn`              |
| `FRO_BOT_S3_BUCKET`                | Manifest `bucket`                |
| `FRO_BOT_S3_REGION`                | Manifest `bucket_region`         |
| `FRO_BOT_S3_PREFIX`                | Manifest `s3_prefix`             |
| `FRO_BOT_S3_EXPECTED_BUCKET_OWNER` | Manifest `expected_bucket_owner` |

If the workflow is not yet compliant, the command reports the violations and emits a pasteable diff; it does not modify the workflow. Apply the diff and rerun the storage command to complete verification.

### 4. Apply the `fro-bot.yaml` job split

The operator applies the verifier's diff to `.github/workflows/fro-bot.yaml`. The required effective job graph is:

- a storage-capable job bound to `fro-bot-storage`;
- job-level `permissions: id-token: write` on that storage job only;
- storage reachability limited to `schedule` and `workflow_dispatch` where `github.ref == 'refs/heads/main'`;
- content-triggered jobs with no `id-token` permission and no storage environment;
- no workflow-level `id-token` permission or `write-all` permissions;
- no `needs:` or artifact/cache/output handoff from a content-reachable job into the storage job;
- a SHA-pinned `fro-bot/agent` action with all five S3 inputs wired from the `FRO_BOT_S3_*` variables and `s3-sse-encryption: AES256` (the action defaults to `aws:kms` on AWS S3; the bucket default and the storage policy assume SSE-S3); and
- no unverified job-level reusable-workflow indirection for the storage job.

The storage job must also have an explicit positive `timeout-minutes` value. Replace `timeout: 0`; an unbounded job is not an acceptable storage contract. The `aws-actions/configure-aws-credentials` step must request `role-duration-seconds` of at least `7200`, and its `role-session-name` must include the GitHub run ID (and attempt when available) for CloudTrail attribution.

The storage job's harden-runner (or equivalent) egress policy stays in `block` mode as defense-in-depth — the scheduled autoheal run ingests untrusted content (issue/PR bodies, CI logs, other repos, live pages) and the job holds credentials (`FRO_BOT_PAT`, and STS/OIDC material reachable through the action's process tree), so an allowlist bounds arbitrary-host exfiltration. It must allow the exact set the storage job needs and nothing more:

- GitHub's OIDC endpoint, AWS STS, and the regional S3 endpoint for the provisioned bucket (durable storage);
- `github.com`, `*.githubusercontent.com`, `registry.npmjs.org`, `nodejs.org` (checkout, `bun install`, `npx agent-browser` binary download);
- `cliproxy.fro.bot` (model calls) and `models.opencode.ai` (OpenCode's model catalog, fetched to resolve `FRO_BOT_MODEL`); and
- the deployment health hosts the autoheal prompt probes and reviews (`kw.igg.ms`, `metrics.fro.bot`, `dashboard.fro.bot`, `broker.fro.bot`).

Because it is fail-closed, a missing host silently breaks the corresponding report-only check (see the `#1026` regression: the four health hosts were absent, so deploy-health curls and the live-site review failed and filed a false outage). Add hosts the autoheal legitimately needs; do not switch to unrestricted egress. Action references in workflow files use `.yaml` files and immutable SHA pins with version comments.

### 5. Run the verifier again

Rerun the storage command after applying the workflow edit:

```bash
bunx @marcusrbrown/infra agent storage \
  --repo marcusrbrown/infra \
  --manifest handoff.json \
  --profile fro-bot-storage
```

The verifier reads both the workflow YAML and the live GitHub Environment policy. It must report workflow YAML compliant and GitHub Environment policy verified.

### 6. Dispatch and approve

Dispatch `fro-bot.yaml` on `main`, then approve the `fro-bot-storage` environment deployment. Do not use a pull-request, comment, issue, discussion, `pull_request_target`, or `workflow_run` event for the first storage probe.

### 7. Live-verify

Run the Go/No-Go probes below. Do not onboard a second repository until every probe passes for `marcusrbrown/infra`.

---

## Handoff manifest shape

The `single-workflow` manifest has `profile` (`single-workflow`), `user_name`, `user_arn`, `policy_name` and optionally `access_key_fingerprint` in place of the role and provider fields (see [`apps/agent/AGENTS.md`](../../apps/agent/AGENTS.md)). The `fro-bot-storage` provisioner emits a JSON object with these fields:

```text
owner, repo, repository_id, repository_owner_id,
bucket, bucket_region, expected_bucket_owner,
s3_prefix, session_prefix, lock_key,
role_name, role_arn, policy_name,
action_ref_verified, key_layout_version, oidc_provider_arn
```

`lock_key` is the `locks/repo.json` object; the Action lock (`locks/action.json`) is derived from the same verified key layout and is never listed separately. The CLI consumes the manifest for identity/resource checks and variable wiring. Teardown uses the same manifest and refuses to act if the role identity or shared resource readback does not match.

---

## Go/No-Go checklist

Proceed only if every item is verified:

### AWS and trust

- [ ] The GitHub OIDC provider was read back without recreation.
- [ ] `sts.amazonaws.com` is present; existing thumbprints and unrelated audiences are unchanged.
- [ ] The bucket is not the gateway bucket.
- [ ] Public-access-block has all four settings enabled.
- [ ] Versioning is `Enabled` and encryption is `AES256`.
- [ ] Non-TLS requests are denied.
- [ ] The per-repo role trust pins the `fro-bot-storage` environment subject, live `repository_id`, live `repository_owner_id`, `refs/heads/main`, and the expected workflow; it emits no wildcard repository subject.
- [ ] For `marcusrbrown/infra`, the live repository ID is `1200110668` and the owner ID is `831617`; the handoff manifest matches both values. If GitHub identity changes, use live API readback rather than retaining stale values.
- [ ] End-to-end OIDC → STS succeeds with a session name containing the run ID.

### Workflow and storage behavior

- [ ] `fro-bot-storage` has an exact main-only deployment-branch policy (custom policies enabled, `protected_branches: false`, one `branch` rule named `main`). It has no required reviewer by design.
- [ ] The storage job has job-level `id-token: write`, an explicit positive `timeout-minutes`, and no content-trigger reachability.
- [ ] The STS role duration is at least 7200 seconds.
- [ ] The storage job has no artifact/cache/output handoff from a content-reachable job.
- [ ] A forced cache miss restores session state from S3.
- [ ] Session writes land only under `<prefix>/github/<owner>/<repo>/...` and the Action coordination lock at `<prefix>/coordination/<owner>/<repo>/locks/action.json` (for this rollout, `fro-bot-state/github/marcusrbrown/infra/...` and `fro-bot-state/coordination/marcusrbrown/infra/locks/action.json`). The role also holds an exact grant on the sibling `locks/repo.json` (the gateway's shared-checkout lock), which the Action does not write.
- [ ] Lock acquire and release complete, leaving no stale lock.
- [ ] Content-triggered execution has no `id-token`, no AWS environment, no available OIDC token, and no durable storage; its behavior matches the pre-storage path.

### Negative probes

Each operation below must fail closed:

- [ ] Wrong `s3-expected-bucket-owner`.
- [ ] Read of another repository's prefix.
- [ ] Read or write of the gateway bucket.
- [ ] Delete of a session object.
- [ ] Delete of an object version.
- [ ] Anonymous or public read.
- [ ] Setting a public ACL.

Any failed negative probe is a No-Go. Disable the environment and follow [Rollback](#rollback) before investigating further.

---

## Retention semantics

Lifecycle expiry is based on S3 last-modified time, not read activity. The action writes through session state on a storage-enabled run, so session retention is documented as write-through-based inactivity. The provisioner-owned baseline is:

- session state: approximately 90 days;
- metadata/artifacts: approximately 30 days;
- noncurrent object versions: approximately 30 days; and
- incomplete multipart uploads: approximately 7 days.

These rules do not limit state that an active writer continually refreshes. Under `fro-bot-storage` the security boundary is per-repository IAM isolation and exclusion of content runs; under `single-workflow` it is per-repository IAM isolation and `isolate-agent`. Lifecycle expiry is not a boundary in either profile.

---

## Monitoring for the first 24 hours

Check at approximately +1 hour, +4 hours, and +24 hours. Alert and stop rollout if any of the following occurs:

- an unexpected `AssumeRoleWithWebIdentity` failure;
- S3 access outside the repository prefix;
- AWS credential presence in a content-triggered job (`fro-bot-storage` profile; under `single-workflow` the keys reach content-triggered jobs by design, so check instead that the agent step still runs with `isolate-agent: 'true'`);
- a lock object older than the job timeout plus grace period;
- unexpected growth of noncurrent object versions;
- any public-access finding on the bucket; or
- lifecycle configuration drift.

Use CloudTrail, GitHub Actions job logs, S3 access logs or equivalent AWS audit data, and the provisioner's readback/audit helpers. Do not log OIDC tokens, AWS session credentials, or secret values.

---

## Rollback

### Provisioned, workflow unchanged

Do not wire the repository. Audit the manifest and AWS resources, then remove the repository-scoped role, inline policy, and coordination lock. Retain the shared bucket and OIDC provider:

```bash
bunx @marcusrbrown/infra agent storage teardown \
  --repo OWNER/REPO \
  --manifest handoff.json
```

Use `--purge-state` only when the session objects should not be retained.

### Workflow changed, verification failed

1. Revert the workflow split or disable the S3 inputs.
2. Run `agent storage teardown` to remove the five S3 variables and the repository-scoped AWS resources.
3. Confirm content jobs still run without storage.
4. Remove any stale coordination lock after confirming no storage run is active.

### Credential-boundary violation

If a content job received `id-token`, cross-repository or gateway access succeeded, or version deletion succeeded:

1. Disable the `fro-bot-storage` environment and stop dispatches.
2. Revert the workflow split and remove the five repository variables.
3. Detach and delete the repository role and inline policy.
4. Preserve affected objects for forensics; do not purge them during the first response.
5. Review CloudTrail and GitHub Actions logs from storage enablement onward.
6. Correct the trust policy, workflow verifier, or egress policy and repeat the complete Go/No-Go checklist before re-enabling storage.

---

## Routine teardown

This section describes the `fro-bot-storage` profile; the `single-workflow` teardown is above. The CLI teardown unwires only the five `FRO_BOT_S3_*` variables and leaves model credential configuration untouched. It then calls the provisioner teardown for the matching manifest:

```bash
# Preview; retains state by default
bunx @marcusrbrown/infra agent storage teardown \
  --repo OWNER/REPO --manifest handoff.json --plan

# Remove role, policy, lock, and variables; retain session objects
bunx @marcusrbrown/infra agent storage teardown \
  --repo OWNER/REPO --manifest handoff.json

# Explicitly purge versioned session state as part of teardown
bunx @marcusrbrown/infra agent storage teardown \
  --repo OWNER/REPO --manifest handoff.json --purge-state
```

The operation is idempotent and order-tolerant. It preserves the shared S3 bucket and account-level GitHub OIDC provider. Re-run after a partial failure.

---

## Related commands

| Command | Purpose |
| --- | --- |
| `bun run provision:agent -- --profile single-workflow --repo OWNER/REPO` | `single-workflow` (default): create or verify bucket, IAM user, policy and (once) a key file; print manifest |
| `bun run provision:agent -- --profile fro-bot-storage --repo OWNER/REPO --workflow-name "NAME"` | Create or verify AWS OIDC, bucket, role, and policy; print manifest |
| `bun run provision:agent -- --repo OWNER/REPO --rotate-key` | `single-workflow`: mint a second key into a new key file |
| `bun run provision:agent -- --repo OWNER/REPO --force` | Reapply managed drift after review |
| `bunx @marcusrbrown/infra agent setup` | Configure model credentials; generalized replacement for `cliproxy setup` |
| `bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest handoff.json --key-file KEYFILE` | `single-workflow` (default): preflight, wire four variables and two secrets, verify or edit (`--write-workflow DIR`) the workflow |
| `bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest handoff.json --profile fro-bot-storage` | OIDC profile: preflight, wire five non-secret variables, verify workflow/environment |
| `bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest handoff.json` | Unwire variables (and secrets) and remove repo-scoped storage resources |

All `agent` setup/storage commands are mutating or environment-sensitive and are CLI-only; they are excluded from the MCP allowlist.
