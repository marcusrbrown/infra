---
'@marcusrbrown/infra': patch
---

The dashboard host uses certificate SSH. Every `dashboard` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). `dashboard status` uses a status certificate. `dashboard logs` and `dashboard deploy --local` sign an operator certificate. If the certificate cannot be signed, the command stops.
