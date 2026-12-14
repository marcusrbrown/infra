import type {CiSet, Exchange} from './__fixtures__/record-openbao'
import type {BaoApi} from './configure'

import {describe, expect, it} from 'bun:test'

import {sampleCiRole} from './__fixtures__/ci-sample'
import {RECORDED_SEED, withCiSet} from './__fixtures__/record-openbao'
import {applyConfiguration, loadConfiguration, revokeRootToken, ROLE_IGNORED_FIELDS} from './configure'

// The apply, replayed against what a REAL OpenBao 2.7.3 answered when `record-openbao.ts` ran it on a local store
// (`__fixtures__/openbao/*.json`). The replay is strict and in order: a request that differs from the recorded one, in
// method or path, fails the test, because the answer that follows would belong to a different question.
//
// The fixtures hold what OpenBao answered, scrubbed of tokens and the seed. They were recorded against the files in
// apps/vault/config at the time: when those change, record again (the header of record-openbao.ts says how). The one
// exception is the text of a policy, which OpenBao stores and returns verbatim, so the replay serves the current text.

const config = loadConfiguration()

interface Recording {
  kind: 'root' | 'operator'
  action: 'apply' | 'revoke-root'
  reenrol: boolean
  ci: CiSet
  host: string
  writes: string[]
  exchanges: Exchange[]
}

async function recording(name: string): Promise<Recording> {
  return (await Bun.file(new URL(`__fixtures__/openbao/${name}.json`, import.meta.url)).json()) as Recording
}

function replay(exchanges: readonly Exchange[]): {api: BaoApi; consumed: () => number} {
  let next = 0
  const api: BaoApi = async (method, path) => {
    const expected = exchanges[next]
    if (expected === undefined)
      throw new Error(`replay: unexpected request ${method} ${path} after the recording ended`)
    if (expected.method !== method || expected.path !== path) {
      throw new Error(
        `replay: request ${next} is ${method} ${path}, the recording has ${expected.method} ${expected.path}. Record again if the configuration changed on purpose.`,
      )
    }
    next += 1
    const policy = /^sys\/policies\/acl\/([^/]+)$/.exec(path)?.[1]
    if (policy !== undefined && expected.status === 200) {
      const body = structuredClone(expected.body) as {data: {policy: string}}
      body.data.policy = config.policies[policy] ?? body.data.policy
      return {status: 200, body}
    }
    return {status: expected.status, body: expected.body}
  }
  return {api, consumed: () => next}
}

async function run(name: string) {
  const recorded = await recording(name)
  const {api, consumed} = replay(recorded.exchanges)
  const shown: string[] = []
  const result = await applyConfiguration(
    withCiSet(config, recorded.ci),
    {host: recorded.host, oidcClientSecret: 'replay-oidc-client-secret-0000000000', reenrol: recorded.reenrol},
    recorded.kind,
    {api, log: () => {}, showEnrolment: enrolment => shown.push(enrolment.seed), enrolmentTerminal: true},
  )
  return {recorded, result, shown, consumed: consumed()}
}

