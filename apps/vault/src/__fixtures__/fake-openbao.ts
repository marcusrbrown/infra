// ─── A stateful stand-in for the OpenBao API ──────────────────────────────────
//
// The apply talks to OpenBao through one injected function, and this is what the tests put behind it. It keeps the
// configuration the apply writes and answers reads the way OpenBao does, so a second run can be compared with the first.
//
// SHAPES: the answers whose fields the apply compares are built on templates taken from `openbao/*.json`, which a
// REAL local OpenBao 2.7.3 answered (see record-openbao.ts), and `fake-openbao.test.ts` checks the stand-in against
// those recordings. What remains modelled, from the proof of concept's calls (apps/vault/config/ and
// docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md: the MFA requirement, `sys/audit`, the 400 for an
// entity that already has a TOTP secret, the `otpauth` URL) and on the OpenBao 2.x API documentation for the rest.
// They are NOT recordings of a live 2.7.3 store. Where it matters the read side differs from the write side the way
// OpenBao's does: durations come back as seconds, and every read carries fields the apply never wrote. The integration
// tests (configure.integration.test.ts) are what check these shapes against a real store.

import type {BaoApi, BaoMethod, BaoReply} from '../configure'

import {readFileSync} from 'node:fs'
import {join} from 'node:path'

type Rec = Record<string, unknown>

export interface RecordedRequest {
  method: BaoMethod
  path: string
  body: unknown
}

const SECRET_SEED = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

const RECORDINGS = [
  'first-root-run',
  'operator-run',
  'recovered-root-run',
  'reenrol-run',
  'ci-role-run',
  'ci-role-rerun',
  'ci-role-removed-run',
  'revoke-root-run',
  'revoke-root-rerun',
] as const

const CEL_ROLE_PATH = 'auth/github-actions/cel/role'

const normalise = (path: string): string =>
  path
    .replace(/^(identity\/mfa\/method\/totp)\/[\da-f-]{36}$/, '$1/:id')
    .replace(/^(auth\/github-actions\/role)\/[^/]+$/, '$1/:name')

/** `data` of every recorded 200 answer, by `METHOD path`. A later recording replaces an earlier one. */
const TEMPLATES = new Map<string, Rec>()
for (const name of RECORDINGS) {
  const file = join(import.meta.dir, 'openbao', `${name}.json`)
  const recorded = JSON.parse(readFileSync(file, 'utf8')) as {
    exchanges: {method: string; path: string; status: number; body: {data?: unknown} | null}[]
  }
  for (const exchange of recorded.exchanges) {
    const data = exchange.body?.data
    if (exchange.status === 200 && typeof data === 'object' && data !== null) {
      TEMPLATES.set(`${exchange.method} ${normalise(exchange.path)}`, data as Rec)
    }
  }
}

/** What a real OpenBao returned for this request, to build the stand-in's answer on. Throws when nothing was recorded. */
function template(method: string, path: string): Rec {
  const found = TEMPLATES.get(`${method} ${normalise(path)}`)
  if (found === undefined) throw new Error(`no recorded answer for ${method} ${path}: record again`)
  return structuredClone(found)
}

/** The read side of a stored item: the recorded fields (the ones the apply never wrote), then what it wrote, with durations as seconds. */
function readBack(path: string, stored: Rec): Rec {
  const out = template('GET', path)
  for (const [key, value] of Object.entries(stored)) {
    out[key] = /(?:^|_)(?:ttl|duration)$/.test(key) && typeof value === 'string' ? seconds(value) : value
  }
  return out
}

