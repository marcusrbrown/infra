import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {loadInputManifest} from '../../lib/vault/input-manifest'
import {
  DASHBOARD_LOCAL_DEPLOY_ENV,
  getDashboardDeployEnv,
  getDashboardLocalDeployCommand,
  validateDashboardRemotePreconditions,
} from './deploy'

const repoRoot = resolve(import.meta.dir, '../../../../..')

const envKeys = [
  'HOME',
  'PATH',
  'SSH_AUTH_SOCK',
  'DASHBOARD_DOMAIN',
  'DASHBOARD_SSH_KEY',
  'DASHBOARD_GITHUB_APP_ID',
  'DASHBOARD_GITHUB_APP_KEY',
  'DASHBOARD_FRO_BOT_APP_ID',
  'DASHBOARD_FRO_BOT_APP_KEY',
  'DASHBOARD_OAUTH_CLIENT_ID',
  'DASHBOARD_OAUTH_CLIENT_SECRET',
  'DASHBOARD_OPERATOR_LOGIN',
  'DASHBOARD_COOKIE_KEY',
  'DASHBOARD_OPERATOR_PUSH_ENABLED',
  'GATEWAY_VPC_IP',
  'DEPLOY_VERSION',
  'DEPLOY_DIGEST',
  'DIGITALOCEAN_ACCESS_TOKEN',
  'GITHUB_TOKEN',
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
  // Start from a clean slate so an operator's ambient DASHBOARD_* variables cannot leak into assertions.
  for (const key of envKeys) {
    delete process.env[key]
  }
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

// ─── getDashboardDeployEnv ────────────────────────────────────────────────────

describe('getDashboardDeployEnv', () => {
  it('returns env object with required keys when all are set', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      DASHBOARD_DOMAIN: 'dashboard.fro.bot',
    })

    const env = getDashboardDeployEnv(process.env)

    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/home/user')
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    expect(env.DASHBOARD_DOMAIN).toBe('dashboard.fro.bot')
  })

  it('throws when PATH is missing', () => {
    setManagedEnv({PATH: undefined, HOME: '/home/user', SSH_AUTH_SOCK: '/tmp/ssh-agent.sock'})

    expect(() => getDashboardDeployEnv(process.env)).toThrow('PATH is required')
  })

  it('throws when HOME is missing', () => {
    setManagedEnv({PATH: '/usr/bin:/bin', HOME: undefined, SSH_AUTH_SOCK: '/tmp/ssh-agent.sock'})

    expect(() => getDashboardDeployEnv(process.env)).toThrow('HOME is required')
  })

  it('throws when SSH_AUTH_SOCK is missing and no DASHBOARD_SSH_KEY either', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: undefined,
      DASHBOARD_SSH_KEY: undefined,
    })

    expect(() => getDashboardDeployEnv(process.env)).toThrow('Local deploy needs an SSH context')
  })

  it('succeeds with only SSH_AUTH_SOCK set (no DASHBOARD_SSH_KEY)', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      DASHBOARD_SSH_KEY: undefined,
    })

    const env = getDashboardDeployEnv(process.env)

    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    expect('DASHBOARD_SSH_KEY' in env).toBe(false)
  })

  it('succeeds with only DASHBOARD_SSH_KEY set (no SSH_AUTH_SOCK) and includes the key in env', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: undefined,
      DASHBOARD_SSH_KEY: 'ssh-ed25519 AAAA...',
    })

    const env = getDashboardDeployEnv(process.env)

    expect(env.DASHBOARD_SSH_KEY).toBe('ssh-ed25519 AAAA...')
    expect('SSH_AUTH_SOCK' in env).toBe(false)
  })

  it('forwards every named deploy input that is set', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      DASHBOARD_DOMAIN: 'dashboard.fro.bot',
      DASHBOARD_GITHUB_APP_ID: '123456',
      DASHBOARD_GITHUB_APP_KEY: '-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----',
      DASHBOARD_FRO_BOT_APP_ID: '654321',
      DASHBOARD_FRO_BOT_APP_KEY: '-----BEGIN RSA PRIVATE KEY-----\nfrobot\n-----END RSA PRIVATE KEY-----',
      DASHBOARD_OAUTH_CLIENT_ID: 'Iv1.abc123',
      DASHBOARD_OAUTH_CLIENT_SECRET: 'oauthsecret',
      DASHBOARD_OPERATOR_LOGIN: 'marcusrbrown',
      DASHBOARD_COOKIE_KEY: 'cookiekey',
      DASHBOARD_OPERATOR_PUSH_ENABLED: 'true',
      GATEWAY_VPC_IP: '10.116.0.2',
    })

    const env = getDashboardDeployEnv(process.env)

    expect(env.DASHBOARD_DOMAIN).toBe('dashboard.fro.bot')
    expect(env.DASHBOARD_GITHUB_APP_ID).toBe('123456')
    expect(env.DASHBOARD_FRO_BOT_APP_ID).toBe('654321')
    expect(env.DASHBOARD_FRO_BOT_APP_KEY).toContain('frobot')
    expect(env.DASHBOARD_OAUTH_CLIENT_ID).toBe('Iv1.abc123')
    expect(env.DASHBOARD_OAUTH_CLIENT_SECRET).toBe('oauthsecret')
    expect(env.DASHBOARD_OPERATOR_LOGIN).toBe('marcusrbrown')
    expect(env.DASHBOARD_COOKIE_KEY).toBe('cookiekey')
    expect(env.DASHBOARD_OPERATOR_PUSH_ENABLED).toBe('true')
    expect(env.GATEWAY_VPC_IP).toBe('10.116.0.2')
  })

  it.each(['true', 'false'])('forwards DASHBOARD_OPERATOR_PUSH_ENABLED=%s', value => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/a',
      DASHBOARD_OPERATOR_PUSH_ENABLED: value,
    })
    expect(getDashboardDeployEnv(process.env).DASHBOARD_OPERATOR_PUSH_ENABLED).toBe(value)
  })

  it.each(['TRUE', 'yes', '1', '', ' true'])(
    'refuses DASHBOARD_OPERATOR_PUSH_ENABLED=%p before any remote action',
    value => {
      setManagedEnv({
        PATH: '/usr/bin:/bin',
        HOME: '/home/user',
        SSH_AUTH_SOCK: '/tmp/a',
        DASHBOARD_OPERATOR_PUSH_ENABLED: value,
      })
      expect(() => getDashboardDeployEnv(process.env)).toThrow('DASHBOARD_OPERATOR_PUSH_ENABLED')
    },
  )

  it('omits deploy inputs that are not set instead of forwarding empty strings', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      DASHBOARD_DOMAIN: 'dashboard.fro.bot',
    })

    const env = getDashboardDeployEnv(process.env)

    expect(Object.keys(env).toSorted()).toEqual(['DASHBOARD_DOMAIN', 'HOME', 'PATH', 'SSH_AUTH_SOCK'])
  })

  it('does not forward unrelated ambient variables or release inputs', () => {
    setManagedEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      DASHBOARD_DOMAIN: 'dashboard.fro.bot',
      DIGITALOCEAN_ACCESS_TOKEN: 'do-token',
      GITHUB_TOKEN: 'gh-token',
      DEPLOY_VERSION: '2026.06.50',
      DEPLOY_DIGEST: `sha256:${'a'.repeat(64)}`,
    })

    const env = getDashboardDeployEnv(process.env)

    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/home/user')
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    expect(env.DASHBOARD_DOMAIN).toBe('dashboard.fro.bot')
    for (const name of ['DIGITALOCEAN_ACCESS_TOKEN', 'GITHUB_TOKEN', 'DEPLOY_VERSION', 'DEPLOY_DIGEST']) {
      expect(name in env).toBe(false)
    }
  })
})

