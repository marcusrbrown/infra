# Secret Store Operations

Day-2 procedures for the OpenBao store at `vault.fro.bot`: the offline kit, unseal, backups, restore, root recovery, TOTP, CA rotation, revoke-all and emergency containment. Stack layout, provisioning and the deploy flow are in [apps/vault/AGENTS.md](../../apps/vault/AGENTS.md). The tested restore and root-recovery behaviour is in [the proof-of-concept record](../solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md).

Commands run from a checkout whose `bun install` is current. Commands that start `bun packages/cli/src/cli.ts` need the checkout: the published CLI does not ship `apps/vault`.

Break-glass SSH to the host uses the kit's SSH key as `root`, with the host keys pinned in `.github/known_hosts`. The kit key is the deploy key generated when the host was first provisioned and imported to DigitalOcean as `fro-bot-vault` ([The offline kit](#the-offline-kit)): there is no second break-glass key. Load the key into the agent (`ssh-add <kit-key-file>`) and define this helper in the shell:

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
| Store host SSH key (private): the provisioning deploy key, DigitalOcean name `fro-bot-vault` | break-glass SSH as `root`; provisioning a replacement host |
| DigitalOcean API token | provisioning, restore, the firewall |
| Unseal share (one Shamir share) | unseal, root recovery |
| Dex GitHub OAuth app client ID and secret | `VAULT_DEX_GITHUB_CLIENT_ID`, `VAULT_DEX_GITHUB_CLIENT_SECRET` for the deploy |
| OpenBao-to-Dex client secret | `VAULT_OIDC_CLIENT_SECRET`: login after a restore needs it |
| Operator TOTP seed | a new authenticator; the phone holds the working copy |
| Snapshot locations | the volume snapshot name prefix (`vault-`), the region (`nyc1`), the volume name (`vault-data`, or the `vault-data-restore-<date>` in use after a restore) and the volume's filesystem UUID |

Record the filesystem UUID when the store is first provisioned, and again after any rebuild: `vault_ssh 'findmnt -n -o UUID --mountpoint /mnt/vault'`. The restore compares against it, and a replacement host cannot supply it.

The store host SSH key is the **kit key**: the deploy key generated when the host was first provisioned, imported to DigitalOcean as `fro-bot-vault` (`SHA256:FnAsf/Pr14xs8FvLP969ehAvsdccLLRn7x7G6w9wTAQ`). It was the CI deploy key too (`VAULT_SSH_KEY`) until the certificate cutover, which adds a new CI key beside it and leaves this one in `authorized_keys` as the break-glass path. Its private half lives in the offline kit. After the cutover it is removed from `.env` (the `VAULT_SSH_KEY` line) and from the agent, and loaded again only for a restore, a CA rotation or an emergency. No other host has a kit key: their static keys were retired at their cutover.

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
2. **The volume snapshot workflow** (`.github/workflows/vault-backup.yaml`, daily at 04:47 UTC, after the timer's window). It snapshots the DigitalOcean volume `vault-data` as `vault-<yyyymmdd>-<hhmm>` with the tag `vault-backup`, so the snapshot carries the newest Raft snapshot, the audit log and Caddy's certificate. Snapshots older than 8 days are deleted, oldest first, at most 10 a run, and only once the newest daily snapshot is at most 36 hours old. It holds the repository secret `VAULT_SNAPSHOT_DO_TOKEN` (scoped to exactly `droplet:read`, `block_storage:read`, `block_storage_snapshot:create`, `block_storage_snapshot:delete`, `snapshot:read`, `tag:create` and `tag:read`: it lists the droplets first to find the attached volume, so it needs `droplet:read` as well as the volume and snapshot scopes) and no OpenBao or deploy credential, and declares no Environment. While the repository variable `VAULT_DEPLOY_ENABLED` is not `true` it exits green; once it is `true`, a missing token fails the run.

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
| `do-api:<stage>:http-401` or `http-403` | the token is invalid or lacks the scope for that stage (`list-droplets`: `droplet:read`; `list-volumes`: `block_storage:read`; `create-snapshot`: `block_storage_snapshot:create` and `tag:create`; `list-snapshots`: `snapshot:read` and `tag:read`; `delete-snapshot`: `block_storage_snapshot:delete`) |
| `do-api:<stage>:timeout`, `:network`, `:http-5xx`, `:malformed:*` | transient API trouble: dispatch a backup by hand |
| `do-api:create-snapshot:http-429` | DigitalOcean refused the snapshot, usually because another was taken minutes before. List the snapshots (`doctl compute snapshot list --resource volume --format Name,ResourceId,CreatedAt`) and volumes; if a recent daily snapshot has the attached volume as its `ResourceId`, close the issue with a note |
| `droplet-not-found`, `droplet-ambiguous` | no droplet, or more than one, is named `vault` |
| `volume-not-found`, `volume-ambiguous` | no `vault-data` or `vault-data-*` volume, or more than one, is attached to the droplet |
| `created-snapshot-not-listed`, `created-snapshot-not-newest` | the listing did not show the new snapshot within about 2 minutes: dispatch a backup by hand |
| `newest-snapshot-too-old` | no daily snapshot in the last 36 hours, so nothing was pruned: dispatch a backup by hand |

The marker is a separate alert path: a stale marker raises the daily report and the public status page, not this issue.

### Snapshot token reissue

Reissue the host's snapshot token after a restore, after `auth revoke-all`, after a suspected exposure, and before it expires (360 days, not renewable). It needs an operator session (`infra login`). With the vault host's certificate flag on (it ships on) the command signs an operator certificate and connects with that, so the host must trust the store's current CA: a replacement droplet and every host after a CA rotation first need `C install-trust --app vault --static` over the kit key ([Restore](#restore) step 6, [CA rotation](#ca-rotation) step 3). With the flag off it connects with the kit's SSH key in the agent.

```bash
bunx @marcusrbrown/infra vault snapshot-token            # the name leads to the droplet
bunx @marcusrbrown/infra vault snapshot-token --address <droplet-ip>   # during a restore (run it from the checkout, see Restore)
```

The command issues the token through the orphan `snapshot` role and then makes three SSH calls, each with its own sentinel:

1. **Install.** The token goes over SSH stdin (never argv, never printed). On the host, under a non-blocking lock, it is staged in a temp file beside the installed one, proved against the snapshot endpoint from the staged file, and committed with one rename. The installed file is the curl header file and also names its accessor (`X-Infra-Accessor`) and the one it replaced (`X-Infra-Previous-Accessor`), so token and accessor change together.
2. **Read-back,** only when the install did not confirm itself (a lost response, a refusal). A fresh SSH call waits for the install lock (up to 150 seconds, longer than an install can take), so an install still running finishes first, then reads the installed accessor. The token that is not installed is revoked: the new one when the old one is still there, the old one when the lost response hid a commit.
3. **Run.** After a confirmed install the previous token is revoked, then one snapshot runs and refreshes the marker.

Reading the outcome:

| Output | Meaning and next step |
| --- | --- |
| success, `vault status` shows a fresh `Snapshot` | done |
| `INFRA_SNAPSHOT_LOCK_BUSY` | another install holds the lock on the host. The new token was revoked and the old one is still installed. Wait, then rerun |
| `INFRA_SNAPSHOT_VERIFY_FAILED` | the host could not read the snapshot with the new token. The new token was revoked and the old one is still installed. Check the store is unsealed, then rerun |
| `could not be confirmed ... Nothing was revoked` | the install and the read-back both failed (or the read-back printed `INFRA_SNAPSHOT_READBACK_LOCK_TIMEOUT`: an install on the host is still running), so the installed token is unknown. Rerun the command (it replaces whatever is installed and revokes the accessor it finds). To see which accessor is installed first: `vault_ssh "grep '^X-Infra' /opt/vault/snapshot-token"` (accessors only, never the token). If the new accessor named in the message is not the installed one, revoke it with `infra auth revoke-all` |
| `The new token IS installed ... The first snapshot run failed` | exit 1, but the token is installed and the previous one is revoked (or named, if that failed). Do not reissue: read `journalctl -u vault-raft-snapshot -n 50 --no-pager` on the host and start the service again |

---

## Restore

A restore makes a new volume from a volume snapshot, provisions a fresh droplet on it, and brings the store back with public 443 closed until every check passes. Everything below uses only the offline kit. The restore ends with revoke-all, because tokens revoked after the snapshot come back with it.

Run every command from the checkout (the repository root). Provisioning writes the replacement droplet's host keys to `.github/known_hosts`, and the CLI reads them from the checkout; a published `bunx @marcusrbrown/infra` carries the pins it was built with and refuses the new droplet. Define the helper once, in the terminal you use for the whole restore:

```bash
infra() { bun --env-file=/dev/null packages/cli/src/cli.ts "$@"; }
```

Do not run `bun run provision:vault` before step 1 has proved the new volume and closed 443, and never run it for a restore without `VAULT_RESTORE_UUID`. Without that variable provisioning formats a device that has no filesystem signature at all and initialises a store on it: a blank volume looks like a fresh install. With it, provisioning refuses a blank volume, never formats, never initialises and never opens 443.

Setup: the kit's DigitalOcean token as `DIGITALOCEAN_ACCESS_TOKEN` and the kit's host key in the agent. The volume's filesystem UUID (the last item of the kit's snapshot locations) goes in `VAULT_RESTORE_UUID` in step 2. Provisioning reads the other inputs from the checkout's `.env`; while the store is being restored, set them from the kit.

