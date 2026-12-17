import type {SetupOptions} from './index'

import {fetchWithKey} from '@marcusrbrown/infra-shared/cliproxy/management'
import {z} from 'zod'

import {parseProviders, PROVIDER_DEFAULTS, type ProviderId} from './providers'

// Permissive schema: unknown fields preserved via passthrough().
// owned_by is optional — CLIProxyAPI v7 may omit it; provider is inferred from id instead.
const modelEntrySchema = z
  .object({
    id: z.string(),
    owned_by: z.string().optional(),
  })
  .passthrough()

const modelsResponseSchema = z
  .object({
    data: z.array(modelEntrySchema),
  })
  .passthrough()

export {MODEL_ID_RE} from './providers'

const OPENCODE_GO_OWNER = 'opencode-go'

const HTTP_TIMEOUT_MS = 10_000

type ModelEntry = z.infer<typeof modelEntrySchema>

// Known bare-id patterns per provider, used only when owned_by is absent
// (e.g. CLIProxyAPI v7 omits owned_by from /v1/models entries).
const PROVIDER_ID_PATTERNS: Record<string, RegExp> = {
  openai: /^(?:gpt-|o1-|o3-|codex)/i,
  anthropic: /^claude-/i,
}

/**
 * Decides whether a /v1/models entry belongs to a provider.
 * Prefers owned_by when present; falls back to id prefix / known bare-id
 * patterns when absent. Display/validation-only — never an auth or trust signal.
 */
function entryMatchesProvider(entry: ModelEntry, provider: string): boolean {
  if (entry.owned_by !== undefined && entry.owned_by.trim() !== '') {
    return entry.owned_by === provider
  }
  const id = entry.id ?? ''
  if (id.startsWith(`${provider}/`)) {
    return true
  }
  const pattern = PROVIDER_ID_PATTERNS[provider]
  return pattern === undefined ? false : pattern.test(id)
}

function stripGoPrefix(id: string): string {
  return id.startsWith(`${OPENCODE_GO_OWNER}/`) ? id.slice(OPENCODE_GO_OWNER.length + 1) : id
}

/** Local copy — avoids a circular import with setup.ts (validation → setup → validation). */
function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Throws when a provider-prefixed model id names a provider outside the selected set. */
export function assertModelMatchesProviders(model: string, providers: readonly ProviderId[]): void {
  const slashIndex = model.indexOf('/')
  const prefix = slashIndex === -1 ? model : model.slice(0, slashIndex)
  if (!providers.includes(prefix as ProviderId)) {
    throw new Error(
      `Model prefix ${prefix} does not match selected providers (${providers.join(', ')}). Valid prefixes: ${providers.join(', ')}/`,
    )
  }
}

/** `--profile none` skips the Systematic profile offer. Reserved: a profile of that name cannot be picked by flag. */
export const PROFILE_NONE = 'none'

/** The rule for a new key's name, shared by the interactive prompt and `--key-name`. Returns the problem, if any. */
export function keyNameProblem(value: string | undefined): string | undefined {
  return (value ?? '').trim().length > 0 ? undefined : 'Key name is required.'
}

/**
 * Checks the flags that were supplied, and the combinations of them, without requiring any to be present. Offline:
 * `--dry-run` runs exactly this, so a preview refuses what the real run would.
 *
 * `--key-name`, `--profile` and `--yes` are checked here for usage only; whether a named profile exists is checked
 * next, by the caller, because it reads the operator's config. `--providers` and `--model` are checked in both modes,
 * so a bad value fails the same way on a TTY.
 */
