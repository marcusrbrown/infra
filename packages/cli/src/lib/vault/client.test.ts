import type {SessionStore} from '../auth/session-store'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'
import {createSessionStore} from '../auth/session-store'
import {
  FAKE_ORIGIN,
  fakeEnvelope,
  fakeSessionStore,
  fakeStore,
  fakeTouchIdHelper,
  forbiddenFetch,
  refusal,
  SESSION_TOKEN_TEXT,
  sessionToken,
  unreachableFetch,
} from './__fixtures__/fakes'
import {createTransport, describeReply, openSession} from './client'
import {statusTokenPath, writeStatusToken} from './status-token-file'

const ORIGIN = 'https://vault.example.test'
const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'client-test-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function writeToken(consumer: string, expiresInDays: number): void {
  writeStatusToken(
    statusTokenPath(home, consumer),
    {
      version: 1,
      consumer,
      origin: ORIGIN,
      accessor: 'accessor-0001',
      token: 'hvs.status-token-for-tests-00000001',
      issuedAt: new Date(NOW.getTime() - 10 * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + expiresInDays * DAY).toISOString(),
    },
    {replace: false},
  )
}

describe('createTransport', () => {
  it('sends the token in a header, a JSON body, and never follows a redirect', async () => {
    const store = fakeStore({'POST auth/token/create/status': {status: 200, body: {ok: true}}})
    const request = createTransport({origin: ORIGIN, fetch: store.fetch})
    const reply = await request('POST', 'auth/token/create/status', {token: 'tok', body: {ttl: '2160h'}})
    expect(reply).toEqual({kind: 'reply', status: 200, body: {ok: true}})
    expect(store.calls).toEqual([
      {method: 'POST', path: 'auth/token/create/status', query: '', token: 'tok', body: {ttl: '2160h'}},
    ])
  })

  it('turns LIST into a GET with list=true and sends no token when none is given', async () => {
    const store = fakeStore({'LIST auth/token/accessors': {status: 200, body: {data: {keys: []}}}})
    const request = createTransport({origin: ORIGIN, fetch: store.fetch})
    await request('LIST', 'auth/token/accessors', {})
    expect(store.calls[0]).toMatchObject({method: 'LIST', token: undefined})
  })

  it('answers unreachable when the connection fails, and null for a body that is not JSON', async () => {
    expect(await createTransport({origin: ORIGIN, fetch: unreachableFetch})('GET', 'sys/health', {})).toEqual({
      kind: 'unreachable',
    })
    const html = createTransport({origin: ORIGIN, fetch: async () => new Response('<html>', {status: 502})})
    expect(await html('GET', 'sys/health', {})).toEqual({kind: 'reply', status: 502, body: null})
  })
})

