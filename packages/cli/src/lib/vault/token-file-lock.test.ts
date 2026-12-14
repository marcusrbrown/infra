import {closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {lockPathFor, withTokenFileLocks} from './token-file-lock'

let dir: string
let target: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'token-lock-'))
  target = join(dir, 'service-token-mcp-discord.json')
})
afterEach(() => {
  rmSync(dir, {recursive: true, force: true})
})

describe('withTokenFileLocks', () => {
  it('holds a lock file next to the token file while it runs, and removes it afterwards', async () => {
    let during = false
    const result = await withTokenFileLocks([target], async () => {
      during = existsSync(lockPathFor(target))
      return 'done'
    })
    expect(result).toEqual({ok: true, value: 'done'})
    expect(during).toBe(true)
    expect(existsSync(lockPathFor(target))).toBe(false)
    expect(lockPathFor(target)).toBe(`${target}.lock`)
  })

  it('removes the lock when the work throws, and passes the error on', async () => {
    await expect(
      withTokenFileLocks([target], async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(existsSync(lockPathFor(target))).toBe(false)
  })

  it('refuses a second holder while the first runs: names the file, the pid, and that nothing changed', async () => {
    let inner: Awaited<ReturnType<typeof withTokenFileLocks<string>>> | undefined
    await withTokenFileLocks([target], async () => {
      inner = await withTokenFileLocks([target], async () => 'second')
    })
    expect(inner?.ok).toBe(false)
    const message = inner?.ok === false ? inner.message : ''
    expect(message).toContain(String(process.pid))
    expect(message).toContain(lockPathFor(target))
    expect(message).toContain('Nothing was changed')
    // The second one's refusal did not take the first one's lock with it.
    expect(existsSync(lockPathFor(target))).toBe(false)
  })

  it('a lock left by a process that is gone is not removed for you: the message names the path and the command', async () => {
    writeFileSync(lockPathFor(target), '999999\n', {mode: 0o600})
    const result = await withTokenFileLocks([target], async () => 'never', {isAlive: () => false})
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('999999')
    expect(message).toContain('is not running')
    expect(message).toContain(`rm ${lockPathFor(target)}`)
    expect(readFileSync(lockPathFor(target), 'utf8')).toBe('999999\n')
  })

  it('a live holder from another pid is reported as running', async () => {
    writeFileSync(lockPathFor(target), '4242\n', {mode: 0o600})
    const result = await withTokenFileLocks([target], async () => 'never', {isAlive: pid => pid === 4242})
    const message = result.ok ? '' : result.message
    expect(message).toContain('4242')
    expect(message).toContain('is running')
    expect(message).not.toContain('rm ')
  })

  it('takes several locks in a fixed order and releases the ones it got when a later one is busy', async () => {
    const other = join(dir, 'status-token-workstation.json')
    writeFileSync(lockPathFor(other), '4242\n', {mode: 0o600})
    const result = await withTokenFileLocks([target, other], async () => 'never', {isAlive: () => true})
    expect(result.ok).toBe(false)
    expect(existsSync(lockPathFor(target))).toBe(false)
    expect(existsSync(lockPathFor(other))).toBe(true)
  })

  it('creates the directory when the token file has never been written', async () => {
    const nested = join(dir, 'x', 'y', 'status-token-a.json')
    const result = await withTokenFileLocks([nested], async () => 1)
    expect(result).toEqual({ok: true, value: 1})
  })
})

describe('a lock that cannot finish being written is never left behind', () => {
  const real = {openSync, writeSync, closeSync}

  it('a failed pid write removes the lock file it just made', async () => {
    const result = await withTokenFileLocks([target], async () => 'never', {
      fs: {
        ...real,
        writeSync: () => {
          throw Object.assign(new Error('ENOSPC'), {code: 'ENOSPC'})
        },
      },
    })
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('Nothing was changed')
    expect(existsSync(lockPathFor(target))).toBe(false)
    // The next run is not blocked by it.
    expect((await withTokenFileLocks([target], async () => 1)).ok).toBe(true)
  })

  it('a failed close removes it too, and the descriptor is still closed once', async () => {
    let closes = 0
    const result = await withTokenFileLocks([target], async () => 'never', {
      fs: {
        ...real,
        closeSync: fd => {
          closes += 1
          real.closeSync(fd)
          throw Object.assign(new Error('EIO'), {code: 'EIO'})
        },
      },
    })
    expect(result.ok).toBe(false)
    expect(closes).toBe(1)
    expect(existsSync(lockPathFor(target))).toBe(false)
  })

  it('a failure on the second of two locks releases the first as well', async () => {
    const other = join(dir, 'status-token-workstation.json')
    let writes = 0
    const result = await withTokenFileLocks([target, other], async () => 'never', {
      fs: {
        ...real,
        writeSync: ((fd: number, text: string) => {
          writes += 1
          if (writes === 2) throw new Error('EIO')
          return real.writeSync(fd, text)
        }) as typeof writeSync,
      },
    })
    expect(result.ok).toBe(false)
    expect(existsSync(lockPathFor(target))).toBe(false)
    expect(existsSync(lockPathFor(other))).toBe(false)
  })
})
