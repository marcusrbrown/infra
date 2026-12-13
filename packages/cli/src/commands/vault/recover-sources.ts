import {Buffer} from 'node:buffer'
import {isIPv4} from 'node:net'

/**
 * Where each operator input lives on a host or in GitHub, and how to turn what is there back into the bytes the operator
 * entered. This is the whole source map behind `infra vault inputs recover`: pure data and pure functions, no I/O. The
 * command (`recover.ts`) reads the hosts and GitHub and hands the results here.
 *
 * Each table entry mirrors what a deploy writes (`apps/gateway/src/deploy.ts`, `apps/dashboard/src/deploy.ts`,
 * `apps/traces/src/deploy.ts`). `packages/` never imports `apps/`, so a test pins the file names and the line formats to
 * those sources instead. `apps/vault/config/inputs.json` stays names-only: it says which record holds an input and where it
 * is recovered from (`host-file`, `github-variable`); the path and the format of each source live here, once.
 *
 * Nothing here prints or logs a value. A value travels in an `Observation` and is dropped by the caller after the write.
 */

export const RECOVER_APPS = ['gateway', 'dashboard', 'traces'] as const
export type RecoverApp = (typeof RECOVER_APPS)[number]

/** The GitHub scope a variable is read from: an app's Environment, or the repository (`TRACES_INGEST_OPEN`). */
export type VariableScope = RecoverApp | 'repository'

/** The directory each app's deploy writes its files under. Every source path below is relative to it. */
export const APP_ROOT: Readonly<Record<RecoverApp, string>> = {
  gateway: '/opt/gateway/deploy',
  dashboard: '/opt/dashboard',
  traces: '/mnt/traces/app',
}

/** The input in `config/hosts` that names each app's SSH host. */
export const HOST_INPUT: Readonly<Record<RecoverApp, string>> = {
  gateway: 'GATEWAY_HOST',
  dashboard: 'DASHBOARD_DOMAIN',
  traces: 'TRACES_HOST',
}

const OVERRIDE_FILE = 'compose.override.yaml'
const ENV_FILE = '.env'
const LANGFUSE_BASIC_FILE = 'secrets/collector/langfuse-basic'

// ─── The source table ─────────────────────────────────────────────────────────

export type Source =
  /** A GitHub Actions variable (never a secret: secrets are write-only). */
  | {kind: 'variable'; scope: VariableScope; name: string}
  /** A whole file, byte for byte: a secret file the deploy wrote, or a PEM. */
  | {kind: 'file'; app: RecoverApp; path: string}
  /** One `KEY=value` line of the deploy's `.env`, read raw (the deploy writes no quotes and no escapes but `$$`). */
  | {kind: 'env-line'; app: RecoverApp; key: string; unescape?: 'compose-dollar'}
  /** One `KEY: value` line of the gateway's `compose.override.yaml` environment block. */
  | {kind: 'override-env'; key: string}
  /** An address the gateway's override carries inside another line (the trusted proxy, or the published port's IP). */
  | {kind: 'override-address'; which: 'dashboard-vpc' | 'gateway-vpc'}
  /** One half of the collector's `base64(public:secret)` credential file. */
  | {kind: 'langfuse-basic'; part: 'public' | 'secret'}

export type BundleName = 'vapid' | 'langfuse-key'
/** `operator`: the listener is on. `operator-auth`: the listener is on and its four auth values were all set. */
export type Gate = 'operator' | 'operator-auth'

/** What each bundle is called in a report, and what it needs of the host. */
export const BUNDLES: Readonly<Record<BundleName, string>> = {
  vapid: 'the four GATEWAY_OPERATOR_PUSH_VAPID_* inputs',
  'langfuse-key': 'the Langfuse public and secret key',
}

export interface InputRecovery {
  name: string
  /** The app the report groups the input under. */
  group: RecoverApp
  /**
   * `first`: the sources are tried in order and the first value wins (a GitHub variable is the original, the host's file
   * is what the deploy made of it). `agree`: the sources are copies of one value and must not disagree.
   */
  merge: 'first' | 'agree'
  sources: readonly Source[]
  /**
   * Inputs that are written all together or not at all. The host and the store are both held to it: the group is
   * recovered whole (all values, or all unset) or not at all, and it is never half-written into the store.
   */
  bundle?: BundleName
  /**
   * The deploy writes this input only while a feature is on, and the host's override shows whether it is. When the feature
   * is off, a missing value says nothing about the GitHub secret, which the deploy ignored.
   */
  gate?: Gate
  /** Why a value is refused, or `undefined` when it is acceptable. The reason never quotes the value. */
  validate?: (value: string) => string | undefined
}

const gatewayFile = (name: string): Source => ({kind: 'file', app: 'gateway', path: `secrets/${name}`})

