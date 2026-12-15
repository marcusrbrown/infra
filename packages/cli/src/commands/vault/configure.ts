import type {goke} from 'goke'

import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {getScriptLocalDeployArgv} from '../../lib/local-deploy'
import {promptHidden} from '../../lib/prompt-hidden'
import {findRepoRoot} from '../../lib/repo-root'
import {openSession, type ClientDeps} from '../../lib/vault/client'
import {resolveVaultHost} from './host'

declare const process: {
  env: Record<string, string | undefined>
  stdin: {isTTY?: boolean}
  stderr: {isTTY?: boolean}
  exitCode?: number
}

/**
 * The names `vault configure` forwards to `apps/vault/src/configure.ts`: the store's name, and the OIDC client secret it
 * writes into the store. Deliberately absent: the root token, which goes over stdin, any SSH or DigitalOcean credential,
 * and every other name in the operator's environment.
 */
export const VAULT_CONFIGURE_ENV = ['VAULT_HOST', 'VAULT_OIDC_CLIENT_SECRET'] as const

/** A store token: letters, digits and the separators OpenBao uses. Anything else is not handed to the script. */
const TOKEN_SHAPE = /^[\w.-]{8,512}$/

export type ConfigureTokenKind = 'root' | 'operator'

export type TokenResult = {ok: true; token: string} | {ok: false; message: string}

/**
 * Where a token comes from. `root` is the init (or a recovered) root token, read at a hidden prompt. `operator` is the
 * operator session: `infra login` stores it and the Keychain helper releases it after Touch ID (`operatorTokenSource`).
 * The two are separate on purpose: `--root` never falls back to a session, and a run without it never asks for a root token.
 */
export interface TokenSources {
  root?: () => Promise<TokenResult>
  operator?: () => Promise<TokenResult>
}

export interface SpawnedConfigure {
  exited: Promise<number>
}

export interface ConfigureDeps {
  env: Record<string, string | undefined>
  repoRoot: () => string
  exists: (path: string) => boolean
  /** Whether stdin and stderr are a terminal. The first run shows the TOTP seed once, and only a terminal can take it. */
  isTty: boolean
  /** A hidden prompt. `undefined` is a cancel. */
  prompt: (message: string) => Promise<string | undefined>
  /** The script's stdin carries the token; its stdout and stderr go to the operator's terminal. */
  spawn: (command: string[], options: {env: Record<string, string>; stdin: string}) => SpawnedConfigure
  log: (line: string) => void
  tokenSources?: TokenSources
}

export interface ConfigureOptions {
  root: boolean
  rotateOidcSecret: boolean
  /** Revoke the root token, and do nothing else. A separate step, after a login with the TOTP code has worked. */
  revokeRoot: boolean
  /** Destroy the operator's TOTP secret and show a new seed once. For a seed that never arrived. */
  reenrol: boolean
  /** The kill switch: delete every CI role on the GitHub Actions mount, and do nothing else. */
  disableCiRoles: boolean
  dryRun: boolean
}

/**
 * `vault configure` needs `apps/vault` (the script and `config/`), which the published package does not ship. The text
 * is fixed: it is what the operator is told when this runs from anywhere but a checkout.
 */
export const CHECKOUT_ONLY_MESSAGE =
  'vault configure runs from a marcusrbrown/infra checkout: `bun packages/cli/src/cli.ts vault configure …`'

/**
 * The command every hint tells the operator to run: `vault configure` needs `apps/vault`, which the published package
 * does not ship, so a hint never says `infra vault configure`.
 */
const CONFIGURE_COMMAND = 'bun packages/cli/src/cli.ts vault configure'

/** The child exits with this when the root token's state after `--revoke-root` is not known. */
const EXIT_REVOKE_UNKNOWN = 3

/** The child exits with this when the store answered 403 to the supplied token: it was rejected, nothing was sent. */
const EXIT_TOKEN_REJECTED = 4

