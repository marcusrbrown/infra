#!/usr/bin/env bun

// ─── Vault configuration as code ──────────────────────────────────────────────
//
// Brings a store to the configured state this repository describes: auth, policies, SSH roles, host names, login MFA.
// It is the entry point `vault configure` spawns. It reads the token on stdin, never from argv or the environment.
//
// Every item is read first and written only when it differs, so a second run on a converged store makes no writes.
// Order, with the checks that must pass before the first write:
//   1. validate the checked-in files (an OIDC role with no GitHub-ID binding, a weakened status policy, a bad host name)
//   2. a root run needs a terminal for the seed and the OIDC client secret: both are checked before any request
//   3. the store is initialised and unsealed, the token is the kind the caller says, the audit device exists
//   4. mounts, policies, then login MFA (the TOTP method and its enforcement on the OIDC mount, read back), and only
//      then the OIDC client config and the operator role, so no login can exist before MFA is in force; then the SSH CA
//      and roles, token roles and hosts
//   5. a root run only: the operator entity and alias, then TOTP enrolment (the seed is shown once, to the terminal).
//      A root run does NOT revoke the root token. That is `revokeRootToken` (`--revoke-root`), a separate step the
//      operator takes once a login with the TOTP code works
//
// Rules this file keeps:
//   - the token, the OIDC client secret and the TOTP seed appear in no log line, no error message and no file. The seed
//     reaches the terminal through `showEnrolment` and nowhere else
//   - the server's own error text is never put in a message for a request that carries a secret (the OIDC client
//     config, the TOTP generate and destroy, revoke-self): those messages say the method, path, status and a vetted hint
//   - a request is refused or it is not: nothing here retries a write
//   - OpenBao cannot create an audit device over the API (2.7.3), so the device is declared in config/openbao.hcl and
//     this only verifies it
//
// The read side of OpenBao differs from the write side (durations come back as seconds, nulls and empty lists stand for
// unset), so both sides are normalised before they are compared. The role files declare every writable field, and a
// role that reads back a field that is neither declared nor in `ROLE_IGNORED_FIELDS` is refused, not skipped: a field
// nothing compares is a field a role can be loosened in by hand.

import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'

import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {
  checkManifestAgainstPolicies,
  HOSTS_RECORD,
  inputsInRecord,
  parseInputManifest,
} from '@marcusrbrown/infra-shared/vault/input-manifest'

import {
  applyCiAuth,
  ciPolicies,
  disableCiRoles,
  ensureCiMount,
  GITHUB_ACTIONS_MOUNT,
  loadCiConfiguration,
  validateCiConfiguration,
  type CiConfiguration,
} from './ci-auth'
import {validateVaultHost, VAULT_DEFAULT_HOST} from './host'
import {readOidcClientSecret} from './inputs'

type Rec = Record<string, unknown>

/**
 * The command every hint tells the operator to run. `vault configure` needs `apps/vault`, which the published package
 * does not ship, so a hint never says `infra vault configure`: that would run the published CLI and fail.
 */
const CONFIGURE_COMMAND = 'bun packages/cli/src/cli.ts vault configure'

// ─── The API seam ─────────────────────────────────────────────────────────────

export type BaoMethod = 'GET' | 'POST' | 'PUT' | 'LIST' | 'DELETE'

export interface BaoReply {
  status: number
  /** The parsed JSON body, or `null` when the answer had none (or was not JSON). */
  body: unknown
}

/** One call to the store, with the token already attached. Never throws on a refusal: the caller reads the status. */
export type BaoApi = (method: BaoMethod, path: string, body?: unknown) => Promise<BaoReply>

type FetchFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface BaoApiOptions {
  origin: string
  token: string
  fetch?: FetchFn
  timeoutMs?: number
}

const API_TIMEOUT_MS = 20_000
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * An API function over `fetch`. HTTPS only, except on loopback for a local store. The token goes in a header and
 * nowhere else; a redirect is never followed, because it would carry the token to wherever it points. An error from
 * here names the method and path and never the token, the body or the text of the underlying error.
 */
