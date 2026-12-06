import type {SshAccessDeps} from '../lib/ssh-identity'
import type {AppStatus} from '../status/observation'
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
  makeStatusDependencies,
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