/** Gateway inputs the deploy writes verbatim to `secrets/<file>` (`buildSecretFileList`, the operator and VAPID specs). */
const GATEWAY_SECRET_FILES = {
  AWS_ACCESS_KEY_ID: 'aws-access-key-id',
  AWS_SECRET_ACCESS_KEY: 'aws-secret-access-key',
  AWS_SESSION_TOKEN: 'aws-session-token',
  DISCORD_APPLICATION_ID: 'discord-application-id',
  DISCORD_GUILD_ID: 'discord-guild-id',
  DISCORD_PRIVILEGED_INTENTS: 'discord-privileged-intents',
  DISCORD_TOKEN: 'discord-token',
  GATEWAY_OPERATOR_ALLOWLIST: 'gateway-operator-allowlist',
  GATEWAY_OPERATOR_CSRF_SECRET: 'gateway-operator-csrf-secret',
  GATEWAY_OPERATOR_GITHUB_CLIENT_ID: 'gateway-operator-github-client-id',
  GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: 'gateway-operator-github-client-secret',
  GATEWAY_PRESENCE_CHANNEL_ID: 'gateway-presence-channel-id',
  GATEWAY_TRIGGER_ROLE_ID: 'gateway-trigger-role-id',
  GATEWAY_WEBHOOK_SECRET: 'gateway-webhook-secret',
  // The deploy runs the PEM through `normalizePemPrivateKey` (real newlines, one trailing newline). It is stored as the
  // host holds it: that form is a fixed point of the same function, so the next deploy writes the same bytes.
  GH_APP_ID: 'github-app-id',
  GH_APP_PRIVATE_KEY: 'github-app-private-key',
  S3_BUCKET: 's3-bucket',
  S3_ENDPOINT: 's3-endpoint',
  S3_REGION: 's3-region',
  WORKSPACE_OPENCODE_AUTH: 'workspace-opencode-auth',
  WORKSPACE_OPENCODE_TOKEN: 'workspace-opencode-token',
  WORKSPACE_OPENCODE_URL: 'workspace-opencode-url',
} as const

/**
 * Gateway inputs that are GitHub Environment variables (the workflow reads them from `vars.`) and that the deploy also
 * writes to a file. The variable is the original and wins; the file is the fallback when GitHub cannot be read.
 */
const GATEWAY_VARIABLE_FILES = {
  GATEWAY_BINDER_ALLOWLIST: 'gateway-binder-allowlist',
} as const

/**
 * The operator push quartet. The deploy takes all four or none (`getPushState`), and writes all four files or none, so the
 * host's files are the whole truth: all four present is the quartet, all four absent is push off. They are recovered as
 * one group from the files only (a GitHub variable would be a second source that can disagree with the host, and a
 * partial set is something a deploy refuses).
 */
const GATEWAY_VAPID_FILES = {
  GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: 'gateway-operator-push-vapid-key-version',
  GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: 'gateway-operator-push-vapid-private-key',
  GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: 'gateway-operator-push-vapid-public-key',
  GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'gateway-operator-push-vapid-subject',
} as const

/** Written by the deploy only when the listener is on and its auth values are all set (`buildSecretFileList`). */
const OPERATOR_AUTH_INPUTS: readonly string[] = [
  'GATEWAY_OPERATOR_ALLOWLIST',
  'GATEWAY_OPERATOR_CSRF_SECRET',
  'GATEWAY_OPERATOR_GITHUB_CLIENT_ID',
  'GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET',
]
/** Emitted into the override only when the auth values are on (`buildComposeOverride`). */
const OPERATOR_TUNING_KEYS: readonly string[] = [
  'GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS',
  'GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS',
  'GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS',
]

const GATEWAY_OVERRIDE_KEYS = [
  'GATEWAY_OPERATOR_BIND_HOST',
  'GATEWAY_OPERATOR_BIND_PORT',
  'GATEWAY_OPERATOR_PUBLIC_ORIGIN',
  ...OPERATOR_TUNING_KEYS,
] as const

const GATEWAY_ENV_KEYS = ['WORKSPACE_OPENCODE_MODEL', 'WORKSPACE_OPENCODE_READY_TIMEOUT_MS'] as const

/** Dashboard inputs the deploy writes as `KEY=value` lines of `.env` (`buildEnvFileContents`), under the same name. */
const DASHBOARD_ENV_KEYS = [
  'DASHBOARD_COOKIE_KEY',
  'DASHBOARD_FRO_BOT_APP_ID',
  'DASHBOARD_GITHUB_APP_ID',
  'DASHBOARD_OAUTH_CLIENT_ID',
  'DASHBOARD_OAUTH_CLIENT_SECRET',
  'DASHBOARD_OPERATOR_LOGIN',
] as const

