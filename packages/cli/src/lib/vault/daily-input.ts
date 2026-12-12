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
export interface DailyInputDeps extends OperatorInputsDeps {
  /**
   * The command is running as a tool of `infra mcp` (goke's `matchedCommandName` is `mcp`). The MCP server is a long-lived
   * process an agent drives, and it starts with no operator session: it reads the environment its host configured and
   * never opens Touch ID. Local MCP servers move to a service token in the follow-up unit (10b); until then this keeps
   * them as they were.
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
}

export async function dailyInput(request: DailyInputRequest, deps: DailyInputDeps = {}): Promise<string | undefined> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true' || deps.mcp === true) {
    const value = env[request.name]
    return value === undefined || value.trim() === '' ? undefined : value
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