// ─── DASHBOARD_LOCAL_DEPLOY_ENV ───────────────────────────────────────────────

describe('DASHBOARD_LOCAL_DEPLOY_ENV', () => {
  // `packages/` never imports `apps/`, so the list is pinned to the deploy script's source instead.
  const deploySource = readFileSync(resolve(repoRoot, 'apps/dashboard/src/deploy.ts'), 'utf8')
  const workflowSource = readFileSync(resolve(repoRoot, '.github/workflows/deploy-dashboard.yaml'), 'utf8')
  const basics = ['PATH', 'HOME', 'SSH_AUTH_SOCK']
  const remoteOnly = ['DEPLOY_VERSION', 'DEPLOY_DIGEST']
  // The entry point reads the runner's step-output file for the workflow. It is a workflow-runner variable, not an input.
  const runnerOnly = ['GITHUB_OUTPUT']

  it('covers every variable apps/dashboard/src/deploy.ts reads, except the remote-only release inputs', () => {
    const read = new Set([...deploySource.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)].map(match => match[1] as string))

    expect(read.size).toBeGreaterThan(10)
    const covered = new Set<string>([...basics, ...remoteOnly, ...runnerOnly, ...DASHBOARD_LOCAL_DEPLOY_ENV])
    expect([...read].filter(name => !covered.has(name))).toEqual([])
  })

  it('forwards no name the deploy script does not read', () => {
    for (const name of DASHBOARD_LOCAL_DEPLOY_ENV) {
      expect(deploySource).toContain(`env.${name}`)
    }
  })

  it('matches the store inputs the manifest declares for deploy:dashboard, and the workflow step passes only the release inputs', () => {
    const declared = inputsForCommand(loadInputManifest(), 'deploy:dashboard')
      .filter(input => input.record !== null)
      .map(input => input.name)
    expect(declared.length).toBeGreaterThan(10)
    expect(declared.toSorted()).toEqual([...DASHBOARD_LOCAL_DEPLOY_ENV].toSorted())
    const step = workflowSource.split('      - name: Deploy dashboard\n')[1]?.split('        run:')[0] ?? ''
    const inputs = [...step.matchAll(/^ {10}([A-Z][A-Z0-9_]*):/gm)].map(match => match[1] as string)
    expect(inputs.toSorted()).toEqual([...remoteOnly].toSorted())
  })

  it('never carries an unrelated token', () => {
    for (const name of DASHBOARD_LOCAL_DEPLOY_ENV) {
      expect(name).not.toMatch(/DIGITALOCEAN|^GITHUB_TOKEN$/)
    }
  })
})

