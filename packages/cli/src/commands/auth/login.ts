import type {goke} from 'goke'
import type {ActionCtx} from '../../lib/action-ctx'
import type {SessionStore} from '../../lib/auth/session-store'
import type {FetchFn, Transport} from '../../lib/vault/client'
import type {CallbackListener, ListenerOptions} from './callback-listener'

import {homedir} from 'node:os'
import {parseSessionToken, sharedSessionStore} from '../../lib/auth/session-store'
import {promptHidden} from '../../lib/prompt-hidden'
import {createTransport, describeReply} from '../../lib/vault/client'
import {recordSignIn} from '../../lib/vault/operator-session-record'
import {getOpenerCommand} from '../keeweb/open'
import {resolveVaultOrigin} from '../vault/host'
import {startCallbackListener} from './callback-listener'

declare const process: {
  env: Record<string, string | undefined>
  stdin: {isTTY?: boolean}
  stdout: {isTTY?: boolean}
}

/**
 * `infra login`: GitHub through Dex, then the phone's TOTP code, then the Keychain.
 *
 * Order matters and each step stops the command with nothing stored:
 * 1. A terminal is required (the code is typed at a hidden prompt) and the run is refused in GitHub Actions.
 * 2. The Touch ID helper confirms the operator is present. Before it says yes nothing is sent and nothing opens.
 * 3. A loopback listener binds the one redirect URI the OIDC role allows, then the store gives the sign-in URL and the
 *    browser opens it. Dex always shows its approval screen, so the operator clicks there too.
 * 4. The callback must carry the state the store gave. The store answers it with an MFA requirement and no token.
 * 5. The code is read at a hidden prompt, checked for shape and sent to `sys/mfa/validate`. No code, no token.
 * 6. Only then the token goes to the helper's Keychain item. A failed login never touches the old session.
 *
 * The token is held in this function's variables, passed to the helper over its stdin pipe, and printed nowhere.
 */

