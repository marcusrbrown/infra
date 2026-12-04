---
title: "feat: CLI sign-in and OpenBao secret store"
type: feat
status: active
date: 2026-12-04
origin: docs/brainstorms/2026-12-04-cli-signin-secret-store-requirements.md
---

# feat: CLI sign-in and OpenBao secret store

## Overview

Replace the repo-root `.env` with a self-hosted OpenBao store, with Dex in the same compose stack for GitHub sign-in. The `infra` CLI gets two access tiers. A read-only status tier serves the operator, local agents and `infra mcp` with no prompt. An operator session covers everything else. It is issued after GitHub sign-in and a phone TOTP code, held in the Keychain, and released by a local helper only after Touch ID. Commands fetch only their declared secrets and reach hosts with short-lived SSH certificates. A disposable proof of concept gates all of it.

## Problem Frame

See origin. In short: 78 keys live in one `.env` that Bun loads into every Bun process started from the repo, including `infra mcp`, subagent lanes and nested deploy scripts. That has already leaked a webhook post and unrelated tokens to a child process. The CLI only works from a checkout. Seven host SSH private keys give root shells even to status checks, and nothing can be revoked centrally.

## Requirements Trace

- R1–R2. Proof-of-concept gate, with the Infisical fallback under the same checks (Unit 2).
- R3–R7. Interactive browser sign-in bound to the GitHub user ID, a short-lived Keychain session, logout and revoke-all, any-directory use (Units 6–7).
- R8–R11. Access tiers: a phone TOTP code on login and Touch ID on release for privileged commands, agents never use the operator session, a status token, and a status-only SSH certificate (Units 4–9).
- R12–R14. Per-command declared secrets, nothing written to disk, SSH certificates for every host `infra` connects to except KeeWeb, fail-fast with no valid session (Units 7–9). Unit 1 is the interim hardening for R12.
- R15–R18. Read audit, store on its own droplet with health and off-host snapshots, read lookup after compromise, offline break-glass kit (Units 3a, 3b, 4, 5, 7).
- R19–R21. Provision and local deploy scripts read from the store, `.env` retired, Actions secret names and workflows unchanged (Unit 10). The one exception is the per-host CI deploy key rotation (Unit 9).

## Scope Boundaries

- GitHub Actions and gateway or Fro Bot workspaces reading from the store.
- Headless Linux, SSH-session or device-code sign-in.
- Dynamic upstream credentials such as DigitalOcean or AWS tokens.
- Extending the broker.
- Moving the KeeWeb Mail-in-a-Box host to certificate trust.
- Containing arbitrary same-user code that the operator then approves, either at a Touch ID prompt or by typing the phone code, including its use of the approved command's temp key and SSH control socket. Approving a login the operator did not start is the same misuse. An agent driving the signed-in browser still cannot get a token without the phone code. This is an operator constraint, not a v1 control (see Key Technical Decisions).
- Exception to R21: the per-host CI deploy key rotates during cutover (Unit 9). The Actions secret names and workflows stay as they are, and only the host deploy key values change.

### Separate PR

- Unit 1, the interim `.env` hardening for nested deploy scripts, is in this plan but ships as its own PR before the store work.

## Context & Research

### Relevant Code and Patterns

- `packages/cli/src/lib/ssh-identity.ts` (`buildIdentityArgs`) and `packages/shared/server/droplet-helpers.ts` (`materializeIdentityFile`) are the single seam where a static key becomes `-i` arguments. A certificate becomes another argv fragment here.
- `packages/cli/src/commands/traces/remote.ts`: the validated-host, pinned-known_hosts, multiplexed SSH runner with a fixed command and hermetic child env. Every host SSH path should converge on it.
- Per-app SSH copies to migrate: `vpn/shared.ts` (user `ubuntu`), `gateway/status.ts`, `umami/status.ts`, `dashboard/status.ts`, `cliproxy/status.ts`, `broker/logs.ts`, plus `gateway/backup.ts` and `gateway/restore.ts`.
- Token lifecycle UX to mirror: `traces/token-common.ts` (fingerprint, scrub, `guarded`), and `traces/reader.ts` (`planDelivery`, `writeWorkstationFile` 0600 `wx`, `revokeOne`, `revokeAll`, a list that never prints a token). Hidden input comes from `traces/reader-backend.ts` `promptHidden` and `readStdin`.
- sshd drop-in pattern with an `sshd -t` gate and `.rejected` rollback: `apps/traces/server/provision.ts` (hardening files).
- New app template: `apps/traces` and `apps/broker`. Package layout, `provision`/`deploy` wrappers in the root `package.json`, `deploy-<app>.yaml`, the `deploy.yaml` paths filter and notify jobs, known_hosts in both files, status integration, the daily report rows in `fro-bot.yaml`, and docs-site services and diagrams.
- MCP gating has three layers: `packages/cli/src/commands/mcp.ts` `MCP_ALLOWLIST`, the `permission` block in `opencode.jsonc`, and `packages/cli/src/conventions.test.ts` `SENSITIVE_MCP_COMMANDS`.
- Build model: `packages/cli/scripts/build.ts` bundles to `dist/cli.js`, inlines `packages/shared`, and keeps runtime deps external. It ships no native binary today.

### Institutional Learnings

- `docs/solutions/workflow-issues/traces-first-deploy-cascade-2026-11-22.md`:
  - Multiplex every SSH and scan call, because `ufw limit 22/tcp` allows 6 connections per 30 seconds.
  - Create DNS before pinning, and compare scanned host keys against the provider console.
  - Pre-create the gated, main-only Environment.
- `docs/solutions/workflow-issues/gateway-first-deploy-cascade-2026-05-20.md`: secret bytes go over stdin only, and a materialized private key needs its final newline.
- `docs/solutions/workflow-issues/umami-first-deploy-cascade-2026-05-29.md`: configure the Environment's reviewer before the merge that first triggers a deploy, and use `IdentitiesOnly=yes` with file-backed keys.
- `docs/solutions/workflow-issues/gateway-do-firewall-in-deploy-path-2026-06-19.md`: the cloud firewall belongs in provisioning, and a DigitalOcean firewall denies everything by default.
- `docs/solutions/best-practices/dedicated-hermetic-aws-child-env-for-cli-subprocess-2026-08-03.md`: default-deny child environments.
- `docs/solutions/integration-issues/fro-bot-storage-egress-allowlist-false-outage-2026-08-03.md`: processes running as the same user can read each other's credentials.
- `docs/solutions/integration-issues/broker-credential-lifecycle-restart-races-2026-07-02.md`: revoke by restart-stable evidence, never by absence from volatile state.

### External References

- OpenBao 2.7.3:
  - SSH CA: https://openbao.org/docs/api/secret/ssh/. A request's `critical_options` replaces the role default unless the ACL denies that parameter.
  - JWT/OIDC browser login: https://openbao.org/docs/auth/jwt/
  - Token and lease revocation: https://openbao.org/docs/api/auth/token/ and https://openbao.org/docs/api/system/leases/
  - Policies and `denied_parameters`: https://openbao.org/docs/concepts/policies/
  - Audit and `sys/audit-hash`: https://openbao.org/docs/audit/ and https://openbao.org/docs/api/system/audit-hash/
  - Seals: https://openbao.org/docs/concepts/seal/
  - Raft snapshots: https://openbao.org/docs/api/system/storage/raft/