/** The child exits with this when an operator run applied everything and only the root-only GitHub Actions mount is left. */
const EXIT_CI_MOUNT_PENDING = 5

/**
 * A failure that carries the process exit code to return. Every failure is exit 1 except the two outcomes of
 * `--revoke-root` that an operator's shell has to tell apart: 3 (the root token's state is unknown) and 4 (the supplied
 * token was rejected). The action sets `process.exitCode` from it, as the other commands do.
 */
export class ConfigureExitError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 1) {
    super(message)
    this.exitCode = exitCode
  }
}

const REVOKE_RERUN = `Run \`${CONFIGURE_COMMAND} --revoke-root\` again: a rerun either completes the revoke, or reports that the supplied token was rejected (HTTP 403).`

/**
 * The operator session as a token source: Touch ID, then the Keychain's token for this one run. It goes to the child on
 * stdin like the root token does. In GitHub Actions there is no operator session, and the helper is never called.
 */
export function operatorTokenSource(deps: ClientDeps = {}): () => Promise<TokenResult> {
  return async () => {
    const opened = await openSession({tier: 'operator', command: 'vault configure'}, deps)
    if (!opened.ok) return {ok: false, message: opened.message}
    if (opened.session.kind !== 'store') {
      return {ok: false, message: 'vault configure needs the operator session, which does not exist in GitHub Actions.'}
    }
    return {ok: true, token: opened.session.token}
  }
}

/** `start` is for tests: where the walk up to the workspace root begins. */
export function defaultConfigureDeps(start?: string): ConfigureDeps {
  return {
    env: process.env,
    repoRoot: () => findRepoRoot(start),
    exists: existsSync,
    isTty: process.stdin.isTTY === true && process.stderr.isTTY === true,
    prompt: promptHidden,
    spawn: (command, options) =>
      Bun.spawn(command, {
        env: options.env,
        stdin: new TextEncoder().encode(options.stdin),
        stdout: 'inherit',
        stderr: 'inherit',
      }),
    log: line => {
      console.log(line)
    },
    tokenSources: {operator: operatorTokenSource()},
  }
}

export function resolveConfigureScriptPath(repoRoot: string): string {
  return join(repoRoot, 'apps', 'vault', 'src', 'configure.ts')
}

/** `bun --env-file=/dev/null <script> --token-kind <kind>`: a `.env` in the working directory never reaches the script. */
export function getConfigureCommand(
  scriptPath: string,
  kind: ConfigureTokenKind,
  flags: {rotateOidcSecret?: boolean; revokeRoot?: boolean; reenrol?: boolean; disableCiRoles?: boolean},
): string[] {
  return getScriptLocalDeployArgv(scriptPath, [
    '--token-kind',
    kind,
    ...(flags.rotateOidcSecret === true ? ['--rotate-oidc-secret'] : []),
    ...(flags.revokeRoot === true ? ['--revoke-root'] : []),
    ...(flags.reenrol === true ? ['--reenrol'] : []),
    ...(flags.disableCiRoles === true ? ['--disable-ci-roles'] : []),
  ])
}

/** The process basics and every configure input that is set. The token is not here: it goes over stdin. */
export function getConfigureEnv(source: Record<string, string | undefined>): Record<string, string> {
  const {PATH: path, HOME: home} = source
  if (!path) throw new Error('PATH is required for vault configure')
  if (!home) throw new Error('HOME is required for vault configure')

  const forwarded: Record<string, string> = {}
  for (const name of VAULT_CONFIGURE_ENV) {
    const value = source[name]
    if (value !== undefined && value !== '') forwarded[name] = value
  }
  return {PATH: path, HOME: home, ...forwarded}
}

const NO_OPERATOR_SESSION = `A later run needs the operator session: run \`infra login\` first. For the first run, or after a restore, run \`${CONFIGURE_COMMAND} --root\` with the init root token, or with a root token recovered from the unseal share.`

