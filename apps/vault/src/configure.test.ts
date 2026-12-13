import type {Configuration, ConfigureDeps, ConfigureInputs, TokenKind} from './configure'

import {describe, expect, it} from 'bun:test'

import {FakeOpenBao, SECRET_SEED} from './__fixtures__/fake-openbao'
import {
  applyConfiguration,
  createBaoApi,
  EXIT_TOKEN_REJECTED,
  loadConfiguration,
  RevokeOutcomeUnknownError,
  revokeRootToken,
  RevokeTokenRejectedError,
  ROLE_IGNORED_FIELDS,
  runConfigure,
  validateConfiguration,
} from './configure'

const OIDC_SECRET = 'oidc-client-secret-for-tests-only-0000000000'

const config = (): Configuration => loadConfiguration()

interface Harness {
  fake: FakeOpenBao
  log: string[]
  shown: {seed: string; uri: string}[]
  deps: ConfigureDeps
}

function harness(options: {fake?: FakeOpenBao; terminal?: boolean} = {}): Harness {
  const fake = options.fake ?? new FakeOpenBao()
  const log: string[] = []
  const shown: {seed: string; uri: string}[] = []
  const deps: ConfigureDeps = {
    api: fake.api,
    log: line => log.push(line),
    showEnrolment: enrolment => shown.push(enrolment),
    enrolmentTerminal: options.terminal ?? true,
  }
  return {fake, log, shown, deps}
}

const inputs = (overrides: Partial<ConfigureInputs> = {}): ConfigureInputs => ({
  host: 'vault.example.test',
  oidcClientSecret: OIDC_SECRET,
  ...overrides,
})

async function apply(h: Harness, kind: TokenKind, extra: Partial<ConfigureInputs> = {}, cfg = config()) {
  h.fake.issue(kind)
  return applyConfiguration(cfg, inputs(extra), kind, h.deps)
}

/** A fully configured store, reached the way production reaches it: one root run. */
async function configured(): Promise<Harness> {
  const h = harness()
  await apply(h, 'root')
  h.fake.requests.length = 0
  h.log.length = 0
  h.shown.length = 0
  return h
}

describe('loadConfiguration', () => {
  it('reads the policies, roles and host names from apps/vault/config', () => {
    const loaded = config()
    expect(Object.keys(loaded.policies).toSorted()).toEqual(['mcp-discord', 'operator', 'snapshot', 'status'])
    expect(loaded.policies.status).toContain('ssh/sign/status')
    expect(loaded.oidcRole.user_claim).toBe('/federated_claims/user_id')
    expect(loaded.hosts.VAULT_HOST).toBe('vault.fro.bot')
    expect(loaded.githubUserId).toMatch(/^\d+$/)
  })

  it('reads the operator-input manifest beside them, names only', () => {
    const {inputs} = config()
    expect(inputs.records['vpn/address']?.readers).toEqual(['operator', 'status', 'ci:vpn'])
    expect(inputs.inputs.CLIPROXY_MANAGEMENT_KEY?.record).toBe('shared/cliproxy-management')
  })
})

