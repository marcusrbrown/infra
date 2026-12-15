---
'@marcusrbrown/infra': patch
---

`vault configure` says what happened when an operator run applied everything and only the root-only GitHub Actions mount is left: the configuration was applied, and the mount needs `vault configure --root`. It still exits 1; every other failure keeps its message.
