import type {Runner, RunOptions, RunResult, SshTarget} from './remote'

import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {afterAll, describe, expect, it} from 'bun:test'

import {
  applyManagedFile,
  bashCommand,
  closeMasterArgv,
  createRemoteExec,
  expectSentinel,
  FILE_SENTINELS,
  managedFileScript,
  safePath,
  shellQuote,
  sshArgv,
  withRemote,
} from './remote'

const ok = (stdout: string): RunResult => ({exitCode: 0, stdout, stderr: ''})

interface Call {
  argv: readonly string[]
  options: RunOptions | undefined
}

function recorder(answer: (argv: readonly string[]) => RunResult = () => ok('')): {run: Runner; calls: Call[]} {
  const calls: Call[] = []
  const run: Runner = async (argv, options) => {
    calls.push({argv, options})
    return answer(argv)
  }
  return {run, calls}
}

describe('shellQuote and bashCommand', () => {
  it('single-quotes a value and escapes embedded quotes', () => {
    expect(shellQuote('plain')).toBe("'plain'")
    expect(shellQuote("it's")).toBe(String.raw`'it'\''s'`)
  })

  it('runs a script under bash with pipefail as one quoted argument', () => {
    expect(bashCommand('echo hi')).toBe("bash -o pipefail -c 'echo hi'")
  })
})

describe('safePath', () => {
  it('accepts an absolute path of plain characters', () => {
    expect(safePath('/mnt/vault/openbao/file')).toBe('/mnt/vault/openbao/file')
  })

  it('rejects a relative path, a traversal, a space, a quote and a shell metacharacter', () => {
    for (const bad of ['mnt/vault', '/mnt/../etc', '/mnt/va ult', "/mnt/'x", '/mnt/$(id)', '/mnt/a;b', '']) {
      expect(() => safePath(bad), bad).toThrow('Unsafe remote path')
    }
  })
})

describe('expectSentinel', () => {
  it('returns the recognised sentinel on the last line', () => {
    expect(expectSentinel(ok('noise\nVAULT_OK\n'), ['VAULT_OK', 'VAULT_OTHER'], 'step')).toBe('VAULT_OK')
  })

  it('fails closed on a non-zero exit, naming the step and the exit code', () => {
    expect(() => expectSentinel({exitCode: 3, stdout: '', stderr: 'boom'}, ['VAULT_OK'], 'probe the thing')).toThrow(
      /probe the thing failed \(exit 3\): boom/,
    )
  })

  it('fails closed on exit 0 with an unrecognised or missing sentinel, naming what it expected', () => {
    expect(() => expectSentinel(ok('something else\n'), ['VAULT_A', 'VAULT_B'], 'probe')).toThrow(
      /probe: unrecognised answer from the host \(expected one of VAULT_A, VAULT_B\)/,
    )
    expect(() => expectSentinel(ok(''), ['VAULT_A'], 'probe')).toThrow('unrecognised answer')
  })

  it('does not accept a sentinel that is only an earlier line', () => {
    expect(() => expectSentinel(ok('VAULT_A\ntrailing\n'), ['VAULT_A'], 'probe')).toThrow('unrecognised answer')
  })
})

const TARGET: SshTarget = {
  host: '203.0.113.10',
  user: 'root',
  identityFile: undefined,
  controlPath: '/tmp/vt-cm-x/cm',
  knownHostsFile: undefined,
}

