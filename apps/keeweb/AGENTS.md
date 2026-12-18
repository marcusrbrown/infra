# KeeWeb Deploy Package

Self-hosted KeeWeb v1.18.7 password manager at `kw.igg.ms`. Download-based build (not from source).

## WHERE TO LOOK

| Task | Location | Notes |
| --- | --- | --- |
| Change KeeWeb version | `src/build.ts` | Update `KEEWEB_VERSION` constant |
| Modify nginx config | `config/kw.igg.ms.conf`, `config/kw-security-headers.conf` | See nginx deployment triggers below |
| Change app config template | `config/config.json` | Never put real secrets here |
| Modify deploy behavior | `deploy.sh` | Content-only by default |
| CI deploy entry | `src/deploy.ts` | Writes `KEEWEB_SSH_KEY` to a 0600 file, runs `deploy.sh` with `KEEWEB_SSH_KEY_FILE`, removes it |
| Re-provision server user | `server/setup-deploy-user.ts` | Run via `bun run` locally, SSHes into server |
| Rotate or retire the deploy key | `docs/runbooks/vault.md`, "KeeWeb deploy key" | By hand: the operator names the old key's recorded fingerprint and removes exactly that entry; no script |
| Build tests | `src/build.test.ts` | Colocated alongside `build.ts` |
| Deploy tests | `src/deploy.test.ts`, `src/deploy-script.test.ts` | The key file's mode and removal; the `-i` options `deploy.sh` adds |

## BUILD FLOW

1. `src/build.ts` downloads `KeeWeb-{version}.html.zip` from GitHub Releases
2. Zip cached in `.cache/` (skipped if already present)
3. `dist/` cleared and rebuilt every run
4. `DROPBOX_APP_SECRET` env var injected into `dist/config.json` at `.settings.dropboxSecret`
5. `config/kw.igg.ms.conf` copied to `dist/`
6. `config/kw-security-headers.conf` copied to `dist/`

**Critical**: `config/config.json` (template) is never modified. Secret only goes into `dist/config.json`.

