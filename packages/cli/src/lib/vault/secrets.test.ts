import {describe, expect, it} from 'bun:test'

import {fakeStore, unreachableFetch} from './__fixtures__/fakes'
import {fakeKv} from './__fixtures__/kv'
import {createTransport} from './client'
import {
  createSecret,
  ensureFields,
  HOSTS_PATH,
  readHosts,
  readSecret,
  readSecretRecord,
  refuseField,
  setSecretField,
  unsetSecretFields,
  updateSecret,
} from './secrets'

const ORIGIN = 'https://vault.example.test'

function apiFor(fetch: Parameters<typeof createTransport>[0]['fetch'], token = 'tok') {
  const request = createTransport({origin: ORIGIN, fetch})
  return (method: 'GET' | 'PUT', path: string, body?: unknown) => request(method, path, {token, body})
}

describe('readSecret', () => {
  it('reads one KV v2 path and returns its string values', async () => {
    const store = fakeStore({
      'GET kv/data/gateway/discord': {
        status: 200,
        body: {data: {data: {DISCORD_TOKEN: 'abc', COUNT: 3, NESTED: {a: 1}}, metadata: {version: 2}}},
      },
    })
    const result = await readSecret(apiFor(store.fetch), 'gateway/discord')
    expect(result).toEqual({ok: true, values: {DISCORD_TOKEN: 'abc'}})
    expect(store.calls).toHaveLength(1)
    expect(store.calls[0]?.token).toBe('tok')
  })

  it('maps 403, 404 and a lost connection to distinct reasons', async () => {
    const denied = fakeStore({'GET kv/data/vpn/key': {status: 403, body: {errors: ['permission denied']}}})
    expect(await readSecret(apiFor(denied.fetch), 'vpn/key')).toEqual({ok: false, reason: 'denied'})
    const missing = fakeStore({'GET kv/data/vpn/key': {status: 404}})
    expect(await readSecret(apiFor(missing.fetch), 'vpn/key')).toEqual({ok: false, reason: 'not-found'})
    expect(await readSecret(apiFor(unreachableFetch), 'vpn/key')).toEqual({ok: false, reason: 'unreachable'})
  })

  it('reports an answer that is not a KV v2 read as unexpected, without its content', async () => {
    const store = fakeStore({'GET kv/data/vpn/key': {status: 200, body: {unrelated: true}}})
    expect(await readSecret(apiFor(store.fetch), 'vpn/key')).toEqual({ok: false, reason: 'unexpected'})
  })

  it('refuses a path that could leave the mount, before any request', async () => {
    const store = fakeStore({})
    for (const bad of ['../sys/seal', 'gateway/../vpn/x', '/gateway/x', 'gateway', 'gateway/', 'a b/c', '']) {
      expect(await readSecret(apiFor(store.fetch), bad)).toEqual({ok: false, reason: 'invalid-path'})
    }
    expect(store.calls).toEqual([])
  })
})

describe('readHosts', () => {
  it('reads config/hosts', async () => {
    const store = fakeStore({
      'GET kv/data/config/hosts': {status: 200, body: {data: {data: {GATEWAY_HOST: 'gateway.example.test'}}}},
    })
    expect(HOSTS_PATH).toBe('config/hosts')
    expect(await readHosts(apiFor(store.fetch))).toEqual({ok: true, values: {GATEWAY_HOST: 'gateway.example.test'}})
  })
})

describe('readSecretRecord', () => {
  it('returns every field, not only the strings, and the version', async () => {
    const kv = fakeKv({records: {'gateway/deploy': {A: 'x', COUNT: 3, NESTED: {a: 1}}}})
    expect(await readSecretRecord(apiFor(kv.fetch), 'gateway/deploy')).toEqual({
      ok: true,
      fields: {A: 'x', COUNT: 3, NESTED: {a: 1}},
      version: 1,
    })
  })

  it('maps the same failures as readSecret, and refuses a bad path before any request', async () => {
    const kv = fakeKv({denied: ['gateway/deploy']})
    expect(await readSecretRecord(apiFor(kv.fetch), 'gateway/deploy')).toEqual({ok: false, reason: 'denied'})
    expect(await readSecretRecord(apiFor(kv.fetch), 'gateway/other')).toEqual({ok: false, reason: 'not-found'})
    expect(await readSecretRecord(apiFor(unreachableFetch), 'gateway/deploy')).toEqual({
      ok: false,
      reason: 'unreachable',
    })
    expect(await readSecretRecord(apiFor(kv.fetch), '../sys/seal')).toEqual({ok: false, reason: 'invalid-path'})
  })

  it('reports an answer with no version as unexpected', async () => {
    const store = fakeStore({'GET kv/data/a/b': {status: 200, body: {data: {data: {X: '1'}}}}})
    expect(await readSecretRecord(apiFor(store.fetch), 'a/b')).toEqual({ok: false, reason: 'unexpected'})
  })
})

