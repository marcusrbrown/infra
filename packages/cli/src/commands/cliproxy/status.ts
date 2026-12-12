import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {DailyInputDeps} from '../../lib/vault/daily-input'
import type {AppCollection} from '../../status/collect'
import type {JsonValue} from '../../status/observation'

import {fetchWithKey, HTTP_TIMEOUT_MS, managementHeaders} from '@marcusrbrown/infra-shared/cliproxy/management'
import {
  computeEligibility,
  parseSettings,
  parseSnapshot,
  type Exclusion,
  type ExclusionReason,
  type OpenCodeGoSettings,
  type ParsedSnapshot,
} from '@marcusrbrown/infra-shared/opencode-go/eligibility'
import privacySnapshotJson from '@marcusrbrown/infra-shared/opencode-go/privacy-snapshot.json'
import openCodeGoSettingsJson from '@marcusrbrown/infra-shared/opencode-go/settings.json'
import {z} from 'zod'

import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {redactHost} from '../../lib/redact'
import {buildIdentityArgs, type SshAccessDeps} from '../../lib/ssh-identity'
import {fetchStatusSections} from '../../lib/status-ssh'
import {CANONICAL_CLIPROXY_URL, dailyInput, usesStore} from '../../lib/vault/daily-input'
import {observe} from '../../status/collect'
import {declaredObservation} from '../../status/declared'
import {httpGet} from '../../status/public-probes'
import {
  fetchCurrentGoSettings,
  fetchCurrentGoSnapshot,
  type GoSettingsFailureReason,
  type GoSettingsFetch,
  type GoSnapshotFailureReason,
  type GoSnapshotFetch,
} from './go-snapshot'
import {validateCliproxyHost} from './host'

/** Minimal ctx surface consumed by cliproxy status actions. Satisfied by both GokeExecutionContext and CapturedCtx. */
// ActionCtx imported from lib/action-ctx — single source of truth for action ctx shape

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const DEFAULT_CLIPROXY_URL = 'https://cliproxy.fro.bot'

type CheckLevel = 'ok' | 'warning' | 'error'

interface CheckResult {
  title: string
  level: CheckLevel
  summary: string
  details?: string[]
}

export type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
}

function defaultSpawn(
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
): ReturnType<SpawnFn> {
  return Bun.spawn(cmd, opts) as ReturnType<SpawnFn>
}

export function levelLabel(level: CheckLevel): string {
  if (level === 'ok') {
    return 'OK'
  }

  if (level === 'warning') {
    return 'WARN'
  }

  return 'ERROR'
}

export function formatDurationMs(durationMs: number): string {
  return `${Math.max(0, Math.round(durationMs))}ms`
}

export function stripTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

export function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export async function checkHttpReachability(url: string, verbose: boolean): Promise<CheckResult> {
  // Operator-facing text: the shared GET primitive keeps the raw error so this summary can include it.
  // The typed, public-safe observation lives in probeCliproxy (status/public-probes).
  const attempt = await httpGet(url, {timeoutMs: HTTP_TIMEOUT_MS})

  if (attempt.kind === 'response') {
    const {response} = attempt
    const details: string[] = []

    if (verbose) {
      details.push(`URL: ${url}`)
      details.push(`Status text: ${response.statusText || '(none)'}`)
      if (response.headers.get('content-type')) {
        details.push(`Content-Type: ${response.headers.get('content-type')}`)
      }
    }

    return {
      title: 'HTTP reachability',
      level: attempt.ok ? 'ok' : 'error',
      summary: `GET ${url} → ${attempt.status} (${formatDurationMs(attempt.durationMs)})`,
      details,
    }
  }

  const message = attempt.error instanceof Error ? attempt.error.message : String(attempt.error)

  return {
    title: 'HTTP reachability',
    level: 'error',
    summary: `Request failed after ${formatDurationMs(attempt.durationMs)}: ${message}`,
    details: verbose ? [`URL: ${url}`, `Timeout: ${HTTP_TIMEOUT_MS}ms`] : undefined,
  }
}

/** Count records in a usage-queue array that look like errors/failures. Defensive: only counts when a recognizable field exists. */
function countQueueErrors(records: unknown[]): number {
  let count = 0
  for (const record of records) {
    if (record === null || typeof record !== 'object') {
      continue
    }

    const rec = record as Record<string, unknown>

    // Status field >= 400 indicates an HTTP-level error
    const status = toNumber(rec.status)
    if (status !== null && status >= 400) {
      count++
      continue
    }

    // Explicit error/failure markers
    if (rec.error !== undefined || rec.failed === true || rec.failure === true) {
      count++
    }
  }

  return count
}

export async function checkUsageStats(baseUrl: string, key: string): Promise<CheckResult> {
  const endpoint = `${baseUrl}/v0/management/usage-queue?count=50`

  try {
    const response = await fetchWithKey(endpoint, {
      headers: managementHeaders(key),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })

    if (response.status === 429) {
      return {
        title: 'Usage stats',
        level: 'warning',
        summary: 'Rate limited by management API (HTTP 429). Retry in a few moments.',
      }
    }

    if (!response.ok) {
      return {
        title: 'Usage stats',
        level: 'error',
        summary: `GET /v0/management/usage-queue failed with HTTP ${response.status}`,
      }
    }

    const payload = await parseJsonResponse(response)

    if (!Array.isArray(payload)) {
      return {
        title: 'Usage stats',
        level: 'warning',
        summary: 'Usage-queue response was not an array — cannot parse recent activity.',
      }
    }

    const total = payload.length
    const errors = countQueueErrors(payload)

    if (total === 0) {
      return {
        title: 'Usage stats',
        level: 'ok',
        summary: 'recent: 0 (idle)',
      }
    }

    return {
      title: 'Usage stats',
      level: errors > 0 ? 'warning' : 'ok',
      summary: errors > 0 ? `recent: ${total}, errors: ${errors}` : `recent: ${total}`,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      title: 'Usage stats',
      level: 'error',
      summary: `Unable to read usage stats: ${message}`,
    }
  }
}

