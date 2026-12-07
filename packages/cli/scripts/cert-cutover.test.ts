import type {SshAccess, SshAccessOutcome} from '../src/lib/ssh-identity'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout} from 'bun:test'

import {
  checkExpired,
  checkStaticRefused,
  installTrust,
  interpretRetire,
  listKeys,
  main,
  parseApp,
  parseKeep,
  parseKeysList,
  planOperatorLogin,
  remoteScript,
  renderAppendKeyScript,
  renderKeysListScript,
  renderRetireScript,
  resolveHost,
  retireKeys,
  rotateDeployKey,
  secretNameFor,
  verifyHost,
  type CutoverDeps,
  type Exec,
  type OpenRequest,
} from './cert-cutover'

setDefaultTimeout(30_000)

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

/** Runs a script the way the remote shell would: `sh -c '<script>'`, with HOME at the sandbox. */
async function runRemote(script: string, stdin = '') {
  return spawn(['sh', '-c', remoteScript(script)], stdin, {HOME: sandbox, TMPDIR: sandbox})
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
    expect(readdirSync(join(sandbox, '.ssh'))).toEqual(['authorized_keys'])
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
}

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
    cleanup: () => undefined,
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
  } = {},
) {
  const calls: Recorded[] = []
  const opens: OpenRequest[] = []
  const sleeps: number[] = []
  const printed: string[] = []
  const exec: Exec = async (argv, request) => {
    calls.push({argv, stdin: request.stdin})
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
    print: line => printed.push(line),
  }
  return {calls, opens, sleeps, printed, deps, print: (line: string) => printed.push(line)}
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

describe('rotate-deploy-key', () => {
  const REPO = 'marcusrbrown/infra'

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
    expect(append?.argv.at(-1)).toBe(remoteScript(renderAppendKeyScript()))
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
