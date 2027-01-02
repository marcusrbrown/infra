import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, spyOn} from 'bun:test'

import {RELEASE_INPUT_NAME, runStubDeploy, SENTINEL_NAME} from '../../lib/local-deploy-fixture'
import {
  getGatewayDeployEnv,
  getGatewayLocalDeployCommand,
  getGatewayLocalDeployPlan,
  getGatewayRemoteDispatchCommand,
  validateGatewayRemotePreconditions,
} from './deploy'

const cliDir = resolve(import.meta.dir, '../../..')

const envKeys = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'DISCORD_APPLICATION_ID',
  'DISCORD_GUILD_ID',
  'DISCORD_TOKEN',
  'FRO_BOT_PAT',
  'GATEWAY_BINDER_ALLOWLIST',
  'GATEWAY_HOST',
  'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
  'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
  'GATEWAY_PRESENCE_CHANNEL_ID',
  'GATEWAY_TRIGGER_ROLE_ID',
  'GATEWAY_WEBHOOK_SECRET',
  'HOME',
  'OBJECT_STORE_HOSTS',
  'PATH',
  'S3_BUCKET',
  'S3_ENDPOINT',
  'S3_REGION',
  'SSH_AUTH_SOCK',
  'WORKSPACE_OPENCODE_AUTH',
  'WORKSPACE_OPENCODE_CONFIG',
  'WORKSPACE_OPENCODE_MODEL',
  'WORKSPACE_OPENCODE_TOKEN',
  'WORKSPACE_OPENCODE_URL',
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
  const env: Record<string, string> = {}

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value
    }
  }

  // Apply overrides: undefined means explicitly unset the key
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key]
    } else {
      env[key] = value
    }
  }

  // Apply defaults only for keys not explicitly overridden
  if (!Object.prototype.hasOwnProperty.call(envOverrides, 'HOME') && !env.HOME) {
    env.HOME = '/tmp/test-home'
  }

  if (!Object.prototype.hasOwnProperty.call(envOverrides, 'PATH') && !env.PATH) {
    env.PATH = '/usr/bin:/bin'
  }

  if (!Object.prototype.hasOwnProperty.call(envOverrides, 'SSH_AUTH_SOCK') && !env.SSH_AUTH_SOCK) {
    env.SSH_AUTH_SOCK = '/tmp/test-sock'
  }

  env.NO_COLOR = '1'

  const proc = Bun.spawn(['bun', 'src/cli.ts', 'gateway', 'deploy', ...args], {
    cwd: cliDir,
    env,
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

describe('gateway deploy', () => {
  beforeEach(() => {
    originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  })

  afterEach(() => {
    restoreManagedEnv()
  })

  describe('getGatewayDeployEnv', () => {
    it('returns the expected deploy environment when required variables are present', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      const env = getGatewayDeployEnv(process.env)

      expect(env.GATEWAY_HOST).toBe('gateway.example.com')
      expect(env.HOME).toBe('/tmp/test-home')
      expect(env.PATH).toBe('/usr/bin:/bin')
      expect(env.SSH_AUTH_SOCK).toBe('/tmp/test-sock')
    })

    it('throws when SSH_AUTH_SOCK is missing', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: undefined,
      })

      expect(() => getGatewayDeployEnv(process.env)).toThrow('SSH_AUTH_SOCK')
    })

    it('throws when PATH is missing', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: undefined,
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      expect(() => getGatewayDeployEnv(process.env)).toThrow('PATH')
    })

    it('passes required gateway env vars to the child process', () => {
      setManagedEnv({
        AWS_ACCESS_KEY_ID: 'test-key-id',
        AWS_SECRET_ACCESS_KEY: 'test-secret',
        AWS_SESSION_TOKEN: undefined,
        DISCORD_APPLICATION_ID: 'test-app-id',
        DISCORD_GUILD_ID: 'test-guild-id',
        DISCORD_TOKEN: 'test-token',
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        OBJECT_STORE_HOSTS: undefined,
        PATH: '/usr/bin:/bin',
        S3_BUCKET: 'test-bucket',
        S3_ENDPOINT: undefined,
        S3_REGION: 'us-east-1',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      const env = getGatewayDeployEnv(process.env)

      expect(env.DISCORD_TOKEN).toBe('test-token')
      expect(env.AWS_ACCESS_KEY_ID).toBe('test-key-id')
      expect(env.AWS_SECRET_ACCESS_KEY).toBe('test-secret')
      expect(env.DISCORD_APPLICATION_ID).toBe('test-app-id')
      expect(env.DISCORD_GUILD_ID).toBe('test-guild-id')
      expect(env.S3_BUCKET).toBe('test-bucket')
      expect(env.S3_REGION).toBe('us-east-1')
      expect(env.GATEWAY_HOST).toBe('gateway.example.com')
      // Optional vars present (empty string when unset)
      expect(env.S3_ENDPOINT).toBe('')
      expect(env.OBJECT_STORE_HOSTS).toBe('')
      expect(env.AWS_SESSION_TOKEN).toBe('')
      // Core vars still present
      expect(env.PATH).toBe('/usr/bin:/bin')
      expect(env.HOME).toBe('/tmp/test-home')
      expect(env.SSH_AUTH_SOCK).toBe('/tmp/test-sock')
    })

    it('forwards S3_ENDPOINT and OBJECT_STORE_HOSTS when present in process.env', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        OBJECT_STORE_HOSTS: 'r2.example.com minio.example.com',
        PATH: '/usr/bin:/bin',
        S3_ENDPOINT: 'https://r2.example.com',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      const env = getGatewayDeployEnv(process.env)

      expect(env.S3_ENDPOINT).toBe('https://r2.example.com')
      expect(env.OBJECT_STORE_HOSTS).toBe('r2.example.com minio.example.com')
    })

    it('forwards AWS_SESSION_TOKEN when present in process.env', () => {
      setManagedEnv({
        AWS_SESSION_TOKEN: 'sts-temporary-token-value',
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      const env = getGatewayDeployEnv(process.env)

      expect(env.AWS_SESSION_TOKEN).toBe('sts-temporary-token-value')
    })

    it('forwards GH_APP_ID and GH_APP_PRIVATE_KEY when present in process.env', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      process.env.GH_APP_ID = '999888'
      process.env.GH_APP_PRIVATE_KEY = '-----BEGIN RSA PRIVATE KEY-----\nfakekey\n-----END RSA PRIVATE KEY-----\n'

      try {
        const env = getGatewayDeployEnv(process.env)
        expect(env.GH_APP_ID).toBe('999888')
        expect(env.GH_APP_PRIVATE_KEY).toBe('-----BEGIN RSA PRIVATE KEY-----\nfakekey\n-----END RSA PRIVATE KEY-----\n')
      } finally {
        delete process.env.GH_APP_ID
        delete process.env.GH_APP_PRIVATE_KEY
      }
    })

    it('forwards DISCORD_PRIVILEGED_INTENTS when present in process.env', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      process.env.DISCORD_PRIVILEGED_INTENTS = 'GUILD_MEMBERS'

      try {
        const env = getGatewayDeployEnv(process.env)
        expect(env.DISCORD_PRIVILEGED_INTENTS).toBe('GUILD_MEMBERS')
      } finally {
        delete process.env.DISCORD_PRIVILEGED_INTENTS
      }
    })

    it('DISCORD_PRIVILEGED_INTENTS unset → forwarded as empty string', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      delete process.env.DISCORD_PRIVILEGED_INTENTS

      const env = getGatewayDeployEnv(process.env)
      expect(env.DISCORD_PRIVILEGED_INTENTS).toBe('')
    })

    it('forwards FRO_BOT_PAT when set, and as an empty string when unset', () => {
      setManagedEnv({
        FRO_BOT_PAT: 'decoy-fro-bot-pat',
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      expect(getGatewayDeployEnv(process.env).FRO_BOT_PAT).toBe('decoy-fro-bot-pat')

      setManagedEnv({
        FRO_BOT_PAT: undefined,
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      expect(getGatewayDeployEnv(process.env).FRO_BOT_PAT).toBe('')
    })

    // ── workspace mention-loop var parity ─────────────────────────────────────

    it('forwards WORKSPACE_OPENCODE_TOKEN when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        WORKSPACE_OPENCODE_TOKEN: 'ws-tok-123',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.WORKSPACE_OPENCODE_TOKEN).toBe('ws-tok-123')
    })

    it('forwards WORKSPACE_OPENCODE_AUTH when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        WORKSPACE_OPENCODE_AUTH: '{"provider":{}}',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.WORKSPACE_OPENCODE_AUTH).toBe('{"provider":{}}')
    })

    it('forwards WORKSPACE_OPENCODE_URL when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        WORKSPACE_OPENCODE_URL: 'http://workspace:9200',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.WORKSPACE_OPENCODE_URL).toBe('http://workspace:9200')
    })

    it('WORKSPACE_OPENCODE_URL unset → forwarded as empty string (optional)', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        WORKSPACE_OPENCODE_URL: undefined,
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.WORKSPACE_OPENCODE_URL).toBe('')
    })

    it('forwards WORKSPACE_OPENCODE_MODEL when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        WORKSPACE_OPENCODE_MODEL: 'anthropic/claude-sonnet-4-6',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.WORKSPACE_OPENCODE_MODEL).toBe('anthropic/claude-sonnet-4-6')
    })

    it('forwards WORKSPACE_OPENCODE_CONFIG when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        WORKSPACE_OPENCODE_CONFIG: '{"provider":{}}',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.WORKSPACE_OPENCODE_CONFIG).toBe('{"provider":{}}')
    })

    it('forwards GATEWAY_TRIGGER_ROLE_ID when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        GATEWAY_TRIGGER_ROLE_ID: '987654321098765432',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.GATEWAY_TRIGGER_ROLE_ID).toBe('987654321098765432')
    })

    it('forwards GATEWAY_BINDER_ALLOWLIST when set and defaults it to empty', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
        GATEWAY_BINDER_ALLOWLIST: '123456789012345678,223456789012345678',
      })
      expect(getGatewayDeployEnv(process.env).GATEWAY_BINDER_ALLOWLIST).toBe('123456789012345678,223456789012345678')

      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      expect(getGatewayDeployEnv(process.env).GATEWAY_BINDER_ALLOWLIST).toBe('')
    })

    // ── announce opt-in vars parity ───────────────────────────────────────────

    it('forwards GATEWAY_WEBHOOK_SECRET when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.GATEWAY_WEBHOOK_SECRET).toBe('hmac-secret-value')
    })

    it('GATEWAY_WEBHOOK_SECRET unset → forwarded as empty string', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        GATEWAY_WEBHOOK_SECRET: undefined,
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.GATEWAY_WEBHOOK_SECRET).toBe('')
    })

    it('forwards GATEWAY_PRESENCE_CHANNEL_ID when set', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.GATEWAY_PRESENCE_CHANNEL_ID).toBe('111222333444555666')
    })

    it('forwards all four operator push VAPID vars with exact values', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: '7',
        GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: 'private-key-material-without-logging',
        GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: 'public-key-material',
        GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'mailto:operator@example.com',
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      const env = getGatewayDeployEnv(process.env)

      expect(env.GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY).toBe('public-key-material')
      expect(env.GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY).toBe('private-key-material-without-logging')
      expect(env.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT).toBe('mailto:operator@example.com')
      expect(env.GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION).toBe('7')
    })

    it('GATEWAY_PRESENCE_CHANNEL_ID unset → forwarded as empty string', () => {
      setManagedEnv({
        GATEWAY_HOST: 'gateway.example.com',
        GATEWAY_PRESENCE_CHANNEL_ID: undefined,
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })
      const env = getGatewayDeployEnv(process.env)
      expect(env.GATEWAY_PRESENCE_CHANNEL_ID).toBe('')
    })
  })

  describe('validateGatewayRemotePreconditions', () => {
    it('throws when gh is not available', () => {
      const spy = spyOn(Bun, 'which').mockReturnValue(null)

      try {
        expect(() => validateGatewayRemotePreconditions()).toThrow('gh')
      } finally {
        spy.mockRestore()
      }
    })

    it('does not throw when gh is available', () => {
      const spy = spyOn(Bun, 'which').mockReturnValue('/usr/bin/gh')

      try {
        expect(() => validateGatewayRemotePreconditions()).not.toThrow()
      } finally {
        spy.mockRestore()
      }
    })
  })

  describe('--remote (default) dry-run', () => {
    it('prints the router with the gateway target, never the callee, without invoking gh', async () => {
      const {stdout, exitCode} = await runDeployCommand(['--dry-run'], {
        HOME: '/tmp/test-home',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      expect(exitCode).toBe(0)
      expect(stdout).toContain('Dry run')
      expect(stdout).toContain('gh workflow run deploy.yaml --repo marcusrbrown/infra -f app=gateway')
      expect(stdout).not.toContain('deploy-gateway.yaml')
    })
  })

  describe('getGatewayRemoteDispatchCommand', () => {
    it('dispatches the router with the gateway target, never the callee workflow', () => {
      expect(getGatewayRemoteDispatchCommand()).toEqual([
        'gh',
        'workflow',
        'run',
        'deploy.yaml',
        '--repo',
        'marcusrbrown/infra',
        '-f',
        'app=gateway',
      ])
    })
  })

  describe('--local --dry-run', () => {
    it('prints planned local actions without spawning bun run', async () => {
      const {stdout, exitCode} = await runDeployCommand(['--local', '--dry-run'], {
        HOME: '/tmp/test-home',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      expect(exitCode).toBe(0)
      expect(stdout).toContain('Dry run')
      expect(stdout).toContain('local')
    })

    it('succeeds even when SSH_AUTH_SOCK is unset', async () => {
      const {stdout, exitCode} = await runDeployCommand(['--local', '--dry-run'], {
        HOME: '/tmp/test-home',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        SSH_AUTH_SOCK: undefined,
      })

      expect(exitCode).toBe(0)
      expect(stdout).toContain('Dry run')
    })
  })

  describe('--local --force-recreate --dry-run', () => {
    it('includes --force-recreate in the planned command', async () => {
      const {stdout, exitCode} = await runDeployCommand(['--local', '--force-recreate', '--dry-run'], {
        HOME: '/tmp/test-home',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        SSH_AUTH_SOCK: '/tmp/test-sock',
      })

      expect(exitCode).toBe(0)
      expect(stdout).toContain('--force-recreate')
    })
  })
})

describe('getGatewayLocalDeployCommand: the store-backed marker and --disable-push', () => {
  it('a plan for a store-backed local run carries --store-backed, and only that unless asked', () => {
    const plan = getGatewayLocalDeployPlan({forceRecreate: false})
    expect(plan.argv.slice(-1)).toEqual(['--store-backed'])
  })

  it('--disable-push and --force-recreate are passed to the script after it', () => {
    const plan = getGatewayLocalDeployPlan({forceRecreate: true, disablePush: true})
    expect(plan.argv.slice(-3)).toEqual(['--force-recreate', '--store-backed', '--disable-push'])
  })

  it('--disable-push is refused when the store holds any push input, before the child starts', () => {
    const plan = getGatewayLocalDeployPlan({forceRecreate: false, disablePush: true})
    const base = {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/a'}
    expect(() => plan.buildEnv(base, {certificate: false})).not.toThrow()
    expect(() =>
      plan.buildEnv({...base, GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'https://x.test'}, {certificate: false}),
    ).toThrow('--disable-push')
    // Empty values are what "unset" looks like.
    expect(() => plan.buildEnv({...base, GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: ''}, {certificate: false})).not.toThrow()
    // A run that is not a rollback never looks.
    const normal = getGatewayLocalDeployPlan({forceRecreate: false})
    expect(() =>
      normal.buildEnv({...base, GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'https://x.test'}, {certificate: false}),
    ).not.toThrow()
  })
})

describe('getGatewayLocalDeployCommand: --disable-operator', () => {
  const base = {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/a'}

  it('is passed to the script after --store-backed, and only when asked', () => {
    expect(getGatewayLocalDeployPlan({forceRecreate: false, disableOperator: true}).argv.slice(-2)).toEqual([
      '--store-backed',
      '--disable-operator',
    ])
    expect(getGatewayLocalDeployPlan({forceRecreate: false}).argv).not.toContain('--disable-operator')
    expect(
      getGatewayLocalDeployPlan({forceRecreate: true, disablePush: true, disableOperator: true}).argv.slice(-4),
    ).toEqual(['--force-recreate', '--store-backed', '--disable-push', '--disable-operator'])
  })

  it('is refused when the store holds any listener input, before the child starts', () => {
    const plan = getGatewayLocalDeployPlan({forceRecreate: false, disableOperator: true})
    expect(() => plan.buildEnv(base, {certificate: false})).not.toThrow()
    for (const name of ['GATEWAY_OPERATOR_BIND_HOST', 'GATEWAY_OPERATOR_BIND_PORT', 'GATEWAY_OPERATOR_PUBLIC_ORIGIN']) {
      expect(() => plan.buildEnv({...base, [name]: 'x'}, {certificate: false}), name).toThrow('--disable-operator')
    }
    // Empty values are what "unset" looks like, and a run that is not a rollback never looks.
    expect(() => plan.buildEnv({...base, GATEWAY_OPERATOR_BIND_HOST: ''}, {certificate: false})).not.toThrow()
    const normal = getGatewayLocalDeployPlan({forceRecreate: false})
    expect(() => normal.buildEnv({...base, GATEWAY_OPERATOR_BIND_HOST: 'x'}, {certificate: false})).not.toThrow()
  })

  it('is refused without --local, before anything is dispatched', async () => {
    const {stderr, stdout, exitCode} = await runDeployCommand(['--disable-operator', '--dry-run'], {
      HOME: '/tmp/test-home',
      PATH: process.env.PATH ?? '/usr/bin:/bin',
    })
    expect(exitCode).not.toBe(0)
    expect(`${stdout}${stderr}`).toContain('--disable-operator only applies to a local deploy')
  })
})

describe('getGatewayLocalDeployCommand', () => {
  const packageScripts = (
    JSON.parse(readFileSync(resolve(import.meta.dir, '../../../../..', 'apps/gateway/package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
  ).scripts

  it('runs the entry point under --env-file=/dev/null from apps/gateway by default', () => {
    expect(getGatewayLocalDeployCommand({forceRecreate: false})).toEqual({
      argv: [process.execPath, '--env-file=/dev/null', 'run', 'src/deploy.ts'],
      cwd: 'apps/gateway',
    })
  })

  it('runs the same entry point as the package deploy script', () => {
    expect(packageScripts.deploy).toBe('bun run src/deploy.ts')
  })

  it('passes --force-recreate after the script name', async () => {
    const command = getGatewayLocalDeployCommand({forceRecreate: true})
    expect(command.argv).toEqual([process.execPath, '--env-file=/dev/null', 'run', 'src/deploy.ts', '--force-recreate'])

    const report = await runStubDeploy(({dir}) => getGatewayLocalDeployCommand({forceRecreate: true}, dir), {})
    expect(report.args).toEqual(['--force-recreate'])
  })

  it('runs on the Bun that runs the CLI when another bun is first on PATH', async () => {
    const report = await runStubDeploy(
      ({dir}) => getGatewayLocalDeployCommand({forceRecreate: false}, dir),
      {GATEWAY_HOST: 'gateway.example.test'},
      {fakeBunFirstOnPath: true},
    )

    expect(report.fakeBunCalled).toBe(false)
    expect(report.ran).toBe(true)
    expect(report.env.GATEWAY_HOST).toBe('gateway.example.test')
  })

  it('does not hand a .env in the deploy directory to the deploy script', async () => {
    const report = await runStubDeploy(({dir}) => getGatewayLocalDeployCommand({forceRecreate: false}, dir), {
      GATEWAY_HOST: 'gateway.example.test',
    })

    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
    expect(report.env[RELEASE_INPUT_NAME]).toBeUndefined()
    expect(report.env.GATEWAY_HOST).toBe('gateway.example.test')
  })
})
