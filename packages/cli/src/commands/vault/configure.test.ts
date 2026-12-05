import type {ConfigureDeps, SpawnedConfigure, TokenSources} from './configure'

import {describe, expect, it} from 'bun:test'

import {RELEASE_INPUT_NAME, runStubDeploy, SENTINEL_NAME} from '../../lib/local-deploy-fixture'
import {
  getConfigureCommand,
  getConfigureEnv,
  resolveConfigureScriptPath,
  VAULT_CONFIGURE_ENV,
  vaultConfigureAction,
} from './configure'

const ROOT = '/work/infra'
const SCRIPT = `${ROOT}/apps/vault/src/configure.ts`
const ROOT_TOKEN = 'root-token-placeholder-0000000000'
const OIDC_SECRET = 'oidc-client-secret-for-tests-only-0000000000'

interface Recorded {
  command: string[]
  env: Record<string, string> | undefined
  stdin: string
}

function makeDeps(
  overrides: Partial<ConfigureDeps> = {},
  exitCode = 0,
): {deps: ConfigureDeps; spawned: Recorded[]; lines: string[]; prompts: string[]} {
  const spawned: Recorded[] = []
  const lines: string[] = []
  const prompts: string[] = []
  const deps: ConfigureDeps = {
    env: {PATH: '/usr/bin', HOME: '/home/op', VAULT_HOST: 'vault.example.test', VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET},
    repoRoot: () => ROOT,
    exists: path => path === SCRIPT,
    isTty: true,
    prompt: async message => {
      prompts.push(message)
      return ROOT_TOKEN
    },
    spawn: (command, options): SpawnedConfigure => {
      spawned.push({command, env: options.env, stdin: options.stdin})
      return {exited: Promise.resolve(exitCode)}
    },
    log: line => {
      lines.push(line)
    },
    ...overrides,
  }
  return {deps, spawned, lines, prompts}
}

const options = (overrides: Partial<Parameters<typeof vaultConfigureAction>[0]> = {}) => ({
  root: false,
  rotateOidcSecret: false,
  dryRun: false,
  ...overrides,
})

describe('the list of configure inputs', () => {
  it('is the two variables apps/vault/src/configure.ts reads, and nothing like a token', () => {
    expect([...VAULT_CONFIGURE_ENV].toSorted()).toEqual(['VAULT_HOST', 'VAULT_OIDC_CLIENT_SECRET'])
    for (const name of VAULT_CONFIGURE_ENV) expect(name).not.toMatch(/ROOT|UNSEAL|SNAPSHOT|DIGITALOCEAN|SSH/)
  })
})

describe('resolveConfigureScriptPath', () => {
  it('points at the configure script under the repository root', () => {
    expect(resolveConfigureScriptPath(ROOT)).toBe(SCRIPT)
  })
})

describe('getConfigureEnv', () => {
  it('forwards the process basics and the inputs that are set, and nothing else', () => {
    expect(
      getConfigureEnv({
        PATH: '/usr/bin',
        HOME: '/home/op',
        VAULT_HOST: 'vault.example.test',
        VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
        DIGITALOCEAN_ACCESS_TOKEN: 'placeholder-account',
        VAULT_SSH_KEY: 'placeholder-key',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        VAULT_ROOT_TOKEN: ROOT_TOKEN,
        BAO_TOKEN: ROOT_TOKEN,
      }),
    ).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/op',
      VAULT_HOST: 'vault.example.test',
      VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
    })
  })

  it('omits an input that is unset, rather than forwarding it empty', () => {
    expect(getConfigureEnv({PATH: '/usr/bin', HOME: '/home/op'})).toEqual({PATH: '/usr/bin', HOME: '/home/op'})
  })

  it.each([
    [{HOME: '/home/op'}, 'PATH is required'],
    [{PATH: '/usr/bin'}, 'HOME is required'],
  ])('refuses an environment that cannot run (%#)', (source, message) => {
    expect(() => getConfigureEnv(source)).toThrow(message)
  })
})

describe('getConfigureCommand', () => {
  it('runs the script by path under --env-file=/dev/null, with the token kind', () => {
    expect(getConfigureCommand(SCRIPT, 'root', false)).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      SCRIPT,
      '--token-kind',
      'root',
    ])
    expect(getConfigureCommand(SCRIPT, 'operator', true)).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      SCRIPT,
      '--token-kind',
      'operator',
      '--rotate-oidc-secret',
    ])
  })

  it('does not hand a .env in the working directory to the script', async () => {
    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: getConfigureCommand(scriptPath, 'root', false), cwd: dir}),
      getConfigureEnv({PATH: process.env.PATH, HOME: process.env.HOME, VAULT_HOST: 'vault.example.test'}),
    )
    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
    expect(report.env[RELEASE_INPUT_NAME]).toBeUndefined()
    expect(report.env.VAULT_HOST).toBe('vault.example.test')
    expect(report.args).toEqual(['--token-kind', 'root'])
  })
})