describe('validateConfiguration: refused before any request', () => {
  const withRole = (patch: Record<string, unknown>): Configuration => {
    const base = config()
    return {...base, oidcRole: {...base.oidcRole, ...patch}}
  }

  it('rejects an OIDC role with no GitHub-ID binding', () => {
    for (const bound of [
      {},
      {'/federated_claims/connector_id': 'github'},
      {'/federated_claims/user_id': '831617'},
      {'/federated_claims/connector_id': 'github', '/federated_claims/user_id': 'marcusrbrown'},
      {'/federated_claims/connector_id': 'github', '/federated_claims/user_id': ''},
    ]) {
      expect(() => validateConfiguration(withRole({bound_claims: bound})), JSON.stringify(bound)).toThrow(
        /GitHub user ID|connector/,
      )
    }
  })

  it('rejects a role that reads the user from a flat claim, or not as a JSON pointer', () => {
    expect(() => validateConfiguration(withRole({user_claim: 'sub'}))).toThrow('user_claim')
    expect(() => validateConfiguration(withRole({user_claim_json_pointer: false}))).toThrow('user_claim')
  })

  it('rejects a role whose scopes include offline_access, which would make Dex keep a GitHub refresh token', () => {
    expect(() => validateConfiguration(withRole({oidc_scopes: ['federated:id', 'offline_access']}))).toThrow(
      'offline_access',
    )
  })

  it('rejects a role without the federated:id scope, without which the numeric ID never reaches the token', () => {
    expect(() => validateConfiguration(withRole({oidc_scopes: []}))).toThrow('federated:id')
  })

  it('rejects a status policy that has lost any of its denied parameters', () => {
    for (const name of ['critical_options', 'extensions', 'valid_principals', 'ttl', 'key_id']) {
      const base = config()
      const weakened = base.policies.status?.replace(new RegExp(String.raw`\s*"${name}"\s*=\s*\[\]`), '') ?? ''
      expect(weakened, name).not.toBe(base.policies.status)
      expect(() => validateConfiguration({...base, policies: {...base.policies, status: weakened}}), name).toThrow(name)
    }
  })

  it('rejects host names that are not DNS names (an IP address, a key that is VPN_HOST)', () => {
    const base = config()
    expect(() => validateConfiguration({...base, hosts: {...base.hosts, GATEWAY_HOST: '203.0.113.7'}})).toThrow(
      'GATEWAY_HOST',
    )
    expect(() => validateConfiguration({...base, hosts: {...base.hosts, VPN_HOST: 'vpn.example.test'}})).toThrow(
      'VPN_HOST',
    )
  })

  it('rejects a manifest record that no policy grants, naming the record', () => {
    const base = config()
    const dropped = base.policies.operator?.replace(/path "kv\/data\/traces\/deploy" \{[^}]*\}/, '') ?? ''
    expect(dropped).not.toBe(base.policies.operator)
    expect(() => validateConfiguration({...base, policies: {...base.policies, operator: dropped}})).toThrow(
      'traces/deploy',
    )
  })

  it('rejects an operator grant that lost read, delete-capable grants, and a status grant beyond read', () => {
    const base = config()
    const noRead = base.policies.operator?.replace(
      /(path "kv\/data\/umami\/deploy" \{\s*capabilities = \[)"create", "read", "update"/,
      '$1"create", "update"',
    )
    expect(noRead).not.toBe(base.policies.operator)
    expect(() => validateConfiguration({...base, policies: {...base.policies, operator: noRead ?? ''}})).toThrow('read')
    const deletable = base.policies.operator?.replace(
      /(path "kv\/data\/umami\/deploy" \{\s*capabilities = \["create", "read", "update")/,
      '$1, "delete"',
    )
    expect(() => validateConfiguration({...base, policies: {...base.policies, operator: deletable ?? ''}})).toThrow(
      'delete',
    )
    const wideStatus = `${base.policies.status}\npath "kv/data/umami/deploy" {\n  capabilities = ["read"]\n}\n`
    expect(() => validateConfiguration({...base, policies: {...base.policies, status: wideStatus}})).toThrow(
      'umami/deploy',
    )
  })

  it('rejects a host name hosts.json declares that the manifest does not, and the other way round', () => {
    const base = config()
    expect(() => validateConfiguration({...base, hosts: {...base.hosts, STRAY_HOST: 'stray.example.test'}})).toThrow(
      'STRAY_HOST',
    )
    const {GATEWAY_HOST: _removed, ...fewer} = base.hosts
    expect(() => validateConfiguration({...base, hosts: fewer})).toThrow('GATEWAY_HOST')
  })

  it('accepts the checked-in configuration', () => {
    expect(() => validateConfiguration(config())).not.toThrow()
  })
})

describe('applyConfiguration: the first run, with the init root token', () => {
  it('applies everything on a fresh store, enrols the operator once, and leaves the root token valid', async () => {
    const h = harness()
    const result = await apply(h, 'root')

    expect(h.fake.authMounts.get('oidc/')?.type).toBe('oidc')
    expect(h.fake.mounts.get('ssh/')?.type).toBe('ssh')
    expect(h.fake.mounts.get('kv/')).toMatchObject({type: 'kv', options: {version: '2'}})
    expect([...h.fake.policies.keys()].toSorted()).toEqual(['mcp-discord', 'operator', 'snapshot', 'status'])
    expect(h.fake.oidcConfig).toMatchObject({
      oidc_discovery_url: 'https://vault.example.test/dex',
      oidc_client_id: 'openbao',
      oidc_client_secret: OIDC_SECRET,
      default_role: 'operator',
    })
    expect(h.fake.oidcRole).toMatchObject({user_claim: '/federated_claims/user_id', user_claim_json_pointer: true})
    expect(h.fake.caPublicKey).toStartWith('ssh-ed25519 ')
    expect([...h.fake.sshRoles.keys()].toSorted()).toEqual(['operator', 'status'])
    expect([...h.fake.tokenRoles.keys()].toSorted()).toEqual(['mcp-discord', 'snapshot', 'status'])
    expect(h.fake.hosts).toMatchObject({VAULT_HOST: 'vault.fro.bot'})
    expect(result.enrolled).toBe(true)
    // Revoking it is a separate step (`--revoke-root`), taken once a login with the TOTP code works.
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('tells the operator that the root token stays valid and how it is revoked', async () => {
    const h = harness()
    await apply(h, 'root')
    const text = h.log.join('\n')
    expect(text).toContain('--revoke-root')
    expect(text).toMatch(/root token (is|stays) (still )?valid|has not been revoked/i)
    expect(text).toContain('infra login')
  })

  it('enforces TOTP login MFA on the OIDC mount, and the operator entity carries the bound GitHub ID as its alias', async () => {
    const h = harness()
    await apply(h, 'root')
    const method = [...h.fake.totpMethods.keys()][0]
    expect(h.fake.enforcement).toEqual({
      mfa_method_ids: [method],
      auth_method_accessors: [h.fake.authMounts.get('oidc/')?.accessor],
    })
    expect(h.fake.alias).toEqual({name: config().githubUserId, canonicalId: h.fake.entity?.id ?? 'missing'})
  })

  it('verifies the audit device before it writes anything', async () => {
    const h = harness({fake: new FakeOpenBao({auditDevices: []})})
    await expect(apply(h, 'root')).rejects.toThrow(/audit device "file"/)
    expect(h.fake.writes).toEqual([])
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('fails when the declared audit device is a different device, not the file one', async () => {
    const h = harness({fake: new FakeOpenBao({auditDevices: ['syslog/']})})
    await expect(apply(h, 'root')).rejects.toThrow(/audit device "file"/)
    expect(h.fake.writes).toEqual([])
  })

  it('refuses a store that is sealed, before anything else', async () => {
    const fake = new FakeOpenBao()
    fake.sealed = true
    const h = harness({fake})
    await expect(apply(h, 'root')).rejects.toThrow(/sealed/)
    expect(fake.requests.map(request => request.path)).toEqual(['sys/health'])
  })

  it('refuses before any write when the enrolment could not be shown, because the seed appears once', async () => {
    const h = harness({terminal: false})
    await expect(apply(h, 'root')).rejects.toThrow(/terminal/)
    expect(h.fake.requests).toEqual([])
    expect(h.shown).toEqual([])
  })

  it('refuses without an OIDC client secret, before any write', async () => {
    const h = harness()
    h.fake.issue('root')
    await expect(applyConfiguration(config(), inputs({oidcClientSecret: undefined}), 'root', h.deps)).rejects.toThrow(
      'VAULT_OIDC_CLIENT_SECRET',
    )
    expect(h.fake.requests).toEqual([])
  })

  it('refuses a token that is not the kind the caller says, and the other way round, without a write', async () => {
    const operator = harness()
    operator.fake.issue('operator')
    await expect(applyConfiguration(config(), inputs(), 'root', operator.deps)).rejects.toThrow(/not a root token/)
    expect(operator.fake.writes).toEqual([])

    const root = harness()
    root.fake.issue('root')
    await expect(applyConfiguration(config(), inputs(), 'operator', root.deps)).rejects.toThrow(/root token/)
    expect(root.fake.writes).toEqual([])
    expect(root.fake.tokenRevoked).toBe(false)
  })
})

describe('applyConfiguration: the seed', () => {
  it('is handed to the display once, and appears in no log line and no request', async () => {
    const h = harness()
    await apply(h, 'root')
    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]?.seed).toBe(SECRET_SEED)
    expect(h.shown[0]?.uri).toStartWith('otpauth://totp/')
    expect(h.shown[0]?.uri).toContain(`secret=${SECRET_SEED}`)
    expect(h.log.join('\n')).not.toContain(SECRET_SEED)
    expect(h.log.join('\n')).not.toContain('otpauth')
    expect(h.log.join('\n')).not.toContain('barcode')
    expect(h.fake.transcript()).not.toContain(SECRET_SEED)
  })

  it('is never written anywhere else: the only write that carries it is the display', async () => {
    const h = harness()
    await apply(h, 'root')
    expect(JSON.stringify(h.fake.hosts)).not.toContain(SECRET_SEED)
    for (const stored of [h.fake.oidcConfig, h.fake.oidcRole, h.fake.enforcement, ...h.fake.sshRoles.values()]) {
      expect(JSON.stringify(stored)).not.toContain(SECRET_SEED)
    }
  })

  it('is not shown again when the entity already has one, and the run goes on', async () => {
    const h = await configured()
    await apply(h, 'root')
    expect(h.shown).toEqual([])
    expect(h.log.join('\n')).toContain('already enrolled; if you never received the seed, run --reenrol')
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('stops, and does not revoke the root token, on an answer that is not an otpauth URL', async () => {
    const h = harness()
    h.fake.generateReply = {status: 200, body: {data: {url: 'https://example.test/not-otpauth?secret=AAAA'}}}
    await expect(apply(h, 'root')).rejects.toThrow(/enrolment/)
    expect(h.shown).toEqual([])
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('stops on a 200 that has neither a secret nor the already-enrolled warning', async () => {
    const h = harness()
    h.fake.generateReply = {status: 200, body: {data: null, warnings: ['something else']}}
    await expect(apply(h, 'root')).rejects.toThrow(/enrolment/)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('stops on any other refusal of the enrolment', async () => {
    const h = harness()
    h.fake.generateReply = {status: 400, body: {errors: ['method not found']}}
    await expect(apply(h, 'root')).rejects.toThrow(/enrol/)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('enrols last: a failure earlier leaves no seed behind', async () => {
    const h = harness()
    h.fake.fail.set('POST ssh/roles/status', 500)
    await expect(apply(h, 'root')).rejects.toThrow()
    expect(h.fake.totpEnrolled).toBe(false)
    expect(h.shown).toEqual([])
  })
})

describe('applyConfiguration: a root run never revokes', () => {
  it('sends no revoke request on a fresh store, on a configured one, or with --reenrol', async () => {
    const fresh = harness()
    await apply(fresh, 'root')
    const configuredStore = await configured()
    await apply(configuredStore, 'root')
    const reenrol = await configured()
    await apply(reenrol, 'root', {reenrol: true})
    for (const h of [fresh, configuredStore, reenrol]) {
      expect(h.fake.requests.some(request => request.path === 'auth/token/revoke-self')).toBe(false)
      expect(h.fake.tokenRevoked).toBe(false)
    }
  })

  it('does not revoke when a configuration step failed either', async () => {
    const h = harness()
    h.fake.fail.set('PUT sys/policies/acl/operator', 500)
    await expect(apply(h, 'root')).rejects.toThrow('sys/policies/acl/operator')
    expect(h.fake.requests.some(request => request.path === 'auth/token/revoke-self')).toBe(false)
  })
})

describe('revokeRootToken: the separate step', () => {
  const rootStore = () => {
    const fake = new FakeOpenBao()
    fake.issue('root')
    const log: string[] = []
    return {fake, log, run: () => revokeRootToken(fake.api, line => log.push(line))}
  }

  it('looks the token up, revokes it with revoke-self, and confirms a 403 with the same token, doing nothing else', async () => {
    const {fake, log, run} = rootStore()
    await run()
    expect(fake.requests.map(request => `${request.method} ${request.path}`)).toEqual([
      'GET auth/token/lookup-self',
      'POST auth/token/revoke-self',
      'LIST sys/policies/acl',
    ])
    expect(fake.tokenRevoked).toBe(true)
    expect(log.join('\n')).toContain('403')
    expect(fake.writes).toEqual([])
  })

  it('refuses a token that is not a root token, says it is valid but not root, and sends no revoke', async () => {
    const {fake, run} = rootStore()
    fake.issue('operator')
    const error = await run().catch((error_: unknown) => error_)
    expect(error).not.toBeInstanceOf(RevokeOutcomeUnknownError)
    expect((error as Error).message).toMatch(/valid but is not a root token/)
    expect(fake.requests.some(request => request.path === 'auth/token/revoke-self')).toBe(false)
    expect(fake.tokenRevoked).toBe(false)
  })

  it('rejects a token the lookup answers 403 for, with the fixed line, and sends no revoke: a 403 proves nothing about the real token', async () => {
    const {fake, log, run} = rootStore()
    fake.tokenRevoked = true
    const error = await run().catch((error_: unknown) => error_)
    expect(error).toBeInstanceOf(RevokeTokenRejectedError)
    expect((error as Error).message).toBe(
      'the supplied token was rejected (HTTP 403); no revoke was sent. If it is the root token from the offline kit, it is already revoked; if you may have mistyped it, run this again.',
    )
    expect(log).toEqual([])
    expect(fake.requests.map(request => `${request.method} ${request.path}`)).toEqual(['GET auth/token/lookup-self'])
  })

  it('a retry after a lost revoke response ends in the rejected line, not in success, and sends no revoke', async () => {
    const {fake, log, run} = rootStore()
    fake.loseResponse.add('POST auth/token/revoke-self')
    await expect(run()).rejects.toBeInstanceOf(RevokeOutcomeUnknownError)
    expect(fake.tokenRevoked).toBe(true)
    fake.loseResponse.clear()
    fake.requests.length = 0
    log.length = 0
    const error = await run().catch((error_: unknown) => error_)
    expect(error).toBeInstanceOf(RevokeTokenRejectedError)
    expect((error as Error).message).toContain('the supplied token was rejected (HTTP 403)')
    expect(log).toEqual([])
    expect(fake.requests.map(request => `${request.method} ${request.path}`)).toEqual(['GET auth/token/lookup-self'])
  })

  it('a retry after a lost revoke response that was NOT applied completes the revoke and confirms the 403', async () => {
    const {fake, log, run} = rootStore()
    fake.fail.set('POST auth/token/revoke-self', 502)
    await expect(run()).rejects.toBeInstanceOf(RevokeOutcomeUnknownError)
    expect(fake.tokenRevoked).toBe(false)
    fake.fail.clear()
    log.length = 0
    await run()
    expect(fake.tokenRevoked).toBe(true)
    expect(log.join('\n')).toContain('the root token is revoked: a follow-up request with it got HTTP 403')
  })

  it('reports an unknown state, exit class 3, when the lookup is lost or answers neither 200 nor 403, and sends no revoke', async () => {
    for (const arrange of [
      (fake: FakeOpenBao) => fake.loseResponse.add('GET auth/token/lookup-self'),
      (fake: FakeOpenBao) => fake.fail.set('GET auth/token/lookup-self', 500),
      (fake: FakeOpenBao) => fake.fail.set('GET auth/token/lookup-self', 502),
    ]) {
      const {fake, run} = rootStore()
      arrange(fake)
      const error = await run().catch((error_: unknown) => error_)
      expect(error).toBeInstanceOf(RevokeOutcomeUnknownError)
      expect((error as Error).message).toMatch(/unknown/i)
      expect((error as Error).message).not.toMatch(/still valid/i)
      expect(fake.requests.some(request => request.path === 'auth/token/revoke-self')).toBe(false)
    }
  })

  it('reports an unknown state, not "still valid", when the revoke response is lost, and says to run it again', async () => {
    const {fake, run} = rootStore()
    fake.loseResponse.add('POST auth/token/revoke-self')
    const error = await run().catch((error_: unknown) => error_)
    expect(error).toBeInstanceOf(RevokeOutcomeUnknownError)
    const message = (error as Error).message
    expect(message).toMatch(/unknown/i)
    expect(message).not.toMatch(/still valid/i)
    expect(message).toContain('`bun packages/cli/src/cli.ts vault configure --revoke-root`')
    expect(message).toMatch(/completes the revoke, or reports that the supplied token was rejected/)
    expect(message).not.toMatch(/already revoked/)
  })

  it('puts no token on a command line in any revoke outcome: no curl, no header, no token variable, no token', async () => {
    const outputs: string[] = []
    const arrangements: ((fake: FakeOpenBao) => void)[] = [
      () => {},
      fake => fake.issue('operator'),
      fake => {
        fake.tokenRevoked = true
      },
      fake => fake.loseResponse.add('GET auth/token/lookup-self'),
      fake => fake.fail.set('GET auth/token/lookup-self', 500),
      fake => fake.loseResponse.add('POST auth/token/revoke-self'),
      fake => fake.fail.set('POST auth/token/revoke-self', 500),
      fake => fake.loseResponse.add('LIST sys/policies/acl'),
      fake => fake.fail.set('LIST sys/policies/acl', 502),
      fake => {
        fake.revokeIsIneffective = true
      },
    ]
    for (const arrange of arrangements) {
      const {fake, log, run} = rootStore()
      arrange(fake)
      const error = await run().catch((error_: unknown) => error_)
      outputs.push(...log, error instanceof Error ? error.message : '')
    }
    const text = outputs.join('\n')
    expect(text.length).toBeGreaterThan(200)
    expect(text).not.toMatch(/curl|X-Vault-Token|BAO_TOKEN|VAULT_TOKEN|\$TOKEN|<the root token>|bao token|--token\b/i)
    expect(text).not.toMatch(/\bs\.[\w-]{16,}/)
  })

  it('reports an unknown state when the revoke request fails with a status', async () => {
    const {fake, run} = rootStore()
    fake.fail.set('POST auth/token/revoke-self', 500)
    const error = await run().catch((error_: unknown) => error_)
    expect(error).toBeInstanceOf(RevokeOutcomeUnknownError)
    expect((error as Error).message).not.toMatch(/still valid/i)
  })

  it('reports an unknown state when the follow-up request is lost or gives a status other than 403', async () => {
    for (const arrange of [
      (fake: FakeOpenBao) => fake.loseResponse.add('LIST sys/policies/acl'),
      (fake: FakeOpenBao) => fake.fail.set('LIST sys/policies/acl', 502),
    ]) {
      const {fake, run} = rootStore()
      arrange(fake)
      const error = await run().catch((error_: unknown) => error_)
      expect(error).toBeInstanceOf(RevokeOutcomeUnknownError)
      expect((error as Error).message).not.toMatch(/still valid/i)
    }
  })

  it('fails loudly, as a revoke that did not take effect, when the token still works afterwards', async () => {
    const {fake, run} = rootStore()
    fake.revokeIsIneffective = true
    const error = await run().catch((error_: unknown) => error_)
    expect((error as Error).message).toMatch(/did not take effect/)
    expect((error as Error).message).toContain('`bun packages/cli/src/cli.ts vault configure --revoke-root`')
  })

  it('is not left holding anything secret in its messages: the server error text never reaches them', async () => {
    const {fake, run} = rootStore()
    fake.failWith.set('POST auth/token/revoke-self', {status: 500, body: {errors: ['SENTINEL-LEAK-REVOKE']}})
    const error = await run().catch((error_: unknown) => error_)
    expect((error as Error).message).not.toContain('SENTINEL-LEAK-REVOKE')
    expect((error as Error).message).toContain('POST auth/token/revoke-self')
    expect((error as Error).message).toContain('500')
  })
})

async function collect(): Promise<string> {
  const out: string[] = []
  const capture = async (
    arrange: (fake: FakeOpenBao) => void,
    kind: 'root' | 'operator',
    extra: Partial<ConfigureInputs> = {},
  ) => {
    const h = harness()
    arrange(h.fake)
    h.fake.issue(kind)
    const error = await applyConfiguration(config(), inputs(extra), kind, h.deps).catch((error_: unknown) => error_)
    out.push(...h.log, error instanceof Error ? error.message : '')
  }
  await capture(() => {}, 'root')
  await capture(() => {}, 'operator')
  await capture(fake => fake.loseResponse.add('POST identity/mfa/method/totp/admin-generate'), 'root')
  await capture(
    fake => fake.failWith.set('POST identity/mfa/method/totp/admin-generate', {status: 500, body: {errors: ['x']}}),
    'root',
  )
  await capture(fake => fake.fail.set('POST identity/mfa/method/totp/admin-destroy', 500), 'root', {reenrol: true})
  await capture(fake => (fake.generateReply = {status: 200, body: {data: {url: 'https://x.test/'}}}), 'root', {
    reenrol: true,
  })
  await capture(() => {}, 'root', {reenrol: true})
  for (const arrange of [
    (fake: FakeOpenBao) => {
      fake.tokenRevoked = true
    },
    (fake: FakeOpenBao) => fake.issue('operator'),
    (fake: FakeOpenBao) => fake.loseResponse.add('GET auth/token/lookup-self'),
    (fake: FakeOpenBao) => fake.loseResponse.add('POST auth/token/revoke-self'),
    (fake: FakeOpenBao) => fake.fail.set('POST auth/token/revoke-self', 500),
    (fake: FakeOpenBao) => fake.loseResponse.add('LIST sys/policies/acl'),
    (fake: FakeOpenBao) => {
      fake.revokeIsIneffective = true
    },
  ]) {
    const fake = new FakeOpenBao()
    fake.issue('root')
    arrange(fake)
    const log: string[] = []
    const error = await revokeRootToken(fake.api, line => log.push(line)).catch((error_: unknown) => error_)
    out.push(...log, error instanceof Error ? error.message : '')
  }
  return out.join('\n')
}

describe('every hint names the checkout command', () => {
  const COMMAND = 'bun packages/cli/src/cli.ts vault configure'

  /** The backtick-quoted spans of a message: where the code puts a command for the operator to run. */
  const spans = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map(match => match[1] ?? '')

  it('never says `infra vault configure`, and every vault configure command in backticks is the checkout command', async () => {
    const text = await collect()
    expect(text).toContain('--revoke-root')
    expect(text).toContain('--reenrol')
    expect(text).not.toContain('infra vault configure')
    const commands = spans(text).filter(span => span.includes('vault configure'))
    expect(commands.length).toBeGreaterThan(4)
    for (const command of commands) expect(command, command).toStartWith(COMMAND)
  })

  it('no output anywhere says the root token is already revoked: only the follow-up 403 after revoke-self reports revoked', async () => {
    const text = await collect()
    expect(text).not.toContain('the root token is already revoked')
    expect(text).not.toMatch(/reports "already revoked"/)
    // The one place the words appear is the rejected line, as a condition ("if it is the root token ..., it is already revoked").
    for (const line of text.split('\n').filter(line => /already revoked/.test(line))) {
      expect(line).toContain('the supplied token was rejected (HTTP 403); no revoke was sent. If it is the root token')
    }
  })
})

describe('applyConfiguration: idempotence', () => {
  it('makes no writes on a second run with the operator token', async () => {
    const h = await configured()
    const result = await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
    expect(result.writes).toEqual([])
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('makes no writes on a second run with a recovered root token, and does not revoke it', async () => {
    const h = await configured()
    const result = await apply(h, 'root')
    expect(h.fake.writes).toEqual([])
    expect(result.writes).toEqual([])
    expect(result.enrolled).toBe(false)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('does not mistake the forms OpenBao reads durations and lists back in for drift', async () => {
    const h = await configured()
    // The fake reads ttl, max_ttl and every token_*_ttl back as seconds, and adds fields the apply never wrote.
    expect((h.fake.sshRoles.get('operator') as {ttl: string}).ttl).toBe('5m')
    await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
  })

  it('rewrites only the item that drifted', async () => {
    const h = await configured()
    h.fake.policies.set('status', 'path "kv/data/*" { capabilities = ["read"] }')
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['policy status'])
    expect(h.fake.writes).toEqual(['PUT sys/policies/acl/status'])
    expect(h.fake.policies.get('status')).toBe(config().policies.status)
  })

  it('corrects a role that someone loosened by hand', async () => {
    const h = await configured()
    const loosened = {...(h.fake.sshRoles.get('status') as Record<string, unknown>), allowed_users: '*'}
    h.fake.sshRoles.set('status', loosened)
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['ssh role status'])
    expect((h.fake.sshRoles.get('status') as {allowed_users: string}).allowed_users).toBe('infra-status')
  })

  it('compares policy text ignoring trailing whitespace', async () => {
    const h = await configured()
    h.fake.policies.set('operator', `${config().policies.operator}\n\n`)
    await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
  })
})

describe('applyConfiguration: the OIDC client config', () => {
  it('writes the client secret once, and the secret is in no log line', async () => {
    const h = harness()
    await apply(h, 'root')
    const withSecret = h.fake.requests.filter(request => JSON.stringify(request.body ?? '').includes(OIDC_SECRET))
    expect(withSecret.map(request => request.path)).toEqual(['auth/oidc/config'])
    expect(h.log.join('\n')).not.toContain(OIDC_SECRET)
  })

  it('does not rewrite it on a later run, because OpenBao cannot read the secret back', async () => {
    const h = await configured()
    await apply(h, 'operator', {oidcClientSecret: undefined})
    expect(h.fake.writes).toEqual([])
  })

  it('rewrites it when the issuer changed, and when rotation is asked for', async () => {
    const moved = await configured()
    const changed = await apply(moved, 'operator', {host: 'vault2.example.test'})
    expect(changed.writes).toEqual(['oidc config'])

    const rotated = await configured()
    const result = await apply(rotated, 'operator', {rotateOidcSecret: true})
    expect(result.writes).toEqual(['oidc config'])
  })

  it('needs the secret when it has to write the config, and says so before writing it', async () => {
    const h = await configured()
    await expect(apply(h, 'operator', {host: 'vault2.example.test', oidcClientSecret: undefined})).rejects.toThrow(
      'VAULT_OIDC_CLIENT_SECRET',
    )
    expect(h.fake.writes).toEqual([])
  })
})

describe('applyConfiguration: the OIDC client secret is needed only to write the OIDC config', () => {
  const oidcWrites = (h: Harness) =>
    h.fake.requests.filter(request => request.path === 'auth/oidc/config' && request.method !== 'GET')

  /** One drifted field each: the ones the apply declares, and the ones nobody should change by hand. */
  const DRIFTS: readonly (readonly [string, Record<string, unknown>])[] = [
    ['oidc_client_id', {oidc_client_id: 'someone-else'}],
    ['default_role', {default_role: 'other'}],
    ['oidc_discovery_url', {oidc_discovery_url: 'https://elsewhere.example.test/dex'}],
    ['oidc_discovery_ca_pem', {oidc_discovery_ca_pem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'}],
    ['jwks_url', {jwks_url: 'https://elsewhere.example.test/keys'}],
    ['bound_issuer', {bound_issuer: 'https://elsewhere.example.test'}],
    ['oidc_response_mode', {oidc_response_mode: 'form_post'}],
    ['provider_config', {provider_config: {provider: 'azure'}}],
  ]

  it('makes no write on a converged store without the secret, and treats a blank secret as no secret', async () => {
    for (const secret of [undefined, '']) {
      const h = await configured()
      const result = await apply(h, 'operator', {oidcClientSecret: secret})
      expect(result.writes, JSON.stringify(secret)).toEqual([])
      expect(h.fake.writes).toEqual([])
    }
  })

  it.each(DRIFTS)(
    'stops, with nothing written, when %s has drifted and there is no secret to repair it with',
    async (_field, patch) => {
      const h = await configured()
      h.fake.oidcConfig = {...h.fake.oidcConfig, ...patch}
      // Another drift that the apply would normally repair first: nothing may be written before the stop.
      h.fake.policies.set('status', 'path "kv/data/*" { capabilities = ["read"] }')
      await expect(apply(h, 'operator', {oidcClientSecret: undefined})).rejects.toThrow(
        /VAULT_OIDC_CLIENT_SECRET.*rerun|rerun.*VAULT_OIDC_CLIENT_SECRET/i,
      )
      expect(h.fake.writes).toEqual([])
      expect(oidcWrites(h)).toEqual([])
    },
  )

  it('says what to do, and that nothing was changed', async () => {
    const h = await configured()
    h.fake.oidcConfig = {...h.fake.oidcConfig, oidc_client_id: 'someone-else'}
    const message = await apply(h, 'operator', {oidcClientSecret: undefined}).then(
      () => '',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    expect(message).toContain('OIDC client config')
    expect(message).toContain('Nothing was changed')
    expect(message).not.toContain(OIDC_SECRET)
  })

  it.each(DRIFTS)('repairs %s in one write when the secret is given', async (field, patch) => {
    const h = await configured()
    h.fake.oidcConfig = {...h.fake.oidcConfig, ...patch}
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['oidc config'])
    const [written] = oidcWrites(h)
    expect(written?.body).toMatchObject({oidc_client_secret: OIDC_SECRET})
    expect((written?.body as Record<string, unknown>)[field]).not.toEqual(Object.values(patch)[0])
    expect((await apply(h, 'operator', {oidcClientSecret: undefined})).writes).toEqual([])
  })

  it('declares every non-secret field it writes, so none is left at whatever the store had', async () => {
    const h = harness()
    await apply(h, 'root')
    const [written] = oidcWrites(h)
    expect(Object.keys(written?.body as Record<string, unknown>).toSorted()).toEqual([
      'bound_issuer',
      'default_role',
      'jwks_ca_pem',
      'jwks_url',
      'jwt_supported_algs',
      'jwt_validation_pubkeys',
      'namespace_in_state',
      'oidc_client_id',
      'oidc_client_secret',
      'oidc_discovery_ca_pem',
      'oidc_discovery_url',
      'oidc_response_mode',
      'oidc_response_types',
      'override_allowed_server_names',
      'provider_config',
    ])
  })

  it('never writes the config with an empty secret', async () => {
    const h = await configured()
    h.fake.oidcConfig = {...h.fake.oidcConfig, oidc_client_id: 'someone-else'}
    await expect(apply(h, 'operator', {oidcClientSecret: ''})).rejects.toThrow('VAULT_OIDC_CLIENT_SECRET')
    expect(oidcWrites(h)).toEqual([])
  })

  it('still needs the secret for --root, before any request', async () => {
    for (const secret of [undefined, '']) {
      const h = harness()
      h.fake.issue('root')
      await expect(applyConfiguration(config(), inputs({oidcClientSecret: secret}), 'root', h.deps)).rejects.toThrow(
        'VAULT_OIDC_CLIENT_SECRET',
      )
      expect(h.fake.requests).toEqual([])
    }
  })

  it('needs the secret for --rotate-oidc-secret, before any request, whoever runs it', async () => {
    for (const kind of ['operator', 'root'] as const) {
      const h = await configured()
      h.fake.issue(kind)
      await expect(
        applyConfiguration(config(), inputs({oidcClientSecret: undefined, rotateOidcSecret: true}), kind, h.deps),
      ).rejects.toThrow('VAULT_OIDC_CLIENT_SECRET')
      expect(h.fake.requests, kind).toEqual([])
    }
  })
})

describe('applyConfiguration: MFA is in force before any operator login can exist', () => {
  const indexOf = (h: Harness, key: string): number =>
    h.fake.requests.findIndex(request => `${request.method} ${request.path}` === key)

  it('writes the TOTP method and the enforcement, and reads the enforcement back, before the OIDC role is written', async () => {
    const h = harness()
    await apply(h, 'root')
    const method = indexOf(h, 'POST identity/mfa/method/totp')
    const enforce = indexOf(h, 'POST identity/mfa/login-enforcement/oidc-operator')
    const readBack = h.fake.requests.findLastIndex(
      request => request.method === 'GET' && request.path === 'identity/mfa/login-enforcement/oidc-operator',
    )
    const role = indexOf(h, 'POST auth/oidc/role/operator')
    expect(method).toBeGreaterThan(-1)
    expect(method).toBeLessThan(enforce)
    expect(enforce).toBeLessThan(readBack)
    expect(readBack).toBeLessThan(role)
    expect(role).toBeGreaterThan(-1)
  })

  it('writes no OIDC role when the enforcement read-back fails', async () => {
    const h = harness()
    // The first GET is the read before the write; the second is the read-back.
    h.fake.failNth.set('GET identity/mfa/login-enforcement/oidc-operator', {nth: 2, status: 500})
    await expect(apply(h, 'root')).rejects.toThrow('identity/mfa/login-enforcement/oidc-operator')
    expect(h.fake.oidcRole).toBeUndefined()
    expect(
      h.fake.requests.some(request => request.path === 'auth/oidc/role/operator' && request.method === 'POST'),
    ).toBe(false)
  })

  it('writes no OIDC role when the enforcement was accepted and not kept, or targets another mount', async () => {
    for (const arrange of [
      (fake: FakeOpenBao) => {
        fake.dropEnforcement = true
      },
      (fake: FakeOpenBao) => {
        fake.enforcementReadsAccessor = 'auth_userpass_deadbeef'
      },
    ]) {
      const h = harness()
      arrange(h.fake)
      await expect(apply(h, 'root')).rejects.toThrow(/MFA enforcement/)
      expect(h.fake.oidcRole).toBeUndefined()
    }
  })

  it('repairs a deleted enforcement before it repairs a drifted role', async () => {
    const h = await configured()
    h.fake.enforcement = undefined
    h.fake.oidcRole = {...(h.fake.oidcRole as Record<string, unknown>), token_policies: ['default']}
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['login MFA enforcement', 'oidc role operator'])
    expect(indexOf(h, 'POST identity/mfa/login-enforcement/oidc-operator')).toBeLessThan(
      indexOf(h, 'POST auth/oidc/role/operator'),
    )
  })

  it('repairs a deleted enforcement before the OIDC role is read, and writes no role when the repair does not hold', async () => {
    const h = await configured()
    h.fake.enforcement = undefined
    h.fake.dropEnforcement = true
    h.fake.oidcRole = {...(h.fake.oidcRole as Record<string, unknown>), token_policies: ['default']}
    await expect(apply(h, 'operator')).rejects.toThrow(/MFA enforcement/)
    expect(h.fake.writes).toEqual(['POST identity/mfa/login-enforcement/oidc-operator'])
    expect(indexOf(h, 'GET auth/oidc/role/operator')).toBe(-1)
  })
})

describe('applyConfiguration: login MFA enforcement', () => {
  it('fails when the enforcement is accepted and not kept', async () => {
    const h = harness()
    h.fake.dropEnforcement = true
    await expect(apply(h, 'root')).rejects.toThrow(/MFA enforcement/)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('fails when the enforcement reads back as targeting another mount', async () => {
    const h = harness()
    h.fake.enforcementReadsAccessor = 'auth_userpass_deadbeef'
    await expect(apply(h, 'root')).rejects.toThrow(/MFA enforcement.*OIDC mount/s)
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('repairs an enforcement that targets another mount', async () => {
    const h = await configured()
    h.fake.enforcement = {mfa_method_ids: ['gone'], auth_method_accessors: ['auth_userpass_deadbeef']}
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['login MFA enforcement'])
  })

  it('updates a TOTP method whose parameters drifted, without creating a second one', async () => {
    const h = await configured()
    const [id] = [...h.fake.totpMethods.keys()]
    h.fake.totpMethods.set(id ?? '', {...(h.fake.totpMethods.get(id ?? '') as Record<string, unknown>), digits: 8})
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['totp method operator-totp'])
    expect(h.fake.totpMethods.size).toBe(1)
  })
})

describe('applyConfiguration: with the operator token', () => {
  it('fails clearly, with no write, when a mount or the CA does not exist yet: that needs the root token', async () => {
    const h = harness()
    await expect(apply(h, 'operator')).rejects.toThrow(/root token/)
    expect(h.fake.writes).toEqual([])
  })

  it('does not touch the entity, the alias or the enrolment', async () => {
    const h = await configured()
    await apply(h, 'operator')
    expect(h.fake.requests.some(request => request.path.startsWith('identity/entity'))).toBe(false)
    expect(h.fake.requests.some(request => request.path.includes('admin-generate'))).toBe(false)
  })
})

describe('applyConfiguration: the host names', () => {
  it('seeds config/hosts on a fresh store, from the checked-in names', async () => {
    const h = harness()
    await apply(h, 'root')
    expect(h.fake.hosts).toEqual(config().hosts)
  })

  it('keeps a key the operator added that the repository does not declare, and does not rewrite when nothing changed', async () => {
    const h = await configured()
    h.fake.hosts = {...config().hosts, VPN_HOST: 'set-by-the-operator'}
    await apply(h, 'operator')
    expect(h.fake.writes).toEqual([])
    expect(h.fake.hosts?.VPN_HOST).toBe('set-by-the-operator')
  })

  it('restores a declared name that was changed, and still keeps the added key', async () => {
    const h = await configured()
    h.fake.hosts = {...config().hosts, GATEWAY_HOST: 'elsewhere.example.test', VPN_HOST: 'set-by-the-operator'}
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['config/hosts'])
    expect(h.fake.hosts).toEqual({...config().hosts, VPN_HOST: 'set-by-the-operator'})
  })
})

describe('applyConfiguration: failures', () => {
  it('names the path and the status of a refused request, and never echoes what was sent', async () => {
    const h = harness()
    h.fake.fail.set('POST auth/oidc/config', 500)
    const error = await apply(h, 'root').catch((error_: unknown) => error_)
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('auth/oidc/config')
    expect(message).toContain('500')
    expect(message).not.toContain(OIDC_SECRET)
  })

  it('makes no request when the token is refused at the first lookup', async () => {
    const h = harness()
    h.fake.issue('root')
    h.fake.tokenRevoked = true
    await expect(applyConfiguration(config(), inputs(), 'root', h.deps)).rejects.toThrow(/token/)
    expect(h.fake.writes).toEqual([])
  })
})

describe('createBaoApi', () => {
  const recorder = (reply: () => Response) => {
    const seen: {url: string; method: string; headers: Headers; body: string | undefined}[] = []
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      return reply()
    }
    return {seen, fetch}
  }

  it('sends the token in a header, the body as JSON, and LIST as a GET with list=true', async () => {
    const {seen, fetch} = recorder(() => new Response(JSON.stringify({data: {keys: []}}), {status: 200}))
    const api = createBaoApi({origin: 'https://vault.example.test', token: 'tok-placeholder-0000', fetch})
    await api('LIST', 'identity/mfa/method/totp')
    await api('POST', 'sys/policies/acl/x', {policy: 'p'})
    expect(seen[0]).toMatchObject({
      url: 'https://vault.example.test/v1/identity/mfa/method/totp?list=true',
      method: 'GET',
    })
    expect(seen[0]?.headers.get('x-vault-token')).toBe('tok-placeholder-0000')
    expect(seen[1]).toMatchObject({url: 'https://vault.example.test/v1/sys/policies/acl/x', method: 'POST'})
    expect(JSON.parse(seen[1]?.body ?? '{}')).toEqual({policy: 'p'})
    expect(seen[1]?.url).not.toContain('tok-placeholder')
  })

  it('returns the status and the parsed body, and an empty body as null', async () => {
    const empty = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async () => new Response(null, {status: 204}),
    })
    expect(await empty('POST', 'x')).toEqual({status: 204, body: null})
    const refused = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async () => new Response(JSON.stringify({errors: ['permission denied']}), {status: 403}),
    })
    expect(await refused('GET', 'x')).toEqual({status: 403, body: {errors: ['permission denied']}})
  })

  it('does not follow a redirect, which would carry the token to wherever it points', async () => {
    let init: RequestInit | undefined
    const api = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async (_url, options) => {
        init = options
        return new Response(null, {status: 204})
      },
    })
    await api('GET', 'x')
    expect(init?.redirect).toBe('manual')
  })

  it('accepts https, and plain http only on loopback for a local store', () => {
    const make = (origin: string) => () => createBaoApi({origin, token: 'tok-placeholder-0000'})
    expect(make('https://vault.example.test')).not.toThrow()
    expect(make('http://127.0.0.1:8200')).not.toThrow()
    expect(make('http://localhost:8200')).not.toThrow()
    expect(make('http://vault.example.test')).toThrow('https')
    expect(make('ftp://vault.example.test')).toThrow('https')
  })

  it('reports a network failure without the token or the request body', async () => {
    const api = createBaoApi({
      origin: 'https://vault.example.test',
      token: 'tok-placeholder-0000',
      fetch: async () => {
        throw new Error('socket closed: tok-placeholder-0000')
      },
    })
    const error = await api('POST', 'auth/oidc/config', {oidc_client_secret: OIDC_SECRET}).catch(
      (error_: unknown) => error_,
    )
    expect((error as Error).message).not.toContain('tok-placeholder')
    expect((error as Error).message).not.toContain(OIDC_SECRET)
    expect((error as Error).message).toContain('auth/oidc/config')
  })
})

describe('applyConfiguration: --reenrol', () => {
  const sequence = (h: Harness): string[] =>
    h.fake.requests
      .filter(request => request.path.includes('admin-'))
      .map(request => request.path.slice(request.path.lastIndexOf('/') + 1))

  it('destroys the operator TOTP secret, then generates a new one and shows the seed once', async () => {
    const h = await configured()
    const result = await apply(h, 'root', {reenrol: true})
    expect(sequence(h)).toEqual(['admin-destroy', 'admin-generate'])
    expect(h.shown).toHaveLength(1)
    expect(result.enrolled).toBe(true)
    expect(h.fake.tokenRevoked).toBe(false)
    expect(h.log.join('\n')).not.toContain(SECRET_SEED)
  })

  it('sends the destroy with the method and the entity, and nothing else changes', async () => {
    const h = await configured()
    await apply(h, 'root', {reenrol: true})
    const destroy = h.fake.requests.find(request => request.path.endsWith('admin-destroy'))
    expect(destroy?.body).toEqual({method_id: [...h.fake.totpMethods.keys()][0], entity_id: h.fake.entity?.id})
    expect(h.fake.writes).toEqual([])
  })

  it('is for a root run only, and refuses an operator run before any request', async () => {
    const h = await configured()
    await expect(apply(h, 'operator', {reenrol: true})).rejects.toThrow(/root/)
    expect(h.fake.requests).toEqual([])
  })

  it('generates nothing, and shows no seed, when the destroy fails', async () => {
    const h = await configured()
    h.fake.fail.set('POST identity/mfa/method/totp/admin-destroy', 500)
    await expect(apply(h, 'root', {reenrol: true})).rejects.toThrow('admin-destroy')
    expect(sequence(h)).toEqual(['admin-destroy'])
    expect(h.shown).toEqual([])
  })

  it('says the old secret is gone and to run it again when the generate fails after the destroy', async () => {
    const h = await configured()
    h.fake.fail.set('POST identity/mfa/method/totp/admin-generate', 500)
    const error = await apply(h, 'root', {reenrol: true}).catch((error_: unknown) => error_)
    expect((error as Error).message).toMatch(/destroyed/)
    expect((error as Error).message).toContain('--reenrol')
    expect(h.shown).toEqual([])
  })

  it('also covers a first run whose generate response was lost: the next plain root run says to re-enrol', async () => {
    const h = harness()
    h.fake.loseResponse.add('POST identity/mfa/method/totp/admin-generate')
    await expect(apply(h, 'root')).rejects.toThrow()
    expect(h.shown).toEqual([])
    h.fake.loseResponse.clear()
    h.log.length = 0
    await apply(h, 'root')
    expect(h.shown).toEqual([])
    expect(h.log.join('\n')).toContain('already enrolled; if you never received the seed, run --reenrol')
    await apply(h, 'root', {reenrol: true})
    expect(h.shown).toHaveLength(1)
  })
})

async function failing(arrange: (h: Harness) => void, run: (h: Harness) => Promise<unknown>) {
  const h = await configured()
  arrange(h)
  const error = await run(h).catch((error_: unknown) => error_)
  expect(error).toBeInstanceOf(Error)
  const message = (error as Error).message
  expect(message).not.toContain('SENTINEL')
  expect(message).not.toContain('hunter2')
  expect(h.log.join('\n')).not.toContain('SENTINEL')
  return message
}

describe('applyConfiguration: the server error text on a secret-bearing request never reaches an error or a log', () => {
  const SENTINEL = 'SENTINEL-LEAK-7f3a hunter2 s.AAAAAAAAAAAAAAAAAAAAAAAA'
  const refusal = (status: number) => ({status, body: {errors: [SENTINEL]}})

  it('the OIDC config write: method, path, status and a vetted hint only', async () => {
    const message = await failing(
      h => {
        h.fake.failWith.set('POST auth/oidc/config', refusal(400))
        h.fake.oidcConfig = undefined
      },
      h => apply(h, 'root'),
    )
    expect(message).toContain('POST auth/oidc/config')
    expect(message).toContain('400')
    expect(message).toMatch(/Dex/)
  })

  it('the TOTP generate', async () => {
    const message = await failing(
      h => {
        h.fake.failWith.set('POST identity/mfa/method/totp/admin-generate', refusal(500))
      },
      h => apply(h, 'root', {reenrol: true}),
    )
    expect(message).toContain('admin-generate')
    expect(message).toContain('500')
  })

  it('the TOTP generate that is not the first request: a refusal on a first enrolment', async () => {
    const h = harness()
    h.fake.failWith.set('POST identity/mfa/method/totp/admin-generate', refusal(400))
    const error = await apply(h, 'root').catch((error_: unknown) => error_)
    expect((error as Error).message).not.toContain('SENTINEL')
    expect((error as Error).message).toContain('400')
  })

  it('the TOTP destroy', async () => {
    const message = await failing(
      h => {
        h.fake.failWith.set('POST identity/mfa/method/totp/admin-destroy', refusal(500))
      },
      h => apply(h, 'root', {reenrol: true}),
    )
    expect(message).toContain('admin-destroy')
    expect(message).toContain('500')
  })

  it('an ordinary write keeps its server text, which names the problem and holds no secret', async () => {
    const h = await configured()
    h.fake.policies.delete('status')
    h.fake.failWith.set('PUT sys/policies/acl/status', {status: 400, body: {errors: ['policy has a syntax error']}})
    await expect(apply(h, 'operator')).rejects.toThrow('policy has a syntax error')
  })
})

describe('applyConfiguration: every writable field of a role is compared', () => {
  it('detects and repairs drift in allowed_policies_glob, which the declaration used to omit, on the status token role', async () => {
    const h = await configured()
    h.fake.tokenRoles.set('status', {
      ...(h.fake.tokenRoles.get('status') as Record<string, unknown>),
      allowed_policies_glob: ['*'],
    })
    const result = await apply(h, 'operator')
    expect(result.writes).toEqual(['token role status'])
    expect((h.fake.tokenRoles.get('status') as {allowed_policies_glob: unknown[]}).allowed_policies_glob).toEqual([])
    h.fake.requests.length = 0
    expect((await apply(h, 'operator')).writes).toEqual([])
    expect(h.fake.writes).toEqual([])
  })

  it('detects and repairs drift in allowed_domains on an SSH role, and in disallowed_policies on a token role', async () => {
    const h = await configured()
    h.fake.sshRoles.set('operator', {
      ...(h.fake.sshRoles.get('operator') as Record<string, unknown>),
      allowed_domains: '*.example.test',
    })
    h.fake.tokenRoles.set('snapshot', {
      ...(h.fake.tokenRoles.get('snapshot') as Record<string, unknown>),
      disallowed_policies: ['x'],
    })
    expect((await apply(h, 'operator')).writes.toSorted()).toEqual(['ssh role operator', 'token role snapshot'])
    expect((await apply(h, 'operator')).writes).toEqual([])
  })

  it('detects and repairs drift in a periodic-token field of the OIDC role, which would make operator tokens renew forever', async () => {
    const h = await configured()
    h.fake.oidcRole = {...(h.fake.oidcRole as Record<string, unknown>), token_period: 3600, bound_audiences: ['x']}
    expect((await apply(h, 'operator')).writes).toEqual(['oidc role operator'])
    expect((await apply(h, 'operator')).writes).toEqual([])
  })

  it('refuses a role that reads back a field neither declared nor ignored, and writes nothing', async () => {
    const h = await configured()
    h.fake.sshRoles.set('status', {...(h.fake.sshRoles.get('status') as Record<string, unknown>), brand_new_field: 'x'})
    const error = await apply(h, 'operator').catch((error_: unknown) => error_)
    expect((error as Error).message).toContain('brand_new_field')
    expect((error as Error).message).toContain('ssh role status')
    expect(h.fake.writes).toEqual([])
  })

  it('ignores only an explicit, short list of read-only fields', () => {
    // `explicit_max_ttl` and `period` are the deprecated mirrors of the token_* fields: a real store sets and resets them
    // from those, and warns when both are written (see the integration test).
    expect(ROLE_IGNORED_FIELDS).toEqual({token: ['name', 'explicit_max_ttl', 'period']})
  })

  it('declares in the role files every field a role has that the fake reads back from the recordings', () => {
    const declared = config()
    for (const [label, role] of [
      ['ssh operator', declared.sshRoles.operator],
      ['ssh status', declared.sshRoles.status],
      ['token status', declared.tokenRoles.status],
      ['token snapshot', declared.tokenRoles.snapshot],
      ['token mcp-discord', declared.tokenRoles['mcp-discord']],
      ['oidc role', declared.oidcRole],
    ] as const) {
      expect(Object.keys(role).length, label).toBeGreaterThan(8)
    }
  })
})

describe('runConfigure: the entry point the CLI spawns', () => {
  const TOKEN = 'root-token-placeholder-0000000000'

  function main(
    options: {
      argv?: string[]
      stdin?: string
      env?: Record<string, string>
      stderrIsTty?: boolean
      fake?: FakeOpenBao
      /** Do not issue a fresh token: the store keeps the state an earlier run left (a token already revoked). */
      keepState?: boolean
    } = {},
  ) {
    const fake = options.fake ?? new FakeOpenBao()
    const out: string[] = []
    const secret: string[] = []
    const tokens: string[] = []
    const origins: string[] = []
    const run = runConfigure({
      argv: options.argv ?? ['--token-kind', 'root'],
      env: options.env ?? {VAULT_HOST: 'vault.example.test', VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET},
      readStdin: async () => options.stdin ?? `${TOKEN}\n`,
      stderrIsTty: options.stderrIsTty ?? true,
      write: line => out.push(line),
      writeSecret: text => secret.push(text),
      createApi: (origin, token) => {
        origins.push(origin)
        tokens.push(token)
        if (options.keepState !== true) fake.issue(token === TOKEN ? 'root' : 'operator')
        return fake.api
      },
    })
    return {run, fake, out, secret, tokens, origins}
  }

  it('applies with the token it read from stdin, against the validated HTTPS origin, and exits 0', async () => {
    const h = main()
    expect(await h.run).toBe(0)
    expect(h.tokens).toEqual([TOKEN])
    expect(h.origins).toEqual(['https://vault.example.test'])
    expect(h.fake.tokenRevoked).toBe(false)
  })

  it('writes the seed to the secret channel only, and tells the operator where to keep it', async () => {
    const h = main()
    await h.run
    expect(h.secret.join('')).toContain(SECRET_SEED)
    expect(h.secret.join('')).toContain('otpauth://')
    expect(h.secret.join('')).toMatch(/offline kit/i)
    expect(h.out.join('\n')).not.toContain(SECRET_SEED)
    expect(h.out.join('\n')).not.toContain(TOKEN)
    expect(h.out.join('\n')).not.toContain(OIDC_SECRET)
  })

  it('refuses a missing or unknown --token-kind, before it reads the token', async () => {
    for (const argv of [[], ['--token-kind'], ['--token-kind', 'admin'], ['--token-kind=root', '--unknown']]) {
      const h = main({argv})
      expect(await h.run, JSON.stringify(argv)).toBe(1)
      expect(h.tokens).toEqual([])
    }
  })

  it('refuses an empty stdin and a value that is not a token, without echoing it', async () => {
    for (const stdin of ['', '\n', '   \n', 'has a space in it 000000', `${TOKEN}\nsecond-line`]) {
      const h = main({stdin})
      expect(await h.run, JSON.stringify(stdin)).toBe(1)
      expect(h.tokens).toEqual([])
      expect(h.out.join('\n')).not.toContain('second-line')
    }
  })

  it('refuses an invalid VAULT_HOST before the token reaches an API client', async () => {
    const h = main({env: {VAULT_HOST: '-oProxyCommand=x', VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET}})
    expect(await h.run).toBe(1)
    expect(h.tokens).toEqual([])
    expect(h.out.join('\n')).toContain('VAULT_HOST')
  })

  it('uses the default store name when VAULT_HOST is unset', async () => {
    const h = main({env: {VAULT_OIDC_CLIENT_SECRET: OIDC_SECRET}})
    await h.run
    expect(h.origins).toEqual(['https://vault.fro.bot'])
  })

  it('refuses a malformed client secret without echoing it', async () => {
    const h = main({env: {VAULT_HOST: 'vault.example.test', VAULT_OIDC_CLIENT_SECRET: 'bad secret with spaces'}})
    expect(await h.run).toBe(1)
    expect(h.out.join('\n')).not.toContain('bad secret')
    expect(h.fake.requests).toEqual([])
  })

  it('exits 1 with the reason, and no secret in it, when the apply fails', async () => {
    const fake = new FakeOpenBao()
    fake.fail.set('POST auth/oidc/config', 500)
    const h = main({fake})
    expect(await h.run).toBe(1)
    const text = h.out.join('\n')
    expect(text).toContain('auth/oidc/config')
    for (const value of [TOKEN, OIDC_SECRET, SECRET_SEED]) expect(text).not.toContain(value)
    expect(fake.tokenRevoked).toBe(false)
  })

  it('refuses a root run when stderr is not a terminal, because the seed is shown once', async () => {
    const h = main({stderrIsTty: false})
    expect(await h.run).toBe(1)
    expect(h.fake.requests).toEqual([])
    expect(h.out.join('\n')).toMatch(/terminal/)
  })

  it('does not need a terminal for an operator run, and never enrols or revokes', async () => {
    const fake = new FakeOpenBao()
    const first = main({fake})
    await first.run
    fake.requests.length = 0
    const h = main({
      fake,
      argv: ['--token-kind', 'operator'],
      stdin: 'operator-token-placeholder-0000\n',
      stderrIsTty: false,
    })
    expect(await h.run).toBe(0)
    expect(h.secret).toEqual([])
    expect(fake.writes).toEqual([])
  })

  it('--revoke-root revokes the token, confirms a 403, needs no OIDC client secret and no terminal, and applies nothing', async () => {
    const h = main({
      argv: ['--token-kind', 'root', '--revoke-root'],
      env: {VAULT_HOST: 'vault.example.test'},
      stderrIsTty: false,
    })
    expect(await h.run).toBe(0)
    expect(h.fake.tokenRevoked).toBe(true)
    expect(h.fake.requests.map(request => `${request.method} ${request.path}`)).toEqual([
      'GET auth/token/lookup-self',
      'POST auth/token/revoke-self',
      'LIST sys/policies/acl',
    ])
    expect(h.out.join('\n')).toContain('403')
    expect(h.secret).toEqual([])
  })

  it('--revoke-root exits 3, with the unknown state and the instruction to run it again, when the revoke response is lost', async () => {
    const fake = new FakeOpenBao()
    fake.loseResponse.add('POST auth/token/revoke-self')
    const h = main({fake, argv: ['--token-kind', 'root', '--revoke-root'], stderrIsTty: false})
    expect(await h.run).toBe(3)
    const text = h.out.join('\n')
    expect(text).toMatch(/unknown/i)
    expect(text).not.toMatch(/still valid/i)
    expect(text).toContain('`bun packages/cli/src/cli.ts vault configure --revoke-root`')
    expect(text).not.toMatch(/curl|X-Vault-Token/i)
    for (const value of [TOKEN, OIDC_SECRET]) expect(text).not.toContain(value)
  })

  it('--revoke-root run again after that lost response exits 4, with the rejected line, and no revoke sent', async () => {
    const fake = new FakeOpenBao()
    fake.loseResponse.add('POST auth/token/revoke-self')
    expect(await main({fake, argv: ['--token-kind', 'root', '--revoke-root'], stderrIsTty: false}).run).toBe(3)
    fake.loseResponse.clear()
    fake.requests.length = 0
    const again = main({fake, keepState: true, argv: ['--token-kind', 'root', '--revoke-root'], stderrIsTty: false})
    expect(await again.run).toBe(EXIT_TOKEN_REJECTED)
    expect(EXIT_TOKEN_REJECTED).toBe(4)
    const text = again.out.join('\n')
    expect(text).toContain(
      'the supplied token was rejected (HTTP 403); no revoke was sent. If it is the root token from the offline kit, it is already revoked; if you may have mistyped it, run this again.',
    )
    expect(text).not.toContain('the root token is already revoked')
    expect(fake.requests.map(request => `${request.method} ${request.path}`)).toEqual(['GET auth/token/lookup-self'])
  })

  it('--revoke-root with a mistyped token that passes the shape check is rejected the same way, and the real token is untouched', async () => {
    const fake = new FakeOpenBao()
    fake.issue('root')
    const mistyped = main({
      fake,
      keepState: true,
      argv: ['--token-kind', 'root', '--revoke-root'],
      stdin: 'root-token-placeholder-0000000001\n',
      stderrIsTty: false,
    })
    fake.tokenRevoked = true // what the store says to a token it does not know
    expect(await mistyped.run).toBe(EXIT_TOKEN_REJECTED)
    expect(mistyped.out.join('\n')).toContain('the supplied token was rejected (HTTP 403)')
    expect(fake.requests.some(request => request.path === 'auth/token/revoke-self')).toBe(false)
  })

  it('--revoke-root exits 3 when the lookup fails with a server error, and sends no revoke', async () => {
    const fake = new FakeOpenBao()
    fake.fail.set('GET auth/token/lookup-self', 500)
    const h = main({fake, argv: ['--token-kind', 'root', '--revoke-root'], stderrIsTty: false})
    expect(await h.run).toBe(3)
    expect(h.out.join('\n')).toMatch(/unknown/i)
    expect(h.out.join('\n')).not.toMatch(/still valid|curl|X-Vault-Token/i)
    expect(fake.requests.some(request => request.path === 'auth/token/revoke-self')).toBe(false)
  })

  it('--revoke-root exits 1, with its own line that the token is valid but not root, for a token that is not root', async () => {
    const h = main({
      argv: ['--token-kind', 'root', '--revoke-root'],
      stdin: 'operator-token-placeholder-0000\n',
      stderrIsTty: false,
    })
    expect(await h.run).toBe(1)
    expect(h.out.join('\n')).toMatch(/valid but is not a root token/)
  })

  it('refuses --revoke-root with an operator token kind, with --reenrol and with --rotate-oidc-secret', async () => {
    for (const argv of [
      ['--token-kind', 'operator', '--revoke-root'],
      ['--token-kind', 'root', '--revoke-root', '--reenrol'],
      ['--token-kind', 'root', '--revoke-root', '--rotate-oidc-secret'],
    ]) {
      const h = main({argv, stdin: `${argv.includes('operator') ? 'operator-token-placeholder-0000' : TOKEN}\n`})
      expect(await h.run, argv.join(' ')).toBe(1)
      expect(h.fake.requests, argv.join(' ')).toEqual([])
    }
  })

  it('--reenrol on a root run destroys and regenerates, and shows the seed once on the secret channel', async () => {
    const fake = new FakeOpenBao()
    await main({fake}).run
    fake.requests.length = 0
    const h = main({fake, argv: ['--token-kind', 'root', '--reenrol']})
    expect(await h.run).toBe(0)
    expect(h.secret.join('')).toContain(SECRET_SEED)
    expect(h.secret).toHaveLength(1)
    expect(fake.tokenRevoked).toBe(false)
    expect(
      fake.requests.filter(request => request.path.includes('admin-')).map(request => request.path.split('/').pop()),
    ).toEqual(['admin-destroy', 'admin-generate'])
  })

  it('refuses --reenrol with an operator token kind, before any request', async () => {
    const h = main({argv: ['--token-kind', 'operator', '--reenrol'], stdin: 'operator-token-placeholder-0000\n'})
    expect(await h.run).toBe(1)
    expect(h.fake.requests).toEqual([])
  })

  it('a root run ends by saying the root token is still to be revoked, and how', async () => {
    const h = main()
    await h.run
    const text = h.out.join('\n')
    expect(text).toContain('`bun packages/cli/src/cli.ts vault configure --revoke-root`')
    expect(text).toContain('infra login')
  })

  it('passes --rotate-oidc-secret through', async () => {
    const fake = new FakeOpenBao()
    await main({fake}).run
    fake.requests.length = 0
    const h = main({
      fake,
      argv: ['--token-kind', 'operator', '--rotate-oidc-secret'],
      stdin: 'operator-token-placeholder-0000\n',
    })
    expect(await h.run).toBe(0)
    expect(fake.writes).toEqual(['POST auth/oidc/config'])
  })
})
