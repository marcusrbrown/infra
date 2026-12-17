import {chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

// `deploy.sh` runs ssh, rsync and scp. These tests put recording stand-ins for the three on PATH, copy the script beside a
// fake `dist/`, and read back what each command was given: no host is reached.

const SCRIPT = resolve(import.meta.dir, '..', 'deploy.sh')

let root = ''
let log = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'keeweb-script-test-'))
  log = join(root, 'calls.log')
  writeFileSync(log, '')
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(root, 'app', 'dist'), {recursive: true})
  copyFileSync(SCRIPT, join(root, 'app', 'deploy.sh'))
  for (const name of ['index.html', 'config.json', 'kw.igg.ms.conf', 'kw-security-headers.conf']) {
    writeFileSync(join(root, 'app', 'dist', name), 'x')
  }
  // One line per call: the command, then each argument between bars, newlines folded so a multi-line remote command stays one line.
  for (const name of ['ssh', 'scp', 'rsync']) {
    const stub = join(root, 'bin', name)
    writeFileSync(
      stub,
      `#!/bin/sh\nprintf '%s' "${name}" >> "$CALLS_LOG"\nprintf ' |%s' "$@" | tr '\\n' ' ' >> "$CALLS_LOG"\necho >> "$CALLS_LOG"\n`,
    )
    chmodSync(stub, 0o755)
  }
})

afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

async function run(args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn(['bash', join(root, 'app', 'deploy.sh'), ...args], {
    env: {
      PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
      HOME: root,
      CALLS_LOG: log,
      HOST: 'host.example.test',
      ...extraEnv,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return {
    stdout,
    stderr,
    exitCode,
    calls: readFileSync(log, 'utf8')
      .split('\n')
      .filter(line => line !== ''),
  }
}

describe('deploy.sh: the ssh identity', () => {
  it('names the key file, and only that identity, on every ssh, scp and rsync when KEEWEB_SSH_KEY_FILE is set', async () => {
    const keyFile = join(root, 'id')
    writeFileSync(keyFile, 'key\n', {mode: 0o600})
    const {exitCode, calls, stderr} = await run(['--nginx'], {KEEWEB_SSH_KEY_FILE: keyFile})
    expect(exitCode, stderr).toBe(0)
    // backup ssh, rsync, two scp, activation ssh.
    expect(calls.map(line => line.split(' ')[0])).toEqual(['ssh', 'rsync', 'scp', 'scp', 'ssh'])
    for (const line of calls.filter(entry => !entry.startsWith('rsync'))) {
      expect(line, line).toContain(`|-i |${keyFile} |-o |IdentitiesOnly=yes `)
    }
    const rsync = calls.find(line => line.startsWith('rsync')) ?? ''
    expect(rsync).toContain(`|-e |ssh -i ${keyFile} -o IdentitiesOnly=yes `)
    // The identity options come before everything else, so no remote command can be taken for one.
    expect(calls[0]?.startsWith(`ssh |-i |${keyFile}`)).toBe(true)
  })

  it('names the key file on the content-only deploy too', async () => {
    const keyFile = join(root, 'id')
    writeFileSync(keyFile, 'key\n', {mode: 0o600})
    const {exitCode, calls} = await run([], {KEEWEB_SSH_KEY_FILE: keyFile})
    expect(exitCode).toBe(0)
    expect(calls.map(line => line.split(' ')[0])).toEqual(['ssh', 'rsync', 'ssh'])
    for (const line of calls.filter(entry => !entry.startsWith('rsync'))) expect(line).toContain('|-i |')
  })

  it('leaves every command as it was when the variable is unset: the ssh-agent decides', async () => {
    const {exitCode, calls} = await run(['--nginx'])
    expect(exitCode).toBe(0)
    expect(calls).toHaveLength(5)
    for (const line of calls) {
      expect(line, line).not.toContain('|-i ')
      expect(line, line).not.toContain('IdentitiesOnly')
      expect(line, line).not.toContain('|-e ')
    }
  })

  it('treats an empty variable as unset', async () => {
    const {exitCode, calls} = await run([], {KEEWEB_SSH_KEY_FILE: ''})
    expect(exitCode).toBe(0)
    for (const line of calls) expect(line).not.toContain('|-i ')
  })

  it('refuses a key path that is not a file, before any command runs', async () => {
    const {exitCode, stderr, calls} = await run([], {KEEWEB_SSH_KEY_FILE: join(root, 'missing')})
    expect(exitCode).toBe(1)
    expect(stderr).toContain('KEEWEB_SSH_KEY_FILE')
    expect(calls).toEqual([])
  })

  it('refuses a key path outside the plain-path alphabet, before any command runs', async () => {
    for (const name of ['with space', "quo'te", 'semi;colon']) {
      const keyFile = join(root, name)
      writeFileSync(keyFile, 'key\n')
      const {exitCode, stderr, calls} = await run([], {KEEWEB_SSH_KEY_FILE: keyFile})
      expect(exitCode, name).toBe(1)
      expect(stderr, name).toContain('KEEWEB_SSH_KEY_FILE')
      expect(calls, name).toEqual([])
    }
  })

  it('still refuses an unknown argument', async () => {
    const {exitCode, calls} = await run(['--force'])
    expect(exitCode).toBe(1)
    expect(calls).toEqual([])
  })
})
