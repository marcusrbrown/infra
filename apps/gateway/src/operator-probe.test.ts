import {chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, test} from 'bun:test'

import {buildOperatorListenerProbe} from './deploy'

// The probe is a shell script that runs on the host. These tests run that script itself, against real files, so the
// decisions it makes (live listener, none, cannot tell) are the ones tested, not a mock's.

const isRoot = process.getuid?.() === 0

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'operator-probe-'))
})
afterEach(() => {
  for (const path of [join(root, 'locked'), join(root, 'deploy', 'compose.override.yaml')]) {
    try {
      chmodSync(path, 0o755)
    } catch {
      // not there
    }
  }
  rmSync(root, {recursive: true, force: true})
})

async function probe(overridePath: string): Promise<{exitCode: number; stdout: string}> {
  const proc = Bun.spawn(['sh', '-c', buildOperatorListenerProbe(overridePath)], {stdout: 'pipe', stderr: 'pipe'})
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return {exitCode, stdout: stdout.trim()}
}

const override = (): string => join(root, 'deploy', 'compose.override.yaml')
const write = (text: string): void => {
  mkdirSync(join(root, 'deploy'), {recursive: true})
  writeFileSync(override(), text)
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

// What `buildComposeOverride` writes for a gateway whose operator listener is on, and for one whose listener is off.
const LIVE = `services:
  gateway:
    image: ghcr.io/marcusrbrown/infra-gateway@sha256:aaaa
    environment:
      GATEWAY_OPERATOR_BIND_HOST: 172.21.0.2
      GATEWAY_OPERATOR_BIND_PORT: 9300
      GATEWAY_OPERATOR_PUBLIC_ORIGIN: https://dashboard.fro.bot
    ports:
      - '10.116.0.3:9300:9300'
`
const OFF = `services:
  gateway:
    image: ghcr.io/marcusrbrown/infra-gateway@sha256:aaaa
    environment:
      GATEWAY_OPERATOR_PUSH_ENABLED: true
`

// The deploy writes the compose override atomically (`buildAtomicWriteCommand`: a temp file, a length check, then a move), so a
// deploy that is cut off leaves the old override whole or none, never an empty or truncated one. An existing install whose
// override is empty or truncated therefore comes from outside the deploy; the probe reads such a file as it finds it.
describe('the operator listener probe', () => {
  test('a live listener: the override carries the operator bind', async () => {
    write(LIVE)
    expect(await probe(override())).toEqual({exitCode: 0, stdout: 'OPERATOR_PRESENT'})
  })

  test('a live listener with no VPC publish is still live: the bind env is the sign', async () => {
    write(LIVE.replace(/ {4}ports:\n.*\n/, ''))
    expect(await probe(override())).toEqual({exitCode: 0, stdout: 'OPERATOR_PRESENT'})
  })

  test('no listener: an override without the operator bind', async () => {
    write(OFF)
    expect(await probe(override())).toEqual({exitCode: 0, stdout: 'OPERATOR_ABSENT'})
  })

  test('a commented-out line is not a listener', async () => {
    write(`${OFF}      # GATEWAY_OPERATOR_BIND_HOST: 172.21.0.2\n`)
    expect(await probe(override())).toEqual({exitCode: 0, stdout: 'OPERATOR_ABSENT'})
  })

  test('first install: no deploy directory under a searchable ancestor is confirmed absent', async () => {
    expect(await probe(override())).toEqual({exitCode: 0, stdout: 'OPERATOR_ABSENT'})
  })

  // `git clean -xfd` removes the override while the old container keeps running, so a deploy interrupted after that leaves an
  // install that has a deploy directory, no override, and possibly a live listener. That is not a fresh host.
  test('an existing deploy directory with no override is unknown, not absent, and exits non-zero', async () => {
    mkdirSync(join(root, 'deploy'))
    const result = await probe(override())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_UNKNOWN_EXISTING')
  })

  test('an existing deploy directory with other files but no override is unknown too', async () => {
    mkdirSync(join(root, 'deploy', 'secrets'), {recursive: true})
    writeFileSync(join(root, 'deploy', 'compose.yaml'), 'services: {}\n')
    const result = await probe(override())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_UNKNOWN_EXISTING')
  })

  test('an existing deploy directory with an override that carries the listener is present', async () => {
    write(LIVE)
    writeFileSync(join(root, 'deploy', 'compose.yaml'), 'services: {}\n')
    expect(await probe(override())).toEqual({exitCode: 0, stdout: 'OPERATOR_PRESENT'})
  })

  test('an existing deploy directory with an override that does not is absent', async () => {
    write(OFF)
    writeFileSync(join(root, 'deploy', 'compose.yaml'), 'services: {}\n')
    expect(await probe(override())).toEqual({exitCode: 0, stdout: 'OPERATOR_ABSENT'})
  })

  test.skipIf(isRoot)('an existing deploy directory that cannot be searched is inconclusive, not unknown', async () => {
    mkdirSync(join(root, 'deploy'))
    chmodSync(join(root, 'deploy'), 0o000)
    const result = await probe(override())
    chmodSync(join(root, 'deploy'), 0o755)
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test('a deploy directory that is a dangling symlink is inconclusive', async () => {
    symlinkSync(join(root, 'nowhere'), join(root, 'deploy'))
    const result = await probe(override())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test.skipIf(isRoot)('an override that cannot be read is inconclusive, and exits non-zero', async () => {
    write(LIVE)
    chmodSync(override(), 0o000)
    const result = await probe(override())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test('an override that is a directory is inconclusive', async () => {
    mkdirSync(override(), {recursive: true})
    const result = await probe(override())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test('an override that is a dangling symlink is inconclusive', async () => {
    mkdirSync(join(root, 'deploy'))
    symlinkSync(join(root, 'nowhere'), override())
    const result = await probe(override())
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test.skipIf(isRoot)('a missing tree beneath an ancestor that cannot be searched is inconclusive', async () => {
    mkdirSync(join(root, 'locked'))
    chmodSync(join(root, 'locked'), 0o000)
    const result = await probe(join(root, 'locked', 'deploy', 'compose.override.yaml'))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test('a missing tree beneath a dangling symlink is inconclusive', async () => {
    symlinkSync(join(root, 'nowhere'), join(root, 'opt'))
    const result = await probe(join(root, 'opt', 'deploy', 'compose.override.yaml'))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test('a path component that is a file is inconclusive', async () => {
    writeFileSync(join(root, 'opt'), 'not a directory')
    const result = await probe(join(root, 'opt', 'deploy', 'compose.override.yaml'))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('OPERATOR_INCONCLUSIVE')
  })

  test('it only reads: no redirect, no /dev path and none of rm, mv, cp, chmod, mknod, tee, ln, touch, mkdir', () => {
    const script = buildOperatorListenerProbe('/opt/gateway/deploy/compose.override.yaml')
    expect(script).not.toMatch(/[<>]/)
    expect(script).not.toContain('/dev/')
    expect(script).not.toMatch(/\b(?:rm|mv|cp|chmod|chown|mknod|tee|ln|touch|mkdir|dd|sed|install)\b/)
    expect(script).toContain('OPERATOR_LISTENER_PROBE')
  })

  test('it leaves the tree exactly as it found it', async () => {
    write(LIVE)
    const before = listing(root)
    await probe(override())
    await probe(join(root, 'opt', 'gateway', 'deploy', 'compose.override.yaml'))
    expect(listing(root)).toEqual([...before])
  })
})
