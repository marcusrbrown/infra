# @marcusrbrown/infra

## 0.39.3

### Patch Changes

- Gateway: add the optional `FRO_BOT_PAT` input. `gateway deploy` writes it to the host, and `vault inputs` can set and recover it; unset or empty leaves runs without GitHub access. ([#2523](https://github.com/marcusrbrown/infra/pull/2523))

- `cliproxy monitor` no longer calls the OpenCode Go route unavailable for `privacy-noncompliant`. The Discord alert and the issue say that the proxy is serving a model the privacy snapshot does not allow, that a cliproxy deploy removes it, and what to do if that deploy stops because no Go model is eligible. Every Go outage alert links the runbook and its GitHub issue. New Go monitor issues are titled "CLIProxy OpenCode Go route alert". ([#2507](https://github.com/marcusrbrown/infra/pull/2507))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `98184b2` of `anomalyco/opencode`. ([#2522](https://github.com/marcusrbrown/infra/pull/2522))

## 0.39.2

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `084e678` of `anomalyco/opencode`. ([#2485](https://github.com/marcusrbrown/infra/pull/2485))

## 0.39.1

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `16cf4be` of `anomalyco/opencode`. ([#2456](https://github.com/marcusrbrown/infra/pull/2456))

- `infra agent storage teardown` runs the provisioner with the Bun that runs the CLI, not the first `bun` on `PATH`, which can be a different version. ([#2475](https://github.com/marcusrbrown/infra/pull/2475))

## 0.39.0

### Minor Changes

- `infra traces open --background` (or `--bg`) keeps the tunnel to Langfuse and Grafana open in the background. It returns once both ports work, and the tunnel stays open after the terminal closes. `infra traces close` closes it. ([#2446](https://github.com/marcusrbrown/infra/pull/2446))

### Patch Changes

- Closing the terminal while an `infra` command is connected over SSH now removes the command's temporary key and certificate, as Ctrl-C already did. ([#2446](https://github.com/marcusrbrown/infra/pull/2446))

## 0.38.1

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `46a94d4` of `anomalyco/opencode`. ([#2426](https://github.com/marcusrbrown/infra/pull/2426))

- Status commands no longer read a broken stack as healthy. `gateway status`, `umami status`, `dashboard status` and `traces status` name an expected compose service that is stopped or was never created (state `missing`), report the deployment as degraded and exit nonzero. `gateway status` also fails when a service is `unhealthy` or `starting`, as the other three already did, and its status line says which problem each service has. `infra status` fails the matching container observation. The gateway's `caddy` is required only when the gateway publishes the operator port; otherwise its absence is noted (`optionalAbsent` in `gateway status --json`). ([#2433](https://github.com/marcusrbrown/infra/pull/2433))

## 0.38.0

### Minor Changes

- Group update across managers: npm dependencies: `@changesets/cli`, `@modelcontextprotocol/sdk`, `@types/bun`, `eslint-config-prettier`, `lint-staged`; dependencies: `@hono/node-server`, `bfra-me/.github`, `bun`, `cross-spawn`, `golang`, `minimatch`, `oven/bun`, `prom/prometheus`; GitHub Actions workflow dependencies: `actions/create-github-app-token`, `actions/upload-pages-artifact`, `changesets/action`, `github/codeql-action`, `step-security/harden-runner` ([#2420](https://github.com/marcusrbrown/infra/pull/2420))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.

## 0.37.0

### Minor Changes

- Add `infra auth status` (also an MCP tool): whether the operator session is active, expired, signed out or unknown, with no Touch ID and no network. It reads a new non-secret record, `~/.config/infra/operator-session.json`, that `infra login` and each session renewal write. The record is only a display aid: it can be wrong until the next command that uses the session, and it never affects whether a command runs. ([#2406](https://github.com/marcusrbrown/infra/pull/2406))

- `vault status` now shows how many systemd units have failed on the vault host, read from the public `/failed-units` file, and `--json` gains `failedUnits`. A count above 0, or a count that is stale, unreadable or missing, reports `DEGRADED` and exits 1. The count is missing until the vault host is deployed and its daily snapshot timer has run. ([#2409](https://github.com/marcusrbrown/infra/pull/2409))

## 0.36.4

### Patch Changes

- `agent storage` no longer reports a reusable workflow as leaking the S3 keys for only declaring them: an `on.workflow_call.secrets` entry for `FRO_BOT_S3_ACCESS_KEY_ID` or `FRO_BOT_S3_SECRET_ACCESS_KEY` is accepted when it is empty or holds only `description` and `required: false`. A `required: true` declaration, any other field, AWS credential names declared there, and every other reference are still refused. The check now also catches a key secret or AWS credential name written in a different case. ([#2403](https://github.com/marcusrbrown/infra/pull/2403))

- `infra cliproxy deploy --force-config` and `infra gateway deploy --force-recreate` without `--local` are now refused with a nonzero exit, and nothing is dispatched. Before, each dispatched a normal CI deploy and dropped the flag, so the server `config.yaml` was not overwritten and the containers were not force-recreated by the flag. Both work only with `--local`. ([#2399](https://github.com/marcusrbrown/infra/pull/2399))

- `infra vpn deploy --force-server-key` without `--local` is now refused with a nonzero exit, and nothing is dispatched. Before, it dispatched a normal CI deploy and dropped the flag, so the server key was not rotated. To rotate it, run `infra vpn deploy --local --force-server-key`. ([#2399](https://github.com/marcusrbrown/infra/pull/2399))

## 0.36.3

### Patch Changes

- `agent storage teardown` no longer fails with `unknown flag: --yes` when it removes a repository variable. ([#2394](https://github.com/marcusrbrown/infra/pull/2394))

- `infra keeweb deploy` now dispatches the Deploy router with `-f app=keeweb`: the KeeWeb deploy reads its inputs from the secret store in CI, like the seven other store-fed apps. `infra ci exec` takes `--command build|deploy` (default `deploy`): KeeWeb builds with the Dropbox secret before it deploys, so its job logs in once for the build (`build:keeweb`: the build's child process gets only the Dropbox secret) and once for the deploy (`deploy:keeweb`). Both logins use the same job identity and read the whole `keeweb/deploy` record; only the child process environment is filtered. `deploy.sh` names a key file (`KEEWEB_SSH_KEY_FILE`) on every `ssh`, `scp` and `rsync` when one is set, and is unchanged without it. `infra keeweb deploy --local` still uses the ssh-agent. ([#2377](https://github.com/marcusrbrown/infra/pull/2377))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `b7df667` of `anomalyco/opencode`. ([#2391](https://github.com/marcusrbrown/infra/pull/2391))

## 0.36.2

### Patch Changes

- Fix `infra agent setup` (and `cliproxy setup`) prompting for values already given on the command line, and add the three flags that remove the prompts that had no flag. On a terminal, `--providers` and `--model` were ignored and always asked for again; `--force` and `--ack-key-reuse` still stopped at the overwrite and key-reuse confirmations. Each flag now skips its own prompt: `--providers`, `--model`, `--repo`, `--harness`, `--key` (which also skips key creation and the key-name prompt), `--force` (overwrite confirmation) and `--ack-key-reuse` (key-reuse confirmation). ([#2375](https://github.com/marcusrbrown/infra/pull/2375))
  
  New flags:
  
  - `--key-name <name>` names the new proxy key and skips the key-name prompt. It is refused together with `--key`, rejects an empty name as the prompt does, and is interactive-only (a run without a terminal cannot create a key).
  - `--profile <name>` publishes that Systematic profile (`agent setup`, opencode harness) and skips the profile picker; `--profile none` skips the profile. The name must exist in the Systematic user config and pass the picker's checks (schema, allowed providers); this is verified before any GitHub or proxy call, except the provider check when `--providers` is not given, which runs once the providers are chosen and still before any write. Without a terminal, only `--profile none` is accepted; use `infra agent plugin systematic` to publish a profile.
  - `-y, --yes` skips the "Proceed with GitHub secret and variable updates?" confirmation. The plan is still printed. It does not imply `--force` or `--ack-key-reuse`; those confirmations keep their own flags.
  
  Both value flags are required-value options: a bare `--key-name` or `--profile` is a usage error, not a prompt. A `--profile` that would replace a different `FRO_BOT_SYSTEMATIC_CONFIG` goes through the same overwrite confirmation as the secrets (`--force` skips it, `--yes` does not); a new or identical profile is not gated.
  
  The model is now checked against the proxy's `/v1/models` catalog before any GitHub write on a terminal as well as without one, and an Anthropic-only setup is no longer exempt: a model named with `--model` is checked (`--providers anthropic --model anthropic/claude-not-in-catalog` used to be written and reported as success), while the built-in Anthropic default, with no `--model`, still makes no request. On a terminal: with `--key` before the plan is shown, with a key this run mints right after minting (a failure removes that key). `--dry-run` now refuses the flag combinations the real run refuses (`--key` with `--key-name`, a `--model` outside `--providers`, a bad `--profile`) and lists a requested profile as unverified.
  
  `--providers` and `--model` are now validated before any GitHub or proxy call in both modes. Without a terminal, a missing required flag still fails at once with a message naming it and never prompts.
- `infra gateway deploy` now dispatches the Deploy router with `-f app=gateway`: the gateway deploy reads its inputs from the secret store in CI, like the six other store-fed apps. The gateway deploy accepts `GATEWAY_SSH_KEY` as a key file for a CI run that has no `CI` variable. The `rotate-deploy-key` closing line names the kit key only for the vault host. ([#2361](https://github.com/marcusrbrown/infra/pull/2361))

- Add `infra ssh <app> -- <command...>`: runs one raw command on an app host over a short-lived operator certificate from the store. One Touch ID covers the host lookup (`config/hosts`, or `vpn/address` for the VPN box) and the certificate; the pinned `known_hosts` file is the only host-key source, there is no static-key fallback, and the key and certificate are removed when the command ends. stdin, stdout and stderr stream through, a terminal is allocated only when stdin is one, and the exit code is the remote command's. CLI-only: it is not an MCP tool. ([#2361](https://github.com/marcusrbrown/infra/pull/2361))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `1ddaf05` of `anomalyco/opencode`. ([#2370](https://github.com/marcusrbrown/infra/pull/2370))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `55249ec` of `anomalyco/opencode`. ([#2359](https://github.com/marcusrbrown/infra/pull/2359))

## 0.36.1

### Patch Changes

- Add `infra ci exec --app <app> -- <command>`, the GitHub Actions side of the store: a deploy job logs in with its own GitHub ID token, reads the inputs the manifest declares for its app, masks every value and runs the deploy with exactly those names. CLI-only, never an MCP tool. `infra umami deploy` now dispatches the router with `-f app=umami`. ([#2350](https://github.com/marcusrbrown/infra/pull/2350))

- `infra broker|cliproxy|dashboard|traces|vpn deploy` now dispatch the Deploy router with `-f app=<app>` (dashboard also forwards `--image-version` and `--digest` as the router's `version` and `digest`): those deploys read their inputs from the secret store in CI, like umami. `ci exec` hands the dashboard its release inputs and step-output file from the step. `cert-cutover` resolves a missing `--host` from the store (`config/hosts`, or `vpn/address` for the VPN box) through the operator session it already opens. The broker and cliproxy deploys accept `<APP>_SSH_KEY` as a key file for a CI run. ([#2355](https://github.com/marcusrbrown/infra/pull/2355))

## 0.36.0

### Minor Changes

- The Discord MCP server starts without a `.env`. New `infra mcp-launch discord` (CLI-only, run by `opencode.jsonc`) reads a dedicated Discord MCP credential from the secret store with its own service token, then starts the container with only `DISCORD_TOKEN` and `DISCORD_GUILD_ID`. A missing, expired or revoked token, another vault's token, a sealed or unreachable store and an empty record each stop the launch with the next step on stderr and nothing on stdout. ([#2333](https://github.com/marcusrbrown/infra/pull/2333))
  
  `infra auth status-token issue|list|revoke` gain `--role mcp-discord` for that token (the `mcp-discord` token role, a read of one record, 90 days, not renewable, a file of its own); `issue` proves it by reading the record before it writes the file, and `auth revoke-all` ends it with every other accessor. `status-token list` rows (and `--json`) carry a `role`. `vault configure` applies the new policy and token role, and the manifest checks a service policy reads exactly the records that name it.
  
  `gateway|umami|dashboard|broker logs` and `gateway backup|restore` take the host from the store (`config/hosts`, through the status token) when the shell has none; an env value still wins, and an explicit `--key` reads the environment only. `agent storage` and `agent storage teardown` take the AWS credentials and the provisioner's inputs from the store (the `provision:agent` declared set), resolved before any GitHub change; a missing input stops them with nothing removed, and the provisioner child still runs under `--env-file=/dev/null`. `agent storage teardown` takes `--workflow-name` and settles the workflow's name (flag, manifest, then store) before it unwires anything for the `fro-bot-storage` profile. A bare `--key` on the four `logs` commands is a usage error. `auth status-token issue|revoke` take a lock file beside the token file, so overlapping runs cannot leave a token live with no file; a busy or stale lock says how to proceed. An insecure-mode token file is recovered with `chmod 600` then `--replace`, and the launcher reports a missing `docker` on stderr. `vault inputs import` also reports any name in the `.env` the manifest does not account for. The `.env` deletion gate (`env-retirement.test.ts`) classifies every name and runs real entrypoints with a decoy `.env` and `.env.bak`.
- Add the CI kill switch and the GitHub Actions mount to the secret store tooling. `infra auth revoke-all` now also revokes the `auth/github-actions` prefix, before the `auth/oidc` prefix that ends the operator session. `vault configure --disable-ci-roles` deletes every CI role on the mount, so no new CI login succeeds; run `infra auth revoke-all` after it to end the CI tokens already issued. `infra auth revoke-all` first asks the store whether the operator token may revoke that prefix, and stops with nothing revoked and an upgrade message if it may not (an operator policy older than the mount); it skips the prefix only when `sys/auth` shows no `github-actions` mount. `vault configure --disable-ci-roles` also lists the mount's CEL roles and fails closed, without saying that no new CI login can succeed, if any exists or the list cannot be read; `vault configure` applies the same check, and writes the CI policies only after the mount config and roles. Removing a CI role, in `vault configure` or with `--disable-ci-roles`, also deletes its `ci-*` policy, and `vault configure` deletes any stored `ci-*` policy no role file names. ([#2334](https://github.com/marcusrbrown/infra/pull/2334))

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `2183ebc` of `anomalyco/opencode`. ([#2346](https://github.com/marcusrbrown/infra/pull/2346))

- `infra run provision:<app>` (and the root `bun run provision:<app>` wrappers) now print their own notices, such as the line naming the inputs read from the store, to stderr instead of stdout. The script's stdout is the only thing on stdout, so `bun run provision:agent -- --repo OWNER/REPO > handoff.json` writes a file that holds just the handoff manifest. ([#2332](https://github.com/marcusrbrown/infra/pull/2332))

- `vault configure` says what happened when an operator run applied everything and only the root-only GitHub Actions mount is left: the configuration was applied, and the mount needs `vault configure --root`. It still exits 1; every other failure keeps its message. ([#2347](https://github.com/marcusrbrown/infra/pull/2347))

- `infra status`, `vpn status` and `vpn logs` now take the VPN address from the store record `vpn/address`, not from `VPN_HOST` in the shell. Status reads it with the status token in the same bounded lookup as the other hosts (no prompt; a refused read reports `vpn-address-denied`, a slow `vpn/address` read `vpn-address-timeout` (a slow `config/hosts` read costs only the other hosts, `hosts-timeout`), an absent record `missing-config`), and the unified status TCP probe uses it too unless `VPN_PROBE_HOST` is set. `vpn logs` reads it in the operator session. Under GitHub Actions the injected `VPN_HOST` is still used and the store is not read; `--key` still names an env variable to use instead. This fixes every VPN row reporting `not_measured` / `missing-config` when the address is only in the store. The address is never printed. ([#2330](https://github.com/marcusrbrown/infra/pull/2330))

## 0.35.0

### Minor Changes

- New `infra vault inputs recover [--app gateway|dashboard|traces] [--dry-run]` (CLI-only): fills the store with the operator inputs that live only on a deploy host or in a GitHub variable (a GitHub secret is write-only, but every deploy writes it to its host). One Touch ID covers an operator certificate per host and the store writes. It reads each host with one read-only SSH script (fixed paths, the file as hex between markers; no redirect, no `/dev`, no write) and the GitHub variables with `gh variable list --json name,value` under a minimal environment, and writes create-only like `import`: created, already present, conflict (left alone, exit 1), plus unset on host, unset in GitHub, unreadable (a failed read is never "absent") and not recoverable, by name, record and source. It turns back what a deploy changed: the `$$` in `WORKSPACE_OPENCODE_CONFIG` (stored as the deploy wrote it, flagged `transformed`), the renamed traces `.env` keys, the base64 Langfuse key pair (the placeholder means unset), the gateway override's trusted proxy and published port (`GATEWAY_VPC_IP` must agree between the gateway and the dashboard or neither is written), and PEMs, stored as the host holds them. `--dry-run` reads and reports and writes nothing. No value is ever printed. ([#2326](https://github.com/marcusrbrown/infra/pull/2326))
  
  The input manifest gains a `github-variable` recovery, every recoverable input now names its real source, and `GH_APP_ID`, `GH_APP_PRIVATE_KEY`, `GATEWAY_TRIGGER_ROLE_ID`, `WORKSPACE_OPENCODE_TOKEN` and `WORKSPACE_OPENCODE_AUTH` are `required` for the gateway deploy (it fails without each). The unknown-outcome message of `vault inputs set` no longer says "will not write twice": a repeat is safe because the write is version-checked, and may add another version of the same value.
  
  Recovery hardening: the read script reports an unsearchable directory or a dangling symlink as unreadable, never absent; only operator certificate access is used (a host whose flag is off is reported unreadable); command output is read incrementally with a 2 MB cap and the child is stopped past it; `.env` records split on LF only; a GitHub scope that cannot be read fails the run, and a variable that was read and is blank is `unset in GitHub`, and one whose scope could not be read is unreadable (the host copy is never stored in its place); the four VAPID inputs and the Langfuse key pair are recovered and written all together or not at all; operator auth values the host writes only while the listener is on are `not recoverable` while it is off; a record whose write answer was lost is `outcome unknown`, and only later records are `not attempted`.
- New `infra vault inputs import | set | status`: the operator's own inputs (the keys, tokens and addresses that sat in the repo-root `.env`) move into the secret store, declared by a names-only manifest (`apps/vault/config/inputs.json`). `import` reads the `.env` by name and writes each input to its record create-only and resumable, reporting created, already present, conflict, absent at source and skipped by name; it never overwrites a value. `set <NAME>` takes one value at a hidden prompt and writes it with a version check, keeping the record's other fields. `status` shows coverage by record with the recovery source of what is missing. All three are operator-session commands, CLI-only, and print names and counts, never a value. The VPN address has its own record, readable by the status tier, and is refused in `config/hosts`. The operator policy gains create, read and update (no delete) on the declared records. ([#2321](https://github.com/marcusrbrown/infra/pull/2321))
  
  Operator commands now take their inputs from the store, never from `.env` or the shell. `infra run provision:<app>` (CLI-only) opens the operator session once, reads the inputs the manifest declares for that provision script and starts it under `bun --env-file=/dev/null` with exactly those names plus PATH, HOME and, for droplet scripts, SSH_AUTH_SOCK. Every `<app> deploy --local` builds its child environment from the same source, reads the certificate preflight's host from it and signs under the same session, so one Touch ID covers the reads and the certificate. `cliproxy keys|config|reset-quota|models|status`, `agent setup` and `vpn client add` read their management key, API key, VPN endpoint and server key from the store. A missing required input stops the command before anything remote and is named, never its value; a sealed, unreachable or refusing store stops it with the next step. Under GitHub Actions, and inside `infra mcp`, the injected environment is used as before. The root `provision:*` and `deploy:*` wrappers delegate to these commands under `--env-file=/dev/null`. The vault's own `provision:vault` and recovery `vault deploy --local` take their inputs from the offline kit (`--kit-file <0600 file>` or `--kit-prompt`) and never from the store. `gateway deploy --local` takes `--gateway-image-digest` and `--workspace-image-digest`, and `traces deploy --local` takes `--collector-image`, because a workflow builds those images and the store does not hold them.
  
  Review follow-ups: the recovery `vault deploy --local --kit-file|--kit-prompt` connects on the offline kit's identity (the kit key, or your agent when the kit has none) with no store call and no Touch ID, over `-F /dev/null`, the pinned host keys and no shared connection, and the kit may carry `DIGITALOCEAN_ACCESS_TOKEN`, which is never passed on. `infra run provision:vault` names a restore or rehearsal with `--restore-uuid`, `--data-volume`, `--droplet-name` and `--firewall-name`, checked as one set before anything is read or started. A key held in the store is sent only to `https://cliproxy.fro.bot`; another `--url` or `CLIPROXY_URL` is refused and asks for `--key`. A retried `vault inputs set` keeps its original version and reports a conflict rather than rebasing. `gateway deploy` with the four push inputs empty stops over a host that has the push files. `--gateway-image-digest`, `--workspace-image-digest`, `--collector-image`, `--kit-file` and `--kit-prompt` are refused without `--local`. `vault inputs import` exits 1 while a conflict remains.
  
  Round-1 follow-ups: a request that carries a stored key never follows a redirect (a 3xx is an error naming the status). `vault inputs set <NAME> --stdin` stores a piped value byte for byte (a PEM keeps its newlines) and refuses an empty value or a terminal. `gateway deploy --local --disable-push` is the deliberate local rollback of operator push; the push-files stop applies to store-backed local deploys only, so the Actions rollback is unchanged. `DASHBOARD_OPERATOR_PUSH_ENABLED` is a required input for `deploy:dashboard` and must be exactly `true` or `false`. An offline kit with no key offers only the agent's keys.
  
  Round-2 follow-up: `vault inputs unset <NAME>…` removes inputs from the store, version-checked, keeping every other field byte for byte (a record left empty is kept; the four gateway VAPID inputs go all four or none). It completes the store-backed rollback of operator push: `vault inputs unset` the four, then `gateway deploy --local --disable-push`.

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `e388cf4` of `anomalyco/opencode`. ([#2325](https://github.com/marcusrbrown/infra/pull/2325))

## 0.34.0

### Minor Changes

- `agent storage` gains a `--profile` option and `single-workflow` becomes the default. It wires a per-repository IAM user for `fro-bot/agent` runs that use `isolate-agent: true`: four `FRO_BOT_S3_*` variables, plus the two secrets `FRO_BOT_S3_ACCESS_KEY_ID` and `FRO_BOT_S3_SECRET_ACCESS_KEY`, which it reads from the provisioner's 0600 key file (`--key-file`) and then deletes. It verifies the Fro Bot workflow (`--workflow`), including one behind a local composite action, and can edit a local checkout in place (`--write-workflow`, a local-only step; wiring verifies the default-branch workflow and an audited `fro-bot/agent` release first). Use `--profile fro-bot-storage` for the existing OIDC role; a manifest for the other profile is refused. `agent storage teardown` reads the profile from the manifest and also removes the two secrets. The provisioner child process now runs with `--env-file=/dev/null` and an allowlisted environment. ([#2307](https://github.com/marcusrbrown/infra/pull/2307))

### Patch Changes

- The `fro-bot-storage` (OIDC) workflow verifier now requires `s3-sse-encryption: AES256` on the `fro-bot/agent` step, and the pasteable workflow snippet includes it. The action defaults to `aws:kms` on AWS S3, which does not match the bucket's SSE-S3 default. ([#2314](https://github.com/marcusrbrown/infra/pull/2314))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `2f77730` of `anomalyco/opencode`. ([#2315](https://github.com/marcusrbrown/infra/pull/2315))

## 0.33.2

### Patch Changes

- The broker host uses certificate SSH. `broker logs` and `broker deploy --local` now sign a short-lived operator certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). If the certificate cannot be signed, the command stops. `broker status` is unchanged: it checks `/healthz` over HTTPS and uses no SSH. ([#2297](https://github.com/marcusrbrown/infra/pull/2297))

- The cliproxy host uses certificate SSH. Every `cliproxy` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). `cliproxy status` reads the running image through a status certificate; if it cannot be signed, status reports the image as unavailable and still runs its HTTPS checks. `cliproxy open`, `cliproxy login` and `cliproxy deploy --local` sign an operator certificate, so re-authenticating a provider needs the store unsealed, `infra login` and a Touch ID. If the certificate cannot be signed, those commands stop. ([#2299](https://github.com/marcusrbrown/infra/pull/2299))

- The dashboard host uses certificate SSH. Every `dashboard` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). `dashboard status` uses a status certificate. `dashboard logs` and `dashboard deploy --local` sign an operator certificate. If the certificate cannot be signed, the command stops. ([#2295](https://github.com/marcusrbrown/infra/pull/2295))

- The gateway host uses certificate SSH. Every `gateway` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). `gateway status` uses a status certificate. `gateway logs`, `gateway backup` and `gateway restore` sign an operator certificate, and `gateway deploy --local` does too. If the certificate cannot be signed, the command stops. ([#2291](https://github.com/marcusrbrown/infra/pull/2291))

- The traces host uses certificate SSH. Every `traces` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback. `traces status` uses a status certificate. `traces logs`, `traces open`, `traces ingest`, `traces sender`, `traces reader`, `traces reader backend` and `traces deploy --local` sign an operator certificate. If the certificate cannot be signed, the command stops. ([#2289](https://github.com/marcusrbrown/infra/pull/2289))

- The umami host uses certificate SSH. Three commands connect to it over SSH, and all three now use a short-lived certificate from the store with no static-key fallback: `umami status` and `umami logs` use a status or operator certificate, and `umami deploy --local` signs an operator certificate. If the certificate cannot be signed, the command stops. ([#2286](https://github.com/marcusrbrown/infra/pull/2286))

- The vpn host uses certificate SSH. Every `vpn` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). `vpn status` uses a status certificate and connects as `infra-status`. `vpn logs` and `vpn deploy --local` sign an operator certificate and connect as `ubuntu`; `vpn logs` used to build its own static `ssh` command and now goes through the same certificate path as every other host's logs. If the certificate cannot be signed, those commands stop. `vpn client add|list|remove` touch no host and are unchanged. ([#2301](https://github.com/marcusrbrown/infra/pull/2301))

- The `deploy --local` help example for the hosts on certificate SSH (vault, umami, traces, gateway, dashboard, broker) now says the run signs a store certificate after `infra login` and one Touch ID, instead of pointing at an SSH agent. ([#2298](https://github.com/marcusrbrown/infra/pull/2298))

- `infra auth status-token issue` help shows the `workstation` consumer; the `mcp` consumer no longer exists. ([#2303](https://github.com/marcusrbrown/infra/pull/2303))

## 0.33.1

### Patch Changes

- `infra auth reads <accessor>` now runs. It always refused before, because its remote runner was never wired. The runner opens an operator-certificate SSH session to the vault host (`VAULT_HOST`, default `vault.fro.bot`), runs the read-only audit search with the accessor hash on stdin (never in argv), and removes the key afterwards. It signs through the same operator session the command already opened, so the whole command asks for Touch ID once. There is no static-key fallback: with the vault host's certificate flag off, the command refuses before it asks for Touch ID, and the message says so. An SSH failure now shows its stderr in the error. ([#2274](https://github.com/marcusrbrown/infra/pull/2274))

- `infra <app> deploy --local` runs on an operator certificate when the host's flag is on (all flags still ship off, so nothing changes until a host is cut over). The deploy signs the certificate, then every ssh and scp of the deploy runs with `-F /dev/null`, only the issued key and certificate, `IdentitiesOnly=yes`, `IdentityAgent=none` and the repo's pinned host keys; no agent and no `<APP>_SSH_KEY` or `SSH_AUTH_SOCK` is needed. If the certificate cannot be signed the run stops; it never falls back to a static key. `infra auth reads` now reports PARTIAL when a rotated audit file is missing from the weekly sequence, including when only the newest one is lost. `infra auth status-token issue --help` no longer names an `mcp` consumer: `infra mcp` uses the default status token. ([#2262](https://github.com/marcusrbrown/infra/pull/2262))

- The vault host uses certificate SSH. Two commands connect to it over SSH, and both now sign a short-lived operator certificate from the store instead of using a static key: `vault deploy --local` and `vault snapshot-token` (with or without `--address`). `vault status` is tokenless HTTPS and is unchanged, and the CLI has no `vault logs`. The Touch ID helper is never run under `bun test`. ([#2266](https://github.com/marcusrbrown/infra/pull/2266))
  
  Because the host refuses a certificate until it trusts the store's current CA, a replacement droplet in a restore and every host after a CA rotation need trust installed over the kit key first: `cert-cutover.ts install-trust --app vault --static` (operator script, not in the published CLI). See the Restore and CA rotation sections of `docs/runbooks/vault.md`.
- A certificate `--local` deploy reads the host's sshd journal position before it deploys and prints it with the certificate serial, so `cert-cutover logins --after-cursor` can prove the deploy logged in with that certificate whatever the workstation clock says. If the position cannot be read, nothing is deployed. ([#2276](https://github.com/marcusrbrown/infra/pull/2276))

- A command that needs the operator session now asks for Touch ID once, however many sessions it opens. Before, every session asked again: `cert-cutover.ts rotate-deploy-key` opened four and prompted four times. The released session is kept in the process's memory only (never a file or the environment), so the next command prompts again, with no grace window between commands. A refused or cancelled Touch ID is not kept. If the store refuses the kept token (HTTP 403), it is dropped and the error is reported, with no automatic retry or new prompt. The session is renewed once per process, and the recorded vault origin is still checked on every open. ([#2273](https://github.com/marcusrbrown/infra/pull/2273))
  
  A `clear` or `save` that finishes while a Touch ID release is still pending now ends that release: its token is not kept, and its callers are told to run the command again. A failed session renewal is retried by a later open in the same process, with no new prompt, and a 403 from the renewal drops the kept session.
  
  A `save` that finishes between a release and the renewal after it now fails that open with "run the command again" before anything is sent, instead of renewing the old token and filing the result under the new session.
- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `4ef2688` of `anomalyco/opencode`. ([#2265](https://github.com/marcusrbrown/infra/pull/2265))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `959af89` of `anomalyco/opencode`. ([#2260](https://github.com/marcusrbrown/infra/pull/2260))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `b8c9daf` of `anomalyco/opencode`. ([#2281](https://github.com/marcusrbrown/infra/pull/2281))

## 0.33.0

### Minor Changes

- Status commands now run in the status tier. `infra status` no longer reads `CLIPROXY_MANAGEMENT_KEY`: the CLIProxyAPI management checks report `unknown` there and run in full through `infra cliproxy status`. `infra status` warns on stderr when the status token has 14 days or less left. The MCP server in `opencode.jsonc` launches with `bun --no-env-file`, so it never loads the repo-root `.env`; it runs the same code as the CLI, with the environment its launcher gives it, so a host whose certificate flag is off still uses its static key. ([#2249](https://github.com/marcusrbrown/infra/pull/2249))
  
  Every host also gets a certificate SSH path behind a per-host flag, which ships off for every host: status commands connect as the restricted `infra-status` account with a certificate signed by the status token and parse a fixed status script's output (one connection, `unknown` with remediation if the host refuses), and logs, backup, restore, `cliproxy open` and `login`, and the `traces` commands connect as the operator with a certificate signed after Touch ID, with no agent and a key that is removed when the command ends. Until a host's flag flips, it keeps its static-key path unchanged. `@marcusrbrown/infra-shared` gains `ssh-ca-trust` and `status-script` for Unit 9's per-host cutover.
- The secret store is now backed up and monitored. `infra vault status` shows the age of the last Raft snapshot from the public freshness marker, also while the store is sealed, and exits 1 when it is stale (older than 36 hours), missing or unreadable; `--json` carries `snapshot`. The marker probe in `infra status` and the public status snapshot is on, so a `snapshot-freshness` observation joins the vault app. `infra vault snapshot-token` issues the snapshot-only token the host's Raft snapshot timer reads, installs it over SSH stdin as a root-owned 0600 file, proves it on the host, revokes the token it replaces once the install is confirmed, then runs one snapshot. It is CLI-only: it is not an MCP tool and `opencode.jsonc` denies it. The vault deploy installs the timer and its script, and the store deploy now stops the edge whenever its final state read fails or says uninitialised. ([#2256](https://github.com/marcusrbrown/infra/pull/2256))

- The secret store now appears in `infra status`, `infra status --json` and the public status snapshot as a `vault` app. Its reachability observation reads `sys/seal-status` over public HTTPS with no token: a reachable, unsealed store passes, and a sealed or uninitialised store fails with the reason `sealed` or `uninitialized`. The status history gains an `apps/vault.json` file; an artifact written before it reads as no samples. A probe of the snapshot freshness marker is built but off, so nothing is requested or reported for it yet: it is switched on when the snapshot timer and its Caddy route ship. The vault status code now shares one seal-status classifier between `vault status` and the status probe. ([#2244](https://github.com/marcusrbrown/infra/pull/2244))

## 0.32.0

### Minor Changes

- New sign-in and token commands for the secret store. `infra login` confirms you are present (Touch ID), opens GitHub through Dex, takes the authenticator code at a hidden prompt, and keeps the operator session in the Keychain, where only the Touch ID helper can release it. `infra logout` revokes it and clears it. `infra auth revoke-all` ends every token in the store, yours last. `infra auth status-token issue | list | revoke` manages the read-only status tokens: a 90-day token that is not renewable and survives your logout, written to a 0600 file under `~/.config/infra/` and never printed. `infra auth reads <accessor>` lists what a token read from the audit log, and reports a search that cannot cover the token's whole life as partial. None of these commands is available over MCP. The operator session renews itself each time Touch ID releases it, up to its 8 hour maximum. A later `vault configure` run now takes the operator session, so it needs neither the root token nor `VAULT_OIDC_CLIENT_SECRET`: the secret is needed only for `--root` and `--rotate-oidc-secret`, and a run that finds the OIDC config drifted stops with nothing written and asks for it. The session and each status token file record the vault that issued them, and every command refuses to send one to a different vault than `VAULT_HOST` resolves to: a Keychain session from before this change is refused with `infra login`, and a token file from before it is refused with the steps to revoke its accessor on the issuing vault, delete the file and issue a new token. ([#2241](https://github.com/marcusrbrown/infra/pull/2241))

## 0.31.0

### Minor Changes

- New command `agent plugin systematic` publishes a named Systematic routing profile from your `~/.config/opencode/systematic.jsonc` as each named repository's `FRO_BOT_SYSTEMATIC_CONFIG` variable, so Fro Bot runs route subagents to the profile's models. Pass `--repo OWNER/REPO` (repeatable, or a comma list) and `--profile NAME`; both are required, and a run missing either exits 1 with a usage error before any `gh` call. The command keeps no repository-to-profile mapping and takes no mapping file. It checks every payload against Systematic's published config schema, the provider allowlist (`--providers`, default `anthropic,openai`) and model-id format before the first write, writes only on a difference, reads each value back, and reports whether each `fro-bot/agent` step passes `systematic-config` from the variable. `--plan` reports without writing. It never edits a repository's workflows. Interactive `agent setup` now offers the same profile for the repository being set up; the picker lists your profiles and defaults to skip. ([#2226](https://github.com/marcusrbrown/infra/pull/2226))
  
  The minimum Bun is now 1.3.6, the first release with `Bun.JSONC`, which the command uses to read your config.
- Add `infra vault status`, `infra vault unseal` and `infra vault deploy` for the new OpenBao secret store. `vault status` reads the store's public HTTPS endpoint and reports whether it is reachable, sealed or unsealed, and whether its audit device can write; it needs no token and is available over `infra mcp`. `vault unseal` takes the unseal share at a hidden prompt (or on standard input when there is no terminal) and sends it over HTTPS only; it is not available over `infra mcp`. `vault deploy` triggers the Deploy Vault workflow, or with `--local` runs the deploy script with only the named deploy inputs and no `.env` file; it is not available over `infra mcp` either. `VAULT_HOST` overrides the default store name `vault.fro.bot`. The hidden prompt that `traces reader backend` uses now lives in a shared helper. ([#2223](https://github.com/marcusrbrown/infra/pull/2223))

- Add `vault configure` (checkout only) to apply the secret store's configuration from code: the OIDC sign-in role bound to the numeric GitHub user ID, login MFA (TOTP), the operator, status and snapshot policies, the SSH CA roles, the status and snapshot token roles, and the non-secret host names. It runs from a `marcusrbrown/infra` checkout only (`bun packages/cli/src/cli.ts vault configure …`); the published package does not ship `apps/vault`. The first run (`--root`) reads the init root token at a hidden prompt, puts login MFA in force before the OIDC role exists, applies everything, and enrols the operator's TOTP, showing the seed once on the terminal only. It leaves the root token valid: `--revoke-root` revokes it as a separate step once a login with the TOTP code works, and confirms a 403. `--reenrol` destroys and regenerates the TOTP secret for a seed that never arrived. Later runs make no writes when nothing drifted, but need the operator session, which is not available yet. The command is not available over `infra mcp`. `--rotate-oidc-secret` writes a rotated OIDC client secret. ([#2230](https://github.com/marcusrbrown/infra/pull/2230))

### Patch Changes

- The package now ships the Swift source for a small Touch ID helper (`native/touchid-helper/main.swift`). It is groundwork for `infra login` and no command uses it yet. When a later release needs it, the CLI compiles it on first use with the Xcode Command Line Tools, signs it ad hoc and caches it under `~/.local/share/infra/touchid-helper/`. The helper keeps a session in the macOS Keychain, releases it only after Touch ID, and refuses without any prompt in an SSH session, with the screen locked or with no sensor. ([#2220](https://github.com/marcusrbrown/infra/pull/2220))

- Pin the vault.fro.bot host keys so vault deploys connect with strict host-key checking. ([#2227](https://github.com/marcusrbrown/infra/pull/2227))

## 0.30.12

### Patch Changes

- `dashboard deploy --local` now passes only PATH, HOME, SSH_AUTH_SOCK and the named dashboard deploy inputs to the deploy script instead of your whole environment, and no longer lets Bun load a `.env` file into the deploy script. The `broker status --key` and `broker logs --key` help text now says which variables each command reads. ([#2213](https://github.com/marcusrbrown/infra/pull/2213))

- `gateway`, `umami`, `vpn`, `cliproxy`, `broker` and `traces` `deploy --local` no longer let Bun load a `.env` file into the deploy script. The deploy script now sees only the variables the CLI passes it, as `dashboard deploy --local` already did. The commands pass `--env-file=/dev/null` to the deploy script's Bun, which works on every Bun the CLI supports, instead of `--no-env-file`, which Bun before 1.3.3 ignores. `dashboard deploy --local` now does the same. The `gateway`, `umami` and `vpn` commands now run `src/deploy.ts` from the app directory instead of through the package `deploy` script, and their `--dry-run` output prints the working directory. The minimum Bun is now 1.0.31; the bundle did not start on 1.0.30 and earlier. The deploy script now runs on the same Bun that runs the CLI instead of the first `bun` on PATH. ([#2216](https://github.com/marcusrbrown/infra/pull/2216))

## 0.30.11

### Patch Changes

- `traces sender add` no longer tells you to revoke every other token in the group: it lists their fingerprints, says they stay valid, and asks you to revoke only the one the new token replaces. ([#2209](https://github.com/marcusrbrown/infra/pull/2209))

## 0.30.10

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `cb0fa62` of `anomalyco/opencode`. ([#2194](https://github.com/marcusrbrown/infra/pull/2194))

## 0.30.9

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `673594b` of `anomalyco/opencode`. ([#2190](https://github.com/marcusrbrown/infra/pull/2190))

## 0.30.8

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `030291b` of `anomalyco/opencode`. ([#2176](https://github.com/marcusrbrown/infra/pull/2176))

## 0.30.7

### Patch Changes

- `traces reader backend` now accepts a reader-gate check failure that names the HTTP status Langfuse answered (`read-failed:404`), so a failed key check is diagnosable without host logs. ([#2121](https://github.com/marcusrbrown/infra/pull/2121))

## 0.30.6

### Patch Changes

- `infra traces reader add|list|revoke` manages reader tokens for the agent read routes on the trace host. `add <consumer>` writes a token for a named consumer, proves it on both routes, then delivers it once: to a GitHub Actions secret on stdin (`--repo`), or to a 0600 file on this machine. `--replace` installs a new token beside the old one and removes the old one only after delivery. `revoke` removes a consumer's tokens, or one by fingerprint, and proves 401 on both routes. `revoke --all` is the kill switch. `infra traces reader backend langfuse|grafana|status` installs, rotates and checks the Langfuse Viewer key and the Grafana service-account token the gate reads with. Neither credential is ever printed or sent as an argument. None of these commands is exposed over MCP. ([#2119](https://github.com/marcusrbrown/infra/pull/2119))

## 0.30.5

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `44344bd` of `anomalyco/opencode`. ([#2104](https://github.com/marcusrbrown/infra/pull/2104))

- `infra traces logs` accepts the new `embedder` service, the local embedding server that Langfuse Topics uses. `infra traces status` shows its `embedder-health` check with the monitoring checks, so a dead embedder fails the health path and never refuses `infra traces ingest open`. ([#2105](https://github.com/marcusrbrown/infra/pull/2105))

- `infra traces logs` accepts the new `prometheus` service, and `infra traces deploy --local` forwards `TRACES_DISCORD_WEBHOOK_URL`, the address the trace stack's Grafana alert rules post to. `infra traces status` now shows the ingest verdict and the monitoring verdict (Grafana and Prometheus) apart, and `infra traces ingest open` reads the ingest verdict only, so a failing monitoring check no longer refuses an open. ([#2101](https://github.com/marcusrbrown/infra/pull/2101))

## 0.30.4

### Patch Changes

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `13d601e` of `anomalyco/opencode`. ([#2085](https://github.com/marcusrbrown/infra/pull/2085))

## 0.30.3

### Patch Changes

- The MCP server now exposes the global `--verbose` option on every tool, coerces tool arguments the way the CLI parses flags, and rejects invalid values with an `InvalidParams` error. ([#2063](https://github.com/marcusrbrown/infra/pull/2063))

## 0.30.2

### Patch Changes

- `traces status` now prints the collector's ingest counts: spans accepted and refused per sender group and requests per HTTP status code, as totals since the collector started (two `Ingest` lines in text, `health.ingest` in `--json`). A reporter that does not send the counts prints nothing extra. The health verdict now fails on a 503 from ingest only; a 429 from the byte limiter no longer marks the stack unhealthy. ([#2049](https://github.com/marcusrbrown/infra/pull/2049))

## 0.30.1

### Patch Changes

- `cliproxy status` now reads the OpenCode Go `settings.json` from `main` at run time, as it already does for the privacy snapshot, so a published CLI follows an emergency disable or a re-enable without a release. The read is tokenless, bounded in time and size, and parsed strictly; when it fails the bundled settings are used and the route line says why (`Go settings: bundled (<reason>)`). `cliproxy monitor` and the status snapshot still use the committed file. ([#2045](https://github.com/marcusrbrown/infra/pull/2045))

- Refresh the bundled OpenCode Go privacy snapshot to upstream commit `2720b4b` of `anomalyco/opencode`. ([#2046](https://github.com/marcusrbrown/infra/pull/2046))

## 0.30.0

### Minor Changes

- `status` and `status snapshot` now check that the VPN box is reachable: a plain TCP connect to its SSH port, with nothing sent or read. A failure is recorded as one of the fixed reasons `timeout`, `refused`, `unreachable`, `dns`, `error` or `invalid-config`; the box address is never printed or recorded. The snapshot reads the address from `VPN_PROBE_HOST` (and `status` also from `VPN_HOST`); without it the check is "not measured", never a failure. The check uses the existing `public-reachability` observation, with a new `tcp` value for its `source` in `status --json`. When the newest `main` deployment is waiting at its approval gate, the deploy state now reports the newest deployment that finished, marked `newer_at_gate`, so a failure before a parked gate stays visible. ([#2038](https://github.com/marcusrbrown/infra/pull/2038))

### Patch Changes

- `traces sender add` accepts a repository whose name starts with a dot, such as `fro-bot/.github`, for `--repo` and `--org-repo`. ([#2036](https://github.com/marcusrbrown/infra/pull/2036))

## 0.29.3

### Patch Changes

- `gateway restore` now uses one SSH connection for its nine remote calls instead of one each, so the host's limit on new SSH connections no longer locks the operator out partway through a CA restore. Host-key pinning is unchanged. ([#2032](https://github.com/marcusrbrown/infra/pull/2032))

## 0.29.2

### Patch Changes

- `status snapshot` probes and records `traces` again now that the trace stack is deployed, so its public health path and deploy state appear on the status pages. ([#2023](https://github.com/marcusrbrown/infra/pull/2023))

## 0.29.1

### Patch Changes

- The `traces` commands that make several calls to the host (`status`, `ingest` and `sender`) now use one SSH connection each, so the host's limit on new SSH connections no longer locks the operator out partway through a command. ([#2012](https://github.com/marcusrbrown/infra/pull/2012))

## 0.29.0

### Minor Changes

- Add the `traces` command group for the trace collection stack: `status`, `logs`, `open` (SSH tunnel to Langfuse and Grafana), `ingest hold|open|status`, `deploy`, and `sender add|list|revoke` for sender tokens. `infra status` gains a `traces` row. Only `traces status` is exposed as an MCP tool. ([#2007](https://github.com/marcusrbrown/infra/pull/2007))

### Patch Changes

- `status snapshot` no longer probes or records an app whose host is not deployed yet (`traces` today), so a missing host is not reported as an outage in the public status history. ([#2009](https://github.com/marcusrbrown/infra/pull/2009))

## 0.28.2

### Patch Changes

- `cliproxy status` now checks the OpenCode Go models against the current privacy snapshot on `main`, not the copy bundled when the CLI was released. If it cannot read that snapshot, it falls back to the bundled copy and warns that the current policy was not checked. ([#1997](https://github.com/marcusrbrown/infra/pull/1997))

## 0.28.1

### Patch Changes

- `cliproxy status` and `cliproxy monitor` now treat the OpenCode Go credits fallback as a working route billed differently: a warning that names the billing source, not an outage, issue, Discord alert or failing exit code. ([#1852](https://github.com/marcusrbrown/infra/pull/1852))

## 0.28.0

### Minor Changes

- Add `opencode-go` as a provider for `agent setup` and `cliproxy setup`, and as a filter for `cliproxy models`. A repo opts in with `--providers anthropic,opencode-go --model opencode-go/<id>`: setup writes the `opencode-go` proxy base URL and an `opencode-go` auth entry that reuses the repo's proxy key, and verifies the model is exposed under `owned_by: opencode-go` (the bare or `opencode-go/`-prefixed id both count), pointing at the cliproxy deploy when it is not. `cliproxy models opencode-go` lists the Go models once each. ([#1804](https://github.com/marcusrbrown/infra/pull/1804))

- Monitor and report the OpenCode Go route on its own. `cliproxy monitor` now probes two routes in one run and prints a second `CLIProxy Go monitor probe:` line; the Go probe lists `/v1/models`, treats any exposed model that the privacy snapshot does not allow as `privacy-noncompliant`, then sends one `max_tokens: 1` request with a fresh `x-opencode-session` and requires `billing_source: go`. Plan limits (429 or 402), billing outside the Go plan, a lost provider, a proxy that stops forwarding the session header (`session-header-dropped`) and auth failures open a Go-only issue with its own label, marker and Discord alert; the Claude issue and alert are unchanged. `cliproxy status` adds an `OpenCode Go route` check next to the Claude provider-auth check. `status --json` and the history gain a `provider-route-go` observation (route state and reason only, never cost or usage); the public site still builds its end-to-end cell, verdict and stale flag from `provider-route` alone. ([#1804](https://github.com/marcusrbrown/infra/pull/1804))

## 0.27.2

### Patch Changes

- `keeweb status` now reports the last successful deploy from the newest successful `main` deployment of the `keeweb` environment, so a successful workflow run whose deploy job was skipped no longer counts and router-driven deploys are found. ([#1789](https://github.com/marcusrbrown/infra/pull/1789))

## 0.27.1

### Patch Changes

- `status snapshot` now requires `--history` and `gateway restore` requires `--input`, failing with a clear error when the option is missing. Help output uses the compact layout and marks required options. ([#1761](https://github.com/marcusrbrown/infra/pull/1761))

## 0.27.0

### Minor Changes

- Add `status snapshot --history <dir> [--bootstrap] [--now <iso>]`, a CLI-only command that takes one public-safe status sample (public probes, the GitHub Deployments state and the auth monitor probe, with no SSH) and merges it into a 90-day history directory, refusing to write if any history invariant fails, plus `status history-locate`, which finds the newest snapshot history artifact on `main`. Unified `status` now reads each app's Deploy state and cliproxy's End-to-end result from GitHub when `GITHUB_TOKEN` or `GH_TOKEN` is set. ([#1756](https://github.com/marcusrbrown/infra/pull/1756))

- `status --json` now prints a schema-versioned envelope (`{schemaVersion, generatedAt, apps}`) of typed observations and facts per app instead of one flat summary object per app, and the `status` table has the columns App, Reachability, Container, Deploy, End-to-end and Resource; the command's own `--verbose` option was removed because it no longer changes the output. ([#1753](https://github.com/marcusrbrown/infra/pull/1753))

## 0.26.3

### Patch Changes

- `cliproxy monitor` and `cliproxy status` now treat an unregistered Anthropic provider (HTTP 400 `model_not_found`) as a dead provider, so a lost Claude credential opens the outage issue and sends the Discord alert. ([#1729](https://github.com/marcusrbrown/infra/pull/1729))

## 0.26.2

### Patch Changes

- Group update for dependencies: `@modelcontextprotocol/sdk`, `@types/bun`, `bun` ([#1682](https://github.com/marcusrbrown/infra/pull/1682))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.

## 0.26.1

### Patch Changes

- `status` now reports a gateway with a stopped service as `DEGRADED` with its service states, matching the other apps, instead of `ERROR: No services reported`. ([#1663](https://github.com/marcusrbrown/infra/pull/1663))

- `gateway status` shows the workspace memory limit and usage, its out-of-memory kill count, restart count, and the OpenCode supervisor state. `gateway status --json` prints `{ok, services, workspace}`, and `status --json` adds a structured `gateway.workspace` field. ([#1659](https://github.com/marcusrbrown/infra/pull/1659))

## 0.26.0

### Minor Changes

- Update npm dependency `@goke/mcp` from `0.0.13` to `0.1.0` ([#1577](https://github.com/marcusrbrown/infra/pull/1577))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.

## 0.25.2

### Patch Changes

- `agent storage` now accepts any full-SHA `fro-bot/agent` pin in the storage job instead of one verified SHA, so a routine Action bump no longer needs a CLI change. Tag and branch pins are still rejected. Handoff manifests label the S3 key layout as `fro-bot-agent-s3-layout/1`; manifests carrying the earlier `fro-bot/agent@v0.118.2` or `@v0.119.2` label are still accepted. ([#1551](https://github.com/marcusrbrown/infra/pull/1551))

## 0.25.1

### Patch Changes

- Fix `gateway backup --include-ca` and `gateway restore --include-ca` targeting the wrong Docker volume: they now use the live `fro-bot_mitmproxy-certs` volume and fail instead of creating an empty one when it is missing. ([#1515](https://github.com/marcusrbrown/infra/pull/1515))

## 0.25.0

### Minor Changes

- Update npm dependency `@modelcontextprotocol/sdk` from `1.31.0` to `1.32.0` ([#1475](https://github.com/marcusrbrown/infra/pull/1475))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.

### Patch Changes

- Update npm dependency `@modelcontextprotocol/sdk` from `1.32.0` to `1.32.1` ([#1498](https://github.com/marcusrbrown/infra/pull/1498))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.

## 0.24.0

### Minor Changes

- Update npm dependency `@modelcontextprotocol/sdk` from `1.30.1` to `1.31.0` ([#1464](https://github.com/marcusrbrown/infra/pull/1464))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.

### Patch Changes

- Update npm dependency `@modelcontextprotocol/sdk` from `1.30.0` to `1.30.1` ([#1447](https://github.com/marcusrbrown/infra/pull/1447))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.

## 0.23.0

### Minor Changes

- Update dependencies ([#1347](https://github.com/marcusrbrown/infra/pull/1347))
  
  **Dependencies updated**: `yaml`

## 0.22.0

### Minor Changes

- Add `cliproxy reset-quota` for resetting one auth record's quota and listing valid auth indexes. ([#1208](https://github.com/marcusrbrown/infra/pull/1208))

- Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3`, `eslint` ([#1205](https://github.com/marcusrbrown/infra/pull/1205))

### Patch Changes

- Update Docker image `eceasy/cli-proxy-api` from `7.2.143` to `7.2.144` ([#1206](https://github.com/marcusrbrown/infra/pull/1206))

- Update Docker image `eceasy/cli-proxy-api` from `7.2.141` to `7.2.142` ([#1196](https://github.com/marcusrbrown/infra/pull/1196))

- Update Docker image `eceasy/cli-proxy-api` from `7.2.142` to `7.2.143` ([#1200](https://github.com/marcusrbrown/infra/pull/1200))

## 0.21.0

### Minor Changes

- Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1188](https://github.com/marcusrbrown/infra/pull/1188))

### Patch Changes

- Group update for npm dependencies: `@bfra.me/eslint-config`, `@bfra.me/tsconfig` ([#1178](https://github.com/marcusrbrown/infra/pull/1178))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.
- Update Docker image `eceasy/cli-proxy-api` from `7.2.140` to `7.2.141` ([#1184](https://github.com/marcusrbrown/infra/pull/1184))

## 0.20.0

### Minor Changes

- Group update across managers: npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3`, `@bfra.me/prettier-config`, `@types/bun`; GitHub Actions workflow dependencies: `bfra-me/.github`, `fro-bot/agent` ([#1172](https://github.com/marcusrbrown/infra/pull/1172))

## 0.19.0

### Minor Changes

- Report running and latest CLIProxyAPI versions separately in status output. ([#1165](https://github.com/marcusrbrown/infra/pull/1165))

## 0.18.0

### Minor Changes

- Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1160](https://github.com/marcusrbrown/infra/pull/1160))

## 0.17.0

### Minor Changes

- Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1146](https://github.com/marcusrbrown/infra/pull/1146))

- Update Docker image `oven/bun` from `1.3.14-alpine` to `1.4.0-alpine` ([#1144](https://github.com/marcusrbrown/infra/pull/1144))

- Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1146](https://github.com/marcusrbrown/infra/pull/1146))

### Patch Changes

- Update Docker image `eceasy/cli-proxy-api` from `7.2.139` to `7.2.140` ([#1159](https://github.com/marcusrbrown/infra/pull/1159))

- Update Docker image `eceasy/cli-proxy-api` from `7.2.138` to `7.2.139` ([#1153](https://github.com/marcusrbrown/infra/pull/1153))

- Update Docker image `eceasy/cli-proxy-api` from `7.2.137` to `7.2.138` ([#1151](https://github.com/marcusrbrown/infra/pull/1151))

- Update Docker image `umamisoftware/umami` from `3.3.0` to `3.3.1` ([#1145](https://github.com/marcusrbrown/infra/pull/1145))

- Update Docker image `eceasy/cli-proxy-api` from `7.2.136` to `7.2.137` ([#1140](https://github.com/marcusrbrown/infra/pull/1140))

## 0.16.0

### Minor Changes

- Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1128](https://github.com/marcusrbrown/infra/pull/1128))

- Group update across managers: npm dependency: `@goke/mcp`; dependency: `bfra-me/.github`; GitHub Actions workflow dependency: `bfra-me/.github` ([#1132](https://github.com/marcusrbrown/infra/pull/1132))
  
  **Multi-package update** for packages: `@marcusrbrown/infra`.
- Update dependencies ([#1119](https://github.com/marcusrbrown/infra/pull/1119))
  
  **Dependencies updated**: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3`

### Patch Changes

- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1094](https://github.com/marcusrbrown/infra/pull/1094))

- Update Docker image `eceasy/cli-proxy-api` from `7.2.134` to `7.2.135` ([#1124](https://github.com/marcusrbrown/infra/pull/1124))

- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1094](https://github.com/marcusrbrown/infra/pull/1094))

- Update Docker image `postgres` ([#1103](https://github.com/marcusrbrown/infra/pull/1103))

- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.132` to `7.2.133` ([#1099](https://github.com/marcusrbrown/infra/pull/1099))

- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.131` to `7.2.132` ([#1092](https://github.com/marcusrbrown/infra/pull/1092))

- Update Docker image `eceasy/cli-proxy-api` from `7.2.135` to `7.2.136` ([#1133](https://github.com/marcusrbrown/infra/pull/1133))

## 0.15.4
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.120` to `7.2.121` ([#1053](https://github.com/marcusrbrown/infra/pull/1053))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.119` to `7.2.120` ([#1050](https://github.com/marcusrbrown/infra/pull/1050))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.130` to `7.2.131` ([#1086](https://github.com/marcusrbrown/infra/pull/1086))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.124` to `7.2.125` ([#1068](https://github.com/marcusrbrown/infra/pull/1068))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1062](https://github.com/marcusrbrown/infra/pull/1062))


- 📦 Update 7 GitHub Actions workflow dependencies ([#1074](https://github.com/marcusrbrown/infra/pull/1074))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.128` to `7.2.129` ([#1082](https://github.com/marcusrbrown/infra/pull/1082))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.129` to `7.2.130` ([#1083](https://github.com/marcusrbrown/infra/pull/1083))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.118` to `7.2.119` ([#1046](https://github.com/marcusrbrown/infra/pull/1046))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.121` to `7.2.122` ([#1060](https://github.com/marcusrbrown/infra/pull/1060))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1054](https://github.com/marcusrbrown/infra/pull/1054))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1067](https://github.com/marcusrbrown/infra/pull/1067))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.127` to `7.2.128` ([#1075](https://github.com/marcusrbrown/infra/pull/1075))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.122` to `7.2.123` ([#1061](https://github.com/marcusrbrown/infra/pull/1061))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.123` to `7.2.124` ([#1066](https://github.com/marcusrbrown/infra/pull/1066))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.125` to `7.2.126` ([#1070](https://github.com/marcusrbrown/infra/pull/1070))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.126` to `7.2.127` ([#1071](https://github.com/marcusrbrown/infra/pull/1071))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1088](https://github.com/marcusrbrown/infra/pull/1088))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3`, `eslint` ([#1076](https://github.com/marcusrbrown/infra/pull/1076))


- 🐳 Update Docker image `umamisoftware/umami` from `3.2.0` to `3.3.0` ([#1079](https://github.com/marcusrbrown/infra/pull/1079))

## 0.15.3
### Patch Changes


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1035](https://github.com/marcusrbrown/infra/pull/1035))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.117` to `7.2.118` ([#1043](https://github.com/marcusrbrown/infra/pull/1043))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.115` to `7.2.116` ([#1031](https://github.com/marcusrbrown/infra/pull/1031))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.116` to `7.2.117` ([#1040](https://github.com/marcusrbrown/infra/pull/1040))

## 0.15.2
### Patch Changes


- Align agent S3 IAM grants and handoff manifests with the pinned `fro-bot/agent@v0.96.0` key-layout contract. ([#1022](https://github.com/marcusrbrown/infra/pull/1022))

## 0.15.1
### Patch Changes


- Use dedicated `AGENT_AWS_*` credentials and a restricted child environment for `agent storage` AWS preflight. ([#1014](https://github.com/marcusrbrown/infra/pull/1014))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1020](https://github.com/marcusrbrown/infra/pull/1020))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1016](https://github.com/marcusrbrown/infra/pull/1016))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.114` to `7.2.115` ([#1018](https://github.com/marcusrbrown/infra/pull/1018))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.113` to `7.2.114` ([#1015](https://github.com/marcusrbrown/infra/pull/1015))

## 0.15.0
### Minor Changes


- Add the operator-facing `agent` command group for generalized Fro Bot setup and durable S3 storage configuration. ([#1001](https://github.com/marcusrbrown/infra/pull/1001))


### Patch Changes


- An unknown CLI command now exits non-zero and prints `Unknown command: <name>` on stderr, instead of silently falling back to root help with a success exit code. A mistyped command is now a detectable error in scripts and CI. ([#1001](https://github.com/marcusrbrown/infra/pull/1001))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.111` to `7.2.112` ([#992](https://github.com/marcusrbrown/infra/pull/992))


- 📦 Group update for npm dependencies: `@aws-sdk/client-iam`, `@aws-sdk/client-s3` ([#1003](https://github.com/marcusrbrown/infra/pull/1003))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#1002](https://github.com/marcusrbrown/infra/pull/1002))


- 📦 Update GitHub Actions workflow dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3`, `bfra-me/.github`, `bfra-me/.github/.github/workflows/renovate.yaml`, `bfra-me/.github/.github/workflows/update-repo-settings.yaml` ([#997](https://github.com/marcusrbrown/infra/pull/997))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.112` to `7.2.113` ([#1000](https://github.com/marcusrbrown/infra/pull/1000))

## 0.14.2
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.102` to `7.2.103` ([#961](https://github.com/marcusrbrown/infra/pull/961))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#983](https://github.com/marcusrbrown/infra/pull/983))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.104` to `7.2.106` ([#972](https://github.com/marcusrbrown/infra/pull/972))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.106` to `7.2.109` ([#973](https://github.com/marcusrbrown/infra/pull/973))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.103` to `7.2.104` ([#967](https://github.com/marcusrbrown/infra/pull/967))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.110` to `7.2.111` ([#982](https://github.com/marcusrbrown/infra/pull/982))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.109` to `7.2.110` ([#976](https://github.com/marcusrbrown/infra/pull/976))


- 📦 Update npm dependency `@modelcontextprotocol/sdk` from `1.29.0` to `1.30.0` ([#980](https://github.com/marcusrbrown/infra/pull/980))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3`, `eslint` ([#964](https://github.com/marcusrbrown/infra/pull/964))

## 0.14.1
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.100` to `7.2.101` ([#951](https://github.com/marcusrbrown/infra/pull/951))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.96` to `7.2.97` ([#929](https://github.com/marcusrbrown/infra/pull/929))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.94` to `7.2.95` ([#922](https://github.com/marcusrbrown/infra/pull/922))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#946](https://github.com/marcusrbrown/infra/pull/946))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.97` to `7.2.98` ([#939](https://github.com/marcusrbrown/infra/pull/939))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#956](https://github.com/marcusrbrown/infra/pull/956))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.101` to `7.2.102` ([#958](https://github.com/marcusrbrown/infra/pull/958))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3`, `ossf/scorecard-action` ([#931](https://github.com/marcusrbrown/infra/pull/931))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#940](https://github.com/marcusrbrown/infra/pull/940))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.95` to `7.2.96` ([#928](https://github.com/marcusrbrown/infra/pull/928))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.99` to `7.2.100` ([#945](https://github.com/marcusrbrown/infra/pull/945))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.98` to `7.2.99` ([#941](https://github.com/marcusrbrown/infra/pull/941))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.93` to `7.2.94` ([#917](https://github.com/marcusrbrown/infra/pull/917))

## 0.14.0
### Minor Changes


- Add scheduled CLIProxy Anthropic auth detection with GitHub issue and Discord transition alerts. ([#898](https://github.com/marcusrbrown/infra/pull/898))


### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.89` to `7.2.90` ([#889](https://github.com/marcusrbrown/infra/pull/889))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.88` to `7.2.89` ([#885](https://github.com/marcusrbrown/infra/pull/885))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#896](https://github.com/marcusrbrown/infra/pull/896))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.92` to `7.2.93` ([#900](https://github.com/marcusrbrown/infra/pull/900))


- 📦 Group update for npm dependencies: `@aws-sdk/client-lightsail`, `@aws-sdk/client-s3` ([#891](https://github.com/marcusrbrown/infra/pull/891))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.90` to `7.2.91` ([#890](https://github.com/marcusrbrown/infra/pull/890))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.91` to `7.2.92` ([#894](https://github.com/marcusrbrown/infra/pull/894))

## 0.13.22
### Patch Changes


- Fix pinned `known_hosts` resolution in the published CLI. The bundled host-key file resolved against the current working directory instead of the bundle location, so `infra status` and other SSH-based commands failed closed with "Pinned SSH known_hosts file not found" whenever run outside a repo checkout. The asset is now resolved relative to the bundle, keeping strict host-key checking intact. ([#881](https://github.com/marcusrbrown/infra/pull/881))

## 0.13.21
### Patch Changes


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1084.0` to `3.1085.0` ([#839](https://github.com/marcusrbrown/infra/pull/839))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.74` to `7.2.75` ([#850](https://github.com/marcusrbrown/infra/pull/850))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.86` to `7.2.88` ([#877](https://github.com/marcusrbrown/infra/pull/877))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.84` to `7.2.86` ([#872](https://github.com/marcusrbrown/infra/pull/872))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.76` to `7.2.77` ([#852](https://github.com/marcusrbrown/infra/pull/852))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.75` to `7.2.76` ([#851](https://github.com/marcusrbrown/infra/pull/851))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.80` to `7.2.81` ([#864](https://github.com/marcusrbrown/infra/pull/864))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.78` to `7.2.79` ([#857](https://github.com/marcusrbrown/infra/pull/857))


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1087.0` to `3.1088.0` ([#878](https://github.com/marcusrbrown/infra/pull/878))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.83` to `7.2.84` ([#871](https://github.com/marcusrbrown/infra/pull/871))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.73` to `7.2.74` ([#849](https://github.com/marcusrbrown/infra/pull/849))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.79` to `7.2.80` ([#859](https://github.com/marcusrbrown/infra/pull/859))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.82` to `7.2.83` ([#869](https://github.com/marcusrbrown/infra/pull/869))


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1085.0` to `3.1086.0` ([#865](https://github.com/marcusrbrown/infra/pull/865))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.72` to `7.2.73` ([#841](https://github.com/marcusrbrown/infra/pull/841))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.81` to `7.2.82` ([#868](https://github.com/marcusrbrown/infra/pull/868))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.77` to `7.2.78` ([#856](https://github.com/marcusrbrown/infra/pull/856))


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1086.0` to `3.1087.0` ([#873](https://github.com/marcusrbrown/infra/pull/873))

## 0.13.20
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.71` to `7.2.72` ([#836](https://github.com/marcusrbrown/infra/pull/836))

## 0.13.19
### Patch Changes


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1083.0` to `3.1084.0` ([#828](https://github.com/marcusrbrown/infra/pull/828))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.67` to `7.2.68` ([#824](https://github.com/marcusrbrown/infra/pull/824))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.68` to `7.2.71` ([#826](https://github.com/marcusrbrown/infra/pull/826))

## 0.13.18
### Patch Changes


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1082.0` to `3.1083.0` ([#819](https://github.com/marcusrbrown/infra/pull/819))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.66` to `7.2.67` ([#813](https://github.com/marcusrbrown/infra/pull/813))


- 📦 Update GitHub Actions workflow dependencies: `@aws-sdk/client-lightsail`, `fro-bot/agent` ([#814](https://github.com/marcusrbrown/infra/pull/814))


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1080.0` to `3.1081.0` ([#806](https://github.com/marcusrbrown/infra/pull/806))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.62` to `7.2.63` ([#803](https://github.com/marcusrbrown/infra/pull/803))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.58` to `7.2.61` ([#800](https://github.com/marcusrbrown/infra/pull/800))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.63` to `7.2.65` ([#804](https://github.com/marcusrbrown/infra/pull/804))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.65` to `7.2.66` ([#810](https://github.com/marcusrbrown/infra/pull/810))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.61` to `7.2.62` ([#802](https://github.com/marcusrbrown/infra/pull/802))

## 0.13.17
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.57` to `7.2.58` ([#798](https://github.com/marcusrbrown/infra/pull/798))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.51` to `7.2.52` ([#786](https://github.com/marcusrbrown/infra/pull/786))


- 📦 Update GitHub Actions workflow dependencies: `@aws-sdk/client-lightsail`, `fro-bot/agent` ([#797](https://github.com/marcusrbrown/infra/pull/797))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.50` to `7.2.51` ([#781](https://github.com/marcusrbrown/infra/pull/781))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.53` to `7.2.54` ([#792](https://github.com/marcusrbrown/infra/pull/792))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.55` to `7.2.57` ([#796](https://github.com/marcusrbrown/infra/pull/796))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.52` to `7.2.53` ([#790](https://github.com/marcusrbrown/infra/pull/790))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.54` to `7.2.55` ([#795](https://github.com/marcusrbrown/infra/pull/795))

## 0.13.16
### Patch Changes


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1078.0` to `3.1079.0` ([#778](https://github.com/marcusrbrown/infra/pull/778))


- 📦 Update GitHub Actions workflow dependencies: `@aws-sdk/client-lightsail`, `fro-bot/agent` ([#773](https://github.com/marcusrbrown/infra/pull/773))

## 0.13.15
### Patch Changes


- 📦 Update GitHub Actions workflow dependencies: `@aws-sdk/client-lightsail`, `dorny/paths-filter` ([#752](https://github.com/marcusrbrown/infra/pull/752))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.49` to `7.2.50` ([#762](https://github.com/marcusrbrown/infra/pull/762))


- ⚠️ Update npm dependency `jose` to `^6.0.0` ([#759](https://github.com/marcusrbrown/infra/pull/759))
  
  ⚠️ **Breaking Changes**: This update includes breaking changes that may require code modifications.

- 🐳 Update Docker image `postgres` ([#757](https://github.com/marcusrbrown/infra/pull/757))


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1076.0` to `3.1077.0` ([#765](https://github.com/marcusrbrown/infra/pull/765))

## 0.13.14
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.46` to `7.2.47` ([#723](https://github.com/marcusrbrown/infra/pull/723))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.45` to `7.2.46` ([#722](https://github.com/marcusrbrown/infra/pull/722))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.48` to `7.2.49` ([#742](https://github.com/marcusrbrown/infra/pull/742))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.43` to `7.2.44` ([#716](https://github.com/marcusrbrown/infra/pull/716))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.47` to `7.2.48` ([#738](https://github.com/marcusrbrown/infra/pull/738))


- 📦 Update 7 GitHub Actions workflow dependencies ([#732](https://github.com/marcusrbrown/infra/pull/732))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.44` to `7.2.45` ([#719](https://github.com/marcusrbrown/infra/pull/719))

## 0.13.13
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.42` to `7.2.43` ([#707](https://github.com/marcusrbrown/infra/pull/707))

## 0.13.12
### Patch Changes


- Add `--image-version` and `--digest` flags to `infra dashboard deploy` for versioned remote workflow dispatch. ([#699](https://github.com/marcusrbrown/infra/pull/699))

## 0.13.11
### Patch Changes


- Update gateway daemon to fro-bot/agent v0.77.0. ([#686](https://github.com/marcusrbrown/infra/pull/686))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.41` to `7.2.42` ([#692](https://github.com/marcusrbrown/infra/pull/692))


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1074.0` to `3.1075.0` ([#690](https://github.com/marcusrbrown/infra/pull/690))

## 0.13.10
### Patch Changes


- 📦 Update npm dependency `@aws-sdk/client-lightsail` from `3.1073.0` to `3.1074.0` ([#680](https://github.com/marcusrbrown/infra/pull/680))

## 0.13.9
### Patch Changes


- 📦 Update 6 GitHub Actions workflow dependencies ([#672](https://github.com/marcusrbrown/infra/pull/672))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.36` to `7.2.37` ([#668](https://github.com/marcusrbrown/infra/pull/668))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.38` to `7.2.40` ([#674](https://github.com/marcusrbrown/infra/pull/674))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.32` to `7.2.35` ([#665](https://github.com/marcusrbrown/infra/pull/665))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.37` to `7.2.38` ([#673](https://github.com/marcusrbrown/infra/pull/673))


- 🐳 Update Docker image `umamisoftware/umami` from `3.1.0` to `3.2.0` ([#670](https://github.com/marcusrbrown/infra/pull/670))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.35` to `7.2.36` ([#667](https://github.com/marcusrbrown/infra/pull/667))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.40` to `7.2.41` ([#678](https://github.com/marcusrbrown/infra/pull/678))

## 0.13.8
### Patch Changes


- Update the Fro Bot gateway daemon to fro-bot/agent v0.76.0 (web tool-approval support, gateway approval contract 1.4.0). ([#661](https://github.com/marcusrbrown/infra/pull/661))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.27` to `7.2.28` ([#656](https://github.com/marcusrbrown/infra/pull/656))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.29` to `7.2.31` ([#659](https://github.com/marcusrbrown/infra/pull/659))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.31` to `7.2.32` ([#660](https://github.com/marcusrbrown/infra/pull/660))

## 0.13.7
### Patch Changes


- Update the Fro Bot gateway daemon to fro-bot/agent v0.74.0 (operator OAuth callback honors return_to redirect). ([#647](https://github.com/marcusrbrown/infra/pull/647))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.26` to `7.2.27` ([#650](https://github.com/marcusrbrown/infra/pull/650))


- 📦 Update npm dependency `all` ([#651](https://github.com/marcusrbrown/infra/pull/651))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.24` to `7.2.26` ([#644](https://github.com/marcusrbrown/infra/pull/644))

## 0.13.6
### Patch Changes


- Update the Fro Bot gateway daemon to fro-bot/agent v0.73.0 (operator-web session/auth surface + run-stream plumbing). ([#640](https://github.com/marcusrbrown/infra/pull/640))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.23` to `7.2.24` ([#637](https://github.com/marcusrbrown/infra/pull/637))

## 0.13.5
### Patch Changes


- Update the Fro Bot gateway daemon to fro-bot/agent v0.72.0 (operator run-stream SSE, server-side operator token, repos.yaml redaction). ([#631](https://github.com/marcusrbrown/infra/pull/631))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.22` to `7.2.23` ([#635](https://github.com/marcusrbrown/infra/pull/635))

## 0.13.4
### Patch Changes


- 📦 Update GitHub Actions workflow dependencies: `@aws-sdk/client-lightsail`, `fro-bot/agent` ([#629](https://github.com/marcusrbrown/infra/pull/629))

## 0.13.3
### Patch Changes


- Apply CLIProxyAPI model aliases on deploy so harnesses can use short Anthropic model ids (e.g. `claude-sonnet-4-5`) that resolve to the dated upstream models, and consolidate the cliproxy management helpers into the shared package. ([#626](https://github.com/marcusrbrown/infra/pull/626))

## 0.13.2
### Patch Changes


- Bundle the CLI with bun build so it ships a self-contained dist/, enabling shared code reuse without breaking external installs. ([#624](https://github.com/marcusrbrown/infra/pull/624))

## 0.13.1
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.21` to `7.2.22` ([#622](https://github.com/marcusrbrown/infra/pull/622))

## 0.13.0
### Minor Changes


- Add an upstream provider-auth probe to `cliproxy status`. The new check sends a minimal Anthropic completion through the proxy (via `--api-key` or `CLIPROXY_API_KEY`) and reports an error with a `cliproxy login claude` remediation when the proxy's upstream Claude auth is unavailable — catching expired-OAuth failures that the `/healthz` and management checks miss. Skips gracefully when no downstream API key is configured. ([#620](https://github.com/marcusrbrown/infra/pull/620))


### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.20` to `7.2.21` ([#615](https://github.com/marcusrbrown/infra/pull/615))


- 📦 Update npm dependency `all` ([#617](https://github.com/marcusrbrown/infra/pull/617))

## 0.12.3
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.19` to `7.2.20` ([#612](https://github.com/marcusrbrown/infra/pull/612))

## 0.12.2
### Patch Changes


- Gateway deploy now forwards operator auth/config environment values (`GATEWAY_OPERATOR_GITHUB_CLIENT_ID`, `GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET`, `GATEWAY_OPERATOR_CSRF_SECRET`, `GATEWAY_OPERATOR_ALLOWLIST`) required for the Gateway operator web surface. ([#598](https://github.com/marcusrbrown/infra/pull/598))


- Forward optional gateway operator listener settings into local gateway deploys. ([#586](https://github.com/marcusrbrown/infra/pull/586))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.18` to `7.2.19` ([#599](https://github.com/marcusrbrown/infra/pull/599))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.12` to `7.2.15` ([#583](https://github.com/marcusrbrown/infra/pull/583))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.7` to `7.2.9` ([#576](https://github.com/marcusrbrown/infra/pull/576))


- 🐳 Update Docker image `ghcr.io/fro-bot/dashboard` from `2026.06.15` to `2026.06.16` ([#574](https://github.com/marcusrbrown/infra/pull/574))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.6` to `7.2.7` ([#572](https://github.com/marcusrbrown/infra/pull/572))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.11` to `7.2.12` ([#578](https://github.com/marcusrbrown/infra/pull/578))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.9` to `7.2.11` ([#577](https://github.com/marcusrbrown/infra/pull/577))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.15` to `7.2.16` ([#585](https://github.com/marcusrbrown/infra/pull/585))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.17` to `7.2.18` ([#597](https://github.com/marcusrbrown/infra/pull/597))


- 📦 Update GitHub Actions workflow dependencies: `@aws-sdk/client-lightsail`, `fro-bot/agent` ([#600](https://github.com/marcusrbrown/infra/pull/600))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.16` to `7.2.17` ([#596](https://github.com/marcusrbrown/infra/pull/596))

## 0.12.1
### Patch Changes


- Dashboard SSH-backed `status` and `logs` commands now fail fast when SSH cannot establish a connection to an unreachable or stale-DNS host. `status` preserves the SSH error detail in its output. ([#566](https://github.com/marcusrbrown/infra/pull/566))


- Update the gateway daemon to fro-bot/agent v0.64.3. ([#562](https://github.com/marcusrbrown/infra/pull/562))


- 📦 Update npm dependency `all` ([#564](https://github.com/marcusrbrown/infra/pull/564))


- 🐳 Update Docker image `ghcr.io/marcusrbrown/infra-dashboard` ([#569](https://github.com/marcusrbrown/infra/pull/569))


- 🐳 Update Docker image `ghcr.io/marcusrbrown/infra-dashboard` ([#563](https://github.com/marcusrbrown/infra/pull/563))


- 🐳 Update Docker image `ghcr.io/marcusrbrown/infra-dashboard` ([#560](https://github.com/marcusrbrown/infra/pull/560))


- 🐳 Update Docker image `docker-compose` ([#554](https://github.com/marcusrbrown/infra/pull/554))


- 🐳 Update Docker image `ghcr.io/marcusrbrown/infra-dashboard` ([#568](https://github.com/marcusrbrown/infra/pull/568))

## 0.12.0
### Minor Changes


- Add the `dashboard` command group: `infra dashboard status`, `infra dashboard deploy`, and `infra dashboard logs` for operating the Fro Bot monitoring dashboard at `dashboard.fro.bot`. `dashboard status` is exposed over the MCP bridge; `deploy` and `logs` remain CLI-only. The unified `infra status` dashboard now includes a dashboard row. ([#552](https://github.com/marcusrbrown/infra/pull/552))


### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.5` to `7.2.6` ([#555](https://github.com/marcusrbrown/infra/pull/555))

## 0.11.4
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.2` to `7.2.3` ([#542](https://github.com/marcusrbrown/infra/pull/542))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.4` to `7.2.5` ([#551](https://github.com/marcusrbrown/infra/pull/551))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.3` to `7.2.4` ([#548](https://github.com/marcusrbrown/infra/pull/548))

## 0.11.3
### Patch Changes


- 📦 Update npm dependency `all` ([#534](https://github.com/marcusrbrown/infra/pull/534))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.75` to `7.1.76` ([#529](https://github.com/marcusrbrown/infra/pull/529))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.76` to `7.2.1` ([#532](https://github.com/marcusrbrown/infra/pull/532))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.2.1` to `7.2.2` ([#533](https://github.com/marcusrbrown/infra/pull/533))

## 0.11.2
### Patch Changes


- Update the gateway daemon (`fro-bot/agent`) to v0.63.0. ([#526](https://github.com/marcusrbrown/infra/pull/526))

## 0.11.1
### Patch Changes


- `cliproxy models` now prints `provider/id` (e.g. `anthropic/claude-opus-4-8`), grouped by provider and sorted by model date ascending, matching `opencode models`. `--verbose` emits a single JSON array (`id`, `provider`, `raw_id`, `created`) instead of aligned columns, so it can be piped to `jq`. ([#523](https://github.com/marcusrbrown/infra/pull/523))

## 0.11.0
### Minor Changes


- Add `cliproxy models [provider]` to list the models CLIProxyAPI serves at `/v1/models`, with an optional provider filter (`anthropic`/`openai`), a `--verbose` mode showing `owned_by` and the model date, and bearer-key auth via `--key`/`CLIPROXY_API_KEY`. Also exposed over MCP as the read-only `cliproxy_models` tool. ([#520](https://github.com/marcusrbrown/infra/pull/520))

## 0.10.5
### Patch Changes


- 📦 Update npm dependency `all` ([#518](https://github.com/marcusrbrown/infra/pull/518))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.74` to `7.1.75` ([#517](https://github.com/marcusrbrown/infra/pull/517))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.73` to `7.1.74` ([#515](https://github.com/marcusrbrown/infra/pull/515))

## 0.10.4
### Patch Changes


- `gateway status`, `umami status`, and `vpn status` now materialize the app's SSH key (`GATEWAY_SSH_KEY`/`UMAMI_SSH_KEY`/`VPN_SSH_KEY`) to a temporary 0600 file and connect with `-i <key> -o IdentitiesOnly=yes`. This makes status checks deterministic instead of failing with "Too many authentication failures" when the local ssh-agent holds many keys. When the key env var is unset, the commands fall back to the ssh-agent as before. ([#512](https://github.com/marcusrbrown/infra/pull/512))

## 0.10.3
### Patch Changes


- Update the Fro Bot gateway daemon to fro-bot/agent v0.62.0. ([#510](https://github.com/marcusrbrown/infra/pull/510))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.71` to `7.1.73` ([#505](https://github.com/marcusrbrown/infra/pull/505))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.70` to `7.1.71` ([#502](https://github.com/marcusrbrown/infra/pull/502))

## 0.10.2
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.63` to `7.1.64` ([#491](https://github.com/marcusrbrown/infra/pull/491))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.66` to `7.1.68` ([#496](https://github.com/marcusrbrown/infra/pull/496))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.64` to `7.1.66` ([#493](https://github.com/marcusrbrown/infra/pull/493))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.61` to `7.1.62` ([#488](https://github.com/marcusrbrown/infra/pull/488))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.62` to `7.1.63` ([#490](https://github.com/marcusrbrown/infra/pull/490))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.68` to `7.1.70` ([#501](https://github.com/marcusrbrown/infra/pull/501))


- `vpn client add` and `vpn client remove` now sync the peer roster to the `VPN_PEERS` GitHub Environment secret after each successful local write. The roster is piped via stdin to `gh secret set VPN_PEERS --env vpn --repo marcusrbrown/infra` — roster bytes never appear in argv. If the `gh` sync fails, the command still succeeds and prints a warning with the exact remediation command. The deploy reads the roster from `VPN_PEERS` in CI and falls back to the local `apps/vpn/config/peers.json` for local deploys. ([#495](https://github.com/marcusrbrown/infra/pull/495))

## 0.10.1
### Patch Changes


- Fix a failed install caused by an unresolvable `@marcusrbrown/infra-shared@workspace:*` dependency. The VPN peer model now ships with the package, so `bun add`/`npm install @marcusrbrown/infra` resolves cleanly. ([#485](https://github.com/marcusrbrown/infra/pull/485))

## 0.10.0
### Minor Changes


- Add `vpn` command group: `vpn status` (SSH + `wg show wg0`, MCP-exposed), `vpn deploy` (GitHub Actions or `--local` SSH, `--force-server-key` to rotate), `vpn logs` (journalctl stream), and `vpn client add|list|remove` (peer lifecycle with local keypair generation and gitignored client `.conf` output). The VPN box is a WireGuard egress box on AWS Lightsail (`eu-west-1`) running native `wg-quick@wg0` + systemd; provisioned via `@aws-sdk/client-lightsail`. The server private key is generated and persisted on the box — it never leaves the box. Peer configs are tracked in `apps/vpn/config/peers.json` (public keys only); `wg0.conf` is rendered server-side on every deploy. ([#481](https://github.com/marcusrbrown/infra/pull/481))


### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.60` to `7.1.61` ([#479](https://github.com/marcusrbrown/infra/pull/479))

## 0.9.18
### Patch Changes


- Update Fro Bot gateway daemon to v0.59.1 (live-status mention UX, opt-in persona support) ([#476](https://github.com/marcusrbrown/infra/pull/476))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.50` to `7.1.56` ([#468](https://github.com/marcusrbrown/infra/pull/468))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.58` to `7.1.60` ([#478](https://github.com/marcusrbrown/infra/pull/478))

## 0.9.17
### Patch Changes


- Fix cliproxy deploy healthcheck: probe the proxy backend from the Caddy container so deploys work on the upstream Debian-based image (v7.1.54+), and return the pin to v7.1.56. ([#469](https://github.com/marcusrbrown/infra/pull/469))

## 0.9.16
### Patch Changes


- Update Fro Bot gateway daemon to v0.57.0 (adds daily_digest presence event). ([#466](https://github.com/marcusrbrown/infra/pull/466))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.54` to `7.1.55` ([#462](https://github.com/marcusrbrown/infra/pull/462))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.55` to `7.1.56` ([#464](https://github.com/marcusrbrown/infra/pull/464))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.50` to `7.1.54` ([#460](https://github.com/marcusrbrown/infra/pull/460))

## 0.9.15
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.46` to `7.1.47` ([#439](https://github.com/marcusrbrown/infra/pull/439))


- ⚠️ Update Docker image `eceasy/cli-proxy-api` to v889746 ([#442](https://github.com/marcusrbrown/infra/pull/442))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.47` to `7.1.50` ([#441](https://github.com/marcusrbrown/infra/pull/441))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.45` to `7.1.46` ([#435](https://github.com/marcusrbrown/infra/pull/435))

## 0.9.14
### Patch Changes


- Fix `keeweb status` content hash check emitting a degraded warning when running from a packaged install (bunx, npm global, unpacked tarball). ([#430](https://github.com/marcusrbrown/infra/pull/430))
  
  `checkContentHash` detects the install layout by checking for a source-only marker file (`apps/keeweb/src/build.ts`) that is never shipped in the CLI package. When the marker is absent (packaged/unpacked install), the check returns `level: 'info'` with the message: `Content hash not available: local KeeWeb dist is only present in a source checkout`. This avoids exposing raw temp or node_modules paths and does not count toward the warning total in the status summary.
  
  In a source checkout, missing dist shows an actionable build hint at `level: 'warning'`; matching or mismatched hashes return `ok` or `warning` respectively.

## 0.9.13
### Patch Changes


- Use the repo-pinned SSH known_hosts file for infra status SSH checks so local and MCP status commands do not depend on user-level SSH known_hosts entries. ([#428](https://github.com/marcusrbrown/infra/pull/428))

## 0.9.12
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.44` to `7.1.45` ([#416](https://github.com/marcusrbrown/infra/pull/416))

## 0.9.11
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.43` to `7.1.44` ([#399](https://github.com/marcusrbrown/infra/pull/399))


- 🐳 Roll back Docker image `caddy` from `2.11.4-alpine` to `2.11.3-alpine` ([#398](https://github.com/marcusrbrown/infra/pull/398))

## 0.9.10
### Patch Changes


- Gateway deploy materializes the fro-bot/agent v0.50.0 workspace executor secrets: `gateway deploy` now forwards the workspace OpenCode token, provider auth, model, config, and the Discord trigger-role authorization gate. The trigger-role gate is enforced non-empty (fail-closed) and the provider config is JSON-validated before deploy. The gateway daemon remains pinned at v0.46.3 pending upstream fro-bot/agent#738, so the v0.50.0 mention loop and `/fro-bot add-project` cloning are staged but not yet live in production. ([#387](https://github.com/marcusrbrown/infra/pull/387))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.40` to `7.1.41` ([#390](https://github.com/marcusrbrown/infra/pull/390))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.41` to `7.1.43` ([#395](https://github.com/marcusrbrown/infra/pull/395))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.39` to `7.1.40` ([#382](https://github.com/marcusrbrown/infra/pull/382))

## 0.9.9
### Patch Changes


- Harden MCP-exposed status tools against parameter-driven secret redirection. ([#376](https://github.com/marcusrbrown/infra/pull/376))
  
  Three independent vectors were addressed:
  
  - **cliproxy status**: ambient `CLIPROXY_MANAGEMENT_KEY` no longer follows an
    agent-supplied `--url` to a non-trusted host. The ambient key is only forwarded
    when the resolved base URL matches the configured/default trusted URL. Explicit
    `--key` is always honored regardless of URL.
  
  - **gateway status / umami status**: SSH error messages now redact the resolved
    host value before returning. An agent passing `--key=SOME_SECRET` would cause
    the secret value to be the SSH target; if SSH failed, the raw value previously
    appeared in the error string. It is now replaced with `<host>`.
  
  - **gateway/host.ts and umami/host.ts**: validation error messages no longer echo
    any portion of the rejected value, preventing partial secret disclosure through
    error propagation.
  
  All fixes are universal — behavior is identical for CLI operator use and MCP/agent
  invocation.

## 0.9.8
### Patch Changes


- Stop exposing mutating and secret-disclosing commands through the MCP server. `gateway backup`, `cliproxy keys list`, `cliproxy keys add`, `cliproxy keys remove`, `cliproxy config get`, and `cliproxy config set` are no longer registered as MCP tools — they remain available via the direct CLI. This keeps key and secret operations out of reach of autonomous agents while the read-only status tools stay exposed. ([#374](https://github.com/marcusrbrown/infra/pull/374))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.38` to `7.1.39` ([#370](https://github.com/marcusrbrown/infra/pull/370))

## 0.9.7
### Patch Changes


- `cliproxy login codex` now surfaces a clear error when the remote CLIProxyAPI binary predates `--codex-device-login` support (requires v6.10.9+), pointing to a new provider-version-skew runbook instead of a cryptic SSH exit code. ([#369](https://github.com/marcusrbrown/infra/pull/369))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.37` to `7.1.38` ([#367](https://github.com/marcusrbrown/infra/pull/367))

## 0.9.6
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.36` to `7.1.37` ([#364](https://github.com/marcusrbrown/infra/pull/364))

## 0.9.5
### Patch Changes


- `cliproxy setup --harness opencode` no longer writes the `OMO_PROVIDERS` secret. Proxy routing is driven entirely by the `OPENCODE_CONFIG` provider `baseURL`, so `OMO_PROVIDERS` was vestigial; the workflow analyzer also no longer flags repos that omit `omo-providers` from their Fro Bot workflow. ([#359](https://github.com/marcusrbrown/infra/pull/359))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.33` to `7.1.34` ([#357](https://github.com/marcusrbrown/infra/pull/357))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.34` to `7.1.36` ([#358](https://github.com/marcusrbrown/infra/pull/358))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.32` to `7.1.33` ([#353](https://github.com/marcusrbrown/infra/pull/353))

## 0.9.4
### Patch Changes


- Gateway deploy materializes GitHub App credentials (`github-app-id`, `github-app-private-key`) plus the optional `discord-privileged-intents` file, and `gateway deploy --local` forwards the corresponding env vars. Updates the gateway daemon pin to `fro-bot/agent` v0.46.1, enabling the `/fro-bot add-project` repository-onboarding command. ([#346](https://github.com/marcusrbrown/infra/pull/346))

## 0.9.3
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `7.1.31` to `7.1.32` ([#343](https://github.com/marcusrbrown/infra/pull/343))

## 0.9.2
### Patch Changes


- ⚠️ Update dependency `fro-bot/agent` from `0.44.2` to `0.46.1` ([#337](https://github.com/marcusrbrown/infra/pull/337))
  
  ⚠️ **Breaking Changes**: This update includes breaking changes that may require code modifications.

## 0.9.1
### Patch Changes


- Make `cliproxy status` and `cliproxy setup` compatible with CLIProxyAPI v7. The status command reads recent activity from the new `usage-queue` endpoint (the old `usage` endpoint was removed) and probes the management API once before issuing parallel calls so a wrong key no longer risks the v7 IP-ban. `setup` tolerates `/v1/models` entries that omit `owned_by`, inferring the provider from the model id instead. The deployed proxy image is pinned to v7.1.31. ([#331](https://github.com/marcusrbrown/infra/pull/331))

## 0.9.0
### Minor Changes


- Add `umami` commands for the self-hosted Umami analytics deployment at `metrics.fro.bot`. ([#321](https://github.com/marcusrbrown/infra/pull/321))
  
  `infra umami status` reports the Docker Compose service health over SSH, `infra umami deploy` triggers the deploy (remote workflow by default, or `--local`), and `infra umami logs` streams container logs. The unified `infra status` now includes a `umami` row and a `umami` key under `--json`.

## 0.8.1
### Patch Changes


- `cliproxy setup` verifies its GitHub writes landed and warns about concurrent runs. ([#316](https://github.com/marcusrbrown/infra/pull/316))
  
  After writing secrets and variables, setup re-lists the repo's secret and variable names and warns if a just-written name is not visible. An empty secret list from a successful `gh` call — a scope-limited token or replication lag — otherwise looks identical to a fresh repo and silently disables the ack-key-reuse and collision gates. The readback distinguishes a verified mismatch (the name is provably absent, so the token's list view is unreliable and the gates may have been bypassed) from a cannot-verify case (the readback call itself failed). It never throws and never rolls back a successfully created key.
  
  The non-interactive `--force` overwrite warning states that concurrent setup runs against the same repo resolve last-write-wins. `packages/cli/AGENTS.md` gains an Operational Limitations section covering the concurrency boundary and the transient-empty gate bypass.

- `cliproxy setup --verify-smoke` tolerates malformed `gh run list` output. ([#319](https://github.com/marcusrbrown/infra/pull/319))
  
  The smoke test now validates the `gh run list` JSON payloads with a schema before reading them. A malformed or unexpected payload degrades to an `unverified` result instead of throwing or misreading run fields, keeping the wizard's smoke-test step on its existing pass/fail/unverified contract.

## 0.8.0
### Minor Changes


- `cliproxy setup` is now structured for testability. The action handler is exposed as a named `runSetupCommand` export with a dependency-injectable `RunSetupDeps` shape, and the file was split into focused submodules (`setup/providers.ts`, `setup/prompts.ts`, `setup/templates.ts`, `setup/validation.ts`, `setup/gh.ts`, `setup/workflow-analyzer.ts`, `setup/smoke-test.ts`, `setup/preview.ts`). ([#312](https://github.com/marcusrbrown/infra/pull/312))
  
  New CLI surface:
  
  - `--ack-key-reuse` — required in non-interactive mode when `--key` is supplied for a repo that already has `OPENCODE_AUTH_JSON` set. GitHub's secrets API is write-only, so the CLI cannot verify the supplied bearer token matches the one inside the existing secret; the flag is the operator's explicit acknowledgment. Interactive mode prompts for the same confirmation.
  - `--verify-smoke` runs now emit a single `[smoke-test] kind=<kind>` line on stdout so MCP and agent harness consumers can parse the result without log-scraping.
  
  Behavior clarifications:
  
  - `--force` now reads as "overwrite existing GitHub secret values" instead of implying proxy-key rotation. The pre-gate (`confirmDestructiveProviderChange`, renamed from `mustConfirmDestructive`) and the collision-gate throw text both call out that `--force` does NOT rotate the underlying CLIProxyAPI proxy bearer token — that's preserved byte-for-byte when `--key` is supplied.
  - `--providers` help text now surfaces the `anthropic` default. `--model` help text now states it's required when multiple providers are selected.
  - `/v1/models` response parsing now uses a Zod schema with `passthrough()`; malformed responses surface clearer error messages with the affected JSON paths.
  
  The `packages/cli/AGENTS.md` documentation gains a Migration Recipe section describing the canonical anthropic-only → dual-provider invocation, plus a `shared.ts` convention note for the cliproxy-local management API helpers (`managementHeaders`, `requestJson`) that are now consolidated.

## 0.7.0
### Minor Changes


- Add per-repo OpenAI provider opt-in to `cliproxy setup --harness opencode`. ([#307](https://github.com/marcusrbrown/infra/pull/307))
  
  The wizard now supports a provider multiselect (anthropic pre-checked; openai opt-in) interactively, and a `--providers anthropic,openai` flag plus `--model openai/gpt-5.4-mini` non-interactively. Selected providers determine the entries in OPENCODE_CONFIG and OPENCODE_AUTH_JSON. Anthropic-only flows are byte-identical to today (no opt-in needed). Adds `--force` (required for destructive overwrite in non-interactive mode), `--dry-run` (preview planned secrets without mutating), and `--verify-smoke` (post-mutation smoke test with bounded poll + env-gate detection).
  
  Auth-json shape source-verified against `fro-bot/agent@v0.44.3+`: `{type: "api", key: "<proxy-key>"}` per provider, same proxy key for both providers, no `enable-omo: true` required for proxy-routed OpenAI.

## 0.6.0
### Minor Changes


- Add `cliproxy login codex` for onboarding ChatGPT Pro accounts via the device-code OAuth flow. Extends the existing `cliproxy login <provider>` command to accept `codex` alongside `claude`, mapped to the upstream CLIProxyAPI `--codex-device-login` flag. Before establishing SSH, the command emits an anti-phishing notice instructing the operator to verify the device-code URL points to `openai.com`. ([#303](https://github.com/marcusrbrown/infra/pull/303))
  
  The login action now exports a named `cliproxyLoginAction` function with an injectable SSH-spawn dependency, replacing the prior inline closure. Production callers are unchanged; tests invoke the action directly with mocked spawn. Provider validation uses `Object.prototype.hasOwnProperty.call()` to reject prototype-chain keys (`__proto__`, `constructor`, `hasOwnProperty`).

### Patch Changes


- 📦 Update npm dependency `@modelcontextprotocol/sdk` from `^1.29.0` to `1.29.0` ([#299](https://github.com/marcusrbrown/infra/pull/299))

## 0.5.0
### Minor Changes


- MCP server now returns the same formatted output operators see at the terminal, instead of empty content. The change refactors the 10 read-style commands (`gateway status`, `gateway backup`, `cliproxy status`, `cliproxy keys list/add/remove`, `cliproxy config get/set`, `keeweb status`, and the unified `status` dashboard) to route output through goke's per-action execution context, so `@goke/mcp` captures it into the `CallToolResult`. ([#296](https://github.com/marcusrbrown/infra/pull/296))
  
  Two commands (`cliproxy keys list` and `cliproxy config get`) additionally return parseable structured data alongside the formatted text — MCP consumers receive both blocks, so agents can act on the data without re-parsing the formatted output.
  
  The 9 CLI-only commands (deploys, gateway logs, gateway restore, cliproxy login/open/setup, keeweb open) are deliberately excluded from MCP via an explicit `commandFilter` allowlist in `mcp.ts`. Each exclusion has a one-line reason in the source — subprocess streaming deferred to MCP v2 (#291), TTY requirements, destructive policy (#292), and host-machine side effects.
  
  `packages/cli/AGENTS.md` documents the full MCP fidelity contract: allowlist authority, ctx threading rules, Mode C eligibility criteria, the Tier-1+Tier-2 test bar, and `@goke/mcp` upgrade discipline (pre-1.0 means manual review).

## 0.4.11
### Patch Changes


- Fix `gateway status` crash on NDJSON output from docker compose ps v2.21+ ([#278](https://github.com/marcusrbrown/infra/pull/278))

## 0.4.10
### Patch Changes


- Fix gateway deploy local mode to forward all required env vars (DISCORD_TOKEN, AWS_*, S3_*) plus the optional S3_ENDPOINT, OBJECT_STORE_HOSTS, and AWS_SESSION_TOKEN. The previous narrow allowlist made `gateway deploy --local` unusable on most configurations and silently produced wrong mitmproxy egress allowlists for R2/MinIO endpoints. ([#273](https://github.com/marcusrbrown/infra/pull/273))


- 📦 Group update for 11 npm dependencies ([#261](https://github.com/marcusrbrown/infra/pull/261))

## 0.4.9
### Patch Changes


- 🐳 Update Docker image `caddy` from `2.11.2-alpine` to `2.11.3-alpine` ([#236](https://github.com/marcusrbrown/infra/pull/236))


- ⚠️ Update Docker image `caddy` to v86 ([#244](https://github.com/marcusrbrown/infra/pull/244))

## 0.4.8
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.10.2` to `6.10.4` ([#216](https://github.com/marcusrbrown/infra/pull/216))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.10.1` to `6.10.2` ([#215](https://github.com/marcusrbrown/infra/pull/215))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.45` to `6.9.47` ([#204](https://github.com/marcusrbrown/infra/pull/204))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.49` to `6.10.0` ([#208](https://github.com/marcusrbrown/infra/pull/208))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.10.0` to `6.10.1` ([#211](https://github.com/marcusrbrown/infra/pull/211))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.47` to `6.9.49` ([#207](https://github.com/marcusrbrown/infra/pull/207))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.10.4` to `6.10.6` ([#219](https://github.com/marcusrbrown/infra/pull/219))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.10.8` to `6.10.9` ([#225](https://github.com/marcusrbrown/infra/pull/225))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.10.6` to `6.10.8` ([#220](https://github.com/marcusrbrown/infra/pull/220))

## 0.4.7
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.43` to `6.9.45` ([#199](https://github.com/marcusrbrown/infra/pull/199))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.41` to `6.9.42` ([#195](https://github.com/marcusrbrown/infra/pull/195))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.39` to `6.9.40` ([#190](https://github.com/marcusrbrown/infra/pull/190))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.40` to `6.9.41` ([#193](https://github.com/marcusrbrown/infra/pull/193))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.38` to `6.9.39` ([#186](https://github.com/marcusrbrown/infra/pull/186))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.42` to `6.9.43` ([#196](https://github.com/marcusrbrown/infra/pull/196))

## 0.4.6
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.35` to `6.9.38` ([#179](https://github.com/marcusrbrown/infra/pull/179))

## 0.4.5
### Patch Changes


- Handle GitHub API rate limit errors in `cliproxy setup` wizard — all `gh` CLI calls now retry with a user-confirm prompt (interactive) or re-throw with reset time (non-interactive) instead of failing immediately. ([#176](https://github.com/marcusrbrown/infra/pull/176))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.34` to `6.9.35` ([#175](https://github.com/marcusrbrown/infra/pull/175))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.31` to `6.9.34` ([#172](https://github.com/marcusrbrown/infra/pull/172))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.30` to `6.9.31` ([#169](https://github.com/marcusrbrown/infra/pull/169))

## 0.4.4
### Patch Changes


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.29` to `6.9.30` ([#159](https://github.com/marcusrbrown/infra/pull/159))

## 0.4.3
### Patch Changes


- `cliproxy setup --harness opencode` workflow check now handles workflows ([#133](https://github.com/marcusrbrown/infra/pull/133))
  with multiple `fro-bot/agent` steps, reports per-step gaps with a step
  ordinal, renders the paste snippet at the canonical 10-space indent
  (drop-in under the `with:` key), and distinguishes four workflow states
  via a discriminated union (`missing` / `unreachable` / `no-agent-step` /
  `analyzed`) so the caller can't forget a case. A workflow that exists
  but has no `fro-bot/agent` step now surfaces a dedicated warning
  ("exists but has no `fro-bot/agent` step") instead of the generic
  missing-input list. Observation-only — the target repo workflow is
  never modified. Addresses Fro Bot's non-blocking concerns from the
  PR #125 follow-up review.

- Add post-setup check that warns when the target repository's ([#125](https://github.com/marcusrbrown/infra/pull/125))
  `.github/workflows/fro-bot.yaml` is missing required Fro Bot inputs. After
  `cliproxy setup --harness opencode` completes, the wizard fetches the
  target repo's workflow file, locates the `fro-bot/agent` step, and
  verifies the four required inputs (`auth-json`, `opencode-config`,
  `omo-providers`, `model`) are wired to that specific step. Missing
  inputs produce a warning with the exact snippet to add under the `with:`
  block. The scan is step-scoped (not whole-file), so a same-named input
  in a sibling step (e.g. `strategy.matrix.model:` or a custom action
  with `model:`) cannot mask a genuine gap in `fro-bot/agent`'s wiring.
  
  If the workflow file is missing the check distinguishes 404 from other
  `gh api` failures (auth, rate limit, 5xx, network): a 404 points the
  user at `marcusrbrown/infra` as a reference template, while a non-404
  surfaces the stderr so the user can diagnose transport issues instead
  of chasing a missing-file red herring. Non-fatal in both cases —
  setup itself still completes.
  
  Without `opencode-config` the baseURL override is ignored and Fro Bot
  hits `api.anthropic.com` with the proxy key, which fails with 401 —
  this check catches the gap before the user discovers it in a failed
  run. Observation-only: the target repo's workflow is never modified.

- Fix `cliproxy setup` wizard to default `FRO_BOT_MODEL` to `anthropic/claude-sonnet-4-6` ([#124](https://github.com/marcusrbrown/infra/pull/124))
  instead of the unprefixed `claude-sonnet-4-6`. OpenCode requires provider-qualified model
  identifiers. Added regression tests that lock in the provider prefix, the `OMO_PROVIDERS`
  value, the `OPENCODE_CONFIG` baseURL `/v1` suffix, and the `OPENCODE_AUTH_JSON` shape so
  the same default drift cannot recur silently.

## 0.4.2
### Patch Changes


- 📦 Update GitHub Actions workflow dependencies: `fro-bot/agent`, `github/codeql-action`, `github/codeql-action/upload-sarif` ([#117](https://github.com/marcusrbrown/infra/pull/117))

## 0.4.1
### Patch Changes


- fix(cli): hardening fixes for setup wizard, build, and browser launch ([#104](https://github.com/marcusrbrown/infra/pull/104))
  
  - CI build now throws when DROPBOX_APP_SECRET is unset (closes #95)
  - `keeweb open` uses fire-and-forget to avoid hanging on Linux xdg-open
  - Setup wizard validates management key early (before prompts, not step 8/10)
  - `gh secret set` pipes values via stdin instead of --body CLI argument
  - Setup wizard rolls back newly created proxy keys on partial failure

- ⚙️ Update GitHub Actions workflow dependency `fro-bot/agent` from `v0.39.0` to `v0.39.1` ([#109](https://github.com/marcusrbrown/infra/pull/109))

## 0.4.0
### Minor Changes


- feat(cli): restructure commands, add status dashboard, setup wizard, and open commands ([#98](https://github.com/marcusrbrown/infra/pull/98))
  
  Restructured CLI from flat `<app>-<action>.ts` to `<app>/<action>.ts` with barrel
  index files. Added 4 new commands: `keeweb open` (browser launcher with headless
  fallback), `cliproxy open` (TUI via SSH), top-level `status` (unified parallel
  health check dashboard with `--json`), and `cliproxy setup` (interactive onboarding
  wizard using `@clack/prompts`). Polished management output: `keys list` defaults to
  numbered list, `config get` to aligned key:value format, `status` appends usage summary.

### Patch Changes


- ⚠️ Update GitHub Actions workflow dependency `fro-bot/agent` from `v0.38.0` to `v0.39.0` ([#100](https://github.com/marcusrbrown/infra/pull/100))

## 0.3.8
### Patch Changes


- ⚠️ Update Docker image `eceasy/cli-proxy-api` to v6 (6) ([#91](https://github.com/marcusrbrown/infra/pull/91))


- 🐳 Update Docker image `eceasy/cli-proxy-api` from `6.9.23` to `6.9.24` ([#97](https://github.com/marcusrbrown/infra/pull/97))


- ⚙️ Update GitHub Actions workflow dependency `bfra-me/.github` from `4.16.3` to `4.16.4` ([#90](https://github.com/marcusrbrown/infra/pull/90))

## 0.3.7
### Patch Changes


- Fix cliproxy deploy race condition where the post-deploy health check fired before the `cli-proxy-api` container finished booting (~3-5s startup). The `docker compose up -d` now uses `--wait --wait-timeout 90` to block until the container's Docker-level healthcheck reports `healthy` before continuing. The existing app-level HTTP health check remains as the second verification layer. ([#82](https://github.com/marcusrbrown/infra/pull/82))


- Exclude docs, tests, and fixtures from deploy workflow filter so AGENTS.md and test-only changes under `apps/keeweb/` and `apps/cliproxy/` no longer trigger unnecessary production/cliproxy deployments. Adds `predicate-quantifier: every` to make dorny/paths-filter negation patterns actually take effect (default `some` uses OR logic and silently ignores negations). ([#81](https://github.com/marcusrbrown/infra/pull/81))


- ⚙️ Update GitHub Actions workflow dependency `actions/create-github-app-token` from `v3.1.0` to `v3.1.1` ([#87](https://github.com/marcusrbrown/infra/pull/87))


- ⚙️ Update GitHub Actions workflow dependency `bfra-me/.github` from `4.16.2` to `4.16.3` ([#85](https://github.com/marcusrbrown/infra/pull/85))

## 0.3.6
### Patch Changes


- Harden CLIProxyAPI deployment stability: remove placeholder API key from config template, add Docker restart policies and healthcheck, guard provision script against destructive reruns, add pre-deploy management key validation, switch health gate to self-contained endpoint, add `--output` flag to `cliproxy config get`, and fix management API auth documentation. ([#62](https://github.com/marcusrbrown/infra/pull/62))

## 0.3.5
### Patch Changes


- Fix cliproxy deploy wiping API keys by skipping config.yaml upload when it already exists on server ([#56](https://github.com/marcusrbrown/infra/pull/56))

## 0.3.4
### Patch Changes


- Improve `cliproxy keys add` output with human-readable success message ([#51](https://github.com/marcusrbrown/infra/pull/51))

## 0.3.3
### Patch Changes


- Fix all CLIProxyAPI management API calls against source-verified endpoints ([#48](https://github.com/marcusrbrown/infra/pull/48))
  
  - keys add: send bare JSON array (not `{api_keys: [...]}`)
  - keys list: parse `api-keys` (hyphenated) response key
  - usage stats: read from nested `.usage` object, not top-level
  - config set: use per-field PUT endpoints (`/debug`, `/request-retry`, etc.) with `{"value": <val>}` body
  - version check: parse `latest-version` key from `/v0/management/latest-version`

## 0.3.2
### Patch Changes


- Fix cliproxy login hanging after pasting callback URL ([#45](https://github.com/marcusrbrown/infra/pull/45))
  
  - Allocate TTY with `-tt` so the paste prompt works interactively
  - Remove `BatchMode=yes` which blocks keyboard input
  - Explicitly inherit stdin for the SSH subprocess

## 0.3.1
### Patch Changes


- Fix cliproxy login command and bunx dependency resolution ([#42](https://github.com/marcusrbrown/infra/pull/42))
  
  - Fix `cliproxy login claude` failing with "no configuration file provided" by running docker compose from `/opt/cliproxy/` on the remote host
  - Fix `bunx @marcusrbrown/infra` failing with "Cannot find package 'zod'" by bundling all runtime dependencies in the published tarball

## 0.3.0
### Minor Changes


- Add CLIProxyAPI deployment and management support ([#35](https://github.com/marcusrbrown/infra/pull/35))
  
  - New CLI commands: `cliproxy status`, `cliproxy deploy`, `cliproxy config get/set`, `cliproxy keys list/add/remove`, `cliproxy login`
  - Docker Compose deployment to DigitalOcean with Caddy TLS
  - Management API integration for config, API keys, and usage stats
  - GitHub Actions deploy workflow with `cliproxy` environment
  - MCP bridge auto-exposes all new commands as tools

## 0.2.0
### Minor Changes


- Add test infrastructure and fix --dry-run behavior ([#29](https://github.com/marcusrbrown/infra/pull/29))
  
  - First test suite: 35 tests across CLI commands, build pipeline, deploy contracts, and status checks
  - Wire Bun's built-in test runner into CI as a parallel job alongside lint and type-check
  - Fix `--dry-run` to print the deploy plan without requiring build artifacts or environment setup
  - Export internal functions with path-override parameters for testability
  - Add `import.meta.main` guard on `build.ts` for safe test imports

## 0.1.0
### Minor Changes


- First release of the infrastructure CLI with keeweb status, deploy, and MCP bridge commands ([#15](https://github.com/marcusrbrown/infra/pull/15))
