/// <reference types="bun" />

import {homedir} from 'node:os'
import {join} from 'node:path'

import {z} from 'zod'

/**
 * Turns a profile name and the operator's Systematic user config into a validated
 * `FRO_BOT_SYSTEMATIC_CONFIG` payload. Pure functions plus injectable I/O seams (file reads,
 * fetch) so the sync command and `agent setup` can share one validation path.
 *
 * The payload is routing only: `{"profile":"<name>","profiles":{"<name>":<body>}}`. It is
 * serialized with `JSON.stringify` and never as raw JSONC: a trailing comma in Systematic
 * config failed the Fro Bot plugin gate before (docs/solutions/integration-issues/
 * systematic-jsonc-trailing-comma-fails-scheduled-run-plugin-gate-2026-11-08.md).
 */

// ─── Constants ────────────────────────────────────────────────────────────────

/** Systematic's published JSON Schema for `systematic.json(c)` (major version `v3`). */
export const SYSTEMATIC_SCHEMA_URL = 'https://fro.bot/systematic/schemas/v3/systematic-config.schema.json'

/**
 * Providers Fro Bot's CI auth carries. Deliberately a plain string list: provider ids are not
 * restricted to `PROVIDER_ORDER`, which only names the providers `agent setup` installs.
 */
export const DEFAULT_PROVIDER_ALLOWLIST: readonly string[] = ['anthropic', 'openai']

/**
 * GitHub Actions: "Individual variables are limited to 48 KB in size."
 * Source: https://docs.github.com/en/actions/reference/workflows-and-actions/variables
 * Read as 48 × 1024 bytes of UTF-8, the same unit GitHub documents its other limits in.
 */
export const GITHUB_VARIABLE_MAX_BYTES = 48 * 1024

const SCHEMA_FETCH_TIMEOUT_MS = 15_000

/** `<provider>/<model-id>`. The provider is any id; the allowlist, not this pattern, restricts it. */
const MODEL_ID_FORMAT = /^([a-z\d](?:[a-z\d-]*[a-z\d])?)\/[a-z\d](?:[a-z\d.-]*[a-z\d])?$/
const PROVIDER_ID_FORMAT = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/

// ─── Errors ───────────────────────────────────────────────────────────────────

export interface SchemaIssue {
  /** Dot path inside the payload, e.g. `profiles.mixed.agents.explorer`. Empty for the root. */
  path: string
  message: string
}

export interface ModelIssue {
  /** Dot path inside the profile body, e.g. `agents.explorer.opencode.model`. */
  path: string
  model: string
  problem: 'malformed' | 'provider-not-allowed'
  /** The provider prefix, present for `provider-not-allowed`. */
  provider?: string
}

export type ProfileErrorDetail =
  | {kind: 'config-not-found'; searched: readonly string[]}
  | {kind: 'config-unreadable'; path: string; message: string}
  | {kind: 'config-invalid'; path: string; message: string}
  | {kind: 'profile-not-found'; profile: string; available: readonly string[]}
  | {kind: 'profile-invalid'; profile: string; message: string}
  | {kind: 'schema-unavailable'; source: string; message: string}
  | {kind: 'schema-rejected'; profile: string; issues: readonly SchemaIssue[]}
  | {kind: 'model-rejected'; profile: string; allowlist: readonly string[]; issues: readonly ModelIssue[]}
  | {kind: 'payload-too-large'; profile: string; bytes: number; limit: number}
  | {kind: 'providers-invalid'; message: string}

export type ProfileErrorKind = ProfileErrorDetail['kind']

function describeModelIssue(issue: ModelIssue, allowlist: readonly string[]): string {
  if (issue.problem === 'malformed') {
    return `${issue.path}: "${issue.model}" is not a <provider>/<model-id> id (lowercase letters, digits, dots and hyphens)`
  }
  return `${issue.path}: "${issue.model}" uses provider "${issue.provider ?? ''}", which is not allowed (allowed: ${allowlist.join(', ')})`
}