describe('openSession: operator tier', () => {
  it('releases the session after Touch ID with a reason naming the command and returns a bound api', async () => {
    const store = fakeStore({'GET auth/token/lookup-self': {status: 200, body: {data: {}}}})
    const session = fakeSessionStore()
    const outcome = await openSession(
      {tier: 'operator', command: 'vault configure'},
      {env: {VAULT_HOST: 'vault.example.test'}, fetch: store.fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    expect(session.reasons).toEqual(['vault configure'])
    await outcome.session.api('GET', 'auth/token/lookup-self')
    expect(store.calls[0]?.token).toBe(SESSION_TOKEN_TEXT)
  })

  it('stops with `infra login` guidance and makes no network call when there is no session', async () => {
    const network = forbiddenFetch()
    const session = fakeSessionStore({
      release: refusal('no-session', 'No operator session is stored. Run `infra login`.'),
    })
    const outcome = await openSession(
      {tier: 'operator', command: 'gateway deploy'},
      {env: {VAULT_HOST: 'vault.example.test'}, fetch: network.fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome).toMatchObject({ok: false, reason: 'login-required'})
    if (!outcome.ok) expect(outcome.message).toContain('infra login')
    expect(network.calls()).toBe(0)
  })

  it('stops on a presence refusal with its own reason and no network call', async () => {
    const network = forbiddenFetch()
    const session = fakeSessionStore({release: refusal('denied')})
    const outcome = await openSession(
      {tier: 'operator', command: 'gateway deploy'},
      {env: {VAULT_HOST: 'vault.example.test'}, fetch: network.fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome).toMatchObject({ok: false, reason: 'presence'})
    expect(network.calls()).toBe(0)
  })

  it('does not ask for Touch ID when the store host is invalid', async () => {
    const session = fakeSessionStore()
    const outcome = await openSession(
      {tier: 'operator', command: 'x'},
      {
        env: {VAULT_HOST: '-oProxyCommand=x'},
        fetch: forbiddenFetch().fetch,
        session: session.store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome).toMatchObject({ok: false, reason: 'invalid-host'})
    expect(session.calls).toEqual([])
  })
})

describe('openSession: a credential is bound to the vault that issued it', () => {
  const OTHER = 'https://other.example.test'
  const env = {VAULT_HOST: 'vault.example.test'}
  const open = (
    tier: 'operator' | 'status',
    store: ReturnType<typeof fakeStore>,
    session = fakeSessionStore(),
    extra: {consumer?: string} = {},
  ) =>
    openSession(
      {tier, command: 'gateway deploy', ...extra},
      {env, fetch: store.fetch, session: session.store, home, now: () => NOW},
    )

  describe('operator tier', () => {
    it('sends nothing, not even the renewal, when the session came from another vault', async () => {
      const store = fakeStore({})
      const session = fakeSessionStore({release: {ok: true, token: sessionToken(), origin: OTHER}})
      const outcome = await open('operator', store, session)
      expect(outcome).toMatchObject({ok: false, reason: 'origin-mismatch'})
      expect(!outcome.ok && outcome.message).toContain(
        `session was issued by ${OTHER}, but VAULT_HOST resolves to ${ORIGIN}: log in again, or unset VAULT_HOST`,
      )
      expect(store.calls).toEqual([])
      expect(store.renewals).toEqual([])
      expect(store.unrouted).toEqual([])
    })

    it('sends nothing for a session from a different host with the same registrable look', async () => {
      const store = fakeStore({})
      const session = fakeSessionStore({
        release: {ok: true, token: sessionToken(), origin: 'https://vault.example.test.evil.test'},
      })
      expect(await open('operator', store, session)).toMatchObject({ok: false, reason: 'origin-mismatch'})
      expect([...store.calls, ...store.renewals]).toEqual([])
    })

    it('works, renews and reports the origin when the session came from this vault', async () => {
      const store = fakeStore({'POST auth/token/renew-self': {status: 200, body: {auth: {lease_duration: 3600}}}})
      const outcome = await open('operator', store)
      if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
      expect(outcome.session.origin).toBe(FAKE_ORIGIN)
      expect(outcome.session.renewal).toEqual({state: 'renewed', seconds: 3600})
      expect(store.renewals).toHaveLength(1)
    })

    it('refuses an item the helper returned in a format this CLI does not read, with `infra login` guidance and no request', async () => {
      const store = fakeStore({})
      const session = fakeSessionStore({
        release: refusal(
          'session-unusable',
          'The stored session is in a format this CLI does not read. Run `infra login`.',
        ),
      })
      const outcome = await open('operator', store, session)
      expect(outcome).toMatchObject({ok: false, reason: 'login-required'})
      expect(!outcome.ok && outcome.message).toContain('infra login')
      expect([...store.calls, ...store.renewals]).toEqual([])
    })
  })

  describe('status tier', () => {
    it('sends nothing when the token file came from another vault, and does not suggest a replace the file would refuse', async () => {
      writeStatusToken(
        statusTokenPath(home, 'workstation'),
        {
          version: 1,
          consumer: 'workstation',
          origin: OTHER,
          accessor: 'accessor-0001',
          token: 'hvs.status-token-for-tests-00000001',
          issuedAt: new Date(NOW.getTime() - DAY).toISOString(),
          expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
        },
        {replace: false},
      )
      const store = fakeStore({})
      const outcome = await open('status', store)
      expect(outcome).toMatchObject({ok: false, reason: 'origin-mismatch'})
      expect(!outcome.ok && outcome.message).toContain(
        `status token was issued by ${OTHER}, but VAULT_HOST resolves to ${ORIGIN}`,
      )
      expect(!outcome.ok && outcome.message).toContain(
        `point VAULT_HOST back at ${OTHER} to use it, or sign in to ${OTHER} and run \`infra auth status-token revoke --consumer workstation\` before issuing one for ${ORIGIN}`,
      )
      // `issue --replace` refuses a file from another vault, so it is not the advice.
      expect(!outcome.ok && outcome.message).not.toContain('--replace')
      expect([...store.calls, ...store.renewals]).toEqual([])
    })

    it('an insecure-mode status file is fixed with chmod 600 and a replace, not deleted', async () => {
      const path = statusTokenPath(home, 'laptop')
      mkdirSync(join(home, '.config', 'infra'), {recursive: true, mode: 0o700})
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          consumer: 'laptop',
          origin: FAKE_ORIGIN,
          accessor: 'accessor-0001',
          token: 'hvs.status-token-for-tests-00000001',
          issuedAt: new Date(NOW.getTime() - DAY).toISOString(),
          expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
        }),
      )
      chmodSync(path, 0o644)
      const outcome = await open('status', fakeStore({}), fakeSessionStore(), {consumer: 'laptop'})
      expect(outcome).toMatchObject({ok: false, reason: 'status-token-unusable'})
      const message = outcome.ok ? '' : outcome.message
      expect(message).toContain(`chmod 600 ${path}`)
      expect(message).toContain('infra auth status-token issue --consumer laptop --replace')
      expect(message).not.toMatch(/delete/i)
      expect(message).not.toContain('hvs.')
    })

    describe('a file with no recorded vault', () => {
      const legacy = (consumer: string) => {
        mkdirSync(join(home, '.config', 'infra'), {recursive: true, mode: 0o700})
        writeFileSync(
          statusTokenPath(home, consumer),
          JSON.stringify({
            version: 1,
            consumer,
            accessor: 'accessor-0001',
            token: 'hvs.status-token-for-tests-00000001',
            issuedAt: new Date(NOW.getTime() - DAY).toISOString(),
            expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
          }),
          {mode: 0o600},
        )
      }

      it('is refused with the recovery steps, the same ones `revoke --consumer` and `issue --replace` give, and sends nothing', async () => {
        legacy('workstation')
        const store = fakeStore({})
        const outcome = await open('status', store)
        expect(outcome).toMatchObject({ok: false, reason: 'status-token-unusable'})
        const message = outcome.ok ? '' : outcome.message
        const path = statusTokenPath(home, 'workstation')
        // 1. revoke the accessor on the vault that issued it, 2. delete the file, 3. issue a new token.
        // The first two are the sentence the revoke and replace refusals use.
        expect(message).toContain(
          `This token file has no recorded vault: revoke its accessor accessor-0001 from the vault that issued it with \`infra auth status-token revoke accessor-0001\`, then delete ${path}`,
        )
        expect(message).toContain('Then run `infra auth status-token issue`.')
        expect(message).not.toContain('--consumer')
        expect(message).not.toContain('--replace')
        expect([...store.calls, ...store.renewals]).toEqual([])
      })

      it('names the consumer in the issue command when it is not the default', async () => {
        legacy('laptop')
        const outcome = await open('status', fakeStore({}), fakeSessionStore(), {consumer: 'laptop'})
        const message = outcome.ok ? '' : outcome.message
        expect(message).toContain(`then delete ${statusTokenPath(home, 'laptop')}`)
        expect(message).toContain('Then run `infra auth status-token issue --consumer laptop`.')
        expect(message).not.toContain('--replace')
      })
    })

    it('works, and reports the origin, when the file came from this vault', async () => {
      writeToken('workstation', 60)
      const store = fakeStore({'GET kv/data/config/hosts': {status: 200, body: {data: {data: {}}}}})
      const outcome = await open('status', store)
      if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
      expect(outcome.session.origin).toBe(ORIGIN)
      await outcome.session.api('GET', 'kv/data/config/hosts')
      expect(store.calls).toHaveLength(1)
    })
  })

  it('makes no helper call and no request in GitHub Actions, whatever the origin', async () => {
    const store = fakeStore({})
    const session = fakeSessionStore()
    const outcome = await openSession(
      {tier: 'operator', command: 'x'},
      {
        env: {GITHUB_ACTIONS: 'true', VAULT_HOST: 'other.example.test'},
        fetch: store.fetch,
        session: session.store,
        home,
      },
    )
    expect(outcome).toEqual({ok: true, session: {kind: 'actions'}})
    expect(session.calls).toEqual([])
    expect([...store.calls, ...store.renewals]).toEqual([])
  })
})

describe('openSession: renewal on release', () => {
  const operator = (store: ReturnType<typeof fakeStore>, session = fakeSessionStore(), extra: {renew?: boolean} = {}) =>
    openSession(
      {tier: 'operator', command: 'gateway deploy', ...extra},
      {env: {VAULT_HOST: 'vault.example.test'}, fetch: store.fetch, session: session.store, home, now: () => NOW},
    )

  it('renews the released token after Touch ID, so the session slides, and writes nothing back to the Keychain', async () => {
    const store = fakeStore({
      'POST auth/token/renew-self': {status: 200, body: {auth: {lease_duration: 3600, renewable: true}}},
    })
    const session = fakeSessionStore()
    const outcome = await operator(store, session)
    expect(outcome.ok && outcome.session.kind === 'store' ? outcome.session.renewal : undefined).toEqual({
      state: 'renewed',
      seconds: 3600,
    })
    expect(store.renewals).toHaveLength(1)
    expect(store.renewals[0]?.token).toBe(SESSION_TOKEN_TEXT)
    // Touch ID first, and renewal leaves the token string alone, so the helper stores nothing.
    expect(session.calls).toEqual(['release'])
  })

  it('does not error at the 8-hour maximum: the renewal is capped, and the session says it is nearly over', async () => {
    const store = fakeStore({
      'POST auth/token/renew-self': {status: 200, body: {auth: {lease_duration: 240, renewable: true}}},
    })
    const outcome = await operator(store)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    expect(outcome.session.renewal).toEqual({state: 'renewed', seconds: 240})
    expect(outcome.session.warning).toContain('4 minutes')
    expect(outcome.session.warning).toContain('infra login')
  })

  it('says nothing about the session when plenty of time is left', async () => {
    const outcome = await operator(fakeStore({}))
    expect(outcome.ok && outcome.session.kind === 'store' ? outcome.session.warning : 'x').toBeUndefined()
  })

  it.each([
    ['a 403', {status: 403, body: {errors: ['permission denied']}}],
    ['a 400 (not renewable)', {status: 400, body: {errors: ['token is not renewable']}}],
    ['a 500', {status: 500}],
  ] as const)('keeps using the token when the renewal gets %s, and the command still runs', async (_name, reply) => {
    const store = fakeStore({
      'POST auth/token/renew-self': reply,
      'GET kv/data/config/hosts': {status: 200, body: {data: {data: {}}}},
    })
    const outcome = await operator(store)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    expect(outcome.session.renewal).toEqual({state: 'failed'})
    expect((await outcome.session.api('GET', 'kv/data/config/hosts')).kind).toBe('reply')
    expect(store.calls[0]?.token).toBe(SESSION_TOKEN_TEXT)
  })

  it('keeps using the token when the store cannot be reached for the renewal', async () => {
    const outcome = await openSession(
      {tier: 'operator', command: 'gateway deploy'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: unreachableFetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome.ok && outcome.session.kind === 'store' ? outcome.session.renewal : undefined).toEqual({
      state: 'failed',
    })
  })

  it("gives the `infra login` guidance once the token has expired: the command's own call is refused", async () => {
    const store = fakeStore({
      'POST auth/token/renew-self': {status: 403},
      'GET kv/data/config/hosts': {status: 403},
    })
    const outcome = await operator(store)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    const reply = await outcome.session.api('GET', 'kv/data/config/hosts')
    expect(describeReply(reply, 'operator', 'read the hosts')).toContain('infra login')
  })

  it('renews nothing when the command ends the session', async () => {
    const store = fakeStore({})
    const outcome = await operator(store, fakeSessionStore(), {renew: false})
    expect(outcome.ok && outcome.session.kind === 'store' ? outcome.session.renewal : undefined).toEqual({
      state: 'skipped',
    })
    expect(store.renewals).toEqual([])
  })

  it('never renews the status token, which is not renewable', async () => {
    writeToken('workstation', 60)
    const store = fakeStore({})
    const outcome = await openSession(
      {tier: 'status', command: 'status'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: store.fetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome.ok && outcome.session.kind === 'store' ? outcome.session.renewal : undefined).toEqual({
      state: 'skipped',
    })
    expect(store.renewals).toEqual([])
  })

  it('does not renew on a presence refusal: no token, no request', async () => {
    const store = fakeStore({})
    await openSession(
      {tier: 'operator', command: 'x'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: store.fetch,
        session: fakeSessionStore({release: refusal('denied')}).store,
        home,
        now: () => NOW,
      },
    )
    expect(store.renewals).toEqual([])
  })
})

describe('openSession: bind', () => {
  it('sends a request with another token, so a new token can be proven before it is handed on', async () => {
    const store = fakeStore({'GET kv/data/config/hosts': {status: 200, body: {data: {data: {}}}}})
    const outcome = await openSession(
      {tier: 'operator', command: 'auth status-token issue'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: store.fetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    await outcome.session.bind('hvs.some-other-token-0000001')('GET', 'kv/data/config/hosts')
    expect(store.calls[0]?.token).toBe('hvs.some-other-token-0000001')
  })
})

describe('openSession: status tier', () => {
  it('reads the status token file and never calls the helper', async () => {
    writeToken('workstation', 60)
    const session = fakeSessionStore()
    const outcome = await openSession(
      {tier: 'status', command: 'status'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: forbiddenFetch().fetch,
        session: session.store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    expect(outcome.session.tier).toBe('status')
    expect(outcome.session.warning).toBeUndefined()
    expect(session.calls).toEqual([])
  })

  it('reads the named consumer', async () => {
    writeToken('mcp', 60)
    const outcome = await openSession(
      {tier: 'status', command: 'status', consumer: 'mcp'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: forbiddenFetch().fetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome.ok).toBe(true)
  })

  it('warns when 14 days or less remain, and not when more remain', async () => {
    writeToken('workstation', 14)
    const near = await openSession(
      {tier: 'status', command: 'status'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: forbiddenFetch().fetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    expect(near.ok && near.session.kind === 'store' ? near.session.warning : undefined).toContain('14 days')
    rmSync(statusTokenPath(home, 'workstation'))
    writeToken('workstation', 15)
    const far = await openSession(
      {tier: 'status', command: 'status'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: forbiddenFetch().fetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    expect(far.ok && far.session.kind === 'store' ? far.session.warning : 'x').toBeUndefined()
  })

  it('fails before any network call, with guidance, when there is no status token', async () => {
    const network = forbiddenFetch()
    const outcome = await openSession(
      {tier: 'status', command: 'status'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: network.fetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome).toMatchObject({ok: false, reason: 'no-status-token'})
    if (!outcome.ok) expect(outcome.message).toContain('infra auth status-token issue')
    expect(network.calls()).toBe(0)
  })

  it('refuses an expired status token without a network call', async () => {
    writeToken('workstation', -1)
    const network = forbiddenFetch()
    const outcome = await openSession(
      {tier: 'status', command: 'status'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: network.fetch,
        session: fakeSessionStore().store,
        home,
        now: () => NOW,
      },
    )
    expect(outcome).toMatchObject({ok: false, reason: 'status-token-expired'})
    expect(network.calls()).toBe(0)
  })
})

describe('openSession: GitHub Actions', () => {
  it('uses neither the helper nor the store when GITHUB_ACTIONS is true', async () => {
    const network = forbiddenFetch()
    const session = fakeSessionStore()
    for (const tier of ['operator', 'status'] as const) {
      const outcome = await openSession(
        {tier, command: 'status snapshot'},
        {env: {GITHUB_ACTIONS: 'true'}, fetch: network.fetch, session: session.store, home, now: () => NOW},
      )
      expect(outcome).toEqual({ok: true, session: {kind: 'actions'}})
    }
    expect(session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('does not treat other values of GITHUB_ACTIONS as Actions', async () => {
    const session = fakeSessionStore({release: refusal('no-session')})
    const outcome = await openSession(
      {tier: 'operator', command: 'x'},
      {env: {GITHUB_ACTIONS: 'false'}, fetch: forbiddenFetch().fetch, session: session.store, home, now: () => NOW},
    )
    expect(outcome.ok).toBe(false)
    expect(session.calls).toEqual(['release'])
  })
})

describe('describeReply', () => {
  it('tells an operator whose session was refused to log in again', () => {
    expect(describeReply({kind: 'reply', status: 403, body: null}, 'operator', 'read the secret')).toContain(
      'infra login',
    )
  })

  it('tells a status caller to issue a new status token', () => {
    expect(describeReply({kind: 'reply', status: 403, body: null}, 'status', 'sign')).toContain('status-token')
  })

  it('names an unreachable store and an unexpected status without echoing the body', () => {
    expect(describeReply({kind: 'unreachable'}, 'operator', 'x')).toContain('could not be reached')
    const text = describeReply({kind: 'reply', status: 500, body: {errors: ['secret-looking-text']}}, 'operator', 'x')
    expect(text).toContain('HTTP 500')
    expect(text).not.toContain('secret-looking-text')
  })
})

describe('openSession: one Touch ID prompt per process', () => {
  const env = {VAULT_HOST: 'vault.example.test'}
  const open = (store: ReturnType<typeof fakeStore>, session: ReturnType<typeof createSessionStore>, command = 'a') =>
    openSession({tier: 'operator', command}, {env, fetch: store.fetch, session, home, now: () => NOW})
  const stored = (outcome: Awaited<ReturnType<typeof open>>) => {
    if (!outcome.ok || outcome.session.kind !== 'store') throw new Error('expected a store session')
    return outcome.session
  }

  it('prompts once for several sessions in one process, and renews the session once', async () => {
    const store = fakeStore({
      'POST auth/token/renew-self': {status: 200, body: {auth: {lease_duration: 240, renewable: true}}},
    })
    const {helper, releases} = fakeTouchIdHelper()
    const session = createSessionStore(helper)
    const opened = [
      stored(await open(store, session, 'cert-cutover a')),
      stored(await open(store, session, 'cert-cutover b')),
      stored(await open(store, session, 'cert-cutover c')),
    ]
    expect(releases).toEqual(['run infra cert-cutover a'])
    expect(store.renewals).toHaveLength(1)
    // Each later session carries what the one renewal found, the near-max warning included.
    for (const later of opened) {
      expect(later.renewal).toEqual({state: 'renewed', seconds: 240})
      expect(later.token).toBe(SESSION_TOKEN_TEXT)
      expect(later.warning).toContain('4 minutes')
    }
  })

  it('still compares the cached origin with the vault VAULT_HOST resolves to on every open', async () => {
    const {helper, releases} = fakeTouchIdHelper()
    const session = createSessionStore(helper)
    const store = fakeStore({})
    expect((await open(store, session)).ok).toBe(true)
    const elsewhere = await openSession(
      {tier: 'operator', command: 'a'},
      {env: {VAULT_HOST: 'other.example.test'}, fetch: store.fetch, session, home, now: () => NOW},
    )
    expect(elsewhere.ok).toBe(false)
    expect(!elsewhere.ok && elsewhere.reason).toBe('origin-mismatch')
    expect(releases).toHaveLength(1)
  })

  it('prompts again for a process of its own', async () => {
    const store = fakeStore({})
    const {helper, releases} = fakeTouchIdHelper()
    await open(store, createSessionStore(helper))
    await open(store, createSessionStore(helper))
    expect(releases).toHaveLength(2)
  })

  it('does not cache a refused Touch ID: the next session asks again', async () => {
    const store = fakeStore({})
    const {helper, releases} = fakeTouchIdHelper({
      releases: [refusal('cancelled'), {ok: true, token: fakeEnvelope()}],
    })
    const session = createSessionStore(helper)
    const refused = await open(store, session)
    expect(!refused.ok && refused.reason).toBe('presence')
    expect((await open(store, session)).ok).toBe(true)
    expect((await open(store, session)).ok).toBe(true)
    expect(releases).toHaveLength(2)
  })

  it('on a 403 from the store, returns it, drops the cached session and does not prompt on its own', async () => {
    const store = fakeStore({'GET kv/data/config/hosts': {status: 403, body: {errors: ['permission denied']}}})
    const {helper, releases} = fakeTouchIdHelper()
    const session = createSessionStore(helper)
    const first = stored(await open(store, session))
    const reply = await first.api('GET', 'kv/data/config/hosts')
    expect(reply).toEqual({kind: 'reply', status: 403, body: {errors: ['permission denied']}})
    // The refusal is the caller's to report: nothing re-prompts or retries by itself.
    expect(releases).toHaveLength(1)
    expect(store.calls.filter(call => call.path === 'kv/data/config/hosts')).toHaveLength(1)
    // The next open starts over: one new prompt, and a new renewal.
    stored(await open(store, session))
    expect(releases).toHaveLength(2)
    expect(store.renewals).toHaveLength(2)
  })

  it('keeps the session after a 403 for another token, such as one just issued and being proven', async () => {
    const store = fakeStore({'GET kv/data/config/hosts': {status: 403}})
    const {helper, releases} = fakeTouchIdHelper()
    const session = createSessionStore(helper)
    const first = stored(await open(store, session))
    await first.bind('hvs.some-new-token')('GET', 'kv/data/config/hosts')
    stored(await open(store, session))
    expect(releases).toHaveLength(1)
  })

  it('keeps the session after any other refusal', async () => {
    const store = fakeStore({'GET kv/data/config/hosts': {status: 500}})
    const {helper, releases} = fakeTouchIdHelper()
    const session = createSessionStore(helper)
    await stored(await open(store, session)).api('GET', 'kv/data/config/hosts')
    stored(await open(store, session))
    expect(releases).toHaveLength(1)
  })

  it('tells the store which token was refused', async () => {
    const store = fakeStore({'GET kv/data/config/hosts': {status: 403}})
    const session = fakeSessionStore()
    const opened = await openSession(
      {tier: 'operator', command: 'a'},
      {env, fetch: store.fetch, session: session.store, home, now: () => NOW},
    )
    await stored(opened).api('GET', 'kv/data/config/hosts')
    expect(session.invalidated).toEqual([SESSION_TOKEN_TEXT])
  })

  describe('a session that changes between the release and the renewal', () => {
    const OLD = 'hvs.the-session-before-the-save'
    const NEW = 'hvs.the-session-after-the-save'

    /** A store that lets a `save` finish after `release` has answered and before `openSession` goes on: the gap. */
    function savingInTheGap(real: SessionStore) {
      const gap = {armed: false}
      const store: SessionStore = {
        ...real,
        async release(request) {
          const outcome = await real.release(request)
          if (gap.armed) {
            gap.armed = false
            await real.save(sessionToken(NEW), FAKE_ORIGIN)
          }
          return outcome
        },
      }
      return {store, gap}
    }

    it('sends nothing with the old token and fails session-changed; the next open renews the new token on its own', async () => {
      const store = fakeStore({})
      const {helper, releases} = fakeTouchIdHelper({
        releases: [
          {ok: true, token: fakeEnvelope(OLD)},
          {ok: true, token: fakeEnvelope(NEW)},
        ],
      })
      const {store: session, gap} = savingInTheGap(createSessionStore(helper))
      const deps = {env, fetch: store.fetch, session, home, now: () => NOW}

      // Warm: the first open prompts, renews and keeps the old token.
      expect(stored(await openSession({tier: 'operator', command: 'a'}, deps)).token).toBe(OLD)
      expect(store.renewals.map(call => call.token)).toEqual([OLD])

      // A save completes after the kept session was handed back and before the open goes on.
      gap.armed = true
      const interrupted = await openSession({tier: 'operator', command: 'b'}, deps)
      expect(interrupted.ok).toBe(false)
      expect(!interrupted.ok && interrupted.reason).toBe('helper')
      expect(!interrupted.ok && interrupted.message).toContain('Run the command again')
      expect(!interrupted.ok && interrupted.message).toContain('Nothing was sent')
      // Not one request, and no renewal, went out with the old token.
      expect(store.calls).toEqual([])
      expect(store.renewals.map(call => call.token)).toEqual([OLD])
      expect(releases).toHaveLength(1)

      // The next open prompts for the replacement and renews it, with nothing carried over from the old token.
      const next = stored(await openSession({tier: 'operator', command: 'c'}, deps))
      expect(next.token).toBe(NEW)
      expect(next.renewal).toEqual({state: 'renewed', seconds: 3600})
      expect(store.renewals.map(call => call.token)).toEqual([OLD, NEW])
      expect(releases).toHaveLength(2)
    })

    it('does not file the new token under the old token renewal when the very first open is interrupted', async () => {
      const store = fakeStore({})
      const {helper} = fakeTouchIdHelper({
        releases: [
          {ok: true, token: fakeEnvelope(OLD)},
          {ok: true, token: fakeEnvelope(NEW)},
        ],
      })
      const {store: session, gap} = savingInTheGap(createSessionStore(helper))
      const deps = {env, fetch: store.fetch, session, home, now: () => NOW}
      gap.armed = true
      const interrupted = await openSession({tier: 'operator', command: 'a'}, deps)
      expect(!interrupted.ok && interrupted.reason).toBe('helper')
      expect(store.renewals).toEqual([])
      expect(store.calls).toEqual([])
      stored(await openSession({tier: 'operator', command: 'b'}, deps))
      expect(store.renewals.map(call => call.token)).toEqual([NEW])
    })
  })

  describe('the renewal', () => {
    const renewed = (seconds = 3600) => ({status: 200, body: {auth: {lease_duration: seconds, renewable: true}}})

    it.each([
      ['a 503', () => ({status: 503})],
      ['an unreachable store', null],
    ] as const)('is tried again by a later open after %s, with no new prompt', async (_name, failure) => {
      const store = fakeStore({})
      let attempts = 0
      const fetch: typeof store.fetch = async (url, init) => {
        attempts += 1
        if (attempts > 1) return store.fetch(url, init)
        if (failure === null) throw new Error('connection refused')
        return new Response(null, {status: failure().status})
      }
      const {helper, releases} = fakeTouchIdHelper()
      const session = createSessionStore(helper)
      const openWith = () => openSession({tier: 'operator', command: 'a'}, {env, fetch, session, home, now: () => NOW})
      expect(stored(await openWith()).renewal).toEqual({state: 'failed'})
      expect(stored(await openWith()).renewal).toEqual({state: 'renewed', seconds: 3600})
      // Once it has worked, it is not asked again.
      expect(stored(await openWith()).renewal).toEqual({state: 'renewed', seconds: 3600})
      expect(attempts).toBe(2)
      expect(releases).toHaveLength(1)
    })

    it('is asked once when opens run together', async () => {
      const store = fakeStore({'POST auth/token/renew-self': renewed()})
      const {helper, releases} = fakeTouchIdHelper()
      const session = createSessionStore(helper)
      const outcomes = await Promise.all([open(store, session, 'a'), open(store, session, 'b')])
      expect(outcomes.map(outcome => stored(outcome).renewal)).toEqual([
        {state: 'renewed', seconds: 3600},
        {state: 'renewed', seconds: 3600},
      ])
      expect(store.renewals).toHaveLength(1)
      expect(releases).toHaveLength(1)
    })

    it('gives a failure to opens that were waiting on it, and the next open tries again', async () => {
      const store = fakeStore({'POST auth/token/renew-self': {status: 503}})
      const {helper} = fakeTouchIdHelper()
      const session = createSessionStore(helper)
      const outcomes = await Promise.all([open(store, session, 'a'), open(store, session, 'b')])
      expect(outcomes.map(outcome => stored(outcome).renewal)).toEqual([{state: 'failed'}, {state: 'failed'}])
      expect(store.renewals).toHaveLength(1)
      await open(store, session, 'c')
      expect(store.renewals).toHaveLength(2)
    })

    it('drops the kept session when the renewal itself gets a 403, so the next open prompts again', async () => {
      const store = fakeStore({'POST auth/token/renew-self': {status: 403, body: {errors: ['permission denied']}}})
      const {helper, releases} = fakeTouchIdHelper()
      const session = createSessionStore(helper)
      const first = stored(await open(store, session))
      // The command still gets its own answer from the store, which is what reports the expired session.
      expect(first.renewal).toEqual({state: 'failed'})
      expect(releases).toHaveLength(1)
      stored(await open(store, session))
      expect(releases).toHaveLength(2)
      expect(store.renewals).toHaveLength(2)
    })

    it('tells the store which token a 403 from the renewal refused', async () => {
      const store = fakeStore({'POST auth/token/renew-self': {status: 403}})
      const session = fakeSessionStore()
      await openSession(
        {tier: 'operator', command: 'a'},
        {env, fetch: store.fetch, session: session.store, home, now: () => NOW},
      )
      expect(session.invalidated).toEqual([SESSION_TOKEN_TEXT])
    })

    it('does not carry over to a new session of the same token: after a clear the next open renews again', async () => {
      const store = fakeStore({'POST auth/token/renew-self': renewed()})
      const {helper, releases} = fakeTouchIdHelper()
      const session = createSessionStore(helper)
      await open(store, session)
      await open(store, session)
      expect(store.renewals).toHaveLength(1)
      // The logout path: the Keychain item is cleared, and the same token string could come back (a restore, a fake).
      await session.clear()
      stored(await open(store, session))
      expect(releases).toHaveLength(2)
      expect(store.renewals).toHaveLength(2)
    })

    it('does not carry over after a save of a new session either', async () => {
      const store = fakeStore({'POST auth/token/renew-self': renewed()})
      const {helper, releases} = fakeTouchIdHelper()
      const session = createSessionStore(helper)
      await open(store, session)
      await session.save(sessionToken(), FAKE_ORIGIN)
      await open(store, session)
      expect(releases).toHaveLength(2)
      expect(store.renewals).toHaveLength(2)
    })

    it('renews a session that was kept after a request with renewal off', async () => {
      const store = fakeStore({'POST auth/token/renew-self': renewed()})
      const {helper} = fakeTouchIdHelper()
      const session = createSessionStore(helper)
      const env2 = {env, fetch: store.fetch, session, home, now: () => NOW}
      expect(stored(await openSession({tier: 'operator', command: 'a', renew: false}, env2)).renewal).toEqual({
        state: 'skipped',
      })
      expect(stored(await openSession({tier: 'operator', command: 'a'}, env2)).renewal).toEqual({
        state: 'renewed',
        seconds: 3600,
      })
      expect(store.renewals).toHaveLength(1)
    })
  })
})