- Dex GitHub connector, which exposes the numeric GitHub ID through `federated:id`: https://dexidp.io/docs/connectors/github/
- OpenSSH `TrustedUserCAKeys`, `AuthorizedPrincipalsFile`, `Match` and `ForceCommand`: https://man.openbsd.org/sshd_config
- Apple keychain access control and TN3137: https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains
- MCP authorization (stdio servers take credentials from the environment): https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "build-new-within-scope",
  "scope": "whole repo (marcusrbrown/infra @ main): apps/*, packages/*, .github/workflows, docs/",
  "freshness": {
    "vcs_reference": "49cd7611538f0b9f02223d5d6ffe5aaacc183585"
  },
  "budget": {
    "max_search_passes": 3,
    "max_candidate_inspections": 12,
    "exhausted": false
  },
  "candidates": [
    {
      "path_or_symbol": "apps/broker/src/oidc.ts verifyOidcToken, policy.ts, mint.ts, sweeper.ts",
      "description": "Verifies GitHub Actions OIDC tokens and mints and sweeps expiring CLIProxyAPI keys for one workflow.",
      "disposition": "insufficient",
      "insufficiency_reason": "Authenticates a CI workload, not a human; mints one credential type; no session, SSH signing or secret serving; kept unextended by decision."
    },
    {
      "path_or_symbol": "packages/cli/src/commands/traces/{reader,sender,token-common}.ts",
      "description": "Issues, lists and revokes long-lived scoped bearer tokens with fingerprints, a 0600 workstation file and revoke-all.",
      "disposition": "insufficient",
      "insufficiency_reason": "No operator authentication, expiry or Keychain storage; scoped to the traces gate. Lifecycle UX is mirrored."
    },
    {
      "path_or_symbol": "packages/cli/src/commands/traces/reader-backend.ts promptHidden / readStdin",
      "description": "Hidden credential prompt with a non-TTY stdin fallback.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/cli/src/lib/ssh-identity.ts buildIdentityArgs",
      "description": "Turns a key or the agent into ssh identity arguments with cleanup.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/traces/remote.ts buildRemoteArgv / withRemoteSession / childEnv",
      "description": "Pinned, multiplexed, fixed-command SSH runner with a hermetic env.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "apps/traces/server/provision.ts sshd hardening drop-in",
      "description": "Writes sshd_config.d drop-ins behind an sshd -t gate with rollback.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "packages/cli/src/commands/mcp.ts MCP_ALLOWLIST + opencode.jsonc permission + conventions.test.ts SENSITIVE_MCP_COMMANDS",
      "description": "Three-layer gating of agent-callable commands.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "Keychain, Touch ID, OpenBao, Infisical and SSH-CA code (searched; none found)",
      "description": "No code in the repo handles the Keychain, user presence, a vault or certificate signing.",
      "disposition": "insufficient",
      "insufficiency_reason": "Absent in the surveyed scope (lexical search only)."
    }
  ]
}
```

## Key Technical Decisions

- **OpenBao with Dex in one compose stack** on its own droplet, with Caddy for TLS. OpenBao has no browser GitHub flow, and its GitHub plugin takes a token from disk, which R3 forbids. The CLI drives OpenBao's OIDC login (`auth_url`, a loopback callback, then `callback`). Dex federates GitHub and always shows its approval screen (`skipApprovalScreen: false`). The OIDC role binds to Dex's connector ID plus the operator's numeric GitHub ID. OpenBao login MFA (TOTP) is enforced on the OIDC mount, so the operator token is issued only after OIDC and TOTP both succeed. (see origin: Key Decisions)
- **Two token tiers, both OpenBao service tokens.**
  - The operator token comes from OIDC login plus TOTP login MFA, with a short TTL and explicit max TTL. Its policy allows declared secret reads, the non-secret host config at `config/hosts`, `ssh/sign/operator`, `sys/audit-hash`, the admin paths the CLI's vault commands need, and status-token management.
  - The status token is issued per consumer by a privileged command, with a 90-day explicit max TTL and no renewal.
    - It can `update` `ssh/sign/status`, with the `critical_options`, `extensions`, `valid_principals`, `ttl` and `key_id` parameters denied.
    - It can `read` `config/hosts`, which holds host addresses and no secret. It reads nothing else.
    - It is issued with `no_default_policy`.
    - The token file records its issue and expiry times. `auth status-token list` shows age and expiry, `status` warns 14 days before expiry, and rotation is an operator action.
- **Touch ID through a local Swift helper.**
  - Biometric keychain items need a signed app with a provisioning profile, which a bunx-installed CLI can't ship.
  - Instead, a small Swift helper ships as source in the CLI package. `infra` compiles it on first use with the Xcode Command Line Tools, ad-hoc signs it, and caches it under `~/.local/share/infra/` keyed by a source hash.
  - The helper owns a legacy-keychain generic-password item whose ACL trusts only the helper binary. Any other reader triggers the system keychain dialog.
  - On each request the helper runs `LAContext.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics)` with a reason naming the command and target, then writes the token to its stdout pipe for that one invocation. It refuses when no GUI session or sensor is available.
  - `infra login` asks the helper for a Touch ID confirmation, which releases nothing, before it starts the flow, and Dex always shows its approval screen. Both are supported-path checks. They run on the client, so neither proves to OpenBao that a person was present.
  - The factor the issuer verifies is TOTP. OpenBao login MFA (TOTP) is enforced on the OIDC operator login, and the code comes from the operator's phone. The operator holds the seed in the phone authenticator and the offline kit, never on the workstation or in the store's KV. OpenBao keeps its own copy in internal storage, so it is also in Raft and volume snapshots. Even in a browser already signed in to GitHub, an agent cannot get a token without the code.
  - The R8/R9 guarantee rests on TOTP for login and on Touch ID for releasing the session.
  - The Touch ID path guards the supported CLI. A same-user process can still ask the helper and show a misleading reason, so the operator approves only prompts he started. Typing the phone code for a login he did not start is the same misuse. Code running as the operator can also use an approved command's temp key and SSH control socket while the command runs. These limits are documented as the operator constraint. The proof of concept verifies the prompt from an OpenCode-launched shell and that a direct `security find-generic-password` does not return the value silently.
- **Status tier is status SSH plus public probes.**
  - Each host gets an `infra-status` account. Its `AuthorizedPrincipalsFile` accepts only the `infra-status` principal.
  - sshd matches the account (`Match User infra-status`) with `ForceCommand` to a root-owned status script, `DisableForwarding yes` (TCP, agent, X11 and Unix-socket forwarding) and `PermitTTY no`. The restriction holds whatever the certificate contains.
  - The account has one sudoers rule: NOPASSWD, no arguments, for that script only. The script ignores the client's command. It emits only what today's status commands read: compose service states, `wg show` summary, the health verdict and workspace memory.
  - CLIProxyAPI management and model checks need real keys. In the status tier they report `unknown` with a remediation, and they run in full only in the operator tier. The MCP tool `cliproxy models` stays and returns `unknown` with remediation in the status tier, with no prompt.
  - Logs, open, backup and restore commands run in the operator tier.
- **Certificates.**
  - Ed25519 keys are generated per command. The private key exists only as a temp file in a 0700 per-run directory, removed on exit. The SSH ControlPath socket lives in the same directory. Status and operator never share a master.
  - Both roles have a 5-minute `ttl` and `max_ttl`.
  - The operator role allows only the host's existing login user (`root`, or `ubuntu` on the VPN box), and the extensions `permit-pty` and `permit-port-forwarding`, which `traces open` needs.
  - The status role allows one principal, `infra-status`, and no extensions.
- **Host cutover, one host at a time.**
  - Add the CA trust drop-in, the status account and the principals alongside the existing keys.
  - Flip that host's flag, then verify a fresh operator-cert login, a status-cert login and a status-cert refusal of any other command.
  - Rotate that host's CI deploy key: new keypair, `gh secret set` on the same name, and the new public key added to `authorized_keys`.
  - Verify the next CI deploy and a local `--local` deploy of that app, which connects with the operator certificate.
  - Only then remove the old public key and delete the workstation copy.
  - The rotation changes host deploy key values, not secret names or workflows. It is a deliberate exception to R21 (see Scope Boundaries).
  - The vault host trusts its own CA like every other host. Break-glass SSH to it uses the kit key.
  - New droplets get CA trust through cloud-init `user_data` at create time. The DigitalOcean-registered key remains as the provider-level recovery path.
- **Unseal: a single Shamir share** kept in the offline kit. `infra vault unseal` takes it at a hidden prompt. A sealed store raises an alert through the existing deploy-health and daily-report path.
- **Audit:** a file audit device on the store's volume, rotated, and included in volume snapshots. If audit is unwritable, OpenBao blocks requests. That is accepted, and it surfaces as `unknown` or failure with remediation.
  - `infra auth reads <accessor>` runs in the operator tier. It computes the hash with `sys/audit-hash`, then searches the audit files on the vault host over an operator-certificate SSH session.
  - It reports `partial` when rotated files or records after a restored snapshot are missing.
  - When the result is partial, rotation after a compromise stays conservative: rotate everything the token's policy could read.
- **Backups:**
  - A systemd timer on the vault host writes a Raft snapshot to the volume, then writes a non-secret freshness marker holding the time of the last successful snapshot. It uses a token that lives only on that host, with a policy that allows only the snapshot endpoint.
  - The scheduled workflow `vault-backup.yaml` only takes the DigitalOcean volume snapshot, with a snapshot-scoped token secret (`VAULT_SNAPSHOT_DO_TOKEN`, mirroring `TRACES_SNAPSHOT_DO_TOKEN`).
  - Caddy serves the marker at a fixed public path. The public status probe and the daily report alert when it is older than the threshold or missing, so a stopped timer alerts even when the volume snapshot succeeds. `vault status` shows the age.
  - Restore is rehearsed once against a fresh droplet using only the offline kit.
- **Secret layout:** one KV v2 mount, with paths per app and secret named as in today's `.env`. Host addresses (`GATEWAY_HOST`, `VPN_HOST`, `UMAMI_DOMAIN` and the like) live at the non-secret path `config/hosts`, which the status token may read. The VPN address is never written to a tracked file. Commands and scripts declare the paths they read.
  - A single resolver selects its source explicitly. In GitHub Actions (`GITHUB_ACTIONS=true`) it uses the Actions-injected env, as today. Locally it reads the store with the operator token. It never falls back from one to the other.
  - It hands values to a child process by explicit env map with `--no-env-file`.
- **Bootstrap:**
  - The store is provisioned with the DigitalOcean token from the offline kit (during migration, from the current `.env`).
  - `bao operator init` runs over SSH on the host, against loopback, before the firewall opens 443. It produces the share and root token. A failed or unexpected init means rebuild the droplet, never trust it.
  - The root token configures auth, policies, roles and audit through a declarative apply, and is then revoked.
  - Later configuration changes run under the operator policy's admin paths.

## Open Questions

### Resolved During Planning

- Sign-in path: OpenBao OIDC plus co-located Dex, confirmed by the operator.
- Unseal model: one Shamir share, manual unseal through `infra vault unseal`.
- Touch ID mechanism: a locally built, ad-hoc signed Swift helper that owns a legacy-keychain item. The proof of concept verifies it.
- `infra mcp` status token: delivered by `infra auth status-token issue --consumer mcp` to a 0600 file under `~/.config/infra/`. The MCP server reads that file. Rotation issues the new token, verifies it, then revokes the old one.
- CLIProxyAPI checks under the status tier: reported as `unknown`.

### Deferred to Implementation

- Operator token TTL values: starting points are 1 hour with an 8 hour max. Tune after the proof of concept. The status token is fixed at a 90-day explicit max TTL, not renewable.
- Droplet size: start at 2 vCPU and 2 GB, then measure under login, snapshot and restart during the proof of concept.
- OIDC `bound_claims` syntax for Dex's nested federated claims. Verify against a real token in the proof of concept.
- Whether the Swift helper builds cleanly under the installed CLT on every target Mac.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

```mermaid
sequenceDiagram
  participant Op as Operator / agent shell
  participant CLI as infra (bun)
  participant H as Touch ID helper
  participant KC as Keychain item
  participant B as OpenBao (+Dex)
  participant Host as Droplet sshd

  Note over CLI: status tier
  CLI->>B: ssh/sign/status (status token file)
  B-->>CLI: 5-min cert, principal infra-status
  CLI->>Host: ssh infra-status@host (cert)
  Host-->>CLI: fixed status output only (sshd ForceCommand)

  Note over CLI: operator tier
  Op->>CLI: infra gateway deploy --local
  CLI->>H: release session (reason: deploy gateway)
  H->>Op: Touch ID prompt
  H->>KC: read item (ACL trusts helper only)
  H-->>CLI: operator token (stdout pipe, this call only)
  CLI->>B: read declared KV paths + ssh/sign/operator
  B-->>CLI: values + cert (audited)
  CLI->>Host: deploy over multiplexed ssh
