---
'@marcusrbrown/infra': minor
---

Add `infra auth status` (also an MCP tool): whether the operator session is active, expired, signed out or unknown, with no Touch ID and no network. It reads a new non-secret record, `~/.config/infra/operator-session.json`, that `infra login` writes. Commands that need the session now refuse an expired one before the Touch ID prompt.
