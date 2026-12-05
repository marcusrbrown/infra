import {chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  expiryWarning,
  isConsumerName,
  peekAccessor,
  readStatusToken,
  statusTokenPath,
  writeStatusToken,
  type StatusTokenRecord,
} from './status-token-file'

const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'status-file-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function record(expiresInDays: number, overrides: Partial<StatusTokenRecord> = {}): StatusTokenRecord {
  return {
    version: 1,
    consumer: 'workstation',
    accessor: 'accessor-0001',
    token: 'hvs.status-token-for-tests-00000001',
    issuedAt: new Date(NOW.getTime() - DAY).toISOString(),
    expiresAt: new Date(NOW.getTime() + expiresInDays * DAY).toISOString(),
    ...overrides,
  }
}

describe('statusTokenPath and isConsumerName', () => {
  it('puts the file under ~/.config/infra, one per consumer', () => {
    expect(statusTokenPath('/home/op', 'mcp')).toBe('/home/op/.config/infra/status-token-mcp.json')
  })

  it('accepts a lower-case name and refuses path tricks', () => {
    expect(isConsumerName('workstation')).toBe(true)
    expect(isConsumerName('mcp-2')).toBe(true)
    for (const bad of ['', 'Mcp', '../x', 'a/b', '1abc', 'a'.repeat(32)]) expect(isConsumerName(bad)).toBe(false)
  })
})

describe('writeStatusToken', () => {
  it('writes a 0600 file in a 0700 directory and reads it back', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90), {replace: false})
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(home, '.config', 'infra')).mode & 0o777).toBe(0o700)
    const read = readStatusToken(path, NOW)
    expect(read).toMatchObject({ok: true, record: {accessor: 'accessor-0001'}})
  })

  it('refuses to overwrite without replace, and keeps the existing file', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90), {replace: false})
    expect(() => writeStatusToken(path, record(90, {accessor: 'other'}), {replace: false})).toThrow('already exists')
    expect(readStatusToken(path, NOW)).toMatchObject({ok: true, record: {accessor: 'accessor-0001'}})
  })

  it('replaces atomically and leaves no temporary file', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90), {replace: false})
    writeStatusToken(path, record(90, {accessor: 'second'}), {replace: true})
    expect(readStatusToken(path, NOW)).toMatchObject({ok: true, record: {accessor: 'second'}})
    expect(readdirSync(join(home, '.config', 'infra'))).toEqual(['status-token-workstation.json'])
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})

describe('readStatusToken', () => {
  it('reports a missing file', () => {
    expect(readStatusToken(statusTokenPath(home, 'workstation'), NOW)).toEqual({ok: false, reason: 'missing'})
  })

  it('reports an expired token, and treats the expiry instant as expired', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(-1), {replace: false})
    expect(readStatusToken(path, NOW)).toMatchObject({ok: false, reason: 'expired'})
    writeStatusToken(path, record(0), {replace: true})
    expect(readStatusToken(path, NOW)).toMatchObject({ok: false, reason: 'expired'})
  })

  it('refuses a file other users can read', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90), {replace: false})
    chmodSync(path, 0o644)
    expect(readStatusToken(path, NOW)).toEqual({ok: false, reason: 'insecure-mode'})
  })

  it('refuses a file that is not a status token record, without echoing it', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90), {replace: false})
    writeFileSync(path, '{"token":"hvs.leaked-text-0000000"}', {mode: 0o600})
    const read = readStatusToken(path, NOW)
    expect(read).toEqual({ok: false, reason: 'invalid'})
    writeFileSync(path, 'not json', {mode: 0o600})
    expect(readStatusToken(path, NOW)).toEqual({ok: false, reason: 'invalid'})
  })
})

describe('expiryWarning', () => {
  it('warns at 14 days or less, with the days left', () => {
    expect(expiryWarning(record(14), NOW)).toContain('14 days')
    expect(expiryWarning(record(3), NOW)).toContain('3 days')
    expect(expiryWarning(record(1), NOW)).toContain('1 day')
  })

  it('says nothing with more than 14 days left', () => {
    expect(expiryWarning(record(15), NOW)).toBeUndefined()
    expect(expiryWarning(record(90), NOW)).toBeUndefined()
  })
})

describe('peekAccessor', () => {
  it('reads the accessor of a lapsed or loosely-permissioned file, and nothing else', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(-5), {replace: false})
    chmodSync(path, 0o644)
    expect(peekAccessor(path)).toBe('accessor-0001')
  })

  it('is undefined for a missing file and for one that is not a status token record', () => {
    const path = statusTokenPath(home, 'workstation')
    expect(peekAccessor(path)).toBeUndefined()
    writeStatusToken(path, record(90), {replace: false})
    writeFileSync(path, '{"accessor":"x"}', {mode: 0o600})
    expect(peekAccessor(path)).toBeUndefined()
  })
})
