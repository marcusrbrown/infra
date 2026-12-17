---
'@marcusrbrown/infra': patch
---

Add `infra ssh <app> -- <command...>`: runs one raw command on an app host over a short-lived operator certificate from the store. One Touch ID covers the host lookup (`config/hosts`, or `vpn/address` for the VPN box) and the certificate; the pinned `known_hosts` file is the only host-key source, there is no static-key fallback, and the key and certificate are removed when the command ends. stdin, stdout and stderr stream through, a terminal is allocated only when stdin is one, and the exit code is the remote command's. CLI-only: it is not an MCP tool.
