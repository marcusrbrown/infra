#!/usr/bin/env bun
/**
 * Provision the deploy-kw user on box.heatvision.co for CI/CD deployments.
 *
 * Runs locally — SSHes into the server as root to create the user, key,
 * permissions, activation script, and sudoers entry.
 *
 * Usage:
 *   bun run apps/keeweb/server/setup-deploy-user.ts
 *   bun run apps/keeweb/server/setup-deploy-user.ts --host other.server.co
 */

const HOST = process.argv.includes('--host') ? process.argv[process.argv.indexOf('--host') + 1] : 'box.heatvision.co'

const REMOTE_USER = 'root'
const DEPLOY_USER = 'deploy-kw'
const SITE_DIR = '/home/user-data/www/kw.igg.ms'
const NGINX_CONF = '/home/user-data/www/kw.igg.ms.conf'
const ACTIVATE_SCRIPT_PATH = '/usr/local/bin/kw-deploy-activate'

// The activation script runs on the server via sudo.
// It must be bash since it's a standalone server-side script invoked by sudoers.
const ACTIVATE_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

SITE_DIR="${SITE_DIR}"
NGINX_CONF="${NGINX_CONF}"
SNIPPETS_DIR="/etc/nginx/snippets"
STAGING_DIR="/home/${DEPLOY_USER}/staging"

log() { printf "\\033[1;34m==>\\033[0m %s\\n" "$1"; }
err() { printf "\\033[1;31mERROR:\\033[0m %s\\n" "$1" >&2; }

log "Setting site ownership to www-data:www-data"
chown -R www-data:www-data "$SITE_DIR"
chmod -R 775 "$SITE_DIR"
find "$SITE_DIR" -type d -exec chmod g+s {} +

if [[ "\${1:-}" == "--nginx" ]]; then
    STAGED_CONF="$STAGING_DIR/kw.igg.ms.conf"
    STAGED_HEADERS="$STAGING_DIR/kw-security-headers.conf"

    if [[ ! -f "$STAGED_CONF" ]]; then
        err "No staged nginx config at $STAGED_CONF"
        exit 1
    fi

    log "Installing nginx config with validation"

    if [[ -f "$NGINX_CONF" ]]; then
        cp "$NGINX_CONF" "\${NGINX_CONF}.bak"
        log "Backed up current config to \${NGINX_CONF}.bak"
    fi

    # Install security headers snippet if staged
    if [[ -f "$STAGED_HEADERS" ]]; then
        if [[ -f "$SNIPPETS_DIR/kw-security-headers.conf" ]]; then
            cp "$SNIPPETS_DIR/kw-security-headers.conf" "$SNIPPETS_DIR/kw-security-headers.conf.bak"
        fi
        cp "$STAGED_HEADERS" "$SNIPPETS_DIR/kw-security-headers.conf"
        chown root:root "$SNIPPETS_DIR/kw-security-headers.conf"
        chmod 644 "$SNIPPETS_DIR/kw-security-headers.conf"
        log "Installed security headers snippet"
    fi

    cp "$STAGED_CONF" "$NGINX_CONF"
    chown user-data:user-data "$NGINX_CONF"
    chmod 644 "$NGINX_CONF"

    if nginx -t 2>&1; then
        log "nginx config valid — reloading"
        systemctl reload nginx
        log "nginx reloaded successfully"
        rm -f "$STAGED_CONF" "$STAGED_HEADERS"
    else
        err "nginx config validation FAILED — rolling back"
        if [[ -f "\${NGINX_CONF}.bak" ]]; then
            cp "\${NGINX_CONF}.bak" "$NGINX_CONF"
            chown user-data:user-data "$NGINX_CONF"
            log "Restored backup site config"
        fi
        if [[ -f "$SNIPPETS_DIR/kw-security-headers.conf.bak" ]]; then
            cp "$SNIPPETS_DIR/kw-security-headers.conf.bak" "$SNIPPETS_DIR/kw-security-headers.conf"
            log "Restored backup security headers snippet"
        fi
        exit 1
    fi
else
    log "Content-only activation complete (no nginx changes)"
