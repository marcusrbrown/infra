import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {FetchFn, VaultReply} from '../../lib/vault/client'

import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {z} from 'zod'

import {CERT_APPS} from '../../lib/cert-hosts'
import {createTransport} from '../../lib/vault/client'
import {loadInputManifest} from '../../lib/vault/input-manifest'
import {resolveCommandInputs} from '../../lib/vault/resolve-inputs'

declare const process: {
  env: Record<string, string | undefined>
  stdout: {write: (text: string) => void}
  stderr: {write: (text: string) => void}
}

/**
 * `infra ci exec --app <app> -- <command>`: runs an app's deploy command inside a GitHub Actions job with the inputs the
 * store holds for it (docs/plans/2026-12-11-001-feat-vault-ci-gateway-oidc-plan.md).
 *
 * The job logs in to `auth/github-actions` as itself: it asks GitHub for an ID token for the store's one audience, in
 * this process, and trades it for a service token of the role named for the app. The role binds the repository, the
 * Environment, `main`, the router and the called workflow, so only that job's run is let in. The service token reads the
 * records the manifest declares for `deploy:<app>` (one read each; `--command build` reads `build:<app>` instead: KeeWeb
 * builds with a secret before it deploys, and each of its steps logs in on its own) and ends itself with `revoke-self`, before the command
 * starts: its minute-long life could not outlast a deploy, so the end of the run is not the place to revoke it.
 *
 * Every value read is masked in the run log, line by line, before the command starts. The command gets exactly the
 * declared names, the fixed runtime allowlist and the declared names that are not from the store (a workflow's own
 * derived values, such as an image digest, which the step passes in). Nothing is written to `$GITHUB_ENV`, a step output
 * or a summary, and no credential (the ID token request, the ID token, the service token) is given to the command.
 *
 * `<APP>_SSH_KEY` is required here when the deploy declares it, though the manifest keeps it optional: the job has no
 * agent and no certificate. Any failure stops the run before the command starts: the message names the cause and never a value, and a revoke the
 * store does not confirm (refused or unreachable) is one: a token that may be alive is not carried through a deploy. There
 * is no fallback to a GitHub secret.
 *
 * CLI-only: it reads secrets. It is not an MCP tool.
 */

/** The one audience the store's CI mount accepts (`apps/vault/config/auth/github-actions.json`, pinned by a test). */
export const CI_AUDIENCE = 'https://vault.fro.bot/github-actions'
/** The store the ID token is good for. Fixed, never `VAULT_HOST`: the token is a bearer credential for this audience only. */
const CI_ORIGIN = new URL(CI_AUDIENCE).origin
const LOGIN_PATH = 'auth/github-actions/login'
const REVOKE_SELF_PATH = 'auth/token/revoke-self'
/**
 * What the command may inherit from the step, besides what it declares. The umami deploy reads PATH (to find `ssh` and
 * `docker`'s client) and HOME (`~/.ssh/known_hosts`) and no `GITHUB_*` name. An app that needs another one adds it here
 * with its own change, so the list stays a decision and not a default.
 */
export const CI_RUNTIME_ENV = ['PATH', 'HOME'] as const
/**
 * What one app's deploy also reads from the step, by app: the dashboard release inputs its workflow passes, and the runner's
 * step-output file, which its deploy writes `shipped=true` to so the audit PR step runs. None of them is a store value or a
 * credential, and no other app gets them. A name here is passed only when the step sets it.
 */
export const CI_APP_RUNTIME_ENV: Readonly<Record<string, readonly string[]>> = {
  dashboard: ['DEPLOY_VERSION', 'DEPLOY_DIGEST', 'GITHUB_OUTPUT'],
  // The KeeWeb build throws when `CI` is set and the Dropbox secret is empty. The flag is the runner's own, never a secret.
  keeweb: ['CI'],
}
/**
 * The two steps of one app's job that read the store: the `deploy` (the default) and, for an app that builds with a secret
 * before it deploys (KeeWeb: the Dropbox secret goes into `dist/config.json`), the `build`. Each is its own login, its own
 * declared names (`build:<app>`, `deploy:<app>`) and its own revoke. Both steps log in with the same job identity and read the
 * whole record, so the split filters only the environment of the child each one starts: it is not a credential boundary.
 */