describe('createSecret: create-only (cas 0)', () => {
  it('writes a new record with cas 0 and names no value in the write log', async () => {
    const kv = fakeKv()
    const result = await createSecret(apiFor(kv.fetch), 'umami/deploy', {UMAMI_APP_SECRET: 'hunter2'})
    expect(result).toEqual({ok: true, version: 1})
    expect(kv.writes).toEqual([{path: 'umami/deploy', cas: 0, fields: ['UMAMI_APP_SECRET']}])
    expect(kv.get('umami/deploy')?.data).toEqual({UMAMI_APP_SECRET: 'hunter2'})
  })

  it('never overwrites: a record that exists is `exists`, and its value is untouched', async () => {
    const kv = fakeKv({records: {'umami/deploy': {UMAMI_APP_SECRET: 'old'}}})
    expect(await createSecret(apiFor(kv.fetch), 'umami/deploy', {UMAMI_APP_SECRET: 'new'})).toEqual({
      ok: false,
      reason: 'exists',
    })
    expect(kv.get('umami/deploy')?.data).toEqual({UMAMI_APP_SECRET: 'old'})
  })

  it('maps a refusal, a lost connection and a server error to distinct reasons', async () => {
    expect(await createSecret(apiFor(fakeKv({denied: ['a/b']}).fetch), 'a/b', {X: '1'})).toEqual({
      ok: false,
      reason: 'denied',
    })
    expect(await createSecret(apiFor(unreachableFetch), 'a/b', {X: '1'})).toEqual({ok: false, reason: 'unreachable'})
    // A 5xx may have committed, so it is as undecided as a lost connection (and not "unexpected", which says it was refused).
    const broken = fakeKv()
    broken.state.failWith = 500
    expect(await createSecret(apiFor(broken.fetch), 'a/b', {X: '1'})).toEqual({ok: false, reason: 'unreachable'})
    const rejected = fakeStore({'PUT kv/data/a/b': {status: 422, body: {errors: ['unprocessable']}}})
    expect(await createSecret(apiFor(rejected.fetch), 'a/b', {X: '1'})).toEqual({ok: false, reason: 'unexpected'})
  })

  it('treats a 400 that is not a check-and-set mismatch as unexpected, not as an existing record', async () => {
    const store = fakeStore({'PUT kv/data/a/b': {status: 400, body: {errors: ['bad request']}}})
    expect(await createSecret(apiFor(store.fetch), 'a/b', {X: '1'})).toEqual({ok: false, reason: 'unexpected'})
  })

  it('does not read a malformed cas (a different 400 on a real OpenBao) as an existing record', async () => {
    const store = fakeStore({
      'PUT kv/data/a/b': {status: 400, body: {errors: ['error parsing check-and-set parameter']}},
    })
    expect(await createSecret(apiFor(store.fetch), 'a/b', {X: '1'})).toEqual({ok: false, reason: 'unexpected'})
  })

  it('refuses a bad path, before any request', async () => {
    const kv = fakeKv()
    expect(await createSecret(apiFor(kv.fetch), '../x/y', {X: '1'})).toEqual({ok: false, reason: 'invalid-path'})
    expect(kv.writes).toEqual([])
  })
})

describe('updateSecret: version-checked', () => {
  it('writes with the version just read, changes one field and keeps every other field', async () => {
    const kv = fakeKv({records: {'gateway/deploy': {A: 'a', B: 'b', COUNT: 3}}})
    kv.put('gateway/deploy', {}) // version 2
    expect(await updateSecret(apiFor(kv.fetch), 'gateway/deploy', {B: 'new'})).toEqual({ok: true, version: 3})
    expect(kv.writes).toEqual([{path: 'gateway/deploy', cas: 2, fields: ['A', 'B', 'COUNT']}])
    expect(kv.get('gateway/deploy')?.data).toEqual({A: 'a', B: 'new', COUNT: 3})
  })

  it('is `conflict` when the record moved between the read and the write, and leaves the other writer’s change', async () => {
    const kv = fakeKv({records: {'gateway/deploy': {A: 'a'}}})
    kv.state.beforeWrite = path => kv.put(path, {C: 'theirs'})
    expect(await updateSecret(apiFor(kv.fetch), 'gateway/deploy', {A: 'mine'})).toEqual({ok: false, reason: 'conflict'})
    expect(kv.get('gateway/deploy')?.data).toEqual({A: 'a', C: 'theirs'})
  })

  it('is `not-found` for a record that is not there, so the caller decides to create it', async () => {
    const kv = fakeKv()
    expect(await updateSecret(apiFor(kv.fetch), 'gateway/deploy', {A: 'a'})).toEqual({ok: false, reason: 'not-found'})
    expect(kv.writes).toEqual([])
  })
})

describe('placement rules for an address', () => {
  it('refuses the VPN address in config/hosts and in any record but its own', async () => {
    const kv = fakeKv()
    const api = apiFor(kv.fetch)
    expect(await createSecret(api, 'config/hosts', {VPN_HOST: 'vpn.example.test'})).toEqual({
      ok: false,
      reason: 'refused',
    })
    expect(await createSecret(api, 'vpn/deploy', {VPN_HOST: '203.0.113.9'})).toEqual({ok: false, reason: 'refused'})
    expect(await ensureFields(api, 'config/hosts', {VPN_HOST: '203.0.113.9'})).toEqual({ok: false, reason: 'refused'})
    expect(await setSecretField(api, 'config/hosts', 'VPN_HOST', '203.0.113.9')).toEqual({ok: false, reason: 'refused'})
    expect(await updateSecret(api, 'config/hosts', {VPN_HOST: '203.0.113.9'})).toEqual({ok: false, reason: 'refused'})
    expect(kv.writes).toEqual([])
    expect(await createSecret(api, 'vpn/address', {VPN_HOST: '203.0.113.9'})).toEqual({ok: true, version: 1})
  })

  it('refuses an IP literal under any name in config/hosts, which holds names', () => {
    expect(refuseField('config/hosts', 'BROKER_HOST', '198.51.100.4')).toBe(true)
    expect(refuseField('config/hosts', 'BROKER_HOST', '2001:db8::1')).toBe(true)
    expect(refuseField('config/hosts', 'BROKER_HOST', 'broker.example.test')).toBe(false)
    expect(refuseField('gateway/deploy', 'GATEWAY_VPC_IP', '10.116.0.2')).toBe(false)
  })
})

