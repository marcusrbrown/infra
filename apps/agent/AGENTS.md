# Agent S3 Durable Storage Provisioner

The agent package is a private, operator-run AWS provisioner for `fro-bot/agent` durable session storage. It creates and verifies a dedicated S3 bucket and one least-privilege identity per consumer repository, in one of two profiles:

- **`single-workflow` (default)**: one IAM user and inline policy per repository, plus one static access key written to a 0600 file. The key reaches the repository as two Actions secrets (`FRO_BOT_S3_ACCESS_KEY_ID`, `FRO_BOT_S3_SECRET_ACCESS_KEY`) set in the env of the one step that runs `fro-bot/agent` with `isolate-agent: true`. No OIDC provider, role or GitHub Environment is involved.
- **`fro-bot-storage`**: the account-level GitHub Actions OIDC provider, plus one IAM role, trust policy and inline policy per repository. Short-lived credentials; the storage job is bound to the main-only `fro-bot-storage` Environment.

It does not deploy an application or publish a package. The provisioner never writes AWS credentials to GitHub; the CLI's `agent storage` writes the single-workflow secrets from the key file and then deletes the file.

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Provision / teardown entrypoint | `server/provision.ts` | IAM + S3 convergence, readback verification, handoff manifest, teardown flags |
| Action key layout | `src/key-layout.ts` re-exports `packages/shared/agent/key-layout.ts` | S3 session and coordination-lock paths the Action uses (Action lock `locks/action.json`, shared-checkout lock `locks/repo.json`), labeled `fro-bot-agent-s3-layout/1`; independent of the Action version |
| Provisioner tests | `server/provision.test.ts`, `server/provision-single-workflow.test.ts` | Mocked IAM/S3 boundary tests, drift handling, teardown safety; the second file covers the IAM-user profile and key-file handling |
| Key-layout tests | `src/key-layout.test.ts` | Canonical prefix and fail-closed layout contract |
| CLI wiring | `../../packages/cli/src/commands/agent/` | `storage.ts` (variables, secrets, preflight, teardown), `single-workflow.ts` (workflow verify and in-place edit), `workflow-verify.ts` (OIDC profile workflow checks) |

## SECURITY BOUNDARY

