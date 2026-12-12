import type {DeployDeps} from './deploy'
import type {VaultService} from './host'
import type {Runner, RunResult} from './remote'
import type {StoreState} from './stack'

import {describe, expect, it} from 'bun:test'

import {expectCertArgv, isSshChild, makeCertDir} from '../../../packages/shared/server/__fixtures__/cert-policy'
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
  /** File names that differ on the host at the first write. A write installs the file: the next one finds it equal. */
  changed?: string[]
  volume?: 'ok' | 'missing'
  prune?: 'ok' | 'fail'
  /** Steps (by their `# vault-step:` name) that fail once, in the run that reaches them first. */
  failOnce?: string[]
  /** Caddy is already running from an earlier deploy. A fresh start of it reads the installed file. Default: true. */
  caddyRunning?: boolean
  /** Dex crash-loops on its installed config until it is recreated: a plain `up --wait` fails on it. */
  dexUnhealthy?: boolean
}

const SERVICE_OF_FILE: Record<string, VaultService> = {
  'openbao.hcl': 'openbao',
  'dex.yaml': 'dex',
  Caddyfile: 'caddy',
}

function fakeHost(options: HostOptions = {}) {
  const calls: Call[] = []
  const states = [...(options.states ?? ['sealed', 'sealed'])]
  const stale = new Set(options.changed ?? [])
  const failOnce = new Set(options.failOnce ?? [])
  /** Services whose config file was installed after they last started: what `docker inspect` and `stat` would show. */
  const pending = new Set<VaultService>()
  let caddyRunning = options.caddyRunning ?? true
  let dexUnhealthy = options.dexUnhealthy ?? false
  const run: Runner = async (argv, runOptions) => {
    const script = String(argv.at(-1))
    calls.push({script, argv, stdin: runOptions?.stdin})
    if (argv.includes('-O')) return ok('')
    const step = /# vault-step:(\S+)/.exec(script)?.[1]
    if (step !== undefined && failOnce.delete(step)) return {exitCode: 1, stdout: '', stderr: `${step} failed`}
    if (script.includes('# vault-step:verify-volume')) {
      return options.volume === 'missing'
        ? {exitCode: 1, stdout: 'VAULT_NOT_MOUNTED\n', stderr: ''}
        : ok('VAULT_VOLUME_OK\n')
    }
    if (script.includes('# vault-step:verify-dirs')) return ok('VAULT_DIRS_OK\n')
    if (script.includes('# vault-step:snapshot-dirs')) return ok('VAULT_SNAPSHOT_DIRS_OK\n')
    if (script.includes('# vault-step:snapshot-timer')) return ok('VAULT_SNAPSHOT_TIMER_ACTIVE\n')
    const file = /# vault-step:file:(\S+)/.exec(script)?.[1]
    if (file !== undefined) {
      const name = [...stale].find(candidate => file.endsWith(candidate))
      if (name === undefined) return ok('VAULT_FILE_UNCHANGED\n')
      stale.delete(name)
      const service = SERVICE_OF_FILE[name]
      if (service !== undefined) pending.add(service)
      return ok('VAULT_FILE_CHANGED\n')
    }
    if (script.includes('# vault-step:compose-up')) {
      const recreated = /--force-recreate --no-deps (\w+)/.exec(script)?.[1] as VaultService | undefined
      if (recreated === undefined && dexUnhealthy) {
        return {exitCode: 1, stdout: '', stderr: 'dex is unhealthy'}
      }
      if (recreated !== undefined) pending.delete(recreated)
      if (recreated === 'dex') dexUnhealthy = false
      if (script.includes('--profile edge') && !caddyRunning) {
        caddyRunning = true
        pending.delete('caddy')
      }
      return ok('VAULT_COMPOSE_UP\n')
    }
    const configService = /# vault-step:config-state:(\w+)/.exec(script)?.[1] as VaultService | undefined
    if (configService !== undefined) {
      if (configService === 'caddy' && !caddyRunning) return ok('VAULT_CONFIG_NOT_RUNNING\n')
      const mtime = pending.has(configService) ? 1_796_378_500.25 : 1_796_378_300.25
      return ok(`started=2026-12-04T10:00:00.123456789Z\nmtime=${mtime}\nVAULT_CONFIG_FACTS\n`)
    }
    if (script.includes('# vault-step:store-state')) {
      const state = states.length > 1 ? states.shift() : states[0]
      return ok(
        `${JSON.stringify({initialized: state !== 'uninitialized', sealed: state !== 'unsealed'})}\nVAULT_STATE_BODY\n`,
      )
    }
    if (script.includes('# vault-step:edge-stop')) {
      caddyRunning = false
      pending.delete('caddy')
      return ok('VAULT_EDGE_DOWN\n')
    }
    if (script.includes('# vault-step:prune')) {
      return options.prune === 'fail' ? {exitCode: 1, stdout: '', stderr: 'prune failed'} : ok('VAULT_PRUNED\n')
    }
    throw new Error(`unexpected remote call: ${script}`)
  }
  /** The operator restarts or recreates a service by hand: it starts again, and reads the installed file. */
  const restart = (service: VaultService): void => {
    pending.delete(service)
  }
  return {run, calls, restart, isCaddyRunning: () => caddyRunning}
}

