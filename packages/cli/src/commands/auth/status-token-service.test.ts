import {existsSync, mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {fakeSessionStore, fakeStore, SESSION_TOKEN_TEXT, type RouteHandler} from '../../lib/vault/__fixtures__/fakes'
import {serviceTokenPath, statusTokenPath, writeStatusToken} from '../../lib/vault/status-token-file'
import {runStatusTokenIssue, runStatusTokenList, runStatusTokenRevoke} from './status-token'

// The Discord MCP launcher's token goes through the same issue, prove, swap and revoke flow as a status token: another
// role (`mcp-discord`), another file (`service-token-mcp-discord.json`), another proof (it reads its one record).

const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000
const NEW_TOKEN = 'hvs.new-discord-token-00000000001'
const OLD_TOKEN = 'hvs.old-discord-token-00000000001'
const NINETY_DAYS_SECONDS = 90 * 86_400
const GONE = {status: 400, body: {errors: ['invalid accessor']}}

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'service-token-test-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function harness(routes: Record<string, RouteHandler> = {}) {
  const store = fakeStore({
    'POST auth/token/create/mcp-discord': {
      status: 200,
      body: {auth: {client_token: NEW_TOKEN, accessor: 'acc-new', lease_duration: NINETY_DAYS_SECONDS}},
    },
    'GET kv/data/mcp/discord': {
      status: 200,
      body: {data: {data: {MCP_DISCORD_TOKEN: 'x', MCP_DISCORD_GUILD_ID: '1'}}},
    },
    'POST auth/token/revoke-accessor': {status: 204},
    'POST auth/token/lookup-accessor': {status: 200, body: {data: {policies: ['mcp-discord']}}},
    ...routes,
  })
  const session = fakeSessionStore()
  return {
    store,
    session,
    deps: {
      env: {VAULT_HOST: 'vault.example.test'},
      fetch: store.fetch,
      session: session.store,
      home,
      now: () => NOW,
    },
  }
}

function seedService(accessor: string, expiresInDays: number): void {
  writeStatusToken(
    serviceTokenPath(home, 'mcp-discord'),
    {
      version: 1,
      consumer: 'mcp-discord',
      origin: 'https://vault.example.test',
      accessor,
      token: OLD_TOKEN,
      issuedAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + expiresInDays * DAY).toISOString(),
    },
    {replace: false},
  )
}

describe('status-token issue --role mcp-discord', () => {
  it('issues through the mcp-discord role with the same 90-day, non-renewable shape as a status token', async () => {
    const h = harness()
    const result = await runStatusTokenIssue({role: 'mcp-discord', replace: false}, h.deps)
    expect(result.ok).toBe(true)
    const create = h.store.calls.find(call => call.path === 'auth/token/create/mcp-discord')
    expect(create?.token).toBe(SESSION_TOKEN_TEXT)
    expect(create?.body).toMatchObject({
      policies: ['mcp-discord'],
      ttl: '2160h',
      explicit_max_ttl: '2160h',
      renewable: false,
      no_default_policy: true,
      meta: {consumer: 'mcp-discord'},
    })
    expect(h.session.reasons).toEqual(['auth status-token issue on mcp-discord'])
  })

  it('proves the new token by reading its one record, then writes a 0600 service-token file and never prints the token', async () => {
    const h = harness()
    const result = await runStatusTokenIssue({role: 'mcp-discord', replace: false}, h.deps)
    const proof = h.store.calls.find(call => call.path === 'kv/data/mcp/discord')
    expect(proof?.token).toBe(NEW_TOKEN)
    // Not the status proof: the Discord token cannot read config/hosts.
    expect(h.store.calls.some(call => call.path === 'kv/data/config/hosts')).toBe(false)
    const path = serviceTokenPath(home, 'mcp-discord')
    expect(path).toEndWith('service-token-mcp-discord.json')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      consumer: 'mcp-discord',
      origin: 'https://vault.example.test',
      accessor: 'acc-new',
      token: NEW_TOKEN,
      expiresAt: new Date(NOW.getTime() + 90 * DAY).toISOString(),
    })
    // A status token file is a different file: nothing about it changes.
    expect(existsSync(statusTokenPath(home, 'mcp-discord'))).toBe(false)
    expect(JSON.stringify(result)).not.toContain(NEW_TOKEN)
    expect(result.ok && result.lines.join('\n')).toContain('acc-new')
  })

  it('revokes the new token and writes nothing when the record is not there yet, naming the next step', async () => {
    const h = harness({'GET kv/data/mcp/discord': {status: 404, body: {errors: []}}})
    const result = await runStatusTokenIssue({role: 'mcp-discord', replace: false}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('infra vault inputs set MCP_DISCORD_TOKEN')
    expect(message).toContain('revoked')
    expect(h.store.calls.find(call => call.path === 'auth/token/revoke-accessor')?.body).toEqual({accessor: 'acc-new'})
    expect(existsSync(serviceTokenPath(home, 'mcp-discord'))).toBe(false)
  })

  it('refuses an existing file without --replace before any prompt', async () => {
    seedService('acc-old', 60)
    const h = harness()
    const result = await runStatusTokenIssue({role: 'mcp-discord', replace: false}, h.deps)
    expect(result.ok === false && result.message).toContain('--replace')
    expect(h.session.calls).toEqual([])
    expect(h.store.calls).toEqual([])
  })

  it('rotates: proves the new token, writes it, and only then revokes the old one', async () => {
    seedService('acc-old', 60)
    const held: unknown[] = []
    const h = harness({
      'POST auth/token/revoke-accessor': call => {
        held.push({
          revoking: (call.body as {accessor: string}).accessor,
          file: JSON.parse(readFileSync(serviceTokenPath(home, 'mcp-discord'), 'utf8')).accessor,
        })
        return {status: 204}
      },
    })
    const result = await runStatusTokenIssue({role: 'mcp-discord', replace: true}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.store.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST auth/token/create/mcp-discord',
      'GET kv/data/mcp/discord',
      'POST auth/token/revoke-accessor',
    ])
    expect(held).toEqual([{revoking: 'acc-old', file: 'acc-new'}])
  })

  it('keeps the working token when the replacement does not verify', async () => {
    seedService('acc-old', 60)
    const h = harness({'GET kv/data/mcp/discord': {status: 403, body: {errors: ['permission denied']}}})
    const result = await runStatusTokenIssue({role: 'mcp-discord', replace: true}, h.deps)
    expect(result.ok).toBe(false)
    expect(JSON.parse(readFileSync(serviceTokenPath(home, 'mcp-discord'), 'utf8'))).toMatchObject({accessor: 'acc-old'})
    expect(h.store.calls.filter(call => call.path === 'auth/token/revoke-accessor').map(call => call.body)).toEqual([
      {accessor: 'acc-new'},
    ])
  })

  it('refuses a consumer name beside the role, and a role it does not know, before any prompt', async () => {
    const h = harness()
    const named = await runStatusTokenIssue({role: 'mcp-discord', consumer: 'laptop', replace: false}, h.deps)
    expect(named.ok === false && named.message).toContain('--consumer')
    const unknown = await runStatusTokenIssue({role: 'operator', replace: false}, h.deps)
    expect(unknown.ok === false && unknown.message).toContain('mcp-discord')
    expect(h.session.calls).toEqual([])
    expect(h.store.calls).toEqual([])
  })
})

