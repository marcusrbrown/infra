# Gateway Operator Auth Lifecycle

The gateway operator auth gate uses GitHub OAuth to authenticate operators accessing the browser-visible operator surface at `https://dashboard.fro.bot/operator/*`. This runbook covers initial setup, secret seeding, rotation, and rollback for the four operator auth/config secrets.

---

## Prerequisites

- The operator listener trio (`GATEWAY_OPERATOR_BIND_HOST`, `GATEWAY_OPERATOR_BIND_PORT`, `GATEWAY_OPERATOR_PUBLIC_ORIGIN`) is set in the store (`gateway/deploy`).
- `GATEWAY_VPC_IP` (`shared/gateway-vpc`) and `DASHBOARD_VPC_IP` (`gateway/deploy`) are set in the store (required whenever the listener is enabled; `DASHBOARD_VPC_IP` is the derived `GATEWAY_OPERATOR_TRUSTED_PROXIES` value).
- The `gateway` GitHub Environment exists with a required reviewer set (the approval gate; it holds no deploy input).
- You have admin access to the GitHub account that owns the OAuth App.

---

## GitHub OAuth App Setup

Create a **GitHub OAuth App** (not a GitHub App) in the GitHub Developer Portal. This is a separate credential from the existing gateway GitHub App (`GH_APP_ID`); do not conflate them.

