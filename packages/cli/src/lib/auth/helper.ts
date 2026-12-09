import {existsSync, mkdirSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join, resolve} from 'node:path'

/**
 * Wrapper around the Touch ID helper (`packages/cli/native/touchid-helper/main.swift`).
 *
 * The helper owns a legacy-keychain item whose ACL trusts only the helper binary, and runs Touch ID before it
 * releases the item. This module builds the helper on first use (Xcode Command Line Tools, ad-hoc signature),
 * caches the build under `~/.local/share/infra/touchid-helper/<source hash>/`, invokes the four verbs, and maps the
 * helper's exit codes to a discriminated union. No caller gets the operator token except through `release`.
 *
 * The token moves over pipes only: stdin for `store`, stdout for `release`. It is never in argv or the environment,
 * and it is never kept past the call that returns it.
 */

// ── Outcomes ──────────────────────────────────────────────────────────────────

/**
 * Why a verb did not do its job. The first group are the helper's own refusals and each maps to one exit code. The
 * second group never reached the helper or left it in an unexpected state. `session-changed` is the session store's own:
 * a release that finished after the session it released was cleared or replaced.
 */
export type HelperFailureKind =
  | 'denied'
  | 'cancelled'
  | 'no-biometry'
  | 'no-gui-session'
  | 'screen-locked'
  | 'no-session'
  | 'not-trusted'
  | 'session-unusable'
  | 'session-changed'
  | 'keychain-error'
  | 'usage'
  | 'helper-error'
  | 'unsupported-platform'
  | 'build-failed'
  | 'timed-out'

export interface HelperFailure {
  readonly kind: HelperFailureKind
  /** Operator-facing text. Never contains the token. */
  readonly message: string
}

/** Refusals to ask or to answer the presence question. A caller stops its command on any of these. */
const PRESENCE_REFUSALS = ['denied', 'cancelled', 'no-biometry', 'no-gui-session', 'screen-locked'] as const
export type PresenceRefusalKind = (typeof PRESENCE_REFUSALS)[number]

export function isPresenceRefusal(failure: HelperFailure): failure is HelperFailure & {kind: PresenceRefusalKind} {
  return (PRESENCE_REFUSALS as readonly string[]).includes(failure.kind)
}

/**
 * The stored session is absent, belongs to another helper build, or is not in the format this CLI reads (an item from
 * before origins were recorded, or a damaged one): only a fresh `infra login` helps.
 */
export function needsLogin(failure: HelperFailure): boolean {
  return failure.kind === 'no-session' || failure.kind === 'not-trusted' || failure.kind === 'session-unusable'
}

export type ConfirmOutcome = {ok: true} | {ok: false; failure: HelperFailure}
export type ReleaseOutcome = {ok: true; token: string} | {ok: false; failure: HelperFailure}
export type BuildOutcome = {ok: true; path: string; built: boolean} | {ok: false; failure: HelperFailure}

/** The helper's exit codes. Mirrors `Failure` in main.swift. */
export const HELPER_EXIT = {
  ok: 0,
  usage: 2,
  denied: 10,
  cancelled: 11,
  noBiometry: 12,
  noGuiSession: 13,
  screenLocked: 14,
  other: 19,
  notFound: 20,
  keychain: 21,
  notTrusted: 22,
} as const

const EXIT_KIND: ReadonlyMap<number, HelperFailureKind> = new Map([
  [HELPER_EXIT.usage, 'usage'],
  [HELPER_EXIT.denied, 'denied'],
  [HELPER_EXIT.cancelled, 'cancelled'],
  [HELPER_EXIT.noBiometry, 'no-biometry'],
  [HELPER_EXIT.noGuiSession, 'no-gui-session'],
  [HELPER_EXIT.screenLocked, 'screen-locked'],
  [HELPER_EXIT.other, 'helper-error'],
  [HELPER_EXIT.notFound, 'no-session'],
  [HELPER_EXIT.keychain, 'keychain-error'],
  [HELPER_EXIT.notTrusted, 'not-trusted'],
])

