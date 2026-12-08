import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect} from 'bun:test'

import {CERT_FILE, CERT_KEY_FILE, repoKnownHostsFile} from '../ssh-cert-policy'

/** A directory laid out the way the CLI leaves a signed identity: the key and its certificate, 0700. */
export function makeCertDir(): {dir: string; cleanup: () => void} {
  const root = mkdtempSync(join(tmpdir(), 'cert-run-'))
  const dir = join(root, 'identity')
  mkdirSync(dir, {mode: 0o700})
  writeFileSync(join(dir, CERT_KEY_FILE), 'not-a-real-key')
  writeFileSync(join(dir, CERT_FILE), 'not-a-real-cert')
  return {dir, cleanup: () => rmSync(root, {recursive: true, force: true})}
}

export const isSshChild = (argv: readonly string[]): boolean => argv[0] === 'ssh' || argv[0] === 'scp'

const has = (argv: readonly string[], flag: string, value: string): boolean => {
  const at = argv.indexOf(flag)
  return at !== -1 && argv[at + 1] === value
}
const hasOption = (argv: readonly string[], option: string): boolean =>
  argv.some((arg, index) => arg === option && argv[index - 1] === '-o')

/**
 * What every ssh or scp of a certificate run must carry: no user config, the issued key and certificate only, no agent,
 * the repo's pinned host keys, and no path under a user's `.ssh`. A control socket, when there is one, lives under
 * `controlRoot`.
 */
export function expectCertArgv(argv: readonly string[], dir: string, controlRoot?: string): void {
  expect(has(argv, '-F', '/dev/null')).toBe(true)
  expect(has(argv, '-i', join(dir, CERT_KEY_FILE))).toBe(true)
  expect(hasOption(argv, `CertificateFile=${join(dir, CERT_FILE)}`)).toBe(true)
  expect(hasOption(argv, 'IdentitiesOnly=yes')).toBe(true)
  expect(hasOption(argv, 'IdentityAgent=none')).toBe(true)
  expect(hasOption(argv, `UserKnownHostsFile=${repoKnownHostsFile()}`)).toBe(true)
  expect(hasOption(argv, 'StrictHostKeyChecking=yes')).toBe(true)
  expect(argv.filter(arg => /(?:^|=|\/)\.ssh(?:\/|$)/.test(arg))).toEqual([])
  expect(argv).not.toContain('-A')
  expect(argv.filter(arg => arg.startsWith('ForwardAgent'))).toEqual([])
  const control = argv.find(arg => arg.startsWith('ControlPath='))
  if (control !== undefined && controlRoot !== undefined) {
    expect(control.startsWith(`ControlPath=${controlRoot}/`) || control === 'ControlPath=none').toBe(true)
  }
  // A certificate lives 5 minutes, so a master that goes idle and exits cannot be replaced: its idle time must cover the
  // gaps of a whole deploy.
  const master = argv.some(arg => arg === 'ControlMaster=auto' || arg === 'ControlMaster=yes')
  if (master) {
    const persist = argv.find(arg => arg.startsWith('ControlPersist='))?.slice('ControlPersist='.length)
    expect(persist).toBeDefined()
    expect(persistSeconds(persist ?? '0')).toBeGreaterThanOrEqual(600)
  }
}

/** ssh's time format for ControlPersist: seconds, or a number with s, m, h or d. */
export function persistSeconds(value: string): number {
  const match = /^(\d+)([smhd]?)$/.exec(value)
  if (match === null) return 0
  const unit = {'': 1, s: 1, m: 60, h: 3600, d: 86_400}[match[2] ?? ''] ?? 1
  return Number(match[1]) * unit
}

/**
 * The deploy ends its shared master: the last ssh is `-O exit` through the very ControlPath the others used, with no
 * connection options of its own, and every earlier ssh that names a ControlPath names that one.
 */
export function expectMasterClosed(argvs: readonly (readonly string[])[], user: string, host: string): void {
  const ssh = argvs.filter(argv => argv[0] === 'ssh')
  const exits = ssh.filter(argv => argv.includes('-O'))
  expect(exits).toHaveLength(1)
  const exit = exits[0] ?? []
  expect(exit.slice(exit.indexOf('-O'))).toEqual(['-O', 'exit', `${user}@${host}`])
  expect(ssh.at(-1)).toBe(exit)
  const pathOf = (argv: readonly string[]): string | undefined => argv.find(arg => arg.startsWith('ControlPath='))
  const sockets = new Set(ssh.map(pathOf).filter(path => path !== undefined && path !== 'ControlPath=none'))
  expect(sockets.size).toBe(1)
  expect(pathOf(exit)).toBe([...sockets][0])
}
