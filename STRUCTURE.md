# Structure

Where things live and where to put new code. For system shape, data flow, and invariants, see [`ARCHITECTURE.md`](ARCHITECTURE.md). For per-app operational detail, see each `apps/<name>/AGENTS.md` and `packages/cli/AGENTS.md`.

## Directory Layout

```text
├── apps/                       Deployable units (one self-contained deploy each; apps/agent is provisioning-only, no deploy)
│   ├── keeweb/                 KeeWeb static-site deploy (SSH/rsync to Mail-in-a-Box)
│   ├── cliproxy/               CLIProxyAPI Claude proxy (DigitalOcean + Docker Compose)
│   ├── gateway/                Fro Bot Discord gateway (DigitalOcean + Docker Compose)
│   ├── umami/                  Umami analytics (DigitalOcean + Docker Compose)
│   ├── dashboard/              Fro Bot monitoring dashboard (DigitalOcean + Docker Compose)
│   ├── vpn/                    WireGuard egress box (AWS Lightsail eu-west-1, native wg-quick@wg0)
│   ├── broker/                 OIDC credential broker (DigitalOcean + Docker Compose)
│   ├── traces/                 Trace collection stack, ingest open (DigitalOcean + Docker Compose, encrypted data volume)
│   ├── vault/                  Secret store: OpenBao, Dex and Caddy (DigitalOcean + Docker Compose, attached volume)
│   └── agent/                  Operator-run AWS provisioner for fro-bot/agent S3 durable storage (no deploy step)
├── packages/                   Reusable libraries (never import from apps/)
│   ├── cli/                    @marcusrbrown/infra goke CLI + MCP bridge + VPN peer model + repo-local workflow scripts
│   └── shared/                 Cross-app SSH/SCP/provisioning helpers
├── docs/                       Brainstorms → plans → solutions (compound learning)
├── .agents/skills/             Agent skill context packets (load before working in a domain)
├── .github/                    Workflows, pinned host keys, Renovate, Copilot, repo settings
└── .opencode/commands/         OpenCode slash commands
```

## Directory Purposes

### `apps/`

One subdirectory per deployable. Each app owns its Compose/build config (or native systemd config for VPN), a TypeScript deploy script (`src/deploy.ts`; KeeWeb uses `src/build.ts` + `deploy.sh`), a provisioning script (except keeweb — `server/provision-droplet.ts` for the DigitalOcean Docker apps including dashboard and broker, `server/provision.ts` for the `@aws-sdk/client-lightsail` VPN box and for the trace stack's and the secret store's droplet and volume), a deploy-side host validator (`src/host.ts` where the deploy spawns SSH), and an `AGENTS.md` runbook. Apps never share code by importing each other — shared logic lives in `packages/shared`, and the VPN peer model is published from `packages/cli`. `apps/agent` is the non-deployable exception: a `private: true` operator-run AWS provisioner with no `src/deploy.ts`, no `src/host.ts`, and no deploy workflow — just `server/provision.ts` (IAM + S3 convergence) and `src/key-layout.ts` (S3 key layout the Action uses).

### `packages/`

Reusable libraries. `packages/cli` is the operator surface (goke command groups, unified status, MCP bridge) and also owns the VPN peer model (`packages/cli/src/commands/vpn/peers.ts`, published as `@marcusrbrown/infra/vpn/peers` and imported by `apps/vpn`). `packages/shared` is the provisioning helper library consumed by every app's provision script, plus `packages/shared/cliproxy/management.ts` — CLIProxyAPI management-API primitives (`managementHeaders`, `requestJson`, `parseManagementKeyList`, OAuth model-alias helpers) consumed directly by `apps/cliproxy/src/deploy.ts`, `apps/broker/src/mint.ts`, and `packages/cli/src/commands/cliproxy/*.ts`. `packages/` never imports from `apps/`; the published `@marcusrbrown/infra` (cli) stays self-contained and must not depend on the private `packages/shared`. `packages/cli/scripts/` holds the package build entry (`build.ts`, run by `bun run build` / `prepack`) plus repo-local operational workflow scripts that are never part of the published package — `reconcile-autoheal-reports.ts`, invoked only by the daily-equivalent branch of `.github/workflows/fro-bot.yaml`, `prune-untagged-packages.ts`, invoked only by the manual dispatch of `.github/workflows/prune-packages.yaml`, and `deploy-gate-notify.ts`, invoked only by the `notify` jobs of `.github/workflows/deploy-<app>.yaml`.

