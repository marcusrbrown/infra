// ─── GitHub Actions sign-in: the JWT mount and the CI roles ───────────────────
//
// A CI deploy job logs in to `auth/github-actions` with its own GitHub OIDC token and reads only the records its app's
// deploy declares (docs/plans/2026-12-11-001-feat-vault-ci-gateway-oidc-plan.md). This file holds everything about that
// mount that is not the shared apply machinery of `configure.ts`:
//
//   - loading the checked-in files (`config/auth/github-actions.json` and `config/roles/ci-<app>.json`: the role file is
//     the only per-app file; each `ci-<app>` policy is generated from the input manifest, never written by hand);
//   - the rules every CI role and policy must meet, checked before any request: every bound claim present and exact,
//     no glob, the token limits, and a policy that reaches the app's records and nothing else;
//   - the apply of the mount, its config and its roles, and the kill switch.
//
// A role is created only from claims captured on a protected run, so no role file ships with the mount: the apply of an
// empty set converges the mount and deletes any role no file declares.
//
// Nothing here knows a token or a value. It imports only the TYPES of `configure.ts`; the compare helpers it needs come
// in through `CiApplyIo`, so the two files do not import each other at run time.

import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import type {BaoApi, BaoMethod, BaoReply} from './configure'

import {existsSync, readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

type Rec = Record<string, unknown>

export const GITHUB_ACTIONS_MOUNT = 'github-actions'
export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com'
const ROLE_BASE = `auth/${GITHUB_ACTIONS_MOUNT}/role`
const CONFIG_PATH = `auth/${GITHUB_ACTIONS_MOUNT}/config`

/** The ceiling for every token lifetime of a CI role: about a minute is the intent, two is the most a file may ask. */
export const CI_TOKEN_MAX_SECONDS = 120

const APP = /^[a-z][a-z\d-]*$/

/** The claims every role binds, and the shape each value must have. Exact strings only: a glob is refused. */
const REQUIRED_CLAIMS = [
  'repository_id',
  'repository_owner_id',
  'environment',
  'ref',
  'ref_protected',
  'job_workflow_ref',
  'workflow_ref',
  'event_name',
] as const

const NUMERIC_ID = /^[1-9]\d{0,19}$/
/** The repository the deploy workflows live in. Every role binds workflow files of this repository only. */
export const CI_REPOSITORY = 'marcusrbrown/infra'
/** The router every CI login must come through. */
export const ROUTER_WORKFLOW_REF = `${CI_REPOSITORY}/.github/workflows/deploy.yaml@refs/heads/main`
/** The called workflow of an app: `deploy-<app>.yaml`, and its Environment is named `<app>` (checked against .github/workflows). */
export const deployWorkflowRef = (app: string): string =>
  `${CI_REPOSITORY}/.github/workflows/deploy-${app}.yaml@refs/heads/main`
/**
 * JWT leeways are explicit and short. OpenBao's API page reads 0 as a default of 60 (clock skew) or 150 (exp, nbf) seconds
 * and -1 as none; a real 2.7.3 gave 60 seconds for all three at 0 and refused a 55-second-late token when only
 * `clock_skew_leeway` was set. So 0 is not a value to rely on, and -1 is a different promise: both are refused.
 */
export const CI_LEEWAY_MAX_SECONDS = 60
const ROUTER_EVENTS = ['push', 'workflow_dispatch'] as const
/** Characters that make a bound claim a pattern in OpenBao's `glob` mode, or that no claim of ours contains. */
const GLOB_CHARACTERS = /[*?[\]{}\\]/

/** Every field a role read back carries on 2.7.3 (`__fixtures__/openbao/ci-role-run.json`): all are declared in the file. */
export const CI_ROLE_FIELDS = [
  'allowed_redirect_uris',
  'bound_audiences',
  'bound_claims',
  'bound_claims_type',
  'bound_subject',
  'callback_mode',
  'claim_mappings',
  'clock_skew_leeway',
  'expiration_leeway',
  'groups_claim',
  'max_age',
  'not_before_leeway',
  'oauth2_metadata',
  'oidc_disable_confirmation',
  'oidc_scopes',
  'role_type',
  'token_bound_cidrs',
  'token_explicit_max_ttl',
  'token_max_ttl',
  'token_no_default_policy',
  'token_num_uses',
  'token_period',
  'token_policies',
  'token_policies_template_claims',
  'token_strictly_bind_ip',
  'token_ttl',
  'token_type',
  'user_claim',
  'user_claim_json_pointer',
  'verbose_oidc_logging',
] as const

// ─── The checked-in files ─────────────────────────────────────────────────────

export interface CiConfiguration {
  /** The auth method as `sys/auth` lists it. */
  mount: {type: string; description: string}
  /** The one audience every role accepts: the JWT is requested for it, and nothing else is trusted. */
  audience: string
  /** The body of `auth/github-actions/config`: every non-secret field, so none is left at what the store holds. */
  config: Rec
  /** CI role body by app (the file `roles/ci-<app>.json`). */
  roles: Record<string, Rec>
}

function readJson(path: string): Rec {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path.split('/').slice(-2).join('/')} is not an object`)
  }
  return parsed as Rec
}

/** The files that match `<prefix>ci-<app><suffix>` in a directory, by app. A directory that is missing has none. */
function ciFiles(dir: string, suffix: string): [string, string][] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.startsWith('ci-') && name.endsWith(suffix))
    .toSorted()
    .map(name => [name.slice('ci-'.length, -suffix.length), join(dir, name)] as [string, string])
}

/** Reads `config/auth/github-actions.json` and every `roles/ci-*.json`. Throws on a malformed file, or on a hand-written CI policy file. */
export function loadCiConfiguration(configDir: string): CiConfiguration {
  const file = readJson(join(configDir, 'auth', 'github-actions.json'))
  const mount = file.mount
  const config = file.config
  if (typeof mount !== 'object' || mount === null || Array.isArray(mount)) {
    throw new Error('auth/github-actions.json: mount is not an object')
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error('auth/github-actions.json: config is not an object')
  }
  const {type, description} = mount as Rec
  if (typeof type !== 'string' || typeof description !== 'string') {
    throw new TypeError('auth/github-actions.json: mount needs a type and a description')
  }
  const roles: Record<string, Rec> = {}
  for (const [app, path] of ciFiles(join(configDir, 'roles'), '.json')) roles[app] = readJson(path)
  const handwritten = ciFiles(join(configDir, 'policies'), '.hcl').map(([app]) => `policies/ci-${app}.hcl`)
  if (handwritten.length > 0) {
    throw new Error(
      `${handwritten.join(', ')}: a CI policy is generated from the manifest (read on the records it names for ci:<app>, and revoke-self), never read from a file. Delete the file; the role file is the only per-app file.`,
    )
  }
  return {
    mount: {type, description},
    audience: typeof file.audience === 'string' ? file.audience : '',
    config: config as Rec,
    roles,
  }
}

// ─── The rules ────────────────────────────────────────────────────────────────

/** The records an app's CI role may read: the manifest's records that name `ci:<app>`, by path. */
export function ciRecordsFor(manifest: InputManifest, app: string): string[] {
  return Object.entries(manifest.records)
    .filter(([, record]) => record.readers.includes(`ci:${app}`))
    .map(([path]) => path)
    .toSorted()
}

/**
 * The policy a CI role gets, as it must be written: `read` on each record the manifest gives the app, and the one write
 * that lets the token end itself (the token has no default policy, so `revoke-self` is granted here and nowhere else).
 */
export function renderCiPolicy(manifest: InputManifest, app: string): string {
  const blocks = [
    ...ciRecordsFor(manifest, app).map(record => `path "kv/data/${record}" {\n  capabilities = ["read"]\n}\n`),
    'path "auth/token/revoke-self" {\n  capabilities = ["update"]\n}\n',
  ]
  return `# CI role for ${app}: its declared records, read-only, and revoke-self. Generated shape; see ci-auth.ts.\n\n${blocks.join('\n')}`
}

