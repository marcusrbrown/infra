# PROJECT KNOWLEDGE BASE

## OVERVIEW

Bun workspace monorepo for personal infrastructure — KeeWeb deploy automation, CLIProxyAPI (Claude OAuth, Codex OAuth, and OpenCode Go proxy) management, Fro Bot gateway and operator dashboard deployment, Umami analytics, WireGuard VPN egress box, OIDC credential broker, a self-hosted trace collection stack, a secret store (OpenBao with Dex GitHub sign-in), and operational CLI with MCP bridge. Deploys to `box.heatvision.co` (KeeWeb), `cliproxy.fro.bot` (CLIProxyAPI on DigitalOcean), `gateway.fro.bot` (Fro Bot gateway on DigitalOcean), `dashboard.fro.bot` (operator dashboard on DigitalOcean), `metrics.fro.bot` (Umami analytics on DigitalOcean), `broker.fro.bot` (credential broker on DigitalOcean), a static IP on AWS Lightsail `eu-west-1` (WireGuard VPN), and `traces.fro.bot` (trace collection on DigitalOcean; ingest open), and `vault.fro.bot` (secret store on DigitalOcean).

## STRUCTURE

```text
├── apps/keeweb/        KeeWeb deploy package (see apps/keeweb/AGENTS.md)
├── apps/cliproxy/      CLIProxyAPI deploy package (see apps/cliproxy/AGENTS.md)
├── apps/gateway/       Fro Bot gateway deploy package (see apps/gateway/AGENTS.md)
├── apps/dashboard/     Fro Bot operator dashboard deploy package (see apps/dashboard/AGENTS.md)
├── apps/umami/         Umami analytics deploy package (see apps/umami/AGENTS.md)
├── apps/vpn/           WireGuard VPN egress box (see apps/vpn/AGENTS.md)
├── apps/broker/        OIDC credential broker (see apps/broker/AGENTS.md)
├── apps/traces/        Trace collection stack, ingest open (see apps/traces/AGENTS.md)
├── apps/vault/         Secret store: OpenBao, Dex and Caddy (see apps/vault/AGENTS.md)
├── apps/agent/         Operator-run AWS S3 durable-storage provisioner (see apps/agent/AGENTS.md)
├── apps/docs/          Public docs site, not deployable (see apps/docs/AGENTS.md)
├── packages/cli/       @marcusrbrown/infra CLI (see packages/cli/AGENTS.md)
├── packages/shared/    Shared provisioning helpers (see packages/shared/AGENTS.md)
├── docs/               Ideation, brainstorms, plans, solutions, and operator runbooks
├── .changeset/         Changesets config for versioning
├── .agents/skills/     Agent skills (goke, archify, etc.) — load before working with that domain
├── .github/            Workflows, pinned host keys, Renovate, Copilot instructions
├── .opencode/          OpenCode slash commands
├── .slim/              Local dependency-source index used by Slim
└── patches/            Bun dependency patches applied at install time
```

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Add new app | `apps/<name>/` | Copy keeweb structure, add to workspace; for a deployable app, add it to the daily report's Deploy Pipeline Health list in `.github/workflows/fro-bot.yaml` |
| Add CLI command | `packages/cli/src/commands/` | goke command module, register in cli.ts |
| Check deploy health | `bunx @marcusrbrown/infra keeweb status` | HTTP, last deploy, content hash |
| Trigger deploy | `bunx @marcusrbrown/infra keeweb deploy` | Remote (default) or `--local` |
| Open KeeWeb | `bunx @marcusrbrown/infra keeweb open` | Opens in browser, fire-and-forget |
| Check proxy health | `bunx @marcusrbrown/infra cliproxy status` | HTTP, usage stats, version |
| List proxy models | `bunx @marcusrbrown/infra cliproxy models [provider]` | Models at /v1/models; filter to `anthropic`, `openai` or `opencode-go` |
| Manage proxy | `bunx @marcusrbrown/infra cliproxy config | keys | login` | Management API |
| Trigger proxy deploy | `bunx @marcusrbrown/infra cliproxy deploy` | Remote (default) or `--local` |
| Open proxy TUI | `bunx @marcusrbrown/infra cliproxy open` | SSH + interactive TUI |
| Onboard repo | `bunx @marcusrbrown/infra cliproxy setup` | Interactive wizard with @clack/prompts |
| Check gateway health | `bunx @marcusrbrown/infra gateway status` | SSH, docker compose ps, service states, workspace memory; `--json` for machine output |
| Trigger gateway deploy | `bunx @marcusrbrown/infra gateway deploy` | Remote (default) or `--local` |
| Gateway operator docs | `apps/gateway/AGENTS.md` | Deploy flow, provisioning, CA restore, anti-patterns |
| Check dashboard health | `bunx @marcusrbrown/infra dashboard status` | SSH, docker compose ps, service states |
| Trigger dashboard deploy | `bunx @marcusrbrown/infra dashboard deploy` | Remote (default) or `--local` |
| Dashboard operator docs | `apps/dashboard/AGENTS.md` | Deploy flow, provisioning, image digest verification, anti-patterns |
| Operator surface acceptance | `docs/runbooks/operator-surface-acceptance-automated.md` | Agent-run acceptance via agent-browser after every paired gateway + dashboard contract upgrade; `operator-surface-acceptance.md` is the full manual checklist. Gateway release gates run on every new upstream ref with no Discord action; the Discord checks form a separate pass that runs only when triggered |
| Check umami health | `bunx @marcusrbrown/infra umami status` | SSH, docker compose ps, service states |
| Trigger umami deploy | `bunx @marcusrbrown/infra umami deploy` | Remote (default) or `--local` |
| Umami operator docs | `apps/umami/AGENTS.md` | Deploy flow, admin rotation, DB-password runbook, privacy baseline |
| Check VPN health | `bunx @marcusrbrown/infra vpn status` | SSH, wg show wg0, interface state + server pubkey + peer count. The half-hourly snapshot also TCP-probes the SSH port (`VPN_PROBE_HOST`) for the public status page |
| Trigger VPN deploy | `bunx @marcusrbrown/infra vpn deploy` | Remote (default) or `--local`. `--force-server-key` rotates server key (invalidates all client configs). |
| Manage VPN peers | `bunx @marcusrbrown/infra vpn client add\|list\|remove` | CLI-only; add/remove sync the roster, then run `vpn deploy` to apply |
| VPN operator docs | `apps/vpn/AGENTS.md` | Deploy flow, provisioning, server-key invariants, anti-patterns |
| VPN runbook | `docs/runbooks/vpn-egress-box.md` | Bootstrap ordering, reprovision recovery, client onboarding, old-EC2 teardown |
| Check broker health | `bunx @marcusrbrown/infra broker status` | HTTP reachability via /healthz |
| Trigger broker deploy | `bunx @marcusrbrown/infra broker deploy` | Remote (default) or `--local` |
| Broker operator docs | `apps/broker/AGENTS.md` | Deploy flow, mint/revoke lifecycle, sweeper, key-rotation, anti-patterns |
| Check trace stack health | `bunx @marcusrbrown/infra traces status` | SSH, compose service states, health reporter verdict; `--json` for machine output |
| Trigger traces deploy | `bunx @marcusrbrown/infra traces deploy` | Remote (default) or `--local`; the workflow builds the collector image first and needs the `traces` Environment |
| Hold or open trace ingest | `bunx @marcusrbrown/infra traces ingest hold\|open\|status` | `hold` closes the public ingest route at once; `open` refuses unless the health verdict passes |
| Manage trace sender tokens | `bunx @marcusrbrown/infra traces sender add\|list\|revoke` | Tokens live on the host and at the senders only; `list` never prints a token |
| Manage trace reader tokens | `bunx @marcusrbrown/infra traces reader add\|list\|revoke` | Agent read access at `/agent/langfuse/*` and `/agent/grafana/*`; `add` delivers the token once (`--repo OWNER/REPO` for an Actions secret, otherwise a 0600 file); `revoke --all` is the kill switch; `list` never prints a token |
| Manage trace reader backend credentials | `bunx @marcusrbrown/infra traces reader backend langfuse\|grafana\|status` | Install or rotate the Langfuse Viewer key (pasted at a hidden prompt) and the Grafana service-account token (made on the host); run both before any reader token is issued, and after a restore |
| Open Langfuse and Grafana | `bunx @marcusrbrown/infra traces open` | SSH tunnel to loopback-only UIs; neither has a hostname |
| Trace privacy page | `apps/docs/src/content/docs/trace-privacy.md` | Must be published before any sender or reader token is issued |
| Traces operator docs | `apps/traces/AGENTS.md` | Stack layout, networks, ingest states, deploy flow |
| Traces runbook | `docs/runbooks/trace-collection.md` | Health and alerts (Grafana-managed rules over Prometheus, silencing), deploy gates, ingest hold/open, sender tokens, Topics (summary, naming and embedding connections, costs, disable), backups, restore, rebuild; the target of the `traces-unhealthy` and `traces-backup-failure` issues |
| Check store health | `bunx @marcusrbrown/infra vault status` | Public HTTPS, no token: reachable, sealed or unsealed, audit writable, and the age of the last Raft snapshot from the public marker (also while sealed); `--json` for machine output |
| Trigger store deploy | `bunx @marcusrbrown/infra vault deploy` | Remote (default) or `--local`; never initialises the store and never needs the root token |
| Unseal the store | `bunx @marcusrbrown/infra vault unseal` | Takes the share at a hidden prompt and sends it over HTTPS only; CLI-only, never over MCP |
| Install the host snapshot token | `bunx @marcusrbrown/infra vault snapshot-token [--address IP]` | Issues the snapshot-only token, installs it on the vault host over SSH stdin (root, 0600), proves it there, revokes the token it replaces once the install is confirmed, then runs one snapshot (a failed run exits nonzero); CLI-only, 360 days, reissue after every restore or revoke-all |
| Put operator inputs in the store | `bunx @marcusrbrown/infra vault inputs import [--dry-run] \| set <NAME> [--stdin] \| unset <NAME>… \| status` | `import` writes the manifest's inputs (`apps/vault/config/inputs.json`, names only) from the repo `.env` create-only and resumable, and reports created / already present / conflict / absent / skipped by name; `set` takes one value at a hidden prompt and writes it version-checked, keeping the record's other fields (rotation; `--stdin` stores a piped PEM byte for byte); `unset` removes the named inputs' fields version-checked and keeps every other field (a record left empty is kept; the four gateway VAPID inputs go all four or none); `status` shows coverage by record and the recovery source of what is missing. Operator session, one Touch ID; CLI-only, never over MCP; no value is ever printed. The VPN address lives in `vpn/address`, never `config/hosts` |
| Recover operator inputs from hosts and GitHub | `bunx @marcusrbrown/infra vault inputs recover [--app gateway\|dashboard\|traces] [--dry-run]` | Run after `inputs import`: reads the gateway, dashboard and trace hosts over a read-only operator-certificate SSH session and the GitHub variables, and writes what it finds create-only (created / already present / conflict, plus unset, unreadable and not recoverable by name). One Touch ID covers the certificates and the writes; `--app` limits the SSH and GitHub reads; CLI-only, never prints a value |
| Vault operator docs | `apps/vault/AGENTS.md` | Stack layout, the 443 gate, provisioning, deploy flow, anti-patterns |
| Vault runbook | `docs/runbooks/vault.md` | Offline kit, operator inputs (import, set, rotation, who picks up a change), unseal, restore from a volume snapshot, root recovery from the unseal share, TOTP enrolment and lost phone, CA rotation, revoke-all, snapshot token reissue, emergency containment; the target of the `vault-backup-failure` issue |
| Cut a host over to certificate SSH | `docs/runbooks/cert-ssh-cutover.md` | Per-host sequence (trust, verify, flag, CI key rotation, static key retirement) and the recorded checks; tool: `packages/cli/scripts/cert-cutover.ts` (operator-run, not in the published CLI, never an MCP tool). The vault host's checklist is in `docs/runbooks/vault.md` |
| Stop CI from reading the store | `bun packages/cli/src/cli.ts vault configure --disable-ci-roles`, then `bunx @marcusrbrown/infra auth revoke-all` | Kill switch for the GitHub Actions JWT mount (`auth/github-actions`): delete the CI roles, then revoke-all (it also sweeps that prefix). The mount itself needs a root apply; no CI role exists until a protected run has printed its claims. Runbook: `docs/runbooks/vault.md`, "GitHub Actions sign-in (CI roles)" |
| Vault snapshot freshness | `packages/shared/status/vault-snapshot-marker.ts` | Marker path, 36-hour threshold and the on/off switch (`VAULT_SNAPSHOT_MARKER_ENABLED`, on) for the status probe; the host's snapshot timer writes the marker and Caddy serves it |
| Provision agent storage | `bun run provision:agent -- --profile single-workflow\|fro-bot-storage --repo OWNER/REPO [--plan]` | Operator-local AWS provisioner (its `AGENT_*` inputs come from the store via `infra run`, not `.env`); default `single-workflow` (IAM user + key file), `fro-bot-storage` = OIDC role; prints the handoff manifest |
| Run a provision script from the store | `bunx @marcusrbrown/infra run provision:<app> [-- script args]` | One Touch ID, the manifest's declared inputs for that command, started under `--env-file=/dev/null` with those names and PATH/HOME (and SSH_AUTH_SOCK for droplet scripts) only. A missing required input stops before the script and is named. `provision:vault` takes `--kit-file` / `--kit-prompt` (offline kit), never the store. CLI-only |
| Agent operator docs | `apps/agent/AGENTS.md` | Dedicated AWS credentials, bucket/role policy, drift, teardown |
| Agent storage runbook | `docs/runbooks/agent-s3-durable-storage.md` | Protected-environment rollout, workflow split, Go/No-Go, rollback, monitoring |
| Configure agent action | `bunx @marcusrbrown/infra agent setup` | Generalized model-credential setup; absorbs `cliproxy setup` |
| Wire agent storage | `bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest FILE [--profile single-workflow\|fro-bot-storage] [--key-file F] [--write-workflow DIR]` | Fail-closed prechecks; default `single-workflow` wires 4 variables + 2 key secrets after verifying the default-branch workflow (`--write-workflow DIR` is a local-only edit step, no remote writes), `fro-bot-storage` wires 5 variables after OIDC checks |
| Teardown agent storage | `bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest FILE` | Unwire variables (and secrets) and remove repo-scoped resources; profile read from the manifest; retain state by default |
| Publish a Systematic routing profile | `bun packages/cli/src/cli.ts agent plugin systematic --repo OWNER/REPO --profile NAME [--plan]` | Publishes a profile from `~/.config/opencode/systematic.jsonc` as `FRO_BOT_SYSTEMATIC_CONFIG` to the named repositories; reports `systematic-config` wiring |
| Agent Systematic runbook | `docs/runbooks/agent-plugin-systematic.md` | `--repo` and `--profile`, `--plan` first, one-line wiring, routed-run check, removing a repository |
| Sign in to the secret store | `bunx @marcusrbrown/infra login` | Touch ID, GitHub through Dex, then the authenticator code; the session goes to the Keychain. `logout` revokes it. Never run it for a sign-in you did not start |
| Manage status tokens | `bunx @marcusrbrown/infra auth status-token issue\|list\|revoke` | 90-day read-only token in `~/.config/infra/status-token-<consumer>.json` (0600), never printed; `issue --replace` rotates. `--role mcp-discord` issues the Discord MCP launcher's token to `service-token-mcp-discord.json` instead (read-only on one record) |
| Start the Discord MCP server | `bun --no-env-file run packages/cli/src/cli.ts mcp-launch discord` | What `opencode.jsonc` runs. Reads the dedicated Discord credential (`mcp/discord`) with its own service token, starts the container with only `DISCORD_TOKEN` and `DISCORD_GUILD_ID`. No `.env`, no operator session; CLI-only, never an MCP tool. Runbook: `docs/runbooks/vault.md` (The Discord MCP server, Retiring the repo `.env`) |
| Revoke every store token | `bunx @marcusrbrown/infra auth revoke-all` | Sweeps every other accessor, then the `auth/oidc` prefix; also revokes the host snapshot token |
| Which paths did a token read | `bunx @marcusrbrown/infra auth reads <accessor>` | Audit-log search over an operator-certificate SSH session to the vault host (needs the vault flag on in `packages/cli/src/lib/cert-hosts.ts`; no static-key fallback); a partial result says to rotate everything the token's policies could read |
| Unified status | `bunx @marcusrbrown/infra status` | Table of typed observations per app; `--json` emits `{schemaVersion, generatedAt, apps[{app, observations, facts}]}` (gateway workspace memory is `facts.workspace`). Exit code is always 0 |
| Docs site | `apps/docs/AGENTS.md` | Build pipeline, adding diagrams and sources, anti-patterns; published at `https://mrbro.dev/infra/` by `.github/workflows/site.yaml` |
| Docs site runbook | `docs/runbooks/docs-site.md` | Pages enablement, history bootstrap and reset, emergency takedown, 60-day schedule disable |
| Status snapshot and history | `.github/workflows/status-snapshot.yaml`, `bunx @marcusrbrown/infra status snapshot --history DIR` | Half-hourly public probes appended to the `status-history` artifact; `status history-locate` finds the newest usable one |
| Redaction allowlist | `apps/docs/redaction/hostname-allowlist.json` | Reasoned, scoped hostname entries for the docs gate; same PR as the text that needs it |
| Add workflow | `.github/workflows/` | Use `.yaml` extension, SHA-pin all actions |
| Configure ESLint | `eslint.config.ts` | Flat config via `@bfra.me/eslint-config` |
| Configure TypeScript | `tsconfig.json` | Extends `@bfra.me/tsconfig`, Bun types |
| Renovate config | `.github/renovate.json5` | Extends `marcusrbrown/renovate-config` |
| Repo settings | `.github/settings.yml` | Synced by `bfra-me/.github` reusable workflow |
| Copilot instructions | `.github/copilot-instructions.md` | References this file |
| OpenCode commands | `.opencode/commands/` | Markdown slash commands |
| Document solved problem | `docs/solutions/` | Compound learning with YAML frontmatter |
| Search past solutions | `docs/solutions/` | Categorized by problem type; frontmatter `module`, `tags`, `problem_type`. Relevant when implementing or debugging in a documented area |
| Find operational runbook | `docs/runbooks/` | Operator-facing day-2 procedures (rotation, revocation, restore) |
| Deploy-gate Discord notification | `docs/runbooks/deploy-gate-notifications.md` | webhook secret setup and rotation, reading the notify warning |
| Discord bot token lifecycle | `docs/runbooks/discord-token-lifecycle.md` | Gateway token storage, rotation, emergency revocation |
| OpenCode Go through the proxy | `docs/runbooks/cliproxy-opencode-go.md` | Enablement, key rotation, emergency disable, snapshot PR review |

