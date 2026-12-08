---
'@marcusrbrown/infra': patch
---

`infra <app> deploy --local` runs on an operator certificate when the host's flag is on (all flags still ship off, so nothing changes until a host is cut over). The deploy signs the certificate, then every ssh and scp of the deploy runs with `-F /dev/null`, only the issued key and certificate, `IdentitiesOnly=yes`, `IdentityAgent=none` and the repo's pinned host keys; no agent and no `<APP>_SSH_KEY` or `SSH_AUTH_SOCK` is needed. If the certificate cannot be signed the run stops; it never falls back to a static key. `infra auth reads` now reports PARTIAL when a rotated audit file is missing from the weekly sequence, including when only the newest one is lost. `infra auth status-token issue --help` no longer names an `mcp` consumer: `infra mcp` uses the default status token.
