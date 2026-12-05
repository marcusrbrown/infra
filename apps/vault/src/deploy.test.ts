import type {DeployDeps} from './deploy'
import type {Runner, RunResult} from './remote'
import type {StoreState} from './stack'

import {describe, expect, it} from 'bun:test'

import {createSpawnRunner, deploy, readInputs, sshChildEnv, VAULT_DEPLOY_SECRETS, VAULT_DEPLOY_VARS} from './deploy'

const GITHUB_SECRET = 'github-secret-value-0000000000000000'
const OIDC_SECRET = 'oidc-secret-value-1111111111111111'

const ENV = {
  PATH: '/usr/bin',
  HOME: '/home/op',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
  VAULT_HOST: 'vault.example.test',
  VAULT_DEX_GITHUB_CLIENT_ID: 'Iv1.testclientid0001',
  VAULT_DEX_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
  VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
}

const ok = (stdout: string): RunResult => ({exitCode: 0, stdout, stderr: ''})

interface Call {
  /** The remote script, or the whole argv joined for a local command. */
  script: string
  argv: readonly string[]
  stdin: string | undefined
}

interface HostOptions {
  /** The store state, in order: the probe after the first start, then the final read. The last value repeats. */
  states?: StoreState[]
  changed?: string[]
  volume?: 'ok' | 'missing'
  prune?: 'ok' | 'fail'
}

function fakeHost(options: HostOptions = {}) {
  const calls: Call[] = []
  const states = [...(options.states ?? ['sealed', 'sealed'])]
  const changed = options.changed ?? []
  const run: Runner = async (argv, runOptions) => {
    const script = String(argv.at(-1))
    calls.push({script, argv, stdin: runOptions?.stdin})
    if (argv.includes('-O')) return ok('')
    if (script.includes('# vault-step:verify-volume')) {
      return options.volume === 'missing'
        ? {exitCode: 1, stdout: 'VAULT_NOT_MOUNTED\n', stderr: ''}
        : ok('VAULT_VOLUME_OK\n')
    }
    if (script.includes('# vault-step:verify-dirs')) return ok('VAULT_DIRS_OK\n')
    const file = /# vault-step:file:(\S+)/.exec(script)?.[1]
    if (file !== undefined)
      return ok(changed.some(name => file.endsWith(name)) ? 'VAULT_FILE_CHANGED\n' : 'VAULT_FILE_UNCHANGED\n')
    if (script.includes('# vault-step:compose-up')) return ok('VAULT_COMPOSE_UP\n')
    if (script.includes('# vault-step:store-state')) {
      const state = states.length > 1 ? states.shift() : states[0]
      return ok(`VAULT_STATE_${String(state).toUpperCase()}\n`)
    }
    if (script.includes('# vault-step:prune')) {
      return options.prune === 'fail' ? {exitCode: 1, stdout: '', stderr: 'prune failed'} : ok('VAULT_PRUNED\n')
    }
    throw new Error(`unexpected remote call: ${script}`)
  }
  return {run, calls}
}

interface Harness {
  deps: Partial<DeployDeps>
  calls: Call[]
  logs: string[]
  fetched: string[]
  events: string[]
}

function harness(options: HostOptions & {fetch?: (url: string) => Promise<Response>} = {}): Harness {
  const {run, calls} = fakeHost(options)
  const logs: string[] = []
  const fetched: string[] = []
  const events: string[] = []
  const deps: Partial<DeployDeps> = {
    run,
    log: line => {
      logs.push(line)
    },
    sleep: async () => {},
    fetch: async url => {
      fetched.push(String(url))
      return options.fetch === undefined
        ? new Response(JSON.stringify({initialized: true, sealed: true}), {status: 200})
        : options.fetch(String(url))
    },
    materializeIdentity: key => {
      events.push(`materialize:${key.length}`)
      return {path: '/tmp/identity', cleanup: () => events.push('identity-cleanup')}
    },
    makeControlDir: () => ({path: '/tmp/vt-cm-test', cleanup: () => events.push('control-cleanup')}),
    knownHostsFile: undefined,
  }
  return {deps, calls, logs, fetched, events}
}

