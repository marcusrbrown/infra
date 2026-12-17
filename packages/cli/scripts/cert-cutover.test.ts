import type {KeygenFn, SshAccess, SshAccessOutcome} from '../src/lib/ssh-identity'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout} from 'bun:test'

import {createSessionStore} from '../src/lib/auth/session-store'
import {STORE_FED_APPS} from '../src/lib/cert-hosts'
import {certHostsOn, NO_CERT_HOSTS} from '../src/lib/cert-hosts-fixture'
import {renderCursorScript} from '../src/lib/host-journal-cursor'
import {fakeStore, fakeTouchIdHelper} from '../src/lib/vault/__fixtures__/fakes'
import {fakeKv} from '../src/lib/vault/__fixtures__/kv'
import {createTransport} from '../src/lib/vault/client'
import {
  checkExpired,
  checkLogins,
  checkStaticRefused,
  defaultExec,
  GH_MIN_WINDOW_MS,
  GH_TIMEOUT_MS,
  installTrust,
  interpretRetire,
  listKeys,
  main,
  parseApp,
  parseAuthorizedKeysSources,
  parseKeep,
  parseKeysList,
  parseLogins,
  planCertLoginProof,
  planOperatorLogin,
  remoteScript,
  renderAuthorizedKeysSourcesScript,
  renderKeysListScript,
  renderKeysListWithSourcesScript,
  renderLoginsScript,
  renderRetireScript,
  renderRetireWithSourcesScript,
  renderRotationBeginScript,
  renderRotationCheckScript,
  renderRotationCompleteScript,
  resolveHost,
  retireKeys,
  rotateDeployKey,
  ROTATION_BUDGET_SECONDS,
  ROTATION_SUPERSEDE_AFTER_SECONDS,
  secretNameFor,
  storeKeyTarget,
  verifyHost,
  type CutoverDeps,
  type Exec,
  type OpenRequest,
} from './cert-cutover'
import {parseArgs} from './verify-cert-ssh'

setDefaultTimeout(30_000)

const MARKER_FILE = '.infra-rotation-pending'
const lastLine = (text: string): string => text.trim().split('\n').at(-1) ?? ''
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
  // `date +%s` reads ctl/now when a test has set a clock; everything else is the real date.
  writeFileSync(
    join(bin, 'date'),
    `#!/bin/sh\nif [ "$1" = "+%s" ] && [ -e "${ctl}/now" ]; then cat "${ctl}/now"; exit 0; fi\nexec "${Bun.which('date')}" "$@"\n`,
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
    await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    await runRemote(renderRetireScript(), `${ci.fingerprint}\n${fresh.fingerprint}\n`)
    expect(log().match(/^flock -n 9$/gm)).toHaveLength(2)
    expect(existsSync(join(sandbox, '.ssh', LOCK_FILE))).toBe(true)
    expect(renderRetireScript()).toContain(`$d/${LOCK_FILE}`)
    expect(renderRotationBeginScript()).toContain(`$d/${LOCK_FILE}`)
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
    const result = await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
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

  const NOW = 1_800_000_000
  /** Sets the clock `date +%s` reads on the host, through the stubbed bin directory. */
  const clock = (seconds: number): void => {
    stubBin()
    writeFileSync(join(sandbox, 'ctl', 'now'), String(seconds))
  }
  const marker = (): string => readFileSync(join(sandbox, '.ssh', MARKER_FILE), 'utf8')
  const hasMarker = (): boolean => existsSync(join(sandbox, '.ssh', MARKER_FILE))

  it('the rotation begin step writes the marker with the host time, then appends the key, under one lock', async () => {
    clock(NOW)
    const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
    const file = authorizedKeys(`${ci.line}\n`)
    const result = await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      `INFRA_ROTATION_PENDING ${fresh.fingerprint} ${NOW}`,
      'INFRA_DEPLOYKEY_ADDED',
    ])
    expect(readFileSync(file, 'utf8')).toBe(`${ci.line}\n${fresh.line}\n`)
    expect(marker()).toBe(`${fresh.fingerprint} ${NOW}\n`)
    expect(statSync(join(sandbox, '.ssh', MARKER_FILE)).mode & 0o777).toBe(0o600)
    expect(log().match(/^flock -n 9$/gm)).toHaveLength(1)
  })

  it('states its budget and its supersede age, and the second is longer than the first by a margin', () => {
    expect(ROTATION_BUDGET_SECONDS).toBe(600)
    expect(ROTATION_SUPERSEDE_AFTER_SECONDS).toBe(900)
    // A rotation checks its marker at age <= budget and then has at most the gh timeout to finish.
    expect(ROTATION_BUDGET_SECONDS + GH_TIMEOUT_MS / 1000).toBeLessThan(ROTATION_SUPERSEDE_AFTER_SECONDS)
  })

  it('retire is refused while the marker exists, names its fingerprint and how to resolve it, and changes nothing', async () => {
    clock(NOW)
    const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
    const file = authorizedKeys(`${ci.line}\n`)
    await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    const before = readFileSync(file, 'utf8')
    const result = await runRemote(renderRetireScript(), `${ci.fingerprint}\n`)
    expect(result.exitCode).toBe(1)
    expect(result.stdout.trim()).toBe(`INFRA_RETIRE_ROTATION_PENDING ${fresh.fingerprint} ${NOW}`)
    const outcome = interpretRetire(result)
    expect(outcome.ok).toBe(false)
    const reason = outcome.ok ? '' : outcome.reason
    expect(reason).toContain(fresh.fingerprint)
    expect(reason).toContain('--supersede-pending')
    expect(reason).not.toContain('rotation-clear')
    expect(reason).toContain('Nothing was changed')
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(readdirSync(join(sandbox, '.ssh')).filter(name => name.startsWith('authorized_keys.'))).toEqual([])
  })

  it('the marker outlives the process that wrote it: the connection dropping after the proof does not unprotect the new key', async () => {
    clock(NOW)
    const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
    authorizedKeys(`${ci.line}\n`)
    await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    rmSync(join(sandbox, 'ctl', 'lockdir'), {recursive: true, force: true})
    const result = await runRemote(renderRetireScript(), `${ci.fingerprint}\n`)
    expect(lastLine(result.stdout)).toStartWith(`INFRA_RETIRE_ROTATION_PENDING ${fresh.fingerprint}`)
  })

  it('a second rotation with another key is refused while one is pending, however old, unless it supersedes', async () => {
    clock(NOW)
    const [ci, first, second] = [await makeKey('ci'), await makeKey('first'), await makeKey('second')]
    const file = authorizedKeys(`${ci.line}\n`)
    await runRemote(renderRotationBeginScript(), `${first.line}\n`)
    clock(NOW + 100_000)
    const result = await runRemote(renderRotationBeginScript(), `${second.line}\n`)
    expect(result.exitCode).toBe(1)
    expect(result.stdout.trim()).toBe(`INFRA_ROTATION_PENDING_OTHER ${first.fingerprint}`)
    expect(readFileSync(file, 'utf8')).toBe(`${ci.line}\n${first.line}\n`)
    expect(marker()).toBe(`${first.fingerprint} ${NOW}\n`)
  })

  it('beginning again with the same key is idempotent and keeps the original start time', async () => {
    clock(NOW)
    const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
    const file = authorizedKeys(`${ci.line}\n`)
    await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    clock(NOW + 60)
    const again = await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    expect(again.stdout.trim().split('\n')).toEqual([
      `INFRA_ROTATION_PENDING ${fresh.fingerprint} ${NOW}`,
      'INFRA_DEPLOYKEY_PRESENT',
    ])
    expect(readFileSync(file, 'utf8')).toBe(`${ci.line}\n${fresh.line}\n`)
  })

  describe('supersede', () => {
    const SUPERSEDE = {supersede: true}

    it('is refused while the existing marker is inside the deadline plus its margin, and changes nothing', async () => {
      clock(NOW)
      const [ci, first, second] = [await makeKey('ci'), await makeKey('first'), await makeKey('second')]
      const file = authorizedKeys(`${ci.line}\n`)
      await runRemote(renderRotationBeginScript(), `${first.line}\n`)
      for (const age of [0, 1, ROTATION_BUDGET_SECONDS + 1, ROTATION_SUPERSEDE_AFTER_SECONDS]) {
        clock(NOW + age)
        const result = await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${second.line}\n`)
        expect(result.exitCode).toBe(1)
        expect(result.stdout.trim()).toBe(`INFRA_ROTATION_TOO_FRESH ${first.fingerprint} ${age}`)
      }
      expect(readFileSync(file, 'utf8')).toBe(`${ci.line}\n${first.line}\n`)
      expect(marker()).toBe(`${first.fingerprint} ${NOW}\n`)
    })

    it('after the deadline replaces the marker with its own fingerprint, and both earlier keys stay until retire', async () => {
      clock(NOW)
      const [old, first, second] = [await makeKey('old'), await makeKey('first'), await makeKey('second')]
      const file = authorizedKeys(`${old.line}\n`)
      await runRemote(renderRotationBeginScript(), `${first.line}\n`)
      clock(NOW + ROTATION_SUPERSEDE_AFTER_SECONDS + 1)
      const later = NOW + ROTATION_SUPERSEDE_AFTER_SECONDS + 1
      const result = await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${second.line}\n`)
      expect(result.exitCode).toBe(0)
      expect(result.stdout.trim().split('\n')).toEqual([
        `INFRA_ROTATION_PENDING ${second.fingerprint} ${later}`,
        `INFRA_ROTATION_SUPERSEDED ${first.fingerprint}`,
        'INFRA_DEPLOYKEY_ADDED',
      ])
      expect(marker()).toBe(`${second.fingerprint} ${later}\n`)
      expect(readFileSync(file, 'utf8')).toBe(`${old.line}\n${first.line}\n${second.line}\n`)

      // Retire keeping only the new key is the step that removes both unproven keys.
      await runRemote(renderRotationCompleteScript(), `${second.fingerprint} ${later}\n`)
      const retired = interpretRetire(await runRemote(renderRetireScript(), `${second.fingerprint}\n`))
      expect(retired.ok && retired.dropped.sort()).toEqual([old.fingerprint, first.fingerprint].sort())
      expect(readFileSync(file, 'utf8')).toBe(`${second.line}\n`)
    })

    it('the original rotation, once superseded, is refused by its check and its end, and cannot clear the new marker', async () => {
      clock(NOW)
      const [ci, first, second] = [await makeKey('ci'), await makeKey('first'), await makeKey('second')]
      authorizedKeys(`${ci.line}\n`)
      await runRemote(renderRotationBeginScript(), `${first.line}\n`)
      const later = NOW + ROTATION_SUPERSEDE_AFTER_SECONDS + 1
      clock(later)
      await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${second.line}\n`)
      for (const render of [renderRotationCheckScript, renderRotationCompleteScript]) {
        const stale = await runRemote(render(), `${first.fingerprint} ${NOW}\n`)
        expect(stale.exitCode).toBe(1)
        expect(stale.stdout.trim()).toBe(`INFRA_ROTATION_LOST ${second.fingerprint} ${later}`)
      }
      expect(marker()).toBe(`${second.fingerprint} ${later}\n`)
    })

    it('settles an ambiguous gh result: the marker holds, retire is refused, a superseding rotation then ends it', async () => {
      clock(NOW)
      const [old, first, second] = [await makeKey('old'), await makeKey('first'), await makeKey('second')]
      const file = authorizedKeys(`${old.line}\n`)
      await runRemote(renderRotationBeginScript(), `${first.line}\n`)
      // gh secret set came back unknown; the first rotation is not completed.
      const blocked = await runRemote(renderRetireScript(), `${old.fingerprint}\n${first.fingerprint}\n`)
      expect(lastLine(blocked.stdout)).toStartWith('INFRA_RETIRE_ROTATION_PENDING')
      const later = NOW + ROTATION_SUPERSEDE_AFTER_SECONDS + 1
      clock(later)
      await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${second.line}\n`)
      expect((await runRemote(renderRotationCheckScript(), `${second.fingerprint} ${later}\n`)).exitCode).toBe(0)
      expect((await runRemote(renderRotationCompleteScript(), `${second.fingerprint} ${later}\n`)).exitCode).toBe(0)
      const retired = interpretRetire(await runRemote(renderRetireScript(), `${second.fingerprint}\n`))
      expect(retired.ok && retired.dropped.sort()).toEqual([old.fingerprint, first.fingerprint].sort())
      expect(readFileSync(file, 'utf8')).toBe(`${second.line}\n`)
    })

    it('with no marker, or the same key, is an ordinary rotation', async () => {
      clock(NOW)
      const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
      authorizedKeys(`${ci.line}\n`)
      const first = await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${fresh.line}\n`)
      expect(first.stdout).not.toContain('SUPERSEDED')
      expect(first.exitCode).toBe(0)
      const same = await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${fresh.line}\n`)
      expect(lastLine(same.stdout)).toBe('INFRA_DEPLOYKEY_PRESENT')
      expect(same.stdout).not.toContain('TOO_FRESH')
    })

    it.each([
      ['an old-format marker with no start time', `SHA256:${'O'.repeat(43)}\n`],
      ['a marker with a start time that is not a number', `SHA256:${'O'.repeat(43)} soon\n`],
      ['an empty marker', ''],
    ])('treats %s as stale: nothing live writes one', async (_name, content) => {
      clock(NOW)
      const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
      authorizedKeys(`${ci.line}\n`)
      writeFileSync(join(sandbox, '.ssh', MARKER_FILE), content, {mode: 0o600})
      const result = await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${fresh.line}\n`)
      expect(result.exitCode).toBe(0)
      expect(marker()).toBe(`${fresh.fingerprint} ${NOW}\n`)
    })

    it('treats a marker from the future as fresh: a clock that went backwards must not unlock it', async () => {
      clock(NOW)
      const [ci, first, second] = [await makeKey('ci'), await makeKey('first'), await makeKey('second')]
      authorizedKeys(`${ci.line}\n`)
      await runRemote(renderRotationBeginScript(), `${first.line}\n`)
      clock(NOW - 10_000)
      const result = await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${second.line}\n`)
      expect(result.exitCode).toBe(1)
      expect(result.stdout.trim()).toStartWith('INFRA_ROTATION_TOO_FRESH')
    })

    it('stops on a busy lock like every other step', async () => {
      clock(NOW)
      const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
      authorizedKeys(`${ci.line}\n`)
      writeFileSync(join(sandbox, 'ctl', 'lock-busy'), '')
      const result = await runRemote(renderRotationBeginScript(undefined, SUPERSEDE), `${fresh.line}\n`)
      expect(result.exitCode).toBe(75)
      expect(result.stdout.trim()).toBe('INFRA_KEYS_LOCK_BUSY')
    })
  })

  describe('the checks before the secret and at the end', () => {
    const ownedBy = async (fingerprint: string, at: number) => {
      return `${fingerprint} ${at}\n`
    }

    it('the check passes for the rotation that owns the marker, inside its budget', async () => {
      clock(NOW)
      const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
      authorizedKeys(`${ci.line}\n`)
      await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
      clock(NOW + ROTATION_BUDGET_SECONDS)
      const result = await runRemote(renderRotationCheckScript(), await ownedBy(fresh.fingerprint, NOW))
      expect(result.exitCode).toBe(0)
      expect(result.stdout.trim()).toBe(`INFRA_ROTATION_OWNED ${ROTATION_BUDGET_SECONDS}`)
    })

    it('the check refuses a rotation past its budget, and leaves the marker', async () => {
      clock(NOW)
      const [ci, fresh] = [await makeKey('ci'), await makeKey('fresh')]
      authorizedKeys(`${ci.line}\n`)
      await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
      clock(NOW + ROTATION_BUDGET_SECONDS + 1)
      const result = await runRemote(renderRotationCheckScript(), await ownedBy(fresh.fingerprint, NOW))
      expect(result.exitCode).toBe(1)
      expect(result.stdout.trim()).toBe(`INFRA_ROTATION_EXPIRED ${ROTATION_BUDGET_SECONDS + 1}`)
      expect(hasMarker()).toBe(true)
    })

    it('the check refuses when the marker is gone, belongs to another fingerprint, or has another start time', async () => {
      clock(NOW)
      const [ci, mine, theirs] = [await makeKey('ci'), await makeKey('mine'), await makeKey('theirs')]
      authorizedKeys(`${ci.line}\n`)
      const gone = await runRemote(renderRotationCheckScript(), await ownedBy(mine.fingerprint, NOW))
      expect(gone.exitCode).toBe(1)
      expect(gone.stdout.trim()).toBe('INFRA_ROTATION_LOST')

      await runRemote(renderRotationBeginScript(), `${theirs.line}\n`)
      const other = await runRemote(renderRotationCheckScript(), await ownedBy(mine.fingerprint, NOW))
      expect(other.exitCode).toBe(1)
      expect(other.stdout.trim()).toBe(`INFRA_ROTATION_LOST ${theirs.fingerprint} ${NOW}`)

      const restarted = await runRemote(renderRotationCheckScript(), await ownedBy(theirs.fingerprint, NOW - 5))
      expect(restarted.exitCode).toBe(1)
      expect(restarted.stdout.trim()).toStartWith('INFRA_ROTATION_LOST')
    })

    it('the check and the end both refuse input that is not a fingerprint and a start time', async () => {
      clock(NOW)
      authorizedKeys('')
      for (const render of [renderRotationCheckScript, renderRotationCompleteScript]) {
        for (const input of ['', 'nonsense\n', `SHA256:${'A'.repeat(43)}\n`, `SHA256:${'A'.repeat(43)} soon\n`]) {
          const result = await runRemote(render(), input)
          expect(result.exitCode).toBe(1)
          expect(result.stdout.trim()).toBe('INFRA_ROTATION_BAD_INPUT')
        }
      }
    })

    it('a successful rotation clears the marker under the lock, only for its own fingerprint and start time', async () => {
      clock(NOW)
      const [ci, fresh, other] = [await makeKey('ci'), await makeKey('fresh'), await makeKey('other')]
      authorizedKeys(`${ci.line}\n`)
      await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)

      for (const input of [`${other.fingerprint} ${NOW}\n`, `${fresh.fingerprint} ${NOW + 1}\n`]) {
        const wrong = await runRemote(renderRotationCompleteScript(), input)
        expect(wrong.exitCode).toBe(1)
        expect(wrong.stdout.trim()).toStartWith(`INFRA_ROTATION_LOST ${fresh.fingerprint}`)
        expect(hasMarker()).toBe(true)
      }

      const done = await runRemote(renderRotationCompleteScript(), `${fresh.fingerprint} ${NOW}\n`)
      expect(done.exitCode).toBe(0)
      expect(done.stdout.trim()).toBe('INFRA_ROTATION_COMPLETE')
      expect(hasMarker()).toBe(false)
      const retire = interpretRetire(await runRemote(renderRetireScript(), `${ci.fingerprint}\n${fresh.fingerprint}\n`))
      expect(retire.ok).toBe(true)
    })

    it('completing with no marker is a failure, not a success: it was superseded or cleared', async () => {
      clock(NOW)
      const fresh = await makeKey('fresh')
      authorizedKeys(`${fresh.line}\n`)
      const none = await runRemote(renderRotationCompleteScript(), `${fresh.fingerprint} ${NOW}\n`)
      expect(none.exitCode).toBe(1)
      expect(none.stdout.trim()).toBe('INFRA_ROTATION_LOST')
    })

    it('the check and the end stop on a busy lock', async () => {
      clock(NOW)
      const fresh = await makeKey('fresh')
      authorizedKeys(`${fresh.line}\n`)
      writeFileSync(join(sandbox, 'ctl', 'lock-busy'), '')
      for (const render of [renderRotationCheckScript, renderRotationCompleteScript]) {
        const busy = await runRemote(render(), `${fresh.fingerprint} ${NOW}\n`)
        expect(busy.exitCode).toBe(75)
        expect(busy.stdout.trim()).toBe('INFRA_KEYS_LOCK_BUSY')
      }
    })
  })

  it('an unreadable marker is not trusted: retire refuses and names what it found', async () => {
    const ci = await makeKey('ci')
    authorizedKeys(`${ci.line}\n`)
    writeFileSync(join(sandbox, '.ssh', MARKER_FILE), '', {mode: 0o600})
    const result = await runRemote(renderRetireScript(), `${ci.fingerprint}\n`)
    expect(result.exitCode).toBe(1)
    expect(result.stdout.trim()).toStartWith('INFRA_RETIRE_ROTATION_PENDING')
  })

  it('fails closed when it cannot hash the file or lock it: no flock means no change', () => {
    expect(renderRetireScript()).toContain('command -v flock')
    expect(renderRotationBeginScript()).toContain('command -v flock')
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
        const result = await runRemote(renderRotationBeginScript(), `${fresh.line}\n`, {realFlock: true})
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
    const result = await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    expect(lastLine(result.stdout)).toBe('INFRA_DEPLOYKEY_ADDED')
    expect(readFileSync(path, 'utf8')).toBe(`${old.line}\n${fresh.line}\n`)
  })

  it('is idempotent', async () => {
    const fresh = await makeKey('fresh')
    const path = authorizedKeys(`${fresh.line}\n`)
    const result = await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    expect(lastLine(result.stdout)).toBe('INFRA_DEPLOYKEY_PRESENT')
    expect(readFileSync(path, 'utf8')).toBe(`${fresh.line}\n`)
  })

  it('creates the file and directory with private modes when there are none', async () => {
    const fresh = await makeKey('fresh')
    const result = await runRemote(renderRotationBeginScript(), `${fresh.line}\n`)
    expect(lastLine(result.stdout)).toBe('INFRA_DEPLOYKEY_ADDED')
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
    const result = await runRemote(renderRotationBeginScript(), `${key}\n`)
    expect(result.exitCode).toBe(1)
    expect(result.stdout.trim()).toBe('INFRA_DEPLOYKEY_BAD_KEY')
    expect(readFileSync(path, 'utf8')).toBe(`${old.line}\n`)
  })

  it('refuses an unsafe path in any script', () => {
    expect(() => renderKeysListScript('/tmp/x; rm -rf /')).toThrow('Unsafe')
    expect(() => renderRetireScript('$HOME/../x')).toThrow('Unsafe')
    expect(() => renderRotationBeginScript('a b')).toThrow('Unsafe')
  })
})

