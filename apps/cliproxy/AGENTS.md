# CLIProxyAPI Deploy Package

Multi-provider proxy at `cliproxy.fro.bot`: Claude OAuth, Codex OAuth (OpenAI models), and an OpenAI-compatible OpenCode Go upstream. Docker Compose stack (Caddy + cli-proxy-api) on a DigitalOcean Droplet. CLI clients authenticate to the proxy with bearer API keys; Claude and Codex use stored OAuth tokens, while OpenCode Go uses its upstream API key. Consumer configuration and credential shapes are documented under [OPENCODE_CONFIG and OPENCODE_AUTH_JSON shapes](#opencode_config-and-opencode_auth_json-shapes).

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Config templates | `config/config.yaml`, `config/Caddyfile` | Server template — runtime keys live on the droplet |
| Docker stack | `docker-compose.yaml` | Caddy + cli-proxy-api, restart: unless-stopped, healthcheck on caddy probing `/healthz` |
| Provision droplet | `server/provision-droplet.ts` | One-time. Refuses re-run on existing droplet without `--force` |
| Deploy updates | `src/deploy.ts` | Preserves `config.yaml`, applies only field-scoped management changes |
| CLI commands | `packages/cli/src/commands/cliproxy/` | See packages/cli/AGENTS.md for command pattern |
| OpenCode Go policy | `packages/shared/opencode-go/` | `settings.json` and `privacy-snapshot.json`; eligibility logic in `eligibility.ts`; snapshot build in `build-snapshot.ts` (docs page + live models list) |
| OpenCode Go procedures | `docs/runbooks/cliproxy-opencode-go.md` | Enablement, rotation, emergency disable, re-enable, recovery, snapshot PR review |

## DEPLOY FLOW

1. **Preflight** (`preflightManagementKeyCheck`): GET `/v0/management/config` with the local `CLIPROXY_MANAGEMENT_KEY`. Aborts on 401/403 (key drift; a 403 whose body says "IP banned" aborts with a distinct source-IP-ban message, about 30 min, key may be fine), skips on missing key, fails on server errors. 10s fetch timeout.
2. **Upload**: `Caddyfile`, `docker-compose.yaml`, and `config.yaml` (only if it does not exist on the server). `--force-config` overrides the skip. The tracked `payload.override` and `claude` blocks are first-deploy/bootstrap template fragments only; normal deploy never applies them to an existing runtime config.
3. **Restart**: `docker compose pull && docker compose up -d --wait --wait-timeout 90` from `/opt/cliproxy/`, preceded by a best-effort `docker image prune -af` (failure only warns). Compose waits for Caddy's backend healthcheck before applying management-API changes; a failed healthcheck or 90-second timeout stops the deploy.
4. **Model aliases** (`applyOAuthModelAliasStep`): read the `oauth-model-alias` block from the tracked `config.yaml` and PUT it to `/v0/management/oauth-model-alias` (bare object), then read back and fail-closed on mismatch. Skips when the block is empty; throws when the block is present but `CLIPROXY_MANAGEMENT_KEY` is unset. Fork verification via `/v1/models` is best-effort (only when `CLIPROXY_API_KEY` is set) and never fails the deploy. This never touches the runtime `api-keys`, so `--force-config` is not required.
5. **OpenCode Go upstream** (`applyOpenCodeGoStep`): write and verify the `opencode-go` entry in `openai-compatibility`. Its preflight (`preflightOpenCodeGo`) runs before any SSH. See [OpenCode Go upstream](#opencode-go-upstream).
6. **Health gate**: GET `/v0/management/config` again to confirm the proxy is up and the key still works.

All ssh/scp calls reuse one SSH connection (ControlMaster socket in a per-deploy temp dir) because the droplet's UFW rate-limits new SSH connections (6 per 30 s); never add an ssh/scp call without the shared `controlPath`.

**Critical**: `config.yaml` on the server holds runtime API keys added via the management API. Unsafe template/SCP overwrite remains banned unless `--force-config` is explicit. Whole-document `GET`/`PUT /v0/management/config.yaml` is forbidden in unattended deploys, including preservation-verified exceptions. Managed config changes must use a field-scoped endpoint; if no field-scoped endpoint exists, automation stops and escalates rather than mutating the whole document. The one recorded exception is the `openai-compatibility` section: infra owns it outright and replaces the whole list through its own endpoint, behind the guards in [OpenCode Go upstream](#opencode-go-upstream). See [`docs/solutions/best-practices/cliproxy-management-api-field-apply-2026-06-20.md`](../../docs/solutions/best-practices/cliproxy-management-api-field-apply-2026-06-20.md) and the failed #1042 approach recorded in the plan.

**Model aliasing**: the `oauth-model-alias` block in the tracked `config.yaml` maps client-facing short Anthropic model ids to their dated upstream models with `fork: true` (both ids stay available). It is applied via the management API (step 4), not by uploading `config.yaml` — the block does **not** make `--force-config` safe.

## DOCKER STACK

- **Caddy**: HTTPS termination, auto Let's Encrypt. `restart: unless-stopped`. Logs only `/v0/management/*` requests (JSON on stdout, credential headers deleted, credential query parameters `value`, `api-key`, `code` and `state` redacted in both this log and the default error logger) so a client sending bad management keys can be identified; `json-file` logs are capped at 3 × 10 MB. Read it on the droplet: `cd /opt/cliproxy && docker compose logs --no-log-prefix caddy | jq -Rr 'fromjson? | select(.logger == "http.log.access.log0") | [(.ts | todate), .request.client_ip, .request.method, .request.uri, .status, (.request.headers["User-Agent"][0] // "-")] | @tsv'` — add `and .status == 401` to the `select` for bad-key callers.
- **cli-proxy-api**: `eceasy/cli-proxy-api`, pinned by tag and digest in `docker-compose.yaml` and bumped by Renovate — read the `image:` line for the current version rather than trusting a copy here. Debian bookworm base (v7.1.54+, no wget/curl). `restart: unless-stopped`. No container healthcheck — the upstream Debian image ships no probe tools; Caddy probes the backend instead (see below).
- **Healthcheck**: lives on the `caddy` service, not `cli-proxy-api`. Caddy (alpine, has wget) runs `wget --spider -q http://cli-proxy-api:8317/healthz` across the compose network. `docker compose up -d --wait` gates on Caddy-healthy, which transitively proves the proxy is serving.
- **Volumes**: `caddy_data`, `caddy_config`, `cliproxy_auth` (OAuth tokens persist here across container recreates).
- **Env file**: `MANAGEMENT_PASSWORD` injected from host `.env` into the container.
- **Network**: both services join the named bridge network `cliproxy` (`172.28.0.0/24`). Caddy's address is pinned to `172.28.0.2` in `docker-compose.yaml`; the network's `ip_range` (`172.28.0.128/25`) keeps dynamic allocation off that address, because Docker gives the first free subnet address to the first container started and `cli-proxy-api` starts before Caddy.

### Trusted proxy

CLIProxyAPI bans by `c.ClientIP()` (gin). With the default `trusted-proxies: []` that is Caddy's address, so one client sending bad management keys bans every caller, including the deploy preflight. `config/config.yaml` therefore sets `trusted-proxies: [172.28.0.2]` — exactly Caddy's pinned address, enforced by `docker-compose.test.ts`. The setting is read at startup only and has no management endpoint, so it applies with a `cli-proxy-api` restart. Deploy never uploads `config.yaml` over an existing server, so an existing server needs this one-off operator edit, run only after the deploy that pins Caddy to `172.28.0.2` has finished. Confirm that first:

```bash
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(docker compose ps -q caddy)"   # expect 172.28.0.2
```

1. `cd /opt/cliproxy`
2. `cp config/config.yaml config/config.yaml.bak-$(date -u +%Y%m%dT%H%M%SZ)`
3. Add the key if it is absent. `yq` is not on the stock `docker-20-04` droplet image, so append; this runs only when no top-level `trusted-proxies:` exists and otherwise stops for a manual edit. It appends in place (`>>`), which keeps the file's inode, comments and every other key, so the single-file bind mount stays valid:

   ```bash
   if grep -q '^trusted-proxies:' config/config.yaml; then
     echo 'trusted-proxies already present — edit it by hand, then continue at step 4' >&2
   else
     [ -z "$(tail -c1 config/config.yaml)" ] || echo >> config/config.yaml
     printf "trusted-proxies: [172.28.0.2]\n" >> config/config.yaml
   fi
   ```

   Do not use `sed -i` or `mv`; they replace the inode and detach the bind mount. Never `PUT /v0/management/config.yaml`.

4. `docker compose restart cli-proxy-api`
5. Verify. Health must return 200, then one request through Caddy must log your real address:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' https://cliproxy.fro.bot/healthz        # expect 200
   curl -s -o /dev/null https://cliproxy.fro.bot/v1/models                         # from your workstation
   docker compose logs --since 2m --no-log-prefix cli-proxy-api | grep '"/v1/models"'
   ```

   The log line's third `|`-separated field is the client IP. It must be your workstation's public address, not `172.28.0.2` (or the old `172.18.0.3`). A request that still shows a `172.x` address means the setting did not apply: check the key is top-level and the container restarted. To roll back, `cp` the `.bak-*` file over `config/config.yaml` and restart again.

## MANAGEMENT API

Verified endpoint surface (see `apps/cliproxy/src/deploy.ts` and `packages/cli/src/commands/cliproxy/`). Auth: `x-management-key` header **only**. The `Authorization: Bearer` header is for client API key auth (proxied requests to Claude), not management endpoints.

| Endpoint | Method | Body | Notes |
| --- | --- | --- | --- |
| `/v0/management/api-keys` | GET | — | Returns `{"api-keys": [...]}` (hyphenated) |
| `/v0/management/api-keys` | PUT | bare array `[...]` | NOT wrapped in `{api_keys: ...}` |
| `/v0/management/api-keys?value=x` | DELETE | — |  |
| `/v0/management/config` | GET | — | Read-only via HTTP |
| `/v0/management/config.yaml` | GET/PUT | complete raw YAML document | Whole-document access is forbidden in unattended deploys; no field-scoped endpoint exists for `payload` or `claude`, so automation must stop/escalate |
| `/v0/management/{field}` | PUT | `{"value": <val>}` | Per-field updates: `debug`, `request-retry`, `proxy-url`, etc. |
| `/v0/management/oauth-model-alias` | PUT | **bare object** `{claude: [...]}` | NOT wrapped in `{value: ...}` or `{oauth-model-alias: ...}` — those return 200 but store nothing. GET returns `{"oauth-model-alias": {...}}` |
| `/v0/management/openai-compatibility` | GET/PUT/PATCH | GET returns `{"openai-compatibility": [...]}`; PUT takes a **bare array** and replaces the whole list; PATCH takes `{name, value: {disabled}}` | A bare `[]` PUT is accepted and clears the section. No endpoint creates a single entry. GET adds `auth-index` to each entry and returns api keys in clear |
| `/v0/management/usage-queue?count=N` | GET | — | v7: returns a **bare JSON array** of recent requests (not wrapped); `/v0/management/usage` was removed in v7 |
| `/v0/management/latest-version` | GET | — | Returns `{"latest-version": "vX.Y.Z"}` |
| `/healthz` | GET | — | Liveness endpoint, no auth; returns `{"status":"ok"}` |

v8 keeps every `/v0/management` path above and adds a separate `/v8/management` API. The deploy uses `/v0` only, and its field-scoped calls cover everything it writes. A `/v8/management` write migrates `config.yaml` to the nested v8 layout (`server.*`, `access.api-keys`, `config-version: 8`). The migration is one-way. Rolling back to v7 is not supported.

### Major-version rollback

Before a major bump, take a `cp -p` backup of `config/config.yaml`. If the old version can still read the live file, roll back by reverting the image pin and deploying. If the new version migrated the file to a layout the old one cannot read, do the rollback on the droplet, because the deploy's management preflight fails (Caddy answers 502) once the backend is stopped. In `/opt/cliproxy`:

1. Stop `cli-proxy-api`.
2. `cp` the backup over `config/config.yaml`.
3. Set the old `image:` pin in `docker-compose.yaml`.
4. Run `docker compose pull && docker compose up -d --wait`.
5. Check `cliproxy status` and management access.

Then merge the matching pin revert. Its deploy keeps the existing `config.yaml` and finds the stack already on that image. Any change made to the file after the backup is lost, including runtime API keys, so re-add those keys afterwards. Leave the `cliproxy_auth` volume alone.

## OPENCODE GO UPSTREAM

The `openai-compatibility` section holds one entry, `opencode-go`, and infra owns the section outright. The policy is tracked in `packages/shared/opencode-go/`: `settings.json` (`enabled`, optional `defaultProbeModel`) and `privacy-snapshot.json` (reviewed privacy terms per model, refreshed by PR from two sources, below). Procedures live in [`docs/runbooks/cliproxy-opencode-go.md`](../../docs/runbooks/cliproxy-opencode-go.md).

**Eligibility.** A model is exposed only when all of these hold:

- The snapshot entry is valid and records zero retention and no training.
- The model is in the live OpenCode Go model list.
- Region-gated models are never exposed; the snapshot gates a model when the live models list says `limited_regions: true`, or the docs page limits its availability (a Privacy footnote, or the per-model usage-limits notice "Not available in <places>."). Hosting region is not gated here: the workspace **Regions** setting in the OpenCode console enforces it upstream, the proxy's Go key workspace is set to **Global**, and the page's `Hosted in <place>.` sentences and Global-region rule are accepted as informational.
- Any agreement expiry is on or after today (UTC; the expiry day counts).

An invalid snapshot entry excludes only that model. These fail the deploy before any write: a snapshot that does not parse, a failed live-list fetch, and an empty eligible set. A live model missing from the snapshot is printed as excluded and the deploy carries on. The deploy excludes a model whose agreement has expired. Between deploys, the monitor flags an exposed model whose agreement has expired as `privacy-noncompliant`; it does not remove the model.

**Guards.** Before the write, a failure leaves the live proxy unchanged:

- **Foreign entry:** any live entry other than `opencode-go` stops the deploy.
- **Never an empty list:** a bare `[]` PUT clears the section, so the client refuses to send one.
- **Disabled live entry:** the deploy fails if the live entry is disabled while `settings.json` says `enabled: true`. Follow the re-enable procedure in the runbook.
- **Collision:** the deploy fails if an eligible bare or prefixed id is already served under another `owned_by`.

After the write:

- **Readback:** the live entry must match the tracked one. `auth-index` is ignored; `disabled` defaults to false; models compare as a set.
- **Visibility:** every eligible id must appear in `/v1/models`, bare and prefixed, once each, with `owned_by: opencode-go`.
- **Smoke request:** one non-streaming request at `max_tokens: 1` on the probe model must return 2xx with a `usage.opencode.billing_source`. `go` is the plan. Any other present value is the credits fallback (Go usage window exhausted): the route works, so the deploy warns, naming the value, and passes. A missing `billing_source` or a non-2xx answer raises `OpenCodeGoUnverifiedError`. This request is billed to Go, or to credits during the fallback.

Any failure after the write raises `OpenCodeGoUnverifiedError`: "OpenCode Go entry APPLIED but UNVERIFIED (<stage>)". The entry is live and unproven. Follow the runbook. The `write` stage covers the PUT and the disable PATCH: a transport error, a timeout, an HTTP 408 or a 5xx may follow a write the proxy already applied. A 4xx answer proves the proxy rejected the write and stays a plain failure. The management GET must hold an `openai-compatibility` field; an object without it fails before any write.

With `enabled: false`, the deploy PATCHes an existing entry to `disabled: true`, expects no Go ids in `/v1/models` and sends no smoke request. It needs no Go key.

The entry maps `x-opencode-session: "$X-Opencode-Session"`, so the client's session header reaches Go. Go answers 400 `MissingSessionID` without it. The monitor probe always sends the header, so that answer means the proxy dropped it: reason `session-header-dropped`, dead.

**Secrets.** In CI the deploy reads `CLIPROXY_OPENCODE_GO_KEY` and `CLIPROXY_API_KEY` from the store (`infra ci exec --app cliproxy`, record `cliproxy/deploy`); the router passes the callee no secret but the gate webhook. `CLIPROXY_API_KEY` is also a repository secret, for the auth monitor: a rotation writes both. Only the deploy's own HTTP calls use them; the environment given to `ssh` and `scp` never contains either, nor the SSH key (`CLIPROXY_SSH_KEY`, written to a `0600` file for the run in a CI run with no agent and no certificate).

**Snapshot refresh.** `.github/workflows/opencode-go-privacy.yaml` opens one PR on the branch `opencode-go-privacy` when a model's privacy terms change. Auto-merge is off. The refresh builds each entry from two sources and the most restrictive value wins: the docs page `console/go.mdx` (retention days, agreement expiry, training and availability footnotes; hosting-region sentences and the Global-region rule are accepted but not read as restrictions) and the live Go models list (the unauthenticated `/inference/go/v1/models` path; `go.training`, `go.zdr`, `go.limited_regions`, fetched without a token). A model is zero-retention only when the API says `zdr: true` **and** the page row says `0 days`; it trains when either source says so; it is region-gated when either source says so. Names join after case, space and hyphen normalisation plus the reviewed alias map `DOCS_NAME_ALIASES` in `model-names.ts`; never by prefix or suffix. A model only one source knows (a live model with no Privacy row, or a Privacy row with no live model) gets no entry, so it is `not-in-snapshot` and never exposed: it is printed in the workflow log and listed in the PR body under "Left out of the snapshot", and an exposed model that becomes unmatched drops out of the snapshot through a normal PR. A live entry with no `go` object (absent or null: upstream documents that items degrade to OpenAI's fields when its model data is down) is left out the same way, with its own wording in the log and PR body, and a loud lead line when the snapshot currently exposes it. The refresh fails, writes nothing and opens no PR when a `go` object is present but not three booleans; when no entry has a `go` object, or more than half of the entries lack one (a degraded list, not a gap); when the join is ambiguous (one row fits several models, two rows resolve to one model, two live names normalise alike); when nothing joins at all; or when the docs page has anything the parser cannot account for. The page parser accepts a footnote sentence only when it matches a known sentence form from its first character to its last, resolves footnote labels by exact name or the reviewed `LABEL_GROUPS` (DeepSeek family and its shorthand), and rejects prose that names a Privacy model in the restricted-models section or in front of the Privacy table. Known limits: prose that restricts models without naming one, and prose elsewhere on the page, is not detected; a new DeepSeek model needs a `LABEL_GROUPS` entry. The page's Usage limits section is read for region limits, by paragraph (blank lines and headings are the only boundaries; hard breaks, list markers, bold, colons and label markup are not): a paragraph with no availability word (`not available`, `unavailable`, `available only`, `only available`, `availability`, `region(s)`, `countr…`, `restricted`, `limited to`, `blocked`, `refused`, `geograph…`, `territor…`) is pricing and is ignored, because those notices change weekly; in any other paragraph every availability sentence must be the recognised form `Not available in <places>.` or the refresh throws, and the paragraph must name exactly one Privacy model (whole-word, longest name wins, a reviewed family label counts as one name), which then gets the limit; no model named, or more than one, fails the refresh. Known limit: a paragraph that names one model but carries a restriction meant for another, unnamed one, is attributed to the named model. The PR body lists where the sources differ. New models reach production only through this PR; the deploy never exposes a live model that is not in the committed snapshot. A changed snapshot also gets one patch changeset for `@marcusrbrown/infra` (`.changeset/opencode-go-privacy-<7-hex commit>-<run id>-<attempt>.md`; the name carries `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`, or a UTC timestamp and attempt 1 off CI, so every run adds a file `main` does not hold; written by the refresh script, staged by the PR step by exact name, and the step fails the run if the staged diff does not add it), because the published CLI inlines the snapshot. A merged PR triggers the gated cliproxy deploy and queues a CLI patch release through the Version Packages PR (the changeset file alone triggers no deploy); a later refresh before that release adds a second pending changeset, and pending files collapse into one patch bump. The PR step stages the snapshot and the changeset, and stops without a PR when the snapshot itself no longer differs from `main`; the next run closes any open snapshot PR. `renovate-changesets.yaml` skips the `opencode-go-privacy` branch because it lacks the `renovate/` prefix. When upstream terms match `main` again, the next run closes the open PR with a comment and deletes the branch; the App token is minted for that case too.

**Refresh failure alert.** The `alert` job in `opencode-go-privacy.yaml` runs after `refresh` whatever its result, through `packages/cli/scripts/go-privacy-alert.ts`. A failed or cancelled refresh opens one issue (label `opencode-go-privacy-failure`, hidden marker in the body) or comments on the open one, and posts to Discord once, when it creates the issue; a successful refresh comments, closes the issue and posts once. It uses the repository secret `CLIPROXY_AUTH_MONITOR_DISCORD_WEBHOOK` in the Discord step alone and the read-scoped workflow token plus `issues: write` for the issue; it never holds the App token. Nothing from the refresh log or upstream is written to the issue or Discord. A re-run (`github.run_attempt` above 1) never updates the alert, because it replays an older refresh result that could close a newer outage; dispatch a fresh refresh instead. The `rehearse-alert` dispatch input exercises it (`fail`, `clear`, and `restrict` for the restriction message). **Restriction notice.** A successful refresh that opens or updates the snapshot PR also reports to the `alert` job a count of models the PR would restrict (eligible under the committed snapshot, not under the new one) and the PR URL (job outputs `restricted` and `pr-url`; only a count and a URL built from the runner's repository, never model ids). A second Discord step, `go-privacy-alert.ts restriction`, then posts one message naming the PR when the count is above zero. It holds the webhook and no token, acts on attempt 1 only, has no dedupe state and so repeats daily while the PR stays open, and always exits 0. Runbook: [Snapshot refresh PR review](../../docs/runbooks/cliproxy-opencode-go.md#snapshot-refresh-pr-review). The label is declared in `.github/settings.yml`: the settings sync deletes undeclared labels, which would strip it from an open alert issue. See [The scheduled refresh is failing](../../docs/runbooks/cliproxy-opencode-go.md#the-scheduled-refresh-is-failing).

## OPENCODE_CONFIG AND OPENCODE_AUTH_JSON SHAPES

The proxy uses a **single bearer key per consumer repo**. The same key authenticates the `anthropic`, `openai` and `opencode-go` provider routes for that repo — there are no per-provider keys.

For proxy-routed providers configured via `OPENCODE_CONFIG.provider.<name>.options.baseURL`, the `fro-bot/agent` action does **NOT** require `enable-omo: true` to honor the auth.json. Source: `fro-bot/agent@v0.44.3+` `action.yaml:99-104`. Librarian-verified 2026-05-25.

**Three-provider `OPENCODE_CONFIG`:**

```json
{
  "provider": {
    "anthropic": {"options": {"baseURL": "https://cliproxy.fro.bot/v1"}},
    "openai": {"options": {"baseURL": "https://cliproxy.fro.bot/v1"}},
    "opencode-go": {"options": {"baseURL": "https://cliproxy.fro.bot/v1"}}
  }
}
```

**Three-provider `OPENCODE_AUTH_JSON`** (same proxy key for every provider):

```json
{
  "anthropic": {"type": "api", "key": "<proxy-key>"},
  "openai": {"type": "api", "key": "<proxy-key>"},
  "opencode-go": {"type": "api", "key": "<proxy-key>"}
}
```

A repo lists only the providers it selected. Anthropic-only repos use the single-provider subset. A Go model id is `opencode-go/<bare id>`.

## ANTI-PATTERNS

- **Never overwrite `config.yaml` on the server** without `--force-config` — it wipes runtime API keys (incident: 2026-04-06).
- **Never PUT `/v0/management/config.yaml` from unattended deploy automation** — whole-document replacement is forbidden. If a managed field lacks a field-scoped endpoint, stop and escalate upstream.
- **Field-scoped management only**: follow the approved pattern in `docs/solutions/best-practices/cliproxy-management-api-field-apply-2026-06-20.md`; preserve the runtime file by leaving unsupported managed fields unapplied rather than inventing a raw-config exception.
- **Never PUT an empty `openai-compatibility` list** — the server accepts a bare `[]` and clears the section. Never hand-add upstream entries: the deploy refuses to write while any entry other than `opencode-go` exists.
- **Never re-run `provision-droplet.ts` against an existing droplet** without `--force` — it overwrites the management key.
- **Never use `Authorization: Bearer` for management endpoints** — use `x-management-key`.
- **Never assume management API body shapes** — empirically verified, not guessed (incident: 2026-04-07).
- **v7 IP-bans the caller after 5 consecutive bad management-key attempts (~30 min).** Management flows probe `/v0/management/config` once before issuing parallel calls so a wrong key costs a single failed attempt, never an escalating burst.
- **Never trust the whole subnet or the default network in `trusted-proxies`** — list only Caddy's pinned address (`172.28.0.2`). Trusting a range lets any container on it spoof the client IP and dodge or redirect management bans.
- **Never commit `MANAGEMENT_PASSWORD`** — it lives in the droplet's `.env` and the local `CLIPROXY_MANAGEMENT_KEY` secret.
- **Never use `curl` in healthchecks** — only `wget` is in the Alpine base (Caddy image). The cli-proxy-api image (Debian bookworm, v7.1.54+) has no probe tools; healthcheck belongs on the caddy service.

## NOTES

- **Secrets**: the CI deploy reads `CLIPROXY_SSH_KEY`, `CLIPROXY_MANAGEMENT_KEY`, `CLIPROXY_DOMAIN`, `CLIPROXY_OPENCODE_GO_KEY` and `CLIPROXY_API_KEY` from the secret store (GitHub OIDC role `cliproxy`); they live in the store only, and a rotation writes the store (`CLIPROXY_API_KEY` also writes the repository secret). `DIGITALOCEAN_ACCESS_TOKEN` is repo-level, as is the monitor's copy of `CLIPROXY_API_KEY`.
- **Management key**: `CLIPROXY_MANAGEMENT_KEY` in the store must match the droplet's `MANAGEMENT_PASSWORD`. Provisioning generates it and writes `.cliproxy-management-key` (0600, never printed): run `bunx @marcusrbrown/infra vault inputs set CLIPROXY_MANAGEMENT_KEY --stdin < .cliproxy-management-key`, delete the file, and redeploy the broker, which shares the key.
- **Provisioning SSH key**: `provision-droplet.ts` looks up the DigitalOcean SSH key by name. Default is `fro-bot-cliproxy`; override with `CLIPROXY_SSH_KEY_NAME` env var. Shared helper lives in `packages/shared/server/droplet-helpers.ts`.
- **Provisioning SSH auth**: when `CLIPROXY_SSH_KEY` is set, `provision-droplet.ts` materializes it to a `0600` temp key file and pins it with `-i` + `IdentitiesOnly=yes` (no ssh-agent needed; cleaned up after); when unset, it falls back to ssh-agent.
- **Provisioning SSH connections**: every ssh/scp step of `provision-droplet.ts` after the key pin shares one connection (`withSshControl`: ControlMaster socket in a private `/tmp` directory, closed in a `finally`), with a 35 s pause after the key scans, because the droplet's UFW rate-limits new SSH connections (6 per 30 s); never add an ssh/scp call outside that session.
- **Run provisioning via the root wrapper**: `bun run provision:cliproxy` (reads its inputs from the secret store; `bun run --cwd apps/cliproxy provision` does not).
- **OAuth refresh**: Claude OAuth tokens auto-refresh in `cliproxy_auth` volume. Manual refresh: `bunx @marcusrbrown/infra cliproxy login claude`.
- **API key recovery**: There is no recovery tooling. If keys are wiped, regenerate via `cliproxy keys add` and redistribute. `cliproxy config get --output backup.json` (with `0600` perms) is the safest backup mechanism.

## ANTHROPIC AUTH MONITOR

The repository includes the CLI-only `infra cliproxy monitor` command and the scheduled workflow at `.github/workflows/cliproxy-auth-monitor.yaml`. The workflow runs at nominal 15-minute intervals (`7,22,37,52` minutes past each hour); GitHub schedule delivery is best-effort. Manual dispatch accepts `live`, `synthetic-dead`, or `synthetic-healthy` validation. Scheduled runs always use `live`.

The monitor probes the Anthropic route with `CLIPROXY_API_KEY`, then reconciles one canonical GitHub issue and a dedicated outbound Discord webhook. GitHub calls go through a `gh api` subprocess parsed with Zod — never a direct REST `fetch` — and the GitHub token is passed only through the child process's allowlisted environment, never argv, request body, or logs. An open issue represents dead provider auth; a closed or absent issue represents healthy auth. Discord messages are sent only on state transitions, with safe bounded summaries and a last-check heartbeat while an outage remains open. Public issue and Discord text is fixed and sanitized; raw provider responses and exception text never cross that boundary. Synthetic-mode Discord alerts are prefixed `[synthetic test]` so they are never mistaken for a real outage.

The probe classifies as dead (opening the issue and sending Discord) on HTTP 401, 503 `auth_unavailable`, or HTTP 400 `model_not_found` / "unknown provider for model" (reason `provider-missing`: no Anthropic provider is registered, so check `/v1/models` and run `cliproxy login claude`); any other non-2xx, timeout, or network failure is `unknown` and mutates nothing.

The dedicated label (`cliproxy-auth-monitor` / `cliproxy-auth-monitor-test`), not the hidden identity marker, is the trust anchor for issue adoption. An issue carrying the marker but not the label is ignored — the monitor never adopts it or restores the label onto it. An issue carrying the label but not the marker fails the run closed rather than being silently adopted. If a race produces more than one labeled+marked issue, resolution deterministically picks the lowest issue number so every later run converges on one canonical issue. GitHub's Issues API has no atomic create-if-absent primitive, so a rare simultaneous first-create can still send a duplicate initial alert; deterministic selection prevents that race from causing persistent reconciliation failure, but it does not eliminate the one-time duplicate.

`gh` is a prerequisite only when running `cliproxy monitor` directly on a local machine (it must be installed and authenticated, or `GITHUB_TOKEN` must be set). The scheduled workflow already provides `gh` in its runner image and remains the preferred entrypoint for both live and synthetic validation.

### OpenCode Go route

The same job probes a second route with the same `CLIPROXY_API_KEY`. Each route reconciles on its own, so a failure on one cannot block the other. The exit code reflects either.

- **Probe line:** `CLIProxy Go monitor probe: probe=<state> reason=<reason> at <timestamp>`, printed before any reconciliation.
- **Billing line:** `CLIProxy Go monitor billing: billing_source=<token>`, printed right after the probe line when a 2xx named a `billing_source`. The token is the value if it matches `[A-Za-z0-9._-]{1,32}`, else `other`. The status reader ignores it.
- **Issue:** label `cliproxy-go-monitor`, title "CLIProxy OpenCode Go route outage". Its text points at `docs/runbooks/cliproxy-opencode-go.md`.
- **Skips** when `enabled` is false in `settings.json`: no probe, no line, no issue and no alert. Only `live` validation probes Go.
- **Each probe** lists `/v1/models`, compares the `opencode-go` models it exposes with today's eligibility, picks a probe model (`defaultProbeModel` when exposed, else the first exposed id), and sends one request at `max_tokens: 1` with a fresh `x-opencode-session`.

| Reason | State | Cause |
| --- | --- | --- |
| `ok` | healthy | 2xx with `billing_source: go` |
| `billing-not-go` | dead | 2xx with a missing, null, non-string or empty `billing_source` |
| `billing-fallback` | unknown | 2xx with a present `billing_source` other than `go`: the Go usage window is exhausted and the account bills credits. The route works. `cliproxy status` warns and exits 0; the monitor opens no issue and sends no Discord |
| `provider-missing` | dead | No `opencode-go` models listed, or `model_not_found` |
| `privacy-noncompliant` | dead | An exposed model is not eligible |
| `quota-or-billing` | dead | HTTP 429 or 402 |
| `auth-401`, `auth-unavailable-503` | dead | Proxy key rejected, or no auth available |
| `session-header-dropped` | dead | HTTP 400 `MissingSessionID`: the proxy stopped forwarding the session header the probe sends |
| `unrelated-http`, `timeout`, `network` | unknown | Any other failure |

A dead result opens the Go issue and sends Discord. A healthy result closes it. An unknown result changes nothing.

`cliproxy status` runs the same probe but judges the exposed models against the current `privacy-snapshot.json` and `settings.json` on `main`, read at run time with no token (`GO_SNAPSHOT_URL` and `GO_SETTINGS_URL` in `packages/cli/src/commands/cliproxy/go-snapshot.ts`), not the copies inlined in the published CLI. It names the short upstream commit on the route line (`Privacy snapshot: <commit> (from main)`). The raw file read is cached for up to about five minutes, so right after a refresh merge it can still show the previous snapshot: rerun after a few minutes. A commit that differs from `source.commit` in the snapshot on `main` means the reading is stale; a matching commit does not prove it is current. The monitor never fetches: it runs from source and uses the committed files. A read that fails (network error, timeout, non-2xx, over 128 KiB, not JSON, or rejected by the strict snapshot parser) falls back to the bundled copy, and the output says so. With the bundled copy, a recorded restriction (`trains-on-data`, `not-zero-retention`, `region-gated`) is still `privacy-noncompliant`. An exposed model it cannot vouch for (`not-in-snapshot`, `invalid-entry`, `agreement-expired`) makes the route line a warning with exit 0, and the probe request goes only to a model the bundle clears. `settings.json` follows `main` the same way (over 4 KiB or rejected by the strict settings parser also fails the read): `enabled: false` on `main` reads `disabled by tracked settings (from main) — not probed`, and `defaultProbeModel` comes from `main`. A failed settings read uses the bundled settings and adds `Go settings: bundled (<reason>)`; a good one adds `Go settings: from main`. A settings fallback changes the label only, never the level.

### Setup and validation

1. Create a dedicated Discord incoming webhook for monitor alerts. Do not reuse the gateway's inbound HMAC webhook. Test it with a fixed message, then store its URL as the repository secret `CLIPROXY_AUTH_MONITOR_DISCORD_WEBHOOK` without logging or copying the URL into a command argument.
2. Confirm the existing repository secret `CLIPROXY_API_KEY` is available. The canonical proxy URL is non-secret and defaults to `https://cliproxy.fro.bot`.
3. Run manual validation as the repository owner:

   ```bash
   gh workflow run cliproxy-auth-monitor.yaml -f validation=live
   gh workflow run cliproxy-auth-monitor.yaml -f validation=synthetic-dead
   gh workflow run cliproxy-auth-monitor.yaml -f validation=synthetic-healthy
   ```

   Confirm the live monitor summary proves the provider probe ran without creating an outage transition while auth is healthy. Synthetic validation uses the isolated test issue identity, never probes Anthropic, and never mutates production monitor state.

Go/no-go: enable unattended monitoring only when the workflow is on the default branch, `issues: write` is available, both repository secrets are present, the production canonical issue has at most one identity match, live validation is healthy, both synthetic transitions complete without touching production state, and GitHub workflow-failure notifications reach an operator.

### Recovery and rollback

When the provider is dead, run `bunx @marcusrbrown/infra cliproxy login claude`. After the browser reaches the localhost connection-refused page, copy the full callback URL and paste it into the login prompt. Verify with `bunx @marcusrbrown/infra cliproxy status`, then trigger an immediate manual live monitor run rather than waiting for the next scheduled invocation:

```bash
gh workflow run cliproxy-auth-monitor.yaml -f validation=live
```

Recovery is complete when the provider is healthy, the canonical issue is closed, the recovery notification is delivered when required, and the healthy marker is persisted.

To roll back monitoring, disable or revert `.github/workflows/cliproxy-auth-monitor.yaml`, or rotate/remove `CLIPROXY_AUTH_MONITOR_DISCORD_WEBHOOK` if the destination is wrong or exposed. Preserve the canonical issue history. Rollback stops monitor activity; it does not restore Claude authentication.
