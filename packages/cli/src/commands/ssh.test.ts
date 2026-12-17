import type {FetchFn} from '../lib/vault/client'
import type {SshSpawnFn} from './ssh'

import {afterEach, describe, expect, it, spyOn} from 'bun:test'

import {certFixture, STORE_VPN_ADDRESS} from '../lib/__fixtures__/cert-access'
import {createSessionStore} from '../lib/auth/session-store'
import {CERT_APPS} from '../lib/cert-hosts'
import * as knownHosts from '../lib/known-hosts'
import {fakeTouchIdHelper, refusal} from '../lib/vault/__fixtures__/fakes'
import {fakeKv} from '../lib/vault/__fixtures__/kv'
import {runSsh} from './ssh'

/**
 * `infra ssh <app> -- <command...>`. Nothing here opens a socket, a prompt or ssh: the store, the key generator and the
 * spawner are doubles. The certificate fixture serves the signing route; a KV double serves the host records and the seal
 * status the way the real store does.
 */

const HOSTS = {
  GATEWAY_HOST: 'gateway.hosts.example.test',
  UMAMI_DOMAIN: 'umami.hosts.example.test',
  DASHBOARD_DOMAIN: 'dashboard.hosts.example.test',
  TRACES_HOST: 'traces.hosts.example.test',
  CLIPROXY_DOMAIN: 'cliproxy.hosts.example.test',
  BROKER_HOST: 'broker.hosts.example.test',
}

/** The fixture's access deps with one fetch: signing from the fixture's store, everything else from a KV double. */
function setup(
  app: Parameters<typeof certFixture>[0],
  options: Parameters<typeof certFixture>[1] = {},
  helper: Parameters<typeof fakeTouchIdHelper>[0] = {},
) {
  const fixture = certFixture(app, options)
  // The real session store over a fake Touch ID helper: one process asks once, and `touch.releases` counts the prompts.
  const touch = fakeTouchIdHelper(helper)
  const session = createSessionStore(touch.helper)
  const kv = fakeKv({records: {'config/hosts': HOSTS, 'vpn/address': {VPN_HOST: STORE_VPN_ADDRESS}}})
  const fetch: FetchFn = (url, init) =>
    new URL(String(url)).pathname.includes('/ssh/sign/') ? fixture.store.fetch(url, init) : kv.fetch(url, init)
  const access = {...fixture.access, client: {...fixture.access.client, fetch, session}}
  return {fixture, kv, access, touch}
}

interface Seen {
  argv: string[]
  env: Record<string, string>
  stdin: string
  stdout: string
  stderr: string
}

function spawner(exitCode = 0, stderr = ''): {spawn: SshSpawnFn; calls: Seen[]} {
  const calls: Seen[] = []
  const spawn: SshSpawnFn = (argv, opts) => {
    calls.push({argv, env: opts.env, stdin: opts.stdin, stdout: opts.stdout, stderr: opts.stderr})
    return {
      exited: Promise.resolve(exitCode),
      stderr:
        opts.stderr === 'pipe'
          ? new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(stderr))
                controller.close()
              },
            })
          : undefined,
    }
  }
  return {spawn, calls}
}

const never: SshSpawnFn = () => {
  throw new Error('nothing may be spawned')
}

afterEach(() => {
  delete process.env.GITHUB_ACTIONS
})

