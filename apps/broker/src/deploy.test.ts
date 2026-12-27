import type {FetchFn} from './deploy'

import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  expectCertArgv,
  expectMasterClosed,
  isSshChild,
  makeCertDir,
} from '../../../packages/shared/server/__fixtures__/cert-policy'
import {
  buildBundle,
  deploy,
  getDeployEnv,
  healthCheck,
  makeControlPath,
  preflightChecks,
  scpCommand,
  sshCommand,
  writeRemoteEnvFile,
} from './deploy'

// ---------------------------------------------------------------------------
// Env helpers
// ---------------------------------------------------------------------------

const managedEnvKeys = [
  'PATH',
  'HOME',
  'SSH_AUTH_SOCK',
  'BROKER_SSH_KEY',
  'BROKER_HOST',
  'CLIPROXY_MANAGEMENT_URL',
  'CLIPROXY_MANAGEMENT_KEY',
  'BROKER_AUD',
] as const

let savedEnv: Partial<Record<(typeof managedEnvKeys)[number], string | undefined>>

function saveEnv(): void {
  savedEnv = Object.fromEntries(managedEnvKeys.map(k => [k, process.env[k]]))
}

function restoreEnv(): void {
  for (const key of managedEnvKeys) {
    const value = savedEnv[key]
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}

function setValidEnv(): void {
  process.env.PATH = '/usr/bin:/bin'
  process.env.HOME = '/root'
  process.env.SSH_AUTH_SOCK = '/tmp/ssh.sock'
  process.env.BROKER_HOST = 'broker.fro.bot'
  process.env.CLIPROXY_MANAGEMENT_URL = 'https://cliproxy.fro.bot'
  process.env.CLIPROXY_MANAGEMENT_KEY = 'cliproxy-mgmt-key-xyz789'
  process.env.BROKER_AUD = 'broker.fro.bot'
}

function makeValidEnv() {
  return {
    PATH: '/usr/bin:/bin',
    HOME: '/root',
    SSH_AUTH_SOCK: '/tmp/ssh.sock',
    BROKER_HOST: 'broker.fro.bot',
    CLIPROXY_MANAGEMENT_URL: 'https://cliproxy.fro.bot',
    CLIPROXY_MANAGEMENT_KEY: 'cliproxy-mgmt-key-xyz789',
    BROKER_AUD: 'broker.fro.bot',
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Returns a ReadableStream that closes immediately with no bytes. */
function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.close()
    },
  })
}

