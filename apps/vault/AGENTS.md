# Vault Store Deploy Package

The secret store at `vault.fro.bot`: OpenBao (the store), Dex (GitHub sign-in) and Caddy (TLS) in one Docker Compose stack on its own DigitalOcean droplet, with a small attached volume. This unit ships the droplet, the stack, the deploy and the `vault` commands. Store configuration (auth, policies, SSH roles, KV), the backup timer, the sign-in commands and the migration off the repo-root `.env` come in later units of `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md`. The proof of concept that chose this stack, and every pin and layout rule below, is `docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md`.

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Docker stack | `docker-compose.yaml` | OpenBao, Dex, Caddy. Images pinned by tag and index digest. Caddy is in the `edge` profile |
| OpenBao config | `config/openbao.hcl` | Raft, declarative `audit` file device, `max_lease_ttl = "8760h"`, `disable_mlock` |
| Dex config | `config/dex.yaml` | One GitHub connector, one static client (`openbao`), approval screen always on, sessions off |
| Caddy config | `config/Caddyfile` | Serves `/dex/*` and `/v1/*` only; every other path is 404 |
| Provision droplet | `server/provision.ts` | Droplet, volume, cloud firewall, DNS preflight, host hardening, pinned host keys, init; restore mode with `VAULT_RESTORE_UUID` |
| Deploy script | `src/deploy.ts` | Volume check, stack files, compose up, Caddy only after init. Exports the deploy input lists |
| Host validator and layout | `src/host.ts` | `validateVaultHost`, the data directories, uids, names |
| Remote runner | `src/remote.ts` | One multiplexed SSH session, sentinel-checked steps, managed files |
| Stack helpers | `src/stack.ts` | Compose up, store-state probe, volume and data-directory checks |
| Store configuration | `config/policies/*.hcl`, `config/roles/*.json`, `config/hosts.json` | Policies, the OIDC role, the TOTP method, SSH CA roles, token roles, and the host names seeded to `config/hosts` |
| Apply configuration | `src/configure.ts` | Idempotent apply, the TOTP enrolment and the root revocation. Run by `bun packages/cli/src/cli.ts vault configure` |
| Operator inputs manifest | `config/inputs.json` | Names only: each operator input → its store record, readers, requirement and recovery source, plus the keys deliberately skipped. Parsed by `packages/shared/vault/input-manifest.ts`; `src/configure.ts` refuses a manifest the policies disagree with |
| CLI commands | `packages/cli/src/commands/vault/` | `status` (MCP-safe), `unseal`, `deploy`, `configure`, `snapshot-token` and `inputs import|set|status` (CLI-only) |

## STACK AND LAYOUT

- Only the service data directories live on the volume, as bind mounts: OpenBao Raft and audit, Dex, and Caddy's data and config. Docker's own state (data root, images, container metadata) stays on the droplet's root disk. With the data root on the volume, a restore brings back container metadata without the images and compose fails on a new droplet (PoC finding 3). Nothing here may relocate Docker's data root.
- Every bind mount sets `create_host_path: false`, so a missing volume stops a container instead of writing the store to the root disk. The deploy also checks the mount point and a sentinel file before it writes anything.
- OpenBao listens on the host's loopback only (`127.0.0.1:8200`). Operators and provisioning reach it over SSH; Caddy reaches it on the compose network. Dex has no published port.
- Caddy aliases the public name on the compose network, because OpenBao validates Dex's issuer URL from inside it.
- The droplet is `s-1vcpu-1gb` in `nyc1` (the PoC peak was 136 MiB for OpenBao and under 25% of 2 GiB for the whole stack). The volume is 5 GiB.
- Swap and core dumps are off: the host holds unseal material in memory.
- Port 22 is open to all sources, like the gateway and traces droplets, because the GitHub-hosted deploy runner connects from changing addresses. SSH is key-only (`PasswordAuthentication no`, root by key).

## THE 443 GATE

Docker-published ports bypass UFW, so UFW cannot keep 443 closed, and Caddy cannot get a certificate while 443 is closed. The gate is two parts:

1. The cloud firewall (`vault-fw`) admits 22 only until the store is initialised. Provisioning adds 443 after init and reads the rules back to prove it.
2. Caddy is in the compose `edge` profile. Without `--profile edge`, compose starts OpenBao and Dex and nothing public. Provisioning and the deploy start the profile only when the store is initialised.