describe('infra ssh: what it runs', () => {
  it('connects with the operator certificate as root, pins the host, and passes the command through after the host', async () => {
    const {fixture, access} = setup('traces')
    try {
      const {spawn, calls} = spawner()
      const errors: string[] = []
      const code = await runSsh('traces', ['systemctl', 'is-active', 'docker'], {
        access,
        spawn,
        isTty: false,
        printErr: m => errors.push(m),
      })
      expect(code).toBe(0)
      expect(errors).toEqual([])
      expect(calls).toHaveLength(1)
      const argv = calls[0]?.argv ?? []
      const at = argv.indexOf('root@traces.hosts.example.test')
      expect(at).toBeGreaterThan(-1)
      // The command is the argv after the destination, and nothing else follows it.
      expect(argv.slice(at + 1)).toEqual(['systemctl', 'is-active', 'docker'])
      expect(argv[0]).toBe('ssh')
      expect(argv).toContain('StrictHostKeyChecking=yes')
      expect(argv).toContain('BatchMode=yes')
      expect(argv).toContain('GlobalKnownHostsFile=/dev/null')
      expect(argv.some(arg => arg.startsWith('UserKnownHostsFile='))).toBe(true)
      expect(argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
      expect(argv).toContain('IdentityAgent=none')
      expect(argv).toContain('IdentitiesOnly=yes')
      expect(argv).not.toContain('-t')
      expect(calls[0]?.env.SSH_AUTH_SOCK).toBeUndefined()
      expect([calls[0]?.stdin, calls[0]?.stdout, calls[0]?.stderr]).toEqual(['inherit', 'inherit', 'inherit'])
    } finally {
      fixture.dispose()
    }
  })

  it('allocates a terminal only when stdin is one', async () => {
    const {fixture, access} = setup('traces')
    try {
      const withTty = spawner()
      await runSsh('traces', ['ls'], {access, spawn: withTty.spawn, isTty: true, printErr: () => {}})
      expect(withTty.calls[0]?.argv).toContain('-t')
      const without = spawner()
      await runSsh('traces', ['ls'], {access, spawn: without.spawn, isTty: false, printErr: () => {}})
      expect(without.calls[0]?.argv).not.toContain('-t')
    } finally {
      fixture.dispose()
    }
  })

  it('a command that starts with a dash is still the remote command: `--` ends the options right before the destination', async () => {
    const {fixture, access} = setup('gateway')
    try {
      const {spawn, calls} = spawner()
      await runSsh('gateway', ['-oProxyCommand=x', 'id'], {access, spawn, isTty: false, printErr: () => {}})
      const argv = calls[0]?.argv ?? []
      const at = argv.indexOf('root@gateway.hosts.example.test')
      expect(argv[at - 1]).toBe('--')
      expect(argv.slice(at + 1)).toEqual(['-oProxyCommand=x', 'id'])
      // Only one `--`: none of ours sits among the options.
      expect(argv.filter(arg => arg === '--')).toHaveLength(1)
    } finally {
      fixture.dispose()
    }
  })

  // OpenSSH keeps parsing options after the destination, so without `--` a remote command that starts with `-` is read as a
  // local option. `ssh -G` parses the whole command line and prints the resulting config without connecting.
  const hasSsh = Bun.which('ssh') !== null
  it.skipIf(!hasSsh)(
    'real OpenSSH parsing: a remote command that looks like an option is not taken as one',
    async () => {
      const {fixture, access} = setup('gateway')
      try {
        const {spawn, calls} = spawner()
        await runSsh('gateway', ['-oLogLevel=DEBUG3', '-oUser=mallory', 'id'], {
          access,
          spawn,
          isTty: false,
          printErr: () => {},
        })
        const argv = calls[0]?.argv ?? []
        const parsed = Bun.spawnSync([argv[0] ?? 'ssh', '-G', ...argv.slice(1)], {
          env: {PATH: process.env.PATH ?? '/usr/bin:/bin'},
        })
        expect(parsed.exitCode, new TextDecoder().decode(parsed.stderr)).toBe(0)
        const config = new TextDecoder().decode(parsed.stdout)
        expect(config).toContain('hostname gateway.hosts.example.test')
        expect(config).toContain('user root')
        expect(config).not.toMatch(/^loglevel debug3$/im)
        expect(config).not.toMatch(/^user mallory$/im)
      } finally {
        fixture.dispose()
      }
    },
  )

  it.skipIf(!hasSsh)('the same check, without `--`, would have failed (the test can tell)', () => {
    const parsed = Bun.spawnSync(
      ['ssh', '-G', '-F', '/dev/null', 'root@gateway.hosts.example.test', '-oLogLevel=DEBUG3', 'id'],
      {
        env: {PATH: process.env.PATH ?? '/usr/bin:/bin'},
      },
    )
    expect(new TextDecoder().decode(parsed.stdout)).toMatch(/^loglevel debug3$/im)
  })
})

describe('infra ssh: the host comes from the store, and the user from the app', () => {
  const cases: [Parameters<typeof certFixture>[0] & string, string][] = [
    ['gateway', 'root@gateway.hosts.example.test'],
    ['umami', 'root@umami.hosts.example.test'],
    ['dashboard', 'root@dashboard.hosts.example.test'],
    ['cliproxy', 'root@cliproxy.hosts.example.test'],
    ['broker', 'root@broker.hosts.example.test'],
    ['traces', 'root@traces.hosts.example.test'],
    ['vpn', `ubuntu@${STORE_VPN_ADDRESS}`],
    ['vault', 'root@vault.fro.bot'],
  ]
  it.each(cases)('%s → %s, with one signing request and one Touch ID', async (app, destination) => {
    const {fixture, access, kv, touch} = setup(app)
    try {
      const {spawn, calls} = spawner()
      const code = await runSsh(app, ['true'], {access, spawn, isTty: false, printErr: () => {}})
      expect(code).toBe(0)
      expect(calls[0]?.argv).toContain(destination)
      expect(fixture.store.calls.map(call => call.path)).toEqual(['ssh/sign/operator'])
      // One session serves the lookup and the certificate: the prompt is asked once, and names the command.
      expect(touch.releases).toHaveLength(1)
      expect(touch.releases[0]).toContain(`ssh ${app}`)
      // Only the host's own record is read; the vault's name is public and is not read at all.
      expect(kv.reads).toEqual(app === 'vault' ? [] : app === 'vpn' ? ['vpn/address'] : ['config/hosts'])
    } finally {
      fixture.dispose()
    }
  })

  it('does not take the host from the shell: a GATEWAY_HOST in the environment is ignored', async () => {
    const {fixture, access} = setup('gateway', {env: {GATEWAY_HOST: 'evil.example.test'}})
    try {
      const {spawn, calls} = spawner()
      await runSsh('gateway', ['true'], {access, spawn, isTty: false, printErr: () => {}})
      expect(calls[0]?.argv).toContain('root@gateway.hosts.example.test')
      expect(calls[0]?.argv.join(' ')).not.toContain('evil.example.test')
    } finally {
      fixture.dispose()
    }
  })

  it('refuses a stored host that could be an ssh option, before anything is signed', async () => {
    const {fixture, access} = setup('traces')
    try {
      const hostile = fakeKv({records: {'config/hosts': {TRACES_HOST: '-oProxyCommand=touch /tmp/x'}}})
      const errors: string[] = []
      const code = await runSsh('traces', ['true'], {
        access: {...access, client: {...access.client, fetch: hostile.fetch}},
        spawn: never,
        printErr: m => errors.push(m),
      })
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('not a valid hostname')
      expect(errors.join('\n')).not.toContain('ProxyCommand')
    } finally {
      fixture.dispose()
    }
  })

  it('stops, naming the record, when the store has no host for the app', async () => {
    const {fixture, access} = setup('traces')
    try {
      const empty = fakeKv({records: {'config/hosts': {GATEWAY_HOST: 'gateway.hosts.example.test'}}})
      const errors: string[] = []
      const code = await runSsh('traces', ['true'], {
        access: {...access, client: {...access.client, fetch: empty.fetch}},
        spawn: never,
        printErr: m => errors.push(m),
      })
      expect(code).toBe(1)
      expect(errors.join('\n')).toMatch(/TRACES_HOST|config\/hosts/)
    } finally {
      fixture.dispose()
    }
  })
})

describe('infra ssh: refusals, before anything is sent', () => {
  it('refuses an unknown app and lists the ones it takes', async () => {
    const errors: string[] = []
    expect(await runSsh('keeweb', ['ls'], {spawn: never, printErr: m => errors.push(m)})).toBe(1)
    expect(errors.join('\n')).toContain(CERT_APPS.join(', '))
  })

  it.each([[[]], [['']], [['   ']], [['', ' ', '\t']]])(
    'refuses an empty command %j without reading the store, signing or spawning',
    async remote => {
      const {fixture, access, kv, touch} = setup('traces')
      try {
        const errors: string[] = []
        expect(await runSsh('traces', remote, {access, spawn: never, printErr: m => errors.push(m)})).toBe(1)
        expect(errors.join('\n')).toContain('infra ssh traces -- <command...>')
        expect(fixture.store.calls).toEqual([])
        expect(kv.reads).toEqual([])
        expect(touch.releases).toEqual([])
      } finally {
        fixture.dispose()
      }
    },
  )

  it('flag off: no store request, no prompt, no spawn, and no fallback to the agent', async () => {
    const {fixture, access, kv, touch} = setup('traces', {flagOff: true})
    try {
      const errors: string[] = []
      const code = await runSsh('traces', ['ls'], {access, spawn: never, printErr: m => errors.push(m)})
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('certificate flag is off')
      expect(fixture.store.calls).toEqual([])
      expect(touch.releases).toEqual([])
      expect(kv.reads).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('under GitHub Actions: no store request and no spawn', async () => {
    const {fixture, access, kv} = setup('traces', {env: {GITHUB_ACTIONS: 'true'}})
    try {
      const errors: string[] = []
      const code = await runSsh('traces', ['ls'], {access, spawn: never, printErr: m => errors.push(m)})
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('GitHub Actions')
      expect(fixture.store.calls).toEqual([])
      expect(kv.reads).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('missing host pins: nothing is read, signed or spawned, and no key is left', async () => {
    const {fixture, access, kv, touch} = setup('traces')
    const pins = spyOn(knownHosts, 'buildKnownHostsArgs').mockImplementation(() => {
      throw new Error('Pinned SSH known_hosts file not found')
    })
    try {
      await expect(runSsh('traces', ['ls'], {access, spawn: never, printErr: () => {}})).rejects.toThrow('known_hosts')
      expect(touch.releases).toEqual([])
      expect(fixture.store.calls).toEqual([])
      expect(kv.reads).toEqual([])
      expect(fixture.leftovers()).toEqual([])
    } finally {
      pins.mockRestore()
      fixture.dispose()
    }
  })

  it('a refused session: the login guidance is printed, nothing is spawned, and no key is left', async () => {
    const {fixture, access} = setup('traces', {}, {releases: [refusal('no-session', 'There is no operator session.')]})
    try {
      const errors: string[] = []
      const code = await runSsh('traces', ['ls'], {access, spawn: never, printErr: m => errors.push(m)})
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('There is no operator session.')
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('a refused Touch ID is a refusal, not a connection', async () => {
    const {fixture, access} = setup('traces', {}, {releases: [refusal('cancelled')]})
    try {
      const code = await runSsh('traces', ['ls'], {access, spawn: never, printErr: () => {}})
      expect(code).toBe(1)
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('a store that refuses to sign: nothing is spawned and no key is left', async () => {
    const {fixture, access} = setup('traces')
    try {
      fixture.store.set('POST ssh/sign/operator', {status: 403, body: {errors: ['permission denied']}})
      const errors: string[] = []
      const code = await runSsh('traces', ['ls'], {access, spawn: never, printErr: m => errors.push(m)})
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('refused to sign')
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })
})

describe('infra ssh: the remote command decides the exit code, and the key never outlives it', () => {
  it.each([0, 1, 2, 127, 255])('exits with the remote code %i', async exitCode => {
    const {fixture, access} = setup('traces')
    try {
      const {spawn} = spawner(exitCode)
      expect(await runSsh('traces', ['x'], {access, spawn, isTty: false, printErr: () => {}})).toBe(exitCode)
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('removes the key and certificate while the command runs and after it ends', async () => {
    const {fixture, access} = setup('traces')
    try {
      let during: string[] = []
      const spawn: SshSpawnFn = () => {
        during = fixture.leftovers()
        return {exited: Promise.resolve(0)}
      }
      await runSsh('traces', ['x'], {access, spawn, isTty: false, printErr: () => {}})
      expect(during).toHaveLength(1)
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('removes the key and certificate when spawning fails', async () => {
    const {fixture, access} = setup('traces')
    try {
      const spawn: SshSpawnFn = () => {
        throw new Error('ssh not found')
      }
      await expect(runSsh('traces', ['x'], {access, spawn, isTty: false, printErr: () => {}})).rejects.toThrow(
        'ssh not found',
      )
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('removes the key and certificate when the connection ends abnormally (ssh exit 255)', async () => {
    const {fixture, access} = setup('traces')
    try {
      const {spawn} = spawner(255)
      expect(await runSsh('traces', ['x'], {access, spawn, isTty: false, printErr: () => {}})).toBe(255)
      expect(fixture.leftovers()).toEqual([])
    } finally {
      fixture.dispose()
    }
  })

  it('the VPN address never reaches the terminal through ssh’s own stderr', async () => {
    const {fixture, access} = setup('vpn')
    try {
      const {spawn, calls} = spawner(255, `ssh: connect to host ${STORE_VPN_ADDRESS} port 22: Connection refused\n`)
      const errors: string[] = []
      const code = await runSsh('vpn', ['x'], {access, spawn, isTty: false, printErr: m => errors.push(m)})
      expect(code).toBe(255)
      expect(calls[0]?.stderr).toBe('pipe')
      expect(errors.join('\n')).toContain('Connection refused')
      expect(errors.join('\n')).not.toContain(STORE_VPN_ADDRESS)
    } finally {
      fixture.dispose()
    }
  })
})

async function parse(...args: string[]): Promise<string[]> {
  const {goke} = await import('goke')
  const {registerSsh} = await import('./ssh')
  const cli = goke('infra')
  registerSsh(cli)
  const errors: string[] = []
  const original = console.error
  console.error = (message: unknown) => {
    errors.push(String(message))
  }
  process.env.GITHUB_ACTIONS = 'true'
  const exitCode = process.exitCode
  try {
    cli.parse(['bun', 'infra', ...args], {run: false})
    await cli.runMatchedCommand()
  } finally {
    console.error = original
    // Bun keeps a code set to `undefined`, so put back a number: the action's exit code is not this test's.
    process.exitCode = exitCode ?? 0
  }
  return errors
}

describe('infra ssh: the command line', () => {
  it('takes the command after `--`, dashes and all', async () => {
    // Under GitHub Actions the run refuses after the arguments are checked: reaching that refusal means the command parsed.
    expect((await parse('ssh', 'traces', '--', 'ls', '-la')).join('\n')).toContain('GitHub Actions')
  })

  it('takes a command given without `--`', async () => {
    expect((await parse('ssh', 'traces', 'ls')).join('\n')).toContain('GitHub Actions')
  })

  it('says where the command goes when there is none', async () => {
    expect((await parse('ssh', 'traces')).join('\n')).toContain('infra ssh traces -- <command...>')
  })
})

/** A stderr stream of `text`, in 64 KiB chunks, that counts what was pulled out of it. */
function chunked(text: string): {stream: ReadableStream<Uint8Array>; pulled: () => number} {
  const bytes = new TextEncoder().encode(text)
  let at = 0
  return {
    stream: new ReadableStream({
      pull(controller) {
        if (at >= bytes.length) {
          controller.close()
          return
        }
        controller.enqueue(bytes.slice(at, at + 65_536))
        at += 65_536
      },
    }),
    pulled: () => Math.min(at, bytes.length),
  }
}

async function runWith(stderr: string) {
  const {fixture, access} = setup('vpn')
  try {
    const source = chunked(stderr)
    const spawn: SshSpawnFn = () => ({exited: Promise.resolve(255), stderr: source.stream})
    const errors: string[] = []
    const code = await runSsh('vpn', ['x'], {access, spawn, isTty: false, printErr: m => errors.push(m)})
    return {
      code,
      errors,
      text: errors.join('\n'),
      pulled: source.pulled(),
      total: new TextEncoder().encode(stderr).length,
    }
  } finally {
    fixture.dispose()
  }
}

describe('infra ssh: the VPN stderr buffer is capped', () => {
  const MIB = 1024 * 1024
  const LINE = 'debug1: filler line that is not interesting to anyone\n'

  it('keeps at most 1 MiB, says what it dropped, and never prints the address from either side of the cut', async () => {
    const head = `ssh: connect to host ${STORE_VPN_ADDRESS} port 22: Connection refused\n`
    const filler = LINE.repeat(Math.ceil((3 * MIB) / LINE.length))
    const tail = `ssh: last attempt to ${STORE_VPN_ADDRESS} failed\n`
    const result = await runWith(head + filler + tail)

    expect(result.code).toBe(255)
    expect(result.text).toContain('Connection refused')
    expect(result.text).not.toContain(STORE_VPN_ADDRESS)
    expect(result.text).not.toContain('last attempt')
    expect(result.text).toMatch(/stderr is capped at 1 MiB; the rest was dropped/)
    // The kept text and the one-line notice, and nothing near the 3 MiB that came in.
    expect(new TextEncoder().encode(result.text).length).toBeLessThanOrEqual(MIB + 200)
    // The rest is still read to the end, so ssh never blocks on a full pipe.
    expect(result.pulled).toBe(result.total)
  })

  it('drops a line the cap cuts in two, so no fragment of an address survives', async () => {
    // One line that straddles the cap: its first half ends in a partial address.
    const prefix = LINE.repeat(Math.floor((MIB - 40) / LINE.length))
    const straddle = `ssh: connect to host ${STORE_VPN_ADDRESS} port 22: Connection refused\n`
    const result = await runWith(prefix + straddle + LINE.repeat(100))
    expect(result.text).not.toContain('203.0.')
    expect(result.text).not.toContain('203.0.113')
    expect(result.text).toMatch(/the rest was dropped/)
  })

  it('output under the cap is unchanged, with no notice', async () => {
    const result = await runWith(`ssh: connect to host ${STORE_VPN_ADDRESS} port 22: Connection refused\n`)
    expect(result.text).toContain('Connection refused')
    expect(result.text).not.toContain(STORE_VPN_ADDRESS)
    expect(result.text).not.toContain('dropped')
  })

  it('names the cap in the help text, and says the VPN stderr is shown at exit, redacted', async () => {
    const {goke} = await import('goke')
    const {registerSsh} = await import('./ssh')
    const cli = goke('infra')
    registerSsh(cli)
    const help = cli.commands.find(command => command.name === 'ssh')?.description ?? ''
    expect(help).toContain('VPN')
    expect(help).toContain('1 MiB')
    expect(help).toContain('at exit')
  })
})
