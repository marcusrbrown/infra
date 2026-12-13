import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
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

function racingStore() {
  const live = new Set<string>(['acc-old'])
  let created = 0
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let started: () => void = () => {}
  const firstCreateStarted = new Promise<void>(resolve => {
    started = resolve
  })
  const store = fakeStore({
    'POST auth/token/create/mcp-discord': async () => {
      created += 1
      const accessor = `acc-new-${created}`
      if (created === 1) {
        started()
        await gate
      }
      live.add(accessor)
      return {
        status: 200,
        body: {
          auth: {client_token: `hvs.token-${created}-0000000000000`, accessor, lease_duration: NINETY_DAYS_SECONDS},
        },
      }
    },
    'GET kv/data/mcp/discord': {
      status: 200,
      body: {data: {data: {MCP_DISCORD_TOKEN: 'x', MCP_DISCORD_GUILD_ID: '1'}}},
    },
    'POST auth/token/revoke-accessor': call => {
      live.delete((call.body as {accessor: string}).accessor)
      return {status: 204}
    },
    'POST auth/token/lookup-accessor': {status: 200, body: {data: {policies: ['mcp-discord']}}},
  })
  return {store, live, release, firstCreateStarted}
}

function depsFor(store: ReturnType<typeof fakeStore>) {
  const session = fakeSessionStore()
  return {
    session,
    deps: {env: {VAULT_HOST: 'vault.example.test'}, fetch: store.fetch, session: session.store, home, now: () => NOW},
  }
}

describe('overlapping status-token commands on one token file', () => {
  /** A store that remembers which tokens are alive, and holds the first token creation until released. */
  it('two replace runs at once leave exactly one token live, and the loser changes nothing and never prompts', async () => {
    seedService('acc-old', 60)
    const r = racingStore()
    const first = depsFor(r.store)
    const second = depsFor(r.store)
    const a = runStatusTokenIssue({role: 'mcp-discord', replace: true}, first.deps)
    await r.firstCreateStarted
    const b = await runStatusTokenIssue({role: 'mcp-discord', replace: true}, second.deps)
    expect(b.ok).toBe(false)
    const message = b.ok ? '' : b.message
    expect(message).toContain(String(process.pid))
    expect(message).toContain('Nothing was changed')
    // The refused run touched nothing: no prompt, no request.
    expect(second.session.calls).toEqual([])
    r.release()
    const done = await a
    expect(done.ok).toBe(true)
    expect([...r.live]).toEqual(['acc-new-1'])
    expect(JSON.parse(readFileSync(serviceTokenPath(home, 'mcp-discord'), 'utf8')).accessor).toBe('acc-new-1')
    expect(existsSync(`${serviceTokenPath(home, 'mcp-discord')}.lock`)).toBe(false)
  })

  it('revoke is refused while an issue holds the file, and a run after it works', async () => {
    seedService('acc-old', 60)
    const r = racingStore()
    const a = runStatusTokenIssue({role: 'mcp-discord', replace: true}, depsFor(r.store).deps)
    await r.firstCreateStarted
    const revoke = await runStatusTokenRevoke({role: 'mcp-discord'}, depsFor(r.store).deps)
    expect(revoke.ok).toBe(false)
    expect(revoke.ok ? '' : revoke.message).toContain('Nothing was changed')
    r.release()
    expect((await a).ok).toBe(true)
    const after = await runStatusTokenRevoke({role: 'mcp-discord'}, depsFor(r.store).deps)
    expect(after.ok).toBe(true)
    expect([...r.live]).toEqual([])
  })

  it('a lock left by a killed run stops the next one before any prompt, naming the path and the way out', async () => {
    seedService('acc-old', 60)
    const lock = `${serviceTokenPath(home, 'mcp-discord')}.lock`
    writeFileSync(lock, '999999\n', {mode: 0o600})
    const r = racingStore()
    const run = depsFor(r.store)
    const result = await runStatusTokenIssue({role: 'mcp-discord', replace: true}, run.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain(`rm ${lock}`)
    expect(run.session.calls).toEqual([])
    expect(r.store.calls).toEqual([])
    // Following the advice clears it.
    rmSync(lock)
    r.release()
    expect((await runStatusTokenIssue({role: 'mcp-discord', replace: true}, depsFor(r.store).deps)).ok).toBe(true)
  })

  it('status tokens are serialized per file too, and different files do not block each other', async () => {
    seedService('acc-old', 60)
    const r = racingStore()
    const a = runStatusTokenIssue({role: 'mcp-discord', replace: true}, depsFor(r.store).deps)
    await r.firstCreateStarted
    r.store.set('POST auth/token/create/status', {
      status: 200,
      body: {
        auth: {
          client_token: 'hvs.status-new-0000000000000',
          accessor: 'acc-status',
          lease_duration: NINETY_DAYS_SECONDS,
        },
      },
    })
    r.store.set('GET kv/data/config/hosts', {status: 200, body: {data: {data: {}}}})
    const other = await runStatusTokenIssue({consumer: 'laptop'}, depsFor(r.store).deps)
    expect(other.ok, other.ok ? '' : other.message).toBe(true)
    r.release()
    expect((await a).ok).toBe(true)
  })
})

/** What a `--replace` that finishes inside the window does: a new token in the file, the old one revoked. */
function completeReplacement(live: Set<string>): void {
  writeStatusToken(
    serviceTokenPath(home, 'mcp-discord'),
    {
      version: 1,
      consumer: 'mcp-discord',
      origin: 'https://vault.example.test',
      accessor: 'acc-new',
      token: NEW_TOKEN,
      issuedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 90 * DAY).toISOString(),
    },
    {replace: true},
  )
  live.delete('acc-old')
  live.add('acc-new')
}

