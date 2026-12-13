import {Buffer} from 'node:buffer'
import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  expiryWarning,
  isConsumerName,
  peekRecord,
  readStatusToken,
  statusTokenPath,
  unusableFileGuidance,
  writeStatusToken,
  type StatusTokenRecord,
} from './status-token-file'

const ORIGIN = 'https://vault.example.test'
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
    origin: ORIGIN,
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

describe('unusableFileGuidance', () => {
  const path = '/home/op/.config/infra/service-token-mcp-discord.json'
  const issue = 'infra auth status-token issue --role mcp-discord'

  it('an insecure mode is fixed in place: chmod 600, then replace. The file is not deleted', () => {
    const text = unusableFileGuidance('insecure-mode', path, issue)
    expect(text).toContain(`chmod 600 ${path}`)
    expect(text).toContain(`\`${issue} --replace\``)
    expect(text).not.toMatch(/delete/i)
  })

  it('a corrupt or unreadable file is revoked by accessor before it is deleted, then issued afresh', () => {
    for (const reason of ['invalid', 'unreadable'] as const) {
      const text = unusableFileGuidance(reason, path, issue)
      expect(text).toContain('infra auth status-token revoke <accessor>')
      expect(text.indexOf('revoke')).toBeLessThan(text.indexOf('delete'))
      expect(text).toContain(`\`${issue}\``)
      expect(text).not.toContain('--replace')
      expect(text).not.toContain('chmod')
    }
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

describe('peekRecord', () => {
  it('reads the accessor and the recorded origin of a lapsed or loosely-permissioned file, and nothing else', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(-5), {replace: false})
    chmodSync(path, 0o644)
    expect(peekRecord(path)).toEqual({accessor: 'accessor-0001', origin: ORIGIN})
  })

  it('is undefined for a missing file and for one that is not a status token record', () => {
    const path = statusTokenPath(home, 'workstation')
    expect(peekRecord(path)).toBeUndefined()
    writeStatusToken(path, record(90), {replace: false})
    writeFileSync(path, '{"accessor":"x"}', {mode: 0o600})
    expect(peekRecord(path)).toBeUndefined()
  })

  it('has no origin for a file written before origins were recorded, and still has its accessor', () => {
    const path = statusTokenPath(home, 'workstation')
    const {origin: _origin, ...legacy} = record(90)
    mkdirSync(join(home, '.config', 'infra'), {recursive: true, mode: 0o700})
    writeFileSync(path, JSON.stringify(legacy), {mode: 0o600})
    expect(peekRecord(path)).toEqual({accessor: 'accessor-0001', origin: undefined})
  })

  it('has no origin for a file whose origin is not a vault origin, rather than trusting it', () => {
    const path = statusTokenPath(home, 'workstation')
    mkdirSync(join(home, '.config', 'infra'), {recursive: true, mode: 0o700})
    writeFileSync(path, JSON.stringify({...record(90), origin: 'http://vault.example.test'}), {mode: 0o600})
    expect(peekRecord(path)).toEqual({accessor: 'accessor-0001', origin: undefined})
  })
})

describe('the recorded origin', () => {
  const path = () => statusTokenPath(home, 'workstation')
  const legacy = () => {
    const {origin: _origin, ...rest} = record(90)
    return rest
  }
  const writeRaw = (value: unknown) => {
    mkdirSync(join(home, '.config', 'infra'), {recursive: true, mode: 0o700})
    writeFileSync(path(), JSON.stringify(value), {mode: 0o600})
  }

  it('is written with the token and read back', () => {
    writeStatusToken(path(), record(90), {replace: false})
    expect(JSON.parse(readFileSync(path(), 'utf8'))).toMatchObject({origin: ORIGIN})
    const read = readStatusToken(path(), NOW)
    expect(read.ok && read.record.origin).toBe(ORIGIN)
  })

  it('makes a file without one `no-origin`, so the client can say to issue the token again', () => {
    writeRaw(legacy())
    expect(readStatusToken(path(), NOW)).toEqual({ok: false, reason: 'no-origin'})
  })

  it('is `no-origin` for a lapsed legacy file too: the format is the first thing wrong', () => {
    const {origin: _origin, ...rest} = record(-3)
    writeRaw(rest)
    expect(readStatusToken(path(), NOW)).toEqual({ok: false, reason: 'no-origin'})
  })

  it.each([
    ['plain HTTP', 'http://vault.example.test'],
    ['a path', 'https://vault.example.test/v1'],
    ['an empty string', ''],
    ['a number', 7],
  ])('refuses a file whose origin is %s as invalid', (_name, origin) => {
    writeRaw({...record(90), origin})
    expect(readStatusToken(path(), NOW)).toEqual({ok: false, reason: 'invalid'})
  })

  it('refuses to write a record with no valid origin, and leaves no file', () => {
    expect(() =>
      writeStatusToken(path(), record(90, {origin: 'http://vault.example.test'}), {replace: false}),
    ).toThrow()
    expect(() => writeStatusToken(path(), legacy() as unknown as StatusTokenRecord, {replace: false})).toThrow()
    expect(() => readFileSync(path())).toThrow()
  })

  it('still lets rotation and revocation read the accessor of a legacy file', () => {
    writeRaw(legacy())
    expect(peekRecord(path())?.accessor).toBe('accessor-0001')
  })
})

describe('writeStatusToken: a failed write leaves no partial file', () => {
  const real = {
    openSync: (path: string, flags: string, mode: number) => openSync(path, flags, mode),
    writeSync: (fd: number, bytes: Uint8Array, offset: number) => writeSync(fd, bytes, offset, bytes.length - offset),
    fchmodSync: (fd: number, mode: number) => fchmodSync(fd, mode),
    closeSync: (fd: number) => closeSync(fd),
    renameSync: (from: string, to: string) => renameSync(from, to),
    unlinkSync: (path: string) => unlinkSync(path),
  }
  const failing = (step: keyof typeof real, calls: string[] = []) => ({
    ...real,
    unlinkSync: (path: string) => {
      calls.push(path)
      real.unlinkSync(path)
    },
    [step]: () => {
      throw new Error(`${step} failed`)
    },
  })
  const directory = () => join(home, '.config', 'infra')

  it('removes the destination it created when the write fails after the create', () => {
    const path = statusTokenPath(home, 'workstation')
    expect(() => writeStatusToken(path, record(90), {replace: false, io: failing('writeSync')})).toThrow(
      'writeSync failed',
    )
    expect(readdirSync(directory())).toEqual([])
  })

  it('removes the destination it created when the chmod after the create fails', () => {
    const path = statusTokenPath(home, 'workstation')
    expect(() => writeStatusToken(path, record(90), {replace: false, io: failing('fchmodSync')})).toThrow(
      'fchmodSync failed',
    )
    expect(readdirSync(directory())).toEqual([])
  })

  it('never deletes a file that existed before the call: an EEXIST create leaves it as it was and removes nothing', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90, {accessor: 'first'}), {replace: false})
    const before = readFileSync(path, 'utf8')
    const unlinked: string[] = []
    expect(() =>
      writeStatusToken(path, record(90, {accessor: 'second'}), {
        replace: false,
        io: {...real, unlinkSync: (target: string) => unlinked.push(target)},
      }),
    ).toThrow('already exists')
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(unlinked).toEqual([])
  })

  it('never deletes a file another process created in the meantime (a failed write after a lost race removes nothing)', () => {
    const path = statusTokenPath(home, 'workstation')
    mkdirSync(directory(), {recursive: true, mode: 0o700})
    const unlinked: string[] = []
    const io = {
      ...real,
      // The other process wins the create: our exclusive open then fails, and nothing of ours exists to remove.
      openSync: (target: string, flags: string, mode: number) => {
        writeFileSync(target, 'someone else', {mode: 0o600})
        return real.openSync(target, flags, mode)
      },
      unlinkSync: (target: string) => unlinked.push(target),
    }
    expect(() => writeStatusToken(path, record(90), {replace: false, io})).toThrow('already exists')
    expect(readFileSync(path, 'utf8')).toBe('someone else')
    expect(unlinked).toEqual([])
  })

  it('removes the temporary file, and leaves the destination alone, when the temp write fails during replace', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90, {accessor: 'old'}), {replace: false})
    const before = readFileSync(path, 'utf8')
    expect(() =>
      writeStatusToken(path, record(90, {accessor: 'new'}), {replace: true, io: failing('writeSync')}),
    ).toThrow('writeSync failed')
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(readdirSync(directory())).toEqual(['status-token-workstation.json'])
  })

  it('removes the temporary file, and leaves the destination alone, when the rename fails during replace', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90, {accessor: 'old'}), {replace: false})
    const before = readFileSync(path, 'utf8')
    const unlinked: string[] = []
    expect(() =>
      writeStatusToken(path, record(90, {accessor: 'new'}), {replace: true, io: failing('renameSync', unlinked)}),
    ).toThrow('renameSync failed')
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(readdirSync(directory())).toEqual(['status-token-workstation.json'])
    expect(unlinked).toHaveLength(1)
    expect(unlinked[0]).toMatch(/\.tmp$/)
    expect(unlinked[0]).not.toBe(path)
  })

  it('still reports the original error when removing the partial file fails too', () => {
    const path = statusTokenPath(home, 'workstation')
    const io = {
      ...failing('writeSync'),
      unlinkSync: () => {
        throw new Error('unlink failed')
      },
    }
    expect(() => writeStatusToken(path, record(90), {replace: false, io})).toThrow('writeSync failed')
  })

  describe('short writes', () => {
    /** A write that takes at most `limit` bytes per call, the way a pipe or a full disk can. */
    const shortWrites = (limit: number, calls: number[] = []) => ({
      ...real,
      writeSync: (fd: number, bytes: Uint8Array, offset: number) => {
        const count = Math.min(limit, bytes.length - offset)
        calls.push(count)
        return writeSync(fd, bytes, offset, count)
      },
    })
    /** A write that makes some progress and then none. */
    const stallsAfter = (first: number) => {
      let calls = 0
      return {
        ...real,
        writeSync: (fd: number, bytes: Uint8Array, offset: number) => {
          calls += 1
          return calls === 1 ? writeSync(fd, bytes, offset, Math.min(first, bytes.length - offset)) : 0
        },
      }
    }

    it('writes the whole record when the OS takes it in pieces, on a fresh issue', () => {
      const path = statusTokenPath(home, 'workstation')
      const calls: number[] = []
      writeStatusToken(path, record(90), {replace: false, io: shortWrites(7, calls)})
      expect(calls.length).toBeGreaterThan(3)
      const read = readStatusToken(path, NOW)
      expect(read.ok && read.record).toEqual(record(90))
    })

    it('writes the whole record when the OS takes it in pieces, on a rotation', () => {
      const path = statusTokenPath(home, 'workstation')
      writeStatusToken(path, record(90, {accessor: 'old'}), {replace: false})
      writeStatusToken(path, record(90, {accessor: 'new'}), {replace: true, io: shortWrites(5)})
      const read = readStatusToken(path, NOW)
      expect(read.ok && read.record.accessor).toBe('new')
      expect(readdirSync(directory())).toEqual(['status-token-workstation.json'])
    })

    it('fails, and leaves no file, when a write makes no progress during a fresh issue', () => {
      const path = statusTokenPath(home, 'workstation')
      expect(() => writeStatusToken(path, record(90), {replace: false, io: stallsAfter(10)})).toThrow('no progress')
      expect(readdirSync(directory())).toEqual([])
    })

    it('fails before the rename when a write makes no progress during a rotation: the old file and its token stay', () => {
      const path = statusTokenPath(home, 'workstation')
      writeStatusToken(path, record(90, {accessor: 'old'}), {replace: false})
      const before = readFileSync(path, 'utf8')
      const renamed: string[] = []
      const io = {
        ...stallsAfter(10),
        renameSync: (from: string, to: string) => {
          renamed.push(to)
          real.renameSync(from, to)
        },
      }
      expect(() => writeStatusToken(path, record(90, {accessor: 'new'}), {replace: true, io})).toThrow('no progress')
      expect(renamed).toEqual([])
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect(readdirSync(directory())).toEqual(['status-token-workstation.json'])
    })

    it('fails when the first write takes nothing at all', () => {
      const path = statusTokenPath(home, 'workstation')
      const io = {...real, writeSync: () => 0}
      expect(() => writeStatusToken(path, record(90), {replace: false, io})).toThrow('no progress')
      expect(readdirSync(directory())).toEqual([])
    })

    it('counts bytes, not characters', () => {
      const path = statusTokenPath(home, 'workstation')
      const calls: number[] = []
      writeStatusToken(path, record(90), {replace: false, io: shortWrites(1024, calls)})
      expect(calls.reduce((a, b) => a + b, 0)).toBe(Buffer.byteLength(readFileSync(path, 'utf8')))
    })
  })
  it('writes the same 0600 file as before on success, with or without replace', () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(path, record(90), {replace: false})
    expect(statSync(path).mode & 0o777).toBe(0o600)
    writeStatusToken(path, record(90, {accessor: 'second'}), {replace: true})
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(directory())).toEqual(['status-token-workstation.json'])
  })
})
