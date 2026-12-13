import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import type {VaultReply} from './client'

import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'

import {readSecretRecord, type SecretReadFailure} from './secrets'

/**
 * The read side for a command that takes its inputs from the store. A command names itself (`deploy:gateway`,
 * `provision:umami`), the manifest says which names it declares, and this reads each record those names live in once,
 * through one session the caller already opened (one Touch ID covers the reads and anything else the command signs).
 * It returns exactly the declared names that are present: a field the command did not declare never leaves the record.
 *
 * The caller hands the result to a child as an explicit env map under `--env-file=/dev/null`. There is no fallback to
 * `process.env` and no fallback to a `.env`: a name that is missing is reported by name and stays missing. A message
 * here names records and inputs and never a value.
 */

type RecordApi = (method: 'GET' | 'PUT', path: string, body?: unknown) => Promise<VaultReply>

export type ResolveResult =
  | {
      ok: true
      /** The declared names that hold a non-blank value, and those values. Never log this object. */
      values: Record<string, string>
      /** Declared names the store has no value for. `derived` counts as required: a host name is not optional. */
      missing: {required: string[]; optional: string[]}
      /** Declared names the store never holds (the offline kit, or a workflow): the caller supplies them itself. */
      notFromStore: string[]
    }
  | {ok: false; reason: Exclude<SecretReadFailure, 'not-found' | 'invalid-path'>; record: string; message: string}

const NEXT_STEP: Record<Exclude<SecretReadFailure, 'not-found' | 'invalid-path'>, string> = {
  denied:
    'The session has expired or been revoked, or the operator policy does not cover this record yet. Run `infra login`; if it persists, apply the policies with `bun packages/cli/src/cli.ts vault configure`.',
  unreachable: 'Check the store with `infra vault status`.',
  unexpected: 'Check the store with `infra vault status`: it may be sealed (`infra vault unseal`).',
}

export async function resolveCommandInputs(
  manifest: InputManifest,
  command: string,
  api: RecordApi,
): Promise<ResolveResult> {
  const declared = inputsForCommand(manifest, command)
  const records = [...new Set(declared.flatMap(input => (input.record === null ? [] : [input.record])))].toSorted()

  const held = new Map<string, Record<string, unknown>>()
  for (const record of records) {
    const read = await readSecretRecord(api, record)
    if (read.ok) held.set(record, read.fields)
    else if (read.reason === 'not-found') held.set(record, {})
    else if (read.reason === 'invalid-path')
      throw new Error(`The manifest names ${record}, which is not a valid record path.`)
    else {
      return {
        ok: false,
        reason: read.reason,
        record,
        message: `Could not read ${record} for ${command} (${read.reason}). ${NEXT_STEP[read.reason]} Nothing was run.`,
      }
    }
  }

  const values: Record<string, string> = {}
  const missing = {required: [] as string[], optional: [] as string[]}
  const notFromStore: string[] = []
  for (const input of declared) {
    if (input.record === null) {
      notFromStore.push(input.name)
      continue
    }
    const value = held.get(input.record)?.[input.name]
    if (typeof value === 'string' && value.trim() !== '') values[input.name] = value
    else missing[input.requirement === 'optional' ? 'optional' : 'required'].push(input.name)
  }
  return {ok: true, values, missing, notFromStore}
}
