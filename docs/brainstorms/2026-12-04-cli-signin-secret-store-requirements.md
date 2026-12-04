---
date: 2026-12-04
topic: cli-signin-secret-store
---

# CLI sign-in and secret store

## Summary

`infra login` signs the operator in from a Mac, through the browser with his GitHub identity, to a self-hosted OpenBao store. Status checks by the operator, local agents and `infra mcp` use a read-only status token. Every other command needs the operator's session plus Touch ID, fetches only the secrets it names, and uses short-lived SSH certificates instead of stored keys. A throwaway proof of concept must pass before any real secret moves.

---

## Problem Frame

Every credential the operator uses sits in one repo-root `.env`: 78 keys, of which about 56 also exist as GitHub Actions secrets. Bun loads that file into every Bun process started from the repo, including the `infra mcp` server OpenCode launches, delegated subagent lanes and nested deploy scripts. That has already caused real incidents: a lane's local check posted to a live Discord webhook, and a local dashboard deploy passed every unrelated token to its child process.

The CLI only works from a checkout that holds this file. Seven host SSH private keys give full shell access, even to commands that only read status. Agents run as the operator's macOS user, so anything the operator's shell can reach, an agent can reach too. Nothing can be revoked centrally: a lost laptop or a compromised agent session means rotating every upstream credential by hand.

---

## Actors

- A1. Operator: signs in, runs `infra` commands, approves privileged commands with Touch ID, and revokes access.
- A2. Local agents: OpenCode sessions, subagent lanes and the `infra mcp` server, running as the operator's macOS user.
- A3. Secret store: the self-hosted OpenBao instance that authenticates sessions, holds secrets, signs SSH certificates and records reads.
- A4. GitHub: the identity the operator signs in with.

---

## Key Flows

- F1. Sign in
  - **Trigger:** The operator runs `infra login`.
  - **Actors:** A1, A3, A4
  - **Steps:** The CLI opens a browser. The operator signs in with GitHub interactively. The store checks the GitHub user ID and issues a session, which the CLI keeps in the Keychain.
  - **Outcome:** This Mac holds an operator session until it expires or is revoked.
  - **Covered by:** R3, R4, R5

- F2. Status check
  - **Trigger:** The operator or an agent runs a status command, directly or through an `infra mcp` tool.
  - **Actors:** A1 or A2, A3
  - **Steps:** The CLI uses the status token. The store issues a status-only SSH certificate where a host is involved. The command returns status, never secret values.
  - **Outcome:** Status works without a prompt, and nothing beyond status is possible with that token.
  - **Covered by:** R9, R10, R11, R14

- F3. Privileged command
  - **Trigger:** The operator runs anything beyond status, such as a deploy or a key rotation.
  - **Actors:** A1, A3
  - **Steps:** The CLI asks for Touch ID. It then uses the operator session to fetch only the secrets the command names, plus an SSH certificate if it connects to a host. The values are gone when the command exits.
  - **Outcome:** The command runs, and no secret is written to disk. If the same command starts from an agent shell, the prompt appears and the operator can deny it.
  - **Covered by:** R8, R9, R12, R13

- F4. Revoke
  - **Trigger:** A lost device, a suspected compromise, or routine logout.
  - **Actors:** A1, A3
  - **Steps:** The operator logs out one device, revokes one status token, or revokes everything. After a compromise, the audit log shows which secrets the affected session or token read.
  - **Outcome:** Future reads with the revoked sessions or tokens fail. The operator rotates only the upstream secrets that were read.
  - **Covered by:** R6, R15, R17

- F5. Store outage
  - **Trigger:** The store is down or sealed.
  - **Actors:** A1
  - **Steps:** The operator takes the offline break-glass kit and uses it to reach the store host and repair, unseal or restore it.
  - **Outcome:** The store is back without depending on itself.
  - **Covered by:** R16, R18

---

## Requirements

**Proof-of-concept gate**
- R1. A throwaway proof of concept on a disposable droplet passes these checks before any real secret moves:
  - the store fits the target droplet size with headroom;
  - interactive GitHub sign-in in the browser, bound to the operator's GitHub user ID, works with nothing beyond the store's own droplet and compose stack. An OIDC broker such as Dex in that stack is allowed. A path that accepts a token already on disk fails this check;
  - a short-lived SSH certificate logs in to a host;
  - a status certificate runs a representative status command, and a non-status command is refused;
  - a privileged command started from an agent shell shows a Touch ID prompt and fails when the prompt is denied;
  - the store comes back after a reboot, unsealed manually or automatically;
  - a snapshot restores onto a fresh host.