/** The policy of each app that has a role file, generated from the manifest: what the store must hold under `ci-<app>`. */
export function ciPolicies(ci: CiConfiguration, manifest: InputManifest): Record<string, string> {
  return Object.fromEntries(Object.keys(ci.roles).map(app => [app, renderCiPolicy(manifest, app)]))
}

function seconds(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value !== 'string' || value === '') return Number.NaN
  if (/^\d+$/.test(value)) return Number(value)
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value)
  if (match === null) return Number.NaN
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
}

const sameList = (value: unknown, expected: readonly unknown[]): boolean =>
  Array.isArray(value) && value.length === expected.length && expected.every((entry, index) => value[index] === entry)

function claimValues(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.length > 0 && value.every(entry => typeof entry === 'string')) {
    return value as string[]
  }
  return undefined
}

/** Refuses a mount file the apply must never push. */
function validateMountFile(ci: CiConfiguration): void {
  if (ci.mount.type !== 'jwt') throw new Error('auth/github-actions.json: the mount must be type jwt.')
  if (!/^https:\/\/[a-z\d.-]+(?:\/[\w./-]*)?$/.test(ci.audience) || GLOB_CHARACTERS.test(ci.audience)) {
    throw new Error('auth/github-actions.json: audience must be an https URL of ours: the dedicated CI audience.')
  }
  const config = ci.config
  const expect = (field: string, want: unknown): void => {
    const have = config[field]
    const same = Array.isArray(want) ? sameList(have, want) : have === want
    if (!same) {
      throw new Error(
        `auth/github-actions.json: config.${field} must be ${JSON.stringify(want)}: it decides who the store believes.`,
      )
    }
  }
  // Discovery of GitHub's own issuer is the only trust root: no pinned key, no JWKS URL, no custom CA, no default role.
  expect('oidc_discovery_url', GITHUB_ACTIONS_ISSUER)
  expect('bound_issuer', GITHUB_ACTIONS_ISSUER)
  expect('jwt_supported_algs', ['RS256'])
  expect('jwt_validation_pubkeys', [])
  expect('jwks_url', '')
  expect('jwks_ca_pem', '')
  expect('oidc_discovery_ca_pem', '')
  expect('default_role', '')
  for (const field of Object.keys(config)) {
    if (field.includes('secret'))
      throw new Error(`auth/github-actions.json: config.${field}: no secret belongs in a file.`)
  }
}

