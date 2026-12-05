import type {goke} from 'goke'

import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {getScriptLocalDeployArgv} from '../../lib/local-deploy'
import {promptHidden} from '../../lib/prompt-hidden'
import {findRepoRoot} from '../../lib/repo-root'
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
 * operator session: `infra login` and the Keychain helper provide it, and until that command exists nothing does.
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
  dryRun: boolean
}

export function defaultConfigureDeps(): ConfigureDeps {
  return {
    env: process.env,
    repoRoot: () => findRepoRoot(),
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
  }
}

export function resolveConfigureScriptPath(repoRoot: string): string {
  return join(repoRoot, 'apps', 'vault', 'src', 'configure.ts')
}

/** `bun --env-file=/dev/null <script> --token-kind <kind>`: a `.env` in the working directory never reaches the script. */
export function getConfigureCommand(scriptPath: string, kind: ConfigureTokenKind, rotateOidcSecret: boolean): string[] {
  return getScriptLocalDeployArgv(scriptPath, [
    '--token-kind',
    kind,
    ...(rotateOidcSecret ? ['--rotate-oidc-secret'] : []),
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

const NO_OPERATOR_SESSION =
  'A later run needs the operator session (`infra login`), which does not exist yet: only the first run is available. Run `infra vault configure --root` with the init root token, or with a root token recovered from the unseal share.'

async function readRootToken(deps: ConfigureDeps): Promise<TokenResult> {
  if (!deps.isTty) {
    return {
      ok: false,
      message:
        'The root run shows the TOTP seed once, and needs a terminal for the hidden token prompt and for the seed. Run it in a terminal. Nothing was sent.',
    }
  }
  const answer = (await deps.prompt('Root token'))?.trim()
  if (answer === undefined || answer === '') {
    return {ok: false, message: 'No root token was entered. Nothing was sent.'}
  }
  return {ok: true, token: answer}
}

async function resolveToken(options: ConfigureOptions, deps: ConfigureDeps): Promise<TokenResult> {
  if (options.root) return (deps.tokenSources?.root ?? (() => readRootToken(deps)))()
  return (deps.tokenSources?.operator ?? (async () => ({ok: false, message: NO_OPERATOR_SESSION}) as const))()
}

/**
 * Applies the store configuration. The work happens in `apps/vault/src/configure.ts`, run as a child with no `.env`
 * and the filtered environment above; this reads the token and hands it over on stdin, so it is in no argv, no
 * environment and no output. With `--root` it reads the init root token at a hidden prompt, and the script enrols the
 * operator's TOTP (the seed goes to the terminal, never through here) and revokes the root token. Without it, the
 * token comes from the operator session.
 */
export async function vaultConfigureAction(options: ConfigureOptions, deps: ConfigureDeps): Promise<void> {
  // Everything that can be checked without a secret is checked before one is asked for.
  resolveVaultHost(deps.env)
  const scriptPath = resolveConfigureScriptPath(deps.repoRoot())
  if (!deps.exists(scriptPath)) {
    throw new Error(`Configure script not found at expected path: ${scriptPath}`)
  }
  const env = getConfigureEnv(deps.env)
  const kind: ConfigureTokenKind = options.root ? 'root' : 'operator'
  const command = getConfigureCommand(scriptPath, kind, options.rotateOidcSecret)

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
    return
  }

  const result = await resolveToken(options, deps)
  if (!result.ok) throw new Error(result.message)
  if (!TOKEN_SHAPE.test(result.token)) {
    throw new Error('That does not look like a store token. Nothing was sent.')
  }

  const exitCode = await deps.spawn(command, {env, stdin: `${result.token}\n`}).exited
  if (exitCode !== 0) {
    throw new Error(
      `vault configure failed with exit code ${exitCode}. ${
        options.root
          ? 'The root token is revoked only after every step and the enrolment succeeded: if the output above does not say it was revoked, it is still valid. Fix the cause and run it again.'
          : 'Fix the cause and run it again.'
      }`,
    )
  }
}

export function registerVaultConfigure(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault configure',
      "Apply the secret store's configuration from apps/vault/config: auth, policies, SSH roles, host names and login MFA. The first run (--root) also enrols the operator's TOTP and revokes the root token.",
    )
    .option(
      '--root',
      z
        .boolean()
        .default(false)
        .describe(
          'First run: read the init root token at a hidden prompt, apply, show the TOTP seed once on the terminal, then revoke the root token. Also for a root token recovered from the unseal share.',
        ),
    )
    .option(
      '--rotate-oidc-secret',
      z
        .boolean()
        .default(false)
        .describe(
          'Write the OIDC client secret (VAULT_OIDC_CLIENT_SECRET) again even if nothing else changed. OpenBao cannot read it back, so a rotated secret needs this.',
        ),
    )
    .option(
      '--dry-run',
      z.boolean().default(false).describe('Print what would run, with input names and no values, and ask for nothing.'),
    )
    .example('# First run on a freshly initialised store (reads the root token at a hidden prompt)')
    .example('infra vault configure --root')
    .example('# Show the plan without asking for a token')
    .example('infra vault configure --root --dry-run')
    .action(async options => {
      try {
        await vaultConfigureAction(
          {root: options.root, rotateOidcSecret: options.rotateOidcSecret, dryRun: options.dryRun},
          defaultConfigureDeps(),
        )
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
}