describe('ensureFields', () => {
  it('creates a record that is not there, with cas 0, and reports each field created', async () => {
    const kv = fakeKv()
    const result = await ensureFields(apiFor(kv.fetch), 'umami/deploy', {A: '1', B: '2'})
    expect(result).toEqual({ok: true, outcomes: {A: 'created', B: 'created'}})
    expect(kv.writes).toEqual([{path: 'umami/deploy', cas: 0, fields: ['A', 'B']}])
  })

  it('adds a missing field to an existing record with the version read, keeping the others', async () => {
    const kv = fakeKv({records: {'config/hosts': {GATEWAY_HOST: 'gateway.example.test'}}})
    const result = await ensureFields(apiFor(kv.fetch), 'config/hosts', {BROKER_HOST: 'broker.example.test'})
    expect(result).toEqual({ok: true, outcomes: {BROKER_HOST: 'created'}})
    expect(kv.writes).toEqual([{path: 'config/hosts', cas: 1, fields: ['GATEWAY_HOST', 'BROKER_HOST']}])
    expect(kv.get('config/hosts')?.data).toEqual({
      GATEWAY_HOST: 'gateway.example.test',
      BROKER_HOST: 'broker.example.test',
    })
  })

  it('reports a field holding this value as present and one holding another value as conflict, and writes nothing', async () => {
    const kv = fakeKv({records: {'umami/deploy': {A: '1', B: 'other'}}})
    const result = await ensureFields(apiFor(kv.fetch), 'umami/deploy', {A: '1', B: '2'})
    expect(result).toEqual({ok: true, outcomes: {A: 'present', B: 'conflict'}})
    expect(kv.writes).toEqual([])
    expect(kv.get('umami/deploy')?.data).toEqual({A: '1', B: 'other'})
  })

  it('changes nothing the second time', async () => {
    const kv = fakeKv()
    await ensureFields(apiFor(kv.fetch), 'umami/deploy', {A: '1', B: '2'})
    const before = structuredClone(kv.get('umami/deploy'))
    const again = await ensureFields(apiFor(kv.fetch), 'umami/deploy', {A: '1', B: '2'})
    expect(again).toEqual({ok: true, outcomes: {A: 'present', B: 'present'}})
    expect(kv.writes).toHaveLength(1)
    expect(kv.get('umami/deploy')).toEqual(before)
  })

  it('reads back after a lost answer and counts its own write as created, without writing again', async () => {
    const kv = fakeKv()
    kv.state.loseResponses = 1
    const result = await ensureFields(apiFor(kv.fetch), 'umami/deploy', {A: '1'})
    expect(result).toEqual({ok: true, outcomes: {A: 'created'}})
    expect(kv.writes).toHaveLength(1)
    expect(kv.get('umami/deploy')?.version).toBe(1)
  })

  it('writes again, with a fresh version, when the request itself never arrived', async () => {
    const kv = fakeKv({records: {'umami/deploy': {X: 'x'}}})
    kv.state.loseRequests = 1
    const result = await ensureFields(apiFor(kv.fetch), 'umami/deploy', {A: '1'})
    expect(result).toEqual({ok: true, outcomes: {A: 'created'}})
    expect(kv.writes).toEqual([{path: 'umami/deploy', cas: 1, fields: ['X', 'A']}])
    expect(kv.get('umami/deploy')?.data).toEqual({X: 'x', A: '1'})
  })

  it('does not overwrite a value another writer put in the gap: it is conflict', async () => {
    const kv = fakeKv({records: {'umami/deploy': {X: 'x'}}})
    kv.state.beforeWrite = path => {
      kv.state.beforeWrite = undefined
      kv.put(path, {A: 'theirs'})
    }
    const result = await ensureFields(apiFor(kv.fetch), 'umami/deploy', {A: 'mine'})
    expect(result).toEqual({ok: true, outcomes: {A: 'conflict'}})
    expect(kv.get('umami/deploy')?.data).toEqual({X: 'x', A: 'theirs'})
  })

  it('says the outcome is unknown when the answer was lost and the store cannot be read back', async () => {
    const kv = fakeKv()
    kv.state.loseResponses = 1
    let calls = 0
    const flaky = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
      calls += 1
      // The read, the write whose answer is lost, then nothing: the store drops out.
      if (calls > 2) throw new Error('connection refused')
      return kv.fetch(url, init)
    }
    const result = await ensureFields(apiFor(flaky), 'umami/deploy', {A: '1'})
    expect(result).toEqual({ok: false, reason: 'unknown-outcome'})
  })

  describe('groups: written whole or not at all, judged against every read', () => {
    const GROUP = [['G1', 'G2']]
    const record = 'umami/deploy'

    it('all absent: the group is written together with the other fields in one write', async () => {
      const kv = fakeKv()
      const result = await ensureFields(apiFor(kv.fetch), record, {G1: 'a', G2: 'b', X: 'x'}, GROUP)
      expect(result).toEqual({ok: true, outcomes: {G1: 'created', G2: 'created', X: 'created'}})
      expect(kv.writes).toHaveLength(1)
    })

    it('all present with the desired values: present, nothing written', async () => {
      const kv = fakeKv({records: {[record]: {G1: 'a', G2: 'b'}}})
      const result = await ensureFields(apiFor(kv.fetch), record, {G1: 'a', G2: 'b'}, GROUP)
      expect(result).toEqual({ok: true, outcomes: {G1: 'present', G2: 'present'}})
      expect(kv.writes).toEqual([])
    })

    it('a partial set is a conflict for every member, nothing in the group is written, and other fields still are', async () => {
      const kv = fakeKv({records: {[record]: {G1: 'a'}}})
      const result = await ensureFields(apiFor(kv.fetch), record, {G1: 'a', G2: 'b', X: 'x'}, GROUP)
      expect(result).toEqual({ok: true, outcomes: {G1: 'conflict', G2: 'conflict', X: 'created'}})
      expect(kv.get(record)?.data).toEqual({G1: 'a', X: 'x'})
    })

    it('one member that differs is a conflict for every member', async () => {
      const kv = fakeKv({records: {[record]: {G1: 'a', G2: 'other'}}})
      const result = await ensureFields(apiFor(kv.fetch), record, {G1: 'a', G2: 'b'}, GROUP)
      expect(result).toEqual({ok: true, outcomes: {G1: 'conflict', G2: 'conflict'}})
      expect(kv.writes).toEqual([])
    })

    it('a member that changes between a CAS-mismatch retry’s reads: no member is written, other fields are', async () => {
      const kv = fakeKv({records: {[record]: {OTHER: 'o'}}})
      kv.state.beforeWrite = path => {
        kv.state.beforeWrite = undefined
        kv.put(path, {G1: 'theirs'})
      }
      const result = await ensureFields(apiFor(kv.fetch), record, {G1: 'a', G2: 'b', X: 'x'}, GROUP)
      expect(result).toEqual({ok: true, outcomes: {G1: 'conflict', G2: 'conflict', X: 'created'}})
      expect(kv.get(record)?.data).toEqual({OTHER: 'o', G1: 'theirs', X: 'x'})
    })

    it('after a lost answer that landed, the group is confirmed as created, not written twice', async () => {
      const kv = fakeKv()
      kv.state.loseResponses = 1
      const result = await ensureFields(apiFor(kv.fetch), record, {G1: 'a', G2: 'b'}, GROUP)
      expect(result).toEqual({ok: true, outcomes: {G1: 'created', G2: 'created'}})
      expect(kv.writes).toHaveLength(1)
    })

    it('after a lost answer and a half-changed group on read-back, nothing more is written', async () => {
      const kv = fakeKv()
      kv.state.loseRequests = 1
      let reads = 0
      const wrapped: typeof kv.fetch = async (url, init) => {
        if ((init?.method ?? 'GET') === 'GET' && new URL(String(url)).pathname.includes('/kv/data/')) {
          reads += 1
          if (reads === 2) kv.put(record, {G2: 'theirs'})
        }
        return kv.fetch(url, init)
      }
      const result = await ensureFields(apiFor(wrapped), record, {G1: 'a', G2: 'b'}, GROUP)
      expect(result).toEqual({ok: true, outcomes: {G1: 'conflict', G2: 'conflict'}})
      expect(kv.get(record)?.data).toEqual({G2: 'theirs'})
    })

    it('without groups, every field keeps the per-field rule', async () => {
      const kv = fakeKv({records: {[record]: {G1: 'a'}}})
      const result = await ensureFields(apiFor(kv.fetch), record, {G1: 'a', G2: 'b'})
      expect(result).toEqual({ok: true, outcomes: {G1: 'present', G2: 'created'}})
    })
  })

  describe('after a lost answer, any later failure is an unknown outcome (the lost write may have committed)', () => {
    type Fetch = typeof fakeKv extends (...args: never[]) => infer K ? (K extends {fetch: infer F} ? F : never) : never
    /** Call 1 reads, call 2 is a write whose answer is lost; `after` answers every call from the third on. */
    function lostThen(
      after: (
        n: number,
        method: string,
        kv: ReturnType<typeof fakeKv>,
        args: Parameters<Fetch>,
      ) => Promise<Response> | undefined,
    ) {
      const kv = fakeKv()
      kv.state.loseResponses = 1
      let calls = 0
      const wrapped: Fetch = async (url, init) => {
        calls += 1
        if (calls > 2) {
          const answer = after(calls, init?.method ?? 'GET', kv, [url, init])
          if (answer !== undefined) return answer
        }
        return kv.fetch(url, init)
      }
      return {kv, fetch: wrapped}
    }
    const status = (code: number) => Promise.resolve(new Response(JSON.stringify({errors: ['no']}), {status: code}))

    it('a read-back refused (403) is unknown-outcome, not denied', async () => {
      const h = lostThen(() => status(403))
      expect(await ensureFields(apiFor(h.fetch), 'umami/deploy', {A: '1'})).toEqual({
        ok: false,
        reason: 'unknown-outcome',
      })
    })

    it('a read-back that errors (500) is unknown-outcome, not unexpected', async () => {
      const h = lostThen(() => status(500))
      expect(await ensureFields(apiFor(h.fetch), 'umami/deploy', {A: '1'})).toEqual({
        ok: false,
        reason: 'unknown-outcome',
      })
    })

    it('a later write that is refused is unknown-outcome, not denied', async () => {
      // The first write never arrived, so the read-back shows the field absent and it is sent again; that one is refused.
      const kv = fakeKv()
      kv.state.loseRequests = 1
      const wrapped: Fetch = async (url, init) => {
        if (init?.method === 'PUT' && kv.state.loseRequests === 0) return status(403)
        return kv.fetch(url, init)
      }
      expect(await ensureFields(apiFor(wrapped), 'umami/deploy', {A: '1'})).toEqual({
        ok: false,
        reason: 'unknown-outcome',
      })
    })

    it('a later write the store answers oddly (500) is unknown-outcome, not unexpected', async () => {
      const kv = fakeKv()
      kv.state.loseRequests = 1
      const wrapped: Fetch = async (url, init) => {
        if (init?.method === 'PUT' && kv.state.loseRequests === 0) return status(500)
        return kv.fetch(url, init)
      }
      expect(await ensureFields(apiFor(wrapped), 'umami/deploy', {A: '1'})).toEqual({
        ok: false,
        reason: 'unknown-outcome',
      })
    })

    it('keeps the plain reasons when no answer was lost', async () => {
      const kv = fakeKv()
      const refusing: Fetch = async (url, init) => (init?.method === 'PUT' ? status(403) : kv.fetch(url, init))
      expect(await ensureFields(apiFor(refusing), 'umami/deploy', {A: '1'})).toEqual({ok: false, reason: 'denied'})
      const erroring: Fetch = async (url, init) => (init?.method === 'PUT' ? status(422) : kv.fetch(url, init))
      expect(await ensureFields(apiFor(erroring), 'umami/deploy', {A: '1'})).toEqual({ok: false, reason: 'unexpected'})
    })
  })

  it('stops on a refusal or an unreachable store before writing', async () => {
    const denied = fakeKv({denied: ['umami/deploy']})
    expect(await ensureFields(apiFor(denied.fetch), 'umami/deploy', {A: '1'})).toEqual({ok: false, reason: 'denied'})
    expect(denied.writes).toEqual([])
    expect(await ensureFields(apiFor(unreachableFetch), 'umami/deploy', {A: '1'})).toEqual({
      ok: false,
      reason: 'unreachable',
    })
  })
})