describe('createRemoteExec', () => {
  it('shares one control master and sends stdin outside argv', async () => {
    const {run, calls} = recorder()
    const exec = createRemoteExec(run, {...TARGET, identityFile: '/tmp/key'})

    await exec('echo hi', 'secret-bytes')

    const [call] = calls
    expect(call?.argv).toContain('ControlMaster=auto')
    expect(call?.argv).toContain('ControlPath=/tmp/vt-cm-x/cm')
    expect(call?.argv).toContain('IdentitiesOnly=yes')
    expect(call?.argv.at(-1)).toBe('echo hi')
    expect(JSON.stringify(call?.argv)).not.toContain('secret-bytes')
    expect(call?.options).toEqual({stdin: 'secret-bytes'})
  })

  it('never accepts a host key on first use: the key must already be pinned', async () => {
    const {run, calls} = recorder()
    await createRemoteExec(run, TARGET)('true')
    expect(calls[0]?.argv).toContain('StrictHostKeyChecking=yes')
    expect(calls[0]?.argv.join(' ')).not.toContain('accept-new')
  })

  it('reads the pinned keys from the given file, and from the default known_hosts when none is given', async () => {
    const {run, calls} = recorder()
    await createRemoteExec(run, {...TARGET, knownHostsFile: '/repo/.github/known_hosts'})('true')
    await createRemoteExec(run, TARGET)('true')
    expect(calls[0]?.argv).toContain('UserKnownHostsFile=/repo/.github/known_hosts')
    expect(calls[1]?.argv.join(' ')).not.toContain('UserKnownHostsFile')
  })

  it('sends no options at all when there is no stdin, and no identity flags when the agent is used', async () => {
    const {run, calls} = recorder()
    await createRemoteExec(run, TARGET)('true')
    expect(calls[0]?.options).toBeUndefined()
    expect(calls[0]?.argv).not.toContain('-i')
  })

  it('refuses a host ssh would read as an option, before any argv is built', async () => {
    const {run, calls} = recorder()
    const exec = createRemoteExec(run, {...TARGET, host: '-oProxyCommand=touch-pwned'})
    await expect(exec('true')).rejects.toThrow('Invalid SSH host')
    expect(calls).toHaveLength(0)
  })

  it('reads no user ssh config and no system known_hosts when isolated, whatever the connection does', async () => {
    const {run, calls} = recorder()
    const target = {...TARGET, isolated: true, knownHostsFile: '/tmp/vr/known_hosts'}
    await createRemoteExec(run, target)('true')
    const [argv = []] = calls.map(call => call.argv)
    expect(argv.slice(0, 3)).toEqual(['ssh', '-F', '/dev/null'])
    expect(argv).toContain('GlobalKnownHostsFile=/dev/null')
    expect(argv).toContain('UserKnownHostsFile=/tmp/vr/known_hosts')
    expect(argv).toContain('StrictHostKeyChecking=yes')
    expect(closeMasterArgv(target).slice(0, 3)).toEqual(['ssh', '-F', '/dev/null'])
    // Not isolated: the argv is what it was.
    expect(sshArgv(TARGET, 'true')).not.toContain('-F')
  })

  describe('the offline kit identity', () => {
    const KIT = {...TARGET, offlineKit: true, identityFile: '/tmp/kit/key', knownHostsFile: '/tmp/vr/known_hosts'}

    it('with a key file: no user config, pinned host keys, only that key, no agent, no shared connection', () => {
      const argv = sshArgv(KIT, 'true')
      expect(argv.slice(0, 3)).toEqual(['ssh', '-F', '/dev/null'])
      expect(argv).toContain('GlobalKnownHostsFile=/dev/null')
      expect(argv).toContain('UserKnownHostsFile=/tmp/vr/known_hosts')
      expect(argv).toContain('StrictHostKeyChecking=yes')
      expect(argv.join(' ')).toContain('-i /tmp/kit/key')
      // With a key file the one identity is that file: `IdentityFile=none` would be wrong here.
      expect(argv).not.toContain('IdentityFile=none')
      expect(argv).toContain('IdentitiesOnly=yes')
      expect(argv).toContain('IdentityAgent=none')
      expect(argv).toContain('ControlMaster=no')
      expect(argv.some(arg => arg.startsWith('ControlPath=') || arg.startsWith('ControlPersist='))).toBe(false)
    })

    it('with no key: only the agent’s keys are offered, never a default identity file from the home directory', () => {
      const argv = sshArgv({...KIT, identityFile: undefined}, 'true')
      expect(argv).toContain('IdentityFile=none')
      expect(argv).not.toContain('-i')
      expect(argv).not.toContain('IdentityAgent=none')
      expect(argv.slice(0, 3)).toEqual(['ssh', '-F', '/dev/null'])
      expect(argv).toContain('ControlMaster=no')
    })

    it('refuses to run without the pinned known_hosts, before any argv exists', async () => {
      const {run, calls} = recorder()
      const exec = createRemoteExec(run, {...KIT, knownHostsFile: undefined})
      await expect(exec('true')).rejects.toThrow('pinned known_hosts')
      expect(calls).toHaveLength(0)
    })

    it('has no master to close: withRemote runs only the steps', async () => {
      const {run, calls} = recorder()
      await withRemote(
        {run, ...makeDeps([])},
        {privateKey: 'KEY', remoteUser: 'root', knownHostsFile: '/tmp/vr/known_hosts', offlineKit: true},
        '203.0.113.10',
        async exec => {
          await exec('true')
        },
      )
      expect(calls).toHaveLength(1)
      expect(calls.every(call => !call.argv.includes('exit'))).toBe(true)
    })
  })

  it('closes the master with ssh -O exit through the same socket', () => {
    const argv = closeMasterArgv(TARGET)
    expect(argv.slice(-3)).toEqual(['-O', 'exit', 'root@203.0.113.10'])
    expect(argv).toContain('ControlPath=/tmp/vt-cm-x/cm')
  })
})

