import {Buffer} from 'node:buffer'
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, spyOn} from 'bun:test'

import {certFixture, recordingSpawn} from '../lib/__fixtures__/cert-access'
import * as knownHosts from '../lib/known-hosts'
import {refusal} from '../lib/vault/__fixtures__/fakes'
import {streamBrokerLogs} from './broker/logs'
import {streamDashboardLogs} from './dashboard/logs'
import {backupGatewayCa} from './gateway/backup'
import {streamGatewayLogs} from './gateway/logs'
import {restoreGatewayCa} from './gateway/restore'
import {streamUmamiLogs} from './umami/logs'

/**
 * The operator-tier SSH callers outside `traces`: logs, backup and restore. Each one reaches its host as the operator,
 * and each has two paths. With the host's certificate flag on: Touch ID once (the prompt names the command), the
 * operator role signs a fresh key, the connection carries it with no agent, and the key is gone afterwards. With the
 * flag off: today's arguments, user and environment, byte for byte.
 */

const HOST = 'host.example.test'
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nstatic\n-----END OPENSSH PRIVATE KEY-----\n'
const AGENT = '/tmp/agent.sock'

const savedEnv: Record<string, string | undefined> = {}
const KEYS = ['CI', 'SSH_AUTH_SOCK', 'DASHBOARD_SSH_KEY'] as const
beforeEach(() => {
  for (const key of KEYS) savedEnv[key] = process.env[key]
  delete process.env.CI
  process.env.SSH_AUTH_SOCK = AGENT
  delete process.env.DASHBOARD_SSH_KEY
})
afterEach(() => {
  for (const key of KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

const quiet = (): void => undefined

/** The pinned known_hosts file is not installed. */
const missingPins = () =>
  spyOn(knownHosts, 'buildKnownHostsArgs').mockImplementation(() => {
    throw new Error('Pinned SSH known_hosts file not found')
  })

interface LogsCase {
  name: string
  app: 'gateway' | 'umami' | 'dashboard' | 'broker'
  command: string
  run: (
    access: ReturnType<typeof certFixture>['access'] | undefined,
    spawn: ReturnType<typeof recordingSpawn>['spawn'],
  ) => Promise<unknown>
  /** What the flag-off argv carries between the pinned-host options and the host: nothing, or the identity args. */
  staticKey?: string
}

const logsCases: LogsCase[] = [
  {
    name: 'gateway logs',
    app: 'gateway',
    command: 'gateway logs',
    run: (access, spawn) =>
      streamGatewayLogs(
        {host: HOST, service: 'gateway', tail: 10, allowCi: false},
        spawn as never,
        quiet,
        quiet,
        access,
      ),
  },
  {
    name: 'umami logs',
    app: 'umami',
    command: 'umami logs',
    run: (access, spawn) =>
      streamUmamiLogs({host: HOST, service: 'umami', tail: 10, allowCi: false}, spawn as never, quiet, quiet, access),
  },
  {
    name: 'dashboard logs',
    app: 'dashboard',
    command: 'dashboard logs',
    staticKey: KEY,
    run: (access, spawn) =>
      streamDashboardLogs(
        {host: HOST, service: 'dashboard', tail: 10, allowCi: false},
        spawn as never,
        quiet,
        quiet,
        access,
      ),
  },
  {
    name: 'broker logs',
    app: 'broker',
    command: 'broker logs',
    run: (access, spawn) =>
      streamBrokerLogs({host: HOST, service: 'broker', tail: 10, allowCi: false}, spawn as never, quiet, quiet, access),
  },
]

describe.each(logsCases)('$name', ({app, command, run, staticKey}) => {
  it('flag on: asks Touch ID once for this command, signs as the operator and connects as root with no agent', async () => {
    const fixture = certFixture(app)
    try {
      const {spawn, calls} = recordingSpawn('')
      await run(fixture.access, spawn)

      expect(fixture.session.reasons).toEqual([expect.stringContaining(command)])
      expect(fixture.store.calls.map(call => call.path)).toEqual(['ssh/sign/operator'])
      expect(calls).toHaveLength(1)
      expect(calls[0]?.argv).toContain(`root@${HOST}`)
      expect(calls[0]?.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
      expect(calls[0]?.argv).toContain('IdentityAgent=none')
      expect(calls[0]?.argv).toContain('StrictHostKeyChecking=yes')
      expect(calls[0]?.env.SSH_AUTH_SOCK).toBeUndefined()
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('flag on, missing host pin: it stops before any prompt or signing request, and leaves no key', async () => {
    const fixture = certFixture(app)
    const pins = missingPins()
    try {
      const {spawn, calls} = recordingSpawn('')
      await expect(run(fixture.access, spawn)).rejects.toThrow('known_hosts')
      expect(fixture.session.reasons).toEqual([])
      expect(fixture.store.calls).toEqual([])
      expect(calls).toEqual([])
      expect(fixture.leftovers()).toEqual([])
    } finally {
      pins.mockRestore()
      fixture.dispose()
    }
  })

  it('flag on, no operator session: nothing is spawned and the login guidance is printed', async () => {
    const fixture = certFixture(app)
    try {
      fixture.session.store.release = async () => ({
        ok: false,
        failure: {kind: 'no-session', message: 'There is no operator session.'},
      })
      const {spawn, calls} = recordingSpawn('')
      const errors: string[] = []
      if (staticKey !== undefined) process.env.DASHBOARD_SSH_KEY = staticKey
      const result = await (app === 'gateway'
        ? streamGatewayLogs(
            {host: HOST, service: 'gateway', tail: 10, allowCi: false},
            spawn as never,
            quiet,
            m => errors.push(m),
            fixture.access,
          )
        : app === 'umami'
          ? streamUmamiLogs(
              {host: HOST, service: 'umami', tail: 10, allowCi: false},
              spawn as never,
              quiet,
              m => errors.push(m),
              fixture.access,
            )
          : app === 'dashboard'
            ? streamDashboardLogs(
                {host: HOST, service: 'dashboard', tail: 10, allowCi: false},
                spawn as never,
                quiet,
                m => errors.push(m),
                fixture.access,
              )
            : streamBrokerLogs(
                {host: HOST, service: 'broker', tail: 10, allowCi: false},
                spawn as never,
                quiet,
                m => errors.push(m),
                fixture.access,
              ))
      expect(result).toMatchObject({refused: true})
      expect(calls).toEqual([])
      expect(errors.join('\n')).toContain('There is no operator session.')
    } finally {
      fixture.dispose()
    }
  })

  it('flag off: today’s argv, user and environment, with no store request and no prompt', async () => {
    const off = certFixture(app, {flagOff: true})
    try {
      if (staticKey !== undefined) process.env.DASHBOARD_SSH_KEY = staticKey
      const {spawn, calls} = recordingSpawn('')
      await run(off.access, spawn)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.argv).toContain(`root@${HOST}`)
      expect(calls[0]?.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(false)
      expect(calls[0]?.argv).not.toContain('IdentityAgent=none')
      expect(calls[0]?.env).toEqual({PATH: '/usr/bin:/bin', HOME: '/home/op', SSH_AUTH_SOCK: AGENT})
      expect(off.store.calls).toEqual([])
      expect(off.session.calls).toEqual([])
    } finally {
      off.dispose()
    }
  })
})

function backupSpawn() {
  const calls: {argv: string[]; env: Record<string, string>}[] = []
  const stream = (text: string): ReadableStream<Uint8Array> => new Response(text).body as ReadableStream<Uint8Array>
  const spawn = (argv: string[], options: {env: Record<string, string>}) => {
    calls.push({argv, env: options.env})
    const remote = argv.at(-1) ?? ''
    // The probe prints the volume name; the tar call prints bytes.
    return {
      stdout: stream(remote.includes('docker run') ? 'TARBYTES' : 'EXISTS\n'),
      stderr: stream(''),
      exited: Promise.resolve(0),
    }
  }
  return {spawn, calls}
}

function restoreSpawn() {
  const calls: {argv: string[]; env: Record<string, string>; directoryExisted: boolean}[] = []
  const stream = (text: string): ReadableStream<Uint8Array> => new Response(text).body as ReadableStream<Uint8Array>
  const spawn = (argv: string[], options: {env: Record<string, string>}) => {
    const identity = argv.indexOf('-i')
    calls.push({argv, env: options.env, directoryExisted: identity !== -1 && existsSync(argv[identity + 1] ?? '')})
    const remote = argv.at(-1) ?? ''
    let stdout = ''
    if (argv[0] === 'tar') {
      stdout = Buffer.from(Bun.spawnSync(argv).stdout).toString()
    } else if (remote.includes('docker volume inspect')) {
      stdout = 'EXISTS\n'
    } else if (remote.startsWith('mktemp')) {
      stdout = '/tmp/gateway-ca-restore-AAAAAA.tar\n'
    } else if (remote.includes('cat /src/mitmproxy-ca-cert.pem')) {
      stdout = 'CERT\n'
    } else if (remote.includes('cat /src/mitmproxy-ca.pem')) {
      stdout = 'KEY\n'
    }
    return {stdout: stream(stdout), stderr: stream(''), exited: Promise.resolve(0)}
  }
  return {spawn, calls}
}

// ─── gateway backup ──────────────────────────────────────────────────────────────

describe('gateway backup', () => {
  let work: string
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'backup-'))
  })
  afterEach(() => {
    rmSync(work, {recursive: true, force: true})
  })

  it('flag on: both calls reuse one signed key, so Touch ID is asked once', async () => {
    const fixture = certFixture('gateway')
    try {
      const {spawn, calls} = backupSpawn()
      const output = join(work, 'ca.tar')
      const result = await backupGatewayCa({host: HOST, output, includeCa: true}, spawn as never, quiet, fixture.access)
      expect(result).toEqual({ok: true, output, bytesWritten: 'TARBYTES'.length})
      expect(readFileSync(output, 'utf8')).toBe('TARBYTES')
      expect(calls).toHaveLength(2)
      expect(fixture.session.reasons).toEqual([expect.stringContaining('gateway backup')])
      expect(fixture.store.calls).toHaveLength(1)
      for (const call of calls) {
        expect(call.argv).toContain(`root@${HOST}`)
        expect(call.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
        expect(call.env.SSH_AUTH_SOCK).toBeUndefined()
      }
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('flag on, access refused: no remote call is made and no output file is created', async () => {
    const fixture = certFixture('gateway')
    try {
      fixture.session.store.release = async () => refusal('no-session', 'There is no operator session.')
      const {spawn, calls} = backupSpawn()
      const output = join(work, 'ca.tar')
      const result = await backupGatewayCa({host: HOST, output, includeCa: true}, spawn as never, quiet, fixture.access)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).toContain('There is no operator session.')
      expect(calls).toEqual([])
      expect(existsSync(output)).toBe(false)
      expect(readdirSync(work)).toEqual([])
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('flag off: the agent environment and no identity arguments, as today', async () => {
    const off = certFixture('gateway', {flagOff: true})
    try {
      const {spawn, calls} = backupSpawn()
      await backupGatewayCa(
        {host: HOST, output: join(work, 'ca.tar'), includeCa: true},
        spawn as never,
        quiet,
        off.access,
      )
      expect(calls[0]?.env).toEqual({PATH: '/usr/bin:/bin', HOME: '/home/op', SSH_AUTH_SOCK: AGENT})
      expect(calls[0]?.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(false)
      expect(off.store.calls).toEqual([])
    } finally {
      off.dispose()
    }
  })
})

// ─── gateway restore ─────────────────────────────────────────────────────────────

describe('gateway restore', () => {
  let work: string
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'restore-'))
  })
  afterEach(() => {
    rmSync(work, {recursive: true, force: true})
  })

  /** A tarball with the two expected files, made with the system tar. */
  function makeTarball(): string {
    const dir = join(work, 'ca')
    Bun.spawnSync(['mkdir', '-p', dir])
    writeFileSync(join(dir, 'mitmproxy-ca-cert.pem'), 'CERT\n')
    writeFileSync(join(dir, 'mitmproxy-ca.pem'), 'KEY\n')
    const tar = join(work, 'ca.tar')
    Bun.spawnSync(['tar', '-cf', tar, '-C', dir, 'mitmproxy-ca-cert.pem', 'mitmproxy-ca.pem'])
    return tar
  }

  it('flag on: every ssh and scp call shares one signed key beside the control socket, and the directory is removed', async () => {
    const fixture = certFixture('gateway')
    try {
      const {spawn, calls} = restoreSpawn()
      const result = await restoreGatewayCa(
        {host: HOST, input: makeTarball(), includeCa: true},
        spawn as never,
        {closeTimeoutMs: 50},
        fixture.access,
      )
      expect(result).toEqual({ok: true, confirmed: true})
      const remote = calls.filter(call => call.argv[0] === 'ssh' || call.argv[0] === 'scp')
      expect(remote.length).toBeGreaterThanOrEqual(8)
      expect(fixture.session.reasons).toEqual([expect.stringContaining('gateway restore')])
      expect(fixture.store.calls).toHaveLength(1)
      const controlPaths = new Set(
        remote.map(call => call.argv.find(arg => arg.startsWith('ControlPath='))).filter(path => path !== undefined),
      )
      expect(controlPaths.size).toBe(1)
      for (const call of remote.filter(call => !call.argv.includes('-O'))) {
        expect(call.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
        expect(call.env.SSH_AUTH_SOCK).toBeUndefined()
      }
      expect(remote.some(call => call.argv.some(arg => arg.startsWith('root@')))).toBe(true)
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('flag on, missing host pin: nothing is signed, no remote call is made and no directory is left', async () => {
    const fixture = certFixture('gateway')
    const pins = missingPins()
    try {
      const {spawn, calls} = restoreSpawn()
      await expect(
        restoreGatewayCa(
          {host: HOST, input: makeTarball(), includeCa: true},
          spawn as never,
          {closeTimeoutMs: 50},
          fixture.access,
        ),
      ).rejects.toThrow('known_hosts')
      expect(fixture.session.reasons).toEqual([])
      expect(fixture.store.calls).toEqual([])
      expect(calls.filter(call => call.argv[0] === 'ssh' || call.argv[0] === 'scp')).toEqual([])
      expect(fixture.leftovers()).toEqual([])
    } finally {
      pins.mockRestore()
      fixture.dispose()
    }
  })

  it('flag on, no operator session: the remote is never touched', async () => {
    const fixture = certFixture('gateway')
    try {
      fixture.session.store.release = async () => ({
        ok: false,
        failure: {kind: 'no-session', message: 'There is no operator session.'},
      })
      const {spawn, calls} = restoreSpawn()
      const result = await restoreGatewayCa(
        {host: HOST, input: makeTarball(), includeCa: true},
        spawn as never,
        {closeTimeoutMs: 50},
        fixture.access,
      )
      expect(result).toMatchObject({ok: false, error: expect.stringContaining('There is no operator session.')})
      expect(calls.filter(call => call.argv[0] === 'ssh' || call.argv[0] === 'scp')).toEqual([])
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('flag off: the agent environment and no identity arguments, as today', async () => {
    const off = certFixture('gateway', {flagOff: true})
    try {
      const {spawn, calls} = restoreSpawn()
      await restoreGatewayCa(
        {host: HOST, input: makeTarball(), includeCa: true},
        spawn as never,
        {closeTimeoutMs: 50},
        off.access,
      )
      const ssh = calls.find(call => call.argv[0] === 'ssh')
      // Restore reads the process environment, as it always has; the agent socket is what matters here.
      expect(ssh?.env.SSH_AUTH_SOCK).toBe(AGENT)
      expect(ssh?.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(false)
      expect(off.store.calls).toEqual([])
    } finally {
      off.dispose()
    }
  })
})
