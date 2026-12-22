/**
 * Tier-1 in-process MCP integration test.
 *
 * Uses @modelcontextprotocol/sdk's InMemoryTransport to spin up the MCP server
 * in-process (no subprocess) and assert the tool list + call contracts.
 *
 * // FALLBACK: If InMemoryTransport proves incompatible with @goke/mcp@0.0.10's
 * // transport injection in a future SDK version, switch to subprocess mode:
 * //
 * //   const proc = Bun.spawn(['bun', 'run', 'packages/cli/src/cli.ts', 'mcp'], {
 * //     stdin: 'pipe',
 * //     stdout: 'pipe',
 * //     stderr: 'pipe',
 * //   })
 * //   const transport = new StdioClientTransport({
 * //     readable: proc.stdout,
 * //     writable: proc.stdin,
 * //   })
 * //   const client = new Client({name: 'test-client', version: '1.0.0'}, {capabilities: {}})
 * //   await client.connect(transport)
 * //   // ... same assertions below ...
 * //   await client.close()
 * //   proc.kill()
 */

import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createMcpAction} from '@goke/mcp'
import {Client} from '@modelcontextprotocol/sdk/client'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {ErrorCode} from '@modelcontextprotocol/sdk/types.js'
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from 'bun:test'
import {goke} from 'goke'

import {createCapturedCtx} from '../lib/mcp-ctx-fixture'
import {writeSessionRecord} from '../lib/vault/operator-session-record'
import {statusEnvelopeSchema} from '../status/observation'
import {makeStatusDependencies, withStatusEnv} from './__fixtures__/status-dependencies'
import {registerAgentCommands} from './agent'
import {registerAuthCommands} from './auth'
import {registerAuthStatus} from './auth/status'
import {registerBrokerCommands} from './broker'
import {registerCiCommands} from './ci'
import {registerCliproxyCommands} from './cliproxy'
import {registerDashboardCommands} from './dashboard'
import {registerGatewayCommands} from './gateway'
import {registerKeewebCommands} from './keeweb'
import {MCP_ALLOWLIST, registerMcp} from './mcp'
import {registerMcpLaunch} from './mcp-launch'
import {registerRun} from './run'
import {registerSsh} from './ssh'
import {registerStatus, unifiedStatusAction} from './status'
import {registerTracesCommands} from './traces'
import {registerUmamiCommands} from './umami'
import {registerVaultCommands} from './vault'
import {registerVpnCommands} from './vpn'

// ─── Tool name constants ──────────────────────────────────────────────────────

/**
 * The MCP tool surface, pinned as an INDEPENDENT literal (deliberately NOT
 * derived from MCP_ALLOWLIST) so allowlist drift surfaces as a test failure —
 * per the Tier-1 test bar in packages/cli/AGENTS.md. Read-only tools only.
 */
const EXPECTED_TOOLS = [
  'auth_status',
  'broker_status',
  'cliproxy_models',
  'cliproxy_status',
  'dashboard_status',
  'gateway_status',
  'keeweb_status',
  'status',
  'traces_status',
  'umami_status',
  'vault_status',
  'vpn_status',
].sort()

/**
 * CLI-only commands that must NOT appear in the MCP tool list: the
 * non-interactive/streaming-only commands plus the source-gated sensitive
 * commands (mutating or secret-disclosing).
 */
