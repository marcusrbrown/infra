import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../lib/mcp-ctx-fixture'
import {fakeStore, forbiddenFetch, unreachableFetch, type RouteHandler} from '../lib/vault/__fixtures__/fakes'
import {loadInputManifest} from '../lib/vault/input-manifest'
import {serviceTokenPath, writeStatusToken} from '../lib/vault/status-token-file'
import {
  DISCORD_CONTAINER_ENV,
  DISCORD_IMAGE,
  launchMcp,
  mcpLaunchAction,
  type McpLaunchDeps,
  type SpawnedContainer,
} from './mcp-launch'

const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000
const ORIGIN = 'https://vault.example.test'
const SERVICE_TOKEN = 'hvs.discord-launcher-token-0000001'
const DISCORD_SECRET = 'discord-mcp-bot-token-not-the-gateway-bot'
const GUILD = '1234567890'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mcp-launch-test-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function seedToken(options: {expiresInDays?: number; origin?: string; accessor?: string} = {}): void {
  writeStatusToken(
    serviceTokenPath(home, 'mcp-discord'),
    {
      version: 1,
      consumer: 'mcp-discord',
      origin: options.origin ?? ORIGIN,
      accessor: options.accessor ?? 'acc-discord',
      token: SERVICE_TOKEN,
      issuedAt: new Date(NOW.getTime() - 5 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + (options.expiresInDays ?? 80) * DAY).toISOString(),
    },
    {replace: false},
  )
}

const RECORD: RouteHandler = {
  status: 200,
  body: {
    data: {
      data: {
        MCP_DISCORD_TOKEN: DISCORD_SECRET,
        MCP_DISCORD_GUILD_ID: GUILD,
        SOMETHING_ELSE: 'must-not-leave-the-record',
      },
      metadata: {version: 3},
    },
  },
}

interface Launch {
  argv: string[]
  env: Record<string, string>
}

function harness(options: {routes?: Record<string, RouteHandler>; exitCode?: number} = {}) {
  const store = fakeStore({'GET kv/data/mcp/discord': RECORD, ...options.routes})
  const launches: Launch[] = []
  const killed: string[] = []
  const signals = new Map<string, () => void>()
  const warnings: string[] = []
  let finish: (code: number) => void = () => {}
  const deps: McpLaunchDeps = {
    env: {
      VAULT_HOST: 'vault.example.test',
      PATH: '/usr/bin:/bin',
      HOME: home,
      // What a developer shell or a loaded `.env` could carry. None of it may reach the container's launcher.
      DISCORD_TOKEN: 'gateway-bot-token-from-the-shell',
      DISCORD_GUILD_ID: 'guild-from-the-shell',
      DIGITALOCEAN_ACCESS_TOKEN: 'decoy-do-token',
      CLIPROXY_API_KEY: 'decoy-key',
      GH_TOKEN: 'decoy-gh',
    },
    fetch: store.fetch,
    home,
    now: () => NOW,
    spawn: (argv, spawnOptions): SpawnedContainer => {
      launches.push({argv, env: spawnOptions.env})
      const exited = new Promise<number>(resolve => {
        finish = resolve
      })
      if (options.exitCode !== undefined) finish(options.exitCode)
      return {
        exited,
        kill: signal => {
          killed.push(signal)
        },
      }
    },
    onSignal: (signal, handler) => {
      signals.set(signal, handler)
      return () => {
        signals.delete(signal)
      }
    },
    warn: line => {
      warnings.push(line)
    },
  }
  return {store, deps, launches, killed, signals, warnings, finish: (code: number) => finish(code)}
}