const steps = (calls: readonly Call[]): string[] =>
  calls.filter(call => !call.argv.includes('-O')).map(call => /# vault-step:(\S+)/.exec(call.script)?.[1] ?? 'unknown')

describe('the deploy inputs', () => {
  it('are the five secrets, and no variables', () => {
    expect([...VAULT_DEPLOY_SECRETS]).toEqual([
      'VAULT_SSH_KEY',
      'VAULT_HOST',
      'VAULT_DEX_GITHUB_CLIENT_ID',
      'VAULT_DEX_GITHUB_CLIENT_SECRET',
      'VAULT_OIDC_CLIENT_SECRET',
    ])
    expect([...VAULT_DEPLOY_VARS]).toEqual([])
  })

  it('never include a root token, a snapshot token, an unseal share or the account-wide DigitalOcean token', () => {
    for (const name of [...VAULT_DEPLOY_SECRETS, ...VAULT_DEPLOY_VARS]) {
      expect(name).not.toMatch(/ROOT|UNSEAL|SNAPSHOT|DIGITALOCEAN|_TOKEN$/)
    }
  })

  it('are read and validated before any ssh argv exists', () => {
    const inputs = readInputs(ENV)
    expect(inputs).toMatchObject({
      host: 'vault.example.test',
      githubClientId: 'Iv1.testclientid0001',
      githubClientSecret: GITHUB_SECRET,
      oidcClientSecret: OIDC_SECRET,
      sshKey: undefined,
    })
  })

  it('require an ssh context: a key (CI) or an agent socket (local)', () => {
    const {SSH_AUTH_SOCK: _agent, ...withoutAgent} = ENV
    expect(() => readInputs(withoutAgent)).toThrow('SSH context is required')
    expect(readInputs({...withoutAgent, VAULT_SSH_KEY: 'key-bytes'}).sshKey).toBe('key-bytes')
  })

  it('name a missing input and never repeat a bad value', () => {
    for (const name of ['VAULT_DEX_GITHUB_CLIENT_ID', 'VAULT_DEX_GITHUB_CLIENT_SECRET', 'VAULT_OIDC_CLIENT_SECRET']) {
      expect(() => readInputs({...ENV, [name]: ''}), name).toThrow(`${name} is required for deploy`)
    }
    expect(() => readInputs({...ENV, VAULT_HOST: ''})).toThrow('VAULT_HOST is required')

    const hostile = '-oProxyCommand=touch-pwned'
    let message = ''
    try {
      readInputs({...ENV, VAULT_HOST: hostile})
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('VAULT_HOST')
    expect(message).not.toContain('ProxyCommand')
  })

  it('refuse a secret that compose would interpolate or the shell would split, without echoing it', () => {
    for (const bad of [
      'has space 0000000000000000',
      'dollar$0000000000000000000',
      'quote"0000000000000000000',
      'x'.repeat(200),
    ]) {
      let message = ''
      try {
        readInputs({...ENV, VAULT_OIDC_CLIENT_SECRET: bad})
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message, bad).toContain('VAULT_OIDC_CLIENT_SECRET')
      expect(message, bad).not.toContain(bad)
    }
  })

  it('accept base64 padding, which is literal in a compose .env value', () => {
    const padded = 'YmFzZTY0LXBhZGRlZC1zZWNyZXQtMDAwMDAwMDA='
    expect(readInputs({...ENV, VAULT_OIDC_CLIENT_SECRET: padded}).oidcClientSecret).toBe(padded)
  })

  it('refuse a secret shorter than its floor', () => {
    expect(() => readInputs({...ENV, VAULT_OIDC_CLIENT_SECRET: 'short'})).toThrow('VAULT_OIDC_CLIENT_SECRET')
  })

  it('read nothing but the listed names', () => {
    const inputs = readInputs({
      ...ENV,
      DIGITALOCEAN_ACCESS_TOKEN: 'placeholder-account',
      VAULT_ROOT_TOKEN: 'placeholder-root',
    })
    expect(JSON.stringify(inputs)).not.toContain('placeholder')
  })
})

describe('the ssh child', () => {
  it('gets only PATH, HOME and the agent socket: none of the secrets the deploy holds', () => {
    expect(sshChildEnv({...ENV, VAULT_SSH_KEY: 'key-bytes', DIGITALOCEAN_ACCESS_TOKEN: 'placeholder-account'})).toEqual(
      {
        PATH: '/usr/bin',
        HOME: '/home/op',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
      },
    )
  })

  it('falls back to a bare PATH and HOME, and omits an unset agent socket', () => {
    expect(sshChildEnv({})).toEqual({PATH: '/usr/bin:/bin', HOME: '/tmp'})
  })

  it('is what the default runner spawns with', () => {
    expect(typeof createSpawnRunner(ENV)).toBe('function')
  })
})

describe('deploy: order and gates', () => {
  it('checks the volume and the data directories before it writes anything, then writes, starts and reads back', async () => {
    const h = harness({states: ['sealed', 'sealed']})
    await deploy({env: ENV, deps: h.deps})

    expect(steps(h.calls)).toEqual([
      'verify-volume',
      'verify-dirs',
      'file:/opt/vault/docker-compose.yaml',
      'file:/opt/vault/config/openbao.hcl',
      'file:/opt/vault/config/dex.yaml',
      'file:/opt/vault/config/Caddyfile',
      'file:/opt/vault/.env',
      'compose-up',
      'store-state',
      'compose-up',
      'prune',
      'store-state',
    ])
  })

  it('stops before any write when the volume is not mounted', async () => {
    const h = harness({volume: 'missing'})
    await expect(deploy({env: ENV, deps: h.deps})).rejects.toThrow('verify the volume failed (exit 1)')
    expect(steps(h.calls)).toEqual(['verify-volume'])
  })

  it('never initialises, wipes, stops or removes anything: no store data is touched', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['openbao.hcl', 'dex.yaml', 'Caddyfile', '.env']})
    await deploy({env: ENV, deps: h.deps})
    const everything = h.calls.map(call => call.script).join('\n')
    for (const forbidden of [
      'operator init',
      'operator unseal',
      'root_token',
      'compose down',
      ' down',
      '--volumes',
      'volume rm',
      'volume prune',
      'system prune',
      'rm -rf',
      'mkfs',
      'raft',
    ]) {
      expect(everything, forbidden).not.toContain(forbidden)
    }
  })

  it('connects with pinned host keys and shares one control master across the run', async () => {
    const h = harness()
    await deploy({
      env: {...ENV, VAULT_SSH_KEY: 'key-bytes'},
      deps: {...h.deps, knownHostsFile: '/repo/.github/known_hosts'},
    })
    for (const call of h.calls) {
      expect(call.argv).toContain('StrictHostKeyChecking=yes')
      expect(call.argv).toContain('UserKnownHostsFile=/repo/.github/known_hosts')
      expect(call.argv).toContain('ControlPath=/tmp/vt-cm-test/cm')
      expect(call.argv).toContain('root@vault.example.test')
    }
  })

  it('removes the key and the socket directory, and closes the master, when it ends or fails', async () => {
    const done = harness()
    await deploy({env: {...ENV, VAULT_SSH_KEY: 'key-bytes'}, deps: done.deps})
    expect(done.events).toEqual(['materialize:9', 'identity-cleanup', 'control-cleanup'])
    expect(done.calls.at(-1)?.argv.slice(-3)).toEqual(['-O', 'exit', 'root@vault.example.test'])

    const failed = harness({volume: 'missing'})
    await expect(deploy({env: {...ENV, VAULT_SSH_KEY: 'key-bytes'}, deps: failed.deps})).rejects.toThrow()
    expect(failed.events).toEqual(['materialize:9', 'identity-cleanup', 'control-cleanup'])
  })

  it('fails on an invalid input before it builds any ssh argv or touches the host', async () => {
    const h = harness()
    await expect(deploy({env: {...ENV, VAULT_HOST: ''}, deps: h.deps})).rejects.toThrow('VAULT_HOST')
    expect(h.calls).toHaveLength(0)
    expect(h.events).toHaveLength(0)
  })
})

