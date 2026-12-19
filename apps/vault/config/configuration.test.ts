import {
  checkManifestAgainstPolicies,
  inputsInRecord,
  parseInputManifest,
  VPN_ADDRESS_NAME,
  VPN_ADDRESS_RECORD,
} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {describe, expect, it} from 'bun:test'

import {ciRecordsFor, ciRoleProblems, renderCiPolicy} from '../src/ci-auth'
import {VAULT_DEPLOY_SECRETS} from '../src/deploy'

// The declarative store configuration: policies, roles, host names. Each assertion pins a finding of the sign-in proof
// of concept (docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md) or a decision of Unit 4, so a later
// edit cannot undo it quietly. The apply itself is tested in src/configure.test.ts.

type Rec = Record<string, unknown>

const read = (name: string): Promise<string> => Bun.file(new URL(name, import.meta.url)).text()
const readJson = async (name: string): Promise<Rec> => JSON.parse(await read(name)) as Rec

function record(value: unknown, label: string): Rec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} is not a mapping`)
  return value as Rec
}

interface PolicyPath {
  path: string
  capabilities: string[]
  /** `denied_parameters` keys with their value lists, as written. */
  denied: Record<string, string[]>
}

const noComments = (text: string): string =>
  text
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')

/** Reads the `path "..." { ... }` blocks of an ACL policy. Enough HCL for the policies in this directory. */
function policyPaths(hcl: string): PolicyPath[] {
  const text = noComments(hcl)
  const paths: PolicyPath[] = []
  const header = /path\s+"([^"]+)"\s*\{/g
  for (let match = header.exec(text); match !== null; match = header.exec(text)) {
    let depth = 1
    let index = header.lastIndex
    while (depth > 0 && index < text.length) {
      if (text[index] === '{') depth += 1
      if (text[index] === '}') depth -= 1
      index += 1
    }
    const body = text.slice(header.lastIndex, index - 1)
    const capabilities = /capabilities\s*=\s*\[([^\]]*)\]/.exec(body)?.[1] ?? ''
    const deniedBody = /denied_parameters\s*=\s*\{([^}]*)\}/.exec(body)?.[1] ?? ''
    const denied: Record<string, string[]> = {}
    for (const entry of deniedBody.matchAll(/"([^"]+)"\s*=\s*\[([^\]]*)\]/g)) {
      denied[entry[1] ?? ''] = [...(entry[2] ?? '').matchAll(/"([^"]*)"/g)].map(value => value[1] ?? '')
    }
    paths.push({
      path: match[1] ?? '',
      capabilities: [...capabilities.matchAll(/"([^"]+)"/g)].map(value => value[1] ?? ''),
      denied,
    })
    header.lastIndex = index
  }
  return paths
}

const find = (paths: PolicyPath[], path: string): PolicyPath | undefined => paths.find(entry => entry.path === path)

describe('policies/status.hcl', () => {
  it('lets a status token update ssh/sign/status and read config/hosts and the VPN address, and nothing else', async () => {
    const paths = policyPaths(await read('policies/status.hcl'))
    expect(paths.map(entry => entry.path).toSorted()).toEqual([
      'kv/data/config/hosts',
      'kv/data/vpn/address',
      'ssh/sign/status',
    ])
    expect(find(paths, 'ssh/sign/status')?.capabilities).toEqual(['update'])
    expect(find(paths, 'kv/data/config/hosts')?.capabilities).toEqual(['read'])
    expect(find(paths, 'kv/data/vpn/address')?.capabilities).toEqual(['read'])
  })

  it('reads no other record: every kv path it names is a manifest record that offers the status tier', async () => {
    const manifest = parseInputManifest(await readJson('inputs.json'))
    const offered = Object.entries(manifest.records)
      .filter(([, record]) => record.readers.includes('status'))
      .map(([path]) => `kv/data/${path}`)
      .toSorted()
    const kv = policyPaths(await read('policies/status.hcl'))
      .map(entry => entry.path)
      .filter(path => path.startsWith('kv/'))
      .toSorted()
    expect(kv).toEqual(offered)
    expect(kv).toEqual(['kv/data/config/hosts', 'kv/data/vpn/address'])
  })

  it('denies critical_options, extensions, valid_principals, ttl and key_id whatever their value (D7)', async () => {
    const signing = find(policyPaths(await read('policies/status.hcl')), 'ssh/sign/status')
    // An empty list denies the parameter at any value. A populated list would only deny those values.
    expect(signing?.denied).toEqual({
      critical_options: [],
      extensions: [],
      valid_principals: [],
      ttl: [],
      key_id: [],
    })
  })
})

describe('policies/snapshot.hcl', () => {
  it('allows reading the Raft snapshot endpoint and nothing else', async () => {
    const paths = policyPaths(await read('policies/snapshot.hcl'))
    expect(paths).toEqual([{path: 'sys/storage/raft/snapshot', capabilities: ['read'], denied: {}}])
  })
})

describe('policies/mcp-discord.hcl', () => {
  it('reads the one Discord record and nothing else: no other record, no certificate, no token', async () => {
    const paths = policyPaths(await read('policies/mcp-discord.hcl'))
    expect(paths).toEqual([{path: 'kv/data/mcp/discord', capabilities: ['read'], denied: {}}])
  })

  it('names the same record as the manifest’s service reader, and the manifest holds a dedicated credential there', async () => {
    const manifest = parseInputManifest(await readJson('inputs.json'))
    expect(manifest.records['mcp/discord']?.readers).toEqual(['operator', 'service:mcp-discord'])
    expect(inputsInRecord(manifest, 'mcp/discord').map(input => input.name)).toEqual([
      'MCP_DISCORD_GUILD_ID',
      'MCP_DISCORD_TOKEN',
    ])
    // Not the gateway bot's credential: those names live in gateway/deploy, and nothing here shares a name with them.
    for (const input of inputsInRecord(manifest, 'mcp/discord')) {
      expect(input.name).not.toBe('DISCORD_TOKEN')
      expect(input.record).not.toBe('gateway/deploy')
      expect(input.uses).toEqual(['daily:mcp-discord'])
    }
  })
})

describe('policies/operator.hcl', () => {
  it('signs only operator certificates', async () => {
    const paths = policyPaths(await read('policies/operator.hcl'))
    expect(find(paths, 'ssh/sign/operator')?.capabilities).toEqual(['update'])
    expect(find(paths, 'ssh/sign/status')).toBeUndefined()
  })

  it('reads declared secrets under per-app paths, never a wildcard over the whole mount', async () => {
    const paths = policyPaths(await read('policies/operator.hcl'))
    expect(find(paths, 'kv/data/*')).toBeUndefined()
    for (const app of ['broker', 'cliproxy', 'dashboard', 'gateway', 'keeweb', 'traces', 'umami', 'vault', 'vpn']) {
      expect(find(paths, `kv/data/${app}/*`)?.capabilities, app).toEqual(['read'])
    }
  })

  it('reads and writes the non-secret host config', async () => {
    const hosts = find(policyPaths(await read('policies/operator.hcl')), 'kv/data/config/hosts')
    expect(hosts?.capabilities.toSorted()).toEqual(['create', 'read', 'update'])
  })

  it('creates and updates each declared record by its exact path, repeats read there, and never deletes', async () => {
    const manifest = parseInputManifest(await readJson('inputs.json'))
    const paths = policyPaths(await read('policies/operator.hcl'))
    for (const record of Object.keys(manifest.records)) {
      // An exact path replaces the glob's capabilities in OpenBao, so `read` has to be on the exact block too.
      expect(find(paths, `kv/data/${record}`)?.capabilities.toSorted(), record).toEqual(['create', 'read', 'update'])
    }
    for (const entry of paths.filter(candidate => candidate.path.startsWith('kv/'))) {
      expect(entry.capabilities, entry.path).not.toContain('delete')
      expect(entry.capabilities, entry.path).not.toContain('sudo')
    }
  })

  it('writes no path the manifest does not declare: the app globs stay read-only', async () => {
    const manifest = parseInputManifest(await readJson('inputs.json'))
    const writable = policyPaths(await read('policies/operator.hcl'))
      .filter(
        entry =>
          entry.path.startsWith('kv/data/') && entry.capabilities.some(cap => cap === 'create' || cap === 'update'),
      )
      .map(entry => entry.path.slice('kv/data/'.length))
      .toSorted()
    expect(writable).toEqual(Object.keys(manifest.records).toSorted())
    for (const entry of policyPaths(await read('policies/operator.hcl')).filter(
      candidate => candidate.path.startsWith('kv/') && candidate.path.endsWith('/*'),
    )) {
      expect(entry.capabilities, entry.path).not.toContain('create')
      expect(entry.capabilities, entry.path).not.toContain('update')
    }
  })

  it('manages status, snapshot and Discord launcher tokens through their roles only', async () => {
    const paths = policyPaths(await read('policies/operator.hcl'))
    expect(find(paths, 'auth/token/create/status')?.capabilities).toEqual(['update'])
    expect(find(paths, 'auth/token/create/snapshot')?.capabilities).toEqual(['update'])
    expect(find(paths, 'auth/token/create/mcp-discord')?.capabilities).toEqual(['update'])
    for (const name of ['status', 'snapshot', 'mcp-discord']) {
      expect(find(paths, `auth/token/roles/${name}`)?.capabilities.toSorted(), name).toEqual([
        'create',
        'read',
        'update',
      ])
      expect(find(paths, `sys/policies/acl/${name}`)?.capabilities.toSorted(), name).toEqual([
        'create',
        'read',
        'update',
      ])
    }
    expect(find(paths, 'auth/token/create')).toBeUndefined()
    expect(find(paths, 'auth/token/create/*')).toBeUndefined()
  })

  it('hashes accessors for the audit search, and reads the audit device list', async () => {
    const paths = policyPaths(await read('policies/operator.hcl'))
    expect(find(paths, 'sys/audit-hash/*')?.capabilities).toEqual(['update'])
    expect(find(paths, 'sys/audit')?.capabilities).toContain('read')
  })

  it('cannot enrol, replace or destroy a TOTP secret: that stays with the root token', async () => {
    // `identity/mfa/method/totp/*` would otherwise match both admin paths. A token that could regenerate its own
    // second factor would make the factor worth nothing to anyone holding the token.
    const paths = policyPaths(await read('policies/operator.hcl'))
    expect(find(paths, 'identity/mfa/method/totp/admin-generate')?.capabilities).toEqual(['deny'])
    expect(find(paths, 'identity/mfa/method/totp/admin-destroy')?.capabilities).toEqual(['deny'])
  })

  it('has no path to the root token, raw storage, init, seal or a snapshot', async () => {
    const paths = policyPaths(await read('policies/operator.hcl'))
    for (const path of paths.map(entry => entry.path)) {
      expect(path, path).not.toMatch(/^sys\/(generate-root|raw|init|seal|unseal|rekey|storage|rotate|config)/)
      expect(path, path).not.toBe('sys/policies/acl/root')
    }
  })

  it('may sudo only where revoke-all and the audit read need it', async () => {
    const sudo = policyPaths(await read('policies/operator.hcl'))
      .filter(entry => entry.capabilities.includes('sudo'))
      .map(entry => entry.path)
      .toSorted()
    expect(sudo).toEqual([
      'auth/token/accessors',
      'sys/audit',
      'sys/auth/github-actions',
      'sys/leases/revoke-prefix/auth/github-actions',
      'sys/leases/revoke-prefix/auth/github-actions/*',
      'sys/leases/revoke-prefix/auth/oidc',
      'sys/leases/revoke-prefix/auth/oidc/*',
    ])
  })

  it('manages the GitHub Actions mount config, its roles and the ci-* policies, and cannot create the mount', async () => {
    const paths = policyPaths(await read('policies/operator.hcl'))
    expect(find(paths, 'auth/github-actions/config')?.capabilities.toSorted()).toEqual(['create', 'read', 'update'])
    expect(find(paths, 'auth/github-actions/role')?.capabilities).toEqual(['list'])
    // The CEL inventory is listed, to prove there is none, and never read, written or deleted by the operator.
    expect(find(paths, 'auth/github-actions/cel/role')?.capabilities).toEqual(['list'])
    expect(find(paths, 'auth/github-actions/cel/role/*')).toBeUndefined()
    expect(find(paths, 'auth/github-actions/cel/*')).toBeUndefined()
    // delete is the kill switch: a role is removed here, and the next `vault configure` puts it back from the files.
    expect(find(paths, 'auth/github-actions/role/*')?.capabilities.toSorted()).toEqual([
      'create',
      'delete',
      'read',
      'update',
    ])
    // delete: a role's policy goes with the role (the apply and the kill switch), and only a `ci-*` one can.
    expect(find(paths, 'sys/policies/acl/ci-*')?.capabilities.toSorted()).toEqual([
      'create',
      'delete',
      'read',
      'update',
    ])
    // The list is how the apply and the kill switch find a `ci-*` policy no role file names.
    expect(find(paths, 'sys/policies/acl')?.capabilities).toEqual(['list'])
    for (const name of ['operator', 'status', 'snapshot']) {
      expect(find(paths, `sys/policies/acl/${name}`)?.capabilities, name).not.toContain('delete')
    }
    expect(find(paths, 'sys/policies/acl/*')).toBeUndefined()
    // Mounting an auth method is a root apply: the only grant on the mount's own path is break-glass disable.
    expect(find(paths, 'sys/auth/github-actions')?.capabilities.toSorted()).toEqual(['delete', 'sudo'])
    expect(find(paths, 'sys/auth')?.capabilities).toEqual(['read'])
    expect(find(paths, 'sys/auth/*')).toBeUndefined()
  })

  it('revokes the GitHub Actions prefix as well as the OIDC one, and gives the CI policies no path through it', async () => {
    const paths = policyPaths(await read('policies/operator.hcl'))
    for (const path of [
      'sys/leases/revoke-prefix/auth/github-actions',
      'sys/leases/revoke-prefix/auth/github-actions/*',
    ]) {
      expect(find(paths, path)?.capabilities.toSorted(), path).toEqual(['sudo', 'update'])
    }
    // A CI token never carries the operator policy, and the operator policy never names a ci-<app> role as its own.
    expect(find(paths, 'auth/github-actions/login')).toBeUndefined()
  })
})

describe('auth/github-actions.json', () => {
  const file = async () => readJson('auth/github-actions.json')

  it('is the JWT mount for GitHub’s own issuer, found by discovery, with one dedicated audience', async () => {
    const {mount, config, audience} = await file()
    expect(mount).toEqual({type: 'jwt', description: 'GitHub Actions deploy jobs'})
    expect(record(config, 'config').oidc_discovery_url).toBe('https://token.actions.githubusercontent.com')
    expect(record(config, 'config').bound_issuer).toBe('https://token.actions.githubusercontent.com')
    expect(record(config, 'config').jwt_supported_algs).toEqual(['RS256'])
    // Not the human sign-in's audience, and not a bare host: a JWT minted for it is good for this store's CI mount only.
    expect(audience).toBe('https://vault.fro.bot/github-actions')
  })

  it('declares every field the store reads back, empty where nothing may be set, and no secret', async () => {
    const {config} = await file()
    expect(Object.keys(record(config, 'config')).toSorted()).toEqual([
      'bound_issuer',
      'default_role',
      'jwks_ca_pem',
      'jwks_url',
      'jwt_supported_algs',
      'jwt_validation_pubkeys',
      'namespace_in_state',
      'oidc_client_id',
      'oidc_discovery_ca_pem',
      'oidc_discovery_url',
      'oidc_response_mode',
      'oidc_response_types',
      'override_allowed_server_names',
      'provider_config',
    ])
    expect(JSON.stringify(config)).not.toMatch(/secret/)
  })

  // The apps whose deploy reads the store in CI, each with the claims a router run of its deploy job carried
  // (2026-12-15), and the records the generated policy reads: one use each, and one reserved for revoke-self.
  const CI_ROLES = {
    umami: ['config/hosts', 'umami/deploy'],
    vpn: ['vpn/address', 'vpn/deploy'],
    traces: ['config/hosts', 'traces/deploy'],
    dashboard: ['config/hosts', 'dashboard/deploy', 'shared/gateway-vpc'],
    broker: ['broker/deploy', 'config/hosts', 'shared/cliproxy-management'],
    cliproxy: ['cliproxy/deploy', 'config/hosts', 'shared/cliproxy-management'],
    gateway: ['config/hosts', 'gateway/deploy', 'shared/gateway-vpc'],
    // One record: the build step and the deploy step each log in on their own (`ci exec --command build|deploy`), and each
    // spends one read of it and the revoke-self, so the role's token covers one step with the two uses it already has.
    keeweb: ['keeweb/deploy'],
  } as const

  it('ships the CI role of each migrated app only, and never a CI policy file: a role binds claims a protected run carried, its policy is generated', async () => {
    const {readdirSync} = await import('node:fs')
    const dir = (name: string): string[] => readdirSync(new URL(name, import.meta.url).pathname)
    expect(
      dir('roles')
        .filter(name => name.startsWith('ci-'))
        .toSorted(),
    ).toEqual(
      Object.keys(CI_ROLES)
        .map(app => `ci-${app}.json`)
        .toSorted(),
    )
    expect(dir('policies').filter(name => name.startsWith('ci-'))).toEqual([])
  })

  for (const [app, records] of Object.entries(CI_ROLES)) {
    it(`binds the ${app} role to the claims a router run of the ${app} deploy job carried, and meets every rule unchanged`, async () => {
      const manifest = parseInputManifest(await readJson('inputs.json'))
      const {audience} = await file()
      const role = await readJson(`roles/ci-${app}.json`)
      expect(ciRoleProblems(app, role, String(audience), manifest)).toEqual([])
      expect(role.bound_claims).toEqual({
        repository_id: '1200110668',
        repository_owner_id: '831617',
        environment: app,
        ref: 'refs/heads/main',
        ref_protected: 'true',
        job_workflow_ref: `marcusrbrown/infra/.github/workflows/deploy-${app}.yaml@refs/heads/main`,
        workflow_ref: 'marcusrbrown/infra/.github/workflows/deploy.yaml@refs/heads/main',
        event_name: ['push', 'workflow_dispatch'],
      })
      expect(role.bound_audiences).toEqual(['https://vault.fro.bot/github-actions'])
      expect(role.token_policies).toEqual([`ci-${app}`])
    })

    it(`generates the ci-${app} policy from the manifest: ${records.join(', ')} and revoke-self`, async () => {
      const manifest = parseInputManifest(await readJson('inputs.json'))
      expect(ciRecordsFor(manifest, app)).toEqual([...records])
      const paths = policyPaths(renderCiPolicy(manifest, app))
      expect(paths.map(entry => entry.path).toSorted()).toEqual(
        [...records.map(record => `kv/data/${record}`), 'auth/token/revoke-self'].toSorted(),
      )
      // One use per record read, and one reserved for revoke-self.
      expect((await readJson(`roles/ci-${app}.json`)).token_num_uses).toBe(records.length + 1)
    })
  }

  it('names the CI readers the manifest gives each record, and no app a role could not read', async () => {
    const manifest = parseInputManifest(await readJson('inputs.json'))
    const ciReaders = new Set(
      Object.values(manifest.records).flatMap(entry => entry.readers.filter(reader => reader.startsWith('ci:'))),
    )
    expect([...ciReaders].toSorted()).toEqual([
      'ci:broker',
      'ci:cliproxy',
      'ci:dashboard',
      'ci:gateway',
      'ci:keeweb',
      'ci:traces',
      'ci:umami',
      'ci:vpn',
    ])
    // Provisioning records stay operator-only, so no CI policy can ever name one.
    for (const [path, entry] of Object.entries(manifest.records)) {
      if (path.endsWith('/provision'))
        expect(
          entry.readers.some(reader => reader.startsWith('ci:')),
          path,
        ).toBe(false)
    }
  })
})

describe('roles/oidc-operator.json', () => {
  it('binds the login to the Dex connector and the numeric GitHub user ID, by JSON pointer', async () => {
    const role = await readJson('roles/oidc-operator.json')
    expect(role.user_claim).toBe('/federated_claims/user_id')
    expect(role.user_claim_json_pointer).toBe(true)
    const bound = record(role.bound_claims, 'bound_claims')
    expect(Object.keys(bound).toSorted()).toEqual(['/federated_claims/connector_id', '/federated_claims/user_id'])
    // The login name can be renamed and reused; the numeric ID cannot.
    expect(String(bound['/federated_claims/user_id'])).toMatch(/^[1-9]\d{0,19}$/)
    expect(role.bound_claims_type).toBe('string')
  })

  it('names the connector that dex.yaml declares', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    const [connector] = dex.connectors as Rec[]
    const role = await readJson('roles/oidc-operator.json')
    expect(record(role.bound_claims, 'bound_claims')['/federated_claims/connector_id']).toBe(connector?.id)
  })

  it('asks Dex for federated:id and never offline_access, so Dex keeps no GitHub refresh token', async () => {
    const role = await readJson('roles/oidc-operator.json')
    expect(role.oidc_scopes).toEqual(['federated:id'])
    expect(JSON.stringify(role)).not.toContain('offline_access')
  })

  it('redirects only to the loopback listener Dex allows', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    const [client] = dex.staticClients as Rec[]
    const role = await readJson('roles/oidc-operator.json')
    expect(role.allowed_redirect_uris).toEqual(client?.redirectURIs)
  })

  it('issues a short-lived service token with the operator policy only', async () => {
    const role = await readJson('roles/oidc-operator.json')
    expect(role.token_policies).toEqual(['operator'])
    expect(role.token_ttl).toBe('1h')
    expect(role.token_max_ttl).toBe('8h')
    expect(role.token_type).toBe('service')
  })
})

describe('roles/mfa-totp.json', () => {
  it('is a TOTP method with a bounded number of validation attempts', async () => {
    const method = await readJson('roles/mfa-totp.json')
    expect(method.method_name).toBe('operator-totp')
    expect(method.period).toBe(30)
    expect(method.digits).toBe(6)
    expect(method.algorithm).toBe('SHA1')
    expect(method.max_validation_attempts).toBe(5)
  })
})

describe('roles/ssh-operator.json', () => {
  it('signs for the host login user only, with pty and port forwarding, for 5 minutes', async () => {
    const role = await readJson('roles/ssh-operator.json')
    expect(role.key_type).toBe('ca')
    expect(role.allow_user_certificates).toBe(true)
    expect(role.allowed_users).toBe('root')
    expect(role.default_user).toBe('root')
    expect(role.allowed_extensions).toBe('permit-pty,permit-port-forwarding')
    expect(role.default_extensions).toEqual({'permit-pty': '', 'permit-port-forwarding': ''})
    expect(role.ttl).toBe('5m')
    expect(role.max_ttl).toBe('5m')
  })

  it('lets a request choose no critical option but source-address (narrowing), and no key ID', async () => {
    // An EMPTY allowed_critical_options means "any option" in OpenBao 2.7.3: a real store signed a force-command request.
    const role = await readJson('roles/ssh-operator.json')
    expect(role.allowed_critical_options).toBe('source-address')
    expect(role.allow_user_key_ids).toBe(false)
  })

  it('puts the token display name, which carries the GitHub ID, in the key ID sshd logs', async () => {
    const role = await readJson('roles/ssh-operator.json')
    expect(role.key_id_format).toBe('infra-{{role_name}}-{{token_display_name}}')
  })
})

describe('roles/ssh-status.json', () => {
  it('signs one principal, infra-status, with no extension and no critical option, for 5 minutes', async () => {
    const role = await readJson('roles/ssh-status.json')
    expect(role.key_type).toBe('ca')
    expect(role.allowed_users).toBe('infra-status')
    expect(role.default_user).toBe('infra-status')
    expect(role.default_extensions).toEqual({})
    expect(role.allowed_extensions).toBe('')
    // Not empty: an empty list means "any option" in OpenBao 2.7.3. The status policy denies the parameter outright.
    expect(role.allowed_critical_options).toBe('source-address')
    expect(role.default_critical_options).toEqual({})
    expect(role.allow_user_key_ids).toBe(false)
    expect(role.ttl).toBe('5m')
    expect(role.max_ttl).toBe('5m')
  })
})

describe('roles/token-status.json, roles/token-snapshot.json and roles/token-mcp-discord.json', () => {
  it('issue orphan, non-renewable tokens with no default policy, so revoking an operator token leaves them alone', async () => {
    for (const [file, policy] of [
      ['roles/token-status.json', 'status'],
      ['roles/token-snapshot.json', 'snapshot'],
      ['roles/token-mcp-discord.json', 'mcp-discord'],
    ] as const) {
      const role = await readJson(file)
      expect(role.allowed_policies, file).toEqual([policy])
      expect(role.orphan, file).toBe(true)
      expect(role.renewable, file).toBe(false)
      expect(role.token_no_default_policy, file).toBe(true)
      expect(role.token_type, file).toBe('service')
    }
  })

  it('sets the explicit max TTL as a ceiling: 90 days for status, below max_lease_ttl for both (finding 9)', async () => {
    expect((await readJson('roles/token-status.json')).token_explicit_max_ttl).toBe('2160h')
    expect((await readJson('roles/token-snapshot.json')).token_explicit_max_ttl).toBe('8760h')
    // The Discord launcher's token expires like a status token, and is replaced the same way.
    expect((await readJson('roles/token-mcp-discord.json')).token_explicit_max_ttl).toBe('2160h')
  })
})

describe('hosts.json', () => {
  it('holds host names only: no IP address, no VPN_HOST, no value that is not a DNS name', async () => {
    const hosts = await readJson('hosts.json')
    expect(Object.keys(hosts).length).toBeGreaterThan(0)
    for (const [key, value] of Object.entries(hosts)) {
      expect(key).toMatch(/^[A-Z][A-Z0-9_]*$/)
      expect(typeof value, key).toBe('string')
      expect(value, key).toMatch(/^(?=.{4,253}$)[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/)
      expect(value, key).not.toMatch(/^\d{1,3}(?:\.\d{1,3}){3}$/)
    }
    expect(hosts.VPN_HOST).toBeUndefined()
  })

  it('includes the store itself', async () => {
    expect((await readJson('hosts.json')).VAULT_HOST).toBe('vault.fro.bot')
  })
})

describe('inputs.json', () => {
  const manifest = async () => parseInputManifest(await readJson('inputs.json'))

  it('parses, and agrees with the operator and status policies in both directions', async () => {
    const problems = checkManifestAgainstPolicies(await manifest(), {
      operator: await read('policies/operator.hcl'),
      status: await read('policies/status.hcl'),
      services: {'mcp-discord': await read('policies/mcp-discord.hcl')},
    })
    expect(problems).toEqual([])
  })

  it('names the Discord service policy as missing when configure is not given it', async () => {
    const problems = checkManifestAgainstPolicies(await manifest(), {
      operator: await read('policies/operator.hcl'),
      status: await read('policies/status.hcl'),
    })
    expect(problems).toEqual([expect.stringContaining('service mcp-discord')])
  })

  it('covers every record with a policy: dropping a grant is named as a problem', async () => {
    const operator = (await read('policies/operator.hcl')).replace(/path "kv\/data\/gateway\/deploy" \{[^}]*\}/, '')
    const problems = checkManifestAgainstPolicies(await manifest(), {
      operator,
      status: await read('policies/status.hcl'),
      services: {'mcp-discord': await read('policies/mcp-discord.hcl')},
    })
    expect(problems).toEqual([expect.stringContaining('gateway/deploy')])
  })

  it('holds exactly the host names hosts.json declares in config/hosts, plus the ones the import adds', async () => {
    const {inputs} = await manifest()
    const declared = Object.keys(await readJson('hosts.json')).toSorted()
    const configured = inputsInRecord(await manifest(), 'config/hosts')
      .filter(input => input.recovery === 'configure')
      .map(input => input.name)
    expect(configured).toEqual(declared)
    // Anything else in config/hosts has to come from the .env: `vault configure` would never write it.
    for (const input of inputsInRecord(await manifest(), 'config/hosts')) {
      if (input.recovery !== 'configure') expect(input.recovery, input.name).toBe('env-import')
      expect(inputs[input.name]?.record).toBe('config/hosts')
    }
  })

  it('keeps the VPN address in its own record, readable by the operator, the status tier and the vpn role only', async () => {
    const parsed = await manifest()
    expect(parsed.inputs[VPN_ADDRESS_NAME]?.record).toBe(VPN_ADDRESS_RECORD)
    expect(inputsInRecord(parsed, VPN_ADDRESS_RECORD).map(input => input.name)).toEqual([VPN_ADDRESS_NAME])
    expect(parsed.records[VPN_ADDRESS_RECORD]?.readers).toEqual(['operator', 'status', 'ci:vpn'])
    expect(Object.keys(await readJson('hosts.json'))).not.toContain(VPN_ADDRESS_NAME)
    expect(inputsInRecord(parsed, 'config/hosts').map(input => input.name)).not.toContain(VPN_ADDRESS_NAME)
  })

  it('lists the six keys no code reads as skipped, by name, and nowhere else', async () => {
    const parsed = await manifest()
    const unread = Object.values(parsed.skipped)
      .filter(entry => entry.reason === 'unread')
      .map(entry => entry.name)
      .toSorted()
    expect(unread).toEqual([
      'AGENT_ACTION_REF',
      'BRAVE_API_KEY',
      'CONTEXT7_API_KEY',
      'EXA_API_KEY',
      'NPM_TOKEN',
      'TAVILY_API_KEY',
    ])
    for (const name of unread) expect(parsed.inputs[name], name).toBeUndefined()
  })

  it('keeps the vault’s own deploy inputs out of the store: each is the offline kit, or a host name', async () => {
    const {inputs} = await manifest()
    for (const name of VAULT_DEPLOY_SECRETS) {
      const input = inputs[name]
      expect(input, name).toBeDefined()
      // VAULT_HOST is a public name with a default, in config/hosts; every other one is the kit's.
      if (name === 'VAULT_HOST') expect(input?.offlineKit, name).toContain('deploy:vault')
      else expect([input?.record, input?.recovery], name).toEqual([null, 'offline-kit'])
    }
    for (const input of Object.values(inputs)) {
      expect(input.uses.some(use => use.endsWith(':vault')) && input.record !== null, input.name).toBe(false)
    }
  })

  it('keeps provisioning inputs in operator-only records, so a CI deploy role never reads one', async () => {
    const parsed = await manifest()
    for (const [path, record] of Object.entries(parsed.records)) {
      if (path.endsWith('/provision')) expect(record.readers, path).toEqual(['operator'])
    }
    for (const input of Object.values(parsed.inputs)) {
      if (input.record?.endsWith('/provision') === true) {
        expect(
          input.uses.every(use => use.startsWith('provision:')),
          input.name,
        ).toBe(true)
      }
    }
  })

  it('puts the two shared records in exact-reader paths: CLIPROXY_MANAGEMENT_KEY and GATEWAY_VPC_IP', async () => {
    const {inputs, records} = await manifest()
    expect(inputs.CLIPROXY_MANAGEMENT_KEY?.record).toBe('shared/cliproxy-management')
    expect(inputs.GATEWAY_VPC_IP?.record).toBe('shared/gateway-vpc')
    expect(records['shared/cliproxy-management']?.readers).toEqual(['operator', 'ci:broker', 'ci:cliproxy'])
    expect(records['shared/gateway-vpc']?.readers).toEqual(['operator', 'ci:dashboard', 'ci:gateway'])
  })
})

describe('operator-facing text', () => {
  const root = new URL('../../..', import.meta.url)
  const text = (path: string): Promise<string> => Bun.file(new URL(path, root)).text()

  it('never tells the operator to put a token on a command line: no curl with a token header, no token variable, no bao -token', async () => {
    const files = [
      'apps/vault/AGENTS.md',
      'apps/vault/README.md',
      'packages/cli/src/__snapshots__/cli.test.ts.snap',
      'packages/cli/src/commands/vault/configure.ts',
      'apps/vault/src/configure.ts',
    ]
    for (const file of files) {
      const body = await text(file)
      // The request header the client itself sets is code, not an instruction: only an instruction to the operator counts.
      const instructions = body
        .split('\n')
        .filter(line => !/headers:\s*\{'X-Vault-Token'/.test(line))
        .join('\n')
      expect(instructions, file).not.toMatch(/curl[^\n]*X-Vault-Token|X-Vault-Token:\s*\$|<the root token>|\$TOKEN\b/)
      expect(instructions, file).not.toMatch(
        /\bbao\s+token\s+revoke|BAO_TOKEN=|VAULT_TOKEN=|-header\s+["']?X-Vault-Token/i,
      )
    }
  })

  it('names the checkout command in every instruction: `infra vault configure` is not in the README or the help snapshot', async () => {
    for (const file of ['apps/vault/README.md', 'packages/cli/src/__snapshots__/cli.test.ts.snap']) {
      expect(await text(file), file).not.toContain('infra vault configure')
    }
    // AGENTS.md may say never to use it, and nowhere else.
    for (const line of (await text('apps/vault/AGENTS.md'))
      .split('\n')
      .filter(line => line.includes('infra vault configure'))) {
      expect(line).toContain('never `infra vault configure`')
    }
  })

  it('does not say a first-lookup 403 means the root token is revoked', async () => {
    for (const file of [
      'apps/vault/AGENTS.md',
      'apps/vault/README.md',
      'packages/cli/src/__snapshots__/cli.test.ts.snap',
    ]) {
      const body = await text(file)
      expect(body, file).not.toContain('the root token is already revoked')
      expect(body, file).not.toMatch(/reports "already revoked"|"already revoked" or completes/)
    }
  })
})
