import type {CertHostFlags} from '../../lib/cert-hosts'
import type {KeygenFn} from '../../lib/ssh-identity'
import type {FakeHostBehaviour, HostFixture} from './__fixtures__/recover-host'
import type {InputsResult} from './inputs'
import type {RecoverDeps} from './recover'

import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createSessionStore} from '../../lib/auth/session-store'
import {CERT_HOSTS} from '../../lib/cert-hosts'
import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {fakeTouchIdHelper} from '../../lib/vault/__fixtures__/fakes'
import {fakeKv, type FakeKvOptions} from '../../lib/vault/__fixtures__/kv'
import {loadInputManifest} from '../../lib/vault/input-manifest'
import {dashboardFixture, fakeGh, fakeRemote, gatewayFixture, tracesFixture} from './__fixtures__/recover-host'
import {runInputsRecover, spawnCaptured, vaultInputsRecoverAction} from './recover'

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-test'
const CERTIFICATE = 'ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t'
const ALL_ON: CertHostFlags = {...CERT_HOSTS, gateway: true, dashboard: true, traces: true}

const HOSTS = {
  GATEWAY_HOST: 'gateway.decoy.test',
  DASHBOARD_DOMAIN: 'dashboard.decoy.test',
  TRACES_HOST: 'traces.decoy.test',
}

const manifest = loadInputManifest()

let scratch: string
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'recover-test-'))
})
afterEach(() => {
  rmSync(scratch, {recursive: true, force: true})
})