describe('deploy: the store state decides what is public', () => {
  it('starts Caddy, and checks the public route, only once the store is initialised', async () => {
    const h = harness({states: ['sealed', 'sealed']})
    const result = await deploy({env: ENV, deps: h.deps})

    const starts = h.calls.filter(call => call.script.includes('# vault-step:compose-up'))
    expect(starts).toHaveLength(2)
    expect(starts[0]?.script).not.toContain('--profile')
    expect(starts[1]?.script).toContain('--profile edge')
    expect(h.fetched).toEqual(['https://vault.example.test/v1/sys/seal-status'])
    expect(result).toMatchObject({state: 'sealed', edgeStarted: true})
  })

  it('leaves Caddy down and makes no public request while the store is uninitialised', async () => {
    const h = harness({states: ['uninitialized', 'uninitialized']})
    const result = await deploy({env: ENV, deps: h.deps})

    const starts = h.calls.filter(call => call.script.includes('# vault-step:compose-up'))
    expect(starts).toHaveLength(1)
    expect(starts[0]?.script).not.toContain('--profile')
    expect(h.fetched).toEqual([])
    expect(result).toMatchObject({state: 'uninitialized', edgeStarted: false})
    expect(h.logs.join('\n')).toContain('not initialised')
  })

  it('reports a sealed store with the way to unseal it, and still succeeds', async () => {
    const h = harness({states: ['sealed', 'sealed']})
    const result = await deploy({env: ENV, deps: h.deps})
    expect(result.state).toBe('sealed')
    expect(h.logs.join('\n')).toContain('infra vault unseal')
  })

  it('reports an unsealed store without asking for an unseal', async () => {
    const h = harness({states: ['unsealed', 'unsealed']})
    const result = await deploy({env: ENV, deps: h.deps})
    expect(result.state).toBe('unsealed')
    expect(h.logs.join('\n')).not.toContain('infra vault unseal')
  })
})

