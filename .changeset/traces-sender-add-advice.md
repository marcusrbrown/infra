---
'@marcusrbrown/infra': patch
---

`traces sender add` no longer tells you to revoke every other token in the group: it lists their fingerprints, says they stay valid, and asks you to revoke only the one the new token replaces.