export function createBaoApi(options: BaoApiOptions): BaoApi {
  const origin = new URL(options.origin)
  const secure = origin.protocol === 'https:'
  if (!secure && !(origin.protocol === 'http:' && LOOPBACK_HOSTS.has(origin.hostname))) {
    throw new Error('The store origin must be https (plain http is accepted on loopback only).')
  }
  const fetchFn = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const base = `${origin.protocol}//${origin.host}`

  return async (method, path, body) => {
    const url = `${base}/v1/${path}${method === 'LIST' ? '?list=true' : ''}`
    let response: Response
    try {
      response = await fetchFn(url, {
        method: method === 'LIST' ? 'GET' : method,
        headers: {'X-Vault-Token': options.token, 'content-type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
        signal: AbortSignal.timeout(options.timeoutMs ?? API_TIMEOUT_MS),
        redirect: 'manual',
      })
    } catch {
      throw new Error(`${method} ${path}: the request to the store failed (network error or timeout)`)
    }
    const text = await response.text()
    let parsed: unknown = null
    if (text !== '') {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    return {status: response.status, body: parsed}
  }
}

// ─── The configuration files ──────────────────────────────────────────────────

export interface Configuration {
  /** ACL policy name → HCL text. */
  policies: Record<string, string>
  oidcRole: Rec
  mfaMethod: Rec
  sshRoles: {operator: Rec; status: Rec}
  tokenRoles: {status: Rec; snapshot: Rec; 'mcp-discord': Rec}
  /** Host names, by the variable that names them today. Never an address, never `VPN_HOST`. */
  hosts: Record<string, string>
  /** The numeric GitHub user ID the OIDC role binds, which is also the operator entity alias. */
  githubUserId: string
  /** Which record holds each operator input. Names only; checked against the policies, never applied to the store. */
  inputs: InputManifest
  /** The GitHub Actions JWT mount, its audience, and the CI roles (none until claims are captured). Policies are generated. */
  ci: CiConfiguration
}

const USER_ID_POINTER = '/federated_claims/user_id'
const CONNECTOR_POINTER = '/federated_claims/connector_id'

const DEFAULT_CONFIG_DIR = join(import.meta.dir, '..', 'config')

const POLICY_NAMES = ['operator', 'status', 'snapshot', 'mcp-discord'] as const
const TOKEN_ROLE_NAMES = ['status', 'snapshot', 'mcp-discord'] as const

function readJson(dir: string, name: string): Rec {
  const parsed: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error(`${name} is not an object`)
  return parsed as Rec
}

/** Reads `apps/vault/config`: policies, role files and the host names. Throws on a missing or malformed file. */
export function loadConfiguration(configDir: string = DEFAULT_CONFIG_DIR): Configuration {
  const policies: Record<string, string> = {}
  for (const name of POLICY_NAMES) policies[name] = readFileSync(join(configDir, 'policies', `${name}.hcl`), 'utf8')
  const oidcRole = readJson(configDir, 'roles/oidc-operator.json')
  const bound = (oidcRole.bound_claims ?? {}) as Rec
  const hosts = readJson(configDir, 'hosts.json') as Record<string, string>
  return {
    policies,
    oidcRole,
    mfaMethod: readJson(configDir, 'roles/mfa-totp.json'),
    sshRoles: {
      operator: readJson(configDir, 'roles/ssh-operator.json'),
      status: readJson(configDir, 'roles/ssh-status.json'),
    },
    tokenRoles: {
      status: readJson(configDir, 'roles/token-status.json'),
      snapshot: readJson(configDir, 'roles/token-snapshot.json'),
      'mcp-discord': readJson(configDir, 'roles/token-mcp-discord.json'),
    },
    hosts,
    githubUserId: String(bound[USER_ID_POINTER] ?? ''),
    inputs: parseInputManifest(readJson(configDir, 'inputs.json')),
    ci: loadCiConfiguration(configDir),
  }
}

const STATUS_DENIED_PARAMETERS = ['critical_options', 'extensions', 'valid_principals', 'ttl', 'key_id'] as const

const stripComments = (text: string): string =>
  text
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')

/**
 * Refuses a configuration the apply must never push: an OIDC role that does not bind the login to the numeric GitHub
 * user ID, one that asks Dex for `offline_access`, a status policy that lost a denied parameter, a host name that is
 * an address or the VPN box. Runs before any request.
 */
export function validateConfiguration(config: Configuration): void {
  const role = config.oidcRole
  if (role.user_claim !== USER_ID_POINTER || role.user_claim_json_pointer !== true) {
    throw new Error(
      `The OIDC role must set user_claim to ${USER_ID_POINTER} with user_claim_json_pointer: true, so the entity is the numeric GitHub user ID.`,
    )
  }
  const bound = (typeof role.bound_claims === 'object' && role.bound_claims !== null ? role.bound_claims : {}) as Rec
  const connector = bound[CONNECTOR_POINTER]
  if (typeof connector !== 'string' || connector === '') {
    throw new Error(`The OIDC role must bind ${CONNECTOR_POINTER} to the Dex connector ID.`)
  }
  const userId = bound[USER_ID_POINTER]
  if (typeof userId !== 'string' || !/^[1-9]\d{0,19}$/.test(userId)) {
    throw new Error(
      `The OIDC role must bind ${USER_ID_POINTER} to the numeric GitHub user ID (not the login name): without it any account Dex signs in could pass.`,
    )
  }
  const scopes = Array.isArray(role.oidc_scopes) ? role.oidc_scopes : []
  if (scopes.includes('offline_access')) {
    throw new Error('The OIDC role must not request offline_access: Dex would keep a GitHub refresh token.')
  }
  if (!scopes.includes('federated:id')) {
    throw new Error(
      'The OIDC role must request federated:id: without it the numeric GitHub ID never reaches the token.',
    )
  }

  const status = stripComments(config.policies.status ?? '')
  for (const name of STATUS_DENIED_PARAMETERS) {
    if (!new RegExp(String.raw`"${name}"\s*=\s*\[\]`).test(status)) {
      throw new Error(`The status policy must deny the ${name} parameter at any value ("${name}" = []).`)
    }
  }

  for (const [key, value] of Object.entries(config.hosts)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`hosts.json: ${key} is not an environment variable name`)
    if (key === 'VPN_HOST') {
      throw new Error('hosts.json: VPN_HOST must never be in a tracked file; the operator sets it in the store.')
    }
    try {
      validateVaultHost(value)
    } catch {
      throw new Error(`hosts.json: ${key} is not a DNS name (an address must never be in a tracked file)`)
    }
  }

  // The manifest and the policies must agree before either reaches the store: a record no policy grants would be an
  // input the operator can never write, and a grant for no record would be a write nothing declares.
  const problems = checkManifestAgainstPolicies(config.inputs, {
    operator: config.policies.operator ?? '',
    status: config.policies.status ?? '',
    services: {'mcp-discord': config.policies['mcp-discord'] ?? ''},
  })
  if (problems.length > 0) {
    throw new Error(
      `apps/vault/config/inputs.json and the policies disagree:\n${problems.map(line => `  - ${line}`).join('\n')}`,
    )
  }
  // `vault configure` writes config/hosts from hosts.json, so the manifest names the same set as `configure` inputs.
  const declared = Object.keys(config.hosts).toSorted()
  const configured = inputsInRecord(config.inputs, HOSTS_RECORD)
    .filter(input => input.recovery === 'configure')
    .map(input => input.name)
    .toSorted()
  const undeclared = declared.filter(name => !configured.includes(name))
  if (undeclared.length > 0) {
    throw new Error(`hosts.json declares ${undeclared.join(', ')}, which inputs.json does not list in ${HOSTS_RECORD}`)
  }
  const unwritten = configured.filter(name => !declared.includes(name))
  if (unwritten.length > 0) {
    throw new Error(
      `inputs.json expects \`vault configure\` to write ${unwritten.join(', ')} to ${HOSTS_RECORD}, and hosts.json does not declare it`,
    )
  }
  validateCiConfiguration(config.ci, config.inputs)
}

// ─── Comparison ───────────────────────────────────────────────────────────────

const DURATION = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/

/**
 * One form for a value, so what the repository writes and what OpenBao reads back compare equal: durations as seconds
 * (`5m`, `5m0s` and `300` are the same), numeric strings as numbers, comma lists and arrays as sorted lists, and a list
 * of one as the value itself.
 */
function canon(value: unknown): unknown {
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) return Number(value)
    const duration = DURATION.exec(value)
    if (value !== '' && duration !== null) {
      return Number(duration[1] ?? 0) * 3600 + Number(duration[2] ?? 0) * 60 + Number(duration[3] ?? 0)
    }
    if (value.includes(',')) {
      return canonList(
        value
          .split(',')
          .map(part => part.trim())
          .filter(part => part !== ''),
      )
    }
    return value
  }
  if (Array.isArray(value)) return canonList(value)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Rec)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, inner]) => [key, canon(inner)]),
    )
  }
  return value
}