/** Traces inputs the deploy writes to `.env` (`buildEnvFile`) under a shorter name: input → `.env` key. */
const TRACES_ENV_KEYS = {
  TRACES_CLICKHOUSE_PASSWORD: 'CLICKHOUSE_PASSWORD',
  TRACES_CLICKHOUSE_READER_PASSWORD: 'CLICKHOUSE_READER_PASSWORD',
  TRACES_DISCORD_WEBHOOK_URL: 'TRACES_DISCORD_WEBHOOK_URL',
  TRACES_ENCRYPTION_KEY: 'ENCRYPTION_KEY',
  TRACES_LANGFUSE_USER_EMAIL: 'LANGFUSE_INIT_USER_EMAIL',
  TRACES_LANGFUSE_USER_PASSWORD: 'LANGFUSE_INIT_USER_PASSWORD',
  TRACES_MINIO_PASSWORD: 'MINIO_ROOT_PASSWORD',
  TRACES_NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  TRACES_POSTGRES_PASSWORD: 'POSTGRES_PASSWORD',
  TRACES_REDIS_PASSWORD: 'REDIS_AUTH',
  TRACES_SALT: 'SALT',
} as const

const TRACES_GRAFANA_FILES = {
  TRACES_GRAFANA_ADMIN_PASSWORD: 'secrets/grafana/admin-password',
  TRACES_GRAFANA_SECRET_KEY: 'secrets/grafana/secret-key',
} as const

const exactBoolean = (value: string): string | undefined =>
  value === 'true' || value === 'false' ? undefined : 'it is not exactly true or false'
const ipv4 = (value: string): string | undefined => (isIPv4(value) ? undefined : 'it is not an IPv4 address')

function buildTable(): InputRecovery[] {
  const table: InputRecovery[] = []
  const add = (entry: Omit<InputRecovery, 'merge'> & {merge?: 'first' | 'agree'}): void => {
    table.push({merge: 'first', ...entry})
  }

  for (const [name, file] of Object.entries(GATEWAY_SECRET_FILES)) {
    add({
      name,
      group: 'gateway',
      sources: [gatewayFile(file)],
      ...(OPERATOR_AUTH_INPUTS.includes(name) ? {gate: 'operator' as const} : {}),
    })
  }
  for (const [name, file] of Object.entries(GATEWAY_VAPID_FILES)) {
    add({name, group: 'gateway', bundle: 'vapid', sources: [gatewayFile(file)]})
  }
  for (const [name, file] of Object.entries(GATEWAY_VARIABLE_FILES)) {
    add({name, group: 'gateway', sources: [{kind: 'variable', scope: 'gateway', name}, gatewayFile(file)]})
  }
  for (const key of GATEWAY_ENV_KEYS) {
    add({name: key, group: 'gateway', sources: [{kind: 'env-line', app: 'gateway', key}]})
  }
  add({
    name: 'WORKSPACE_OPENCODE_CONFIG',
    group: 'gateway',
    sources: [{kind: 'env-line', app: 'gateway', key: 'WORKSPACE_OPENCODE_CONFIG', unescape: 'compose-dollar'}],
  })
  for (const key of GATEWAY_OVERRIDE_KEYS) {
    add({
      name: key,
      group: 'gateway',
      sources: [{kind: 'override-env', key}],
      ...(OPERATOR_TUNING_KEYS.includes(key) ? {gate: 'operator-auth' as const} : {}),
    })
  }
  add({
    name: 'DASHBOARD_VPC_IP',
    group: 'gateway',
    sources: [{kind: 'override-address', which: 'dashboard-vpc'}],
    validate: ipv4,
  })
  // GATEWAY_VPC_IP is written by two deploys: the gateway's published port, and the dashboard's `.env`. Both are copies of
  // one secret, so a disagreement writes neither.
  add({
    name: 'GATEWAY_VPC_IP',
    group: 'gateway',
    merge: 'agree',
    sources: [
      {kind: 'override-address', which: 'gateway-vpc'},
      {kind: 'env-line', app: 'dashboard', key: 'GATEWAY_VPC_IP'},
    ],
    validate: ipv4,
  })

  for (const key of DASHBOARD_ENV_KEYS) {
    add({name: key, group: 'dashboard', sources: [{kind: 'env-line', app: 'dashboard', key}]})
  }
  add({
    name: 'DASHBOARD_GITHUB_APP_KEY',
    group: 'dashboard',
    sources: [{kind: 'file', app: 'dashboard', path: 'config/github-app.pem'}],
  })
  add({
    name: 'DASHBOARD_FRO_BOT_APP_KEY',
    group: 'dashboard',
    sources: [{kind: 'file', app: 'dashboard', path: 'config/fro-bot-app.pem'}],
  })
  // The host's `.env` carries the line only when it is `true`, so its absence does not say `false`. Only the variable does.
  add({
    name: 'DASHBOARD_OPERATOR_PUSH_ENABLED',
    group: 'dashboard',
    sources: [{kind: 'variable', scope: 'dashboard', name: 'DASHBOARD_OPERATOR_PUSH_ENABLED'}],
    validate: exactBoolean,
  })

  for (const [name, key] of Object.entries(TRACES_ENV_KEYS)) {
    add({name, group: 'traces', sources: [{kind: 'env-line', app: 'traces', key}]})
  }
  for (const [name, path] of Object.entries(TRACES_GRAFANA_FILES)) {
    add({name, group: 'traces', sources: [{kind: 'file', app: 'traces', path}]})
  }
  add({
    name: 'TRACES_LANGFUSE_PUBLIC_KEY',
    group: 'traces',
    bundle: 'langfuse-key',
    sources: [{kind: 'langfuse-basic', part: 'public'}],
  })
  add({
    name: 'TRACES_LANGFUSE_SECRET_KEY',
    group: 'traces',
    bundle: 'langfuse-key',
    sources: [{kind: 'langfuse-basic', part: 'secret'}],
  })
  add({
    name: 'TRACES_INGEST_OPEN',
    group: 'traces',
    sources: [{kind: 'variable', scope: 'repository', name: 'TRACES_INGEST_OPEN'}],
  })
  return table
}

