import type {FetchFn} from '../client'

/**
 * A KV v2 store that behaves the way OpenBao does for the calls the operator inputs make: versioned records, and a
 * write that carries `options.cas` is refused with a 400 unless the version matches (`cas: 0` means "must not exist").
 * Nothing here opens a socket. The write log keeps names and the cas value, never a field value.
 */

export interface FakeKvWrite {
  path: string
  cas: number | undefined
  /** The field names written, never their values. */
  fields: string[]
}

export interface FakeKvOptions {
  /** Records that exist already. */
  records?: Record<string, Record<string, unknown>>
  /** Record paths the token may not touch (403 on read and write). */
  denied?: readonly string[]
}

// The text and the statuses are what a real OpenBao 2.7.3 answered (`openbao/kv-cas.json`, held to by `kv.test.ts`).
const CAS_MISMATCH = 'check-and-set parameter did not match the current version'

export function fakeKv(options: FakeKvOptions = {}) {
  const records = new Map<string, {version: number; data: Record<string, unknown>}>()
  for (const [path, data] of Object.entries(options.records ?? {})) records.set(path, {version: 1, data: {...data}})
  const denied = new Set(options.denied ?? [])
  const writes: FakeKvWrite[] = []
  const reads: string[] = []
  const state = {
    /** `sys/seal-status`: `sealed`, `unreachable` (the connection fails), or `unsealed`. */
    seal: 'unsealed' as 'sealed' | 'unreachable' | 'unsealed',
    /** The next N writes are applied, then the connection drops before the answer: a lost response. */
    loseResponses: 0,
    /** The next N writes never arrive: the connection drops first. */
    loseRequests: 0,
    /** Runs after a record is read and before a write to it, to stand in for a second writer. */
    beforeWrite: undefined as ((path: string) => void) | undefined,
    /** Answers every record request with this status (a store that errors). */
    failWith: undefined as number | undefined,
  }

  const json = (status: number, body?: unknown): Response =>
    new Response(body === undefined ? null : JSON.stringify(body), {status})

  const fetch: FetchFn = async (url, init) => {
    const parsed = new URL(String(url))
    const path = parsed.pathname.replace(/^\/v1\//, '')
    const method = init?.method ?? 'GET'

    if (path === 'sys/seal-status') {
      if (state.seal === 'unreachable') throw new Error('connection refused')
      return json(200, {initialized: true, sealed: state.seal === 'sealed'})
    }
    if (path === 'sys/mounts') return json(403, {errors: ['1 error occurred:\n\t* permission denied\n\n']})
    if (path === 'auth/token/renew-self') return json(200, {auth: {lease_duration: 3600}})

    const record = /^kv\/data\/(.+)$/.exec(path)?.[1]
    if (record === undefined) return json(404, {errors: ['no route']})
    if (state.seal === 'unreachable') throw new Error('connection refused')
    if (state.seal === 'sealed') return json(503, {errors: ['Vault is sealed']})
    if (state.failWith !== undefined) return json(state.failWith, {errors: ['internal error']})
    if (denied.has(record)) return json(403, {errors: ['1 error occurred:\n\t* permission denied\n\n']})

    if (method === 'GET') {
      reads.push(record)
      const held = records.get(record)
      if (held === undefined) return json(404, {errors: []})
      return json(200, {
        data: {
          data: held.data,
          metadata: {
            created_time: '2026-12-12T00:00:00Z',
            custom_metadata: null,
            deletion_time: '',
            destroyed: false,
            version: held.version,
          },
        },
      })
    }

    // The operator policy has no delete: every way of deleting or destroying a version is a 403 (recorded in kv-cas.json).
    if (method === 'DELETE') return json(403, {errors: ['1 error occurred:\n\t* permission denied\n\n']})

    // A write.
    const body = JSON.parse(String(init?.body ?? '{}')) as {options?: {cas?: unknown}; data?: Record<string, unknown>}
    const cas = body.options?.cas
    if (cas !== undefined && typeof cas !== 'number')
      return json(400, {errors: ['error parsing check-and-set parameter']})
    if (state.loseRequests > 0) {
      state.loseRequests -= 1
      throw new Error('connection reset')
    }
    state.beforeWrite?.(record)
    writes.push({path: record, cas, fields: Object.keys(body.data ?? {})})
    const held = records.get(record)
    if (cas !== undefined && cas !== (held?.version ?? 0)) return json(400, {errors: [CAS_MISMATCH]})
    const version = (held?.version ?? 0) + 1
    records.set(record, {version, data: {...body.data}})
    if (state.loseResponses > 0) {
      state.loseResponses -= 1
      throw new Error('connection reset')
    }
    return json(200, {
      data: {
        created_time: '2026-12-12T00:00:00Z',
        custom_metadata: null,
        deletion_time: '',
        destroyed: false,
        version,
      },
    })
  }

  return {
    fetch,
    records,
    writes,
    reads,
    state,
    /** What a record holds now (fields and version), for assertions. */
    get: (path: string) => records.get(path),
    /** Another writer changes a record behind the command's back. */
    put: (path: string, data: Record<string, unknown>) => {
      const held = records.get(path)
      records.set(path, {version: (held?.version ?? 0) + 1, data: {...held?.data, ...data}})
    },
  }
}
