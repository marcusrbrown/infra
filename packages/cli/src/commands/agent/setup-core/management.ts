import type {OperatorInputsDeps} from '../../../lib/vault/operator-inputs'

import {dailyInput} from '../../../lib/vault/daily-input'

const MANAGEMENT_KEY_ENV = 'CLIPROXY_MANAGEMENT_KEY'

/**
 * The CLIProxyAPI management key for a daily command. An explicit `--key` wins. Otherwise, locally, it is read from the
 * store (one Touch ID, the shared record the manifest names); under GitHub Actions it is the injected environment. There
 * is no local fallback to the shell's environment or a `.env`.
 */
export async function resolveManagementKey(
  input: string | undefined,
  command: string,
  deps: OperatorInputsDeps = {},
): Promise<string> {
  if (input) return input
  const key = await dailyInput({name: 'CLIPROXY_MANAGEMENT_KEY', inputs: 'daily:cliproxy', command}, deps)
  if (!key) {
    throw new Error(
      `Management API key is required. Pass --key, or store it with \`infra vault inputs set ${MANAGEMENT_KEY_ENV}\` (in GitHub Actions, set ${MANAGEMENT_KEY_ENV}).`,
    )
  }
  return key
}