export const INPUT_RECOVERIES: readonly InputRecovery[] = buildTable().toSorted((a, b) => a.name.localeCompare(b.name))

/** The inputs of one bundle, by name. */
export function bundleMembers(bundle: BundleName, inputs: readonly InputRecovery[] = INPUT_RECOVERIES): string[] {
  return inputs.filter(input => input.bundle === bundle).map(input => input.name)
}

/** Inputs this command knows it cannot recover, and the reason, so the report names them rather than staying silent. */
export const NOT_RECOVERABLE: Readonly<Record<string, {group: RecoverApp; why: string}>> = {
  OBJECT_STORE_HOSTS: {
    group: 'gateway',
    why: 'the deploy derives it, and an explicit override looks the same on the host',
  },
  S3_PREFIX: {group: 'gateway', why: 'the deploy never writes it to the host'},
  TRACES_LANGFUSE_BOOTSTRAP_PUBLIC_KEY: {
    group: 'traces',
    why: 'first-deploy only: the operator deletes it after bootstrap, so the host does not keep it',
  },
  TRACES_LANGFUSE_BOOTSTRAP_SECRET_KEY: {
    group: 'traces',
    why: 'first-deploy only: the operator deletes it after bootstrap, so the host does not keep it',
  },
}

/** The apps a source reads from, for `--app`. A repository variable belongs to the traces deploy. */
export function sourceApp(source: Source): RecoverApp {
  switch (source.kind) {
    case 'variable': {
      return source.scope === 'repository' ? 'traces' : source.scope
    }
    case 'file':
    case 'env-line': {
      return source.app
    }
    case 'override-env':
    case 'override-address': {
      return 'gateway'
    }
    case 'langfuse-basic': {
      return 'traces'
    }
  }
}

/** The file a source needs read from its host, relative to the app's root, or `undefined` for a variable. */
export function sourceFile(source: Source): string | undefined {
  switch (source.kind) {
    case 'variable': {
      return undefined
    }
    case 'file': {
      return source.path
    }
    case 'env-line': {
      return ENV_FILE
    }
    case 'override-env':
    case 'override-address': {
      return OVERRIDE_FILE
    }
    case 'langfuse-basic': {
      return LANGFUSE_BASIC_FILE
    }
  }
}

/** Every distinct file one app's host has to be read for, in a stable order. */
export function filesForApp(app: RecoverApp, inputs: readonly InputRecovery[] = INPUT_RECOVERIES): string[] {
  const files = new Set<string>()
  for (const input of inputs) {
    for (const source of input.sources) {
      const file = sourceFile(source)
      if (file !== undefined && sourceApp(source) === app) files.add(file)
    }
  }
  return [...files].toSorted()
}

/** The GitHub variable scopes a run over `apps` has to list: only those some input in scope reads from. */
export function scopesForApps(
  apps: readonly RecoverApp[],
  inputs: readonly InputRecovery[] = INPUT_RECOVERIES,
): VariableScope[] {
  const scopes = new Set<VariableScope>()
  for (const input of inputs) {
    for (const source of input.sources) {
      if (source.kind === 'variable' && apps.includes(sourceApp(source))) scopes.add(source.scope)
    }
  }
  return [...scopes].toSorted()
}

// ─── The read-only remote script ──────────────────────────────────────────────

export interface ScriptRead {
  /** `f0`, `f1`, …: what the output names the file by. */
  id: string
  dir: string
  path: string
}

export function readsForApp(app: RecoverApp, files: readonly string[] = filesForApp(app)): ScriptRead[] {
  return files.map((file, index) => {
    const path = `${APP_ROOT[app]}/${file}`
    return {id: `f${index}`, dir: path.slice(0, path.lastIndexOf('/')), path}
  })
}

const SAFE_PATH = /^\/[\w./-]+$/

