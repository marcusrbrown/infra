---
'@marcusrbrown/infra': patch
---

The gateway host uses certificate SSH. Every `gateway` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). `gateway status` uses a status certificate. `gateway logs`, `gateway backup` and `gateway restore` sign an operator certificate, and `gateway deploy --local` does too. If the certificate cannot be signed, the command stops.