export function describeProfileError(detail: ProfileErrorDetail): string {
  switch (detail.kind) {
    case 'config-not-found':
      return `Systematic user config not found. Searched: ${detail.searched.join(', ')}. Pass --user-config to name it.`
    case 'config-unreadable':
      return `Unable to read Systematic user config ${detail.path}: ${detail.message}`
    case 'config-invalid':
      return `Systematic user config ${detail.path} is invalid: ${detail.message}`
    case 'profile-not-found': {
      const available = detail.available.length > 0 ? detail.available.join(', ') : '(none defined)'
      return `Profile "${detail.profile}" not found in the Systematic user config. Available profiles: ${available}`
    }
    case 'profile-invalid':
      return `Profile "${detail.profile}" is invalid: ${detail.message}`
    case 'schema-unavailable':
      return `Unable to load the Systematic config schema from ${detail.source}: ${detail.message}. Validation cannot be skipped; pass --schema-file with a local copy to work offline.`
    case 'schema-rejected':
      return [
        `Profile "${detail.profile}" does not conform to the Systematic config schema:`,
        ...detail.issues.map(issue => `  - ${issue.path === '' ? '(root)' : issue.path}: ${issue.message}`),
      ].join('\n')
    case 'model-rejected':
      return [
        `Profile "${detail.profile}" has models that cannot be published:`,
        ...detail.issues.map(issue => `  - ${describeModelIssue(issue, detail.allowlist)}`),
      ].join('\n')
    case 'payload-too-large':
      return `Profile "${detail.profile}" serializes to ${detail.bytes} bytes, over GitHub's ${detail.limit}-byte (48 KB) variable limit.`
    case 'providers-invalid':
      return detail.message
  }
}

/** Structured so callers (the sync command, `agent setup`) can render or branch on `detail`. */
export class SystematicProfileError extends Error {
  readonly detail: ProfileErrorDetail

  constructor(detail: ProfileErrorDetail) {
    super(describeProfileError(detail))
    this.name = 'SystematicProfileError'
    this.detail = detail
  }
}

