import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  CERT_FILE,
  CERT_KEY_FILE,
  certControlPersist,
  certIdentityArgs,
  certModeActive,
  repoKnownHostsFile,
  SSH_CERT_DIR_ENV,
  sshIdentityArgs,
  useCertPolicy,
} from './ssh-cert-policy'

let sandbox = ''
let certDir = ''
let knownHosts = ''

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'cert-policy-'))
  certDir = join(sandbox, 'cert')
  mkdirSync(certDir, {mode: 0o700})
  writeFileSync(join(certDir, CERT_KEY_FILE), 'key')
  writeFileSync(join(certDir, CERT_FILE), 'cert')
  knownHosts = join(sandbox, 'known_hosts')
  writeFileSync(knownHosts, 'host ssh-ed25519 AAAA\n')
})
afterEach(() => {
  rmSync(sandbox, {recursive: true, force: true})
})

describe('sshIdentityArgs with no certificate policy', () => {
  it('is exactly what the apps built before: the key and IdentitiesOnly, or nothing', () => {
    expect(certModeActive()).toBe(false)
    expect(sshIdentityArgs('/tmp/k/id')).toEqual(['-i', '/tmp/k/id', '-o', 'IdentitiesOnly=yes'])
    expect(sshIdentityArgs(undefined)).toEqual([])
  })

  it('is a no-op for an unset or empty directory', () => {
    const restore = useCertPolicy(undefined)
    expect(certModeActive()).toBe(false)
    restore()
    const empty = useCertPolicy('')
    expect(certModeActive()).toBe(false)
    empty()
  })
})

describe('useCertPolicy', () => {
  it('replaces the static identity with the issued key and certificate and nothing else', () => {
    const restore = useCertPolicy(certDir, {knownHostsFile: knownHosts})
    try {
      expect(certModeActive()).toBe(true)
      const args = sshIdentityArgs('/tmp/static/id')
      expect(args).not.toContain('/tmp/static/id')
      expect(args.slice(0, 2)).toEqual(['-F', '/dev/null'])
      expect(args).toEqual(expect.arrayContaining(['-i', join(certDir, CERT_KEY_FILE)]))
      expect(args).toContain(`CertificateFile=${join(certDir, CERT_FILE)}`)
      expect(args).toContain('IdentitiesOnly=yes')
      expect(args).toContain('IdentityAgent=none')
      expect(args).toContain(`UserKnownHostsFile=${knownHosts}`)
      expect(args).toContain('GlobalKnownHostsFile=/dev/null')
      expect(args).toContain('StrictHostKeyChecking=yes')
      expect(args).toContain('ServerAliveInterval=30')
      // The app's own connection options decide the control socket: the policy never sets one, because ssh keeps the
      // first value it reads.
      expect(args.join(' ')).not.toContain('ControlPath')
      expect(args.join(' ')).not.toContain('ControlMaster')
    } finally {
      restore()
    }
    expect(certModeActive()).toBe(false)
  })

  it('restores the earlier policy, so nested use unwinds', () => {
    const outer = useCertPolicy(certDir, {knownHostsFile: knownHosts})
    const inner = useCertPolicy(undefined)
    expect(certModeActive()).toBe(true)
    inner()
    expect(certModeActive()).toBe(true)
    outer()
    expect(certModeActive()).toBe(false)
  })

  it('fails closed when the directory is not safe or the files are missing, and never falls back to a static key', () => {
    for (const bad of ['relative/dir', '/tmp/../etc', '/tmp/a b', '/tmp/x;rm']) {
      expect(() => useCertPolicy(bad, {knownHostsFile: knownHosts})).toThrow(SSH_CERT_DIR_ENV)
    }
    rmSync(join(certDir, CERT_FILE))
    expect(() => useCertPolicy(certDir, {knownHostsFile: knownHosts})).toThrow('certificate')
    writeFileSync(join(certDir, CERT_FILE), 'cert')
    rmSync(join(certDir, CERT_KEY_FILE))
    expect(() => useCertPolicy(certDir, {knownHostsFile: knownHosts})).toThrow('key')
    expect(certModeActive()).toBe(false)
  })

  it('fails closed when the pinned known_hosts file is missing', () => {
    expect(() => useCertPolicy(certDir, {knownHostsFile: join(sandbox, 'nope')})).toThrow('known_hosts')
    expect(certModeActive()).toBe(false)
  })

  it('pins the repo known_hosts by default, and that file exists', () => {
    const restore = useCertPolicy(certDir)
    try {
      expect(sshIdentityArgs(undefined)).toContain(`UserKnownHostsFile=${repoKnownHostsFile()}`)
    } finally {
      restore()
    }
  })
})

describe('certControlPersist', () => {
  it('is the value the app already used with no certificate policy', () => {
    expect(certControlPersist('60s')).toBe('60s')
    expect(certControlPersist('300')).toBe('300')
  })

  it('is 15 minutes while a certificate policy is active: longer than the idle gaps of a deploy, and no new login is possible after 5', () => {
    const restore = useCertPolicy(certDir, {knownHostsFile: knownHosts})
    try {
      expect(certControlPersist('60s')).toBe('15m')
    } finally {
      restore()
    }
    expect(certControlPersist('60s')).toBe('60s')
  })
})

describe('certIdentityArgs', () => {
  it('is the argument shape the CLI signs for: no user config, the key, its certificate, only that identity, no agent', () => {
    expect(certIdentityArgs('/tmp/infra-x')).toEqual([
      '-F',
      '/dev/null',
      '-i',
      '/tmp/infra-x/id',
      '-o',
      'CertificateFile=/tmp/infra-x/id-cert.pub',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
    ])
  })
})
