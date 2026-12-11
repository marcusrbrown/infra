---
'@marcusrbrown/infra': patch
---

The broker host uses certificate SSH. `broker logs` and `broker deploy --local` now sign a short-lived operator certificate from the store, with no static-key fallback on a workstation (CI deploys keep their injected key). If the certificate cannot be signed, the command stops. `broker status` is unchanged: it checks `/healthz` over HTTPS and uses no SSH.
