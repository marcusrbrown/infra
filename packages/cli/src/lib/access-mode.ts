/**
 * Which credentials a command may use, decided once at the entry point and passed down as a value.
 *
 * - `direct`: a person at a terminal. The command uses what it always used: the host's static key and the agent while its
 *   certificate flag is off, a certificate once it is on.
 * - `status-only`: the MCP server (goke sets `ctx.isMcpToolCall` for every tool call). It holds the status token and
 *   nothing else. A host whose certificate flag is off is `unknown` with remediation: no static key, no agent, no
 *   proxy credential, no operator tier. The server's environment is whatever the agent host passed it, and
 *   `--no-env-file` only stops Bun loading `.env`, so nothing here may depend on what that environment holds.
 *
 * The mode is a parameter. Nothing reads it from the environment.
 */

export type AccessMode = 'direct' | 'status-only'

/** The status token file the MCP server reads. A person at a terminal uses `workstation`. */
export const STATUS_ONLY_CONSUMER = 'mcp'

export function accessModeOf(ctx: {isMcpToolCall?: boolean | undefined}): AccessMode {
  return ctx.isMcpToolCall === true ? 'status-only' : 'direct'
}

/** `undefined` leaves the status client on its default consumer (`workstation`). */
export function consumerFor(mode: AccessMode | undefined): string | undefined {
  return mode === 'status-only' ? STATUS_ONLY_CONSUMER : undefined
}

/** Adds the mode to the SSH access deps an action was given. A direct call gets back exactly what it passed in. */
export function withAccessMode<T extends {mode?: AccessMode | undefined}>(
  ctx: {isMcpToolCall?: boolean | undefined},
  access: T | undefined,
): T | undefined {
  return accessModeOf(ctx) === 'status-only' ? ({...access, mode: 'status-only'} as T) : access
}
