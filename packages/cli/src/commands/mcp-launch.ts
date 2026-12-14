import type {goke} from 'goke'
import type {ActionCtx} from '../lib/action-ctx'
import type {FetchFn} from '../lib/vault/client'

import {homedir} from 'node:os'

import {createTransport} from '../lib/vault/client'
import {checkOrigin} from '../lib/vault/origin'
import {KV_MOUNT} from '../lib/vault/secrets'
import {
  expiryWarning,
  legacyFileGuidance,
  peekRecord,
  readStatusToken,
  serviceTokenPath,
  unusableFileGuidance,
} from '../lib/vault/status-token-file'
import {resolveVaultOrigin} from './vault/host'

declare const process: {
  env: Record<string, string | undefined>
  stderr: {write: (text: string) => void}
  on: (signal: string, handler: () => void) => void
  off: (signal: string, handler: () => void) => void
}

/**
 * `infra mcp-launch discord`: starts the Discord MCP container for OpenCode without a `.env` and without an operator
 * session.
 *
 * The launcher holds one expiring, revocable service token (`~/.config/infra/service-token-mcp-discord.json`, issued by
 * `infra auth status-token issue --role mcp-discord`). That token can read exactly one record, `mcp/discord`, which holds a
 * dedicated least-privilege Discord credential (not the gateway bot's token). The launcher reads the record with that
 * token, then starts `docker run` with an explicit environment: the two Discord names, and the process basics Docker
 * needs to run at all. The store token is never given to the container or put on a command line, and the Discord values
 * go to Docker by name (`-e NAME`), never by value.
 *
 * Stdout is the MCP channel, so nothing is ever written to it here. A missing, expired or revoked token, a sealed or
 * unreachable store, or a record that is not filled in stops the launch at once, with the reason and the next step on
 * stderr. Revoking the token blocks the next launch, not a bot that is already running: to contain a running bot, stop the
 * container and revoke the Discord credential itself.
 *
 * CLI-only: it starts a container holding a bot token. It is not an MCP tool.
 */

export const DISCORD_IMAGE = 'saseq/discord-mcp:1.0.0'
export const MCP_LAUNCH_SERVERS = ['discord'] as const

/** The names the container receives, in the order `docker run -e` lists them. */
export const DISCORD_CONTAINER_ENV = ['DISCORD_TOKEN', 'DISCORD_GUILD_ID'] as const

/** The record's field for each container name. The manifest declares the same two under `daily:mcp-discord`. */
const RECORD_FIELDS: Readonly<Record<(typeof DISCORD_CONTAINER_ENV)[number], string>> = {
  DISCORD_TOKEN: 'MCP_DISCORD_TOKEN',
  DISCORD_GUILD_ID: 'MCP_DISCORD_GUILD_ID',
}

/** The record fields the launcher reads, which the manifest lists under `daily:mcp-discord`. */
export const DISCORD_RECORD_FIELDS: readonly string[] = Object.values(RECORD_FIELDS)

const ROLE = 'mcp-discord'
const RECORD = 'mcp/discord'
const LAUNCH_TIMEOUT_MS = 10_000
/** What `docker` needs to find its daemon. None of them is a secret, and each is passed only when the shell sets it. */
const DOCKER_CLIENT_NAMES = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY']

const REISSUE = 'infra auth status-token issue --role mcp-discord --replace'
const ISSUE = 'infra auth status-token issue --role mcp-discord'
const DOCKER_UNAVAILABLE =
  'Docker could not be started. Put `docker` on the PATH OpenCode gives this server (start OpenCode from a shell where `docker version` works, or install Docker), then start the server again. Nothing was started.'

export interface SpawnedContainer {
  exited: Promise<number>
  kill: (signal: string) => void
}

type LaunchSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'

