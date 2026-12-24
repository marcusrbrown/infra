import type {goke} from 'goke'
import {createMcpAction} from '@goke/mcp'

/**
 * Commands intentionally excluded from MCP exposure (not in MCP_ALLOWLIST):
 *
 * Infrastructure / deferred deploy-trigger work or not MCP-suitable:
 * - `gateway deploy`   — remote workflow dispatch only (deploy-trigger capability); permanently CLI-only — #292 decision record
 * - `cliproxy deploy`  — remote workflow dispatch only (deploy-trigger capability); permanently CLI-only — #292 decision record
 * - `keeweb deploy`    — remote workflow dispatch only (deploy-trigger capability); permanently CLI-only — #292 decision record (nginx step remains approval-gated)
 * - `cliproxy login`   — interactive (OAuth callback URL paste, requires TTY)
 * - `cliproxy open`    — interactive (SSH TUI session, requires TTY)
 * - `cliproxy setup`   — interactive (@clack/prompts wizard, requires TTY)
 * - `gateway restore`  — destructive policy (replaces mitmproxy CA on live gateway; permanently excluded — #292 decision record, docs/brainstorms/2026-08-29-mcp-approval-gating-v2-requirements.md)
 * - `keeweb open`      — host-machine side effect (spawns local browser, requires user intent)
 *
 * Intentionally CLI-only (mutating or sensitive):
 * - `gateway logs`     — sensitive: streams logs that may emit secrets or user data; CLI-only
 * - `umami deploy`     — intentionally CLI-only: mutates live deployment and requires environment approval
 * - `umami logs`       — intentionally CLI-only: streams logs that may emit sensitive data (DB passwords, app secrets)
 * - `dashboard deploy` — intentionally CLI-only: mutates live deployment and requires environment approval
 * - `dashboard logs`   — intentionally CLI-only: streams logs that may emit sensitive data (DB passwords, app secrets)
 *
 * Source-gated sensitive commands (security — CLI-only, never MCP-exposed):
 * - `gateway backup`       — secret-bearing: writes CA private key material to a tarball; CLI-only
 * - `cliproxy keys list`   — secret-disclosing: prints live bearer tokens in plaintext; CLI-only
 * - `cliproxy keys add`    — mutating: creates live bearer tokens on the proxy; CLI-only
 * - `cliproxy keys remove` — mutating: revokes live bearer tokens on the proxy; CLI-only
 * - `cliproxy config get`  — secret-disclosing: dumps management config incl. management key; CLI-only
 * - `cliproxy config set`  — mutating: overwrites CLIProxyAPI runtime config; CLI-only
 * - `cliproxy reset-quota` — mutating: resets quota for a live auth record; CLI-only
 * - `vpn deploy`           — mutating: deploys WireGuard config to live VPN box; CLI-only
 * - `vpn logs`             — sensitive: streams journalctl logs that may reveal peer IPs/traffic; CLI-only
 * - `vpn client add`       — mutating: generates keypair + appends peer + syncs roster; requires explicit `vpn deploy`; CLI-only
 * - `vpn client list`      — sensitive: lists peer public keys and tunnel IPs; CLI-only
 * - `vpn client remove`    — mutating: removes peer + syncs roster; requires explicit `vpn deploy` to revoke access; CLI-only
 * - `broker deploy`         — mutating: deploys the credential broker to a live droplet; CLI-only
 * - `broker logs`           — sensitive: streams logs that may reveal run identities and minted key prefixes; CLI-only
 * - `cliproxy monitor`      — mutating: reconciles GitHub issue and Discord alert state; CLI-only
 * - `ssh`                  — arbitrary commands as root on an app host over an operator certificate; CLI-only
 * - `traces deploy`         — mutating: deploys the trace collection stack to a live droplet; CLI-only
 * - `traces logs`           — sensitive: streams service logs that can quote trace content and sender identities; CLI-only
 * - `traces open`           — sensitive: opens an SSH tunnel to Langfuse and Grafana, which hold full trace content; CLI-only
 * - `traces close`          — mutating: ends the operator's background tunnel; CLI-only
 * - `traces ingest hold`    — mutating: closes the public ingest route on the live host; CLI-only
 * - `traces ingest open`    — mutating: reopens the public ingest route; CLI-only
 * - `traces ingest status`  — sensitive: reads the host's ingest state and health verdict over SSH; CLI-only
 * - `traces sender add`     — mutating, secret-bearing: mints a live sender token and hands it over once; CLI-only
 * - `traces sender list`    — sensitive: lists sender groups, token fingerprints and creation dates; CLI-only
 * - `traces sender revoke`  — mutating: revokes live sender tokens; CLI-only
 * - `traces reader add`     — mutating, secret-bearing: mints a live reader token with full read access to trace content; CLI-only
 * - `traces reader list`    — sensitive: lists reader consumers, token fingerprints and creation dates; CLI-only
 * - `traces reader revoke`  — mutating: revokes live reader tokens, or all of them (the reader kill switch); CLI-only
 * - `traces reader backend langfuse` — mutating, secret-bearing: installs the Langfuse Viewer key the gate reads with; CLI-only
 * - `traces reader backend grafana`  — mutating, secret-bearing: creates and rotates the Grafana service-account token; CLI-only
 * - `traces reader backend status`   — sensitive: reads credential state over SSH; CLI-only
 * - `vault deploy`           — mutating: deploys the secret store stack to a live droplet; CLI-only
 * - `vault unseal`           — secret-bearing: takes the store's unseal share at a hidden prompt; CLI-only
 * - `vault configure`        — secret-bearing: takes the init root token at a hidden prompt, shows the operator's TOTP seed once, writes the store's auth and policies, and (with `--revoke-root`) revokes the root token; CLI-only
 * - `vault snapshot-token`   — secret-bearing: issues the host's snapshot token, installs it on the vault host over SSH stdin, revokes the one it replaces and runs one snapshot; CLI-only
 * - `vault inputs import`   — secret-bearing: reads the repo .env by name and writes the manifest's inputs to the store, create-only; CLI-only
 * - `vault inputs recover`  — secret-bearing: reads the deploy hosts over a read-only operator-certificate SSH session and the GitHub variables, and writes the inputs it finds to the store, create-only; CLI-only
 * - `vault inputs set`      — secret-bearing: takes one input at a hidden prompt and writes it to the store, version-checked; CLI-only
 * - `vault inputs unset`    — mutating: removes the named inputs' fields from the store, version-checked; CLI-only
 * - `vault inputs status`   — sensitive: reads every manifest record through the operator session to report coverage by name; CLI-only
 * - `mcp-launch`            — secret-bearing: reads the Discord MCP credential with its own service token and starts the container; run by OpenCode as the discord server's command, never an MCP tool; CLI-only
 * - `run`                    — secret-bearing and mutating: starts an app's provision script with the inputs the store holds for it (the vault's from the offline kit); CLI-only
 * - `ci exec`                — secret-bearing and mutating: runs an app's deploy command in GitHub Actions with the inputs its CI role reads from the store; Actions-only, CLI-only
 * - `login`                  — secret-bearing: Touch ID, GitHub sign-in and the phone TOTP code, then stores the operator session; an agent must never start it; CLI-only
 * - `logout`                 — mutating: revokes the operator session token and clears the Keychain item; CLI-only
 * - `auth revoke-all`        — mutating: revokes every token in the store, the operator's own last; CLI-only
 * - `auth status-token issue`  — mutating, secret-bearing: mints a 90-day read-only token and writes it to a 0600 file; CLI-only
 * - `auth status-token list`   — sensitive: lists status token accessors, consumers and expiries; CLI-only
 * - `auth status-token revoke` — mutating: revokes a status token by accessor; CLI-only
 * - `auth reads`             — sensitive: reports which paths a token read, from the audit log; CLI-only
 *   (`auth status` is the one `auth` command that IS exposed: it reads only the non-secret local session record, with no
 *   Touch ID, network or store request)
 * - `agent plugin systematic` — mutating: writes FRO_BOT_SYSTEMATIC_CONFIG repository variables across repositories from operator-local config; CLI-only
 *
 * A defense-in-depth backstop also denies these in opencode.jsonc `permission`
 * so that even if MCP_ALLOWLIST were mistakenly re-expanded, opencode's native
 * tool permission check would block execution. Both layers are enforced by
 * the `gates every sensitive infra MCP tool` test in conventions.test.ts.
 */
export const MCP_ALLOWLIST: ReadonlySet<string> = new Set([
  'gateway status',
  'cliproxy status',
  'cliproxy models',
  'keeweb status',
  'umami status',
  'dashboard status',
  'vpn status',
  'broker status',
  'traces status',
  'vault status',
  'auth status',
  'status',
])

export function registerMcp(cli: ReturnType<typeof goke>): void {
  cli.command('mcp', 'Start a stdio MCP server exposing all CLI commands as tools for coding agents').action(
    createMcpAction({
      cli,
      commandFilter: name => MCP_ALLOWLIST.has(name),
    }),
  )
}