function canonList(items: unknown[]): unknown {
  const mapped = items.map(canon)
  if (mapped.length === 1) return mapped[0]
  return mapped.every(item => typeof item === 'string' || typeof item === 'number')
    ? mapped.toSorted((a, b) => String(a).localeCompare(String(b)))
    : mapped
}

/** Nothing set: unset, null, `''`, `false`, an empty list or an empty map. OpenBao omits or nulls these on read. */
function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === false) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as Rec).length === 0
  return false
}

/** Every declared key reads back with the same value. Extra keys on the read side are not drift. */
function matches(desired: Rec, current: Rec | undefined, ignore: readonly string[] = []): boolean {
  if (current === undefined) return false
  for (const [key, want] of Object.entries(desired)) {
    if (ignore.includes(key)) continue
    const have = current[key]
    if (isEmpty(want)) {
      if (!isEmpty(have)) return false
      continue
    }
    if (JSON.stringify(canon(want)) !== JSON.stringify(canon(have))) return false
  }
  return true
}

/**
 * Fields a role read carries that no write should set: derived by the server. Taken from what a real OpenBao 2.7.3
 * returned (`__fixtures__/openbao/*.json`). A token role read repeats its own `name`, and carries `explicit_max_ttl` and
 * `period`, the deprecated mirrors of `token_explicit_max_ttl` and `token_period`. On a real store a write of the
 * deprecated field also sets the new one (so a hand-made change shows in the `token_*` fields, which are compared), a
 * write of the new ones alone resets the mirrors, and writing both only draws a warning. Nothing else is ignored: every
 * other field of an SSH role, a token role and the OIDC role is declared in `config/roles/*.json` and compared.
 */
export const ROLE_IGNORED_FIELDS = {token: ['name', 'explicit_max_ttl', 'period']} as const

/**
 * Whether `current` (a role as the store reads it) matches `desired`, comparing every declared field. A field the store
 * reads back that is not declared and not ignored throws: it is writable state nothing here would ever compare.
 */
function reconcile(label: string, desired: Rec, current: Rec | undefined, ignored: readonly string[] = []): boolean {
  if (current === undefined) return false
  const unknown = Object.keys(current).filter(key => !(key in desired) && !ignored.includes(key))
  if (unknown.length > 0) {
    throw new Error(
      `${label} reads back ${unknown.length === 1 ? 'a field' : 'fields'} that ${unknown.length === 1 ? 'is' : 'are'} neither declared in apps/vault/config nor ignored: ${unknown.join(', ')}. Review ${unknown.length === 1 ? 'it' : 'them'}, declare ${unknown.length === 1 ? 'it' : 'them'} in the role file with an explicit safe value, then run again. Nothing further was changed.`,
    )
  }
  return matches(desired, current)
}

const sameText = (a: string, b: string): boolean =>
  a.replaceAll('\r\n', '\n').trim() === b.replaceAll('\r\n', '\n').trim()

// ─── The apply ────────────────────────────────────────────────────────────────

export type TokenKind = 'root' | 'operator'

export interface ConfigureInputs {
  /** The store's public name. The OIDC discovery URL is derived from it. */
  host: string
  /** Needed to write the OIDC client config. OpenBao cannot read it back, so it is written only on change. */
  oidcClientSecret?: string | undefined
  /** Write the OIDC client config even when nothing else changed, to apply a rotated secret. */
  rotateOidcSecret?: boolean | undefined
  /** Root only: destroy the operator's TOTP secret and generate a new one, shown once. For a seed that never arrived. */
  reenrol?: boolean | undefined
}

export interface ConfigureDeps {
  api: BaoApi
  /** One progress line. Names and counts only: never a token, a secret or a seed. */
  log: (line: string) => void
  /** Shows the TOTP seed and URI to the operator, once. The only route the seed has. */
  showEnrolment: (enrolment: {seed: string; uri: string}) => void
  /** Whether `showEnrolment` reaches a terminal. A root run refuses without one, before any request. */
  enrolmentTerminal: boolean
}

export interface ApplyResult {
  /** What was written, by name. Empty on a converged store. */
  writes: string[]
  /** The seed was generated and shown in this run. */
  enrolled: boolean
}

const OIDC_CLIENT_ID = 'openbao'
const OIDC_DEFAULT_ROLE = 'operator'
const ENFORCEMENT_PATH = 'identity/mfa/login-enforcement/oidc-operator'
const HOSTS_PATH = 'kv/data/config/hosts'
const TOTP_GENERATE_PATH = 'identity/mfa/method/totp/admin-generate'
const TOTP_DESTROY_PATH = 'identity/mfa/method/totp/admin-destroy'

function errorText(body: unknown): string {
  const errors = typeof body === 'object' && body !== null ? (body as {errors?: unknown}).errors : undefined
  if (!Array.isArray(errors)) return ''
  const text = errors.filter((entry): entry is string => typeof entry === 'string').join('; ')
  return text === '' ? '' : `: ${text.slice(0, 200)}`
}

function dataOf(reply: BaoReply): Rec | undefined {
  const body = reply.body
  if (typeof body !== 'object' || body === null) return undefined
  const data = (body as {data?: unknown}).data
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Rec) : undefined
}

/**
 * Every non-secret field of the OIDC client config, declared so that none is left at whatever the store holds: an empty
 * value means "must be empty" (a CA bundle or a JWKS URL added by hand changes who the store trusts for sign-in). The
 * client secret is the only field left out, because the store never returns it.
 */
function desiredOidcConfig(host: string): Rec {
  return {
    oidc_discovery_url: `https://${validateVaultHost(host)}/dex`,
    oidc_client_id: OIDC_CLIENT_ID,
    default_role: OIDC_DEFAULT_ROLE,
    oidc_discovery_ca_pem: '',
    oidc_response_mode: '',
    oidc_response_types: [],
    jwks_url: '',
    jwks_ca_pem: '',
    jwt_validation_pubkeys: [],
    jwt_supported_algs: [],
    bound_issuer: '',
    provider_config: {},
    override_allowed_server_names: [],
    namespace_in_state: true,
  }
}

