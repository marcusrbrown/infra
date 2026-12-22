import type {Runner, RunResult} from '../src/remote'
import type {ProvisionDeps, ProvisionInput} from './provision'

import {Buffer} from 'node:buffer'
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {afterAll, beforeEach, describe, expect, it} from 'bun:test'

import {readInputs} from '../src/deploy'
import {VAULT_DATA_DIRS, VAULT_SENTINEL_PATH, VAULT_VOLUME_MOUNT} from '../src/host'
import {
  buildProvisionInput,
  childEnv,
  chooseRevealSink,
  FIREWALL_INBOUND_RULES,
  fsProbeScript,
  hardeningFiles,
  hostKeyInstructions,
  mkfsScript,
  parseInboundRules,
  parseInitOutput,
  parseProvisionArgs,
  restoreCheckScript,
  restoreMountScript,
  restoreVolumeCountScript,
  rulePortsCover,
  runProvision,
  SIGNATURE_PROBE,
  validateRequiredEnv,
} from './provision'

const SHARE = 'c2hhcmUtZm9yLXRlc3RzLW9ubHktMDAwMDAwMDAwMDAwMDAwMA=='
const ROOT_TOKEN = 's.rootTokenForTestsOnly000000'
const GITHUB_SECRET = 'github-secret-value-0000000000000000'
const OIDC_SECRET = 'oidc-secret-value-1111111111111111'
const IP = '203.0.113.10'
const REHEARSAL_KNOWN_HOSTS = '/tmp/vault-rehearsal-test/known_hosts'
const HOST = 'vault.example.test'

const ok = (stdout: string): RunResult => ({exitCode: 0, stdout, stderr: ''})

const INIT_OUTPUT = JSON.stringify({unseal_keys_b64: [SHARE], unseal_keys_hex: ['abcd'], root_token: ROOT_TOKEN})

interface WorldOptions {
  droplet?: 'missing' | 'exists'
  volume?: 'missing' | 'free' | 'attached' | 'elsewhere'
  /** The name of the volume provisioning is asked for. Default: `vault-data`. */
  volumeName?: string
  /** The original `vault-data` volume, still attached to the old droplet 7 (a restore keeps it for rollback). */
  originalVolume?: boolean
  /** Rules the firewall already has: `none` means no firewall yet. */
  firewall?: 'none' | 'ssh-only' | 'ssh-and-443'
  /** The store state the host reports after the stack starts. */
  state?: 'uninitialized' | 'sealed' | 'unsealed' | 'inconclusive'
  init?: 'ok' | 'fail' | 'two-shares' | 'garbage'
  filesystem?: 'none' | 'ext4' | 'blkid-error'
  /** Whether a terminal can show the offline kit. Default: it can. */
  terminal?: 'ok' | 'none'
  /** A Caddy container already running when provisioning starts. `stuck` survives its removal. */
  edge?: 'absent' | 'running' | 'stuck'
  dns?: string[]
  confirm?: boolean
  /** A 443 add-rules that the read-back does not show. */
  firewallIgnoresOpen?: boolean
  /** A remove-rules that the read-back does not show. */
  firewallIgnoresClose?: boolean
  /** What the restore probe reports about the attached volume. Default: its UUID matches. */
  restoreProbe?: 'match' | 'mismatch' | 'unreadable' | 'blank' | 'garbage' | 'extra-volumes'
  /** The original `vault-data` volume attached to this same droplet (a restore run on the old droplet). */
  originalAttached?: boolean
  /** The firewall IDs `list-by-droplet` reports. Default: `fw-1`, the firewall the world creates. */
  attachedFirewalls?: string[]
  /** What the host says about `/mnt/vault` before the mount, and after it. Default: not mounted, then the right device. */
  restoreMount?: {before?: 'absent' | 'other-device' | 'unknown'; after?: 'verified' | 'other-device' | 'not-mounted'}
  /** The droplet and firewall names provisioning is asked for. Default: `vault` and `vault-fw`. */
  dropletName?: string
  firewallName?: string
  /** A live production `vault` droplet and `vault-fw` firewall (ID `fw-prod`) beside the ones under test. */
  production?: boolean
}

function world(options: WorldOptions = {}) {
  const calls: {argv: readonly string[]; stdin: string | undefined; label: string}[] = []
  const logs: string[] = []
  const revealed: string[] = []
  const events: string[] = []
  const pins: {domain: string; ip: string; path: string; ipOnly: boolean | undefined}[] = []
  const lookups: string[] = []
  const state = {
    droplet: (options.droplet ?? 'missing') === 'exists',
    volume: options.volume ?? 'missing',
    firewall: options.firewall ?? 'none',
    store: options.state ?? 'uninitialized',
    edgeRunning: (options.edge ?? 'absent') !== 'absent',
  }

  const inboundText = (): string =>
    state.firewall === 'ssh-and-443'
      ? 'protocol:tcp,ports:22,address:0.0.0.0/0,address:::/0 protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0'
      : 'protocol:tcp,ports:22,address:0.0.0.0/0,address:::/0'

  const volumeRows = (): string =>
    JSON.stringify([
      ...(options.originalVolume === true || options.originalAttached === true
        ? [
            {
              id: 'vol-0',
              name: 'vault-data',
              description: '',
              droplet_ids: [options.originalAttached === true ? 4242 : 7],
            },
          ]
        : []),
      ...(state.volume === 'missing'
        ? []
        : [
            {
              id: 'vol-1',
              name: options.volumeName ?? 'vault-data',
              description: '',
              droplet_ids: state.volume === 'attached' ? [4242] : state.volume === 'elsewhere' ? [7] : [],
            },
          ]),
    ])

  const dropletName = options.dropletName ?? 'vault'
  const firewallName = options.firewallName ?? 'vault-fw'

  function doctl(args: readonly string[]): RunResult {
    const key = args.slice(0, 3).join(' ')
    switch (key) {
      case 'compute droplet list':
        return ok(
          [...(options.production === true ? ['vault'] : []), ...(state.droplet ? [dropletName] : [])].join('\n'),
        )
      case 'compute droplet create':
        if (args[3] !== dropletName) throw new Error(`unexpected droplet create for ${args[3]}`)
        state.droplet = true
        return ok('')
      case 'compute droplet get':
        if (args[3] !== dropletName) throw new Error(`unexpected droplet get for ${args[3]}`)
        return ok(args.includes('ID') ? '4242\n' : `${IP}\n`)
      case 'compute volume list':
        return ok(volumeRows())
      case 'compute volume create':
        state.volume = 'free'
        return ok('')
      case 'compute volume-action attach':
        state.volume = 'attached'
        return ok('')
      case 'compute firewall list':
        return ok(
          [
            ...(options.production === true ? ['fw-prod vault-fw'] : []),
            ...(state.firewall === 'none' ? [] : [`fw-1 ${firewallName}`]),
          ].join('\n'),
        )
      case 'compute firewall create':
        if (args[args.indexOf('--name') + 1] !== firewallName) throw new Error('unexpected firewall create name')
        state.firewall = 'ssh-only'
        return ok('')
      case 'compute firewall list-by-droplet':
        return ok((options.attachedFirewalls ?? ['fw-1']).map(id => `${id}\n`).join(''))
      case 'compute firewall get':
        if (args[3] === 'fw-prod') throw new Error('production firewall read')
        return ok(`${inboundText()}\n`)
      case 'compute firewall add-rules':
        if (args[3] === 'fw-prod') throw new Error('production firewall changed')
        if (options.firewallIgnoresOpen !== true) state.firewall = 'ssh-and-443'
        return ok('')
      case 'compute firewall remove-rules':
        if (args[3] === 'fw-prod') throw new Error('production firewall changed')
        if (options.firewallIgnoresClose !== true) state.firewall = 'ssh-only'
        return ok('')
      case 'compute firewall add-droplets':
        if (args[3] === 'fw-prod') throw new Error('production firewall changed')
        return ok('')
      default:
        throw new Error(`unexpected doctl call: ${args.join(' ')}`)
    }
  }

  function remote(argv: readonly string[], stdin: string | undefined): RunResult {
    const script = String(argv.at(-1))
    if (argv.includes('-O')) return ok('')
    if (script === 'echo ready') return ok('ready\n')
    if (script.includes('# vault-step:swap')) return ok('VAULT_SWAP_UNCHANGED\n')
    const file = /# vault-step:file:(\S+)/.exec(script)?.[1]
    if (file !== undefined) return ok('VAULT_FILE_CHANGED\n')
    if (script.includes('# vault-step:fs-probe')) {
      if (options.filesystem === 'blkid-error') return {exitCode: 1, stdout: 'VAULT_BLKID_FAILED\n', stderr: ''}
      return ok(options.filesystem === 'ext4' ? 'VAULT_FS_EXT4\n' : 'VAULT_FS_NONE\n')
    }
    if (script.includes('# vault-step:edge-stop')) {
      if (options.edge === 'stuck') return {exitCode: 1, stdout: 'VAULT_EDGE_STILL_UP\n', stderr: ''}
      state.edgeRunning = false
      return ok('VAULT_EDGE_DOWN\n')
    }
    if (script.includes('# vault-step:restore-probe')) {
      switch (options.restoreProbe ?? 'match') {
        case 'mismatch':
          return {exitCode: 1, stdout: 'VAULT_UUID_MISMATCH\n', stderr: ''}
        case 'unreadable':
          return {exitCode: 1, stdout: 'VAULT_UUID_UNREADABLE\n', stderr: ''}
        case 'blank':
          return {exitCode: 1, stdout: 'VAULT_FS_NONE\n', stderr: ''}
        case 'garbage':
          return ok('something else\n')
        case 'extra-volumes':
          return {exitCode: 1, stdout: 'VAULT_VOLUME_COUNT\n', stderr: ''}
        default:
          return ok('VAULT_UUID_MATCH\n')
      }
    }
    if (script.includes('# vault-step:restore-mount-guard')) {
      switch (options.restoreMount?.before ?? 'absent') {
        case 'other-device':
          return {exitCode: 1, stdout: 'VAULT_MOUNT_OTHER_DEVICE\n', stderr: ''}
        case 'unknown':
          return {exitCode: 1, stdout: 'VAULT_MOUNT_SOURCE_UNKNOWN\n', stderr: ''}
        default:
          return ok('VAULT_MOUNT_ABSENT\n')
      }
    }
    if (script.includes('# vault-step:restore-mount-verify')) {
      switch (options.restoreMount?.after ?? 'verified') {
        case 'other-device':
          return {exitCode: 1, stdout: 'VAULT_MOUNT_OTHER_DEVICE\n', stderr: ''}
        case 'not-mounted':
          return {exitCode: 1, stdout: 'VAULT_NOT_MOUNTED\n', stderr: ''}
        default:
          return ok('VAULT_MOUNT_VERIFIED\n')
      }
    }
    if (script.includes('# vault-step:verify-volume')) return ok('VAULT_VOLUME_OK\n')
    if (script.includes('# vault-step:services-stop')) return ok('VAULT_SERVICES_STOPPED\n')
    if (script.includes('# vault-step:mkfs')) return ok('VAULT_MKFS_DONE\n')
    if (script.includes('# vault-step:mount')) return ok('VAULT_MOUNT_DONE\n')
    if (script.includes('# vault-step:sentinel')) return ok('VAULT_SENTINEL_CREATED\n')
    if (script.includes('# vault-step:data-dirs')) return ok('VAULT_DIRS_OK\n')
    if (script.includes('# vault-step:docker-check')) return ok('VAULT_DOCKER_OK\n')
    if (script.includes('# vault-step:compose-up')) return ok('VAULT_COMPOSE_UP\n')
    if (script.includes('# vault-step:store-state')) {
      if (state.store === 'inconclusive')
        return {exitCode: 22, stdout: '', stderr: 'curl: (22) The requested URL returned error'}
      return ok(
        `${JSON.stringify({initialized: state.store !== 'uninitialized', sealed: state.store !== 'unsealed'})}\nVAULT_STATE_BODY\n`,
      )
    }
    if (script.includes('# vault-step:init')) {
      if (options.init === 'fail') return {exitCode: 1, stdout: '', stderr: 'ssh: connection reset'}
      if (options.init === 'garbage') return ok('not json at all')
      state.store = 'sealed'
      if (options.init === 'two-shares') {
        return ok(JSON.stringify({unseal_keys_b64: [SHARE, SHARE], root_token: ROOT_TOKEN}))
      }
      return ok(INIT_OUTPUT)
    }
    throw new Error(`unexpected remote call: ${script} (stdin ${stdin === undefined ? 'none' : 'present'})`)
  }

  const run: Runner = async (argv, runOptions) => {
    const stdin = runOptions?.stdin
    const [command] = argv
    let label: string
    let result: RunResult
    if (command === 'doctl') {
      label = `doctl ${argv.slice(1, 4).join(' ')}`
      result = doctl(argv.slice(1))
    } else if (command === 'ssh-keygen') {
      label = 'ssh-keygen'
      result = ok('256 SHA256:testfingerprint root@vault (ED25519)\n')
    } else if (command === 'ssh') {
      const script = String(argv.at(-1))
      label = argv.includes('-O') ? 'ssh -O exit' : `ssh ${/# vault-step:(\S+)/.exec(script)?.[1] ?? 'unknown'}`
      result = remote(argv, stdin)
    } else {
      throw new Error(`unexpected command: ${argv.join(' ')}`)
    }
    calls.push({argv, stdin, label})
    events.push(label)
    return result
  }

  const deps: ProvisionDeps = {
    run,
    materializeIdentity: () => ({path: '/tmp/identity', cleanup: () => events.push('identity-cleanup')}),
    makeControlDir: () => ({path: '/tmp/vt-cm-test', cleanup: () => events.push('control-cleanup')}),
    getSshFingerprint: async () => 'aa:bb:cc',
    waitForSsh: async () => {
      events.push('wait-for-ssh')
    },
    hostKeysPinned: () => false,
    pinHostKeys: async (domain, ip, path, pinOptions) => {
      events.push('pin-host-keys')
      pins.push({domain, ip, path, ipOnly: pinOptions.ipOnly})
    },
    makeKnownHostsFile: () => REHEARSAL_KNOWN_HOSTS,
    readKnownHosts: () =>
      `# vault droplet (${IP} / ${HOST})\nvault.example.test ssh-ed25519 AAAAtest\n# vault rehearsal droplet (${IP})\n|1|hash== ssh-ed25519 AAAAtest\n`,
    confirmHostKey: async () => {
      events.push('confirm-host-key')
      return options.confirm ?? true
    },
    lookupHost: async host => {
      lookups.push(host)
      return options.dns ?? [IP]
    },
    sleep: async () => {},
    log: line => {
      logs.push(line)
    },
    openRevealSink: () => {
      events.push('open-reveal-sink')
      if (options.terminal === 'none') return undefined
      return {
        write: text => {
          revealed.push(text)
          events.push('reveal')
        },
        close: () => {
          events.push('reveal-close')
        },
      }
    },
  }

  return {deps, calls, logs, revealed, events, state, pins, lookups}
}