1. Go to [github.com/settings/developers](https://github.com/settings/developers) → **OAuth Apps** → **New OAuth App**.
2. Fill in the fields:
   - **Application name:** `fro-bot operator` (or similar)
   - **Homepage URL:** `https://dashboard.fro.bot`
   - **Authorization callback URL:** `https://dashboard.fro.bot/operator/auth/github/callback`
3. Click **Register application**.
4. Copy the **Client ID** — this is `GATEWAY_OPERATOR_GITHUB_CLIENT_ID`.
5. Click **Generate a new client secret** — copy the secret immediately. This is `GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET`. GitHub shows it only once.

---

## CSRF Secret Generation

The CSRF secret must be strict base64url: no padding (`=`), no whitespace, no newlines. The decoded byte length must be at least 32 bytes. A 32-byte random value encoded as base64url (no padding) produces a 43-character string.

Generic generation example (verify against upstream docs before use):

```bash
# Generic example — verify against upstream docs before use
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

Never commit or log the output. Seed directly via stdin pipe (see [Secret Seeding](#secret-seeding) below).

---

## Allowlist Format

The allowlist is a newline-separated list of numeric GitHub user IDs. Obtain user IDs via the GitHub API:

```bash
curl -s https://api.github.com/users/<username> | jq .id
```

Format:

```
12345678
87654321
# This is a comment — ignored
```

Blank lines and full-line `#` comments (after optional leading whitespace) are ignored. At least one numeric user ID must remain after filtering. Non-numeric, non-comment lines are rejected. The upstream loader is fail-closed: a missing, empty, or malformed allowlist prevents the operator web surface from starting.

---

## Secret Seeding

All four auth/config secrets live in the store's `gateway/deploy` record, and the CI and local deploys read them from there. Put each in with `infra vault inputs set` after `infra login`: the value goes in at a hidden prompt, never via `--body` substitution, argv or shell here-strings. See `docs/solutions/workflow-issues/gateway-first-deploy-cascade-2026-05-20.md` for the corruption risk.

```bash
bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_GITHUB_CLIENT_ID
bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET
bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_CSRF_SECRET
```

The allowlist has several lines, so pipe it with `--stdin`, which stores the bytes as they are:

```bash
printf '%s\n%s\n' '12345678' '87654321' | bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_ALLOWLIST --stdin
```

While the `gateway` Environment still holds a GitHub copy of an input (kept as the rollback copy until the first store deploy has passed), write it there too: `printf '%s' '<value>' | gh secret set --env gateway <NAME>`. After the copies are deleted, the store is the only place.

### Optional tuning vars

If you need to override the OAuth tuning defaults, put them in the store the same way:

```bash
bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS   # e.g. /operator,/operator/runs
bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS           # e.g. 300000
bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS  # e.g. 10
```

Leave these unset to use upstream defaults (`/operator`, `600000`, `5`).

---

## Deploy and Verify

1. **Trigger a deploy:**
   ```bash
   bunx @marcusrbrown/infra gateway deploy
   ```
2. **Approve the environment gate** in GitHub Actions.
3. **Verify gateway-side liveness** using the droplet-local direct probe (run it on the droplet: `bunx @marcusrbrown/infra ssh gateway -- 'curl -sf http://172.21.0.2:9300/operator/health'`):
   ```bash
   curl -sf http://172.21.0.2:9300/operator/health
   ```
   This should return `200 {"ok":true,"contractVersion":"<semver>"}`.

   **⚠ Liveness probe warning:** Do **not** use `https://gateway.fro.bot/operator/health` as a liveness probe — through Caddy, the operator endpoint validates forwarded headers and requires `X-Forwarded-Host` to equal the `PUBLIC_ORIGIN` host (`dashboard.fro.bot`); because Caddy forwards `Host: gateway.fro.bot`, the forwarded-host mismatches and the endpoint returns `400 {"error":"bad request"}` by design; the gateway-net Caddy address is deliberately not a trusted proxy. The gateway-side liveness probe is the droplet-local direct probe: `curl -sf http://172.21.0.2:9300/operator/health` → `200 {"ok":true,"contractVersion":"<semver>"}`. The dashboard same-origin path is **live**: `https://dashboard.fro.bot/operator/health` → `200 {"ok":true,"contractVersion":"<semver>"}` is a valid external probe (dashboard Caddy → VPC `10.116.0.3:9300` → gateway operator listener). The OAuth callback URL registration uses the dashboard origin — this is a GitHub OAuth App setting, not a live HTTP probe target.

4. **Callback URL preflight:** The deploy dry-run output prints the expected callback URL:
   ```
   Expected OAuth callback URL: https://dashboard.fro.bot/operator/auth/github/callback
   ```
   Cross-check this string against the **Authorization callback URL** field in the GitHub OAuth App settings (GitHub Developer Portal → OAuth Apps → your app). This portal check is manual and must be completed before enablement. Infra cannot read or validate the OAuth App callback registration via API — no public GitHub API surface exposes this field.

5. **Auth gate coarse check:** `GET https://gateway.fro.bot/operator/` returns `400 {"error":"bad request"}` by design — the forwarded-header guard rejects it because the forwarded host (`gateway.fro.bot`) does not match the `PUBLIC_ORIGIN` host (`dashboard.fro.bot`). Do not use `gateway.fro.bot/operator/` as an auth probe. The auth-gate / OAuth-redirect check is meaningful through the live same-origin path: `curl -sI https://dashboard.fro.bot/operator/auth/github/start` returns `302` to GitHub OAuth. A full browser round-trip returns the operator identity JSON `{"githubUserId":<operator-id>,"login":<login>}` from the callback when the GitHub user is on `GATEWAY_OPERATOR_ALLOWLIST`.

6. **Allowlist enforcement check:** Attempt to complete the OAuth flow with a GitHub account that is NOT in the allowlist. Confirm the response is a coarse auth-failure (non-5xx, no route or allowlist detail leaked).

7. **Session survives restart:** After a successful auth, trigger a gateway restart (`bunx @marcusrbrown/infra ssh gateway -- 'cd /opt/gateway/deploy && docker compose restart gateway'`). Confirm the gateway log shows `session restore finished` and the same cookie still returns `200` from `/operator/session`. Sessions are durable (object store, fixed seven days from sign-in) — a restart does not end them.

8. **VPC-scoped operator port:** `docker compose ps` on the gateway droplet shows the operator port published only on the VPC IP (`10.116.0.3:9300->9300`), never on `0.0.0.0`/all interfaces. The port is further restricted to the dashboard droplet by a `DOCKER-USER` iptables rule (per-deploy) and a DigitalOcean Cloud Firewall (provisioning). Confirm public `gateway.fro.bot:9300` is unreachable.

---

## Rotation

### Rotating the GitHub OAuth client secret

1. Go to the GitHub OAuth App settings → **Generate a new client secret**.
2. Copy the new secret.
3. Put the new value in the store (hidden prompt):
   ```bash
   bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET
   ```
4. Trigger a deploy: `bunx @marcusrbrown/infra gateway deploy`.
5. Approve the environment gate.
6. Verify: `curl -sf http://172.21.0.2:9300/operator/health` (run it on the droplet: `bunx @marcusrbrown/infra ssh gateway -- 'curl -sf http://172.21.0.2:9300/operator/health'`) returns `200 {"ok":true,"contractVersion":"<semver>"}`.
7. Delete the old client secret in the GitHub OAuth App settings.

Sessions are durable — the restart triggered by the checksum change does not end operator sessions, so operators stay signed in.

### Rotating the CSRF secret

1. Generate a new CSRF secret (see [CSRF Secret Generation](#csrf-secret-generation)).
2. Put the new value in the store (hidden prompt):
   ```bash
   bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_CSRF_SECRET
   ```
3. Trigger a deploy: `bunx @marcusrbrown/infra gateway deploy`.
4. Approve the environment gate.
5. Verify: `curl -sf http://172.21.0.2:9300/operator/health` (run it on the droplet: `bunx @marcusrbrown/infra ssh gateway -- 'curl -sf http://172.21.0.2:9300/operator/health'`) returns `200 {"ok":true,"contractVersion":"<semver>"}`.

Rotating this secret is also how to invalidate every stored operator session; operators sign in again afterwards.

### Updating the allowlist

1. Prepare the new allowlist (one numeric GitHub user ID per line).
2. Put the new value in the store:
   ```bash
   printf '%s\n%s\n' '12345678' '87654321' | bunx @marcusrbrown/infra vault inputs set GATEWAY_OPERATOR_ALLOWLIST --stdin
   ```
3. Trigger a deploy: `bunx @marcusrbrown/infra gateway deploy`.
4. Approve the environment gate.
5. Verify: attempt the OAuth flow with a removed user — confirm auth failure.

---

## Rollback

To disable operator auth/config wiring entirely:

1. **Get and verify the image pair first.** A local deploy takes the images only from `--gateway-image-digest` and `--workspace-image-digest` (the store never holds them), so the rollback needs the pair the gateway runs now and the infra commit that built it. Follow steps 1, 2 and 4 of [Revert to a previous gateway and workspace pair](../../apps/gateway/AGENTS.md#revert-to-a-previous-gateway-and-workspace-pair): the digests come from the last successful `deploy-gateway` run's `build-images` outputs, check out the infra commit `<sha>` its tags name, and confirm they equal the live `RepoDigests` on the droplet. Do this before unsetting anything.
2. Remove **both** the listener trio **and** the four auth/config secrets from the store (`bunx @marcusrbrown/infra vault inputs unset <NAME>…`, all seven in one command; a GitHub copy that still exists is deleted too):
   - Listener trio: `GATEWAY_OPERATOR_BIND_HOST`, `GATEWAY_OPERATOR_BIND_PORT`, `GATEWAY_OPERATOR_PUBLIC_ORIGIN`
   - Auth/config secrets: `GATEWAY_OPERATOR_GITHUB_CLIENT_ID`, `GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET`, `GATEWAY_OPERATOR_CSRF_SECRET`, `GATEWAY_OPERATOR_ALLOWLIST`
3. Deploy from your machine, from that checkout, with the rollback flag and both digests: `bunx @marcusrbrown/infra gateway deploy --local --disable-operator --gateway-image-digest sha256:<gateway digest> --workspace-image-digest sha256:<workspace digest>`. The workflow deploy (`gateway deploy` without `--local`) passes `--store-backed`: with the three listener inputs empty over a host that still runs the listener, it stops before changing anything, so a listener never goes dark because an input was simply never stored. `--disable-operator` is local only and is refused while any listener input is still in the store.
4. A local deploy has no environment gate to approve.
5. The deploy detects the operator listener is disabled, skips all operator auth/config wiring, and runs `docker compose up --remove-orphans`.
6. The gateway restarts with the operator listener disabled and serves no operator sessions. Session records stay in the object store; to invalidate them, rotate `GATEWAY_OPERATOR_CSRF_SECRET` or delete `operator-web/sessions/*`.
7. Verify: `bunx @marcusrbrown/infra gateway status` shows all services healthy.

**Note:** Listener trio present + auth/config secrets absent is not a valid state — the deploy fails before any SSH. The only supported rollback is to clear **both** the listener trio and the four auth/config secrets together. This disables the operator listener entirely; the gateway continues to serve all other routes normally.

---

## Secret File Mapping

The four auth/config secrets are materialized as files on the droplet under `/opt/gateway/deploy/secrets/`. Each file is owned `root:root` with mode `0600`. Secret bytes enter via SSH stdin only — never via argv.

| Host file (kebab-case) | Compose mount (snake_case) | Container env var (`_FILE`) |
| --- | --- | --- |
| `gateway-operator-github-client-id` | `/run/secrets/gateway_operator_github_client_id` | `GATEWAY_OPERATOR_GITHUB_CLIENT_ID_FILE` |
| `gateway-operator-github-client-secret` | `/run/secrets/gateway_operator_github_client_secret` | `GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET_FILE` |
| `gateway-operator-csrf-secret` | `/run/secrets/gateway_operator_csrf_secret` | `GATEWAY_OPERATOR_CSRF_SECRET_FILE` |
| `gateway-operator-allowlist` | `/run/secrets/gateway_operator_allowlist` | `GATEWAY_OPERATOR_ALLOWLIST_FILE` |

The secrets checksum at `/opt/gateway/.secrets-checksum` includes these files when operator auth is enabled. Rotation of any auth/config secret changes the checksum, triggering `--force-recreate` on the next deploy.
