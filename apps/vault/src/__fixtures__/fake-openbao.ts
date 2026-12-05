// ─── A stateful stand-in for the OpenBao API ──────────────────────────────────
//
// The apply talks to OpenBao through one injected function, and this is what the tests put behind it. It keeps the
// configuration the apply writes and answers reads the way OpenBao does, so a second run can be compared with the first.
//
// SHAPES: modelled on the calls the proof of concept recorded (apps/vault/config/ and
// docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md: the MFA requirement, `sys/audit`, the 400 for an
// entity that already has a TOTP secret, the `otpauth` URL) and on the OpenBao 2.x API documentation for the rest.
// They are NOT recordings of a live 2.7.3 store. Where it matters the read side differs from the write side the way
// OpenBao's does: durations come back as seconds, and every read carries fields the apply never wrote. The integration
// tests (configure.integration.test.ts) are what check these shapes against a real store.

import type {BaoApi, BaoMethod, BaoReply} from '../configure'

type Rec = Record<string, unknown>

export interface RecordedRequest {
  method: BaoMethod
  path: string
  body: unknown
}

const SECRET_SEED = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

/** What OpenBao reports for a duration it was given as `5m`: seconds. */
function seconds(value: string): number {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value)
  if (match === null || value === '') return Number(value)
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
}

/** The read side of a stored role: durations as seconds, plus fields the apply never wrote. */
function readBack(stored: Rec): Rec {
  const out: Rec = {token_bound_cidrs: [], token_num_uses: 0, token_period: 0}
  for (const [key, value] of Object.entries(stored)) {
    out[key] = /(?:^|_)(?:ttl|duration)$/.test(key) && typeof value === 'string' ? seconds(value) : value
  }
  return out
}

export interface FakeOptions {
  /** `sys/audit` devices. Default: the declared file device. */
  auditDevices?: string[]
}

export class FakeOpenBao {
  readonly requests: RecordedRequest[] = []

  /**
   * The calls that change configuration. Lookups that use POST (`identity/lookup/entity`) are not writes, and neither
   * is the enrolment attempt (`admin-generate`): a store that already holds the secret answers it with a 400.
   */
  get writes(): string[] {
    return this.requests
      .filter(
        request =>
          request.method !== 'GET' &&
          request.method !== 'LIST' &&
          request.path !== 'identity/lookup/entity' &&
          request.path !== 'identity/mfa/method/totp/admin-generate' &&
          request.path !== 'auth/token/revoke-self',
      )
      .map(request => `${request.method} ${request.path}`)
  }

  // The token the caller holds.
  tokenKind: 'root' | 'operator' = 'root'
  tokenRevoked = false

  // Store state.
  version = '2.7.3'
  sealed = false
  auditDevices: string[]
  authMounts = new Map<string, {type: string; accessor: string}>([
    ['token/', {type: 'token', accessor: 'auth_token_00000000'}],
  ])

  mounts = new Map<string, {type: string; options: Rec; accessor: string}>([
    ['sys/', {type: 'system', options: {}, accessor: 'system_00000000'}],
  ])

  policies = new Map<string, string>()
  oidcConfig: Rec | undefined
  oidcRole: Rec | undefined
  totpMethods = new Map<string, Rec>()
  enforcement: Rec | undefined
  entity: {id: string} | undefined
  alias: {name: string; canonicalId: string} | undefined
  totpEnrolled = false
  caPublicKey: string | undefined
  sshRoles = new Map<string, Rec>()
  tokenRoles = new Map<string, Rec>()
  hosts: Rec | undefined

  // Fault knobs.
  /** The enforcement write is accepted and then not kept. */
  dropEnforcement = false
  /** The enforcement reads back targeting this accessor instead of the OIDC mount's. */
  enforcementReadsAccessor: string | undefined
  /** Revocation succeeds and the token keeps working. */
  revokeIsIneffective = false
  /** `[method, path]` → status. The request is refused with this status and changes nothing. */
  fail = new Map<string, number>()
  /** What `admin-generate` answers with. */
  generateReply: BaoReply | undefined

  constructor(options: FakeOptions = {}) {
    this.auditDevices = options.auditDevices ?? ['file/']
  }