describe('launchMcp discord', () => {
  it('starts the container with exactly the two Discord names, by name on the command line and by value in the environment', async () => {
    seedToken()
    const h = harness({exitCode: 0})
    const result = await launchMcp('discord', h.deps)
    expect(result).toEqual({ok: true, exitCode: 0})
    expect(h.launches).toHaveLength(1)
    const [launch] = h.launches
    expect(launch?.argv).toEqual([
      'docker',
      'run',
      '--rm',
      '-i',
      '-e',
      'DISCORD_TOKEN',
      '-e',
      'DISCORD_GUILD_ID',
      DISCORD_IMAGE,
    ])
    // The values come from the record, never from the shell, and never go on a command line.
    expect(launch?.env.DISCORD_TOKEN).toBe(DISCORD_SECRET)
    expect(launch?.env.DISCORD_GUILD_ID).toBe(GUILD)
    expect(launch?.argv.join(' ')).not.toContain(DISCORD_SECRET)
    expect(launch?.argv.join(' ')).not.toContain(GUILD)
    expect(DISCORD_CONTAINER_ENV).toEqual(['DISCORD_TOKEN', 'DISCORD_GUILD_ID'])
  })

  it('gives docker its two names plus process basics, and no other name from the shell, the record or the store token', async () => {
    seedToken()
    const h = harness({exitCode: 0})
    await launchMcp('discord', h.deps)
    const names = Object.keys(h.launches[0]?.env ?? {}).toSorted()
    expect(names).toEqual(['DISCORD_GUILD_ID', 'DISCORD_TOKEN', 'HOME', 'PATH'])
    const text = JSON.stringify(h.launches[0])
    for (const leaked of [SERVICE_TOKEN, 'decoy', 'gateway-bot-token-from-the-shell', 'must-not-leave-the-record']) {
      expect(text).not.toContain(leaked)
    }
  })

  it('passes a Docker client setting through when the shell has one, and nothing else', async () => {
    seedToken()
    const h = harness({exitCode: 0})
    await launchMcp('discord', {
      ...h.deps,
      env: {...h.deps.env, DOCKER_HOST: 'unix:///run/docker.sock', DOCKER_CONTEXT: 'x'},
    })
    expect(Object.keys(h.launches[0]?.env ?? {}).toSorted()).toEqual([
      'DISCORD_GUILD_ID',
      'DISCORD_TOKEN',
      'DOCKER_CONTEXT',
      'DOCKER_HOST',
      'HOME',
      'PATH',
    ])
  })

  it('makes one request: a read of mcp/discord with its own token, and no session, renewal or other record', async () => {
    seedToken()
    const h = harness({exitCode: 0})
    await launchMcp('discord', h.deps)
    expect(h.store.calls.map(call => `${call.method} ${call.path} ${call.token}`)).toEqual([
      `GET kv/data/mcp/discord ${SERVICE_TOKEN}`,
    ])
  })

  it('takes the names the manifest declares for daily:mcp-discord, so the two cannot drift', () => {
    const declared = inputsForCommand(loadInputManifest(), 'daily:mcp-discord').map(input => input.name)
    expect(declared).toEqual(['MCP_DISCORD_GUILD_ID', 'MCP_DISCORD_TOKEN'])
  })

  it('returns the container’s exit code, and stops the container on SIGTERM and SIGINT', async () => {
    seedToken()
    const h = harness()
    const running = launchMcp('discord', h.deps)
    await Bun.sleep(5)
    h.signals.get('SIGTERM')?.()
    h.signals.get('SIGINT')?.()
    h.finish(143)
    expect(await running).toEqual({ok: true, exitCode: 143})
    expect(h.killed).toEqual(['SIGTERM', 'SIGINT'])
    // The handlers are removed once the container is gone.
    expect(h.signals.size).toBe(0)
  })

  it('warns on stderr, and still launches, when the token has 14 days or less left', async () => {
    seedToken({expiresInDays: 9})
    const h = harness({exitCode: 0})
    const result = await launchMcp('discord', h.deps)
    expect(result.ok).toBe(true)
    expect(h.warnings.join('\n')).toContain('infra auth status-token issue --role mcp-discord --replace')
    expect(h.launches).toHaveLength(1)
  })
})

async function failure(h: ReturnType<typeof harness>): Promise<string> {
  const result = await launchMcp('discord', h.deps)
  expect(result.ok).toBe(false)
  expect(h.launches).toEqual([])
  return result.ok ? '' : result.message
}

