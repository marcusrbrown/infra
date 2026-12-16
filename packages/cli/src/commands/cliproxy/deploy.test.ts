import {resolve} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, spyOn} from 'bun:test'

import {RELEASE_INPUT_NAME, runStubDeploy, SENTINEL_NAME} from '../../lib/local-deploy-fixture'
import {
  getLocalDeployCommand,
  getLocalDeployEnv,
  getRemoteDispatchCommand,
  resolveLocalDeployScriptPath,
  validateRemotePreconditions,
} from './deploy'

const cliDir = resolve(import.meta.dir, '../../..')

const envKeys = [
  'CLIPROXY_API_KEY',
  'CLIPROXY_DOMAIN',
  'CLIPROXY_MANAGEMENT_KEY',
  'CLIPROXY_OPENCODE_GO_KEY',
  'HOME',
  'PATH',
  'SSH_AUTH_SOCK',
] as const

type ManagedEnvKey = (typeof envKeys)[number]

let originalEnv: Partial<Record<ManagedEnvKey, string | undefined>>

function restoreManagedEnv(): void {
  for (const key of envKeys) {
    const value = originalEnv[key]

    if (value === undefined) {
      delete process.env[key]
      continue
    }

    process.env[key] = value
  }
}

function setManagedEnv(overrides: Partial<Record<ManagedEnvKey, string | undefined>>): void {
  restoreManagedEnv()

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key]
      continue
    }

    process.env[key as ManagedEnvKey] = value
  }
}