const keygen: KeygenFn = async path => {
  writeFileSync(path, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n', {mode: 0o600})
  writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`)
  return {ok: true}
}

interface Options {
  kv?: FakeKvOptions
  gateway?: HostFixture
  dashboard?: HostFixture
  traces?: HostFixture
  behaviour?: {
    gateway?: Partial<FakeHostBehaviour>
    dashboard?: Partial<FakeHostBehaviour>
    traces?: Partial<FakeHostBehaviour>
  }
  variables?: Record<string, Record<string, string> | 'fail'>
  hosts?: Record<string, string>
  pins?: () => string[]
  /** Per-host certificate flags; default all on. */
  flags?: Partial<CertHostFlags>
  /** A write to this record fails: `lost` (the answer never comes), `status` (the store answers 500). */
  failPut?: {record: string; mode: 'lost' | 'status' | 'commit-then-502' | 'rejected'}
  /** What the fake remote returns instead of the host's answer, per host. */
  remoteOverride?: Partial<Record<string, {exitCode: number; stdout: string; overflow?: boolean}>>
}

const DEFAULT_VARIABLES = (gateway: HostFixture, dashboard: HostFixture) => ({
  gateway: {
    GATEWAY_BINDER_ALLOWLIST: gateway.inputs.GATEWAY_BINDER_ALLOWLIST ?? '',
  },
  dashboard: {DASHBOARD_OPERATOR_PUSH_ENABLED: dashboard.inputs.DASHBOARD_OPERATOR_PUSH_ENABLED ?? 'true'},
  repository: {TRACES_INGEST_OPEN: 'true'},
})

function harness(options: Options = {}) {
  const gateway = options.gateway ?? gatewayFixture()
  const dashboard = options.dashboard ?? dashboardFixture()
  const traces = options.traces ?? tracesFixture()
  const kv = fakeKv({
    ...options.kv,
    records: {'config/hosts': options.hosts ?? HOSTS, ...options.kv?.records},
  })
  const touch = fakeTouchIdHelper()
  const session = createSessionStore(touch.helper)
  const signed: string[] = []
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/ssh/sign/operator') {
      signed.push(path)
      return new Response(JSON.stringify({data: {signed_key: CERTIFICATE}}), {status: 200})
    }
    if (options.failPut !== undefined && init?.method === 'PUT' && path === `/v1/kv/data/${options.failPut.record}`) {
      if (options.failPut.mode === 'lost') throw new Error('connection reset')
      if (options.failPut.mode === 'commit-then-502') {
        // The write lands, and a proxy in front of the store answers 502.
        await kv.fetch(url, init)
        return new Response(JSON.stringify({errors: ['bad gateway']}), {status: 502})
      }
      // `rejected`: a 4xx that is not a check-and-set mismatch. `status`: a 500 that did not commit.
      return options.failPut.mode === 'rejected'
        ? new Response(JSON.stringify({errors: ['no']}), {status: 400})
        : new Response(JSON.stringify({errors: ['internal error']}), {status: 500})
    }
    return kv.fetch(url, init)
  }
  const remote = fakeRemote({
    'gateway.decoy.test': {files: gateway.files, ...options.behaviour?.gateway},
    'dashboard.decoy.test': {files: dashboard.files, ...options.behaviour?.dashboard},
    'traces.decoy.test': {files: traces.files, ...options.behaviour?.traces},
  })
  const baseRun = remote.run
  const run: typeof remote.run = async (argv, env) => {
    const host = (argv.find(arg => /^[a-z]+@/.test(arg)) ?? '').split('@')[1] ?? ''
    const override = options.remoteOverride?.[host]
    if (override !== undefined) {
      remote.log.calls.push(argv)
      remote.log.hosts.push(host)
      return override
    }
    return baseRun(argv, env)
  }
  const gh = fakeGh(options.variables ?? DEFAULT_VARIABLES(gateway, dashboard))
  const deps: RecoverDeps = {
    env: {VAULT_HOST: 'vault.example.test', PATH: '/usr/bin:/bin', HOME: '/home/op'},
    fetch,
    session,
    manifest,
    ssh: {flags: {...ALL_ON, ...options.flags}, keygen, root: scratch},
    runRemote: run,
    runGh: gh.run,
    pins: options.pins ?? (() => ['-o', 'UserKnownHostsFile=/pins/known_hosts']),
  }
  return {kv, touch, signed, remote, gh, deps, gateway, dashboard, traces}
}

const text = (result: InputsResult): string =>
  result.ok ? result.lines.join('\n') : [...(result.lines ?? []), result.message].join('\n')

/** Every value any fixture holds, and what recover would store: none may appear in any output. */
function allValues(...fixtures: HostFixture[]): string[] {
  const values = new Set<string>()
  for (const fixture of fixtures) {
    for (const value of [
      ...Object.values(fixture.inputs),
      ...Object.values(fixture.expected),
      ...fixture.files.values(),
    ]) {
      if (value.length >= 8) values.add(value)
    }
  }
  return [...values]
}

function expectNoValue(output: string, ...fixtures: HostFixture[]): void {
  for (const value of allValues(...fixtures))
    expect(output.includes(value), `a value leaked: ${value.slice(0, 6)}…`).toBe(false)
}

/** What the store holds for every field, flattened to name → value. */
function stored(h: ReturnType<typeof harness>): Record<string, unknown> {
  const all: Record<string, unknown> = {}
  for (const [record, entry] of h.kv.records) {
    if (record === 'config/hosts') continue
    Object.assign(all, entry.data)
  }
  return all
}

describe('inputs recover: a full run over all three hosts and GitHub', () => {
  it('stores every input as the exact bytes the operator entered (or the deploy made of them)', async () => {
    const h = harness()
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok, text(result)).toBe(true)

    const held = stored(h)
    const checks: [string, HostFixture][] = [
      ['gateway', h.gateway],
      ['dashboard', h.dashboard],
      ['traces', h.traces],
    ]
    for (const [, fixture] of checks) {
      for (const [name, expected] of Object.entries(fixture.expected)) {
        if (name === 'GATEWAY_VPC_IP' && fixture === h.dashboard) continue
        if (!(name in manifest.inputs) || manifest.inputs[name]?.record === null) continue
        if (name === 'TRACES_HOST') continue
        expect(held[name], `${name} must be stored exactly`).toBe(expected)
      }
    }

    // Each input went to its manifest record.
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_TOKEN).toBe(h.gateway.inputs.DISCORD_TOKEN)
    expect(h.kv.get('gateway/deploy')?.data.DASHBOARD_VPC_IP).toBe('10.116.0.2')
    expect(h.kv.get('shared/gateway-vpc')?.data).toEqual({GATEWAY_VPC_IP: '10.116.0.3'})
    expect(h.kv.get('dashboard/deploy')?.data.DASHBOARD_OPERATOR_PUSH_ENABLED).toBe('true')
    expect(h.kv.get('traces/deploy')?.data.TRACES_INGEST_OPEN).toBe('true')

    // Every write is create-only (cas 0) for a new record and never blind.
    expect(h.kv.writes.every(write => write.cas !== undefined)).toBe(true)
  })

  it('prints names, records and sources, never a value', async () => {
    const h = harness()
    const output = text(await runInputsRecover({}, h.deps))
    expectNoValue(output, h.gateway, h.dashboard, h.traces)
    expect(output).toContain('gateway:secrets/discord-token')
    expect(output).toContain('gh var (dashboard)')
    expect(output).toContain('created')
    expect(output).toMatch(/summary: created \d+/)
  })

  it('asks Touch ID once for the host certificates and the store writes together', async () => {
    const h = harness()
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.touch.releases).toHaveLength(1)
    // One certificate per host, one connection per host.
    expect(h.signed).toHaveLength(3)
    expect(h.remote.log.hosts.toSorted()).toEqual(['dashboard.decoy.test', 'gateway.decoy.test', 'traces.decoy.test'])
    expect(h.kv.writes.length).toBeGreaterThan(0)
  })

  it('a dry run reads everything, writes nothing, and still asks Touch ID once', async () => {
    const h = harness()
    const result = await runInputsRecover({dryRun: true}, h.deps)
    expect(result.ok, text(result)).toBe(true)
    expect(h.kv.writes).toHaveLength(0)
    expect(h.touch.releases).toHaveLength(1)
    expect(h.signed).toHaveLength(3)
    const output = text(result)
    expect(output).toContain('would create')
    expect(output.split('\n').filter(line => / {2}created(?: {2}|$)/.test(line))).toEqual([])
    expectNoValue(output, h.gateway, h.dashboard, h.traces)
  })

  it('the action prints the report to stdout and nothing carries a value, on stdout or stderr', async () => {
    const h = harness()
    const {ctx, captured} = createCapturedCtx()
    await vaultInputsRecoverAction({}, ctx, h.deps)
    expect(captured.exit).toBeNull()
    expect(captured.stdout.join('\n')).toContain('gateway:secrets/discord-token')
    for (const stream of [captured.stdout, captured.stderr])
      expectNoValue(stream.join('\n'), h.gateway, h.dashboard, h.traces)
  })

  it('names a required input no source holds, with the command that fills it, and does not fail the run', async () => {
    const h = harness({gateway: gatewayFixture({GATEWAY_TRIGGER_ROLE_ID: undefined})})
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(result.ok, text(result)).toBe(true)
    const output = text(result)
    expect(output).toMatch(/GATEWAY_TRIGGER_ROLE_ID\s.*unset on host/)
    expect(output).toMatch(/Required and not recovered: [^\n]*GATEWAY_TRIGGER_ROLE_ID/)
    expect(output).toContain('infra vault inputs set')
  })

  it('changes nothing the second time: every input is already present', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    const before = structuredClone([...h.kv.records.entries()])
    const writes = h.kv.writes.length
    const second = await runInputsRecover({}, h.deps)
    expect(second.ok, text(second)).toBe(true)
    expect(h.kv.writes).toHaveLength(writes)
    expect([...h.kv.records.entries()]).toEqual(before)
    expect(text(second)).toMatch(/created 0, already present \d+/)
  })

  it('reports the inputs no source can give, by name and reason', async () => {
    const output = text(await runInputsRecover({}, harness().deps))
    for (const name of ['OBJECT_STORE_HOSTS', 'S3_PREFIX', 'TRACES_LANGFUSE_BOOTSTRAP_PUBLIC_KEY']) {
      expect(output).toMatch(new RegExp(`${name}.*not recoverable`))
    }
  })
})

describe('inputs recover: create-only writes', () => {
  it('reports a stored value that matches as already present and a different one as a conflict, and never overwrites it', async () => {
    const h = harness({
      kv: {
        records: {
          'gateway/deploy': {DISCORD_TOKEN: 'decoy-discord-token-0001', DISCORD_GUILD_ID: 'rotated-in-the-store'},
        },
      },
    })
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok).toBe(false)
    const output = text(result)
    expect(output).toMatch(/DISCORD_TOKEN\s.*already present/)
    expect(output).toMatch(/DISCORD_GUILD_ID\s.*conflict/)
    expect(output).not.toContain('rotated-in-the-store')
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_GUILD_ID).toBe('rotated-in-the-store')
    // The rest was still created, in the same write as the record's other fields.
    expect(h.kv.get('gateway/deploy')?.data.AWS_ACCESS_KEY_ID).toBe(h.gateway.inputs.AWS_ACCESS_KEY_ID)
    expectNoValue(output, h.gateway, h.dashboard, h.traces)
  })

  it('writes one record in one request, carrying every field of it', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    const gatewayWrites = h.kv.writes.filter(write => write.path === 'gateway/deploy')
    expect(gatewayWrites).toHaveLength(1)
    expect(gatewayWrites[0]?.cas).toBe(0)
    expect(gatewayWrites[0]?.fields.length).toBeGreaterThan(30)
  })

  it('the action prints the report, then the failure, and exits 1 on a conflict', async () => {
    const h = harness({kv: {records: {'dashboard/deploy': {DASHBOARD_COOKIE_KEY: 'rotated-in-the-store'}}}})
    const {ctx, captured} = createCapturedCtx()
    await expect(vaultInputsRecoverAction({}, ctx, h.deps)).rejects.toThrow(MockProcessExit)
    expect(captured.exit).toEqual({code: 1})
    expect(captured.stdout.join('\n')).toContain('DASHBOARD_COOKIE_KEY')
    expect(captured.stderr.join('\n')).toContain('DASHBOARD_COOKIE_KEY')
    expect(captured.stderr.join('\n')).not.toContain('rotated-in-the-store')
  })

  it('a dry run over a conflict reports it and still writes nothing', async () => {
    const h = harness({kv: {records: {'dashboard/deploy': {DASHBOARD_COOKIE_KEY: 'rotated-in-the-store'}}}})
    const result = await runInputsRecover({dryRun: true}, h.deps)
    expect(h.kv.writes).toHaveLength(0)
    expect(text(result)).toMatch(/DASHBOARD_COOKIE_KEY\s.*conflict/)
  })

  it('stops with nothing written when the session may not read a record', async () => {
    const h = harness({kv: {denied: ['traces/deploy']}})
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok).toBe(false)
    expect(h.kv.writes).toHaveLength(0)
    expect(text(result)).toContain('traces/deploy')
  })

  describe('a failure part-way through the writes', () => {
    // Records are written in order: dashboard/deploy, gateway/deploy, shared/gateway-vpc, traces/deploy.
    it('keeps the records already written, reports the failing record as not written, and does not try the later ones', async () => {
      const h = harness({failPut: {record: 'shared/gateway-vpc', mode: 'rejected'}})
      const result = await runInputsRecover({}, h.deps)
      expect(result.ok).toBe(false)
      const output = text(result)
      expect(h.kv.get('dashboard/deploy')?.data.DASHBOARD_COOKIE_KEY).toBe('decoy-cookie-key-0009')
      expect(h.kv.get('gateway/deploy')?.data.DISCORD_TOKEN).toBe(h.gateway.inputs.DISCORD_TOKEN)
      expect(h.kv.get('shared/gateway-vpc')).toBeUndefined()
      expect(output).toMatch(/GATEWAY_VPC_IP\s.*not written/)
      expect(output).not.toMatch(/GATEWAY_VPC_IP\s.*outcome unknown/)
      expect(output).toMatch(/TRACES_SALT\s.*not attempted/)
      expect(output).toMatch(/DASHBOARD_COOKIE_KEY\s.*created/)
      expect(h.kv.writes.some(write => write.path === 'traces/deploy')).toBe(false)
      expect(h.kv.get('traces/deploy')).toBeUndefined()
      expectNoValue(output, h.gateway, h.dashboard, h.traces)
    })

    it('labels the fields of a record whose answer was lost `outcome unknown`, and only the later records not attempted', async () => {
      const h = harness({failPut: {record: 'shared/gateway-vpc', mode: 'lost'}})
      const result = await runInputsRecover({}, h.deps)
      expect(result.ok).toBe(false)
      const output = text(result)
      expect(output).toMatch(/GATEWAY_VPC_IP\s.*outcome unknown/)
      expect(output).not.toMatch(/GATEWAY_VPC_IP\s.*not attempted/)
      expect(output).toMatch(/TRACES_SALT\s.*not attempted/)
      expect(output).toMatch(/DASHBOARD_COOKIE_KEY\s.*created/)
      expect(output).toMatch(/summary: .*outcome unknown \d+/)
      expect(h.kv.writes.some(write => write.path === 'traces/deploy')).toBe(false)
      expectNoValue(output, h.gateway, h.dashboard, h.traces)
    })

    it('a lost answer followed by a refused read-back is still `outcome unknown`, never `not written`', async () => {
      const h = harness({kv: {records: {}}})
      const base = h.deps.fetch
      if (base === undefined) throw new Error('the harness has a fetch')
      let sharedPuts = 0
      let lostSeen = false
      h.deps.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname
        if (path === '/v1/kv/data/shared/gateway-vpc') {
          if (init?.method === 'PUT') {
            sharedPuts += 1
            // The write lands, the answer is lost.
            await base(url, init)
            lostSeen = true
            throw new Error('connection reset')
          }
          // Every read of this record after the lost answer is refused.
          if (lostSeen) return new Response(JSON.stringify({errors: ['permission denied']}), {status: 403})
        }
        return base(url, init)
      }
      const result = await runInputsRecover({}, h.deps)
      expect(result.ok).toBe(false)
      const output = text(result)
      expect(sharedPuts).toBe(1)
      expect(output).toMatch(/GATEWAY_VPC_IP\s.*outcome unknown/)
      expect(output).not.toMatch(/GATEWAY_VPC_IP\s.*not written/)
      expect(output).toMatch(/TRACES_SALT\s.*not attempted/)
    })

    it('a write that commits and then answers 502 is confirmed by the read-back: created, and the run goes on', async () => {
      const h = harness({failPut: {record: 'shared/gateway-vpc', mode: 'commit-then-502'}})
      const result = await runInputsRecover({}, h.deps)
      expect(result.ok, text(result)).toBe(true)
      expect(text(result)).toMatch(/GATEWAY_VPC_IP\s.*created/)
      expect(h.kv.writes.filter(write => write.path === 'shared/gateway-vpc')).toHaveLength(1)
      expect(h.kv.get('traces/deploy')?.data.TRACES_SALT).toBe(h.traces.inputs.TRACES_SALT)
    })

    it('a 500 that did not commit is `outcome unknown`, never `not written`, and the later records are not attempted', async () => {
      const h = harness({failPut: {record: 'shared/gateway-vpc', mode: 'status'}})
      const result = await runInputsRecover({}, h.deps)
      expect(result.ok).toBe(false)
      const output = text(result)
      expect(output).toMatch(/GATEWAY_VPC_IP\s.*outcome unknown/)
      expect(output).not.toMatch(/GATEWAY_VPC_IP\s.*not written/)
      expect(output).toMatch(/TRACES_SALT\s.*not attempted/)
    })

    it('a store that answers 500 to everything stops the run with no value in the message', async () => {
      const h = harness()
      h.kv.state.failWith = 500
      const result = await runInputsRecover({}, h.deps)
      expect(result.ok).toBe(false)
      expectNoValue(text(result), h.gateway, h.dashboard, h.traces)
    })
  })
})

describe('inputs recover: GATEWAY_VPC_IP is read from two hosts and must agree', () => {
  it('writes it once when the gateway and the dashboard agree', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    expect(h.kv.get('shared/gateway-vpc')?.data).toEqual({GATEWAY_VPC_IP: '10.116.0.3'})
  })

  it('reports a conflict and writes neither when they disagree', async () => {
    const h = harness({dashboard: dashboardFixture({GATEWAY_VPC_IP: '10.116.0.99'})})
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok).toBe(false)
    expect(h.kv.get('shared/gateway-vpc')).toBeUndefined()
    const output = text(result)
    expect(output).toMatch(/GATEWAY_VPC_IP\s.*conflict/)
    expect(output).not.toContain('10.116.0.99')
    expect(output).not.toContain('10.116.0.3')
  })

  it('does not compare against the dashboard when only the gateway is read', async () => {
    const h = harness({dashboard: dashboardFixture({GATEWAY_VPC_IP: '10.116.0.99'})})
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(result.ok, text(result)).toBe(true)
    expect(h.kv.get('shared/gateway-vpc')?.data).toEqual({GATEWAY_VPC_IP: '10.116.0.3'})
  })

  it('reads it from the dashboard alone with --app dashboard', async () => {
    const h = harness()
    await runInputsRecover({app: 'dashboard'}, h.deps)
    expect(h.kv.get('shared/gateway-vpc')?.data).toEqual({GATEWAY_VPC_IP: '10.116.0.3'})
  })

  it('does not take the gateway absence of the address for proof when the operator listener is off', async () => {
    const h = harness({
      gateway: gatewayFixture({
        GATEWAY_OPERATOR_BIND_HOST: undefined,
        GATEWAY_OPERATOR_BIND_PORT: undefined,
        GATEWAY_OPERATOR_PUBLIC_ORIGIN: undefined,
        GATEWAY_OPERATOR_GITHUB_CLIENT_ID: undefined,
        GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: undefined,
        GATEWAY_OPERATOR_CSRF_SECRET: undefined,
        GATEWAY_OPERATOR_ALLOWLIST: undefined,
        GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS: undefined,
        GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS: undefined,
        GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS: undefined,
        GATEWAY_VPC_IP: undefined,
        DASHBOARD_VPC_IP: undefined,
      }),
    })
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    expect(output).toMatch(/DASHBOARD_VPC_IP\s.*not recoverable/)
    expect(output).toMatch(/GATEWAY_VPC_IP\s.*not recoverable/)
    expect(h.kv.get('shared/gateway-vpc')).toBeUndefined()
  })
})

describe('inputs recover: what each source gives back', () => {
  it('gives the config as the host holds it: `$$` back to `$`, with the permission block the deploy injected', async () => {
    const h = harness()
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    const config = h.kv.get('gateway/deploy')?.data.WORKSPACE_OPENCODE_CONFIG
    expect(config).toBe(h.gateway.expected.WORKSPACE_OPENCODE_CONFIG)
    expect(String(config)).toContain('"permission"')
    expect(String(config)).toContain('"apiKey":"$DECOY_KEY"')
    expect(String(config)).toContain('cost $$5')
    expect(String(config)).not.toContain('$$$')
    // The report flags it as transformed, in words and without the value.
    expect(output).toMatch(/WORKSPACE_OPENCODE_CONFIG\s.*transformed/)
  })

  it('stores a PEM as the host holds it, with its trailing newline, whether or not the operator entered one', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    const gatewayPem = String(h.kv.get('gateway/deploy')?.data.GH_APP_PRIVATE_KEY)
    expect(h.gateway.inputs.GH_APP_PRIVATE_KEY?.endsWith('\n')).toBe(false)
    expect(gatewayPem).toBe(`${h.gateway.inputs.GH_APP_PRIVATE_KEY}\n`)
    const dashboard = h.kv.get('dashboard/deploy')?.data
    expect(String(dashboard?.DASHBOARD_GITHUB_APP_KEY)).toBe(h.dashboard.expected.DASHBOARD_GITHUB_APP_KEY ?? '')
    expect(String(dashboard?.DASHBOARD_FRO_BOT_APP_KEY)).toBe(`${h.dashboard.inputs.DASHBOARD_FRO_BOT_APP_KEY}\n`)
  })

  it('reads the traces `.env` under its renamed keys', async () => {
    const h = harness()
    await runInputsRecover({app: 'traces'}, h.deps)
    const data = h.kv.get('traces/deploy')?.data ?? {}
    expect(data.TRACES_REDIS_PASSWORD).toBe(h.traces.inputs.TRACES_REDIS_PASSWORD)
    expect(data.TRACES_MINIO_PASSWORD).toBe(h.traces.inputs.TRACES_MINIO_PASSWORD)
    expect(data.TRACES_LANGFUSE_USER_EMAIL).toBe(h.traces.inputs.TRACES_LANGFUSE_USER_EMAIL)
    expect(data.TRACES_GRAFANA_ADMIN_PASSWORD).toBe(h.traces.inputs.TRACES_GRAFANA_ADMIN_PASSWORD)
    expect(data.TRACES_GRAFANA_SECRET_KEY).toBe(h.traces.inputs.TRACES_GRAFANA_SECRET_KEY)
  })

  it('splits the collector credential into the public and secret key', async () => {
    const h = harness()
    await runInputsRecover({app: 'traces'}, h.deps)
    const data = h.kv.get('traces/deploy')?.data ?? {}
    expect(data.TRACES_LANGFUSE_PUBLIC_KEY).toBe('pk-lf-decoy-public-key')
    expect(data.TRACES_LANGFUSE_SECRET_KEY).toBe('sk-lf-decoy-secret-key')
  })

  it('treats the placeholder credential as unset, and stores neither half', async () => {
    const h = harness({traces: tracesFixture({withLangfuseKey: false})})
    const output = text(await runInputsRecover({app: 'traces'}, h.deps))
    const data = h.kv.get('traces/deploy')?.data ?? {}
    expect('TRACES_LANGFUSE_PUBLIC_KEY' in data).toBe(false)
    expect('TRACES_LANGFUSE_SECRET_KEY' in data).toBe(false)
    expect(output).toMatch(/TRACES_LANGFUSE_PUBLIC_KEY\s.*unset on host/)
    expect(output).toMatch(/TRACES_LANGFUSE_SECRET_KEY\s.*unset on host/)
    expect(output).not.toContain('pk-lf-unset')
  })

  it('reads the override: the operator trio and tuning as literals, the trusted proxy and the published port as addresses', async () => {
    const h = harness()
    await runInputsRecover({app: 'gateway'}, h.deps)
    const data = h.kv.get('gateway/deploy')?.data ?? {}
    expect(data.GATEWAY_OPERATOR_BIND_HOST).toBe('172.21.0.10')
    expect(data.GATEWAY_OPERATOR_BIND_PORT).toBe('9300')
    expect(data.GATEWAY_OPERATOR_PUBLIC_ORIGIN).toBe('https://dashboard.decoy.test')
    expect(data.GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS).toBe('/,/runs')
    expect(data.GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS).toBe('600000')
    expect(data.GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS).toBe('20')
    expect(data.DASHBOARD_VPC_IP).toBe('10.116.0.2')
    expect(h.kv.get('shared/gateway-vpc')?.data.GATEWAY_VPC_IP).toBe('10.116.0.3')
  })

  it('takes the binder allowlist from GitHub as entered', async () => {
    const h = harness()
    await runInputsRecover({app: 'gateway'}, h.deps)
    expect(h.kv.get('gateway/deploy')?.data.GATEWAY_BINDER_ALLOWLIST).toBe('444444444444444444\n555555555555555555')
  })

  it('reports an allowlist removed in GitHub as unset in GitHub, and never stores the host copy the last deploy left', async () => {
    const cases: Record<string, Record<string, string>>[] = [
      {gateway: {}},
      {gateway: {GATEWAY_BINDER_ALLOWLIST: ''}},
      {gateway: {GATEWAY_BINDER_ALLOWLIST: '  \n'}},
    ]
    for (const variables of cases) {
      const h = harness({variables})
      // The host still holds the old, normalised allowlist.
      expect(h.gateway.files.get('/opt/gateway/deploy/secrets/gateway-binder-allowlist')).toContain(
        '444444444444444444',
      )
      const result = await runInputsRecover({app: 'gateway'}, h.deps)
      expect(result.ok, text(result)).toBe(true)
      expect('GATEWAY_BINDER_ALLOWLIST' in (h.kv.get('gateway/deploy')?.data ?? {})).toBe(false)
      expect(text(result)).toMatch(/GATEWAY_BINDER_ALLOWLIST\s.*unset in GitHub/)
    }
  })

  it('never stores the host copy of the allowlist when its GitHub scope could not be read: it is unreadable, and the run fails', async () => {
    const h = harness({variables: {gateway: 'fail'}})
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(result.ok).toBe(false)
    expect('GATEWAY_BINDER_ALLOWLIST' in (h.kv.get('gateway/deploy')?.data ?? {})).toBe(false)
    const output = text(result)
    expect(output).toContain('gh var (gateway): not read')
    expect(output).toMatch(/GATEWAY_BINDER_ALLOWLIST\s.*unreadable\s.*GitHub scope unreadable/)
    expect(result.ok ? '' : result.message).toContain('GATEWAY_BINDER_ALLOWLIST')
    // The host's own inputs were still recovered.
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_TOKEN).toBe(h.gateway.inputs.DISCORD_TOKEN)
    expectNoValue(output, h.gateway, h.dashboard, h.traces)
  })

  it('stores a push flag only from the GitHub variable: the dashboard host line is not the original', async () => {
    const h = harness({variables: {dashboard: {}, gateway: {}, repository: {}}})
    const output = text(await runInputsRecover({app: 'dashboard'}, h.deps))
    expect('DASHBOARD_OPERATOR_PUSH_ENABLED' in (h.kv.get('dashboard/deploy')?.data ?? {})).toBe(false)
    expect(output).toMatch(/DASHBOARD_OPERATOR_PUSH_ENABLED\s.*unset in GitHub/)
  })

  it('refuses a push flag that is not exactly true or false', async () => {
    const h = harness({variables: {dashboard: {DASHBOARD_OPERATOR_PUSH_ENABLED: 'TRUE'}, gateway: {}, repository: {}}})
    const output = text(await runInputsRecover({app: 'dashboard'}, h.deps))
    expect('DASHBOARD_OPERATOR_PUSH_ENABLED' in (h.kv.get('dashboard/deploy')?.data ?? {})).toBe(false)
    expect(output).toMatch(/DASHBOARD_OPERATOR_PUSH_ENABLED\s.*unreadable/)
    expect(output).not.toContain('TRUE')
  })

  it('treats an empty file as unset and does not store it', async () => {
    const h = harness({gateway: gatewayFixture({AWS_SESSION_TOKEN: undefined, S3_ENDPOINT: undefined})})
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    const data = h.kv.get('gateway/deploy')?.data ?? {}
    expect('AWS_SESSION_TOKEN' in data).toBe(false)
    expect('S3_ENDPOINT' in data).toBe(false)
    expect(output).toMatch(/AWS_SESSION_TOKEN\s.*unset on host/)
  })
})

describe('inputs recover: absent, unreadable and failed are different answers', () => {
  const firstFile = () => '/opt/gateway/deploy/secrets/discord-token'

  it('a file missing under an existing directory is unset on host', async () => {
    const h = harness()
    h.gateway.files.delete(firstFile())
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    expect(output).toMatch(/DISCORD_TOKEN\s.*unset on host/)
    expect('DISCORD_TOKEN' in (h.kv.get('gateway/deploy')?.data ?? {})).toBe(false)
  })

  it('a file that exists and cannot be read is unreadable, and a required one fails the run', async () => {
    const h = harness({behaviour: {gateway: {unreadable: [firstFile()]}}})
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(text(result)).toMatch(/DISCORD_TOKEN\s.*unreadable/)
    expect(result.ok).toBe(false)
    expect('DISCORD_TOKEN' in (h.kv.get('gateway/deploy')?.data ?? {})).toBe(false)
    // The inputs that could be read were stored.
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_GUILD_ID).toBe('222222222222222222')
  })

  it('a directory that is not there says nothing about its files: unreadable, not absent', async () => {
    const h = harness({behaviour: {gateway: {noDirs: ['/opt/gateway/deploy/secrets']}}})
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    const output = text(result)
    expect(output).toMatch(/DISCORD_TOKEN\s.*unreadable/)
    expect(output).not.toMatch(/DISCORD_TOKEN\s.*unset on host/)
    expect(result.ok).toBe(false)
  })

  it('an optional input that cannot be read is reported and does not fail the run', async () => {
    const h = harness({behaviour: {gateway: {unreadable: ['/opt/gateway/deploy/secrets/aws-session-token']}}})
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(text(result)).toMatch(/AWS_SESSION_TOKEN\s.*unreadable/)
    expect(result.ok, text(result)).toBe(true)
  })

  it('an ssh failure makes every input of that host unreadable, writes none of them, and still reads the other hosts', async () => {
    const h = harness({behaviour: {gateway: {exitCode: 255}}})
    const result = await runInputsRecover({}, h.deps)
    const output = text(result)
    expect(result.ok).toBe(false)
    expect(output).toContain('gateway: not read')
    expect(output).toMatch(/DISCORD_TOKEN\s.*unreadable/)
    expect(output).not.toMatch(/DISCORD_TOKEN\s.*unset on host/)
    // Nothing the gateway host holds was stored; what GitHub gave still was.
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_TOKEN).toBeUndefined()
    expect(h.kv.get('gateway/deploy')?.data.GATEWAY_BINDER_ALLOWLIST).toBe(h.gateway.inputs.GATEWAY_BINDER_ALLOWLIST)
    expect(h.kv.get('dashboard/deploy')?.data.DASHBOARD_COOKIE_KEY).toBe('decoy-cookie-key-0009')
    expect(h.kv.get('traces/deploy')?.data.TRACES_SALT).toBe(h.traces.inputs.TRACES_SALT)
  })

  it('output that follows no protocol is unreadable, never unset', async () => {
    const h = harness({behaviour: {dashboard: {garbage: 'Welcome to Ubuntu\nlast login: yesterday\n'}}})
    const output = text(await runInputsRecover({app: 'dashboard'}, h.deps))
    expect(output).toMatch(/DASHBOARD_COOKIE_KEY\s.*unreadable/)
    expect(output).not.toMatch(/DASHBOARD_COOKIE_KEY\s.*unset on host/)
    expect(h.kv.get('dashboard/deploy')?.data.DASHBOARD_COOKIE_KEY).toBeUndefined()
  })

  it('a host missing from config/hosts is reported and nothing is connected to', async () => {
    const h = harness({hosts: {DASHBOARD_DOMAIN: 'dashboard.decoy.test', TRACES_HOST: 'traces.decoy.test'}})
    const output = text(await runInputsRecover({}, h.deps))
    expect(output).toContain('gateway: not read')
    expect(output).toContain('GATEWAY_HOST is not in config/hosts')
    expect(h.remote.log.hosts).not.toContain('gateway.decoy.test')
  })

  it('refuses a host name ssh could take for an option, before any connection', async () => {
    const h = harness({hosts: {...HOSTS, GATEWAY_HOST: '-oProxyCommand=decoy'}})
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    expect(output).toContain('not a host name this command will connect to')
    expect(h.remote.log.calls).toHaveLength(0)
    expect(output).not.toContain('-oProxyCommand')
  })

  it('makes no connection when the pinned host keys are missing', async () => {
    const h = harness({
      pins: () => {
        throw new Error('Pinned SSH known_hosts file not found')
      },
    })
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    expect(output).toContain('pinned SSH host keys were not found')
    expect(h.remote.log.calls).toHaveLength(0)
    expect(h.signed).toHaveLength(0)
  })

  it('GitHub that cannot be read makes the variable-only inputs unreadable', async () => {
    const h = harness({variables: {gateway: {}, dashboard: 'fail', repository: 'fail'}})
    const output = text(await runInputsRecover({}, h.deps))
    expect(output).toMatch(/DASHBOARD_OPERATOR_PUSH_ENABLED\s.*unreadable/)
    expect(output).toMatch(/TRACES_INGEST_OPEN\s.*unreadable/)
  })
})

describe('inputs recover: --app limits every read', () => {
  it('reads one host and one GitHub scope, and signs one certificate', async () => {
    const h = harness()
    const result = await runInputsRecover({app: 'dashboard'}, h.deps)
    expect(result.ok, text(result)).toBe(true)
    expect(h.remote.log.hosts).toEqual(['dashboard.decoy.test'])
    expect(h.signed).toHaveLength(1)
    expect(h.gh.calls).toHaveLength(1)
    expect(h.gh.calls[0]?.argv).toContain('dashboard')
    expect(h.touch.releases).toHaveLength(1)
    // Only dashboard inputs were stored.
    expect([...h.kv.records.keys()].toSorted()).toEqual(['config/hosts', 'dashboard/deploy', 'shared/gateway-vpc'])
  })

  it('traces reads its host and the repository variable list, and no Environment', async () => {
    const h = harness()
    await runInputsRecover({app: 'traces'}, h.deps)
    expect(h.remote.log.hosts).toEqual(['traces.decoy.test'])
    expect(h.gh.calls).toHaveLength(1)
    expect(h.gh.calls[0]?.argv).not.toContain('--env')
  })

  it('a run over all three reads all three hosts and every GitHub scope', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    expect(h.gh.calls).toHaveLength(3)
  })

  it('refuses an app it does not know, before anything is sent', async () => {
    const h = harness()
    const result = await runInputsRecover({app: 'umami'}, h.deps)
    expect(result.ok).toBe(false)
    expect(h.touch.releases).toHaveLength(0)
    expect(h.remote.log.calls).toHaveLength(0)
  })
})

describe('inputs recover: what is sent', () => {
  it('runs a script that only reads: no redirect, no /dev path, no write command', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    expect(h.remote.log.calls).toHaveLength(3)
    for (const argv of h.remote.log.calls) {
      const script = argv.at(-1) ?? ''
      expect(script).not.toMatch(/[<>|&`]/)
      expect(script).not.toContain('$(')
      expect(script).not.toContain('/dev')
      expect(script).not.toMatch(
        /\b(rm|mv|cp|chmod|chown|tee|dd|touch|mkdir|truncate|sed|awk|install|ln|curl|wget|sudo)\b/,
      )
      // Every command in it is one of these.
      const commands = new Set(
        script
          .split('\n')
          .map(line => line.trim())
          .filter(line => line !== '' && line !== '}' && line !== 'fi')
          .map(line => line.replace(/^(if|elif|else)\s+/, '').split(/\s+/)[0] ?? ''),
      )
      for (const command of commands) {
        expect(['rd()', '[', 'echo', 'od', 'rd', 'else', 'then']).toContain(command)
      }
    }
  })

  it('connects over the operator certificate as the host login user with pinned host keys and no agent', async () => {
    const h = harness()
    await runInputsRecover({app: 'traces'}, h.deps)
    const argv = h.remote.log.calls[0] ?? []
    expect(argv[0]).toBe('ssh')
    expect(argv).toContain('root@traces.decoy.test')
    expect(argv).toContain('StrictHostKeyChecking=yes')
    expect(argv).toContain('BatchMode=yes')
    expect(argv).toContain('UserKnownHostsFile=/pins/known_hosts')
    expect(argv.some(arg => arg.startsWith('CertificateFile='))).toBe(true)
    expect(argv).toContain('IdentityAgent=none')
  })

  it('puts no value in the command: only paths', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    for (const argv of h.remote.log.calls) {
      // A host name is not a secret and is in the command; every other value is not.
      for (const value of allValues(h.gateway, h.dashboard, h.traces).filter(value => !value.endsWith('.decoy.test'))) {
        expect(argv.join('\n').includes(value)).toBe(false)
      }
    }
  })

  it('runs `gh variable list` only, with PATH, HOME and GH_CONFIG_DIR and nothing else in its environment', async () => {
    const h = harness()
    h.deps.env = {
      ...h.deps.env,
      GH_CONFIG_DIR: '/home/op/.gh',
      GH_TOKEN: 'decoy-gh-token',
      VAULT_TOKEN: 'decoy-vault-token',
    }
    await runInputsRecover({}, h.deps)
    for (const call of h.gh.calls) {
      expect(call.argv.slice(0, 3)).toEqual(['gh', 'variable', 'list'])
      expect(call.argv).toContain('marcusrbrown/infra')
      expect(call.argv).toContain('--json')
      expect(Object.keys(call.env).toSorted()).toEqual(['GH_CONFIG_DIR', 'HOME', 'PATH'])
    }
  })

  it('removes the key and certificate after each host', async () => {
    const h = harness()
    await runInputsRecover({}, h.deps)
    const {readdirSync} = await import('node:fs')
    expect(readdirSync(scratch)).toEqual([])
  })
})

