import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout} from 'bun:test'

import {
  CA_PUBLIC_KEY_PATH,
  CA_TRUST_DROPIN_PATH,
  interpretCaTrustResult,
  OPERATOR_PRINCIPAL,
  PENDING_PATH,
  PRINCIPALS_DIR,
  renderCaTrustScript,
  renderSshdDropIn,
  SUDOERS_PATH,
} from './ssh-ca-trust'
import {STATUS_SCRIPT_PATH, STATUS_USER} from './status-script'

// Each test runs the rendered script in a real shell with a dozen stub commands, about 1.5 seconds on a busy machine, and
// bun's 5-second default timed out now and then under load. A slow run is not a failure.
setDefaultTimeout(30_000)

const CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl vault-ssh-ca'
const OLD_CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA old-ca'
const WORKSPACE_PROBE = 'echo workspace-probe'

describe('renderSshdDropIn', () => {
  it('trusts the CA and takes principals from a per-account file', () => {
    const text = renderSshdDropIn()
    expect(text).toContain(`TrustedUserCAKeys ${CA_PUBLIC_KEY_PATH}`)
    expect(text).toContain(`AuthorizedPrincipalsFile ${PRINCIPALS_DIR}/%u`)
  })

  it('restricts the status account in sshd, whatever the certificate carries', () => {
    const text = renderSshdDropIn()
    const block = text.slice(text.indexOf(`Match User ${STATUS_USER}`))
    expect(block).toContain('DisableForwarding yes')
    expect(block).toContain('PermitTTY no')
    expect(block).toContain('AuthenticationMethods publickey')
    expect(block).toContain('AuthorizedKeysFile none')
    expect(block).toContain(`ForceCommand sudo -n ${STATUS_SCRIPT_PATH}`)
  })

  it('keeps the Match block last, so no later directive falls under it', () => {
    const lines = renderSshdDropIn()
      .split('\n')
      .filter(line => line.trim() !== '' && !line.trim().startsWith('#'))
    const match = lines.findIndex(line => line.startsWith('Match '))
    expect(match).toBeGreaterThan(0)
    expect(lines.slice(match + 1).every(line => line.startsWith(' ') || line.startsWith('\t'))).toBe(true)
  })
})

