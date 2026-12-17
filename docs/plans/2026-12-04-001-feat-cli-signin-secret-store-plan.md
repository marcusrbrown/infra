---
title: "feat: CLI sign-in and OpenBao secret store"
type: feat
status: completed
date: 2026-12-04
origin: docs/brainstorms/2026-12-04-cli-signin-secret-store-requirements.md
---

# feat: CLI sign-in and OpenBao secret store

## Overview

Replace the repo-root `.env` with a self-hosted OpenBao store, with Dex in the same compose stack for GitHub sign-in. The `infra` CLI gets two access tiers. A read-only status tier serves status commands for the operator and local agents with no prompt. An operator session covers everything else. It is issued after GitHub sign-in and a phone TOTP code, held in the Keychain, and released by a local helper only after Touch ID. Commands fetch only their declared secrets and reach hosts with short-lived SSH certificates. A disposable proof of concept gated all of it and passed.

## Problem Frame

See origin. In short: 78 keys live in one `.env` that Bun loads into every Bun process started from the repo, including `infra mcp`, subagent lanes and nested deploy scripts. That has already leaked a webhook post and unrelated tokens to a child process. The CLI only works from a checkout. Seven host SSH private keys give root shells even to status checks, and nothing can be revoked centrally.

## Requirements Trace

- R1–R2. Proof-of-concept gate, with the Infisical fallback under the same checks (Unit 2).
- R3–R7. Interactive browser sign-in bound to the GitHub user ID, a short-lived Keychain session, logout and revoke-all, any-directory use (Units 6–7).
- R8–R11. Access tiers: a phone TOTP code on login and Touch ID on release for privileged commands, agents never use the operator session, a status token, and a status-only SSH certificate (Units 4–9).
- R12–R14. Per-command declared secrets, nothing written to disk, SSH certificates for every host `infra` connects to except KeeWeb, fail-fast with no valid session (Units 7–9). Unit 1 is the interim hardening for R12.
- R15–R18. Read audit, store on its own droplet with health and off-host snapshots, read lookup after compromise, offline break-glass kit (Units 3a, 3b, 4, 5, 7).
- R19–R21. Provision and local deploy scripts read from the store, and `.env` is retired (Units 10a–10b). Actions secret names and workflows stay unchanged in this plan; the follow-on plan `docs/plans/2026-12-11-001-feat-vault-ci-gateway-oidc-plan.md` supersedes R21 for the deploy workflows it migrates. The one exception here is the per-host CI deploy key rotation (Unit 9).

## Scope Boundaries

- GitHub Actions and gateway or Fro Bot workspaces reading from the store. The follow-on plan `docs/plans/2026-12-11-001-feat-vault-ci-gateway-oidc-plan.md` takes this on.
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
    "vcs_reference": "57f5b97b5bd72770873593fabcbd5b3a96d4be16"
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

- **OpenBao with Dex in one compose stack** on its own droplet, with Caddy for TLS. OpenBao has no browser GitHub flow, and its GitHub plugin takes a token from disk, which R3 forbids. The CLI drives OpenBao's OIDC login (`auth_url`, a loopback callback, then `callback`). Dex federates GitHub and always shows its approval screen (`skipApprovalScreen: false`, with Dex sessions off).
  - Dex sessions stay off. With sessions on, Dex remembers consent per client and scopes and stops showing the screen.
  - Dex stores no GitHub refresh token unless `offline_access` is requested, which OpenBao never does.
  - With the `federated:id` scope, Dex carries the numeric GitHub ID as `federated_claims.user_id`. The OIDC role sets `user_claim: /federated_claims/user_id` with `user_claim_json_pointer: true`. It binds to Dex's connector ID plus the operator's numeric GitHub ID through `bound_claims` keyed by JSON pointer (`/federated_claims/connector_id` and `/federated_claims/user_id`).
  - OpenBao login MFA (TOTP) is enforced on the OIDC mount, so the operator token is issued only after OIDC and TOTP both succeed. The CLI completes the login in two phases: the callback returns an MFA requirement and no token, then `sys/mfa/validate` with the code returns the token. A TOTP code is single use within its 30-second window. (see origin: Key Decisions)
- **Two token tiers, both OpenBao service tokens.**
  - The operator token comes from OIDC login plus TOTP login MFA, with a short TTL and explicit max TTL. Its policy allows declared secret reads, the non-secret host config at `config/hosts`, `ssh/sign/operator`, `sys/audit-hash`, the admin paths the CLI's vault commands need, and status-token management.
  - The status token is issued per consumer by a privileged command, with a 90-day lifetime and no renewal.
    - A role's `token_explicit_max_ttl` is enforced but never stamped on the token, and a non-renewable token otherwise lives only for the default 768h. The CLI sends `ttl` and `explicit_max_ttl` of 90 days itself, and the server config raises `max_lease_ttl` above its 768h default (8760h).
    - Tokens are child tokens by default, and revoking a parent revokes its children. So status tokens are issued through the scoped `status` token role with `orphan: true` and `renewable: false`, and the snapshot token through its own orphan role. Logout or expiry of the issuing operator token then leaves the status token alive, and revocation is explicit, by accessor.
    - It can `update` `ssh/sign/status`, with the `critical_options`, `extensions`, `valid_principals`, `ttl` and `key_id` parameters denied.
    - It can `read` `config/hosts`, which holds host addresses and no secret. It reads nothing else.
    - It is issued with `no_default_policy`.
    - The token file records its issue and expiry times. `auth status-token list` shows age and expiry, `status` warns 14 days before expiry, and rotation is an operator action.
- **Touch ID through a local Swift helper.**
  - Biometric keychain items need a signed app with a provisioning profile, which a bunx-installed CLI can't ship.
  - Instead, a small Swift helper ships as source in the CLI package. `infra` compiles it on first use with the Xcode Command Line Tools, ad-hoc signs it, and caches it under `~/.local/share/infra/` keyed by a source hash.
  - The helper owns a legacy-keychain generic-password item whose ACL trusts only the helper binary. Any other reader triggers the system keychain dialog.
  - With ad-hoc signing the ACL identity is the build's cdhash, and a different build can't read, replace or delete the old item. So the item name includes the build hash, and a rebuilt helper starts with no session and the operator logs in again. Orphaned items hold only tokens that expire within the max TTL. Clearing the old item at login is not an option, because the new build can't delete it.
  - On each request the helper runs `LAContext.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics)` with a reason naming the command and target, then writes the token to its stdout pipe for that one invocation. It refuses when no sensor is available, when the screen is locked, and when the caller's security session lacks graphic access (`SessionGetInfo`, `sessionHasGraphicAccess`; not the console Aqua session). A plain no-GUI check does not detect an SSH session into the Mac, and that session can raise a prompt on the local screen. `SSH_CONNECTION` is an extra signal only.
  - `infra login` asks the helper for a Touch ID confirmation, which releases nothing, before it starts the flow, and Dex always shows its approval screen. Both are supported-path checks. They run on the client, so neither proves to OpenBao that a person was present.
  - The factor the issuer verifies is TOTP. OpenBao login MFA (TOTP) is enforced on the OIDC operator login, and the code comes from the operator's phone. The operator holds the seed in the phone authenticator and the offline kit, never on the workstation or in the store's KV. OpenBao keeps its own copy in internal storage, so it is also in Raft and volume snapshots. Even in a browser already signed in to GitHub, an agent cannot get a token without the code.
  - The R8/R9 guarantee rests on TOTP for login and on Touch ID for releasing the session.
  - The Touch ID path guards the supported CLI. A same-user process can still ask the helper and show a misleading reason, so the operator approves only prompts he started. Typing the phone code for a login he did not start is the same misuse. Code running as the operator can also use an approved command's temp key and SSH control socket while the command runs. These limits are documented as the operator constraint. The proof of concept verified the prompt from an OpenCode-launched shell, and that a direct `security find-generic-password` raises the Keychain dialog and returns nothing when denied.