describe('launchMcp discord: failures stop before the container, with the next step', () => {
  it('an absent token', async () => {
    const network = forbiddenFetch()
    const h = harness()
    const message = await failure({...h, deps: {...h.deps, fetch: network.fetch}})
    expect(message).toContain('infra auth status-token issue --role mcp-discord')
    expect(network.calls()).toBe(0)
  })

  it('an expired token', async () => {
    seedToken({expiresInDays: -1})
    const network = forbiddenFetch()
    const h = harness()
    const message = await failure({...h, deps: {...h.deps, fetch: network.fetch}})
    expect(message).toContain('expired')
    expect(message).toContain('infra auth status-token issue --role mcp-discord --replace')
    expect(network.calls()).toBe(0)
  })

  it('a file that records no vault: revoke its accessor on the issuing vault, delete it, then issue; never --replace', async () => {
    const path = serviceTokenPath(home, 'mcp-discord')
    mkdirSync(dirname(path), {recursive: true, mode: 0o700})
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        consumer: 'mcp-discord',
        accessor: 'acc-legacy',
        token: SERVICE_TOKEN,
        issuedAt: new Date(NOW.getTime() - 5 * DAY).toISOString(),
        expiresAt: new Date(NOW.getTime() + 80 * DAY).toISOString(),
      }),
      {mode: 0o600},
    )
    const network = forbiddenFetch()
    const h = harness()
    const message = await failure({...h, deps: {...h.deps, fetch: network.fetch}})
    // The sentence `revoke` and `issue --replace` give for the same file: `--replace` refuses it, so it is not offered.
    expect(message).toContain(
      `revoke its accessor acc-legacy from the vault that issued it with \`infra auth status-token revoke acc-legacy\`, then delete ${path}`,
    )
    expect(message).toContain('Then run `infra auth status-token issue --role mcp-discord`')
    expect(message).not.toContain('--replace')
    expect(message).not.toContain(SERVICE_TOKEN)
    expect(network.calls()).toBe(0)
  })

  it('a token file other users can read, and one that is not a token file', async () => {
    seedToken()
    const path = serviceTokenPath(home, 'mcp-discord')
    chmodSync(path, 0o644)
    const insecure = await failure(harness())
    // Fixed in place, not deleted: the token in it may be good, and a delete would leave it live and unnamed.
    expect(insecure).toContain(`chmod 600 ${path}`)
    expect(insecure).toContain('infra auth status-token issue --role mcp-discord --replace')
    expect(insecure).not.toMatch(/delete/i)
    expect(insecure).not.toContain(SERVICE_TOKEN)
    writeFileSync(path, '{"nope":true}')
    chmodSync(path, 0o600)
    const corrupt = await failure(harness())
    expect(corrupt).toContain('infra auth status-token revoke <accessor>')
    expect(corrupt.indexOf('revoke')).toBeLessThan(corrupt.indexOf('delete'))
    expect(corrupt).not.toContain('chmod')
  })

  it('docker missing: a sanitized stderr message that says to put docker on PATH, no throw, nothing started', async () => {
    seedToken()
    const h = harness()
    const result = await launchMcp('discord', {
      ...h.deps,
      spawn: () => {
        throw new Error(`Executable not found in $PATH: "docker" ${DISCORD_SECRET} ${SERVICE_TOKEN}`)
      },
    })
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('docker')
    expect(message).toContain('PATH')
    expect(message).not.toContain(DISCORD_SECRET)
    expect(message).not.toContain(SERVICE_TOKEN)
    expect(message).not.toContain('Executable not found')
  })

  it('docker that exits at once with a rejected wait is the same failure, not an unhandled rejection', async () => {
    seedToken()
    const h = harness()
    const result = await launchMcp('discord', {
      ...h.deps,
      spawn: () => ({exited: Promise.reject(new Error(`spawn docker ENOENT ${DISCORD_SECRET}`)), kill: () => {}}),
    })
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).not.toContain(DISCORD_SECRET)
    expect(h.signals.size).toBe(0)
  })

  it('a revoked or not-allowed token (403)', async () => {
    seedToken()
    const message = await failure(
      harness({routes: {'GET kv/data/mcp/discord': {status: 403, body: {errors: ['permission denied']}}}}),
    )
    expect(message).toContain('revoked')
    expect(message).toContain('infra auth status-token issue --role mcp-discord --replace')
    expect(message).not.toContain('permission denied')
  })

  it('a sealed store (503)', async () => {
    seedToken()
    const message = await failure(
      harness({routes: {'GET kv/data/mcp/discord': {status: 503, body: {errors: ['Vault is sealed']}}}}),
    )
    expect(message).toContain('sealed')
    expect(message).toContain('infra vault unseal')
  })

  it('an unreachable store', async () => {
    seedToken()
    const h = harness()
    const message = await failure({...h, deps: {...h.deps, fetch: unreachableFetch}})
    expect(message).toContain('could not be reached')
    expect(message).toContain('infra vault status')
  })

  it('a missing record, and a record with a blank name', async () => {
    seedToken()
    const missing = await failure(harness({routes: {'GET kv/data/mcp/discord': {status: 404, body: {errors: []}}}}))
    expect(missing).toContain('infra vault inputs set MCP_DISCORD_TOKEN')
    const blank = await failure(
      harness({
        routes: {
          'GET kv/data/mcp/discord': {
            status: 200,
            body: {
              data: {data: {MCP_DISCORD_TOKEN: DISCORD_SECRET, MCP_DISCORD_GUILD_ID: '  '}, metadata: {version: 1}},
            },
          },
        },
      }),
    )
    expect(blank).toContain('MCP_DISCORD_GUILD_ID')
    expect(blank).not.toContain(DISCORD_SECRET)
  })

  it('a token issued by another vault, with nothing sent', async () => {
    seedToken({origin: 'https://other.example.test'})
    const network = forbiddenFetch()
    const h = harness()
    const message = await failure({...h, deps: {...h.deps, fetch: network.fetch}})
    expect(message).toContain('https://other.example.test')
    expect(message).toContain('Nothing was sent')
    expect(network.calls()).toBe(0)
  })

  it('an invalid VAULT_HOST, and a server that does not exist', async () => {
    seedToken()
    const h = harness()
    const bad = await failure({...h, deps: {...h.deps, env: {...h.deps.env, VAULT_HOST: '-oProxyCommand=x'}}})
    expect(bad).toContain('VAULT_HOST')
    const result = await launchMcp('slack', h.deps)
    expect(result.ok === false && result.message).toContain('discord')
    expect(h.store.calls).toEqual([])
  })
})

describe('the action: stdout is the MCP channel, so a failure writes nothing there', () => {
  it('prints the failure to stderr only and exits 1', async () => {
    const {ctx, captured} = createCapturedCtx()
    const h = harness()
    let exit: unknown
    try {
      await mcpLaunchAction('discord', ctx, h.deps)
    } catch (error) {
      exit = error
    }
    expect(exit).toBeInstanceOf(MockProcessExit)
    expect(captured.exit).toEqual({code: 1})
    expect(captured.stdout).toEqual([])
    expect(captured.stderr.join('')).toContain('infra auth status-token issue --role mcp-discord')
  })

  it('exits with the container’s code when it fails, and with nothing when it exits cleanly', async () => {
    seedToken()
    const {ctx, captured} = createCapturedCtx()
    const h = harness({exitCode: 3})
    await expect(mcpLaunchAction('discord', ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.exit).toEqual({code: 3})
    expect(captured.stdout).toEqual([])

    const clean = createCapturedCtx()
    const second = harness({exitCode: 0})
    await mcpLaunchAction('discord', clean.ctx, second.deps)
    expect(clean.captured.exit).toBeNull()
    expect(clean.captured.stdout).toEqual([])
  })
})