describe('inputs recover: a GitHub scope that cannot be read fails the run', () => {
  it('names the inputs that depended on it, exits 1, and still recovers everything else', async () => {
    const h = harness({
      variables: {
        gateway: {GATEWAY_BINDER_ALLOWLIST: 'x'},
        dashboard: {DASHBOARD_OPERATOR_PUSH_ENABLED: 'true'},
        repository: 'fail',
      },
    })
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('TRACES_INGEST_OPEN')
    expect(message).toContain('repository')
    expect(message).not.toContain('DASHBOARD_OPERATOR_PUSH_ENABLED')
    expect('TRACES_INGEST_OPEN' in (h.kv.get('traces/deploy')?.data ?? {})).toBe(false)
    expect(h.kv.get('traces/deploy')?.data.TRACES_SALT).toBe(h.traces.inputs.TRACES_SALT)
    expectNoValue(text(result), h.gateway, h.dashboard, h.traces)
  })

  it('also fails for an optional input, a dry run, and output gh gives that is not a variable list', async () => {
    const h = harness({variables: {gateway: {}, dashboard: {}, repository: 'fail'}})
    expect((await runInputsRecover({dryRun: true}, h.deps)).ok).toBe(false)
    const odd = harness()
    odd.deps.runGh = async () => ({exitCode: 0, stdout: '{"not":"a list"}'})
    const result = await runInputsRecover({}, odd.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toMatch(/DASHBOARD_OPERATOR_PUSH_ENABLED/)
  })

  it('does not fail a run that only reads the apps whose scopes it could read', async () => {
    const h = harness({variables: {dashboard: {DASHBOARD_OPERATOR_PUSH_ENABLED: 'true'}, repository: 'fail'}})
    expect((await runInputsRecover({app: 'dashboard'}, h.deps)).ok).toBe(true)
  })
})

describe('inputs recover: the four VAPID inputs are one group, from the gateway host files only', () => {
  const VAPID = [
    'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
    'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
  ]
  const vapidFile = (name: string) => `/opt/gateway/deploy/secrets/gateway-operator-push-vapid-${name}`

  it('writes all four in the one record write', async () => {
    const h = harness()
    await runInputsRecover({app: 'gateway'}, h.deps)
    const data = h.kv.get('gateway/deploy')?.data ?? {}
    for (const name of VAPID) expect(data[name], name).toBe(h.gateway.inputs[name])
    const writes = h.kv.writes.filter(write => write.path === 'gateway/deploy')
    expect(writes).toHaveLength(1)
    for (const name of VAPID) expect(writes[0]?.fields).toContain(name)
  })

  it('does not read them from GitHub: a GitHub variable of the same name changes nothing', async () => {
    const h = harness({
      variables: {
        gateway: {GATEWAY_BINDER_ALLOWLIST: 'x', GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'https://github.decoy.test'},
      },
    })
    await runInputsRecover({app: 'gateway'}, h.deps)
    expect(h.kv.get('gateway/deploy')?.data.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT).toBe(
      h.gateway.inputs.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT,
    )
  })

  it('reports all four unset on host when push is off, and stores none', async () => {
    const h = harness({
      gateway: gatewayFixture({
        GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: undefined,
        GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: undefined,
        GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: undefined,
        GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: undefined,
      }),
    })
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(result.ok, text(result)).toBe(true)
    for (const name of VAPID) {
      expect(text(result)).toMatch(new RegExp(String.raw`${name}\s.*unset on host`))
      expect(name in (h.kv.get('gateway/deploy')?.data ?? {})).toBe(false)
    }
  })

  it('reports a partial host set as unreadable for all four, names them, and stores none', async () => {
    const h = harness()
    h.gateway.files.delete(vapidFile('private-key'))
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    const output = text(result)
    for (const name of VAPID) {
      expect(output).toMatch(new RegExp(String.raw`${name}\s.*unreadable`))
      expect(name in (h.kv.get('gateway/deploy')?.data ?? {})).toBe(false)
    }
    expect(output).toContain('all together or not at all')
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_TOKEN).toBe(h.gateway.inputs.DISCORD_TOKEN)
    expectNoValue(output, h.gateway, h.dashboard, h.traces)
  })

  it('reports all four unreadable when one cannot be read', async () => {
    const h = harness({behaviour: {gateway: {unreadable: [vapidFile('subject')]}}})
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    for (const name of VAPID) {
      expect(output).toMatch(new RegExp(String.raw`${name}\s.*unreadable`))
      expect(name in (h.kv.get('gateway/deploy')?.data ?? {})).toBe(false)
    }
  })

  it('a different value already stored for one of them is a conflict for all four, and none is written', async () => {
    const h = harness({
      kv: {records: {'gateway/deploy': {GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'https://rotated.decoy.test'}}},
    })
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(result.ok).toBe(false)
    const output = text(result)
    for (const name of VAPID) expect(output).toMatch(new RegExp(String.raw`${name}\s.*conflict`))
    const data = h.kv.get('gateway/deploy')?.data ?? {}
    expect(data.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT).toBe('https://rotated.decoy.test')
    for (const name of VAPID.filter(name => name !== 'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT'))
      expect(name in data).toBe(false)
    // The record's other inputs were still recovered.
    expect(data.DISCORD_TOKEN).toBe(h.gateway.inputs.DISCORD_TOKEN)
    expect(output).not.toContain('rotated.decoy.test')
  })

  it('a dry run reports the same group conflict and writes nothing', async () => {
    const h = harness({kv: {records: {'gateway/deploy': {GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: '99'}}}})
    const output = text(await runInputsRecover({app: 'gateway', dryRun: true}, h.deps))
    for (const name of VAPID) expect(output).toMatch(new RegExp(String.raw`${name}\s.*conflict`))
    expect(h.kv.writes).toHaveLength(0)
  })

  it('all four already stored with the host values are already present', async () => {
    const h = harness()
    await runInputsRecover({app: 'gateway'}, h.deps)
    const second = text(await runInputsRecover({app: 'gateway'}, h.deps))
    for (const name of VAPID) expect(second).toMatch(new RegExp(String.raw`${name}\s.*already present`))
  })
})