const INPUT: ProvisionInput = {
  host: HOST,
  privateKey: undefined,
  knownHostsPath: '/repo/.github/known_hosts',
  sshKeyName: 'fro-bot-vault',
  remoteUser: 'root',
  dropletName: 'vault',
  firewallName: 'vault-fw',
  volumeName: 'vault-data',
  restoreUuid: undefined,
  stack: {githubClientId: 'Iv1.testclientid0001', githubClientSecret: GITHUB_SECRET, oidcClientSecret: OIDC_SECRET},
}

const labels = (w: ReturnType<typeof world>): string[] => w.calls.map(call => call.label)
const indexOf = (w: ReturnType<typeof world>, label: string): number => labels(w).indexOf(label)

/** Any ssh that runs a step. Closing a master (`-O exit`) opens no connection, so it does not count. */
const ranRemoteStep = (w: ReturnType<typeof world>): boolean =>
  w.calls.some(call => call.argv[0] === 'ssh' && !call.argv.includes('-O'))

describe('arguments and environment', () => {
  it('runs a provision by default, or reports whether the droplet exists', () => {
    expect(parseProvisionArgs([])).toEqual({kind: 'provision'})
    expect(parseProvisionArgs(['--check-exists'])).toEqual({kind: 'check-exists'})
  })

  it('rejects any other argument: a typo never becomes a mutating run', () => {
    expect(() => parseProvisionArgs(['--force'])).toThrow('Unknown provision argument(s): --force')
    expect(() => parseProvisionArgs(['--check-exists', '--nope'])).toThrow('--nope')
  })

  it('lists the missing inputs by name', () => {
    expect(validateRequiredEnv({})).toEqual([
      'DIGITALOCEAN_ACCESS_TOKEN',
      'VAULT_HOST',
      'VAULT_DEX_GITHUB_CLIENT_ID',
      'VAULT_DEX_GITHUB_CLIENT_SECRET',
      'VAULT_OIDC_CLIENT_SECRET',
    ])
    expect(
      validateRequiredEnv({
        DIGITALOCEAN_ACCESS_TOKEN: 'x',
        VAULT_HOST: 'x',
        VAULT_DEX_GITHUB_CLIENT_ID: 'x',
        VAULT_DEX_GITHUB_CLIENT_SECRET: 'x',
        VAULT_OIDC_CLIENT_SECRET: 'x',
      }),
    ).toEqual([])
  })
})

describe('stack inputs', () => {
  const env = {
    VAULT_HOST: HOST,
    VAULT_DEX_GITHUB_CLIENT_ID: 'Iv1.testclientid0001',
    VAULT_DEX_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
    VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
  }

  it('are validated before any cloud resource or host is touched: a $ or a newline stops the run with no call at all', async () => {
    for (const bad of ['dollar$0000000000000000000000000', 'new\nline0000000000000000000000']) {
      const w = world()
      const error = await runProvision({...INPUT, stack: {...INPUT.stack, oidcClientSecret: bad}}, w.deps).catch(
        (error_: unknown) => error_,
      )
      expect(String(error), JSON.stringify(bad)).toContain('VAULT_OIDC_CLIENT_SECRET')
      expect(String(error), JSON.stringify(bad)).not.toContain(bad)
      expect(w.calls, JSON.stringify(bad)).toHaveLength(0)
    }
  })

  it('are accepted or rejected exactly as the deploy does, value for value', () => {
    const values = [
      OIDC_SECRET,
      'YmFzZTY0LXBhZGRlZC1zZWNyZXQtMDAwMDAwMDA=',
      `  ${OIDC_SECRET}  `,
      'dollar$0000000000000000000000000',
      'new\nline0000000000000000000000',
      'has space 000000000000000000000',
      'hash#0000000000000000000000000000',
      'short',
      '',
      'x'.repeat(200),
    ]
    for (const value of values) {
      const vars = {...env, VAULT_OIDC_CLIENT_SECRET: value}
      const settle = (run: () => string): string => {
        try {
          return run()
        } catch {
          return 'rejected'
        }
      }
      const provisioned = settle(() => buildProvisionInput(vars).stack.oidcClientSecret)
      const deployed = settle(() => readInputs({...vars, SSH_AUTH_SOCK: '/tmp/agent.sock'}).oidcClientSecret)
      expect(provisioned, JSON.stringify(value)).toBe(deployed)
    }
    expect(
      buildProvisionInput({...env, VAULT_OIDC_CLIENT_SECRET: 'YmFzZTY0LXBhZGRlZC1zZWNyZXQtMDAwMDAwMDA='}).stack
        .oidcClientSecret,
    ).toBe('YmFzZTY0LXBhZGRlZC1zZWNyZXQtMDAwMDAwMDA=')
  })
})

describe('the data volume name (VAULT_DATA_VOLUME)', () => {
  const env = {
    VAULT_HOST: HOST,
    VAULT_DEX_GITHUB_CLIENT_ID: 'Iv1.testclientid0001',
    VAULT_DEX_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
    VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
  }
  const RESTORE = 'vault-data-restore-20261206'

  it('defaults to vault-data when unset or blank, and takes a restore name from the family', () => {
    expect(buildProvisionInput(env).volumeName).toBe('vault-data')
    expect(buildProvisionInput({...env, VAULT_DATA_VOLUME: '  '}).volumeName).toBe('vault-data')
    expect(buildProvisionInput({...env, VAULT_DATA_VOLUME: ` ${RESTORE} `}).volumeName).toBe(RESTORE)
  })

  it('refuses a name outside the vault-data family, without echoing it', () => {
    const refusal = (name: string): string => {
      try {
        buildProvisionInput({...env, VAULT_DATA_VOLUME: name})
      } catch (error) {
        return String(error)
      }
      return ''
    }
    for (const bad of [
      'traces-data',
      'Vault-Data',
      'vault-datax',
      'vault-data-',
      'vault-data_x',
      `vault-data-${'a'.repeat(60)}`,
    ]) {
      expect(refusal(bad), bad).toContain('VAULT_DATA_VOLUME')
    }
    expect(refusal('-oProxyCommand=secret-looking-value')).not.toContain('secret-looking-value')
  })

  it('refuses a bad name before any cloud call', async () => {
    const w = world()
    await expect(runProvision({...INPUT, volumeName: 'traces-data'}, w.deps)).rejects.toThrow('VAULT_DATA_VOLUME')
    expect(w.calls).toHaveLength(0)
  })

  it('attaches the named restore volume and leaves the original alone', async () => {
    const w = world({
      volume: 'free',
      volumeName: RESTORE,
      originalVolume: true,
      droplet: 'exists',
      firewall: 'ssh-only',
      state: 'sealed',
    })
    await runProvision({...INPUT, volumeName: RESTORE, restoreUuid: '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'}, w.deps)
    const attach = w.calls.find(call => call.label.startsWith('doctl compute volume-action attach'))
    expect(attach?.argv).toContain('vol-1')
    expect(attach?.argv).not.toContain('vol-0')
    expect(labels(w)).not.toContain('doctl compute volume create')
  })

  it('refuses a non-default volume name without VAULT_RESTORE_UUID, before any cloud call: it only makes sense for a restore', async () => {
    const w = world({volumeName: RESTORE})
    await expect(runProvision({...INPUT, volumeName: RESTORE}, w.deps)).rejects.toThrow(
      /VAULT_DATA_VOLUME.*VAULT_RESTORE_UUID/s,
    )
    expect(w.calls).toHaveLength(0)
  })

  it('still takes the default name without VAULT_RESTORE_UUID', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    expect(labels(w)).toContain('doctl compute volume create')
  })

  it('probes and mounts the device of the named volume', async () => {
    const w = world({volume: 'free', volumeName: RESTORE, droplet: 'exists', firewall: 'ssh-only', state: 'sealed'})
    await runProvision({...INPUT, volumeName: RESTORE, restoreUuid: '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'}, w.deps)
    const scripts = w.calls.map(call => String(call.argv.at(-1)))
    const device = `/dev/disk/by-id/scsi-0DO_Volume_${RESTORE}`
    for (const step of ['restore-probe', 'restore-mount-guard', 'mount', 'restore-mount-verify']) {
      expect(
        scripts.find(script => script.includes(`# vault-step:${step}`)),
        step,
      ).toContain(device)
    }
  })

  it('keeps the filesystem label vault-data whatever the volume is named: it fits a 16-character label', () => {
    expect(mkfsScript(`/dev/disk/by-id/scsi-0DO_Volume_${RESTORE}`)).toContain('mkfs.ext4 -q -L vault-data "$dev"')
  })

  it('names the attached volume in the closing message', async () => {
    const w = world({volume: 'free', volumeName: RESTORE, droplet: 'exists', firewall: 'ssh-only', state: 'sealed'})
    await runProvision({...INPUT, volumeName: RESTORE, restoreUuid: '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'}, w.deps)
    expect(w.logs.join('\n')).toContain(`Volume: ${RESTORE}`)
  })
})

