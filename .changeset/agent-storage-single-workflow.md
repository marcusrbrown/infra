---
'@marcusrbrown/infra': minor
---

`agent storage` gains a `--profile` option and `single-workflow` becomes the default. It wires a per-repository IAM user for `fro-bot/agent` runs that use `isolate-agent: true`: four `FRO_BOT_S3_*` variables, plus the two secrets `FRO_BOT_S3_ACCESS_KEY_ID` and `FRO_BOT_S3_SECRET_ACCESS_KEY`, which it reads from the provisioner's 0600 key file (`--key-file`) and then deletes. It verifies the Fro Bot workflow (`--workflow`), including one behind a local composite action, and can edit a local checkout in place (`--write-workflow`, a local-only step; wiring verifies the default-branch workflow and an audited `fro-bot/agent` release first). Use `--profile fro-bot-storage` for the existing OIDC role; a manifest for the other profile is refused. `agent storage teardown` reads the profile from the manifest and also removes the two secrets. The provisioner child process now runs with `--env-file=/dev/null` and an allowlisted environment.