**Integrity**: SHA-256 of the release zip is verified on every build (cache hit and fresh download) via `Bun.CryptoHasher('sha256')`. Expected hash is the `EXPECTED_SHA256` constant in `src/build.ts` (sourced from KeeWeb's official `Verify.sha256`). Mismatch deletes the corrupt file and aborts.

**Testability**: `build.ts` exports individual build helpers (including `ensureCachedArchive`, `verifyArchiveHash`, `extractArchive`, and `writeConfigWithSecret`) and guards its top-level execution with `import.meta.main` so tests can import them without triggering a build. The cache, extraction, config-injection, and copy helpers accept path overrides for isolated tests. Fixtures in `src/__fixtures__/` (e.g., `test-archive.zip`) stand in for real downloads.

## CI FLOW (GitHub Actions)

The deploy reads its inputs from the secret store (`infra ci exec`, role `keeweb`, record `keeweb/deploy`), like the other store-fed apps. `.github/workflows/deploy-keeweb.yaml` is called by the router (`deploy.yaml`) only, and its `deploy-keeweb` job runs two `ci exec` steps from `apps/keeweb` (each logs in on its own and revokes its token before the command starts):

1. **Build KeeWeb dist**: `ci exec --app keeweb --command build -- bun --no-env-file src/build.ts`. The manifest declares only `DROPBOX_APP_SECRET` for `build:keeweb`, so the build's child process is given only that name (and `CI`). This filters the child's environment: the build's `ci exec` logs in with the same job identity and reads the whole `keeweb/deploy` record, so it is not a credential boundary. `ci exec` also passes the runner's `CI` flag (`CI_APP_RUNTIME_ENV`), so `build.ts` still refuses an empty secret.
2. **Deploy keeweb**: one `ci exec --app keeweb -- bun --no-env-file src/deploy.ts`, with `--nginx` added when the router asks (a dispatch for keeweb or for no app, or a push that changed the nginx files). The step picks the form from the `DEPLOY_NGINX` input before it starts, so there is one login: `deploy.sh --nginx` uploads the content too, and a second login for the nginx config could fail after the content went live. `src/deploy.ts` writes `KEEWEB_SSH_KEY` to a `0600` file in a private temporary directory, runs `deploy.sh` with `KEEWEB_SSH_KEY_FILE` set, and removes the file in a `finally`. `deploy.sh` then adds `-i <file> -o IdentitiesOnly=yes` to every `ssh`, `scp` and `rsync -e`; with the variable unset it is unchanged (a workstation uses the ssh-agent). The key reaches no argument list and no other child.

No `DEPLOY_SSH_KEY` or `DROPBOX_APP_SECRET` GitHub secret is read; the `keeweb` Environment holds the approval gate only. Dispatch with `bunx @marcusrbrown/infra keeweb deploy` (the router with `app=keeweb`; a dispatch always includes the nginx config). The `deploy-kw` key is not rotated by `rotate-deploy-key`: rotate it by hand ([`docs/runbooks/vault.md`](../../docs/runbooks/vault.md#keeweb-deploy-key)): generate a key, append its public half to `/home/deploy-kw/.ssh/authorized_keys` with your own access to the box, prove the login, record the new fingerprint, `vault inputs set KEEWEB_SSH_KEY --stdin`, dispatch, then retire the previous key by hand: the operator names the OLD key's recorded fingerprint and removes exactly the entries with that fingerprint. If the old fingerprint is unknown or matches no active entry, remove nothing.

## DEPLOY FLOW

```text
deploy.sh [--nginx]
  ├── Validates dist/index.html and dist/config.json (plus both nginx files with --nginx)
  ├── Backs up the current site into the deploy user's backups directory
  ├── rsync dist/ → deploy-kw@box.heatvision.co:/home/user-data/www/kw.igg.ms/ (excludes nginx files)
  ├── [--nginx] scp site config and security headers snippet → deploy user's staging directory
  └── ssh: sudo /usr/local/bin/kw-deploy-activate [--nginx]
        ├── Sets site ownership and permissions (775 + setgid)
        └── [--nginx] backs up/installs staged configs → nginx -t → reload
```

On `nginx -t` failure, the activation helper restores existing configuration backups and exits nonzero. This does not roll back site content, and a reload failure does not take the configuration-restore path. The deploy user stages files; only the privileged activation helper installs nginx configuration.

The local script includes nginx config only when given `--nginx`. In GitHub Actions, a manual dispatch of the deploy router (for keeweb, or for no app) includes nginx config (the router has no nginx input). On a push to `main`, the router requests nginx deployment when `config/kw.igg.ms.conf` or `config/kw-security-headers.conf` changes. Remote deploys require `keeweb` environment approval.

## SERVER

- User: `deploy-kw` (uid 997, `www-data` group)
- Site path: `/home/user-data/www/kw.igg.ms/`
- Sudo scope: only `/usr/local/bin/kw-deploy-activate`
- Backup dir: `/home/deploy-kw/backups/`
- Activation: `chmod -R 775` + `find -type d -exec chmod g+s` for group-write persistence

## CLI COMMANDS

The `packages/cli/` provides wrapper commands for keeweb operations:

- `bunx @marcusrbrown/infra keeweb status` — HTTP check, last deploy, content hash comparison
- `bunx @marcusrbrown/infra keeweb deploy` — dispatches the deploy router for keeweb (`-f app=keeweb`): content and nginx config, inputs read from the store
- `bunx @marcusrbrown/infra keeweb deploy --local` — runs `deploy.sh` directly (requires ssh-agent; it does not read the store, and the build it needs is yours to run); add `--nginx` to include nginx config
- `bunx @marcusrbrown/infra keeweb open` — opens https://kw.igg.ms/ in default browser (fire-and-forget)

See `packages/cli/AGENTS.md` for CLI conventions.

## ANTI-PATTERNS

- Never commit real `dropboxSecret` — template stays empty, CI injects from env.
- Never run `deploy.sh` without building first — it validates `dist/` contents.
- For local deploys, omit `--nginx` unless you intend to update nginx config. Remote manual dispatch is not content-only.
- `rsync` uses `--no-times --no-perms` to avoid permission errors with the deploy user.
- In CI, `DROPBOX_APP_SECRET` must be set and non-empty — `build.ts` throws. Locally, empty secret is tolerated (Dropbox storage disabled). In CI it comes from the store (`build:keeweb`), never from a GitHub secret.
- Keep the manifest's two commands apart (`build:keeweb`: the Dropbox secret, `deploy:keeweb`: the SSH key): each child process is handed only its own names. It is an environment filter, not isolation between the steps.
- Never pass `KEEWEB_SSH_KEY` through an argument list or `deploy.sh`'s environment: `src/deploy.ts` hands `deploy.sh` a file path only.
