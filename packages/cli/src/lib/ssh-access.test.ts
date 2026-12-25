import type {CertHostFlags} from './cert-hosts'
import type {KeygenFn} from './ssh-identity'
import {Buffer} from 'node:buffer'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {CERT_HOSTS} from './cert-hosts'
import {buildIdentityArgs, openSshAccess} from './ssh-identity'
import {FAKE_ORIGIN, fakeSessionStore, fakeStore, forbiddenFetch, refusal} from './vault/__fixtures__/fakes'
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

let base: string
let home: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ssh-access-'))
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

/** Writes the key pair the way `ssh-keygen -f <path>` does, and records the call. */
function fakeKeygen(): {keygen: KeygenFn; calls: {path: string; comment: string}[]} {
  const calls: {path: string; comment: string}[] = []
  return {
    calls,
    keygen: async (path, comment) => {
      calls.push({path, comment})
      writeFileSync(path, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n', {
        mode: 0o600,
      })
      writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`)
      return {ok: true}
    },
  }
}

const ON: CertHostFlags = {...CERT_HOSTS, gateway: true, vpn: true, traces: true}

function deps(overrides: Record<string, unknown> = {}) {
  const store = fakeStore({
    'POST ssh/sign/status': {status: 200, body: {data: {signed_key: CERTIFICATE}}},
    'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: CERTIFICATE}}},
  })
  const session = fakeSessionStore()
  const keygen = fakeKeygen()
  return {
    store,
    session,
    keygen,
    deps: {
      flags: ON,
      env: ENV,
      root: base,
      keygen: keygen.keygen,
      client: {env: ENV, fetch: store.fetch, session: session.store, home, now: () => NOW},
      ...overrides,
    },
  }
}

describe('openSshAccess: a host whose flag is off', () => {
  it('keeps the static-key path exactly: the same arguments, the login user and the agent', async () => {
    const t = deps()
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nstatic\n-----END OPENSSH PRIVATE KEY-----\n'
    const outcome = await openSshAccess({app: 'umami', tier: 'status', command: 'umami status', staticKey: key}, t.deps)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const reference = buildIdentityArgs(key)
    try {
      expect(outcome.access.mode).toBe('static')
      expect(outcome.access.user).toBe('root')
      expect(outcome.access.args.map((arg, index) => (index === 1 ? 'KEY' : arg))).toEqual([
        '-i',
        'KEY',
        '-o',
        'IdentitiesOnly=yes',
      ])
      expect(outcome.access.args).toHaveLength(reference.args.length)
      expect(outcome.access.env).toEqual({PATH: '/usr/bin:/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/agent.sock'})
    } finally {
      reference.cleanup()
      outcome.access.cleanup()
    }
  })

  it('uses ubuntu on the VPN box even with its flag off, with no key args when none is set', async () => {
    const t = deps({flags: CERT_HOSTS})
    const outcome = await openSshAccess({app: 'vpn', tier: 'status', command: 'vpn status'}, t.deps)
    expect(outcome.ok && outcome.access.user).toBe('ubuntu')
    expect(outcome.ok && outcome.access.args).toEqual([])
  })

  it('makes no helper call, no store request and no key', async () => {
    const forbidden = forbiddenFetch()
    const t = deps({
      flags: CERT_HOSTS,
      client: {env: ENV, fetch: forbidden.fetch, session: fakeSessionStore().store, home},
    })
    await openSshAccess({app: 'gateway', tier: 'operator', command: 'gateway logs'}, t.deps)
    expect(forbidden.calls()).toBe(0)
    expect(t.keygen.calls).toEqual([])
    expect(t.session.calls).toEqual([])
  })
})

describe('openSshAccess: a host whose flag is on, status tier', () => {
  it('signs a fresh key with the status role and connects as infra-status, with no prompt', async () => {
    writeToken()
    const t = deps()
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const {access} = outcome
    try {
      expect(access.mode).toBe('certificate')
      expect(access.user).toBe('infra-status')
      expect(t.session.calls).toEqual([])
      expect(t.store.calls.map(call => call.path)).toEqual(['ssh/sign/status'])
      expect(t.store.calls[0]?.body).toEqual({public_key: PUBLIC_KEY})
      expect(t.store.calls[0]?.token).toBe('hvs.status-token-for-tests-00000001')
      expect(t.keygen.calls).toHaveLength(1)
      expect(t.keygen.calls[0]?.comment).toBe('infra-status')
    } finally {
      access.cleanup()
    }
  })

  it('hands ssh the key, the certificate and nothing else: no agent, no default identity', async () => {
    writeToken()
    const t = deps()
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    const {access} = outcome
    try {
      const [noConfig, devNull, flag, keyPath, o1, certOption, o2, only, o3, agent] = access.args
      // The user's ssh config is never read: only the issued key and certificate can be offered.
      expect([noConfig, devNull]).toEqual(['-F', '/dev/null'])
      expect([flag, o1, o2, only, o3, agent]).toEqual([
        '-i',
        '-o',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'IdentityAgent=none',
      ])
      expect(certOption).toBe(`CertificateFile=${access.directory}/id-cert.pub`)
      expect(keyPath).toBe(`${access.directory}/id`)
      expect(readFileSync(`${access.directory}/id-cert.pub`, 'utf-8')).toBe(`${CERTIFICATE}\n`)
      // A status connection never inherits the agent's keys.
      expect(access.env).toEqual({PATH: '/usr/bin:/bin', HOME: '/home/op'})
    } finally {
      access.cleanup()
    }
  })

  it('keeps the key and certificate in a 0700 directory under /tmp, mode 0600', async () => {
    writeToken()
    const t = deps({root: undefined})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    const {access} = outcome
    try {
      const directory = access.directory ?? ''
      expect(directory.startsWith('/tmp/infra-ssh-')).toBe(true)
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      expect(statSync(`${directory}/id`).mode & 0o777).toBe(0o600)
      expect(statSync(`${directory}/id-cert.pub`).mode & 0o777).toBe(0o600)
    } finally {
      access.cleanup()
    }
  })

  it('never reads a static key: a key in the environment is ignored', async () => {
    writeToken()
    const t = deps()
    const outcome = await openSshAccess(
      {app: 'gateway', tier: 'status', command: 'gateway status', staticKey: 'STATIC-KEY-BYTES'},
      t.deps,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(outcome.access.args.join(' ')).not.toContain('infra-ssh-key-')
      expect(outcome.access.mode).toBe('certificate')
    } finally {
      outcome.access.cleanup()
    }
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
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(outcome.access.warning).toContain('status token')
    } finally {
      outcome.access.cleanup()
    }
  })
})

describe('openSshAccess: a host whose flag is on, operator tier', () => {
  it('asks the helper, names the command and target in the prompt, and signs with the operator role', async () => {
    const t = deps()
    const outcome = await openSshAccess(
      {app: 'gateway', tier: 'operator', command: 'gateway logs', target: 'gateway'},
      t.deps,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(t.session.calls).toEqual(['release'])
      expect(t.session.reasons).toEqual(['gateway logs on gateway'])
      expect(t.store.calls.map(call => call.path)).toEqual(['ssh/sign/operator'])
      expect(outcome.access.user).toBe('root')
      expect(outcome.access.mode).toBe('certificate')
      expect(t.keygen.calls[0]?.comment).toBe('infra-operator')
    } finally {
      outcome.access.cleanup()
    }
  })

  it('logs in as ubuntu on the VPN box', async () => {
    const t = deps()
    const outcome = await openSshAccess({app: 'vpn', tier: 'operator', command: 'vpn logs'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(outcome.access.user).toBe('ubuntu')
    } finally {
      outcome.access.cleanup()
    }
  })

  it('does not keep the agent: the operator certificate is not offered beside agent keys', async () => {
    const t = deps()
    const outcome = await openSshAccess({app: 'gateway', tier: 'operator', command: 'gateway logs'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(outcome.access.env.SSH_AUTH_SOCK).toBeUndefined()
      expect(outcome.access.args).toContain('IdentityAgent=none')
    } finally {
      outcome.access.cleanup()
    }
  })
})

describe('openSshAccess: failures leave nothing behind and say what to do', () => {
  it('a status command with no status token stops before any key or request', async () => {
    const t = deps()
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'no-status-token'})
    expect(!outcome.ok && outcome.message).toContain('infra auth status-token issue')
    expect(t.keygen.calls).toEqual([])
    expect(t.store.calls).toEqual([])
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('an operator command with no session says to log in, and nothing is created', async () => {
    const t = deps({
      client: {
        env: ENV,
        fetch: fakeStore({}).fetch,
        session: fakeSessionStore({release: refusal('no-session', 'There is no operator session.')}).store,
        home,
      },
    })
    const outcome = await openSshAccess({app: 'gateway', tier: 'operator', command: 'gateway logs'}, t.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'login-required'})
    expect(t.keygen.calls).toEqual([])
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('a denied Touch ID prompt is reported as a refusal, with nothing sent', async () => {
    const t = deps({
      client: {
        env: ENV,
        fetch: forbiddenFetch().fetch,
        session: fakeSessionStore({release: refusal('cancelled', 'Touch ID was cancelled.')}).store,
        home,
      },
    })
    const outcome = await openSshAccess({app: 'gateway', tier: 'operator', command: 'gateway logs'}, t.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'presence'})
  })

  it('a refused signing request (403) removes the directory and names the status token', async () => {
    writeToken()
    const t = deps()
    t.store.set('POST ssh/sign/status', {status: 403})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'denied'})
    expect(!outcome.ok && outcome.message).toContain('status token')
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('an unreachable store is its own reason', async () => {
    writeToken()
    const t = deps()
    t.store.set('POST ssh/sign/status', {status: 503})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'unexpected'})
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('a key that cannot be generated removes the directory', async () => {
    writeToken()
    const t = deps({keygen: async () => ({ok: false})})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'keygen-failed'})
    expect(readdirSync(base)).toEqual(['home'])
  })
})

describe('openSshAccess: GitHub Actions', () => {
  it('keeps the injected deploy key and makes no helper call and no store request, even with the flag on', async () => {
    const forbidden = forbiddenFetch()
    const session = fakeSessionStore()
    const env = {...ENV, GITHUB_ACTIONS: 'true'}
    const outcome = await openSshAccess(
      {app: 'gateway', tier: 'status', command: 'gateway status', staticKey: 'DEPLOY-KEY'},
      {flags: ON, env, root: base, client: {env, fetch: forbidden.fetch, session: session.store, home}},
    )
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(outcome.access.mode).toBe('static')
      expect(outcome.access.user).toBe('root')
      expect(forbidden.calls()).toBe(0)
      expect(session.calls).toEqual([])
    } finally {
      outcome.access.cleanup()
    }
  })
})

describe('openSshAccess: the temporary directory', () => {
  it('is removed after success: the key, the certificate and the directory', async () => {
    writeToken()
    const t = deps()
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    const directory = outcome.access.directory ?? ''
    expect(existsSync(`${directory}/id`)).toBe(true)
    outcome.access.cleanup()
    expect(existsSync(directory)).toBe(false)
    expect(() => outcome.access.cleanup()).not.toThrow()
  })

  it('keeps the ControlPath under the 104-byte socket limit, even with a very long $TMPDIR', async () => {
    writeToken()
    const longTmp = `${base}/${'long-directory-name-'.repeat(8)}`
    mkdirSync(longTmp, {recursive: true})
    const t = deps({root: undefined, env: {...ENV, TMPDIR: longTmp}})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      const controlPath = outcome.access.controlPath ?? ''
      expect(controlPath.startsWith('/tmp/')).toBe(true)
      // ssh binds a temporary socket named `<ControlPath>.<16 random characters>` before it renames it.
      expect(Buffer.byteLength(controlPath) + 17).toBeLessThan(104)
    } finally {
      outcome.access.cleanup()
    }
  })

  it('uses a directory the caller owns, and removes only its own files from it', async () => {
    writeToken()
    const owned = join(base, 'session')
    mkdirSync(owned, {mode: 0o700})
    writeFileSync(join(owned, 'other'), 'keep')
    const t = deps({directory: owned})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    expect(outcome.access.directory).toBe(owned)
    expect(outcome.access.controlPath).toBe(join(owned, 'cm'))
    outcome.access.cleanup()
    expect(existsSync(join(owned, 'id'))).toBe(false)
    expect(existsSync(join(owned, 'id-cert.pub'))).toBe(false)
    expect(readFileSync(join(owned, 'other'), 'utf-8')).toBe('keep')
  })
})

describe('openSshAccess: termination signals', () => {
  const FIXTURE = join(import.meta.dir, '__fixtures__', 'signal-access.ts')
  const listeners = (): number[] => (['SIGHUP', 'SIGINT', 'SIGTERM'] as const).map(s => process.listenerCount(s))
  const open = async (overrides: Record<string, unknown> = {}) => {
    const outcome = await openSshAccess(
      {app: 'gateway', tier: 'status', command: 'gateway status'},
      deps(overrides).deps,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    return outcome.access
  }

  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    it(`removes the key directory when the process gets ${signal}, and still ends by that signal`, async () => {
      const child = Bun.spawn([process.execPath, FIXTURE, signal], {
        cwd: base,
        env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: base},
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited])
      const directory = stdout.trim()
      try {
        expect(directory).not.toBe('')
        expect(existsSync(directory)).toBe(false)
        expect(child.signalCode).toBe(signal)
      } finally {
        if (directory !== '') rmSync(dirname(directory), {recursive: true, force: true})
      }
    })
  }

  it('removes the key directory when the terminal that runs the command is closed', async () => {
    let output = ''
    const child = Bun.spawn([process.execPath, FIXTURE, 'wait'], {
      cwd: base,
      env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: base},
      terminal: {
        data: (_terminal, data) => {
          output += new TextDecoder().decode(data)
        },
      },
    })
    await waitFor(() => output.includes('\n'))
    const directory = output.trim()
    try {
      expect(existsSync(join(directory, 'id'))).toBe(true)

      child.terminal?.close()
      await child.exited

      expect(child.signalCode).toBe('SIGHUP')
      expect(existsSync(directory)).toBe(false)
    } finally {
      if (directory !== '') rmSync(dirname(directory), {recursive: true, force: true})
    }
  })

  it('holds a handler only while a key directory is live', async () => {
    writeToken()
    const before = listeners()
    const live = before.map(count => count + 1)
    const first = await open()
    const second = await open()
    expect(listeners()).toEqual(live)
    first.cleanup()
    expect(listeners()).toEqual(live)
    second.cleanup()
    second.cleanup()
    expect(listeners()).toEqual(before)
  })

  it('holds none for static access, or for an open that failed', async () => {
    writeToken()
    const before = listeners()
    const staticAccess = await open({flags: CERT_HOSTS})
    expect(listeners()).toEqual(before)
    staticAccess.cleanup()
    const failed = await openSshAccess(
      {app: 'gateway', tier: 'status', command: 'gateway status'},
      deps({keygen: async () => ({ok: false})}).deps,
    )
    expect(failed.ok).toBe(false)
    expect(listeners()).toEqual(before)
  })
})

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1)
    await new Promise(resolve => setTimeout(resolve, 5))
}

describe('openSshAccess: cancellation', () => {
  it('does nothing for a signal that is already aborted', async () => {
    writeToken()
    const t = deps()
    const controller = new AbortController()
    controller.abort()
    const outcome = await openSshAccess(
      {app: 'gateway', tier: 'status', command: 'gateway status'},
      {...t.deps, signal: controller.signal},
    )
    expect(outcome).toMatchObject({ok: false, reason: 'cancelled'})
    expect(t.keygen.calls).toEqual([])
    expect(t.store.calls).toEqual([])
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('removes the directory when the signal aborts while signing, and stops when signing returns', async () => {
    writeToken()
    const t = deps()
    let release = (): void => undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let started = false
    t.store.set('POST ssh/sign/status', async () => {
      started = true
      await gate
      return {status: 200, body: {data: {signed_key: CERTIFICATE}}}
    })
    const controller = new AbortController()
    const pending = openSshAccess(
      {app: 'gateway', tier: 'status', command: 'gateway status'},
      {...t.deps, signal: controller.signal},
    )
    await waitFor(() => started)
    expect(readdirSync(base).some(name => name.startsWith('infra-ssh-'))).toBe(true)
    controller.abort()
    expect(readdirSync(base)).toEqual(['home'])
    release()
    expect(await pending).toMatchObject({ok: false, reason: 'cancelled'})
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('hands the signal to the key generator', async () => {
    writeToken()
    let seen: AbortSignal | undefined
    const keygen: KeygenFn = async (path, _comment, signal) => {
      seen = signal
      writeFileSync(path, 'PRIVATE\n', {mode: 0o600})
      writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`)
      return {ok: true}
    }
    const controller = new AbortController()
    const outcome = await openSshAccess(
      {app: 'gateway', tier: 'status', command: 'gateway status'},
      {...deps({keygen}).deps, signal: controller.signal},
    )
    if (!outcome.ok) throw new Error(outcome.message)
    outcome.access.cleanup()
    expect(seen).toBe(controller.signal)
  })
})

