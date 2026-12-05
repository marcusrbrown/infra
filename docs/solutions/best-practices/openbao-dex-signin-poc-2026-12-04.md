---
title: "OpenBao and Dex sign-in proof of concept: go/no-go record for the CLI secret store"
date: 2026-12-04
category: best-practices
module: infra
problem_type: tooling_decision
component: authentication
severity: high
applies_when:
  - "Building or changing the vault store app (provision, compose, configuration, restore)"
  - "Implementing the Touch ID helper, `infra login`, status tokens or certificate SSH"
  - "Writing the vault runbook, the offline kit contents or the restore procedure"
tags: [openbao, dex, oidc, totp, mfa, ssh-ca, touch-id, keychain, raft, restore, poc]
---

# OpenBao and Dex sign-in proof of concept: go/no-go record for the CLI secret store

## Verdict

**GO** on OpenBao 2.7.3 with Dex v2.46.1. Every R1 check passed on a disposable pair of droplets. The Infisical fallback was not needed and was not tried. Every PoC droplet, volume, volume snapshot, firewall and the reserved IP was destroyed the same day.

This is the Unit 2 record of `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md`. Unit 3a may start. The findings below are folded into the plan.

## Versions and image digests

Pinned by tag plus the multi-arch index digest. The `linux/amd64` manifest inside each index was checked against the registry. The running containers' digests equalled the index digests (A5).