interface Harness {
  deps: Partial<DeployDeps>
  restart: (service: VaultService) => void
  isCaddyRunning: () => boolean
  calls: Call[]
  logs: string[]
  fetched: string[]
  events: string[]
}

function harness(options: HostOptions & {fetch?: (url: string) => Promise<Response>} = {}): Harness {
  const {run, calls, restart, isCaddyRunning} = fakeHost(options)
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
  return {deps, restart, isCaddyRunning, calls, logs, fetched, events}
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
      'snapshot-dirs',
      'file:/opt/vault/raft-snapshot',
      'file:/etc/systemd/system/vault-raft-snapshot.service',
      'file:/etc/systemd/system/vault-raft-snapshot.timer',
      'snapshot-timer',
      'file:/opt/vault/docker-compose.yaml',
      'file:/opt/vault/config/openbao.hcl',
      'file:/opt/vault/config/dex.yaml',
      'file:/opt/vault/config/Caddyfile',
      'file:/opt/vault/.env',
      'config-state:dex',
      'compose-up',
      'config-state:openbao',
      'store-state',
      'compose-up',
      'config-state:caddy',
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
      'operator raft',
      'storage/raft',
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

  it('stops and removes a Caddy that already runs while the store is uninitialised, and does not start it', async () => {
    const h = harness({states: ['uninitialized', 'uninitialized'], caddyRunning: true})
    const result = await deploy({env: ENV, deps: h.deps})

    const order = steps(h.calls)
    expect(order).toContain('edge-stop')
    expect(order.indexOf('edge-stop')).toBeGreaterThan(order.indexOf('store-state'))
    const stop = h.calls.find(call => call.script.includes('# vault-step:edge-stop'))
    expect(stop?.script).toContain('rm -sf caddy')
    expect(stop?.script).toContain('publish=443')
    expect(h.isCaddyRunning()).toBe(false)
    expect(h.calls.some(call => call.script.includes('--profile edge') && call.script.includes('up -d'))).toBe(false)
    expect(h.fetched).toEqual([])
    expect(result).toMatchObject({state: 'uninitialized', edgeStarted: false})
  })

  it('stops a Caddy that already runs when the store state cannot be read, then fails the deploy', async () => {
    const h = harness({states: ['sealed', 'sealed'], caddyRunning: true, failOnce: ['store-state']})
    await expect(deploy({env: ENV, deps: h.deps})).rejects.toThrow('read the store state failed')

    const order = steps(h.calls)
    expect(order.indexOf('edge-stop')).toBeGreaterThan(order.indexOf('store-state'))
    expect(h.isCaddyRunning()).toBe(false)
    expect(h.calls.some(call => call.script.includes('--profile edge') && call.script.includes('up -d'))).toBe(false)
  })

  it('stops Caddy when the store answers with something that proves no state, then fails the deploy', async () => {
    const h = harness({caddyRunning: true})
    const inner = h.deps.run
    if (inner === undefined) throw new Error('no runner')
    const run: typeof inner = async (argv, options) => {
      const script = String(argv.at(-1))
      if (script.includes('# vault-step:store-state')) return ok('{"initialized":true}\nVAULT_STATE_BODY\n')
      return inner(argv, options)
    }
    await expect(deploy({env: ENV, deps: {...h.deps, run}})).rejects.toThrow('unrecognised store state')
    expect(h.isCaddyRunning()).toBe(false)
  })

  it('stops Caddy when the final read of the store state fails after Caddy started, then fails the deploy', async () => {
    const h = harness({states: ['sealed', 'sealed'], caddyRunning: true})
    const inner = h.deps.run
    if (inner === undefined) throw new Error('no runner')
    let reads = 0
    const run: typeof inner = async (argv, options) => {
      if (String(argv.at(-1)).includes('# vault-step:store-state')) {
        reads += 1
        if (reads === 2) return {exitCode: 1, stdout: '', stderr: 'connection refused'}
      }
      return inner(argv, options)
    }
    await expect(deploy({env: ENV, deps: {...h.deps, run}})).rejects.toThrow('read the store state failed')

    const order = steps(h.calls)
    expect(reads).toBe(2)
    expect(order.lastIndexOf('edge-stop')).toBeGreaterThan(order.lastIndexOf('store-state'))
    expect(h.isCaddyRunning()).toBe(false)
  })

  it('stops Caddy and fails when the final read says the store is uninitialised after Caddy started', async () => {
    const h = harness({states: ['sealed', 'uninitialized'], caddyRunning: true})
    await expect(deploy({env: ENV, deps: h.deps})).rejects.toThrow('uninitialised after Caddy started')

    const order = steps(h.calls)
    expect(order.lastIndexOf('edge-stop')).toBeGreaterThan(order.lastIndexOf('store-state'))
    expect(h.isCaddyRunning()).toBe(false)
    // No public request: the route is down.
    expect(h.fetched).toEqual([])
  })

  it('applies one guard to both reads: an uninitialised store that never had an edge is not an error', async () => {
    const h = harness({states: ['uninitialized', 'uninitialized'], caddyRunning: false})
    const result = await deploy({env: ENV, deps: h.deps})

    expect(result).toMatchObject({state: 'uninitialized', edgeStarted: false})
    expect(h.isCaddyRunning()).toBe(false)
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

  it('recreates a Dex whose config is pending before it waits for its health, and succeeds once it is healthy', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['dex.yaml'], dexUnhealthy: true})
    await expect(deploy({env: ENV, deps: h.deps})).resolves.toMatchObject({state: 'sealed'})

    const ups = h.calls.filter(call => call.script.includes('# vault-step:compose-up'))
    expect(ups[0]?.script).toContain('--force-recreate --no-deps dex')
    expect(ups[1]?.script).not.toContain('--force-recreate')
    expect(steps(h.calls).indexOf('config-state:dex')).toBeLessThan(steps(h.calls).indexOf('compose-up'))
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
    expect(h.logs.join('\n')).toMatch(/openbao\.hcl on the host is newer.*seal/i)
  })

  it('reports no pending OpenBao config when the file is unchanged', async () => {
    const result = await deploy({env: ENV, deps: harness().deps})
    expect(result.openbaoConfigPending).toBe(false)
  })

  it('puts a remote deadline on the image prune too', async () => {
    const h = harness()
    await deploy({env: ENV, deps: h.deps})
    expect(h.calls.find(call => call.script.includes('# vault-step:prune'))?.script).toContain(
      'timeout 120 docker image prune -af',
    )
  })

  it('treats a failed image prune as a warning, not a failure', async () => {
    const h = harness({prune: 'fail'})
    await deploy({env: ENV, deps: h.deps})
    expect(h.logs.join('\n')).toContain('Image prune failed')
  })
})

