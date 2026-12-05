# Vault

[![Deploy Vault](https://github.com/marcusrbrown/infra/actions/workflows/deploy-vault.yaml/badge.svg)](https://github.com/marcusrbrown/infra/actions/workflows/deploy-vault.yaml)

The secret store at [vault.fro.bot](https://vault.fro.bot).

Docker Compose stack (OpenBao, Dex and Caddy) on its own DigitalOcean droplet, with one attached volume for the service data. OpenBao holds the secrets. Dex federates GitHub sign-in. Caddy terminates TLS and serves `/dex/*` and `/v1/*` only. This package covers the droplet, the stack, the deploy and the `vault` commands; the plan is `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md`.

## Provisioning

One-time. Creates the droplet, the volume and a cloud firewall that admits SSH only, pins the host keys, hardens the host, starts OpenBao and Dex, runs `bao operator init` over loopback SSH, prints the unseal share and the root token once to your terminal, then opens 443 and starts Caddy. If the init is not exactly as expected, 443 stays closed and the answer is to rebuild the droplet.

```bash
bun run provision:vault
```

Use the root wrapper (it loads the repo-root `.env`). Create the DNS A record for `VAULT_HOST` before the run. After provisioning, commit the updated `.github/known_hosts` and copy it byte-identical to `packages/cli/src/resources/known_hosts`.

## Deploy

Writes the stack files and `.env` over SSH, starts OpenBao and Dex, starts Caddy only when the store is initialised, and checks that the public route answers as OpenBao. It never initialises the store and never needs the root token. A restart of OpenBao leaves the store sealed; unseal it with `vault unseal`.

```bash
bunx @marcusrbrown/infra vault deploy           # remote (GitHub Actions)
bunx @marcusrbrown/infra vault deploy --local   # direct SSH
bun run deploy:vault                            # root wrapper (loads the repo-root .env)
```

## Commands

```bash
bunx @marcusrbrown/infra vault status   # reachable, sealed or unsealed, audit writable (no token)
bunx @marcusrbrown/infra vault unseal   # share at a hidden prompt, sent over HTTPS only
# vault configure runs from a marcusrbrown/infra checkout only (the published package does not ship apps/vault):
bun packages/cli/src/cli.ts vault configure --root           # first run: apply config/, enrol TOTP (root token stays valid); needs VAULT_OIDC_CLIENT_SECRET
bun packages/cli/src/cli.ts vault configure                  # later runs: the operator session (infra login); no secret needed unless the OIDC config drifted
bun packages/cli/src/cli.ts vault configure --revoke-root    # once `infra login` works with the TOTP code: revoke the root token
bun packages/cli/src/cli.ts vault configure --root --reenrol # the seed never arrived: destroy it and make a new one
```

## Configuration

GitHub Environment: **`vault`**

| Name                             | Kind   | Description                                         |
| -------------------------------- | ------ | --------------------------------------------------- |
| `VAULT_SSH_KEY`                  | secret | Ed25519 private key for the droplet                 |
| `VAULT_HOST`                     | secret | DNS name of the store, `vault.fro.bot`              |
| `VAULT_DEX_GITHUB_CLIENT_ID`     | secret | Client ID of the GitHub OAuth app Dex signs in with |
| `VAULT_DEX_GITHUB_CLIENT_SECRET` | secret | Client secret of that app                           |
| `VAULT_OIDC_CLIENT_SECRET`       | secret | The secret OpenBao presents to Dex                  |

Repository secret: `DIGITALOCEAN_ACCESS_TOKEN` (used by the provision script only).

## Operations

Stack layout, the 443 gate, provisioning and deploy internals, and anti-patterns: [`apps/vault/AGENTS.md`](AGENTS.md).