const CLI_ONLY_TOOLS = [
  // Non-interactive / streaming — excluded since before the source-gate change
  'cliproxy_deploy',
  'cliproxy_login',
  'cliproxy_open',
  'cliproxy_setup',
  'dashboard_deploy',
  'dashboard_logs',
  'gateway_deploy',
  'gateway_logs',
  'gateway_restore',
  'keeweb_deploy',
  'keeweb_open',
  'umami_deploy',
  'umami_logs',
  // Source-gated sensitive commands (mutating or secret-disclosing)
  'gateway_backup',
  'cliproxy_keys_list',
  'cliproxy_keys_add',
  'cliproxy_keys_remove',
  'cliproxy_config_get',
  'cliproxy_config_set',
  'cliproxy_reset-quota',
  // VPN: mutating / sensitive / log-streaming — CLI-only
  'vpn_deploy',
  'vpn_logs',
  'vpn_client_add',
  'vpn_client_list',
  'vpn_client_remove',
  // Broker: mutating / sensitive — CLI-only
  'broker_deploy',
  'broker_logs',
  // Traces: mutating / sensitive — CLI-only (only `traces status` is exposed)
  'traces_deploy',
  'traces_logs',
  'traces_open',
  'traces_ingest_hold',
  'traces_ingest_open',
  'traces_ingest_status',
  'traces_sender_add',
  'traces_sender_list',
  'traces_sender_revoke',
  'traces_reader_add',
  'traces_reader_list',
  'traces_reader_revoke',
  'traces_reader_backend_langfuse',
  'traces_reader_backend_grafana',
  'traces_reader_backend_status',
  // Vault: mutating / secret-bearing / sensitive — CLI-only (only `vault status` is exposed)
  'vault_deploy',
  'vault_unseal',
  'vault_configure',
  'vault_snapshot-token',
  'vault_inputs_import',
  'vault_inputs_recover',
  'vault_inputs_set',
  'vault_inputs_unset',
  'vault_inputs_status',
  // Auth: sign-in, session and token lifecycle — CLI-only (only `auth status` is exposed)
  'login',
  'logout',
  'auth_revoke-all',
  'auth_status-token_issue',
  'auth_status-token_list',
  'auth_status-token_revoke',
  'auth_reads',
  // Ssh: arbitrary commands as root over an operator certificate — CLI-only
  'ssh',
  // Snapshot writes the public history directory: CLI-only, run by the status-snapshot workflow
  'status_snapshot',
].sort()

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildTestCli(): ReturnType<typeof goke> {
  const cli = goke('infra')
  cli.option('--verbose', 'Enable verbose output for all commands')
  // Mirrors the registrations in ../cli.ts: a group left out here is a group whose tools this test cannot see.
  registerKeewebCommands(cli)
  registerAgentCommands(cli)
  registerAuthCommands(cli)
  registerCiCommands(cli)
  registerCliproxyCommands(cli)
  registerBrokerCommands(cli)
  registerGatewayCommands(cli)
  registerUmamiCommands(cli)
  registerDashboardCommands(cli)
  registerVpnCommands(cli)
  registerTracesCommands(cli)
  registerVaultCommands(cli)
  registerRun(cli)
  registerSsh(cli)
  registerStatus(cli)
  registerMcp(cli)
  registerMcpLaunch(cli)
  return cli
}

// ─── Suite ────────────────────────────────────────────────────────────────────

describe('mcp integration (Tier-1, in-process)', () => {
  let client: Client

  beforeAll(async () => {
    const cli = buildTestCli()

    // Simulate goke having matched the 'mcp' command so createMcpAction
    // auto-excludes it from the tool list (it reads cli.matchedCommandName).
    cli.matchedCommandName = 'mcp'

    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()

    // createMcpAction supports a custom createTransport factory (Option A).
    // We inject the in-memory server transport so no stdio is involved.
    const mcpAction = createMcpAction({
      cli,
      commandFilter: (name: string) => MCP_ALLOWLIST.has(name),
      createTransport: () => serverTransport,
    })

    // Start the server (non-blocking — server.connect() resolves once the
    // transport handshake completes, then the server listens for requests).
    await mcpAction()

    client = new Client({name: 'test-client', version: '1.0.0'}, {capabilities: {}})
    await client.connect(clientTransport)
  })

  afterAll(async () => {
    await client?.close()
  })

  // ── tools/list assertions ──────────────────────────────────────────────────

  test('tools/list returns exactly the allowlist tool names', async () => {
    const result = await client.listTools()
    const names = result.tools.map((t: {name: string}) => t.name).sort()
    expect(names).toEqual(EXPECTED_TOOLS)
  })

  test('source-gated sensitive commands are absent from the MCP tool list', async () => {
    const result = await client.listTools()
    const names = new Set(result.tools.map((t: {name: string}) => t.name))
    for (const excluded of CLI_ONLY_TOOLS) {
      expect(names.has(excluded)).toBe(false)
    }
  })

  test('every tool advertises the global --verbose option as an optional boolean', async () => {
    const result = await client.listTools()
    const toolsByName = new Map(result.tools.map(tool => [tool.name, tool]))
    for (const name of EXPECTED_TOOLS) {
      const tool = toolsByName.get(name)
      expect(tool, `tool ${name} is listed`).toBeDefined()
      expect(tool?.inputSchema.properties?.verbose, `tool ${name} advertises verbose`).toMatchObject({type: 'boolean'})
      expect(tool?.inputSchema.required ?? [], `tool ${name} does not require verbose`).not.toContain('verbose')
    }
  })
})