- Provisioning credentials are dedicated operator-local credentials. The provisioner accepts `AGENT_AWS_ACCESS_KEY_ID` and `AGENT_AWS_SECRET_ACCESS_KEY` (plus the optional `AGENT_AWS_SESSION_TOKEN`) and deliberately ignores ambient `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` values.
- **Two profiles, one policy.** Both profiles attach the same repo-scoped storage policy (`buildAgentStoragePolicy`), unchanged: to the IAM role for `fro-bot-storage`, as the inline policy of the IAM user for `single-workflow`. The bucket and key layout are shared.
- **Decision record (single-workflow is the default).** Static per-repository IAM user keys are accepted for the default profile because every consumer repository runs the published Action with `isolate-agent: true`. At `fro-bot/agent` v0.164.1 the agent's bash then runs as `fro-bot-sandbox` with UID separation (it cannot read the parent's `/proc/<pid>/environ`), the Action's `_temp` is ACL-protected, and `filterAgentEnv` passes no `AWS_*`, OIDC or runtime-token variables to it. The keys sit in the step env of the Action, out of the agent's reach. This replaces the earlier "no static AWS credentials" rule. The conditions that make it safe are enforced, not assumed: the CLI refuses a workflow without `isolate-agent: 'true'`, keys are per repository (a leak is bounded to that repository's prefix; the policy denies session deletes and version reads), and the key lives only in a 0600 file, then in Actions secrets. What `fro-bot-storage` still adds: short-lived STS credentials (nothing long-lived to leak or rotate) and the main-branch plus Environment trust boundary (only scheduled or main-dispatched runs can obtain credentials). Choose it where those matter more than a single workflow. `marcusrbrown/infra`'s own Fro Bot workflow moved to `single-workflow` so an `@fro-bot` mention can continue the session a PR review started: one `fro-bot` job handles every trigger, the keys sit in the agent step's env only, and the daily pass lost `id-token`. The operator sequence (provision, pre-wire the secrets before the PR is pushed, merge, wire, verify, retire the OIDC role) is in `docs/runbooks/agent-s3-durable-storage.md`, "Moving `marcusrbrown/infra` to `single-workflow`".
- Credentials never travel through argv, stdout, stderr or logs: the provisioner writes a new key only to an exclusively created 0600 file and prints the path, and `agent storage` reads the file and pipes each value to `gh secret set` over stdin.
- **`fro-bot-storage` only:** the workflow uses native GitHub OIDC → AWS STS and no static AWS credential is written to the repository.
- The bucket is separate from the gateway bucket. Each repository receives its own role and prefix-scoped policy; the session prefix has an explicit delete deny and each coordination lock (`locks/action.json` for the Action, `locks/repo.json` for the gateway's shared checkout) is a separate exact object ARN.
- **`fro-bot-storage` only:** content-triggered jobs must not reach the storage job. Only the `fro-bot-storage` environment on scheduled or main-branch dispatched runs may receive `id-token: write`. That environment requires the exact main-only deployment-branch policy and deliberately has no required reviewer, because the scheduled daily run must run unattended; the boundary is main-only deployment plus the environment-pinned OIDC trust.

### Provisioner IAM policy

The `AGENT_AWS_*` identity is the IAM user `infra-agent-provisioner`. The policy below is the minimum `server/provision.ts` calls; keep it in step with the `*Command` imports.

- **Role, OIDC provider (`fro-bot-storage` only):** `iam:CreateRole`, `iam:GetRole`, `iam:ListRoles`, `iam:UpdateRole`, `iam:UpdateAssumeRolePolicy`, `iam:TagRole`, `iam:PutRolePolicy`, `iam:GetRolePolicy`, `iam:DeleteRolePolicy`, `iam:DeleteRole`, `iam:CreateOpenIDConnectProvider`, `iam:GetOpenIDConnectProvider`, `iam:ListOpenIDConnectProviders`, `iam:AddClientIDToOpenIDConnectProvider`.
- **S3 bucket and objects (both profiles):** `s3:CreateBucket`, `s3:ListBucket` (also covers `HeadBucket`), `s3:GetBucketPublicAccessBlock`, `s3:PutBucketPublicAccessBlock`, `s3:GetBucketVersioning`, `s3:PutBucketVersioning`, `s3:GetEncryptionConfiguration`, `s3:PutEncryptionConfiguration`, `s3:GetBucketPolicy`, `s3:PutBucketPolicy`, `s3:GetLifecycleConfiguration`, `s3:PutLifecycleConfiguration`, `s3:ListBucketVersions`, `s3:ListBucketMultipartUploads`, `s3:DeleteObject`, `s3:DeleteObjectVersion`.
- **IAM users and access keys (`single-workflow` only):** needed in addition to the S3 permissions; this profile never touches roles or the OIDC provider. `iam:ListUsers` and `iam:ListUserTags` are used only by the audit; a provisioner that only provisions and tears down can omit them. Without the rest the first `single-workflow` run fails with `not authorized to perform: iam:GetUser`. Attach as an inline policy, replacing `<account-id>`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AgentStorageUsers",
      "Effect": "Allow",
      "Action": [
        "iam:GetUser",
        "iam:CreateUser",
        "iam:DeleteUser",
        "iam:TagUser",
        "iam:ListUserTags",
        "iam:GetUserPolicy",
        "iam:PutUserPolicy",
        "iam:DeleteUserPolicy",
        "iam:ListUserPolicies",
        "iam:ListAttachedUserPolicies",
        "iam:ListGroupsForUser",
        "iam:ListAccessKeys",
        "iam:CreateAccessKey",
        "iam:DeleteAccessKey"
      ],
      "Resource": "arn:aws:iam::<account-id>:user/fro-bot-agent-storage-*"
    },
    {
      "Sid": "AgentStorageUserAudit",
      "Effect": "Allow",
      "Action": "iam:ListUsers",
      "Resource": "*"
    }
  ]
}
```

## PROVISIONER INPUTS

Run the provisioner through the root wrapper, `bun run provision:agent -- …`, which is `infra run provision:agent --`: it reads the inputs `apps/vault/config/inputs.json` declares for the command from the secret store (one Touch ID) and starts the script under `--env-file=/dev/null`, so neither the repo-root `.env` nor the shell is read. Put these values in the store with `bunx @marcusrbrown/infra vault inputs import` (from an existing `.env`, once) or `vault inputs set <NAME>`; `vault inputs status` shows what is missing. They are operator-local and must never be copied into a GitHub Environment or committed:

| Variable                             | Required | Description                                          |
| ------------------------------------ | -------- | ---------------------------------------------------- |
| `AGENT_AWS_ACCESS_KEY_ID`            | ✓        | Dedicated AWS provisioning access key                |
| `AGENT_AWS_SECRET_ACCESS_KEY`        | ✓        | Dedicated AWS provisioning secret                    |
| `AGENT_AWS_SESSION_TOKEN`            | —        | Optional session token for the dedicated credentials |
| `AGENT_AWS_REGION`                   | —        | AWS SDK region; defaults to `us-east-1`              |
| `AGENT_S3_BUCKET`                    | ✓        | Dedicated action-state bucket name                   |
| `AGENT_S3_EXPECTED_BUCKET_OWNER`     | ✓        | Twelve-digit AWS account owner ID                    |
| `AGENT_S3_PREFIX`                    | ✓        | Canonical root prefix, without wildcard characters   |
| `AGENT_S3_SESSION_PREFIX`            | —        | Optional explicit session prefix override            |
| `AGENT_S3_METADATA_ARTIFACTS_PREFIX` | —        | Optional metadata/artifacts prefix override          |
| `AGENT_REPOSITORY_OWNER`             | —\*      | GitHub repository owner                              |
| `AGENT_REPOSITORY_NAME`              | —\*      | GitHub repository name                               |
| `AGENT_REPOSITORY_ID`                | —\*      | Live GitHub repository ID                            |
| `AGENT_REPOSITORY_OWNER_ID`          | —\*      | Live GitHub owner ID                                 |
| `AGENT_WORKFLOW_NAME`                | —\*      | Workflow display name (`name:`) pinned in the IAM trust policy |

\* Prefer passing the repository identity per invocation rather than storing it. Pass `--repo OWNER/REPO` on every run: the provisioner reads the numeric repository and owner IDs from `gh api repos/OWNER/REPO` (so `gh` must be signed in; `infra run` gives the child PATH and HOME) and uses them instead of the four `AGENT_REPOSITORY_*` values. If the environment also carries `AGENT_REPOSITORY_*` and they disagree, the flag wins and the override is reported by name. `--workflow-name "NAME"` replaces `AGENT_WORKFLOW_NAME` (`fro-bot-storage` only); both are the workflow's display name, exactly its `name:` (for example `Fro Bot`), which the trust policy matches as the OIDC `workflow` claim, not a file name. One rule checks the flag and the store value before any AWS client exists: 1 to 100 printable characters, no `*` or `?`, no leading `-`, no leading or trailing space. Without `--repo`, supply all four `AGENT_REPOSITORY_*` inputs. Only `fro-bot-storage` also requires a workflow name, from the flag or `AGENT_WORKFLOW_NAME`. `--repo` and `--workflow-name` also work with `--teardown`.

The `AGENT_S3_SESSION_PREFIX` and `AGENT_S3_METADATA_ARTIFACTS_PREFIX` values are optional inputs. The provisioner otherwise derives the layout from `AGENT_S3_PREFIX`. The layout is the Action's S3 key contract and does not depend on the Action version, so an Action bump needs no code change or re-provision; if upstream changes the contract, the daily storage run fails with AccessDenied, which is the signal to update `src/key-layout.ts`, bump the label, and re-provision. The policy is never widened to wildcards.

## PROVISIONING FLOW

1. Install the AWS CLI and GitHub CLI locally. The AWS CLI is also required by `agent storage` for provision-first resource readback; storage passes dedicated `AGENT_AWS_*` credentials through a restricted child environment and ignores ambient `AWS_*` values.
2. Create the dedicated AWS credentials and put the `AGENT_AWS_*` and `AGENT_S3_*` values above in the secret store (`vault inputs set` or `import`). The next step passes the repository with `--repo`, so leave the stored repository fields unset.
3. Run the root wrapper:

   ```bash
   bun run provision:agent -- --profile single-workflow --repo OWNER/REPO [--plan]
   ```

   The wrapper writes its own notices to stderr, so `> handoff.json` holds only the manifest. It invokes `apps/agent/server/provision.ts` with the default `single-workflow` profile. It verifies or creates the bucket and applies the managed S3 controls, then creates or verifies the repository IAM user (tagged `managed-by=fro-bot-agent-storage` plus the repository identity) and attaches the canonical inline policy. It mints one access key only when the user has none, writing it to a new 0600 file (`~/.config/infra/agent-storage/<user>.key.json`, or `--key-file PATH`; exclusive create, never overwritten) and printing only the path on stderr. A user with an unexpected extra inline policy, managed policy, group or foreign tag is foreign drift and halts even with `--force`.

   Add `--profile fro-bot-storage` for the OIDC profile: it discovers or creates the account-level `token.actions.githubusercontent.com` OIDC provider (appending the `sts.amazonaws.com` audience without recreating or changing existing thumbprints or audiences), creates or verifies the repository role, trust policy and policy, and readback-verifies the result.

   Rotation (`single-workflow`): `bun run provision:agent -- --repo OWNER/REPO --rotate-key` mints a second key (IAM allows two) into a new key file and leaves the old one active. Run `agent storage --key-file …` to replace the secrets, then delete the old key in IAM. A user already at two keys must lose one first.

4. Save the single compact JSON line printed by the provisioner (stdout) as the handoff manifest. Treat it as operator configuration: it contains identifiers and resource names, but never credential bytes.

Managed drift is reported and halts by default. Re-run with `--force` only after reviewing the reported difference:

```bash
bun run provision:agent -- --repo OWNER/REPO --force
```

Foreign or shared-resource drift remains a hard stop even with `--force`.

### Handoff manifest

The `single-workflow` manifest has a `profile` discriminator, an IAM user instead of a role, and a non-secret fingerprint (first 16 hex of the SHA-256 of the access key ID) of the key minted by that run; it carries no key material:

```json
{
  "profile": "single-workflow",
  "owner": "OWNER",
  "repo": "REPO",
  "repository_id": "...",
  "repository_owner_id": "...",
  "bucket": "BUCKET",
  "bucket_region": "REGION",
  "expected_bucket_owner": "ACCOUNT_ID",
  "s3_prefix": "fro-bot-state",
  "session_prefix": "fro-bot-state/github/OWNER/REPO/",
  "lock_key": "fro-bot-state/coordination/OWNER/REPO/locks/repo.json",
  "user_name": "fro-bot-agent-storage-OWNER-REPO",
  "user_arn": "arn:aws:iam::ACCOUNT_ID:user/fro-bot-agent-storage-OWNER-REPO",
  "policy_name": "fro-bot-agent-storage-OWNER-REPO",
  "access_key_fingerprint": "0123456789abcdef",
  "action_ref_verified": true,
  "key_layout_version": "fro-bot-agent-s3-layout/1"
}
```

A manifest without `profile` is the `fro-bot-storage` (OIDC) handoff. Its emitted JSON object has this shape:

```json
{
  "owner": "OWNER",
  "repo": "REPO",
  "repository_id": "...",
  "repository_owner_id": "...",
  "bucket": "BUCKET",
  "bucket_region": "REGION",
  "expected_bucket_owner": "ACCOUNT_ID",
  "s3_prefix": "fro-bot-state/",
  "session_prefix": "fro-bot-state/github/OWNER/REPO/",
  "lock_key": "fro-bot-state/coordination/OWNER/REPO/locks/repo.json",
  "role_name": "fro-bot-agent-storage-OWNER-REPO",
  "role_arn": "arn:aws:iam::ACCOUNT_ID:role/ROLE",
  "policy_name": "POLICY",
  "action_ref_verified": true,
  "key_layout_version": "fro-bot-agent-s3-layout/1",
  "oidc_provider_arn": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
}
```

`lock_key` is the `locks/repo.json` object; the Action lock `locks/action.json` is derived from the verified key layout. The exact owner/repository IDs, bucket region, role ARN, and key paths must come from the emitted manifest and live readback; operators must not hand-edit them.

## CLI COMMAND FLOW

`agent setup` owns the model-credential onboarding previously exposed as `cliproxy setup`. It supports the same model-credential options, including `--repo`, `--harness`, `--key`, `--providers`, `--model`, `--force`, `--dry-run`, `--verify-smoke`, and `--ack-key-reuse`. The legacy `cliproxy setup` command remains a compatibility wrapper over the shared implementation. `agent setup` does not create AWS resources and does not modify the consumer workflow.

Durable storage is explicit and uses the handoff manifest. `--profile` defaults to `single-workflow`; a manifest for the other profile is refused with a hint (a legacy OIDC manifest needs `--profile fro-bot-storage`).

```bash
# single-workflow (default): wire variables + the two key secrets, edit the consumer checkout in place
bunx @marcusrbrown/infra agent storage \
  --repo OWNER/REPO \
  --manifest handoff.json \
  --key-file ~/.config/infra/agent-storage/fro-bot-agent-storage-OWNER-REPO.key.json \
  --write-workflow ~/src/github.com/OWNER/REPO