// ─── getDashboardLocalDeployCommand ───────────────────────────────────────────

describe('getDashboardLocalDeployCommand', () => {
  it('does not hand a .env in the deploy directory to the deploy script', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'dashboard-local-deploy-'))
    try {
      mkdirSync(join(appDir, 'src'))
      writeFileSync(
        join(appDir, 'src', 'deploy.ts'),
        'console.log(JSON.stringify({sentinel: process.env.SENTINEL ?? null, version: process.env.DEPLOY_VERSION ?? null, domain: process.env.DASHBOARD_DOMAIN ?? null}))\n',
      )
      writeFileSync(join(appDir, '.env'), 'SENTINEL=leaked\nDEPLOY_VERSION=2026.06.50\n')
      // The package script the old command ran, so the same fixture exercises both commands.
      writeFileSync(join(appDir, 'package.json'), JSON.stringify({scripts: {deploy: 'bun run src/deploy.ts'}}))

      const {argv, cwd} = getDashboardLocalDeployCommand(appDir)
      const proc = Bun.spawn(argv, {
        cwd,
        env: {PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DASHBOARD_DOMAIN: 'dashboard.example.test'},
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])

      expect(exitCode).toBe(0)
      expect(JSON.parse(stdout)).toEqual({sentinel: null, version: null, domain: 'dashboard.example.test'})
    } finally {
      rmSync(appDir, {recursive: true, force: true})
    }
  })

  it('runs the entry point from apps/dashboard by default', () => {
    expect(getDashboardLocalDeployCommand()).toEqual({
      argv: [process.execPath, '--env-file=/dev/null', 'run', 'src/deploy.ts'],
      cwd: 'apps/dashboard',
    })
  })
})

// ─── validateDashboardRemotePreconditions ─────────────────────────────────────

describe('validateDashboardRemotePreconditions', () => {
  it('throws a clear error when gh is not available', () => {
    // We cannot reliably mock Bun.which, so we test the function contract:
    // if gh is not installed, it should throw with a helpful message.
    // This test verifies the error message shape by calling with a known-missing binary.
    // In CI where gh IS installed, we skip this test.
    if (Bun.which('gh')) {
      // gh is available — just verify the function does not throw
      expect(() => validateDashboardRemotePreconditions()).not.toThrow()
      return
    }

    expect(() => validateDashboardRemotePreconditions()).toThrow('gh CLI is required')
  })
})

// ─── deploy command (subprocess integration via CLI) ─────────────────────────

