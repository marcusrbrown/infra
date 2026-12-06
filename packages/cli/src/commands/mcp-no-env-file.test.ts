import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

import {Client} from '@modelcontextprotocol/sdk/client'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {afterAll, beforeAll, describe, expect, test} from 'bun:test'

import {MCP_ALLOWLIST} from './mcp'

/**
 * The real `infra mcp` server, launched the way `opencode.jsonc` launches it (`bun --no-env-file run ... mcp`), in a
 * directory that holds a decoy `.env`. If Bun loaded that file, the decoy key would reach the server. The tools are
 * served from the status token file alone: the sandbox home holds one, and nothing else carries a credential.
 *
 * This is a subprocess test: it starts a real server, but opens no network connection (the one tool called answers
 * before any request) and reaches no host.
 */

const CLI = resolve(import.meta.dir, '../cli.ts')
const DECOY_KEY = 'decoy-key-from-dotenv-must-not-load'

let sandbox: string
let client: Client
let transport: StdioClientTransport

beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'mcp-no-env-'))
  const home = join(sandbox, 'home')
  const cwd = join(sandbox, 'cwd')
  mkdirSync(home, {recursive: true})
  mkdirSync(cwd, {recursive: true})
  // What a repo-root `.env` would hold. With `--no-env-file`, none of it may reach the server.
  writeFileSync(
    join(cwd, '.env'),
    [
      `CLIPROXY_API_KEY=${DECOY_KEY}`,
      `CLIPROXY_MANAGEMENT_KEY=${DECOY_KEY}`,
      'CLIPROXY_URL=http://127.0.0.1:1',
      '',
    ].join('\n'),
  )

  transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--no-env-file', 'run', CLI, 'mcp'],
    cwd,
    // Only what a launched server needs: no host variable, no key, no GITHUB_ACTIONS.
    env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home},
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

  test('cliproxy_models answers unknown with remediation: the decoy key in .env was never loaded', async () => {
    const result = await client.callTool({name: 'cliproxy_models', arguments: {}})
    const text = (result.content as {type: string; text?: string}[])
      .filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join('\n')
    expect(text).toContain('unknown')
    expect(text).toContain('operator')
    expect(text).not.toContain(DECOY_KEY)
    expect(result.isError).not.toBe(true)
  })
})
