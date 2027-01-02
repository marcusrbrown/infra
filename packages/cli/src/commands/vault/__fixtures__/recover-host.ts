import type {RunProcess} from '../recover'

import {Buffer} from 'node:buffer'
import {buildEnvFileContents} from '../../../../../../apps/dashboard/src/deploy'
import {
  buildComposeOverride,
  buildGatewayEnvFileContents,
  buildSecretFileList,
  normalizePemPrivateKey,
  WORKSPACE_PERMISSION_POLICY,
} from '../../../../../../apps/gateway/src/deploy'
import {buildEnvFile, buildSecretFiles, readInputs} from '../../../../../../apps/traces/src/deploy'

/**
 * Hosts for the recover tests, built from the real deploy builders, so a recovered value is compared with what the
 * deploy actually writes and not with this test's idea of it. Every value is a decoy: no output may carry one.
 *
 * `inputs` is what the operator entered; `files` is what the deploy wrote to the host from it (absolute path → bytes);
 * `expected` is what `inputs recover` must store, name → exact bytes.
 */

export interface HostFixture {
  /** What the operator entered. */
  inputs: Record<string, string>
  /** What the deploy wrote: absolute path → bytes. */
  files: Map<string, string>
  /** What recover must store for each name (where it differs from `inputs`, the deploy changed the bytes). */
  expected: Record<string, string>
}

const b64url = (bytes: Buffer): string => bytes.toString('base64url')
const pem = (label: string, trailingNewline: boolean): string =>
  `-----BEGIN RSA PRIVATE KEY-----\nMIIEdecoy${label}AAAA\nbbbbCCCCdddd${label}EEEE\n-----END RSA PRIVATE KEY-----${trailingNewline ? '\n' : ''}`

/** A permission block the deploy injects; recover keeps it, since the original cannot be told apart from it. */
export const POLICY = WORKSPACE_PERMISSION_POLICY

