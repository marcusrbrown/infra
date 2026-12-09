---
'@marcusrbrown/infra': patch
---

The vault host uses certificate SSH. Two commands connect to it over SSH, and both now sign a short-lived operator certificate from the store instead of using a static key: `vault deploy --local` and `vault snapshot-token` (with or without `--address`). `vault status` is tokenless HTTPS and is unchanged, and the CLI has no `vault logs`. The Touch ID helper is never run under `bun test`.

Because the host refuses a certificate until it trusts the store's current CA, a replacement droplet in a restore and every host after a CA rotation need trust installed over the kit key first: `cert-cutover.ts install-trust --app vault --static` (operator script, not in the published CLI). See the Restore and CA rotation sections of `docs/runbooks/vault.md`.
