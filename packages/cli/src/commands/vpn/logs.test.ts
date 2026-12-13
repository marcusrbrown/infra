import type {SshAccessDeps} from '../../lib/ssh-identity'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {certHostsOn, NO_CERT_HOSTS} from '../../lib/cert-hosts-fixture'
import {fakeSessionStore, fakeStore, refusal} from '../../lib/vault/__fixtures__/fakes'
import {fakeKv} from '../../lib/vault/__fixtures__/kv'
import {resolveVpnLogsHost, streamVpnLogs, vpnLogsAction} from './logs'

// ─── SpawnFn type ─────────────────────────────────────────────────────────────

type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'inherit'; stderr: 'pipe'},
) => {
  exited: Promise<number>
}

function makeNeverSpawn(): SpawnFn {
  return () => {
    throw new Error('spawn should not have been called')
  }
}

function makeSpawnOk(): SpawnFn {
  return (_cmd, _opts) => ({exited: Promise.resolve(0)})
}

// ─── streamVpnLogs — host validation (SEC1) ───────────────────────────────────

describe('streamVpnLogs — host validation (SEC1)', () => {
  it('rejects a leading-hyphen host and does not invoke ssh', async () => {
    delete process.env.CI

    await expect(
      streamVpnLogs({host: '-oProxyCommand=evil', tail: 100, allowCi: false}, makeNeverSpawn()),
    ).rejects.toThrow('Invalid VPN_HOST')
  })

  it('rejects a host with shell metacharacters and does not invoke ssh', async () => {
    delete process.env.CI

    await expect(
      streamVpnLogs({host: 'vpn.example.com;rm -rf', tail: 100, allowCi: false}, makeNeverSpawn()),
    ).rejects.toThrow('Invalid VPN_HOST')
  })

  it('rejects an empty host and does not invoke ssh', async () => {
    delete process.env.CI

    await expect(streamVpnLogs({host: '', tail: 100, allowCi: false}, makeNeverSpawn())).rejects.toThrow(
      'Invalid VPN_HOST',
    )
  })

  it('accepts a valid FQDN and invokes ssh normally', async () => {
    delete process.env.CI

    const result = await streamVpnLogs({host: 'vpn.example.com', tail: 100, allowCi: false}, makeSpawnOk())

    expect(result.refused).toBe(false)
  })

  it('accepts localhost as a valid host', async () => {
    delete process.env.CI

    const result = await streamVpnLogs({host: 'localhost', tail: 100, allowCi: false}, makeSpawnOk())

    expect(result.refused).toBe(false)
  })

  it('accepts an IPv4 address as a valid host', async () => {
    delete process.env.CI

    const result = await streamVpnLogs({host: '1.2.3.4', tail: 100, allowCi: false}, makeSpawnOk())

    expect(result.refused).toBe(false)
  })
})

// ─── CI guard ────────────────────────────────────────────────────────────────

describe('CI guard', () => {
  let originalCI: string | undefined

  beforeEach(() => {
    originalCI = process.env.CI
  })

  afterEach(() => {
    if (originalCI === undefined) {
      delete process.env.CI
    } else {
      process.env.CI = originalCI
    }
  })

  it('refuses to stream logs in CI without --allow-ci', async () => {
    process.env.CI = 'true'

    const messages: string[] = []
    const result = await streamVpnLogs(
      {host: 'vpn.example.com', tail: 100, allowCi: false},
      makeNeverSpawn(),
      (msg: string) => {
        messages.push(msg)
      },
    )

    expect(result.refused).toBe(true)
    expect(messages.some(m => m.includes('--allow-ci'))).toBe(true)
  })

  it('streams logs in CI when --allow-ci is set, printing stderr warning first', async () => {
    process.env.CI = 'true'

    const warnings: string[] = []
    const result = await streamVpnLogs(
      {host: 'vpn.example.com', tail: 100, allowCi: true},
      makeSpawnOk(),
      undefined,
      (msg: string) => {
        warnings.push(msg)
      },
    )

    expect(result.refused).toBe(false)
    expect(warnings.some(w => w.includes('sensitive'))).toBe(true)
  })

  it('streams logs in non-CI context, printing stderr warning first', async () => {
    delete process.env.CI

    const warnings: string[] = []
    const result = await streamVpnLogs(
      {host: 'vpn.example.com', tail: 100, allowCi: false},
      makeSpawnOk(),
      undefined,
      (msg: string) => {
        warnings.push(msg)
      },
    )

    expect(result.refused).toBe(false)
    expect(warnings.some(w => w.includes('sensitive'))).toBe(true)
  })
})