- R2. If OpenBao fails the sign-in check, self-hosted Infisical becomes the candidate and must pass the same checks. If Infisical fails any check, or OpenBao fails a different one, the decision returns to the operator.

**Sign-in and session**
- R3. `infra login` opens an interactive browser sign-in bound to the operator's GitHub user ID. Only `infra login` opens the browser.
- R4. The operator session is short-lived, and renewing it takes one browser step.
- R5. The operator session lives in the macOS Keychain, never in a repo file or a plain dotfile.
- R6. `infra logout` revokes this device's session. Status tokens can be listed and revoked one at a time. A revoke-all command ends every session and token at once.
- R7. `infra` works from any directory with no `.env`. Commands that need no repo files also need no repo checkout.

**Access tiers**
- R8. Every command beyond read-only status needs Touch ID when it runs, before it uses the operator session. A process cannot use the session without the operator present.
- R9. Agents and `infra mcp` never use the operator session.
- R10. A read-only status token, with no prompt, serves status commands for the operator, agents and `infra mcp`.
- R11. The status SSH certificate can run only the read-only status commands on a host.

**Per-command secrets**
- R12. Each command fetches only the secrets it declares, at run time. Values stay in memory or go to a single child process by name, and nothing is written to disk.
- R13. SSH access to every host `infra` connects to uses short-lived certificates issued per command. This covers the DigitalOcean droplets and the Lightsail VPN box. The KeeWeb Mail-in-a-Box host keeps its scoped deploy user.
- R14. If no valid session or token exists, a command that needs one stops and tells the operator to run `infra login`. Commands that need neither still run. No MCP tool returns a secret value.

**Store and recovery**
- R15. The store records which secret each session and token read, and never logs a value.
- R16. The store runs as self-hosted OpenBao on its own droplet. `infra status` reports its health, and scheduled snapshots are kept off the host.
- R17. After a compromise, the operator can list the secrets a given session or token read.
- R18. The break-glass kit exists only as an offline encrypted copy, never readable by `infra` or agents. It holds the store host's SSH key, the DigitalOcean token and the unseal material. A runbook covers repairing and restoring the store using only the kit.

**Migration**
- R19. Provision and local deploy scripts fetch their declared secrets from the store the same way commands do.
- R20. Daily-use, provision-only and `--local` deploy secrets all move into the store, and the six keys nothing reads are dropped. The repo `.env` and `.env.bak` are deleted once every command and script works without them.
- R21. GitHub Actions secrets and variables stay as they are in v1.

---

## Acceptance Examples

- AE1. **Covers R14.** Given no valid session or token, when the operator runs `infra vpn status`, the command stops before any network call and says to run `infra login`. `infra keeweb open` still works.
- AE2. **Covers R4, R14.** Given an expired operator session, when the operator runs `infra cliproxy keys list`, the command says the session expired and points to `infra login`. No stale value is used.
- AE3. **Covers R6.** Given two signed-in Macs and one status token, when the operator runs revoke-all, the next read from either Mac and from `infra mcp` fails.
- AE4. **Covers R8, R9, R10, R11.** Given an agent calls the gateway status tool, it receives service states with no prompt. When the agent runs `infra gateway deploy` in a shell, a Touch ID prompt appears, and the deploy fails when the operator denies it.
- AE5. **Covers R2.** Given OpenBao fails the sign-in check, Infisical is tried against the same checks. If Infisical fails the agent-restriction check, the work stops and the decision returns to the operator.
- AE6. **Covers R15, R17.** Given a status token is revoked after suspicious use, the operator lists what it read and sees only status paths. No secret needs rotating.

---

## Success Criteria

