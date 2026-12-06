import type {SectionOutput} from '@marcusrbrown/infra-shared/server/status-script'

import type {CertApp} from './cert-hosts'
import type {SshAccessDeps, SshAccessFailure} from './ssh-identity'

import {parseStatusSections} from '@marcusrbrown/infra-shared/server/status-script'

import {statusHostTypeFor} from './cert-hosts'
import {buildKnownHostsArgs} from './known-hosts'
import {openSshAccess} from './ssh-identity'

/**
 * The status tier's SSH read. Every status command asks this for its host's output, and it answers one of three ways:
 *
 * - `static`: the host's flag is off (or this is GitHub Actions). The caller keeps its own static-key path, unchanged.
 * - `sections`: the host's status script ran over one connection as `infra-status`, and these are its sections.
 * - `unavailable`: the status tier could not read the host. The caller reports `unknown` with this remediation.
 *
 * A status command makes one connection, authenticated by a certificate signed with the status token alone: no prompt,
 * no operator session, no secret. sshd runs the status script whatever the client sends; the one word sent here
 * (`status`) carries no meaning. Stderr is never returned: it can quote the host name.
 */

export interface StatusSpawnOptions {
  env: Record<string, string>
  stdout: 'pipe'
  stderr: 'pipe'
  signal?: AbortSignal
}

export type StatusSpawn = (
  cmd: string[],
  options: StatusSpawnOptions,
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
}

export interface StatusSshDeps {
  spawn?: StatusSpawn | undefined
  signal?: AbortSignal | undefined
  access?: SshAccessDeps | undefined
}

/** Slug-shaped, so it can sit in an observation's `detail.reason`. */
export type StatusUnavailableReason =
  | 'status-token-missing'
  | 'status-token-expired'
  | 'status-token-unusable'
  | 'status-token-refused'
  | 'store-unreachable'
  | 'status-cert-refused'
  | 'status-unreadable'
  | 'status-access'

export type StatusFetch =
  | {kind: 'static'}
  | {kind: 'sections'; sections: Map<string, SectionOutput>; warning?: string | undefined}
  | {kind: 'unavailable'; reason: StatusUnavailableReason; remediation: string}

/** What ssh exits with when it could not connect or authenticate. */
const SSH_FAILURE = 255

const CERT_REFUSED =
  'The host did not accept the status certificate, or could not be reached. Check `infra vault status`; if the store is up, the host may not trust the infra SSH CA yet.'
const UNREADABLE =
  "The host's status script gave output this CLI cannot read. Re-apply the CA trust for this host so its status script is current."

const ACCESS_REASONS: Partial<Record<SshAccessFailure, StatusUnavailableReason>> = {
  'no-status-token': 'status-token-missing',
  'status-token-expired': 'status-token-expired',
  'status-token-unusable': 'status-token-unusable',
  'origin-mismatch': 'status-token-unusable',
  denied: 'status-token-refused',
  unreachable: 'store-unreachable',
}

function defaultSpawn(cmd: string[], options: StatusSpawnOptions): ReturnType<StatusSpawn> {
  return Bun.spawn(cmd, options) as ReturnType<StatusSpawn>
}

export async function fetchStatusSections(app: CertApp, host: string, deps: StatusSshDeps = {}): Promise<StatusFetch> {
  const opened = await openSshAccess({app, tier: 'status', command: `${app} status`}, deps.access)
  if (!opened.ok) {
    return {kind: 'unavailable', reason: ACCESS_REASONS[opened.reason] ?? 'status-access', remediation: opened.message}
  }
  const {access} = opened
  if (access.mode === 'static') {
    access.cleanup()
    return {kind: 'static'}
  }

  const argv = [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
    ...buildKnownHostsArgs(),
    ...access.args,
    `${access.user}@${host}`,
    'status',
  ]
  try {
    const child = (deps.spawn ?? defaultSpawn)(argv, {
      env: access.env,
      stdout: 'pipe',
      stderr: 'pipe',
      ...(deps.signal === undefined ? {} : {signal: deps.signal}),
    })
    const [stdout, , exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode === SSH_FAILURE) return {kind: 'unavailable', reason: 'status-cert-refused', remediation: CERT_REFUSED}
    if (exitCode !== 0) return {kind: 'unavailable', reason: 'status-unreadable', remediation: UNREADABLE}
    const parsed = parseStatusSections(stdout, statusHostTypeFor(app))
    if (!parsed.ok) return {kind: 'unavailable', reason: 'status-unreadable', remediation: UNREADABLE}
    return {kind: 'sections', sections: parsed.sections, warning: access.warning}
  } finally {
    access.cleanup()
  }
}
