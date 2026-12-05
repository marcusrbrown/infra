/**
 * The one-shot loopback listener for the browser redirect. It binds 127.0.0.1 only and answers `GET <path>`. Any other
 * path or method is a 404 and changes nothing.
 *
 * It is armed with the state of the sign-in that is in progress, and only a callback carrying that state (a code or an
 * error) resolves it. A callback with any other state, or with none, or one that arrives before it is armed, is a stale
 * link from an earlier attempt: it gets a plain page, takes no slot and leaves the listener running, so the sign-in the
 * operator is finishing in the newest tab still works.
 */

export type CallbackResult =
  {kind: 'callback'; state: string | null; code: string | null; error: string | null} | {kind: 'timeout'}

export interface CallbackListener {
  /** The bound port (the real one when 0 was asked for). */
  readonly port: number
  /** Sets the state a callback must carry. Until it is called every callback is stale. */
  arm: (state: string) => void
  /** Resolves with the first callback that carries the armed state, or `timeout`. */
  wait: () => Promise<CallbackResult>
  close: () => void
}

export interface ListenerOptions {
  port: number
  path: string
  timeoutMs: number
}

const DONE_PAGE =
  'You can close this tab and return to the terminal. The sign-in finishes there, with your authenticator code.\n'
const ERROR_PAGE = 'The sign-in was not completed. Return to the terminal.\n'
const STALE_PAGE = 'Not this one: this sign-in link is stale; finish the one in your newest tab.\n'

/** @throws when the port cannot be bound. */
export function startCallbackListener(options: ListenerOptions): CallbackListener {
  const arrived = Promise.withResolvers<CallbackResult>()
  let expected: string | undefined
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port,
    fetch(request) {
      const url = new URL(request.url)
      if (request.method !== 'GET' || url.pathname !== options.path) return new Response('not found', {status: 404})
      const state = url.searchParams.get('state')
      if (expected === undefined || state !== expected) {
        return new Response(STALE_PAGE, {
          status: 409,
          headers: {'content-type': 'text/plain'},
        })
      }
      const error = url.searchParams.get('error')
      arrived.resolve({
        kind: 'callback',
        state,
        code: url.searchParams.get('code'),
        error,
      })
      return new Response(error === null ? DONE_PAGE : ERROR_PAGE, {headers: {'content-type': 'text/plain'}})
    },
  })
  const timer = setTimeout(() => arrived.resolve({kind: 'timeout'}), options.timeoutMs)
  return {
    port: server.port ?? options.port,
    arm(state) {
      expected = state
    },
    wait: () => arrived.promise,
    close() {
      clearTimeout(timer)
      server.stop(true).catch(() => {})
    },
  }
}