describe('renderCaTrustScript: what it writes', () => {
  it('has no redirect to a device file, whatever the options', () => {
    for (const hostType of ['gateway', 'vpn', 'traces'] as const) {
      const script = renderCaTrustScript({
        caPublicKey: CA_KEY,
        hostType,
        loginUser: hostType === 'vpn' ? 'ubuntu' : 'root',
        workspaceProbe: WORKSPACE_PROBE,
      })
      expect(script).not.toMatch(/\/dev\//)
      expect(script).not.toMatch(/\d?>&?\s*\/dev/)
    }
  })

  it('refuses a CA key that is not one public key line, and a login user that could be a flag or path', () => {
    const base = {hostType: 'umami'} as const
    for (const bad of ['', 'ssh-ed25519', `${CA_KEY}\n${OLD_CA_KEY}`, 'PRIVATE KEY', `${CA_KEY}\nINFRA_CA_EOF`]) {
      expect(() => renderCaTrustScript({...base, caPublicKey: bad})).toThrow(/CA public key/)
    }
    for (const bad of ['', '-oProxyCommand=x', 'a/b', 'root user', 'ROOT', 'infra-status', '..']) {
      expect(() => renderCaTrustScript({...base, caPublicKey: CA_KEY, loginUser: bad})).toThrow(/login user/)
    }
  })
})

describe('interpretCaTrustResult', () => {
  it('reads only an exact sentinel on exit 0 as applied or unchanged', () => {
    expect(interpretCaTrustResult({exitCode: 0, stdout: 'x\nINFRA_CA_TRUST_APPLIED\n'})).toBe('applied')
    expect(interpretCaTrustResult({exitCode: 0, stdout: 'INFRA_CA_TRUST_UNCHANGED\n'})).toBe('unchanged')
  })

  it('names the refusals the script reports', () => {
    expect(interpretCaTrustResult({exitCode: 1, stdout: 'INFRA_SSHD_INVALID\n'})).toBe('sshd-invalid')
    expect(interpretCaTrustResult({exitCode: 1, stdout: 'INFRA_LOCK_BUSY\n'})).toBe('lock-busy')
    expect(interpretCaTrustResult({exitCode: 1, stdout: 'INFRA_SUDOERS_INVALID\n'})).toBe('sudoers-invalid')
    expect(interpretCaTrustResult({exitCode: 1, stdout: 'INFRA_NO_INCLUDE\n'})).toBe('no-include')
    expect(interpretCaTrustResult({exitCode: 1, stdout: 'INFRA_ACCOUNT_CONFLICT\n'})).toBe('account-conflict')
    expect(interpretCaTrustResult({exitCode: 1, stdout: 'INFRA_SSHD_RELOAD_FAILED\n'})).toBe('reload-failed')
  })

  it('fails closed: no sentinel, a sentinel with a failing exit, or a partial line is inconclusive', () => {
    expect(interpretCaTrustResult({exitCode: 0, stdout: ''})).toBe('inconclusive')
    expect(interpretCaTrustResult({exitCode: 255, stdout: 'INFRA_CA_TRUST_APPLIED\n'})).toBe('inconclusive')
    expect(interpretCaTrustResult({exitCode: 0, stdout: 'echo INFRA_CA_TRUST_APPLIED'})).toBe('inconclusive')
    expect(interpretCaTrustResult({exitCode: 0, stdout: 'INFRA_CA_TRUST_APPLIED_AND_MORE\n'})).toBe('inconclusive')
  })
})

// ─── Run the rendered script against a sandbox ───────────────────────────────────────────────────────────────────
//
// The script is run for real with `sh -s` (as it is over SSH), against a sandbox directory that stands in for `/`, and
// with stubs for the commands that need root or a real sshd. This is the only way to show the gate does what it says.

interface Sandbox {
  root: string
  bin: string
  tmp: string
  files: Record<string, string>
}

let sandbox: Sandbox

const FOREIGN = {
  'etc/ssh/sshd_config': 'Include /etc/ssh/sshd_config.d/*.conf\nPermitRootLogin prohibit-password\n',
  'etc/ssh/sshd_config.d/50-cloud-init.conf': 'PasswordAuthentication no\n',
  'root/.ssh/authorized_keys': 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFOREIGNKEY00000000000000000000000000000 foreign\n',
  'etc/sudoers.d/90-cloud-init-users': 'ubuntu ALL=(ALL) NOPASSWD:ALL\n',
}

function put(root: string, relative: string, content: string): void {
  const path = join(root, relative)
  mkdirSync(join(path, '..'), {recursive: true})
  writeFileSync(path, content)
}

const STUBS: Record<string, string> = {
  // `sshd -t` fails while the live drop-in carries the CA trust and `fail-t` exists. `-T` prints the effective
  // settings for the status account unless `fail-T` exists. `kill-in-t` kills the script outright (SIGKILL: no trap
  // runs) as `sshd -t` starts.
  sshd: `#!/bin/sh
echo "sshd $*" >> "$SANDBOX_LOG"
case "$1" in
  -t)
    if [ -e "$SANDBOX_CTL/kill-in-t" ]; then kill -KILL "$PPID"; sleep 1; fi
    if [ -e "$SANDBOX_CTL/fail-t" ] && grep -qF -- "$(cat "$SANDBOX_CTL/fail-t")" "$SANDBOX_ROOT/etc/ssh/sshd_config.d/00-infra-ca-trust.conf"; then exit 1; fi
    exit 0 ;;
  -T)
    if [ -e "$SANDBOX_CTL/fail-T" ]; then echo 'port 22'; exit 0; fi
    echo 'port 22'
    echo 'disableforwarding yes'
    echo 'permittty no'
    echo 'authenticationmethods publickey'
    echo 'forcecommand sudo -n /usr/local/sbin/infra-status'
    exit 0 ;;
esac
exit 0
`,
  // \`term-in-reload\` delivers TERM to the script while the reload runs, as a dropped connection would.
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/fail-reload" ]; then exit 1; fi
if [ -e "$SANDBOX_CTL/term-in-reload" ]; then kill -TERM "$PPID"; sleep 0.2; fi
exit 0
`,
  // \`fail-rm\`: removing a .previous copy fails. \`term-in-rm\`: TERM reaches the script as the first one is removed.
  rm: `#!/bin/sh
case "$*" in
  *.previous*)
    echo "rm $*" >> "$SANDBOX_LOG"
    if [ -e "$SANDBOX_CTL/term-in-rm" ]; then kill -TERM "$PPID"; sleep 0.2; fi
    if [ -e "$SANDBOX_CTL/fail-rm" ]; then exit 1; fi ;;
  *.infra-ca-trust.pending*)
    echo "rm $*" >> "$SANDBOX_LOG"
    if [ -e "$SANDBOX_CTL/fail-rm-pending" ]; then exit 1; fi ;;
esac
exec /bin/rm "$@"
`,
  visudo: `#!/bin/sh
echo "visudo $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/fail-visudo" ]; then exit 1; fi
exit 0
`,
  // `lock-busy`: another run holds the lock. The real `flock` is not on every dev machine, so the stub stands in.
  flock: `#!/bin/sh
echo "flock $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/lock-busy" ]; then exit 1; fi
exit 0
`,
  getent: `#!/bin/sh
echo "getent $*" >> "$SANDBOX_LOG"
if [ "$1" = passwd ] && [ -e "$SANDBOX_CTL/passwd" ]; then cat "$SANDBOX_CTL/passwd"; exit 0; fi
if [ "$1" = shadow ] && [ -e "$SANDBOX_CTL/shadow" ]; then cat "$SANDBOX_CTL/shadow"; exit 0; fi
exit 2
`,
  useradd: `#!/bin/sh
