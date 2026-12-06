import {Buffer} from 'node:buffer'
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'

import {scp, ssh} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'
import {planApply, planOperatorForward, planStatus} from '../../scripts/verify-cert-ssh'
import {certFixture, recordingSpawn, statusScriptOutput} from '../lib/__fixtures__/cert-access'
import {fetchStatusSections} from '../lib/status-ssh'
import {streamBrokerLogs} from './broker/logs'
import {cliproxyLoginAction} from './cliproxy/login'
import {cliproxyOpenAction} from './cliproxy/open'
import {streamDashboardLogs} from './dashboard/logs'
import {backupGatewayCa} from './gateway/backup'
import {streamGatewayLogs} from './gateway/logs'
import {restoreGatewayCa} from './gateway/restore'
import {recordingSpawn as tracesSpawn} from './traces/__fixtures__/remote-fixture'
import {streamTracesLogs} from './traces/logs'
import {openTracesTunnel} from './traces/open'
import {runRemote, withRemoteSession} from './traces/remote'
import {streamUmamiLogs} from './umami/logs'

/**
 * The operator's `~/.ssh/config` can say `Host *` / `ControlMaster auto` / `ControlPath ~/.ssh/sockets/%r@%h-%p` /
 * `ControlPersist yes`. ssh takes the first value it gets and the command line comes first, so a certificate connection
 * must say for itself what it wants:
 *
 * - A single connection passes `-o ControlMaster=no -o ControlPath=none`. Without them a certificate call can ride a
 *   master that an earlier call opened with another credential (a static key, or another tier), so the certificate is
 *   never presented, and the master it leaves behind outlives the certificate and revoke-all.
 * - A command that deliberately reuses one connection for several calls (`traces` sessions, `gateway restore`) names its
 *   own socket in a private directory instead, and never carries `ControlPath=none`.
 */

const HOST = 'host.example.test'
const quiet = (): void => undefined

/** `-o NAME=VALUE` appears exactly once, as an option pair. */
function optionCount(argv: readonly string[], option: string): number {
  return argv.filter((arg, index) => arg === option && argv[index - 1] === '-o').length
}

/** `-F /dev/null`: the user's ssh config is never read, so only the issued identity can be offered. */
function expectNoUserConfig(argv: readonly string[]): void {
  const at = argv.flatMap((arg, index) => (arg === '-F' ? [index] : []))
  expect(at).toHaveLength(1)
  expect(argv[(at[0] ?? 0) + 1]).toBe('/dev/null')
}

function expectNoMultiplex(argv: readonly string[]): void {
  expectNoUserConfig(argv)
  expect(optionCount(argv, 'ControlMaster=no')).toBe(1)
  expect(optionCount(argv, 'ControlPath=none')).toBe(1)
  expect(argv.some(arg => arg.startsWith('ControlPath=') && arg !== 'ControlPath=none')).toBe(false)
  expect(argv.some(arg => arg.startsWith('ControlPersist='))).toBe(false)
  expect(optionCount(argv, 'ControlMaster=auto')).toBe(0)
}

let savedTty: boolean | undefined
beforeEach(() => {
  savedTty = process.stdin.isTTY
  Object.defineProperty(process.stdin, 'isTTY', {value: true, configurable: true})
  delete process.env.CI
})
afterEach(() => {
  Object.defineProperty(process.stdin, 'isTTY', {value: savedTty, configurable: true})
})