export function validateSuppliedFlags(options: SetupOptions, isInteractive: boolean): void {
  if (options.keyName !== undefined) {
    if (options.key) {
      throw new Error(
        '--key-name names a new key and cannot be combined with --key, which reuses an existing key. Pass one or the other.',
      )
    }
    const problem = keyNameProblem(options.keyName)
    if (problem !== undefined) {
      throw new Error(problem)
    }
    if (!isInteractive) {
      throw new Error(
        '--key-name is interactive-only: a run without a terminal cannot create a key. Pass --key with an existing CLIProxyAPI key value instead.',
      )
    }
  }

  if (options.profile !== undefined) {
    const profile = options.profile.trim()
    if (profile === '') {
      throw new Error(
        `--profile must not be empty. Pass a profile name from your Systematic config, or ${PROFILE_NONE} to skip the profile.`,
      )
    }
    if (profile !== PROFILE_NONE) {
      if (!isInteractive) {
        throw new Error(
          `--profile ${profile} needs an interactive terminal. Publish a profile without one with: infra agent plugin systematic --repo OWNER/REPO --profile ${profile}`,
        )
      }
      if (options.harness !== undefined && options.harness !== 'opencode') {
        throw new Error(
          `--profile ${profile} applies only to the opencode harness, and --harness is ${options.harness}. Drop --profile or pass --profile ${PROFILE_NONE}.`,
        )
      }
    }
  }

  // Validate providers/model first (independent of key/repo/harness)
  if (options.providers) {
    const providers = parseProviders(options.providers)

    if (!isInteractive && providers.length > 1 && !options.model) {
      throw new Error('Pass --model <provider/model-id> when selecting multiple providers.')
    }

    if (options.model) {
      assertModelMatchesProviders(options.model, providers)
    }
  }
}

/**
 * Validates the flags before any network or GitHub call: the supplied ones (`validateSuppliedFlags`), then, without a
 * terminal, the required ones. Interactive runs prompt for whatever is missing; non-interactive runs have nobody to
 * ask, so every required flag must be present.
 */
export function validateSetupOptions(options: SetupOptions, isInteractive: boolean): void {
  validateSuppliedFlags(options, isInteractive)

  if (isInteractive) {
    return
  }

  if (!options.dryRun && !options.key) {
    throw new Error('--key is required when stdin is not a TTY. Provide an existing CLIProxyAPI key value.')
  }

  if (!options.repo) {
    throw new Error('--repo is required when stdin is not a TTY. Provide the target GitHub repository as owner/repo.')
  }

  if (!options.harness) {
    throw new Error('--harness is required when stdin is not a TTY. Choose opencode or claude-code.')
  }

  if (options.harness === 'generic') {
    throw new Error('--harness generic is interactive-only because it requires custom secret names.')
  }
}

/**
 * Verifies that the required models are available on the proxy.
 *
 * `model` is the model the operator supplied (`--model`, or chosen at the prompt among several providers);
 * `undefined` means none was supplied and the provider's built-in default applies. An Anthropic-only setup with no
 * supplied model trusts that default and makes no fetch. Any supplied model is checked against `/v1/models`,
 * Anthropic's included: the catalog lists bare ids (`claude-sonnet-4-6`), so a `provider/` prefix is stripped before
 * the comparison, as it is for every provider.
 *
 * Never echoes the Authorization header in any error message.
 */