describe('the default key generator', () => {
  it('makes an ed25519 key pair that the store request accepts', async () => {
    if (Bun.which('ssh-keygen') === null) return
    writeToken()
    const t = deps({keygen: undefined})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      const sent = (t.store.calls[0]?.body as {public_key: string}).public_key
      expect(sent).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA\S+ infra-status$/)
      expect(statSync(`${outcome.access.directory}/id`).mode & 0o777).toBe(0o600)
    } finally {
      outcome.access.cleanup()
    }
  })
})

describe("openSshAccess: the key and certificate are the user's alone", () => {
  /** A generator that leaves the key readable by others, as a loose umask or a different `ssh-keygen` might. */
  const looseKeygen: KeygenFn = async path => {
    writeFileSync(path, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n', {mode: 0o644})
    chmodSync(path, 0o644)
    writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`, {mode: 0o644})
    return {ok: true}
  }

  it('sets the private key to 0600 before it is used, whatever the generator left, and the certificate too', async () => {
    writeToken()
    const modes: {key: number; cert: number}[] = []
    const t = deps({keygen: looseKeygen})
    // The key must be 0600 when the store is asked to sign, not only when the command returns.
    const store = t.store
    const fetchWas = t.deps.client.fetch
    t.deps.client.fetch = (async (input: unknown, init?: unknown) => {
      const dir = readdirSync(base).find(name => name.startsWith('infra-ssh-'))
      if (dir !== undefined) modes.push({key: statSync(`${base}/${dir}/id`).mode & 0o777, cert: -1})
      return fetchWas(input as never, init as never)
    }) as never
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(modes).toEqual([{key: 0o600, cert: -1}])
      expect(statSync(`${outcome.access.directory}/id`).mode & 0o777).toBe(0o600)
      expect(statSync(`${outcome.access.directory}/id-cert.pub`).mode & 0o777).toBe(0o600)
      expect(store.calls).toHaveLength(1)
    } finally {
      outcome.access.cleanup()
    }
  })

  it('stops, and removes the directory, when the key cannot be made private', async () => {
    writeToken()
    // A generator that reports success but leaves no key file: chmod has nothing to act on.
    const noKey: KeygenFn = async path => {
      writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`)
      return {ok: true}
    }
    const t = deps({keygen: noKey})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    expect(outcome).toMatchObject({ok: false, reason: 'keygen-failed'})
    expect(t.store.calls).toEqual([])
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('the directory a caller owns keeps its own mode; only the key and certificate are tightened', async () => {
    writeToken()
    const owned = join(base, 'session')
    mkdirSync(owned, {mode: 0o700})
    const t = deps({directory: owned, keygen: looseKeygen})
    const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, t.deps)
    if (!outcome.ok) throw new Error(outcome.message)
    try {
      expect(statSync(join(owned, 'id')).mode & 0o777).toBe(0o600)
      expect(statSync(join(owned, 'id-cert.pub')).mode & 0o777).toBe(0o600)
    } finally {
      outcome.access.cleanup()
    }
  })
})