describe('an ambiguous write: any 5xx may have committed', () => {
  type KvFetch = ReturnType<typeof fakeKv>['fetch']
  const reply = (code: number, errors: string[] = ['bad gateway']) =>
    new Response(JSON.stringify({errors}), {status: code})

  /** Applies the write, then answers `code` (a proxy that commits and then fails). */
  function commitThen(kv: ReturnType<typeof fakeKv>, code: number): KvFetch {
    return async (url, init) => {
      const answer = await kv.fetch(url, init)
      return init?.method === 'PUT' ? reply(code) : answer
    }
  }
  /** Answers `code` without applying the write. */
  function failWith(kv: ReturnType<typeof fakeKv>, code: number, errors?: string[]): KvFetch {
    return async (url, init) => (init?.method === 'PUT' ? reply(code, errors) : kv.fetch(url, init))
  }

  for (const code of [500, 502, 503, 504]) {
    it(`ensureFields: a write that commits and then answers ${code} is confirmed by the read-back, not written twice`, async () => {
      const kv = fakeKv()
      const result = await ensureFields(apiFor(commitThen(kv, code)), 'umami/deploy', {A: '1'})
      expect(result).toEqual({ok: true, outcomes: {A: 'created'}})
      expect(kv.writes).toHaveLength(1)
    })
  }

  it('ensureFields: a 502 that did not commit is tried again, and a store that keeps failing is unknown-outcome', async () => {
    const kv = fakeKv()
    expect(await ensureFields(apiFor(failWith(kv, 502)), 'umami/deploy', {A: '1'})).toEqual({
      ok: false,
      reason: 'unknown-outcome',
    })
    expect(kv.get('umami/deploy')).toBeUndefined()
  })

  it('ensureFields: 403 stays denied, and a 4xx that is not a check-and-set mismatch stays a confirmed rejection', async () => {
    const kv = fakeKv()
    expect(await ensureFields(apiFor(failWith(kv, 403)), 'umami/deploy', {A: '1'})).toEqual({
      ok: false,
      reason: 'denied',
    })
    expect(
      await ensureFields(apiFor(failWith(kv, 400, ['error parsing check-and-set parameter'])), 'umami/deploy', {
        A: '1',
      }),
    ).toEqual({
      ok: false,
      reason: 'unexpected',
    })
    expect(await ensureFields(apiFor(failWith(kv, 404, [])), 'umami/deploy', {A: '1'})).toEqual({
      ok: false,
      reason: 'unexpected',
    })
    expect(kv.writes).toEqual([])
  })

  it('setSecretField: a write that commits and then answers 502 is confirmed by the read-back, never "not written"', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
    const result = await setSecretField(apiFor(commitThen(kv, 502)), 'cliproxy/deploy', 'A', '2')
    expect(result).toEqual({ok: true, created: false, confirmedByReadBack: true})
    expect(kv.writes).toHaveLength(1)
  })

  it('setSecretField: a 502 that did not commit is sent once more with the original version, then unknown-outcome', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
    const result = await setSecretField(apiFor(failWith(kv, 502)), 'cliproxy/deploy', 'A', '2')
    expect(result).toEqual({ok: false, reason: 'unknown-outcome'})
    expect(kv.get('cliproxy/deploy')?.data).toEqual({A: '1'})
  })

  it('setSecretField: a non-CAS 4xx stays a confirmed rejection', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
    expect(await setSecretField(apiFor(failWith(kv, 400, ['no'])), 'cliproxy/deploy', 'A', '2')).toEqual({
      ok: false,
      reason: 'unexpected',
    })
  })

  it('unsetSecretFields: a write that commits and then answers 502 is confirmed by the read-back', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1', KEEP: 'k'}}})
    const result = await unsetSecretFields(apiFor(commitThen(kv, 502)), 'cliproxy/deploy', ['A'])
    expect(result).toMatchObject({ok: true, confirmedByReadBack: true})
    expect(kv.get('cliproxy/deploy')?.data).toEqual({KEEP: 'k'})
    expect(kv.writes).toHaveLength(1)
  })

  it('unsetSecretFields: a 502 that did not commit is unknown-outcome, never "not written"', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1', KEEP: 'k'}}})
    expect(await unsetSecretFields(apiFor(failWith(kv, 502)), 'cliproxy/deploy', ['A'])).toEqual({
      ok: false,
      reason: 'unknown-outcome',
    })
  })
})

