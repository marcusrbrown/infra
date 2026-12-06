import {describe, expect, it} from 'bun:test'

import {APP_IDS, APPS_ADDED_AFTER_V1, APPS_NOT_YET_DEPLOYED, HISTORY_SCHEMA_VERSION} from './history-schema'

describe('APPS_ADDED_AFTER_V1', () => {
  it('lists only known apps', () => {
    for (const app of APPS_ADDED_AFTER_V1) expect(APP_IDS).toContain(app)
  })
})

describe('the vault in the history contract', () => {
  // The live `status-history` artifact predates the vault: it has no apps/vault.json, which must read as no samples
  // rather than a malformed history. No schema version bump: only a new optional app file.
  it('is an app added after v1, so an older artifact without its file still loads', () => {
    expect(APP_IDS).toContain('vault')
    expect(APPS_ADDED_AFTER_V1).toContain('vault')
    expect(HISTORY_SCHEMA_VERSION).toBe(1)
  })
})

describe('APPS_NOT_YET_DEPLOYED', () => {
  it('lists only known apps', () => {
    for (const app of APPS_NOT_YET_DEPLOYED) expect(APP_IDS).toContain(app)
  })

  // Tripwire, not a rule: every app is deployed, so none is held off the public status pages. Replace it with the
  // new app's entry in the change that adds an app to the list.
  it('holds no app: every app is deployed', () => {
    expect(APPS_NOT_YET_DEPLOYED).toEqual([])
  })
})
