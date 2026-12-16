# Certificate SSH: per-host cutover

Moves one host from a workstation static key to certificates signed by the store's SSH CA, then retires the static keys. Do one host at a time, in the order below. The plan is `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md`, Unit 9. The checks on a disposable host are in `cert-ssh-disposable-host.md`; do them first for a new host type.

An expired certificate is refused, but while a static key stays authorized, ssh silently falls back to it. Step 5 is what makes certificate expiry real. Until then the host accepts both.

## The tool

Everything operator-side is `packages/cli/scripts/cert-cutover.ts`. It is not in the published CLI, so it is never an MCP tool. Run every command from the checkout (the repository root), with the repo `.env` kept out. The one exception is a `--local` deploy, which needs it. `C`, `I` and `L` are shell functions, not variables, because zsh does not split an unquoted `$C` into words; the commands below call them as `C`, `I` and `L`, with no `$`. Define them in the shell you run the cutover from:

```sh
C() { bun --env-file=/dev/null packages/cli/scripts/cert-cutover.ts "$@"; }
I() { bun --env-file=/dev/null packages/cli/src/cli.ts "$@"; }   # the checkout's CLI, which carries the host flags and the pinned host keys
L() { bun packages/cli/src/cli.ts "$@"; }                         # the same CLI with the repo .env loaded: for `<app> deploy --local` only
A=umami   # gateway umami dashboard cliproxy broker traces vpn vault
```

`I <app> deploy --local` fails: the deploy takes `VAULT_HOST`, the app's domain and the rest of its inputs from the environment, and `--env-file=/dev/null` leaves `.env` unread, so the run finds none of them. `L` is the only form that loads `.env`. The CLI hands its own child process an allowlist of names (and that child runs with `--env-file=/dev/null`), so the rest of `.env` does not reach the deploy. I chose the helper over making the CLI read `.env` itself: the repo already documents that Bun loads `.env` from the working directory and that deploys need it, the change touches no code or secret-handling path, and `I` stays a command that can never see a secret by accident. Every other command (checks, `status`, `login`, a CI deploy) keeps using `C` and `I`.

Never use `bunx @marcusrbrown/infra` for a cutover check or a `--local` deploy: the published CLI is a release behind this checkout, and its host flags, pinned host keys and certificate path are not the ones you are cutting over.