// ─── Sessions ─────────────────────────────────────────────────────────────────

interface Recorded {
  argv: string[]
  stdin: string | undefined
  env: Record<string, string>
  timeoutMs: number | undefined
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

/** The host's answer to the authorized-keys sources check: every listed file missing or empty, no command. */
const CLEAN_SOURCES = {exitCode: 0, stdout: 'INFRA_AKSRC_DONE\n'}
const isAuthSources = (argv: string[]): boolean => (argv.at(-1) ?? '').includes('INFRA_AKSRC_DONE')
/** Answers the sources check, and everything else with `answers`. */
const withSources =
  (
    answers: (argv: string[], stdin: string | undefined) => {exitCode: number; stdout?: string; stderr?: string},
    sources: {exitCode: number; stdout?: string; stderr?: string} = CLEAN_SOURCES,
  ) =>
  (argv: string[], stdin: string | undefined) => {
    if (!isAuthSources(argv)) return answers(argv, stdin)
    // One script does both, as on the host: the sources part first, the body only when nothing is refused.
    const refused = sources.exitCode !== 0 || /INFRA_AK(?:F_EXTRA|CMD|F_UNRESOLVED) /.test(sources.stdout ?? '')
    if (refused) return {exitCode: sources.exitCode === 0 ? 3 : sources.exitCode, stdout: sources.stdout ?? ''}
    const body = answers(argv, stdin)
    return {exitCode: body.exitCode, stdout: `${sources.stdout ?? ''}${body.stdout ?? ''}`, stderr: body.stderr ?? ''}
  }

function harness(
  options: {
    mode?: 'certificate' | 'static'
    user?: string
    answers?: (argv: string[], stdin: string | undefined) => {exitCode: number; stdout?: string; stderr?: string}
    fetch?: CutoverDeps['fetch']
    /** Leave `open` unset, so the run goes through `openSshAccess` and a test injects the session through `access`. */
    realOpen?: boolean
  } = {},
) {
  const calls: Recorded[] = []
  const opens: OpenRequest[] = []
  const sleeps: number[] = []
  const printed: string[] = []
  const events: string[] = []
  cleanups.count = 0
  const exec: Exec = async (argv, request) => {
    calls.push({argv, stdin: request.stdin, env: request.env, timeoutMs: request.timeoutMs})
    events.push(`exec:${argv[0]}`)
    if (argv[0] === 'ssh-keygen') return spawn(argv, request.stdin ?? '')
    const answer = options.answers?.(argv, request.stdin) ?? {exitCode: 0, stdout: ''}
    return {exitCode: answer.exitCode, stdout: answer.stdout ?? '', stderr: answer.stderr ?? ''}
  }
  const deps: CutoverDeps = {
    env: {PATH: '/usr/bin:/bin', HOME: '/tmp'},
    exec,
    ...(options.realOpen === true
      ? {}
      : {
          open: async (request: OpenRequest) => {
            opens.push(request)
            const access =
              (options.mode ?? 'certificate') === 'certificate'
                ? certificateAccess(join(sandbox, 'cert'), options.user)
                : staticAccess(options.user)
            return {ok: true, access} satisfies SshAccessOutcome
          },
        }),
    pinArgs: () => ['-o', 'UserKnownHostsFile=/repo/known_hosts'],
    knownHostsFile: () => '/repo/known_hosts',
    fetch: options.fetch ?? (async () => new Response(CA_KEY)),
    sleep: async ms => {
      sleeps.push(ms)
    },
    tempRoot: sandbox,
    fingerprint: async () => TEST_FINGERPRINT,
    print: line => printed.push(line),
  }
  return {calls, opens, sleeps, printed, events, deps, print: (line: string) => printed.push(line)}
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

describe('install-trust --static: a host that does not trust the current CA', () => {
  const SEQUENCE = ['INFRA_CA_TRUST_APPLIED\n', 'INFRA_CA_TRUST_UNCHANGED\n']
  const AGENT = '/x/agent'
  const staticEnv = {PATH: '/usr/bin:/bin', HOME: '/tmp', SSH_AUTH_SOCK: AGENT}
  const sequence = () => {
    const answers = [...SEQUENCE]
    return () => ({exitCode: 0, stdout: answers.shift() ?? ''})
  }
  const IP = '203.0.113.9'

  it('takes the pinned static path even with the host flag on, through the real access opener', async () => {
    const h = harness({answers: sequence()})
    // No injected `open`: the default opener runs, with the vault flag on and the agent in the environment.
    const deps: CutoverDeps = {...h.deps, open: undefined, flags: certHostsOn('vault'), env: staticEnv}
    expect(await installTrust('vault', IP, deps, h.print, {static: true})).toBe(true)
    expect(h.calls).toHaveLength(2)
    for (const call of h.calls) {
      // The operator's agent carries the kit key; no certificate or key file is named, and the user's ssh config is not
      // read, so a `CertificateFile` or `IdentityFile` in it is never offered.
      expect(call.env.SSH_AUTH_SOCK).toBe(AGENT)
      expect(call.argv).not.toContain('-i')
      const noConfig = call.argv.indexOf('-F')
      expect(call.argv.slice(noConfig, noConfig + 2)).toEqual(['-F', '/dev/null'])
      expect(call.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(false)
      expect(call.argv).toContain('StrictHostKeyChecking=yes')
      expect(call.argv).toContain('UserKnownHostsFile=/repo/known_hosts')
      expect(call.argv).toContain('HostKeyAlias=vault.fro.bot')
      expect(call.argv).toContain('ControlMaster=no')
      expect(call.argv).toContain('ControlPath=none')
      expect(call.argv.at(-2)).toBe(`root@${IP}`)
      expect(call.stdin).toContain('TrustedUserCAKeys')
    }
    const text = h.printed.join('\n')
    expect(text).toContain('static path')
    expect(text).toContain('not a certificate')
    // It says exactly what is offered: the agent's keys and ssh's default identity files, and no user config.
    expect(text).toContain("ssh-agent's keys")
    expect(text).toContain('default identity files')
    expect(text).toContain('-F /dev/null')
  })

  it('puts -F /dev/null in every --static argv, however the host is named, and in no other run', async () => {
    const argvOf = async (host: string, options: {static: boolean}) => {
      const h = harness({mode: 'static', answers: sequence()})
      await installTrust('vault', host, {...h.deps, env: staticEnv}, h.print, options)
      return h.calls.map(call => call.argv)
    }
    for (const host of [IP, 'vault.fro.bot']) {
      for (const argv of await argvOf(host, {static: true})) {
        const at = argv.indexOf('-F')
        expect(argv.slice(at, at + 2)).toEqual(['-F', '/dev/null'])
        // The pins still apply, and no system-wide known_hosts adds hosts beside them.
        expect(argv).toContain('GlobalKnownHostsFile=/dev/null')
        expect(argv).toContain('StrictHostKeyChecking=yes')
        expect(argv).toContain('UserKnownHostsFile=/repo/known_hosts')
      }
    }
    // Without --static the run is whatever the opener gave: nothing is added.
    for (const argv of await argvOf(IP, {static: false})) {
      expect(argv).not.toContain('-F')
      expect(argv).not.toContain('GlobalKnownHostsFile=/dev/null')
    }
  })

  it('asks the opener for a forced static identity, and without --static does not', async () => {
    const run = async (args: string[]) => {
      const h = harness({mode: 'static', answers: sequence()})
      await main(['install-trust', '--app', 'vault', '--host', IP, ...args], h.deps, h.print)
      return h
    }
    expect((await run(['--static'])).opens).toEqual([
      {
        app: 'vault',
        tier: 'operator',
        command: 'cert-cutover install-trust',
        forceCertificate: false,
        forceStatic: true,
      },
    ])
    expect((await run([])).opens[0]?.forceStatic).toBe(false)
  })

  it('sets HostKeyAlias to the pinned name only when --host is an address and the app has a name', async () => {
    const aliasFor = async (app: 'vault' | 'vpn' | 'gateway', host: string, env: Record<string, string>) => {
      const h = harness({mode: 'static', user: app === 'vpn' ? 'ubuntu' : 'root', answers: sequence()})
      await installTrust(app, host, {...h.deps, env: {...staticEnv, ...env}}, h.print, {static: true})
      return h.calls[0]?.argv.find(arg => arg.startsWith('HostKeyAlias='))
    }
    // The store's own name is the default.
    expect(await aliasFor('vault', IP, {})).toBe('HostKeyAlias=vault.fro.bot')
    // A configured name wins over the default.
    expect(await aliasFor('vault', IP, {VAULT_HOST: 'store.example.test'})).toBe('HostKeyAlias=store.example.test')
    // A name needs no alias.
    expect(await aliasFor('vault', 'vault.fro.bot', {})).toBeUndefined()
    // A host pinned by its address (the VPN box) needs none, and neither does one with no configured name.
    expect(await aliasFor('vpn', IP, {VPN_HOST: IP})).toBeUndefined()
    expect(await aliasFor('gateway', IP, {})).toBeUndefined()
  })

  it('installs trust on a host that trusts only the OLD CA, where the certificate path is refused', async () => {
    // The host refuses any login that presents a certificate (it is signed by the new CA) and accepts the agent's key.
    const build = () => {
      const answers = [...SEQUENCE]
      const h = harness({
        answers: argv =>
          argv.some(arg => arg.startsWith('CertificateFile='))
            ? {exitCode: 255, stdout: ''}
            : {exitCode: 0, stdout: answers.shift() ?? ''},
      })
      // The opener follows the request: a certificate unless the run forces the static path.
      h.deps.open = async request => {
        h.opens.push(request)
        return {
          ok: true,
          access: request.forceStatic ? staticAccess() : certificateAccess(join(sandbox, 'cert')),
        } satisfies SshAccessOutcome
      }
      return h
    }

    const cert = build()
    await expect(installTrust('vault', IP, cert.deps, cert.print)).rejects.toThrow('inconclusive')

    const forced = build()
    expect(await installTrust('vault', IP, forced.deps, forced.print, {static: true})).toBe(true)
    expect(forced.calls).toHaveLength(2)
    expect(forced.printed.join('\n')).toContain('PASS')
    // The store's current key is the only line the script writes as the CA file.
    expect(forced.calls[0]?.stdin).toContain(CA_KEY)
  })

  it('refuses a forced static run that was handed a certificate, and runs nothing', async () => {
    const h = harness({mode: 'certificate', answers: sequence()})
    await expect(installTrust('vault', IP, h.deps, h.print, {static: true})).rejects.toThrow('static')
    expect(h.calls).toHaveLength(0)
    expect(cleanups.count).toBe(1)
  })

  it('fetches the CA key from the store by name on 443, which the restore forward and hosts entry serve, with no redirect', async () => {
    const urls: string[] = []
    const inits: (RequestInit | undefined)[] = []
    const h = harness({
      mode: 'static',
      answers: sequence(),
      fetch: async (url, init) => {
        urls.push(url)
        inits.push(init)
        return new Response(CA_KEY)
      },
    })
    await installTrust('vault', IP, h.deps, h.print, {static: true})
    expect(urls[0]).toBe('https://vault.fro.bot/v1/ssh/public_key')
    expect(inits[0]?.redirect).toBe('manual')
  })

  it('stops, changes nothing and says what the restore needs when the store gives no key', async () => {
    const h = harness({mode: 'static', fetch: async () => new Response('', {status: 503})})
    expect(await installTrust('vault', IP, h.deps, h.print, {static: true})).toBe(false)
    expect(h.calls).toHaveLength(0)
    const text = h.printed.join('\n')
    expect(text).toContain('unsealed')
    expect(text).toContain('hosts entry')
  })

  it('is only for install-trust: every other command refuses it', async () => {
    for (const command of ['verify', 'rotate-deploy-key', 'static-refused', 'expired']) {
      const h = harness()
      await expect(main([command, '--app', 'vault', '--static'], h.deps, h.print)).rejects.toThrow('--static')
      expect(h.calls).toHaveLength(0)
      expect(h.opens).toHaveLength(0)
    }
  })

  it('--plan says it uses the static path and what it offers, and runs and opens nothing', async () => {
    const h = harness()
    expect(await main(['install-trust', '--app', 'vault', '--host', IP, '--static', '--plan'], h.deps, h.print)).toBe(
      true,
    )
    expect(h.calls).toHaveLength(0)
    expect(h.opens).toHaveLength(0)
    const text = h.printed.join('\n')
    expect(text).toContain('static path')
    expect(text).toContain('SSH_AUTH_SOCK')
    expect(text).toContain('-F /dev/null')
    expect(text).toContain('HostKeyAlias=vault.fro.bot')
    expect(text).toContain('https://vault.fro.bot/v1/ssh/public_key')
  })

  it('--plan without --static says the certificate path is used', async () => {
    const h = harness()
    await main(['install-trust', '--app', 'vault', '--host', IP, '--plan'], h.deps, h.print)
    expect(h.printed.join('\n')).not.toContain('static path')
  })

  it('without the flag a vault run keeps the shipped behaviour: the opener decides', async () => {
    // The default opener with every flag off is the static path as it always was; no alias is added to a named host.
    const h = harness({answers: sequence()})
    const deps: CutoverDeps = {...h.deps, open: undefined, flags: NO_CERT_HOSTS, env: staticEnv}
    expect(await installTrust('vault', 'vault.fro.bot', deps, h.print)).toBe(true)
    expect(h.calls[0]?.argv.some(arg => arg.startsWith('HostKeyAlias='))).toBe(false)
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
      answers: withSources(() => ({
        exitCode: 0,
        stdout: `INFRA_RETIRE_DROP SHA256:${'D'.repeat(43)}\nINFRA_RETIRE_BACKUP /root/.ssh/authorized_keys.retired-x\nINFRA_RETIRE_DONE\n`,
      })),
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
    expect(h.calls.at(-1)?.stdin).toBe(`${a}\n${b}\n${c}\n`)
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
      answers: withSources(() => ({exitCode: 0, stdout: 'INFRA_KEY 256 SHA256:abc ci (ED25519)\nINFRA_KEYS_DONE\n'})),
    })
    expect(await listKeys('umami', 'h.example.test', h.deps, h.print)).toBe(true)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]?.argv.at(-1)).toBe(remoteScript(renderKeysListWithSourcesScript('root', false)))
    expect(h.printed.join('\n')).toContain('SHA256:abc')
  })

