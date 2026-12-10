// ─── Stack inputs ─────────────────────────────────────────────────────────────
//
// The three secrets that go into the host `.env` (see `buildEnvFile` in stack.ts). Provisioning and the deploy both
// read them here, so one value is accepted or refused the same way by both, and provisioning refuses a bad value
// before it creates anything.

import {VAULT_DROPLET_NAME, VAULT_FIREWALL_NAME, VAULT_VOLUME_NAME} from './host'

export type EnvLike = Readonly<Record<string, string | undefined>>

export interface StackSecrets {
  githubClientId: string
  githubClientSecret: string
  oidcClientSecret: string
}

/**
 * The values go into `.env`, which compose interpolates, so `$`, quotes, `#`, backslashes and whitespace (a newline
 * included) are out. `=` is in: compose splits a line at its first `=`, so a later one is literal, and it is the
 * padding of a base64 secret.
 */
const ENV_SAFE = /^[\w.~=-]+$/

const FIELDS = [
  {field: 'githubClientId', name: 'VAULT_DEX_GITHUB_CLIENT_ID', min: 8, max: 64},
  {field: 'githubClientSecret', name: 'VAULT_DEX_GITHUB_CLIENT_SECRET', min: 16, max: 128},
  {field: 'oidcClientSecret', name: 'VAULT_OIDC_CLIENT_SECRET', min: 32, max: 128},
] as const satisfies readonly {field: keyof StackSecrets; name: string; min: number; max: number}[]

function check(name: string, value: string, min: number, max: number): string {
  if (value === '') throw new Error(`${name} is required for deploy`)
  // The value is never echoed: a malformed secret may be the wrong secret.
  if (!ENV_SAFE.test(value)) {
    throw new Error(`${name} must use only letters, digits and the characters . _ ~ = - (it goes into the host .env)`)
  }
  if (value.length < min || value.length > max) {
    throw new Error(`${name} must be ${min} to ${max} characters long`)
  }
  return value
}

/** Checks values exactly as they will be written. Throws, naming the input and never its value. */
export function validateStackSecrets(secrets: StackSecrets): StackSecrets {
  for (const {field, name, min, max} of FIELDS) check(name, secrets[field], min, max)
  return secrets
}

/** Reads the three secrets from the environment, trimmed, and validates them. */
export function readStackSecrets(env: EnvLike): StackSecrets {
  const read = (name: string): string => env[name]?.trim() ?? ''
  return validateStackSecrets({
    githubClientId: read('VAULT_DEX_GITHUB_CLIENT_ID'),
    githubClientSecret: read('VAULT_DEX_GITHUB_CLIENT_SECRET'),
    oidcClientSecret: read('VAULT_OIDC_CLIENT_SECRET'),
  })
}

/**
 * The OIDC client secret alone, for `vault configure`, which writes it to the store and does not need the other two.
 * Unset or blank is `undefined`: a run that changes nothing in the OIDC config never needs it. A set value is checked
 * exactly like the deploy checks it.
 */
export function readOidcClientSecret(env: EnvLike): string | undefined {
  const value = env.VAULT_OIDC_CLIENT_SECRET?.trim() ?? ''
  if (value === '') return undefined
  const {name, min, max} = FIELDS.find(entry => entry.field === 'oidcClientSecret') ?? FIELDS[2]
  return check(name, value, min, max)
}

/**
 * The data volume's DigitalOcean name: `vault-data`, or `vault-data-<lower-case words>` for a restore that keeps the
 * original beside it. The family is the one the volume backup selects from, and the name is safe in a device path.
 * DigitalOcean allows 64 characters.
 */
const DATA_VOLUME_RE = /^vault-data(?:-[a-z\d]+)*$/
const DATA_VOLUME_MAX = 64