/**
 * Where a CI role file breaks the rules, as sentences. Empty when it meets them. `app` is the name in `ci-<app>.json`.
 */
export function ciRoleProblems(app: string, role: Rec, audience: string, manifest: InputManifest): string[] {
  const problems: string[] = []
  const label = `roles/ci-${app}.json`
  const fail = (text: string): number => problems.push(`${label}: ${text}`)

  if (!APP.test(app)) fail('the app name is not a lowercase word')
  const records = ciRecordsFor(manifest, app)
  if (records.length === 0) fail(`no manifest record names ci:${app} as a reader, so the role would read nothing`)

  for (const field of CI_ROLE_FIELDS) {
    if (!(field in role))
      fail(`${field} is not declared: every field the store reads back is declared, so none is left loose`)
  }

  if (role.role_type !== 'jwt') fail('role_type must be jwt')
  if (!sameList(role.bound_audiences, [audience])) fail(`bound_audiences must be exactly [${JSON.stringify(audience)}]`)
  if (role.bound_claims_type !== 'string')
    fail('bound_claims_type must be string: glob would turn a claim into a pattern')
  if (role.bound_subject !== '') fail('bound_subject must be empty: the roles bind claims, not the subject format')

  const bound = typeof role.bound_claims === 'object' && role.bound_claims !== null ? (role.bound_claims as Rec) : {}
  for (const name of REQUIRED_CLAIMS) {
    if (!(name in bound)) fail(`bound_claims is missing ${name}`)
  }
  for (const [name, value] of Object.entries(bound)) {
    const values = claimValues(value)
    if (values === undefined || values.includes('')) {
      fail(`bound_claims.${name} must be a non-empty string, or a non-empty list of them`)
      continue
    }
    if (values.some(entry => GLOB_CHARACTERS.test(entry)))
      fail(`bound_claims.${name} holds a glob or pattern character`)
    const single = values.length === 1 ? values[0] : undefined
    if (name !== 'event_name' && single === undefined) fail(`bound_claims.${name} must be one exact value`)
    if (name === 'environment' && single !== app)
      fail(`bound_claims.environment must be ${app}: the app's own Environment`)
    if (
      (name === 'repository_id' || name === 'repository_owner_id') &&
      !values.every(entry => NUMERIC_ID.test(entry))
    ) {
      fail(`bound_claims.${name} must be the numeric GitHub ID, never a name`)
    }
    if (name === 'ref' && single !== 'refs/heads/main') fail('bound_claims.ref must be refs/heads/main')
    if (name === 'ref_protected' && single !== 'true') fail('bound_claims.ref_protected must be "true"')
    if (name === 'job_workflow_ref' && single !== deployWorkflowRef(app)) {
      fail(`bound_claims.job_workflow_ref must be ${deployWorkflowRef(app)}: the app's own deploy workflow`)
    }
    if (name === 'workflow_ref' && single !== ROUTER_WORKFLOW_REF) {
      fail(`bound_claims.workflow_ref must be ${ROUTER_WORKFLOW_REF}, so no other caller can log in`)
    }
    if (name === 'event_name' && !values.every(entry => (ROUTER_EVENTS as readonly string[]).includes(entry))) {
      fail(`bound_claims.event_name may only list ${ROUTER_EVENTS.join(' and ')}`)
    }
  }
  // Each is one string, written as a string or as a list of one, before the two are compared.
  const callee = claimValues(bound.job_workflow_ref)
  const router = claimValues(bound.workflow_ref)
  if (callee?.length === 1 && router?.length === 1 && callee[0] === router[0]) {
    fail(
      'job_workflow_ref and workflow_ref are the same file: the role must bind the called workflow and its router apart',
    )
  }
  if (typeof role.user_claim !== 'string' || !(role.user_claim in bound)) {
    fail('user_claim must be one of the bound claims, so the entity alias is a value the role already pins')
  }
  if (role.user_claim_json_pointer !== false) fail('user_claim_json_pointer must be false')
  for (const field of ['clock_skew_leeway', 'expiration_leeway', 'not_before_leeway'] as const) {
    const value = role[field]
    if (!(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= CI_LEEWAY_MAX_SECONDS)) {
      fail(
        `${field} must be a whole number of seconds from 1 to ${CI_LEEWAY_MAX_SECONDS}: 0 is OpenBao's unstated default (the docs say 60 to 150 seconds) and -1 is no leeway at all, so neither is accepted`,
      )
    }
  }

  // The token: a service token (it has an accessor), no default policy, few uses, a minute to live.
  if (role.token_type !== 'service')
    fail('token_type must be service: a batch token has no accessor to trace or revoke')
  if (role.token_no_default_policy !== true) fail('token_no_default_policy must be true')
  if (!sameList(role.token_policies, [`ci-${app}`])) fail(`token_policies must be exactly ["ci-${app}"]`)
  // One use per declared record, and one reserved for revoke-self.
  if (records.length > 0 && role.token_num_uses !== records.length + 1) {
    fail(
      `token_num_uses must be ${records.length + 1}: ${records.length} record read(s) plus one reserved for revoke-self`,
    )
  }
  for (const field of ['token_ttl', 'token_max_ttl', 'token_explicit_max_ttl'] as const) {
    const value = seconds(role[field])
    if (!(value > 0 && value <= CI_TOKEN_MAX_SECONDS)) {
      fail(`${field} must be between 1 and ${CI_TOKEN_MAX_SECONDS} seconds: the backstop if revoke-self fails`)
    }
  }
  if (role.token_period !== 0) fail('token_period must be 0: a periodic token never expires')
  if (!sameList(role.token_bound_cidrs, []))
    fail('token_bound_cidrs must be empty: GitHub runner addresses are not ours to pin')
  if (role.token_strictly_bind_ip !== false) fail('token_strictly_bind_ip must be false')
  if (role.token_policies_template_claims !== false)
    fail('token_policies_template_claims must be false: no templated policy')
  for (const field of ['allowed_redirect_uris', 'oidc_scopes', 'oauth2_metadata'] as const) {
    if (!sameList(role[field], [])) fail(`${field} must be empty: it is an OIDC-login field`)
  }
  return problems
}