A store that is initialised while 443 is closed is not trusted: this run did not initialise it, so provisioning changes nothing and stops. The volume holds an initialised store, so it is preserved and inspected, not rebuilt: unseal it over loopback SSH and open 443 deliberately, or rebuild only if you know the volume is disposable. Provisioning advises a rebuild on its own only when this run formatted the volume. A failed or unexpected init is different: the store was empty before it, and the answer is to rebuild.

## PROVISIONING

```bash
bun run provision:vault -- --kit-file ~/offline-kit/vault.env   # or --kit-prompt
```

Run it through the root wrapper, which is `infra run provision:vault` under `--env-file=/dev/null`. The vault's provisioning and its recovery deploy never take their inputs from the store (the store may be what is being rebuilt) and never from `.env`: they take them from the offline kit, by `--kit-file <path>` (a regular file you own, mode 0600, one `NAME=value` per line, only the names the manifest lists for `provision:vault` plus `DIGITALOCEAN_ACCESS_TOKEN`) or by `--kit-prompt` (each value at a hidden prompt). With neither option nothing runs; there is no fallback. The child gets those names, `VAULT_HOST` (the public name, from the environment the vault commands already use) and PATH, HOME, XDG_CONFIG_HOME and SSH_AUTH_SOCK. Prerequisites: `doctl` authenticated, an `fro-bot-vault` SSH key registered with DigitalOcean, `VAULT_DEX_GITHUB_CLIENT_ID`, `VAULT_DEX_GITHUB_CLIENT_SECRET` and `VAULT_OIDC_CLIENT_SECRET` in the kit, and the `vault` GitHub Environment created with a required reviewer and a main-only branch policy before any deploy runs.

Steps:

1. Create the droplet, the volume (proved attached) and the firewall with port 22 only. Every step is safe to repeat.
2. DNS preflight: `VAULT_HOST` must already resolve to the droplet. Create the A record, then run again.
3. Pin the host keys into `.github/known_hosts` (every key type the host offers, as for the other droplets), then stop until the operator confirms the fingerprint of every one against the DigitalOcean console (`for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done`). Everything after runs with `StrictHostKeyChecking=yes`.
4. Harden the host, format and mount the volume by UUID (a format runs only on a device `blkid` reports with no signature at all, and any other `blkid` status stops first), write the sentinel and the data directories, write the stack, stop and remove any running Caddy (and prove no container publishes 443), then start OpenBao and Dex. A rerun therefore takes Caddy down briefly until the end of the run.
5. If the store is uninitialised: prove 443 is closed, run `bao operator init` (one share, threshold one) over loopback SSH, print the share and the root token once to the operator's terminal (stdout when stdin and stdout are both terminals, otherwise `/dev/tty`; with neither, provisioning stops before init), open 443, start Caddy. If anything about init is unexpected (a failed exit, a second share, no root token), 443 stays closed and the answer is to rebuild.

The share and the root token go to the terminal only: never to a log, a file, a redirected stdout or a child process. Do not run provisioning with its output redirected. The store is left sealed.

`VAULT_RESTORE_UUID` (optional, the volume's filesystem UUID from the offline kit) turns provisioning into restore mode. Through `infra run provision:vault` it is the flag `--restore-uuid`; likewise `--data-volume` is `VAULT_DATA_VOLUME`, `--droplet-name` is `VAULT_DROPLET_NAME` and `--firewall-name` is `VAULT_FIREWALL_NAME`. The CLI validates the set with the rules below before it reads the kit or starts the script, and never reads those four names from the shell (`packages/cli/src/lib/vault/restore-selectors.ts`, pinned to `src/inputs.ts` by its test). Run the script directly and they are environment variables, as the rest of this section says. The volume must already exist (it is never created or formatted). Order: the droplet; the volume, which must exist, with no other vault-family volume attached to the droplet (the cloud listing is checked before the attach, because a snapshot clone shares the original's UUID and a droplet that still carries the original could mount it); the firewall, which must show `vault-fw` among those attached with no attached firewall admitting 443 (an empty listing is a refusal; all before any SSH); DNS, host-key confirmation and hardening; then on the host exactly one vault volume device, and the volume ext4 with exactly that UUID, or nothing is mounted. Then a refusal if `/mnt/vault` is mounted from another device, the mount, a check that the device behind `/mnt/vault` resolves (`readlink -f`) to the selected volume's `by-id` device, then the sentinel, sentinel, data directories, stack files, edge removal, OpenBao alone, and the store state: a store that is not initialised is stopped and refused. Dex starts last. It never runs init, never shows a kit, never adds a 443 rule and never starts Caddy; it ends by naming the runbook's next step. A set-but-empty or malformed value stops provisioning before any cloud call, and so does a `VAULT_DATA_VOLUME` other than `vault-data` without `VAULT_RESTORE_UUID`: a non-default volume name only makes sense for a restore. See `docs/runbooks/vault.md`, Restore.

