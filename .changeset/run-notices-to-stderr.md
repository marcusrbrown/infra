---
'@marcusrbrown/infra': patch
---

`infra run provision:<app>` (and the root `bun run provision:<app>` wrappers) now print their own notices, such as the line naming the inputs read from the store, to stderr instead of stdout. The script's stdout is the only thing on stdout, so `bun run provision:agent -- --repo OWNER/REPO > handoff.json` writes a file that holds just the handoff manifest.
