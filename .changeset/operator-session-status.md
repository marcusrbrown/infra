---
'@marcusrbrown/infra': minor
---

Add `infra auth status` (also an MCP tool): whether the operator session is active, expired, signed out or unknown, with no Touch ID and no network. It reads a new non-secret record, `~/.config/infra/operator-session.json`, that `infra login` and each session renewal write. The record is only a display aid: it can be wrong until the next command that uses the session, and it never affects whether a command runs.