- **Status tier is status SSH plus public probes.**
  - Each host gets an `infra-status` account. Its `AuthorizedPrincipalsFile` accepts only the `infra-status` principal.
  - sshd matches the account (`Match User infra-status`) with `ForceCommand` to a root-owned status script, `DisableForwarding yes` (TCP, agent, X11 and Unix-socket forwarding) and `PermitTTY no`. The restriction holds whatever the certificate contains.
  - The account has one sudoers rule: NOPASSWD, no arguments, for that script only. The script ignores the client's command. It emits only what today's status commands read: compose service states, `wg show` summary, the health verdict and workspace memory.
  - CLIProxyAPI management and model checks need real keys. In the status tier they report `unknown` with a remediation, and they run in full only in the operator tier. The MCP tool `cliproxy models` stays; it takes its key from `--key` or `CLIPROXY_API_KEY` and makes no prompt.
  - Logs, open, backup and restore commands run in the operator tier.
- **Certificates.**
  - Ed25519 keys are generated per command. The private key exists only as a temp file in a 0700 per-run directory, removed on exit. The SSH ControlPath socket lives in the same directory, whose path stays under macOS's 104-byte Unix-socket limit. Status and operator never share a master.
  - Both roles have a 5-minute `ttl` and `max_ttl`. Certificates are valid for 5m30s, because OpenBao back-dates the start by 30 seconds (`not_before_duration`).
  - Key IDs and the operator token's display name (`oidc-<id>`) contain the numeric GitHub ID, so every host's sshd log carries it. The ID is a public identifier, and that is accepted.
  - An expired certificate is refused, but ssh falls back to any static key still authorized for the login user. Expiry takes effect only once cutover removes those keys (Unit 9).
  - The operator role allows only the host's existing login user (`root`, or `ubuntu` on the VPN box), and the extensions `permit-pty` and `permit-port-forwarding`, which `traces open` needs.
  - The status role allows one principal, `infra-status`, and no extensions.
- **Host cutover, one host at a time.**
  - Add the CA trust drop-in, the status account and the principals alongside the existing keys.
  - Flip that host's flag, then verify a fresh operator-cert login, a status-cert login and a status-cert refusal of any other command.
  - Rotate that host's CI deploy key: new keypair, `gh secret set` on the same name, and the new public key added to `authorized_keys`.
  - Verify the next CI deploy and a local `--local` deploy of that app, which connects with the operator certificate.
  - Only then remove the old public key and the workstation's other static keys, including the key DigitalOcean injected at droplet create, and delete the workstation copies.
  - The rotation changes host deploy key values, not secret names or workflows. It is a deliberate exception to R21 (see Scope Boundaries).
  - The vault host trusts its own CA like every other host. Break-glass SSH to it uses the kit key.
  - New droplets get CA trust through cloud-init `user_data` at create time. The DigitalOcean-registered key stays registered with the provider and is on a new droplet only until its cutover removes it from `authorized_keys`. The provider console is the recovery path.
- **Unseal: a single Shamir share** kept in the offline kit. `infra vault unseal` takes it at a hidden prompt. A sealed store raises an alert through the existing deploy-health and daily-report path.
- **Audit:** a file audit device on the store's volume, rotated, and included in volume snapshots. OpenBao 2.7.3 can't create an audit device through the API (`unsafe_allow_api_audit_creation` is off), so the device is a declarative `audit` stanza in the server config, and Unit 4 verifies it. If audit is unwritable, OpenBao blocks requests. That is accepted, and it surfaces as `unknown` or failure with remediation.
  - `infra auth reads <accessor>` runs in the operator tier. It computes the hash with `sys/audit-hash`, then searches the audit files on the vault host over an operator-certificate SSH session.
  - It reports `partial` when rotated files or records after a restored snapshot are missing.
  - When the result is partial, rotation after a compromise stays conservative: rotate everything the token's policy could read.
- **Backups:**
  - A systemd timer on the vault host writes a Raft snapshot to the volume, then writes a non-secret freshness marker holding the time of the last successful snapshot. It uses a token that lives only on that host, with a policy that allows only the snapshot endpoint.
  - The scheduled workflow `vault-backup.yaml` only takes the DigitalOcean volume snapshot, with a snapshot-scoped token secret (`VAULT_SNAPSHOT_DO_TOKEN`, mirroring `TRACES_SNAPSHOT_DO_TOKEN`).
  - Caddy serves the marker at a fixed public path. The public status probe and the daily report alert when it is older than the threshold or missing, so a stopped timer alerts even when the volume snapshot succeeds. `vault status` shows the age.
  - Restore is rehearsed once against a fresh droplet using only the offline kit. The restore procedure:
    - Look the snapshot ID up by name and refuse an empty ID. An empty `--snapshot` silently creates a blank volume.
    - Verify the restored volume's filesystem UUID matches the source before starting any service.
    - Unseal with the kit share. Tokens revoked after the snapshot return after a restore, so the procedure ends with revoke-all from a fresh operator login (a TOTP login, or a recovered root token when no authenticator entry is left).
    - A recovered root token retires itself. Revoke-all's accessor sweep skips the caller, and revoking the `auth/oidc` prefix does not cover a root token. Once recovery work is complete, the recovered root token revokes itself (`auth/token/revoke-self`), and a follow-up request with it must return 403 before ingress (443) reopens.
- **Secret layout:** one KV v2 mount, with paths per app and secret named as in today's `.env`. Host names (`GATEWAY_HOST`, `UMAMI_DOMAIN` and the like) live at the non-secret path `config/hosts`, which the status token may read. The VPN address is never written to a tracked file or to `config/hosts`; Unit 10a gives it its own record. Commands and scripts declare the paths they read.
  - A single resolver selects its source explicitly. In GitHub Actions (`GITHUB_ACTIONS=true`) it uses the Actions-injected env, as today. Locally it reads the store with the operator token. It never falls back from one to the other.
  - It hands values to a child process by explicit env map with `--no-env-file`.
