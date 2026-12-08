import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'

/**
 * The SSH identity of a local deploy that runs on a certificate.
 *
 * `infra <app> deploy --local` signs an operator certificate (`packages/cli/src/lib/local-deploy-identity.ts`) and gives
 * the deploy the directory that holds the key and the certificate, in `INFRA_SSH_CERT_DIR`. With it set, every ssh and
 * scp the deploy runs gets the same policy:
 *
 * - `-F /dev/null`: the user's ssh config is never read, so no `IdentityFile`, `CertificateFile`, `User`, `ControlPath`
 *   or `ProxyCommand` of theirs joins the connection;
 * - `-i key -o CertificateFile=cert -o IdentitiesOnly=yes -o IdentityAgent=none`: the issued identity and nothing else.
 *   No agent is involved, and no static key can authenticate the run;
 * - the repo's pinned `known_hosts` as the only host-key source, the system file off, and `StrictHostKeyChecking=yes`;
 * - `ServerAliveInterval=30`, the one setting the deploys otherwise took from a user's config.
 *
 * The control socket is the app's own, in its own private directory: the policy sets none, because ssh keeps the first
 * value it reads and a master the user opened with a static key would otherwise carry the run.
 *
 * With `INFRA_SSH_CERT_DIR` unset (every host while its flag is off, and CI), `sshIdentityArgs` returns exactly what the
 * apps built before.
 */

export const SSH_CERT_DIR_ENV = 'INFRA_SSH_CERT_DIR'
export const CERT_KEY_FILE = 'id'
export const CERT_FILE = 'id-cert.pub'

const SAFE_DIR = /^\/[\w./-]+$/

/** `-F /dev/null` and the issued key, certificate and no agent. The CLI's access object and the deploys use this one list. */
export function certIdentityArgs(directory: string): string[] {
  return [
    '-F',
    '/dev/null',
    '-i',
    join(directory, CERT_KEY_FILE),
    '-o',
    `CertificateFile=${join(directory, CERT_FILE)}`,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
  ]
}

/** The repo's pinned host keys: `.github/known_hosts`, two levels above `packages/shared/server`. */
export function repoKnownHostsFile(): string {
  return resolve(import.meta.dir, '..', '..', '..', '.github', 'known_hosts')
}

let active: readonly string[] | undefined

/**
 * How long a deploy's shared ssh master may sit idle before it exits. A certificate lives 5 minutes, and once the master is
 * gone a new connection cannot authenticate, so a certificate run keeps it for 15 minutes of idle time, longer than any
 * gap between two commands of a deploy (a command that is running keeps the master up whatever this says). Other runs keep
 * the value the app chose.
 */
export const CERT_CONTROL_PERSIST = '15m'

export function certControlPersist(fallback: string): string {
  return active === undefined ? fallback : CERT_CONTROL_PERSIST
}

export function certModeActive(): boolean {
  return active !== undefined
}

/**
 * The identity options for one ssh or scp command: the certificate policy while one is active, otherwise the static key
 * the caller was given (or nothing, which leaves ssh to the agent).
 */
export function sshIdentityArgs(keyPath: string | undefined): string[] {
  if (active !== undefined) return [...active]
  return keyPath ? ['-i', keyPath, '-o', 'IdentitiesOnly=yes'] : []
}

export interface CertPolicyOptions {
  knownHostsFile?: string | undefined
}

/**
 * Turns the certificate policy on for this process when `directory` is set, and returns what undoes it.
 *
 * @throws {Error} when the directory is set but unsafe, or the key, the certificate or the pinned `known_hosts` is
 *   missing. The run never falls back to a static key: a host that moved to certificates is not to be reached the old way
 *   by accident.
 */
export function useCertPolicy(directory: string | undefined, options: CertPolicyOptions = {}): () => void {
  if (directory === undefined || directory === '') return () => undefined
  if (!SAFE_DIR.test(directory) || directory.includes('..')) {
    throw new Error(`${SSH_CERT_DIR_ENV} is not a safe absolute path`)
  }
  if (!existsSync(join(directory, CERT_KEY_FILE))) throw new Error(`${SSH_CERT_DIR_ENV} has no key`)
  if (!existsSync(join(directory, CERT_FILE))) throw new Error(`${SSH_CERT_DIR_ENV} has no certificate`)
  const knownHosts = options.knownHostsFile ?? repoKnownHostsFile()
  if (!existsSync(knownHosts))
    throw new Error('The pinned known_hosts file is missing, so no certificate run can start')

  const previous = active
  active = [
    ...certIdentityArgs(directory),
    '-o',
    `UserKnownHostsFile=${knownHosts}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ServerAliveInterval=30',
  ]
  return () => {
    active = previous
  }
}