  private nextId = 0
  private id(prefix: string): string {
    this.nextId += 1
    return `${prefix}-${String(this.nextId).padStart(8, '0')}`
  }

  issue(kind: 'root' | 'operator'): void {
    this.tokenKind = kind
    this.tokenRevoked = false
  }

  /** Every request body and every request path the apply sent, as one string, for leak checks. */
  transcript(): string {
    return JSON.stringify(this.requests)
  }

  readonly api: BaoApi = async (method, path, body) => {
    this.requests.push({method, path, body})
    const failure = this.fail.get(`${method} ${path}`)
    if (failure !== undefined) return {status: failure, body: {errors: ['injected failure']}}
    return this.handle(method, path, body)
  }

  private denied(): BaoReply {
    return {status: 403, body: {errors: ['permission denied']}}
  }

  private handle(method: BaoMethod, path: string, body: unknown): BaoReply {
    if (path === 'sys/health') {
      return {
        status: this.sealed ? 503 : 200,
        body: {initialized: true, sealed: this.sealed, standby: false, version: this.version},
      }
    }
    if (this.tokenRevoked) return this.denied()
    const input = (typeof body === 'object' && body !== null ? body : {}) as Rec
    const ok = (data: unknown): BaoReply => ({status: 200, body: {request_id: 'r', data}})
    const empty: BaoReply = {status: 204, body: null}
    const missing: BaoReply = {status: 404, body: {errors: []}}

    if (path === 'auth/token/lookup-self') {
      return ok({policies: this.tokenKind === 'root' ? ['root'] : ['default', 'operator'], display_name: 'token'})
    }
    if (path === 'auth/token/revoke-self') {
      if (!this.revokeIsIneffective) this.tokenRevoked = true
      return empty
    }
    if (path === 'sys/policies/acl' && method === 'LIST') return ok({keys: [...this.policies.keys()]})

    if (path === 'sys/audit') {
      const devices = Object.fromEntries(this.auditDevices.map(name => [name, {type: 'file', path: name}]))
      return {status: 200, body: {request_id: 'r', ...devices, data: devices}}
    }

    if (path === 'sys/auth') {
      const data = Object.fromEntries(
        [...this.authMounts].map(([name, mount]) => [name, {type: mount.type, accessor: mount.accessor, config: {}}]),
      )
      return {status: 200, body: {request_id: 'r', ...data, data}}
    }
    if (path === 'sys/mounts') {
      const data = Object.fromEntries(
        [...this.mounts].map(([name, mount]) => [
          name,
          {type: mount.type, accessor: mount.accessor, options: mount.options, config: {}},
        ]),
      )
      return {status: 200, body: {request_id: 'r', ...data, data}}
    }
    const authMount = /^sys\/auth\/([^/]+)$/.exec(path)
    if (authMount !== null && method === 'POST') {
      this.authMounts.set(`${authMount[1]}/`, {
        type: String(input.type),
        accessor: this.id(`auth_${String(input.type)}`),
      })
      return empty
    }
    const mount = /^sys\/mounts\/([^/]+)$/.exec(path)
    if (mount !== null && method === 'POST') {
      this.mounts.set(`${mount[1]}/`, {
        type: String(input.type),
        options: (input.options ?? {}) as Rec,
        accessor: this.id(String(input.type)),
      })
      return empty
    }

    const policy = /^sys\/policies\/acl\/([^/]+)$/.exec(path)
    if (policy !== null) {
      const name = policy[1] ?? ''
      if (method === 'GET') {
        const text = this.policies.get(name)
        return text === undefined ? missing : ok({name, policy: text})
      }
      this.policies.set(name, String(input.policy))
      return empty
    }

    if (path === 'auth/oidc/config') {
      if (method === 'GET') {
        return ok({
          oidc_discovery_url: '',
          oidc_client_id: '',
          default_role: '',
          bound_issuer: '',
          jwks_url: '',
          ...this.oidcConfig,
          // The client secret is write-only.
          oidc_client_secret: undefined,
        })
      }
      this.oidcConfig = {...input}
      return empty
    }
    if (path === 'auth/oidc/role/operator') {
      if (method === 'GET') return this.oidcRole === undefined ? missing : ok(readBack(this.oidcRole))
      this.oidcRole = {...input}
      return empty
    }

    if (path === 'identity/mfa/method/totp') {
      if (method === 'LIST') {
        return this.totpMethods.size === 0 ? missing : ok({keys: [...this.totpMethods.keys()]})
      }
      const methodId = this.id('method')
      const {method_name: name, ...rest} = input
      this.totpMethods.set(methodId, {id: methodId, name, type: 'totp', ...rest})
      return ok({method_id: methodId})
    }
    const totp = /^identity\/mfa\/method\/totp\/([^/]+)$/.exec(path)
    if (totp !== null && totp[1] !== 'admin-generate') {
      const stored = this.totpMethods.get(totp[1] ?? '')
      if (stored === undefined) return missing
      if (method === 'GET') return ok(stored)
      const {method_name: name, ...rest} = input
      this.totpMethods.set(totp[1] ?? '', {...stored, name, ...rest})
      return empty
    }
    if (path === 'identity/mfa/method/totp/admin-generate') {
      if (this.generateReply !== undefined) return this.generateReply
      if (this.totpEnrolled) {
        return {status: 400, body: {errors: ['entity already has a secret for MFA method "operator-totp"']}}
      }
      this.totpEnrolled = true
      return ok({
        url: `otpauth://totp/infra:operator?algorithm=SHA1&digits=6&issuer=infra&period=30&secret=${SECRET_SEED}`,
        barcode: 'iVBORw0KGgo-fake-barcode',
      })
    }

    if (path === 'identity/mfa/login-enforcement/oidc-operator') {
      if (method === 'GET') {
        if (this.enforcement === undefined) return missing
        const accessors =
          this.enforcementReadsAccessor === undefined
            ? this.enforcement.auth_method_accessors
            : [this.enforcementReadsAccessor]
        return ok({...this.enforcement, auth_method_accessors: accessors, name: 'oidc-operator'})
      }
      if (!this.dropEnforcement) this.enforcement = {...input}
      return empty
    }

    if (path === 'identity/entity/name/operator')
      return this.entity === undefined ? missing : ok({id: this.entity.id, name: 'operator'})
    if (path === 'identity/entity' && method === 'POST') {
      this.entity = {id: this.id('entity')}
      return ok({id: this.entity.id, name: input.name})
    }
    if (path === 'identity/lookup/entity') {
      return this.alias === undefined ? empty : ok({id: this.alias.canonicalId, name: 'operator'})
    }
    if (path === 'identity/entity-alias') {
      this.alias = {name: String(input.name), canonicalId: String(input.canonical_id)}
      return ok({id: this.id('alias'), canonical_id: input.canonical_id})
    }

    if (path === 'ssh/config/ca') {
      if (method === 'GET') {
        return this.caPublicKey === undefined
          ? {status: 400, body: {errors: ["keys haven't been configured yet"]}}
          : ok({public_key: this.caPublicKey})
      }
      this.caPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeCaPublicKey'
      return ok({public_key: this.caPublicKey})
    }
    const ssh = /^ssh\/roles\/([^/]+)$/.exec(path)
    if (ssh !== null) {
      const name = ssh[1] ?? ''
      if (method === 'GET') {
        const stored = this.sshRoles.get(name)
        return stored === undefined ? missing : ok(readBack(stored))
      }
      this.sshRoles.set(name, {...input})
      return empty
    }
    const tokenRole = /^auth\/token\/roles\/([^/]+)$/.exec(path)
    if (tokenRole !== null) {
      const name = tokenRole[1] ?? ''
      if (method === 'GET') {
        const stored = this.tokenRoles.get(name)
        return stored === undefined ? missing : ok(readBack({...stored, name}))
      }
      this.tokenRoles.set(name, {...input})
      return empty
    }

    if (path === 'kv/data/config/hosts') {
      if (method === 'GET') {
        return this.hosts === undefined ? missing : ok({data: this.hosts, metadata: {version: 1}})
      }
      this.hosts = {...((input.data ?? {}) as Rec)}
      return ok({version: 1})
    }

    return {status: 404, body: {errors: [`unsupported path in the fake: ${method} ${path}`]}}
  }
}

export {SECRET_SEED}
