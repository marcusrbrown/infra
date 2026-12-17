/// <reference types="bun" />

import type {goke} from 'goke'

import type {ActionCtx} from '../../../lib/action-ctx'
import type {OperatorInputsDeps} from '../../../lib/vault/operator-inputs'
import type {RepoResult, SystematicSyncDeps, SystematicSyncResult} from '../plugin/systematic'
import type {ProfileErrorDetail} from '../plugin/systematic-profile'
import type {StepVersionCheck} from '../plugin/systematic-version-check'
import {cancel, confirm, intro, isCancel, log, note, outro, select, text} from '@clack/prompts'
import {z} from 'zod'
import {
  describeWiring,
  readSystematicVariable,
  runSystematicSync,
  SYSTEMATIC_VARIABLE_NAME,
  SystematicSyncAbort,
} from '../plugin/systematic'
import {
  collectModelRefs,
  DEFAULT_PROVIDER_ALLOWLIST,
  describeProfileError,
  listProfileNames,
  loadProfileSchema,
  loadUserConfig,
  prepareProfilePayload,
  SystematicProfileError,
} from '../plugin/systematic-profile'
import {describeRejectedStep, rejectedChecks} from '../plugin/systematic-version-check'
import {
  applyGhValue,
  assertGhAuthenticated,
  assertGhInstalled,
  assertRepoAccess,
  createManagementApiKey,
  deleteManagementApiKey,
  listExistingGhNames,
  runGh,
  withGhRetry,
  withSpinner,
} from './gh'
import {resolveManagementKey} from './management'
import {formatDryRunPreview} from './preview'
import {buildApiKeyValue, cancelAndExit, ensureRepoFormat, promptGenericSecretNames, promptValue} from './prompts'
import {
  parseProviders,
  promptForModel,
  promptForProviders,
  PROVIDER_DEFAULTS,
  PROVIDER_ORDER,
  type ProviderId,
} from './providers'
import {runSmokeTest} from './smoke-test'
import {
  collectCollisions,
  formatTemplateSummary,
  getHarnessTemplate,
  harnessSchema,
  stripTrailingSlash,
  type Harness,
  type HarnessTemplate,
} from './templates'
import {
  assertModelMatchesProviders,
  assertProxyKeyWorks,
  assertProxyReachable,
  keyNameProblem,
  MODEL_ID_RE,
  PROFILE_NONE,
  validateSetupOptions,
  validateSuppliedFlags,
  verifyModelsAvailable,
} from './validation'
import {checkFroBotWorkflow, formatWorkflowSnippet} from './workflow-analyzer'

export {formatDryRunPreview, type DryRunPreviewOptions} from './preview'
export {validateSetupOptions, verifyModelsAvailable} from './validation'

const DEFAULT_CLIPROXY_URL = 'https://cliproxy.fro.bot'

export interface SetupOptions {
  key?: string
  repo?: string
  harness?: Harness
  /** Raw comma-separated provider list string (e.g. "anthropic,openai"). Use parseProviders() to validate. */
  providers?: string
  model?: string
  force?: boolean
  dryRun?: boolean
  verifySmoke?: boolean
  ackKeyReuse?: boolean
  /** Name for the new proxy key; skips the name prompt. Refused together with `key`. */
  keyName?: string
  /** Systematic profile to publish (`agent setup` only), or `none`; skips the profile picker. */
  profile?: string
  /** Skip the plan confirmation. Implies neither `force` nor `ackKeyReuse`. */
  yes?: boolean
}

interface SetupPlan {
  repo: string
  harness: Harness
  keyValue: string
  keyName?: string
  createKey: boolean
  template: HarnessTemplate
  /** Providers the interactive wizard is installing (OpenCode harness only). */
  providers?: ProviderId[]
  /**
   * The model to check against the proxy catalog: the one given by `--model` or chosen among several providers.
   * `undefined` when the provider's built-in default applies (see `verifyModelsAvailable`). OpenCode harness only.
   */
  suppliedModel?: string
}

// Internal: test-only DI surface. Not part of the published API.
export interface RunSetupDeps {
  interactive?: boolean
  baseUrl?: string
  commandLabel?: string
  /** The store behind the management key. Tests inject a fetch and a session store. */
  inputs?: OperatorInputsDeps
  ctx?: ActionCtx
  resolveManagementKey?: (baseUrl: string) => string | Promise<string>
  gh?: {
    assertGhInstalled: typeof assertGhInstalled
    assertGhAuthenticated: typeof assertGhAuthenticated
    assertRepoAccess: typeof assertRepoAccess
    listExistingGhNames: typeof listExistingGhNames
    createManagementApiKey: typeof createManagementApiKey
    deleteManagementApiKey: typeof deleteManagementApiKey
    applyGhValue: typeof applyGhValue
    withGhRetry: typeof withGhRetry
  }
  prompts?: {
    promptValue: typeof promptValue
    confirm: typeof confirm
    intro: typeof intro
    note: typeof note
    outro: typeof outro
    promptForProviders?: typeof promptForProviders
    promptForModel?: typeof promptForModel
    /**
     * The Systematic profile picker. Interactive `agent setup` offers a profile only when this is
     * supplied; the real prompts always supply it.
     */
    promptForProfile?: typeof promptForProfile
  }
  /** Seams for the Systematic profile offer; the `gh` seams above are shared with it. */
  systematic?: Pick<SystematicSyncDeps, 'runGh' | 'checkWiring' | 'fetch' | 'readText'>
  smoke?: {
    runSmokeTest: typeof runSmokeTest
  }
  validation?: {
    assertProxyReachable: typeof assertProxyReachable
    assertProxyKeyWorks: typeof assertProxyKeyWorks
    verifyModelsAvailable: typeof verifyModelsAvailable
  }
  workflow?: {
    checkFroBotWorkflow: typeof checkFroBotWorkflow
  }
}

function resolveBaseUrl(input?: string): string {
  return stripTrailingSlash(input ?? process.env.CLIPROXY_URL ?? DEFAULT_CLIPROXY_URL)
}

/**
 * Emit a warning without ever throwing. Used inside verifyWrittenNamesVisible so that a
 * failure in warning emission itself cannot escape to the outer write catch and wrongly
 * roll back a key whose secrets are already written.
 */
function safeWarn(message: string): void {
  try {
    log.warn(message)
  } catch {
    // Warning emission must never escape the post-write readback — a throw here would
    // reach the outer write catch and wrongly roll back a key whose secrets are written.
  }
}

function buildCannotVerifyMessage(repo: string, writtenSecretNames: string[], writtenVariableNames: string[]): string {
  const secretPart =
    writtenSecretNames.length > 0
      ? `gh secret list --repo ${repo} (expect: ${writtenSecretNames.join(', ')})`
      : `gh secret list --repo ${repo}`
  const variablePart =
    writtenVariableNames.length > 0
      ? `gh variable list --repo ${repo} (expect: ${writtenVariableNames.join(', ')})`
      : `gh variable list --repo ${repo}`
  return (
    `Post-write readback: could not verify the written names are visible in ${repo} ` +
    `(the GitHub list call failed). Verify manually: ${secretPart}; ${variablePart}.`
  )
}

