---
'@marcusrbrown/infra': minor
---

Add `infra vault status`, `infra vault unseal` and `infra vault deploy` for the new OpenBao secret store. `vault status` reads the store's public HTTPS endpoint and reports whether it is reachable, sealed or unsealed, and whether its audit device can write; it needs no token and is available over `infra mcp`. `vault unseal` takes the unseal share at a hidden prompt (or on standard input when there is no terminal) and sends it over HTTPS only; it is not available over `infra mcp`. `vault deploy` triggers the Deploy Vault workflow, or with `--local` runs the deploy script with only the named deploy inputs and no `.env` file; it is not available over `infra mcp` either. `VAULT_HOST` overrides the default store name `vault.fro.bot`. The hidden prompt that `traces reader backend` uses now lives in a shared helper.
