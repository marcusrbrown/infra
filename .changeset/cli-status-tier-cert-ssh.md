---
'@marcusrbrown/infra': minor
---

Status commands now run in the status tier. `infra status` no longer reads `CLIPROXY_MANAGEMENT_KEY`: the CLIProxyAPI management checks report `unknown` there and run in full through `infra cliproxy status`. `infra status` warns on stderr when the status token has 14 days or less left. The MCP server in `opencode.jsonc` launches with `bun --no-env-file`, so it never loads the repo-root `.env`; it runs the same code as the CLI, with the environment its launcher gives it, so a host whose certificate flag is off still uses its static key.

Every host also gets a certificate SSH path behind a per-host flag, which ships off for every host: status commands connect as the restricted `infra-status` account with a certificate signed by the status token and parse a fixed status script's output (one connection, `unknown` with remediation if the host refuses), and logs, backup, restore, `cliproxy open` and `login`, and the `traces` commands connect as the operator with a certificate signed after Touch ID, with no agent and a key that is removed when the command ends. Until a host's flag flips, it keeps its static-key path unchanged. `@marcusrbrown/infra-shared` gains `ssh-ca-trust` and `status-script` for Unit 9's per-host cutover.