export async function verifyModelsAvailable(
  baseUrl: string,
  key: string,
  providers: ProviderId[],
  suppliedModel: string | undefined,
): Promise<void> {
  const anthropicOnly = providers.length === 1 && providers[0] === 'anthropic'
  if (anthropicOnly && suppliedModel === undefined) {
    return
  }
  const model = suppliedModel ?? PROVIDER_DEFAULTS[providers[0] as ProviderId]

  const endpoint = `${baseUrl}/v1/models`
  const response = await fetchWithKey(endpoint, {
    headers: {Authorization: `Bearer ${key}`},
    signal: AbortSignal.timeout(10_000),
  })

  if (response.status === 401 || response.status === 403) {
    throw new Error('Proxy key rejected. Verify with `cliproxy keys list` or rerun setup to create a new one.')
  }

  if (!response.ok) {
    const rawBody = await response.text()
    // Redact the literal key value, Authorization headers, and sk-* shaped tokens
    const redacted = (key.length > 0 ? rawBody.replaceAll(key, '<redacted>') : rawBody)
      .replaceAll(/Bearer\s+[^\s"]+/g, 'Bearer <redacted>')
      .replaceAll(/sk-[\w.-]{8,}/g, 'sk-<redacted>')
    const excerpt = redacted.slice(0, 200)
    throw new Error(`/v1/models returned HTTP ${response.status}: ${excerpt}`)
  }

  const json = (await response.json()) as unknown

  let parsed: z.infer<typeof modelsResponseSchema>
  try {
    parsed = modelsResponseSchema.parse(json)
  } catch (error) {
    const message =
      error instanceof z.ZodError
        ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')
        : extractErrorMessage(error)
    throw new Error(`Malformed /v1/models response: ${message}`)
  }

  const entries = parsed.data

  // OpenAI presence check.
  if (providers.includes('openai')) {
    const hasOpenAi = entries.some(e => entryMatchesProvider(e, 'openai'))
    if (!hasOpenAi) {
      throw new Error('No OpenAI models on proxy — is the Codex token loaded? Try `cliproxy login codex`.')
    }
  }

  // OpenCode Go presence check: no Go-owned entries means the proxy has not exposed Go yet.
  if (providers.includes(OPENCODE_GO_OWNER) && !entries.some(e => e.owned_by === OPENCODE_GO_OWNER)) {
    throw new Error(
      'No OpenCode Go models on proxy. Trigger a cliproxy deploy (`infra cliproxy deploy`) to expose OpenCode Go models.',
    )
  }

  // Model presence check: strip provider prefix to get bare id
  const slashIndex = model.indexOf('/')
  const bareId = slashIndex === -1 ? model : model.slice(slashIndex + 1)
  const providerPrefix = slashIndex === -1 ? undefined : model.slice(0, slashIndex)

  // OpenCode Go: the proxy lists each exposed model as both `<id>` and `opencode-go/<id>`, both with
  // owned_by opencode-go. Match on owner explicitly so a same-named Claude/OpenAI id never satisfies it.
  if (providerPrefix === OPENCODE_GO_OWNER) {
    const goEntries = entries.filter(e => e.owned_by === OPENCODE_GO_OWNER)
    if (!goEntries.some(e => e.id === bareId || e.id === model)) {
      const available = [...new Set(goEntries.map(e => stripGoPrefix(e.id)))]
      throw new Error(
        `Model "${bareId}" is not exposed by the proxy under owned_by ${OPENCODE_GO_OWNER}. ` +
          `Available ${OPENCODE_GO_OWNER}: ${available.length > 0 ? available.join(', ') : '(none)'}. ` +
          'Trigger a cliproxy deploy (`infra cliproxy deploy`) to expose OpenCode Go models.',
      )
    }
    return
  }

  const modelPresent = entries.some(e => e.id === bareId || e.id === model)
  if (!modelPresent) {
    // List available ids for the matching provider only
    const matchingIds = providerPrefix
      ? entries.filter(e => entryMatchesProvider(e, providerPrefix)).map(e => e.id)
      : entries.map(e => e.id)
    const available = matchingIds.length > 0 ? matchingIds.join(', ') : '(none)'
    throw new Error(`Model "${bareId}" not found on proxy. Available ${providerPrefix ?? 'models'}: ${available}`)
  }
}

export async function assertProxyReachable(baseUrl: string): Promise<void> {
  try {
    const response = await fetch(`${baseUrl}/healthz`, {
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })

    if (!response.ok) {
      throw new Error(`Proxy check failed for ${baseUrl}: HTTP ${response.status}. Is the proxy running and reachable?`)
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Proxy check failed')) {
      throw error
    }
    throw new Error(`Unable to reach proxy at ${baseUrl}: ${extractErrorMessage(error)}`)
  }
}

export async function assertProxyKeyWorks(baseUrl: string, keyValue: string): Promise<void> {
  try {
    const response = await fetchWithKey(`${baseUrl}/v1/models`, {
      headers: {
        authorization: `Bearer ${keyValue}`,
      },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })

    if (!response.ok) {
      throw new Error(`Proxy key verification failed with HTTP ${response.status}`)
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Proxy key verification')) {
      throw error
    }
    throw new Error(`Unable to verify proxy key at ${baseUrl}: ${extractErrorMessage(error)}`)
  }
}