export function gatewayFixture(overrides: Record<string, string | undefined> = {}): HostFixture {
  const inputs: Record<string, string> = {
    DISCORD_TOKEN: 'decoy-discord-token-0001',
    DISCORD_APPLICATION_ID: '111111111111111111',
    DISCORD_GUILD_ID: '222222222222222222',
    AWS_ACCESS_KEY_ID: 'AKIADECOYACCESSKEY1',
    AWS_SECRET_ACCESS_KEY: 'decoy-aws-secret-key-0002',
    AWS_SESSION_TOKEN: 'decoy-aws-session-token-0003',
    S3_BUCKET: 'decoy-bucket-name',
    S3_REGION: 'eu-decoy-1',
    S3_ENDPOINT: 'https://s3.decoy.test',
    GH_APP_ID: '123456',
    // No trailing newline and real newlines: the deploy adds the trailing one.
    GH_APP_PRIVATE_KEY: pem('GW', false),
    WORKSPACE_OPENCODE_TOKEN: 'decoy-opencode-token-0004',
    WORKSPACE_OPENCODE_AUTH: 'decoy-opencode-auth-0005',
    WORKSPACE_OPENCODE_URL: 'https://opencode.decoy.test',
    WORKSPACE_OPENCODE_MODEL: 'anthropic/claude-sonnet-4-6',
    // A `$` the deploy doubles, and a literal `$$` it quadruples.
    WORKSPACE_OPENCODE_CONFIG:
      '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1","apiKey":"$DECOY_KEY"}}},"note":"cost $$5 # not a comment"}',
    WORKSPACE_OPENCODE_READY_TIMEOUT_MS: '90000',
    DISCORD_PRIVILEGED_INTENTS: 'message_content',
    FRO_BOT_PAT: 'decoy-fro-bot-pat-0008',
    GATEWAY_TRIGGER_ROLE_ID: '333333333333333333',
    GATEWAY_BINDER_ALLOWLIST: '444444444444444444\n555555555555555555',
    GATEWAY_WEBHOOK_SECRET: 'decoy-webhook-secret-0006',
    GATEWAY_PRESENCE_CHANNEL_ID: '666666666666666666',
    GATEWAY_OPERATOR_BIND_HOST: '172.21.0.10',
    GATEWAY_OPERATOR_BIND_PORT: '9300',
    GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.decoy.test',
    GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'decoy-oauth-client-id',
    GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'decoy-oauth-client-secret-0007',
    GATEWAY_OPERATOR_CSRF_SECRET: b64url(Buffer.alloc(32, 7)),
    GATEWAY_OPERATOR_ALLOWLIST: '# operators\n777777\n888888',
    GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS: '/,/runs',
    GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS: '600000',
    GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS: '20',
    GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: b64url(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 9)])),
    GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: b64url(Buffer.alloc(32, 11)),
    GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'https://dashboard.decoy.test/privacy',
    GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: '3',
    GATEWAY_VPC_IP: '10.116.0.3',
    DASHBOARD_VPC_IP: '10.116.0.2',
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete inputs[name]
    else inputs[name] = value
  }

  const root = '/opt/gateway/deploy'
  const files = new Map<string, string>()
  const secrets = buildSecretFileList({...inputs, GATEWAY_HOST: 'gateway.decoy.test'})
  for (const secret of secrets) files.set(`${root}/secrets/${secret.name}`, secret.content)
  files.set(
    `${root}/.env`,
    buildGatewayEnvFileContents({
      objectStoreHosts: 'decoy-bucket-name.s3.decoy.test',
      model: inputs.WORKSPACE_OPENCODE_MODEL ?? '',
      config: inputs.WORKSPACE_OPENCODE_CONFIG ?? '',
      ...(inputs.WORKSPACE_OPENCODE_READY_TIMEOUT_MS === undefined
        ? {}
        : {readyTimeoutMs: Number(inputs.WORKSPACE_OPENCODE_READY_TIMEOUT_MS)}),
    }),
  )
  const operatorOn = Boolean(inputs.GATEWAY_OPERATOR_BIND_HOST)
  const authOn = Boolean(inputs.GATEWAY_OPERATOR_GITHUB_CLIENT_ID)
  files.set(
    `${root}/compose.override.yaml`,
    buildComposeOverride({
      gatewayDigest: `sha256:${'a'.repeat(64)}`,
      workspaceDigest: `sha256:${'b'.repeat(64)}`,
      announceEnabled: Boolean(inputs.GATEWAY_WEBHOOK_SECRET),
      operatorEnabled: operatorOn,
      ...(operatorOn
        ? {
            operatorBindHost: inputs.GATEWAY_OPERATOR_BIND_HOST,
            operatorBindPort: inputs.GATEWAY_OPERATOR_BIND_PORT,
            operatorPublicOrigin: inputs.GATEWAY_OPERATOR_PUBLIC_ORIGIN,
            operatorVpcIp: inputs.GATEWAY_VPC_IP,
            operatorTrustedProxies: inputs.DASHBOARD_VPC_IP,
          }
        : {}),
      operatorAuthEnabled: operatorOn && authOn,
      ...(operatorOn && authOn
        ? {
            operatorGithubClientIdFile: 'gateway-operator-github-client-id',
            operatorGithubClientSecretFile: 'gateway-operator-github-client-secret',
            operatorCsrfSecretFile: 'gateway-operator-csrf-secret',
            operatorAllowlistFile: 'gateway-operator-allowlist',
            operatorOauthAllowedReturnPaths: inputs.GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS,
            operatorOauthStateTtlMs: inputs.GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS,
            operatorOauthMaxOutstandingAttempts: inputs.GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS,
          }
        : {}),
      operatorPushEnabled: Boolean(inputs.GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY),
    }),
  )

  const expected: Record<string, string> = {...inputs}
  expected.GH_APP_PRIVATE_KEY = normalizePemPrivateKey(inputs.GH_APP_PRIVATE_KEY ?? '')
  // The deploy re-serialises the JSON and injects its permission block; recover stores that, with `$$` turned back.
  expected.WORKSPACE_OPENCODE_CONFIG = JSON.stringify({
    ...(JSON.parse(inputs.WORKSPACE_OPENCODE_CONFIG ?? '{}') as object),
    permission: POLICY,
  })
  return {inputs, files, expected}
}

