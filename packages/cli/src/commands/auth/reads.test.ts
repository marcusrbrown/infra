import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  fakeSessionStore,
  fakeStore,
  forbiddenFetch,
  refusal,
  type FakeSessionOptions,
  type RouteHandler,
} from '../../lib/vault/__fixtures__/fakes'
import {AUDIT_LOG_DIR, AUDIT_SEARCH_SCRIPT, readablePaths, readsAction, runReads, type RemoteRunner} from './reads'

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

const COVERING_FILE = {
  name: 'audit.log-20261101',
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
    const h = harness({remote: {files: [COVERING_FILE, {name: 'audit.log', first: '2026-12-01T00:00:01Z'}]}})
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
    const h = harness({remote: {files: [COVERING_FILE]}})
    await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(h.store.calls.find(call => call.path === 'sys/audit-hash/file')?.body).toEqual({input: ACCESSOR})
    expect(h.runs).toHaveLength(1)
    expect(h.runs[0]?.stdin).toBe(`${HASH}\n`)
    expect(h.runs[0]?.script).toBe(AUDIT_SEARCH_SCRIPT)
    expect(h.runs[0]?.script).not.toContain(ACCESSOR)
    expect(h.runs[0]?.script).not.toContain(HASH)
  })

  it('reports no records as a complete "none" only when the log reaches back to the token', async () => {
    const h = harness({remote: {files: [{name: 'audit.log-20261101', first: '2026-11-01T00:00:05Z'}]}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
    expect(result.ok && result.entries).toEqual([])
    expect(result.ok && result.lines.join('\n')).toContain('no audited requests')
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
    const h = harness({remote: {files: [COVERING_FILE]}})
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
    const h = harness({remote: {files: [COVERING_FILE], restored: '2026-11-01T00:00:00Z'}})
    const result = await runReads({accessor: ACCESSOR, policies: []}, h.deps)
    expect(result.ok && result.complete).toBe(true)
  })

  it('is partial when the token is gone, and takes its policies from --policy', async () => {
    const h = harness({
      routes: {'POST auth/token/lookup-accessor': {status: 400, body: {errors: ['invalid accessor']}}},
      remote: {files: [COVERING_FILE]},
    })
    const result = await runReads({accessor: ACCESSOR, policies: ['operator']}, h.deps)
    expect(result.ok && result.complete).toBe(false)
    const text = result.ok ? result.lines.join('\n') : ''
    expect(text).toContain('no longer resolves')
    expect(text).toContain('kv/data/gateway/*')
  })

  it('asks for --policy when the token is gone and none was given', async () => {
    const h = harness({
      routes: {'POST auth/token/lookup-accessor': {status: 400}},
      remote: {files: [COVERING_FILE]},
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
      writeFileSync(join(dir, 'logs', 'audit.log-20261101'), `${rotated.join('\n')}\n`)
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
    const h = harness({remote: {files: [COVERING_FILE]}})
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
