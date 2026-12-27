---
'@marcusrbrown/infra': patch
---

`infra agent storage teardown` runs the provisioner with the Bun that runs the CLI, not the first `bun` on `PATH`, which can be a different version.
