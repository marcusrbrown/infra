---
'@marcusrbrown/infra': patch
---

`infra vpn deploy --force-server-key` without `--local` is now refused with a nonzero exit, and nothing is dispatched. Before, it dispatched a normal CI deploy and dropped the flag, so the server key was not rotated. To rotate it, run `infra vpn deploy --local --force-server-key`.