/** What OpenBao reports for a duration it was given as `5m`: seconds. */
function seconds(value: string): number {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value)
  if (match === null || value === '') return Number(value)
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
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
          request.path !== 'identity/mfa/method/totp/admin-destroy' &&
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
  /** `auth/github-actions/config`, as written. */
  ciConfig: Rec | undefined
  /** `auth/github-actions/role/<name>`, as written. */
  ciRoles = new Map<string, Rec>()
  /** `auth/github-actions/cel/role/<name>`: a second inventory on the mount, that the files never declare. */
  ciCelRoles = new Map<string, Rec>()
  /** What `LIST auth/github-actions/cel/role` answers instead of the inventory, to try a shape the store never gives. */
  ciCelListReply: BaoReply | undefined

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
  /** `METHOD path` → the whole reply: a refusal with a chosen body (a server error text, say). The request changes nothing. */
  failWith = new Map<string, BaoReply>()
  /** `METHOD path` → fail only the Nth request (1-based) to it with this status. Earlier and later ones are served. */
  failNth = new Map<string, {nth: number; status: number}>()
  /** `METHOD path` → the request is applied and the response is lost: the call throws, as a dropped connection would. */
  loseResponse = new Set<string>()
  private counts = new Map<string, number>()

  constructor(options: FakeOptions = {}) {
    this.auditDevices = options.auditDevices ?? ['file/']
  }

  private nextId = 0
  private id(prefix: string, kind: 'accessor' | 'uuid' = 'uuid'): string {
    this.nextId += 1
    const n = String(this.nextId)
    // A mount accessor is `<type>_<8 hex>`; every other ID is a UUID, as OpenBao's are.
    return kind === 'accessor'
      ? `${prefix}_${n.padStart(8, '0')}`
      : `${n.padStart(8, '0')}-0000-4000-8000-${n.padStart(12, '0')}`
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
    const key = `${method} ${path}`
    const count = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, count)
    const failure = this.fail.get(key)
    if (failure !== undefined) return {status: failure, body: {errors: ['injected failure']}}
    const nth = this.failNth.get(key)
    if (nth !== undefined && nth.nth === count) return {status: nth.status, body: {errors: ['injected failure']}}
    const chosen = this.failWith.get(key)
    if (chosen !== undefined) return chosen
    const reply = this.handle(method, path, body)
    if (this.loseResponse.has(key)) throw new Error('connection reset')
    return reply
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
      return ok({
        ...template('GET', 'auth/token/lookup-self'),
        policies: this.tokenKind === 'root' ? ['root'] : ['default', 'operator'],
      })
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
        accessor: this.id(`auth_${String(input.type)}`, 'accessor'),
      })
      return empty
    }
    const mount = /^sys\/mounts\/([^/]+)$/.exec(path)
    if (mount !== null && method === 'POST') {
      this.mounts.set(`${mount[1]}/`, {
        type: String(input.type),
        options: (input.options ?? {}) as Rec,
        accessor: this.id(String(input.type), 'accessor'),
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
      if (method === 'DELETE') {
        // Recorded on 2.7.3: deleting a policy answers 204, stored or not.
        this.policies.delete(name)
        return empty
      }
      this.policies.set(name, String(input.policy))
      return empty
    }

    if (path === 'auth/oidc/config') {
      if (method === 'GET') {
        // Recorded: an unconfigured mount answers 404, and the client secret is never returned.
        if (this.oidcConfig === undefined) return missing
        const {oidc_client_secret: _secret, ...readable} = this.oidcConfig
        return ok({...template('GET', path), ...readable})
      }
      this.oidcConfig = {...input}
      return empty
    }
    if (path === 'auth/oidc/role/operator') {
      if (method === 'GET') return this.oidcRole === undefined ? missing : ok(readBack(path, this.oidcRole))
      this.oidcRole = {...input}
      return empty
    }

    if (path === 'identity/mfa/method/totp') {
      if (method === 'LIST') {
        return this.totpMethods.size === 0
          ? missing
          : ok({keys: [...this.totpMethods.keys()], key_info: Object.fromEntries(this.totpMethods)})
      }
      const methodId = this.id('method')
      const {method_name: name, ...rest} = input
      this.totpMethods.set(methodId, {...template('GET', 'identity/mfa/method/totp/:id'), id: methodId, name, ...rest})
      return ok({method_id: methodId})
    }
    const totp = /^identity\/mfa\/method\/totp\/([^/]+)$/.exec(path)
    if (totp !== null && !totp[1]?.startsWith('admin-')) {
      const stored = this.totpMethods.get(totp[1] ?? '')
      if (stored === undefined) return missing
      if (method === 'GET') return ok(stored)
      const {method_name: name, ...rest} = input
      this.totpMethods.set(totp[1] ?? '', {...stored, name, ...rest})
      return empty
    }
    if (path === 'identity/mfa/method/totp/admin-destroy') {
      // Recorded: 204 whether or not a secret existed, and 400 for a method that does not exist.
      if (!this.totpMethods.has(String(input.method_id))) {
        return {
          status: 400,
          body: {errors: [`configuration for method ID "${String(input.method_id)}" does not exist`]},
        }
      }
      this.totpEnrolled = false
      return empty
    }
    if (path === 'identity/mfa/method/totp/admin-generate') {
      if (this.generateReply !== undefined) return this.generateReply
      if (this.totpEnrolled) {
        // Recorded from OpenBao 2.7.3: not an error. A 200 with no data and a warning.
        return {
          status: 200,
          body: {
            request_id: 'r',
            lease_id: '',
            renewable: false,
            lease_duration: 0,
            data: null,
            wrap_info: null,
            warnings: ['Entity already has a secret for MFA method "operator-totp"'],
            auth: null,
          },
        }
      }
      this.totpEnrolled = true
      return ok({
        // Recorded: the account name in the label is the entity ID, not "operator".
        url: `otpauth://totp/infra:${input.entity_id}?algorithm=SHA1&digits=6&issuer=infra&period=30&secret=${SECRET_SEED}`,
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
        return ok({
          ...template('GET', path),
          ...this.enforcement,
          auth_method_accessors: accessors,
          name: 'oidc-operator',
        })
      }
      if (!this.dropEnforcement) this.enforcement = {...input}
      return empty
    }

    if (path === 'identity/entity/name/operator') {
      return this.entity === undefined ? missing : ok({...template('GET', path), id: this.entity.id, name: 'operator'})
    }
    if (path === 'identity/entity' && method === 'POST') {
      this.entity = {id: this.id('entity')}
      return ok({...template('POST', path), id: this.entity.id, name: input.name})
    }
    if (path === 'identity/lookup/entity') {
      // Recorded: no alias is a 204 with no body.
      return this.alias === undefined ? empty : ok({...template('POST', path), id: this.alias.canonicalId})
    }
    if (path === 'identity/entity-alias') {
      this.alias = {name: String(input.name), canonicalId: String(input.canonical_id)}
      return ok({...template('POST', path), id: this.id('alias'), canonical_id: input.canonical_id})
    }

    if (path === 'ssh/config/ca') {
      if (method === 'GET') {
        return this.caPublicKey === undefined
          ? {status: 400, body: {errors: ['no default issuer currently configured']}}
          : ok({...template('GET', path), public_key: this.caPublicKey})
      }
      this.caPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeCaPublicKey\n'
      return ok({...template('POST', path), public_key: this.caPublicKey})
    }
    const ssh = /^ssh\/roles\/([^/]+)$/.exec(path)
    if (ssh !== null) {
      const name = ssh[1] ?? ''
      if (method === 'GET') {
        const stored = this.sshRoles.get(name)
        return stored === undefined ? missing : ok(readBack(path, stored))
      }
      this.sshRoles.set(name, {...input})
      return empty
    }
    const tokenRole = /^auth\/token\/roles\/([^/]+)$/.exec(path)
    if (tokenRole !== null) {
      const name = tokenRole[1] ?? ''
      if (method === 'GET') {
        const stored = this.tokenRoles.get(name)
        return stored === undefined ? missing : ok(readBack(path, {...stored, name}))
      }
      this.tokenRoles.set(name, {...input})
      return empty
    }

    if (path === 'auth/github-actions/config') {
      if (method === 'GET') {
        return this.ciConfig === undefined || !this.authMounts.has('github-actions/')
          ? missing
          : ok({...template('GET', path), ...this.ciConfig})
      }
      this.ciConfig = {...input}
      return empty
    }
    if (path === CEL_ROLE_PATH && method === 'LIST') {
      if (this.ciCelListReply !== undefined) return this.ciCelListReply
      // Recorded on 2.7.3: no CEL role answers 404 with an empty error list; one or more answer data.keys.
      return this.ciCelRoles.size === 0 ? missing : ok({keys: [...this.ciCelRoles.keys()]})
    }
    if (path === 'auth/github-actions/role' && method === 'LIST') {
      // Recorded: a mount with no role answers 404, not an empty list.
      return this.ciRoles.size === 0 ? missing : ok({keys: [...this.ciRoles.keys()]})
    }
    const ciRole = /^auth\/github-actions\/role\/([^/]+)$/.exec(path)
    if (ciRole !== null) {
      const name = ciRole[1] ?? ''
      if (method === 'GET') {
        const stored = this.ciRoles.get(name)
        return stored === undefined ? missing : ok(readBack('auth/github-actions/role/:name', stored))
      }
      if (method === 'DELETE') {
        this.ciRoles.delete(name)
        return empty
      }
      this.ciRoles.set(name, {...input})
      return empty
    }

    if (path === 'kv/data/config/hosts') {
      if (method === 'GET') {
        if (this.hosts === undefined) return missing
        const {metadata} = template('GET', path)
        return ok({data: this.hosts, metadata})
      }
      this.hosts = {...((input.data ?? {}) as Rec)}
      return ok(template('POST', path))
    }

    return {status: 404, body: {errors: [`unsupported path in the fake: ${method} ${path}`]}}
  }
}

export {SECRET_SEED}
