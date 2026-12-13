/**
 * The vault provisioning's restore and rehearsal selectors, as explicit flags of `infra run provision:vault`.
 *
 * `provision:vault` reads four names to choose what it restores or rehearses: the volume's filesystem UUID, the data
 * volume and, for a rehearsal that runs beside production, a droplet and a firewall name. They used to come from the shell
 * the command was started in. They are now flags, so the parent environment is never read for them and a stale export
 * cannot aim a run at the wrong volume:
 *
 *   --restore-uuid <uuid>      VAULT_RESTORE_UUID
 *   --data-volume <name>       VAULT_DATA_VOLUME
 *   --droplet-name <name>      VAULT_DROPLET_NAME
 *   --firewall-name <name>     VAULT_FIREWALL_NAME
 *
 * The rules are the ones `apps/vault/src/inputs.ts` applies, copied here because `packages/` never imports `apps/`
 * (`restore-selectors.test.ts` pins the two together). The CLI refuses an incomplete or malformed set before it spawns the
 * script, and a message names the flag and never the value.
 */

export interface RestoreSelectors {
  uuid?: string
  dataVolume?: string
  dropletName?: string
  firewallName?: string
}

export type TakenSelectors = {ok: true; selectors: RestoreSelectors; rest: string[]} | {ok: false; message: string}

const FLAGS = {
  '--restore-uuid': 'uuid',
  '--data-volume': 'dataVolume',
  '--droplet-name': 'dropletName',
  '--firewall-name': 'firewallName',
} as const satisfies Record<string, keyof RestoreSelectors>

type Flag = keyof typeof FLAGS

const ENV_NAMES: Record<keyof RestoreSelectors, string> = {
  uuid: 'VAULT_RESTORE_UUID',
  dataVolume: 'VAULT_DATA_VOLUME',
  dropletName: 'VAULT_DROPLET_NAME',
  firewallName: 'VAULT_FIREWALL_NAME',
}

const PRODUCTION_DROPLET = 'vault'
const PRODUCTION_FIREWALL = 'vault-fw'
const PRODUCTION_VOLUME = 'vault-data'
const REHEARSAL_VOLUME_PREFIX = 'vault-data-rehearsal-'
const FS_UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/
const DATA_VOLUME_RE = /^vault-data(?:-[a-z\d]+)*$/
const RESTORE_NAME_RE = /^vault-[a-z\d]+(?:-[a-z\d]+)*$/
const NAME_MAX = 64

const isFlag = (arg: string): arg is Flag => Object.keys(FLAGS).includes(arg)

/** The names `provision.ts` reads, from the selectors that were given. The parent environment contributes nothing. */
export function selectorEnv(selectors: RestoreSelectors): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of Object.keys(ENV_NAMES) as (keyof RestoreSelectors)[]) {
    const value = selectors[key]
    if (value !== undefined) env[ENV_NAMES[key]] = value
  }
  return env
}

function flagOf(key: keyof RestoreSelectors): string {
  return (Object.keys(FLAGS) as Flag[]).find(flag => FLAGS[flag] === key) ?? key
}

/** Takes the four selector flags out of an argument list and validates them as one set. */
export function takeRestoreSelectors(args: readonly string[]): TakenSelectors {
  const selectors: RestoreSelectors = {}
  const rest: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    if (!isFlag(name)) {
      rest.push(arg)
      continue
    }
    let value: string | undefined
    if (equals === -1) {
      value = args[index + 1]
      if (value === undefined || (value.startsWith('-') && value !== '')) {
        return {ok: false, message: `${name} needs a value. Nothing was run.`}
      }
      index += 1
    } else {
      value = arg.slice(equals + 1)
    }
    const key = FLAGS[name]
    if (selectors[key] !== undefined) return {ok: false, message: `${name} was given twice. Nothing was run.`}
    selectors[key] = value.trim()
  }
  return check(selectors, rest)
}

function check(selectors: RestoreSelectors, rest: string[]): TakenSelectors {
  const refuse = (message: string): TakenSelectors => ({ok: false, message: `${message} Nothing was run.`})
  const {dataVolume, dropletName, firewallName} = selectors

  if (selectors.uuid !== undefined) {
    const uuid = selectors.uuid.toLowerCase()
    if (!FS_UUID_RE.test(uuid)) {
      return refuse('--restore-uuid must be a filesystem UUID (8-4-4-4-12 hex digits, as blkid prints it).')
    }
    selectors.uuid = uuid
  }
  if (dataVolume !== undefined && (dataVolume.length > NAME_MAX || !DATA_VOLUME_RE.test(dataVolume))) {
    return refuse('--data-volume must be vault-data or vault-data-<lower-case letters, digits and hyphens>.')
  }
  if (
    dropletName !== undefined &&
    (dropletName.length > NAME_MAX ||
      !RESTORE_NAME_RE.test(dropletName) ||
      dropletName === PRODUCTION_DROPLET ||
      dropletName === PRODUCTION_FIREWALL ||
      dropletName.startsWith('vault-data'))
  ) {
    return refuse(
      '--droplet-name must be vault-<lower-case letters, digits and hyphens>, not vault, vault-fw or a vault-data name.',
    )
  }
  if (
    firewallName !== undefined &&
    (firewallName.length > NAME_MAX ||
      !RESTORE_NAME_RE.test(firewallName) ||
      firewallName === PRODUCTION_DROPLET ||
      firewallName === PRODUCTION_FIREWALL)
  ) {
    return refuse('--firewall-name must be vault-<lower-case letters, digits and hyphens>, not vault or vault-fw.')
  }

  const restore = selectors.uuid !== undefined
  const names = [dropletName, firewallName].some(name => name !== undefined)
  if (names) {
    // A rehearsal runs beside production: a half-set one would attach production's resources.
    const missing = (['uuid', 'dropletName', 'firewallName', 'dataVolume'] as const)
      .filter(key => selectors[key] === undefined || (key === 'dataVolume' && dataVolume === PRODUCTION_VOLUME))
      .map(flagOf)
    if (missing.length > 0) {
      return refuse(
        `A rehearsal (a droplet or firewall name) needs --restore-uuid, --droplet-name, --firewall-name and a rehearsal --data-volume together. Missing: ${missing.join(', ')}.`,
      )
    }
    if (dataVolume === undefined || !dataVolume.startsWith(REHEARSAL_VOLUME_PREFIX)) {
      return refuse(`A rehearsal needs --data-volume to be ${REHEARSAL_VOLUME_PREFIX}<words>.`)
    }
    return {ok: true, selectors, rest}
  }
  if (dataVolume !== undefined && dataVolume.startsWith(REHEARSAL_VOLUME_PREFIX)) {
    return refuse(
      `--data-volume ${REHEARSAL_VOLUME_PREFIX}<words> is only for a rehearsal, which also needs --restore-uuid, --droplet-name and --firewall-name.`,
    )
  }
  if (dataVolume !== undefined && dataVolume !== PRODUCTION_VOLUME && !restore) {
    return refuse(
      '--data-volume names a volume other than vault-data, which only makes sense for a restore: add --restore-uuid.',
    )
  }
  return {ok: true, selectors, rest}
}
