---
'@marcusrbrown/infra': patch
---

The vault host uses certificate SSH: its status, logs and `--local` deploy sign a short-lived certificate from the store instead of using a static key. The Touch ID helper is never run under `bun test`.
