---
'@marcusrbrown/infra': patch
---

`infra keeweb deploy` now dispatches the Deploy router with `-f app=keeweb`: the KeeWeb deploy reads its inputs from the secret store in CI, like the seven other store-fed apps. `infra ci exec` takes `--command build|deploy` (default `deploy`): KeeWeb builds with the Dropbox secret before it deploys, so its job logs in once for the build (`build:keeweb`: the build's child process gets only the Dropbox secret) and once for the deploy (`deploy:keeweb`). Both logins use the same job identity and read the whole `keeweb/deploy` record; only the child process environment is filtered. `deploy.sh` names a key file (`KEEWEB_SSH_KEY_FILE`) on every `ssh`, `scp` and `rsync` when one is set, and is unchanged without it. `infra keeweb deploy --local` still uses the ssh-agent.
