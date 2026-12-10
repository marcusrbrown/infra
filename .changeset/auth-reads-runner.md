---
'@marcusrbrown/infra': patch
---

`infra auth reads <accessor>` now runs. It always refused before, because its remote runner was never wired. The runner opens an operator-certificate SSH session to the vault host (`VAULT_HOST`, default `vault.fro.bot`), runs the read-only audit search with the accessor hash on stdin (never in argv), and removes the key afterwards. It signs through the same operator session the command already opened, so the whole command asks for Touch ID once. There is no static-key fallback: with the vault host's certificate flag off, the command refuses before it asks for Touch ID, and the message says so. An SSH failure now shows its stderr in the error.
