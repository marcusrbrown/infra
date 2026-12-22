---
title: 'Moving GitHub Actions deploys onto the secret store: what the eight app cutovers taught'
date: 2026-12-21
category: workflow-issues
module: infra
problem_type: workflow_issue
component: development_workflow
severity: high
applies_when:
  - 'Moving a workflow from GitHub Environment secrets to OpenBao reads with the job OIDC token'
  - 'Binding a CI role to GitHub OIDC claims'
  - 'A deploy treats an absent optional input as a feature turned off'
  - 'Seeding or rotating values that exist only as write-only GitHub secrets'
  - 'Deleting old secret copies or retiring an SSH deploy key after a cutover'
related_components:
  - authentication
  - tooling
tags:
  - github-actions
  - oidc
  - openbao
  - secret-store
  - deploy-cutover
  - optional-inputs
  - env-files
  - ssh-key-rotation
---

# Moving GitHub Actions deploys onto the secret store: what the eight app cutovers taught

## Context

Eight apps (umami, vpn, broker, cliproxy, dashboard, traces, gateway, keeweb) read their deploy inputs from OpenBao in CI. The job logs in with its own GitHub OIDC token through `infra ci exec`. This note covers what goes wrong when moving another app, or doing the same in another repository. The procedure is in [`docs/runbooks/vault.md`](../../runbooks/vault.md), "Store-fed deploys".

## Guidance

### Bind the role to claims a real run sent

Print the claims from a protected run before writing the role. Print decoded claim names and values, never the token. #2348 holds the temporary step used for umami.

The `bound_claims` block in `apps/vault/config/roles/ci-umami.json`:

```json
  "bound_claims": {
    "repository_id": "1200110668",
    "repository_owner_id": "831617",
    "environment": "umami",
    "ref": "refs/heads/main",
    "ref_protected": "true",
    "job_workflow_ref": "marcusrbrown/infra/.github/workflows/deploy-umami.yaml@refs/heads/main",
    "workflow_ref": "marcusrbrown/infra/.github/workflows/deploy.yaml@refs/heads/main",
    "event_name": ["push", "workflow_dispatch"]
  },
```

Bind `ref` on its own. When a job names an Environment, the default `sub` carries the Environment and no branch.

### Wire the workflow step

```yaml
      - name: Deploy umami
        working-directory: apps/umami
        run: bun --no-env-file ../../packages/cli/src/cli.ts ci exec --app umami -- bun --no-env-file src/deploy.ts
```

- Bun loads `.env` in every process. Pass `--no-env-file` to the CLI and to the child.
- The deploy job needs `id-token: write`, and so does the caller job in `deploy.yaml`.
- The role accepts one called workflow through one router. Give the callee a `workflow_call` trigger only.
- Add the app to `STORE_FED_APPS` in `packages/cli/src/lib/cert-hosts.ts`.
- A value the store cannot hold, such as an image digest built by the run, goes in the step's `env`.
- A refused request spends a token use. A CI step must make only the requests its policy grants.

### Get the values into the store first

- GitHub secrets cannot be read back. A value that exists only in an Environment has to come from somewhere else.
- `infra vault inputs import` reads the repo `.env`. `infra vault inputs recover` reads the gateway, dashboard and trace hosts, plus some GitHub variables. A deploy that wrote its secrets to the host left a readable copy there.
- A CI-only SSH key may be in neither place. On a host with a store certificate, rotate it so the store gets a copy (`rotate-deploy-key`).
- `ci exec` requires `<APP>_SSH_KEY` for a deploy even though the manifest marks it optional. CI has no ssh-agent and no certificate.
- Move Environment variables as well as secrets.

### Treat a missing optional input as a changed deploy

An absent optional input is not an error to the store. Without a guard, the deploy turns a feature off and still passes.

| App | What is absent or different | Result with no guard |
| --- | --- | --- |
| gateway | All four VAPID inputs | Push files are removed from the host |
| gateway | The operator listener inputs | The live listener is dropped |
| traces | `TRACES_INGEST_OPEN` is anything but `true` | Ingest closes |

One to three VAPID values are refused. An empty set is the case that needs a guard.

Guards in place:

- The gateway step passes `--store-backed`. The deploy then probes the live host, read-only, and stops before removing push or the listener. It does not guard the other optional groups.
- `DASHBOARD_OPERATOR_PUSH_ENABLED` is required in the manifest, so push cannot go off unnoticed.
- The runbook has a per-app pre-flight. `infra vault inputs status` lists missing optional inputs but does not fail on them.
- `ci exec` logs the optional names it did not find. Read that line on the first run.