/**
 * The one script a host is asked to run, and it only reads. Per file it tests the directory and the file, then prints the
 * file as hex (`od -An -v -tx1`, which GNU and BSD both have) between two markers, so no byte of a value can look like a
 * marker and the file's exact bytes (a PEM's trailing newline, an empty file) survive. The markers say what happened:
 *
 * - `NODIR`: the file's directory is not there, so nothing can be said about the file (the host is not deployed, or the
 *   layout moved). Never read as "absent".
 * - `MISSING`: the directory is there and can be searched, and the entry is neither a file nor a symlink: the deploy did
 *   not write it.
 * - `DENIED`: the directory cannot be searched, or the entry is a symlink that leads nowhere. Nothing can be said about
 *   the file, so it is unreadable, never absent.
 * - `FILE` … `END`: the file, as hex.
 * - `FAIL`: something is there and it is not a file that could be read.
 *
 * The script has no redirect, no write, no value and no `/dev` path: every path in it is a constant of this module. A test
 * holds it to that.
 */
export function buildReadScript(reads: readonly ScriptRead[]): string {
  for (const read of reads) {
    if (!SAFE_PATH.test(read.dir) || !SAFE_PATH.test(read.path) || !/^f\d+$/.test(read.id)) {
      throw new Error('A read names a path or id this script will not quote.')
    }
  }
  return [
    'rd() {',
    '  if [ ! -d "$2" ]; then echo "NODIR $1"',
    '  elif [ ! -x "$2" ]; then echo "DENIED $1"',
    '  elif [ -e "$3" ]; then',
    '    echo "FILE $1"',
    '    if [ -f "$3" ]; then',
    '      if od -An -v -tx1 "$3"; then echo "END $1"; else echo "FAIL $1"; fi',
    '    else echo "FAIL $1"; fi',
    '  elif [ -L "$3" ]; then echo "DENIED $1"',
    '  else echo "MISSING $1"',
    '  fi',
    '}',
    ...reads.map(read => `rd ${read.id} ${read.dir} ${read.path}`),
    '',
  ].join('\n')
}

export type FileOutcome =
  {kind: 'content'; text: string} | {kind: 'missing'} | {kind: 'no-directory'} | {kind: 'unreadable'}

const HEX_LINE = /^[\da-f ]*$/

/** Decodes a hex body strictly: whole bytes only, and bytes that are valid UTF-8. `undefined` when either fails. */
function decodeBody(lines: readonly string[]): string | undefined {
  const hex = lines.join('').replaceAll(' ', '')
  if (hex.length % 2 !== 0) return undefined
  const bytes = Buffer.from(hex, 'hex')
  try {
    return new TextDecoder('utf8', {fatal: true}).decode(bytes)
  } catch {
    return undefined
  }
}

/**
 * Reads the script's output. Anything it cannot account for is `unreadable`, never `missing`: a file with no marker, a
 * block that is cut off, a body that is not hex, bytes that are not UTF-8, a marker that repeats.
 */
export function parseReadOutput(output: string, ids: readonly string[]): Map<string, FileOutcome> {
  const outcomes = new Map<string, FileOutcome>()
  const known = new Set(ids)
  const record = (id: string, outcome: FileOutcome): void => {
    // A marker that repeats is not an answer this code can trust.
    outcomes.set(id, outcomes.has(id) ? {kind: 'unreadable'} : outcome)
  }
  let open: {id: string; lines: string[]; bad: boolean} | undefined

  const closeOpen = (): void => {
    if (open !== undefined) record(open.id, {kind: 'unreadable'})
    open = undefined
  }

  for (const line of output.split('\n')) {
    const marker = /^(NODIR|MISSING|DENIED|FILE|END|FAIL) (f\d+)$/.exec(line)
    if (marker === null) {
      if (open !== undefined) {
        if (HEX_LINE.test(line)) open.lines.push(line)
        else open.bad = true
      }
      continue
    }
    const [, kind, id] = marker as unknown as [string, string, string]
    if (!known.has(id)) continue
    if (kind === 'FILE') {
      closeOpen()
      open = {id, lines: [], bad: false}
    } else if (kind === 'END' && open?.id === id) {
      const text = open.bad ? undefined : decodeBody(open.lines)
      record(id, text === undefined ? {kind: 'unreadable'} : {kind: 'content', text})
      open = undefined
    } else if (kind === 'FAIL' && open?.id === id) {
      record(id, {kind: 'unreadable'})
      open = undefined
    } else if (kind === 'NODIR' || kind === 'MISSING' || kind === 'DENIED') {
      closeOpen()
      record(
        id,
        kind === 'NODIR' ? {kind: 'no-directory'} : kind === 'DENIED' ? {kind: 'unreadable'} : {kind: 'missing'},
      )
    } else {
      closeOpen()
    }
  }
  closeOpen()
  for (const id of ids) if (!outcomes.has(id)) outcomes.set(id, {kind: 'unreadable'})
  return outcomes
}

// ─── Reading values back out of what a host holds ─────────────────────────────

export interface AppFiles {
  ok: true
  /** The file, relative to the app's root, to what the host answered. */
  files: ReadonlyMap<string, FileOutcome>
}
export type AppRead = AppFiles | {ok: false}

export type VariableRead = {ok: true; values: ReadonlyMap<string, string>} | {ok: false}

export interface ReadResults {
  apps: Partial<Record<RecoverApp, AppRead>>
  variables: Partial<Record<VariableScope, VariableRead>>
}