export function dashboardFixture(overrides: Record<string, string | undefined> = {}): HostFixture {
  const inputs: Record<string, string> = {
    DASHBOARD_GITHUB_APP_ID: '424242',
    DASHBOARD_GITHUB_APP_KEY: pem('DA', true),
    DASHBOARD_FRO_BOT_APP_ID: '535353',
    DASHBOARD_FRO_BOT_APP_KEY: pem('FB', false),
    DASHBOARD_OAUTH_CLIENT_ID: 'decoy-dashboard-client-id',
    DASHBOARD_OAUTH_CLIENT_SECRET: 'decoy-dashboard-client-secret-0008',
    DASHBOARD_OPERATOR_LOGIN: 'decoy-operator',
    DASHBOARD_COOKIE_KEY: 'decoy-cookie-key-0009',
    GATEWAY_VPC_IP: '10.116.0.3',
    DASHBOARD_OPERATOR_PUSH_ENABLED: 'true',
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete inputs[name]
    else inputs[name] = value
  }
  const root = '/opt/dashboard'
  const files = new Map<string, string>()
  files.set(
    `${root}/.env`,
    buildEnvFileContents({
      domain: 'dashboard.decoy.test',
      githubAppId: inputs.DASHBOARD_GITHUB_APP_ID ?? '',
      froBotAppId: inputs.DASHBOARD_FRO_BOT_APP_ID ?? '',
      oauthClientId: inputs.DASHBOARD_OAUTH_CLIENT_ID ?? '',
      oauthClientSecret: inputs.DASHBOARD_OAUTH_CLIENT_SECRET ?? '',
      operatorLogin: inputs.DASHBOARD_OPERATOR_LOGIN ?? '',
      cookieKey: inputs.DASHBOARD_COOKIE_KEY ?? '',
      ...(inputs.GATEWAY_VPC_IP === undefined ? {} : {gatewayVpcIp: inputs.GATEWAY_VPC_IP}),
      ...(inputs.DASHBOARD_OPERATOR_PUSH_ENABLED === undefined
        ? {}
        : {operatorPushEnabled: inputs.DASHBOARD_OPERATOR_PUSH_ENABLED}),
    }),
  )
  // The deploy publishes each PEM with one trailing newline.
  const withNewline = (value: string): string => (value.endsWith('\n') ? value : `${value}\n`)
  files.set(`${root}/config/github-app.pem`, withNewline(inputs.DASHBOARD_GITHUB_APP_KEY ?? ''))
  files.set(`${root}/config/fro-bot-app.pem`, withNewline(inputs.DASHBOARD_FRO_BOT_APP_KEY ?? ''))

  const expected: Record<string, string> = {...inputs}
  expected.DASHBOARD_GITHUB_APP_KEY = withNewline(inputs.DASHBOARD_GITHUB_APP_KEY ?? '')
  expected.DASHBOARD_FRO_BOT_APP_KEY = withNewline(inputs.DASHBOARD_FRO_BOT_APP_KEY ?? '')
  return {inputs, files, expected}
}

export function tracesFixture(options: {withLangfuseKey?: boolean} = {}): HostFixture {
  const withKey = options.withLangfuseKey ?? true
  const inputs: Record<string, string> = {
    TRACES_HOST: 'traces.decoy.test',
    TRACES_POSTGRES_PASSWORD: 'decoy-postgres-password-000001',
    TRACES_CLICKHOUSE_PASSWORD: 'decoy-clickhouse-password-000002',
    TRACES_CLICKHOUSE_READER_PASSWORD: 'decoy-clickhouse-reader-0000003',
    TRACES_REDIS_PASSWORD: 'decoy-redis-password-000004',
    TRACES_MINIO_PASSWORD: 'decoy-minio-password-000005',
    TRACES_NEXTAUTH_SECRET: 'decoy-nextauth-secret-0000000000006',
    TRACES_SALT: 'decoy-salt-0000007',
    TRACES_ENCRYPTION_KEY: 'ab'.repeat(32),
    TRACES_GRAFANA_ADMIN_PASSWORD: 'decoy-grafana-admin-password-08',
    TRACES_GRAFANA_SECRET_KEY: 'decoy-grafana-secret-key-09',
    TRACES_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123456789012345678/decoyWebhookToken0123456789abcdef',
    TRACES_LANGFUSE_USER_EMAIL: 'operator@example.com',
    TRACES_LANGFUSE_USER_PASSWORD: 'decoy-langfuse-pass-0010',
    ...(withKey
      ? {TRACES_LANGFUSE_PUBLIC_KEY: 'pk-lf-decoy-public-key', TRACES_LANGFUSE_SECRET_KEY: 'sk-lf-decoy-secret-key'}
      : {}),
    TRACES_DOMAIN: 'traces.decoy.test',
    TRACES_COLLECTOR_IMAGE: `ghcr.io/marcusrbrown/infra/traces-collector@sha256:${'c'.repeat(64)}`,
    SSH_AUTH_SOCK: '/tmp/decoy-agent.sock',
  }
  const deployInputs = readInputs(inputs)
  const root = '/mnt/traces/app'
  const files = new Map<string, string>()
  files.set(`${root}/.env`, buildEnvFile(deployInputs))
  for (const file of buildSecretFiles(deployInputs)) files.set(`${root}/${file.path}`, file.content)

  const expected: Record<string, string> = {...inputs}
  delete expected.TRACES_HOST
  delete expected.TRACES_DOMAIN
  delete expected.TRACES_COLLECTOR_IMAGE
  delete expected.SSH_AUTH_SOCK
  return {inputs, files, expected}
}

