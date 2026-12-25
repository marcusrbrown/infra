---
'@marcusrbrown/infra': patch
---

Closing the terminal while an `infra` command is connected over SSH now removes the command's temporary key and certificate, as Ctrl-C already did.
