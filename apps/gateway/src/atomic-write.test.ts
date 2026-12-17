import {chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, test} from 'bun:test'

import {buildAtomicWriteCommand, buildOperatorListenerProbe} from './deploy'

// `buildAtomicWriteCommand` is a shell script that runs on the host, with the bytes on stdin. These tests run that script
// itself, against a real directory, with real interruptions (a stream that ends early, a failing write, a signal), so what
// they show is what the host would do, not what a mock says.

const isRoot = process.getuid?.() === 0

let root: string
let target: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'atomic-write-'))
  mkdirSync(join(root, 'deploy'))
  target = join(root, 'deploy', 'compose.override.yaml')
})
afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

const OLD = 'services:\n  gateway:\n    environment:\n      GATEWAY_OPERATOR_BIND_HOST: 172.21.0.2\n'
const NEW = 'services:\n  gateway:\n    image: ghcr.io/marcusrbrown/infra-gateway@sha256:bbbb\n'

async function run(command: string, stdin: string): Promise<{exitCode: number; stderr: string}> {
  const proc = Bun.spawn(['sh', '-c', command], {stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
  proc.stdin.write(new TextEncoder().encode(stdin))
  await proc.stdin.end()
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  return {exitCode, stderr}
}

const files = (): string[] => readdirSync(join(root, 'deploy')).toSorted()

describe('the atomic write command', () => {
  test('a complete write replaces the file with exactly the bytes, mode 0600, and leaves nothing else', async () => {
    writeFileSync(target, OLD)
    const result = await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW)
    expect(result.exitCode).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(NEW)
    expect(statSync(target).mode & 0o777).toBe(0o600)
    expect(files()).toEqual(['compose.override.yaml'])
  })

  test('a first write creates the file the same way', async () => {
    const result = await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW)
    expect(result.exitCode).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(NEW)
    expect(statSync(target).mode & 0o777).toBe(0o600)
  })

  test('multi-byte content and a final newline arrive byte for byte (the length is bytes, not characters)', async () => {
    const text = 'a: "é—✓"\n'
    const result = await run(buildAtomicWriteCommand(target, new TextEncoder().encode(text).length), text)
    expect(result.exitCode).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(text)
  })

  test('an interrupted write (the stream ends after part of the bytes) leaves the old file byte-identical and no temp file', async () => {
    writeFileSync(target, OLD)
    const result = await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW.slice(0, 20))
    expect(result.exitCode).not.toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(OLD)
    expect(files()).toEqual(['compose.override.yaml'])
  })

  test('a stream that ends before any byte leaves the old file as it was', async () => {
    writeFileSync(target, OLD)
    const result = await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), '')
    expect(result.exitCode).not.toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(OLD)
    expect(files()).toEqual(['compose.override.yaml'])
  })

  test('an interrupted first write leaves no file at the final path', async () => {
    const result = await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW.slice(0, 5))
    expect(result.exitCode).not.toBe(0)
    expect(files()).toEqual([])
  })

  test('more bytes than the length is refused too', async () => {
    writeFileSync(target, OLD)
    const result = await run(buildAtomicWriteCommand(target, 5), NEW)
    expect(result.exitCode).not.toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(OLD)
    expect(files()).toEqual(['compose.override.yaml'])
  })

  test('a signal while the write is in flight leaves the old file and no temp file', async () => {
    writeFileSync(target, OLD)
    const proc = Bun.spawn(['sh', '-c', buildAtomicWriteCommand(target, 1000)], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    proc.stdin.write(new TextEncoder().encode('partial'))
    await proc.stdin.flush()
    await Bun.sleep(150)
    proc.kill('SIGTERM')
    // A shell runs its trap once the foreground `cat` returns, and a dropped ssh connection ends stdin as it signals.
    await proc.stdin.end()
    await proc.exited
    // The shell may need a moment to finish its trap.
    await Bun.sleep(100)
    expect(readFileSync(target, 'utf8')).toBe(OLD)
    expect(files()).toEqual(['compose.override.yaml'])
  })

  test.skipIf(isRoot)(
    'a write that fails (the directory cannot be written) changes nothing and leaves no temp file',
    async () => {
      writeFileSync(target, OLD)
      chmodSync(join(root, 'deploy'), 0o555)
      try {
        const result = await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW)
        expect(result.exitCode).not.toBe(0)
        expect(readFileSync(target, 'utf8')).toBe(OLD)
        expect(files()).toEqual(['compose.override.yaml'])
      } finally {
        chmodSync(join(root, 'deploy'), 0o755)
      }
    },
  )

  test('the bytes never appear in the command, which names only the path, the temp file and a length', () => {
    const command = buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length)
    expect(command).not.toContain('sha256:bbbb')
    // The write goes to a temp file beside the target, and a move puts it in place.
    expect(command).toMatch(/cat > "\$t"/)
    expect(command).toMatch(/mv -f "\$t" '/)
    expect(command.indexOf('cat >')).toBeLessThan(command.indexOf('mv -f'))
    // Anything it removes is the temp file it made.
    expect(command.match(/\brm\b/g)).toHaveLength(1)
    expect(command).toContain(`trap 'rm -f "$t"' EXIT`)
  })

  test('the temp file is beside the target, so the move is a rename on one filesystem', () => {
    const command = buildAtomicWriteCommand(target, 1)
    expect(command).toContain(`t='${target}.tmp.'$$`)
  })

  test('a path with a single quote is refused, not quoted: the deploy never writes one', () => {
    expect(() => buildAtomicWriteCommand("/opt/gateway/it's", 1)).toThrow(/single quote/)
  })
})

async function probe(path: string): Promise<string> {
  const proc = Bun.spawn(['sh', '-c', buildOperatorListenerProbe(path)], {stdout: 'pipe', stderr: 'pipe'})
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return stdout.trim()
}

describe('the listener probe reads what the atomic write leaves', () => {
  // The probe reads the compose override as the verdict on whether the listener runs. The deploy writes that file with
  // `buildAtomicWriteCommand`, so a deploy that is interrupted leaves the old file whole or no file at all, never an empty or
  // truncated one. An existing install with an empty override therefore comes from outside the deploy, and reads as absent.
  test('after an interrupted write over a live listener, the probe still sees the listener', async () => {
    writeFileSync(target, OLD)
    await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW.slice(0, 20))
    expect(await probe(target)).toBe('OPERATOR_PRESENT')
  })

  test('after an interrupted first write the probe sees an install with no override, not a truncated one', async () => {
    await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW.slice(0, 20))
    expect(await probe(target)).toBe('OPERATOR_UNKNOWN_EXISTING')
  })
})
