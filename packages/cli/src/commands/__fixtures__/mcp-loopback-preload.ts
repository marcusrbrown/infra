/// <reference types="bun" />

/**
 * Preloaded into the `infra mcp` subprocess of `mcp-no-env-file.test.ts` (`bun run --preload`). It is a test seam in the
 * test's own subprocess, not product code: the store's origin is `https://<dns name>` by design, so the only way to serve
 * `config/hosts` from a loopback HTTP server without touching that rule is to redirect the one store name here.
 *
 * - A request to `https://vault.example.test/...` goes to `http://127.0.0.1:$INFRA_TEST_STORE_PORT/...`.
 * - Every other request is refused here, never sent, and logged. Nothing in the subprocess can reach a network.
 * - Every request is appended to `$INFRA_TEST_FETCH_LOG` as a JSON line: URL, whether it carried a credential header.
 */

import {appendFileSync} from 'node:fs'

declare const process: {env: Record<string, string | undefined>}

const STORE_HOST = 'vault.example.test'
const port = process.env.INFRA_TEST_STORE_PORT
const logFile = process.env.INFRA_TEST_FETCH_LOG
const realFetch = globalThis.fetch

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request?.url ?? String(input))
    const headers = new Headers(init?.headers ?? request?.headers)
    const credential = headers.has('authorization') || headers.has('x-vault-token') || headers.has('x-management-key')
    if (logFile !== undefined) {
      appendFileSync(
        logFile,
        `${JSON.stringify({url: url.toString(), host: url.hostname, path: url.pathname, credential})}\n`,
      )
    }
    if (url.hostname === STORE_HOST && port !== undefined) {
      return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {...init, redirect: 'manual'})
    }
    throw new Error(`blocked by the test preload: ${url.hostname}`)
  },
  {preconnect: realFetch.preconnect},
)
