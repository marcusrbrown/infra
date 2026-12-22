# VPN Egress Box

The VPN box is a WireGuard egress box on AWS Lightsail (`eu-west-1`, Ireland), managed as a first-class deployable in this repo. This runbook covers operator bootstrap, reprovision recovery, client onboarding, and old-EC2 teardown. For the deploy flow and anti-patterns, see [`apps/vpn/AGENTS.md`](../../apps/vpn/AGENTS.md).

---

## Why Ireland (`eu-west-1`)

Ireland is the closest AWS region that provides a non-georestricted egress point for the operator's use cases. It is the lowest-latency option that satisfies the operator's routing requirements without relying on a US-based exit. The region choice is durable: the static IP is the client-facing endpoint, and changing regions requires reprovisioning (new static IP, new client configs). Lightsail Ireland is also the cheapest reliable option (~$5/mo flat rate for the smallest IPv4 bundle).

---

## Prerequisites

Before running provisioning:

1. **Create a dedicated least-privilege Lightsail IAM user** in the AWS console. Attach a policy granting only the Lightsail actions needed for provisioning (instance create/get, static IP allocate/attach/get, firewall set, key pair import, blueprint/bundle list). This user is separate from the gateway's S3 keys. Lightsail IAM is action-scoped — many actions require `Resource: *`; scope by action, not ARN.

2. **Generate the `wg-egress` Ed25519 keypair** locally:

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/wg-egress -C wg-egress -N ''
   ```

   The public key (`~/.ssh/wg-egress.pub`) is imported into Lightsail by the provisioner. The private key is `VPN_SSH_KEY`.

3. **Create the `vpn` GitHub Environment** in the repo settings with:
   - Required reviewer set
   - Main-only branch policy (deployment branches: `main` only)

   Pre-create before merging the VPN feature branch — GitHub auto-creates environments ungated on first workflow reference.

4. **Put the provisioning inputs in the secret store** (`infra vault inputs set <NAME>`, at a hidden prompt; the private key with `--stdin`): `VPN_AWS_ACCESS_KEY_ID`, `VPN_AWS_SECRET_ACCESS_KEY`, `VPN_SSH_KEY` (`~/.ssh/wg-egress`), `VPN_PUBLIC_KEY` (`~/.ssh/wg-egress.pub`) and, optionally, `VPN_AWS_REGION` (default `eu-west-1`).

   ```bash
   bunx @marcusrbrown/infra vault inputs set VPN_SSH_KEY --stdin < ~/.ssh/wg-egress
   ```

   `VPN_AWS_*` credentials are provisioning-only and distinct from the gateway's `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` (S3-scoped).

---

## Operator Bootstrap

The `VPN_HOST` cycle: the static IP is unknown until provisioning runs. Follow this sequence exactly.

### Step 1: Provision the box

```bash
bun run provision:vpn
```

The script:
- Imports the `wg-egress` Ed25519 public key into Lightsail
- Resolves the current Ubuntu LTS blueprint and smallest IPv4 bundle live
- Creates the instance in `eu-west-1a`
- Allocates + attaches the `wg-egress-ip` static IP
- Sets the exact firewall: SSH 22 (tcp) + UDP 51820 (udp) — closes Lightsail's default 80/443
- Waits for SSH
- Installs WireGuard (`apt-get install -y wireguard`)
- Pins the IP host key into `.github/known_hosts`
- **Prints the allocated static IP**

### Step 2: Seed `VPN_HOST`

Take the printed static IP and put it in the store. The deploy reads it from `vpn/address`:

```bash
bunx @marcusrbrown/infra vault inputs set VPN_HOST
```

### Step 3: Commit `.github/known_hosts`

```bash
git add .github/known_hosts
git commit -m "chore: pin VPN box IP host key"
git push
```

### Step 4: First deploy

```bash
bunx @marcusrbrown/infra vpn deploy
```

Approve the `vpn` environment gate in the GitHub Actions UI. The first deploy:
- Generates the server keypair on the box (atomic, `0600`)
- Renders and writes `/etc/wireguard/wg0.conf` server-side
- Enables and starts `wg-quick@wg0`
- Health-gates on `wg show wg0`

### Step 5: Verify

```bash
bunx @marcusrbrown/infra vpn status
```

Confirm the interface is up and the server public key is displayed.

---

## Client Onboarding

Add a new WireGuard peer:

```bash
bunx @marcusrbrown/infra vpn client add <name>
```

This:
1. Generates a client keypair locally
2. Assigns the next available tunnel IP (`10.8.0.N/32`, sequential from `.2`)
3. Appends the client public key + tunnel IP to the local `apps/vpn/config/peers.json` (gitignored)
4. Syncs the updated roster to the `VPN_PEERS` GitHub Environment secret via `gh secret set VPN_PEERS --env vpn`
5. Writes the client `.conf` (with client private key) to `apps/vpn/clients/<name>.conf`

If the `gh` sync fails (missing binary, auth, or network), the command still succeeds and prints a warning with the exact remediation command:

```bash
gh secret set VPN_PEERS --env vpn --repo marcusrbrown/infra < apps/vpn/config/peers.json
```

**Stale-secret hazard:** if the sync fails and CI runs a deploy before the secret is re-synced, the stale roster in `VPN_PEERS` is applied to the box. The wipe guard (see below) blocks an empty-roster deploy, but a stale non-empty roster deploys silently. Re-sync with the command above.

The client `.conf` path is printed. Distribute it to the peer device securely (never via unencrypted channels). The `apps/vpn/clients/` directory is gitignored — client private keys never enter the repo.

To list current peers:

```bash
bunx @marcusrbrown/infra vpn client list
```

To remove a peer:

```bash
bunx @marcusrbrown/infra vpn client remove <name>
```

The peer is removed from the local `peers.json` and the `VPN_PEERS` secret is synced. Run `vpn deploy` explicitly to revoke the peer on the box. The client config on the peer device becomes invalid after the next deploy completes.

---

## Wipe Guard

The deploy includes a wipe guard that prevents silently disconnecting all clients when the incoming peer roster is empty. If `VPN_PEERS` is unset or empty in CI and the live box has peers, the deploy aborts with:

```
Wipe guard: the incoming roster is empty (0 peers) but the live box has N peer(s).
Deploying an empty roster would disconnect all clients.
To fix: re-sync the roster secret with:
  gh secret set VPN_PEERS --env vpn --repo marcusrbrown/infra < apps/vpn/config/peers.json
