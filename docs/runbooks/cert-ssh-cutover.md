# Certificate SSH: per-host cutover

Moves one host from a workstation static key to certificates signed by the store's SSH CA, then retires the static keys. Do one host at a time, in the order below. The plan is `docs/plans/2026-12-04-001-feat-cli-signin-secret-store-plan.md`, Unit 9. The checks on a disposable host are in `cert-ssh-disposable-host.md`; do them first for a new host type.

An expired certificate is refused, but while a static key stays authorized, ssh silently falls back to it. Step 5 is what makes certificate expiry real. Until then the host accepts both.

## The tool

Everything operator-side is `packages/cli/scripts/cert-cutover.ts`. It is not in the published CLI, so it is never an MCP tool. Run every command from the checkout (the repository root), with the repo `.env` kept out. `C` and `I` are shell functions, not variables, because zsh does not split an unquoted `$C` into words; the commands below call them as `C` and `I`, with no `$`. Define them in the shell you run the cutover from:

```sh
C() { bun --env-file=/dev/null packages/cli/scripts/cert-cutover.ts "$@"; }
I() { bun --env-file=/dev/null packages/cli/src/cli.ts "$@"; }   # the checkout's CLI, which carries the host flags and the pinned host keys
A=umami   # gateway umami dashboard cliproxy broker traces vpn vault
```

Never use `bunx @marcusrbrown/infra` for a cutover check or a `--local` deploy: the published CLI is a release behind this checkout, and its host flags, pinned host keys and certificate path are not the ones you are cutting over.