export interface McpLaunchDeps {
  env?: Record<string, string | undefined> | undefined
  fetch?: FetchFn | undefined
  home?: string | undefined
  now?: (() => Date) | undefined
  timeoutMs?: number | undefined
  spawn?: ((argv: string[], options: {env: Record<string, string>}) => SpawnedContainer) | undefined
  /** Registers a handler for a signal and returns the function that removes it. */
  onSignal?: ((signal: LaunchSignal, handler: () => void) => () => void) | undefined
  /** A warning for the operator. It goes to stderr; stdout is the MCP channel. */
  warn?: ((line: string) => void) | undefined
}

export type LaunchResult = {ok: true; exitCode: number} | {ok: false; message: string}

const fail = (message: string): LaunchResult => ({ok: false, message})

function defaultSpawn(argv: string[], options: {env: Record<string, string>}): SpawnedContainer {
  // stdin and stdout are the MCP stream between OpenCode and the container: inherited, never read or written here.
  const child = Bun.spawn(argv, {env: options.env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit'})
  return {
    exited: child.exited,
    kill: signal => {
      child.kill(signal as 'SIGTERM')
    },
  }
}

function defaultOnSignal(signal: LaunchSignal, handler: () => void): () => void {
  process.on(signal, handler)
  return () => process.off(signal, handler)
}

/** What the launcher gives `docker`: the two Discord names and the basics, and nothing else from the shell. */
function dockerEnv(
  parent: Record<string, string | undefined>,
  discord: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['PATH', 'HOME', ...DOCKER_CLIENT_NAMES]) {
    const value = parent[name]
    if (value !== undefined && value !== '') env[name] = value
  }
  env.PATH ??= '/usr/bin:/bin'
  env.HOME ??= '/tmp'
  return {...env, ...discord}
}

const TOKEN_FILE_FAILURES = {
  missing: `There is no Discord launcher token on this machine. Run \`infra login\`, enter the credential with \`infra vault inputs set MCP_DISCORD_TOKEN\` and \`infra vault inputs set MCP_DISCORD_GUILD_ID\`, then \`${ISSUE}\`.`,
  expired: `The Discord launcher token has expired. Run \`infra login\`, then \`${REISSUE}\`.`,
} as const

export async function launchMcp(server: string, deps: McpLaunchDeps = {}): Promise<LaunchResult> {
  if (!(MCP_LAUNCH_SERVERS as readonly string[]).includes(server)) {
    return fail(`\`infra mcp-launch\` starts one of: ${MCP_LAUNCH_SERVERS.join(', ')}. Nothing was started.`)
  }
  const env = deps.env ?? process.env
  const now = (deps.now ?? (() => new Date()))()
  const warn =
    deps.warn ??
    ((line: string) => {
      process.stderr.write(`${line}\n`)
    })

  let origin: string
  try {
    origin = resolveVaultOrigin(env)
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)} Nothing was started.`)
  }

  const tokenPath = serviceTokenPath(deps.home ?? homedir(), ROLE)
  const file = readStatusToken(tokenPath, now)
  if (!file.ok) {
    const known = TOKEN_FILE_FAILURES[file.reason as keyof typeof TOKEN_FILE_FAILURES]
    if (known !== undefined) return fail(`${known} Nothing was started.`)
    // A file with no recorded vault cannot be replaced (`--replace` refuses it: no vault may be guessed). The way out is
    // the one `revoke` gives: end the accessor on the vault that issued it, delete the file, then issue a fresh token.
    const legacy = file.reason === 'no-origin' ? peekRecord(tokenPath) : undefined
    if (legacy !== undefined) {
      return fail(`${legacyFileGuidance(legacy.accessor, tokenPath)} Then run \`${ISSUE}\`. Nothing was started.`)
    }
    return fail(`${unusableFileGuidance(file.reason, tokenPath, ISSUE)} Nothing was started.`)
  }
  const bound = checkOrigin(file.record.origin, origin, {kind: 'service-token', role: ROLE})
  if (!bound.ok) return fail(`${bound.message} Nothing was started.`)
  const expiring = expiryWarning(file.record, now)
  if (expiring !== undefined) {
    warn(`The Discord launcher token expires soon. Run \`infra login\`, then \`${REISSUE}\`, and restart OpenCode.`)
  }

  // The one request: the token's own record. A 403 here is the whole of "revoked, expired, or not allowed".
  const transport = createTransport({origin, fetch: deps.fetch, timeoutMs: deps.timeoutMs ?? LAUNCH_TIMEOUT_MS})
  const reply = await transport('GET', `${KV_MOUNT}/data/${RECORD}`, {token: file.record.token})
  if (reply.kind === 'unreachable') {
    return fail('The store could not be reached. Check it with `infra vault status`. Nothing was started.')
  }
  if (reply.status === 403) {
    return fail(
      `The store refused the Discord launcher token (HTTP 403): it has expired or been revoked. Run \`infra login\`, then \`${REISSUE}\`. Nothing was started.`,
    )
  }
  if (reply.status === 503) {
    return fail(
      'The store is sealed. Unseal it with `infra vault unseal`, then start the server again. Nothing was started.',
    )
  }
  if (reply.status === 404) {
    return fail(
      'The store has no Discord MCP credential yet. Run `infra login`, then `infra vault inputs set MCP_DISCORD_TOKEN` and `infra vault inputs set MCP_DISCORD_GUILD_ID`. Nothing was started.',
    )
  }
  const fields = (reply.body as {data?: {data?: unknown}} | null)?.data?.data
  if (reply.status !== 200 || typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    return fail(
      `The store answered HTTP ${reply.status} to the Discord credential read. Check it with \`infra vault status\`. Nothing was started.`,
    )
  }

  const discord: Record<string, string> = {}
  const blank: string[] = []
  for (const name of DISCORD_CONTAINER_ENV) {
    const value = (fields as Record<string, unknown>)[RECORD_FIELDS[name]]
    if (typeof value === 'string' && value.trim() !== '') discord[name] = value
    else blank.push(RECORD_FIELDS[name])
  }
  if (blank.length > 0) {
    return fail(
      `The Discord MCP record has no value for ${blank.join(', ')}. Run \`infra login\`, then \`infra vault inputs set <NAME>\` for each. Nothing was started.`,
    )
  }

  const argv = ['docker', 'run', '--rm', '-i', ...DISCORD_CONTAINER_ENV.flatMap(name => ['-e', name]), DISCORD_IMAGE]
  let child: SpawnedContainer
  try {
    child = (deps.spawn ?? defaultSpawn)(argv, {env: dockerEnv(env, discord)})
  } catch {
    // The cause is dropped on purpose: a spawn error can quote the environment it was given.
    return fail(DOCKER_UNAVAILABLE)
  }
  // OpenCode stops an MCP server with a signal. Pass it on, so the container goes down with the launcher.
  const onSignal = deps.onSignal ?? defaultOnSignal
  const removers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map(signal => onSignal(signal, () => child.kill(signal)))
  try {
    return {ok: true, exitCode: await child.exited}
  } catch {
    return fail(DOCKER_UNAVAILABLE)
  } finally {
    for (const remove of removers) remove()
  }
}

export async function mcpLaunchAction(server: string, ctx: ActionCtx, deps: McpLaunchDeps = {}): Promise<void> {
  const result = await launchMcp(server, deps)
  if (!result.ok) {
    // stderr only: stdout belongs to the MCP stream.
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  if (result.exitCode !== 0) ctx.process.exit(result.exitCode)
}

export function registerMcpLaunch(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'mcp-launch <server>',
      `Start a local MCP server that needs a credential from the store, for OpenCode. \`discord\` reads the dedicated Discord MCP credential with its own service token (~/.config/infra/service-token-mcp-discord.json, issued by \`infra auth status-token issue --role mcp-discord\`) and starts ${DISCORD_IMAGE} with only DISCORD_TOKEN and DISCORD_GUILD_ID. No .env, no operator session, no Touch ID. Failures go to stderr and stdout stays the MCP stream. Not an MCP tool.`,
    )
    .example('infra mcp-launch discord')
    .action((server, _options, ctx) => mcpLaunchAction(server, ctx))
}
