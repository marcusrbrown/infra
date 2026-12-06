# Secret Store Operations

Day-2 procedures for the OpenBao store at `vault.fro.bot`: the offline kit, unseal, backups, restore, root recovery, TOTP, CA rotation, revoke-all and emergency containment. Stack layout, provisioning and the deploy flow are in [apps/vault/AGENTS.md](../../apps/vault/AGENTS.md). The tested restore and root-recovery behaviour is in [the proof-of-concept record](../solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md).

Commands run from a checkout whose `bun install` is current. Commands that start `bun packages/cli/src/cli.ts` need the checkout: the published CLI does not ship `apps/vault`.

Break-glass SSH to the host uses the kit's SSH key as `root`, with the host keys pinned in `.github/known_hosts`. Load the key into the agent (`ssh-add <kit-key-file>`) and define this helper in the shell:

```bash
vault_ssh() {
  local tty=(); if [ "${1:-}" = -t ]; then tty=(-t); shift; fi
  ssh "${tty[@]}" -o StrictHostKeyChecking=yes -o UserKnownHostsFile=.github/known_hosts -o HostKeyAlias=vault.fro.bot \
    root@"${VAULT_ADDR_IP:-vault.fro.bot}" "$@"
}
```

`VAULT_ADDR_IP` is the droplet's IPv4 address. Set it whenever `vault.fro.bot` does not lead to the droplet (a restore, or the access method below). `HostKeyAlias` makes ssh check the pinned name, whatever it connects to. The host allows six new SSH connections per 30 seconds (`ufw limit 22/tcp`): run several commands in one session instead of many.

---

## What is public

`https://vault.fro.bot` answers four things, all through Caddy:

| Route                            | Answer                                                              |
| -------------------------------- | ------------------------------------------------------------------- |
| `/v1/sys/init`, `/v1/sys/init/*` | 403 for every method                                                |
| `/snapshot-marker`               | one UTC timestamp, the last successful Raft snapshot; 404 when none |
| `/dex/*`                         | Dex, the GitHub sign-in                                             |
| `/v1/*`                          | OpenBao                                                             |

Everything else is 404. OpenBao also listens on the host's loopback (`127.0.0.1:8200`), and that is where provisioning and the deploy reach it. Port 443 is open at the DigitalOcean firewall only after the store is initialised.

## The offline kit

The kit is encrypted, stored offline and never readable by `infra`. It holds:

| Item | Used for |
| --- | --- |
| Store host SSH key (private) | break-glass SSH as `root`; provisioning a replacement host |
| DigitalOcean API token | provisioning, restore, the firewall |
| Unseal share (one Shamir share) | unseal, root recovery |
| Dex GitHub OAuth app client ID and secret | `VAULT_DEX_GITHUB_CLIENT_ID`, `VAULT_DEX_GITHUB_CLIENT_SECRET` for the deploy |
| OpenBao-to-Dex client secret | `VAULT_OIDC_CLIENT_SECRET`: login after a restore needs it |
| Operator TOTP seed | a new authenticator; the phone holds the working copy |
| Snapshot locations | the volume snapshot name prefix (`vault-`), the region (`nyc1`), the volume name (`vault-data`) and the volume's filesystem UUID |

Record the filesystem UUID when the store is first provisioned, and again after any rebuild: `vault_ssh 'findmnt -n -o UUID --mountpoint /mnt/vault'`. The restore compares against it, and a replacement host cannot supply it.

