import type {LocalSshd, TunnelWorld} from './__fixtures__/local-sshd'

import {readdirSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {join} from 'node:path'

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from 'bun:test'

import {accepts, freePort, run, SSHD_PATH, startLocalSshd, waitFor, worldDeps} from './__fixtures__/local-sshd'
import {openTracesTunnelInBackground} from './background'
import {closeTracesTunnel} from './close'
import {backgroundTunnelTag, buildTunnelArgv} from './remote'

declare const process: {
  env: Record<string, string | undefined>
  execPath: string
  kill: (pid: number, signal: string | number) => void
}

const RUNNER = join(import.meta.dir, '__fixtures__', 'open-runner.ts')

// Real processes: a busy machine must not turn a slow ssh into a failure.
setDefaultTimeout(30_000)

describe('the ssh argv of the background tunnel', () => {
  it('forks once the forwards are up, carries the tag, and refuses a shared connection', () => {
    const {argv, cleanup} = buildTunnelArgv('traces.example.invalid', {langfuse: 3000, grafana: 3001}, undefined, true)
    cleanup()
    for (const option of [
      'Tag=infra-traces-tunnel-3000-3001',
      'ControlMaster=no',
      'ControlPath=none',
      'ExitOnForwardFailure=yes',
      'ServerAliveInterval=15',
      'ServerAliveCountMax=3',
    ]) {
      expect(argv[argv.indexOf(option) - 1]).toBe('-o')
    }
    expect(argv).toContain('-f')
    expect(argv).not.toContain('-S')
  })
})

describe('the background tunnel needs sshd', () => {
  // A skipped suite would leave only the argv test, which is how a mocked argv passes while ssh refuses it.
  it('has one in CI', () => {
    if (process.env.CI !== undefined) expect(SSHD_PATH).not.toBeNull()
  })
})

describe.skipIf(SSHD_PATH === null)('traces open --background, with a real sshd', () => {
  let sshd: LocalSshd
  let services: {port: number; stop: () => Promise<void>}[]
  let world: TunnelWorld
  const disposers: (() => unknown)[] = []

  const service = (body: string) => {
    const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: () => new Response(body)})
    return {port: server.port as number, stop: async () => server.stop(true)}
  }

  /** Every process whose command line carries this world's tag. */
  const tagged = (): number[] =>
    run(['pgrep', '-f', backgroundTunnelTag(world.ports)])
      .stdout.split('\n')
      .filter(Boolean)
      .map(Number)

  /** A server that accepts and never says anything. */
  async function mute(): Promise<number> {
    const server = createServer(() => undefined)
    const port = await freePort()
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve))
    disposers.push(() => server.close())
    return port
  }

  beforeAll(async () => {
    sshd = await startLocalSshd()
    services = [service('langfuse'), service('grafana')]
  })

  afterAll(async () => {
    for (const each of services) await each.stop()
    await sshd.stop()
  })

  beforeEach(async () => {
    world = {
      sshdPort: sshd.port,
      knownHosts: sshd.knownHosts,
      ca: sshd.ca,
      // Never 3000 and 3001: the tag names the ports, so a test cannot find the operator's own tunnel.
      ports: {langfuse: await freePort(), grafana: await freePort()},
      services: {langfuse: services[0]?.port ?? 0, grafana: services[1]?.port ?? 0},
    }
  })

  afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose()
    for (const pid of tagged()) process.kill(pid, 'SIGKILL')
  })

  function setup(overrides: Partial<TunnelWorld> = {}) {
    const built = worldDeps({...world, ...overrides})
    disposers.push(built.fixture.dispose)
    return built
  }

  type Built = ReturnType<typeof setup>
  const open = async (built: Built) => openTracesTunnelInBackground('127.0.0.1', built.deps)
  const get = async (port: number): Promise<string> => (await fetch(`http://127.0.0.1:${port}/`)).text()
  const bothClosed = async (): Promise<boolean> =>
    !(await accepts(world.ports.langfuse)) && !(await accepts(world.ports.grafana))

  async function expectNothingLeft(built: Built): Promise<void> {
    expect(tagged()).toEqual([])
    expect(built.fixture.leftovers()).toEqual([])
    expect(await bothClosed()).toBe(true)
  }

  /** The refusal for a tunnel that goes elsewhere: it names the way out, and neither host. */
  function expectAnotherHost(built: Built, asked: string): void {
    const said = built.err.join('\n')
    expect(said).toContain('another host')
    expect(said).toContain('infra traces close')
    expect(said).not.toContain(asked)
    expect(said).not.toContain('127.0.0.1')
    expect(built.out).toEqual([])
  }

  it('refuses a tunnel to another host that another run opened while this one signed in', async () => {
    const winner = setup()
    const loser = setup()
    const {release} = loser.fixture.session.store
    loser.fixture.session.store.release = async request => {
      expect(await open(winner)).toEqual({exitCode: 0})
      return release(request)
    }

    expect(await openTracesTunnelInBackground('localhost', loser.deps)).toEqual({exitCode: 1})

    expectAnotherHost(loser, 'localhost')
    expect(tagged()).toHaveLength(1)
    expect(await get(world.ports.grafana)).toBe('grafana')
  })

  it('says the tunnel may still be running when closing it after a failed check is not confirmed', async () => {
    // A port that never answers, and an ssh that is stopped while it is probed, so it cannot act on SIGTERM.
    const silent = createServer(() => {
      for (const pid of tagged()) process.kill(pid, 'SIGSTOP')
    })
    const port = await freePort()
    await new Promise<void>(resolve => silent.listen(port, '127.0.0.1', resolve))
    disposers.push(() => silent.close())
    const built = setup({services: {...world.services, grafana: port}, readyTimeoutMs: 1500})

    expect(await open(built)).toEqual({exitCode: 1})

    expect(tagged()).toHaveLength(1)
    expect(built.err.join('\n')).toContain('may still be running')
    expect(built.err.join('\n')).toContain('infra traces close')
    expect(built.err.join('\n')).not.toContain('was closed')
  })

  it('starts once both ports forward, is found again without signing in, and closes', async () => {
    const first = setup()
    expect(await open(first)).toEqual({exitCode: 0})
    expect(await get(world.ports.langfuse)).toBe('langfuse')
    expect(await get(world.ports.grafana)).toBe('grafana')
    expect(first.out.join('\n')).toContain(`http://localhost:${world.ports.grafana}`)
    expect(first.out.join('\n')).toContain('Close it with `infra traces close`.')
    // The key and certificate are gone, and the tunnel forwards without them.
    expect(first.fixture.leftovers()).toEqual([])
    const [pid] = tagged()

    const again = setup()
    expect(await open(again)).toEqual({exitCode: 0})
    expect(again.out.join('\n')).toContain('already open')
    expect(again.fixture.session.reasons).toEqual([])
    expect(tagged()).toEqual([pid as number])

    // The same ports, asked for another host: that stack is not the one the operator would sign in to.
    const elsewhere = setup()
    expect(await openTracesTunnelInBackground('other.example.invalid', elsewhere.deps)).toEqual({exitCode: 1})
    expectAnotherHost(elsewhere, 'other.example.invalid')
    expect(elsewhere.fixture.session.reasons).toEqual([])
    expect(tagged()).toEqual([pid as number])
    expect(await get(world.ports.langfuse)).toBe('langfuse')

    const close = setup()
    expect(await closeTracesTunnel(close.deps)).toEqual({exitCode: 0})
    expect(close.out).toEqual(['The background tunnel is closed.'])
    await expectNothingLeft(close)
  })

  it('gives no other process a way in: no control socket, only the two listeners, whatever ssh config says', async () => {
    const socketDirectory = join(sshd.directory, 'mux')
    run(['mkdir', '-p', socketDirectory])
    const userConfig = join(sshd.directory, 'user_config')
    writeFileSync(
      userConfig,
      `Host *\n  ControlMaster yes\n  ControlPath ${socketDirectory}/cm\n  ControlPersist yes\n`,
    )
    await open(setup({userConfig}))
    const [pid = 0] = tagged()
    const lsof = (...select: string[]) => run(['lsof', '-w', '-nP', '-a', '-p', String(pid), ...select, '-Fn']).stdout

    // A control socket is a unix socket bound to a name. There is none, so no `-O` or `-S` command has a target. ssh may
    // still hold a client connection of its own (macOS: to mDNSResponder, after resolving a host name), which has no
    // name of its own and accepts nothing.
    expect(lsof('-U')).not.toMatch(/\nn[/@]/)
    expect(readdirSync(socketDirectory)).toEqual([])
    const listening = lsof('-iTCP', '-sTCP:LISTEN')
      .split('\n')
      .filter(line => line.startsWith('n'))
    expect(listening.sort()).toEqual([`n127.0.0.1:${world.ports.langfuse}`, `n127.0.0.1:${world.ports.grafana}`].sort())
  })

  it('never takes an lsof that did not answer to mean there is no tunnel', async () => {
    // Killed, as a timeout on a busy machine kills it.
    const lsof = join(sshd.directory, 'lsof-killed')
    writeFileSync(lsof, '#!/bin/sh\nkill -9 $$\n', {mode: 0o755})
    const tools = {ps: Bun.which('ps') as string, lsof}

    const opening = setup()
    opening.deps.tools = tools
    expect(await open(opening)).toEqual({exitCode: 1})
    expect(opening.err.join('\n')).toContain('may still be running')
    expect(opening.err.join('\n')).toContain('infra traces close')

    const closing = setup()
    closing.deps.tools = tools
    await expect(closeTracesTunnel(closing.deps)).rejects.toThrow('Could not read the ports')
    expect(closing.out).toEqual([])
    expect(tagged()).toHaveLength(1)
  })

  it('closes only the tagged ssh that holds the ports, and names any other', async () => {
    await open(setup())
    const [tunnel = 0] = tagged()
    // A second ssh with the same tag that never gets as far as a port: a start in progress looks like this.
    const port = await mute()
    const tag = `Tag=${backgroundTunnelTag(world.ports)}`
    const stray = Bun.spawn(['ssh', '-F', '/dev/null', '-o', tag, '-p', String(port), '127.0.0.1'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    disposers.push(async () => {
      stray.kill('SIGKILL')
      await stray.exited
    })
    await waitFor(() => tagged().length === 2, 'the second ssh')

    const both = setup()
    expect(await closeTracesTunnel(both.deps)).toEqual({exitCode: 0})
    expect(both.out[0]).toContain('closed')
    expect(both.out[1]).toContain(String(stray.pid))
    expect(tagged()).toEqual([stray.pid])

    const alone = setup()
    expect(await closeTracesTunnel(alone.deps)).toEqual({exitCode: 0})
    expect(alone.out[0]).toBe('No background tunnel is open.')
    expect(tagged()).toEqual([stray.pid])
    expect(tagged()).not.toContain(tunnel)
  })

  it('leaves alone whatever holds the ports without being a tagged ssh', async () => {
    // Another program that even shows the tag on its command line.
    const script = `for (const port of [${world.ports.langfuse}, ${world.ports.grafana}]) Bun.serve({hostname: '127.0.0.1', port, fetch: () => new Response('other')})`
    const other = Bun.spawn([process.execPath, '-e', script, '--', '-o', `Tag=${backgroundTunnelTag(world.ports)}`])
    disposers.push(() => other.kill('SIGKILL'))
    await waitFor(async () => accepts(world.ports.grafana), 'the other program')

    const built = setup()
    expect(await closeTracesTunnel(built.deps)).toEqual({exitCode: 0})

    expect(built.out).toEqual(['No background tunnel is open.'])
    expect(await get(world.ports.langfuse)).toBe('other')
  })

  it.each(['127.0.0.1', '::1', '0.0.0.0'])(
    'refuses, before signing in, when another program listens on a port (%s)',
    async address => {
      const other = createServer(socket => socket.end('other'))
      await new Promise<void>(resolve => other.listen(world.ports.grafana, address, resolve))
      disposers.push(() => other.close())
      const built = setup()

      expect(await open(built)).toEqual({exitCode: 1})

      expect(built.err.join('\n')).toContain(`Port ${world.ports.grafana}`)
      expect(built.fixture.session.reasons).toEqual([])
      expect(tagged()).toEqual([])
    },
  )

  it.each([
    ['the host refuses the certificate', 'Permission denied', async () => ({ca: sshd.otherCa})],
    ['the host is unreachable', 'Connection refused', async () => ({sshdPort: await freePort()})],
    ['the sign-in is refused', 'Touch ID was cancelled', async () => ({refuseSignIn: true})],
    [
      'a port does not really forward',
      'nothing answered',
      async () => ({services: {...world.services, grafana: await freePort()}, readyTimeoutMs: 1500}),
    ],
  ])('exits nonzero and leaves nothing when %s', async (_case, reason, overrides) => {
    const built = setup(await overrides())

    expect(await open(built)).toEqual({exitCode: 1})

    expect(built.err.join('\n')).toContain(reason)
    expect(built.out).toEqual([])
    await expectNothingLeft(built)
  })

  // ─── The command as its own process ────────────────────────────────────────

  const env = (): Record<string, string> => ({
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: sshd.directory,
    TRACES_HOST: '127.0.0.1',
    TUNNEL_TEST_WORLD: JSON.stringify(world),
  })
  const runner = [process.execPath, '--env-file=/dev/null', RUNNER, 'traces']

  async function cli(...args: string[]) {
    const child = Bun.spawn([...runner, ...args], {env: env(), stdout: 'pipe', stderr: 'pipe'})
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    return {stdout, stderr, exitCode}
  }

  it('returns the prompt: --bg starts, --background finds it open, close closes it', async () => {
    const started = await cli('open', '--bg')
    expect(started).toMatchObject({exitCode: 0, stderr: ''})
    expect(started.stdout).toContain('infra traces close')

    const again = await cli('open', '--background')
    expect(again).toMatchObject({exitCode: 0, stderr: ''})
    expect(again.stdout).toContain('already open')

    const closed = await cli('close')
    expect(closed).toEqual({exitCode: 0, stdout: 'The background tunnel is closed.\n', stderr: ''})
    expect(tagged()).toEqual([])

    const nothing = await cli('close')
    expect(nothing).toEqual({exitCode: 0, stdout: 'No background tunnel is open.\n', stderr: ''})
  })

  it('keeps the tunnel open when the terminal that started it is closed', async () => {
    let output = ''
    // A real pseudo-terminal: closing it hangs up the session that started the tunnel.
    const child = Bun.spawn(['sh', '-c', '"$0" "$@" open --bg && echo STARTED && exec sleep 60', ...runner], {
      env: env(),
      terminal: {
        data: (_terminal, data) => {
          output += new TextDecoder().decode(data)
        },
      },
    })
    await waitFor(() => output.includes('STARTED'), 'the start')

    child.terminal?.close()
    await child.exited
    expect(child.signalCode).toBe('SIGHUP')

    await Bun.sleep(300)
    expect(tagged()).toHaveLength(1)
    expect(await get(world.ports.langfuse)).toBe('langfuse')
  })

  it('takes ssh with it when the start is interrupted before ssh has connected', async () => {
    // ssh is left waiting for the server's greeting.
    world = {...world, sshdPort: await mute()}
    const child = Bun.spawn([...runner, 'open', '--bg'], {env: env(), stdout: 'ignore', stderr: 'ignore'})
    await waitFor(() => tagged().length === 1, 'ssh to start')

    child.kill('SIGTERM')
    await child.exited

    expect(child.signalCode).toBe('SIGTERM')
    await waitFor(() => tagged().length === 0, 'ssh to be killed', 3000)
  })

  it.each(['SIGHUP', 'SIGINT', 'SIGTERM'] as const)('closes the tunnel when %s interrupts the start', async signal => {
    // The start is still waiting for the port to forward.
    world = {...world, services: {...world.services, grafana: await mute()}, readyTimeoutMs: 30_000}
    const child = Bun.spawn([...runner, 'open', '--bg'], {env: env(), stdout: 'ignore', stderr: 'ignore'})
    await waitFor(async () => tagged().length === 1 && (await accepts(world.ports.grafana)), 'ssh to start')
    await Bun.sleep(300)

    child.kill(signal)
    await child.exited

    expect(child.signalCode).toBe(signal)
    await waitFor(() => tagged().length === 0, 'ssh to be closed')
  })
})