// ─── SSH user + privilege contract ───────────────────────────────────────────

describe('streamVpnLogs — SSH user + privilege contract', () => {
  it('SSH user contract: connects as ubuntu@host, not root@host', async () => {
    delete process.env.CI

    let capturedCmd: string[] = []
    const spawnCapture: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      return {exited: Promise.resolve(0)}
    }

    await streamVpnLogs({host: 'vpn.example.com', tail: 100, allowCi: false}, spawnCapture)

    const destination = capturedCmd.find(arg => arg.includes('@'))
    expect(destination).toBeDefined()
    expect(destination).toMatch(/^ubuntu@/)
    expect(destination).not.toMatch(/^root@/)
  })

  it('privilege contract: journalctl is prefixed with sudo', async () => {
    delete process.env.CI

    let capturedCmd: string[] = []
    const spawnCapture: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      return {exited: Promise.resolve(0)}
    }

    await streamVpnLogs({host: 'vpn.example.com', tail: 100, allowCi: false}, spawnCapture)

    // The last element of the SSH command is the remote command to run
    const remoteCmd = capturedCmd.at(-1)
    expect(remoteCmd).toMatch(/^sudo journalctl/)
  })
})

// ─── --tail forwarding ───────────────────────────────────────────────────────

describe('tail forwarding', () => {
  it('forwards --tail N to journalctl command', async () => {
    delete process.env.CI

    let capturedCmd: string[] = []
    const spawnCapture: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      return {exited: Promise.resolve(0)}
    }

    await streamVpnLogs({host: 'vpn.example.com', tail: 25, allowCi: false}, spawnCapture)

    expect(capturedCmd.join(' ')).toContain('25')
  })
})

// ─── SSH command includes repo-pinned UserKnownHostsFile ─────────────────────

describe('streamVpnLogs — SSH command includes UserKnownHostsFile', () => {
  it('passes -o UserKnownHostsFile=<repo>/.github/known_hosts to ssh', async () => {
    delete process.env.CI

    let capturedCmd: string[] = []
    const spawnCapture: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      return {exited: Promise.resolve(0)}
    }

    await streamVpnLogs({host: 'vpn.example.com', tail: 100, allowCi: false}, spawnCapture)

    const knownHostsIdx = capturedCmd.findIndex(arg => arg.startsWith('UserKnownHostsFile='))
    expect(knownHostsIdx).toBeGreaterThan(-1)
    expect(capturedCmd[knownHostsIdx - 1]).toBe('-o')
    expect(capturedCmd[knownHostsIdx]).toMatch(/\.github[/\\]known_hosts$/)
  })

  it('does not weaken StrictHostKeyChecking when UserKnownHostsFile is added', async () => {
    delete process.env.CI

    let capturedCmd: string[] = []
    const spawnCapture: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      return {exited: Promise.resolve(0)}
    }

    await streamVpnLogs({host: 'vpn.example.com', tail: 100, allowCi: false}, spawnCapture)

    const strictIdx = capturedCmd.findIndex(arg => arg.startsWith('StrictHostKeyChecking='))
    expect(strictIdx).toBeGreaterThan(-1)
    expect(capturedCmd[strictIdx]).toBe('StrictHostKeyChecking=yes')
  })
})

// ─── Certificate access (the vpn flag on) ────────────────────────────────────

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-test'
const CERTIFICATE = 'ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t'
const CERT_ENV = {
  VAULT_HOST: 'vault.example.test',
  PATH: '/usr/bin:/bin',
  HOME: '/home/op',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
}