describe('setSecretField', () => {
  it('replaces one field with a version check and keeps the record’s other fields', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {CLIPROXY_API_KEY: 'old', CLIPROXY_SSH_KEY: 'keep', COUNT: 2}}})
    const result = await setSecretField(apiFor(kv.fetch), 'cliproxy/deploy', 'CLIPROXY_API_KEY', 'new')
    expect(result).toEqual({ok: true, created: false, confirmedByReadBack: false})
    expect(kv.writes).toEqual([
      {path: 'cliproxy/deploy', cas: 1, fields: ['CLIPROXY_API_KEY', 'CLIPROXY_SSH_KEY', 'COUNT']},
    ])
    expect(kv.get('cliproxy/deploy')?.data).toEqual({CLIPROXY_API_KEY: 'new', CLIPROXY_SSH_KEY: 'keep', COUNT: 2})
  })

  it('creates the record when it is not there, with cas 0', async () => {
    const kv = fakeKv()
    expect(await setSecretField(apiFor(kv.fetch), 'cliproxy/deploy', 'CLIPROXY_API_KEY', 'v')).toEqual({
      ok: true,
      created: true,
      confirmedByReadBack: false,
    })
    expect(kv.writes).toEqual([{path: 'cliproxy/deploy', cas: 0, fields: ['CLIPROXY_API_KEY']}])
  })

  it('is `conflict` when the record moved, and does not retry over the other writer', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
    kv.state.beforeWrite = path => kv.put(path, {B: 'theirs'})
    expect(await setSecretField(apiFor(kv.fetch), 'cliproxy/deploy', 'A', '2')).toEqual({
      ok: false,
      reason: 'conflict',
      record: 'cliproxy/deploy',
      field: 'A',
    })
    expect(kv.get('cliproxy/deploy')?.data).toEqual({A: '1', B: 'theirs'})
  })

  it('confirms a write whose answer was lost by reading it back, and does not write twice', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
    kv.state.loseResponses = 1
    expect(await setSecretField(apiFor(kv.fetch), 'cliproxy/deploy', 'A', '2')).toEqual({
      ok: true,
      created: false,
      confirmedByReadBack: true,
    })
    expect(kv.writes).toHaveLength(1)
  })

  it('tries once more from a fresh read when the request never arrived', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
    kv.state.loseRequests = 1
    expect(await setSecretField(apiFor(kv.fetch), 'cliproxy/deploy', 'A', '2')).toEqual({
      ok: true,
      created: false,
      confirmedByReadBack: false,
    })
    expect(kv.writes).toEqual([{path: 'cliproxy/deploy', cas: 1, fields: ['A']}])
  })

  describe('another writer moves the record before the read-back', () => {
    // After a lost answer the retry uses the version the operator's value was entered against, never a newer one: the
    // store then refuses it, which is a conflict that names the record and the field, and never a rebase.
    it('request lost, record advanced by someone else: the retry is refused and the other writer’s fields stay', async () => {
      const kv = fakeKv({records: {'cliproxy/deploy': {A: '1', KEEP: 'k'}}})
      kv.state.loseRequests = 1
      const moving = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        try {
          return await kv.fetch(url, init)
        } catch (error) {
          kv.put('cliproxy/deploy', {A: '1', KEEP: 'k', THEIRS: 't'})
          throw error
        }
      }
      expect(await setSecretField(apiFor(moving), 'cliproxy/deploy', 'A', '2')).toEqual({
        ok: false,
        reason: 'conflict',
        record: 'cliproxy/deploy',
        field: 'A',
      })
      // The retry was sent with the ORIGINAL version (1), the store refused it, and nothing was overwritten.
      expect(kv.writes.map(write => write.cas)).toEqual([1])
      expect(kv.get('cliproxy/deploy')?.data).toEqual({A: '1', KEEP: 'k', THEIRS: 't'})
    })

    it('answer lost, write landed, then overwritten by someone else: conflict, never a second write over theirs', async () => {
      const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
      kv.state.loseResponses = 1
      const moving = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        try {
          return await kv.fetch(url, init)
        } catch (error) {
          kv.put('cliproxy/deploy', {A: 'theirs'})
          throw error
        }
      }
      expect(await setSecretField(apiFor(moving), 'cliproxy/deploy', 'A', '2')).toEqual({
        ok: false,
        reason: 'conflict',
        record: 'cliproxy/deploy',
        field: 'A',
      })
      expect(kv.get('cliproxy/deploy')?.data).toEqual({A: 'theirs'})
      expect(kv.writes.map(write => write.cas)).toEqual([1, 1])
    })

    it('another writer set the very value asked for: success, confirmed by the read-back, one write at most', async () => {
      const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
      kv.state.loseRequests = 1
      const moving = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        try {
          return await kv.fetch(url, init)
        } catch (error) {
          kv.put('cliproxy/deploy', {A: '2'})
          throw error
        }
      }
      expect(await setSecretField(apiFor(moving), 'cliproxy/deploy', 'A', '2')).toEqual({
        ok: true,
        created: false,
        confirmedByReadBack: true,
      })
      expect(kv.writes).toHaveLength(0)
    })

    it('a conflict message carries no value', async () => {
      const kv = fakeKv({records: {'cliproxy/deploy': {A: 'secret-old'}}})
      kv.state.loseRequests = 1
      const moving = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        try {
          return await kv.fetch(url, init)
        } catch (error) {
          kv.put('cliproxy/deploy', {A: 'secret-theirs'})
          throw error
        }
      }
      const result = await setSecretField(apiFor(moving), 'cliproxy/deploy', 'A', 'secret-new')
      expect(JSON.stringify(result)).not.toContain('secret-')
    })
  })

  // A write made against a version read earlier (a rotation's preflight): `expectVersion` is that version, 0 for "absent".
  // Anything that wrote in between is a conflict, and nothing is sent over it.
  describe('against a version read earlier (expectVersion)', () => {
    const PATH = 'umami/deploy'

    it('writes with cas = that version when the record is still at it, keeping the other fields', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1', KEEP: 'k'}}})
      expect(await setSecretField(apiFor(kv.fetch), PATH, 'A', '2', {expectVersion: 1})).toEqual({
        ok: true,
        created: false,
        confirmedByReadBack: false,
      })
      expect(kv.writes).toEqual([{path: PATH, cas: 1, fields: ['A', 'KEEP']}])
    })

    it('is a conflict, with no write at all, when the record is already past that version', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1'}}})
      kv.put(PATH, {A: 'theirs'})
      expect(await setSecretField(apiFor(kv.fetch), PATH, 'A', '2', {expectVersion: 1})).toEqual({
        ok: false,
        reason: 'conflict',
        record: PATH,
        field: 'A',
      })
      expect(kv.writes).toEqual([])
      expect(kv.get(PATH)?.data).toEqual({A: 'theirs'})
    })

    it('expectVersion 0 means absent: it creates with cas 0, and is a conflict when the record has appeared', async () => {
      const absent = fakeKv()
      expect(await setSecretField(apiFor(absent.fetch), PATH, 'A', '2', {expectVersion: 0})).toEqual({
        ok: true,
        created: true,
        confirmedByReadBack: false,
      })
      expect(absent.writes).toEqual([{path: PATH, cas: 0, fields: ['A']}])

      const appeared = fakeKv({records: {[PATH]: {B: 'theirs'}}})
      expect(await setSecretField(apiFor(appeared.fetch), PATH, 'A', '2', {expectVersion: 0})).toMatchObject({
        ok: false,
        reason: 'conflict',
      })
      expect(appeared.writes).toEqual([])
      expect(appeared.get(PATH)?.data).toEqual({B: 'theirs'})
    })

    it('is a conflict when the record was deleted after the version was read', async () => {
      const kv = fakeKv()
      expect(await setSecretField(apiFor(kv.fetch), PATH, 'A', '2', {expectVersion: 3})).toMatchObject({
        ok: false,
        reason: 'conflict',
      })
      expect(kv.writes).toEqual([])
    })

    it('a lost answer is confirmed only by our value at the version our write makes', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1'}}})
      kv.state.loseResponses = 1
      expect(await setSecretField(apiFor(kv.fetch), PATH, 'A', '2', {expectVersion: 1})).toEqual({
        ok: true,
        created: false,
        confirmedByReadBack: true,
      })
      expect(kv.writes).toHaveLength(1)
    })

    it('the value turning up at a later version is not ours: the retry is sent with the old cas and refused', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1'}}})
      kv.state.loseRequests = 1
      const moving = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        try {
          return await kv.fetch(url, init)
        } catch (error) {
          // Two other writes: the second leaves the very value asked for, but two versions on.
          kv.put(PATH, {A: 'other'})
          kv.put(PATH, {A: '2'})
          throw error
        }
      }
      expect(await setSecretField(apiFor(moving), PATH, 'A', '2', {expectVersion: 1})).toMatchObject({
        ok: false,
        reason: 'conflict',
      })
      expect(kv.writes.map(write => write.cas)).toEqual([1])
      expect(kv.get(PATH)?.version).toBe(3)
    })

    it('a conflict result carries no value', async () => {
      const kv = fakeKv({records: {[PATH]: {A: 'secret-old'}}})
      kv.put(PATH, {A: 'secret-theirs'})
      const result = await setSecretField(apiFor(kv.fetch), PATH, 'A', 'secret-new', {expectVersion: 1})
      expect(JSON.stringify(result)).not.toContain('secret-')
    })
  })

  it('says the outcome is unknown when the answer was lost and the read-back fails', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {A: '1'}}})
    kv.state.loseResponses = 1
    let calls = 0
    const flaky = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
      calls += 1
      if (calls > 2) throw new Error('connection refused')
      return kv.fetch(url, init)
    }
    expect(await setSecretField(apiFor(flaky), 'cliproxy/deploy', 'A', '2')).toEqual({
      ok: false,
      reason: 'unknown-outcome',
    })
  })
})

