---
'@marcusrbrown/infra': patch
---

`infra cliproxy deploy --force-config` and `infra gateway deploy --force-recreate` without `--local` are now refused with a nonzero exit, and nothing is dispatched. Before, each dispatched a normal CI deploy and dropped the flag, so the server `config.yaml` was not overwritten and the containers were not force-recreated by the flag. Both work only with `--local`.