function fail(detail: ProfileErrorDetail): never {
  throw new SystematicProfileError(detail)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ─── User config ──────────────────────────────────────────────────────────────

export interface LoadedUserConfig {
  /** The file the config was read from. */
  path: string
  config: unknown
}

export interface LoadUserConfigOptions {
  /** Read exactly this file; no `.jsonc`/`.json` search. */
  path?: string
  /** Directory holding `systematic.jsonc` / `systematic.json`. Defaults to `~/.config/opencode`. */
  configDir?: string
  /** Returns the file text, or `undefined` when the file does not exist. Defaults to `Bun.file`. */
  readText?: (path: string) => Promise<string | undefined>
}

async function defaultReadText(path: string): Promise<string | undefined> {
  const file = Bun.file(path)
  if (!(await file.exists())) return undefined
  return file.text()
}

export function defaultUserConfigPaths(configDir = join(homedir(), '.config', 'opencode')): string[] {
  return [join(configDir, 'systematic.jsonc'), join(configDir, 'systematic.json')]
}

/** Read and parse the user config with `Bun.JSONC` (comments and trailing commas allowed). */
export async function loadUserConfig(options: LoadUserConfigOptions = {}): Promise<LoadedUserConfig> {
  const readText = options.readText ?? defaultReadText
  const candidates = options.path === undefined ? defaultUserConfigPaths(options.configDir) : [options.path]

  for (const path of candidates) {
    let text: string | undefined
    try {
      text = await readText(path)
    } catch (error) {
      fail({kind: 'config-unreadable', path, message: errorMessage(error)})
    }
    if (text === undefined) continue

    try {
      return {path, config: Bun.JSONC.parse(text)}
    } catch (error) {
      fail({kind: 'config-invalid', path, message: errorMessage(error)})
    }
  }

  return fail({kind: 'config-not-found', searched: candidates})
}

// ─── Profile resolution and payload ───────────────────────────────────────────

export type ProfileBody = Record<string, unknown>

const userConfigSchema = z.looseObject({profiles: z.record(z.string(), z.unknown()).optional()})
const profileBodySchema = z.record(z.string(), z.unknown())

export function listProfileNames(config: unknown): string[] {
  const parsed = userConfigSchema.safeParse(config)
  return parsed.success && parsed.data.profiles !== undefined ? Object.keys(parsed.data.profiles).toSorted() : []
}

/** Pick one named profile body. A missing profile is an error naming the available ones; there is no fallback. */
export function resolveProfile(config: unknown, name: string): {name: string; body: ProfileBody} {
  const parsed = userConfigSchema.safeParse(config)
  if (!parsed.success) {
    return fail({
      kind: 'config-invalid',
      path: '(user config)',
      message: 'the top level must be an object whose "profiles" field, if present, is an object',
    })
  }

  const profiles = parsed.data.profiles ?? {}
  if (!Object.prototype.hasOwnProperty.call(profiles, name)) {
    return fail({kind: 'profile-not-found', profile: name, available: Object.keys(profiles).toSorted()})
  }

  const body = profileBodySchema.safeParse(profiles[name])
  if (!body.success) {
    return fail({kind: 'profile-invalid', profile: name, message: 'a profile must be an object'})
  }

  return {name, body: body.data}
}

export interface ProfilePayload {
  profile: string
  profiles: Record<string, ProfileBody>
}

/** The payload carries only the chosen profile; other profiles and top-level keys never reach it. */
export function buildPayload(name: string, body: ProfileBody): ProfilePayload {
  return {profile: name, profiles: {[name]: body}}
}

export function serializePayload(payload: ProfilePayload): {json: string; bytes: number} {
  const json = JSON.stringify(payload)
  return {json, bytes: new TextEncoder().encode(json).length}
}

// ─── Schema ───────────────────────────────────────────────────────────────────

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** The compiled schema. Build it once with `loadProfileSchema`, reuse it for every payload. */
export type ProfileSchema = ReturnType<typeof z.fromJSONSchema>

export interface LoadProfileSchemaOptions {
  /** Local copy of the schema for offline use; replaces the fetch. */
  schemaFile?: string
  schemaUrl?: string
  fetch?: FetchLike
  readText?: (path: string) => Promise<string | undefined>
}

const jsonSchemaDocument = z.record(z.string(), z.unknown())

// A document that does not describe `profiles` would compile and then accept any payload, so an
// unrelated schema (or `{}`) must never stand in for Systematic's. The published schema declares
// `properties.profiles` as a non-empty schema object (a `$ref` to its definitions).
const systematicSchemaShape = z.object({
  properties: z.object({profiles: z.record(z.string(), z.unknown()).refine(schema => Object.keys(schema).length > 0)}),
})

/** Compile a schema document already in hand. Throws `SystematicProfileError` (`schema-unavailable`). */
export function compileSchema(raw: unknown, source: string): ProfileSchema {
  const document = jsonSchemaDocument.safeParse(raw)
  if (!document.success) {
    return fail({kind: 'schema-unavailable', source, message: 'the schema is not a JSON object'})
  }
  if (!systematicSchemaShape.safeParse(document.data).success) {
    return fail({
      kind: 'schema-unavailable',
      source,
      message: 'the document is not a Systematic config schema: it does not describe `properties.profiles`',
    })
  }
  try {
    return z.fromJSONSchema(document.data)
  } catch (error) {
    return fail({kind: 'schema-unavailable', source, message: `the schema cannot be compiled: ${errorMessage(error)}`})
  }
}

/** Load the schema from `schemaFile` or the published URL. Failure is an error; validation is never skipped. */
export async function loadProfileSchema(options: LoadProfileSchemaOptions = {}): Promise<ProfileSchema> {
  if (options.schemaFile !== undefined) {
    const source = options.schemaFile
    const readText = options.readText ?? defaultReadText
    let text: string | undefined
    try {
      text = await readText(source)
    } catch (error) {
      return fail({kind: 'schema-unavailable', source, message: errorMessage(error)})
    }
    if (text === undefined) return fail({kind: 'schema-unavailable', source, message: 'file not found'})

    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      return fail({kind: 'schema-unavailable', source, message: `not valid JSON: ${errorMessage(error)}`})
    }
    return compileSchema(raw, source)
  }

  const source = options.schemaUrl ?? SYSTEMATIC_SCHEMA_URL
  const fetchImpl = options.fetch ?? fetch
  let raw: unknown
  try {
    const response = await fetchImpl(source, {signal: AbortSignal.timeout(SCHEMA_FETCH_TIMEOUT_MS)})
    if (!response.ok) {
      return fail({kind: 'schema-unavailable', source, message: `HTTP ${response.status}`})
    }
    raw = await response.json()
  } catch (error) {
    if (error instanceof SystematicProfileError) throw error
    return fail({kind: 'schema-unavailable', source, message: errorMessage(error)})
  }
  return compileSchema(raw, source)
}

export function validatePayloadSchema(payload: ProfilePayload, schema: ProfileSchema): void {
  const result = schema.safeParse(payload)
  if (result.success) return

  fail({
    kind: 'schema-rejected',
    profile: payload.profile,
    issues: result.error.issues.map(issue => ({path: issue.path.map(String).join('.'), message: issue.message})),
  })
}

// ─── Provider allowlist and model ids ─────────────────────────────────────────