export type Observation =
  | {kind: 'value'; value: string; label: string; transformed?: string}
  /** The source proves the input is not set: an empty file, an absent file or line, an absent variable. */
  | {kind: 'unset'; label: string}
  /** The source cannot say: the line it would be in is only written when a feature is on, and that feature is off. */
  | {kind: 'unknown'; label: string}
  | {kind: 'unreadable'; label: string; why: string}

/** What the report names the source as: `gateway:secrets/discord-token`, `gh var (dashboard)`. Never a value. */
export function sourceLabel(source: Source): string {
  switch (source.kind) {
    case 'variable': {
      return `gh var (${source.scope === 'repository' ? 'repository' : source.scope})`
    }
    case 'file': {
      return `${source.app}:${source.path}`
    }
    case 'env-line': {
      return `${source.app}:${ENV_FILE} (${source.key})`
    }
    case 'override-env': {
      return `gateway:${OVERRIDE_FILE} (${source.key})`
    }
    case 'override-address': {
      return `gateway:${OVERRIDE_FILE} (${source.which === 'dashboard-vpc' ? 'trusted proxy' : 'published port'})`
    }
    case 'langfuse-basic': {
      return `traces:${LANGFUSE_BASIC_FILE} (${source.part})`
    }
  }
}

const ENV_KEY = /^[A-Z][A-Z\d_]*$/

/** The raw `KEY=value` lines of an `.env`. A key that appears twice maps to `null`: ambiguous, never guessed. */
export function parseRawEnv(text: string): Map<string, string | null> {
  const lines = new Map<string, string | null>()
  // Records end at LF and nowhere else: a value may hold U+2028, U+2029 or a carriage return, which a regex `.` would stop at.
  for (const line of text.split('\n')) {
    const at = line.indexOf('=')
    if (at < 1) continue
    const key = line.slice(0, at)
    if (!ENV_KEY.test(key)) continue
    lines.set(key, lines.has(key) ? null : line.slice(at + 1))
  }
  return lines
}

const OVERRIDE_ENV_LINE = /^ +([A-Z][A-Z\d_]*): ([\s\S]*)$/
const OVERRIDE_PORT_LINE = /^ +- '(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d+):(\d+)'$/

export interface ParsedOverride {
  env: Map<string, string | null>
  /** The IPs of every `- 'ip:port:port'` publish line. */
  ports: string[]
}

export function parseOverride(text: string): ParsedOverride {
  const env = new Map<string, string | null>()
  const ports: string[] = []
  for (const line of text.split('\n')) {
    const entry = OVERRIDE_ENV_LINE.exec(line)
    if (entry !== null) {
      const [, key, value] = entry as unknown as [string, string, string]
      env.set(key, env.has(key) ? null : value)
      continue
    }
    const port = OVERRIDE_PORT_LINE.exec(line)
    if (port !== null && port[2] === port[3]) ports.push(port[1] ?? '')
  }
  return {env, ports}
}

/** The deploy's `$` → `$$` escape (for docker compose interpolation), undone. */
export function unescapeComposeDollar(value: string): string {
  return value.replaceAll('$$', '$')
}

const LANGFUSE_UNSET_PAIR = 'pk-lf-unset:sk-lf-unset'
const LANGFUSE_PAIR = /^([\w-]{8,128}):([\w-]{8,128})$/

type LangfusePair = {kind: 'unset'} | {kind: 'pair'; publicKey: string; secretKey: string} | {kind: 'malformed'}

/** The collector's credential file: `base64("<public>:<secret>")`, or the placeholder pair when no key was issued yet. */
export function parseLangfuseBasic(text: string): LangfusePair {
  const bytes = Buffer.from(text, 'base64')
  if (bytes.toString('base64') !== text) return {kind: 'malformed'}
  const pair = bytes.toString('utf8')
  if (pair === LANGFUSE_UNSET_PAIR) return {kind: 'unset'}
  const match = LANGFUSE_PAIR.exec(pair)
  return match === null ? {kind: 'malformed'} : {kind: 'pair', publicKey: match[1] ?? '', secretKey: match[2] ?? ''}
}

const present = (text: string): boolean => text.trim() !== ''

function fileOf(reads: ReadResults, app: RecoverApp, file: string): FileOutcome | undefined {
  const read = reads.apps[app]
  if (read === undefined || !read.ok) return undefined
  return read.files.get(file) ?? {kind: 'unreadable'}
}

function fromText(label: string, text: string, transformed?: string): Observation {
  if (!present(text)) return {kind: 'unset', label}
  return {kind: 'value', value: text, label, ...(transformed === undefined ? {} : {transformed})}
}

