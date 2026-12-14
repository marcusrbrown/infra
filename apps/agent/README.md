# Agent

Operator-run AWS provisioner for `fro-bot/agent` durable S3 session storage. No deploy target, no Docker Compose, no deploy workflow, and no GitHub Environment — this package is not deployable.

It provisions a dedicated S3 bucket and one least-privilege identity per consumer repository, in one of two profiles: `single-workflow` (default; one IAM user, inline policy and static access key, for repositories that run `fro-bot/agent` with `isolate-agent: true`) or `fro-bot-storage` (account-level GitHub Actions OIDC provider plus one IAM role and policy; short-lived credentials). It does not deploy an application or publish a package, and the provisioner never writes an AWS credential to GitHub: the `single-workflow` access key goes only to a new 0600 file, which `agent storage` turns into two Actions secrets and deletes. `apps/agent/src/key-layout.ts` defines the S3 key layout the Fro Bot Action uses, independent of the Action version, and the policy never widens beyond it.

## Provisioning

The only entry point is the provisioner script, run from the repository root through the root wrapper. `bun run provision:agent -- …` is `infra run provision:agent --`: it reads the inputs the manifest declares for the command from the secret store and starts the script with `--env-file=/dev/null`, so the root `.env` and the shell are not read. The repository comes from `--repo`, not from the store. Notices from the wrapper go to stderr, so `> handoff.json` holds only the manifest:

```bash
bun run provision:agent -- --profile single-workflow --repo OWNER/REPO [--plan]
```

This invokes `apps/agent/server/provision.ts` with the default `single-workflow` profile: it verifies or creates the bucket and its managed S3 controls, creates or verifies the repository IAM user and inline policy, mints one access key into a new 0600 file (only when the user has none; `--rotate-key` mints a second, `--key-file PATH` chooses the path), and readback-verifies the result. `--profile fro-bot-storage` instead discovers or creates the account-level `token.actions.githubusercontent.com` OIDC provider and the repository IAM role and policy. Managed drift is reported and halts by default:

```bash
bun run provision:agent -- --repo OWNER/REPO --force
```

Foreign or shared-resource drift remains a hard stop even with `--force`.

Teardown is scoped to one repository and defaults to retaining session objects:

```bash
bun run provision:agent -- --repo OWNER/REPO --teardown --manifest handoff.json --plan
bun run provision:agent -- --repo OWNER/REPO --teardown --manifest handoff.json
bun run provision:agent -- --repo OWNER/REPO --teardown --manifest handoff.json --purge-state
```

## Configuration

No GitHub Environment. Provisioning inputs are operator-local values in the secret store (`bunx @marcusrbrown/infra vault inputs import|set`), read by `infra run` — never a GitHub Environment, never committed, never a `.env`:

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
| `AGENT_WORKFLOW_NAME`                | —\*\*    | Workflow name pinned in the IAM trust policy         |

\* Superseded by `--repo OWNER/REPO`, which reads the repository and owner IDs from `gh api repos/OWNER/REPO`; the flag wins over these values. Required only when `--repo` is not given.

\*\* `fro-bot-storage` only; the `single-workflow` profile has no trust policy. `--workflow-name "NAME"` replaces it. Both are the workflow's display name, exactly its `name:` (for example `Fro Bot`), not a file name.

The provisioner deliberately ignores ambient `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` values — only the `AGENT_AWS_*` names are read. The provisioner writes nothing to GitHub.

Provisioning emits a single compact JSON handoff manifest (identifiers and resource names, never credential bytes). For `single-workflow`, wiring that manifest into a consumer repository writes four repository variables (`FRO_BOT_S3_BUCKET`, `FRO_BOT_S3_REGION`, `FRO_BOT_S3_PREFIX`, `FRO_BOT_S3_EXPECTED_BUCKET_OWNER`) and two secrets (`FRO_BOT_S3_ACCESS_KEY_ID`, `FRO_BOT_S3_SECRET_ACCESS_KEY`, from the key file), and verifies that the repository's Fro Bot workflow runs the agent with `isolate-agent: 'true'`. For `fro-bot-storage`, it writes exactly five non-secret repository variables: `FRO_BOT_S3_ROLE_TO_ASSUME`, `FRO_BOT_S3_BUCKET`, `FRO_BOT_S3_REGION`, `FRO_BOT_S3_PREFIX`, `FRO_BOT_S3_EXPECTED_BUCKET_OWNER`. The consuming repository must pre-create a `fro-bot-storage` GitHub Environment (exact main-only deployment-branch policy; no required reviewer, since the scheduled run is unattended) before its workflow references it; that environment belongs to the consumer repository, not to this one.

## Operations

Security boundary, AWS resource contract, teardown detail, and anti-patterns: [`apps/agent/AGENTS.md`](AGENTS.md).

Rollout, Go/No-Go, and monitoring: [`docs/runbooks/agent-s3-durable-storage.md`](../../docs/runbooks/agent-s3-durable-storage.md).

Key operational notes:

- Never let the AWS SDK fall back to ambient credentials for provisioning.
- Never widen the key layout to wildcards to make a run work.
- Never delete the shared bucket or account-level OIDC provider during per-repo teardown.
- `fro-bot-storage`: never grant `id-token: write` at workflow level or to content-triggered jobs.
- `single-workflow`: static keys only per repository, only with `isolate-agent: 'true'`, only in the env of the step that runs the agent.
- Never pass secret values in command arguments or commit them to the repository.

## CLI

```bash
bunx @marcusrbrown/infra agent setup                                          # generalized model-credential onboarding
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest FILE --key-file KEYFILE [--write-workflow DIR]  # single-workflow (default): variables + secrets, verify/edit workflow
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest FILE --profile fro-bot-storage  # OIDC profile: variables + verify workflow
bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest FILE  # unwire variables/secrets + remove repo-scoped resources
```

`agent storage` verifies live repository identity, the provisioned IAM identity (user or role) and S3 bucket, and the workflow contract before writing anything (the OIDC profile also checks the repository OIDC subject and Environment). AWS readback requires `AGENT_AWS_ACCESS_KEY_ID` and `AGENT_AWS_SECRET_ACCESS_KEY`; both storage commands reject credentials passed as options and require the local `aws` CLI. See [`AGENTS.md`](AGENTS.md) for the profile decision record.
