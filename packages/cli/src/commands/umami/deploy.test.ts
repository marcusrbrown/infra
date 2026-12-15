import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {RELEASE_INPUT_NAME, runStubDeploy, SENTINEL_NAME} from '../../lib/local-deploy-fixture'
import {
  getUmamiDeployEnv,
  getUmamiLocalDeployCommand,
  getUmamiRemoteDispatchCommand,
  validateUmamiRemotePreconditions,
} from './deploy'

const repoRoot = resolve(import.meta.dir, '../../../../..')

const envKeys = [
  'HOME',
  'PATH',
  'SSH_AUTH_SOCK',
  'UMAMI_DOMAIN',
  'UMAMI_APP_SECRET',
  'UMAMI_DB_PASSWORD',
  'UMAMI_ADMIN_PASSWORD',
  'UMAMI_SSH_KEY',
] as const

type ManagedEnvKey = (typeof envKeys)[number]

let originalEnv: Partial<Record<ManagedEnvKey, string | undefined>>

function restoreManagedEnv(): void {
  for (const key of envKeys) {
    const value = originalEnv[key]
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}

function setManagedEnv(overrides: Partial<Record<ManagedEnvKey, string | undefined>>): void {
  restoreManagedEnv()
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key as ManagedEnvKey]
    } else {
      process.env[key as ManagedEnvKey] = value
    }
  }
}

beforeEach(() => {
  originalEnv = {}
  for (const key of envKeys) {
    originalEnv[key] = process.env[key]
  }
})

afterEach(() => {
  restoreManagedEnv()
})

// ─── getUmamiDeployEnv ────────────────────────────────────────────────────────

describe('getUmamiDeployEnv', () => {
  it('returns env object with required keys when all are set', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      UMAMI_DOMAIN: 'metrics.fro.bot',
    })

    const env = getUmamiDeployEnv(process.env)

    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/home/user')
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    expect(env.UMAMI_DOMAIN).toBe('metrics.fro.bot')
  })

  it('throws when PATH is missing', () => {
    setManagedEnv({PATH: undefined, HOME: '/home/user', SSH_AUTH_SOCK: '/tmp/ssh-agent.sock'})

    expect(() => getUmamiDeployEnv(process.env)).toThrow('PATH is required')
  })

  it('throws when HOME is missing', () => {
    setManagedEnv({PATH: '/usr/bin:/bin', HOME: undefined, SSH_AUTH_SOCK: '/tmp/ssh-agent.sock'})

    expect(() => getUmamiDeployEnv(process.env)).toThrow('HOME is required')
  })

  it('throws when SSH_AUTH_SOCK is missing and no UMAMI_SSH_KEY either', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: undefined,
      UMAMI_SSH_KEY: undefined,
    })

    expect(() => getUmamiDeployEnv(process.env)).toThrow('Local deploy needs an SSH context')
  })

  it('succeeds with only SSH_AUTH_SOCK set (no UMAMI_SSH_KEY)', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      UMAMI_SSH_KEY: undefined,
    })

    const env = getUmamiDeployEnv(process.env)

    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    expect('UMAMI_SSH_KEY' in env).toBe(false)
  })

  it('succeeds with only UMAMI_SSH_KEY set (no SSH_AUTH_SOCK) and includes the key in env', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: undefined,
      UMAMI_SSH_KEY: 'ssh-ed25519 AAAA...',
    })

    const env = getUmamiDeployEnv(process.env)

    expect(env.UMAMI_SSH_KEY).toBe('ssh-ed25519 AAAA...')
    expect('SSH_AUTH_SOCK' in env).toBe(false)
  })

  it('includes optional umami env vars when set', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      UMAMI_APP_SECRET: 'secret123',
      UMAMI_DB_PASSWORD: 'dbpass',
      UMAMI_ADMIN_PASSWORD: 'adminpass',
    })

    const env = getUmamiDeployEnv(process.env)

    expect(env.UMAMI_APP_SECRET).toBe('secret123')
    expect(env.UMAMI_DB_PASSWORD).toBe('dbpass')
    expect(env.UMAMI_ADMIN_PASSWORD).toBe('adminpass')
  })
})

// ─── validateUmamiRemotePreconditions ─────────────────────────────────────────

describe('validateUmamiRemotePreconditions', () => {
  it('throws a clear error when gh is not available', () => {
    // We cannot reliably mock Bun.which, so we test the function contract:
    // if gh is not installed, it should throw with a helpful message.
    // This test verifies the error message shape by calling with a known-missing binary.
    // In CI where gh IS installed, we skip this test.
    if (Bun.which('gh')) {
      // gh is available — just verify the function does not throw
      expect(() => validateUmamiRemotePreconditions()).not.toThrow()
      return
    }

    expect(() => validateUmamiRemotePreconditions()).toThrow('gh CLI is required')
  })
})

// ─── deploy command (subprocess integration via CLI) ─────────────────────────

describe('deploy command', () => {
  it('dry-run remote mode prints planned gh workflow run command without executing', async () => {
    const proc = Bun.spawn(['bun', 'run', 'packages/cli/src/cli.ts', 'umami', 'deploy', '--dry-run'], {
      cwd: repoRoot,
      env: {...process.env, NO_COLOR: '1'},
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const [stdout, _stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Dry run')
    expect(stdout).toContain('gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=umami')
    // The callee has no trigger of its own: it is never named as the workflow to run.
    expect(stdout).not.toContain('deploy-umami.yaml')
  })

  it('dry-run local mode prints planned bun command without executing', async () => {
    const proc = Bun.spawn(['bun', 'run', 'packages/cli/src/cli.ts', 'umami', 'deploy', '--local', '--dry-run'], {
      cwd: repoRoot,
      env: {...process.env, NO_COLOR: '1'},
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const [stdout, _stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).toBe(0)
    expect(stdout).toContain('Dry run')
    expect(stdout).toContain('apps/umami')
    expect(stdout).toContain('--env-file=/dev/null')
    expect(stdout).not.toContain('--no-env-file')
  })
})

describe('getUmamiRemoteDispatchCommand', () => {
  it('dispatches the router with the umami target, never the callee workflow', () => {
    expect(getUmamiRemoteDispatchCommand()).toEqual([
      'gh',
      'workflow',
      'run',
      'deploy.yaml',
      '--repo',
      'marcusrbrown/infra',
      '-f',
      'app=umami',
    ])
  })
})

describe('getUmamiLocalDeployCommand', () => {
  const packageScripts = (
    JSON.parse(readFileSync(resolve(import.meta.dir, '../../../../..', 'apps/umami/package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
  ).scripts

  it('runs the entry point under --env-file=/dev/null from apps/umami by default', () => {
    expect(getUmamiLocalDeployCommand()).toEqual({
      argv: [process.execPath, '--env-file=/dev/null', 'run', 'src/deploy.ts'],
      cwd: 'apps/umami',
    })
  })

  it('runs the same entry point as the package deploy script', () => {
    expect(packageScripts.deploy).toBe('bun run src/deploy.ts')
  })

  it('does not hand a .env in the deploy directory to the deploy script', async () => {
    const report = await runStubDeploy(({dir}) => getUmamiLocalDeployCommand(dir), {
      UMAMI_DOMAIN: 'umami.example.test',
    })

    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
    expect(report.env[RELEASE_INPUT_NAME]).toBeUndefined()
    expect(report.env.UMAMI_DOMAIN).toBe('umami.example.test')
  })
})
