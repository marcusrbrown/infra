import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {retire, RETIRE_COMMENT, retireScript, type RetireExec} from './retire-deploy-key'

// The retirement script runs under a real `sh` against temp files and a real local `ssh-keygen` with throwaway keys. No host
// is reached. Every generated private key is chmod 600 explicitly: a runner whose temp dir carries an inherited default ACL
// would otherwise hand `ssh-keygen -y` a 0644 key, which it refuses.

interface Key {
  priv: string
  line: string
  blob: string
  fp: string
}

async function keygen(
  dir: string,
  name: string,
  comment: string,
  env: Record<string, string | undefined> = process.env,
): Promise<Key> {
  const priv = join(dir, name)
  const proc = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', priv], {
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  })
  if ((await proc.exited) !== 0) throw new Error('ssh-keygen failed')
  chmodSync(priv, 0o600)
  const line = readFileSync(`${priv}.pub`, 'utf8').trim()
  const lf = Bun.spawn(['ssh-keygen', '-lf', `${priv}.pub`], {stdout: 'pipe'})
  const [out] = await Promise.all([new Response(lf.stdout).text(), lf.exited])
  return {priv, line, blob: line.split(/\s+/)[1] ?? '', fp: out.split(/\s+/)[1] ?? ''}
}

interface Fixture {
  dir: string
  authorized: string
  bootstrap: Key
  previous: Key
  next: Key
  operator: Key
}

async function fixture(env: Record<string, string | undefined> = process.env): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'keeweb-retire-'))
  mkdirSync(join(dir, 'ssh'))
  const bootstrap = await keygen(join(dir, 'ssh'), 'id_ed25519', 'deploy-kw@box', env)
  const previous = await keygen(dir, 'previous', RETIRE_COMMENT, env)
  const next = await keygen(dir, 'next', RETIRE_COMMENT, env)
  const operator = await keygen(dir, 'operator', 'marcus@laptop', env)
  return {dir, authorized: join(dir, 'authorized_keys'), bootstrap, previous, next, operator}
}

async function withFixture<T>(body: (f: Fixture) => Promise<T>): Promise<T> {
  const f = await fixture()
  try {
    return await body(f)
  } finally {
    rmSync(f.dir, {recursive: true, force: true})
  }
}

interface Run {
  code: number
  stdout: string
  stderr: string
  after: string
}