describe('status-token list and revoke with the Discord launcher token', () => {
  it('lists it with its role beside the status tokens, and skips operator and snapshot tokens', async () => {
    const created = Math.floor((NOW.getTime() - 5 * DAY) / 1000)
    const expire = new Date(NOW.getTime() + 85 * DAY).toISOString()
    const answers: Record<string, unknown> = {
      'acc-status': {
        policies: ['status'],
        meta: {consumer: 'workstation'},
        creation_time: created,
        expire_time: expire,
      },
      'acc-discord': {
        policies: ['mcp-discord'],
        meta: {consumer: 'mcp-discord'},
        creation_time: created,
        expire_time: expire,
      },
      'acc-op': {policies: ['operator'], creation_time: created, expire_time: null},
      'acc-snap': {policies: ['snapshot'], creation_time: created, expire_time: null},
    }
    const h = harness({
      'LIST auth/token/accessors': {status: 200, body: {data: {keys: Object.keys(answers)}}},
      'POST auth/token/lookup-accessor': call => {
        const data = answers[(call.body as {accessor: string}).accessor]
        return data === undefined ? GONE : {status: 200, body: {data}}
      },
    })
    const result = await runStatusTokenList({json: true}, h.deps)
    expect(result.ok).toBe(true)
    const rows = result.ok ? result.rows : []
    expect(rows.map(row => [row.accessor, row.role]).toSorted()).toEqual([
      ['acc-discord', 'mcp-discord'],
      ['acc-status', 'status'],
    ])
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).not.toContain('hvs.')
  })

  it('revokes by --role using the accessor in the service file, and removes only that file', async () => {
    seedService('acc-discord', 60)
    const h = harness()
    const result = await runStatusTokenRevoke({role: 'mcp-discord'}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.store.calls.find(call => call.path === 'auth/token/revoke-accessor')?.body).toEqual({
      accessor: 'acc-discord',
    })
    expect(existsSync(serviceTokenPath(home, 'mcp-discord'))).toBe(false)
  })

  it('revokes a Discord token by accessor, and still refuses an accessor that is neither role', async () => {
    seedService('acc-discord', 60)
    const h = harness()
    expect((await runStatusTokenRevoke({accessor: 'acc-discord'}, h.deps)).ok).toBe(true)
    expect(existsSync(serviceTokenPath(home, 'mcp-discord'))).toBe(false)

    const other = harness({'POST auth/token/lookup-accessor': {status: 200, body: {data: {policies: ['operator']}}}})
    const refused = await runStatusTokenRevoke({accessor: 'acc-op'}, other.deps)
    expect(refused.ok).toBe(false)
    expect(other.store.calls.map(call => call.path)).not.toContain('auth/token/revoke-accessor')
  })

  it('refuses --role together with --consumer or an accessor', async () => {
    const h = harness()
    expect((await runStatusTokenRevoke({role: 'mcp-discord', consumer: 'x'}, h.deps)).ok).toBe(false)
    expect((await runStatusTokenRevoke({role: 'mcp-discord', accessor: 'a'}, h.deps)).ok).toBe(false)
    expect(h.store.calls).toEqual([])
  })
})