Every command takes `--app $A`, takes `--host H` (default: the app's host variable; the store defaults to `vault.fro.bot`), and takes `--plan`, which prints each local command and the text sent to the host and runs nothing. Read the plan first.

| Command | Step | What it does |
| --- | --- | --- |
| `install-trust` | 1 | Fetches the CA public key from the store's public endpoint (`/v1/ssh/public_key`, no token) and runs the `ssh-ca-trust` script on the host twice. The second run must say UNCHANGED. Static keys stay authorized. `--static` forces the pinned static path (`ssh -F /dev/null`: the ssh-agent's keys and ssh's default identity files, no user ssh config; the repo's known_hosts, `StrictHostKeyChecking=yes`, and `HostKeyAlias=<the app's name>` when `--host` is an address) whatever the host's flag says; see [A host that does not trust the current CA](#a-host-that-does-not-trust-the-current-ca). |
| `verify` | 2 | A certificate logs in as the host login user, and the host's own sshd journal shows that exact key logging in as `ED25519-CERT`. A status certificate runs only the status script, gets no pty and no forwarding, and `sshd -T` reports the status account's settings. Steps are paced under the host's `ufw limit 22/tcp`. |
| `rotate-deploy-key [--supersede-pending] [--github-copy]` | 3 | New ed25519 key in a 0700 temp directory. One locked host step writes a rotation marker (the new fingerprint and the host's time) and appends the public half to `authorized_keys` beside the old key; a login with the new key alone; a host check under the lock that the marker is still this rotation's and under 10 minutes old; `gh secret set <APP>_SSH_KEY --env <app>` with the private key on stdin (killed after 2 minutes or at the deadline); one more locked step that clears the marker only if it is still this rotation's. For a store-fed app (`STORE_FED_APPS` in `packages/cli/src/lib/cert-hosts.ts`: its CI deploy reads the key from the store, umami now) the operator session opens first (the same Touch ID the certificate sessions use) and the record must be readable before the host is touched; the private key is then written to the store, field `<APP>_SSH_KEY` of the app's deploy record, byte for byte and check-and-set on the version read before the host was touched (a record that another rotation wrote since is a conflict, never overwritten), after the host's check. `gh secret set` then runs only with `--github-copy` (the rollback copy, while it exists); without it GitHub is not touched and the output says the store holds the key. A refused or unknown write stops before `gh` and leaves the marker. `--github-copy` is refused, with nothing changed, for any other app. |
| `keys list` | 5 | The login user's `authorized_keys` fingerprints. It reads that and the key sources below in one script, so one connection, and refuses first when the host's sshd (`sshd -T -C user=...`, read-only) reads keys from any other non-empty file (`authorized_keys2`, another `AuthorizedKeysFile`), runs an `AuthorizedKeysCommand`, has a file name the script does not expand, or cannot be read: a list of one file says nothing about a key accepted from another. `keys retire` and `static-refused` refuse for the same reasons. A missing or empty extra file is fine. |
| `keys retire --keep FP[,FP]` | 5 | Keeps exactly the named fingerprints and removes the rest. `--keep` may repeat and mix with commas; the full keep set prints before the host is touched. |
| `logins --serial N [--after-cursor X \| --since T \| --minutes M]` | 4 | Reads the host's sshd journal after the journal cursor X (the position the `--local` deploy read from the host before it deployed), from T (an exact UTC time like `2026-12-09T17:04:05Z`, by the host's clock), or for the last M minutes (default 10); one of them. Passes only if a login of the certificate with serial N is in it and no static key logged in. N is the serial the `--local` deploy printed; a login of any other certificate, this command's own included, does not count. Prefer the cursor: it needs no clock. |
| `static-refused` | 5 | Reads the fingerprint of every key the workstation could offer (each ssh-agent's, the identity files the ssh config and `~/.ssh/id_*` name; public fingerprints only), reads the host's `authorized_keys` fingerprints over a certificate session, and passes only if none of the first is in the second. It also tries one login with the workstation's own way in, which fails the check if it succeeds. |
| `expired` | 5 | A certificate works, then, after its 5 minutes are up, is refused. |

What the scripts send to the host, all of it: the `ssh-ca-trust` script on stdin to `sh -s` (`sudo -n sh -s` on the VPN box); `sh -c '<fixed script>'` for `keys list`, `keys retire` and the key append, with the keep fingerprints, the new public key or the new fingerprint on stdin; `echo INFRA_..._OK` for logins; `journalctl` for the sshd journal (`sudo -n` on the VPN box), read-only; `status`; the checks `verify-cert-ssh.ts` documents. No secret is in an argv. Every remote answer needs exit 0 and a recognised sentinel; anything else is a failure, never a pass.

## A host that does not trust the current CA

Once a host's flag is on, `install-trust` signs a certificate from the store, and a host that does not trust the store's current CA refuses it. Two cases:

- **A replacement host** (the vault droplet in a restore) trusts no CA: the trust is on the host's own disk, and a deploy leaves an untrusted host alone.
- **Every host after a CA rotation** trusts only the old CA.

`C install-trust --app $A --host <ip-or-name> --static` installs trust over the static path whatever the flag says: `ssh -F /dev/null`, so no user ssh config is read and what is offered is the ssh-agent's keys (where the kit key is loaded) plus ssh's default identity files, never a certificate; the repo's `known_hosts`, `StrictHostKeyChecking=yes`, and `HostKeyAlias=<the app's name>` when `--host` is an address. It still fetches the CA public key from `https://vault.fro.bot/v1/ssh/public_key`, so the store must be unsealed and `vault.fro.bot` must lead to it (in a restore, through the ssh forward and the hosts entry). It prints that it used the static path, runs the script twice and passes only when the second run changes nothing. Only `install-trust` takes it, and only this script: the published CLI has no such option.

A replacement for a cut-over DigitalOcean droplet other than vault has no workstation key that reaches it: the old provisioning key was deleted at step 5. Generate a fresh key, import its public half into DigitalOcean under a new name, set `<APP>_SSH_KEY_NAME` to that name (the provisioner picks the key by name, and the default name still holds the retired key) and `<APP>_SSH_KEY` to the private half, provision with it, set it as the Environment's `<APP>_SSH_KEY` so CI can deploy, and install trust with `--static` through a throwaway agent holding it (the step 1 pattern). Use the checkout CLI (`bun packages/cli/src/cli.ts`) until the next release, since only the checkout reads the `known_hosts` that provisioning updated. Then run steps 3 to 5 again to rotate it away. The VPN host is on Lightsail, not DigitalOcean: it is provisioned with `VPN_PUBLIC_KEY` and a fixed key pair name, so its replacement follows [the certificate recovery in vpn-egress-box.md](vpn-egress-box.md#certificate-ssh-on-the-replacement-box) (delete the old key pair first, or the import is skipped and the box boots with the retired key).

Only the vault host keeps a static key on the workstation (the kit key). Every other host's static keys were retired at its step 5, so after a CA rotation reach it with its CI deploy (`I $A deploy`), whose reconcile writes the store's current key, then `C verify --app $A`. The old CA's certificates stop working on a host the moment it takes the new key: the file holds the current key alone, with no overlap. The step-by-step procedures are in [vault.md](vault.md) (Restore step 6, CA rotation step 3).

## What cannot lock you out

- `ssh-ca-trust` only adds trust: a CA file, principals files, a sudoers rule, the `infra-status` account and an sshd drop-in. It never touches `authorized_keys`. If `sshd -t` fails or the reload fails, it puts every file back (the rejected copy is `<file>.rejected`).
- Every deploy ends with the same script in reconcile mode, but only on a host that already trusts the CA. A host that does not is left alone, and a store that is away or sealed skips the step before any SSH. CI deploys keep using the injected deploy key throughout.
- `rotate-deploy-key` writes a marker on the host, under the lock and before it appends the new key: `~/.ssh/.infra-rotation-pending` (0600), one line, the new key's fingerprint and the host's clock in seconds. While it exists `keys retire` refuses, naming the fingerprint, so a retire can never remove the new key before the CI secret is set, whatever happens to the workstation or its connection in between. Nothing expires the marker and no command deletes it. A rotation is bound by a deadline instead: it may reach `gh secret set` only while its marker is at most **10 minutes** old (checked on the host under the lock, and on the workstation's clock before that check, after it and immediately before `gh` starts), and `gh secret set` is killed after **2 minutes** or at that 10-minute deadline, whichever comes first, and is not started at all with less than 10 seconds left; a new rotation may **supersede** a pending marker only once it is more than **15 minutes** old, so the rotation that wrote it can no longer publish. The marker is removed, under the lock again, only if it still holds this rotation's fingerprint and start time; if it is gone or belongs to another rotation the rotation reports FAIL, never PASS. Each step is a short `flock -n`: a step that finds it busy says so and changes nothing.
- `keys retire` refuses unless the connection is a certificate, every `--keep` fingerprint is in the file, every line is readable and the keep set is not empty. It takes the host's `authorized_keys` lock (`flock -n` on `.infra-authorized-keys.lock` beside the file, shared with the deploy-key rotation, so no `sudo` and a busy lock stops the run with a message), works on a snapshot, and refuses if the file's hash changed before the move. It writes nothing before those checks pass, and it keeps the old file as `authorized_keys.retired-<time>`.
- Before step 5, flipping the host's flag back restores the static path. After step 5, the way back in is the DigitalOcean console, or on the vault host the kit key. Lightsail browser SSH stops working once trust is installed: it logs in with certificates from Lightsail's CA, and the trust drop-in's `TrustedUserCAKeys` comes first and replaces `lightsail_instance_ca.pub`. The vpn box's way back after step 5 is reprovision ([the recovery](vpn-egress-box.md#certificate-ssh-on-the-replacement-box)).

## Who does what

- **Marcus, in his own terminal**: `infra login` (Touch ID, GitHub, the authenticator code) and `infra auth status-token issue`; any command that prompts for Touch ID (`verify`, `logins`, `expired`, `keys retire`, and `--local` deploys with the flag on), which is one prompt per command, however many certificate sessions it opens (`rotate-deploy-key` opens three and prompts once); the next command prompts again; the GitHub Environment approval of a CI deploy; deleting the workstation copies of the old keys.
- **The orchestrator**: provisioning, DNS, `doctl`, `ssh`, generating CI deploy keys and `gh secret set`, `install-trust`, `keys list` and `static-refused`, and the flag-flip PR.
- No secret value is ever pasted into a chat or an agent session.

## Order

All eight hosts are cut over (vault, umami, traces, gateway, dashboard, broker, cliproxy, vpn): each flag in `packages/cli/src/lib/cert-hosts.ts` is on and each host's records are below. Vault keeps the kit key beside the CI key; every other host's other static keys went at step 5.

1. `vault`. The CA lives there and every other host's trust needs it unsealed. Its kit key stays as the break-glass path: it is the deploy key generated when the host was first provisioned (see the kit in [vault.md](vault.md#the-offline-kit)).
2. `umami`, then `traces`. Low impact, and they exercise the droplet path and the shared-connection deploy.
3. `dashboard`, then `broker`.
4. `vpn`. It logs in as `ubuntu` and keeps its pinned host key.
5. `cliproxy`. An outage reaches every agent run.
6. `gateway`. Last: the workspace probe rides its status script, and the CA must not be rotated by restarting the gateway.

## The sequence for one host

Record the date and result of each check in the table at the end.

### Step 0: before you start

- `I vault status` reports the store reachable and unsealed (the public key endpoint answers only while it is unsealed).
- `I login` and `I auth status-token issue` are done.
- The host works over its current access: `I $A status`.
- A CI deploy has passed since the last change to this host.

### Step 1: install trust beside the existing keys

```sh
C install-trust --app $A --plan
C install-trust --app $A
```

Pass: `PASS the host trusts the CA, and a second run changes nothing.` The static keys still work.

**When the workstation's agent holds many keys.** The static path of `install-trust` offers only the agent's keys plus ssh's default identity files. It never reads `<APP>_SSH_KEY`. With a gpg-agent that holds about 15 keys, sshd stops at `MaxAuthTries` and the tool reports "inconclusive". Give it a throwaway agent that holds only the app's key (shown for umami; run from the repo root, where `.env` lives):

```sh
(
  set -e
  unset SSH_AUTH_SOCK SSH_AGENT_PID              # never fall back to, or kill, your own agent
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  out=$(ssh-agent -s -a "$T/agent.sock")         # a failed start stops the block here
  eval "$out" >/dev/null
  [ -S "${SSH_AUTH_SOCK:-}" ] && [ -n "${SSH_AGENT_PID:-}" ]
  trap 'ssh-agent -k >/dev/null 2>&1; rm -rf "$T"' EXIT
  bun -e 'process.stdout.write((process.env.UMAMI_SSH_KEY ?? "").trim() + "\n")' | ssh-add -   # Bun loads the repo .env
  C install-trust --app $A --static
)
```

The subshell keeps the throwaway agent out of your shell. It drops your agent's variables first, checks that the new agent started, and only then arms the trap that kills it on any exit. The key goes from `.env` to the agent through a pipe and is never written to disk. A failed `ssh-add` stops the block before `install-trust`, and the block's exit status is `install-trust`'s. `--static` matters: it reads none of your ssh config (so no `IdentityAgent` there can replace the throwaway socket), and it works whatever the host's flag says. Use your app's `<APP>_SSH_KEY` name.

### Step 2: verify, then flip the flag

```sh
C verify --app $A --plan
C verify --app $A
```

Pass: every step prints `PASS`. `verify` forces certificates for itself whatever the host's flag says. One step reads the host's sshd journal for an `ED25519-CERT` login of the exact key it signed: that line is the host's own record of how the login authenticated.

Then flip the flag in a PR: set the host's entry in `CERT_HOSTS` in `packages/cli/src/lib/cert-hosts.ts` to `true`. From the merge, the host's status, logs, backup and open commands, and its `--local` deploy, use certificates. A `--local` deploy signs an operator certificate and hands the deploy the directory holding the issued key and certificate (`INFRA_SSH_CERT_DIR`), with no `<APP>_SSH_KEY` and no `SSH_AUTH_SOCK`, so it needs neither. Every ssh and scp of the deploy then runs with `-F /dev/null`, `-i <key>` and `CertificateFile`, `IdentitiesOnly=yes`, `IdentityAgent=none`, the repo's pinned `known_hosts` as the only host-key source and `StrictHostKeyChecking=yes`. No ssh-agent is involved, and nothing in `~/.ssh` can carry the run. If the certificate cannot be signed, the run stops: it never falls back to a static key. A certificate lives 5 minutes: a run that has to open a new connection after that fails to authenticate. The deploys share one connection, so a normal run does not.

### Step 3: rotate the CI deploy key

```sh
C rotate-deploy-key --app $A --plan
C rotate-deploy-key --app $A
```

Pass: the host confirmed the new public key, a login with the new key alone worked, and `gh secret set` succeeded. The output ends with the new key's fingerprint; keep it for step 5. If `gh` fails or times out, GitHub may hold the new key or the old one, so do not rerun the command or retire anything: both keys are authorized and the rotation marker stays, which makes `keys retire` refuse. Follow the supersede procedure below (wait 15 minutes, `rotate-deploy-key --supersede-pending`, then `keys retire --keep` the key that run prints). The old key is not touched.

For a store-fed app (umami, vpn, traces, dashboard, broker and cliproxy; [vault.md](vault.md#store-fed-deploys)) the rotation writes the new private key to the store (`<APP>_SSH_KEY` in `<app>/deploy`) and sets the GitHub secret only with `--github-copy`, the rollback copy while it exists: `C rotate-deploy-key --app umami --github-copy`, then without the flag once the GitHub copies are deleted. Confirm with `infra vault inputs status`: it shows the field is present, never the value.

`gh` needs permission to set an Environment secret on `marcusrbrown/infra`. Pass `--repo OWNER/REPO` to name another repository.

**A rotation that stops part way leaves the marker, and `keys retire` refuses until a fresh rotation settles it.** Nobody has to work out which key GitHub holds. The private key of a dead rotation is gone, and `gh secret set` may or may not have run, so the answer is not knowable from the host. Replace it with a rotation that sets the secret itself:

1. Wait until the pending marker is more than 15 minutes old. `keys retire` and `rotate-deploy-key` both name the pending fingerprint; a run inside the window is refused with the seconds left. The wait is what makes this safe: after 15 minutes the interrupted rotation can no longer reach `gh secret set` (it checks its marker is under 10 minutes old, and `gh` is killed after 2).
2. `C rotate-deploy-key --app $A --supersede-pending --plan`, then without `--plan`. It replaces the marker with its own new fingerprint, appends its key, proves it, sets the secret and clears the marker. Both earlier keys (the old one and the interrupted rotation's) stay authorized. It prints `GitHub holds <new fingerprint>`: this run set it. **For a store-fed app (umami now, and every app migrated later) the superseding rotation writes the store, and that is what it prints: `the store holds <new fingerprint>`.** The interrupted rotation may have written its key to the store, so only a superseding rotation that writes it too leaves the deploy on a key the host provably has. Add `--github-copy` while the GitHub rollback copy exists (`C rotate-deploy-key --app $A --supersede-pending --github-copy`); without it GitHub is not touched. The store write is made to the version read at the start, so if yet another rotation wrote the record meanwhile it stops, says so, and leaves the marker. Confirm with `infra vault inputs status` that `<APP>_SSH_KEY` is present before step 4: it shows presence, not which key, so the fingerprint this run printed (and a passing CI deploy from the store in step 3) is the proof.
3. Run a CI deploy (`I $A deploy`, then approve the Environment) and wait for it to pass. Both unproven keys are still authorized, so this proves the secret this run set works before anything is removed (for a store-fed app, the deploy that passes is the one that read the store's key).
4. `C keys retire --app $A --keep SHA256:<the new fingerprint>`, plus the kit key on the vault host. That removes both unproven keys. Do not retire on the strength of a green CI run alone: it proves one key works, not which one GitHub holds; the fingerprint this run printed is the one GitHub holds.

If a rotation that already looks finished reports FAIL at the end (its marker was superseded or cleared), treat it the same way: GitHub may hold its key or another one, so run `--supersede-pending` and retire only for the key that run prints.

A busy lock at any step means another retire or rotation is running: wait for it and run the command again.

### Step 4: prove both deploy paths

- Local first: `L $A deploy --local` (Touch ID). Pass: its log ends with `CA trust (<app>): UNCHANGED`, with the flag on.
- Before it deploys anything, the command signs a certificate of its own for a preflight, reads the host's own journal position over it and removes it, then signs the deploy's certificate (no second Touch ID: one process releases the token once) and prints one line: `Operator certificate for this run: serial N, key ID ..., journal cursor X. Prove the deploy used it: ... logins --app $A --serial N --after-cursor 'X'`. Write N and X down. N is the deploy's certificate, never the preflight's, so a delayed preflight login in the journal cannot stand in for the deploy. Neither is secret. If the host's position cannot be read, the command stops before deploying, and never falls back to this machine's clock.
- Proof it authenticated with that certificate, from the host's own journal, right after it: `C logins --app $A --serial N --after-cursor 'X'`. Pass: a `certificate` login with that serial is listed and no `STATIC KEY` login after the cursor. The cursor is the point: `rotate-deploy-key` proves the new CI key with a static login a few minutes before this deploy, which the default 10-minute window would include and fail on, and a time from this machine would be off by the clock skew between it and the host, enough to let a static login next to the start through. A static login after the cursor still fails the check, so a CI deploy before this check would fail it too: run the check before the next bullet.
- Then CI: `I $A deploy`, then approve the Environment in GitHub. Pass: the run is green and its log ends with `CA trust (<app>): UNCHANGED`.

**Connection budget.** `rotate-deploy-key`, then the local deploy's preflight and its deploy, back to back can exceed `ufw limit 22/tcp` (6 new connections per 30 s), which shows up as `Connection refused`. Wait 30 seconds after step 3 before the `--local` deploy, and save the deploy's full output so the serial and cursor line is not lost: `(set -o pipefail; L "$A" deploy --local 2>&1 | tee <file>)`, with the file outside the repo. Go on only if that exits 0: without `pipefail`, `tee` hides a deploy that printed the line, logged in and then failed. A rerun signs a new certificate and needs another Touch ID.

**Deploy secrets outside `.env`.** Some apps (traces, gateway, dashboard) do not have every required deploy input in the workstation `.env`: the rest live only in the GitHub Environment, so their `--local` deploy stops at input validation, before it changes the host. For such an app, record the step 4 `--local` deploy and its `logins` check as not run with that reason, and do not copy Environment secrets into `.env` for them. The gate before step 5 is then the step 2 operator-certificate login proof plus the step 4 CI deploy.

Do not go on until all three pass (for an app the deploy-secrets note above covers, the two checks it names). They are the proof that the new key and the certificate path each work before the old key goes.

### Step 5: retire the static keys

```sh
C keys list --app $A
```

Name what to keep by fingerprint: the new CI deploy key from step 3, and on the vault host also the kit key (`ssh-keygen -lf` the kit's public key). Everything else is dropped: the old CI key, the workstation's keys and the key the provider injected at create.

```sh
C keys retire --app $A --keep SHA256:<ci-key>             # vault: --keep SHA256:<ci-key>,SHA256:<kit-key>
C keys list --app $A                                       # exactly the keep set
```

Now, with the workstation copies of the keys still in place, prove the host would not accept them:

```sh
C static-refused --app $A
```

Pass: `static-refused` reports `Compared N workstation key fingerprint(s) (… from the ssh-agent, … from key files)` and `none is in <user>'s authorized_keys`. It does not depend on sshd refusing each key in turn: a crowded agent (a gpg-agent can offer fifteen or more) makes sshd stop at MaxAuthTries with `Too many authentication failures` before every key is tried, so the attempt it also makes is read only for a failure (a login that succeeds) and the tool says when the attempt was inconclusive for that reason. Keep the keys you are about to delete in the agent or in `~/.ssh` for this run: with none to compare the tool fails, because a pass would prove nothing. A key it cannot read, a configured `IdentityAgent` that is not an absolute socket path (a relative path, a variable other than `SSH_AUTH_SOCK`, a `%` token), or a listing the host does not complete, fails it too. On the vault host the kit key is authorized by design, so it must not be among the workstation's keys here: unload it from the agent with `ssh-add -d <kit-key-file>.pub` (a bare `ssh-add -d` removes the default identities, not that key), check `ssh-add -l -E sha256 | grep -cF "$KIT_FP"` prints `0` (`KIT_FP=$(ssh-keygen -lf <kit-key-file>.pub | awk '{print $2}')`), and keep its file out of `~/.ssh`. A gpg-agent that holds the key as its own copy needs it disabled in `sshcontrol`: [the gpg-agent note](../solutions/integration-issues/ssh-i-with-addkeystoagent-fills-gpg-agent-2026-12-09.md).

The tool fails, naming the source, rather than pass on anything it could not see: an unreadable `~/.ssh`, an agent that did not say it has no identities or listed no fingerprint, an `IdentityFile` with a `%` or `${` token (only a leading `~` is expanded) or one that does not exist (the files ssh lists with no config may be absent). It also fails when the host reads keys from anywhere but the login user's `authorized_keys` (below).

**Operator constraint.** The key-source check reads `sshd -T -C user=<login>,host=localhost,addr=127.0.0.1`, so it sees only the `Match` blocks that apply to that user and a loopback client. Verify by hand, in `sshd_config` and every file it includes (`sshd_config.d`), that the global `AuthorizedKeysFile` is unset or one of the two values below written as plain unquoted paths, and that no `Match` block changes `AuthorizedKeysFile` or `AuthorizedKeysCommand` for the **operator** account on `User`, `Address`, `Host`, `LocalAddress` or `LocalPort`. `sshd -T` prints a quoted path without its quotes, so the tool cannot tell a single quoted path from two plain ones that print the same. The trust drop-in's `Match User infra-status` with `AuthorizedKeysFile none` is expected: it applies to the status account, not the operator. The hosts this repo provisions set nothing else. The check also requires `authorizedkeysfile` to be exactly sshd's default, `.ssh/authorized_keys .ssh/authorized_keys2` (the second file missing or empty), or `.ssh/authorized_keys` alone (sshd then reads strictly less, so it can only drop a source). Any other printed value and any `AuthorizedKeysCommand` other than `none` refuses the command before it lists or retires anything.

**Connections.** `keys list`, `keys retire` and `static-refused` each read the key sources and the key list over one connection, and `static-refused` makes one login attempt besides. The host allows six new connections per 30 seconds (`ufw limit 22/tcp`). This step opens `keys list` (1), `keys retire` (1), `keys list` (1) and `static-refused` (2) before you delete the workstation keys: 5 in a row, one under the limit. `expired` (2, five minutes apart) comes after. If you ran `verify` or any other check just before this step, wait 30 seconds first.

**Keys outside the agent.** `static-refused` compares the keys loaded in an agent and the identity files ssh would use (`~/.ssh` and any configured `IdentityFile`). A key that is neither, such as an `<APP>_SSH_KEY` line in the repo `.env`, is not compared. Before deleting anything, wait 30 seconds, then load it into a throwaway agent and run `static-refused` once more, using the subshell pattern from the step 1 note (`unset SSH_AUTH_SOCK SSH_AGENT_PID`, a start-checked agent, the trap, the key piped from `.env` into `ssh-add -`). That run opens two more connections after the five above, so the wait is what lets its login attempt reach sshd.

Only then delete the workstation copies of the dropped keys: the files under `~/.ssh`, and any agent or password-manager entries. Then:

```sh
C expired --app $A
```

Pass: a certificate logs in while valid and is refused about 5 minutes later, and ssh does not fall back to a workstation key. `expired` waits about 5 minutes.

Finish with one more CI deploy (`I $A deploy`) and one `--local` deploy (`L $A deploy --local`), or only the CI deploy for an app the step 4 deploy-secrets note covers.

## Host notes

### vault

- Order: the CA must exist (`vault configure` ran) and the store must be unsealed. A deploy reads the key from the store it deploys, so `vault deploy` reconciles trust once the host has it.
- Keep set at step 5: the new CI key and the kit key. The kit key is the break-glass path; do not retire it. It is the original provisioning deploy key (DigitalOcean name `fro-bot-vault`, `SHA256:FnAsf/Pr14xs8FvLP969ehAvsdccLLRn7x7G6w9wTAQ`), so after `rotate-deploy-key` the host holds exactly the kit key and the new CI key, and `keys retire` has nothing to remove.
- Recorded check, vault only: `I auth reads <accessor>` finds a known read over an operator-certificate session, and `keys list` still shows the kit key. A login test adds nothing while it is the key that was in use before the cutover; run one after anything changes `authorized_keys`.

### vpn

- The login is `ubuntu`, and the box refuses root. `install-trust` runs `sudo -n sh -s`, and `verify`'s `sshd -T` check runs through `sudo -n`.
- No store change is needed. The store signs operator certificates for the principal `root` only; the host's principals file for `ubuntu` lists `root`, so the same certificate logs in as `ubuntu`. A test in `packages/shared/server/ssh-ca-trust.test.ts` pins it.
- The pinned host key stays in `.github/known_hosts` and the CLI resource copy. The status snapshot's TCP probe of port 22 is unchanged.
- Step 5 dropped the provisioning key (`wg-egress-key`, the old `.env` `VPN_SSH_KEY`); the host now holds only the CI key.
- `vpn deploy --local` runs from the workstation: its inputs (`VPN_HOST`, `peers.json`) are local, so the step 4 local deploy applies.
- Lightsail browser SSH is off from step 1. The WireGuard server private key was backed up on 2026-12-11, before step 5, and is in the operator's password manager; its public key is `5iUG73a6g0YxycgPJnNmWBU8BIZViEyM1ouq6kqfjh0=`. After step 5 no new backup can be taken from the box.

### gateway

- The status script carries the workspace memory probe; `gateway status` over a certificate prints the table and the workspace block from one connection.
- Trust changes sshd only. Do not restart the gateway containers to apply anything here: workspaces lose trust in the egress proxy.

### traces, dashboard, umami, broker, cliproxy

- Nothing host-specific beyond the sequence. Droplets rate-limit new SSH connections (`ufw limit 22/tcp`); `verify` paces its steps for that.

## New hosts

Provisioning does not install trust. The store may be away or sealed, the vault host's own CA does not exist yet, and a new host still has its provisioning key. A new host goes through the same sequence, starting at step 1 after its first deploy, and each provisioner prints that line.

## Recorded checks

Copy one block per host. A check that did not run is not a pass.

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | |
| Step 2: operator login, status login runs only the status script | |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | |
| Step 4: CI deploy with the rotated key | |
| Step 4: `--local` deploy with an operator certificate | |
| Step 4: `logins` shows a certificate login and no static key | |
| Step 5: keep set equals what `keys list` shows | |
| Step 5: `static-refused` | |
| Step 5: `expired` | |
| Step 5, last: one more CI deploy and one `--local` deploy | |
| Vault only: `auth reads` finds a known read; kit key logs in | |

### vault (2026-12-09 unless noted)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS (2026-12-08): applied, then UNCHANGED |
| Step 2: operator login, status login runs only the status script | PASS (2026-12-08): every `verify` step passed, including the sshd journal showing `ED25519-CERT` for the key it signed |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS (2026-12-08): the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS: new CI key `SHA256:364SwGekbBdtlilHiRXo6MMrboKBiH0KrBdOSb37tsc` |
| Step 4: CI deploy with the rotated key | PASS: green twice, runs 48420704104 and 48425653778 |
| Step 4: `--local` deploy with an operator certificate | PASS: `L vault deploy --local` (the `I` form found no inputs: it leaves `.env` unread), certificate serial 18295686502163881368 |
| Step 4: `logins` shows a certificate login and no static key | PASS: `logins --serial 18295686502163881368 --minutes 2`. The default 10 minutes failed: `rotate-deploy-key`'s static login of the new CI key was inside it. `--since` (the deploy's printed start time) now excludes it |
| Step 5: keep set equals what `keys list` shows | PASS: exactly the kit key (`SHA256:FnAsf/Pr14xs8FvLP969ehAvsdccLLRn7x7G6w9wTAQ`, the provisioning deploy key) and the new CI key; `keys retire` had nothing to remove |
| Step 5: `static-refused` | PASS by fingerprint comparison: the tool as it was then was inconclusive (a gpg-agent offering about 15 keys made sshd stop at MaxAuthTries, `Too many authentication failures`), and 39 workstation fingerprints were compared with the host's `keys list` instead: neither authorized key was among them. The tool now makes that comparison itself |
| Step 5: `expired` | PASS |
| Step 5, last: one more CI deploy and one `--local` deploy | 2026-12-09: PASS. `--local` deploy with certificate serial 5138235438087905228 ended `CA trust (vault): UNCHANGED`; the CI side is the two green runs above |
| Vault only: `auth reads` finds a known read; kit key still authorized | 2026-12-09: PASS. `auth reads` for the workstation status token over an operator certificate: `Search COMPLETE`, 1 audit file, reads of `kv/data/config/hosts` x9, `ssh/sign/status` x184, and the one refused `ssh/sign/operator` request from the 2026-12-06 boundary check. Kit key `SHA256:FnAsf/Pr14xs8FvLP969ehAvsdccLLRn7x7G6w9wTAQ` is in `authorized_keys` (`keys list`); no login test, since it is the key used before the cutover and nothing removed it |

### umami (2026-12-10 unless noted)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS (2026-12-10): applied, then UNCHANGED |
| Step 2: operator login, status login runs only the status script | PASS (2026-12-10): every `verify` step passed, including the sshd journal showing `ED25519-CERT SHA256:jwFECy66DobAlZZ7IIGgpTAd5824bLDsQouS0Y/xPl4` for the key it signed |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS (2026-12-10): the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS (2026-12-11): new CI key `SHA256:Lctd3+3Z35ZSuqFgFlZgjMvbIPqOqT0T4jZJ4lSSpDw`, GitHub `UMAMI_SSH_KEY` set |
| Step 4: CI deploy with the rotated key | PASS (2026-12-11): run 48690623350, `CA trust (umami): UNCHANGED` |
| Step 4: `--local` deploy with an operator certificate | PASS (2026-12-11): certificate serial 17351210017403490990. The first attempt failed with `Connection refused` on port 22 (`ufw limit` after the rotation's connections); a retry after the window worked |
| Step 4: `logins` shows a certificate login and no static key | PASS (2026-12-11): `logins --serial 17351210017403490990 --after-cursor '<cursor>'` showed one certificate login and no static key. First live run of the cursor proof |
| Step 5: keep set equals what `keys list` shows | PASS (2026-12-11): only `SHA256:Lctd3+3Z35ZSuqFgFlZgjMvbIPqOqT0T4jZJ4lSSpDw` is left. `keys retire` removed the provisioning key `SHA256:PTc4tMqdjMNB8qCQ7gLyzhRc1/h/RyfAVpMH5ylLUis` (`fro-bot-umami`); the old file was kept as `authorized_keys.retired-20261211T013218Z` |
| Step 5: `static-refused` | PASS (2026-12-11), run twice. Default workstation: 45 fingerprints compared (15 from the agent, 30 from files); the login attempt stopped at MaxAuthTries, so the comparison is the proof. Throwaway agent holding only the retired key (which lived in the repo `.env`, not in the agent or `~/.ssh`): 31 compared, and a real login with it was refused with `Permission denied (publickey)` |
| Step 5: `expired` | PASS (2026-12-11) |
| Step 5, last: one more CI deploy and one `--local` deploy | PASS (2026-12-11): CI run 48692031212 ended `CA trust (umami): UNCHANGED`. The `--local` deploy used certificate serial 4563932491768553104 and ran with `UMAMI_SSH_KEY` removed from `.env` |

### traces (2026-12-11)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS: `install-trust --static` through a throwaway agent holding only `TRACES_SSH_KEY`; applied, then UNCHANGED |
| Step 2: operator login, status login runs only the status script | PASS: every `verify` step passed, including the sshd journal showing `ED25519-CERT SHA256:aNSIkn3KojAGSp5wTplmiS0rBxyhPeaRWVGCr8HHeZ0` for the key it signed |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS: the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS: new CI key `SHA256:aKEdvYHi5EbcnXJB1zHBDyckbflNH3x5LT6E96IJ5UQ`, GitHub `TRACES_SSH_KEY` set |
| Step 4: CI deploy with the rotated key | PASS: run 48700514094 (collector build, deploy), ingest open on all three paths, `CA trust (traces): UNCHANGED` |
| Step 4: `--local` deploy with an operator certificate | Not run: most of the deploy's secrets exist only in the `traces` Environment, so a checkout deploy stops at input validation before touching the host. The operator certificate's login is proven by step 2 |
| Step 4: `logins` shows a certificate login and no static key | Not run (no local deploy) |
| Step 5: keep set equals what `keys list` shows | PASS: only `SHA256:aKEdvYHi5EbcnXJB1zHBDyckbflNH3x5LT6E96IJ5UQ` is left. `keys retire` removed the provisioning key `SHA256:N+L/ASwojv2xe0ZG6ZQon1USz1ktHe2TYnUQQTETWTk` (`fro-bot-traces`); the old file is `authorized_keys.retired-20261211T024940Z` |
| Step 5: `static-refused` | PASS, run twice. Default workstation: 45 fingerprints compared (15 from the agent, 30 from files), login stopped at MaxAuthTries, so the comparison is the proof. A throwaway agent holding only the retired key from `.env`: 31 compared, and a login with it was refused (`Permission denied (publickey)`) |
| Step 5: `expired` | PASS |
| Step 5, last: one more CI deploy and one `--local` deploy | PASS: CI run 48702243904, ingest open, `CA trust (traces): UNCHANGED`, with `TRACES_SSH_KEY` removed from `.env`. The `--local` deploy is not run, as in step 4 |

### gateway (2026-12-11)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS: `install-trust --static` through a throwaway agent holding only `GATEWAY_SSH_KEY`; applied, then UNCHANGED. Gateway, mitmproxy and workspace stayed healthy, with no container restart |
| Step 2: operator login, status login runs only the status script | PASS: every `verify` step passed, including the sshd journal showing `ED25519-CERT SHA256:J0dg3Xp1CyTPAxTX/BZEgv1tQPPk3O00m8y44YTfLls` for the key it signed |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS: the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS: new CI key `SHA256:Z4eJpVRxYlQLiflBdBrOlt+3B9sKSM7xqj/pRM5L6/k`, GitHub `GATEWAY_SSH_KEY` set. Before it, `gateway status` with no `.env` returned the service table and workspace memory over a status certificate |
| Step 4: CI deploy with the rotated key | PASS: run 48705631916 (build, scan, deploy), `CA trust (gateway): UNCHANGED` |
| Step 4: `--local` deploy with an operator certificate | Not run: the deploy's secrets exist only in the `gateway` Environment |
| Step 4: `logins` shows a certificate login and no static key | Not run (no local deploy) |
| Step 5: keep set equals what `keys list` shows | PASS: only `SHA256:Z4eJpVRxYlQLiflBdBrOlt+3B9sKSM7xqj/pRM5L6/k` is left. `keys retire` removed `SHA256:M7ED8XbEtID2SBSeHXchv9nvDH9I6w9Ol5oWG9TVhiQ` (`fro-bot-gateway-marcusrbrown-infra-20260519`); the old file is `authorized_keys.retired-20261211T033611Z` |
| Step 5: `static-refused` | PASS, run twice. Default workstation: 45 fingerprints compared, login stopped at MaxAuthTries, so the comparison is the proof. A throwaway agent holding only the retired key from `.env`: 31 compared, and a login with it was refused (`Permission denied (publickey)`) |
| Step 5: `expired` | PASS |
| Step 5, last: one more CI deploy | PASS: CI run 48708002651, `CA trust (gateway): UNCHANGED`, with `GATEWAY_SSH_KEY` removed from `.env` |
| Step 5, last: one more `--local` deploy | Not run, as in step 4 |

### dashboard (2026-12-11)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS: `install-trust --static` through a throwaway agent holding only `DASHBOARD_SSH_KEY`; applied, then UNCHANGED |
| Step 2: operator login, status login runs only the status script | PASS on the second `verify`, journal `ED25519-CERT SHA256:/wJlpFW7Egn7fbbld4jSaKj/4g9uivrk+RJ4kg3C/9c`. The first run failed only the journal check: `/etc/machine-id` had changed two minutes after journald started at first boot, so journald still wrote under the old ID and `journalctl` found no journal. `systemctl restart systemd-journald` fixed the host; the tool now reads with `journalctl --merge` |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS: the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS: new CI key `SHA256:2Zkx/w58ozBrQUQLzfwFLoQYW707elH7yBIgZRN4bb0`, GitHub `DASHBOARD_SSH_KEY` set. Before it, `dashboard status` with no `.env` returned the service table over a status certificate |
| Step 4: CI deploy with the rotated key | PASS: run 48752506192, `CA trust (dashboard): UNCHANGED` |
| Step 4: `--local` deploy with an operator certificate | Not run: the workstation `.env` lacks the required Fro Bot App ID and key, which live only in the `dashboard` Environment, so the deploy stops at input validation |
| Step 4: `logins` shows a certificate login and no static key | Not run (no local deploy) |
| Step 5: keep set equals what `keys list` shows | PASS: only `SHA256:2Zkx/w58ozBrQUQLzfwFLoQYW707elH7yBIgZRN4bb0` is left. `keys retire` removed `SHA256:ZU2ernvJwQ9XCCieX/Q8vzZjXFsomjHkV1c+GvQz66s` (`fro-bot-dashboard`); the old file is `authorized_keys.retired-20261211T091824Z` |
| Step 5: `static-refused` | PASS, run twice. Default workstation: 45 fingerprints compared, login stopped at MaxAuthTries, so the comparison is the proof. A throwaway agent holding only the retired key from `.env`: 31 compared, and a login with it was refused (`Permission denied (publickey)`) |
| Step 5: `expired` | PASS |
| Step 5, last: one more CI deploy | PASS: CI run 48754062173, `CA trust (dashboard): UNCHANGED`, with `DASHBOARD_SSH_KEY` removed from `.env` |
| Step 5, last: one more `--local` deploy | Not run, as in step 4 |

### broker (2026-12-11)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS: `install-trust --static` through a throwaway agent holding only `BROKER_SSH_KEY`; applied, then UNCHANGED. The host's machine-id matches its journal directory |
| Step 2: operator login, status login runs only the status script | PASS: every `verify` step passed, including the sshd journal showing `ED25519-CERT SHA256:K19tbD/ZT/CBIw6dmKNWJckRdonXrFmibz3nbOZa0Es` for the key it signed |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS: the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS: new CI key `SHA256:fiBTVar27umZ+IrEPHU2WL2WkYbvJqBYzILj52BI/1c`, GitHub `BROKER_SSH_KEY` set |
| Step 4: CI deploy with the rotated key | PASS: run 48759359490, health check passed, `CA trust (broker): UNCHANGED` |
| Step 4: `--local` deploy with an operator certificate | PASS: serial 1188305699576608567, saved with `tee` under `pipefail`, exit 0, health check passed, `CA trust (broker): UNCHANGED` |
| Step 4: `logins` shows a certificate login and no static key | PASS: `logins --serial 1188305699576608567 --after-cursor '<cursor>'` showed one certificate login and no static key; the first live run of the cursor read with `journalctl --merge` |
| Step 5: keep set equals what `keys list` shows | PASS: only `SHA256:fiBTVar27umZ+IrEPHU2WL2WkYbvJqBYzILj52BI/1c` is left. `keys retire` removed `SHA256:BgbTlxjOF/23PhLbFNPXFMAnn9yHPcFkFmHR3YCb79c` (`fro-bot-broker`); the old file is `authorized_keys.retired-20261211T100152Z` |
| Step 5: `static-refused` | PASS, run twice. Default workstation: 45 fingerprints compared, login stopped at MaxAuthTries, so the comparison is the proof. A throwaway agent holding only the retired key from `.env`: 31 compared, and a login with it was refused (`Permission denied (publickey)`) |
| Step 5: `expired` | PASS |
| Step 5, last: one more CI deploy | PASS: CI run 48761044211, health check passed, `CA trust (broker): UNCHANGED` |
| Step 5, last: one more `--local` deploy | PASS: certificate serial 16850193351661628430, exit 0, with `BROKER_SSH_KEY` removed from `.env` |

### cliproxy (2026-12-11)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS: `install-trust --static` through a throwaway agent holding only `CLIPROXY_SSH_KEY`; applied, then UNCHANGED. The host's machine-id matches its journal directory |
| Step 2: operator login, status login runs only the status script | PASS: every `verify` step passed, including the sshd journal showing `ED25519-CERT SHA256:Y+1/yY7amXCFYY/V3vRbmMpAI/Oyitrxl0ddAKxxqaU` for the key it signed |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS: the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS: new CI key `SHA256:T9xbs847tFD+eOqQ+vrYdbVFjRNNxu8kWITH0amwTX0`, GitHub `CLIPROXY_SSH_KEY` set |
| Step 4: CI deploy with the rotated key | PASS: run 48765746429, `CA trust (cliproxy): UNCHANGED` |
| Step 4: `--local` deploy with an operator certificate | PASS: serial 433797408348459938, saved with `tee` under `pipefail`, exit 0; `config.yaml` skipped as it exists on the server; `CA trust (cliproxy): UNCHANGED`; `cliproxy status` 6 checks, 0 errors |
| Step 4: `logins` shows a certificate login and no static key | PASS: `logins --serial 433797408348459938 --after-cursor '<cursor>'` showed one certificate login and no static key |
| Step 5: keep set equals what `keys list` shows | PASS: only `SHA256:T9xbs847tFD+eOqQ+vrYdbVFjRNNxu8kWITH0amwTX0` is left. `keys retire` removed two keys: the old deploy key `SHA256:nUwcYxDTiGpwdyKQeKGBN/GDWO7xkpWVe9yZ9qWze5w` (`cliproxy-deploy`) and the operator's personal key `SHA256:/GlEnP9bO6ekciWnj9ujzYnYji+MlTm6fC3L9KdQ1KI`; the old file is `authorized_keys.retired-20261211T104226Z` |
| Step 5: `static-refused` | PASS, run twice. Default workstation, with both retired keys still in the agent and `~/.ssh`: 45 fingerprints compared, login stopped at MaxAuthTries, so the comparison is the proof. A throwaway agent holding only the old deploy key from `.env`: 31 compared, and a login with it was refused (`Permission denied (publickey)`) |
| Step 5: `expired` | PASS |
| Step 5, last: one more CI deploy | PASS: CI run 48768823333, `CA trust (cliproxy): UNCHANGED` |
| Step 5, last: one more `--local` deploy | PASS: certificate serial 16882852930994925076, exit 0, with `CLIPROXY_SSH_KEY` and `~/.ssh/cliproxy_deploy` removed; `cliproxy status` 6 checks, 0 errors, 20 Go models served as before |

### vpn (2026-12-11)

| Check | Result |
| --- | --- |
| Step 1: trust installed, second run UNCHANGED | PASS: `install-trust --static` as `ubuntu` with `sudo -n`, through a throwaway agent holding only `VPN_SSH_KEY`; applied, then UNCHANGED. The host's machine-id matches its journal directory; WireGuard kept its peer |
| Step 2: operator login, status login runs only the status script | PASS: every `verify` step passed, including the sshd journal showing `ED25519-CERT SHA256:HusmMrDGMViaNf6PVVfCRd84B44iXwdSZVnOXNbwER4` for the key it signed |
| Step 2: status login refused agent, X11, Unix-socket and TCP forwarding and a pty | PASS: the same `verify` run |
| Step 3: `rotate-deploy-key` sets the secret and the new key logs in | PASS: new CI key `SHA256:qXVnqL9DzelIHUsV9nqG5YMbW7fJbo8bVDOSCbRNAPs` (comment `infra-ci-vpn-20261211`), GitHub `VPN_SSH_KEY` set |
| Step 4: CI deploy with the rotated key | PASS: run 48848908628, `wg0` up, 1 peer, `CA trust (vpn): UNCHANGED` |
| Step 4: `--local` deploy with an operator certificate | PASS: `L vpn deploy --local`. It works here, unlike traces, gateway and dashboard, because its inputs (`VPN_HOST`, `peers.json`) are local |
| Step 4: `logins` shows a certificate login and no static key | PASS: `logins --after-cursor '<cursor>'` showed exactly one certificate login (serial 12019097385589801217, key ID `infra-operator-oidc-831617`) and no static key |
| Step 5: keep set equals what `keys list` shows | PASS: only `SHA256:qXVnqL9DzelIHUsV9nqG5YMbW7fJbo8bVDOSCbRNAPs` is left. `keys retire` removed `SHA256:2WtIzGqh5dEx9inPOaohBDMw4hrFbvplBSQem3Q9J5w` (`wg-egress-key`, the provisioning key and the old `.env` `VPN_SSH_KEY`); the old file is `authorized_keys.retired-20261211T184814Z` |
| Step 5: `static-refused` | PASS, run twice. Default workstation: 44 fingerprints compared. A throwaway agent holding only the retired key: a login with it was refused (`Permission denied (publickey)`) |
| Step 5: `expired` | PASS |
| Step 5, last: one more CI deploy | PASS: CI run 48858125256, with `VPN_SSH_KEY` removed from `.env` |
| Step 5, last: one more `--local` deploy | PASS: `L vpn deploy --local` after `VPN_SSH_KEY` left `.env`, operator certificate serial 14919209567859219932, `wg0` up, 1 peer, `CA trust (vpn): UNCHANGED`. `vpn status` with `--env-file=/dev/null` and no agent also returns over the status certificate (server public key `5iUG73a6g0YxycgPJnNmWBU8BIZViEyM1ouq6kqfjh0=`, 1 peer) |
## After the last host

Delete the per-host flag and the static-key code path that picks a workstation key (`packages/cli/src/lib/cert-hosts.ts`, `staticAccess` in `ssh-identity.ts`, and the workstation-key picks in `packages/shared/server/droplet-helpers.ts`). Two static-key uses stay: the Actions-injected deploy key CI deploys connect with, and the provider-registered key provisioning uses on a new droplet.