async function readRootToken(deps: ConfigureDeps, revoking: boolean): Promise<TokenResult> {
  if (!deps.isTty) {
    return {
      ok: false,
      message: revoking
        ? 'Revoking the root token needs a terminal for the hidden token prompt. Run it in a terminal. Nothing was sent.'
        : 'The root run shows the TOTP seed once, and needs a terminal for the hidden token prompt and for the seed. Run it in a terminal. Nothing was sent.',
    }
  }
  const answer = (await deps.prompt('Root token'))?.trim()
  if (answer === undefined || answer === '') {
    return {ok: false, message: 'No root token was entered. Nothing was sent.'}
  }
  return {ok: true, token: answer}
}

async function resolveToken(options: ConfigureOptions, deps: ConfigureDeps): Promise<TokenResult> {
  if (options.root) return (deps.tokenSources?.root ?? (() => readRootToken(deps, options.revokeRoot)))()
  return (deps.tokenSources?.operator ?? (async () => ({ok: false, message: NO_OPERATOR_SESSION}) as const))()
}

/**
 * Applies the store configuration, or revokes the root token. The work happens in `apps/vault/src/configure.ts`, run as
 * a child with no `.env` and the filtered environment above; this reads the token and hands it over on stdin, so it is
 * in no argv, no environment and no output.
 *
 * - `--root`: reads the init root token at a hidden prompt; the script applies, enrols the operator's TOTP (the seed
 *   goes to the terminal, never through here) and leaves the root token valid.
 * - `--root --revoke-root`: reads the root token and revokes it, confirming a 403. It does nothing else.
 * - `--root --reenrol`: as `--root`, destroying the operator's TOTP secret first and showing a new seed once.
 * - neither: the operator session supplies the token.
 *
 * Checkout only: the script and the config are not in the published package.
 */