describe('vaultConfigureAction --root: the first run', () => {
  it('reads the root token at a hidden prompt and hands it to the script over stdin, in no argv and no env', async () => {
    const {deps, spawned, prompts} = makeDeps()
    await vaultConfigureAction(options({root: true}), deps)

    expect(prompts).toHaveLength(1)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.command).toEqual([process.execPath, '--env-file=/dev/null', SCRIPT, '--token-kind', 'root'])
    expect(spawned[0]?.stdin).toBe(`${ROOT_TOKEN}\n`)
    expect(spawned[0]?.command.join(' ')).not.toContain(ROOT_TOKEN)
    expect(JSON.stringify(spawned[0]?.env)).not.toContain(ROOT_TOKEN)
    expect(spawned[0]?.env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/op',
      VAULT_HOST: 'vault.example.test',
      VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET,
    })
  })

  it('prints nothing that carries the token or the OIDC client secret', async () => {
    const {deps, lines} = makeDeps()
    await vaultConfigureAction(options({root: true}), deps)
    const output = lines.join('\n')
    expect(output).not.toContain(ROOT_TOKEN)
    expect(output).not.toContain(OIDC_SECRET)
  })

  it('passes --rotate-oidc-secret through', async () => {
    const {deps, spawned} = makeDeps()
    await vaultConfigureAction(options({root: true, rotateOidcSecret: true}), deps)
    expect(spawned[0]?.command).toContain('--rotate-oidc-secret')
  })

  it('refuses without a terminal, before it prompts: the seed is shown once and needs one', async () => {
    const {deps, spawned, prompts} = makeDeps({isTty: false})
    await expect(vaultConfigureAction(options({root: true}), deps)).rejects.toThrow('terminal')
    expect(prompts).toEqual([])
    expect(spawned).toEqual([])
  })

  it('refuses, and spawns nothing, when the prompt is cancelled or answered empty', async () => {
    for (const answer of [undefined, '', '   ']) {
      const {deps, spawned} = makeDeps({prompt: async () => answer})
      await expect(vaultConfigureAction(options({root: true}), deps), String(answer)).rejects.toThrow('root token')
      expect(spawned).toEqual([])
    }
  })

  it('refuses a value that cannot be a token, without echoing it', async () => {
    for (const bad of ['short', 'has spaces in it 000000', `${ROOT_TOKEN}\nsecond-line`, 'x'.repeat(600)]) {
      const {deps, spawned} = makeDeps({prompt: async () => bad})
      const error = await vaultConfigureAction(options({root: true}), deps).catch((error_: unknown) => error_)
      expect(error, bad).toBeInstanceOf(Error)
      expect((error as Error).message).not.toContain(bad)
      expect(spawned).toEqual([])
    }
  })

  it('refuses an invalid VAULT_HOST before it asks for the token', async () => {
    const {deps, spawned, prompts} = makeDeps({
      env: {PATH: '/usr/bin', HOME: '/home/op', VAULT_HOST: '-oProxyCommand=x'},
    })
    await expect(vaultConfigureAction(options({root: true}), deps)).rejects.toThrow('VAULT_HOST')
    expect(prompts).toEqual([])
    expect(spawned).toEqual([])
  })

  it('refuses when the script is missing, before it asks for the token', async () => {
    const {deps, spawned, prompts} = makeDeps({exists: () => false})
    await expect(vaultConfigureAction(options({root: true}), deps)).rejects.toThrow('not found')
    expect(prompts).toEqual([])
    expect(spawned).toEqual([])
  })

  it('fails with the exit code, and nothing secret, when the script fails', async () => {
    const {deps} = makeDeps({}, 1)
    const error = await vaultConfigureAction(options({root: true}), deps).catch((error_: unknown) => error_)
    expect((error as Error).message).toContain('exit code 1')
    expect((error as Error).message).toContain('root token')
    expect((error as Error).message).not.toContain(ROOT_TOKEN)
  })

  it('on a dry run prints the plan with names and no values, and neither prompts nor spawns', async () => {
    const {deps, spawned, prompts, lines} = makeDeps()
    await vaultConfigureAction(options({root: true, dryRun: true}), deps)
    const output = lines.join('\n')
    expect(spawned).toEqual([])
    expect(prompts).toEqual([])
    expect(output).toContain('VAULT_OIDC_CLIENT_SECRET')
    expect(output).not.toContain(OIDC_SECRET)
    expect(output).toContain('--token-kind root')
  })
})

describe('vaultConfigureAction without --root: a later run', () => {
  it('fails with a clear message until the operator session exists, and asks for nothing', async () => {
    const {deps, spawned, prompts} = makeDeps()
    const error = await vaultConfigureAction(options(), deps).catch((error_: unknown) => error_)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/operator session/)
    expect((error as Error).message).toContain('--root')
    expect(prompts).toEqual([])
    expect(spawned).toEqual([])
  })

  it('runs with the token an injected operator source gives, as an operator run, with no prompt', async () => {
    const sources: TokenSources = {
      operator: async () => ({ok: true, token: 'operator-token-placeholder-0000'}),
    }
    const {deps, spawned, prompts} = makeDeps({tokenSources: sources, isTty: false})
    await vaultConfigureAction(options(), deps)
    expect(prompts).toEqual([])
    expect(spawned[0]?.command).toEqual([process.execPath, '--env-file=/dev/null', SCRIPT, '--token-kind', 'operator'])
    expect(spawned[0]?.stdin).toBe('operator-token-placeholder-0000\n')
  })

  it('reports the reason an injected operator source gives, and spawns nothing', async () => {
    const sources: TokenSources = {
      operator: async () => ({ok: false, message: 'No operator session. Run `infra login`.'}),
    }
    const {deps, spawned} = makeDeps({tokenSources: sources})
    await expect(vaultConfigureAction(options(), deps)).rejects.toThrow('infra login')
    expect(spawned).toEqual([])
  })

  it('does not let --root fall back to the operator source, or the other way round', async () => {
    let operatorAsked = false
    const sources: TokenSources = {
      operator: async () => {
        operatorAsked = true
        return {ok: true, token: 'operator-token-placeholder-0000'}
      },
    }
    const {deps, spawned} = makeDeps({tokenSources: sources})
    await vaultConfigureAction(options({root: true}), deps)
    expect(operatorAsked).toBe(false)
    expect(spawned[0]?.command).toContain('root')
  })
})