/** An operator run applied everything except the GitHub Actions mount, which only a root run can create. */
export class CiMountPendingError extends Error {}

const oidcNeedsSecret = new Error(
  'The OIDC client config in the store differs from the checked-in one (it is missing, or a field such as the issuer, client ID, role or a trust setting changed). Repairing it means writing it whole, secret included, and OpenBao cannot read the secret back. Rerun with VAULT_OIDC_CLIENT_SECRET set. Nothing was changed.',
)

/**
 * Applies `config` to the store behind `deps.api`. `kind` says what token the caller holds. A root run also enrols the
 * operator's TOTP and revokes the root token at the end. An operator run converges what it can and fails, naming the
 * step, where only the root token may act. A missing GitHub Actions mount is the one such step that fails last, after
 * every other step is applied, so that a policy or token-role change never waits for a root token.
 */
export async function applyConfiguration(
  config: Configuration,
  inputs: ConfigureInputs,
  kind: TokenKind,
  deps: ConfigureDeps,
): Promise<ApplyResult> {
  validateConfiguration(config)
  if (inputs.reenrol === true && kind !== 'root') {
    throw new Error(
      '--reenrol needs the root token (--root): only the root token may destroy a TOTP secret. Nothing was changed.',
    )
  }
  // A blank secret is no secret: the OIDC config is never written with an empty one.
  const oidcClientSecret =
    inputs.oidcClientSecret === undefined || inputs.oidcClientSecret === '' ? undefined : inputs.oidcClientSecret
  if (inputs.rotateOidcSecret === true && oidcClientSecret === undefined) {
    throw new Error(
      'VAULT_OIDC_CLIENT_SECRET is required for --rotate-oidc-secret: it is the secret being written, and OpenBao cannot read it back. Nothing was changed.',
    )
  }
  if (kind === 'root') {
    if (!deps.enrolmentTerminal) {
      throw new Error(
        'A root run shows the TOTP seed once and needs a terminal for it. Run it in a terminal, with stderr not redirected. Nothing was changed.',
      )
    }
    if (oidcClientSecret === undefined) {
      throw new Error(
        'VAULT_OIDC_CLIENT_SECRET is required for a root run (it goes into the OIDC client config). Nothing was changed.',
      )
    }
  }

  const {api, log} = deps
  const writes: string[] = []

  /**
   * One request. A refusal names the method, path and status, and the server's own error text. A request that carries a
   * secret passes `vetted` instead: its message is the method, path, status and that hint, and never the server's text.
   */
  const call = async (
    method: BaoMethod,
    path: string,
    body?: unknown,
    accept: readonly number[] = [200, 204],
    vetted?: string,
  ) => {
    const reply = await api(method, path, body)
    if (!accept.includes(reply.status)) {
      const hint = reply.status === 403 ? " (the token's policy does not allow it)" : ''
      const detail = vetted === undefined ? errorText(reply.body) : `: ${vetted}`
      throw new Error(`${method} ${path} -> HTTP ${reply.status}${hint}${detail}`)
    }
    return reply
  }
  /** A read. `undefined` for a 404: the item does not exist yet. */
  const read = async (path: string, method: BaoMethod = 'GET'): Promise<Rec | undefined> => {
    const reply = await call(method, path, undefined, [200, 404])
    return reply.status === 404 ? undefined : (dataOf(reply) ?? {})
  }
  const write = async (
    label: string,
    method: BaoMethod,
    path: string,
    body: unknown,
    vetted?: string,
  ): Promise<BaoReply> => {
    const reply = await call(method, path, body, [200, 204], vetted)
    writes.push(label)
    log(`  wrote ${label}`)
    return reply
  }
  const needRoot = (what: string): never => {
    throw new Error(
      `${what} needs the root token: it is written once, by the first run. Run \`${CONFIGURE_COMMAND} --root\` with a root token (the init token, or one recovered from the unseal share).`,
    )
  }
  const step = (message: string): void => log(`==> ${message}`)

  // 3. The server, the token, the audit device.
  step('checking the server and the token')
  const health = await api('GET', 'sys/health')
  const healthBody = (typeof health.body === 'object' && health.body !== null ? health.body : {}) as Rec
  if (healthBody.sealed === true || health.status === 503) {
    throw new Error('The store is sealed. Unseal it with `infra vault unseal`, then run this again.')
  }
  if (health.status !== 200 || healthBody.initialized !== true) {
    throw new Error(`The store is not ready (HTTP ${health.status}). Check it with \`infra vault status\`.`)
  }
  log(`  version ${String(healthBody.version ?? 'unknown')}`)

  const self = await api('GET', 'auth/token/lookup-self')
  if (self.status !== 200) {
    throw new Error(`The store refused the token (HTTP ${self.status}). Nothing was changed.`)
  }
  const policies = dataOf(self)?.policies
  const isRoot = Array.isArray(policies) && policies.includes('root')
  if (kind === 'root' && !isRoot) {
    throw new Error('The token is not a root token, and --root was given. Nothing was changed.')
  }
  if (kind === 'operator' && isRoot) {
    throw new Error('The token is a root token. Pass it with --root. Nothing was changed.')
  }

  const audit = await call('GET', 'sys/audit')
  const devices = dataOf(audit) ?? {}
  const file = devices['file/']
  if (typeof file !== 'object' || file === null || (file as {type?: unknown}).type !== 'file') {
    throw new Error(
      'The audit device "file" is missing. OpenBao 2.7.3 cannot create one over the API: declare it in apps/vault/config/openbao.hcl and restart OpenBao. Nothing was changed.',
    )
  }
  log('  audit device "file" present')

  // 4. Mounts.
  step('mounts')
  const listing = async (path: string): Promise<Record<string, Rec>> => {
    const data = dataOf(await call('GET', path)) ?? {}
    return Object.fromEntries(Object.entries(data).filter(([key]) => key.endsWith('/'))) as Record<string, Rec>
  }
  let authMounts = await listing('sys/auth')
  const mounts = await listing('sys/mounts')
  if (authMounts['oidc/'] === undefined) {
    if (kind !== 'root') needRoot('Mounting the OIDC auth method')
    await write('mount auth/oidc', 'POST', 'sys/auth/oidc', {type: 'oidc', description: 'Dex sign-in'})
    authMounts = await listing('sys/auth')
  } else if (authMounts['oidc/']?.type !== 'oidc') {
    throw new Error('auth/oidc/ is mounted as a different type of auth method. Nothing was changed.')
  }
  // The GitHub Actions JWT mount: root only, like every auth mount. A missing mount does not stop an operator run: every
  // other step still applies, the CI step is skipped (its roles and `ci-*` policies need the mount), and the run ends
  // with the needRoot error. An existing mount of another type still stops here, before any write.
  const ciMountPending = kind !== 'root' && authMounts[`${GITHUB_ACTIONS_MOUNT}/`] === undefined
  if (!ciMountPending) {
    await ensureCiMount(
      config.ci,
      authMounts,
      kind,
      (label, method, path, body) => write(label, method, path, body),
      needRoot,
    )
  }
  const oidcAccessor = authMounts['oidc/']?.accessor
  if (typeof oidcAccessor !== 'string' || oidcAccessor === '')
    throw new Error('Could not read the OIDC mount accessor.')

  if (mounts['ssh/'] === undefined) {
    if (kind !== 'root') needRoot('Mounting the SSH secrets engine')
    await write('mount ssh', 'POST', 'sys/mounts/ssh', {type: 'ssh'})
  } else if (mounts['ssh/']?.type !== 'ssh') {
    throw new Error('ssh/ is mounted as a different secrets engine. Nothing was changed.')
  }
  const kv = mounts['kv/']
  if (kv === undefined) {
    if (kind !== 'root') needRoot('Mounting the KV engine')
    await write('mount kv', 'POST', 'sys/mounts/kv', {type: 'kv', options: {version: '2'}})
  } else {
    const options = (typeof kv.options === 'object' && kv.options !== null ? kv.options : {}) as Rec
    if (kv.type !== 'kv' || String(options.version) !== '2') {
      throw new Error(
        'kv/ is not a KV version 2 mount, and an existing mount cannot be converted here. Nothing was changed.',
      )
    }
  }

  // The OIDC client config is written whole, secret included, and OpenBao never returns the secret. So a run without it
  // can only check the config, and a drifted one is a stop here, before any write below: no partial apply.
  const desiredOidc = desiredOidcConfig(inputs.host)
  if (oidcClientSecret === undefined && !matches(desiredOidc, await read('auth/oidc/config'))) throw oidcNeedsSecret

  // Policies.
  step('policies')
  for (const name of POLICY_NAMES) {
    const text = config.policies[name] ?? ''
    const current = await read(`sys/policies/acl/${name}`)
    if (current === undefined || typeof current.policy !== 'string' || !sameText(current.policy, text)) {
      await write(`policy ${name}`, 'PUT', `sys/policies/acl/${name}`, {policy: text})
    }
  }
  // The generated `ci-<app>` policies are written in the CI step below, after the mount and the roles.

  // Login MFA: the TOTP method, enforced on the OIDC mount.
  step('login MFA (TOTP) on the OIDC mount')
  const methodName = String(config.mfaMethod.method_name)
  let methodId: string | undefined
  let currentMethod: Rec | undefined
  const methodList = await read('identity/mfa/method/totp', 'LIST')
  for (const id of (Array.isArray(methodList?.keys) ? methodList.keys : []) as string[]) {
    const candidate = await read(`identity/mfa/method/totp/${id}`)
    if (candidate !== undefined && (candidate.name === methodName || candidate.method_name === methodName)) {
      methodId = id
      currentMethod = candidate
    }
  }
  if (methodId === undefined) {
    const created = await write(`totp method ${methodName}`, 'POST', 'identity/mfa/method/totp', config.mfaMethod)
    const data = dataOf(created)
    const id = data?.method_id ?? data?.id
    if (typeof id !== 'string' || id === '')
      throw new Error('Could not read the ID of the TOTP method that was created.')
    methodId = id
  } else if (!matches(config.mfaMethod, currentMethod, ['method_name'])) {
    await write(`totp method ${methodName}`, 'POST', `identity/mfa/method/totp/${methodId}`, config.mfaMethod)
  }

  const desiredEnforcement = {mfa_method_ids: [methodId], auth_method_accessors: [oidcAccessor]}
  if (!matches(desiredEnforcement, await read(ENFORCEMENT_PATH))) {
    await write('login MFA enforcement', 'POST', ENFORCEMENT_PATH, desiredEnforcement)
  }
  const enforced = await read(ENFORCEMENT_PATH)
  const enforcedAccessors = canon(enforced?.auth_method_accessors)
  const enforcedMethods = canon(enforced?.mfa_method_ids)
  if (enforced === undefined || enforcedAccessors !== oidcAccessor || enforcedMethods !== methodId) {
    throw new Error(
      'Login MFA enforcement is not in force on the OIDC mount (the store did not keep it, or it targets another mount or method). Nothing further was changed.',
    )
  }
  log('  enforcement verified on the OIDC mount')

  // OIDC client and role. After MFA is verified: no operator login exists before the enforcement does.
  step('OIDC sign-in against Dex')
  const currentOidc = await read('auth/oidc/config')
  if (inputs.rotateOidcSecret === true || !matches(desiredOidc, currentOidc)) {
    if (oidcClientSecret === undefined) throw oidcNeedsSecret
    await write(
      'oidc config',
      'POST',
      'auth/oidc/config',
      {...desiredOidc, oidc_client_secret: oidcClientSecret},
      `OpenBao rejected the OIDC client config. The usual cause is that it cannot reach Dex at ${desiredOidc.oidc_discovery_url}: check that Dex and Caddy run and that the name resolves from the OpenBao container. The server's own text is not shown.`,
    )
  }
  if (!reconcile('oidc role operator', config.oidcRole, await read('auth/oidc/role/operator'))) {
    await write('oidc role operator', 'POST', 'auth/oidc/role/operator', config.oidcRole)
  }

  // SSH CA and roles.
  step('SSH CA and roles')
  const ca = await call('GET', 'ssh/config/ca', undefined, [200, 400, 404, 500])
  const caKey = dataOf(ca)?.public_key
  const caMissing =
    ca.status === 400 || ca.status === 404 || (ca.status === 500 && /configured/i.test(errorText(ca.body)))
  if (ca.status === 500 && !caMissing) {
    throw new Error(`GET ssh/config/ca -> HTTP 500${errorText(ca.body)}`)
  }
  if (caMissing || typeof caKey !== 'string' || caKey === '') {
    if (kind !== 'root') needRoot('Generating the SSH CA key')
    await write('ssh ca', 'POST', 'ssh/config/ca', {generate_signing_key: true, key_type: 'ssh-ed25519'})
  }
  for (const name of ['operator', 'status'] as const) {
    const desired = config.sshRoles[name]
    if (!reconcile(`ssh role ${name}`, desired, await read(`ssh/roles/${name}`))) {
      await write(`ssh role ${name}`, 'POST', `ssh/roles/${name}`, desired)
    }
  }

  // Token roles for status, snapshot and Discord launcher tokens.
  step('token roles')
  for (const name of TOKEN_ROLE_NAMES) {
    const desired = config.tokenRoles[name]
    if (!reconcile(`token role ${name}`, desired, await read(`auth/token/roles/${name}`), ROLE_IGNORED_FIELDS.token)) {
      await write(`token role ${name}`, 'POST', `auth/token/roles/${name}`, desired)
    }
  }

  // GitHub Actions sign-in: the CEL inventory, the mount's config, the CI roles, and only then their generated
  // policies. A refusal before the policies leaves every `ci-*` policy as it was.
  step('GitHub Actions sign-in (CI roles, then their policies)')
  if (ciMountPending) {
    log(`  skipped: auth/${GITHUB_ACTIONS_MOUNT} is not mounted yet, and only a root run can mount it`)
  } else {
    await applyCiAuth(config.ci, ciPolicies(config.ci, config.inputs), {
      read,
      write: (label, method, path, body) => write(label, method, path, body),
      reconcile: (label, desired, current, ignored) => reconcile(label, desired, current, ignored),
      samePolicy: (stored, wanted) => typeof stored === 'string' && sameText(stored, wanted),
      log,
    })
  }

  // Host names: the declared keys are authoritative, keys the operator added are kept.
  step('host names')
  const hostsReply = await call('GET', HOSTS_PATH, undefined, [200, 404])
  const currentHosts = (dataOf(hostsReply)?.data ?? {}) as Rec satisfies Rec
  const declared = config.hosts as Rec
  const hostsMatch =
    hostsReply.status === 200 && Object.entries(declared).every(([key, value]) => currentHosts[key] === value)
  if (!hostsMatch) await write('config/hosts', 'POST', HOSTS_PATH, {data: {...currentHosts, ...declared}})

  // 5. A root run only: the operator entity, the alias, the TOTP enrolment. It does not revoke the root token.
  let enrolled = false
  if (kind === 'root') {
    step('operator entity and TOTP enrolment')
    let entityId = (await read('identity/entity/name/operator'))?.id
    if (entityId === undefined) {
      const created = await write('entity operator', 'POST', 'identity/entity', {
        name: 'operator',
        metadata: {role: 'operator'},
      })
      entityId = dataOf(created)?.id
    }
    if (typeof entityId !== 'string' || entityId === '')
      throw new Error('Could not read the ID of the operator entity.')

    const alias = await call(
      'POST',
      'identity/lookup/entity',
      {alias_name: config.githubUserId, alias_mount_accessor: oidcAccessor},
      [200, 204, 400, 404],
    )
    const aliasEntity = dataOf(alias)?.id
    if (typeof aliasEntity === 'string' && aliasEntity !== entityId) {
      throw new Error('The GitHub ID is already an alias of a different entity. Nothing further was changed.')
    }
    if (typeof aliasEntity !== 'string') {
      await write('entity alias', 'POST', 'identity/entity-alias', {
        name: config.githubUserId,
        canonical_id: entityId,
        mount_accessor: oidcAccessor,
      })
    }

    const enrolment = {method_id: methodId, entity_id: entityId}
    if (inputs.reenrol === true) {
      await call('POST', TOTP_DESTROY_PATH, enrolment, [200, 204], 'the operator TOTP secret was not destroyed')
      log('  the operator TOTP secret was destroyed; a new one follows')
    }

    let generated: BaoReply
    try {
      generated = await api('POST', TOTP_GENERATE_PATH, enrolment)
    } catch {
      throw new Error(
        `POST ${TOTP_GENERATE_PATH}: the response was lost, and OpenBao may now hold a secret you never received. No seed was shown. Run \`${CONFIGURE_COMMAND} --root --reenrol\` to destroy it and make a new one. The root token was not revoked.`,
      )
    }
    const warnings = ((generated.body as {warnings?: unknown} | null)?.warnings ?? []) as unknown[]
    const alreadyEnrolled =
      generated.status === 200 &&
      dataOf(generated) === undefined &&
      warnings.some(warning => typeof warning === 'string' && /already has a secret/i.test(warning))
    if (alreadyEnrolled) {
      // OpenBao 2.7.3 answers 200 with no data and a warning, not an error (recorded from a real store).
      log('  already enrolled; if you never received the seed, run --reenrol')
    } else if (generated.status === 200) {
      const url = dataOf(generated)?.url
      let seed = ''
      try {
        const parsed = new URL(String(url))
        if (parsed.protocol === 'otpauth:') seed = parsed.searchParams.get('secret') ?? ''
      } catch {
        seed = ''
      }
      if (seed === '' || typeof url !== 'string') {
        throw new Error(
          `The TOTP enrolment answer was not an otpauth URL with a secret.${inputs.reenrol === true ? ` The old secret was destroyed and no new seed was shown: run \`${CONFIGURE_COMMAND} --root --reenrol\` again.` : ` If OpenBao made a secret, run \`${CONFIGURE_COMMAND} --root --reenrol\`.`} The root token was not revoked.`,
        )
      }
      deps.showEnrolment({seed, uri: url})
      enrolled = true
      log('  TOTP secret generated; it was shown on the terminal and is not stored anywhere else')
    } else {
      throw new Error(
        `TOTP enrolment failed: POST ${TOTP_GENERATE_PATH} -> HTTP ${generated.status}${inputs.reenrol === true ? `. The old secret was destroyed and no new seed was shown: run \`${CONFIGURE_COMMAND} --root --reenrol\` again` : ''}. The server's own text is not shown. The root token was not revoked.`,
      )
    }

    log(writes.length === 0 ? 'No changes: the store already matches.' : `Done: ${writes.length} change(s) applied.`)
    log(
      `The root token has NOT been revoked and stays valid. Once \`infra login\` works with the TOTP code, revoke it with \`${CONFIGURE_COMMAND} --revoke-root\`.`,
    )
  } else {
    log('  skipped: the operator entity and the TOTP enrolment belong to a root run')
    log(writes.length === 0 ? 'No changes: the store already matches.' : `Done: ${writes.length} change(s) applied.`)
  }

  // The one root-only step an operator run left undone, reported last so everything else is already applied.
  if (ciMountPending) {
    throw new CiMountPendingError(
      `Mounting the GitHub Actions auth method needs the root token: it is written once, by the first run. Everything else was applied (${writes.length} change(s)), except the GitHub Actions sign-in step, which needs that mount. Run \`${CONFIGURE_COMMAND} --root\` with a root token (the init token, or one recovered from the unseal share).`,
    )
  }

  return {writes, enrolled}
}