## CONVENTIONS

- **Approved shell scripts**: exactly `apps/keeweb/deploy.sh` and `apps/umami/retention.sh`; the retention runner is the narrow host-native systemd/Docker exception. All other scripts are TypeScript run via `bun run`. (enforced)
- **GitHub Actions**: `.yaml` extension (not `.yml`). SHA-pin all actions with a trailing version comment — either `# vX.Y.Z` or, for a scoped release tag, `# name@X.Y.Z` (e.g. `# renovate-changesets@0.2.48`). (enforced)
- **Shared configs**: `@bfra.me/eslint-config`, `@bfra.me/prettier-config/120-proof`, `@bfra.me/tsconfig`.
- **Git hooks**: `simple-git-hooks` + `lint-staged` → `eslint --fix` on commit.
- **CI install**: `bun install --frozen-lockfile --ignore-scripts` (skip simple-git-hooks postinstall).
- **Cross-org reusable workflows**: Pass secrets explicitly (never `secrets: inherit` with `bfra-me/.github`). (enforced)
- **Workspace commands**: Run app scripts with `bun run --cwd apps/<name> <script>`, not from root. Exception: `provision` and `deploy` take their inputs from the secret store, never from `.env` or the shell. The root wrappers `bun run provision:<app>` (agent, broker, cliproxy, dashboard, gateway, traces, umami, vault, vpn) and `bun run deploy:<app>` (broker, cliproxy, dashboard, gateway, traces, umami, vault, vpn) call the CLI under `--env-file=/dev/null`: `provision:<app>` is `infra run provision:<app> --` and `deploy:<app>` is `infra <app> deploy --local`. Each opens the operator session once (one Touch ID), reads the records the manifest (`apps/vault/config/inputs.json`) declares for that command and gives the child those names plus PATH, HOME and (for scripts that reach a droplet) SSH_AUTH_SOCK. Arguments after the wrapper name go to the script (`bun run provision:agent -- --profile fro-bot-storage`). Locally there is no fallback to `process.env` or a `.env`; under GitHub Actions the injected environment is used as before. The vault's own `provision:vault` and recovery deploy never use the store: they take their inputs from the offline kit (`-- --kit-file <0600 file>` or `-- --kit-prompt`).
- **Changesets**: `@changesets/cli` versions the published `@marcusrbrown/infra` CLI. `.github/workflows/renovate-changesets.yaml` excludes `.github/**`, `bun.lock`, `package.json`, `apps/**`, and `packages/shared/**` from automatic Renovate changesets. App dependency bumps are deployment changes tracked in git history and deploy workflows. The OpenCode Go privacy refresh PR (branch `opencode-go-privacy`) creates its own changeset: `apps/cliproxy/scripts/refresh-go-privacy.ts` adds one patch changeset for `@marcusrbrown/infra` (`.changeset/opencode-go-privacy-<7-hex commit>-<run id>-<attempt>.md`, new for every run, so it never matches a file `main` holds) because the published CLI inlines `packages/shared/opencode-go/privacy-snapshot.json`. Merging that PR queues a CLI patch release through the Version Packages PR. `renovate-changesets.yaml` skips that branch (no `renovate/` prefix) and must keep doing so.
- **Tests**: Colocated `*.test.ts` alongside source. Fixtures in `__fixtures__/`, snapshots in `__snapshots__/`. Use `NO_COLOR=1` in subprocess env for deterministic snapshots. Mock at boundaries (fetch, Bun.spawn), not internals. Do not duplicate a Renovate-managed image tag, version or digest in a test: assert its format, or read the value from the file that pins it. A platform claim such as `linux/amd64` is checked against the registry manifest when the bump is reviewed. CI runs `bun test --recursive` as a parallel job alongside lint/type-check.
- **CI Node pin**: All workflows running `bun run lint` or `bunx tsc` must pin Node 26 via `actions/setup-node` — ESLint and TypeScript binary shebangs use system Node, so an explicit pin avoids relying on the ubuntu-latest default and ensures ES2024 APIs like `Object.groupBy` are available.

