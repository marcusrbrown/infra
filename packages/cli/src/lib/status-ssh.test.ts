import type {CertHostFlags} from './cert-hosts'
import type {KeygenFn} from './ssh-identity'
import type {StatusSpawn} from './status-ssh'

import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, spyOn} from 'bun:test'

import {CERT_HOSTS} from './cert-hosts'
import * as knownHosts from './known-hosts'
import {fetchStatusSections, hostForCommand, resolveStatusHost, resolveStatusHosts} from './status-ssh'
import {FAKE_ORIGIN, fakeSessionStore, fakeStore} from './vault/__fixtures__/fakes'
import {statusTokenPath, writeStatusToken} from './vault/status-token-file'

const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000
const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-test'
const CERTIFICATE = 'ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t'
const ENV = {
  VAULT_HOST: 'vault.example.test',
  PATH: '/usr/bin:/bin',
  HOME: '/home/op',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
}
const HOST = 'gateway.example.test'

let base: string
let home: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'status-ssh-'))
  home = join(base, 'home')
  mkdirSync(home)
})
afterEach(() => {
  rmSync(base, {recursive: true, force: true})
})

function writeToken(consumer = 'workstation'): void {
  writeStatusToken(
    statusTokenPath(home, consumer),
    {
      version: 1,
      consumer,
      origin: FAKE_ORIGIN,
      accessor: 'accessor-0001',
      token: 'hvs.status-token-for-tests-00000001',
      issuedAt: new Date(NOW.getTime() - 10 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
    },
    {replace: false},
  )
}

const keygen: KeygenFn = async path => {
  writeFileSync(path, 'PRIVATE\n', {mode: 0o600})
  writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`)
  return {ok: true}
}

interface Run {
  argv: string[]
  env: Record<string, string>
  signal: AbortSignal | undefined
  directoryExistedDuringCall: boolean
}

function spawnReturning(stdout: string, exitCode = 0, stderr = ''): {spawn: StatusSpawn; runs: Run[]} {
  const runs: Run[] = []
  const spawn: StatusSpawn = (argv, options) => {
    const keyIndex = argv.indexOf('-i')
    runs.push({
      argv,
      env: options.env,
      signal: options.signal,
      directoryExistedDuringCall: keyIndex !== -1 && existsSync(argv[keyIndex + 1] ?? ''),
    })
    const stream = (text: string): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text))
          controller.close()
        },
      })
    return {stdout: stream(stdout), stderr: stream(stderr), exited: Promise.resolve(exitCode)}
  }
  return {spawn, runs}
}

const GATEWAY_OUTPUT = [
  '@@infra-status-begin 1 gateway@@',
  '{"Name":"gateway","State":"running","Health":"healthy"}',
  '',
  '@@infra-status-end compose 0@@',
  'workspace-body',
  '',
  '@@infra-status-end workspace 0@@',
  '',
].join('\n')

const ON: CertHostFlags = {...CERT_HOSTS, gateway: true}

function deps(overrides: Record<string, unknown> = {}) {
  const store = fakeStore({'POST ssh/sign/status': {status: 200, body: {data: {signed_key: CERTIFICATE}}}})
  const session = fakeSessionStore()
  return {
    store,
    session,
    deps: {
      access: {
        flags: ON,
        env: ENV,
        root: base,
        keygen,
        client: {env: ENV, fetch: store.fetch, session: session.store, home, now: () => NOW},
      },
      ...overrides,
    },
  }
}

describe('fetchStatusSections', () => {
  it('leaves a host whose flag is off to its static path: no spawn, no store request', async () => {
    const t = deps({access: {flags: CERT_HOSTS, env: ENV, client: {env: ENV, home}}})
    const run = spawnReturning(GATEWAY_OUTPUT)
    expect(await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})).toEqual({kind: 'static'})
    expect(run.runs).toEqual([])
    expect(t.store.calls).toEqual([])
  })

  it('makes one SSH connection as infra-status with the status token only, and reads the sections', async () => {
    writeToken()
    const t = deps()
    const run = spawnReturning(GATEWAY_OUTPUT)
    const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})

    expect(run.runs).toHaveLength(1)
    const [call] = run.runs
    expect(call?.argv.at(-2)).toBe(`infra-status@${HOST}`)
    // The client sends a fixed word. The host ignores it (ForceCommand), so it carries no meaning.
    expect(call?.argv.at(-1)).toBe('status')
    expect(call?.argv).toContain('StrictHostKeyChecking=yes')
    expect(call?.argv).toContain('BatchMode=yes')
    expect(call?.argv).toContain('IdentityAgent=none')
    expect(call?.env).toEqual({PATH: '/usr/bin:/bin', HOME: '/home/op'})
    // Status token only: the sign request used it, and nothing asked for Touch ID or the operator role.
    expect(t.store.calls.map(entry => [entry.path, entry.token])).toEqual([
      ['ssh/sign/status', 'hvs.status-token-for-tests-00000001'],
    ])
    expect(t.session.calls).toEqual([])
    expect(result.kind).toBe('sections')
    if (result.kind !== 'sections') return
    expect([...result.sections.keys()]).toEqual(['compose', 'workspace'])
    expect(result.sections.get('compose')?.exitCode).toBe(0)
  })

  it("passes an abort signal that follows the caller's to the connection", async () => {
    writeToken()
    const t = deps()
    const run = spawnReturning(GATEWAY_OUTPUT)
    const controller = new AbortController()
    await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn, signal: controller.signal})
    // The connection's signal combines the caller's with the deadline: the caller aborting aborts it.
    expect(run.runs[0]?.signal?.aborted).toBe(false)
    controller.abort()
    expect(run.runs[0]?.signal?.aborted).toBe(true)
  })

  it('removes the key, certificate and directory after success and after failure', async () => {
    writeToken()
    for (const run of [spawnReturning(GATEWAY_OUTPUT), spawnReturning('', 255, 'Permission denied')]) {
      const t = deps()
      await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})
      expect(run.runs[0]?.directoryExistedDuringCall).toBe(true)
      expect(readdirSync(base)).toEqual(['home'])
    }
  })

  it('reports a certificate the host refuses as unknown with remediation, and never the host name', async () => {
    writeToken()
    const t = deps()
    const run = spawnReturning('', 255, `root@${HOST}: Permission denied (publickey).`)
    const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})
    expect(result).toMatchObject({kind: 'unavailable', reason: 'status-cert-refused'})
    if (result.kind !== 'unavailable') return
    expect(result.remediation).toContain('CA')
    expect(result.remediation).toContain('infra vault status')
    expect(result.remediation).not.toContain(HOST)
  })

  it('fails closed on output that is not the status script: a wrong host type, a cut-off script, plain text', async () => {
    writeToken()
    for (const output of [
      '@@infra-status-begin 1 umami@@\n@@infra-status-end compose 0@@\n',
      '@@infra-status-begin 1 gateway@@\npartial',
      'Welcome to Ubuntu\n',
      '',
    ]) {
      const t = deps()
      const run = spawnReturning(output)
      expect(await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})).toMatchObject({
        kind: 'unavailable',
        reason: 'status-unreadable',
      })
    }
  })

  it('treats a script that ran and failed (exit 1: sudo refused) as unreadable, not as a result', async () => {
    writeToken()
    const t = deps()
    const run = spawnReturning(GATEWAY_OUTPUT, 1)
    expect(await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})).toMatchObject({
      kind: 'unavailable',
      reason: 'status-unreadable',
    })
  })

  it('stops before any connection when there is no status token, and says how to get one', async () => {
    const t = deps()
    const run = spawnReturning(GATEWAY_OUTPUT)
    const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})
    expect(result).toMatchObject({kind: 'unavailable', reason: 'status-token-missing'})
    expect(result.kind === 'unavailable' && result.remediation).toContain('infra auth status-token issue')
    expect(run.runs).toEqual([])
    expect(t.store.calls).toEqual([])
  })

  it('maps a refused signing request and an unreachable store to their own reasons', async () => {
    writeToken()
    const refused = deps()
    refused.store.set('POST ssh/sign/status', {status: 403})
    expect(
      await fetchStatusSections('gateway', HOST, {...refused.deps, spawn: spawnReturning(GATEWAY_OUTPUT).spawn}),
    ).toMatchObject({kind: 'unavailable', reason: 'status-token-refused'})

    const down = deps()
    down.deps.access.client.fetch = async () => {
      throw new Error('connection refused')
    }
    expect(
      await fetchStatusSections('gateway', HOST, {...down.deps, spawn: spawnReturning(GATEWAY_OUTPUT).spawn}),
    ).toMatchObject({kind: 'unavailable', reason: 'store-unreachable'})
  })

  it('uses the static path in GitHub Actions even with the flag on', async () => {
    writeToken()
    const env = {...ENV, GITHUB_ACTIONS: 'true'}
    const t = deps({access: {flags: ON, env, root: base, keygen, client: {env, home}}})
    expect(
      await fetchStatusSections('gateway', HOST, {...t.deps, spawn: spawnReturning(GATEWAY_OUTPUT).spawn}),
    ).toEqual({kind: 'static'})
  })

  it('carries the status token expiry warning', async () => {
    writeStatusToken(
      statusTokenPath(home, 'workstation'),
      {
        version: 1,
        consumer: 'workstation',
        origin: FAKE_ORIGIN,
        accessor: 'accessor-0001',
        token: 'hvs.status-token-for-tests-00000001',
        issuedAt: new Date(NOW.getTime() - 80 * DAY).toISOString(),
        expiresAt: new Date(NOW.getTime() + 5 * DAY).toISOString(),
      },
      {replace: false},
    )
    const t = deps()
    const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn: spawnReturning(GATEWAY_OUTPUT).spawn})
    expect(result.kind === 'sections' && result.warning).toContain('status token')
  })
})

describe('fetchStatusSections: failures of the connection itself', () => {
  it('a spawn that throws is unavailable with remediation, and the key directory is still removed', async () => {
    writeToken()
    const t = deps()
    const spawn: StatusSpawn = () => {
      throw new Error('spawn ssh ENOENT')
    }
    const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn})
    expect(result).toMatchObject({kind: 'unavailable', reason: 'status-connection-failed'})
    expect(result.kind === 'unavailable' && result.remediation).toContain('ssh')
    expect(result.kind === 'unavailable' && result.remediation).not.toContain(HOST)
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('a stream that fails mid-read is unavailable, not a rejection', async () => {
    writeToken()
    const t = deps()
    const spawn: StatusSpawn = () => ({
      stdout: new ReadableStream({
        start(controller) {
          controller.error(new Error('stream broke'))
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
      exited: Promise.resolve(0),
    })
    expect(await fetchStatusSections('gateway', HOST, {...t.deps, spawn})).toMatchObject({
      kind: 'unavailable',
      reason: 'status-connection-failed',
    })
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('a stream that rejects while the child is still alive kills the child and aborts its signal', async () => {
    writeToken()
    const t = deps()
    let killed = 0
    let signal: AbortSignal | undefined
    const spawn: StatusSpawn = (_argv, options) => {
      signal = options.signal
      return {
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error('stream broke'))
          },
        }),
        stderr: new ReadableStream<Uint8Array>({start() {}}),
        // The child never exits on its own.
        exited: new Promise<number>(() => undefined),
        kill: () => {
          killed += 1
        },
      }
    }
    const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn})
    expect(result).toMatchObject({kind: 'unavailable', reason: 'status-connection-failed'})
    expect(killed).toBe(1)
    expect(signal?.aborted).toBe(true)
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('a hung connection is killed at the deadline and reports unavailable', async () => {
    writeToken()
    const t = deps()
    let aborted = false
    const spawn: StatusSpawn = (_argv, options) => {
      options.signal?.addEventListener('abort', () => {
        aborted = true
      })
      // Never answers and never closes its streams, whatever the signal: the deadline must not wait for it.
      return {
        stdout: new ReadableStream<Uint8Array>({start() {}}),
        stderr: new ReadableStream<Uint8Array>({start() {}}),
        exited: new Promise<number>(() => undefined),
      }
    }
    const started = Date.now()
    const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn, deadlineMs: 50})
    expect(Date.now() - started).toBeLessThan(2000)
    expect(result).toMatchObject({kind: 'unavailable', reason: 'status-timeout'})
    expect(aborted).toBe(true)
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('combines the deadline with the caller signal: the caller aborting ends the wait too', async () => {
    writeToken()
    const t = deps()
    const caller = new AbortController()
    const spawn: StatusSpawn = () => ({
      stdout: new ReadableStream<Uint8Array>({start() {}}),
      stderr: new ReadableStream<Uint8Array>({start() {}}),
      exited: new Promise<number>(() => undefined),
    })
    const pending = fetchStatusSections('gateway', HOST, {...t.deps, spawn, signal: caller.signal})
    setTimeout(() => caller.abort(), 20)
    expect(await pending).toMatchObject({kind: 'unavailable', reason: 'status-timeout'})
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('the default deadline is 20 seconds', async () => {
    const {STATUS_SSH_DEADLINE_MS} = await import('./status-ssh')
    expect(STATUS_SSH_DEADLINE_MS).toBe(20_000)
  })
})

/** A signing request that waits for `release()`, and a flag that says it has started. */
function slowSigning(t: ReturnType<typeof deps>) {
  let release = (): void => undefined
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const state = {started: false, release: (): void => release()}
  t.store.set('POST ssh/sign/status', async () => {
    state.started = true
    await gate
    return {status: 200, body: {data: {signed_key: CERTIFICATE}}}
  })
  return state
}
const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1)
    await new Promise(resolve => setTimeout(resolve, 5))
}
const hung = async <T>(pending: Promise<T>): Promise<T | 'hung'> =>
  Promise.race([pending, new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 1000))])

describe('fetchStatusSections: host pins', () => {
  it('a missing pin file is unavailable before anything is signed: no store request, no key, no connection', async () => {
    writeToken()
    const t = deps()
    const run = spawnReturning(GATEWAY_OUTPUT)
    const pins = spyOn(knownHosts, 'buildKnownHostsArgs').mockImplementation(() => {
      throw new Error('Pinned SSH known_hosts file not found')
    })
    try {
      const result = await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn})
      expect(result).toMatchObject({kind: 'unavailable', reason: 'status-access'})
      expect(result.kind === 'unavailable' && result.remediation).toContain('known_hosts')
      expect(t.store.calls).toEqual([])
      expect(readdirSync(base)).toEqual(['home'])
      expect(run.runs).toEqual([])
    } finally {
      pins.mockRestore()
    }
  })

  it('a host whose flag is off does not need the pin file here', async () => {
    const t = deps({access: {flags: CERT_HOSTS, env: ENV, client: {env: ENV, home}}})
    const pins = spyOn(knownHosts, 'buildKnownHostsArgs').mockImplementation(() => {
      throw new Error('Pinned SSH known_hosts file not found')
    })
    try {
      expect(await fetchStatusSections('gateway', HOST, {...t.deps, spawn: spawnReturning('').spawn})).toEqual({
        kind: 'static',
      })
    } finally {
      pins.mockRestore()
    }
  })
})

describe('fetchStatusSections: certificate preparation is bounded like the connection', () => {
  it('a caller abort during signing ends the call at once and leaves no key directory, even after signing finishes', async () => {
    writeToken()
    const t = deps()
    const signing = slowSigning(t)
    const run = spawnReturning(GATEWAY_OUTPUT)
    const caller = new AbortController()
    const pending = fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn, signal: caller.signal})
    try {
      await waitFor(() => signing.started)
      caller.abort()
      expect(await hung(pending)).toMatchObject({kind: 'unavailable', reason: 'status-timeout'})
      expect(readdirSync(base)).toEqual(['home'])
    } finally {
      signing.release()
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(readdirSync(base)).toEqual(['home'])
    expect(run.runs).toEqual([])
  })

  it('the deadline covers signing: a stalled signature ends the call and leaves no key directory', async () => {
    writeToken()
    const t = deps()
    const signing = slowSigning(t)
    const run = spawnReturning(GATEWAY_OUTPUT)
    try {
      expect(
        await hung(fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn, deadlineMs: 50})),
      ).toMatchObject({
        kind: 'unavailable',
        reason: 'status-timeout',
      })
      expect(readdirSync(base)).toEqual(['home'])
    } finally {
      signing.release()
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(readdirSync(base)).toEqual(['home'])
    expect(run.runs).toEqual([])
  })

  it('the deadline and the caller abort reach the key generator, which may stop its child', async () => {
    writeToken()
    let seen: AbortSignal | undefined
    const stalled: KeygenFn = async (_path, _comment, signal) => {
      seen = signal
      await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), {once: true}))
      return {ok: false}
    }
    const t = deps()
    t.deps.access.keygen = stalled
    const run = spawnReturning(GATEWAY_OUTPUT)
    expect(
      await hung(fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn, deadlineMs: 50})),
    ).toMatchObject({
      kind: 'unavailable',
      reason: 'status-timeout',
    })
    expect(seen?.aborted).toBe(true)
    expect(readdirSync(base)).toEqual(['home'])
    expect(t.store.calls).toEqual([])
  })

  it('an already-aborted caller signal does nothing: no store request, no key, no connection', async () => {
    writeToken()
    const t = deps()
    const run = spawnReturning(GATEWAY_OUTPUT)
    const caller = new AbortController()
    caller.abort()
    expect(
      await fetchStatusSections('gateway', HOST, {...t.deps, spawn: run.spawn, signal: caller.signal}),
    ).toMatchObject({
      kind: 'unavailable',
      reason: 'status-timeout',
    })
    expect(t.store.calls).toEqual([])
    expect(readdirSync(base)).toEqual(['home'])
    expect(run.runs).toEqual([])
  })
})

describe('resolveStatusHost', () => {
  const hostsRoute = {
    status: 200,
    body: {data: {data: {GATEWAY_HOST: 'gateway.hosts.example.test', UMAMI_DOMAIN: 'umami.hosts.example.test'}}},
  }

  it('an explicit env value wins and the store is never asked', async () => {
    writeToken()
    const t = deps()
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', 'env.example.test', t.deps.access)).toEqual({
      host: 'env.example.test',
    })
    expect(t.store.calls).toEqual([])
  })

  it('flag off: env only, so no value means no host and no store request', async () => {
    writeToken()
    const t = deps({access: {flags: CERT_HOSTS, env: ENV, client: {env: ENV, home}}})
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', undefined, t.deps.access)).toEqual({host: undefined})
    expect(t.store.calls).toEqual([])
  })

  it('flag on and no env value: the address comes from config/hosts through the status session', async () => {
    writeToken()
    const t = deps()
    t.store.set('GET kv/data/config/hosts', hostsRoute)
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', undefined, t.deps.access)).toEqual({
      host: 'gateway.hosts.example.test',
    })
    expect(t.store.calls.map(call => [call.method, call.path, call.token])).toEqual([
      ['GET', 'kv/data/config/hosts', 'hvs.status-token-for-tests-00000001'],
    ])
    expect(t.session.calls).toEqual([])
  })

  it('an empty env value counts as unset', async () => {
    writeToken()
    const t = deps()
    t.store.set('GET kv/data/config/hosts', hostsRoute)
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', '', t.deps.access)).toEqual({
      host: 'gateway.hosts.example.test',
    })
  })

  it('a name the store does not list is no host, with nothing guessed', async () => {
    writeToken()
    const t = deps()
    t.store.set('GET kv/data/config/hosts', hostsRoute)
    expect(await resolveStatusHost('gateway', 'VPN_HOST', undefined, t.deps.access)).toEqual({host: undefined})
  })

  it('no status token, a refused read and an unreachable store each say why, and never throw', async () => {
    const none = deps()
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', undefined, none.deps.access)).toMatchObject({
      host: undefined,
      message: expect.stringContaining('status token'),
    })
    writeToken()
    const refused = deps()
    refused.store.set('GET kv/data/config/hosts', {status: 403})
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', undefined, refused.deps.access)).toMatchObject({
      host: undefined,
      message: expect.stringContaining('config/hosts'),
    })
    const down = deps()
    down.deps.access.client.fetch = async () => {
      throw new Error('connection refused')
    }
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', undefined, down.deps.access)).toMatchObject({
      host: undefined,
      message: expect.stringContaining('config/hosts'),
    })
  })

  it('GitHub Actions: no lookup, the env is the only source', async () => {
    writeToken()
    const env = {...ENV, GITHUB_ACTIONS: 'true'}
    const t = deps({access: {flags: ON, env, client: {env, home}}})
    expect(await resolveStatusHost('gateway', 'GATEWAY_HOST', undefined, t.deps.access)).toEqual({host: undefined})
  })
})

describe('resolveStatusHosts', () => {
  it('serves several hosts from one session and one read, and an env value is never overwritten', async () => {
    writeToken()
    const t = deps()
    t.store.set('GET kv/data/config/hosts', {
      status: 200,
      body: {
        data: {
          data: {GATEWAY_HOST: 'g.example.test', UMAMI_DOMAIN: 'u.example.test', DASHBOARD_DOMAIN: 'd.example.test'},
        },
      },
    })
    const result = await resolveStatusHosts(
      [
        {app: 'gateway', envKey: 'GATEWAY_HOST', envValue: undefined},
        {app: 'umami', envKey: 'UMAMI_DOMAIN', envValue: 'env-wins.example.test'},
        {app: 'dashboard', envKey: 'DASHBOARD_DOMAIN', envValue: ''},
      ],
      {...t.deps.access, flags: {...CERT_HOSTS, gateway: true, umami: true, dashboard: true}},
    )
    expect(result).toEqual({
      gateway: {host: 'g.example.test'},
      umami: {host: 'env-wins.example.test'},
      dashboard: {host: 'd.example.test'},
    })
    expect(t.store.calls.filter(call => call.path === 'kv/data/config/hosts')).toHaveLength(1)
  })

  it('a config/hosts entry named like an internal field is just a value, never a failure', async () => {
    writeToken()
    const t = deps()
    t.store.set('GET kv/data/config/hosts', {
      status: 200,
      body: {data: {data: {failure: 'oops', ok: 'false', GATEWAY_HOST: 'g.example.test'}}},
    })
    const result = await resolveStatusHosts(
      [{app: 'gateway', envKey: 'GATEWAY_HOST', envValue: undefined}],
      t.deps.access,
    )
    expect(result).toEqual({gateway: {host: 'g.example.test'}})
  })

  it('a stalled store ends at the deadline with the timeout reason, for every host that needed it', async () => {
    writeToken()
    const t = deps()
    const stalled = (() => new Promise<Response>(() => undefined)) as unknown as typeof globalThis.fetch
    const access = {...t.deps.access, client: {...t.deps.access.client, fetch: stalled}}
    const started = Date.now()
    const result = await resolveStatusHosts(
      [
        {app: 'gateway', envKey: 'GATEWAY_HOST', envValue: undefined},
        {app: 'umami', envKey: 'UMAMI_DOMAIN', envValue: undefined},
      ],
      {...access, flags: {...CERT_HOSTS, gateway: true, umami: true}},
      100,
    )
    expect(Date.now() - started).toBeLessThan(1500)
    expect(result.gateway).toMatchObject({host: undefined, reason: 'hosts-timeout'})
    expect(result.umami).toMatchObject({host: undefined, reason: 'hosts-timeout'})
    expect(result.umami?.message).toContain('UMAMI_DOMAIN')
  })
})

describe('hostForCommand', () => {
  const hostsRoute = {
    status: 200,
    body: {
      data: {
        data: {
          GATEWAY_HOST: 'gateway.hosts.example.test',
          BROKER_DOMAIN: 'broker.hosts.example.test',
          DASHBOARD_DOMAIN: 'dashboard.hosts.example.test',
        },
      },
    },
  }
  const gateway = {app: 'gateway', label: 'Gateway', storeKey: 'GATEWAY_HOST', envKeys: ['GATEWAY_HOST']} as const
  const broker = {
    app: 'broker',
    label: 'Broker',
    storeKey: 'BROKER_DOMAIN',
    envKeys: ['BROKER_HOST', 'BROKER_DOMAIN'],
  } as const

  it('uses the env value when there is one, with no store request', async () => {
    writeToken()
    const t = deps()
    expect(await hostForCommand({...gateway, env: {GATEWAY_HOST: 'env.example.test'}, access: t.deps.access})).toEqual({
      ok: true,
      host: 'env.example.test',
    })
    expect(t.store.calls).toEqual([])
  })

  it('takes the host from the store through the status token when the env has none', async () => {
    writeToken()
    const t = deps()
    t.store.set('GET kv/data/config/hosts', hostsRoute)
    expect(await hostForCommand({...gateway, env: {}, access: t.deps.access})).toEqual({
      ok: true,
      host: 'gateway.hosts.example.test',
    })
  })

  it('broker: both env names unset resolves BROKER_DOMAIN, the field config/hosts really holds', async () => {
    writeToken()
    const t = deps({access: {flags: {...ON, broker: true}, env: ENV, client: {env: ENV, home}}})
    t.deps.access.client.fetch = t.store.fetch
    t.deps.access.client.session = t.session.store
    t.deps.access.client.now = () => NOW
    t.store.set('GET kv/data/config/hosts', hostsRoute)
    expect(await hostForCommand({...broker, env: {}, access: t.deps.access})).toEqual({
      ok: true,
      host: 'broker.hosts.example.test',
    })
    // The env still wins, and BROKER_DOMAIN is accepted as the env fallback for BROKER_HOST.
    expect(
      await hostForCommand({...broker, env: {BROKER_DOMAIN: 'env-domain.example.test'}, access: t.deps.access}),
    ).toEqual({
      ok: true,
      host: 'env-domain.example.test',
    })
    expect(
      await hostForCommand({
        ...broker,
        env: {BROKER_HOST: 'a.example.test', BROKER_DOMAIN: 'b.example.test'},
        access: t.deps.access,
      }),
    ).toEqual({
      ok: true,
      host: 'a.example.test',
    })
  })

  it('an explicit --key reads the environment only: unset means no host and no store request', async () => {
    writeToken()
    const t = deps()
    t.store.set('GET kv/data/config/hosts', hostsRoute)
    const result = await hostForCommand({
      ...gateway,
      key: 'DASHBOARD_HOST',
      env: {GATEWAY_HOST: 'ignored.example.test'},
      access: t.deps.access,
    })
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('DASHBOARD_HOST')
    expect(t.store.calls).toEqual([])
    expect(
      await hostForCommand({...gateway, key: 'MY_HOST', env: {MY_HOST: 'mine.example.test'}, access: t.deps.access}),
    ).toEqual({ok: true, host: 'mine.example.test'})
    // An empty value counts as unset, and still never reaches the store.
    expect((await hostForCommand({...gateway, key: 'MY_HOST', env: {MY_HOST: ''}, access: t.deps.access})).ok).toBe(
      false,
    )
    expect(t.store.calls).toEqual([])
  })

  it('says what is missing and why, in one message, when neither has it', async () => {
    const t = deps()
    const result = await hostForCommand({...gateway, env: {}, access: t.deps.access})
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('Gateway host not set')
    expect(message).toContain('GATEWAY_HOST')
    expect(message).toContain('status token')
  })
})