describe('inputs recover: the Langfuse key pair is both or neither', () => {
  const PAIR = ['TRACES_LANGFUSE_PUBLIC_KEY', 'TRACES_LANGFUSE_SECRET_KEY']

  it('writes both in one record write when neither is stored', async () => {
    const h = harness()
    await runInputsRecover({app: 'traces'}, h.deps)
    const data = h.kv.get('traces/deploy')?.data ?? {}
    expect(data.TRACES_LANGFUSE_PUBLIC_KEY).toBe('pk-lf-decoy-public-key')
    expect(data.TRACES_LANGFUSE_SECRET_KEY).toBe('sk-lf-decoy-secret-key')
  })

  it('a different value stored for either half is a conflict for the pair, and neither is written; the rest still recovers', async () => {
    for (const stored of ['TRACES_LANGFUSE_PUBLIC_KEY', 'TRACES_LANGFUSE_SECRET_KEY']) {
      const h = harness({kv: {records: {'traces/deploy': {[stored]: 'rotated-in-the-store'}}}})
      const result = await runInputsRecover({app: 'traces'}, h.deps)
      expect(result.ok).toBe(false)
      const output = text(result)
      for (const name of PAIR) expect(output).toMatch(new RegExp(String.raw`${name}\s.*conflict`))
      const data = h.kv.get('traces/deploy')?.data ?? {}
      const other = PAIR.find(name => name !== stored) ?? ''
      expect(other in data).toBe(false)
      expect(data[stored]).toBe('rotated-in-the-store')
      expect(data.TRACES_SALT).toBe(h.traces.inputs.TRACES_SALT)
      expect(output).not.toContain('rotated-in-the-store')
    }
  })

  it('only one half stored, even with the host value, is a conflict for the pair and nothing is added', async () => {
    const h = harness({kv: {records: {'traces/deploy': {TRACES_LANGFUSE_PUBLIC_KEY: 'pk-lf-decoy-public-key'}}}})
    const result = await runInputsRecover({app: 'traces'}, h.deps)
    expect(result.ok).toBe(false)
    expect('TRACES_LANGFUSE_SECRET_KEY' in (h.kv.get('traces/deploy')?.data ?? {})).toBe(false)
    for (const name of PAIR) expect(text(result)).toMatch(new RegExp(String.raw`${name}\s.*conflict`))
  })

  it('both stored with the host values are already present', async () => {
    const h = harness({
      kv: {
        records: {
          'traces/deploy': {
            TRACES_LANGFUSE_PUBLIC_KEY: 'pk-lf-decoy-public-key',
            TRACES_LANGFUSE_SECRET_KEY: 'sk-lf-decoy-secret-key',
          },
        },
      },
    })
    const result = await runInputsRecover({app: 'traces'}, h.deps)
    expect(result.ok, text(result)).toBe(true)
    for (const name of PAIR) expect(text(result)).toMatch(new RegExp(String.raw`${name}\s.*already present`))
  })
})