// ─── A host that answers the read script ─────────────────────────────────────

export interface FakeHostBehaviour {
  /** The files the host holds, absolute path → bytes. */
  files: ReadonlyMap<string, string>
  /** Directories that exist though no file under them is listed. */
  dirs?: readonly string[]
  /** Directories that do not exist even though files are listed under them. */
  noDirs?: readonly string[]
  /** Paths that exist and cannot be read. */
  unreadable?: readonly string[]
  /** What `ssh` exits with. 255 is a connection failure. */
  exitCode?: number
  /** What the host prints instead of following the protocol. */
  garbage?: string
}

/** What `od -An -v -tx1` prints: sixteen bytes a line, each as two hex digits after a space. */
const odLines = (content: string): string[] => {
  const bytes = [...Buffer.from(content, 'utf8')].map(byte => byte.toString(16).padStart(2, '0'))
  const lines: string[] = []
  for (let index = 0; index < bytes.length; index += 16) lines.push(` ${bytes.slice(index, index + 16).join(' ')}`)
  return lines
}

/** Answers the `rd <id> <dir> <path>` lines of a read script from `behaviour`, in the script's own protocol. */
export function answerScript(script: string, behaviour: FakeHostBehaviour): string {
  if (behaviour.garbage !== undefined) return behaviour.garbage
  const out: string[] = []
  for (const line of script.split('\n')) {
    const match = /^rd (f\d+) (\S+) (\S+)$/.exec(line)
    if (match === null) continue
    const [, id, dir, path] = match as unknown as [string, string, string, string]
    const dirExists =
      !(behaviour.noDirs ?? []).includes(dir) &&
      ((behaviour.dirs ?? []).includes(dir) || [...behaviour.files.keys()].some(file => file.startsWith(`${dir}/`)))
    if (!dirExists) {
      out.push(`NODIR ${id}`)
      continue
    }
    const content = behaviour.files.get(path)
    if (content === undefined) {
      out.push(`MISSING ${id}`)
      continue
    }
    out.push(`FILE ${id}`)
    if ((behaviour.unreadable ?? []).includes(path)) {
      out.push(`FAIL ${id}`)
      continue
    }
    out.push(...odLines(content))
    out.push(`END ${id}`)
  }
  return `${out.join('\n')}\n`
}

export interface RemoteLog {
  /** Every ssh argv, the script last. */
  calls: string[][]
  /** Hosts connected to, in order. */
  hosts: string[]
}

/** A `runRemote` that answers per host name, and records what it was asked. */
export function fakeRemote(hosts: Record<string, FakeHostBehaviour>): {run: RunProcess; log: RemoteLog} {
  const log: RemoteLog = {calls: [], hosts: []}
  const run: RunProcess = async argv => {
    log.calls.push(argv)
    const target = argv.find(arg => /^[a-z]+@/.test(arg)) ?? ''
    const host = target.split('@')[1] ?? ''
    log.hosts.push(host)
    const behaviour = hosts[host]
    if (behaviour === undefined) return {exitCode: 255, stdout: ''}
    return {exitCode: behaviour.exitCode ?? 0, stdout: answerScript(argv.at(-1) ?? '', behaviour)}
  }
  return {run, log}
}

/** A `runGh` that answers `gh variable list --json name,value` per scope, and records the argv and environment. */
export function fakeGh(scopes: Record<string, Record<string, string> | 'fail'>): {
  run: RunProcess
  calls: {argv: string[]; env: Record<string, string>}[]
} {
  const calls: {argv: string[]; env: Record<string, string>}[] = []
  const run: RunProcess = async (argv, env) => {
    calls.push({argv, env})
    const at = argv.indexOf('--env')
    const scope = at === -1 ? 'repository' : (argv[at + 1] ?? '')
    const answer = scopes[scope]
    if (answer === undefined || answer === 'fail') return {exitCode: 1, stdout: ''}
    return {
      exitCode: 0,
      stdout: JSON.stringify(Object.entries(answer).map(([name, value]) => ({name, value}))),
    }
  }
  return {run, calls}
}
