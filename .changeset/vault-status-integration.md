---
'@marcusrbrown/infra': minor
---

The secret store now appears in `infra status`, `infra status --json` and the public status snapshot as a `vault` app. Its reachability observation reads `sys/seal-status` over public HTTPS with no token: a reachable, unsealed store passes, and a sealed or uninitialised store fails with the reason `sealed` or `uninitialized`. The status history gains an `apps/vault.json` file; an artifact written before it reads as no samples. A probe of the snapshot freshness marker is built but off, so nothing is requested or reported for it yet: it is switched on when the snapshot timer and its Caddy route ship. The vault status code now shares one seal-status classifier between `vault status` and the status probe.
