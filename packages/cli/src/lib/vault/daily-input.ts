import type {OperatorInputsDeps} from './operator-inputs'

import {isBunTestRun} from '../auth/helper'
import {resolveOperatorInputs} from './operator-inputs'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * One secret for a daily command (`cliproxy keys`, `agent setup`, `vpn client add`), by its manifest name.
 *
 * Locally it comes from the store: the operator session opens (one Touch ID per command, kept for the process), the
 * name's record is read, and nothing else is. There is no fallback to `process.env` and none to a `.env`. A required
 * input the store lacks, a sealed or unreachable store and a refused session stop the command with the next operator step,
 * naming the input and never a value. An optional input the store lacks comes back `undefined`.
 *
 * Under GitHub Actions the environment Actions injected is the source, as before, and the store is never touched.
 */
/** The one origin a key held in the store may be sent to. */
export const CANONICAL_CLIPROXY_URL = 'https://cliproxy.fro.bot'

export interface DailyInputDeps extends OperatorInputsDeps {
  /**
   * The command is running as a tool of `infra mcp` (goke's `matchedCommandName` is `mcp`). The MCP server is a long-lived
   * process an agent drives, and it starts with no operator session: it reads the environment OpenCode gave it and never
   * opens Touch ID. OpenCode gives it no `.env` (`--no-env-file`) and no key, so the key-bearing parts of `cliproxy models`
   * and `cliproxy status` report "No API key" there by design: an inference key is not a status-tier read. The Discord MCP
   * server is the one local server that needs a credential, and it has its own launcher and token (`mcp-launch.ts`).
   */
  mcp?: boolean | undefined
}

export interface DailyInputRequest {
  /** The manifest name, `UMAMI_APP_SECRET`. */
  name: string
  /** The manifest command that declares it: `daily:cliproxy`. */
  inputs: string
  /** The infra command without `infra`; it names the Touch ID prompt. */
  command: string
  /**
   * Where the secret is about to be sent. A key held in the store goes only to the canonical origin: a request aimed
   * anywhere else (a `CLIPROXY_URL` or `--url` that is not it) is refused before the store is read, and the caller passes
   * the key explicitly. Not applied under GitHub Actions or inside MCP, where the environment is the source.
   */
  destination?: {url: string; canonical: string} | undefined
  /** The flag that passes the key explicitly, named in the refusal. */
  flag?: string | undefined
}

const stripTrailingSlash = (value: string): string => (value.endsWith('/') ? value.slice(0, -1) : value)

/** Whether this run reads the store (neither GitHub Actions nor an MCP tool). */
export function usesStore(deps: DailyInputDeps = {}): boolean {
  const env = deps.env ?? process.env
  return env.GITHUB_ACTIONS !== 'true' && deps.mcp !== true
}

export async function dailyInput(request: DailyInputRequest, deps: DailyInputDeps = {}): Promise<string | undefined> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true' || deps.mcp === true) {
    const value = env[request.name]
    return value === undefined || value.trim() === '' ? undefined : value
  }
  if (
    request.destination !== undefined &&
    stripTrailingSlash(request.destination.url) !== stripTrailingSlash(request.destination.canonical)
  ) {
    throw new Error(
      `${request.name} is held in the store and is sent only to ${request.destination.canonical}, and this run targets another URL (--url or CLIPROXY_URL). Pass the key explicitly${request.flag === undefined ? '' : ` with ${request.flag}`}. The store was not read.`,
    )
  }
  // A test never reaches the real store or the real Touch ID helper: it injects both, or it stops here.
  if (isBunTestRun() && deps.fetch === undefined) {
    throw new Error(`No store was injected for ${request.command}: tests inject a fetch and a session store.`)
  }
  const resolved = await resolveOperatorInputs(
    {inputs: request.inputs, command: request.command, only: [request.name]},
    deps,
  )
  if (!resolved.ok) throw new Error(resolved.message)
  if (resolved.source !== 'store') return undefined
  return resolved.values[request.name]
}
