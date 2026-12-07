---
'@marcusrbrown/infra': minor
---

The secret store is now backed up and monitored. `infra vault status` shows the age of the last Raft snapshot from the public freshness marker, also while the store is sealed, and exits 1 when it is stale (older than 36 hours), missing or unreadable; `--json` carries `snapshot`. The marker probe in `infra status` and the public status snapshot is on, so a `snapshot-freshness` observation joins the vault app. `infra vault snapshot-token` issues the snapshot-only token the host's Raft snapshot timer reads, installs it over SSH stdin as a root-owned 0600 file, proves it on the host, revokes the token it replaces once the install is confirmed, then runs one snapshot. It is CLI-only: it is not an MCP tool and `opencode.jsonc` denies it. The vault deploy installs the timer and its script, and the store deploy now stops the edge whenever its final state read fails or says uninitialised.
