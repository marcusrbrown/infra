---
'@marcusrbrown/infra': patch
---

The traces host uses certificate SSH. Every `traces` command that connects to it over SSH now uses a short-lived certificate from the store, with no static-key fallback. `traces status` uses a status certificate. `traces logs`, `traces open`, `traces ingest`, `traces sender`, `traces reader`, `traces reader backend` and `traces deploy --local` sign an operator certificate. If the certificate cannot be signed, the command stops.