export const OIDC_MOUNT = 'auth/oidc'
export const OIDC_ROLE = 'operator'
export const CALLBACK_PORT = 8250
export const CALLBACK_PATH = '/oidc/callback'
/** The only redirect URI the role allows. It uses `localhost`: the role matches the string exactly. */
export const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`

const CALLBACK_TIMEOUT_MS = 300_000
const CODE_SHAPE = /^\d{6}$/

export interface LoginDeps {
  env?: Record<string, string | undefined> | undefined
  fetch?: FetchFn | undefined
  session?: SessionStore | undefined
  /** Whether a terminal can show a hidden prompt. */
  isTty?: boolean | undefined
  /** A hidden prompt. `undefined` is a cancel. */
  promptCode?: ((message: string) => Promise<string | undefined>) | undefined
  /** Opens a URL in the default browser. `false` means no launcher was found. */
  openBrowser?: ((url: string) => Promise<boolean>) | undefined
  listen?: ((options: ListenerOptions) => CallbackListener) | undefined
  callbackTimeoutMs?: number | undefined
  /** Progress lines for the terminal. The sign-in URL is one: it carries a state and a challenge, no secret. */
  announce?: ((line: string) => void) | undefined
  /** Where the local session record is kept. */
  home?: string | undefined
  now?: (() => Date) | undefined
}

export type LoginResult = {ok: true; summary: string} | {ok: false; message: string}

const WRONG_CODE =
  'The authenticator code was refused, and no session was created. A code works once, within its 30-second window: wait for the next code from your authenticator, then run `infra login` again. Your previous session is unchanged.'

export interface OpenerDeps {
  env: Record<string, string | undefined>
  which: (command: string) => string | null
  spawn: (command: string[], options: {env: Record<string, string>}) => void
  opener: string
}

/**
 * Opens a URL in the default browser. The launcher runs with PATH, HOME and (when set) LANG only: it has no use for the
 * operator's tokens, cloud keys or agent socket, and the sign-in URL it opens is the one place a browser is involved.
 */
export function createBrowserOpener(deps: OpenerDeps): (url: string) => Promise<boolean> {
  return async url => {
    if (!deps.which(deps.opener)) return false
    const {PATH: path, HOME: home, LANG: lang} = deps.env
    const env: Record<string, string> = {}
    if (path !== undefined && path !== '') env.PATH = path
    if (home !== undefined && home !== '') env.HOME = home
    if (lang !== undefined && lang !== '') env.LANG = lang
    deps.spawn([deps.opener, url], {env})
    return true
  }
}

const defaultOpenBrowser = (url: string): Promise<boolean> =>
  createBrowserOpener({
    env: process.env,
    which: command => Bun.which(command),
    // Fire and forget: `xdg-open` can block until the browser closes.
    spawn: (command, options) => {
      Bun.spawn(command, {env: options.env, stdout: 'ignore', stderr: 'ignore'})
    },
    opener: getOpenerCommand(),
  })(url)

/** The state the store embedded in the sign-in URL, when the URL is one the operator's browser may be sent to. */
function parseSignInUrl(raw: unknown, storeOrigin: string): {url: string; state: string} | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  // Dex is served on the store's own host. Anything else is not the sign-in this command started.
  if (url.protocol !== 'https:' || url.hostname !== new URL(storeOrigin).hostname) return undefined
  const state = url.searchParams.get('state')
  return state === null || state === '' ? undefined : {url: raw, state}
}

interface MfaMethod {
  requestId: string
  methodId: string
}

function parseMfaRequirement(auth: unknown): MfaMethod | undefined {
  const requirement = (auth as {mfa_requirement?: {mfa_request_id?: unknown; mfa_constraints?: unknown}} | null)
    ?.mfa_requirement
  if (typeof requirement?.mfa_request_id !== 'string') return undefined
  const constraints = requirement.mfa_constraints
  if (typeof constraints !== 'object' || constraints === null) return undefined
  for (const constraint of Object.values(constraints as Record<string, {any?: unknown}>)) {
    for (const method of Array.isArray(constraint?.any) ? (constraint.any as unknown[]) : []) {
      const {id, type} = method as {id?: unknown; type?: unknown}
      if (type === 'totp' && typeof id === 'string') return {requestId: requirement.mfa_request_id, methodId: id}
    }
  }
  return undefined
}

/**
 * Ends a token that must not be kept. Only a 200 or 204 confirms it; a 403, a 5xx or a lost connection leaves a token
 * that may still be valid, and the caller says so with the accessor.
 */
async function revokeIssued(request: Transport, token: string): Promise<boolean> {
  const reply = await request('POST', 'auth/token/revoke-self', {token})
  return reply.kind === 'reply' && (reply.status === 200 || reply.status === 204)
}

/** What to tell the operator about a token that was issued by mistake: revoked, or the accessor to end it by. */
function describeCleanup(confirmed: boolean, accessor: unknown, revokedText: string): string {
  if (confirmed) return revokedText
  const named = typeof accessor === 'string' && accessor !== '' ? `accessor ${accessor}` : 'accessor unknown'
  return `Cleanup: revoke unconfirmed (${named}); the token may still be valid, and \`infra auth revoke-all\` ends it.`
}

function minutes(seconds: unknown): string {
  return typeof seconds === 'number' && seconds > 0 ? `${Math.round(seconds / 60)} minutes` : 'a limited time'
}

