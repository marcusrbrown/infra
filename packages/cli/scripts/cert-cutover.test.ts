import type {SshAccess, SshAccessOutcome} from '../src/lib/ssh-identity'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout} from 'bun:test'

import {
  checkExpired,
  checkLogins,
  checkStaticRefused,
  defaultHold,
  installTrust,
  interpretRetire,
  listKeys,
  main,
  parseApp,
  parseKeep,
  parseKeysList,
  parseLogins,
  planCertLoginProof,
  planOperatorLogin,
  remoteScript,
  renderAppendKeyScript,
  renderHoldLockScript,
  renderKeysListScript,
  renderLoginsScript,
  renderRetireScript,
  resolveHost,
  retireKeys,
  rotateDeployKey,
  secretNameFor,
  verifyHost,
  type CutoverDeps,
  type Exec,
  type HeldLock,
  type OpenRequest,
} from './cert-cutover'
import {parseArgs} from './verify-cert-ssh'

setDefaultTimeout(30_000)

const LOCK_FILE = '.infra-authorized-keys.lock'
const TEST_FINGERPRINT = `SHA256:${'T'.repeat(43)}`
const CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl vault-ssh-ca'

// ─── Real keys and a real shell ───────────────────────────────────────────────

let sandbox = ''

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'cutover-'))
})
afterEach(() => {
  rmSync(sandbox, {recursive: true, force: true})
})

