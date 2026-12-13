---
'@marcusrbrown/infra': patch
---

`infra status`, `vpn status` and `vpn logs` now take the VPN address from the store record `vpn/address`, not from `VPN_HOST` in the shell. Status reads it with the status token in the same bounded lookup as the other hosts (no prompt; a refused read reports `vpn-address-denied`, a slow `vpn/address` read `vpn-address-timeout` (a slow `config/hosts` read costs only the other hosts, `hosts-timeout`), an absent record `missing-config`), and the unified status TCP probe uses it too unless `VPN_PROBE_HOST` is set. `vpn logs` reads it in the operator session. Under GitHub Actions the injected `VPN_HOST` is still used and the store is not read; `--key` still names an env variable to use instead. This fixes every VPN row reporting `not_measured` / `missing-config` when the address is only in the store. The address is never printed.