export async function checkVersion(baseUrl: string, key: string): Promise<CheckResult> {
  const endpoint = `${baseUrl}/v0/management/latest-version`

  try {
    const response = await fetchWithKey(endpoint, {
      headers: managementHeaders(key),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })

    if (response.status === 429) {
      return {
        title: 'Latest available version',
        level: 'warning',
        summary: 'Rate limited by management API (HTTP 429). Retry in a few moments.',
      }
    }

    if (!response.ok) {
      return {
        title: 'Latest available version',
        level: 'error',
        summary: `GET /v0/management/latest-version failed with HTTP ${response.status}`,
      }
    }

    const payload = await parseJsonResponse(response)

    if (payload && typeof payload === 'object') {
      const version = (payload as Record<string, unknown>)['latest-version']
      if (typeof version === 'string' && version.length > 0) {
        return {title: 'Latest available version', level: 'ok', summary: version}
      }
    }

    return {
      title: 'Latest available version',
      level: 'warning',
      summary: 'Response did not include a latest-version string.',
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {title: 'Latest available version', level: 'error', summary: `Unable to check latest version: ${message}`}
  }
}

export type RunningContainer =
  {kind: 'running'; version: string} | {kind: 'none'} | {kind: 'unavailable'; summary: string; reason?: string}

/** The CLIProxyAPI image tag in `docker ps --format '{{.Image}}'` output. */
function matchRunningImage(stdoutText: string): RunningContainer {
  const imageMatch = /(?:^|\s)eceasy\/cli-proxy-api:([^\s@]+)/m.exec(stdoutText)
  return imageMatch ? {kind: 'running', version: imageMatch[1] ?? 'unknown'} : {kind: 'none'}
}

/** Ask the host which CLIProxyAPI image is running. Never throws: SSH problems come back as `unavailable`. */
export async function inspectRunningContainer(
  host: string,
  spawn: SpawnFn = defaultSpawn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<RunningContainer> {
  let cleanup: () => void = () => undefined

  try {
    validateCliproxyHost(host)

    // The host's certificate flag: on, the status script runs once as infra-status; off (or Actions), the static path below.
    const fetched = await fetchStatusSections('cliproxy', host, {spawn, signal, access})
    if (fetched.kind === 'unavailable') {
      return {kind: 'unavailable', summary: fetched.remediation, reason: fetched.reason}
    }
    if (fetched.kind === 'sections') {
      const section = fetched.sections.get('containers')
      if (section === undefined || section.exitCode !== 0) {
        return {kind: 'unavailable', summary: `SSH command failed (exit ${section?.exitCode ?? 1}): unknown error`}
      }
      return matchRunningImage(section.stdout)
    }

    const knownHostsArgs = buildKnownHostsArgs()
    const identity = buildIdentityArgs(process.env.CLIPROXY_SSH_KEY)
    cleanup = identity.cleanup

    const sshCmd = [
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'StrictHostKeyChecking=yes',
      ...knownHostsArgs,
      ...identity.args,
      `root@${host}`,
      `docker ps --format '{{.Image}}'`,
    ]

    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      ...(process.env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK} : {}),
    }

    const child = spawn(sshCmd, {env, stdout: 'pipe', stderr: 'pipe', ...(signal === undefined ? {} : {signal})})
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    if (exitCode !== 0) {
      return {
        kind: 'unavailable',
        summary: `SSH command failed (exit ${exitCode}): ${redactHost(stderrText.trim(), host) || 'unknown error'}`,
      }
    }

    return matchRunningImage(stdoutText)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {kind: 'unavailable', summary: `Unable to check running version via SSH: ${message}`}
  } finally {
    cleanup()
  }
}

export async function checkRunningVersion(
  host: string,
  spawn: SpawnFn = defaultSpawn,
  access?: SshAccessDeps,
): Promise<CheckResult> {
  const container = await inspectRunningContainer(host, spawn, undefined, access)

  if (container.kind === 'running') {
    return {title: 'Running version', level: 'ok', summary: container.version}
  }

  if (container.kind === 'none') {
    return {title: 'Running version', level: 'warning', summary: 'No running eceasy/cli-proxy-api container found.'}
  }

  return {title: 'Running version', level: 'warning', summary: container.summary}
}

const DEFAULT_PROVIDER_MODEL = 'claude-sonnet-4-6'

export interface ProviderAuthOptions {
  model?: string
  verbose?: boolean
}

export type ProviderAuthState = 'healthy' | 'dead' | 'unknown'

export type ProviderAuthReason =
  'ok' | 'auth-401' | 'auth-unavailable-503' | 'provider-missing' | 'unrelated-http' | 'timeout' | 'network'

export interface ProviderAuthClassification {
  state: ProviderAuthState
  reason: ProviderAuthReason
}

interface ProviderAuthProbeResult {
  classification: ProviderAuthClassification
  human: CheckResult
}

async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

const PROVIDER_MISSING_MESSAGE = /unknown provider for model/i

/**
 * A 400 means the provider is not registered when the body carries `error.code === 'model_not_found'`
 * or the "unknown provider for model" message. Non-JSON bodies fall back to the message regex on raw text.
 */
function isProviderMissingBody(bodyText: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return PROVIDER_MISSING_MESSAGE.test(bodyText)
  }
  if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
    const {error} = parsed
    if (typeof error === 'object' && error !== null) {
      if ('code' in error && error.code === 'model_not_found') return true
      if ('message' in error && typeof error.message === 'string') return PROVIDER_MISSING_MESSAGE.test(error.message)
    }
  }
  return PROVIDER_MISSING_MESSAGE.test(bodyText)
}

/**
 * Probe the upstream provider auth by sending a minimal chat completion request.
 * Returns a CheckResult — never throws.
 *
 * - 200 → ok
 * - 401 OR (503 with auth-unavailable body markers) → error with remediation hint
 * - 400 with model_not_found / "unknown provider for model" (provider not registered) → error with remediation hint
 * - other non-2xx → warning (don't fail status on unrelated upstream issues)
 * - fetch throw (timeout/network) → warning (flaky probe should not fail status)
 *
 * The apiKey is NEVER included in summary or details output.
 */