For a new app, list every optional input and what the deploy does without it.

### Order the merge

The merge's push run goes straight to the approval gate.

1. Hold the gate.
2. Pull `main` locally.
3. Run `vault configure`.
4. Seed or rotate the values.
5. Run `vault inputs status`.
6. Approve.

`vault configure` reads role files from the checkout. On a stale checkout it reports "No changes" while the new role does not exist.

A published CLI carries the input manifest it was built with. Use the checkout CLI for new input names until a release ships.

### Delete the GitHub copies last

Delete an app's copies only after a store deploy of that app is confirmed in its run log and on the live service. Until then, write a rotation to both places. After deletion there is no fallback.

Copies that stay on purpose:

- `VPN_PEERS`, a secret in the `vpn` Environment. The roster is not a store input.
- `CLIPROXY_API_KEY`, a repository secret read by the auth monitor.
- `TRACES_INGEST_OPEN`, a repository variable read by the trace monitor.

A change to either of the last two is written to both places. Delete the copy of a value two apps share only after both have deployed from the store.

### Retire a static key by its recorded fingerprint

KeeWeb's host has no store certificate, so its deploy key is static and rotated by hand. Every attempt to infer which key was old had a gap:

- The bootstrap `.pub` file goes stale after a rotation. It matched nothing, and the old key stayed authorized.
- Selecting by comment tag or by the bootstrap key's fingerprint misses a seeded key that is neither.
- A substring match counts a commented-out line as an authorized key.
- A rewrite that checks only that the new key survived can drop unrelated keys.
- An allowlist has the opposite fault: it deletes any key the operator forgot to list.

The procedure that replaced it, in the runbook's "KeeWeb deploy key":

1. Record the fingerprint when a key is stored.
2. To retire, list the entries with line numbers and fingerprints.
3. Stop unless every expected fingerprint is there, old and new.
4. Delete by line number, keeping a backup.
5. Diff, list again, and log in with the new key only.

The delete, where `$F` is the `authorized_keys` file and the line numbers are examples:

```bash
S=bak-$(date +%Y%m%d%H%M%S); B="$F.$S"
sed -i."$S" '4d;7d' "$F"
```

Pin the login check to one key with `-F /dev/null`, `-o IdentitiesOnly=yes` and `-o IdentityAgent=none`. Without them the check can pass with a different key from the agent.

### Not worth building

- A revert rehearsal per app.
- A permanent leak-check command.
- A per-app rollback variable.

## Why This Matters

- A role bound to guessed claims refuses the login, or accepts more runs than intended.
- A deploy from an incomplete store can succeed while turning a live feature off.
- A deleted GitHub secret cannot be recovered from GitHub.

## When to Apply

- Moving another app's deploy inputs to the store.
- Doing the same with GitHub OIDC in another repository.
- Adding an optional input to a store-fed deploy.
- Rotating or retiring a static deploy key.

## Examples

A step that also needs values from the run (`.github/workflows/deploy-gateway.yaml`):

```yaml
      - name: Deploy gateway
        working-directory: apps/gateway
        env:
          GATEWAY_IMAGE_DIGEST: ${{ needs.build-images.outputs.gateway_digest }}
          WORKSPACE_IMAGE_DIGEST: ${{ needs.build-images.outputs.workspace_digest }}
        run: bun --no-env-file ../../packages/cli/src/cli.ts ci exec --app gateway -- bun --no-env-file src/deploy.ts --store-backed
```

## Related

- [`docs/runbooks/vault.md`](../../runbooks/vault.md): "Store-fed deploys" and "KeeWeb deploy key"
- [`docs/plans/2026-12-11-001-feat-vault-ci-gateway-oidc-plan.md`](../../plans/2026-12-11-001-feat-vault-ci-gateway-oidc-plan.md)
- [OpenBao and Dex sign-in proof of concept](../best-practices/openbao-dex-signin-poc-2026-12-04.md): an expired certificate looked valid because a static key answered instead
- [Hermetic AWS child environment for CLI subprocesses](../best-practices/dedicated-hermetic-aws-child-env-for-cli-subprocess-2026-08-03.md)
- [Gateway first deploy cascade](./gateway-first-deploy-cascade-2026-05-20.md)
- [Umami first deploy cascade](./umami-first-deploy-cascade-2026-05-29.md)
- #2326, #2334, #2348, #2350, #2355, #2361, #2377
