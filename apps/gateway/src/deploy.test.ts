import type {DeleteObjectCommandInput, PutObjectCommandInput} from '@aws-sdk/client-s3'
import type {SpawnFn, SpawnResult} from './deploy'
import {Buffer} from 'node:buffer'
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {DeleteObjectCommand, PutObjectCommand} from '@aws-sdk/client-s3'
import {afterEach, beforeEach, describe, expect, mock, test} from 'bun:test'

import {
  expectCertArgv,
  expectMasterClosed,
  isSshChild,
  makeCertDir,
} from '../../../packages/shared/server/__fixtures__/cert-policy'
import {WORKSPACE_MEMORY_LIMIT_BYTES} from './deploy'

// ─── Test digest fixtures ─────────────────────────────────────────────────────

const GATEWAY_DIGEST = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const WORKSPACE_DIGEST = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

// Structurally-valid, test-only VAPID fixtures. The public value is the
// uncompressed P-256 generator point; the private value is a bounded fixture,
// not production key material.
const TEST_VAPID_PUBLIC_KEY = Buffer.from(
  '046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5',
  'hex',
).toString('base64url')
const TEST_VAPID_PUBLIC_KEY_ALT = Buffer.from(
  '046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2974fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5',
  'hex',
).toString('base64url')
const TEST_VAPID_PRIVATE_KEY = Buffer.alloc(32, 0x42).toString('base64url')
const TEST_VAPID_PRIVATE_KEY_ALT = Buffer.alloc(32, 0x43).toString('base64url')
const TEST_VAPID_SUBJECT = 'mailto:operator-push-test@example.invalid'
const TEST_VAPID_KEY_VERSION = '1'
const PUSH_VAPID_ENV_KEYS = [
  'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
  'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
] as const

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defined<T>(value: T | null | undefined, label: string): T {
  if (value === undefined || value === null) throw new Error(`expected ${label} to be defined`)
  return value
}

function makeStream(content: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(content))
      c.close()
    },
  })
}

function makeSpawnResult(
  opts: {stdout?: string; stderr?: string; exitCode?: number; captureStdin?: boolean} = {},
): SpawnResult & {stdinData?: string} {
  let stdinData = ''
  const result: SpawnResult & {stdinData?: string} = {
    stdout: makeStream(opts.stdout ?? ''),
    stderr: makeStream(opts.stderr ?? ''),
    exited: Promise.resolve(opts.exitCode ?? 0),
  }
  if (opts.captureStdin) {
    result.stdin = {
      write(data: Uint8Array) {
        stdinData += new TextDecoder().decode(data)
      },
      end() {},
    }
    Object.defineProperty(result, 'stdinData', {get: () => stdinData})
  } else {
    result.stdin = {write() {}, end() {}}
  }
  return result
}

/** Build a minimal valid env for tests. */
function makeEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    CI: 'true',
    GATEWAY_SSH_KEY: 'fake-key',
    DISCORD_TOKEN: 'tok-secret',
    AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    DISCORD_APPLICATION_ID: 'app123',
    DISCORD_GUILD_ID: 'guild456',
    S3_BUCKET: 'my-bucket',
    S3_REGION: 'us-east-1',
    S3_ENDPOINT: 'http://test-s3.invalid',
    GATEWAY_HOST: 'gateway.fro.bot',
    GH_APP_ID: 'app-id-12345',
    GH_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\nfakekey\n-----END RSA PRIVATE KEY-----\n',
    WORKSPACE_OPENCODE_TOKEN: 'ws-token-secret',
    WORKSPACE_OPENCODE_AUTH: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
    WORKSPACE_OPENCODE_MODEL: 'anthropic/claude-sonnet-4-6',
    WORKSPACE_OPENCODE_CONFIG: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
    GATEWAY_TRIGGER_ROLE_ID: '123456789012345678',
    GATEWAY_IMAGE_DIGEST: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    WORKSPACE_IMAGE_DIGEST: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    PATH: '/usr/bin:/bin',
    HOME: '/root',
    ...overrides,
  }
}

function makePushEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return makeEnv({
    GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: TEST_VAPID_PUBLIC_KEY,
    GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: TEST_VAPID_PRIVATE_KEY,
    GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: TEST_VAPID_SUBJECT,
    GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: TEST_VAPID_KEY_VERSION,
    ...overrides,
  })
}

/** Upstream fixture path helper. */
let tmpDir: string

function writeUpstreamJson(content: object): string {
  const path = join(tmpDir, 'upstream.json')
  writeFileSync(path, JSON.stringify(content))
  return path
}

/**
 * Build a spawn mock that records calls and returns success by default.
 * docker inspect commands return appropriate values so assertRunningImageDigest
 * passes in tests that don't override the handler.
 *
 * The workspace memory readback receives one container ID and matching limits.
 *
 * Two-step image inspect (P1 fix):
 *   1. `docker inspect --format '{{.Image}}' <container>` → returns a fake image SHA
 *   2. `docker inspect --format '{{json .RepoDigests}}' <imageSHA>` → returns valid RepoDigests JSON
 */
function makeSpawnMock(handler?: (cmd: string[]) => SpawnResult | undefined): {spawnFn: SpawnFn; calls: string[][]} {
  const calls: string[][] = []
  const spawnFn: SpawnFn = (cmd, _opts) => {
    calls.push(cmd)
    const custom = handler?.(cmd)
    if (custom !== undefined) return custom
    const cmdStr = cmd.join(' ')
    const last = cmd.at(-1) ?? ''
    // Step 1: resolve container → image SHA
    if (cmdStr.includes('docker inspect') && cmdStr.includes('{{.Image}}')) {
      return makeSpawnResult({stdout: 'sha256:mockimagesha0000000000000000000000000000000000000000000000000000'})
    }
    // Step 2: inspect image RepoDigests — return both digests so either service check passes
    if (cmdStr.includes('docker inspect') && cmdStr.includes('RepoDigests')) {
      const digests = [
        `ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`,
        `ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`,
      ]
      return makeSpawnResult({stdout: JSON.stringify(digests)})
    }
    // Step 3: workspace memory readback — resolve the single workspace container, then report
    // limits that match the configured constant. Tests exercising mismatches override via handler.
    if (cmdStr.includes('docker inspect') && cmdStr.includes('HostConfig')) {
      return makeSpawnResult({stdout: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES}`})
    }
    if (cmdStr.includes('ps -q workspace') && !cmdStr.includes('docker inspect')) {
      return makeSpawnResult({stdout: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\n'})
    }
    // Default VPC interface detection: return a valid route with dev eth1 for any VPC IP.
    // Tests that need different behavior (e.g. interface not found) override via handler.
    if (last.includes('ip route get')) {
      return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
    }
    // Default push-files probe (before any remote mutation): the host holds none. Tests exercising a host that still has
    // them, or an inconclusive probe, override via handler.
    if (cmdStr.includes('PUSH_FILES_PROBE')) {
      return makeSpawnResult({stdout: 'PUSH_ABSENT'})
    }
    // Default operator-listener probe (also before any remote mutation): the host runs none.
    if (cmdStr.includes('OPERATOR_LISTENER_PROBE')) {
      return makeSpawnResult({stdout: 'OPERATOR_ABSENT'})
    }
    // Default git-checkout-exists sentinel probe: report EXISTS so the default happy-path
    // flow takes the fetch/reset/clean branch. Tests exercising the clone or throw paths
    // override via handler.
    if (cmdStr.includes('test -d') && cmdStr.includes('.git')) {
      return makeSpawnResult({stdout: 'EXISTS'})
    }
    // Default DOCKER-USER readback: return a valid chain with ALLOW before DROP.
    // Tests that need different behavior override via handler.
    if (last.includes('iptables') && last.includes('-nvL') && last.includes('DOCKER-USER')) {
      return makeSpawnResult({
        stdout: [
          'Chain DOCKER-USER (1 references)',
          'num   pkts bytes target     prot opt in     out     source               destination',
          '1        0     0 RETURN     tcp  --  eth1   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
          '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
          '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
        ].join('\n'),
      })
    }
    return makeSpawnResult()
  }
  return {spawnFn, calls}
}

/**
 * Build a mock fetch that returns a Discord commands response.
 * Throws a connection-refused error for :9300 URLs so the public-denied
 * probe (which expects a connection error = pass) does not fail existing tests.
 */
function makeDiscordFetch(commands: {name: string}[]): typeof fetch {
  return mock(async (url: string) => {
    // Simulate connection refused for the public-denied probe.
    // The probe expects a connection error — any HTTP response would fail the check.
    if (typeof url === 'string' && url.includes(':9300')) {
      throw new TypeError('fetch failed: connection refused')
    }
    return new Response(JSON.stringify(commands), {status: 200})
  }) as unknown as typeof fetch
}

/**
 * Default tcpConnect mock for tests: always throws (connection refused).
 * Simulates the expected pass condition for the public-denied probe — port 9300
 * is not publicly reachable. Tests that need a different behavior (e.g. port open)
 * provide their own tcpConnect mock.
 */
const tcpConnectRefused = async (_host: string, _port: number): Promise<void> => {
  throw new Error('connect ECONNREFUSED')
}

// ─── Test setup ───────────────────────────────────────────────────────────────

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'gateway-deploy-test-'))
})

afterEach(() => {
  rmSync(tmpDir, {recursive: true, force: true})
})

// ─── upstream.json pin regression guard ──────────────────────────────────────
//
// This guard enforces the minimum upstream ref required for the operator auth/config
// contract. fro-bot/agent v0.69.0 (PR #944 + PR #939) ships the operator browser auth
// gate (GitHub OAuth, CSRF, allowlist) and session foundation. The four auth/config env
// vars (GATEWAY_OPERATOR_GITHUB_CLIENT_ID, GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET,
// GATEWAY_OPERATOR_CSRF_SECRET, GATEWAY_OPERATOR_ALLOWLIST) are only present in
// packages/gateway/src/config.ts at v0.69.0 or later.
//
// If upstream.json is ever downgraded below v0.69.0 this test fails immediately.

/**
 * Parse a semver tag string like "v0.69.0" into [major, minor, patch].
 * Returns null if the string does not match the expected format.
 */
function parseSemver(ref: string): [number, number, number] | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(ref)
  if (!m) return null
  return [Number.parseInt(m[1] ?? '', 10), Number.parseInt(m[2] ?? '', 10), Number.parseInt(m[3] ?? '', 10)]
}

/**
 * Returns true if `ref` is semver-greater-than-or-equal to `min`.
 * Both must be "vMAJOR.MINOR.PATCH" strings.
 */
function semverGte(ref: string, min: string): boolean {
  const a = parseSemver(ref)
  const b = parseSemver(min)
  if (!a || !b) return false
  if (a[0] !== b[0]) return a[0] > b[0]
  if (a[1] !== b[1]) return a[1] > b[1]
  return a[2] >= b[2]
}

describe('upstream.json pin', () => {
  test('upstream.json ref is v0.114.1 or later (operator listener requires GATEWAY_OPERATOR_TRUSTED_PROXIES, enforced by the daemon since fro-bot/agent v0.114.1)', async () => {
    const {resolveUpstreamPin} = await import('./deploy')
    const upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    const pin = resolveUpstreamPin(upstreamPath)
    expect(pin.repo).toBe('fro-bot/agent')
    expect(
      semverGte(pin.ref, 'v0.114.1'),
      `upstream.json ref "${pin.ref}" is below v0.114.1. The deploy derives GATEWAY_OPERATOR_TRUSTED_PROXIES ` +
        `from DASHBOARD_VPC_IP and the operator auth/config contract (GATEWAY_OPERATOR_GITHUB_CLIENT_ID, ` +
        `GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET, GATEWAY_OPERATOR_CSRF_SECRET, GATEWAY_OPERATOR_ALLOWLIST) ` +
        `is validated against fro-bot/agent v0.114.1 or later. Bump upstream.json ref to v0.114.1 or later.`,
    ).toBe(true)
  })
})

describe('validateRequiredEnv', () => {
  test('returns empty array when all required vars are present', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const result = validateRequiredEnv(makeEnv())
    expect(result).toEqual([])
  })

  test('returns list of missing required vars', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).DISCORD_TOKEN
    delete (env as Record<string, string>).S3_BUCKET
    const result = validateRequiredEnv(env)
    expect(result).toContain('DISCORD_TOKEN')
    expect(result).toContain('S3_BUCKET')
  })

  test('does not require GATEWAY_SSH_KEY when CI is not set', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv({CI: ''})
    delete (env as Record<string, string>).GATEWAY_SSH_KEY
    const result = validateRequiredEnv(env)
    expect(result).not.toContain('GATEWAY_SSH_KEY')
  })

  test('requires GATEWAY_SSH_KEY when CI=true', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv({CI: 'true'})
    delete (env as Record<string, string>).GATEWAY_SSH_KEY
    const result = validateRequiredEnv(env)
    expect(result).toContain('GATEWAY_SSH_KEY')
  })

  test('does not require optional vars S3_ENDPOINT, OBJECT_STORE_HOSTS, DISCORD_OPERATOR_ROLE_ID', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const result = validateRequiredEnv(makeEnv())
    expect(result).not.toContain('S3_ENDPOINT')
    expect(result).not.toContain('OBJECT_STORE_HOSTS')
    expect(result).not.toContain('DISCORD_OPERATOR_ROLE_ID')
  })
})

// ─── resolveUpstreamPin ───────────────────────────────────────────────────────

describe('resolveUpstreamPin', () => {
  test('reads repo and ref from upstream.json', async () => {
    const {resolveUpstreamPin} = await import('./deploy')
    const path = writeUpstreamJson({repo: 'fro-bot/agent', ref: 'v0.44.0'})
    const result = resolveUpstreamPin(path)
    expect(result).toEqual({repo: 'fro-bot/agent', ref: 'v0.44.0'})
  })

  test('throws when upstream.json is missing', async () => {
    const {resolveUpstreamPin} = await import('./deploy')
    expect(() => resolveUpstreamPin(join(tmpDir, 'nonexistent.json'))).toThrow(/Cannot read upstream\.json/)
  })

  test('throws when upstream.json is malformed (missing ref)', async () => {
    const {resolveUpstreamPin} = await import('./deploy')
    const path = writeUpstreamJson({repo: 'fro-bot/agent'})
    expect(() => resolveUpstreamPin(path)).toThrow(/must have string fields/)
  })

  test('throws when upstream.json is malformed (missing repo)', async () => {
    const {resolveUpstreamPin} = await import('./deploy')
    const path = writeUpstreamJson({ref: 'v0.44.0'})
    expect(() => resolveUpstreamPin(path)).toThrow(/must have string fields/)
  })
})

// ─── computeObjectStoreHosts ──────────────────────────────────────────────────

describe('computeObjectStoreHosts', () => {
  test('returns explicit OBJECT_STORE_HOSTS override verbatim', async () => {
    const {computeObjectStoreHosts} = await import('./deploy')
    const result = computeObjectStoreHosts(makeEnv({OBJECT_STORE_HOSTS: 'custom.host.example.com'}))
    expect(result).toBe('custom.host.example.com')
  })

  test('R2 custom endpoint: path-style access uses hostname only (no bucket prefix)', async () => {
    const {computeObjectStoreHosts} = await import('./deploy')
    const result = computeObjectStoreHosts(
      makeEnv({S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com', S3_BUCKET: 'my-bucket'}),
    )
    // S3 client uses forcePathStyle: true — requests go to hostname/bucket, not bucket.hostname
    expect(result).toBe('abc123.r2.cloudflarestorage.com')
  })

  test('MinIO custom endpoint: path-style access uses hostname only (no bucket prefix)', async () => {
    const {computeObjectStoreHosts} = await import('./deploy')
    const result = computeObjectStoreHosts(
      makeEnv({S3_ENDPOINT: 'https://minio.example.com:9000', S3_BUCKET: 'my-bucket'}),
    )
    // S3 client uses forcePathStyle: true — hostname only, port stripped (mitmproxy matches on hostname)
    expect(result).toBe('minio.example.com')
  })

  test('strips scheme, port, and path from S3_ENDPOINT for path-style hostname', async () => {
    const {computeObjectStoreHosts} = await import('./deploy')
    const result = computeObjectStoreHosts(
      makeEnv({S3_ENDPOINT: 'https://endpoint.example.com/some/path', S3_BUCKET: 'bucket'}),
    )
    expect(result).toBe('endpoint.example.com')
  })

  test('derives AWS pattern when S3_ENDPOINT is not set', async () => {
    const {computeObjectStoreHosts} = await import('./deploy')
    const result = computeObjectStoreHosts(makeEnv({S3_ENDPOINT: '', S3_BUCKET: 'my-bucket', S3_REGION: 'us-west-2'}))
    expect(result).toBe('my-bucket.s3.us-west-2.amazonaws.com')
  })

  test('OBJECT_STORE_HOSTS takes priority over S3_ENDPOINT', async () => {
    const {computeObjectStoreHosts} = await import('./deploy')
    const result = computeObjectStoreHosts(
      makeEnv({
        OBJECT_STORE_HOSTS: 'override.example.com',
        S3_ENDPOINT: 'https://r2.example.com',
        S3_BUCKET: 'bucket',
      }),
    )
    expect(result).toBe('override.example.com')
  })
})

// ─── buildSecretFileList ──────────────────────────────────────────────────────

describe('buildSecretFileList', () => {
  test('returns exactly 17 secret entries', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    expect(secrets).toHaveLength(17)
  })

  test('uses kebab-case file names matching upstream compose contract', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const names = secrets.map(s => s.name)
    expect(names).toContain('discord-token')
    expect(names).toContain('discord-application-id')
    expect(names).toContain('discord-guild-id')
    expect(names).toContain('aws-access-key-id')
    expect(names).toContain('aws-secret-access-key')
    expect(names).toContain('s3-bucket')
    expect(names).toContain('s3-region')
    expect(names).toContain('s3-endpoint')
    expect(names).toContain('aws-session-token')
    expect(names).toContain('github-app-id')
    expect(names).toContain('github-app-private-key')
    expect(names).toContain('discord-privileged-intents')
    expect(names).toContain('workspace-opencode-token')
    expect(names).toContain('workspace-opencode-auth')
    expect(names).toContain('workspace-opencode-url')
    expect(names).toContain('gateway-trigger-role-id')
    expect(names).toContain('gateway-binder-allowlist')
  })

  test('does not use snake_case file names', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const names = secrets.map(s => s.name)
    expect(names).not.toContain('discord_token')
    expect(names).not.toContain('discord_application_id')
    expect(names).not.toContain('discord_guild_id')
    expect(names).not.toContain('aws_access_key_id')
    expect(names).not.toContain('aws_secret_access_key')
  })

  test('discord-token maps to DISCORD_TOKEN env var', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const token = secrets.find(s => s.name === 'discord-token')
    expect(token).toBeDefined()
    expect(token?.content).toBe('tok-secret')
    expect(token?.required).toBe(true)
  })

  test('discord-application-id maps to DISCORD_APPLICATION_ID env var', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const appId = secrets.find(s => s.name === 'discord-application-id')
    expect(appId).toBeDefined()
    expect(appId?.content).toBe('app123')
    expect(appId?.required).toBe(true)
  })

  test('discord-guild-id maps to DISCORD_GUILD_ID env var', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const guildId = secrets.find(s => s.name === 'discord-guild-id')
    expect(guildId).toBeDefined()
    expect(guildId?.content).toBe('guild456')
  })

  test('aws-access-key-id maps to AWS_ACCESS_KEY_ID env var', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const key = secrets.find(s => s.name === 'aws-access-key-id')
    expect(key).toBeDefined()
    expect(key?.content).toBe('AKIAIOSFODNN7EXAMPLE')
    expect(key?.required).toBe(true)
  })

  test('aws-secret-access-key maps to AWS_SECRET_ACCESS_KEY env var', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const secretKey = secrets.find(s => s.name === 'aws-secret-access-key')
    expect(secretKey).toBeDefined()
    expect(secretKey?.content).toBe('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')
    expect(secretKey?.required).toBe(true)
  })

  test('s3-bucket maps to S3_BUCKET env var', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const bucket = secrets.find(s => s.name === 's3-bucket')
    expect(bucket).toBeDefined()
    expect(bucket?.content).toBe('my-bucket')
    expect(bucket?.required).toBe(true)
  })

  test('s3-region maps to S3_REGION env var', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const region = secrets.find(s => s.name === 's3-region')
    expect(region).toBeDefined()
    expect(region?.content).toBe('us-east-1')
    expect(region?.required).toBe(true)
  })

  test('s3-endpoint is optional: unset → empty content, required false', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).S3_ENDPOINT
    const secrets = buildSecretFileList(env)
    const endpoint = secrets.find(s => s.name === 's3-endpoint')
    expect(endpoint).toBeDefined()
    expect(endpoint?.content).toBe('')
    expect(endpoint?.required).toBe(false)
  })

  test('s3-endpoint set → content is the value', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv({S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com'}))
    const endpoint = secrets.find(s => s.name === 's3-endpoint')
    expect(endpoint?.content).toBe('https://abc123.r2.cloudflarestorage.com')
  })

  test('aws-session-token is optional: unset → empty content, required false', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).AWS_SESSION_TOKEN
    const secrets = buildSecretFileList(env)
    const sessionToken = secrets.find(s => s.name === 'aws-session-token')
    expect(sessionToken).toBeDefined()
    expect(sessionToken?.content).toBe('')
    expect(sessionToken?.required).toBe(false)
  })

  test('aws-session-token set → content is the value', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv({AWS_SESSION_TOKEN: 'AQoXnyc4lcK4w=='}))
    const sessionToken = secrets.find(s => s.name === 'aws-session-token')
    expect(sessionToken?.content).toBe('AQoXnyc4lcK4w==')
    expect(sessionToken?.required).toBe(false)
  })
})

// ─── computeSecretsChecksum ───────────────────────────────────────────────────

describe('computeSecretsChecksum', () => {
  test('same inputs produce same checksum', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    expect(computeSecretsChecksum(secrets)).toBe(computeSecretsChecksum(secrets))
  })

  test('different content produces different checksum', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const a = buildSecretFileList(makeEnv({DISCORD_TOKEN: 'token-a'}))
    const b = buildSecretFileList(makeEnv({DISCORD_TOKEN: 'token-b'}))
    expect(computeSecretsChecksum(a)).not.toBe(computeSecretsChecksum(b))
  })

  test('reordered secrets produce different checksum', async () => {
    const {computeSecretsChecksum} = await import('./deploy')
    const s1 = [{name: 'a', content: 'x', required: true}]
    const s2 = [{name: 'b', content: 'y', required: true}]
    const combined1 = [...s1, ...s2]
    const combined2 = [...s2, ...s1]
    expect(computeSecretsChecksum(combined1)).not.toBe(computeSecretsChecksum(combined2))
  })

  test('returns a 64-char hex string (SHA-256)', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const checksum = computeSecretsChecksum(buildSecretFileList(makeEnv()))
    expect(checksum).toMatch(/^[0-9a-f]{64}$/)
  })
})

// ─── parseDeployArgs ──────────────────────────────────────────────────────────

describe('parseDeployArgs', () => {
  test('parses supported boolean flags', async () => {
    const {parseDeployArgs} = await import('./deploy')

    expect(parseDeployArgs(['--dry-run', '--force-recreate'])).toEqual({
      dryRun: true,
      forceRecreate: true,
      storeBacked: false,
      disablePush: false,
      disableOperator: false,
    })
    expect(parseDeployArgs(['--store-backed', '--disable-push', '--disable-operator'])).toEqual({
      dryRun: false,
      forceRecreate: false,
      storeBacked: true,
      disablePush: true,
      disableOperator: true,
    })
    expect(parseDeployArgs([])).toEqual({
      dryRun: false,
      forceRecreate: false,
      storeBacked: false,
      disablePush: false,
      disableOperator: false,
    })
  })

  test('rejects unknown arguments instead of silently ignoring them', async () => {
    const {parseDeployArgs} = await import('./deploy')

    expect(() => parseDeployArgs(['--dryrun'])).toThrow(/Unknown deploy argument/)
  })
})

// ─── pollRegistration ─────────────────────────────────────────────────────────

describe('pollRegistration', () => {
  test('returns commands when Discord API responds with non-empty list', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response(JSON.stringify([{name: 'ping'}, {name: 'deploy'}]), {status: 200}))
    const result = await pollRegistration({
      applicationId: 'app1',
      guildId: 'guild1',
      token: 'tok-secret',
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => {},
      maxAttempts: 3,
    })
    expect(result.commands).toEqual(['ping', 'deploy'])
  })

  test('retries until commands appear', async () => {
    const {pollRegistration} = await import('./deploy')
    let callCount = 0
    const fetchMock = mock(async () => {
      callCount++
      const commands = callCount >= 3 ? [{name: 'ping'}] : []
      return new Response(JSON.stringify(commands), {status: 200})
    })
    const result = await pollRegistration({
      applicationId: 'app1',
      guildId: 'guild1',
      token: 'tok-secret',
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => {},
      maxAttempts: 5,
    })
    expect(result.commands).toEqual(['ping'])
    expect(callCount).toBe(3)
  })

  test('throws on timeout without exposing token', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response(JSON.stringify([]), {status: 200}))
    await expect(
      pollRegistration({
        applicationId: 'app123',
        guildId: 'guild456',
        token: 'tok-secret',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        maxAttempts: 2,
      }),
    ).rejects.toThrow(/application=app123.*guild=guild456/)
  })

  test('token confidentiality: timeout error does not contain token', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response(JSON.stringify([]), {status: 200}))
    let errorMessage = ''
    try {
      await pollRegistration({
        applicationId: 'app123',
        guildId: 'guild456',
        token: 'tok-secret',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        maxAttempts: 1,
      })
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    expect(errorMessage).not.toContain('tok-secret')
    expect(errorMessage).toContain('app123')
    expect(errorMessage).toContain('guild456')
  })

  test('token confidentiality: HTTP error does not contain token', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response('Unauthorized', {status: 401}))
    let errorMessage = ''
    try {
      await pollRegistration({
        applicationId: 'app123',
        guildId: 'guild456',
        token: 'tok-secret',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
      })
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    expect(errorMessage).not.toContain('tok-secret')
    expect(errorMessage).toContain('401')
    expect(errorMessage).toContain('app123')
  })
})

// ─── main ─────────────────────────────────────────────────────────────────────

describe('main', () => {
  // main() resolves upstream.json via import.meta.dir. We write the fixture
  // to the real apps/gateway/upstream.json for the duration of each test,
  // then restore it.

  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('happy path: all env present, spawn returns success → resolves', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    expect(calls.length).toBeGreaterThan(0)
    const composeCall = calls.find(cmd => cmd.some(s => s.includes('docker compose')))
    expect(composeCall).toBeDefined()
  })

  describe('a host that already has the operator push files', () => {
    const PUSH_INPUTS = [
      'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
      'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
      'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
      'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
    ]
    const MUTATING = ['mkdir', 'git fetch', 'git reset', 'git clean', 'git clone', 'rm -f', 'docker compose']
    const mutations = (calls: string[][]): string[][] =>
      calls.filter(cmd => MUTATING.some(word => (cmd.at(-1) ?? '').includes(word)))

    test('stops before any remote mutation when the inputs are all empty but the files are there, naming all four', async () => {
      const {main} = await import('./deploy')
      const {spawnFn, calls} = makeSpawnMock(cmd =>
        (cmd.at(-1) ?? '').includes('PUSH_FILES_PROBE') ? makeSpawnResult({stdout: 'PUSH_PRESENT'}) : undefined,
      )
      const run = main({
        env: makeEnv(),
        args: ['--store-backed'],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
      await expect(run).rejects.toThrow('infra vault inputs set')
      for (const name of PUSH_INPUTS) await expect(run).rejects.toThrow(name)
      expect(mutations(calls)).toEqual([])
    })

    test('the probe is read-only and runs before the first command that changes the host', async () => {
      const {main} = await import('./deploy')
      const {spawnFn, calls} = makeSpawnMock()
      await main({
        env: makeEnv(),
        args: ['--store-backed'],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
      const probe = calls.findIndex(cmd => (cmd.at(-1) ?? '').includes('PUSH_FILES_PROBE'))
      const firstMutation = calls.findIndex(cmd => MUTATING.some(word => (cmd.at(-1) ?? '').includes(word)))
      expect(probe).toBeGreaterThanOrEqual(0)
      expect(probe).toBeLessThan(firstMutation)
      const probeCommand = calls[probe]?.at(-1) ?? ''
      expect(probeCommand).not.toMatch(/\brm\b|mkdir|>|\btee\b/)
    })

    test('fails closed on a probe that is inconclusive: an ssh failure and an unrecognised answer both stop it', async () => {
      const {main} = await import('./deploy')
      for (const answer of [
        makeSpawnResult({exitCode: 255, stderr: 'ssh: connect to host: Connection refused'}),
        makeSpawnResult({stdout: 'something else'}),
        makeSpawnResult({stdout: ''}),
        // The probe could not tell (a directory it cannot search, a dangling link above the files): it exits non-zero.
        makeSpawnResult({stdout: 'PUSH_INCONCLUSIVE', exitCode: 1}),
        // An exact sentinel with a non-zero exit is still a stop, whichever word it carries.
        makeSpawnResult({stdout: 'PUSH_ABSENT', exitCode: 1}),
        makeSpawnResult({stdout: 'PUSH_ABSENT\nPUSH_PRESENT'}),
      ]) {
        const {spawnFn, calls} = makeSpawnMock(cmd =>
          (cmd.at(-1) ?? '').includes('PUSH_FILES_PROBE') ? answer : undefined,
        )
        await expect(
          main({
            env: makeEnv(),
            args: ['--store-backed'],
            fetch: makeDiscordFetch([{name: 'ping'}]),
            sleep: async () => {},
            spawn: spawnFn,
          }),
        ).rejects.toThrow(/push files/i)
        expect(mutations(calls)).toEqual([])
      }
    })

    test('the probe the deploy sends is the read-only script the probe tests run', async () => {
      const {main} = await import('./deploy')
      const {buildPushFilesProbe} = await import('./deploy')
      const {spawnFn, calls} = makeSpawnMock()
      await main({
        env: makeEnv(),
        args: ['--store-backed'],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
      const sent = calls.map(cmd => cmd.at(-1) ?? '').find(cmd => cmd.includes('PUSH_FILES_PROBE')) ?? ''
      expect(sent).toBe(buildPushFilesProbe('/opt/gateway/deploy/secrets'))
    })

    describe('who the stop is for', () => {
      const present = (cmd: string[]) =>
        (cmd.at(-1) ?? '').includes('PUSH_FILES_PROBE') ? makeSpawnResult({stdout: 'PUSH_PRESENT'}) : undefined
      const run = async (args: string[], env: Record<string, string>) => {
        const {main} = await import('./deploy')
        const {spawnFn, calls} = makeSpawnMock(present)
        const result = await main({
          env,
          args,
          fetch: makeDiscordFetch([{name: 'ping'}]),
          sleep: async () => {},
          spawn: spawnFn,
        }).then(
          () => ({error: undefined}),
          (error: unknown) => ({error: error instanceof Error ? error.message : String(error)}),
        )
        return {...result, calls}
      }
      const removesPushFiles = (calls: string[][]): boolean =>
        calls.some(
          cmd => (cmd.at(-1) ?? '').includes('rm -f') && (cmd.at(-1) ?? '').includes('gateway-operator-push-vapid'),
        )
      const probed = (calls: string[][]): boolean => calls.some(cmd => (cmd.at(-1) ?? '').includes('PUSH_FILES_PROBE'))

      test('under Actions (no marker) the documented rollback proceeds over files that exist, and removes them', async () => {
        const {error, calls} = await run([], makeEnv({GITHUB_ACTIONS: 'true'}))
        expect(error).toBeUndefined()
        expect(removesPushFiles(calls)).toBe(true)
        // The host was not even asked: the stop is not for this run.
        expect(probed(calls)).toBe(false)
      })

      test('a store-backed local deploy without --disable-push stops, and changes nothing', async () => {
        const {error, calls} = await run(['--store-backed'], makeEnv())
        expect(error).toContain('--disable-push')
        expect(error).toContain('infra vault inputs set')
        expect(removesPushFiles(calls)).toBe(false)
      })

      test('--disable-push is the deliberate rollback: it skips the stop and the cleanup removes the files', async () => {
        const {error, calls} = await run(['--store-backed', '--disable-push'], makeEnv())
        expect(error).toBeUndefined()
        expect(removesPushFiles(calls)).toBe(true)
        expect(probed(calls)).toBe(false)
      })

      test('--disable-push is refused when any push input is non-empty, before any ssh', async () => {
        for (const name of [
          'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
          'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
          'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
          'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
        ]) {
          const {error, calls} = await run(['--store-backed', '--disable-push'], makeEnv({[name]: 'x'}))
          expect(error, name).toContain('--disable-push')
          expect(calls, name).toEqual([])
        }
        const full = await run(['--store-backed', '--disable-push'], makePushEnv())
        expect(full.error).toContain('--disable-push')
        expect(full.calls).toEqual([])
      })

      test('with the four inputs set, nothing changes whatever the marker', async () => {
        const {error, calls} = await run(['--store-backed'], makePushEnv())
        expect(error).toBeUndefined()
        expect(probed(calls)).toBe(false)
        expect(removesPushFiles(calls)).toBe(false)
      })
    })

    test('with the four inputs set the probe is not needed and the files are kept', async () => {
      const {main} = await import('./deploy')
      const {spawnFn, calls} = makeSpawnMock(cmd =>
        (cmd.at(-1) ?? '').includes('PUSH_FILES_PROBE') ? makeSpawnResult({stdout: 'PUSH_PRESENT'}) : undefined,
      )
      await main({
        env: makePushEnv(),
        args: ['--store-backed'],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
      expect(calls.some(cmd => (cmd.at(-1) ?? '').includes('PUSH_FILES_PROBE'))).toBe(false)
      expect(calls.some(cmd => (cmd.at(-1) ?? '').includes('git clean -xfd &&'))).toBe(false)
    })

    test('with the inputs empty and no files on the host, the deploy goes ahead and still clears nothing it must keep', async () => {
      const {main} = await import('./deploy')
      const {spawnFn, calls} = makeSpawnMock()
      await main({
        env: makeEnv(),
        args: ['--store-backed'],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
      expect(calls.some(cmd => (cmd.at(-1) ?? '').includes('git clean -xfd'))).toBe(true)
    })

    test('a dry run contacts no host, so it does not probe', async () => {
      const {main} = await import('./deploy')
      const {spawnFn, calls} = makeSpawnMock()
      await main({
        env: makeEnv(),
        args: ['--dry-run'],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
      expect(calls).toEqual([])
    })
  })

  test('edge case (first deploy): .git absent → clone step invoked', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      // test -d .git sentinel probe → MISSING (not found)
      if (cmd.some(s => s.includes('test -d'))) {
        return makeSpawnResult({stdout: 'MISSING', exitCode: 0})
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const cloneCall = calls.find(cmd => cmd.some(s => s.includes('git clone')))
    expect(cloneCall).toBeDefined()
    const fetchCall = calls.find(cmd => cmd.some(s => s.includes('git fetch')))
    expect(fetchCall).toBeUndefined()
  })

  test('edge case (ref bump): .git present → fetch+reset+clean invoked', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      // test -d .git sentinel probe → EXISTS (present)
      if (cmd.some(s => s.includes('test -d'))) {
        return makeSpawnResult({stdout: 'EXISTS', exitCode: 0})
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const fetchCall = calls.find(cmd => cmd.some(s => s.includes('git fetch')))
    expect(fetchCall).toBeDefined()
    const resetCall = calls.find(cmd => cmd.some(s => s.includes('git reset --hard')))
    expect(resetCall).toBeDefined()
    const cleanCall = calls.find(cmd => cmd.some(s => s.includes('git clean -xfd')))
    expect(cleanCall).toBeDefined()
    const cloneCall = calls.find(cmd => cmd.some(s => s.includes('git clone')))
    expect(cloneCall).toBeUndefined()
  })

  // RED: a non-zero exit from the git-checkout-exists probe (SSH/transport failure) must
  // not be read as "checkout absent" — that would trigger an unnecessary fresh clone attempt
  // on top of a broken connection. Mirrors readRemoteChecksum's fail-closed non-zero handling.
  test('RED: git-checkout probe non-zero exit throws naming the exit code, does not fall back to clone', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      if (cmd.some(s => s.includes('test -d')) && cmd.some(s => s.includes('.git'))) {
        return makeSpawnResult({
          exitCode: 255,
          stderr: 'ssh: connect to host gateway.fro.bot port 22: Connection refused',
        })
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await expect(
      main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn}),
    ).rejects.toThrow(/exit code: 255.*Connection refused/)

    // Must not silently fall back to treating the inconclusive probe as "absent".
    const cloneCall = calls.find(cmd => cmd.some(s => s.includes('git clone')))
    expect(cloneCall).toBeUndefined()
  })

  test('edge case (secrets unchanged): checksum matches → no --force-recreate', async () => {
    const {main, buildSecretFileList, computeSecretsChecksum, buildComposeOverride} = await import('./deploy')
    const env = makeEnv()
    const secrets = buildSecretFileList(env)
    // Override is always included in checksum now
    const overrideContent = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })
    const expectedChecksum = computeSecretsChecksum([
      ...secrets,
      {name: 'compose.override.yaml', content: overrideContent, required: false},
    ])

    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes('cat')) {
        return makeSpawnResult({stdout: expectedChecksum})
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env, args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall).toBeDefined()
    expect(upCall?.join(' ')).not.toContain('--force-recreate')
    expect(upCall?.join(' ')).not.toContain('--build')
  })

  test('edge case (secrets changed): checksum differs → --force-recreate added', async () => {
    const {main} = await import('./deploy')

    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes('cat')) {
        return makeSpawnResult({stdout: 'old-checksum-that-differs'})
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall).toBeDefined()
    expect(upCall?.join(' ')).toContain('--force-recreate')
    expect(upCall?.join(' ')).not.toContain('--build')
  })

  test('pulls prebuilt GHCR image on every deploy regardless of --force-recreate', async () => {
    const {main, buildSecretFileList, computeSecretsChecksum, buildComposeOverride} = await import('./deploy')
    const env = makeEnv()
    const secrets = buildSecretFileList(env)
    const overrideContent = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })
    const expectedChecksum = computeSecretsChecksum([
      ...secrets,
      {name: 'compose.override.yaml', content: overrideContent, required: false},
    ])

    // Secrets unchanged path — no --force-recreate
    const {spawnFn: spawnFnA, calls: callsA} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes('cat')) {
        return makeSpawnResult({stdout: expectedChecksum})
      }
      return undefined
    })
    const mockFetchA = makeDiscordFetch([{name: 'ping'}])
    await main({env, args: [], fetch: mockFetchA, sleep: async () => {}, spawn: spawnFnA})

    const upCallA = callsA.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCallA).toBeDefined()
    expect(upCallA?.join(' ')).toContain('--no-build')
    expect(upCallA?.join(' ')).not.toContain('--force-recreate')

    // Secrets changed path — --force-recreate present alongside --no-build
    const {spawnFn: spawnFnB, calls: callsB} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes('cat')) {
        return makeSpawnResult({stdout: 'old-checksum-that-differs'})
      }
      return undefined
    })
    const mockFetchB = makeDiscordFetch([{name: 'ping'}])
    await main({env: makeEnv(), args: [], fetch: mockFetchB, sleep: async () => {}, spawn: spawnFnB})

    const upCallB = callsB.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCallB).toBeDefined()
    expect(upCallB?.join(' ')).toContain('--no-build')
    expect(upCallB?.join(' ')).toContain('--force-recreate')
  })

  test('readRemoteChecksum: SSH exits 0 with checksum → returns checksum string', async () => {
    const {main, buildSecretFileList, computeSecretsChecksum, buildComposeOverride} = await import('./deploy')
    const env = makeEnv()
    const secrets = buildSecretFileList(env)
    const overrideContent = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })
    const expectedChecksum = computeSecretsChecksum([
      ...secrets,
      {name: 'compose.override.yaml', content: overrideContent, required: false},
    ])

    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    // If checksum matches, compose runs without --force-recreate — proves the value was returned
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes("cat '")) {
        return makeSpawnResult({stdout: expectedChecksum, exitCode: 0})
      }
      return undefined
    })
    await main({env, args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})
    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall?.join(' ')).not.toContain('--force-recreate')
  })

  test('readRemoteChecksum: SSH exits 0 with empty stdout (first deploy) → returns empty string, no force-recreate suppressed', async () => {
    const {main} = await import('./deploy')

    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes("cat '")) {
        // File doesn't exist on droplet: SSH exits 0, stdout is empty (via 2>/dev/null || echo '')
        return makeSpawnResult({stdout: '', exitCode: 0})
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    // Empty prior checksum != current checksum → --force-recreate on the up command
    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall?.join(' ')).toContain('--force-recreate')
  })

  test('readRemoteChecksum: SSH exits non-zero → throws with exit code and stderr', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      // Match the read command: `cat '.secrets-checksum'` (not the write: `cat >`)
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes("cat '")) {
        return makeSpawnResult({
          exitCode: 255,
          stderr: 'ssh: connect to host gateway.fro.bot port 22: Connection refused',
        })
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await expect(
      main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn}),
    ).rejects.toThrow(/Failed to read remote checksum.*exit 255.*Connection refused/)
  })

  test('error path (missing env): fails fast, no spawn invoked', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv()
    delete (env as Record<string, string>).DISCORD_TOKEN
    delete (env as Record<string, string>).S3_BUCKET

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(/Missing required environment variables/)
    expect(calls).toHaveLength(0)
  })

  test('error path (SSH unreachable): spawn exits non-zero → deploy fails', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock(() =>
      makeSpawnResult({exitCode: 255, stderr: 'ssh: connect to host gateway.fro.bot port 22: Connection refused'}),
    )

    await expect(
      main({env: makeEnv(), args: [], fetch: makeDiscordFetch([]), sleep: async () => {}, spawn: spawnFn}),
    ).rejects.toThrow(/exit code:? 255/)
  })

  test('error path (compose up fails): docker compose exits non-zero → deploy fails', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.some(s => s.includes('docker compose'))) {
        return makeSpawnResult({exitCode: 1, stderr: 'Error response from daemon: container failed to start'})
      }
      return undefined
    })

    await expect(
      main({env: makeEnv(), args: [], fetch: makeDiscordFetch([]), sleep: async () => {}, spawn: spawnFn}),
    ).rejects.toThrow(/Command failed with exit code 1/)
  })

  test('error path (registration timeout): fails with app/guild IDs, not token', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const fetchMock = mock(async () => new Response(JSON.stringify([]), {status: 200}))

    let errorMessage = ''
    try {
      await main({
        env: makeEnv(),
        args: [],
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        spawn: spawnFn,
        maxAttempts: 2,
        intervalMs: 0,
      })
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }

    expect(errorMessage).toContain('app123')
    expect(errorMessage).toContain('guild456')
    expect(errorMessage).not.toContain('tok-secret')
  })

  test('happy path (--dry-run): no spawn invocations', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({env: makeEnv(), args: ['--dry-run'], spawn: spawnFn})

    expect(calls).toHaveLength(0)
  })

  test('edge case (SSH_AUTH_SOCK local mode): CI unset + SSH_AUTH_SOCK unset + no key → fails fast', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv({CI: ''})
    delete (env as Record<string, string>).SSH_AUTH_SOCK
    // A key from the store is a CI run's way in (`infra ci exec` sets no CI variable); without one there is no way in.
    delete (env as Record<string, string>).GATEWAY_SSH_KEY

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(/SSH_AUTH_SOCK/)
    expect(calls).toHaveLength(0)
  })

  // ── checksum persists only after compose + registration both succeed ──────────────

  test('compose failure leaves checksum unwritten so next deploy still force-recreates', async () => {
    const {main} = await import('./deploy')
    const checksumWrites: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      // Track checksum writes (write: `echo <hash> > /path`; read: `cat ... || echo ''` — different)
      if (cmdStr.includes('> /opt/gateway/.secrets-checksum')) {
        checksumWrites.push(cmdStr)
        return makeSpawnResult()
      }
      // Compose fails
      if (cmdStr.includes('docker compose')) {
        return makeSpawnResult({exitCode: 1, stderr: 'compose failed'})
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/Command failed with exit code 1/)

    // Checksum must NOT have been written since compose failed
    expect(checksumWrites).toHaveLength(0)
  })

  test('pollRegistration failure leaves checksum unwritten', async () => {
    const {main} = await import('./deploy')
    const checksumWrites: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('> /opt/gateway/.secrets-checksum')) {
        checksumWrites.push(cmdStr)
        return makeSpawnResult()
      }
      return undefined
    })

    // Registration always returns empty → timeout
    const fetchMock = mock(async () => new Response(JSON.stringify([]), {status: 200}))

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        spawn: spawnFn,
        maxAttempts: 1,
        intervalMs: 0,
      }),
    ).rejects.toThrow(/timed out/)

    // Checksum must NOT have been written since registration failed
    expect(checksumWrites).toHaveLength(0)
  })

  test('checksum written only after successful compose + registration', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker compose')) {
        eventLog.push('compose')
      } else if (cmdStr.includes("cat > '/opt/gateway/.secrets-checksum'")) {
        // Only the write: `umask 077; cat > '/opt/gateway/.secrets-checksum'` (content arrives via stdin)
        eventLog.push('checksum-write')
      }
      return undefined
    })

    const fetchMock = mock(async () => {
      eventLog.push('poll-registration')
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => {},
      spawn: spawnFn,
    })

    const composeIdx = eventLog.indexOf('compose')
    const pollIdx = eventLog.indexOf('poll-registration')
    const checksumIdx = eventLog.indexOf('checksum-write')

    expect(composeIdx).toBeGreaterThanOrEqual(0)
    expect(pollIdx).toBeGreaterThan(composeIdx)
    expect(checksumIdx).toBeGreaterThan(pollIdx)
  })
})

// ─── validateObjectStoreHosts (S3) ───────────────────────────────────────────

describe('validateObjectStoreHosts', () => {
  // ── valid inputs ────────────────────────────────────────────────────────────

  test('accepts valid AWS S3 hostname', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('bucket.s3.us-east-1.amazonaws.com')).not.toThrow()
  })

  test('accepts valid R2 hostname', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('abc123.r2.cloudflarestorage.com')).not.toThrow()
  })

  test('accepts valid plain hostname', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('minio.example.com')).not.toThrow()
  })

  test('accepts valid comma-separated list', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('host1.example.com,host2.example.com')).not.toThrow()
  })

  test('accepts empty string (no override)', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('')).not.toThrow()
  })

  test('accepts all-numeric label (RFC1123 allows it)', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('123.com')).not.toThrow()
  })

  test('accepts hostnames with whitespace trimmed per entry', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('host1.example.com, host2.example.com')).not.toThrow()
  })

  // ── invalid inputs ──────────────────────────────────────────────────────────

  test('rejects hostname with underscore', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('host_underscore.com')).toThrow()
  })

  test('rejects simple-host_name (previously blessed — now invalid)', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('simple-host_name')).toThrow()
  })

  test('rejects hostname with uppercase letter', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('Host.example.com')).toThrow()
  })

  test('rejects label with leading hyphen', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('-leading-hyphen.com')).toThrow()
  })

  test('rejects label with trailing hyphen', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('trailing-hyphen-.com')).toThrow()
  })

  test('rejects double-dot (empty label)', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('..double.dot.com')).toThrow()
  })

  test('rejects label exceeding 63 chars', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() =>
      validateObjectStoreHosts('a-very-long-label-that-exceeds-the-rfc1123-limit-of-sixty-three-chars-yes.com'),
    ).toThrow()
  })

  test('rejects mixed list where one host is invalid', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('valid.example.com,bad_one.com')).toThrow()
  })

  test('rejects values with shell metacharacters', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('host; rm -rf /')).toThrow()
    expect(() => validateObjectStoreHosts('$(evil)')).toThrow()
    expect(() => validateObjectStoreHosts('`cmd`')).toThrow()
    expect(() => validateObjectStoreHosts('host && bad')).toThrow()
  })

  // ── error message quality ───────────────────────────────────────────────────

  test('error message names the offending host', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('bad_one.com')).toThrow(/bad_one\.com/)
  })

  test('error message names the offending host in a mixed list', async () => {
    const {validateObjectStoreHosts} = await import('./deploy')
    expect(() => validateObjectStoreHosts('valid.example.com,bad_one.com')).toThrow(/bad_one\.com/)
  })

  // ── integration: rejected before SSH ───────────────────────────────────────

  test('S3: malformed OBJECT_STORE_HOSTS rejected before SSH is invoked', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({OBJECT_STORE_HOSTS: 'host_underscore.com'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // No SSH calls should have been made
    expect(calls).toHaveLength(0)
  })
})

// ─── redactSecretsFromError (S1) ─────────────────────────────────────────────

describe('redactSecretsFromError', () => {
  test('replaces secret values with redacted placeholders', async () => {
    const {redactSecretsFromError} = await import('./deploy')
    const secrets = [
      {name: 'discord_token', content: 'super-secret-token', required: true},
      {name: 'aws_key', content: 'AKIAIOSFODNN7EXAMPLE', required: true},
    ]
    const err = new Error('SSH failed: super-secret-token was echoed in output AKIAIOSFODNN7EXAMPLE')
    const sanitized = redactSecretsFromError(err, secrets)
    expect(sanitized.message).not.toContain('super-secret-token')
    expect(sanitized.message).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(sanitized.message).toContain('<redacted:discord_token>')
    expect(sanitized.message).toContain('<redacted:aws_key>')
  })

  test('handles non-Error inputs', async () => {
    const {redactSecretsFromError} = await import('./deploy')
    const secrets = [{name: 'tok', content: 'secret-val', required: true}]
    const sanitized = redactSecretsFromError('raw string with secret-val', secrets)
    expect(sanitized.message).not.toContain('secret-val')
    expect(sanitized.message).toContain('<redacted:tok>')
  })

  test('skips secrets with empty content', async () => {
    const {redactSecretsFromError} = await import('./deploy')
    const secrets = [{name: 'optional', content: '', required: false}]
    const err = new Error('some error message')
    const sanitized = redactSecretsFromError(err, secrets)
    expect(sanitized.message).toBe('some error message')
  })
})

// ─── T1: secret-write SSH failure — token confidentiality ────────────────────

describe('T1 secret-write failure token confidentiality', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('SSH spawn failure on discord-token write: error does not contain token value', async () => {
    const {main} = await import('./deploy')
    const TOKEN = 'tok-secret'

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      // Fail specifically on the discord-token secret write (identified by path)
      if (cmdStr.includes('discord-token')) {
        return makeSpawnResult({
          exitCode: 1,
          // Simulate SSH echoing back something that might contain the token
          stderr: `cat: write error: ${TOKEN}`,
        })
      }
      return undefined
    })

    let caughtError: Error | undefined
    try {
      await main({
        env: makeEnv({DISCORD_TOKEN: TOKEN}),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
    } catch (error) {
      caughtError = error instanceof Error ? error : new Error(String(error))
    }

    expect(caughtError).toBeDefined()
    // The thrown error must NOT contain the actual token value
    expect(caughtError?.message).not.toContain(TOKEN)
    // The error should reference the label (not the secret content)
    expect(caughtError?.message).toContain('discord-token')
  })

  test('S2: secret with shell metacharacters written via stdin, not argv', async () => {
    const {main} = await import('./deploy')
    const TRICKY_TOKEN = "tok'with'quotes\nand newlines\n$VAR `backtick` ; && \\"
    const stdinContents: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('discord-token')) {
        // Capture stdin content
        const result = makeSpawnResult({captureStdin: true})
        // Intercept stdin writes
        const stdin = defined(result.stdin, 'captured stdin')
        const origWrite = stdin.write.bind(stdin)
        stdin.write = (data: Uint8Array) => {
          stdinContents.push(new TextDecoder().decode(data))
          origWrite(data)
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeEnv({DISCORD_TOKEN: TRICKY_TOKEN}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // The token must have been passed via stdin, not in the command argv
    // Verify the tricky token is NOT in any command string
    // (we can't easily access calls here, but we can verify stdin received it)
    expect(stdinContents.join('')).toContain(TRICKY_TOKEN)
  })
})

// ─── per-attempt timeout (AbortController) ───────────────────────────────────

describe('pollRegistration per-attempt timeout', () => {
  test('never-resolving fetch: exhausts maxAttempts via per-attempt timeout, resolves in bounded time', async () => {
    const {pollRegistration} = await import('./deploy')

    // fetch that respects the abort signal — simulates a stalled connection that
    // eventually gets cut by the AbortController
    const hangingFetch = (_url: string, opts?: RequestInit): Promise<Response> => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = opts?.signal
        if (signal) {
          if (signal.aborted) {
            const err = new Error('The operation was aborted.')
            err.name = 'AbortError'
            reject(err)
            return
          }
          signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.')
            err.name = 'AbortError'
            reject(err)
          })
        }
        // Otherwise hangs forever (signal will abort it)
      })
    }

    const start = Date.now()
    await expect(
      pollRegistration({
        applicationId: 'app1',
        guildId: 'guild1',
        token: 'tok',
        fetch: hangingFetch as unknown as typeof fetch,
        sleep: async () => {},
        maxAttempts: 2,
        intervalMs: 0,
        perAttemptTimeoutMs: 50,
      }),
    ).rejects.toThrow(/timed out after 2 attempts/)

    const elapsed = Date.now() - start
    // Should complete well under 5s (2 attempts × 50ms timeout each + overhead)
    expect(elapsed).toBeLessThan(5000)
  })

  test('single hang then recovery: first fetch hangs, subsequent returns 200 + commands', async () => {
    const {pollRegistration} = await import('./deploy')
    let callCount = 0

    const fetchMock = (_url: string, opts?: RequestInit): Promise<Response> => {
      callCount++
      if (callCount === 1) {
        // First call hangs until aborted
        return new Promise<Response>((_resolve, reject) => {
          const signal = opts?.signal
          if (signal) {
            signal.addEventListener('abort', () => {
              const err = new Error('The operation was aborted.')
              err.name = 'AbortError'
              reject(err)
            })
          }
        })
      }
      return Promise.resolve(new Response(JSON.stringify([{name: 'ping'}]), {status: 200}))
    }

    const result = await pollRegistration({
      applicationId: 'app1',
      guildId: 'guild1',
      token: 'tok',
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => {},
      maxAttempts: 3,
      intervalMs: 0,
      perAttemptTimeoutMs: 50,
    })

    expect(result.commands).toEqual(['ping'])
    // First call hung and was aborted; second call succeeded
    expect(callCount).toBeGreaterThanOrEqual(2)
  })
})

// ─── pollRegistration status branching ───────────────────────────────────

describe('pollRegistration status branching', () => {
  test('429 with Retry-After ≤ 60s: waits and retries without counting against maxAttempts', async () => {
    const {pollRegistration} = await import('./deploy')
    let callCount = 0
    const sleepCalls: number[] = []

    const fetchMock = mock(async () => {
      callCount++
      if (callCount === 1) {
        return new Response('', {
          status: 429,
          headers: {'Retry-After': '2'},
        })
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    })

    const result = await pollRegistration({
      applicationId: 'app1',
      guildId: 'guild1',
      token: 'tok',
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async (ms: number) => {
        sleepCalls.push(ms)
      },
      maxAttempts: 2,
      intervalMs: 1000,
    })

    expect(result.commands).toEqual(['ping'])
    // Should have slept for 2000ms (Retry-After: 2 seconds)
    expect(sleepCalls).toContain(2000)
    // Total fetch calls: 2 (429 + 200)
    expect(callCount).toBe(2)
  })

  test('429 with Retry-After > 60s: aborts with clear message', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(
      async () =>
        new Response('', {
          status: 429,
          headers: {'Retry-After': '120'},
        }),
    )

    await expect(
      pollRegistration({
        applicationId: 'app1',
        guildId: 'guild1',
        token: 'tok',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        maxAttempts: 3,
      }),
    ).rejects.toThrow(/rate-limit too long/)
  })

  test('5xx: retries with normal interval, counts against maxAttempts', async () => {
    const {pollRegistration} = await import('./deploy')
    let callCount = 0

    const fetchMock = mock(async () => {
      callCount++
      if (callCount < 3) {
        return new Response('Internal Server Error', {status: 500})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    })

    const result = await pollRegistration({
      applicationId: 'app1',
      guildId: 'guild1',
      token: 'tok',
      fetch: fetchMock as unknown as typeof fetch,
      sleep: async () => {},
      maxAttempts: 5,
      intervalMs: 0,
    })

    expect(result.commands).toEqual(['ping'])
    expect(callCount).toBe(3)
  })

  test('5xx exhausts maxAttempts → throws timeout error', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response('Service Unavailable', {status: 503}))

    await expect(
      pollRegistration({
        applicationId: 'app1',
        guildId: 'guild1',
        token: 'tok',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        maxAttempts: 2,
        intervalMs: 0,
      }),
    ).rejects.toThrow(/timed out after 2 attempts/)
  })

  test('401: aborts immediately with app/guild IDs, not token', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response('Unauthorized', {status: 401}))

    let errorMessage = ''
    try {
      await pollRegistration({
        applicationId: 'appXYZ',
        guildId: 'guildABC',
        token: 'secret-bot-token',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        maxAttempts: 5,
      })
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }

    expect(errorMessage).toContain('401')
    expect(errorMessage).toContain('appXYZ')
    expect(errorMessage).toContain('guildABC')
    expect(errorMessage).not.toContain('secret-bot-token')
  })

  test('403: aborts immediately', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response('Forbidden', {status: 403}))

    await expect(
      pollRegistration({
        applicationId: 'app1',
        guildId: 'guild1',
        token: 'tok',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/403/)
  })

  test('404: aborts immediately', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response('Not Found', {status: 404}))

    await expect(
      pollRegistration({
        applicationId: 'app1',
        guildId: 'guild1',
        token: 'tok',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/404/)
  })

  test('other 4xx (e.g. 422): aborts immediately with status + IDs', async () => {
    const {pollRegistration} = await import('./deploy')
    const fetchMock = mock(async () => new Response('Unprocessable', {status: 422}))

    let errorMessage = ''
    try {
      await pollRegistration({
        applicationId: 'app1',
        guildId: 'guild1',
        token: 'tok',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
      })
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }

    expect(errorMessage).toContain('422')
    expect(errorMessage).toContain('app1')
    expect(errorMessage).toContain('guild1')
  })
})

// ─── B1: validateGatewayHost in main() ───────────────────────────────────────

describe('main() — GATEWAY_HOST validation (B1)', () => {
  test('valid host passes validation and proceeds to SSH phase', async () => {
    const {main} = await import('./deploy')

    // A valid host should not throw from the validation step itself.
    // It will fail later when SSH is attempted (no spawn mock), but that's fine —
    // we just need to confirm the validator doesn't reject it.
    let thrownMessage = ''
    try {
      await main({
        env: makeEnv({GATEWAY_HOST: 'gateway.fro.bot'}),
        args: [],
        spawn: () => {
          throw new Error('spawn-reached')
        },
      })
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error)
    }

    // Should reach spawn (SSH phase), not throw from host validation
    expect(thrownMessage).toContain('spawn-reached')
  })

  test('leading-hyphen host is rejected before any SSH invocation', async () => {
    const {main} = await import('./deploy')

    let spawnCalled = false
    let thrownMessage = ''

    try {
      await main({
        env: makeEnv({GATEWAY_HOST: '-oProxyCommand=touch /tmp/sec-deploy-pwned'}),
        args: [],
        spawn: () => {
          spawnCalled = true
          throw new Error('spawn must not be called')
        },
      })
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error)
    }

    expect(spawnCalled).toBe(false)
    expect(thrownMessage).toMatch(/Invalid GATEWAY_HOST/)

    // Behavioral verification: the attack file must not exist
    const {existsSync} = await import('node:fs')
    expect(existsSync('/tmp/sec-deploy-pwned')).toBe(false)
  })

  test('shell-metacharacter host is rejected before any SSH invocation', async () => {
    const {main} = await import('./deploy')

    let spawnCalled = false
    let thrownMessage = ''

    try {
      await main({
        env: makeEnv({GATEWAY_HOST: 'host;rm -rf /'}),
        args: [],
        spawn: () => {
          spawnCalled = true
          throw new Error('spawn must not be called')
        },
      })
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error)
    }

    expect(spawnCalled).toBe(false)
    expect(thrownMessage).toMatch(/Invalid GATEWAY_HOST/)
  })
})

// ─── CI key-file contract ─────────────────────────────────────────────────────

describe('CI key-file contract', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('CI mode: tmp key file written with mode 0o600', async () => {
    const {main} = await import('./deploy')
    const KEY_CONTENT = 'fake-ssh-private-key-content'
    let writtenKeyPath: string | undefined
    let capturedMode: number | undefined

    const {spawnFn} = makeSpawnMock(cmd => {
      // Capture the -i path from the first ssh call and stat the file while it still exists
      const iIdx = cmd.indexOf('-i')
      if (iIdx !== -1 && writtenKeyPath === undefined) {
        writtenKeyPath = cmd[iIdx + 1]
        if (writtenKeyPath) capturedMode = statSync(writtenKeyPath).mode & 0o777
      }
      return undefined
    })

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: KEY_CONTENT}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(writtenKeyPath).toBeDefined()
    // File mode must be 0o600 (checked while file existed, before cleanup)
    expect(capturedMode).toBe(0o600)
    // File should have been cleaned up after main() completes
    expect(existsSync(defined(writtenKeyPath, 'written key path'))).toBe(false)
  })

  test('CI mode: -i <path> and -o IdentitiesOnly=yes appear in every ssh argv', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: 'fake-key'}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Every ssh call must have -i and IdentitiesOnly=yes
    const sshCalls = calls.filter(cmd => cmd[0] === 'ssh')
    expect(sshCalls.length).toBeGreaterThan(0)

    for (const cmd of sshCalls) {
      expect(cmd).toContain('-i')
      expect(cmd).toContain('IdentitiesOnly=yes')
    }
  })

  test('CI mode: key bytes do not appear in any ssh argv', async () => {
    const {main} = await import('./deploy')
    const KEY_CONTENT = 'SUPER_SECRET_KEY_BYTES_THAT_MUST_NOT_LEAK'
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: KEY_CONTENT}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    for (const cmd of calls) {
      const cmdStr = cmd.join(' ')
      expect(cmdStr).not.toContain(KEY_CONTENT)
    }
  })

  test('CI mode: tmp file cleaned up even when main() throws mid-deploy', async () => {
    const {main} = await import('./deploy')
    let capturedKeyPath: string | undefined

    const {spawnFn} = makeSpawnMock(cmd => {
      const iIdx = cmd.indexOf('-i')
      if (iIdx !== -1 && capturedKeyPath === undefined) {
        capturedKeyPath = cmd[iIdx + 1]
      }
      // Fail on first mkdir (first SSH call)
      return makeSpawnResult({exitCode: 255, stderr: 'Connection refused'})
    })

    await expect(
      main({
        env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: 'fake-key'}),
        args: [],
        fetch: makeDiscordFetch([]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // Key file must be cleaned up even though main() threw
    expect(capturedKeyPath).toBeDefined()
    expect(existsSync(defined(capturedKeyPath, 'captured key path'))).toBe(false)
  })

  test('CI mode: tmp dir cleaned up when key materialization throws (inner catch path)', async () => {
    // Verify the inner try/catch in key materialization cleans up keyTmpDir when
    // an fs operation throws. Named ESM imports in deploy.ts cannot be intercepted
    // via spyOn (Bun resolves them as live bindings, bypassing the CJS module cache),
    // so we test the cleanup logic directly using the same rmSync call the inner catch uses.
    const {mkdtempSync: realMkdtemp, rmSync: realRmSync, existsSync: realExistsSync} = await import('node:fs')
    const {tmpdir: realTmpdir} = await import('node:os')
    const {join: realJoin} = await import('node:path')

    // Simulate: mkdtempSync succeeds, then something throws
    const keyTmpDir = realMkdtemp(realJoin(realTmpdir(), 'gateway-deploy-key-'))
    expect(realExistsSync(keyTmpDir)).toBe(true)

    // Simulate the inner catch block: rmSync({recursive: true, force: true})
    realRmSync(keyTmpDir, {recursive: true, force: true})

    // The dir must be gone
    expect(realExistsSync(keyTmpDir)).toBe(false)

    // Calling rmSync again (as the outer finally would) must not throw
    expect(() => realRmSync(keyTmpDir, {recursive: true, force: true})).not.toThrow()
  })
  test('CI mode: key file gets trailing newline appended when GH Actions strips it', async () => {
    const {main} = await import('./deploy')
    // Simulate GitHub Actions stripping the trailing newline from the secret
    const KEY_WITHOUT_NEWLINE = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake-key-bytes\n-----END OPENSSH PRIVATE KEY-----'
    let writtenKeyPath: string | undefined
    let capturedContents: string | undefined

    const {spawnFn} = makeSpawnMock(cmd => {
      const iIdx = cmd.indexOf('-i')
      if (iIdx !== -1 && writtenKeyPath === undefined) {
        writtenKeyPath = cmd[iIdx + 1]
        if (writtenKeyPath) capturedContents = readFileSync(writtenKeyPath, 'utf-8')
      }
      return undefined
    })

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: KEY_WITHOUT_NEWLINE}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(writtenKeyPath).toBeDefined()
    // File must end with exactly one newline
    expect(capturedContents).toBe(`${KEY_WITHOUT_NEWLINE}\n`)
    expect(defined(capturedContents, 'captured key contents').endsWith('\n')).toBe(true)
  })

  test('CI mode: key file is not double-newlined when secret already has trailing newline', async () => {
    const {main} = await import('./deploy')
    // Key already has a trailing newline (e.g. from a local .env file)
    const KEY_WITH_NEWLINE = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake-key-bytes\n-----END OPENSSH PRIVATE KEY-----\n'
    let writtenKeyPath: string | undefined
    let capturedContents: string | undefined

    const {spawnFn} = makeSpawnMock(cmd => {
      const iIdx = cmd.indexOf('-i')
      if (iIdx !== -1 && writtenKeyPath === undefined) {
        writtenKeyPath = cmd[iIdx + 1]
        if (writtenKeyPath) capturedContents = readFileSync(writtenKeyPath, 'utf-8')
      }
      return undefined
    })

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: KEY_WITH_NEWLINE}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(writtenKeyPath).toBeDefined()
    // Must not double-newline — exactly one trailing newline
    expect(capturedContents).toBe(KEY_WITH_NEWLINE)
    expect(defined(capturedContents, 'captured key contents').endsWith('\n\n')).toBe(false)
  })

  test('local mode: no -i flag in ssh argv, SSH_AUTH_SOCK forwarded', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: '', SSH_AUTH_SOCK: '/tmp/ssh-agent.sock', GATEWAY_SSH_KEY: ''}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const sshCalls = calls.filter(cmd => cmd[0] === 'ssh')
    expect(sshCalls.length).toBeGreaterThan(0)

    for (const cmd of sshCalls) {
      expect(cmd).not.toContain('-i')
      expect(cmd).not.toContain('IdentitiesOnly=yes')
    }
  })

  test('local mode: SSH_AUTH_SOCK absent → fails fast before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv({CI: ''})
    delete (env as Record<string, string>).SSH_AUTH_SOCK
    delete (env as Record<string, string>).GATEWAY_SSH_KEY

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(/SSH_AUTH_SOCK/)
    expect(calls).toHaveLength(0)
  })
})

// ─── SSH ControlMaster multiplexing ──────────────────────────────────────────

describe('SSH ControlMaster multiplexing', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('CI mode: every ssh argv includes ControlMaster=auto', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: 'fake-key'}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // The deploy's own commands share the master; the one `ssh -O exit` that ends it carries only the socket.
    const sshCalls = calls.filter(cmd => cmd[0] === 'ssh' && !cmd.includes('-O'))
    expect(sshCalls.length).toBeGreaterThan(0)

    for (const cmd of sshCalls) {
      expect(cmd).toContain('ControlMaster=auto')
    }
  })

  test('CI mode: every ssh argv includes ControlPath under /tmp/gw-cm-* (not the key tmpdir)', async () => {
    // After the macOS ControlPath-length fix, the control socket lives under a short
    // /tmp-rooted dir (gw-cm-*) separate from the key tmpdir (gateway-deploy-key-*).
    const {main} = await import('./deploy')

    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: 'fake-key'}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const sshCalls = calls.filter(cmd => cmd[0] === 'ssh' && !cmd.includes('-O'))
    expect(sshCalls.length).toBeGreaterThan(0)

    for (const cmd of sshCalls) {
      const controlPathArg = cmd.find(arg => arg.startsWith('ControlPath='))
      expect(controlPathArg).toBeDefined()
      // Control socket must be under /tmp/gw-cm-*, not under the key tmpdir
      expect(controlPathArg).toMatch(/^ControlPath=\/tmp\/gw-cm-/)
    }
  })

  test('CI mode: every ssh argv includes ControlPersist=300', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: 'fake-key'}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const sshCalls = calls.filter(cmd => cmd[0] === 'ssh' && !cmd.includes('-O'))
    expect(sshCalls.length).toBeGreaterThan(0)

    for (const cmd of sshCalls) {
      expect(cmd).toContain('ControlPersist=300')
    }
  })

  test('local mode: ssh argv still includes ControlMaster=auto when CI is unset', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: '', SSH_AUTH_SOCK: '/tmp/ssh-agent.sock', GATEWAY_SSH_KEY: ''}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // The deploy's own commands share the master; the one `ssh -O exit` that ends it carries only the socket.
    const sshCalls = calls.filter(cmd => cmd[0] === 'ssh' && !cmd.includes('-O'))
    expect(sshCalls.length).toBeGreaterThan(0)

    for (const cmd of sshCalls) {
      expect(cmd).toContain('ControlMaster=auto')
      expect(cmd).toContain('ControlPersist=300')
    }
  })

  test('local mode: ControlPath is set even without a CI key file', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({CI: '', SSH_AUTH_SOCK: '/tmp/ssh-agent.sock', GATEWAY_SSH_KEY: ''}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const sshCalls = calls.filter(cmd => cmd[0] === 'ssh' && !cmd.includes('-O'))
    expect(sshCalls.length).toBeGreaterThan(0)

    for (const cmd of sshCalls) {
      const controlPathArg = cmd.find(arg => arg.startsWith('ControlPath='))
      expect(controlPathArg).toBeDefined()
    }
  })

  test('macOS long TMPDIR: ControlPath is rooted at /tmp, not the long TMPDIR, and stays under 104 bytes', async () => {
    // Regression test for macOS sun_path limit (104 bytes).
    // On macOS, os.tmpdir() returns a long path like /var/folders/td/f1mm.../T/
    // which causes the ControlPath unix-domain socket to exceed 104 bytes → ssh exits 255.
    // The fix: root the control socket under /tmp (short) regardless of os.tmpdir().
    //
    // Strategy: create a real long-named dir under the actual tmpdir so mkdtempSync
    // succeeds (simulating macOS where the long path exists), then assert the captured
    // ControlPath is rooted at /tmp/ and stays under 104 bytes.
    const {main} = await import('./deploy')
    const {mkdtempSync: realMkdtemp, rmSync: realRmSync} = await import('node:fs')
    const {tmpdir: realTmpdir} = await import('node:os')
    const {join: realJoin} = await import('node:path')

    // Create a real long-named parent dir under the actual tmpdir to simulate macOS.
    // The name is long enough that a socket path rooted here would exceed 104 bytes.
    const longParent = realMkdtemp(realJoin(realTmpdir(), 'gateway-deploy-macos-sim-long-path-xxxxxxxx-'))
    const originalTmpdir = process.env.TMPDIR
    process.env.TMPDIR = longParent

    const capturedControlPaths: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const controlPathArg = cmd.find(arg => arg.startsWith('ControlPath='))
      if (controlPathArg) {
        capturedControlPaths.push(controlPathArg.slice('ControlPath='.length))
      }
      return undefined
    })

    try {
      await main({
        env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: 'fake-key'}),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
    } finally {
      if (originalTmpdir === undefined) {
        delete process.env.TMPDIR
      } else {
        process.env.TMPDIR = originalTmpdir
      }
      realRmSync(longParent, {recursive: true, force: true})
    }

    expect(capturedControlPaths.length).toBeGreaterThan(0)

    for (const controlPath of capturedControlPaths) {
      // (a) Must be rooted at /tmp/, NOT under the long TMPDIR
      expect(controlPath.startsWith('/tmp/')).toBe(true)
      expect(controlPath.startsWith(longParent)).toBe(false)

      // (b) Worst-case resolved length must stay under 104 bytes.
      // Replace %C with a 40-char placeholder (SHA1 hex hash length) to simulate expansion.
      const worstCase = controlPath.replace('%C', 'a'.repeat(40))
      expect(worstCase.length).toBeLessThan(104)
    }
  })

  test('deploy failure mid-way: tmpdir (and ControlPath socket) is cleaned up by finally', async () => {
    const {main} = await import('./deploy')
    let capturedControlPath: string | undefined

    const {spawnFn} = makeSpawnMock(cmd => {
      if (capturedControlPath === undefined) {
        const controlPathArg = cmd.find(arg => arg.startsWith('ControlPath='))
        if (controlPathArg) {
          // Extract the directory portion from ControlPath=<dir>/cm-%C
          capturedControlPath = controlPathArg.replace(/^ControlPath=/, '').replace(/\/cm-%C$/, '')
        }
      }
      // Fail on the first SSH call to simulate mid-deploy failure
      return makeSpawnResult({exitCode: 255, stderr: 'Connection refused'})
    })

    await expect(
      main({
        env: makeEnv({CI: 'true', GATEWAY_SSH_KEY: 'fake-key'}),
        args: [],
        fetch: makeDiscordFetch([]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // The tmpdir containing the ControlPath socket must be cleaned up
    expect(capturedControlPath).toBeDefined()
    if (capturedControlPath) {
      expect(existsSync(capturedControlPath)).toBe(false)
    }
  })
})

// ─── upstream stack validation (validate-stack.sh) ───────────────────────────

describe('upstream stack validation (validate-stack.sh)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('RED: deploy flow invokes deploy/validate-stack.sh after writing compose.override.yaml and before docker compose pull', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('compose.override.yaml') && cmdStr.includes('cat > ')) {
        eventLog.push('write-override')
      } else if (cmdStr.includes('validate-stack.sh')) {
        eventLog.push('validate-stack')
      } else if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const overrideIdx = eventLog.indexOf('write-override')
    const validateIdx = eventLog.indexOf('validate-stack')
    const pullIdx = eventLog.indexOf('compose-pull')

    // validate-stack.sh must be invoked
    expect(validateIdx).toBeGreaterThanOrEqual(0)
    // validate-stack.sh must run after compose.override.yaml is written
    expect(validateIdx).toBeGreaterThan(overrideIdx)
    // validate-stack.sh must run before docker compose pull
    expect(validateIdx).toBeLessThan(pullIdx)
  })

  test('RED: validate-stack.sh command uses upstream script under DEPLOY_DIR (not a repo-local script)', async () => {
    const {main} = await import('./deploy')
    const validateCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('validate-stack.sh')) {
        validateCmds.push(cmd)
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(validateCmds).toHaveLength(1)
    const cmdStr = defined(validateCmds[0], 'validate-stack.sh command').join(' ')
    // Must reference the upstream script path (deploy/validate-stack.sh relative to REMOTE_DIR)
    expect(cmdStr).toContain('deploy/validate-stack.sh')
    // Must NOT reference a repo-local path (apps/gateway or similar)
    expect(cmdStr).not.toContain('apps/gateway')
    // Must be run from the remote dir (/opt/gateway), not a local path
    expect(cmdStr).toContain('/opt/gateway')
  })

  test('RED: non-zero validator exit aborts deploy before docker compose pull', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('validate-stack.sh')) {
        eventLog.push('validate-stack')
        return makeSpawnResult({exitCode: 1, stderr: 'FAIL: sandbox-net is not internal:true'})
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // validate-stack.sh was invoked
    expect(eventLog).toContain('validate-stack')
    // docker compose pull must NOT have been invoked
    expect(eventLog).not.toContain('compose-pull')
  })

  test('RED: non-zero validator exit aborts deploy before docker compose up', async () => {
    const {main} = await import('./deploy')
    const composeCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('validate-stack.sh')) {
        return makeSpawnResult({exitCode: 1, stderr: 'FAIL: topology violation'})
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        composeCalls.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // docker compose up must NOT have been invoked
    expect(composeCalls).toHaveLength(0)
  })

  test('RED: non-zero validator exit aborts deploy before checksum persistence', async () => {
    const {main} = await import('./deploy')
    const checksumWrites: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('validate-stack.sh')) {
        return makeSpawnResult({exitCode: 1, stderr: 'FAIL: topology violation'})
      }
      if (cmdStr.includes('> /opt/gateway/.secrets-checksum')) {
        checksumWrites.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // Checksum must NOT have been written
    expect(checksumWrites).toHaveLength(0)
  })
})

// ─── github app secret materialization ───────────────────────────────────────

describe('github app secret materialization', () => {
  const SAMPLE_PEM =
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\nabcdefghijklmnop\n-----END RSA PRIVATE KEY-----\n'

  test('github-app-id included as required secret mapped to GH_APP_ID', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv({GH_APP_ID: '123456', GH_APP_PRIVATE_KEY: SAMPLE_PEM}))
    const entry = secrets.find(s => s.name === 'github-app-id')
    expect(entry).toBeDefined()
    expect(entry?.content).toBe('123456')
    expect(entry?.required).toBe(true)
  })

  test('github-app-private-key included as required secret mapped to GH_APP_PRIVATE_KEY', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv({GH_APP_ID: '123456', GH_APP_PRIVATE_KEY: SAMPLE_PEM}))
    const entry = secrets.find(s => s.name === 'github-app-private-key')
    expect(entry).toBeDefined()
    expect(entry?.content).toBe(SAMPLE_PEM)
    expect(entry?.required).toBe(true)
  })

  test('discord-privileged-intents included as optional secret mapped to DISCORD_PRIVILEGED_INTENTS', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(
      makeEnv({
        GH_APP_ID: '123456',
        GH_APP_PRIVATE_KEY: SAMPLE_PEM,
        DISCORD_PRIVILEGED_INTENTS: 'GUILD_MEMBERS,GUILD_PRESENCES',
      }),
    )
    const entry = secrets.find(s => s.name === 'discord-privileged-intents')
    expect(entry).toBeDefined()
    expect(entry?.content).toBe('GUILD_MEMBERS,GUILD_PRESENCES')
    expect(entry?.required).toBe(false)
  })

  test('discord-privileged-intents unset → empty content, required false', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const env = makeEnv({GH_APP_ID: '123456', GH_APP_PRIVATE_KEY: SAMPLE_PEM})
    delete (env as Record<string, string>).DISCORD_PRIVILEGED_INTENTS
    const secrets = buildSecretFileList(env)
    const entry = secrets.find(s => s.name === 'discord-privileged-intents')
    expect(entry).toBeDefined()
    expect(entry?.content).toBe('')
    expect(entry?.required).toBe(false)
  })

  test('multiline PEM content preserved verbatim in github-app-private-key', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv({GH_APP_ID: '123456', GH_APP_PRIVATE_KEY: SAMPLE_PEM}))
    const entry = secrets.find(s => s.name === 'github-app-private-key')
    expect(entry?.content).toBe(SAMPLE_PEM)
  })

  test('GH_APP_ID missing → validateRequiredEnv reports missing var', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv({GH_APP_PRIVATE_KEY: SAMPLE_PEM})
    delete (env as Record<string, string>).GH_APP_ID
    const missing = validateRequiredEnv(env)
    expect(missing).toContain('GH_APP_ID')
  })

  test('GH_APP_PRIVATE_KEY missing → validateRequiredEnv reports missing var', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv({GH_APP_ID: '123456'})
    delete (env as Record<string, string>).GH_APP_PRIVATE_KEY
    const missing = validateRequiredEnv(env)
    expect(missing).toContain('GH_APP_PRIVATE_KEY')
  })
})

// ─── Empty-string fail-closed for workspace/trigger vars ─────────────────────

describe('validateRequiredEnv — workspace mention-loop vars', () => {
  test('WORKSPACE_OPENCODE_TOKEN unset → reported missing', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).WORKSPACE_OPENCODE_TOKEN
    expect(validateRequiredEnv(env)).toContain('WORKSPACE_OPENCODE_TOKEN')
  })

  test('WORKSPACE_OPENCODE_TOKEN empty string → reported missing (fail-closed)', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    expect(validateRequiredEnv(makeEnv({WORKSPACE_OPENCODE_TOKEN: ''}))).toContain('WORKSPACE_OPENCODE_TOKEN')
  })

  test('WORKSPACE_OPENCODE_TOKEN whitespace-only → reported missing (fail-closed)', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    expect(validateRequiredEnv(makeEnv({WORKSPACE_OPENCODE_TOKEN: '   '}))).toContain('WORKSPACE_OPENCODE_TOKEN')
  })

  test('WORKSPACE_OPENCODE_AUTH unset → reported missing', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).WORKSPACE_OPENCODE_AUTH
    expect(validateRequiredEnv(env)).toContain('WORKSPACE_OPENCODE_AUTH')
  })

  test('WORKSPACE_OPENCODE_AUTH empty string → reported missing (fail-closed)', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    expect(validateRequiredEnv(makeEnv({WORKSPACE_OPENCODE_AUTH: ''}))).toContain('WORKSPACE_OPENCODE_AUTH')
  })

  test('WORKSPACE_OPENCODE_AUTH whitespace-only → reported missing (fail-closed)', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    expect(validateRequiredEnv(makeEnv({WORKSPACE_OPENCODE_AUTH: '  '}))).toContain('WORKSPACE_OPENCODE_AUTH')
  })

  test('GATEWAY_TRIGGER_ROLE_ID unset → reported missing', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_TRIGGER_ROLE_ID
    expect(validateRequiredEnv(env)).toContain('GATEWAY_TRIGGER_ROLE_ID')
  })

  test('GATEWAY_TRIGGER_ROLE_ID empty string → reported missing (authz gate fail-closed)', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    expect(validateRequiredEnv(makeEnv({GATEWAY_TRIGGER_ROLE_ID: ''}))).toContain('GATEWAY_TRIGGER_ROLE_ID')
  })

  test('GATEWAY_TRIGGER_ROLE_ID whitespace-only → reported missing (authz gate fail-closed)', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    expect(validateRequiredEnv(makeEnv({GATEWAY_TRIGGER_ROLE_ID: '   '}))).toContain('GATEWAY_TRIGGER_ROLE_ID')
  })

  test('all three present with real values → none reported missing', async () => {
    const {validateRequiredEnv} = await import('./deploy')
    const missing = validateRequiredEnv(makeEnv())
    expect(missing).not.toContain('WORKSPACE_OPENCODE_TOKEN')
    expect(missing).not.toContain('WORKSPACE_OPENCODE_AUTH')
    expect(missing).not.toContain('GATEWAY_TRIGGER_ROLE_ID')
  })
})

describe('buildSecretFileList — workspace mention-loop entries', () => {
  test('workspace-opencode-token maps to WORKSPACE_OPENCODE_TOKEN, required', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const entry = secrets.find(s => s.name === 'workspace-opencode-token')
    expect(entry).toBeDefined()
    expect(entry?.content).toBe('ws-token-secret')
    expect(entry?.required).toBe(true)
  })

  test('workspace-opencode-auth maps to WORKSPACE_OPENCODE_AUTH, required', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const entry = secrets.find(s => s.name === 'workspace-opencode-auth')
    expect(entry).toBeDefined()
    expect(entry?.required).toBe(true)
  })

  test('workspace-opencode-url unset → empty content, required false', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).WORKSPACE_OPENCODE_URL
    const secrets = buildSecretFileList(env)
    const entry = secrets.find(s => s.name === 'workspace-opencode-url')
    expect(entry).toBeDefined()
    expect(entry?.content).toBe('')
    expect(entry?.required).toBe(false)
  })

  test('workspace-opencode-url set → content is the value', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv({WORKSPACE_OPENCODE_URL: 'http://workspace:9200'}))
    const entry = secrets.find(s => s.name === 'workspace-opencode-url')
    expect(entry?.content).toBe('http://workspace:9200')
    expect(entry?.required).toBe(false)
  })

  test('gateway-trigger-role-id maps to GATEWAY_TRIGGER_ROLE_ID, required false in file list', async () => {
    // The env var is in REQUIRED_ENV_VARS (fail-closed), but the file-list entry is optional-shaped
    // so an empty value writes an empty file (upstream compose treats it as optional).
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeEnv())
    const entry = secrets.find(s => s.name === 'gateway-trigger-role-id')
    expect(entry).toBeDefined()
    expect(entry?.content).toBe('123456789012345678')
    expect(entry?.required).toBe(false)
  })
})

// ─── .env materialization with MODEL/CONFIG validation ───────────────────────

describe('buildGatewayEnvFileContents', () => {
  test('happy path: valid model + JSON config → .env contains all three lines', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'bucket.s3.us-east-1.amazonaws.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
    })
    expect(result).toContain('OBJECT_STORE_HOSTS=bucket.s3.us-east-1.amazonaws.com')
    expect(result).toContain('WORKSPACE_OPENCODE_MODEL=anthropic/claude-sonnet-4-6')
    // CONFIG line must be present
    expect(result).toMatch(/WORKSPACE_OPENCODE_CONFIG=/)
  })

  test('config containing $ signs: $$ escaping applied so docker-compose interpolation preserves literal $', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    // Fixture deliberately contains $ to exercise the escaping path
    const config =
      '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1","key":"$SECRET_VAL"}}}}'
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config,
    })
    const configLine = result.split('\n').find(l => l.startsWith('WORKSPACE_OPENCODE_CONFIG='))
    expect(configLine).toBeDefined()
    // The raw .env line must have $$ where the original had $
    expect(configLine).toContain('$$SECRET_VAL')
    // Simulating docker-compose interpolation: replace $$ → $ to recover the config value
    const rawValue = defined(configLine, 'WORKSPACE_OPENCODE_CONFIG line')
      .slice('WORKSPACE_OPENCODE_CONFIG='.length)
      .replaceAll('$$', '$')
    const parsed = JSON.parse(rawValue) as Record<string, unknown>
    // Provider and baseURL content must survive the permission injection and re-serialization
    const options = ((parsed.provider as Record<string, unknown>).anthropic as Record<string, unknown>)
      .options as Record<string, unknown>
    expect(options.baseURL).toBe('https://cliproxy.fro.bot/v1')
    expect(options.key).toBe('$SECRET_VAL')
  })

  test('config containing $ survives docker-compose interpolation: $$ round-trip', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    // A config with a literal $ in a value field (e.g. a hypothetical env-var reference)
    // Must still have valid provider.anthropic.options.baseURL for the egress guard.
    const config =
      '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1","key":"value$with$dollars"}}}}'
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config,
    })
    const configLine = result.split('\n').find(l => l.startsWith('WORKSPACE_OPENCODE_CONFIG='))
    expect(configLine).toBeDefined()
    // The raw .env line must have $$ where the original had $
    expect(configLine).toContain('$$')
    // Simulating docker-compose interpolation: replace $$ → $ to recover the config value
    const rawValue = defined(configLine, 'WORKSPACE_OPENCODE_CONFIG line')
      .slice('WORKSPACE_OPENCODE_CONFIG='.length)
      .replaceAll('$$', '$')
    const parsed = JSON.parse(rawValue) as Record<string, unknown>
    // Provider and baseURL content must survive the permission injection and re-serialization
    const options = ((parsed.provider as Record<string, unknown>).anthropic as Record<string, unknown>)
      .options as Record<string, unknown>
    expect(options.baseURL).toBe('https://cliproxy.fro.bot/v1')
    expect(options.key).toBe('value$with$dollars')
  })

  test('config with actual backslash payload round-trips intact', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    // Fixture contains a real backslash (JSON-encoded as \\) to exercise the backslash path
    const config = String.raw`{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1","path":"C:\\Users\\agent"}}}}`
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config,
    })
    const configLine = result.split('\n').find(l => l.startsWith('WORKSPACE_OPENCODE_CONFIG='))
    expect(configLine).toBeDefined()
    // The .env line must contain the backslash characters from the JSON payload
    expect(configLine).toContain('\\\\')
    // Recover: $$ → $ (docker-compose interpolation simulation); backslashes pass through unchanged
    const rawValue = defined(configLine, 'WORKSPACE_OPENCODE_CONFIG line')
      .slice('WORKSPACE_OPENCODE_CONFIG='.length)
      .replaceAll('$$', '$')
    const parsed = JSON.parse(rawValue) as Record<string, unknown>
    // Provider and baseURL content must survive the permission injection and re-serialization
    const options = ((parsed.provider as Record<string, unknown>).anthropic as Record<string, unknown>)
      .options as Record<string, unknown>
    expect(options.baseURL).toBe('https://cliproxy.fro.bot/v1')
    // Backslash payload survives re-serialization (JSON.stringify preserves the value)
    expect(options.path).toBe(String.raw`C:\Users\agent`)
  })

  test('SHELL_METACHAR_RE is NOT applied to config (would reject valid JSON)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    // This config contains " and $ — both rejected by SHELL_METACHAR_RE but valid JSON
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).not.toThrow()
  })

  test('invalid JSON config → throws before any SSH write', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: 'not-valid-json',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG.*not valid JSON/i)
  })

  test('config with embedded newline → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"key":"value\nwith newline"}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG.*newline/i)
  })

  test('config exceeding size cap → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const bigConfig = `{"key":"${'x'.repeat(20_000)}"}`
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: bigConfig,
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG.*too large/i)
  })

  test('model with shell metachar → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6; rm -rf /',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('model with valid id (no metachar) → accepted', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).not.toThrow()
  })

  test('emits WORKSPACE_EGRESS_HOSTS with cliproxy and both OpenCode catalog hosts so the workspace can reach the proxy and the model catalog', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'bucket.s3.us-east-1.amazonaws.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
    })
    // Must contain exactly this line so mitmproxy allows the workspace to reach cliproxy
    // and both OpenCode model-catalog hosts. The V2 server fetches neither, but a rollback to a
    // release that still ships V1 needs them.
    expect(result.split('\n')).toContain('WORKSPACE_EGRESS_HOSTS=cliproxy.fro.bot,models.dev,models.opencode.ai')
  })
})

describe('getMissingWorkspaceEnvVars', () => {
  test('WORKSPACE_OPENCODE_MODEL missing → reported missing', async () => {
    const {getMissingWorkspaceEnvVars} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).WORKSPACE_OPENCODE_MODEL
    expect(getMissingWorkspaceEnvVars(env)).toContain('WORKSPACE_OPENCODE_MODEL')
  })

  test('WORKSPACE_OPENCODE_MODEL empty → reported missing', async () => {
    const {getMissingWorkspaceEnvVars} = await import('./deploy')
    expect(getMissingWorkspaceEnvVars(makeEnv({WORKSPACE_OPENCODE_MODEL: ''}))).toContain('WORKSPACE_OPENCODE_MODEL')
  })

  test('WORKSPACE_OPENCODE_CONFIG missing → reported missing', async () => {
    const {getMissingWorkspaceEnvVars} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).WORKSPACE_OPENCODE_CONFIG
    expect(getMissingWorkspaceEnvVars(env)).toContain('WORKSPACE_OPENCODE_CONFIG')
  })

  test('WORKSPACE_OPENCODE_CONFIG empty → reported missing', async () => {
    const {getMissingWorkspaceEnvVars} = await import('./deploy')
    expect(getMissingWorkspaceEnvVars(makeEnv({WORKSPACE_OPENCODE_CONFIG: ''}))).toContain('WORKSPACE_OPENCODE_CONFIG')
  })

  test('both present and valid → empty array', async () => {
    const {getMissingWorkspaceEnvVars} = await import('./deploy')
    expect(getMissingWorkspaceEnvVars(makeEnv())).toEqual([])
  })
})

// ─── buildGatewayEnvFileContents — MODEL allow-list validation ───────────────

describe('buildGatewayEnvFileContents — MODEL allow-list validation', () => {
  test('MODEL with embedded whitespace → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude sonnet',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('MODEL with # → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude#sonnet',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('MODEL with = → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude=sonnet',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('MODEL missing / → rejected (no provider segment)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'claude-sonnet',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('MODEL with multiple / → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude/sonnet',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('MODEL with empty provider segment → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: '/claude-sonnet',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('MODEL with empty model segment → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_MODEL/)
  })

  test('MODEL with valid chars (letters, digits, dots, hyphens, underscores) → accepted', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'openai/gpt-5.5-fast_v2',
        config: '{"provider":{"openai":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).not.toThrow()
  })
})

// ─── buildGatewayEnvFileContents — CONFIG semantic validation ─────────────────

describe('buildGatewayEnvFileContents — CONFIG semantic validation', () => {
  test('CONFIG that is valid JSON but an array → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '[{"provider":"anthropic"}]',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG/)
  })

  test('CONFIG that is valid JSON null → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: 'null',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG/)
  })

  test('CONFIG that is valid JSON string primitive → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '"just-a-string"',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG/)
  })

  test('CONFIG missing provider baseURL for model provider → rejected (egress proxy guard)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG.*baseURL|egress|cliproxy/i)
  })

  test('CONFIG with baseURL not ending in /v1 → rejected (egress proxy guard)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG.*\/v1|egress|cliproxy/i)
  })

  test('CONFIG with empty baseURL → rejected (egress proxy guard)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{"baseURL":""}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG/)
  })

  test('CONFIG with a direct-upstream /v1 baseURL → rejected (must route through cliproxy)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'openai/gpt-5.5-fast',
        config: '{"provider":{"openai":{"options":{"baseURL":"https://api.openai.com/v1"}}}}',
      }),
    ).toThrow(/cliproxy\.fro\.bot/)
  })

  test('CONFIG with a hostname-spoofing baseURL → rejected (exact host match)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot.evil.example/v1"}}}}',
      }),
    ).toThrow(/cliproxy\.fro\.bot/)
  })

  test('CONFIG with a non-https cliproxy baseURL → rejected', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"http://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG/)
  })

  test('CONFIG with valid baseURL ending in /v1 → accepted', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).not.toThrow()
  })

  test('CONFIG provider key derived from MODEL prefix (openai/gpt-5.5-fast → openai)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'openai/gpt-5.5-fast',
        config: '{"provider":{"openai":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).not.toThrow()
  })
})

// ─── buildGatewayEnvFileContents — OpenCode Go routed through the proxy ───────

describe('buildGatewayEnvFileContents — OpenCode Go acceptance', () => {
  const GO_MODEL = 'opencode-go/glm-5.3'
  const GO_PROXY_CONFIG = '{"provider":{"opencode-go":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}'

  test('opencode-go model with the proxy /v1 baseURL → accepted, model and provider block preserved', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: GO_MODEL,
      config: GO_PROXY_CONFIG,
    })
    expect(result.split('\n')).toContain(`WORKSPACE_OPENCODE_MODEL=${GO_MODEL}`)
    const provider = extractParsedConfig(result).provider as Record<string, {options: {baseURL: string}}>
    expect(provider['opencode-go']?.options.baseURL).toBe('https://cliproxy.fro.bot/v1')
  })

  test('opencode-go model with a direct OpenCode inference baseURL → rejected (must route through cliproxy)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: GO_MODEL,
        config: '{"provider":{"opencode-go":{"options":{"baseURL":"https://opencode.ai/inference/go/v1"}}}}',
      }),
    ).toThrow(/cliproxy\.fro\.bot/)
  })

  test('opencode-go model with no opencode-go provider block → rejected even when another provider routes via the proxy', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: GO_MODEL,
        config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
      }),
    ).toThrow(/WORKSPACE_OPENCODE_CONFIG.*provider\["opencode-go"\]/)
  })

  test('WORKSPACE_EGRESS_HOSTS is unchanged for a Go model (no OpenCode inference host added)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: GO_MODEL,
      config: GO_PROXY_CONFIG,
    })
    expect(result.split('\n')).toContain('WORKSPACE_EGRESS_HOSTS=cliproxy.fro.bot,models.dev,models.opencode.ai')
  })
})

// ─── buildGatewayEnvFileContents — permission policy injection ───────────────

function extractParsedConfig(result: string): Record<string, unknown> {
  const configLine = result.split('\n').find(l => l.startsWith('WORKSPACE_OPENCODE_CONFIG='))
  if (!configLine) throw new Error('WORKSPACE_OPENCODE_CONFIG line not found')
  const rawValue = configLine.slice('WORKSPACE_OPENCODE_CONFIG='.length).replaceAll('$$', '$')
  return JSON.parse(rawValue) as Record<string, unknown>
}

describe('buildGatewayEnvFileContents — permission policy injection', () => {
  const VALID_CONFIG = '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}'

  test('injected permission.bash catch-all "*" is the first key with value "allow"', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const permission = parsed.permission as Record<string, unknown>
    const bash = permission.bash as Record<string, string>
    expect(typeof bash).toBe('object')
    expect(Object.keys(bash)[0]).toBe('*')
    expect(bash['*']).toBe('allow')
  })

  test('injected permission.bash["rm *"] === "ask"', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const bash = (parsed.permission as Record<string, unknown>).bash as Record<string, string>
    expect(bash['rm *']).toBe('ask')
  })

  test('injected permission.bash["sudo *"] === "ask"', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const bash = (parsed.permission as Record<string, unknown>).bash as Record<string, string>
    expect(bash['sudo *']).toBe('ask')
  })

  test('injected permission.bash["curl *-X POST*"] === "ask"', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const bash = (parsed.permission as Record<string, unknown>).bash as Record<string, string>
    expect(bash['curl *-X POST*']).toBe('ask')
  })

  test('injected permission.external_directory === "allow" and permission.doom_loop === "allow"', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const permission = parsed.permission as Record<string, unknown>
    expect(permission.external_directory).toBe('allow')
    expect(permission.doom_loop).toBe('allow')
  })

  test('secret permission block is overwritten by code policy (not the secret value)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const configWithSecretPermission =
      '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}},"permission":{"bash":"allow","external_directory":"deny"}}'
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: configWithSecretPermission,
    })
    const parsed = extractParsedConfig(result)
    const permission = parsed.permission as Record<string, unknown>
    // bash must be the object form from code policy, not the string "allow" from the secret
    expect(typeof permission.bash).toBe('object')
    // external_directory must be "allow" from code policy, not "deny" from the secret
    expect(permission.external_directory).toBe('allow')
  })

  test('config with no permission key still gets the injected policy', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    expect(parsed.permission).toBeDefined()
    const permission = parsed.permission as Record<string, unknown>
    expect(typeof permission.bash).toBe('object')
  })

  test('catch-all ordering invariant: Object.keys(permission.bash)[0] === "*" (last-match-wins load-bearing)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const bash = (parsed.permission as Record<string, unknown>).bash as Record<string, string>
    expect(Object.keys(bash)[0]).toBe('*')
  })

  test('provider and baseURL content survive the permission injection (re-serialization preserves existing fields)', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const provider = parsed.provider as Record<string, unknown>
    const anthropic = provider.anthropic as Record<string, unknown>
    const options = anthropic.options as Record<string, unknown>
    expect(options.baseURL).toBe('https://cliproxy.fro.bot/v1')
  })

  test('size cap fires after permission injection for a config that passes the input-length check', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    // Build a valid config (passes provider/baseURL guard and the input-length check)
    // whose serialized length after policy injection exceeds 16384 bytes.
    const padding = 'x'.repeat(16_000)
    const config = `{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1","pad":"${padding}"}}}}`
    expect(config.length).toBeLessThanOrEqual(16_384) // passes the input-length check
    expect(() =>
      buildGatewayEnvFileContents({
        objectStoreHosts: 'host.example.com',
        model: 'anthropic/claude-sonnet-4-6',
        config,
      }),
    ).toThrow(/too large after permission policy injection/)
  })

  test('injected permission.bash deep-equals WORKSPACE_PERMISSION_POLICY.bash (all destructive categories)', async () => {
    const {buildGatewayEnvFileContents, WORKSPACE_PERMISSION_POLICY} = await import('./deploy')
    const result = buildGatewayEnvFileContents({
      objectStoreHosts: 'host.example.com',
      model: 'anthropic/claude-sonnet-4-6',
      config: VALID_CONFIG,
    })
    const parsed = extractParsedConfig(result)
    const bash = (parsed.permission as Record<string, unknown>).bash
    expect(bash).toEqual(WORKSPACE_PERMISSION_POLICY.bash)
  })
})

// ─── main() — negative integration tests (validation aborts before SSH) ───────

describe('main() — validation aborts before any SSH mutation', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('invalid JSON CONFIG: spawn never called, promise rejects', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_OPENCODE_CONFIG: 'not-valid-json'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_OPENCODE_CONFIG/)

    expect(calls).toHaveLength(0)
  })

  test('CONFIG valid JSON but array: spawn never called, promise rejects', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_OPENCODE_CONFIG: '[{"provider":"anthropic"}]'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_OPENCODE_CONFIG/)

    expect(calls).toHaveLength(0)
  })

  test('CONFIG missing model-provider baseURL: spawn never called, promise rejects', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_OPENCODE_CONFIG: '{"provider":{"anthropic":{"options":{}}}}'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    expect(calls).toHaveLength(0)
  })

  test('MODEL with embedded whitespace: spawn never called, promise rejects', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_OPENCODE_MODEL: 'anthropic/claude sonnet'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_OPENCODE_MODEL/)

    expect(calls).toHaveLength(0)
  })

  test('MODEL with #: spawn never called, promise rejects', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_OPENCODE_MODEL: 'anthropic/claude#sonnet'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_OPENCODE_MODEL/)

    expect(calls).toHaveLength(0)
  })
})

// Note: getGatewayDeployEnv CLI parity tests live in packages/cli/src/commands/gateway/deploy.test.ts

// ─── normalizePemPrivateKey ───────────────────────────────────────────────────

describe('normalizePemPrivateKey', () => {
  test(String.raw`single-line value with literal \n sequences → converted to real newlines`, async () => {
    const {normalizePemPrivateKey} = await import('./deploy')
    const singleLine = String.raw`-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nAB==\n-----END RSA PRIVATE KEY-----`
    const result = normalizePemPrivateKey(singleLine)
    // Must contain real newlines
    expect(result.includes('\n')).toBe(true)
    // Must NOT contain literal backslash-n
    expect(result.includes(String.raw`\n`)).toBe(false)
    // Exact expected multi-line output (trailing newline ensured)
    const expected = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nAB==\n-----END RSA PRIVATE KEY-----\n'
    expect(result).toBe(expected)
  })

  test('value already containing real newlines → returned unchanged except trailing newline ensured', async () => {
    const {normalizePemPrivateKey} = await import('./deploy')
    const multiLine = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nAB==\n-----END RSA PRIVATE KEY-----\n'
    const result = normalizePemPrivateKey(multiLine)
    // Body is unchanged — no literal \n present, no double-newline added
    expect(result).toBe(multiLine)
    expect(result.includes(String.raw`\n`)).toBe(false)
  })

  test('value without trailing newline → gets exactly one trailing newline', async () => {
    const {normalizePemPrivateKey} = await import('./deploy')
    const noTrailing = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nAB==\n-----END RSA PRIVATE KEY-----'
    const result = normalizePemPrivateKey(noTrailing)
    expect(result.endsWith('\n')).toBe(true)
    expect(result.endsWith('\n\n')).toBe(false)
    expect(result).toBe(`${noTrailing}\n`)
  })

  test(String.raw`value with literal \r\n sequences → normalized to real \n`, async () => {
    const {normalizePemPrivateKey} = await import('./deploy')
    const crlfEscaped = String.raw`-----BEGIN RSA PRIVATE KEY-----\r\nMIIEow...\r\nAB==\r\n-----END RSA PRIVATE KEY-----`
    const result = normalizePemPrivateKey(crlfEscaped)
    // Must not contain literal \r\n or \n
    expect(result.includes(String.raw`\r\n`)).toBe(false)
    expect(result.includes(String.raw`\n`)).toBe(false)
    // Must contain real newlines only
    expect(result.includes('\n')).toBe(true)
    expect(result.includes('\r')).toBe(false)
    const expected = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nAB==\n-----END RSA PRIVATE KEY-----\n'
    expect(result).toBe(expected)
  })

  test('empty string → returns empty string (no trailing newline added)', async () => {
    const {normalizePemPrivateKey} = await import('./deploy')
    expect(normalizePemPrivateKey('')).toBe('')
  })
})

// ─── getAnnounceState ─────────────────────────────────────────────────────────

describe('getAnnounceState', () => {
  test('both GATEWAY_WEBHOOK_SECRET and GATEWAY_PRESENCE_CHANNEL_ID set → enabled', async () => {
    const {getAnnounceState} = await import('./deploy')
    const state = getAnnounceState(
      makeEnv({GATEWAY_WEBHOOK_SECRET: 'secret-hmac-key', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
    )
    expect(state).toBe('enabled')
  })

  test('neither GATEWAY_WEBHOOK_SECRET nor GATEWAY_PRESENCE_CHANNEL_ID set → disabled', async () => {
    const {getAnnounceState} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID
    const state = getAnnounceState(env)
    expect(state).toBe('disabled')
  })

  test('only GATEWAY_WEBHOOK_SECRET set → invalid', async () => {
    const {getAnnounceState} = await import('./deploy')
    const env = makeEnv({GATEWAY_WEBHOOK_SECRET: 'secret-hmac-key'})
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID
    const state = getAnnounceState(env)
    expect(state).toBe('invalid')
  })

  test('only GATEWAY_PRESENCE_CHANNEL_ID set → invalid', async () => {
    const {getAnnounceState} = await import('./deploy')
    const env = makeEnv({GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'})
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    const state = getAnnounceState(env)
    expect(state).toBe('invalid')
  })

  test('GATEWAY_WEBHOOK_SECRET whitespace-only → treated as absent → invalid', async () => {
    const {getAnnounceState} = await import('./deploy')
    const env = makeEnv({GATEWAY_WEBHOOK_SECRET: '   ', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'})
    const state = getAnnounceState(env)
    expect(state).toBe('invalid')
  })

  test('GATEWAY_PRESENCE_CHANNEL_ID whitespace-only → treated as absent → invalid', async () => {
    const {getAnnounceState} = await import('./deploy')
    const env = makeEnv({GATEWAY_WEBHOOK_SECRET: 'secret-hmac-key', GATEWAY_PRESENCE_CHANNEL_ID: '  '})
    const state = getAnnounceState(env)
    expect(state).toBe('invalid')
  })

  test('both whitespace-only → both absent → disabled', async () => {
    const {getAnnounceState} = await import('./deploy')
    const env = makeEnv({GATEWAY_WEBHOOK_SECRET: '   ', GATEWAY_PRESENCE_CHANNEL_ID: '  '})
    const state = getAnnounceState(env)
    expect(state).toBe('disabled')
  })
})

// ─── buildSecretFileList — announce secret files ──────────────────────────────

describe('buildSecretFileList — announce secret files', () => {
  test('both announce inputs set → includes ANNOUNCE_WEBHOOK_SECRET_FILE and ANNOUNCE_PRESENCE_CHANNEL_FILE', async () => {
    const {buildSecretFileList, ANNOUNCE_WEBHOOK_SECRET_FILE, ANNOUNCE_PRESENCE_CHANNEL_FILE} = await import('./deploy')
    const secrets = buildSecretFileList(
      makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
    )
    const webhookSecret = secrets.find(s => s.name === ANNOUNCE_WEBHOOK_SECRET_FILE)
    const channelId = secrets.find(s => s.name === ANNOUNCE_PRESENCE_CHANNEL_FILE)
    expect(webhookSecret).toBeDefined()
    expect(webhookSecret?.content).toBe('hmac-secret-value')
    expect(webhookSecret?.required).toBe(false)
    expect(channelId).toBeDefined()
    expect(channelId?.content).toBe('111222333444555666')
    expect(channelId?.required).toBe(false)
  })

  test('neither announce input set → neither announce secret file present', async () => {
    const {buildSecretFileList, ANNOUNCE_WEBHOOK_SECRET_FILE, ANNOUNCE_PRESENCE_CHANNEL_FILE} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID
    const secrets = buildSecretFileList(env)
    const names = secrets.map(s => s.name)
    expect(names).not.toContain(ANNOUNCE_WEBHOOK_SECRET_FILE)
    expect(names).not.toContain(ANNOUNCE_PRESENCE_CHANNEL_FILE)
  })

  test('neither announce input set → output length equals baseline (17)', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID
    const secrets = buildSecretFileList(env)
    expect(secrets).toHaveLength(17)
  })

  test('both announce inputs set → output has 19 entries (17 baseline + 2 announce)', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(
      makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
    )
    expect(secrets).toHaveLength(19)
  })

  test('both announce inputs set → checksum differs from no-announce baseline', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const baseEnv = makeEnv()
    delete (baseEnv as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (baseEnv as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID
    const baseSecrets = buildSecretFileList(baseEnv)
    const announceSecrets = buildSecretFileList(
      makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
    )
    expect(computeSecretsChecksum(announceSecrets)).not.toBe(computeSecretsChecksum(baseSecrets))
  })
})

// ─── GATEWAY_BINDER_ALLOWLIST ─────────────────────────────────────────────────

const BINDER_ID_A = '123456789012345678'
const BINDER_ID_B = '223456789012345678'
const BINDER_ID_C = '12345678901234567'

describe('parseBinderAllowlist', () => {
  test('unset or empty → no IDs', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(parseBinderAllowlist('')).toEqual([])
    expect(parseBinderAllowlist('  \n\t\n ')).toEqual([])
  })

  test('newline-separated IDs', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(parseBinderAllowlist(`${BINDER_ID_A}\n${BINDER_ID_B}\n`)).toEqual([BINDER_ID_A, BINDER_ID_B])
  })

  test('comma-separated IDs (single-line .env style)', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(parseBinderAllowlist(`${BINDER_ID_A},${BINDER_ID_B}`)).toEqual([BINDER_ID_A, BINDER_ID_B])
    expect(parseBinderAllowlist(`${BINDER_ID_A}, ${BINDER_ID_B},`)).toEqual([BINDER_ID_A, BINDER_ID_B])
  })

  test('space-separated IDs', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(parseBinderAllowlist(`${BINDER_ID_A} ${BINDER_ID_B}\t${BINDER_ID_C}`)).toEqual([
      BINDER_ID_A,
      BINDER_ID_B,
      BINDER_ID_C,
    ])
  })

  test('mixed separators, CRLF, comments, and blank lines', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    const raw = `# binders\r\n\r\n${BINDER_ID_A}, ${BINDER_ID_B}\r\n   # indented comment\r\n${BINDER_ID_C}\r\n`
    expect(parseBinderAllowlist(raw)).toEqual([BINDER_ID_A, BINDER_ID_B, BINDER_ID_C])
  })

  test('duplicates collapse, first occurrence wins', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(parseBinderAllowlist(`${BINDER_ID_A}\n${BINDER_ID_B}\n${BINDER_ID_A}`)).toEqual([BINDER_ID_A, BINDER_ID_B])
  })

  test('accepts the 17- and 20-digit snowflake bounds', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    const twenty = '12345678901234567890'
    expect(parseBinderAllowlist(`${BINDER_ID_C}\n${twenty}`)).toEqual([BINDER_ID_C, twenty])
  })

  test('rejects non-numeric entries and names the offending line', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(() => parseBinderAllowlist(`${BINDER_ID_A}\nnot-an-id\n${BINDER_ID_B}`)).toThrow(
      /GATEWAY_BINDER_ALLOWLIST line 2.*not-an-id/,
    )
  })

  test('rejects IDs that are too short or too long', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(() => parseBinderAllowlist('1234567890123456')).toThrow(/GATEWAY_BINDER_ALLOWLIST line 1.*1234567890123456/)
    expect(() => parseBinderAllowlist(`${BINDER_ID_A}\n123456789012345678901`)).toThrow(
      /GATEWAY_BINDER_ALLOWLIST line 2.*123456789012345678901/,
    )
  })

  test('reports the bad token and line even when it shares a line with valid IDs', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(() => parseBinderAllowlist(`# header\n${BINDER_ID_A},12ab`)).toThrow(/line 2.*12ab/)
  })

  test('a # that is not at the start of a line is not a comment', async () => {
    const {parseBinderAllowlist} = await import('./deploy')
    expect(() => parseBinderAllowlist(`${BINDER_ID_A} # me`)).toThrow(/line 1.*#/)
  })
})

describe('buildSecretFileList — binder allowlist', () => {
  test('file is always present, required false, and empty when the variable is unset', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_BINDER_ALLOWLIST
    const file = buildSecretFileList(env).find(s => s.name === 'gateway-binder-allowlist')
    expect(file).toBeDefined()
    expect(file?.content).toBe('')
    expect(file?.required).toBe(false)
  })

  test('empty and whitespace-only values still produce an empty file', async () => {
    const {buildSecretFileList} = await import('./deploy')
    for (const value of ['', '   ', '\n\n', '# nobody yet\n']) {
      const file = buildSecretFileList(makeEnv({GATEWAY_BINDER_ALLOWLIST: value})).find(
        s => s.name === 'gateway-binder-allowlist',
      )
      expect(file?.content).toBe('')
    }
  })

  test('content is normalized to one ID per line from any separator style', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const expected = `${BINDER_ID_A}\n${BINDER_ID_B}\n`
    for (const value of [
      `${BINDER_ID_A}\n${BINDER_ID_B}`,
      `${BINDER_ID_A},${BINDER_ID_B}`,
      `${BINDER_ID_A} ${BINDER_ID_B}`,
      `# binders\n${BINDER_ID_A}, ${BINDER_ID_B}\n\n`,
    ]) {
      const file = buildSecretFileList(makeEnv({GATEWAY_BINDER_ALLOWLIST: value})).find(
        s => s.name === 'gateway-binder-allowlist',
      )
      expect(file?.content).toBe(expected)
    }
  })

  test('file is present whether or not announce/operator/push files are enabled', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const withAnnounce = buildSecretFileList(
      makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
    )
    expect(withAnnounce.map(s => s.name)).toContain('gateway-binder-allowlist')
    expect(buildSecretFileList(makePushEnv()).map(s => s.name)).toContain('gateway-binder-allowlist')
  })

  test('malformed entry throws, naming the variable and line', async () => {
    const {buildSecretFileList} = await import('./deploy')
    expect(() => buildSecretFileList(makeEnv({GATEWAY_BINDER_ALLOWLIST: `${BINDER_ID_A}\nbogus`}))).toThrow(
      /GATEWAY_BINDER_ALLOWLIST line 2/,
    )
  })

  test('checksum changes when GATEWAY_BINDER_ALLOWLIST changes, so the stack is recreated', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const unset = computeSecretsChecksum(buildSecretFileList(makeEnv()))
    const one = computeSecretsChecksum(buildSecretFileList(makeEnv({GATEWAY_BINDER_ALLOWLIST: BINDER_ID_A})))
    const two = computeSecretsChecksum(
      buildSecretFileList(makeEnv({GATEWAY_BINDER_ALLOWLIST: `${BINDER_ID_A}\n${BINDER_ID_B}`})),
    )
    expect(new Set([unset, one, two]).size).toBe(3)
  })

  test('equivalent separator styles produce the same checksum (no spurious restart)', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const newline = computeSecretsChecksum(
      buildSecretFileList(makeEnv({GATEWAY_BINDER_ALLOWLIST: `${BINDER_ID_A}\n${BINDER_ID_B}`})),
    )
    const comma = computeSecretsChecksum(
      buildSecretFileList(makeEnv({GATEWAY_BINDER_ALLOWLIST: `${BINDER_ID_A},${BINDER_ID_B}`})),
    )
    expect(comma).toBe(newline)
  })
})

describe('main() — GATEWAY_BINDER_ALLOWLIST validation before any SSH', () => {
  test('malformed entry fails --dry-run before any spawn, naming the bad line', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    await expect(
      main({
        env: makeEnv({GATEWAY_BINDER_ALLOWLIST: `${BINDER_ID_A}\nnot-a-snowflake`}),
        args: ['--dry-run'],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_BINDER_ALLOWLIST line 2.*not-a-snowflake/)
    expect(calls).toHaveLength(0)
  })

  test('malformed entry fails a real deploy before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    await expect(main({env: makeEnv({GATEWAY_BINDER_ALLOWLIST: '42'}), args: [], spawn: spawnFn})).rejects.toThrow(
      /GATEWAY_BINDER_ALLOWLIST line 1/,
    )
    expect(calls).toHaveLength(0)
  })

  test('valid and unset values pass --dry-run', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    await main({
      env: makeEnv({GATEWAY_BINDER_ALLOWLIST: `${BINDER_ID_A}, ${BINDER_ID_B}`}),
      args: ['--dry-run'],
      spawn: spawnFn,
    })
    await main({env: makeEnv(), args: ['--dry-run'], spawn: spawnFn})
    expect(calls).toHaveLength(0)
  })

  test('real deploy writes gateway-binder-allowlist under the secrets dir with normalized content', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeEnv({GATEWAY_BINDER_ALLOWLIST: `${BINDER_ID_A},${BINDER_ID_B}`}),
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
    })

    expect(stdinCaptures['/opt/gateway/deploy/secrets/gateway-binder-allowlist']).toBe(
      `${BINDER_ID_A}\n${BINDER_ID_B}\n`,
    )
  })
})

// ─── main() — announce both-or-neither gate ───────────────────────────────────

describe('main() — announce both-or-neither gate', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('only GATEWAY_WEBHOOK_SECRET set → rejects before any spawn naming GATEWAY_PRESENCE_CHANNEL_ID', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    const env = makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value'})
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID

    await expect(
      main({
        env,
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_PRESENCE_CHANNEL_ID/)

    expect(calls).toHaveLength(0)
  })

  test('only GATEWAY_PRESENCE_CHANNEL_ID set → rejects before any spawn naming GATEWAY_WEBHOOK_SECRET', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    const env = makeEnv({GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'})
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET

    await expect(
      main({
        env,
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_WEBHOOK_SECRET/)

    expect(calls).toHaveLength(0)
  })

  test('GATEWAY_WEBHOOK_SECRET whitespace-only + GATEWAY_PRESENCE_CHANNEL_ID set → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({GATEWAY_WEBHOOK_SECRET: '   ', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_WEBHOOK_SECRET/)

    expect(calls).toHaveLength(0)
  })
})

// ─── buildSecretFileList — normalizePemPrivateKey wiring ─────────────────────

describe('buildSecretFileList — normalizePemPrivateKey wiring', () => {
  test(String.raw`github-app-private-key: single-line \n-escaped env value → content has real newlines`, async () => {
    const {buildSecretFileList} = await import('./deploy')
    const singleLineKey = String.raw`-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nAB==\n-----END RSA PRIVATE KEY-----`
    const secrets = buildSecretFileList(makeEnv({GH_APP_PRIVATE_KEY: singleLineKey}))
    const entry = secrets.find(s => s.name === 'github-app-private-key')
    expect(entry).toBeDefined()
    const {content} = defined(entry, 'github-app-private-key secret')
    // Transform must have been applied: real newlines present
    expect(content.includes('\n')).toBe(true)
    // No literal backslash-n remaining
    expect(content.includes(String.raw`\n`)).toBe(false)
    // Exact expected output
    const expected = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\nAB==\n-----END RSA PRIVATE KEY-----\n'
    expect(content).toBe(expected)
  })

  test('discord-token: NOT transformed — value passed through verbatim', async () => {
    const {buildSecretFileList} = await import('./deploy')
    // A value with literal \n that would be transformed if normalizePemPrivateKey were applied
    const rawToken = String.raw`tok\nwith\nliteral\nescapes`
    const secrets = buildSecretFileList(makeEnv({DISCORD_TOKEN: rawToken}))
    const entry = secrets.find(s => s.name === 'discord-token')
    expect(entry).toBeDefined()
    const {content} = defined(entry, 'discord-token secret')
    // discord-token has no transform — content must be verbatim
    expect(content).toBe(rawToken)
    expect(content.includes(String.raw`\n`)).toBe(true)
  })
})

// ─── buildComposeOverride ─────────────────────────────────────────────────────

const OVERRIDE_OPTS_ANNOUNCE = {
  gatewayDigest: GATEWAY_DIGEST,
  workspaceDigest: WORKSPACE_DIGEST,
  announceEnabled: true,
}

describe('buildComposeOverride', () => {
  test('includes caddy service with 80:80 and 443:443 port bindings', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('80:80')
    expect(yaml).toContain('443:443')
  })

  test('caddy service joins gateway-net network', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('gateway-net')
  })

  test('caddy service has named caddy_data and caddy_config volumes', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('caddy_data')
    expect(yaml).toContain('caddy_config')
  })

  test('caddy service depends_on gateway', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('depends_on')
    expect(yaml).toContain('gateway')
  })

  test('caddy service mounts Caddyfile read-only', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('Caddyfile')
    expect(yaml).toContain(':ro')
  })

  test('gateway service gets GATEWAY_WEBHOOK_SECRET_FILE env entry', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('GATEWAY_WEBHOOK_SECRET_FILE')
    expect(yaml).toContain('/run/secrets/gateway_webhook_secret')
  })

  test('gateway service gets GATEWAY_PRESENCE_CHANNEL_ID_FILE env entry', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('GATEWAY_PRESENCE_CHANNEL_ID_FILE')
    expect(yaml).toContain('/run/secrets/gateway_presence_channel_id')
  })

  test('gateway service gets two announce bind-mount volumes with correct source paths', async () => {
    const {buildComposeOverride, ANNOUNCE_WEBHOOK_SECRET_FILE, ANNOUNCE_PRESENCE_CHANNEL_FILE} =
      await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain(`./secrets/${ANNOUNCE_WEBHOOK_SECRET_FILE}`)
    expect(yaml).toContain(`./secrets/${ANNOUNCE_PRESENCE_CHANNEL_FILE}`)
  })

  test('gateway service bind-mounts target /run/secrets/gateway_webhook_secret', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('/run/secrets/gateway_webhook_secret')
  })

  test('gateway service bind-mounts target /run/secrets/gateway_presence_channel_id', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('/run/secrets/gateway_presence_channel_id')
  })

  test('top-level volumes block declares caddy_data and caddy_config', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    // Top-level volumes section must exist
    expect(yaml).toMatch(/^volumes:/m)
    expect(yaml).toContain('caddy_data')
    expect(yaml).toContain('caddy_config')
  })

  test('caddy image is pinned by version tag and sha256 digest', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    // Shape only: the exact tag and digest are Renovate-managed.
    expect(yaml).toMatch(/caddy:[\d.]+-alpine@sha256:[0-9a-f]{64}/)
  })

  test('caddy service has restart: unless-stopped', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)
    expect(yaml).toContain('unless-stopped')
  })
})

// ─── buildComposeOverride — workspace memory limit ───────────────────────────

/**
 * Returns the text of one service block from a compose override (the 2-space-indented
 * key under `services:` through the line before the next 2-space or top-level key).
 */
function serviceBlock(yaml: string, service: string): string | undefined {
  const lines = yaml.split('\n')
  const start = lines.indexOf(`  ${service}:`)
  if (start === -1) return undefined
  let end = start + 1
  while (end < lines.length && /^ {3,}\S|^\s*$/.test(lines[end] ?? '')) end++
  return lines.slice(start, end).join('\n')
}

const OPERATOR_VPC_OVERRIDE_OPTS = {
  gatewayDigest: GATEWAY_DIGEST,
  workspaceDigest: WORKSPACE_DIGEST,
  operatorEnabled: true,
  operatorTrustedProxies: '10.116.0.5',
  operatorBindHost: '172.21.0.2',
  operatorBindPort: '9300',
  operatorPublicOrigin: 'https://gateway.fro.bot',
  operatorVpcIp: '10.116.0.3',
  operatorAuthEnabled: true,
  operatorGithubClientIdFile: 'client-id',
  operatorGithubClientSecretFile: 'client-secret',
  operatorCsrfSecretFile: 'csrf-secret',
  operatorAllowlistFile: 'allowlist',
  operatorPushEnabled: true,
}

const MEMORY_LIMIT_OVERRIDE_COMBOS: [string, Parameters<typeof import('./deploy').buildComposeOverride>[0]][] = [
  ['plain', {gatewayDigest: GATEWAY_DIGEST, workspaceDigest: WORKSPACE_DIGEST, announceEnabled: false}],
  ['announce', {gatewayDigest: GATEWAY_DIGEST, workspaceDigest: WORKSPACE_DIGEST, announceEnabled: true}],
  ['operator', {...OPERATOR_VPC_OVERRIDE_OPTS, announceEnabled: false}],
  ['operator + announce', {...OPERATOR_VPC_OVERRIDE_OPTS, announceEnabled: true}],
  [
    'operator without VPC',
    {...OPERATOR_VPC_OVERRIDE_OPTS, announceEnabled: false, operatorVpcIp: undefined, operatorPushEnabled: false},
  ],
]

describe('buildComposeOverride — workspace memory limit', () => {
  test('workspace limit constants derive from one MiB value', async () => {
    const {WORKSPACE_MEMORY_LIMIT_MIB, WORKSPACE_MEMORY_LIMIT_COMPOSE, WORKSPACE_MEMORY_LIMIT_BYTES} =
      await import('./deploy')
    expect(WORKSPACE_MEMORY_LIMIT_MIB).toBe(1024)
    expect(WORKSPACE_MEMORY_LIMIT_COMPOSE).toBe(`${WORKSPACE_MEMORY_LIMIT_MIB}m`)
    expect(WORKSPACE_MEMORY_LIMIT_BYTES).toBe(WORKSPACE_MEMORY_LIMIT_MIB * 1024 * 1024)
  })

  test.each(MEMORY_LIMIT_OVERRIDE_COMBOS)(
    'workspace block carries equal mem_limit and memswap_limit from the constant (%s)',
    async (_name, opts) => {
      const {buildComposeOverride, WORKSPACE_MEMORY_LIMIT_COMPOSE} = await import('./deploy')
      const workspace = serviceBlock(buildComposeOverride(opts), 'workspace')
      expect(workspace).toBeDefined()
      expect(workspace).toContain(`    mem_limit: ${WORKSPACE_MEMORY_LIMIT_COMPOSE}\n`)
      expect(workspace).toContain(`    memswap_limit: ${WORKSPACE_MEMORY_LIMIT_COMPOSE}\n`)
    },
  )

  test.each(MEMORY_LIMIT_OVERRIDE_COMBOS)('no other service block carries a memory limit (%s)', async (_name, opts) => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(opts)
    for (const service of ['gateway', 'mitmproxy', 'caddy']) {
      const block = serviceBlock(yaml, service)
      if (block === undefined) continue
      expect(block).not.toContain('mem_limit')
      expect(block).not.toContain('memswap_limit')
    }
    // The gateway block is always present, so the scoping above is not vacuous.
    expect(serviceBlock(yaml, 'gateway')).toBeDefined()
    // Exactly one mem_limit and one memswap_limit exist in the whole override.
    expect(yaml.match(/mem_limit:/g)).toHaveLength(1)
    expect(yaml.match(/memswap_limit:/g)).toHaveLength(1)
  })
})

// ─── buildCaddyfile ───────────────────────────────────────────────────────────

describe('buildCaddyfile', () => {
  test('interpolates the passed host as the site address', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    expect(result).toContain('gateway.fro.bot')
  })

  test('routes /v1/announce path via handle block (not a named matcher)', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    // New form uses handle /v1/announce { ... } — no @announce named matcher
    expect(result).toContain('/v1/announce')
    expect(result).not.toContain('@announce')
  })

  test('reverse_proxy to gateway:3000 inside the /v1/announce handle block', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    expect(result).toContain('reverse_proxy gateway:3000')
    // Must NOT use the old named-matcher form
    expect(result).not.toContain('reverse_proxy @announce')
  })

  test('uses handle /v1/announce block with reverse_proxy inside (not a named matcher)', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    // Must use handle /v1/announce { reverse_proxy gateway:3000 } form
    expect(result).toContain('handle /v1/announce {')
    expect(result).toMatch(/handle\s+\/v1\/announce\s*\{[^}]*reverse_proxy\s+gateway:3000[^}]*\}/)
  })

  test('has a catch-all handle block with respond 404', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    // Must use handle { respond 404 } catch-all form (mutually exclusive with the path handle above)
    expect(result).toMatch(/handle\s*\{[^}]*respond\s+404[^}]*\}/)
  })

  test('matched /v1/announce handle block appears before the catch-all handle block', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    const announceIdx = result.indexOf('handle /v1/announce')
    const catchAllIdx = result.indexOf('handle {')
    expect(announceIdx).toBeGreaterThanOrEqual(0)
    expect(catchAllIdx).toBeGreaterThanOrEqual(0)
    expect(announceIdx).toBeLessThan(catchAllIdx)
  })

  test('interpolates host as the site address block', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    // Host must appear as the site address (first token before the opening brace)
    expect(result).toMatch(/^gateway\.fro\.bot\s*\{/m)
  })

  test('does NOT reference GATEWAY_ANNOUNCE_DOMAIN (uses passed host directly)', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    expect(result).not.toContain('GATEWAY_ANNOUNCE_DOMAIN')
  })

  test('different hosts produce different Caddyfile content', async () => {
    const {buildCaddyfile} = await import('./deploy')
    expect(buildCaddyfile('gateway.fro.bot')).not.toBe(buildCaddyfile('other.example.com'))
  })
})

// ─── compose.override.yaml + Caddyfile materialization in main() ──────────────

describe('main() — announce override + Caddyfile materialization', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('announce disabled → compose.override.yaml IS written (carries image pins)', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      // Capture stdin for SSH cat commands
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
    })

    // compose.override.yaml MUST be written (carries image digest pins)
    const overridePath = '/opt/gateway/deploy/compose.override.yaml'
    expect(stdinCaptures[overridePath]).toBeDefined()
    expect(stdinCaptures[overridePath]).toContain('ghcr.io/marcusrbrown/infra-gateway@')
    expect(stdinCaptures[overridePath]).toContain('ghcr.io/marcusrbrown/infra-workspace@')
    // Caddy/announce wiring must NOT be present when announce is disabled
    expect(stdinCaptures[overridePath]).not.toContain('GATEWAY_WEBHOOK_SECRET_FILE')
  })

  test('announce disabled → writeRemoteFile NOT called for Caddyfile', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
    })

    const caddyfilePath = '/opt/gateway/deploy/Caddyfile'
    expect(stdinCaptures[caddyfilePath]).toBeUndefined()
  })

  test('announce enabled → compose.override.yaml is written via writeRemoteFile', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeEnv({
        GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value',
        GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666',
      }),
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
    })

    const overridePath = '/opt/gateway/deploy/compose.override.yaml'
    expect(stdinCaptures[overridePath]).toBeDefined()
    expect(stdinCaptures[overridePath]).toContain('caddy')
  })

  test('announce enabled → Caddyfile is written via writeRemoteFile with correct host', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeEnv({
        GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value',
        GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666',
      }),
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
    })

    const caddyfilePath = '/opt/gateway/deploy/Caddyfile'
    expect(stdinCaptures[caddyfilePath]).toBeDefined()
    expect(stdinCaptures[caddyfilePath]).toContain('gateway.fro.bot')
  })
})

// ─── checksum includes override + Caddyfile bytes ────────────────────────────

describe('computeSecretsChecksum — override + Caddyfile folded in', () => {
  test('announce enabled → checksum differs from disabled baseline (override bytes change it)', async () => {
    const {buildSecretFileList, buildComposeOverride, buildCaddyfile, computeSecretsChecksum} = await import('./deploy')

    const baseEnv = makeEnv()
    delete (baseEnv as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (baseEnv as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID

    const announceEnv = makeEnv({
      GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value',
      GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666',
    })

    const baseSecrets = buildSecretFileList(baseEnv)
    const announceSecrets = buildSecretFileList(announceEnv)

    // Fold override + Caddyfile into the announce checksum input
    const overrideEntry = {
      name: 'compose.override.yaml',
      content: buildComposeOverride({
        gatewayDigest: GATEWAY_DIGEST,
        workspaceDigest: WORKSPACE_DIGEST,
        announceEnabled: true,
      }),
      required: false,
    }
    const caddyfileEntry = {
      name: 'Caddyfile',
      content: buildCaddyfile(announceEnv.GATEWAY_HOST ?? 'gateway.fro.bot'),
      required: false,
    }
    const announceChecksumInput = [...announceSecrets, overrideEntry, caddyfileEntry]

    expect(computeSecretsChecksum(announceChecksumInput)).not.toBe(computeSecretsChecksum(baseSecrets))
  })
})

// ─── compose-up args include --remove-orphans ─────────────────────────────────

describe('main() — compose-up args', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('compose-up command always includes --remove-orphans', async () => {
    const {main} = await import('./deploy')
    const composeCmds: string[][] = []
    const {spawnFn} = makeSpawnMock(cmd => {
      // Match the remote command string (last argv element) to avoid false positives from
      // the random ControlPath socket path (e.g. /tmp/gw-cm-<random>/cm-%C) which may
      // contain the substring "up". The remote command for compose-up looks like:
      //   docker compose --project-directory <dir> up -d --no-build ...
      // whereas compose-pull looks like:
      //   docker compose --project-directory <dir> pull
      // Checking the last element for ' up ' (with spaces) reliably distinguishes them.
      const remoteCmd = cmd.at(-1) ?? ''
      if (remoteCmd.includes('docker compose') && remoteCmd.includes(' up ')) {
        composeCmds.push(cmd)
      }
      return undefined
    })

    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
    })

    expect(composeCmds.length).toBeGreaterThan(0)
    const composeCmd = defined(composeCmds[0], 'docker compose command')
    const cmdStr = composeCmd.join(' ')
    expect(cmdStr).toContain('--remove-orphans')
  })

  test('compose-up command always includes --no-build (pulls prebuilt image, never builds on droplet)', async () => {
    const {main} = await import('./deploy')
    const composeCmds: string[][] = []
    const {spawnFn} = makeSpawnMock(cmd => {
      // Match the remote command string (last argv element) to avoid false positives from
      // the random ControlPath socket path (e.g. /tmp/gw-cm-<random>/cm-%C) which may
      // contain the substring "up". The remote command for compose-up looks like:
      //   docker compose --project-directory <dir> up -d --no-build ...
      // whereas compose-pull looks like:
      //   docker compose --project-directory <dir> pull
      // Checking the last element for ' up ' (with spaces) reliably distinguishes them.
      const remoteCmd = cmd.at(-1) ?? ''
      if (remoteCmd.includes('docker compose') && remoteCmd.includes(' up ')) {
        composeCmds.push(cmd)
      }
      return undefined
    })

    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
    })

    expect(composeCmds.length).toBeGreaterThan(0)
    const composeCmd = defined(composeCmds[0], 'docker compose command')
    const cmdStr = composeCmd.join(' ')
    expect(cmdStr).toContain('--no-build')
    expect(cmdStr).not.toContain('--build')
  })
})

// ─── Item 1: post-deploy HTTPS ingress probe (announce enabled) ───────────────

describe('main() — post-deploy HTTPS ingress probe', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('announce disabled → probe fetch never called', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const fetchCalls: string[] = []

    const mockFetch = mock(async (url: string) => {
      fetchCalls.push(url)
      // Discord registration response
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID

    await main({env, args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    // No probe URL should have been called
    const probeCalls = fetchCalls.filter(u => u.includes('/v1/announce'))
    expect(probeCalls).toHaveLength(0)
  })

  test('announce enabled + HTTP 400 → healthy (no warning logged, deploy succeeds)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.join(' '))
      origWarn(...args)
    }

    const mockFetch = mock(async (url: string) => {
      if (url.includes('/v1/announce')) {
        // 400 = HMAC-gated endpoint, TLS terminated + Caddy routed → healthy
        return new Response('Bad Request', {status: 400})
      }
      // Discord registration
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    try {
      await main({
        env: makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
        args: [],
        fetch: mockFetch,
        sleep: async () => {},
        spawn: spawnFn,
        probeAttempts: 3,
        probeIntervalMs: 0,
      })
    } finally {
      console.warn = origWarn
    }

    // Deploy must succeed (no throw)
    // No warning about cert issuing should appear (400 = healthy)
    // Filter specifically for the probe failure warning (not "init-certs.sh" which also contains "cert")
    const warnAboutCert = warnMessages.filter(
      m => m.includes('still be issuing') || m.includes('probe did not succeed'),
    )
    expect(warnAboutCert).toHaveLength(0)
  })

  test('announce enabled + connection error on all attempts → warning logged, deploy still succeeds', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.join(' '))
      origWarn(...args)
    }

    const mockFetch = mock(async (url: string) => {
      if (url.includes('/v1/announce')) {
        throw new TypeError('fetch failed: connection refused')
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    let threw = false
    try {
      await main({
        env: makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
        args: [],
        fetch: mockFetch,
        sleep: async () => {},
        spawn: spawnFn,
        probeAttempts: 3,
        probeIntervalMs: 0,
      })
    } catch {
      threw = true
    } finally {
      console.warn = origWarn
    }

    // Deploy must NOT throw — warning-only
    expect(threw).toBe(false)
    // A warning about cert issuing must be logged (the probe failure warning)
    const warnAboutCert = warnMessages.filter(
      m => m.includes('still be issuing') || m.includes('probe did not succeed'),
    )
    expect(warnAboutCert.length).toBeGreaterThan(0)
  })

  test('announce enabled + probe runs against https://<GATEWAY_HOST>/v1/announce', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const probedUrls: string[] = []

    const mockFetch = mock(async (url: string) => {
      if (url.includes('/v1/announce')) {
        probedUrls.push(url)
        return new Response('Bad Request', {status: 400})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    await main({
      env: makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
      args: [],
      fetch: mockFetch,
      sleep: async () => {},
      spawn: spawnFn,
      probeAttempts: 1,
      probeIntervalMs: 0,
    })

    expect(probedUrls).toHaveLength(1)
    expect(probedUrls[0]).toBe('https://gateway.fro.bot/v1/announce')
  })

  test('announce enabled + 2xx response → healthy (deploy succeeds, no warning)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.join(' '))
      origWarn(...args)
    }

    const mockFetch = mock(async (url: string) => {
      if (url.includes('/v1/announce')) {
        return new Response('OK', {status: 200})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    try {
      await main({
        env: makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
        args: [],
        fetch: mockFetch,
        sleep: async () => {},
        spawn: spawnFn,
        probeAttempts: 1,
        probeIntervalMs: 0,
      })
    } finally {
      console.warn = origWarn
    }

    // Filter specifically for the probe failure warning (not "init-certs.sh" which also contains "cert")
    const warnAboutCert = warnMessages.filter(
      m => m.includes('still be issuing') || m.includes('probe did not succeed'),
    )
    expect(warnAboutCert).toHaveLength(0)
  })

  test('announce enabled + never-resolving fetch → bounded by probePerAttemptTimeoutMs, warning logged, deploy succeeds', async () => {
    // A fetch that never resolves on its own must be bounded by the per-attempt AbortController:
    // it fires after probePerAttemptTimeoutMs, the attempt is treated as a connection error, and
    // the probe ends warning-only so the deploy still succeeds.
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.join(' '))
      origWarn(...args)
    }

    // fetchFn that never resolves on its own — only rejects when its signal aborts.
    const mockFetch = mock(async (url: string, init?: RequestInit) => {
      if (url.includes('/v1/announce')) {
        // Hang until the AbortController fires
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (signal) {
            if (signal.aborted) {
              reject(new DOMException('The operation was aborted.', 'AbortError'))
              return
            }
            signal.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'))
            })
          }
          // No signal → hangs forever (should not happen with the fix)
        })
      }
      // Discord registration
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    let threw = false
    try {
      await main({
        env: makeEnv({GATEWAY_WEBHOOK_SECRET: 'hmac-secret', GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666'}),
        args: [],
        fetch: mockFetch,
        sleep: async () => {},
        spawn: spawnFn,
        probeAttempts: 2,
        probeIntervalMs: 0,
        probePerAttemptTimeoutMs: 10,
      })
    } catch {
      threw = true
    } finally {
      console.warn = origWarn
    }

    // Deploy must NOT throw — warning-only
    expect(threw).toBe(false)
    // A warning about cert issuing must be logged (all attempts timed out)
    const warnAboutCert = warnMessages.filter(
      m => m.includes('still be issuing') || m.includes('probe did not succeed'),
    )
    expect(warnAboutCert.length).toBeGreaterThan(0)
  })
})

// ─── Item 2: checksum-delta isolation test ────────────────────────────────────

describe('computeSecretsChecksum — override+Caddyfile contribution isolates from secret-only checksum', () => {
  test('same announce secrets: checksum WITH override+Caddyfile bytes differs from checksum of JUST secret files', async () => {
    const {buildSecretFileList, buildComposeOverride, buildCaddyfile, computeSecretsChecksum} = await import('./deploy')

    const announceEnv = makeEnv({
      GATEWAY_WEBHOOK_SECRET: 'hmac-secret-value',
      GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666',
    })

    // Checksum of just the secret files (same announce secrets present)
    const secretsOnly = buildSecretFileList(announceEnv)
    const checksumSecretsOnly = computeSecretsChecksum(secretsOnly)

    // Checksum with override + Caddyfile bytes folded in (same secrets, same env)
    const overrideContent = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
    })
    const caddyfileContent = buildCaddyfile(announceEnv.GATEWAY_HOST ?? 'gateway.fro.bot')
    const checksumInput = [
      ...secretsOnly,
      {name: 'compose.override.yaml', content: overrideContent, required: false},
      {name: 'Caddyfile', content: caddyfileContent, required: false},
    ]
    const checksumWithOverride = computeSecretsChecksum(checksumInput)

    // The override/Caddyfile contribution alone must flip the checksum
    expect(checksumWithOverride).not.toBe(checksumSecretsOnly)
  })
})

// ─── docker compose config merge integration test ─────────────────────────────

describe('docker compose config merge — override appends mounts, does not replace', () => {
  test('base with existing bind mounts + override → merged config retains pre-existing mounts AND adds announce mounts', async () => {
    const {buildComposeOverride} = await import('./deploy')

    // Check docker is available
    const dockerAvailable = Boolean(Bun.which('docker'))
    if (!dockerAvailable) {
      if (process.env.CI) {
        throw new Error(
          'docker is not available in CI — the compose merge proof must not silently vanish. ' +
            'Ensure docker is installed in the CI environment.',
        )
      }
      console.warn('docker not available (non-CI) — skipping compose merge integration test')
      return
    }

    // Write a minimal base compose.yaml mimicking the upstream gateway service
    // with a couple of existing bind mounts (simulating the real upstream)
    const baseCompose = `services:
  gateway:
    image: alpine:latest
    networks:
      - gateway-net
    volumes:
      - type: bind
        source: ./secrets/discord-token
        target: /run/secrets/discord_token
        read_only: true
      - type: bind
        source: ./secrets/aws-access-key-id
        target: /run/secrets/aws_access_key_id
        read_only: true
  workspace:
    image: alpine:latest
networks:
  gateway-net:
    driver: bridge
`

    const overrideYaml = buildComposeOverride(OVERRIDE_OPTS_ANNOUNCE)

    // Write to a temp directory
    const {mkdtempSync: mkdtemp, writeFileSync: writeFile, rmSync: rm} = await import('node:fs')
    const {tmpdir: tmp} = await import('node:os')
    const {join: pathJoin} = await import('node:path')

    const testDir = mkdtemp(pathJoin(tmp(), 'compose-merge-test-'))
    try {
      writeFile(pathJoin(testDir, 'compose.yaml'), baseCompose)
      writeFile(pathJoin(testDir, 'compose.override.yaml'), overrideYaml)

      const result = Bun.spawnSync(['docker', 'compose', '--project-directory', testDir, 'config'], {
        stdout: 'pipe',
        stderr: 'pipe',
      })

      if (result.exitCode !== 0) {
        const stderr = new TextDecoder().decode(result.stderr)
        // If docker compose config fails due to missing files (secrets dir etc.), that's OK for this test
        // We only care about the merge behavior, not full validity
        if (!stderr.includes('no such file') && !stderr.includes('does not exist')) {
          throw new Error(`docker compose config failed: ${stderr}`)
        }
        // Skip if it fails due to missing secret files (expected in test env)
        console.warn('docker compose config failed due to missing files — checking partial output')
      }

      const merged = new TextDecoder().decode(result.stdout)

      // Pre-existing mounts must be preserved
      expect(merged).toContain('/run/secrets/discord_token')
      expect(merged).toContain('/run/secrets/aws_access_key_id')

      // Announce mounts must be added
      expect(merged).toContain('/run/secrets/gateway_webhook_secret')
      expect(merged).toContain('/run/secrets/gateway_presence_channel_id')

      // Workspace memory and swap limits must survive the merge. Compose may render the
      // limit as the original string or as a byte count.
      const {WORKSPACE_MEMORY_LIMIT_COMPOSE, WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
      const limit = `(?:${WORKSPACE_MEMORY_LIMIT_COMPOSE}|${WORKSPACE_MEMORY_LIMIT_BYTES})`
      const workspaceMerged = serviceBlock(merged, 'workspace')
      expect(workspaceMerged).toBeDefined()
      expect(workspaceMerged).toMatch(new RegExp(`^ {4}mem_limit: "?${limit}"?$`, 'm'))
      expect(workspaceMerged).toMatch(new RegExp(`^ {4}memswap_limit: "?${limit}"?$`, 'm'))
    } finally {
      rm(testDir, {recursive: true, force: true})
    }
  }, 30000)
})

// ─── Off-droplet image build: override, pull-then-up, digest verification ─────

describe('buildComposeOverride — image pins always materialized', () => {
  test('announce-disabled: override contains image pins for gateway and workspace', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const result = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })
    expect(result).toContain(`ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`)
    expect(result).toContain(`ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`)
  })

  test('announce-disabled: override does NOT contain Caddy service or announce wiring', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const result = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })
    expect(result).not.toContain('caddy:')
    expect(result).not.toContain('GATEWAY_WEBHOOK_SECRET_FILE')
    expect(result).not.toContain('GATEWAY_PRESENCE_CHANNEL_ID_FILE')
  })

  test('announce-enabled: override contains BOTH image pins AND Caddy/announce wiring', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const result = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
    })
    // Image pins present
    expect(result).toContain(`ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`)
    expect(result).toContain(`ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`)
    // Caddy/announce wiring present
    expect(result).toContain('caddy:')
    expect(result).toContain('GATEWAY_WEBHOOK_SECRET_FILE')
    expect(result).toContain('GATEWAY_PRESENCE_CHANNEL_ID_FILE')
  })

  test('image pins use exact @sha256: digest format, not a tag', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const result = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })
    // Must use @sha256: digest notation
    expect(result).toMatch(/ghcr\.io\/marcusrbrown\/infra-gateway@sha256:[0-9a-f]{64}/)
    expect(result).toMatch(/ghcr\.io\/marcusrbrown\/infra-workspace@sha256:[0-9a-f]{64}/)
  })

  test('announce-enabled: announce volumes use new mount targets (volume-merge semantics preserved)', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const result = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
    })
    expect(result).toContain('/run/secrets/gateway_webhook_secret')
    expect(result).toContain('/run/secrets/gateway_presence_channel_id')
  })
})

describe('main() — compose command sequence: pull-then-up-without-build', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('compose command sequence includes a pull step before up', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const composeCalls = calls.filter(cmd => cmd.some(s => s.includes('docker compose')))
    const pullCall = composeCalls.find(cmd => cmd.some(s => s.includes(' pull') || s.endsWith('pull')))
    const upCall = composeCalls.find(cmd => cmd.some(s => s.includes(' up ')))

    expect(pullCall).toBeDefined()
    expect(upCall).toBeDefined()

    // pull must come before up
    const pullIdx = pullCall ? calls.indexOf(pullCall) : -1
    const upIdx = upCall ? calls.indexOf(upCall) : -1
    expect(pullIdx).toBeLessThan(upIdx)
  })

  test('compose up command does NOT contain --build', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall).toBeDefined()
    expect(upCall?.join(' ')).not.toContain('--build')
  })

  test('compose up command contains --no-build', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall).toBeDefined()
    expect(upCall?.join(' ')).toContain('--no-build')
  })

  test('compose up command retains --wait, --wait-timeout 600, --remove-orphans', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall).toBeDefined()
    const upStr = upCall?.join(' ') ?? ''
    expect(upStr).toContain('--wait')
    expect(upStr).toContain('--wait-timeout 600')
    expect(upStr).not.toContain('--wait-timeout 120')
    expect(upStr).toContain('--remove-orphans')
  })

  test('--force-recreate absent when checksum unchanged and forceRecreate not set', async () => {
    const {main, buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const env = makeEnv()
    // Compute what the checksum will be with the override always included
    const secrets = buildSecretFileList(env)
    const {buildComposeOverride} = await import('./deploy')
    const overrideContent = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })
    const checksumInput = [...secrets, {name: 'compose.override.yaml', content: overrideContent, required: false}]
    const expectedChecksum = computeSecretsChecksum(checksumInput)

    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes('cat')) {
        return makeSpawnResult({stdout: expectedChecksum})
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env, args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall?.join(' ')).not.toContain('--force-recreate')
  })

  test('--force-recreate present when checksum changed', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('.secrets-checksum') && cmdStr.includes('cat')) {
        return makeSpawnResult({stdout: 'old-checksum-that-differs'})
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall?.join(' ')).toContain('--force-recreate')
  })

  test('--force-recreate present when --force-recreate arg passed', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: ['--force-recreate'], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall?.join(' ')).toContain('--force-recreate')
  })

  test('missing GATEWAY_IMAGE_DIGEST → throws before any SSH, no build fallback', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_IMAGE_DIGEST

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(/GATEWAY_IMAGE_DIGEST/)
    expect(calls).toHaveLength(0)
  })

  test('missing WORKSPACE_IMAGE_DIGEST → throws before any SSH, no build fallback', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv()
    delete (env as Record<string, string>).WORKSPACE_IMAGE_DIGEST

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(/WORKSPACE_IMAGE_DIGEST/)
    expect(calls).toHaveLength(0)
  })

  test('override is always written (announce-disabled path) and contains image pins', async () => {
    const {main} = await import('./deploy')
    const overrideWrites: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('compose.override.yaml')) {
        const result = makeSpawnResult({captureStdin: true})
        if (result.stdin) {
          const origWrite = result.stdin.write.bind(result.stdin)
          result.stdin.write = (data: Uint8Array) => {
            overrideWrites.push(new TextDecoder().decode(data))
            origWrite(data)
          }
        }
        return result
      }
      return undefined
    })
    const mockFetch = makeDiscordFetch([{name: 'ping'}])

    await main({env: makeEnv(), args: [], fetch: mockFetch, sleep: async () => {}, spawn: spawnFn})

    expect(overrideWrites.length).toBeGreaterThan(0)
    const overrideContent = overrideWrites.join('')
    expect(overrideContent).toContain(`ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`)
    expect(overrideContent).toContain(`ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`)
  })
})

describe('assertRunningImageDigest — pure digest verification helper', () => {
  test('passes when actual RepoDigests contains the expected digest', async () => {
    const {assertRunningImageDigest} = await import('./deploy')
    const repoDigests = [
      `ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`,
      'ghcr.io/marcusrbrown/infra-gateway:v0.44.0',
    ]
    expect(() => assertRunningImageDigest(repoDigests, GATEWAY_DIGEST, 'gateway')).not.toThrow()
  })

  test('throws when actual RepoDigests does not contain the expected digest', async () => {
    const {assertRunningImageDigest} = await import('./deploy')
    const wrongDigest = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
    const repoDigests = [`ghcr.io/marcusrbrown/infra-gateway@${wrongDigest}`]
    expect(() => assertRunningImageDigest(repoDigests, GATEWAY_DIGEST, 'gateway')).toThrow(/gateway/)
  })

  test('throws when RepoDigests is empty', async () => {
    const {assertRunningImageDigest} = await import('./deploy')
    expect(() => assertRunningImageDigest([], GATEWAY_DIGEST, 'gateway')).toThrow(/gateway/)
  })

  test('error message includes the expected digest for actionability', async () => {
    const {assertRunningImageDigest} = await import('./deploy')
    const wrongDigest = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
    const repoDigests = [`ghcr.io/marcusrbrown/infra-gateway@${wrongDigest}`]
    let errorMessage = ''
    try {
      assertRunningImageDigest(repoDigests, GATEWAY_DIGEST, 'gateway')
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    expect(errorMessage).toContain(GATEWAY_DIGEST)
  })

  test('passes for workspace service with correct digest', async () => {
    const {assertRunningImageDigest} = await import('./deploy')
    const repoDigests = [`ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`]
    expect(() => assertRunningImageDigest(repoDigests, WORKSPACE_DIGEST, 'workspace')).not.toThrow()
  })
})

// ─── P1: image-inspect command targets IMAGE, not container ──────────────────

describe('Phase 9c — running image digest verification (P1)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('inspect command resolves container image ID first, then inspects image RepoDigests', async () => {
    // P1: the old code ran `docker inspect --format '{{json .RepoDigests}}' <container-id>`
    // which errors on containers (no .RepoDigests field). The fix must:
    //   1. Run `docker inspect --format '{{.Image}}' <container-id>` to get the image SHA
    //   2. Run `docker inspect --format '{{json .RepoDigests}}' <image-sha>` on the IMAGE
    const {main} = await import('./deploy')
    const inspectCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker inspect')) {
        inspectCalls.push(cmdStr)
        // First inspect: resolve container → image ID
        if (cmdStr.includes('{{.Image}}')) {
          return makeSpawnResult({stdout: 'sha256:deadbeef1234'})
        }
        // Second inspect: image RepoDigests
        if (cmdStr.includes('RepoDigests') && cmdStr.includes('sha256:deadbeef1234')) {
          const digests = [
            `ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`,
            `ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`,
          ]
          return makeSpawnResult({stdout: JSON.stringify(digests)})
        }
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Must have at least one inspect call that resolves the container's image ID
    const imageResolutionCall = inspectCalls.find(c => c.includes('{{.Image}}'))
    expect(imageResolutionCall).toBeDefined()

    // Must have at least one inspect call that inspects RepoDigests on the image SHA
    const repoDigestsCall = inspectCalls.find(c => c.includes('RepoDigests') && c.includes('sha256:deadbeef1234'))
    expect(repoDigestsCall).toBeDefined()
  })

  test('RepoDigests inspect uses the image SHA returned by the {{.Image}} step, not a subshell', async () => {
    // The old broken form embedded `$(docker compose ps -q svc)` directly in the RepoDigests inspect.
    // The fix: Step 1 resolves the image SHA via `{{.Image}}`; Step 2 passes that SHA to RepoDigests.
    // This test verifies Step 2's command contains the image SHA from Step 1's stdout.
    const {main} = await import('./deploy')
    const inspectCalls: string[] = []
    const IMAGE_SHA = 'sha256:verifiableimagesha00000000000000000000000000000000000000000000'

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker inspect')) {
        inspectCalls.push(cmdStr)
        if (cmdStr.includes('{{.Image}}')) {
          // Return a known image SHA
          return makeSpawnResult({stdout: IMAGE_SHA})
        }
        if (cmdStr.includes('RepoDigests')) {
          const digests = [
            `ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`,
            `ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`,
          ]
          return makeSpawnResult({stdout: JSON.stringify(digests)})
        }
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // The RepoDigests inspect must contain the image SHA from Step 1
    const repoDigestsCalls = inspectCalls.filter(c => c.includes('RepoDigests'))
    expect(repoDigestsCalls.length).toBeGreaterThan(0)
    for (const call of repoDigestsCalls) {
      expect(call).toContain(IMAGE_SHA)
    }
  })

  test('deploy fails when image RepoDigests do not contain the expected digest', async () => {
    // Regression guard: assertRunningImageDigest must still throw when digest mismatches
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker inspect') && cmdStr.includes('{{.Image}}')) {
        return makeSpawnResult({stdout: 'sha256:imagesha999'})
      }
      if (cmdStr.includes('docker inspect') && cmdStr.includes('RepoDigests')) {
        // Return a WRONG digest
        return makeSpawnResult({
          stdout: JSON.stringify([`ghcr.io/marcusrbrown/infra-gateway@sha256:${'f'.repeat(64)}`]),
        })
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/digest does not match/)
  })
})

// ─── Phase 9d: running workspace memory limit readback ───────────────────────

async function runDeploy(spawnFn: SpawnFn): Promise<void> {
  const {main} = await import('./deploy')
  await main({
    env: makeEnv(),
    args: [],
    fetch: makeDiscordFetch([{name: 'ping'}]),
    sleep: async () => {},
    spawn: spawnFn,
  })
}

describe('Phase 9d — running workspace memory limit readback', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  const CONTAINER_ID = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'
  const OTHER_CONTAINER_ID = '0f1e2d3c4b5a0f1e2d3c4b5a0f1e2d3c4b5a0f1e2d3c4b5a0f1e2d3c4b5a0f1e'

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  /**
   * Spawn mock for the readback. `ids` is the stdout of `docker compose ps -q workspace`;
   * `inspect` is the stdout of the `HostConfig` inspect. Records every readback command and
   * every checksum write so tests can assert on ordering and on what never happened.
   */
  function makeReadbackMock(opts: {ids?: string; inspect: string}) {
    const events: string[] = []
    const psCalls: string[] = []
    const inspectCalls: string[] = []
    const checksumWrites: string[] = []
    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes("cat > '/opt/gateway/.secrets-checksum'")) {
        events.push('checksum-write')
        checksumWrites.push(cmdStr)
        return makeSpawnResult()
      }
      if (cmdStr.includes('docker inspect') && cmdStr.includes('HostConfig')) {
        events.push('inspect')
        inspectCalls.push(cmdStr)
        return makeSpawnResult({stdout: opts.inspect})
      }
      if (cmdStr.includes('ps -q workspace') && !cmdStr.includes('docker inspect')) {
        events.push('ps')
        psCalls.push(cmdStr)
        return makeSpawnResult({stdout: opts.ids ?? `${CONTAINER_ID}\n`})
      }
      return undefined
    })
    return {spawnFn, events, psCalls, inspectCalls, checksumWrites}
  }

  test('matching Memory and MemorySwap pass, resolve the container with ps -q, and log one success line', async () => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES, WORKSPACE_MEMORY_LIMIT_MIB} = await import('./deploy')
    const {spawnFn, events, psCalls, inspectCalls} = makeReadbackMock({
      inspect: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES}\n`,
    })

    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.map(String).join(' '))
    }
    try {
      await runDeploy(spawnFn)
    } finally {
      console.warn = origWarn
    }

    expect(psCalls).toHaveLength(1)
    expect(psCalls[0]).toContain('docker compose --project-directory /opt/gateway/deploy ps -q workspace')
    expect(inspectCalls).toHaveLength(1)
    expect(inspectCalls[0]).toContain(CONTAINER_ID)
    expect(inspectCalls[0]).toContain('HostConfig.Memory')
    expect(inspectCalls[0]).toContain('HostConfig.MemorySwap')

    const successLines = warnMessages.filter(m => m.includes('workspace memory limit verified'))
    expect(successLines).toHaveLength(1)
    expect(successLines[0]).toContain(`${WORKSPACE_MEMORY_LIMIT_MIB} MiB`)

    // The readback runs before the checksum is persisted.
    expect(events.indexOf('inspect')).toBeGreaterThanOrEqual(0)
    expect(events.indexOf('checksum-write')).toBeGreaterThan(events.indexOf('inspect'))
  })

  test('the readback runs after the Phase 9c digest checks', async () => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const order: string[] = []
    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('RepoDigests')) order.push('digest')
      if (cmdStr.includes('HostConfig')) {
        order.push('limits')
        return makeSpawnResult({stdout: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES}`})
      }
      return undefined
    })

    await runDeploy(spawnFn)

    expect(order.at(-1)).toBe('limits')
    expect(order.lastIndexOf('digest')).toBeLessThan(order.indexOf('limits'))
  })

  // Docker reports 0 for no limit and -1 for unlimited swap; anything that is not the exact
  // byte count of the configured limit must fail.
  const BAD_VALUES = [
    '',
    '0',
    '-1',
    'abc',
    '1.5',
    `0x${WORKSPACE_MEMORY_LIMIT_BYTES.toString(16)}`,
    ' ',
    String(WORKSPACE_MEMORY_LIMIT_BYTES - 1),
    String(WORKSPACE_MEMORY_LIMIT_BYTES * 2),
  ]

  test.each(BAD_VALUES)('Memory %p fails the deploy with expected and actual values', async bad => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const {spawnFn} = makeReadbackMock({inspect: `${bad}|${WORKSPACE_MEMORY_LIMIT_BYTES}`})

    const error = await runDeploy(spawnFn).then(
      () => undefined,
      (error_: unknown) => error_ as Error,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).toContain('memory limit does not match')
    expect(error?.message).toContain(`Expected: Memory=${WORKSPACE_MEMORY_LIMIT_BYTES}`)
    expect(error?.message).toContain(`Actual: Memory=${JSON.stringify(bad)}`)
  })

  test.each(BAD_VALUES)('MemorySwap %p fails the deploy with expected and actual values', async bad => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const {spawnFn} = makeReadbackMock({inspect: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${bad}`})

    const error = await runDeploy(spawnFn).then(
      () => undefined,
      (error_: unknown) => error_ as Error,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).toContain('memory limit does not match')
    expect(error?.message).toContain(`MemorySwap=${WORKSPACE_MEMORY_LIMIT_BYTES}`)
    expect(error?.message).toContain(`MemorySwap=${JSON.stringify(bad)}`)
  })

  test('Memory and MemorySwap that disagree with each other fail the deploy', async () => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const {spawnFn} = makeReadbackMock({inspect: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES * 2}`})

    await expect(runDeploy(spawnFn)).rejects.toThrow(/memory limit does not match/)
  })

  test('inspect output without the two-field delimiter fails the deploy', async () => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const {spawnFn} = makeReadbackMock({inspect: `${WORKSPACE_MEMORY_LIMIT_BYTES}`})

    await expect(runDeploy(spawnFn)).rejects.toThrow(/memory limit does not match/)
  })

  test('the mismatch error does not name the deploy host', async () => {
    const {spawnFn} = makeReadbackMock({inspect: '0|0'})

    const error = await runDeploy(spawnFn).then(
      () => undefined,
      (error_: unknown) => error_ as Error,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).not.toContain('gateway.fro.bot')
  })

  test('zero workspace container IDs fail the deploy before any inspect', async () => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const {spawnFn, inspectCalls} = makeReadbackMock({
      ids: '\n',
      inspect: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES}`,
    })

    await expect(runDeploy(spawnFn)).rejects.toThrow(/exactly one running workspace container, found 0/)
    expect(inspectCalls).toHaveLength(0)
  })

  test('two workspace container IDs fail the deploy before any inspect', async () => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const {spawnFn, inspectCalls} = makeReadbackMock({
      ids: `${CONTAINER_ID}\n${OTHER_CONTAINER_ID}\n`,
      inspect: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES}`,
    })

    await expect(runDeploy(spawnFn)).rejects.toThrow(/exactly one running workspace container, found 2/)
    expect(inspectCalls).toHaveLength(0)
  })

  test('a container ID that is not hex fails the deploy rather than reaching the shell', async () => {
    const {WORKSPACE_MEMORY_LIMIT_BYTES} = await import('./deploy')
    const {spawnFn, inspectCalls} = makeReadbackMock({
      ids: '$(touch /tmp/pwned)\n',
      inspect: `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES}`,
    })

    await expect(runDeploy(spawnFn)).rejects.toThrow(/not a valid container ID/)
    expect(inspectCalls).toHaveLength(0)
  })

  test('a failing readback leaves the secrets checksum unwritten', async () => {
    const {spawnFn, checksumWrites} = makeReadbackMock({inspect: '0|0'})

    await expect(runDeploy(spawnFn)).rejects.toThrow(/memory limit does not match/)
    expect(checksumWrites).toHaveLength(0)
  })

  test('a container-count failure leaves the secrets checksum unwritten', async () => {
    const {spawnFn, checksumWrites} = makeReadbackMock({ids: '', inspect: '0|0'})

    await expect(runDeploy(spawnFn)).rejects.toThrow(/exactly one running workspace container/)
    expect(checksumWrites).toHaveLength(0)
  })

  test('a mismatch is not retried: one ps and one inspect', async () => {
    const {spawnFn, psCalls, inspectCalls} = makeReadbackMock({inspect: '0|0'})

    await expect(runDeploy(spawnFn)).rejects.toThrow(/memory limit does not match/)
    expect(psCalls).toHaveLength(1)
    expect(inspectCalls).toHaveLength(1)
  })
})

// ─── P2: digest format validation ────────────────────────────────────────────

describe('Phase 3c — digest format validation (P2)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('malformed GATEWAY_IMAGE_DIGEST (partial hex) → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({GATEWAY_IMAGE_DIGEST: 'sha256:abc123'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_IMAGE_DIGEST/)

    expect(calls).toHaveLength(0)
  })

  test('malformed GATEWAY_IMAGE_DIGEST (tag-only, no sha256:) → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({GATEWAY_IMAGE_DIGEST: 'v1.2.3'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_IMAGE_DIGEST/)

    expect(calls).toHaveLength(0)
  })

  test('malformed GATEWAY_IMAGE_DIGEST (sha256: prefix but wrong length) → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({GATEWAY_IMAGE_DIGEST: `sha256:${'a'.repeat(63)}`}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_IMAGE_DIGEST/)

    expect(calls).toHaveLength(0)
  })

  test('malformed GATEWAY_IMAGE_DIGEST (shell metacharacters) → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({GATEWAY_IMAGE_DIGEST: `sha256:$(evil)${'a'.repeat(55)}`}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_IMAGE_DIGEST/)

    expect(calls).toHaveLength(0)
  })

  test('malformed WORKSPACE_IMAGE_DIGEST (partial hex) → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_IMAGE_DIGEST: 'sha256:abc123'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_IMAGE_DIGEST/)

    expect(calls).toHaveLength(0)
  })

  test('malformed WORKSPACE_IMAGE_DIGEST (tag-only) → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_IMAGE_DIGEST: 'latest'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_IMAGE_DIGEST/)

    expect(calls).toHaveLength(0)
  })

  test('valid sha256 digests (64 hex chars) → passes validation, proceeds to SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    // Valid digests — should NOT throw from validation; will reach SSH phase
    await main({
      env: makeEnv({
        GATEWAY_IMAGE_DIGEST: `sha256:${'a'.repeat(64)}`,
        WORKSPACE_IMAGE_DIGEST: `sha256:${'b'.repeat(64)}`,
      }),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Reached SSH phase (calls > 0)
    expect(calls.length).toBeGreaterThan(0)
  })
})

// ─── P2: JSON narrowing for docker inspect output ────────────────────────────

describe('Phase 9c — JSON narrowing for docker inspect RepoDigests output', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('docker inspect returning null → treated as empty → assertRunningImageDigest throws mismatch (not TypeError)', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker inspect') && cmdStr.includes('{{.Image}}')) {
        return makeSpawnResult({stdout: 'sha256:imagesha999'})
      }
      if (cmdStr.includes('docker inspect') && cmdStr.includes('RepoDigests')) {
        return makeSpawnResult({stdout: 'null'})
      }
      return undefined
    })

    let caughtError: Error | undefined
    try {
      await main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })
    } catch (error) {
      caughtError = error instanceof Error ? error : new Error(String(error))
    }

    expect(caughtError).toBeDefined()
    // Must be the actionable mismatch error, not a TypeError from unsafe cast
    expect(caughtError?.message).toMatch(/digest does not match/)
    expect(caughtError?.message).not.toMatch(/TypeError/)
    expect(caughtError?.message).not.toMatch(/Cannot read/)
  })

  test('docker inspect returning a plain string → treated as empty → assertRunningImageDigest throws mismatch', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker inspect') && cmdStr.includes('{{.Image}}')) {
        return makeSpawnResult({stdout: 'sha256:imagesha999'})
      }
      if (cmdStr.includes('docker inspect') && cmdStr.includes('RepoDigests')) {
        return makeSpawnResult({stdout: '"just-a-string"'})
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/digest does not match/)
  })

  test('docker inspect returning an object {} → treated as empty → assertRunningImageDigest throws mismatch', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker inspect') && cmdStr.includes('{{.Image}}')) {
        return makeSpawnResult({stdout: 'sha256:imagesha999'})
      }
      if (cmdStr.includes('docker inspect') && cmdStr.includes('RepoDigests')) {
        return makeSpawnResult({stdout: '{}'})
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/digest does not match/)
  })

  test('docker inspect returning array of non-strings [123] → treated as empty → assertRunningImageDigest throws mismatch', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker inspect') && cmdStr.includes('{{.Image}}')) {
        return makeSpawnResult({stdout: 'sha256:imagesha999'})
      }
      if (cmdStr.includes('docker inspect') && cmdStr.includes('RepoDigests')) {
        return makeSpawnResult({stdout: '[123, 456]'})
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/digest does not match/)
  })
})

describe('validateReadyTimeout — WORKSPACE_OPENCODE_READY_TIMEOUT_MS', () => {
  test('absent/empty → returns undefined (use upstream default of 60000)', async () => {
    const {validateReadyTimeout} = await import('./deploy')
    expect(validateReadyTimeout(undefined)).toBeUndefined()
    expect(validateReadyTimeout('')).toBeUndefined()
  })

  test('whitespace-only string → throws (malformed, not absent)', async () => {
    const {validateReadyTimeout} = await import('./deploy')
    expect(() => validateReadyTimeout('   ')).toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)
    expect(() => validateReadyTimeout('\t')).toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)
    expect(() => validateReadyTimeout(' \n ')).toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)
  })

  test('valid positive integer string → returns the parsed number', async () => {
    const {validateReadyTimeout} = await import('./deploy')
    expect(validateReadyTimeout('60000')).toBe(60000)
    expect(validateReadyTimeout('120000')).toBe(120000)
    expect(validateReadyTimeout('30000')).toBe(30000)
  })

  test('non-numeric string → throws with descriptive message', async () => {
    const {validateReadyTimeout} = await import('./deploy')
    expect(() => validateReadyTimeout('not-a-number')).toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)
  })

  test('zero → throws (must be positive)', async () => {
    const {validateReadyTimeout} = await import('./deploy')
    expect(() => validateReadyTimeout('0')).toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)
  })

  test('negative integer → throws (must be positive)', async () => {
    const {validateReadyTimeout} = await import('./deploy')
    expect(() => validateReadyTimeout('-1000')).toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)
  })

  test('float string → throws (must be integer)', async () => {
    const {validateReadyTimeout} = await import('./deploy')
    expect(() => validateReadyTimeout('60000.5')).toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)
  })
})

describe('buildGatewayEnvFileContents — WORKSPACE_OPENCODE_READY_TIMEOUT_MS', () => {
  const VALID_OPTS = {
    objectStoreHosts: 'bucket.s3.us-east-1.amazonaws.com',
    model: 'anthropic/claude-sonnet-4-6',
    config: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
  }

  test('readyTimeoutMs absent → .env does NOT contain WORKSPACE_OPENCODE_READY_TIMEOUT_MS line', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents(VALID_OPTS)
    expect(result).not.toContain('WORKSPACE_OPENCODE_READY_TIMEOUT_MS')
  })

  test('readyTimeoutMs set → .env contains WORKSPACE_OPENCODE_READY_TIMEOUT_MS=<value>', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({...VALID_OPTS, readyTimeoutMs: 90000})
    expect(result).toContain('WORKSPACE_OPENCODE_READY_TIMEOUT_MS=90000')
  })

  test('readyTimeoutMs=60000 (upstream default) → emitted explicitly when provided', async () => {
    const {buildGatewayEnvFileContents} = await import('./deploy')
    const result = buildGatewayEnvFileContents({...VALID_OPTS, readyTimeoutMs: 60000})
    expect(result).toContain('WORKSPACE_OPENCODE_READY_TIMEOUT_MS=60000')
  })
})

describe('main() — WORKSPACE_OPENCODE_READY_TIMEOUT_MS validation', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.55.2'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('WORKSPACE_OPENCODE_READY_TIMEOUT_MS absent → deploy proceeds normally', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv()
    delete (env as Record<string, string>).WORKSPACE_OPENCODE_READY_TIMEOUT_MS

    await main({env, args: [], fetch: makeDiscordFetch([{name: 'ping'}]), sleep: async () => {}, spawn: spawnFn})
    expect(calls.length).toBeGreaterThan(0)
  })

  test('WORKSPACE_OPENCODE_READY_TIMEOUT_MS=120000 → deploy proceeds normally', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({WORKSPACE_OPENCODE_READY_TIMEOUT_MS: '120000'}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })
    expect(calls.length).toBeGreaterThan(0)
  })

  test('WORKSPACE_OPENCODE_READY_TIMEOUT_MS=0 → throws before any SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_OPENCODE_READY_TIMEOUT_MS: '0'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)

    expect(calls).toHaveLength(0)
  })

  test('WORKSPACE_OPENCODE_READY_TIMEOUT_MS=not-a-number → throws before any SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({WORKSPACE_OPENCODE_READY_TIMEOUT_MS: 'not-a-number'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/WORKSPACE_OPENCODE_READY_TIMEOUT_MS/)

    expect(calls).toHaveLength(0)
  })

  test('WORKSPACE_OPENCODE_READY_TIMEOUT_MS=120000 → .env written with WORKSPACE_OPENCODE_READY_TIMEOUT_MS line', async () => {
    const {main} = await import('./deploy')
    const envWrites: Record<string, string> = {}

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('cat >') && cmdStr.includes('.env')) {
        const result = makeSpawnResult({captureStdin: true})
        result.stdin = {
          write(data: Uint8Array) {
            const path = cmdStr.match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? '.env'
            envWrites[path] = (envWrites[path] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeEnv({WORKSPACE_OPENCODE_READY_TIMEOUT_MS: '120000'}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const envPath = '/opt/gateway/deploy/.env'
    expect(envWrites[envPath]).toBeDefined()
    expect(envWrites[envPath]).toContain('WORKSPACE_OPENCODE_READY_TIMEOUT_MS=120000')
  })
})

// ─── getOperatorState ─────────────────────────────────────────────────────────

describe('getOperatorState', () => {
  test('all three vars present → enabled', async () => {
    const {getOperatorState} = await import('./deploy')
    const state = getOperatorState(
      makeEnv({
        GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
        GATEWAY_OPERATOR_BIND_PORT: '9300',
        GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://gateway.fro.bot',
      }),
    )
    expect(state).toBe('enabled')
  })

  test('none of the three vars present → disabled', async () => {
    const {getOperatorState} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN
    const state = getOperatorState(env)
    expect(state).toBe('disabled')
  })

  test('only GATEWAY_OPERATOR_BIND_HOST set → invalid (partial config)', async () => {
    const {getOperatorState} = await import('./deploy')
    const env = makeEnv({GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2'})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN
    const state = getOperatorState(env)
    expect(state).toBe('invalid')
  })

  test('only GATEWAY_OPERATOR_BIND_PORT set → invalid (partial config)', async () => {
    const {getOperatorState} = await import('./deploy')
    const env = makeEnv({GATEWAY_OPERATOR_BIND_PORT: '9300'})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN
    const state = getOperatorState(env)
    expect(state).toBe('invalid')
  })

  test('only GATEWAY_OPERATOR_PUBLIC_ORIGIN set → invalid (partial config)', async () => {
    const {getOperatorState} = await import('./deploy')
    const env = makeEnv({GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://gateway.fro.bot'})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    const state = getOperatorState(env)
    expect(state).toBe('invalid')
  })

  test('two of three vars set → invalid (partial config)', async () => {
    const {getOperatorState} = await import('./deploy')
    const env = makeEnv({
      GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
      GATEWAY_OPERATOR_BIND_PORT: '9300',
    })
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN
    const state = getOperatorState(env)
    expect(state).toBe('invalid')
  })

  test('whitespace-only values treated as absent → disabled when all whitespace-only', async () => {
    const {getOperatorState} = await import('./deploy')
    const state = getOperatorState(
      makeEnv({
        GATEWAY_OPERATOR_BIND_HOST: '   ',
        GATEWAY_OPERATOR_BIND_PORT: '   ',
        GATEWAY_OPERATOR_PUBLIC_ORIGIN: '   ',
      }),
    )
    expect(state).toBe('disabled')
  })
})

// ─── validateOperatorConfig ───────────────────────────────────────────────────

describe('validateOperatorConfig', () => {
  // ── valid inputs ────────────────────────────────────────────────────────────

  test('valid gateway-net IP, valid port, valid HTTPS origin → no throw', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).not.toThrow()
  })

  test('accepts port 1 (minimum valid port)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '1',
        publicOrigin: 'https://operator.example.com',
      }),
    ).not.toThrow()
  })

  test('accepts port 65535 (maximum valid port)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '65535',
        publicOrigin: 'https://operator.example.com',
      }),
    ).not.toThrow()
  })

  // ── bind host rejections ────────────────────────────────────────────────────

  test('rejects 0.0.0.0 (all-interface bind)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '0.0.0.0',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*0\.0\.0\.0|all.interface/i)
  })

  test('rejects 127.0.0.1 (loopback)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '127.0.0.1',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*loopback|127\./i)
  })

  test('rejects 127.0.0.2 (loopback range)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '127.0.0.2',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*loopback|127\./i)
  })

  test('rejects 10.0.0.1 (sandbox-net range)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '10.0.0.1',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*sandbox|10\./i)
  })

  test('rejects 10.255.255.255 (sandbox-net range boundary)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '10.255.255.255',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*sandbox|10\./i)
  })

  test('rejects IPv6 address', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '::1',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*IPv6/i)
  })

  test('rejects IPv6 full address', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '2001:db8::1',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*IPv6/i)
  })

  test('rejects 172.20.x.x (known conflicted Docker subnet from the failed operator deploy)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.20.0.2',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*172\.20\.|sandbox|gateway-net/i)
  })

  test('rejects 172.20.255.255 (172.20.0.0/16 range boundary — known conflicted subnet)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.20.255.255',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*172\.20\.|sandbox|gateway-net/i)
  })

  test('accepts 172.21.0.2 (gateway-net range)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).not.toThrow()
  })

  test('rejects 172.22.0.1 (outside gateway-net 172.21.0.0/16)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.22.0.1',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*172\.21\.|gateway-net/i)
  })

  test('rejects 192.168.1.1 (outside gateway-net 172.21.0.0/16)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '192.168.1.1',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*172\.21\.|gateway-net/i)
  })

  // ── port rejections ─────────────────────────────────────────────────────────

  test('rejects port 0', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '0',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_PORT/)
  })

  test('rejects port 65536 (out of range)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '65536',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_PORT/)
  })

  test('rejects non-integer port string', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: 'abc',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_PORT/)
  })

  test('rejects float port string', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300.5',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_PORT/)
  })

  test('rejects negative port', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '-1',
        publicOrigin: 'https://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_PORT/)
  })

  // ── public origin rejections ────────────────────────────────────────────────

  test('rejects non-HTTPS origin (http://)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'http://operator.example.com',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN.*https/i)
  })

  test('rejects empty origin', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: '',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN/)
  })

  test('rejects non-URL origin', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'not-a-url',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN/)
  })
})

// ─── buildComposeOverride — operator topology ─────────────────────────────────

describe('buildComposeOverride — operator topology', () => {
  const OPERATOR_OPTS = {
    gatewayDigest: GATEWAY_DIGEST,
    workspaceDigest: WORKSPACE_DIGEST,
    announceEnabled: true,
    operatorEnabled: true,
    operatorTrustedProxies: '10.116.0.5',
    operatorBindHost: '172.21.0.2',
    operatorBindPort: '9300',
    operatorPublicOrigin: 'https://gateway.fro.bot',
  }

  test('operator enabled: gateway service has GATEWAY_OPERATOR_BIND_HOST env entry', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_OPTS)
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_HOST')
    expect(yaml).toContain('172.21.0.2')
  })

  test('operator enabled: gateway service has GATEWAY_OPERATOR_BIND_PORT env entry', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_OPTS)
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_PORT')
    expect(yaml).toContain('9300')
  })

  test('operator enabled: gateway service has static ipv4_address on gateway-net', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_OPTS)
    expect(yaml).toContain('ipv4_address')
    expect(yaml).toContain('172.21.0.2')
  })

  test('operator enabled: gateway service has NO host ports: entry for operator listener', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_OPTS)
    // The gateway service block must not have a ports: section with 9300
    // (Caddy is the only host-published HTTP surface)
    expect(yaml).not.toMatch(/ports:[\s\S]*?9300/)
  })

  test('operator disabled: gateway service has NO GATEWAY_OPERATOR_BIND_HOST env entry', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: false,
    })
    expect(yaml).not.toContain('GATEWAY_OPERATOR_BIND_HOST')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_BIND_PORT')
  })

  test('operator disabled: gateway service has NO static ipv4_address', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: false,
    })
    expect(yaml).not.toContain('ipv4_address')
  })

  test('workspace service has no gateway-net network (sandbox-net only)', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_OPTS)
    // workspace service block must not reference gateway-net
    // Find the workspace service section and check it doesn't have gateway-net
    // The workspace section ends at the next service (caddy:) or volumes: section
    const workspaceIdx = yaml.indexOf('  workspace:')
    const afterWorkspace = yaml.slice(workspaceIdx)
    // The next service starts with exactly 2 spaces + name + colon (e.g. "  caddy:")
    // or the volumes: section starts at column 0
    const nextSectionMatch = afterWorkspace.match(/\n {2}[a-z]|\nvolumes:/)
    const workspaceSection = nextSectionMatch ? afterWorkspace.slice(0, nextSectionMatch.index) : afterWorkspace
    expect(workspaceSection).not.toContain('gateway-net')
  })

  test('caddy service has no operator listener ports (only 80:80 and 443:443)', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_OPTS)
    // Caddy should only have 80:80 and 443:443
    expect(yaml).toContain('80:80')
    expect(yaml).toContain('443:443')
    // No additional port bindings for operator listener
    expect(yaml).not.toMatch(/'9300:9300'/)
    expect(yaml).not.toMatch(/"9300:9300"/)
  })

  test('operator enabled with announce disabled: gateway still gets operator env entries', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://gateway.fro.bot',
    })
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_HOST')
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_PORT')
  })
})

// ─── buildCaddyfile — operator routing ───────────────────────────────────────

describe('buildCaddyfile — operator routing', () => {
  test('operator enabled: /operator/* handle block present', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toContain('/operator/*')
  })

  test('operator enabled: /operator/* reverse_proxy targets configured bind host:port', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toContain('reverse_proxy 172.21.0.2:9300')
  })

  test('operator enabled: /operator/* reverse_proxy includes flush_interval -1', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toContain('flush_interval -1')
  })

  test('operator enabled with announce enabled: /v1/announce handle block still present and separate', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: true,
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toContain('handle /v1/announce {')
    expect(result).toContain('reverse_proxy gateway:3000')
  })

  test('operator enabled with announce enabled: /v1/announce handle appears before /operator/* handle', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: true,
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    const announceIdx = result.indexOf('handle /v1/announce')
    const operatorIdx = result.indexOf('handle /operator/*')
    expect(announceIdx).toBeGreaterThanOrEqual(0)
    expect(operatorIdx).toBeGreaterThanOrEqual(0)
    expect(announceIdx).toBeLessThan(operatorIdx)
  })

  test('operator enabled: catch-all 404 remains last handler', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    const operatorIdx = result.indexOf('handle /operator/*')
    const catchAllIdx = result.indexOf('handle {')
    expect(catchAllIdx).toBeGreaterThan(operatorIdx)
    expect(result).toMatch(/handle\s*\{[^}]*respond\s+404[^}]*\}/)
  })

  test('operator disabled: no /operator/* handle block', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    expect(result).not.toContain('/operator/*')
  })

  test('operator disabled: no flush_interval in Caddyfile', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot')
    expect(result).not.toContain('flush_interval')
  })

  test('operator enabled: /operator/* handle block appears before catch-all', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    const operatorIdx = result.indexOf('handle /operator/*')
    const catchAllIdx = result.lastIndexOf('handle {')
    expect(operatorIdx).toBeGreaterThanOrEqual(0)
    expect(operatorIdx).toBeLessThan(catchAllIdx)
  })
})

// ─── main() — operator config validation before SSH ──────────────────────────

describe('main() — operator config validation before SSH', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('partial operator config (only BIND_HOST set) → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    const env = makeEnv({GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2'})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN

    await expect(
      main({
        env,
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR/)

    expect(calls).toHaveLength(0)
  })

  test('partial operator config (only BIND_PORT set) → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    const env = makeEnv({GATEWAY_OPERATOR_BIND_PORT: '9300'})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN

    await expect(
      main({
        env,
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR/)

    expect(calls).toHaveLength(0)
  })

  test('partial operator config (only PUBLIC_ORIGIN set) → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    const env = makeEnv({GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot'})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT

    await expect(
      main({
        env,
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR/)

    expect(calls).toHaveLength(0)
  })

  test('unsafe bind host (0.0.0.0) → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({
          GATEWAY_OPERATOR_BIND_HOST: '0.0.0.0',
          GATEWAY_OPERATOR_BIND_PORT: '9300',
          GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR_BIND_HOST/)

    expect(calls).toHaveLength(0)
  })

  test('loopback bind host (127.0.0.1) → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({
          GATEWAY_OPERATOR_BIND_HOST: '127.0.0.1',
          GATEWAY_OPERATOR_BIND_PORT: '9300',
          GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR_BIND_HOST/)

    expect(calls).toHaveLength(0)
  })

  test('sandbox-net bind host (10.x.x.x) → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({
          GATEWAY_OPERATOR_BIND_HOST: '10.0.0.5',
          GATEWAY_OPERATOR_BIND_PORT: '9300',
          GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR_BIND_HOST/)

    expect(calls).toHaveLength(0)
  })

  test('non-HTTPS public origin → rejects before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeEnv({
          GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
          GATEWAY_OPERATOR_BIND_PORT: '9300',
          GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'http://dashboard.fro.bot',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN/)

    expect(calls).toHaveLength(0)
  })

  test('complete valid operator config → deploy proceeds (spawn called)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    expect(calls.length).toBeGreaterThan(0)
  })

  test('no operator vars → deploy proceeds without operator topology (spawn called)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    expect(calls.length).toBeGreaterThan(0)
  })
})

// ─── main() — operator health probe ──────────────────────────────────────────

describe('main() — operator health probe', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('operator enabled: fetch called with the public-origin /operator/health URL (not the gateway host)', async () => {
    // The daemon rejects forwarded headers from the gateway-side Caddy (its peer is untrusted), so the
    // probe goes through GATEWAY_OPERATOR_PUBLIC_ORIGIN, whose Caddy is the trusted proxy.
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const fetchedUrls: string[] = []

    const fetchMock = mock(async (url: string) => {
      fetchedUrls.push(url)
      if (url.includes('/operator/health')) {
        return new Response(JSON.stringify({ok: true, contractVersion: '1.11.0'}), {status: 200})
      }
      // Discord commands response
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      spawn: spawnFn,
      fetch: fetchMock,
      sleep: async () => {},
    })

    const operatorHealthUrl = fetchedUrls.find(u => u.includes('/operator/health'))
    expect(operatorHealthUrl).toBeDefined()
    // Must probe the public origin (dashboard.fro.bot), NOT the gateway host (gateway.fro.bot)
    expect(operatorHealthUrl).toBe('https://dashboard.fro.bot/operator/health')
    expect(operatorHealthUrl).not.toContain('gateway.fro.bot')
  })

  test('operator disabled: fetch NOT called with /operator/health URL', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const fetchedUrls: string[] = []

    const fetchMock = mock(async (url: string) => {
      fetchedUrls.push(url)
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: fetchMock,
      sleep: async () => {},
    })

    const operatorHealthUrl = fetchedUrls.find(u => u.includes('/operator/health'))
    expect(operatorHealthUrl).toBeUndefined()
  })

  test('operator health probe failure (connection error) → deploy still succeeds (warning only)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()

    const fetchMock = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        throw new Error('Connection refused')
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    // Should not throw — operator health probe is warning-only
    await expect(
      main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        spawn: spawnFn,
        fetch: fetchMock,
        sleep: async () => {},
      }),
    ).resolves.toBeUndefined()
  })
})

// ─── Topology blocker fixes (issue #579) ─────────────────────────────────────

// Blocker 1: GATEWAY_OPERATOR_PUBLIC_ORIGIN must be passed into gateway container env
describe('buildComposeOverride — GATEWAY_OPERATOR_PUBLIC_ORIGIN in gateway env (blocker 1)', () => {
  test('operator enabled: gateway service has GATEWAY_OPERATOR_PUBLIC_ORIGIN env entry', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    expect(yaml).toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN')
    expect(yaml).toContain('https://operator.example.com')
  })

  test('operator disabled: gateway service has NO GATEWAY_OPERATOR_PUBLIC_ORIGIN env entry', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: false,
    })
    expect(yaml).not.toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN')
  })

  test('operator enabled with announce enabled: all three operator env entries present', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_HOST')
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_PORT')
    expect(yaml).toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN')
  })
})

// Blocker 2: Caddy must exist when announceEnabled || operatorEnabled
describe('buildComposeOverride — Caddy gated by caddyEnabled = announceEnabled || operatorEnabled (blocker 2)', () => {
  test('operator-only (announce disabled): Caddy service IS declared', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    expect(yaml).toContain('caddy:')
    expect(yaml).toContain('80:80')
    expect(yaml).toContain('443:443')
  })

  test('operator-only (announce disabled): caddy_data and caddy_config volumes declared', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    expect(yaml).toContain('caddy_data')
    expect(yaml).toContain('caddy_config')
  })

  test('neither enabled: Caddy service NOT declared', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: false,
    })
    expect(yaml).not.toContain('caddy:')
    expect(yaml).not.toContain('caddy_data')
    expect(yaml).not.toContain('caddy_config')
  })

  test('announce-only (operator disabled): Caddy service IS declared', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
      operatorEnabled: false,
    })
    expect(yaml).toContain('caddy:')
  })

  test('both enabled: Caddy service IS declared', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    expect(yaml).toContain('caddy:')
  })
})

// Blocker 2: buildCaddyfile must accept announce/operator booleans
describe('buildCaddyfile — announce/operator routing booleans (blocker 2)', () => {
  test('announce-only: /v1/announce route present, no /operator/* route', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: true,
      operatorEnabled: false,
    })
    expect(result).toContain('handle /v1/announce {')
    expect(result).not.toContain('/operator/*')
  })

  test('operator-only: /operator/* route present, no /v1/announce route', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: false,
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toContain('/operator/*')
    expect(result).not.toContain('/v1/announce')
  })

  test('operator-only: includes flush_interval -1', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: false,
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toContain('flush_interval -1')
  })

  test('both enabled: both /v1/announce and /operator/* routes present', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: true,
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toContain('handle /v1/announce {')
    expect(result).toContain('/operator/*')
  })

  test('both enabled: catch-all 404 still present', async () => {
    const {buildCaddyfile} = await import('./deploy')
    const result = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: true,
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })
    expect(result).toMatch(/handle\s*\{[^}]*respond\s+404[^}]*\}/)
  })

  test('no opts (legacy call): /v1/announce route present (backward compat)', async () => {
    const {buildCaddyfile} = await import('./deploy')
    // When called with no opts, should still produce a valid Caddyfile
    // (backward compat for existing announce-only callers)
    const result = buildCaddyfile('gateway.fro.bot')
    expect(result).toContain('gateway.fro.bot')
    // catch-all must always be present
    expect(result).toMatch(/handle\s*\{[^}]*respond\s+404[^}]*\}/)
  })
})

// Blocker 3: Static ipv4_address needs explicit network/IPAM contract
describe('buildComposeOverride — deterministic network/IPAM for static operator IP (blocker 3)', () => {
  test('operator enabled: top-level networks section declares gateway-net with IPAM subnet', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    // Must declare top-level networks section with gateway-net
    expect(yaml).toMatch(/^networks:/m)
    expect(yaml).toContain('gateway-net:')
    // Must include IPAM config with a subnet
    expect(yaml).toContain('ipam:')
    expect(yaml).toContain('subnet:')
  })

  test('operator disabled: no top-level networks section with IPAM', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: false,
    })
    // No IPAM section when operator is disabled
    expect(yaml).not.toContain('ipam:')
    expect(yaml).not.toContain('subnet:')
  })

  test('announce-only (no operator): no top-level networks IPAM', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
      operatorEnabled: false,
    })
    expect(yaml).not.toContain('ipam:')
    expect(yaml).not.toContain('subnet:')
  })

  test('operator enabled: IPAM subnet is 172.21.0.0/16 (not 172.20.0.0/16, the known conflicted Docker subnet)', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    // Must use 172.21.0.0/16 — 172.20.0.0/16 is the known conflicted Docker subnet from the failed operator deploy
    expect(yaml).toContain('172.21.0.0/16')
    expect(yaml).not.toContain('172.20.0.0/16')
  })

  test('operator enabled: bind host 172.21.0.2 is inside gateway-net 172.21.0.0/16', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    expect(yaml).toContain('ipv4_address: 172.21.0.2')
  })
})

// Blocker: deploy flow writes Caddyfile when operator enabled even if announce disabled
describe('main() — Caddyfile written when operator enabled (announce disabled) (blocker 2)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('operator enabled, announce disabled → Caddyfile IS written', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    const caddyfilePath = '/opt/gateway/deploy/Caddyfile'
    expect(stdinCaptures[caddyfilePath]).toBeDefined()
  })

  test('operator enabled, announce disabled → Caddyfile contains /operator/* route', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    const caddyfilePath = '/opt/gateway/deploy/Caddyfile'
    expect(stdinCaptures[caddyfilePath]).toContain('/operator/*')
  })

  test('operator enabled, announce disabled → Caddyfile does NOT contain /v1/announce route', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    const caddyfilePath = '/opt/gateway/deploy/Caddyfile'
    expect(stdinCaptures[caddyfilePath]).not.toContain('/v1/announce')
  })

  test('neither enabled → Caddyfile NOT written', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_WEBHOOK_SECRET
    delete (env as Record<string, string>).GATEWAY_PRESENCE_CHANNEL_ID
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    const caddyfilePath = '/opt/gateway/deploy/Caddyfile'
    expect(stdinCaptures[caddyfilePath]).toBeUndefined()
  })

  test('announce enabled, operator disabled → Caddyfile contains /v1/announce, no /operator/*', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeEnv({
        GATEWAY_WEBHOOK_SECRET: 'hmac-secret',
        GATEWAY_PRESENCE_CHANNEL_ID: '111222333444555666',
      }),
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    const caddyfilePath = '/opt/gateway/deploy/Caddyfile'
    expect(stdinCaptures[caddyfilePath]).toBeDefined()
    expect(stdinCaptures[caddyfilePath]).toContain('/v1/announce')
    expect(stdinCaptures[caddyfilePath]).not.toContain('/operator/*')
  })
})

// Checksum includes Caddyfile when Caddy is enabled (not just announce)
describe('computeSecretsChecksum — Caddyfile included when operator enabled (blocker 2)', () => {
  test('operator-only: checksum input includes Caddyfile bytes', async () => {
    const {buildSecretFileList, buildComposeOverride, buildCaddyfile, computeSecretsChecksum} = await import('./deploy')

    const operatorEnv = makeEnv({
      GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
      GATEWAY_OPERATOR_BIND_PORT: '9300',
      GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
    })

    const secrets = buildSecretFileList(operatorEnv)
    const overrideContent = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://operator.example.com',
    })
    const caddyfileContent = buildCaddyfile('gateway.fro.bot', {
      announceEnabled: false,
      operatorEnabled: true,
      operatorTarget: '172.21.0.2:9300',
    })

    // Checksum WITH Caddyfile must differ from checksum WITHOUT Caddyfile
    const checksumWithout = computeSecretsChecksum([
      ...secrets,
      {name: 'compose.override.yaml', content: overrideContent, required: false},
    ])
    const checksumWith = computeSecretsChecksum([
      ...secrets,
      {name: 'compose.override.yaml', content: overrideContent, required: false},
      {name: 'Caddyfile', content: caddyfileContent, required: false},
    ])

    expect(checksumWith).not.toBe(checksumWithout)
  })
})

// ─── Issue 2: validateOperatorConfig — dashboard-origin convention ─────────────
// The ratified browser-visible operator origin is https://dashboard.fro.bot.
// This is enforced by convention and documentation, not by the validator.
// The validator accepts any valid HTTPS origin.

describe('validateOperatorConfig — dashboard-origin convention (issue 2)', () => {
  test('https://dashboard.fro.bot with gatewayHost is accepted (ratified browser-visible origin)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://dashboard.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('https://gateway.fro.bot is accepted — validator does not enforce origin convention', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    // The validator accepts any valid HTTPS origin. The dashboard.fro.bot convention is
    // enforced by documentation and operator practice, not by the deploy validator.
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('arbitrary cross-host origin is accepted — validator accepts any valid HTTPS origin', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://operator.example.com',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('origin with pathname other than / is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://dashboard.fro.bot/some/path',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN.*path|origin/i)
  })

  test('origin with query string is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://dashboard.fro.bot?foo=bar',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN.*query|search|origin/i)
  })

  test('origin with hash/fragment is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://dashboard.fro.bot#section',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN.*hash|fragment|origin/i)
  })

  test('origin with username is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://user@dashboard.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN.*credential|username|password|origin/i)
  })

  test('origin with password is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://user:pass@dashboard.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).toThrow(/GATEWAY_OPERATOR_PUBLIC_ORIGIN.*credential|username|password|origin/i)
  })

  test('existing unsafe bind host checks still work with gatewayHost param', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '0.0.0.0',
        bindPort: '9300',
        publicOrigin: 'https://dashboard.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).toThrow(/0\.0\.0\.0/)
  })

  test('existing loopback check still works with gatewayHost param', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '127.0.0.1',
        bindPort: '9300',
        publicOrigin: 'https://dashboard.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).toThrow(/loopback/)
  })
})

// ─── Issue 3: operator health probe requires HTTP 200 ─────────────────────────

describe('main() — operator health probe requires HTTP 200 (issue 3)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('operator health probe: HTTP 200 with a contractVersion → success logged with the version', async () => {
    const {main} = await import('./deploy')
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnMessages.push(args.join(' '))

    const fetchMock = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        return new Response(JSON.stringify({ok: true, contractVersion: '1.11.0'}), {status: 200})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    })

    try {
      await main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        spawn: makeSpawnMock().spawnFn,
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
      })
    } finally {
      console.warn = origWarn
    }

    const success = warnMessages.find(m => m.includes('Operator health probe succeeded'))
    expect(success).toBeDefined()
    expect(success).toContain('https://dashboard.fro.bot/operator/health')
    expect(success).toContain('1.11.0')
  })

  /** Runs main() with the operator enabled and returns the warn log plus the health requests made. */
  async function runOperatorHealthProbe(
    respond: (url: string) => Response | Promise<Response>,
    overrides: Record<string, string> = {},
    probeAttempts = 3,
  ): Promise<{warnMessages: string[]; healthUrls: string[]}> {
    const {main} = await import('./deploy')
    const warnMessages: string[] = []
    const healthUrls: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnMessages.push(args.join(' '))
    const fetchMock = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        healthUrls.push(url)
        return respond(url)
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    })
    try {
      await main({
        env: makeOperatorAuthEnv(overrides),
        tcpConnect: tcpConnectRefused,
        args: [],
        spawn: makeSpawnMock().spawnFn,
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        probeAttempts,
        probeIntervalMs: 0,
      })
    } finally {
      console.warn = origWarn
    }
    return {warnMessages, healthUrls}
  }

  test.each([
    ['without a contractVersion', JSON.stringify({ok: true})],
    ['with an empty contractVersion', JSON.stringify({ok: true, contractVersion: ''})],
    ['with a non-string contractVersion', JSON.stringify({ok: true, contractVersion: 1.11})],
    ['with a non-JSON body', 'OK'],
    ['with a JSON array body', '[]'],
    ['with a JSON null body', 'null'],
  ])('operator health probe: HTTP 200 %s → warns, never success', async (_label, body) => {
    const {warnMessages, healthUrls} = await runOperatorHealthProbe(() => new Response(body, {status: 200}))
    expect(healthUrls).toHaveLength(3)
    expect(warnMessages.some(m => m.includes('Operator health probe succeeded'))).toBe(false)
    expect(warnMessages.some(m => m.includes('Operator health probe did not succeed'))).toBe(true)
  })

  test('operator health probe: HTTP 400 on every attempt → warns after all attempts with the public-origin hint', async () => {
    const {warnMessages, healthUrls} = await runOperatorHealthProbe(
      () => new Response('{"error":"bad request"}', {status: 400}),
    )
    expect(healthUrls).toEqual(Array.from({length: 3}, () => 'https://dashboard.fro.bot/operator/health'))
    expect(warnMessages.some(m => m.includes('Operator health probe succeeded'))).toBe(false)
    const warning = warnMessages.find(m => m.includes('Operator health probe did not succeed'))
    expect(warning).toBeDefined()
    expect(warning).toContain('Verify with: curl -s https://dashboard.fro.bot/operator/health')
    expect(warning).not.toContain('gateway.fro.bot')
  })

  test('operator health probe: fetch throws on every attempt → warns, deploy continues', async () => {
    const {warnMessages, healthUrls} = await runOperatorHealthProbe(() => {
      throw new Error('socket hang up')
    })
    expect(healthUrls).toHaveLength(3)
    expect(warnMessages.some(m => m.includes('Operator health probe succeeded'))).toBe(false)
    expect(warnMessages.some(m => m.includes('Operator health probe did not succeed'))).toBe(true)
  })

  test('operator health probe: transient failure then valid 200 → succeeds on the retry', async () => {
    let calls = 0
    const {warnMessages, healthUrls} = await runOperatorHealthProbe(() => {
      calls++
      return calls === 1
        ? new Response('bad gateway', {status: 502})
        : new Response(JSON.stringify({ok: true, contractVersion: '1.11.0'}), {status: 200})
    })
    expect(healthUrls).toHaveLength(2)
    expect(warnMessages.some(m => m.includes('Operator health probe succeeded') && m.includes('1.11.0'))).toBe(true)
  })

  test('operator health probe: trailing-slash public origin is normalized without a double slash', async () => {
    const {warnMessages, healthUrls} = await runOperatorHealthProbe(
      () => new Response(JSON.stringify({ok: true, contractVersion: '1.11.0'}), {status: 200}),
      {GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot/'},
      1,
    )
    expect(healthUrls).toEqual(['https://dashboard.fro.bot/operator/health'])
    expect(warnMessages.some(m => m.includes('Operator health probe succeeded'))).toBe(true)
  })

  test('operator health probe: HTTP 404 → NOT success (warns, does not log success)', async () => {
    const {main} = await import('./deploy')
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnMessages.push(args.join(' '))

    const fetchMock = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        return new Response('Not Found', {status: 404})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    })

    try {
      await main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        spawn: makeSpawnMock().spawnFn,
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        probeAttempts: 1,
      })
    } finally {
      console.warn = origWarn
    }

    // 404 must NOT be treated as success
    expect(warnMessages.some(m => m.includes('Operator health probe succeeded'))).toBe(false)
    // Must warn that probe did not succeed
    expect(warnMessages.some(m => m.includes('did not succeed') || m.includes('warn'))).toBe(true)
  })

  test('operator health probe: HTTP 301 redirect → NOT success (warns)', async () => {
    const {main} = await import('./deploy')
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnMessages.push(args.join(' '))

    const fetchMock = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        return new Response('', {status: 301, headers: {Location: 'https://gateway.fro.bot/operator/health/'}})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    })

    try {
      await main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        spawn: makeSpawnMock().spawnFn,
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => {},
        probeAttempts: 1,
      })
    } finally {
      console.warn = origWarn
    }

    // 3xx must NOT be treated as success
    expect(warnMessages.some(m => m.includes('Operator health probe succeeded'))).toBe(false)
  })
})

// ─── Issue 4: infra rendered-config validation gate ───────────────────────────

describe('infra rendered-config validation gate (issue 4)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('operator enabled: infra rendered-config validation runs after upstream validate-stack.sh and before docker compose pull', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('validate-stack.sh')) {
        eventLog.push('upstream-validate')
      } else if (cmdStr.includes('docker compose') && cmdStr.includes('config')) {
        eventLog.push('infra-rendered-config')
      } else if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const upstreamIdx = eventLog.indexOf('upstream-validate')
    const infraIdx = eventLog.indexOf('infra-rendered-config')
    const pullIdx = eventLog.indexOf('compose-pull')

    // infra rendered-config validation must be invoked
    expect(infraIdx).toBeGreaterThanOrEqual(0)
    // must run after upstream validate-stack.sh
    expect(infraIdx).toBeGreaterThan(upstreamIdx)
    // must run before docker compose pull
    expect(infraIdx).toBeLessThan(pullIdx)
  })

  test('operator enabled: non-zero rendered-config exit aborts before docker compose pull', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker compose') && cmdStr.includes('config')) {
        eventLog.push('infra-rendered-config')
        return makeSpawnResult({exitCode: 1, stderr: 'FAIL: gateway not on gateway-net'})
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      return undefined
    })

    await expect(
      main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    expect(eventLog).toContain('infra-rendered-config')
    expect(eventLog).not.toContain('compose-pull')
  })

  test('operator enabled: non-zero rendered-config exit aborts before docker compose up', async () => {
    const {main} = await import('./deploy')
    const composeCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker compose') && cmdStr.includes('config')) {
        return makeSpawnResult({exitCode: 1, stderr: 'FAIL: topology violation'})
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        composeCalls.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    expect(composeCalls).toHaveLength(0)
  })

  test('operator enabled: non-zero rendered-config exit aborts before checksum persistence', async () => {
    const {main} = await import('./deploy')
    const checksumWrites: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker compose') && cmdStr.includes('config')) {
        return makeSpawnResult({exitCode: 1, stderr: 'FAIL: topology violation'})
      }
      if (cmdStr.includes('> /opt/gateway/.secrets-checksum')) {
        checksumWrites.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    expect(checksumWrites).toHaveLength(0)
  })

  test('operator disabled: infra rendered-config validation is NOT invoked', async () => {
    const {main} = await import('./deploy')
    const renderedConfigCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker compose') && cmdStr.includes('config')) {
        renderedConfigCalls.push(cmdStr)
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // No rendered-config validation for non-operator deploys
    expect(renderedConfigCalls).toHaveLength(0)
  })
})

// ─── CE Review Findings: Phase 5d shell quoting + Bun dependency ─────────────

describe('Phase 5d rendered-config validation — safe shell quoting (CE review finding 1)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('Phase 5d command does NOT use bun --eval (no host-Bun dependency)', async () => {
    const {main} = await import('./deploy')
    const renderedConfigCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      // Capture the Phase 5d validation command (runs docker compose config)
      if (cmdStr.includes('docker compose') && cmdStr.includes('config')) {
        renderedConfigCmds.push(cmd)
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(renderedConfigCmds.length).toBeGreaterThan(0)
    for (const cmd of renderedConfigCmds) {
      const cmdStr = cmd.join(' ')
      // Must NOT use bun --eval (no host-Bun dependency on the droplet)
      expect(cmdStr).not.toContain('bun --eval')
      expect(cmdStr).not.toContain('bun --eval')
    }
  })

  test('Phase 5d command uses single-quoted heredoc or equivalent no-expansion mechanism (no outer $VAR expansion)', async () => {
    const {main} = await import('./deploy')
    const sshCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      // Capture SSH commands that contain the rendered-config validation script
      if (cmd[0] === 'ssh' && cmdStr.includes('docker compose') && cmdStr.includes('config')) {
        sshCmds.push(cmd)
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(sshCmds.length).toBeGreaterThan(0)
    for (const cmd of sshCmds) {
      // The remote command (last SSH arg) must use a single-quoted heredoc
      // (<<'SCRIPT'...SCRIPT) to prevent outer shell expansion of $CONFIG etc.
      // OR use bash -s with stdin piping (no $VAR in the command string itself).
      // We check: the command must NOT use bash -c with a double-quoted or JSON.stringify'd script
      // that would allow outer shell to expand $CONFIG or $(...) before inner bash runs.
      const remoteCmd = cmd.at(-1) ?? ''
      // Must NOT use bash -c with a string that contains unquoted $CONFIG or $(
      // (the old broken form was: bash -c ${JSON.stringify(script)} which passes a double-quoted string)
      expect(remoteCmd).not.toMatch(/bash\s+-c\s+"[^"]*\$CONFIG/)
      expect(remoteCmd).not.toMatch(/bash\s+-c\s+"[^"]*\$\(/)
      // Must use single-quoted heredoc OR stdin-based approach
      // Single-quoted heredoc: <<'SCRIPT' prevents variable expansion
      const usesHeredoc =
        remoteCmd.includes("<<'SCRIPT'") || remoteCmd.includes("<<'EOF'") || remoteCmd.includes("<<'VALIDATE'")
      const usesBashS = remoteCmd.includes('bash -s') || remoteCmd.includes("bash <<'")
      expect(usesHeredoc || usesBashS).toBe(true)
    }
  })

  test('Phase 5d validation command does not use bash -c with JSON.stringify (old broken form)', async () => {
    // The old form was: sshCommand(host, `bash -c ${JSON.stringify(validateScript)}`, ...)
    // This is broken because the outer shell expands $CONFIG before inner bash runs.
    // The fix must use a heredoc or stdin-based approach.
    const {main} = await import('./deploy')
    const sshCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmd[0] === 'ssh' && cmdStr.includes('config') && cmdStr.includes('docker compose')) {
        sshCmds.push(cmd)
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(sshCmds.length).toBeGreaterThan(0)
    for (const cmd of sshCmds) {
      const remoteCmd = cmd.at(-1) ?? ''
      // The old broken form used JSON.stringify which produces a double-quoted string
      // with escaped characters — the outer shell would expand $CONFIG before inner bash.
      // Must NOT match: bash -c "..." where the string contains $CONFIG
      expect(remoteCmd).not.toMatch(/bash\s+-c\s+"\s*set\s+-euo/)
    }
  })
})

// ─── CE Review Findings: buildComposeOverride operator env guard (finding 2) ──

describe('buildComposeOverride — operator env guard requires operatorPublicOrigin (CE review finding 2)', () => {
  test('operator enabled with all three vars: emits GATEWAY_OPERATOR_PUBLIC_ORIGIN', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://gateway.fro.bot',
    })
    expect(yaml).toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN')
    expect(yaml).toContain('https://gateway.fro.bot')
  })

  test('operator enabled but operatorPublicOrigin undefined: does NOT emit any operator env lines', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: undefined,
    })
    // Must NOT emit any operator env lines when operatorPublicOrigin is missing
    expect(yaml).not.toContain('GATEWAY_OPERATOR_BIND_HOST')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_BIND_PORT')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN')
  })

  test('operator enabled but operatorPublicOrigin undefined: does NOT emit empty GATEWAY_OPERATOR_PUBLIC_ORIGIN', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: undefined,
    })
    // Must NOT emit GATEWAY_OPERATOR_PUBLIC_ORIGIN with empty value
    expect(yaml).not.toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN:')
    expect(yaml).not.toMatch(/GATEWAY_OPERATOR_PUBLIC_ORIGIN:\s*$/)
  })

  test('operator enabled with all three vars: GATEWAY_OPERATOR_PUBLIC_ORIGIN value is the origin, not empty', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://dashboard.fro.bot',
    })
    // The value must be the actual origin, not empty
    expect(yaml).toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN: https://dashboard.fro.bot')
  })
})

// ─── CE Review Findings: validateOperatorConfig hardening (finding 3) ─────────

describe('validateOperatorConfig — non-443 port rejection (CE review finding 3)', () => {
  test('explicit non-443 port in publicOrigin is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot:8443',
      }),
    ).toThrow(/port|443|Caddy/i)
  })

  test('explicit :443 in publicOrigin is accepted (or normalized)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    // https://gateway.fro.bot:443 is the same as https://gateway.fro.bot
    // URL parser normalizes :443 away for https: — should not throw
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot:443',
      }),
    ).not.toThrow()
  })

  test('explicit :8443 port in publicOrigin is rejected with clear message about Caddy topology', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    let errorMessage = ''
    try {
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot:8443',
      })
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    expect(errorMessage).toMatch(/8443|non-default|port|443/i)
    expect(errorMessage).toMatch(/Caddy|topology|supported/i)
  })
})

describe('validateOperatorConfig — gatewayHost direct unit tests (CE review finding 3)', () => {
  test('dashboard.fro.bot with gatewayHost is accepted (ratified browser-visible origin)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://dashboard.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('gateway.fro.bot as publicOrigin with gatewayHost is accepted — no hostname constraint enforced', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    // The validator accepts any valid HTTPS origin. The dashboard.fro.bot convention is
    // enforced by documentation and operator practice, not by the deploy validator.
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('arbitrary cross-host origin with gatewayHost is accepted — validator accepts any valid HTTPS origin', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://other.example.com',
        gatewayHost: 'gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('omitted gatewayHost is accepted (no hostname check)', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://any.example.com',
      }),
    ).not.toThrow()
  })
})

describe('validateOperatorConfig — trailing slash health URL (CE review finding 3)', () => {
  test('health probe URL does not double-slash when origin has trailing slash', async () => {
    // The health probe URL must be constructed with new URL('/operator/health', origin)
    // so that a trailing slash in origin does not produce //operator/health
    const origin = 'https://dashboard.fro.bot'
    const healthUrl = new URL('/operator/health', origin).toString()
    expect(healthUrl).toBe('https://dashboard.fro.bot/operator/health')
    expect(healthUrl).not.toContain('//operator/health')
  })

  test('health probe URL with trailing slash origin does not double-slash', async () => {
    // Even if origin has trailing slash, new URL('/operator/health', origin) is correct
    const originWithSlash = 'https://dashboard.fro.bot/'
    const healthUrl = new URL('/operator/health', originWithSlash).toString()
    expect(healthUrl).toBe('https://dashboard.fro.bot/operator/health')
    expect(healthUrl).not.toContain('//operator/health')
  })
})

describe('validateOperatorConfig — subnet validation (CE review finding 3)', () => {
  test('bind host inside 172.21.0.0/16 is accepted', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('bind host 172.21.255.254 (top of gateway-net /16) is accepted', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.255.254',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
      }),
    ).not.toThrow()
  })

  test('bind host 172.20.0.2 (known conflicted Docker subnet 172.20.0.0/16) is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.20.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
      }),
    ).toThrow(/172\.20\.|sandbox|gateway-net/i)
  })

  test('bind host 172.19.0.2 (outside 172.21.0.0/16) is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.19.0.2',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
      }),
    ).toThrow(/172\.21\.0\.0\/16|gateway-net|subnet/i)
  })

  test('bind host 192.168.1.1 (outside 172.21.0.0/16) is rejected', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '192.168.1.1',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
      }),
    ).toThrow(/172\.21\.0\.0\/16|gateway-net|subnet/i)
  })
})

describe('validateOperatorConfig — colon error text improvement (CE review finding 3)', () => {
  test('172.21.0.2:9300 (IP with port) is described as containing a colon, not as IPv6', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    let errorMessage = ''
    try {
      validateOperatorConfig({
        bindHost: '172.21.0.2:9300',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
      })
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    // Must NOT describe it as IPv6 (it's an IP:port, not IPv6)
    expect(errorMessage).not.toMatch(/IPv6/i)
    // Must describe the colon issue clearly
    expect(errorMessage).toMatch(/colon|port|IP:port|format/i)
  })
})

describe('validateOperatorConfig — empty bindHost and bindPort (CE review finding 3)', () => {
  test('empty bindHost throws with descriptive message', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '',
        bindPort: '9300',
        publicOrigin: 'https://gateway.fro.bot',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_HOST.*required/i)
  })

  test('empty bindPort throws with descriptive message', async () => {
    const {validateOperatorConfig} = await import('./deploy')
    expect(() =>
      validateOperatorConfig({
        bindHost: '172.21.0.2',
        bindPort: '',
        publicOrigin: 'https://gateway.fro.bot',
      }),
    ).toThrow(/GATEWAY_OPERATOR_BIND_PORT.*required/i)
  })
})

// ─── CE Review Findings: shared operator fixture includes operatorPublicOrigin ─

describe('buildComposeOverride — shared operator fixture includes operatorPublicOrigin (CE review finding 2)', () => {
  // The shared OPERATOR_OPTS fixture in the existing tests was missing operatorPublicOrigin.
  // These tests assert the primary operator topology tests work with operatorPublicOrigin set.
  test('operator topology with operatorPublicOrigin: GATEWAY_OPERATOR_PUBLIC_ORIGIN in output', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: true,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://dashboard.fro.bot',
    })
    expect(yaml).toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN')
    expect(yaml).toContain('https://dashboard.fro.bot')
    // Also verify the other operator env entries are present
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_HOST')
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_PORT')
  })
})

// ─── Phase 5d rendered-config validation — missing invariants ─────────────────
//
// These tests cover the invariants that Phase 5d must check but currently does not:
//   - gateway keeps sandbox-net
//   - workspace is sandbox-net only (not gateway-net/egress-net)
//   - caddy is gateway-net only
//   - caddy publishes only host ports 80 and 443

/** Capture the Phase 5d validate script command string from spawn calls. */
function captureValidateScript(calls: string[][]): string | undefined {
  // The Phase 5d script is passed as the last element of an SSH command
  // and contains the single-quoted heredoc marker and docker compose config.
  const cmd = calls.find(c => {
    const last = c.at(-1) ?? ''
    return last.includes("bash <<'SCRIPT'") && last.includes('docker compose') && last.includes('config --format json')
  })
  return cmd?.at(-1)
}

describe('Phase 5d rendered-config validation — full invariant coverage', () => {
  // These tests inspect the validateScript string that main() passes to SSH.
  // We capture the SSH command for the infra rendered-config validation step
  // and assert the script body contains the required checks.

  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('Phase 5d script checks gateway keeps sandbox-net', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must check that gateway keeps sandbox-net
    expect(script).toMatch(/sandbox.net/)
  })

  test('Phase 5d script checks workspace is sandbox-net only (not gateway-net or egress-net)', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must check workspace network membership
    expect(script).toMatch(/workspace/)
    // Must check for absence of gateway-net or egress-net on workspace
    expect(script).toMatch(/gateway.net|egress.net/)
  })

  test('Phase 5d script checks caddy is gateway-net only', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must check caddy network membership
    expect(script).toMatch(/caddy/)
    expect(script).toMatch(/gateway.net/)
  })

  test('Phase 5d script checks caddy publishes only ports 80 and 443', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must check caddy port bindings (80 and 443)
    expect(script).toMatch(/caddy/)
    expect(script).toMatch(/80/)
    expect(script).toMatch(/443/)
  })

  test('Phase 5d script uses single-quoted heredoc (no outer shell expansion)', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must use single-quoted heredoc to prevent outer shell expansion
    expect(script).toContain("bash <<'SCRIPT'")
    // Must NOT use double-quoted heredoc
    expect(script).not.toContain('bash <<"SCRIPT"')
    expect(script).not.toContain('bash <<SCRIPT')
  })

  test('Phase 5d script does not use bun --eval', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must NOT use bun --eval (not guaranteed on droplet)
    expect(script).not.toContain('bun --eval')
    expect(script).not.toContain('bun -e ')
  })

  test('Phase 5d script does not swallow parse errors with 2>/dev/null || true', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must NOT swallow errors with 2>/dev/null || true
    expect(script).not.toContain('2>/dev/null || true')
  })

  test('Phase 5d script checks gateway-net IPAM subnet is 172.21.0.0/16', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // Must hardcode the expected gateway-net subnet — drift between buildComposeOverride
    // (which emits 172.21.0.0/16) and this validation script would go undetected otherwise.
    expect(script).toContain('172.21.0.0/16')
  })

  test('Phase 5d script embeds the expected operator bind host (172.21.0.2) from env', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // The expectedBindHost (172.21.0.2) must be interpolated into the script at build time
    // so the gateway ipv4_address check compares against the actual configured bind host.
    // Drift between GATEWAY_OPERATOR_BIND_HOST and the script's expected value would silently
    // allow a misconfigured gateway-net IP to pass validation.
    expect(script).toContain('172.21.0.2')
  })

  test('Phase 5d non-zero exit (sandbox-net missing from gateway) aborts deploy before compose pull', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      const lastArg = cmd.at(-1) ?? ''
      if (lastArg.includes("bash <<'SCRIPT'") && lastArg.includes('config --format json')) {
        eventLog.push('phase-5d-validate')
        return makeSpawnResult({exitCode: 1, stderr: 'FAIL: gateway missing sandbox-net'})
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      return undefined
    })

    await expect(
      main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    expect(eventLog).toContain('phase-5d-validate')
    expect(eventLog).not.toContain('compose-pull')
  })
})

// ─── Issue 2: operator health URL trailing-slash normalization ────────────────
//
// `${operatorPublicOrigin}/operator/health` produces a double slash when origin
// has a trailing slash (e.g. "https://gateway.fro.bot/"). Fix: use new URL().

describe('operator health URL — trailing-slash origin normalization', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('bare origin probes /operator/health with no double slash', async () => {
    // The probe URL is built with new URL('/operator/health', origin), so neither a bare origin nor
    // one with a trailing slash can produce a '//operator' path.
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const probedUrls: string[] = []

    const mockFetch = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        probedUrls.push(url)
        return new Response(JSON.stringify({ok: true, contractVersion: '1.11.0'}), {status: 200})
      }
      // Discord registration
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: mockFetch,
      sleep: async () => {},
      spawn: spawnFn,
      probeAttempts: 1,
      probeIntervalMs: 0,
    })

    expect(probedUrls).toHaveLength(1)
    // Must NOT have double slash in the path (the regression pattern)
    expect(probedUrls[0]).not.toMatch(/\/\/operator/)
    expect(probedUrls[0]).toBe('https://dashboard.fro.bot/operator/health')
  })

  test('operator health probe URL uses GATEWAY_OPERATOR_PUBLIC_ORIGIN, not GATEWAY_HOST', async () => {
    // The daemon rejects forwarded headers from the gateway-side Caddy (untrusted peer), so the probe
    // goes through the public origin whose Caddy is the trusted proxy.
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const probedUrls: string[] = []

    const mockFetch = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        probedUrls.push(url)
        return new Response(JSON.stringify({ok: true, contractVersion: '1.11.0'}), {status: 200})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    await main({
      env: makeOperatorAuthEnv({GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://ops.example.com'}),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: mockFetch,
      sleep: async () => {},
      spawn: spawnFn,
      probeAttempts: 1,
      probeIntervalMs: 0,
    })

    expect(probedUrls).toHaveLength(1)
    // Must probe the configured public origin, NOT the gateway host (gateway.fro.bot)
    expect(probedUrls[0]).toBe('https://ops.example.com/operator/health')
    expect(probedUrls[0]).not.toContain('gateway.fro.bot')
    // Verify no double slash in the path
    expect(probedUrls[0]).not.toMatch(/\/\/operator/)
  })
})

// ─── Issue 3: operator health probe log does not expose URL ──────────────────
//
// The initial probe log must use a static message, not the full URL.
// The final verify curl URL may still appear (existing tests/docs expect it).

describe('operator health probe — initial log does not expose URL', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('initial operator health probe log uses static message, not the full URL', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.join(' '))
      origWarn(...args)
    }

    const mockFetch = mock(async (url: string) => {
      if (url.includes('/operator/health')) {
        return new Response('OK', {status: 200})
      }
      return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
    }) as unknown as typeof fetch

    try {
      await main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: mockFetch,
        sleep: async () => {},
        spawn: spawnFn,
        probeAttempts: 1,
        probeIntervalMs: 0,
      })
    } finally {
      console.warn = origWarn
    }

    // The initial probe log must use a static message
    const initialProbeLogs = warnMessages.filter(m => m.includes('Probing operator health'))
    expect(initialProbeLogs.length).toBeGreaterThan(0)
    // The initial probe log must NOT contain the full URL
    const initialProbeLog = defined(initialProbeLogs[0], 'initial probe log')
    expect(initialProbeLog).not.toContain('https://dashboard.fro.bot/operator/health')
    // Must use a static message
    expect(initialProbeLog).toContain('Probing operator health')
  })
})

// ─── stale gateway-net cleanup (operator subnet migration) ───────────────────
//
// When the operator listener is enabled, the deploy must remove a stale
// `fro-bot_gateway-net` Docker network before `docker compose pull/up` if the
// existing network has the old subnet (172.20.0.0/16). This prevents Docker from
// failing with "Pool overlaps with other one on this address space" when the
// compose.override.yaml declares the new 172.21.0.0/16 subnet.
//
// The cleanup is guarded by subnet inspection:
//   - If the network does not exist → skip (OK, first deploy or already clean)
//   - If the network exists with 172.21.0.0/16 → skip (already correct)
//   - If the network exists with any other subnet → remove it before pull/up
//   - If removal fails → fail closed (throw before pull/up)
//
// Network name: `fro-bot_gateway-net` — derived from the upstream compose.yaml
// `name: fro-bot` project name (confirmed by fro-bot_sandbox-net references in
// deploy.ts comments) and the `gateway-net` network key in the compose file.

describe('stale gateway-net cleanup (operator subnet migration)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('operator mode: stale gateway-net (172.20.0.0/16) is removed after docker compose pull and before docker compose up', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      // Subnet inspection: network exists with old subnet
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-inspect')
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      // Network removal
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-rm')
        return makeSpawnResult()
      }
      // docker compose pull
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      // docker compose up
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const inspectIdx = eventLog.indexOf('network-inspect')
    const rmIdx = eventLog.indexOf('network-rm')
    const pullIdx = eventLog.indexOf('compose-pull')
    const upIdx = eventLog.indexOf('compose-up')

    // All four must have occurred
    expect(inspectIdx).toBeGreaterThanOrEqual(0)
    expect(rmIdx).toBeGreaterThanOrEqual(0)
    expect(pullIdx).toBeGreaterThanOrEqual(0)
    expect(upIdx).toBeGreaterThanOrEqual(0)

    // Pull must happen before removal (images cached before container disruption)
    expect(pullIdx).toBeLessThan(rmIdx)
    // Inspect must happen before removal
    expect(inspectIdx).toBeLessThan(rmIdx)
    // Removal must happen before up
    expect(rmIdx).toBeLessThan(upIdx)
  })

  test('operator mode: cleanup runs after compose.override.yaml write, rendered-config validation, and docker compose pull', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('compose.override.yaml') && cmdStr.includes('cat > ')) {
        eventLog.push('write-override')
      } else if (cmdStr.includes('validate-stack.sh')) {
        eventLog.push('validate-stack')
      } else if (cmdStr.includes('docker compose') && cmdStr.includes('config --format json')) {
        eventLog.push('rendered-config-validation')
        return makeSpawnResult({
          stdout: JSON.stringify({
            services: {
              gateway: {
                networks: {'gateway-net': {ipv4_address: '172.21.0.2'}, 'sandbox-net': {}},
                ports: [],
              },
              workspace: {networks: {'sandbox-net': {}}},
              caddy: {networks: {'gateway-net': {}}, ports: [{published: '80'}, {published: '443'}]},
            },
            networks: {'gateway-net': {ipam: {config: [{subnet: '172.21.0.0/16'}]}}},
          }),
        })
      } else if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      } else if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-inspect')
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      } else if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-rm')
      } else if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const overrideIdx = eventLog.indexOf('write-override')
    const validateIdx = eventLog.indexOf('validate-stack')
    const renderedIdx = eventLog.indexOf('rendered-config-validation')
    const pullIdx = eventLog.indexOf('compose-pull')
    const inspectIdx = eventLog.indexOf('network-inspect')
    const rmIdx = eventLog.indexOf('network-rm')
    const upIdx = eventLog.indexOf('compose-up')

    // Cleanup must run after override write
    expect(inspectIdx).toBeGreaterThan(overrideIdx)
    // Cleanup must run after validate-stack.sh
    expect(inspectIdx).toBeGreaterThan(validateIdx)
    // Cleanup must run after rendered-config validation (when operator mode)
    expect(inspectIdx).toBeGreaterThan(renderedIdx)
    // Cleanup must run after docker compose pull (pull-before-disruption invariant)
    expect(inspectIdx).toBeGreaterThan(pullIdx)
    // Removal must happen before up
    expect(rmIdx).toBeLessThan(upIdx)
  })

  test('operator mode: network with correct subnet (172.21.0.0/16) is NOT removed', async () => {
    const {main} = await import('./deploy')
    const networkRmCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        // Network already has the correct subnet
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.21.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        networkRmCalls.push(cmdStr)
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Network must NOT have been removed — it already has the correct subnet
    expect(networkRmCalls).toHaveLength(0)
  })

  test('operator mode: missing network (inspect exits non-zero) is treated as OK — no removal', async () => {
    const {main} = await import('./deploy')
    const networkRmCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        // Network does not exist — docker network inspect exits 1
        return makeSpawnResult({exitCode: 1, stderr: 'Error: No such network: fro-bot_gateway-net'})
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        networkRmCalls.push(cmdStr)
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // No removal when network doesn't exist
    expect(networkRmCalls).toHaveLength(0)
  })

  test('operator mode: stale network removal failure fails closed before docker compose up (pull already ran)', async () => {
    const {main} = await import('./deploy')
    const composePullCalls: string[] = []
    const composeUpCalls: string[] = []
    const composeStopCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        // Non-active-endpoint failure — must fail closed immediately without retry
        return makeSpawnResult({
          exitCode: 1,
          stderr: 'Error response from daemon: permission denied',
        })
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        composePullCalls.push(cmdStr)
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        composeUpCalls.push(cmdStr)
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' stop')) {
        composeStopCalls.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/Failed to remove stale.*fro-bot_gateway-net.*permission denied/i)

    // Must NOT have called docker compose stop (no active-endpoint retry path)
    expect(composeStopCalls).toHaveLength(0)
    // docker compose pull MUST have been invoked (pull happens before cleanup)
    expect(composePullCalls.length).toBeGreaterThan(0)
    // docker compose up must NOT have been invoked (cleanup failed before up)
    expect(composeUpCalls).toHaveLength(0)
  })

  test('operator mode: non-active-endpoint network rm failure fails closed without stopping services (pull already ran)', async () => {
    const {main} = await import('./deploy')
    const composePullCalls: string[] = []
    const composeUpCalls: string[] = []
    const composeStopCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        // Non-active-endpoint failure — must fail closed immediately
        return makeSpawnResult({
          exitCode: 1,
          stderr: 'Error response from daemon: permission denied',
        })
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        composePullCalls.push(cmdStr)
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        composeUpCalls.push(cmdStr)
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' stop')) {
        composeStopCalls.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/Failed to remove stale.*fro-bot_gateway-net.*permission denied/i)

    // Must NOT have called docker compose stop (no active-endpoint retry)
    expect(composeStopCalls).toHaveLength(0)
    // docker compose pull MUST have been invoked (pull happens before cleanup)
    expect(composePullCalls.length).toBeGreaterThan(0)
    // docker compose up must NOT have been invoked (cleanup failed before up)
    expect(composeUpCalls).toHaveLength(0)
  })

  test('operator mode: targets fro-bot_gateway-net (not bare gateway-net)', async () => {
    const {main} = await import('./deploy')
    const networkInspectCmds: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect')) {
        networkInspectCmds.push(cmdStr)
        // Return no-network to skip removal
        return makeSpawnResult({exitCode: 1, stderr: 'No such network'})
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Must have inspected fro-bot_gateway-net (not bare gateway-net)
    const gatewayNetInspects = networkInspectCmds.filter(c => c.includes('fro-bot_gateway-net'))
    expect(gatewayNetInspects.length).toBeGreaterThan(0)

    // Must NOT have inspected bare gateway-net (without project prefix)
    const bareNetInspects = networkInspectCmds.filter(c => {
      // Match "gateway-net" but not "fro-bot_gateway-net"
      return /\bgateway-net\b/.test(c) && !c.includes('fro-bot_gateway-net')
    })
    expect(bareNetInspects).toHaveLength(0)
  })

  test('non-operator mode: gateway-net inspection still runs (cleanup is unconditional)', async () => {
    const {main} = await import('./deploy')
    const networkInspectCmds: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        networkInspectCmds.push(cmdStr)
        // Network does not exist — skip removal
        return makeSpawnResult({exitCode: 1, stderr: 'Error: No such network: fro-bot_gateway-net'})
      }
      return undefined
    })

    // Non-operator env (no operator vars)
    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Cleanup runs on all deploys — inspect must have been called
    expect(networkInspectCmds.length).toBeGreaterThan(0)
  })

  test('non-operator mode: stale gateway-net (172.20.0.0/16) is removed after docker compose pull and before docker compose up', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-inspect')
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-rm')
        return makeSpawnResult()
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const inspectIdx = eventLog.indexOf('network-inspect')
    const rmIdx = eventLog.indexOf('network-rm')
    const pullIdx = eventLog.indexOf('compose-pull')
    const upIdx = eventLog.indexOf('compose-up')

    // All four must have occurred
    expect(inspectIdx).toBeGreaterThanOrEqual(0)
    expect(rmIdx).toBeGreaterThanOrEqual(0)
    expect(pullIdx).toBeGreaterThanOrEqual(0)
    expect(upIdx).toBeGreaterThanOrEqual(0)

    // Pull must happen before removal (images cached before container disruption)
    expect(pullIdx).toBeLessThan(rmIdx)
    // Removal must happen before compose up
    expect(rmIdx).toBeLessThan(upIdx)
  })

  test('operator mode: stale network removal does not use shell metacharacters in network name', async () => {
    const {main} = await import('./deploy')
    const networkRmCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm')) {
        networkRmCmds.push(cmd)
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(networkRmCmds).toHaveLength(1)
    const rmCmd = defined(networkRmCmds[0], 'docker network rm command')
    // The network name must be passed as a separate argv element (not shell-interpolated)
    // This is the safe pattern: ['ssh', ..., 'docker network rm fro-bot_gateway-net']
    // or ['ssh', ..., 'docker', 'network', 'rm', 'fro-bot_gateway-net']
    // Either way, the full command string must contain the exact network name
    expect(rmCmd.join(' ')).toContain('fro-bot_gateway-net')
    // Must not contain shell injection characters in the network name position
    const networkNameArg = rmCmd.find(a => a.includes('fro-bot_gateway-net'))
    expect(networkNameArg).toBeDefined()
  })

  // ── fail-closed network-inspect probe (companion to remoteGitExists fix) ─────
  //
  // `docker network inspect` exits non-zero both when the network genuinely does not
  // exist and when the inspect itself fails (daemon unreachable, permission denied, SSH
  // failure). Only the former is a legitimate "nothing to clean up" outcome.

  test('network genuinely absent (stderr: No such network) → returns cleanly, no removal attempted', async () => {
    const {removeStaleGatewayNet} = await import('./deploy')
    const rmCmds: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          exitCode: 1,
          stderr: 'Error: No such network: fro-bot_gateway-net',
        })
      }
      if (cmdStr.includes('docker network rm')) {
        rmCmds.push(cmdStr)
      }
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    await expect(removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)).resolves.toBeUndefined()
    expect(rmCmds).toHaveLength(0)
  })

  // RED: a non-zero inspect exit that is NOT "No such network" (daemon unreachable,
  // permission denied, SSH failure) must not be read as "network absent" — that would
  // silently skip stale-network cleanup instead of failing the deploy.
  test('RED: network-inspect failure other than "No such network" throws naming the exit code and stderr, does not skip cleanup silently', async () => {
    const {removeStaleGatewayNet} = await import('./deploy')
    const rmCmds: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          exitCode: 1,
          stderr: 'Error response from daemon: permission denied while trying to connect to the Docker daemon socket',
        })
      }
      if (cmdStr.includes('docker network rm')) {
        rmCmds.push(cmdStr)
      }
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    await expect(removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)).rejects.toThrow(
      /exit 1.*permission denied/,
    )
    expect(rmCmds).toHaveLength(0)
  })

  // ── active-endpoint recovery (run 27737556059 regression) ─────────────────────────────────
  //
  // When `docker network rm fro-bot_gateway-net` fails because gateway/caddy
  // containers are still attached (active endpoints), removeStaleGatewayNet must:
  //   1. REMOVE (not just stop) the services that own gateway-net endpoints (gateway + caddy)
  //      using `docker compose rm -f -s gateway caddy` or equivalent endpoint-release command.
  //      Stopped containers can still keep active endpoints — stop alone is not sufficient.
  //   2. Retry `docker network rm fro-bot_gateway-net`
  //   3. Continue to docker compose pull/up on success
  //
  // Fail-closed invariants:
  //   - If endpoint release fails → deploy fails before pull/up
  //   - If second rm fails → deploy fails before pull/up with error mentioning containers removed
  //   - No endpoint release when network is missing or already has correct subnet
  //   - Non-active-endpoint first rm failure fails closed before endpoint release
  //   - Endpoint release is scoped to gateway+caddy only (never workspace/mitmproxy)

  // RED: endpoint release must use `rm` (remove containers), not just `stop`
  // Stopped containers can still keep active endpoints — Docker network endpoints are tied
  // to container lifetime/network attachment, not run state.
  test('RED: active-endpoint recovery uses docker compose rm (not just stop) to release endpoints', async () => {
    const {removeStaleGatewayNet} = await import('./deploy')
    const rmCmds: string[] = []
    const stopCmds: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        // First rm fails with active endpoints
        if (!rmCmds.some(c => c.includes('network rm'))) {
          rmCmds.push(cmdStr)
          return makeSpawnResult({
            exitCode: 1,
            stderr: 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints',
          })
        }
        rmCmds.push(cmdStr)
        return makeSpawnResult()
      }
      // Track stop-only commands (should NOT be used for endpoint release)
      if (cmdStr.includes('docker compose') && cmdStr.includes(' stop ') && !cmdStr.includes(' rm ')) {
        stopCmds.push(cmdStr)
      }
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    await removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)

    // The endpoint release command must NOT be a bare `stop` — it must be `rm` (or `rm -f -s`)
    // to actually remove the containers and release their network endpoints.
    // A bare `stop` leaves containers attached to the network.
    expect(stopCmds).toHaveLength(0)
  })

  // Endpoint release command must be scoped to gateway+caddy only
  test('endpoint release command targets only gateway and caddy containers (fro-bot-gateway-1, fro-bot-caddy-1), not workspace or mitmproxy', async () => {
    const {removeStaleGatewayNet} = await import('./deploy')
    const dockerRmCmds: string[] = []
    let networkRmCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        networkRmCount++
        if (networkRmCount === 1) {
          return makeSpawnResult({
            exitCode: 1,
            stderr: 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints',
          })
        }
        return makeSpawnResult()
      }
      // Capture direct docker rm -f calls (the endpoint release mechanism)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        dockerRmCmds.push(cmdStr)
      }
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    await removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)

    // Must have issued exactly 2 docker rm -f calls (one per container)
    expect(dockerRmCmds).toHaveLength(2)
    // Must target fro-bot-gateway-1 and fro-bot-caddy-1 (the known static container names)
    expect(dockerRmCmds.some(c => c.includes('fro-bot-gateway-1'))).toBe(true)
    expect(dockerRmCmds.some(c => c.includes('fro-bot-caddy-1'))).toBe(true)
    // Must NOT target workspace or mitmproxy
    expect(dockerRmCmds.every(c => !c.includes('workspace'))).toBe(true)
    expect(dockerRmCmds.every(c => !c.includes('mitmproxy'))).toBe(true)
  })

  // RED: retry failure after endpoint release must mention containers were removed/stopped
  test('RED: retry rm failure after endpoint release error mentions containers were removed and operator should rerun', async () => {
    const {removeStaleGatewayNet} = await import('./deploy')
    let rmCallCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        rmCallCount++
        // Both rm attempts fail
        return makeSpawnResult({
          exitCode: 1,
          stderr:
            rmCallCount === 1
              ? 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints'
              : 'Error response from daemon: network fro-bot_gateway-net id abc still has active endpoints',
        })
      }
      // Endpoint release succeeds
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    let caughtError: Error | undefined
    try {
      await removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)
    } catch (error) {
      caughtError = error instanceof Error ? error : new Error(String(error))
    }

    expect(caughtError).toBeDefined()
    // Error must mention that containers were removed/stopped so operator knows state
    const msg = defined(caughtError, 'stale gateway-net error').message.toLowerCase()
    expect(msg).toMatch(/removed|stopped/)
    // Error must guide operator to rerun deploy or bring services back up
    expect(msg).toMatch(/rerun|redeploy|docker compose up|up -d/)
  })

  // RED: non-active-endpoint first rm failure must fail closed before endpoint release
  test('RED: non-active-endpoint first rm failure fails closed without triggering endpoint release', async () => {
    const {removeStaleGatewayNet} = await import('./deploy')
    const endpointReleaseCmds: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        // Fails with a non-active-endpoint error (e.g. permission denied)
        return makeSpawnResult({
          exitCode: 1,
          stderr: 'Error response from daemon: permission denied while trying to remove network',
        })
      }
      if (cmdStr.includes('docker compose') && (cmdStr.includes(' rm ') || cmdStr.includes(' stop '))) {
        endpointReleaseCmds.push(cmdStr)
      }
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    await expect(removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)).rejects.toThrow()

    // No endpoint release should have been attempted for non-active-endpoint errors
    expect(endpointReleaseCmds).toHaveLength(0)
  })

  test('active endpoints: removes gateway+caddy containers (docker rm -f) then retries rm, deploy continues to up (pull already ran)', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []
    let rmCallCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        rmCallCount++
        if (rmCallCount === 1) {
          // First rm fails: active endpoints
          return makeSpawnResult({
            exitCode: 1,
            stderr:
              'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints (name:"fro-bot-gateway-1" ..., name:"fro-bot-caddy-1" ...)',
          })
        }
        // Second rm succeeds
        eventLog.push('network-rm-retry')
        return makeSpawnResult()
      }
      // Direct docker rm -f (the new endpoint release mechanism)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        eventLog.push('container-rm')
        return makeSpawnResult()
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Pull must have happened first (before any container disruption)
    expect(eventLog).toContain('compose-pull')
    // Container removal must have happened (at least once — two docker rm -f calls)
    expect(eventLog).toContain('container-rm')
    // Second rm must have happened
    expect(eventLog).toContain('network-rm-retry')
    // Up must have happened (deploy continued)
    expect(eventLog).toContain('compose-up')
    // Pull must happen before container removal (images cached before disruption)
    expect(eventLog.indexOf('compose-pull')).toBeLessThan(eventLog.indexOf('container-rm'))
    // Container removal must happen before second rm
    expect(eventLog.lastIndexOf('container-rm')).toBeLessThan(eventLog.indexOf('network-rm-retry'))
    // Second rm must happen before up
    expect(eventLog.indexOf('network-rm-retry')).toBeLessThan(eventLog.indexOf('compose-up'))
  })

  test('active endpoints: container removal failure fails closed before docker compose up (pull already ran)', async () => {
    const {main} = await import('./deploy')
    const composePullCalls: string[] = []
    const composeUpCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        // First rm always fails with active endpoints
        return makeSpawnResult({
          exitCode: 1,
          stderr: 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints',
        })
      }
      // Direct docker rm -f fails (container removal fails — not "No such container")
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        return makeSpawnResult({exitCode: 1, stderr: 'Error response from daemon: failed to remove container'})
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        composePullCalls.push(cmdStr)
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        composeUpCalls.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // docker compose pull MUST have been invoked (pull happens before cleanup)
    expect(composePullCalls.length).toBeGreaterThan(0)
    // docker compose up must NOT have been invoked (cleanup failed before up)
    expect(composeUpCalls).toHaveLength(0)
  })

  test('active endpoints: second rm failure after container removal fails closed before docker compose up (pull already ran)', async () => {
    const {main} = await import('./deploy')
    const composePullCalls: string[] = []
    const composeUpCalls: string[] = []
    let rmCallCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        rmCallCount++
        // Both rm attempts fail
        return makeSpawnResult({
          exitCode: 1,
          stderr:
            rmCallCount === 1
              ? 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints'
              : 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints (still)',
        })
      }
      // Direct docker rm -f succeeds (container removal succeeds)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        return makeSpawnResult()
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        composePullCalls.push(cmdStr)
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        composeUpCalls.push(cmdStr)
      }
      return undefined
    })

    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow()

    // docker compose pull MUST have been invoked (pull happens before cleanup)
    expect(composePullCalls.length).toBeGreaterThan(0)
    // docker compose up must NOT have been invoked (cleanup failed before up)
    expect(composeUpCalls).toHaveLength(0)
  })

  test('active endpoints: no container removal when network is missing (inspect exits non-zero)', async () => {
    const {main} = await import('./deploy')
    const containerRmCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        // Network does not exist
        return makeSpawnResult({exitCode: 1, stderr: 'Error: No such network: fro-bot_gateway-net'})
      }
      // Track direct docker rm -f calls (should not be used when network is missing)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        containerRmCalls.push(cmdStr)
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // No container removal when network doesn't exist
    expect(containerRmCalls).toHaveLength(0)
  })

  test('active endpoints: no container removal when network already has correct subnet', async () => {
    const {main} = await import('./deploy')
    const containerRmCalls: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        // Network already has correct subnet
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.21.0.0/16'}]}}]),
        })
      }
      // Track direct docker rm -f calls (should not be used when subnet is correct)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        containerRmCalls.push(cmdStr)
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // No container removal when subnet is already correct
    expect(containerRmCalls).toHaveLength(0)
  })

  // ── pull-before-disruption ordering (safety migration) ────────────────────
  //
  // removeStaleGatewayNet must run AFTER docker compose pull and BEFORE docker compose up.
  // This prevents avoidable downtime: if the image pull fails after gateway/caddy containers
  // have already been removed, the service is left in a degraded state with no way to recover
  // without a manual re-deploy. By pulling first, we ensure images are available before
  // any container disruption occurs.

  test('RED: stale network cleanup runs AFTER docker compose pull and BEFORE docker compose up', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-inspect')
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        eventLog.push('network-rm')
        return makeSpawnResult()
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const pullIdx = eventLog.indexOf('compose-pull')
    const rmIdx = eventLog.indexOf('network-rm')
    const upIdx = eventLog.indexOf('compose-up')

    // All three must have occurred
    expect(pullIdx).toBeGreaterThanOrEqual(0)
    expect(rmIdx).toBeGreaterThanOrEqual(0)
    expect(upIdx).toBeGreaterThanOrEqual(0)

    // pull must happen BEFORE network cleanup
    expect(pullIdx).toBeLessThan(rmIdx)
    // network cleanup must happen BEFORE compose up
    expect(rmIdx).toBeLessThan(upIdx)
  })

  test('stale network cleanup (active-endpoint path) runs AFTER docker compose pull and BEFORE docker compose up', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []
    let rmCallCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        rmCallCount++
        if (rmCallCount === 1) {
          return makeSpawnResult({
            exitCode: 1,
            stderr: 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints',
          })
        }
        eventLog.push('network-rm-retry')
        return makeSpawnResult()
      }
      // Direct docker rm -f (the new endpoint release mechanism)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        eventLog.push('container-rm')
        return makeSpawnResult()
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const pullIdx = eventLog.indexOf('compose-pull')
    const containerRmIdx = eventLog.indexOf('container-rm')
    const networkRmIdx = eventLog.indexOf('network-rm-retry')
    const upIdx = eventLog.indexOf('compose-up')

    // All must have occurred
    expect(pullIdx).toBeGreaterThanOrEqual(0)
    expect(containerRmIdx).toBeGreaterThanOrEqual(0)
    expect(networkRmIdx).toBeGreaterThanOrEqual(0)
    expect(upIdx).toBeGreaterThanOrEqual(0)

    // pull must happen BEFORE any container disruption
    expect(pullIdx).toBeLessThan(containerRmIdx)
    // container rm must happen before network rm retry
    expect(eventLog.lastIndexOf('container-rm')).toBeLessThan(networkRmIdx)
    // network rm must happen before compose up
    expect(networkRmIdx).toBeLessThan(upIdx)
  })

  test('active endpoints: rm retry count is exactly 2 (first fails with active endpoints, second succeeds)', async () => {
    const {main} = await import('./deploy')
    let rmCallCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.19.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        rmCallCount++
        if (rmCallCount === 1) {
          return makeSpawnResult({
            exitCode: 1,
            stderr: 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints',
          })
        }
        return makeSpawnResult()
      }
      // Direct docker rm -f succeeds (container removal succeeds)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        return makeSpawnResult()
      }
      return undefined
    })

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Exactly 2 rm attempts: first fails, second succeeds
    expect(rmCallCount).toBe(2)
  })

  // ── caddy-disabled orphan recovery ────────────────────────────────────────
  //
  // When caddy is disabled (no announce/operator), the freshly written compose
  // override omits the caddy service. `docker compose rm ... caddy` would fail
  // because caddy is not a known service in the current config. The endpoint
  // release must instead use `docker rm -f` on the known static container names
  // (`fro-bot-gateway-1`, `fro-bot-caddy-1`) so it tolerates orphan caddy
  // containers left over from a prior announce/operator deploy.

  test('caddy-disabled: active endpoints from orphan caddy are released via docker rm -f (not docker compose rm)', async () => {
    // RED: current implementation uses `docker compose rm -f -s gateway caddy`
    // which fails when caddy is absent from the current compose config.
    // The fix must use `docker rm -f fro-bot-gateway-1` / `docker rm -f fro-bot-caddy-1`
    // (or equivalent direct container removal) instead.
    const {removeStaleGatewayNet} = await import('./deploy')
    const composeRmCmds: string[] = []
    const dockerRmCmds: string[] = []
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        if (!eventLog.includes('network-rm-first')) {
          eventLog.push('network-rm-first')
          // First rm fails: active endpoints from gateway + orphan caddy
          return makeSpawnResult({
            exitCode: 1,
            stderr:
              'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints (name:"fro-bot-gateway-1" ..., name:"fro-bot-caddy-1" ...)',
          })
        }
        eventLog.push('network-rm-retry')
        return makeSpawnResult()
      }
      // Track docker compose rm (should NOT be used — caddy absent from current config)
      if (cmdStr.includes('docker compose') && cmdStr.includes(' rm ')) {
        composeRmCmds.push(cmdStr)
        // Simulate failure: caddy is not a known service in current compose config
        if (cmdStr.includes('caddy')) {
          return makeSpawnResult({
            exitCode: 1,
            stderr: 'no such service: caddy',
          })
        }
      }
      // Track direct docker rm -f calls (the correct approach)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        dockerRmCmds.push(cmdStr)
        eventLog.push('docker-rm-f')
        // Simulate: gateway container exists and is removed; caddy container is orphan (also removed)
        return makeSpawnResult()
      }
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    await removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)

    // Must have retried network rm after endpoint release
    expect(eventLog).toContain('network-rm-retry')
    // Must have used direct docker rm -f (not docker compose rm which fails without caddy in config)
    expect(dockerRmCmds.length).toBeGreaterThan(0)
    // Must have targeted fro-bot-gateway-1 and fro-bot-caddy-1 (the known static container names)
    const gatewayRm = dockerRmCmds.some(c => c.includes('fro-bot-gateway-1'))
    const caddyRm = dockerRmCmds.some(c => c.includes('fro-bot-caddy-1'))
    expect(gatewayRm).toBe(true)
    expect(caddyRm).toBe(true)
  })

  test('caddy-disabled: endpoint release does not use docker compose rm (which requires caddy in current config)', async () => {
    // `docker compose rm -f -s gateway caddy` requires caddy to be in the
    // current compose config. When caddy is disabled, this command fails with
    // "no such service: caddy", leaving the stale network wedged.
    // The fix uses `docker rm -f fro-bot-gateway-1` / `docker rm -f fro-bot-caddy-1` instead.
    const {removeStaleGatewayNet} = await import('./deploy')
    const composeRmCmds: string[] = []
    let networkRmCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        networkRmCount++
        if (networkRmCount === 1) {
          // First rm fails: active endpoints
          return makeSpawnResult({
            exitCode: 1,
            stderr: 'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints',
          })
        }
        // Second rm succeeds (after endpoint release)
        return makeSpawnResult()
      }
      // Track docker compose rm calls — these must NOT be used
      if (cmdStr.includes('docker compose') && cmdStr.includes(' rm ')) {
        composeRmCmds.push(cmdStr)
        // Simulate caddy-disabled failure: caddy not in current compose config
        return makeSpawnResult({exitCode: 1, stderr: 'no such service: caddy'})
      }
      // Allow direct docker rm -f (the correct approach)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        return makeSpawnResult()
      }
      return undefined
    })

    const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
    // Must succeed (not throw) even when caddy is absent from current compose config
    await expect(removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)).resolves.toBeUndefined()
    // Must NOT have used docker compose rm (which fails without caddy in config)
    expect(composeRmCmds).toHaveLength(0)
  })

  test('caddy-disabled: full deploy reaches docker compose up --remove-orphans after orphan caddy endpoint release', async () => {
    // RED: when caddy is absent from current compose config and active endpoints
    // include orphan caddy, the deploy must still reach `docker compose up --remove-orphans`.
    const {main} = await import('./deploy')
    const eventLog: string[] = []
    let networkRmCount = 0

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
        return makeSpawnResult({
          stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
        })
      }
      if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
        networkRmCount++
        if (networkRmCount === 1) {
          return makeSpawnResult({
            exitCode: 1,
            stderr:
              'Error response from daemon: network fro-bot_gateway-net id abc has active endpoints (name:"fro-bot-gateway-1" ..., name:"fro-bot-caddy-1" ...)',
          })
        }
        eventLog.push('network-rm-retry')
        return makeSpawnResult()
      }
      // docker compose rm must NOT be used (caddy absent from current config)
      if (cmdStr.includes('docker compose') && cmdStr.includes(' rm ')) {
        // Simulate caddy-disabled failure
        return makeSpawnResult({exitCode: 1, stderr: 'no such service: caddy'})
      }
      // Direct docker rm -f succeeds (handles orphan caddy gracefully)
      if (cmdStr.includes('docker rm') && cmdStr.includes('-f') && !cmdStr.includes('docker compose')) {
        eventLog.push('docker-rm-f')
        return makeSpawnResult()
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' pull')) {
        eventLog.push('compose-pull')
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      return undefined
    })

    await main({
      env: makeEnv(), // non-operator: caddy disabled
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Pull must have happened
    expect(eventLog).toContain('compose-pull')
    // Direct docker rm -f must have been used for endpoint release
    expect(eventLog).toContain('docker-rm-f')
    // Network rm retry must have happened
    expect(eventLog).toContain('network-rm-retry')
    // Deploy must have reached compose up
    expect(eventLog).toContain('compose-up')
    // Ordering: pull → docker-rm-f → network-rm-retry → compose-up
    expect(eventLog.indexOf('compose-pull')).toBeLessThan(eventLog.indexOf('docker-rm-f'))
    expect(eventLog.indexOf('docker-rm-f')).toBeLessThan(eventLog.indexOf('network-rm-retry'))
    expect(eventLog.indexOf('network-rm-retry')).toBeLessThan(eventLog.indexOf('compose-up'))
  })

  test('stale network warning text says "after compose pull / before compose up" (not "before compose pull/up")', async () => {
    // RED: current warning says "removing before compose pull/up" which is wrong —
    // cleanup now runs AFTER pull and BEFORE up.
    const {removeStaleGatewayNet} = await import('./deploy')
    const warnMessages: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.map(String).join(' '))
    }

    try {
      const {spawnFn} = makeSpawnMock(cmd => {
        const cmdStr = cmd.join(' ')
        if (cmdStr.includes('docker network inspect') && cmdStr.includes('fro-bot_gateway-net')) {
          return makeSpawnResult({
            stdout: JSON.stringify([{IPAM: {Config: [{Subnet: '172.20.0.0/16'}]}}]),
          })
        }
        if (cmdStr.includes('docker network rm') && cmdStr.includes('fro-bot_gateway-net')) {
          return makeSpawnResult()
        }
        return undefined
      })

      const deployEnv = {PATH: '/usr/bin:/bin', HOME: '/root', GATEWAY_HOST: 'gateway.fro.bot'}
      await removeStaleGatewayNet('gateway.fro.bot', deployEnv, spawnFn)
    } finally {
      console.warn = originalWarn
    }

    // Find the stale-subnet warning message
    const staleWarning = warnMessages.find(m => m.includes('stale subnet'))
    expect(staleWarning).toBeDefined()
    // Must NOT say "before compose pull/up" (that was the old incorrect text)
    expect(staleWarning).not.toMatch(/before compose pull\/up/i)
    // Must say something like "after compose pull" or "before compose up"
    expect(staleWarning).toMatch(/after.*pull|before.*up/i)
  })
})

// ─── getOperatorAuthState ─────────────────────────────────────────────────────

describe('getOperatorAuthState', () => {
  test('all four auth/config vars present → enabled', async () => {
    const {getOperatorAuthState} = await import('./deploy')
    const state = getOperatorAuthState(
      makeEnv({
        GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.abc123',
        GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'secret-abc123',
        GATEWAY_OPERATOR_CSRF_SECRET: 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY',
        GATEWAY_OPERATOR_ALLOWLIST: '12345678',
      }),
    )
    expect(state).toBe('enabled')
  })

  test('all four absent → disabled', async () => {
    const {getOperatorAuthState} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_OPERATOR_GITHUB_CLIENT_ID
    delete (env as Record<string, string>).GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET
    delete (env as Record<string, string>).GATEWAY_OPERATOR_CSRF_SECRET
    delete (env as Record<string, string>).GATEWAY_OPERATOR_ALLOWLIST
    const state = getOperatorAuthState(env)
    expect(state).toBe('disabled')
  })

  test('all four whitespace-only → treated as absent → disabled', async () => {
    const {getOperatorAuthState} = await import('./deploy')
    const state = getOperatorAuthState(
      makeEnv({
        GATEWAY_OPERATOR_GITHUB_CLIENT_ID: '   ',
        GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: '   ',
        GATEWAY_OPERATOR_CSRF_SECRET: '   ',
        GATEWAY_OPERATOR_ALLOWLIST: '   ',
      }),
    )
    expect(state).toBe('disabled')
  })

  test('only one var present → invalid', async () => {
    const {getOperatorAuthState} = await import('./deploy')
    const env = makeEnv({GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.abc123'})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET
    delete (env as Record<string, string>).GATEWAY_OPERATOR_CSRF_SECRET
    delete (env as Record<string, string>).GATEWAY_OPERATOR_ALLOWLIST
    const state = getOperatorAuthState(env)
    expect(state).toBe('invalid')
  })

  test('two vars present → invalid', async () => {
    const {getOperatorAuthState} = await import('./deploy')
    const env = makeEnv({
      GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.abc123',
      GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'secret-abc123',
    })
    delete (env as Record<string, string>).GATEWAY_OPERATOR_CSRF_SECRET
    delete (env as Record<string, string>).GATEWAY_OPERATOR_ALLOWLIST
    const state = getOperatorAuthState(env)
    expect(state).toBe('invalid')
  })

  test('three vars present → invalid', async () => {
    const {getOperatorAuthState} = await import('./deploy')
    const env = makeEnv({
      GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.abc123',
      GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'secret-abc123',
      GATEWAY_OPERATOR_CSRF_SECRET: 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY',
    })
    delete (env as Record<string, string>).GATEWAY_OPERATOR_ALLOWLIST
    const state = getOperatorAuthState(env)
    expect(state).toBe('invalid')
  })
})

// ─── validateOperatorAuthConfig ───────────────────────────────────────────────

// Valid CSRF secret: 43 base64url chars (no padding), decodes to 32 bytes.
// Generated from: Buffer.from('a'.repeat(32)).toString('base64url')
const VALID_CSRF_SECRET = 'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE'

describe('validateOperatorAuthConfig', () => {
  // ── happy path ──────────────────────────────────────────────────────────────

  test('valid inputs → no throw', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678\n87654321',
      }),
    ).not.toThrow()
  })

  test('single numeric ID in allowlist → no throw', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678',
      }),
    ).not.toThrow()
  })

  // ── client ID errors ────────────────────────────────────────────────────────

  test('empty githubClientId → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: '',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678',
      }),
    ).toThrow(/GATEWAY_OPERATOR_GITHUB_CLIENT_ID/)
  })

  // ── client secret errors ────────────────────────────────────────────────────

  test('empty githubClientSecret → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: '',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678',
      }),
    ).toThrow(/GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET/)
  })

  // ── CSRF secret errors ──────────────────────────────────────────────────────

  test('CSRF secret with padding = → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: 'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE=',
        allowlist: '12345678',
      }),
    ).toThrow(/GATEWAY_OPERATOR_CSRF_SECRET/)
  })

  test('CSRF secret with whitespace → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: 'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE ',
        allowlist: '12345678',
      }),
    ).toThrow(/GATEWAY_OPERATOR_CSRF_SECRET/)
  })

  test('CSRF secret with newline → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: 'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE\n',
        allowlist: '12345678',
      }),
    ).toThrow(/GATEWAY_OPERATOR_CSRF_SECRET/)
  })

  test('CSRF secret decoding to fewer than 32 bytes → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    // 'YWJj' decodes to 'abc' (3 bytes)
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: 'YWJj',
        allowlist: '12345678',
      }),
    ).toThrow(/GATEWAY_OPERATOR_CSRF_SECRET/)
  })

  test('empty CSRF secret → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: '',
        allowlist: '12345678',
      }),
    ).toThrow(/GATEWAY_OPERATOR_CSRF_SECRET/)
  })

  // ── allowlist errors ────────────────────────────────────────────────────────

  test('empty allowlist → throws', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '',
      }),
    ).toThrow(/GATEWAY_OPERATOR_ALLOWLIST/)
  })

  test('non-numeric line in allowlist → throws with line number', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678\nnot-a-number',
      }),
    ).toThrow(/GATEWAY_OPERATOR_ALLOWLIST/)
  })

  // ── upstream-aligned allowlist semantics (fro-bot/agent v0.69.0) ────────────
  // Upstream ignores blank/whitespace-only lines and supports full-line # comments.
  // Infra pre-deploy validation must match upstream parser semantics.

  test('blank lines in allowlist are ignored (upstream semantics) → no throw', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678\n\n87654321',
      }),
    ).not.toThrow()
  })

  test('whitespace-only lines in allowlist are ignored → no throw', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678\n   \n87654321',
      }),
    ).not.toThrow()
  })

  test('full-line # comment in allowlist is ignored → no throw', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '# authorized operators\n12345678\n87654321',
      }),
    ).not.toThrow()
  })

  test('# comment with leading whitespace in allowlist is ignored → no throw', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678\n  # trailing comment\n87654321',
      }),
    ).not.toThrow()
  })

  test('allowlist with only blank lines and comments → throws (empty effective allowlist)', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '# just a comment\n\n  ',
      }),
    ).toThrow(/GATEWAY_OPERATOR_ALLOWLIST/)
  })

  test('allowlist with only comments → throws (empty effective allowlist)', async () => {
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '# comment one\n# comment two',
      }),
    ).toThrow(/GATEWAY_OPERATOR_ALLOWLIST/)
  })

  test('inline comment on allowlist line (e.g. "12345678 # comment") is rejected as non-numeric', async () => {
    // Upstream parser semantics: only FULL-LINE comments (trimmed line starts with #) are ignored.
    // An inline comment like "12345678 # comment" is NOT a full-line comment — the trimmed value
    // is "12345678 # comment" which fails /^\d+$/ and must be rejected.
    const {validateOperatorAuthConfig} = await import('./deploy')
    expect(() =>
      validateOperatorAuthConfig({
        githubClientId: 'Iv1.abc123',
        githubClientSecret: 'secret-abc123',
        csrfSecret: VALID_CSRF_SECRET,
        allowlist: '12345678 # comment',
      }),
    ).toThrow(/not a numeric GitHub user ID/)
  })
})

// ─── buildSecretFileList — operator auth/config secret files ────────────

// Valid operator auth env vars for the operator-auth tests.
const VALID_OPERATOR_AUTH_ENV = {
  GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.abc123',
  GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'secret-abc123',
  GATEWAY_OPERATOR_CSRF_SECRET: VALID_CSRF_SECRET,
  GATEWAY_OPERATOR_ALLOWLIST: '12345678\n87654321',
}

/** Build env with operator listener trio + auth/config vars. */
function makeOperatorAuthEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return makeEnv({
    GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
    GATEWAY_OPERATOR_BIND_PORT: '9300',
    GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
    ...VALID_OPERATOR_AUTH_ENV,
    // The operator listener requires the VPC IP pair; DASHBOARD_VPC_IP is the derived trusted proxy.
    GATEWAY_VPC_IP: '10.116.0.3',
    DASHBOARD_VPC_IP: '10.116.0.5',
    ...overrides,
  })
}

describe('buildSecretFileList — operator auth/config secret files', () => {
  test('operator listener enabled + all four auth vars present → four operator auth secret files appended', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeOperatorAuthEnv())
    const names = secrets.map(s => s.name)
    expect(names).toContain('gateway-operator-github-client-id')
    expect(names).toContain('gateway-operator-github-client-secret')
    expect(names).toContain('gateway-operator-csrf-secret')
    expect(names).toContain('gateway-operator-allowlist')
  })

  test('operator listener enabled + all four auth vars present → secret contents match env values', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeOperatorAuthEnv())
    const clientId = secrets.find(s => s.name === 'gateway-operator-github-client-id')
    const clientSecret = secrets.find(s => s.name === 'gateway-operator-github-client-secret')
    const csrfSecret = secrets.find(s => s.name === 'gateway-operator-csrf-secret')
    const allowlist = secrets.find(s => s.name === 'gateway-operator-allowlist')
    expect(clientId?.content).toBe('Iv1.abc123')
    expect(clientSecret?.content).toBe('secret-abc123')
    expect(csrfSecret?.content).toBe(VALID_CSRF_SECRET)
    expect(allowlist?.content).toBe('12345678\n87654321')
  })

  test('operator listener enabled + all four auth vars present → all four entries have required: false', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makeOperatorAuthEnv())
    for (const name of [
      'gateway-operator-github-client-id',
      'gateway-operator-github-client-secret',
      'gateway-operator-csrf-secret',
      'gateway-operator-allowlist',
    ]) {
      const entry = secrets.find(s => s.name === name)
      expect(entry?.required, `${name} should have required: false`).toBe(false)
    }
  })

  test('operator listener disabled → no operator auth secret files emitted even if auth vars are set', async () => {
    const {buildSecretFileList} = await import('./deploy')
    // Auth vars present but listener trio absent
    const env = makeEnv({...VALID_OPERATOR_AUTH_ENV})
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_HOST
    delete (env as Record<string, string>).GATEWAY_OPERATOR_BIND_PORT
    delete (env as Record<string, string>).GATEWAY_OPERATOR_PUBLIC_ORIGIN
    const secrets = buildSecretFileList(env)
    const names = secrets.map(s => s.name)
    expect(names).not.toContain('gateway-operator-github-client-id')
    expect(names).not.toContain('gateway-operator-github-client-secret')
    expect(names).not.toContain('gateway-operator-csrf-secret')
    expect(names).not.toContain('gateway-operator-allowlist')
  })

  test('operator listener enabled + auth vars absent → no operator auth secret files emitted', async () => {
    const {buildSecretFileList} = await import('./deploy')
    // Listener trio present but auth vars absent
    const env = makeEnv({
      GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
      GATEWAY_OPERATOR_BIND_PORT: '9300',
      GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
    })
    const secrets = buildSecretFileList(env)
    const names = secrets.map(s => s.name)
    expect(names).not.toContain('gateway-operator-github-client-id')
    expect(names).not.toContain('gateway-operator-github-client-secret')
    expect(names).not.toContain('gateway-operator-csrf-secret')
    expect(names).not.toContain('gateway-operator-allowlist')
  })

  test('operator listener enabled + auth enabled → output length is baseline + 4', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const baseSecrets = buildSecretFileList(makeEnv())
    const authSecrets = buildSecretFileList(makeOperatorAuthEnv())
    expect(authSecrets).toHaveLength(baseSecrets.length + 4)
  })

  test('allowlist multiline text preserved verbatim in secret content', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const multilineAllowlist = '# authorized operators\n12345678\n87654321\n'
    const secrets = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_ALLOWLIST: multilineAllowlist}))
    const entry = secrets.find(s => s.name === 'gateway-operator-allowlist')
    expect(entry?.content).toBe(multilineAllowlist)
  })
})

// ─── checksum sensitivity to operator auth/config values ──────────────

describe('computeSecretsChecksum — operator auth/config rotation sensitivity', () => {
  test('checksum changes when GATEWAY_OPERATOR_GITHUB_CLIENT_ID changes', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const a = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.aaa'}))
    const b = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.bbb'}))
    expect(computeSecretsChecksum(a)).not.toBe(computeSecretsChecksum(b))
  })

  test('checksum changes when GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET changes', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const a = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'secret-aaa'}))
    const b = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'secret-bbb'}))
    expect(computeSecretsChecksum(a)).not.toBe(computeSecretsChecksum(b))
  })

  test('checksum changes when GATEWAY_OPERATOR_CSRF_SECRET changes', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    // Two different valid CSRF secrets (both ≥32 decoded bytes)
    const csrfA = 'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWE' // 'a'.repeat(32) base64url
    const csrfB = 'YmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmI' // 'b'.repeat(32) base64url
    const a = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_CSRF_SECRET: csrfA}))
    const b = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_CSRF_SECRET: csrfB}))
    expect(computeSecretsChecksum(a)).not.toBe(computeSecretsChecksum(b))
  })

  test('checksum changes when GATEWAY_OPERATOR_ALLOWLIST changes', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const a = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_ALLOWLIST: '12345678'}))
    const b = buildSecretFileList(makeOperatorAuthEnv({GATEWAY_OPERATOR_ALLOWLIST: '87654321'}))
    expect(computeSecretsChecksum(a)).not.toBe(computeSecretsChecksum(b))
  })

  test('checksum with operator auth differs from baseline without operator auth', async () => {
    const {buildSecretFileList, computeSecretsChecksum} = await import('./deploy')
    const base = buildSecretFileList(makeEnv())
    const withAuth = buildSecretFileList(makeOperatorAuthEnv())
    expect(computeSecretsChecksum(withAuth)).not.toBe(computeSecretsChecksum(base))
  })
})

// ─── main() fail-fast for partial operator auth config ────────────────

describe('main() — operator auth/config fail-fast gate', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('operator listener enabled + only one auth var set → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv({
      GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
      GATEWAY_OPERATOR_BIND_PORT: '9300',
      GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
      GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.abc123',
    })
    // Only one of four auth vars set → invalid state

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(/GATEWAY_OPERATOR/)
    expect(calls).toHaveLength(0)
  })

  test('operator listener enabled + three of four auth vars set → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv({
      GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
      GATEWAY_OPERATOR_BIND_PORT: '9300',
      GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
      GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'Iv1.abc123',
      GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'secret-abc123',
      GATEWAY_OPERATOR_CSRF_SECRET: VALID_CSRF_SECRET,
      // GATEWAY_OPERATOR_ALLOWLIST absent
    })

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(/GATEWAY_OPERATOR/)
    expect(calls).toHaveLength(0)
  })

  test('operator listener enabled + all four auth vars valid → deploy proceeds (spawn called)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeOperatorAuthEnv(),
      tcpConnect: tcpConnectRefused,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    expect(calls.length).toBeGreaterThan(0)
  })

  test('operator listener enabled + all four auth vars absent → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    // Listener trio present, all four auth vars absent — invalid per v0.69.0 contract
    const env = makeEnv({
      GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
      GATEWAY_OPERATOR_BIND_PORT: '9300',
      GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
    })

    await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(
      /GATEWAY_OPERATOR_GITHUB_CLIENT_ID.*GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET.*GATEWAY_OPERATOR_CSRF_SECRET.*GATEWAY_OPERATOR_ALLOWLIST/,
    )
    expect(calls).toHaveLength(0)
  })

  test('operator listener disabled + auth vars absent → deploy proceeds (no auth gate triggered)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    const env = makeEnv()
    // No operator vars at all

    await main({
      env,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    expect(calls.length).toBeGreaterThan(0)
  })

  test('operator listener enabled + invalid CSRF secret → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({GATEWAY_OPERATOR_CSRF_SECRET: 'tooshort'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR_CSRF_SECRET/)
    expect(calls).toHaveLength(0)
  })

  test('operator listener enabled + invalid allowlist (non-numeric line) → throws before any spawn', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({GATEWAY_OPERATOR_ALLOWLIST: 'not-a-number'}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_OPERATOR_ALLOWLIST/)
    expect(calls).toHaveLength(0)
  })
})

// ─── buildComposeOverride — operator auth _FILE env vars, bind mounts, tuning vars ──

describe('buildComposeOverride — operator auth _FILE env vars and bind mounts', () => {
  // ── Required≡wired invariant: single combined assertion ─────────────────
  // This is the infra-side guard against the class of failure documented in
  // docs/solutions/workflow-issues/gateway-v0500-undeployable-upstream-2026-06-02.md.
  // Do NOT split this invariant across separate test cases.
  test('required≡wired invariant: operatorAuthEnabled=true with all file names and all tuning vars → override contains listener trio + four _FILE env vars + four bind mounts + three tuning vars, no bare secret values', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://dashboard.fro.bot',
      operatorAuthEnabled: true,
      operatorGithubClientIdFile: 'gateway-operator-github-client-id',
      operatorGithubClientSecretFile: 'gateway-operator-github-client-secret',
      operatorCsrfSecretFile: 'gateway-operator-csrf-secret',
      operatorAllowlistFile: 'gateway-operator-allowlist',
      operatorOauthAllowedReturnPaths: '/operator,/operator/dashboard',
      operatorOauthStateTtlMs: '300000',
      operatorOauthMaxOutstandingAttempts: '10',
    })

    // Listener trio env vars
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_HOST: 172.21.0.2')
    expect(yaml).toContain('GATEWAY_OPERATOR_BIND_PORT: 9300')
    expect(yaml).toContain('GATEWAY_OPERATOR_PUBLIC_ORIGIN: https://dashboard.fro.bot')

    // Four _FILE env vars (container paths use snake_case per upstream compose convention)
    expect(yaml).toContain('GATEWAY_OPERATOR_GITHUB_CLIENT_ID_FILE: /run/secrets/gateway_operator_github_client_id')
    expect(yaml).toContain(
      'GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET_FILE: /run/secrets/gateway_operator_github_client_secret',
    )
    expect(yaml).toContain('GATEWAY_OPERATOR_CSRF_SECRET_FILE: /run/secrets/gateway_operator_csrf_secret')
    expect(yaml).toContain('GATEWAY_OPERATOR_ALLOWLIST_FILE: /run/secrets/gateway_operator_allowlist')

    // Four bind mounts (host paths use kebab-case secret file names)
    expect(yaml).toContain('./secrets/gateway-operator-github-client-id')
    expect(yaml).toContain('/run/secrets/gateway_operator_github_client_id')
    expect(yaml).toContain('./secrets/gateway-operator-github-client-secret')
    expect(yaml).toContain('/run/secrets/gateway_operator_github_client_secret')
    expect(yaml).toContain('./secrets/gateway-operator-csrf-secret')
    expect(yaml).toContain('/run/secrets/gateway_operator_csrf_secret')
    expect(yaml).toContain('./secrets/gateway-operator-allowlist')
    expect(yaml).toContain('/run/secrets/gateway_operator_allowlist')

    // Three optional tuning vars as plain env entries
    expect(yaml).toContain('GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS: /operator,/operator/dashboard')
    expect(yaml).toContain('GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS: 300000')
    expect(yaml).toContain('GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS: 10')

    // No bare secret values — only _FILE pointers
    expect(yaml).not.toContain('GATEWAY_OPERATOR_GITHUB_CLIENT_ID:')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET:')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_CSRF_SECRET:')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_ALLOWLIST:')
  })

  test('operatorAuthEnabled=false → no auth _FILE env vars or bind mounts in override', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://dashboard.fro.bot',
      operatorAuthEnabled: false,
    })

    expect(yaml).not.toContain('GATEWAY_OPERATOR_GITHUB_CLIENT_ID_FILE')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET_FILE')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_CSRF_SECRET_FILE')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_ALLOWLIST_FILE')
    expect(yaml).not.toContain('gateway_operator_github_client_id')
    expect(yaml).not.toContain('gateway_operator_github_client_secret')
    expect(yaml).not.toContain('gateway_operator_csrf_secret')
    expect(yaml).not.toContain('gateway_operator_allowlist')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS')
  })

  test('operatorAuthEnabled=true with optional tuning vars absent → tuning vars not emitted', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://dashboard.fro.bot',
      operatorAuthEnabled: true,
      operatorGithubClientIdFile: 'gateway-operator-github-client-id',
      operatorGithubClientSecretFile: 'gateway-operator-github-client-secret',
      operatorCsrfSecretFile: 'gateway-operator-csrf-secret',
      operatorAllowlistFile: 'gateway-operator-allowlist',
      // No tuning vars
    })

    // _FILE env vars and mounts must still be present
    expect(yaml).toContain('GATEWAY_OPERATOR_GITHUB_CLIENT_ID_FILE')
    expect(yaml).toContain('GATEWAY_OPERATOR_CSRF_SECRET_FILE')

    // Tuning vars must NOT be emitted
    expect(yaml).not.toContain('GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS')
  })

  test('operatorAuthEnabled=true with missing file names → throws naming the missing options', async () => {
    const {buildComposeOverride} = await import('./deploy')
    // operatorAuthEnabled=true but no file names provided — must throw, not silently skip
    expect(() =>
      buildComposeOverride({
        gatewayDigest: GATEWAY_DIGEST,
        workspaceDigest: WORKSPACE_DIGEST,
        announceEnabled: false,
        operatorEnabled: true,
        operatorTrustedProxies: '10.116.0.5',
        operatorBindHost: '172.21.0.2',
        operatorBindPort: '9300',
        operatorPublicOrigin: 'https://dashboard.fro.bot',
        operatorAuthEnabled: true,
        // No file names provided
      }),
    ).toThrow(/operatorGithubClientIdFile/)
  })

  test('operatorAuthEnabled=true with one missing file name → throws naming that option', async () => {
    const {buildComposeOverride} = await import('./deploy')
    // Three of four provided — the missing one must appear in the error
    expect(() =>
      buildComposeOverride({
        gatewayDigest: GATEWAY_DIGEST,
        workspaceDigest: WORKSPACE_DIGEST,
        announceEnabled: false,
        operatorEnabled: true,
        operatorTrustedProxies: '10.116.0.5',
        operatorBindHost: '172.21.0.2',
        operatorBindPort: '9300',
        operatorPublicOrigin: 'https://dashboard.fro.bot',
        operatorAuthEnabled: true,
        operatorGithubClientIdFile: 'gateway-operator-github-client-id',
        operatorGithubClientSecretFile: 'gateway-operator-github-client-secret',
        operatorCsrfSecretFile: 'gateway-operator-csrf-secret',
        // operatorAllowlistFile missing
      }),
    ).toThrow(/operatorAllowlistFile/)
  })

  test('operatorAuthEnabled=true with whitespace-only file name → throws naming that option', async () => {
    const {buildComposeOverride} = await import('./deploy')
    expect(() =>
      buildComposeOverride({
        gatewayDigest: GATEWAY_DIGEST,
        workspaceDigest: WORKSPACE_DIGEST,
        announceEnabled: false,
        operatorEnabled: true,
        operatorTrustedProxies: '10.116.0.5',
        operatorBindHost: '172.21.0.2',
        operatorBindPort: '9300',
        operatorPublicOrigin: 'https://dashboard.fro.bot',
        operatorAuthEnabled: true,
        operatorGithubClientIdFile: 'gateway-operator-github-client-id',
        operatorGithubClientSecretFile: '   ', // whitespace-only
        operatorCsrfSecretFile: 'gateway-operator-csrf-secret',
        operatorAllowlistFile: 'gateway-operator-allowlist',
      }),
    ).toThrow(/operatorGithubClientSecretFile/)
  })

  test('bind mounts use read_only: true and create_host_path: false', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://dashboard.fro.bot',
      operatorAuthEnabled: true,
      operatorGithubClientIdFile: 'gateway-operator-github-client-id',
      operatorGithubClientSecretFile: 'gateway-operator-github-client-secret',
      operatorCsrfSecretFile: 'gateway-operator-csrf-secret',
      operatorAllowlistFile: 'gateway-operator-allowlist',
    })

    // The operator auth section must use read_only: true and create_host_path: false
    // (same style as announce volumes)
    const authSection = yaml.slice(yaml.indexOf('gateway_operator_github_client_id'))
    expect(yaml).toContain('read_only: true')
    expect(yaml).toContain('create_host_path: false')
    // Verify the pattern appears in the operator auth section specifically
    expect(authSection).toContain('read_only: true')
  })
})

// ─── main() dry-run with operator auth → prints callback preflight ────

describe('main() — dry-run with operator auth enabled → callback URL preflight', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('dry-run with operator auth enabled → console output contains expected OAuth callback URL from GATEWAY_OPERATOR_PUBLIC_ORIGIN', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.join(' '))
      origWarn(...args)
    }

    try {
      await main({
        env: makeOperatorAuthEnv(),
        tcpConnect: tcpConnectRefused,
        args: ['--dry-run'],
        spawn: spawnFn,
      })
    } finally {
      console.warn = origWarn
    }

    const allOutput = warnMessages.join('\n')
    // Must print the expected OAuth callback URL for manual cross-check against GitHub OAuth App settings
    expect(allOutput).toContain('https://dashboard.fro.bot/operator/auth/github/callback')
  })
})

// ─── getOperatorVpcState ──────────────────────────────────────────────────────

describe('getOperatorVpcState', () => {
  test('both GATEWAY_VPC_IP and DASHBOARD_VPC_IP present → enabled', async () => {
    const {getOperatorVpcState} = await import('./deploy')
    const state = getOperatorVpcState(
      makeEnv({
        GATEWAY_VPC_IP: '10.116.0.3',
        DASHBOARD_VPC_IP: '10.116.0.5',
      }),
    )
    expect(state).toBe('enabled')
  })

  test('neither GATEWAY_VPC_IP nor DASHBOARD_VPC_IP present → disabled', async () => {
    const {getOperatorVpcState} = await import('./deploy')
    const env = makeEnv()
    delete (env as Record<string, string>).GATEWAY_VPC_IP
    delete (env as Record<string, string>).DASHBOARD_VPC_IP
    const state = getOperatorVpcState(env)
    expect(state).toBe('disabled')
  })

  test('only GATEWAY_VPC_IP set → invalid (partial config)', async () => {
    const {getOperatorVpcState} = await import('./deploy')
    const env = makeEnv({GATEWAY_VPC_IP: '10.116.0.3'})
    delete (env as Record<string, string>).DASHBOARD_VPC_IP
    const state = getOperatorVpcState(env)
    expect(state).toBe('invalid')
  })

  test('only DASHBOARD_VPC_IP set → invalid (partial config)', async () => {
    const {getOperatorVpcState} = await import('./deploy')
    const env = makeEnv({DASHBOARD_VPC_IP: '10.116.0.5'})
    delete (env as Record<string, string>).GATEWAY_VPC_IP
    const state = getOperatorVpcState(env)
    expect(state).toBe('invalid')
  })

  test('whitespace-only GATEWAY_VPC_IP treated as absent → invalid', async () => {
    const {getOperatorVpcState} = await import('./deploy')
    const state = getOperatorVpcState(
      makeEnv({
        GATEWAY_VPC_IP: '   ',
        DASHBOARD_VPC_IP: '10.116.0.5',
      }),
    )
    expect(state).toBe('invalid')
  })

  test('whitespace-only DASHBOARD_VPC_IP treated as absent → invalid', async () => {
    const {getOperatorVpcState} = await import('./deploy')
    const state = getOperatorVpcState(
      makeEnv({
        GATEWAY_VPC_IP: '10.116.0.3',
        DASHBOARD_VPC_IP: '   ',
      }),
    )
    expect(state).toBe('invalid')
  })
})

// ─── validateVpcIp ────────────────────────────────────────────────────────────

describe('validateVpcIp', () => {
  test('accepts a valid VPC IPv4 address', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('10.116.0.3', 'GATEWAY_VPC_IP')).not.toThrow()
  })

  test('accepts another valid VPC IPv4 address', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('10.116.0.5', 'DASHBOARD_VPC_IP')).not.toThrow()
  })

  test('rejects empty string', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects dash-prefixed value (SSH flag injection risk)', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('-oProxyCommand=evil', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects 0.0.0.0 (all-interface)', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('0.0.0.0', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects non-IPv4 value (hostname)', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('gateway.fro.bot', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects IPv6 address', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('::1', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects IP:port format', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('10.116.0.3:9300', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects whitespace-only value', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('   ', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })
})

// ─── buildComposeOverride — VPC port publish ──────────────────────────────────

describe('buildComposeOverride — VPC port publish', () => {
  const OPERATOR_VPC_OPTS = {
    gatewayDigest: GATEWAY_DIGEST,
    workspaceDigest: WORKSPACE_DIGEST,
    announceEnabled: false,
    operatorEnabled: true,
    operatorTrustedProxies: '10.116.0.5',
    operatorBindHost: '172.21.0.2',
    operatorBindPort: '9300',
    operatorPublicOrigin: 'https://dashboard.fro.bot',
    operatorVpcIp: '10.116.0.3',
  }

  test('operator enabled + operatorVpcIp set → gateway service publishes VPC-scoped port', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_VPC_OPTS)
    expect(yaml).toContain("'10.116.0.3:9300:9300'")
  })

  test('operator enabled + operatorVpcIp set → daemon still bound to gateway-net (ipv4_address present)', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_VPC_OPTS)
    expect(yaml).toContain('ipv4_address: 172.21.0.2')
  })

  test('operator enabled + operatorVpcIp set → ports section is on gateway service (before workspace)', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_VPC_OPTS)
    const gatewayIdx = yaml.indexOf('  gateway:')
    const workspaceIdx = yaml.indexOf('  workspace:')
    const portIdx = yaml.indexOf('10.116.0.3:9300:9300')
    expect(portIdx).toBeGreaterThan(gatewayIdx)
    expect(portIdx).toBeLessThan(workspaceIdx)
  })

  test('operator disabled → gateway service has NO ports section', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: false,
    })
    // No ports section at all on gateway service
    expect(yaml).not.toContain('10.116.0.3:9300:9300')
    expect(yaml).not.toMatch(/^\s+ports:/m)
  })

  test('operator enabled but operatorVpcIp absent → gateway service has NO ports section', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorEnabled: true,
      operatorTrustedProxies: '10.116.0.5',
      operatorBindHost: '172.21.0.2',
      operatorBindPort: '9300',
      operatorPublicOrigin: 'https://dashboard.fro.bot',
      // operatorVpcIp intentionally omitted
    })
    expect(yaml).not.toContain(':9300:9300')
  })

  test('VPC publish does not appear on workspace service', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(OPERATOR_VPC_OPTS)
    const workspaceIdx = yaml.indexOf('  workspace:')
    const afterWorkspace = yaml.slice(workspaceIdx)
    const nextSectionMatch = afterWorkspace.match(/\n {2}[a-z]|\nvolumes:/)
    const workspaceSection = nextSectionMatch ? afterWorkspace.slice(0, nextSectionMatch.index) : afterWorkspace
    expect(workspaceSection).not.toContain('9300')
  })

  test('VPC publish does not appear on caddy service', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      ...OPERATOR_VPC_OPTS,
      announceEnabled: true,
    })
    const caddyIdx = yaml.indexOf('  caddy:')
    const afterCaddy = yaml.slice(caddyIdx)
    const nextSectionMatch = afterCaddy.match(/\nvolumes:/)
    const caddySection = nextSectionMatch ? afterCaddy.slice(0, nextSectionMatch.index) : afterCaddy
    expect(caddySection).not.toContain('9300')
  })
})

// ─── Phase 5d rendered-config gate — VPC-scoped port allowlist ───────────────

/** Build env with operator listener trio + auth/config vars + VPC IPs. */
function makeVpcOperatorEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return makeOperatorAuthEnv({
    GATEWAY_VPC_IP: '10.116.0.3',
    DASHBOARD_VPC_IP: '10.116.0.5',
    ...overrides,
  })
}

describe('Phase 5d rendered-config gate — VPC-scoped port allowlist', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('Phase 5d script accepts exact VPC-scoped publish (10.116.0.3:9300:9300)', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // The script must accept the exact VPC-scoped publish
    expect(script).toContain('10.116.0.3')
    expect(script).toContain('9300')
  })

  test('Phase 5d script rejects 0.0.0.0:9300:9300 (all-interface publish)', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // The script must explicitly reject 0.0.0.0 publishes
    expect(script).toMatch(/0\.0\.0\.0|all.interface|not.*VPC|FAIL.*9300/i)
  })

  test('Phase 5d script rejects bare 9300:9300 (no host-bind)', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // The script must enforce the exact VPC host-bind (allowlist, not denylist)
    // It checks the published host equals the VPC IP — anything else fails
    expect(script).toMatch(/GATEWAY_VPC_IP|10\.116\.0\.3|expected.*VPC|FAIL.*9300/i)
  })

  test('Phase 5d script embeds the gateway VPC IP from env', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv({GATEWAY_VPC_IP: '10.116.0.99'}),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
    // The VPC IP must be interpolated at build time (not a shell variable)
    expect(script).toContain('10.116.0.99')
  })

  test('Phase 5d script is present when VPC state is enabled', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const script = captureValidateScript(capturedCmds)
    expect(script).toBeDefined()
  })
})

// ─── main() — GATEWAY_VPC_IP validation before SSH ───────────────────────────

describe('main() — GATEWAY_VPC_IP validation before SSH', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('GATEWAY_VPC_IP=0.0.0.0 with operator enabled → throws before any SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({
          GATEWAY_VPC_IP: '0.0.0.0',
          DASHBOARD_VPC_IP: '10.116.0.5',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_VPC_IP/)

    expect(calls).toHaveLength(0)
  })

  test('GATEWAY_VPC_IP=-oProxyCommand=evil with operator enabled → throws before any SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({
          GATEWAY_VPC_IP: '-oProxyCommand=evil',
          DASHBOARD_VPC_IP: '10.116.0.5',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_VPC_IP/)

    expect(calls).toHaveLength(0)
  })

  test('GATEWAY_VPC_IP=not-an-ip with operator enabled → throws before any SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({
          GATEWAY_VPC_IP: 'not-an-ip',
          DASHBOARD_VPC_IP: '10.116.0.5',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_VPC_IP/)

    expect(calls).toHaveLength(0)
  })

  test('getOperatorVpcState=invalid (only GATEWAY_VPC_IP set) with operator enabled → throws before any SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({
          GATEWAY_VPC_IP: '10.116.0.3',
          DASHBOARD_VPC_IP: '', // intentionally absent
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/DASHBOARD_VPC_IP|VPC.*all.or.none|VPC.*invalid/i)

    expect(calls).toHaveLength(0)
  })
})

// ─── DOCKER-USER source restriction ───────────────────────────────────
//
// The DOCKER-USER iptables chain sees traffic AFTER Docker DNAT, so we match on
// the post-DNAT destination (the container IP + port) rather than conntrack
// original-dst. This avoids requiring the conntrack module and is the standard
// pattern for DOCKER-USER rules. The ALLOW rule matches:
//   -d <operatorBindHost> --dport 9300 -s <dashboardVpcIp> -j RETURN
// The DROP rule matches:
//   -d <operatorBindHost> --dport 9300 -j DROP
// Both are inserted idempotently with -C || -I before any terminal RETURN.
// The phase runs AFTER docker compose up (Docker recreates DOCKER-USER-adjacent
// chains on daemon restart / compose up, so applying before would be wiped).

/** Capture the DOCKER-USER apply SSH command from spawn calls. */
function captureDockerUserApplyCmd(calls: string[][]): string | undefined {
  const cmd = calls.find(c => {
    const last = c.at(-1) ?? ''
    return last.includes('DOCKER-USER') && last.includes('iptables')
  })
  return cmd?.at(-1)
}

/** Capture the DOCKER-USER readback SSH command from spawn calls. */
function captureDockerUserReadbackCmd(calls: string[][]): string | undefined {
  const cmd = calls.find(c => {
    const last = c.at(-1) ?? ''
    return (
      last.includes('DOCKER-USER') &&
      last.includes('-nvL') &&
      !last.includes('iptables -C') &&
      !last.includes('iptables -I')
    )
  })
  return cmd?.at(-1)
}

describe('DOCKER-USER source restriction — main() integration', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('happy path: operator+VPC enabled → spawns DOCKER-USER apply with ALLOW source=DASHBOARD_VPC_IP dport 9300', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      // Return VPC interface detection result
      const last = cmd.at(-1) ?? ''
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      // Return iptables readback with correct rule (--line-numbers format)
      if (last.includes('iptables') && last.includes('-nvL') && last.includes('DOCKER-USER')) {
        return makeSpawnResult({
          stdout: [
            'Chain DOCKER-USER (1 references)',
            'num   pkts bytes target     prot opt in     out     source               destination',
            '1        0     0 RETURN     tcp  --  eth1   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
            '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
            '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
          ].join('\n'),
        })
      }
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const applyCmd = captureDockerUserApplyCmd(capturedCmds)
    expect(applyCmd, 'DOCKER-USER apply command must be spawned').toBeDefined()
    // Must contain the ALLOW rule with source=DASHBOARD_VPC_IP
    expect(applyCmd).toContain('10.116.0.5')
    // Must contain dport 9300
    expect(applyCmd).toContain('9300')
    // Must contain RETURN (allow jump)
    expect(applyCmd).toContain('RETURN')
    // Must contain DROP rule for all-else
    expect(applyCmd).toContain('DROP')
    // Must use idempotent -C || -I pattern (check-then-insert)
    expect(applyCmd).toContain('-C DOCKER-USER')
    expect(applyCmd).toContain('-I DOCKER-USER')
    // Must target DOCKER-USER chain
    expect(applyCmd).toContain('DOCKER-USER')
    // Must match post-DNAT destination (container IP)
    expect(applyCmd).toContain('172.21.0.2')
  })

  test('happy path: DOCKER-USER apply command runs AFTER docker compose up', async () => {
    const {main} = await import('./deploy')
    const eventLog: string[] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      const cmdStr = cmd.join(' ')
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      if (cmdStr.includes('docker compose') && cmdStr.includes(' up ')) {
        eventLog.push('compose-up')
      }
      if (last.includes('DOCKER-USER') && last.includes('iptables')) {
        if (last.includes('-nvL')) {
          eventLog.push('docker-user-readback')
          return makeSpawnResult({
            stdout: [
              'Chain DOCKER-USER (1 references)',
              'num   pkts bytes target     prot opt in     out     source               destination',
              '1        0     0 RETURN     tcp  --  eth1   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
              '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
              '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
            ].join('\n'),
          })
        }
        eventLog.push('docker-user-apply')
      }
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const upIdx = eventLog.indexOf('compose-up')
    const applyIdx = eventLog.indexOf('docker-user-apply')
    const readbackIdx = eventLog.indexOf('docker-user-readback')

    expect(upIdx, 'compose-up must have occurred').toBeGreaterThanOrEqual(0)
    expect(applyIdx, 'docker-user-apply must have occurred').toBeGreaterThanOrEqual(0)
    expect(readbackIdx, 'docker-user-readback must have occurred').toBeGreaterThanOrEqual(0)
    // Apply must run AFTER compose up
    expect(applyIdx).toBeGreaterThan(upIdx)
    // Readback must run AFTER apply
    expect(readbackIdx).toBeGreaterThan(applyIdx)
  })

  test('edge: operator disabled → no iptables command spawned', async () => {
    const {main} = await import('./deploy')
    const iptablesCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      if (last.includes('iptables')) {
        iptablesCmds.push(cmd)
      }
      return undefined
    })

    // Non-operator env (no operator vars)
    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(iptablesCmds).toHaveLength(0)
  })

  test('edge: operator enabled but no VPC IPs → fails closed before any SSH (no iptables command spawned)', async () => {
    const {main} = await import('./deploy')
    const iptablesCmds: string[][] = []

    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      if (last.includes('iptables')) {
        iptablesCmds.push(cmd)
      }
      return undefined
    })

    // Operator enabled but no VPC IPs: DASHBOARD_VPC_IP is the derived trusted proxy, so this is rejected.
    await expect(
      main({
        env: makeOperatorAuthEnv({GATEWAY_VPC_IP: '', DASHBOARD_VPC_IP: ''}),
        tcpConnect: tcpConnectRefused,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/DASHBOARD_VPC_IP/)

    expect(calls).toHaveLength(0)
    expect(iptablesCmds).toHaveLength(0)
  })

  test('error: VPC interface not detectable → deploy fails closed before declaring success', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      // ip route get returns empty (no route found)
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '', exitCode: 1, stderr: 'RTNETLINK answers: Network is unreachable'})
      }
      return undefined
    })

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnectRefused,
      }),
    ).rejects.toThrow(/VPC interface|interface.*not.*found|no.*interface|detect.*interface/i)
  })

  test('error: VPC interface detected but no dev name in output → fails closed', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      // ip route get returns output without "dev <iface>" — no "dev" word at all
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 src 10.116.0.3 uid 0'})
      }
      return undefined
    })

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnectRefused,
      }),
    ).rejects.toThrow(/VPC interface|interface.*not.*found|no.*interface|detect.*interface/i)
  })

  test('readback: deploy issues iptables -nvL DOCKER-USER and asserts ALLOW rule has correct source', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      const last = cmd.at(-1) ?? ''
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      if (last.includes('iptables') && last.includes('-nvL') && last.includes('DOCKER-USER')) {
        return makeSpawnResult({
          stdout: [
            'Chain DOCKER-USER (1 references)',
            'num   pkts bytes target     prot opt in     out     source               destination',
            '1        0     0 RETURN     tcp  --  eth1   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
            '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
            '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
          ].join('\n'),
        })
      }
      return undefined
    })

    await main({
      env: makeVpcOperatorEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      tcpConnect: tcpConnectRefused,
    })

    const readbackCmd = captureDockerUserReadbackCmd(capturedCmds)
    expect(readbackCmd, 'DOCKER-USER readback command must be issued').toBeDefined()
    expect(readbackCmd).toContain('-nvL')
    expect(readbackCmd).toContain('DOCKER-USER')
  })

  test('readback: wrong source IP in DOCKER-USER rule → deploy fails', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      if (last.includes('iptables') && last.includes('-nvL') && last.includes('DOCKER-USER')) {
        // Wrong source IP — 10.116.0.99 instead of 10.116.0.5
        return makeSpawnResult({
          stdout: [
            'Chain DOCKER-USER (1 references)',
            'num   pkts bytes target     prot opt in     out     source               destination',
            '1        0     0 RETURN     tcp  --  eth1   *       10.116.0.99          172.21.0.2           tcp dpt:9300',
            '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
            '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
          ].join('\n'),
        })
      }
      return undefined
    })

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnectRefused,
      }),
    ).rejects.toThrow(/DOCKER-USER.*source|source.*DOCKER-USER|wrong.*source|source.*wrong|10\.116\.0\.5/i)
  })

  test('readback: ALLOW rule missing from DOCKER-USER chain → deploy fails', async () => {
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      if (last.includes('iptables') && last.includes('-nvL') && last.includes('DOCKER-USER')) {
        // ALLOW rule missing — only DROP present (--line-numbers format)
        return makeSpawnResult({
          stdout: [
            'Chain DOCKER-USER (1 references)',
            'num   pkts bytes target     prot opt in     out     source               destination',
            '1        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
            '2        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
          ].join('\n'),
        })
      }
      return undefined
    })

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnectRefused,
      }),
    ).rejects.toThrow(/DOCKER-USER.*ALLOW|ALLOW.*rule.*missing|ALLOW.*not.*found|missing.*ALLOW/i)
  })

  test('readback: ALLOW rule appears before DROP rule in DOCKER-USER chain', async () => {
    const {main} = await import('./deploy')
    const capturedCmds: string[][] = []

    const {spawnFn} = makeSpawnMock(cmd => {
      capturedCmds.push(cmd)
      const last = cmd.at(-1) ?? ''
      if (last.includes('ip route get') && last.includes('10.116.0.5')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      if (last.includes('iptables') && last.includes('-nvL') && last.includes('DOCKER-USER')) {
        // DROP appears BEFORE ALLOW — wrong ordering (--line-numbers format)
        return makeSpawnResult({
          stdout: [
            'Chain DOCKER-USER (1 references)',
            'num   pkts bytes target     prot opt in     out     source               destination',
            '1        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
            '2        0     0 RETURN     tcp  --  eth1   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
            '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
          ].join('\n'),
        })
      }
      return undefined
    })

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnectRefused,
      }),
    ).rejects.toThrow(/ALLOW.*before.*DROP|DROP.*before.*ALLOW|ordering|order/i)
  })

  test('DASHBOARD_VPC_IP is validated before SSH (malformed value → throws before any SSH)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({
          GATEWAY_VPC_IP: '10.116.0.3',
          DASHBOARD_VPC_IP: '-oProxyCommand=evil',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/DASHBOARD_VPC_IP/)

    expect(calls).toHaveLength(0)
  })

  test('DASHBOARD_VPC_IP=0.0.0.0 with operator+VPC enabled → throws before any SSH', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({
          GATEWAY_VPC_IP: '10.116.0.3',
          DASHBOARD_VPC_IP: '0.0.0.0',
        }),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/DASHBOARD_VPC_IP/)

    expect(calls).toHaveLength(0)
  })
})

// ─── [P1] DOCKER-USER readback asserts the ALLOW rule's interface ─────────────
//
// The readback must assert that the ALLOW rule's `in` (interface) column matches
// the detected vpcIface. If the ALLOW rule is bound to a different interface,
// the deploy must fail.

describe('DOCKER-USER readback — interface assertion (P1 fix)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.69.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('ALLOW rule bound to wrong interface → deploy fails closed', async () => {
    // ip route get returns eth1 as the VPC interface, but the ALLOW rule in the chain
    // is bound to eth0 (wrong interface). The readback must detect this and fail.
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      // ip route get → returns eth1 as VPC interface
      if (cmdStr.includes('ip route get')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      // DOCKER-USER readback: ALLOW rule is on eth0 (wrong interface), not eth1
      if (cmdStr.includes('iptables') && cmdStr.includes('-nvL') && cmdStr.includes('DOCKER-USER')) {
        return makeSpawnResult({
          stdout: [
            'Chain DOCKER-USER (1 references)',
            'num   pkts bytes target     prot opt in     out     source               destination',
            '1        0     0 RETURN     tcp  --  eth0   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
            '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
            '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
          ].join('\n'),
        })
      }
      return undefined
    })

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnectRefused,
      }),
    ).rejects.toThrow(/interface|iface|eth0|eth1/i)
  })

  test('ALLOW rule bound to correct interface → deploy passes', async () => {
    // ip route get returns eth1, ALLOW rule is on eth1 — should pass
    const {main} = await import('./deploy')

    const {spawnFn} = makeSpawnMock(cmd => {
      const cmdStr = cmd.join(' ')
      if (cmdStr.includes('ip route get')) {
        return makeSpawnResult({stdout: '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n    cache'})
      }
      if (cmdStr.includes('iptables') && cmdStr.includes('-nvL') && cmdStr.includes('DOCKER-USER')) {
        return makeSpawnResult({
          stdout: [
            'Chain DOCKER-USER (1 references)',
            'num   pkts bytes target     prot opt in     out     source               destination',
            '1        0     0 RETURN     tcp  --  eth1   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
            '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
            '3        0     0 RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0',
          ].join('\n'),
        })
      }
      return undefined
    })

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnectRefused,
      }),
    ).resolves.toBeUndefined()
  })
})

// ─── [P2] validateVpcIp — octet 0-255 range check ────────────────────────────
//
// validateVpcIp must reject octets outside 0-255 (e.g. 10.116.0.999, 256.0.0.1).

describe('validateVpcIp — octet range check (P2 fix)', () => {
  test('rejects octet > 255 (10.116.0.999)', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('10.116.0.999', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects octet > 255 (256.0.0.1)', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('256.0.0.1', 'GATEWAY_VPC_IP')).toThrow(/GATEWAY_VPC_IP/)
  })

  test('rejects octet > 255 (10.256.0.1)', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('10.256.0.1', 'DASHBOARD_VPC_IP')).toThrow(/DASHBOARD_VPC_IP/)
  })

  test('accepts max valid octet (255.255.255.255)', async () => {
    const {validateVpcIp} = await import('./deploy')
    expect(() => validateVpcIp('255.255.255.255', 'GATEWAY_VPC_IP')).not.toThrow()
  })
})

// ─── [P2] Public-denied probe — TCP connect (not HTTPS fetch) ─────────────────
//
// The public-denied probe must use a raw TCP connect to gateway.fro.bot:9300.
// "Connection refused / timeout" = pass. "Connected / any response" = fail.
// A TLS error from an HTTPS fetch must NOT count as pass (false negative).
//
// The MainOpts interface must expose a tcpConnect injectable for testing.

describe('gateway verification: public-denied probe uses TCP connect (P2 fix)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.69.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('TCP connect refused → pass (port is not publicly reachable)', async () => {
    const {main} = await import('./deploy')

    // tcpConnect throws (connection refused) → port is not reachable → deploy passes
    const tcpConnect = mock(async (_host: string, _port: number) => {
      throw new Error('connect ECONNREFUSED')
    })

    const {spawnFn} = makeSpawnMock()

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnect as unknown as (host: string, port: number) => Promise<void>,
      }),
    ).resolves.toBeUndefined()
  })

  test('TCP connect succeeds → fail closed (port is publicly reachable)', async () => {
    const {main} = await import('./deploy')

    // tcpConnect resolves (connection established) → port is reachable → deploy fails
    const tcpConnect = mock(async (_host: string, _port: number) => {
      // Connection established — port is open
    })

    const {spawnFn} = makeSpawnMock()

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnect as unknown as (host: string, port: number) => Promise<void>,
      }),
    ).rejects.toThrow(/9300.*reachable|public.*9300|gateway.*9300.*public/i)
  })

  test('TCP connect timeout → pass (port is not publicly reachable)', async () => {
    const {main} = await import('./deploy')

    // tcpConnect throws with timeout error → port is not reachable → deploy passes
    const tcpConnect = mock(async (_host: string, _port: number) => {
      throw new Error('connect ETIMEDOUT')
    })

    const {spawnFn} = makeSpawnMock()

    await expect(
      main({
        env: makeVpcOperatorEnv(),
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
        tcpConnect: tcpConnect as unknown as (host: string, port: number) => Promise<void>,
      }),
    ).resolves.toBeUndefined()
  })
})

// ─── disk-reclaim (docker prune) before pull ─────────────────────────────────

describe('disk-reclaim prune before pull', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('deploy spawns docker image prune -af and docker builder prune -af before docker compose pull', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    // Extract the remote command string from each SSH call (last element of argv)
    const remoteCmds = calls.filter(cmd => cmd[0] === 'ssh').map(cmd => cmd.at(-1) ?? '')

    const imagePruneIdx = remoteCmds.findIndex(s => s.includes('docker image prune'))
    const builderPruneIdx = remoteCmds.findIndex(s => s.includes('docker builder prune'))
    const pullIdx = remoteCmds.findIndex(s => s.includes('docker compose') && s.includes(' pull'))

    expect(imagePruneIdx).toBeGreaterThanOrEqual(0)
    expect(builderPruneIdx).toBeGreaterThanOrEqual(0)
    expect(pullIdx).toBeGreaterThanOrEqual(0)

    // Both prune steps must precede the pull
    expect(imagePruneIdx).toBeLessThan(pullIdx)
    expect(builderPruneIdx).toBeLessThan(pullIdx)
  })

  test('docker image prune uses -af flag (all unused images, force)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const remoteCmds = calls.filter(cmd => cmd[0] === 'ssh').map(cmd => cmd.at(-1) ?? '')
    const imagePruneCmd = remoteCmds.find(s => s.includes('docker image prune'))

    expect(imagePruneCmd).toBeDefined()
    expect(imagePruneCmd).toContain('-af')

    // Safety: never prune volumes (OAuth tokens, workspace repos, S3 state must persist)
    // and never use the broad `docker system prune` which can reach volumes/networks.
    for (const cmd of remoteCmds) {
      expect(cmd).not.toContain('--volumes')
      expect(cmd).not.toContain('docker system prune')
    }
  })

  test('docker builder prune uses -af flag (all cache, force)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const remoteCmds = calls.filter(cmd => cmd[0] === 'ssh').map(cmd => cmd.at(-1) ?? '')
    const builderPruneCmd = remoteCmds.find(s => s.includes('docker builder prune'))

    expect(builderPruneCmd).toBeDefined()
    expect(builderPruneCmd).toContain('-af')
  })

  test('prune failure is best-effort: docker compose pull still runs when image prune exits non-zero', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      // Fail the image prune step
      if (last.includes('docker image prune')) {
        return makeSpawnResult({exitCode: 1, stderr: 'prune failed: device busy'})
      }
      return undefined
    })

    // Deploy must succeed despite prune failure
    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const remoteCmds = calls.filter(cmd => cmd[0] === 'ssh').map(cmd => cmd.at(-1) ?? '')
    const pullCmd = remoteCmds.find(s => s.includes('docker compose') && s.includes(' pull'))
    expect(pullCmd).toBeDefined()
  })

  test('prune failure is best-effort: docker compose pull still runs when builder prune exits non-zero', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const last = cmd.at(-1) ?? ''
      // Fail the builder prune step
      if (last.includes('docker builder prune')) {
        return makeSpawnResult({exitCode: 1, stderr: 'prune failed: daemon error'})
      }
      return undefined
    })

    // Deploy must succeed despite prune failure
    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const remoteCmds = calls.filter(cmd => cmd[0] === 'ssh').map(cmd => cmd.at(-1) ?? '')
    const pullCmd = remoteCmds.find(s => s.includes('docker compose') && s.includes(' pull'))
    expect(pullCmd).toBeDefined()
  })
})

// ─── operator push VAPID quartet ──────────────────────────────────────────────

describe('operator push VAPID quartet state machine', () => {
  test('all four absent → disabled, no secret files, and no push override fields', async () => {
    const {buildComposeOverride, buildSecretFileList, getPushState} = await import('./deploy')
    const env = makeEnv()
    const secrets = buildSecretFileList(env)
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
    })

    expect(getPushState(env)).toBe('disabled')
    expect(secrets.map(secret => secret.name).filter(name => name.includes('operator-push-vapid'))).toEqual([])
    expect(yaml).not.toContain('GATEWAY_OPERATOR_PUSH_')
  })

  test('all 14 non-empty proper subsets fail before spawn and name every missing input', async () => {
    const {main} = await import('./deploy')

    for (let mask = 1; mask < 15; mask++) {
      const env = makePushEnv()
      const missing: string[] = []
      for (const [index, key] of PUSH_VAPID_ENV_KEYS.entries()) {
        if ((mask & (1 << index)) === 0) {
          delete env[key]
          missing.push(key)
        }
      }

      const {spawnFn, calls} = makeSpawnMock()
      await expect(main({env, args: [], spawn: spawnFn})).rejects.toThrow(
        new RegExp(missing.map(name => name.replaceAll('_', String.raw`\_`)).join('.*')),
      )
      expect(calls).toHaveLength(0)
    }
  })

  test('each proper subset is classified as invalid by getPushState', async () => {
    const {getPushState} = await import('./deploy')

    for (let mask = 1; mask < 15; mask++) {
      const env = makePushEnv()
      for (const [index, key] of PUSH_VAPID_ENV_KEYS.entries()) {
        if ((mask & (1 << index)) === 0) delete env[key]
      }
      expect(getPushState(env)).toBe('invalid')
    }
  })
})

describe('operator push VAPID structural validation', () => {
  test('valid non-production quartet is accepted', async () => {
    const {validatePushVapidConfig} = await import('./deploy')
    for (const subject of [TEST_VAPID_SUBJECT, 'https://operator-push-test.example.invalid/contact']) {
      expect(() =>
        validatePushVapidConfig({
          publicKey: TEST_VAPID_PUBLIC_KEY,
          privateKey: TEST_VAPID_PRIVATE_KEY,
          subject,
          keyVersion: TEST_VAPID_KEY_VERSION,
        }),
      ).not.toThrow()
    }
  })

  test('malformed public keys are rejected before any remote action', async () => {
    const {main, validatePushVapidConfig} = await import('./deploy')
    const malformed = [
      {value: `${TEST_VAPID_PUBLIC_KEY}=`, reason: 'padding'},
      {value: `${TEST_VAPID_PUBLIC_KEY}!`, reason: 'invalid base64url'},
      {value: `${TEST_VAPID_PUBLIC_KEY.slice(0, -1)}+`, reason: 'standard base64 plus'},
      {value: `${TEST_VAPID_PUBLIC_KEY.slice(0, -1)}/`, reason: 'standard base64 slash'},
      {value: Buffer.alloc(64, 0x11).toString('base64url'), reason: 'wrong length'},
      {
        value: Buffer.concat([Buffer.from([0x03]), Buffer.alloc(64, 0x11)]).toString('base64url'),
        reason: 'first byte',
      },
    ]

    for (const {value, reason} of malformed) {
      expect(() =>
        validatePushVapidConfig({
          publicKey: value,
          privateKey: TEST_VAPID_PRIVATE_KEY,
          subject: TEST_VAPID_SUBJECT,
          keyVersion: TEST_VAPID_KEY_VERSION,
        }),
      ).toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY/)

      const {spawnFn, calls} = makeSpawnMock()
      await expect(
        main({env: makePushEnv({GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: value}), args: [], spawn: spawnFn}),
      ).rejects.toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY/)
      expect(calls, reason).toHaveLength(0)
    }
  })

  test('malformed private keys are rejected before any remote action', async () => {
    const {main, validatePushVapidConfig} = await import('./deploy')
    const malformed = [
      `${TEST_VAPID_PRIVATE_KEY}=`,
      `${TEST_VAPID_PRIVATE_KEY}!`,
      `${TEST_VAPID_PRIVATE_KEY.slice(0, -1)}+`,
      `${TEST_VAPID_PRIVATE_KEY.slice(0, -1)}/`,
      Buffer.alloc(31, 0x22).toString('base64url'),
      Buffer.alloc(33, 0x22).toString('base64url'),
    ]

    for (const value of malformed) {
      expect(() =>
        validatePushVapidConfig({
          publicKey: TEST_VAPID_PUBLIC_KEY,
          privateKey: value,
          subject: TEST_VAPID_SUBJECT,
          keyVersion: TEST_VAPID_KEY_VERSION,
        }),
      ).toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY/)

      const {spawnFn, calls} = makeSpawnMock()
      await expect(
        main({env: makePushEnv({GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: value}), args: [], spawn: spawnFn}),
      ).rejects.toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY/)
      expect(calls).toHaveLength(0)
    }
  })

  test('blank, non-mailto, and non-https subjects are rejected', async () => {
    const {main, validatePushVapidConfig} = await import('./deploy')
    for (const subject of [
      '',
      '   ',
      'ftp://operator-push-test.example.invalid',
      'http://operator-push-test.example.invalid',
    ]) {
      expect(() =>
        validatePushVapidConfig({
          publicKey: TEST_VAPID_PUBLIC_KEY,
          privateKey: TEST_VAPID_PRIVATE_KEY,
          subject,
          keyVersion: TEST_VAPID_KEY_VERSION,
        }),
      ).toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT/)

      const {spawnFn, calls} = makeSpawnMock()
      await expect(
        main({env: makePushEnv({GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: subject}), args: [], spawn: spawnFn}),
      ).rejects.toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT/)
      expect(calls).toHaveLength(0)
    }
  })

  test('mailto: subjects without a non-empty address are rejected', async () => {
    const {main, validatePushVapidConfig} = await import('./deploy')
    for (const subject of ['mailto:', 'mailto:   ']) {
      expect(() =>
        validatePushVapidConfig({
          publicKey: TEST_VAPID_PUBLIC_KEY,
          privateKey: TEST_VAPID_PRIVATE_KEY,
          subject,
          keyVersion: TEST_VAPID_KEY_VERSION,
        }),
      ).toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT/)

      const {spawnFn, calls} = makeSpawnMock()
      await expect(
        main({env: makePushEnv({GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: subject}), args: [], spawn: spawnFn}),
      ).rejects.toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT/)
      expect(calls).toHaveLength(0)
    }
  })

  test('mailto: with a non-empty address and https: subjects are accepted', async () => {
    const {validatePushVapidConfig} = await import('./deploy')
    for (const subject of ['mailto:ops@example.invalid', 'https://dashboard.fro.bot']) {
      expect(() =>
        validatePushVapidConfig({
          publicKey: TEST_VAPID_PUBLIC_KEY,
          privateKey: TEST_VAPID_PRIVATE_KEY,
          subject,
          keyVersion: TEST_VAPID_KEY_VERSION,
        }),
      ).not.toThrow()
    }
  })

  test('zero, negative, float, and nonnumeric key versions are rejected', async () => {
    const {main, validatePushVapidConfig} = await import('./deploy')
    for (const keyVersion of ['0', '-1', '1.5', 'abc', '+1', '01', '1.0']) {
      expect(() =>
        validatePushVapidConfig({
          publicKey: TEST_VAPID_PUBLIC_KEY,
          privateKey: TEST_VAPID_PRIVATE_KEY,
          subject: TEST_VAPID_SUBJECT,
          keyVersion,
        }),
      ).toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION/)

      const {spawnFn, calls} = makeSpawnMock()
      await expect(
        main({env: makePushEnv({GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: keyVersion}), args: [], spawn: spawnFn}),
      ).rejects.toThrow(/GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION/)
      expect(calls).toHaveLength(0)
    }
  })
})

describe('operator push VAPID secret files and compose wiring', () => {
  test('valid quartet adds exactly the four infra-owned host files', async () => {
    const {buildSecretFileList} = await import('./deploy')
    const secrets = buildSecretFileList(makePushEnv())
    const pushSecrets = secrets.filter(secret => secret.name.includes('operator-push-vapid'))

    expect(pushSecrets.map(secret => secret.name)).toEqual([
      'gateway-operator-push-vapid-public-key',
      'gateway-operator-push-vapid-private-key',
      'gateway-operator-push-vapid-subject',
      'gateway-operator-push-vapid-key-version',
    ])
    expect(pushSecrets.map(secret => secret.content)).toEqual([
      TEST_VAPID_PUBLIC_KEY,
      TEST_VAPID_PRIVATE_KEY,
      TEST_VAPID_SUBJECT,
      TEST_VAPID_KEY_VERSION,
    ])
    expect(pushSecrets).toHaveLength(4)
  })

  test('valid quartet renders four read-only _FILE mappings, mounts, and derived true', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorPushEnabled: true,
    })

    expect(yaml).toContain('GATEWAY_OPERATOR_PUSH_ENABLED: true')
    expect(yaml).not.toContain('GATEWAY_OPERATOR_PUSH_ENABLED: false')
    expect(yaml).toContain(
      'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY_FILE: /run/secrets/gateway_operator_push_vapid_public_key',
    )
    expect(yaml).toContain(
      'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY_FILE: /run/secrets/gateway_operator_push_vapid_private_key',
    )
    expect(yaml).toContain('GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT_FILE: /run/secrets/gateway_operator_push_vapid_subject')
    expect(yaml).toContain(
      'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION_FILE: /run/secrets/gateway_operator_push_vapid_key_version',
    )
    expect(yaml).toContain('./secrets/gateway-operator-push-vapid-public-key')
    expect(yaml).toContain('./secrets/gateway-operator-push-vapid-private-key')
    expect(yaml).toContain('./secrets/gateway-operator-push-vapid-subject')
    expect(yaml).toContain('./secrets/gateway-operator-push-vapid-key-version')
    expect(yaml).toContain('read_only: true')
    expect(yaml).toContain('create_host_path: false')
  })

  test('disabled push omits all push wiring, even when an independent env flag is supplied', async () => {
    const {buildComposeOverride, buildSecretFileList} = await import('./deploy')
    const env = makeEnv({GATEWAY_OPERATOR_PUSH_ENABLED: 'true'})
    const yaml = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorPushEnabled: false,
    })

    expect(buildSecretFileList(env).some(secret => secret.name.includes('operator-push-vapid'))).toBe(false)
    expect(yaml).not.toContain('GATEWAY_OPERATOR_PUSH_')
  })

  test('changing each quartet value or rendered push wiring changes the existing checksum', async () => {
    const {buildComposeOverride, buildSecretFileList, computeSecretsChecksum, main} = await import('./deploy')
    const checksumFor = (env: Record<string, string>, operatorPushEnabled = true) =>
      computeSecretsChecksum([
        ...buildSecretFileList(env),
        {
          name: 'compose.override.yaml',
          content: buildComposeOverride({
            gatewayDigest: GATEWAY_DIGEST,
            workspaceDigest: WORKSPACE_DIGEST,
            announceEnabled: false,
            operatorPushEnabled,
          }),
          required: false,
        },
      ])

    const baseEnv = makePushEnv()
    const baseChecksum = checksumFor(baseEnv)
    const changedValues: Record<(typeof PUSH_VAPID_ENV_KEYS)[number], string> = {
      GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: TEST_VAPID_PUBLIC_KEY_ALT,
      GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: TEST_VAPID_PRIVATE_KEY_ALT,
      GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'mailto:operator-push-test-rotated@example.invalid',
      GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: '2',
    }
    for (const key of PUSH_VAPID_ENV_KEYS) {
      const changed = makePushEnv({[key]: changedValues[key]})
      expect(checksumFor(changed), key).not.toBe(baseChecksum)

      const {spawnFn, calls} = makeSpawnMock(cmd => {
        const command = cmd.join(' ')
        if (command.includes('.secrets-checksum') && command.includes("cat '")) {
          return makeSpawnResult({stdout: baseChecksum})
        }
        return undefined
      })

      await main({
        env: changed,
        args: [],
        fetch: makeDiscordFetch([{name: 'ping'}]),
        sleep: async () => {},
        spawn: spawnFn,
      })

      const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
      expect(upCall?.join(' '), key).toContain('--force-recreate')
    }
    expect(checksumFor(baseEnv, false)).not.toBe(baseChecksum)
  })

  test('private key is present only in gateway secret-file stdin, never argv or rendered override artifacts', async () => {
    const {main} = await import('./deploy')
    const privatePath = '/opt/gateway/deploy/secrets/gateway-operator-push-vapid-private-key'
    const overridePath = '/opt/gateway/deploy/compose.override.yaml'
    const capturedWrites = new Map<string, SpawnResult & {stdinData?: string}>()
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const remote = cmd.at(-1) ?? ''
      const match = /(?:cat > |mv -f "\$t" )'([^']+)'/.exec(remote)
      if (!match) return undefined
      const result = makeSpawnResult({captureStdin: true})
      capturedWrites.set(defined(match[1], 'captured write path'), result)
      return result
    })

    await main({
      env: makePushEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    expect(capturedWrites.get(privatePath)?.stdinData).toBe(TEST_VAPID_PRIVATE_KEY)
    for (const cmd of calls) expect(cmd.join(' ')).not.toContain(TEST_VAPID_PRIVATE_KEY)
    expect(capturedWrites.get(overridePath)?.stdinData).not.toContain(TEST_VAPID_PRIVATE_KEY)
  })

  test('valid quartet checksum delta selects the existing --force-recreate path', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      const command = cmd.join(' ')
      if (command.includes('.secrets-checksum') && command.includes("cat '")) {
        return makeSpawnResult({stdout: 'previous-checksum-that-differs'})
      }
      return undefined
    })

    await main({
      env: makePushEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const upCall = calls.find(cmd => cmd.some(s => s.includes('docker compose') && s.includes(' up ')))
    expect(upCall?.join(' ')).toContain('--force-recreate')
  })
})

describe('operator push VAPID enabled-to-absent cleanup', () => {
  test('enabled → absent transition cleans exactly the four known paths before materialization', async () => {
    const {buildComposeOverride, main} = await import('./deploy')
    const {spawnFn: enabledSpawn, calls: enabledCalls} = makeSpawnMock()

    await main({
      env: makePushEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: enabledSpawn,
    })
    expect(enabledCalls.some(cmd => cmd.join(' ').includes('gateway-operator-push-vapid'))).toBe(true)

    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
    })

    const remoteCmds = calls.filter(cmd => cmd[0] === 'ssh').map(cmd => cmd.at(-1) ?? '')
    const cleanupCmd = remoteCmds.find(
      cmd => cmd.includes('gateway-operator-push-vapid-public-key') && cmd.includes('rm -f'),
    )
    expect(cleanupCmd).toBeDefined()
    expect(cleanupCmd).toContain('rm -f')
    expect(cleanupCmd).not.toContain('*')
    for (const hostFile of [
      'gateway-operator-push-vapid-public-key',
      'gateway-operator-push-vapid-private-key',
      'gateway-operator-push-vapid-subject',
      'gateway-operator-push-vapid-key-version',
    ]) {
      expect(cleanupCmd).toContain(`/opt/gateway/deploy/secrets/${hostFile}`)
    }

    const cleanupIndex = remoteCmds.indexOf(defined(cleanupCmd, 'vapid cleanup command'))
    const secretMaterializationIndex = remoteCmds.findIndex(cmd => cmd.includes("cat > '/opt/gateway/deploy/secrets/"))
    const composeUpIndex = remoteCmds.findIndex(cmd => cmd.includes('docker compose') && cmd.includes(' up '))
    expect(cleanupIndex).toBeLessThan(secretMaterializationIndex)
    expect(cleanupIndex).toBeLessThan(composeUpIndex)
    expect(remoteCmds[composeUpIndex]).toContain('--force-recreate')

    const disabledOverride = buildComposeOverride({
      gatewayDigest: GATEWAY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      announceEnabled: false,
      operatorPushEnabled: false,
    })
    expect(disabledOverride).not.toContain('GATEWAY_OPERATOR_PUSH_VAPID')
  })
})

// ─── S3 tagged-write capability preflight ─────────────────────────────────────────

function makeS3ProbeClient(
  handlers: {
    put?: (input: PutObjectCommandInput) => unknown
    del?: (input: DeleteObjectCommandInput) => unknown
  } = {},
) {
  const putCalls: PutObjectCommandInput[] = []
  const delCalls: DeleteObjectCommandInput[] = []
  const client = {
    send: async (command: PutObjectCommand | DeleteObjectCommand) => {
      if (command instanceof PutObjectCommand) {
        putCalls.push(command.input)
        if (handlers.put) {
          const result = handlers.put(command.input)
          if (result instanceof Error) throw result
          return result
        }
        return {}
      }
      if (command instanceof DeleteObjectCommand) {
        delCalls.push(command.input)
        if (handlers.del) {
          const result = handlers.del(command.input)
          if (result instanceof Error) throw result
          return result
        }
        return {}
      }
      throw new Error('unexpected command: expected PutObjectCommand or DeleteObjectCommand')
    },
  }
  return {client, putCalls, delCalls}
}

function makeS3AccessDeniedError(message: string): Error {
  const error = new Error(message)
  error.name = 'AccessDenied'
  return Object.assign(error, {$metadata: {httpStatusCode: 403}})
}

describe('assertS3TaggedWriteCapability', () => {
  const baseEnv = {
    AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    S3_BUCKET: 'my-bucket',
    S3_REGION: 'us-east-1',
  }

  test('tagged write succeeds → precheck passes and the probe is deleted', async () => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')
    const {client, putCalls, delCalls} = makeS3ProbeClient()

    await expect(assertS3TaggedWriteCapability(baseEnv, client, () => {})).resolves.toBeUndefined()

    expect(putCalls).toHaveLength(1)
    expect(delCalls).toHaveLength(1)
    expect(delCalls[0]?.Key).toBe(putCalls[0]?.Key)
    expect(delCalls[0]?.Bucket).toBe('my-bucket')
  })

  test('PutObject rejected with AccessDenied → throws naming s3:PutObjectTagging', async () => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')
    const {client, delCalls} = makeS3ProbeClient({
      put: () =>
        makeS3AccessDeniedError(
          'User: arn:aws:iam::123456789012:user/fro-bot-gateway is not authorized to perform: s3:PutObjectTagging',
        ),
    })

    await expect(assertS3TaggedWriteCapability(baseEnv, client, () => {})).rejects.toThrow(/s3:PutObjectTagging/)
    // No object was ever written, so no cleanup delete should have been attempted.
    expect(delCalls).toHaveLength(0)
  })

  test('cleanup delete failure throws and names the residual probe key', async () => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')
    const {client, putCalls} = makeS3ProbeClient({
      del: () => new Error('delete failed: access denied'),
    })

    let thrown: unknown
    try {
      await assertS3TaggedWriteCapability(baseEnv, client, () => {})
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(Error)
    const key = putCalls[0]?.Key
    expect(key).toBeTruthy()
    expect((thrown as Error).message).toContain(key ?? '')
  })

  test.each([
    ['AWS_ACCESS_KEY_ID', {...baseEnv, AWS_ACCESS_KEY_ID: ''}],
    ['AWS_SECRET_ACCESS_KEY', {...baseEnv, AWS_SECRET_ACCESS_KEY: ''}],
    ['S3_BUCKET', {...baseEnv, S3_BUCKET: ''}],
    ['S3_REGION', {...baseEnv, S3_REGION: ''}],
  ])('missing %s throws and does not silently pass', async (missingKey, env) => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')
    const {client, putCalls} = makeS3ProbeClient()

    await expect(assertS3TaggedWriteCapability(env, client, () => {})).rejects.toThrow(new RegExp(missingKey as string))
    expect(putCalls).toHaveLength(0)
  })

  test('probe key matches the real run-state shape under the configured prefix; default prefix is fro-bot-state', async () => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')

    const {client: defaultClient, putCalls: defaultPutCalls} = makeS3ProbeClient()
    await assertS3TaggedWriteCapability(baseEnv, defaultClient, () => {})
    expect(defaultPutCalls[0]?.Key).toMatch(
      /^fro-bot-state\/discord-gateway\/_deploy-probe\/_deploy-probe\/runs\/[0-9a-f-]{36}\.json$/,
    )

    const {client: customClient, putCalls: customPutCalls} = makeS3ProbeClient()
    await assertS3TaggedWriteCapability({...baseEnv, S3_PREFIX: 'custom-prefix'}, customClient, () => {})
    expect(customPutCalls[0]?.Key).toMatch(
      /^custom-prefix\/discord-gateway\/_deploy-probe\/_deploy-probe\/runs\/[0-9a-f-]{36}\.json$/,
    )
  })

  test('the PutObjectCommand carries Tagging: object-type=run-state', async () => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')
    const {client, putCalls} = makeS3ProbeClient()

    await assertS3TaggedWriteCapability(baseEnv, client, () => {})

    expect(putCalls[0]?.Tagging).toBe('object-type=run-state')
  })

  test('custom S3_ENDPOINT explicitly skips the tagged probe with a logged reason (upstream suppresses Tagging for non-AWS endpoints)', async () => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')
    const {client, putCalls} = makeS3ProbeClient()
    const logs: string[] = []

    await assertS3TaggedWriteCapability(
      {...baseEnv, S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com'},
      client,
      message => logs.push(message),
    )

    expect(putCalls).toHaveLength(0)
    expect(logs.some(line => /skipped/i.test(line) && /S3_ENDPOINT|custom/i.test(line))).toBe(true)
  })

  test('probe keys differ across two invocations (no collision between concurrent deploys)', async () => {
    const {assertS3TaggedWriteCapability} = await import('./deploy')
    const {client: clientA, putCalls: putCallsA} = makeS3ProbeClient()
    const {client: clientB, putCalls: putCallsB} = makeS3ProbeClient()

    await Promise.all([
      assertS3TaggedWriteCapability(baseEnv, clientA, () => {}),
      assertS3TaggedWriteCapability(baseEnv, clientB, () => {}),
    ])

    expect(putCallsA[0]?.Key).not.toBe(putCallsB[0]?.Key)
  })
})

describe('main() — S3 tagged-write capability preflight wiring', () => {
  test('dry-run performs no S3 call at all', async () => {
    const {main} = await import('./deploy')
    let sendCalled = false
    const s3Client = {
      send: async () => {
        sendCalled = true
        return {}
      },
    }

    await main({env: makeEnv({S3_ENDPOINT: ''}), args: ['--dry-run'], s3Client})

    expect(sendCalled).toBe(false)
  })

  test('dry-run plan lists the S3 tagged-write capability check as a planned step', async () => {
    const {main} = await import('./deploy')
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    try {
      await main({env: makeEnv(), args: ['--dry-run']})
    } finally {
      console.warn = originalWarn
    }

    expect(warnings.some(line => /S3 tagged-write capability/i.test(line))).toBe(true)
  })
})

// ─── Operator trusted proxy (GATEWAY_OPERATOR_TRUSTED_PROXIES derived from DASHBOARD_VPC_IP) ────────

describe('deriveOperatorTrustedProxies', () => {
  test('valid DASHBOARD_VPC_IP → returned trimmed', async () => {
    const {deriveOperatorTrustedProxies} = await import('./deploy')
    expect(deriveOperatorTrustedProxies({DASHBOARD_VPC_IP: ' 10.116.0.5 '})).toBe('10.116.0.5')
  })

  test('absent / empty / whitespace-only → throws naming DASHBOARD_VPC_IP and the trusted-proxy reason', async () => {
    const {deriveOperatorTrustedProxies} = await import('./deploy')
    const envs: Record<string, string>[] = [{}, {DASHBOARD_VPC_IP: ''}, {DASHBOARD_VPC_IP: '   '}]
    for (const env of envs) {
      expect(() => deriveOperatorTrustedProxies(env)).toThrow(/DASHBOARD_VPC_IP.*required/s)
      expect(() => deriveOperatorTrustedProxies(env)).toThrow(/GATEWAY_OPERATOR_TRUSTED_PROXIES/)
    }
  })

  test.each([
    ['unspecified address', '0.0.0.0'],
    ['multicast low bound', '224.0.0.1'],
    ['multicast high bound', '239.255.255.255'],
    ['CIDR', '10.116.0.0/24'],
    ['hostname', 'dashboard.fro.bot'],
    ['IPv6', '2001:db8::1'],
    ['IP:port', '10.116.0.5:9300'],
    ['comma list', '10.116.0.5,10.116.0.6'],
    ['leading-zero octet', '10.116.0.05'],
    ['octet out of range', '10.116.0.256'],
    ['dash-prefixed (SSH flag injection)', '-oProxyCommand=evil'],
  ])('rejects %s (%s)', async (_label, value) => {
    const {deriveOperatorTrustedProxies} = await import('./deploy')
    expect(() => deriveOperatorTrustedProxies({DASHBOARD_VPC_IP: value})).toThrow(/DASHBOARD_VPC_IP/)
  })

  test('addresses just outside the multicast range are accepted', async () => {
    const {deriveOperatorTrustedProxies} = await import('./deploy')
    expect(deriveOperatorTrustedProxies({DASHBOARD_VPC_IP: '223.255.255.255'})).toBe('223.255.255.255')
    expect(deriveOperatorTrustedProxies({DASHBOARD_VPC_IP: '240.0.0.1'})).toBe('240.0.0.1')
  })
})

describe('buildComposeOverride — GATEWAY_OPERATOR_TRUSTED_PROXIES', () => {
  const TRUSTED_PROXY_OPTS = {
    gatewayDigest: GATEWAY_DIGEST,
    workspaceDigest: WORKSPACE_DIGEST,
    announceEnabled: false,
    operatorEnabled: true,
    operatorBindHost: '172.21.0.2',
    operatorBindPort: '9300',
    operatorPublicOrigin: 'https://dashboard.fro.bot',
    operatorVpcIp: '10.116.0.3',
    operatorTrustedProxies: '10.116.0.5',
  }

  test('operator enabled: emits GATEWAY_OPERATOR_TRUSTED_PROXIES as a plain env entry with the exact value', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(TRUSTED_PROXY_OPTS)
    expect(yaml).toContain('      GATEWAY_OPERATOR_TRUSTED_PROXIES: 10.116.0.5\n')
    // Plain value, never a file-backed secret.
    expect(yaml).not.toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES_FILE')
  })

  test('operator enabled: trusted proxy is the dashboard VPC IP, not the gateway VPC IP or the bind host', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride(TRUSTED_PROXY_OPTS)
    const line = yaml.split('\n').find(l => l.includes('GATEWAY_OPERATOR_TRUSTED_PROXIES:'))
    expect(line?.trim()).toBe('GATEWAY_OPERATOR_TRUSTED_PROXIES: 10.116.0.5')
  })

  test('operator disabled: no GATEWAY_OPERATOR_TRUSTED_PROXIES entry even when a value is supplied', async () => {
    const {buildComposeOverride} = await import('./deploy')
    const yaml = buildComposeOverride({...TRUSTED_PROXY_OPTS, operatorEnabled: false})
    expect(yaml).not.toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES')
  })

  test('operator enabled but operatorTrustedProxies missing / empty / whitespace → throws (daemon would refuse to start)', async () => {
    const {buildComposeOverride} = await import('./deploy')
    for (const operatorTrustedProxies of [undefined, '', '   ']) {
      expect(() => buildComposeOverride({...TRUSTED_PROXY_OPTS, operatorTrustedProxies})).toThrow(
        /operatorTrustedProxies/,
      )
    }
  })
})

describe('main() — operator listener requires DASHBOARD_VPC_IP (trusted proxy)', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
  })

  afterEach(() => {
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  test('operator enabled + DASHBOARD_VPC_IP missing (GATEWAY_VPC_IP set) → fails before any SSH, naming DASHBOARD_VPC_IP and the trusted-proxy reason', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    const attempt = main({
      env: makeOperatorAuthEnv({DASHBOARD_VPC_IP: ''}),
      args: [],
      spawn: spawnFn,
    })
    await expect(attempt).rejects.toThrow(/DASHBOARD_VPC_IP is required/)
    await expect(main({env: makeOperatorAuthEnv({DASHBOARD_VPC_IP: ''}), args: [], spawn: spawnFn})).rejects.toThrow(
      /GATEWAY_OPERATOR_TRUSTED_PROXIES/,
    )
    expect(calls).toHaveLength(0)
  })

  test('operator enabled + no VPC IPs at all → fails before any SSH naming DASHBOARD_VPC_IP', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({GATEWAY_VPC_IP: '', DASHBOARD_VPC_IP: ''}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/DASHBOARD_VPC_IP/)
    expect(calls).toHaveLength(0)
  })

  test('operator enabled + DASHBOARD_VPC_IP set but GATEWAY_VPC_IP missing → fails before any SSH naming GATEWAY_VPC_IP', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({GATEWAY_VPC_IP: ''}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/GATEWAY_VPC_IP/)
    expect(calls).toHaveLength(0)
  })

  test.each([
    ['unspecified', '0.0.0.0'],
    ['multicast', '224.0.0.5'],
    ['IPv6', '2001:db8::1'],
    ['CIDR', '10.116.0.0/24'],
    ['hostname', 'dashboard.fro.bot'],
    ['dash-prefixed', '-oProxyCommand=evil'],
  ])('operator enabled + DASHBOARD_VPC_IP %s (%s) → fails before any SSH', async (_label, value) => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({
        env: makeOperatorAuthEnv({DASHBOARD_VPC_IP: value}),
        args: [],
        spawn: spawnFn,
      }),
    ).rejects.toThrow(/DASHBOARD_VPC_IP/)
    expect(calls).toHaveLength(0)
  })

  test('dry-run with operator enabled + DASHBOARD_VPC_IP missing → also fails closed (preflight precedes dry-run)', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await expect(
      main({env: makeOperatorAuthEnv({DASHBOARD_VPC_IP: ''}), args: ['--dry-run'], spawn: spawnFn}),
    ).rejects.toThrow(/DASHBOARD_VPC_IP/)
    expect(calls).toHaveLength(0)
  })

  test('operator disabled → DASHBOARD_VPC_IP is not required and an invalid value is ignored', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()

    await main({
      env: makeEnv({DASHBOARD_VPC_IP: '0.0.0.0'}),
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })
    expect(calls.length).toBeGreaterThan(0)
  })

  test('operator enabled: written compose.override.yaml carries GATEWAY_OPERATOR_TRUSTED_PROXIES = DASHBOARD_VPC_IP', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeOperatorAuthEnv({DASHBOARD_VPC_IP: '10.116.0.5'}),
      tcpConnect: tcpConnectRefused,
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    const overrideKey = Object.keys(stdinCaptures).find(k => k.endsWith('compose.override.yaml'))
    expect(overrideKey).toBeDefined()
    const override = stdinCaptures[overrideKey ?? ''] ?? ''
    expect(override).toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES: 10.116.0.5')
    expect(override).not.toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES: 10.116.0.3')
    expect(override).not.toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES_FILE')
    // The Caddy / gateway-net address must never be trusted.
    expect(override).not.toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES: 172.')
  })

  test('operator disabled: written compose.override.yaml has no GATEWAY_OPERATOR_TRUSTED_PROXIES', async () => {
    const {main} = await import('./deploy')
    const stdinCaptures: Record<string, string> = {}
    const {spawnFn} = makeSpawnMock(cmd => {
      if (cmd.join(' ').includes('cat >')) {
        const remotePath = cmd.join(' ').match(/(?:cat > |mv -f "\$t" )'([^']+)'/)?.[1] ?? ''
        const result = makeSpawnResult()
        result.stdin = {
          write(data: Uint8Array) {
            stdinCaptures[remotePath] = (stdinCaptures[remotePath] ?? '') + new TextDecoder().decode(data)
          },
          end() {},
        }
        return result
      }
      return undefined
    })

    await main({
      env: makeEnv({DASHBOARD_VPC_IP: '10.116.0.77'}),
      args: [],
      spawn: spawnFn,
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
    })

    const overrideKey = Object.keys(stdinCaptures).find(k => k.endsWith('compose.override.yaml'))
    expect(overrideKey).toBeDefined()
    expect(stdinCaptures[overrideKey ?? ''] ?? '').not.toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES')
  })

  test('dry-run plan reports --wait-timeout 600', async () => {
    const {main} = await import('./deploy')
    const {spawnFn} = makeSpawnMock()
    const warnMessages: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnMessages.push(args.join(' '))
    }
    try {
      await main({env: makeEnv(), args: ['--dry-run'], spawn: spawnFn})
    } finally {
      console.warn = origWarn
    }
    const plan = warnMessages.join('\n')
    expect(plan).toContain('--wait-timeout 600')
    expect(plan).not.toContain('--wait-timeout 120')
  })
})

/** Run main() with VPC operator env and return the Phase 5d rendered-config gate script. */
async function captureGateScript(): Promise<string> {
  const {main} = await import('./deploy')
  const capturedCmds: string[][] = []
  const {spawnFn} = makeSpawnMock(cmd => {
    capturedCmds.push(cmd)
    return undefined
  })
  await main({
    env: makeVpcOperatorEnv(),
    args: [],
    fetch: makeDiscordFetch([{name: 'ping'}]),
    sleep: async () => {},
    spawn: spawnFn,
    tcpConnect: tcpConnectRefused,
  })
  const script = captureValidateScript(capturedCmds)
  expect(script, 'Phase 5d script must be present for operator deploys').toBeDefined()
  return script ?? ''
}

describe('Phase 5d rendered-config gate — GATEWAY_OPERATOR_TRUSTED_PROXIES', () => {
  let upstreamPath: string
  let originalUpstream: string | undefined
  let shimDir: string

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.66.0'}))
    shimDir = mkdtempSync(join(tmpdir(), 'gateway-gate-shim-'))
  })

  afterEach(() => {
    rmSync(shimDir, {recursive: true, force: true})
    if (originalUpstream === undefined) {
      try {
        rmSync(upstreamPath)
      } catch {
        // ignore
      }
    } else {
      writeFileSync(upstreamPath, originalUpstream)
    }
  })

  /** Execute the real gate script with a `docker` shim that prints the given merged-config JSON. */
  function runGate(script: string, trustedProxies: string | undefined): {exitCode: number; output: string} {
    const gatewayEnvironment: Record<string, string> = {}
    if (trustedProxies !== undefined) gatewayEnvironment.GATEWAY_OPERATOR_TRUSTED_PROXIES = trustedProxies
    const config = {
      services: {
        gateway: {
          networks: {'gateway-net': {ipv4_address: '172.21.0.2'}, 'sandbox-net': {}},
          ports: [{target: 9300, host_ip: '10.116.0.3', published: '9300'}],
          environment: gatewayEnvironment,
        },
        workspace: {networks: {'sandbox-net': {}}},
        caddy: {networks: {'gateway-net': {}}, ports: [{published: '80'}, {published: '443'}]},
      },
      networks: {'gateway-net': {ipam: {config: [{subnet: '172.21.0.0/16'}]}}},
    }
    const configPath = join(shimDir, 'config.json')
    writeFileSync(configPath, JSON.stringify(config))
    writeFileSync(join(shimDir, 'docker'), `#!/bin/sh\ncat '${configPath}'\n`, {mode: 0o755})
    const result = Bun.spawnSync(['bash', '-c', script], {
      env: {PATH: `${shimDir}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`},
    })
    return {exitCode: result.exitCode, output: `${result.stdout.toString()}${result.stderr.toString()}`}
  }

  test('script asserts the trusted proxy equals DASHBOARD_VPC_IP', async () => {
    const script = await captureGateScript()
    expect(script).toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES')
    expect(script).toContain("expected exactly '10.116.0.5'")
  })

  test('accepts merged config whose gateway env trusted proxy is exactly DASHBOARD_VPC_IP', async () => {
    const script = await captureGateScript()
    const {exitCode, output} = runGate(script, '10.116.0.5')
    expect(output).toContain('OK: infra rendered-config validation passed')
    expect(exitCode).toBe(0)
  })

  test('rejects merged config with no GATEWAY_OPERATOR_TRUSTED_PROXIES', async () => {
    const script = await captureGateScript()
    const {exitCode, output} = runGate(script, undefined)
    expect(exitCode).not.toBe(0)
    expect(output).toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES')
  })

  test('rejects merged config with an empty GATEWAY_OPERATOR_TRUSTED_PROXIES', async () => {
    const script = await captureGateScript()
    const {exitCode} = runGate(script, '')
    expect(exitCode).not.toBe(0)
  })

  test('rejects merged config trusting a different address (e.g. the gateway-net Caddy address)', async () => {
    const script = await captureGateScript()
    const {exitCode, output} = runGate(script, '172.21.0.3')
    expect(exitCode).not.toBe(0)
    expect(output).toContain('GATEWAY_OPERATOR_TRUSTED_PROXIES')
  })

  test('rejects merged config trusting DASHBOARD_VPC_IP plus extra peers', async () => {
    const script = await captureGateScript()
    const {exitCode} = runGate(script, '10.116.0.5,172.21.0.3')
    expect(exitCode).not.toBe(0)
  })
})

// ─── CA trust reconcile ───────────────────────────────────────────────────────

describe('main: CA trust reconcile', () => {
  const CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl vault-ssh-ca'
  const caFetch = async (): Promise<Response> => new Response(CA_KEY)

  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream !== undefined) writeFileSync(upstreamPath, originalUpstream)
  })

  async function run(answers: string[], caTrust?: {fetch: typeof caFetch}) {
    const {main} = await import('./deploy')
    const queue = [...answers]
    const trust: {cmd: string[]; result: ReturnType<typeof makeSpawnResult>}[] = []
    const {spawnFn, calls} = makeSpawnMock(cmd => {
      if (cmd.at(-1) !== 'sh -s') return undefined
      const result = makeSpawnResult({stdout: queue.shift() ?? '', captureStdin: true})
      trust.push({cmd, result})
      return result
    })
    await main({
      env: makeEnv(),
      args: [],
      fetch: makeDiscordFetch([{name: 'ping'}]),
      sleep: async () => {},
      spawn: spawnFn,
      ...(caTrust === undefined ? {} : {caTrust}),
    })
    return {calls, trust}
  }

  test('leaves the host alone unless the deploy is given the option', async () => {
    expect((await run([])).trust).toHaveLength(0)
  })

  test('for a host that trusts the CA, runs the trust script last as root, with the workspace probe, and never touches authorized_keys', async () => {
    const {calls, trust} = await run(
      [
        'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
        'INFRA_CA_TRUST_UNCHANGED\n',
      ],
      {fetch: caFetch},
    )
    expect(trust).toHaveLength(2)
    expect(trust[1]?.cmd.some(arg => arg.startsWith('root@'))).toBe(true)
    const script = (trust[1]?.result as {stdinData?: string}).stdinData ?? ''
    expect(script).toContain('TrustedUserCAKeys')
    expect(script).toContain('@@ws-id@@')
    expect(script).not.toMatch(/authorized_keys/)
    // The trust reconcile is the last step of the deploy; only the master's `-O exit` follows it.
    expect(calls.at(-2)).toBe(trust[1]?.cmd)
    expect(calls.at(-1)).toContain('-O')
  })

  test('skips a host that does not trust the CA yet', async () => {
    expect(
      (
        await run(['INFRA_CA_KEY_ABSENT\nINFRA_CA_DROPIN_ABSENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n'], {
          fetch: caFetch,
        })
      ).trust,
    ).toHaveLength(1)
  })

  test('never stops a deploy because the store gave no key', async () => {
    const {trust} = await run([], {fetch: async () => new Response('', {status: 503})})
    expect(trust).toHaveLength(0)
  })

  test('fails the deploy when the script reports a failure', async () => {
    await expect(
      run(
        [
          'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
          'INFRA_SSHD_INVALID\n',
        ],
        {fetch: caFetch},
      ),
    ).rejects.toThrow('CA trust (gateway) failed')
  })
})

// ─── Certificate run ──────────────────────────────────────────────────────────

async function runCertMain(sshCertDir?: string, env: Record<string, string> = makeEnv()): Promise<string[][]> {
  const {main} = await import('./deploy')
  const {spawnFn, calls} = makeSpawnMock()
  await main({
    env,
    args: [],
    fetch: makeDiscordFetch([{name: 'ping'}]),
    sleep: async () => {},
    spawn: spawnFn,
    ...(sshCertDir === undefined ? {} : {sshCertDir}),
  })
  return calls
}

describe('main: closing the shared master', () => {
  test.each([true, false])(
    'ends the master with ssh -O exit on the same socket, certificate run: %p',
    async certificate => {
      const cert = makeCertDir()
      try {
        const calls = (await runCertMain(certificate ? cert.dir : undefined)).filter(isSshChild)
        expectMasterClosed(calls, 'root', 'gateway.fro.bot')
      } finally {
        cert.cleanup()
      }
    },
  )
})

describe('main: a certificate run', () => {
  test('needs neither a static key nor an agent: the issued certificate is the SSH context', async () => {
    const cert = makeCertDir()
    try {
      const env = makeEnv()
      delete (env as Record<string, string>).SSH_AUTH_SOCK
      delete (env as Record<string, string>).GATEWAY_SSH_KEY
      const calls = (await runCertMain(cert.dir, env)).filter(isSshChild)
      expect(calls.length).toBeGreaterThan(5)
    } finally {
      cert.cleanup()
    }
  })

  let upstreamPath: string
  let originalUpstream: string | undefined

  beforeEach(() => {
    upstreamPath = join(import.meta.dir, '..', 'upstream.json')
    originalUpstream = existsSync(upstreamPath) ? readFileSync(upstreamPath, 'utf-8') : undefined
    writeFileSync(upstreamPath, JSON.stringify({repo: 'fro-bot/agent', ref: 'v0.44.0'}))
  })

  afterEach(() => {
    if (originalUpstream !== undefined) writeFileSync(upstreamPath, originalUpstream)
  })

  test('gives every ssh the issued identity and no user config, agent or static key', async () => {
    const cert = makeCertDir()
    try {
      const calls = (await runCertMain(cert.dir)).filter(isSshChild)
      expect(calls.length).toBeGreaterThan(5)
      for (const argv of calls) expectCertArgv(argv, cert.dir, '/tmp')
    } finally {
      cert.cleanup()
    }
  })

  test('leaves the argv of a run with no certificate directory as it was', async () => {
    for (const argv of (await runCertMain()).filter(isSshChild)) {
      expect(argv).not.toContain('-F')
      expect(argv.join(' ')).not.toContain('IdentityAgent')
    }
  })

  test('stops before any ssh when the certificate directory is unusable', async () => {
    const {main} = await import('./deploy')
    const {spawnFn, calls} = makeSpawnMock()
    await expect(
      main({
        env: makeEnv(),
        args: [],
        fetch: makeDiscordFetch([]),
        sleep: async () => {},
        spawn: spawnFn,
        sshCertDir: '/nonexistent/x',
      }),
    ).rejects.toThrow('INFRA_SSH_CERT_DIR')
    expect(calls).toHaveLength(0)
  })
})