- **Bootstrap:**
  - The store is provisioned with the DigitalOcean token from the offline kit (during migration, from the current `.env`).
  - `bao operator init` runs over SSH on the host, against loopback, before the DigitalOcean firewall opens 443. It produces the share and root token. A failed or unexpected init means rebuild the droplet, never trust it.
  - The 443 gate is the DigitalOcean firewall plus a compose profile that starts Caddy only after init. UFW can't hold 443 closed, because Docker-published ports bypass it, and Caddy can't get a certificate while 443 is closed.
  - The root token configures auth, policies, roles and KV through a declarative apply (the audit device is in the server config), and is then revoked.
  - Later configuration changes run under the operator policy's admin paths.
  - A root token can be recovered from the unseal share alone, with no other token. On OpenBao 2.6+, `bao operator generate-root` uses the authenticated `sys/generate-root-token` API and returns 403 without a token, and the unauthenticated legacy `sys/generate-root/*` is disabled by default. Recovery adds a temporary loopback listener with `disable_unauthed_generate_root_endpoints = false`, restarts OpenBao and re-unseals, then calls legacy `sys/generate-root/attempt` and `update` and unauthenticated `sys/decode-token`. It then removes the listener and restarts. The runbook (Unit 5) carries the steps.

## Open Questions

### Resolved During Planning