## ANTI-PATTERNS (THIS PROJECT)

- **No `as any` / `@ts-ignore` / `@ts-expect-error`** — fix the types. (enforced)
- **No secret values in tracked files** — `config/config.json` template has empty `dropboxSecret`; real value injected at build time from env var. (enforced)
- **Never modify `config/config.json` in CI** — secret goes into `dist/config.json` only.
- **Never overwrite `config.yaml` on cliproxy server** — runtime API keys live there. Deploy skips upload when file exists; `--force-config` is the explicit override.
- **Never PUT `/v0/management/config.yaml` from unattended cliproxy deploys** — whole-document replacement is forbidden, including preservation-verified GET/merge/PUT exceptions. Managed config changes must use a field-scoped endpoint; if none exists, automation stops and escalates. Follow `docs/solutions/best-practices/cliproxy-management-api-field-apply-2026-06-20.md`.
- **Never use `ssh-keyscan` in CI workflows** — host keys are pinned in `.github/known_hosts`. Provisioning scripts may use `ssh-keyscan` locally via the shared `pinHostKeys` helper in `packages/shared/server/droplet-helpers.ts`. (enforced)
- **Never `secrets: inherit`** with cross-org reusable workflows. (enforced)
- **Reusable-workflow permissions must match caller grants** — a callee job cannot request a `GITHUB_TOKEN` scope its caller job does not grant; job-level `permissions:` replaces the workflow-level block, so callers must restate `contents: read` alongside added scopes or GitHub rejects the run at startup with zero jobs created. (enforced)
- **Never use `bundledDependencies`** — Bun's `.bun/` symlink layout creates `../../` paths that npm rejects with E415. (enforced)
- **Never pass gateway secret bytes via argv** — `writeRemoteFile` pipes bytes through SSH stdin only; `--body <value>` patterns are banned.
- **Never skip `validateGatewayHost`** — it rejects `-`-prefixed values and characters outside the allowed alphabet. SSH treats `-`-prefixed hostnames as flags (including `-oProxyCommand=`).
- **Never pass a sender token, `TRACES_SNAPSHOT_DO_TOKEN` or `DIGITALOCEAN_ACCESS_TOKEN` to the traces deploy** — sender tokens exist only on the host and at the senders; the deploy inputs are the names listed in `.github/workflows/deploy-traces.yaml`, and a conventions test compares them with the list `apps/traces/src/deploy.ts` exports. No sender token is issued before the trace privacy page is published.
- **Never pass the root token, the unseal share, a snapshot token or `DIGITALOCEAN_ACCESS_TOKEN` to the vault deploy** — the deploy inputs are the names `apps/vault/src/deploy.ts` exports (`VAULT_DEPLOY_SECRETS`), and a conventions test compares them with `.github/workflows/deploy-vault.yaml`. The deploy never initialises the store.
- **Never restart the gateway in-place to rotate the CA** — workspaces lose trust in the egress proxy. Restore from backup instead.

