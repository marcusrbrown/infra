import type {VaultReply} from './client'

/**
 * Reads of KV v2 paths through the store. A command declares the paths it reads; this module reads one path at a time
 * and returns its string values. The status token can read `config/hosts` and nothing else, and the store enforces it:
 * a refused read is `denied`, never a retry on another path.
 */

export const KV_MOUNT = 'kv'
/** Host names, not secrets. Both tiers can read it. */
export const HOSTS_PATH = 'config/hosts'

/** `<app>/<name>[/<more>]`: lower-case app, then segments with no dot-only part, so `..` cannot leave the mount. */
const SECRET_PATH = /^[a-z][a-z\d-]*(?:\/[A-Za-z\d][\w.-]*)+$/

export type SecretReadFailure = 'invalid-path' | 'denied' | 'not-found' | 'unreachable' | 'unexpected'

export type SecretRead = {ok: true; values: Record<string, string>} | {ok: false; reason: SecretReadFailure}

type ReadApi = (method: 'GET', path: string) => Promise<VaultReply>

export async function readSecret(api: ReadApi, path: string): Promise<SecretRead> {
  if (!SECRET_PATH.test(path) || path.split('/').some(segment => segment === '.' || segment === '..')) {
    return {ok: false, reason: 'invalid-path'}
  }
  const reply = await api('GET', `${KV_MOUNT}/data/${path}`)
  if (reply.kind === 'unreachable') return {ok: false, reason: 'unreachable'}
  if (reply.status === 403) return {ok: false, reason: 'denied'}
  if (reply.status === 404) return {ok: false, reason: 'not-found'}
  if (reply.status !== 200) return {ok: false, reason: 'unexpected'}
  const data = (reply.body as {data?: {data?: unknown}} | null)?.data?.data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return {ok: false, reason: 'unexpected'}
  const values: Record<string, string> = {}
  for (const [name, value] of Object.entries(data)) {
    if (typeof value === 'string') values[name] = value
  }
  return {ok: true, values}
}

export function readHosts(api: ReadApi): Promise<SecretRead> {
  return readSecret(api, HOSTS_PATH)
}