/** Checks a data volume name. Throws naming `VAULT_DATA_VOLUME` and never the value. */
export function validateDataVolumeName(name: string): string {
  if (name.length > DATA_VOLUME_MAX || !DATA_VOLUME_RE.test(name)) {
    throw new Error(
      `VAULT_DATA_VOLUME must be vault-data or vault-data-<lower-case letters, digits and hyphens>, at most ${DATA_VOLUME_MAX} characters`,
    )
  }
  return name
}

/** `VAULT_DATA_VOLUME`, trimmed and validated. Unset or blank is `vault-data`. */
export function readDataVolumeName(env: EnvLike): string {
  const value = env.VAULT_DATA_VOLUME?.trim() ?? ''
  return value === '' ? VAULT_VOLUME_NAME : validateDataVolumeName(value)
}

/**
 * A rehearsal restore runs beside production, so it needs its own droplet and firewall names. They are `vault-<lower-case
 * words>`, never a production name, and only a restore (`VAULT_RESTORE_UUID`) may use one: a first install or a repair
 * always targets `vault` and `vault-fw`. A droplet name also stays out of the `vault-data` volume family.
 */
const RESTORE_NAME_RE = /^vault-[a-z\d]+(?:-[a-z\d]+)*$/
const RESTORE_NAME_MAX = 64
const PRODUCTION_NAMES: readonly string[] = [VAULT_DROPLET_NAME, VAULT_FIREWALL_NAME]

function validateRestoreName(
  variable: string,
  fallback: string,
  name: string,
  restore: boolean,
  family: boolean,
): string {
  if (name === fallback) return name
  if (!restore) {
    throw new Error(
      `${variable} names something other than ${fallback}, which only makes sense for a restore. Set VAULT_RESTORE_UUID, or unset ${variable}.`,
    )
  }
  if (
    name.length > RESTORE_NAME_MAX ||
    !RESTORE_NAME_RE.test(name) ||
    PRODUCTION_NAMES.includes(name) ||
    (family && name.startsWith('vault-data'))
  ) {
    throw new Error(
      `${variable} must be vault-<lower-case letters, digits and hyphens>, at most ${RESTORE_NAME_MAX} characters, and not ${PRODUCTION_NAMES.join(' or ')}${family ? ' or a vault-data name' : ''}`,
    )
  }
  return name
}

function readRestoreName(
  env: EnvLike,
  variable: string,
  fallback: string,
  check: (name: string, restore: boolean) => string,
): string {
  const raw = env[variable]
  if (raw === undefined) return fallback
  const value = raw.trim()
  if (value === '') throw new Error(`${variable} is set but empty. Unset it to use ${fallback}`)
  // A production name given explicitly is refused: it would aim a rehearsal at production.
  if (value === fallback || PRODUCTION_NAMES.includes(value)) {
    throw new Error(
      `${variable} must not be a production name (${PRODUCTION_NAMES.join(' or ')}). Unset it to use ${fallback}`,
    )
  }
  // The same parser as provisioning: a blank or malformed UUID is an error here too, never a quiet "not a restore".
  return check(value, readRestoreUuid(env) !== undefined)
}

/** Checks a droplet name. Throws naming `VAULT_DROPLET_NAME` and never the value. */
export function validateDropletName(name: string, restore: boolean): string {
  return validateRestoreName('VAULT_DROPLET_NAME', VAULT_DROPLET_NAME, name, restore, true)
}

/** Checks a firewall name. Throws naming `VAULT_FIREWALL_NAME` and never the value. */
export function validateFirewallName(name: string, restore: boolean): string {
  return validateRestoreName('VAULT_FIREWALL_NAME', VAULT_FIREWALL_NAME, name, restore, false)
}

/** `VAULT_DROPLET_NAME`, trimmed and validated. Unset is `vault`; set but blank is an error. */
export function readDropletName(env: EnvLike): string {
  return readRestoreName(env, 'VAULT_DROPLET_NAME', VAULT_DROPLET_NAME, validateDropletName)
}

