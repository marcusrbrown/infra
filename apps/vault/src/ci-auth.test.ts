import type {CiApplyIo} from './ci-auth'
import type {BaoApi, BaoReply} from './configure'

import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {policyPaths} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {describe, expect, it} from 'bun:test'
import {sampleCiRole} from './__fixtures__/ci-sample'
import {
  applyCiAuth,
  CI_ROLE_FIELDS,
  ciPolicies,
  ciRecordsFor,
  ciRoleProblems,
  disableCiRoles,
  loadCiConfiguration,
  renderCiPolicy,
  sameIdentity,
  validateCiConfiguration,
} from './ci-auth'
import {loadConfiguration} from './configure'

type Rec = Record<string, unknown>

/** The apps with a shipped CI role: each joins in the change that moves its deploy to the store. */
const MIGRATED = ['broker', 'cliproxy', 'dashboard', 'gateway', 'keeweb', 'traces', 'umami', 'vpn']
const base = loadConfiguration()
const manifest = base.inputs
const shipped = loadCiConfiguration(new URL('../config', import.meta.url).pathname)
/** The mount file with no role: the rules are tried on candidates below, and the shipped role has its own test. */
const ci = {...shipped, roles: {}}
const role = (patch: Rec = {}, claims: Rec = {}): Rec => {
  const sample = sampleCiRole('umami', ci.audience, manifest)
  return {...sample, ...patch, bound_claims: {...(sample.bound_claims as Rec), ...claims}}
}
const problems = (candidate: Rec): string[] => ciRoleProblems('umami', candidate, ci.audience, manifest)

describe('loadCiConfiguration', () => {
  it('reads the mount file, the dedicated audience, and the roles of the migrated apps, never a policy', () => {
    expect(shipped.mount).toEqual({type: 'jwt', description: 'GitHub Actions deploy jobs'})
    expect(shipped.audience).toBe('https://vault.fro.bot/github-actions')
    expect(Object.keys(shipped.roles).toSorted()).toEqual(MIGRATED)
    expect('policies' in shipped).toBe(false)
    expect(shipped.config.bound_issuer).toBe('https://token.actions.githubusercontent.com')
  })

  it('is part of the loaded configuration, and the checked-in files pass every rule', () => {
    expect(base.ci.audience).toBe(shipped.audience)
    expect(() => validateCiConfiguration(shipped, manifest)).not.toThrow()
  })

  it('generates a policy from the manifest for each shipped role: its records and revoke-self, nothing else', () => {
    expect(Object.keys(ciPolicies(shipped, manifest)).toSorted()).toEqual(MIGRATED)
    for (const app of MIGRATED) {
      expect(policyPaths(renderCiPolicy(manifest, app)).map(entry => entry.path)).toEqual([
        ...ciRecordsFor(manifest, app).map(record => `kv/data/${record}`),
        'auth/token/revoke-self',
      ])
    }
  })
})

describe('the mount file', () => {
  const withConfig = (patch: Rec) => ({...ci, config: {...ci.config, ...patch}})

  it('refuses anything that moves the trust root: another issuer, a pinned key, a JWKS URL, a custom CA, a default role', () => {
    for (const patch of [
      {oidc_discovery_url: 'https://token.example.test'},
      {bound_issuer: 'https://token.example.test'},
      {jwt_validation_pubkeys: ['-----BEGIN PUBLIC KEY-----']},
      {jwks_url: 'https://example.test/jwks'},
      {jwks_ca_pem: 'pem'},
      {oidc_discovery_ca_pem: 'pem'},
      {default_role: 'umami'},
      {jwt_supported_algs: ['RS256', 'none']},
    ]) {
      expect(() => validateCiConfiguration(withConfig(patch), manifest), JSON.stringify(patch)).toThrow('config.')
    }
  })

  it('refuses a secret in the file, a mount that is not jwt, and an audience that is not an https URL', () => {
    expect(() => validateCiConfiguration(withConfig({oidc_client_secret: 'x'}), manifest)).toThrow('no secret')
    expect(() => validateCiConfiguration({...ci, mount: {...ci.mount, type: 'oidc'}}, manifest)).toThrow('jwt')
    for (const audience of ['', 'vault', 'http://vault.fro.bot', 'https://*.fro.bot']) {
      expect(() => validateCiConfiguration({...ci, audience}, manifest), audience).toThrow('audience')
    }
  })
})