  it('does not call a partial listing a listing', async () => {
    const h = harness({answers: withSources(() => ({exitCode: 0, stdout: 'INFRA_KEY 256 SHA256:abc ci (ED25519)\n'}))})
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
      answers: withSources(() => ({
        exitCode: 0,
        stdout: `INFRA_RETIRE_DROP SHA256:${'C'.repeat(43)}\nINFRA_RETIRE_BACKUP /root/.ssh/authorized_keys.retired-x\nINFRA_RETIRE_DONE\n`,
      })),
    })
    expect(await retireKeys('umami', 'h.example.test', keep, h.deps, h.print)).toBe(true)
    expect(h.calls.at(-1)?.stdin).toBe(`${keep.join('\n')}\n`)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]?.argv.at(-1)).toBe(remoteScript(renderRetireWithSourcesScript('root', false)))
    expect(h.printed.join('\n')).toContain('removed')
  })

  it('retire reports a refusal and does not claim success', async () => {
    const h = harness({
      answers: withSources(() => ({exitCode: 1, stdout: `INFRA_RETIRE_KEEP_MISSING SHA256:${'A'.repeat(43)}\n`})),
    })
    expect(await retireKeys('umami', 'h.example.test', [`SHA256:${'A'.repeat(43)}`], h.deps, h.print)).toBe(false)
    expect(h.printed.join('\n')).toContain('Nothing was changed')
  })
})

