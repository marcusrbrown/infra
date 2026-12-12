# @marcusrbrown/infra CLI

Published to npm as [`@marcusrbrown/infra`](https://www.npmjs.com/package/@marcusrbrown/infra). Run via `bunx @marcusrbrown/infra`. Built with [goke](https://github.com/remorses/goke) + Zod. Exposes commands as MCP tools via `@goke/mcp` (see `.agents/skills/goke/SKILL.md`).

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Add keeweb command | `src/commands/keeweb/<name>.ts` | Export `register<Name>(cli)`, add to keeweb/index.ts barrel |
| Add cliproxy command | `src/commands/cliproxy/<name>.ts` | Export `register<Name>(cli)`, add to cliproxy/index.ts barrel |
| Add standalone command | `src/commands/<name>.ts` | Export `register<Name>(cli)`, import directly in cli.ts |
| Modify CLI skeleton | `src/cli.ts` | Barrel imports + standalone commands, parse pattern |
| Modify unified status | `src/commands/status.ts` | Registers `status` plus the snapshot and history-locate subcommands |
| Write public status history | `src/commands/status-snapshot.ts` | `status snapshot`; registered through `registerStatus(cli)` |
| Locate usable status history | `src/commands/status-history-locate.ts` | `status history-locate`; registered through `registerStatus(cli)` |
| Onboard new repo | `bunx @marcusrbrown/infra agent setup` | Generalized interactive wizard or `--key --repo --harness` flags; `cliproxy setup` remains a compatibility wrapper |
| Configure durable S3 storage | `bunx @marcusrbrown/infra agent storage` | `--profile single-workflow` (default): IAM-user readback, `FRO_BOT_S3_*` variables plus the two key secrets from `--key-file`, workflow verify/edit (`single-workflow.ts`, `--write-workflow DIR`); `--profile fro-bot-storage`: role readback, five variables, OIDC and Environment checks |
| Teardown durable S3 storage | `bunx @marcusrbrown/infra agent storage teardown` | Unwire variables (and secrets) and remove repo-scoped AWS resources; profile read from the manifest; retain state by default |
| Publish a Systematic routing profile | `bunx @marcusrbrown/infra agent plugin systematic --repo OWNER/REPO --profile NAME` | `src/commands/agent/plugin/`; publishes `FRO_BOT_SYSTEMATIC_CONFIG` from the user's `systematic.jsonc` to the named repositories; both flags are required; reports wiring via `checkSystematicWiring` in `setup-core/workflow-analyzer.ts` and checks the profile against the Systematic version each pinned `fro-bot/agent` loads (`plugin/systematic-version-check.ts`); runbook `docs/runbooks/agent-plugin-systematic.md` |
| Monitor provider routes | `bunx @marcusrbrown/infra cliproxy monitor` | Live probes of the Anthropic and OpenCode Go routes, each with its own GitHub issue and Discord transition alerts; CLI-only |
| Touch ID helper | `native/touchid-helper/main.swift`, `src/lib/auth/helper.ts` | Swift source shipped beside `dist/`; the wrapper builds it on first use and maps exit codes to a discriminated union |
| Operator session in the Keychain | `src/lib/auth/session-store.ts` | `save`, `release`, `confirm`, `clear`, `invalidate` over the helper; the only route to the stored session. A store keeps the session it released in process memory, so one command is one Touch ID prompt; `sharedSessionStore()` is the per-process instance every command uses |
| Sign in, sign out, revoke tokens | `src/commands/auth/{login,logout,revoke-all,status-token,reads}.ts` | `infra login`, `infra logout`, `infra auth revoke-all`, `auth status-token issue`, `list` and `revoke`, `auth reads`; registered by `registerAuthCommands`; none is in `MCP_ALLOWLIST`, each is denied in `opencode.jsonc` and listed in `SENSITIVE_MCP_COMMANDS` |
| Certificate SSH and the per-host flag | `src/lib/{cert-hosts,ssh-identity,status-ssh}.ts`, `packages/shared/server/{ssh-ca-trust,status-script}.ts` | `CERT_HOSTS` is the per-host switch: all eight flags (vault, umami, traces, gateway, dashboard, broker, cliproxy, vpn) are ON, since each host's cutover (records in `docs/runbooks/cert-ssh-cutover.md`). CI deploys connect with the injected `<APP>_SSH_KEY`; the vault host also keeps the offline kit key. The flag and the workstation static-key path are deleted after the last host (a follow-up). The preload in `src/test-preload.ts` turns every flag off under `bun test`; a test injects flags with `lib/cert-hosts-fixture.ts` (`NO_CERT_HOSTS`, `certHostsOn`). `openSshAccess` is the one seam: flag off keeps the static-key path exactly, flag on signs a per-command key (status role: user `infra-status`, no prompt; operator role: the host's login user, after Touch ID), passes `-F /dev/null -i key -o CertificateFile -o IdentitiesOnly=yes -o IdentityAgent=none -o ControlMaster=no -o ControlPath=none` (`access.args`: the operator's ssh config is never read, so a `Host *` block with `IdentityFile`, `CertificateFile`, `User` or `ControlMaster auto` cannot add a second identity or ride a master that would skip the certificate and outlive it; the private key and certificate are chmod 0600 before use), and removes the 0700 `/tmp/infra-ssh-*` directory (the ControlPath, `<dir>/cm`, lives there: macOS limits it to 104 bytes). A command that reuses one connection on purpose (`traces` sessions, `gateway restore`) uses `access.identityArgs` (which still carries `-F /dev/null`) and names its own `ControlPath` in a private directory, closed with `-O exit` before the directory goes; the flag-off static path is left as it was. `fetchStatusSections` is the status tier's single connection and parser (20s deadline, child killed on any failure); in unified `status`, the hosts of certificate-mode apps with no env value come from ONE bounded `config/hosts` read (`resolveStatusHosts`, `HOSTS_LOOKUP_DEADLINE_MS`) that runs beside the public probes, and a failed lookup becomes `unknown` with its reason (`hosts-timeout`, `hosts-denied`, `no-status-token`, ...) in each affected observation; the status script's section commands are pinned to the CLI constants in `src/lib/status-script-pins.test.ts` |
| Check certificate SSH on a disposable host | `scripts/verify-cert-ssh.ts` | Operator-run, never CI, never a real host; `--plan` lists every remote command and runs nothing; steps in `docs/runbooks/cert-ssh-disposable-host.md` |
| Store client | `src/lib/vault/{client,secrets,ssh-cert,status-token-file}.ts` | `openSession` picks the credential per command (status token file, Touch ID session, or neither in GitHub Actions); `readSecret`/`readHosts`; `signCertificate` |
| CLI tests | `src/cli.test.ts` | Snapshots in `src/__snapshots__/` |
| Command tests | `src/commands/<app>/<name>.test.ts` | Colocated alongside each command |
| Build the published CLI | `scripts/build.ts` | Local/CI bundle build; test in `scripts/build.test.ts` |
| Modify deploy-gate notifications | `scripts/deploy-gate-notify.ts` | Repo-local Discord notifier used by each deploy workflow; test in `scripts/deploy-gate-notify.test.ts` |
| Prune orphaned GHCR versions | `scripts/prune-untagged-packages.ts` | Manual `prune-packages.yaml` workflow; dry-run by default, explicit `--apply` for deletion |
| Modify daily autoheal reconciler | `scripts/reconcile-autoheal-reports.ts` | Repo-local workflow code invoked by `.github/workflows/fro-bot.yaml`; test in `scripts/reconcile-autoheal-reports.test.ts` |

## COMMAND PATTERN

Commands are organized by app in `src/commands/<app>/<action>.ts`. Each barrel (`index.ts`) exports a single `register<App>Commands(cli)` function. Standalone commands sit at `src/commands/` root. The status subcommands also live at that root, but `registerStatus(cli)` registers them; do not register them a second time in `cli.ts`.

```text
src/commands/
├── keeweb/
│   ├── index.ts      → registerKeewebCommands(cli)
│   ├── status.ts     → registerKeewebStatus(cli)
│   ├── deploy.ts     → registerKeewebDeploy(cli)
│   └── open.ts       → registerKeewebOpen(cli)
├── cliproxy/
│   ├── index.ts      → registerCliproxyCommands(cli)
│   ├── status.ts     → registerCliproxyStatus(cli)
│   ├── models.ts     → registerCliproxyModels(cli)
│   ├── deploy.ts     → registerCliproxyDeploy(cli)
│   ├── config.ts     → registerCliproxyConfig(cli)
│   ├── keys.ts       → registerCliproxyKeys(cli)
│   ├── login.ts      → registerCliproxyLogin(cli)
│   ├── monitor.ts    → registerCliproxyMonitor(cli)
│   ├── open.ts       → registerCliproxyOpen(cli)
│   ├── reset-quota.ts → registerCliproxyResetQuota(cli)
│   └── setup.ts      → registerCliproxySetup(cli)  (uses @clack/prompts)
├── agent/
│   ├── index.ts      → registerAgentCommands(cli)
│   ├── setup.ts      → registerAgentSetup(cli) (generalized model-credential setup)
│   ├── storage.ts    → registerAgentStorageCommand(cli) (S3 variable/secret wiring + teardown, both profiles)
│   ├── plugin/       → registerAgentPluginCommands(cli)
│   │   ├── index.ts           → barrel for the plugin group
│   │   ├── systematic.ts      → registerAgentPluginSystematic(cli) (profile sync + wiring report)
│   │   ├── systematic-profile.ts → profile payload build and validation
│   │   └── systematic-version-check.ts → per-repository check against the Systematic the pinned agent loads
│   ├── single-workflow.ts → single-workflow profile: workflow/composite verifier, in-place YAML editor, unified diff
│   ├── workflow-verify.ts → effective workflow/environment contract verifier (fro-bot-storage profile)
│   └── setup-core/   → shared setup implementation used by agent and cliproxy
├── auth/
│   ├── index.ts      → registerAuthCommands(cli)
│   ├── login.ts      → registerLogin(cli)
│   ├── logout.ts     → registerLogout(cli)
│   ├── revoke-all.ts → registerRevokeAll(cli)
│   ├── status-token.ts → registerStatusToken(cli)
│   └── reads.ts      → registerReads(cli)
├── broker/
│   ├── index.ts      → registerBrokerCommands(cli)
│   ├── status.ts     → registerBrokerStatus(cli)
│   ├── deploy.ts     → registerBrokerDeploy(cli)
│   └── logs.ts       → registerBrokerLogs(cli)
├── traces/
│   ├── index.ts      → registerTracesCommands(cli)
│   ├── status.ts     → registerTracesStatus(cli)
│   ├── deploy.ts     → registerTracesDeploy(cli)
│   ├── logs.ts       → registerTracesLogs(cli)
│   ├── open.ts       → registerTracesOpen(cli)
│   ├── ingest.ts     → registerTracesIngest(cli)  (traces ingest hold|open|status)
│   ├── sender.ts     → registerTracesSender(cli)  (traces sender add|list|revoke)
│   ├── token-common.ts → token, void-line, scrub/guarded, proof-loop and `gh secret set` helpers shared by sender and reader
│   ├── reader.ts     → registerTracesReader(cli)  (traces reader add|list|revoke)
│   └── reader-backend.ts → registerTracesReaderBackend(cli)  (traces reader backend langfuse|grafana|status)
├── gateway/
│   ├── index.ts      → registerGatewayCommands(cli)
│   ├── status.ts     → registerGatewayStatus(cli)
│   ├── deploy.ts     → registerGatewayDeploy(cli)
│   ├── logs.ts       → registerGatewayLogs(cli)
│   ├── backup.ts     → registerGatewayBackup(cli)
│   └── restore.ts    → registerGatewayRestore(cli)
├── dashboard/
│   ├── index.ts      → registerDashboardCommands(cli)
│   ├── status.ts     → registerDashboardStatus(cli)
│   ├── deploy.ts     → registerDashboardDeploy(cli)
│   └── logs.ts       → registerDashboardLogs(cli)
├── umami/
│   ├── index.ts      → registerUmamiCommands(cli)
│   ├── status.ts     → registerUmamiStatus(cli)
│   ├── deploy.ts     → registerUmamiDeploy(cli)
│   └── logs.ts       → registerUmamiLogs(cli)
├── vault/
│   ├── index.ts      → registerVaultCommands(cli)
│   ├── status.ts     → registerVaultStatus(cli)
│   ├── deploy.ts     → registerVaultDeploy(cli)
│   ├── unseal.ts     → registerVaultUnseal(cli)
│   ├── configure.ts  → registerVaultConfigure(cli)
│   └── snapshot-token.ts → registerVaultSnapshotToken(cli)
├── vpn/
│   ├── index.ts      → registerVpnCommands(cli)
│   ├── status.ts     → registerVpnStatus(cli)
│   ├── deploy.ts     → registerVpnDeploy(cli)
│   ├── logs.ts       → registerVpnLogs(cli)
│   └── client.ts     → registerVpnClient(cli)  (add|list|remove)
├── status.ts         → registerStatus(cli)  (top-level unified dashboard)
├── status-snapshot.ts → registerStatusSnapshot(cli) (called by registerStatus)
├── status-history-locate.ts → registerStatusHistoryLocate(cli) (called by registerStatus)
└── mcp.ts            → registerMcp(cli)
```

Space-separated subcommands: `cli.command('keeweb status', '...')`. Zod schemas for typed options. Global `--verbose` accessible in all command actions.

## CONVENTIONS

- `import type` for goke type imports — `import type {goke} from 'goke'`
- Async actions: `cli.parse(process.argv, {run: false})` + `await cli.runMatchedCommand()` with try/catch
- Shell out to `gh` CLI for GitHub API (not octokit) — `Bun.spawn(['gh', ...])`
- Parse `gh` JSON output through Zod schemas before use
- Exception: the status readers (`src/status/github-api.ts`, `status snapshot`, `status history-locate`) call the GitHub REST API directly with `GITHUB_TOKEN`/`GH_TOKEN`, read-only, so the snapshot runs in Actions without depending on `gh`
- Exception: `cliproxy status` also makes two tokenless reads on `main`: the Go tracked settings (`GO_SETTINGS_URL`, read first; a route that is off on `main` makes no other request) and the OpenCode Go privacy snapshot (`GO_SNAPSHOT_URL`, read after the live model list), both in `src/commands/cliproxy/go-snapshot.ts`. Each reads one fixed URL built from constants, never from input or environment, sends no `Authorization` header or any other credential, makes one attempt bounded in time (the timeout covers the body) and size (128 KiB, 4 KiB for settings), and passes the body through the strict `parseSnapshot` or `parseSettings` parser; a failed read falls back to the bundled copy and the output says so. `cliproxy monitor` makes neither read.
- SHA-256 via `Bun.CryptoHasher('sha256')`
- Exception: the traces token fingerprint code (`src/commands/traces/token-common.ts`, `apps/traces/reader-gate/tokens.ts`) uses `node:crypto` `createHash`; the digest is identical
- Resolve paths with `import.meta.dir` + `path.resolve()` — validate existence before use
- **Management API**: Commands import shared helpers from `@marcusrbrown/infra-shared/cliproxy/management` (`managementHeaders`, `requestJson`, `HTTP_TIMEOUT_MS`, `parseManagementKeyList`, plus the `oauth-model-alias` helpers) for authenticated JSON requests against `/v0/management/*`. Auth header is `x-management-key` (not `Authorization: Bearer`). These primitives live in `packages/shared` so both the CLI commands and `apps/cliproxy` deploy share one source of truth (the published CLI inlines `infra-shared` at build time). Other per-file local helpers (e.g., `extractErrorMessage` 1-liners) stay local until they hit the same shared-use threshold.
- **`@clack/prompts`**: Scoped to the generalized `agent setup` flow and its `cliproxy setup` compatibility wrapper, plus one exception: `traces reader backend langfuse` asks for the Langfuse Viewer key pair with a hidden `password` prompt so the key never sits in argv or the environment, and without a terminal reads one `<public>:<secret>` line from stdin instead. `login` reads the authenticator code at the same hidden prompt (`src/lib/prompt-hidden.ts`, which wraps `password`), and refuses without a terminal. All other commands remain non-interactive for CI/script compatibility. Import `intro`, `outro`, `text`, `select`, `confirm`, `spinner`, `note`, `isCancel`, `cancel` from `@clack/prompts`. Every prompt result MUST be checked with `isCancel()` — `cancel()` + `process.exit(0)` on cancellation. `multiselect` from `@clack/prompts` is also used in setup for the provider selection step — this is the only command that imports `multiselect`. Other commands needing operator-facing notices (e.g., `cliproxy login codex`'s anti-phishing reminder) emit plain `console.log` blocks — keeps the CI/script-safe surface uniform.
- **`cliproxy login codex`**: Supported providers are `claude` and `codex`, derived from a single `PROVIDER_FLAGS` constant. Codex uses the device-code flow (`--codex-device-login`); the browser-OAuth callback can't traverse SSH without port forwarding. Before establishing SSH for the codex provider, the action prints an anti-phishing notice instructing the operator to verify the device-code URL points to `openai.com`. Provider validation uses `Object.prototype.hasOwnProperty.call()` to reject prototype-chain keys (`__proto__`, `constructor`, `hasOwnProperty`). Login remains excluded from the MCP allowlist (interactive OAuth + TTY requirement).
- **Packaging**: Published CLI entrypoint is the built `dist/cli.js` bundle with `#!/usr/bin/env bun` shebang; `dist/` includes the pinned known_hosts asset. The only shipped TypeScript source is `src/commands/vpn/peers.ts`, exported as `./vpn/peers`. The Touch ID helper's Swift source, `native/touchid-helper/main.swift`, also ships as a file (listed in `package.json` `files`, checked by `scripts/build.ts` and `scripts/build.test.ts`); it is not bundled, and the CLI compiles it on the operator's Mac on first use. Requires `engines.bun >= 1.3.6`: `agent plugin systematic` parses the operator's JSONC config with `Bun.JSONC`, which first shipped in 1.3.6 (https://bun.com/blog/release-notes/bun-v1.3.6). The bundle also fails to start on 1.0.30 and earlier (`styleText` is missing from `util`), and `--env-file` (see local-deploy below) needs 1.0.12.
- **Local TypeScript deploy commands** (`<app> deploy --local`): build the command with `getAppLocalDeployCommand` or `getScriptLocalDeployArgv` from `src/lib/local-deploy.ts`, never an inline `['bun', ...]`. They run the entry script on `process.execPath` (the Bun that runs the CLI, never `bun` from PATH, which can be an older Bun that exits 0 without running anything) with `--env-file=/dev/null`, so a `.env` beside it cannot reach the child past the allowlisted env. Do not switch to `--no-env-file`: Bun before 1.3.3 ignores it silently and still loads `.env`. `--env-file=/dev/null` is hermetic from Bun 1.0.12 (checked up to 1.4.5, macOS and Linux). Each TypeScript deploy's test runs the real argv against a stub script with a sentinel `.env` (`src/lib/local-deploy-fixture.ts`). KeeWeb instead runs its Bash `deploy.sh` with an allowlisted environment.
- **`--dry-run` semantics**: Previews the planned action without applying it. Commands can still check prerequisites: remote deploy previews may require `gh`, local previews may require the deploy script, and `agent storage --dry-run` verifies the handoff before reporting planned writes.
- **`cliproxy setup --providers <list>`**: Comma-separated provider list — any of `anthropic`, `openai` and `opencode-go`. Default: `anthropic`. Multi-provider requires `--model`. Interactive mode shows a multiselect (anthropic pre-checked; openai and opencode-go opt-in).
- **`cliproxy setup --model <provider/model-id>`**: Explicit model override. Format: `<provider>/<model-id>` (strict regex, trailing dot/hyphen rejected). Required in non-interactive mode when `--providers` selects multiple providers. Single-provider non-interactive runs use the provider's default (`anthropic/claude-sonnet-4-6`, `openai/gpt-5.4-mini` or `opencode-go/glm-5.3`). An `opencode-go/<id>` model must be listed by `/v1/models` with `owned_by: opencode-go`; otherwise setup tells you to run `cliproxy deploy`.
- **`cliproxy setup --force`**: Authorizes overwriting existing GitHub secret values (OPENCODE_AUTH_JSON, OPENCODE_CONFIG, FRO_BOT_MODEL) in non-interactive mode. Does NOT rotate the underlying CLIProxyAPI proxy bearer token — that's preserved byte-for-byte when `--key` is supplied. Both gate paths (the provider-change pre-gate `confirmDestructiveProviderChange` and the collision-check gate) thread the same wording.
- **`cliproxy setup --ack-key-reuse`**: Required in non-interactive mode when `--key` is supplied for a repo that already has `OPENCODE_AUTH_JSON` set. The CLI cannot verify the supplied bearer token matches the one inside the existing secret (GitHub secrets are write-only); the flag is the explicit operator acknowledgment. Interactive mode prompts for the same confirmation instead. No-op on fresh-repo bootstrap (no existing OPENCODE_AUTH_JSON) and when `--key` is omitted (wizard mints a new key).
- **`cliproxy setup --dry-run`**: Preview planned secrets without probing the proxy or mutating any secrets. Safe to run anywhere.
- **`cliproxy setup --verify-smoke`**: Opt-in post-mutation smoke test. Triggers the target repo's workflow and polls for completion with a 5-minute bounded poll. Non-blocking — setup succeeds even if smoke test fails.
- **`--force-config` (cliproxy deploy)**: Override the safe default that skips uploading `config.yaml` when it exists on the server. Wipes runtime API keys — print a WARNING when set.
- **`--output <file>` (cliproxy config get)**: Write JSON to a file with `0600` perms instead of stdout. Wraps `Bun.write` + `chmod` in try/catch.
- **Fire-and-forget opens**: `keeweb open` and `cliproxy open` spawn the child process without awaiting `child.exited` — prevents blocking on Linux `xdg-open` or long-lived SSH sessions. Close stdin immediately after spawn.
- **Stdin piping for secrets**: When `cliproxy setup` passes an API key to `gh secret set`, use `Bun.spawn` stdin pipe instead of `--body` CLI arg. The key never appears in `ps` output.
- **Compensating delete**: `cliproxy setup` wraps key creation in try/catch. On failure after a key was created, best-effort `DELETE /v0/management/api-keys?value=<key>` to avoid phantom keys. Error messages scrub key material.
- **Repo-local scripts**: `scripts/build.ts` builds the CLI locally and in CI. The operational workflow helpers are `scripts/deploy-gate-notify.ts`, `scripts/prune-untagged-packages.ts`, and `scripts/reconcile-autoheal-reports.ts`. These helpers are not CLI commands, MCP tools, package exports, or published files (`package.json` `files` ships `dist` and `src/commands/vpn/peers.ts` only). Gate top-level execution with `import.meta.main`, parse GitHub responses with Zod behind an injectable `fetch` boundary, and never log tokens, report/comment bodies, secrets, or private cross-project text; emit one body-free machine-readable summary per terminal path. The pruner and reconciler fail closed on ambiguity. The deploy-gate notifier deliberately always exits 0, reporting skips/failures as warnings and summary data so notification delivery never blocks a deploy; it has no package imports and runs without `bun install`.
- **Tests**: colocated `*.test.ts`. Snapshots in `src/__snapshots__/`. Use `NO_COLOR=1` in subprocess env for deterministic output. Mock `fetch` and `Bun.spawn` at the boundary. Never spawn the real CLI for commands that launch browser (`keeweb open`) or SSH (`cliproxy open`) — test exported helpers and `--help` output only.

## MCP FIDELITY

The MCP server (`mcp.ts`) exposes a curated subset of commands as MCP tools via `@goke/mcp`. Two rules govern that surface and how actions must be written to participate in it.

**Allowlist authority (`src/commands/mcp.ts`).** The `MCP_ALLOWLIST` `Set` in `mcp.ts` is the **single source of truth** for which commands appear as MCP tools. Every excluded command has a one-line reason in the JSDoc block above the allowlist (deploy-trigger and destructive policy → permanently CLI-only per the #292 decision record at `docs/brainstorms/2026-08-29-mcp-approval-gating-v2-requirements.md`; #291 and #292 are closed, interactive TTY requirement, host-machine side effect). Adding a new MCP-capturable command means adding its name to the `Set` and confirming the action threads `ctx`; adding a CLI-only command means leaving the allowlist alone and documenting the exclusion reason in the JSDoc.

**Ctx threading for capturable commands.** Each command in the allowlist receives goke's per-action execution context as the last positional argument and **must** route every byte of output through `ctx`:

- `console.log(...)` → `ctx.console.log(...)`
- `console.error(...)` → `ctx.console.error(...)`
- `process.stdout.write(...)` → `ctx.process.stdout.write(...)`
- `process.stderr.write(...)` → `ctx.process.stderr.write(...)`
- `process.exit(code)` → `ctx.process.exit(code)`

Use the shared `ActionCtx` type from `src/lib/action-ctx.ts` — a structural subtype of `GokeExecutionContext` that captures exactly the surface actions consume. `createCapturedCtx()`, `expectCapturedToInclude()`, and `MockProcessExit` remain in `src/lib/mcp-ctx-fixture.ts` for test use only. Action bodies are exported as named functions (e.g., `gatewayStatusAction`, `cliproxyKeysListAction`) and the `.action(...)` callback delegates to them, so Tier-2 tests invoke actions directly with `createCapturedCtx()`.

**Current MCP surface = 10 read-only tools (all Mode A): the app status tools, the unified `status` tool, plus `cliproxy models`.** The `agent setup`, `agent storage`, and `agent storage teardown` commands are **source-gated out of `MCP_ALLOWLIST`** because they mutate GitHub/AWS configuration and require operator-controlled files, credentials, or environment approval. They are available through the direct CLI only. The existing mutating/secret-disclosing commands remain source-gated as well. The Mode B/C and mutation-verification guidance below documents the capture _contract_ and remains the bar for any future capturable command.

**Mode C (structured-return commands).** The structured-return contract: a command returns structured data alongside ctx-printed text so MCP consumers get both formatted output AND parseable JSON in the `CallToolResult`. Two commands were designed for it before being source-gated to CLI-only:

- `cliproxy keys list` returns the parsed API-key array (now CLI-only)
- `cliproxy config get` returns the parsed config object (now CLI-only; the `--output` path still returns the object even when also writing to disk)

Return values are plain data (arrays, objects) — never `{content: [...]}` shapes. `@goke/mcp` stringifies them and emits one text block per data plus one per captured stream. Extending Mode C is governed solely by the consolidated eligibility rule below (data-shape **and** exit-path constrained — transport source does not matter): mutations and complex orchestrations stay Mode A (text only). When in doubt, leave it Mode A; opening Mode C creates a contract MCP consumers may come to depend on.

**Failure-path parity for capturable actions.** Every allowlisted action must catch its expected operational failures (missing env vars, HTTP non-2xx, JSON parse errors, unsupported config fields) and write the reason to `ctx.console.error` before `ctx.process.exit(1)`. Do not rely on thrown exceptions for MCP-visible content — @goke/mcp may surface the exception text in the CallToolResult, but the format isn't guaranteed and operators looking at captured.stderr see nothing useful. Wrap the action body in try/catch when adding a new capturable command.

**Mode C eligibility is data-shape based AND exit-path constrained.** A command qualifies for Mode C only when it (1) produces bounded structured data the agent will parse — regardless of whether the data comes from a management API, an SSH command, a local file read, or a docker query — AND (2) signals all of its outcomes through the **return value**, never through `ctx.process.exit()`. The second constraint is a hard `@goke/mcp` contract, not a style preference: the wrapper packages the structured return only on the _normal return_ path (`buildCallToolResult`); any `ctx.process.exit(code)` throws `GokeProcessExit`, which the wrapper catches and converts to `buildProcessExitResult` — **a text-and-`isError`-only result that discards the action's return value entirely**. So a command that exits non-zero to signal a real outcome cannot deliver structured data on that outcome.

`cliproxy keys list` qualifies: it returns its key array and only exits on the error path (where there is no structured data to lose). `gateway status` does **not** qualify, despite producing a structured `GatewayStatusResult`: it calls `ctx.process.exit(1)` on the DEGRADED branch to give the CLI a non-zero exit code for `gateway status || alert` scripting — exactly the branch where an agent would most want the parsed per-service health, and exactly where the exit path would discard it. Converting it would force dropping that exit semantics. It stays Mode A; MCP consumers get the formatted table plus `isError` on degraded, and the unified `status` tool for an aggregated view. The criterion that matters: would re-parsing the formatted text be lossy or fragile, _and_ does the action reach every outcome via `return` rather than `exit`? Both must hold.

**Mutating tools must verify the mutation.** When an MCP tool changes state (e.g., `cliproxy keys add`, `cliproxy keys remove`, `cliproxy config set`), the action must verify the mutation succeeded before reporting success via ctx. For `keys remove`, this means confirming the key existed before the DELETE; for `keys add`, confirming the management API echoed the new key in the response or in a follow-up list call. Returning the raw API response without verification means MCP can report success on a no-op deletion or a silently-failed add.

**Tier-1 + Tier-2 test bar.** Every MCP-capturable command has Tier-2 unit tests using `createCapturedCtx()` to verify output flows through ctx, plus one Tier-1 integration test in `commands/mcp.test.ts` that spins up the real `@goke/mcp` server via `InMemoryTransport` and asserts the tool surface matches `MCP_ALLOWLIST`. The Tier-1 test re-derives the expected tool names from a list of strings rather than importing `MCP_ALLOWLIST`, so allowlist drift surfaces as a test failure.

**`@goke/mcp` upgrade discipline.** This package is pre-1.0; semver does not apply. Bumping `@goke/mcp` is a **manual-review** change — never automerge. Confirm before merging:

1. `mcp.ts` still compiles against the new `createMcpAction` signature.
2. The Tier-1 integration test still spins up the in-process MCP server (no API breakage on `commandFilter`, `createTransport`, or the action ctx shape).
3. The full test suite passes (`bun test --recursive`).

A future `@goke/mcp` may rename `commandFilter`, change ctx's shape, or break `InMemoryTransport` injection — all three are observable failures the test suite catches, but only if the upgrade ran through CI before merge.

## MIGRATING AN ANTHROPIC-ONLY REPO TO DUAL-PROVIDER ROUTING

A repo wired anthropic-only via an earlier `cliproxy setup --harness opencode` run can add OpenAI routing alongside Anthropic without rotating its CLIProxyAPI bearer token. Pass the existing key via `--key` and use `--force` to authorize overwriting the GitHub secret blobs; the bearer token is preserved byte-for-byte and `--ack-key-reuse` is the explicit acknowledgment that `--key` matches the token GitHub already has.

```bash
bunx @marcusrbrown/infra cliproxy setup \
  --repo OWNER/REPO \
  --harness opencode \
  --providers anthropic,openai \
  --model openai/MODEL_ID \
  --key EXISTING_PROXY_KEY \
  --ack-key-reuse \
  --force
```

GitHub's secrets API is write-only, so the CLI cannot verify `--key` matches the bearer token inside the existing `OPENCODE_AUTH_JSON`. Verify the match before running with `--ack-key-reuse`. Interactive mode prompts for the same confirmation instead of requiring the flag.

`--ack-key-reuse` only acknowledges that `--key` is reused — it does not prove the key is the _right_ key. A valid bearer token from a different repo's context passes the gate undetected and would route this repo's traffic through the wrong proxy identity. Before acknowledging, confirm the key's provenance against the CLIProxyAPI instance: run `bunx @marcusrbrown/infra cliproxy keys list` and verify the key you're reusing is the one provisioned for this repo (match it against the named key you created during the repo's original onboarding). The CLI cannot perform this check — the operator owns it.

## OPERATIONAL LIMITATIONS

### Agent storage configuration

`agent setup` is the generalized `fro-bot/agent` configuration command. It owns the model-credential setup previously exposed as `cliproxy setup`; the legacy command remains a compatibility wrapper. S3 durable storage is explicit and separate:

- `agent storage --repo OWNER/REPO --manifest FILE [--profile single-workflow|fro-bot-storage]` performs fail-closed repository/resource prechecks and verifies the workflow storage contract. `--profile` defaults to `single-workflow`; a manifest for the other profile is refused (a manifest with no `profile` is the OIDC one and needs `--profile fro-bot-storage`).
  - `single-workflow` also requires `--key-file PATH` (the 0600 file the provisioner wrote). It checks the IAM user and key by metadata, then the workflow (`--workflow PATH`, default `.github/workflows/fro-bot.yaml`, through a local composite if needed), and only then writes four variables (no `FRO_BOT_S3_ROLE_TO_ASSUME`) and the two secrets `FRO_BOT_S3_ACCESS_KEY_ID` / `FRO_BOT_S3_SECRET_ACCESS_KEY` over `gh secret set` stdin, then deletes the key file. `--write-workflow DIR` edits a local checkout in place (comments preserved; refuses to overwrite a different `concurrency` or AWS env) and re-verifies it; without it a failing check prints the unified diff. `isolate-agent: 'true'` is required.
  - `fro-bot-storage` writes the five non-secret variables after the OIDC subject and Environment checks; its workflow check stays diff-only.
- `agent storage teardown --repo OWNER/REPO --manifest FILE` unwires the profile's variables (and, for `single-workflow`, the two secrets) and then runs the repository-scoped AWS teardown through a hermetic provisioner spawn (`--env-file=/dev/null`, allowlisted environment). It retains session state by default; `--purge-state` is explicit, and `--plan` previews the operation. A failure after the GitHub side is removed is reported as such and is safe to re-run.
- The storage command shells out to the local `aws` CLI for provision-first resource readback. It never accepts credentials as options; the only credential it handles is the key file, whose bytes it pipes to `gh secret set` over stdin and never prints.

Storage for `fro-bot-storage` remains limited to the `fro-bot-storage` environment (exact main-only deployment-branch policy, no required reviewer) on schedule or main-branch dispatch runs; content jobs must not receive `id-token: write`. The `single-workflow` profile has no Environment or OIDC permission; its safety rests on `isolate-agent: 'true'` plus the keys living only in the env of the step that runs the agent (decision record in `apps/agent/AGENTS.md`).

`cliproxy setup` drives its ack-key-reuse and collision gates off a pre-write list of the repo's existing GitHub secret/variable names. Two limitations follow from how GitHub exposes that data:

- **Not concurrency-safe.** Don't run `cliproxy setup` against the same repo from two places at once. GitHub secrets are write-only with no lock or compare-and-swap, so concurrent runs resolve last-write-wins. The `--force` overwrite warning carries a concurrency note, but it only fires on the _detected-collision_ path: two fresh concurrent runs that both see an empty secret list detect no collision, so neither prints a warning. That fresh-run race has no runtime signal and is mitigated solely by operator coordination — the warning does not protect against it.
- **Transient-empty gate bypass.** A `gh secret list` that returns empty on a successful (zero-exit) call — scope-limited token, replication lag — looks identical to a genuinely fresh repo and silently disables both gates. After writing, setup re-lists secret and variable names and warns if a just-written name is not visible (the token's list view is unreliable, so the pre-write gates may have been bypassed). This readback catches token-scope blindness; it cannot detect whether a _different_ value was overwritten, since the written name is present on readback either way.
- **`/v1/models` validation: `owned_by` is optional.** When verifying provider/model availability, setup accepts entries with or without `owned_by`. When absent or blank, the provider is inferred from the model id prefix (`anthropic/…`, `openai/…`) or known bare-id patterns (e.g. `claude-*`, `gpt-*`). Entries that cannot be mapped to a known provider are skipped harmlessly. `opencode-go` is the exception: its models match on `owned_by: opencode-go` only.

### Daily autoheal reconciliation

`scripts/reconcile-autoheal-reports.ts` is repo-local operational workflow code invoked only by the `fro-bot-storage` job of `.github/workflows/fro-bot.yaml`; it is not a CLI command, MCP tool, package export, or published file. One pre-agent classification selects the run mode:

- **daily-equivalent** — a `schedule` run, or a `workflow_dispatch` with an omitted or exactly empty prompt. Freezes the UTC date and run ID into the trusted daily prompt, skips session-cache restore while retaining the S3 backup, and runs the reconciler after a successful agent step.
- **custom** — every non-empty prompt, including whitespace-only. Retains normal cache restore and never reconciles.

The agent owns report prose, create/update, and untrusted-collision visibility. The reconciler owns identity and state: it authenticates `fro-bot` by numeric actor ID, acts only on exact title/date plus first-line managed-marker candidates, adopts the `autoheal-report` label, dedupes on a stable supersession-comment marker, closes superseded trusted reports, and proves final state by fresh exhaustive discovery. It reads and writes by numeric issue ID/number, excludes pull-request-shaped records, fully paginates, re-reads each mutation target immediately before writing, caps managed/adoptable candidates, and aborts rather than guessing on any ambiguity. Every terminal path emits one body-free machine-readable summary (counts, IDs, status, stable failure code); tokens, report/comment bodies, secrets, and private cross-project text are never emitted.

The reconciler receives the existing `FRO_BOT_PAT` only through its step-local `env`; the step blanks the temporary AWS credentials the preceding OIDC step exports, so it cannot inherit them. `scripts/reconcile-autoheal-reports.test.ts` covers the behavior contract, and `src/conventions.test.ts` locks the workflow classification/concurrency parity, step ordering, package/topology boundaries, and step-local PAT/credential scrubbing.

## SSH IDENTITY

The `gateway status`, `umami status`, and `vpn status` commands materialize the app's SSH key (`GATEWAY_SSH_KEY`, `UMAMI_SSH_KEY`, `VPN_SSH_KEY`) to a 0600 temp file and pass `-i <path> -o IdentitiesOnly=yes` to SSH for deterministic auth. When the env var is unset or empty, the args are omitted and SSH falls back to the agent.

The `traces` commands build every ssh argv in `traces/remote.ts`. The trace host rate-limits new SSH connections (`ufw limit 22/tcp`: six from one source within 30 seconds locks that source out for about 30 seconds), so every command that makes more than one call (`status`, `ingest`, `sender`, `reader`) runs inside `withRemoteSession`: one multiplexed connection (`ControlMaster=auto`, a `ControlPath` in a private per-run directory under `/tmp`, `ControlPersist=30s`), closed with `ssh -O exit` and removed when the command ends. A command must not call `ctx.process.exit` inside the session, because an exit skips that clean-up. `traces open` and `traces logs` are single long-lived connections and stay on a plain one.

## TOUCH ID HELPER

`native/touchid-helper/main.swift` is a small Swift program with four verbs: `store` (token on stdin), `release --reason` (Touch ID, then the token on stdout), `confirm --reason` (Touch ID only, releases nothing) and `clear`. `src/lib/auth/helper.ts` builds it with `swiftc` (Xcode Command Line Tools), signs it ad hoc, caches it under `~/.local/share/infra/touchid-helper/<source hash>/`, and calls it. `src/lib/auth/session-store.ts` is what later units import.

- **Exit codes** (`HELPER_EXIT`, pinned against the Swift source by a test): 0 ok, 2 usage, 10 denied, 11 cancelled, 12 no-biometry, 13 no-gui-session, 14 screen-locked, 19 error, 20 not-found, 21 keychain-error, 22 not-trusted. Results are discriminated unions (`{ok: true, token}` or `{ok: false, failure: {kind, message}}`); a release carries a token only on exit 0 with a non-empty stdout. `isPresenceRefusal` and `needsLogin` classify failures.
- **No prompt without presence**: `release` and `confirm` refuse before any prompt when the caller's security session has no graphic access (`SessionGetInfo`, `sessionHasGraphicAccess`), the screen is locked, or there is no sensor. An SSH session into the Mac has a session with no graphic access, even though it can reach the window server and raise a prompt on the local screen, so the `CGSession` check alone is not enough. `SSH_CONNECTION`, `SSH_CLIENT` and `SSH_TTY` are an extra signal only, and the wrapper passes them through to the helper. There is no password fallback.
- **The reason is mandatory** and is the text the operator reads on the prompt. `presenceReason` builds it (`run infra <command> on <target>`), strips control and bidirectional characters, and caps it at 160 characters. A blank command throws.
- **The Keychain item name carries a hash of the helper binary** (`infra-session-<16 hex of SHA-256 of the executable>`). With ad-hoc signing the ACL identity is the cdhash, so a rebuilt helper cannot read, replace or delete the old build's item. It starts with no session and the operator logs in again. Old items are never cleaned up: they hold only tokens that expire within the max TTL, and the new build cannot delete them.
- **Store never deletes first**: with exactly one matching item, `store` checks from the ACL that its decrypt list is exactly this binary and then updates that same item through the inspected reference (no second search, no ACL change). If the item vanishes in between, nothing is written or added. More than one match (the name in several keychains of the search list) or any other ACL exits 22 `not-trusted` and leaves every item untouched. The system lets any app write an item's value, so that check is the guard. Without an item, `store` adds one whose ACL trusts only the helper. A failed or interrupted write keeps the old session.
- **Known limit: another same-user app can overwrite the stored value.** The legacy Keychain does not check the `encrypt` ACL entry when a value is written: on macOS 15.7.9 `SecItemUpdate` from another signed binary (and `security add-generic-password -U`) succeeded against a helper-created item, both with the default open `encrypt` entry and with it restricted to the helper alone or to no application. Reading (`decrypt`) and deleting (`change_acl`) are enforced, so the session cannot be read or removed, only replaced, which ends it (the next `release` returns the wrong token and OpenBao rejects it). Do not add ACL tightening for this; it does not work.
- **Token transport**: stdin for `store`, stdout for `release`. Never argv, never the environment. The helper hands the token over once per call; the only copy afterwards is the session store's in-memory one for the life of the process (see **One touch per command**). The child environment is hermetic (`HOME`, `USER`, `LOGNAME`, `TMPDIR` and the SSH signals).
- **Test hooks**: the `INFRA_TEST_HOOKS` Swift flag adds a verdict (`INFRA_TEST_AUTH`), required temporary keychains, colon separated (`INFRA_TEST_KEYCHAIN`), a forced preflight result (`INFRA_TEST_PREFLIGHT`), a forced write failure (`INFRA_TEST_FAIL_WRITE`), an item removed before the write (`INFRA_TEST_REMOVE_BEFORE_WRITE`) and a read-only `preflight` verb. Only `createTouchIdHelper({variant: 'test', testEnv})` builds it, under another name and cache key. Every mention sits inside an `#if INFRA_TEST_HOOKS` region (a test checks the source), and the production binary contains none of the names (a test checks the bytes).
- **Manual smoke test** (operator, on a Touch ID Mac, with the production helper from `~/.local/share/infra/touchid-helper/<hash>/infra-touchid-helper`; run after any change to `main.swift`):
  1. In a local Terminal: `<helper> confirm --reason check` shows the prompt and exits 0 after a touch.
  2. Over SSH into the Mac: `env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY <helper> confirm --reason check` exits 13 `no-gui-session` and no prompt appears. With the variables unset, this exercises `SessionGetInfo`, not the env check.
- **Tests**: `helper.test.ts` and `session-store.test.ts` inject spawn and run everywhere. `helper.keychain.test.ts` builds the real helper and runs the test variant against a temporary keychain; it is skipped with a printed reason off macOS or without the Command Line Tools. Never run `release` or `confirm` on a production build in a test: they prompt for a real fingerprint.

## SIGN-IN AND TOKENS

`src/lib/vault/client.ts` is the one place a command gets a credential. `openSession({tier, command, target})` returns a discriminated outcome: `{kind: 'store', tier, origin, api, bind, token, warning?}`, `{kind: 'actions'}` under `GITHUB_ACTIONS=true` (no helper call, no store request: the caller uses the Actions-injected env), or a failure with `infra login` guidance. The operator tier releases the Keychain session through `session-store.ts` (Touch ID once per process, reason `run infra <command>` naming the first command that asked); the status tier reads `~/.config/infra/status-token-<consumer>.json` (0600, consumer `workstation` by default; `infra mcp` uses the same one, because the MCP server runs the same code as the CLI with the environment its launcher gives it) and never calls the helper. Neither tier falls back to the other, and a command with no usable source stops before any network call. `describeReply` turns a failed call into fixed text: the response body is never echoed.

- **A credential is bound to the vault that issued it.** The Keychain item holds a versioned envelope, compact JSON `{"v":1,"origin":"https://<host>","token":"<token>"}` (printable ASCII, no spaces, well under the helper's 8192-byte limit), so the Swift helper is unchanged: it still stores and returns one opaque string. `session-store.ts` writes it in `save(token, origin)` and parses it in `release`, which returns `{token, origin}`; an item that is not exactly that shape (a bare token from before origins were recorded, another version, an extra field, an origin that is not `https://<valid host>`) is refused as `session-unusable`, with `infra login` guidance and nothing echoed. Status token files carry an `origin` field the same way; a file without one is `no-origin`, and the client, `revoke --consumer` and `issue --replace` all refuse it with the same recovery steps from `legacyFileGuidance`: revoke its accessor on the vault that issued it (`infra auth status-token revoke <acc>`), delete the file, then run `infra auth status-token issue` (with `--consumer <name>` when it is not the default). No vault is guessed and `--replace` is not the way out; `peekRecord` reads the accessor only to print those steps. `infra login` records the origin the sign-in went to, and `status-token issue` records the origin of the session that issued the token. `openSession` compares the recorded origin with the one `VAULT_HOST` resolves to before it sends anything, the renewal included, and `logout` does the same before `revoke-self`; a mismatch sends nothing, exits nonzero and says `This session was issued by <origin>, but VAULT_HOST resolves to <dest>: log in again, or unset VAULT_HOST` (a status token file says the same and points at the issuing vault: use it there, or sign in to it and run `status-token revoke --consumer <name>` before issuing one here). `logout` keeps the Keychain item on a mismatch, so the token can still be ended once `VAULT_HOST` points back. The Touch ID prompt has already happened by then, because the origin is inside the item the prompt releases. `lib/vault/origin.ts` holds the origin shape and the comparison.
- **One touch per command**: `createSessionStore` keeps the first successful release in the store's memory and returns it to every later `release` in the same process, so a command that opens several sessions (`cert-cutover rotate-deploy-key` opens three certificate sessions, `vault snapshot-token` two) prompts once. Releases that start together share one prompt. The copy is never written to a file or the environment, and the next process starts empty and prompts again: there is no grace window between commands, which keeps the boundary against agent shells. A refusal (`denied`, `cancelled`, `no-session`, an unreadable item) is never kept. `openSession` wraps the released token's `api`: a 403 calls `store.invalidate(token)`, so the next `openSession` in the process asks Touch ID again; the 403 is returned to the caller unchanged and nothing re-prompts or retries by itself (a 403 for a token passed to `bind` leaves the kept session alone). A successful `save`, `clear` or matching `invalidate` ends the kept session and advances `store.generation()`; a release that was still running then is detached: its token is not kept and not handed to the callers waiting on it (they get `session-changed`, "run the command again", because the token may already be revoked or superseded), and a release that starts afterwards prompts for itself. A failed `save` or `clear` changes nothing. `release` returns the generation that issued the token; `openSession` compares it with the store's current one before it sends anything, and a stale result fails with the same `session-changed` message ("Nothing was sent"). The renewal memo is keyed to that carried generation, never to one read later, so a `save` that lands between the release and the renewal cannot file the replacement session under the old token's renewal. The origin check still runs on every open, against the kept origin. `confirm` (used by `infra login`) is not kept and always prompts. Commands use `sharedSessionStore()`, never their own `createSessionStore()`, or the kept session would not be shared. A long-lived process would keep the token for its whole life: operator-tier commands are not MCP-exposed, so `infra mcp` (status tier only) never holds one. Invariant: in one process, `save` and `clear` never run while an open is in flight (`save` is only `infra login`, which opens no session; `logout` and `revoke-all` clear after their own open has finished), so an open is not rechecked after its renew-self. A command that breaks this must recheck the generation before it uses the session.
- **Renewal on release**: after Touch ID releases the operator token, `openSession` calls `auth/token/renew-self` (5 second timeout) once per kept session (later sessions reuse the result, near-max warning included; opens that run together share one request), so the session slides up to the role's 8 hour maximum. Renewal keeps the token string, so the helper stores nothing and no Keychain write happens. Every outcome is non-fatal: `session.renewal` is `renewed` (with the seconds left), `failed` (a 403, a 400, a 5xx or an unreachable store) or `skipped` (the status tier, which is not renewable, and a request with `renew: false`, which `revoke-all` passes). Only a success is remembered, and the memo holds a generation number and the result, never the token, so a logout, `clear` or new `save` makes it stale. A failed renewal (a 5xx, an unreachable store) is retried by the next open with no new prompt; a 403 from `renew-self` ends the kept session like a 403 on the command's own request. A failed renewal leaves the token as it is: a token still valid runs the command, and an expired one is refused by the command's own request, whose `describeReply` gives the `infra login` guidance. At the maximum the renewal is capped, and a session with ten minutes or less left carries a `warning` telling the operator to log in again.
- **`login` order**: terminal check, then the helper's `confirm` (before any request), then the loopback listener on `127.0.0.1:8250`, then `auth_url`, then the listener is armed with the sign-in `state` (a callback with another state gets a plain "stale" page and does not end the wait), then the browser (launched with PATH, HOME and LANG only). The sign-in URL must be `https` on the store's own host and carry a `state`; the callback must return that `state` or it is not sent to the store. The callback answers with an MFA requirement (the real store also sends `client_token: ""`, which is no token); the code is checked for six digits, sent to `sys/mfa/validate`, and only then is the token handed to the helper's `store` verb. A token issued without the code step is revoked and refused; a message says "revoked" only when the revoke was confirmed, and otherwise names the accessor ("revoke unconfirmed"). No failure path touches the old session.
- **`status-token issue`** sends `ttl` and `explicit_max_ttl` of 90 days itself (a role's `token_explicit_max_ttl` is never stamped on a token), through the orphan `status` role, and revokes a token whose lifetime is not about 90 days. The new token is proven with a 200 read of `config/hosts` (the status policy has no `lookup-self`, and configure always writes the path, so a 404 is not proof) before the file is written. If the file cannot be written the token is revoked ("issued then revoked, nothing kept"), or, when that revoke is unconfirmed, the accessor and `infra auth status-token revoke <accessor>` are printed; the old file is untouched either way. `--replace` revokes the old accessor only after the new file is written; if that revoke is not confirmed (see `accessors.ts`) the result is partial (new token kept, old accessor and revoke command on stderr, exit 1). A failed write also removes any file it created itself (the destination created with `wx`, or the temp file) and never a file that existed before or that another process created. The write loops until every byte is written and fails when a write makes no progress, before the rename, so a short write never replaces the old file. The token is never printed. **A token file is acted on only through the vault that issued it**: `issue --replace` and `revoke --consumer` read the file with `peekRecord` (accessor plus recorded origin) and compare the origin with the vault `VAULT_HOST` resolves to before anything is sent, even before the Touch ID prompt; a file from another vault is refused ("issued by A; your session is for B: sign in to A to revoke or replace it"), and a file with no recorded vault is refused with the accessor, the `status-token revoke <acc>` command to run on the issuing vault, and the path to delete (no vault is guessed, and no flag picks one). A revoke by explicit accessor removes a local file only when it records that accessor and its origin equals the session origin, and reports each file it left. `list` and `revoke` treat an accessor as gone only when the store answers 400 "invalid accessor" (a lookup 404 or any other 400 keeps the file and fails `revoke`); any other failed lookup, or a 200 whose body has no readable `policies` array, makes the inventory incomplete (text: `INCOMPLETE` with the accessors; `--json`: `complete: false` and `failed`) and the exit nonzero.
- **`revoke-all`** looks up its own accessor, revokes every other accessor (a failure stops the run with the session intact), lists the accessors a second time and revokes any that appeared meanwhile (reported), then sends `sys/leases/revoke-prefix/auth/oidc` with `sync: true`. The caller's own end is a typed outcome: ended by the prefix (a 403 on `lookup-self` afterwards), ended directly (a confirmed `revoke-self`, when the prefix did not cover the token), or unconfirmed (an unreachable store, a 5xx or any other answer). Only the first two clear the Keychain item and exit 0; an unconfirmed end keeps the item so the run can be repeated, prints what is unconfirmed and exits nonzero. It also revokes the host snapshot token: reissue it afterwards. A revoke is confirmed only by a 2xx or a 400 whose errors say "invalid accessor" (`lib/vault/accessors.ts`, used by revoke-all's sweep and by every status-token revoke); a 404 or any other answer is not. **Operator constraint:** revoke-all covers the tokens that exist when it runs. No status token may be issued, and nobody may sign in, while it runs: a token issued after its second list can survive it. There is one operator and no machinery to enforce this.
- **`reads`** takes a `RemoteRunner`. `productionRemote` is the real one: it exists only when `CERT_HOSTS.vault` is on, and with the flag off the command refuses before it asks for Touch ID, naming the flag (no static-key fallback; a static session would also be refused inside the runner). `runReads` opens its store session first; the runner then signs an operator certificate through `openSshAccess` (app `vault`, tier `operator`, command `auth reads`) over the same shared session store, so the whole command prompts once. It runs `sshArgv` from `snapshot-token.ts` (`BatchMode=yes`, `StrictHostKeyChecking=yes`, the pinned known_hosts, `root@<VAULT_HOST or vault.fro.bot>`, the script as one `bash -o pipefail -c` argument) with the hash on stdin only, never in argv, and removes the key directory afterwards. stderr is passed through (never discarded) and shown, trimmed, when the search fails. The remote script (`AUDIT_SEARCH_SCRIPT`) gets the audit hash on stdin and ends with a sentinel; output without it is inconclusive. A search is COMPLETE only when every audit file read, the oldest record is at or before the token's creation, and no restore marker (`restored-at` in the audit directory) is newer than the token. Anything else is PARTIAL (exit 2) and never reports "none".
- **Integration tests** (`src/commands/auth/auth.integration.test.ts`) run against the loopback store from `apps/vault/src/__fixtures__/local-store.ts` and skip without it. Their last test revokes every token, the init root token included, so start a fresh store for each run.

## ANTI-PATTERNS

- Never read the stored session except through the helper's `release` verb. No code calls `security find-generic-password`, `SecItemCopyMatching` or names the item (a test scans the sources).
- Never use `bundledDependencies` — Bun's `.bun/` symlinks create `../../` paths that npm rejects with E415.
- Never assume CLIProxyAPI body format — test empirically against the live API (e.g., `api-keys` PUT expects bare array, not wrapped object).
- Never use `BatchMode=yes` without `-tt` when stdin forwarding is needed (login command).
- Never inherit full parent env when spawning `deploy.sh` — use explicit env allowlist.
- Never check for `DEPLOY_SSH_KEY` env var for local deploy — check `SSH_AUTH_SOCK`.
- Never add `GITHUB_TOKEN` raw fetch fallback — require `gh` CLI (the read-only status readers and the tokenless Go snapshot and settings reads are the exceptions, see Conventions).
- Never use `Authorization: Bearer` for cliproxy management endpoints — that header is for client API key auth, not management.
