import {resolve} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, spyOn} from 'bun:test'

import {certFixture} from '../../lib/__fixtures__/cert-access'
import * as knownHosts from '../../lib/known-hosts'
import {cliproxyOpenAction} from './open'

const cliDir = resolve(import.meta.dir, '../../..')

const envKeys = ['CLIPROXY_DOMAIN', 'HOME', 'PATH'] as const

type ManagedEnvKey = (typeof envKeys)[number]

let originalEnv: Partial<Record<ManagedEnvKey, string | undefined>>

function restoreManagedEnv(): void {
  for (const key of envKeys) {
    const value = originalEnv[key]

    if (value === undefined) {
      delete process.env[key]
      continue
    }

    process.env[key] = value
  }
}

async function runOpenCommand(
  args: string[],
  envOverrides: Partial<Record<ManagedEnvKey, string | undefined>> = {},
): Promise<{stdout: string; stderr: string; exitCode: number}> {
  const env = {...process.env}

  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key]
      continue
    }

    env[key] = value
  }

  const proc = Bun.spawn(['bun', 'src/cli.ts', 'cliproxy', 'open', ...args], {
    cwd: cliDir,
    env: {
      ...env,
      HOME: env.HOME ?? '/tmp/test-home',
      NO_COLOR: '1',
      PATH: env.PATH ?? '/usr/bin:/bin',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  return {stdout, stderr, exitCode}
}

describe('cliproxy open', () => {
  beforeEach(() => {
    originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  })

  afterEach(() => {
    restoreManagedEnv()
  })

  describe('validation', () => {
    it('requires interactive terminal', async () => {
      const {stderr, exitCode} = await runOpenCommand([])
      expect(exitCode).not.toBe(0)
      expect(stderr).toContain('interactive terminal')
    })
  })

  describe('host resolution', () => {
    it('uses --host flag', async () => {
      const {stderr, exitCode} = await runOpenCommand(['--host', 'custom.host.example'])
      expect(exitCode).not.toBe(0)
      expect(stderr).toContain('interactive terminal')
    })

    it('uses CLIPROXY_DOMAIN env var', async () => {
      const {stderr, exitCode} = await runOpenCommand([], {
        CLIPROXY_DOMAIN: 'custom.host.example',
      })
      expect(exitCode).not.toBe(0)
      expect(stderr).toContain('interactive terminal')
    })
  })

  describe('host validation', () => {
    it('rejects CLIPROXY_DOMAIN env with a leading dash (ProxyCommand injection vector)', async () => {
      const {stderr, exitCode} = await runOpenCommand([], {CLIPROXY_DOMAIN: '-oProxyCommand=evil'})
      expect(exitCode).not.toBe(0)
      expect(stderr).toContain('Invalid CLIPROXY_DOMAIN')
    })

    it('rejects CLIPROXY_DOMAIN env with shell metacharacters (semicolon)', async () => {
      const {stderr, exitCode} = await runOpenCommand([], {CLIPROXY_DOMAIN: 'gateway.example.com;rm -rf'})
      expect(exitCode).not.toBe(0)
      expect(stderr).toContain('Invalid CLIPROXY_DOMAIN')
    })

    it('rejects CLIPROXY_DOMAIN env with an at-sign', async () => {
      const {stderr, exitCode} = await runOpenCommand([], {CLIPROXY_DOMAIN: 'user@cliproxy.fro.bot'})
      expect(exitCode).not.toBe(0)
      expect(stderr).toContain('Invalid CLIPROXY_DOMAIN')
    })
  })

  describe('unit: resolveHost', () => {
    it('returns input when provided', async () => {
      const {resolveHost} = await import('./open')
      expect(resolveHost('test.example.com')).toBe('test.example.com')
    })

    it('falls back to CLIPROXY_DOMAIN', async () => {
      process.env.CLIPROXY_DOMAIN = 'env.example.com'
      const {resolveHost} = await import('./open')
      expect(resolveHost()).toBe('env.example.com')
    })

    it('falls back to default host', async () => {
      delete process.env.CLIPROXY_DOMAIN
      const {resolveHost} = await import('./open')
      expect(resolveHost()).toBe('cliproxy.fro.bot')
    })
  })
})

describe('cliproxy open over a certificate (flag on)', () => {
  let savedTty: boolean | undefined
  beforeEach(() => {
    savedTty = process.stdin.isTTY
    Object.defineProperty(process.stdin, 'isTTY', {value: true, configurable: true})
  })
  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', {value: savedTty, configurable: true})
  })

  const spawnRecorder = (exitCode = 0) => {
    const calls: {cmd: string[]; env: Record<string, string>}[] = []
    const spawn = (cmd: string[], opts: {env: Record<string, string>}) => {
      calls.push({cmd, env: opts.env})
      return {exited: Promise.resolve(exitCode)}
    }
    return {spawn, calls}
  }

  it('asks Touch ID for this command and connects with the operator certificate, a pty and no agent', async () => {
    const fixture = certFixture('cliproxy')
    try {
      const {spawn, calls} = spawnRecorder()
      await cliproxyOpenAction({host: 'cliproxy.example.test'}, spawn as never, fixture.access)
      expect(fixture.session.reasons).toEqual([expect.stringContaining('cliproxy open')])
      expect(calls[0]?.cmd).toContain('-tt')
      expect(calls[0]?.cmd).toContain('root@cliproxy.example.test')
      expect(calls[0]?.cmd.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
      expect(calls[0]?.env.SSH_AUTH_SOCK).toBeUndefined()
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('verifies the host against the repo pins with strict checking, before the identity options', async () => {
    const fixture = certFixture('cliproxy')
    try {
      const {spawn, calls} = spawnRecorder()
      await cliproxyOpenAction({host: 'cliproxy.example.test'}, spawn as never, fixture.access)
      const cmd = calls[0]?.cmd ?? []
      const pins = knownHosts.buildKnownHostsArgs()
      expect(cmd).toContain('StrictHostKeyChecking=yes')
      expect(cmd.join(' ')).toContain(pins.join(' '))
      expect(cmd.indexOf('StrictHostKeyChecking=yes')).toBeLessThan(cmd.indexOf('IdentityAgent=none'))
    } finally {
      fixture.dispose()
    }
  })

  it('a missing host pin stops before any prompt or signing request, and leaves no key', async () => {
    const fixture = certFixture('cliproxy')
    const pins = spyOn(knownHosts, 'buildKnownHostsArgs').mockImplementation(() => {
      throw new Error('Pinned SSH known_hosts file not found')
    })
    try {
      const {spawn, calls} = spawnRecorder()
      await expect(cliproxyOpenAction({host: 'cliproxy.example.test'}, spawn as never, fixture.access)).rejects.toThrow(
        'known_hosts',
      )
      expect(fixture.session.reasons).toEqual([])
      expect(fixture.store.calls).toEqual([])
      expect(calls).toEqual([])
      expect(fixture.leftovers()).toEqual([])
    } finally {
      pins.mockRestore()
      fixture.dispose()
    }
  })

  it('removes the key after a failed TUI too', async () => {
    const fixture = certFixture('cliproxy')
    try {
      const {spawn} = spawnRecorder(3)
      await expect(cliproxyOpenAction({host: 'cliproxy.example.test'}, spawn as never, fixture.access)).rejects.toThrow(
        'exit code 3',
      )
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('flag off: today’s argv and environment (PATH and HOME only), and no store request', async () => {
    const off = certFixture('cliproxy', {flagOff: true})
    try {
      const {spawn, calls} = spawnRecorder()
      await cliproxyOpenAction({host: 'cliproxy.example.test'}, spawn as never, off.access)
      expect(calls[0]?.cmd.some(arg => arg.startsWith('CertificateFile='))).toBe(false)
      expect(calls[0]?.cmd).not.toContain('StrictHostKeyChecking=yes')
      expect(Object.keys(calls[0]?.env ?? {}).sort()).toEqual(['HOME', 'PATH'])
      expect(off.store.calls).toEqual([])
    } finally {
      off.dispose()
    }
  })
})