describe('rehearsal name overrides (VAULT_DROPLET_NAME, VAULT_FIREWALL_NAME)', () => {
  const UUID = '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'
  const RESTORE = 'vault-data-rehearsal-20261209'
  const NAMES = {dropletName: 'vault-rehearsal-20261209', firewallName: 'vault-fw-rehearsal-20261209'}
  const rehearsalInput: ProvisionInput = {...INPUT, ...NAMES, volumeName: RESTORE, restoreUuid: UUID}
  const env = {
    VAULT_HOST: HOST,
    VAULT_DEX_GITHUB_CLIENT_ID: 'Iv1.testclientid0001',
    VAULT_DEX_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
    VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
  }
  const doctlArgv = (w: ReturnType<typeof world>): (readonly string[])[] =>
    w.calls.filter(call => call.argv[0] === 'doctl').map(call => call.argv)
  const rehearsal = (options: WorldOptions = {}) =>
    world({volume: 'free', volumeName: RESTORE, state: 'sealed', production: true, ...NAMES, ...options})

  it('defaults to vault and vault-fw in the input, and in every doctl call of a first install', async () => {
    expect(buildProvisionInput(env)).toMatchObject({dropletName: 'vault', firewallName: 'vault-fw'})
    const w = world()
    await runProvision(INPUT, w.deps)
    const create = w.calls.find(call => call.label.startsWith('doctl compute droplet create'))
    expect(create?.argv.slice(1, 5)).toEqual(['compute', 'droplet', 'create', 'vault'])
    const firewall = w.calls.find(call => call.label.startsWith('doctl compute firewall create'))
    expect(firewall?.argv[firewall.argv.indexOf('--name') + 1]).toBe('vault-fw')
  })

  it('creates the droplet and firewall under the override names and touches no production resource', async () => {
    const w = rehearsal({firewall: 'none'})
    await runProvision(rehearsalInput, w.deps)

    const create = doctlArgv(w).find(argv => argv.slice(1, 4).join(' ') === 'compute droplet create')
    expect(create?.[4]).toBe(NAMES.dropletName)
    const firewall = doctlArgv(w).find(argv => argv.slice(1, 4).join(' ') === 'compute firewall create')
    expect(firewall?.[firewall.indexOf('--name') + 1]).toBe(NAMES.firewallName)
    const gets = doctlArgv(w).filter(argv => argv.slice(1, 4).join(' ') === 'compute droplet get')
    expect(gets.length).toBeGreaterThanOrEqual(2)
    for (const argv of gets) expect(argv[4]).toBe(NAMES.dropletName)
    for (const argv of doctlArgv(w)) {
      expect(argv.slice(1), argv.join(' ')).not.toContain('vault')
      expect(argv.slice(1), argv.join(' ')).not.toContain('vault-fw')
      expect(argv.slice(1), argv.join(' ')).not.toContain('fw-prod')
    }
    // The firewall created under the override is the one read back, attached and checked.
    expect(doctlArgv(w).some(argv => argv.slice(1, 4).join(' ') === 'compute firewall get' && argv[4] === 'fw-1')).toBe(
      true,
    )
    expect(labels(w)).not.toContain('doctl compute firewall add-rules --inbound-rules')
  })

  it('reuses an existing override droplet and firewall by name, and logs those names', async () => {
    const w = rehearsal({droplet: 'exists', firewall: 'ssh-only'})
    await runProvision(rehearsalInput, w.deps)

    expect(labels(w)).not.toContain('doctl compute droplet create')
    expect(labels(w)).not.toContain('doctl compute firewall create')
    const text = w.logs.join('\n')
    expect(text).toContain(`Droplet "${NAMES.dropletName}" already exists`)
    expect(text).toContain(`Cloud firewall ${NAMES.firewallName} already exists`)
    expect(
      w.calls.some(call => call.label.startsWith('doctl compute firewall add-rules')),
      'a restore never opens 443',
    ).toBe(false)
  })

  it('reads the override names from the environment, only with a restore UUID', () => {
    const vars = {
      ...env,
      VAULT_RESTORE_UUID: UUID,
      VAULT_DATA_VOLUME: RESTORE,
      VAULT_DROPLET_NAME: ` ${NAMES.dropletName} `,
      VAULT_FIREWALL_NAME: NAMES.firewallName,
    }
    expect(buildProvisionInput(vars)).toMatchObject(NAMES)
    expect(() => buildProvisionInput({...vars, VAULT_RESTORE_UUID: undefined})).toThrow('VAULT_RESTORE_UUID')
  })

  it('refuses an override without VAULT_RESTORE_UUID, before any cloud call', async () => {
    for (const input of [{dropletName: NAMES.dropletName}, {firewallName: NAMES.firewallName}]) {
      const w = world()
      await expect(runProvision({...INPUT, ...input}, w.deps), JSON.stringify(input)).rejects.toThrow(
        /VAULT_(DROPLET|FIREWALL)_NAME.*VAULT_RESTORE_UUID/s,
      )
      expect(w.calls).toHaveLength(0)
    }
  })

  it('refuses a production name or a bad name in the environment and as an input, before any cloud call', async () => {
    const base = {...env, VAULT_RESTORE_UUID: UUID, VAULT_DATA_VOLUME: RESTORE}
    for (const [variable, bad] of [
      ['VAULT_DROPLET_NAME', 'vault'],
      ['VAULT_DROPLET_NAME', 'vault-fw'],
      ['VAULT_DROPLET_NAME', 'vault-data-rehearsal'],
      ['VAULT_DROPLET_NAME', 'traces'],
      ['VAULT_DROPLET_NAME', ''],
      ['VAULT_FIREWALL_NAME', 'vault-fw'],
      ['VAULT_FIREWALL_NAME', 'vault'],
      ['VAULT_FIREWALL_NAME', 'Vault-FW-x'],
      ['VAULT_FIREWALL_NAME', '  '],
    ] as const) {
      expect(() => buildProvisionInput({...base, [variable]: bad}), `${variable} ${bad}`).toThrow(variable)
    }
    for (const input of [
      {dropletName: 'vault-fw'},
      {dropletName: 'vault-data-rehearsal'},
      {dropletName: 'traces'},
      {firewallName: 'vault'},
      {firewallName: 'not-vault'},
    ]) {
      const w = world()
      await expect(
        runProvision({...INPUT, volumeName: RESTORE, restoreUuid: UUID, ...input}, w.deps),
        JSON.stringify(input),
      ).rejects.toThrow(/VAULT_(DROPLET|FIREWALL)_NAME/)
      expect(w.calls).toHaveLength(0)
    }
  })

  it('refuses a restore when the override firewall is not attached, and never falls back to the production one', async () => {
    const w = rehearsal({droplet: 'exists', firewall: 'ssh-only', attachedFirewalls: ['fw-prod']})
    await expect(runProvision(rehearsalInput, w.deps)).rejects.toThrow(
      new RegExp(`${NAMES.firewallName}.*not among the firewalls attached`),
    )
    expect(ranRemoteStep(w)).toBe(false)
  })
})