export const CI_COMMANDS = ['deploy', 'build'] as const
export type CiCommand = (typeof CI_COMMANDS)[number]
const isCiCommand = (value: string): value is CiCommand => (CI_COMMANDS as readonly string[]).includes(value)
const DEFAULT_TIMEOUT_MS = 15_000
const APP = /^[a-z][a-z\d-]*$/

export interface SpawnedChild {
  exited: Promise<number>
}

export interface CiExecDeps {
  env?: Record<string, string | undefined> | undefined
  fetch?: FetchFn | undefined
  manifest?: InputManifest | undefined
  /** Starts the command. Its environment is the whole of what the command sees. */
  spawn?: ((argv: string[], options: {env: Record<string, string>}) => SpawnedChild) | undefined
  /** One line to the run log (stdout): workflow commands and the accessor line. */
  out?: ((line: string) => void) | undefined
  /** The bound on each request, to GitHub and to the store. Default 15 seconds. */
  timeoutMs?: number | undefined
}

export interface CiExecRequest {
  app: string
  /** `deploy` (the default) or `build`: which declared set of the app's inputs this step reads. */
  command?: string | undefined
  /** What follows `--`: the command and its arguments. */
  argv: readonly string[]
}

export type CiExecResult = {ok: true; exitCode: number} | {ok: false; message: string}

const fail = (message: string): CiExecResult => ({ok: false, message})

/** A workflow command carries its text escaped: `%`, carriage return and line feed (the toolkit's `escapeData`). */
export function escapeData(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

/**
 * The `::add-mask::` lines for a set of values: one per line of each value, and one per trimmed line when trimming changes
 * it (the runner masks the exact text). A blank line is never masked, or every blank in the log would hide.
 */
function maskLines(values: readonly string[]): string[] {
  const lines = new Set<string>()
  for (const value of values) {
    for (const line of value.split(/\r\n|\n|\r/)) {
      for (const candidate of [line, line.trim()]) if (candidate !== '') lines.add(candidate)
    }
  }
  return [...lines].map(line => `::add-mask::${escapeData(line)}`)
}

const NO_FALLBACK = 'The deploy stops here: nothing falls back to a GitHub secret.'

async function requestIdToken(
  env: Record<string, string | undefined>,
  fetchFn: FetchFn,
  timeoutMs: number,
): Promise<{ok: true; jwt: string} | {ok: false; message: string}> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (url === undefined || url === '' || bearer === undefined || bearer === '') {
    return {
      ok: false,
      message:
        'GitHub gave this step no ID token request (ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN are unset): the deploy job needs `permissions: id-token: write`, and the router job that calls it must grant it. Nothing was run.',
    }
  }
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return {
      ok: false,
      message: 'ACTIONS_ID_TOKEN_REQUEST_URL is not a URL, so no ID token was requested. Nothing was run.',
    }
  }
  if (target.protocol !== 'https:') {
    return {
      ok: false,
      message:
        'ACTIONS_ID_TOKEN_REQUEST_URL is not an https URL, so the request bearer was not sent and no ID token was requested. Nothing was run.',
    }
  }
  target.searchParams.set('audience', CI_AUDIENCE)
  let response: Response
  try {
    response = await fetchFn(target, {
      method: 'GET',
      headers: {authorization: `bearer ${bearer}`, accept: 'application/json'},
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    })
  } catch {
    return {
      ok: false,
      message: `The ID token request to GitHub could not be completed within ${Math.round(timeoutMs / 1000)} seconds. Nothing was run.`,
    }
  }
  if (response.status !== 200) {
    return {ok: false, message: `GitHub answered HTTP ${response.status} to the ID token request. Nothing was run.`}
  }
  let value: unknown
  try {
    value = ((await response.json()) as {value?: unknown} | null)?.value
  } catch {
    value = undefined
  }
  if (typeof value !== 'string' || value === '') {
    return {ok: false, message: 'GitHub answered the ID token request with no ID token. Nothing was run.'}
  }
  return {ok: true, jwt: value}
}

