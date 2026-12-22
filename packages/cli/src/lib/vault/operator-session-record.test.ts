import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir, userInfo} from 'node:os'
import {dirname, join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  extendSession,
  forgetSession,
  readSessionState,
  recordSignIn,
  removeSessionRecord,
  sessionRecordPath,
  writeSessionRecord,
} from './operator-session-record'

const ORIGIN = 'https://vault.example.test'
const NOW = new Date('2026-12-05T12:00:00.000Z')
const at = (seconds: number): string => new Date(NOW.getTime() + seconds * 1000).toISOString()
const record = (expiresIn: number) => ({origin: ORIGIN, signedInAt: at(-600), expiresAt: at(expiresIn)})

let home: string
let path: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'session-record-'))
  path = join(home, '.config', 'infra', 'operator-session.json')
})
afterEach(() => {
  if (existsSync(dirname(path))) chmodSync(dirname(path), 0o700)
  rmSync(home, {recursive: true, force: true})
})

function writeRaw(text: string, mode = 0o600): void {
  mkdirSync(dirname(path), {recursive: true})
  writeFileSync(path, text, {mode})
  chmodSync(path, mode)
}

const state = (now: Date = NOW) => readSessionState(home, ORIGIN, now)

describe('the real account is off limits under bun test', () => {
  it('has no path for the real home directory, so nothing there is read or written', () => {
    expect(sessionRecordPath(userInfo().homedir)).toBeUndefined()
    expect(sessionRecordPath(`${userInfo().homedir}/`)).toBeUndefined()
    expect(sessionRecordPath(home)).toBe(path)
  })
})

describe('writeSessionRecord', () => {
  it('writes the four non-secret fields, 0600, in a 0700 directory, leaving no temporary file', () => {
    expect(writeSessionRecord(home, record(3600))).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({version: 1, ...record(3600)})
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
    expect([...new Bun.Glob('*').scanSync({cwd: dirname(path), dot: true})]).toEqual(['operator-session.json'])
  })

  it('replaces an earlier record', () => {
    writeSessionRecord(home, record(60))
    writeSessionRecord(home, record(3600))
    expect(state()).toMatchObject({state: 'active', record: {expiresAt: at(3600)}})
  })

  it('refuses to store anything beyond those fields', () => {
    expect(writeSessionRecord(home, {...record(60), token: 'hvs.secret'} as ReturnType<typeof record>)).toBe(false)
    expect(existsSync(path)).toBe(false)
  })

  it('answers false, and throws nothing, when the directory cannot be written', () => {
    mkdirSync(dirname(path), {recursive: true})
    chmodSync(dirname(path), 0o500)
    expect(writeSessionRecord(home, record(60))).toBe(false)
  })
})

describe('readSessionState', () => {
  it('is signed out with no record', () => {
    expect(state()).toEqual({state: 'signed-out'})
  })

  it('is active with the minutes left rounded up', () => {
    writeSessionRecord(home, record(90))
    expect(state()).toEqual({state: 'active', record: {version: 1, ...record(90)}, minutesLeft: 2})
  })

  it('counts the expiry instant itself as expired', () => {
    writeSessionRecord(home, record(60))
    const expiry = Date.parse(at(60))
    expect(state(new Date(expiry - 1))).toMatchObject({state: 'active', minutesLeft: 1})
    expect(state(new Date(expiry))).toMatchObject({state: 'expired', record: {expiresAt: at(60)}})
    expect(state(new Date(expiry + 1)).state).toBe('expired')
  })

  it.each([
    ['not JSON', '{'],
    ['another version', JSON.stringify({version: 2, ...record(60)})],
    ['an extra field', JSON.stringify({version: 1, ...record(60), token: 'hvs.x'})],
    ['a bad date', JSON.stringify({version: 1, ...record(60), expiresAt: 'soon'})],
    ['a bad origin', JSON.stringify({version: 1, ...record(60), origin: 'http://vault.example.test'})],
  ])('is unknown for %s', (_label, text) => {
    writeRaw(text)
    expect(state()).toEqual({state: 'unknown', reason: 'invalid'})
  })

  it('is unknown for a file other users can read, and for one that cannot be read', () => {
    writeRaw(JSON.stringify({version: 1, ...record(60)}), 0o644)
    expect(state()).toEqual({state: 'unknown', reason: 'insecure-mode'})
    writeRaw(JSON.stringify({version: 1, ...record(60)}), 0o000)
    expect(state()).toEqual({state: 'unknown', reason: 'unreadable'})
  })

  it('is unknown, never active or expired, for another vault or one that does not resolve', () => {
    for (const expiresIn of [3600, -3600]) {
      writeSessionRecord(home, record(expiresIn))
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
    writeSessionRecord(home, record(60))
    expect(removeSessionRecord(home)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(removeSessionRecord(home)).toBe(true)
  })

  it('answers false, and throws nothing, when it cannot', () => {
    writeSessionRecord(home, record(60))
    chmodSync(dirname(path), 0o500)
    expect(removeSessionRecord(home)).toBe(false)
  })
})

describe('recordSignIn', () => {
  it('records now and now plus the lease', () => {
    expect(recordSignIn(home, ORIGIN, 3600, NOW)).toEqual({recorded: true})
    expect(state()).toMatchObject({record: {signedInAt: at(0), expiresAt: at(3600)}})
  })

  it.each([[undefined], [0], [-1], ['3600'], [Number.MAX_VALUE]])(
    'removes the earlier record when the lease is %p, so it cannot speak for the new session',
    lease => {
      writeSessionRecord(home, record(-60))
      expect(recordSignIn(home, ORIGIN, lease, NOW)).toEqual({recorded: false, stale: undefined})
      expect(state()).toEqual({state: 'signed-out'})
    },
  )

  it('names a stale record it could neither replace nor remove', () => {
    writeSessionRecord(home, record(-60))
    chmodSync(dirname(path), 0o500)
    expect(recordSignIn(home, ORIGIN, 3600, NOW)).toEqual({recorded: false, stale: path})
  })
})

describe('extendSession and forgetSession act only on the sign-in the caller saw', () => {
  const seen = {version: 1 as const, ...record(60)}

  it('moves the expiry and keeps the sign-in time', () => {
    writeSessionRecord(home, record(60))
    extendSession(home, seen, 3600, NOW)
    expect(state()).toMatchObject({record: {signedInAt: seen.signedInAt, expiresAt: at(3600)}})
  })

  it('creates nothing when there was no record', () => {
    extendSession(home, undefined, 3600, NOW)
    expect(existsSync(path)).toBe(false)
  })

  it('leaves a newer sign-in alone', () => {
    const newer = {origin: ORIGIN, signedInAt: at(-1), expiresAt: at(3600)}
    writeSessionRecord(home, newer)
    extendSession(home, seen, 5, NOW)
    forgetSession(home, seen)
    expect(state()).toMatchObject({record: newer})
  })

  it('forgets the sign-in it saw', () => {
    writeSessionRecord(home, record(60))
    forgetSession(home, seen)
    expect(state()).toEqual({state: 'signed-out'})
  })
})