/**
 * After a successful write, re-list secret and variable names and warn if any written name
 * is absent on readback — signaling an unreliable token list view that may have bypassed
 * the pre-write safety gates.
 *
 * Distinguishes:
 * - Verified mismatch: readback succeeded but a written name is absent (strong signal).
 * - Cannot verify: the readback gh call itself failed (weaker signal).
 *
 * NEVER throws. The entire body is wrapped in a single try/catch so any failure — including
 * errors during diff computation or warning emission — degrades to the cannot-verify warning.
 * A throw here would propagate to the mutationError rollback and wrongly delete a key whose
 * secrets are already written.
 */
async function verifyWrittenNamesVisible(
  repo: string,
  writtenSecretNames: string[],
  writtenVariableNames: string[],
  listExistingGhNames: typeof import('./gh').listExistingGhNames,
): Promise<void> {
  try {
    let secretReadback: string[]
    let variableReadback: string[]
    let readbackFailed = false

    try {
      secretReadback = await listExistingGhNames(repo, 'secret')
    } catch {
      readbackFailed = true
      secretReadback = []
    }

    if (readbackFailed) {
      variableReadback = []
    } else {
      try {
        variableReadback = await listExistingGhNames(repo, 'variable')
      } catch {
        readbackFailed = true
        variableReadback = []
      }
    }

    if (readbackFailed) {
      safeWarn(buildCannotVerifyMessage(repo, writtenSecretNames, writtenVariableNames))
      return
    }

    const absentSecrets = writtenSecretNames.filter(name => !secretReadback.includes(name))
    const absentVariables = writtenVariableNames.filter(name => !variableReadback.includes(name))

    if (absentSecrets.length === 0 && absentVariables.length === 0) {
      // Happy path: all written names are visible. Emit nothing.
      return
    }

    const lines: string[] = [
      `Post-write readback: the following written names are not visible in ${repo} — ` +
        `the token's list view may be unreliable and the pre-write safety gates may have been bypassed.`,
    ]

    if (absentSecrets.length > 0) {
      lines.push(`  Absent secrets: ${absentSecrets.join(', ')}`)
      lines.push(`  Verify manually: gh secret list --repo ${repo}`)
    }

    if (absentVariables.length > 0) {
      lines.push(`  Absent variables: ${absentVariables.join(', ')}`)
      lines.push(`  Verify manually: gh variable list --repo ${repo}`)
    }

    safeWarn(lines.join('\n'))
  } catch {
    // Any failure in the entire verification block (readback, diff, or warning emission)
    // degrades to this softer cannot-verify warning. Never re-throw.
    safeWarn(buildCannotVerifyMessage(repo, writtenSecretNames, writtenVariableNames))
  }
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Redact a bearer token for display in interactive prompts — never show raw key values.
// Exported for direct unit testing of the redaction contract. The redacted form is
// what gets shown in the interactive key-reuse prompt; the raw key must never reach the prompt UI.
export function redactKey(key: string): string {
  if (key.length < 12) return 'sk-***'
  return `${key.slice(0, 3)}***${key.slice(-4)}`
}

async function buildInteractivePlan(
  options: SetupOptions,
  baseUrl: string,
  promptsImpl: Required<RunSetupDeps>['prompts'],
): Promise<SetupPlan> {
  const createKey = !options.key
  let keyName: string | undefined
  if (createKey) {
    keyName =
      options.keyName === undefined
        ? await promptsImpl.promptValue(
            text({
              message: 'Name this new CLIProxyAPI key',
              placeholder: 'my-repo-ci',
              validate: keyNameProblem,
            }),
            'Setup cancelled before naming the key.',
          )
        : options.keyName.trim()
  }

  const harness =
    options.harness ??
    (await promptsImpl.promptValue(
      select<Harness>({
        message: 'Choose the harness to configure',
        options: [
          {value: 'opencode', label: 'OpenCode'},
          {value: 'claude-code', label: 'Claude Code'},
          {value: 'generic', label: 'Generic'},
        ],
      }),
      'Setup cancelled before selecting a harness.',
    ))

  const repo = options.repo
    ? ensureRepoFormat(options.repo)
    : ensureRepoFormat(
        await promptsImpl.promptValue(
          text({
            message: 'Target GitHub repository',
            placeholder: 'owner/repo',
            validate: value => {
              try {
                ensureRepoFormat(value ?? '')
                return undefined
              } catch (error) {
                return extractErrorMessage(error)
              }
            },
          }),
          'Setup cancelled before choosing a repository.',
        ),
      )

  let providers: ProviderId[] | undefined
  let model: string | undefined

  if (harness === 'opencode') {
    // A value given by flag is never asked for again. `--providers` and `--model` were already validated by
    // validateSetupOptions, except a `--model` that arrives without `--providers`: its prefix is checked against the
    // providers the operator then picks.
    const doPromptForProviders = promptsImpl.promptForProviders ?? promptForProviders
    const doPromptForModel = promptsImpl.promptForModel ?? promptForModel
    providers = options.providers ? parseProviders(options.providers) : await doPromptForProviders()
    if (options.model) {
      assertModelMatchesProviders(options.model, providers)
      model = options.model
    } else {
      model = await doPromptForModel(providers)
    }
  }

  // A single provider's model is its built-in default unless `--model` said otherwise; with several providers the
  // operator chose it at the prompt. Only a model the operator named is checked for an Anthropic-only setup.
  const suppliedModel = options.model || (providers !== undefined && providers.length > 1 ? model : undefined)

  const keyValue = options.key ?? buildApiKeyValue(keyName ?? 'cliproxy')
  const genericSecretNames = harness === 'generic' ? await promptGenericSecretNames() : undefined

  return {
    repo,
    harness,
    keyValue,
    keyName,
    createKey,
    template: getHarnessTemplate(harness, {keyValue, baseUrl, genericSecretNames, providers, model}),
    ...(providers === undefined ? {} : {providers}),
    ...(suppliedModel === undefined ? {} : {suppliedModel}),
  }
}

// ─── Systematic profile offer ────────────────────────────────────────────────
//
// Interactive `agent setup` (OpenCode harness) can publish a Systematic routing profile as the
// repository's FRO_BOT_SYSTEMATIC_CONFIG variable. The work is `agent plugin systematic`'s: setup
// asks it for a plan (validation, variable diff, wiring report) before the confirmation prompt and
// for the write after credentials and FRO_BOT_MODEL are in place. Nothing is preselected: Enter skips.

export type ProfileChoice = {kind: 'profile'; name: string} | {kind: 'skip'} | {kind: 'cancel'}

export interface ProfilePickerRequest {
  repo: string
  /** Profiles defined in the operator's user config. Empty when none can be offered: only skip and cancel remain. */
  profiles: readonly string[]
  /** What the operator needs to know: why nothing can be offered, or what looks off. */
  notice?: string
}

const PROFILE_VALUE_PREFIX = 'profile:'

export async function promptForProfile(request: ProfilePickerRequest): Promise<ProfileChoice> {
  if (request.notice !== undefined) log.warn(request.notice)

  const chosen = await select<string>({
    message: `Publish a Systematic routing profile to ${request.repo}?`,
    options: [
      ...request.profiles.map(name => ({
        value: `${PROFILE_VALUE_PREFIX}${name}`,
        label: name,
      })),
      {value: 'skip', label: 'Skip', hint: `credential-only setup; ${SYSTEMATIC_VARIABLE_NAME} is left untouched`},
      {value: 'cancel', label: 'Cancel', hint: 'exit before any change'},
    ],
    // Enter must not publish a profile by accident.
    initialValue: 'skip',
  })

  if (isCancel(chosen) || chosen === 'cancel') return {kind: 'cancel'}
  if (chosen.startsWith(PROFILE_VALUE_PREFIX)) return {kind: 'profile', name: chosen.slice(PROFILE_VALUE_PREFIX.length)}
  return {kind: 'skip'}
}

/**
 * Check a `--profile NAME` against the operator's Systematic config and schema, offline: no `gh` and no proxy call.
 *
 * The checks are the picker path's (`prepareProfilePayload`): the profile exists, validates against the schema and uses
 * allowed providers. When `--providers` is not given the providers are only known after the prompt, so the provider
 * check here allows every provider setup can install; the exact check runs when the profile is offered, before any write.
 */
async function assertRequestedProfileUsable(
  profile: string,
  providers: string | undefined,
  repo: string,
  sync: Pick<SystematicSyncDeps, 'readText' | 'fetch'> | undefined,
): Promise<void> {
  try {
    const loaded = await loadUserConfig(sync?.readText === undefined ? {} : {readText: sync.readText})
    const schema = await loadProfileSchema({
      ...(sync?.fetch === undefined ? {} : {fetch: sync.fetch}),
      ...(sync?.readText === undefined ? {} : {readText: sync.readText}),
    })
    prepareProfilePayload({
      profile,
      config: loaded.config,
      schema,
      providers: providers === undefined ? PROVIDER_ORDER : parseProviders(providers),
    })
  } catch (error) {
    if (error instanceof SystematicProfileError) throw new Error(describeProfileUnavailable(error.detail, repo))
    throw error
  }
}

type ProfileChange = 'create' | 'update' | 'unchanged'

type ProfileOffer =
  | {kind: 'none'}
  | {kind: 'skip'}
  | {
      kind: 'publish'
      profile: string
      change: ProfileChange
      entry: RepoResult
      /** The validated payload the plan reported; the write publishes exactly this. */
      payloads: SystematicSyncResult['payloads']
    }

interface ProfileOfferContext {
  repo: string
  providers: readonly ProviderId[]
  pick: typeof promptForProfile
  sync: SystematicSyncDeps
  /** The profile named by `--profile`: the picker is skipped and a problem is an error, not a prompt. `none` skips. */
  requested?: string
}

function describeProfileUnavailable(detail: ProfileErrorDetail, repo: string): string {
  // The sync command's wording points at its own flags; setup has none of them.
  switch (detail.kind) {
    case 'config-not-found':
      return `No Systematic user config found (searched ${detail.searched.join(', ')}), so there is no profile to publish.`
    case 'schema-unavailable':
      return (
        `Unable to load the Systematic config schema from ${detail.source}: ${detail.message}. ` +
        `Profiles are never published unvalidated. Publish one later with 'infra agent plugin systematic --repo ${repo} --profile NAME' (add --schema-file to work offline).`
      )
    default:
      return describeProfileError(detail)
  }
}

function toProfileChange(entry: RepoResult): ProfileChange | undefined {
  switch (entry.outcome.kind) {
    case 'created':
      return 'create'
    case 'updated':
      return 'update'
    case 'unchanged':
      return 'unchanged'
    case 'failed':
    case 'skipped':
      return undefined
  }
}

function describeProfileRejected(profile: string, repo: string, rejected: readonly StepVersionCheck[]): string {
  return [
    `Profile "${profile}" cannot be published to ${repo}: its pinned fro-bot/agent would fail to load it.`,
    ...rejected.map(check => `- ${describeRejectedStep(check)}`),
    'Skip the profile, or cancel and update the fro-bot/agent pin first.',
  ].join('\n')
}

function describeProfileOutcomeProblem(entry: RepoResult): string {
  const reason = entry.outcome.kind === 'failed' || entry.outcome.kind === 'skipped' ? entry.outcome.reason : ''
  return `Cannot check ${SYSTEMATIC_VARIABLE_NAME} on ${entry.repo}: ${reason}. The profile cannot be published from this run.`
}

/**
 * Pick, validate and diff a profile. Returns `skip` when the operator skips or nothing can be
 * published and they choose to continue; exits on cancel; throws, before any write, when the
 * chosen profile does not validate for the providers setup is installing.
 */
async function offerSystematicProfile({
  repo,
  providers,
  pick,
  sync,
  requested,
}: ProfileOfferContext): Promise<ProfileOffer> {
  if (requested === PROFILE_NONE) return {kind: 'skip'}

  let choice: ProfileChoice
  if (requested === undefined) {
    const notices: string[] = []
    let profiles: string[] = []

    try {
      const loaded = await loadUserConfig(sync.readText === undefined ? {} : {readText: sync.readText})
      profiles = listProfileNames(loaded.config)
      if (profiles.length === 0) notices.push(`${loaded.path} defines no profiles, so there is no profile to publish.`)
    } catch (error) {
      if (!(error instanceof SystematicProfileError)) throw error
      notices.push(describeProfileUnavailable(error.detail, repo))
    }

    choice = await pick({
      repo,
      profiles,
      ...(notices.length === 0 ? {} : {notice: notices.join('\n')}),
    })
  } else {
    choice = {kind: 'profile', name: requested}
  }
  if (choice.kind === 'cancel') cancelAndExit('No changes applied.')
  if (choice.kind === 'skip') return {kind: 'skip'}

  const unavailable = async (notice: string): Promise<ProfileOffer> => {
    // --profile named the profile: there is nobody to ask, so a profile that cannot be published is an error.
    if (requested !== undefined) throw new Error(notice)
    // Fail closed: with no way to validate or diff, the only choices left are skip and cancel.
    const fallback = await pick({repo, profiles: [], notice})
    if (fallback.kind === 'cancel') cancelAndExit('No changes applied.')
    return {kind: 'skip'}
  }

  // The schema is fetched here, and only here: it is needed once a profile is chosen.
  let result: Awaited<ReturnType<typeof runSystematicSync>>
  try {
    result = await runSystematicSync(
      {repo: [repo], profile: choice.name, providers: providers.join(','), plan: true},
      sync,
    )
  } catch (error) {
    if (error instanceof SystematicProfileError) return unavailable(describeProfileUnavailable(error.detail, repo))
    if (error instanceof SystematicSyncAbort) {
      throw new TypeError(
        `${error.message}\nSetup is installing: ${providers.join(', ')}. Nothing was written. ` +
          `Choose another profile, install the provider the profile needs, or skip the profile.`,
      )
    }
    throw error
  }

  const entry = result.repos[0]
  if (entry === undefined) throw new Error(`The Systematic profile check returned no result for ${repo}.`)
  const change = toProfileChange(entry)
  if (change === undefined) return unavailable(describeProfileOutcomeProblem(entry))

  // A profile the pinned agent cannot parse kills every Fro Bot run on the repository, so it is not
  // offered: only skip and cancel remain, and nothing is written for it.
  const rejected = rejectedChecks(entry.versionCheck)
  if (rejected.length > 0) return unavailable(describeProfileRejected(choice.name, repo, rejected))

  return {
    kind: 'publish',
    profile: choice.name,
    change,
    entry,
    payloads: result.payloads,
  }
}

function describeProfileChange(change: ProfileChange): string {
  switch (change) {
    case 'create':
      return 'will be created'
    case 'update':
      return 'will be updated'
    case 'unchanged':
      return 'already current, no write'
  }
}

/** Lines for the setup plan: the variable diff and the wiring status. */
function profileSummaryLines(offer: ProfileOffer): string[] {
  switch (offer.kind) {
    case 'none':
      return []
    case 'skip':
      return [`- variable ${SYSTEMATIC_VARIABLE_NAME}: skipped (left untouched)`]
    case 'publish':
      return [
        `- variable ${SYSTEMATIC_VARIABLE_NAME} (profile "${offer.profile}" ${describeProfileChange(offer.change)})`,
        ...describeWiring(offer.entry.wiring),
      ]
  }
}

const publishedConfigSchema = z.object({
  profile: z.string().optional(),
  profiles: z.record(z.string(), z.record(z.string(), z.unknown())),
})

/**
 * Plan lines warning that the profile published today routes to a provider this setup removes.
 *
 * Setup rewrites the repository's credentials to the selected providers first and the profile after.
 * A run that starts between the two writes still reads the old profile but no longer has its
 * provider's credentials, and so does every run if the profile write then fails. This only reports
 * it: there is no staging and no extra prompt, the operator decides on the existing confirm. It runs
 * only when a profile is being published (skip stays free of GitHub calls).
 */
async function describeDroppedProviderRouting(
  {repo, providers, sync}: ProfileOfferContext,
  offer: Extract<ProfileOffer, {kind: 'publish'}>,
): Promise<string[]> {
  const current = await readSystematicVariable(repo, sync.runGh ?? runGh)
  if (!current.ok) {
    return [
      `- ${SYSTEMATIC_VARIABLE_NAME} could not be read (${current.reason}), so the providers the published profile routes to were not checked against this setup.`,
    ]
  }
  if (current.value === undefined) return []

  let json: unknown
  try {
    json = JSON.parse(current.value)
  } catch {
    return []
  }
  const published = publishedConfigSchema.safeParse(json)
  if (!published.success) return []

  // The published payload holds the active profile; fall back to every profile it carries if it names none.
  const activeName = published.data.profile
  const names =
    activeName !== undefined && activeName in published.data.profiles
      ? [activeName]
      : Object.keys(published.data.profiles)

  const installed: readonly string[] = providers
  const dropped = new Map<string, Set<string>>()
  for (const name of names) {
    for (const {path, value} of collectModelRefs(published.data.profiles[name] ?? {})) {
      if (typeof value !== 'string' || !value.includes('/')) continue
      const provider = value.slice(0, value.indexOf('/'))
      if (installed.includes(provider)) continue
      const routed = dropped.get(provider) ?? new Set<string>()
      routed.add(path.replace(/(?:\.opencode|\.pi)?\.model$/, ''))
      dropped.set(provider, routed)
    }
  }
  if (dropped.size === 0) return []

  const label = activeName === undefined ? '' : ` (profile "${activeName}")`
  const consequence = `Setup writes the credentials first and publishes "${offer.profile}" after, so runs that start between the credential write and the profile write fail for these agents.`
  return [
    `WARNING: ${SYSTEMATIC_VARIABLE_NAME} on ${repo}${label} currently routes to providers this setup removes from the repository's credentials:`,
    ...[...dropped].map(([provider, paths]) => `  - ${provider}: ${[...paths].join(', ')}`),
    consequence,
  ]
}

type ProfileWrite = {ok: true; change: ProfileChange} | {ok: false; reason: string; outcomeUnknown: boolean}

/**
 * Write the variable and read it back, through the sync command. Never throws. The payload is the
 * one the plan validated and showed: the user config and schema are not read again, so an edit made
 * after the confirmation cannot reach the repository.
 */
async function publishSystematicProfile(
  offer: Extract<ProfileOffer, {kind: 'publish'}>,
  {repo, providers, sync}: Pick<ProfileOfferContext, 'repo' | 'providers' | 'sync'>,
): Promise<ProfileWrite> {
  if (offer.change === 'unchanged') return {ok: true, change: 'unchanged'}

  try {
    const result = await runSystematicSync(
      {repo: [repo], profile: offer.profile, providers: providers.join(',')},
      // The plan already read the workflows; the write reuses that report rather than fetching them again.
      // It must not be an empty one: the version check reads the agent pins from it, and an empty report
      // would let the write skip the check the plan ran.
      {
        ...sync,
        payloads: offer.payloads,
        checkWiring: async wiringRepo =>
          offer.entry.wiring.kind === 'checked'
            ? offer.entry.wiring.report
            : {repo: wiringRepo, listing: {kind: 'listed'}, workflows: [], repoNotes: []},
      },
    )
    const outcome = result.repos[0]?.outcome
    switch (outcome?.kind) {
      case 'created':
        return {ok: true, change: 'create'}
      case 'updated':
        return {ok: true, change: 'update'}
      case 'unchanged':
        return {ok: true, change: 'unchanged'}
      case 'failed':
        return {ok: false, reason: outcome.reason, outcomeUnknown: outcome.outcomeUnknown === true}
      case 'skipped':
        return {ok: false, reason: outcome.reason, outcomeUnknown: false}
      case undefined:
        return {ok: false, reason: 'the sync returned no result', outcomeUnknown: false}
    }
  } catch (error) {
    return {ok: false, reason: extractErrorMessage(error), outcomeUnknown: false}
  }
}

function buildProfilePartialFailure(
  repo: string,
  profile: string,
  providers: readonly ProviderId[],
  failure: {reason: string; outcomeUnknown: boolean},
): Error {
  // The sync command's default allowlist is anthropic,openai; name the installed providers when that would reject the profile.
  const needsProviders = providers.some(provider => !DEFAULT_PROVIDER_ALLOWLIST.includes(provider))
  const providersFlag = needsProviders ? ` --providers ${providers.join(',')}` : ''
  // When the write may have landed, say so: "was not published" would be a claim nobody verified.
  const outcome = failure.outcomeUnknown
    ? `whether ${SYSTEMATIC_VARIABLE_NAME} was published is unknown: ${failure.reason}`
    : `${SYSTEMATIC_VARIABLE_NAME} was not published: ${failure.reason}`
  return new Error(
    `Setup partially succeeded for ${repo}: the credentials and FRO_BOT_MODEL were written and kept (no key rollback), ` +
      `but ${outcome}\n` +
      `Retry it with: infra agent plugin systematic --repo ${repo} --profile ${profile}${providersFlag}`,
  )
}

/**
 * Returns true when the provider list includes anything beyond anthropic-only (openai, opencode-go).
 * Anthropic-only repos see no behavior change (G7 invariant).
 */
export function requiresDestructiveProviderChangeConfirmation(providers: ProviderId[]): boolean {
  return !(providers.length === 1 && providers[0] === 'anthropic')
}

export async function buildNonInteractivePlan(
  options: SetupOptions,
  baseUrl: string,
  deps?: Pick<RunSetupDeps, 'validation'>,
): Promise<SetupPlan> {
  const harness = harnessSchema.parse(options.harness)
  const repo = ensureRepoFormat(options.repo ?? '')
  const keyValue = options.key ?? ''

  const providers: ProviderId[] = options.providers ? parseProviders(options.providers) : ['anthropic']

  let model: string
  if (options.model) {
    model = options.model
  } else if (providers.length === 1) {
    model = PROVIDER_DEFAULTS[providers[0] as ProviderId]
  } else {
    // Unreachable: validateSetupOptions enforces model when providers.length > 1
    throw new Error('Pass --model <provider/model-id> when selecting multiple providers.')
  }

  // --dry-run: skip verifyModelsAvailable and force check; return plan for preview
  if (options.dryRun) {
    return {
      repo,
      harness,
      keyValue,
      createKey: false,
      template: getHarnessTemplate(harness, {keyValue: keyValue || 'sk-placeholder', baseUrl, providers, model}),
    }
  }

  const verifyModels = deps?.validation?.verifyModelsAvailable ?? verifyModelsAvailable

  // Destructive overwrite gate: non-anthropic-only requires --force in non-interactive mode.
  // Check BEFORE verifyModelsAvailable to avoid a network call when the gate will reject anyway.
  if (requiresDestructiveProviderChangeConfirmation(providers) && !options.force) {
    throw new Error(
      `Refusing destructive provider change on ${options.repo ?? ''} without --force. Selected providers ${providers.join(', ')} would overwrite existing GitHub secret values (OPENCODE_AUTH_JSON, OPENCODE_CONFIG, FRO_BOT_MODEL). Note: --force authorizes overwriting these GitHub secret values; it does NOT rotate the underlying CLIProxyAPI proxy bearer token (which is preserved byte-for-byte when --key is supplied).`,
    )
  }

  // Only a model the operator named is checked for an Anthropic-only setup; its default is trusted.
  await verifyModels(baseUrl, keyValue, providers, options.model || undefined)

  return {
    repo,
    harness,
    keyValue,
    createKey: false,
    template: getHarnessTemplate(harness, {keyValue, baseUrl, providers, model}),
  }
}

// Default real implementations for DI
const realGh: Required<RunSetupDeps>['gh'] = {
  assertGhInstalled,
  assertGhAuthenticated,
  assertRepoAccess,
  listExistingGhNames,
  createManagementApiKey,
  deleteManagementApiKey,
  applyGhValue,
  withGhRetry,
}

const realPrompts: Required<RunSetupDeps>['prompts'] = {
  promptValue,
  confirm,
  intro,
  note,
  outro,
  promptForProviders,
  promptForModel,
  promptForProfile,
}

const realSmoke: Required<RunSetupDeps>['smoke'] = {
  runSmokeTest,
}

const realValidation: Required<RunSetupDeps>['validation'] = {
  assertProxyReachable,
  assertProxyKeyWorks,
  verifyModelsAvailable,
}

const realCtx: ActionCtx = {
  console: {
    log: (...args: unknown[]) => {
      console.log(...args)
    },
    error: (...args: unknown[]) => {
      console.error(...args)
    },
  },
  process: {
    stdout: {write: (chunk: string) => process.stdout.write(chunk)},
    stderr: {write: (chunk: string) => process.stderr.write(chunk)},
    exit: (code: number) => process.exit(code),
  },
}

function assertProfileFlagAllowed(options: SetupOptions, commandLabel: string): void {
  if (options.profile !== undefined && commandLabel !== 'agent setup') {
    throw new Error('--profile is only available on `infra agent setup`.')
  }
}

// Internal: test-only DI surface. Not part of the published API.
export async function runSetupCommand(options: SetupOptions, deps: RunSetupDeps = {}): Promise<void> {
  const interactive = deps.interactive ?? Boolean(process.stdin.isTTY)
  const baseUrl = deps.baseUrl ?? resolveBaseUrl()
  // ctxInjected distinguishes MCP-mounted callers (which need ctx.console.error to surface errors
  // through the MCP transport) from bare CLI callers (where cli.ts top-level catch already logs).
  // Without this distinction, CLI users see the error twice.
  const ctxInjected = deps.ctx !== undefined
  const ctx = deps.ctx ?? realCtx
  const gh = deps.gh ?? realGh
  const prompts = deps.prompts ?? realPrompts
  const smoke = deps.smoke ?? realSmoke
  const validation = deps.validation ?? realValidation
  const workflowChecker = deps.workflow?.checkFroBotWorkflow ?? checkFroBotWorkflow
  const commandLabel = deps.commandLabel ?? 'cliproxy setup'
  const mgmtKeyResolver =
    deps.resolveManagementKey ?? ((url: string) => resolveManagementKey(undefined, commandLabel, deps.inputs, url))

  // --dry-run: short-circuit before validation so it works with no flags.
  // Never blocks on stdin — safe to run anywhere.
  if (options.dryRun) {
    // The preview refuses what the real run would: the supplied flags and their combinations are checked, nothing else.
    assertProfileFlagAllowed(options, commandLabel)
    validateSuppliedFlags(options, interactive)
    const providers: ProviderId[] = options.providers ? parseProviders(options.providers) : ['anthropic']
    const model = options.model ?? PROVIDER_DEFAULTS[providers[0] as ProviderId]
    const harness = options.harness ?? 'opencode'
    const repo = options.repo ?? '<repo not specified>'
    const keyValue = options.key ?? 'sk-placeholder'
    ctx.console.log(
      formatDryRunPreview({
        repo,
        harness,
        providers,
        model,
        commandLabel,
        ...(options.profile === undefined ? {} : {profile: options.profile.trim()}),
        template: getHarnessTemplate(harness, {keyValue, baseUrl, providers, model}),
      }),
    )
    return
  }

  validateSetupOptions(options, interactive)

  const requestedProfile = options.profile?.trim()
  if (requestedProfile !== undefined) {
    assertProfileFlagAllowed(options, commandLabel)
    if (requestedProfile !== PROFILE_NONE) {
      await assertRequestedProfileUsable(requestedProfile, options.providers, options.repo ?? '<repo>', deps.systematic)
    }
  }

  if (interactive) {
    prompts.intro('CLIProxyAPI setup wizard')
  }

  try {
    await withSpinner('Checking GitHub CLI availability', async () => {
      await gh.assertGhInstalled()
      await gh.assertGhAuthenticated()
    })

    await withSpinner('Checking CLIProxyAPI reachability', async () => {
      await validation.assertProxyReachable(baseUrl)
    })

    const plan = interactive
      ? await buildInteractivePlan(options, baseUrl, prompts)
      : await buildNonInteractivePlan(options, baseUrl, {validation})

    // The non-interactive plan has already checked the model against the proxy catalog; the interactive plan checks it
    // here, before the plan is shown, when the key is the operator's own. A key this run mints is checked right after
    // minting (below), so a failure there can remove it.
    const checkCatalog = async (keyValue: string): Promise<void> => {
      if (plan.providers === undefined) return
      const {providers, suppliedModel} = plan
      await withSpinner('Checking the model is available on the proxy', async () => {
        await validation.verifyModelsAvailable(baseUrl, keyValue, providers, suppliedModel)
      })
    }
    if (interactive && options.key) {
      await checkCatalog(plan.keyValue)
    }

    // Resolved once, before GitHub is touched: a store that cannot give the key stops the run here, and the one read serves
    // the create and the cleanup below.
    const managementKey = plan.createKey ? await mgmtKeyResolver(baseUrl) : undefined

    await gh.withGhRetry(
      `Checking GitHub access for ${plan.repo}`,
      async () => {
        await gh.assertRepoAccess(plan.repo)
      },
      interactive,
    )

    if (options.key) {
      log.info('Using the provided API key value directly. No new CLIProxyAPI key will be created.')
    }

    // Systematic routing profile: interactive `agent setup` with the OpenCode harness only. Everything
    // here is read-only; the variable is written after the credentials (see below). `cliproxy setup`
    // shares this core and never offers it.
    if (requestedProfile !== undefined && requestedProfile !== PROFILE_NONE && plan.harness !== 'opencode') {
      // The harness was chosen at the prompt, so validateSetupOptions could not see it.
      throw new Error(
        `--profile ${requestedProfile} applies only to the opencode harness, and the ${plan.harness} harness was chosen. Pass --profile ${PROFILE_NONE} or run again with the opencode harness.`,
      )
    }
    const profileContext =
      interactive &&
      commandLabel === 'agent setup' &&
      plan.harness === 'opencode' &&
      plan.providers !== undefined &&
      (prompts.promptForProfile !== undefined || requestedProfile !== undefined)
        ? {
            repo: plan.repo,
            providers: plan.providers,
            pick: prompts.promptForProfile ?? promptForProfile,
            ...(requestedProfile === undefined ? {} : {requested: requestedProfile}),
            sync: {
              ...deps.systematic,
              applyGhValue: gh.applyGhValue,
              assertGhAuthenticated: gh.assertGhAuthenticated,
              assertRepoAccess: gh.assertRepoAccess,
            } satisfies SystematicSyncDeps,
          }
        : undefined
    const profileOffer: ProfileOffer = profileContext ? await offerSystematicProfile(profileContext) : {kind: 'none'}
    const droppedRoutingLines =
      profileContext !== undefined && profileOffer.kind === 'publish'
        ? await describeDroppedProviderRouting(profileContext, profileOffer)
        : []

    if (interactive) {
      prompts.note(
        [
          `Proxy: ${baseUrl}`,
          `Repository: ${plan.repo}`,
          `Harness: ${plan.harness}`,
          plan.createKey ? `New key name: ${plan.keyName}` : 'Using existing key value',
          'GitHub values to write:',
          formatTemplateSummary(plan.template),
          ...profileSummaryLines(profileOffer),
          ...droppedRoutingLines,
        ].join('\n'),
        'Setup summary',
      )

      // --yes answers this confirmation in advance. The plan above is printed either way; the overwrite and
      // key-reuse confirmations below are separate and keep their own flags.
      if (options.yes) {
        log.info('Proceeding without confirmation (--yes).')
      } else {
        const shouldContinue = await prompts.promptValue(
          prompts.confirm({
            message: 'Proceed with GitHub secret and variable updates?',
            active: 'yes',
            inactive: 'no',
            initialValue: true,
          }),
          'Setup cancelled before applying GitHub values.',
        )

        if (!shouldContinue) {
          cancelAndExit('No changes applied.')
        }
      }
    }

    const [existingSecrets, existingVariables] = await gh.withGhRetry(
      'Checking existing GitHub secrets and variables',
      async () =>
        Promise.all([gh.listExistingGhNames(plan.repo, 'secret'), gh.listExistingGhNames(plan.repo, 'variable')]),
      interactive,
    )

    // Key-reuse acknowledgment guard: bearer token must not appear in prompt text.
    // --ack-key-reuse is the operator's answer in advance, so it skips the prompt as well as the refusal.
    if (options.key && existingSecrets.includes('OPENCODE_AUTH_JSON') && !options.ackKeyReuse) {
      if (interactive) {
        const proceed = await prompts.promptValue(
          prompts.confirm({
            message: `You supplied --key ${redactKey(options.key)}. Verify it matches the bearer token inside the existing OPENCODE_AUTH_JSON on ${plan.repo}. Continue?`,
            active: 'yes',
            inactive: 'no',
            initialValue: false,
          }),
          'Setup cancelled. Run with --ack-key-reuse to bypass interactive confirmation.',
        )
        if (!proceed) {
          cancelAndExit('Setup cancelled. Run with --ack-key-reuse to bypass interactive confirmation.')
        }
      } else {
        throw new Error(
          `Refusing key-reuse without explicit acknowledgment. Pass --ack-key-reuse to confirm that --key matches the bearer token inside the existing OPENCODE_AUTH_JSON on ${plan.repo}. (The CLI cannot verify this because GitHub secrets are write-only.)`,
        )
      }
    }

    // The profile variable is overwritten like any other existing value. The plan already read it and compared the
    // payload the way `agent plugin systematic` does (`update` = it exists and differs), so a new or identical profile
    // is not a collision. A stored value that could not be read never gets here: the offer fails before any write.
    const profileCollisions =
      profileOffer.kind === 'publish' && profileOffer.change === 'update' ? [SYSTEMATIC_VARIABLE_NAME] : []
    const collisions = [...collectCollisions(plan.template, existingSecrets, existingVariables), ...profileCollisions]

    if (collisions.length > 0) {
      if (options.force) {
        // --force is the operator's answer in advance: no prompt on a TTY either.
        log.warn(
          `Overwriting existing GitHub values: ${collisions.join(', ')}. ` +
            `Concurrent setup runs against the same repo are not coordinated and resolve last-write-wins — don't run setup against this repo from two places at once.`,
        )
      } else if (interactive) {
        log.warn(`Existing GitHub values will be overwritten: ${collisions.join(', ')}`)
        const overwrite = await prompts.promptValue(
          prompts.confirm({
            message: 'Overwrite the existing GitHub values?',
            active: 'overwrite',
            inactive: 'cancel',
            initialValue: false,
          }),
          'Setup cancelled instead of overwriting existing values.',
        )

        if (!overwrite) {
          cancelAndExit('Existing GitHub values left unchanged.')
        }
      } else {
        throw new Error(
          `Refusing to overwrite existing GitHub values in ${plan.repo}: ${collisions.join(', ')}. Pass --force to confirm. Note: --force only authorizes overwriting these GitHub secret values; it does NOT rotate the underlying CLIProxyAPI proxy bearer token (which is preserved byte-for-byte when --key is supplied).`,
        )
      }
    }

    let keyCreatedByThisRun = false
    if (plan.createKey && managementKey) {
      await withSpinner('Creating a new CLIProxyAPI key', async () => {
        await gh.createManagementApiKey(baseUrl, managementKey, plan.keyValue)
        keyCreatedByThisRun = true
      })
    }

    try {
      // A minted key is checked before the first write; a failure removes it through the catch below.
      if (keyCreatedByThisRun) {
        await checkCatalog(plan.keyValue)
      }

      await gh.withGhRetry(
        'Writing GitHub secrets and variables',
        async spinnerInstance => {
          for (const secret of plan.template.secrets) {
            spinnerInstance.message(`Setting secret ${secret.name}`)
            await gh.applyGhValue('secret', secret.name, plan.repo, secret.value)
          }

          for (const variable of plan.template.variables) {
            spinnerInstance.message(`Setting variable ${variable.name}`)
            await gh.applyGhValue('variable', variable.name, plan.repo, variable.value)
          }
        },
        interactive,
      )

      await verifyWrittenNamesVisible(
        plan.repo,
        plan.template.secrets.map(s => s.name),
        plan.template.variables.map(v => v.name),
        gh.listExistingGhNames,
      )

      await withSpinner('Verifying the new key through the proxy', async () => {
        await validation.assertProxyKeyWorks(baseUrl, plan.keyValue)
      })

      if (plan.harness === 'opencode') {
        const workflow = await gh.withGhRetry(
          `Checking ${plan.repo} fro-bot.yaml wiring`,
          async () => {
            return workflowChecker(plan.repo)
          },
          interactive,
        )

        switch (workflow.kind) {
          case 'missing': {
            log.warn(
              `No .github/workflows/fro-bot.yaml found in ${plan.repo}. The secrets and variables are set, but Fro Bot won't run until the workflow exists and passes them as inputs. See marcusrbrown/infra/.github/workflows/fro-bot.yaml for a reference.`,
            )
            break
          }
          case 'unreachable': {
            log.warn(
              `Could not check .github/workflows/fro-bot.yaml in ${plan.repo}: ${workflow.reason}. The secrets and variables are set, but the workflow wiring was not verified. Re-run 'infra ${commandLabel}' later to confirm, or inspect the file directly.`,
            )
            break
          }
          case 'no-agent-step': {
            log.warn(
              `${plan.repo} .github/workflows/fro-bot.yaml exists but has no 'fro-bot/agent' step. Add one that passes the secrets and variables just written. See marcusrbrown/infra/.github/workflows/fro-bot.yaml for a reference.`,
            )
            break
          }
          case 'analyzed': {
            for (const step of workflow.stepsWithGaps) {
              const missing = [...step.missingInputs]
              log.warn(
                [
                  `${plan.repo} .github/workflows/fro-bot.yaml fro-bot/agent step #${step.stepOrdinal} is missing ${missing.length} required input${
                    missing.length > 1 ? 's' : ''
                  } (${missing.join(', ')}).`,
                  `Without ${missing.includes('opencode-config') ? 'opencode-config, the baseURL override is ignored and Fro Bot hits api.anthropic.com with the proxy key, which fails with 401' : 'these, the secrets you just wrote will not reach OpenCode'}.`,
                  '',
                  `Add under the 'with:' block of the 'fro-bot/agent' step:`,
                  formatWorkflowSnippet(missing),
                ].join('\n'),
              )
            }
            break
          }
          default: {
            const _exhaustive: never = workflow
            throw new Error(`Unhandled FroBotWorkflowCheck kind: ${JSON.stringify(_exhaustive)}`)
          }
        }
      }
    } catch (mutationError) {
      if (keyCreatedByThisRun && managementKey) {
        try {
          await gh.deleteManagementApiKey(baseUrl, managementKey, plan.keyValue)
          log.warn('Rolled back the newly created CLIProxyAPI key after failure.')
        } catch {
          log.warn(
            'Failed to roll back the newly created CLIProxyAPI key. Remove it manually via: infra cliproxy keys remove',
          )
        }
      }
      throw mutationError
    }

    // The profile is written only after the credentials and FRO_BOT_MODEL are in place, and outside the
    // rollback above: a failed profile write must never delete a key whose secrets are already written.
    if (profileOffer.kind === 'publish' && profileContext !== undefined) {
      const written = await publishSystematicProfile(profileOffer, profileContext)
      if (!written.ok) {
        throw buildProfilePartialFailure(plan.repo, profileOffer.profile, profileContext.providers, written)
      }
      log.success(
        written.change === 'unchanged'
          ? `${SYSTEMATIC_VARIABLE_NAME} on ${plan.repo} already carries profile "${profileOffer.profile}".`
          : `Published Systematic profile "${profileOffer.profile}" to ${SYSTEMATIC_VARIABLE_NAME} on ${plan.repo} (${written.change === 'create' ? 'created' : 'updated'}).`,
      )
    }

    if (interactive) {
      prompts.outro(`Setup complete for ${plan.repo}. The ${plan.harness} harness can now use ${baseUrl}/v1.`)
    } else {
      log.success(`Setup complete for ${plan.repo}.`)
    }

    // ── Smoke test (opt-in, non-blocking) ──────────────────────────────
    if (options.verifySmoke) {
      const smokeResult = await withSpinner('Running smoke test', async () =>
        smoke.runSmokeTest(plan.repo, plan.template.variables.find(v => v.name === 'FRO_BOT_MODEL')?.value ?? ''),
      ).catch(async error => {
        // withSpinner re-throws; catch here so smoke test never gates setup
        return {
          kind: 'unverified' as const,
          message: `Smoke test error: ${extractErrorMessage(error)}`,
          runUrl: undefined,
        }
      })

      // Machine-parseable hook for MCP/agent consumers
      ctx.console.log(`[smoke-test] kind=${smokeResult.kind}`)

      switch (smokeResult.kind) {
        case 'pass': {
          log.success(`✓ ${smokeResult.message}${smokeResult.runUrl ? ` — ${smokeResult.runUrl}` : ''}`)
          break
        }
        case 'fail': {
          log.warn(`✗ ${smokeResult.message}${smokeResult.runUrl ? ` — ${smokeResult.runUrl}` : ''}`)
          break
        }
        case 'unverified': {
          log.warn(`⚠ ${smokeResult.message}${smokeResult.runUrl ? ` — ${smokeResult.runUrl}` : ''}`)
          break
        }
        default: {
          const _exhaustive: never = smokeResult
          throw new Error(`Unhandled SmokeResult kind: ${JSON.stringify(_exhaustive)}`)
        }
      }
    }
  } catch (error) {
    const message = extractErrorMessage(error)
    // MCP-mounted callers need ctx.console.error to surface the message through the MCP transport.
    // Bare CLI callers leave it to cli.ts's top-level catch — emitting here too would double-log.
    if (ctxInjected) {
      ctx.console.error(message)
    }
    if (interactive) {
      cancel(message)
    }
    throw error
  }
}

export function registerSetupCommand(cli: ReturnType<typeof goke>, commandLabel: string): void {
  const description =
    commandLabel === 'agent setup'
      ? 'Configure generalized Fro Bot agent model-credential setup and GitHub secrets and variables.'
      : 'Interactively onboard a GitHub repository to CLIProxyAPI by creating or reusing a key and wiring the required GitHub secrets and variables.'
  cli
    .command(commandLabel, description)
    .option(
      '--key [key]',
      z
        .string()
        .describe(
          'Existing CLIProxyAPI API key value. When provided, setup skips key creation (and the key-name prompt) and reuses this key for GitHub secrets. Required when stdin is not a TTY.',
        ),
    )
    .option(
      '--key-name <name>',
      z
        .string()
        .describe(
          'Name for the new CLIProxyAPI key. Skips the key-name prompt. Used when --key is absent; refused together with --key. Interactive only: a run without a terminal cannot create a key.',
        ),
    )
    .option(
      '--repo [repo]',
      z
        .string()
        .describe(
          'Target GitHub repository in owner/repo format. Skips the repository prompt when provided. Required when stdin is not a TTY.',
        ),
    )
    .option(
      '--harness [harness]',
      harnessSchema.describe(
        'Harness template to configure. Choose opencode, claude-code, or generic. Skips the harness prompt when provided. Required when stdin is not a TTY. Generic remains interactive-only.',
      ),
    )
    .option(
      '--providers [providers]',
      z
        .string()
        .describe(
          'Comma-separated list of providers to enable. Skips the providers prompt when provided; without it, an interactive run asks and a non-interactive run uses anthropic. Supported values: anthropic, openai, opencode-go. Example: --providers anthropic,openai',
        ),
    )
    .option(
      '--model [model]',
      z
        .string()
        .regex(MODEL_ID_RE)
        .describe(
          'Override the default model. Skips the model prompt when provided. Must be provider-prefixed and lowercase. Required when multiple providers are given with --providers and stdin is not a TTY. Examples: anthropic/claude-sonnet-4-6, openai/gpt-4o, opencode-go/glm-5.3',
        ),
    )
    .option(
      '--force',
      z
        .boolean()
        .optional()
        .describe(
          'Overwrite existing GitHub secrets and variables without asking. Skips the overwrite confirmation on a TTY; required to overwrite when stdin is not a TTY.',
        ),
    )
    .option('--dry-run', z.boolean().optional().describe('Print the plan without applying any changes.'))
    .option(
      '--verify-smoke',
      z.boolean().optional().describe('Run a smoke test against the proxy after setup completes.'),
    )
    .option(
      '--profile <profile>',
      z
        .string()
        .describe(
          `Systematic routing profile to publish as ${SYSTEMATIC_VARIABLE_NAME}. Skips the profile picker. Must exist in your Systematic user config; pass ${PROFILE_NONE} to skip the profile. Only on 'agent setup', for the opencode harness, on a terminal; without one use 'infra agent plugin systematic'.`,
        ),
    )
    .option(
      '-y, --yes',
      z
        .boolean()
        .optional()
        .describe(
          'Skip the "Proceed with GitHub secret and variable updates?" confirmation. The plan is still printed. Does not imply --force or --ack-key-reuse.',
        ),
    )
    .option(
      '--ack-key-reuse',
      z
        .boolean()
        .default(false)
        .describe(
          'Acknowledge that --key matches the bearer token inside the existing OPENCODE_AUTH_JSON. Skips the key-reuse confirmation on a TTY; required when stdin is not a TTY and --key is supplied for a repo with existing OPENCODE_AUTH_JSON.',
        ),
    )
    .example('# Preview planned actions without applying any changes (no flags required)')
    .example(`infra ${commandLabel} --dry-run`)
    .example('# Run the interactive onboarding wizard')
    .example(`infra ${commandLabel}`)
    .example('# Interactive, with some values given: only the missing ones are asked')
    .example(
      `infra ${commandLabel} --repo owner/repo --harness opencode --providers anthropic,openai --model openai/gpt-5.4-mini`,
    )
    .example('# Run on a terminal with no prompts at all (every value given, no existing secrets to overwrite)')
    .example(
      `infra ${commandLabel} --repo owner/repo --harness opencode --providers anthropic --key-name my-repo-ci${commandLabel === 'agent setup' ? ' --profile none' : ''} --yes`,
    )
    .example('# Run non-interactively with an existing key (anthropic-only)')
    .example(`infra ${commandLabel} --repo owner/repo --harness opencode --key sk-existing --force`)
    .example('# Enable both providers non-interactively (requires --force and --model)')
    .example(
      `infra ${commandLabel} --repo owner/repo --harness opencode --providers anthropic,openai --model openai/gpt-5.4-mini --key sk-existing --ack-key-reuse --force`,
    )
    .example('# Route a repo to OpenCode Go through the proxy (requires the cliproxy deploy to expose Go models)')
    .example(
      `infra ${commandLabel} --repo owner/repo --harness opencode --providers anthropic,opencode-go --model opencode-go/glm-5.3 --key sk-existing --ack-key-reuse --force`,
    )
    .action(async (options, ctx) => {
      await runSetupCommand(options, {ctx, commandLabel})
    })
}
