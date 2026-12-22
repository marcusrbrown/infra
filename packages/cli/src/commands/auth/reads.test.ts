import type {KeygenFn} from '../../lib/ssh-identity'
import type {SshRun} from '../vault/snapshot-token'
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'
import {createSessionStore} from '../../lib/auth/session-store'
import {certHostsOn, NO_CERT_HOSTS} from '../../lib/cert-hosts-fixture'
import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  fakeSessionStore,
  fakeStore,
  fakeTouchIdHelper,
  forbiddenFetch,
  refusal,
  type FakeSessionOptions,
  type RouteHandler,
} from '../../lib/vault/__fixtures__/fakes'
import {
  ACTIVE_LOG_START_TOLERANCE_DAYS,
  AUDIT_LOG_DIR,
  AUDIT_SEARCH_SCRIPT,
  MAX_ROTATION_GAP_DAYS,
  productionRemote,
  readablePaths,
  readsAction,
  runReads,
  type RemoteRunner,
} from './reads'

const ACCESSOR = 'AkP1xUnitTestAccessor0001'
const HASH = `hmac-sha256:${'a'.repeat(64)}`
const OTHER_HASH = `hmac-sha256:${'b'.repeat(64)}`
const CREATED = Date.parse('2026-11-10T09:00:00Z') / 1000

const OPERATOR_POLICY = `
path "kv/data/gateway/*" {
  capabilities = ["read"]
}
path "kv/data/vpn/*" {
  capabilities = ["read"]
}
path "ssh/sign/operator" {
  capabilities = ["update"]
}
path "identity/mfa/method/totp/*" {
  capabilities = ["read", "update"]
}
path "identity/mfa/method/totp/admin-generate" {
  capabilities = ["deny"]
}
path "ssh/sign/status" {
  capabilities = ["update"]
  denied_parameters = {
    "ttl" = []
  }
}
`

function line(hash: string, type: 'request' | 'response', time: string, operation: string, path: string): string {
  return JSON.stringify({time, type, auth: {accessor: hash}, request: {operation, path}})
}

interface RemoteOptions {
  files?: {name: string; first: string | null; lines?: string[]; error?: boolean}[]
  restored?: string
  done?: boolean
  exitCode?: number
}

function remoteOutput(options: RemoteOptions): string {
  const out = ['INFRA_AUDIT_BEGIN']
  for (const file of options.files ?? []) {
    out.push(`INFRA_AUDIT_FILE ${file.name}`)
    if (file.first !== null) out.push(`INFRA_AUDIT_FIRST ${file.first}`)
    if (file.error === true) out.push(`INFRA_AUDIT_ERROR ${file.name}`)
    out.push(...(file.lines ?? []))
  }
  if (options.restored !== undefined) out.push(`INFRA_AUDIT_RESTORED ${options.restored}`)
  if (options.done !== false) out.push('INFRA_AUDIT_DONE')
  return `${out.join('\n')}\n`
}

function harness(options: {
  remote?: RemoteOptions
  routes?: Record<string, RouteHandler>
  session?: FakeSessionOptions
  noRemote?: boolean
}) {
  const store = fakeStore({
    'GET sys/audit': {status: 200, body: {data: {'file/': {type: 'file', path: 'file/'}}}},
    'POST sys/audit-hash/file': {status: 200, body: {data: {hash: HASH}}},
    'POST auth/token/lookup-accessor': {
      status: 200,
      body: {data: {policies: ['default', 'operator'], creation_time: CREATED, display_name: 'oidc-831617'}},
    },
    'GET sys/policies/acl/operator': {status: 200, body: {data: {policy: OPERATOR_POLICY}}},
    ...options.routes,
  })
  const session = fakeSessionStore(options.session)
  const runs: {script: string; stdin: string}[] = []
  const remote: RemoteRunner = {
    run: async request => {
      runs.push(request)
      return {exitCode: options.remote?.exitCode ?? 0, stdout: remoteOutput(options.remote ?? {}), stderr: ''}
    },
  }
  return {
    store,
    session,
    runs,
    deps: {
      env: {VAULT_HOST: 'vault.example.test'},
      fetch: store.fetch,
      session: session.store,
      ...(options.noRemote === true ? {} : {remote}),
    },
  }
}

// The active log, which starts at the rotation that wrote COVERING_FILE.
const ACTIVE_LOG = {name: 'audit.log', first: '2026-11-15T06:25:01Z'}

// Rotated on 2026-11-15, so it holds the records from 2026-11-01 to then; the active log starts right after.
const COVERING_FILE = {
  name: 'audit.log-20261115',
  first: '2026-11-01T00:00:05Z',
  lines: [
    line(HASH, 'request', '2026-11-12T10:00:00Z', 'read', 'kv/data/gateway/discord'),
    line(HASH, 'response', '2026-11-12T10:00:00Z', 'read', 'kv/data/gateway/discord'),
    line(HASH, 'request', '2026-11-13T10:00:00Z', 'read', 'kv/data/gateway/discord'),
    line(HASH, 'request', '2026-11-13T11:00:00Z', 'update', 'ssh/sign/operator'),
    line(OTHER_HASH, 'request', '2026-11-13T12:00:00Z', 'read', 'kv/data/vpn/key'),
  ],
}

