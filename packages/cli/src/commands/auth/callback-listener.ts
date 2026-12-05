/**
 * The one-shot loopback listener for the browser redirect. It binds 127.0.0.1 only, answers `GET <path>` and hands the
 * first query to the caller. Any other path or method is a 404 and changes nothing.
 */

export type CallbackResult =
  {kind: 'callback'; state: string | null; code: string | null; error: string | null} | {kind: 'timeout'}

export interface CallbackListener {
  /** The bound port (the real one when 0 was asked for). */
  readonly port: number
  /** Resolves with the first request to the callback path, or `timeout`. */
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

/** @throws when the port cannot be bound. */
export function startCallbackListener(options: ListenerOptions): CallbackListener {
  const arrived = Promise.withResolvers<CallbackResult>()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port,
    fetch(request) {
      const url = new URL(request.url)
      if (request.method !== 'GET' || url.pathname !== options.path) return new Response('not found', {status: 404})
      const error = url.searchParams.get('error')
      arrived.resolve({
        kind: 'callback',
        state: url.searchParams.get('state'),
        code: url.searchParams.get('code'),
        error,
      })
      return new Response(error === null ? DONE_PAGE : ERROR_PAGE, {headers: {'content-type': 'text/plain'}})
    },
  })
  const timer = setTimeout(() => arrived.resolve({kind: 'timeout'}), options.timeoutMs)
  return {
    port: server.port ?? options.port,
    wait: () => arrived.promise,
    close() {
      clearTimeout(timer)
      server.stop(true).catch(() => {})
    },
  }
}
