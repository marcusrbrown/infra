# @marcusrbrown/infra

[![npm version](https://img.shields.io/npm/v/@marcusrbrown/infra?style=flat-square)](https://www.npmjs.com/package/@marcusrbrown/infra) [![npm downloads](https://img.shields.io/npm/dm/@marcusrbrown/infra?style=flat-square)](https://www.npmjs.com/package/@marcusrbrown/infra)

Infrastructure management CLI — deploy automation, health checks, and MCP bridge.

> **Requires [Bun](https://bun.sh) 1.3.6 or later** — this package ships TypeScript source with a `#!/usr/bin/env bun` shebang.

## Install

```bash
bun add -g @marcusrbrown/infra
```

Or run directly:

```bash
bunx @marcusrbrown/infra --help
```

## Commands

### KeeWeb

Manage the KeeWeb static-site deployment on `box.heatvision.co`.

| Subcommand      | Description                                                                     |
| --------------- | ------------------------------------------------------------------------------- |
| `keeweb status` | HTTP reachability, last deploy timestamp, SHA-256 content hash vs local `dist/` |
| `keeweb deploy` | Trigger deployment (GitHub Actions by default; `--local` for direct SSH)        |
| `keeweb open`   | Open the KeeWeb site in the default browser                                     |

```bash
bunx @marcusrbrown/infra keeweb status
bunx @marcusrbrown/infra keeweb deploy              # GitHub Actions workflow
bunx @marcusrbrown/infra keeweb deploy --local       # deploy directly via SSH
bunx @marcusrbrown/infra keeweb deploy --local --nginx  # include nginx config
bunx @marcusrbrown/infra keeweb open
```

### Agent

Configure model credentials for the Fro Bot agent, wire the optional S3 durable-storage handoff, and publish Systematic routing profiles.

| Subcommand | Description |
| --- | --- |
| `agent setup` | Interactive wizard to configure generalized agent model-credential secrets/variables |
| `agent storage --repo OWNER/REPO --manifest FILE` | Verify the provisioned S3 handoff and wire GitHub storage values. `--profile single-workflow` (default) writes four variables plus two key secrets from `--key-file` after verifying the Fro Bot workflow on the default branch (`--write-workflow DIR` is a separate local-only edit step that writes nothing to GitHub or AWS); `--profile fro-bot-storage` writes five non-secret variables for the OIDC role; `agent storage teardown --identity-only` retires one profile's identity and own values for migration |
| `agent storage teardown --repo OWNER/REPO --manifest FILE` | Unwire the S3 variables (and secrets) and remove the repo-scoped storage resources; the profile comes from the manifest |
| `agent plugin systematic` | Publish a Systematic routing profile from your user config as each named repository's `FRO_BOT_SYSTEMATIC_CONFIG` variable (`--repo` and `--profile` are both required), and report whether each `fro-bot/agent` step passes it |

```bash
bunx @marcusrbrown/infra agent setup
bunx @marcusrbrown/infra agent setup --repo owner/repo --harness opencode --key sk-existing --force
bunx @marcusrbrown/infra agent storage --repo owner/repo --manifest handoff.json --key-file KEYFILE --write-workflow ~/src/owner/repo
bunx @marcusrbrown/infra agent storage --repo owner/repo --manifest handoff.json --key-file KEYFILE --plan  # report without mutating
bunx @marcusrbrown/infra agent storage --repo owner/repo --manifest handoff.json --profile fro-bot-storage  # OIDC profile
bunx @marcusrbrown/infra agent storage teardown --repo owner/repo --manifest handoff.json
bunx @marcusrbrown/infra agent plugin systematic --repo owner/repo --profile mixed --plan  # validate and report without writing
bunx @marcusrbrown/infra agent plugin systematic --repo owner/repo --profile mixed  # publish the profile
```

### CLIProxyAPI

Manage the CLIProxyAPI proxy on `cliproxy.fro.bot`.

| Subcommand             | Description                                                              |
| ---------------------- | ------------------------------------------------------------------------ |
| `cliproxy status`      | HTTP reachability, usage stats, version                                  |
| `cliproxy models`      | List models served at /v1/models; optional `[provider]` filter           |
| `cliproxy deploy`      | Trigger deployment (GitHub Actions by default; `--local` for direct SSH) |
| `cliproxy config`      | Get or set proxy configuration via the management API                    |
| `cliproxy keys`        | List, add, or remove API keys via the management API                     |
| `cliproxy login`       | Authenticate a provider (claude or codex) via SSH                        |
| `cliproxy monitor`     | Probe Anthropic auth and send issue/Discord transition alerts            |
| `cliproxy open`        | Open an interactive TUI via SSH                                          |
| `cliproxy reset-quota` | Reset quota for a CLIProxyAPI auth record                                |
| `cliproxy setup`       | Interactive wizard to onboard a repo to CLIProxyAPI                      |

```bash
bunx @marcusrbrown/infra cliproxy status
bunx @marcusrbrown/infra cliproxy models
bunx @marcusrbrown/infra cliproxy models anthropic
bunx @marcusrbrown/infra cliproxy deploy
bunx @marcusrbrown/infra cliproxy config get
bunx @marcusrbrown/infra cliproxy config set
bunx @marcusrbrown/infra cliproxy keys list
bunx @marcusrbrown/infra cliproxy keys add
bunx @marcusrbrown/infra cliproxy keys remove
bunx @marcusrbrown/infra cliproxy login claude
bunx @marcusrbrown/infra cliproxy login codex
bunx @marcusrbrown/infra cliproxy monitor
bunx @marcusrbrown/infra cliproxy open
bunx @marcusrbrown/infra cliproxy reset-quota
bunx @marcusrbrown/infra cliproxy setup
bunx @marcusrbrown/infra cliproxy setup --repo OWNER/REPO --harness opencode
```

### Broker

Manage the OIDC credential broker on `broker.fro.bot`.

| Subcommand      | Description                                                              |
| --------------- | ------------------------------------------------------------------------ |
| `broker status` | HTTP reachability via `/healthz`                                         |
| `broker deploy` | Trigger deployment (GitHub Actions by default; `--local` for direct SSH) |
| `broker logs`   | Stream broker service logs (`--tail N` to limit lines)                   |

```bash
bunx @marcusrbrown/infra broker status
bunx @marcusrbrown/infra broker deploy
bunx @marcusrbrown/infra broker logs --tail 100
```

### Traces

Manage the trace collection stack (host `traces.fro.bot`; ingest open). The service logs, the tunnel and the sender tokens reach trace content or live credentials, so only `traces status` is exposed over MCP.

| Subcommand | Description |
| --- | --- |
| `traces status` | SSH health check: compose service states and the health reporter verdict (`--json` for machine output) |
| `traces deploy` | Trigger deployment (GitHub Actions by default; `--local` for direct SSH) |
| `traces logs [service]` | Stream a service's logs (`--tail N`); logs can contain trace content |
| `traces open` | Open an SSH tunnel to Langfuse (`localhost:3000`) and Grafana (`localhost:3001`) until Ctrl-C |
| `traces open --background` (`--bg`) | The same tunnel in the background: returns once both ports forward, and stays open after the terminal closes |
| `traces close` | Close the background tunnel |
| `traces ingest hold` | Hold the public ingest route at once; every ingest path answers 503 |
| `traces ingest open` | Open the ingest route; refuses unless the health verdict is passing |
| `traces ingest status` | Show the configured and observed ingest state and the health verdict |
| `traces sender add <group>` | Issue a sender token for a group and hand it over once |
| `traces sender list` | List tokens per group by fingerprint and creation date, never the token |
| `traces sender revoke [group] [fingerprint]` | Revoke one token, or every token with `--all`, and prove it is refused |

```bash
bunx @marcusrbrown/infra traces status
bunx @marcusrbrown/infra traces deploy
bunx @marcusrbrown/infra traces ingest hold
bunx @marcusrbrown/infra traces sender list
```

### Gateway

Manage the Fro Bot gateway on `gateway.fro.bot`.

| Subcommand        | Description                                                              |
| ----------------- | ------------------------------------------------------------------------ |
| `gateway status`  | SSH health check, `docker compose ps` service states                     |
| `gateway deploy`  | Trigger deployment (GitHub Actions by default; `--local` for direct SSH) |
| `gateway logs`    | Stream gateway service logs (`--tail N` to limit lines)                  |
| `gateway backup`  | Pull mitmproxy CA cert + key as a tarball (`--include-ca`)               |
| `gateway restore` | Restore CA from a tarball (`--include-ca --input FILE`)                  |

```bash
bunx @marcusrbrown/infra gateway status
bunx @marcusrbrown/infra gateway deploy
bunx @marcusrbrown/infra gateway logs gateway --tail 100
bunx @marcusrbrown/infra gateway backup --include-ca
bunx @marcusrbrown/infra gateway restore --include-ca --input backup.tar.gz
```

### Umami

Manage the Umami analytics deployment on `metrics.fro.bot`.

| Subcommand     | Description                                                              |
| -------------- | ------------------------------------------------------------------------ |
| `umami status` | SSH health check, `docker compose ps` service states                     |
| `umami deploy` | Trigger deployment (GitHub Actions by default; `--local` for direct SSH) |
| `umami logs`   | Stream umami service logs (`--tail N` to limit lines)                    |

```bash
bunx @marcusrbrown/infra umami status
bunx @marcusrbrown/infra umami deploy
bunx @marcusrbrown/infra umami logs --tail 50
```

### Dashboard

Manage the Fro Bot operator dashboard.

| Subcommand         | Description                                                              |
| ------------------ | ------------------------------------------------------------------------ |
| `dashboard status` | SSH health check, `docker compose ps` service states                     |
| `dashboard deploy` | Trigger deployment (GitHub Actions by default; `--local` for direct SSH) |
| `dashboard logs`   | Stream dashboard service logs (`--tail N` to limit lines)                |

```bash
bunx @marcusrbrown/infra dashboard status
bunx @marcusrbrown/infra dashboard deploy
bunx @marcusrbrown/infra dashboard deploy --image-version 2026.06.47  # pin a CalVer release
bunx @marcusrbrown/infra dashboard logs dashboard --tail 100
```

### VPN

Manage the WireGuard VPN egress box.

| Subcommand                 | Description                                                              |
| -------------------------- | ------------------------------------------------------------------------ |
| `vpn status`               | SSH health check, `wg show wg0` interface state                          |
| `vpn deploy`               | Trigger deployment (GitHub Actions by default; `--local` for direct SSH) |
| `vpn logs`                 | Stream WireGuard logs (`--tail N` to limit lines)                        |
| `vpn client add <name>`    | Generate a keypair, assign a tunnel IP, write the client `.conf`         |
| `vpn client list`          | List peers (name, tunnel IP, public key)                                 |
| `vpn client remove <name>` | Remove a peer                                                            |

```bash
bunx @marcusrbrown/infra vpn status
bunx @marcusrbrown/infra vpn deploy
bunx @marcusrbrown/infra vpn deploy --local --force-server-key  # rotates the server key, invalidates all client configs
bunx @marcusrbrown/infra vpn logs --tail 100
bunx @marcusrbrown/infra vpn client add laptop
bunx @marcusrbrown/infra vpn client list
bunx @marcusrbrown/infra vpn client remove laptop
```

### Operator session

```bash
bunx @marcusrbrown/infra auth status          # no Touch ID, no network
bunx @marcusrbrown/infra auth status --json
bunx @marcusrbrown/infra login                # Touch ID, GitHub, authenticator code
```

`auth status` says whether the operator session is `active` (with its expiry and the minutes left), `expired`, `signed-out` or `unknown`. It exits 0 only when active (2 expired, 3 signed out, 4 unknown), so `infra auth status && ...` works. It reads a local, non-secret record (`~/.config/infra/operator-session.json`). The record is only a display aid: it can be wrong until the next command that uses the session, and it never affects whether a command runs. A session from before the record existed shows as signed out until the next `login` or command that uses it.

### Unified Status

```bash
bunx @marcusrbrown/infra status          # all deployments
bunx @marcusrbrown/infra status --json   # schema-versioned typed observations
```

The table has one row per app and the columns `App | Reachability | Container | Deploy | End-to-end | Resource`. Each cell is the worst result of that kind (`pass`, `fail`, `unknown`, `not measured`), and `—` marks a kind the app does not declare. Deploy and End-to-end read `not measured` until their readers land.

`status --json` prints `{schemaVersion, generatedAt, apps}`. Each entry in `apps` has `app`, `observations` and `facts`. An observation has `id`, `kind`, `result`, `observedAt` (null when `not_measured`), `source` and an optional bounded `detail`. `unknown` means the check could not decide; `not_measured` means it was never attempted (for example, a missing host variable). A failing collector makes only its own observations `unknown`. `facts` holds non-check values: versions, content hash, usage, last deploy, and the gateway's `workspace` memory status. The exit code is always 0; read the JSON for health. The per-app `<app> status --json` output is unchanged.

### MCP Bridge

Starts a stdio MCP server exposing a read-only allowlist of exactly 12 read-only commands as tools: `gateway status`, `cliproxy status`, `cliproxy models`, `keeweb status`, `umami status`, `dashboard status`, `vpn status`, `broker status`, `traces status`, `vault status`, `auth status`, and unified `status`. Every mutating command is deliberately excluded from the allowlist.

```bash
bunx @marcusrbrown/infra mcp
```

See `packages/cli/AGENTS.md` for the MCP allowlist and tool-exposure rules.

## License

MIT