Every command takes `--app $A`, takes `--host H` (default: the app's host variable; the store defaults to `vault.fro.bot`), and takes `--plan`, which prints each local command and the text sent to the host and runs nothing. Read the plan first.

| Command | Step | What it does |
| --- | --- | --- |
| `install-trust` | 1 | Fetches the CA public key from the store's public endpoint (`/v1/ssh/public_key`, no token) and runs the `ssh-ca-trust` script on the host twice. The second run must say UNCHANGED. Static keys stay authorized. `--static` forces the pinned static path (`ssh -F /dev/null`: the ssh-agent's keys and ssh's default identity files, no user ssh config; the repo's known_hosts, `StrictHostKeyChecking=yes`, and `HostKeyAlias=<the app's name>` when `--host` is an address) whatever the host's flag says; see [A host that does not trust the current CA](#a-host-that-does-not-trust-the-current-ca). |
| `verify` | 2 | A certificate logs in as the host login user, and the host's own sshd journal shows that exact key logging in as `ED25519-CERT`. A status certificate runs only the status script, gets no pty and no forwarding, and `sshd -T` reports the status account's settings. Steps are paced under the host's `ufw limit 22/tcp`. |
| `rotate-deploy-key [--supersede-pending]` | 3 | New ed25519 key in a 0700 temp directory. One locked host step writes a rotation marker (the new fingerprint and the host's time) and appends the public half to `authorized_keys` beside the old key; a login with the new key alone; a host check under the lock that the marker is still this rotation's and under 10 minutes old; `gh secret set <APP>_SSH_KEY --env <app>` with the private key on stdin (killed after 2 minutes or at the deadline); one more locked step that clears the marker only if it is still this rotation's. |
| `keys list` | 5 | The login user's `authorized_keys` fingerprints. |
| `keys retire --keep FP[,FP]` | 5 | Keeps exactly the named fingerprints and removes the rest. `--keep` may repeat and mix with commas; the full keep set prints before the host is touched. |
| `logins --serial N [--minutes M]` | 4 | Reads the host's sshd journal for the last M minutes (default 10). Passes only if a login of the certificate with serial N is in it and no static key logged in. N is the serial the `--local` deploy printed; a login of any other certificate, this command's own included, does not count. |
| `static-refused` | 5 | With the workstation's own ssh-agent, ssh config and default identity files, a login is refused (`Permission denied (publickey)`). It prints what it offered. |
| `expired` | 5 | A certificate works, then, after its 5 minutes are up, is refused. |

What the scripts send to the host, all of it: the `ssh-ca-trust` script on stdin to `sh -s` (`sudo -n sh -s` on the VPN box); `sh -c '<fixed script>'` for `keys list`, `keys retire` and the key append, with the keep fingerprints, the new public key or the new fingerprint on stdin; `echo INFRA_..._OK` for logins; `journalctl` for the sshd journal (`sudo -n` on the VPN box), read-only; `status`; the checks `verify-cert-ssh.ts` documents. No secret is in an argv. Every remote answer needs exit 0 and a recognised sentinel; anything else is a failure, never a pass.

## A host that does not trust the current CA

Once a host's flag is on, `install-trust` signs a certificate from the store, and a host that does not trust the store's current CA refuses it. Two cases:

- **A replacement host** (the vault droplet in a restore) trusts no CA: the trust is on the host's own disk, and a deploy leaves an untrusted host alone.
- **Every host after a CA rotation** trusts only the old CA.

`C install-trust --app $A --host <ip-or-name> --static` installs trust over the static path whatever the flag says: `ssh -F /dev/null`, so no user ssh config is read and what is offered is the ssh-agent's keys (where the kit key is loaded) plus ssh's default identity files, never a certificate; the repo's `known_hosts`, `StrictHostKeyChecking=yes`, and `HostKeyAlias=<the app's name>` when `--host` is an address. It still fetches the CA public key from `https://vault.fro.bot/v1/ssh/public_key`, so the store must be unsealed and `vault.fro.bot` must lead to it (in a restore, through the ssh forward and the hosts entry). It prints that it used the static path, runs the script twice and passes only when the second run changes nothing. Only `install-trust` takes it, and only this script: the published CLI has no such option.

Only the vault host keeps a static key on the workstation (the kit key). Every other host's static keys were retired at its step 5, so after a CA rotation reach it with its CI deploy (`I $A deploy`), whose reconcile writes the store's current key, then `C verify --app $A`. The old CA's certificates stop working on a host the moment it takes the new key: the file holds the current key alone, with no overlap. The step-by-step procedures are in [vault.md](vault.md) (Restore step 6, CA rotation step 3).

## What cannot lock you out

- `ssh-ca-trust` only adds trust: a CA file, principals files, a sudoers rule, the `infra-status` account and an sshd drop-in. It never touches `authorized_keys`. If `sshd -t` fails or the reload fails, it puts every file back (the rejected copy is `<file>.rejected`).
- Every deploy ends with the same script in reconcile mode, but only on a host that already trusts the CA. A host that does not is left alone, and a store that is away or sealed skips the step before any SSH. CI deploys keep using the injected deploy key throughout.
- `rotate-deploy-key` writes a marker on the host, under the lock and before it appends the new key: `~/.ssh/.infra-rotation-pending` (0600), one line, the new key's fingerprint and the host's clock in seconds. While it exists `keys retire` refuses, naming the fingerprint, so a retire can never remove the new key before the CI secret is set, whatever happens to the workstation or its connection in between. Nothing expires the marker and no command deletes it. A rotation is bound by a deadline instead: it may reach `gh secret set` only while its marker is at most **10 minutes** old (checked on the host under the lock, and on the workstation's clock before that check, after it and immediately before `gh` starts), and `gh secret set` is killed after **2 minutes** or at that 10-minute deadline, whichever comes first, and is not started at all with less than 10 seconds left; a new rotation may **supersede** a pending marker only once it is more than **15 minutes** old, so the rotation that wrote it can no longer publish. The marker is removed, under the lock again, only if it still holds this rotation's fingerprint and start time; if it is gone or belongs to another rotation the rotation reports FAIL, never PASS. Each step is a short `flock -n`: a step that finds it busy says so and changes nothing.
- `keys retire` refuses unless the connection is a certificate, every `--keep` fingerprint is in the file, every line is readable and the keep set is not empty. It takes the host's `authorized_keys` lock (`flock -n` on `.infra-authorized-keys.lock` beside the file, shared with the deploy-key rotation, so no `sudo` and a busy lock stops the run with a message), works on a snapshot, and refuses if the file's hash changed before the move. It writes nothing before those checks pass, and it keeps the old file as `authorized_keys.retired-<time>`.
- Before step 5, flipping the host's flag back restores the static path. After step 5, the way back in is the provider console (DigitalOcean, Lightsail), or on the vault host the kit key.

## Who does what

- **Marcus, in his own terminal**: `infra login` (Touch ID, GitHub, the authenticator code) and `infra auth status-token issue`; any command that prompts for Touch ID (`verify`, `logins`, `expired`, `keys retire`, and `--local` deploys with the flag on), which is one prompt per command, however many certificate sessions it opens (`rotate-deploy-key` opens three and prompts once); the next command prompts again; the GitHub Environment approval of a CI deploy; deleting the workstation copies of the old keys.
- **The orchestrator**: provisioning, DNS, `doctl`, `ssh`, generating CI deploy keys and `gh secret set`, `install-trust`, `keys list` and `static-refused`, and the flag-flip PR.
- No secret value is ever pasted into a chat or an agent session.

## Order

1. `vault`. The CA lives there and every other host's trust needs it unsealed. Its kit key stays as the break-glass path.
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

`gh` needs permission to set an Environment secret on `marcusrbrown/infra`. Pass `--repo OWNER/REPO` to name another repository.

**A rotation that stops part way leaves the marker, and `keys retire` refuses until a fresh rotation settles it.** Nobody has to work out which key GitHub holds. The private key of a dead rotation is gone, and `gh secret set` may or may not have run, so the answer is not knowable from the host. Replace it with a rotation that sets the secret itself:

1. Wait until the pending marker is more than 15 minutes old. `keys retire` and `rotate-deploy-key` both name the pending fingerprint; a run inside the window is refused with the seconds left. The wait is what makes this safe: after 15 minutes the interrupted rotation can no longer reach `gh secret set` (it checks its marker is under 10 minutes old, and `gh` is killed after 2).
2. `C rotate-deploy-key --app $A --supersede-pending --plan`, then without `--plan`. It replaces the marker with its own new fingerprint, appends its key, proves it, sets the secret and clears the marker. Both earlier keys (the old one and the interrupted rotation's) stay authorized. It prints `GitHub holds <new fingerprint>`: this run set it.
3. Run a CI deploy (`I $A deploy`, then approve the Environment) and wait for it to pass. Both unproven keys are still authorized, so this proves the secret this run set works before anything is removed.
4. `C keys retire --app $A --keep SHA256:<the new fingerprint>`, plus the kit key on the vault host. That removes both unproven keys. Do not retire on the strength of a green CI run alone: it proves one key works, not which one GitHub holds; the fingerprint this run printed is the one GitHub holds.

If a rotation that already looks finished reports FAIL at the end (its marker was superseded or cleared), treat it the same way: GitHub may hold its key or another one, so run `--supersede-pending` and retire only for the key that run prints.

A busy lock at any step means another retire or rotation is running: wait for it and run the command again.

### Step 4: prove both deploy paths

- Local first: `I $A deploy --local` (Touch ID). Pass: its log ends with `CA trust (<app>): UNCHANGED`, with the flag on.
- The deploy prints one line first: `Operator certificate for this run: serial N, key ID ...`, with the exact `logins` command to run. Write N down. The serial is not secret.
- Proof it authenticated with that certificate, from the host's own journal, right after it and inside 10 minutes: `C logins --app $A --serial N`. Pass: a `certificate` login with that serial is listed and no `STATIC KEY` login. A CI deploy in the window would log in with a static key and fail the check, so run this before the next bullet.
- Then CI: `I $A deploy`, then approve the Environment in GitHub. Pass: the run is green and its log ends with `CA trust (<app>): UNCHANGED`.

Do not go on until all three pass. They are the proof that the new key and the certificate path each work before the old key goes.

### Step 5: retire the static keys

```sh
C keys list --app $A
```

Name what to keep by fingerprint: the new CI deploy key from step 3, and on the vault host also the kit key (`ssh-keygen -lf` the kit's public key). Everything else is dropped: the old CI key, the workstation's keys and the key the provider injected at create.

```sh
C keys retire --app $A --keep SHA256:<ci-key>             # vault: --keep SHA256:<ci-key>,SHA256:<kit-key>
C keys list --app $A                                       # exactly the keep set
```

Now, with the workstation copies of the keys still in place, prove the host refuses them:

```sh
C static-refused --app $A
```

Pass: `static-refused` offers the workstation's own ssh-agent, ssh config and default identity files (it prints what it offered), and the host answers `Permission denied (publickey)`. Load the keys you are about to delete into the agent first: an empty agent proves little, and the tool says when there is none. A login that succeeds fails the check, and so does any other answer, because the host may not have been reached.

Only then delete the workstation copies of the dropped keys: the files under `~/.ssh`, and any agent or password-manager entries. Then:

```sh
C expired --app $A
```

Pass: a certificate logs in while valid and is refused about 5 minutes later, and ssh does not fall back to a workstation key. `expired` waits about 5 minutes.

Finish with one more CI deploy and one `--local` deploy.

## Host notes

### vault

- Order: the CA must exist (`vault configure` ran) and the store must be unsealed. A deploy reads the key from the store it deploys, so `vault deploy` reconciles trust once the host has it.
- Keep set at step 5: the new CI key and the kit key. The kit key is the break-glass path; do not retire it.
- Recorded check, vault only: `I auth reads <accessor>` finds a known read over an operator-certificate session, and the kit key still logs in (`ssh -i <kit key> root@<vault host> true` from the offline kit).

### vpn

- The login is `ubuntu`, and the box refuses root. `install-trust` runs `sudo -n sh -s`, and `verify`'s `sshd -T` check runs through `sudo -n`.
- No store change is needed. The store signs operator certificates for the principal `root` only; the host's principals file for `ubuntu` lists `root`, so the same certificate logs in as `ubuntu`. A test in `packages/shared/server/ssh-ca-trust.test.ts` pins it.
- The pinned host key stays in `.github/known_hosts` and the CLI resource copy. The status snapshot's TCP probe of port 22 is unchanged.
- Step 5 drops the key pair the provider injected at create (the Lightsail default key), unless it is the CI key.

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
| Step 4: CI deploy with the rotated key | |
| Step 4: `--local` deploy with an operator certificate | |
| Step 4: `logins` shows a certificate login and no static key | |
| Step 5: keep set equals what `keys list` shows | |
| Step 5: `static-refused` | |
| Step 5: `expired` | |
| Vault only: `auth reads` finds a known read; kit key logs in | |

## After the last host

Delete the per-host flag and the static-key code path that picks a workstation key (`packages/cli/src/lib/cert-hosts.ts`, `staticAccess` in `ssh-identity.ts`, and the workstation-key picks in `packages/shared/server/droplet-helpers.ts`). Two static-key uses stay: the Actions-injected deploy key CI deploys connect with, and the provider-registered key provisioning uses on a new droplet.