describe('a CI role', () => {
  it('passes with every bound claim, exact values, and the token limits', () => {
    expect(problems(role())).toEqual([])
  })

  it('declares every field the store reads back', () => {
    for (const field of CI_ROLE_FIELDS) {
      const {[field]: _removed, ...rest} = role()
      expect(problems(rest).join('\n'), field).toContain(`${field} is not declared`)
    }
  })

  it('fails without any one of the bound claims', () => {
    const claims = role().bound_claims as Rec
    for (const name of Object.keys(claims)) {
      const {[name]: _removed, ...rest} = claims
      expect(problems({...role(), bound_claims: rest}).join('\n'), name).toContain(`bound_claims is missing ${name}`)
    }
  })

  it('fails on a glob or pattern character in a bound claim, and on glob matching', () => {
    for (const [name, value] of [
      ['repository_id', '10*'],
      ['environment', 'um*'],
      ['job_workflow_ref', 'a/b/.github/workflows/deploy-*.yaml@refs/heads/main'],
      ['workflow_ref', '*/*/.github/workflows/deploy.yaml@refs/heads/main'],
      ['event_name', ['push', 'work*']],
    ] as const) {
      expect(problems(role({}, {[name]: value})).join('\n'), name).toMatch(/glob|pattern|must/)
    }
    expect(problems(role({bound_claims_type: 'glob'})).join('\n')).toContain('bound_claims_type')
  })

  it('pins the numeric IDs, main, protection, the router, and the router events', () => {
    expect(problems(role({}, {repository_id: 'marcusrbrown/infra'})).join('\n')).toContain('numeric')
    expect(problems(role({}, {repository_owner_id: 'marcusrbrown'})).join('\n')).toContain('numeric')
    expect(problems(role({}, {ref: 'refs/heads/feature'})).join('\n')).toContain('refs/heads/main')
    expect(problems(role({}, {ref_protected: 'false'})).join('\n')).toContain('ref_protected')
    expect(
      problems(role({}, {workflow_ref: 'marcusrbrown/infra/.github/workflows/other.yaml@refs/heads/main'})).join('\n'),
    ).toContain('workflows/deploy.yaml')
    expect(problems(role({}, {event_name: ['push', 'pull_request']})).join('\n')).toContain('event_name')
    const router = (role().bound_claims as Rec).workflow_ref
    expect(problems(role({}, {job_workflow_ref: router})).join('\n')).toContain('apart')
    expect(
      problems(role({}, {job_workflow_ref: 'a/b/.github/workflows/deploy-umami.yaml@refs/heads/dev'})).join('\n'),
    ).toContain('job_workflow_ref')
  })

  it('normalises both workflow claims to one string before comparing: string or one-element list, callee != router', () => {
    const router = (role().bound_claims as Rec).workflow_ref as string
    for (const [callee, caller] of [
      [router, router],
      [[router], router],
      [router, [router]],
      [[router], [router]],
    ] as const) {
      expect(
        problems(role({}, {job_workflow_ref: callee, workflow_ref: caller})).join('\n'),
        JSON.stringify([callee, caller]),
      ).toContain('apart')
    }
    // The valid pair passes in every spelling: a string, or a list of one.
    const callee = (role().bound_claims as Rec).job_workflow_ref as string
    for (const [a, b] of [
      [callee, router],
      [[callee], router],
      [callee, [router]],
      [[callee], [router]],
    ] as const) {
      expect(problems(role({}, {job_workflow_ref: a, workflow_ref: b})), JSON.stringify([a, b])).toEqual([])
    }
    // Two values in either claim is not one workflow.
    expect(problems(role({}, {workflow_ref: [router, router]})).join('\n')).toContain('one exact value')
  })

  it('binds the app’s own identity: environment == app, and its own deploy-<app>.yaml in this repository', () => {
    expect(problems(role({}, {environment: 'traces'})).join('\n')).toContain('environment must be umami')
    expect(problems(role({}, {environment: ['umami']}))).toEqual([])
    const traces = 'marcusrbrown/infra/.github/workflows/deploy-traces.yaml@refs/heads/main'
    expect(problems(role({}, {job_workflow_ref: traces})).join('\n')).toContain('deploy-umami.yaml')
    expect(
      problems(
        role({}, {job_workflow_ref: 'other-org/infra/.github/workflows/deploy-umami.yaml@refs/heads/main'}),
      ).join('\n'),
    ).toContain('marcusrbrown/infra')
    expect(
      problems(role({}, {workflow_ref: 'other-org/infra/.github/workflows/deploy.yaml@refs/heads/main'})).join('\n'),
    ).toContain('marcusrbrown/infra')
    expect(
      problems(
        role({}, {job_workflow_ref: 'marcusrbrown/infra/.github/workflows/deploy-umami.yaml@refs/heads/dev'}),
      ).join('\n'),
    ).toContain('deploy-umami.yaml')
  })

  it('refuses a role copied to another app: it fails that app’s identity rules and the duplicate check', () => {
    const configured = {...ci, roles: {umami: role(), traces: role()}}
    let message = ''
    try {
      validateCiConfiguration(configured, manifest)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('roles/ci-traces.json')
    expect(message).toContain('environment must be traces')
    expect(message).toContain('same identity')
    expect(message).toContain('ci-umami.json and roles/ci-traces.json')
  })

  it('refuses two roles with the same identity even when each passes its own app’s rules', () => {
    // Make the rule's `app` check pass for both by naming the same app twice through a stubbed manifest alias is not
    // possible, so check the duplicate detector directly: the tuple ignores event_name and the app.
    expect(sameIdentity(role(), role({}, {event_name: 'push'}))).toBe(true)
    expect(sameIdentity(role(), role({}, {repository_id: '1000000009'}))).toBe(false)
    expect(sameIdentity(role(), role({}, {environment: 'traces'}))).toBe(false)
    expect(sameIdentity(role(), role({}, {environment: ['umami']}))).toBe(true)
  })

  it('bounds all three JWT leeways to 1-60 seconds: 0 is an unstated default and -1 disables them', () => {
    for (const field of ['clock_skew_leeway', 'expiration_leeway', 'not_before_leeway']) {
      for (const ok of [1, 30, 60]) expect(problems(role({[field]: ok})), `${field}=${ok}`).toEqual([])
      for (const bad of [0, -1, 61, 150, 1.5, '30', '30s', null]) {
        expect(problems(role({[field]: bad})).join('\n'), `${field}=${String(bad)}`).toContain(field)
      }
    }
    expect(problems(role({expiration_leeway: 0})).join('\n')).toContain('unstated default')
  })

  it('takes one value for every claim except the router events', () => {
    expect(problems(role({}, {environment: ['umami', 'traces']})).join('\n')).toContain('one exact value')
    expect(problems(role({}, {repository_id: ['1', '2']})).join('\n')).toContain('one exact value')
    expect(problems(role({}, {event_name: 'workflow_dispatch'}))).toEqual([])
  })

  it('refuses another audience, a subject binding, and a user claim the role does not pin', () => {
    expect(problems(role({bound_audiences: ['https://vault.fro.bot']})).join('\n')).toContain('bound_audiences')
    expect(problems(role({bound_audiences: [ci.audience, 'x']})).join('\n')).toContain('bound_audiences')
    expect(problems(role({bound_subject: 'repo:a/b:ref:refs/heads/main'})).join('\n')).toContain('bound_subject')
    expect(problems(role({user_claim: 'run_id'})).join('\n')).toContain('user_claim')
  })

  it('requires the token limits: service type, no default policy, uses = records + 1, a minute, never periodic', () => {
    expect(ciRecordsFor(manifest, 'umami')).toEqual(['config/hosts', 'umami/deploy'])
    expect(problems(role({token_type: 'batch'})).join('\n')).toContain('token_type')
    expect(problems(role({token_no_default_policy: false})).join('\n')).toContain('token_no_default_policy')
    expect(problems(role({token_policies: ['ci-umami', 'default']})).join('\n')).toContain('token_policies')
    expect(problems(role({token_policies: ['operator']})).join('\n')).toContain('token_policies')
    expect(problems(role({token_num_uses: 0})).join('\n')).toContain('token_num_uses must be 3')
    expect(problems(role({token_num_uses: 5})).join('\n')).toContain('token_num_uses must be 3')
    expect(problems(role({token_period: 3600})).join('\n')).toContain('token_period')
    for (const field of ['token_ttl', 'token_max_ttl', 'token_explicit_max_ttl']) {
      expect(problems(role({[field]: 0})).join('\n'), field).toContain(field)
      expect(problems(role({[field]: '1h'})).join('\n'), field).toContain(field)
      expect(problems(role({[field]: 60})), field).toEqual([])
    }
    expect(problems(role({token_bound_cidrs: ['10.0.0.0/8']})).join('\n')).toContain('token_bound_cidrs')
    expect(problems(role({token_policies_template_claims: true})).join('\n')).toContain('template')
  })

  it('refuses a role for an app no manifest record names as a CI reader', () => {
    expect(ciRoleProblems('vault', role(), ci.audience, manifest).join('\n')).toContain('ci:vault')
  })

  it('is refused by validateCiConfiguration when its audience or claims are wrong, and passes when they are right', () => {
    const configured = {...ci, roles: {umami: role()}}
    expect(() => validateCiConfiguration(configured, manifest)).not.toThrow()
    expect(() =>
      validateCiConfiguration({...configured, roles: {umami: role({}, {ref: 'refs/heads/x'})}}, manifest),
    ).toThrow('refs/heads/main')
  })
})

describe('a generated CI policy', () => {
  const rendered = renderCiPolicy(manifest, 'umami')

  it('is read on exactly the records the manifest names for ci:<app>, and update on revoke-self', () => {
    expect(ciRecordsFor(manifest, 'umami')).toEqual(['config/hosts', 'umami/deploy'])
    expect(policyPaths(rendered)).toEqual([
      {path: 'kv/data/config/hosts', capabilities: ['read']},
      {path: 'kv/data/umami/deploy', capabilities: ['read']},
      {path: 'auth/token/revoke-self', capabilities: ['update']},
    ])
  })

  it('names the shared records the manifest gives the app, and no record of another app or a provision record', () => {
    const broker = policyPaths(renderCiPolicy(manifest, 'broker')).map(entry => entry.path)
    expect(broker).toEqual([
      'kv/data/broker/deploy',
      'kv/data/config/hosts',
      'kv/data/shared/cliproxy-management',
      'auth/token/revoke-self',
    ])
    for (const app of ['umami', 'broker', 'dashboard', 'gateway', 'traces', 'vpn', 'cliproxy', 'keeweb']) {
      const paths = policyPaths(renderCiPolicy(manifest, app)).map(entry => entry.path)
      expect(
        paths.filter(path => path.endsWith('/provision')),
        app,
      ).toEqual([])
      expect(
        paths.filter(path => path.includes('*')),
        app,
      ).toEqual([])
      expect(
        paths.filter(path => path.startsWith('kv/')),
        app,
      ).toEqual(ciRecordsFor(manifest, app).map(record => `kv/data/${record}`))
    }
  })

  it('follows the manifest: a record given to ci:umami appears, and one taken away goes', () => {
    const widened = {
      ...manifest,
      records: {...manifest.records, 'dashboard/deploy': {readers: ['operator', 'ci:dashboard', 'ci:umami']}},
    }
    expect(policyPaths(renderCiPolicy(widened, 'umami')).map(entry => entry.path)).toEqual([
      'kv/data/config/hosts',
      'kv/data/dashboard/deploy',
      'kv/data/umami/deploy',
      'auth/token/revoke-self',
    ])
    const narrowed = {...manifest, records: {...manifest.records, 'umami/deploy': {readers: ['operator']}}}
    expect(policyPaths(renderCiPolicy(narrowed, 'umami')).map(entry => entry.path)).toEqual([
      'kv/data/config/hosts',
      'auth/token/revoke-self',
    ])
  })

  it('is made for each role file and no other app: ciPolicies', () => {
    expect(ciPolicies(ci, manifest)).toEqual({})
    const configured = {...ci, roles: {umami: role(), traces: sampleCiRole('traces', ci.audience, manifest)}}
    expect(Object.keys(ciPolicies(configured, manifest))).toEqual(['umami', 'traces'])
    expect(ciPolicies(configured, manifest).umami).toBe(rendered)
  })

  it('is never read from a file: a hand-written policies/ci-<app>.hcl is refused, so it cannot be mistaken for the policy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-config-'))
    try {
      mkdirSync(join(dir, 'auth'))
      mkdirSync(join(dir, 'policies'))
      writeFileSync(
        join(dir, 'auth', 'github-actions.json'),
        JSON.stringify({mount: {type: 'jwt', description: 'x'}, audience: ci.audience, config: ci.config}),
      )
      expect(() => loadCiConfiguration(dir)).not.toThrow()
      writeFileSync(join(dir, 'policies', 'ci-umami.hcl'), 'path "kv/data/*" {\n  capabilities = ["read"]\n}\n')
      expect(() => loadCiConfiguration(dir)).toThrow('generated from the manifest')
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe('applyCiAuth: a stored role that the files do not declare', () => {
  const io = (keys: string[], deleted: string[]): CiApplyIo => ({
    read: async (path: string) => {
      if (path === 'auth/github-actions/cel/role' || path === 'sys/policies/acl') return undefined
      return path === 'auth/github-actions/role' ? {keys} : {}
    },
    write: async (_label, method, path) => {
      if (method === 'DELETE') deleted.push(path.split('/').at(-1) ?? '')
    },
    reconcile: () => true,
    samePolicy: () => true,
    log: () => {},
  })

  it('deletes a role named like an Object.prototype member: `constructor`, `toString`, `__proto__`', async () => {
    const deleted: string[] = []
    await applyCiAuth(ci, {}, io(['constructor', 'toString', 'hasOwnProperty', '__proto__'], deleted))
    expect(deleted).toEqual(['constructor', 'toString', 'hasOwnProperty', '__proto__'])
  })

  it('keeps a declared role, and fails closed on a malformed list', async () => {
    const deleted: string[] = []
    const declared = {...ci, roles: {umami: role()}}
    await applyCiAuth(declared, {}, io(['umami', 'constructor'], deleted))
    expect(deleted).toEqual(['constructor'])
    const bad: CiApplyIo = {
      ...io([], deleted),
      read: async (path: string) => {
        if (path === 'auth/github-actions/cel/role' || path === 'sys/policies/acl') return undefined
        return path === 'auth/github-actions/role' ? {keys: [7]} : {}
      },
    }
    await expect(applyCiAuth(ci, {}, bad)).rejects.toThrow('unexpected answer')
  })
})

describe('applyCiAuth: the order, and the CEL inventory', () => {
  const GENERATED = 'path "kv/data/umami/deploy" {\n  capabilities = ["read"]\n}\n'
  const declared = {...ci, roles: {umami: role()}}

  interface Harness {
    calls: string[]
    io: CiApplyIo
  }
  /** A store that holds `stored` roles, answers the CEL list as `cel`, and refuses the writes named in `refuse`. */
  function harness(
    options: {
      stored?: string[]
      cel?: Rec | undefined | 'unreadable'
      refuse?: string[]
      /** What `LIST sys/policies/acl` reads as: names, a malformed answer, or `undefined` (a 404). */
      policies?: string[] | Rec
      /** Declared roles that exist live (a role read answers); any other declared role reads as a 404. */
      live?: string[]
      /** Stored `ci-<app>` policy text by app, as `GET sys/policies/acl/ci-<app>` reads it. */
      policyText?: Record<string, string>
    } = {},
  ): Harness {
    const calls: string[] = []
    const io: CiApplyIo = {
      read: async (path: string, method = 'GET') => {
        calls.push(`${method} ${path}`)
        if (path === 'auth/github-actions/cel/role') {
          if (options.cel === 'unreadable') throw new Error('LIST auth/github-actions/cel/role -> HTTP 403')
          return 'cel' in options ? options.cel : undefined
        }
        if (path === 'auth/github-actions/role')
          return options.stored === undefined ? undefined : {keys: options.stored}
        if (path === 'sys/policies/acl')
          return Array.isArray(options.policies) ? {keys: options.policies} : options.policies
        const roleApp = /^auth\/github-actions\/role\/(.+)$/.exec(path)?.[1]
        if (roleApp !== undefined) return options.live?.includes(roleApp) === true ? {} : undefined
        const policyApp = /^sys\/policies\/acl\/ci-(.+)$/.exec(path)?.[1]
        if (policyApp !== undefined && options.policyText?.[policyApp] !== undefined) {
          return {policy: options.policyText[policyApp]}
        }
        return undefined
      },
      write: async (_label, method, path) => {
        calls.push(`${method} ${path}`)
        if (options.refuse?.includes(`${method} ${path}`)) throw new Error(`${method} ${path} -> HTTP 500`)
      },
      reconcile: () => false,
      samePolicy: (stored, wanted) => stored === wanted,
      log: () => {},
    }
    return {calls, io}
  }

  it('checks the CEL inventory, then the mount config, then the roles, and writes the policies last', async () => {
    const h = harness({stored: ['handmade']})
    await applyCiAuth(declared, {umami: GENERATED}, h.io)
    expect(h.calls).toEqual([
      'LIST auth/github-actions/cel/role',
      'GET auth/github-actions/config',
      'POST auth/github-actions/config',
      'GET auth/github-actions/role/umami',
      'GET sys/policies/acl/ci-umami',
      'POST auth/github-actions/role/umami',
      'LIST auth/github-actions/role',
      'DELETE auth/github-actions/role/handmade',
      'LIST sys/policies/acl',
      'GET sys/policies/acl/ci-umami',
      'PUT sys/policies/acl/ci-umami',
    ])
  })

  it('deletes a ci-* policy no role file declares, after the roles, never a declared or a non-CI one', async () => {
    const h = harness({
      stored: ['handmade'],
      policies: [
        'operator',
        'status',
        'snapshot',
        'default',
        'root',
        'ci-umami',
        'ci-handmade',
        'ci-gone',
        'ci-',
        'cinema',
      ],
    })
    await applyCiAuth(declared, {umami: GENERATED}, h.io)
    expect(h.calls).toEqual([
      'LIST auth/github-actions/cel/role',
      'GET auth/github-actions/config',
      'POST auth/github-actions/config',
      'GET auth/github-actions/role/umami',
      'GET sys/policies/acl/ci-umami',
      'POST auth/github-actions/role/umami',
      'LIST auth/github-actions/role',
      'DELETE auth/github-actions/role/handmade',
      'LIST sys/policies/acl',
      'DELETE sys/policies/acl/ci-handmade',
      'DELETE sys/policies/acl/ci-gone',
      'DELETE sys/policies/acl/ci-',
      'GET sys/policies/acl/ci-umami',
      'PUT sys/policies/acl/ci-umami',
    ])
  })

  it('with no role file at all, every ci-* policy goes', async () => {
    const h = harness({policies: ['operator', 'ci-umami', 'ci-traces']})
    await applyCiAuth(ci, {}, h.io)
    expect(h.calls.filter(call => call.startsWith('DELETE'))).toEqual([
      'DELETE sys/policies/acl/ci-umami',
      'DELETE sys/policies/acl/ci-traces',
    ])
  })

  it('does not delete a policy when the delete of its role failed: the role step comes first', async () => {
    const h = harness({
      stored: ['handmade'],
      policies: ['ci-handmade'],
      refuse: ['DELETE auth/github-actions/role/handmade'],
    })
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow('HTTP 500')
    expect(h.calls.filter(call => /^(?:PUT|DELETE) sys\/policies/.test(call))).toEqual([])
  })

  it('fails closed, naming the policy, when a policy delete is refused, and writes no declared policy after it', async () => {
    const h = harness({policies: ['ci-gone'], refuse: ['DELETE sys/policies/acl/ci-gone']})
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow('sys/policies/acl/ci-gone')
    expect(h.calls.filter(call => call.startsWith('PUT'))).toEqual([])
  })

  it.each([
    ['an answer with no keys', {}],
    ['keys that are not a list', {keys: 'ci-gone'}],
    ['a key that is not a string', {keys: ['ci-gone', 4]}],
  ])('fails closed, deleting no policy, when the policy list is %s', async (_name, policies) => {
    const h = harness({policies})
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow('unexpected answer')
    expect(h.calls.filter(call => call.startsWith('DELETE') || call.startsWith('PUT'))).toEqual([])
  })

  it.each([
    ['the mount config write fails', 'POST auth/github-actions/config'],
    ['the role write fails', 'POST auth/github-actions/role/umami'],
    ['the delete of an undeclared role fails', 'DELETE auth/github-actions/role/handmade'],
  ])('writes no policy at all when %s', async (_name, refused) => {
    const h = harness({stored: ['handmade'], refuse: [refused]})
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow('HTTP 500')
    expect(h.calls.filter(call => /^(?:PUT|DELETE) sys\/policies/.test(call))).toEqual([])
  })

  it('writes no policy when the role read refuses to answer, or answers a list that is not one', async () => {
    const h = harness({stored: undefined})
    h.io.read = async (path: string) => {
      h.calls.push(`GET ${path}`)
      if (path === 'auth/github-actions/role') return {keys: 'umami'}
      return undefined
    }
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow('unexpected answer')
    expect(h.calls.filter(call => /^(?:PUT|DELETE) sys\/policies/.test(call))).toEqual([])
  })

  it('leaves a current policy alone, and writes a changed one', async () => {
    const h = harness()
    const liveRead = (policy: string) => async (path: string) => {
      if (path === 'auth/github-actions/role/umami') return {}
      return path === 'sys/policies/acl/ci-umami' ? {policy} : undefined
    }
    h.io.read = liveRead(GENERATED)
    h.io.reconcile = () => true
    const writes: string[] = []
    h.io.write = async (label: string) => {
      writes.push(label)
    }
    await applyCiAuth(declared, {umami: GENERATED}, h.io)
    expect(writes).toEqual([])
    h.io.read = liveRead('old')
    await applyCiAuth(declared, {umami: GENERATED}, h.io)
    expect(writes).toEqual(['policy ci-umami'])
  })

  it('stops, before any write, on a stored CEL role: the kill switch does not cover it', async () => {
    const h = harness({cel: {keys: ['sneaky']}})
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow(/CEL role.*sneaky/s)
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow(
      'disable the auth/github-actions mount',
    )
    expect(h.calls.filter(call => !call.startsWith('LIST'))).toEqual([])
  })

  it.each([
    ['an answer with no keys', {}],
    ['keys that are not a list', {keys: 'sneaky'}],
    ['a key that is not a string', {keys: ['ok', 7]}],
    ['a null key', {keys: [null]}],
  ])('stops, before any write, when the CEL list is %s', async (_name, cel) => {
    const h = harness({cel})
    await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow(
      'disable the auth/github-actions mount',
    )
    expect(h.calls.filter(call => !call.startsWith('LIST'))).toEqual([])
  })

  it('stops, before any write, when the CEL list cannot be read, and says why', async () => {
    const h = harness({cel: 'unreadable'})
    const error = (await applyCiAuth(declared, {umami: GENERATED}, h.io).then(
      () => new Error('did not throw'),
      (error_: unknown) => error_,
    )) as Error
    expect(error.message).toContain('HTTP 403')
    expect(error.message).toContain('disable the auth/github-actions mount')
    expect(h.calls.filter(call => !call.startsWith('LIST'))).toEqual([])
  })

  it('accepts no CEL role as no CEL role: a 404 and an empty list', async () => {
    for (const cel of [undefined, {keys: []}]) {
      await applyCiAuth(declared, {umami: GENERATED}, harness({cel}).io)
    }
  })

  describe('a role that is not live yet starts with no grant', () => {
    const WIDE = 'path "kv/data/*" {\n  capabilities = ["read"]\n}\n'

    it('deletes the stored ci-<app> policy first, then creates the role, and writes the declared policy last', async () => {
      const h = harness({policyText: {umami: WIDE}})
      await applyCiAuth(declared, {umami: GENERATED}, h.io)
      expect(h.calls.filter(call => /umami/.test(call))).toEqual([
        'GET auth/github-actions/role/umami',
        'GET sys/policies/acl/ci-umami',
        'DELETE sys/policies/acl/ci-umami',
        'POST auth/github-actions/role/umami',
        'GET sys/policies/acl/ci-umami',
        'PUT sys/policies/acl/ci-umami',
      ])
    })

    it('reads, and deletes nothing, when no policy is stored for it', async () => {
      const h = harness()
      await applyCiAuth(declared, {umami: GENERATED}, h.io)
      expect(h.calls.filter(call => call.startsWith('DELETE'))).toEqual([])
    })

    it('stops before the role is created, naming the policy, when the delete is refused', async () => {
      const h = harness({policyText: {umami: WIDE}, refuse: ['DELETE sys/policies/acl/ci-umami']})
      await expect(applyCiAuth(declared, {umami: GENERATED}, h.io)).rejects.toThrow('sys/policies/acl/ci-umami')
      expect(h.calls.filter(call => call.startsWith('POST auth/github-actions/role'))).toEqual([])
      expect(h.calls.filter(call => call.startsWith('PUT'))).toEqual([])
    })

    it('keeps today’s order for a role that is already live: no pre-delete, the policy rewritten at the end', async () => {
      const h = harness({live: ['umami'], policyText: {umami: WIDE}})
      await applyCiAuth(declared, {umami: GENERATED}, h.io)
      expect(h.calls.filter(call => call.startsWith('DELETE'))).toEqual([])
      expect(h.calls.filter(call => call.includes('role/umami'))).toEqual([
        'GET auth/github-actions/role/umami',
        'POST auth/github-actions/role/umami',
      ])
      expect(h.calls.at(-1)).toBe('PUT sys/policies/acl/ci-umami')
    })
  })
})

describe('disableCiRoles: the kill switch', () => {
  const reply = (status: number, keys?: string[]): BaoReply => ({
    status,
    body: keys === undefined ? null : {data: {keys}},
  })

  it('deletes every role on the mount, confirms the list is empty, then deletes every ci-* policy, and touches nothing else', async () => {
    const calls: string[] = []
    let roles = ['umami', 'traces']
    let policies = ['operator', 'status', 'snapshot', 'ci-umami', 'ci-traces', 'ci-stale']
    const api: BaoApi = async (method, path) => {
      calls.push(`${method} ${path}`)
      if (path === 'sys/policies/acl') return reply(200, policies)
      if (method === 'LIST') return roles.length === 0 ? reply(404) : reply(200, roles)
      if (method === 'DELETE') {
        roles = roles.filter(name => `auth/github-actions/role/${name}` !== path)
        policies = policies.filter(name => `sys/policies/acl/${name}` !== path)
        return reply(204)
      }
      throw new Error(`unexpected ${method} ${path}`)
    }
    const log: string[] = []
    const result = await disableCiRoles(api, line => log.push(line))
    expect(result.deleted).toEqual(['umami', 'traces'])
    expect(result.policies).toEqual(['ci-umami', 'ci-traces', 'ci-stale'])
    expect(calls).toEqual([
      'LIST auth/github-actions/role',
      'DELETE auth/github-actions/role/umami',
      'DELETE auth/github-actions/role/traces',
      'LIST auth/github-actions/role',
      'LIST sys/policies/acl',
      'DELETE sys/policies/acl/ci-umami',
      'DELETE sys/policies/acl/ci-traces',
      'DELETE sys/policies/acl/ci-stale',
      'LIST auth/github-actions/cel/role',
    ])
    expect(policies).toEqual(['operator', 'status', 'snapshot'])
    expect(log.join('\n')).toContain('umami')
    expect(log.join('\n')).toContain('deleted ci policy ci-umami')
  })

  it('a rerun after a refused policy delete finishes the job: the roles are already gone, the policies are not', async () => {
    let refuse = true
    let policies = ['ci-umami', 'ci-traces']
    const api: BaoApi = async (method, path) => {
      if (path === 'sys/policies/acl') return reply(200, policies)
      if (method === 'LIST') return reply(404)
      if (path === 'sys/policies/acl/ci-traces' && refuse) return reply(500)
      policies = policies.filter(name => `sys/policies/acl/${name}` !== path)
      return reply(204)
    }
    await expect(disableCiRoles(api, () => {})).rejects.toThrow('ci-traces')
    refuse = false
    expect((await disableCiRoles(api, () => {})).policies).toEqual(['ci-traces'])
    expect(policies).toEqual([])
  })

  it('fails closed, naming the policy, when its delete is refused, and does not run the CEL check as a success', async () => {
    const calls: string[] = []
    const api: BaoApi = async (method, path) => {
      calls.push(`${method} ${path}`)
      if (path === 'sys/policies/acl') return reply(200, ['ci-umami'])
      if (method === 'LIST') return reply(404)
      return path === 'sys/policies/acl/ci-umami' ? reply(403) : reply(204)
    }
    const error = (await disableCiRoles(api, () => {}).then(
      () => new Error('did not throw'),
      (error_: unknown) => error_,
    )) as Error
    expect(error.message).toContain('ci-umami')
    expect(error.message).toContain('HTTP 403')
    expect(error.message).not.toContain('no new CI login')
  })

  it.each([
    ['403', {status: 403, body: null}],
    ['500', {status: 500, body: null}],
    ['a 200 with no keys', {status: 200, body: {data: {}}}],
    ['a 200 with a non-string key', {status: 200, body: {data: {keys: ['ci-a', 1]}}}],
  ] as const)('fails closed, deleting no policy, when the policy list answers %s', async (_name, listing) => {
    const calls: string[] = []
    const api: BaoApi = async (method, path) => {
      calls.push(`${method} ${path}`)
      if (path === 'sys/policies/acl') return listing
      return method === 'LIST' ? reply(404) : reply(204)
    }
    await expect(disableCiRoles(api, () => {})).rejects.toThrow('sys/policies/acl')
    expect(calls.filter(call => call.startsWith('DELETE sys/policies'))).toEqual([])
  })

  it('is a no-op on a mount with no role, and safe to run again', async () => {
    const api: BaoApi = async () => reply(404)
    expect((await disableCiRoles(api, () => {})).deleted).toEqual([])
  })

  it.each([
    ['a non-JSON body', {status: 200, body: null}],
    ['a body with no data', {status: 200, body: {}}],
    ['data with no keys', {status: 200, body: {data: {}}}],
    ['keys that are not a list', {status: 200, body: {data: {keys: 'umami'}}}],
    ['a key that is not a string', {status: 200, body: {data: {keys: ['umami', 7]}}}],
    ['a null key', {status: 200, body: {data: {keys: [null]}}}],
  ] as const)('fails closed, deleting nothing, when the first list is 200 with %s', async (_name, first) => {
    const calls: string[] = []
    const api: BaoApi = async (method, path) => {
      calls.push(`${method} ${path}`)
      return method === 'LIST' ? first : reply(204)
    }
    await expect(disableCiRoles(api, () => {})).rejects.toThrow('unexpected answer')
    expect(calls).toEqual(['LIST auth/github-actions/role'])
  })

  it.each([
    ['a non-JSON body', {status: 200, body: null}],
    ['data with no keys', {status: 200, body: {data: {}}}],
    ['a key that is not a string', {status: 200, body: {data: {keys: [7]}}}],
  ] as const)('does not call the roles deleted when the final list is 200 with %s', async (_name, last) => {
    let lists = 0
    const api: BaoApi = async method => {
      if (method !== 'LIST') return reply(204)
      lists += 1
      return lists === 1 ? reply(200, ['umami']) : last
    }
    await expect(disableCiRoles(api, () => {})).rejects.toThrow('unexpected answer')
  })

  it('accepts an empty list as empty, and a 404 as empty, in both lists', async () => {
    const empty: BaoApi = async () => reply(200, [])
    expect((await disableCiRoles(empty, () => {})).deleted).toEqual([])
    const missing: BaoApi = async () => reply(404)
    expect((await disableCiRoles(missing, () => {})).deleted).toEqual([])
  })

  it('stops on a refusal, and reports a role that is still listed afterwards', async () => {
    const refusing: BaoApi = async method => (method === 'LIST' ? reply(200, ['umami']) : reply(403))
    await expect(disableCiRoles(refusing, () => {})).rejects.toThrow('HTTP 403')
    const stuck: BaoApi = async method => (method === 'LIST' ? reply(200, ['umami']) : reply(204))
    await expect(disableCiRoles(stuck, () => {})).rejects.toThrow('could not be confirmed deleted')
    const down: BaoApi = async () => reply(503)
    await expect(disableCiRoles(down, () => {})).rejects.toThrow('HTTP 503')
  })
  describe('the CEL role inventory on the same mount', () => {
    const CEL = 'auth/github-actions/cel/role'
    /** A store with `roles` standard roles, and a CEL list that answers `cel`. */
    function store(cel: BaoReply | 'network', roles: string[] = ['umami']) {
      const calls: string[] = []
      let left = [...roles]
      const api: BaoApi = async (method, path) => {
        calls.push(`${method} ${path}`)
        if (path === 'sys/policies/acl') return reply(200, ['ci-umami'])
        if (path === CEL) {
          if (cel === 'network') throw new Error('LIST auth/github-actions/cel/role: the request to the store failed')
          return cel
        }
        if (method === 'LIST') return left.length === 0 ? reply(404) : reply(200, left)
        left = left.filter(name => `auth/github-actions/role/${name}` !== path)
        return reply(204)
      }
      return {api, calls}
    }
    const message = async (api: BaoApi, log: string[] = []): Promise<string> => {
      const error = await disableCiRoles(api, line => log.push(line)).catch((error_: unknown) => error_ as Error)
      expect(error).toBeInstanceOf(Error)
      return (error as Error).message
    }

    it('treats a 404 and a 200 with an empty list as no CEL role, and says nothing about CEL', async () => {
      for (const cel of [reply(404), reply(200, [])]) {
        const log: string[] = []
        expect((await disableCiRoles(store(cel).api, line => log.push(line))).deleted).toEqual(['umami'])
        expect(log.join('\n')).not.toContain('CEL')
      }
    })

    it('fails closed with the break-glass step on a stored CEL role, after deleting the standard roles', async () => {
      const {api, calls} = store(reply(200, ['sneaky', 'other']))
      const log: string[] = []
      const text = await message(api, log)
      expect(text).toContain('CEL')
      expect(text).toContain('sneaky, other')
      expect(text).toContain('disable the auth/github-actions mount')
      expect(text).toContain('root')
      expect(text).toContain('Deleted 1 standard role')
      expect(text).not.toContain('no new CI login')
      expect(log.join('\n')).not.toContain('no new CI login')
      expect(calls).toContain('DELETE auth/github-actions/role/umami')
      expect(calls.at(-1)).toBe(`LIST ${CEL}`)
    })

    it.each([
      ['403', reply(403)],
      ['500', reply(500)],
      ['503', reply(503)],
      ['a 200 with no body', {status: 200, body: null}],
      ['a 200 with no data', {status: 200, body: {}}],
      ['a 200 with no keys', {status: 200, body: {data: {}}}],
      ['a 200 whose keys are not a list', {status: 200, body: {data: {keys: 'sneaky'}}}],
      ['a 200 with a non-string key', {status: 200, body: {data: {keys: ['a', 3]}}}],
      ['a 204', {status: 204, body: null}],
    ] as const)('fails closed with the break-glass step when the CEL list is %s', async (_name, cel) => {
      const log: string[] = []
      const text = await message(store(cel).api, log)
      expect(text).toContain('disable the auth/github-actions mount')
      expect(text).toContain('CEL')
      expect(text).not.toContain('no new CI login')
      expect(log.join('\n')).not.toContain('no new CI login')
    })

    it('fails closed when the CEL list cannot even be asked', async () => {
      const text = await message(store('network').api)
      expect(text).toContain('disable the auth/github-actions mount')
      expect(text).not.toContain('no new CI login')
    })

    it('checks the CEL list once the standard roles are confirmed gone, never instead of that check', async () => {
      const stuck: BaoApi = async (method, path) => {
        if (path === CEL) return reply(404)
        return method === 'LIST' ? reply(200, ['umami']) : reply(204)
      }
      await expect(disableCiRoles(stuck, () => {})).rejects.toThrow('could not be confirmed deleted')
    })
  })
})