### `.github/`

CI/CD and automation: `workflows/*.yaml` (deploy router + per-app deploys, CI, release + release-alert, Fro Bot, Renovate + renovate-changesets, CodeQL, Scorecard, settings sync, manual GHCR pruning), `known_hosts` (pinned SSH host keys), `renovate.json5`, `settings.yml`, `copilot-instructions.md`.

### `docs/`

Compound-learning chain: `brainstorms/` (requirements), `plans/` (implementation plans), `solutions/` (documented fixes/best-practices with YAML frontmatter). Plan-taxonomy lives here and only here — never in shipped source or public docs.

### `.agents/skills/`

Per-domain agent context packets (`<name>/SKILL.md`). Load the relevant skill before working in that domain.

### `.opencode/commands/`

OpenCode slash commands (Markdown). The `generating-project-docs` skill (`.agents/skills/generating-project-docs/SKILL.md`) owns all generated docs — `ARCHITECTURE.md`, `STRUCTURE.md`, the root `README.md`, and per-package READMEs. Slash commands here are for other OpenCode workflows.

## Key File Locations

**Entry Points**

| File                        | Role                                                     |
| --------------------------- | -------------------------------------------------------- |
| `packages/cli/src/cli.ts`   | goke CLI entry; registers all command groups             |
| `apps/<name>/src/deploy.ts` | App deploy script (`main`/`deploy`)                      |
| `apps/keeweb/src/build.ts`  | KeeWeb build (download + SHA-256 verify + config inject) |
| `apps/keeweb/deploy.sh`     | SSH/rsync deploy (Bash)                                  |
| `apps/umami/retention.sh`   | Host-native systemd retention runner (Bash)              |

**Per-App Deploy / Provision**

| File | Role |
| --- | --- |
| `apps/<name>/server/provision-droplet.ts` | DigitalOcean droplet provisioning (cliproxy, gateway, umami, dashboard, broker) |
| `apps/vpn/server/provision.ts` | Lightsail provisioning (`@aws-sdk/client-lightsail`) |
| `apps/traces/server/provision.ts` | Trace stack droplet, encrypted data volume and cloud firewall provisioning |
| `apps/traces/collector/` | Builder manifest and Dockerfile for the collector image; CI builds and pushes it to GHCR, the host never builds it |
| `apps/traces/config/ingest/` | The three ingest route states (`off.caddy`, `held.caddy`, `open.caddy`) |
| `apps/traces/config/prometheus/` | Prometheus scrape config (four jobs, no rules) |
| `apps/traces/src/__fixtures__/` | The Langfuse Topics table definitions (v4.86.0) that the retention tests read |
| `apps/traces/config/grafana/alerting/` | Provisioned Grafana alerting: Discord contact point, notification policy, alert rules |
| `apps/vault/server/provision.ts` | Secret store droplet, volume and cloud firewall provisioning; initialises the store before 443 opens |
| `apps/vault/config/` | OpenBao, Dex and Caddy config, the policies and roles that `apps/vault/src/configure.ts` applies, and the Raft snapshot timer units |
| `apps/vault/src/snapshot.ts` | Renders the snapshot script and installs it and the timer on the host; the deploy calls it |
| `packages/shared/status/vault-snapshot-marker.ts` | The snapshot freshness marker contract (path, threshold, parser, on/off switch) shared by the status probe and the vault host |
| `apps/agent/server/provision.ts` | Operator-run AWS IAM + S3 convergence for `fro-bot/agent` durable storage; no deploy step |
| `apps/agent/src/key-layout.ts` | S3 session/coordination-lock key layout the Action uses, independent of the Action version |
| `apps/<name>/src/host.ts` | Deploy-side host validator (rejects `-`-prefixed / invalid hosts) |
| `apps/gateway/upstream.json` | Pinned `fro-bot/agent` daemon ref |
| `apps/dashboard/docker-compose.yaml` | Digest-pinned `ghcr.io/fro-bot/dashboard` image (tag@sha256 in the `image:` line; Renovate tracks bumps) |
| `packages/cli/src/commands/vpn/peers.ts` | VPN peer model: `readPeers`, `writePeers`, `parsePeersJson`, `renderServerConfig`, `Peer` (exported as `@marcusrbrown/infra/vpn/peers`) |
| `packages/shared/cliproxy/management.ts` | CLIProxyAPI management-API helpers (`managementHeaders`, `requestJson`, `HTTP_TIMEOUT_MS`, `parseManagementKeyList`, OAuth model-alias helpers); shared by `apps/cliproxy`, `apps/broker`, and `packages/cli` cliproxy commands |

