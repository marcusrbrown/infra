---
'@marcusrbrown/infra': patch
---

The vpn host uses certificate SSH. Every `vpn` command that connects to it over SSH now uses a short-lived certificate from the store as `ubuntu`, with no static-key fallback on a workstation (CI deploys keep their injected key). `vpn status` uses a status certificate. `vpn logs` and `vpn deploy --local` sign an operator certificate; `vpn logs` used to build its own static `ssh` command and now goes through the same certificate path as every other host's logs. If the certificate cannot be signed, those commands stop. `vpn client add|list|remove` touch no host and are unchanged.