To intentionally remove all peers, set VPN_ALLOW_EMPTY_ROSTER=1.
```

**What it protects against:** an empty or missing `VPN_PEERS` secret in CI would deploy a 0-peer config to a box with live peers, silently disconnecting every client. The health gate would pass (expected 0 == actual 0), making the failure invisible.

**When to override:** set `VPN_ALLOW_EMPTY_ROSTER=1` in the deploy environment only when intentionally removing all peers. First-boot bootstrap (live=0, incoming=0) proceeds normally without the override.

**Remediation for a blocked deploy:**

```bash
# Re-sync the local roster to the VPN_PEERS secret:
gh secret set VPN_PEERS --env vpn --repo marcusrbrown/infra < apps/vpn/config/peers.json
# Then re-trigger the deploy.
```

---

## Box Unreachable: Memory Pressure

The box is a Lightsail nano (~412 MB RAM). Under memory pressure `systemd-networkd` can lose the interface and the box stays off the network while still "running".

**Recognise it:**

1. From outside, before touching anything:
   - `vpn status` and `vpn deploy` fail with SSH connect timeouts, while the Lightsail console shows the instance as running and the static IP still attached.
   - The half-hourly status snapshot connects to the box's SSH port (see [Reachability probe](#reachability-probe)). A box that has lost its network shows as **Failing: Reachability** (`reason: timeout`) on the public status page within about an hour.
   - A later deploy can wait at its `vpn` approval gate and never run. The page still shows the newest deployment that finished (for example "Last deploy failed", with "A newer deployment is waiting at the approval gate"), so the failure behind the gate stays visible.
   - An SSH-timeout deploy failure or report for this box warrants a Lightsail console check the same day.
2. Reboot the instance from the Lightsail console. The provisioning credentials hold a minimal action set (see the [IAM note](../../apps/vpn/AGENTS.md#iam-note)): in the 2026-11 operator session a reboot attempted with them was denied and they could not read instance metrics or state. The provisioning credentials deliberately cannot reboot, because Lightsail IAM is account-wide (`lightsail:RebootInstance` would cover every instance in the account), so recovery is a console reboot, which the reachability probe gets you to sooner. The cause can be confirmed only after the reboot.
3. SSH in and check the previous boot:

   ```bash
   journalctl -b -1 | grep -E 'Under memory pressure|Could not set route|ens5: Failed|Out of memory'
   ```

   "Under memory pressure" followed by `ens5: Could not set route: Connection timed out` and `ens5: Failed` is this failure. `journalctl -b -1 -k | grep -i 'killed process'` shows the OOM kills.

**Recover:** the reboot restores networking. Run `vpn deploy` — it masks `fwupd-refresh.timer`/`fwupd.service` and creates a 1 GiB swap file if no swap is active, so the trigger does not return. Do not run `vpn deploy --local` while a CI VPN deploy is running: the two are not serialized.

Verify over SSH after the first deploy on a rebooted or new box:

- `swapon --show` lists active swap.
- If the deploy created `/swapfile`, `grep swapfile /etc/fstab` shows its line. Activation is not persistence. When other swap was already active the deploy creates no `/swapfile`.
- `systemctl is-enabled fwupd-refresh.timer` prints `masked`. In the 2026-11 session the timer read `failed` (`Unit to trigger vanished`) after masking and had no next run; that state is expected.

**A hardening failure stops the deploy.** It shows in one of two ways:

- An inconclusive probe throws an error beginning `Memory hardening:` that carries the probe command, its output and stderr. A mask result other than the expected one throws `Memory hardening: masking fwupd was not confirmed`.
- A failed mask or swap command prints `FAILED: <step>` with that step's output and stderr, then throws `Command failed with exit code <n>: <command>`.

Either way the deploy stops before any WireGuard change, including a deploy that only removes a peer. There is no override. Fix the box state the output describes, then run `vpn deploy` again.

**Cause and fix (2026-11-12):** the stock daily `fwupd-refresh` job pushed the box into memory pressure; the kernel had OOM-killed `fwupd` repeatedly before that. The deploy now runs a memory-hardening step on every run (see [`apps/vpn/AGENTS.md`](../../apps/vpn/AGENTS.md#memory-hardening)). If the box goes unreachable again with those in place, something else is consuming memory — check `journalctl -b -1 -k` for the process the OOM killer named.

---

## Reachability probe

The status snapshot (`.github/workflows/status-snapshot.yaml`, minutes 11 and 41) opens a TCP connection to port 22 of the box and closes it at once. It sends nothing, reads nothing and does no SSH handshake. It shows the box is on the network and sshd is listening; it does **not** show that WireGuard works. The address comes from the repository secret `VPN_PROBE_HOST` (the same value as `VPN_HOST`), which only the snapshot step reads. Set it, and set it again after a reprovision changes the static IP:

```bash
gh secret set VPN_PROBE_HOST --repo marcusrbrown/infra
```

| Public page | Meaning | What to do |
| --- | --- | --- |
| Failing: Reachability, `reason: timeout` or `unreachable` | The box did not answer from GitHub's runners (the probe retried once). That is a reachability problem from the runners, not proof of a host outage. | Confirm before rebooting (see below). If confirmed, treat it as the [memory-pressure outage](#box-unreachable-memory-pressure): reboot from the console, then `vpn deploy`. |
| Failing: Reachability, `reason: refused` | The box answered but nothing listens on port 22. | The box is up with sshd down or the firewall changed. Check the console and the Lightsail firewall rules (SSH 22 must be open). |
| Unknown: Reachability, `reason: dns` or `error` | The check could not decide. | Usually a runner-side problem. If it persists for several samples, treat as above. |
| Unknown: Reachability, `reason: invalid-config` | `VPN_PROBE_HOST` is set but is not a bare hostname or IPv4 address (no port, no scheme). | Set it again. |
| Not measured, `reason: missing-config` | `VPN_PROBE_HOST` is not set. This is not a failure. | Set the secret. |

Before rebooting, confirm the box is down from another network: run `nc -vz -w 5 <host> 22` from the workstation, run `vpn status`, or check the instance in the Lightsail console. Two failed samples in a row are not independent confirmation, because both come from the same runners and a path problem can fail them both. Alerting beyond this page and the daily report is not in place.

## Reprovision Recovery

Reprovisioning creates a fresh disk, which destroys the server private key at `/etc/wireguard/server.key`. The static IP is re-attached (endpoint unchanged), but all clients fail the cryptographic handshake — a silent break. `vpn status` surfaces the server public key so a key mismatch is diagnosable (the new public key differs from what clients have).

### Option A: Backup/restore for continuity

The WireGuard server private key was backed up on 2026-12-11, before the certificate cutover's step 5, and is kept in the operator's password manager. The server public key it matches is `5iUG73a6g0YxycgPJnNmWBU8BIZViEyM1ouq6kqfjh0=`. Check a backup before relying on it: `wg pubkey < <backup file>` must print that value, and `vpn status` shows the same server public key while the box still runs it. The key changes only with `vpn deploy --local --force-server-key`, so the backup stays good until then.

After a `--force-server-key` rotation, take a new backup over an operator certificate and move it to the password manager:

```bash
(umask 077; I ssh vpn -- 'sudo cat /etc/wireguard/server.key' < /dev/null > <backup file>)
wg pubkey < <backup file>   # must print the server public key `vpn status` shows
```

`< /dev/null` matters: with a terminal on stdin the command allocates a tty, which adds carriage returns to the output. Lightsail browser SSH does not work: it logs in with certificates from Lightsail's CA, and the box trusts only the infra CA. With no backup, use Option B.

Restore the backup on the replacement in step 5 of [the certificate recovery below](#certificate-ssh-on-the-replacement-box), after the first deploy and before step 8 retires the replacement's fresh bootstrap key (`$BOOT/wg-egress`, made in that section's step 1). That is the only window in which a login with a workstation-held key reaches the new box. Run it from the repository root, so the pinned host key is the one checked:

```bash
VPN_SSH() { ssh -i "$BOOT/wg-egress" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=.github/known_hosts ubuntu@<VPN_HOST> "$@"; }
# Restore the server key
VPN_SSH 'sudo sh -c "cat > /etc/wireguard/server.key && chmod 600 /etc/wireguard/server.key"' < <backup file>
# Regenerate server.pub from the restored key
VPN_SSH 'sudo sh -c "wg pubkey < /etc/wireguard/server.key > /etc/wireguard/server.pub"'
```

The running interface still uses the key in `wg0.conf`, which the deploy renders box-side from `server.key`. Rerun the CI deploy without `--force-server-key` (`I vpn deploy`, approve the gate): it keeps the restored `server.key`, keeps the roster, and renders `wg0.conf` from the restored key. Then check the running interface, still before step 8:

```bash
VPN_SSH 'sudo wg show wg0 public-key'   # must print 5iUG73a6g0YxycgPJnNmWBU8BIZViEyM1ouq6kqfjh0=
```

Once step 9 of the recovery is done, `vpn status` shows the same server public key. Existing client configs continue to work.

### Option B: Regenerate and reissue

Let the new box generate a fresh server key on its first deploy. After step 7 of [the certificate recovery below](#certificate-ssh-on-the-replacement-box), put the new public key in the store, since `vpn client add` builds each client config from `VPN_SERVER_PUBKEY`. Then reissue every client config and deploy:

```bash
I vpn status                          # shows the new server public key
I vault inputs set VPN_SERVER_PUBKEY  # paste it at the hidden prompt
# For each peer:
I vpn client remove <name>
I vpn client add <name>
I vpn deploy                          # approve the gate
```

Distribute the new client configs to each peer device. The old configs are permanently invalid.

### Certificate SSH on the replacement box

The VPN host's certificate flag is on (`vpn: true` in `packages/cli/src/lib/cert-hosts.ts`). A fresh disk trusts no CA, and a deploy's reconcile leaves a host that does not trust the CA alone, so `vpn status`, `vpn logs` and `vpn deploy --local` all fail on the replacement until trust is installed. Cutover step 5 also retired every workstation static key, so nothing on the workstation reaches the new box. Give it a fresh bootstrap key, install trust through that key, then rotate the key away. This is the Lightsail form of the replacement-droplet recovery in [cert-ssh-cutover.md](cert-ssh-cutover.md#a-host-that-does-not-trust-the-current-ca).

Run every command from the repository root. `C` and `I` are the shell functions defined in [cert-ssh-cutover.md](cert-ssh-cutover.md#the-tool). The store must be unsealed (`I vault status`), and you need a session (`I login`) and a status token (`I auth status-token issue`). The commands below read the box's address from `vpn/address`; the shell steps also need it, so run `export VPN_HOST=<the retained static IP>` in this shell. Use the checkout CLI (`I`, that is `bun packages/cli/src/cli.ts`), never `bunx @marcusrbrown/infra`, until the next release: only the checkout reads the `known_hosts` that provisioning updates.

1. **Make a fresh key.** Never reuse the retired `VPN_SSH_KEY`:

   ```bash
   BOOT=$(mktemp -d) && ssh-keygen -t ed25519 -f "$BOOT/wg-egress" -C wg-egress -N ''
   ```

2. **Set the provisioning inputs** in the store. Provisioning logs in with `VPN_SSH_KEY` to install WireGuard, and the CI deploy reads the same record:

   ```bash
   I vault inputs set VPN_SSH_KEY --stdin < "$BOOT/wg-egress"
   printf '%s' "$(cat "$BOOT/wg-egress.pub")" | I vault inputs set VPN_PUBLIC_KEY --stdin
   ```

3. **Delete the old Lightsail key pair first.** `provision:vpn` imports `VPN_PUBLIC_KEY` as a key pair with the fixed name `wg-egress-key`, skips the import when that name already exists (`already exists — skipping import`), and creates the instance with the pair by name. The retired key's pair still holds the name, so without this the replacement boots with the retired key and `VPN_SSH_KEY` cannot log in. The provisioning IAM user can import key pairs but not delete them: in the Lightsail console (Ireland) open Account, SSH keys, and delete `wg-egress-key`.

4. **Drop the old host key, then provision.** The static IP is retained, and provisioning skips pinning when `.github/known_hosts` already holds its marker line. Remove the old box's entries from that file and from your own `known_hosts`, which provisioning's SSH wait reads:

   ```bash
   ssh-keygen -R "$VPN_HOST" -f .github/known_hosts && rm .github/known_hosts.old
   ssh-keygen -R "$VPN_HOST"
   ```

   Then delete the `# wg-egress static IP (...)` marker line from `.github/known_hosts` in an editor, and provision:

   ```bash
   bun run provision:vpn
   ```

   The static IP is re-attached, so `VPN_HOST` and `VPN_PROBE_HOST` do not change. Provisioning pins the new box's host key in `.github/known_hosts`: copy that file over `packages/cli/src/resources/known_hosts` (the two must stay byte-identical), commit both, and open a PR. Merge it before step 5: the CI deploy runs only on `main` and copies `.github/known_hosts` from the checkout (`.github/workflows/deploy-vpn.yaml`), so until the new pins are on `main` it rejects the replacement. The checkout CLI (`I`, `C`) reads the local commit, so steps 6 and 7 do not wait for the merge. If the output says `Host keys already pinned`, the marker line was still there: nothing was scanned, and the file has no key for the new box.

