---
'@marcusrbrown/infra': minor
---

The Discord MCP server starts without a `.env`. New `infra mcp-launch discord` (CLI-only, run by `opencode.jsonc`) reads a dedicated Discord MCP credential from the secret store with its own service token, then starts the container with only `DISCORD_TOKEN` and `DISCORD_GUILD_ID`. A missing, expired or revoked token, another vault's token, a sealed or unreachable store and an empty record each stop the launch with the next step on stderr and nothing on stdout.

`infra auth status-token issue|list|revoke` gain `--role mcp-discord` for that token (the `mcp-discord` token role, a read of one record, 90 days, not renewable, a file of its own); `issue` proves it by reading the record before it writes the file, and `auth revoke-all` ends it with every other accessor. `status-token list` rows (and `--json`) carry a `role`. `vault configure` applies the new policy and token role, and the manifest checks a service policy reads exactly the records that name it.

`gateway|umami|dashboard|broker logs` and `gateway backup|restore` take the host from the store (`config/hosts`, through the status token) when the shell has none; an env value still wins, and an explicit `--key` reads the environment only. `auth status-token issue|revoke` take a lock file beside the token file, so overlapping runs cannot leave a token live with no file; a busy or stale lock says how to proceed. An insecure-mode token file is recovered with `chmod 600` then `--replace`, and the launcher reports a missing `docker` on stderr. `vault inputs import` also reports any name in the `.env` the manifest does not account for. The `.env` deletion gate (`env-retirement.test.ts`) classifies every name and runs real entrypoints with a decoy `.env` and `.env.bak`.
