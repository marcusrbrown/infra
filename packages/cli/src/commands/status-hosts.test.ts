import type {SshAccessDeps} from '../lib/ssh-identity'
import type {AppStatus} from '../status/observation'
import type {ProbeOptions} from '../status/public-probes'
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'
import {CERT_HOSTS} from '../lib/cert-hosts'
import {createCapturedCtx} from '../lib/mcp-ctx-fixture'
import {FAKE_ORIGIN, fakeSessionStore, fakeStore} from '../lib/vault/__fixtures__/fakes'
import {statusTokenPath, writeStatusToken} from '../lib/vault/status-token-file'
import {
  healthyDashboard,
  healthyGateway,
  healthyTraces,
  healthyUmami,
  healthyVpn,
  makeStatusDependencies,
  vpnProbeObservation,
  withStatusEnv,
} from './__fixtures__/status-dependencies'
import {unifiedStatusAction} from './status'

/**
 * `infra status` in a mixed fleet: some hosts on certificates (their address comes from the store's `config/hosts`),
 * some on static keys (their address is an env value). The hosts of every certificate-mode app come from one read, run
 * beside the public probes, and bounded: a store that does not answer must cost the status run no more than that bound,
 * and the apps that depended on it say why they are unknown.
 */

const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000
const ENV = {VAULT_HOST: 'vault.example.test', PATH: '/usr/bin:/bin', HOME: '/home/op'}
const HOSTS = {
  GATEWAY_HOST: 'gateway.hosts.example.test',
  UMAMI_DOMAIN: 'umami.hosts.example.test',
  DASHBOARD_DOMAIN: 'dashboard.hosts.example.test',
  TRACES_HOST: 'traces.hosts.example.test',
}

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'status-hosts-'))
  mkdirSync(join(home, 'x'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function writeToken(): void {
  writeStatusToken(
    statusTokenPath(home, 'workstation'),
    {
      version: 1,
      consumer: 'workstation',
      origin: FAKE_ORIGIN,
      accessor: 'accessor-0001',
      token: 'hvs.status-token-for-tests-00000001',
      issuedAt: new Date(NOW.getTime() - DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
    },
    {replace: false},
  )
}

function hostAccess(flags: Partial<typeof CERT_HOSTS>, fetch?: typeof globalThis.fetch) {
  const store = fakeStore({'GET kv/data/config/hosts': {status: 200, body: {data: {data: HOSTS}}}})
  const session = fakeSessionStore()
  const access: SshAccessDeps = {
    flags: {...CERT_HOSTS, ...flags},
    env: ENV,
    client: {env: ENV, fetch: fetch ?? store.fetch, session: session.store, home, now: () => NOW},
  }
  return {access, store, session}
}

const ALL_CERT = {gateway: true, umami: true, dashboard: true, traces: true}

const HOST_KEYS = ['GATEWAY_HOST', 'UMAMI_DOMAIN', 'DASHBOARD_DOMAIN', 'TRACES_HOST'] as const

/** Runs unified status with the four store-backed host variables unset, or set as given. */
async function run(
  overrides: Parameters<typeof makeStatusDependencies>[0],
  env: Partial<Record<(typeof HOST_KEYS)[number], string>> = {},
): Promise<{apps: AppStatus[]; stderr: string[]}> {
  const {ctx, captured} = createCapturedCtx()
  await withStatusEnv(() => {
    for (const key of HOST_KEYS) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    return unifiedStatusAction({json: true}, ctx, makeStatusDependencies(overrides))
  })
  const envelope = JSON.parse(captured.stdout[0] ?? '{}') as {apps: AppStatus[]}
  return {apps: envelope.apps, stderr: captured.stderr}
}

const appOf = (apps: AppStatus[], name: string): AppStatus => {
  const found = apps.find(entry => entry.app === name)
  if (found === undefined) throw new Error(`no ${name}`)
  return found
}

describe('unified status: certificate-mode hosts from one config/hosts read', () => {
  it('reads config/hosts once for every certificate-mode app with no env value, and every collector gets its host', async () => {
    writeToken()
    const t = hostAccess(ALL_CERT)
    const seen: Record<string, string> = {}
    const {apps} = await run({
      hostAccess: t.access,
      getGatewayStatusSummary: async host => {
        seen.gateway = host
        return healthyGateway
      },
      getUmamiStatusSummary: async host => {
        seen.umami = host
        return healthyUmami
      },
      getDashboardStatusSummary: async host => {
        seen.dashboard = host
        return healthyDashboard
      },
      getTracesStatusSummary: async host => {
        seen.traces = host
        return healthyTraces
      },
    })
    expect(t.store.calls.filter(call => call.path === 'kv/data/config/hosts')).toHaveLength(1)
    expect(t.session.calls).toEqual([])
    expect(seen).toEqual({
      gateway: HOSTS.GATEWAY_HOST,
      umami: HOSTS.UMAMI_DOMAIN,
      dashboard: HOSTS.DASHBOARD_DOMAIN,
      traces: HOSTS.TRACES_HOST,
    })
    expect(appOf(apps, 'gateway').observations.some(observation => observation.result === 'unknown')).toBe(false)
  })

  it('an env value wins and is not looked up; a flag-off app with no value is not measured, with no read for it', async () => {
    writeToken()
    const t = hostAccess({gateway: true})
    const hosts: string[] = []
    const {apps} = await run(
      {
        hostAccess: t.access,
        getGatewayStatusSummary: async host => {
          hosts.push(host)
          return {observations: [], facts: {}}
        },
      },
      {GATEWAY_HOST: 'env.example.test'},
    )
    expect(hosts).toEqual(['env.example.test'])
    // Gateway had a value and every other app is flag-off with none: nothing to look up, so no request at all.
    expect(t.store.calls).toEqual([])
    expect(appOf(apps, 'umami').observations.find(entry => entry.id === 'compose-services')?.result).toBe(
      'not_measured',
    )
  })

  it('a lookup that fails keeps its reason in each affected observation, not missing-config', async () => {
    writeToken()
    const t = hostAccess(ALL_CERT)
    t.store.set('GET kv/data/config/hosts', {status: 403})
    const {apps} = await run({hostAccess: t.access})
    for (const name of ['gateway', 'umami', 'dashboard']) {
      const reasons = appOf(apps, name)
        .observations.filter(entry => entry.result === 'unknown')
        .map(entry => entry.detail?.reason)
      expect(reasons.length, name).toBeGreaterThan(0)
      expect(
        reasons.every(reason => reason === 'hosts-denied'),
        `${name}: ${String(reasons)}`,
      ).toBe(true)
    }
    expect(t.store.calls.filter(call => call.path === 'kv/data/config/hosts')).toHaveLength(1)
  })

  it('no status token: each affected app is unknown with the token reason, and nothing is requested', async () => {
    const t = hostAccess(ALL_CERT)
    const {apps} = await run({hostAccess: t.access})
    const reason = appOf(apps, 'umami').observations.find(entry => entry.result === 'unknown')?.detail?.reason
    expect(reason).toBe('no-status-token')
    expect(t.store.calls).toEqual([])
  })

  it('a store that never answers costs the run no more than the lookup bound; the public probes still report', async () => {
    writeToken()
    const stalled = (() => new Promise<Response>(() => undefined)) as unknown as typeof globalThis.fetch
    const t = hostAccess(ALL_CERT, stalled)
    const started = Date.now()
    const {apps} = await run({hostAccess: t.access, hostLookupDeadlineMs: 150, collectorDeadlineMs: 5000})
    const elapsed = Date.now() - started
    // Bounded by the lookup deadline, not the collector deadline (5s) or the store.
    expect(elapsed).toBeLessThan(2000)
    for (const name of ['gateway', 'umami', 'dashboard']) {
      const app = appOf(apps, name)
      expect(app.observations.find(entry => entry.id === 'public-reachability')?.result, name).toBe('pass')
      const reasons = app.observations.filter(entry => entry.result === 'unknown').map(entry => entry.detail?.reason)
      expect(reasons.length, name).toBeGreaterThan(0)
      expect(
        reasons.every(reason => reason === 'hosts-timeout'),
        `${name}: ${String(reasons)}`,
      ).toBe(true)
    }
    // An app that does not use the store is untouched.
    expect(appOf(apps, 'cliproxy').observations.some(entry => entry.detail?.reason === 'hosts-timeout')).toBe(false)
  })

  it('the lookup runs beside the public probes, not before them', async () => {
    writeToken()
    const order: string[] = []
    const slow = (async () => {
      order.push('hosts-start')
      await new Promise(resolve => setTimeout(resolve, 100))
      order.push('hosts-end')
      return Response.json({data: {data: HOSTS}})
    }) as unknown as typeof globalThis.fetch
    const t = hostAccess(ALL_CERT, slow)
    await run({
      hostAccess: t.access,
      publicProbes: {
        ...makeStatusDependencies().publicProbes,
        gateway: async () => {
          order.push('probe')
          return makeStatusDependencies().publicProbes.umami?.() as never
        },
      },
    })
    expect(order.indexOf('probe')).toBeLessThan(order.indexOf('hosts-end'))
  })
})

// TEST-NET-3 (RFC 5737): never a real address.
const VPN_ADDRESS = '203.0.113.7'
const ENV_DECOY = '203.0.113.99'
const VPN_ROUTE = 'GET kv/data/vpn/address'

function vpnAccess(
  options: {
    fetch?: typeof globalThis.fetch
    env?: Record<string, string>
    hosts?: boolean
    /** The record whose read never answers; the session and the other record answer at once. */
    stall?: 'hosts' | 'vpn'
  } = {},
) {
  const store = fakeStore({
    'GET kv/data/config/hosts': {status: 200, body: {data: {data: HOSTS}}},
    [VPN_ROUTE]: {status: 200, body: {data: {data: {VPN_HOST: VPN_ADDRESS}}}},
  })
  const session = fakeSessionStore()
  const env = {...ENV, ...options.env}
  const stalledPath = options.stall === undefined ? undefined : options.stall === 'vpn' ? 'vpn/address' : 'config/hosts'
  const fetch = (
    stalledPath === undefined
      ? store.fetch
      : (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) =>
          String(input).includes(stalledPath) ? new Promise<Response>(() => undefined) : store.fetch(input, init)
  ) as typeof globalThis.fetch
  const access: SshAccessDeps = {
    flags: {...CERT_HOSTS, vpn: true, ...(options.hosts === true ? ALL_CERT : {})},
    env,
    client: {env, fetch: options.fetch ?? fetch, session: session.store, home, now: () => NOW},
  }
  return {access, store, session}
}

/** Runs unified status with the vpn on a certificate; every other host keeps its env value. VPN_HOST in the env is a decoy. */
async function runVpn(overrides: Parameters<typeof makeStatusDependencies>[0], env: Record<string, string> = {}) {
  const probed: (ProbeOptions | undefined)[] = []
  const hosts: string[] = []
  const {ctx, captured} = createCapturedCtx()
  await withStatusEnv(() => {
    process.env.VPN_HOST = ENV_DECOY
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    return unifiedStatusAction(
      {json: true},
      ctx,
      makeStatusDependencies({
        getVpnStatusSummary: async host => {
          hosts.push(host)
          return healthyVpn
        },
        ...overrides,
        publicProbes: {
          ...makeStatusDependencies().publicProbes,
          vpn: async options => {
            probed.push(options)
            return vpnProbeObservation()
          },
        },
      }),
    )
  })
  const envelope = JSON.parse(captured.stdout[0] ?? '{}') as {apps: AppStatus[]}
  return {apps: envelope.apps, hosts, probed, stdout: captured.stdout.join('\n'), stderr: captured.stderr}
}

const wireguard = (apps: AppStatus[]) =>
  appOf(apps, 'vpn').observations.find(entry => entry.id === 'wireguard-interface')

describe('unified status: the VPN address from vpn/address', () => {
  it('reads the record with the status token, measures the rows, and ignores VPN_HOST in the environment', async () => {
    writeToken()
    const t = vpnAccess()
    const {apps, hosts, probed, stdout} = await runVpn({hostAccess: t.access})
    expect(hosts).toEqual([VPN_ADDRESS])
    expect(probed).toEqual([{host: VPN_ADDRESS}])
    expect(wireguard(apps)?.result).toBe('pass')
    expect(t.store.calls.filter(call => call.path === 'kv/data/vpn/address')).toHaveLength(1)
    // The vpn flag alone: config/hosts is not read for the apps that have an env value.
    expect(t.store.calls.filter(call => call.path === 'kv/data/config/hosts')).toHaveLength(0)
    expect(t.session.calls).toEqual([])
    expect(stdout).not.toContain(VPN_ADDRESS)
    expect(stdout).not.toContain(ENV_DECOY)
  })

  it('reads vpn/address and config/hosts in one session and one read each', async () => {
    writeToken()
    const t = vpnAccess({hosts: true})
    const {apps, hosts} = await runVpn({hostAccess: t.access}, {GATEWAY_HOST: ''})
    expect(hosts).toEqual([VPN_ADDRESS])
    expect(wireguard(apps)?.result).toBe('pass')
    expect(t.store.calls.filter(call => call.path === 'kv/data/vpn/address')).toHaveLength(1)
    expect(t.store.calls.filter(call => call.path === 'kv/data/config/hosts')).toHaveLength(1)
  })

  it('an absent record is not measured / missing-config, the probe gets no address, and the env decoy is not used', async () => {
    writeToken()
    const t = vpnAccess()
    t.store.set(VPN_ROUTE, {status: 404})
    const {apps, hosts, probed} = await runVpn({hostAccess: t.access})
    expect(hosts).toEqual([])
    expect(probed).toEqual([{}])
    expect(wireguard(apps)).toMatchObject({result: 'not_measured', detail: {reason: 'missing-config'}})
  })

  it('a record without the VPN_HOST field is not measured / missing-config', async () => {
    writeToken()
    const t = vpnAccess()
    t.store.set(VPN_ROUTE, {status: 200, body: {data: {data: {OTHER: 'x'}}}})
    const {apps, hosts} = await runVpn({hostAccess: t.access})
    expect(hosts).toEqual([])
    expect(wireguard(apps)).toMatchObject({result: 'not_measured', detail: {reason: 'missing-config'}})
  })

  it('a refused read keeps its reason in the observation and does not touch the other rows', async () => {
    writeToken()
    const t = vpnAccess()
    t.store.set(VPN_ROUTE, {status: 403})
    const {apps, hosts, probed} = await runVpn({hostAccess: t.access})
    expect(hosts).toEqual([])
    expect(probed).toEqual([{}])
    expect(wireguard(apps)).toMatchObject({result: 'unknown', detail: {reason: 'vpn-address-denied'}})
    expect(appOf(apps, 'vpn').observations.find(entry => entry.id === 'deploy-state')?.result).toBe('pass')
  })

  it('no status token: the vpn collector is unknown with the token reason, and nothing is requested', async () => {
    const t = vpnAccess()
    const {apps, hosts} = await runVpn({hostAccess: t.access})
    expect(hosts).toEqual([])
    expect(wireguard(apps)).toMatchObject({result: 'unknown', detail: {reason: 'no-status-token'}})
    expect(t.store.calls).toEqual([])
  })

  it('a store that never answers costs the run no more than the lookup bound, with vpn-address-timeout', async () => {
    writeToken()
    const stalled = (() => new Promise<Response>(() => undefined)) as unknown as typeof globalThis.fetch
    const t = vpnAccess({fetch: stalled})
    const started = Date.now()
    const {apps, hosts} = await runVpn({hostAccess: t.access, hostLookupDeadlineMs: 150, collectorDeadlineMs: 5000})
    expect(Date.now() - started).toBeLessThan(2000)
    expect(hosts).toEqual([])
    expect(wireguard(apps)).toMatchObject({result: 'unknown', detail: {reason: 'vpn-address-timeout'}})
    expect(appOf(apps, 'vpn').observations.find(entry => entry.id === 'public-reachability')?.result).toBe('pass')
  })

  it('under GitHub Actions the injected VPN_HOST is used and the store is never read', async () => {
    writeToken()
    const t = vpnAccess({env: {GITHUB_ACTIONS: 'true'}})
    const {apps, hosts, probed} = await runVpn({hostAccess: t.access})
    expect(hosts).toEqual([ENV_DECOY])
    expect(probed).toEqual([{host: ENV_DECOY}])
    expect(wireguard(apps)?.result).toBe('pass')
    expect(t.store.calls).toEqual([])
  })

  it('VPN_PROBE_HOST still wins for the probe address, and the SSH check still comes from the store', async () => {
    writeToken()
    const t = vpnAccess()
    const {hosts, probed} = await runVpn({hostAccess: t.access}, {VPN_PROBE_HOST: '203.0.113.50'})
    expect(hosts).toEqual([VPN_ADDRESS])
    expect(probed).toEqual([{host: '203.0.113.50'}])
  })

  it('a stalled vpn/address read does not discard a config/hosts read that already answered', async () => {
    writeToken()
    const t = vpnAccess({hosts: true, stall: 'vpn'})
    const seen: Record<string, string> = {}
    const started = Date.now()
    const {apps, hosts} = await runVpn(
      {
        hostAccess: t.access,
        hostLookupDeadlineMs: 150,
        collectorDeadlineMs: 5000,
        getGatewayStatusSummary: async host => {
          seen.gateway = host
          return healthyGateway
        },
        getUmamiStatusSummary: async host => {
          seen.umami = host
          return healthyUmami
        },
        getDashboardStatusSummary: async host => {
          seen.dashboard = host
          return healthyDashboard
        },
        getTracesStatusSummary: async host => {
          seen.traces = host
          return healthyTraces
        },
      },
      {GATEWAY_HOST: '', UMAMI_DOMAIN: '', DASHBOARD_DOMAIN: '', TRACES_HOST: ''},
    )
    expect(Date.now() - started).toBeLessThan(2000)
    expect(seen).toEqual({
      gateway: HOSTS.GATEWAY_HOST,
      umami: HOSTS.UMAMI_DOMAIN,
      dashboard: HOSTS.DASHBOARD_DOMAIN,
      traces: HOSTS.TRACES_HOST,
    })
    expect(hosts).toEqual([])
    expect(wireguard(apps)).toMatchObject({result: 'unknown', detail: {reason: 'vpn-address-timeout'}})
    for (const name of ['gateway', 'umami', 'dashboard', 'traces']) {
      const reasons = appOf(apps, name).observations.map(entry => entry.detail?.reason)
      expect(reasons, name).not.toContain('hosts-timeout')
    }
  })

  it('a stalled config/hosts read does not discard a vpn/address read that already answered', async () => {
    writeToken()
    const t = vpnAccess({hosts: true, stall: 'hosts'})
    const {apps, hosts, probed} = await runVpn(
      {hostAccess: t.access, hostLookupDeadlineMs: 150, collectorDeadlineMs: 5000},
      {GATEWAY_HOST: '', UMAMI_DOMAIN: '', DASHBOARD_DOMAIN: '', TRACES_HOST: ''},
    )
    expect(hosts).toEqual([VPN_ADDRESS])
    expect(probed).toEqual([{host: VPN_ADDRESS}])
    expect(wireguard(apps)?.result).toBe('pass')
    for (const name of ['gateway', 'umami', 'dashboard']) {
      const reasons = appOf(apps, name)
        .observations.filter(entry => entry.result === 'unknown')
        .map(entry => entry.detail?.reason)
      expect(reasons.length, name).toBeGreaterThan(0)
      expect(
        reasons.every(reason => reason === 'hosts-timeout'),
        `${name}: ${String(reasons)}`,
      ).toBe(true)
    }
  })
})