async function runProviderAuthProbe(
  baseUrl: string,
  apiKey: string,
  options?: ProviderAuthOptions,
): Promise<ProviderAuthProbeResult> {
  const model = options?.model ?? DEFAULT_PROVIDER_MODEL
  const verbose = options?.verbose === true
  const endpoint = `${baseUrl}/v1/chat/completions`

  try {
    const response = await fetchWithKey(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [{role: 'user', content: 'ping'}],
        max_tokens: 1,
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })

    const details: string[] = []
    if (verbose) {
      details.push(`URL: ${endpoint}`)
      details.push(`Model: ${model}`)
      details.push(`Status: ${response.status}`)
    }

    if (response.ok) {
      return {
        classification: {state: 'healthy', reason: 'ok'},
        human: {
          title: 'Upstream provider auth (anthropic)',
          level: 'ok',
          summary: `anthropic route OK (${model})`,
          details: details.length > 0 ? details : undefined,
        },
      }
    }

    // 401 is always an auth failure
    if (response.status === 401) {
      return {
        classification: {state: 'dead', reason: 'auth-401'},
        human: {
          title: 'Upstream provider auth (anthropic)',
          level: 'error',
          summary: `Anthropic upstream auth unavailable (${response.status}) — run: cliproxy login claude`,
          details: details.length > 0 ? details : undefined,
        },
      }
    }

    // The body is read at most once: only 400 and 503 consult it, and each is a distinct status.
    // 400 model_not_found: the proxy has no provider registered for the model (e.g. credential lost)
    if (response.status === 400) {
      const bodyText = await readBodyText(response)

      if (isProviderMissingBody(bodyText)) {
        return {
          classification: {state: 'dead', reason: 'provider-missing'},
          human: {
            title: 'Upstream provider auth (anthropic)',
            level: 'error',
            summary: `Anthropic provider not registered for ${model} (HTTP ${response.status}) — check /v1/models; run: cliproxy login claude`,
            details: details.length > 0 ? details : undefined,
          },
        }
      }
    }

    // 503 may be auth_unavailable — check body for known markers
    if (response.status === 503) {
      const bodyText = await readBodyText(response)

      const isAuthUnavailable = /auth_unavailable|no auth available|providers=claude/i.test(bodyText)

      if (isAuthUnavailable) {
        return {
          classification: {state: 'dead', reason: 'auth-unavailable-503'},
          human: {
            title: 'Upstream provider auth (anthropic)',
            level: 'error',
            summary: `Anthropic upstream auth unavailable (${response.status}) — run: cliproxy login claude`,
            details: details.length > 0 ? details : undefined,
          },
        }
      }
    }

    // Any other non-2xx: warning (don't fail status on unrelated upstream issues)
    return {
      classification: {state: 'unknown', reason: 'unrelated-http'},
      human: {
        title: 'Upstream provider auth (anthropic)',
        level: 'warning',
        summary: `Anthropic probe returned HTTP ${response.status}`,
        details: details.length > 0 ? details : undefined,
      },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const errorName = error instanceof Error ? error.name : ''
    const isTimeout = /timeout|timed out|aborted/i.test(`${errorName} ${message}`)
    return {
      classification: {state: 'unknown', reason: isTimeout ? 'timeout' : 'network'},
      human: {
        title: 'Upstream provider auth (anthropic)',
        level: 'warning',
        summary: `Anthropic probe failed: ${message}`,
        details: verbose ? [`URL: ${endpoint}`, `Model: ${model}`] : undefined,
      },
    }
  }
}

export async function checkProviderAuthState(
  baseUrl: string,
  apiKey: string,
  options?: ProviderAuthOptions,
): Promise<ProviderAuthClassification> {
  const probe = await runProviderAuthProbe(baseUrl, apiKey, options)
  return probe.classification
}

export async function checkProviderAuth(
  baseUrl: string,
  apiKey: string,
  options?: ProviderAuthOptions,
): Promise<CheckResult> {
  const probe = await runProviderAuthProbe(baseUrl, apiKey, options)
  return probe.human
}

// ---------------------------------------------------------------------------------------------------------------------
// OpenCode Go route probe. A separate surface from the Claude probe above: its own reason union, its own state map in
// status/monitor-state.ts, and a human check that never reports Claude wording.
// ---------------------------------------------------------------------------------------------------------------------

const GO_OWNER = 'opencode-go'
const GO_MODEL_PREFIX = `${GO_OWNER}/`
const GO_SESSION_HEADER = 'x-opencode-session'
const GO_AUTH_UNAVAILABLE_MARKER = /auth_unavailable|no auth available/i
const GO_MISSING_SESSION_MARKER = /MissingSessionID/i
const GO_RUNBOOK = 'docs/runbooks/cliproxy-opencode-go.md'

export type GoRouteReason =
  | 'ok'
  | 'billing-not-go'
  | 'billing-fallback'
  | 'provider-missing'
  | 'privacy-noncompliant'
  | 'quota-or-billing'
  | 'auth-401'
  | 'auth-unavailable-503'
  | 'session-header-dropped'
  | 'unrelated-http'
  | 'timeout'
  | 'network'

export interface GoRouteClassification {
  state: ProviderAuthState
  reason: GoRouteReason
}

export interface GoRouteOptions {
  verbose?: boolean
  /**
   * Parsed privacy snapshot. Defaults to the committed one; tests inject their own. With `fetchCurrentSnapshot` set
   * this is the fallback copy, used only when the current snapshot cannot be read.
   */
  snapshot?: ParsedSnapshot
  /** Tracked settings. Defaults to the committed ones; tests inject their own. */
  settings?: OpenCodeGoSettings
  /** The clock used for agreement expiry. Defaults to now. */
  now?: Date
  /**
   * Reads the current snapshot from `main`. When set, the check judges against it and falls back to `snapshot`
   * when the read fails, saying so. Only `cliproxy status` sets it. The monitor never does: it runs from source on
   * `main` and must not gain a network dependency.
   */
  fetchCurrentSnapshot?: () => Promise<GoSnapshotFetch>
  /**
   * Reads the current settings from `main`. When set, the check uses them and falls back to `settings` when the read
   * fails, saying so. It runs first; `fetchCurrentSnapshot` runs later, after the model list. Only `cliproxy status` sets it; the monitor
   * never does, for the same reason as the snapshot.
   */
  fetchCurrentSettings?: () => Promise<GoSettingsFetch>
}

