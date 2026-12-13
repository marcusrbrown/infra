import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'

import {Client} from '@modelcontextprotocol/sdk/client'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {afterAll, beforeAll, describe, expect, test} from 'bun:test'

import {UNDER_BUN_TEST_ENV} from '../lib/auth/helper'
import {serviceTokenPath, writeStatusToken} from '../lib/vault/status-token-file'
import {DISCORD_IMAGE} from './mcp-launch'

/**
 * The real launcher, started the way `opencode.jsonc` starts it (`bun --no-env-file run ... mcp-launch discord`), in a
 * directory that holds a decoy `.env` and `.env.bak`, speaking MCP to a real MCP client. Two stand-ins, both in the
 * subprocess only: a preload that answers the one store read the launcher makes, and a `docker` on PATH that is a tiny MCP
 * server. The fake docker records how it was started: its arguments and the names (and the Discord values) in its
 * environment. So the handshake is real, and what the container would have been given is checked from the outside.
 */

const CLI = resolve(import.meta.dir, '../cli.ts')
const PRELOAD = resolve(import.meta.dir, '__fixtures__/mcp-launch-store-preload.ts')
const SERVICE_TOKEN = 'hvs.launcher-handshake-token-00001'
const DECOY = 'decoy-from-dotenv-must-not-reach-the-container'
const ORIGIN = 'https://vault.example.test'

let sandbox: string
let home: string
let cwd: string
let dockerLog: string
let fetchLog: string
let launcherEnv: Record<string, string>

function fakeDocker(log: string): string {
  return String.raw`#!${process.execPath}
import {appendFileSync} from 'node:fs'
appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  argv: process.argv.slice(2),
  names: Object.keys(process.env).sort(),
  token: process.env.DISCORD_TOKEN,
  guild: process.env.DISCORD_GUILD_ID,
}) + '\n')
const send = message => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n')
let buffered = ''
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk)
  let newline = buffered.indexOf('\n')
  while (newline !== -1) {
    const line = buffered.slice(0, newline).trim()
    buffered = buffered.slice(newline + 1)
    newline = buffered.indexOf('\n')
    if (line === '') continue
    const request = JSON.parse(line)
    if (request.id === undefined) continue
    if (request.method === 'initialize') {
      send({id: request.id, result: {protocolVersion: request.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'fake-discord', version: '0.0.0'}}})
    } else if (request.method === 'tools/list') {
      send({id: request.id, result: {tools: [{name: 'ping', description: 'ping', inputSchema: {type: 'object', properties: {}}}]}})
    } else if (request.method === 'tools/call') {
      send({id: request.id, result: {content: [{type: 'text', text: process.env.DISCORD_TOKEN === 'discord-mcp-credential-from-the-record' ? 'logged in' : 'wrong credential'}]}})
    } else {
      send({id: request.id, error: {code: -32601, message: 'no such method'}})
    }
  }
}
`
}

function dockerShim(script: string): string {
  return `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(script)} "$@"\n`
}

function launched(): {argv: string[]; names: string[]; token: string; guild: string}[] {
  return existsSync(dockerLog)
    ? readFileSync(dockerLog, 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as {argv: string[]; names: string[]; token: string; guild: string})
    : []
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'mcp-launch-'))
  home = join(sandbox, 'home')
  cwd = join(sandbox, 'cwd')
  const bin = join(sandbox, 'bin')
  for (const dir of [home, cwd, bin]) mkdirSync(dir, {recursive: true})
  dockerLog = join(sandbox, 'docker.log')
  fetchLog = join(sandbox, 'fetch.log')
  writeFileSync(join(bin, 'docker.mjs'), fakeDocker(dockerLog))
  writeFileSync(join(bin, 'docker'), dockerShim(join(bin, 'docker.mjs')))
  chmodSync(join(bin, 'docker'), 0o755)
  // What a repo-root `.env` and the backup of one would hold. With `--no-env-file`, none of it may load, and the
  // launcher forwards nothing from its own environment anyway.
  for (const name of ['.env', '.env.bak']) {
    writeFileSync(
      join(cwd, name),
      [
        `DISCORD_TOKEN=${DECOY}`,
        `DISCORD_GUILD_ID=${DECOY}`,
        'VAULT_HOST=evil.example.test',
        `CLIPROXY_API_KEY=${DECOY}`,
        '',
      ].join('\n'),
    )
  }
  writeStatusToken(
    serviceTokenPath(home, 'mcp-discord'),
    {
      version: 1,
      consumer: 'mcp-discord',
      origin: ORIGIN,
      accessor: 'acc-handshake',
      token: SERVICE_TOKEN,
      issuedAt: new Date(Date.now() - 86_400_000).toISOString(),
      expiresAt: new Date(Date.now() + 80 * 86_400_000).toISOString(),
    },
    {replace: false},
  )
  launcherEnv = {
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    VAULT_HOST: 'vault.example.test',
    INFRA_TEST_SERVICE_TOKEN: SERVICE_TOKEN,
    INFRA_TEST_FETCH_LOG: fetchLog,
    [UNDER_BUN_TEST_ENV]: '1',
  }
})