describe('the other places the host reads authorized keys from', () => {
  const login = 'root'
  /** A host in a sandbox: a fake sshd printing the effective config, a fake getent, and real files. */
  const host = (options: {config: string; sshdExit?: number; files?: Record<string, string>}) => {
    const home = join(sandbox, 'home')
    const bin = join(sandbox, 'bin')
    mkdirSync(join(home, '.ssh'), {recursive: true})
    mkdirSync(bin, {recursive: true})
    writeFileSync(join(bin, 'getent'), `#!/bin/sh\necho 'root:x:0:0::${home}:/bin/sh'\n`, {mode: 0o755})
    writeFileSync(
      join(bin, 'sshd'),
      `#!/bin/sh\ncat <<'EOF'\n${options.config}\nEOF\nexit ${options.sshdExit ?? 0}\n`,
      {mode: 0o755},
    )
    for (const [name, text] of Object.entries(options.files ?? {})) {
      const path = name.startsWith('/') ? name : join(home, name)
      mkdirSync(join(path, '..'), {recursive: true})
      writeFileSync(path, text)
    }
    return {home, env: {PATH: `${bin}:/usr/bin:/bin`, HOME: home}}
  }
  const run = async (options: Parameters<typeof host>[0]) => {
    const {env, home} = host(options)
    const answer = await spawn(['sh', '-c', renderAuthorizedKeysSourcesScript(login)], '', env)
    return {...answer, home, parsed: parseAuthorizedKeysSources(answer)}
  }
  const DEFAULT = 'authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\nauthorizedkeyscommand none'

  it('is read-only: it asks sshd for the effective config and reads file sizes', () => {
    const script = renderAuthorizedKeysSourcesScript(login)
    expect(script).toContain('sshd')
    expect(script).toContain('-T')
    expect(script).toContain('user=root')
    expect(script).toContain('-C "user=$user,host=localhost,addr=127.0.0.1"')
    expect(script).not.toMatch(/\b(rm|mv|cp|tee|chmod|systemctl)\b/)
    expect(script).not.toMatch(/>\s*[^&\s/]/)
  })

  it('refuses a login that is not a plain account name', () => {
    for (const bad of ['', 'a b', 'x;id', '$(id)', '-oX', 'a'.repeat(40)]) {
      expect(() => renderAuthorizedKeysSourcesScript(bad)).toThrow('login')
    }
  })

  it('finds nothing on the default configuration with only authorized_keys', async () => {
    const result = await run({config: DEFAULT, files: {'.ssh/authorized_keys': 'ssh-ed25519 AAAA x\n'}})
    expect(result.exitCode).toBe(0)
    expect(result.parsed).toEqual({extra: [], commands: [], unexpected: []})
  })

  it('names a non-empty authorized_keys2', async () => {
    const result = await run({config: DEFAULT, files: {'.ssh/authorized_keys2': 'ssh-ed25519 AAAA old\n'}})
    expect(result.parsed?.extra).toEqual([join(result.home, '.ssh/authorized_keys2')])
  })

  it('does not mind a missing or an empty one', async () => {
    expect((await run({config: DEFAULT})).parsed?.extra).toEqual([])
    expect((await run({config: DEFAULT, files: {'.ssh/authorized_keys2': ''}})).parsed?.extra).toEqual([])
  })

  describe('the AuthorizedKeysFile line must be one of exactly two values', () => {
    const cmdNone = 'authorizedkeyscommand none'

    it("accepts sshd's default, `.ssh/authorized_keys .ssh/authorized_keys2`, and checks the second file", async () => {
      const result = await run({config: `authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\n${cmdNone}`})
      expect(result.parsed).toEqual({extra: [], commands: [], unexpected: []})
    })

    it('accepts the single value `.ssh/authorized_keys`: it reads strictly less than the default', async () => {
      const result = await run({
        config: `authorizedkeysfile .ssh/authorized_keys\n${cmdNone}`,
        // A file sshd is told not to read does not matter, whatever it holds.
        files: {'.ssh/authorized_keys2': 'ssh-ed25519 AAAA ignored\n'},
      })
      expect(result.parsed).toEqual({extra: [], commands: [], unexpected: []})
    })

    it('does not mind whitespace around and between the two default values', async () => {
      const result = await run({
        config: `authorizedkeysfile   .ssh/authorized_keys \t .ssh/authorized_keys2  \n${cmdNone}`,
      })
      expect(result.parsed).toEqual({extra: [], commands: [], unexpected: []})
    })

    it.each([
      ['a path with a space (sshd prints it without its quotes)', '.ssh/team keys'],
      ['a path with a space, after the default file', '.ssh/authorized_keys team keys'],
      ['an unexpected path', '/etc/ssh/keys/%u'],
      ['an extra third file', '.ssh/authorized_keys .ssh/authorized_keys2 .ssh/extra'],
      ['the default in %h form', '%h/.ssh/authorized_keys'],
      ['a different order', '.ssh/authorized_keys2 .ssh/authorized_keys'],
      ['only the second file', '.ssh/authorized_keys2'],
      ['none', 'none'],
      ['a token it does not expand', '/keys/%U'],
    ])('names %s and refuses', async (_name, value) => {
      const result = await run({config: `authorizedkeysfile ${value}\n${cmdNone}`})
      expect(result.parsed?.unexpected).toEqual([value])
      expect(result.parsed?.extra).toEqual([])
    })

    it('still names a non-empty authorized_keys2 when the default line is in force', async () => {
      const result = await run({
        config: `authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\n${cmdNone}`,
        files: {'.ssh/authorized_keys2': 'ssh-ed25519 AAAA old\n'},
      })
      expect(result.parsed?.extra).toEqual([join(result.home, '.ssh/authorized_keys2')])
    })
  })

  it('names an AuthorizedKeysCommand', async () => {
    const result = await run({
      config: 'authorizedkeysfile .ssh/authorized_keys\nauthorizedkeyscommand /usr/local/bin/fetch-keys %u',
    })
    expect(result.parsed?.commands).toEqual(['/usr/local/bin/fetch-keys %u'])
  })

  it('is not a clean answer when sshd cannot print its config, or prints none of the two lines', async () => {
    expect((await run({config: DEFAULT, sshdExit: 1})).parsed).toBeUndefined()
    expect((await run({config: 'port 22'})).parsed).toBeUndefined()
  })

  it('parses only a complete answer', () => {
    expect(parseAuthorizedKeysSources({exitCode: 0, stdout: 'INFRA_AKF_EXTRA /x\n'})).toBeUndefined()
    expect(parseAuthorizedKeysSources({exitCode: 1, stdout: 'INFRA_AKSRC_DONE\n'})).toBeUndefined()
    expect(parseAuthorizedKeysSources({exitCode: 0, stdout: 'INFRA_AKF_EXTRA /x\nINFRA_AKSRC_DONE\n'})).toEqual({
      extra: ['/x'],
      commands: [],
      unexpected: [],
    })
  })

  describe('one script, one connection', () => {
    const FP = (letter: string): string => `SHA256:${letter.repeat(43)}`
    /** The host's HOME is the sandbox, as in the key-script tests above, with a fake sshd and getent in front. */
    const hostHere = (config: string, sshdExit = 0) => {
      const bin = join(sandbox, 'fakebin')
      mkdirSync(bin, {recursive: true})
      writeFileSync(join(bin, 'getent'), `#!/bin/sh\necho 'root:x:0:0::${sandbox}:/bin/sh'\n`, {mode: 0o755})
      writeFileSync(join(bin, 'sshd'), `#!/bin/sh\ncat <<'EOF'\n${config}\nEOF\nexit ${sshdExit}\n`, {mode: 0o755})
      return bin
    }
    const runCombined = async (script: string, bin: string, stdin = '') => {
      const {bin: stub} = stubBin()
      return spawn(['sh', '-c', remoteScript(script)], stdin, {
        HOME: sandbox,
        TMPDIR: sandbox,
        PATH: `${bin}:${stub}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      })
    }
    const CLEAN = 'authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2\nauthorizedkeyscommand none'

    it('lists the keys in the same answer as the sources, when nothing else feeds sshd', async () => {
      const ci = await makeKey('ci')
      authorizedKeys(`${ci.line}\n`)
      const result = await runCombined(renderKeysListWithSourcesScript('root', false), hostHere(CLEAN))
      expect(result.exitCode).toBe(0)
      expect(parseKeysList(result)?.keys.join('\n')).toContain(ci.fingerprint)
      expect(parseAuthorizedKeysSources(result, {partOfLonger: true})).toEqual({
        extra: [],
        commands: [],
        unexpected: [],
      })
    })

    it('stops before listing when a second file feeds sshd: exit 3, the sources named, no key line', async () => {
      const ci = await makeKey('ci')
      authorizedKeys(`${ci.line}\n`)
      writeFileSync(join(sandbox, '.ssh', 'authorized_keys2'), 'ssh-ed25519 AAAA old\n')
      const result = await runCombined(renderKeysListWithSourcesScript('root', false), hostHere(CLEAN))
      expect(result.exitCode).toBe(3)
      expect(result.stdout).toContain(`INFRA_AKF_EXTRA ${join(sandbox, '.ssh', 'authorized_keys2')}`)
      expect(result.stdout).not.toContain('INFRA_KEY ')
      expect(parseAuthorizedKeysSources(result, {partOfLonger: true})?.extra).toHaveLength(1)
    })

    it('stops before retiring when an AuthorizedKeysCommand is set: authorized_keys is untouched', async () => {
      const [ci, old] = [await makeKey('ci'), await makeKey('old')]
      const original = `${ci.line}\n${old.line}\n`
      const path = authorizedKeys(original)
      const result = await runCombined(
        renderRetireWithSourcesScript('root', false),
        hostHere('authorizedkeysfile .ssh/authorized_keys\nauthorizedkeyscommand /usr/bin/fetch %u'),
        `${ci.fingerprint}\n`,
      )
      expect(result.exitCode).toBe(3)
      expect(result.stdout).toContain('INFRA_AKCMD /usr/bin/fetch %u')
      expect(result.stdout).not.toContain('INFRA_RETIRE')
      expect(readFileSync(path, 'utf8')).toBe(original)
    })

    it('retires, in the same connection, when the sources are clean', async () => {
      const [ci, old] = [await makeKey('ci'), await makeKey('old')]
      authorizedKeys(`${ci.line}\n${old.line}\n`)
      const result = await runCombined(
        renderRetireWithSourcesScript('root', false),
        hostHere(CLEAN),
        `${ci.fingerprint}\n`,
      )
      const outcome = interpretRetire(result)
      expect(outcome.ok && outcome.dropped).toEqual([old.fingerprint])
      expect(readFileSync(join(sandbox, '.ssh', 'authorized_keys'), 'utf8')).toBe(`${ci.line}\n`)
    })

    it.each([
      ['a path with a space', 'authorizedkeysfile .ssh/team keys\nauthorizedkeyscommand none'],
      ['an unexpected path', 'authorizedkeysfile /etc/ssh/keys/%u\nauthorizedkeyscommand none'],
    ])('refuses %s before listing or retiring', async (_name, config) => {
      const [ci, old] = [await makeKey('ci'), await makeKey('old')]
      const original = `${ci.line}\n${old.line}\n`
      const path = authorizedKeys(original)
      const listed = await runCombined(renderKeysListWithSourcesScript('root', false), hostHere(config))
      expect(listed.exitCode).toBe(3)
      expect(listed.stdout).toContain('INFRA_AKF_UNEXPECTED ')
      expect(listed.stdout).not.toContain('INFRA_KEY ')
      const retired = await runCombined(
        renderRetireWithSourcesScript('root', false),
        hostHere(config),
        `${ci.fingerprint}\n`,
      )
      expect(retired.exitCode).toBe(3)
      expect(retired.stdout).not.toContain('INFRA_RETIRE')
      expect(readFileSync(path, 'utf8')).toBe(original)
    })

    it('does not run the body when sshd cannot print its config', async () => {
      authorizedKeys(`${(await makeKey('ci')).line}\n`)
      const result = await runCombined(renderKeysListWithSourcesScript('root', false), hostHere(CLEAN, 1))
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout).toContain('INFRA_AKSRC_NO_SSHD')
      expect(result.stdout).not.toContain('INFRA_KEY ')
    })

    it("puts sudo on the sshd call alone: the keys are the login user's own", () => {
      const script = renderKeysListWithSourcesScript('ubuntu', true)
      expect(script.match(/sudo -n/g)).toHaveLength(1)
      expect(script).toContain('sudo -n "$sshd" -T')
      expect(renderKeysListWithSourcesScript('ubuntu', false)).not.toContain('sudo')
    })

    it('counts the connections of the whole step-5 sequence', async () => {
      // keys list, keys retire, keys list, static-refused (its listing and its attempt), then expired (a valid login and a
      // refused one, minutes later, after the workstation keys are deleted).
      const connections = async (
        run: (h: ReturnType<typeof harness>) => Promise<unknown>,
        answers: Parameters<typeof harness>[0],
      ) => {
        const h = harness(answers)
        await run(h)
        return h.calls.filter(call => call.argv[0] === 'ssh' && !call.argv.includes('-G')).length
      }
      const list = await connections(h => listKeys('umami', 'h.example.test', h.deps, h.print), {
        answers: withSources(() => ({exitCode: 0, stdout: `INFRA_KEYS_DONE\n`})),
      })
      const retire = await connections(h => retireKeys('umami', 'h.example.test', [FP('A')], h.deps, h.print), {
        answers: withSources(() => ({exitCode: 0, stdout: 'INFRA_RETIRE_BACKUP /b\nINFRA_RETIRE_DONE\n'})),
      })
      expect([list, retire]).toEqual([1, 1])
    })
  })

  describe('keys list, keys retire and static-refused refuse', () => {
    const FPA = `SHA256:${'A'.repeat(43)}`
    const listed = `INFRA_KEY 256 ${FPA} ci (ED25519)\nINFRA_KEYS_DONE\n`
    const refusals = [
      [
        'a non-empty extra file',
        {exitCode: 0, stdout: 'INFRA_AKF_EXTRA /root/.ssh/authorized_keys2\nINFRA_AKSRC_DONE\n'},
        '/root/.ssh/authorized_keys2',
      ],
      [
        'an AuthorizedKeysCommand',
        {exitCode: 0, stdout: 'INFRA_AKCMD /usr/bin/fetch %u\nINFRA_AKSRC_DONE\n'},
        'AuthorizedKeysCommand',
      ],
      [
        'an AuthorizedKeysFile value that is not the default',
        {exitCode: 0, stdout: 'INFRA_AKF_UNEXPECTED .ssh/team keys\nINFRA_AKSRC_DONE\n'},
        '.ssh/team keys',
      ],
      ['an inconclusive answer', {exitCode: 1, stdout: 'INFRA_AKSRC_NO_SSHD\n'}, 'could not'],
    ] as const

    it.each(refusals)('keys list refuses on %s, and lists nothing', async (_name, sources, text) => {
      const h = harness({answers: withSources(() => ({exitCode: 0, stdout: listed}), sources)})
      expect(await listKeys('umami', 'h.example.test', h.deps, h.print)).toBe(false)
      expect(h.printed.join('\n')).toContain(text)
      expect(h.calls).toHaveLength(1)
      expect(h.printed.join('\n')).not.toContain('INFRA_KEY')
    })

    it.each(refusals)(
      'keys retire refuses on %s, and never reaches the retire script',
      async (_name, sources, text) => {
        const h = harness({answers: withSources(() => ({exitCode: 0, stdout: 'INFRA_RETIRE_DONE\n'}), sources)})
        expect(await retireKeys('umami', 'h.example.test', [FPA], h.deps, h.print)).toBe(false)
        expect(h.printed.join('\n')).toContain(text)
        expect(h.calls).toHaveLength(1)
        expect(h.printed.join('\n')).not.toContain('removed')
      },
    )

    it('keys list reads the sources and the keys in ONE connection, as the login user, with sudo only for sshd on the VPN box', async () => {
      const h = harness({user: 'ubuntu', answers: withSources(() => ({exitCode: 0, stdout: listed}))})
      expect(await listKeys('vpn', '203.0.113.9', h.deps, h.print)).toBe(true)
      expect(h.calls).toHaveLength(1)
      const remote = h.calls[0]?.argv.at(-1) ?? ''
      // The whole script runs as the login, so $HOME is the login's; only the sshd call is privileged.
      expect(remote).toStartWith("sh -c '")
      expect(remote).toContain('user=ubuntu')
      expect(remote).toContain('sudo -n')
      expect(remote.match(/sudo -n/g)).toHaveLength(1)
    })
  })
})

describe('a command with a deadline', () => {
  const env = {PATH: process.env.PATH ?? '/usr/bin:/bin'}

  it('is killed at the deadline and reports exit 124, as timeout(1) does', async () => {
    const result = await defaultExec(['sleep', '5'], {env, timeoutMs: 50})
    expect(result.exitCode).toBe(124)
  })

  it('finishes normally when it beats the deadline', async () => {
    const result = await defaultExec(['sh', '-c', 'echo done'], {env, timeoutMs: 5000})
    expect(result).toEqual({exitCode: 0, stdout: 'done\n', stderr: ''})
  })
})

describe('rotate-deploy-key', () => {
  const REPO = 'marcusrbrown/infra'
  const START = 1_800_000_000
  const fpOf = (publicKeyLine: string): string =>
    new TextDecoder()
      .decode(Bun.spawnSync(['ssh-keygen', '-lf', '-'], {stdin: new TextEncoder().encode(publicKeyLine)}).stdout)
      .split(/\s+/)[1] ?? ''

  const remoteIs =
    (script: string) =>
    (argv: string[]): boolean =>
      argv.at(-1) === remoteScript(script)
  const isBegin = remoteIs(renderRotationBeginScript())
  const isSupersedeBegin = remoteIs(renderRotationBeginScript(undefined, {supersede: true}))
  const isCheck = remoteIs(renderRotationCheckScript())
  const isComplete = remoteIs(renderRotationCompleteScript())
  const isLogin = (argv: string[]): boolean => argv.at(-1) === 'echo INFRA_DEPLOYKEY_LOGIN_OK'

  interface Answer {
    exitCode: number
    stdout?: string
    stderr?: string
  }
  /** What a correct host and gh say; each test overrides one step. */
  const answers =
    (override: (argv: string[], stdin: string | undefined) => Answer | undefined = () => undefined) =>
    (argv: string[], stdin: string | undefined): Answer => {
      const overridden = override(argv, stdin)
      if (overridden !== undefined) return overridden
      if (argv[0] === 'gh') return {exitCode: 0}
      if (isBegin(argv) || isSupersedeBegin(argv)) {
        return {exitCode: 0, stdout: `INFRA_ROTATION_PENDING ${fpOf(stdin ?? '')} ${START}\nINFRA_DEPLOYKEY_ADDED\n`}
      }
      if (isLogin(argv)) return {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_LOGIN_OK\n'}
      if (isCheck(argv)) return {exitCode: 0, stdout: 'INFRA_ROTATION_OWNED 30\n'}
      if (isComplete(argv)) return {exitCode: 0, stdout: 'INFRA_ROTATION_COMPLETE\n'}
      return {exitCode: 255}
    }
  const stepName = (call: Recorded): string =>
    call.argv[0] === 'gh'
      ? 'gh'
      : isBegin(call.argv) || isSupersedeBegin(call.argv)
        ? 'begin'
        : isLogin(call.argv)
          ? 'login'
          : isCheck(call.argv)
            ? 'check'
            : isComplete(call.argv)
              ? 'complete'
              : 'other'
  const steps = (calls: Recorded[]): string[] => calls.filter(call => call.argv[0] !== 'ssh-keygen').map(stepName)
  /** A local clock the test moves: one reading at the start of the rotation, then `jump` ms later. */
  const clockAt = (jumpMs: number) => {
    let readings = 0
    return () => (readings++ === 0 ? 0 : jumpMs)
  }
  const rotate = (h: ReturnType<typeof harness>, options: {supersede?: boolean} = {}) =>
    rotateDeployKey('vault', 'h.example.test', {repo: REPO, ...options}, h.deps, h.print)

  it('begins under the lock, proves the new key, checks it still owns the marker, sets the secret, then clears the marker', async () => {
    const h = harness({mode: 'static', answers: answers()})
    expect(await rotate(h)).toBe(true)
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
    const [begin, login, check, gh, complete] = h.calls.filter(call => call.argv[0] !== 'ssh-keygen')
    expect(begin?.stdin).toMatch(/^ssh-ed25519 \S+ infra-ci-vault-\d{8}\n$/)
    expect(login?.argv).toContain('IdentityAgent=none')
    expect(login?.argv).toContain('IdentitiesOnly=yes')
    expect(gh?.argv).toEqual(['gh', 'secret', 'set', 'VAULT_SSH_KEY', '--env', 'vault', '--repo', REPO])
    expect(gh?.stdin).toContain('-----BEGIN OPENSSH PRIVATE KEY-----')
    // The check and the end both name this rotation by fingerprint and the start time the host wrote.
    const owner = `${fpOf(begin?.stdin ?? '')} ${START}\n`
    expect(check?.stdin).toBe(owner)
    expect(complete?.stdin).toBe(owner)
    expect(h.printed.join('\n')).toContain('PASS')
  })

  it('asks for Touch ID once for the whole rotation, however many certificate sessions it opens', async () => {
    const h = harness({mode: 'static', realOpen: true, answers: answers()})
    const store = fakeStore({
      'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAA'}}},
    })
    const {helper, releases} = fakeTouchIdHelper()
    const keygen: KeygenFn = async path => {
      writeFileSync(path, 'fake private key\n', {mode: 0o600})
      writeFileSync(
        `${path}.pub`,
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-operator\n',
      )
      return {ok: true}
    }
    const env = {PATH: '/usr/bin:/bin', HOME: '/tmp', VAULT_HOST: 'vault.example.test'}
    const deps: CutoverDeps = {
      ...h.deps,
      env,
      flags: certHostsOn('vault'),
      access: {root: sandbox, keygen, client: {env, fetch: store.fetch, session: createSessionStore(helper)}},
    }
    expect(await rotateDeployKey('vault', 'h.example.test', {repo: REPO}, deps, h.print)).toBe(true)
    // begin, check and complete each opened a certificate session; the new-key login is the key itself, not a session.
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
    expect(store.calls.filter(call => call.path === 'ssh/sign/operator')).toHaveLength(3)
    expect(releases).toEqual(['run infra cert-cutover rotate-deploy-key on vault'])
    expect(store.renewals).toHaveLength(1)
  })

  it('bounds how long gh may take, so a live rotation cannot publish after its marker could be superseded', async () => {
    const h = harness({mode: 'static', answers: answers()})
    await rotate(h)
    expect(h.calls.find(call => call.argv[0] === 'gh')?.timeoutMs).toBe(GH_TIMEOUT_MS)
  })

  describe('a store-fed app (umami): the key goes to the store, and to GitHub only with --github-copy', () => {
    const RECORD = 'umami/deploy'
    const OLD_KEY = 'old-key-from-a-previous-rotation-0001\n'
    const seedRecord = {UMAMI_APP_SECRET: 'app-secret-for-tests-0001', UMAMI_SSH_KEY: OLD_KEY}

    /** A store that records its requests in the run's own event list, so the order against host and gh steps is visible. */
    function withStore(h: ReturnType<typeof harness>, kv = fakeKv({records: {[RECORD]: seedRecord}})) {
      const transport = createTransport({
        origin: 'https://vault.example.test',
        fetch: async (url, init) => {
          const path = new URL(String(url)).pathname.replace(/^\/v1\//, '')
          h.events.push(`store:${init?.method ?? 'GET'} ${path}`)
          return kv.fetch(url, init)
        },
      })
      const opened: {command: string; target: string}[] = []
      h.deps.openStore = async request => {
        opened.push(request)
        h.events.push('store:open')
        return {
          ok: true,
          api: (method, path, body) => transport(method, path, {token: 'operator-token-for-tests', body}),
        }
      }
      return {kv, opened}
    }
    const rotateToStore = (h: ReturnType<typeof harness>, options: {supersede?: boolean; githubCopy?: boolean} = {}) =>
      rotateDeployKey('umami', 'h.example.test', {repo: REPO, ...options}, h.deps, h.print)
    const order = (h: ReturnType<typeof harness>): string[] =>
      h.events.filter(event => event.startsWith('store:') || (event.startsWith('exec:') && event !== 'exec:ssh-keygen'))
    const noKeyMaterial = (text: string): void => {
      expect(text).not.toContain('PRIVATE KEY')
      expect(text).not.toContain(OLD_KEY.trim())
    }

    it("opens the store session first, writes after the host check and before gh, and keeps the record's other fields", async () => {
      const h = harness({mode: 'static', answers: answers()})
      const {kv, opened} = withStore(h)
      expect(await rotateToStore(h, {githubCopy: true})).toBe(true)
      expect(opened).toEqual([{command: 'cert-cutover rotate-deploy-key', target: 'umami'}])
      expect(order(h)).toEqual([
        'store:open',
        'store:GET kv/data/umami/deploy', // the preflight: the record is readable before the host changes
        'exec:ssh', // begin
        'exec:ssh', // the new key's login
        'exec:ssh', // the check
        'store:GET kv/data/umami/deploy',
        'store:PUT kv/data/umami/deploy',
        'exec:gh',
        'exec:ssh', // complete
      ])
      const gh = h.calls.find(call => call.argv[0] === 'gh')
      const held = kv.get(RECORD)
      // Byte for byte what gh got: the PEM with its trailing newline.
      expect(held?.data.UMAMI_SSH_KEY).toBe(gh?.stdin)
      expect(String(held?.data.UMAMI_SSH_KEY).endsWith('-----END OPENSSH PRIVATE KEY-----\n')).toBe(true)
      expect(held?.data.UMAMI_APP_SECRET).toBe(seedRecord.UMAMI_APP_SECRET)
      expect(held?.version).toBe(2)
      expect(kv.writes).toHaveLength(1)
      expect(kv.writes[0]?.fields.toSorted()).toEqual(['UMAMI_APP_SECRET', 'UMAMI_SSH_KEY'])
      const text = h.printed.join('\n')
      expect(text).toContain('PASS')
      expect(text).toContain(`${RECORD}`)
      expect(text).not.toContain('PRIVATE KEY')
    })

    it('without --github-copy: the store is written, gh is never run, and GitHub is not touched', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const {kv, opened} = withStore(h)
      expect(await rotateToStore(h)).toBe(true)
      expect(opened).toEqual([{command: 'cert-cutover rotate-deploy-key', target: 'umami'}])
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'complete'])
      expect(h.calls.some(call => call.argv[0] === 'gh')).toBe(false)
      expect(kv.writes).toHaveLength(1)
      expect(String(kv.get(RECORD)?.data.UMAMI_SSH_KEY)).toContain('BEGIN OPENSSH PRIVATE KEY')
      const text = h.printed.join('\n')
      expect(text).toContain('PASS')
      expect(text).toContain('the store holds')
      expect(text).toContain('GitHub was not touched')
      expect(text).toContain('--github-copy')
      expect(text).not.toContain('GitHub holds')
      noKeyMaterial(text)
    })

    it('with --github-copy: gh runs after the store write, then the marker clears, and both are reported', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const {kv} = withStore(h)
      expect(await rotateToStore(h, {githubCopy: true})).toBe(true)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
      const gh = h.calls.find(call => call.argv[0] === 'gh')
      expect(gh?.argv).toEqual(['gh', 'secret', 'set', 'UMAMI_SSH_KEY', '--env', 'umami', '--repo', REPO])
      expect(kv.get(RECORD)?.data.UMAMI_SSH_KEY).toBe(gh?.stdin)
      const text = h.printed.join('\n')
      expect(text).toContain('the store holds')
      expect(text).toContain('GitHub holds')
    })

    it('a superseding rotation of a store-fed app writes the store too, and runs gh only with --github-copy', async () => {
      const without = harness({mode: 'static', answers: answers()})
      const first = withStore(without)
      expect(await rotateToStore(without, {supersede: true})).toBe(true)
      expect(steps(without.calls)).toEqual(['begin', 'login', 'check', 'complete'])
      expect(first.kv.writes).toHaveLength(1)

      const withCopy = harness({mode: 'static', answers: answers()})
      withStore(withCopy)
      expect(await rotateToStore(withCopy, {supersede: true, githubCopy: true})).toBe(true)
      expect(steps(withCopy.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
    })

    it('names the kit key in the closing line for the vault only: any other host is retired from with the operator certificate', async () => {
      const closing = async (app: 'vault' | 'umami'): Promise<string> => {
        const h = harness({mode: 'static', answers: answers()})
        withStore(h)
        expect(await rotateDeployKey(app, 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(true)
        return h.printed.find(line => line.includes('in the keep set for')) ?? ''
      }
      const vault = await closing('vault')
      expect(vault).toContain('(on the vault host, with the kit key)')
      const umami = await closing('umami')
      expect(umami).toContain('(on the umami host)')
      expect(umami).not.toContain('kit key')
    })

    it('an app that is not store-fed is unchanged: no store, gh only, "GitHub holds"', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const {opened, kv} = withStore(h)
      expect(await rotateDeployKey('vault', 'h.example.test', {repo: REPO}, h.deps, h.print)).toBe(true)
      expect(opened).toEqual([])
      expect(kv.writes).toEqual([])
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
      expect(h.calls.find(call => call.argv[0] === 'gh')?.argv).toEqual([
        'gh',
        'secret',
        'set',
        'VAULT_SSH_KEY',
        '--env',
        'vault',
        '--repo',
        REPO,
      ])
      expect(h.printed.join('\n')).toContain('GitHub holds')
    })

    it('--github-copy is refused for an app that is not store-fed, before any host change', async () => {
      for (const app of ['vault'] as const) {
        const h = harness({mode: 'static', answers: answers()})
        const {opened} = withStore(h)
        const result = await rotateDeployKey(app, 'h.example.test', {repo: REPO, githubCopy: true}, h.deps, h.print)
        expect(result, app).toBe(false)
        expect(h.calls, app).toEqual([])
        expect(h.opens, app).toEqual([])
        expect(opened, app).toEqual([])
        const text = h.printed.join('\n')
        expect(text).toContain('--github-copy')
        expect(text).toContain('Nothing was changed')
      }
    })

    it('every store-fed app has a deploy record that declares its SSH key', () => {
      for (const app of STORE_FED_APPS) {
        expect(storeKeyTarget(app)).toEqual({name: `${app.toUpperCase()}_SSH_KEY`, record: `${app}/deploy`})
      }
    })

    it('creates the field in a record that is not there yet, version-checked from zero', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const kv = fakeKv()
      withStore(h, kv)
      expect(await rotateToStore(h)).toBe(true)
      expect(Object.keys(kv.get(RECORD)?.data ?? {})).toEqual(['UMAMI_SSH_KEY'])
    })

    it('refuses before anything changes when the store cannot be opened: no key, no host step, no marker', async () => {
      const h = harness({mode: 'static', answers: answers()})
      h.deps.openStore = async () => ({ok: false, message: 'Run `infra login`.'})
      expect(await rotateToStore(h)).toBe(false)
      expect(steps(h.calls)).toEqual([])
      const text = h.printed.join('\n')
      expect(text).toContain('FAIL')
      expect(text).toContain('infra login')
      expect(text).toContain('Nothing was changed')
    })

    it('refuses before anything changes when the record cannot be read, naming it and no value', async () => {
      const h = harness({mode: 'static', answers: answers()})
      withStore(h, fakeKv({records: {[RECORD]: seedRecord}, denied: [RECORD]}))
      expect(await rotateToStore(h)).toBe(false)
      expect(steps(h.calls)).toEqual([])
      expect(h.printed.join('\n')).toContain(RECORD)
      noKeyMaterial(h.printed.join('\n'))
    })

    it('a write the store refuses (the record moved) stops before gh, the marker stays, and no value is printed', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const kv = fakeKv({records: {[RECORD]: seedRecord}})
      kv.state.beforeWrite = path => kv.put(path, {UMAMI_DB_PASSWORD: 'moved-by-another-writer'})
      withStore(h, kv)
      expect(await rotateToStore(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
      const text = h.printed.join('\n')
      expect(text).toContain('FAIL')
      expect(text).toContain(RECORD)
      expect(text).toContain('UMAMI_SSH_KEY')
      expect(text).toContain('changed')
      expect(text).toContain('GitHub secret was not changed')
      expect(text).toContain('--supersede-pending')
      noKeyMaterial(text)
      expect(kv.get(RECORD)?.data.UMAMI_SSH_KEY).toBe(OLD_KEY)
    })

    // A rotation suspended past its window (a closed laptop) can wake after a superseding rotation has written the store and
    // cleared the marker. The write is made to the version the preflight read, so it cannot land over the newer key.
    it('a record that moved after the preflight is a conflict: nothing is written over it, gh is not run', async () => {
      const kv = fakeKv({records: {[RECORD]: seedRecord}})
      const NEWER = 'key-from-the-superseding-rotation-0002\n'
      const h = harness({
        mode: 'static',
        answers: answers(argv => {
          // The superseding rotation lands while this one waits for the host's ownership check.
          if (isCheck(argv)) kv.put(RECORD, {UMAMI_SSH_KEY: NEWER})
          return undefined
        }),
      })
      withStore(h, kv)
      expect(await rotateToStore(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
      expect(kv.writes).toEqual([])
      expect(kv.get(RECORD)?.data.UMAMI_SSH_KEY).toBe(NEWER)
      const text = h.printed.join('\n')
      expect(text).toContain('changed')
      expect(text).toContain('another rotation may have written it')
      expect(text).toContain('GitHub secret was not changed')
      expect(text).toContain('--supersede-pending')
      noKeyMaterial(text)
      expect(text).not.toContain(NEWER.trim())
    })

    it('a record created after the preflight found none is a conflict too: cas 0 is never assumed', async () => {
      const kv = fakeKv()
      const h = harness({
        mode: 'static',
        answers: answers(argv => {
          if (isCheck(argv)) kv.put(RECORD, {UMAMI_SSH_KEY: 'someone-elses-key\n'})
          return undefined
        }),
      })
      withStore(h, kv)
      expect(await rotateToStore(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
      expect(kv.writes).toEqual([])
      expect(h.printed.join('\n')).toContain('another rotation may have written it')
    })

    it('writes with cas set to the version the preflight read, not the one read at the write', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const kv = fakeKv({records: {[RECORD]: seedRecord}})
      kv.put(RECORD, {UMAMI_APP_SECRET: 'second-version'}) // the record is at version 2 when the preflight reads it
      withStore(h, kv)
      expect(await rotateToStore(h)).toBe(true)
      expect(kv.writes.map(write => write.cas)).toEqual([2])
    })

    it('a write whose outcome is not known stops before gh and says unknown, naming neither value', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const kv = fakeKv({records: {[RECORD]: seedRecord}})
      withStore(h, kv)
      // The two sends of the write never arrive, and the store can still be read: the write is not known to have landed.
      kv.state.loseRequests = 2
      expect(await rotateToStore(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
      const text = h.printed.join('\n')
      expect(text).toContain('not known')
      expect(text).toContain('may or may not hold')
      expect(text).toContain('GitHub secret was not changed')
      expect(text).toContain('--supersede-pending')
      noKeyMaterial(text)
    })

    it('a lost answer that a read back confirms goes on to gh, and says so', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const kv = fakeKv({records: {[RECORD]: seedRecord}})
      withStore(h, kv)
      kv.state.loseResponses = 1
      expect(await rotateToStore(h, {githubCopy: true})).toBe(true)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
      expect(h.printed.join('\n')).toContain('a read back confirmed it')
      expect(kv.get(RECORD)?.data.UMAMI_SSH_KEY).toBe(h.calls.find(call => call.argv[0] === 'gh')?.stdin)
    })

    it('a gh failure after the store write says the store holds the new key and GitHub may not, with the marker kept', async () => {
      const h = harness({mode: 'static', answers: answers(argv => (argv[0] === 'gh' ? {exitCode: 1} : undefined))})
      const {kv} = withStore(h)
      expect(await rotateToStore(h, {githubCopy: true})).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh'])
      const text = h.printed.join('\n')
      expect(text).toContain('the store holds the new key')
      expect(text).toContain('--supersede-pending')
      noKeyMaterial(text)
      expect(String(kv.get(RECORD)?.data.UMAMI_SSH_KEY)).toContain('BEGIN OPENSSH PRIVATE KEY')
    })

    it('a window that closes during the store write starts no gh, and says the store was written', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const {kv} = withStore(h)
      // Readings: the deadline, the two checks before the host answers and after, then the one gh waits on.
      let index = 0
      const readings = [0, 0, 0, (ROTATION_BUDGET_SECONDS + 1) * 1000]
      h.deps.now = () => readings[Math.min(index++, readings.length - 1)] ?? 0
      expect(await rotateToStore(h, {githubCopy: true})).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
      const text = h.printed.join('\n')
      expect(text).toContain('the store was written')
      expect(text).toContain('GitHub secret was not changed')
      expect(kv.writes).toHaveLength(1)
    })

    it('asks for Touch ID once for the whole rotation, the store session included', async () => {
      const h = harness({mode: 'static', realOpen: true, answers: answers()})
      const kv = fakeKv({records: {[RECORD]: seedRecord}})
      const store = fakeStore({
        'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAA'}}},
      })
      const {helper, releases} = fakeTouchIdHelper()
      const keygen: KeygenFn = async path => {
        writeFileSync(path, 'fake private key\n', {mode: 0o600})
        writeFileSync(
          `${path}.pub`,
          'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-operator\n',
        )
        return {ok: true}
      }
      const env = {PATH: '/usr/bin:/bin', HOME: '/tmp', VAULT_HOST: 'vault.example.test'}
      const deps: CutoverDeps = {
        ...h.deps,
        env,
        flags: certHostsOn('umami'),
        access: {
          root: sandbox,
          keygen,
          client: {
            env,
            fetch: (url, init) =>
              new URL(String(url)).pathname.includes('/kv/') ? kv.fetch(url, init) : store.fetch(url, init),
            session: createSessionStore(helper),
          },
        },
      }
      expect(await rotateDeployKey('umami', 'h.example.test', {repo: REPO, githubCopy: true}, deps, h.print)).toBe(true)
      expect(store.calls.filter(call => call.path === 'ssh/sign/operator')).toHaveLength(3)
      expect(kv.writes).toHaveLength(1)
      expect(releases).toEqual(['run infra cert-cutover rotate-deploy-key on umami'])
    })

    it('--plan names the store step, shows gh only with --github-copy, and touches nothing', async () => {
      const bare = harness()
      const {opened} = withStore(bare)
      expect(
        await main(
          ['rotate-deploy-key', '--app', 'umami', '--host', 'h.example.test', '--plan'],
          bare.deps,
          bare.print,
        ),
      ).toBe(true)
      const text = bare.printed.join('\n')
      expect(text).toContain('umami/deploy')
      expect(text).toContain('UMAMI_SSH_KEY')
      expect(text).toContain('GitHub is not touched')
      expect(text).not.toContain('gh secret set')
      expect(bare.calls).toEqual([])
      expect(opened).toEqual([])

      const copy = harness()
      expect(
        await main(
          ['rotate-deploy-key', '--app', 'umami', '--host', 'h.example.test', '--github-copy', '--plan'],
          copy.deps,
          copy.print,
        ),
      ).toBe(true)
      const copyText = copy.printed.join('\n')
      expect(copyText).toContain('gh secret set UMAMI_SSH_KEY --env umami')
      expect(copyText.indexOf('umami/deploy')).toBeLessThan(copyText.indexOf('gh secret set'))
      expect(copy.calls).toEqual([])
    })

    it('--plan for an app that is not store-fed still shows gh, and refuses --github-copy', async () => {
      const h = harness()
      expect(
        await main(['rotate-deploy-key', '--app', 'vault', '--host', 'h.example.test', '--plan'], h.deps, h.print),
      ).toBe(true)
      expect(h.printed.join('\n')).toContain('gh secret set VAULT_SSH_KEY --env vault')
      const refused = harness()
      expect(
        await main(
          ['rotate-deploy-key', '--app', 'vault', '--host', 'h.example.test', '--github-copy', '--plan'],
          refused.deps,
          refused.print,
        ),
      ).toBe(true)
      expect(refused.printed.join('\n')).toContain('--github-copy is refused for vault')
      expect(refused.calls).toEqual([])
    })

    it('main passes --github-copy through, and refuses it for an app that is not store-fed', async () => {
      const copy = harness({mode: 'static', answers: answers()})
      withStore(copy)
      expect(
        await main(
          ['rotate-deploy-key', '--app', 'umami', '--host', 'h.example.test', '--github-copy'],
          copy.deps,
          copy.print,
        ),
      ).toBe(true)
      expect(steps(copy.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])

      const bare = harness({mode: 'static', answers: answers()})
      withStore(bare)
      expect(
        await main(['rotate-deploy-key', '--app', 'umami', '--host', 'h.example.test'], bare.deps, bare.print),
      ).toBe(true)
      expect(steps(bare.calls)).toEqual(['begin', 'login', 'check', 'complete'])

      const refused = harness()
      expect(
        await main(
          ['rotate-deploy-key', '--app', 'vault', '--host', 'h.example.test', '--github-copy'],
          refused.deps,
          refused.print,
        ),
      ).toBe(false)
      expect(refused.calls).toEqual([])
    })

    it('--to-store is gone: it is not a flag, so the parser takes it for an option that needs a value', async () => {
      const h = harness()
      await expect(
        main(['rotate-deploy-key', '--app', 'umami', '--host', 'h.example.test', '--to-store'], h.deps, h.print),
      ).rejects.toThrow('--to-store needs a value')
    })

    it('--github-copy belongs to rotate-deploy-key only', async () => {
      const h = harness()
      await expect(
        main(['verify', '--app', 'umami', '--host', 'h.example.test', '--github-copy'], h.deps, h.print),
      ).rejects.toThrow('--github-copy applies to rotate-deploy-key only')
    })
  })

  it('a rotation past its deadline aborts before gh secret set, with the marker left in place', async () => {
    const h = harness({
      mode: 'static',
      answers: answers(argv => (isCheck(argv) ? {exitCode: 1, stdout: 'INFRA_ROTATION_EXPIRED 601\n'} : undefined)),
    })
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
    const text = h.printed.join('\n')
    expect(text).toContain('FAIL')
    expect(text).toContain('10 minutes')
    expect(text).toContain('--supersede-pending')
    expect(text).toContain('The secret was not changed')
  })

  it('also aborts on its own clock before asking the host: a slow login cannot spend the deadline', async () => {
    const h = harness({mode: 'static', answers: answers()})
    h.deps.now = clockAt((ROTATION_BUDGET_SECONDS + 1) * 1000)
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin', 'login'])
    expect(h.printed.join('\n')).toContain('10 minutes')
  })

  describe('the absolute deadline', () => {
    const budgetMs = ROTATION_BUDGET_SECONDS * 1000
    /** A clock the test moves by hand. */
    const manual = (h: ReturnType<typeof harness>) => {
      const clock = {ms: 1_000_000}
      h.deps.now = () => clock.ms
      return clock
    }
    /** A clock that reads the given values in order, then keeps the last one. */
    const scripted = (h: ReturnType<typeof harness>, readings: number[]) => {
      let index = 0
      h.deps.now = () => readings[Math.min(index++, readings.length - 1)] ?? 0
    }

    it('a clock that jumps past the deadline while the host check is pending: an OWNED answer no longer sets the secret, and the marker stays', async () => {
      let clock: {ms: number} | undefined
      const h = harness({
        mode: 'static',
        answers: answers(argv => {
          if (!isCheck(argv)) return undefined
          // The workstation is suspended while the check is in flight; the host still answers that it owns the marker.
          if (clock !== undefined) clock.ms += budgetMs + 1
          return {exitCode: 0, stdout: 'INFRA_ROTATION_OWNED 30\n'}
        }),
      })
      clock = manual(h)
      expect(await rotate(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
      expect(h.calls.some(call => call.argv[0] === 'gh')).toBe(false)
      const text = h.printed.join('\n')
      expect(text).toContain('FAIL')
      expect(text).toContain('10 minutes')
      expect(text).toContain('The secret was not changed')
      expect(text).toContain('--supersede-pending')
      expect(text).not.toContain('PASS')
    })

    it('a clock that passes the deadline between the check and the spawn of gh: gh is never spawned', async () => {
      const h = harness({mode: 'static', answers: answers()})
      // Reads: the start, before the check, after the check, immediately before gh.
      scripted(h, [0, 0, 0, budgetMs + 1])
      expect(await rotate(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
      expect(h.printed.join('\n')).toContain('The secret was not changed')
    })

    it('bounds gh by the time left in the window when that is under 2 minutes', async () => {
      let clock: {ms: number} | undefined
      const h = harness({
        mode: 'static',
        answers: answers(argv => {
          if (isCheck(argv) && clock !== undefined) clock.ms += budgetMs - 60_000
          return undefined
        }),
      })
      clock = manual(h)
      expect(await rotate(h)).toBe(true)
      expect(h.calls.find(call => call.argv[0] === 'gh')?.timeoutMs).toBe(60_000)
    })

    it('leaves gh its full 2 minutes when the window has more than that left', async () => {
      const h = harness({mode: 'static', answers: answers()})
      const clock = manual(h)
      expect(await rotate(h)).toBe(true)
      expect(clock.ms).toBe(1_000_000)
      expect(h.calls.find(call => call.argv[0] === 'gh')?.timeoutMs).toBe(GH_TIMEOUT_MS)
    })

    it('the window ends where the budget does: with exactly the floor left it aborts, with a little more it runs', async () => {
      for (const [left, expected] of [
        [GH_MIN_WINDOW_MS, false],
        [GH_MIN_WINDOW_MS - 1, false],
        [GH_MIN_WINDOW_MS + 1, true],
      ] as const) {
        let clock: {ms: number} | undefined
        const h = harness({
          mode: 'static',
          answers: answers(argv => {
            if (isCheck(argv) && clock !== undefined) clock.ms += budgetMs - left
            return undefined
          }),
        })
        clock = manual(h)
        expect(await rotate(h)).toBe(expected)
        const gh = h.calls.find(call => call.argv[0] === 'gh')
        expect(gh === undefined).toBe(!expected)
        if (expected) expect(gh?.timeoutMs).toBe(left)
      }
    })

    it('a rotation that gh could not finish inside its window leaves the marker and says so', async () => {
      const h = harness({mode: 'static', answers: answers(argv => (argv[0] === 'gh' ? {exitCode: 124} : undefined))})
      expect(await rotate(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh'])
      expect(h.printed.join('\n')).toContain('it timed out')
    })
  })

  it('the original rotation finds its marker replaced and reports FAIL, never PASS, when the check cannot find it', async () => {
    const other = `SHA256:${'S'.repeat(43)}`
    const h = harness({
      mode: 'static',
      answers: answers(argv =>
        isCheck(argv) ? {exitCode: 1, stdout: `INFRA_ROTATION_LOST ${other} ${START + 1000}\n`} : undefined,
      ),
    })
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
    expect(h.printed.join('\n')).toContain('superseded or cleared')
    expect(h.printed.join('\n')).not.toContain('PASS')
  })

  it('finds its marker replaced at the very end: FAIL, with the secret already set and what to do next', async () => {
    const h = harness({
      mode: 'static',
      answers: answers(argv =>
        isComplete(argv)
          ? {exitCode: 1, stdout: `INFRA_ROTATION_LOST SHA256:${'S'.repeat(43)} ${START + 5}\n`}
          : undefined,
      ),
    })
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
    const text = h.printed.join('\n')
    expect(text).toContain('superseded or cleared')
    expect(text).toContain('GitHub may hold this key or another')
    expect(text).toContain('--supersede-pending')
    expect(text).not.toContain('PASS')
  })

  it('a marker that is simply gone at the end is the same failure', async () => {
    const h = harness({
      mode: 'static',
      answers: answers(argv => (isComplete(argv) ? {exitCode: 1, stdout: 'INFRA_ROTATION_LOST\n'} : undefined)),
    })
    expect(await rotate(h)).toBe(false)
    expect(h.printed.join('\n')).not.toContain('PASS')
  })

  it.each([
    ['an error', {exitCode: 1, stderr: 'HTTP 403'}],
    ['a timeout', {exitCode: 124, stderr: 'killed after the deadline'}],
  ])(
    'an ambiguous gh secret set (%s) keeps the marker and says only a superseding rotation can settle it',
    async (_name, result) => {
      const h = harness({mode: 'static', answers: answers(argv => (argv[0] === 'gh' ? result : undefined))})
      expect(await rotate(h)).toBe(false)
      expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh'])
      const text = h.printed.join('\n')
      expect(text).toMatch(/GitHub may hold the new key \(SHA256:\S+\) or the old one/)
      expect(text).toContain('--supersede-pending')
      expect(text).toContain('15 minutes')
      expect(text).not.toContain('rotation-clear')
    },
  )

  it('--supersede-pending runs the superseding begin step, then a normal rotation, and says what it replaced', async () => {
    const replaced = `SHA256:${'R'.repeat(43)}`
    const h = harness({
      mode: 'static',
      answers: answers((argv, stdin) =>
        isSupersedeBegin(argv)
          ? {
              exitCode: 0,
              stdout: `INFRA_ROTATION_PENDING ${fpOf(stdin ?? '')} ${START}\nINFRA_ROTATION_SUPERSEDED ${replaced}\nINFRA_DEPLOYKEY_ADDED\n`,
            }
          : undefined,
      ),
    })
    expect(await rotate(h, {supersede: true})).toBe(true)
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check', 'gh', 'complete'])
    expect(h.calls.find(call => stepName(call) === 'begin')?.argv.at(-1)).toBe(
      remoteScript(renderRotationBeginScript(undefined, {supersede: true})),
    )
    const text = h.printed.join('\n')
    expect(text).toContain(replaced)
    expect(text).toContain('keys retire')
    expect(text).toContain('PASS')
  })

  it('without --supersede-pending the plain begin step is used, and the flag is never implied', async () => {
    const h = harness({mode: 'static', answers: answers()})
    await rotate(h)
    expect(h.calls.find(call => stepName(call) === 'begin')?.argv.at(-1)).toBe(
      remoteScript(renderRotationBeginScript()),
    )
  })

  it('supersede is refused inside the window: the message says how long to wait and nothing else runs', async () => {
    const fp = `SHA256:${'F'.repeat(43)}`
    const h = harness({
      mode: 'static',
      answers: answers(argv =>
        isSupersedeBegin(argv) ? {exitCode: 1, stdout: `INFRA_ROTATION_TOO_FRESH ${fp} 120\n`} : undefined,
      ),
    })
    expect(await rotate(h, {supersede: true})).toBe(false)
    expect(steps(h.calls)).toEqual(['begin'])
    const text = h.printed.join('\n')
    expect(text).toContain(fp)
    expect(text).toContain('still inside its window')
    expect(text).toContain(String(ROTATION_SUPERSEDE_AFTER_SECONDS - 120 + 1))
    expect(text).toContain('The secret was not changed')
  })

  it('refuses to start over a pending rotation without the flag, naming it and the one way out', async () => {
    const pending = `SHA256:${'P'.repeat(43)}`
    const h = harness({
      mode: 'static',
      answers: answers(argv =>
        isBegin(argv) ? {exitCode: 1, stdout: `INFRA_ROTATION_PENDING_OTHER ${pending}\n`} : undefined,
      ),
    })
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin'])
    const text = h.printed.join('\n')
    expect(text).toContain(pending)
    expect(text).toContain('--supersede-pending')
    expect(text).not.toContain('rotation-clear')
  })

  it('stops, and leaves the secret alone, when another change holds the authorized_keys lock', async () => {
    const h = harness({
      mode: 'static',
      answers: answers(argv => (isBegin(argv) ? {exitCode: 75, stdout: 'INFRA_KEYS_LOCK_BUSY\n'} : undefined)),
    })
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin'])
    expect(h.printed.join('\n')).toContain('another change to authorized_keys')
  })

  it.each([
    ['says the key is bad', {exitCode: 1, stdout: 'INFRA_DEPLOYKEY_BAD_KEY\n'}],
    ['fails', {exitCode: 255}],
    ['answers with no sentinel', {exitCode: 0, stdout: 'hello\n'}],
    ['reports success with no pending line', {exitCode: 0, stdout: 'INFRA_DEPLOYKEY_ADDED\n'}],
    [
      'reports a pending line with no start time',
      {exitCode: 0, stdout: `INFRA_ROTATION_PENDING SHA256:${'Z'.repeat(43)}\nINFRA_DEPLOYKEY_ADDED\n`},
    ],
    [
      'reports a different key as pending',
      {exitCode: 0, stdout: `INFRA_ROTATION_PENDING SHA256:${'Z'.repeat(43)} ${START}\nINFRA_DEPLOYKEY_ADDED\n`},
    ],
  ])('does not touch the secret when the begin step %s', async (_name, answer) => {
    const h = harness({mode: 'static', answers: answers(argv => (isBegin(argv) ? answer : undefined))})
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin'])
    expect(h.printed.join('\n')).toContain('The secret was not changed')
  })

  it('keeps the marker when the new key cannot log in, and says how to settle it', async () => {
    const h = harness({mode: 'static', answers: answers(argv => (isLogin(argv) ? {exitCode: 255} : undefined))})
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin', 'login'])
    const text = h.printed.join('\n')
    expect(text).toContain('authorized and unused')
    expect(text).toContain('--supersede-pending')
  })

  it('keeps the marker when the connection drops after the proof, and never reaches the secret', async () => {
    const h = harness({
      mode: 'static',
      answers: answers(argv => {
        if (isCheck(argv)) throw new Error('connection reset')
        return undefined
      }),
    })
    await expect(rotate(h)).rejects.toThrow('connection reset')
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
  })

  it('an unreadable answer from the check is a failure, not a pass', async () => {
    const h = harness({
      mode: 'static',
      answers: answers(argv => (isCheck(argv) ? {exitCode: 0, stdout: 'hello\n'} : undefined)),
    })
    expect(await rotate(h)).toBe(false)
    expect(steps(h.calls)).toEqual(['begin', 'login', 'check'])
  })

  it('puts no private key byte in any argv or any printed line, and removes the temp directory', async () => {
    let privateKey = ''
    let keyDirectory = ''
    const h = harness({
      mode: 'static',
      answers: answers((argv, stdin) => {
        if (argv[0] === 'gh') privateKey = stdin ?? ''
        const identity = argv.indexOf('-i')
        if (identity !== -1) keyDirectory = (argv[identity + 1] ?? '').replace(/\/id$/, '')
        return undefined
      }),
    })
    await rotate(h)
    const body = privateKey.split('\n').find(line => line !== '' && !line.startsWith('-----')) ?? ''
    expect(body.length).toBeGreaterThan(20)
    expect(JSON.stringify(h.calls.map(call => call.argv))).not.toContain(body)
    expect(h.printed.join('\n')).not.toContain(body)
    expect(h.printed.join('\n')).not.toContain('PRIVATE KEY')
    expect(keyDirectory).toStartWith(sandbox)
    expect(existsSync(keyDirectory)).toBe(false)
  })

  it('has no rotation-clear: the way out of a stale marker is a superseding rotation', async () => {
    const h = harness()
    await expect(
      main(['keys', 'rotation-clear', '--app', 'gateway', '--host', 'h.example.test'], h.deps, h.print),
    ).rejects.toThrow('keys takes list or retire')
    expect(h.calls).toHaveLength(0)
  })

  it('--plan names the flag and runs nothing', async () => {
    const h = harness()
    expect(
      await main(
        ['rotate-deploy-key', '--app', 'gateway', '--host', 'h.example.test', '--supersede-pending', '--plan'],
        h.deps,
        h.print,
      ),
    ).toBe(true)
    expect(h.calls).toHaveLength(0)
    expect(h.printed.join('\n')).toContain('supersedes a pending rotation')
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
    // A host whose machine-id changed after journald started writes under the old ID; --merge reads every journal.
    expect(script).toContain('journalctl --merge ')
    // The local deploy's cursor and `logins --after-cursor` must read the same journals, or one finds what the other cannot.
    const scope = 'journalctl --merge -u ssh -u sshd '
    expect(script).toContain(scope)
    expect(renderCursorScript()).toContain(scope)
    expect(script).not.toMatch(/\b(rm|mv|cp|tee|chmod|systemctl)\b/)
    expect(script.replace('2>/dev/null', '')).not.toContain('>')
    expect(() => renderLoginsScript(0)).toThrow('minutes')
    expect(() => renderLoginsScript(10.5)).toThrow('minutes')
    expect(() => renderLoginsScript(100_000)).toThrow('minutes')
  })

  it('reads the journal from an absolute time, in UTC, when given one: a login before it is never in the window', () => {
    const script = renderLoginsScript({since: '2026-12-09T17:04:05Z'})
    expect(script).toContain('--since "2026-12-09 17:04:05 UTC"')
    expect(script).not.toMatch(/-\d+ min/)
    expect(script).not.toMatch(/\b(rm|mv|cp|tee|chmod|systemctl)\b/)
  })

  it.each([
    '2026-12-09T17:04:05',
    '2026-12-09 17:04:05 UTC',
    '2026-12-09T17:04Z',
    '2026-13-09T17:04:05Z',
    '2026-12-32T17:04:05Z',
    '2026-12-09T25:04:05Z',
    '2026-12-09T17:04:05Z"; reboot; "',
    '$(id)',
    '',
  ])('refuses a --since that is not an exact UTC timestamp: %p', since => {
    expect(() => renderLoginsScript({since})).toThrow('--since')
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

  describe("--after-cursor: the host's own journal position, which a skewed clock cannot move", () => {
    const CURSOR = 's=0a1b2c;i=1f4;b=9e8d7c;m=3c2b1a;t=5f3e;x=77aa'
    const remoteOf = (h: ReturnType<typeof harness>) => h.calls.map(call => call.argv.at(-1) ?? '').join('\n')

    it('renders journalctl --after-cursor, and no time at all', () => {
      const script = renderLoginsScript({afterCursor: CURSOR})
      expect(script).toContain(`--after-cursor "${CURSOR}"`)
      expect(script).not.toContain('--since')
      expect(script).not.toMatch(/\b(rm|mv|cp|tee|chmod|systemctl)\b/)
    })

    it.each(['', 'x', 's=1;"; reboot; "', '$(id)', 's=1;i=2\nrm', 'a'.repeat(400)])(
      "refuses a cursor a shell would read or that is not systemd's: %p",
      cursor => {
        expect(() => renderLoginsScript({afterCursor: cursor})).toThrow('--after-cursor')
      },
    )

    it('asks the host for the journal after the cursor and says so', async () => {
      const h = harness({answers: answer(own, deploy)})
      expect(await checkLogins('umami', 'h.example.test', {afterCursor: CURSOR}, SERIAL, h.deps, h.print)).toBe(true)
      expect(remoteOf(h)).toContain(`--after-cursor "${CURSOR}"`)
      expect(h.printed.join('\n')).toContain('after the journal cursor')
    })

    it('still fails when a static key logged in after the cursor', async () => {
      const h = harness({answers: answer(own, deploy, staticLogin)})
      expect(await checkLogins('umami', 'h.example.test', {afterCursor: CURSOR}, SERIAL, h.deps, h.print)).toBe(false)
      expect(h.printed.join('\n')).toContain('static key')
    })

    it("regression: a workstation clock behind the host's no longer hides a static login next to the start", async () => {
      // The host's journal, in the host's own order and time. The host runs 2 seconds AHEAD of the workstation.
      const journal = [
        {at: '2026-12-09T17:04:04Z', line: own}, // the deploy's reading login: the cursor names the position after it
        {at: '2026-12-09T17:04:08Z', line: staticLogin}, // a static login just after the start
        {at: '2026-12-09T17:04:09Z', line: deploy}, // the deploy's certificate login
      ]
      // The host answers for the window the command names: by its own time for `--since`, by position for a cursor.
      const hostAnswer = (argv: string[]) => {
        const remote = argv.at(-1) ?? ''
        const since = /--since "(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC"/.exec(remote)
        const seen = remote.includes('--after-cursor')
          ? journal.slice(1)
          : journal.filter(entry => since !== null && Date.parse(entry.at) >= Date.parse(`${since[1]}T${since[2]}Z`))
        return {
          exitCode: 0,
          stdout: `${seen.map(entry => `INFRA_LOGIN ${entry.line}`).join('\n')}\nINFRA_LOGINS_DONE\n`,
        }
      }
      // The workstation read 17:04:07 as the start (the host's clock said 17:04:09 then): the static login of 17:04:08 is
      // before it on the host's clock, so the old rule's window drops it and the check passes.
      const oldRule = harness({answers: hostAnswer})
      expect(
        await checkLogins(
          'umami',
          'h.example.test',
          {since: '2026-12-09T17:04:09Z'},
          SERIAL,
          oldRule.deps,
          oldRule.print,
        ),
      ).toBe(true)
      // The host's own position puts the static login after the start, and the check fails.
      const cursor = harness({answers: hostAnswer})
      expect(
        await checkLogins('umami', 'h.example.test', {afterCursor: CURSOR}, SERIAL, cursor.deps, cursor.print),
      ).toBe(false)
      expect(cursor.printed.join('\n')).toContain('static key')
    })

    it('a preflight login that reaches the journal after the cursor does not prove the deploy connected', async () => {
      // The preflight signed its own certificate (serial 111), so its delayed 'Accepted' line has a serial the deploy does
      // not carry. The deploy (serial 222) never connected: the journal after the cursor holds only the preflight's line.
      const preflight = login('111', `SHA256:${'P'.repeat(43)}`)
      const h = harness({answers: answer(own, preflight)})
      expect(await checkLogins('umami', 'h.example.test', {afterCursor: CURSOR}, '222', h.deps, h.print)).toBe(false)
      const text = h.printed.join('\n')
      expect(text).toContain('FAIL no login of the certificate with serial 222')
      expect(text).toContain('111')
      // Checked against the preflight's own serial the same journal would pass: the old shared-serial flow could not tell.
      const old = harness({answers: answer(own, preflight)})
      expect(await checkLogins('umami', 'h.example.test', {afterCursor: CURSOR}, '111', old.deps, old.print)).toBe(true)
    })

    it('is reached as `logins --serial N --after-cursor C`, and refuses combining it with --since or --minutes', async () => {
      const h = harness({answers: answer(own, deploy)})
      const base = ['logins', '--app', 'umami', '--host', 'h.example.test', '--serial', SERIAL]
      expect(await main([...base, '--after-cursor', CURSOR], h.deps, h.print)).toBe(true)
      expect(remoteOf(h)).toContain(`--after-cursor "${CURSOR}"`)
      await expect(
        main([...base, '--after-cursor', CURSOR, '--since', '2026-12-09T17:04:05Z'], h.deps, h.print),
      ).rejects.toThrow('one window')
      await expect(main([...base, '--after-cursor', CURSOR, '--minutes', '5'], h.deps, h.print)).rejects.toThrow(
        'one window',
      )
      await expect(main([...base, '--after-cursor', 'bad cursor'], h.deps, h.print)).rejects.toThrow('--after-cursor')
    })

    it('--plan shows the cursor window and runs nothing', async () => {
      const h = harness()
      const base = [
        'logins',
        '--app',
        'umami',
        '--host',
        'h.example.test',
        '--serial',
        SERIAL,
        '--after-cursor',
        CURSOR,
      ]
      expect(await main([...base, '--plan'], h.deps, h.print)).toBe(true)
      expect(h.calls).toHaveLength(0)
      expect(h.printed.join('\n')).toContain('--after-cursor')
    })
  })

  describe('--since: the time the deploy started', () => {
    const SINCE = '2026-12-09T17:04:05Z'
    const remoteOf = (h: ReturnType<typeof harness>) => h.calls.map(call => call.argv.at(-1) ?? '').join('\n')

    it('asks the host for the journal from that time, and says so', async () => {
      const h = harness({answers: answer(own, deploy)})
      expect(await checkLogins('umami', 'h.example.test', {since: SINCE}, SERIAL, h.deps, h.print)).toBe(true)
      expect(remoteOf(h)).toContain('--since "2026-12-09 17:04:05 UTC"')
      expect(remoteOf(h)).not.toMatch(/-\d+ min/)
      expect(h.printed.join('\n')).toContain(`since ${SINCE}`)
    })

    it('still fails when a static key logged in after the deploy started (the host answers for that window only)', async () => {
      const h = harness({answers: answer(own, deploy, staticLogin)})
      expect(await checkLogins('umami', 'h.example.test', {since: SINCE}, SERIAL, h.deps, h.print)).toBe(false)
      expect(h.printed.join('\n')).toContain('static key')
    })

    it('does not see the static login of a rotation that finished before the deploy started', async () => {
      // The host's journal, cut at the window's start: the answer is a function of the requested window.
      const journal = [
        {at: '2026-12-09T16:58:00Z', line: staticLogin},
        {at: '2026-12-09T17:04:30Z', line: deploy},
      ]
      const h = harness({
        answers: argv => {
          const since = /--since "(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC"/.exec(argv.at(-1) ?? '')
          const from = since === null ? 0 : Date.parse(`${since[1]}T${since[2]}Z`)
          const seen = journal.filter(entry => Date.parse(entry.at) >= from).map(entry => entry.line)
          return {
            exitCode: 0,
            stdout: `${[own, ...seen].map(line => `INFRA_LOGIN ${line}`).join('\n')}\nINFRA_LOGINS_DONE\n`,
          }
        },
      })
      expect(await checkLogins('umami', 'h.example.test', {since: SINCE}, SERIAL, h.deps, h.print)).toBe(true)
      // Without it (the old ten-minute window) the same rotation's static login is in the window and fails the check.
      const old = harness({answers: answer(own, staticLogin, deploy)})
      expect(await run(old)).toBe(false)
    })

    it('is reached as `logins --serial N --since T`, refuses --minutes beside it, and bad values', async () => {
      const h = harness({answers: answer(own, deploy)})
      const base = ['logins', '--app', 'umami', '--host', 'h.example.test', '--serial', SERIAL]
      expect(await main([...base, '--since', SINCE], h.deps, h.print)).toBe(true)
      expect(remoteOf(h)).toContain('--since "2026-12-09 17:04:05 UTC"')
      await expect(main([...base, '--since', SINCE, '--minutes', '5'], h.deps, h.print)).rejects.toThrow('--minutes')
      await expect(main([...base, '--since', 'yesterday'], h.deps, h.print)).rejects.toThrow('--since')
    })

    it('--plan shows the since window and runs nothing', async () => {
      const h = harness()
      const base = ['logins', '--app', 'umami', '--host', 'h.example.test', '--serial', SERIAL, '--since', SINCE]
      expect(await main([...base, '--plan'], h.deps, h.print)).toBe(true)
      expect(h.calls).toHaveLength(0)
      expect(h.printed.join('\n')).toContain('--since "2026-12-09 17:04:05 UTC"')
    })
  })

  it('works through the real argument path', async () => {
    const h = harness({answers: answer(deploy)})
    expect(
      await main(['logins', '--app', 'umami', '--host', 'h.example.test', '--serial', SERIAL], h.deps, h.print),
    ).toBe(true)
  })
})

describe('static-refused', () => {
  const FP = (letter: string): string => `SHA256:${letter.repeat(43)}`
  const AGENT = '/tmp/ws-agent.sock'
  const PRIVATE_MARKER = 'PRIVATE-KEY-BYTES-MUST-NOT-APPEAR'

  /** What the host's authorized_keys holds, as `keys list` prints it. */
  const listing = (...fingerprints: string[]): {exitCode: number; stdout: string} => ({
    exitCode: 0,
    stdout: `${fingerprints.map(fp => `INFRA_KEY 256 ${fp} comment (ED25519)`).join('\n')}${fingerprints.length > 0 ? '\n' : ''}INFRA_KEYS_DONE\n`,
  })
  const isListing = (argv: string[]): boolean => (argv.at(-1) ?? '').includes('INFRA_KEYS_DONE')
  const isAttempt = (argv: string[]): boolean => argv[0] === 'ssh' && argv.at(-1) === 'true'
  const agentLines = (...fingerprints: string[]): string =>
    `${fingerprints.map(fp => `256 ${fp} agent-key (ED25519)`).join('\n')}\n`

  /** A workstation: an agent holding `agent` keys, ssh -G naming `identityFiles`, and a real HOME in the sandbox. */
  const workstation = (options: {
    agent?: string[] | 'unreachable' | 'none'
    /** The agent's raw answer, for the cases the fixtures above do not cover. */
    agentRaw?: {exitCode: number; stdout?: string; stderr?: string}
    sources?: {exitCode: number; stdout?: string; stderr?: string}
    identityFiles?: string[]
    identityAgent?: string
    host?: ReturnType<typeof listing>
    attempt?: {exitCode: number; stderr?: string; stdout?: string}
    keygen?: (argv: string[]) => {exitCode: number; stdout?: string; stderr?: string} | undefined
    env?: Record<string, string>
  }) => {
    const sshAddSockets: (string | undefined)[] = []
    const h = harness({
      answers: (argv, _stdin) => {
        if (argv[0] === 'ssh' && argv.includes('-G')) {
          const lines = [
            ...(options.identityFiles ?? []).map(file => `identityfile ${file}`),
            ...(options.identityAgent === undefined ? [] : [`identityagent ${options.identityAgent}`]),
          ]
          return {exitCode: 0, stdout: `${lines.join('\n')}\n`}
        }
        if (argv[0] === 'ssh-add') {
          return {exitCode: 99, stderr: 'ssh-add must be reached through its seam'}
        }
        // One script reads the host's key sources and its authorized_keys: the sources first, the listing only if clean.
        if (isListing(argv)) {
          const asked = withSources(() => options.host ?? listing(), options.sources ?? CLEAN_SOURCES)
          return asked(argv, undefined)
        }
        if (isAttempt(argv)) return options.attempt ?? {exitCode: 255, stderr: 'root@h: Permission denied (publickey).'}
        return {exitCode: 0}
      },
    })
    const baseExec = h.deps.exec
    if (baseExec === undefined) throw new Error('the harness has an exec')
    h.deps.exec = async (argv, request) => {
      if (argv[0] === 'ssh-add') {
        h.calls.push({argv, stdin: request.stdin, env: request.env, timeoutMs: request.timeoutMs})
        sshAddSockets.push(request.env.SSH_AUTH_SOCK)
        const agent = options.agent ?? 'none'
        if (options.agentRaw !== undefined) {
          return {
            exitCode: options.agentRaw.exitCode,
            stdout: options.agentRaw.stdout ?? '',
            stderr: options.agentRaw.stderr ?? '',
          }
        }
        if (agent === 'unreachable')
          return {exitCode: 2, stdout: '', stderr: 'Could not open a connection to your authentication agent.'}
        if (agent === 'none' || agent.length === 0)
          return {exitCode: 1, stdout: 'The agent has no identities.\n', stderr: ''}
        return {exitCode: 0, stdout: agentLines(...agent), stderr: ''}
      }
      if (argv[0] === 'ssh-keygen' && options.keygen !== undefined) {
        const replaced = options.keygen(argv)
        if (replaced !== undefined) {
          h.calls.push({argv, stdin: request.stdin, env: request.env, timeoutMs: request.timeoutMs})
          return {exitCode: replaced.exitCode, stdout: replaced.stdout ?? '', stderr: replaced.stderr ?? ''}
        }
      }
      return baseExec(argv, request)
    }
    h.deps.env = {
      PATH: '/usr/bin:/bin',
      HOME: sandbox,
      ...(options.agent === undefined || options.agent === 'none' ? {} : {SSH_AUTH_SOCK: AGENT}),
      ...options.env,
    }
    return {h, sshAddSockets}
  }

  /** Real keys under the sandbox's ~/.ssh, as `ssh-keygen` made them. */
  const homeKey = async (name: string, options: {pub?: boolean} = {}): Promise<TestKey & {path: string}> => {
    mkdirSync(join(sandbox, '.ssh'), {recursive: true})
    const path = join(sandbox, '.ssh', name)
    await spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path])
    const line = readFileSync(`${path}.pub`, 'utf8').trim()
    const printed = await spawn(['ssh-keygen', '-lf', `${path}.pub`])
    if (options.pub === false) rmSync(`${path}.pub`)
    return {line, fingerprint: printed.stdout.split(/\s+/)[1] ?? '', path}
  }
  const run = (h: ReturnType<typeof harness>) => checkStaticRefused('umami', 'h.example.test', h.deps, h.print)

  it('passes on a crowded agent: the comparison is the proof, and the login attempt that hit MaxAuthTries does not stand in the way', async () => {
    const ws = await homeKey('id_ed25519')
    const agent = Array.from({length: 15}, (_, i) => FP(String.fromCharCode(65 + i)))
    const {h} = workstation({
      agent,
      host: listing(FP('Z'), FP('Y')),
      attempt: {exitCode: 255, stderr: 'Received disconnect from 1.2.3.4 port 22:2: Too many authentication failures'},
    })
    expect(await run(h)).toBe(true)
    const text = h.printed.join('\n')
    expect(text).toContain('PASS')
    expect(text).toContain(`${agent.length + 1} workstation key fingerprint(s)`)
    expect(text).toContain('none is in')
    expect(text).toContain('Too many authentication failures')
    expect(text).toContain('not needed')
    expect(ws.fingerprint).toStartWith('SHA256:')
  })

  it('fails and names the source when an ssh-agent key is authorized on the host', async () => {
    const {h} = workstation({agent: [FP('A'), FP('B')], host: listing(FP('B'), FP('Z'))})
    expect(await run(h)).toBe(false)
    const text = h.printed.join('\n')
    expect(text).toContain('FAIL')
    expect(text).toContain(FP('B'))
    expect(text).toContain(`ssh-agent ${AGENT}`)
    expect(text).not.toContain(FP('A'))
  })

  it('fails and names the file when a default identity file is authorized on the host', async () => {
    const ws = await homeKey('id_ed25519')
    const {h} = workstation({agent: 'none', host: listing(ws.fingerprint)})
    h.deps.env = {...h.deps.env, SSH_AUTH_SOCK: ''}
    expect(await run(h)).toBe(false)
    const text = h.printed.join('\n')
    expect(text).toContain(ws.fingerprint)
    expect(text).toContain(join(sandbox, '.ssh', 'id_ed25519'))
  })

  it('compares the public key beside a private key and never prints a private key', async () => {
    const ws = await homeKey('id_ed25519')
    writeFileSync(ws.path, `${PRIVATE_MARKER}\n`, {mode: 0o600})
    const {h} = workstation({agent: [FP('A')], host: listing(ws.fingerprint)})
    expect(await run(h)).toBe(false)
    expect(h.printed.join('\n')).not.toContain(PRIVATE_MARKER)
    expect(JSON.stringify(h.calls.map(call => call.argv))).not.toContain(PRIVATE_MARKER)
    // The private file itself is never handed to ssh-keygen when its .pub is there.
    expect(
      h.calls.filter(call => call.argv[0] === 'ssh-keygen').every(call => call.argv.at(-1)?.endsWith('.pub')),
    ).toBe(true)
  })

  it('reads the identity files and the agent the ssh config names, not only the defaults', async () => {
    mkdirSync(join(sandbox, 'keys'), {recursive: true})
    const path = join(sandbox, 'keys', 'work')
    await spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'work', '-f', path])
    const fingerprint = (await spawn(['ssh-keygen', '-lf', `${path}.pub`])).stdout.split(/\s+/)[1] ?? ''
    const {h, sshAddSockets} = workstation({
      agent: [FP('A')],
      identityFiles: [path],
      identityAgent: '/tmp/config-agent.sock',
      host: listing(fingerprint),
    })
    expect(await run(h)).toBe(false)
    expect(h.printed.join('\n')).toContain(path)
    // Both the shell's agent and the config's are asked.
    expect(sshAddSockets).toEqual([AGENT, '/tmp/config-agent.sock'])
  })

  it('does not treat IdentityAgent none or the SSH_AUTH_SOCK keyword as an extra agent', async () => {
    for (const identityAgent of ['none', 'SSH_AUTH_SOCK', '$SSH_AUTH_SOCK']) {
      const {h, sshAddSockets} = workstation({agent: [FP('A')], identityAgent, host: listing(FP('Z'))})
      expect(await run(h)).toBe(true)
      expect(sshAddSockets).toEqual([AGENT])
    }
  })

  it('fails as inconclusive when it finds no workstation key at all: nothing was compared', async () => {
    const {h} = workstation({agent: 'none', host: listing(FP('Z'))})
    expect(await run(h)).toBe(false)
    const text = h.printed.join('\n')
    expect(text).toContain('no workstation key')
    expect(text).toContain('Load the keys you are about to delete')
    expect(h.calls.some(call => isListing(call.argv))).toBe(false)
  })

  it('fails closed when an agent is set but cannot be reached', async () => {
    const {h} = workstation({agent: 'unreachable', host: listing(FP('Z'))})
    h.deps.env = {...h.deps.env, SSH_AUTH_SOCK: AGENT}
    expect(await run(h)).toBe(false)
    expect(h.printed.join('\n')).toContain('could not be read')
  })

  it('fails closed when a key file cannot be fingerprinted: it might be the authorized one', async () => {
    await homeKey('id_ed25519', {pub: false})
    writeFileSync(join(sandbox, '.ssh', 'id_ed25519'), `${PRIVATE_MARKER}\n`, {mode: 0o600})
    const {h} = workstation({
      agent: [FP('A')],
      host: listing(FP('Z')),
      keygen: argv => (argv.at(-1)?.endsWith('id_ed25519') ? {exitCode: 255, stderr: 'invalid format'} : undefined),
    })
    expect(await run(h)).toBe(false)
    const text = h.printed.join('\n')
    expect(text).toContain('could not be read')
    expect(text).toContain(join(sandbox, '.ssh', 'id_ed25519'))
    expect(text).not.toContain(PRIVATE_MARKER)
  })

  it('fails closed on an incomplete or partly unreadable listing from the host', async () => {
    for (const host of [
      {exitCode: 255, stdout: ''},
      {exitCode: 0, stdout: `INFRA_KEY 256 ${FP('Z')} c (ED25519)\n`},
      {exitCode: 0, stdout: `INFRA_KEY 256 ${FP('Z')} c (ED25519)\nINFRA_KEY_UNREADABLE\nINFRA_KEYS_DONE\n`},
    ]) {
      const {h} = workstation({agent: [FP('A')], host})
      expect(await run(h)).toBe(false)
      expect(h.printed.join('\n')).toContain('FAIL')
    }
  })

  it('fails when the login attempt is accepted, whatever the comparison said', async () => {
    const {h} = workstation({agent: [FP('A')], host: listing(FP('Z')), attempt: {exitCode: 0, stdout: ''}})
    expect(await run(h)).toBe(false)
    expect(h.printed.join('\n')).toContain('accepted a login')
  })

  it('reaches the host with a certificate for the listing, and offers the workstation its own way in for the attempt', async () => {
    const {h} = workstation({agent: [FP('A')], host: listing(FP('Z'))})
    await run(h)
    expect(h.opens).toHaveLength(1)
    expect(h.opens[0]?.forceCertificate).toBe(true)
    expect(cleanups.count).toBe(1)
    const attempt = h.calls.find(call => isAttempt(call.argv))
    expect(attempt?.argv).not.toContain('-i')
    expect(attempt?.argv).not.toContain('/dev/null')
    expect(attempt?.argv).toContain('BatchMode=yes')
    expect(attempt?.env.SSH_AUTH_SOCK).toBe(AGENT)
    // Nothing the tool reads from the workstation reaches the host: only the listing script and the attempt do.
    const remote = h.calls.filter(call => call.argv[0] === 'ssh' && !call.argv.includes('-G'))
    // One connection reads the key sources and the listing; the other is the attempt.
    expect(remote).toHaveLength(2)
  })

  it('says what it compared: counts and sources, never key material', async () => {
    const ws = await homeKey('id_ed25519')
    const {h} = workstation({agent: [FP('A'), FP('B')], host: listing(FP('Z'))})
    await run(h)
    const text = h.printed.join('\n')
    expect(text).toContain('3 workstation key fingerprint(s)')
    expect(text).toContain('2 from the ssh-agent')
    expect(text).toContain('1 from key files')
    expect(text).not.toContain('ssh-ed25519 ')
    expect(text).not.toContain(ws.line)
  })

  describe('what counts as an empty workstation, and what is inconclusive', () => {
    const TOO_MANY = {
      exitCode: 255,
      stderr: 'Received disconnect from 1.2.3.4 port 22:2: Too many authentication failures',
    }
    // Each case sits beside another readable key and a login attempt that proved nothing, so only the inconclusive
    // source can be why the check failed.
    const beside = async (options: Parameters<typeof workstation>[0]) => {
      const ws = await homeKey('id_ed25519')
      const {h} = workstation({host: listing(FP('Z')), attempt: TOO_MANY, ...options})
      const passed = await run(h)
      return {passed, text: h.printed.join('\n'), ws, h}
    }

    it('a missing ~/.ssh is empty, and the agent and the config files still count', async () => {
      const {h} = workstation({agent: [FP('A')], host: listing(FP('Z')), attempt: TOO_MANY})
      expect(await run(h)).toBe(true)
    })

    it('an unreadable ~/.ssh is inconclusive and named', async () => {
      writeFileSync(join(sandbox, '.ssh'), 'not a directory')
      const {h} = workstation({agent: [FP('A')], host: listing(FP('Z')), attempt: TOO_MANY})
      expect(await run(h)).toBe(false)
      const text = h.printed.join('\n')
      expect(text).toContain('FAIL')
      expect(text).toContain(join(sandbox, '.ssh'))
    })

    it('an agent that says it has no identities, exactly, is empty', async () => {
      const {passed} = await beside({agent: 'none'})
      expect(passed).toBe(true)
    })

    it('an exit 1 with any other message is inconclusive and names the agent', async () => {
      const {passed, text} = await beside({
        agent: [],
        agentRaw: {exitCode: 1, stdout: '', stderr: 'agent refused to talk'},
        env: {SSH_AUTH_SOCK: AGENT},
      })
      expect(passed).toBe(false)
      expect(text).toContain(`ssh-agent ${AGENT}`)
    })

    it('an exit 0 listing with no fingerprint line is inconclusive', async () => {
      const {passed, text} = await beside({
        agent: ['x'],
        agentRaw: {exitCode: 0, stdout: '\n'},
        env: {SSH_AUTH_SOCK: AGENT},
      })
      expect(passed).toBe(false)
      expect(text).toContain(`ssh-agent ${AGENT}`)
    })

    it('an exit 0 listing with a line that is not a fingerprint is inconclusive', async () => {
      const {passed} = await beside({
        agent: ['x'],
        agentRaw: {exitCode: 0, stdout: 'garbage\n'},
        env: {SSH_AUTH_SOCK: AGENT},
      })
      expect(passed).toBe(false)
    })

    it('any other exit from the agent is inconclusive', async () => {
      const {passed} = await beside({
        agent: ['x'],
        agentRaw: {exitCode: 2, stderr: 'no agent'},
        env: {SSH_AUTH_SOCK: AGENT},
      })
      expect(passed).toBe(false)
    })
  })

  describe('an IdentityAgent it cannot resolve', () => {
    const TOO_MANY = {exitCode: 255, stderr: 'Too many authentication failures'}
    it.each(['agent.sock', '.ssh/agent', './agent', '$XDG_RUNTIME_DIR/agent', '/run/user/%i/agent'])(
      'is inconclusive for %p, and names it',
      async value => {
        await homeKey('id_ed25519')
        const {h} = workstation({agent: [FP('A')], identityAgent: value, host: listing(FP('Z')), attempt: TOO_MANY})
        expect(await run(h)).toBe(false)
        const text = h.printed.join('\n')
        expect(text).toContain('FAIL')
        expect(text).toContain(value)
        expect(text).toContain('IdentityAgent')
      },
    )

    it('still ignores none and the SSH_AUTH_SOCK keyword, and takes an absolute path and ~', async () => {
      for (const identityAgent of ['none', 'SSH_AUTH_SOCK', '$SSH_AUTH_SOCK', '/tmp/a.sock', '~/a.sock']) {
        const {h} = workstation({agent: [FP('A')], identityAgent, host: listing(FP('Z')), attempt: TOO_MANY})
        expect(await run(h)).toBe(true)
      }
    })
  })

  describe('IdentityFile values the tool will not guess at', () => {
    const TOO_MANY = {exitCode: 255, stderr: 'Too many authentication failures'}
    const inconclusive = async (identityFiles: string[]) => {
      await homeKey('id_ed25519')
      const {h} = workstation({agent: [FP('A')], identityFiles, host: listing(FP('Z')), attempt: TOO_MANY})
      const passed = await run(h)
      return {passed, text: h.printed.join('\n')}
    }

    it.each(['~/.ssh/keys/%n', '~/.ssh/%d/id', '/keys/%h/id', ['$', '{HOME}/.ssh/work'].join(''), '~/.ssh/%r_key'])(
      'is inconclusive for %p, and names it',
      async value => {
        const {passed, text} = await inconclusive([value])
        expect(passed).toBe(false)
        expect(text).toContain(value.replace(/^~/, sandbox))
      },
    )

    it('is inconclusive for a named file that does not exist', async () => {
      const {passed, text} = await inconclusive(['/nonexistent/keys/work'])
      expect(passed).toBe(false)
      expect(text).toContain('/nonexistent/keys/work')
    })

    it('expands only a leading ~ and then reads the file', async () => {
      mkdirSync(join(sandbox, 'keys'), {recursive: true})
      const path = join(sandbox, 'keys', 'work')
      await spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'work', '-f', path])
      const fingerprint = (await spawn(['ssh-keygen', '-lf', `${path}.pub`])).stdout.split(/\s+/)[1] ?? ''
      const {h} = workstation({
        agent: [FP('A')],
        identityFiles: ['~/keys/work'],
        host: listing(fingerprint),
        attempt: TOO_MANY,
      })
      expect(await run(h)).toBe(false)
      expect(h.printed.join('\n')).toContain(path)
    })

    it('does not mind the identity files ssh always lists when they are absent', async () => {
      const defaults = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_xmss', 'id_dsa'].map(
        name => `~/.ssh/${name}`,
      )
      const {h} = workstation({agent: [FP('A')], identityFiles: defaults, host: listing(FP('Z')), attempt: TOO_MANY})
      expect(await run(h)).toBe(true)
    })
  })

  describe('the host reads keys from somewhere else', () => {
    it.each([
      [
        'a non-empty authorized_keys2',
        {exitCode: 0, stdout: 'INFRA_AKF_EXTRA /root/.ssh/authorized_keys2\nINFRA_AKSRC_DONE\n'},
        '/root/.ssh/authorized_keys2',
      ],
      [
        'an AuthorizedKeysCommand',
        {exitCode: 0, stdout: 'INFRA_AKCMD /usr/bin/fetch\nINFRA_AKSRC_DONE\n'},
        'AuthorizedKeysCommand',
      ],
      ['an answer it cannot read', {exitCode: 1, stdout: ''}, 'could not'],
    ] as const)('fails on %s, even when no workstation fingerprint is authorized', async (_name, sources, text) => {
      const {h} = workstation({agent: [FP('A')], host: listing(FP('Z')), sources})
      expect(await run(h)).toBe(false)
      expect(h.printed.join('\n')).toContain(text)
    })
  })

  it('--plan runs, opens and reads nothing', async () => {
    const {h} = workstation({agent: [FP('A')]})
    expect(
      await main(['static-refused', '--app', 'umami', '--host', 'h.example.test', '--plan'], h.deps, h.print),
    ).toBe(true)
    expect(h.calls).toHaveLength(0)
    expect(h.opens).toHaveLength(0)
    const text = h.printed.join('\n')
    expect(text).toContain('ssh-add -l')
    expect(text).toContain('ssh -G')
    expect(text).toContain('keys list')
  })

  // No --host and no shell variable: the host would come from the store, which a plan never opens. The placeholder must
  // pass this command's own host check, so the plan prints, and it still says where the host will come from.
  it.each([
    ['umami', 'config/hosts'],
    ['vpn', 'vpn/address'],
  ])('--plan with no --host and no env prints the plan for %s without opening the store', async (app, record) => {
    const {h} = workstation({agent: [FP('A')]})
    const opened: unknown[] = []
    h.deps.openStore = async request => {
      opened.push(request)
      return {ok: false, message: 'a plan must not open the store'}
    }
    expect(await main(['static-refused', '--app', app, '--plan'], h.deps, h.print)).toBe(true)
    expect(opened).toEqual([])
    expect(h.calls).toHaveLength(0)
    expect(h.opens).toHaveLength(0)
    const text = h.printed.join('\n')
    expect(text).toContain('ssh -G')
    expect(text).toContain('from-the-store')
    expect(text).toContain(record)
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

function storeFor(h: ReturnType<typeof harness>, records: Record<string, Record<string, unknown>>) {
  const kv = fakeKv({records})
  const transport = createTransport({origin: 'https://vault.example.test', fetch: kv.fetch})
  const opened: {command: string; target: string}[] = []
  h.deps.openStore = async request => {
    opened.push(request)
    return {ok: true, api: (method, path, body) => transport(method, path, {token: 'operator-token-for-tests', body})}
  }
  return {kv, opened}
}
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

  describe('the host from the store when --host and the shell give none', () => {
    const hosts = {UMAMI_DOMAIN: 'metrics.example.test', BROKER_DOMAIN: 'broker.example.test'}

    it('reads config/hosts through the operator session and uses the app field', async () => {
      const h = harness({mode: 'static'})
      const {opened} = storeFor(h, {'config/hosts': hosts})
      await main(['keys', 'list', '--app', 'umami'], h.deps, h.print)
      expect(opened).toEqual([{command: 'cert-cutover host', target: 'umami'}])
      expect(h.calls.length).toBeGreaterThan(0)
      expect(h.calls.every(call => call.argv.includes('root@metrics.example.test'))).toBe(true)
    })

    it('takes broker from its BROKER_DOMAIN when config/hosts holds no BROKER_HOST', async () => {
      const h = harness({mode: 'static'})
      storeFor(h, {'config/hosts': hosts})
      await main(['keys', 'list', '--app', 'broker'], h.deps, h.print)
      expect(h.calls.length).toBeGreaterThan(0)
      expect(h.calls.every(call => call.argv.includes('root@broker.example.test'))).toBe(true)
    })

    it('reads the VPN address from vpn/address, never from config/hosts', async () => {
      const h = harness({mode: 'static', user: 'ubuntu'})
      storeFor(h, {'config/hosts': hosts, 'vpn/address': {VPN_HOST: '203.0.113.9'}})
      await main(['keys', 'list', '--app', 'vpn'], h.deps, h.print)
      expect(h.calls.length).toBeGreaterThan(0)
      expect(h.calls.every(call => call.argv.includes('ubuntu@203.0.113.9'))).toBe(true)
    })

    it('leaves the store alone when --host, the shell or the vault default gives the host', async () => {
      const h = harness({mode: 'static'})
      const {opened} = storeFor(h, {'config/hosts': hosts})
      await main(['keys', 'list', '--app', 'umami', '--host', 'h.example.test'], h.deps, h.print)
      h.deps.env = {...h.deps.env, UMAMI_DOMAIN: 'env.example.test'}
      await main(['keys', 'list', '--app', 'umami'], h.deps, h.print)
      await main(['keys', 'list', '--app', 'vault'], h.deps, h.print)
      expect(opened).toEqual([])
    })

    it('stops, naming the cause and no value, when the store has no host, refuses, or is not open', async () => {
      const h = harness({mode: 'static'})
      storeFor(h, {'config/hosts': {OTHER: 'x.example.test'}})
      await expect(main(['keys', 'list', '--app', 'umami'], h.deps, h.print)).rejects.toThrow('UMAMI_DOMAIN')
      const closed = harness({mode: 'static'})
      closed.deps.openStore = async () => ({ok: false, message: 'Run `infra login`.'})
      await expect(main(['keys', 'list', '--app', 'umami'], closed.deps, closed.print)).rejects.toThrow('infra login')
      const bad = harness({mode: 'static'})
      storeFor(bad, {'config/hosts': {UMAMI_DOMAIN: '-oProxyCommand=x'}})
      await expect(main(['keys', 'list', '--app', 'umami'], bad.deps, bad.print)).rejects.toThrow('Invalid host')
      expect(h.calls).toHaveLength(0)
      expect(closed.calls).toHaveLength(0)
      expect(bad.calls).toHaveLength(0)
    })

    it.each(['install-trust', 'verify', 'rotate-deploy-key', 'keys list', 'expired'])(
      '%s --plan with no host prints the plan with a host that passes the validators',
      async command => {
        const h = harness()
        const {opened} = storeFor(h, {'config/hosts': hosts})
        expect(await main([...command.split(' '), '--app', 'umami', '--plan'], h.deps, h.print)).toBe(true)
        expect(opened).toEqual([])
        expect(h.calls).toHaveLength(0)
        expect(h.printed.join('\n')).toContain('from-the-store')
      },
    )

    it('--plan opens no session and says where the host will come from', async () => {
      const h = harness()
      const {opened} = storeFor(h, {'config/hosts': hosts})
      expect(await main(['keys', 'list', '--app', 'umami', '--plan'], h.deps, h.print)).toBe(true)
      expect(opened).toEqual([])
      expect(h.printed.join('\n')).toContain('config/hosts')
    })
  })

  it('never reads a secret from the process environment: the script has no secret names', () => {
    const text = readFileSync(join(import.meta.dir, 'cert-cutover.ts'), 'utf8')
    expect(text).not.toMatch(/process\.env\.(?!PATH|HOME|GH_TOKEN)\w*(?:KEY|TOKEN|SECRET|PASSWORD)/)
  })
})
