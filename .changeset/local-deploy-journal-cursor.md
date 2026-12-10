---
'@marcusrbrown/infra': patch
---

A certificate `--local` deploy reads the host's sshd journal position before it deploys and prints it with the certificate serial, so `cert-cutover logins --after-cursor` can prove the deploy logged in with that certificate whatever the workstation clock says. If the position cannot be read, nothing is deployed.