const IDENTITY_CLAIMS = [
  'repository_id',
  'repository_owner_id',
  'environment',
  'ref',
  'ref_protected',
  'job_workflow_ref',
  'workflow_ref',
] as const

/** The claims that name who a role lets in, each as its single string; `event_name` is how it was started, not who. */
function identityOf(role: Rec): string {
  const bound = typeof role.bound_claims === 'object' && role.bound_claims !== null ? (role.bound_claims as Rec) : {}
  return JSON.stringify(IDENTITY_CLAIMS.map(name => claimValues(bound[name])?.toSorted() ?? null))
}

/** Whether two roles let in the same repository, Environment, ref and workflows: a copied role. */
export function sameIdentity(a: Rec, b: Rec): boolean {
  return identityOf(a) === identityOf(b)
}

/**
 * Refuses a CI configuration before any request: a role with a missing or globbed claim, without the token limits, or
 * with another app's identity; two roles that bind the same identity.
 */
export function validateCiConfiguration(ci: CiConfiguration, manifest: InputManifest): void {
  validateMountFile(ci)
  const problems: string[] = []
  for (const [app, role] of Object.entries(ci.roles)) {
    problems.push(...ciRoleProblems(app, role, ci.audience, manifest))
  }
  const apps = Object.keys(ci.roles)
  for (const [index, app] of apps.entries()) {
    for (const other of apps.slice(index + 1)) {
      if (sameIdentity(ci.roles[app] ?? {}, ci.roles[other] ?? {})) {
        problems.push(`roles/ci-${app}.json and roles/ci-${other}.json bind the same identity: a copied role`)
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `The CI roles and policies in apps/vault/config break the rules:\n${problems.map(line => `  - ${line}`).join('\n')}`,
    )
  }
}

// ─── The apply ────────────────────────────────────────────────────────────────

/**
 * Fields `auth/github-actions/config` reads back that the store derives and no write sets (`status`: "valid" once the
 * issuer's discovery has been fetched). Taken from a real 2.7.3 read (`__fixtures__/openbao/*.json`). Every other field
 * of the read must be one the file declares, or the apply refuses: a field nothing compares is a field a config can be
 * loosened in by hand.
 */
export const CI_CONFIG_DERIVED_FIELDS = ['status'] as const

/** What the apply of `configure.ts` lends this file: its own request helpers and compare functions. */
export interface CiApplyIo {
  /** A read; `undefined` for a 404. */
  read: (path: string, method?: BaoMethod) => Promise<Rec | undefined>
  /** One write, recorded under `label`. */
  write: (label: string, method: BaoMethod, path: string, body: unknown) => Promise<unknown>
  /** Every declared field reads back the same; a field read back that is neither declared nor ignored throws. */
  reconcile: (label: string, desired: Rec, current: Rec | undefined, ignored?: readonly string[]) => boolean
  /** Whether a stored policy's `policy` field is the text wanted (line endings and edge whitespace do not count). */
  samePolicy: (stored: unknown, wanted: string) => boolean
  log: (line: string) => void
}

/**
 * Mounts `auth/github-actions` when it is missing, which only a root token may do (the operator policy cannot mount an
 * auth method). An existing mount of another type stops the run.
 */
export async function ensureCiMount(
  ci: CiConfiguration,
  authMounts: Record<string, Rec>,
  kind: 'root' | 'operator',
  write: CiApplyIo['write'],
  needRoot: (what: string) => never,
): Promise<void> {
  const current = authMounts[`${GITHUB_ACTIONS_MOUNT}/`]
  if (current === undefined) {
    if (kind !== 'root') needRoot('Mounting the GitHub Actions auth method')
    await write(`mount auth/${GITHUB_ACTIONS_MOUNT}`, 'POST', `sys/auth/${GITHUB_ACTIONS_MOUNT}`, ci.mount)
  } else if (current.type !== ci.mount.type) {
    throw new Error(`auth/${GITHUB_ACTIONS_MOUNT}/ is mounted as a different type of auth method. Nothing was changed.`)
  }
}

const MALFORMED_LIST = `LIST ${ROLE_BASE} gave an unexpected answer (a 200 whose data.keys is not a list of role names), so the roles on the mount are not known.`

/** A list of role names, or `undefined` when the answer is not one: fail closed, never read "no keys" as "no roles". */
function roleNames(keys: unknown): string[] | undefined {
  return Array.isArray(keys) && keys.every(key => typeof key === 'string') ? (keys as string[]) : undefined
}

/** Names of the roles the store holds on the mount. A 404 (read as `undefined`) is none; a 200 must carry a real list. */
async function storedRoles(io: Pick<CiApplyIo, 'read'>): Promise<string[]> {
  const listed = await io.read(ROLE_BASE, 'LIST')
  if (listed === undefined) return []
  const names = roleNames(listed.keys)
  if (names === undefined) throw new Error(`${MALFORMED_LIST} Nothing was changed after it.`)
  return names
}

const POLICY_LIST = 'sys/policies/acl'
const MALFORMED_POLICIES = `LIST ${POLICY_LIST} gave an unexpected answer (a 200 whose data.keys is not a list of policy names), so the stored policies are not known.`

/** `ci-*` is this file's namespace: the policies of the CI roles. Nothing else starts with it. */
const isCiPolicy = (name: string): boolean => name.startsWith('ci-')

/** The stored `ci-*` policies. A 404 (read as `undefined`) is none; a 200 must carry a real list, or nothing is deleted. */
async function storedCiPolicies(io: Pick<CiApplyIo, 'read'>): Promise<string[]> {
  const listed = await io.read(POLICY_LIST, 'LIST')
  if (listed === undefined) return []
  const names = roleNames(listed.keys)
  if (names === undefined) throw new Error(`${MALFORMED_POLICIES} Nothing was changed after it.`)
  return names.filter(isCiPolicy)
}

/** The CEL role inventory of the mount. Recorded on 2.7.3: `LIST` answers 404 with no role and `data.keys` with some. */
export const CEL_ROLE_BASE = `auth/${GITHUB_ACTIONS_MOUNT}/cel/role`

/**
 * Why the kill switch and `vault configure` stop at a CEL role. Both manage standard roles only (`.../role`); a CEL role
 * is a separate inventory, logs in through the same endpoint, and nothing here would delete it.
 */
const CEL_BREAK_GLASS =
  'Neither the kill switch nor `vault configure` manages CEL roles, so a CEL role could keep letting CI runs in. Break-glass: disable the auth/github-actions mount as root (docs/runbooks/vault.md, "CEL roles on the mount"), then put it back with a root apply.'

const celNonEmpty = (names: readonly string[]): string =>
  `${names.length} CEL role${names.length === 1 ? '' : 's'} exist on auth/${GITHUB_ACTIONS_MOUNT}: ${names.join(', ')}. ${CEL_BREAK_GLASS}`

const celUnknown = (why: string): string =>
  `The CEL roles on auth/${GITHUB_ACTIONS_MOUNT} could not be listed (${why}), so none can be ruled out. ${CEL_BREAK_GLASS}`

/**
 * The CEL role names an answer carries, or the sentence that stops the run. A 404 is no CEL role and a 200 is a list of
 * string names; every other status and every other shape fails closed.
 */
function celInventory(reply: BaoReply): {names: string[]} | {stop: string} {
  if (reply.status === 404) return {names: []}
  if (reply.status !== 200) return {stop: celUnknown(`LIST ${CEL_ROLE_BASE} -> HTTP ${reply.status}`)}
  const names = roleNames((reply.body as {data?: {keys?: unknown}} | null)?.data?.keys)
  if (names === undefined) return {stop: celUnknown('the answer was not a list of role names')}
  return names.length === 0 ? {names} : {stop: celNonEmpty(names)}
}

/** `celInventory` for the apply, whose read helper answers `undefined` for a 404 and throws on any other status. */
async function celInventoryFromRead(io: Pick<CiApplyIo, 'read'>): Promise<string | undefined> {
  let listed: Rec | undefined
  try {
    listed = await io.read(CEL_ROLE_BASE, 'LIST')
  } catch (error) {
    return celUnknown(error instanceof Error ? error.message : 'the request failed')
  }
  if (listed === undefined) return undefined
  const names = roleNames(listed.keys)
  if (names === undefined) return celUnknown('the answer was not a list of role names')
  return names.length === 0 ? undefined : celNonEmpty(names)
}

/**
 * Converges the CI sign-in on the checked-in files, in an order that a failure cannot make wider than it was:
 *   1. the CEL inventory (a stored CEL role stops the run before any write here);
 *   2. the mount's config;
 *   3. the roles: declared ones created or repaired (a role not live yet first has any stored `ci-<app>` policy deleted,
 *      so it starts with no grant), a role no file declares deleted (it is a grant nobody reviewed);
 *   4. the `ci-*` policies no role file names, deleted (a removed role must not leave its policy behind: a role made
 *      again under the same name would start from it);
 *   5. only then the generated `ci-<app>` policies.
 * A role whose policy is not written yet has fewer rights, not more (a role may name a policy that does not exist:
 * recorded on 2.7.3). A refusal in step 2 or 3 therefore leaves every stored `ci-*` policy as it was.
 */
export async function applyCiAuth(ci: CiConfiguration, policies: Record<string, string>, io: CiApplyIo): Promise<void> {
  const cel = await celInventoryFromRead(io)
  if (cel !== undefined) throw new Error(`${cel} Nothing in the CI sign-in was changed.`)

  if (!io.reconcile('github-actions config', ci.config, await io.read(CONFIG_PATH), CI_CONFIG_DERIVED_FIELDS)) {
    await io.write(`github-actions config`, 'POST', CONFIG_PATH, ci.config)
  }
  for (const [app, role] of Object.entries(ci.roles)) {
    const live = await io.read(`${ROLE_BASE}/${app}`)
    // A role that is not there yet starts with no grant: whatever `ci-<app>` the store still holds (a role removed
    // earlier whose policy delete failed) goes first, so a broader ACL can never be active under the new role. A refusal
    // stops here, before the role exists. A role that is live keeps the order below: its policy is rewritten last.
    if (live === undefined) {
      const stale = await io.read(`${POLICY_LIST}/ci-${app}`)
      if (stale !== undefined) {
        await io.write(`policy ci-${app} removed`, 'DELETE', `${POLICY_LIST}/ci-${app}`, undefined)
      }
    }
    if (!io.reconcile(`ci role ${app}`, role, live)) {
      await io.write(`ci role ${app}`, 'POST', `${ROLE_BASE}/${app}`, role)
    }
  }
  // A Set, not `name in roles`: a stored role named `constructor` or `__proto__` is not a declared one.
  const declared = new Set(Object.keys(ci.roles))
  for (const name of await storedRoles(io)) {
    if (!declared.has(name)) await io.write(`ci role ${name} removed`, 'DELETE', `${ROLE_BASE}/${name}`, undefined)
  }
  // After every role delete has been confirmed (a refused one threw above): the files name the set, nothing else stays.
  const wanted = new Set(Object.keys(ci.roles).map(app => `ci-${app}`))
  for (const name of await storedCiPolicies(io)) {
    if (!wanted.has(name)) await io.write(`policy ${name} removed`, 'DELETE', `${POLICY_LIST}/${name}`, undefined)
  }

  for (const [app, text] of Object.entries(policies)) {
    const current = await io.read(`sys/policies/acl/ci-${app}`)
    if (current === undefined || !io.samePolicy(current.policy, text)) {
      await io.write(`policy ci-${app}`, 'PUT', `sys/policies/acl/ci-${app}`, {policy: text})
    }
  }
}

export interface DisableCiResult {
  /** The standard roles deleted. */
  deleted: string[]
  /** The `ci-*` policies deleted: those of the roles above, and any other the store held. */
  policies: string[]
}

/**
 * The kill switch's first half: deletes every standard role on the mount, whatever the files say, checks the list is
 * empty afterwards, deletes every `ci-*` policy (a role made again must start from none; a rerun after a refused delete
 * finishes the job, because it lists them rather than remembering them), and checks that the mount holds no CEL role either (which this cannot delete, so a CEL role, or a CEL
 * list that cannot be read, fails closed with the break-glass step). No new CI login can succeed once it returns; tokens already issued live until `infra auth revoke-all`
 * (or their short TTL). Deleting the mount itself is break-glass and not done here. Safe to run again.
 */
export async function disableCiRoles(api: BaoApi, log: (line: string) => void): Promise<DisableCiResult> {
  const fail = (what: string, status: number): never => {
    throw new Error(
      `${what} -> HTTP ${status}${status === 403 ? " (the token's policy does not allow it)" : ''}. Run it again.`,
    )
  }
  /** The roles a LIST answer names: 404 is none, and a 200 must be a real list. Anything else stops the run. */
  const listed = async (): Promise<string[]> => {
    const reply = await api('LIST', ROLE_BASE)
    if (reply.status === 404) return []
    if (reply.status !== 200) return fail(`LIST ${ROLE_BASE}`, reply.status)
    const keys = (reply.body as {data?: {keys?: unknown}} | null)?.data?.keys
    const names = roleNames(keys)
    if (names === undefined) throw new Error(`${MALFORMED_LIST} Run it again.`)
    return names
  }
  const names = await listed()
  const deleted: string[] = []
  for (const name of names) {
    const reply = await api('DELETE', `${ROLE_BASE}/${name}`)
    if (reply.status !== 200 && reply.status !== 204 && reply.status !== 404)
      fail(`DELETE ${ROLE_BASE}/${name}`, reply.status)
    deleted.push(name)
    log(`  deleted ci role ${name}`)
  }
  const left = await listed()
  if (left.length > 0) {
    throw new Error(`The CI roles could not be confirmed deleted (${left.length} still listed). Run it again.`)
  }
  // The roles are confirmed gone: now their policies, every `ci-*` one the store holds.
  const policyReply = await api('LIST', POLICY_LIST)
  let stored: string[] = []
  if (policyReply.status !== 404) {
    if (policyReply.status !== 200) {
      throw new Error(
        `The CI roles are deleted, but LIST ${POLICY_LIST} -> HTTP ${policyReply.status}, so their policies are not known. Run it again.`,
      )
    }
    const names = roleNames((policyReply.body as {data?: {keys?: unknown}} | null)?.data?.keys)
    if (names === undefined) throw new Error(`The CI roles are deleted, but ${MALFORMED_POLICIES} Run it again.`)
    stored = names.filter(isCiPolicy)
  }
  const policies: string[] = []
  for (const name of stored) {
    const reply = await api('DELETE', `${POLICY_LIST}/${name}`)
    if (reply.status !== 200 && reply.status !== 204 && reply.status !== 404) {
      throw new Error(
        `The CI roles are deleted, but the policy ${name} was not (DELETE ${POLICY_LIST}/${name} -> HTTP ${reply.status}${reply.status === 403 ? " (the token's policy does not allow it)" : ''}). Run it again.`,
      )
    }
    policies.push(name)
    log(`  deleted ci policy ${name}`)
  }
  // The standard roles are gone. A CEL role is a second inventory on the same mount that this does not touch: only a
  // clean answer (404, or a 200 with no name) lets the caller say that no new CI login can succeed.
  let cel: ReturnType<typeof celInventory>
  try {
    cel = celInventory(await api('LIST', CEL_ROLE_BASE))
  } catch (error) {
    cel = {stop: celUnknown(error instanceof Error ? error.message : 'the request failed')}
  }
  if ('stop' in cel) {
    throw new Error(
      `Deleted ${deleted.length} standard role${deleted.length === 1 ? '' : 's'} and ${policies.length} ci-* polic${policies.length === 1 ? 'y' : 'ies'}, but ${cel.stop}`,
    )
  }
  return {deleted, policies}
}