const KIND_MESSAGE: Readonly<Record<HelperFailureKind, string>> = {
  denied: 'Touch ID did not recognise the fingerprint.',
  cancelled: 'Touch ID was cancelled.',
  'no-biometry': 'Touch ID is not available on this Mac (no sensor, no enrolled finger, or locked out).',
  'no-gui-session':
    "No graphical login session: the helper will not ask for Touch ID from an SSH or background session. Run the command from a terminal on the Mac's own desktop.",
  'screen-locked': 'The screen is locked. Unlock it and try again.',
  'no-session': 'No operator session is stored for this build of infra. Run `infra login`.',
  'not-trusted': 'The stored session belongs to another build of the Touch ID helper. Run `infra login`.',
  'session-unusable':
    'The stored session is not in the format this CLI reads (it predates recorded origins, or it is damaged), so it was not used. Run `infra login`.',
  'session-changed':
    'The operator session was replaced or cleared while Touch ID was pending, so the session it released was not used. Run the command again.',
  'keychain-error': 'The Keychain refused the request.',
  usage: 'The Touch ID helper rejected its arguments.',
  'helper-error': 'The Touch ID helper failed.',
  'unsupported-platform': 'The Touch ID helper needs macOS.',
  'build-failed': 'Could not build the Touch ID helper.',
  'timed-out': 'The Touch ID helper did not finish in time.',
}

// ── Process boundary ──────────────────────────────────────────────────────────

export interface SpawnOptions {
  /** Bytes for the child's stdin. Absent means stdin is closed. */
  stdin?: string
  /** The complete child environment. Nothing is inherited. */
  env: Record<string, string>
  cwd?: string
  timeoutMs: number
}