describe('runReads: a complete search', () => {
  it('lists the audited paths for a known accessor and reports the search as complete', async () => {
    const h = harness({remote: {files: [COVERING_FILE, ACTIVE_LOG]}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.complete).toBe(true)
    expect(result.entries).toEqual([
      {
        operation: 'read',
        path: 'kv/data/gateway/discord',
        count: 2,
        first: '2026-11-12T10:00:00Z',
        last: '2026-11-13T10:00:00Z',
      },
      {
        operation: 'update',
        path: 'ssh/sign/operator',
        count: 1,
        first: '2026-11-13T11:00:00Z',
        last: '2026-11-13T11:00:00Z',
      },
    ])
    const text = result.lines.join('\n')
    expect(text).toContain('COMPLETE')
    expect(text).toContain('kv/data/gateway/discord')
    expect(text).not.toContain('kv/data/vpn/key')
  })

  it('hashes the accessor in the store and sends only the hash, over stdin, to a fixed script', async () => {
    const h = harness({remote: {files: [COVERING_FILE, ACTIVE_LOG]}})
    await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(h.store.calls.find(call => call.path === 'sys/audit-hash/file')?.body).toEqual({input: ACCESSOR})
    expect(h.runs).toHaveLength(1)
    expect(h.runs[0]?.stdin).toBe(`${HASH}\n`)
    expect(h.runs[0]?.script).toBe(AUDIT_SEARCH_SCRIPT)
    expect(h.runs[0]?.script).not.toContain(ACCESSOR)
    expect(h.runs[0]?.script).not.toContain(HASH)
  })

  it('reports no records as a complete "none" only when the log reaches back to the token', async () => {
    const h = harness({
      remote: {
        files: [
          {name: 'audit.log-20261101', first: '2026-11-01T00:00:05Z'},
          {name: 'audit.log', first: '2026-11-01T06:25:01Z'},
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
    expect(result.ok && result.entries).toEqual([])
    expect(result.ok && result.lines.join('\n')).toContain('no audited requests')
  })
})

describe('runReads: gaps in the rotation sequence', () => {
  // logrotate runs weekly with dateext: one `audit.log-YYYYMMDD` file a week, named for the day it rotated.
  const weekly = (name: string, first: string) => ({name, first})

  it('is complete when the rotated files follow each other week by week, up to the active log', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
          weekly('audit.log-20261115', '2026-11-08T06:25:00Z'),
          weekly('audit.log-20261122', '2026-11-15T06:25:00Z'),
          weekly('audit.log', '2026-11-22T06:25:00Z'),
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
  })

  // The first rotation can come long after the log began, so the oldest rotated file spans several weeks. Only the
  // dates rotated files were written are compared, never how much time one of them covers.
  it('is complete when the first rotated file holds several weeks, alone or followed by a weekly one', async () => {
    const first = {
      name: 'audit.log-20261122',
      first: '2026-11-01T00:00:05Z',
      lines: [line(HASH, 'request', '2026-11-12T10:00:00Z', 'read', 'kv/data/gateway/discord')],
    }
    for (const later of [
      [weekly('audit.log', '2026-11-22T00:00:05Z')],
      [weekly('audit.log-20261129', '2026-11-22T00:00:05Z'), weekly('audit.log', '2026-11-29T00:00:05Z')],
    ]) {
      const h = harness({remote: {files: [first, ...later]}})
      const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
      expect(result.ok && result.complete).toBe(true)
      expect(result.ok && result.entries.map(entry => entry.path)).toEqual(['kv/data/gateway/discord'])
    }
  })

  it('tolerates a rotation that ran a day late', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          weekly('audit.log-20261109', '2026-11-01T06:25:00Z'),
          weekly('audit.log', '2026-11-09T06:25:00Z'),
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
  })

  it('is partial when a rotated file between two others is missing, and names the dates around it', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          // audit.log-20261108 is gone
          weekly('audit.log-20261115', '2026-11-08T06:25:00Z'),
          weekly('audit.log', '2026-11-15T06:25:00Z'),
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('PARTIAL')
    expect(text).toContain('missing')
    expect(text).toContain('2026-11-01')
    expect(text).toContain('2026-11-15')
    expect(text).toContain('rotate everything')
  })

  it('is partial when the newest rotated file is missing, so the active log starts a fortnight after the last one', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
          // audit.log-20261115 is gone; the active log began at the rotation after it
          weekly('audit.log', '2026-11-22T06:25:00Z'),
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    expect(result.ok && result.lines.join('\n')).toContain('missing')
  })

  it('is partial when only the newest rotated file is lost: the active log starts a week after the last archive', async () => {
    // The gap from the last retained archive to the first record of the active log is 7 days, which the 8-day limit
    // between two rotated files lets through. The active log begins at the rotation that wrote the newest archive, so it
    // must start within a day or two after that archive's date.
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
          // audit.log-20261115 is gone; its records ran from 2026-11-08 to 2026-11-15
          weekly('audit.log', '2026-11-15T06:25:00Z'),
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('PARTIAL')
    expect(text).toContain('2026-11-08')
    expect(text).toContain('2026-11-15')
    expect(text).toContain('rotate everything')
  })

  it('is complete when the active log starts on the day of the newest rotation, or a day later', async () => {
    for (const first of ['2026-11-08T00:00:03Z', '2026-11-08T06:25:00Z', '2026-11-09T06:25:00Z']) {
      const h = harness({
        remote: {
          files: [
            weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
            weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
            weekly('audit.log', first),
          ],
        },
      })
      const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
      expect(result.ok && result.complete).toBe(true)
    }
  })

  it('is partial when the active log starts three days after the newest rotation', async () => {
    const h = harness({
      remote: {
        files: [weekly('audit.log-20261108', '2026-11-01T06:25:00Z'), weekly('audit.log', '2026-11-11T06:25:00Z')],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
  })

  it('does not blame a lost archive for an active log that starts before the token existed', async () => {
    const h = harness({
      remote: {
        files: [weekly('audit.log-20261101', '2026-10-25T06:25:00Z'), weekly('audit.log', '2026-11-08T06:25:00Z')],
      },
    })
    // The token was created 2026-11-10: nothing it did can be in the span between the archive and the active log.
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
  })

  it('is partial when the archives reach back before the token but the active log is missing', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
        ],
      },
    })
    // The earliest record is from before the token (created 2026-11-10), but anything after the newest archive is unread.
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    expect(result.ok && result.lines.join('\n')).toContain('active audit log')
  })

  it('is partial when the active log has no first record that can be read', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
          {name: 'audit.log', first: null},
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    expect(result.ok && result.lines.join('\n')).toContain('active audit log')
  })

  it('is partial when the active log starts with a record whose time is not a time', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
          {name: 'audit.log', first: 'not-a-time', lines: ['not json']},
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
  })

  it('ignores a gap that ended before the token was created', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20260920', '2026-09-13T06:25:00Z'),
          // five files are gone, all from before the token existed (created 2026-11-10)
          weekly('audit.log-20261101', '2026-09-27T06:25:00Z'),
          weekly('audit.log-20261108', '2026-11-01T06:25:00Z'),
          weekly('audit.log-20261115', '2026-11-08T06:25:00Z'),
          weekly('audit.log', '2026-11-15T06:25:00Z'),
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
  })

  it('is partial when a rotated file is not named like a rotation, because its place in the sequence is unknown', async () => {
    const h = harness({
      remote: {
        files: [
          weekly('audit.log-20261101', '2026-10-25T06:25:00Z'),
          weekly('audit.log-restored', '2026-11-01T06:25:00Z'),
          weekly('audit.log', '2026-11-08T06:25:00Z'),
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    expect(result.ok && result.lines.join('\n')).toContain('audit.log-restored')
  })

  it('treats an impossible date in a name as an unrecognised name', async () => {
    const h = harness({
      remote: {
        files: [weekly('audit.log-20261345', '2026-10-25T06:25:00Z'), weekly('audit.log', '2026-11-15T00:00:00Z')],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
  })

  it('agrees with the rotation the vault host is provisioned with', async () => {
    const {hardeningFiles}: {hardeningFiles: () => {path: string; content: string}[]} =
      await import('../../../../../apps/vault/server/provision')
    const rotation = hardeningFiles().find(file => file.path === '/etc/logrotate.d/vault-audit')
    expect(rotation?.content).toContain('weekly')
    expect(rotation?.content).toContain('dateext')
    expect(rotation?.content).not.toContain('compress')
    expect(MAX_ROTATION_GAP_DAYS).toBeGreaterThan(7)
    expect(MAX_ROTATION_GAP_DAYS).toBeLessThan(14)
    // The active log starts at a rotation: a day of slack for a late first record, one more for the host's time zone.
    expect(ACTIVE_LOG_START_TOLERANCE_DAYS).toBeLessThan(4)
    expect(ACTIVE_LOG_START_TOLERANCE_DAYS).toBeGreaterThanOrEqual(1)
  })
})

describe('runReads: a partial search', () => {
  const guidance = 'rotate everything'

  it('is partial when the oldest audit file starts after the token was created, and says to rotate what the policy could read', async () => {
    const h = harness({
      remote: {
        files: [
          {
            name: 'audit.log',
            first: '2026-11-20T00:00:00Z',
            lines: [line(HASH, 'request', '2026-11-21T00:00:00Z', 'read', 'kv/data/gateway/x')],
          },
        ],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('PARTIAL')
    expect(text).toContain(guidance)
    expect(text).toContain('kv/data/gateway/*')
    expect(text).toContain('kv/data/vpn/*')
    expect(text).toContain('ssh/sign/operator')
    expect(text).not.toContain('admin-generate')
  })

  it('is partial, never "none", when a search with no records cannot cover the whole life', async () => {
    const h = harness({remote: {files: [{name: 'audit.log', first: '2026-12-01T00:00:00Z'}]}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('PARTIAL')
    expect(text).not.toMatch(/no audited requests/)
  })

  it('is partial when there are no audit files at all', async () => {
    const h = harness({remote: {files: []}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
  })

  it('is partial when an audit file could not be read', async () => {
    const h = harness({remote: {files: [{...COVERING_FILE, error: true}]}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    expect(result.ok && result.lines.join('\n')).toContain('could not be read')
  })

  it('is partial when a line that names the accessor hash cannot be parsed, and says how many', async () => {
    const truncated = `{"time":"2026-11-12T11:00:00Z","type":"request","auth":{"accessor":"${HASH}"},"request":{"operation":"re`
    const h = harness({
      remote: {
        files: [{...COVERING_FILE, lines: [...(COVERING_FILE.lines ?? []), truncated, `garbage ${HASH} garbage`]}],
      },
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('2 matching audit records could not be parsed')
    expect(text).toContain('PARTIAL')
    // The records that did parse are still listed.
    expect(text).toContain('kv/data/gateway/discord')
  })

  it('says "1 matching audit record could not be parsed" for a single line', async () => {
    const truncated = `{"time":"2026-11-12T11:00:00Z","auth":{"accessor":"${HASH}"},"requ`
    const h = harness({remote: {files: [{...COVERING_FILE, lines: [...(COVERING_FILE.lines ?? []), truncated]}]}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.lines.join('\n')).toContain('1 matching audit record could not be parsed')
  })

  it('does not count lines that parse, whatever their type, or lines for other tokens', async () => {
    const h = harness({remote: {files: [COVERING_FILE, ACTIVE_LOG]}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
    expect(result.ok && result.lines.join('\n')).not.toContain('could not be parsed')
  })

  it('is partial when the store was restored from a snapshot after the token was created', async () => {
    const h = harness({remote: {files: [COVERING_FILE], restored: '2026-11-20T00:00:00Z'}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    expect(result.ok && result.lines.join('\n')).toContain('restored')
  })

  it('is complete when the restore predates the token', async () => {
    const h = harness({remote: {files: [COVERING_FILE, ACTIVE_LOG], restored: '2026-11-01T00:00:00Z'}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
  })

  it('is partial when the token is gone, and takes its policies from --policy', async () => {
    const h = harness({
      routes: {'POST auth/token/lookup-accessor': {status: 400, body: {errors: ['invalid accessor']}}},
      remote: {files: [COVERING_FILE, ACTIVE_LOG]},
    })
    const result = await runReads({accessor: ACCESSOR, policies: ['operator']}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('no longer resolves')
    expect(text).toContain('kv/data/gateway/*')
  })

  // N6 of docs/plans/2026-12-11-001: a CI run's token ends itself in the same step, so its accessor is gone from the store
  // long before anyone looks. The accessor `infra ci exec` printed in the run log is enough to find what it read.
  it('finds the reads of a CI token from the accessor in the run log after the token is gone, and reports PARTIAL', async () => {
    const logAccessor = 'kT7sM0v3pJ8dQ1xYwZ2aB4cD'
    const ciPolicy = [
      'path "kv/data/config/hosts" {\n  capabilities = ["read"]\n}',
      'path "kv/data/umami/deploy" {\n  capabilities = ["read"]\n}',
      'path "auth/token/revoke-self" {\n  capabilities = ["update"]\n}',
    ].join('\n')
    const h = harness({
      routes: {
        'POST auth/token/lookup-accessor': {status: 400, body: {errors: ['invalid accessor']}},
        'GET sys/policies/acl/ci-umami': {status: 200, body: {data: {policy: ciPolicy}}},
      },
      remote: {
        files: [
          {
            name: 'audit.log',
            first: '2026-12-15T00:00:05Z',
            lines: [
              line(HASH, 'request', '2026-12-15T16:01:00Z', 'read', 'kv/data/config/hosts'),
              line(HASH, 'response', '2026-12-15T16:01:00Z', 'read', 'kv/data/config/hosts'),
              line(HASH, 'request', '2026-12-15T16:01:01Z', 'read', 'kv/data/umami/deploy'),
              line(HASH, 'request', '2026-12-15T16:01:01Z', 'update', 'auth/token/revoke-self'),
              line(OTHER_HASH, 'request', '2026-12-15T16:02:00Z', 'read', 'kv/data/umami/deploy'),
            ],
          },
        ],
      },
    })
    const result = await runReads({accessor: logAccessor, policies: ['ci-umami']}, h.deps)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Hashed in the store, so the raw accessor from the log is never sent to the host: only the hash is.
    expect(h.store.calls.find(call => call.path === 'sys/audit-hash/file')?.body).toEqual({input: logAccessor})
    expect(h.runs).toHaveLength(1)
    expect(h.runs[0]?.stdin).toBe(`${HASH}\n`)
    expect(h.runs[0]?.stdin).not.toContain(logAccessor)
    expect(result.entries.map(entry => `${entry.operation} ${entry.path}`)).toEqual([
      'read kv/data/config/hosts',
      'read kv/data/umami/deploy',
      'update auth/token/revoke-self',
    ])
    // The token is gone, so its creation time is unknown and the search cannot be shown whole: PARTIAL, never "none".
    expect(result.complete).toBe(false)
    const text = result.lines.join('\n')
    expect(text).toContain('PARTIAL')
    expect(text).toContain('no longer resolves')
    expect(text).toContain('Policies: ci-umami.')
    expect(text).toContain('kv/data/config/hosts, kv/data/umami/deploy')
  })

  it('asks for --policy when the token is gone and none was given', async () => {
    const h = harness({
      routes: {'POST auth/token/lookup-accessor': {status: 400}},
      remote: {files: [COVERING_FILE, ACTIVE_LOG]},
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.lines.join('\n')).toContain('--policy')
  })

  it('names a policy it cannot read instead of guessing', async () => {
    const h = harness({
      routes: {
        'POST auth/token/lookup-accessor': {status: 200, body: {data: {policies: ['mystery'], creation_time: CREATED}}},
        'GET sys/policies/acl/mystery': {status: 403},
      },
      remote: {files: [{name: 'audit.log', first: '2026-12-01T00:00:00Z'}]},
    })
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.lines.join('\n')).toContain('mystery')
  })
})

describe('runReads: failures', () => {
  it('fails closed when the remote output has no final sentinel', async () => {
    const h = harness({remote: {files: [COVERING_FILE], done: false}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok === false && result.message).toContain('inconclusive')
  })

  it('fails when the remote command exits non-zero', async () => {
    const h = harness({remote: {files: [COVERING_FILE], exitCode: 255}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok === false && result.message).toContain('255')
  })

  it('needs a remote runner, and asks for neither Touch ID nor the store without one', async () => {
    const network = forbiddenFetch()
    const h = harness({noRemote: true})
    const result = await runReads({accessor: ACCESSOR, policies: []}, {...h.deps, fetch: network.fetch})
    expect(result.ok === false && result.message).toContain('SSH')
    expect(h.session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('refuses a malformed accessor before anything', async () => {
    const h = harness({})
    for (const bad of ['', 'a b', 'x'.repeat(200), '../x', 'a;rm']) {
      expect((await runReads({accessor: bad, policies: []}, h.deps)).ok).toBe(false)
    }
    expect(h.session.calls).toEqual([])
  })

  it('refuses a malformed policy name before anything', async () => {
    const h = harness({})
    expect((await runReads({accessor: ACCESSOR, policies: ['../sys']}, h.deps)).ok).toBe(false)
    expect(h.session.calls).toEqual([])
  })

  it('stops when Touch ID is refused, with no network call', async () => {
    const network = forbiddenFetch()
    const h = harness({session: {release: refusal('denied')}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, {...h.deps, fetch: network.fetch})
    expect(result.ok).toBe(false)
    expect(network.calls()).toBe(0)
    expect(h.runs).toEqual([])
  })

  it('stops with login guidance on an expired session, before any remote command', async () => {
    const h = harness({routes: {'GET sys/audit': {status: 403}}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok === false && result.message).toContain('infra login')
    expect(h.runs).toEqual([])
  })

  it('fails when the store has no file audit device', async () => {
    const h = harness({routes: {'GET sys/audit': {status: 200, body: {data: {}}}}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok === false && result.message).toContain('audit device')
    expect(h.runs).toEqual([])
  })

  it('refuses a hash that is not an HMAC, so nothing odd reaches the host', async () => {
    const h = harness({routes: {'POST sys/audit-hash/file': {status: 200, body: {data: {hash: '$(reboot)'}}}}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok).toBe(false)
    expect(h.runs).toEqual([])
  })
})

describe('the remote script', () => {
  it('searches the audit directory the compose file mounts', () => {
    const compose = readFileSync(
      join(import.meta.dir, '..', '..', '..', '..', '..', 'apps', 'vault', 'docker-compose.yaml'),
      'utf8',
    )
    expect(compose).toContain(AUDIT_LOG_DIR)
    expect(AUDIT_SEARCH_SCRIPT).toContain(AUDIT_LOG_DIR)
  })

  it('reads the hash from stdin, checks its shape and ends with the sentinel', () => {
    expect(AUDIT_SEARCH_SCRIPT).toContain('read -r h')
    expect(AUDIT_SEARCH_SCRIPT).toContain('hmac-sha256:')
    expect(AUDIT_SEARCH_SCRIPT).toContain('INFRA_AUDIT_DONE')
  })
})

describe('the remote script, run under sh against a sample audit directory', () => {
  it("finds the token's requests, lists rotated files, and ends with the sentinel", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-sh-'))
    try {
      mkdirSync(join(dir, 'logs'))
      const rotated = [
        JSON.stringify({
          time: '2026-11-01T00:00:05Z',
          type: 'request',
          auth: {},
          request: {operation: 'read', path: 'sys/health'},
        }),
        line(HASH, 'request', '2026-11-12T10:00:00Z', 'read', 'kv/data/gateway/discord'),
        line(OTHER_HASH, 'request', '2026-11-12T10:01:00Z', 'read', 'kv/data/vpn/key'),
      ]
      // Rotated on 2026-12-01, so the active log (first record that day) follows it without a gap.
      writeFileSync(join(dir, 'logs', 'audit.log-20261201'), `${rotated.join('\n')}\n`)
      writeFileSync(
        join(dir, 'logs', 'audit.log'),
        `${line(HASH, 'request', '2026-12-01T10:00:00Z', 'update', 'ssh/sign/operator')}\n`,
      )
      writeFileSync(join(dir, 'logs', 'restored-at'), '2026-11-02T00:00:00Z\n')
      const script = AUDIT_SEARCH_SCRIPT.replace(AUDIT_LOG_DIR, join(dir, 'logs'))
      const runner: RemoteRunner = {
        run: async ({script: text, stdin}) => {
          const proc = Bun.spawn(['sh', '-c', text], {
            stdin: new TextEncoder().encode(stdin),
            stdout: 'pipe',
            stderr: 'pipe',
          })
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ])
          return {exitCode, stdout, stderr}
        },
      }
      const h = harness({})
      const result = await runReads(
        {accessor: ACCESSOR, policies: []},
        {...h.deps, remote: {run: request => runner.run({...request, script})}},
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.entries.map(entry => `${entry.operation} ${entry.path} x${entry.count}`)).toEqual([
        'read kv/data/gateway/discord x1',
        'update ssh/sign/operator x1',
      ])
      // The restore (2026-11-02) is after the token was created (2026-11-10 is CREATED): it predates it, so complete.
      expect(result.complete).toBe(true)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('refuses a stdin that is not a hash, and says nothing', async () => {
    const proc = Bun.spawn(['sh', '-c', AUDIT_SEARCH_SCRIPT], {
      stdin: new TextEncoder().encode('$(reboot)\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(64)
    expect(await new Response(proc.stdout).text()).toBe('')
  })
})

/** Runs the script as production does (`bash -o pipefail -c`), with a `grep` that records its argv and then runs the real one. */
async function runSpied(logs: Record<string, string>, stdin: string, grepFailsOn?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-argv-'))
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    mkdirSync(join(dir, 'logs'))
    const real = Bun.which('grep')
    if (real === null) throw new Error('no grep on PATH')
    const log = join(dir, 'argv.log')
    // A grep that cannot read one file exits 2, after draining its stdin as the real one does.
    const failure = grepFailsOn === undefined ? '' : `case "$*" in *${grepFailsOn}*) cat >/dev/null; exit 2;; esac\n`
    writeFileSync(join(bin, 'grep'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${failure}exec '${real}' "$@"\n`, {
      mode: 0o755,
    })
    for (const [name, text] of Object.entries(logs)) writeFileSync(join(dir, 'logs', name), text)
    const script = AUDIT_SEARCH_SCRIPT.replace(AUDIT_LOG_DIR, join(dir, 'logs'))
    const proc = Bun.spawn(['bash', '-o', 'pipefail', '-c', script], {
      stdin: new TextEncoder().encode(stdin),
      stdout: 'pipe',
      stderr: 'pipe',
      env: {PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`},
    })
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    const argv = await Bun.file(log)
      .text()
      .catch(() => '')
    return {stdout, exitCode, argv}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

describe('the remote script never puts the hash in an external command argv', () => {
  it('uses the hash only as a builtin read or as the argument of printf', () => {
    // Each pipeline stage (and `||`/`&&`/`;` part) that names $h must be a `printf` (a shell builtin) or the `read`.
    const stages = AUDIT_SEARCH_SCRIPT.split(/\|{1,2}|&&|;|\n/)
      .map(stage => stage.trim())
      .filter(stage => /\$\{?h\b/.test(stage))
    expect(stages.length).toBeGreaterThan(0)
    for (const stage of stages) expect(stage).toMatch(/^printf /)
  })

  it('hands grep the pattern on stdin: no spawned process sees the hash, and the match is still found', async () => {
    const hit = line(HASH, 'request', '2026-11-12T10:00:00Z', 'read', 'kv/data/gateway/discord')
    const result = await runSpied({'audit.log': `${hit}\n`, 'audit.log-20261101': 'nothing here\n'}, `${HASH}\n`)
    expect(result.exitCode).toBe(0)
    expect(result.argv).not.toBe('')
    expect(result.argv).not.toContain(HASH)
    expect(result.argv).not.toContain('a'.repeat(64))
    expect(result.stdout).toContain(hit)
    expect(result.stdout).toContain('INFRA_AUDIT_DONE')
    // The file with no match (grep exit 1) is not an error, under pipefail either.
    expect(result.stdout).not.toContain('INFRA_AUDIT_ERROR')
  })

  /** The script's output for `logs`, read as the command reads it. */
  async function searchResult(logs: Record<string, string>) {
    const spied = await runSpied(logs, `${HASH}\n`)
    const h = harness({})
    const result = await runReads(
      {accessor: ACCESSOR, policies: []},
      {...h.deps, remote: {run: async () => ({exitCode: spied.exitCode, stdout: spied.stdout, stderr: ''})}},
    )
    return {result, spied}
  }

  const NUL = String.fromCodePoint(0)
  const FIRST = JSON.stringify({time: '2026-11-01T00:00:05Z', type: 'request', auth: {}, request: {}})
  const READ = line(HASH, 'request', '2026-11-12T10:00:00Z', 'read', 'kv/data/gateway/discord')

  it('finds a read in a log that holds a NUL byte, never reporting COMPLETE with no reads', async () => {
    const {result, spied} = await searchResult({'audit.log': `${FIRST}\n{"time":"x${NUL}y"}\n${READ}\n`})
    expect(spied.stdout).not.toMatch(/binary file/i)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.entries.map(entry => `${entry.operation} ${entry.path} x${entry.count}`)).toEqual([
      'read kv/data/gateway/discord x1',
    ])
  })

  it('reads the first record of a log whose first line holds a NUL byte', async () => {
    const first = `${FIRST.slice(0, -1)},"note":"a${NUL}b"}`
    const {result} = await searchResult({'audit.log': `${first}\n${READ}\n`})
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.entries).toHaveLength(1)
    // The first record's time was read, so the log is shown to reach back before the token existed.
    expect(result.complete).toBe(true)
  })

  it('still names a file grep fails on (exit 2), and carries on', async () => {
    const result = await runSpied({'audit.log': 'x\n', 'audit.log-20261101': 'y\n'}, `${HASH}\n`, 'audit.log-20261101')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('INFRA_AUDIT_ERROR audit.log-20261101')
    expect(result.argv).not.toContain(HASH)
  })
})

describe('readablePaths', () => {
  it('lists read paths and signing paths, and skips denied ones', () => {
    expect(readablePaths(OPERATOR_POLICY)).toEqual({
      read: ['kv/data/gateway/*', 'kv/data/vpn/*', 'identity/mfa/method/totp/*'],
      sign: ['ssh/sign/operator', 'ssh/sign/status'],
    })
  })
})

describe('readsAction', () => {
  it('prints the report on success', async () => {
    const h = harness({remote: {files: [COVERING_FILE, ACTIVE_LOG]}})
    const {ctx, captured} = createCapturedCtx()
    await readsAction(ACCESSOR, {policy: []}, ctx, h.deps)
    expect(captured.stdout.join('\n')).toContain('COMPLETE')
  })

  it('exits 1 with the message on failure', async () => {
    const h = harness({noRemote: true})
    const {ctx, captured} = createCapturedCtx()
    await expect(readsAction(ACCESSOR, {policy: []}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.stderr.join('\n')).toContain('SSH')
  })
})

describe('the production remote runner', () => {
  let sandbox: string
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'infra-reads-test-'))
  })
  afterEach(() => {
    rmSync(sandbox, {recursive: true, force: true})
  })

  const env = {PATH: '/usr/bin:/bin', HOME: '/tmp', VAULT_HOST: 'vault.example.test', SSH_AUTH_SOCK: '/agent.sock'}

  const keygen: KeygenFn = async path => {
    writeFileSync(path, 'fake private key\n', {mode: 0o600})
    writeFileSync(
      `${path}.pub`,
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-operator\n',
    )
    return {ok: true}
  }

  /** The real runner over fakes: the store, the Touch ID helper behind the real session store, keygen and ssh. */
  function wired(options: {flags?: typeof NO_CERT_HOSTS; sign?: RouteHandler; sshExit?: number | null} = {}) {
    const store = fakeStore({
      'GET sys/audit': {status: 200, body: {data: {'file/': {type: 'file', path: 'file/'}}}},
      'POST sys/audit-hash/file': {status: 200, body: {data: {hash: HASH}}},
      'POST auth/token/lookup-accessor': {
        status: 200,
        body: {data: {policies: ['default', 'operator'], creation_time: CREATED}},
      },
      'GET sys/policies/acl/operator': {status: 200, body: {data: {policy: OPERATOR_POLICY}}},
      'POST ssh/sign/operator': options.sign ?? {
        status: 200,
        body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAA'}},
      },
    })
    const helper = fakeTouchIdHelper()
    const ssh: {argv: string[]; stdin: string; env: Record<string, string>}[] = []
    const run: SshRun = async (argv, request) => {
      ssh.push({argv: [...argv], stdin: request.stdin, env: request.env})
      return {
        exitCode: options.sshExit === undefined ? 0 : options.sshExit,
        stdout: remoteOutput({files: [COVERING_FILE, ACTIVE_LOG]}),
        stderr: '',
      }
    }
    const deps = {
      env,
      fetch: store.fetch,
      session: createSessionStore(helper.helper),
      ssh: run,
      access: {flags: options.flags ?? certHostsOn('vault'), root: sandbox, keygen},
    }
    return {store, helper, ssh, deps}
  }

  it('is wired when the vault flag is on, and absent when it is off', () => {
    expect(productionRemote(wired().deps)).toBeDefined()
    expect(productionRemote(wired({flags: NO_CERT_HOSTS}).deps)).toBeUndefined()
  })

  it('searches over an operator-certificate ssh session, with the script on stdin and the hash off argv', async () => {
    const h = wired()
    const result = await runReads({accessor: ACCESSOR, policies: []}, {...h.deps, remote: productionRemote(h.deps)})
    expect(result.ok && result.complete).toBe(true)
    expect(h.ssh).toHaveLength(1)
    const call = h.ssh[0]
    if (call === undefined) throw new Error('no ssh call')
    const {argv} = call
    expect(argv[0]).toBe('ssh')
    expect(argv).toContain('BatchMode=yes')
    expect(argv).toContain('StrictHostKeyChecking=yes')
    expect(argv.some(arg => arg.startsWith('UserKnownHostsFile=') && arg.endsWith('known_hosts'))).toBe(true)
    // The pinned file is the only host-key source: the system file is switched off, as an `-o` option.
    expect(argv[argv.indexOf('GlobalKnownHostsFile=/dev/null') - 1]).toBe('-o')
    expect(argv.slice(argv.indexOf('-F'), argv.indexOf('-F') + 2)).toEqual(['-F', '/dev/null'])
    const identity = argv[argv.indexOf('-i') + 1] ?? ''
    expect(identity.startsWith(sandbox)).toBe(true)
    expect(argv.some(arg => arg.startsWith('CertificateFile=') && arg.endsWith('id-cert.pub'))).toBe(true)
    for (const option of ['IdentitiesOnly=yes', 'IdentityAgent=none', 'ControlMaster=no', 'ControlPath=none']) {
      expect(argv).toContain(option)
    }
    expect(argv.at(-2)).toBe('root@vault.example.test')
    const command = argv.at(-1) ?? ''
    expect(command.startsWith("bash -o pipefail -c '")).toBe(true)
    expect(command).toContain('INFRA_AUDIT_BEGIN')
    expect(command).toContain(AUDIT_LOG_DIR)
    expect(command).not.toContain('2>/dev/null')
    expect(call.stdin).toBe(`${HASH}\n`)
    expect(argv.join('\n')).not.toContain(HASH)
    expect(argv.join('\n')).not.toContain(ACCESSOR)
    expect(Object.keys(call.env)).not.toContain('SSH_AUTH_SOCK')
    // The key and certificate are gone once the search is over.
    expect(readdirSync(sandbox)).toEqual([])
  })

  it('shows one Touch ID prompt for the whole command, the ssh certificate included', async () => {
    const h = wired()
    const {ctx} = createCapturedCtx()
    await readsAction(ACCESSOR, {policy: []}, ctx, h.deps)
    expect(h.ssh).toHaveLength(1)
    expect(h.store.calls.filter(call => call.path === 'ssh/sign/operator')).toHaveLength(1)
    expect(h.helper.releases).toEqual([`run infra auth reads on ${ACCESSOR}`])
    expect(h.store.renewals).toHaveLength(1)
  })

  it('refuses with no prompt, no store call and no ssh when the vault flag is off', async () => {
    const h = wired({flags: NO_CERT_HOSTS})
    const network = forbiddenFetch()
    const {ctx, captured} = createCapturedCtx()
    await expect(readsAction(ACCESSOR, {policy: []}, ctx, {...h.deps, fetch: network.fetch})).rejects.toBeInstanceOf(
      MockProcessExit,
    )
    const message = captured.stderr.join('\n')
    expect(message).toContain('operator-certificate')
    expect(message).toContain('certificate flag')
    expect(message).not.toContain('not cut over')
    expect(h.helper.releases).toEqual([])
    expect(network.calls()).toBe(0)
    expect(h.ssh).toEqual([])
  })

  it('says why when the certificate cannot be signed, and runs no ssh', async () => {
    const h = wired({sign: {status: 403}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, {...h.deps, remote: productionRemote(h.deps)})
    expect(result.ok === false && result.message).toContain('infra login')
    expect(h.ssh).toEqual([])
    expect(readdirSync(sandbox)).toEqual([])
  })

  it('reports an ssh failure and still removes the key', async () => {
    const h = wired({sshExit: 255})
    const result = await runReads({accessor: ACCESSOR, policies: []}, {...h.deps, remote: productionRemote(h.deps)})
    expect(result.ok === false && result.message).toContain('255')
    expect(readdirSync(sandbox)).toEqual([])
  })
})