`VAULT_DATA_VOLUME` (optional, default `vault-data`) names the volume provisioning attaches: `vault-data`, or `vault-data-<lower-case words>` for a restore that keeps the original for rollback (it needs `VAULT_RESTORE_UUID` too, and provisioning refuses it without). The name is checked before any cloud call. The filesystem label stays `vault-data`. The volume backup selects the volume of that name family that is attached to the `vault` droplet, so it follows the override. The deploy takes no volume name: it checks the mount point and the sentinel.

`VAULT_DROPLET_NAME` and `VAULT_FIREWALL_NAME` (optional, defaults `vault` and `vault-fw`) turn a restore (`VAULT_RESTORE_UUID`) into a rehearsal beside production: all three names, `VAULT_DATA_VOLUME` included, must then be set to valid non-production values, and the volume must start with the reserved `vault-data-rehearsal-` (an ordinary restore refuses that prefix, and rehearsal mode refuses any other volume), or provisioning refuses before any cloud call, naming the missing one. In rehearsal mode provisioning skips the DNS check, reaches the droplet by the IP `doctl` reports with `ssh -F /dev/null`, and pins its keys in a temporary 0700 `known_hosts` it prints, not `.github/known_hosts`; the checks run on the box by IP and never use `vault.fro.bot`. The volume backup still targets the droplet named `vault`. See `docs/runbooks/vault.md`, Restore, Rehearsal.

Provisioning reads the three Dex and OIDC secrets through the same reader as the deploy (`src/inputs.ts`) before it creates anything, so a value the deploy would refuse stops provisioning first.

After provisioning, commit the updated `.github/known_hosts` and copy it byte-identical to `packages/cli/src/resources/known_hosts`. The vault host did not exist when this unit was written, so neither file carries a vault entry yet, and a CI deploy fails closed until they do.

## DEPLOY FLOW

`bun run apps/vault/src/deploy.ts` (CI: the `Deploy vault` step; local: `infra vault deploy --local`):