echo "useradd $*" >> "$SANDBOX_LOG"
echo 'infra-status:x:999:999::/nonexistent:/bin/sh' > "$SANDBOX_CTL/passwd"
echo 'infra-status:!:20000::::::' > "$SANDBOX_CTL/shadow"
exit 0
`,
  usermod: `#!/bin/sh
echo "usermod $*" >> "$SANDBOX_LOG"
echo 'infra-status:*:20000::::::' > "$SANDBOX_CTL/shadow"
exit 0
`,
  // Fails when its arguments contain the text in `fail-install`; otherwise it is the real install.
  install: `#!/bin/sh
echo "install $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/fail-install" ] && echo "$*" | grep -qF -- "$(cat "$SANDBOX_CTL/fail-install")"; then exit 1; fi
exec /usr/bin/install "$@"
`,
  chown: `#!/bin/sh
echo "chown $*" >> "$SANDBOX_LOG"
exit 0
`,
}

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'ca-trust-'))
  const root = join(base, 'root')
  const bin = join(base, 'bin')
  const tmp = join(base, 'tmp')
  for (const dir of [root, bin, tmp, join(base, 'ctl')]) mkdirSync(dir, {recursive: true})
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  for (const [path, content] of Object.entries(FOREIGN)) put(root, path, content)
  sandbox = {root, bin, tmp, files: FOREIGN}
})

afterEach(() => {
  rmSync(join(sandbox.root, '..'), {recursive: true, force: true})
})

const ctl = (name: string): string => join(sandbox.root, '..', 'ctl', name)
const logPath = (): string => join(sandbox.root, '..', 'calls.log')
const at = (path: string): string => join(sandbox.root, path.replace(/^\//, ''))
const read = (path: string): string => readFileSync(at(path), 'utf-8')
const calls = (): string[] => (existsSync(logPath()) ? readFileSync(logPath(), 'utf-8').trim().split('\n') : [])

function digest(path: string): string {
  return createHash('sha256')
    .update(readFileSync(at(path)))
    .digest('hex')
}

/** The sandbox's files belong to whoever runs the tests, and `chown` is stubbed, so that is the owner the script expects. */
const WHOAMI = `${Bun.spawnSync(['id', '-un']).stdout.toString().trim()}:${Bun.spawnSync(['id', '-gn']).stdout.toString().trim()}`

async function apply(options: Partial<Parameters<typeof renderCaTrustScript>[0]> = {}): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  const script = renderCaTrustScript({
    caPublicKey: CA_KEY,
    hostType: 'umami',
    prefix: sandbox.root,
    owner: WHOAMI,
    ...options,
  })
  // `CA_TRUST_TEST_SHELL=/bin/dash` runs the suite under dash, the shell of the Debian and Ubuntu hosts.
  const child = Bun.spawn([process.env.CA_TRUST_TEST_SHELL ?? 'sh', '-s'], {
    stdin: Buffer.from(script),
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      PATH: `${sandbox.bin}:/usr/bin:/bin`,
      HOME: sandbox.tmp,
      TMPDIR: sandbox.tmp,
      SANDBOX_ROOT: sandbox.root,
      SANDBOX_CTL: join(sandbox.root, '..', 'ctl'),
      SANDBOX_LOG: logPath(),
    },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {exitCode, stdout, stderr}
}

function foreignUntouched(): void {
  for (const path of Object.keys(FOREIGN)) {
    expect(readFileSync(join(sandbox.root, path), 'utf-8')).toBe(FOREIGN[path as keyof typeof FOREIGN])
  }
}

describe('renderCaTrustScript: a fresh host', () => {
  it('installs the CA key, both principal files, the status script, the sudoers rule and the drop-in', async () => {
    const result = await apply({workspaceProbe: WORKSPACE_PROBE, hostType: 'gateway'})
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(result.exitCode).toBe(0)

    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${CA_KEY}\n`)
    expect(read(`${PRINCIPALS_DIR}/root`)).toBe(`${OPERATOR_PRINCIPAL}\n`)
    expect(read(`${PRINCIPALS_DIR}/${STATUS_USER}`)).toBe(`${STATUS_USER}\n`)
    expect(read(CA_TRUST_DROPIN_PATH)).toBe(renderSshdDropIn())
    expect(read(STATUS_SCRIPT_PATH)).toContain('@@infra-status-begin 1 gateway@@')
    expect(read(STATUS_SCRIPT_PATH)).toContain('echo workspace-probe')
    expect(read(SUDOERS_PATH)).toBe(`${STATUS_USER} ALL=(root) NOPASSWD: ${STATUS_SCRIPT_PATH} ""\n`)
    foreignUntouched()
  })

  it('makes the status script root-owned and not writable by anyone else, and the sudoers rule 0440', async () => {
    await apply()
    expect(statSync(at(STATUS_SCRIPT_PATH)).mode & 0o777).toBe(0o755)
    expect(statSync(at(SUDOERS_PATH)).mode & 0o777).toBe(0o440)
    expect(statSync(at(CA_PUBLIC_KEY_PATH)).mode & 0o777).toBe(0o644)
    expect(calls().filter(line => line.startsWith('chown'))).toContain(`chown ${WHOAMI} ${at(STATUS_SCRIPT_PATH)}`)
  })

  it('creates the account as a system user with no home, a shell sshd can run and no usable password', async () => {
    await apply()
    const useradd = calls().find(line => line.startsWith('useradd'))
    expect(useradd).toContain('--system')
    expect(useradd).toContain('--no-create-home')
    expect(useradd).toContain('--home-dir /nonexistent')
    expect(useradd).toContain('--shell /bin/sh')
    expect(useradd?.endsWith(STATUS_USER)).toBe(true)
    // The password field is `*`, not `!`: a locked account would be refused for key logins too.
    expect(calls()).toContain(`usermod -p * ${STATUS_USER}`)
  })

  it('lets the operator principal log in as the host login user (the VPN box logs in as ubuntu)', async () => {
    await apply({loginUser: 'ubuntu', hostType: 'vpn'})
    // The store signs the operator role for one principal, `root`, whatever account the host logs in as. The account's
    // principals file says that principal may log in as it.
    expect(read(`${PRINCIPALS_DIR}/ubuntu`)).toBe(`${OPERATOR_PRINCIPAL}\n`)
    expect(existsSync(at(`${PRINCIPALS_DIR}/root`))).toBe(false)
    expect(read(STATUS_SCRIPT_PATH)).toContain('wg show wg0')
  })

  it('the operator principal is the one the store role signs', () => {
    const role = JSON.parse(
      readFileSync(join(import.meta.dir, '../../../apps/vault/config/roles/ssh-operator.json'), 'utf-8'),
    ) as {allowed_users: string; default_user: string}
    expect(role.allowed_users).toBe(OPERATOR_PRINCIPAL)
    expect(role.default_user).toBe(OPERATOR_PRINCIPAL)
  })

  it('validates the sudoers rule before it is installed, and the config before it is reloaded', async () => {
    await apply()
    const log = calls()
    const visudo = log.findIndex(line => line.startsWith('visudo -cf'))
    const test = log.indexOf('sshd -t')
    const reload = log.findIndex(line => line.startsWith('systemctl reload'))
    expect(visudo).toBeGreaterThanOrEqual(0)
    expect(test).toBeGreaterThan(visudo)
    expect(reload).toBeGreaterThan(test)
  })

  it('checks the effective settings of the status account after sshd -t, not only the syntax', async () => {
    await apply()
    expect(calls().some(line => line.startsWith('sshd -T -C user=infra-status'))).toBe(true)
  })

  it('leaves no temp files or backups behind', async () => {
    await apply()
    expect(readdirSync(sandbox.tmp)).toEqual([])
    expect(readdirSync(at('/etc/ssh/sshd_config.d')).sort()).toEqual(['00-infra-ca-trust.conf', '50-cloud-init.conf'])
  })
})