interface GoRouteProbeResult {
  classification: GoRouteClassification
  human: CheckResult
  /** The bounded `billing_source` token of a 2xx probe response; absent when none was observed. */
  billingSource?: string
}

/** A Go probe's classification and, on a 2xx that named one, the bounded `billing_source` token. */
export interface GoRouteObservation {
  classification: GoRouteClassification
  billingSource?: string
}

const modelListSchema = z.object({
  data: z.array(z.object({id: z.string().optional(), owned_by: z.string().optional()})),
})

/** Bare ids of every model the proxy lists as `owned_by: opencode-go` (each is listed bare and prefixed). */
function listedGoIds(payload: unknown): string[] | null {
  const parsed = modelListSchema.safeParse(payload)
  if (!parsed.success) return null
  const ids = new Set<string>()
  for (const entry of parsed.data.data) {
    if (entry.owned_by !== GO_OWNER || entry.id === undefined) continue
    ids.add(entry.id.startsWith(GO_MODEL_PREFIX) ? entry.id.slice(GO_MODEL_PREFIX.length) : entry.id)
  }
  return [...ids].toSorted()
}

function isMissingSessionBody(bodyText: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return GO_MISSING_SESSION_MARKER.test(bodyText)
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const candidates: unknown[] = [parsed, 'error' in parsed ? parsed.error : undefined]
    for (const candidate of candidates) {
      if (
        typeof candidate === 'object' &&
        candidate !== null &&
        'type' in candidate &&
        candidate.type === 'MissingSessionID'
      )
        return true
    }
  }
  return GO_MISSING_SESSION_MARKER.test(bodyText)
}

const GO_BILLING_TOKEN = /^[\w.-]{1,32}$/

/** The value as a printable token, or `other` when it is not one. Raw body text is never printed. */
function boundBillingToken(value: string): string {
  return GO_BILLING_TOKEN.test(value) ? value : 'other'
}

/** `usage.opencode.billing_source` of a 2xx body, or null when it is absent, empty, not a string or the body is not JSON. */
function billingSourceOf(bodyText: string): string | null {
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (typeof parsed !== 'object' || parsed === null || !('usage' in parsed)) return null
    const {usage} = parsed
    if (typeof usage !== 'object' || usage === null || !('opencode' in usage)) return null
    const {opencode} = usage
    if (typeof opencode !== 'object' || opencode === null || !('billing_source' in opencode)) return null
    return typeof opencode.billing_source === 'string' && opencode.billing_source !== ''
      ? opencode.billing_source
      : null
  } catch {
    return null
  }
}

function goResult(
  state: ProviderAuthState,
  reason: GoRouteReason,
  level: CheckLevel,
  summary: string,
  details: string[] | undefined,
  billingSource?: string,
): GoRouteProbeResult {
  return {
    classification: {state, reason},
    human: {
      title: 'OpenCode Go route',
      level,
      summary,
      details: details !== undefined && details.length > 0 ? details : undefined,
    },
    ...(billingSource === undefined ? {} : {billingSource}),
  }
}

/** Which privacy policy the eligibility check used. `pinned`: the injected or committed copy, nothing fetched. */
type PrivacyPolicyUse =
  | {kind: 'pinned'}
  | {kind: 'current'; commit: string}
  | {kind: 'bundled'; commit: string; failure: GoSnapshotFailureReason; unverified: Exclusion[]}

const shortCommit = (commit: string): string => commit.slice(0, 7)

/**
 * Under the bundled fallback, the reasons a possibly stale copy can still prove. A restriction on a model's terms
 * (trains on data, not zero retention, region-gated) holds in any copy we hold: a later snapshot could only relax
 * one if upstream changed its terms, which is rare, and wrongly keeping the error is the safe direction. Everything
 * else is something the bundle may simply not know yet: a model it has no entry for (the bundle is older than the
 * proxy's config), an entry it could not validate, or an agreement date that has since been renewed. Those warn.
 */
function isFirmRestriction(reason: ExclusionReason): boolean {
  return reason === 'trains-on-data' || reason === 'not-zero-retention' || reason === 'region-gated'
}

function describeUnverified(unverified: readonly Exclusion[]): string {
  return unverified.map(({id, reason}) => `${id} (${reason})`).join(', ')
}

/** Add the policy provenance to a finished Go result. The fallback is never a silent OK: it turns `ok` into a warning. */
function annotatePolicy(result: GoRouteProbeResult, use: PrivacyPolicyUse): GoRouteProbeResult {
  if (use.kind === 'pinned') return result
  const {human} = result
  const details = [...(human.details ?? [])]

  if (use.kind === 'current') {
    details.push(`Privacy snapshot: ${shortCommit(use.commit)} (from main)`)
    return {...result, human: {...human, details}}
  }

  details.push(`Privacy snapshot: bundled ${shortCommit(use.commit)} used (fetch failed: ${use.failure})`)
  if (human.level === 'error') {
    if (use.unverified.length > 0) details.push(`Cannot vouch for: ${describeUnverified(use.unverified)}`)
    return {...result, human: {...human, details}}
  }

  const unvouched = use.unverified.length > 0 ? `; cannot vouch for: ${describeUnverified(use.unverified)}` : ''
  const summary = `${human.summary} — current privacy policy not checked: bundled snapshot ${shortCommit(use.commit)} used${unvouched}`
  return {...result, human: {...human, level: human.level === 'ok' ? 'warning' : human.level, summary, details}}
}

/** The preferred probe model when it is exposed; otherwise the first exposed id (the list is sorted). */
function chooseGoProbeModel(exposed: readonly string[], preferred: string | undefined): string | undefined {
  if (preferred !== undefined && exposed.includes(preferred)) return preferred
  return exposed[0]
}

/**
 * Probe the OpenCode Go route through the proxy: list `/v1/models`, check what is exposed against today's
 * eligibility, then send one `max_tokens: 1` request with a fresh session id. Never throws on network or HTTP
 * trouble; a snapshot that does not parse is a repo defect and does throw.
 *
 * Drift needs no call to opencode.ai: every exposed id counts as live, so an exposed model that the snapshot
 * does not list, or lists as ineligible, is `privacy-noncompliant`.
 *
 * Neither the key, the session id, usage nor cost appears in the result.
 */
