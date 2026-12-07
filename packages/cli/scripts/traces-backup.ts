#!/usr/bin/env bun
/// <reference types="bun" />

/**
 * Repo-local, non-published daily backup of the trace data volume. Run by `.github/workflows/traces-backup.yaml`.
 *
 * The engine, its guards and the three commands (`backup`, `issue`, `notify`) are in `volume-backup.ts`; this file binds
 * them to the trace stack's names.
 *
 * Environment inputs:
 * - `TRACES_SNAPSHOT_DO_TOKEN`  `backup` only: a repository secret, scoped to volume and snapshot actions. Required once
 *                               `TRACES_DOMAIN` is set.
 * - `TRACES_DOMAIN`             `backup`: repository variable, documented value `traces.fro.bot`. Unset means the stack
 *                               is not deployed yet; set means it exists (the droplet is found by name).
 */

import {
  createVolumeBackup,
  runBackupEntry,
  type BackupProfile,
  type BackupResult,
  type Snapshot,
  type VolumeScope,
} from './volume-backup'

export {
  API_ORIGIN,
  MAX_DELETES_PER_RUN,
  MAX_NEWEST_AGE_HOURS,
  planBackupAlert,
  readAlertEnv,
  READBACK_ATTEMPTS,
  READBACK_INTERVAL_MS,
  RETENTION_DAYS,
} from './volume-backup'
export type {BackupResult, Snapshot, VolumeScope}

export const ALERT_LABEL = 'traces-backup-failure'
export const REAL_MARKER = '<!-- traces-backup-alert:v1 -->'
export const REHEARSAL_MARKER = '<!-- traces-backup-alert-rehearsal:v1 -->'

/** The droplet that carries the volume. Mirrors `TRACES_DROPLET_NAME` in `apps/traces/src/host.ts` (a test pins it). */
export const DROPLET_NAME = 'traces'
/** The volume name family. Mirrors `TRACES_VOLUME_NAME` in `apps/traces/src/host.ts` (a test pins it). */
export const VOLUME_NAME = 'traces-data'
/** The tag this job puts on every snapshot it creates. */
export const SNAPSHOT_TAG = 'traces-backup'

const PROFILE: BackupProfile = {
  dropletName: DROPLET_NAME,
  volumeName: VOLUME_NAME,
  snapshotTag: SNAPSHOT_TAG,
  snapshotPrefix: 'traces',
  tokenVariable: 'TRACES_SNAPSHOT_DO_TOKEN',
  deployedVariable: 'TRACES_DOMAIN',
  isDeployed: value => value !== '',
  notDeployed: {
    notice:
      '::notice::TRACES_DOMAIN not set, so the trace stack is treated as not deployed yet. No snapshot was taken.',
    summary: '- Trace snapshot backup: not deployed yet (TRACES_DOMAIN is not set)',
  },
  summaryName: 'Trace snapshot backup',
  alert: {
    label: ALERT_LABEL,
    labelDescription: 'Trace data snapshot backup failures',
    realMarker: REAL_MARKER,
    rehearsalMarker: REHEARSAL_MARKER,
    backupName: 'Trace data backup',
    dataNoun: 'trace data',
    alertName: 'Trace backup alert',
    runbookPath: 'docs/runbooks/trace-collection.md',
  },
}

export const {
  buildDiscordContent,
  isDaily,
  isFamilyVolume,
  isOurs,
  reconcileBackupAlert,
  runBackup,
  runIssueStep,
  runNotifyStep,
  scopeOf,
  selectLiveVolume,
  snapshotName,
} = createVolumeBackup(PROFILE)

if (import.meta.main) {
  await runBackupEntry(createVolumeBackup(PROFILE), 'traces-backup.ts')
}
