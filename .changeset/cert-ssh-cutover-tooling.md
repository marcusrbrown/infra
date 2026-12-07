---
'@marcusrbrown/infra': patch
---

`infra <app> deploy --local` signs an operator certificate and hands the deploy a temporary `ssh-agent` that holds only that certificate when the host's flag is on (all flags still ship off, so nothing changes until a host is cut over). If the certificate cannot be signed the run stops; it never falls back to a static key. `infra auth reads` now reports PARTIAL when a rotated audit file is missing from the weekly sequence. `infra auth status-token issue --help` no longer names an `mcp` consumer: `infra mcp` uses the default status token.