5. **Let CI deploy**, once the pins are on `main`. The store holds the bootstrap key from step 2. Run the first deploy and approve the `vpn` gate:

   ```bash
   I vpn deploy
   ```

   The deploy uses the injected key. It generates the new server key, and leaves trust alone because the host does not trust the CA yet. If you chose Option A, restore the old server key now, redeploy and check the running key (all in Option A above), with this same key.

6. **Install trust** through a throwaway agent that holds only the bootstrap key (the pattern from step 1 of the cutover sequence). `--static` ignores the host's flag and uses the agent's keys, never a certificate:

   ```bash
   (
     set -e
     unset SSH_AUTH_SOCK SSH_AGENT_PID              # never fall back to, or kill, your own agent
     T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
     out=$(ssh-agent -s -a "$T/agent.sock")
     eval "$out" >/dev/null
     [ -S "${SSH_AUTH_SOCK:-}" ] && [ -n "${SSH_AGENT_PID:-}" ]
     trap 'ssh-agent -k >/dev/null 2>&1; rm -rf "$T"' EXIT
     ssh-add "$BOOT/wg-egress"
     C install-trust --app vpn --static
   )
   ```

   Pass: `PASS the host trusts the CA, and a second run changes nothing.`

7. **Verify:** `C verify --app vpn`. Every step prints `PASS`.

