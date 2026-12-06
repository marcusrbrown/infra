import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

import {Client} from '@modelcontextprotocol/sdk/client'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {afterAll, beforeAll, describe, expect, test} from 'bun:test'

import {FAKE_ORIGIN} from '../lib/vault/__fixtures__/fakes'
import {statusTokenPath, writeStatusToken} from '../lib/vault/status-token-file'
import {MCP_ALLOWLIST} from './mcp'

/**
 * The real `infra mcp` server, launched the way `opencode.jsonc` launches it (`bun --no-env-file run ... mcp`), in a
 * directory that holds a decoy `.env`, with an environment that also carries what a careless parent could pass: an agent
 * socket, a static key for every host, the proxy keys and a host name for each app. The sandbox home holds a status token
 * file for consumer `mcp`, and the store is a fake HTTP server on loopback that serves `config/hosts`.
 *
 * Hermetic: a preload (`__fixtures__/mcp-loopback-preload.ts`) sends the one store name to that loopback server and
 * refuses every other request, so no network is reachable. `ssh` on PATH is a stub that only records that it ran, so no
 * host is reachable either. The test asserts the tools answer `unknown`, the stub never ran, and nothing carrying a
 * credential was requested.
 */

const CLI = resolve(import.meta.dir, '../cli.ts')
const PRELOAD = resolve(import.meta.dir, '__fixtures__/mcp-loopback-preload.ts')
const DECOY_KEY = 'decoy-key-from-dotenv-must-not-load'

const DECOY_ENV = {
  SSH_AUTH_SOCK: '/tmp/decoy-agent.sock',
  GATEWAY_SSH_KEY: DECOY_KEY,
  UMAMI_SSH_KEY: DECOY_KEY,
  DASHBOARD_SSH_KEY: DECOY_KEY,
  TRACES_SSH_KEY: DECOY_KEY,
  VPN_SSH_KEY: DECOY_KEY,
  CLIPROXY_SSH_KEY: DECOY_KEY,
  CLIPROXY_API_KEY: DECOY_KEY,
  CLIPROXY_MANAGEMENT_KEY: DECOY_KEY,
  GATEWAY_HOST: 'gateway.decoy.test',
  UMAMI_DOMAIN: 'umami.decoy.test',
  DASHBOARD_DOMAIN: 'dashboard.decoy.test',
  TRACES_HOST: 'traces.decoy.test',
  VPN_HOST: 'vpn.decoy.test',
}

let sandbox: string
let client: Client
let transport: StdioClientTransport
let store: ReturnType<typeof Bun.serve>
const storeRequests: string[] = []
let fetchLog: string
let sshLog: string

function loggedFetches(): {url: string; host: string; path: string; credential: boolean}[] {
  return existsSync(fetchLog)
    ? readFileSync(fetchLog, 'utf-8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as {url: string; host: string; path: string; credential: boolean})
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

  // A status token for consumer `mcp`, which is the file the MCP server reads.
  writeStatusToken(
    statusTokenPath(home, 'mcp'),
    {
      version: 1,
      consumer: 'mcp',
      origin: FAKE_ORIGIN,
      accessor: 'accessor-0002',
      token: 'hvs.mcp-status-token-for-tests-000001',
      issuedAt: new Date(Date.now() - 86_400_000).toISOString(),
      expiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
    },
    {replace: false},
  )

  // A fake store on loopback that serves config/hosts. With every host flag off nothing should ask it for anything.
  store = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      storeRequests.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({data: {data: {GATEWAY_HOST: 'gateway.store.test'}}})
    },
  })

  // `ssh` on PATH records that it ran and does nothing else.
  const bin = join(sandbox, 'bin')
  mkdirSync(bin)
  sshLog = join(sandbox, 'ssh.log')
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\necho "ssh $*" >> "${sshLog}"\nexit 255\n`)
  chmodSync(join(bin, 'ssh'), 0o755)
  fetchLog = join(sandbox, 'fetch.log')

  transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--no-env-file', 'run', '--preload', PRELOAD, CLI, 'mcp'],
    cwd,
    env: {
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      HOME: home,
      VAULT_HOST: 'vault.example.test',
      INFRA_TEST_STORE_PORT: String(store.port),
      INFRA_TEST_FETCH_LOG: fetchLog,
      ...DECOY_ENV,
    },
    stderr: 'pipe',
  })
  client = new Client({name: 'test-client-no-env', version: '1.0.0'}, {capabilities: {}})
  await client.connect(transport)
})

afterAll(async () => {
  await client?.close()
  await store?.stop(true)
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

  test.each(['gateway_status', 'umami_status', 'dashboard_status', 'traces_status', 'vpn_status', 'status'])(
    '%s is unknown with every host flag off: no ssh ran and nothing with a credential was requested',
    async name => {
      const result = await client.callTool({name, arguments: name === 'status' ? {json: true} : {}})
      const text = textOf(result)
      expect(text).not.toContain(DECOY_KEY)
      if (name === 'status') {
        expect(text).toContain('"unknown"')
      } else {
        expect(text.toLowerCase()).toContain('unknown')
      }
      expect(existsSync(sshLog)).toBe(false)
      expect(loggedFetches().filter(entry => entry.credential)).toEqual([])
    },
  )

  test('cliproxy_status and cliproxy_models ignore the proxy keys: unknown, and no request to the proxy carries a credential', async () => {
    const status = textOf(await client.callTool({name: 'cliproxy_status', arguments: {}}))
    const models = textOf(await client.callTool({name: 'cliproxy_models', arguments: {}}))
    expect(status).not.toContain(DECOY_KEY)
    expect(models).not.toContain(DECOY_KEY)
    expect(status.toLowerCase()).toMatch(/management checks[\s\S]*unknown/)
    expect(models).toContain('unknown')
    expect(existsSync(sshLog)).toBe(false)
    const fetches = loggedFetches()
    expect(fetches.filter(entry => entry.credential)).toEqual([])
    // The only proxy request a status tool may make is the public health probe.
    const proxy = fetches.filter(entry => entry.host.includes('cliproxy'))
    expect(proxy.filter(entry => entry.path !== '/healthz')).toEqual([])
  })

  test('the store was never asked for anything: with every flag off the hosts are env only', () => {
    expect(storeRequests).toEqual([])
  })
})
