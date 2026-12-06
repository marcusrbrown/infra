#!/usr/bin/env bun
/// <reference types="bun" />

/**
 * Repo-local, non-published daily backup of the secret store's data volume. Run by `.github/workflows/vault-backup.yaml`.
 *
 * It takes the DigitalOcean volume snapshot and nothing else. It holds no OpenBao credential and no deploy credential:
 * the Raft snapshot and its freshness marker are written on the host by a systemd timer, and the workflow runs after
 * that timer's window so the volume snapshot carries the newest Raft snapshot.
 *
 * The engine, its guards and the three commands (`backup`, `issue`, `notify`) are in `volume-backup.ts`; this file binds
 * them to the store's names.
 *
 * Environment inputs:
 * - `VAULT_SNAPSHOT_DO_TOKEN`  `backup` only: a repository secret, scoped to volume and snapshot actions. Required once
 *                              `VAULT_DEPLOY_ENABLED` is `true`.
 * - `VAULT_DEPLOY_ENABLED`     `backup`: repository variable. Exactly `true` means the host exists (the droplet is found
 *                              by name); anything else means it is not deployed yet.
 */

import {createVolumeBackup, runBackupEntry, type BackupProfile} from './volume-backup'

export {planBackupAlert, readAlertEnv} from './volume-backup'

export const ALERT_LABEL = 'vault-backup-failure'
export const REAL_MARKER = '<!-- vault-backup-alert:v1 -->'
export const REHEARSAL_MARKER = '<!-- vault-backup-alert-rehearsal:v1 -->'

/** The droplet that carries the volume. Mirrors `VAULT_DROPLET_NAME` in `apps/vault/src/host.ts` (a test pins it). */
export const DROPLET_NAME = 'vault'
/** The volume name family. Mirrors `VAULT_VOLUME_NAME` in `apps/vault/src/host.ts` (a test pins it). */
export const VOLUME_NAME = 'vault-data'
/** The tag this job puts on every snapshot it creates. */
export const SNAPSHOT_TAG = 'vault-backup'

export const SNAPSHOT_TOKEN_VARIABLE = 'VAULT_SNAPSHOT_DO_TOKEN'
export const DEPLOYED_VARIABLE = 'VAULT_DEPLOY_ENABLED'

export const PROFILE: BackupProfile = {
  dropletName: DROPLET_NAME,
  volumeName: VOLUME_NAME,
  snapshotTag: SNAPSHOT_TAG,
  snapshotPrefix: 'vault',
  tokenVariable: SNAPSHOT_TOKEN_VARIABLE,
  deployedVariable: DEPLOYED_VARIABLE,
  isDeployed: value => value === 'true',
  notDeployed: {
    notice: `::notice::${DEPLOYED_VARIABLE} is not true, so the secret store is treated as not deployed yet. No snapshot was taken.`,
    summary: `- Vault snapshot backup: not deployed yet (${DEPLOYED_VARIABLE} is not true)`,
  },
  summaryName: 'Vault snapshot backup',
  alert: {
    label: ALERT_LABEL,
    labelDescription: 'Secret store snapshot backup failures',
    realMarker: REAL_MARKER,
    rehearsalMarker: REHEARSAL_MARKER,
    backupName: 'Secret store backup',
    dataNoun: 'secret store data',
    alertName: 'Vault backup alert',
    runbookPath: 'docs/runbooks/vault.md',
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
  await runBackupEntry(createVolumeBackup(PROFILE), 'vault-backup.ts')
}