describe('inputs recover: operator values the host writes only while the listener is on', () => {
  const AUTH = [
    'GATEWAY_OPERATOR_GITHUB_CLIENT_ID',
    'GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET',
    'GATEWAY_OPERATOR_CSRF_SECRET',
    'GATEWAY_OPERATOR_ALLOWLIST',
  ]
  const TUNING = [
    'GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS',
    'GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS',
    'GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS',
  ]
  const listenerOff = {
    GATEWAY_OPERATOR_BIND_HOST: undefined,
    GATEWAY_OPERATOR_BIND_PORT: undefined,
    GATEWAY_OPERATOR_PUBLIC_ORIGIN: undefined,
    GATEWAY_VPC_IP: undefined,
    DASHBOARD_VPC_IP: undefined,
  }

  it('listener off: the operator auth files and tuning are not recoverable, with the reason, and not unset', async () => {
    const h = harness({gateway: gatewayFixture(listenerOff)})
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    for (const name of [...AUTH, ...TUNING]) {
      expect(output, name).toMatch(new RegExp(String.raw`${name}\s.*not recoverable`))
      expect(output, name).not.toMatch(new RegExp(String.raw`${name}\s.*unset on host`))
    }
    expect(output).toContain('operator listener is off')
    // The three listener lines themselves are proof: off means unset.
    expect(output).toMatch(/GATEWAY_OPERATOR_BIND_HOST\s.*unset on host/)
    expect(h.kv.get('gateway/deploy')?.data.GATEWAY_OPERATOR_CSRF_SECRET).toBeUndefined()
  })

  it('listener on, auth off: the four auth files are unset on host, and the tuning is not recoverable', async () => {
    const h = harness({
      gateway: gatewayFixture({
        GATEWAY_OPERATOR_GITHUB_CLIENT_ID: undefined,
        GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: undefined,
        GATEWAY_OPERATOR_CSRF_SECRET: undefined,
        GATEWAY_OPERATOR_ALLOWLIST: undefined,
        GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS: undefined,
        GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS: undefined,
        GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS: undefined,
      }),
    })
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    for (const name of AUTH) expect(output, name).toMatch(new RegExp(String.raw`${name}\s.*unset on host`))
    for (const name of TUNING) expect(output, name).toMatch(new RegExp(String.raw`${name}\s.*not recoverable`))
  })

  it('listener on, auth on: a tuning line the override does not have is unset on host', async () => {
    const h = harness({gateway: gatewayFixture({GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS: undefined})})
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    expect(output).toMatch(/GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS\s.*unset on host/)
    expect(h.kv.get('gateway/deploy')?.data.GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS).toBe('/,/runs')
  })

  it('a value the host does hold is stored whatever the listener says', async () => {
    const h = harness()
    await runInputsRecover({app: 'gateway'}, h.deps)
    for (const name of AUTH) expect(h.kv.get('gateway/deploy')?.data[name], name).toBe(h.gateway.inputs[name])
  })

  it('an override that cannot be read makes the missing ones unreadable, not unset and not unrecoverable', async () => {
    const h = harness({
      gateway: gatewayFixture(listenerOff),
      behaviour: {gateway: {unreadable: ['/opt/gateway/deploy/compose.override.yaml']}},
    })
    const output = text(await runInputsRecover({app: 'gateway'}, h.deps))
    for (const name of AUTH) {
      expect(output, name).toMatch(new RegExp(String.raw`${name}\s.*unreadable`))
      expect(output, name).not.toMatch(new RegExp(String.raw`${name}\s.*(unset on host|not recoverable)`))
    }
  })
})