describe('deploy command', () => {
  it('dry-run remote mode prints planned gh workflow run command without executing', async () => {
    const proc = Bun.spawn(['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--dry-run'], {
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
    expect(stdout).toContain('gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=dashboard')
    // The callee has no trigger of its own: it is never named as the workflow to run.
    expect(stdout).not.toContain('deploy-dashboard.yaml')
    expect(stdout).not.toContain('-f version=')
    expect(stdout).not.toContain('-f digest=')
  })

  it('dry-run local mode prints planned bun command without executing', async () => {
    const proc = Bun.spawn(['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--local', '--dry-run'], {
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
    expect(stdout).toContain('apps/dashboard')
  })

  it('dry-run remote with --image-version prints -f version= in planned command', async () => {
    const proc = Bun.spawn(
      ['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--image-version', '2026.06.50', '--dry-run'],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [stdout, _stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).toBe(0)
    expect(stdout).toContain('gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=dashboard')
    expect(stdout).toContain('-f version=2026.06.50')
    expect(stdout).not.toContain('-f digest=')
  })

  it('dry-run remote with --image-version and --digest prints both -f entries in planned command', async () => {
    const digest = `sha256:${'a'.repeat(64)}`
    const proc = Bun.spawn(
      [
        'bun',
        'run',
        'packages/cli/src/cli.ts',
        'dashboard',
        'deploy',
        '--image-version',
        '2026.06.50',
        '--digest',
        digest,
        '--dry-run',
      ],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [stdout, _stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).toBe(0)
    expect(stdout).toContain('gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=dashboard')
    expect(stdout).toContain('-f version=2026.06.50')
    expect(stdout).toContain(`-f digest=${digest}`)
  })

  it('rejects --digest without --image-version with a non-zero exit and helpful message', async () => {
    const digest = `sha256:${'b'.repeat(64)}`
    const proc = Bun.spawn(
      ['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--digest', digest, '--dry-run'],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('--digest requires --image-version')
  })

  it('rejects --image-version without a value', async () => {
    const proc = Bun.spawn(
      ['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--image-version', '--dry-run'],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('image-version')
  })

  it('rejects --digest without a value', async () => {
    const proc = Bun.spawn(['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--digest', '--dry-run'], {
      cwd: repoRoot,
      env: {...process.env, NO_COLOR: '1'},
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('digest')
  })

  it('rejects an invalid CalVer image version before dispatching', async () => {
    const proc = Bun.spawn(
      ['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--image-version', 'latest', '--dry-run'],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('Invalid version')
  })

  it('rejects a semver image version string before dispatching', async () => {
    const proc = Bun.spawn(
      ['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--image-version', 'v1.2.3', '--dry-run'],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('Invalid version')
  })

  it('rejects a malformed digest (too short) before dispatching', async () => {
    const proc = Bun.spawn(
      [
        'bun',
        'run',
        'packages/cli/src/cli.ts',
        'dashboard',
        'deploy',
        '--image-version',
        '2026.06.50',
        '--digest',
        'sha256:bad',
        '--dry-run',
      ],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('Invalid digest')
  })

  it('rejects digest without image-version before checking digest shape', async () => {
    const proc = Bun.spawn(
      ['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--digest', 'sha256:bad', '--dry-run'],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('--digest requires --image-version')
  })

  it('rejects a non-sha256 digest algorithm before dispatching', async () => {
    const proc = Bun.spawn(
      [
        'bun',
        'run',
        'packages/cli/src/cli.ts',
        'dashboard',
        'deploy',
        '--image-version',
        '2026.06.50',
        '--digest',
        `md5:${'c'.repeat(64)}`,
        '--dry-run',
      ],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('Invalid digest')
  })

  it('rejects --image-version with --local as a remote-only flag combination', async () => {
    const proc = Bun.spawn(
      [
        'bun',
        'run',
        'packages/cli/src/cli.ts',
        'dashboard',
        'deploy',
        '--local',
        '--image-version',
        '2026.06.50',
        '--dry-run',
      ],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('--local')
    expect(stderr).toContain('--image-version')
  })

  it('rejects --digest with --local as a remote-only flag combination', async () => {
    const digest = `sha256:${'d'.repeat(64)}`
    const proc = Bun.spawn(
      ['bun', 'run', 'packages/cli/src/cli.ts', 'dashboard', 'deploy', '--local', '--digest', digest, '--dry-run'],
      {
        cwd: repoRoot,
        env: {...process.env, NO_COLOR: '1'},
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    const [_stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain('--local')
    expect(stderr).toContain('--digest')
  })
})