1. Validate every input before any SSH argv exists.
2. Verify the volume is mounted and carries the sentinel, and that every data directory has its owner and mode. A missing volume stops the run.
3. Install the Raft snapshot timer: create `/mnt/vault/snapshots` (0700) and `/mnt/vault/marker` (0755), install the rendered `/opt/vault/raft-snapshot` (0700) and `vault-raft-snapshot.{service,timer}` (0644) with their owner and mode enforced, and enable the timer. The marker directory exists before Caddy starts, because Caddy mounts it read-only and a missing source stops it.
4. Write the compose file, the three service configs and the `.env`, each with its bytes, mode and owner (root). A file with the right bytes and the wrong mode or owner is rewritten. The secrets travel over SSH stdin only.
5. `docker compose up -d` for OpenBao and Dex, then read the store state on the loopback.
6. Recreate Dex (and Caddy when it runs) if its config file is newer than the running container. This is read from the host on every run (file mtime against the container's start time), not from what this run wrote, so a retry after a failed run still applies it. An OpenBao config change is not applied: a restart seals the store, so the deploy warns on every run until OpenBao has restarted, and leaves the restart to the operator.
7. Start Caddy only when the store is initialised.
8. Prune unused images (a failure only warns), read the state again, and check the public route answers as OpenBao. Both reads of the state share one guard: a read that fails, or says uninitialised, stops Caddy first, and an uninitialised store after Caddy started fails the deploy.

Compose and prune run under a remote `timeout` (300s and 120s), and the deploy job has `timeout-minutes: 30`, the same as `deploy-dashboard`.

The deploy never initialises the store, never writes store data and never needs the root token. A deploy that restarts OpenBao (an image bump) leaves the store sealed and still succeeds: unsealing needs the operator's share. A sealed store is the expected state after a bump or a reboot.

All SSH calls share one ControlPath socket (the host's UFW limits new connections to 6 per 30 seconds). Each remote probe prints a sentinel; a step needs exit 0 and a recognised sentinel, and anything else fails closed, naming the step and the exit code. The store-state probe prints the `sys/seal-status` body and the deploy classifies it: both `initialized` and `sealed` must be booleans, and sealed or unsealed is claimed only with `initialized: true`.

## REQUIRED SECRETS AND VARIABLES

| Name | Kind | Required | Description |
| --- | --- | --- | --- |
| `VAULT_SSH_KEY` | secret | ✓ (CI) | Ed25519 private key for the droplet. Local deploys may use `SSH_AUTH_SOCK` instead |
| `VAULT_HOST` | secret | ✓ | The store's DNS name, `vault.fro.bot` |
| `VAULT_DEX_GITHUB_CLIENT_ID` | secret | ✓ | Client ID of the GitHub OAuth app Dex signs in with |
| `VAULT_DEX_GITHUB_CLIENT_SECRET` | secret | ✓ | Client secret of that app |
| `VAULT_OIDC_CLIENT_SECRET` | secret | ✓ | The secret OpenBao presents to Dex. Also in the offline kit: login after a restore needs it |

All are scoped to the `vault` GitHub Environment. `DEPLOY_GATE_DISCORD_WEBHOOK` is a repository secret read by the `notify` job. The deploy takes no variables.

`VAULT_DEPLOY_ENABLED` is a repository variable (not a secret, not a deploy input) that gates the `deploy-vault` job in the shared `deploy.yaml` router: only the exact string `true` lets a push or a router dispatch reach the store deploy. Leave it unset until the host is provisioned and initialised; until then a change under `apps/vault` does not deploy. The dedicated `deploy-vault.yaml` has its own `workflow_dispatch` and ignores the variable, so `infra vault deploy` (which dispatches that workflow) and the first deploy after provisioning work before it is set. Set it with `gh variable set VAULT_DEPLOY_ENABLED --body true --repo marcusrbrown/infra` from the operator's terminal. The names are the lists `src/deploy.ts` exports (`VAULT_DEPLOY_SECRETS`, `VAULT_DEPLOY_VARS`); `packages/cli/src/conventions.test.ts` compares them with `.github/workflows/deploy-vault.yaml` and the caller in `deploy.yaml`.

Never passed to the deploy: the root token, the unseal share, a snapshot token and `DIGITALOCEAN_ACCESS_TOKEN`. The GitHub OAuth app's callback URL is `https://<VAULT_HOST>/dex/callback`.

## CLI COMMANDS

| Command | Purpose |
| --- | --- |
| `bunx @marcusrbrown/infra vault status` | Reachability, sealed or unsealed, and whether the audit device writes. Public HTTPS, no token. MCP-exposed |
| `bunx @marcusrbrown/infra vault unseal` | Sends the unseal share over HTTPS. Reads it at a hidden prompt (or stdin with no terminal). CLI-only |
| `bunx @marcusrbrown/infra vault snapshot-token [--address IP]` | Issues the snapshot-only token the host timer reads, installs it over SSH stdin (`/opt/vault/snapshot-token`, root, 0600), proves it on the host, revokes the token it replaces once the install is confirmed, then runs one snapshot (a failed run exits nonzero, with the new token installed). A lost install response is settled by a read-back of the installed accessor; when that fails too, nothing is revoked. 360 days, not renewable. `--address` is the connect address only. CLI-only |
| `bunx @marcusrbrown/infra vault inputs import [--dry-run]` | Writes each manifest input whose recovery is `env-import` from the repo `.env` (read by name, in memory) to its record, create-only: absent field → created, same value → already present, different value → conflict and left alone. Resumable, reads back after a lost response, a second run changes nothing. Names and counts only. Needs the store up and unsealed and the operator session. CLI-only |
| `bunx @marcusrbrown/infra vault inputs recover [--app gateway\|dashboard\|traces] [--dry-run]` | Reads back the inputs only a deploy host or a GitHub variable holds and writes them create-only (same helper and outcomes as `import`; conflict and a required unreadable input exit 1). One Touch ID: the kept operator session signs one operator certificate per host (read-only SSH script: fixed paths, hex output between markers, no redirect, no `/dev`, no write) and then does the store writes. GitHub variables come from `gh variable list --json name,value` under a minimal environment. The source table (host paths, `.env` renames, the `$$` and base64 transforms) is `packages/cli/src/commands/vault/recover-sources.ts`; the manifest names the record and the recovery (`host-file`, `github-variable`). Never prints a value. CLI-only |
| `bunx @marcusrbrown/infra vault inputs set <NAME>` | One value at a hidden prompt, one version-checked write (`cas` = the version just read) that keeps the record's other fields; creates a missing record. Refuses the vault's own inputs, CI-only ones and `vault configure`-owned host names. CLI-only |
| `bunx @marcusrbrown/infra vault inputs unset <NAME>…` | Removes the named inputs' fields: each record is read once, only those fields are dropped and the rest written back with `cas` = the version read, every other field byte-exact (non-strings too). A lost reply is read back, then retried only with the original version; a record that moved is a `conflict` naming the record and fields. The four gateway VAPID inputs go all four or none; a field already absent is reported. A record left with no field is kept with an empty data map (checked on OpenBao 2.7.3; the operator policy cannot delete). CLI-only |
| `bunx @marcusrbrown/infra vault inputs status [--json]` | Present/missing by record, required ones named with their recovery source. CLI-only |
| `bunx @marcusrbrown/infra vault deploy` | Triggers the Deploy Vault workflow (default) or runs `src/deploy.ts` with `--local --kit-file <path>` (or `--kit-prompt`): the local form takes its inputs from the offline kit, never the store or `.env`. CLI-only |
| `bun packages/cli/src/cli.ts vault configure --root` | **Checkout only** (the published package does not ship `apps/vault`; elsewhere it fails with "vault configure runs from a marcusrbrown/infra checkout"). First run: reads the init root token at a hidden prompt, applies `config/`, enrols the operator's TOTP (seed shown once, terminal only). It does NOT revoke the root token. Later runs take the operator session (`infra login`, Touch ID on each run). CLI-only |
| `… vault configure --revoke-root` | Reads the root token at a hidden prompt, revokes it (`revoke-self`) and confirms a 403. Does nothing else. Run it once `infra login` works with the TOTP code. CLI-only |
| `… vault configure --root --reenrol` | Destroys the operator's TOTP secret (`admin-destroy`), generates a new one and shows the seed once. For a first run whose seed never arrived. CLI-only |

`VAULT_HOST` overrides the default name for `status` and `unseal`. There is no `vault logs`: break-glass SSH to the vault host uses the kit key.

## ANTI-PATTERNS

- **Never relocate Docker's data root onto the volume**, and never bind-mount anything else from it. The one addition to the service data directories is the marker directory, mounted read-only into Caddy. A restore needs the engine state on the root disk.
- **Never open 443 or start Caddy before init**, and never trust a store this run did not initialise. Rebuild instead.
- **Never write a share, a root token or a `.env` value to a log, a file or argv.** The kit text goes to the operator's terminal only. Secrets go over SSH stdin.
- **Never pass the root token, the unseal share, a snapshot token or the account-wide DigitalOcean token to the deploy.**
- **Never restart OpenBao from the deploy to apply a config change.** A restart seals the store; the operator restarts it and unseals.
- **Never skip `validateVaultHost`.** It rejects `-`-prefixed values, which ssh would read as options (`-oProxyCommand=`), and anything outside lower-case DNS characters. An IP address is refused too: Caddy needs a name for the certificate and Dex needs one in its issuer URL.
- **Never turn on Dex sessions or `skipApprovalScreen`.** With sessions on, Dex remembers consent and stops showing the approval screen, which is the click a script-started login cannot give.
- **Never write a record blind.** A record is created with `cas: 0` or changed with the version just read; the operator policy has create, read and update on the declared records and never delete. `inputs import` never replaces a value (`conflict` is reported and left), and a rotation is `inputs set`.
- **Never put an address in `config/hosts` or the VPN address anywhere but `vpn/address`.** The CLI refuses both before any request, and `vpn/address` is the one non-hosts record the status policy reads.
- **Never resolve a vault input from the store.** `VAULT_SSH_KEY`, the Dex values and `VAULT_OIDC_CLIENT_SECRET` are offline-kit only: a store that is down must never be needed to bring the store up. The manifest and its parser enforce it.
- **Never print a value from `vault inputs`.** Reports are names, counts and the manifest's own words; the tests plant decoy values and assert none reaches output.
- **Never resolve the vault's own inputs from the store, `.env` or `process.env`.** `provision:vault` and `vault deploy --local` take them from the offline kit (`--kit-file` or `--kit-prompt`) and refuse to run without one; the tests run them with a decoy `.env`, a forbidden fetch and no session store, and assert none was touched.
- **Never use `ssh-keyscan` in CI.** Host keys are pinned in `.github/known_hosts` at provision time.
- **Never run `docker compose down -v` or delete anything under `/mnt/vault`.** That is the store.

## STORE CONFIGURATION

`vault configure` runs `src/configure.ts` as a child with `--env-file=/dev/null`, the token on stdin and only `VAULT_HOST` and `VAULT_OIDC_CLIENT_SECRET` in its environment. The apply reads each item and writes it only when it differs from the declared one, so a second run on a converged store makes no writes.

- **Checkout only.** The script and `config/` are not in the published package, so run it as `bun --env-file=/dev/null packages/cli/src/cli.ts vault configure …` from a `marcusrbrown/infra` checkout. From anywhere else it fails before any prompt with that instruction.
- **First run** (`--root`): needs a terminal, the init root token, and `VAULT_OIDC_CLIENT_SECRET` (the value `vault deploy` wrote to the host). It mounts and writes policies, then the login MFA (the TOTP method and its enforcement on the OIDC mount, read back), and only then the OIDC client and role, so no operator login can exist before MFA is in force. Then the SSH CA and roles, the token roles and `config/hosts`; then it creates the operator entity and alias, enrols the TOTP and shows the seed once. **It does not revoke the root token** and ends by saying so. If MFA enforcement cannot be verified the run stops before any OIDC role write.
- **Revoking the root token** (`--revoke-root`) is its own step, taken once `infra login` works with the TOTP code. It reads the token at the hidden prompt and looks it up. A **200 for a root token** revokes it (`revoke-self`) and requires a 403 on a follow-up request with the same token: only that 403 prints "revoked". A **403 on the first lookup proves nothing about the real token**, because a mistyped token of the right shape gets the same answer while the root token stays live: it prints "the supplied token was rejected (HTTP 403); no revoke was sent. If it is the root token from the offline kit, it is already revoked; if you may have mistyped it, run this again.", sends no revoke and exits **4** (distinct from 1, a refusal, and 3, an unknown state). The CLI process returns the script's code for these outcomes (0, 1, 3, 4); a signal or any other exit of the script during `--revoke-root` returns 3, and every other failure returns 1. A valid token that is not root is refused (exit 1). Anything else is an UNKNOWN state (exit 3) that says to run it again: `bun packages/cli/src/cli.ts vault configure --revoke-root`, which either completes the revoke or reports that the supplied token was rejected. The script prints its own line for each outcome and the CLI adds nothing about the token's state, so it never says "still valid" on its own. **No message tells the operator to put a token on a command line** (no `curl` with a token header, no token variable), and **every hint names the checkout command** `bun packages/cli/src/cli.ts vault configure …`, never `infra vault configure`, which would run the published CLI and fail.
- **Re-enrolling** (`--root --reenrol`): `admin-destroy` (a 204 whether or not a secret existed), then `admin-generate`, and the seed shows once. A first run whose generate answer was lost leaves a secret nobody has: the next root run says "already enrolled; if you never received the seed, run --reenrol" and does not revoke.
- **Error text**: for the OIDC client config, the TOTP generate and destroy and `revoke-self`, an error names the method, path, status and a vetted hint, and never the server's own text. Every other request keeps it.
- **OIDC client secret**: OpenBao cannot read it back, so `VAULT_OIDC_CLIENT_SECRET` is needed only to write the OIDC client config: the first run (`--root`) and `--rotate-oidc-secret`, both of which stop before any token prompt without it. A later operator run needs no secret. It compares every non-secret field of the config (issuer URL, client ID, default role, and the trust settings: CA bundle, JWKS URL and keys, bound issuer, response mode, provider config) and writes nothing when they match. If one has drifted, the repair is a whole-document write that includes the secret, so the run stops, before any write at all, with "Rerun with VAULT_OIDC_CLIENT_SECRET set". A blank secret counts as no secret and is never written.
- **`config/hosts`**: the keys in `config/hosts.json` are authoritative; keys the operator added (`BROKER_HOST`, imported from `.env`) are kept. Names only: the validator refuses an address. The VPN address is not here: it lives in `vpn/address`, which the status policy can read and `config/hosts.json` can never carry.
- **Operator inputs**: `config/inputs.json` is the one list of what an operator command reads and where it lives. A parity test (`packages/cli/src/commands/vault/inputs-manifest.test.ts`) compares it with each app's exported input list and the names each command's source reads, so a new input fails CI until it is classified or skipped by name. `resolveCommandInputs` (`packages/cli/src/lib/vault/resolve-inputs.ts`) reads the records a command declares through one session, for the commands that resolve from the store; it returns the declared names and reports the missing ones by name, never a value.
- **Service tokens** (`mcp-discord`): a token role with its own policy (`config/policies/mcp-discord.hcl`, `config/roles/token-mcp-discord.json`: orphan, non-renewable, no default policy, 2160h) that reads exactly one record, `mcp/discord`, which holds the dedicated Discord MCP credential. The manifest names it as `service:mcp-discord` on that record, and `checkManifestAgainstPolicies` checks the service policy both ways: it must grant `read` and nothing more on every record that names the service, and no other path at all. The operator policy gains `auth/token/create/mcp-discord`, `auth/token/roles/mcp-discord`, `sys/policies/acl/mcp-discord` and the record. `infra mcp-launch discord` is the only consumer; `revoke-all` ends the token with every other accessor.
- **Audit**: the device is declared in `config/openbao.hcl`; the apply only verifies it and stops before any write when it is missing.
- **The operator policy has no path to TOTP enrolment, mount creation or the SSH CA key.** Those stay with the root token. It can rewrite its own policy, so this stops a mistake and leaves an audit record; it does not stop a holder of a live operator token (see the note at the top of `config/policies/operator.hcl`). It reads secrets under per-app paths, and creates and updates the records `config/inputs.json` declares, by exact path (each block repeats `read`, because an exact path replaces the app glob's capabilities in OpenBao). `src/configure.ts` refuses to apply when the manifest and the policies disagree in either direction, and `config/configuration.test.ts` pins the same.
- **Critical options**: an EMPTY `allowed_critical_options` means "any option" in OpenBao 2.7.3 (a real store signed a `force-command` request for the operator role). Both SSH roles allow `source-address` only, which can only narrow a certificate. The status policy denies the parameter outright.
- **The TOTP label**: the account name in the enrolment URI is the operator entity's ID, not "operator" (`infra:<uuid>` in the authenticator).
- **Already enrolled**: OpenBao answers a second enrolment with HTTP 200, no data and a warning, not an error. The apply treats exactly that as "already enrolled".
- **Every writable field is declared.** `config/roles/*.json` list the complete field set of the SSH roles, the token roles and the OIDC role, with explicit safe values (empty globs and lists), and the apply compares all of them. A role that reads back a field neither declared nor in `ROLE_IGNORED_FIELDS` (`name`, and the deprecated `explicit_max_ttl` and `period` mirrors on a token role) is refused, not skipped. If OpenBao adds a field, declare it with a safe value.
- **Tests**:
  - `config/configuration.test.ts` pins the checked-in files.
  - `src/configure.test.ts` runs the apply against a stateful stand-in, `src/__fixtures__/fake-openbao.ts`, which is built on real recordings.
  - `src/configure.replay.test.ts` replays the apply against `src/__fixtures__/openbao/*.json`, answers a real OpenBao 2.7.3 gave. `fake-openbao.test.ts` holds the stand-in to the same recordings. Record again with `record-openbao.ts` (its header says how) when `config/` changes or the OpenBao pin moves.
  - `src/configure.integration.test.ts` runs against a local store from `src/__fixtures__/local-store.ts` (needs Docker) and skips otherwise.
  - `packages/cli/src/commands/vault/inputs.integration.test.ts` runs the record write API (`cas: 0`, version-checked update, lost response, the operator's create/read/update with no delete on each declared record, the status token's two reads) and `vault inputs` against the same local store, and cleans up the records it made, so it runs beside the configure suite in either order. `packages/cli/src/lib/vault/__fixtures__/openbao/kv-cas.json` is what a real 2.7.3 answered to those calls (`record-kv.ts` records it); `kv.test.ts` holds the KV stand-in the unit tests use to it.
