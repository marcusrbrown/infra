---
'@marcusrbrown/infra': patch
---

Gateway: add the optional `FRO_BOT_PAT` input. `gateway deploy` writes it to the host, and `vault inputs` can set and recover it; unset or empty leaves runs without GitHub access.
