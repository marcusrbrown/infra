import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {FetchFn} from './status'

import {promptHidden} from '../../lib/prompt-hidden'
import {resolveVaultOrigin} from './host'

declare const process: {
  env: Record<string, string | undefined>
  stdin: {isTTY?: boolean}
}

export interface UnsealDeps {
  env?: Record<string, string | undefined>
  fetch?: FetchFn
  /** Asks for a secret without echo. `undefined` is a cancelled prompt. The default reads the terminal. */
  prompt?: ((message: string) => Promise<string | undefined>) | undefined
  /** Whether standard input is a terminal. The default reads `process.stdin.isTTY`. */
  isTty?: boolean | undefined
  /** The whole of standard input, for a run without a terminal. The default reads the process's. */
  readStdin?: (() => Promise<string>) | undefined
  timeoutMs?: number
}

const UNSEAL_TIMEOUT_MS = 15_000

/** Base64 or hex, of a length no share falls outside. Anything else is not a share and is not sent. */
const SHARE_SHAPE = /^[\w+/=-]{16,512}$/

/** The store may have taken the share and the answer did not say so: only `infra vault status` can tell. */
const UNKNOWN_OUTCOME =
  'The outcome is unknown: the request may or may not have reached the store, and the answer was lost or unreadable. Run `infra vault status` to see whether the store is sealed or unsealed before you send the share again.'

const NO_SHARE =
  'No unseal share was entered. Run this in a terminal, or pipe the share to its standard input. Nothing was sent.'
const NOT_A_SHARE = 'That does not look like an unseal share. Nothing was sent.'

/**
 * Errors that mean no request left this machine: the connection was refused, the name did not resolve, or the TLS
 * handshake failed. Anything else (a timeout, a reset, an unknown error) may come after the PUT was sent, and the store
 * may have taken the share.
 */
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ConnectionRefused',
  'ENOTFOUND',
  'EAI_AGAIN',
  'FailedToOpenSocket',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

function codeOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? (value as {code?: unknown}).code : undefined
}

function failedBeforeSend(error: unknown): boolean {
  const cause = typeof error === 'object' && error !== null ? (error as {cause?: unknown}).cause : undefined
  return [codeOf(error), codeOf(cause)].some(code => typeof code === 'string' && NOT_SENT_CODES.has(code))
}

/**
 * The share, from a hidden prompt when there is a terminal (or a prompt was injected), otherwise from one line on
 * stdin. Either way it never reaches an argv or an environment.
 */
async function readShare(deps: UnsealDeps): Promise<string | undefined> {
  const interactive = deps.prompt !== undefined || (deps.isTty ?? process.stdin.isTTY === true)
  const raw = interactive
    ? await (deps.prompt ?? promptHidden)('Unseal share')
    : await (deps.readStdin ?? (() => Bun.stdin.text()))()
  const share = raw?.trim()
  return share === undefined || share === '' ? undefined : share
}

/**
 * Sends the unseal share to the store over HTTPS (`PUT /v1/sys/unseal`). The share goes in the request body and
 * nowhere else. No message built here carries it, the response body or the text of a network error: the status code
 * and fixed sentences only.
 */
export async function vaultUnsealAction(
  _options: Record<string, never>,
  ctx: ActionCtx,
  deps: UnsealDeps = {},
): Promise<void> {
  let origin: string
  try {
    origin = resolveVaultOrigin(deps.env ?? process.env)
  } catch (error) {
    ctx.console.error(error instanceof Error ? error.message : String(error))
    ctx.process.exit(1)
    return
  }

  const share = await readShare(deps)
  if (share === undefined) {
    ctx.console.error(NO_SHARE)
    ctx.process.exit(1)
    return
  }
  if (!SHARE_SHAPE.test(share)) {
    ctx.console.error(NOT_A_SHARE)
    ctx.process.exit(1)
    return
  }

  const fetchFn = deps.fetch ?? ((url, init) => globalThis.fetch(url, init))
  let response: Response
  try {
    response = await fetchFn(`${origin}/v1/sys/unseal`, {
      method: 'PUT',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({key: share}),
      signal: AbortSignal.timeout(deps.timeoutMs ?? UNSEAL_TIMEOUT_MS),
      redirect: 'manual',
    })
  } catch (error) {
    ctx.console.error(
      failedBeforeSend(error) ? 'The store could not be reached. Nothing was changed.' : UNKNOWN_OUTCOME,
    )
    ctx.process.exit(1)
    return
  }

  // Only a 200 whose body parses proves a state. Any other status (a gateway error, a 5xx, even a 4xx) does not say
  // whether the store took the share.
  if (response.status !== 200) {
    ctx.console.error(`The store answered HTTP ${response.status}. ${UNKNOWN_OUTCOME}`)
    ctx.process.exit(1)
    return
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    ctx.console.error(UNKNOWN_OUTCOME)
    ctx.process.exit(1)
    return
  }
  const answer = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  if (typeof answer.sealed !== 'boolean') {
    ctx.console.error('The answer was not from OpenBao. Check what is serving the address.')
    ctx.process.exit(1)
    return
  }

  if (answer.sealed) {
    const progress = typeof answer.progress === 'number' ? answer.progress : '?'
    const threshold = typeof answer.t === 'number' ? answer.t : '?'
    ctx.console.error(`The share was accepted, and the store is still sealed (progress ${progress} of ${threshold}).`)
    ctx.process.exit(1)
    return
  }

  ctx.console.log('The store is unsealed.')
}

export function registerVaultUnseal(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault unseal',
      'Unseal the secret store with its unseal share. The share is read at a hidden prompt (or from stdin) and sent over HTTPS only.',
    )
    .example('# Unseal after a reboot or a restart')
    .example('infra vault unseal')
    .action((_options, ctx) => vaultUnsealAction({}, ctx))
}