// ─── Revoking the root token: its own step ────────────────────────────────────

/**
 * Thrown once `revoke-self` has been sent and the token's state is not known: the response was lost, the store answered
 * with a status, or the follow-up check failed or showed the token still working. Never say "still valid" for it.
 */
export class RevokeOutcomeUnknownError extends Error {}

/** What every unknown outcome tells the operator: a rerun is the recovery path, and it never needs the token on a command line. */
const REVOKE_RERUN = `Run \`${CONFIGURE_COMMAND} --revoke-root\` again: a rerun either completes the revoke, or reports that the supplied token was rejected (HTTP 403).`

/** The line for a lookup the store answers 403: the supplied token was rejected, which proves nothing about the real one. */
export const REJECTED_TOKEN_LINE =
  'the supplied token was rejected (HTTP 403); no revoke was sent. If it is the root token from the offline kit, it is already revoked; if you may have mistyped it, run this again.'

/** The exit code for a rejected token: not success, and not "unknown" (3). */
export const EXIT_TOKEN_REJECTED = 4

/**
 * The preflight lookup was a 403. A 403 means only that the store would not accept the token it was given: a mistyped
 * token of the right shape gets the same answer while the real root token stays live. It is never reported as "revoked".
 */
export class RevokeTokenRejectedError extends Error {}