describe('deploy: a retry applies what an earlier run installed', () => {
  const recreations = (calls: readonly Call[], service: string): number =>
    calls.filter(call => call.script.includes(`--force-recreate --no-deps ${service}`)).length

  it('recreates Dex on the retry, with unchanged files, when the first run failed after installing dex.yaml', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['dex.yaml'], failOnce: ['config-state:dex']})
    await expect(deploy({env: ENV, deps: h.deps})).rejects.toThrow('read the dex config state failed')
    expect(recreations(h.calls, 'dex')).toBe(0)

    const first = h.calls.length
    await deploy({env: ENV, deps: h.deps})
    const retry = h.calls.slice(first)
    // Nothing changed on the host this time, and the config is still applied.
    expect(retry.some(call => /vault-step:file:\S+/.test(call.script))).toBe(true)
    expect(recreations(retry, 'dex')).toBe(1)
  })

  it('recreates Caddy on the retry when the first run failed between installing the Caddyfile and recreating Caddy', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['Caddyfile'], failOnce: ['config-state:caddy']})
    await expect(deploy({env: ENV, deps: h.deps})).rejects.toThrow('read the caddy config state failed')
    expect(recreations(h.calls, 'caddy')).toBe(0)

    const first = h.calls.length
    await deploy({env: ENV, deps: h.deps})
    expect(recreations(h.calls.slice(first), 'caddy')).toBe(1)
  })

  it('does not recreate again once the recreation has happened: an unchanged, applied config is left alone', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['dex.yaml', 'Caddyfile']})
    await deploy({env: ENV, deps: h.deps})
    expect(recreations(h.calls, 'dex')).toBe(1)
    expect(recreations(h.calls, 'caddy')).toBe(1)

    const first = h.calls.length
    await deploy({env: ENV, deps: h.deps})
    expect(recreations(h.calls.slice(first), 'dex')).toBe(0)
    expect(recreations(h.calls.slice(first), 'caddy')).toBe(0)
  })

  it('does not recreate Caddy for a Caddyfile it has just started with', async () => {
    const h = harness({states: ['sealed', 'sealed'], changed: ['Caddyfile'], caddyRunning: false})
    await deploy({env: ENV, deps: h.deps})
    expect(recreations(h.calls, 'caddy')).toBe(0)
  })

  it('keeps warning about openbao.hcl on every run until OpenBao has been restarted, and never restarts it itself', async () => {
    const h = harness({states: ['unsealed', 'unsealed'], changed: ['openbao.hcl']})
    const warned = (from: number): boolean =>
      h.logs.slice(from).some(line => /openbao\.hcl/.test(line) && /seal/i.test(line))

    expect((await deploy({env: ENV, deps: h.deps})).openbaoConfigPending).toBe(true)
    expect(warned(0)).toBe(true)

    // The retry: the file is already installed and unchanged, and the running OpenBao has still not loaded it.
    let mark = h.logs.length
    expect((await deploy({env: ENV, deps: h.deps})).openbaoConfigPending).toBe(true)
    expect(warned(mark)).toBe(true)

    // The operator restarts OpenBao: the warning stops.
    h.restart('openbao')
    mark = h.logs.length
    expect((await deploy({env: ENV, deps: h.deps})).openbaoConfigPending).toBe(false)
    expect(warned(mark)).toBe(false)

    expect(recreations(h.calls, 'openbao')).toBe(0)
    expect(h.calls.some(call => /restart\s+openbao/.test(call.script))).toBe(false)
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

async function deployWithTrust(
  answers: string[],
  caFetch?: (url: string) => Promise<Response>,
  extra: Partial<Pick<Parameters<typeof deploy>[0] & object, 'offlineKit'>> & {knownHostsFile?: string} = {},
) {
  const h = harness({states: ['unsealed', 'unsealed']})
  const queue = [...answers]
  const trust: Call[] = []
  const base = h.deps.run
  if (base === undefined) throw new Error('harness gives a runner')
  const all: (readonly string[])[] = []
  const timeline: string[] = []
  const wrapped: Runner = async (argv, options) => {
    all.push(argv)
    if (argv.at(-1) === 'sh -s') {
      timeline.push('trust')
      trust.push({script: 'sh -s', argv, stdin: options?.stdin})
      return ok(queue.shift() ?? '')
    }
    return base(argv, options)
  }
  const baseFetch = h.deps.fetch
  if (baseFetch === undefined) throw new Error('harness gives a fetch')
  const timedFetch: typeof baseFetch = async (url, init) => {
    if (String(url).includes('/v1/sys/seal-status')) timeline.push('route')
    return baseFetch(url, init)
  }
  const fetched: string[] = []
  const caTrust =
    caFetch === undefined
      ? undefined
      : {
          fetch: async (url: string) => {
            fetched.push(url)
            return caFetch(url)
          },
        }
  const outcome = await deploy({
    env: ENV,
    deps: {
      ...h.deps,
      run: wrapped,
      fetch: timedFetch,
      ...(extra.knownHostsFile === undefined ? {} : {knownHostsFile: extra.knownHostsFile}),
    },
    ...(extra.offlineKit === undefined ? {} : {offlineKit: extra.offlineKit}),
    ...(caTrust === undefined ? {} : {caTrust}),
  }).then(
    result => ({result, error: undefined}),
    (error: unknown) => ({result: undefined, error}),
  )
  return {trust, fetched, h, all, timeline, ...outcome}
}

describe('deploy: CA trust reconcile', () => {
  const CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl vault-ssh-ca'

  it('an offline kit run leaves host trust alone and never reaches for the store, even when given the option', async () => {
    const {trust, fetched, h, all, error} = await deployWithTrust(
      [
        'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
        'INFRA_CA_TRUST_UNCHANGED\n',
      ],
      async () => {
        throw new Error('the offline kit run must not fetch the store’s CA key')
      },
      {offlineKit: true, knownHostsFile: '/repo/.github/known_hosts'},
    )
    expect(error).toBeUndefined()
    // No CA key fetch, no trust script on the host, and nothing in any ssh argv that touches trust files.
    expect(fetched).toEqual([])
    expect(h.fetched.some(url => url.includes('/v1/ssh/public_key'))).toBe(false)
    expect(trust).toHaveLength(0)
    expect(all.some(argv => argv.join(' ').match(/TrustedUserCAKeys|sshd_config|trusted_user_ca/))).toBe(false)
    expect(h.logs.filter(line => line.includes('host trust was left alone'))).toHaveLength(1)
  })

  it('an ordinary run still reconciles trust', async () => {
    const {trust, error} = await deployWithTrust(
      [
        'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
        'INFRA_CA_TRUST_UNCHANGED\n',
      ],
      async () => new Response(CA_KEY),
      {offlineKit: false},
    )
    expect(error).toBeUndefined()
    expect(trust).toHaveLength(2)
  })

  it('leaves the host alone unless the deploy is given the option', async () => {
    const {trust, error} = await deployWithTrust([])
    expect(error).toBeUndefined()
    expect(trust).toHaveLength(0)
  })

  it('reads the key from the store being deployed, and for a host that trusts the CA runs the script last as root', async () => {
    const {trust, fetched, h, error} = await deployWithTrust(
      [
        'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
        'INFRA_CA_TRUST_UNCHANGED\n',
      ],
      async () => new Response(CA_KEY),
    )
    expect(error).toBeUndefined()
    expect(fetched).toEqual(['https://vault.example.test/v1/ssh/public_key'])
    expect(trust).toHaveLength(2)
    expect(trust[1]?.argv).toContain('root@vault.example.test')
    expect(trust[1]?.stdin).toContain('TrustedUserCAKeys')
    expect(trust[1]?.stdin).not.toMatch(/authorized_keys/)
    expect(h.logs.join('\n')).toContain('UNCHANGED')
    // After the public-route check, so after the store is known to answer.
    expect(h.fetched.at(-1)).toContain('/v1/sys/seal-status')
  })

  it('reuses the deploy session and its control socket for the reconcile, after the public-route check', async () => {
    const {trust, h, all, timeline, error} = await deployWithTrust(
      [
        'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
        'INFRA_CA_TRUST_UNCHANGED\n',
      ],
      async () => new Response(CA_KEY),
    )
    expect(error).toBeUndefined()
    // One control directory, one identity: the reconcile opened no second session.
    expect(h.events.filter(event => event === 'control-cleanup')).toHaveLength(1)
    const sockets = new Set(all.map(argv => argv.find(arg => arg.startsWith('ControlPath='))))
    expect(sockets.size).toBe(1)
    expect(trust).toHaveLength(2)
    // The route answers before trust is touched.
    expect(timeline.indexOf('route')).toBeGreaterThanOrEqual(0)
    expect(timeline.indexOf('route')).toBeLessThan(timeline.indexOf('trust'))
  })

  it('skips a host that does not trust the CA yet', async () => {
    const {trust, error} = await deployWithTrust(
      ['INFRA_CA_KEY_ABSENT\nINFRA_CA_DROPIN_ABSENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n'],
      async () => new Response(CA_KEY),
    )
    expect(error).toBeUndefined()
    expect(trust).toHaveLength(1)
  })

  it('never stops a deploy because the store gave no key (a sealed store, for one)', async () => {
    const {trust, error} = await deployWithTrust([], async () => new Response('', {status: 503}))
    expect(error).toBeUndefined()
    expect(trust).toHaveLength(0)
  })

  it('fails the run when the script reports a failure', async () => {
    const {error} = await deployWithTrust(
      [
        'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
        'INFRA_SSHD_INVALID\n',
      ],
      async () => new Response(CA_KEY),
    )
    expect(error instanceof Error ? error.message : '').toContain('CA trust (vault) failed')
  })
})

describe('deploy: a certificate run', () => {
  const sshArgvs = (calls: readonly Call[]): (readonly string[])[] => calls.map(call => call.argv).filter(isSshChild)

  it('gives every ssh, the close of the shared connection included, the issued identity and no user config, agent or static key', async () => {
    const cert = makeCertDir()
    try {
      const h = harness()
      await deploy({env: {...ENV, SSH_AUTH_SOCK: ''}, deps: h.deps, sshCertDir: cert.dir})
      const argvs = sshArgvs(h.calls)
      expect(argvs.length).toBeGreaterThan(8)
      for (const argv of argvs) expectCertArgv(argv, cert.dir, '/tmp/vt-cm-test')
    } finally {
      cert.cleanup()
    }
  })

  it('needs no agent and no static key: the certificate is the SSH context', async () => {
    const cert = makeCertDir()
    try {
      const {SSH_AUTH_SOCK: _agent, ...withoutAgent} = ENV
      await expect(deploy({env: withoutAgent, deps: harness().deps, sshCertDir: cert.dir})).resolves.toBeDefined()
    } finally {
      cert.cleanup()
    }
  })

  it('leaves the argv of a run with no certificate directory as it was', async () => {
    const h = harness()
    await deploy({env: ENV, deps: h.deps})
    for (const argv of sshArgvs(h.calls)) {
      expect(argv).not.toContain('-F')
      expect(argv.join(' ')).not.toContain('IdentityAgent')
    }
  })

  it('stops before any ssh when the certificate directory is unusable', async () => {
    const h = harness()
    await expect(deploy({env: ENV, deps: h.deps, sshCertDir: '/nonexistent/x'})).rejects.toThrow('INFRA_SSH_CERT_DIR')
    expect(h.calls).toHaveLength(0)
  })
})

describe('deploy: an offline kit run', () => {
  const sshArgvs = (calls: readonly Call[]): (readonly string[])[] => calls.map(call => call.argv).filter(isSshChild)
  const PINNED = '/repo/.github/known_hosts'

  it('gives every ssh the kit key alone: no user config, no agent, pinned host keys, no shared connection', async () => {
    const h = harness()
    await deploy({
      env: {...ENV, VAULT_SSH_KEY: 'kit-key-bytes'},
      deps: {...h.deps, knownHostsFile: PINNED},
      offlineKit: true,
    })
    const argvs = sshArgvs(h.calls)
    expect(argvs.length).toBeGreaterThan(8)
    for (const argv of argvs) {
      expect(argv.slice(0, 3)).toEqual(['ssh', '-F', '/dev/null'])
      expect(argv).toContain('IdentitiesOnly=yes')
      expect(argv).toContain('IdentityAgent=none')
      expect(argv).toContain('StrictHostKeyChecking=yes')
      expect(argv).toContain(`UserKnownHostsFile=${PINNED}`)
      expect(argv).toContain('ControlMaster=no')
      expect(argv.some(arg => arg.startsWith('ControlPath='))).toBe(false)
    }
    expect(h.events).toContain('identity-cleanup')
  })

  it('with no kit key, the agent is the identity, still with no user config and no shared connection', async () => {
    const h = harness()
    await deploy({env: ENV, deps: {...h.deps, knownHostsFile: PINNED}, offlineKit: true})
    for (const argv of sshArgvs(h.calls)) {
      expect(argv.slice(0, 3)).toEqual(['ssh', '-F', '/dev/null'])
      expect(argv).not.toContain('IdentityAgent=none')
      expect(argv).toContain('ControlMaster=no')
    }
  })

  it('stops before any ssh without the pinned known_hosts', async () => {
    const h = harness()
    await expect(deploy({env: ENV, deps: h.deps, offlineKit: true})).rejects.toThrow('pinned known_hosts')
    expect(h.calls).toHaveLength(0)
  })

  it('refuses to be mixed with a certificate directory, before any ssh', async () => {
    const cert = makeCertDir()
    try {
      const h = harness()
      await expect(
        deploy({env: ENV, deps: {...h.deps, knownHostsFile: PINNED}, offlineKit: true, sshCertDir: cert.dir}),
      ).rejects.toThrow('offline kit')
      expect(h.calls).toHaveLength(0)
    } finally {
      cert.cleanup()
    }
  })
})