describe('rehearsal mode (restore with a droplet or firewall name)', () => {
  const UUID = '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'
  const VOLUME = 'vault-data-rehearsal-20261209'
  const NAMES = {dropletName: 'vault-rehearsal-20261209', firewallName: 'vault-fw-rehearsal-20261209'}
  const input: ProvisionInput = {...INPUT, ...NAMES, volumeName: VOLUME, restoreUuid: UUID}
  const rehearsal = (options: WorldOptions = {}) =>
    world({
      droplet: 'exists',
      volume: 'free',
      volumeName: VOLUME,
      firewall: 'ssh-only',
      state: 'sealed',
      production: true,
      dns: [],
      ...NAMES,
      ...options,
    })
  const scripts = (w: ReturnType<typeof world>): string[] => w.calls.map(call => String(call.argv.at(-1)))
  const sshArgvs = (w: ReturnType<typeof world>): (readonly string[])[] =>
    w.calls.filter(call => call.argv[0] === 'ssh' && !call.argv.includes('-O')).map(call => call.argv)
  /** The words an operator must never be sent to in rehearsal mode. */
  const NO_DNS_OR_PRODUCTION_ADVICE = /DNS|A record|public|Restore, step 1|\bvault-fw\b(?!-)/

  it('needs all three names, and refuses before any cloud call, naming the missing variable', async () => {
    const cases: [Partial<ProvisionInput>, string][] = [
      [{firewallName: 'vault-fw'}, 'VAULT_FIREWALL_NAME'],
      [{dropletName: 'vault'}, 'VAULT_DROPLET_NAME'],
      [{volumeName: 'vault-data'}, 'VAULT_DATA_VOLUME'],
    ]
    for (const [override, missing] of cases) {
      const w = world({production: true})
      await expect(runProvision({...input, ...override}, w.deps), missing).rejects.toThrow(missing)
      expect(w.calls, `${missing}: no doctl or ssh call, so no firewall was attached`).toHaveLength(0)
    }
  })

  it('refuses a volume without the reserved prefix in rehearsal mode, before any cloud call', async () => {
    for (const volumeName of ['vault-data-restore-20261206', 'vault-data-other-1']) {
      const w = world({production: true, volumeName})
      await expect(runProvision({...input, volumeName}, w.deps), volumeName).rejects.toThrow(
        /VAULT_DATA_VOLUME.*vault-data-rehearsal-/s,
      )
      expect(w.calls, volumeName).toHaveLength(0)
    }
  })

  it('refuses the reserved prefix in an ordinary restore, so a resumed rehearsal cannot fall into it', async () => {
    const w = world({production: true, volumeName: VOLUME})
    await expect(runProvision({...INPUT, volumeName: VOLUME, restoreUuid: UUID}, w.deps)).rejects.toThrow(
      /VAULT_DROPLET_NAME.*VAULT_FIREWALL_NAME/s,
    )
    expect(w.calls).toHaveLength(0)
  })

  it('reads an existing unattached rehearsal firewall before attaching it, and refuses one that admits 443 with no attach and no ssh', async () => {
    const w = rehearsal({firewall: 'ssh-and-443', attachedFirewalls: []})
    const error = await runProvision(input, w.deps).then(
      () => '',
      (error_: unknown) => String(error_),
    )
    expect(error).toMatch(/rehearsal firewall/)
    expect(error).toContain('443')
    expect(error).not.toMatch(NO_DNS_OR_PRODUCTION_ADVICE)
    expect(labels(w)).not.toContain('doctl compute firewall add-droplets')
    expect(sshArgvs(w)).toHaveLength(0)
    expect(w.pins).toHaveLength(0)
  })

  it('refuses an existing unattached rehearsal firewall that shows no tcp/22 rule, before it attaches it', async () => {
    const w = rehearsal({attachedFirewalls: []})
    const base = w.deps.run
    w.deps.run = async (argv, options) =>
      argv.slice(1, 4).join(' ') === 'compute firewall get' && argv[4] === 'fw-1'
        ? ok('protocol:icmp,address:0.0.0.0/0\n')
        : base(argv, options)
    await expect(runProvision(input, w.deps)).rejects.toThrow(/rehearsal firewall.*SSH/s)
    expect(labels(w)).not.toContain('doctl compute firewall add-droplets')
    expect(sshArgvs(w)).toHaveLength(0)
  })

  it('attaches a closed existing rehearsal firewall only after its rules read back clean, and keeps the read-back after', async () => {
    const w = rehearsal({attachedFirewalls: []})
    const base = w.deps.run
    const order: string[] = []
    w.deps.run = async (argv, options) => {
      order.push(argv.slice(1, 4).join(' '))
      // Once attached, the droplet lists the firewall: the post-attach read-back must see it.
      if (
        argv.slice(1, 4).join(' ') === 'compute firewall list-by-droplet' &&
        order.includes('compute firewall add-droplets')
      ) {
        return ok('fw-1\n')
      }
      return base(argv, options)
    }
    await runProvision(input, w.deps)
    const firstGet = order.indexOf('compute firewall get')
    expect(firstGet).toBeGreaterThan(-1)
    expect(firstGet).toBeLessThan(order.indexOf('compute firewall add-droplets'))
    expect(order.lastIndexOf('compute firewall get')).toBeGreaterThan(order.indexOf('compute firewall add-droplets'))
  })

  it('does the same pre-attach read in an ordinary restore', async () => {
    const w = world({
      droplet: 'exists',
      volume: 'free',
      volumeName: 'vault-data-restore-20261206',
      firewall: 'ssh-and-443',
      attachedFirewalls: [],
      state: 'sealed',
    })
    await expect(
      runProvision({...INPUT, volumeName: 'vault-data-restore-20261206', restoreUuid: UUID}, w.deps),
    ).rejects.toThrow(/443/)
    expect(labels(w)).not.toContain('doctl compute firewall add-droplets')
    expect(sshArgvs(w)).toHaveLength(0)
  })

  it('refuses a firewall name left out beside a droplet name before it creates or attaches anything', async () => {
    const w = world({production: true, dropletName: NAMES.dropletName})
    await expect(
      runProvision({...INPUT, dropletName: NAMES.dropletName, volumeName: VOLUME, restoreUuid: UUID}, w.deps),
    ).rejects.toThrow('VAULT_FIREWALL_NAME')
    expect(w.calls).toHaveLength(0)
  })

  it('refuses the reverse: a firewall name with no droplet name', async () => {
    const w = world({production: true, firewallName: NAMES.firewallName})
    await expect(
      runProvision({...INPUT, firewallName: NAMES.firewallName, volumeName: VOLUME, restoreUuid: UUID}, w.deps),
    ).rejects.toThrow('VAULT_DROPLET_NAME')
    expect(w.calls).toHaveLength(0)
  })

  it('leaves an ordinary restore as it was: DNS is checked, the repo known_hosts is pinned, ssh reads the user config', async () => {
    const w = world({
      droplet: 'exists',
      volume: 'free',
      volumeName: 'vault-data-restore-20261206',
      firewall: 'ssh-only',
      state: 'sealed',
    })
    await runProvision({...INPUT, volumeName: 'vault-data-restore-20261206', restoreUuid: UUID}, w.deps)
    expect(w.lookups).toEqual([HOST])
    expect(w.pins).toEqual([{domain: HOST, ip: IP, path: INPUT.knownHostsPath, ipOnly: undefined}])
    expect(w.events).toContain('wait-for-ssh')
    for (const argv of sshArgvs(w)) expect(argv, argv.join(' ')).not.toContain('-F')
  })

  it('does not check DNS: the copy is reached by the IP doctl reports, and DnsNotReadyError never comes up', async () => {
    const w = rehearsal()
    await runProvision(input, w.deps)
    expect(w.lookups).toEqual([])
    for (const argv of sshArgvs(w)) expect(argv.at(-2), argv.join(' ')).toBe(`root@${IP}`)
    expect(w.logs.join('\n')).not.toMatch(/DNS|A record/)
  })

  it('pins the host keys of the address in the temporary known_hosts, never in .github/known_hosts', async () => {
    const w = rehearsal()
    await runProvision(input, w.deps)
    expect(w.pins).toEqual([{domain: IP, ip: IP, path: REHEARSAL_KNOWN_HOSTS, ipOnly: true}])
    expect(w.pins.some(pin => pin.path === INPUT.knownHostsPath)).toBe(false)
    expect(w.logs.join('\n')).toContain(REHEARSAL_KNOWN_HOSTS)
    for (const argv of sshArgvs(w).filter(argv => argv.at(-1) !== 'echo ready')) {
      expect(argv, argv.join(' ')).toContain(`UserKnownHostsFile=${REHEARSAL_KNOWN_HOSTS}`)
      expect(argv, argv.join(' ')).not.toContain(`UserKnownHostsFile=${INPUT.knownHostsPath}`)
    }
  })

  it('runs every ssh with -F /dev/null, so no ssh config can redirect it, and checks host keys strictly', async () => {
    const w = rehearsal()
    await runProvision(input, w.deps)
    const all = w.calls.filter(call => call.argv[0] === 'ssh').map(call => call.argv)
    expect(all.length).toBeGreaterThan(5)
    for (const argv of all) expect(argv.slice(0, 3), argv.join(' ')).toEqual(['ssh', '-F', '/dev/null'])
    for (const argv of sshArgvs(w).filter(argv => !argv.includes('echo ready'))) {
      expect(argv, argv.join(' ')).toContain('StrictHostKeyChecking=yes')
    }
    expect(w.events).not.toContain('wait-for-ssh')
  })

  it('waits for ssh without recording a key anywhere before the pin', async () => {
    const w = rehearsal()
    await runProvision(input, w.deps)
    const wait = sshArgvs(w).find(argv => argv.at(-1) === 'echo ready') ?? []
    expect(wait.slice(0, 3)).toEqual(['ssh', '-F', '/dev/null'])
    expect(wait).toContain('UserKnownHostsFile=/dev/null')
    expect(wait).toContain('GlobalKnownHostsFile=/dev/null')
    expect(wait.join(' ')).not.toContain('accept-new')
    expect(w.events.indexOf('pin-host-keys')).toBeGreaterThan(-1)
  })

  it('ends with OpenBao and Dex up, names the temp known_hosts and the IP, and sends no one to deploy or to DNS', async () => {
    const w = rehearsal()
    await runProvision(input, w.deps)
    const text = w.logs.join('\n')
    expect(text).toContain('Rehearsal')
    expect(text).toContain(REHEARSAL_KNOWN_HOSTS)
    expect(text).toContain(IP)
    expect(text).toContain('Restore, Rehearsal')
    expect(text).not.toContain('deploy:vault')
    expect(text).not.toMatch(NO_DNS_OR_PRODUCTION_ADVICE)
    expect(
      w.calls.some(call => call.label.startsWith('doctl compute firewall add-rules')),
      'a rehearsal never opens 443',
    ).toBe(false)
    expect(scripts(w).some(script => script.includes('# vault-step:init'))).toBe(false)
    expect(scripts(w).some(script => /--profile edge up/.test(script))).toBe(false)
  })

  it('refuses with rehearsal wording, never DNS or the production firewall', async () => {
    const attempts: [string, WorldOptions, RegExp][] = [
      ['not attached', {attachedFirewalls: ['fw-prod']}, /rehearsal firewall/],
      ['attached nowhere', {attachedFirewalls: []}, /rehearsal firewall/],
      ['443 open', {firewall: 'ssh-and-443'}, /rehearsal/],
      ['original volume still attached', {originalAttached: true}, /rehearsal droplet/],
      ['no volume', {volume: 'missing'}, /rehearsal/i],
    ]
    for (const [name, options, expected] of attempts) {
      const w = rehearsal(options)
      const error = await runProvision(input, w.deps).then(
        () => '',
        (error_: unknown) => String(error_),
      )
      expect(error, name).toMatch(expected)
      expect(error, name).not.toMatch(NO_DNS_OR_PRODUCTION_ADVICE)
      expect(sshArgvs(w), name).toHaveLength(0)
    }
  })

  it('refuses an unconfirmed host key with a rehearsal instruction, not the .github/known_hosts one', async () => {
    const w = rehearsal({confirm: false})
    const error = await runProvision(input, w.deps).then(
      () => '',
      (error_: unknown) => String(error_),
    )
    expect(error).toContain(REHEARSAL_KNOWN_HOSTS)
    expect(error).not.toContain('.github/known_hosts')
  })

  it('never touches the production droplet or firewall, and never attaches either', async () => {
    const w = rehearsal({firewall: 'none', droplet: 'missing'})
    await runProvision(input, w.deps)
    for (const call of w.calls.filter(call => call.argv[0] === 'doctl')) {
      expect(call.argv.slice(1), call.label).not.toContain('vault')
      expect(call.argv.slice(1), call.label).not.toContain('fw-prod')
      expect(call.argv.slice(1), call.label).not.toContain('vault-fw')
    }
  })
})