/**
 * Revokes the root token the API holds, and confirms a 403 with the same token. It is safe to run again, which is the
 * recovery path when an outcome is unknown. Each outcome prints, or throws, its own definitive line:
 *
 * - the lookup is a 403: a `RevokeTokenRejectedError` with `REJECTED_TOKEN_LINE` (exit 4). Nothing is sent. A 403 on the
 *   first lookup does not prove the root token was revoked: it may be a mistyped token. Only the 403 that follows
 *   `revoke-self`, for a token the lookup identified as root, is reported as "revoked".
 * - the lookup is a 200 for a root token: `revoke-self`, then a 403 with the same token ("the root token is revoked").
 * - the lookup is a 200 for a token that is not root: an `Error`, "valid but is not a root token", nothing changed.
 * - anything else (the lookup lost or any other status; `revoke-self` lost or refused; the follow-up lost, a 200 or any
 *   other status): a `RevokeOutcomeUnknownError`, which says the state is unknown and to run it again. A follow-up 200
 *   says the revoke did not take effect, because that one is known: the token still works.
 *
 * No message tells the operator to put a token on a command line, and none carries the server's own text.
 */
export async function revokeRootToken(api: BaoApi, log: (line: string) => void): Promise<void> {
  let self: BaoReply
  try {
    self = await api('GET', 'auth/token/lookup-self')
  } catch {
    throw new RevokeOutcomeUnknownError(
      `GET auth/token/lookup-self: the request failed, so the root token's state is unknown. Nothing was sent that changes it. ${REVOKE_RERUN}`,
    )
  }
  if (self.status === 403) throw new RevokeTokenRejectedError(REJECTED_TOKEN_LINE)
  if (self.status !== 200) {
    throw new RevokeOutcomeUnknownError(
      `GET auth/token/lookup-self -> HTTP ${self.status}. The root token's state is unknown. Nothing was sent that changes it. ${REVOKE_RERUN}`,
    )
  }
  const policies = dataOf(self)?.policies
  if (!Array.isArray(policies) || !policies.includes('root')) {
    throw new Error(
      'The token is valid but is not a root token, so it was not revoked. Nothing was changed. Run this with the root token.',
    )
  }

  let revoked: BaoReply
  try {
    revoked = await api('POST', 'auth/token/revoke-self')
  } catch {
    throw new RevokeOutcomeUnknownError(
      `POST auth/token/revoke-self: the revoke request was sent and its response was lost. The root token's state is unknown. ${REVOKE_RERUN}`,
    )
  }
  if (revoked.status !== 200 && revoked.status !== 204) {
    throw new RevokeOutcomeUnknownError(
      `POST auth/token/revoke-self -> HTTP ${revoked.status}. The revoke request was sent and the root token's state is unknown. The server's own text is not shown. ${REVOKE_RERUN}`,
    )
  }

  let after: BaoReply
  try {
    after = await api('LIST', 'sys/policies/acl')
  } catch {
    throw new RevokeOutcomeUnknownError(
      `The revoke was accepted, but the follow-up request with the token failed, so its state is unknown. ${REVOKE_RERUN}`,
    )
  }
  if (after.status === 403) {
    log('  the root token is revoked: a follow-up request with it got HTTP 403')
    return
  }
  if (after.status === 200) {
    throw new RevokeOutcomeUnknownError(
      `The revoke did not take effect: a request with the root token succeeded (HTTP 200) after revoke-self, so it still works. ${REVOKE_RERUN}`,
    )
  }
  throw new RevokeOutcomeUnknownError(
    `The revoke was accepted, but a follow-up request with the token got HTTP ${after.status}, not 403, so its state is unknown. ${REVOKE_RERUN}`,
  )
}