# OIDC profile
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest handoff.json --profile fro-bot-storage
```

**single-workflow.** The command verifies live repository identity and reads back, through the hermetic `aws` environment, the IAM user (managed tags, exactly one inline policy equal to the canonical policy from `buildAgentStoragePolicy` — Deny statements and conditions included, order-insensitive; the builder lives in `packages/shared/agent/storage-policy.ts`, no attached policies or groups, at least one active access key by metadata only) and the bucket. It then checks the key file (regular file, mode 0600, same user, matching fingerprint, key ID among the active keys) and the workflow as it is on the repository's default branch, fetched through `gh api` (`--workflow PATH`, default `.github/workflows/fro-bot.yaml`, following a local composite action to the `fro-bot/agent` step): job-level `concurrency: {group: fro-bot-action-session-store, cancel-in-progress: false, queue: max}`; `s3-backup: 'true'`, the four `vars.FRO_BOT_S3_*` inputs, `s3-sse-encryption: AES256`, a 40-hex SHA pin that resolves, through `gh api repos/fro-bot/agent/tags`, to a `vX.Y.Z` release tag at or above `v0.164.1` (the audited isolation revision); and `isolate-agent: 'true'` as a literal on the agent step (required; never forwarded from a caller; the editor refuses to add or rewrite it). Direct workflows set `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` from the two secrets in the env of the agent step. With a composite action the calling step passes `s3-access-key-id` / `s3-secret-access-key` inputs from the secrets and only the inner agent step turns them into env; the S3 values and key inputs are only forwarded (empty or `'false'` defaults), never hard-coded, and AWS env anywhere else is refused. Inside a composite chain the key inputs (as traced, renamed or nested) may be read only by the forwarding `with:` entry and the agent step's `env.AWS_*`; any other `inputs.NAME` / `inputs['NAME']` reference, `toJSON(inputs)` or other whole-`inputs` expression is refused. No OIDC subject check or `id-token` permission is involved. Only after all checks pass does it write the four variables (`FRO_BOT_S3_BUCKET`, `_REGION`, `_PREFIX`, `_EXPECTED_BUCKET_OWNER`) and pipe each secret value to `gh secret set` over stdin, then delete the key file. If the file cannot be deleted it says so; delete it by hand.

The preflight also proves the key file by running `aws sts get-caller-identity` through a hermetic child env that carries only that key (never the operator's `AGENT_AWS_*` credentials, never argv) and requires the `Arn` to equal the manifest's `user_arn`; this happens before any GitHub write (and under `--plan`, which already reads the key file). For a credential-bearing local composite the verifier requires a preceding `actions/checkout` in the same job that fetches only this repository into the default path. It does not restrict the checkout `ref`; a workflow that checks out a pull request head before the composite must refuse fork heads first (operator constraint, see the runbook). `--write-workflow` refuses symlinks and out-of-checkout targets. A failing workflow check prints the unified diff that would fix it and modifies nothing; no variable or secret is written. `--write-workflow DIR` (a local checkout) is a separate local-only step: it applies the edits in place (YAML comments and formatting preserved, composite `action.yml` gets the optional inputs and forwarding), re-verifies them from disk, prints what to commit, and exits without any GitHub or AWS write. If a file changed since the plan, nothing is written. Commit, merge to the default branch, then run the wiring command. It refuses, rather than overwrites, an existing different job `concurrency` or AWS env. `--plan` writes nothing (no files, variables, secrets or key-file deletion) and never prints key bytes.

**fro-bot-storage.** The command verifies live repository identity, the provisioned IAM role and S3 bucket, the repository OIDC subject, and the effective workflow/environment contract before writing only the five non-secret `FRO_BOT_S3_*` variables. A failed workflow check emits a pasteable diff and never edits the workflow; apply the diff manually and rerun the command.

AWS readback requires `AGENT_AWS_ACCESS_KEY_ID` and `AGENT_AWS_SECRET_ACCESS_KEY`; ambient `AWS_*` values are ignored.

The storage teardown command reads the profile from the manifest. For `single-workflow` it removes the four variables and the two secrets, then invokes the repository-scoped provisioner teardown (deleting the access keys, inline policy, user and locks); for `fro-bot-storage` it removes the five variables and then the role and policy:

```bash
bunx @marcusrbrown/infra agent storage teardown \
  --repo OWNER/REPO \
  --manifest handoff.json
