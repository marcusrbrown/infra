import type {DeployDeps} from './deploy'

import {afterEach, describe, expect, it, spyOn} from 'bun:test'

import {resetSharedSessionStore} from '../../lib/auth/session-store'
import {certHostsOn, NO_CERT_HOSTS} from '../../lib/cert-hosts-fixture'
import {RELEASE_INPUT_NAME, runStubDeploy, SENTINEL_NAME} from '../../lib/local-deploy-fixture'
import {fakeTouchIdHelper} from '../../lib/vault/__fixtures__/fakes'
import {
  getLocalDeployCommand,
  getLocalDeployEnv,
  resolveLocalDeployScriptPath,
  validateRemotePreconditions,
  VAULT_LOCAL_DEPLOY_ENV,
  vaultDeployAction,
} from './deploy'

// Never the shipped flags, and never the real session: with the vault flag on, a default `openIdentity` would reach the
// Touch ID helper. These tests pass whatever `CERT_HOSTS` says and with no preload.
const STATIC_IDENTITY: NonNullable<DeployDeps['openIdentity']> = async () => ({
  mode: 'static',
  apply: env => env,
  cleanup: () => undefined,
})

const ROOT = '/work/infra'
const SCRIPT = `${ROOT}/apps/vault/src/deploy.ts`

interface Recorded {
  command: string[]
  env: Record<string, string> | undefined
}