describe('inputs recover: only certificate access is used', () => {
  it('reports a host unreadable, and runs nothing, when its flag is off and the access would be static', async () => {
    const h = harness({flags: {gateway: false}})
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok).toBe(false)
    const output = text(result)
    expect(output).toContain('gateway: not read')
    expect(output).toMatch(/DISCORD_TOKEN\s.*unreadable/)
    expect(h.remote.log.hosts).not.toContain('gateway.decoy.test')
    expect(h.remote.log.hosts).toContain('dashboard.decoy.test')
    // Nothing from the gateway host was stored (only the GitHub variable was).
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_TOKEN).toBeUndefined()
    // Only the two certificate hosts signed.
    expect(h.signed).toHaveLength(2)
  })
})

describe('inputs recover: output past the cap', () => {
  it('a host that answers with more than the cap is unreadable for that host only', async () => {
    const h = harness({remoteOverride: {'gateway.decoy.test': {exitCode: 0, stdout: '', overflow: true}}})
    const result = await runInputsRecover({}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('gateway: not read')
    expect(text(result)).toMatch(/DISCORD_TOKEN\s.*unreadable/)
    expect(h.kv.get('dashboard/deploy')?.data.DASHBOARD_COOKIE_KEY).toBe('decoy-cookie-key-0009')
  })

  it('gh output past the cap makes its scope unreadable and fails the run', async () => {
    const h = harness()
    h.deps.runGh = async argv =>
      argv.includes('dashboard') ? {exitCode: 0, stdout: '', overflow: true} : {exitCode: 0, stdout: '[]'}
    const result = await runInputsRecover({app: 'dashboard'}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('DASHBOARD_OPERATOR_PUSH_ENABLED')
  })

  it('the real reader stops at the cap, kills the child and says so', async () => {
    const started = Date.now()
    const result = await spawnCaptured(
      ['/bin/sh', '-c', 'while :; do printf aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; done'],
      {PATH: process.env.PATH ?? '/usr/bin:/bin'},
      10_000,
      4096,
    )
    expect(result.overflow).toBe(true)
    expect(result.stdout).toBe('')
    expect(result.exitCode).not.toBe(0)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('the real reader returns what a small answer holds', async () => {
    const result = await spawnCaptured(
      ['/bin/sh', '-c', 'printf hello'],
      {PATH: process.env.PATH ?? '/usr/bin:/bin'},
      10_000,
      4096,
    )
    expect(result).toEqual({exitCode: 0, stdout: 'hello', overflow: false})
  })
})

describe('inputs recover: a group is judged against every read, not only the preflight', () => {
  const VAPID = [
    'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
    'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
  ]

  it('a Langfuse key changed after the preflight and before the first read: neither half is written, the rest is', async () => {
    const h = harness()
    const base = h.deps.fetch
    if (base === undefined) throw new Error('the harness has a fetch')
    let reads = 0
    h.deps.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/kv/data/traces/deploy' && (init?.method ?? 'GET') === 'GET') {
        reads += 1
        // Read 1 is the preflight; the change lands before read 2, the one ensureFields works from.
        if (reads === 2) h.kv.put('traces/deploy', {TRACES_LANGFUSE_PUBLIC_KEY: 'rotated-after-preflight'})
      }
      return base(url, init)
    }
    const result = await runInputsRecover({app: 'traces'}, h.deps)
    expect(result.ok).toBe(false)
    const output = text(result)
    const data = h.kv.get('traces/deploy')?.data ?? {}
    expect(data.TRACES_LANGFUSE_PUBLIC_KEY).toBe('rotated-after-preflight')
    expect('TRACES_LANGFUSE_SECRET_KEY' in data).toBe(false)
    expect(data.TRACES_SALT).toBe(h.traces.inputs.TRACES_SALT)
    for (const name of ['TRACES_LANGFUSE_PUBLIC_KEY', 'TRACES_LANGFUSE_SECRET_KEY']) {
      expect(output).toMatch(new RegExp(String.raw`${name}\s.*conflict`))
    }
    expect(output).not.toContain('rotated-after-preflight')
  })

  it('a VAPID member changed between a CAS-mismatch retry’s reads: no member is written', async () => {
    const h = harness()
    h.kv.state.beforeWrite = path => {
      h.kv.state.beforeWrite = undefined
      if (path === 'gateway/deploy') h.kv.put(path, {GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'https://rotated.decoy.test'})
    }
    const result = await runInputsRecover({app: 'gateway'}, h.deps)
    expect(result.ok).toBe(false)
    const data = h.kv.get('gateway/deploy')?.data ?? {}
    expect(data.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT).toBe('https://rotated.decoy.test')
    for (const name of VAPID.filter(name => name !== 'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT')) {
      expect(name in data, name).toBe(false)
    }
    for (const name of VAPID) expect(text(result)).toMatch(new RegExp(String.raw`${name}\s.*conflict`))
    expect(data.DISCORD_TOKEN).toBe(h.gateway.inputs.DISCORD_TOKEN)
    expect(text(result)).not.toContain('rotated.decoy.test')
  })
})

describe('inputs recover: the manifest agrees with the source table', () => {
  it('lists, for every recoverable input, a store record and a recovery of host-file or github-variable', async () => {
    const {INPUT_RECOVERIES, NOT_RECOVERABLE} = await import('./recover-sources')
    for (const input of INPUT_RECOVERIES) {
      const entry = manifest.inputs[input.name]
      expect(entry, `${input.name} is not in the manifest`).toBeDefined()
      expect(entry?.record, input.name).not.toBeNull()
      expect(entry?.recovery, input.name).toBe(input.sources[0]?.kind === 'variable' ? 'github-variable' : 'host-file')
    }
    const named = new Set(INPUT_RECOVERIES.map(input => input.name))
    for (const entry of Object.values(manifest.inputs)) {
      if (entry.recovery === 'host-file' || entry.recovery === 'github-variable') {
        expect(
          named.has(entry.name),
          `${entry.name} claims a recovery source with no entry in recover-sources.ts`,
        ).toBe(true)
      }
    }
    for (const name of Object.keys(NOT_RECOVERABLE)) expect(manifest.inputs[name], name).toBeDefined()
  })

  it('marks the inputs the gateway deploy refuses to run without as required', () => {
    for (const name of [
      'GH_APP_ID',
      'GH_APP_PRIVATE_KEY',
      'GATEWAY_TRIGGER_ROLE_ID',
      'WORKSPACE_OPENCODE_TOKEN',
      'WORKSPACE_OPENCODE_AUTH',
    ]) {
      expect(manifest.inputs[name]?.requirement, name).toBe('required')
    }
  })
})