// The script runs on the droplet. These tests run it here, with `stat` and `install` replaced by shell functions (they
// are GNU-only), so the real decision logic is what is under test.
describe('managedFileScript: owner and mode', () => {
  const dir = mkdtempSync('/tmp/vault-mf-')
  const path = `${dir}/.env`
  afterAll(() => rmSync(dir, {recursive: true, force: true}))

  async function run(options: {
    existing: string | undefined
    stat: string
  }): Promise<{exitCode: number; stdout: string}> {
    if (options.existing === undefined) rmSync(path, {force: true})
    else writeFileSync(path, options.existing)
    const preamble = `stat() { echo '${options.stat}'; }\ninstall() { echo "INSTALL $*"; }`
    const script = managedFileScript({path, mode: '0600', content: 'A=1\n'})
    const proc = Bun.spawn(['bash', '-o', 'pipefail', '-c', `${preamble}\n${script}`], {
      stdin: new TextEncoder().encode('A=1\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return {exitCode, stdout}
  }

  it('leaves a file alone when bytes, mode and owner all match', async () => {
    const result = await run({existing: 'A=1\n', stat: '600:0:0'})
    expect(result.stdout).toContain('VAULT_FILE_UNCHANGED')
    expect(result.stdout).not.toContain('INSTALL')
  })

  it('repairs a file whose bytes match but whose mode is wrong', async () => {
    const result = await run({existing: 'A=1\n', stat: '644:0:0'})
    expect(result.stdout).toContain('INSTALL -D -m 0600 -o 0 -g 0')
    expect(result.stdout).toContain('VAULT_FILE_CHANGED')
  })

  it('repairs a file whose bytes match but whose owner or group is wrong', async () => {
    for (const stat of ['600:1000:0', '600:0:1000', '600:1000:1000']) {
      const result = await run({existing: 'A=1\n', stat})
      expect(result.stdout, stat).toContain('INSTALL -D -m 0600 -o 0 -g 0')
      expect(result.stdout, stat).toContain('VAULT_FILE_CHANGED')
    }
  })

  it('writes a file whose bytes differ, or that is missing, with the right mode and owner', async () => {
    for (const existing of ['A=2\n', undefined]) {
      const result = await run({existing, stat: '600:0:0'})
      expect(result.stdout, String(existing)).toContain('INSTALL -D -m 0600 -o 0 -g 0')
      expect(result.stdout, String(existing)).toContain('VAULT_FILE_CHANGED')
    }
  })

  it('compares the mode written without its leading zero, as stat prints it, and refuses a mode it cannot read', () => {
    expect(managedFileScript({path: '/opt/vault/x', mode: '0644', content: ''})).toContain("= '644:0:0'")
    expect(managedFileScript({path: '/opt/vault/x', mode: '0600', content: ''})).toContain("= '600:0:0'")
    expect(() => managedFileScript({path: '/opt/vault/x', mode: '0600; rm', content: ''})).toThrow('Unsafe file mode')
  })
})

describe('managedFileScript', () => {
  it('reads the content from stdin, installs it with the given mode, and answers with a sentinel', () => {
    const script = managedFileScript({path: '/opt/vault/.env', mode: '0600', content: 'A=1\n'})
    expect(script).toContain('cat > "$t"')
    expect(script).toContain('install -D -m 0600 -o 0 -g 0 "$t" /opt/vault/.env')
    expect(script).toContain('VAULT_FILE_CHANGED')
    expect(script).toContain('VAULT_FILE_UNCHANGED')
    expect(script).not.toContain('A=1')
  })

  it('refuses an unsafe path before building a script', () => {
    expect(() => managedFileScript({path: '/opt/vault/.env; rm -rf /', mode: '0600', content: ''})).toThrow(
      'Unsafe remote path',
    )
  })

  it('runs the after-change hook only on a change', () => {
    const script = managedFileScript({
      path: '/etc/x.conf',
      mode: '0644',
      content: '',
      afterChange: 'systemctl reload x',
    })
    expect(script.indexOf('systemctl reload x')).toBeGreaterThan(script.indexOf('install -D'))
    expect(script.indexOf('systemctl reload x')).toBeLessThan(script.indexOf('echo VAULT_FILE_CHANGED'))
  })

  it('reports whether the file changed, passing the content as stdin only', async () => {
    const {run, calls} = recorder(() => ok('VAULT_FILE_CHANGED\n'))
    const exec = createRemoteExec(run, TARGET)
    const changed = await applyManagedFile(exec, {path: '/opt/vault/.env', mode: '0600', content: 'TOKEN=hunter2\n'})
    expect(changed).toBe(true)
    expect(calls[0]?.options?.stdin).toBe('TOKEN=hunter2\n')
    expect(JSON.stringify(calls[0]?.argv)).not.toContain('hunter2')
    expect(FILE_SENTINELS).toContain('VAULT_FILE_UNCHANGED')
  })

  it('fails closed when the host answers with something else', async () => {
    const {run} = recorder(() => ok('huh\n'))
    const exec = createRemoteExec(run, TARGET)
    await expect(applyManagedFile(exec, {path: '/opt/vault/x', mode: '0644', content: ''})).rejects.toThrow(
      'unrecognised answer',
    )
  })
})

function makeDeps(events: string[]) {
  return {
    materializeIdentity: (key: string) => {
      events.push(`materialize:${key.length}`)
      return {path: '/tmp/id', cleanup: () => events.push('identity-cleanup')}
    },
    makeControlDir: () => ({path: '/tmp/vt-cm-x', cleanup: () => events.push('control-cleanup')}),
  }
}

describe('withRemote', () => {
  it('closes the master and removes the key and the socket directory after the body returns', async () => {
    const events: string[] = []
    const {run, calls} = recorder()
    const result = await withRemote(
      {run, ...makeDeps(events)},
      {privateKey: 'KEY', remoteUser: 'root'},
      '203.0.113.10',
      async () => 42,
    )

    expect(result).toBe(42)
    expect(calls.at(-1)?.argv.slice(-3)).toEqual(['-O', 'exit', 'root@203.0.113.10'])
    expect(events).toEqual(['materialize:3', 'identity-cleanup', 'control-cleanup'])
  })

  it('does the same clean-up when the body throws', async () => {
    const events: string[] = []
    const {run, calls} = recorder()
    await expect(
      withRemote({run, ...makeDeps(events)}, {privateKey: 'KEY', remoteUser: 'root'}, '203.0.113.10', async () => {
        throw new Error('step failed')
      }),
    ).rejects.toThrow('step failed')

    expect(calls.at(-1)?.argv).toContain('exit')
    expect(events).toEqual(['materialize:3', 'identity-cleanup', 'control-cleanup'])
  })

  it('uses the ssh agent when there is no key: nothing is materialized', async () => {
    const events: string[] = []
    const {run} = recorder()
    await withRemote(
      {run, ...makeDeps(events)},
      {privateKey: undefined, remoteUser: 'root'},
      '203.0.113.10',
      async exec => {
        await exec('true')
      },
    )
    expect(events).toEqual(['control-cleanup'])
  })

  it('passes the isolation to every step, including the one that closes the master', async () => {
    const {run, calls} = recorder()
    await withRemote(
      {run, ...makeDeps([])},
      {privateKey: undefined, remoteUser: 'root', knownHostsFile: '/tmp/vr/known_hosts', isolated: true},
      '203.0.113.10',
      async exec => {
        await exec('true')
      },
    )
    expect(calls.length).toBeGreaterThanOrEqual(2)
    for (const call of calls) expect(call.argv.slice(0, 3), call.argv.join(' ')).toEqual(['ssh', '-F', '/dev/null'])
  })

  it('still cleans up when closing the master fails', async () => {
    const events: string[] = []
    const run: Runner = async argv => {
      if (argv.includes('exit')) throw new Error('no master')
      return ok('')
    }
    await withRemote({run, ...makeDeps(events)}, {privateKey: 'KEY', remoteUser: 'root'}, '203.0.113.10', async () => 1)
    expect(events).toEqual(['materialize:3', 'identity-cleanup', 'control-cleanup'])
  })
})