- The operator runs any daily `infra` command from any directory on a Mac after one browser sign-in, with no `.env` on disk.
- Status checks need no prompt. Every privileged command shows a Touch ID prompt, including one an agent starts.
- One revoke-all cuts off every session and token. SSH access expires on its own within minutes.
- After a compromise, the audit log narrows the rotation to the secrets actually read.
- The store can be repaired or restored from the offline kit alone, and this is rehearsed once.
- A planner can sequence the proof of concept, store deployment, CLI changes and migration without inventing behavior or scope.

---

## Scope Boundaries

- GitHub Actions and gateway or Fro Bot workspaces reading from the store are a later phase.
- Headless Linux, SSH-session or device-code sign-in is a later phase.
- Short-lived upstream credentials, beyond SSH certificates, are later work. Examples are dynamic DigitalOcean or AWS credentials.
- Rotating every upstream secret during migration is not required. Secrets move as they are unless planning finds a reason to rotate one.
- The broker is not extended. It keeps its single job of minting CLIProxyAPI keys for the harness workflow.
- The KeeWeb Mail-in-a-Box host is not moved to certificate-based SSH.

---

## Key Decisions

- OpenBao over Infisical, managed services or Keychain-only: it is the only option that narrows what agents can do, through free path policies and SSH certificates, rather than relocating the same 78 long-lived secrets. The cost is operating and unsealing a vault.
- Central sign-in and revocation stay in scope, even though a vault isn't needed to fix the two incidents. Stopping nested scripts from loading `.env` is a separate quick fix that ships first.
- Two access tiers instead of a single agent token: agents run as the operator's user, so a separate token alone cannot stop them using the operator session. A user-presence prompt on every privileged command is the boundary.
- Sign-in must be interactive every time: exchanging a token already on disk would let any process running as the operator mint a session. OpenBao has no browser GitHub flow of its own, so Dex runs in the store's compose stack as its OIDC broker. That adds a component to the store's failure domain, not a second host.
- "Sign in, run anywhere" ships before other workloads read from the store. Machine identities for Actions and the gateway build on the same store later.
- No custom auth service: the broker's earlier App-token expansion is recorded as superseded in `docs/plans/2026-07-04-001-feat-broker-github-app-token-plan.md`. Agent storage, recorded as completed in `docs/plans/2026-08-01-001-feat-agent-s3-durable-storage-plan.md`, chose native OIDC over the broker. Building a sign-in service ourselves is security-sensitive work an existing store already covers.

---

## Dependencies / Assumptions

- Signing in depends on GitHub and the store being reachable. Repairing the store depends only on the offline kit.
- Revoking a session stops future reads but does not invalidate upstream secrets already read. After a compromise those still need rotating; SSH certificates are the exception.
- Hosts must trust the store's SSH certificate authority, which changes how each host's SSH access is provisioned.
- About 56 values live both in the store and in GitHub Actions until the later phase.

---

## Outstanding Questions

### Deferred to Planning

- [Affects R1, R18][Technical] Unseal model: manual Shamir unseal with keys in the offline kit, or an auto-unseal option that fits a single droplet.
- [Affects R4, R10][Technical] Operator-session and status-token lifetimes.
- [Affects R9, R10][Technical] How `infra mcp`, launched by OpenCode, gets the status token without an interactive step.
- [Affects R16][Technical] Droplet size, snapshot destination, and how the store is monitored and alerted.
- [Affects R11][Technical] How the status-only principal is enforced on each host type.

---

## Sources / Research

- OpenBao authentication, tokens, seal and SSH: https://openbao.org/docs/auth/jwt/, https://openbao.org/docs/concepts/seal/, https://openbao.org/docs/concepts/tokens/
- OpenBao GitHub auth plugin status: https://github.com/openbao/openbao-plugins/issues/57
- Infisical GitHub SSO and resource requirements: https://infisical.com/docs/documentation/platform/sso/github, https://infisical.com/docs/self-hosting/deployment-options/docker-compose
- MCP authorization (stdio servers take credentials from the environment): https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
- Hermetic child environments: `docs/solutions/best-practices/dedicated-hermetic-aws-child-env-for-cli-subprocess-2026-08-03.md`
- Same-user processes can read each other's credentials: `docs/solutions/integration-issues/fro-bot-storage-egress-allowlist-false-outage-2026-08-03.md`
- Broker lifecycle lessons: `docs/solutions/integration-issues/broker-credential-lifecycle-restart-races-2026-07-02.md`