/** Parse a `--providers` list. Any well-formed provider id is accepted, not only those in `PROVIDER_ORDER`. */
export function parseProviderAllowlist(input: string): string[] {
  const parts = input
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)

  if (parts.length === 0) {
    return fail({kind: 'providers-invalid', message: '--providers must not be empty.'})
  }

  const invalid = parts.find(part => !PROVIDER_ID_FORMAT.test(part))
  if (invalid !== undefined) {
    return fail({
      kind: 'providers-invalid',
      message: `Invalid provider "${invalid}". Provider ids use lowercase letters, digits and hyphens.`,
    })
  }

  return [...new Set(parts)]
}

const harnessBlockSchema = z.looseObject({model: z.unknown().optional()})
const routingOverlaySchema = z.looseObject({
  model: z.unknown().optional(),
  opencode: harnessBlockSchema.optional().catch(undefined),
  pi: harnessBlockSchema.optional().catch(undefined),
})
const routingTableSchema = z.record(z.string(), z.unknown())

interface ModelRef {
  path: string
  /** `null`/absent never reach here; a non-string is carried as-is so it can be reported. */
  value: unknown
}

/** Every `model`, `opencode.model` and `pi.model` under `categories.*` and `agents.*`. `null` means inherit and is skipped. */
export function collectModelRefs(body: ProfileBody): ModelRef[] {
  const refs: ModelRef[] = []

  for (const table of ['categories', 'agents'] as const) {
    const entries = routingTableSchema.safeParse(body[table])
    if (!entries.success) continue

    for (const [name, rawOverlay] of Object.entries(entries.data)) {
      const overlay = routingOverlaySchema.safeParse(rawOverlay)
      if (!overlay.success) continue

      const base = `${table}.${name}`
      const candidates: [string, unknown][] = [
        [`${base}.model`, overlay.data.model],
        [`${base}.opencode.model`, overlay.data.opencode?.model],
        [`${base}.pi.model`, overlay.data.pi?.model],
      ]
      for (const [path, value] of candidates) {
        if (value !== undefined && value !== null) refs.push({path, value})
      }
    }
  }

  return refs
}

/** Format check without naming providers, then the provider prefix against the allowlist. */
export function findModelIssues(
  body: ProfileBody,
  allowlist: readonly string[] = DEFAULT_PROVIDER_ALLOWLIST,
): ModelIssue[] {
  const issues: ModelIssue[] = []

  for (const {path, value} of collectModelRefs(body)) {
    const model = typeof value === 'string' ? value : JSON.stringify(value)
    const match = typeof value === 'string' ? MODEL_ID_FORMAT.exec(value) : null
    const provider = match?.[1]

    if (provider === undefined) {
      issues.push({path, model, problem: 'malformed'})
    } else if (!allowlist.includes(provider)) {
      issues.push({path, model, problem: 'provider-not-allowed', provider})
    }
  }

  return issues
}

// ─── Entry point ──────────────────────────────────────────────────────────────

export interface PrepareProfilePayloadOptions {
  profile: string
  /** The parsed user config (see `loadUserConfig`). */
  config: unknown
  schema: ProfileSchema
  /** Allowed provider prefixes. Defaults to `DEFAULT_PROVIDER_ALLOWLIST`. */
  providers?: readonly string[]
}

export interface PreparedProfilePayload {
  profile: string
  payload: ProfilePayload
  /** The value to write: the payload serialized with `JSON.stringify`. */
  json: string
  bytes: number
}

/**
 * Resolve, build and fully validate one profile's payload. Throws `SystematicProfileError`;
 * on success the result is safe to write. Order: profile exists, schema, models, size.
 */
export function prepareProfilePayload(options: PrepareProfilePayloadOptions): PreparedProfilePayload {
  const providers = options.providers ?? DEFAULT_PROVIDER_ALLOWLIST
  const {name, body} = resolveProfile(options.config, options.profile)
  const payload = buildPayload(name, body)

  validatePayloadSchema(payload, options.schema)

  const modelIssues = findModelIssues(body, providers)
  if (modelIssues.length > 0) {
    fail({kind: 'model-rejected', profile: name, allowlist: providers, issues: modelIssues})
  }

  const {json, bytes} = serializePayload(payload)
  if (bytes > GITHUB_VARIABLE_MAX_BYTES) {
    fail({kind: 'payload-too-large', profile: name, bytes, limit: GITHUB_VARIABLE_MAX_BYTES})
  }

  return {profile: name, payload, json, bytes}
}