8. **Rotate the bootstrap key away.** Run cutover steps 3 to 5 again for `A=vpn`: `C rotate-deploy-key --app vpn`, the two deploy paths (`I vpn deploy --local`, `C logins --app vpn --serial N --after-cursor 'X'`, `I vpn deploy`), then `C keys retire --app vpn --keep SHA256:<new CI key>`, `C static-refused --app vpn` and `C expired --app vpn`. The retire removes the bootstrap key, so Option A's restore, redeploy and key check must already be done. Then run `rm -rf "$BOOT"`.

9. **Check:** `I vpn status` connects with a status certificate and shows the server public key (compare it with the value from before the reprovision when you restored the old key).

---

## Secret Rotation

### Rotate `VPN_SSH_KEY`

1. Generate a new `wg-egress` Ed25519 keypair.
2. Add the new public key to the box's `~/.ssh/authorized_keys` (while the old key still works).
3. Update `VPN_SSH_KEY` in the store: `bunx @marcusrbrown/infra vault inputs set VPN_SSH_KEY --stdin < <new private key>`.
4. Trigger a deploy to verify the new key works.
5. Remove the old public key from the box's `authorized_keys`.

### Rotate the WireGuard server key

Run it from the repository root, with `--local`: without it the command dispatches a normal CI deploy and drops `--force-server-key`, so nothing rotates. Do not run it while a CI VPN deploy is running.

