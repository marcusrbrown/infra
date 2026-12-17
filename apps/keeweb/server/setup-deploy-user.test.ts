import {describe, expect, it} from 'bun:test'

import {provision, type ExecResult} from './setup-deploy-user'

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
  /** `authorized_keys`: absent, or its text. */
  authorized: string | undefined
}

type Probe = 'user' | 'site' | 'key' | 'auth'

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
  const state: HostState = {user: true, site: true, key: true, authorized: undefined, ...initial}
  const commands: string[] = []
  const reply = (probe: Probe, stdout: string): ExecResult => ({code: 0, stdout, stderr: '', ...override[probe]})
  const hasEntry = (text: string): boolean => text.split('\n').some(line => /^\s*[^#\s]/.test(line))
  const exec = async (command: string): Promise<ExecResult> => {
    commands.push(command)
    if (command.includes('SITE_PRESENT')) return reply('site', state.site ? 'SITE_PRESENT' : 'SITE_ABSENT')
    if (command.includes('USER_PRESENT')) return reply('user', state.user ? 'USER_PRESENT' : 'USER_ABSENT')
    if (command.includes('KEY_PRESENT')) return reply('key', state.key ? 'KEY_PRESENT' : 'KEY_ABSENT')
    if (command.includes('AUTHKEYS_')) {
      const text = state.authorized
      const word = text === undefined ? 'AUTHKEYS_MISSING' : hasEntry(text) ? 'AUTHKEYS_PRESENT' : 'AUTHKEYS_EMPTY'
      return reply('auth', word)
    }
    if (command.startsWith('useradd') || command.includes('useradd --system')) state.user = true
    if (command.includes('ssh-keygen -t ed25519')) state.key = true
    // The old installer: copy the bootstrap public key over `authorized_keys`.
    if (command.includes('id_ed25519.pub') && command.includes('authorized_keys') && command.includes('cp ')) {
      state.authorized = `${BOOTSTRAP}\n`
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
  host.commands.filter(command => command.includes('authorized_keys') && !command.includes('AUTHKEYS_'))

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
      host.commands.filter(command => command.includes('authorized_keys') && !command.includes('AUTHKEYS_')),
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
    expect(host.state.authorized).toBe(`${BOOTSTRAP}\n`)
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
      expect(host.state.authorized, String(authorized)).toBe(`${BOOTSTRAP}\n`)
      // The pair was not made by this run: no instruction to store a key this run did not generate.
      expect(host.out.join('\n'), String(authorized)).not.toContain('vault inputs set')
      expect(host.commands.some(command => command.includes('ssh-keygen -t'))).toBe(false)
    }
  })
})

describe('setup-deploy-user: the remote probes fail closed', () => {
  const probes: Probe[] = ['user', 'site', 'key', 'auth']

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
    const word = {user: 'USER_PRESENT', site: 'SITE_PRESENT', key: 'KEY_PRESENT', auth: 'AUTHKEYS_PRESENT'}[probe]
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