1. **Retire the old droplet, pick the snapshot, make the volume, and close 443.**

   Retire the old droplet first, if there is one. Provisioning reuses a droplet named `vault`, and a volume made from a snapshot has the same filesystem UUID as the original: on the old droplet, with the original still mounted at `/mnt/vault`, a UUID check passes on the wrong disk. Rename the old droplet so provisioning creates a fresh `vault`, then power it off so it stops serving. Do not destroy it: the original volume stays attached to it, untouched, for rollback. Renaming is the safest choice because it keeps the droplet, its disk and its volume exactly as they are, and powering off alone would leave the name taken.

   ```bash
   OLD_ID=$(doctl compute droplet list --format ID,Name --no-header | awk '$2 == "vault" {print $1}')
   if [ -n "$OLD_ID" ]; then
     doctl compute droplet-action rename "$OLD_ID" --droplet-name "vault-old-$(date -u +%Y%m%d)" --wait
     doctl compute droplet-action power-off "$OLD_ID" --wait
   fi
   ( [ -z "$(doctl compute droplet list --format Name --no-header | awk '$1 == "vault"')" ] \
     || { echo "REFUSED: a droplet named vault still exists. Stop here."; exit 1; } ) && echo "OK: no droplet is named vault"
   ```

   Do not continue until the check prints `OK`. Provisioning also refuses, before anything starts, when more than one vault volume is attached to the droplet, when the host shows more than one vault volume device, and when `/mnt/vault` is mounted from a device other than the restored volume; the rename keeps those checks from ever being the first line of defence. If no droplet is named `vault` (the host is gone), skip this.

   Record when the restore starts, and name the volume. The restore volume gets its own name, so the original stays for rollback (DigitalOcean volumes cannot be renamed). Provisioning attaches the volume named by `VAULT_DATA_VOLUME`, and refuses a name other than `vault-data` unless `VAULT_RESTORE_UUID` is set too (step 2):

   ```bash
   RESTORE_START=$(date -u +%Y-%m-%dT%H:%M:%SZ)       # step 6 compares the new snapshot marker against this
   export VAULT_DATA_VOLUME=vault-data-restore-$(date -u +%Y%m%d)
   ```

   If the restore is interrupted and resumed later, set `RESTORE_START` to the original time and `VAULT_DATA_VOLUME` to the name already in use. Provisioning needs both `VAULT_DATA_VOLUME` and `VAULT_RESTORE_UUID` (step 2) in the shell.

   Look the snapshot up by name. An empty `--snapshot` silently creates a blank volume, so the volume is created only when the check passes:

   ```bash
   doctl compute snapshot list --resource volume --format Name,CreatedAt --no-header | sort | tail -10
   NAME=vault-<yyyymmdd>-<hhmm>           # pick a daily snapshot
   SNAP_ID=$(doctl compute snapshot list --resource volume --format ID,Name --no-header | awk -v n="$NAME" '$2 == n {print $1}')
   ( [ -n "$SNAP_ID" ] && [ "$(printf '%s\n' "$SNAP_ID" | wc -l | tr -d ' ')" = 1 ] || { echo "REFUSED: no single snapshot named $NAME. Stop here."; exit 1; } ) \
     && doctl compute volume create "$VAULT_DATA_VOLUME" --region nyc1 --size 5GiB --snapshot "$SNAP_ID"
   ```

   If the check prints `REFUSED`, stop here: nothing was created. Then list the volume. DigitalOcean listings lag a create by a few seconds, so retry up to 12 times, 5 seconds apart, and refuse when it never shows up with its filesystem:

   ```bash
   ROW=''
   for _ in $(seq 1 12); do
     ROW=$(doctl compute volume list --region nyc1 --format Name,FilesystemType,FilesystemLabel --no-header | awk -v n="$VAULT_DATA_VOLUME" '$1 == n')
     printf '%s\n' "$ROW" | grep -Eq '[[:space:]]ext4[[:space:]]+vault-data$' && break
     sleep 5
   done
   ( printf '%s\n' "$ROW" | grep -Eq '[[:space:]]ext4[[:space:]]+vault-data$' || { echo "REFUSED: $VAULT_DATA_VOLUME is not listed with ext4 and the label vault-data (row: $ROW). Stop here."; exit 1; } ) \
     && echo "OK: $ROW"
   ```

   A blank volume shows neither `ext4` nor the label. Do not continue past a `REFUSED`.

   Then remove the 443 inbound rule from `vault-fw` and read the rules back. Restore-mode provisioning also refuses, before any SSH, when an attached firewall admits 443; this manual step keeps the rule closed first and shows you the read-back. Outside restore mode, an initialised store with a 443 rule counts as provisioned and provisioning starts Caddy; restore mode never starts Caddy, and refuses before any SSH if any attached firewall admits 443. If `vault-fw` does not exist, provisioning creates it with 22 only: skip to step 2.

   ```bash
   FW_ID=$(doctl compute firewall list --format ID,Name --no-header | awk '$2 == "vault-fw" {print $1}')
   doctl compute firewall remove-rules "$FW_ID" --inbound-rules "protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0"
   RULES=$(doctl compute firewall get "$FW_ID" --format InboundRules --no-header)
   ( [ "$(printf '%s\n' "$RULES" | tr ' ' '\n' | grep -c .)" = 1 ] && printf '%s' "$RULES" | grep -q '^protocol:tcp,ports:22,' \
     || { echo "REFUSED: vault-fw admits more than port 22 (rules: $RULES). Stop here."; exit 1; } ) && echo "OK: only 22 is open"
   ```

   The rules read back must be exactly one rule, for TCP port 22. If a `remove-rules` error says the rule does not match (a rule with other addresses), remove it by its exact text from `doctl compute firewall get "$FW_ID"` and read back again. Do not continue until the check prints `OK`.