describe('restore mode (VAULT_RESTORE_UUID)', () => {
  const UUID = '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'
  const RESTORE = 'vault-data-restore-20261206'
  const restoreInput: ProvisionInput = {...INPUT, volumeName: RESTORE, restoreUuid: UUID}
  const restored = (options: WorldOptions = {}) =>
    world({droplet: 'exists', volume: 'free', volumeName: RESTORE, firewall: 'ssh-only', state: 'sealed', ...options})
  const scripts = (w: ReturnType<typeof world>): string[] => w.calls.map(call => String(call.argv.at(-1)))
  const ran = (w: ReturnType<typeof world>, step: string): boolean =>
    scripts(w).some(script => script.includes(`# vault-step:${step}`))
  const doctlCalls = (w: ReturnType<typeof world>, verb: string): boolean =>
    w.calls.some(call => call.label.startsWith(`doctl ${verb}`))
  /** Nothing a restore must never do happened. */
  function expectNeverInitialisedOrOpened(w: ReturnType<typeof world>): void {
    expect(ran(w, 'init')).toBe(false)
    expect(ran(w, 'mkfs')).toBe(false)
    expect(doctlCalls(w, 'compute firewall add-rules')).toBe(false)
    expect(doctlCalls(w, 'compute volume create')).toBe(false)
    expect(w.revealed).toEqual([])
    expect(w.events).not.toContain('open-reveal-sink')
    expect(scripts(w).some(script => /--profile edge up/.test(script))).toBe(false)
  }

  it('reads the UUID, the filesystem and the sentinel before any container starts, with the device of the named volume', async () => {
    const w = restored()
    await runProvision(restoreInput, w.deps)

    const probe = scripts(w).find(script => script.includes('# vault-step:restore-probe')) ?? ''
    expect(probe).toContain(`/dev/disk/by-id/scsi-0DO_Volume_${RESTORE}`)
    expect(probe).toContain(UUID)
    const order = labels(w)
    expect(order.indexOf('ssh restore-probe')).toBeLessThan(order.indexOf('ssh restore-mount-guard'))
    expect(order.indexOf('ssh restore-mount-guard')).toBeLessThan(order.indexOf('ssh mount'))
    expect(order.indexOf('ssh mount')).toBeLessThan(order.indexOf('ssh restore-mount-verify'))
    expect(order.indexOf('ssh restore-mount-verify')).toBeLessThan(order.indexOf('ssh verify-volume'))
    expect(order.indexOf('ssh verify-volume')).toBeLessThan(order.indexOf('ssh compose-up'))
    expect(ran(w, 'fs-probe')).toBe(false)
    expect(ran(w, 'sentinel')).toBe(false)
  })

  it('refuses a UUID mismatch before it starts anything, and opens nothing', async () => {
    const w = restored({restoreProbe: 'mismatch'})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/UUID.*VAULT_RESTORE_UUID/s)

    expect(ran(w, 'compose-up')).toBe(false)
    expect(ran(w, 'mount')).toBe(false)
    expect(ran(w, 'store-state')).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('refuses a UUID read that is inconclusive: an unreadable UUID, an exit 0 with no sentinel, or a failed ssh', async () => {
    for (const restoreProbe of ['unreadable', 'garbage'] as const) {
      const w = restored({restoreProbe})
      await expect(runProvision(restoreInput, w.deps), restoreProbe).rejects.toThrow(/restore refused/i)
      expect(ran(w, 'compose-up'), restoreProbe).toBe(false)
      expectNeverInitialisedOrOpened(w)
    }
  })

  it('refuses a blank volume and never formats it', async () => {
    const w = restored({restoreProbe: 'blank'})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/no filesystem|blank/i)

    expect(ran(w, 'compose-up')).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('does not create a volume that is missing: a restore attaches the one made from the snapshot', async () => {
    const w = world({droplet: 'exists', firewall: 'ssh-only', volumeName: RESTORE})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/does not exist/)

    expect(ranRemoteStep(w)).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('stops the services and refuses when the store is not initialised: no init, no kit, no 443', async () => {
    const w = restored({state: 'uninitialized'})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/not initialised/)

    expect(ran(w, 'services-stop')).toBe(true)
    expect(indexOf(w, 'ssh services-stop')).toBeGreaterThan(indexOf(w, 'ssh store-state'))
    expectNeverInitialisedOrOpened(w)
  })

  it('stops the services when the store state cannot be read, and refuses', async () => {
    const w = restored({state: 'inconclusive'})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow()

    expect(ran(w, 'services-stop')).toBe(true)
    expectNeverInitialisedOrOpened(w)
  })

  it('refuses when 443 is open on an attached firewall, before any ssh, and changes no rule', async () => {
    const w = restored({firewall: 'ssh-and-443'})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/443/)

    expect(ranRemoteStep(w)).toBe(false)
    expect(doctlCalls(w, 'compute firewall remove-rules')).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('refuses when the original vault-data volume is still attached to this droplet, before it attaches or starts anything', async () => {
    const w = restored({originalAttached: true})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/more than one|another .*volume/i)

    expect(doctlCalls(w, 'compute volume-action attach')).toBe(false)
    expect(ranRemoteStep(w)).toBe(false)
    expect(ran(w, 'compose-up')).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('refuses when the host shows more than one vault volume device, though the cloud listing looks clean', async () => {
    const w = restored({restoreProbe: 'extra-volumes'})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/more than one|exactly one/i)

    expect(ran(w, 'mount')).toBe(false)
    expect(ran(w, 'compose-up')).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('refuses when /mnt/vault is already mounted from another device, before it mounts or starts anything', async () => {
    for (const before of ['other-device', 'unknown'] as const) {
      const w = restored({restoreMount: {before}})
      await expect(runProvision(restoreInput, w.deps), before).rejects.toThrow(/Restore refused/)

      expect(ran(w, 'mount'), before).toBe(false)
      expect(ran(w, 'compose-up'), before).toBe(false)
      expectNeverInitialisedOrOpened(w)
    }
  })

  it('refuses when the mount source is not the selected volume after the mount, before any container starts', async () => {
    for (const after of ['other-device', 'not-mounted'] as const) {
      const w = restored({restoreMount: {after}})
      await expect(runProvision(restoreInput, w.deps), after).rejects.toThrow(/Restore refused/)

      expect(ran(w, 'verify-volume'), after).toBe(false)
      expect(ran(w, 'data-dirs'), after).toBe(false)
      expect(ran(w, 'compose-up'), after).toBe(false)
      expectNeverInitialisedOrOpened(w)
    }
  })

  it('refuses when the expected firewall is not among those attached, before any ssh', async () => {
    const w = restored({attachedFirewalls: ['fw-other']})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/vault-fw|attached/)

    expect(ranRemoteStep(w)).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('refuses when the attachment listing is empty: no evidence is not "closed"', async () => {
    const w = restored({attachedFirewalls: []})
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/vault-fw|attached/)

    expect(ranRemoteStep(w)).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('refuses when another attached firewall admits 443 though vault-fw does not', async () => {
    const w = restored({attachedFirewalls: ['fw-1', 'fw-2']})
    const base = w.deps.run
    w.deps.run = async (argv, options) => {
      if (argv.slice(1, 4).join(' ') === 'compute firewall get' && argv[4] === 'fw-2') {
        return ok('protocol:tcp,ports:443,address:0.0.0.0/0,address:::/0\n')
      }
      return base(argv, options)
    }
    await expect(runProvision(restoreInput, w.deps)).rejects.toThrow(/443/)

    expect(ranRemoteStep(w)).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('ends with OpenBao and Dex up, the edge down, 443 closed, and names the next runbook step', async () => {
    const w = restored()
    await runProvision(restoreInput, w.deps)

    const composes = scripts(w).filter(script => script.includes('# vault-step:compose-up'))
    expect(composes).toHaveLength(2)
    expect(composes[0]).toMatch(/--no-deps openbao\b/)
    expect(composes[0]).not.toContain('dex')
    expect(composes[1]).not.toContain('--no-deps')
    expect(scripts(w).some(script => script.includes('# vault-step:edge-stop'))).toBe(true)
    expect(indexOf(w, 'ssh edge-stop')).toBeLessThan(indexOf(w, 'ssh compose-up'))
    expect(indexOf(w, 'ssh store-state')).toBeLessThan(w.calls.map(call => call.label).lastIndexOf('ssh compose-up'))
    expect(w.state.edgeRunning).toBe(false)
    expect(doctlCalls(w, 'compute firewall add-rules')).toBe(false)
    expectNeverInitialisedOrOpened(w)
    const log = w.logs.join('\n')
    expect(log).toContain('docs/runbooks/vault.md')
    expect(log).toMatch(/Restore, step 3/)
    expect(log).not.toContain('OFFLINE KIT')
    expect(log).not.toContain('bunx @marcusrbrown/infra vault unseal')
  })

  it('does not start Caddy on a rerun that finds one running: it is removed first', async () => {
    const w = restored({edge: 'running'})
    await runProvision(restoreInput, w.deps)

    expect(w.state.edgeRunning).toBe(false)
    expectNeverInitialisedOrOpened(w)
  })

  it('is the same provisioning without the input: the UUID step does not run', async () => {
    const w = world({droplet: 'exists', volume: 'attached', firewall: 'ssh-only', state: 'uninitialized'})
    await runProvision(INPUT, w.deps)

    expect(ran(w, 'restore-probe')).toBe(false)
  })

  it('reads the input from the environment', () => {
    const env = {
      VAULT_HOST: HOST,
      VAULT_DEX_GITHUB_CLIENT_ID: 'Iv1.testclientid0001',
      VAULT_DEX_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
      VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
    }
    expect(buildProvisionInput(env).restoreUuid).toBeUndefined()
    expect(buildProvisionInput({...env, VAULT_RESTORE_UUID: UUID.toUpperCase()}).restoreUuid).toBe(UUID)
    expect(() => buildProvisionInput({...env, VAULT_RESTORE_UUID: 'nope'})).toThrow('VAULT_RESTORE_UUID')
  })

  it('refuses a blank VAULT_RESTORE_UUID, in the environment and as an input, before any cloud call', async () => {
    const env = {
      VAULT_HOST: HOST,
      VAULT_DEX_GITHUB_CLIENT_ID: 'Iv1.testclientid0001',
      VAULT_DEX_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
      VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
    }
    for (const blank of ['', '  ']) {
      expect(() => buildProvisionInput({...env, VAULT_RESTORE_UUID: blank}), JSON.stringify(blank)).toThrow(
        'VAULT_RESTORE_UUID',
      )
    }
    const w = world()
    await expect(runProvision({...INPUT, restoreUuid: ''}, w.deps)).rejects.toThrow('VAULT_RESTORE_UUID')
    expect(w.calls).toHaveLength(0)
  })

  it('refuses a malformed UUID before any cloud call', async () => {
    const w = world()
    await expect(runProvision({...INPUT, restoreUuid: 'nope'}, w.deps)).rejects.toThrow('VAULT_RESTORE_UUID')
    expect(w.calls).toHaveLength(0)
  })
})

describe('the restore check script', () => {
  const UUID = '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'
  const dir = mkdtempSync('/tmp/vault-restore-')
  const readable = `${dir}/dev`
  writeFileSync(readable, Buffer.alloc(8192))
  const stubs = (blkid: {type?: {exit: number; out?: string}; uuid?: {exit: number; out?: string}}): string => {
    const part = (spec: {exit: number; out?: string} | undefined): string =>
      spec === undefined
        ? 'return 2'
        : `${spec.out === undefined ? '' : String.raw`printf '%s\n' '${spec.out}';`} return ${spec.exit}`
    return `blkid() { case "$*" in *TYPE*) ${part(blkid.type)};; *UUID*) ${part(blkid.uuid)};; esac; }\nmkfs.ext4() { echo MKFS_CALLED; }`
  }
  const check = (device = readable) => `dev=${device}\n${restoreCheckScript(UUID)}`

  afterAll(() => rmSync(dir, {recursive: true, force: true}))

  it('accepts only an ext4 volume whose UUID is the expected one', async () => {
    const result = await runLocalBash(check(), stubs({type: {exit: 0, out: 'ext4'}, uuid: {exit: 0, out: UUID}}))
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim().split('\n').at(-1)).toBe('VAULT_UUID_MATCH')
  })

  it('refuses another UUID', async () => {
    const result = await runLocalBash(
      check(),
      stubs({type: {exit: 0, out: 'ext4'}, uuid: {exit: 0, out: '11111111-4b5a-4c6d-8e7f-0123456789ab'}}),
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout.trim().split('\n').at(-1)).toBe('VAULT_UUID_MISMATCH')
  })

  it('refuses an unreadable or empty UUID', async () => {
    for (const uuid of [{exit: 1}, {exit: 0}, {exit: 0, out: ''}]) {
      const result = await runLocalBash(check(), stubs({type: {exit: 0, out: 'ext4'}, uuid}))
      expect(result.exitCode, JSON.stringify(uuid)).not.toBe(0)
      expect(result.stdout.trim().split('\n').at(-1), JSON.stringify(uuid)).toBe('VAULT_UUID_UNREADABLE')
    }
  })

  it('refuses a blank device (no signature) and never formats it', async () => {
    const result = await runLocalBash(check(), stubs({}))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('VAULT_FS_NONE')
    expect(result.stdout).not.toContain('MKFS_CALLED')
    expect(restoreCheckScript(UUID)).not.toContain('mkfs')
  })

  it('refuses another filesystem, and an I/O error from blkid', async () => {
    const other = await runLocalBash(check(), stubs({type: {exit: 0, out: 'xfs'}, uuid: {exit: 0, out: UUID}}))
    expect(other.exitCode).not.toBe(0)
    expect(other.stdout.trim().split('\n').at(-1)).toBe('VAULT_FS_OTHER')

    for (const exit of [1, 4, 8]) {
      const result = await runLocalBash(check(), stubs({type: {exit}, uuid: {exit: 0, out: UUID}}))
      expect(result.exitCode, `exit ${exit}`).not.toBe(0)
      expect(result.stdout, `exit ${exit}`).not.toContain('VAULT_UUID_MATCH')
    }
  })
})

describe('the restore volume and mount scripts', () => {
  const dir = mkdtempSync('/tmp/vault-restore-mount-')
  const byId = `${dir}/by-id`
  const wanted = `${byId}/scsi-0DO_Volume_vault-data-restore-20261206`
  const original = `${byId}/scsi-0DO_Volume_vault-data`
  const mnt = '/mnt/vault'

  beforeEach(() => {
    rmSync(dir, {recursive: true, force: true})
    mkdirSync(byId, {recursive: true})
    writeFileSync(`${dir}/sdb`, '')
    writeFileSync(`${dir}/sdc`, '')
    symlinkSync(`${dir}/sdb`, wanted)
  })
  afterAll(() => rmSync(dir, {recursive: true, force: true}))

  const mountStubs = (mounted: false | {source: string} | {fail: true}): string =>
    `mountpoint() { return ${mounted === false ? 1 : 0}; }\nfindmnt() { ${
      mounted !== false && 'source' in mounted ? String.raw`printf '%s\n' '${mounted.source}'; return 0;` : 'return 1;'
    } }`

  describe('the device count', () => {
    const count = () => `dev=${wanted}\n${restoreVolumeCountScript()}\necho COUNT_OK`

    it('passes with exactly one vault volume device', async () => {
      const result = await runLocalBash(count(), '')
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('COUNT_OK')
    })

    it('refuses a second vault-family device, whatever its UUID, and ignores partitions', async () => {
      symlinkSync(`${dir}/sdc`, `${byId}/scsi-0DO_Volume_vault-data-part1`)
      expect((await runLocalBash(count(), '')).stdout).toContain('COUNT_OK')

      symlinkSync(`${dir}/sdc`, original)
      const result = await runLocalBash(count(), '')
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout.trim().split('\n').at(-1)).toBe('VAULT_VOLUME_COUNT')
    })

    it('refuses no device at all', async () => {
      rmSync(wanted)
      const result = await runLocalBash(count(), '')
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout).toContain('VAULT_VOLUME_COUNT')
    })
  })

  describe('the mount source', () => {
    const guard = () => restoreMountScript(wanted, 'guard')
    const verify = () => restoreMountScript(wanted, 'verify')
    const last = (stdout: string): string | undefined => stdout.trim().split('\n').at(-1)

    it('before the mount: passes when nothing is mounted, or when the selected device is', async () => {
      const absent = await runLocalBash(guard(), mountStubs(false))
      expect(absent.exitCode).toBe(0)
      expect(last(absent.stdout)).toBe('VAULT_MOUNT_ABSENT')

      const same = await runLocalBash(guard(), mountStubs({source: `${dir}/sdb`}))
      expect(same.exitCode).toBe(0)
      expect(last(same.stdout)).toBe('VAULT_MOUNT_SAME_DEVICE')
    })

    it('before the mount: refuses /mnt/vault mounted from another device, and a source it cannot read', async () => {
      const other = await runLocalBash(guard(), mountStubs({source: `${dir}/sdc`}))
      expect(other.exitCode).not.toBe(0)
      expect(last(other.stdout)).toBe('VAULT_MOUNT_OTHER_DEVICE')

      const unknown = await runLocalBash(guard(), mountStubs({fail: true}))
      expect(unknown.exitCode).not.toBe(0)
      expect(last(unknown.stdout)).toBe('VAULT_MOUNT_SOURCE_UNKNOWN')
    })

    it('after the mount: requires the mount, and the selected device as its source', async () => {
      const good = await runLocalBash(verify(), mountStubs({source: `${dir}/sdb`}))
      expect(good.exitCode).toBe(0)
      expect(last(good.stdout)).toBe('VAULT_MOUNT_VERIFIED')

      const viaLink = await runLocalBash(verify(), mountStubs({source: wanted}))
      expect(last(viaLink.stdout)).toBe('VAULT_MOUNT_VERIFIED')

      const other = await runLocalBash(verify(), mountStubs({source: `${dir}/sdc`}))
      expect(other.exitCode).not.toBe(0)
      expect(last(other.stdout)).toBe('VAULT_MOUNT_OTHER_DEVICE')

      const notMounted = await runLocalBash(verify(), mountStubs(false))
      expect(notMounted.exitCode).not.toBe(0)
      expect(last(notMounted.stdout)).toBe('VAULT_NOT_MOUNTED')
    })

    it('names the mount point and the device it compares, and nothing else', () => {
      expect(guard()).toContain(`mnt=${mnt}`)
      expect(guard()).toContain(`dev=${wanted}`)
    })
  })
})

describe('child environments', () => {
  const env = {
    PATH: '/usr/bin',
    HOME: '/home/op',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    XDG_CONFIG_HOME: '/home/op/.config',
    DIGITALOCEAN_ACCESS_TOKEN: 'placeholder-do',
    VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
    VAULT_DEX_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
    VAULT_SSH_KEY: 'key-bytes',
  }

  it('gives doctl the DigitalOcean token and nothing of the store secrets', () => {
    const doctl = childEnv('doctl', env)
    expect(doctl.DIGITALOCEAN_ACCESS_TOKEN).toBe('placeholder-do')
    expect(Object.keys(doctl).toSorted()).toEqual(['DIGITALOCEAN_ACCESS_TOKEN', 'HOME', 'PATH', 'XDG_CONFIG_HOME'])
  })

  it('gives ssh and ssh-keygen the agent socket and neither the account token nor a store secret', () => {
    for (const command of ['ssh', 'ssh-keygen']) {
      expect(childEnv(command, env), command).toEqual({
        PATH: '/usr/bin',
        HOME: '/home/op',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
      })
    }
  })
})

describe('the firewall', () => {
  it('admits port 22 and nothing else at creation: 443 opens only after init', () => {
    expect(FIREWALL_INBOUND_RULES).toHaveLength(1)
    const rules = parseInboundRules(FIREWALL_INBOUND_RULES.join(' '))
    expect(rules.some(rule => rulePortsCover(rule, 22))).toBe(true)
    expect(rules.some(rule => rulePortsCover(rule, 443))).toBe(false)
    expect(rules.some(rule => rulePortsCover(rule, 80))).toBe(false)
  })

  it('reads a rule that covers every port, a range or a bare port as covering 443', () => {
    expect(rulePortsCover({protocol: 'tcp', ports: 'all'}, 443)).toBe(true)
    expect(rulePortsCover({protocol: 'tcp', ports: '400-500'}, 443)).toBe(true)
    expect(rulePortsCover({protocol: 'tcp', ports: '443'}, 443)).toBe(true)
    expect(rulePortsCover({protocol: 'tcp', ports: '22'}, 443)).toBe(false)
    expect(rulePortsCover({protocol: 'icmp', ports: ''}, 443)).toBe(false)
  })

  it('treats a rule it cannot read as an error: unknown means exposed', () => {
    expect(() => parseInboundRules('garbage')).toThrow('Unrecognised firewall rule')
  })
})

describe('parseInitOutput', () => {
  it('returns the one share and the root token', () => {
    expect(parseInitOutput(ok(INIT_OUTPUT))).toEqual({share: SHARE, rootToken: ROOT_TOKEN})
  })

  it('refuses anything but exactly one share, and any output it cannot read, without quoting it', () => {
    const bad = [
      ok(JSON.stringify({unseal_keys_b64: [SHARE, SHARE], root_token: ROOT_TOKEN})),
      ok(JSON.stringify({unseal_keys_b64: [], root_token: ROOT_TOKEN})),
      ok(JSON.stringify({unseal_keys_b64: [SHARE]})),
      ok(JSON.stringify({unseal_keys_b64: [''], root_token: ROOT_TOKEN})),
      ok('not json'),
      ok(''),
      {exitCode: 1, stdout: INIT_OUTPUT, stderr: 'boom'},
    ]
    for (const result of bad) {
      let message = ''
      try {
        parseInitOutput(result)
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message.toLowerCase()).toContain('rebuild')
      expect(message).not.toContain(SHARE)
      expect(message).not.toContain(ROOT_TOKEN)
    }
  })
})

describe('runProvision: a fresh store', () => {
  it('creates the droplet, volume and firewall, initialises over loopback ssh, then opens 443 and starts Caddy', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)

    const order = labels(w)
    expect(order.indexOf('doctl compute droplet create')).toBeLessThan(order.indexOf('doctl compute volume create'))
    expect(order.indexOf('doctl compute volume-action attach')).toBeLessThan(
      order.indexOf('doctl compute firewall create'),
    )
    expect(order.indexOf('doctl compute firewall create')).toBeLessThan(order.indexOf('ssh swap'))

    // Init, then reveal, then 443, then Caddy: in that order and no other.
    const init = indexOf(w, 'ssh init')
    const reveal = w.events.indexOf('reveal')
    const open = indexOf(w, 'doctl compute firewall add-rules')
    const edgeStart = order.lastIndexOf('ssh compose-up')
    expect(init).toBeGreaterThan(-1)
    expect(open).toBeGreaterThan(init)
    expect(edgeStart).toBeGreaterThan(open)
    expect(reveal).toBeGreaterThan(w.events.indexOf('ssh init'))
    expect(reveal).toBeLessThan(w.events.indexOf('doctl compute firewall add-rules'))
    expect(w.state.firewall).toBe('ssh-and-443')
    expect(w.state.store).toBe('sealed')
  })

  it('creates the firewall with port 22 only, and the droplet without backups', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    const create = w.calls.find(call => call.label === 'doctl compute firewall create')
    const inbound = String(create?.argv[create.argv.indexOf('--inbound-rules') + 1])
    expect(inbound).toContain('ports:22')
    expect(inbound).not.toContain('443')
    const droplet = w.calls.find(call => call.label === 'doctl compute droplet create')
    expect(droplet?.argv).not.toContain('--enable-backups')
  })

  it('starts Caddy last, with the edge profile, and not before 443 is open', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    const starts = w.calls.filter(call => call.label === 'ssh compose-up')
    expect(starts).toHaveLength(2)
    expect(String(starts[0]?.argv.at(-1))).not.toContain('--profile')
    expect(String(starts[1]?.argv.at(-1))).toContain('--profile edge')
  })

  it('runs every remote step through one multiplexed ssh session with pinned host keys', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    const sshCalls = w.calls.filter(call => call.argv[0] === 'ssh')
    expect(sshCalls.length).toBeGreaterThan(10)
    for (const call of sshCalls) {
      expect(call.argv).toContain('ControlPath=/tmp/vt-cm-test/cm')
      expect(call.argv).toContain('StrictHostKeyChecking=yes')
      expect(call.argv).toContain('UserKnownHostsFile=/repo/.github/known_hosts')
      expect(call.argv.join(' ')).toContain(`root@${IP}`)
    }
    expect(w.calls.at(-1)?.label).toBe('ssh -O exit')
  })

  it('prints the unseal share and the root token once, through reveal, and nowhere else', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)

    const shown = w.revealed.join('\n')
    expect(shown).toContain(SHARE)
    expect(shown).toContain(ROOT_TOKEN)
    expect(w.revealed.length).toBeGreaterThan(0)

    for (const secret of [SHARE, ROOT_TOKEN, GITHUB_SECRET, OIDC_SECRET]) {
      expect(w.logs.join('\n'), secret).not.toContain(secret)
      expect(JSON.stringify(w.calls.map(call => call.argv)), secret).not.toContain(secret)
    }
    // The only stdin that carries a stack secret is the .env write.
    const withSecret = w.calls.filter(call => call.stdin?.includes(GITHUB_SECRET))
    expect(withSecret).toHaveLength(1)
    expect(String(withSecret[0]?.argv.at(-1))).toContain('/opt/vault/.env')
  })

  it('initialises with one share and a threshold of one, on the loopback inside the container', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    const script = String(w.calls.find(call => call.label === 'ssh init')?.argv.at(-1))
    expect(script).toContain(
      'docker compose exec -T openbao bao operator init -key-shares=1 -key-threshold=1 -format=json',
    )
  })

  it('leaves the store sealed: unsealing needs the share, which provisioning never sends', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    expect(JSON.stringify(w.calls.map(call => call.argv))).not.toContain('unseal')
    expect(w.logs.join('\n')).toContain('infra vault unseal')
  })
})