afterAll(() => {
  rmSync(sandbox, {recursive: true, force: true})
})

describe('infra mcp-launch discord, started as opencode.jsonc starts it', () => {
  test('completes a real MCP handshake, and the container got exactly the two Discord names from the record', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-env-file', 'run', '--preload', PRELOAD, CLI, 'mcp-launch', 'discord'],
      cwd,
      env: launcherEnv,
      stderr: 'pipe',
    })
    const client = new Client({name: 'test-client-launch', version: '1.0.0'}, {capabilities: {}})
    try {
      await client.connect(transport)
      const tools = (await client.listTools()).tools.map(tool => tool.name)
      expect(tools).toEqual(['ping'])
      const result = await client.callTool({name: 'ping', arguments: {}})
      expect(JSON.stringify(result.content)).toContain('logged in')
    } finally {
      await client.close()
    }

    const [start, ...more] = launched()
    expect(more).toEqual([])
    expect(start?.argv).toEqual(['run', '--rm', '-i', '-e', 'DISCORD_TOKEN', '-e', 'DISCORD_GUILD_ID', DISCORD_IMAGE])
    // The Discord values came from the record (the preload's), never from the decoy `.env` or the launcher's own
    // environment, and the store token never reached the container's environment.
    expect(start?.token).toBe('discord-mcp-credential-from-the-record')
    expect(start?.guild).toBe('4242')
    // `sh` (the shim) adds PWD, SHLVL and `_` of its own; they carry no value from the launcher.
    expect(start?.names.filter(name => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(name))).toEqual([
      'DISCORD_GUILD_ID',
      'DISCORD_TOKEN',
      'HOME',
      'PATH',
    ])
    expect(JSON.stringify(start)).not.toContain(DECOY)
    expect(JSON.stringify(start)).not.toContain(SERVICE_TOKEN)

    // One store request, to the one record, with the one token.
    const requests = readFileSync(fetchLog, 'utf8')
      .split('\n')
      .filter(line => line !== '')
      .map(line => JSON.parse(line) as {host: string; path: string; allowed: boolean})
    expect(requests).toEqual([{host: 'vault.example.test', path: '/v1/kv/data/mcp/discord', allowed: true}])
  })

  test('with no token, it fails at once: the reason on stderr, nothing on stdout, and no container', async () => {
    const before = launched().length
    const emptyHome = join(sandbox, 'empty-home')
    mkdirSync(emptyHome, {recursive: true})
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', 'run', '--preload', PRELOAD, CLI, 'mcp-launch', 'discord'],
      {cwd, env: {...launcherEnv, HOME: emptyHome}, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe'},
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('infra auth status-token issue --role mcp-discord')
    expect(launched()).toHaveLength(before)
  })

  test('with docker missing from PATH: stderr says to put it on PATH, stdout is empty, the exit is nonzero', async () => {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', 'run', '--preload', PRELOAD, CLI, 'mcp-launch', 'discord'],
      {
        cwd,
        // No shim directory, and no docker on the rest of PATH in the sandbox: only the directory holding bun.
        env: {...launcherEnv, PATH: dirname(process.execPath)},
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain('docker')
    expect(stderr).toContain('PATH')
    expect(stderr).not.toContain('discord-mcp-credential-from-the-record')
    expect(stderr).not.toContain(SERVICE_TOKEN)
  })
})