async function runDeployCommand(
  args: string[],
  envOverrides: Partial<Record<ManagedEnvKey, string | undefined>> = {},
): Promise<{stdout: string; stderr: string; exitCode: number}> {
  const env = {...process.env}

  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key]
      continue
    }

    env[key] = value
  }

  const proc = Bun.spawn(['bun', 'src/cli.ts', 'cliproxy', 'deploy', ...args], {
    cwd: cliDir,
    env: {
      ...env,
      HOME: env.HOME ?? '/tmp/test-home',
      NO_COLOR: '1',
      PATH: env.PATH ?? '/usr/bin:/bin',
      SSH_AUTH_SOCK: env.SSH_AUTH_SOCK ?? '/tmp/test-sock',
    },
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

describe('cliproxy deploy', () => {
  beforeEach(() => {
    originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  })

  afterEach(() => {
    restoreManagedEnv()
  })

  describe('resolveLocalDeployScriptPath', () => {
    it('returns a string path containing deploy.ts', () => {
      const deployScriptPath = resolveLocalDeployScriptPath()

      expect(typeof deployScriptPath).toBe('string')
      expect(deployScriptPath).toContain('deploy.ts')
    })
  })

  describe('getLocalDeployEnv', () => {
    it('returns the expected deploy environment when required variables are present', () => {
      setManagedEnv({
        CLIPROXY_API_KEY: undefined,
        CLIPROXY_DOMAIN: 'cliproxy.example.com',
        CLIPROXY_MANAGEMENT_KEY: 'test-management-key',
        CLIPROXY_OPENCODE_GO_KEY: undefined,
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      expect(getLocalDeployEnv(process.env)).toEqual({
        CLIPROXY_API_KEY: '',
        CLIPROXY_DOMAIN: 'cliproxy.example.com',
        CLIPROXY_MANAGEMENT_KEY: 'test-management-key',
        CLIPROXY_OPENCODE_GO_KEY: '',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
    })

    it('passes the OpenCode Go and downstream keys through to the local deploy script', () => {
      setManagedEnv({
        CLIPROXY_API_KEY: 'downstream-key-value',
        CLIPROXY_OPENCODE_GO_KEY: 'go-key-value',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      const env = getLocalDeployEnv(process.env)

      expect(env.CLIPROXY_OPENCODE_GO_KEY).toBe('go-key-value')
      expect(env.CLIPROXY_API_KEY).toBe('downstream-key-value')
    })

    it('throws when PATH is missing', () => {
      setManagedEnv({
        HOME: '/tmp/test-home',
        PATH: undefined,
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      expect(() => getLocalDeployEnv(process.env)).toThrow(/PATH/)
    })

    it('throws when HOME is missing', () => {
      setManagedEnv({
        HOME: undefined,
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      expect(() => getLocalDeployEnv(process.env)).toThrow(/HOME/)
    })

    it('throws when SSH_AUTH_SOCK is missing', () => {
      setManagedEnv({
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: undefined,
      })

      expect(() => getLocalDeployEnv(process.env)).toThrow(/SSH_AUTH_SOCK/)
    })
  })

  describe('validateRemotePreconditions', () => {
    it('does not throw when gh is available', () => {
      const whichSpy = spyOn(Bun, 'which').mockReturnValue('/opt/homebrew/bin/gh')

      expect(() => validateRemotePreconditions()).not.toThrow()

      whichSpy.mockRestore()
    })

    it('throws when gh is unavailable', () => {
      const whichSpy = spyOn(Bun, 'which').mockReturnValue(null)

      expect(() => validateRemotePreconditions()).toThrow(/gh CLI is required/)

      whichSpy.mockRestore()
    })
  })

  describe('CLI flag interactions', () => {
    it('prints the local dry-run plan', async () => {
      const deployScriptPath = resolveLocalDeployScriptPath()
      const {stdout, stderr, exitCode} = await runDeployCommand(['--local', '--dry-run'])

      expect(exitCode).toBe(0)
      expect(stderr).toBe('')
      expect(stdout).toContain('Dry run: local CLIProxyAPI deploy')
      expect(stdout).toContain(deployScriptPath)
      expect(stdout).toContain('inputs: read from the store at run time (deploy:cliproxy)')
      expect(stdout).toContain('--env-file=/dev/null')
      expect(stdout).not.toContain('--no-env-file')
    })

    it('prints the remote dry-run plan: the router with the cliproxy target, never the callee', async () => {
      const {stdout, stderr, exitCode} = await runDeployCommand(['--dry-run'])

      expect(exitCode).toBe(0)
      expect(stderr).toBe('')
      expect(stdout).toContain('Dry run: remote CLIProxyAPI deploy')
      expect(stdout).toContain('gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=cliproxy')
      expect(stdout).not.toContain('deploy-cliproxy.yaml')
    })

    it('does not read the keys from the environment, and prints no value', async () => {
      const {stdout, exitCode} = await runDeployCommand(['--local', '--dry-run'], {
        CLIPROXY_API_KEY: 'downstream-key-value',
        CLIPROXY_OPENCODE_GO_KEY: 'go-key-value',
      })

      expect(exitCode).toBe(0)
      expect(stdout).not.toContain('downstream-key-value')
      expect(stdout).not.toContain('go-key-value')
      expect(stdout).not.toContain('CLIPROXY_API_KEY:')
    })

    it('rejects invalid options with a non-zero exit code', async () => {
      const {exitCode} = await runDeployCommand(['--bogus'])

      expect(exitCode).not.toBe(0)
    })
  })
})

describe('getRemoteDispatchCommand', () => {
  it('dispatches the router with the cliproxy target, never the callee workflow', () => {
    expect(getRemoteDispatchCommand()).toEqual([
      'gh',
      'workflow',
      'run',
      'deploy.yaml',
      '--repo',
      'marcusrbrown/infra',
      '-f',
      'app=cliproxy',
    ])
  })
})

describe('getLocalDeployCommand', () => {
  it('runs the script by path under --env-file=/dev/null and keeps the working directory', () => {
    expect(getLocalDeployCommand('/work/infra/apps/cliproxy/src/deploy.ts', {forceConfig: false})).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      '/work/infra/apps/cliproxy/src/deploy.ts',
    ])
  })

  it('passes --force-config after the script path', async () => {
    expect(getLocalDeployCommand('/script.ts', {forceConfig: true})).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      '/script.ts',
      '--force-config',
    ])

    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: getLocalDeployCommand(scriptPath, {forceConfig: true}), cwd: dir}),
      {},
    )
    expect(report.args).toEqual(['--force-config'])
  })

  it('does not hand a .env in the working directory to the deploy script', async () => {
    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: getLocalDeployCommand(scriptPath, {forceConfig: false}), cwd: dir}),
      {CLIPROXY_DOMAIN: 'cliproxy.example.test'},
    )

    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
    expect(report.env[RELEASE_INPUT_NAME]).toBeUndefined()
    expect(report.env.CLIPROXY_DOMAIN).toBe('cliproxy.example.test')
  })
})