/** What one source says about its input. */
export function observe(source: Source, reads: ReadResults): Observation {
  const label = sourceLabel(source)
  const unreadable = (why: string): Observation => ({kind: 'unreadable', label, why})

  if (source.kind === 'variable') {
    const scope = reads.variables[source.scope]
    if (scope === undefined || !scope.ok) return unreadable('GitHub could not be read')
    const value = scope.values.get(source.name)
    return value === undefined ? {kind: 'unset', label} : fromText(label, value)
  }

  const file = fileOf(reads, sourceApp(source), sourceFile(source) ?? '')
  if (file === undefined) return unreadable('the host could not be read')
  if (file.kind === 'unreadable') return unreadable('the file could not be read')
  if (file.kind === 'no-directory') return unreadable('the directory is not on the host')
  if (file.kind === 'missing') {
    // The file the deploy writes is not there. For the override's address lines the answer depends on the operator
    // listener, which a missing override cannot tell.
    return source.kind === 'override-address' ? {kind: 'unknown', label} : {kind: 'unset', label}
  }

  switch (source.kind) {
    case 'file': {
      return fromText(label, file.text)
    }
    case 'env-line': {
      const value = parseRawEnv(file.text).get(source.key)
      if (value === undefined) return {kind: 'unset', label}
      if (value === null) return unreadable('the line appears twice')
      if (source.unescape === 'compose-dollar') {
        return fromText(
          label,
          unescapeComposeDollar(value),
          'the deploy re-serialised this JSON and added its permission block; stored as the host holds it, with each $$ turned back into $',
        )
      }
      return fromText(label, value)
    }
    case 'override-env': {
      const value = parseOverride(file.text).env.get(source.key)
      if (value === undefined) return {kind: 'unset', label}
      if (value === null) return unreadable('the line appears twice')
      return fromText(label, value)
    }
    case 'override-address': {
      const override = parseOverride(file.text)
      const operatorOn = override.env.has('GATEWAY_OPERATOR_BIND_HOST')
      if (source.which === 'dashboard-vpc') {
        const proxies = override.env.get('GATEWAY_OPERATOR_TRUSTED_PROXIES')
        if (proxies === null) return unreadable('the line appears twice')
        if (proxies === undefined)
          return operatorOn ? unreadable('the operator listener has no trusted proxy line') : {kind: 'unknown', label}
        return fromText(label, proxies)
      }
      if (override.ports.length > 1) return unreadable('the published port appears twice')
      const [ip] = override.ports
      if (ip === undefined)
        return operatorOn ? unreadable('the operator listener publishes no port') : {kind: 'unknown', label}
      return fromText(label, ip)
    }
    case 'langfuse-basic': {
      const pair = parseLangfuseBasic(file.text)
      if (pair.kind === 'malformed') return unreadable('the credential file is not a public:secret pair')
      if (pair.kind === 'unset') return {kind: 'unset', label}
      return {kind: 'value', value: source.part === 'public' ? pair.publicKey : pair.secretKey, label}
    }
  }
}

// ─── Merging what the sources say ─────────────────────────────────────────────

export type FindingResult = 'value' | 'unset' | 'unset-in-github' | 'unreadable' | 'not-recoverable' | 'disagree'

export interface Finding {
  name: string
  group: RecoverApp
  result: FindingResult
  /** Only for `value`. Held in memory for the write, and never put in a line. */
  value?: string
  /** The source the report names: the winning one for a value, all of them otherwise. */
  source: string
  /** A fixed sentence. Never a value. */
  note?: string
  /** Set when the input is written together with others and never alone. */
  bundle?: BundleName
}

function joinLabels(observations: readonly Observation[]): string {
  return observations.map(observation => observation.label).join(' → ')
}

type GateState = 'on' | 'off-listener' | 'off-auth' | 'unknown'

/** Whether the gateway's operator listener (and its auth values) were on at the last deploy, as its override shows it. */
function gateState(reads: ReadResults, gate: Gate): GateState {
  const file = fileOf(reads, 'gateway', OVERRIDE_FILE)
  if (file?.kind !== 'content') return 'unknown'
  const env = parseOverride(file.text).env
  if (!env.has('GATEWAY_OPERATOR_BIND_HOST')) return 'off-listener'
  if (gate === 'operator') return 'on'
  return env.has('GATEWAY_OPERATOR_GITHUB_CLIENT_ID_FILE') ? 'on' : 'off-auth'
}

const GATE_OFF_REASON: Readonly<Record<'off-listener' | 'off-auth', string>> = {
  'off-listener': 'the operator listener is off, so the deploy ignores this input and its absence says nothing',
  'off-auth': 'the operator auth values are off, so the deploy ignores this input and its absence says nothing',
}

