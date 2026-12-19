import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {bootstrapProbe, provision, type ExecResult} from './setup-deploy-user'

// The setup script SSHes into the Mail-in-a-Box host as root. These tests give it a fake host: `exec` answers each remote
// command from a small state (the user, the site directory, the bootstrap key pair, `authorized_keys`) and writes nothing
// anywhere else, so no host is reached.

const ROTATED = 'ssh-ed25519 AAAArotated deploy-kw 2026-12-17'
const BOOTSTRAP = 'ssh-ed25519 AAAAbootstrap deploy-kw@box'

interface HostState {
  user: boolean
  site: boolean
  /** The bootstrap key pair at `~/.ssh/id_ed25519` (the private half is what `setup` once told the operator to store). */
  key: boolean
  /** The base64 field of the key the PRIVATE half derives (`ssh-keygen -y`): what `authorized_keys` must list for it to log in. */
  pubKey: string
  /** The base64 field of `id_ed25519.pub` when it is stale (it no longer matches the private key). Default: the same key. */
  pubFileKey?: string
  /** `authorized_keys`: absent, or its text. */
  authorized: string | undefined
}

type Probe = 'user' | 'site' | 'key' | 'auth' | 'boot'

interface Host {
  state: HostState
  commands: string[]
  out: string[]
  err: string[]
  exec: (command: string) => Promise<ExecResult>
  log: (line: string) => void
  logError: (line: string) => void
}