describe('single certificate connections never multiplex', () => {
  it('status tier: the status script read', async () => {
    const fixture = certFixture('umami')
    try {
      const spawn = recordingSpawn(statusScriptOutput('umami', {compose: '{"Name":"x","State":"running"}'}))
      const result = await fetchStatusSections('umami', HOST, {spawn: spawn.spawn, access: fixture.access})
      expect(result.kind).toBe('sections')
      expect(spawn.calls).toHaveLength(1)
      expectNoMultiplex(spawn.calls[0]?.argv ?? [])
      expect(spawn.calls[0]?.argv).toContain(`infra-status@${HOST}`)
    } finally {
      fixture.dispose()
    }
  })

  const logs = [
    [
      'gateway',
      (access: never, spawn: never) =>
        streamGatewayLogs({host: HOST, service: 'gateway', tail: 10, allowCi: false}, spawn, quiet, quiet, access),
    ],
    [
      'umami',
      (access: never, spawn: never) =>
        streamUmamiLogs({host: HOST, service: 'umami', tail: 10, allowCi: false}, spawn, quiet, quiet, access),
    ],
    [
      'dashboard',
      (access: never, spawn: never) =>
        streamDashboardLogs({host: HOST, service: 'dashboard', tail: 10, allowCi: false}, spawn, quiet, quiet, access),
    ],
    [
      'broker',
      (access: never, spawn: never) =>
        streamBrokerLogs({host: HOST, service: 'broker', tail: 10, allowCi: false}, spawn, quiet, quiet, access),
    ],
  ] as const

  it.each(logs)('operator tier: %s logs', async (app, run) => {
    const fixture = certFixture(app)
    try {
      const spawn = recordingSpawn('')
      await run(fixture.access as never, spawn.spawn as never)
      expect(spawn.calls).toHaveLength(1)
      expectNoMultiplex(spawn.calls[0]?.argv ?? [])
      expect(spawn.calls[0]?.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
    } finally {
      fixture.dispose()
    }
  })

  it('operator tier: gateway backup (both calls)', async () => {
    const fixture = certFixture('gateway')
    const work = mkdtempSync(join(tmpdir(), 'nomux-backup-'))
    try {
      const spawn = recordingSpawn('EXISTS\n')
      await backupGatewayCa(
        {host: HOST, output: join(work, 'ca.tar'), includeCa: true},
        spawn.spawn as never,
        quiet,
        fixture.access,
      )
      expect(spawn.calls.length).toBeGreaterThanOrEqual(1)
      for (const call of spawn.calls) expectNoMultiplex(call.argv)
    } finally {
      rmSync(work, {recursive: true, force: true})
      fixture.dispose()
    }
  })

  it('operator tier: cliproxy open', async () => {
    const fixture = certFixture('cliproxy')
    try {
      const spawn = recordingSpawn('')
      await cliproxyOpenAction({host: HOST}, spawn.spawn as never, fixture.access)
      expectNoMultiplex(spawn.calls[0]?.argv ?? [])
    } finally {
      fixture.dispose()
    }
  })

  it('operator tier: cliproxy login', async () => {
    const fixture = certFixture('cliproxy')
    try {
      const spawn = recordingSpawn('')
      await cliproxyLoginAction('claude', {host: HOST}, spawn.spawn as never, fixture.access)
      expectNoMultiplex(spawn.calls[0]?.argv ?? [])
    } finally {
      fixture.dispose()
    }
  })

  it('operator tier: traces logs, the open tunnel, and a single remote call', async () => {
    process.env.TRACES_HOST = HOST
    const logsFixture = certFixture('traces')
    const openFixture = certFixture('traces')
    const callFixture = certFixture('traces')
    try {
      const logsSpawn = tracesSpawn(() => ({}))
      await streamTracesLogs(
        {service: 'collector', tail: 5, host: HOST, allowCi: false} as never,
        logsSpawn.spawn,
        quiet,
        quiet,
        logsFixture.access,
      )
      expectNoMultiplex(logsSpawn.calls[0]?.argv ?? [])

      const openSpawn = tracesSpawn(() => ({}))
      await openTracesTunnel(HOST, openSpawn.spawn, quiet, openFixture.access)
      expectNoMultiplex(openSpawn.calls[0]?.argv ?? [])
      // The -L forwards are the point of this call: they cannot ride anyone else's master.
      expect(openSpawn.calls[0]?.argv).toContain('-L')

      const callSpawn = tracesSpawn(() => ({}))
      await runRemote(HOST, 'true', {spawn: callSpawn.spawn, access: callFixture.access, command: 'traces sender list'})
      expectNoMultiplex(callSpawn.calls[0]?.argv ?? [])
    } finally {
      logsFixture.dispose()
      openFixture.dispose()
      callFixture.dispose()
    }
  })
})

describe('the commands that reuse one connection keep it private, short and closed', () => {
  it('a traces session: its own socket, ControlMaster=auto, never ControlPath=none, closed before the directory goes', async () => {
    const fixture = certFixture('traces')
    try {
      const {spawn, calls, closes} = tracesSpawn(() => ({}))
      let directory = ''
      let controlPath = ''
      await withRemoteSession(
        spawn,
        async session => {
          controlPath = session.controlPath
          directory = dirname(controlPath)
          await runRemote(HOST, 'one', {spawn, session})
          await runRemote(HOST, 'two', {spawn, session})
        },
        {access: fixture.access, command: 'traces sender list'},
      )
      expect(calls).toHaveLength(2)
      for (const call of calls) {
        expectNoUserConfig(call.argv)
        expect(call.argv).toContain('ControlMaster=auto')
        expect(call.argv).toContain(`ControlPath=${controlPath}`)
        expect(call.argv).not.toContain('ControlPath=none')
        expect(call.argv).not.toContain('ControlMaster=no')
        expect(call.argv.filter(arg => arg.startsWith('ControlPath='))).toHaveLength(1)
        expect(call.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
        // Bounded: the master leaves 30 seconds after the last call even if the explicit close never arrives.
        expect(call.argv).toContain('ControlPersist=30s')
      }
      expect(controlPath.startsWith('/tmp/')).toBe(true)
      expect(Buffer.byteLength(controlPath) + 20).toBeLessThan(104)
      expect(closes).toHaveLength(1)
      expect(closes[0]?.argv).toEqual(expect.arrayContaining(['-O', 'exit', `ControlPath=${controlPath}`]))
      expect(closes[0]?.directoryExisted).toBe(true)
      expect(existsSync(directory)).toBe(false)
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('a traces session still closes its master and removes everything when the body throws', async () => {
    const fixture = certFixture('traces')
    try {
      const {spawn, closes} = tracesSpawn(() => ({}))
      let directory = ''
      await expect(
        withRemoteSession(
          spawn,
          async session => {
            directory = dirname(session.controlPath)
            await runRemote(HOST, 'one', {spawn, session})
            throw new Error('body failed')
          },
          {access: fixture.access, command: 'traces sender list'},
        ),
      ).rejects.toThrow('body failed')
      expect(closes).toHaveLength(1)
      expect(closes[0]?.directoryExisted).toBe(true)
      expect(existsSync(directory)).toBe(false)
    } finally {
      fixture.dispose()
    }
  })

  it('gateway restore: every call names the one private socket, none carries ControlPath=none, the close comes last', async () => {
    const fixture = certFixture('gateway')
    const work = mkdtempSync(join(tmpdir(), 'nomux-restore-'))
    try {
      const dir = join(work, 'ca')
      Bun.spawnSync(['mkdir', '-p', dir])
      writeFileSync(join(dir, 'mitmproxy-ca-cert.pem'), 'CERT\n')
      writeFileSync(join(dir, 'mitmproxy-ca.pem'), 'KEY\n')
      const tar = join(work, 'ca.tar')
      Bun.spawnSync(['tar', '-cf', tar, '-C', dir, 'mitmproxy-ca-cert.pem', 'mitmproxy-ca.pem'])

      const calls: {argv: string[]; directoryExisted: boolean}[] = []
      const stream = (text: string): ReadableStream<Uint8Array> => new Response(text).body as ReadableStream<Uint8Array>
      const spawn = (argv: string[]) => {
        const control = argv.find(arg => arg.startsWith('ControlPath='))?.slice('ControlPath='.length)
        calls.push({argv, directoryExisted: control !== undefined && existsSync(dirname(control))})
        const remote = argv.at(-1) ?? ''
        let stdout = ''
        if (argv[0] === 'tar') stdout = Buffer.from(Bun.spawnSync(argv).stdout).toString()
        else if (remote.includes('docker volume inspect')) stdout = 'EXISTS\n'
        else if (remote.startsWith('mktemp')) stdout = '/tmp/gateway-ca-restore-AAAAAA.tar\n'
        else if (remote.includes('cat /src/mitmproxy-ca-cert.pem')) stdout = 'CERT\n'
        else if (remote.includes('cat /src/mitmproxy-ca.pem')) stdout = 'KEY\n'
        return {stdout: stream(stdout), stderr: stream(''), exited: Promise.resolve(0)}
      }
      const result = await restoreGatewayCa(
        {host: HOST, input: tar, includeCa: true},
        spawn as never,
        {closeTimeoutMs: 50},
        fixture.access,
      )
      expect(result).toEqual({ok: true, confirmed: true})

      const remote = calls.filter(call => call.argv[0] === 'ssh' || call.argv[0] === 'scp')
      const paths = new Set(remote.map(call => call.argv.find(arg => arg.startsWith('ControlPath='))))
      expect(paths.size).toBe(1)
      const [path] = [...paths]
      expect(path).toBeDefined()
      const socket = (path ?? '').slice('ControlPath='.length)
      expect(socket.startsWith('/tmp/gw-')).toBe(true)
      expect(Buffer.byteLength(socket) + 20).toBeLessThan(104)
      for (const call of remote.filter(entry => !entry.argv.includes('-O'))) expectNoUserConfig(call.argv)
      for (const call of remote) {
        expect(call.argv).not.toContain('ControlPath=none')
        expect(call.argv).not.toContain('ControlMaster=no')
        expect(call.argv.filter(arg => arg.startsWith('ControlPath='))).toHaveLength(1)
      }
      for (const call of remote.filter(entry => !entry.argv.includes('-O'))) {
        expect(call.argv).toContain('ControlMaster=auto')
        expect(call.argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
      }
      const last = remote.at(-1)
      expect(last?.argv).toEqual(expect.arrayContaining(['-O', 'exit']))
      expect(last?.directoryExisted).toBe(true)
      expect(existsSync(dirname(socket))).toBe(false)
      expect(fixture.leftovers()).toEqual([])
    } finally {
      rmSync(work, {recursive: true, force: true})
      fixture.dispose()
    }
  })
})

describe('the seam hands out both argument sets', () => {
  it('args = identity + no-multiplex; identityArgs = identity only, for a caller that names its own socket', async () => {
    const {openSshAccess} = await import('../lib/ssh-identity')
    const fixture = certFixture('gateway')
    try {
      const opened = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, fixture.access)
      if (!opened.ok) throw new Error(opened.message)
      try {
        expectNoMultiplex(opened.access.args)
        expect(opened.access.args).toEqual([
          ...opened.access.identityArgs,
          '-o',
          'ControlMaster=no',
          '-o',
          'ControlPath=none',
        ])
        expect(opened.access.identityArgs).not.toContain('ControlPath=none')
        expect(opened.access.identityArgs).toContain('IdentityAgent=none')
        expectNoUserConfig(opened.access.identityArgs)
      } finally {
        opened.access.cleanup()
      }
    } finally {
      fixture.dispose()
    }
  })

  it('a static host (flag off) is left exactly as it was: no Control option is added', async () => {
    const {openSshAccess} = await import('../lib/ssh-identity')
    const fixture = certFixture('gateway', {flagOff: true})
    try {
      const opened = await openSshAccess(
        {app: 'gateway', tier: 'operator', command: 'gateway logs', staticKey: 'KEY'},
        fixture.access,
      )
      if (!opened.ok) throw new Error(opened.message)
      try {
        expect(opened.access.args.some(arg => arg.startsWith('Control'))).toBe(false)
      } finally {
        opened.access.cleanup()
      }
    } finally {
      fixture.dispose()
    }
  })
})

// ─── Against the real ssh, with the operator's config ────────────────────────────────────────────────────────────

/**
 * `ssh -G` prints the configuration ssh would use and connects to nothing. With `-F` pointing at a config like the
 * operator's, it shows whether the options on the command line really beat it.
 */
const HAS_SSH = Bun.which('ssh') !== null

/** The key and certificate a call was handed: the `-i` file and the `CertificateFile=` option. */
function issued(argv: readonly string[]): {key: string; cert: string} {
  return {
    key: argv[argv.indexOf('-i') + 1] ?? '',
    cert: argv.find(arg => arg.startsWith('CertificateFile='))?.slice('CertificateFile='.length) ?? '',
  }
}

/**
 * `ssh -G` drops an identity file it cannot read, and a command's own key directory is gone when the command returns.
 * So the files an argv names are put back for the length of the check, and taken away again.
 */
function withFiles<T>(argv: readonly string[], run: () => T): T {
  const {key, cert} = issued(argv)
  const made: string[] = []
  const madeDirs: string[] = []
  for (const path of [key, cert]) {
    if (path === '' || existsSync(path)) continue
    if (!existsSync(dirname(path))) {
      mkdirSync(dirname(path), {recursive: true, mode: 0o700})
      madeDirs.push(dirname(path))
    }
    writeFileSync(path, '', {mode: 0o600})
    made.push(path)
  }
  try {
    return run()
  } finally {
    for (const path of made) rmSync(path, {force: true})
    for (const dir of madeDirs) rmSync(dir, {recursive: true, force: true})
  }
}

function effectiveAll(argv: readonly string[], config: string): Record<string, string[]> {
  return withFiles(argv, () => effectiveAllNow(argv, config))
}

function effectiveAllNow(argv: readonly string[], config: string): Record<string, string[]> {
  // `ssh <options> user@host <remote command>`: keep the options and the destination, drop the remote command.
  const destination = argv.findIndex(arg => /^[\w-]+@[\w.-]+$/.test(arg))
  const kept = argv.slice(1, destination + 1)
  const run = Bun.spawnSync(['ssh', '-F', config, '-G', ...kept], {env: {PATH: process.env.PATH ?? '/usr/bin:/bin'}})
  expect(run.exitCode).toBe(0)
  const out: Record<string, string[]> = {}
  for (const line of run.stdout.toString().split('\n')) {
    const [key, ...rest] = line.split(' ')
    if (key !== undefined && key !== '') (out[key] ??= []).push(rest.join(' '))
  }
  return out
}

function effective(argv: readonly string[], config: string): Record<string, string> {
  return Object.fromEntries(Object.entries(effectiveAll(argv, config)).map(([key, values]) => [key, values[0] ?? '']))
}

describe.skipIf(!HAS_SSH)('against the operator ssh config (Host * / ControlMaster auto / ControlPersist yes)', () => {
  let work: string
  let config: string
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'nomux-config-'))
    config = join(work, 'ssh_config')
    writeFileSync(
      config,
      [
        'Host *',
        '  ControlMaster auto',
        `  ControlPath ${work}/sockets/%r@%h-%p`,
        '  ControlPersist yes',
        `  IdentityFile ${work}/user-key`,
        `  CertificateFile ${work}/user-key-cert.pub`,
        '  User someone-else',
        '',
      ].join('\n'),
    )
  })
  afterEach(() => {
    rmSync(work, {recursive: true, force: true})
  })

  it('sanity: without the options the config does multiplex', () => {
    const resolved = effective(['ssh', 'root@host.example.test', 'true'], config)
    expect(resolved.controlmaster).toBe('auto')
    expect(resolved.controlpath).toContain('sockets/root@host.example.test-22')
  })

  it('a status-tier connection resolves to no master and no socket', async () => {
    const fixture = certFixture('umami')
    try {
      const spawn = recordingSpawn(statusScriptOutput('umami', {compose: '{"Name":"x","State":"running"}'}))
      await fetchStatusSections('umami', HOST, {spawn: spawn.spawn, access: fixture.access})
      const resolved = effective(spawn.calls[0]?.argv ?? [], config)
      expect(resolved.controlmaster).toBe('false')
      expect(resolved.controlpath).toBeUndefined()
    } finally {
      fixture.dispose()
    }
  })

  it('an operator-tier connection (logs) resolves to no master and no socket', async () => {
    const fixture = certFixture('gateway')
    try {
      const spawn = recordingSpawn('')
      await streamGatewayLogs(
        {host: HOST, service: 'gateway', tail: 5, allowCi: false},
        spawn.spawn as never,
        quiet,
        quiet,
        fixture.access,
      )
      const resolved = effective(spawn.calls[0]?.argv ?? [], config)
      expect(resolved.controlmaster).toBe('false')
      expect(resolved.controlpath).toBeUndefined()
    } finally {
      fixture.dispose()
    }
  })

  it('a traces session keeps its own master and its own socket, not the one in the config', async () => {
    const fixture = certFixture('traces')
    try {
      const {spawn, calls} = tracesSpawn(() => ({}))
      let socket = ''
      await withRemoteSession(
        spawn,
        async session => {
          socket = session.controlPath
          await runRemote(HOST, 'one', {spawn, session})
        },
        {access: fixture.access, command: 'traces sender list'},
      )
      const resolved = effective(calls[0]?.argv ?? [], config)
      expect(resolved.controlmaster).toBe('auto')
      expect(resolved.controlpath).toBe(socket)
      expect(resolved.controlpersist).toBe('30')
    } finally {
      fixture.dispose()
    }
  })

  it('sanity: without -F /dev/null the config does add its own IdentityFile and CertificateFile', () => {
    const resolved = effectiveAll(['ssh', '-i', `${work}/issued`, 'root@host.example.test', 'true'], config)
    expect(resolved.identityfile).toEqual([`${work}/issued`, `${work}/user-key`])
    expect(resolved.certificatefile).toEqual([`${work}/user-key-cert.pub`])
  })

  it('a status-tier connection offers only the issued identity and certificate, not the config’s', async () => {
    const fixture = certFixture('umami')
    try {
      const spawn = recordingSpawn(statusScriptOutput('umami', {compose: '{"Name":"x","State":"running"}'}))
      await fetchStatusSections('umami', HOST, {spawn: spawn.spawn, access: fixture.access})
      const argv = spawn.calls[0]?.argv ?? []
      const resolved = effectiveAll(argv, config)
      expect(resolved.identityfile).toEqual([issued(argv).key])
      expect(resolved.certificatefile).toEqual([issued(argv).cert])
      // The config's `User` is ignored too: the destination in the argv is the account.
      expect(resolved.user).toEqual(['infra-status'])
    } finally {
      fixture.dispose()
    }
  })

  it('an operator-tier connection offers only the issued identity and certificate', async () => {
    const fixture = certFixture('gateway')
    try {
      const spawn = recordingSpawn('')
      await streamGatewayLogs(
        {host: HOST, service: 'gateway', tail: 5, allowCi: false},
        spawn.spawn as never,
        quiet,
        quiet,
        fixture.access,
      )
      const argv = spawn.calls[0]?.argv ?? []
      const resolved = effectiveAll(argv, config)
      expect(resolved.identityfile).toEqual([issued(argv).key])
      expect(resolved.certificatefile).toEqual([issued(argv).cert])
      expect(resolved.user).toEqual(['root'])
    } finally {
      fixture.dispose()
    }
  })

  it('a traces session offers only the issued identity, and still uses its own master and socket', async () => {
    const fixture = certFixture('traces')
    try {
      const {spawn, calls} = tracesSpawn(() => ({}))
      let socket = ''
      await withRemoteSession(
        spawn,
        async session => {
          socket = session.controlPath
          await runRemote(HOST, 'one', {spawn, session})
        },
        {access: fixture.access, command: 'traces sender list'},
      )
      const argv = calls[0]?.argv ?? []
      const resolved = effectiveAll(argv, config)
      expect(resolved.identityfile).toEqual([issued(argv).key])
      expect(resolved.certificatefile).toEqual([issued(argv).cert])
      expect(resolved.controlmaster).toEqual(['auto'])
      expect(resolved.controlpath).toEqual([socket])
    } finally {
      fixture.dispose()
    }
  })

  it('the shared ssh and scp builders offer only the issued identity when a certificate is set', () => {
    const cert = {identityFile: `${work}/issued`, certificateFile: `${work}/issued-cert.pub`}
    const sshArgv = ssh('203.0.113.7', 'true', 'root', cert)
    // `scp` has no `-G`: the options it passes before the paths are the ones ssh gets, so they are checked as ssh options.
    const scpArgv = scp('203.0.113.7', 'local-file', 'remote-file', 'root', cert)
    for (const argv of [sshArgv, scpArgv]) expectNoUserConfig(argv)
    const scpOptions = scpArgv.slice(1, scpArgv.indexOf('local-file'))
    for (const options of [sshArgv.slice(1, sshArgv.indexOf('root@203.0.113.7')), scpOptions]) {
      const resolved = effectiveAll(['ssh', ...options, 'root@203.0.113.7'], config)
      expect(resolved.identityfile).toEqual([`${work}/issued`])
      expect(resolved.certificatefile).toEqual([`${work}/issued-cert.pub`])
    }
  })

  it('the flag-off static path still honours the user config, as before (no -F, the config IdentityFile is offered)', async () => {
    const fixture = certFixture('gateway', {flagOff: true})
    const saved = process.env.GATEWAY_SSH_KEY
    process.env.GATEWAY_SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nstatic\n-----END OPENSSH PRIVATE KEY-----\n'
    try {
      const spawn = recordingSpawn('')
      await streamGatewayLogs(
        {host: HOST, service: 'gateway', tail: 5, allowCi: false},
        spawn.spawn as never,
        quiet,
        quiet,
        fixture.access,
      )
      const argv = spawn.calls[0]?.argv ?? []
      expect(argv).not.toContain('-F')
      const resolved = effectiveAll(argv, config)
      expect(resolved.identityfile).toContain(`${work}/user-key`)
    } finally {
      if (saved === undefined) delete process.env.GATEWAY_SSH_KEY
      else process.env.GATEWAY_SSH_KEY = saved
      fixture.dispose()
    }
  })

  it('every step of the disposable-host driver offers only its own identity', () => {
    const target = {
      host: '203.0.113.7',
      hostType: 'umami',
      loginUser: 'root',
      bootstrapUser: 'root',
      knownHostsFile: '/work/kh',
    } as const
    for (const step of planApply(target, {
      identityFile: `${work}/boot`,
      caPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x',
    })) {
      expectNoUserConfig(step.argv)
      expect(effectiveAll(step.argv, config).identityfile).toEqual([`${work}/boot`])
    }
    for (const step of planStatus(target, {keyFile: `${work}/k`, certFile: `${work}/k-cert.pub`})) {
      expectNoUserConfig(step.argv)
      expect(effectiveAll(step.argv, config).identityfile).toEqual([`${work}/k`])
    }
  })

  it('every step of the disposable-host driver resolves to no master and no socket', () => {
    const target = {
      host: '203.0.113.7',
      hostType: 'umami',
      loginUser: 'root',
      bootstrapUser: 'root',
      knownHostsFile: '/work/kh',
    } as const
    const files = {keyFile: `${work}/k-id`, certFile: `${work}/k-id-cert.pub`}
    for (const step of [...planStatus(target, files), ...planOperatorForward(target, files)]) {
      const resolved = effective(step.argv, config)
      expect(resolved.controlmaster).toBe('false')
      expect(resolved.controlpath).toBeUndefined()
    }
  })
})
