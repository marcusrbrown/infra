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
}