**CLI Commands**

| File                                          | Role                                                          |
| --------------------------------------------- | ------------------------------------------------------------- |
| `packages/cli/src/commands/<app>/<action>.ts` | Per-app subcommand (status, deploy, …)                        |
| `packages/cli/src/commands/<app>/index.ts`    | Command-group barrel (`register<App>Commands`)                |
| `packages/cli/src/commands/status.ts`         | Unified cross-app status dashboard                            |
| `packages/cli/src/commands/mcp.ts`            | MCP stdio bridge + `MCP_ALLOWLIST`                            |
| `packages/cli/src/lib/action-ctx.ts`          | `ActionCtx` — MCP-capturable action context                   |
| `packages/shared/server/droplet-helpers.ts`   | Shared SSH/SCP/DigitalOcean helpers (also used by VPN deploy) |

**Config**

| File                     | Role                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `package.json`           | Workspaces, root `provision:*` / `deploy:*` / `test` / `lint` scripts |
| `eslint.config.ts`       | ESLint via `@bfra.me/eslint-config`                                   |
| `tsconfig.json`          | TypeScript via `@bfra.me/tsconfig`                                    |
| `.github/renovate.json5` | Renovate config (incl. `apps/*/upstream.json` custom manager)         |

**Workflow Scripts**

| File | Role |
| --- | --- |
| `packages/cli/scripts/reconcile-autoheal-reports.ts` | Repo-local daily report reconciler; invoked only by the daily-equivalent path of the `fro-bot` job, never published |
| `packages/cli/scripts/reconcile-autoheal-reports.test.ts` | Colocated behavior tests (fake `fetch` boundary, pagination, readback, fail-closed paths) |
| `packages/cli/scripts/prune-untagged-packages.ts` | Repo-local GHCR untagged-version pruner; dry-run unless `--apply`, invoked only by `prune-packages.yaml`, never published |
| `packages/cli/scripts/prune-untagged-packages.test.ts` | Colocated behavior tests (fake `fetch` boundary, pagination, manifest-child gates, abort codes) |
| `packages/cli/scripts/deploy-gate-notify.ts` | Repo-local deploy-gate Discord notifier; zero-dependency, always exits 0, invoked only by the `notify` job of each `deploy-<app>.yaml`, never published |
| `packages/cli/scripts/deploy-gate-notify.test.ts` | Colocated behavior tests (fake `fetch` boundary, message rendering, retry and failure paths) |
| `packages/cli/scripts/traces-monitor.ts` | Repo-local trace stack health probe and alert reconciler; invoked only by `traces-monitor.yaml`, never published |
| `packages/cli/scripts/volume-backup.ts` | The daily volume snapshot, age-based prune and alert reconciler engine, bound to an app by a profile; never published |
| `packages/cli/scripts/traces-backup.ts` | The trace stack's binding of the engine; invoked only by `traces-backup.yaml` |
| `packages/cli/scripts/vault-backup.ts` | The secret store's binding of the engine; invoked only by `vault-backup.yaml`, holds no OpenBao or deploy credential |
| `packages/cli/scripts/build.ts` | CLI bundle build (public deps external, `@marcusrbrown/infra-shared` inlined, `known_hosts` asset) |

