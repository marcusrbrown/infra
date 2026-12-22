import {z} from 'zod'

/**
 * The vault snapshot freshness marker: the contract between the vault host (the Raft snapshot timer writes the
 * marker and Caddy serves it) and the status probe (reads it). Both sides import this file, so neither copies a
 * constant.
 *
 * The marker is a non-secret, public file holding one UTC ISO timestamp, the time of the last *successful* Raft
 * snapshot, and nothing else. A failed snapshot leaves the old marker in place, so a stopped timer shows as a stale
 * marker even when the DigitalOcean volume snapshot still succeeds.
 */

/** Where Caddy serves the marker on the vault host. */
export const VAULT_SNAPSHOT_MARKER_PATH = '/snapshot-marker'

/** A marker older than this raises the alert. The timer runs daily. */
export const VAULT_SNAPSHOT_MAX_AGE_MS = 36 * 60 * 60_000

/** A marker dated further ahead than this is invalid, not fresh. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000

/**
 * The marker probe's switch. On: the snapshot timer and the Caddy route exist. Turning it off removes the
 * `snapshot-freshness` observation everywhere it is declared, so the status pages stop reading a path that is not
 * served: nothing else changes.
 */
export const VAULT_SNAPSHOT_MARKER_ENABLED = true as boolean

export type SnapshotMarkerVerdict =
  {status: 'fresh'; at: string} | {status: 'stale'; at: string} | {status: 'invalid'; at?: undefined}

const timestampSchema = z.iso.datetime()

/** Reads a marker body. Exactly one ISO timestamp, optionally followed by a newline. */
export function classifySnapshotMarker(body: string, now: Date): SnapshotMarkerVerdict {
  const parsed = timestampSchema.safeParse(body.endsWith('\n') ? body.slice(0, -1) : body)
  if (!parsed.success) return {status: 'invalid'}

  const age = now.getTime() - Date.parse(parsed.data)
  if (age < -MAX_FUTURE_SKEW_MS) return {status: 'invalid'}

  return {status: age > VAULT_SNAPSHOT_MAX_AGE_MS ? 'stale' : 'fresh', at: parsed.data}
}

/**
 * Where Caddy serves the count of failed systemd units on the vault host: a second public file beside the marker,
 * holding one line, the UTC ISO time it was taken and the number. Never a unit name. The snapshot timer writes it.
 */
export const VAULT_FAILED_UNITS_PATH = '/failed-units'

export type FailedUnitsVerdict =
  {status: 'counted'; at: string; count: number} | {status: 'stale'; at: string} | {status: 'invalid'}

const failedUnitsSchema = z.tuple([timestampSchema, z.string().regex(/^(?:0|[1-9]\d{0,5})$/)])

/** Reads a count body: `<time> <count>`, optionally followed by a newline. Same age limit as the marker. */
export function classifyFailedUnits(body: string, now: Date): FailedUnitsVerdict {
  const parsed = failedUnitsSchema.safeParse((body.endsWith('\n') ? body.slice(0, -1) : body).split(' '))
  if (!parsed.success) return {status: 'invalid'}

  const [at, count] = parsed.data
  const age = classifySnapshotMarker(at, now)
  if (age.status === 'invalid') return {status: 'invalid'}

  return age.status === 'stale' ? {status: 'stale', at} : {status: 'counted', at, count: Number(count)}
}

/** The vault's observation ids and their kinds, with the marker observation only when `enabled`. */
export function vaultObservationKinds(enabled: boolean): Record<string, 'reachability' | 'deploy-state'> {
  return {
    'public-reachability': 'reachability',
    ...(enabled ? {'snapshot-freshness': 'reachability' as const} : {}),
    'deploy-state': 'deploy-state',
  }
}
