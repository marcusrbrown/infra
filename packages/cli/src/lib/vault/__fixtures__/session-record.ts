import {chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'

import {spyOn} from 'bun:test'

import {nodeIo} from '../status-token-file'
import {FAKE_ORIGIN} from './fakes'

/**
 * The operator session record on disk, written and read as raw text so a test does not depend on the code it checks.
 * `home` is always a temporary directory.
 */
export const recordFile = (home: string): string => join(home, '.config', 'infra', 'operator-session.json')

export function putRecordText(home: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(recordFile(home)), {recursive: true})
  writeFileSync(recordFile(home), text)
  chmodSync(recordFile(home), mode)
}

export function putRecord(home: string, expiresAt: string, origin: string = FAKE_ORIGIN): void {
  putRecordText(home, JSON.stringify({version: 1, origin, expiresAt}))
}

export function recordText(home: string): string | undefined {
  return existsSync(recordFile(home)) ? readFileSync(recordFile(home), 'utf8') : undefined
}

/** The write fails and the removal does not: the temporary file cannot be renamed over the record. */
export function failRecordWrites() {
  return spyOn(nodeIo, 'renameSync').mockImplementation(() => {
    throw new Error('rename refused')
  })
}

/** Both fail: nothing in the directory can be created or removed. `unlockRecord` before the home is deleted. */
export const lockRecord = (home: string): void => chmodSync(dirname(recordFile(home)), 0o500)

export function unlockRecord(home: string): void {
  if (existsSync(dirname(recordFile(home)))) chmodSync(dirname(recordFile(home)), 0o700)
}