function loginFailure(reply: VaultReply, app: string): string {
  if (reply.kind === 'unreachable') {
    return `The store could not be reached (vault.fro.bot), so the deploy has no inputs. Check \`infra vault status\`. ${NO_FALLBACK}`
  }
  if (reply.status === 503) {
    return `The store is sealed. Unseal it with \`infra vault unseal\`, then run the deploy again. ${NO_FALLBACK}`
  }
  return `The store refused the login (HTTP ${reply.status}) for role ${app}: this run's claims do not match the role, or the role is not applied (run \`vault configure\`), or CI sign-in was switched off. ${NO_FALLBACK}`
}

const READ_FAILURE = {
  denied:
    'the store refused the read (the role has no grant on it, or the token was revoked or used up). Apply the CI policy with `vault configure`',
  unreachable: 'the store could not be reached',
  unexpected: 'the store gave an unexpected answer (is it sealed? check `infra vault status`)',
} as const

/** The declared names that hold no value, by record, as a sentence. */
function missingSentence(missing: string[], manifest: InputManifest): string {
  return missing.map(name => `${name} (${manifest.inputs[name]?.record ?? 'the step'})`).join(', ')
}

function runtimeEnv(env: Record<string, string | undefined>, app: string): Record<string, string> {
  const base: Record<string, string> = {}
  for (const name of [...CI_RUNTIME_ENV, ...(CI_APP_RUNTIME_ENV[app] ?? [])]) {
    const value = env[name]
    if (value !== undefined && value !== '') base[name] = value
  }
  base.PATH ??= '/usr/bin:/bin'
  base.HOME ??= '/tmp'
  return base
}