1. Check the roster. The local deploy reads `apps/vpn/config/peers.json` (gitignored, written by `vpn client add|remove` on this workstation), not `VPN_PEERS`, and drops any peer missing from it. `bunx @marcusrbrown/infra vpn client list` must show every peer that `vpn status` counts.
2. Note the server public key in `vpn status`, then rotate:

   ```bash
   bunx @marcusrbrown/infra vpn deploy --local --force-server-key
   ```

3. Run `vpn status` again. The public key must have changed. If it has not, stop: store nothing and reissue nothing.
4. All existing client configs are now invalid. Put the new public key in the store (`bunx @marcusrbrown/infra vault inputs set VPN_SERVER_PUBKEY`), reissue every client config (see [Client Onboarding](#client-onboarding)), then `vpn deploy`.

---

## Old `us-west-2` OpenVPN EC2 Teardown

The old OpenVPN EC2 instance in `us-west-2` is unused and no longer free-tier. Terminate it manually in the AWS console:

1. Open the [EC2 console](https://us-west-2.console.aws.amazon.com/ec2/home?region=us-west-2#Instances) in `us-west-2`.
2. Locate the old OpenVPN instance.
3. Select it → **Instance state** → **Terminate instance**.
4. Confirm termination.

If the instance has an associated Elastic IP, release it after termination (Elastic IPs incur charges when unattached).

This is a manual, irreversible step. Verify no active clients depend on the old instance before terminating.

---

## Related

- [`apps/vpn/AGENTS.md`](../../apps/vpn/AGENTS.md) — deploy flow, server-key invariants, provisioning, anti-patterns
- [`apps/vpn/README.md`](../../apps/vpn/README.md) — quick-start, secrets table, CLI reference
- [`docs/solutions/workflow-issues/gateway-first-deploy-cascade-2026-05-20.md`](../solutions/workflow-issues/gateway-first-deploy-cascade-2026-05-20.md) — SSH key trailing-newline and ControlMaster lessons (apply to VPN deploy)
- [`docs/solutions/workflow-issues/umami-first-deploy-cascade-2026-05-29.md`](../solutions/workflow-issues/umami-first-deploy-cascade-2026-05-29.md) — GitHub Environment pre-create lesson (applies to `vpn` environment)
