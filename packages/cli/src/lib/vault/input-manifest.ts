import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'

import {parseInputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'

// The checked-in manifest, bundled into the CLI at build time (a JSON import), so a command that resolves its inputs
// from the store needs no checkout to know which record holds what. `apps/vault/config/inputs.json` stays the one file:
// `vault configure` and the configuration tests read the same text.
import manifestJson from '../../../../../apps/vault/config/inputs.json'

let loaded: InputManifest | undefined

/** The manifest, parsed once. A malformed file throws here, naming the record or input at fault. */
export function loadInputManifest(): InputManifest {
  loaded ??= parseInputManifest(manifestJson)
  return loaded
}

export type {InputManifest, ManifestInput} from '@marcusrbrown/infra-shared/vault/input-manifest'