export async function runCiExec(request: CiExecRequest, deps: CiExecDeps = {}): Promise<CiExecResult> {
  const env = deps.env ?? process.env
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchFn: FetchFn = deps.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const {app, argv} = request
  const kind = request.command ?? 'deploy'

  if (env.GITHUB_ACTIONS !== 'true') {
    return fail(
      "`infra ci exec` runs inside a GitHub Actions job only: it logs in with that job's own ID token. For a deploy from your workstation use `infra <app> deploy --local`. Nothing was run.",
    )
  }
  if (!APP.test(app)) return fail('--app takes an app name: lower-case letters, digits and hyphens. Nothing was run.')
  if (!isCiCommand(kind)) {
    return fail(
      `--command takes ${CI_COMMANDS.join(' or ')}: the step to read inputs for (default deploy). Nothing was run.`,
    )
  }
  if (argv.length === 0) return fail('Give the command to run after `--`. Nothing was run.')

  // What the manifest declares, checked before any request: the names, whether this app's role may read each record
  // (the store would refuse it, and a refused read spends a use), and the names only the step can supply.
  const manifest = deps.manifest ?? loadInputManifest()
  const command = `${kind}:${app}`
  const declared = inputsForCommand(manifest, command)
  if (declared.length === 0) return fail(`The manifest declares no inputs for ${command}. Nothing was run.`)
  const unreadable = [
    ...new Set(
      declared.flatMap(input =>
        input.record !== null && manifest.records[input.record]?.readers.includes(`ci:${app}`) !== true
          ? [input.record]
          : [],
      ),
    ),
  ].toSorted()
  if (unreadable.length > 0) {
    return fail(
      `The manifest does not name ci:${app} as a reader of ${unreadable.join(', ')}, which ${command} declares, so the ${app} role could not read it. Add the reader to apps/vault/config/inputs.json. Nothing was run.`,
    )
  }
  const fromStep: Record<string, string> = {}
  const absentFromStep: string[] = []
  for (const input of declared.filter(entry => entry.record === null)) {
    const value = env[input.name]
    if (value !== undefined && value.trim() !== '') fromStep[input.name] = value
    else if (input.requirement !== 'optional') absentFromStep.push(input.name)
  }
  if (absentFromStep.length > 0) {
    return fail(
      `${command} declares ${missingSentence(absentFromStep, manifest)}, which the workflow step must set (it is not in the store), and it did not. Nothing was run.`,
    )
  }

  const token = await requestIdToken(env, fetchFn, timeoutMs)
  if (!token.ok) return fail(token.message)

  const transport = createTransport({origin: CI_ORIGIN, fetch: fetchFn, timeoutMs})
  const login = await transport('POST', LOGIN_PATH, {body: {role: app, jwt: token.jwt}})
  if (login.kind !== 'reply' || login.status !== 200) return fail(loginFailure(login, app))
  const auth = (login.body as {auth?: {client_token?: unknown; accessor?: unknown}} | null)?.auth
  const serviceToken = auth?.client_token
  if (typeof serviceToken !== 'string' || serviceToken === '') {
    return fail(`The store answered the login with no token for role ${app}. ${NO_FALLBACK}`)
  }
  const accessor = typeof auth?.accessor === 'string' ? auth.accessor : '(none given)'

  // The reads, then the end of the token, whatever the reads said: from here on nothing needs it.
  let resolved: Awaited<ReturnType<typeof resolveCommandInputs>> | undefined
  try {
    resolved = await resolveCommandInputs(manifest, command, (method, path, body) =>
      transport(method, path, {token: serviceToken, body}),
    )
  } catch {
    resolved = undefined
  }
  const revoked = await transport('POST', REVOKE_SELF_PATH, {token: serviceToken})
  // A token that may still be alive is a credential nobody ended. Its minute-long life would end it, but a deploy
  // outlives that and the plan does not rely on it: when the revoke is not confirmed the run stops before the command
  // (after the masks, which the values already read still need), and the accessor lets an operator end it.
  const revokeText =
    revoked.kind === 'unreachable'
      ? 'the store could not be reached'
      : revoked.status === 200 || revoked.status === 204
        ? undefined
        : `HTTP ${revoked.status}`
  const revokeFailure =
    revokeText === undefined
      ? ''
      : ` The service token (accessor ${accessor}) was not confirmed revoked (${revokeText}): it ends on its own within the role's token lifetime, or revoke it by accessor.`

  // Masks first, for the values that are there, before anything else is printed or started.
  if (resolved?.ok === true) for (const line of maskLines(Object.values(resolved.values))) out(line)
  const run = `${env.GITHUB_RUN_ID ?? 'unknown'}`
  const attempt = `${env.GITHUB_RUN_ATTEMPT ?? 'unknown'}`
  out(`ci exec: logged in to the store as role ${app}: token accessor ${accessor}, run ${run} attempt ${attempt}`)

  if (resolved === undefined) {
    return fail(
      `The manifest names a record that is not a valid store path, so ${command} read nothing. ${NO_FALLBACK}${revokeFailure}`,
    )
  }
  if (!resolved.ok) {
    return fail(
      `The store could not give ${resolved.record} to ${command}: ${READ_FAILURE[resolved.reason]}. ${NO_FALLBACK}${revokeFailure}`,
    )
  }
  const sshKey = `${app.toUpperCase().replaceAll('-', '_')}_SSH_KEY`
  // `rotate-deploy-key` signs for the hosts that have a store certificate (CERT_APPS). KeeWeb's host, a Mail-in-a-Box
  // server, has none: its key is put in and rotated by hand, and the manifest keeps it required, so a missing or blank key
  // reaches the required-input check below, which would otherwise answer with the generic text.
  const manualKey = kind === 'deploy' && !(CERT_APPS as readonly string[]).includes(app)
  const manualRemedy = `That host has no store certificate, so no command makes this key: follow the "KeeWeb deploy key" section of docs/runbooks/vault.md, and put it there with \`vault inputs set ${sshKey} --stdin\``
  if (resolved.missing.required.length > 0) {
    const keyRecordMissing = manualKey ? declared.find(input => input.name === sshKey)?.record : undefined
    if (keyRecordMissing !== undefined && keyRecordMissing !== null && resolved.missing.required.includes(sshKey)) {
      const others = resolved.missing.required.filter(name => name !== sshKey)
      const also = others.length === 0 ? '' : ` It also holds no value for ${missingSentence(others, manifest)}.`
      return fail(
        `${command} needs ${sshKey} in ${keyRecordMissing} on the CI path (the job has no ssh-agent and no certificate), and the store holds none.${also} ${manualRemedy}, then run the deploy again. ${NO_FALLBACK}${revokeFailure}`,
      )
    }
    return fail(
      `The store holds no value for ${missingSentence(resolved.missing.required, manifest)}, which ${command} declares as required. Set it with \`infra vault inputs set <NAME>\`, then run the deploy again. ${NO_FALLBACK}${revokeFailure}`,
    )
  }
  // The manifest keeps `<APP>_SSH_KEY` optional for the apps whose workstation deploy can use an ssh-agent or a store
  // certificate. The CI child has neither, so here a deploy that declares the key cannot go on without it. A build
  // declares no key.
  const keyRecord = kind === 'deploy' ? declared.find(input => input.name === sshKey)?.record : undefined
  if (keyRecord !== undefined && keyRecord !== null && resolved.values[sshKey] === undefined) {
    const remedy = manualKey
      ? manualRemedy
      : `Put it there with \`C rotate-deploy-key --app ${app}\` (add \`--github-copy\` while the GitHub copy still exists; docs/runbooks/vault.md)`
    return fail(
      `${command} needs ${sshKey} in ${keyRecord} on the CI path (the job has no ssh-agent and no certificate), and the store holds none. ${remedy}, then run the deploy again. ${NO_FALLBACK}${revokeFailure}`,
    )
  }
  if (revokeText !== undefined) {
    return fail(`The deploy was not started.${revokeFailure} ${NO_FALLBACK}`)
  }
  const names = Object.keys(resolved.values).toSorted()
  out(`ci exec: ${command}: ${names.length} input(s) from the store, by name: ${names.join(', ')}`)
  if (resolved.missing.optional.length > 0) {
    out(`ci exec: not in the store (optional, so the deploy uses its default): ${resolved.missing.optional.join(', ')}`)
  }

  const childEnv = {...runtimeEnv(env, app), ...fromStep, ...resolved.values}
  const spawn =
    deps.spawn ??
    ((argvToRun: string[], options: {env: Record<string, string>}): SpawnedChild =>
      Bun.spawn(argvToRun, {env: options.env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit'}))
  try {
    return {ok: true, exitCode: await spawn([...argv], {env: childEnv}).exited}
  } catch {
    // The cause is dropped on purpose: a spawn error can quote the environment it was given.
    return fail(
      `The command could not be started or did not finish (\`${argv[0] ?? ''}\`). Check the command after \`--\`.`,
    )
  }
}

export async function ciExecAction(
  request: {app: string | undefined; command?: string | undefined; argv: readonly string[]},
  ctx: ActionCtx,
  deps: CiExecDeps = {},
): Promise<void> {
  if (request.app === undefined || request.app === '') {
    ctx.console.error('--app <app> is required: the app whose deploy inputs are read. Nothing was run.')
    ctx.process.exit(1)
    return
  }
  const result = await runCiExec({app: request.app, command: request.command, argv: request.argv}, deps)
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  if (result.exitCode !== 0) ctx.process.exit(result.exitCode)
}

/** What the registered command calls. The test registers a recorder in its place, to see what the parser hands over. */
type CiExecAction = (
  request: {app: string | undefined; command?: string | undefined; argv: readonly string[]},
  ctx: ActionCtx,
) => Promise<void>

export function registerCiExec(cli: ReturnType<typeof goke>, action: CiExecAction = ciExecAction): void {
  cli
    .command(
      'ci exec',
      "Run an app's deploy command inside a GitHub Actions job with the inputs the store holds for it. The job logs in to the store with its own GitHub ID token (role = the app), reads the records the input manifest declares for `deploy:<app>` (`build:<app>` with --command build), revokes its token, masks every line of every value in the run log, and starts the command after `--` with exactly those names, PATH and HOME. Any failure (not in Actions, the store sealed, unreachable or refusing, a missing input, a revoke the store does not confirm) stops before the command starts, names the cause, and never prints a value. There is no fallback to GitHub secrets. CLI-only: not an MCP tool.",
    )
    .option(
      '--app [app]',
      z.string().describe('The app whose deploy inputs are read (the role of the same name logs in).'),
    )
    .option(
      '--command [command]',
      z
        .string()
        .describe(
          'Which step of the app to read inputs for: deploy (the default, `deploy:<app>`) or build (`build:<app>`, for an app that builds with a secret before it deploys).',
        ),
    )
    .example('infra ci exec --app umami -- bun --no-env-file src/deploy.ts')
    .example('infra ci exec --app keeweb --command build -- bun --no-env-file src/build.ts')
    .action((options, ctx) => action({app: options.app, command: options.command, argv: options['--'] ?? []}, ctx))
}