fi
`

const SUDOERS_CONTENT = `${DEPLOY_USER} ALL=(root) NOPASSWD: ${ACTIVATE_SCRIPT_PATH}, ${ACTIVATE_SCRIPT_PATH} --nginx\n`

function ssh(command: string): string[] {
  return ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', `${REMOTE_USER}@${HOST}`, command]
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export interface SetupDeps {
  /** Runs one command on the host as root. Default: ssh. Tests inject a fake host. */
  exec?: (command: string) => Promise<ExecResult>
  log?: (line: string) => void
  logError?: (line: string) => void
}

async function sshExec(command: string): Promise<ExecResult> {
  const proc = Bun.spawn(ssh(command), {stdout: 'pipe', stderr: 'pipe'})
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return {code, stdout, stderr}
}

/** The one-line checks below answer with one of these words and exit 0. Anything else is not an answer. */
const SENTINELS = {
  site: ['SITE_PRESENT', 'SITE_ABSENT'],
  user: ['USER_PRESENT', 'USER_ABSENT'],
  key: ['KEY_PRESENT', 'KEY_ABSENT'],
  authorizedKeys: ['AUTHKEYS_PRESENT', 'AUTHKEYS_EMPTY', 'AUTHKEYS_MISSING'],
  bootstrap: ['BOOTSTRAP_AUTHORIZED', 'BOOTSTRAP_NOT_AUTHORIZED'],
} as const

const AUTHORIZED_KEYS = `/home/${DEPLOY_USER}/.ssh/authorized_keys`
const BOOTSTRAP_PRIVATE = `/home/${DEPLOY_USER}/.ssh/id_ed25519`

/**
 * The awk program of the probe below: for each ACTIVE line of `authorized_keys` (not blank, first non-space character not `#`),
 * drop the quoted option values, split into fields, find the first field that is a key type, and compare the field after it
 * with the key's base64 blob by equality. The blob is never matched as a substring, so a comment, an option value or a
 * longer key that merely contains it cannot count. It exits 0 when an entry carries the blob, 1 when none does.
 */
const ENTRY_MATCH = [
  '{ line = $0; sub(/^[[:space:]]+/, "", line); if (line == "" || substr(line, 1, 1) == "#") next;',
  'gsub(/"[^"]*"/, "", line); n = split(line, f, /[[:space:]]+/);',
  'for (i = 1; i < n; i++) if (f[i] ~ /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+)$/) { if (f[i + 1] == k) found = 1; break } }',
  'END { exit (found ? 0 : 1) }',
].join(' ')

/**
 * Does an active entry of `authorized_keys` carry the key the bootstrap PRIVATE key derives (`ssh-keygen -y`, never the
 * `.pub` file, which can be stale)? A check of the file's content, not a login. No private key means it cannot be
 * authorized. A key `ssh-keygen` cannot read, an empty blob or an unreadable `authorized_keys` is no answer: the script
 * exits 2 and the run stops.
 */
export const bootstrapProbe = (privateKey: string, authorizedKeys: string): string =>
  [
    `if [ ! -e ${privateKey} ]; then echo BOOTSTRAP_NOT_AUTHORIZED; else`,
    `pub=$(ssh-keygen -y -P "" -f ${privateKey} 2>/dev/null) || exit 2;`,
    String.raw`k=$(printf '%s\n' "$pub" | awk 'NR==1 {print $2}'); if [ -z "$k" ]; then exit 2; fi;`,
    `if [ ! -r ${authorizedKeys} ]; then exit 2; fi;`,
    `awk -v k="$k" '${ENTRY_MATCH}' ${authorizedKeys}; case $? in 0) echo BOOTSTRAP_AUTHORIZED;; 1) echo BOOTSTRAP_NOT_AUTHORIZED;; *) exit 2;; esac; fi`,
  ].join(' ')
const BOOTSTRAP_PROBE = bootstrapProbe(BOOTSTRAP_PRIVATE, AUTHORIZED_KEYS)