/** Every file the script manages, with its digest, or `null` when absent. */
const MANAGED = [
  CA_PUBLIC_KEY_PATH,
  CA_TRUST_DROPIN_PATH,
  STATUS_SCRIPT_PATH,
  SUDOERS_PATH,
  `${PRINCIPALS_DIR}/root`,
  `${PRINCIPALS_DIR}/${STATUS_USER}`,
]
const snapshotManaged = (): Record<string, string | null> =>
  Object.fromEntries(MANAGED.map(path => [path, existsSync(at(path)) ? digest(path) : null]))

describe('renderCaTrustScript: the host lock', () => {
  it('takes the lock before it does anything else', async () => {
    await apply()
    expect(calls()[0]).toMatch(/^flock -n \d+$/)
  })

  it("fails fast when another run holds the lock, and leaves that run's marker and the host alone", async () => {
    writeFileSync(ctl('lock-busy'), '')
    writeFileSync(at(PENDING_PATH), 'A /somewhere\n')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_LOCK_BUSY')
    expect(interpretCaTrustResult(result)).toBe('lock-busy')
    expect(read(PENDING_PATH)).toBe('A /somewhere\n')
    for (const path of MANAGED) expect(existsSync(at(path))).toBe(false)
    expect(calls().filter(line => /^(?:sshd|systemctl|useradd|install)/.test(line))).toEqual([])
    expect(readdirSync(sandbox.tmp)).toEqual([])
  })
})