export async function runLogin(deps: LoginDeps = {}): Promise<LoginResult> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true') {
    return {ok: false, message: '`infra login` is interactive and does not run in GitHub Actions.'}
  }
  let origin: string
  try {
    origin = resolveVaultOrigin(env)
  } catch (error) {
    return {ok: false, message: error instanceof Error ? error.message : String(error)}
  }
  const isTty = deps.isTty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)
  if (!isTty) {
    return {
      ok: false,
      message:
        '`infra login` needs a terminal: the authenticator code is typed at a hidden prompt. Run it in a terminal. Nothing was sent.',
    }
  }

  const store = deps.session ?? sharedSessionStore()
  const confirmed = await store.confirm({command: 'login'})
  if (!confirmed.ok) return {ok: false, message: `${confirmed.failure.message} Nothing was sent.`}

  let listener: CallbackListener
  try {
    listener = (deps.listen ?? startCallbackListener)({
      port: CALLBACK_PORT,
      path: CALLBACK_PATH,
      timeoutMs: deps.callbackTimeoutMs ?? CALLBACK_TIMEOUT_MS,
    })
  } catch {
    return {
      ok: false,
      message: `Could not listen on 127.0.0.1:${CALLBACK_PORT}, the redirect address the store allows. Another sign-in may be running. Nothing was sent.`,
    }
  }

  try {
    const request = createTransport({origin, fetch: deps.fetch})
    const nonce = crypto.randomUUID()

    const start = await request('POST', `${OIDC_MOUNT}/oidc/auth_url`, {
      body: {role: OIDC_ROLE, redirect_uri: REDIRECT_URI, client_nonce: nonce},
    })
    if (start.kind !== 'reply' || start.status !== 200) {
      return {
        ok: false,
        message:
          start.kind === 'reply'
            ? `The store would not start a sign-in (HTTP ${start.status}).`
            : describeReply(start, 'operator', 'start a sign-in'),
      }
    }
    const signIn = parseSignInUrl((start.body as {data?: {auth_url?: unknown}} | null)?.data?.auth_url, origin)
    if (signIn === undefined) {
      return {
        ok: false,
        message:
          'The store returned no usable sign-in URL (none, or one for another host). No browser was opened and nothing was stored.',
      }
    }

    // Only the callback for this sign-in may end the wait: a stale tab from an earlier attempt must not take its place.
    listener.arm(signIn.state)
    deps.announce?.(`Opening your browser to sign in. If it does not open, visit:\n${signIn.url}`)
    await (deps.openBrowser ?? defaultOpenBrowser)(signIn.url)
    const arrived = await listener.wait()
    if (arrived.kind === 'timeout') {
      return {
        ok: false,
        message: 'Timed out waiting for the browser. Run `infra login` again. Your previous session is unchanged.',
      }
    }
    if (arrived.error !== null) {
      const reason = /^[a-z_]{1,40}$/.test(arrived.error) ? ` (${arrived.error})` : ''
      return {ok: false, message: `The sign-in was cancelled or refused in the browser${reason}. Nothing was stored.`}
    }
    if (arrived.state !== signIn.state || arrived.code === null || arrived.code === '') {
      return {
        ok: false,
        message:
          'The browser returned a callback whose state does not match this sign-in. It was not sent to the store. Nothing was stored.',
      }
    }

    const query = new URLSearchParams({state: arrived.state, code: arrived.code, client_nonce: nonce})
    const callback = await request('GET', `${OIDC_MOUNT}/oidc/callback?${query}`, {})
    if (callback.kind !== 'reply')
      return {ok: false, message: describeReply(callback, 'operator', 'finish the sign-in')}
    if (callback.status !== 200) {
      return {
        ok: false,
        message: `The store refused the sign-in (HTTP ${callback.status}). Check that you signed in with the GitHub account the operator role is bound to. Nothing was stored.`,
      }
    }
    const callbackAuth = (callback.body as {auth?: {client_token?: unknown; mfa_requirement?: unknown}} | null)?.auth

    // The real store sends `client_token: ""` beside an MFA requirement, so only a non-empty token is a token.
    if (typeof callbackAuth?.client_token === 'string' && callbackAuth.client_token !== '') {
      // MFA is enforced on this mount. A token with no code step means the enforcement is gone: do not keep it.
      const revoked = await revokeIssued(request, callbackAuth.client_token)
      const accessor = (callbackAuth as {accessor?: unknown}).accessor
      return {
        ok: false,
        message: `The store issued a token without asking for the authenticator code. It was not stored. ${describeCleanup(revoked, accessor, 'The token was revoked and not stored.')} Check the login MFA enforcement with \`vault configure\`.`,
      }
    }
    const method = parseMfaRequirement(callbackAuth)
    if (method === undefined) {
      return {ok: false, message: 'The store answered the sign-in with neither a token nor a TOTP requirement.'}
    }

    const answer = (await (deps.promptCode ?? promptHidden)('Authenticator code (6 digits)'))?.trim()
    if (answer === undefined || answer === '') {
      return {ok: false, message: 'No authenticator code was entered. No session was created.'}
    }
    if (!CODE_SHAPE.test(answer)) {
      return {ok: false, message: 'The authenticator code is six digits. Nothing was sent. No session was created.'}
    }

    const validated = await request('POST', 'sys/mfa/validate', {
      body: {mfa_request_id: method.requestId, mfa_payload: {[method.methodId]: [answer]}},
    })
    if (validated.kind !== 'reply') return {ok: false, message: describeReply(validated, 'operator', 'check the code')}
    const auth = (
      validated.body as {
        auth?: {client_token?: unknown; policies?: unknown; lease_duration?: unknown; accessor?: unknown}
      } | null
    )?.auth
    if (validated.status !== 200 || typeof auth?.client_token !== 'string') {
      return {
        ok: false,
        message: validated.status >= 500 ? `The store answered HTTP ${validated.status} to the code.` : WRONG_CODE,
      }
    }

    const token = parseSessionToken(auth.client_token)
    if (token === undefined) {
      const revoked = await revokeIssued(request, auth.client_token)
      return {
        ok: false,
        message: `The store issued a token this CLI cannot hold. ${describeCleanup(revoked, (auth as {accessor?: unknown}).accessor, 'It was revoked.')} Nothing was stored.`,
      }
    }
    const saved = await store.save(token, origin)
    if (!saved.ok) {
      const revoked = await revokeIssued(request, token)
      return {
        ok: false,
        message: `${saved.failure.message} ${describeCleanup(revoked, (auth as {accessor?: unknown}).accessor, 'The new token was revoked.')} Your previous session is unchanged.`,
      }
    }

    const note = recordSignIn(deps.home ?? homedir(), origin, auth.lease_duration, (deps.now ?? (() => new Date()))())
    const stale =
      note.recorded || note.stale === undefined
        ? ''
        : ` An older record is left: delete ${note.stale} before the next command.`
    const unrecorded = note.recorded
      ? ''
      : ` The local session record could not be written, so \`infra auth status\` will not show this session.${stale}`

    const policies = Array.isArray(auth.policies)
      ? auth.policies.filter((entry): entry is string => typeof entry === 'string' && entry !== 'default')
      : []
    return {
      ok: true,
      summary: `Signed in${policies.length > 0 ? ` with policies: ${policies.join(', ')}` : ''}. The session lasts ${minutes(auth.lease_duration)}. It is held in the Keychain and released only after Touch ID.${unrecorded}`,
    }
  } finally {
    listener.close()
  }
}

export async function loginAction(
  _options: Record<string, never>,
  ctx: ActionCtx,
  deps: LoginDeps = {},
): Promise<void> {
  const result = await runLogin({announce: line => ctx.console.log(line), ...deps})
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  ctx.console.log(result.summary)
}

export function registerLogin(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'login',
      "Sign in to the secret store: Touch ID, GitHub (with Dex's approval screen), then the authenticator code. The session goes to the Keychain with the vault that issued it, and is released only after Touch ID; later commands refuse it when VAULT_HOST resolves to another vault. Needs a terminal on the Mac's desktop. Never run it for a sign-in you did not start.",
    )
    .example('# Sign in, then check the session works')
    .example('infra login')
    .action((_options, ctx) => loginAction({}, ctx))
}