function settle(
  input: InputRecovery,
  observations: readonly Observation[],
  sources: readonly Source[],
  reads: ReadResults,
): Finding {
  const base = {
    name: input.name,
    group: input.group,
    ...(input.bundle === undefined ? {} : {bundle: input.bundle}),
  }
  const values = observations.filter(observation => observation.kind === 'value')
  const unreadable = observations.find(observation => observation.kind === 'unreadable')

  const refuse = (value: string, label: string): Finding | undefined => {
    const why = input.validate?.(value)
    return why === undefined
      ? undefined
      : {...base, result: 'unreadable', source: label, note: `${input.name} was found, but ${why}; it was not stored`}
  }

  if (input.merge === 'first') {
    // The sources are in order of authority. A GitHub variable that was read is the original: a value wins, and an
    // absent or blank one says "unset" and the host's copy (what the last deploy left) is never consulted. Only a
    // variable that could not be read lets the next source speak, and then the note says so.
    let githubUnreadable = false
    for (const [index, observation] of observations.entries()) {
      const source = sources[index]
      if (observation.kind === 'value') {
        const refused = refuse(observation.value, observation.label)
        if (refused !== undefined) return refused
        const notes = [
          ...(githubUnreadable
            ? [
                'GitHub could not be read, so this is the host copy, which the deploy normalised and may differ from the original',
              ]
            : []),
          ...(observation.transformed === undefined ? [] : [`transformed: ${observation.transformed}`]),
        ]
        return {
          ...base,
          result: 'value',
          value: observation.value,
          source: observation.label,
          ...(notes.length === 0 ? {} : {note: notes.join('; ')}),
        }
      }
      if (observation.kind === 'unset' && source?.kind === 'variable') {
        return {...base, result: 'unset-in-github', source: observation.label}
      }
      if (observation.kind === 'unreadable' && source?.kind === 'variable') githubUnreadable = true
    }
  } else if (unreadable === undefined && values.length > 0) {
    const distinct = new Set(values.map(observation => observation.value))
    const label = joinLabels(values)
    if (distinct.size > 1) {
      return {
        ...base,
        result: 'disagree',
        source: label,
        note: 'the sources hold different values, so neither was stored',
      }
    }
    const [first] = values
    if (first !== undefined) {
      return refuse(first.value, label) ?? {...base, result: 'value', value: first.value, source: label}
    }
  }

  const labels = joinLabels(observations)
  if (unreadable !== undefined) {
    return {
      ...base,
      result: 'unreadable',
      source: labels,
      note: unreadable.kind === 'unreadable' ? unreadable.why : 'unreadable',
    }
  }
  if (observations.some(observation => observation.kind === 'unset')) {
    if (input.gate !== undefined) {
      const state = gateState(reads, input.gate)
      if (state === 'unknown') {
        return {
          ...base,
          result: 'unreadable',
          source: labels,
          note: 'the compose override could not be read, so it is not known whether the deploy would have written this',
        }
      }
      if (state !== 'on') return {...base, result: 'not-recoverable', source: labels, note: GATE_OFF_REASON[state]}
    }
    return {
      ...base,
      result: sources.every(source => source.kind === 'variable') ? 'unset-in-github' : 'unset',
      source: labels,
    }
  }
  return {
    ...base,
    result: 'not-recoverable',
    source: labels,
    note: 'the host writes it only while the operator listener is on, so its absence says nothing',
  }
}

/**
 * A bundle is recovered whole or not at all: every member a value, or every member unset. Any other mix (a member
 * unreadable, absent while another is there, not recoverable) drops every value in it and names the group, so a half is
 * never offered to the store.
 */
function settleBundles(findings: Finding[]): Finding[] {
  const bundles = new Set(findings.flatMap(finding => (finding.bundle === undefined ? [] : [finding.bundle])))
  let result = findings
  for (const bundle of bundles) {
    const members = result.filter(finding => finding.bundle === bundle)
    if (members.every(member => member.result === 'value') || members.every(member => member.result === 'unset'))
      continue
    const missing = members.filter(member => member.result !== 'value').map(member => member.name)
    const note = `${BUNDLES[bundle]} are written all together or not at all, and these are not all present and readable on the host: ${missing.join(', ')}; none was stored`
    result = result.map(finding =>
      finding.bundle === bundle
        ? {
            name: finding.name,
            group: finding.group,
            bundle,
            result: 'unreadable' as const,
            source: finding.source,
            note,
          }
        : finding,
    )
  }
  return result
}

/**
 * Works out what each input in scope is. An input is in scope when any of its sources reads from an app in `apps`; a
 * source from another app is not consulted (so `--app gateway` never compares against the dashboard).
 */
export function planRecovery(
  apps: readonly RecoverApp[],
  reads: ReadResults,
  inputs: readonly InputRecovery[] = INPUT_RECOVERIES,
  notRecoverable: Readonly<Record<string, {group: RecoverApp; why: string}>> = NOT_RECOVERABLE,
): Finding[] {
  const inScope = new Set(apps)
  const findings: Finding[] = []
  for (const input of inputs) {
    const sources = input.sources.filter(source => inScope.has(sourceApp(source)))
    if (sources.length === 0) continue
    findings.push(
      settle(
        input,
        sources.map(source => observe(source, reads)),
        sources,
        reads,
      ),
    )
  }
  for (const [name, {group, why}] of Object.entries(notRecoverable)) {
    if (inScope.has(group)) findings.push({name, group, result: 'not-recoverable', source: '—', note: why})
  }
  return settleBundles(findings).toSorted((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name))
}