function makeDeps(
  overrides: Partial<DeployDeps> = {},
  exitCode = 0,
): {deps: DeployDeps; spawned: Recorded[]; lines: string[]} {
  const spawned: Recorded[] = []
  const lines: string[] = []
  const deps: DeployDeps = {
    env: {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/agent.sock'},
    which: command => `/usr/bin/${command}`,
    spawn: (command, options) => {
      spawned.push({command, env: options.env})
      return {exited: Promise.resolve(exitCode)}
    },
    exists: path => path === SCRIPT,
    repoRoot: () => ROOT,
    log: line => {
      lines.push(line)
    },
    identityFlags: NO_CERT_HOSTS,
    openIdentity: STATIC_IDENTITY,
    ...overrides,
  }
  return {deps, spawned, lines}
}

describe('the list of local deploy inputs', () => {
  it('is the exported secrets and variables of apps/vault/src/deploy.ts', async () => {
    const deploy: {
      VAULT_DEPLOY_SECRETS: readonly string[]
      VAULT_DEPLOY_VARS: readonly string[]
    } = await import('../../../../../apps/vault/src/deploy')

    const local: string[] = [...VAULT_LOCAL_DEPLOY_ENV]
    expect(local.toSorted()).toEqual([...deploy.VAULT_DEPLOY_SECRETS, ...deploy.VAULT_DEPLOY_VARS].toSorted())
  })

  it('never carries a root token, a snapshot token, an unseal share or the account-wide DigitalOcean token', () => {
    for (const name of VAULT_LOCAL_DEPLOY_ENV) {
      expect(name).not.toMatch(/ROOT|UNSEAL|SNAPSHOT|DIGITALOCEAN|_TOKEN$/)
    }
  })
})

describe('resolveLocalDeployScriptPath', () => {
  it('points at the deploy script under the repository root', () => {
    expect(resolveLocalDeployScriptPath(ROOT)).toBe(SCRIPT)
  })
})

describe('getLocalDeployEnv', () => {
  const base = {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/agent.sock'}

  it('forwards the process basics, the ssh agent and every deploy input that is set', () => {
    expect(
      getLocalDeployEnv({...base, VAULT_HOST: 'vault.example.test', VAULT_OIDC_CLIENT_SECRET: 'placeholder'}),
    ).toEqual({
      ...base,
      VAULT_HOST: 'vault.example.test',
      VAULT_OIDC_CLIENT_SECRET: 'placeholder',
    })
  })

  it('forwards nothing outside the list', () => {
    const env = getLocalDeployEnv({
      ...base,
      DIGITALOCEAN_ACCESS_TOKEN: 'placeholder-account',
      VAULT_ROOT_TOKEN: 'placeholder-root',
      VAULT_UNSEAL_KEY: 'placeholder-share',
      GH_TOKEN: 'placeholder-gh',
    })
    expect(Object.keys(env).toSorted()).toEqual(['HOME', 'PATH', 'SSH_AUTH_SOCK'])
  })

  it('accepts VAULT_SSH_KEY instead of an ssh agent', () => {
    const env = getLocalDeployEnv({PATH: '/usr/bin', HOME: '/home/op', VAULT_SSH_KEY: 'placeholder-key'})
    expect(env.VAULT_SSH_KEY).toBe('placeholder-key')
    expect('SSH_AUTH_SOCK' in env).toBe(false)
  })

  it.each([
    [{...base, PATH: undefined}, 'PATH is required'],
    [{...base, HOME: undefined}, 'HOME is required'],
    [{...base, SSH_AUTH_SOCK: undefined}, 'Local deploy needs an SSH context'],
  ])('refuses an environment that cannot deploy (%#)', (source, message) => {
    expect(() => getLocalDeployEnv(source)).toThrow(message)
  })
})

describe('validateRemotePreconditions', () => {
  it('requires the gh CLI', () => {
    expect(() => validateRemotePreconditions(() => null)).toThrow('gh CLI is required')
    expect(() => validateRemotePreconditions(() => '/usr/bin/gh')).not.toThrow()
  })
})

describe('vaultDeployAction: remote (default)', () => {
  it('dispatches the Deploy Vault workflow and says to approve the environment', async () => {
    const {deps, spawned, lines} = makeDeps()
    await vaultDeployAction({local: false, dryRun: false}, deps)
    expect(spawned).toEqual([
      {command: ['gh', 'workflow', 'run', 'Deploy Vault', '--repo', 'marcusrbrown/infra'], env: undefined},
    ])
    expect(lines.join('\n')).toContain('deploy-vault.yaml')
    expect(lines.join('\n')).toContain('Approve the vault environment')
  })

  it('prints the planned dispatch and spawns nothing on a dry run', async () => {
    const {deps, spawned, lines} = makeDeps()
    await vaultDeployAction({local: false, dryRun: true}, deps)
    expect(spawned).toEqual([])
    expect(lines.join('\n')).toContain('Dry run: remote vault deploy')
  })

  it('fails before dispatching when gh is missing, and when the dispatch exits non-zero', async () => {
    const missing = makeDeps({which: () => null})
    await expect(vaultDeployAction({local: false, dryRun: false}, missing.deps)).rejects.toThrow('gh CLI is required')
    expect(missing.spawned).toEqual([])

    await expect(vaultDeployAction({local: false, dryRun: false}, makeDeps({}, 1).deps)).rejects.toThrow(
      'Failed to trigger',
    )
  })
})

const KIT = {
  VAULT_SSH_KEY: 'placeholder-kit-key',
  VAULT_DEX_GITHUB_CLIENT_ID: 'placeholder-dex-id',
  VAULT_DEX_GITHUB_CLIENT_SECRET: 'placeholder-dex-secret',
  VAULT_OIDC_CLIENT_SECRET: 'placeholder-oidc-secret',
}
const kitText = (entries: Record<string, string> = KIT): string =>
  Object.entries(entries)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n')
const kit = (text = kitText()): NonNullable<DeployDeps['kit']> => ({readKitFile: () => ({ok: true, text})})

describe('vaultDeployAction: --local', () => {
  it('runs the deploy script under an empty env file with exactly the kit names and the process basics', async () => {
    const {deps, spawned} = makeDeps({
      env: {
        PATH: '/usr/bin',
        HOME: '/home/op',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        VAULT_HOST: 'vault.example.test',
        DIGITALOCEAN_ACCESS_TOKEN: 'placeholder-account',
        DECOY_FROM_SHELL: 'placeholder-decoy',
      },
      kit: kit(),
    })
    await vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, deps)
    expect(spawned).toEqual([
      {
        command: [process.execPath, '--env-file=/dev/null', SCRIPT, '--offline-kit'],
        env: {
          PATH: '/usr/bin',
          HOME: '/home/op',
          SSH_AUTH_SOCK: '/tmp/agent.sock',
          // The kit names no host: the fixed public name, never the shell's VAULT_HOST.
          VAULT_HOST: 'vault.fro.bot',
          ...KIT,
        },
      },
    ])
  })

  it('never contacts the store: no session, no request, with the kit as the only source', async () => {
    const fetched = spyOn(globalThis, 'fetch')
    try {
      const {deps, spawned} = makeDeps({kit: kit()})
      await vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, deps)
      expect(spawned).toHaveLength(1)
      expect(fetched).not.toHaveBeenCalled()
    } finally {
      fetched.mockRestore()
    }
  })

  it('takes the inputs at hidden prompts with --kit-prompt', async () => {
    const answers: Record<string, string> = KIT
    const {deps, spawned} = makeDeps({
      kit: {prompt: async message => answers[/^(\w+) from/.exec(message)?.[1] ?? ''] ?? ''},
    })
    await vaultDeployAction({local: true, dryRun: false, kitPrompt: true}, deps)
    expect(spawned[0]?.env?.VAULT_OIDC_CLIENT_SECRET).toBe(KIT.VAULT_OIDC_CLIENT_SECRET)
  })

  it('has no fallback: with no kit option it stops, names both options and spawns nothing', async () => {
    const {deps, spawned} = makeDeps({
      env: {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/agent.sock', VAULT_OIDC_CLIENT_SECRET: 'from-env'},
    })
    const run = vaultDeployAction({local: true, dryRun: false}, deps)
    await expect(run).rejects.toThrow('--kit-file')
    await expect(run).rejects.toThrow('--kit-prompt')
    expect(spawned).toEqual([])
  })

  it('prints names but never values on a dry run, and spawns nothing', async () => {
    const {deps, spawned, lines} = makeDeps({kit: kit()})
    await vaultDeployAction({local: true, dryRun: true, kitFile: '/kit.env'}, deps)
    const output = lines.join('\n')
    expect(spawned).toEqual([])
    expect(output).toContain('VAULT_OIDC_CLIENT_SECRET')
    expect(output).toContain('offline kit')
    expect(output).not.toContain(KIT.VAULT_OIDC_CLIENT_SECRET)
  })

  it('fails when the script is missing, when there is no ssh context, and when the script exits non-zero', async () => {
    const missing = makeDeps({exists: () => false, kit: kit()})
    await expect(vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, missing.deps)).rejects.toThrow(
      'Local deploy script not found',
    )
    expect(missing.spawned).toEqual([])

    const {VAULT_SSH_KEY: _key, ...withoutKey} = KIT
    const noSsh = makeDeps({env: {PATH: '/usr/bin', HOME: '/home/op'}, kit: kit(kitText(withoutKey))})
    await expect(vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, noSsh.deps)).rejects.toThrow(
      'SSH context',
    )
    expect(noSsh.spawned).toEqual([])

    await expect(
      vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, makeDeps({kit: kit()}, 3).deps),
    ).rejects.toThrow('exit code 3')
  })
})