async function runGoRouteProbe(baseUrl: string, apiKey: string, options?: GoRouteOptions): Promise<GoRouteProbeResult> {
  const policy: {use: PrivacyPolicyUse} = {use: {kind: 'pinned'}}
  const result = await probeGoRoutePolicy(baseUrl, apiKey, options, policy)
  return annotatePolicy(result, policy.use)
}

/** The probe itself. Records in `policy` which privacy policy it judged against, once it has reached that step. */
async function probeGoRoutePolicy(
  baseUrl: string,
  apiKey: string,
  options: GoRouteOptions | undefined,
  policy: {use: PrivacyPolicyUse},
): Promise<GoRouteProbeResult> {
  const verbose = options?.verbose === true
  const bundled = options?.snapshot ?? parseSnapshot(privacySnapshotJson)
  const settings = options?.settings ?? parseSettings(openCodeGoSettingsJson)
  const today = (options?.now ?? new Date()).toISOString().slice(0, 10)
  const modelsEndpoint = `${baseUrl}/v1/models`
  const endpoint = `${baseUrl}/v1/chat/completions`
  const details: string[] = verbose ? [`URL: ${modelsEndpoint}`] : []

  try {
    const listResponse = await fetchWithKey(modelsEndpoint, {
      headers: {authorization: `Bearer ${apiKey}`},
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    if (verbose) details.push(`Models status: ${listResponse.status}`)

    if (listResponse.status === 401) {
      return goResult('dead', 'auth-401', 'error', 'OpenCode Go route unavailable: proxy key rejected (401)', details)
    }
    if (!listResponse.ok) {
      return goResult(
        'unknown',
        'unrelated-http',
        'warning',
        `Go model list returned HTTP ${listResponse.status}`,
        details,
      )
    }

    const exposed = listedGoIds(await parseJsonResponse(listResponse))
    if (exposed === null) {
      return goResult('unknown', 'unrelated-http', 'warning', 'Go model list was not a recognizable response', details)
    }
    if (exposed.length === 0) {
      return goResult(
        'dead',
        'provider-missing',
        'error',
        `No ${GO_OWNER} models are listed in /v1/models — see ${GO_RUNBOOK}`,
        details,
      )
    }

    let snapshot = bundled
    if (options?.fetchCurrentSnapshot !== undefined) {
      const current = await options.fetchCurrentSnapshot()
      if (current.ok) {
        snapshot = current.snapshot
        policy.use = {kind: 'current', commit: current.snapshot.source.commit}
      } else {
        policy.use = {kind: 'bundled', commit: bundled.source.commit, failure: current.reason, unverified: []}
      }
    }

    const {eligible, excluded} = computeEligibility(snapshot, exposed, today)
    // Under the fallback only firm restrictions are violations; the rest cannot be judged from a possibly stale copy.
    const unverified =
      policy.use.kind === 'bundled'
        ? excluded.filter(item => exposed.includes(item.id) && !isFirmRestriction(item.reason))
        : []
    if (policy.use.kind === 'bundled') policy.use.unverified = unverified
    const nonCompliant = exposed.filter(id => !eligible.includes(id) && !unverified.some(item => item.id === id))
    if (nonCompliant.length > 0) {
      const bundledNote =
        policy.use.kind === 'bundled'
          ? ` (bundled snapshot ${shortCommit(policy.use.commit)}; current policy not checked)`
          : ''
      return goResult(
        'dead',
        'privacy-noncompliant',
        'error',
        `Exposed model(s) not eligible under the privacy snapshot: ${nonCompliant.join(', ')} — disable the entry, see ${GO_RUNBOOK}${bundledNote}`,
        details,
      )
    }

    // Only a model the policy in use clears receives the probe request.
    const model = chooseGoProbeModel(
      exposed.filter(id => eligible.includes(id)),
      settings.defaultProbeModel,
    )
    if (model === undefined) {
      if (unverified.length > 0) {
        // Status-only path (the monitor never fetches): the classification is a placeholder for the human line.
        return goResult('unknown', 'unrelated-http', 'warning', 'OpenCode Go route not probed', details)
      }
      return goResult('dead', 'provider-missing', 'error', 'No eligible Go model is listed', details)
    }
    if (verbose) details.push(`Model: ${model}`)

    const response = await fetchWithKey(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        [GO_SESSION_HEADER]: `infra-monitor-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({model, messages: [{role: 'user', content: 'ping'}], max_tokens: 1}),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    if (verbose) details.push(`Status: ${response.status}`)

    if (response.ok) {
      const billing = billingSourceOf(await readBodyText(response))
      if (billing === 'go') {
        return goResult('healthy', 'ok', 'ok', `opencode-go route OK (${model})`, details, 'go')
      }
      if (billing !== null) {
        // The Go usage window ran out and the account fell back to credits: the route works, billed differently.
        const token = boundBillingToken(billing)
        return goResult(
          'unknown',
          'billing-fallback',
          'warning',
          `Go request for ${model} was billed to "${token}", not "go" (Go usage window exhausted or credits fallback); route works — check OpenCode Console usage, see ${GO_RUNBOOK}`,
          details,
          token,
        )
      }
      return goResult(
        'dead',
        'billing-not-go',
        'error',
        `Go request for ${model} was not billed to the Go plan — check the OpenCode Console, see ${GO_RUNBOOK}`,
        details,
      )
    }

    if (response.status === 401) {
      return goResult('dead', 'auth-401', 'error', 'OpenCode Go route unavailable: proxy key rejected (401)', details)
    }
    if (response.status === 429 || response.status === 402) {
      return goResult(
        'dead',
        'quota-or-billing',
        'error',
        `OpenCode Go plan limit or balance exhausted (HTTP ${response.status})`,
        details,
      )
    }

    // The body is read at most once: only 400 and 503 consult it, and each is a distinct status.
    if (response.status === 400) {
      const bodyText = await readBodyText(response)
      if (isMissingSessionBody(bodyText)) {
        // The probe always sends the session header, so Go never saw it: the proxy dropped it.
        return goResult(
          'dead',
          'session-header-dropped',
          'error',
          `The proxy stopped forwarding the ${GO_SESSION_HEADER} header (HTTP 400 MissingSessionID) — see ${GO_RUNBOOK}`,
          details,
        )
      }
      if (isProviderMissingBody(bodyText)) {
        return goResult(
          'dead',
          'provider-missing',
          'error',
          `OpenCode Go provider not registered for ${model} (HTTP 400) — check /v1/models, see ${GO_RUNBOOK}`,
          details,
        )
      }
    }

    if (response.status === 503 && GO_AUTH_UNAVAILABLE_MARKER.test(await readBodyText(response))) {
      return goResult('dead', 'auth-unavailable-503', 'error', 'OpenCode Go upstream auth unavailable (503)', details)
    }

    return goResult('unknown', 'unrelated-http', 'warning', `Go probe returned HTTP ${response.status}`, details)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const errorName = error instanceof Error ? error.name : ''
    const isTimeout = /timeout|timed out|aborted/i.test(`${errorName} ${message}`)
    // A redirect was not followed (a request that carries a key never is): say which status it was.
    const redirected = /answered HTTP (3\d\d), a redirect/.exec(message)
    return goResult(
      'unknown',
      isTimeout ? 'timeout' : 'network',
      'warning',
      redirected === null
        ? `Go probe failed: ${isTimeout ? 'timed out' : 'network error'}`
        : `Go probe answered HTTP ${redirected[1]}, a redirect, and it was not followed`,
      verbose ? [`URL: ${modelsEndpoint}`] : undefined,
    )
  }
}

export async function checkGoRouteState(
  baseUrl: string,
  apiKey: string,
  options?: GoRouteOptions,
): Promise<GoRouteClassification> {
  const probe = await runGoRouteProbe(baseUrl, apiKey, options)
  return probe.classification
}

/** {@link checkGoRouteState} plus the bounded `billing_source` token a 2xx probe response named, if any. */
export async function probeGoRoute(
  baseUrl: string,
  apiKey: string,
  options?: GoRouteOptions,
): Promise<GoRouteObservation> {
  const {classification, billingSource} = await runGoRouteProbe(baseUrl, apiKey, options)
  return billingSource === undefined ? {classification} : {classification, billingSource}
}

/** The tracked settings: the injected ones, or the committed `settings.json`. Throws if they do not parse. */
export function resolveGoSettings(settings?: OpenCodeGoSettings): OpenCodeGoSettings {
  return settings ?? parseSettings(openCodeGoSettingsJson)
}

/** Which settings the Go check used. `pinned`: the injected or committed copy, nothing fetched. */
type GoSettingsUse = {kind: 'pinned'} | {kind: 'current'} | {kind: 'bundled'; failure: GoSettingsFailureReason}

const settingsLine = (use: Exclude<GoSettingsUse, {kind: 'pinned'}>): string =>
  use.kind === 'current' ? 'Go settings: from main' : `Go settings: bundled (${use.failure})`

/**
 * The human Go route check. When the tracked settings turn the route off it is off on purpose: no request is
 * made and the line is informational (`ok`), so it can never affect the exit code.
 *
 * With `fetchCurrentSettings` the settings come from `main`, read before anything else, so a published CLI
 * follows an emergency disable or a re-enable merged there. A failed read uses the bundled settings and says so.
 */
export async function checkGoRoute(baseUrl: string, apiKey: string, options?: GoRouteOptions): Promise<CheckResult> {
  const bundled = resolveGoSettings(options?.settings)
  if (options?.fetchCurrentSettings === undefined) {
    if (!bundled.enabled) {
      return {title: 'OpenCode Go route', level: 'ok', summary: 'disabled by tracked settings — not probed'}
    }
    return (await runGoRouteProbe(baseUrl, apiKey, options)).human
  }

  // Settings first: a route that is off on main makes no other request. The snapshot reader stays lazy, so it starts
  // after the probe has listed the live models and the snapshot is never older than that list.
  const read = await options.fetchCurrentSettings()
  const use: Exclude<GoSettingsUse, {kind: 'pinned'}> = read.ok
    ? {kind: 'current'}
    : {kind: 'bundled', failure: read.reason}
  const settings = read.ok ? read.settings : bundled

  if (!settings.enabled) {
    return {
      title: 'OpenCode Go route',
      level: 'ok',
      summary: `disabled by tracked settings${use.kind === 'current' ? ' (from main)' : ''} — not probed`,
      details: [settingsLine(use)],
    }
  }

  const probe = await runGoRouteProbe(baseUrl, apiKey, {...options, settings})
  return {...probe.human, details: [...(probe.human.details ?? []), settingsLine(use)]}
}

/** `unknown`: the status tier has no management key, so the checks did not run. They run in full in the operator tier. */
export type ManagementAccess = 'ok' | 'unknown' | 'denied' | 'rate-limited' | 'unavailable'

const MANAGEMENT_UNKNOWN_REMEDIATION =
  'The management checks need the CLIProxyAPI management key, which only the operator tier holds. Run `infra cliproxy status` as the operator.'

interface ManagementAuthFailure {
  access: Exclude<ManagementAccess, 'ok' | 'unknown'>
  result: CheckResult
}

/**
 * Probe the management API with a cheap auth check before issuing parallel calls.
 * Returns null on success, or the failure with its `managementAccess` class: 401/403 `denied`, 429
 * `rate-limited`, anything else (5xx, other statuses, network errors) `unavailable`.
 * Never throws.
 */
async function probeManagementAuth(baseUrl: string, key: string): Promise<ManagementAuthFailure | null> {
  const endpoint = `${baseUrl}/v0/management/config`

  try {
    const response = await fetchWithKey(endpoint, {
      headers: managementHeaders(key),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })

    if (response.ok) {
      return null
    }

    if (response.status === 403) {
      // Could be an IP ban — inspect body for ban-ish markers
      const payload = await parseJsonResponse(response)
      const isBanBody =
        payload !== null &&
        typeof payload === 'object' &&
        Object.values(payload as Record<string, unknown>).some(
          v => typeof v === 'string' && /\b(?:ip[- ]?)?bann?ed\b/i.test(v),
        )

      if (isBanBody) {
        return {
          access: 'denied',
          result: {
            title: 'Management access',
            level: 'error',
            summary: 'IP banned — stop retrying for ~30 min. Management checks skipped.',
          },
        }
      }

      return {
        access: 'denied',
        result: {
          title: 'Management access',
          level: 'error',
          summary: 'Management API returned HTTP 403. Management checks skipped.',
        },
      }
    }

    if (response.status === 401) {
      return {
        access: 'denied',
        result: {
          title: 'Management access',
          level: 'error',
          summary: 'Management API returned HTTP 401 (invalid key). Management checks skipped.',
        },
      }
    }

    return {
      access: response.status === 429 ? 'rate-limited' : 'unavailable',
      result: {
        title: 'Management access',
        level: 'warning',
        summary: `Management auth probe returned HTTP ${response.status}. Management checks skipped.`,
      },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      access: 'unavailable',
      result: {
        title: 'Management access',
        level: 'error',
        summary: `Management auth probe failed: ${message}`,
      },
    }
  }
}

type ManagementChecks =
  | {kind: 'no-key'}
  | {kind: 'auth-failure'; result: CheckResult; access: ManagementAuthFailure['access']}
  | {kind: 'checks'; usage: CheckResult; version: CheckResult}

/**
 * Run management checks with single probe + parallel data fetches.
 * Returns a discriminated union so callers handle no-key, auth-failure, and success distinctly.
 */
async function runManagementChecks(baseUrl: string, key: string | undefined): Promise<ManagementChecks> {
  if (!key) {
    return {kind: 'no-key'}
  }

  const authFailure = await probeManagementAuth(baseUrl, key)
  if (authFailure !== null) {
    return {kind: 'auth-failure', result: authFailure.result, access: authFailure.access}
  }

  const [usage, version] = await Promise.all([checkUsageStats(baseUrl, key), checkVersion(baseUrl, key)])
  return {kind: 'checks', usage, version}
}

function printCheckResult(result: CheckResult, ctx: ActionCtx): void {
  ctx.console.log(`[${levelLabel(result.level)}] ${result.title}`)
  ctx.console.log(`  ${result.summary}`)

  if (result.details && result.details.length > 0) {
    for (const detail of result.details) {
      ctx.console.log(`  - ${detail}`)
    }
  }
}

const RUNNING_VERSION_NOT_CHECKED_SUMMARY = 'Not checked for explicit URL override.'

function getRunningVersionNotChecked(host: string): CheckResult {
  try {
    validateCliproxyHost(host)
    return {title: 'Running version', level: 'warning', summary: RUNNING_VERSION_NOT_CHECKED_SUMMARY}
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {title: 'Running version', level: 'warning', summary: `Unable to validate running-version host: ${message}`}
  }
}

/** Read the recent-window counts back out of a `checkUsageStats` summary (`recent: N` / `recent: N, errors: M`). */
function parseUsageCounts(result: CheckResult): {recent: number; errors: number} | null {
  const recentMatch = /recent:\s*(\d+)/.exec(result.summary)
  if (!recentMatch) {
    return null
  }
  const errorMatch = /errors:\s*(\d+)/.exec(result.summary)
  return {recent: Number(recentMatch[1]), errors: errorMatch ? Number(errorMatch[1]) : 0}
}

export function formatUsageSummaryLine(result: CheckResult): string | null {
  const counts = parseUsageCounts(result)
  if (counts === null) {
    return null
  }
  return `Recent requests: ${counts.recent}${counts.errors > 0 ? `, ${counts.errors} errors` : ''}`
}

/**
 * Unified-status collector. Reachability comes from the shared public probe, so this supplies the SSH
 * container observation plus facts: the running and latest versions and recent usage (null when the
 * management API could not say; `managementAccess` says why).
 */
export async function getCliproxyStatusSummary(
  baseUrl: string,
  key: string,
  spawn: SpawnFn = defaultSpawn,
  signal?: AbortSignal,
  access?: SshAccessDeps,
): Promise<AppCollection> {
  const normalizedBaseUrl = stripTrailingSlash(baseUrl)
  const host = new URL(normalizedBaseUrl).hostname
  const [mgmt, running] = await Promise.all([
    runManagementChecks(normalizedBaseUrl, key || undefined),
    inspectRunningContainer(host, spawn, signal, access),
  ])

  const spec = declaredObservation('cliproxy', 'container-running')
  let container
  if (running.kind === 'running') {
    container = observe(spec, 'pass')
  } else if (running.kind === 'none') {
    container = observe(spec, 'fail', {detail: {reason: 'not-running'}})
  } else {
    container = observe(spec, 'unknown', {detail: {reason: running.reason ?? 'ssh-failed'}})
  }

  let managementAccess: ManagementAccess = 'ok'
  let latestVersion: string | null = null
  let usage: JsonValue = null
  if (mgmt.kind === 'no-key') {
    // No key means no operator tier: only an operator session can read the management key. The checks are unknown.
    managementAccess = 'unknown'
  } else if (mgmt.kind === 'auth-failure') {
    managementAccess = mgmt.access
  } else {
    latestVersion = mgmt.version.level === 'ok' ? mgmt.version.summary : null
    usage = parseUsageCounts(mgmt.usage)
  }

  return {
    observations: [container],
    facts: {
      runningVersion: running.kind === 'running' ? running.version : null,
      latestVersion,
      usage,
      managementAccess,
      ...(managementAccess === 'unknown' ? {managementRemediation: MANAGEMENT_UNKNOWN_REMEDIATION} : {}),
      ...(running.kind === 'unavailable' && running.reason !== undefined
        ? {statusAccess: {reason: running.reason, remediation: running.summary}}
        : {}),
    },
  }
}

export interface StatusOptions {
  url?: string
  key?: string
  /** Downstream API key (bearer) for the upstream provider-auth probe. Maps from --api-key CLI flag. */
  apiKey?: string
  verbose?: boolean
}

export async function cliproxyStatusAction(
  options: StatusOptions,
  ctx: ActionCtx,
  spawn: SpawnFn = defaultSpawn,
  goSettings?: OpenCodeGoSettings,
  goSnapshot?: ParsedSnapshot,
  access?: SshAccessDeps,
  inputs: DailyInputDeps = {},
): Promise<void> {
  let errorCount = 0
  try {
    const verbose = options.verbose === true
    const baseUrl = stripTrailingSlash(options.url ?? process.env.CLIPROXY_URL ?? DEFAULT_CLIPROXY_URL)

    // Trusted URL, trailing-slash-normalized. A key held in the store follows ONLY to the canonical origin, so neither an
    // attacker-controlled --url nor a CLIPROXY_URL in the shell can receive it. Under GitHub Actions and inside MCP the
    // environment is the source and its CLIPROXY_URL is trusted, as before.
    const storeSource = usesStore(inputs)
    const trustedUrl = stripTrailingSlash(
      storeSource ? CANONICAL_CLIPROXY_URL : (process.env.CLIPROXY_URL ?? DEFAULT_CLIPROXY_URL),
    )
    const urlIsExplicitlyOverridden = baseUrl !== trustedUrl && (storeSource || options.url !== undefined)

    // An explicit --key is always honored (operator knows what they're doing).
    // An ambient env key is only forwarded when the resolved baseUrl is trusted.
    // The keys come from the store (CI: the injected environment). A store that cannot answer does not stop the status:
    // the checks that need no key still run and the skipped ones say why.
    const storeNotes: string[] = []
    const fromStore = async (name: string): Promise<string | undefined> => {
      if (urlIsExplicitlyOverridden) return undefined
      try {
        return await dailyInput({name, inputs: 'daily:cliproxy', command: 'cliproxy status'}, inputs)
      } catch (error) {
        const note = error instanceof Error ? error.message : String(error)
        if (!storeNotes.includes(note)) storeNotes.push(note)
        return undefined
      }
    }
    const managementKey = options.key ?? (await fromStore('CLIPROXY_MANAGEMENT_KEY'))

    // Provider (downstream) API key for the upstream provider-auth probe.
    // Same trusted-URL guard: the stored CLIPROXY_API_KEY only follows to the trusted URL.
    const providerKey = options.apiKey ?? (await fromStore('CLIPROXY_API_KEY'))

    ctx.console.log('CLIProxyAPI status')
    ctx.console.log('')

    const host = new URL(baseUrl).hostname
    const runningCheck = urlIsExplicitlyOverridden
      ? Promise.resolve(getRunningVersionNotChecked(host))
      : checkRunningVersion(host, spawn, access)
    const [httpResult, runningResult] = await Promise.all([
      checkHttpReachability(`${baseUrl}/healthz`, verbose),
      runningCheck,
    ])
    const results: CheckResult[] = [httpResult, runningResult]

    let capturedUsageResult: CheckResult | undefined

    const mgmt = await runManagementChecks(baseUrl, managementKey)

    if (mgmt.kind === 'no-key') {
      results.push({
        title: 'Management checks',
        level: 'warning',
        summary:
          storeNotes.length > 0
            ? `CLIPROXY_MANAGEMENT_KEY could not be read: ${storeNotes.join(' ')} Skipping usage stats and version checks. Provide --key to use one directly.`
            : 'CLIPROXY_MANAGEMENT_KEY is not in the store. Skipping usage stats and version checks. Provide --key, or run `infra vault inputs set CLIPROXY_MANAGEMENT_KEY`.',
      })
    } else if (mgmt.kind === 'auth-failure') {
      results.push(mgmt.result)
    } else {
      capturedUsageResult = mgmt.usage
      results.push(mgmt.usage, mgmt.version)
    }

    // Upstream provider-auth probe — only when a downstream API key is available.
    if (providerKey) {
      results.push(await checkProviderAuth(baseUrl, providerKey, {verbose}))
      results.push(
        await checkGoRoute(baseUrl, providerKey, {
          verbose,
          settings: goSettings,
          snapshot: goSnapshot,
          // Operator status judges against the current snapshot on main; the bundled copy is only the fallback.
          fetchCurrentSnapshot: () => fetchCurrentGoSnapshot(),
          // The settings follow main the same way: an emergency disable must not need a CLI release.
          fetchCurrentSettings: () => fetchCurrentGoSettings(),
        }),
      )
    } else {
      results.push({
        title: 'Upstream provider auth',
        level: 'warning',
        summary: 'CLIPROXY_API_KEY not set — skipping upstream provider probe.',
      })
    }

    for (const result of results) {
      printCheckResult(result, ctx)
      ctx.console.log('')
    }

    errorCount = results.filter(result => result.level === 'error').length
    const warningCount = results.filter(result => result.level === 'warning').length

    ctx.console.log(`Summary: ${results.length} checks, ${errorCount} errors, ${warningCount} warnings`)

    if (capturedUsageResult) {
      const usageLine = formatUsageSummaryLine(capturedUsageResult)
      if (usageLine) {
        ctx.console.log(usageLine)
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.console.error(message)
    ctx.process.exit(1)
    return
  }

  if (errorCount > 0) {
    ctx.process.exit(1)
  }
}

export function registerCliproxyStatus(cli: ReturnType<typeof goke>): void {
  cli
    .command('cliproxy status', 'Show operational health of CLIProxyAPI and its management endpoints.')
    .option(
      '--url [url]',
      z
        .string()
        .describe('Base URL for CLIProxyAPI health checks. Falls back to CLIPROXY_URL or https://cliproxy.fro.bot.'),
    )
    .option(
      '--key [key]',
      z.string().describe('Management API key. Falls back to CLIPROXY_MANAGEMENT_KEY when omitted.'),
    )
    .option(
      '--api-key [key]',
      z
        .string()
        .describe(
          'Downstream API key (bearer) for the upstream provider-auth probe. Falls back to CLIPROXY_API_KEY. Skipped when absent.',
        ),
    )
    .option('--verbose', 'Enable verbose output for all commands')
    .action((options, ctx) =>
      cliproxyStatusAction(options, ctx, undefined, undefined, undefined, undefined, {
        mcp: cli.matchedCommandName === 'mcp',
      }),
    )
}
