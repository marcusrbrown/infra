import type {OperatorInputsDeps} from '../../../lib/vault/operator-inputs'

import {CANONICAL_CLIPROXY_URL, dailyInput} from '../../../lib/vault/daily-input'

const MANAGEMENT_KEY_ENV = 'CLIPROXY_MANAGEMENT_KEY'

/**
 * The CLIProxyAPI management key for a daily command. An explicit `--key` wins. Otherwise, locally, it is read from the
 * store (one Touch ID, the shared record the manifest names); under GitHub Actions it is the injected environment. There
 * is no local fallback to the shell's environment or a `.env`. A stored key is sent only to the canonical proxy origin:
 * with a `baseUrl` that is anything else (a `CLIPROXY_URL` or `--url`), it refuses before the store is read.
 */
export async function resolveManagementKey(
  input: string | undefined,
  command: string,
  deps: OperatorInputsDeps = {},
  baseUrl?: string,
): Promise<string> {
  if (input) return input
  const key = await dailyInput(
    {
      name: 'CLIPROXY_MANAGEMENT_KEY',
      inputs: 'daily:cliproxy',
      command,
      flag: '--key',
      ...(baseUrl === undefined ? {} : {destination: {url: baseUrl, canonical: CANONICAL_CLIPROXY_URL}}),
    },
    deps,
  )
  if (!key) {
    throw new Error(
      `Management API key is required. Pass --key, or store it with \`infra vault inputs set ${MANAGEMENT_KEY_ENV}\` (in GitHub Actions, set ${MANAGEMENT_KEY_ENV}).`,
    )
  }
  return key
}