export interface SpawnResult {
  /** `null` when a signal ended the child. */
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type SpawnFn = (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult>

/** Real spawn. Throws when the executable does not exist (ENOENT). */
export const bunSpawn: SpawnFn = async (argv, options) => {
  const proc = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill()
  }, options.timeoutMs)
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return {exitCode: proc.signalCode === null ? exitCode : null, stdout, stderr, timedOut}
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The marker a test run carries. The test preload (`src/test-preload.ts`) sets it to `1`, and a test child process
 * inherits it. It is deliberately not `NODE_ENV`: a real CLI run with `NODE_ENV=test` in its environment is still a real
 * CLI run and must reach the helper.
 */
export const UNDER_BUN_TEST_ENV = 'INFRA_UNDER_BUN_TEST'

/**
 * True when the process is a `bun test` run: the preload's marker is set, or the entry point is a test file (which holds
 * even in a run that skipped the preload). Neither can be true of the real CLI.
 */
export function isBunTestRun(env: Record<string, string | undefined> = process.env, main: string = Bun.main): boolean {
  return env[UNDER_BUN_TEST_ENV] === '1' || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(main)
}

/**
 * The fail-safe: the real helper binary must never run from a test, because on macOS it raises a Touch ID prompt and
 * reads the operator's Keychain. A test supplies a fake `spawn`, or builds the `test` variant (whose overrides stand
 * in for the verdict and a temporary keychain, and which refuses to run without them). Anything else throws.
 */
function assertHelperMayRun(realSpawn: boolean, variant: HelperVariant): void {
  if (realSpawn && variant === 'production' && isBunTestRun()) {
    throw new Error(
      'The Touch ID helper is not run under bun test: it would prompt the operator and read the real Keychain. ' +
        'Inject a fake session store, a fake `spawn`, or a test-variant helper.',
    )
  }
}

// ── Build ─────────────────────────────────────────────────────────────────────

export type HelperVariant = 'production' | 'test'

/** The compile-time flag that adds the verdict, keychain and session overrides. Production never passes it. */
export const TEST_HOOKS_FLAG = 'INFRA_TEST_HOOKS'

const HELPER_BASENAME = 'infra-touchid-helper'
const CODESIGN_IDENTIFIER_PREFIX = 'dev.mrbrown.'
const SWIFT_FLAGS = ['-O', '-swift-version', '5', '-suppress-warnings'] as const
const SWIFT_FRAMEWORKS = [
  '-framework',
  'Security',
  '-framework',
  'LocalAuthentication',
  '-framework',
  'CoreGraphics',
] as const
const BUILD_TIMEOUT_MS = 300_000
const VERB_TIMEOUT_MS = 120_000
const CLT_HINT = 'Install the Xcode Command Line Tools with `xcode-select --install`, then run the command again.'

/** Everything that decides what the compiler produces. A change here must change the cache key. */
function buildRecipe(variant: HelperVariant): {outputName: string; flags: readonly string[]} {
  const flags = variant === 'test' ? ['-D', TEST_HOOKS_FLAG] : []
  const outputName = variant === 'test' ? `${HELPER_BASENAME}-test` : HELPER_BASENAME
  return {outputName, flags}
}

function sha256Hex(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex')
}

/** The cache key: the source plus the recipe, so editing either rebuilds. */
export function helperBuildKey(source: string, variant: HelperVariant): string {
  const {flags, outputName} = buildRecipe(variant)
  const recipe = JSON.stringify([variant, outputName, flags, SWIFT_FLAGS, SWIFT_FRAMEWORKS])
  return sha256Hex(`${recipe}\u0000${source}`).slice(0, 16)
}

export function defaultCacheRoot(home: string = homedir()): string {
  return join(home, '.local', 'share', 'infra', 'touchid-helper')
}

/**
 * Where the Swift source lives: the repo checkout (`packages/cli/native/...`, from `src/lib/auth/`) or the installed
 * package (`native/...` beside `dist/`, from `dist/cli.js`). `package.json` `files` ships the second.
 */
export function resolveHelperSourcePath(dir: string = import.meta.dir): string | undefined {
  const candidates = [
    resolve(dir, '..', '..', '..', 'native', 'touchid-helper', 'main.swift'),
    resolve(dir, '..', 'native', 'touchid-helper', 'main.swift'),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

function failure(kind: HelperFailureKind, detail?: string): {ok: false; failure: HelperFailure} {
  const base = KIND_MESSAGE[kind]
  return {ok: false, failure: {kind, message: detail === undefined || detail === '' ? base : `${base} ${detail}`}}
}

function pickEnv(source: Record<string, string | undefined>, names: readonly string[]): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of names) {
    const value = source[name]
    if (value !== undefined && value !== '') picked[name] = value
  }
  return picked
}

function lastLines(text: string, count: number, maxLength: number): string {
  return text.trim().split('\n').slice(-count).join(' ').slice(-maxLength)
}

function requireText(value: string, what: string): {ok: false; failure: HelperFailure} | undefined {
  return value.trim() === '' ? failure('usage', `${what} is empty.`) : undefined
}

// ── Options ───────────────────────────────────────────────────────────────────

interface CommonOptions {
  platform?: NodeJS.Platform
  spawn?: SpawnFn
  /** Where builds are cached. Defaults to `~/.local/share/infra/touchid-helper`. */
  cacheRoot?: string
  /** Reads the Swift source. Defaults to the shipped `main.swift`. */
  readSource?: () => string | Promise<string>
  /** Source of PATH, HOME and the SSH signals. Defaults to `process.env`. */
  env?: Record<string, string | undefined>
}

/**
 * The production variant takes no overrides. The test variant is the only one that can carry the override
 * environment, so a production helper cannot be handed a verdict.
 */
export type TouchIdHelperOptions =
  | (CommonOptions & {variant?: 'production'})
  | (CommonOptions & {variant: 'test'; testEnv: Readonly<Record<string, string>>})

export interface TouchIdHelper {
  /** Builds the helper when the cache has no build for the current source, and reports its path. */
  ensureBuilt: () => Promise<BuildOutcome>
  /** Stores the token, replacing this build's item. The token goes over stdin. */
  store: (token: string) => Promise<ConfirmOutcome>
  /** Touch ID, then the token. The reason is shown on the prompt and is mandatory. */
  release: (reason: string) => Promise<ReleaseOutcome>
  /** Touch ID only. Releases nothing. */
  confirm: (reason: string) => Promise<ConfirmOutcome>
  /** Deletes this build's item. Safe to repeat. */
  clear: () => Promise<ConfirmOutcome>
}

// Names the build needs from the caller's environment. SSH_* are passed on so the helper's extra signal can fire.
const BUILD_ENV_NAMES = ['PATH', 'HOME', 'TMPDIR', 'DEVELOPER_DIR', 'SDKROOT'] as const
const RUN_ENV_NAMES = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'] as const

// ── Wrapper ───────────────────────────────────────────────────────────────────

export function createTouchIdHelper(options: TouchIdHelperOptions = {}): TouchIdHelper {
  const platform = options.platform ?? process.platform
  const spawn = options.spawn ?? bunSpawn
  const callerEnv = options.env ?? process.env
  const cacheRoot = options.cacheRoot ?? defaultCacheRoot(callerEnv.HOME ?? homedir())
  const variant: HelperVariant = options.variant ?? 'production'
  const testEnv = options.variant === 'test' ? options.testEnv : {}
  const readSource =
    options.readSource ??
    (async () => {
      const path = resolveHelperSourcePath()
      if (path === undefined) throw new Error('main.swift is not in the package')
      return Bun.file(path).text()
    })

  let building: Promise<BuildOutcome> | undefined

  async function build(): Promise<BuildOutcome> {
    if (platform !== 'darwin') return failure('unsupported-platform')

    let source: string
    try {
      source = await readSource()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return failure('build-failed', `The helper source is missing (${detail}). Reinstall @marcusrbrown/infra.`)
    }

    const {outputName, flags} = buildRecipe(variant)
    const key = helperBuildKey(source, variant)
    const target = join(cacheRoot, key, outputName)
    if (existsSync(target)) return {ok: true, path: target, built: false}

    const stageDir = join(cacheRoot, `.staging-${process.pid}-${crypto.randomUUID().slice(0, 8)}`)
    const buildEnv = pickEnv(callerEnv, BUILD_ENV_NAMES)
    try {
      mkdirSync(stageDir, {recursive: true, mode: 0o700})
      const sourcePath = join(stageDir, 'main.swift')
      const outputPath = join(stageDir, outputName)
      // Compile the text that was hashed, not whatever the file holds a moment later.
      writeFileSync(sourcePath, source, {mode: 0o600})

      const compile = await spawn(
        ['swiftc', ...SWIFT_FLAGS, ...flags, sourcePath, '-o', outputPath, ...SWIFT_FRAMEWORKS],
        {env: buildEnv, cwd: stageDir, timeoutMs: BUILD_TIMEOUT_MS},
      )
      if (compile.exitCode !== 0) {
        return failure('build-failed', `${CLT_HINT} Compiler said: ${lastLines(compile.stderr, 4, 400) || 'nothing'}`)
      }
      const sign = await spawn(
        [
          'codesign',
          '--force',
          '--sign',
          '-',
          '--identifier',
          `${CODESIGN_IDENTIFIER_PREFIX}${outputName}`,
          outputPath,
        ],
        {env: buildEnv, cwd: stageDir, timeoutMs: BUILD_TIMEOUT_MS},
      )
      if (sign.exitCode !== 0) {
        return failure('build-failed', `Ad-hoc signing failed: ${lastLines(sign.stderr, 3, 300) || 'nothing'}`)
      }
      if (!existsSync(outputPath)) return failure('build-failed', 'The compiler produced no executable.')

      try {
        renameSync(stageDir, join(cacheRoot, key))
      } catch (error) {
        // A concurrent run published the same build first. Theirs is as good as ours.
        if (!existsSync(target)) throw error
      }
      return {ok: true, path: target, built: true}
    } catch (error) {
      // swiftc or codesign missing entirely surfaces here as a spawn error.
      const detail = error instanceof Error ? error.message : String(error)
      return failure('build-failed', `${CLT_HINT} (${detail})`)
    } finally {
      rmSync(stageDir, {recursive: true, force: true})
    }
  }

  function ensureBuilt(): Promise<BuildOutcome> {
    // A failed build is retried by the next call; only a success is remembered.
    building ??= build().then(outcome => {
      if (!outcome.ok) building = undefined
      return outcome
    })
    return building
  }

  async function invoke(
    args: readonly string[],
    stdin?: string,
  ): Promise<{ok: true; stdout: string} | {ok: false; failure: HelperFailure}> {
    assertHelperMayRun(spawn === bunSpawn, variant)
    const built = await ensureBuilt()
    if (!built.ok) return built

    let result: SpawnResult
    try {
      result = await spawn([built.path, ...args], {
        stdin,
        env: {...pickEnv(callerEnv, RUN_ENV_NAMES), ...testEnv},
        timeoutMs: VERB_TIMEOUT_MS,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return failure('helper-error', `Could not start it (${detail}).`)
    }

    if (result.timedOut) return failure('timed-out')
    if (result.exitCode === null) return failure('helper-error', 'It was stopped by a signal.')
    if (result.exitCode === HELPER_EXIT.ok) return {ok: true, stdout: result.stdout}

    const kind = EXIT_KIND.get(result.exitCode)
    if (kind === undefined) return failure('helper-error', `Unexpected exit code ${result.exitCode}.`)
    // The helper's stderr is a single line naming the refusal. It never carries the token.
    const detail = kind === 'keychain-error' || kind === 'helper-error' ? lastLines(result.stderr, 1, 200) : ''
    return failure(kind, detail)
  }

  return {
    ensureBuilt,
    async store(token) {
      const empty = requireText(token, 'The token')
      if (empty !== undefined) return empty
      const outcome = await invoke(['store'], token)
      return outcome.ok ? {ok: true} : outcome
    },
    async release(reason) {
      const empty = requireText(reason, 'The reason')
      if (empty !== undefined) return empty
      const outcome = await invoke(['release', '--reason', reason])
      if (!outcome.ok) return outcome
      // Exit 0 with nothing on stdout is not a release.
      return outcome.stdout === ''
        ? failure('helper-error', 'It reported success but released nothing.')
        : {ok: true, token: outcome.stdout}
    },
    async confirm(reason) {
      const empty = requireText(reason, 'The reason')
      if (empty !== undefined) return empty
      const outcome = await invoke(['confirm', '--reason', reason])
      // Whatever the helper printed is dropped: confirm releases nothing.
      return outcome.ok ? {ok: true} : outcome
    },
    async clear() {
      const outcome = await invoke(['clear'])
      return outcome.ok ? {ok: true} : outcome
    },
  }
}
