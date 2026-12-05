// ─── Stack inputs ─────────────────────────────────────────────────────────────
//
// The three secrets that go into the host `.env` (see `buildEnvFile` in stack.ts). Provisioning and the deploy both
// read them here, so one value is accepted or refused the same way by both, and provisioning refuses a bad value
// before it creates anything.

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
