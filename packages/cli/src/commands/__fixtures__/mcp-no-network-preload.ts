/// <reference types="bun" />

/**
 * Preloaded into the `infra mcp` subprocess of `mcp-no-env-file.test.ts` (`bun run --preload`). A test seam in that
 * subprocess only, not product code: it refuses every `fetch`, so nothing in the subprocess can reach a network or a store,
 * and it logs each attempt (URL, and whether a credential header was set) to `$INFRA_TEST_FETCH_LOG`.
 */

import {appendFileSync} from 'node:fs'

declare const process: {env: Record<string, string | undefined>}

const logFile = process.env.INFRA_TEST_FETCH_LOG
const realFetch = globalThis.fetch

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request?.url ?? String(input))
    const headers = new Headers(init?.headers ?? request?.headers)
    if (logFile !== undefined) {
      const credential = headers.has('authorization') || headers.has('x-vault-token') || headers.has('x-management-key')
      appendFileSync(logFile, `${JSON.stringify({host: url.hostname, path: url.pathname, credential})}\n`)
    }
    throw new Error(`blocked by the test preload: ${url.hostname}`)
  },
  {preconnect: realFetch.preconnect},
)
