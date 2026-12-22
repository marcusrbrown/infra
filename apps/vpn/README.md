# VPN

[![Deploy VPN](https://github.com/marcusrbrown/infra/actions/workflows/deploy-vpn.yaml/badge.svg)](https://github.com/marcusrbrown/infra/actions/workflows/deploy-vpn.yaml)

WireGuard egress box on AWS Lightsail (`eu-west-1`, Ireland). The first AWS-backed deployable in this repo.

Native `wg-quick@wg0` + systemd (no Docker). Provisioned via `@aws-sdk/client-lightsail`; deployed over SSH. The static IP is the durable client-facing endpoint. The peer roster is stored in the `VPN_PEERS` GitHub Environment secret and a local gitignored file `apps/vpn/config/peers.json`. Client `.conf` files are written to the gitignored `apps/vpn/clients/` directory.

## Deploy

Via the CLI (triggers GitHub Actions by default):

```bash
bunx @marcusrbrown/infra vpn deploy             # remote (GitHub Actions)
bunx @marcusrbrown/infra vpn deploy --local     # direct SSH (requires SSH_AUTH_SOCK)
bunx @marcusrbrown/infra vpn deploy --local --force-server-key  # rotate server key (invalidates all client configs)
```

Via the root wrapper (reads its inputs from the secret store):

```bash
bun run deploy:vpn
```

## Provisioning

One-time: creates the Lightsail instance, allocates a static IP, sets the exact firewall ruleset (SSH 22 + UDP 51820), installs WireGuard, and pins the IP host key. Refuses to re-run against an existing instance without `--force`.

**Prerequisites:**

- Dedicated least-privilege Lightsail IAM user created; `VPN_AWS_ACCESS_KEY_ID` + `VPN_AWS_SECRET_ACCESS_KEY` in the secret store (distinct from the gateway's `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, which are S3-scoped and lack Lightsail permissions)
- `wg-egress` Ed25519 keypair generated; `VPN_SSH_KEY` (private key) and `VPN_PUBLIC_KEY` (public key) in the secret store
- `vpn` GitHub Environment created with required reviewer + main-only branch policy

Use the root wrapper (reads its inputs from the secret store):

```bash
bun run provision:vpn
```

Provisioning prints the allocated static IP. Put it in the store as `VPN_HOST` (`bunx @marcusrbrown/infra vault inputs set VPN_HOST`) before the first deploy. After provisioning, commit the updated `.github/known_hosts`.

## Configuration

GitHub Environment: **`vpn`** (the approval gate and `VPN_PEERS`, the peer roster, which is not a store input).

### Required inputs

`VPN_SSH_KEY` and `VPN_HOST` live in the secret store only (`vpn/deploy`, `vpn/address`); a rotation writes the store.

| Secret        | Required | Description                                                                      |
| ------------- | -------- | -------------------------------------------------------------------------------- |
| `VPN_SSH_KEY` | ✓        | Ed25519 private key for the VPN box (`wg-egress` keypair)                        |
| `VPN_HOST`    | ✓        | Static IP of the Lightsail instance (printed by provisioning)                    |
| `VPN_PEERS`   | —        | Peer roster JSON. Auto-synced by `vpn client add/remove`. Empty roster is valid. |

AWS provisioning credentials (`VPN_AWS_ACCESS_KEY_ID`, `VPN_AWS_SECRET_ACCESS_KEY`, `VPN_PUBLIC_KEY`, optional `VPN_AWS_REGION`) are operator-local only — not in the `vpn` Environment and not used by deploy or status.

## Operations

Full deploy flow, provisioning, reprovision recovery, peer management, and anti-patterns: [`apps/vpn/AGENTS.md`](AGENTS.md).

Key operational notes:

- Never pass secret bytes via argv — config bytes go through SSH stdin only.
- Never skip `validateVpnHost` — it rejects `-`-prefixed values that SSH treats as flags.
- Never read the server private key to the local machine — deploy reads back only `server.pub`.
- Reprovision (fresh disk) destroys the server key — all clients fail handshake. See `apps/vpn/AGENTS.md` for recovery paths.
- AWS credentials are provisioning-only — deploy and status are SSH-only, no AWS API calls.

## CLI

```bash
bunx @marcusrbrown/infra vpn status                              # SSH, wg show wg0, interface state + server pubkey + peer count
bunx @marcusrbrown/infra vpn deploy                              # trigger GitHub Actions workflow
bunx @marcusrbrown/infra vpn logs [--tail N]                     # stream journalctl -u wg-quick@wg0
bunx @marcusrbrown/infra vpn client add <name>                   # generate keypair, assign tunnel IP, write client .conf, redeploy
bunx @marcusrbrown/infra vpn client list                         # list peers (name, tunnel IP, public key)
bunx @marcusrbrown/infra vpn client remove <name>                # remove peer, trigger redeploy
```

`vpn status` is MCP-exposed (read-only). All other vpn commands are CLI-only.