export async function vaultConfigureAction(options: ConfigureOptions, deps: ConfigureDeps): Promise<void> {
  // Everything that can be checked without a secret is checked before one is asked for.
  if (options.revokeRoot && (options.reenrol || options.rotateOidcSecret)) {
    throw new Error('--revoke-root does nothing else: it cannot be combined with --reenrol or --rotate-oidc-secret.')
  }
  if (options.disableCiRoles && (options.revokeRoot || options.reenrol || options.rotateOidcSecret)) {
    throw new Error(
      '--disable-ci-roles does nothing else: it cannot be combined with --revoke-root, --reenrol or --rotate-oidc-secret.',
    )
  }
  // --revoke-root reads the root token itself, so it needs no --root beside it.
  if (options.revokeRoot && !options.root) options = {...options, root: true}
  if (options.reenrol && !options.root) {
    throw new Error('--reenrol needs --root: only the root token may destroy a TOTP secret.')
  }
  resolveVaultHost(deps.env)
  let scriptPath: string
  try {
    scriptPath = resolveConfigureScriptPath(deps.repoRoot())
  } catch {
    throw new Error(CHECKOUT_ONLY_MESSAGE)
  }
  if (!deps.exists(scriptPath)) throw new Error(CHECKOUT_ONLY_MESSAGE)
  // The revocation and the kill switch apply nothing, so they forward no OIDC client secret.
  const env = getConfigureEnv(
    options.revokeRoot || options.disableCiRoles ? {...deps.env, VAULT_OIDC_CLIENT_SECRET: undefined} : deps.env,
  )
  const kind: ConfigureTokenKind = options.root ? 'root' : 'operator'
  const command = getConfigureCommand(scriptPath, kind, options)

  if (options.dryRun) {
    deps.log('Dry run: vault configure')
    deps.log(`- script: ${scriptPath}`)
    deps.log(`- command: ${command.slice(1).join(' ')}`)
    // Names only: a value is never printed.
    deps.log(`- inputs set: ${VAULT_CONFIGURE_ENV.filter(name => name in env).join(', ')}`)
    deps.log(
      options.root
        ? '- token: the root token, read at a hidden prompt and passed on stdin'
        : '- token: the operator session, passed on stdin',
    )
    if (options.revokeRoot) deps.log('- does: revoke the root token (revoke-self) and confirm a 403. Nothing else.')
    if (options.disableCiRoles) {
      deps.log('- does: delete every role on auth/github-actions, then check the list is empty. Nothing else.')
      deps.log('- next: `infra auth revoke-all` ends the CI tokens already issued.')
    }
    return
  }

  // The secret is written into the OIDC client config, which OpenBao never returns. A first run and a rotation write it,
  // so they need it before any token is asked for. A later run needs it only when the script finds the config drifted,
  // and then says so itself, with nothing written.
  if (
    ((options.root && !options.revokeRoot && !options.disableCiRoles) || options.rotateOidcSecret) &&
    (env.VAULT_OIDC_CLIENT_SECRET ?? '').trim() === ''
  ) {
    throw new Error(
      `${options.rotateOidcSecret ? '--rotate-oidc-secret' : '--root'} needs VAULT_OIDC_CLIENT_SECRET: it is the secret being written to the OIDC client config, and the store cannot return it. Nothing was sent.`,
    )
  }

  const result = await resolveToken(options, deps)
  if (!result.ok) throw new Error(result.message)
  if (!TOKEN_SHAPE.test(result.token)) {
    throw new Error('That does not look like a store token. Nothing was sent.')
  }

  const exitCode = await deps.spawn(command, {env, stdin: `${result.token}\n`}).exited
  // On success the child has already said, as its last lines, that a root run leaves the root token valid.
  if (exitCode === 0) return

  // The script prints its own definitive line for every outcome, and the terminal shows it. This says nothing about the
  // state of the token beyond that: the exit code alone does not prove "still valid", "revoked" or anything else.
  if (options.revokeRoot) {
    if (exitCode === EXIT_REVOKE_UNKNOWN) {
      throw new ConfigureExitError(
        `vault configure --revoke-root: exit code ${exitCode}, the outcome is unknown, as the message above says. ${REVOKE_RERUN}`,
        EXIT_REVOKE_UNKNOWN,
      )
    }
    if (exitCode === EXIT_TOKEN_REJECTED) {
      // The script's own line says the supplied token was rejected and nothing was sent. Nothing is added about the real token.
      throw new ConfigureExitError(
        `vault configure --revoke-root: exit code ${exitCode}, the supplied token was rejected, as the message above says: see the message above for what it means.`,
        EXIT_TOKEN_REJECTED,
      )
    }
    if (exitCode !== 1) {
      // A signal (above 128) or a crash can come after the revoke request was sent: no line from the script says what happened.
      throw new ConfigureExitError(
        `vault configure --revoke-root ended unexpectedly (exit code ${exitCode}) without a final answer, so the root token's state is unknown. ${REVOKE_RERUN}`,
        EXIT_REVOKE_UNKNOWN,
      )
    }
  }
  if (!options.revokeRoot && exitCode === EXIT_CI_MOUNT_PENDING) {
    // Still a failing run (exit 1), but the configuration was applied: say so, and what is left.
    throw new ConfigureExitError(
      `vault configure: the configuration was applied. The GitHub Actions mount still needs a root run: \`${CONFIGURE_COMMAND} --root\`.`,
    )
  }
  throw new Error(
    `vault configure${options.revokeRoot ? ' --revoke-root' : ''} failed (exit code ${exitCode}): see the message above, fix the cause and run it again.`,
  )
}

