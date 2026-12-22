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

`https://vault.fro.bot` answers five things, all through Caddy:

| Route                            | Answer                                                              |
| -------------------------------- | ------------------------------------------------------------------- |
| `/v1/sys/init`, `/v1/sys/init/*` | 403 for every method                                                |
| `/snapshot-marker`               | one UTC timestamp, the last successful Raft snapshot; 404 when none |
| `/failed-units`                  | a UTC timestamp and the number of failed systemd units; no names    |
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

It reads public HTTPS with no token: `Store` (unsealed, sealed, uninitialized, unreachable), `Audit` (writable or blocked), `Snapshot` (the age of the last Raft snapshot from `/snapshot-marker`, also while the store is sealed) and `Failed units` (how many systemd units have failed on the host, from `/failed-units`). It exits 1 when the store is not usable, when the snapshot is stale (older than 36 hours), missing or unreadable, or when the failed-unit count is above 0 or unknown. `--json` prints `{ok, state, audit, snapshot, failedUnits}`.

`Failed units` is counted once a day by the snapshot service, before the snapshot. Above 0: `bunx @marcusrbrown/infra ssh vault -- systemctl --failed` lists the units, and `journalctl -u <unit>` says why. The count changes only at the next run: after a fix, make sure the unit is no longer listed (run it again, or `systemctl reset-failed <unit>`), then `systemctl start vault-raft-snapshot.service`, which also takes a Raft snapshot. `unknown` is never fine: no count is served until the first run after the deploy that added it, and a count that could not be taken leaves the old one to go stale (the service's journal says `the failed unit count was not written`). The count never includes the snapshot service, which is running while it counts: its failure shows as a stale `Snapshot`. A reboot clears failed states, so 0 after one does not prove that a unit works.

The same marker is read by the half-hourly public status snapshot (`snapshot-freshness`) and by the daily report, so a stopped timer alerts even when the volume snapshot succeeds.

| `Snapshot` | Do |
| --- | --- |
| `STALE` or `missing` | `vault_ssh 'systemctl status vault-raft-snapshot.timer vault-raft-snapshot.service; journalctl -u vault-raft-snapshot -n 50 --no-pager'`. A `403` or `permission denied` from the snapshot call means the host token is revoked or expired: [reissue it](#snapshot-token-reissue). A sealed store cannot snapshot: [unseal](#unseal) |
| `unreadable` | Caddy or the marker file: `vault_ssh 'ls -l /mnt/vault/marker; cd /opt/vault && docker compose ps caddy'` |

## Signing in

```bash
bunx @marcusrbrown/infra auth status   # no Touch ID, no network: is the session still good?
bunx @marcusrbrown/infra login         # Touch ID, GitHub through Dex, then the authenticator code
```

The operator session is held in the Keychain and released only after Touch ID. It expires after 1 hour unused and 8 hours after sign-in at most; a command that uses it renews it. `login` and every renewal also write `~/.config/infra/operator-session.json` (0600): the vault origin and when the session expires, never the token. `logout`, `auth revoke-all`, a refused renewal and a command that finds no usable session in the Keychain remove the file. **The file is only a display aid for `auth status`: it can be wrong until the next command that uses the session, and it never affects whether a command runs.**

| `auth status` says | Exit | Meaning |
| --- | --- | --- |
| `active` | 0 | Not yet expired. It shows the expiry and the minutes left |
| `expired` | 2 | The recorded expiry has passed. Run `infra login` |
| `signed out` | 3 | No record. A session from before the record existed shows this too, until the next `login` or command that uses it |
| `unknown` | 4 | The file is unreadable or malformed, or it is for another vault than `VAULT_HOST` resolves to |

`--json` prints `{schemaVersion, generatedAt, state, …}`. `auth status` is also an MCP tool, where every state is a normal result.

It is a local note, not proof. For example, it shows `active` for a session revoked somewhere else (another workstation's `revoke-all`, a restore) or one a rebuilt Touch ID helper can no longer read, and `expired` for one that an older CLI renewed. The next command that uses the session corrects it.

---

## Unseal

A restart of OpenBao (an image bump, a host reboot) leaves the store sealed. The deploy never unseals: it does not hold the share.

```bash
bunx @marcusrbrown/infra vault unseal
```

The share is read at a hidden prompt (or from stdin with no terminal), sent over HTTPS only, and never printed. Without a TTY and without stdin the command refuses. `vault status` reads `Store: unsealed` afterwards.

---

## Backups

Two jobs, one after the other, with no shared credential.

1. **The Raft snapshot timer on the host** (`vault-raft-snapshot.timer`, daily at 02:30 UTC plus up to 30 minutes of random delay, so it finishes by about 03:00). The service first writes the failed-unit count to `/mnt/vault/marker/failed-units` (best effort: it never changes the snapshot's result), then writes a Raft snapshot to `/mnt/vault/snapshots`, requires it to be non-empty, then writes the marker `/mnt/vault/marker/snapshot-marker`. A failed snapshot leaves the old marker. After a successful run it keeps the newest seven snapshots. The snapshot token is a root-owned 0600 file at `/opt/vault/snapshot-token`, valid only for the Raft snapshot endpoint.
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

## Operator inputs

The inputs an operator's own commands need (the keys, tokens and addresses that used to sit in the repo-root `.env`) live in the store, as KV records the manifest [`apps/vault/config/inputs.json`](../../apps/vault/config/inputs.json) declares. The manifest holds names only: each input's record, who may read it, whether it is required, optional or derived, and where it is recovered from. `vault configure` refuses to apply a manifest and policies that disagree, and a parity test compares the manifest with what each app and command reads.

| Record | Holds | Readers |
| --- | --- | --- |
| `<app>/deploy` | what that app's deploy reads | operator, later the app's CI role |
| `<app>/provision` | what that app's provision script reads (provisioning-only inputs) | operator only |
| `shared/cliproxy-management`, `shared/gateway-vpc` | `CLIPROXY_MANAGEMENT_KEY`, `GATEWAY_VPC_IP`: read by more than one app | operator and exactly the roles named in the manifest |
| `shared/digitalocean` | `DIGITALOCEAN_ACCESS_TOKEN` for the droplet provisioners | operator only |
| `config/hosts` | host names (non-secret) | operator, status tier |
| `vpn/address` | `VPN_HOST`, the VPN box's address. Never in `config/hosts` and never in a tracked file; the CLI refuses to write it anywhere else | operator, status tier (`vpn status` and `infra status` SSH to it), later the vpn CI role |

An input that a deploy reads lives in the deploy record even when the provision script reads it too, so a CI deploy role never needs a provisioning record. The vault's own inputs (`VAULT_SSH_KEY`, the two Dex values and `VAULT_OIDC_CLIENT_SECRET`) and the DigitalOcean token for provisioning the vault are never resolved from the store: they come from [the offline kit](#the-offline-kit).

The operator policy gets create, read and update on each declared record by its exact path, and never delete. Apply it before the first import: `bun --env-file=/dev/null packages/cli/src/cli.ts vault configure` (an operator session, Touch ID). The exact-path blocks repeat `read` because an exact path replaces the app glob's capabilities in OpenBao.

### Getting the inputs in

```bash
bun --env-file=/dev/null packages/cli/src/cli.ts vault configure   # applies the policies that grant the records (checkout only)
bunx @marcusrbrown/infra vault inputs import --dry-run       # which names would go to which record; contacts nothing
bunx @marcusrbrown/infra vault inputs import                 # Touch ID once; names and counts only
bunx @marcusrbrown/infra vault inputs recover --dry-run      # what the hosts and GitHub hold; Touch ID once, writes nothing
bunx @marcusrbrown/infra vault inputs recover                # the same, then writes it create-only
bunx @marcusrbrown/infra vault inputs status                 # coverage by record, and what is still missing
bunx @marcusrbrown/infra vault inputs set <NAME>             # whatever is still missing and no source holds
```

`import` reads the repo `.env` by name, in memory, and writes each input whose recovery is `env-import` to its record, create-only. It checks that the store is up and unsealed before it asks for Touch ID, reads every record before it writes the first, and reports by name:

| Report | Meaning |
| --- | --- |
| created | the field was absent and is now written (the record is created with check-and-set `cas: 0`, or the field is added with the version just read, keeping the record's other fields) |
| already present | the store holds this value already |
| conflict | the store holds a different value. It is left as it is: `import` never overwrites. Replace it with `inputs set` |
| absent at source | the `.env` has no value for it; required ones are named. Add it and run again, or use `inputs set` |
| skipped | not imported from `.env`: the six keys no code reads (`BRAVE_API_KEY`, `CONTEXT7_API_KEY`, `EXA_API_KEY`, `TAVILY_API_KEY`, `NPM_TOKEN`, `AGENT_ACTION_REF`), per-run overrides, the vault's own inputs, anything that exists only in a GitHub Environment or workflow, and host names `vault configure` writes |

`import` exits 1 while a conflict remains: the report is printed, then the failure names the conflicting inputs (never a value) and says the store's existing values were left unchanged. A second import changes nothing. If a response is lost the command reads the record back before it sends anything again, so a retry cannot write twice or overwrite; if even the read-back fails it says the outcome is unknown and to run it again, which is safe. A host-name field that holds an address is refused (`config/hosts` holds names), and `VPN_HOST` goes to `vpn/address` only.

Inputs the `.env` does not hold come from [`inputs recover`](#recovering-what-only-a-host-or-github-holds), which reads them back from the host the deploy wrote them to, or from a GitHub variable, and `inputs set` enters the rest. A PEM (a GitHub App key, a deploy key) has newlines the hidden prompt cannot take, so pipe it: `infra vault inputs set DASHBOARD_GITHUB_APP_KEY --stdin < app-key.pem`. `--stdin` stores the exact bytes it is given, the trailing newline of a PEM included, refuses an empty value and refuses a terminal (it never takes the value from an argument and never echoes it). Do not pipe it from a command that adds a newline you do not want (`echo`); use `printf %s` for a single-line value. The hidden prompt stays the default and strips only the line ending the terminal adds.

### Recovering what only a host or GitHub holds

`import` fills what the repo `.env` holds. Many inputs are never in a `.env`, but every deploy writes each of them to its host, so the host holds the bytes. `inputs recover` reads them back, then writes them to the store, create-only. Run it after `import`:

```bash
bunx @marcusrbrown/infra vault inputs recover --dry-run            # all three apps and GitHub; writes nothing
bunx @marcusrbrown/infra vault inputs recover                      # the same, then create-only writes
bunx @marcusrbrown/infra vault inputs recover --app dashboard      # one app: one host, one GitHub scope
bunx @marcusrbrown/infra vault inputs status                       # what is still missing
```

One Touch ID covers the whole run: the same kept operator session signs one operator certificate per host (it lives five minutes and is removed as soon as that host's read ends) and then makes the store writes. The host names come from `config/hosts` (`vault configure`). The store must be up and unsealed first; a sealed or unreachable store stops the command before the prompt.

| Source | What is read | How |
| --- | --- | --- |
| Gateway `/opt/gateway/deploy` | `secrets/<file>` for the Discord, AWS, S3, GitHub App, workspace, announce, operator-auth and VAPID inputs; `.env` (`WORKSPACE_OPENCODE_MODEL`, `_CONFIG`, `_READY_TIMEOUT_MS`); `compose.override.yaml` (the operator listener's bind host, port, public origin and OAuth tuning, the trusted proxy → `DASHBOARD_VPC_IP`, the published port's IP → `GATEWAY_VPC_IP`) | one read-only SSH script |
| Dashboard `/opt/dashboard` | `.env` (cookie key, the two App IDs, OAuth client, operator login, `GATEWAY_VPC_IP`); `config/github-app.pem`, `config/fro-bot-app.pem` | one read-only SSH script |
| Traces `/mnt/traces/app` | `.env` (renamed back: `POSTGRES_PASSWORD` → `TRACES_POSTGRES_PASSWORD`, `REDIS_AUTH` → `TRACES_REDIS_PASSWORD`, `MINIO_ROOT_PASSWORD`, `SALT`, `ENCRYPTION_KEY`, `NEXTAUTH_SECRET`, `LANGFUSE_INIT_USER_*`, the Discord webhook); `secrets/grafana/admin-password`, `secrets/grafana/secret-key`; `secrets/collector/langfuse-basic` | one read-only SSH script |
| GitHub variables | the gateway Environment (`GATEWAY_BINDER_ALLOWLIST`), the dashboard Environment (`DASHBOARD_OPERATOR_PUSH_ENABLED`) and the repository (`TRACES_INGEST_OPEN`) | `gh variable list --repo marcusrbrown/infra [--env <app>] --json name,value`, held in memory; `gh` runs with `PATH`, `HOME` and `GH_CONFIG_DIR` only. Only the scopes the run needs are listed. A scope that cannot be read (no `gh`, not signed in, output that is not a variable list, more than 2 MB) **fails the run** (exit 1) and names the inputs that depended on it |

The read script only reads. For each file it tests the directory and the file and prints the file as hex (`od -An -v -tx1`) between two markers, so no value can look like a marker and the exact bytes survive. It has no redirect, no `/dev` path and no write command, and carries no value: only fixed paths. A file is reported absent only when its directory can be searched and the entry is neither a file nor a symlink; an unsearchable directory or a dangling symlink is `unreadable`. Only the operator certificate is used: a host whose certificate flag is off is reported unreadable, never read on a static key or the agent. Each answer is read incrementally and the connection is stopped past 2 MB. A test holds it to that. `--app` limits both the SSH and the GitHub reads to that app.

Each input is reported by name, record, source and outcome (never a value):

| Outcome | Meaning |
| --- | --- |
| created | absent from the store, now written. A record's fields go in one write: the record is created with `cas: 0`, or the fields are added with the version just read, keeping the record's other fields |
| already present | the store holds this exact value |
| conflict | the store holds a different value (left alone, never overwritten; replace it with `inputs set`), or two sources of one value disagree (`GATEWAY_VPC_IP` on the gateway and on the dashboard: neither is written) |
| unset on host | the host proves it is not set: the file is empty or not there under a directory that is, or the `.env` has no such line |
| unset in GitHub | the input is read from a GitHub variable only and that variable does not exist |
| unreadable | the SSH or `gh` call failed, the answer did not follow the protocol, a file could not be read, a needed directory is not on the host, or a value is malformed. Never read as "unset". A required one fails the run |
| not written / outcome unknown | the store failed part-way through the writes. Records are written in order. `not written`: the store refused that record. `outcome unknown`: the write was sent and its answer lost (check `inputs status`; rerunning is safe because every write is create-only). Later records are `not attempted`; earlier ones stay written |
| not recoverable | no source holds it: `OBJECT_STORE_HOSTS` (derived by the deploy), `S3_PREFIX` (never written), the Langfuse bootstrap keys (deleted after the first deploy), and the values the host writes only while the operator listener is on, when the gateway's override shows it off: the operator auth files and their OAuth tuning (a GitHub secret that was set would be ignored by the deploy, so the host's silence proves nothing), and the VPC addresses. The tuning lines are also not recoverable while the listener is on but its auth values are off. If the override itself cannot be read these are `unreadable`, not unset |

`--dry-run` reads the hosts and GitHub, and the store records to say `would create` / `already present` / `conflict`; it writes nothing. The command exits 1 on any conflict, any required input that is unreadable, or a store failure; it still prints the whole report first. A second run changes nothing.

Where the host holds something other than the bytes the operator entered, `recover` stores what the host holds, and says so:

- **`WORKSPACE_OPENCODE_CONFIG`** is stored as the deploy wrote it: each `$$` turned back into `$`, and with the `permission` block the deploy injected and the JSON re-serialised. The operator's original text (its whitespace, key order and any `permission` block of its own) cannot be told apart from that, so the report marks the line `transformed`. The deploy overwrites the `permission` block and re-serialises on every run, so the stored value deploys to the same bytes.
- **PEMs** (`GH_APP_PRIVATE_KEY`, `DASHBOARD_GITHUB_APP_KEY`, `DASHBOARD_FRO_BOT_APP_KEY`) are stored as the host holds them, real newlines and one trailing newline. The deploy adds that newline when it is missing, so the stored form is a fixed point of the same step and a deploy from the store writes the same file.
- **`GATEWAY_BINDER_ALLOWLIST`** comes from its GitHub variable, the original. A scope that was read and has no value, or a blank one, is `unset in GitHub`: the host's file (what the last deploy left, normalised to one id per line) is never consulted, so an allowlist removed in GitHub is not resurrected from the host. A scope that could not be read leaves it `unreadable (GitHub scope unreadable)`, named in the failure, and nothing is stored: the host copy is normalised and is not a stand-in for the original, because storing it would make the original a `conflict` later. Fix `gh` and run again.
- **The four `GATEWAY_OPERATOR_PUSH_VAPID_*` inputs** are one group, recovered from the gateway host's four files only (the deploy writes all four or none). All four present: all four are written, in the one record write. All four absent: unset on host (push is off). Any other mix, or any one unreadable: all four are reported unreadable, naming the group, and none is written. If the store already holds any of the four with a different value, or only some of them, all four are a `conflict` and none is written (the record's other inputs still are).
- **`TRACES_LANGFUSE_PUBLIC_KEY` / `_SECRET_KEY`** are the two halves of `base64(public:secret)`. The placeholder `pk-lf-unset:sk-lf-unset` (no key issued yet) means unset, and neither is stored. They are one pair: both or neither. If the store holds either with a different value, or only one half, the pair is a `conflict` and neither is written.
- **`DASHBOARD_OPERATOR_PUSH_ENABLED`** is read from its GitHub variable only: the dashboard host writes the line only when it is `true`, so its absence does not mean `false`. A variable that is not exactly `true` or `false` is reported unreadable, not stored.

`.env` files are read with a raw `KEY=value` parser (everything after the first `=`, byte for byte), not `node:util` `parseEnv`: the deploys write no quotes and no escapes (except the `$$` above), and `parseEnv` would cut a JSON value at a `#`.

**Do not run `inputs recover` while a deploy of that app is running.** A deploy rewrites a host's files one at a time, so a read part-way through can pair values from two deploys (an old `.env` with a new secret file). Wait for the deploy to finish, then run it (or run it again).

Run it again after any change to a deploy host's inputs that you want in the store: it never overwrites, so a rotated value is a `conflict` to settle with `inputs set`.

### Running from the store

Every operator command that needs an input takes it from the store: one Touch ID per command, the records the manifest declares for it, and nothing from `.env` or the shell.

| Command | What it reads |
| --- | --- |
| `bun run provision:<app>` = `infra run provision:<app> --` (agent, broker, cliproxy, dashboard, gateway, traces, umami, vpn) | the app's `provision` record and the shared records the manifest lists for `provision:<app>`. The script starts under `bun --env-file=/dev/null` with those names plus PATH, HOME and (for scripts that reach a droplet) SSH_AUTH_SOCK; `XDG_CONFIG_HOME` is passed to the scripts that run `doctl` |
| `bun run deploy:<app>` = `infra <app> deploy --local` (broker, cliproxy, dashboard, gateway, traces, umami, vpn) | the app's `deploy` record and shared records. The same Touch ID signs the operator certificate when the host's certificate flag is on, and the certificate preflight reads the host from the same source. `gateway` takes `--gateway-image-digest` and `--workspace-image-digest`, `traces` takes `--collector-image`: a workflow builds those images, so the store never holds them |
| `infra cliproxy keys\|config\|reset-quota\|models\|status`, `infra agent setup`, `infra vpn client add` | one declared name each (the management key, the API key, the VPN endpoint and server key) |
| `infra agent storage` (wiring) | `AGENT_AWS_ACCESS_KEY_ID`, `AGENT_AWS_SECRET_ACCESS_KEY`, `AGENT_AWS_SESSION_TOKEN`, `AGENT_AWS_REGION` from `agent/provision`, for the AWS readback. Resolved before any GitHub or AWS call; a missing credential stops it by name |
| `infra agent storage teardown` | for `fro-bot-storage`, the workflow's display name too: `--workflow-name "NAME"`, else the handoff manifest's `workflow_name`, else the stored `AGENT_WORKFLOW_NAME`, checked with the provisioner's own rule before anything is unwired (`single-workflow` needs none). The `provision:agent` declared set (`agent/provision`) except `AGENT_REPOSITORY_*` (the repository identity is never a stored input: it is the command's `--repo OWNER/REPO`, checked live and against the manifest, and that verified identity is what the child gets), handed to the provisioner child under `--env-file=/dev/null`. Resolved before the variables are unwired, so a missing input stops it with nothing removed |

A key held in the store is sent only to `https://cliproxy.fro.bot`. With `--url` or `CLIPROXY_URL` pointing anywhere else, `cliproxy keys|config|reset-quota|models|status` and `agent setup` refuse to read the store, and say to pass `--key` (or `--api-key`). `--gateway-image-digest`, `--workspace-image-digest`, `--collector-image`, `--kit-file` and `--kit-prompt` apply to a local deploy only; without `--local` the command stops naming the flag, before it dispatches anything.

If the store cannot answer, the command stops before any remote action and says what to do: a sealed store says `infra vault unseal`, an unreachable one `infra vault status`, a refused session `infra login`. A missing required input is named with its recovery (`infra vault inputs import`, `infra vault inputs recover` or `infra vault inputs set <NAME>`), never its value. Under GitHub Actions the operator commands use the injected environment as before and never contact the store; a deploy job reads the store through `infra ci exec` instead ([below](#store-fed-deploys)). Inside `infra mcp` the tools read the environment OpenCode gives the server, which is no `.env` (`--no-env-file`) and no key: `cliproxy models` and `cliproxy status` report "No API key" there for their key-bearing parts, by design, and the public checks still run. The Discord MCP server has its own launcher and token ([below](#the-discord-mcp-server)).

The vault's own inputs never come from the store. `provision:vault` and the recovery form of the deploy take them from the offline kit: `bun run provision:vault -- --kit-file <path>` or `bun run deploy:vault -- --kit-file <path>` (a regular file you own, mode 0600, one `NAME=value` per line), or `--kit-prompt` to type each value at a hidden prompt. With neither the command refuses and nothing runs; it does not fall back to the store, `.env` or the shell.

### Rotation

```bash
bunx @marcusrbrown/infra vault inputs set CLIPROXY_MANAGEMENT_KEY    # the value is typed at a hidden prompt, never an argument
bunx @marcusrbrown/infra vault inputs set DASHBOARD_GITHUB_APP_KEY --stdin < app-key.pem   # a PEM: exact bytes, newlines kept
```

Rotation is one version-checked write: the record is read, the one field changed, and the whole written with `cas: <the version read>`, so the record's other fields are kept and a record that changed in between is a `conflict` (nothing is overwritten; run it again). A record that is not there is created. If a write's answer is lost and the store cannot be read back, the outcome is unknown: `inputs status` shows only that the field is present, not which value is stored, and running `set` again is another rotation (not a read-back) that can overwrite a change made in between, so re-enter the value you intend to be current. A refused or sealed store stops before the prompt or the write and names the next step: `infra vault unseal`, `infra login`, or `vault configure` for a record the policy does not cover yet. The command prints the name, the record and the commands that read it, never the value.

### Removing an input

```bash
bunx @marcusrbrown/infra vault inputs unset GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY \
  GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION
```

`unset` is the way an input leaves the store (a deploy cannot tell "never stored" from "removed", so it never guesses). Per record it reads once, drops only the named fields and writes the rest back with `cas: <the version read>`; every other field, a multiline PEM or a non-string value included, is written back exactly as it was. Names are checked against the manifest first, with nothing sent if one is not declared, is the vault's own, exists only in GitHub, or is a host name `vault configure` owns. The four gateway VAPID inputs go all four or none: naming some of them stops the command and names the rest. A field that is already absent is reported as `already absent`, and a repeat is safe. A lost reply is read back, and a retry uses only the original version, so a record that moved on in between is a `conflict` naming the record and fields and nothing is overwritten. A record left with no field is kept with an empty data map, not deleted: the operator policy has no delete, and the next `set` is still a version-checked update. The output names inputs and outcomes, never a value. The store-backed rollback of operator push is this command, then `infra gateway deploy --local --disable-push` (`docs/runbooks/operator-push-enablement.md`).

When each consumer picks a change up:

| Input group | Picked up |
| --- | --- |
| Inputs a local `deploy`, `provision` or daily command reads | the next run of that command: it reads the store, never `.env` or the shell, so a change made here is what the next run uses |
| Inputs a host keeps its own copy of (gateway and dashboard secret files, the traces host `.env`, the umami and broker `.env`) | the next deploy of that app: a store change does not reach a running host |
| Credentials another system holds (`DISCORD_TOKEN`, AWS keys, GitHub App keys, `CLIPROXY_MANAGEMENT_KEY` on the proxy, `UMAMI_DB_PASSWORD`) | rotate upstream first, then `inputs set`, then deploy. `UMAMI_DB_PASSWORD` is volume-coupled: follow the `ALTER USER` runbook in `apps/umami/AGENTS.md` |
| Values a long-running process reads at start (the Discord MCP server) | a restart of that process: `MCP_DISCORD_TOKEN` and `MCP_DISCORD_GUILD_ID` are read at launch, so a changed value reaches a running container only after OpenCode restarts the server |

### The Discord MCP server

OpenCode starts the Discord MCP server with `bun --no-env-file run packages/cli/src/cli.ts mcp-launch discord`. The launcher reads one record, `mcp/discord`, with its own service token, then starts `saseq/discord-mcp` with only `DISCORD_TOKEN` and `DISCORD_GUILD_ID` (by name on the command line, by value in the child's environment). It sources no `.env`, opens no operator session and asks for no Touch ID. The store token never enters the container.

- **The record holds a dedicated Discord credential**: a bot made for this server, with only the permissions the MCP tools need, never the gateway bot's token (`DISCORD_TOKEN` in `gateway/deploy`). Its fields are `MCP_DISCORD_TOKEN` and `MCP_DISCORD_GUILD_ID`.
- **The token** is the `mcp-discord` token role (policy `mcp-discord`: `read` on `kv/data/mcp/discord`, nothing else; orphan, not renewable, 90 days). It cannot read any other record, sign a certificate, or issue or look up a token. The file is `~/.config/infra/service-token-mcp-discord.json` (0600), a different file from a status token, so no status command picks it up.
- **A failed launch** says why on stderr and starts nothing, with stdout untouched (it is the MCP stream): no token file, an expired or revoked token (HTTP 403), another vault's token, a sealed or unreachable store, an empty record.

First setup, once the policy and role are applied (see [Retiring the repo `.env`](#retiring-the-repo-env) for the order):

```bash
bunx @marcusrbrown/infra login
bunx @marcusrbrown/infra vault inputs set MCP_DISCORD_TOKEN       # hidden prompt: the dedicated bot token
bunx @marcusrbrown/infra vault inputs set MCP_DISCORD_GUILD_ID
bunx @marcusrbrown/infra auth status-token issue --role mcp-discord
```

`issue --role mcp-discord` proves the new token by reading `mcp/discord` before it writes the file, so the record has to be filled in first; a missing record revokes the new token again and says so. Replace the token with `--replace` (prove, write, then revoke the old one), at most every 90 days; the launcher warns on stderr when 14 days or fewer are left. `auth status-token list` shows it with `role=mcp-discord`, and `auth status-token revoke --role mcp-discord` ends it and removes its file. Restart the Discord server in OpenCode after any change.

**Overlapping runs and a stuck lock.** `status-token issue` and `revoke` take a lock file beside the token file (`<file>.json.lock`, holding the owner's pid), so two runs cannot change one file together; the second refuses at once with nothing sent. A run that was killed leaves its lock. The message then says the owner is not running and gives the one command that clears it, `rm <file>.lock`: first check that no `infra auth status-token` command is running. The lock is never removed for you.

**A token file that will not load.** Other users can read it (`insecure-mode`): `chmod 600 <path>`, then `infra auth status-token issue --role mcp-discord --replace` (the token in it was readable, so it is replaced; the old one is revoked by the accessor still in the file). Corrupt or unreadable: revoke by accessor first if you know it (`infra auth status-token revoke <accessor>`; `auth status-token list` shows them), then delete the file and issue a new token.

**Containment.** Revoking the token (by hand or with [revoke-all](#revoke-all)) blocks the next launch, not a bot that is already running. To contain a running bot: stop the container (`docker ps --filter ancestor=saseq/discord-mcp:1.0.0`, then `docker stop`), then revoke the Discord credential itself in the Discord developer portal and enter the replacement with `inputs set`. A restored snapshot brings back revoked tokens: revoke-all, then issue a new one.

### Retiring the repo `.env`

The repo-root `.env` held every operator input and the Discord MCP credential. After Unit 10b nothing reads it: every manifest name is in the store, on the offline kit, recoverable from a host or GitHub, or deliberately dropped. `packages/cli/src/env-retirement.test.ts` is the gate. It classifies every name once, scans the source for any read of a `.env` (only `vault inputs import` reads one, and it is what the deletion retires), and runs the CLI entrypoints, `mcp-launch discord` and `infra mcp` with a decoy `.env` and `.env.bak` in the working directory: no ssh, docker or keychain tool starts, no request carries a decoy, and no output shows one.

Do these in order. Do not delete anything first.

1. **Apply the new policy and token role.** From a checkout of this change: `bun --env-file=/dev/null packages/cli/src/cli.ts vault configure`. It writes the `mcp-discord` policy and token role, and widens the operator policy to the `mcp/discord` record. Run it again: it must make no writes.
2. **Make sure every `.env` name is accounted for.** `bunx @marcusrbrown/infra vault inputs import --dry-run` lists what would be written, what is absent, what is skipped, and any name the `.env` holds that the manifest does not list (`not in the manifest`). A name there is lost when the file goes: add it to `apps/vault/config/inputs.json` (or `skipped`) in a change first, or decide it is not needed. Then `inputs import` and `inputs recover`.
3. **Create the dedicated Discord bot** in the Discord developer portal (not the gateway bot), then `infra login` and `inputs set MCP_DISCORD_TOKEN` and `inputs set MCP_DISCORD_GUILD_ID`. Now `inputs status` must show no required input missing, the two Discord fields included: the launcher token is proven against that record, so a gap here stops step 4.
   - Under Bot → Privileged Gateway Intents, enable **Server Members Intent**. The `saseq/discord-mcp` server requests `GUILD_MEMBERS` at startup and exits with code 1, with no useful log, if it is off.
   - Enable **Message Content Intent** too, or message reads return empty content.
   - Invite the bot through OAuth2 → URL Generator with the **`bot`** scope and only View Channels, Read Message History and Send Messages. Without the `bot` scope the bot never joins, and tools fail with "Discord server not found by guildId".
4. **Issue the launcher token**: `infra auth status-token issue --role mcp-discord`. Check `auth status-token list` shows it.
5. **Start both MCP servers with no `.env` present to them.** Set `"enabled": true` for `discord` in `opencode.jsonc` if it is off, restart OpenCode, and call one Discord tool and one `infra` tool. Both start from `--no-env-file`.
6. **Prove the real Discord server answers, with the real image and the store's credential.** The tests use a fake `docker`; this is the one check that does not. The first run pulls `saseq/discord-mcp:1.0.0` and the JVM takes about 30 seconds to start, so allow a minute. Through OpenCode (the primary check): set `"enabled": true` for `discord` in `opencode.jsonc` (its `"timeout": 60000` covers the cold start), restart OpenCode, and ask it to call a read-only tool such as `get_server_info`. The reply must be a result, not an error. A bad token, a bot not in the guild or a refused permission shows as an error: fix the credential with `inputs set` and repeat; do not go on. The `.env` is the only other copy of the old credential, so this step is what shows the store's copy works.

   To see the raw protocol, run the launcher from the checkout with Docker running. The first run pulls the image, so the probe keeps stdin open for 60 seconds before it asks for `tools/list`; a shorter wait closes the pipe before the JVM answers:

   ```bash
   INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"env-retirement-check","version":"0"}}}'
   READY='{"jsonrpc":"2.0","method":"notifications/initialized"}'
   { printf '%s\n' "$INIT" "$READY"; sleep 60; printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 10; } \
     | bun --env-file=/dev/null packages/cli/src/cli.ts mcp-launch discord
   ```

   The `id` 1 reply must carry `serverInfo`, and the `id` 2 reply must list the server's tools. Stop the leftover container if one is still running (`docker ps --filter ancestor=saseq/discord-mcp:1.0.0`, then `docker stop`).
7. **Run the gate** from the checkout: `bun --env-file=/dev/null test packages/cli/src/env-retirement.test.ts`.
8. **Delete the copies**: `.env`, `.env.bak` and any other plaintext copy of the file (editor backups, a pasted copy in a notes app or a shell history). `rm -P` does not make a copy on an APFS snapshot or a Time Machine backup unrecoverable: treat anything the file held that is not in the store as lost, and rotate what a backup could expose when you retire it.
9. **Afterwards**, `git status` shows no `.env`, the daily commands still pass (`infra status`, `infra vault status`), and the next local `deploy:<app>` runs from the store.

Rolling back before step 8 is deleting the launcher token (`auth status-token revoke --role mcp-discord`) and restoring the previous `discord` entry in `opencode.jsonc`; the `.env` is untouched until then.

---

## Restore

A restore makes a new volume from a volume snapshot, provisions a fresh droplet on it, and brings the store back with public 443 closed until every check passes. Everything below uses only the offline kit. The restore ends with revoke-all, because tokens revoked after the snapshot come back with it.

Run every command from the checkout (the repository root). Provisioning writes the replacement droplet's host keys to `.github/known_hosts`, and the CLI reads them from the checkout; a published `bunx @marcusrbrown/infra` carries the pins it was built with and refuses the new droplet. Define the helper once, in the terminal you use for the whole restore:

```bash
infra() { bun --env-file=/dev/null packages/cli/src/cli.ts "$@"; }
```

Do not run `bun run provision:vault` before step 1 has proved the new volume and closed 443, and never run it for a restore without `--restore-uuid`. Without that flag provisioning formats a device that has no filesystem signature at all and initialises a store on it: a blank volume looks like a fresh install. With it, provisioning refuses a blank volume, never formats, never initialises and never opens 443.

Setup: write the kit's inputs to one file only you can read (`( umask 077; cat > <kit-inputs-file> )`, one `NAME=value` per line): `DIGITALOCEAN_ACCESS_TOKEN`, `VAULT_DEX_GITHUB_CLIENT_ID`, `VAULT_DEX_GITHUB_CLIENT_SECRET` and `VAULT_OIDC_CLIENT_SECRET`, and `VAULT_SSH_KEY` if the key is not in your agent. One file serves both steps: provisioning uses `DIGITALOCEAN_ACCESS_TOKEN`, and the recovery deploy accepts it and never passes it on. Both read the file by path (`-- --kit-file <kit-inputs-file>`) or take each value at a hidden prompt (`-- --kit-prompt`), and never read the store or `.env`. The recovery deploy needs no store, no session and no Touch ID: it connects with the kit's `VAULT_SSH_KEY` (written to a 0600 temporary file and removed afterwards) or, when the kit has none, your ssh agent, over `-F /dev/null`, the pinned `.github/known_hosts`, `StrictHostKeyChecking=yes`, `IdentitiesOnly=yes` and `IdentityAgent=none` for a key file, and no shared connection, whatever the vault certificate flag says. `VAULT_HOST` is the kit's own or `vault.fro.bot`; the shell's is never read. What to restore is named by flags, not exports: `--restore-uuid` (the volume's filesystem UUID, the last item of the kit's snapshot locations), `--data-volume`, and for a rehearsal `--droplet-name` and `--firewall-name`. Delete the file when the restore is done.

1. **Retire the old droplet, pick the snapshot, make the volume, and close 443.**

   Retire the old droplet first, if there is one. Provisioning reuses a droplet named `vault`, and a volume made from a snapshot has the same filesystem UUID as the original: on the old droplet, with the original still mounted at `/mnt/vault`, a UUID check passes on the wrong disk. Rename the old droplet so provisioning creates a fresh `vault`, then power it off so it stops serving. Do not destroy it: the original volume stays attached to it, untouched, for rollback. Renaming is the safest choice because it keeps the droplet, its disk and its volume exactly as they are, and powering off alone would leave the name taken.

   ```bash
   DROPLETS=$(doctl compute droplet list --format ID,Name --no-header) || echo "REFUSED: the droplet listing failed, so no droplet is proven absent. Stop here."
   OLD_ID=$(printf '%s\n' "$DROPLETS" | awk '$2 == "vault" {print $1}')
   if [ -n "$OLD_ID" ]; then
     doctl compute droplet-action rename "$OLD_ID" --droplet-name "vault-old-$(date -u +%Y%m%d)" --wait
     doctl compute droplet-action power-off "$OLD_ID" --wait
   fi
   ( DROPLETS=$(doctl compute droplet list --format ID,Name --no-header) || { echo "REFUSED: the droplet listing failed, so absence is unproven. Stop here."; exit 1; }
     [ -z "$(printf '%s\n' "$DROPLETS" | awk '$2 == "vault"')" ] \
       || { echo "REFUSED: a droplet named vault still exists. Stop here."; exit 1; } ) && echo "OK: no droplet is named vault"
   ```

   Do not continue until the check prints `OK`. Provisioning also refuses, before anything starts, when more than one vault volume is attached to the droplet, when the host shows more than one vault volume device, and when `/mnt/vault` is mounted from a device other than the restored volume; the rename keeps those checks from ever being the first line of defence. If no droplet is named `vault` (the host is gone), skip this.

   Record when the restore starts, and name the volume. The restore volume gets its own name, so the original stays for rollback (DigitalOcean volumes cannot be renamed). Provisioning attaches the volume named by `VAULT_DATA_VOLUME`, and refuses a name other than `vault-data` unless the restore UUID is given too (`--restore-uuid`, step 2):

   ```bash
   RESTORE_START=$(date -u +%Y-%m-%dT%H:%M:%SZ)       # step 6 compares the new snapshot marker against this
   export VAULT_DATA_VOLUME=vault-data-restore-$(date -u +%Y%m%d)
   ```

   If the restore is interrupted and resumed later, set `RESTORE_START` to the original time and `VAULT_DATA_VOLUME` to the name already in use. Provisioning needs both as flags (`--data-volume`, `--restore-uuid`, step 2); the shell's exports serve only the `doctl` commands.

   Look the snapshot up by name. An empty `--snapshot` silently creates a blank volume, so the volume is created only when the check passes:

   ```bash
   doctl compute snapshot list --resource volume --format Name,CreatedAt --no-header | sort | tail -10
   NAME=vault-<yyyymmdd>-<hhmm>           # pick a daily snapshot
   SNAP_ID=$(doctl compute snapshot list --resource volume --format ID,Name --no-header | awk -v n="$NAME" '$2 == n {print $1}')
   ( [ -n "$SNAP_ID" ] && [ "$(printf '%s\n' "$SNAP_ID" | wc -l | tr -d ' ')" = 1 ] || { echo "REFUSED: no single snapshot named $NAME. Stop here."; exit 1; } ) \
     && doctl compute volume create "$VAULT_DATA_VOLUME" --region nyc1 --size 5GiB --snapshot "$SNAP_ID"
   ```

   If the check prints `REFUSED`, stop here: nothing was created. Then list the volume. DigitalOcean listings lag a create by a few seconds, so retry up to 12 times, 5 seconds apart, and refuse when it never shows up by its exact name with an ID and 5 GiB:

   ```bash
   ROW=''
   for _ in $(seq 1 12); do
     ROW=$(doctl compute volume list --region nyc1 --format ID,Name,Size --no-header | awk -v n="$VAULT_DATA_VOLUME" '$2 == n')
     printf '%s\n' "$ROW" | grep -Eq '^[0-9a-f-]{36}[[:space:]]+[^[:space:]]+[[:space:]]+5 ?GiB$' && break
     sleep 5
   done
   ( printf '%s\n' "$ROW" | grep -Eq '^[0-9a-f-]{36}[[:space:]]+[^[:space:]]+[[:space:]]+5 ?GiB$' \
     || { echo "REFUSED: $VAULT_DATA_VOLUME is not listed with an ID and 5 GiB (row: $ROW). Stop here."; exit 1; } ) \
     && echo "OK: $ROW"
   ```

   The listing cannot tell a snapshot-made volume from a blank one: DigitalOcean reports a filesystem only when its own API formatted the volume, and vault volumes are formatted on the host, so the production `vault-data` lists with no filesystem or label too. That is why this check covers only the name, the ID and the size. A blank or wrong volume is caught by provisioning's restore-mode check in step 2: it probes the device's filesystem signature (a blank device, another filesystem or an ambiguous signature is refused) and requires the ext4 filesystem UUID to equal the `--restore-uuid` value (the script's `VAULT_RESTORE_UUID`), all before anything is mounted or started. That check proves the UUID is the kit's, not which snapshot the volume was made from. Do not continue past a `REFUSED`.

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
     bun run provision:vault -- --kit-file <kit-inputs-file> \
       --restore-uuid <filesystem UUID from the kit> --data-volume "$VAULT_DATA_VOLUME"   # or --kit-prompt; never the store or .env
     ```

     `--restore-uuid` (it reaches the script as `VAULT_RESTORE_UUID`) is what makes this a restore, and `--data-volume` names the restore volume. The command refuses a malformed UUID, an unsafe volume name, and a non-default volume without the UUID, before it reads the kit or starts anything; the shell's `VAULT_RESTORE_UUID`, `VAULT_DATA_VOLUME`, `VAULT_DROPLET_NAME` and `VAULT_FIREWALL_NAME` are never read. Provisioning then attaches the existing data volume (it never creates one), creates the droplet, pins the host keys (stop at the fingerprint prompt and compare each with the DigitalOcean console) and hardens the host. Before it attaches the volume it refuses when another vault volume is attached to the droplet, and before it mounts anything or starts a container it requires exactly one vault volume device on the host and reads the volume's filesystem and UUID: unless the volume is ext4 with exactly that UUID, a blank volume, another filesystem, an unreadable UUID or a different UUID stops the run with nothing mounted. It refuses when `/mnt/vault` is already mounted from another device. It then mounts the volume by UUID, checks that the device behind `/mnt/vault` is the selected volume's (by device, not by UUID, since a clone shares the original's), verifies the sentinel, creates the data directories, starts OpenBao alone and reads the store state. A store that is not initialised is stopped and refused: restore mode never runs init, never shows a kit, never adds a 443 rule and never starts Caddy. It also refuses before any SSH unless `vault-fw` is among the firewalls attached to the droplet and no attached firewall admits 443: an empty or missing listing is a refusal, not a pass. A `VAULT_RESTORE_UUID` that is set but empty is an error, and so is a `VAULT_DATA_VOLUME` other than `vault-data` without it. It ends with `Restore provisioning finished` and the next step. Without `VAULT_RESTORE_UUID`, provisioning is the first-install flow and formats and initialises a blank volume: never run it without the variable during a restore.

   - **Cross-check the filesystem UUID** against the kit if you want a second look: provisioning has already refused a mismatch, so this only confirms the value you typed.

     ```bash
     export VAULT_ADDR_IP=<droplet-ip>
     vault_ssh 'findmnt -n -o UUID --mountpoint /mnt/vault'
     ```

      A different UUID means the `--restore-uuid` you passed was not the kit's: stop. `vault_ssh 'cd /opt/vault && docker compose down'`, and go back to step 1. Provisioning checked the volume's type and UUID before step 3 starts Caddy and before step 6 opens 443.

   Commit the updated `.github/known_hosts` only when the host key changed on purpose (a new droplet has new host keys).

3. **Start Caddy and reach the store while 443 stays closed.** Run the deploy from the checkout. It installs the snapshot timer, starts Caddy (the store is initialised) and ends by failing its public-route check, because 443 is closed. That final error is expected; everything before it ran.

   ```bash
   bun run deploy:vault -- --kit-file <kit-inputs-file>   # or --kit-prompt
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
   printf 'OIDC client secret (from the kit): '; read -rs VAULT_OIDC_CLIENT_SECRET; echo
   VAULT_OIDC_CLIENT_SECRET="$VAULT_OIDC_CLIENT_SECRET" bun --env-file=/dev/null packages/cli/src/cli.ts vault configure --root --reenrol
   unset VAULT_OIDC_CLIENT_SECRET
   ```

   Then log in with the new seed ([TOTP](#totp-enrolment-and-lost-phone)) and continue with step 5. Every other restore-time command needs no kit secret in its environment: `login`, `vault unseal` (hidden prompt), `vault status`, `vault snapshot-token`, `auth revoke-all` and `vault configure --revoke-root` use the session, a prompt or the SSH agent. Provisioning and `bun run deploy:vault` read their inputs (`VAULT_DEX_GITHUB_CLIENT_ID`, `VAULT_DEX_GITHUB_CLIENT_SECRET`, `VAULT_OIDC_CLIENT_SECRET`, `DIGITALOCEAN_ACCESS_TOKEN`) from the offline kit only: `--kit-file <kit-inputs-file>` (a 0600 file with one `NAME=value` per line, made from the kit as in the setup above) or `--kit-prompt`. `VAULT_HOST` is the public name and comes from the environment the other vault commands use. Neither command reads the store or `.env`.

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

   Then, before revoke-all: a snapshot taken after the GitHub Actions mount holds its CI roles, generated policies, mount config and any CI token, so reconcile them to the checked-in files first: [GitHub Actions sign-in, after a restore](#after-a-restore) (`vault configure` with the operator session from step 4; a role the files do not declare is deleted, a stored CEL role stops it and sends you to [CEL roles on the mount](#cel-roles-on-the-mount)). Port 443 is still closed, so no CI run can reach the store meanwhile. Then:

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

A restored store is never rebuilt on a failure: the volume holds the store. Provisioning with `--restore-uuid` and `--data-volume` is safe to run again only while all of these hold:

- one droplet is named `vault`, and it is the one this restore made (not the old one: rename and power off the old droplet as in step 1);
- the volume named by `VAULT_DATA_VOLUME` is listed once, by its exact name, with its ID and 5 GiB, and is either unattached or attached to that droplet (the listing cannot show its filesystem; provisioning's restore-mode check does, see step 1);
- no other `vault-data*` volume is attached to that droplet;
- `vault-fw` shows exactly one inbound rule, port 22. Outside restore mode, an initialised store with a 443 rule counts as provisioned and provisioning starts Caddy; restore mode never starts Caddy, and refuses before any SSH if any attached firewall admits 443.

Check them with `doctl compute droplet list --format ID,Name`, `doctl compute volume list --region nyc1 --format ID,Name,Size,DropletIDs` and `doctl compute firewall get "$FW_ID"`. Stop, and do not run provisioning again, when the volume's identity or attachment is ambiguous: two volumes match, a volume is attached to a droplet you do not expect, an attach ended with `Could not confirm the attach`, or the listing does not show the volume. Settle it by hand first, by volume ID in the DigitalOcean console.

If the filesystem UUID check fails, `docker compose down` first. If `vault-fw` shows a 443 rule before step 6, remove it with `doctl compute firewall remove-rules` and read the rules back as in step 1.

### Rehearsal

A rehearsal restores the latest volume snapshot onto a throwaway droplet while production (`vault`, `vault-data`, `vault-fw`, `vault.fro.bot`) keeps serving. It reaches the copy by IP address only, over `ssh -F /dev/null` with a temporary `known_hosts`, and runs its checks on the box. Nothing in it uses the name `vault.fro.bot`.

**Forbidden:** `/etc/hosts` edits, the ssh forward, `bun run deploy:vault`, `infra run`, `infra login`, `infra auth revoke-all`, `vault configure`, `vault snapshot-token` (each reaches a store by hostname, so it can land on production), any action on another host, CA rotation, step 6's `add-rules`, and opening 443 on any firewall. It changes no production droplet, volume, firewall rule or DNS record.

**State file.** Run every command from the checkout. Keep the IDs of steps 1 to 3 in a 0600 state file in the ignored `.context/vault-rehearsal/` directory, so a resume reads them instead of retyping them. Each step below appends to it with `save_state`; define the helper once per shell:

```bash
STATE=.context/vault-rehearsal/state.env
save_state() { ( umask 077; mkdir -p "$(dirname "$STATE")"; for v in "$@"; do printf '%s=%q\n' "$v" "${!v}"; done >> "$STATE" ); }
```

`%q` quotes each value, which `PROD_RULES` needs: it holds spaces. The file holds IDs, names, an IP and firewall rules, no secret; keep it 0600 anyway and delete it after the final check.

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
   save_state PROD_DROPLET_ID PROD_FW_ID PROD_VOLUME_ID PROD_IP PROD_RULES RESTORE_START DATE VAULT_DROPLET_NAME VAULT_FIREWALL_NAME VAULT_DATA_VOLUME
   ```

   With `--restore-uuid` given, a `--droplet-name` or a `--firewall-name` turns provisioning into rehearsal mode, and then all of `--droplet-name`, `--firewall-name` and `--data-volume` must be given, valid and not production's: `infra run` refuses before it reads the kit or starts the script, naming the flag that is missing (the script applies the same rules again before any cloud call). A droplet or firewall name is `vault-<lower-case words>`, and the data volume is `vault-data-rehearsal-<words>`. That prefix is reserved: rehearsal mode refuses any other volume name (a `vault-data-restore-<date>` volume may be a production rollback copy), and an ordinary restore refuses the prefix, naming the two flags it lacks.

2. **Make the volume.** Run step 1's snapshot lookup, volume creation and listing as written; they use only `$VAULT_DATA_VOLUME`. Skip its rename, power-off, `vault` name check and 443 removal, and step 2's DNS bullet: production keeps its name, its firewall and its record. Record the volume's ID now, when it has just been created; teardown deletes this ID and no other:

   ```bash
   REH_VOLUME_ID=$(doctl compute volume list --format ID,Name --no-header | awk -v n="$VAULT_DATA_VOLUME" '$2 == n {print $1}')
   ( [[ "$REH_VOLUME_ID" =~ $UUID_RE ]] && [ "$REH_VOLUME_ID" != "$PROD_VOLUME_ID" ] \
     || { echo "REFUSED: the volume ID is not one new UUID, or is production's. Stop here."; exit 1; } ) && echo "OK: recorded volume $REH_VOLUME_ID" \
     && save_state REH_VOLUME_ID
   ```

3. **Provision the copy.** Provisioning and `copy_ssh` need the kit key. Put it in a 0600 file inside a 0700 `mktemp -d` directory, and give it to provisioning and to `copy_ssh` by path. Loading the key into the ssh-agent would also work (`ssh-add <kit-key-file>`, then drop `-i`, `IdentitiesOnly` and `IdentityAgent=none` from `copy_ssh`), but an agent that is a gpg-agent stores a copy of the key; see [ssh -i with AddKeysToAgent fills gpg-agent](../solutions/integration-issues/ssh-i-with-addkeystoagent-fills-gpg-agent-2026-12-09.md). The key file must be unencrypted:

   ```bash
   KIT_DIR=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/vault-kit.XXXXXX"); KIT="$KIT_DIR/kit"
   ( umask 077; cat <kit-key-file> > "$KIT" ) && chmod 600 "$KIT" && echo "OK: kit key file at $KIT"
   REH_UUID=<filesystem UUID from the kit>
   save_state KIT_DIR KIT REH_UUID
   KIT_INPUTS="$KIT_DIR/inputs.env"
   ( umask 077; { printf 'VAULT_SSH_KEY=%s\n' "$(cat "$KIT")"; cat <kit-inputs-file>; } > "$KIT_INPUTS" )   # kit key + the kit's other inputs, one NAME=value per line
   save_state KIT_INPUTS
   bun run provision:vault -- --kit-file "$KIT_INPUTS" --restore-uuid "$REH_UUID" \
     --data-volume "$VAULT_DATA_VOLUME" --droplet-name "$VAULT_DROPLET_NAME" --firewall-name "$VAULT_FIREWALL_NAME"
   # the offline kit, never the store or .env. A rehearsal needs all four flags, each a rehearsal name; with any missing, or
   # a production name, the command refuses before it starts. The shell's VAULT_* names are not read.
   ```

   Right after provisioning, record the droplet's and the firewall's IDs, while they are the ones it just created. Teardown deletes these IDs and no other, never the result of a later lookup by name:

   ```bash
   REH_DROPLET_ID=$(doctl compute droplet list --format ID,Name --no-header | awk -v n="$VAULT_DROPLET_NAME" '$2 == n {print $1}')
   REH_FW_ID=$(doctl compute firewall list --format ID,Name --no-header | awk -v n="$VAULT_FIREWALL_NAME" '$2 == n {print $1}')
   ( [[ "$REH_DROPLET_ID" =~ ^[0-9]+$ ]] && [[ "$REH_FW_ID" =~ $UUID_RE ]] && [ "$REH_DROPLET_ID" != "$PROD_DROPLET_ID" ] && [ "$REH_FW_ID" != "$PROD_FW_ID" ] \
     || { echo "REFUSED: a rehearsal ID is missing, malformed or production's. Stop here."; exit 1; } ) && echo "OK: recorded droplet $REH_DROPLET_ID and firewall $REH_FW_ID" \
     && save_state REH_DROPLET_ID REH_FW_ID
   ```

   Provisioning skips the DNS check, creates `$VAULT_DROPLET_NAME` and `$VAULT_FIREWALL_NAME` (port 22 only), connects by the IP `doctl` reports, and pins that address's host keys in a temporary `known_hosts` under a new 0700 directory. It prints the file's path and stops at the fingerprint prompt; compare each key with the DigitalOcean console. It never touches `.github/known_hosts`. A rerun makes a new file: use the path of the last run, and delete the others as in step 5. Then define the helper:

   ```bash
   KH=<path printed by provisioning>
   COPY_IP=$(doctl compute droplet get "$VAULT_DROPLET_NAME" --format PublicIPv4 --no-header)
   ( [ -n "$COPY_IP" ] && [ "$COPY_IP" != "$PROD_IP" ] || { echo "REFUSED: the copy's IP is empty or production's. Stop here."; exit 1; } ) && echo "OK: $COPY_IP" \
     && save_state KH COPY_IP
   copy_ssh() {
     local tty=(); if [ "${1:-}" = -t ]; then tty=(-t); shift; fi
     ssh -F /dev/null "${tty[@]}" -i "$KIT" -o IdentitiesOnly=yes -o IdentityAgent=none \
       -o UserKnownHostsFile="$KH" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes root@"$COPY_IP" "$@"
   }
   ```

   The host allows six new SSH connections per 30 seconds (`ufw limit 22/tcp`): prefer one session to many commands.

4. **Checks, on the box.** One script does the whole step on the copy. It reads the unseal share once, at a hidden prompt on the copy, so the share never goes in argv or into the workstation's shell. It unseals through the unauthenticated API (`PUT /v1/sys/unseal`, the share as JSON on stdin of `curl` run inside the `openbao` container's network namespace with `nsenter`), and every later unseal reuses the share it already holds. The root token is decoded into a shell variable on the copy and never printed. Save the script (this writes it under the state directory, 0600):

   ```bash
   ( umask 077; mkdir -p .context/vault-rehearsal; cat > .context/vault-rehearsal/step4.sh <<'STEP4_EOF'
   # Rehearsal step 4, run on the copy as root: bash step4.sh <RESTORE_START>
   set -uo pipefail
   cd /opt/vault || exit 1
   RESTORE_START="$1"

   oid() { docker inspect -f '{{.State.Pid}}' "$(docker compose ps -q openbao)"; }
   api() { nsenter -t "$(oid)" -n curl -sS -H 'Content-Type: application/json' "$@"; }
   field() { python3 -c 'import json,sys; d=json.load(sys.stdin)
   for k in sys.argv[1].split("."): d=d[k]
   print(d)' "$1"; }

   printf 'Unseal share (from the kit): '; read -rs SHARE; echo
   [ -n "$SHARE" ] || { echo "FAIL: empty share"; exit 1; }

   unseal() {
     local i out
     for i in $(seq 1 30); do api http://127.0.0.1:8200/v1/sys/seal-status >/dev/null 2>&1 && break; sleep 2; done
     out=$(printf '{"key":"%s"}' "$SHARE" | api -X PUT -d @- http://127.0.0.1:8200/v1/sys/unseal)
     if printf '%s' "$out" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("sealed") is False else 1)'; then
       echo "OK: unsealed"
     else
       echo "FAIL: still sealed after the share (response not shown)"; return 1
     fi
   }

   echo "== 1. Unseal with the kit share"
   unseal || exit 1

   echo "== 2. The marker is the snapshot's own"
   M=$(cat /mnt/vault/marker/snapshot-marker 2>&1)
   if [[ "$M" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] && [[ "$M" < "$RESTORE_START" ]]; then
     echo "OK: marker $M predates the restore ($RESTORE_START)"
   else
     echo "FAIL: marker '$M' is not a timestamp older than $RESTORE_START"; exit 1
   fi

   echo "== 3. Root recovery from the share (token never shown)"
   cp config/openbao.hcl /root/openbao.hcl.orig
   cat >> config/openbao.hcl <<'HCL'

   listener "tcp" {
     address                                  = "127.0.0.1:8210"
     tls_disable                              = true
     disable_unauthed_generate_root_endpoints = false
   }
   HCL
   restore_hcl() { cp /root/openbao.hcl.orig config/openbao.hcl && rm -f /root/openbao.hcl.orig; }
   docker compose restart openbao >/dev/null 2>&1 || { echo "FAIL: restart"; restore_hcl; exit 1; }
   unseal || { restore_hcl; docker compose restart openbao >/dev/null 2>&1; exit 1; }
   for i in $(seq 1 15); do api http://127.0.0.1:8210/v1/sys/seal-status >/dev/null 2>&1 && break; sleep 2; done
   attempt=$(api -f -X POST http://127.0.0.1:8210/v1/sys/generate-root/attempt) || { echo "FAIL: generate-root attempt"; restore_hcl; exit 1; }
   nonce=$(printf '%s' "$attempt" | field nonce); otp=$(printf '%s' "$attempt" | field otp)
   result=$(printf '{"key":"%s","nonce":"%s"}' "$SHARE" "$nonce" | api -f -X POST -d @- http://127.0.0.1:8210/v1/sys/generate-root/update) \
     || { echo "FAIL: generate-root update"; api -X DELETE http://127.0.0.1:8210/v1/sys/generate-root/attempt >/dev/null; restore_hcl; exit 1; }
   encoded=$(printf '%s' "$result" | field encoded_token)
   BAO_TOKEN=$(printf '{"encoded_token":"%s","otp":"%s"}' "$encoded" "$otp" | api -f -X POST -d @- http://127.0.0.1:8210/v1/sys/decode-token | field data.token)
   export BAO_TOKEN; unset attempt nonce otp result encoded
   [ -n "$BAO_TOKEN" ] && echo "OK: a root token is held in BAO_TOKEN (not shown)" || { echo "FAIL: no root token"; restore_hcl; exit 1; }

   echo "== 3b. Remove the listener, restart, unseal, prove the listener is gone"
   restore_hcl || { echo "FAIL: config/openbao.hcl was not restored, so the temporary listener may still be configured. The copy is torn down next."; exit 1; }
   docker compose restart openbao >/dev/null 2>&1 || { echo "FAIL: restart. The copy is torn down next."; exit 1; }
   unseal || { echo "FAIL: unseal after the restart. The copy is torn down next."; exit 1; }
   code=$(api -o /dev/null -w '%{http_code}' http://127.0.0.1:8210/v1/sys/seal-status 2>/dev/null); rc=$?
   if [ "$rc" = 7 ] && [ "$code" = 000 ]; then echo "OK: the temporary listener on 8210 refuses connections"
   else echo "FAIL: 8210 did not refuse the connection (curl exit $rc, http $code), so the listener may still be up. The copy is torn down next."; exit 1; fi
   code=$(api -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8200/v1/sys/generate-root/attempt 2>/dev/null)
   if [ "$code" = 405 ]; then echo "OK: legacy generate-root endpoint is off (405)"
   else echo "FAIL: the legacy endpoint answered '$code', not 405. The copy is torn down next."; exit 1; fi
   unset SHARE

   echo "== 4. Checks with the root token, then revoke"
   bao() { docker compose exec -T -e BAO_TOKEN openbao bao "$@"; }
   verify_revoked() {      # OK only for a real HTTP 403 on a lookup with the revoked token
     local out
     if out=$(bao token lookup 2>&1 >/dev/null); then echo "FAIL: the token still works."; return 1
     elif printf '%s' "$out" | grep -Eq 'Code: 403\.'; then echo "OK: the revoked root token gets HTTP 403"
     else echo "UNCERTAIN: not an HTTP 403 (a transport or CLI error). Not counted until verify_revoked prints OK."; return 2; fi
   }
   verify_loop() {         # reruns verify_revoked only, never the revoke
     local rc a
     while :; do
       verify_revoked; rc=$?
       [ "$rc" = 2 ] || return "$rc"
       { printf 'Enter reruns verify_revoked only (never a second revoke), q gives up: '; read -r a; } || return 2
       [ "$a" = q ] && return 2
     done
   }
   revoke_root() {         # the revoke must exit 0 before a 403 counts
     local a
     until bao token revoke -self >/dev/null; do
       echo "FAIL: revoke -self failed, so the token may be alive."
       { printf 'Enter reruns the revoke, q gives up: '; read -r a; } || return 1
       [ "$a" = q ] && return 1
     done
     verify_loop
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
   if rehearsal_checks; then unset BAO_TOKEN; echo "PASS: every check printed OK."; exit 0
   else echo "NOT PASSED: do not record a pass. The copy is torn down next, which also ends any live root token on it."; unset BAO_TOKEN; exit 1; fi
   STEP4_EOF
   )
   ```

   Then send it over ssh stdin and run it with a TTY (the hidden prompts need one). The script removes itself from the copy when it ends:

   ```bash
   copy_ssh 'umask 077; cat > /root/step4.sh' < .context/vault-rehearsal/step4.sh
   copy_ssh -t "bash /root/step4.sh '$RESTORE_START'; rc=\$?; rm -f /root/step4.sh; exit \$rc"
   ```

   The script's checks and what each proves:
   1. **Unseal with the kit share.** `OK: unsealed`.
   2. **The marker is the snapshot's own.** A restored volume carries the marker of the snapshot it came from, and the copy has no snapshot service (the deploy installs it and `vault snapshot-token` gives it a token, both forbidden here), so nothing on the copy refreshes it. It must be a timestamp older than `RESTORE_START`.
   3. **Root recovery.** The exchange of [Root recovery](#root-recovery-from-the-unseal-share) steps 1 to 4, with the share held by the script instead of typed each time: add the loopback listener, restart and unseal, decode the token into `BAO_TOKEN`, remove the listener, restart and unseal again. Port 8210 must then refuse the connection, and port 8200 must answer `405` to the legacy `generate-root` endpoint.
   4. **The checks that use the root token.** They print only pass or fail: `kv/data/config/hosts` is readable (exit status only, the record is not shown), the token authenticates, and a Raft snapshot is taken in the container's `/tmp`, never on the data volume, and removed. Only then `bao token revoke -self`, and a follow-up lookup with the same token must return HTTP 403.

   A KV read, a lookup or a snapshot that fails stops the script before the revoke, so a rejected token is never reported as revoked; a 403 counts only after `revoke -self` exited 0. The script ends with `PASS: every check printed OK.`; do not record a pass without that line.

   - **`verify_revoked` is `UNCERTAIN`** (not a 403: a transport or CLI error) after `revoke -self` exited 0. The script keeps the token and offers Enter to rerun `verify_revoked` only. Never run the revoke a second time. If a retry prints `OK: the revoked root token gets HTTP 403`, the pass counts: the revoke exited 0 and a real 403 followed. If you give up (`q`), the script exits without `PASS`; record no pass, and rerun the whole step only on a copy you tear down after.
   - **`revoke -self` fails** (`FAIL: revoke -self failed`): the root token may be alive. Enter reruns the revoke; or give up and tear the copy down, which ends the token.
   - **A `3b` check prints `FAIL`** (the config was not restored, 8210 still answers, or 8200 does not answer exactly 405): the script stops before the token checks and the recovered root token is not revoked. The copy is torn down next, which ends it.
   - **The ssh connection drops, or the script stops, between "3. Root recovery" and "3b"**: `config/openbao.hcl` on the copy may still hold the temporary listener (the original is `/root/openbao.hcl.orig`). Do not reuse the copy: tear it down.

   `C install-trust --static` is not part of a rehearsal. It pins from the repo's `known_hosts` under the name `vault.fro.bot` (`hostKeyAliasFor`, `packages/cli/scripts/cert-cutover.ts`) and fetches the CA key from `https://vault.fro.bot` (`SSH_CA_PUBLIC_KEY_URL`, `packages/shared/server/ssh-ca-reconcile.ts`), so it cannot use the temporary file and would read production's endpoint.

5. **Tear down by the IDs recorded at creation.** Teardown deletes `REH_DROPLET_ID`, `REH_FW_ID` and `REH_VOLUME_ID`, which steps 2 and 3 recorded, and a fresh lookup by name is only a cross-check. It aborts before any delete unless all three `PROD_*` IDs from step 1 and all three `REH_*` IDs are set and well formed (a droplet ID is digits, the other four are UUIDs), no rehearsal ID is a production ID, the names carry the rehearsal prefixes, and each name still resolves to its recorded ID. `doctl` asks for confirmation on each delete; keep that prompt. After a partial delete the cross-check refuses a rerun: delete the rest by their recorded IDs in the DigitalOcean console.

   `doctl compute volume delete` returns before the volume leaves the listing, and it cannot delete while the listing still shows the deleted droplet attached. So the last part polls the listing for the recorded volume ID, up to 5 minutes, runs the delete once the attachment shows `[]`, and then confirms the ID is gone.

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
     LIST=$(doctl compute droplet list --format ID,Name --no-header) || fail "the droplet listing failed"
     [ "$(printf '%s\n' "$LIST" | awk -v n="$VAULT_DROPLET_NAME" '$2 == n {print $1}')" = "$REH_DROPLET_ID" ] \
       || fail "the droplet named $VAULT_DROPLET_NAME is not the recorded one"
     LIST=$(doctl compute firewall list --format ID,Name --no-header) || fail "the firewall listing failed"
     [ "$(printf '%s\n' "$LIST" | awk -v n="$VAULT_FIREWALL_NAME" '$2 == n {print $1}')" = "$REH_FW_ID" ] \
       || fail "the firewall named $VAULT_FIREWALL_NAME is not the recorded one"
     LIST=$(doctl compute volume list --format ID,Name --no-header) || fail "the volume listing failed"
     [ "$(printf '%s\n' "$LIST" | awk -v n="$VAULT_DATA_VOLUME" '$2 == n {print $1}')" = "$REH_VOLUME_ID" ] \
       || fail "the volume named $VAULT_DATA_VOLUME is not the recorded one"
     doctl compute droplet delete "$REH_DROPLET_ID" && doctl compute firewall delete "$REH_FW_ID" || exit 1
     deleted=''
     for _ in $(seq 1 60); do
       LIST=$(doctl compute volume list --format ID,DropletIDs --no-header) || { echo "UNCERTAIN: the volume listing failed; retrying."; sleep 5; continue; }
       ROW=$(printf '%s\n' "$LIST" | awk -v v="$REH_VOLUME_ID" '$1 == v')
       [ -z "$ROW" ] && break      # absent only from a listing that succeeded
       if [ -z "$deleted" ] && [ "$(printf '%s\n' "$ROW" | awk '{print $2}')" = '[]' ]; then
         doctl compute volume delete "$REH_VOLUME_ID" && deleted=1
       fi
       sleep 5
     done
     LIST=$(doctl compute volume list --format ID --no-header) \
       || { echo "UNCERTAIN: the final volume listing failed, so the delete is unproven. List the volumes again before counting it."; exit 2; }
     [ -z "$(printf '%s\n' "$LIST" | awk -v v="$REH_VOLUME_ID" '$1 == v')" ] \
       && echo "OK: volume $REH_VOLUME_ID is gone" \
       || { echo "NOT GONE: volume $REH_VOLUME_ID is still listed after 5 minutes. Delete it by its recorded ID in the DigitalOcean console."; exit 1; } )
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

   Last, remove the kit key file and the step 4 script. The workstation is macOS: `rm -P` overwrites the file before unlinking it (use plain `rm -f` on another system, as the block does). This is not secure erasure: the key file is short-lived, and SSDs and copy-on-write filesystems such as APFS may keep the old blocks. Remove the state file after step 6, not before:

   ```bash
   ( [ -n "$KIT_DIR" ] && [ "$KIT" = "$KIT_DIR/kit" ] && [ -f "$KIT" ] && [ ! -L "$KIT" ] && case "$KIT_DIR" in */vault-kit.??????) true;; *) false;; esac \
     && { if [ "$(uname -s)" = Darwin ]; then rm -P "$KIT"; else rm -f "$KIT"; fi; } && rmdir "$KIT_DIR" && echo "OK: removed the kit key file" \
     || { echo "REFUSED: $KIT is not the kit key file made in step 3. Nothing deleted."; exit 1; } )
   rm -f .context/vault-rehearsal/step4.sh
   ```

6. **Final production check.** Droplet, volume and firewall must be as recorded, DNS must lead to production, and production must answer. These are reads; `PROD_RULES` comes from step 1 (from the state file after a resume):

   ```bash
   doctl compute droplet get "$PROD_DROPLET_ID" --format ID,Name,PublicIPv4,Status --no-header     # vault, $PROD_IP, active
   doctl compute volume list --format ID,Name,DropletIDs --no-header | grep -F "$PROD_VOLUME_ID"      # still attached to $PROD_DROPLET_ID
   [ "$(doctl compute firewall get "$PROD_FW_ID" --format InboundRules --no-header)" = "$PROD_RULES" ] && echo "OK: vault-fw unchanged"
   dig +short vault.fro.bot                                                                          # $PROD_IP
   curl -fsS https://vault.fro.bot/v1/sys/seal-status                                                # "sealed": false
   git status --short .github/known_hosts                                                            # prints nothing
   no_rehearsal() {      # OK only after a listing that succeeded and holds no rehearsal name
     local out
     out=$(doctl compute "$1" list --format Name --no-header) || { echo "UNCERTAIN: doctl $1 list failed, so nothing is proven. Rerun."; return 2; }
     if printf '%s\n' "$out" | grep -Fq rehearsal; then echo "FAIL: a rehearsal $1 is still listed:"; printf '%s\n' "$out" | grep -F rehearsal; return 1
     else echo "OK: no rehearsal $1 is listed"; fi
   }
   for r in droplet volume firewall; do no_rehearsal "$r"; done                                      # three OK lines
   ```

   Record the rehearsal in the [table below](#restore-rehearsal), then delete `.context/vault-rehearsal/state.env`.

   **Resuming a rehearsal** (a new shell, or a rerun after a failure): load the state file, then redefine `save_state` and `copy_ssh` from steps above. Never fill the `PROD_*` or `REH_*` IDs from a fresh lookup by name. If the file is lost, re-export the same variables from your records, the IDs also show in the DigitalOcean console; quote `PROD_RULES`, which holds spaces (`PROD_RULES='<recorded rules>'`), and re-export it, because step 6 compares against it. Provisioning needs all three names and the UUID; with any missing it refuses (the reserved volume prefix stops it becoming an ordinary restore) and never guesses.

   ```bash
   set -a; . .context/vault-rehearsal/state.env; set +a      # PROD_*, PROD_RULES, REH_*, names, RESTORE_START, REH_UUID, KIT, KIT_INPUTS, KH, COPY_IP
   [ -f "$KIT" ] || echo "The kit key file is gone: redo step 3's kit block, then save_state KIT_DIR KIT"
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
   printf 'Unseal share: '; read -rs share; echo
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

   Then check that the listener is gone and the legacy endpoint is off, from the restarted container's network namespace. A restart gives OpenBao a new PID, so look it up again; these probes are reads and can be rerun on their own:

   ```bash
   pid=$(docker inspect -f '{{.State.Pid}}' "$(docker compose ps -q openbao)")
   nsenter -t "$pid" -n curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8210/v1/sys/seal-status                 # must fail to connect: 000, curl exit 7
   nsenter -t "$pid" -n curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8200/v1/sys/generate-root/attempt  # must print 405
   ```

   If 8210 still answers, `config/openbao.hcl` still has the extra listener: check it against the repository's copy (the backup in `/root` is gone after the `cp`), fix it, then restart, unseal and probe again. The next deploy would also put the repository's `openbao.hcl` back, which has no extra listener.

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
   printf 'Root token: '; read -rs T; echo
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

## GitHub Actions sign-in (CI roles)

A CI deploy job signs in to the store with its own GitHub OIDC token, at `auth/github-actions`, separate from the operator's Dex sign-in. This section is the store side: the mount, the rules every CI role must meet, the kill switch and what a restore changes. The deploys of `broker`, `cliproxy`, `dashboard`, `gateway`, `keeweb`, `traces`, `umami` and `vpn` use it ([below](#store-fed-deploys)) (`docs/plans/2026-12-11-001-feat-vault-ci-gateway-oidc-plan.md`). The vault's own deploy, backup and status workflows never use it, and recovery and bootstrap never depend on it.

What the mount is:

- The auth method is `jwt`, with GitHub's issuer (`https://token.actions.githubusercontent.com`) found by discovery, `RS256` only, no pinned key and no default role. The file is `apps/vault/config/auth/github-actions.json`; `vault configure` compares every field of it and repairs drift.
- Every role accepts one audience, `https://vault.fro.bot/github-actions`. The deploy job must ask GitHub for a token with that audience; a token minted for any other audience, including the operator's sign-in, is refused.
- A role file (`config/roles/ci-<app>.json`) is the only per-app file. It binds the numeric `repository_id` and `repository_owner_id`, the `environment` (the app's own Environment, named exactly `<app>`), `ref` (`refs/heads/main`), `ref_protected` (`true`), `job_workflow_ref` (`marcusrbrown/infra/.github/workflows/deploy-<app>.yaml@refs/heads/main`: the app's own called workflow), `workflow_ref` (`marcusrbrown/infra/.github/workflows/deploy.yaml@refs/heads/main`: the router) and `event_name` (`push` and `workflow_dispatch` only). All are exact strings; the role type is `string` matching, so a `*` would not be a wildcard, and the checker refuses one anyway. It never binds `sub`. Two roles that bind the same identity (a copied role file) are refused.
- Its token is a `service` token (it has an accessor), with no default policy, a `token_num_uses` of one per record the manifest names for `ci:<app>` plus one for `auth/token/revoke-self`, and a TTL, max TTL and explicit max TTL of about a minute (two minutes is the most the checker allows). Its three JWT leeways (`clock_skew_leeway`, `expiration_leeway`, `not_before_leeway`) are each written explicitly, 1 to 60 seconds: a `0` is OpenBao's unstated default (60 seconds on a real 2.7.3, though its API page says 150 for `exp` and `nbf`) and `-1` means no slack at all, so neither is accepted.
- The policy is not a file. `vault configure` generates `ci-<app>` from `apps/vault/config/inputs.json`: `read` on exactly the records the manifest names for `ci:<app>`, `update` on `auth/token/revoke-self`, nothing else. It writes that text and compares it on every run, so a policy widened by hand is rewritten. A `policies/ci-<app>.hcl` file is refused. To change what an app reads, change the manifest, never a policy.
- The apply runs the CI part in a fixed order: the CEL inventory, then the mount config, then the roles (declared ones created or repaired, undeclared ones deleted), then the `ci-*` policies no role file names (deleted: the apply converges to exactly the declared set, and a role removed never leaves its policy behind), and only then the `ci-<app>` policies. A refusal in an earlier step leaves every stored `ci-*` policy as it was; a refused policy delete stops the apply and names the policy. A role made again under a removed name therefore starts from no policy, and its token reads nothing until the new one is written. The same holds when a role is not live yet and a stored `ci-<app>` policy is found (a removed role whose policy delete was refused): the apply deletes that policy before it creates the role, and stops there, naming the policy, if the delete is refused. A role that is already live keeps the order above: its policy is rewritten last. A role whose policy is not stored yet only has fewer rights: OpenBao 2.7.3 accepts a role naming a policy that does not exist, and its token matches nothing until the policy is written (recorded on a real store).
- `vault configure` checks all of that before any request. A role with a missing claim, a glob, a missing token limit, a leeway outside 1 to 60, another app's Environment or workflow, or the same identity as another role is refused, naming the file.
- One role exists per migrated app (`ci-broker`, `ci-cliproxy`, `ci-dashboard`, `ci-gateway`, `ci-keeweb`, `ci-traces`, `ci-umami`, `ci-vpn`), each bound to the claims a router run of that app's deploy job carried (2026-12-15; the claim shape is the same for every app, only the Environment and the called file differ). The gateway's role is written to that shape without a capture of its own: its first router run is the check, and a refused login there (`refused the login ... for role gateway`) means a claim differs, so capture them as below. A role is added with the workflow change that moves its app. `ci:<app>` reads the records the manifest names for it, plus `config/hosts` for the host names (the status tier reads the same record), and `revoke-self`: `token_num_uses` is the number of records plus one. The `keeweb` role reads one record (`keeweb/deploy`, no host record: the deploy has its default host), so its token has two uses. KeeWeb's job runs `ci exec` twice (the build, then the one deploy, with or without `--nginx`): each logs in on its own and gets its own token, so each token needs one read and one `revoke-self`, which the two uses cover. The role does not count steps.

**A refused request spends a use** (recorded on OpenBao 2.7.3): the count drops before the policy check. A CI token that makes one request its policy refuses cannot also read its record and call `revoke-self`; the minute-long TTL then ends it. The deploy step must make only the requests its policy grants.

### Mounting it: a root apply

The operator policy cannot mount an auth method, so the first apply of this mount is a root apply, explicit and separate from every later change. An operator apply that finds the mount missing does not stop there: it applies everything else (the policies, login MFA, OIDC, SSH, the token roles and the host names), skips the GitHub Actions sign-in step (the CI roles and `ci-*` policies need the mount), and then exits nonzero with "Mounting the GitHub Actions auth method needs the root token. Everything else was applied". A change to a policy or a token role therefore never waits for a root token; only the mount does.

1. Recover a root token from the unseal share: [Root recovery from the unseal share](#root-recovery-from-the-unseal-share).
2. In a terminal, from the checkout, with `VAULT_OIDC_CLIENT_SECRET` set from the offline kit (the apply writes it only when the OIDC config differs):

   ```bash
   bun packages/cli/src/cli.ts vault configure --root
   ```

   On a configured store this writes `mount auth/github-actions`, `github-actions config` and the updated `policy operator`, shows no new TOTP seed ("already enrolled"), and leaves the root token valid.
3. Revoke the recovered root token: `bun packages/cli/src/cli.ts vault configure --revoke-root`.
4. `infra login`, then `bun packages/cli/src/cli.ts vault configure` as the operator: it must report "No changes: the store already matches." A second run that writes anything is a bug.
5. Check: `bunx @marcusrbrown/infra vault status` is unchanged, and the store lists `github-actions/` with type `jwt` and no role under it.

### Capturing claims before a role exists

A role is created only from claims a protected run printed (decoded names and values, never the token). The roles above were bound to the claims of the umami router run, which has the same shape for every app. For a new app, capture them from a run of its deploy job through the router, once for a push and once for a manual dispatch, and check the values against the rules above (the `job_workflow_ref` must be the called workflow, the `workflow_ref` the router, `event_name` the event of the run). Write the role file from those values (the policy is generated, so there is no second file), and apply with `vault configure`. To capture them, add a temporary step to its callee that requests an ID token for the audience with `curl` (`$ACTIONS_ID_TOKEN_REQUEST_URL` and `$ACTIONS_ID_TOKEN_REQUEST_TOKEN`), prints `::add-mask::` for the token, then prints only the decoded claim names the role binds (`git show 113b1dff` is the step used for umami); remove it in the PR that adds the role.

### Store-fed deploys

`broker`, `cliproxy`, `dashboard`, `gateway`, `keeweb`, `traces`, `umami` and `vpn` deploy from the store. Their inputs live in the store only and a rotation writes the store; the exceptions are named in step 5 below. Each `.github/workflows/deploy-<app>.yaml` is called by the router (`deploy.yaml`) only, and its deploy step runs `bun --no-env-file ../../packages/cli/src/cli.ts ci exec --app <app> -- bun --no-env-file src/deploy.ts` from `apps/<app>` of the checked-out source. No store-held input reaches the workflow, and no `.env` is read anywhere in the chain: both Bun processes get `--no-env-file` (Bun before 1.3.3 ignores it silently; the job's `setup-bun` installs the latest, and `exec.test.ts` runs a real child beside a sentinel `.env` to see it hold). The checkout does not keep the job token (`persist-credentials: false`). Only the deploy job holds `id-token: write`, and its router caller grants it. `infra ci exec`:

1. refuses outside GitHub Actions, then asks GitHub (in-process, a bounded 15 seconds) for an ID token for the audience above, and logs in to `auth/github-actions/login` as role `<app>`;
2. reads the records the manifest declares for `deploy:<app>` (one read each; `--command build` reads `build:<app>` instead, below), then ends its token with `revoke-self` before the deploy starts (the token lives about a minute, so it cannot be left to the end of a deploy). A revoke the store refuses or cannot answer stops the run before the command: the masks are printed first, and the message names the token's accessor so you can revoke it by hand (`infra auth revoke-all` ends every CI token);
3. emits `::add-mask::` for every line of every value read, then prints `ci exec: logged in to the store as role <app>: token accessor <accessor>, run <id> attempt <n>` and the input names it read (never a value). The masking was verified on the umami pilot (run 49722590995), and `exec.test.ts` covers the `::add-mask::` lines;
4. requires `<APP>_SSH_KEY` on this path, for a deploy (the manifest keeps it optional for a workstation, where an ssh-agent or a certificate stands in; the CI job has neither), so a store without it stops here, naming it, and starts nothing. A `build` step declares no key and is not asked for one;
5. starts the command with exactly `PATH`, `HOME`, the names the manifest declares for the deploy, and the names the step itself carries that the store cannot hold. Nothing goes to `$GITHUB_ENV`, a step output or an artifact, and the child holds no credential for the store or for GitHub.

The names the step carries (the manifest's `ci-only` inputs, plus what `CI_APP_RUNTIME_ENV` in `ci/exec.ts` hands one app):

| App | From the step |
| --- | --- |
| `umami`, `broker`, `cliproxy` | none (`CLIPROXY_MANAGEMENT_URL` of broker is optional and unset: the deploy defaults it) |
| `keeweb` | none from the manifest; `ci exec` passes the runner's `CI` flag (`CI_APP_RUNTIME_ENV`), which `build.ts` reads to refuse an empty Dropbox secret. The workflow's `deploy_nginx` input (the callee's, set by the router) only decides whether the nginx step runs |
| `vpn` | `VPN_PEERS`, the roster, which stays a GitHub Environment secret (`vpn client add\|remove` sync it) |
| `traces` | `TRACES_COLLECTOR_IMAGE`, from the digest the workflow's own `build-collector` job pushed |
| `dashboard` | `DEPLOY_VERSION` and `DEPLOY_DIGEST` (the release inputs), and the runner's `GITHUB_OUTPUT` file |
| `gateway` | `GATEWAY_IMAGE_DIGEST` and `WORKSPACE_IMAGE_DIGEST`, from the digests the workflow's own `build-images` job pushed. The gateway's Environment variables (the binder allowlist and the VAPID public key, subject and key version) are store inputs too: none stays in GitHub |

**KeeWeb builds with a secret, so it reads the store twice.** The Dropbox secret goes into `dist/config.json` at build time, and the deploy needs the SSH key. The job therefore runs `ci exec --app keeweb --command build -- bun --no-env-file src/build.ts` (names declared for `build:keeweb`: `DROPBOX_APP_SECRET` only), then `ci exec --app keeweb -- bun --no-env-file src/deploy.ts` (`deploy:keeweb`: `KEEWEB_SSH_KEY`), with `--nginx` added when the router's `deploy_nginx` says so. The split is not a credential boundary. Both steps log in with the same job identity, the role's policy grants the whole `keeweb/deploy` record, and each `ci exec` reads the whole `keeweb/deploy` record; only the environment of the child process is filtered, so the build's child is handed `DROPBOX_APP_SECRET` (and `CI`) and not `KEEWEB_SSH_KEY`. That narrows what the build tooling can see, nothing more. That is two logins in all, never three: the nginx choice is made before the deploy login starts, because `deploy.sh --nginx` uploads the content too, and a second login for the nginx config could fail after the content went live. `apps/keeweb/src/deploy.ts` writes the key to a `0600` file in a private temporary directory, runs `deploy.sh` with `KEEWEB_SSH_KEY_FILE` set (every `ssh`, `scp` and `rsync` then names that file with `IdentitiesOnly`), and removes the file whatever happened. Without the variable `deploy.sh` is unchanged, so `infra keeweb deploy --local` still uses your ssh-agent. KeeWeb is on `STORE_FED_APPS` and not on the certificate list: its host is the Mail-in-a-Box server, which has no store certificate, so the key is a static one, [rotated by hand](#keeweb-deploy-key).

A sealed, unreachable or refusing store, a missing required input or a missing `id-token: write` stops it before the command starts, with the cause named and no value. **There is no fallback to the GitHub secrets.** A sealed store: `infra vault unseal`, then run the deploy again.

Two ways in, both through the router: a push to `main` that changes the app's files, and a dispatch of the router for that app only, `gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=<app>` (`infra <app> deploy` does the same; the dashboard's `--image-version` and `--digest` become the router's `version` and `digest` inputs, which only the dashboard job receives; `infra keeweb deploy` sends `-f app=keeweb` and nothing else, because the router has no nginx input: a dispatch for keeweb, or for no app, always includes the nginx config, as the standalone workflow's dispatch did, and a push includes it only when a nginx file changed). The router's `app` input is empty for every app, as before. Do not run a local and a CI deploy of one app at the same time; there is no lock.

**Moving a new app to the store, in this order** (with its role file and workflow change in the repository):

1. **Apply the role.** An operator `vault configure` (no root token: the mount exists) writes `ci role <app>` and `policy ci-<app>`; the second run must write nothing:

   ```bash
   bun packages/cli/src/cli.ts vault configure
   ```

2. **Put the SSH key in the store.** The CI child has no ssh-agent and no certificate, so `ci exec` requires `<APP>_SSH_KEY` in `<app>/deploy`. A host with no store certificate (KeeWeb's) takes `vault inputs set <APP>_SSH_KEY --stdin` instead: [KeeWeb deploy key](#keeweb-deploy-key). Otherwise `C rotate-deploy-key --app <app> --github-copy` (`C` is the function in [cert-ssh-cutover.md](cert-ssh-cutover.md#the-tool); run it with `--plan` first) opens the operator session once (one Touch ID), makes a new key, proves it on the host, writes it to `<app>/deploy` (check-and-set on the version it read before touching the host) and, because of `--github-copy`, sets the GitHub secret too, so the rollback copy holds the same key. With no `--host`, the host comes from the store (`config/hosts`, or `vpn/address` for the VPN box) through that same session. **Once the GitHub copies are deleted, rotate without the flag.** A store write that is refused or whose outcome is not known stops before `gh` with the marker left (both keys authorized): follow the supersede procedure in [cert-ssh-cutover.md](cert-ssh-cutover.md), then retire the old key with `keys retire` once the new one is in the keep set.
3. **Check the inputs:** `bunx @marcusrbrown/infra vault inputs status`. Every required input of `deploy:<app>` must be present; `vault inputs set <NAME>` fills a gap, and `vault inputs recover` reads what only a host or a GitHub variable holds.

   `inputs status` lists optional inputs under `optional, missing` but does not fail on them. Check that list for the inputs below, which the manifest marks optional but the deploy needs:

   - **cliproxy:** `CLIPROXY_API_KEY` and `CLIPROXY_OPENCODE_GO_KEY` must both be present in `cliproxy/deploy`. The manifest marks them optional, but the committed settings enable OpenCode Go, so the deploy stops without them.
   - **gateway, the live override:** before a gateway deploy that changes the operator inputs, confirm the host's override is intact: `bunx @marcusrbrown/infra ssh gateway -- grep -c GATEWAY_OPERATOR_BIND_HOST: /opt/gateway/deploy/compose.override.yaml` (the path the deploy writes: `/opt/gateway` plus `deploy/compose.override.yaml`). Expect a count of at least 1 while the listener is enabled. A count of 0 (grep then exits 1) or a missing file means the listener is off or the override is gone: do not deploy until you know which, because the store-backed deploy reads that file to decide whether it may turn the listener off.
   - **gateway:** the CI deploy writes exactly what the store holds, and an absent optional group is *off*, not "unchanged": only the push quartet and the operator listener trio are guarded: the step passes `--store-backed`, so an empty quartet over a host that still has push files stops the deploy before it changes anything (turn push off on purpose with `infra gateway deploy --local --disable-push --gateway-image-digest sha256:… --workspace-image-digest sha256:…`, after you have the verified image pair: see the rollback in [`operator-push-enablement.md`](operator-push-enablement.md#rollback)). The listener guard is described below; every other group is not guarded. Run `bunx @marcusrbrown/infra vault inputs recover --app gateway --dry-run`, then without `--dry-run`, and compare `inputs status` with what the host runs today before a dispatch that changes the groups below:
     - the **push quartet** (`GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY`, `_PRIVATE_KEY`, `_SUBJECT`, `_KEY_VERSION`) is all four or none: one to three values are refused, and none stops the deploy while the host still has the push files. It is enabled in production, so all four must be present;
     - the **operator listener** trio (`GATEWAY_OPERATOR_BIND_HOST`, `_BIND_PORT`, `_PUBLIC_ORIGIN`) is all-or-none, and with it on the deploy needs the four **auth** inputs (`GATEWAY_OPERATOR_GITHUB_CLIENT_ID`, `_GITHUB_CLIENT_SECRET`, `_CSRF_SECRET`, `_ALLOWLIST`) and both `GATEWAY_VPC_IP` and `DASHBOARD_VPC_IP`; a missing trio turns the listener off, except that the step passes `--store-backed`: with the trio empty over a host whose `compose.override.yaml` still runs the listener, the deploy stops before it changes anything and names the three inputs (turn the listener off on purpose with `infra gateway deploy --local --disable-operator --gateway-image-digest sha256:… --workspace-image-digest sha256:…`, after you have the verified image pair and have unset the trio and the four auth inputs: see the rollback in [`gateway-operator-auth-lifecycle.md`](gateway-operator-auth-lifecycle.md#rollback)). The same stop covers a host that has a gateway install but no `compose.override.yaml` (a deploy that may have been interrupted): it cannot say whether the listener runs;
     - the **announce** pair (`GATEWAY_WEBHOOK_SECRET`, `GATEWAY_PRESENCE_CHANNEL_ID`) is both or neither; both set exposes `POST /v1/announce`;
     - `GATEWAY_BINDER_ALLOWLIST`: empty means `/add-project` refuses everyone;
     - `WORKSPACE_OPENCODE_MODEL` and `WORKSPACE_OPENCODE_CONFIG` are optional in the manifest but the deploy stops without them;
     - `OBJECT_STORE_HOSTS` and `S3_PREFIX` are not recoverable (see the recovery table): re-enter them with `inputs set` if the host used them. `GATEWAY_SSH_KEY` is required on this path (step 2).
   - **keeweb:** nothing optional. Check that `deploy-kw` accepts the stored key before the first dispatch after a key change, with the pinned login check and the fingerprint record in [KeeWeb deploy key](#keeweb-deploy-key) (`ssh -F /dev/null -i <file> -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o PreferredAuthentications=publickey -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PWD/.github/known_hosts" deploy-kw@box.heatvision.co true`). The KeeWeb job needs no `config/hosts` entry: the host, user and site directory are `deploy.sh`'s defaults.
   - **traces:** the deploy opens ingest only when the store's `TRACES_INGEST_OPEN` is exactly `true`. Read the intended state from the repository variable (`gh variable get TRACES_INGEST_OPEN --repo marcusrbrown/infra`) and match it in the store: `bunx @marcusrbrown/infra vault inputs set TRACES_INGEST_OPEN` (type `true` only if ingest is meant to be open, otherwise `false`). Confirm the stored `TRACES_LANGFUSE_PUBLIC_KEY` and `TRACES_LANGFUSE_SECRET_KEY` are the live Application-role pair, not the bootstrap pair. After the run, and before step 5, check that the ingest state matches that intent: `bunx @marcusrbrown/infra traces ingest status`.
4. **The first router-dispatched deploy is the check.** Dispatch it as above and approve the `<app>` Environment. The log must show the `ci exec:` lines, the accessor and the input count, and no value. `bunx @marcusrbrown/infra auth reads <accessor from the log> --policy ci-<app>` lists the reads the role allows; the result is PARTIAL by design (the token has ended), and the accessor line in the run log is how a CI read is traced.
5. **Delete the GitHub copies** of what the deploy now reads (`gh secret delete <NAME> --env <app>`, and the Environment variables the manifest moved), never before step 4 has passed. The Environment itself stays (it holds the approval gate and the deployment branch policy). A record two apps read loses its GitHub copy only after both have deployed from the store. These stay in GitHub: `VPN_PEERS`, the repository secret `CLIPROXY_API_KEY` (the auth monitor reads it: a rotation writes both) and the repository variable `TRACES_INGEST_OPEN` (the monitor reads it: a change is written to both).

### KeeWeb deploy key

`rotate-deploy-key` does not rotate this key: it connects with a store certificate, and the Mail-in-a-Box host has none. The key is the `deploy-kw` user's, stored as `KEEWEB_SSH_KEY` in `keeweb/deploy`. Rotation and retirement are manual and rare, and nothing is inferred: every key that goes into the store has its **fingerprint recorded**, and retiring a key means naming that recorded fingerprint. No script decides what to remove, and no comment tag on a key means anything.

**The login check.** Every check below uses this one command, from the repository root, with `KEY` set to the private key file being proved. It reads no ssh config, offers no key but `$KEY`, uses no agent, and trusts only the host keys pinned in `.github/known_hosts` (`box.heatvision.co` is listed there; a changed host key stops it, so do not bypass it). It prints nothing and exits 0 when the key logs in:

```bash
ssh -F /dev/null -i "$KEY" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o PreferredAuthentications=publickey -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PWD/.github/known_hosts" deploy-kw@box.heatvision.co true
```

**The fingerprint record.** For the exact file that goes into the store, and without printing the key:

```bash
ssh-keygen -y -f "$KEY" | ssh-keygen -lf -
```

Store the `SHA256:...` it prints next to the key in the password manager. A retirement later needs it.

**Seeding (the store has no `KEEWEB_SSH_KEY` yet).** The existing `deploy-kw` key is the one `setup-deploy-user.ts` made on the host. Fetch it to a private directory, prove it, record its fingerprint, then store it:

```bash
KDIR=$(mktemp -d) && KEY="$KDIR/id"
ssh root@box.heatvision.co 'cat /home/deploy-kw/.ssh/id_ed25519' > "$KEY" && chmod 600 "$KEY"
# the login check above, then:
ssh-keygen -y -f "$KEY" | ssh-keygen -lf -     # record this fingerprint
bun --env-file=/dev/null packages/cli/src/cli.ts vault inputs set KEEWEB_SSH_KEY --stdin < "$KEY"
rm -rf "$KDIR"
```

The published CLI, `bunx @marcusrbrown/infra vault inputs set …`, does the same. The write is version-checked, byte for byte, and never printed.

**Rotation.** Do it with the old key still authorized until the new one has deployed. Run steps 1 to 8 in one shell: `KDIR` carries the key directory from one step to the next. `OLD` is the fingerprint recorded for the key being replaced; if you do not have it, rotate anyway and treat retirement as blocked (see below).

1. Generate the new key in a private directory (`mktemp -d` makes it `0700`):

   ```bash
   KDIR=$(mktemp -d) && KEY="$KDIR/id" && echo "key directory: $KDIR"
   ssh-keygen -q -t ed25519 -N "" -C "keeweb-ci $(date +%F)" -f "$KEY"
   ```

   The comment is a label for you; nothing reads it.
2. Append the public key to `/home/deploy-kw/.ssh/authorized_keys` as root. A missing final newline in the file is added first, and the old entries stay:

   ```bash
   ssh root@box.heatvision.co 'f=/home/deploy-kw/.ssh/authorized_keys; [ -z "$(tail -c1 "$f")" ] || echo >> "$f"; cat >> "$f"' < "$KEY.pub"
   ```

3. Run the login check above with the new key (`KEY="$KDIR/id"`). Do not store a key that fails it.
4. Record the new fingerprint: `ssh-keygen -y -f "$KEY" | ssh-keygen -lf -`, and put it with the key in the password manager. This is `NEW` below.
5. Store the key, from the repository root: `bun --env-file=/dev/null packages/cli/src/cli.ts vault inputs set KEEWEB_SSH_KEY --stdin < "$KEY"`.
6. Dispatch the router deploy and approve the `keeweb` Environment: `gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=keeweb` (`bunx @marcusrbrown/infra keeweb deploy` sends the same dispatch). The log must show `ci exec: deploy:keeweb:` and the health check must pass.
7. Only after the deploy has passed, retire the old key (next section).
8. Keep `$KDIR` until retirement is done. Then `rm -rf "$KDIR"` and `unset KDIR KEY`.
9. **A failed deploy is fixed forward with the new key. Retire nothing.** The old entry is still authorized and the store now holds the new key. The old private key may no longer exist anywhere (it was only ever on the host, or in the store, where step 5 replaced it), so do not plan on writing it back. Step 3 already proved the new key logs in, so look at the store, the workflow or the host, fix it and dispatch again. If the new key itself is bad, repeat steps 1 to 6 with another key; its fingerprint is then an abandoned attempt that retirement can name.

**Retirement.** The operator names the key to remove by its **recorded fingerprint**. Have `OLD` (the fingerprint recorded when the key being replaced was stored, plus any abandoned attempt you can name by fingerprint) and `NEW` (step 4) in front of you. Nothing here decides for you: you read the list, you pick the line numbers, you check the result.

On the box, as root (`ssh root@box.heatvision.co`), paste the commands in order. None of them prints a private key.

1. List the active entries as `line-number  fingerprint  comment ((type))`. Blank and `#` lines are skipped but still counted, so the numbers are the real line numbers of the file, and a last line with no trailing newline is listed too:

   ```bash
   F=/home/deploy-kw/.ssh/authorized_keys
   list() { n=0; while IFS= read -r l || [ -n "$l" ]; do n=$((n+1)); case $l in ''|'#'*) continue;; esac; printf '%s  %s\n' "$n" "$(printf '%s\n' "$l" | ssh-keygen -lf - | cut -d' ' -f2-)"; done < "$F"; }
   list
   ```

2. Read the list. Every `OLD` fingerprint must appear in the fingerprint column, and `NEW` must appear there too: compare the fingerprint column, not the comment. **If any of them is missing, or `OLD` is unknown, STOP and change nothing**: an unrecorded key stays authorized until you can name it. Otherwise note the line number of each `OLD` entry.
3. Delete exactly those lines, here lines 4 and 7 (use your own numbers, `'<N>d;<M>d'`). The suffix makes `sed` keep the original as a backup:

   ```bash
   S=bak-$(date +%Y%m%d%H%M%S); B="$F.$S"
   sed -i."$S" '4d;7d' "$F"
   ```

   GNU `sed -i` (Ubuntu's) writes the result to a temporary file in the same directory, gives it the original's owner, group and mode, and then renames it over `$F`, after renaming the original to `$B`. The live file is never truncated in place, and `$B` is the untouched original.
4. Check the result. `diff` must show only the lines you meant to delete, `ls -l` must show the same owner, group and mode on both files, and the list must have `NEW` and not `OLD`:

   ```bash
   diff "$B" "$F"; ls -l "$B" "$F"
   list
   ```

   If anything is wrong, restore the original with `cp -p "$B" "$F"` and stop.

Then leave the box and, from the repository root, run the login check with the new key once more (`KEY="$KDIR/id"`); it must exit 0. If it does not, restore with `cp -p "$B" "$F"` as root and look again before you try anything else. The backup stays on the box until you delete it.

**Re-running `apps/keeweb/server/setup-deploy-user.ts` is safe after a rotation.** It installs the bootstrap key pair into `authorized_keys` only when that file is missing or holds no entry (first setup). A file with any entry is left exactly as it is: the rotated key stays authorized, the retired bootstrap key is not put back, and no entry is removed (retirement stays the operator's step above). It prints the "store this private key" instruction only when an active entry of `authorized_keys` carries the key that the bootstrap private key derives (`ssh-keygen -y` on `~deploy-kw/.ssh/id_ed25519`, never the `.pub` file, which can be stale), which it asks the host at the end of the run; and that instruction is for the **first seed only**: it applies when the store has no `KEEWEB_SSH_KEY` yet, or when the bootstrap key is the one CI uses. Otherwise it points here, to the rotation. Blank lines and `#` comment lines never count, and the key's base64 blob must equal the field that follows the entry's key type (options before it are skipped), never a substring. This is a check of the file's content, not a login: step 1 of the printed instructions proves the login with the pinned check above, before anything is stored. So after a rotation, once the old bootstrap line is removed, it prints no instruction: if it had to generate a new pair beside the rotated key it says so, says that pair is NOT authorized and that the store is unchanged, and you do nothing. After an interrupted first setup that is run again, the pair it installed earlier is authorized, so it prints the instruction with a note to skip it if the store already holds that key. Its remote checks answer with a fixed word and exit 0, and an answer that is anything else (a dropped connection, an unreadable file) stops the run before it changes anything. The run still rewrites the activation script and the sudoers entry, as before.

The denials (a wrong audience, another Environment, another called workflow, another repository or owner, a ref that is not `main`, an unprotected ref, an event the router does not have) are not tried live: `apps/vault/src/github-actions.integration.test.ts` tries each against a local OpenBao 2.7.3 with crafted claims, and `apps/vault/config/configuration.test.ts` pins every shipped role to the captured values.

**Rolling back a new app's move, while its GitHub copies exist,** is a revert of that app's workflow change, nothing else: its Environment secrets stay until step 4 has passed. A rotation made before the copies are deleted is written to the store (`infra vault inputs set <NAME>`) **and** to the GitHub secret. After step 5 a deploy depends on the store: its recovery is unsealing it, restoring it from a snapshot ([Restore](#restore)), and last of all re-entering the values from the host or upstream.

**Stopping it.** The [kill switch](#kill-switch) applies as written: after `--disable-ci-roles` every store-fed deploy stops at the login (`refused the login ... for role <app>`) until `vault configure` puts the roles back.

### Operator constraints

- **Never create a CEL role on `auth/github-actions`** (`auth/github-actions/cel/role/...`). The kill switch deletes standard roles (`auth/github-actions/role/...`) only, and `vault configure` manages those only. Both now **list** the CEL inventory and fail closed on any CEL role, or on a list they cannot read (see [CEL roles on the mount](#cel-roles-on-the-mount)): nothing deletes a CEL role short of disabling the mount, so one that exists keeps its logins after the kill switch.
- **Never rebind a role's workflow and widen its records in the same `vault configure` run.** Do one, apply, check, then the other. A role moved to another workflow while its policy grows in the same apply is one change that nobody reviewed as two: if the new workflow is wrong, the wider policy is already behind it.

### Kill switch

To stop CI from reading the store, in this order:

1. Delete every CI role. The operator session does it, and it needs no OIDC client secret:

   ```bash
   bun packages/cli/src/cli.ts vault configure --disable-ci-roles
   ```

   It deletes whatever standard role the mount holds, declared or not, confirms the list is empty, deletes every `ci-*` policy the store holds (a role made again must start from none; a refused delete stops it, names the policy, and a rerun finishes the job), and then lists the mount's CEL roles (`auth/github-actions/cel/role`). Only when that list is a clean 404 or an empty list does it say that no new CI login can succeed (a login names a role). A CEL role, or a CEL list it cannot read or does not understand, ends the command with an error and exit code 1 and without that sentence: follow [CEL roles on the mount](#cel-roles-on-the-mount). It is safe to run again.
2. End the CI tokens already issued: `bunx @marcusrbrown/infra auth revoke-all`. It revokes them by accessor, then the whole `auth/github-actions` prefix, then the operator's own session. Without it an issued token lives until its TTL, about a minute.

   **With CI roles still enabled, revoke-all is not containment.** It ends the tokens that exist, and the next run signs in again. Containment with CI enabled is `--disable-ci-roles` first, then revoke-all.

   Revoke-all first asks the store (`sys/capabilities-self`) whether the operator token may revoke the `auth/github-actions` prefix, and stops with nothing revoked if it may not: the policy is older than the mount. Apply the current policies with `vault configure` (with `--root` first, per [Mounting it](#mounting-it-a-root-apply), if the mount does not exist yet), then run it again. A store with no `github-actions/` mount in `sys/auth` is revoked without that step.
3. To restore CI, run `bun packages/cli/src/cli.ts vault configure` as the operator: it re-creates the declared roles from the files.

Disabling the mount itself (`DELETE sys/auth/github-actions`, which the operator policy allows with `sudo`) is break-glass. It revokes the mount's tokens and deletes its config, and putting it back needs a [root apply](#mounting-it-a-root-apply).

### CEL roles on the mount

OpenBao's JWT auth method has a second kind of role, a CEL role, kept in its own inventory at `auth/github-actions/cel/role` (recorded on 2.7.3: `LIST` answers 404 when there is none and `data.keys` when there are some; the standard `LIST .../role` never shows one). A CEL role logs in through the same `auth/github-actions/login`, and no operator command deletes or manages it. So the kill switch and every `vault configure` apply list the inventory, and stop, writing nothing more, on:

- any CEL role (the error names them);
- a list they cannot read: any status other than 200 or 404, a lost answer, or a 200 whose `data.keys` is missing or not a list of strings.

The operator policy grants `list` on that one path and nothing under it. The checked-in files never declare a CEL role, so one that exists was made by hand.

To clear it, break-glass: disable the mount as root. This revokes every token the mount issued and deletes its config and both role inventories; putting it back needs a [root apply](#mounting-it-a-root-apply).

1. Recover a root token ([Root recovery from the unseal share](#root-recovery-from-the-unseal-share)), and in the same `vault_ssh -t` session on the host paste this subshell. It reads the token at a hidden prompt into `BAO_TOKEN`, which exists only inside the subshell: nothing is written to a file, `~/.vault-token` included (this does not use `bao login`, which writes the token helper's file), and the token is in no argument list (`-e BAO_TOKEN` passes it by name). It stops at the first failure and its exit status is the verdict:

   ```bash
   cd /opt/vault
   (
     set -u
     printf 'Root token: '; read -rs BAO_TOKEN; echo
     export BAO_TOKEN
     docker compose exec -T -e BAO_TOKEN openbao bao auth disable github-actions \
       || { echo 'FAIL: bao auth disable failed, so github-actions/ may still be mounted'; exit 1; }
     mounts=$(docker compose exec -T -e BAO_TOKEN openbao bao auth list) \
       || { echo 'FAIL: could not list the auth methods'; exit 1; }
     if printf '%s\n' "$mounts" | grep -q '^github-actions/'; then echo 'FAIL: github-actions/ is still mounted'; exit 1; fi
     echo 'OK: github-actions/ is not mounted'
   )
   echo "exit status: $?"
   ```

   It must print `OK: github-actions/ is not mounted` and `exit status: 0`. Any `FAIL` line, or a non-zero status, means the mount may still exist: do not go on, and run it again once the cause (a mistyped token, a sealed store) is fixed. Checked on a local 2.7.3 with a temporary `HOME`: a wrong token printed the `FAIL: bao auth disable failed` line and exited 1 with the mount still there; the real root token printed `OK` and exited 0; neither run left any file in that `HOME` or a `~/.vault-token`.
2. Retire the root token: `bun packages/cli/src/cli.ts vault configure --revoke-root`.
3. Put the mount back with a root apply ([Mounting it](#mounting-it-a-root-apply)); the operator apply that follows re-creates the declared roles.

### After a restore

A restore brings back the CI roles, the generated `ci-<app>` policies and the mount config as they were at the snapshot, and any CI token the snapshot held. Before public 443 reopens:

1. Run `vault configure` (the operator session, or the recovered root token if the mount is missing) so the mount config, roles and policies match the checked-in files; a role the files do not declare is deleted by that apply, and a stored CEL role stops it ([CEL roles on the mount](#cel-roles-on-the-mount)).
2. Run [revoke-all](#revoke-all), which also ends restored CI tokens.
3. [Reissue the snapshot token](#snapshot-token-reissue).

## Revoke-all

After a suspected compromise, a restore, or a TOTP seed rotation. With CI roles enabled, run `bun packages/cli/src/cli.ts vault configure --disable-ci-roles` first: revoke-all alone is not containment, because the next CI run signs in again ([Kill switch](#kill-switch)).

```bash
bunx @marcusrbrown/infra auth revoke-all
```

It takes a Touch ID prompt. It revokes every other accessor the session can list (every status token, the Discord launcher token, every CI deploy token and the host snapshot token included), then the `auth/github-actions` prefix (a CI token the lists missed), then the `auth/oidc` prefix, which ends the session last. It stops with the session intact if any other token cannot be revoked. Do not issue a status token or sign in while it runs: a token issued after its last check can survive it.

Afterwards, in order:

1. `bunx @marcusrbrown/infra login` (a fresh login with the authenticator code).
2. [Reissue the snapshot token](#snapshot-token-reissue). Until then the timer fails, and the marker goes stale after 36 hours.
3. Reissue status tokens where they were in use: `infra auth status-token issue --replace` (the old file is still there, holding a revoked token, so a plain `issue` refuses; `--replace` also works when the old token is already gone). Add `--consumer <name>` for a consumer other than the default.

4. Reissue the Discord launcher token if the Discord MCP server is in use: `infra auth status-token issue --role mcp-discord --replace`. A bot that was already running keeps running; stop it and rotate the Discord credential as in [containment](#the-discord-mcp-server).

Revoke-all does not revoke a root token. A root token is retired with `vault configure --revoke-root`.

To find what a token read before it was revoked: `bunx @marcusrbrown/infra auth reads <accessor>`. It opens an operator-certificate SSH session to the vault host (one Touch ID prompt for the whole command) and refuses if the vault flag is off in your checkout. A `partial` answer means rotated audit files or a restored snapshot hide some records: rotate everything the token's policy could read.

## Emergency containment

A revoked token stops new signing at once. Certificates already signed live out their 5 minutes 30 seconds, and an open SSH ControlMaster kept working after its certificate expired (the proof-of-concept record, finding 5). Containment, in this order:

1. **Stop new signing.** With CI roles enabled, first `bun packages/cli/src/cli.ts vault configure --disable-ci-roles` (a revoke-all with the roles still enabled is not containment: the next CI run signs in again), then [Revoke-all](#revoke-all). If the store itself is not trusted, seal it: `vault_ssh 'cd /opt/vault && docker compose exec openbao bao operator seal'` needs a token; without one, `vault_ssh 'cd /opt/vault && docker compose stop openbao'`.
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
| 2026-12-10 | `vault-20261210-0453` | Unsealed with the kit share; marker `2026-12-10T02:34:08Z` predated `RESTORE_START`; root token recovered from the share, not shown; recovery listener removed, legacy endpoint answered 405; `kv/data/config/hosts` readable; token authenticates; Raft snapshot taken (44569 bytes) and removed; `revoke -self`, then HTTP 403; PASS | `vault` active with the same IP; `vault-data` attached; `vault-fw` rules byte-identical; DNS points at production; store unsealed; `vault status` OK; `.github/known_hosts` clean; 0 rehearsal resources left | Copy `vault-rehearsal-20261210`, reached by IP with a temporary `known_hosts`; the filesystem UUID matched the kit before any mount; OpenBao and Dex only, Caddy down, 443 closed. Host-key fingerprints were not compared with the console (operator's choice for a throwaway copy). The volume-listing check (`ext4` and the `vault-data` label) could never pass; replaced by the name, ID and size check. |