The root token is not in the kit: it is revoked after the first configuration. Recover one from the unseal share ([Root recovery](#root-recovery-from-the-unseal-share)).

---

## Checking health

```bash
bunx @marcusrbrown/infra vault status
```

It reads public HTTPS with no token: `Store` (unsealed, sealed, uninitialized, unreachable), `Audit` (writable or blocked), and `Snapshot` (the age of the last Raft snapshot from `/snapshot-marker`, also while the store is sealed). It exits 1 when the store is not usable or the snapshot is stale (older than 36 hours), missing or unreadable. `--json` prints `{ok, state, audit, snapshot}`.

The same marker is read by the half-hourly public status snapshot (`snapshot-freshness`) and by the daily report, so a stopped timer alerts even when the volume snapshot succeeds.

| `Snapshot` | Do |
| --- | --- |
| `STALE` or `missing` | `vault_ssh 'systemctl status vault-raft-snapshot.timer vault-raft-snapshot.service; journalctl -u vault-raft-snapshot -n 50 --no-pager'`. A `403` or `permission denied` from the snapshot call means the host token is revoked or expired: [reissue it](#snapshot-token-reissue). A sealed store cannot snapshot: [unseal](#unseal) |
| `unreadable` | Caddy or the marker file: `vault_ssh 'ls -l /mnt/vault/marker; cd /opt/vault && docker compose ps caddy'` |

## Unseal

A restart of OpenBao (an image bump, a host reboot) leaves the store sealed. The deploy never unseals: it does not hold the share.

```bash
bunx @marcusrbrown/infra vault unseal
```

The share is read at a hidden prompt (or from stdin with no terminal), sent over HTTPS only, and never printed. Without a TTY and without stdin the command refuses. `vault status` reads `Store: unsealed` afterwards.

---

## Backups

Two jobs, one after the other, with no shared credential.

1. **The Raft snapshot timer on the host** (`vault-raft-snapshot.timer`, daily at 02:30 UTC plus up to 30 minutes of random delay, so it finishes by about 03:00). The service writes a Raft snapshot to `/mnt/vault/snapshots`, requires it to be non-empty, then writes the marker `/mnt/vault/marker/snapshot-marker`. A failed snapshot leaves the old marker. After a successful run it keeps the newest seven snapshots. The snapshot token is a root-owned 0600 file at `/opt/vault/snapshot-token`, valid only for the Raft snapshot endpoint.
2. **The volume snapshot workflow** (`.github/workflows/vault-backup.yaml`, daily at 04:47 UTC, after the timer's window). It snapshots the DigitalOcean volume `vault-data` as `vault-<yyyymmdd>-<hhmm>` with the tag `vault-backup`, so the snapshot carries the newest Raft snapshot, the audit log and Caddy's certificate. Snapshots older than 8 days are deleted, oldest first, at most 10 a run, and only once the newest daily snapshot is at most 36 hours old. It holds the repository secret `VAULT_SNAPSHOT_DO_TOKEN` (scoped to volume and snapshot actions) and no OpenBao or deploy credential, and declares no Environment. While the repository variable `VAULT_DEPLOY_ENABLED` is not `true` it exits green; once it is `true`, a missing token fails the run.

### Dispatch a backup by hand

```bash
gh workflow run "Vault Backup" --repo marcusrbrown/infra
```

Success: the run's summary reads `snapshot created, <n> pruned, newest daily snapshot 0 h old`. Confirm with `doctl compute snapshot list --resource volume --format Name,CreatedAt`. To take a Raft snapshot now (and refresh the marker): `vault_ssh 'systemctl start vault-raft-snapshot.service'`.

### When the backup alert opens

One issue labelled `vault-backup-failure`, titled "Secret store backup is failing", opens on the first failed or cancelled run, with one Discord message. Each further failing day adds a comment, and the next successful run closes it. The reason is in the job's log and summary:

| Reason | Do |
| --- | --- |
| `snapshot-token-missing` | set the repository secret `VAULT_SNAPSHOT_DO_TOKEN` |
| `do-api:<stage>:http-401` or `http-403` | the token is invalid or lacks a scope for that stage (`list-droplets`, `list-volumes`, `create-snapshot`, `list-snapshots`, `delete-snapshot`) |
| `do-api:<stage>:timeout`, `:network`, `:http-5xx`, `:malformed:*` | transient API trouble: dispatch a backup by hand |
| `do-api:create-snapshot:http-429` | DigitalOcean refused the snapshot, usually because another was taken minutes before. List the snapshots (`doctl compute snapshot list --resource volume --format Name,ResourceId,CreatedAt`) and volumes; if a recent daily snapshot has the attached volume as its `ResourceId`, close the issue with a note |
| `droplet-not-found`, `droplet-ambiguous` | no droplet, or more than one, is named `vault` |
| `volume-not-found`, `volume-ambiguous` | no `vault-data*` volume, or more than one, is attached to the droplet |
| `created-snapshot-not-listed`, `created-snapshot-not-newest` | the listing did not show the new snapshot within about 2 minutes: dispatch a backup by hand |
| `newest-snapshot-too-old` | no daily snapshot in the last 36 hours, so nothing was pruned: dispatch a backup by hand |

The marker is a separate alert path: a stale marker raises the daily report and the public status page, not this issue.

### Snapshot token reissue

Reissue the host's snapshot token after a restore, after `auth revoke-all`, after a suspected exposure, and before it expires (360 days, not renewable). It needs an operator session (`infra login`) and the kit's SSH key in the agent.

```bash
bunx @marcusrbrown/infra vault snapshot-token            # the name leads to the droplet
bunx @marcusrbrown/infra vault snapshot-token --address <droplet-ip>   # during a restore
```

The command issues the token through the orphan `snapshot` role, writes it on the host over SSH stdin (never argv, never printed), proves it there against the snapshot endpoint, replaces the installed token only if that works, starts one snapshot (which refreshes the marker), and revokes the token it replaced. A failed install revokes the new token and leaves the old one. Success ends with `vault status` showing a fresh `Snapshot`.

---

## Restore

A restore makes a new volume from a volume snapshot, provisions a fresh droplet on it, and brings the store back with public 443 closed until every check passes. Everything below uses only the offline kit. The restore ends with revoke-all, because tokens revoked after the snapshot come back with it.

Do not run `bun run provision:vault` before step 2 passes. Provisioning formats a device that has no filesystem signature at all and initialises a store on it: a blank volume looks like a fresh install.

Setup: the kit's DigitalOcean token as `DIGITALOCEAN_ACCESS_TOKEN` and the kit's host key in the agent. Provisioning reads the other inputs from the checkout's `.env`; while the store is being restored, set them from the kit.

1. **Look the snapshot up by name, and refuse an empty ID.** An empty `--snapshot` silently creates a blank volume.

   ```bash
   doctl compute snapshot list --resource volume --format Name,CreatedAt --no-header | sort | tail -10
   NAME=vault-<yyyymmdd>-<hhmm>           # pick a daily snapshot
   SNAP_ID=$(doctl compute snapshot list --resource volume --format ID,Name --no-header | awk -v n="$NAME" '$2 == n {print $1}')
   [ -n "$SNAP_ID" ] && [ "$(printf '%s\n' "$SNAP_ID" | wc -l | tr -d ' ')" = 1 ] || { echo "REFUSED: no single snapshot named $NAME"; false; }
   ```

   Continue only when the check prints nothing. Then make the volume under the name provisioning looks for:

   ```bash
   doctl compute volume create vault-data --region nyc1 --size 5GiB --snapshot "$SNAP_ID"
   doctl compute volume list --region nyc1 --format ID,Name,FilesystemType,FilesystemLabel
   ```

   The new `vault-data` must show `ext4` and the label `vault-data`: a blank volume shows neither. If a `vault-data` volume already exists (a rehearsal against a live store), create this one as `vault-data-restore-<yyyymmdd>` and rename it after the old one is detached; provisioning matches the exact name `vault-data`.

2. **Provision the host on the restored volume.**

   - Point the `vault.fro.bot` A record at the new droplet (provisioning's DNS preflight stops until it resolves).
   - Run `bun run provision:vault`. It creates the droplet, attaches `vault-data`, pins the host keys (stop at the fingerprint prompt and compare each with the DigitalOcean console), hardens the host, mounts the volume by UUID (it does not format a device with a signature), verifies the sentinel, creates the data directories, starts OpenBao and Dex without Caddy, and reads the store state. The restored store is initialised and 443 is closed, so it ends by refusing: `The store is already initialised, but 443 is closed ... nothing was changed.` That refusal is the expected end here. Nothing public is open.
   - **Verify the filesystem UUID** before anything else runs, against the value recorded in the kit:

     ```bash
     export VAULT_ADDR_IP=<droplet-ip>
     vault_ssh 'findmnt -n -o UUID --mountpoint /mnt/vault'
     ```

     A different UUID means the wrong volume: stop. `vault_ssh 'cd /opt/vault && docker compose down'`, and go back to step 1. Provisioning has already started OpenBao and Dex on the loopback by this point, and nothing else (no Caddy, no 443).

   Commit the updated `.github/known_hosts` only when the host key changed on purpose (a new droplet has new host keys).

3. **Start Caddy and reach the store while 443 stays closed.** Run the deploy from the checkout. It installs the snapshot timer, starts Caddy (the store is initialised) and ends by failing its public-route check, because 443 is closed. That final error is expected; everything before it ran.

   ```bash
   bun run deploy:vault
   ```

   Then open the access path. `infra login` and `infra vault` commands reach `https://vault.fro.bot`, Dex's issuer is `https://vault.fro.bot/dex`, and GitHub sends the browser back to `https://vault.fro.bot/dex/callback`. All three must work with port 443 closed at the firewall, so the workstation sends `vault.fro.bot` to a forward into Caddy. Caddy holds the real certificate for that name (restored from the volume), so TLS validates.

   - Start the forward, connecting by IP (the name is about to point at your own machine):

     ```bash
     sudo --preserve-env=SSH_AUTH_SOCK ssh -N -L 127.0.0.1:443:127.0.0.1:443 \
       -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PWD/.github/known_hosts" -o HostKeyAlias=vault.fro.bot \
       root@<droplet-ip>
     ```

     Run it in its own terminal. Local port 443 is privileged, so `sudo` carries the agent socket (the kit key) to ssh. Port 443 on the host is Caddy's published port, so the forward ends in Caddy and never touches the cloud firewall.

   - Add the hosts entry, and flush the resolver cache:

     ```bash
     echo '127.0.0.1 vault.fro.bot' | sudo tee -a /etc/hosts
     sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder      # macOS
     ```

     Use a browser with secure DNS (DNS over HTTPS) off, so it reads the hosts file. Check: `curl -fsS https://vault.fro.bot/v1/sys/seal-status` returns the store's JSON with no certificate warning.

   - While the entry is in place, `vault.fro.bot` no longer leads to the droplet, so SSH goes by IP (`VAULT_ADDR_IP`, and `--address` on `vault snapshot-token`).

   `infra login`, `vault unseal`, `vault status`, `vault configure` and the other store commands all work through this path. Remove the hosts entry and stop the forward in step 6, before 443 opens.

4. **Unseal and log in.**

   ```bash
   bunx @marcusrbrown/infra vault unseal
   bunx @marcusrbrown/infra login
   ```

   Unseal with the kit share. The TOTP seed travels in Raft, so the existing authenticator entry works. `infra login` takes Touch ID, then GitHub through Dex (the approval screen shows), then the authenticator code. With the restored OpenBao-to-Dex secret in `VAULT_OIDC_CLIENT_SECRET`, Dex accepts the login. If no authenticator entry is left, recover a root token instead: [Root recovery](#root-recovery-from-the-unseal-share), then re-enrol ([TOTP](#totp-enrolment-and-lost-phone)).

5. **Retire a recovered root token.** Skip this step when you logged in with a TOTP code. After the recovery work is done:

   ```bash
   bun packages/cli/src/cli.ts vault configure --revoke-root
   ```

   It revokes the token (`auth/token/revoke-self`) and requires a 403 on a follow-up request with the same token before it says "revoked". Revoke-all cannot do this: its accessor sweep skips the caller, and revoking the `auth/oidc` prefix does not cover a root token.

6. **Revoke everything minted before the restore, then verify, then open 443.**

   ```bash
   bunx @marcusrbrown/infra auth revoke-all
   bunx @marcusrbrown/infra login                                  # a fresh login: TOTP code again
   bunx @marcusrbrown/infra vault snapshot-token --address <droplet-ip>
   ```

   Revoke-all ends every token, status tokens and the host snapshot token included, and your own session last; the fresh login is what reissues the snapshot token. Then, in this order:

   1. A TOTP login works (the login above).
   2. Signing works: a command that connects with an operator certificate, such as `bunx @marcusrbrown/infra auth reads <accessor>` (it signs, connects to the vault host and searches the audit log; it needs the host's certificate flag on), or the first certificate command of a host that is cut over. A hosts entry must not be in the way: the command connects by `VAULT_HOST`, so run it after the access path is removed if it fails here.
   3. Audit writes: `bunx @marcusrbrown/infra vault status` reads `Audit: writable` and `Snapshot: fresh`.
   4. The recovered root token, if there was one, is dead: a request with it returned 403 in step 5.

   Only then remove the access path and open the firewall:

   ```bash
   sudo sed -i.bak '/ vault\.fro\.bot$/d' /etc/hosts        # check /etc/hosts afterwards; delete the .bak
   # stop the ssh forward (Ctrl-C in its terminal), flush the resolver cache as above
   FW_ID=$(doctl compute firewall list --format ID,Name --no-header | awk '$2 == "vault-fw" {print $1}')
   doctl compute firewall add-rules "$FW_ID" --inbound-rules "protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0"
   bunx @marcusrbrown/infra vault status
   ```

   `vault status` now reads over the public route. Then dispatch a volume backup ([Dispatch a backup by hand](#dispatch-a-backup-by-hand)) and keep the old volume (if any) until the new host has run a full day. A restore from an older snapshot brings back the seed it held: if the seed was rotated since, rotate it again ([TOTP](#totp-enrolment-and-lost-phone)).

### Interrupted restore

Provisioning is safe to repeat. Before running it again, check `doctl compute volume list` (each `vault-data*` volume and the droplet it is attached to) and `doctl compute firewall get "$FW_ID"` (443 must not be in the inbound rules until step 6). A restored store is never rebuilt on a failure: the volume holds the store. If the filesystem UUID check fails, `docker compose down` first. If `vault-fw` shows a 443 rule before step 6, remove it with `doctl compute firewall remove-rules`.

---

## Root recovery from the unseal share

Use this when no operator login works and no authenticator entry is left. On OpenBao 2.6 and later, `bao operator generate-root` uses the authenticated `sys/generate-root-token` API and returns 403 without a token. The legacy unauthenticated `sys/generate-root/*` endpoints are off by default. Recovery turns them on for a short window on a separate loopback listener, uses the share, and removes the listener.

Run it in one SSH session with a terminal (`vault_ssh -t`), with the store reachable only from the host.

1. **Add the listener.** Port 8201 is the Raft cluster address: use another port.

   ```bash
   cd /opt/vault && cp config/openbao.hcl /root/openbao.hcl.orig
   cat >> config/openbao.hcl <<'HCL'

   listener "tcp" {
     address                                  = "127.0.0.1:8210"
     tls_disable                              = true
     disable_unauthed_generate_root_endpoints = false
   }
   HCL
   ```

2. **Restart OpenBao and unseal it again** (a restart seals it). The share is typed at the hidden prompt and never goes into argv:

   ```bash
   docker compose restart openbao
   docker compose exec openbao bao operator unseal
   ```

3. **Call the legacy endpoints from the container's own network namespace**, where the extra listener is. `nsenter` runs the host's `curl` there, so nothing is published. The share is read at a hidden prompt; the OTP, the encoded token and the root token stay in shell variables and are never echoed except the last, which goes to the terminal only:

   ```bash
   pid=$(docker inspect -f '{{.State.Pid}}' "$(docker compose ps -q openbao)")
   bao_api() { nsenter -t "$pid" -n curl -fsS -H 'Content-Type: application/json' "$@"; }
   json() { python3 -c "import json,sys; print(json.load(sys.stdin)[sys.argv[1]])" "$1"; }

   attempt=$(bao_api -X POST http://127.0.0.1:8210/v1/sys/generate-root/attempt)
   nonce=$(printf '%s' "$attempt" | json nonce); otp=$(printf '%s' "$attempt" | json otp)
   read -rs -p 'Unseal share: ' share; echo
   result=$(printf '{"key":"%s","nonce":"%s"}' "$share" "$nonce" | bao_api -X POST -d @- http://127.0.0.1:8210/v1/sys/generate-root/update)
   unset share
   encoded=$(printf '%s' "$result" | json encoded_token)
   printf '{"encoded_token":"%s","otp":"%s"}' "$encoded" "$otp" | bao_api -X POST -d @- http://127.0.0.1:8210/v1/sys/decode-token | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['token'])"
   ```

   Copy the root token from the terminal. If the attempt fails midway, cancel it (`bao_api -X DELETE http://127.0.0.1:8210/v1/sys/generate-root/attempt`) before another try. With threshold one, `update` completes the attempt and returns the encoded token.

4. **Remove the listener, restart and unseal again:**

   ```bash
   cp /root/openbao.hcl.orig config/openbao.hcl && rm -f /root/openbao.hcl.orig
   docker compose restart openbao
   docker compose exec openbao bao operator unseal
   ```

   Check that the legacy endpoint is gone: `curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8200/v1/sys/generate-root/attempt` is not 200. The next deploy would also put the repository's `openbao.hcl` back, which has no extra listener.

5. **Use the root token only for the recovery work**, entered at a hidden prompt (`vault configure --root ...`, which reads it that way). Then retire it: `bun packages/cli/src/cli.ts vault configure --revoke-root`, and see the 403 it requires. Do not leave a recovered root token alive.

---

## TOTP enrolment and lost phone

**Enrolment.** The first `bun packages/cli/src/cli.ts vault configure --root` run enrols the operator's TOTP while the init root token is valid, because a login needs the code and enrolment cannot wait for one. It shows the seed once, at the terminal. Put it in the phone authenticator and the offline kit. The seed is never logged, written to a file or stored in KV. OpenBao keeps its own copy in internal storage, so it is also in Raft and volume snapshots. Revoke the root token only after a login with the code works (`vault configure --revoke-root`).

If the first run's answer was lost (no seed arrived), the next root run says `already enrolled; if you never received the seed, run --reenrol`:

```bash
bun packages/cli/src/cli.ts vault configure --root --reenrol
```

It destroys the stored secret, generates a new one and shows the seed once. It needs a root token (a recovered one).

Three cases when the phone is gone:

1. **Device replacement** (the seed is safe). Import the kit's seed into the new authenticator. Nothing else changes.
2. **Suspected exposure of the seed.** Rotate it, then end every token:

   ```bash
   bun packages/cli/src/cli.ts vault configure --root --reenrol    # root token: recover it first if none is held
   bunx @marcusrbrown/infra login                                  # prove the new seed
   bun packages/cli/src/cli.ts vault configure --revoke-root
   bunx @marcusrbrown/infra auth revoke-all
   ```

   Put the new seed in the kit and the phone. Older snapshots hold the retired seed, so a restore from one is followed by another rotation.

3. **No usable seed at all** (phone lost and the kit seed unreadable). Recover a root token from the unseal share ([Root recovery](#root-recovery-from-the-unseal-share)), run `vault configure --root --reenrol`, log in with the new seed, then have the recovered root token revoke itself (`vault configure --revoke-root`, which requires a 403 on a follow-up request).

## CA rotation

The store signs host SSH certificates with one CA key. Rotate it when the CA key may be exposed. Signing is stopped first, so no new certificate is issued while the hosts change over.

1. Run [Revoke-all](#revoke-all) to end every session, then recover a root token ([Root recovery](#root-recovery-from-the-unseal-share)): no operator policy path can replace the CA.
2. Delete the CA, then let the configuration apply generate the new one. The root token is entered at a hidden prompt and goes to curl on stdin, never argv:

   ```bash
   read -rs -p 'Root token: ' T; echo
   printf 'X-Vault-Token: %s\n' "$T" | curl -fsS -X DELETE -H @- https://vault.fro.bot/v1/ssh/config/ca; unset T
   bun packages/cli/src/cli.ts vault configure --root     # recreates the CA; every other item is already converged
   curl -fsS https://vault.fro.bot/v1/ssh/public_key
   ```

   Keep the shell free of history for the first line (`unset HISTFILE`).

3. Install the new public key on every host (`/etc/ssh/infra-ca.pub`). The host side is the CA-trust installer in `packages/shared/server/ssh-ca-trust.ts`, the one the per-host cutover runs. Put the new key beside the old one until every host has it, then remove the old line. A certificate signed by the old CA expires within 5 minutes 30 seconds.
4. Retire the root token (`vault configure --revoke-root`). Verify a certificate login on one host, then on the rest.

Hosts that still accept a static key keep working throughout; that is the rollback.

## Revoke-all

After a suspected compromise, a restore, or a TOTP seed rotation:

```bash
bunx @marcusrbrown/infra auth revoke-all
```

It takes a Touch ID prompt. It revokes every other accessor the session can list (every status token and the host snapshot token included), then the `auth/oidc` prefix, which ends the session last. It stops with the session intact if any other token cannot be revoked. Do not issue a status token or sign in while it runs: a token issued after its last check can survive it.

Afterwards, in order:

1. `bunx @marcusrbrown/infra login` (a fresh login with the authenticator code).
2. [Reissue the snapshot token](#snapshot-token-reissue). Until then the timer fails, and the marker goes stale after 36 hours.
3. Reissue status tokens where they were in use: `infra auth status-token issue --consumer <name>` (add `--replace` to rotate).

Revoke-all does not revoke a root token. A root token is retired with `vault configure --revoke-root`.

To find what a token read before it was revoked: `bunx @marcusrbrown/infra auth reads <accessor>`. A `partial` answer means rotated audit files or a restored snapshot hide some records: rotate everything the token's policy could read.

## Emergency containment

A revoked token stops new signing at once. Certificates already signed live out their 5 minutes 30 seconds, and an open SSH ControlMaster kept working after its certificate expired (the proof-of-concept record, finding 5). Containment, in this order:

1. **Stop new signing.** [Revoke-all](#revoke-all). If the store itself is not trusted, seal it: `vault_ssh 'cd /opt/vault && docker compose exec openbao bao operator seal'` needs a token; without one, `vault_ssh 'cd /opt/vault && docker compose stop openbao'`.
2. **Close the session on each affected host.** On every host a certificate could have logged in to, as the kit key (or the host's static key) from a session you trust, list and kill the sshd sessions. Each session has an `sshd: root@...` process; the `[priv]` one is its parent:

   ```bash
   ssh root@<host> 'pgrep -af "sshd: root"; echo my-session-pid=$PPID'
   ssh root@<host> 'kill <pid-of-the-session-process>'    # never the pid your own session runs under
   ```

   A session with no terminal shows as `sshd: root@notty`. This ends open masters, which revocation does not.

3. **On the workstation, remove leftover control sockets** from a crashed command: `ls -d /tmp/vt-cm-* /tmp/infra-*`, then remove the directories listed. A normal command removes its own.
4. Wait out the 5 minutes 30 seconds, then check each host's `auth.log` for a login after the revocation.
5. If a host may be compromised, treat it as lost: rebuild it, and rotate what it held.

---

## Restore rehearsal

Record each rehearsal here. A rehearsal restores onto a fresh droplet using only the kit, reaches a working TOTP login, signing and audit, and ends with revoke-all. Run the no-authenticator branch at least once: recover a root token from the unseal share alone, retire it with `vault configure --revoke-root`, and see the 403 on a follow-up request before 443 opens.

| Date | Snapshot | Branch (TOTP login or recovered root) | Result | Notes |
| ---- | -------- | ------------------------------------- | ------ | ----- |
|      |          |                                       |        |       |