## UNIQUE STYLES

- Download-based build: KeeWeb v1.18.7 release zip cached in `.cache/`, `dist/` rebuilt every run (source build infeasible — 2017-era tooling).
- KeeWeb deploy separation: local deploy is content-only unless given `--nginx`. The remote workflow includes nginx config on manual dispatch or when the deploy router requests it after a site-config change. Remote deploys require `keeweb` environment approval.
- Scoped deploy user: `deploy-kw` on server has write access to site dir only + sudo for single activation script.
- CLI framework: `goke` with Zod schemas, space-separated subcommands, `@goke/mcp` bridge for MCP tool exposure.
- `bun.lock` (text format) committed for reproducible CI; `bun.lockb` (binary) is not used.

## COMMANDS

```bash
bun install                                    # Install dependencies
bun run lint                                   # ESLint check
bun run fix                                    # ESLint --fix (includes Prettier)
bunx tsc --noEmit                              # Type check
bun run fetch:upstream-compose                 # Download the pinned upstream gateway compose (needed by the diagram drift test)
bun test --recursive                           # Run all tests (from repo root)
bun test                                       # Run tests in current package
bun run --cwd apps/keeweb build                # Build KeeWeb dist
bash apps/keeweb/deploy.sh                     # Deploy content only
bash apps/keeweb/deploy.sh --nginx             # Deploy content + nginx config
bunx @marcusrbrown/infra keeweb status          # Check deploy health
bunx @marcusrbrown/infra keeweb deploy          # Trigger deploy (GitHub Actions)
bunx @marcusrbrown/infra keeweb open              # Open KeeWeb in browser
bunx @marcusrbrown/infra cliproxy status          # Check proxy health
bunx @marcusrbrown/infra cliproxy models          # List models at /v1/models
bunx @marcusrbrown/infra cliproxy models anthropic  # Filter to Anthropic models (also openai, opencode-go)
bunx @marcusrbrown/infra cliproxy deploy          # Trigger proxy deploy (GitHub Actions)
bunx @marcusrbrown/infra cliproxy monitor         # Live provider probe with issue/Discord alerts
bunx @marcusrbrown/infra cliproxy reset-quota     # Reset quota for a CLIProxyAPI auth record
bunx @marcusrbrown/infra cliproxy open            # Open proxy TUI via SSH
bunx @marcusrbrown/infra cliproxy setup           # Onboard repo to CLIProxyAPI
bunx @marcusrbrown/infra gateway status           # SSH, docker compose ps, service states, workspace memory
bunx @marcusrbrown/infra gateway deploy           # Trigger gateway deploy (GitHub Actions)
bunx @marcusrbrown/infra gateway logs gateway     # Stream gateway service logs (--tail N)
bunx @marcusrbrown/infra gateway backup --include-ca  # Pull mitmproxy CA cert + key as tarball
bunx @marcusrbrown/infra gateway restore --include-ca --input FILE  # Restore CA from tarball
bunx @marcusrbrown/infra dashboard status         # SSH, docker compose ps, service states
bunx @marcusrbrown/infra dashboard deploy         # Trigger dashboard deploy (GitHub Actions)
bunx @marcusrbrown/infra dashboard logs dashboard # Stream dashboard service logs (--tail N)
bunx @marcusrbrown/infra umami status             # SSH, docker compose ps, service states
bunx @marcusrbrown/infra umami deploy             # Trigger umami deploy (GitHub Actions)
bunx @marcusrbrown/infra umami logs               # Stream umami service logs (--tail N)
bunx @marcusrbrown/infra vpn status               # SSH, wg show wg0, interface state + server pubkey + peer count
bunx @marcusrbrown/infra vpn deploy               # Trigger VPN deploy (GitHub Actions)
bunx @marcusrbrown/infra vpn logs                 # Stream journalctl -u wg-quick@wg0 (--tail N)
bunx @marcusrbrown/infra vpn client add <name>    # Generate keypair, assign tunnel IP, write client .conf, sync roster; then run vpn deploy
bunx @marcusrbrown/infra vpn client list          # List peers (name, tunnel IP, public key)
bunx @marcusrbrown/infra vpn client remove <name> # Remove peer and sync roster; then run vpn deploy to revoke access
bunx @marcusrbrown/infra broker status            # HTTP reachability via /healthz
bunx @marcusrbrown/infra broker deploy            # Trigger broker deploy (GitHub Actions)
bunx @marcusrbrown/infra broker logs              # Stream broker service logs (--tail N)
bunx @marcusrbrown/infra traces status            # SSH, compose service states, health reporter verdict (--json)
bunx @marcusrbrown/infra traces deploy            # Trigger trace stack deploy (GitHub Actions); --local runs apps/traces/src/deploy.ts
bunx @marcusrbrown/infra traces logs [service]    # Stream a trace stack service's logs (--tail N); logs can contain trace content
bunx @marcusrbrown/infra traces open              # SSH tunnel to Langfuse (localhost:3000) and Grafana (localhost:3001)
bunx @marcusrbrown/infra traces ingest hold       # Emergency close of the public ingest route (also: open, status)
bunx @marcusrbrown/infra traces sender add <group>  # Issue a sender token for a group (also: list, revoke)
bunx @marcusrbrown/infra traces reader add <consumer> --repo OWNER/REPO  # Issue a reader token; without --repo it writes a 0600 workstation file (also: list, revoke, revoke --all)
bunx @marcusrbrown/infra traces reader backend langfuse  # Install or rotate the Langfuse Viewer key (also: grafana, status; --confirm-old-revoked on langfuse)
bunx @marcusrbrown/infra vault status            # Reachable, sealed or unsealed, audit writable (public HTTPS, no token; --json)
bunx @marcusrbrown/infra vault deploy            # Trigger the store deploy (GitHub Actions); --local runs apps/vault/src/deploy.ts
bunx @marcusrbrown/infra vault unseal            # Send the unseal share over HTTPS (hidden prompt; CLI-only)
bunx @marcusrbrown/infra vault inputs import     # Write the manifest's inputs from the repo .env to the store, create-only (also: set <NAME> [--stdin], unset <NAME>…, status; --dry-run; CLI-only)
bunx @marcusrbrown/infra vault inputs recover    # Read the inputs only a host or a GitHub variable holds, create-only into the store (--app gateway|dashboard|traces; --dry-run; CLI-only)
bunx @marcusrbrown/infra agent setup              # Generalized fro-bot/agent model-credential setup
bunx @marcusrbrown/infra agent storage --repo OWNER/REPO --manifest FILE --key-file KEYFILE  # Wire S3 variables + key secrets (single-workflow, default); --profile fro-bot-storage for OIDC
bunx @marcusrbrown/infra agent storage teardown --repo OWNER/REPO --manifest FILE  # Unwire + remove repo resources
bunx @marcusrbrown/infra agent plugin systematic --repo OWNER/REPO --profile NAME --plan  # Report Systematic profile drift and wiring (drop --plan to write)
bunx @marcusrbrown/infra login                    # Sign in to the secret store (Touch ID, GitHub, authenticator code)
bunx @marcusrbrown/infra logout                   # Revoke the operator session and clear the Keychain item
bunx @marcusrbrown/infra auth revoke-all          # Revoke every token in the store, this session last
bunx @marcusrbrown/infra auth status-token issue  # Issue a 90-day read-only token to a 0600 file (also: list, revoke; --replace rotates)
bunx @marcusrbrown/infra auth reads <accessor>    # List what a token read, from the audit log (--policy NAME when the token is gone)
bunx @marcusrbrown/infra status                   # Unified status (all deployments)
bunx @marcusrbrown/infra status --json            # Schema-versioned typed observations per app
bunx @marcusrbrown/infra mcp                      # Start MCP server
bun run apps/keeweb/server/setup-deploy-user.ts # Provision deploy user on server
bun run provision:umami                         # Provision umami droplet: `infra run provision:umami`, inputs from the store (also :broker, :cliproxy, :dashboard, :gateway, :traces, :vpn, :agent)
bun run deploy:umami                            # Local umami deploy: `infra umami deploy --local`, inputs from the store (also :broker, :cliproxy, :dashboard, :gateway, :traces, :vpn)
bun run provision:vault -- --kit-file KIT       # Provision the secret store; inputs from the offline kit (0600 file, or --kit-prompt), never the store
bun run deploy:vault -- --kit-file KIT          # Local secret store deploy (recovery form); inputs from the offline kit, never the store
bunx @marcusrbrown/infra run provision:umami    # Run an app's provision script with its declared inputs from the store (CLI-only; also provision:agent ...)
bun run --cwd apps/docs build                   # Build the docs site (both redaction gates run; fixture history unless STATUS_HISTORY_DIR is set)
bunx @marcusrbrown/infra status snapshot --history <dir>  # Append one status sample to a history directory (CI only; --bootstrap for the first)
```