/** `makeDeps` is for tests, which replace the child process; the CLI passes nothing. */
export function registerVaultConfigure(
  cli: ReturnType<typeof goke>,
  makeDeps: () => ConfigureDeps = defaultConfigureDeps,
): void {
  cli
    .command(
      'vault configure',
      "Apply the secret store's configuration from apps/vault/config: auth, policies, SSH roles, host names and login MFA. Runs from a marcusrbrown/infra checkout only (`bun packages/cli/src/cli.ts vault configure ...`): the published package does not ship apps/vault. The first run (--root) also enrols the operator's TOTP and leaves the root token valid; revoking it is a separate step (--revoke-root). Exit codes: 0 success; 1 failure (any other, including a token that is valid but not root); 3 --revoke-root: the root token's state is unknown (also a signal or an unexpected exit of the script); 4 --revoke-root: the supplied token was rejected (HTTP 403), which proves nothing about the real root token. An operator run that applied everything and left only the root-only GitHub Actions mount also exits 1, with its own message.",
    )
    .option(
      '--root',
      z
        .boolean()
        .default(false)
        .describe(
          'First run: read the init root token at a hidden prompt, apply, and show the TOTP seed once on the terminal. The root token is NOT revoked: do that with --revoke-root once `infra login` works with the TOTP code. Also for a root token recovered from the unseal share.',
        ),
    )
    .option(
      '--revoke-root',
      z
        .boolean()
        .default(false)
        .describe(
          'Read the root token at a hidden prompt, revoke it (revoke-self) and confirm a 403. Does nothing else, and needs no --root beside it. It is safe to run again: a rerun completes the revoke, or reports that the supplied token was rejected (HTTP 403) and exits 4, which proves nothing about the real root token (it may be a mistyped token).',
        ),
    )
    .option(
      '--reenrol',
      z
        .boolean()
        .default(false)
        .describe(
          "With --root: destroy the operator's TOTP secret, then generate a new one and show the seed once. For a first run whose seed never arrived.",
        ),
    )
    .option(
      '--rotate-oidc-secret',
      z
        .boolean()
        .default(false)
        .describe(
          'Write the OIDC client secret (VAULT_OIDC_CLIENT_SECRET, required with this flag) again even if nothing else changed. OpenBao cannot read it back, so a rotated secret needs this.',
        ),
    )
    .option(
      '--disable-ci-roles',
      z
        .boolean()
        .default(false)
        .describe(
          'The CI kill switch, first half: delete every role on the auth/github-actions mount (operator session, or --root) and check the list is empty. No new CI login can succeed afterwards. Run `infra auth revoke-all` next to end the CI tokens already issued. Re-create the roles with a normal `vault configure`. Does nothing else, needs no VAULT_OIDC_CLIENT_SECRET, and is safe to run again. Disabling the mount itself is break-glass and not done here.',
        ),
    )
    .option(
      '--dry-run',
      z.boolean().default(false).describe('Print what would run, with input names and no values, and ask for nothing.'),
    )
    .example('# First run on a freshly initialised store (reads the root token at a hidden prompt)')
    .example('bun packages/cli/src/cli.ts vault configure --root')
    .example('# Later, once `infra login` works with the TOTP code')
    .example('bun packages/cli/src/cli.ts vault configure --revoke-root')
    .example('# The seed never arrived: destroy it and make a new one')
    .example('bun packages/cli/src/cli.ts vault configure --root --reenrol')
    .example('# Stop new CI logins (delete the CI roles), then end the CI tokens already issued')
    .example('bun packages/cli/src/cli.ts vault configure --disable-ci-roles')
    .example('bun packages/cli/src/cli.ts auth revoke-all')
    .example('# Show the plan without asking for a token')
    .example('bun packages/cli/src/cli.ts vault configure --root --dry-run')
    .action(async options => {
      try {
        await vaultConfigureAction(
          {
            root: options.root,
            rotateOidcSecret: options.rotateOidcSecret,
            revokeRoot: options.revokeRoot,
            reenrol: options.reenrol,
            disableCiRoles: options.disableCiRoles,
            dryRun: options.dryRun,
          },
          makeDeps(),
        )
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = error instanceof ConfigureExitError ? error.exitCode : 1
      }
    })
}
