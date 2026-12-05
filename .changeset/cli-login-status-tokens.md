---
'@marcusrbrown/infra': minor
---

New sign-in and token commands for the secret store. `infra login` confirms you are present (Touch ID), opens GitHub through Dex, takes the authenticator code at a hidden prompt, and keeps the operator session in the Keychain, where only the Touch ID helper can release it. `infra logout` revokes it and clears it. `infra auth revoke-all` ends every token in the store, yours last. `infra auth status-token issue | list | revoke` manages the read-only status tokens: a 90-day token that is not renewable and survives your logout, written to a 0600 file under `~/.config/infra/` and never printed. `infra auth reads <accessor>` lists what a token read from the audit log, and reports a search that cannot cover the token's whole life as partial. None of these commands is available over MCP. A later `vault configure` run now takes the operator session, so it no longer needs the root token.