**Tests / CI**

| File                                   | Role                                                       |
| -------------------------------------- | ---------------------------------------------------------- |
| `**/*.test.ts`                         | Colocated tests (mock at boundaries: `fetch`, `Bun.spawn`) |
| `packages/cli/src/conventions.test.ts` | Executable convention enforcement                          |
| `.github/workflows/deploy.yaml`        | Deploy router (paths-filter → per-app deploy)              |
| `.github/workflows/deploy-<app>.yaml`  | Gated per-app deploy                                       |

## Naming Conventions

- **Scripts**: TypeScript run via `bun run`. Exactly two approved Bash scripts: `apps/keeweb/deploy.sh` and `apps/umami/retention.sh` (allowlisted in `packages/cli/src/conventions.test.ts`).
- **Tests**: colocated `*.test.ts` beside source. Fixtures in `__fixtures__/`, snapshots in `__snapshots__/`. Use `NO_COLOR=1` for deterministic subprocess snapshots.
- **CLI command modules**: `packages/cli/src/commands/<app>/<action>.ts` (e.g. `status.ts`, `deploy.ts`) + a barrel `index.ts` exporting `register<App>Commands`.
- **Host validators**: `host.ts` (deploy-side under `apps/<name>/src/`, CLI-side under `packages/cli/src/commands/<app>/`).
- **Workflows**: `.yaml` extension (not `.yml`); deploy workflows `deploy-<app>.yaml`.
- **Bun script guards**: scripts exporting functions for tests gate top-level execution with `if (import.meta.main)`.
- **Repo-local workflow scripts**: live under `packages/cli/scripts/` beside a colocated `*.test.ts` (e.g. `reconcile-autoheal-reports.ts`, `deploy-gate-notify.ts`); they are excluded from `packages/cli/package.json` `files` and `exports` and from the build entrypoint, and are invoked only by their owning workflow.

## Where to Add New Code

Mechanical layout; for the integration rationale see [`ARCHITECTURE.md`](ARCHITECTURE.md).

- **New app** → `apps/<name>/` mirroring `apps/cliproxy/` (Docker Compose on DigitalOcean) or `apps/vpn/` (native systemd on AWS Lightsail): Compose config or deploy script, `src/deploy.ts`, `server/provision.ts` (new apps use `provision.ts`; existing DigitalOcean apps keep `provision-droplet.ts`), `src/host.ts`, `AGENTS.md`. Add to `package.json` `workspaces` + `provision:<name>`/`deploy:<name>` scripts; run `bun install` to refresh `bun.lock`.
- **New operator-only tool (no deploy)** → mirror `apps/agent/`: `private: true`, `server/provision.ts` only — no `src/deploy.ts`, `src/host.ts`, deploy workflow, or GitHub Environment. Add `provision:<name>` to root `package.json` scripts.
- **New repo-local workflow script** → `packages/cli/scripts/<name>.ts` + colocated test; keep it out of `packages/cli/package.json` `files`/`exports` and the CLI registration, and invoke it only from its owning workflow.
- **New CLI command** → `packages/cli/src/commands/<app>/<action>.ts` + colocated test; export it from the group's `index.ts` barrel.
- **New shared helper** → `packages/shared/server/droplet-helpers.ts` + colocated test (or `packages/shared/cliproxy/management.ts` for CLIProxyAPI management-API helpers).
- **New test** → colocate `*.test.ts` beside the source; fixtures/snapshots in `__fixtures__/`/`__snapshots__/`.
- **New workflow** → `.github/workflows/<name>.yaml`, SHA-pinned actions with `# vX.Y.Z`; for a deploy, copy a `deploy-<app>.yaml` and wire it into `deploy.yaml`'s paths-filter.
- **New docs page** → `docs/<brainstorms|plans|solutions>/`; solutions carry YAML frontmatter.
