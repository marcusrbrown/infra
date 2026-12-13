/// <reference types="bun" />

/**
 * Preloaded into the `infra mcp-launch` subprocess of `mcp-launch-handshake.test.ts` (`bun run --preload`). A test seam in
 * that subprocess only, not product code. It stands in for the store: the one request the launcher makes, a read of
 * `mcp/discord` with the service token the test issued, is answered with a made-up record. Every other request, and that
 * one with any other token, is refused and logged to `$INFRA_TEST_FETCH_LOG`, so nothing can reach a real network or store.
 */

import {appendFileSync} from 'node:fs'

declare const process: {env: Record<string, string | undefined>}

const logFile = process.env.INFRA_TEST_FETCH_LOG
const expectedToken = process.env.INFRA_TEST_SERVICE_TOKEN
const expectedUrl = `https://${process.env.VAULT_HOST ?? ''}/v1/kv/data/mcp/discord`
const realFetch = globalThis.fetch

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request?.url ?? String(input))
    const headers = new Headers(init?.headers ?? request?.headers)
    const token = headers.get('x-vault-token')
    const allowed = url.href === expectedUrl && token !== null && token === expectedToken
    if (logFile !== undefined) {
      appendFileSync(logFile, `${JSON.stringify({host: url.hostname, path: url.pathname, allowed})}\n`)
    }
    if (!allowed) throw new Error(`blocked by the test preload: ${url.hostname}`)
    return Response.json({
      data: {
        data: {MCP_DISCORD_TOKEN: 'discord-mcp-credential-from-the-record', MCP_DISCORD_GUILD_ID: '4242'},
        metadata: {version: 1},
      },
    })
  },
  {preconnect: realFetch.preconnect},
)
