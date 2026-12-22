---
'@marcusrbrown/infra': minor
---

`vault status` now shows how many systemd units have failed on the vault host, read from the public `/failed-units` file, and `--json` gains `failedUnits`. A count above 0, or a count that is stale, unreadable or missing, reports `DEGRADED` and exits 1. The count is missing until the vault host is deployed and its daily snapshot timer has run.