describe('renderCaTrustScript: running it again', () => {
  it('changes nothing and reloads nothing when the host already matches', async () => {
    await apply()
    const before = Object.fromEntries(
      [CA_PUBLIC_KEY_PATH, CA_TRUST_DROPIN_PATH, STATUS_SCRIPT_PATH, SUDOERS_PATH].map(path => [path, digest(path)]),
    )
    rmSync(logPath())
    const result = await apply()
    expect(result.stdout).toContain('INFRA_CA_TRUST_UNCHANGED')
    expect(result.exitCode).toBe(0)
    for (const [path, hash] of Object.entries(before)) expect(digest(path)).toBe(hash)
    const log = calls()
    expect(log.some(line => line.startsWith('systemctl'))).toBe(false)
    expect(log.some(line => line.startsWith('useradd'))).toBe(false)
    expect(log.some(line => line.startsWith('usermod'))).toBe(false)
  })

  it('rotates the CA key in place and reloads once', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    rmSync(logPath())
    const result = await apply({caPublicKey: CA_KEY})
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${CA_KEY}\n`)
    expect(calls().filter(line => line.startsWith('systemctl reload'))).toHaveLength(1)
  })
})

describe('renderCaTrustScript: the sshd -t gate rolls back', () => {
  it('on a fresh host: a config sshd rejects is moved aside and nothing it added stays live', async () => {
    writeFileSync(ctl('fail-t'), '')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(result.stdout).not.toContain('INFRA_CA_TRUST_APPLIED')

    expect(existsSync(at(CA_TRUST_DROPIN_PATH))).toBe(false)
    expect(existsSync(at(CA_PUBLIC_KEY_PATH))).toBe(false)
    expect(existsSync(at(`${PRINCIPALS_DIR}/root`))).toBe(false)
    // The rejected drop-in stays for the operator to read. Nothing is deleted outright.
    expect(read(`${CA_TRUST_DROPIN_PATH}.rejected`)).toBe(renderSshdDropIn())
    // sshd is not reloaded onto the rejected config, and the live config is valid again.
    expect(calls().some(line => line.startsWith('systemctl reload'))).toBe(false)
    expect(calls().filter(line => line === 'sshd -t').length).toBeGreaterThanOrEqual(2)
    foreignUntouched()
  })

  it('on a host with an earlier config: restores every file byte for byte and keeps the rejected ones', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    // A distinct, valid earlier drop-in: the rejected apply must replace it, so the gate has real bytes to put back.
    const earlierDropIn = `# an earlier valid drop-in\nTrustedUserCAKeys ${CA_PUBLIC_KEY_PATH}\n`
    writeFileSync(at(CA_TRUST_DROPIN_PATH), earlierDropIn)
    const earlier = {
      ca: digest(CA_PUBLIC_KEY_PATH),
      dropin: digest(CA_TRUST_DROPIN_PATH),
      principal: digest(`${PRINCIPALS_DIR}/root`),
    }
    // The stub rejects any drop-in that carries the status restrictions: the new one does, the earlier one does not.
    writeFileSync(ctl('fail-t'), 'DisableForwarding yes')
    const result = await apply({caPublicKey: CA_KEY, loginUser: 'ubuntu'})

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(read(CA_TRUST_DROPIN_PATH)).toBe(earlierDropIn)
    expect(digest(CA_TRUST_DROPIN_PATH)).toBe(earlier.dropin)
    expect(read(`${CA_TRUST_DROPIN_PATH}.rejected`)).toBe(renderSshdDropIn())
    expect(digest(CA_PUBLIC_KEY_PATH)).toBe(earlier.ca)
    expect(digest(`${PRINCIPALS_DIR}/root`)).toBe(earlier.principal)
    expect(existsSync(at(`${PRINCIPALS_DIR}/ubuntu`))).toBe(false)
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${OLD_CA_KEY}\n`)
    expect(read(`${CA_PUBLIC_KEY_PATH}.rejected`)).toBe(`${CA_KEY}\n`)
    // No backup is left to be mistaken for state later.
    expect(existsSync(at(`${CA_TRUST_DROPIN_PATH}.previous`))).toBe(false)
    foreignUntouched()
  })

  it('fails closed when the effective settings do not hold the status restrictions', async () => {
    writeFileSync(ctl('fail-T'), '')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(existsSync(at(CA_TRUST_DROPIN_PATH))).toBe(false)
    expect(calls().some(line => line.startsWith('systemctl reload'))).toBe(false)
  })
})

describe('renderCaTrustScript: any failure puts every file back', () => {
  it('an install that fails partway restores the files it had already replaced', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    const earlier = snapshotManaged()
    // The CA key is replaced first; the new `ubuntu` principal file is what the install then fails on.
    writeFileSync(ctl('fail-install'), 'infra-principals/ubuntu')
    const result = await apply({caPublicKey: CA_KEY, loginUser: 'ubuntu'})

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_INSTALL_FAILED')
    expect(result.stdout).not.toContain('INFRA_CA_TRUST_')
    expect(snapshotManaged()).toEqual(earlier)
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${OLD_CA_KEY}\n`)
    expect(read(`${CA_PUBLIC_KEY_PATH}.rejected`)).toBe(`${CA_KEY}\n`)
    expect(existsSync(at(`${CA_PUBLIC_KEY_PATH}.previous`))).toBe(false)
    // sshd never saw the half-installed state: it was not reloaded, and nothing is pending.
    expect(calls().filter(line => line.startsWith('systemctl reload'))).toHaveLength(1)
    expect(existsSync(at(PENDING_PATH))).toBe(false)
    expect(readdirSync(sandbox.tmp)).toEqual([])
    foreignUntouched()
  })

  it('an install that fails on a fresh host leaves none of the files live', async () => {
    writeFileSync(ctl('fail-install'), 'sudoers.d')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_INSTALL_FAILED')
    for (const path of MANAGED) expect(existsSync(at(path))).toBe(false)
    expect(existsSync(at(PENDING_PATH))).toBe(false)
    foreignUntouched()
  })

  it('a reload that fails restores the earlier files, keeps the rejected ones and reports the failure', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    const earlier = snapshotManaged()
    writeFileSync(ctl('fail-reload'), '')
    const result = await apply({caPublicKey: CA_KEY})

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_RELOAD_FAILED')
    expect(result.stdout).not.toContain('INFRA_CA_TRUST_APPLIED')
    expect(snapshotManaged()).toEqual(earlier)
    expect(read(`${CA_PUBLIC_KEY_PATH}.rejected`)).toBe(`${CA_KEY}\n`)
    // sshd has not loaded what the files say, so the host is marked until a reload succeeds.
    expect(existsSync(at(PENDING_PATH))).toBe(true)
    foreignUntouched()
  })

  it('a reload that fails on a fresh host removes what it installed', async () => {
    writeFileSync(ctl('fail-reload'), '')
    const result = await apply()
    expect(result.stdout).toContain('INFRA_SSHD_RELOAD_FAILED')
    for (const path of MANAGED) expect(existsSync(at(path))).toBe(false)
  })

  it('an identical retry after a reload failure validates and reloads again, and never reports UNCHANGED', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    writeFileSync(ctl('fail-reload'), '')
    await apply({caPublicKey: CA_KEY})
    rmSync(ctl('fail-reload'))
    rmSync(logPath())

    const retry = await apply({caPublicKey: CA_KEY})
    expect(retry.exitCode).toBe(0)
    expect(retry.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(retry.stdout).not.toContain('INFRA_CA_TRUST_UNCHANGED')
    expect(calls()).toContain('sshd -t')
    expect(calls().filter(line => line.startsWith('systemctl reload'))).toHaveLength(1)
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${CA_KEY}\n`)
    expect(existsSync(at(PENDING_PATH))).toBe(false)
  })

  it('a marker left by a run that never finished (killed) forces validation and reload on an identical rerun', async () => {
    await apply()
    writeFileSync(at(PENDING_PATH), '')
    rmSync(logPath())
    const rerun = await apply()
    expect(rerun.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(rerun.stdout).not.toContain('INFRA_CA_TRUST_UNCHANGED')
    expect(calls()).toContain('sshd -t')
    expect(calls().filter(line => line.startsWith('systemctl reload'))).toHaveLength(1)
    expect(existsSync(at(PENDING_PATH))).toBe(false)
  })

  it('a marker that is still there after a validation failure stays: the earlier run is still unresolved', async () => {
    await apply()
    writeFileSync(at(PENDING_PATH), '')
    writeFileSync(ctl('fail-t'), 'DisableForwarding yes')
    const result = await apply({caPublicKey: OLD_CA_KEY})
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(existsSync(at(PENDING_PATH))).toBe(true)
  })

  it('a validation failure on its own leaves no marker', async () => {
    writeFileSync(ctl('fail-t'), 'DisableForwarding yes')
    await apply()
    expect(existsSync(at(PENDING_PATH))).toBe(false)
  })
})

/** Runs the script until `sshd -t`, where SIGKILL ends it with every file written and nothing committed. */
async function killedAfterWriting(options: Parameters<typeof apply>[0]): Promise<void> {
  writeFileSync(ctl('kill-in-t'), '')
  const result = await apply(options)
  rmSync(ctl('kill-in-t'))
  expect(result.stdout).not.toContain('INFRA_CA_TRUST_')
  expect(existsSync(at(PENDING_PATH))).toBe(true)
}

describe('renderCaTrustScript: a run that was killed is recovered before a new one starts', () => {
  const earlierDropIn = `# an earlier valid drop-in\nTrustedUserCAKeys ${CA_PUBLIC_KEY_PATH}\n`

  it('a later run whose validation fails leaves the host on the config it had before the killed run', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    writeFileSync(at(CA_TRUST_DROPIN_PATH), earlierDropIn)
    const original = snapshotManaged()
    await killedAfterWriting({caPublicKey: CA_KEY, loginUser: 'ubuntu'})
    expect(read(CA_TRUST_DROPIN_PATH)).toBe(renderSshdDropIn())

    writeFileSync(ctl('fail-t'), 'DisableForwarding yes')
    const result = await apply({caPublicKey: CA_KEY, loginUser: 'ubuntu'})

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(snapshotManaged()).toEqual(original)
    expect(read(CA_TRUST_DROPIN_PATH)).toBe(earlierDropIn)
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${OLD_CA_KEY}\n`)
    expect(existsSync(at(`${PRINCIPALS_DIR}/ubuntu`))).toBe(false)
    foreignUntouched()
  })

  it('on a fresh host, files the killed run created do not stay live after a later failure', async () => {
    await killedAfterWriting({})
    writeFileSync(ctl('fail-t'), 'DisableForwarding yes')
    const result = await apply()

    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    for (const path of MANAGED) expect(existsSync(at(path))).toBe(false)
    foreignUntouched()
  })

  it('a later run that succeeds restores, validates and reloads the earlier config, then applies its own', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    await killedAfterWriting({caPublicKey: CA_KEY})
    rmSync(logPath())
    const result = await apply({caPublicKey: CA_KEY})

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${CA_KEY}\n`)
    expect(existsSync(at(PENDING_PATH))).toBe(false)
    expect(existsSync(at(`${CA_PUBLIC_KEY_PATH}.previous`))).toBe(false)
    // One reload for the recovered config, one for the new one, each after an `sshd -t`.
    const log = calls()
    expect(log.filter(line => line.startsWith('systemctl reload'))).toHaveLength(2)
    expect(log.indexOf('sshd -t')).toBeLessThan(log.findIndex(line => line.startsWith('systemctl reload')))
    expect(log.filter(line => line === 'sshd -t').length).toBeGreaterThanOrEqual(2)
  })

  it('stops with the marker kept when the recovered config does not validate', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    await killedAfterWriting({caPublicKey: CA_KEY})
    rmSync(logPath())
    writeFileSync(ctl('fail-t'), 'TrustedUserCAKeys')
    const result = await apply({caPublicKey: CA_KEY})

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(existsSync(at(PENDING_PATH))).toBe(true)
    expect(calls().some(line => line.startsWith('systemctl reload'))).toBe(false)
  })
})

