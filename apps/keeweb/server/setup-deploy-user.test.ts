import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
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
  /** The base64 field of the pair's public key: what `authorized_keys` must hold for the pair to log in. */
  pubKey: string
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
    // Is the pair's public key (by its base64 field, as a fixed string) an entry of `authorized_keys`?
    if (command.includes('BOOTSTRAP_AUTHORIZED')) {
      const authorized = state.key && state.authorized !== undefined && state.authorized.includes(state.pubKey)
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
    }
    // The installer: copy the pair's public key over `authorized_keys`.
    if (command.includes('id_ed25519.pub') && command.includes('authorized_keys') && command.includes('cp ')) {
      state.authorized = `ssh-ed25519 ${state.pubKey} deploy-kw@box\n`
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

  it('asks the host by the key\u2019s base64 field as a fixed string, never as a pattern', async () => {
    const host = fakeHost({key: true, authorized: `${ROTATED}\n`})
    await run(host)
    const probe = host.commands.find(command => command.includes('BOOTSTRAP_AUTHORIZED')) ?? ''
    expect(probe).toContain('grep -qF')
    expect(probe).toContain('id_ed25519.pub')
    expect(probe).toContain('authorized_keys')
    expect(probe).toContain('awk')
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

const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIbootstrap+key/with.regex*chars deploy-kw@box\n'

async function probeOnDisk(files: {pub?: string; authorized?: string}) {
  const dir = mkdtempSync(join(tmpdir(), 'keeweb-probe-'))
  try {
    const pub = join(dir, 'id_ed25519.pub')
    const authorized = join(dir, 'authorized_keys')
    if (files.pub !== undefined) writeFileSync(pub, files.pub)
    if (files.authorized !== undefined) writeFileSync(authorized, files.authorized)
    const proc = Bun.spawn(['sh', '-c', bootstrapProbe(pub, authorized)], {stdout: 'pipe', stderr: 'pipe'})
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return {stdout: stdout.trim(), code}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

// The probe's own script, run under a local `sh` against temp files (no host): the shell logic is what decides.
describe('setup-deploy-user: the bootstrap probe script', () => {
  it('answers AUTHORIZED when the key field is an entry, even with options before the type and other keys around it', async () => {
    const result = await probeOnDisk({
      pub: PUB,
      authorized: `${ROTATED}\nrestrict,from="10.0.0.1" ${PUB}`,
    })
    expect(result).toEqual({stdout: 'BOOTSTRAP_AUTHORIZED', code: 0})
  })

  it('answers NOT_AUTHORIZED when only other keys are there', async () => {
    expect(await probeOnDisk({pub: PUB, authorized: `${ROTATED}\n`})).toEqual({
      stdout: 'BOOTSTRAP_NOT_AUTHORIZED',
      code: 0,
    })
  })

  it('matches the field as a fixed string: regex characters in it match nothing else', async () => {
    // As a pattern `.*` and `+` would match this other key; as a fixed string they must not.
    const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIbootstrapkeyXwithYregexZZZchars other\n'
    expect((await probeOnDisk({pub: PUB, authorized: other})).stdout).toBe('BOOTSTRAP_NOT_AUTHORIZED')
  })

  it('answers NOT_AUTHORIZED when there is no public key file at all', async () => {
    expect(await probeOnDisk({authorized: `${ROTATED}\n`})).toEqual({stdout: 'BOOTSTRAP_NOT_AUTHORIZED', code: 0})
  })

  it('is no answer, with exit 2, for an empty key field or an authorized_keys it cannot read', async () => {
    expect(await probeOnDisk({pub: '\n', authorized: `${ROTATED}\n`})).toEqual({stdout: '', code: 2})
    expect(await probeOnDisk({pub: PUB})).toEqual({stdout: '', code: 2})
  })
})
