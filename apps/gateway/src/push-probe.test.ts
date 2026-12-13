import {chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, test} from 'bun:test'

import {buildPushFilesProbe, OPERATOR_PUSH_VAPID_SECRET_SPECS} from './deploy'

// The probe is a shell script that runs on the host. These tests run that script itself, against real directories, so the
// decisions it makes (present, absent, cannot tell) are the ones tested, not a mock's.

const FILES = OPERATOR_PUSH_VAPID_SECRET_SPECS.map(spec => spec.hostFile)
const isRoot = process.getuid?.() === 0

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'push-probe-'))
})
afterEach(() => {
  // Undo any chmod 000 so the tree can be removed.
  for (const path of [join(root, 'locked'), join(root, 'deploy', 'secrets')]) {
    try {
      chmodSync(path, 0o755)
    } catch {
      // not there
    }
  }
  rmSync(root, {recursive: true, force: true})
})

async function probe(secretsDir: string): Promise<{exitCode: number; stdout: string}> {
  const proc = Bun.spawn(['sh', '-c', buildPushFilesProbe(secretsDir)], {stdout: 'pipe', stderr: 'pipe'})
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return {exitCode, stdout: stdout.trim()}
}

const secrets = (): string => join(root, 'deploy', 'secrets')
const makeSecretsDir = (): void => {
  mkdirSync(secrets(), {recursive: true})
}

function listing(dir: string): string[] {
  const out: string[] = []
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, {withFileTypes: true})) {
      const full = join(path, entry.name)
      out.push(full)
      if (entry.isDirectory()) walk(full)
    }
  }
  walk(dir)
  return out.toSorted()
}

describe('the push files probe', () => {
  test('clean absence: a searchable secrets directory with none of the files', async () => {
    makeSecretsDir()
    writeFileSync(join(secrets(), 'gateway-token'), 'other secret')
    expect(await probe(secrets())).toEqual({exitCode: 0, stdout: 'PUSH_ABSENT'})
  })

  test('any one of the four files is present', async () => {
    for (const file of FILES) {
      rmSync(join(root, 'deploy'), {recursive: true, force: true})
      makeSecretsDir()
      writeFileSync(join(secrets(), file), 'x')
      expect(await probe(secrets()), file).toEqual({exitCode: 0, stdout: 'PUSH_PRESENT'})
    }
  })

  test('a dangling symlink counts as present', async () => {
    makeSecretsDir()
    symlinkSync(join(root, 'nowhere'), join(secrets(), FILES[1] ?? ''))
    expect(await probe(secrets())).toEqual({exitCode: 0, stdout: 'PUSH_PRESENT'})
  })

  test.skipIf(isRoot)('a secrets directory that cannot be searched is inconclusive, and exits non-zero', async () => {
    makeSecretsDir()
    writeFileSync(join(secrets(), FILES[0] ?? ''), 'x')
    chmodSync(secrets(), 0o000)
    const result = await probe(secrets())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('PUSH_INCONCLUSIVE')
  })

  test('first install: no deploy directory under a searchable ancestor is confirmed absent', async () => {
    // The deploy creates /opt/gateway/deploy/secrets only after the clone, and this probe runs before it. A missing tree
    // under an ancestor that can be searched is ENOENT, not a hidden file.
    expect(await probe(join(root, 'opt', 'gateway', 'deploy', 'secrets'))).toEqual({exitCode: 0, stdout: 'PUSH_ABSENT'})
  })

  test.skipIf(isRoot)('a missing directory beneath an ancestor that cannot be searched is inconclusive', async () => {
    mkdirSync(join(root, 'locked'))
    chmodSync(join(root, 'locked'), 0o000)
    const result = await probe(join(root, 'locked', 'deploy', 'secrets'))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('PUSH_INCONCLUSIVE')
  })

  test('a missing directory beneath a dangling symlink is inconclusive', async () => {
    symlinkSync(join(root, 'nowhere'), join(root, 'opt'))
    const result = await probe(join(root, 'opt', 'deploy', 'secrets'))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('PUSH_INCONCLUSIVE')
  })

  test('a path component that is a file, not a directory, is inconclusive', async () => {
    writeFileSync(join(root, 'opt'), 'not a directory')
    const result = await probe(join(root, 'opt', 'deploy', 'secrets'))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('PUSH_INCONCLUSIVE')
  })

  test('a secrets path that is itself a file is inconclusive', async () => {
    mkdirSync(join(root, 'deploy'))
    writeFileSync(secrets(), 'not a directory')
    const result = await probe(secrets())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('PUSH_INCONCLUSIVE')
  })

  test('it only reads: the command has no redirect, no /dev path and none of rm, mv, cp, chmod, mknod, tee, ln, touch, mkdir', () => {
    const script = buildPushFilesProbe('/opt/gateway/deploy/secrets')
    expect(script).not.toMatch(/[<>]/)
    expect(script).not.toContain('/dev/')
    expect(script).not.toMatch(/\b(?:rm|mv|cp|chmod|chown|mknod|tee|ln|touch|mkdir|dd|sed|install)\b/)
    // The sentinel the deploy and its tests look for.
    expect(script).toContain('PUSH_FILES_PROBE')
  })

  test('it leaves the tree exactly as it found it', async () => {
    makeSecretsDir()
    writeFileSync(join(secrets(), FILES[2] ?? ''), 'x')
    symlinkSync(join(root, 'nowhere'), join(secrets(), FILES[3] ?? ''))
    const before = listing(root)
    await probe(secrets())
    await probe(join(root, 'opt', 'gateway', 'deploy', 'secrets'))
    expect(listing(root)).toEqual([...before])
  })
})
