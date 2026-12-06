import type {AppStatus} from './observation'
import {OBSERVATION_KINDS_BY_ID} from '@marcusrbrown/infra-shared/status/history-schema'
import {VAULT_SNAPSHOT_MARKER_ENABLED} from '@marcusrbrown/infra-shared/status/vault-snapshot-marker'
import {describe, expect, it} from 'bun:test'
import {composeObservation, notMeasured, observe} from './collect'
import {
  assembleAppStatus,
  DECLARED_OBSERVATIONS,
  declaredObservation,
  declaredVaultObservations,
  resolveObservation,
  toProbeOutcome,
  worstResult,
} from './declared'
import {APP_IDS, appStatusSchema, observationSchema} from './observation'

const NOW = new Date('2026-11-01T12:00:00.000Z')

describe('DECLARED_OBSERVATIONS', () => {
  it('declares unique ids per app and covers every app', () => {
    expect(Object.keys(DECLARED_OBSERVATIONS).sort()).toEqual([...APP_IDS].sort())
    for (const app of APP_IDS) {
      const ids = DECLARED_OBSERVATIONS[app].map(declared => declared.id)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  it('matches the id-to-kind map the public site reads from the shared history schema', () => {
    for (const app of APP_IDS) {
      const declared = Object.fromEntries(DECLARED_OBSERVATIONS[app].map(entry => [entry.id, entry.kind]))
      expect(OBSERVATION_KINDS_BY_ID[app]).toEqual(declared)
    }
  })

  it('declares the Go route as a second GitHub-owned end-to-end observation after the Claude route', () => {
    const ids = DECLARED_OBSERVATIONS.cliproxy.map(entry => entry.id)

    expect(ids.indexOf('provider-route-go')).toBe(ids.indexOf('provider-route') + 1)
    expect(declaredObservation('cliproxy', 'provider-route-go')).toEqual({
      id: 'provider-route-go',
      kind: 'end-to-end',
      source: 'monitor',
      owner: 'github',
    })
    expect(declaredObservation('cliproxy', 'provider-route')).toMatchObject({kind: 'end-to-end', owner: 'github'})
  })

  it('resolves the Go route from the GitHub readers, and to unknown/missing-result when they omit it', () => {
    const go = observe(declaredObservation('cliproxy', 'provider-route-go'), 'fail', {
      now: NOW,
      detail: {reason: 'quota-or-billing'},
    })

    const supplied = assembleAppStatus('cliproxy', {kind: 'none'}, {kind: 'none'}, NOW, [go])
    const omitted = assembleAppStatus('cliproxy', {kind: 'none'}, {kind: 'none'}, NOW, [])

    expect(supplied.observations.find(entry => entry.id === 'provider-route-go')).toEqual(go)
    expect(omitted.observations.find(entry => entry.id === 'provider-route-go')).toMatchObject({
      result: 'unknown',
      detail: {reason: 'missing-result'},
    })
  })

  it('declares the VPN reachability as a probe-owned TCP measurement under the id the history already carries', () => {
    expect(declaredObservation('vpn', 'public-reachability')).toEqual({
      id: 'public-reachability',
      kind: 'reachability',
      source: 'tcp',
      owner: 'probe',
    })
    // Still nothing to measure for the egress route.
    expect(declaredObservation('vpn', 'egress-route')).toMatchObject({owner: 'not-applicable'})
  })

  it('reports a vpn probe that is missing or failed as unknown, tagged tcp', () => {
    const missing = assembleAppStatus('vpn', {kind: 'none'}, {kind: 'none'}, NOW)
    const failed = assembleAppStatus('vpn', {kind: 'failed'}, {kind: 'none'}, NOW)

    expect(missing.observations[0]).toMatchObject({
      source: 'tcp',
      result: 'unknown',
      detail: {reason: 'missing-result'},
    })
    expect(failed.observations[0]).toMatchObject({source: 'tcp', result: 'unknown', detail: {reason: 'check-failed'}})
  })

  it('declares the vault as two probe-owned public measurements and the deploy state, the marker only when it is on', () => {
    expect(declaredVaultObservations(false).map(entry => entry.id)).toEqual(['public-reachability', 'deploy-state'])
    expect(declaredVaultObservations(true)).toEqual([
      {id: 'public-reachability', kind: 'reachability', source: 'http', owner: 'probe'},
      {id: 'snapshot-freshness', kind: 'reachability', source: 'http', owner: 'probe'},
      {id: 'deploy-state', kind: 'deploy-state', source: 'github-api', owner: 'github'},
    ])
    expect(DECLARED_OBSERVATIONS.vault).toEqual(declaredVaultObservations(VAULT_SNAPSHOT_MARKER_ENABLED))
  })

  it('declares nothing for the vault that needs SSH or a token: the public history never holds more than the probe sees', () => {
    for (const entry of DECLARED_OBSERVATIONS.vault) expect(['probe', 'github']).toContain(entry.owner)
  })

  it('looks up a declaration and rejects an undeclared id', () => {
    expect(declaredObservation('gateway', 'workspace-memory')).toMatchObject({kind: 'resource', owner: 'collector'})
    expect(() => declaredObservation('keeweb', 'workspace-memory')).toThrow('keeweb does not declare')
  })
})

describe('assembleAppStatus', () => {
  it('produces schema-valid entries for every app in every outcome combination', () => {
    for (const app of APP_IDS) {
      for (const collector of [{kind: 'missing-config'}, {kind: 'failed'}, {kind: 'none'}] as const) {
        for (const probe of [{kind: 'failed'}, {kind: 'none'}] as const) {
          expect(appStatusSchema.safeParse(assembleAppStatus(app, probe, collector, NOW)).success).toBe(true)
        }
      }
    }
  })

  it('keeps the collector facts only when the collector succeeded', () => {
    const collection = {observations: [], facts: {a: 1}}

    expect(assembleAppStatus('keeweb', {kind: 'none'}, {kind: 'ok', collection}, NOW).facts).toEqual({a: 1})
    expect(assembleAppStatus('keeweb', {kind: 'none'}, {kind: 'failed'}, NOW).facts).toEqual({})
  })

  it('uses the declared source for a failed collector and config for a missing one', () => {
    const failed = assembleAppStatus('gateway', {kind: 'none'}, {kind: 'failed'}, NOW)
    const missing = assembleAppStatus('gateway', {kind: 'none'}, {kind: 'missing-config'}, NOW)

    expect(failed.observations.find(entry => entry.id === 'compose-services')).toMatchObject({
      source: 'ssh',
      result: 'unknown',
      observedAt: NOW.toISOString(),
    })
    expect(missing.observations.find(entry => entry.id === 'compose-services')).toMatchObject({
      source: 'config',
      result: 'not_measured',
      observedAt: null,
    })
  })
})

describe('a probe that returns more than one observation', () => {
  const reachability = observe({id: 'public-reachability', kind: 'reachability', source: 'http'}, 'pass', {now: NOW})
  const freshness = observe({id: 'snapshot-freshness', kind: 'reachability', source: 'http'}, 'fail', {
    now: NOW,
    detail: {reason: 'marker-stale'},
  })
  const declared = declaredVaultObservations(true)
  const resolve = (id: string, probe: ReturnType<typeof toProbeOutcome>) => {
    const entry = declared.find(candidate => candidate.id === id)
    if (entry === undefined) throw new Error(`no declaration for ${id}`)
    return resolveObservation(entry, probe, {kind: 'none'}, [], NOW)
  }

  it('hands each declared probe observation its own result by id', () => {
    const probe = toProbeOutcome([reachability, freshness])

    expect(resolve('public-reachability', probe)).toEqual(reachability)
    expect(resolve('snapshot-freshness', probe)).toEqual(freshness)
  })

  it('reports a declared observation the probe did not return as unknown/missing-result', () => {
    expect(resolve('snapshot-freshness', toProbeOutcome([reachability]))).toMatchObject({
      id: 'snapshot-freshness',
      result: 'unknown',
      detail: {reason: 'missing-result'},
    })
  })

  it('keeps a single observation as it was: the probe-owned declaration takes it whatever its id', () => {
    expect(toProbeOutcome(reachability)).toEqual({kind: 'ok', observation: reachability})
    expect(assembleAppStatus('keeweb', toProbeOutcome(reachability), {kind: 'none'}, NOW).observations[0]).toEqual(
      reachability,
    )
  })

  it('treats an empty list as no result', () => {
    expect(toProbeOutcome([])).toEqual({kind: 'none'})
  })
})

describe('worstResult', () => {
  const entry = (result: 'pass' | 'fail' | 'unknown' | 'not_measured') =>
    result === 'not_measured'
      ? notMeasured({id: 'x', kind: 'reachability'}, 'missing-config')
      : observe({id: 'x', kind: 'reachability', source: 'http'}, result, {now: NOW})

  const app = (...results: ('pass' | 'fail' | 'unknown' | 'not_measured')[]): AppStatus => ({
    app: 'keeweb',
    observations: results.map((result, index) => ({...entry(result), id: `x${index}`})),
    facts: {},
  })

  it('orders fail above unknown above not_measured above pass', () => {
    expect(worstResult(app('pass', 'not_measured', 'unknown', 'fail'), 'reachability')).toBe('fail')
    expect(worstResult(app('pass', 'not_measured', 'unknown'), 'reachability')).toBe('unknown')
    expect(worstResult(app('pass', 'not_measured'), 'reachability')).toBe('not_measured')
    expect(worstResult(app('pass', 'pass'), 'reachability')).toBe('pass')
  })

  it('returns undefined for a kind the app does not declare', () => {
    expect(worstResult(app('pass'), 'resource')).toBeUndefined()
  })
})

describe('collect helpers', () => {
  it('builds schema-valid observations and never leaks the declaration owner', () => {
    const observation = observe(declaredObservation('gateway', 'compose-services'), 'pass', {now: NOW})

    expect(observationSchema.safeParse(observation).success).toBe(true)
    expect('owner' in observation).toBe(false)
  })

  it('omits detail when none is given', () => {
    expect('detail' in observe({id: 'x', kind: 'resource', source: 'ssh'}, 'pass', {now: NOW})).toBe(false)
  })

  it('maps compose results: unknown on SSH error, fail on empty or degraded, pass when ok', () => {
    const spec = declaredObservation('umami', 'compose-services')
    const service = {service: 'umami', state: 'running', health: 'healthy'}

    expect(composeObservation(spec, {ok: false, services: [], error: 'boom'})).toMatchObject({result: 'unknown'})
    expect(composeObservation(spec, {ok: true, services: []})).toMatchObject({result: 'fail'})
    expect(composeObservation(spec, {ok: false, services: [service]})).toMatchObject({result: 'fail'})
    expect(composeObservation(spec, {ok: true, services: [service]})).toMatchObject({result: 'pass'})
  })
})