/** Records non-build spawns; the docker image prune exits with `pruneExitCode`. */
function makeRecordingSpawn(pruneExitCode = 0) {
  const sshCommands: string[] = []
  const mockSpawn = (cmd: string[], _opts: unknown) => {
    const isPrune = cmd.join(' ').includes('docker image prune')
    if (cmd[0] !== process.execPath) sshCommands.push(cmd.join(' '))
    return {
      stdin: {write: () => {}, end: () => {}},
      stdout: emptyStream(),
      stderr: emptyStream(),
      exited: Promise.resolve(isPrune ? pruneExitCode : 0),
    }
  }
  return {sshCommands, spawn: mockSpawn as unknown as typeof Bun.spawn}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function runCertDeploy(sshCertDir?: string, options: {withoutAgent?: boolean} = {}): Promise<string[][]> {
  setValidEnv()
  if (options.withoutAgent === true) delete process.env.SSH_AUTH_SOCK
  const calls: string[][] = []
  const mockSpawn = (cmd: string[], _opts: unknown) => {
    calls.push(cmd)
    return {
      stdin: {write: () => {}, end: () => {}},
      stdout: emptyStream(),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }
  }
  const mockFetch: FetchFn = async () => new Response(JSON.stringify([]), {status: 200})
  await deploy({
    fetch: mockFetch,
    spawn: mockSpawn as unknown as typeof Bun.spawn,
    ...(sshCertDir === undefined ? {} : {sshCertDir}),
  })
  return calls.filter(isSshChild)
}

const CI_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAbm9uZQ\n-----END OPENSSH PRIVATE KEY-----'

function recordingSpawn(calls: string[][]): typeof Bun.spawn {
  return ((cmd: string[], _opts: unknown) => {
    calls.push(cmd)
    return {
      stdin: {write: () => {}, end: () => {}},
      stdout: emptyStream(),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }
  }) as unknown as typeof Bun.spawn
}

describe('deploy (broker): a CI run with the key from the store', () => {
  beforeEach(() => {
    saveEnv()
    setValidEnv()
    delete process.env.SSH_AUTH_SOCK
    process.env.BROKER_SSH_KEY = CI_KEY
  })

  afterEach(() => {
    restoreEnv()
  })

  it('gives every ssh and scp the key file the run wrote (0600, one trailing newline), and removes it afterwards', async () => {
    const calls: {argv: string[]; env: Record<string, string> | undefined}[] = []
    const seen: {mode: number; text: string}[] = []
    const mockSpawn = (cmd: string[], opts: {env?: Record<string, string>} | undefined) => {
      calls.push({argv: cmd, env: opts?.env})
      const at = cmd.indexOf('-i')
      if (at !== -1 && seen.length === 0) {
        const path = cmd[at + 1] ?? ''
        seen.push({mode: statSync(path).mode & 0o777, text: readFileSync(path, 'utf8')})
      }
      return {
        stdin: {write: () => {}, end: () => {}},
        stdout: emptyStream(),
        stderr: emptyStream(),
        exited: Promise.resolve(0),
      }
    }
    const mockFetch: FetchFn = async () => new Response(JSON.stringify([]), {status: 200})
    await deploy({fetch: mockFetch, spawn: mockSpawn as unknown as typeof Bun.spawn})

    const remote = calls.map(call => call.argv).filter(isSshChild)
    expect(remote.length).toBeGreaterThan(5)
    const paths = new Set<string>()
    for (const argv of remote) {
      const at = argv.indexOf('-i')
      expect(at, argv.join(' ')).toBeGreaterThan(-1)
      expect(argv[at + 2]).toBe('-o')
      expect(argv[at + 3]).toBe('IdentitiesOnly=yes')
      paths.add(argv[at + 1] ?? '')
    }
    expect(paths.size).toBe(1)
    expect(seen).toEqual([{mode: 0o600, text: `${CI_KEY}\n`}])
    expect(existsSync([...paths][0] ?? '')).toBe(false)
    // The key is in no argv and in no child's environment. A spawn that passes no `env` inherits the parent's, so an
    // omitted env is the parent's environment here, which holds the key (set in beforeEach): only an explicit one is clean.
    const effective = (call: {env: Record<string, string> | undefined}): Record<string, string | undefined> =>
      call.env ?? process.env
    expect(Object.keys(process.env)).toContain('BROKER_SSH_KEY')
    for (const call of calls) {
      expect(call.argv.join(' ')).not.toContain('PRIVATE KEY')
      expect(JSON.stringify(effective(call))).not.toContain('PRIVATE KEY')
      expect(Object.keys(effective(call))).not.toContain('BROKER_SSH_KEY')
    }
    // The two spawns that used to pass no env: the bundle build and the write of the remote .env.
    const build = calls.find(call => call.argv[0] === process.execPath)
    const envWrite = calls.find(call => call.argv.at(-1)?.startsWith('cat > '))
    expect(build?.env).toBeDefined()
    expect(envWrite?.env).toBeDefined()
    // The build still has what bun needs to run.
    expect(build?.env?.PATH).toBe('/usr/bin:/bin')
    expect(build?.env?.HOME).toBe('/root')
  })

  // The key directories this process's temp directory holds. A run that stops early must leave none behind.
  const keyDirs = (): string[] => readdirSync(tmpdir()).filter(name => name.startsWith('broker-key-'))

  it('leaves no key directory, and starts nothing, when the host is refused: the key is written after the host is checked', async () => {
    process.env.BROKER_HOST = '-oProxyCommand=touch /tmp/x'
    const before = keyDirs()
    const calls: string[][] = []
    await expect(deploy({spawn: recordingSpawn(calls), fetch: async () => new Response('[]')})).rejects.toThrow()
    expect(calls).toEqual([])
    expect(keyDirs()).toEqual(before)
  })

  it('removes the key directory, and starts nothing, when writing the key fails', async () => {
    const before = keyDirs()
    const calls: string[][] = []
    await expect(
      deploy({
        spawn: recordingSpawn(calls),
        fetch: async () => new Response('[]'),
        writeFile: () => {
          throw new Error('disk full')
        },
      }),
    ).rejects.toThrow('disk full')
    expect(calls).toEqual([])
    expect(keyDirs()).toEqual(before)
  })

  it('removes the key directory when a step after the write fails, too', async () => {
    const before = keyDirs()
    const calls: string[][] = []
    const failing = ((cmd: string[], _opts: unknown) => {
      calls.push(cmd)
      return {
        stdin: {write: () => {}, end: () => {}},
        stdout: emptyStream(),
        stderr: emptyStream(),
        exited: Promise.resolve(cmd[0] === process.execPath ? 1 : 0),
      }
    }) as unknown as typeof Bun.spawn
    await expect(deploy({spawn: failing, fetch: async () => new Response('[]')})).rejects.toThrow('bun build failed')
    expect(keyDirs()).toEqual(before)
  })

  it('leaves the argv of an agent run as it was: no -i, no IdentitiesOnly', async () => {
    delete process.env.BROKER_SSH_KEY
    process.env.SSH_AUTH_SOCK = '/tmp/ssh.sock'
    for (const argv of await runCertDeploy()) {
      expect(argv).not.toContain('-i')
      expect(argv).not.toContain('IdentitiesOnly=yes')
    }
  })
})

describe('deploy (broker)', () => {
  beforeEach(() => {
    saveEnv()
  })

  afterEach(() => {
    restoreEnv()
  })

  // ---------------------------------------------------------------------------
  // getDeployEnv
  // ---------------------------------------------------------------------------

  describe('getDeployEnv', () => {
    it('returns all required env vars when set', () => {
      setValidEnv()
      const env = getDeployEnv()
      expect(env.BROKER_HOST).toBe('broker.fro.bot')
      expect(env.CLIPROXY_MANAGEMENT_URL).toBe('https://cliproxy.fro.bot')
      expect(env.CLIPROXY_MANAGEMENT_KEY).toBe('cliproxy-mgmt-key-xyz789')
    })

    it('throws when BROKER_HOST is missing', () => {
      setValidEnv()
      delete process.env.BROKER_HOST
      expect(() => getDeployEnv()).toThrow(/BROKER_HOST/)
    })

    it('throws when SSH_AUTH_SOCK is missing', () => {
      setValidEnv()
      delete process.env.SSH_AUTH_SOCK
      expect(() => getDeployEnv()).toThrow(/SSH_AUTH_SOCK/)
    })

    it('takes BROKER_SSH_KEY in place of an agent (CI), and keeps the key out of the env it hands its children', () => {
      setValidEnv()
      delete process.env.SSH_AUTH_SOCK
      process.env.BROKER_SSH_KEY = CI_KEY
      const env = getDeployEnv()
      expect(env.BROKER_HOST).toBe('broker.fro.bot')
      expect(Object.keys(env)).not.toContain('BROKER_SSH_KEY')
      expect(JSON.stringify(env)).not.toContain('PRIVATE KEY')
    })

    it('says both ways in when there is no agent and no key', () => {
      setValidEnv()
      delete process.env.SSH_AUTH_SOCK
      expect(() => getDeployEnv()).toThrow(/SSH_AUTH_SOCK or BROKER_SSH_KEY/)
    })
  })

  // ---------------------------------------------------------------------------
  // sshCommand / scpCommand — ControlPath threading
  // ---------------------------------------------------------------------------

  describe('sshCommand', () => {
    it('includes the ControlPath in the command', () => {
      const cmd = sshCommand('broker.fro.bot', 'echo hi', '/tmp/test.sock')
      expect(cmd.join(' ')).toContain('/tmp/test.sock')
    })

    it('includes ControlMaster=auto', () => {
      const cmd = sshCommand('broker.fro.bot', 'echo hi', '/tmp/test.sock')
      expect(cmd.join(' ')).toContain('ControlMaster=auto')
    })

    it('includes the remote command', () => {
      const cmd = sshCommand('broker.fro.bot', 'docker compose up -d', '/tmp/test.sock')
      expect(cmd.at(-1)).toBe('docker compose up -d')
    })
  })

  describe('scpCommand', () => {
    it('includes the ControlPath in the command', () => {
      const cmd = scpCommand('broker.fro.bot', '/local/file', '/remote/file', '/tmp/test.sock')
      expect(cmd.join(' ')).toContain('/tmp/test.sock')
    })

    it('does not include ControlMaster (scp does not support it)', () => {
      const cmd = scpCommand('broker.fro.bot', '/local/file', '/remote/file', '/tmp/test.sock')
      expect(cmd.join(' ')).not.toContain('ControlMaster')
    })
  })

  describe('makeControlPath', () => {
    it('returns a path in the system temp directory', () => {
      const cp = makeControlPath('broker.fro.bot')
      expect(cp).toContain(tmpdir())
    })

    it('includes the host in the path', () => {
      const cp = makeControlPath('broker.fro.bot')
      expect(cp).toContain('broker.fro.bot')
    })

    it('returns a path matching the expected pattern', () => {
      const cp = makeControlPath('broker.fro.bot')
      expect(cp).toMatch(/broker-deploy-broker\.fro\.bot-\d+\.sock$/)
    })
  })

  // ---------------------------------------------------------------------------
  // preflightChecks — aborts before compose change on missing key / unreachable
  // ---------------------------------------------------------------------------

  describe('preflightChecks', () => {
    it('throws when CLIPROXY_MANAGEMENT_KEY is missing', async () => {
      const env = {...makeValidEnv(), CLIPROXY_MANAGEMENT_KEY: ''}
      await expect(preflightChecks(env)).rejects.toThrow(/CLIPROXY_MANAGEMENT_KEY/)
    })

    it('throws when BROKER_AUD is missing', async () => {
      const env = {...makeValidEnv(), BROKER_AUD: ''}
      await expect(preflightChecks(env)).rejects.toThrow(/BROKER_AUD/)
    })

    it('throws when cliproxy returns 401 (invalid management key)', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response('Unauthorized', {status: 401})
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/invalid/)
    })

    it('throws when cliproxy returns 403 (forbidden)', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response('Forbidden', {status: 403})
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/invalid/)
    })

    it('reports a source-IP ban distinctly from an invalid key (403 with ban body)', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () =>
        new Response('{"error":"IP banned due to too many failed attempts. Try again in 29m12s"}', {status: 403})
      const error = await preflightChecks(env, {fetch: mockFetch}).then(
        () => undefined,
        (error_: unknown) => error_,
      )
      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).toContain('temporarily banning this source IP')
      expect(message).toContain('#1544')
      expect(message).not.toMatch(/is invalid/)
      expect(message).not.toContain(env.CLIPROXY_MANAGEMENT_KEY)
      expect(message).not.toContain('Try again in')
    })

    it('matches the ban text case-insensitively', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response('ip BANNED due to too many failed attempts', {status: 403})
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/temporarily banning this source IP/)
    })

    it('keeps a 403 without ban text on the invalid-key path', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response('{"error":"invalid management key"}', {status: 403})
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/CLIPROXY_MANAGEMENT_KEY is invalid/)
    })

    it('keeps a 401 that carries ban-like text on the invalid-key path', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response('IP banned', {status: 401})
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/CLIPROXY_MANAGEMENT_KEY is invalid/)
    })

    it('treats an unreadable 403 body as an invalid key, not a ban', async () => {
      const env = makeValidEnv()
      const brokenBody = new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error('stream broke'))
          },
        }),
        {status: 403},
      )
      const mockFetch: FetchFn = async () => brokenBody
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/CLIPROXY_MANAGEMENT_KEY is invalid/)
    })

    it('throws when cliproxy returns a non-2xx error', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response('Server Error', {status: 500})
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/HTTP 500/)
    })

    it('throws when cliproxy is unreachable (network error)', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async (): Promise<Response> => {
        throw new Error('ECONNREFUSED')
      }
      await expect(preflightChecks(env, {fetch: mockFetch})).rejects.toThrow(/unreachable/)
    })

    it('passes when cliproxy returns 200 with api-keys', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response(JSON.stringify(['key1', 'key2']), {status: 200})
      await expect(preflightChecks(env, {fetch: mockFetch})).resolves.toBeUndefined()
    })

    it('calls the cliproxy api-keys endpoint with the management key header', async () => {
      const env = makeValidEnv()
      const capturedRequests: {url: string; headers: Record<string, string>}[] = []

      const mockFetch: FetchFn = async (url, init) => {
        capturedRequests.push({
          url: String(url),
          headers: Object.fromEntries(new Headers(init?.headers as Record<string, string>).entries()),
        })
        return new Response(JSON.stringify([]), {status: 200})
      }

      await preflightChecks(env, {fetch: mockFetch})

      expect(capturedRequests).toHaveLength(1)
      expect(capturedRequests[0]?.url).toContain('/v0/management/api-keys')
      expect(capturedRequests[0]?.headers['x-management-key']).toBe('cliproxy-mgmt-key-xyz789')
    })
  })

  // ---------------------------------------------------------------------------
  // healthCheck — probes /healthz
  // ---------------------------------------------------------------------------

  describe('healthCheck', () => {
    it('probes GET /healthz on the broker host', async () => {
      const env = makeValidEnv()
      const capturedUrls: string[] = []

      const mockFetch: FetchFn = async url => {
        capturedUrls.push(String(url))
        return new Response(JSON.stringify({status: 'ok'}), {status: 200})
      }

      await healthCheck(env, {fetch: mockFetch})

      expect(capturedUrls).toHaveLength(1)
      expect(capturedUrls[0]).toBe('https://broker.fro.bot/healthz')
    })

    it('throws when /healthz returns non-2xx', async () => {
      const env = makeValidEnv()
      const mockFetch: FetchFn = async () => new Response('Service Unavailable', {status: 503})
      await expect(healthCheck(env, {fetch: mockFetch})).rejects.toThrow(/503/)
    })
  })

  // ---------------------------------------------------------------------------
  // writeRemoteEnvFile — secrets via stdin, never argv
  // ---------------------------------------------------------------------------

  describe('writeRemoteEnvFile', () => {
    it('pipes CLIPROXY_MANAGEMENT_KEY through stdin, never in argv', async () => {
      const env = makeValidEnv()
      let capturedStdinWrite = ''

      const mockSpawn = (_cmd: string[], _opts: unknown) => ({
        stdin: {
          write: (chunk: string) => {
            capturedStdinWrite += chunk
          },
          end: () => {},
        },
        stdout: new ReadableStream(),
        stderr: new ReadableStream(),
        exited: Promise.resolve(0),
      })

      await writeRemoteEnvFile('broker.fro.bot', env, '/tmp/test.sock', {
        spawn: mockSpawn as unknown as typeof Bun.spawn,
      })

      // Secrets must appear in stdin
      expect(capturedStdinWrite).toContain('CLIPROXY_MANAGEMENT_KEY=cliproxy-mgmt-key-xyz789')
      expect(capturedStdinWrite).toContain('BROKER_AUD=broker.fro.bot')
    })

    it('env file contains all required keys', async () => {
      const env = makeValidEnv()
      let capturedStdinWrite = ''

      const mockSpawn = (_cmd: string[], _opts: unknown) => ({
        stdin: {
          write: (chunk: string) => {
            capturedStdinWrite += chunk
          },
          end: () => {},
        },
        stdout: new ReadableStream(),
        stderr: new ReadableStream(),
        exited: Promise.resolve(0),
      })

      await writeRemoteEnvFile('broker.fro.bot', env, '/tmp/test.sock', {
        spawn: mockSpawn as unknown as typeof Bun.spawn,
      })

      expect(capturedStdinWrite).toContain('BROKER_HOST=')
      expect(capturedStdinWrite).toContain('CLIPROXY_MANAGEMENT_URL=')
      expect(capturedStdinWrite).toContain('CLIPROXY_MANAGEMENT_KEY=')
      expect(capturedStdinWrite).toContain('BROKER_AUD=')
    })

    it('uses the provided controlPath in the SSH command', async () => {
      const env = makeValidEnv()
      let capturedCmd: string[] = []

      const mockSpawn = (cmd: string[], _opts: unknown) => {
        capturedCmd = cmd
        return {
          stdin: {write: () => {}, end: () => {}},
          stdout: new ReadableStream(),
          stderr: new ReadableStream(),
          exited: Promise.resolve(0),
        }
      }

      await writeRemoteEnvFile('broker.fro.bot', env, '/tmp/unique-control.sock', {
        spawn: mockSpawn as unknown as typeof Bun.spawn,
      })

      expect(capturedCmd.join(' ')).toContain('/tmp/unique-control.sock')
    })

    it('throws when the SSH command fails', async () => {
      const env = makeValidEnv()

      const mockSpawn = (_cmd: string[], _opts: unknown) => ({
        stdin: {write: () => {}, end: () => {}},
        stdout: new ReadableStream(),
        stderr: new ReadableStream(),
        exited: Promise.resolve(1),
      })

      await expect(
        writeRemoteEnvFile('broker.fro.bot', env, '/tmp/test.sock', {
          spawn: mockSpawn as unknown as typeof Bun.spawn,
        }),
      ).rejects.toThrow(/failed/)
    })
  })

  // ---------------------------------------------------------------------------
  // buildBundle — builds before any remote mutation
  // ---------------------------------------------------------------------------

  describe('buildBundle', () => {
    it('invokes bun build with the correct arguments', async () => {
      const capturedCmds: string[][] = []

      const mockSpawn = (cmd: string[], _opts: unknown) => {
        capturedCmds.push(cmd)
        return {
          stdin: {write: () => {}, end: () => {}},
          stdout: emptyStream(),
          stderr: emptyStream(),
          exited: Promise.resolve(0),
        }
      }

      await buildBundle('/fake/app', {spawn: mockSpawn as unknown as typeof Bun.spawn})

      expect(capturedCmds).toHaveLength(1)
      const cmd = capturedCmds[0]
      expect(cmd).toBeDefined()
      if (!cmd) return
      expect(cmd[0]).toBe(process.execPath)
      expect(cmd.join(' ')).toContain('build')
      expect(cmd.join(' ')).toContain('src/main.ts')
      expect(cmd.join(' ')).toContain('--target')
      expect(cmd.join(' ')).toContain('bun')
      expect(cmd.join(' ')).toContain('--outfile')
      expect(cmd.join(' ')).toContain('dist/main.js')
    })

    it('throws when bun build exits non-zero', async () => {
      const mockSpawn = (_cmd: string[], _opts: unknown) => ({
        stdin: {write: () => {}, end: () => {}},
        stdout: emptyStream(),
        stderr: emptyStream(),
        exited: Promise.resolve(1),
      })

      await expect(buildBundle('/fake/app', {spawn: mockSpawn as unknown as typeof Bun.spawn})).rejects.toThrow(
        /bun build failed/,
      )
    })
  })

  // ---------------------------------------------------------------------------
  // deploy — preflight aborts before compose change
  // ---------------------------------------------------------------------------

  describe('deploy — preflight abort', () => {
    it('aborts before any compose change when CLIPROXY_MANAGEMENT_KEY is missing', async () => {
      setValidEnv()
      process.env.CLIPROXY_MANAGEMENT_KEY = ''

      // Mock fetch to return 200 (cliproxy is reachable) — but preflight should fail on missing key
      const mockFetch: FetchFn = async () => new Response(JSON.stringify([]), {status: 200})

      // deploy() calls validatePreconditions() which calls getDeployEnv() which throws
      // when CLIPROXY_MANAGEMENT_KEY is empty — but preflightChecks also checks it.
      // Either way, no compose command should run.
      let spawnCalled = false
      const mockSpawn = (_cmd: string[], _opts: unknown) => {
        spawnCalled = true
        return {
          stdin: {write: () => {}, end: () => {}},
          stdout: new ReadableStream(),
          stderr: new ReadableStream(),
          exited: Promise.resolve(0),
        }
      }

      await expect(deploy({fetch: mockFetch, spawn: mockSpawn as unknown as typeof Bun.spawn})).rejects.toThrow()

      // No SSH/SCP commands should have been spawned
      expect(spawnCalled).toBe(false)
    })

    it('aborts before any compose change when cliproxy is unreachable', async () => {
      setValidEnv()

      const mockFetch: FetchFn = async (): Promise<Response> => {
        throw new Error('ECONNREFUSED')
      }

      let spawnCalled = false
      const mockSpawn = (_cmd: string[], _opts: unknown) => {
        spawnCalled = true
        return {
          stdin: {write: () => {}, end: () => {}},
          stdout: new ReadableStream(),
          stderr: new ReadableStream(),
          exited: Promise.resolve(0),
        }
      }

      await expect(deploy({fetch: mockFetch, spawn: mockSpawn as unknown as typeof Bun.spawn})).rejects.toThrow(
        /unreachable/,
      )

      // No SSH/SCP commands should have been spawned
      expect(spawnCalled).toBe(false)
    })

    it('aborts before any SSH/SCP when bun build fails', async () => {
      setValidEnv()

      // Preflight passes (cliproxy reachable)
      const mockFetch: FetchFn = async () => new Response(JSON.stringify([]), {status: 200})

      const sshCommands: string[][] = []
      let buildCallCount = 0

      const mockSpawn = (cmd: string[], _opts: unknown) => {
        const isBuildCmd = cmd[0] === process.execPath && cmd.includes('build')
        if (isBuildCmd) {
          buildCallCount++
          // Build fails — streams must close so Response.text() resolves
          return {
            stdin: {write: () => {}, end: () => {}},
            stdout: emptyStream(),
            stderr: emptyStream(),
            exited: Promise.resolve(1),
          }
        }
        // Any SSH/SCP call after build should not happen
        sshCommands.push(cmd)
        return {
          stdin: {write: () => {}, end: () => {}},
          stdout: emptyStream(),
          stderr: emptyStream(),
          exited: Promise.resolve(0),
        }
      }

      await expect(deploy({fetch: mockFetch, spawn: mockSpawn as unknown as typeof Bun.spawn})).rejects.toThrow(
        /bun build failed/,
      )

      // Build was attempted
      expect(buildCallCount).toBe(1)
      // No SSH/SCP commands ran after the failed build
      expect(sshCommands).toHaveLength(0)
    })
  })

  // ---------------------------------------------------------------------------
  // deploy — compose-up command forces recreation of the running stack
  // ---------------------------------------------------------------------------
  //
  // Regression test: the broker container bind-mounts dist/main.js and loads it
  // into memory at process start. `docker compose up -d` alone does not restart
  // a container when only the bind-mounted file content changes (compose spec,
  // image, and env are otherwise identical) — the running process keeps
  // executing the stale bundle. `--force-recreate` guarantees the container
  // (and therefore the bun process) always restarts and reloads the freshly
  // uploaded bundle.

  describe('deploy — compose-up forces recreation', () => {
    it('runs docker compose up with --force-recreate', async () => {
      setValidEnv()

      const mockFetch: FetchFn = async () => new Response(JSON.stringify([]), {status: 200})

      const sshCommands: string[][] = []

      const mockSpawn = (cmd: string[], _opts: unknown) => {
        if (cmd[0] === process.execPath && cmd.includes('build')) {
          // Bundle build succeeds.
          return {
            stdin: {write: () => {}, end: () => {}},
            stdout: emptyStream(),
            stderr: emptyStream(),
            exited: Promise.resolve(0),
          }
        }
        sshCommands.push(cmd)
        return {
          stdin: {write: () => {}, end: () => {}},
          stdout: emptyStream(),
          stderr: emptyStream(),
          exited: Promise.resolve(0),
        }
      }

      await deploy({fetch: mockFetch, spawn: mockSpawn as unknown as typeof Bun.spawn})

      const composeUpCommand = sshCommands.map(cmd => cmd.join(' ')).find(cmd => cmd.includes('docker compose up'))

      expect(composeUpCommand).toBeDefined()
      expect(composeUpCommand).toContain('--force-recreate')
      expect(composeUpCommand).toContain(
        'docker compose pull && docker compose up -d --force-recreate --wait --wait-timeout 90',
      )
    })
  })

  describe('deploy — CA trust reconcile', () => {
    const CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl vault-ssh-ca'
    const caFetch = async (): Promise<Response> => new Response(CA_KEY)

    async function run(answers: string[], caTrust?: {fetch: typeof caFetch}) {
      setValidEnv()
      const queue = [...answers]
      const calls: {cmd: string[]; stdin: string}[] = []
      const mockSpawn = (cmd: string[], _opts: unknown) => {
        const call = {cmd, stdin: ''}
        calls.push(call)
        const trust = cmd.at(-1) === 'sh -s'
        const text = trust ? (queue.shift() ?? '') : ''
        return {
          stdin: {
            write: (data: string | Uint8Array) => {
              call.stdin += typeof data === 'string' ? data : new TextDecoder().decode(data)
            },
            end: () => {},
          },
          stdout: new Response(text).body,
          stderr: emptyStream(),
          exited: Promise.resolve(0),
        }
      }
      const mockFetch: FetchFn = async () => new Response(JSON.stringify([]), {status: 200})
      await deploy({
        fetch: mockFetch,
        spawn: mockSpawn as unknown as typeof Bun.spawn,
        ...(caTrust === undefined ? {} : {caTrust}),
      })
      return calls
    }
    const trustCalls = <T extends {cmd: string[]}>(calls: T[]): T[] => calls.filter(call => call.cmd.at(-1) === 'sh -s')

    it('leaves the host alone unless the deploy is given the option', async () => {
      expect(trustCalls(await run([]))).toHaveLength(0)
    })

    it('for a host that trusts the CA, runs the trust script last over the shared control socket', async () => {
      const calls = await run(
        [
          'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
          'INFRA_CA_TRUST_UNCHANGED\n',
        ],
        {fetch: caFetch},
      )
      const trust = trustCalls(calls)
      expect(trust).toHaveLength(2)
      expect(trust[1]?.stdin).toContain('TrustedUserCAKeys')
      expect(trust[1]?.stdin).not.toMatch(/authorized_keys/)
      // The trust reconcile is the last step of the deploy; only the master's `-O exit` follows it.
      expect(calls.at(-2)).toBe(trust[1])
      expect(calls.at(-1)?.cmd).toContain('-O')
      const sockets = new Set(
        calls.filter(call => call.cmd[0] === 'ssh').map(call => call.cmd.find(arg => arg.startsWith('ControlPath='))),
      )
      expect(sockets.size).toBe(1)
    })

    it('skips a host that does not trust the CA yet', async () => {
      expect(
        trustCalls(
          await run(['INFRA_CA_KEY_ABSENT\nINFRA_CA_DROPIN_ABSENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n'], {
            fetch: caFetch,
          }),
        ),
      ).toHaveLength(1)
    })

    it('never stops a deploy because the store gave no key', async () => {
      expect(trustCalls(await run([], {fetch: async () => new Response('', {status: 503})}))).toHaveLength(0)
    })

    it('fails the deploy when the script reports a failure', async () => {
      await expect(
        run(
          [
            'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
            'INFRA_SSHD_INVALID\n',
          ],
          {fetch: caFetch},
        ),
      ).rejects.toThrow('CA trust (broker) failed')
    })
  })

  describe('deploy — closing the shared master', () => {
    it.each([true, false])(
      'ends the master with ssh -O exit on the same socket, certificate run: %p',
      async certificate => {
        const cert = makeCertDir()
        try {
          const calls = await runCertDeploy(certificate ? cert.dir : undefined)
          expectMasterClosed(calls, 'root', 'broker.fro.bot')
        } finally {
          cert.cleanup()
        }
      },
    )
  })

  describe('deploy — a certificate run', () => {
    it('needs neither a static key nor an agent: the issued certificate is the SSH context', async () => {
      const cert = makeCertDir()
      try {
        const calls = await runCertDeploy(cert.dir, {withoutAgent: true})
        expect(calls.length).toBeGreaterThan(5)
      } finally {
        cert.cleanup()
      }
      setValidEnv()
      delete process.env.SSH_AUTH_SOCK
      expect(() => getDeployEnv()).toThrow(/SSH_AUTH_SOCK/)
    })

    it('gives every ssh and scp the issued identity, no user config, agent or static key, and a private control socket', async () => {
      const cert = makeCertDir()
      try {
        const calls = await runCertDeploy(cert.dir)
        expect(calls.length).toBeGreaterThan(5)
        expect(calls.some(argv => argv[0] === 'scp')).toBe(true)
        for (const argv of calls) {
          expectCertArgv(argv, cert.dir)
          const control = argv.find(arg => arg.startsWith('ControlPath='))
          // Under a directory made for this run (`broker-deploy-XXXX/cm`), not a file in the shared temp directory.
          expect(control).toMatch(/^ControlPath=.*\/broker-deploy-[^/]+\/cm$/)
        }
      } finally {
        cert.cleanup()
      }
    })

    it('leaves the argv of a run with no certificate directory as it was', async () => {
      for (const argv of await runCertDeploy()) {
        expect(argv).not.toContain('-F')
        expect(argv.join(' ')).not.toContain('IdentityAgent')
        expect(argv.find(arg => arg.startsWith('ControlPath='))).toMatch(/broker-deploy-[^/]+\.sock$/)
      }
    })

    it('stops before any ssh when the certificate directory is unusable', async () => {
      await expect(runCertDeploy('/nonexistent/x')).rejects.toThrow('INFRA_SSH_CERT_DIR')
    })
  })

  // ---------------------------------------------------------------------------
  // deploy — best-effort image prune before pull
  // ---------------------------------------------------------------------------

  describe('deploy — image prune before pull', () => {
    const okFetch: FetchFn = async () => new Response(JSON.stringify([]), {status: 200})

    it('prunes unused images before docker compose pull, without system prune or volumes', async () => {
      setValidEnv()
      const {sshCommands, spawn} = makeRecordingSpawn()

      await deploy({fetch: okFetch, spawn})

      const pruneIndex = sshCommands.findIndex(cmd => cmd.includes('docker image prune -af'))
      const pullIndex = sshCommands.findIndex(cmd => cmd.includes('docker compose pull'))
      expect(pruneIndex).toBeGreaterThan(-1)
      expect(pullIndex).toBeGreaterThan(pruneIndex)
      for (const cmd of sshCommands) {
        expect(cmd).not.toContain('system prune')
        expect(cmd).not.toContain('--volumes')
      }
    })

    it('continues to pull and up when the prune fails', async () => {
      setValidEnv()
      const {sshCommands, spawn} = makeRecordingSpawn(1)

      await deploy({fetch: okFetch, spawn})

      expect(sshCommands.some(cmd => cmd.includes('docker image prune -af'))).toBe(true)
      expect(sshCommands.some(cmd => cmd.includes('docker compose pull && docker compose up'))).toBe(true)
    })
  })

  // ---------------------------------------------------------------------------
  // deploy — single controlPath threaded through all SSH/SCP calls
  // ---------------------------------------------------------------------------

  describe('deploy — single controlPath threading', () => {
    it('uses the same controlPath in all SSH/SCP commands', () => {
      // deploy() will fail on file existence checks (compose/caddy don't exist in test)
      // so we test the controlPath threading via the lower-level functions.
      // All SSH/SCP commands built with the same controlPath must carry that path.
      const capturedControlPaths = new Set<string>()
      const controlPath = makeControlPath('broker.fro.bot')

      // Simulate the SSH/SCP commands that deploy() would issue
      const cmd1 = sshCommand('broker.fro.bot', 'mkdir -p /opt/broker/config', controlPath)
      const cmd2 = scpCommand('broker.fro.bot', '/local/compose', '/opt/broker/docker-compose.yaml', controlPath)
      const cmd3 = sshCommand('broker.fro.bot', 'cd /opt/broker && docker compose pull', controlPath)

      // All commands should use the same controlPath
      for (const cmd of [cmd1, cmd2, cmd3]) {
        const match = cmd.join(' ').match(/ControlPath=(\S+)/)
        if (match?.[1]) capturedControlPaths.add(match[1])
      }

      // All SSH/SCP commands used the same controlPath
      expect(capturedControlPaths.size).toBe(1)
      expect([...capturedControlPaths][0]).toBe(controlPath)
    })
  })

  // ---------------------------------------------------------------------------
  // Security: no secret bytes in SSH argv
  // ---------------------------------------------------------------------------

  describe('security: no secret bytes in SSH argv', () => {
    it('writeRemoteEnvFile does not put CLIPROXY_MANAGEMENT_KEY in SSH argv', async () => {
      const env = makeValidEnv()
      const secretKey = 'super-secret-cliproxy-mgmt-key-never-in-argv'
      env.CLIPROXY_MANAGEMENT_KEY = secretKey

      let capturedArgv: string[] = []

      const mockSpawn = (cmd: string[], _opts: unknown) => {
        capturedArgv = cmd
        return {
          stdin: {write: () => {}, end: () => {}},
          stdout: new ReadableStream(),
          stderr: new ReadableStream(),
          exited: Promise.resolve(0),
        }
      }

      await writeRemoteEnvFile('broker.fro.bot', env, '/tmp/test.sock', {
        spawn: mockSpawn as unknown as typeof Bun.spawn,
      })

      const argvStr = capturedArgv.join(' ')
      expect(argvStr).not.toContain(secretKey)
    })
  })
})