describe('the apply, replayed against a recorded OpenBao 2.7.3', () => {
  it('the first root run: every request is the recorded one, with the recorded writes, one seed and a 403 at the end', async () => {
    const {recorded, result, shown, consumed} = await run('first-root-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual(recorded.writes)
    expect(result.writes).toHaveLength(22)
    expect(result.writes).toContain('mount auth/github-actions')
    expect(result.writes).toContain('github-actions config')
    expect(result.enrolled).toBe(true)
    expect(shown).toEqual([RECORDED_SEED])
    // A root run does not revoke: no revoke-self in the recording, and none in the replay.
    expect(recorded.exchanges.some(exchange => exchange.path === 'auth/token/revoke-self')).toBe(false)
  })

  it('the second run, with an operator token: no writes, read against the shapes OpenBao really returns', async () => {
    const {recorded, result, consumed} = await run('operator-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual([])
  })

  it('a recovered root token on a configured store: no writes, no new seed, and the token is not revoked', async () => {
    const {recorded, result, shown, consumed} = await run('recovered-root-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual([])
    expect(result.enrolled).toBe(false)
    expect(shown).toEqual([])
    expect(recorded.exchanges.some(exchange => exchange.path === 'auth/token/revoke-self')).toBe(false)
  })

  it('an operator run that brings a CI role: the CEL list first, then the role (naming a policy that is not stored yet), then the policy', async () => {
    const {recorded, result, consumed} = await run('ci-role-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual(['ci role umami', 'policy ci-umami'])
    const paths = recorded.exchanges.filter(
      entry =>
        entry.path.includes('ci-umami') ||
        entry.path.startsWith('auth/github-actions/') ||
        (entry.method === 'LIST' && entry.path === 'sys/policies/acl'),
    )
    // Recorded on 2.7.3: no CEL role is a 404, a role that is not there yet reads its (absent) policy first, and a role
    // that names a policy nobody has written yet is accepted (204).
    expect(paths.map(entry => `${entry.method} ${entry.path} ${entry.status}`)).toEqual([
      'LIST auth/github-actions/cel/role 404',
      'GET auth/github-actions/config 200',
      'GET auth/github-actions/role/umami 404',
      'GET sys/policies/acl/ci-umami 404',
      'POST auth/github-actions/role/umami 204',
      'LIST auth/github-actions/role 200',
      'LIST sys/policies/acl 200',
      'GET sys/policies/acl/ci-umami 404',
      'PUT sys/policies/acl/ci-umami 204',
    ])
  })

  it('the same CI role again: read back as written, so no write at all', async () => {
    const {recorded, result, consumed} = await run('ci-role-rerun')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual([])
  })

  it('the role leaves the files: an operator run deletes it and then its policy, because nothing a role file does not declare stays', async () => {
    const {recorded, result, consumed} = await run('ci-role-removed-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual(['ci role umami removed', 'policy ci-umami removed'])
    // Recorded on 2.7.3 with the operator token: both deletes are 204, the policy's after the role's.
    expect(
      recorded.exchanges.filter(entry => entry.method === 'DELETE').map(entry => `${entry.path} ${entry.status}`),
    ).toEqual(['auth/github-actions/role/umami 204', 'sys/policies/acl/ci-umami 204'])
  })

  it('--reenrol: a 204 for the destroy, then a new seed from the generate, in that order', async () => {
    const {recorded, result, shown, consumed} = await run('reenrol-run')
    expect(consumed).toBe(recorded.exchanges.length)
    const admin = recorded.exchanges.filter(exchange => exchange.path.includes('admin-'))
    expect(admin.map(exchange => `${exchange.path.split('/').pop()} ${exchange.status}`)).toEqual([
      'admin-destroy 204',
      'admin-generate 200',
    ])
    expect(result.writes).toEqual([])
    expect(result.enrolled).toBe(true)
    expect(shown).toEqual([RECORDED_SEED])
  })

  it('a rerun with a token the store answers 403 for: one lookup, the rejected line, and no revoke request', async () => {
    const recorded = await recording('revoke-root-rerun')
    const {api, consumed} = replay(recorded.exchanges)
    const log: string[] = []
    const error = await revokeRootToken(api, line => log.push(line)).catch((error_: unknown) => error_)
    expect(consumed()).toBe(1)
    expect(recorded.exchanges.map(exchange => `${exchange.method} ${exchange.path} ${exchange.status}`)).toEqual([
      'GET auth/token/lookup-self 403',
    ])
    expect((error as Error).message).toBe(
      'the supplied token was rejected (HTTP 403); no revoke was sent. If it is the root token from the offline kit, it is already revoked; if you may have mistyped it, run this again.',
    )
    expect(log).toEqual([])
  })

  it('the separate root revocation: lookup, revoke-self (204), then a 403 with the same token, and nothing else', async () => {
    const recorded = await recording('revoke-root-run')
    const {api, consumed} = replay(recorded.exchanges)
    const log: string[] = []
    await revokeRootToken(api, line => log.push(line))
    expect(consumed()).toBe(3)
    expect(recorded.exchanges.map(exchange => `${exchange.method} ${exchange.path} ${exchange.status}`)).toEqual([
      'GET auth/token/lookup-self 200',
      'POST auth/token/revoke-self 204',
      'LIST sys/policies/acl 403',
    ])
    expect(log.join('\n')).toContain('403')
  })

  it('the recorded enrolment of an already enrolled entity is a 200 with no data and a warning, not an error', async () => {
    const recorded = await recording('recovered-root-run')
    const answer = recorded.exchanges.find(exchange => exchange.path === 'identity/mfa/method/totp/admin-generate')
    expect(answer?.status).toBe(200)
    expect((answer?.body as {data: unknown}).data).toBeNull()
    expect(JSON.stringify((answer?.body as {warnings: unknown}).warnings)).toMatch(/already has a secret/i)
  })
})

describe('the role files declare every field a real OpenBao reads back', () => {
  // A field the files leave out is a field nothing compares, and a role loosened by hand in it would go unnoticed.
  const roles: {label: string; path: string; declared: () => Record<string, unknown>; ignored: readonly string[]}[] = [
    {label: 'ssh operator', path: 'ssh/roles/operator', declared: () => config.sshRoles.operator, ignored: []},
    {label: 'ssh status', path: 'ssh/roles/status', declared: () => config.sshRoles.status, ignored: []},
    {
      label: 'token status',
      path: 'auth/token/roles/status',
      declared: () => config.tokenRoles.status,
      ignored: ROLE_IGNORED_FIELDS.token,
    },
    {
      label: 'token snapshot',
      path: 'auth/token/roles/snapshot',
      declared: () => config.tokenRoles.snapshot,
      ignored: ROLE_IGNORED_FIELDS.token,
    },
    {
      label: 'token mcp-discord',
      path: 'auth/token/roles/mcp-discord',
      declared: () => config.tokenRoles['mcp-discord'],
      ignored: ROLE_IGNORED_FIELDS.token,
    },
    {label: 'oidc role', path: 'auth/oidc/role/operator', declared: () => config.oidcRole, ignored: []},
  ]
  const ciRole = {
    label: 'ci role (sample)',
    path: 'auth/github-actions/role/umami',
    declared: () => sampleCiRole('umami', config.ci.audience, config.inputs),
    ignored: [] as readonly string[],
    from: 'ci-role-rerun',
  }

  for (const role of [...roles.map(entry => ({...entry, from: 'operator-run'})), ciRole]) {
    it(`${role.label}: nothing the store reads back is undeclared, and nothing declared is missing from the read`, async () => {
      const recorded = await recording(role.from)
      const read = recorded.exchanges.find(entry => entry.method === 'GET' && entry.path === role.path)
      const fields = Object.keys((read?.body as {data: Record<string, unknown>}).data)
      const declared = Object.keys(role.declared())
      expect(fields.filter(field => !declared.includes(field) && !role.ignored.includes(field))).toEqual([])
      expect(declared.filter(field => !fields.includes(field))).toEqual([])
    })
  }
})

describe('the GitHub Actions mount config declares every field a real OpenBao reads back', () => {
  it('only `status`, which the store derives, is left undeclared; every declared field is read back', async () => {
    const recorded = await recording('operator-run')
    const read = recorded.exchanges.find(entry => entry.method === 'GET' && entry.path === 'auth/github-actions/config')
    const fields = Object.keys((read?.body as {data: Record<string, unknown>}).data)
    const declared = Object.keys(config.ci.config)
    expect(fields.filter(field => !declared.includes(field))).toEqual(['status'])
    expect(declared.filter(field => !fields.includes(field))).toEqual([])
    expect((read?.body as {data: {status: string}}).data.status).toBe('valid')
  })
})