/** An earlier install, so the next change has .previous copies to remove. */
async function installThenChange(): Promise<Record<string, string | null>> {
  await apply({caPublicKey: OLD_CA_KEY})
  return snapshotManaged()
}

describe('renderCaTrustScript: nothing after a successful reload can roll back', () => {
  const liveAfterChange = (): void => {
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${CA_KEY}\n`)
    expect(read(CA_TRUST_DROPIN_PATH)).toBe(renderSshdDropIn())
    expect(existsSync(at(`${CA_PUBLIC_KEY_PATH}.rejected`))).toBe(false)
    expect(existsSync(at(`${CA_TRUST_DROPIN_PATH}.rejected`))).toBe(false)
  }

  it('a .previous removal that fails after the reload keeps every live file and reports success', async () => {
    await installThenChange()
    writeFileSync(ctl('fail-rm'), '')
    const result = await apply({caPublicKey: CA_KEY})
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(result.stdout).not.toContain('INFRA_INSTALL_FAILED')
    liveAfterChange()
    // Reloaded once, and the run did not restore anything.
    expect(calls().filter(line => line.startsWith('systemctl reload'))).toHaveLength(2)
    expect(existsSync(at(PENDING_PATH))).toBe(false)
  })

  it('a pending-marker removal that fails after the reload is not a failure either', async () => {
    await installThenChange()
    writeFileSync(ctl('fail-rm-pending'), '')
    const result = await apply({caPublicKey: CA_KEY})
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    liveAfterChange()
    // The marker stays, so the next run reloads again. That is harmless.
    expect(existsSync(at(PENDING_PATH))).toBe(true)
    rmSync(ctl('fail-rm-pending'))
    const next = await apply({caPublicKey: CA_KEY})
    expect(next.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(existsSync(at(PENDING_PATH))).toBe(false)
  })

  it('TERM that arrives while the reload runs does not roll back the config sshd just loaded', async () => {
    await installThenChange()
    writeFileSync(ctl('term-in-reload'), '')
    const result = await apply({caPublicKey: CA_KEY})
    liveAfterChange()
    expect(result.stdout).not.toContain('INFRA_INSTALL_FAILED')
    expect(existsSync(at(`${PRINCIPALS_DIR}/root.rejected`))).toBe(false)
    expect(existsSync(at(`${SUDOERS_PATH}.rejected`))).toBe(false)
  })

  it('TERM that arrives after the reload, during cleanup, leaves the live config intact', async () => {
    await installThenChange()
    writeFileSync(ctl('term-in-rm'), '')
    const result = await apply({caPublicKey: CA_KEY})
    liveAfterChange()
    expect(result.stdout).not.toContain('INFRA_INSTALL_FAILED')
    expect(readdirSync(sandbox.tmp)).toEqual([])
  })

  it('the pre-commit failures still roll back (sshd -t, then a reload failure)', async () => {
    const earlier = await installThenChange()
    writeFileSync(ctl('fail-t'), 'DisableForwarding yes')
    await apply({caPublicKey: CA_KEY, loginUser: 'ubuntu'})
    expect(snapshotManaged()).toEqual(earlier)
    rmSync(ctl('fail-t'))
    writeFileSync(ctl('fail-reload'), '')
    await apply({caPublicKey: CA_KEY})
    expect(snapshotManaged()).toEqual(earlier)
  })
})

describe('renderCaTrustScript: owner and mode are part of "the same"', () => {
  it('repairs a status script with the right content and the wrong mode, and counts it as a change', async () => {
    await apply()
    chmodSync(at(STATUS_SCRIPT_PATH), 0o666)
    rmSync(logPath())
    const result = await apply()
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(statSync(at(STATUS_SCRIPT_PATH)).mode & 0o777).toBe(0o755)
    // Not an sshd-facing file, so no reload, and a third run is quiet.
    expect(calls().some(line => line.startsWith('systemctl'))).toBe(false)
    expect((await apply()).stdout).toContain('INFRA_CA_TRUST_UNCHANGED')
  })

  it('repairs the sudoers rule and the CA key the same way', async () => {
    await apply()
    chmodSync(at(SUDOERS_PATH), 0o666)
    chmodSync(at(CA_PUBLIC_KEY_PATH), 0o600)
    const result = await apply()
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    expect(statSync(at(SUDOERS_PATH)).mode & 0o777).toBe(0o440)
    expect(statSync(at(CA_PUBLIC_KEY_PATH)).mode & 0o777).toBe(0o644)
  })

  it('repairs the owner: a file owned by someone else is chowned back even when its content matches', async () => {
    await apply()
    rmSync(logPath())
    // The expected owner changes, as if the files had been left with a different one.
    const result = await apply({owner: 'root:wheel'})
    expect(result.stdout).toContain('INFRA_CA_TRUST_APPLIED')
    const chowns = calls().filter(line => line.startsWith('chown'))
    expect(chowns).toContain(`chown root:wheel ${at(STATUS_SCRIPT_PATH)}`)
    expect(chowns).toContain(`chown root:wheel ${at(SUDOERS_PATH)}`)
  })

  it('a repair that is rolled back is rolled back with the rest, and the metadata comes back too', async () => {
    await apply()
    chmodSync(at(CA_PUBLIC_KEY_PATH), 0o600)
    writeFileSync(ctl('fail-t'), 'DisableForwarding yes')
    // Make the drop-in differ so the gate runs and fails.
    writeFileSync(at(CA_TRUST_DROPIN_PATH), '# earlier\n')
    const result = await apply()
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(statSync(at(CA_PUBLIC_KEY_PATH)).mode & 0o777).toBe(0o600)
  })
})

describe('renderCaTrustScript: refusals that change nothing', () => {
  it('a sudoers rule visudo rejects installs nothing at all', async () => {
    writeFileSync(ctl('fail-visudo'), '')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SUDOERS_INVALID')
    for (const path of [CA_PUBLIC_KEY_PATH, CA_TRUST_DROPIN_PATH, STATUS_SCRIPT_PATH, SUDOERS_PATH]) {
      expect(existsSync(at(path))).toBe(false)
    }
    expect(calls().some(line => line.startsWith('useradd'))).toBe(false)
    expect(calls().some(line => line.startsWith('systemctl'))).toBe(false)
  })

  it('a host whose sshd_config does not include the drop-in directory is left alone', async () => {
    put(sandbox.root, 'etc/ssh/sshd_config', 'PermitRootLogin yes\n')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_NO_INCLUDE')
    expect(existsSync(at(CA_TRUST_DROPIN_PATH))).toBe(false)
    expect(existsSync(at(STATUS_SCRIPT_PATH))).toBe(false)
    expect(read('/etc/ssh/sshd_config')).toBe('PermitRootLogin yes\n')
  })

  it('an existing infra-status account that is not the one this script makes is never reused', async () => {
    writeFileSync(ctl('passwd'), 'infra-status:x:1001:1001::/home/infra-status:/bin/bash\n')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_ACCOUNT_CONFLICT')
    expect(existsSync(at(CA_TRUST_DROPIN_PATH))).toBe(false)
    expect(calls().some(line => line.startsWith('usermod'))).toBe(false)
  })
})

describe('renderCaTrustScript: it only touches what it owns', () => {
  it('deletes, moves and copies only its own files, its backups and its temp directory', () => {
    const script = renderCaTrustScript({caPublicKey: CA_KEY, hostType: 'umami'})
    const lines = script.split('\n').filter(line => /\b(?:rm|mv|chmod|cp)\b/.test(line) && !line.trim().startsWith('#'))
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      // Every target is a variable the script defines (`$f`, `$tmp`, `$dropin` ...) or a `.previous` / `.rejected` copy.
      expect(line).toMatch(/\$tmp|\$f|"\$1|"\$2|\.previous|\.rejected|\$dst|\$pending/)
      expect(line).not.toMatch(/\s\/(etc|usr|root|home|var|opt)\b/)
    }
  })
})
