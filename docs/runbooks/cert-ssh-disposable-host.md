# Certificate SSH: checks on a disposable host

These checks need a real sshd, so they run against a throwaway droplet. Never run them against a host that serves traffic: `apply` rewrites sshd's trust. `packages/cli/scripts/verify-cert-ssh.ts` runs them. Run it with `bun --env-file=/dev/null`, so the repo `.env` never loads.

## Before you start

- A disposable droplet (Ubuntu, the smallest size) that accepts a bootstrap SSH key you hold. Two accounts matter, and they can differ:
  - The **bootstrap user** (`--bootstrap-user B`) is the account your bootstrap key logs in as, to apply the trust. When B is `root` the script runs as is. When B is anything else (the VPN box refuses root and uses `ubuntu`), `apply` runs `sudo -n sh -s` and the `sshd -T` check runs through `sudo -n`, so B needs passwordless sudo. Default: the login user.
  - The **login user** (`--login-user U`) is the account the operator certificate logs in as: `root` by default, `ubuntu` for the `vpn` type. The store signs the operator certificate for principal `root` only, and the host maps it to U through U's principals file, so no store change is needed.
- A `known_hosts` file that holds only that droplet's host key. Make it from the console's reported key. Do not use `.github/known_hosts`.
- A signed-in session: `infra login` (operator tier) and a status token (`infra auth status-token issue`).
- `export H=<droplet ip>` `T=umami` (any host type: `gateway umami dashboard cliproxy vpn traces broker vault`), `KH=<known_hosts file>`, `ID=<bootstrap private key>`. Docker is not needed: sections that need it report a non-zero exit, and the checks look for the script's markers.

Every ssh call the driver makes passes `-F /dev/null` and `-o ControlMaster=no -o ControlPath=none`, the bootstrap `apply` included. `-F /dev/null` means your own `~/.ssh/config` is not read at all: no extra `IdentityFile` or `CertificateFile`, no `User`, so each check offers exactly the key it was given. Your own `~/.ssh/config` may say `ControlMaster auto`; without these options a check could ride a master that an earlier login opened with another key, and then the certificate under test would never be presented. If you see an `ssh/sign/...` request in the store's audit log but no certificate login in the host's sshd log, that is what happened. The driver also leaves no master behind. A stray master from a manual login is not touched: close it with `ssh -O exit` if you want it gone.

Every command below accepts `--plan`. It prints each local command and the text sent to the host, and runs nothing. Read it first.

```sh
V='bun --env-file=/dev/null packages/cli/scripts/verify-cert-ssh.ts'
```

## Phase 1: the store's CA

1. Save the store's CA public key: `curl -fsS https://<vault host>/v1/ssh/public_key > /tmp/store-ca.pub`.
2. Read the script: `$V render --host-type $T --ca-file /tmp/store-ca.pub`.
3. Apply it, twice (the second run must change nothing): `$V apply --host $H --host-type $T --ca-file /tmp/store-ca.pub --identity $ID --known-hosts $KH`.
4. Status tier (signs with your status token, no prompt): `$V status --host $H --host-type $T --known-hosts $KH`. Pass: the script's output comes back, and a different client command is ignored.
5. Operator tier (Touch ID once): `$V operator-forward --host $H --host-type $T --known-hosts $KH`. Pass: a forward to the host's sshd gets its banner. This is the certificate `traces open` uses.

## Phase 2: a certificate with no restrictions

This rotates the host's CA key in place, to a CA you hold.

1. `$V new-test-ca --dir /tmp/test-ca`
2. `$V apply --host $H --host-type $T --ca-file /tmp/test-ca/ca.pub --identity $ID --known-hosts $KH`
3. `$V restrictions --host $H --host-type $T --known-hosts $KH --identity $ID --ca-dir /tmp/test-ca`

Add `--bootstrap-user ubuntu` (and `--login-user ubuntu` for a non-root login) to `apply` and `restrictions` when the host refuses root. `status` and `operator-forward` use only the certificate, so they need `--login-user` and no bootstrap user.

Pass: the host runs only the status script for a certificate that grants everything, gives no pty, refuses stdio, TCP and Unix-socket forwards, and `sshd -T` reports `disableforwarding yes` for `infra-status`. Agent and X11 forwarding are shown as evidence; `DisableForwarding` is what ends them.

## What the script sends to the host

| Command | Remote text |
| --- | --- |
| `apply` | `sh -s` (`sudo -n sh -s` when the bootstrap user is not root), twice, with the script from `render` on stdin |
| `status` | `status`, then `id; echo SHOULD-NOT-RUN` |
| `operator-forward` | none: a forward to `127.0.0.1:22` |
| `restrictions` | `id; echo SHOULD-NOT-RUN`; none (pty, stdio forward, TCP and Unix-socket remote forwards); `status` with `-A -X`; as the bootstrap user, through `sudo -n` unless it is root: `sshd -T -C user=infra-status,host=localhost,addr=127.0.0.1` |

No check step deletes, moves or changes anything on the host. The `apply` script changes only the files it owns: `/etc/ssh/infra-ca.pub`, `/etc/ssh/infra-principals/`, `/etc/ssh/sshd_config.d/00-infra-ca-trust.conf`, `/usr/local/sbin/infra-status`, `/etc/sudoers.d/infra-status`, the `infra-status` account, the pending marker, and its own temporary directory. If `sshd -t`, the `sshd -T` check, an install step or the reload fails, it puts every file back and keeps the rejected copy as `<file>.rejected`. A failed reload also leaves `/etc/ssh/.infra-ca-trust.pending`, which makes the next run validate and reload even when every file already matches; the next run that reloads successfully removes it. The marker is the one extra file the script owns.

## Clean up

- Destroy the droplet.
- Delete the local temp files: `rm -rf /tmp/test-ca /tmp/store-ca.pub`. The script removes its own key directories when it ends.
