import {describe, expect, it} from 'bun:test'

import {OBSERVATION_KINDS_BY_ID} from './history-schema'
import {
  classifyFailedUnits,
  classifySnapshotMarker,
  VAULT_FAILED_UNITS_PATH,
  VAULT_SNAPSHOT_MARKER_ENABLED,
  VAULT_SNAPSHOT_MARKER_PATH,
  VAULT_SNAPSHOT_MAX_AGE_MS,
  vaultObservationKinds,
} from './vault-snapshot-marker'

const NOW = new Date('2026-12-05T12:00:00.000Z')
const hoursAgo = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString()

describe('classifyFailedUnits', () => {
  it('reads one timestamp and one count, with or without the trailing newline', () => {
    expect(classifyFailedUnits(`${hoursAgo(2)} 0\n`, NOW)).toEqual({status: 'counted', at: hoursAgo(2), count: 0})
    expect(classifyFailedUnits(`${hoursAgo(2)} 12`, NOW)).toEqual({status: 'counted', at: hoursAgo(2), count: 12})
  })

  it('is stale past the same limit as the marker, and then carries no count', () => {
    expect(classifyFailedUnits(`${hoursAgo(35.9)} 1\n`, NOW).status).toBe('counted')
    expect(classifyFailedUnits(`${hoursAgo(36.1)} 0\n`, NOW)).toEqual({status: 'stale', at: hoursAgo(36.1)})
  })

  it('is invalid for anything that is not exactly a time and a plain count', () => {
    const at = hoursAgo(1)
    for (const body of [
      '',
      '0',
      at,
      `${at}\n`,
      `${at} \n`,
      `${at}  0\n`,
      `${at} -1\n`,
      `${at} 1.5\n`,
      `${at} 02\n`,
      `${at} 1234567\n`,
      `${at} zero\n`,
      `${at} 1 logrotate.service\n`,
      `${at} 0\n\n`,
      `${at} 0\n${at} 0\n`,
      `yesterday 0\n`,
    ]) {
      expect(classifyFailedUnits(body, NOW).status, JSON.stringify(body)).toBe('invalid')
    }
  })

  it('is invalid for a count dated in the future, beyond clock skew', () => {
    expect(classifyFailedUnits(`${hoursAgo(-1)} 0\n`, NOW).status).toBe('invalid')
    expect(classifyFailedUnits(`${hoursAgo(-0.05)} 0\n`, NOW).status).toBe('counted')
  })

  it('is served at its own path, so the marker stays one timestamp', () => {
    expect(VAULT_FAILED_UNITS_PATH).toBe('/failed-units')
  })
})

describe('classifySnapshotMarker', () => {
  it('is fresh for a timestamp inside the threshold, with or without a trailing newline', () => {
    expect(classifySnapshotMarker(`${hoursAgo(2)}\n`, NOW)).toEqual({status: 'fresh', at: hoursAgo(2)})
    expect(classifySnapshotMarker(hoursAgo(35.9), NOW).status).toBe('fresh')
  })

  it('is stale once the marker is older than 36 hours', () => {
    expect(VAULT_SNAPSHOT_MAX_AGE_MS).toBe(36 * 3_600_000)
    expect(classifySnapshotMarker(hoursAgo(36.1), NOW)).toEqual({status: 'stale', at: hoursAgo(36.1)})
    expect(classifySnapshotMarker(hoursAgo(24 * 30), NOW).status).toBe('stale')
  })

  it('is invalid for anything but exactly one ISO timestamp', () => {
    for (const body of [
      '',
      '\n',
      'yesterday',
      '1733400000',
      `${hoursAgo(1)} extra`,
      `${hoursAgo(1)}\n${hoursAgo(2)}`,
    ]) {
      expect(classifySnapshotMarker(body, NOW).status, JSON.stringify(body)).toBe('invalid')
    }
  })

  it('is invalid for a timestamp more than five minutes in the future, so a bad clock never reads as fresh', () => {
    expect(classifySnapshotMarker(hoursAgo(-1), NOW).status).toBe('invalid')
    expect(classifySnapshotMarker(hoursAgo(-0.05), NOW).status).toBe('fresh')
  })
})

describe('the marker contract', () => {
  it('serves the marker at a fixed path on the vault host', () => {
    expect(VAULT_SNAPSHOT_MARKER_PATH).toBe('/snapshot-marker')
  })

  it('ships on: the timer and the route exist', () => {
    expect(VAULT_SNAPSHOT_MARKER_ENABLED).toBe(true)
  })

  it('adds the snapshot-freshness observation to the vault only when enabled', () => {
    expect(vaultObservationKinds(false)).toEqual({
      'public-reachability': 'reachability',
      'deploy-state': 'deploy-state',
    })
    expect(vaultObservationKinds(true)).toEqual({
      'public-reachability': 'reachability',
      'snapshot-freshness': 'reachability',
      'deploy-state': 'deploy-state',
    })
  })

  it('feeds the shared observation map from the switch', () => {
    expect(OBSERVATION_KINDS_BY_ID.vault).toEqual(vaultObservationKinds(VAULT_SNAPSHOT_MARKER_ENABLED))
  })
})