function fakeHost(initial: Partial<HostState> = {}, override: Partial<Record<Probe, Partial<ExecResult>>> = {}): Host {
  const state: HostState = {
    user: true,
    site: true,
    key: true,
    pubKey: 'AAAAbootstrap',
    authorized: undefined,
    ...initial,
  }
  const commands: string[] = []
  const reply = (probe: Probe, stdout: string): ExecResult => ({code: 0, stdout, stderr: '', ...override[probe]})
  const hasEntry = (text: string): boolean => text.split('\n').some(line => /^\s*[^#\s]/.test(line))
  const exec = async (command: string): Promise<ExecResult> => {
    commands.push(command)
    // Does an ACTIVE entry of `authorized_keys` carry the key the private key derives, as a whole field? (The probe script's
    // own shell logic is exercised below, against real files and a real ssh-keygen.)
    if (command.includes('BOOTSTRAP_AUTHORIZED')) {
      const active = (state.authorized ?? '').split('\n').filter(line => /^\s*[^#\s]/.test(line))
      const authorized = state.key && active.some(line => line.split(/\s+/).includes(state.pubKey))
      return reply('boot', authorized ? 'BOOTSTRAP_AUTHORIZED' : 'BOOTSTRAP_NOT_AUTHORIZED')
    }
    if (command.includes('SITE_PRESENT')) return reply('site', state.site ? 'SITE_PRESENT' : 'SITE_ABSENT')
    if (command.includes('USER_PRESENT')) return reply('user', state.user ? 'USER_PRESENT' : 'USER_ABSENT')
    if (command.includes('KEY_PRESENT')) return reply('key', state.key ? 'KEY_PRESENT' : 'KEY_ABSENT')
    if (command.includes('AUTHKEYS_')) {
      const text = state.authorized
      const word = text === undefined ? 'AUTHKEYS_MISSING' : hasEntry(text) ? 'AUTHKEYS_PRESENT' : 'AUTHKEYS_EMPTY'
      return reply('auth', word)
    }
    if (command.startsWith('useradd') || command.includes('useradd --system')) state.user = true
    if (command.includes('ssh-keygen -t ed25519')) {
      state.key = true
      state.pubKey = 'AAAAgenerated'
      state.pubFileKey = undefined
    }
    // The installer: copy the `.pub` file over `authorized_keys` (a stale one carries a stale key).
    if (command.includes('id_ed25519.pub') && command.includes('authorized_keys') && command.includes('cp ')) {
      state.authorized = `ssh-ed25519 ${state.pubFileKey ?? state.pubKey} deploy-kw@box\n`
    }
    if (command.includes('ssh-keygen -lf')) return {code: 0, stdout: '256 SHA256:fingerprint-for-tests', stderr: ''}
    if (command.startsWith('id ')) return {code: 0, stdout: 'uid=997(deploy-kw)', stderr: ''}
    return {code: 0, stdout: '', stderr: ''}
  }
  const out: string[] = []
  const err: string[] = []
  return {state, commands, out, err, exec, log: line => out.push(line), logError: line => err.push(line)}
}

const run = (host: Host) => provision({exec: host.exec, log: host.log, logError: host.logError})

/** Every remote command that touches `authorized_keys`, apart from the probe that reads it. */
const authorizedKeysWrites = (host: Host): string[] =>
  host.commands.filter(
    command => command.includes('authorized_keys') && !command.includes('AUTHKEYS_') && !command.includes('BOOTSTRAP_'),
  )

describe('setup-deploy-user: authorized_keys', () => {
  it('keeps the rotated key and never reinstates the retired bootstrap key on a repair run', async () => {
    // After a rotation (docs/runbooks/vault.md, "KeeWeb deploy key"): CI reads the rotated key, `authorized_keys` holds it,
    // and the bootstrap key pair is still on the disk, stale.
    const host = fakeHost({authorized: `${ROTATED}\n`})
    await run(host)
    expect(host.state.authorized).toBe(`${ROTATED}\n`)
    expect(authorizedKeysWrites(host)).toEqual([])
    expect(host.commands.some(command => command.includes('ssh-keygen -t'))).toBe(false)
  })

  it('leaves every entry as it is, however many, and removes none', async () => {
    const both = `${BOOTSTRAP}\n${ROTATED}\n`
    const host = fakeHost({authorized: both})
    await run(host)
    expect(host.state.authorized).toBe(both)
    expect(authorizedKeysWrites(host)).toEqual([])
    // Nothing that names the file but its read-only probe: no rm, sed, truncate, redirect or cp.
    expect(
      host.commands.filter(
        command =>
          command.includes('authorized_keys') && !command.includes('AUTHKEYS_') && !command.includes('BOOTSTRAP_'),
      ),
    ).toEqual([])
  })

  it('says nothing about storing the private key on a repair run, and says why the entries were left', async () => {
    const host = fakeHost({authorized: `${ROTATED}\n`})
    await run(host)
    const text = host.out.join('\n')
    expect(text).not.toContain('vault inputs set')
    expect(text).not.toContain('KEEWEB_SSH_KEY --stdin')
    expect(text).toContain('authorized_keys')
    expect(text).toContain('untouched')
  })

  it('on first setup generates the pair, installs its public key, and prints the instruction to store the private key', async () => {
    const host = fakeHost({user: false, key: false, authorized: undefined})
    await run(host)
    expect(host.commands.some(command => command.includes('ssh-keygen -t ed25519'))).toBe(true)
    expect(host.state.authorized).toBe('ssh-ed25519 AAAAgenerated deploy-kw@box\n')
    const text = host.out.join('\n')
    expect(text).toContain('vault inputs set KEEWEB_SSH_KEY --stdin')
    expect(text).toContain('id_ed25519')
  })

  it('points the instruction at the checkout CLI, which knows the key before the release ships', async () => {
    const host = fakeHost({key: false, authorized: undefined})
    await run(host)
    const text = host.out.join('\n')
    expect(text).toContain('bun --env-file=/dev/null packages/cli/src/cli.ts vault inputs set KEEWEB_SSH_KEY --stdin')
    expect(text).toContain('bun --env-file=/dev/null packages/cli/src/cli.ts vault inputs status')
    expect(text).not.toContain('bunx @marcusrbrown/infra')
    expect(text).toContain('published CLI')
  })

  it('installs into an empty authorized_keys, and into a missing one beside an existing key pair', async () => {
    for (const authorized of ['', '# nothing but a comment\n\n', undefined]) {
      const host = fakeHost({key: true, authorized})
      await run(host)
      expect(host.state.authorized, String(authorized)).toBe(`ssh-ed25519 AAAAbootstrap deploy-kw@box\n`)
      expect(host.commands.some(command => command.includes('ssh-keygen -t'))).toBe(false)
      // The pair on the host is now authorized, so it is the key CI needs: the instruction prints, with the skip note for a
      // store that already holds it (an earlier, interrupted run).
      const text = host.out.join('\n')
      expect(text, String(authorized)).toContain('vault inputs set KEEWEB_SSH_KEY --stdin')
      expect(text, String(authorized)).toContain('already holds this key')
    }
  })
})

// The store instruction prints only when the pair's public key is an authorized entry at the end of the run: that is the
// key the host accepts, so the only private key worth storing.
describe('setup-deploy-user: when the store instruction prints', () => {
  const INSTRUCTION = 'vault inputs set KEEWEB_SSH_KEY --stdin'

  it('does not print it when the private key was missing and authorized_keys holds a rotated key: a new pair is generated, nothing is installed', async () => {
    const host = fakeHost({key: false, authorized: `${ROTATED}\n`})
    await run(host)
    expect(host.commands.some(command => command.includes('ssh-keygen -t ed25519'))).toBe(true)
    expect(host.state.authorized).toBe(`${ROTATED}\n`)
    expect(authorizedKeysWrites(host)).toEqual([])
    const text = host.out.join('\n')
    expect(text).not.toContain(INSTRUCTION)
    expect(text).not.toContain('vault inputs status')
    // The operator is told to do nothing, and why.
    expect(text).toContain('NOT authorized')
    expect(text).toContain('store is unchanged')
    expect(text).toContain('do nothing')
  })

  it('prints it, with a skip note, for an existing pair whose public key is in authorized_keys (an interrupted first setup, retried)', async () => {
    const host = fakeHost({key: true, authorized: `ssh-ed25519 AAAAbootstrap deploy-kw@box\n${ROTATED}\n`})
    await run(host)
    const text = host.out.join('\n')
    expect(text).toContain(INSTRUCTION)
    expect(text).toContain('already holds this key')
    expect(host.commands.some(command => command.includes('ssh-keygen -t'))).toBe(false)
    expect(authorizedKeysWrites(host)).toEqual([])
  })

  it('prints it for a first setup that generated and installed the pair, without the skip note', async () => {
    const host = fakeHost({user: false, key: false, authorized: undefined})
    await run(host)
    const text = host.out.join('\n')
    expect(text).toContain(INSTRUCTION)
    expect(text).not.toContain('already holds this key')
  })

  it('does not print it, and says nothing to store, for a retired pair that is no longer authorized', async () => {
    const host = fakeHost({key: true, authorized: `${ROTATED}\n`})
    await run(host)
    const text = host.out.join('\n')
    expect(text).not.toContain(INSTRUCTION)
    expect(text).toContain('NOT authorized')
  })

  it('does not print it when the only bootstrap line is commented out beside an active rotated key', async () => {
    const host = fakeHost({key: true, authorized: `# ${BOOTSTRAP}\n   #${BOOTSTRAP}\n${ROTATED}\n`})
    await run(host)
    const text = host.out.join('\n')
    expect(text).not.toContain(INSTRUCTION)
    expect(text).toContain('NOT authorized')
    expect(authorizedKeysWrites(host)).toEqual([])
  })

  it('decides by the key the private half derives, not by a stale id_ed25519.pub', async () => {
    // The `.pub` still carries the retired key (and so does `authorized_keys`), but the private key is a different one.
    const stale = fakeHost({
      key: true,
      pubKey: 'AAAAprivate',
      pubFileKey: 'AAAAstale',
      authorized: 'ssh-ed25519 AAAAstale deploy-kw@box\n',
    })
    await run(stale)
    expect(stale.out.join('\n')).not.toContain(INSTRUCTION)
    expect(stale.out.join('\n')).toContain('NOT authorized')
    // And the other way: the private key's own entry is there, whatever the `.pub` file says.
    const fresh = fakeHost({
      key: true,
      pubKey: 'AAAAprivate',
      pubFileKey: 'AAAAstale',
      authorized: `ssh-ed25519 AAAAprivate deploy-kw@box\n`,
    })
    await run(fresh)
    expect(fresh.out.join('\n')).toContain(INSTRUCTION)
  })

  it('derives the key from the private key on the host and matches active entries only', async () => {
    const host = fakeHost({key: true, authorized: `${ROTATED}\n`})
    await run(host)
    const probe = host.commands.find(command => command.includes('BOOTSTRAP_AUTHORIZED')) ?? ''
    expect(probe).toContain('ssh-keygen -y')
    expect(probe).toContain('.ssh/id_ed25519 ')
    expect(probe).not.toContain('id_ed25519.pub')
    expect(probe).toContain('authorized_keys')
    expect(probe).not.toContain('grep')
  })

  it('prints a pinned login check, and prints it before any vault inputs set', async () => {
    const host = fakeHost({key: false, authorized: undefined})
    await run(host)
    const text = host.out.join('\n')
    const pinned =
      'ssh -F /dev/null -i "$KDIR/id" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o PreferredAuthentications=publickey -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$PWD/.github/known_hosts" deploy-kw@box.heatvision.co true'
    const check = text.indexOf(pinned)
    const store = text.indexOf('vault inputs set KEEWEB_SSH_KEY --stdin')
    expect(check).toBeGreaterThan(-1)
    expect(store).toBeGreaterThan(-1)
    // The check comes first: no agent or default identity can satisfy it, and a key that does not log in is never stored.
    expect(check).toBeLessThan(store)
    // The key reaches the operator's disk through a private directory, never a world-readable path, and goes there first.
    expect(text).toContain('KDIR=$(mktemp -d)')
    expect(text.indexOf('KDIR=$(mktemp -d)')).toBeLessThan(check)
    expect(text).toContain('< "$KDIR/id"')
    expect(text).toContain('rm -rf "$KDIR"')
    // No unpinned login check is left anywhere in the output.
    expect(text).not.toMatch(/ssh deploy-kw@\S+ 'id'/)
    expect(text).not.toMatch(/ssh -i /)
    expect(text).toContain('Only if step 1 exited 0, store the key:')
    // The fingerprint of the stored file is recorded before it is stored, without printing the key.
    expect(text).toContain('ssh-keygen -y -f "$KDIR/id" | ssh-keygen -lf -')
    expect(text.indexOf('ssh-keygen -lf -')).toBeLessThan(store)
    expect(text).not.toContain('Verify a login with this key: ssh deploy-kw@')
  })

  it('says the store instruction is for a first seed only, and points to the rotation runbook otherwise', async () => {
    const host = fakeHost({key: false, authorized: undefined})
    await run(host)
    const text = host.out.join('\n')
    expect(text).toContain('FIRST SEED ONLY')
    expect(text).toContain('the store has no KEEWEB_SSH_KEY yet')
    expect(text).toContain('this bootstrap key is the one CI uses')
    expect(text).toContain('docs/runbooks/vault.md, "KeeWeb deploy key"')
    expect(text).toContain('record the fingerprint')
    // The warning comes before the first step that fetches the key.
    expect(text.indexOf('FIRST SEED ONLY')).toBeLessThan(text.indexOf('1. Fetch the private key'))
    // Where nothing is printed to store, neither is the warning.
    for (const quiet of [
      fakeHost({key: false, authorized: `${ROTATED}\n`}),
      fakeHost({key: true, authorized: `${ROTATED}\n`}),
    ]) {
      await run(quiet)
      expect(quiet.out.join('\n')).not.toContain('FIRST SEED ONLY')
    }
  })

  it('prints no login check at all where there is no authorized key to pin', async () => {
    for (const host of [
      fakeHost({key: false, authorized: `${ROTATED}\n`}),
      fakeHost({key: true, authorized: `${ROTATED}\n`}),
    ]) {
      await run(host)
      const text = host.out.join('\n')
      expect(text).not.toMatch(/ssh [^\n]*deploy-kw@/)
      expect(text).not.toContain('IdentityAgent')
      expect(text).toContain('do nothing')
    }
  })

  it('describes the result as a check of authorized_keys, not as proof of a login', async () => {
    const yes = fakeHost({key: false, authorized: undefined})
    await run(yes)
    const text = yes.out.join('\n')
    expect(text).toContain('authorized_keys lists')
    expect(text).toContain('not a login test')
    expect(text).toContain('step 1 proves a login')
    expect(text).not.toMatch(/the key the host accepts|host accepts it/)
  })
})

describe('setup-deploy-user: the remote probes fail closed', () => {
  const probes: Probe[] = ['user', 'site', 'key', 'auth', 'boot']

  it.each(probes)('stops on a %s probe that answers an unrecognized word, before anything is changed', async probe => {
    const host = fakeHost({authorized: `${ROTATED}\n`}, {[probe]: {stdout: 'something else'}})
    await expect(run(host)).rejects.toThrow()
    expect(authorizedKeysWrites(host)).toEqual([])
    expect(host.state.authorized).toBe(`${ROTATED}\n`)
  })

  it.each(probes)('stops on a %s probe that answers nothing', async probe => {
    const host = fakeHost({authorized: `${ROTATED}\n`}, {[probe]: {stdout: ''}})
    await expect(run(host)).rejects.toThrow()
    expect(host.state.authorized).toBe(`${ROTATED}\n`)
  })

  it.each(probes)('stops on a %s probe whose exit code is not 0, even with a recognized word', async probe => {
    const word = {
      user: 'USER_PRESENT',
      site: 'SITE_PRESENT',
      key: 'KEY_PRESENT',
      auth: 'AUTHKEYS_PRESENT',
      boot: 'BOOTSTRAP_AUTHORIZED',
    }[probe]
    const host = fakeHost({authorized: `${ROTATED}\n`}, {[probe]: {code: 255, stdout: word}})
    await expect(run(host)).rejects.toThrow()
    expect(authorizedKeysWrites(host)).toEqual([])
    expect(host.state.authorized).toBe(`${ROTATED}\n`)
  })

  it('never writes authorized_keys when its own probe is inconclusive, on a host that would otherwise take the key', async () => {
    const host = fakeHost({key: true, authorized: undefined}, {auth: {stdout: 'AUTHKEYS_UNKNOWN'}})
    await expect(run(host)).rejects.toThrow('authorized_keys')
    expect(host.state.authorized).toBeUndefined()
    expect(authorizedKeysWrites(host)).toEqual([])
  })

  it('stops on a remote command that fails, naming the step and never printing a key', async () => {
    const host = fakeHost({user: false})
    const exec = async (command: string): Promise<ExecResult> =>
      command.includes('useradd') ? {code: 1, stdout: '', stderr: 'useradd: failed'} : host.exec(command)
    await expect(provision({exec, log: host.log, logError: host.logError})).rejects.toThrow('Creating deploy user')
    expect(host.err.join('\n')).toContain('useradd: failed')
  })
})

// A throwaway key pair from a real local `ssh-keygen` (in a temp directory, removed after), so the probe's `ssh-keygen -y`
// and field matching run for real. No host is reached.
async function keygen(
  dir: string,
  name: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{priv: string; blob: string; line: string}> {
  const priv = join(dir, name)
  const proc = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', `${name}@test`, '-f', priv], {
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  })
  if ((await proc.exited) !== 0) throw new Error('ssh-keygen failed')
  // Explicit, whatever the temp dir's default ACL or umask did: `ssh-keygen -y` refuses a private key that is group or
  // world readable (a runner with an inherited default ACL hands out 0644 keys).
  chmodSync(priv, 0o600)
  const line = readFileSync(`${priv}.pub`, 'utf8').trim()
  const blob = line.split(/\s+/)[1] ?? ''
  return {priv, blob, line}
}

interface DiskFiles {
  /** Make the bootstrap private key (and its .pub). Default true. */
  key?: boolean
  /** Replace the `.pub` with a stale one (another key). The probe must not read it. */
  stalePub?: boolean
  /** Write the private key file as garbage: `ssh-keygen -y` cannot read it. */
  garbage?: boolean
  /** Environment for the fixture's own ssh-keygen calls (a test puts a wrapper that loosens the key's mode on PATH). */
  keygenEnv?: Record<string, string | undefined>
  /** `authorized_keys`, from the bootstrap line and a rotated key's line; undefined: no file. */
  authorized?: (key: {blob: string; line: string}, rotated: {blob: string; line: string}) => string
}

async function probeOnDisk(files: DiskFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'keeweb-probe-'))
  try {
    mkdirSync(join(dir, 'ssh'))
    const boot = await keygen(join(dir, 'ssh'), 'id_ed25519', files.keygenEnv)
    const rotated = await keygen(dir, 'rotated', files.keygenEnv)
    if (files.key === false) rmSync(boot.priv)
    if (files.garbage === true) writeFileSync(boot.priv, 'not a key\n')
    if (files.stalePub === true) writeFileSync(`${boot.priv}.pub`, `${rotated.line}\n`)
    const authorized = join(dir, 'authorized_keys')
    if (files.authorized !== undefined) writeFileSync(authorized, files.authorized(boot, rotated))
    const proc = Bun.spawn(['sh', '-c', bootstrapProbe(boot.priv, authorized)], {stdout: 'pipe', stderr: 'pipe'})
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return {stdout: stdout.trim(), code}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

const AUTHORIZED = {stdout: 'BOOTSTRAP_AUTHORIZED', code: 0}
const NOT_AUTHORIZED = {stdout: 'BOOTSTRAP_NOT_AUTHORIZED', code: 0}

// The probe's own script, run under a local `sh` against temp files (no host): the shell logic is what decides.
describe('setup-deploy-user: the bootstrap probe script', () => {
  it('answers AUTHORIZED for an active entry, with other keys around it', async () => {
    expect(await probeOnDisk({authorized: (boot, rot) => `${rot.line}\n${boot.line}\n`})).toEqual(AUTHORIZED)
    // No trailing newline on the last line.
    expect(await probeOnDisk({authorized: boot => boot.line})).toEqual(AUTHORIZED)
  })

  it('answers AUTHORIZED with options before the key type, quoted values holding spaces and key-type words included', async () => {
    const options = 'restrict,from="10.0.0.1, host with space",command="echo ssh-ed25519 decoy"'
    expect(await probeOnDisk({authorized: boot => `${options} ${boot.line}\n`})).toEqual(AUTHORIZED)
    expect(await probeOnDisk({authorized: boot => `no-pty,no-port-forwarding\t${boot.line}\n`})).toEqual(AUTHORIZED)
  })

  it('answers NOT_AUTHORIZED for a commented-out bootstrap line beside an active rotated key', async () => {
    expect(await probeOnDisk({authorized: (boot, rot) => `# ${boot.line}\n${rot.line}\n`})).toEqual(NOT_AUTHORIZED)
    expect(await probeOnDisk({authorized: (boot, rot) => `   #${boot.line}\n${rot.line}\n`})).toEqual(NOT_AUTHORIZED)
    expect(await probeOnDisk({authorized: (boot, rot) => `\t# retired\n\n  \n${rot.line}\n#${boot.line}`})).toEqual(
      NOT_AUTHORIZED,
    )
  })

  it('answers NOT_AUTHORIZED when only other keys, blank lines or nothing at all are there', async () => {
    expect(await probeOnDisk({authorized: (_boot, rot) => `${rot.line}\n`})).toEqual(NOT_AUTHORIZED)
    expect(await probeOnDisk({authorized: () => ''})).toEqual(NOT_AUTHORIZED)
    expect(await probeOnDisk({authorized: () => '\n\n'})).toEqual(NOT_AUTHORIZED)
  })

  it('matches the whole key field, never a substring of a comment, an option value or another key', async () => {
    // The bootstrap blob appears, but only as a comment word, inside a quoted option value, or inside a longer field.
    const asComment = (boot: {blob: string}, rot: {line: string}) => `${rot.line} ${boot.blob}\n`
    expect(await probeOnDisk({authorized: asComment})).toEqual(NOT_AUTHORIZED)
    const asOption = (boot: {blob: string}, rot: {line: string}) => `command="echo ${boot.blob}" ${rot.line}\n`
    expect(await probeOnDisk({authorized: asOption})).toEqual(NOT_AUTHORIZED)
    const longer = (boot: {blob: string}) => `ssh-ed25519 ${boot.blob}EXTRA other\nssh-ed25519 X${boot.blob} other\n`
    expect(await probeOnDisk({authorized: longer})).toEqual(NOT_AUTHORIZED)
  })

  it('decides by the private key: a stale id_ed25519.pub is never read', async () => {
    // `.pub` holds the rotated key. Only the private key's own entry makes it authorized; the stale `.pub`'s entry does not.
    expect(await probeOnDisk({stalePub: true, authorized: boot => `${boot.line}\n`})).toEqual(AUTHORIZED)
    expect(await probeOnDisk({stalePub: true, authorized: (_boot, rot) => `${rot.line}\n`})).toEqual(NOT_AUTHORIZED)
  })

  it('answers NOT_AUTHORIZED when there is no private key at all', async () => {
    expect(await probeOnDisk({key: false, authorized: (boot, rot) => `${boot.line}\n${rot.line}\n`})).toEqual(
      NOT_AUTHORIZED,
    )
  })

  it('is no answer, with exit 2, when ssh-keygen cannot read the key or authorized_keys is unreadable', async () => {
    expect(await probeOnDisk({garbage: true, authorized: (_boot, rot) => `${rot.line}\n`})).toEqual({
      stdout: '',
      code: 2,
    })
    expect(await probeOnDisk({})).toEqual({stdout: '', code: 2})
  })
})

function aclPath(dir: string): Record<string, string | undefined> {
  const real = Bun.which('ssh-keygen') ?? '/usr/bin/ssh-keygen'
  const bin = join(dir, 'acl-bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'ssh-keygen'),
    `#!/bin/sh\n'${real}' "$@" || exit $?\nfor a; do last=$a; done\n[ -f "$last" ] && chmod 644 "$last"\nexit 0\n`,
    {mode: 0o755},
  )
  return {...process.env, PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`}
}

// A runner whose temp directory carries an inherited default ACL makes ssh-keygen leave the private key 0644, which
// `ssh-keygen -y` then refuses. The fixture sets 0600 itself: this wraps ssh-keygen to do what such an ACL does.
describe('setup-deploy-user: the probe fixtures do not depend on the temp directory\u2019s ACL', () => {
  it('makes every generated private key 0600 even when ssh-keygen leaves it 0644', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeweb-acl-'))
    try {
      const key = await keygen(dir, 'k', aclPath(dir))
      expect(statSync(key.priv).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('answers the probe correctly with keys that came out 0644', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'keeweb-acl-'))
    try {
      const env = aclPath(dir)
      expect(await probeOnDisk({keygenEnv: env, authorized: boot => `${boot.line}\n`})).toEqual(AUTHORIZED)
      expect(await probeOnDisk({keygenEnv: env, authorized: (_boot, rot) => `${rot.line}\n`})).toEqual(NOT_AUTHORIZED)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})