## NOTES

- `DROPBOX_APP_SECRET` and `DEPLOY_SSH_KEY` are GitHub Actions secrets scoped to `keeweb` environment.
- `CLIPROXY_SSH_KEY`, `CLIPROXY_MANAGEMENT_KEY`, and `CLIPROXY_DOMAIN` are scoped to `cliproxy` environment. `CLIPROXY_OPENCODE_GO_KEY`, `CLIPROXY_API_KEY` and `CLIPROXY_AUTH_MONITOR_DISCORD_WEBHOOK` (the monitor's Discord webhook, which the privacy-refresh alert also uses) are repo-level secrets. The `alert` job of `.github/workflows/opencode-go-privacy.yaml` opens or comments on one issue (label `opencode-go-privacy-failure`, declared in `.github/settings.yml`) when the refresh fails or is cancelled, posts to Discord once when it opens the issue, and closes the issue with one more message on the next successful refresh; it reads the webhook in its Discord step only and never holds the App token. A successful refresh that opens or updates the PR and would restrict models the proxy serves also posts one Discord message naming the PR (count only, no model names; daily while the PR stays open); dispatch with `rehearse-alert=restrict` to rehearse it. Dispatch with `rehearse-alert=fail` to exercise the failure alert. Runbook: `docs/runbooks/cliproxy-opencode-go.md`.
- `GATEWAY_SSH_KEY`, `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_GUILD_ID`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_REGION`, and `GATEWAY_HOST` are scoped to `gateway` environment. Optional: `S3_ENDPOINT`, `OBJECT_STORE_HOSTS`. Optional `gateway` Environment variable `GATEWAY_BINDER_ALLOWLIST` (not a secret): Discord user IDs allowed to run `/add-project`, one per line; unset keeps it disabled. Opt-in announce/presence webhook (both-or-neither): `GATEWAY_WEBHOOK_SECRET` (HMAC key, sensitive) and `GATEWAY_PRESENCE_CHANNEL_ID` (Discord channel ID) — set both to enable `POST /v1/announce` + Caddy ingress; leave both unset to keep the gateway outbound-only. Opt-in operator listener (all-or-none): `GATEWAY_OPERATOR_BIND_HOST`, `GATEWAY_OPERATOR_BIND_PORT`, `GATEWAY_OPERATOR_PUBLIC_ORIGIN` — set all three to enable the operator listener and route `/operator/*` through Caddy; leave all unset to disable. The ratified browser-visible operator origin is `https://dashboard.fro.bot`; set `GATEWAY_OPERATOR_PUBLIC_ORIGIN=https://dashboard.fro.bot` when enabling for production. The gateway Caddy `/operator/*` route is topology scaffolding — `gateway.fro.bot/operator/*` is not the production browser origin. See `apps/gateway/AGENTS.md` for constraints and `docs/plans/2026-06-18-001-feat-dashboard-operator-same-origin-plan.md` for the decision record. Operator auth/config (all-or-none with the listener trio): `GATEWAY_OPERATOR_GITHUB_CLIENT_ID`, `GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET`, `GATEWAY_OPERATOR_CSRF_SECRET`, and `GATEWAY_OPERATOR_ALLOWLIST` — required when the operator listener is enabled; materialized as secret files via `_FILE` env vars. `GATEWAY_VPC_IP` and `DASHBOARD_VPC_IP` are required whenever the operator listener is enabled (deploy fails before any SSH otherwise); `DASHBOARD_VPC_IP` also feeds the derived `GATEWAY_OPERATOR_TRUSTED_PROXIES` setting the daemon needs to start. Optional OAuth tuning (leave unset for upstream defaults): `GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS`, `GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS`, `GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS`. See `apps/gateway/AGENTS.md` and `docs/runbooks/gateway-operator-auth-lifecycle.md` for setup and rotation.
- `DASHBOARD_SSH_KEY`, `DASHBOARD_DOMAIN`, `DASHBOARD_GITHUB_APP_ID`, `DASHBOARD_GITHUB_APP_KEY`, `DASHBOARD_FRO_BOT_APP_ID`, `DASHBOARD_FRO_BOT_APP_KEY`, `DASHBOARD_OAUTH_CLIENT_ID`, `DASHBOARD_OAUTH_CLIENT_SECRET`, `DASHBOARD_OPERATOR_LOGIN`, and `DASHBOARD_COOKIE_KEY` are scoped to `dashboard` environment. Deploy reads the GitHub App private key from a file mount (`DASHBOARD_GITHUB_APP_KEY_FILE=/run/secrets/github-app.pem`), never an env-string fallback. `DASHBOARD_FRO_BOT_APP_ID` / `DASHBOARD_FRO_BOT_APP_KEY` are the Fro Bot App credential the wiki editor writes with (key file-mounted at `/run/secrets/fro-bot-app.pem`); they are not the mrbro-bot App behind `APPLICATION_ID` / `APPLICATION_PRIVATE_KEY`. The deploy also writes the constants `DASHBOARD_OPERATOR_ID` (the operator's public GitHub user ID; no input) and `DASHBOARD_TRUSTED_PROXIES` (the `dashboard_default` Docker network subnet, `172.18.0.0/16`; no input). The dashboard Caddy `/operator/*` same-origin route is **live and verified**: `https://dashboard.fro.bot/operator/*` routes through dashboard Caddy → VPC `10.116.0.3:9300` → gateway operator listener. Login entry: `https://dashboard.fro.bot/operator/auth/github/start` (302 → GitHub OAuth). The live route surface: `/operator/health` (200, reports the current `contractVersion`); `/operator/auth/github/start`, `/operator/auth/github/callback`, and logout; `/operator/session` and `/operator/session/csrf` (401 unauthenticated); `/operator/repos` (401 unauthenticated); `/operator/runs` (GET/POST), `/operator/runs/:runId/stream` (authenticated; first frame is `event: ready` carrying `contractVersion`), `/operator/runs/:runId/approvals`, `POST /operator/runs/:runId/approvals/:requestId/decision`, `/operator/runs/:runId/questions`, `POST /operator/runs/:runId/questions/:requestId/decision`, `POST /operator/runs/:runId/cancel`; `POST /operator/dispatch`; and the push routes `/operator/push/vapid-key` and `/operator/push/subscriptions` (GET/POST/unsubscribe), which are registered conditionally and now return 401 because push is enabled — note `/operator/push/subscriptions/unsubscribe` is POST-only, so a GET returns 404 on a mounted route. Agent questions are part of the live surface: a run can wait on a question that the operator answers or skips from the run card, and push carries a `question` kind; run summaries and live/replayed streams report `waiting_for_approval` and `waiting_for_question` (shown on the collapsed card as "Waiting for approval" and "Waiting for answer"), and a question notification carries the run ID and opens that run (`/#<runId>`) when tapped. Bare `/operator/` returns 404 by design; bare `/operator` (no trailing slash) does not match Caddy's `/operator/*` prefix at all, reaches the dashboard app, which redirects an unauthenticated visitor to login with a 302 and returns 404 to an authenticated one — asserted in `apps/dashboard/config/Caddyfile.test.ts`. The push client ships in the deployed dashboard image: `/sw.js` serves a Workbox service worker carrying `push`, `notificationclick`, and `pushsubscriptionchange` handlers. The authenticated UI surface itself sits behind GitHub OAuth and has not been verified from outside auth. Background: `docs/plans/2026-06-18-001-feat-dashboard-operator-same-origin-plan.md`.
- Operator push is **enabled in production**: `GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY`, `GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT`, and `GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION` are `gateway` Environment variables; `GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY` is a `gateway` Environment secret; and `DASHBOARD_OPERATOR_PUSH_ENABLED` is a `dashboard` Environment variable set to the exact lowercase string `true`. Never record actual values. Operators do not set `GATEWAY_OPERATOR_PUSH_ENABLED` — the deploy derives it from a valid quartet, so no GitHub-stored derived flag exists. The subject is `https://dashboard.fro.bot/privacy`, a public page describing the sender: the VAPID subject is a contact URI carried in the JWT to every push service, so it must not point at an authenticated route. Verify with an unauthenticated `GET /operator/push/vapid-key` — 401 means mounted, 404 means off; a 401 proves the object-store CAS self-test passed at boot, but mount state is never re-evaluated, so it is a post-deploy check rather than a liveness probe (a post-deploy mount check; post-boot health is `push.status` — `ready`, `degraded`, or `unknown`, absent when push is not configured — in the authenticated `GET /operator/session` response). Browser-side delivery is not yet verified. Previous-key rotation and dedupe-window tuning remain deferred. Enablement procedure, format gates, and verification: `docs/runbooks/operator-push-enablement.md`.
- `UMAMI_SSH_KEY`, `UMAMI_DOMAIN`, `UMAMI_APP_SECRET`, `UMAMI_DB_PASSWORD`, and `UMAMI_ADMIN_PASSWORD` are scoped to `umami` environment. `UMAMI_DB_PASSWORD` is volume-coupled — rotate only via the `ALTER USER` runbook in `apps/umami/AGENTS.md`.
- `VPN_SSH_KEY`, `VPN_HOST`, and `VPN_PEERS` are scoped to `vpn` environment. `VPN_PEERS` holds the peer roster JSON and is auto-synced by `vpn client add/remove`. `VPN_PROBE_HOST` is a repository secret (not in the `vpn` Environment, whose reviewer would stall the snapshot) holding the same address as `VPN_HOST`; only the status snapshot's `Take snapshot` step reads it, for a TCP connect to port 22, and it is never printed or recorded. Set it with `gh secret set VPN_PROBE_HOST --repo marcusrbrown/infra` from the operator's terminal. AWS provisioning credentials (`VPN_AWS_ACCESS_KEY_ID`, `VPN_AWS_SECRET_ACCESS_KEY`, `VPN_PUBLIC_KEY`) are operator-local only — not in the `vpn` Environment and not used by deploy or status.
- `BROKER_SSH_KEY`, `BROKER_HOST`, and `CLIPROXY_MANAGEMENT_KEY` are scoped to `broker` environment. `BROKER_AUD` (the OIDC audience value) is a `broker` GitHub Environment **variable** (not a secret) — it flows at both provision time (from local `.env`) and deploy time (from `vars.BROKER_AUD` in the workflow).
- `DEPLOY_GATE_DISCORD_WEBHOOK` is a repository secret (not an environment secret: environment secrets are unreadable in workflows called through `uses:`, actions/runner#4453); `deploy.yaml` passes it explicitly to each callee, and each deploy workflow's ungated, main-only `notify` job reads it to post one Discord message when the deploy reaches its approval gate. Runbook: `docs/runbooks/deploy-gate-notifications.md`.
- Agent storage uses dedicated operator-local provisioning inputs: `AGENT_AWS_ACCESS_KEY_ID`, `AGENT_AWS_SECRET_ACCESS_KEY`, optional `AGENT_AWS_SESSION_TOKEN` and `AGENT_AWS_REGION`, plus the `AGENT_S3_*` values required by `apps/agent/server/provision.ts`. These values live in the secret store only (the `agent/provision` record), never in a `.env` or the shell: `infra run provision:agent` reads them, and `agent storage` and `agent storage teardown` read the AWS credentials (wiring) or the provisioner's declared set (teardown) the same way, before any GitHub or AWS change. The repository identity is not a stored input: it comes from `--repo OWNER/REPO` (and `--workflow-name "NAME"`, the workflow's display name, for `fro-bot-storage`), and `agent storage teardown` takes it from the verified manifest. The provisioner ignores ambient `AWS_*` credentials and no static AWS credential is written to GitHub.
- `FRO_BOT_S3_BUCKET`, `FRO_BOT_S3_REGION`, `FRO_BOT_S3_PREFIX`, and `FRO_BOT_S3_EXPECTED_BUCKET_OWNER` (plus `FRO_BOT_S3_ROLE_TO_ASSUME` for the `fro-bot-storage` profile) are non-secret repository variables written by `agent storage` from the provisioner handoff manifest. The default `single-workflow` profile also sets the repository secrets `FRO_BOT_S3_ACCESS_KEY_ID` and `FRO_BOT_S3_SECRET_ACCESS_KEY` (a per-repo IAM user key, read from the provisioner's 0600 key file and deleted afterwards); it is only safe because the workflow runs `fro-bot/agent` with `isolate-agent: 'true'`, which the command enforces (decision record: `apps/agent/AGENTS.md`). The `fro-bot-storage` profile instead needs the consumer's `fro-bot-storage` GitHub Environment with the exact main-only deployment-branch policy before the workflow references it (no required reviewer, since the scheduled daily run is unattended; the boundary is main-only deployment plus the environment-pinned OIDC trust) and uses GitHub OIDC → AWS STS with no static keys. The storage preflight requires the local `aws` CLI.
- `TRACES_SSH_KEY`, `TRACES_HOST`, `TRACES_POSTGRES_PASSWORD`, `TRACES_CLICKHOUSE_PASSWORD`, `TRACES_CLICKHOUSE_READER_PASSWORD`, `TRACES_REDIS_PASSWORD`, `TRACES_MINIO_PASSWORD`, `TRACES_NEXTAUTH_SECRET`, `TRACES_SALT`, `TRACES_ENCRYPTION_KEY`, `TRACES_GRAFANA_ADMIN_PASSWORD`, `TRACES_GRAFANA_SECRET_KEY`, `TRACES_DISCORD_WEBHOOK_URL`, `TRACES_LANGFUSE_USER_EMAIL`, and `TRACES_LANGFUSE_USER_PASSWORD` are scoped to the `traces` environment. `TRACES_DISCORD_WEBHOOK_URL` is the Discord webhook Grafana's trace alert rules post to; it is required, goes into the host `.env` and reaches Grafana only. `TRACES_LANGFUSE_PUBLIC_KEY` and `TRACES_LANGFUSE_SECRET_KEY` (the Application-role key the collector uses) are unset on the first deploy and set by the operator after creating the key in the Langfuse UI. `TRACES_LANGFUSE_BOOTSTRAP_PUBLIC_KEY` and `TRACES_LANGFUSE_BOOTSTRAP_SECRET_KEY` are first-deploy only: the operator deletes them after bootstrap, and the deploy then proves the key is dead and the variables are absent from the host. `TRACES_DOMAIN` and `TRACES_INGEST_OPEN` are repository variables (not secrets), also read by the monitor; exactly `true` in `TRACES_INGEST_OPEN` means ingest is meant to be open. `TRACES_SNAPSHOT_DO_TOKEN` is a repository secret read only by the volume snapshot workflow. The deploy workflow also passes `TRACES_COLLECTOR_IMAGE`, built from the digest its `build-collector` job pushes to `ghcr.io/marcusrbrown/infra/traces-collector`. The two alert labels `traces-unhealthy` and `traces-backup-failure` are declared in `.github/settings.yml`. Sender tokens are not stored in GitHub by this repo; they live on the host and at the senders. Reader tokens (agent read access) are delivered to each consumer repository as the Actions secret `TRACES_READER_TOKEN` by `traces reader add`, or to a 0600 file on the workstation; they are not a traces deploy input, and the Langfuse Viewer key and Grafana service-account token stay in files on the host. The host's keys are pinned in `.github/known_hosts` and `packages/cli/src/resources/known_hosts`. See `apps/traces/AGENTS.md`.
- `VAULT_SSH_KEY`, `VAULT_HOST`, `VAULT_DEX_GITHUB_CLIENT_ID`, `VAULT_DEX_GITHUB_CLIENT_SECRET`, and `VAULT_OIDC_CLIENT_SECRET` are scoped to the `vault` environment. `VAULT_DEPLOY_ENABLED` is a repository variable that gates the `deploy-vault` job in the `deploy.yaml` router: only the exact string `true` lets a push reach the store deploy, and it is also what tells `vault-backup.yaml` the host exists. `VAULT_SNAPSHOT_DO_TOKEN` is a repository secret (not in the `vault` Environment) read only by `.github/workflows/vault-backup.yaml`, which takes the DigitalOcean volume snapshot and holds no OpenBao or deploy credential; scope it to volume and snapshot actions. The failure label `vault-backup-failure` is declared in `.github/settings.yml`. The host's snapshot token is installed by `vault snapshot-token` and lives on the host only. The root token and the unseal share live in the offline kit and are never stored in GitHub. See `apps/vault/AGENTS.md`.
- `OPENCODE_AUTH_JSON`, `OPENCODE_CONFIG`, `FRO_BOT_PAT` are repo-level secrets. `FRO_BOT_MODEL` is a repo variable.
- `OPENCODE_CONFIG` must set `baseURL` with `/v1` suffix: `{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}`.
- `APPLICATION_ID`, `APPLICATION_PRIVATE_KEY`, `DIGITALOCEAN_ACCESS_TOKEN`, `NPM_TOKEN` are repo-level secrets. npm publishing uses tokenless OIDC trusted publishing (no `NODE_AUTH_TOKEN`, no `.npmrc`); `NPM_TOKEN` is retained only as a rollback path and is not referenced by any workflow.
- Deploy target: `box.heatvision.co` (Mail-In-A-Box server). Site path: `/home/user-data/www/kw.igg.ms/`.
- Activation script on server (`/usr/local/bin/kw-deploy-activate`) sets permissions to 775 with setgid to preserve group-write for deploy user.
- `dorny/paths-filter` used for change detection because native `paths:` breaks `workflow_dispatch`. Deploy condition: `workflow_dispatch || keeweb-changed`.
