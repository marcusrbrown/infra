---
'@marcusrbrown/infra': patch
---

Status commands no longer read a broken stack as healthy. `gateway status`, `umami status`, `dashboard status` and `traces status` name an expected compose service that is stopped or was never created (state `missing`), report the deployment as degraded and exit nonzero. `gateway status` also fails when a service is `unhealthy` or `starting`, as the other three already did, and its status line says which problem each service has. `infra status` fails the matching container observation. The gateway's `caddy` is required only when the gateway publishes the operator port; otherwise its absence is noted (`optionalAbsent` in `gateway status --json`).