async function spawn(argv: string[], stdin = '', env: Record<string, string> = {}) {
  const child = Bun.spawn(argv, {
    stdin: new TextEncoder().encode(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: {PATH: process.env.PATH ?? '/usr/bin:/bin', ...env},
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {exitCode, stdout, stderr}
}

interface TestKey {
  line: string
  fingerprint: string
}

async function makeKey(name: string, comment = name): Promise<TestKey> {
  const path = join(sandbox, `key-${name}`)
  await spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', path])
  const line = readFileSync(`${path}.pub`, 'utf8').trim()
  const printed = await spawn(['ssh-keygen', '-lf', `${path}.pub`])
  return {line, fingerprint: printed.stdout.split(/\s+/)[1] ?? ''}
}

// `flock` is not on every dev machine (macOS has none), so a stub stands in, and a `ssh-keygen` wrapper lets a test change
// authorized_keys while a script is reading it. `lock-busy` in the control directory makes `flock -n` fail; `append-once`
// holds text the wrapper adds to authorized_keys on its first call.
function stubBin(): {bin: string; ctl: string} {
  const bin = join(sandbox, 'bin')
  const ctl = join(sandbox, 'ctl')
  mkdirSync(bin, {recursive: true})
  mkdirSync(ctl, {recursive: true})
  writeFileSync(
    join(bin, 'flock'),
    [
      '#!/bin/sh',
      `echo "flock $*" >> "${ctl}/log"`,
      `if [ "$1" = -n ] && [ -e "${ctl}/lock-busy" ]; then exit 1; fi`,
      // A mkdir lock whose holder is the calling shell, taken over once that process is gone, as the kernel frees a
      // flock when its holder dies.
      `lock="${ctl}/lockdir"`,
      'if mkdir "$lock" 2>/dev/null; then echo "$PPID" > "$lock/pid"; exit 0; fi',
      'holder=$(cat "$lock/pid" 2>/dev/null || true)',
      'if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$lock"; mkdir "$lock" && echo "$PPID" > "$lock/pid" && exit 0; fi',
      'exit 1',
      '',
    ].join('\n'),
    {mode: 0o755},
  )
  writeFileSync(
    join(bin, 'ssh-keygen'),
    `#!/bin/sh\nif [ -e "${ctl}/append-once" ]; then cat "${ctl}/append-once" >> "$HOME/.ssh/authorized_keys"; rm "${ctl}/append-once"; fi\nexec "${Bun.which('ssh-keygen')}" "$@"\n`,
    {mode: 0o755},
  )
  return {bin, ctl}
}

/** Runs a script the way the remote shell would: `sh -c '<script>'`, with HOME at the sandbox. */
async function runRemote(script: string, stdin = '', options: {realFlock?: boolean} = {}) {
  const {bin} = stubBin()
  const path =
    options.realFlock === true ? (process.env.PATH ?? '/usr/bin:/bin') : `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`
  return spawn(['sh', '-c', remoteScript(script)], stdin, {HOME: sandbox, TMPDIR: sandbox, PATH: path})
}

function authorizedKeys(content: string): string {
  mkdirSync(join(sandbox, '.ssh'), {recursive: true, mode: 0o700})
  const path = join(sandbox, '.ssh', 'authorized_keys')
  writeFileSync(path, content, {mode: 0o600})
  return path
}

// ─── Arguments and hosts ──────────────────────────────────────────────────────

describe('apps, hosts and names', () => {
  it('takes an app from the known list only', () => {
    expect(parseApp('vpn')).toBe('vpn')
    expect(() => parseApp('keeweb')).toThrow('--app must be one of')
    expect(() => parseApp(undefined)).toThrow('--app must be one of')
  })

  it('resolves a host from --host, then the app variable, and defaults the vault to its public name', () => {
    expect(resolveHost('umami', 'h.example.test', {UMAMI_DOMAIN: 'x.example.test'})).toBe('h.example.test')
    expect(resolveHost('umami', undefined, {UMAMI_DOMAIN: 'x.example.test'})).toBe('x.example.test')
    expect(resolveHost('vpn', undefined, {VPN_HOST: '203.0.113.9'})).toBe('203.0.113.9')
    expect(resolveHost('vault', undefined, {})).toBe('vault.fro.bot')
    expect(() => resolveHost('umami', undefined, {})).toThrow('UMAMI_DOMAIN')
  })

  it('refuses a host that ssh could read as an option or a path', () => {
    for (const bad of ['-oProxyCommand=x', 'a b', 'h.example.test/x', 'h;rm']) {
      expect(() => resolveHost('umami', bad, {})).toThrow('Invalid host')
    }
  })

  it('names the Environment secret after the app, as the deploy workflow reads it', () => {
    expect(secretNameFor('gateway')).toBe('GATEWAY_SSH_KEY')
    expect(secretNameFor('vault')).toBe('VAULT_SSH_KEY')
    expect(secretNameFor('vpn')).toBe('VPN_SSH_KEY')
  })

  it('parses a keep set of SHA256 fingerprints, and refuses anything else', () => {
    const fp = `SHA256:${'A'.repeat(43)}`
    expect(parseKeep(`${fp},${fp}`)).toEqual([fp])
    expect(() => parseKeep(undefined)).toThrow('at least one')
    expect(() => parseKeep('MD5:aa:bb')).toThrow('SHA256')
    expect(() => parseKeep(`${fp},nope`)).toThrow('SHA256')
  })
})

// ─── The key scripts, in a real shell with real ssh-keygen ────────────────────

describe('the keys list script', () => {
  it('lists each key by fingerprint, skips comments and blanks, and ends with its sentinel', async () => {
    const [ci, kit] = [await makeKey('ci'), await makeKey('kit')]
    authorizedKeys(`# managed\n${ci.line}\n\n${kit.line}\n`)
    const result = await runRemote(renderKeysListScript())
    const listing = parseKeysList(result)
    expect(listing?.unreadable).toBe(0)
    expect(listing?.keys).toHaveLength(2)
    expect(listing?.keys.join('\n')).toContain(ci.fingerprint)
    expect(listing?.keys.join('\n')).toContain(kit.fingerprint)
  })

  it('counts a line it cannot read instead of skipping it', async () => {
    const ci = await makeKey('ci')
    authorizedKeys(`${ci.line}\nthis is not a key\n`)
    const listing = parseKeysList(await runRemote(renderKeysListScript()))
    expect(listing?.keys).toHaveLength(1)
    expect(listing?.unreadable).toBe(1)
  })

  it('reports a login with no authorized_keys file as an empty, complete listing', async () => {
    const listing = parseKeysList(await runRemote(renderKeysListScript()))
    expect(listing).toEqual({keys: [], unreadable: 0})
  })

  it('is not a listing without exit 0 and the final sentinel', () => {
    expect(parseKeysList({exitCode: 0, stdout: 'INFRA_KEY 256 SHA256:x a (ED25519)\n'})).toBeUndefined()
    expect(parseKeysList({exitCode: 255, stdout: 'INFRA_KEYS_DONE\n'})).toBeUndefined()
  })
})

describe('the keys retire script', () => {
  const path = (): string => join(sandbox, '.ssh', 'authorized_keys')

  it('keeps exactly the named keys, drops the rest, and keeps the old file beside it', async () => {
    const [ci, kit, doKey, laptop] = [
      await makeKey('ci'),
      await makeKey('kit'),
      await makeKey('do'),
      await makeKey('laptop'),
    ]
    const original = `# comment\n${doKey.line}\n${ci.line}\n${laptop.line}\n${kit.line}\n`
    authorizedKeys(original)
    const result = await runRemote(renderRetireScript(), `${ci.fingerprint}\n${kit.fingerprint}\n`)
    const outcome = interpretRetire(result)
    expect(outcome.ok).toBe(true)
    expect(outcome.ok && outcome.dropped.sort()).toEqual([doKey.fingerprint, laptop.fingerprint].sort())
    expect(readFileSync(path(), 'utf8')).toBe(`# comment\n${ci.line}\n${kit.line}\n`)
    expect(statSync(path()).mode & 0o777).toBe(0o600)
    const backups = readdirSync(join(sandbox, '.ssh')).filter(name => name.startsWith('authorized_keys.retired-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(sandbox, '.ssh', backups[0] ?? ''), 'utf8')).toBe(original)
    expect(readdirSync(join(sandbox, '.ssh')).filter(name => name.includes('.new'))).toEqual([])
  })

  it('refuses when a key to keep is not in the file, and writes nothing', async () => {
    const [ci, stale] = [await makeKey('ci'), await makeKey('stale')]
    const other = await makeKey('other')
    const original = `${ci.line}\n${stale.line}\n`
    authorizedKeys(original)
    const outcome = interpretRetire(await runRemote(renderRetireScript(), `${ci.fingerprint}\n${other.fingerprint}\n`))
    expect(outcome.ok).toBe(false)
    expect(!outcome.ok && outcome.reason).toContain(other.fingerprint)
    expect(readFileSync(path(), 'utf8')).toBe(original)
    expect(readdirSync(join(sandbox, '.ssh')).filter(name => name !== LOCK_FILE)).toEqual(['authorized_keys'])
  })

  it('refuses an empty keep set, so it can never remove every key', async () => {
    const ci = await makeKey('ci')
    authorizedKeys(`${ci.line}\n`)
    const outcome = interpretRetire(await runRemote(renderRetireScript(), ''))
    expect(outcome.ok).toBe(false)
    expect(!outcome.ok && outcome.reason).toContain('keep set is empty')
    expect(readFileSync(path(), 'utf8')).toBe(`${ci.line}\n`)
  })

  it('refuses a keep value that is not a SHA256 fingerprint', async () => {
    const ci = await makeKey('ci')
    authorizedKeys(`${ci.line}\n`)
    const outcome = interpretRetire(await runRemote(renderRetireScript(), 'ssh-ed25519 AAAA\n'))
    expect(outcome.ok).toBe(false)
    expect(readFileSync(path(), 'utf8')).toBe(`${ci.line}\n`)
  })

  it('refuses a line it cannot read rather than guess, and writes nothing', async () => {
    const ci = await makeKey('ci')
    const original = `${ci.line}\nsomething odd that is not a key\n`
    authorizedKeys(original)
    const outcome = interpretRetire(await runRemote(renderRetireScript(), `${ci.fingerprint}\n`))
    expect(outcome.ok).toBe(false)
    expect(!outcome.ok && outcome.reason).toContain('could not be read')
    expect(readFileSync(path(), 'utf8')).toBe(original)
  })

  it('refuses when there is no authorized_keys file', async () => {
    const outcome = interpretRetire(await runRemote(renderRetireScript(), `SHA256:${'A'.repeat(43)}\n`))
    expect(outcome.ok).toBe(false)
  })

  it('does not report success without its final sentinel, or with the wrong exit', () => {
    expect(interpretRetire({exitCode: 0, stdout: 'INFRA_RETIRE_BACKUP /x\n'}).ok).toBe(false)
    expect(interpretRetire({exitCode: 255, stdout: 'INFRA_RETIRE_BACKUP /x\nINFRA_RETIRE_DONE\n'}).ok).toBe(false)
    expect(interpretRetire({exitCode: 0, stdout: 'INFRA_RETIRE_DONE\n'}).ok).toBe(false)
  })

  it('never passes a fingerprint through the script text', () => {
    expect(renderRetireScript()).not.toMatch(/SHA256:[A-Za-z0-9+/]{43}/)
  })
})

describe('the authorized_keys lock', () => {
  const path = (): string => join(sandbox, '.ssh', 'authorized_keys')
  const log = (): string =>
    existsSync(join(sandbox, 'ctl', 'log')) ? readFileSync(join(sandbox, 'ctl', 'log'), 'utf8') : ''

  it('retire and the key append both take one flock -n on the same lock file, beside authorized_keys', async () => {
    const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
    authorizedKeys(`${ci.line}\n`)
    await runRemote(renderAppendKeyScript(), `${fresh.line}\n`)
    await runRemote(renderRetireScript(), `${ci.fingerprint}\n${fresh.fingerprint}\n`)
    expect(log().match(/^flock -n 9$/gm)).toHaveLength(2)
    expect(existsSync(join(sandbox, '.ssh', LOCK_FILE))).toBe(true)
    expect(renderRetireScript()).toContain(`$d/${LOCK_FILE}`)
    expect(renderAppendKeyScript()).toContain(`$d/${LOCK_FILE}`)
  })

  it('a busy lock stops retire with a sentinel and a message, and nothing changes', async () => {
    const ci = await makeKey('ci')
    const original = `${ci.line}\n${(await makeKey('old')).line}\n`
    authorizedKeys(original)
    stubBin()
    writeFileSync(join(sandbox, 'ctl', 'lock-busy'), '')
    const result = await runRemote(renderRetireScript(), `${ci.fingerprint}\n`)
    expect(result.exitCode).toBe(75)
    expect(result.stdout.trim()).toBe('INFRA_KEYS_LOCK_BUSY')
    const outcome = interpretRetire(result)
    expect(outcome.ok).toBe(false)
    expect(!outcome.ok && outcome.reason).toContain('another change')
    expect(readFileSync(path(), 'utf8')).toBe(original)
    expect(readdirSync(join(sandbox, '.ssh')).filter(name => name.startsWith('authorized_keys.'))).toEqual([])
  })

  it('a busy lock stops the key append with a sentinel', async () => {
    const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
    authorizedKeys(`${ci.line}\n`)
    stubBin()
    writeFileSync(join(sandbox, 'ctl', 'lock-busy'), '')
    const result = await runRemote(renderAppendKeyScript(), `${fresh.line}\n`)
    expect(result.exitCode).toBe(75)
    expect(result.stdout.trim()).toBe('INFRA_KEYS_LOCK_BUSY')
    expect(readFileSync(path(), 'utf8')).toBe(`${ci.line}\n`)
  })

  it('retire refuses when authorized_keys changed between its snapshot and its move, and writes nothing', async () => {
    const [ci, old, late] = [await makeKey('ci'), await makeKey('old'), await makeKey('late')]
    authorizedKeys(`${ci.line}\n${old.line}\n`)
    stubBin()
    writeFileSync(join(sandbox, 'ctl', 'append-once'), `${late.line}\n`)
    const outcome = interpretRetire(await runRemote(renderRetireScript(), `${ci.fingerprint}\n`))
    expect(outcome.ok).toBe(false)
    expect(!outcome.ok && outcome.reason).toContain('changed while')
    // The late key is still there: retire did not overwrite it, and left no backup.
    expect(readFileSync(path(), 'utf8')).toBe(`${ci.line}\n${old.line}\n${late.line}\n`)
    expect(readdirSync(join(sandbox, '.ssh')).filter(name => name.startsWith('authorized_keys.'))).toEqual([])
  })

  it('retire is refused while a rotation holds the lock, and runs once the hold ends', async () => {
    const [ci, old] = [await makeKey('ci'), await makeKey('old')]
    const original = `${ci.line}\n${old.line}\n`
    authorizedKeys(original)
    const {bin} = stubBin()
    const holder = Bun.spawn(['sh', '-c', remoteScript(renderHoldLockScript())], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      env: {HOME: sandbox, TMPDIR: sandbox, PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`},
    })
    try {
      const reader = holder.stdout.getReader()
      const first = new TextDecoder().decode((await reader.read()).value)
      expect(first.trim()).toBe('INFRA_KEYS_LOCKED')

      const refused = await runRemote(renderRetireScript(), `${ci.fingerprint}\n`)
      expect(refused.exitCode).toBe(75)
      expect(refused.stdout.trim()).toBe('INFRA_KEYS_LOCK_BUSY')
      expect(readFileSync(path(), 'utf8')).toBe(original)

      // A second rotation is refused too, and the append that the holder's own rotation runs is not.
      const second = await runRemote(renderHoldLockScript())
      expect(second.stdout.trim()).toBe('INFRA_KEYS_LOCK_BUSY')
      const fresh = await makeKey('fresh')
      const appended = await runRemote(renderAppendKeyScript(undefined, {lockHeld: true}), `${fresh.line}\n`)
      expect(appended.stdout.trim()).toBe('INFRA_DEPLOYKEY_ADDED')

      // Closing the session's stdin, as a finished or a crashed rotation does, frees the lock.
      await holder.stdin.end()
      await holder.exited
      const done = interpretRetire(await runRemote(renderRetireScript(), `${ci.fingerprint}\n${fresh.fingerprint}\n`))
      expect(done.ok).toBe(true)
    } finally {
      holder.kill()
    }
  })

  it('the held session says nothing but its sentinel, and writes nothing under the lock but the lock file', async () => {
    const ci = await makeKey('ci')
    authorizedKeys(`${ci.line}\n`)
    const {bin} = stubBin()
    const holder = Bun.spawn(['sh', '-c', remoteScript(renderHoldLockScript())], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {HOME: sandbox, TMPDIR: sandbox, PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`},
    })
    await holder.stdin.end()
    expect((await new Response(holder.stdout).text()).trim()).toBe('INFRA_KEYS_LOCKED')
    expect(await holder.exited).toBe(0)
    expect(readFileSync(path(), 'utf8')).toBe(`${ci.line}\n`)
    expect(readdirSync(join(sandbox, '.ssh')).sort()).toEqual([LOCK_FILE, 'authorized_keys'])
  })

  it('the key append takes no lock of its own when its caller holds it', () => {
    expect(renderAppendKeyScript(undefined, {lockHeld: true})).not.toContain('flock')
    expect(renderAppendKeyScript()).toContain('flock -n 9')
  })

  it('fails closed when it cannot hash the file or lock it: no flock means no change', () => {
    expect(renderRetireScript()).toContain('command -v flock')
    expect(renderAppendKeyScript()).toContain('command -v flock')
    expect(interpretRetire({exitCode: 1, stdout: 'INFRA_KEYS_NO_FLOCK\n'}).ok).toBe(false)
  })

  it.skipIf(Bun.which('flock') === null)(
    'with the real flock, a second run while the first holds the lock gets the sentinel',
    async () => {
      const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
      authorizedKeys(`${ci.line}\n`)
      const lock = join(sandbox, '.ssh', LOCK_FILE)
      const holder = Bun.spawn(['flock', '-n', lock, 'sleep', '5'], {stdout: 'ignore', stderr: 'ignore'})
      await Bun.sleep(300)
      try {
        const result = await runRemote(renderAppendKeyScript(), `${fresh.line}\n`, {realFlock: true})
        expect(result.stdout.trim()).toBe('INFRA_KEYS_LOCK_BUSY')
        expect(readFileSync(path(), 'utf8')).toBe(`${ci.line}\n`)
      } finally {
        holder.kill()
      }
    },
  )
})

describe('the append-key script', () => {
  it('adds the public key beside the old one and leaves the old lines as they were', async () => {
    const [old, fresh] = [await makeKey('old'), await makeKey('fresh')]
    const path = authorizedKeys(`${old.line}`)
    const result = await runRemote(renderAppendKeyScript(), `${fresh.line}\n`)
    expect(result.stdout.trim()).toBe('INFRA_DEPLOYKEY_ADDED')
    expect(readFileSync(path, 'utf8')).toBe(`${old.line}\n${fresh.line}\n`)
  })

  it('is idempotent', async () => {
    const fresh = await makeKey('fresh')
    const path = authorizedKeys(`${fresh.line}\n`)
    const result = await runRemote(renderAppendKeyScript(), `${fresh.line}\n`)
    expect(result.stdout.trim()).toBe('INFRA_DEPLOYKEY_PRESENT')
    expect(readFileSync(path, 'utf8')).toBe(`${fresh.line}\n`)
  })

  it('creates the file and directory with private modes when there are none', async () => {
    const fresh = await makeKey('fresh')
    const result = await runRemote(renderAppendKeyScript(), `${fresh.line}\n`)
    expect(result.stdout.trim()).toBe('INFRA_DEPLOYKEY_ADDED')
    expect(statSync(join(sandbox, '.ssh')).mode & 0o777).toBe(0o700)
    expect(statSync(join(sandbox, '.ssh', 'authorized_keys')).mode & 0o777).toBe(0o600)
  })

  it.each([
    [
      'an option-bearing line',
      'command="id" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x',
    ],
    ['another key type', 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7vbqajDhA0wcRqmcD0r3KqWmfwv1gW0sQ3g'],
    ['nothing', ''],
  ])('refuses %s, and changes nothing', async (_name, key) => {
    const old = await makeKey('old')
    const path = authorizedKeys(`${old.line}\n`)
    const result = await runRemote(renderAppendKeyScript(), `${key}\n`)
    expect(result.exitCode).toBe(1)
    expect(result.stdout.trim()).toBe('INFRA_DEPLOYKEY_BAD_KEY')
    expect(readFileSync(path, 'utf8')).toBe(`${old.line}\n`)
  })

  it('refuses an unsafe path in any script', () => {
    expect(() => renderKeysListScript('/tmp/x; rm -rf /')).toThrow('Unsafe')
    expect(() => renderRetireScript('$HOME/../x')).toThrow('Unsafe')
    expect(() => renderAppendKeyScript('a b')).toThrow('Unsafe')
  })
})

// ─── Sessions ─────────────────────────────────────────────────────────────────

interface Recorded {
  argv: string[]
  stdin: string | undefined
  env: Record<string, string>
}

const cleanups = {count: 0}

function certificateAccess(directory: string, user = 'root'): SshAccess {
  return {
    mode: 'certificate',
    user,
    args: [
      '-F',
      '/dev/null',
      '-i',
      join(directory, 'id'),
      '-o',
      `CertificateFile=${join(directory, 'id-cert.pub')}`,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
    ],
    identityArgs: [],
    env: {PATH: '/usr/bin:/bin', HOME: '/tmp'},
    directory,
    cleanup: () => {
      cleanups.count += 1
    },
  }
}

function staticAccess(user = 'root'): SshAccess {
  return {
    mode: 'static',
    user,
    args: [],
    identityArgs: [],
    env: {PATH: '/usr/bin:/bin', HOME: '/tmp', SSH_AUTH_SOCK: '/x/agent'},
    cleanup: () => undefined,
  }
}

function harness(
  options: {
    mode?: 'certificate' | 'static'
    user?: string
    answers?: (argv: string[], stdin: string | undefined) => {exitCode: number; stdout?: string; stderr?: string}
    fetch?: CutoverDeps['fetch']
    /** What the first line of the held lock session says. Default: it took the lock. */
    holdAck?: string
    holdNeverAcks?: boolean
  } = {},
) {
  const calls: Recorded[] = []
  const opens: OpenRequest[] = []
  const sleeps: number[] = []
  const printed: string[] = []
  const events: string[] = []
  const holds: {argv: string[]}[] = []
  cleanups.count = 0
  const exec: Exec = async (argv, request) => {
    calls.push({argv, stdin: request.stdin, env: request.env})
    events.push(`exec:${argv[0]}`)
    if (argv[0] === 'ssh-keygen') return spawn(argv, request.stdin ?? '')
    const answer = options.answers?.(argv, request.stdin) ?? {exitCode: 0, stdout: ''}
    return {exitCode: answer.exitCode, stdout: answer.stdout ?? '', stderr: answer.stderr ?? ''}
  }
  const deps: CutoverDeps = {
    env: {PATH: '/usr/bin:/bin', HOME: '/tmp'},
    exec,
    open: async request => {
      opens.push(request)
      const access =
        (options.mode ?? 'certificate') === 'certificate'
          ? certificateAccess(join(sandbox, 'cert'), options.user)
          : staticAccess(options.user)
      return {ok: true, access} satisfies SshAccessOutcome
    },
    pinArgs: () => ['-o', 'UserKnownHostsFile=/repo/known_hosts'],
    knownHostsFile: () => '/repo/known_hosts',
    fetch: options.fetch ?? (async () => new Response(CA_KEY)),
    sleep: async ms => {
      sleeps.push(ms)
    },
    tempRoot: sandbox,
    fingerprint: async () => TEST_FINGERPRINT,
    holdAckTimeoutMs: 50,
    hold: argv => {
      holds.push({argv})
      events.push('hold:start')
      return {
        acknowledged:
          options.holdNeverAcks === true
            ? new Promise<string>(() => undefined)
            : Promise.resolve(options.holdAck ?? 'INFRA_KEYS_LOCKED'),
        release: async () => {
          events.push('hold:release')
        },
      } satisfies HeldLock
    },
    print: line => printed.push(line),
  }
  return {calls, opens, sleeps, printed, events, holds, deps, print: (line: string) => printed.push(line)}
}

describe('install-trust', () => {
  it('runs the trust script twice over the host access, and passes when the second run changes nothing', async () => {
    const answers = ['INFRA_CA_TRUST_APPLIED\n', 'INFRA_CA_TRUST_UNCHANGED\n']
    const h = harness({mode: 'static', answers: () => ({exitCode: 0, stdout: answers.shift() ?? ''})})
    expect(await installTrust('umami', 'h.example.test', h.deps, h.print)).toBe(true)
    expect(h.calls).toHaveLength(2)
    for (const call of h.calls) {
      expect(call.argv.at(-1)).toBe('sh -s')
      expect(call.argv.at(-2)).toBe('root@h.example.test')
      expect(call.argv).toContain('StrictHostKeyChecking=yes')
      expect(call.argv).toContain('UserKnownHostsFile=/repo/known_hosts')
      expect(call.argv).toContain('ControlMaster=no')
      expect(call.stdin).toContain('TrustedUserCAKeys')
      expect(call.stdin).not.toMatch(/authorized_keys/)
    }
    expect(h.printed.join('\n')).toContain('UNCHANGED')
  })

  it('fails when a second run still changes something', async () => {
    const h = harness({answers: () => ({exitCode: 0, stdout: 'INFRA_CA_TRUST_APPLIED\n'})})
    expect(await installTrust('umami', 'h.example.test', h.deps, h.print)).toBe(false)
    expect(h.printed.join('\n')).toContain('not stable')
  })

  it('uses the ubuntu login and sudo for the VPN box, with that login in the principals file', async () => {
    const answers = ['INFRA_CA_TRUST_APPLIED\n', 'INFRA_CA_TRUST_UNCHANGED\n']
    const h = harness({user: 'ubuntu', mode: 'static', answers: () => ({exitCode: 0, stdout: answers.shift() ?? ''})})
    await installTrust('vpn', '203.0.113.9', h.deps, h.print)
    expect(h.calls[0]?.argv.at(-1)).toBe('sudo -n sh -s')
    expect(h.calls[0]?.argv.at(-2)).toBe('ubuntu@203.0.113.9')
    expect(h.calls[0]?.stdin).toContain('"$principals/ubuntu"')
  })

  it('changes nothing and says so when the store gives no key', async () => {
    const h = harness({fetch: async () => new Response('', {status: 503})})
    expect(await installTrust('umami', 'h.example.test', h.deps, h.print)).toBe(false)
    expect(h.calls).toHaveLength(0)
  })

  it('fails closed on a host that answers nothing recognisable', async () => {
    const h = harness({answers: () => ({exitCode: 255, stdout: ''})})
    await expect(installTrust('umami', 'h.example.test', h.deps, h.print)).rejects.toThrow('inconclusive')
  })
})

describe('--keep', () => {
  const [a, b, c] = ['A', 'B', 'C'].map(letter => `SHA256:${letter.repeat(43)}`) as [string, string, string]

  it('accumulates repeated --keep options, merged with comma lists', () => {
    expect(parseArgs(['keys-retire', '--keep', 'x', '--keep', 'y,z', '--app', 'umami']).options).toEqual({
      keep: 'x,y,z',
      app: 'umami',
    })
    // Any other option keeps its last value, as before.
    expect(parseArgs(['x', '--host', 'one', '--host', 'two']).options).toEqual({host: 'two'})
  })

  it('keeps every fingerprint given as repeated or mixed options, and prints the full set before it changes anything', async () => {
    const h = harness({
      answers: () => ({
        exitCode: 0,
        stdout: `INFRA_RETIRE_DROP SHA256:${'D'.repeat(43)}\nINFRA_RETIRE_BACKUP /root/.ssh/authorized_keys.retired-x\nINFRA_RETIRE_DONE\n`,
      }),
    })
    const argv = [
      'keys',
      'retire',
      '--app',
      'umami',
      '--host',
      'h.example.test',
      '--keep',
      a,
      '--keep',
      `${b},${c}`,
      '--keep',
      a,
    ]
    expect(await main(argv, h.deps, h.print)).toBe(true)
    expect(h.calls[0]?.stdin).toBe(`${a}\n${b}\n${c}\n`)
    const listed = h.printed.findIndex(line => line.includes('Keep set'))
    expect(listed).toBeGreaterThanOrEqual(0)
    for (const fingerprint of [a, b, c]) expect(h.printed.slice(0, listed + 3).join('\n')).toContain(fingerprint)
    // Printed before the host is touched: the first remote call comes after the line.
    expect(h.opens).toHaveLength(1)
  })

  it('prints the keep set before a refused retire too', async () => {
    const h = harness({answers: () => ({exitCode: 1, stdout: `INFRA_RETIRE_KEEP_MISSING ${b}\n`})})
    await main(
      ['keys', 'retire', '--app', 'umami', '--host', 'h.example.test', '--keep', a, '--keep', b],
      h.deps,
      h.print,
    )
    expect(h.printed[0]).toContain('Keep set')
  })
})

describe('keys list and keys retire', () => {
  it('lists over the host access with one fixed script', async () => {
    const h = harness({
      mode: 'static',
      answers: () => ({exitCode: 0, stdout: 'INFRA_KEY 256 SHA256:abc ci (ED25519)\nINFRA_KEYS_DONE\n'}),
    })
    expect(await listKeys('umami', 'h.example.test', h.deps, h.print)).toBe(true)
    expect(h.calls[0]?.argv.at(-1)).toBe(remoteScript(renderKeysListScript()))
    expect(h.printed.join('\n')).toContain('SHA256:abc')
  })

  it('does not call a partial listing a listing', async () => {
    const h = harness({answers: () => ({exitCode: 0, stdout: 'INFRA_KEY 256 SHA256:abc ci (ED25519)\n'})})
    expect(await listKeys('umami', 'h.example.test', h.deps, h.print)).toBe(false)
  })

  it('retire needs a certificate connection: a static one stops before any command', async () => {
    const h = harness({mode: 'static'})
    await expect(retireKeys('umami', 'h.example.test', [`SHA256:${'A'.repeat(43)}`], h.deps, h.print)).rejects.toThrow(
      'No certificate was signed',
    )
    expect(h.calls).toHaveLength(0)
    expect(h.opens[0]?.forceCertificate).toBe(true)
  })

  it('retire sends the keep list on stdin and the fixed script as the command', async () => {
    const keep = [`SHA256:${'A'.repeat(43)}`, `SHA256:${'B'.repeat(43)}`]
    const h = harness({
      answers: () => ({
        exitCode: 0,
        stdout: `INFRA_RETIRE_DROP SHA256:${'C'.repeat(43)}\nINFRA_RETIRE_BACKUP /root/.ssh/authorized_keys.retired-x\nINFRA_RETIRE_DONE\n`,
      }),
    })
    expect(await retireKeys('umami', 'h.example.test', keep, h.deps, h.print)).toBe(true)
    expect(h.calls[0]?.stdin).toBe(`${keep.join('\n')}\n`)
    expect(h.calls[0]?.argv.at(-1)).toBe(remoteScript(renderRetireScript()))
    expect(h.printed.join('\n')).toContain('removed')
  })

  it('retire reports a refusal and does not claim success', async () => {
    const h = harness({answers: () => ({exitCode: 1, stdout: `INFRA_RETIRE_KEEP_MISSING SHA256:${'A'.repeat(43)}\n`})})
    expect(await retireKeys('umami', 'h.example.test', [`SHA256:${'A'.repeat(43)}`], h.deps, h.print)).toBe(false)
    expect(h.printed.join('\n')).toContain('Nothing was changed')
  })
})

describe('the held session, with a real process', () => {
  const env = {PATH: process.env.PATH ?? '/usr/bin:/bin'}

  it('reads the first line, stays up until released, and ends when its stdin closes', async () => {
    const marker = join(sandbox, 'ended')
    const held = defaultHold(['sh', '-c', `echo INFRA_KEYS_LOCKED; cat > /dev/null; : > "${marker}"`], {env})
    expect(await held.acknowledged).toBe('INFRA_KEYS_LOCKED')
    await Bun.sleep(100)
    expect(existsSync(marker)).toBe(false)
    await held.release()
    expect(existsSync(marker)).toBe(true)
    await held.release()
  })

  it('reports an empty answer when the process ends without a line, and can still be released', async () => {
    const held = defaultHold(['sh', '-c', 'exit 3'], {env})
    expect(await held.acknowledged).toBe('')
    await held.release()
  })
})

describe('rotate-deploy-key', () => {
  const REPO = 'marcusrbrown/infra'

  const happyAnswers = (argv: string[], stdin: string | undefined) => {
    if (argv[0] === 'gh') return {exitCode: 0}
    return stdin === undefined
      ? {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_LOGIN_OK\n'}
      : {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_ADDED\n'}
  }
  const sequence = (events: string[]) => events.filter(event => event !== 'exec:ssh-keygen')

  it('stops with a clear message when another change holds the authorized_keys lock, and leaves the secret alone', async () => {
    const h = harness({mode: 'static', holdAck: 'INFRA_KEYS_LOCK_BUSY', answers: happyAnswers})
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(false)
    expect(h.calls.some(call => call.argv[0] === 'gh' || call.argv[0] === 'ssh')).toBe(false)
    expect(h.printed.join('\n')).toContain('another change to authorized_keys')
    expect(h.printed.join('\n')).toContain('run it again')
    expect(sequence(h.events)).toEqual(['hold:start', 'hold:release'])
  })

  it('holds the lock for the whole rotation: before the append, through the login proof and the secret, then releases', async () => {
    const h = harness({mode: 'static', answers: happyAnswers})
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(true)
    expect(sequence(h.events)).toEqual(['hold:start', 'exec:ssh', 'exec:ssh', 'exec:gh', 'hold:release'])
    // The held session runs the fixed hold script on the same session as the append, and sends nothing on stdin.
    expect(h.holds).toHaveLength(1)
    expect(h.holds[0]?.argv.at(-1)).toBe(remoteScript(renderHoldLockScript()))
    expect(h.holds[0]?.argv.at(-2)).toBe('root@h.example.test')
    expect(h.holds[0]?.argv).toContain('StrictHostKeyChecking=yes')
    // The append does not take the lock a second time: its caller holds it.
    expect(h.calls.find(call => call.argv[0] === 'ssh')?.argv.at(-1)).toBe(
      remoteScript(renderAppendKeyScript(undefined, {lockHeld: true})),
    )
  })

  it.each([
    [
      'the host does not confirm the new key',
      (_argv: string[], stdin: string | undefined) =>
        stdin === undefined ? {exitCode: 255} : {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_BAD_KEY\n'},
      ['hold:start', 'exec:ssh', 'hold:release'],
    ],
    [
      'the new key cannot log in',
      (_argv: string[], stdin: string | undefined) =>
        stdin === undefined ? {exitCode: 255} : {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_ADDED\n'},
      ['hold:start', 'exec:ssh', 'exec:ssh', 'hold:release'],
    ],
    [
      'gh fails',
      (argv: string[], stdin: string | undefined) => (argv[0] === 'gh' ? {exitCode: 1} : happyAnswers(argv, stdin)),
      ['hold:start', 'exec:ssh', 'exec:ssh', 'exec:gh', 'hold:release'],
    ],
  ])('releases the lock when %s', async (_name, answers, expected) => {
    const h = harness({mode: 'static', answers})
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(false)
    expect(sequence(h.events)).toEqual(expected)
  })

  it('releases the lock when a step throws', async () => {
    const h = harness({
      mode: 'static',
      answers: () => {
        throw new Error('ssh could not start')
      },
    })
    await expect(rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).rejects.toThrow(
      'could not start',
    )
    expect(h.events.at(-1)).toBe('hold:release')
  })

  it('fails closed when the held session never says it has the lock: nothing is appended', async () => {
    const h = harness({mode: 'static', holdNeverAcks: true, answers: happyAnswers})
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(false)
    expect(sequence(h.events)).toEqual(['hold:start', 'hold:release'])
    expect(h.printed.join('\n')).toContain('did not confirm the lock')
  })

  it('fails closed on a first line that is not the lock sentinel', async () => {
    const h = harness({mode: 'static', holdAck: 'Permission denied', answers: happyAnswers})
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(false)
    expect(h.calls.some(call => call.argv[0] === 'ssh')).toBe(false)
  })

  it('appends the new public key, proves the new key logs in, then sets the Environment secret from stdin', async () => {
    const h = harness({
      mode: 'static',
      answers: (argv, stdin) => {
        if (argv[0] === 'gh') return {exitCode: 0}
        if (stdin !== undefined) return {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_ADDED\n'}
        return {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_LOGIN_OK\n'}
      },
    })
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(true)
    const order = h.calls.filter(call => call.argv[0] !== 'ssh-keygen').map(call => call.argv[0])
    expect(order).toEqual(['ssh', 'ssh', 'gh'])

    const [append, login, gh] = h.calls.filter(call => call.argv[0] !== 'ssh-keygen')
    // The public key travels on stdin of the append, and only that.
    expect(append?.stdin).toMatch(/^ssh-ed25519 \S+ infra-ci-umami-\d{8}\n$/)
    expect(append?.argv.at(-1)).toBe(remoteScript(renderAppendKeyScript(undefined, {lockHeld: true})))
    // The login uses the new key alone.
    expect(login?.argv).toContain('IdentityAgent=none')
    expect(login?.argv).toContain('IdentitiesOnly=yes')
    expect(login?.argv.at(-1)).toBe('echo INFRA_DEPLOYKEY_LOGIN_OK')
    // The secret: name, Environment and repo in argv, the private key on stdin.
    expect(gh?.argv).toEqual(['gh', 'secret', 'set', 'UMAMI_SSH_KEY', '--env', 'umami', '--repo', REPO])
    expect(gh?.stdin).toContain('-----BEGIN OPENSSH PRIVATE KEY-----')
  })

  it('puts no private key byte in any argv or any printed line, and removes the temp directory', async () => {
    let privateKey = ''
    let keyDirectory = ''
    const h = harness({
      mode: 'static',
      answers: (argv, stdin) => {
        if (argv[0] === 'gh') {
          privateKey = stdin ?? ''
          return {exitCode: 0}
        }
        const identity = argv.indexOf('-i')
        if (identity !== -1) keyDirectory = (argv[identity + 1] ?? '').replace(/\/id$/, '')
        return stdin === undefined
          ? {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_LOGIN_OK\n'}
          : {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_ADDED\n'}
      },
    })
    await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)
    const body = privateKey.split('\n').find(line => line !== '' && !line.startsWith('-----')) ?? ''
    expect(body.length).toBeGreaterThan(20)
    expect(JSON.stringify(h.calls.map(call => call.argv))).not.toContain(body)
    expect(h.printed.join('\n')).not.toContain(body)
    expect(h.printed.join('\n')).not.toContain('PRIVATE KEY')
    expect(keyDirectory).toStartWith(sandbox)
    expect(existsSync(keyDirectory)).toBe(false)
  })

  it('does not touch the secret when the host does not confirm the new public key', async () => {
    const h = harness({mode: 'static', answers: () => ({exitCode: 0, stdout: 'INFRA_DEPLOYKEY_BAD_KEY\n'})})
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(false)
    expect(h.calls.some(call => call.argv[0] === 'gh')).toBe(false)
    expect(h.printed.join('\n')).toContain('The secret was not changed')
  })

  it('does not touch the secret when the new key cannot log in, and says the public key is authorized and unused', async () => {
    const h = harness({
      mode: 'static',
      answers: (_argv, stdin) =>
        stdin === undefined ? {exitCode: 255} : {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_ADDED\n'},
    })
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(false)
    expect(h.calls.some(call => call.argv[0] === 'gh')).toBe(false)
    expect(h.printed.join('\n')).toContain('authorized and unused')
  })

  it('reports a failed gh with the fingerprint, and the new key stays authorized for a retry or for retire', async () => {
    const h = harness({
      mode: 'static',
      answers: (argv, stdin) => {
        if (argv[0] === 'gh') return {exitCode: 1, stderr: 'HTTP 403'}
        return stdin === undefined
          ? {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_LOGIN_OK\n'}
          : {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_ADDED\n'}
      },
    })
    expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(false)
    expect(h.printed.join('\n')).toMatch(/SHA256:\S+\) is authorized on the host and nothing uses it/)
  })
})

// ─── Checks ───────────────────────────────────────────────────────────────────

describe('verify', () => {
  it('--plan lists every step and runs and opens nothing', async () => {
    const h = harness()
    expect(await verifyHost('umami', 'h.example.test', h.deps, h.print, {plan: true})).toBe(true)
    expect(h.calls).toHaveLength(0)
    expect(h.opens).toHaveLength(0)
    const text = h.printed.join('\n')
    expect(text).toContain('operator certificate logs in')
    expect(text).toContain('status certificate runs the status script')
    expect(text).toContain('no pty')
    expect(text).toContain('effective sshd settings for infra-status')
  })

  it('opens both tiers as certificates, offers no agent, pauses between steps, and fails closed on a host that answers nothing', async () => {
    const h = harness({answers: () => ({exitCode: 255, stderr: 'timed out'})})
    expect(await verifyHost('umami', 'h.example.test', h.deps, h.print, {pauseMs: 4000})).toBe(false)
    expect(h.opens.map(open => [open.tier, open.forceCertificate])).toEqual([
      ['operator', true],
      ['status', true],
    ])
    expect(h.calls.length).toBeGreaterThan(5)
    for (const call of h.calls) {
      expect(call.argv).toContain('IdentityAgent=none')
      expect(call.argv).toContain('ControlMaster=no')
    }
    expect(h.sleeps).toHaveLength(h.calls.length - 1)
    expect(new Set(h.sleeps)).toEqual(new Set([4000]))
    expect(h.printed.filter(line => line.startsWith('FAIL'))).toHaveLength(h.calls.length)
  })

  it('the operator login step passes only for the host login user', () => {
    const target = {
      host: 'h.example.test',
      hostType: 'umami' as const,
      loginUser: 'root',
      bootstrapUser: 'root',
      knownHostsFile: '/k',
    }
    const step = planOperatorLogin(target, {keyFile: '/k/id', certFile: '/k/id-cert.pub'})
    expect(step.check({exitCode: 0, stdout: 'INFRA_OPERATOR_LOGIN_OK\nroot\n', stderr: ''})).toBeUndefined()
    expect(step.check({exitCode: 0, stdout: 'INFRA_OPERATOR_LOGIN_OK\ninfra-status\n', stderr: ''})).toBeDefined()
    expect(step.check({exitCode: 255, stdout: '', stderr: ''})).toBeDefined()
    expect(step.argv).toContain('IdentityAgent=none')
  })

  it('logs in as ubuntu for the VPN box, and runs sshd -T through sudo', async () => {
    const h = harness({user: 'ubuntu', answers: () => ({exitCode: 255})})
    await verifyHost('vpn', '203.0.113.9', h.deps, h.print, {pauseMs: 0})
    expect(h.calls[0]?.argv.at(-2)).toBe('ubuntu@203.0.113.9')
    expect(h.calls.at(-1)?.argv.at(-1)).toStartWith('sudo -n sshd -T')
  })
})

// ─── verify with every answer valid ───────────────────────────────────────────

const STATUS_OUTPUT = '@@infra-status-begin 1 umami@@\n\n@@infra-status-end compose 0@@\n'
const EFFECTIVE =
  'disableforwarding yes\npermittty no\nauthenticationmethods publickey\nforcecommand sudo -n /usr/local/sbin/infra-status\n'
const CERT_LOGIN = `Accepted publickey for root from 203.0.113.5 port 50022 ssh2: ED25519-CERT ${TEST_FINGERPRINT} ID infra-operator (serial 7) CA ED25519 SHA256:${'C'.repeat(43)}`

/** What a correct host says to each step of `verify`. */
function validHost(
  override: (argv: string[]) => {exitCode: number; stdout?: string; stderr?: string} | undefined = () => undefined,
) {
  return (argv: string[]) => {
    const overridden = override(argv)
    if (overridden !== undefined) return overridden
    const remote = argv.at(-1) ?? ''
    if (argv.includes('-tt')) return {exitCode: 1, stderr: 'PTY allocation request failed on channel 0'}
    if (argv.includes('-W')) return {exitCode: 255, stderr: 'channel 0: open failed: administratively prohibited'}
    if (argv.includes('-R')) return {exitCode: 255, stderr: 'Error: remote port forwarding failed for listen port 0'}
    if (remote.startsWith('echo INFRA_OPERATOR_LOGIN_OK'))
      return {exitCode: 0, stdout: 'INFRA_OPERATOR_LOGIN_OK\nroot\n'}
    if (remote.includes('sshd -T')) return {exitCode: 0, stdout: EFFECTIVE}
    if (remote.includes('journalctl')) return {exitCode: 0, stdout: `INFRA_LOGIN ${CERT_LOGIN}\nINFRA_LOGINS_DONE\n`}
    return {exitCode: 0, stdout: STATUS_OUTPUT}
  }
}

describe('verify: every answer valid', () => {
  it('passes, prints a PASS for every step, and removes both certificates', async () => {
    const h = harness({answers: validHost()})
    expect(await verifyHost('umami', 'h.example.test', h.deps, h.print, {pauseMs: 0})).toBe(true)
    const results = h.printed.filter(line => /^(?:PASS|FAIL) /.test(line))
    expect(results.length).toBe(h.calls.length)
    expect(results.filter(line => line.startsWith('FAIL'))).toEqual([])
    expect(h.opens.map(open => open.tier)).toEqual(['operator', 'status'])
    expect(cleanups.count).toBe(2)
  })

  it('names the identity the host saw: this certificate logging in, from the sshd journal', async () => {
    const h = harness({answers: validHost()})
    await verifyHost('umami', 'h.example.test', h.deps, h.print, {pauseMs: 0})
    const proof = h.printed.find(line => line.includes('sshd journal'))
    expect(proof).toMatch(/^PASS /)
    expect(proof).toContain(`ED25519-CERT ${TEST_FINGERPRINT}`)
  })

  it('one refused restriction that is accepted makes the whole run fail, and the rest still print', async () => {
    const h = harness({
      answers: validHost(argv => (argv.includes('-W') ? {exitCode: 0, stdout: 'SSH-2.0-OpenSSH_9.6'} : undefined)),
    })
    expect(await verifyHost('umami', 'h.example.test', h.deps, h.print, {pauseMs: 0})).toBe(false)
    const failures = h.printed.filter(line => line.startsWith('FAIL '))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('no local tcp forwarding')
    expect(h.printed.filter(line => line.startsWith('PASS ')).length).toBe(h.calls.length - 1)
    expect(cleanups.count).toBe(2)
  })

  it('a journal with no certificate login for this key fails the proof', async () => {
    const h = harness({
      answers: validHost(argv =>
        argv.at(-1)?.includes('journalctl')
          ? {
              exitCode: 0,
              stdout: `INFRA_LOGIN Accepted publickey for root from 203.0.113.5 port 5 ssh2: ED25519 SHA256:${'S'.repeat(43)}\nINFRA_LOGINS_DONE\n`,
            }
          : undefined,
      ),
    })
    expect(await verifyHost('umami', 'h.example.test', h.deps, h.print, {pauseMs: 0})).toBe(false)
    expect(h.printed.find(line => line.startsWith('FAIL '))).toContain('sshd journal')
  })
})

describe('the sshd journal proof', () => {
  const target = {
    host: 'h.example.test',
    hostType: 'umami' as const,
    loginUser: 'root',
    bootstrapUser: 'root',
    knownHostsFile: '/k',
  }
  const ok = (stdout: string) => ({exitCode: 0, stdout, stderr: ''})
  const step = planCertLoginProof(target, [], TEST_FINGERPRINT)

  it('passes on the certificate login line of this key', () => {
    expect(step.check(ok(`INFRA_LOGIN ${CERT_LOGIN}\nINFRA_LOGINS_DONE\n`))).toBeUndefined()
  })

  it.each([
    ['no login at all', ok('INFRA_LOGINS_DONE\n')],
    [
      'a plain key login of the same fingerprint',
      ok(
        `INFRA_LOGIN Accepted publickey for root from 1.2.3.4 port 5 ssh2: ED25519 ${TEST_FINGERPRINT}\nINFRA_LOGINS_DONE\n`,
      ),
    ],
    [
      'a certificate login of another key',
      ok(
        `INFRA_LOGIN Accepted publickey for root from 1.2.3.4 port 5 ssh2: ED25519-CERT SHA256:${'O'.repeat(43)} ID x (serial 1) CA ED25519 SHA256:${'C'.repeat(43)}\nINFRA_LOGINS_DONE\n`,
      ),
    ],
    ['another account', ok(`INFRA_LOGIN ${CERT_LOGIN.replace('for root', 'for infra-status')}\nINFRA_LOGINS_DONE\n`)],
    ['an answer with no end sentinel', ok(`INFRA_LOGIN ${CERT_LOGIN}\n`)],
    ['a failed command', {exitCode: 1, stdout: `INFRA_LOGIN ${CERT_LOGIN}\nINFRA_LOGINS_DONE\n`, stderr: ''}],
    ['an unreadable journal', ok('INFRA_LOGINS_NO_JOURNAL\n')],
  ])('fails on %s', (_name, result) => {
    expect(step.check(result)).toBeDefined()
  })

  it('runs as root through sudo for a login that is not root, and with the journal command fixed', () => {
    const vpn = planCertLoginProof(
      {...target, hostType: 'vpn', loginUser: 'ubuntu', bootstrapUser: 'ubuntu'},
      [],
      TEST_FINGERPRINT,
    )
    expect(vpn.remote).toStartWith('sudo -n ')
    expect(step.remote).not.toStartWith('sudo')
    expect(step.remote).not.toContain(TEST_FINGERPRINT)
  })
})

describe('the logins script and parser', () => {
  it('reads the sshd journal for a bounded window and writes nothing', () => {
    const script = renderLoginsScript(10)
    expect(script).toContain('journalctl')
    expect(script).toContain('-10 min')
    expect(script).not.toMatch(/\b(rm|mv|cp|tee|chmod|systemctl)\b/)
    expect(script.replace('2>/dev/null', '')).not.toContain('>')
    expect(() => renderLoginsScript(0)).toThrow('minutes')
    expect(() => renderLoginsScript(10.5)).toThrow('minutes')
    expect(() => renderLoginsScript(100_000)).toThrow('minutes')
  })

  it('parses accepted logins into key type, fingerprint, id and serial, and ignores everything else', () => {
    const parsed = parseLogins({
      exitCode: 0,
      stdout: `noise\nINFRA_LOGIN ${CERT_LOGIN}\nINFRA_LOGIN Accepted publickey for root from 1.2.3.4 port 5 ssh2: RSA SHA256:${'R'.repeat(43)}\nINFRA_LOGINS_DONE\n`,
    })
    expect(parsed?.logins).toEqual([
      {
        user: 'root',
        from: '203.0.113.5',
        type: 'ED25519-CERT',
        fingerprint: TEST_FINGERPRINT,
        certificate: true,
        id: 'infra-operator',
        serial: '7',
      },
      {
        user: 'root',
        from: '1.2.3.4',
        type: 'RSA',
        fingerprint: `SHA256:${'R'.repeat(43)}`,
        certificate: false,
        id: undefined,
        serial: undefined,
      },
    ])
  })

  it('is no answer without exit 0 and the end sentinel', () => {
    expect(parseLogins({exitCode: 255, stdout: 'INFRA_LOGINS_DONE\n'})).toBeUndefined()
    expect(parseLogins({exitCode: 0, stdout: `INFRA_LOGIN ${CERT_LOGIN}\n`})).toBeUndefined()
    expect(parseLogins({exitCode: 0, stdout: 'INFRA_LOGINS_NO_JOURNAL\n'})).toBeUndefined()
  })
})

describe('logins: proof that a deploy authenticated with a certificate', () => {
  const SERIAL = '424242'
  const login = (serial: string, fingerprint: string, id = 'infra-operator-op') =>
    `Accepted publickey for root from 203.0.113.5 port 50022 ssh2: ED25519-CERT ${fingerprint} ID ${id} (serial ${serial}) CA ED25519 SHA256:${'C'.repeat(43)}`
  const deploy = login(SERIAL, `SHA256:${'D'.repeat(43)}`)
  const own = CERT_LOGIN
  const otherCert = login('777', `SHA256:${'E'.repeat(43)}`)
  const sameIdOtherSerial = login('424243', `SHA256:${'F'.repeat(43)}`)
  const staticLogin = `Accepted publickey for root from 198.51.100.4 port 5 ssh2: ED25519 SHA256:${'S'.repeat(43)}`
  const answer =
    (...lines: string[]) =>
    () => ({
      exitCode: 0,
      stdout: `${lines.map(line => `INFRA_LOGIN ${line}`).join('\n')}\nINFRA_LOGINS_DONE\n`,
    })
  const run = (h: ReturnType<typeof harness>, serial = SERIAL) =>
    checkLogins('umami', 'h.example.test', 10, serial, h.deps, h.print)

  it('passes when the host saw a login of exactly that certificate, and prints what it matched', async () => {
    const h = harness({answers: answer(own, deploy, otherCert)})
    expect(await run(h)).toBe(true)
    const text = h.printed.join('\n')
    expect(text).toContain(`serial ${SERIAL}`)
    expect(text).toContain('infra-operator-op')
    expect(h.opens[0]?.forceCertificate).toBe(true)
    expect(cleanups.count).toBe(1)
  })

  it('fails when only other certificates logged in, and lists the serials it did see', async () => {
    const h = harness({answers: answer(own, otherCert, sameIdOtherSerial)})
    expect(await run(h)).toBe(false)
    const text = h.printed.join('\n')
    expect(text).toContain('FAIL')
    expect(text).toContain(`serial ${SERIAL}`)
    expect(text).toContain('777')
    expect(text).toContain('424243')
  })

  it('fails when a login of a different certificate carries the same key ID but another serial', async () => {
    const h = harness({answers: answer(sameIdOtherSerial)})
    expect(await run(h)).toBe(false)
  })

  it("fails when the serial is this command's own certificate, which proves nothing about the deploy", async () => {
    const h = harness({answers: answer(own)})
    expect(await run(h, '7')).toBe(false)
    expect(h.printed.join('\n')).toContain('this command')
  })

  it('fails when a static key logged in during the window, even with a match', async () => {
    const h = harness({answers: answer(deploy, staticLogin)})
    expect(await run(h)).toBe(false)
    expect(h.printed.join('\n')).toContain('static key')
  })

  it('fails closed on an answer it cannot read', async () => {
    const h = harness({answers: () => ({exitCode: 255})})
    expect(await run(h)).toBe(false)
  })

  it('is reached as `logins --serial N`: --serial is required and must be digits, and --plan runs nothing', async () => {
    const h = harness()
    const base = ['logins', '--app', 'umami', '--host', 'h.example.test']
    expect(await main([...base, '--serial', SERIAL, '--plan'], h.deps, h.print)).toBe(true)
    expect(h.calls).toHaveLength(0)
    await expect(main([...base, '--minutes', '10'], h.deps, h.print)).rejects.toThrow('--serial')
    await expect(main([...base, '--serial', 'abc'], h.deps, h.print)).rejects.toThrow('--serial')
    await expect(main([...base, '--serial', SERIAL, '--minutes', 'x'], h.deps, h.print)).rejects.toThrow('--minutes')
  })

  it('works through the real argument path', async () => {
    const h = harness({answers: answer(deploy)})
    expect(
      await main(['logins', '--app', 'umami', '--host', 'h.example.test', '--serial', SERIAL], h.deps, h.print),
    ).toBe(true)
  })
})

describe('static-refused', () => {
  const run = async (answer: {exitCode: number; stderr?: string; stdout?: string}) => {
    const h = harness({answers: () => answer})
    const passed = await checkStaticRefused('umami', 'h.example.test', h.deps, h.print)
    return {h, passed}
  }

  it('passes only when the host answers Permission denied (publickey)', async () => {
    expect((await run({exitCode: 255, stderr: 'root@h: Permission denied (publickey).'})).passed).toBe(true)
  })

  it('fails when a workstation key still logs in', async () => {
    expect((await run({exitCode: 0, stdout: ''})).passed).toBe(false)
  })

  it('fails as inconclusive when the host was not reached', async () => {
    const {passed, h} = await run({exitCode: 255, stderr: 'ssh: connect to host h port 22: Operation timed out'})
    expect(passed).toBe(false)
    expect(h.printed.join('\n')).toContain('inconclusive')
  })

  it('hands the workstation agent to the runner, and says what is offered', async () => {
    const h = harness({answers: () => ({exitCode: 255, stderr: 'Permission denied (publickey).'})})
    h.deps.env = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/op',
      SSH_AUTH_SOCK: '/tmp/ws-agent.sock',
      UMAMI_SSH_KEY: 'secret-bytes',
    }
    expect(await checkStaticRefused('umami', 'h.example.test', h.deps, h.print)).toBe(true)
    expect(h.calls[0]?.env).toEqual({PATH: '/usr/bin:/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/ws-agent.sock'})
    const text = h.printed.join('\n')
    expect(text).toContain('/tmp/ws-agent.sock')
    expect(text).toContain('ssh config')
    expect(text).toContain('default identity')
  })

  it('says so when the shell has no agent: the check then offers only the user ssh config and default identities', async () => {
    const h = harness({answers: () => ({exitCode: 255, stderr: 'Permission denied (publickey).'})})
    h.deps.env = {PATH: '/usr/bin:/bin', HOME: '/home/op'}
    await checkStaticRefused('umami', 'h.example.test', h.deps, h.print)
    expect(h.printed.join('\n')).toContain('no ssh-agent')
    expect(h.calls[0]?.env).not.toHaveProperty('SSH_AUTH_SOCK')
  })

  it('offers the workstation its own way in: no -i, no -F /dev/null, no issued identity', async () => {
    const {h} = await run({exitCode: 255, stderr: 'Permission denied (publickey)'})
    const argv = h.calls[0]?.argv ?? []
    expect(argv).not.toContain('-i')
    expect(argv).not.toContain('/dev/null')
    expect(argv).not.toContain('CertificateFile')
    expect(argv).toContain('BatchMode=yes')
  })
})

describe('expired', () => {
  it('logs in while valid, waits past the expiry, and passes when the same certificate is then refused', async () => {
    let call = 0
    const h = harness({
      answers: () => {
        call += 1
        return call === 1
          ? {exitCode: 0, stdout: 'INFRA_OPERATOR_LOGIN_OK\n'}
          : {exitCode: 255, stderr: 'Permission denied (publickey).'}
      },
    })
    expect(await checkExpired('umami', 'h.example.test', h.deps, h.print, {waitSeconds: 340})).toBe(true)
    expect(h.sleeps).toEqual([340_000])
    expect(h.calls[1]?.argv).toEqual(h.calls[0]?.argv)
  })

  it('fails when an expired certificate is accepted', async () => {
    const h = harness({answers: () => ({exitCode: 0, stdout: 'INFRA_OPERATOR_LOGIN_OK\n'})})
    expect(await checkExpired('umami', 'h.example.test', h.deps, h.print, {waitSeconds: 1})).toBe(false)
    expect(h.printed.join('\n')).toContain('accepted an expired certificate')
  })

  it('does not wait when the certificate never logged in', async () => {
    const h = harness({answers: () => ({exitCode: 255, stderr: 'Permission denied (publickey).'})})
    expect(await checkExpired('umami', 'h.example.test', h.deps, h.print, {waitSeconds: 1})).toBe(false)
    expect(h.sleeps).toEqual([])
  })
})

describe('main', () => {
  it('refuses an unknown command and a missing app', async () => {
    const h = harness()
    await expect(main(['nope', '--app', 'umami', '--host', 'h.example.test'], h.deps, h.print)).rejects.toThrow(
      'Commands:',
    )
    await expect(main(['verify'], h.deps, h.print)).rejects.toThrow('--app')
  })

  it.each([
    [['install-trust', '--app', 'umami', '--host', 'h.example.test', '--plan']],
    [['rotate-deploy-key', '--app', 'umami', '--host', 'h.example.test', '--plan']],
    [['keys', 'retire', '--app', 'umami', '--host', 'h.example.test', '--plan']],
    [['keys', 'list', '--app', 'umami', '--host', 'h.example.test', '--plan']],
  ])('--plan prints and touches nothing: %p', async argv => {
    const h = harness()
    expect(await main(argv, h.deps, h.print)).toBe(true)
    expect(h.calls).toHaveLength(0)
    expect(h.opens).toHaveLength(0)
    expect(h.printed.join('\n')).toContain('runs nothing')
  })

  it('keys needs a subcommand', async () => {
    const h = harness()
    await expect(main(['keys', '--app', 'umami', '--host', 'h.example.test'], h.deps, h.print)).rejects.toThrow()
  })

  it('keys retire needs a keep set', async () => {
    const h = harness()
    await expect(
      main(['keys', 'retire', '--app', 'umami', '--host', 'h.example.test'], h.deps, h.print),
    ).rejects.toThrow('--keep')
    expect(h.calls).toHaveLength(0)
  })

  it('never reads a secret from the process environment: the script has no secret names', () => {
    const text = readFileSync(join(import.meta.dir, 'cert-cutover.ts'), 'utf8')
    expect(text).not.toMatch(/process\.env\.(?!PATH|HOME|GH_TOKEN)\w*(?:KEY|TOKEN|SECRET|PASSWORD)/)
  })
})
