---
'@marcusrbrown/infra': patch
---

`infra broker|cliproxy|dashboard|traces|vpn deploy` now dispatch the Deploy router with `-f app=<app>` (dashboard also forwards `--image-version` and `--digest` as the router's `version` and `digest`): those deploys read their inputs from the secret store in CI, like umami. `ci exec` hands the dashboard its release inputs and step-output file from the step. `cert-cutover` resolves a missing `--host` from the store (`config/hosts`, or `vpn/address` for the VPN box) through the operator session it already opens. The broker and cliproxy deploys accept `<APP>_SSH_KEY` as a key file for a CI run.