// ─── cliproxy_models end-to-end call (Tier-1, in-process) ────────────────────

const MODELS_RESPONSE = {
  object: 'list',
  data: [
    {id: 'claude-opus-4', object: 'model', owned_by: 'anthropic', created: 1_710_000_000},
    {id: 'claude-sonnet-4-5', object: 'model', owned_by: 'anthropic', created: 1_715_000_000},
    {id: 'gpt-4o', object: 'model', owned_by: 'openai', created: 1_705_000_000},
  ],
}

type FetchReplacement = (url: string, init?: RequestInit) => Promise<Response>

function createFetchImplementation(handler: FetchReplacement): typeof fetch {
  const originalFetch = globalThis.fetch
  return Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      if (typeof input !== 'string') {
        throw new TypeError(`Unexpected non-string fetch input: ${String(input)}`)
      }

      return handler(input, init)
    },
    {preconnect: originalFetch.preconnect},
  )
}

describe('cliproxy_models MCP tool (Tier-1, in-process call)', () => {
  let callClient: Client
  const originalFetch = globalThis.fetch
  let savedApiKey: string | undefined

  beforeAll(async () => {
    const cli = buildTestCli()
    cli.matchedCommandName = 'mcp'

    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()

    const mcpAction = createMcpAction({
      cli,
      commandFilter: (name: string) => MCP_ALLOWLIST.has(name),
      createTransport: () => serverTransport,
    })

    await mcpAction()

    callClient = new Client({name: 'test-client-models', version: '1.0.0'}, {capabilities: {}})
    await callClient.connect(clientTransport)
  })

  afterAll(async () => {
    await callClient?.close()
  })

  beforeEach(() => {
    savedApiKey = process.env.CLIPROXY_API_KEY
    process.env.CLIPROXY_API_KEY = 'test-mcp-api-key'
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (savedApiKey === undefined) {
      delete process.env.CLIPROXY_API_KEY
    } else {
      process.env.CLIPROXY_API_KEY = savedApiKey
    }
  })

  test('listTools() includes cliproxy_models', async () => {
    const result = await callClient.listTools()
    const names = result.tools.map((t: {name: string}) => t.name)
    expect(names).toContain('cliproxy_models')
  })

  test('calling cliproxy_models returns captured model-list text with expected model ids', async () => {
    globalThis.fetch = createFetchImplementation(async url => {
      if (url.includes('/v1/models')) {
        return new Response(JSON.stringify(MODELS_RESPONSE), {
          status: 200,
          headers: {'content-type': 'application/json'},
        })
      }

      throw new Error(`Unexpected fetch: ${url}`)
    })

    const result = await callClient.callTool({name: 'cliproxy_models', arguments: {}})

    // MCP tool result is an array of content blocks; join text content for assertion
    const content = result.content as {type: string; text?: string}[]
    const text = content
      .filter(c => c.type === 'text')
      .map(c => c.text ?? '')
      .join('\n')

    expect(text).toContain('claude-opus-4')
    expect(text).toContain('claude-sonnet-4-5')
    expect(text).toContain('gpt-4o')
  })

  // `--verbose` is a plain (schema-less) boolean option. Like argv it takes only booleans and strings, and a string
  // must read as true/false; anything else is rejected before the action runs.
  test.each([
    {label: 'a non-string/boolean value', value: {}, message: 'Invalid argument verbose'},
    {label: 'an unparseable string', value: 'not-a-bool', message: 'Invalid value for --verbose'},
  ])('rejects $label for verbose as InvalidParams before the action runs', async ({value, message}) => {
    const fetchCalls: string[] = []
    globalThis.fetch = createFetchImplementation(async url => {
      fetchCalls.push(url)
      throw new Error(`Unexpected fetch: ${url}`)
    })

    await expect(callClient.callTool({name: 'cliproxy_models', arguments: {verbose: value}})).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(message),
    })
    expect(fetchCalls).toEqual([])
  })
})

// ─── status --json through the MCP capture path (Tier-1, in-process call) ────

async function connectStatusClient(overrides?: Parameters<typeof makeStatusDependencies>[0]): Promise<Client> {
  const cli = goke('infra')
  registerStatus(cli, makeStatusDependencies(overrides))
  cli.matchedCommandName = 'mcp'

  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  await createMcpAction({
    cli,
    commandFilter: (name: string) => MCP_ALLOWLIST.has(name),
    createTransport: () => serverTransport,
  })()

  const client = new Client({name: 'test-client-status', version: '1.0.0'}, {capabilities: {}})
  await client.connect(clientTransport)
  return client
}

