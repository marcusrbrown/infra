import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SessionState} from '../../lib/vault/operator-session-record'

import {homedir} from 'node:os'
import {z} from 'zod'

import {destinationOrigin} from '../../lib/vault/client'
import {readSessionState, sessionRecordPath} from '../../lib/vault/operator-session-record'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * `infra auth status`: whether the operator session looks good, from the local session record alone. No Touch ID, no
 * network, no store request. A display aid only: no other command reads the record.
 */

export const AUTH_STATUS_SCHEMA_VERSION = 1

/** 1 is left to the command failing to run at all. */
export const AUTH_STATUS_EXIT = {active: 0, expired: 2, 'signed-out': 3, unknown: 4} as const

export interface AuthStatusDeps {
  env?: Record<string, string | undefined> | undefined
  home?: string | undefined
  now?: (() => Date) | undefined
  /**
   * Running as a tool of `infra mcp`. Every state is then a normal result: a nonzero exit there is a tool error, and
   * "signed out" is an answer, not a failure.
   */
  mcp?: boolean | undefined
}

const UNKNOWN: Record<Extract<SessionState, {state: 'unknown'}>['reason'], string> = {
  unreadable: 'could not be read',
  invalid: 'is not a session record',
  'insecure-mode': 'can be read or written by other users',
  'other-vault': 'is for another vault than VAULT_HOST resolves to',
}

function describeState(status: SessionState, home: string): string[] {
  switch (status.state) {
    case 'active':
      return [
        'Operator session: active',
        `Expires: ${status.record.expiresAt} (${status.minutesLeft} ${status.minutesLeft === 1 ? 'minute' : 'minutes'} left)`,
        "Any command that uses the operator session extends it, up to the store's maximum lifetime.",
      ]
    case 'expired':
      return ['Operator session: expired', `Expired: ${status.record.expiresAt}`, 'Run `infra login`.']
    case 'signed-out':
      return [
        'Operator session: signed out',
        'There is no local session record. `infra login` creates one, and so does the next command that uses the session.',
      ]
    case 'unknown':
      return [
        'Operator session: unknown',
        `The local session record ${sessionRecordPath(home) ?? ''} ${UNKNOWN[status.reason]}. \`infra login\` writes a new one.`,
      ]
  }
}

/** The `--json` envelope. */
function envelope(status: SessionState, now: Date): Record<string, unknown> {
  const head = {schemaVersion: AUTH_STATUS_SCHEMA_VERSION, generatedAt: now.toISOString(), state: status.state}
  switch (status.state) {
    case 'active': {
      const {origin, expiresAt} = status.record
      return {...head, origin, expiresAt, minutesLeft: status.minutesLeft}
    }
    case 'expired': {
      const {origin, expiresAt} = status.record
      return {...head, origin, expiresAt}
    }
    case 'signed-out':
      return head
    case 'unknown':
      return {...head, reason: status.reason}
  }
}

export function authStatusAction(
  options: {json?: boolean | undefined},
  ctx: ActionCtx,
  deps: AuthStatusDeps = {},
): void {
  const env = deps.env ?? process.env
  const home = deps.home ?? homedir()
  const now = (deps.now ?? (() => new Date()))()
  const inActions = env.GITHUB_ACTIONS === 'true'
  // Actions has no operator session, and never reads the record.
  const status: SessionState = inActions ? {state: 'signed-out'} : readSessionState(home, destinationOrigin({env}), now)

  if (options.json === true) {
    ctx.console.log(JSON.stringify(envelope(status, now)))
  } else {
    const lines = inActions
      ? ['Operator session: signed out', 'No operator session exists in GitHub Actions.']
      : describeState(status, home)
    ctx.console.log(lines.join('\n'))
  }
  const code = AUTH_STATUS_EXIT[status.state]
  if (code !== 0 && deps.mcp !== true) ctx.process.exit(code)
}

export function registerAuthStatus(cli: ReturnType<typeof goke>, deps: AuthStatusDeps = {}): void {
  cli
    .command(
      'auth status',
      'Show whether the operator session looks active, expired or signed out, with no Touch ID, network or store request. A display aid only: it reads a local record, which can be wrong until the next command that uses the session, and which never affects whether a command runs. Exit 0 only when active: 2 expired, 3 signed out, 4 unknown. As an MCP tool every state is a normal result.',
    )
    .option('--json', z.boolean().describe('Output one JSON object with schemaVersion, generatedAt and state.'))
    .example('# Check before a command that needs the operator session')
    .example('infra auth status && infra vault inputs status')
    .action((options, ctx) => authStatusAction(options, ctx, {...deps, mcp: cli.matchedCommandName === 'mcp'}))
}