```

## Implementation Units

### Phase A: Interim hardening

- [ ] **Unit 1: Stop nested Bun children loading `.env`**

**Goal:** Every `--local` deploy gets only its allowlisted env, matching what #2213 did for dashboard.

**Requirements:** R12 interim; the origin's quick-fix decision.

**Dependencies:** None. This unit is in this plan but ships as its own PR, before the store work.

**Files:**
- Modify: `packages/cli/src/commands/{gateway,umami,vpn,cliproxy,broker,traces}/deploy.ts`
- Test: `packages/cli/src/commands/{gateway,umami,vpn,cliproxy,broker,traces}/deploy.test.ts`
- Create: a changeset for the CLI.

**Approach:**
- Spawn with `bun --no-env-file`, either running the entry script directly or as `bun --no-env-file run src/deploy.ts` with cwd set to the app dir. Keep each app's existing allowlist.
- The `infra mcp` launch change lands in Unit 8, once the status tier exists. Until then MCP still needs host keys from `.env`.

**Patterns to follow:**
- `getDashboardLocalDeployCommand` and its subprocess test (#2213).

**Test scenarios:**
- Integration: for each app, a stub entry script in a temp dir with a `.env` holding a sentinel. Spawned with the real argv and cwd, the sentinel is absent and an allowlisted name is present.
- Edge case: an allowlisted name that is unset is omitted, not forwarded as an empty string.

**Verification:**
- No local deploy child can see a variable outside its allowlist, even with a `.env` in its cwd.

### Phase B: Proof of concept (gate)

- [ ] **Unit 2: Disposable proof of concept and go/no-go record**

**Goal:** Prove every R1 check on a throwaway droplet before anything real moves. Record the result.

**Requirements:** R1, R2.

**Dependencies:** None.

**Files:**
- Create: `docs/solutions/integration-issues/openbao-dex-signin-poc-2026-12.md` (results, measured footprint, exact `bound_claims`, helper behaviour)
- Create: scratch compose, config and helper prototype under the proof-of-concept branch only. These are not merged.

**Approach:**
- One disposable droplet running OpenBao 2.7.3, Dex and Caddy, plus one disposable target droplet with the CA drop-in, the `infra-status` account and the status script.
- Run each check:
  - footprint under login, snapshot and restart;
  - a browser OIDC login bound to the GitHub ID;
  - an operator-cert login;
  - a status cert that runs status and refuses a shell, another command, a pty, agent, X11, Unix-socket and TCP forwarding, and an override of `critical_options`, `extensions`, `valid_principals`, `ttl` or `key_id` in the sign request, with the restriction held by sshd and not by the certificate;
  - OpenBao login MFA (TOTP) is enforced on the OIDC auth mount, and the CLI can complete it. Record whether this version uses a CLI passcode prompt, the `X-Vault-MFA` header or the `sys/mfa/validate` two-step flow;
  - go/no-go, independent of `infra login`: with an existing authorized GitHub browser session and browser automation available to a local agent, no usable operator token is issued without the TOTP code;
  - with GitHub already signed in and the app already authorized, a login started by a script without the operator does not complete without a click on Dex's approval screen;
  - a Touch ID prompt from an OpenCode-launched shell, both denied and approved, with the screen locked and over SSH into the Mac;
  - a direct keychain read without the helper;
  - reboot and unseal;
  - restore onto a fresh droplet from the snapshot plus the offline kit;
  - revoke-all with a live SSH master open.
- Inspect each certificate with `ssh-keygen -L`.
- Destroy both droplets afterwards.
- Try Infisical only if OpenBao+Dex fails the sign-in check, and run the same checks on it. If OpenBao fails any other check, or Infisical fails any check, stop and return the decision to the operator. A missing login MFA is not a sign-in failure under this rule: stop and return the decision to the operator, and do not try Infisical.

**Test scenarios:**
- Test expectation: none. This unit produces evidence, not shipped code. Each check is recorded pass or fail with redacted output only: no operator identity details beyond what is already public, no OAuth client secrets, no tokens or token responses, no host addresses, and no TOTP seeds or codes.

**Verification:**
- The solution doc records all checks as passed, or the go/no-go decision is escalated.

### Phase C: The store

- [ ] **Unit 3a: `apps/vault` store app (provision, compose, deploy, commands)**

**Goal:** A deployable store droplet that follows the traces and broker app conventions.

**Requirements:** R16, R18.

**Dependencies:** Unit 2 passed.

**Files:**
- Create: `apps/vault/{package.json,AGENTS.md,README.md,docker-compose.yaml,config/*}`
- Create: `apps/vault/server/provision.ts` and its test. This covers the droplet, volume, firewall (22 restricted, 443 opened only after init), DNS, sshd hardening drop-in, host-key pinning and the init step.
- Create: `apps/vault/src/deploy.ts` and its test, with an exported deploy input list.
- Create: `.github/workflows/deploy-vault.yaml`.
- Modify: `.github/workflows/deploy.yaml`, the root `package.json` (`provision:vault`, `deploy:vault`), `.github/known_hosts`, `packages/cli/src/resources/known_hosts`, and `.github/renovate.json5` (image pins).
- Create: `packages/cli/src/commands/vault/{index,status,deploy,unseal}.ts` and tests, registered in `packages/cli/src/cli.ts`.
- Modify: `packages/cli/src/conventions.test.ts` (notify list, `SENSITIVE_MCP_COMMANDS` for `vault unseal`, `MCP_ALLOWLIST` for `vault status`).
- Create: a changeset for the CLI.

**Approach:**
- The compose stack is OpenBao (Raft on the volume), Dex (SQLite on the volume) and Caddy, with digest-pinned images.
- Provision runs `bao operator init` over SSH on the host, against loopback, before the firewall opens 443. It prints the share and root token once to the operator's terminal, for the offline kit. Neither is logged or written to a file. Only then does provision open 443.
- A failed or unexpected init (an SSH failure, an already-initialized store, or a share count other than one) aborts before 443 opens. The answer is to rebuild the droplet, never to trust it.
- Deploy never overwrites store data and never needs the root token.
- `vault status` reports reachability, sealed or unsealed, and audit writable. Snapshot age is added in Unit 5.
- `vault unseal` reads the share at a hidden prompt and sends it over HTTPS only.
- There is no `vault logs` command. Break-glass SSH to the vault host uses the kit key.

**Execution note:** Implement the provision and deploy entrypoints test-first, with injected spawn and fetch.

**Patterns to follow:**
- `apps/traces/server/provision.ts`, `apps/traces/src/deploy.ts`, `packages/cli/src/commands/traces/status.ts`, `traces/reader-backend.ts` `promptHidden`.

**Test scenarios:**
- Happy path: provision creates the droplet, volume and firewall, runs init over loopback SSH, then opens 443 and pins host keys, using one multiplexed SSH session.
- Error path: a failed, repeated or unexpected init leaves 443 closed and tells the operator to rebuild.
- Error path: a probe whose remote output is inconclusive fails closed, naming the path and exit code.
- Happy path: `vault status` maps sealed, unsealed, unreachable and audit-blocked to distinct observations.
- Error path: `vault unseal` without a TTY and without stdin refuses. The share never appears in argv or output.
- Integration: the conventions tests pass with the new app in the notify and MCP lists.

**Verification:**
- `bun run provision:vault` then `deploy:vault` produce a reachable, sealed store, and `infra vault status` reports it.

- [ ] **Unit 3b: Status, daily report and docs integration for the store**

**Goal:** The store appears in unified status, the daily report, the docs site and the repo docs.

**Requirements:** R16.

**Dependencies:** Unit 3a.

**Files:**
- Modify: `packages/cli/src/commands/status.ts`, `packages/shared/status/history-schema.ts` `APP_IDS`, `src/status/public-probes.ts`, `src/status/declared.ts`, and the status fixtures.
- Modify: `.github/workflows/fro-bot.yaml` (Deploy Pipeline Health rows), and the health list in `packages/cli/src/conventions.test.ts`.
- Modify: `apps/docs` services, diagrams, redaction allowlist and fixture history.
- Modify: root `AGENTS.md`, `ARCHITECTURE.md` and `STRUCTURE.md`.
- Create: a changeset for the CLI.

**Approach:**
- Add the vault app to `APP_IDS` and the public probes, so `status` reports reachability and the sealed state with no token.
- Add a probe of the snapshot freshness marker, served at a fixed public path on the vault host. It reports an alert when the marker is older than the threshold or missing. The probe stays off until Unit 5 ships the timer and the route.
- Add the daily report rows, so a sealed store and a stale marker raise an alert through the deploy-health path.

**Test scenarios:**
- Happy path: the status fixtures include the vault app, and `status --json` emits its observations.
- Error path: a marker older than the threshold raises the alert even when the last volume snapshot succeeded.
- Error path: a missing marker raises the alert.
- Happy path: a fresh marker reports ok, and the probe reports nothing while it is off.
- Integration: the conventions tests pass with the vault app in the health list, and the docs build passes both redaction gates.

**Verification:**
- `infra status` shows the store, and the docs site builds with the new service and diagram.

- [ ] **Unit 4: Store configuration as code**

**Goal:** Auth, policies, SSH roles, audit and KV apply declaratively and idempotently.

**Requirements:** R3, R6, R9–R11, R15, R17.

**Dependencies:** Unit 3a.

**Files:**
- Create: `apps/vault/config/{policies/*.hcl,roles/*.json,dex.yaml}`
- Create: `apps/vault/src/configure.ts` and its test.
- Create: `packages/cli/src/commands/vault/configure.ts` and its test.
- Create: a changeset for the CLI.

**Approach:**
- The first run uses the init root token, entered at a hidden prompt, then revokes it.
- Later runs use the operator session, which goes through Touch ID.
- Configured items:
  - OIDC mount and role, bound to the Dex connector plus the numeric GitHub ID, with a loopback redirect URI;
  - a TOTP login MFA method, enforced on the OIDC mount for the operator role;
  - operator, status and snapshot policies;
  - `ssh` mount, CA, and the `operator` and `status` roles;
  - a file audit device;
  - KV v2, with the non-secret host config at `config/hosts`.
- The `status` role allows one principal, `infra-status`, with a 5-minute `ttl` and `max_ttl` and no extensions.
- The `operator` role allows only the host's existing login user, with a 5-minute `ttl` and `max_ttl`, and the extensions `permit-pty` and `permit-port-forwarding`.
- The status policy allows `update` on `ssh/sign/status` and `read` on `config/hosts`. It denies the `critical_options`, `extensions`, `valid_principals`, `ttl` and `key_id` parameters.
- The snapshot policy allows only the Raft snapshot endpoint.
- The operator policy covers declared secret reads, `config/hosts`, `ssh/sign/operator`, `sys/audit-hash`, status-token management, snapshot-token issue, and the admin paths the vault commands need.
- `dex.yaml` sets `skipApprovalScreen: false`, so every login shows Dex's approval screen.
- The first run also enrols the operator's TOTP before the root token is revoked, because a login needs MFA and enrolment cannot wait for one. It creates the operator's entity and alias, generates the seed, and shows it once at the terminal for the phone authenticator and the offline kit. The seed is never logged, written to a file or stored in KV.
- Status tokens are issued by operator command, so the login MFA enforcement does not touch them.

**Execution note:** Test-first against recorded OpenBao API responses.

**Test scenarios:**
- Happy path: the apply is idempotent, so a second run makes no writes.
- Error path: if the status policy file loses any of its `denied_parameters`, a conventions-style test fails.
- Error path: a conventions-style test fails if `dex.yaml` skips the approval screen.
- Error path: a test fails if the OIDC mount has no login MFA enforcement, or the enforcement targets another mount.
- Edge case: an OIDC role without a GitHub-ID binding is rejected by the apply.
- Integration: against a local compose store started from the `apps/vault` compose, a status token can't sign with `critical_options`, `extensions`, `valid_principals`, `ttl` or `key_id` set, can't read any KV path except `config/hosts`, and gets a certificate with principal `infra-status`, 5-minute validity and no extensions.
- Integration: a snapshot token can read the Raft snapshot endpoint and nothing else.

**Verification:**
- A fresh store reaches the full configured state from one command, and the init root token is revoked.

- [ ] **Unit 5: Backups, monitoring, offline kit and restore rehearsal**

**Goal:** The store can be recovered from the offline kit alone.

**Requirements:** R16, R18; success criterion "rehearsed once".

**Dependencies:** Units 3a, 3b, 4.

**Files:**
- Create: `apps/vault/config/vault-raft-snapshot.{service,timer}`, a systemd timer on the vault host. The service writes a Raft snapshot to the volume, then writes the freshness marker. `apps/vault/src/deploy.ts` installs them.
- Modify: the Caddy config under `apps/vault/config/`, serving the marker at a fixed public path.
- Create: `.github/workflows/vault-backup.yaml`, which only takes the DigitalOcean volume snapshot, using the snapshot-scoped repository secret `VAULT_SNAPSHOT_DO_TOKEN` (mirroring `TRACES_SNAPSHOT_DO_TOKEN`).
- Modify: `packages/cli/src/commands/vault/status.ts` and its test, to show the snapshot age from the marker.
- Modify: the deploy-health and daily report checks, and root `AGENTS.md` notes for `VAULT_SNAPSHOT_DO_TOKEN`.
- Create: `docs/runbooks/vault.md`, covering the offline kit contents, unseal, restore, TOTP enrolment and lost-phone recovery, CA rotation, revoke-all, snapshot token reissue and emergency containment of unexpired certificates.
- Create: a changeset for the CLI.

**Approach:**
- The timer uses a token that lives only on the vault host, in a root-owned 0600 file. Its policy allows only the snapshot endpoint (Unit 4). The token is installed over SSH stdin, never argv.
- The marker is a non-secret file holding the time of the last successful Raft snapshot and nothing else. A failed snapshot leaves the old marker in place.
- The workflow runs after the timer's window and holds no OpenBao credential.
- The public status probe (Unit 3b) and the daily report read the marker and alert when it is older than the threshold (starting point 36 hours) or missing. A stopped timer alerts even when the volume snapshot succeeds.
- The kit holds the store host SSH key, the DigitalOcean token, the unseal share, the Dex GitHub OAuth app secret, the operator's TOTP seed and the snapshot locations. It is encrypted offline and never readable by `infra`.
- The operator enrols TOTP in Unit 4's first run. The seed goes to the phone authenticator and the offline kit. If the phone is lost, the runbook covers two recoveries: import the kit seed into a new authenticator, or unseal with the share, generate a root token, re-enrol, then revoke the root token.
- After a restore, revoke every token minted before the restore, reissue the host snapshot token, and verify a TOTP login, signing and audit before opening the store.

**Test scenarios:**
- Happy path: the service writes the marker only after the snapshot succeeds, and a failed snapshot leaves the old marker.
- Error path: a marker older than the threshold raises the daily report alert even though the volume snapshot step succeeded. A missing marker raises it too.
- Happy path: `vault status` shows the snapshot age from the marker, including while the store is sealed.
- Test expectation: workflow logic is covered by conventions tests (SHA pins, permissions parity, and no OpenBao or deploy credential among the workflow's inputs). The restore is proven by a rehearsal recorded in the runbook, which includes a TOTP login.

**Verification:**
- A rehearsed restore onto a fresh droplet, using only the kit, reaches a working login with a TOTP code, signing and audit.

### Phase D: CLI sign-in and tiers

- [ ] **Unit 6: Touch ID helper and Keychain session store**

**Goal:** A session is released only after Touch ID, and only to the calling `infra` invocation.

**Requirements:** R5, R8, R9.

**Dependencies:** Unit 2 confirms the mechanism.

**Files:**
- Create: `packages/cli/native/touchid-helper/main.swift`
- Create: `packages/cli/src/lib/auth/helper.ts` and its test (build-on-first-use, source-hash cache, ad-hoc sign, invoke).
- Create: `packages/cli/src/lib/auth/session-store.ts` and its test.
- Modify: `packages/cli/scripts/build.ts` and `packages/cli/package.json` `files`, to ship the Swift source.
- Create: a changeset for the CLI.

**Approach:**
- The helper has four verbs: store, release, confirm and clear. Release and confirm always run the Touch ID policy with a reason naming the command and target. Confirm releases nothing; `infra login` uses it before any session exists.
- The token moves only over stdin and stdout pipes.
- No password fallback in v1. With no GUI session, no sensor, or the screen locked, the helper refuses.
- The CLI never caches the token beyond the one command.

**Test scenarios:**
- Happy path: with an injected helper spawn, release returns the token only when the helper reports success, and confirm returns no secret.
- Error path: denied, cancelled, no sensor or no GUI each produce a distinct refusal, and the command stops before any network call.
- Edge case: a helper source-hash mismatch triggers a rebuild, and a failed build gives a clear message about the Command Line Tools.
- Integration (manual, recorded in Unit 2): an agent shell triggers the prompt, and a direct keychain read does not return the value silently.

**Verification:**
- No code path obtains the operator token without the helper's release verb.

- [ ] **Unit 7: `infra login`, logout, revoke-all, status tokens, and the store client**

**Goal:** The sign-in and token lifecycle commands, plus a single client every command uses.

**Requirements:** R3, R4, R6, R7, R10, R12, R14, R17.

**Dependencies:** Units 4, 6.

**Files:**
- Create: `packages/cli/src/commands/auth/{index,login,logout,revoke-all,status-token,reads}.ts` and tests.
- Create: `packages/cli/src/lib/vault/{client,secrets,ssh-cert}.ts` and tests.
- Modify: `packages/cli/src/cli.ts`, `packages/cli/src/commands/mcp.ts` (exclusions), `opencode.jsonc` (denies), and `packages/cli/src/conventions.test.ts` (`SENSITIVE_MCP_COMMANDS`).
- Modify: `packages/cli/AGENTS.md`, adding `@clack/prompts` for `login`.
- Create: a changeset for the CLI.

**Approach:**
- `login` first asks the helper to confirm the operator is present (Touch ID, reason `infra login`), before it requests `auth_url`. It then opens the browser, serves a one-shot loopback callback, and completes `callback`. Dex always shows its approval screen, so the login also needs a click in the operator's browser.
- OpenBao then answers with an MFA requirement. `login` prompts for the TOTP code at a hidden prompt, completes the MFA step, and only then stores the token through the helper. No code means no token. A failed re-login keeps the old session.
- `logout` revokes the token itself and clears it locally. It reports "cleared locally" separately when the store is unreachable.
- `revoke-all` revokes the OIDC mount prefix and every status-token accessor.
- `status-token issue|list|revoke` follows the traces reader lifecycle.
  - Issue needs the operator tier. It sets a 90-day explicit max TTL, and the token is not renewable.
  - The token file holds the token plus its issue and expiry times.
  - List never prints a token. It shows each token's age and expiry.
  - Rotation is an operator action: issue the new token, verify it, then revoke the old one.
- The client reads the expiry from the token file and reports a warning when 14 days or less remain. `status` prints it (Unit 8).
- `reads <accessor>` runs in the operator tier.
  - It computes the accessor's hash through `sys/audit-hash`, then searches the audit files on the vault host over an operator-certificate SSH session.
  - It lists the audited paths and reports `partial` when rotated files or records after a restored snapshot are missing.
  - When the result is partial, rotation after a compromise stays conservative: rotate everything the token's policy could read. The policy comes from the accessor lookup, or from the operator when the token is gone.
  - The live run needs the vault host cut over in Unit 9. Until then tests use an injected remote runner.
- The client resolves the tier per command:
  - status commands take the status token file;
  - everything else takes the helper;
  - host addresses come from the non-secret `config/hosts` path, which both tiers can read;
  - in GitHub Actions (`GITHUB_ACTIONS=true`) it does neither, and the resolver in Unit 10 uses the injected env;
  - when no source works, the command fails fast with `infra login` guidance.

**Execution note:** Test-first with injected fetch, spawn and helper.

**Patterns to follow:**
- `traces/reader.ts` (`planDelivery`, `writeWorkstationFile`, `revokeAll`, list).
- `traces/token-common.ts` `scrub` and `guarded`.
- `cliproxy/login.ts`, for the browser-open shape.

**Test scenarios:**
- Happy path: login completes, and the token goes through the helper store, never to stdout or disk.
- Happy path: login asks the helper to confirm before it requests `auth_url`. A denied confirmation makes no network call and opens no browser.
- Error path: a wrong TOTP code issues no token and writes nothing to the Keychain, and the old session stays.
- Error path: an empty code, or a cancelled prompt, issues no token and writes nothing to the Keychain.
- Error path: a callback state mismatch, a wrong GitHub account (403 from the role), or a browser cancel leaves no new session and keeps the old one.
- Error path: an expired session makes a privileged command stop with `infra login` guidance, and nothing is replayed.
- Edge case: `logout` while the store is unreachable clears locally and says remote revocation did not happen.
- Happy path: revoke-all followed by a status read and a privileged read from a stubbed store both fail.
- Happy path: status-token issue sets a 90-day explicit max TTL with no renewal, and `list` shows age and expiry and never contains a token string.
- Happy path: status-token rotation verifies the new token, then revokes the old one.
- Edge case: a status token with 14 days or less left yields the expiry warning, and one with more yields none.
- Happy path: the status token reads `config/hosts` and no other path.
- Happy path: `reads` returns the audited paths for a known accessor and reports the search as complete only when no audit file is missing.
- Error path: `reads` reports `partial` when a rotated audit file or post-snapshot records are missing, and prints the conservative rotation guidance.
- Edge case: a search that finds no records reports `partial`, not `none`, whenever the search cannot cover the token's whole life.
- Integration (CI path): with `GITHUB_ACTIONS=true`, the client makes no helper call and no store request, and the status snapshot gets its input from the injected env.
- Integration: a command with no session and no status token fails before any network call, while `keeweb open` still works (AE1).

**Verification:**
- Every command resolves credentials through the client, and none reads `process.env` for a secret.

- [ ] **Unit 8: Status tier and certificate SSH in the CLI**

**Goal:** Status commands and `infra mcp` run on the status token, and every SSH path can use certificates behind a per-host flag.

**Requirements:** R9–R11, R13, R14.

**Dependencies:** Unit 7.

**Files:**
- Create: `packages/shared/server/ssh-ca-trust.ts` and its test. This renders the CA trust drop-in (`TrustedUserCAKeys`, `AuthorizedPrincipalsFile`), the `Match User infra-status` block (`DisableForwarding yes`, `PermitTTY no`, `ForceCommand`), the `infra-status` account with its one sudoers rule, and per-host-type status scripts, behind an `sshd -t` gate with rollback. Unit 9 applies it to real hosts.
- Create: `packages/cli/src/lib/cert-hosts.ts` and its test (the per-host certificate flag).
- Modify: `packages/cli/src/lib/ssh-identity.ts`, `packages/shared/server/droplet-helpers.ts`, `packages/cli/src/commands/traces/remote.ts`
- Modify: `vpn/shared.ts`, `gateway/{status,logs,backup,restore}.ts`, `umami/{status,logs}.ts`, `dashboard/{status,logs}.ts`, `cliproxy/{status,open,login,models}.ts`, `broker/logs.ts`, `traces/*` remote callers.
- Modify: `packages/cli/src/commands/status.ts`, where the CLIProxyAPI checks become `unknown` in the status tier and the status-token expiry warning is printed.
- Modify: `opencode.jsonc` (MCP launch with `--no-env-file`).
- Test: the corresponding `*.test.ts` files and `packages/cli/src/commands/mcp.test.ts`.
- Create: a changeset for the CLI.

**Approach:**
- The identity seam gets a certificate path: sign a per-command ed25519 key, then pass `-i key -o CertificateFile=cert -o IdentitiesOnly=yes`.
- Status commands connect as `infra-status` and parse the status script's fixed output.
- Logs, open, backup, restore and deploy commands run in the operator tier and use the operator certificate.
- The private key is a temp file in a 0700 per-run directory, removed on exit. The SSH ControlPath socket lives in the same directory, and each command closes its master on exit. Status and operator never share a master.
- A host whose flag is off keeps its static-key path. The flag is per host. A host's flag flips in Unit 9, as part of that host's cutover.
- The MCP launch gets `--no-env-file` in this unit. A host whose flag is still off reports `unknown` with remediation through MCP until Unit 9 cuts it over.
- The MCP tool `cliproxy models` stays in the allowlist. In the status tier it returns `unknown` with remediation and no prompt. It runs in full only in the operator tier.
- The flag-on path is tested against a disposable target host that gets trust from `ssh-ca-trust.ts`. The host is destroyed afterwards.

**Test scenarios:**
- Happy path: a status command uses only the status token and the `infra-status` user, and makes one SSH connection.
- Error path: a status cert refused by the host produces an `unknown` observation with remediation, not a crash.
- Happy path: in the status tier, `status` marks the CLIProxyAPI management and model checks `unknown`, and they run in the operator tier.
- Happy path: `status` warns when the status token has 14 days or less left, and stays quiet otherwise.
- Happy path: the MCP tool `cliproxy models`, called in the status tier, returns `unknown` with remediation and makes no helper call and no prompt.
- Integration: `infra mcp`, launched with `--no-env-file`, serves every allowlisted tool using only the status token file.
- Integration (disposable host): `traces open` works with a fresh operator cert, which carries `permit-port-forwarding`.
- Integration (disposable host): a certificate with no restrictions in it, principal `infra-status`, still runs only the status script and gets no pty and no agent, X11, Unix-socket or TCP forwarding, because sshd enforces it.
- Edge case: a host with its flag off uses the static-key path, and a host with its flag on never reads a static key.
- Edge case: a temporary key, certificate and socket directory are removed after both success and failure.

**Verification:**
- No status path can reach a secret or an operator certificate, and `infra mcp` works with no `.env`.

### Phase E: Hosts and migration

- [ ] **Unit 9: Per-host cutover to certificate trust**

**Goal:** Every host `infra` connects to, except KeeWeb, trusts the CA. Status logins are restricted, and stale keys are retired.

**Requirements:** R11, R13; the CI deploy key exception to R21.

**Dependencies:** Units 4, 7, 8.

**Files:**
- Modify: `apps/{gateway,umami,dashboard,cliproxy,broker,traces,vault}/server/provision*.ts` and `apps/vpn/server/provision.ts` (cloud-init or first-boot trust for new hosts, using `ssh-ca-trust.ts`).
- Modify: each app's `src/deploy.ts`, to reconcile the drop-in idempotently and, when the host's flag is on, to connect with an operator certificate for local (`--local`) runs. The certificate comes from the Unit 7 client through the Unit 8 identity seam.
- Modify: `packages/cli/src/lib/ssh-identity.ts`, `packages/shared/server/droplet-helpers.ts` and `packages/cli/src/lib/cert-hosts.ts`, for the final clean-up step.
- Modify: `docs/runbooks/vault.md`, adding the cutover checklist.

**Approach:**
- Cut over one host at a time:
  1. Install trust alongside the existing keys: the CA drop-in, the `infra-status` account, its one sudoers rule (NOPASSWD, no arguments, for the root-owned status script only), and `Match User infra-status` with `DisableForwarding yes`, `PermitTTY no` and `ForceCommand` to that script.
  2. Flip that host's flag, so its callers, including that app's local deploy entrypoint, use certificates. Verify a fresh operator login, a status login, and that the status login refuses any other command.
  3. Rotate the CI deploy key: new keypair, `gh secret set` on the same name, and the new public key added to `authorized_keys` beside the old one.
  4. Verify the next CI deploy and a successful local `--local` deploy of that app.
  5. Only then remove the old public key and delete the workstation copy.
- The status script is root-owned and not writable by `infra-status`.
- The vault host trusts its own CA like every other host. Its kit key stays in `authorized_keys` as the break-glass path, and only the CI deploy key rotates.
- The VPN box keeps its pinned host key and the `ubuntu` login.
- After the last host, delete the per-host flag and the static-key code path that picks a workstation key, in `packages/cli/src/lib/ssh-identity.ts` and `packages/shared/server/droplet-helpers.ts`. Two static-key uses stay: the Actions-injected deploy key that CI deploys connect with, and the provider-registered key that provisioning uses on a new droplet.

**Test scenarios:**
- Happy path: the drop-in renders the CA path, the principals file and the `Match User infra-status` block, and an `sshd -t` failure rolls back to `.rejected`.
- Error path: an inconclusive remote probe fails closed, using the sentinel pattern.
- Integration (per host, recorded): an operator cert logs in, a status cert runs only the status script, and both a CI deploy with the rotated key and a local `--local` deploy with an operator cert succeed before the old public key is removed.
- Integration (per host, recorded): the status account refuses agent, X11, Unix-socket and TCP forwarding and a PTY, whatever the certificate carries.
- Integration (vault host, recorded): `infra auth reads` finds a known read over an operator-cert session, and the kit key still logs in.

**Verification:**
- Each host accepts certificates. No workstation static key remains, the flag and the workstation static-key code are gone, and CI deploys and local deploys pass.

- [ ] **Unit 10: Secret migration, provision and deploy resolver, `.env` retirement**

**Goal:** Every remaining `.env` consumer reads from the store, and `.env` and `.env.bak` are deleted.

**Requirements:** R12, R19, R20, R21.

**Dependencies:** Units 7–9.

**Files:**
- Create: `packages/shared/vault/declared-secrets.ts` and its test (per-script declarations and the resolver).
- Modify: the root `package.json` `provision:*` and `deploy:*` wrappers, `apps/*/server/provision*.ts`, `apps/*/src/deploy.ts` entrypoints (the secret resolver only; certificate SSH for local runs is Unit 9), and `apps/keeweb` build inputs.
- Create: `apps/vault/scripts/import-env.ts` and its test. This is an operator-local one-time import from `.env`. It never prints values, skips the six unused keys, and is deleted at the `.env` deletion gate.
- Modify: the `opencode.jsonc` Discord wrapper, root `AGENTS.md` notes, and the runbooks that reference `.env`.
- Modify: `packages/cli/src/conventions.test.ts`, adding a test that fails if code reads a known secret name from `process.env` outside the resolver.
- Create: a changeset for the CLI.

**Approach:**
- The wrappers run `bun --no-env-file`. The resolver selects its source explicitly. With `GITHUB_ACTIONS=true` it returns the Actions-injected env. Anywhere else it authenticates once per script through the helper and fetches the declared paths. It never falls back from one source to the other.
- Host addresses (`GATEWAY_HOST`, `VPN_HOST`, `UMAMI_DOMAIN` and the like) live at the non-secret store path `config/hosts`, not under the secret paths. The import script writes them there. The VPN address is never written to a tracked file.
- The import runs once. A clean-checkout run of each consumer, with no `.env`, is the deletion gate.
- Actions secret names and workflows are unchanged. The only change to Actions is the host deploy key values that rotated in Unit 9.

**Test scenarios:**
- Happy path: import writes each key to its path and prints only names and counts.
- Happy path: import writes host addresses to `config/hosts`, not to a secret path.
- Edge case: import skips the six unused keys and reports them.
- Integration: each provision and deploy entrypoint, run with injected store responses and no `.env`, receives exactly its declared names.
- Happy path (CI path): with `GITHUB_ACTIONS=true`, the resolver returns the injected env for declared names, and makes no helper call and no store request.
- Happy path (local path): with `GITHUB_ACTIONS` unset, the resolver reads from the store, and ignores a same-named variable in the process env.
- Error path: a store failure locally does not fall back to the env. A declared name missing in Actions fails and does not query the store.
- Error path: a missing declared secret fails before any remote action and names the path.

**Verification:**
- A clean checkout with no `.env` runs every daily command and wrapper, the Actions status snapshot and deploy workflows still pass, and the conventions test passes.

## System-Wide Impact

- **Interaction graph:** every SSH caller, `status` and its snapshot, `infra mcp`, the provision and deploy wrappers, the secret resolver (in Actions and locally), `opencode.jsonc`, and the daily report.
- **CI and unattended path:**
  - The secret resolver selects its source explicitly. With `GITHUB_ACTIONS=true` it uses the Actions-injected env, as today. Anywhere else it uses the store.
  - It never falls back from one source to the other. A missing declared name fails in the source that was selected.
  - The status snapshot and deploy workflows keep working with no Touch ID, session or store access. Setting `GITHUB_ACTIONS=true` locally grants nothing, because a local env holds no secrets once `.env` is gone.
- **Error propagation:**
  - A store outage makes protected checks `unknown`; public probes are unaffected.
  - A privileged command fails before acting.
  - Audit-blocked requests surface as store failures.
  - A lost phone blocks new operator logins until TOTP is re-enrolled. The status tier and unexpired sessions keep working.
- **State lifecycle risks:**
  - Restored snapshots resurrect revoked tokens, so a restore revokes all pre-restore tokens and reissues the snapshot token on the vault host.
  - Unexpired certificates and live SSH masters outlive revocation. TTLs are short, and the runbook covers emergency containment.
  - A status token expires after 90 days and is not renewable. `status` warns 14 days before expiry, and the operator rotates it.
- **API surface parity:** the published CLI gains the `auth` and `vault` command groups. MCP gains `vault status` only.
- **Unchanged invariants:**
  - GitHub Actions secret names and workflows. Only the per-host CI deploy key values rotate, once, in Unit 9.
  - The broker.
  - The KeeWeb deploy user.
  - Public status probes.
  - The traces sender and reader tokens.

## Risks & Dependencies

| Risk | Mitigation |
| --- | --- |
| The Touch ID helper can't keep the keychain item away from other same-user readers | Proven or disproven in Unit 2. If it fails, escalate before Unit 6. |
| Host lockout during CA cutover | One host at a time with existing keys kept until verified, an `sshd -t` gate, and DigitalOcean console or Lightsail access as recovery |
| Store or GitHub outage blocks privileged work | Offline kit recovery path. Status tier and public probes still report. |
| Sealed after an unattended reboot | Sealed alert through the deploy-health and daily report path, and `infra vault unseal` |
| OpenBao lacks login MFA at the pinned version | Go/no-go check in Unit 2. Stop and return the decision to the operator. |
| Phone lost, so no TOTP code | Import the kit seed into a new authenticator, or unseal, generate a root token and re-enrol. The status tier and existing sessions keep working until they expire. |
| CI deploy key rotation breaks a deploy | The new public key is added beside the old one, and the old one is removed only after the next CI deploy passes |
| CI runs the store path, or a workstation runs the Actions path | The resolver selects its source from `GITHUB_ACTIONS` and never falls back. Both paths have tests. |
| Stale Raft snapshot after a stopped timer | The timer's freshness marker is served publicly and read by the status probe and the daily report. A stopped timer alerts even when volume snapshots succeed. |
| Dex datastore holds GitHub refresh tokens | Kept on the store volume, covered by snapshots, and documented in the runbook |
| Same-user code approving a misleading prompt, approving a login the operator did not start (including typing the phone code), or using the temp key and SSH socket during an approved command | Declined — not established at the current pin as a control; documented operator constraint |

## Documentation / Operational Notes

- New `docs/runbooks/vault.md`. Update root `AGENTS.md` (structure, where-to-look, notes) and `apps/vault/AGENTS.md`, plus the docs-site services and diagrams.
- Publish a changeset for each CLI-facing unit (1, 3a, 3b, 4, 5, 6, 7, 8, 10). Each such unit adds its own changeset.
- Before the first deploy, pre-create the `vault` Environment with a reviewer and a main-only branch policy.

## Sources & References

- **Origin document:** [docs/brainstorms/2026-12-04-cli-signin-secret-store-requirements.md](../brainstorms/2026-12-04-cli-signin-secret-store-requirements.md)
- Related past work:
  - `docs/plans/2026-07-04-001-feat-broker-github-app-token-plan.md`, recorded superseded. This plan doesn't extend the broker.
  - `docs/plans/2026-08-01-001-feat-agent-s3-durable-storage-plan.md`, recorded completed. Native OIDC precedent.
  - `docs/plans/2026-11-26-001-feat-agent-trace-read-access-plan.md`, recorded active. Token lifecycle UX mirrored.
- Related PR: #2213 (dashboard `--no-env-file` pattern for Unit 1).