describe('revoke reads the token file only while it holds the lock', () => {
  it('--role: a replacement that completes before the lock is taken is revoked, not left live', async () => {
    seedService('acc-old', 60)
    const r = racingStore()
    const run = depsFor(r.store)
    const result = await runStatusTokenRevoke(
      {role: 'mcp-discord'},
      {...run.deps, lock: {beforeAcquire: () => completeReplacement(r.live)}},
    )
    expect(result.ok, result.ok ? '' : result.message).toBe(true)
    // The token the operator meant (whatever the file held when the lock was taken) is dead, and so is its file.
    expect([...r.live]).toEqual([])
    expect(existsSync(serviceTokenPath(home, 'mcp-discord'))).toBe(false)
    expect(
      r.store.calls
        .filter(call => call.path === 'auth/token/revoke-accessor')
        .map(call => (call.body as {accessor: string}).accessor),
    ).toEqual(['acc-new'])
  })

  it('--consumer: the same, for a status token', async () => {
    const path = statusTokenPath(home, 'workstation')
    writeStatusToken(
      path,
      {
        version: 1,
        consumer: 'workstation',
        origin: 'https://vault.example.test',
        accessor: 'acc-old',
        token: OLD_TOKEN,
        issuedAt: NOW.toISOString(),
        expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
      },
      {replace: false},
    )
    const r = racingStore()
    r.store.set('POST auth/token/lookup-accessor', {status: 200, body: {data: {policies: ['status']}}})
    const run = depsFor(r.store)
    const result = await runStatusTokenRevoke(
      {consumer: 'workstation'},
      {
        ...run.deps,
        lock: {
          beforeAcquire: () => {
            writeStatusToken(
              path,
              {
                version: 1,
                consumer: 'workstation',
                origin: 'https://vault.example.test',
                accessor: 'acc-new',
                token: NEW_TOKEN,
                issuedAt: NOW.toISOString(),
                expiresAt: new Date(NOW.getTime() + 90 * DAY).toISOString(),
              },
              {replace: true},
            )
            r.live.delete('acc-old')
            r.live.add('acc-new')
          },
        },
      },
    )
    expect(result.ok, result.ok ? '' : result.message).toBe(true)
    expect([...r.live]).toEqual([])
    expect(existsSync(path)).toBe(false)
    expect(
      r.store.calls
        .filter(call => call.path === 'auth/token/revoke-accessor')
        .map(call => (call.body as {accessor: string}).accessor),
    ).toEqual(['acc-new'])
  })

  it('by accessor: a file replaced before the lock is taken keeps its new token, and the old accessor is still ended', async () => {
    seedService('acc-old', 60)
    const r = racingStore()
    const run = depsFor(r.store)
    const result = await runStatusTokenRevoke(
      {accessor: 'acc-old'},
      {...run.deps, lock: {beforeAcquire: () => completeReplacement(r.live)}},
    )
    expect(result.ok, result.ok ? '' : result.message).toBe(true)
    // The operator named acc-old: it is dead. The file now records acc-new, which they did not name, so it stays.
    expect([...r.live]).toEqual(['acc-new'])
    expect(JSON.parse(readFileSync(serviceTokenPath(home, 'mcp-discord'), 'utf8')).accessor).toBe('acc-new')
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('no longer records')
  })

  it('--role with the file gone is still refused with the usual message, and leaves no lock behind', async () => {
    const r = racingStore()
    const result = await runStatusTokenRevoke({role: 'mcp-discord'}, depsFor(r.store).deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('No Discord launcher token file')
    expect(existsSync(`${serviceTokenPath(home, 'mcp-discord')}.lock`)).toBe(false)
    expect(r.store.calls).toEqual([])
  })
})
