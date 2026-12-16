---
'@marcusrbrown/infra': patch
---

`infra gateway deploy` now dispatches the Deploy router with `-f app=gateway`: the gateway deploy reads its inputs from the secret store in CI, like the six other store-fed apps. The gateway deploy accepts `GATEWAY_SSH_KEY` as a key file for a CI run that has no `CI` variable. The `rotate-deploy-key` closing line names the kit key only for the vault host.