function textBlocks(result: Awaited<ReturnType<Client['callTool']>>): string[] {
  return (result.content as {type: string; text?: string}[])
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
}

describe('status MCP tool (Tier-1, in-process call)', () => {
  test('returns one parseable JSON block that equals the CLI output, with no stderr', async () => {
    const client = await connectStatusClient()
    try {
      const result = await withStatusEnv(() => client.callTool({name: 'status', arguments: {json: true}}))
      const cli = createCapturedCtx()
      await withStatusEnv(() => unifiedStatusAction({json: true}, cli.ctx, makeStatusDependencies()))

      const blocks = textBlocks(result)
      expect(blocks).toHaveLength(1)
      const [json = ''] = blocks
      expect(statusEnvelopeSchema.safeParse(JSON.parse(json)).success).toBe(true)
      // The MCP capture appends the console newline.
      expect(json.trimEnd()).toBe(cli.captured.stdout[0] ?? '')
      expect(result.isError).not.toBe(true)
    } finally {
      await client.close()
    }
  })

  test('reports a collector failure inside the JSON: one block, equal to the CLI stdout, nothing on stderr', async () => {
    const failing = {
      getGatewayStatusSummary: async () => {
        throw new Error('Gateway exploded')
      },
    }
    const client = await connectStatusClient(failing)
    try {
      const result = await withStatusEnv(() => client.callTool({name: 'status', arguments: {json: true}}))
      const cli = createCapturedCtx()
      await withStatusEnv(() => unifiedStatusAction({json: true}, cli.ctx, makeStatusDependencies(failing)))

      const blocks = textBlocks(result)
      expect(blocks).toHaveLength(1)
      const [json = ''] = blocks
      const envelope = statusEnvelopeSchema.parse(JSON.parse(json))
      expect(envelope.apps.find(entry => entry.app === 'gateway')?.observations[1]?.result).toBe('unknown')
      expect(json.trimEnd()).toBe(cli.captured.stdout[0] ?? '')
      expect(cli.captured.stderr).toEqual([])
      expect(json).not.toContain('Gateway exploded')
    } finally {
      await client.close()
    }
  })
})

// ─── auth status through the MCP capture path (Tier-1, in-process call) ──────

describe('auth status MCP tool (Tier-1, in-process call)', () => {
  const now = new Date('2026-12-05T12:00:00.000Z')

  async function call(arrange: (home: string) => void): Promise<{isError: unknown; body: unknown}> {
    const home = mkdtempSync(join(tmpdir(), 'mcp-auth-status-'))
    try {
      arrange(home)
      const cli = goke('infra')
      registerAuthStatus(cli, {env: {VAULT_HOST: 'vault.example.test'}, home, now: () => now})
      cli.matchedCommandName = 'mcp'
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
      await createMcpAction({
        cli,
        commandFilter: (name: string) => MCP_ALLOWLIST.has(name),
        createTransport: () => serverTransport,
      })()
      const client = new Client({name: 'test-client-auth', version: '1.0.0'}, {capabilities: {}})
      await client.connect(clientTransport)
      try {
        const result = await client.callTool({name: 'auth_status', arguments: {json: true}})
        const blocks = textBlocks(result)
        expect(blocks).toHaveLength(1)
        return {isError: result.isError, body: JSON.parse(blocks[0] ?? '')}
      } finally {
        await client.close()
      }
    } finally {
      rmSync(home, {recursive: true, force: true})
    }
  }

  test('returns active as a normal result', async () => {
    const {isError, body} = await call(home => {
      writeSessionRecord(home, {
        origin: 'https://vault.example.test',
        signedInAt: now.toISOString(),
        expiresAt: '2026-12-05T13:00:00.000Z',
      })
    })
    expect(isError).not.toBe(true)
    expect(body).toMatchObject({state: 'active', minutesLeft: 60})
  })

  test('returns signed-out as a normal result, not a tool error', async () => {
    const {isError, body} = await call(() => {})
    expect(isError).not.toBe(true)
    expect(body).toEqual({schemaVersion: 1, generatedAt: now.toISOString(), state: 'signed-out'})
  })
})
