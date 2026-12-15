import type {ConfigureDeps, SpawnedConfigure, TokenSources} from './configure'

import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, spyOn} from 'bun:test'

import {RELEASE_INPUT_NAME, runStubDeploy, SENTINEL_NAME} from '../../lib/local-deploy-fixture'
import {fakeSessionStore, fakeStore, refusal, SESSION_TOKEN_TEXT} from '../../lib/vault/__fixtures__/fakes'
import {
  CHECKOUT_ONLY_MESSAGE,
  defaultConfigureDeps,
  getConfigureCommand,
  getConfigureEnv,
  operatorTokenSource,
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
  revokeRoot: false,
  reenrol: false,
  disableCiRoles: false,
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
    expect(getConfigureCommand(SCRIPT, 'root', {})).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      SCRIPT,
      '--token-kind',
      'root',
    ])
    expect(getConfigureCommand(SCRIPT, 'operator', {rotateOidcSecret: true})).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      SCRIPT,
      '--token-kind',
      'operator',
      '--rotate-oidc-secret',
    ])
  })

  it('adds --revoke-root and --reenrol when asked', () => {
    expect(getConfigureCommand(SCRIPT, 'root', {revokeRoot: true}).slice(-3)).toEqual([
      '--token-kind',
      'root',
      '--revoke-root',
    ])
    expect(getConfigureCommand(SCRIPT, 'root', {reenrol: true}).slice(-3)).toEqual([
      '--token-kind',
      'root',
      '--reenrol',
    ])
  })

  it('does not hand a .env in the working directory to the script', async () => {
    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: getConfigureCommand(scriptPath, 'root', {}), cwd: dir}),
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
  it('passes no revoke flag: a root run never revokes (the script says so in its last lines)', async () => {
    const {deps, spawned} = makeDeps()
    await vaultConfigureAction(options({root: true}), deps)
    expect(spawned[0]?.command).not.toContain('--revoke-root')
  })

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

  it('hands a secret given to the one command (not a .env) to the --reenrol child through its environment, never argv', async () => {
    const {deps, spawned} = makeDeps({
      env: {PATH: '/usr/bin', HOME: '/home/op', VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET, UNRELATED_KIT_VALUE: 'kept-out'},
    })
    await vaultConfigureAction(options({root: true, reenrol: true}), deps)

    const [child] = spawned
    expect(child?.command.slice(0, 3)).toEqual([process.execPath, '--env-file=/dev/null', SCRIPT])
    expect(child?.command).toContain('--reenrol')
    expect(child?.command.join(' ')).not.toContain(OIDC_SECRET)
    expect(child?.env?.VAULT_OIDC_CLIENT_SECRET).toBe(OIDC_SECRET)
    expect(child?.env).not.toHaveProperty('UNRELATED_KIT_VALUE')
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
    await expect(vaultConfigureAction(options({root: true}), deps)).rejects.toThrow(CHECKOUT_ONLY_MESSAGE)
    expect(prompts).toEqual([])
    expect(spawned).toEqual([])
  })

  it('fails with the exit code, and nothing secret, when the script fails', async () => {
    const {deps} = makeDeps({}, 1)
    const error = await vaultConfigureAction(options({root: true}), deps).catch((error_: unknown) => error_)
    expect((error as Error).message).toContain('exit code 1')
    // The CLI states no diagnosis of the token: the script has printed its own definitive line above.
    expect((error as Error).message).toContain('see the message above')
    expect((error as Error).message).not.toMatch(/valid|unchanged|revoked only after/i)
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

describe('vaultConfigureAction: when VAULT_OIDC_CLIENT_SECRET is needed', () => {
  const withoutSecret = {PATH: '/usr/bin', HOME: '/home/op', VAULT_HOST: 'vault.example.test'}

  it('is not needed for an operator run: it spawns the child with no secret, and asks for nothing more', async () => {
    const {deps, spawned} = makeDeps({
      env: withoutSecret,
      tokenSources: {operator: async () => ({ok: true, token: 'hvs.operator-token-for-tests-0001'})},
    })
    await vaultConfigureAction(options(), deps)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.env).toEqual({PATH: '/usr/bin', HOME: '/home/op', VAULT_HOST: 'vault.example.test'})
    expect(spawned[0]?.command).toContain('operator')
  })

  it.each([
    ['--root', {root: true}],
    ['--rotate-oidc-secret', {rotateOidcSecret: true}],
  ] as const)('is needed for %s: it stops before any prompt or spawn, and names the variable', async (_flag, flags) => {
    for (const env of [withoutSecret, {...withoutSecret, VAULT_OIDC_CLIENT_SECRET: '   '}]) {
      const {deps, spawned, prompts} = makeDeps({
        env,
        tokenSources: {operator: async () => ({ok: true, token: 'hvs.operator-token-for-tests-0001'})},
      })
      const error = await vaultConfigureAction(options(flags), deps).catch((error_: unknown) => error_)
      expect((error as Error).message).toContain('VAULT_OIDC_CLIENT_SECRET')
      expect((error as Error).message).toContain('Nothing was sent')
      expect(spawned).toEqual([])
      expect(prompts).toEqual([])
    }
  })

  it('is not needed for --revoke-root, which applies nothing', async () => {
    const {deps, spawned} = makeDeps({env: withoutSecret})
    await vaultConfigureAction(options({revokeRoot: true}), deps)
    expect(spawned).toHaveLength(1)
  })

  it('is not needed for --root --dry-run, which only prints the plan', async () => {
    const {deps, lines} = makeDeps({env: withoutSecret})
    await vaultConfigureAction(options({root: true, dryRun: true}), deps)
    expect(lines.join('\n')).toContain('--token-kind root')
  })

  it('--reenrol with --root still needs it, as the first run does', async () => {
    const {deps, spawned} = makeDeps({env: withoutSecret})
    await expect(vaultConfigureAction(options({root: true, reenrol: true}), deps)).rejects.toThrow(
      'VAULT_OIDC_CLIENT_SECRET',
    )
    expect(spawned).toEqual([])
  })
})

describe('vaultConfigureAction --disable-ci-roles: the kill switch', () => {
  const OPERATOR_TOKEN = 'hvs.operator-token-for-tests-0001'
  const operator = {tokenSources: {operator: async () => ({ok: true, token: OPERATOR_TOKEN}) as const}}

  it('hands the script --disable-ci-roles with the operator session on stdin and no OIDC client secret', async () => {
    const {deps, spawned, prompts} = makeDeps(operator)
    await vaultConfigureAction(options({disableCiRoles: true}), deps)
    expect(prompts).toEqual([])
    expect(spawned[0]?.command.slice(-3)).toEqual(['--token-kind', 'operator', '--disable-ci-roles'])
    expect(spawned[0]?.stdin).toBe(`${OPERATOR_TOKEN}\n`)
    expect(spawned[0]?.env).toEqual({PATH: '/usr/bin', HOME: '/home/op', VAULT_HOST: 'vault.example.test'})
  })

  it('needs no VAULT_OIDC_CLIENT_SECRET, and no terminal', async () => {
    const {PATH, HOME, VAULT_HOST} = makeDeps().deps.env
    const {deps, spawned} = makeDeps({...operator, env: {PATH, HOME, VAULT_HOST}, isTty: false})
    await vaultConfigureAction(options({disableCiRoles: true}), deps)
    expect(spawned).toHaveLength(1)
  })

  it('cannot be combined with --revoke-root, --reenrol or --rotate-oidc-secret, and sends nothing', async () => {
    for (const extra of [{revokeRoot: true}, {reenrol: true, root: true}, {rotateOidcSecret: true}]) {
      const {deps, spawned} = makeDeps(operator)
      await expect(vaultConfigureAction(options({disableCiRoles: true, ...extra}), deps)).rejects.toThrow(
        'does nothing else',
      )
      expect(spawned).toEqual([])
    }
  })

  it('a dry run says what it would do and what comes next, and asks for no token', async () => {
    const {deps, lines, prompts, spawned} = makeDeps(operator)
    await vaultConfigureAction(options({disableCiRoles: true, dryRun: true}), deps)
    expect(spawned).toEqual([])
    expect(prompts).toEqual([])
    expect(lines.join('\n')).toContain('delete every role on auth/github-actions')
    expect(lines.join('\n')).toContain('infra auth revoke-all')
  })

  it('adds the flag to the command, and only when asked', () => {
    expect(getConfigureCommand(SCRIPT, 'operator', {disableCiRoles: true}).slice(-3)).toEqual([
      '--token-kind',
      'operator',
      '--disable-ci-roles',
    ])
    expect(getConfigureCommand(SCRIPT, 'operator', {})).not.toContain('--disable-ci-roles')
  })
})

describe('vaultConfigureAction --revoke-root', () => {
  it('reads the root token at a hidden prompt, passes --revoke-root, and forwards no OIDC client secret', async () => {
    const {deps, spawned, prompts} = makeDeps()
    await vaultConfigureAction(options({root: true, revokeRoot: true}), deps)
    expect(prompts).toEqual(['Root token'])
    expect(spawned[0]?.command).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      SCRIPT,
      '--token-kind',
      'root',
      '--revoke-root',
    ])
    expect(spawned[0]?.stdin).toBe(`${ROOT_TOKEN}\n`)
    expect(spawned[0]?.env).toEqual({PATH: '/usr/bin', HOME: '/home/op', VAULT_HOST: 'vault.example.test'})
  })

  it('does not need a terminal for the revocation itself, only the prompt', async () => {
    const {deps, spawned} = makeDeps({isTty: false, prompt: async () => undefined})
    await expect(vaultConfigureAction(options({root: true, revokeRoot: true}), deps)).rejects.toThrow(
      /terminal|root token/,
    )
    expect(spawned).toEqual([])
  })

  it('needs no --root beside it: it reads the root token itself', async () => {
    const {deps, spawned, prompts} = makeDeps()
    await vaultConfigureAction(options({revokeRoot: true}), deps)
    expect(prompts).toEqual(['Root token'])
    expect(spawned[0]?.command.slice(-3)).toEqual(['--token-kind', 'root', '--revoke-root'])
  })

  it('cannot be combined with --reenrol or --rotate-oidc-secret', async () => {
    for (const extra of [{reenrol: true}, {rotateOidcSecret: true}]) {
      const {deps, spawned} = makeDeps()
      await expect(vaultConfigureAction(options({root: true, revokeRoot: true, ...extra}), deps)).rejects.toThrow(
        /cannot be combined|nothing else/,
      )
      expect(spawned).toEqual([])
    }
  })

  it("on exit 1 passes the script's own line through and states nothing about the token", async () => {
    const {deps} = makeDeps({}, 1)
    const error = await vaultConfigureAction(options({root: true, revokeRoot: true}), deps).catch(
      (error_: unknown) => error_,
    )
    expect((error as Error).message).toContain('exit code 1')
    expect((error as Error).message).toContain('see the message above')
    expect((error as Error).message).not.toMatch(/still valid|unchanged|revoked/i)
  })

  it('never prints "still valid" on any failing exit, whatever the script reported (a 403 included), in any mode', async () => {
    const messages: string[] = []
    for (const code of [1, 2, 3, 4, 137]) {
      for (const flags of [{root: true}, {root: true, revokeRoot: true}, {root: true, reenrol: true}]) {
        const {deps} = makeDeps({}, code)
        const error = await vaultConfigureAction(options(flags), deps).catch((error_: unknown) => error_)
        messages.push((error as Error).message)
      }
      const {deps} = makeDeps(
        {tokenSources: {operator: async () => ({ok: true, token: 'operator-token-placeholder-0000'})}},
        code,
      )
      messages.push(((await vaultConfigureAction(options(), deps).catch((error_: unknown) => error_)) as Error).message)
    }
    for (const message of messages) expect(message, message).not.toMatch(/still valid/i)
  })

  it('on exit 3 (the script reported an unknown outcome) says to run it again, and nothing about how to check by hand', async () => {
    const {deps} = makeDeps({}, 3)
    const error = await vaultConfigureAction(options({root: true, revokeRoot: true}), deps).catch(
      (error_: unknown) => error_,
    )
    const message = (error as Error).message
    expect(message).toContain('exit code 3')
    expect(message).toContain('`bun packages/cli/src/cli.ts vault configure --revoke-root`')
    expect(message).toMatch(/completes the revoke, or reports that the supplied token was rejected/)
    expect(message).not.toMatch(/already revoked|still valid|curl|X-Vault-Token|lookup-self/i)
    expect(message).not.toContain(ROOT_TOKEN)
  })

  it('on exit 4 (the script rejected the supplied token) passes that through, exits non-success, and says nothing about the real token', async () => {
    const {deps} = makeDeps({}, 4)
    const error = await vaultConfigureAction(options({root: true, revokeRoot: true}), deps).catch(
      (error_: unknown) => error_,
    )
    const message = (error as Error).message
    expect(message).toContain('exit code 4')
    expect(message).toContain('the supplied token was rejected')
    expect(message).toContain('see the message above')
    expect(message).not.toMatch(/already revoked|still valid|unknown|curl|X-Vault-Token/i)
  })

  it('on exit 5 (applied, only the root-only GitHub Actions mount is left) says so, names --root, and stays nonzero', async () => {
    const {deps} = makeDeps(
      {tokenSources: {operator: async () => ({ok: true, token: 'operator-token-placeholder-0000'})}},
      5,
    )
    const error = await vaultConfigureAction(options(), deps).catch((error_: unknown) => error_)
    const message = (error as Error).message
    expect(message).toContain('was applied')
    expect(message).toContain('GitHub Actions mount')
    expect(message).toContain('`bun packages/cli/src/cli.ts vault configure --root`')
    expect(message).not.toContain('failed')
    expect(message).not.toContain('fix the cause')
    expect((error as {exitCode?: number}).exitCode).toBe(1)
  })

  it('exit 5 is not special for --revoke-root, and every other code keeps the generic message', async () => {
    const revoking = await vaultConfigureAction(options({revokeRoot: true}), makeDeps({}, 5).deps).catch(
      (error_: unknown) => error_,
    )
    expect((revoking as Error).message).toContain('ended unexpectedly')
    for (const code of [1, 2, 6, 137]) {
      const error = await vaultConfigureAction(options({root: true}), makeDeps({}, code).deps).catch(
        (error_: unknown) => error_,
      )
      expect((error as Error).message).toBe(
        `vault configure failed (exit code ${code}): see the message above, fix the cause and run it again.`,
      )
    }
  })

  it('every hint in a CLI message names the checkout command, never `infra vault configure`', async () => {
    const messages: string[] = []
    for (const code of [1, 3, 4, 137]) {
      for (const flags of [{root: true}, {root: true, revokeRoot: true}, {root: true, reenrol: true}]) {
        const {deps} = makeDeps({}, code)
        const error = await vaultConfigureAction(options(flags), deps).catch((error_: unknown) => error_)
        messages.push((error as Error).message)
      }
    }
    const noSession = makeDeps()
    messages.push(
      ((await vaultConfigureAction(options(), noSession.deps).catch((error_: unknown) => error_)) as Error).message,
    )
    const text = messages.join('\n')
    expect(text).not.toContain('infra vault configure')
    const spans = [...text.matchAll(/`([^`]+)`/g)]
      .map(match => match[1] ?? '')
      .filter(span => span.includes('vault configure'))
    expect(spans.length).toBeGreaterThanOrEqual(3)
    for (const span of spans) expect(span, span).toStartWith('bun packages/cli/src/cli.ts vault configure')
  })

  it('treats a child killed by a signal (exit above 128) as unknown: it may have ended after the revoke was sent', async () => {
    const {deps} = makeDeps({}, 137)
    const error = await vaultConfigureAction(options({root: true, revokeRoot: true}), deps).catch(
      (error_: unknown) => error_,
    )
    expect((error as Error).message).toMatch(/unknown/i)
    expect((error as Error).message).toContain('`bun packages/cli/src/cli.ts vault configure --revoke-root`')
    expect((error as Error).message).not.toMatch(/still valid|curl|X-Vault-Token/i)
  })

  it('puts no token on a command line, and no curl or header, in any output of the revoke path', async () => {
    const outputs: string[] = []
    for (const code of [0, 1, 3, 137]) {
      const {deps, lines} = makeDeps({}, code)
      const error = await vaultConfigureAction(options({root: true, revokeRoot: true}), deps).catch(
        (error_: unknown) => error_,
      )
      outputs.push(...lines, error instanceof Error ? error.message : '')
    }
    const dry = makeDeps()
    await vaultConfigureAction(options({root: true, revokeRoot: true, dryRun: true}), dry.deps)
    outputs.push(...dry.lines)
    const text = outputs.join('\n')
    expect(text.length).toBeGreaterThan(100)
    expect(text).not.toMatch(/curl|X-Vault-Token|BAO_TOKEN|VAULT_TOKEN|\$TOKEN|<the root token>|bao token/i)
    expect(text).not.toContain(ROOT_TOKEN)
  })

  it('a dry run names the revocation and asks for nothing', async () => {
    const {deps, spawned, prompts, lines} = makeDeps()
    await vaultConfigureAction(options({root: true, revokeRoot: true, dryRun: true}), deps)
    expect(spawned).toEqual([])
    expect(prompts).toEqual([])
    expect(lines.join('\n')).toContain('--revoke-root')
  })
})

describe('vaultConfigureAction --reenrol', () => {
  it('is for a root run: passes --reenrol, reads the root token at the prompt, and needs --root', async () => {
    const {deps, spawned} = makeDeps()
    await vaultConfigureAction(options({root: true, reenrol: true}), deps)
    expect(spawned[0]?.command).toContain('--reenrol')
    const refused = makeDeps()
    await expect(vaultConfigureAction(options({reenrol: true}), refused.deps)).rejects.toThrow('--root')
    expect(refused.spawned).toEqual([])
    expect(refused.prompts).toEqual([])
  })
})

describe('vault configure is checkout-only', () => {
  it('says so, with the supported invocation, when the repository root cannot be found', async () => {
    const {deps, spawned, prompts} = makeDeps({
      repoRoot: () => {
        throw new Error('Workspace root not found: could not locate a package.json ...')
      },
    })
    const error = await vaultConfigureAction(options({root: true}), deps).catch((error_: unknown) => error_)
    expect((error as Error).message).toBe(CHECKOUT_ONLY_MESSAGE)
    expect(CHECKOUT_ONLY_MESSAGE).toBe(
      'vault configure runs from a marcusrbrown/infra checkout: `bun packages/cli/src/cli.ts vault configure …`',
    )
    expect(prompts).toEqual([])
    expect(spawned).toEqual([])
  })

  it('says so, and not "script not found", when the root exists but apps/vault does not', async () => {
    const {deps, spawned} = makeDeps({exists: () => false})
    const error = await vaultConfigureAction(options({root: true}), deps).catch((error_: unknown) => error_)
    expect((error as Error).message).toBe(CHECKOUT_ONLY_MESSAGE)
    expect(spawned).toEqual([])
  })

  it('fails fast in a packaged layout (an installed @marcusrbrown/infra, dist/ inside node_modules) before any prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'infra-packaged-'))
    try {
      const dist = join(dir, 'node_modules', '@marcusrbrown', 'infra', 'dist')
      mkdirSync(dist, {recursive: true})
      writeFileSync(
        join(dir, 'node_modules', '@marcusrbrown', 'infra', 'package.json'),
        '{"name":"@marcusrbrown/infra"}',
      )
      writeFileSync(join(dir, 'package.json'), '{"name":"some-app"}')
      const real = defaultConfigureDeps(dist)
      const prompts: string[] = []
      const spawned: string[][] = []
      const error = await vaultConfigureAction(options({root: true}), {
        ...real,
        env: {PATH: '/usr/bin', HOME: '/home/op'},
        isTty: true,
        prompt: async message => {
          prompts.push(message)
          return ROOT_TOKEN
        },
        spawn: command => {
          spawned.push(command)
          return {exited: Promise.resolve(0)}
        },
      }).catch((error_: unknown) => error_)
      expect((error as Error).message).toBe(CHECKOUT_ONLY_MESSAGE)
      expect(prompts).toEqual([])
      expect(spawned).toEqual([])
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe('the process exit code of the registered command', () => {
  const entry = resolve(import.meta.dir, '__fixtures__', 'configure-entry.ts')
  const run = async (childExit: number, ...flags: string[]) => {
    const proc = Bun.spawn(['bun', '--env-file=/dev/null', entry, 'vault', 'configure', ...flags], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        NO_COLOR: '1',
        CONFIGURE_STUB_EXIT: String(childExit),
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return {stdout, stderr, exitCode}
  }

  it.each([
    [0, 0],
    [1, 1],
    [3, 3],
    [4, 4],
    [137, 3],
  ])('--revoke-root: a child that exits %i makes the process exit %i', async (child, expected) => {
    const {exitCode} = await run(child, '--revoke-root')
    expect(exitCode).toBe(expected)
  })

  it.each([
    [2, 3],
    [255, 3],
  ])('--revoke-root: an unexpected child exit %i is an unknown outcome and exits %i', async (child, expected) => {
    expect((await run(child, '--revoke-root')).exitCode).toBe(expected)
  })

  it.each([0, 1, 3, 4, 137])(
    'a root apply that exits %i exits 0 or 1 only: the revoke codes belong to --revoke-root',
    async child => {
      const {exitCode} = await run(child, '--root')
      expect(exitCode).toBe(child === 0 ? 0 : 1)
    },
  )

  it('still prints the child-code message for 3 and 4, with no claim about the token', async () => {
    const unknown = await run(3, '--revoke-root')
    expect(unknown.stderr).toContain('the outcome is unknown')
    const rejected = await run(4, '--revoke-root')
    expect(rejected.stderr).toContain('the supplied token was rejected')
    for (const {stderr} of [unknown, rejected])
      expect(stderr).not.toMatch(/still valid|already revoked|curl|X-Vault-Token/i)
  })

  it('--help lists exactly the codes the process returns: 0, 1, 3 and 4', async () => {
    const {stdout} = await run(0, '--help')
    expect(stdout).toMatch(/Exit codes/)
    for (const line of [/0\s.*success/i, /\b1\s.*failure/i, /\b3\s.*unknown/i, /\b4\s.*rejected/i]) {
      expect(stdout).toMatch(line)
    }
    expect(stdout).not.toMatch(/\bexit(s)? [256]\b/)
  })
})

describe('the source CLI from a checkout (smoke)', () => {
  const root = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn(['bun', '--env-file=/dev/null', 'packages/cli/src/cli.ts', 'vault', 'configure', ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        NO_COLOR: '1',
        VAULT_HOST: 'vault.invalid',
        ...env,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return {stdout, stderr, exitCode}
  }

  it('--root --dry-run with stdin closed prints the plan, exits 0, and asks for and sends nothing', async () => {
    const {stdout, stderr, exitCode} = await run(['--root', '--dry-run'])
    expect(exitCode).toBe(0)
    expect(stdout).toContain('Dry run: vault configure')
    expect(stdout).toContain('--token-kind root')
    expect(stdout).not.toMatch(/Root token|unreachable|ENOTFOUND/)
    expect(stderr).toBe('')
  })

  it('--root with stdin closed fails cleanly at the token prompt, before any network call', async () => {
    const {stdout, stderr, exitCode} = await run(['--root'], {VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET})
    expect(exitCode).toBe(1)
    expect(`${stdout}${stderr}`).toMatch(/terminal/)
    // vault.invalid cannot resolve: had a request been sent, the error would say so.
    expect(`${stdout}${stderr}`).not.toMatch(/ENOTFOUND|could not be reached|network error|HTTP \d{3}/)
  })

  it('without --root fails with the operator-session message and sends nothing', async () => {
    // GITHUB_ACTIONS keeps the real Touch ID helper out of this subprocess: no build, no prompt, no Keychain.
    const {stdout, stderr, exitCode} = await run([], {GITHUB_ACTIONS: 'true'})
    expect(exitCode).toBe(1)
    expect(`${stdout}${stderr}`).toMatch(/operator session/)
  })

  it('--root without VAULT_OIDC_CLIENT_SECRET names it before the token prompt', async () => {
    const {stdout, stderr, exitCode} = await run(['--root'])
    expect(exitCode).toBe(1)
    expect(`${stdout}${stderr}`).toContain('VAULT_OIDC_CLIENT_SECRET')
    expect(`${stdout}${stderr}`).not.toMatch(/Root token|terminal/)
  })

  it('--help says it runs from a checkout only, and describes the separate revoke and re-enrol steps', async () => {
    const {stdout, exitCode} = await run(['--help'])
    expect(exitCode).toBe(0)
    expect(stdout).toContain('checkout')
    expect(stdout).toContain('--revoke-root')
    expect(stdout).toContain('--reenrol')
    expect(stdout).not.toMatch(/then revoke the root token\./)
    expect(stdout).not.toMatch(/curl|X-Vault-Token/i)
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

describe('operatorTokenSource: the operator session behind `vault configure`', () => {
  // Releasing the session renews it (`auth/token/renew-self`). Every call here gets a fake store, and the real fetch is
  // watched: no test in this block may reach a network.
  let realFetch: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>
  beforeEach(() => {
    realFetch = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      throw new Error('a test reached the network')
    }) as unknown as typeof fetch)
  })
  afterEach(() => {
    expect(realFetch).not.toHaveBeenCalled()
    realFetch.mockRestore()
  })
  const store = fakeStore({})

  it('releases the session after Touch ID, with a reason naming the command, and hands over its token', async () => {
    const session = fakeSessionStore()
    const result = await operatorTokenSource({
      env: {VAULT_HOST: 'vault.example.test'},
      session: session.store,
      fetch: store.fetch,
    })()
    expect(result).toEqual({ok: true, token: SESSION_TOKEN_TEXT})
    expect(session.reasons).toEqual(['vault configure'])
    // The one request the release makes is the renewal, and it went to the fake store.
    expect(store.renewals.map(call => call.path)).toEqual(['auth/token/renew-self'])
  })

  it('reports why a refused session gave no token, with `infra login` guidance for a missing one', async () => {
    const session = fakeSessionStore({
      release: refusal('no-session', 'No operator session is stored. Run `infra login`.'),
    })
    const result = await operatorTokenSource({
      env: {VAULT_HOST: 'vault.example.test'},
      session: session.store,
      fetch: store.fetch,
    })()
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('infra login')
  })

  it('has no session in GitHub Actions and never calls the helper', async () => {
    const session = fakeSessionStore()
    const result = await operatorTokenSource({
      env: {GITHUB_ACTIONS: 'true'},
      session: session.store,
      fetch: store.fetch,
    })()
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('operator session')
    expect(session.calls).toEqual([])
  })

  it('is the default operator source, so a later run needs only `infra login`', () => {
    expect(defaultConfigureDeps().tokenSources?.operator).toBeFunction()
    expect(defaultConfigureDeps().tokenSources?.root).toBeUndefined()
  })
})
