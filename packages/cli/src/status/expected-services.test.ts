/**
 * `EXPECTED_SERVICES` repeats names that the compose files own. These tests fail when the two differ.
 * The gateway's base compose is upstream's, downloaded for the pinned ref: `bun run fetch:upstream-compose`.
 */

import {readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'

import {describe, expect, it} from 'bun:test'

import {readPinnedRef, upstreamComposeCachePath} from '../../../../apps/docs/scripts/fetch-upstream-compose'
import {buildComposeOverride, type ComposeOverrideOpts} from '../../../../apps/gateway/src/deploy'
import {EXPECTED_SERVICES, GATEWAY_OPTIONAL_SERVICE} from './expected-services'

const REPO_ROOT = resolve(import.meta.dir, '../../../..')

interface Service {
  restart?: string
  ports?: unknown[]
  profiles?: string[]
}

const servicesOf = (text: string): Record<string, Service> =>
  (Bun.YAML.parse(text) as {services: Record<string, Service>}).services

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8')

/** A one-shot job exits on purpose, so it must never be expected as running. */
function expectLongRunning(service: Service | undefined): void {
  expect(['unless-stopped', 'always']).toContain(service?.restart ?? 'no')
  expect(service?.profiles).toBeUndefined()
}

describe('expected services match the compose files', () => {
  it.each(['umami', 'dashboard', 'traces'] as const)('%s', app => {
    const services = servicesOf(read(`apps/${app}/docker-compose.yaml`))

    expect(Object.keys(services).sort()).toEqual([...EXPECTED_SERVICES[app]].sort())
    for (const service of Object.values(services)) expectLongRunning(service)
  })
})

describe('gateway: upstream compose plus the generated override', () => {
  const upstream = servicesOf(read(upstreamComposeCachePath(readPinnedRef(REPO_ROOT))))

  const base: ComposeOverrideOpts = {
    gatewayDigest: `sha256:${'a'.repeat(64)}`,
    workspaceDigest: `sha256:${'b'.repeat(64)}`,
    announceEnabled: false,
  }
  const operator = {
    operatorEnabled: true,
    operatorTrustedProxies: '10.0.0.5',
    operatorBindHost: '172.21.0.2',
    operatorBindPort: '9300',
    operatorPublicOrigin: 'https://operator.example.test',
    operatorVpcIp: '10.0.0.3',
  }
  const merged = (opts: ComposeOverrideOpts) => {
    const override = servicesOf(buildComposeOverride(opts))
    const names = [...new Set([...Object.keys(upstream), ...Object.keys(override)])].sort()
    return {names, override}
  }

  it('without announce or the operator listener the stack is the required services', () => {
    expect(merged(base).names).toEqual([...EXPECTED_SERVICES.gateway].sort())
    for (const name of EXPECTED_SERVICES.gateway) expectLongRunning(upstream[name])
  })

  it('announce alone adds caddy and publishes no gateway port', () => {
    const {names, override} = merged({...base, announceEnabled: true})

    expect(names).toEqual([...EXPECTED_SERVICES.gateway, GATEWAY_OPTIONAL_SERVICE].sort())
    expectLongRunning(override[GATEWAY_OPTIONAL_SERVICE])
    expect(override.gateway?.ports).toBeUndefined()
  })

  it('the operator listener adds caddy and publishes a gateway port, which is what makes caddy required', () => {
    const {names, override} = merged({...base, ...operator})

    expect(names).toEqual([...EXPECTED_SERVICES.gateway, GATEWAY_OPTIONAL_SERVICE].sort())
    expect(override.gateway?.ports).toHaveLength(1)
  })

  it('upstream publishes no gateway port of its own', () => {
    expect(upstream.gateway?.ports).toBeUndefined()
  })
})