describe('vaultDeployAction: one kit file serves provisioning and the deploy', () => {
  it('accepts DIGITALOCEAN_ACCESS_TOKEN in the kit and never forwards it to the deploy child', async () => {
    const withToken = kitText({...KIT, DIGITALOCEAN_ACCESS_TOKEN: 'placeholder-do-token'})
    const {deps, spawned, lines} = makeDeps({kit: kit(withToken)})
    await vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, deps)
    expect(spawned).toHaveLength(1)
    expect(Object.keys(spawned[0]?.env ?? {})).not.toContain('DIGITALOCEAN_ACCESS_TOKEN')
    expect(Object.values(spawned[0]?.env ?? {})).not.toContain('placeholder-do-token')
    expect(lines.join('\n')).not.toContain('placeholder-do-token')
  })

  it('still refuses a name the deploy takes from no kit', async () => {
    const {deps, spawned} = makeDeps({kit: kit(kitText({...KIT, CLIPROXY_MANAGEMENT_KEY: 'x'}))})
    await expect(vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, deps)).rejects.toThrow(
      'CLIPROXY_MANAGEMENT_KEY',
    )
    expect(spawned).toEqual([])
  })
})

describe('vaultDeployAction: --local with the shipped vault flag on', () => {
  afterEach(() => {
    resetSharedSessionStore()
  })

  it('reaches the child on the kit identity without a store call or a Touch ID prompt', async () => {
    // The default identity wiring, the vault flag ON, a recording Touch ID helper and a fetch that fails the test.
    const helper = fakeTouchIdHelper()
    resetSharedSessionStore(helper.helper)
    const refused = Object.assign(
      () => {
        throw new Error('the recovery deploy must not call the store')
      },
      {preconnect: globalThis.fetch.preconnect},
    )
    const fetched = spyOn(globalThis, 'fetch').mockImplementation(refused)
    try {
      const {deps, spawned} = makeDeps({kit: kit(), identityFlags: certHostsOn('vault'), openIdentity: undefined})
      await vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, deps)

      expect(spawned).toHaveLength(1)
      expect(helper.releases).toEqual([])
      expect(fetched).not.toHaveBeenCalled()
      const [call] = spawned
      // The script is told it runs on the kit identity, and gets the kit's key, not a certificate directory.
      expect(call?.command.slice(-1)).toEqual(['--offline-kit'])
      expect(call?.env?.VAULT_SSH_KEY).toBe(KIT.VAULT_SSH_KEY)
      expect(call?.env).not.toHaveProperty('INFRA_SSH_CERT_DIR')
    } finally {
      fetched.mockRestore()
    }
  })

  it('with a kit that has no key it needs the agent, and stops without one', async () => {
    const {VAULT_SSH_KEY: _key, ...withoutKey} = KIT
    const {deps, spawned} = makeDeps({
      env: {PATH: '/usr/bin', HOME: '/home/op'},
      kit: kit(kitText(withoutKey)),
      identityFlags: certHostsOn('vault'),
      openIdentity: undefined,
    })
    await expect(vaultDeployAction({local: true, dryRun: false, kitFile: '/kit.env'}, deps)).rejects.toThrow(
      'SSH context',
    )
    expect(spawned).toEqual([])
  })
})

describe('getLocalDeployCommand', () => {
  it('runs the script by path under --env-file=/dev/null', () => {
    expect(getLocalDeployCommand(SCRIPT)).toEqual([process.execPath, '--env-file=/dev/null', SCRIPT, '--offline-kit'])
  })

  it('does not hand a .env in the working directory to the deploy script', async () => {
    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: getLocalDeployCommand(scriptPath), cwd: dir}),
      getLocalDeployEnv({
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        VAULT_HOST: 'vault.example.test',
      }),
    )
    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
    expect(report.env[RELEASE_INPUT_NAME]).toBeUndefined()
    expect(report.env.VAULT_HOST).toBe('vault.example.test')
  })
})