describe('streamVpnLogs — certificate access', () => {
  let base: string
  let home: string

  beforeEach(() => {
    delete process.env.CI
    base = mkdtempSync(join(tmpdir(), 'vpn-logs-'))
    home = join(base, 'home')
    mkdirSync(home)
  })

  afterEach(() => {
    rmSync(base, {recursive: true, force: true})
  })

  function certAccess(overrides: Partial<SshAccessDeps> = {}, sessionRefusal?: ReturnType<typeof refusal>) {
    const store = fakeStore({'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: CERTIFICATE}}}})
    const session = fakeSessionStore(sessionRefusal === undefined ? {} : {release: sessionRefusal})
    const access: SshAccessDeps = {
      flags: certHostsOn('vpn'),
      env: CERT_ENV,
      root: base,
      keygen: async path => {
        writeFileSync(path, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n', {
          mode: 0o600,
        })
        writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`)
        return {ok: true}
      },
      client: {env: CERT_ENV, fetch: store.fetch, session: session.store, home},
      ...overrides,
    }
    return {access, store, session}
  }

  // The same fakes as certAccess, with the environment Actions injects: the helper and the store are never reached.
  function actionsAccess() {
    const t = certAccess()
    const env = {...CERT_ENV, GITHUB_ACTIONS: 'true'}
    t.access.env = env
    t.access.client = {...t.access.client, env}
    return t
  }

  it('uses the issued key and certificate as ubuntu, with the hardened argv, and removes the key directory', async () => {
    const t = certAccess()
    let capturedCmd: string[] = []
    let capturedEnv: Record<string, string> = {}
    let directoryDuringRun = false
    const spawn: SpawnFn = (cmd, opts) => {
      capturedCmd = cmd
      capturedEnv = opts.env
      const keyPath = cmd[cmd.indexOf('-i') + 1] ?? ''
      directoryDuringRun = existsSync(keyPath) && existsSync(`${keyPath}-cert.pub`)
      return {exited: Promise.resolve(0)}
    }

    const result = await streamVpnLogs(
      {host: 'vpn.example.com', tail: 25, allowCi: false},
      spawn,
      undefined,
      () => {},
      t.access,
    )

    expect(result).toEqual({refused: false, exitCode: 0})
    expect(t.session.calls).toEqual(['release'])
    expect(t.session.reasons).toEqual(['vpn logs on vpn.example.com'])
    expect(t.store.calls.map(call => call.path)).toEqual(['ssh/sign/operator'])

    const keyPath = capturedCmd[capturedCmd.indexOf('-i') + 1] ?? ''
    expect(keyPath).toMatch(/infra-ssh-[^/]+\/id$/)
    expect(capturedCmd).toContain(`CertificateFile=${keyPath}-cert.pub`)
    expect(capturedCmd.slice(capturedCmd.indexOf('-F'), capturedCmd.indexOf('-F') + 2)).toEqual(['-F', '/dev/null'])
    for (const option of [
      'IdentitiesOnly=yes',
      'IdentityAgent=none',
      'StrictHostKeyChecking=yes',
      'ControlMaster=no',
      'ControlPath=none',
    ]) {
      expect(capturedCmd).toContain(option)
    }
    expect(capturedCmd.some(arg => /^UserKnownHostsFile=.*known_hosts$/.test(arg))).toBe(true)
    // The repo pin is the only host-key source: the system known_hosts files do not count.
    const globalIdx = capturedCmd.indexOf('GlobalKnownHostsFile=/dev/null')
    expect(globalIdx).toBeGreaterThan(0)
    expect(capturedCmd[globalIdx - 1]).toBe('-o')
    expect(capturedCmd.at(-2)).toBe('ubuntu@vpn.example.com')
    expect(capturedCmd.at(-1)).toBe('sudo journalctl -u wg-quick@wg0 --no-pager -n 25')
    expect(capturedEnv.SSH_AUTH_SOCK).toBeUndefined()
    expect(directoryDuringRun).toBe(true)
    // The key directory is gone once the command is done.
    expect(existsSync(keyPath)).toBe(false)
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('removes the key directory when ssh itself throws', async () => {
    const t = certAccess()
    const spawn: SpawnFn = () => {
      throw new Error('spawn failed')
    }

    await expect(
      streamVpnLogs({host: 'vpn.example.com', tail: 100, allowCi: false}, spawn, undefined, () => {}, t.access),
    ).rejects.toThrow('spawn failed')
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('refuses with the login remediation and spawns no ssh when there is no operator session', async () => {
    const t = certAccess({}, refusal('no-session', 'There is no operator session. Run `infra login`.'))
    const errors: string[] = []

    const result = await streamVpnLogs(
      {host: 'vpn.example.com', tail: 100, allowCi: false},
      makeNeverSpawn(),
      undefined,
      msg => errors.push(msg),
      t.access,
    )

    expect(result.refused).toBe(true)
    expect(errors.join('\n')).toContain('infra login')
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('refuses with the store remediation and spawns no ssh when signing is denied', async () => {
    const t = certAccess()
    t.store.set('POST ssh/sign/operator', {status: 403})
    const errors: string[] = []

    const result = await streamVpnLogs(
      {host: 'vpn.example.com', tail: 100, allowCi: false},
      makeNeverSpawn(),
      undefined,
      msg => errors.push(msg),
      t.access,
    )

    expect(result.refused).toBe(true)
    expect(errors.join('\n')).toContain('Run `infra login`')
    expect(readdirSync(base)).toEqual(['home'])
  })

  it('still validates the host before opening any access', async () => {
    const t = certAccess()

    await expect(
      streamVpnLogs(
        {host: '-oProxyCommand=evil', tail: 100, allowCi: false},
        makeNeverSpawn(),
        undefined,
        undefined,
        t.access,
      ),
    ).rejects.toThrow('Invalid VPN_HOST')
    expect(t.session.calls).toEqual([])
    expect(t.store.calls).toEqual([])
  })

  it('keeps the static path with the flag off: no store request, no Touch ID, the agent kept', async () => {
    const t = certAccess({flags: NO_CERT_HOSTS})
    let capturedCmd: string[] = []
    let capturedEnv: Record<string, string> = {}
    const spawn: SpawnFn = (cmd, opts) => {
      capturedCmd = cmd
      capturedEnv = opts.env
      return {exited: Promise.resolve(0)}
    }

    const result = await streamVpnLogs(
      {host: 'vpn.example.com', tail: 100, allowCi: false},
      spawn,
      undefined,
      () => {},
      t.access,
    )

    expect(result.refused).toBe(false)
    expect(t.session.calls).toEqual([])
    expect(t.store.calls).toEqual([])
    expect(capturedCmd).not.toContain('-F')
    expect(capturedCmd).not.toContain('IdentityAgent=none')
    expect(capturedCmd).not.toContain('GlobalKnownHostsFile=/dev/null')
    expect(capturedCmd.at(-2)).toBe('ubuntu@vpn.example.com')
    expect(capturedEnv.SSH_AUTH_SOCK).toBe('/tmp/agent.sock')
  })

  describe('under GitHub Actions with the flag on', () => {
    let originalCI: string | undefined

    beforeEach(() => {
      originalCI = process.env.CI
      process.env.CI = 'true'
    })

    afterEach(() => {
      if (originalCI === undefined) {
        delete process.env.CI
      } else {
        process.env.CI = originalCI
      }
    })

    it('with --allow-ci uses the injected static access: no signing request, no store contact, the agent kept', async () => {
      const t = actionsAccess()
      let capturedCmd: string[] = []
      let capturedEnv: Record<string, string> = {}
      const spawn: SpawnFn = (cmd, opts) => {
        capturedCmd = cmd
        capturedEnv = opts.env
        return {exited: Promise.resolve(0)}
      }

      const result = await streamVpnLogs(
        {host: 'vpn.example.com', tail: 100, allowCi: true},
        spawn,
        undefined,
        () => {},
        t.access,
      )

      expect(result).toEqual({refused: false, exitCode: 0})
      // No Touch ID, no sign request, no request to the store of any kind.
      expect(t.session.calls).toEqual([])
      expect(t.store.calls).toEqual([])
      // The static path: no isolated config, no certificate, no identity override, the agent as it is.
      expect(capturedCmd).not.toContain('-F')
      expect(capturedCmd).not.toContain('-i')
      expect(capturedCmd).not.toContain('IdentityAgent=none')
      expect(capturedCmd.some(arg => arg.startsWith('CertificateFile='))).toBe(false)
      expect(capturedCmd.at(-2)).toBe('ubuntu@vpn.example.com')
      expect(capturedEnv.SSH_AUTH_SOCK).toBe('/tmp/agent.sock')
      expect(readdirSync(base)).toEqual(['home'])
    })

    it('without --allow-ci still refuses before any store contact', async () => {
      const t = actionsAccess()

      const result = await streamVpnLogs(
        {host: 'vpn.example.com', tail: 100, allowCi: false},
        makeNeverSpawn(),
        () => {},
        () => {},
        t.access,
      )

      expect(result.refused).toBe(true)
      expect(t.session.calls).toEqual([])
      expect(t.store.calls).toEqual([])
    })
  })
})

// ─── resolveVpnLogsHost ───────────────────────────────────────────────────────

describe('resolveVpnLogsHost', () => {
  // TEST-NET-3 (RFC 5737): never a real address.
  const STORE_ADDRESS = '203.0.113.7'
  const DECOY = '203.0.113.99'
  const stored = (env: Record<string, string | undefined> = {}) => {
    const kv = fakeKv({records: {'vpn/address': {VPN_HOST: STORE_ADDRESS}}})
    const session = fakeSessionStore()
    return {
      kv,
      session,
      deps: {env: {VAULT_HOST: 'vault.example.test', VPN_HOST: DECOY, ...env}, fetch: kv.fetch, session: session.store},
    }
  }

  it('reads the address from vpn/address in the operator session and ignores VPN_HOST in the environment', async () => {
    const t = stored()
    expect(await resolveVpnLogsHost(undefined, {...t.deps, flags: certHostsOn('vpn')})).toBe(STORE_ADDRESS)
    expect(t.kv.reads).toEqual(['vpn/address'])
  })

  it('stops with an error naming the input when the store has no record, never the environment value', async () => {
    const kv = fakeKv({records: {}})
    const deps = {
      env: {VAULT_HOST: 'vault.example.test', VPN_HOST: DECOY},
      fetch: kv.fetch,
      session: fakeSessionStore().store,
      flags: certHostsOn('vpn'),
    }
    await expect(resolveVpnLogsHost(undefined, deps)).rejects.toThrow('VPN_HOST')
  })

  it('uses the injected VPN_HOST under GitHub Actions and never touches the store', async () => {
    const t = stored({GITHUB_ACTIONS: 'true'})
    expect(await resolveVpnLogsHost(undefined, {...t.deps, flags: certHostsOn('vpn')})).toBe(DECOY)
    expect(t.kv.reads).toEqual([])
  })

  it('keeps the environment value while the vpn flag is off', async () => {
    const t = stored()
    expect(await resolveVpnLogsHost(undefined, {...t.deps, flags: NO_CERT_HOSTS})).toBe(DECOY)
    expect(t.kv.reads).toEqual([])
  })

  it('--key names an env variable to use instead of the store', async () => {
    const t = stored({VPN_TEST_HOST: '203.0.113.50'})
    expect(await resolveVpnLogsHost('VPN_TEST_HOST', {...t.deps, flags: certHostsOn('vpn')})).toBe('203.0.113.50')
    expect(t.kv.reads).toEqual([])
  })
})

// ─── stderr never carries the address ─────────────────────────────────────────

describe('streamVpnLogs — ssh stderr is redacted', () => {
  const ADDRESS = '203.0.113.7'
  const stream = (text: string): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    })

  it('captures stderr, keeps stdout inherited, and writes the diagnostic with the address replaced', async () => {
    delete process.env.CI
    const seen: {stdout?: unknown; stderr?: unknown} = {}
    const spawn = ((_cmd: string[], opts: {stdout: unknown; stderr: unknown}) => {
      seen.stdout = opts.stdout
      seen.stderr = opts.stderr
      return {
        exited: Promise.resolve(255),
        stderr: stream(
          `ssh: connect to host ${ADDRESS} port 22: Connection refused\nWarning: Permanently added '${ADDRESS}' (ED25519)\n`,
        ),
      }
    }) as unknown as SpawnFn
    const errors: string[] = []

    const result = await streamVpnLogs({host: ADDRESS, tail: 100, allowCi: false}, spawn, undefined, msg =>
      errors.push(msg),
    )

    expect(result).toEqual({refused: false, exitCode: 255})
    expect(seen.stdout).toBe('inherit')
    expect(seen.stderr).toBe('pipe')
    const written = errors.join('\n')
    expect(written).not.toContain(ADDRESS)
    expect(written).toContain('Connection refused')
    expect(written).toContain('<host>')
  })

  it('redacts an address that a chunk boundary splits', async () => {
    delete process.env.CI
    const spawn = ((_cmd: string[], _opts: unknown) => ({
      exited: Promise.resolve(255),
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('ssh: connect to host 203.0.1'))
          controller.enqueue(new TextEncoder().encode('13.7 port 22: Connection refused\n'))
          controller.close()
        },
      }),
    })) as unknown as SpawnFn
    const errors: string[] = []

    await streamVpnLogs({host: ADDRESS, tail: 100, allowCi: false}, spawn, undefined, msg => errors.push(msg))

    expect(errors.join('\n')).not.toContain(ADDRESS)
    expect(errors.join('\n')).not.toContain('203.0.1')
  })
})

// ─── vpnLogsAction: the CI guard runs before the host is resolved ─────────────

describe('vpnLogsAction', () => {
  let originalCI: string | undefined
  beforeEach(() => {
    originalCI = process.env.CI
  })
  afterEach(() => {
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  it('a refused CI run never touches the store or Touch ID', async () => {
    process.env.CI = 'true'
    const kv = fakeKv({records: {'vpn/address': {VPN_HOST: '203.0.113.7'}}})
    const session = fakeSessionStore()
    const messages: string[] = []

    const code = await vpnLogsAction(
      {allowCi: false},
      {
        resolve: {
          env: {VAULT_HOST: 'vault.example.test'},
          fetch: kv.fetch,
          session: session.store,
          flags: certHostsOn('vpn'),
        },
        spawn: makeNeverSpawn(),
        printOut: msg => messages.push(msg),
      },
    )

    expect(code).toBe(1)
    expect(messages.join('\n')).toContain('--allow-ci')
    expect(kv.reads).toEqual([])
    expect(session.calls).toEqual([])
  })

  it('with --allow-ci it resolves the host from the store and streams', async () => {
    process.env.CI = 'true'
    const kv = fakeKv({records: {'vpn/address': {VPN_HOST: '203.0.113.7'}}})
    let capturedCmd: string[] = []
    const spawn: SpawnFn = cmd => {
      capturedCmd = cmd
      return {exited: Promise.resolve(0)}
    }

    const code = await vpnLogsAction(
      {allowCi: true},
      {
        resolve: {
          env: {VAULT_HOST: 'vault.example.test'},
          fetch: kv.fetch,
          session: fakeSessionStore().store,
          flags: certHostsOn('vpn'),
        },
        spawn,
        access: {flags: NO_CERT_HOSTS, env: {PATH: '/usr/bin:/bin', HOME: '/home/op'}},
        printErr: () => {},
      },
    )

    expect(code).toBe(0)
    expect(kv.reads).toEqual(['vpn/address'])
    expect(capturedCmd.at(-2)).toBe('ubuntu@203.0.113.7')
  })

  it('an unset --key variable stops naming the variable, with no store read', async () => {
    delete process.env.CI
    const kv = fakeKv({records: {'vpn/address': {VPN_HOST: '203.0.113.7'}}})
    const errors: string[] = []

    const code = await vpnLogsAction(
      {key: 'VPN_TEST_HOST_UNSET'},
      {
        resolve: {env: {VAULT_HOST: 'vault.example.test'}, fetch: kv.fetch, flags: certHostsOn('vpn')},
        spawn: makeNeverSpawn(),
        printErr: msg => errors.push(msg),
      },
    )

    expect(code).toBe(1)
    expect(errors.join('\n')).toContain('VPN_TEST_HOST_UNSET')
    expect(kv.reads).toEqual([])
  })
})
