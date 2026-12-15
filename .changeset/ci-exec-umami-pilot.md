---
'@marcusrbrown/infra': patch
---

Add `infra ci exec --app <app> -- <command>`, the GitHub Actions side of the store: a deploy job logs in with its own GitHub ID token, reads the inputs the manifest declares for its app, masks every value and runs the deploy with exactly those names. CLI-only, never an MCP tool. `infra umami deploy` now dispatches the router with `-f app=umami`.