describe('runProvision: 443 stays closed until init works', () => {
  it('a failed init leaves 443 closed, reveals nothing and says to rebuild', async () => {
    const w = world({init: 'fail'})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/rebuild/i)
    expect(labels(w)).not.toContain('doctl compute firewall add-rules')
    expect(w.revealed).toHaveLength(0)
    expect(w.state.firewall).toBe('ssh-only')
  })

  it('an init with two shares leaves 443 closed and reveals nothing', async () => {
    const w = world({init: 'two-shares'})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/rebuild/i)
    expect(labels(w)).not.toContain('doctl compute firewall add-rules')
    expect(w.revealed).toHaveLength(0)
  })

  it('an init whose output cannot be read leaves 443 closed, and the error does not quote the output', async () => {
    const w = world({init: 'garbage'})
    const error = await runProvision(INPUT, w.deps).catch((error_: unknown) => error_)
    expect(String(error)).not.toContain('not json at all')
    expect(labels(w)).not.toContain('doctl compute firewall add-rules')
  })

  it('an initialised store with 443 closed on a rerun is refused before any init, and the volume is to be preserved, not rebuilt', async () => {
    const w = world({droplet: 'exists', volume: 'attached', firewall: 'ssh-only', state: 'sealed', filesystem: 'ext4'})
    const error = String(await runProvision(INPUT, w.deps).catch((error_: unknown) => error_))
    expect(error).toMatch(/already initialised/i)
    expect(error).toMatch(/do not (rebuild|delete)/i)
    expect(error).toContain('only if you know this volume is disposable')
    expect(error).not.toContain('Rebuild the droplet and its volume')
    expect(error).toMatch(/unseal/i)
    expect(labels(w)).not.toContain('ssh init')
    expect(labels(w)).not.toContain('doctl compute firewall add-rules')
    expect(w.state.firewall).toBe('ssh-only')
    expect(w.revealed).toHaveLength(0)
  })

  it('advises a rebuild of an initialised store only when this run formatted the volume, so the provenance is known', async () => {
    const w = world({droplet: 'exists', volume: 'attached', firewall: 'ssh-only', state: 'sealed', filesystem: 'none'})
    const error = String(await runProvision(INPUT, w.deps).catch((error_: unknown) => error_))
    expect(error).toMatch(/already initialised/i)
    expect(error).toContain('Rebuild the droplet and its volume')
    expect(error).not.toContain('only if you know this volume is disposable')
    expect(labels(w)).not.toContain('ssh init')
  })

  it('a rerun against a finished store changes nothing: no init, no firewall change', async () => {
    const w = world({droplet: 'exists', volume: 'attached', firewall: 'ssh-and-443', state: 'unsealed'})
    await runProvision(INPUT, w.deps)
    expect(labels(w)).not.toContain('ssh init')
    expect(labels(w)).not.toContain('doctl compute firewall add-rules')
    expect(labels(w)).not.toContain('doctl compute firewall remove-rules')
    expect(w.revealed).toHaveLength(0)
    expect(w.logs.join('\n')).toContain('already provisioned')
  })

  it('closes a 443 rule left on a reused firewall before it initialises an empty store, and proves it', async () => {
    const w = world({droplet: 'exists', volume: 'attached', firewall: 'ssh-and-443', state: 'uninitialized'})
    await runProvision(INPUT, w.deps)
    expect(indexOf(w, 'doctl compute firewall remove-rules')).toBeGreaterThan(-1)
    expect(indexOf(w, 'doctl compute firewall remove-rules')).toBeLessThan(indexOf(w, 'ssh init'))
    expect(indexOf(w, 'ssh init')).toBeLessThan(indexOf(w, 'doctl compute firewall add-rules'))
  })

  it('refuses to initialise when the firewall still admits 443 after the removal', async () => {
    const w = world({
      droplet: 'exists',
      volume: 'attached',
      firewall: 'ssh-and-443',
      state: 'uninitialized',
      firewallIgnoresClose: true,
    })
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/still admits port\(s\) 443/)
    expect(labels(w)).not.toContain('ssh init')
  })

  it('fails if the read-back does not show 443 open after the add', async () => {
    const w = world({firewallIgnoresOpen: true})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/does not show port 443/)
    expect(w.calls.filter(call => call.label === 'ssh compose-up')).toHaveLength(1)
  })

  it('an inconclusive state probe fails closed, naming the step and the exit code, before init and before 443 opens', async () => {
    const w = world({state: 'inconclusive'})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/read the store state failed \(exit 22\)/)
    expect(labels(w)).not.toContain('ssh init')
    expect(labels(w)).not.toContain('doctl compute firewall add-rules')
  })
})