- Sign-in path: OpenBao OIDC plus co-located Dex, confirmed by the operator.
- Unseal model: one Shamir share, manual unseal through `infra vault unseal`.
- Touch ID mechanism: a locally built, ad-hoc signed Swift helper that owns a legacy-keychain item. The proof of concept verified it.
- `infra mcp` status token: `infra mcp` uses the same default status token as the CLI (consumer `workstation`, issued by `infra auth status-token issue`) in a 0600 file under `~/.config/infra/`, because the MCP server runs the same code with the environment its launcher gives it. There is no `mcp` consumer and no status-only MCP mode (removed in #2249). Status commands the MCP server runs read that file when a host's certificate flag is on. Rotation issues the new token, verifies it, then revokes the old one.
- CLIProxyAPI checks under the status tier: reported as `unknown`.
- OIDC claim binding for Dex's nested federated claims: `user_claim: /federated_claims/user_id` with `user_claim_json_pointer: true`, and `bound_claims` keyed by JSON pointer on `connector_id` and `user_id`, with the `federated:id` scope. Verified against a real token in Unit 2.
- Login MFA flow: the callback returns an MFA requirement, then the CLI calls `sys/mfa/validate`. OpenBao 2.7.3 also accepts the `X-Vault-MFA` header.
- Droplet footprint: peak OpenBao RSS was 136 MiB, and the whole stack stayed under 25% of 2 GiB. A 1 GiB droplet is likely sufficient. Unit 3a chooses the size.

### Deferred to Implementation

- Operator token TTL values: starting points are 1 hour with an 8 hour max. The proof of concept ran these values. Tune them in use. The status token is fixed at 90 days, set by the CLI at issue, and not renewable.
- Whether the Swift helper builds cleanly under the installed CLT on every target Mac. It built and ran on macOS 15.7.9 with `swiftc` 6.2.4.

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

- [x] **Unit 1: Stop nested Bun children loading `.env`**

**Goal:** Every `--local` deploy gets only its allowlisted env, matching what #2213 did for dashboard.

**Requirements:** R12 interim; the origin's quick-fix decision.

**Dependencies:** None. This unit is in this plan but ships as its own PR, before the store work.

**Files:**
- Modify: `packages/cli/src/commands/{gateway,umami,vpn,cliproxy,broker,traces}/deploy.ts`
- Test: `packages/cli/src/commands/{gateway,umami,vpn,cliproxy,broker,traces}/deploy.test.ts`
- Create: a changeset for the CLI.

**Approach:**
- Spawn with `bun --no-env-file`, either running the entry script directly or as `bun --no-env-file run src/deploy.ts` with cwd set to the app dir. Keep each app's existing allowlist.
- The `infra mcp` launch change lands in Unit 8. From then on the server does not load the repo-root `.env`.

**Patterns to follow:**
- `getDashboardLocalDeployCommand` and its subprocess test (#2213).

**Test scenarios:**
- Integration: for each app, a stub entry script in a temp dir with a `.env` holding a sentinel. Spawned with the real argv and cwd, the sentinel is absent and an allowlisted name is present.
- Edge case: an allowlisted name that is unset is omitted, not forwarded as an empty string.

**Verification:**
- No local deploy child can see a variable outside its allowlist, even with a `.env` in its cwd.

### Phase B: Proof of concept (gate)

- [x] **Unit 2: Disposable proof of concept and go/no-go record**

**Goal:** Prove every R1 check on a throwaway droplet before anything real moves. Record the result in `docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md`. Done: GO on OpenBao 2.7.3 with Dex v2.46.1, and no Infisical fallback was needed.

**Requirements:** R1, R2.

**Dependencies:** None.

**Files:**
- Create: `docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md` (results, measured footprint, exact `bound_claims`, helper behaviour)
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

- [x] **Unit 3a: `apps/vault` store app (provision, compose, deploy, commands)**

**Goal:** A deployable store droplet that follows the traces and broker app conventions.

**Requirements:** R16, R18.

**Dependencies:** Unit 2 (done, GO).

**Files:**
- Create: `apps/vault/{package.json,AGENTS.md,README.md,docker-compose.yaml,config/*}`. `config/` includes the OpenBao server config, which declares the `audit` file device and sets `max_lease_ttl = "8760h"`.
- Create: `apps/vault/server/provision.ts` and its test. This covers the droplet, volume, DigitalOcean cloud firewall (22 restricted, 443 opened only after init), DNS, sshd hardening drop-in, host-key pinning and the init step. UFW does not gate 443, because Docker-published ports bypass UFW.
- Create: `apps/vault/src/deploy.ts` and its test, with an exported deploy input list.
- Create: `.github/workflows/deploy-vault.yaml`.
- Modify: `.github/workflows/deploy.yaml`, the root `package.json` (`provision:vault`, `deploy:vault`), `.github/known_hosts`, `packages/cli/src/resources/known_hosts`, and `.github/renovate.json5` (image pins).
- Create: `packages/cli/src/commands/vault/{index,status,deploy,unseal}.ts` and tests, registered in `packages/cli/src/cli.ts`.
- Modify: `packages/cli/src/conventions.test.ts` (notify list, `SENSITIVE_MCP_COMMANDS` for `vault unseal`, `MCP_ALLOWLIST` for `vault status`).
- Create: a changeset for the CLI.

**Approach:**
- The compose stack is OpenBao, Dex (SQLite) and Caddy, with digest-pinned images (digests in the Unit 2 solution doc).
  - The volume holds only the service data directories, bind-mounted: OpenBao Raft and audit, Dex, and Caddy.
  - Docker engine state (data-root, images, container metadata) stays on the droplet's root disk. With data-root on the volume, a restore brings back container metadata without the images, and compose fails on a new droplet until the restored state directories are moved aside.
  - Caddy sits in a compose profile that starts only after init.
  - The size comes from the Unit 2 footprint, and 1 GiB is likely enough.
- Provision runs `bao operator init` over SSH on the host, against loopback, before the firewall opens 443. It prints the share and root token once to the operator's terminal, for the offline kit. Neither is logged or written to a file. Only then does provision open 443 in the cloud firewall and start the Caddy profile.
- A failed or unexpected init (an SSH failure, an already-initialized store, or a share count other than one) aborts before 443 opens. The answer is to rebuild the droplet, never to trust it.
- Deploy never overwrites store data and never needs the root token.
- `vault status` reports reachability, sealed or unsealed, and audit writable. Snapshot age is added in Unit 5.
- `vault unseal` reads the share at a hidden prompt and sends it over HTTPS only.
- There is no `vault logs` command. Break-glass SSH to the vault host uses the kit key.

**Execution note:** Implement the provision and deploy entrypoints test-first, with injected spawn and fetch.

**Patterns to follow:**
- `apps/traces/server/provision.ts`, `apps/traces/src/deploy.ts`, `packages/cli/src/commands/traces/status.ts`, `traces/reader-backend.ts` `promptHidden`.

**Test scenarios:**
- Happy path: provision creates the droplet, volume and firewall, runs init over loopback SSH, then opens 443 in the cloud firewall, starts the Caddy profile and pins host keys, using one multiplexed SSH session.
- Error path: a failed, repeated or unexpected init leaves 443 closed and tells the operator to rebuild.
- Error path: a probe whose remote output is inconclusive fails closed, naming the path and exit code.
- Happy path: `vault status` maps sealed, unsealed, unreachable and audit-blocked to distinct observations.
- Error path: `vault unseal` without a TTY and without stdin refuses. The share never appears in argv or output.
- Integration: the conventions tests pass with the new app in the notify and MCP lists.
- Edge case: the compose file bind-mounts only the service data directories from the volume, and nothing relocates Docker's data-root onto it.

**Verification:**
- `bun run provision:vault` then `deploy:vault` produce a reachable, sealed store, and `infra vault status` reports it.

- [x] **Unit 3b: Status, daily report and docs integration for the store**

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

- [x] **Unit 4: Store configuration as code**

**Goal:** Auth, policies, SSH roles, audit and KV apply declaratively and idempotently.

**Requirements:** R3, R6, R9–R11, R15, R17.

**Dependencies:** Unit 3a.

**Files:**
- Create: `apps/vault/config/{policies/*.hcl,roles/*.json,dex.yaml}`
- Create: `apps/vault/src/configure.ts` and its test.
- Create: `packages/cli/src/commands/vault/configure.ts` and its test.
- Create: a changeset for the CLI.

**Approach:**
- The first run uses the init root token, entered at a hidden prompt. It does not revoke it: revoking is a separate step (`infra vault configure --revoke-root`) taken after a login with the TOTP code is verified, which Unit 7's verification covers.
- Later runs use the operator session, which goes through Touch ID.
- Configured items:
  - OIDC mount and role, with `user_claim: /federated_claims/user_id` and `user_claim_json_pointer: true`, the `federated:id` scope, and `bound_claims` keyed by JSON pointer on the Dex connector ID and the numeric GitHub ID, with a loopback redirect URI;
  - a TOTP login MFA method, enforced on the OIDC mount for the operator role;
  - operator, status and snapshot policies;
  - `ssh` mount, CA, and the `operator` and `status` roles;
  - verification that the declared file audit device exists. OpenBao 2.7.3 can't create one over the API, and Unit 3a declares it in the server config;
  - KV v2, with the non-secret host config at `config/hosts`.
- The `status` role allows one principal, `infra-status`, with a 5-minute `ttl` and `max_ttl` and no extensions.
- The status token role's `token_explicit_max_ttl` is a ceiling only. It is enforced but never stamped on the token, so the issuing command (Unit 7) sets the lifetime. The `status` and snapshot token roles set `orphan: true` and `renewable: false`.
- The `operator` role allows only the host's existing login user, with a 5-minute `ttl` and `max_ttl`, and the extensions `permit-pty` and `permit-port-forwarding`.
- The status policy allows `update` on `ssh/sign/status` and `read` on `config/hosts`. It denies the `critical_options`, `extensions`, `valid_principals`, `ttl` and `key_id` parameters.
- The snapshot policy allows only the Raft snapshot endpoint.
- The operator policy covers declared secret reads, `config/hosts`, `ssh/sign/operator`, `sys/audit-hash`, status-token management, snapshot-token issue, and the admin paths the vault commands need.
- `dex.yaml` sets `skipApprovalScreen: false`, so every login shows Dex's approval screen. Dex sessions stay off (`DEX_SESSIONS_ENABLED` unset), because with sessions on Dex remembers consent per client and scopes and stops showing the screen.
- The first run also enrols the operator's TOTP while the root token is still valid, because a login needs MFA and enrolment cannot wait for one. It creates the operator's entity and alias, generates the seed, and shows it once at the terminal for the phone authenticator and the offline kit. The seed is never logged, written to a file or stored in KV.
- Status tokens are issued by operator command, so the login MFA enforcement does not touch them.

**Execution note:** Test-first against recorded OpenBao API responses.

**Test scenarios:**
- Happy path: the apply is idempotent, so a second run makes no writes.
- Error path: if the status policy file loses any of its `denied_parameters`, a conventions-style test fails.
- Error path: a conventions-style test fails if `dex.yaml` skips the approval screen or Dex sessions are enabled, or if the OIDC role's scopes include `offline_access`.
- Error path: the apply's verification fails when the declared audit device is missing.
- Error path: a test fails if the OIDC mount has no login MFA enforcement, or the enforcement targets another mount.
- Edge case: an OIDC role without a GitHub-ID binding is rejected by the apply.
- Integration: against a local compose store started from the `apps/vault` compose, a status token can't sign with `critical_options`, `extensions`, `valid_principals`, `ttl` or `key_id` set, can't read any KV path except `config/hosts`, and gets a certificate with principal `infra-status`, 5m30s validity (5 minutes plus the 30-second back-date) and no extensions.
- Integration: a snapshot token can read the Raft snapshot endpoint and nothing else.

**Verification:**
- A fresh store reaches the full configured state from one command, and the init root token is revoked by the separate `--revoke-root` step once a login works.

- [x] **Unit 5: Backups, monitoring, offline kit and restore rehearsal**

A restore rehearsal passed on 2026-12-10, recorded in the runbook's rehearsal table. Its scope is set by the acceptance criteria below.

**Goal:** The store can be recovered from the offline kit alone.

**Requirements:** R16, R18; success criterion "rehearsed once".

**Dependencies:** Units 3a, 3b, 4.

**Files:**
- Create: `apps/vault/config/vault-raft-snapshot.{service,timer}`, a systemd timer on the vault host. The service writes a Raft snapshot to the volume, then writes the freshness marker. `apps/vault/src/deploy.ts` installs them.
- Modify: the Caddy config under `apps/vault/config/`, serving the marker at a fixed public path.
- Create: `.github/workflows/vault-backup.yaml`, which only takes the DigitalOcean volume snapshot, using the snapshot-scoped repository secret `VAULT_SNAPSHOT_DO_TOKEN` (mirroring `TRACES_SNAPSHOT_DO_TOKEN`).
- Modify: `packages/cli/src/commands/vault/status.ts` and its test, to show the snapshot age from the marker.
- Modify: the deploy-health and daily report checks, and root `AGENTS.md` notes for `VAULT_SNAPSHOT_DO_TOKEN`.
- Create: `docs/runbooks/vault.md`, covering the offline kit contents, unseal, restore, root recovery from the unseal share, TOTP enrolment and lost-phone recovery, CA rotation, revoke-all, snapshot token reissue and emergency containment of unexpired certificates and open SSH masters (kill the sshd session on the host).
- Create: a changeset for the CLI.

**Approach:**
- The timer uses a token that lives only on the vault host, in a root-owned 0600 file. Its policy allows only the snapshot endpoint (Unit 4). The token is installed over SSH stdin, never argv.
- The marker is a non-secret file holding the time of the last successful Raft snapshot and nothing else. A failed snapshot leaves the old marker in place.
- The workflow runs after the timer's window and holds no OpenBao credential.
- The public status probe (Unit 3b) and the daily report read the marker and alert when it is older than the threshold (starting point 36 hours) or missing. A stopped timer alerts even when the volume snapshot succeeds.
- The kit holds the store host SSH key, the DigitalOcean token, the unseal share, the Dex GitHub OAuth app secret, the OpenBao-to-Dex OIDC client secret (needed to log in after a restore), the operator's TOTP seed and the snapshot locations. It is encrypted offline and never readable by `infra`.
- The operator enrols TOTP in Unit 4's first run. The seed goes to the phone authenticator and the offline kit. The runbook covers two separate lost-phone cases:
  - Device replacement: import the kit seed into a new authenticator. Nothing else changes.
  - Suspected exposure of the seed: rotate the TOTP seed, then run revoke-all. Older snapshots still hold the retired seed, so a restore from one is followed by another rotation.
  - With no usable seed at all, recover a root token from the unseal share (next bullet), re-enrol, then have the recovered root token revoke itself (`auth/token/revoke-self`) and confirm a follow-up request with it returns 403.
- Root recovery from the unseal share alone, on OpenBao 2.6+. `bao operator generate-root` returns 403 without a token, and the legacy unauthenticated `sys/generate-root/*` is off by default. The runbook steps are:
  1. Add a temporary loopback listener with `disable_unauthed_generate_root_endpoints = false`.
  2. Restart OpenBao and re-unseal.
  3. Call legacy `sys/generate-root/attempt` and `update`, then unauthenticated `sys/decode-token`.
  4. Remove the listener and restart.
- Restore procedure:
  1. Look the snapshot ID up by name and refuse an empty ID, because an empty `--snapshot` silently creates a blank volume.
  2. Verify the restored volume's filesystem UUID matches the source before starting any service.
  3. Unseal with the kit share. The seed travels in Raft, so the existing authenticator entry works. Log in with TOTP, or recover a root token when no entry is left.
  4. If a root token was recovered, finish the recovery work, then have the recovered root token revoke itself (`auth/token/revoke-self`). A follow-up request with it must return 403. Revoke-all can't do this: its accessor sweep skips the caller, and revoking the `auth/oidc` prefix does not cover a root token.
  5. Revoke every token minted before the restore with revoke-all, because tokens revoked after the snapshot return after a restore. Reissue the host snapshot token.
  6. Verify a TOTP login, signing and audit before opening the store. Ingress (443) stays closed until steps 4 to 6 pass.

**Test scenarios:**
- Happy path: the service writes the marker only after the snapshot succeeds, and a failed snapshot leaves the old marker.
- Error path: a marker older than the threshold raises the daily report alert even though the volume snapshot step succeeded. A missing marker raises it too.
- Happy path: `vault status` shows the snapshot age from the marker, including while the store is sealed.
- Test expectation: workflow logic is covered by conventions tests (SHA pins, permissions parity, and no OpenBao or deploy credential among the workflow's inputs). The restore is proven by a rehearsal recorded in the runbook. The rehearsal runs beside production and reaches the copy by address only, so it covers the snapshot restore, the restore-mode safeguards and the kit (unseal share, root recovery, root self-revoke), not the hostname paths below.
- Integration (rehearsal): run the no-authenticator branch, recovering a root token from the unseal share alone. The recovered root token revokes itself, and a follow-up request with it returns 403 before ingress reopens.

**Verification:**
- A rehearsed restore onto a fresh droplet, using only the kit, restores the snapshot, passes the restore-mode safeguards and recovers a root token from the unseal share that then revokes itself (403 on a follow-up request). Done 2026-12-10.
- TOTP login, certificate signing, audit through the hostname and revoke-all go through `vault.fro.bot`, which a rehearsal beside production cannot reach. They are proven live on production (`infra login` with MFA and revoke-all: Unit 7; signing: Unit 8 and the vault host's cutover in Unit 9), and a real restore checks them again per the runbook's Restore section.

### Phase D: CLI sign-in and tiers

- [x] **Unit 6: Touch ID helper and Keychain session store**

**Goal:** A session is released only after Touch ID, and only to the calling `infra` invocation.

**Requirements:** R5, R8, R9.

**Dependencies:** Unit 2 (done) confirmed the mechanism.

**Files:**
- Create: `packages/cli/native/touchid-helper/main.swift`
- Create: `packages/cli/src/lib/auth/helper.ts` and its test (build-on-first-use, source-hash cache, ad-hoc sign, invoke).
- Create: `packages/cli/src/lib/auth/session-store.ts` and its test.
- Modify: `packages/cli/scripts/build.ts` and `packages/cli/package.json` `files`, to ship the Swift source.
- Create: a changeset for the CLI.

**Approach:**
- The helper has four verbs: store, release, confirm and clear. Release and confirm always run the Touch ID policy with a reason naming the command and target. Confirm releases nothing; `infra login` uses it before any session exists.
- The token moves only over stdin and stdout pipes.
- No password fallback in v1. The helper refuses with no sensor, a locked screen, or a caller whose security session lacks graphic access (`SessionGetInfo` / `sessionHasGraphicAccess`), and exits `no-gui-session` with no prompt shown. An SSH session into the Mac is such a caller. `SSH_CONNECTION` is an extra signal only.
- The Keychain item name includes the helper's build hash. A rebuilt helper can't read, replace or delete the previous build's item, so it starts with no session and the operator logs in again.
- The CLI never caches the token beyond the one command.

**Test scenarios:**
- Happy path: with an injected helper spawn, release returns the token only when the helper reports success, and confirm returns no secret.
- Error path: denied, cancelled, no sensor or no GUI each produce a distinct refusal, and the command stops before any network call.
- Edge case: a helper source-hash mismatch triggers a rebuild, the rebuilt helper uses a new item name and never touches the old item, and a failed build gives a clear message about the Command Line Tools.
- Error path: a caller without graphic access exits `no-gui-session`, shows no prompt and makes no network call.
- Integration (manual, recorded in the Unit 6 PR): an SSH session into the Mac exits `no-gui-session` with no Touch ID prompt on the local screen. In the proof of concept, the prototype's plain no-GUI check let an SSH session raise a prompt.
- Integration (manual, recorded in the Unit 2 solution doc and rechecked for the shipped helper): an agent shell triggers the prompt, and a direct keychain read does not return the value silently.

**Verification:**
- No code path obtains the operator token without the helper's release verb.

- [x] **Unit 7: `infra login`, logout, revoke-all, status tokens, and the store client**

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
- OpenBao then answers with an MFA requirement. `login` prompts for the TOTP code at a hidden prompt, completes the MFA step with `sys/mfa/validate`, and only then stores the token through the helper. No code means no token. A code is single use within its 30-second window, so a retry after a rejected or already used code waits for the next step. A failed re-login keeps the old session.
- `logout` revokes the token itself and clears it locally. It reports "cleared locally" separately when the store is unreachable.
- `revoke-all` sweeps the other token accessors first (every status token, and any other token the caller can list), skipping its own. It then revokes `sys/leases/revoke-prefix/auth/oidc`, which needs sudo and kills the caller's own token last. A recovered root token is not part of this: it revokes itself (Unit 5).
- `status-token issue|list|revoke` follows the traces reader lifecycle.
  - Issue needs the operator tier. It sends `ttl` and `explicit_max_ttl` of 90 days itself, because a role's `token_explicit_max_ttl` is never stamped on the token, and the token is not renewable.
  - Issue goes through the scoped `status` token role, which sets `orphan: true`, so the status token is not a child of the issuing operator token and survives that token's logout or expiry. Revocation stays explicit, by accessor.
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
- Happy path: revoke-all revokes the other accessors, then the OIDC prefix, then the caller's own token last. A status read and a privileged read from a stubbed store both fail afterwards.
- Error path: a TOTP code already used in the same 30-second window is refused, no token is issued, and the old session stays.
- Happy path: status-token issue sends `ttl` and `explicit_max_ttl` of 90 days with no renewal, and `list` shows age and expiry and never contains a token string.
- Happy path: status-token rotation verifies the new token, then revokes the old one.
- Integration (real OpenBao, a local compose store): a status token still signs after its issuing operator token is revoked or logs out, and stops signing after explicit revocation or revoke-all.
- Edge case: a status token with 14 days or less left yields the expiry warning, and one with more yields none.
- Happy path: the status token reads `config/hosts` and no other path.
- Happy path: `reads` returns the audited paths for a known accessor and reports the search as complete only when no audit file is missing.
- Error path: `reads` reports `partial` when a rotated audit file or post-snapshot records are missing, and prints the conservative rotation guidance.
- Edge case: a search that finds no records reports `partial`, not `none`, whenever the search cannot cover the token's whole life.
- Integration (CI path): with `GITHUB_ACTIONS=true`, the client makes no helper call and no store request, and the status snapshot gets its input from the injected env.
- Integration: a command with no session and no status token fails before any network call, while `keeweb open` still works (AE1).

**Verification:**
- Every command resolves credentials through the client, and none reads `process.env` for a secret.

- [x] **Unit 8: Status tier and certificate SSH in the CLI**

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
- The private key is a temp file in a 0700 per-run directory, removed on exit. The SSH ControlPath socket lives in the same directory, and each command closes its master on exit. The directory path stays short, because macOS limits Unix-socket paths to 104 bytes. Status and operator never share a master.
- A host whose flag is off keeps its static-key path. The flag is per host. A host's flag flips in Unit 9, as part of that host's cutover.
- The MCP launch gets `--no-env-file` in this unit, so the server does not load the repo-root `.env`. It otherwise has the same credentials as the CLI: its inherited environment, gh login, SSH agent, keys and the status token file. A host whose flag is off uses its static key from that environment.
- The MCP tool `cliproxy models` stays in the allowlist. It takes its key from `--key` or `CLIPROXY_API_KEY` and makes no prompt.
- The flag-on path is tested against a disposable target host that gets trust from `ssh-ca-trust.ts`. The host is destroyed afterwards.

**Test scenarios:**
- Happy path: a status command uses only the status token and the `infra-status` user, and makes one SSH connection.
- Error path: a status cert refused by the host produces an `unknown` observation with remediation, not a crash.
- Happy path: in the status tier, `status` marks the CLIProxyAPI management and model checks `unknown`, and they run in the operator tier.
- Happy path: `status` warns when the status token has 14 days or less left, and stays quiet otherwise.
- Happy path: the MCP tool `cliproxy models` makes no helper call and no prompt.
- Integration: `infra mcp`, launched with `--no-env-file`, serves every allowlisted tool, and a decoy repo-root `.env` never reaches a tool.
- Integration (disposable host): `traces open` works with a fresh operator cert, which carries `permit-port-forwarding`.
- Integration (disposable host): a certificate with no restrictions in it, principal `infra-status`, still runs only the status script and gets no pty and no agent, X11, Unix-socket or TCP forwarding, because sshd enforces it.
- Edge case: a host with its flag off uses the static-key path, and a host with its flag on never reads a static key.
- Edge case: a temporary key, certificate and socket directory are removed after both success and failure.
- Edge case: the ControlPath is under 104 bytes, including under a long `$TMPDIR`.

**Verification:**
- No status path can reach a secret or an operator certificate, and `infra mcp` serves its tools with no repo-root `.env` loaded.

### Phase E: Hosts and migration

- [x] **Unit 9: Per-host cutover to certificate trust**

All eight hosts were cut over by 2026-12-11. The per-host evidence is in the recorded checks of `docs/runbooks/cert-ssh-cutover.md`. The last clean-up bullet (delete the flag and the workstation static-key code path) is a follow-up.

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
  5. Only then remove the old public key and the workstation's other static keys, including the key DigitalOcean injected at droplet create, from the login user's `authorized_keys`, and delete the workstation copies. This is what makes certificate expiry effective. An expired certificate is refused, but while a static key stays authorized, ssh silently falls back to it.
- The status script is root-owned and not writable by `infra-status`.
- The vault host trusts its own CA like every other host. Its kit key stays in `authorized_keys` as the break-glass path, and only the CI deploy key rotates. On the vault host the kit key and the CI deploy key are the only static keys left. Every other host keeps only the CI deploy key. None is on the workstation.
- The VPN box keeps its pinned host key and the `ubuntu` login.
- After the last host, delete the per-host flag and the static-key code path that picks a workstation key, in `packages/cli/src/lib/ssh-identity.ts` and `packages/shared/server/droplet-helpers.ts`. Two static-key uses stay: the Actions-injected deploy key that CI deploys connect with, and the provider-registered key that provisioning uses on a new droplet.

**Test scenarios:**
- Happy path: the drop-in renders the CA path, the principals file and the `Match User infra-status` block, and an `sshd -t` failure rolls back to `.rejected`.
- Error path: an inconclusive remote probe fails closed, using the sentinel pattern.
- Integration (per host, recorded): an operator cert logs in, a status cert runs only the status script, and both a CI deploy with the rotated key and a local `--local` deploy with an operator cert succeed before the old public key is removed.
- Integration (per host, recorded): the status account refuses agent, X11, Unix-socket and TCP forwarding and a PTY, whatever the certificate carries.
- Integration (per host, recorded): after step 5, a certificate used past its expiry is refused and ssh does not fall back to a workstation static key.
- Integration (vault host, recorded): `infra auth reads` finds a known read over an operator-cert session, and the kit key still logs in.

**Verification:**
- Each host accepts certificates. No workstation static key remains and CI deploys pass on every host, as recorded per host in `docs/runbooks/cert-ssh-cutover.md`. Local deploys pass on every host whose deploy inputs are local; traces, gateway and dashboard keep their inputs only in the GitHub Environment, so their gate is the operator-certificate login proof plus the CI deploy. The flag and the workstation static-key code are deleted in the follow-up above.

- [x] **Unit 10a: Operator reads and writes app secrets through the CLI**

**Goal:** Every operator-run provision, local deploy and daily command gets its inputs from the store through the CLI, with one Touch ID per command, and nothing reads `.env`.

**Requirements:** R7, R8, R12, R19, R20.

**Dependencies:** Units 7–9.

**Files:**
- Create: `apps/vault/config/inputs.json`, a checked-in names-only manifest. Each input name maps to its record, its readers (operator, a CI app role, a service token), whether it is required, optional or derived, and its recovery source. Test: `apps/vault/config/configuration.test.ts`.
- Modify: `apps/vault/config/policies/operator.hcl` (create and update on the reader-scoped records, `kv/data/<app>/{deploy,provision}` and the shared records), `apps/vault/config/policies/status.hcl` (read `kv/data/vpn/address`), `apps/vault/src/configure.ts` (validate the manifest against the policies) and their tests and recordings.
- Modify: `packages/cli/src/lib/vault/secrets.ts` (add a create-only and a version-checked write beside `readSecret`), `packages/cli/src/lib/vault/client.ts`.
- Create: `packages/cli/src/commands/vault/inputs.ts` and its test: `infra vault inputs import|set|status`. `import` reads the repo `.env` by name, `set` takes one value at a hidden prompt, and `status` lists names and coverage only. All are CLI-only and denied over MCP.
- Modify: `packages/cli/src/commands/*/deploy.ts` (each `get*DeployEnv` takes a resolved source), `packages/cli/src/lib/local-deploy*.ts`, `packages/cli/src/lib/local-deploy-identity.ts` (the certificate preflight takes the resolved host instead of `process.env`), and the per-app `src/deploy.ts` files that export their input lists.
- Create: `packages/cli/src/commands/run.ts` and its test: `infra run provision:<app>` runs that app's provision script with its declared provision inputs. Modify: the root `package.json` `provision:*` and `deploy:*` wrappers so they delegate to the CLI under `--env-file=/dev/null`.
- Modify: `packages/cli/src/commands/cliproxy/keys.ts`, `cliproxy` management commands, `agent setup` and any other daily command that reads a secret from `process.env`.
- Modify: `packages/cli/src/conventions.test.ts`, `opencode.jsonc` (deny the new commands), `docs/runbooks/vault.md`, `apps/vault/AGENTS.md`, root `AGENTS.md`.
- Create: a changeset for the CLI.

**Approach:**
- **Records are scoped by reader, not by app alone.** An app's deploy inputs, provision inputs and any shared inputs live in separate records, so a future CI deploy role never reads a provisioning token. `CLIPROXY_MANAGEMENT_KEY` and `GATEWAY_VPC_IP` are shared records with exact readers. Host names go to `config/hosts`. The VPN address goes to its own record, `kv/data/vpn/address`, readable only by the operator, the status tier (which SSHes to it for `vpn status` and `infra status`) and, later, the vpn CI role; it stays out of every tracked file and out of `config/hosts`.
- **The CLI resolves at its own boundary.** The store client, session and Touch ID helper live in `packages/cli`, and `packages/shared` cannot import them, so there is no shared resolver. A command opens the operator session once, reads its declared records, and hands a child exactly the declared names under `--env-file=/dev/null`. Locally there is no fallback to `process.env`. Under Actions nothing changes in this plan.
- **Import is create-only and resumable.** Each record is written with KV v2 check-and-set so an existing record is never overwritten. The report lists names only: created, already present, conflict, absent at source, skipped. After a lost response the command reads back before retrying. The six unread keys are skipped and named.
- **Inputs that exist only in GitHub cannot be imported from `.env`.** They come from the host that holds them (the traces host `.env`, the gateway and dashboard secret files, read over an operator certificate into memory and written straight to the store) or are re-entered with `set`. Nothing is read back from GitHub.
- **Rotation is one version-checked write.** The record keeps its other fields. The runbook names, per input, when its consumer picks the change up: the next command, an MCP restart, or an upstream rotation followed by a deploy.
- **Vault recovery never resolves from the store.** `provision:vault` and the recovery form of the vault deploy take their inputs from an explicit offline-kit path (a hidden prompt or a named 0600 file), never from the store and never by falling back.
- **The operator write grant widens what a stolen operator session can change.** The policy can already rewrite itself, so it is not a containment boundary against a stolen session. Touch ID per command and revoke-all stay the controls.

**Execution note:** Test-first. Start each wrapper change with a failing test that runs the child with a decoy `.env` present and asserts it never sees a decoy name.

**Patterns to follow:**
- `packages/cli/src/lib/vault/status-token-file.ts` and `commands/auth/status-token.ts` for the issue, prove, swap and revoke shape.
- `apps/vault/src/deploy.ts` `VAULT_DEPLOY_SECRETS` and the traces input lists for per-app exported names with parity tests.
- `docs/solutions/best-practices/dedicated-hermetic-aws-child-env-for-cli-subprocess-2026-08-03.md` for default-deny child environments.

**Test scenarios:**
- Happy path: `inputs import` writes each name to its manifest record and prints names and counts only.
- Happy path: host names land in `config/hosts`, the VPN address in `kv/data/vpn/address`, shared inputs in their shared records, and the six unread keys are reported as skipped.
- Edge case: the VPN address is refused in `config/hosts`, and a status token reads `kv/data/vpn/address` but no other record beyond `config/hosts`.
- Edge case: an existing record is reported as already present or conflict and is not overwritten. A second import changes nothing.
- Error path: a lost write response is followed by a read-back, and the retry does not duplicate or overwrite.
- Happy path: `set` updates one field with a version check and keeps the record's other fields.
- Integration: each `provision:*` and `deploy:* --local` path, run with injected store replies and a decoy `.env`, gives the child exactly its declared names and none of the decoy's.
- Integration: one Touch ID covers both the record reads and the certificate signing for a local deploy.
- Error path: a sealed, unreachable or denied store stops the command before any remote action and names the next operator step. A missing required input names the input, never a value.
- Happy path: the vault recovery path runs with no store and no `.env`, using the offline-kit input path.
- Integration: the manifest, the policies and each app's exported input list agree (configuration and conventions tests).

**Verification:**
- Every operator command and wrapper in the manifest runs from a clean checkout with a decoy `.env`, and none reads it.
- The store holds every manifest input, or the coverage report names it with its recovery source.

- [x] **Unit 10b: Local MCP servers and `.env` retirement**

Done live on 2026-12-15. An operator `vault configure` applied the `operator` and `mcp-discord` policies and the `mcp-discord` token role; the GitHub Actions mount waits for a root run. `mcp/discord` was set with `vault inputs set`, and a launcher token was issued with `auth status-token issue --role mcp-discord`. The real Discord image answered `initialize` and `tools/list`, and read-only `get_server_info` and `list_channels` worked through OpenCode. `.env` and `.env.bak` were deleted, and `infra status` passed on all apps with no `.env`.

**Goal:** Both MCP servers start with no `.env` and no operator session, and the repo `.env` is deleted.

**Requirements:** R7, R9, R10, R14, R20.

**Dependencies:** Unit 10a.

**Files:**
- Create: `apps/vault/config/policies/mcp-discord.hcl`, `apps/vault/config/roles/token-mcp-discord.json` and their configuration tests.
- Create: `packages/cli/src/commands/mcp-launch.ts` and its test: `infra mcp-launch discord` reads the Discord record with its own token and starts the container with only `DISCORD_TOKEN` and `DISCORD_GUILD_ID`.
- Modify: `packages/cli/src/commands/auth/status-token.ts` (generalise issue, list and revoke to the service-token role), `packages/cli/src/commands/auth/revoke-all.ts`, `opencode.jsonc` (the Discord entry runs the launcher), `packages/cli/src/conventions.test.ts` (pin the Discord entry: no `.env` sourcing).
- Modify: `docs/runbooks/vault.md`, `docs/solutions/integration-issues/discord-mcp-empty-env-jvm-timeout-2026-06-12.md` (current-state note), root `AGENTS.md`.
- Delete: the repo `.env`, by the operator, at the deletion gate.

**Approach:**
- `infra mcp` keeps the status token it has today.
- The Discord MCP gets one origin-bound, orphan, expiring service token that reads only its record. The launcher keeps the store token out of the container. The record holds a dedicated least-privilege Discord credential, not the gateway bot's token.
- A missing, expired or revoked token, or a sealed store, fails the launch promptly on stderr with the next step. Replacement reuses the status-token flow: prove the new token, swap it in, revoke the old one, restart.
- Revoking the store token blocks the next launch, not a running bot. Containment means stopping the container and revoking the Discord credential.
- **Deletion gate:** a names-only coverage record shows every `.env` name as migrated, recovered elsewhere, deliberately dropped, or CI-only. Every consumer then passes with a scrubbed environment and a decoy `.env`, including `provision:agent`, the certificate tools, both MCP servers and the vault restore runbook. The operator deletes `.env` and any `.env.bak` or other plaintext copy of it (R20).

**Test scenarios:**
- Happy path: the launcher starts the container with exactly the two Discord names, and a real MCP handshake succeeds.
- Error path: an absent, expired or revoked token, and a sealed or unreachable store, each fail the launch with the next step on stderr and nothing on stdout.
- Edge case: the Discord token cannot read any other record, sign a certificate, or issue tokens.
- Happy path: replacing the token proves the new one before revoking the old one.
- Integration: revoke-all ends the Discord service token, and the next launch fails.

**Verification:**
- Both MCP servers start from OpenCode with no `.env` present.
- The coverage record is complete, the decoy run passes, and `.env` and `.env.bak` are gone.

## System-Wide Impact

- **Interaction graph:** every SSH caller, `status` and its snapshot, `infra mcp`, the provision and deploy wrappers, the secret resolver (in Actions and locally), `opencode.jsonc`, and the daily report.
- **CI and unattended path:**
  - The CLI selects its source explicitly. With `GITHUB_ACTIONS=true` it uses the Actions-injected env, as today. Anywhere else it uses the store. The follow-on plan moves migrated deploy workflows to the store over GitHub OIDC.
  - It never falls back from one source to the other. A missing declared name fails in the source that was selected.
  - The status snapshot and deploy workflows keep working with no Touch ID, session or store access. Setting `GITHUB_ACTIONS=true` locally grants nothing, because a local env holds no secrets once `.env` is gone.
- **Error propagation:**
  - A store outage makes protected checks `unknown`; public probes are unaffected.
  - A privileged command fails before acting.
  - Audit-blocked requests surface as store failures.
  - A lost phone blocks new operator logins until TOTP is re-enrolled. The status tier and unexpired sessions keep working.
- **State lifecycle risks:**
  - Restored snapshots resurrect revoked tokens, so a restore ends with revoke-all and reissues the snapshot token on the vault host.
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
| The Touch ID helper can't keep the keychain item away from other same-user readers | Unit 2 showed a direct `security` read raises the Keychain dialog and returns nothing when denied. The residual exposure is the operator approving a prompt he did not start. |
| An SSH session into the Mac raises a Touch ID prompt on the local screen | The helper refuses without graphic access (Unit 6), with an SSH-session test. It is fail-safe either way, because nothing releases without a touch at the sensor. |
| Host lockout during CA cutover | One host at a time with existing keys kept until verified, an `sshd -t` gate, and DigitalOcean console access as recovery (the vpn box: reprovision; Lightsail browser SSH stops working once trust is installed) |
| Store or GitHub outage blocks privileged work | Offline kit recovery path. Status tier and public probes still report. |
| Sealed after an unattended reboot | Sealed alert through the deploy-health and daily report path, and `infra vault unseal` |
| OpenBao lacks login MFA at the pinned version | Login MFA is enforced and verified on 2.7.3 (Unit 2). The Unit 4 apply test fails if enforcement is missing, and a version bump re-runs the sign-in checks. |
| Phone lost, so no TOTP code | Device replacement imports the kit seed into a new authenticator. Suspected exposure rotates the seed and runs revoke-all, and older snapshots still hold the retired seed. With no seed available, recover a root token from the unseal share and re-enrol. The status tier and existing sessions keep working until they expire. |
| CI deploy key rotation breaks a deploy | The new public key is added beside the old one, and the old one is removed only after the next CI deploy passes |
| CI runs the store path, or a workstation runs the Actions path | The CLI selects its source from `GITHUB_ACTIONS` and never falls back. Both paths have tests. A workflow the follow-on plan migrates reads the store only through its Actions-only `ci exec`, still with no fallback. |
| Vault recovery depends on the store it is recovering | `provision:vault` and the recovery deploy take inputs from an explicit offline-kit path only (Unit 10a) |
| Inputs that exist only in GitHub can't be imported from `.env` | Recovered from the host that holds them over an operator certificate, or re-entered (Unit 10a) |
| Stale Raft snapshot after a stopped timer | The timer's freshness marker is served publicly and read by the status probe and the daily report. A stopped timer alerts even when volume snapshots succeed. |
| Dex stores a GitHub token | Dex stores no GitHub refresh token unless `offline_access` is requested, which OpenBao never does. The Unit 4 test fails if the role's scopes include it. |
| The numeric GitHub ID appears in every host's sshd log through certificate key IDs and token display names | The ID is a public identifier. Accepted. |
| Same-user code approving a misleading prompt, approving a login the operator did not start (including typing the phone code), or using the temp key and SSH socket during an approved command | Declined — not established at the current pin as a control; documented operator constraint |

## Documentation / Operational Notes

- New `docs/runbooks/vault.md`. Update root `AGENTS.md` (structure, where-to-look, notes) and `apps/vault/AGENTS.md`, plus the docs-site services and diagrams.
- Publish a changeset for each CLI-facing unit (1, 3a, 3b, 4, 5, 6, 7, 8, 10a, 10b). Each such unit adds its own changeset.
- Before the first deploy, pre-create the `vault` Environment with a reviewer and a main-only branch policy.

## Sources & References

- **Origin document:** [docs/brainstorms/2026-12-04-cli-signin-secret-store-requirements.md](../brainstorms/2026-12-04-cli-signin-secret-store-requirements.md)
- Related past work:
  - `docs/plans/2026-07-04-001-feat-broker-github-app-token-plan.md`, recorded superseded. This plan doesn't extend the broker.
  - `docs/plans/2026-08-01-001-feat-agent-s3-durable-storage-plan.md`, recorded completed. Native OIDC precedent.
  - `docs/plans/2026-11-26-001-feat-agent-trace-read-access-plan.md`, recorded active. Token lifecycle UX mirrored.
- Related PR: #2213 (dashboard `--no-env-file` pattern for Unit 1).