| Image | Tag | Index digest | linux/amd64 manifest |
| --- | --- | --- | --- |
| `ghcr.io/openbao/openbao` | 2.7.3 | `sha256:ba4b133eb9586630024e71a617e66f37f29cc3534cdd46a6233e098ceded8dc9` | `sha256:b9418c63e2185157d8ee8689a8a93265d5aadad677d6320156172bd42ad3b10b` |
| `ghcr.io/dexidp/dex` | v2.46.1 | `sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab` | `sha256:ca5daa7da6be22465702e0d93ef74e064231460681093ac253e1479960c829b3` |
| `caddy` | 2.11.9-alpine | `sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0` (the repo's existing pin) | `sha256:fc9cbc100585871d18d4e451cca7021785c90a7006087427ae5ceb3e4efe6424` |

Other versions: Raft storage, macOS 15.7.9, `swiftc` 6.2.4.

## Droplets and footprint

- Store: `s-2vcpu-2gb` (1967 MiB usable), one 5 GiB volume, one reserved IP, region `nyc1`.
- Target: `s-1vcpu-1gb`, with the CA trust drop-in, the `infra-status` account and the status script.

| Sample | Host used (MiB) | OpenBao | Dex | Caddy | Volume used |
| --- | --- | --- | --- | --- | --- |
| Idle | 464 | 27.8 | 11.3 | 12.5 | 1.1 MiB |
| After logins | 485 | 28.7 | 10.2 | 14.9 | not sampled |
| After reboot and unseal | 419 | 135.6 | 91.5 | 53.8 | not sampled |
| Restored droplet | 464 | 23.4 | 10.9 | 11.9 | 1.8 MiB |

- The post-reboot container figures include page cache after a cold start. Peak OpenBao was 136 MiB.
- The whole stack stayed under 25% of 2 GiB, with 0 OOM kills and 0 restarts.
- The Raft snapshot was 44057 bytes and completed in under a second. It was not sampled separately.
- A 1 GiB droplet is likely sufficient. The size choice belongs to Unit 3a.

## Checks

Results are redacted. Each ID matches the PoC runbook.

| ID | Check | Result | Evidence |
| --- | --- | --- | --- |
| A1 | Reserved IP, volume, droplet, firewall | pass | Cloud firewall allowed port 22 from the operator's /32 only. |
| A2 | Cloud-init and volume | pass | Volume mounted; UFW allowed 22 with `limit` only. Host key was accepted on first use (`accept-new`), not pinned from the provider console. |
| A5 | Images and listeners | pass | OpenBao and Dex healthy; 8200 bound to loopback only; nothing on 80 or 443; image digests equal the pins. |
| A6 | Init | pass | One share, threshold one; initialized, unsealed, 2.7.3, Raft. |
| A7 | 443 opened after init | pass | Cloud firewall opened 443 after init; Caddy started from a compose profile; Let's Encrypt certificate issued for the wildcard-DNS name that embeds the reserved IP; Dex issuer served over HTTPS. |
| A8 | Declarative configuration | pass | Applied; TOTP enrolled on the phone by manual secret entry; a rerun made no writes (the second seed generation returned the expected "entity already has a secret" warning, which the apply handles). |
| B | Target droplet | pass | CA public key served unauthenticated (Ed25519); `infra-status` is uid 999; `sshd -T` for it shows `forcecommand sudo -n /usr/local/sbin/infra-status`, `disableforwarding yes`, `permittty no`, `authorizedkeysfile none`, `authenticationmethods publickey`. |
| C1 | Status restrictions with a permissive certificate | pass | A certificate with all five `permit-*` extensions and principal `infra-status` ran only the status stub as uid 0, ignored the client command, got status only for a shell request, and was refused a PTY, remote TCP forwarding and Unix-socket forwarding (exit 255). Local forwarding returned no SSH banner. sshd holds the restriction, not the certificate. |
| C2 | Wrong-account refusal | pass | With `user_id` bound to `"1"` the login returned 400 `claim /federated_claims/user_id does not match any associated bound claim values`, with no MFA prompt. The role was restored. |
| C3 | Login MFA and role shape | pass | One login enforcement, enforced on the OIDC mount; the entity alias name equals the numeric GitHub ID, proving Dex carries it as `federated_claims.user_id`; role settings below; audit file device present. |
| C4 | Root token revoked | pass | After `revoke-self`, `sys/policies/acl` returned 403. |
| D2 | Browser sign-in | pass | Browser login, Dex grant, "MFA required (totp). No token has been issued.", phone code, then policies `[default, operator]` with TTL 3600 s. Run twice. |
| D3 | Wrong TOTP code | pass | An all-zero code returned 403 `failed to satisfy enforcement ... MFA credentials not supplied or incorrect`; no token. |
| D4 | No token without the code (go/no-go) | pass | After a Dex grant click in a signed-in browser, the probe stopped at "MFA required, no token". In the audit log, none of the 9 callback responses carried a token accessor. Tokens appeared only on `sys/mfa/validate` with a correct code (3 successes, 1 denial for the wrong code). The probe callback has no validate. A human click stands in for automation; the server sees the same request. |
| D5 | Script-started login needs a click | pass | A login started by a script waited at the browser step for over 60 s with no progress until interrupted. |
| D6 | Operator certificate | pass | Principal `root` only, no critical options, extensions `permit-port-forwarding` and `permit-pty`, window 5m30s. Login ran as root on a PTY; a local forward returned an SSH banner; sshd logged the accepted certificate with its key ID. After expiry sshd logged `Certificate invalid: expired` and rejected the certificate, but the overall login still succeeded through fallback to the operator's static key, which DigitalOcean had injected into root's `authorized_keys`. This proves certificate expiry, not that the host refuses access. The cutover must prove the latter (finding 6). |
| D7 | Status certificate | pass | Principal `infra-status`, no extensions, no critical options, 5m30s, same restrictions as C1. Overrides of `critical_options`, `extensions`, `valid_principals`, `ttl` and `key_id` all returned 403. `config/hosts` read 200. `poc/canary`, `lookup-self`, Raft snapshot and `ssh/sign/operator` returned 403. |
| D8 | Touch ID helper (macOS 15.7.9, ad-hoc signed) | pass, one finding | All from an OpenCode-launched shell. T1 release touched: exit 0, value on stdout, no newline. T2a cancel: exit 11, no stdout. T2b unenrolled finger: exit 10, no stdout. T5a confirm approved: exit 0, no stdout. T5b confirm cancelled: exit 11. T6 `security find-generic-password -w` raised a Keychain dialog for `security`; Deny returned exit 128 and no value. T3 locked screen: exit 14 `screen-locked`, no value, no prompt left waiting. T4 is a finding (below). |
| D9 | Reboot and unseal | pass | Reachable over HTTPS and sealed in about 30 s; containers restarted by Docker; Caddy reused its certificate (0 issuances); one Shamir share unsealed; the pre-reboot operator token still resolved; the audit log continued across the reboot. |
| D10 | Snapshot and restore from the kit | pass | See the restore findings. Restored store unsealed with the kit share; same SSH CA key (hosts keep trusting it); the audit device worked on restored data and the log continued from the pre-snapshot records; the existing phone TOTP entry worked (the seed travels in Raft); Caddy reused the restored certificate after the reserved IP moved. |
| D11 | Revoke-all with a live master | pass | New operator and status signing returned 403 at once. The open master kept working, including after its certificate's window ended. |
| D12 | Footprint | pass | See the footprint table. |

## Working configuration

### Dex and the OIDC role

- The Dex GitHub connector carries the numeric GitHub ID as `federated_claims.user_id` when the `federated:id` scope is requested. The connector ID is `federated_claims.connector_id`.
- The OpenBao OIDC role has `user_claim: /federated_claims/user_id` with `user_claim_json_pointer: true`.
- `bound_claims` is keyed by JSON pointer: `/federated_claims/connector_id` and `/federated_claims/user_id`.
- The role requests the `federated:id` scope, carries policy `operator`, and uses TTL 3600 s with a maximum of 28800 s.
- Dex sessions are off, so the approval screen shows on every login (D2, D5).

### Login MFA flow

- OpenBao 2.7.3 supports both flows.
- The live run used two phases. The callback returns `auth.mfa_requirement` and no token. A `POST sys/mfa/validate` with the request ID and `{method_id: [code]}` then returns the token.
- The single-phase `X-Vault-MFA: <method>:<code>` header on the callback also issued a token, in local validation only.
- The CLI should use `sys/mfa/validate`.
- The interactive `bao login` passcode prompt was not exercised.
- The validate endpoint allows 5 consecutive failures (`max_validation_attempts`), then makes the user wait.

### Status role denials

The status policy lets a status token `update` `ssh/sign/status` and `read` `config/hosts`, and nothing else.

- It is refused when the sign request sets `critical_options`, `extensions`, `valid_principals`, `ttl` or `key_id` (403). An empty `critical_options` map is also refused, checked locally.
- It is refused for `poc/canary` (a KV path other than `config/hosts`), `auth/token/lookup-self` (no default policy), `sys/storage/raft/snapshot` and `ssh/sign/operator`.

### Certificates and key IDs

- Certificates are valid for **5m30s**, not 5m. OpenBao back-dates `ValidAfter` by `not_before_duration` (default 30 s).
- Key IDs: `vault-root-<hash>` for a root-signed certificate, `infra-poc-operator-oidc-<id>` for an operator certificate, and `infra-poc-status-token-<name>` for a status certificate.
- The operator principal is `root` only, with `permit-pty` and `permit-port-forwarding`. The status principal is `infra-status`, with no extensions.
- `ssh-keygen -L` printed `invalid key` for line 2 of one certificate file because `jq -r` left a trailing empty line. Cosmetic.

## Findings

1. **T4: an SSH session can raise a Touch ID prompt on the Mac's screen.** `ssh $USER@localhost <helper> release` (password auth, Remote Login on) put a Touch ID prompt on the local screen. The operator dismissed it (exit 11, no value). The helper's no-GUI check did not detect the SSH session. It is fail-safe, because nothing is released without a touch at the sensor, but a remote session can put a prompt in front of the operator. The helper must refuse when the caller's security session lacks graphic access (`SessionGetInfo`, `sessionHasGraphicAccess`, not the console Aqua session). `SSH_CONNECTION` is an extra signal only. Same misuse class as the documented "never approve a prompt you did not start" constraint.
2. **Generate-root break-glass changed in OpenBao 2.6+.** `bao operator generate-root` now uses the authenticated `sys/generate-root-token` API and returns 403 without a token. The unauthenticated legacy `sys/generate-root/*` has been disabled by default since 2.5.3 (405). Recovery from the unseal share alone works like this:
   1. Add a loopback listener with `disable_unauthed_generate_root_endpoints = false`.
   2. Restart OpenBao and re-unseal.
   3. Call legacy `sys/generate-root/attempt` and `update`, then the unauthenticated `sys/decode-token`.
   4. Remove the listener and restart.

   The PoC ran this path. The recovered root token was then revoked by a separate operator token's revoke-all. A recovered root token revoking itself (`auth/token/revoke-self`) was not exercised, and it is the only way to retire it when no operator token exists.
3. **Docker data-root on the volume does not restore.** The PoC put Docker's data-root on the volume. The volume carries container metadata while images and root filesystems live in containerd's store on the droplet's root disk. On a new droplet, compose failed with `No such container` until the restored state directories were moved aside. Production keeps Docker engine state on the root disk and bind-mounts only the service data directories (OpenBao Raft and audit, Dex, Caddy) from the volume.
4. **Revoked tokens come back after a restore.** A token revoked after the snapshot was alive again after the restore. Revoke-all with a fresh operator token (sweep the other accessors, then `sys/leases/revoke-prefix/auth/oidc`) returned 403 for the probe token and the recovered root token, because the sweep covered the root token's accessor. The sweep skips the caller, and the OIDC prefix does not cover a root token. Every restore ends with revoke-all. When the restore had to recover a root token because no authenticator entry was left, the recovered root token revokes itself once recovery is done, and a follow-up request with it must return 403 before 443 reopens.
5. **Open masters outlive revocation.** Revocation stops new signing at once. Certificates already signed live out their 5m30s window, and an open ControlMaster kept working after the window ended. Containment for a master is to kill the sshd session on the host.
6. **Static root keys mask certificate expiry.** The expired certificate was refused (`Certificate invalid: expired`), but ssh fell back to the operator's static key that DigitalOcean injected into root's `authorized_keys`, so the login still succeeded. Removing those static keys at cutover is what makes expiry matter.
7. **An empty snapshot ID silently creates a blank volume.** `doctl compute volume snapshot ... --format ID --no-header` printed nothing, so `volume create --snapshot ""` made a blank volume. The wait loop's `grep -q ""` matched at once and cloud-init formatted the blank volume. It was caught by comparing the restored filesystem UUID and creation time. Look the snapshot ID up by name, refuse an empty ID, and verify the UUID before starting services.
8. **Audit devices cannot be created over the API in 2.7.3** (`unsafe_allow_api_audit_creation` is off). The device is a declarative `audit` stanza in the server config, and the apply only verifies it.
9. **The status token's 90 days need client-side TTLs.** A role's `token_explicit_max_ttl` is enforced but never stamped on the token (lookup shows 0). A non-renewable token created without `ttl` lives only for the 768h default. The CLI sends `ttl` and `explicit_max_ttl` itself, and the server sets `max_lease_ttl` above its 768h default (8760h in the PoC), or OpenBao warns that token creation against the role will fail.
10. **The offline kit also needs the OpenBao-to-Dex client secret.** Login after a restore needs it.
11. **A rebuilt helper strands its Keychain item.** With ad-hoc signing the ACL identity is the cdhash. A different build cannot read, replace or delete the old item (`SecItemDelete` returns -25244 without a dialog). Shown by the helper's ACL test.
12. **"443 closed until init" needs the cloud firewall.** Docker-published ports bypass UFW, and Caddy cannot get a certificate while 443 is closed. The gate is the DigitalOcean firewall plus a compose profile that starts Caddy after init.
13. **Revoke-all by accessor also revokes the root token** and every token the caller can list. `sys/leases/revoke-prefix/auth/oidc` needs sudo and kills the caller, so it goes last.
14. **The GitHub ID reaches sshd logs.** Token display names (`oidc-<id>`) and certificate key IDs contain it, so every host's sshd log carries it.
15. **A TOTP code is single use.** A second login in the same 30 s window with the same code is refused. Scripted retries and tests wait for the next step.
16. **Dex's approval screen shows on every login only while Dex sessions are off.** With sessions on, Dex remembers consent per client and scope. Dex keeps GitHub connector data only when `offline_access` is requested, which the OpenBao role never does.
17. **macOS limits Unix socket paths to 104 bytes.** The per-run 0700 directory for the ControlPath must stay short.
18. **Environment inheritance breaks ssh children.** In the harness, a spawned `ssh -N -L` with the inherited environment never finished authenticating, while the same call with a minimal environment worked at once. The cause was not isolated; the SSH agent variables are the likely suspect. A hermetic child environment is the fix.

### Kit and runbook defects

These sit in the PoC kit, which is not merged. They are recorded so the production scripts do not repeat them.

- Rerunning the apply needed the earlier secrets unset first.
- zsh treats `grep ^X` as an extended glob; source the env file instead.
- The login script returned at the code prompt when its stderr was piped through the redactor. The hidden prompt needs stderr on a TTY.
- Piping the probe URL through the redactor masked the host the operator needed.
- Finding 7 (empty snapshot ID) and finding 18 (environment inheritance) are kit defects too.

## What remains unverified

- Footprint during a Raft snapshot was not sampled on its own.
- The production volume layout (bind-mounted service directories, Docker state on the root disk) was not run. The PoC used Docker's data-root on the volume.
- The Touch ID helper is a prototype. The graphic-access refusal in finding 1 was not built or tested. Only macOS 15.7.9 was used.
- The helper's ACL behaviour on rebuild was shown locally by the kit's ACL test, not against a live Keychain item replaced by a new build.
- `X-Vault-MFA` was exercised only in local validation. The interactive `bao login` prompt was not exercised.
- The lockout after 5 failed MFA attempts was not recorded.
- Dex sessions on, and the Dex datastore's contents with `offline_access` requested, were not inspected live.
- One target droplet served as the host. The VPN box's `ubuntu` login, the other host types' status scripts and a non-root operator principal were not tried.
- Status and snapshot tokens are issued through token roles that set `orphan: true`, `renewable: false` and, for status, `token_explicit_max_ttl: 2160h`. A status token's survival after its issuing operator token is revoked or expires was not exercised.
- A recovered root token revoking itself, with a 403 on the follow-up request, was not exercised.
- The phone-loss path that imports the kit seed into a new authenticator was not rehearsed. The unseal-share recovery in finding 2 was.
- The store host's SSH key was accepted on first use. Production pins it from the provider console.