async function runScript(
  f: Fixture,
  options: {newFp?: string; dryRun?: boolean; priv?: string; env?: Record<string, string>} = {},
): Promise<Run> {
  const proc = Bun.spawn(['sh', '-s'], {
    stdin: new TextEncoder().encode(retireScript),
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: f.dir,
      AUTH_FILE: f.authorized,
      PRIV_KEY: options.priv ?? f.bootstrap.priv,
      NEW_FP: options.newFp ?? f.next.fp,
      DRY_RUN: options.dryRun === true ? '1' : '0',
      ...options.env,
    },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return {code, stdout, stderr, after: existsSync(f.authorized) ? readFileSync(f.authorized, 'utf8') : ''}
}

const write = (f: Fixture, lines: string[], mode = 0o640): void => {
  writeFileSync(f.authorized, `${lines.join('\n')}\n`, {mode})
  chmodSync(f.authorized, mode)
}

describe('retire-deploy-key: which entries go', () => {
  it('second rotation: removes only the previous CI key, though the stale bootstrap .pub is still on the host', async () => {
    await withFixture(async f => {
      // The first rotation removed the bootstrap entry; its `.pub` stays on disk, stale.
      expect(readFileSync(`${f.bootstrap.priv}.pub`, 'utf8')).toContain('deploy-kw@box')
      const lines = [`# ${f.bootstrap.line}`, f.operator.line, f.previous.line, '', '   # an old note', f.next.line]
      write(f, lines)
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(run.stdout).toContain(`RETIRED ${f.previous.fp}`)
      expect(run.stdout).not.toContain(`RETIRED ${f.operator.fp}`)
      expect(run.stdout).not.toContain(`RETIRED ${f.next.fp}`)
      // Only the previous CI key's line is gone: everything else is byte for byte as it was, in order.
      expect(run.after).toBe(`${lines.filter(line => line !== f.previous.line).join('\n')}\n`)
    })
  })

  it('first rotation: removes the bootstrap entry, found by the private key and not by a stale .pub', async () => {
    await withFixture(async f => {
      // The `.pub` file no longer matches the private key: the private key decides.
      writeFileSync(`${f.bootstrap.priv}.pub`, `${f.operator.line}\n`)
      write(f, [f.bootstrap.line, f.operator.line, f.next.line])
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(run.stdout).toContain(`RETIRED ${f.bootstrap.fp}`)
      expect(run.stdout).not.toContain(`RETIRED ${f.operator.fp}`)
      expect(run.after).toBe(`${f.operator.line}\n${f.next.line}\n`)
    })
  })

  it('removes the previous CI key and a still-authorized bootstrap entry together, and nothing else', async () => {
    await withFixture(async f => {
      write(f, [f.bootstrap.line, f.previous.line, f.operator.line, f.next.line])
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(run.after).toBe(`${f.operator.line}\n${f.next.line}\n`)
    })
  })

  it('works with no bootstrap private key on the host: the CI-comment rule still applies', async () => {
    await withFixture(async f => {
      rmSync(f.bootstrap.priv)
      write(f, [f.operator.line, f.previous.line, f.next.line])
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(run.after).toBe(`${f.operator.line}\n${f.next.line}\n`)
    })
  })

  it('never touches an entry that matches neither rule: an operator key stays, even with a near-miss comment', async () => {
    await withFixture(async f => {
      const near = await keygen(f.dir, 'near', `${RETIRE_COMMENT}-other`)
      const prefixed = await keygen(f.dir, 'prefixed', `x ${RETIRE_COMMENT}`)
      write(f, [near.line, prefixed.line, f.operator.line, f.previous.line, f.next.line])
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(run.after).toBe(`${near.line}\n${prefixed.line}\n${f.operator.line}\n${f.next.line}\n`)
    })
  })

  it('matches an entry with options before the key type, and keeps its options on the entries it leaves', async () => {
    await withFixture(async f => {
      const options = 'restrict,from="10.0.0.1, host with space",command="echo ssh-ed25519 decoy"'
      write(f, [`${options} ${f.previous.line}`, `no-pty ${f.operator.line}`, f.next.line])
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(run.after).toBe(`no-pty ${f.operator.line}\n${f.next.line}\n`)
    })
  })

  it('handles a last line with no trailing newline', async () => {
    await withFixture(async f => {
      writeFileSync(f.authorized, `${f.operator.line}\n${f.previous.line}\n${f.next.line}`, {mode: 0o600})
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(run.after).toBe(`${f.operator.line}\n${f.next.line}\n`)
    })
  })
})

describe('retire-deploy-key: it stops, and changes nothing, when it cannot be sure', () => {
  it('stops with a message and exit 4 when the retire set is empty', async () => {
    await withFixture(async f => {
      write(f, [f.operator.line, f.next.line])
      const before = readFileSync(f.authorized, 'utf8')
      const run = await runScript(f)
      expect(run.code).toBe(4)
      expect(run.stderr).toContain('nothing to retire')
      expect(run.after).toBe(before)
    })
  })

  it('stops with exit 3 when NEW_FP is not in the file, even though other CI entries are', async () => {
    await withFixture(async f => {
      write(f, [f.operator.line, f.previous.line])
      const before = readFileSync(f.authorized, 'utf8')
      const run = await runScript(f)
      expect(run.code).toBe(3)
      expect(run.stderr).toContain('NEW_FP is not an active entry')
      expect(run.after).toBe(before)
    })
  })

  it('does not count a commented-out NEW_FP line as present', async () => {
    await withFixture(async f => {
      write(f, [f.operator.line, f.previous.line, `# ${f.next.line}`])
      const before = readFileSync(f.authorized, 'utf8')
      const run = await runScript(f)
      expect(run.code).toBe(3)
      expect(run.after).toBe(before)
    })
  })

  it('stops with exit 2 when ssh-keygen cannot read the bootstrap private key', async () => {
    await withFixture(async f => {
      writeFileSync(f.bootstrap.priv, 'not a key\n', {mode: 0o600})
      write(f, [f.previous.line, f.next.line])
      const before = readFileSync(f.authorized, 'utf8')
      const run = await runScript(f)
      expect(run.code).toBe(2)
      expect(run.after).toBe(before)
    })
  })

  it('stops with exit 2 when authorized_keys is not readable, and when an input is missing', async () => {
    await withFixture(async f => {
      write(f, [f.previous.line, f.next.line])
      const gone = await runScript(f, {env: {AUTH_FILE: join(f.dir, 'missing')}})
      expect(gone.code).toBe(2)
      expect(gone.stderr).toContain('not readable')
      const blank = await runScript(f, {env: {NEW_FP: ''}})
      expect(blank.code).toBe(2)
      expect(blank.stderr).toContain('required')
    })
  })

  it('fails loudly, exit 6, when the rewrite did not take: a retired fingerprint is still there afterwards', async () => {
    await withFixture(async f => {
      write(f, [f.operator.line, f.previous.line, f.next.line])
      // A `mv` that does nothing leaves the old file in place.
      const shim = join(f.dir, 'shim')
      mkdirSync(shim)
      writeFileSync(join(shim, 'mv'), '#!/bin/sh\nexit 0\n', {mode: 0o755})
      const run = await runScript(f, {env: {PATH: `${shim}:${process.env.PATH ?? '/usr/bin:/bin'}`}})
      expect(run.code).toBe(6)
      expect(run.stderr).toContain('verification failed')
      expect(run.stderr).toContain(f.previous.fp)
    })
  })

  it('changes nothing on a dry run, and says what it would retire', async () => {
    await withFixture(async f => {
      write(f, [f.operator.line, f.previous.line, f.next.line])
      const before = readFileSync(f.authorized, 'utf8')
      const run = await runScript(f, {dryRun: true})
      expect(run.code, run.stderr).toBe(0)
      expect(run.stdout).toContain(`RETIRE ${f.previous.fp}`)
      expect(run.stdout).toContain('RETIRE_DRY_RUN')
      expect(run.stdout).not.toContain('RETIRED')
      expect(run.after).toBe(before)
    })
  })
})

describe('retire-deploy-key: what it keeps and what it prints', () => {
  it('keeps the file mode, and leaves no temporary file beside it', async () => {
    await withFixture(async f => {
      write(f, [f.operator.line, f.previous.line, f.next.line], 0o640)
      const run = await runScript(f)
      expect(run.code, run.stderr).toBe(0)
      expect(statSync(f.authorized).mode & 0o777).toBe(0o640)
      const leftovers = Bun.spawnSync([
        'sh',
        '-c',
        String.raw`ls "${f.dir}" | grep '^authorized_keys\.'`,
      ]).stdout.toString()
      expect(leftovers).toBe('')
    })
  })

  it('never prints a private key: only fingerprints and fixed words', async () => {
    await withFixture(async f => {
      write(f, [f.operator.line, f.previous.line, f.next.line])
      const run = await runScript(f)
      const text = `${run.stdout}\n${run.stderr}`
      expect(text).not.toContain('PRIVATE KEY')
      for (const key of [f.bootstrap, f.previous, f.next, f.operator]) {
        const body = readFileSync(key.priv, 'utf8').split('\n')[1] ?? ''
        expect(text).not.toContain(body)
      }
    })
  })
})

function recorder(code = 0) {
  const calls: {command: string; stdin: string}[] = []
  const exec: RetireExec = async (command, stdin) => {
    calls.push({command, stdin})
    return {code, stdout: 'RETIRE_OK', stderr: ''}
  }
  return {calls, exec}
}

describe('retire(): the command that runs it', () => {
  const FP = `SHA256:${'A'.repeat(43)}`

  it('sends the script on stdin with the fixed paths and the fingerprint in the environment, and nothing else on the command line', async () => {
    const r = recorder()
    await retire({newFp: FP, dryRun: false, exec: r.exec})
    expect(r.calls).toHaveLength(1)
    expect(r.calls[0]?.stdin).toBe(retireScript)
    const command = r.calls[0]?.command ?? ''
    expect(command).toContain(`NEW_FP='${FP}'`)
    expect(command).toContain("AUTH_FILE='/home/deploy-kw/.ssh/authorized_keys'")
    expect(command).toContain("PRIV_KEY='/home/deploy-kw/.ssh/id_ed25519'")
    expect(command).toContain('DRY_RUN=0')
    expect(command.endsWith('sh -s')).toBe(true)
  })

  it('passes DRY_RUN=1 for a dry run', async () => {
    const r = recorder()
    await retire({newFp: FP, dryRun: true, exec: r.exec})
    expect(r.calls[0]?.command).toContain('DRY_RUN=1')
  })

  it('refuses anything that is not a SHA256 fingerprint, before it runs a command', async () => {
    for (const bad of ['', 'abc', "SHA256:x'; rm -rf /; '", `MD5:${'A'.repeat(43)}`, `${FP} extra`]) {
      const r = recorder()
      await expect(retire({newFp: bad, dryRun: false, exec: r.exec})).rejects.toThrow('fingerprint')
      expect(r.calls, bad).toEqual([])
    }
  })

  it('throws, naming the exit code, when the script fails, and returns the output when it succeeds', async () => {
    await expect(retire({newFp: FP, dryRun: false, exec: recorder(4).exec})).rejects.toThrow('exit code 4')
    expect(await retire({newFp: FP, dryRun: false, exec: recorder().exec})).toContain('RETIRE_OK')
  })
})

describe('the runbook uses the tested script, not a copy of the logic', () => {
  const runbook = readFileSync(join(import.meta.dir, '..', '..', '..', 'docs', 'runbooks', 'vault.md'), 'utf8')
  const section = runbook.slice(runbook.indexOf('### KeeWeb deploy key'))

  it('generates and appends the key with the fixed comment, and retires through retire-deploy-key.ts with --new-fp', () => {
    expect(section).toContain(`-C ${RETIRE_COMMENT}`)
    expect(section).toContain(`"${RETIRE_COMMENT}"`)
    expect(section).toContain('apps/keeweb/server/retire-deploy-key.ts --new-fp "$NEW_FP"')
    expect(section).toContain('--dry-run')
  })

  it('no longer asks the operator to pick the old fingerprint by hand or by the .pub file', () => {
    expect(section).not.toContain("OLD='SHA256")
    expect(section).not.toContain('id_ed25519.pub')
    expect(section).not.toMatch(/the one whose comment is not today/)
  })
})

// A runner whose temp directory carries an inherited default ACL makes ssh-keygen leave private keys 0644, which
// `ssh-keygen -y` then refuses. This wraps ssh-keygen to do what such an ACL does: the fixture's chmod must still hold.
describe('retire-deploy-key: the fixtures do not depend on the temp directory\u2019s ACL', () => {
  it('retires correctly with keys that ssh-keygen left 0644', async () => {
    const shim = mkdtempSync(join(tmpdir(), 'keeweb-retire-acl-'))
    try {
      const real = Bun.which('ssh-keygen') ?? '/usr/bin/ssh-keygen'
      writeFileSync(
        join(shim, 'ssh-keygen'),
        `#!/bin/sh\n'${real}' "$@" || exit $?\nfor a; do last=$a; done\n[ -f "$last" ] && chmod 644 "$last"\nexit 0\n`,
        {mode: 0o755},
      )
      const f = await fixture({...process.env, PATH: `${shim}:${process.env.PATH ?? '/usr/bin:/bin'}`})
      try {
        expect(statSync(f.bootstrap.priv).mode & 0o777).toBe(0o600)
        write(f, [f.bootstrap.line, f.previous.line, f.operator.line, f.next.line])
        const run = await runScript(f)
        expect(run.code, run.stderr).toBe(0)
        expect(run.after).toBe(`${f.operator.line}\n${f.next.line}\n`)
      } finally {
        rmSync(f.dir, {recursive: true, force: true})
      }
    } finally {
      rmSync(shim, {recursive: true, force: true})
    }
  })
})