/**
 * Provisions the deploy user. Safe to run again, after a key rotation included: the bootstrap key pair is installed into
 * `authorized_keys` only when that file is missing or holds no entry (first setup). A file with any entry is left exactly
 * as it is, and no entry is ever removed: a rotation (docs/runbooks/vault.md, "KeeWeb deploy key") puts the key CI reads
 * there, and the old bootstrap key may be retired from it by hand.
 */
export async function provision(deps: SetupDeps = {}): Promise<void> {
  const exec = deps.exec ?? sshExec
  const log = deps.log ?? ((line: string) => console.log(line))
  const logError = deps.logError ?? ((line: string) => console.error(line))

  async function run(label: string, command: string): Promise<void> {
    log(`\u001B[1;34m==>\u001B[0m ${label}`)
    const {code, stdout, stderr} = await exec(command)
    if (stdout.trim()) log(stdout.trim())
    if (code !== 0) {
      logError(`\u001B[1;31mFAILED:\u001B[0m ${label}`)
      if (stderr.trim()) logError(stderr.trim())
      throw new Error(`FAILED: ${label}`)
    }
  }

  /** Fails closed: the check must exit 0 and answer one of `words`; anything else (ssh down, a shell error) stops the run. */
  async function probe<T extends string>(label: string, command: string, words: readonly T[]): Promise<T> {
    const {code, stdout} = await exec(command)
    const answer = stdout.trim()
    const word = words.find(candidate => candidate === answer)
    if (code !== 0 || word === undefined) {
      throw new Error(
        `${label} was inconclusive (exit ${code}, not one of ${words.join(', ')}). Nothing was changed after it.`,
      )
    }
    return word
  }

  async function capture(command: string): Promise<string> {
    const {code, stdout} = await exec(command)
    if (code !== 0) throw new Error(`Command failed: ${command}`)
    return stdout.trim()
  }

  async function writeRemoteFile(path: string, content: string, mode: string): Promise<void> {
    await run(`Writing ${path}`, `cat > ${path} << 'FILECONTENT'\n${content}\nFILECONTENT\nchmod ${mode} ${path}`)
  }

  log(`\nProvisioning ${DEPLOY_USER} on ${HOST}\n`)

  // Preflight
  await run('Testing SSH connectivity', 'echo ok')
  const site = await probe(
    'Checking the site directory',
    `if test -d ${SITE_DIR}; then echo SITE_PRESENT; else echo SITE_ABSENT; fi`,
    SENTINELS.site,
  )
  if (site !== 'SITE_PRESENT') throw new Error(`Site directory ${SITE_DIR} does not exist on ${HOST}`)

  // 1. Create user
  const user = await probe(
    `Checking for the ${DEPLOY_USER} user`,
    `if id ${DEPLOY_USER} >/dev/null 2>&1; then echo USER_PRESENT; else echo USER_ABSENT; fi`,
    SENTINELS.user,
  )
  if (user === 'USER_PRESENT') {
    log(`  User ${DEPLOY_USER} already exists — skipping creation`)
  } else {
    await run(
      'Creating deploy user',
      `useradd --system --create-home --home-dir /home/${DEPLOY_USER} --shell /bin/bash ${DEPLOY_USER}`,
    )
  }
  await run('Adding to www-data group', `usermod -aG www-data ${DEPLOY_USER}`)

  // 2. SSH key. Whether the operator is told to store the private key is decided at the end, from whether the pair's public
  // key is an authorized entry: a pair may be a bootstrap key a rotation has retired, or one this run made beside a rotated key.
  const key = await probe(
    'Checking for the bootstrap key pair',
    `if test -f /home/${DEPLOY_USER}/.ssh/id_ed25519; then echo KEY_PRESENT; else echo KEY_ABSENT; fi`,
    SENTINELS.key,
  )
  let generated = false
  if (key === 'KEY_PRESENT') {
    log('  SSH key already exists — skipping generation')
  } else {
    await run(
      'Setting up SSH directory',
      [
        `mkdir -p /home/${DEPLOY_USER}/.ssh`,
        `chmod 700 /home/${DEPLOY_USER}/.ssh`,
        `chown ${DEPLOY_USER}:${DEPLOY_USER} /home/${DEPLOY_USER}/.ssh`,
      ].join(' && '),
    )
    await run(
      'Generating ed25519 SSH key',
      `sudo -u ${DEPLOY_USER} ssh-keygen -t ed25519 -f /home/${DEPLOY_USER}/.ssh/id_ed25519 -N "" -C "${DEPLOY_USER}@$(hostname)"`,
    )
    generated = true
  }
  const authorized = await probe(
    'Checking authorized_keys',
    `f=${AUTHORIZED_KEYS}; if [ ! -e "$f" ]; then echo AUTHKEYS_MISSING; else grep -Eq '^[[:space:]]*[^#[:space:]]' "$f"; case $? in 0) echo AUTHKEYS_PRESENT;; 1) echo AUTHKEYS_EMPTY;; *) echo AUTHKEYS_UNREADABLE;; esac; fi`,
    SENTINELS.authorizedKeys,
  )
  const install = authorized !== 'AUTHKEYS_PRESENT'
  if (install) {
    await run(
      'Installing authorized_keys (first setup: the file had no entry)',
      [
        `mkdir -p /home/${DEPLOY_USER}/.ssh`,
        `cp /home/${DEPLOY_USER}/.ssh/id_ed25519.pub ${AUTHORIZED_KEYS}`,
        `chmod 600 ${AUTHORIZED_KEYS}`,
        `chown -R ${DEPLOY_USER}:${DEPLOY_USER} /home/${DEPLOY_USER}/.ssh`,
      ].join(' && '),
    )
  } else {
    log('  authorized_keys already holds entries — leaving them untouched (none is added, none removed)')
  }

  // 3. Site directory permissions
  await run(
    'Configuring site directory (setgid + group-writable)',
    [`chmod -R g+w ${SITE_DIR}`, `chmod g+s ${SITE_DIR}`].join(' && '),
  )

  // 4. Staging directory
  await run(
    'Creating staging directory',
    [`mkdir -p /home/${DEPLOY_USER}/staging`, `chown ${DEPLOY_USER}:${DEPLOY_USER} /home/${DEPLOY_USER}/staging`].join(
      ' && ',
    ),
  )

  // 5. Activation script
  await writeRemoteFile(ACTIVATE_SCRIPT_PATH, ACTIVATE_SCRIPT, '755')

  // 6. Sudoers
  await writeRemoteFile(`/etc/sudoers.d/${DEPLOY_USER}`, SUDOERS_CONTENT, '440')
  await run('Validating sudoers', `visudo -cf /etc/sudoers.d/${DEPLOY_USER}`)

  // Verification
  log('\n\u001B[1;34m==>\u001B[0m Running verification tests\n')

  await run(
    'deploy-kw can write to site dir',
    `sudo -u ${DEPLOY_USER} touch ${SITE_DIR}/.deploy-test && sudo -u ${DEPLOY_USER} rm ${SITE_DIR}/.deploy-test`,
  )
  await run('deploy-kw can run activation script', `sudo -u ${DEPLOY_USER} sudo ${ACTIVATE_SCRIPT_PATH}`)
  await run(
    'deploy-kw cannot read /etc/shadow',
    `sudo -u ${DEPLOY_USER} cat /etc/shadow 2>/dev/null && exit 1 || echo "Access denied (expected)"`,
  )

  const identity = await capture(`id ${DEPLOY_USER}`)
  // The only private key worth storing is one `authorized_keys` lists (a check of the file, not a login). This is asked of
  // the host after every change this run makes (an interrupted first setup retried later finds its own installed key here),
  // and it fails closed.
  const bootstrap = await probe(
    'Checking whether the bootstrap key is authorized',
    BOOTSTRAP_PROBE,
    SENTINELS.bootstrap,
  )

  log(`\n\u001B[1;32m✓\u001B[0m Setup complete!\n`)
  log(`  User:        ${identity}`)
  if (install) {
    const fingerprint = await capture(`ssh-keygen -lf /home/${DEPLOY_USER}/.ssh/id_ed25519.pub`)
    log(`  Key:         ${fingerprint} (installed into authorized_keys by this run)`)
  } else {
    log('  Key:         authorized_keys left untouched (it holds entries: a rotated key stays authorized)')
  }
  log(`  Site dir:    ${SITE_DIR} (setgid, group-writable)`)
  log(`  Staging:     /home/${DEPLOY_USER}/staging`)
  log(`  Activate:    sudo ${ACTIVATE_SCRIPT_PATH} [--nginx]`)
  log(`  Sudoers:     /etc/sudoers.d/${DEPLOY_USER}`)
  log('')
  log('  Next steps:')
  if (bootstrap === 'BOOTSTRAP_AUTHORIZED') {
    // An active entry of authorized_keys carries the key the private key derives. That is a check of the file, not a login.
    // A pair this run did not generate is an earlier run's (an interrupted first setup, retried): the store may hold it.
    // The checkout CLI knows KEEWEB_SSH_KEY before the CLI release that carries the input ships; the published CLI works
    // once it is out.
    log(
      `    authorized_keys lists the key derived from /home/${DEPLOY_USER}/.ssh/id_ed25519 (a check of the file, not a login test; step 1 proves a login).`,
    )
    // The login check comes first and is pinned: no ssh config (-F /dev/null), -i names this key, IdentitiesOnly and
    // IdentityAgent=none keep every other identity out, BatchMode and PreferredAuthentications=publickey stop a fallback to a
    // prompt or password, and StrictHostKeyChecking with the repository's pinned known_hosts rejects an unknown host key.
    // Nothing but this key can make it succeed. Only a key that logs in is stored.
    // Storing the bootstrap key is a first seed. Once the store holds a rotated key, this key is not the one CI uses, and
    // putting it in would replace the working key with a retired one, so the operator is sent to the rotation runbook.
    log(
      '    FIRST SEED ONLY: follow the steps below only when the store has no KEEWEB_SSH_KEY yet, or when this bootstrap key is the one CI uses.',
    )
    log(
      '    Otherwise do not store it: rotate with docs/runbooks/vault.md, "KeeWeb deploy key" (and record the fingerprint of every key you store).',
    )
    log('    1. Fetch the private key to a private directory and prove it logs in (from the repository root):')
    log('         KDIR=$(mktemp -d)')
    log(`         ssh root@${HOST} 'cat /home/${DEPLOY_USER}/.ssh/id_ed25519' > "$KDIR/id" && chmod 600 "$KDIR/id"`)
    log(
      `         ssh -F /dev/null -i "$KDIR/id" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o PreferredAuthentications=publickey -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PWD/.github/known_hosts" ${DEPLOY_USER}@${HOST} true`,
    )
    log(
      '    2. Record the fingerprint of this exact key file (without printing the key) with the key in the password manager:',
    )
    log('         ssh-keygen -y -f "$KDIR/id" | ssh-keygen -lf -')
    log('    3. Only if step 1 exited 0, store the key:')
    log(
      '         bun --env-file=/dev/null packages/cli/src/cli.ts vault inputs set KEEWEB_SSH_KEY --stdin < "$KDIR/id"',
    )
    if (!generated)
      log('       Skip this if the store already holds this key (setup was run before and you stored it then).')
    log(
      '       Check it with: bun --env-file=/dev/null packages/cli/src/cli.ts vault inputs status (the published CLI does the same once the release that carries KEEWEB_SSH_KEY is out)',
    )
    log('    4. Delete the local copy: rm -rf "$KDIR"')
    log('       The CI deploy reads KEEWEB_SSH_KEY from the store (keeweb/deploy); no GitHub secret holds it')
  } else if (generated) {
    // A new pair beside a rotated key: authorized_keys was left alone, so it does not list this pair.
    log(
      `    - A new key pair was generated at /home/${DEPLOY_USER}/.ssh/id_ed25519, but its public key is NOT authorized: authorized_keys already holds other entries and was left untouched.`,
    )
    log('      The key CI uses is unchanged and the store is unchanged: do nothing. Do not store this private key.')
  } else {
    log(
      `    - Nothing to store: the bootstrap key pair on the host is NOT authorized (a rotation retired it); the store is unchanged: do nothing.`,
    )
  }
}

if (import.meta.main) {
  provision().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