describe('the offline kit', () => {
  it('aborts before init when no terminal can show it: no init, no kit anywhere, 443 untouched', async () => {
    const w = world({terminal: 'none'})
    const error = String(await runProvision(INPUT, w.deps).catch((error_: unknown) => error_))
    expect(error).toMatch(/terminal/i)
    expect(error).toMatch(/nothing was initialised/i)
    expect(labels(w)).not.toContain('ssh init')
    expect(labels(w)).not.toContain('doctl compute firewall add-rules')
    expect(w.revealed).toHaveLength(0)
    expect(w.state.store).toBe('uninitialized')
  })

  it('holds the sink before init, so the kit cannot be lost to a terminal that goes away after it', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    const events = w.events
    expect(events.indexOf('open-reveal-sink')).toBeGreaterThan(-1)
    expect(events.indexOf('open-reveal-sink')).toBeLessThan(events.indexOf('ssh init'))
    expect(events.indexOf('ssh init')).toBeLessThan(events.indexOf('reveal'))
    expect(events).toContain('reveal-close')
  })

  it('needs no terminal on a rerun that does not initialise anything', async () => {
    const w = world({
      droplet: 'exists',
      volume: 'attached',
      firewall: 'ssh-and-443',
      state: 'unsealed',
      terminal: 'none',
    })
    await runProvision(INPUT, w.deps)
    expect(w.events).not.toContain('open-reveal-sink')
  })
})

function io(options: {stdinIsTty: boolean; stdoutIsTty: boolean; tty: boolean}) {
  const stdout: string[] = []
  const tty: string[] = []
  const sink = chooseRevealSink({
    stdinIsTty: options.stdinIsTty,
    stdoutIsTty: options.stdoutIsTty,
    writeStdout: text => stdout.push(text),
    openTty: options.tty ? () => ({write: text => tty.push(text), close: () => {}}) : () => undefined,
  })
  return {sink, stdout, tty}
}

describe('chooseRevealSink', () => {
  it('writes to stdout when both stdin and stdout are terminals', () => {
    const {sink, stdout, tty} = io({stdinIsTty: true, stdoutIsTty: true, tty: true})
    sink?.write(`kit ${SHARE}`)
    expect(stdout).toEqual([`kit ${SHARE}`])
    expect(tty).toEqual([])
  })

  it('writes to the controlling terminal, and never to a redirected stdout', () => {
    for (const flags of [
      {stdinIsTty: true, stdoutIsTty: false},
      {stdinIsTty: false, stdoutIsTty: false},
      {stdinIsTty: false, stdoutIsTty: true},
    ]) {
      const {sink, stdout, tty} = io({...flags, tty: true})
      sink?.write(`kit ${SHARE}`)
      expect(stdout, JSON.stringify(flags)).toEqual([])
      expect(tty, JSON.stringify(flags)).toEqual([`kit ${SHARE}`])
    }
  })

  it('returns nothing, and writes nothing, when stdout is redirected and there is no controlling terminal', () => {
    for (const flags of [
      {stdinIsTty: true, stdoutIsTty: false},
      {stdinIsTty: false, stdoutIsTty: false},
      {stdinIsTty: false, stdoutIsTty: true},
    ]) {
      const {sink, stdout, tty} = io({...flags, tty: false})
      expect(sink, JSON.stringify(flags)).toBeUndefined()
      expect(stdout).toEqual([])
      expect(tty).toEqual([])
    }
  })
})

describe('runProvision: a running edge', () => {
  it('stops and removes a running Caddy before OpenBao starts and before init, on a rerun', async () => {
    const w = world({
      droplet: 'exists',
      volume: 'attached',
      firewall: 'ssh-and-443',
      state: 'uninitialized',
      edge: 'running',
    })
    await runProvision(INPUT, w.deps)
    const stop = indexOf(w, 'ssh edge-stop')
    expect(stop).toBeGreaterThan(-1)
    expect(stop).toBeGreaterThan(indexOf(w, 'ssh file:/opt/vault/docker-compose.yaml'))
    expect(stop).toBeLessThan(indexOf(w, 'ssh compose-up'))
    expect(stop).toBeLessThan(indexOf(w, 'ssh init'))
    expect(w.state.edgeRunning).toBe(false)
  })

  it('proves no container publishes 443, not just that Caddy was removed', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    const script = String(w.calls.find(call => call.label === 'ssh edge-stop')?.argv.at(-1))
    expect(script).toMatch(/--profile edge rm -sf caddy|rm -sf caddy/)
    expect(script).toContain('publish=443')
  })

  it('fails closed, before OpenBao starts, when a container still publishes 443', async () => {
    const w = world({droplet: 'exists', volume: 'attached', firewall: 'ssh-and-443', edge: 'stuck'})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/stop the edge/)
    expect(labels(w)).not.toContain('ssh compose-up')
    expect(labels(w)).not.toContain('ssh init')
  })
})