describe('unsetSecretFields', () => {
  const PATH = 'gateway/deploy'
  const apiForKv = (kv: ReturnType<typeof fakeKv>) => apiFor(kv.fetch)
  const RECORD = {
    A: 'one',
    B: 'two',
    KEEP: '-----BEGIN KEY-----\nline\n-----END KEY-----\n',
    COUNT: 7,
    NESTED: {x: [1, 2]},
  }

  it('removes only the named fields and writes the rest back with the version it read, byte for byte', async () => {
    const kv = fakeKv({records: {[PATH]: {...RECORD}}})
    const result = await unsetSecretFields(apiForKv(kv), PATH, ['A', 'B'])
    expect(result).toEqual({
      ok: true,
      outcomes: {A: 'removed', B: 'removed'},
      emptied: false,
      confirmedByReadBack: false,
    })
    expect(kv.get(PATH)?.data).toEqual({KEEP: RECORD.KEEP, COUNT: 7, NESTED: {x: [1, 2]}})
    expect(kv.writes).toEqual([{path: PATH, cas: 1, fields: ['KEEP', 'COUNT', 'NESTED']}])
  })

  it('reads the record once for any number of names', async () => {
    const kv = fakeKv({records: {[PATH]: {...RECORD}}})
    await unsetSecretFields(apiForKv(kv), PATH, ['A', 'B'])
    expect(kv.reads.filter(path => path === PATH)).toHaveLength(1)
  })

  it('a field that is already absent is reported as absent, and a record with none of them is not written', async () => {
    const kv = fakeKv({records: {[PATH]: {...RECORD}}})
    expect(await unsetSecretFields(apiForKv(kv), PATH, ['NOPE', 'ALSO_NOPE'])).toEqual({
      ok: true,
      outcomes: {NOPE: 'absent', ALSO_NOPE: 'absent'},
      emptied: false,
      confirmedByReadBack: false,
    })
    expect(kv.writes).toEqual([])
    expect(kv.get(PATH)?.version).toBe(1)
  })

  it('a mix: the present one is removed, the absent one is reported', async () => {
    const kv = fakeKv({records: {[PATH]: {...RECORD}}})
    const result = await unsetSecretFields(apiForKv(kv), PATH, ['A', 'NOPE'])
    expect(result).toMatchObject({ok: true, outcomes: {A: 'removed', NOPE: 'absent'}})
    expect(Object.keys(kv.get(PATH)?.data ?? {})).not.toContain('A')
  })

  it('a record that is not there is every name absent, and nothing is written (the record is not created)', async () => {
    const kv = fakeKv()
    expect(await unsetSecretFields(apiForKv(kv), PATH, ['A'])).toMatchObject({ok: true, outcomes: {A: 'absent'}})
    expect(kv.writes).toEqual([])
    expect(kv.get(PATH)).toBeUndefined()
  })

  it('removing the last fields keeps the record, with an empty data map (the operator policy cannot delete)', async () => {
    const kv = fakeKv({records: {[PATH]: {A: '1', B: '2'}}})
    const result = await unsetSecretFields(apiForKv(kv), PATH, ['A', 'B'])
    expect(result).toMatchObject({ok: true, emptied: true})
    expect(kv.get(PATH)).toEqual({version: 2, data: {}})
    // The empty record reads back as a record, so a later `set` is a version-checked update and not a create.
    expect(await readSecretRecord(apiForKv(kv), PATH)).toEqual({ok: true, fields: {}, version: 2})
  })

  it('is a conflict naming the record and the fields when the record moved, and overwrites nothing', async () => {
    const kv = fakeKv({records: {[PATH]: {A: '1', KEEP: 'k'}}})
    kv.state.beforeWrite = path => kv.put(path, {A: '1', KEEP: 'k', THEIRS: 't'})
    const result = await unsetSecretFields(apiForKv(kv), PATH, ['A'])
    expect(result).toEqual({ok: false, reason: 'conflict', record: PATH, fields: ['A']})
    expect(kv.get(PATH)?.data).toEqual({A: '1', KEEP: 'k', THEIRS: 't'})
  })

  describe('a lost reply', () => {
    it('answer lost, write landed: the read-back confirms the fields are gone, and nothing is written twice', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1', KEEP: 'k'}}})
      kv.state.loseResponses = 1
      const result = await unsetSecretFields(apiForKv(kv), PATH, ['A'])
      expect(result).toEqual({ok: true, outcomes: {A: 'removed'}, emptied: false, confirmedByReadBack: true})
      expect(kv.writes).toHaveLength(1)
      expect(kv.get(PATH)?.data).toEqual({KEEP: 'k'})
    })

    it('request lost: the same write is sent once more with the ORIGINAL version', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1', KEEP: 'k'}}})
      kv.state.loseRequests = 1
      const result = await unsetSecretFields(apiForKv(kv), PATH, ['A'])
      expect(result).toMatchObject({ok: true, confirmedByReadBack: false})
      expect(kv.writes).toEqual([{path: PATH, cas: 1, fields: ['KEEP']}])
    })

    it('request lost and another writer moved the record: the retry is refused, a conflict, never a rebase', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1', KEEP: 'k'}}})
      kv.state.loseRequests = 1
      const moving = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        try {
          return await kv.fetch(url, init)
        } catch (error) {
          kv.put(PATH, {A: '1', KEEP: 'k', THEIRS: 't'})
          throw error
        }
      }
      const result = await unsetSecretFields(apiFor(moving), PATH, ['A'])
      expect(result).toEqual({ok: false, reason: 'conflict', record: PATH, fields: ['A']})
      expect(kv.writes.map(write => write.cas)).toEqual([1])
      expect(kv.get(PATH)?.data).toEqual({A: '1', KEEP: 'k', THEIRS: 't'})
    })

    it('answer lost, then another writer put a field back: conflict, not a second write over theirs', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1', KEEP: 'k'}}})
      kv.state.loseResponses = 1
      const moving = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        try {
          return await kv.fetch(url, init)
        } catch (error) {
          kv.put(PATH, {A: 'theirs', KEEP: 'k'})
          throw error
        }
      }
      const result = await unsetSecretFields(apiFor(moving), PATH, ['A'])
      expect(result).toEqual({ok: false, reason: 'conflict', record: PATH, fields: ['A']})
      expect(kv.get(PATH)?.data).toEqual({A: 'theirs', KEEP: 'k'})
    })

    it('answer lost and the read-back fails too: the outcome is unknown', async () => {
      const kv = fakeKv({records: {[PATH]: {A: '1'}}})
      kv.state.loseResponses = 1
      let calls = 0
      const flaky = async (url: Parameters<typeof kv.fetch>[0], init?: Parameters<typeof kv.fetch>[1]) => {
        calls += 1
        if (calls > 2) throw new Error('connection refused')
        return kv.fetch(url, init)
      }
      expect(await unsetSecretFields(apiFor(flaky), PATH, ['A'])).toEqual({ok: false, reason: 'unknown-outcome'})
    })
  })

  it('a refusal and a denied record are reported as such, and a result never carries a value', async () => {
    const denied = fakeKv({records: {[PATH]: {A: 'secret-value-zzzz'}}, denied: [PATH]})
    const result = await unsetSecretFields(apiForKv(denied), PATH, ['A'])
    expect(result).toEqual({ok: false, reason: 'denied'})
    const ok = fakeKv({records: {[PATH]: {A: 'secret-value-zzzz', B: 'other-secret-yyyy'}}})
    expect(JSON.stringify(await unsetSecretFields(apiForKv(ok), PATH, ['A']))).not.toContain('secret-')
  })

  it('refuses an invalid path before any request', async () => {
    const kv = fakeKv()
    expect(await unsetSecretFields(apiForKv(kv), '../x', ['A'])).toEqual({ok: false, reason: 'invalid-path'})
    expect(kv.reads).toEqual([])
  })
})
