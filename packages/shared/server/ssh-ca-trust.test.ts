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

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  CA_PUBLIC_KEY_PATH,
  CA_TRUST_DROPIN_PATH,
  interpretCaTrustResult,
  OPERATOR_PRINCIPAL,
  PRINCIPALS_DIR,
  renderCaTrustScript,
  renderSshdDropIn,
  SUDOERS_PATH,
} from './ssh-ca-trust'
import {STATUS_SCRIPT_PATH, STATUS_USER} from './status-script'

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
  // settings for the status account unless `fail-T` exists.
  sshd: `#!/bin/sh
echo "sshd $*" >> "$SANDBOX_LOG"
case "$1" in
  -t)
    if [ -e "$SANDBOX_CTL/fail-t" ] && grep -q TrustedUserCAKeys "$SANDBOX_ROOT/etc/ssh/sshd_config.d/00-infra-ca-trust.conf"; then exit 1; fi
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
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/fail-reload" ]; then exit 1; fi
exit 0
`,
  visudo: `#!/bin/sh
echo "visudo $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/fail-visudo" ]; then exit 1; fi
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

async function apply(options: Partial<Parameters<typeof renderCaTrustScript>[0]> = {}): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  const script = renderCaTrustScript({
    caPublicKey: CA_KEY,
    hostType: 'umami',
    prefix: sandbox.root,
    ...options,
  })
  const child = Bun.spawn(['sh', '-s'], {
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
    expect(calls().filter(line => line.startsWith('chown'))).toContain(`chown root:root ${at(STATUS_SCRIPT_PATH)}`)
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

  it('on a host with an earlier config: restores it byte for byte and keeps the rejected one', async () => {
    await apply({caPublicKey: OLD_CA_KEY})
    const earlier = {
      ca: digest(CA_PUBLIC_KEY_PATH),
      dropin: digest(CA_TRUST_DROPIN_PATH),
      principal: digest(`${PRINCIPALS_DIR}/root`),
    }
    writeFileSync(ctl('fail-t'), '')
    // Make the second run change the drop-in as well as the CA key, so the gate has a drop-in to roll back.
    const script = renderCaTrustScript({
      caPublicKey: CA_KEY,
      hostType: 'umami',
      prefix: sandbox.root,
      loginUser: 'ubuntu',
    })
    expect(script).toContain('ubuntu')
    const result = await apply({caPublicKey: CA_KEY, loginUser: 'ubuntu'})

    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_INVALID')
    expect(digest(CA_PUBLIC_KEY_PATH)).toBe(earlier.ca)
    expect(digest(CA_TRUST_DROPIN_PATH)).toBe(earlier.dropin)
    expect(digest(`${PRINCIPALS_DIR}/root`)).toBe(earlier.principal)
    expect(existsSync(at(`${PRINCIPALS_DIR}/ubuntu`))).toBe(false)
    expect(read(CA_PUBLIC_KEY_PATH)).toBe(`${OLD_CA_KEY}\n`)
    expect(read(`${CA_PUBLIC_KEY_PATH}.rejected`)).toBe(`${CA_KEY}\n`)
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

  it('does not roll back a valid config when only the reload fails, and says so', async () => {
    writeFileSync(ctl('fail-reload'), '')
    const result = await apply()
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('INFRA_SSHD_RELOAD_FAILED')
    expect(read(CA_TRUST_DROPIN_PATH)).toBe(renderSshdDropIn())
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
      expect(line).toMatch(/\$tmp|\$f|"\$1|"\$2|\.previous|\.rejected|\$dst/)
      expect(line).not.toMatch(/\s\/(etc|usr|root|home|var|opt)\b/)
    }
  })
})