// ─── The entry point ──────────────────────────────────────────────────────────

export interface RunDeps {
  argv: readonly string[]
  env: Readonly<Record<string, string | undefined>>
  /** The whole of stdin: the token, one line. */
  readStdin: () => Promise<string>
  stderrIsTty: boolean
  /** A progress line or an error, to the operator. Never a secret. */
  write: (line: string) => void
  /** Text that carries a secret: the terminal only. */
  writeSecret: (text: string) => void
  createApi?: (origin: string, token: string) => BaoApi
  configDir?: string
}

/** A store token: letters, digits and the separators OpenBao uses. Anything else is not sent anywhere. */
const TOKEN_SHAPE = /^[\w.-]{8,512}$/

interface ParsedArgs {
  kind: TokenKind
  rotate: boolean
  revokeRoot: boolean
  reenrol: boolean
  /** The kill switch: delete every CI role on the GitHub Actions mount, and do nothing else. */
  disableCiRoles: boolean
}

function parseArgs(argv: readonly string[]): ParsedArgs | string {
  let kind: string | undefined
  let rotate = false
  let revokeRoot = false
  let reenrol = false
  let disableCi = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--token-kind') {
      kind = argv[index + 1]
      index += 1
    } else if (arg.startsWith('--token-kind=')) {
      kind = arg.slice('--token-kind='.length)
    } else if (arg === '--rotate-oidc-secret') {
      rotate = true
    } else if (arg === '--revoke-root') {
      revokeRoot = true
    } else if (arg === '--reenrol') {
      reenrol = true
    } else if (arg === '--disable-ci-roles') {
      disableCi = true
    } else {
      return `Unknown argument: ${arg}`
    }
  }
  if (kind !== 'root' && kind !== 'operator') return '--token-kind root|operator is required.'
  if (revokeRoot && kind !== 'root') return '--revoke-root needs --token-kind root.'
  if (revokeRoot && (reenrol || rotate))
    return '--revoke-root does nothing else: it cannot be combined with --reenrol or --rotate-oidc-secret.'
  if (reenrol && kind !== 'root')
    return '--reenrol needs --token-kind root: only the root token may destroy a TOTP secret.'
  if (disableCi && (revokeRoot || reenrol || rotate)) {
    return '--disable-ci-roles does nothing else: it cannot be combined with --revoke-root, --reenrol or --rotate-oidc-secret.'
  }
  return {kind, rotate, revokeRoot, reenrol, disableCiRoles: disableCi}
}

