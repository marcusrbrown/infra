import {chmodSync, mkdtempSync, rmSync, statSync} from 'node:fs'
import {tmpdir, userInfo} from 'node:os'
import {dirname, join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  failRecordWrites,
  lockRecord,
  putRecord,
  putRecordText,
  recordFile,
  recordText,
  unlockRecord,
} from './__fixtures__/session-record'
import {readSessionState, removeSessionRecord, sessionRecordPath, writeSessionRecord} from './operator-session-record'

const ORIGIN = 'https://vault.example.test'
const NOW = new Date('2026-12-05T12:00:00.000Z')
const at = (seconds: number): string => new Date(NOW.getTime() + seconds * 1000).toISOString()

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'session-record-'))
})
afterEach(() => {
  unlockRecord(home)
  rmSync(home, {recursive: true, force: true})
})

const state = (now: Date = NOW) => readSessionState(home, ORIGIN, now)
const written = (): unknown => JSON.parse(recordText(home) ?? 'null')

describe('the real account is off limits under bun test', () => {
  it('has no path for the real home directory, so nothing there is read or written', () => {
    expect(sessionRecordPath(userInfo().homedir)).toBeUndefined()
    expect(sessionRecordPath(`${userInfo().homedir}/`)).toBeUndefined()
    expect(sessionRecordPath(home)).toBe(recordFile(home))
  })
})

describe('writeSessionRecord', () => {
  it('writes the three non-secret fields, 0600, in a 0700 directory, leaving no temporary file', () => {
    writeSessionRecord(home, ORIGIN, NOW, 3600)
    expect(written()).toEqual({version: 1, origin: ORIGIN, expiresAt: at(3600)})
    expect(statSync(recordFile(home)).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(recordFile(home))).mode & 0o777).toBe(0o700)
    expect([...new Bun.Glob('*').scanSync({cwd: dirname(recordFile(home)), dot: true})]).toEqual([
      'operator-session.json',
    ])
  })

  it.each([[undefined], [0], [-1], ['3600'], [Number.MAX_VALUE]])(
    'removes the earlier record when the lease is %p',
    lease => {
      putRecord(home, at(-60))
      writeSessionRecord(home, ORIGIN, NOW, lease)
      expect(recordText(home)).toBeUndefined()
    },
  )

  it('removes the earlier record when the write fails', () => {
    putRecord(home, at(-60))
    const rename = failRecordWrites()
    try {
      writeSessionRecord(home, ORIGIN, NOW, 3600)
    } finally {
      rename.mockRestore()
    }
    expect(recordText(home)).toBeUndefined()
  })

  it('throws nothing when it can neither write nor remove', () => {
    putRecord(home, at(-60))
    lockRecord(home)
    expect(() => writeSessionRecord(home, ORIGIN, NOW, 3600)).not.toThrow()
    expect(() => removeSessionRecord(home)).not.toThrow()
    expect(written()).toMatchObject({expiresAt: at(-60)})
  })
})

describe('readSessionState', () => {
  it('is signed out with no record', () => {
    expect(state()).toEqual({state: 'signed-out'})
  })

  it('is active with the minutes left rounded up', () => {
    putRecord(home, at(90))
    expect(state()).toEqual({
      state: 'active',
      record: {version: 1, origin: ORIGIN, expiresAt: at(90)},
      minutesLeft: 2,
    })
  })

  it('counts the expiry instant itself as expired', () => {
    putRecord(home, at(60))
    const expiry = Date.parse(at(60))
    expect(state(new Date(expiry - 1))).toMatchObject({state: 'active', minutesLeft: 1})
    expect(state(new Date(expiry))).toMatchObject({state: 'expired', record: {expiresAt: at(60)}})
    expect(state(new Date(expiry + 1)).state).toBe('expired')
  })

  it.each([
    ['not JSON', '{'],
    ['another version', JSON.stringify({version: 2, origin: ORIGIN, expiresAt: at(60)})],
    ['an extra field', JSON.stringify({version: 1, origin: ORIGIN, expiresAt: at(60), token: 'hvs.x'})],
    ['a bad date', JSON.stringify({version: 1, origin: ORIGIN, expiresAt: 'soon'})],
    ['a bad origin', JSON.stringify({version: 1, origin: 'http://vault.example.test', expiresAt: at(60)})],
  ])('is unknown for %s', (_label, text) => {
    putRecordText(home, text)
    expect(state()).toEqual({state: 'unknown', reason: 'invalid'})
  })

  it('is unknown for a file other users can read, and for one that cannot be read', () => {
    putRecord(home, at(60))
    chmodSync(recordFile(home), 0o644)
    expect(state()).toEqual({state: 'unknown', reason: 'insecure-mode'})
    chmodSync(recordFile(home), 0o000)
    expect(state()).toEqual({state: 'unknown', reason: 'unreadable'})
  })

  it('is unknown, never active or expired, for another vault or one that does not resolve', () => {
    for (const expiresIn of [3600, -3600]) {
      putRecord(home, at(expiresIn))
      expect(readSessionState(home, 'https://other.example.test', NOW)).toEqual({
        state: 'unknown',
        reason: 'other-vault',
      })
      expect(readSessionState(home, undefined, NOW)).toEqual({state: 'unknown', reason: 'other-vault'})
    }
  })
})

describe('removeSessionRecord', () => {
  it('removes it, and is content with none', () => {
    putRecord(home, at(60))
    removeSessionRecord(home)
    expect(recordText(home)).toBeUndefined()
    expect(() => removeSessionRecord(home)).not.toThrow()
  })
})