```

The default is to retain session objects. Add `--purge-state` to remove them, or `--plan` for a readback-only preview. If the GitHub side is removed but the AWS teardown fails, the error says so and the command is safe to re-run. Both storage commands reject credentials passed as options. The provisioner child process runs with `--env-file=/dev/null` and a restricted environment (`PATH`, `HOME`, locale and the provisioner's own `AGENT_*` variables only). The storage preflight requires the local `aws` CLI.

## AWS RESOURCE CONTRACT

The provisioner owns these controls:

- S3 public-access-block with all four settings enabled.
- S3 versioning enabled and SSE-S3 (`AES256`) encryption.
- A bucket policy denying non-TLS requests.
- Owned lifecycle rules `fro-bot-agent-session-90d`, `fro-bot-agent-metadata-30d`, `fro-bot-agent-noncurrent-30d`, and `fro-bot-agent-abort-mpu-7d`. Unrelated lifecycle rules are preserved.
- `single-workflow`: an IAM user with no console access, groups or managed policies, tagged `managed-by=fro-bot-agent-storage` and the repository identity, whose only grant is the inline storage policy below, and at most two access keys (one in normal operation, two during rotation).
- `fro-bot-storage`: an IAM role with a maximum session duration of at least 7200 seconds.
- `fro-bot-storage`: trust conditions for the `fro-bot-storage` environment, repository ID, owner ID, `refs/heads/main`, audience, and workflow. Both approved legacy and immutable-subject forms are represented by the provisioned trust policy.
- A least-privilege policy allowing session-prefix reads/writes and exact Get/Put/Delete on each coordination lock object (`AllowActionCoordinationLock` for `locks/action.json`, `AllowCoordinationLock` for `locks/repo.json`). Session-object deletes and version deletes are explicitly denied.

S3 lifecycle expiry is based on object last-modified time. The documented “inactivity” behavior is therefore write-through-based: a run that writes the session refreshes its age. It is not read-inactivity tracking and does not cap state that an active writer continually touches.

## TEARDOWN

The provisioner teardown path is scoped to the repository in the manifest and dispatches on its `profile`. For `single-workflow` it deletes the user's access keys first, then removes both coordination locks, deletes the inline policy and the user, and preserves the shared bucket. For `fro-bot-storage` it deletes the inline policy and role, removes both coordination locks, and preserves the shared bucket and GitHub OIDC provider. Session objects are retained by default. Use `--purge-state` only when the repository's session history should also be removed. Use `--plan` for a readback-only preview:

```bash
bun run provision:agent -- --repo OWNER/REPO --teardown --manifest handoff.json --plan
bun run provision:agent -- --repo OWNER/REPO --teardown --manifest handoff.json
bun run provision:agent -- --repo OWNER/REPO --teardown --manifest handoff.json --purge-state
```

Teardown validates the manifest identity and the role (or user) tags before mutating. A partial failure is safe to retry. If state deletion is impossible, the command reports `state purge impossible`, continues the scoped IAM cleanup, and leaves the shared resources intact.

## OPERATOR CHECKS

- Confirm the AWS account owner and bucket region before any mutation.
- Confirm the handoff manifest belongs to the intended live GitHub repository.
- Review every managed-drift diff before using `--force`.
- Never use the gateway bucket or wildcard repository prefixes in a consumer workflow. Static keys are acceptable only for the `single-workflow` profile, only per repository, and only with `isolate-agent: 'true'`; never put them at job or workflow level.
- `fro-bot-storage` only: preserve the environment's exact main-only deployment-branch policy before the workflow references it. Do not add a required reviewer; it would stall the unattended scheduled run.
- Use `.yaml` workflow files and SHA-pin all GitHub Actions with version comments.

## ANTI-PATTERNS

- Never let the AWS SDK fall back to ambient credentials for provisioning.
- Never widen the key layout to wildcards to make a run work.
- Never delete the shared bucket or account-level OIDC provider during per-repo teardown.
- `fro-bot-storage` only: never grant `id-token: write` at workflow level or to content-triggered jobs.
- Never pass secret values in command arguments, print them, or commit them to the repository. A key file is read once by `agent storage` and deleted; do not copy it.
- Never hard-code S3 inputs or the key values inside a composite action; forward them from the calling workflow. Never forward `isolate-agent`: it is the literal `'true'` on the agent step. Never put `AWS_*` env on the outer composite step, at job or workflow level, or on any inner step but the agent step.