2. **Provision the host on the restored volume.**

   - Point the `vault.fro.bot` A record at the new droplet (provisioning's DNS preflight stops until it resolves).
   - Set the kit's filesystem UUID for the volume and run provisioning in restore mode:

     ```bash
     export VAULT_RESTORE_UUID=<filesystem UUID from the kit>
     bun run provision:vault
     ```

     `VAULT_RESTORE_UUID` is what makes this a restore. Provisioning then attaches the existing `VAULT_DATA_VOLUME` volume (it never creates one), creates the droplet, pins the host keys (stop at the fingerprint prompt and compare each with the DigitalOcean console) and hardens the host. Before it attaches the volume it refuses when another vault volume is attached to the droplet, and before it mounts anything or starts a container it requires exactly one vault volume device on the host and reads the volume's filesystem and UUID: unless the volume is ext4 with exactly that UUID, a blank volume, another filesystem, an unreadable UUID or a different UUID stops the run with nothing mounted. It refuses when `/mnt/vault` is already mounted from another device. It then mounts the volume by UUID, checks that the device behind `/mnt/vault` is the selected volume's (by device, not by UUID, since a clone shares the original's), verifies the sentinel, creates the data directories, starts OpenBao alone and reads the store state. A store that is not initialised is stopped and refused: restore mode never runs init, never shows a kit, never adds a 443 rule and never starts Caddy. It also refuses before any SSH unless `vault-fw` is among the firewalls attached to the droplet and no attached firewall admits 443: an empty or missing listing is a refusal, not a pass. A `VAULT_RESTORE_UUID` that is set but empty is an error, and so is a `VAULT_DATA_VOLUME` other than `vault-data` without it. It ends with `Restore provisioning finished` and the next step. Without `VAULT_RESTORE_UUID`, provisioning is the first-install flow and formats and initialises a blank volume: never run it without the variable during a restore.

   - **Cross-check the filesystem UUID** against the kit if you want a second look: provisioning has already refused a mismatch, so this only confirms the value you typed.

     ```bash
     export VAULT_ADDR_IP=<droplet-ip>
     vault_ssh 'findmnt -n -o UUID --mountpoint /mnt/vault'
     ```

     A different UUID means `VAULT_RESTORE_UUID` was not the kit's: stop. `vault_ssh 'cd /opt/vault && docker compose down'`, and go back to step 1. The volume's type and label were checked in step 1, and its UUID by provisioning, before step 3 starts Caddy and before step 6 opens 443.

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

   - While the entry is in place, `vault.fro.bot` no longer leads to the droplet, so SSH to the vault host goes by IP (`VAULT_ADDR_IP`, `--address` on `vault snapshot-token`, and `--host` on `C install-trust`). A command that connects to the vault host by name (`infra auth reads`) cannot run until the entry is removed.

   `infra login`, `infra vault unseal`, `infra vault status`, `infra vault configure` and the other store commands all work through this path. Remove the hosts entry and stop the forward in step 6, after every check passes and before 443 opens.

4. **Unseal and log in.**

   ```bash
   infra vault unseal
   infra login
   ```

   Unseal with the kit share. The TOTP seed travels in Raft, so the existing authenticator entry works. `infra login` takes Touch ID, then GitHub through Dex (the approval screen shows), then the authenticator code. With the restored OpenBao-to-Dex secret in `VAULT_OIDC_CLIENT_SECRET`, Dex accepts the login. If no authenticator entry is left, recover a root token instead ([Root recovery](#root-recovery-from-the-unseal-share)), then re-enrol. Re-enrolling applies the configuration, which writes the OIDC client secret into the store, so it needs `VAULT_OIDC_CLIENT_SECRET` from the kit. The checkout CLI runs with `--env-file=/dev/null`, so no `.env` is read: give the secret to that one command, from a hidden prompt, and clear it afterwards. The CLI passes it to the configure script through the script's environment (the root token is asked for at its own hidden prompt), and neither goes into argv:

   ```bash
   read -rs -p 'OIDC client secret (from the kit): ' VAULT_OIDC_CLIENT_SECRET; echo
   VAULT_OIDC_CLIENT_SECRET="$VAULT_OIDC_CLIENT_SECRET" bun --env-file=/dev/null packages/cli/src/cli.ts vault configure --root --reenrol
   unset VAULT_OIDC_CLIENT_SECRET
   ```

   Then log in with the new seed ([TOTP](#totp-enrolment-and-lost-phone)) and continue with step 5. Every other restore-time command needs no kit secret in its environment: `login`, `vault unseal` (hidden prompt), `vault status`, `vault snapshot-token`, `auth revoke-all` and `vault configure --revoke-root` use the session, a prompt or the SSH agent. Provisioning and `bun run deploy:vault` read their inputs (`VAULT_HOST`, `VAULT_DEX_GITHUB_CLIENT_ID`, `VAULT_DEX_GITHUB_CLIENT_SECRET`, `VAULT_OIDC_CLIENT_SECRET`) from the checkout's `.env`, set from the kit as in the setup above.

5. **Retire a recovered root token.** Skip this step when you logged in with a TOTP code. After the recovery work is done:

   ```bash
   infra vault configure --revoke-root
   ```

   It revokes the token (`auth/token/revoke-self`) and requires a 403 on a follow-up request with the same token before it says "revoked". Revoke-all cannot do this: its accessor sweep skips the caller, and revoking the `auth/oidc` prefix does not cover a root token.

6. **Put the replacement droplet on certificate trust, revoke everything minted before the restore, verify, then open 443.**

   The new droplet trusts no CA: the trust lives in `/etc/ssh` on the host's own disk, which the data volume does not carry, and the deploy reconcile leaves a host without trust alone. With the vault host's flag on, `vault snapshot-token --address` signs an operator certificate that this host refuses, and loading the kit key into the agent does not change that, because the command presents the certificate and nothing else. So install trust first, over the kit key, while 443 is still closed:

   ```bash
   ssh-add <kit-key-file>                                                 # the kit key, in the agent
   C install-trust --app vault --host <droplet-ip> --static --plan       # read what it will do
   C install-trust --app vault --host <droplet-ip> --static
   ```

   `C` is the shell function defined in [cert-ssh-cutover.md](cert-ssh-cutover.md#the-tool) (`bun --env-file=/dev/null packages/cli/scripts/cert-cutover.ts "$@"`, run from the checkout). `--static` forces the pinned static path whatever the host's flag says, and runs `ssh -F /dev/null`, so no user ssh config is read: what it offers is the ssh-agent's keys (the kit key you loaded) and ssh's default identity files, and no certificate. Host keys come from the repo's `.github/known_hosts` with `StrictHostKeyChecking=yes` and `HostKeyAlias=vault.fro.bot` (the host is given by address). The run prints that it used the static path and what it offered. It still fetches the CA public key from `https://vault.fro.bot/v1/ssh/public_key`, so it needs the store unsealed (step 4) and `vault.fro.bot` leading to the forward (the hosts entry and the ssh forward from step 3): port 443 is closed at the firewall, and the fetch goes through them with TLS validated by Caddy's restored certificate. The restored store signs with the CA it held when the snapshot was taken, which is the one the other hosts trust unless the CA was rotated since: if it was, finish the [CA rotation](#ca-rotation) host by host. Pass: `PASS the host trusts the CA (installed over the static path), and a second run changes nothing`. The kit key stays in `authorized_keys`; nothing else is touched. If it prints that the store gave no CA key, the store is still sealed or the forward is not up: fix that, do not continue.

   Then:

   ```bash
   infra auth revoke-all
   infra login                                  # a fresh login: TOTP code again
   infra vault snapshot-token --address <droplet-ip>
   ```

   Revoke-all ends every token, status tokens and the host snapshot token included, and your own session last; the fresh login is what reissues the snapshot token (over a certificate, now that the host trusts the CA), and the snapshot it runs writes a new marker. Every check below passes while the access path (the hosts entry and the forward) is still in place. In this order:

   1. A TOTP login works (the login above).
   2. Signing works. With the vault host's flag on (it ships on), the `infra vault snapshot-token --address <droplet-ip>` run above is the proof: it signed an operator certificate (Touch ID), presented it to the restored host and the host accepted it. Confirm from the host's own journal that the login was a certificate and not the kit key (the `install-trust --static` login before it is a plain `ED25519` line, without `-CERT`):

      ```bash
      vault_ssh "journalctl -u ssh -u sshd --since '-15 min' --no-pager -o cat | grep -E '^Accepted publickey for root .*ED25519-CERT'"
      ```

      It must print at least one line, and the snapshot-token command must have succeeded. Both together count as the operator-certificate proof. Optionally also run an operator-tier command on another host that is cut over to certificate trust (its flag in `packages/cli/src/lib/cert-hosts.ts` is on), for example `bun --env-file=/dev/null packages/cli/src/cli.ts gateway logs --tail 1` for the gateway: it signs an operator certificate and asks for Touch ID, the store is reached through the forward, and the other host's name is not affected by the hosts entry. `gateway status` does not count: it uses the status tier, which signs with a different role. The log line it prints can carry sensitive content, so clear the terminal afterwards. `infra auth reads <accessor>` connects to the vault host by name, so it cannot run here: do not use it for this check. If the vault host's flag is off in your checkout and no other host is on, nothing in this restore exercises signing: record that, and do not count it as passed.
   3. Audit writes: `infra vault status` reads `Audit: writable`.
   4. The snapshot marker was written after the restore started. `Snapshot: fresh` alone is not enough: a restored volume carries the marker of the snapshot it came from. Compare it with the time recorded in step 1:

      ```bash
      MARKER=$(vault_ssh 'cat /mnt/vault/marker/snapshot-marker')
      ( [[ "$MARKER" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] && [[ "$MARKER" > "$RESTORE_START" ]] \
        || { echo "REFUSED: marker '$MARKER' is not newer than the restore start $RESTORE_START. Stop here."; exit 1; } ) \
        && echo "OK: marker $MARKER is newer than $RESTORE_START"
      ```

   5. The recovered root token, if there was one, is dead: a request with it returned 403 in step 5.

   Do not continue past a failed check. Only when all pass, remove the access path and open the firewall:

   ```bash
   sudo sed -i.bak '/ vault\.fro\.bot$/d' /etc/hosts        # check /etc/hosts afterwards; delete the .bak
   # stop the ssh forward (Ctrl-C in its terminal), flush the resolver cache as above
   FW_ID=$(doctl compute firewall list --format ID,Name --no-header | awk '$2 == "vault-fw" {print $1}')
   doctl compute firewall add-rules "$FW_ID" --inbound-rules "protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0"
   infra vault status
   ```

   `vault status` now reads over the public route. Then dispatch a volume backup ([Dispatch a backup by hand](#dispatch-a-backup-by-hand)): the backup snapshots whichever `vault-data` or `vault-data-*` volume is attached to the droplet, so it follows the restore volume. Keep the old volume (if any) until the new host has run a full day. A restore from an older snapshot brings back the seed it held: if the seed was rotated since, rotate it again ([TOTP](#totp-enrolment-and-lost-phone)).

### Interrupted restore

A restored store is never rebuilt on a failure: the volume holds the store. Provisioning with `VAULT_RESTORE_UUID` and `VAULT_DATA_VOLUME` set is safe to run again only while all of these hold:

- one droplet is named `vault`, and it is the one this restore made (not the old one: rename and power off the old droplet as in step 1);
- the volume named by `VAULT_DATA_VOLUME` shows `ext4` and the label `vault-data`, and is either unattached or attached to that droplet;
- no other `vault-data*` volume is attached to that droplet;
- `vault-fw` shows exactly one inbound rule, port 22. Outside restore mode, an initialised store with a 443 rule counts as provisioned and provisioning starts Caddy; restore mode never starts Caddy, and refuses before any SSH if any attached firewall admits 443.

Check them with `doctl compute droplet list --format ID,Name`, `doctl compute volume list --region nyc1 --format ID,Name,FilesystemType,FilesystemLabel,DropletIDs` and `doctl compute firewall get "$FW_ID"`. Stop, and do not run provisioning again, when the volume's identity or attachment is ambiguous: two volumes match, a volume is attached to a droplet you do not expect, an attach ended with `Could not confirm the attach`, or the listing does not show the volume. Settle it by hand first, by volume ID in the DigitalOcean console.

If the filesystem UUID check fails, `docker compose down` first. If `vault-fw` shows a 443 rule before step 6, remove it with `doctl compute firewall remove-rules` and read the rules back as in step 1.

### Rehearsal

A rehearsal restores the latest volume snapshot onto a throwaway droplet while production (`vault`, `vault-data`, `vault-fw`, `vault.fro.bot`) keeps serving. It reaches the copy by IP address only, over `ssh -F /dev/null` with a temporary `known_hosts`, and runs its checks on the box. Nothing in it uses the name `vault.fro.bot`.

**Forbidden:** `/etc/hosts` edits, the ssh forward, `bun run deploy:vault`, `infra login`, `infra auth revoke-all`, `vault configure`, `vault snapshot-token` (each reaches a store by hostname, so it can land on production), any action on another host, CA rotation, step 6's `add-rules`, and opening 443 on any firewall. It changes no production droplet, volume, firewall rule or DNS record.

1. **Record production, mark the start, name the copy.**

   ```bash
   PROD_DROPLET_ID=$(doctl compute droplet list --format ID,Name --no-header | awk '$2 == "vault" {print $1}')
   PROD_FW_ID=$(doctl compute firewall list --format ID,Name --no-header | awk '$2 == "vault-fw" {print $1}')
   PROD_VOLUME_ID=$(doctl compute volume list --format ID,Name,DropletIDs --no-header | awk -v d="[$PROD_DROPLET_ID]" '$3 == d {print $1}')
   PROD_IP=$(doctl compute droplet get "$PROD_DROPLET_ID" --format PublicIPv4 --no-header)
   PROD_RULES=$(doctl compute firewall get "$PROD_FW_ID" --format InboundRules --no-header)
   UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   ( [[ "$PROD_DROPLET_ID" =~ ^[0-9]+$ ]] && [[ "$PROD_FW_ID" =~ $UUID_RE ]] && [[ "$PROD_VOLUME_ID" =~ $UUID_RE ]] && [ -n "$PROD_IP" ] \
     || { echo "REFUSED: production is not fully recorded (a droplet ID, two UUIDs and an IP). Stop here."; exit 1; } ) && echo "OK: $PROD_DROPLET_ID $PROD_VOLUME_ID $PROD_FW_ID $PROD_IP"

   RESTORE_START=$(date -u +%Y-%m-%dT%H:%M:%SZ); export RESTORE_START
   DATE=$(date -u +%Y%m%d)
   export VAULT_DROPLET_NAME=vault-rehearsal-$DATE VAULT_FIREWALL_NAME=vault-fw-rehearsal-$DATE VAULT_DATA_VOLUME=vault-data-rehearsal-$DATE
   ( for n in "$VAULT_DROPLET_NAME" "$VAULT_FIREWALL_NAME" "$VAULT_DATA_VOLUME"; do
       case "$n" in vault|vault-fw|vault-data) echo "REFUSED: $n is a production name. Stop here."; exit 1;; esac
     done
     case "$VAULT_DATA_VOLUME" in vault-data-rehearsal-?*) ;; *) echo "REFUSED: the volume must start with vault-data-rehearsal-. Stop here."; exit 1;; esac ) \
     && echo "OK: no rehearsal name is a production name"
   ```

   With `VAULT_RESTORE_UUID` set, a droplet name or a firewall name turns provisioning into rehearsal mode, and then all three names must be set, valid and not production's: it refuses before any cloud call, naming the one that is missing. A droplet or firewall name is `vault-<lower-case words>`, and the data volume is `vault-data-rehearsal-<words>`. That prefix is reserved: rehearsal mode refuses any other volume name (a `vault-data-restore-<date>` volume may be a production rollback copy), and an ordinary restore refuses the prefix, naming the two variables it lacks.

2. **Make the volume.** Run step 1's snapshot lookup, volume creation and listing as written; they use only `$VAULT_DATA_VOLUME`. Skip its rename, power-off, `vault` name check and 443 removal, and step 2's DNS bullet: production keeps its name, its firewall and its record. Record the volume's ID now, when it has just been created; teardown deletes this ID and no other:

   ```bash
   REH_VOLUME_ID=$(doctl compute volume list --format ID,Name --no-header | awk -v n="$VAULT_DATA_VOLUME" '$2 == n {print $1}')
   ( [[ "$REH_VOLUME_ID" =~ $UUID_RE ]] && [ "$REH_VOLUME_ID" != "$PROD_VOLUME_ID" ] \
     || { echo "REFUSED: the volume ID is not one new UUID, or is production's. Stop here."; exit 1; } ) && echo "OK: recorded volume $REH_VOLUME_ID"
   ```

3. **Provision the copy.** The kit key goes in the agent (`ssh-add <kit-key-file>`, then `ssh-add -l` must show it). Rehearsal mode has no certificate and offers the agent's keys; with many keys loaded, give the one command `VAULT_SSH_KEY="$(cat <kit-key-file>)"` instead (an unencrypted key file only).

   ```bash
   export VAULT_RESTORE_UUID=<filesystem UUID from the kit>
   bun run provision:vault
   ```

   Right after provisioning, record the droplet's and the firewall's IDs, while they are the ones it just created. Teardown deletes these IDs and no other, never the result of a later lookup by name:

   ```bash
   REH_DROPLET_ID=$(doctl compute droplet list --format ID,Name --no-header | awk -v n="$VAULT_DROPLET_NAME" '$2 == n {print $1}')
   REH_FW_ID=$(doctl compute firewall list --format ID,Name --no-header | awk -v n="$VAULT_FIREWALL_NAME" '$2 == n {print $1}')
   ( [[ "$REH_DROPLET_ID" =~ ^[0-9]+$ ]] && [[ "$REH_FW_ID" =~ $UUID_RE ]] && [ "$REH_DROPLET_ID" != "$PROD_DROPLET_ID" ] && [ "$REH_FW_ID" != "$PROD_FW_ID" ] \
     || { echo "REFUSED: a rehearsal ID is missing, malformed or production's. Stop here."; exit 1; } ) && echo "OK: recorded droplet $REH_DROPLET_ID and firewall $REH_FW_ID"
   ```

   Provisioning skips the DNS check, creates `$VAULT_DROPLET_NAME` and `$VAULT_FIREWALL_NAME` (port 22 only), connects by the IP `doctl` reports, and pins that address's host keys in a temporary `known_hosts` under a new 0700 directory. It prints the file's path; stop at the fingerprint prompt and compare each key with the DigitalOcean console. It never touches `.github/known_hosts`. A rerun makes a new file: use the path of the last run, and delete the others as in step 5. Then define the helper:

   ```bash
   KH=<path printed by provisioning>
   COPY_IP=$(doctl compute droplet get "$VAULT_DROPLET_NAME" --format PublicIPv4 --no-header)
   ( [ -n "$COPY_IP" ] && [ "$COPY_IP" != "$PROD_IP" ] || { echo "REFUSED: the copy's IP is empty or production's. Stop here."; exit 1; } ) && echo "OK: $COPY_IP"
   copy_ssh() {
     local tty=(); if [ "${1:-}" = -t ]; then tty=(-t); shift; fi
     ssh -F /dev/null "${tty[@]}" -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes root@"$COPY_IP" "$@"
   }
   ```

   The host allows six new SSH connections per 30 seconds (`ufw limit 22/tcp`): prefer one session to many commands.

4. **Checks, on the box.** Every command below goes through `copy_ssh`; `bao` runs inside the `openbao` container against its own listener (`BAO_ADDR` is `http://127.0.0.1:8200` there). Secrets are typed at hidden prompts and travel over ssh stdin or the remote session, never argv.

   1. **Unseal with the kit share.** The share is read at a hidden prompt and piped to `bao` over stdin. If `bao` rejects a piped share, type it at its own hidden prompt instead (`copy_ssh -t 'cd /opt/vault && docker compose exec openbao bao operator unseal'`):

      ```bash
      read -rs -p 'Unseal share (from the kit): ' SHARE; echo
      printf '%s\n' "$SHARE" | copy_ssh 'cd /opt/vault && docker compose exec -T openbao bao operator unseal'
      unset SHARE
      copy_ssh 'cd /opt/vault && docker compose exec -T openbao bao status -format=json'      # "sealed": false
      ```

   2. **The marker is the snapshot's own.** A restored volume carries the marker of the snapshot it came from, and the copy has no snapshot service (the deploy installs it and `vault snapshot-token` gives it a token, both forbidden here), so nothing on the copy refreshes it. Read it on the box; it must be a timestamp older than `RESTORE_START`:

      ```bash
      MARKER=$(copy_ssh 'cat /mnt/vault/marker/snapshot-marker')
      ( [[ "$MARKER" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] && [[ "$MARKER" < "$RESTORE_START" ]] \
        || { echo "REFUSED: marker '$MARKER' is not an older timestamp than $RESTORE_START. Stop here."; exit 1; } ) \
        && echo "OK: marker $MARKER predates the restore"
      ```

   3. **Root recovery, then the checks that use the root token.** The rehearsal runs its own recovery exchange, so the root token is decoded into a shell variable on the copy and never printed. Open one session with `copy_ssh -t`, run `cd /opt/vault`, and do [Root recovery](#root-recovery-from-the-unseal-share) steps 1 and 2 as written (add the listener; restart and unseal). Then, in place of step 3, decode the token into the variable (the share is typed at a hidden prompt; nothing here echoes the OTP, the encoded token or the root token):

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
      BAO_TOKEN=$(printf '{"encoded_token":"%s","otp":"%s"}' "$encoded" "$otp" | bao_api -X POST -d @- http://127.0.0.1:8210/v1/sys/decode-token | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['token'])")
      export BAO_TOKEN; unset attempt nonce otp result encoded
      [ -n "$BAO_TOKEN" ] && echo "OK: a root token is held in BAO_TOKEN (not shown)"
      ```

      If the exchange fails midway, cancel the attempt (`bao_api -X DELETE http://127.0.0.1:8210/v1/sys/generate-root/attempt`) before another try. Then do Root recovery step 4 as written (remove the listener, restart, unseal again; the token survives a restart) and, still in the same session, run the checks. They print only pass or fail:

      ```bash
      bao() { docker compose exec -T -e BAO_TOKEN openbao bao "$@"; }
      verify_revoked() {      # OK only for a real HTTP 403 on a lookup with the revoked token
        local out
        if out=$(bao token lookup 2>&1 >/dev/null); then echo "FAIL: the token still works."; return 1
        elif printf '%s' "$out" | grep -Eq '^Code: 403\.'; then echo "OK: the revoked root token gets HTTP 403"
        else echo "UNCERTAIN: not an HTTP 403 (a transport or CLI error). Not counted: fix the cause, then run verify_revoked again."; return 2; fi
      }
      revoke_root() {         # the revoke must exit 0 before a 403 counts
        bao token revoke -self >/dev/null || { echo "FAIL: revoke -self failed, so the token may be alive. Run revoke_root again."; return 1; }
        verify_revoked
      }
      rehearsal_checks() {    # every authenticated check passes before anything is revoked
        bao read -format=json kv/data/config/hosts >/dev/null || { echo "FAIL: the KV read failed (a rejected token, or an unreadable store). Nothing was revoked."; return 1; }
        echo "OK: kv/data/config/hosts is readable"      # exit status only: the record is not shown
        bao token lookup >/dev/null || { echo "FAIL: the token does not authenticate (lookup). Nothing was revoked."; return 1; }
        echo "OK: the token authenticates"
        docker compose exec -T -e BAO_TOKEN openbao sh -c 'bao operator raft snapshot save /tmp/rehearsal.snap && ls -l /tmp/rehearsal.snap && rm -f /tmp/rehearsal.snap' \
          || { echo "FAIL: the Raft snapshot failed. Nothing was revoked."; return 1; }
        echo "OK: a Raft snapshot was taken and removed"
        revoke_root
      }
      if rehearsal_checks; then unset BAO_TOKEN; echo "PASS: every check printed OK. Leaving the session."; exit
      else echo "NOT PASSED. The session is still open and BAO_TOKEN is still set: rerun rehearsal_checks, revoke_root or verify_revoked as the message says, or unset BAO_TOKEN and tear the copy down. Do not record a pass."; fi
      ```

      The snapshot is written in the container's `/tmp`, never on the data volume, and removed. `bao token lookup` with no argument looks up the token in `BAO_TOKEN`, and its output is discarded. A KV read, a lookup or a snapshot that fails stops the block before the revoke, so a rejected token is never reported as revoked; a 403 counts only after `revoke -self` exited 0. The block leaves the session only on `PASS`. On `FAIL` after the revoke, the root token may still be alive: retry `revoke_root`, or `unset BAO_TOKEN` and tear the copy down. Do not record a pass without the `PASS` line.

   `C install-trust --static` is not part of a rehearsal. It pins from the repo's `known_hosts` under the name `vault.fro.bot` (`hostKeyAliasFor`, `packages/cli/scripts/cert-cutover.ts`) and fetches the CA key from `https://vault.fro.bot` (`SSH_CA_PUBLIC_KEY_URL`, `packages/shared/server/ssh-ca-reconcile.ts`), so it cannot use the temporary file and would read production's endpoint.

5. **Tear down by the IDs recorded at creation.** Teardown deletes `REH_DROPLET_ID`, `REH_FW_ID` and `REH_VOLUME_ID`, which steps 2 and 3 recorded, and a fresh lookup by name is only a cross-check. It aborts before any delete unless all three `PROD_*` IDs from step 1 and all three `REH_*` IDs are set and well formed (a droplet ID is digits, the other four are UUIDs), no rehearsal ID is a production ID, the names carry the rehearsal prefixes, and each name still resolves to its recorded ID. `doctl` asks for confirmation on each delete; keep that prompt. After a partial delete the cross-check refuses a rerun: delete the rest by their recorded IDs in the DigitalOcean console.

   ```bash
   ( UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     fail() { echo "REFUSED: $1. Nothing deleted."; exit 1; }
     [[ "$PROD_DROPLET_ID" =~ ^[0-9]+$ ]] || fail "PROD_DROPLET_ID is unset or not a droplet ID"
     [[ "$PROD_FW_ID" =~ $UUID_RE ]] || fail "PROD_FW_ID is unset or not a UUID"
     [[ "$PROD_VOLUME_ID" =~ $UUID_RE ]] || fail "PROD_VOLUME_ID is unset or not a UUID"
     [[ "$REH_DROPLET_ID" =~ ^[0-9]+$ ]] || fail "REH_DROPLET_ID is unset or not a droplet ID"
     [[ "$REH_FW_ID" =~ $UUID_RE ]] || fail "REH_FW_ID is unset or not a UUID"
     [[ "$REH_VOLUME_ID" =~ $UUID_RE ]] || fail "REH_VOLUME_ID is unset or not a UUID"
     [ "$REH_DROPLET_ID" != "$PROD_DROPLET_ID" ] && [ "$REH_FW_ID" != "$PROD_FW_ID" ] && [ "$REH_VOLUME_ID" != "$PROD_VOLUME_ID" ] \
       || fail "a rehearsal ID equals a production ID"
     case "$VAULT_DROPLET_NAME" in vault-rehearsal-?*) ;; *) fail "VAULT_DROPLET_NAME lacks the vault-rehearsal- prefix";; esac
     case "$VAULT_FIREWALL_NAME" in vault-fw-rehearsal-?*) ;; *) fail "VAULT_FIREWALL_NAME lacks the vault-fw-rehearsal- prefix";; esac
     case "$VAULT_DATA_VOLUME" in vault-data-rehearsal-?*) ;; *) fail "VAULT_DATA_VOLUME lacks the vault-data-rehearsal- prefix";; esac
     [ "$(doctl compute droplet list --format ID,Name --no-header | awk -v n="$VAULT_DROPLET_NAME" '$2 == n {print $1}')" = "$REH_DROPLET_ID" ] \
       || fail "the droplet named $VAULT_DROPLET_NAME is not the recorded one"
     [ "$(doctl compute firewall list --format ID,Name --no-header | awk -v n="$VAULT_FIREWALL_NAME" '$2 == n {print $1}')" = "$REH_FW_ID" ] \
       || fail "the firewall named $VAULT_FIREWALL_NAME is not the recorded one"
     [ "$(doctl compute volume list --format ID,Name --no-header | awk -v n="$VAULT_DATA_VOLUME" '$2 == n {print $1}')" = "$REH_VOLUME_ID" ] \
       || fail "the volume named $VAULT_DATA_VOLUME is not the recorded one"
     doctl compute droplet delete "$REH_DROPLET_ID" && doctl compute firewall delete "$REH_FW_ID" && doctl compute volume delete "$REH_VOLUME_ID" )
   ```

   Then delete the temporary `known_hosts` file provisioning printed, and only that file (repeat the command with each path an earlier run printed):

   ```bash
   ( KD=$(cd "$(dirname "$KH")" && pwd -P) && T=$(cd "${TMPDIR:-/tmp}" && pwd -P) && REPO=$(git rev-parse --show-toplevel) \
     && [ "$(basename "$KH")" = known_hosts ] && [ -f "$KH" ] && [ ! -L "$KH" ] && [ ! -L "$(dirname "$KH")" ] \
     && [ "$(dirname "$KD")" = "$T" ] && case "$(basename "$KD")" in vault-rehearsal-??????) true;; *) false;; esac \
     && case "$KD/" in "$REPO"/*) false;; *) true;; esac \
     && rm -f "$KD/known_hosts" && rmdir "$KD" && echo "OK: deleted $KD" \
     || { echo "REFUSED: $KH is not a rehearsal known_hosts file made by provisioning. Nothing deleted."; exit 1; } )
   ```

   The check requires the exact file name `known_hosts`, a directory that is a direct child of the system temp directory with the `vault-rehearsal-` prefix and six random characters (what provisioning makes), no symlink in either, and nothing inside the repository.

6. **Final production check.** Droplet, volume and firewall must be as recorded, DNS must lead to production, and production must answer. These are reads:

   ```bash
   doctl compute droplet get "$PROD_DROPLET_ID" --format ID,Name,PublicIPv4,Status --no-header     # vault, $PROD_IP, active
   doctl compute volume list --format ID,Name,DropletIDs --no-header | grep -F "$PROD_VOLUME_ID"      # still attached to $PROD_DROPLET_ID
   [ "$(doctl compute firewall get "$PROD_FW_ID" --format InboundRules --no-header)" = "$PROD_RULES" ] && echo "OK: vault-fw unchanged"
   dig +short vault.fro.bot                                                                          # $PROD_IP
   curl -fsS https://vault.fro.bot/v1/sys/seal-status                                                # "sealed": false
   git status --short .github/known_hosts                                                            # prints nothing
   ```

   Record the rehearsal in the [table below](#restore-rehearsal).

   **Resuming a rehearsal** (a new shell, or a rerun after a failure): re-export everything below from your records (the IDs also show in the DigitalOcean console; never fill the `PROD_*` or `REH_*` IDs from a fresh lookup by name), then rerun step 3's helper block for `COPY_IP` and `copy_ssh`. Provisioning needs all three names and the UUID; with any missing it refuses (the reserved volume prefix stops it becoming an ordinary restore) and never guesses.

   ```bash
   ssh-add <kit-key-file>
   DATE=<yyyymmdd of the original run>
   export VAULT_DROPLET_NAME=vault-rehearsal-$DATE VAULT_FIREWALL_NAME=vault-fw-rehearsal-$DATE VAULT_DATA_VOLUME=vault-data-rehearsal-$DATE
   export VAULT_RESTORE_UUID=<filesystem UUID from the kit>
   export RESTORE_START=<the original RESTORE_START>
   PROD_DROPLET_ID=<recorded in step 1>  PROD_FW_ID=<recorded in step 1>  PROD_VOLUME_ID=<recorded in step 1>  PROD_IP=<recorded in step 1>
   REH_VOLUME_ID=<recorded in step 2>  REH_DROPLET_ID=<recorded in step 3>  REH_FW_ID=<recorded in step 3>
   KH=<path printed by the last provisioning run>
   ```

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

5. **Use the root token only for the recovery work**, entered at a hidden prompt (`vault configure --root ...`, which reads it that way; its apply needs `VAULT_OIDC_CLIENT_SECRET` in that one command's environment, as in the Restore, step 4). Then retire it: `bun packages/cli/src/cli.ts vault configure --revoke-root`, and see the 403 it requires. Do not leave a recovered root token alive.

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

## Per-host cutover checklist

Every host `infra` connects to, this one included, moves from a workstation static key to certificates signed by this store's SSH CA. The full sequence, the tool and the recorded checks for every host are in [cert-ssh-cutover.md](cert-ssh-cutover.md). Do the vault host first: the CA lives here, and the other hosts' trust needs this store unsealed (the CA public key endpoint answers only while it is).

The vault host trusts its own CA like every other host. Its kit key stays in `authorized_keys` as the break-glass path, and only the CI deploy key rotates. Afterwards the kit key and the CI deploy key are the only static keys on this host; every other host keeps only its CI deploy key. None is on the workstation.

Status as of 2026-12-09: the vault host is cut over; every step is done. The recorded results are in `cert-ssh-cutover.md` (Recorded checks, vault).

1. [x] Before: the store is unsealed, `I login` and `I auth status-token issue` are done, and a CI deploy has passed since the last change (`I vault status`).
2. [x] Install trust beside the existing keys: `C install-trust --app vault --plan`, then without `--plan`. Pass: the second run says UNCHANGED. The kit key and the CI deploy key still work. (2026-12-08)
3. [x] `C verify --app vault`. Pass: an operator login, a status login that runs only the status script, no pty and no forwarding, and `sshd -T` reports the status account's settings. Then flip `CERT_HOSTS.vault` to `true` in `packages/cli/src/lib/cert-hosts.ts` in a PR. (verify 2026-12-08; flag merged in #2266)
4. [x] Rotate the CI deploy key: `C rotate-deploy-key --app vault`. It sets the `vault` Environment secret `VAULT_SSH_KEY`. The new public key sits beside the old one, which is the kit key.
5. [x] Prove both paths, local first: `L vault deploy --local` (`L`, not `I`: a local deploy needs the repo `.env`), then `C logins --app vault --serial N --after-cursor '<cursor>'` (quoted: a cursor holds semicolons), with the serial and journal cursor that deploy printed (a login of that certificate and no static key after the cursor), then `I vault deploy` (approve the Environment). Each deploy ends with `CA trust (vault): UNCHANGED`.
6. [x] Retire the static keys: `C keys list --app vault`, then `C keys retire --app vault --keep SHA256:<new CI key>,SHA256:FnAsf/Pr14xs8FvLP969ehAvsdccLLRn7x7G6w9wTAQ`. The second is the kit key, the original provisioning deploy key, so after the rotation the host holds exactly the two and `keys retire` has nothing to remove. Anything else it lists (the key the provider injected, an old workstation key) is dropped.
7. [x] `C static-refused --app vault` with the workstation keys still in the agent or `~/.ssh` and the kit key unloaded (it is authorized by design, so it must not be among the keys compared; `ssh-add -d <kit-key-file>.pub`, then `ssh-add -l -E sha256 | grep -cF "$KIT_FP"` prints `0`), delete the workstation copies, then `C expired --app vault`, then one more CI deploy and one `L vault deploy --local`.
8. [x] Vault only: `I auth reads <accessor>` finds a known read over an operator-certificate session, and `C keys list --app vault` still shows the kit key. Test a kit-key login (`ssh-add <kit-key-file>`, then the helper at the top of this runbook) after anything changes `authorized_keys`. Afterwards remove the kit key from the agent and its `VAULT_SSH_KEY` line from `.env`: `ssh-add -d <kit-key-file>.pub` (a bare `ssh-add -d` removes the default identities, not this key), then check it is gone, with `KIT_FP` the kit key's fingerprint (`KIT_FP=$(ssh-keygen -lf <kit-key-file>.pub | awk '{print $2}')`): `ssh-add -l -E sha256 | grep -cF "$KIT_FP"` must print `0`. A gpg-agent that holds the key as its own copy is not touched by `ssh-add -d`: disable it in `sshcontrol` as in [the gpg-agent note](../solutions/integration-issues/ssh-i-with-addkeystoagent-fills-gpg-agent-2026-12-09.md).

`C` is the shell function `bun --env-file=/dev/null packages/cli/scripts/cert-cutover.ts "$@"`, `I` is `bun --env-file=/dev/null packages/cli/src/cli.ts "$@"` and `L` is `bun packages/cli/src/cli.ts "$@"`, the same CLI with the repo `.env` loaded, for `--local` deploys only (defined in `cert-ssh-cutover.md`), all run from the checkout (never `bunx`). Record each check in the table in `cert-ssh-cutover.md`. If the certificate path breaks after step 6, the kit key is the way in; `authorized_keys.retired-<time>` beside `authorized_keys` holds the file as it was.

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

3. **The vault host first.** Install the new public key on it (`/etc/ssh/infra-ca.pub`) without a certificate: every host trusts only the OLD CA, so a certificate signed by the new one is refused everywhere, and `install-trust` without `--static` (which follows the host's flag) would sign with the new CA and be refused too. The host side is the CA-trust installer in `packages/shared/server/ssh-ca-trust.ts`. `C` and `I` are the shell functions in [cert-ssh-cutover.md](cert-ssh-cutover.md#the-tool), run from the checkout. The CA key is fetched from the store by name (public, no token), so the store being up is enough:

   ```bash
   ssh-add <kit-key-file>
   C install-trust --app vault --static          # the kit key, over the agent; ssh -F /dev/null, so no user ssh config
   I login                                       # step 1 ended every session: a fresh login (Touch ID, GitHub, authenticator code)
   I auth status-token issue --replace           # step 1 also revoked the status token; the old file holds a dead one
   C verify --app vault                          # a fresh operator and status certificate under the NEW CA
   ```

   `verify` opens the status identity before any SSH check, so it needs the new status token; `--replace` is the form because the file still exists (a plain `issue` refuses to overwrite it), and it works when the old token is already revoked. Pass: every `verify` step passes, including the sshd journal showing `ED25519-CERT` for the key it signed. Add `--consumer <name> --replace` for any other consumer file you use.

4. **Every other host.**

   - **A host on certificates** has no static key on the workstation (its cutover retired them), so reach it the way CI does: its deploy runs the same installer in reconcile mode over the injected CI deploy key, which writes the store's current CA key. `I <app> deploy` (approve the Environment; it ships `main` as usual), then `C verify --app <app>`. A host whose workstation static key still works can take `C install-trust --app <app> --static` instead.
   - **A host not yet cut over** takes `C install-trust --app <app>` as usual: its flag is off, so the run is static anyway.

   What happens to the old CA's certificates: `install-trust` and every deploy reconcile write the store's current key as the **only** line of `/etc/ssh/infra-ca.pub`. There is no overlap. From the moment a host takes the new key it refuses every certificate the old CA signed; the old CA is gone from the store after step 2, so none can be issued, and one issued before expires within 5 minutes 30 seconds. Until a host takes the new key it refuses every new certificate: its flag-on commands (`status`, `logs`, `--local` deploys) fail during that window, and the static routes above are how you reach it. Keeping both keys by hand (the new line beside the old one) works only until the next `install-trust` or deploy on that host, which rewrites the file with the current key alone.

5. **Reissue the host snapshot token.** Step 1's revoke-all revoked it, so the snapshot timer fails and the marker goes stale after 36 hours. It needs the operator session from step 3 and the vault host trusting the new CA (step 3), because the command signs an operator certificate for the host. Record the time first, then reissue ([Snapshot token reissue](#snapshot-token-reissue)):

   ```bash
   ROTATION_SNAPSHOT_START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
   I vault snapshot-token
   I vault status
   MARKER=$(vault_ssh 'cat /mnt/vault/marker/snapshot-marker')
   ( [[ "$MARKER" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] && [[ "$MARKER" > "$ROTATION_SNAPSHOT_START" ]] \
     || { echo "REFUSED: marker '$MARKER' is not newer than $ROTATION_SNAPSHOT_START. Stop here."; exit 1; } ) \
     && echo "OK: marker $MARKER is newer than $ROTATION_SNAPSHOT_START"
   ```

   Pass: the command ends without an error, `vault status` reads `Snapshot: fresh`, and the marker is newer than the recorded start (`fresh` alone is not enough: a marker written before the revoke-all is still inside the 36 hours).

6. Retire the root token (`vault configure --revoke-root`). Verify a certificate login on every other host with `C verify --app <app>` (the vault host's was step 3), one at a time.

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
3. Reissue status tokens where they were in use: `infra auth status-token issue --replace` (the old file is still there, holding a revoked token, so a plain `issue` refuses; `--replace` also works when the old token is already gone). Add `--consumer <name>` for a consumer other than the default.

Revoke-all does not revoke a root token. A root token is retired with `vault configure --revoke-root`.

To find what a token read before it was revoked: `bunx @marcusrbrown/infra auth reads <accessor>`. It opens an operator-certificate SSH session to the vault host (one Touch ID prompt for the whole command) and refuses if the vault flag is off in your checkout. A `partial` answer means rotated audit files or a restored snapshot hide some records: rotate everything the token's policy could read.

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

Record each [rehearsal](#rehearsal) here. A rehearsal passes only when every check of its step 4 printed `OK` over the copy's IP (the unseal with the kit share, the recovery of a root token from that share, the readable `kv/data/config/hosts`, the Raft snapshot, a marker older than the restore start, and the recovered root token dead with HTTP 403), and its teardown and final production check came back clean. It does not cover a TOTP login, certificate signing or revoke-all: those reach the store by its hostname, so only a real [Restore](#restore) covers them.

| Date | Snapshot | Step 4 checks (all OK) | Production unchanged | Notes |
| ---- | -------- | ---------------------- | -------------------- | ----- |
|      |          |                        |                      |       |
