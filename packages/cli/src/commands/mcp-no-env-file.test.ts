import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

import {Client} from '@modelcontextprotocol/sdk/client'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {afterAll, beforeAll, describe, expect, test} from 'bun:test'

import {UNDER_BUN_TEST_ENV} from '../lib/auth/helper'
import {MCP_ALLOWLIST} from './mcp'

/**
 * The real `infra mcp` server, launched the way `opencode.jsonc` launches it (`bun --no-env-file run ... mcp`), in a
 * directory that holds a decoy `.env`. `--no-env-file` stops Bun loading the repo-root `.env`, so the secrets that file
 * holds never reach the server. That is all this test claims: the server still serves its allowlisted tools, and the decoy
 * never reaches a tool.
 *
 * It does not say what the server inherits from its parent: the MCP server runs the same code as the CLI, with the
 * environment its launcher gives it.
 *
 * Hermetic: a preload (`__fixtures__/mcp-no-network-preload.ts`) refuses every `fetch` and logs it, so no network and no
 * store can be reached. No host variable is set, so no ssh runs.
 */

const CLI = resolve(import.meta.dir, '../cli.ts')
const PRELOAD = resolve(import.meta.dir, '__fixtures__/mcp-no-network-preload.ts')
// The test run's own preload: every certificate flag off, so the server never opens a store session whatever ships on.
const CERT_HOSTS_OFF_PRELOAD = resolve(import.meta.dir, '../test-preload.ts')
const DECOY_KEY = 'decoy-key-from-dotenv-must-not-load'

let sandbox: string
let client: Client
let fetchLog: string

function loggedFetches(): {host: string; path: string; credential: boolean}[] {
  return existsSync(fetchLog)
    ? readFileSync(fetchLog, 'utf-8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as {host: string; path: string; credential: boolean})
    : []
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as {type: string; text?: string}[])
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
    .join('\n')
}

beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'mcp-no-env-'))
  const home = join(sandbox, 'home')
  const cwd = join(sandbox, 'cwd')
  mkdirSync(home, {recursive: true})
  mkdirSync(cwd, {recursive: true})
  // What a repo-root `.env` would hold. With `--no-env-file`, none of it may load.
  writeFileSync(
    join(cwd, '.env'),
    [
      `CLIPROXY_API_KEY=${DECOY_KEY}`,
      `CLIPROXY_MANAGEMENT_KEY=${DECOY_KEY}`,
      `GATEWAY_HOST=gateway.decoy.example.test`,
      'CLIPROXY_URL=http://127.0.0.1:1',
      '',
    ].join('\n'),
  )
  fetchLog = join(sandbox, 'fetch.log')

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--no-env-file', 'run', '--preload', CERT_HOSTS_OFF_PRELOAD, '--preload', PRELOAD, CLI, 'mcp'],
    cwd,
    // The marker keeps the Touch ID helper's fail-safe on in the child, which has no other way to know.
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      [UNDER_BUN_TEST_ENV]: '1',
      INFRA_TEST_FETCH_LOG: fetchLog,
    },
    stderr: 'pipe',
  })
  client = new Client({name: 'test-client-no-env', version: '1.0.0'}, {capabilities: {}})
  await client.connect(transport)
})

afterAll(async () => {
  await client?.close()
  rmSync(sandbox, {recursive: true, force: true})
})

describe('infra mcp launched with --no-env-file', () => {
  test('serves every allowlisted tool, and only those', async () => {
    const names = (await client.listTools()).tools.map(tool => tool.name).sort()
    expect(names).toEqual([...MCP_ALLOWLIST].map(name => name.replaceAll(' ', '_')).sort())
  })

  test('the decoy .env was never loaded: cliproxy_models finds no key, and nothing was requested', async () => {
    const result = await client.callTool({name: 'cliproxy_models', arguments: {}})
    const text = textOf(result)
    expect(result.isError).toBe(true)
    expect(text).toContain('No API key')
    expect(text).not.toContain(DECOY_KEY)
    expect(loggedFetches()).toEqual([])
  })

  test('the decoy host was never loaded: gateway_status finds no host', async () => {
    const result = await client.callTool({name: 'gateway_status', arguments: {}})
    const text = textOf(result)
    expect(text).toContain('Gateway host not set')
    expect(text).not.toContain('decoy')
  })

  test('auth_status answers signed out, as a normal result', async () => {
    const result = await client.callTool({name: 'auth_status', arguments: {}})
    expect(result.isError).not.toBe(true)
    expect(textOf(result)).toContain('Operator session: signed out')
  })

  // One call per allowlisted tool, in sequence: 2-4 s locally, past the 5 s default on a slow runner.
  test('every other allowlisted tool answers with no .env: no crash, no decoy, and nothing outside the blocked fetch', async () => {
    // These are the tools whose inputs used to come from the repo `.env`. With it gone they either report what is not
    // configured or use a public default, and none of them hangs or leaks a decoy.
    const seen: Record<string, string> = {}
    for (const name of [...MCP_ALLOWLIST].map(entry => entry.replaceAll(' ', '_'))) {
      const result = await client.callTool({name, arguments: {}})
      const text = textOf(result)
      seen[name] = text
      expect(text, name).not.toContain(DECOY_KEY)
      expect(text, name).not.toContain('decoy')
    }
    expect(Object.keys(seen).toSorted()).toEqual([...MCP_ALLOWLIST].map(entry => entry.replaceAll(' ', '_')).toSorted())
    // The only requests are the ones the preload refuses, and none carries a credential.
    for (const request of loggedFetches()) expect(request.credential, request.host).toBe(false)
  }, 30_000)
})