describe('host key instructions', () => {
  it('tells the operator to check every pinned key type, as pinHostKeys pins them all', () => {
    const text = hostKeyInstructions()
    expect(text).toContain('ssh_host_*_key.pub')
    expect(text).toMatch(/every/i)
    expect(text).not.toContain('ssh_host_ed25519_key.pub')
  })
})

// The scripts below run on the droplet. These tests run them here, with `blkid` and `mkfs.ext4` replaced by shell
// functions, so the real decision logic is what is under test.
async function runLocalBash(script: string, preamble: string): Promise<{exitCode: number; stdout: string}> {
  const proc = Bun.spawn(['bash', '-o', 'pipefail', '-c', `${preamble}\n${script}`], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return {exitCode, stdout}
}

describe('the volume signature probe', () => {
  const dir = mkdtempSync('/tmp/vault-blk-')
  const readable = `${dir}/dev`
  writeFileSync(readable, Buffer.alloc(8192))
  const stubs = (blkid: {exit: number; out?: string}): string =>
    `blkid() { ${blkid.out === undefined ? '' : String.raw`printf '%s\n' '${blkid.out}';`} return ${blkid.exit}; }\nmkfs.ext4() { echo MKFS_CALLED; }`
  const mkfs = (device = readable) => mkfsScript(device)
  const probe = (device = readable) => `dev=${device}\n${SIGNATURE_PROBE}\necho "fs=[$fs]"`

  afterAll(() => rmSync(dir, {recursive: true, force: true}))

  it('formats a device blkid reports as having no signature (exit 2) that reads back', async () => {
    const result = await runLocalBash(mkfs(), stubs({exit: 2}))
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('MKFS_CALLED')
    expect(result.stdout).toContain('VAULT_MKFS_DONE')
  })

  it('does not format on an I/O error, or on any exit but 0 and 2: no mkfs', async () => {
    for (const exit of [1, 4, 8, 124, 127]) {
      const result = await runLocalBash(mkfs(), stubs({exit}))
      expect(result.exitCode, `exit ${exit}`).not.toBe(0)
      expect(result.stdout, `exit ${exit}`).not.toContain('MKFS_CALLED')
      expect(result.stdout, `exit ${exit}`).not.toContain('VAULT_MKFS_DONE')
      expect(result.stdout, `exit ${exit}`).toContain('VAULT_BLKID_FAILED')
    }
  })

  it('does not format a device that has a signature but no filesystem type (a partition table), or has a filesystem', async () => {
    const partitioned = await runLocalBash(mkfs(), stubs({exit: 0}))
    expect(partitioned.exitCode).not.toBe(0)
    expect(partitioned.stdout).not.toContain('MKFS_CALLED')
    expect(partitioned.stdout).toContain('VAULT_FS_AMBIGUOUS')

    const formatted = await runLocalBash(mkfs(), stubs({exit: 0, out: 'ext4'}))
    expect(formatted.exitCode).not.toBe(0)
    expect(formatted.stdout).not.toContain('MKFS_CALLED')
    expect(formatted.stdout).toContain('VAULT_MKFS_REFUSED')
  })

  it('does not read exit 2 as blank when the device cannot be read', async () => {
    const result = await runLocalBash(mkfs(`${dir}/missing`), stubs({exit: 2}))
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).not.toContain('MKFS_CALLED')
    expect(result.stdout).toContain('VAULT_DEVICE_UNREADABLE')
  })

  it('gives the probe the same decisions: none, a filesystem, or a stop', async () => {
    expect((await runLocalBash(probe(), stubs({exit: 2}))).stdout).toContain('fs=[]')
    expect((await runLocalBash(probe(), stubs({exit: 0, out: 'ext4'}))).stdout).toContain('fs=[ext4]')
    for (const blkid of [{exit: 4}, {exit: 8}, {exit: 0}]) {
      const result = await runLocalBash(probe(), stubs(blkid))
      expect(result.exitCode, JSON.stringify(blkid)).not.toBe(0)
      expect(result.stdout, JSON.stringify(blkid)).not.toContain('fs=[')
    }
  })

  it('puts the same probe in the filesystem probe and in the format step, and mkfs after it', () => {
    expect(fsProbeScript('/dev/disk/by-id/scsi-0DO_Volume_x')).toContain(SIGNATURE_PROBE)
    const script = mkfs()
    expect(script).toContain(SIGNATURE_PROBE)
    expect(script.indexOf(SIGNATURE_PROBE)).toBeLessThan(script.indexOf('mkfs.ext4'))
  })

  it('stops a run, with no format step, when the filesystem probe fails', async () => {
    const w = world({filesystem: 'blkid-error'})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/probe volume filesystem failed/)
    expect(labels(w)).not.toContain('ssh mkfs')
    expect(labels(w)).not.toContain('ssh mount')
  })
})

describe('runProvision: before the host is touched', () => {
  it('stops with the A record to create when DNS does not point at the droplet, before any ssh', async () => {
    const w = world({dns: ['198.51.100.9']})
    const error = await runProvision(INPUT, w.deps).catch((error_: unknown) => error_)
    expect(String(error)).toContain(`${HOST}`)
    expect(String(error)).toContain(IP)
    expect(String(error)).toContain('A record')
    expect(ranRemoteStep(w)).toBe(false)
    expect(w.events).not.toContain('pin-host-keys')
  })

  it('treats a name that does not resolve at all as DNS not ready', async () => {
    const w = world()
    w.deps.lookupHost = async () => {
      throw new Error('ENOTFOUND')
    }
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow('A record')
  })

  it('stops, before any remote step, when the pinned host key is not confirmed', async () => {
    const w = world({confirm: false})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow(/host key/i)
    expect(ranRemoteStep(w)).toBe(false)
    expect(w.events.indexOf('pin-host-keys')).toBeLessThan(w.events.indexOf('confirm-host-key'))
  })

  it('asks for the confirmation on every run, even when the keys are already pinned', async () => {
    const w = world()
    w.deps.hostKeysPinned = () => true
    await runProvision(INPUT, w.deps)
    expect(w.events).toContain('confirm-host-key')
  })

  it('shows the fingerprints of the pinned keys to compare with the provider console', async () => {
    const w = world()
    let shown = ''
    w.deps.confirmHostKey = async fingerprints => {
      shown = fingerprints
      return true
    }
    await runProvision(INPUT, w.deps)
    expect(shown).toContain('SHA256:testfingerprint')
  })

  it('refuses a volume attached to another droplet, before any ssh', async () => {
    const w = world({droplet: 'exists', volume: 'elsewhere'})
    await expect(runProvision(INPUT, w.deps)).rejects.toThrow('attached to another droplet')
    expect(ranRemoteStep(w)).toBe(false)
  })

  it('does not create a droplet that exists, nor a volume that exists', async () => {
    const w = world({droplet: 'exists', volume: 'attached', firewall: 'ssh-only', state: 'uninitialized'})
    await runProvision(INPUT, w.deps)
    expect(labels(w)).not.toContain('doctl compute droplet create')
    expect(labels(w)).not.toContain('doctl compute volume create')
    expect(labels(w)).not.toContain('doctl compute firewall create')
  })
})

describe('runProvision: the host', () => {
  it('formats the volume only when it has no filesystem', async () => {
    const blank = world()
    await runProvision(INPUT, blank.deps)
    expect(labels(blank)).toContain('ssh mkfs')

    const used = world({filesystem: 'ext4'})
    await runProvision(INPUT, used.deps)
    expect(labels(used)).not.toContain('ssh mkfs')
  })

  it('verifies the mount and the sentinel before it creates a directory', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    expect(indexOf(w, 'ssh sentinel')).toBeLessThan(indexOf(w, 'ssh data-dirs'))
    expect(indexOf(w, 'ssh mount')).toBeLessThan(indexOf(w, 'ssh sentinel'))
  })

  it('relocates nothing of Docker onto the volume: no data root, no containerd root, no daemon.json', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    const everything = w.calls.map(call => `${String(call.argv.at(-1))}\n${call.stdin ?? ''}`).join('\n')
    expect(everything).not.toMatch(/data-root|daemon\.json|containerd|\/var\/lib\/docker/)
    expect(everything).not.toMatch(/systemctl (restart|stop) docker/)
  })

  it('writes the compose stack before it starts it, and starts the private services before it asks for the state', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    expect(indexOf(w, 'ssh file:/opt/vault/docker-compose.yaml')).toBeLessThan(indexOf(w, 'ssh compose-up'))
    expect(indexOf(w, 'ssh compose-up')).toBeLessThan(indexOf(w, 'ssh store-state'))
  })

  it('hardens the host before anything else changes: swap, core dumps, ssh', async () => {
    const w = world()
    await runProvision(INPUT, w.deps)
    expect(indexOf(w, 'ssh swap')).toBeLessThan(indexOf(w, 'ssh fs-probe'))
    const written = w.calls.filter(call => call.label.startsWith('ssh file:')).map(call => call.label)
    expect(written.some(label => label.includes('sshd_config.d'))).toBe(true)
    expect(written.some(label => label.includes('sysctl.d'))).toBe(true)
  })
})

describe('hardeningFiles', () => {
  const files = hardeningFiles()
  const byPath = (fragment: string) => files.find(file => file.path.includes(fragment))

  it('turns off ssh passwords, and gates the reload on sshd -t with a rollback to .rejected', () => {
    const sshd = byPath('sshd_config.d')
    expect(sshd?.content).toContain('PasswordAuthentication no')
    expect(sshd?.afterChange).toContain('sshd -t')
    expect(sshd?.afterChange).toContain('.rejected')
  })

  it('disables core dumps, which could hold unseal material', () => {
    expect(byPath('sysctl.d')?.content).toContain('fs.suid_dumpable=0')
    expect(byPath('coredump.conf.d')?.content).toContain('Storage=none')
  })

  it('rotates the audit file on the volume and asks OpenBao to reopen it (SIGHUP), never truncating it', () => {
    const rotation = byPath('logrotate.d')
    expect(rotation?.content).toContain(VAULT_DATA_DIRS.openbaoAudit.path)
    expect(rotation?.content).toContain('kill -s HUP openbao')
    expect(rotation?.content).not.toContain('copytruncate')
    expect(rotation?.content).not.toContain('/dev/null')
  })

  // logrotate 3.19 rejects a numeric gid that names no group ("unknown group '1000'") and skips the whole section.
  // With no owner in `create`, the new file copies the owner of the one it replaces.
  it('names no owner in create, so logrotate copies the owner of the old file', () => {
    const content = byPath('logrotate.d')?.content ?? ''
    expect(content.match(/^\s*create\b.*$/gm)?.map(line => line.trim())).toEqual(['create 0600'])
  })

  it('does not swallow a failed audit log reopen in postrotate, so logrotate reports the failure', () => {
    const content = byPath('logrotate.d')?.content ?? ''
    const postrotate = content.slice(content.indexOf('postrotate'), content.indexOf('endscript'))
    expect(postrotate).toContain('kill -s HUP openbao')
    expect(postrotate).not.toMatch(/\|\|\s*(true|:)/)
  })

  it('names every file as managed, and installs each outside the volume', () => {
    for (const file of files) {
      expect(file.content, file.path).toContain('managed by marcusrbrown/infra apps/vault/server/provision.ts')
      expect(file.path.startsWith(VAULT_VOLUME_MOUNT), file.path).toBe(false)
    }
  })

  it('does not touch the sentinel or the volume mount', () => {
    for (const file of files) expect(file.path).not.toBe(VAULT_SENTINEL_PATH)
  })
})