/** Exit code for a revoke whose outcome is unknown: the CLI must not say the token is still valid. */
export const EXIT_REVOKE_UNKNOWN = 3

/** Exit code for an operator run that applied everything and left only the root-only GitHub Actions mount. */
export const EXIT_CI_MOUNT_PENDING = 5

export function formatEnrolment(enrolment: {seed: string; uri: string}): string {
  return [
    '',
    '================ TOTP ENROLMENT: shown once ================',
    'Save this secret in your phone authenticator AND in the offline kit before you do anything else.',
    "It is not written to a file, a log or the store's KV, and it cannot be shown again.",
    '',
    `Secret (manual entry):  ${enrolment.seed}`,
    `otpauth URI:            ${enrolment.uri}`,
    '',
    'When both copies are saved, clear this terminal and its scrollback.',
    '=============================================================',
    '',
  ].join('\n')
}

/** Reads the token from stdin, applies the configuration (or revokes the root token), and returns the exit code. */
export async function runConfigure(deps: RunDeps): Promise<number> {
  const parsed = parseArgs(deps.argv)
  if (typeof parsed === 'string') {
    deps.write(parsed)
    return 1
  }

  let origin: string
  let oidcClientSecret: string | undefined
  try {
    origin = `https://${validateVaultHost(deps.env.VAULT_HOST?.trim() || VAULT_DEFAULT_HOST)}`
    // The revoke step and the kill switch apply nothing, so they never read, or check, the client secret.
    if (!parsed.revokeRoot && !parsed.disableCiRoles) oidcClientSecret = readOidcClientSecret(deps.env)
  } catch (error) {
    deps.write(error instanceof Error ? error.message : String(error))
    return 1
  }

  const token = (await deps.readStdin()).trim()
  if (token === '' || !TOKEN_SHAPE.test(token)) {
    deps.write('No usable token on standard input (one line: the token). Nothing was sent.')
    return 1
  }

  try {
    const api = (deps.createApi ?? ((url, secret) => createBaoApi({origin: url, token: secret})))(origin, token)
    const host = new URL(origin).hostname
    if (parsed.revokeRoot) {
      await revokeRootToken(api, line => deps.write(line))
      return 0
    }
    if (parsed.disableCiRoles) {
      const {deleted, policies} = await disableCiRoles(api, line => deps.write(line))
      const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
      deps.write(
        deleted.length === 0 && policies.length === 0
          ? 'No CI role exists: no new CI login can succeed.'
          : `Deleted ${count(deleted.length, 'CI role', 'CI roles')} and ${count(policies.length, 'ci-* policy', 'ci-* policies')}: no new CI login can succeed.`,
      )
      deps.write(
        'Tokens already issued live until their TTL (about a minute). End them now with `bun packages/cli/src/cli.ts auth revoke-all`.',
      )
      return 0
    }
    const config = loadConfiguration(deps.configDir)
    await applyConfiguration(
      config,
      {host, oidcClientSecret, rotateOidcSecret: parsed.rotate, reenrol: parsed.reenrol},
      parsed.kind,
      {
        api,
        log: line => deps.write(line),
        showEnrolment: enrolment => deps.writeSecret(formatEnrolment(enrolment)),
        enrolmentTerminal: deps.stderrIsTty,
      },
    )
    return 0
  } catch (error) {
    deps.write(error instanceof Error ? error.message : String(error))
    if (error instanceof RevokeTokenRejectedError) return EXIT_TOKEN_REJECTED
    if (error instanceof CiMountPendingError) return EXIT_CI_MOUNT_PENDING
    return error instanceof RevokeOutcomeUnknownError ? EXIT_REVOKE_UNKNOWN : 1
  }
}

if (import.meta.main) {
  runConfigure({
    argv: process.argv.slice(2),
    env: process.env,
    readStdin: () => Bun.stdin.text(),
    stderrIsTty: process.stderr.isTTY === true,
    write: line => process.stdout.write(`${line}\n`),
    writeSecret: text => process.stderr.write(text),
  })
    .then(code => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : 'configure failed')
      process.exit(1)
    })
}
