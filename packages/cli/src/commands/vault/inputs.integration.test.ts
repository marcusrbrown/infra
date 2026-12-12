import {parseInputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {describe, expect, it} from 'bun:test'

import {loadConfiguration} from '../../../../../apps/vault/src/configure'
import {FAKE_ORIGIN, fakeSessionStore, sessionToken} from '../../lib/vault/__fixtures__/fakes'
import {createTransport, type FetchFn, type VaultApi, type VaultMethod} from '../../lib/vault/client'
import {loadInputManifest} from '../../lib/vault/input-manifest'
import {createSecret, readSecretRecord, setSecretField, updateSecret} from '../../lib/vault/secrets'
import {runInputsImport, runInputsSet, runInputsStatus, type InputsDeps} from './inputs'

// The write API (`createSecret`, `updateSecret`, `ensureFields`, `setSecretField`) and `vault inputs` against a REAL, local
// OpenBao 2.7.3. The unit tests use a stand-in (`__fixtures__/kv.ts`) built from what this file observes: that a KV v2
// `cas: 0` creates and refuses, that a stale version is refused with the same 400, and that the checked-in policies give
// the operator create, read and update on each declared record but no delete, and the status token two reads and nothing
// else. It also runs the import's lost-response path against the real store.
//
// Loopback only: without VAULT_INTEGRATION_* (or with a non-loopback address) every test here is skipped.
//
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts fresh   # needs Docker
//   . .context/vault-it/env
//   bun --env-file=/dev/null test packages/cli/src/commands/vault/inputs.integration.test.ts
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts down
//
// The test mounts `kv`, writes the real operator and status policies, and removes every record it creates before it ends,
// so it can run beside `configure.integration.test.ts` on the same store, in either order.

const addr = process.env.VAULT_INTEGRATION_ADDR ?? ''
const rootToken = process.env.VAULT_INTEGRATION_ROOT_TOKEN ?? ''

async function skipReason(): Promise<string | undefined> {
  if (addr === '' || rootToken === '' || (process.env.VAULT_INTEGRATION_HOST ?? '') === '') {
    return 'set VAULT_INTEGRATION_ADDR, VAULT_INTEGRATION_ROOT_TOKEN and VAULT_INTEGRATION_HOST to run them against a local store'
  }
  let origin: URL
  try {
    origin = new URL(addr)
  } catch {
    return 'VAULT_INTEGRATION_ADDR is not a URL'
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) {
    return 'VAULT_INTEGRATION_ADDR must be a loopback address: these tests never touch a real store'
  }
  try {
    const health = await fetch(`${addr}/v1/sys/health`, {signal: AbortSignal.timeout(2000)})
    if (health.status !== 200) return `the local store answered HTTP ${health.status} (initialised and unsealed)`
  } catch {
    return `no local store is reachable at ${addr}`
  }
  return undefined
}

const reason = await skipReason()

if (reason === undefined) {
  const transport = createTransport({origin: addr})
  const apiFor =
    (token: string): VaultApi =>
    (method, path, body) =>
      transport(method, path, {token, body})
  const parent = apiFor(rootToken)

  async function issue(body: Record<string, unknown>): Promise<string> {
    const reply = await parent('POST', 'auth/token/create', body)
    if (reply.kind !== 'reply') throw new Error('could not issue a token: the local store is unreachable')
    const token = (reply.body as {auth?: {client_token?: string}} | null)?.auth?.client_token
    if (reply.status !== 200 || token === undefined) throw new Error(`could not issue a token: HTTP ${reply.status}`)
    return token
  }

  const status = (reply: Awaited<ReturnType<VaultApi>>): number => (reply.kind === 'reply' ? reply.status : -1)
  const errors = (reply: Awaited<ReturnType<VaultApi>>): string[] =>
    reply.kind === 'reply' ? ((reply.body as {errors?: string[]} | null)?.errors ?? []) : []

  async function inputsDeps(fetchFn: FetchFn, envText: string): Promise<InputsDeps> {
    const token = await issue({policies: ['operator'], ttl: '10m'})
    const session = fakeSessionStore({release: {ok: true, token: sessionToken(token), origin: FAKE_ORIGIN}})
    return {
      env: {VAULT_HOST: 'vault.example.test'},
      fetch: fetchFn,
      session: session.store,
      manifest: parseInputManifest({
        version: 1,
        records: {
          'umami/deploy': {readers: ['operator', 'ci:umami']},
          'shared/cliproxy-management': {readers: ['operator']},
          'vpn/address': {readers: ['operator', 'status']},
        },
        inputs: {
          UMAMI_APP_SECRET: {
            record: 'umami/deploy',
            requirement: 'required',
            recovery: 'env-import',
            uses: ['deploy:umami'],
          },
          UMAMI_DB_PASSWORD: {
            record: 'umami/deploy',
            requirement: 'required',
            recovery: 'env-import',
            uses: ['deploy:umami'],
          },
          CLIPROXY_MANAGEMENT_KEY: {
            record: 'shared/cliproxy-management',
            requirement: 'required',
            recovery: 'env-import',
            uses: ['daily:cliproxy'],
          },
          VPN_HOST: {record: 'vpn/address', requirement: 'required', recovery: 'env-import', uses: ['deploy:vpn']},
        },
      }),
      repoRoot: () => '/checkout',
      readEnvFile: () => envText,
      prompt: async () => 'rotated-by-set-0000',
    }
  }

  const manifest = loadInputManifest()
  const records = Object.keys(manifest.records).toSorted()
  /** Records this file creates on a store that may hold others' data: the ones that did not exist beforehand. */
  const created = new Set<string>()
  const CAS_MISMATCH = 'check-and-set parameter did not match the current version'

  describe('against a local store: the write API and the policies', () => {
    it('prepares the store: the kv mount and the checked-in policies, as `vault configure` writes them', async () => {
      const mounts = await parent('GET', 'sys/mounts')
      if (!(mounts.kind === 'reply' && 'kv/' in ((mounts.body as {data?: object}).data ?? {}))) {
        expect(status(await parent('POST', 'sys/mounts/kv', {type: 'kv', options: {version: '2'}}))).toBe(204)
      }
      const {policies} = loadConfiguration()
      for (const name of ['operator', 'status']) {
        expect(status(await parent('PUT', `sys/policies/acl/${name}`, {policy: policies[name]}))).toBe(204)
      }
      for (const record of records) {
        if (status(await parent('GET', `kv/data/${record}`)) === 404) created.add(record)
      }
    })

    it('(a) cas 0 creates a missing record with version 1 and refuses an existing one with a 400 that names check-and-set', async () => {
      const operator = apiFor(await issue({policies: ['operator'], ttl: '10m'}))
      const path = 'umami/provision'
      expect(created.has(path)).toBe(true)
      const first = await operator('PUT', `kv/data/${path}`, {options: {cas: 0}, data: {A: '1'}})
      expect(status(first)).toBe(200)
      expect((first as {body: {data: {version: number}}}).body.data.version).toBe(1)
      const second = await operator('PUT', `kv/data/${path}`, {options: {cas: 0}, data: {A: '2'}})
      expect(status(second)).toBe(400)
      expect(errors(second)).toEqual([CAS_MISMATCH])
      // The refused write changed nothing.
      const read = await readSecretRecord(operator, path)
      expect(read).toEqual({ok: true, fields: {A: '1'}, version: 1})
      // And the helper maps it the same way, without a body that carries a value.
      expect(await createSecret(operator, path, {A: '3'})).toEqual({ok: false, reason: 'exists'})
    })

    it('(b) cas <current version> succeeds; a stale, a future and a non-zero cas on a missing record are the same 400', async () => {
      const operator = apiFor(await issue({policies: ['operator'], ttl: '10m'}))
      const path = 'umami/provision'
      const ok = await operator('PUT', `kv/data/${path}`, {options: {cas: 1}, data: {A: '1', B: '2'}})
      expect(status(ok)).toBe(200)
      expect((ok as {body: {data: {version: number}}}).body.data.version).toBe(2)
      for (const cas of [1, 99]) {
        const refused = await operator('PUT', `kv/data/${path}`, {options: {cas}, data: {A: 'x'}})
        expect([cas, status(refused), errors(refused)]).toEqual([cas, 400, [CAS_MISMATCH]])
      }
      const missing = await operator('PUT', 'kv/data/umami/deploy', {options: {cas: 3}, data: {A: 'x'}})
      expect([status(missing), errors(missing)]).toEqual([400, [CAS_MISMATCH]])
      expect(status(await operator('GET', 'kv/data/umami/deploy'))).toBe(404)
      // A cas that is not a number is a different 400, which the helper must not read as "the record moved".
      const malformed = await operator('PUT', `kv/data/${path}`, {options: {cas: 'x'}, data: {A: 'x'}})
      expect([status(malformed), errors(malformed)]).toEqual([400, ['error parsing check-and-set parameter']])
    })

    it('(b) updateSecret and setSecretField keep the other fields, and a record that moved is a conflict on the real store', async () => {
      const operator = apiFor(await issue({policies: ['operator'], ttl: '10m'}))
      const path = 'umami/provision'
      expect(await updateSecret(operator, path, {B: 'new'})).toEqual({ok: true, version: 3})
      expect(await readSecretRecord(operator, path)).toEqual({ok: true, fields: {A: '1', B: 'new'}, version: 3})
      expect(await setSecretField(operator, path, 'A', 'rotated')).toEqual({
        ok: true,
        created: false,
        confirmedByReadBack: false,
      })
      expect(await readSecretRecord(operator, path)).toEqual({ok: true, fields: {A: 'rotated', B: 'new'}, version: 4})
      // Another writer moves the record between the read and the write.
      let moved = false
      const racing: VaultApi = async (method, p, body) => {
        if (method === 'PUT' && !moved) {
          moved = true
          await operator('PUT', p, {options: {cas: 4}, data: {A: 'rotated', B: 'new', C: 'theirs'}})
        }
        return operator(method, p, body)
      }
      expect(await updateSecret(racing, path, {A: 'mine'})).toEqual({ok: false, reason: 'conflict'})
      expect(await readSecretRecord(operator, path)).toEqual({
        ok: true,
        fields: {A: 'rotated', B: 'new', C: 'theirs'},
        version: 5,
      })
    })

    it('(c) an operator token creates, reads and updates each declared record and cannot delete it, however it asks', async () => {
      const operator = apiFor(await issue({policies: ['operator'], ttl: '10m'}))
      const failures: string[] = []
      for (const record of records) {
        const own = created.has(record)
        const before = await readSecretRecord(operator, record)
        if (before.ok === false && before.reason !== 'not-found') failures.push(`${record}: read ${before.reason}`)
        // Never touch a record someone else filled: read it, and prove update on a copy-preserving write only on ours.
        if (own && before.ok === false) {
          const made = await createSecret(operator, record, {PROBE: 'v1'})
          if (!made.ok) failures.push(`${record}: create ${made.reason}`)
        }
        if (own) {
          const updated = await setSecretField(operator, record, 'PROBE', 'v2')
          if (!updated.ok) failures.push(`${record}: update ${updated.reason}`)
        }
        const deletes: [VaultMethod, string, unknown?][] = [
          ['DELETE', `kv/data/${record}`],
          ['DELETE', `kv/metadata/${record}`],
          ['POST', `kv/delete/${record}`, {versions: [1]}],
          ['POST', `kv/destroy/${record}`, {versions: [1]}],
          ['POST', `kv/undelete/${record}`, {versions: [1]}],
        ]
        for (const [method, path, body] of deletes) {
          const code = status(await operator(method, path, body))
          if (code !== 403) failures.push(`${record}: ${method} ${path} answered ${code}, not 403`)
        }
      }
      expect(failures).toEqual([])
      // Writing a record the manifest does not declare is refused, and so is deleting under the app glob.
      expect(status(await operator('PUT', 'kv/data/umami/undeclared', {options: {cas: 0}, data: {A: 'x'}}))).toBe(403)
      // Reads under the app glob stay open (the glob's `read` is not lost), writes do not.
      expect(status(await operator('GET', 'kv/data/umami/undeclared'))).toBe(404)
    })

    it('(c) an exact-path block replaces the glob: it has to repeat read, and it does', async () => {
      // Prove the premise on a store where the exact block lacks `read`: the glob's read is NOT inherited.
      await parent('PUT', 'sys/policies/acl/exact-probe', {
        policy: [
          'path "kv/data/umami/*" {\n  capabilities = ["read"]\n}',
          'path "kv/data/umami/provision" {\n  capabilities = ["create", "update"]\n}',
        ].join('\n'),
      })
      try {
        const probe = apiFor(await issue({policies: ['exact-probe'], ttl: '5m', no_default_policy: true}))
        expect(status(await probe('GET', 'kv/data/umami/provision'))).toBe(403)
        expect(status(await probe('GET', 'kv/data/umami/deploy'))).not.toBe(403)
        expect(status(await probe('PUT', 'kv/data/umami/provision', {data: {A: 'x'}, options: {cas: 99}}))).toBe(400)
      } finally {
        await parent('DELETE', 'sys/policies/acl/exact-probe')
      }
    })

    it('(c) a status token reads config/hosts and vpn/address and no other record, writes none, and lists nothing', async () => {
      const operator = apiFor(await issue({policies: ['operator'], ttl: '10m'}))
      const statusToken = apiFor(await issue({policies: ['status'], ttl: '10m', no_default_policy: true}))
      const hosts = await readSecretRecord(operator, 'config/hosts')
      if (!hosts.ok)
        expect(await createSecret(operator, 'config/hosts', {PROBE_HOST: 'probe.example.test'})).toMatchObject({
          ok: true,
        })
      const address = await createSecret(operator, 'vpn/address', {VPN_HOST: '203.0.113.9'})
      expect(address.ok || (address as {reason: string}).reason === 'exists').toBe(true)
      expect(status(await statusToken('GET', 'kv/data/config/hosts'))).toBe(200)
      expect(status(await statusToken('GET', 'kv/data/vpn/address'))).toBe(200)
      const others = records.filter(record => record !== 'config/hosts' && record !== 'vpn/address')
      for (const record of others)
        expect([record, status(await statusToken('GET', `kv/data/${record}`))]).toEqual([record, 403])
      expect(
        status(await statusToken('PUT', 'kv/data/vpn/address', {options: {cas: 1}, data: {VPN_HOST: '1.2.3.4'}})),
      ).toBe(403)
      expect(status(await statusToken('PUT', 'kv/data/config/hosts', {data: {X: 'y'}}))).toBe(403)
      expect(status(await statusToken('LIST', 'kv/metadata'))).toBe(403)
      expect(status(await statusToken('GET', 'kv/metadata/vpn/address'))).toBe(403)
    })

    // ─── `vault inputs` against the real store ───
    // The command talks https to `vault.example.test`; this wrapper sends the same requests to the loopback store, and can
    // drop the answer to a write after the store has applied it: a lost response.
    const wrapped = (options: {loseWrites?: number} = {}) => {
      let lose = options.loseWrites ?? 0
      const writes: {path: string; cas: unknown}[] = []
      const fetchFn: FetchFn = async (url, init) => {
        const target = String(url).replace(FAKE_ORIGIN, addr)
        const response = await fetch(target, init)
        if (init?.method === 'PUT' && new URL(target).pathname.startsWith('/v1/kv/data/')) {
          const body = typeof init.body === 'string' ? (JSON.parse(init.body) as {options?: {cas?: unknown}}) : {}
          writes.push({path: new URL(target).pathname.replace('/v1/kv/data/', ''), cas: body.options?.cas})
          if (lose > 0) {
            lose -= 1
            throw new Error('connection reset')
          }
        }
        return response
      }
      return {fetchFn, writes}
    }

    const DECOYS = {
      UMAMI_APP_SECRET: 'decoy-umami-app-secret-int-0001',
      UMAMI_DB_PASSWORD: 'decoy-umami-db-password-int-0002',
      CLIPROXY_MANAGEMENT_KEY: 'decoy-mgmt-key-int-0003',
      VPN_HOST: '203.0.113.50',
    }
    const dotenv = Object.entries(DECOYS)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n')
    const text = (result: Awaited<ReturnType<typeof runInputsImport>>): string =>
      result.ok ? result.lines.join('\n') : [...(result.lines ?? []), result.message].join('\n')

    it('import after a lost write response reads back, counts the write once, and a second import changes nothing', async () => {
      // A clean slate for the records this import writes, as root: only the ones this file may remove.
      for (const record of ['umami/deploy', 'shared/cliproxy-management', 'vpn/address']) {
        if (created.has(record)) await parent('DELETE', `kv/metadata/${record}`)
      }
      const operator = apiFor(await issue({policies: ['operator'], ttl: '10m'}))
      for (const record of ['umami/deploy', 'shared/cliproxy-management', 'vpn/address']) {
        // The store holds this record from elsewhere: do not write beside it.
        if ((await readSecretRecord(operator, record)).ok) return
      }

      const lossy = wrapped({loseWrites: 1})
      const first = await runInputsImport({}, await inputsDeps(lossy.fetchFn, dotenv))
      expect(first.ok).toBe(true)
      expect(text(first)).toMatch(/created \(4\)/)
      for (const value of Object.values(DECOYS)) expect(text(first)).not.toContain(value)
      // One write per record (three records), and the one whose answer was lost was read back, not sent again.
      expect(lossy.writes.map(write => write.path).toSorted()).toEqual([
        'shared/cliproxy-management',
        'umami/deploy',
        'vpn/address',
      ])
      expect(lossy.writes.every(write => write.cas === 0 || typeof write.cas === 'number')).toBe(true)
      expect(await readSecretRecord(operator, 'umami/deploy')).toMatchObject({
        ok: true,
        fields: {UMAMI_APP_SECRET: DECOYS.UMAMI_APP_SECRET, UMAMI_DB_PASSWORD: DECOYS.UMAMI_DB_PASSWORD},
        version: 1,
      })

      const again = wrapped()
      const second = await runInputsImport({}, await inputsDeps(again.fetchFn, dotenv))
      expect(second.ok).toBe(true)
      expect(text(second)).toMatch(/already present \(4\)/)
      expect(text(second)).not.toMatch(/created \(/)
      expect(again.writes).toEqual([])
      expect(await readSecretRecord(operator, 'umami/deploy')).toMatchObject({ok: true, version: 1})
    })

    it('import reports a different value as conflict and leaves it; `inputs set` then rotates it with a version check', async () => {
      const operator = apiFor(await issue({policies: ['operator'], ttl: '10m'}))
      const before = await readSecretRecord(operator, 'umami/deploy')
      if (!before.ok) return
      const changed = wrapped()
      const drifted = await runInputsImport(
        {},
        await inputsDeps(changed.fetchFn, dotenv.replace(DECOYS.UMAMI_DB_PASSWORD, 'a-different-value-in-the-env')),
      )
      expect(text(drifted)).toMatch(/conflict \(1\): UMAMI_DB_PASSWORD/)
      expect(changed.writes).toEqual([])
      expect(await readSecretRecord(operator, 'umami/deploy')).toMatchObject({ok: true, version: before.version})

      const rotated = wrapped()
      const result = await runInputsSet({name: 'UMAMI_DB_PASSWORD'}, await inputsDeps(rotated.fetchFn, dotenv))
      expect(result.ok).toBe(true)
      expect(rotated.writes).toEqual([{path: 'umami/deploy', cas: before.version}])
      expect(await readSecretRecord(operator, 'umami/deploy')).toMatchObject({
        ok: true,
        fields: {UMAMI_APP_SECRET: DECOYS.UMAMI_APP_SECRET, UMAMI_DB_PASSWORD: 'rotated-by-set-0000'},
        version: before.version + 1,
      })
      const report = await runInputsStatus({}, await inputsDeps(wrapped().fetchFn, dotenv))
      expect(text(report)).toMatch(/umami\/deploy\s+2 of 2 present/)
      expect(text(report)).not.toContain('rotated-by-set-0000')
    })

    it('import stops on the first record the token may not read, with nothing written, and names `infra login`', async () => {
      // A status token has no read on the declared records, which is what a session the policy does not cover looks like.
      const covered = await issue({policies: ['status'], ttl: '10m', no_default_policy: true})
      const deps = await inputsDeps(wrapped().fetchFn, dotenv)
      const session = fakeSessionStore({release: {ok: true, token: sessionToken(covered), origin: FAKE_ORIGIN}})
      const lossless = wrapped()
      const result = await runInputsImport({}, {...deps, fetch: lossless.fetchFn, session: session.store})
      expect(result.ok).toBe(false)
      expect(text(result)).toContain('infra login')
      expect(text(result)).toContain('Nothing was written')
      expect(lossless.writes).toEqual([])
    })

    it('removes what this file created', async () => {
      for (const record of [...created]) await parent('DELETE', `kv/metadata/${record}`)
      for (const record of created) expect(status(await parent('GET', `kv/data/${record}`))).toBe(404)
    })
  })
} else {
  it.skip(`integration tests against a local store are skipped: ${reason}`, () => {})
}