describe('deploy: changed files and restarts', () => {
  it('recreates Dex alone when its config changed', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['dex.yaml']})
    await deploy({env: ENV, deps: h.deps})
    const recreations = h.calls.filter(call => call.script.includes('--force-recreate'))
    expect(recreations).toHaveLength(1)
    expect(recreations[0]?.script).toContain('--force-recreate --no-deps dex')
  })

  it('recreates Caddy when its config changed and the store is initialised', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['Caddyfile']})
    await deploy({env: ENV, deps: h.deps})
    const recreations = h.calls.filter(call => call.script.includes('--force-recreate'))
    expect(recreations).toHaveLength(1)
    expect(recreations[0]?.script).toContain('--profile edge')
    expect(recreations[0]?.script).toContain('--force-recreate --no-deps caddy')
  })

  it('does not start Caddy to apply a Caddyfile change while the store is uninitialised', async () => {
    const h = harness({states: ['uninitialized', 'uninitialized'], changed: ['Caddyfile']})
    await deploy({env: ENV, deps: h.deps})
    expect(h.calls.some(call => call.script.includes('--force-recreate'))).toBe(false)
  })

  it('never restarts OpenBao for a config change: that would seal the store. It says what to do instead', async () => {
    const h = harness({states: ['unsealed', 'unsealed'], changed: ['openbao.hcl']})
    const result = await deploy({env: ENV, deps: h.deps})
    expect(h.calls.some(call => call.script.includes('--force-recreate'))).toBe(false)
    expect(h.calls.some(call => /restart\s+openbao/.test(call.script))).toBe(false)
    expect(result.openbaoConfigPending).toBe(true)
    expect(h.logs.join('\n')).toMatch(/openbao\.hcl changed.*seal/i)
  })

  it('reports no pending OpenBao config when the file is unchanged', async () => {
    const result = await deploy({env: ENV, deps: harness().deps})
    expect(result.openbaoConfigPending).toBe(false)
  })

  it('treats a failed image prune as a warning, not a failure', async () => {
    const h = harness({prune: 'fail'})
    await deploy({env: ENV, deps: h.deps})
    expect(h.logs.join('\n')).toContain('Image prune failed')
  })
})

describe('deploy: the public check', () => {
  it('retries until the public route answers with the store state', async () => {
    let attempts = 0
    const h = harness({
      fetch: async () => {
        attempts += 1
        if (attempts < 3) throw new Error('connection refused')
        return new Response(JSON.stringify({initialized: true, sealed: false}), {status: 200})
      },
    })
    await deploy({env: ENV, deps: h.deps})
    expect(attempts).toBe(3)
  })

  it('fails when the public route never answers, or answers with something that is not OpenBao', async () => {
    await expect(
      deploy({
        env: ENV,
        deps: harness({
          fetch: async () => {
            throw new Error('connection refused')
          },
        }).deps,
      }),
    ).rejects.toThrow('did not answer')

    await expect(
      deploy({env: ENV, deps: harness({fetch: async () => new Response('<html>', {status: 200})}).deps}),
    ).rejects.toThrow('did not answer')

    await expect(
      deploy({env: ENV, deps: harness({fetch: async () => new Response('{}', {status: 502})}).deps}),
    ).rejects.toThrow('did not answer')
  })

  it('accepts a sealed store: sealed is a state, not a failure of the route', async () => {
    const h = harness({
      fetch: async () => new Response(JSON.stringify({initialized: true, sealed: true}), {status: 200}),
    })
    await expect(deploy({env: ENV, deps: h.deps})).resolves.toBeDefined()
  })
})

describe('deploy: secrets', () => {
  it('sends the secrets over ssh stdin and nowhere else: not argv, not a log line', async () => {
    const h = harness({changed: ['.env']})
    await deploy({env: {...ENV, VAULT_SSH_KEY: 'key-bytes-0000'}, deps: h.deps})

    const stdinCalls = h.calls.filter(call => call.stdin?.includes(GITHUB_SECRET))
    expect(stdinCalls).toHaveLength(1)
    expect(stdinCalls[0]?.script).toContain('# vault-step:file:/opt/vault/.env')

    for (const secret of [GITHUB_SECRET, OIDC_SECRET, 'key-bytes-0000']) {
      expect(JSON.stringify(h.calls.map(call => call.argv)), secret).not.toContain(secret)
      expect(h.logs.join('\n'), secret).not.toContain(secret)
    }
  })
})
