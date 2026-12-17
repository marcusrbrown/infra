import {chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, test} from 'bun:test'

import {buildAtomicWriteCommand, buildOperatorListenerProbe} from './deploy'

// `buildAtomicWriteCommand` is a shell script that runs on the host, with the bytes on stdin. These tests run that script
// itself, against a real directory, with real interruptions (a stream that ends early, a failing write, a signal), so what
// they show is what the host would do, not what a mock says.

const isRoot = process.getuid?.() === 0

/**
 * What a `getfacl -p` listing grants beyond the owner, as a list of problems (empty: nothing). Judged on the *effective*
 * permission: on Linux a group or named entry that the mask cuts down prints as `group::rwx   #effective:---`, and the raw
 * `rwx` grants nothing there. An entry with no `#effective:` comment is judged on its raw permission. The group, other and
 * every named user or group entry must be `---`, and the mask, when there is one, must be `---`. Default entries (a
 * directory's) are not about the file and are skipped.
 */
export function aclProblems(listing: string): string[] {
  const problems: string[] = []
  for (const line of listing.split('\n')) {
    const entry =
      /^(default:)?(user|group|mask|other):([^:\s]*):([r-][w-][x-])(?:\s+#effective:([r-][w-][x-]))?\s*$/.exec(
        line.trim(),
      )
    if (entry === null || entry[1] !== undefined) continue
    const [, , kind, name, raw, cut] = entry
    if (kind === 'user' && name === '') continue
    const effective = cut ?? raw
    if (effective !== '---') problems.push(`${kind}:${name}: effective ${effective} (raw ${raw})`)
  }
  return problems
}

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

  test('the temp file is made by mktemp beside the target, so the move is a rename on one filesystem', () => {
    const command = buildAtomicWriteCommand(target, 1)
    expect(command).toContain(`t=$(mktemp '${join(root, 'deploy')}/.compose.override.yaml.XXXXXX') || exit 1`)
    // Created private and made private again before any byte is written; a failed creation stops the command.
    expect(command.indexOf('mktemp')).toBeLessThan(command.indexOf('chmod 600 "$t"'))
    expect(command.indexOf('chmod 600 "$t"')).toBeLessThan(command.indexOf('cat >'))
    expect(command).toMatch(/chmod 600 "\$t" \|\| exit 1/)
    // The traps are armed before the file exists, so no window leaves one behind, and they remove only `$t`.
    expect(command.indexOf('trap')).toBeLessThan(command.indexOf('mktemp'))
  })

  test('a path with no directory is refused', () => {
    expect(() => buildAtomicWriteCommand('compose.override.yaml', 1)).toThrow(/absolute path/)
  })

  test('a failed mktemp stops the command before it writes, and the old file is untouched', async () => {
    writeFileSync(target, OLD)
    // A directory that does not exist: mktemp cannot create the temp file there.
    const missing = join(root, 'nowhere', 'compose.override.yaml')
    const result = await run(buildAtomicWriteCommand(missing, 5), 'hello')
    expect(result.exitCode).not.toBe(0)
    expect(readFileSync(target, 'utf8')).toBe(OLD)
    expect(files()).toEqual(['compose.override.yaml'])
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

// A `getfacl -p` listing as Linux prints it for a 0600 file under a default ACL of u::rwx,g::rwx,o::rx: the group entry is
// still `rwx` on its own line, and the mask cuts it down to nothing.
const LINUX_PRIVATE = `# file: /tmp/atomic/deploy/.compose.override.yaml.Ab3dEf
# owner: runner
# group: runner
user::rw-
group::rwx\t\t\t#effective:---
mask::---
other::---
`

describe('aclProblems judges effective permissions', () => {
  test('the Linux listing of a private file under a default ACL has no problem, though its group entry reads rwx', () => {
    expect(LINUX_PRIVATE).toContain('group::rwx')
    expect(aclProblems(LINUX_PRIVATE)).toEqual([])
  })

  test('a plain 0600 file with no ACL entries has no problem', () => {
    expect(aclProblems('# file: f\n# owner: u\n# group: g\nuser::rw-\ngroup::---\nother::---\n')).toEqual([])
  })

  test('a named entry cut to nothing by the mask has no problem; with no #effective comment its raw permission counts', () => {
    expect(aclProblems('user::rw-\nuser:alice:rw-\t#effective:---\ngroup::---\nmask::---\nother::---\n')).toEqual([])
    expect(aclProblems('user::rw-\nuser:alice:r--\ngroup::---\nmask::---\nother::---\n')).toEqual([
      'user:alice: effective r-- (raw r--)',
    ])
  })

  test('the 0664 case Fro Bot saw is a problem: group write and other read', () => {
    const wide = 'user::rw-\ngroup::rw-\nmask::rw-\nother::r--\n'
    expect(aclProblems(wide)).toEqual([
      'group:: effective rw- (raw rw-)',
      'mask:: effective rw- (raw rw-)',
      'other:: effective r-- (raw r--)',
    ])
  })

  test('a group entry that really is rwx (effective too) is a problem, and so is a mask that is not ---', () => {
    expect(aclProblems('user::rw-\ngroup::rwx\t#effective:rwx\nmask::rwx\nother::---\n')).toEqual([
      'group:: effective rwx (raw rwx)',
      'mask:: effective rwx (raw rwx)',
    ])
    expect(aclProblems('user::rw-\ngroup::---\nmask::r--\nother::---\n')).toEqual(['mask:: effective r-- (raw r--)'])
  })

  test('default: entries of a directory are not the file', () => {
    expect(
      aclProblems('user::rwx\ngroup::---\nother::---\ndefault:user::rwx\ndefault:group::rwx\ndefault:other::r-x\n'),
    ).toEqual([])
  })
})

/** Starts the write, sends part of the bytes, and returns what the directory holds while the write is still open. */
async function midWrite(
  command: string,
  part: string,
): Promise<{finish: (rest: string) => Promise<void>; temp: string[]}> {
  const proc = Bun.spawn(['sh', '-c', command], {stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
  proc.stdin.write(new TextEncoder().encode(part))
  await proc.stdin.flush()
  for (let waited = 0; waited < 3000; waited += 25) {
    if (files().some(name => name !== 'compose.override.yaml')) break
    await Bun.sleep(25)
  }
  const finish = async (rest: string): Promise<void> => {
    proc.stdin.write(new TextEncoder().encode(rest))
    await proc.stdin.end()
    await proc.exited
  }
  return {finish, temp: files().filter(name => name !== 'compose.override.yaml')}
}

describe('the temp file is private', () => {
  test('mid-write, the temp file is a dot-file beside the target with no group or other access, whatever the caller umask', async () => {
    writeFileSync(target, OLD)
    const length = new TextEncoder().encode(NEW).length
    const {finish, temp} = await midWrite(`umask 000; ${buildAtomicWriteCommand(target, length)}`, NEW.slice(0, 10))
    try {
      expect(temp).toHaveLength(1)
      expect(temp[0]).toMatch(/^\.compose\.override\.yaml\.[A-Za-z0-9]{6}$/)
      expect(statSync(join(root, 'deploy', temp[0] ?? '')).mode & 0o777).toBe(0o600)
    } finally {
      await finish(NEW.slice(10))
    }
    expect(readFileSync(target, 'utf8')).toBe(NEW)
    expect(statSync(target).mode & 0o777).toBe(0o600)
    expect(files()).toEqual(['compose.override.yaml'])
  })

  test('the final file is 0600 over an old file that was wider', async () => {
    writeFileSync(target, OLD)
    chmodSync(target, 0o666)
    await run(buildAtomicWriteCommand(target, new TextEncoder().encode(NEW).length), NEW)
    expect(statSync(target).mode & 0o777).toBe(0o600)
  })

  // A default POSIX ACL on the directory is applied to a new file whatever the umask: a file made with `cat >` under
  // `umask 077` came out 0664 there. `mktemp` creates the file 0600 and `chmod 600` pins it, so the ACL grants nothing.
  const acl = (() => {
    if (Bun.which('setfacl') === null || Bun.which('getfacl') === null) return false
    const dir = mkdtempSync(join(tmpdir(), 'acl-probe-'))
    try {
      const set = Bun.spawnSync(['setfacl', '-d', '-m', 'u::rwx,g::rwx,o::rx', dir])
      if (set.exitCode !== 0) return false
      writeFileSync(join(dir, 'f'), 'x')
      const shown = new TextDecoder().decode(Bun.spawnSync(['getfacl', '-p', join(dir, 'f')]).stdout)
      return shown.includes('user::')
    } catch {
      return false
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })()
  const listing = (path: string): string => new TextDecoder().decode(Bun.spawnSync(['getfacl', '-p', path]).stdout)

  test.skipIf(!acl)(
    'under a default ACL granting group and other access, the temp file and the final file have none',
    async () => {
      Bun.spawnSync(['setfacl', '-d', '-m', 'u::rwx,g::rwx,o::rx', join(root, 'deploy')])
      // The premise: a plain `cat >` under umask 077 is wider here.
      Bun.spawnSync(['sh', '-c', `umask 077; : > '${join(root, 'deploy', 'plain')}'`])
      expect(statSync(join(root, 'deploy', 'plain')).mode & 0o077).not.toBe(0)
      rmSync(join(root, 'deploy', 'plain'))

      writeFileSync(target, OLD)
      const length = new TextEncoder().encode(NEW).length
      const {finish, temp} = await midWrite(buildAtomicWriteCommand(target, length), NEW.slice(0, 10))
      try {
        const path = join(root, 'deploy', temp[0] ?? '')
        expect(temp).toHaveLength(1)
        expect(statSync(path).mode & 0o077).toBe(0)
        expect(aclProblems(listing(path))).toEqual([])
      } finally {
        await finish(NEW.slice(10))
      }
      expect(readFileSync(target, 'utf8')).toBe(NEW)
      expect(statSync(target).mode & 0o777).toBe(0o600)
      expect(aclProblems(listing(target))).toEqual([])
    },
  )
})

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