/** `VAULT_FIREWALL_NAME`, trimmed and validated. Unset is `vault-fw`; set but blank is an error. */
export function readFirewallName(env: EnvLike): string {
  return readRestoreName(env, 'VAULT_FIREWALL_NAME', VAULT_FIREWALL_NAME, validateFirewallName)
}

/**
 * The data volume prefix only a rehearsal uses. Rehearsal mode requires it, and every other mode refuses it, so a resumed
 * rehearsal that lost its droplet or firewall name stops instead of becoming an ordinary restore, and a production
 * rollback volume (`vault-data-restore-<date>`) can never be a rehearsal volume.
 */
export const REHEARSAL_VOLUME_PREFIX = 'vault-data-rehearsal-'

/**
 * Rehearsal mode: a restore that carries a droplet or a firewall name runs beside production, so all three names (droplet,
 * firewall, data volume) must be set to non-production values, and the volume must start with the rehearsal prefix. A
 * restore without those names is an ordinary restore and refuses a rehearsal volume. Throws, naming each missing
 * variable, before any cloud call: a half-set rehearsal would attach production's resources.
 */
export function rehearsalMode(
  names: {dropletName: string; firewallName: string; volumeName: string},
  restore: boolean,
): boolean {
  const active = restore && (names.dropletName !== VAULT_DROPLET_NAME || names.firewallName !== VAULT_FIREWALL_NAME)
  const hasPrefix =
    names.volumeName.startsWith(REHEARSAL_VOLUME_PREFIX) && names.volumeName.length > REHEARSAL_VOLUME_PREFIX.length
  if (!active) {
    if (names.volumeName.startsWith(REHEARSAL_VOLUME_PREFIX)) {
      throw new Error(
        `VAULT_DATA_VOLUME starts with ${REHEARSAL_VOLUME_PREFIX}, which only a rehearsal uses. A rehearsal also needs VAULT_RESTORE_UUID, VAULT_DROPLET_NAME and VAULT_FIREWALL_NAME, and none of the last two is set. Set them all to resume it, or use another volume name. Nothing was created.`,
      )
    }
    return false
  }
  const missing = [
    ...(names.dropletName === VAULT_DROPLET_NAME ? ['VAULT_DROPLET_NAME'] : []),
    ...(names.firewallName === VAULT_FIREWALL_NAME ? ['VAULT_FIREWALL_NAME'] : []),
    ...(names.volumeName === VAULT_VOLUME_NAME ? ['VAULT_DATA_VOLUME'] : []),
  ]
  if (missing.length > 0) {
    throw new Error(
      `Rehearsal mode (a restore with a droplet or firewall name) needs all three names, each a non-production value. Missing: ${missing.join(', ')}. Nothing was created.`,
    )
  }
  if (!hasPrefix) {
    throw new Error(
      `Rehearsal mode needs VAULT_DATA_VOLUME to be ${REHEARSAL_VOLUME_PREFIX}<words>: any other name may be a production volume, such as a rollback copy. Nothing was created.`,
    )
  }
  return true
}

/** A filesystem UUID as `blkid` prints it: 8-4-4-4-12 hex digits. */
const FS_UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

/**
 * `VAULT_RESTORE_UUID`, the filesystem UUID of the volume a restore expects, from the offline kit. Unset is `undefined`:
 * not a restore. A variable that is set must hold a UUID: an empty or blank value is an error, never a quiet fall back to
 * a first install. The value is trimmed and lower-cased. The error names the input and never the value.
 */
export function readRestoreUuid(env: EnvLike): string | undefined {
  const raw = env.VAULT_RESTORE_UUID
  if (raw === undefined) return undefined
  return validateRestoreUuid(raw.trim().toLowerCase())
}

export function validateRestoreUuid(value: string): string {
  if (!FS_UUID_RE.test(value)) {
    throw new Error('VAULT_RESTORE_UUID must be a filesystem UUID (8-4-4-4-12 hex digits, as blkid prints it)')
  }
  return value
}
