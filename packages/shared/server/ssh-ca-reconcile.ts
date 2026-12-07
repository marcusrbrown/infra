import type {StatusHostType} from './status-script'

import {buildWorkspaceProbeScript} from './gateway-workspace-probe'
import {
  CA_PUBLIC_KEY_PATH,
  CA_TRUST_DROPIN_PATH,
  interpretCaTrustResult,
  isCaKeyLine,
  PENDING_PATH,
  renderCaTrustScript,
} from './ssh-ca-trust'

/**
 * Puts a host on certificate trust, and keeps it there. Provisioning, every app's deploy and the cutover tool call
 * `ensureCaTrust` with the same script (`renderCaTrustScript`), so a host converges on one drop-in whichever way it is
 * reached.
 *
 * - The CA public key comes from the store's public endpoint, `GET /v1/ssh/public_key`: no token, over HTTPS. A key the
 *   endpoint does not give (store down, not yet configured, an answer that is not one key line) means the run is
 *   `skipped` before any SSH: a deploy never stops because the store is away, and a host is never given a key nobody
 *   read.
 * - `mode: 'install'` runs the script. `mode: 'reconcile'` (a deploy) first reads three facts from the host: the CA key
 *   file, the sshd drop-in and the pending marker. A host with none of them is not installed, and a deploy leaves it
 *   alone: the first install is an explicit operator step. Any one of them means an install began, so the deploy runs
 *   the script, which finishes a half install (a key without its drop-in, or the reverse) and recovers a failed one
 *   (the pending marker makes it validate and reload even when every file already matches).
 * - The script only adds trust. It never touches `authorized_keys`, so the CI deploy key and the vault kit key keep
 *   working through every run.
 * - Every remote answer needs exit 0 and a recognised sentinel. Anything else is a failure, never a pass.
 */

/** The store's public name. A test pins it to `VAULT_DEFAULT_HOST` in `apps/vault/src/host.ts`. */
export const SSH_CA_PUBLIC_KEY_URL = 'https://vault.fro.bot/v1/ssh/public_key'

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** Runs one remote command with `stdin` on its standard input. Never throws on a non-zero exit. */
export type RemoteRun = (command: string, stdin: string) => Promise<{exitCode: number; stdout: string}>

export type CaKeyFetch = {ok: true; key: string} | {ok: false; reason: string}

const FETCH_TIMEOUT_MS = 10_000

/** One OpenSSH public key line, or the reason there is none. */
export async function fetchCaPublicKey(fetchFn: FetchLike, url: string = SSH_CA_PUBLIC_KEY_URL): Promise<CaKeyFetch> {
  let response: Response
  try {
    // A redirect is never followed: the key comes from the configured endpoint itself or not at all.
    response = await fetchFn(url, {redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)})
  } catch {
    return {ok: false, reason: 'the store could not be reached'}
  }
  if (response.redirected) return {ok: false, reason: 'the store answer came through a redirect'}
  if (response.status >= 300 && response.status < 400) {
    return {ok: false, reason: `the store answered HTTP ${response.status}, a redirect`}
  }
  if (response.status !== 200) return {ok: false, reason: `the store answered HTTP ${response.status}`}
  let text: string
  try {
    text = (await response.text()).trim()
  } catch {
    return {ok: false, reason: 'the store answer could not be read'}
  }
  if (text.includes('\n') || !isCaKeyLine(text)) return {ok: false, reason: 'the store answer is not one public key'}
  return {ok: true, key: text}
}

export interface EnsureCaTrustOptions {
  hostType: StatusHostType
  /** The account the operator certificate logs in as. Default `root`; `ubuntu` on the VPN box. */
  loginUser?: string | undefined
  /** The connection logs in as a non-root account: the script then runs through `sudo -n`. */
  sudo?: boolean | undefined
  mode: 'install' | 'reconcile'
  run: RemoteRun
  fetch: FetchLike
  log: (message: string) => void
  /** Default `SSH_CA_PUBLIC_KEY_URL`. Tests only. */
  url?: string | undefined
}

export type CaTrustResult =
  {status: 'applied' | 'unchanged'} | {status: 'skipped'; reason: 'not-installed' | 'ca-unavailable'}

const PROBE_DONE = 'INFRA_CA_PROBE_DONE'
const PROBE_FACTS = ['KEY', 'DROPIN', 'PENDING'] as const
type ProbeFact = (typeof PROBE_FACTS)[number]
const PROBE_PATHS: Record<ProbeFact, string> = {
  KEY: CA_PUBLIC_KEY_PATH,
  DROPIN: CA_TRUST_DROPIN_PATH,
  PENDING: PENDING_PATH,
}
/** Reads three paths and writes nothing. */
const PROBE_SCRIPT = `${PROBE_FACTS.map(
  fact => `if [ -e ${PROBE_PATHS[fact]} ]; then echo INFRA_CA_${fact}_PRESENT; else echo INFRA_CA_${fact}_ABSENT; fi`,
).join('\n')}\necho ${PROBE_DONE}\n`

type ProbeResult = Record<ProbeFact, boolean>

/** Exit 0, the end sentinel and exactly one answer for each path, or `undefined`: a partial answer is never an answer. */
function parseProbe(answer: {exitCode: number; stdout: string}): ProbeResult | undefined {
  const lines = answer.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  if (answer.exitCode !== 0 || lines.at(-1) !== PROBE_DONE) return undefined
  const result: Partial<ProbeResult> = {}
  for (const fact of PROBE_FACTS) {
    const present = lines.includes(`INFRA_CA_${fact}_PRESENT`)
    const absent = lines.includes(`INFRA_CA_${fact}_ABSENT`)
    if (present === absent) return undefined
    result[fact] = present
  }
  return result as ProbeResult
}

const REMEDIATION: Record<string, string> = {
  'sshd-invalid': 'sshd rejected the new config; the files were put back (see <file>.rejected on the host)',
  'sudoers-invalid': 'the sudoers rule was rejected; nothing was changed',
  'no-include': 'sshd_config has no Include for /etc/ssh/sshd_config.d; nothing was changed',
  'account-conflict': 'an account named infra-status exists that this script did not make; nothing was changed',
  'reload-failed': 'sshd did not reload; the files were put back and the next run will reload',
  'lock-busy': 'another CA trust run holds the host lock; run again',
  'install-failed': 'the install failed part way and was rolled back',
  inconclusive: 'the host gave no recognised answer, so the result is unknown',
}

/**
 * Applies the CA trust to one host. Returns `skipped` when it deliberately did nothing; throws when the host could not
 * be made to answer, or the script reported a failure (its own rollback has already put the host back).
 */
export async function ensureCaTrust(options: EnsureCaTrustOptions): Promise<CaTrustResult> {
  const {hostType, run, log} = options
  const label = `CA trust (${hostType})`

  const ca = await fetchCaPublicKey(options.fetch, options.url)
  if (!ca.ok) {
    log(`${label}: skipped, ${ca.reason}. The host was not changed.`)
    return {status: 'skipped', reason: 'ca-unavailable'}
  }

  const command = options.sudo === true ? 'sudo -n sh -s' : 'sh -s'

  if (options.mode === 'reconcile') {
    const probe = await run('sh -s', PROBE_SCRIPT)
    const facts = parseProbe(probe)
    if (facts === undefined) {
      throw new Error(
        `${label}: the host did not say what it has installed (exit ${probe.exitCode}). Nothing was changed.`,
      )
    }
    if (!facts.KEY && !facts.DROPIN && !facts.PENDING) {
      log(`${label}: not installed on this host, so the deploy leaves it alone. Install it with the cutover tool.`)
      return {status: 'skipped', reason: 'not-installed'}
    }
    if (facts.PENDING) {
      log(`${label}: an earlier install left its pending marker; running the script to recover it.`)
    } else if (facts.KEY !== facts.DROPIN) {
      log(
        `${label}: half installed (${facts.KEY ? 'the CA key without the sshd drop-in' : 'the sshd drop-in without the CA key'}); running the script to repair it with the store's key.`,
      )
    }
  }

  const script = renderCaTrustScript({
    caPublicKey: ca.key,
    hostType,
    loginUser: options.loginUser,
    workspaceProbe: hostType === 'gateway' ? buildWorkspaceProbeScript() : undefined,
  })
  const result = await run(command, script)
  const outcome = interpretCaTrustResult(result)
  if (outcome === 'applied') {
    log(`${label}: applied`)
    return {status: 'applied'}
  }
  if (outcome === 'unchanged') {
    log(`${label}: UNCHANGED`)
    return {status: 'unchanged'}
  }
  throw new Error(`${label} failed (${outcome}): ${REMEDIATION[outcome] ?? 'unknown outcome'}.`)
}

/** What a deploy passes to turn the reconcile on: the fetch it reads the CA key with. Absent means the deploy leaves trust alone. */
export interface CaTrustDeployOption {
  fetch: FetchLike
}

/** The part of a spawned child `collectRun` needs. `Bun.spawn(..., {stdin: 'pipe'})` and the deploys' `SpawnResult` fit it. */
export interface SpawnedChild {
  stdout: ReadableStream<Uint8Array> | null
  stderr?: ReadableStream<Uint8Array> | null
  stdin?: {write: (data: Uint8Array) => unknown; end: () => unknown} | undefined
  exited: Promise<number>
}

/** Writes `stdin` to a child that was spawned with a stdin pipe, and returns its exit code and output. */
export async function collectRun(child: SpawnedChild, stdin: string): Promise<{exitCode: number; stdout: string}> {
  if (child.stdin === undefined) throw new Error('The child has no stdin pipe, so the CA trust script cannot be sent.')
  child.stdin.write(new TextEncoder().encode(stdin))
  child.stdin.end()
  const [stdout, , exitCode] = await Promise.all([
    child.stdout === null ? '' : new Response(child.stdout).text(),
    child.stderr == null ? '' : new Response(child.stderr).text(),
    child.exited,
  ])
  return {exitCode, stdout}
}

/**
 * The line a provisioner prints for a new host. Trust is not installed during provisioning: the store may be away or
 * sealed (and the vault host's own CA does not exist yet), and the host still has the provisioning key, so the install
 * is the first step of the host's cutover, after its first deploy. See `docs/runbooks/cert-ssh-cutover.md`.
 */
export function caTrustHandoff(app: string): string {
  return `\nThen, after the first deploy, put the host on certificate SSH: \`bun --env-file=/dev/null packages/cli/scripts/cert-cutover.ts install-trust --app ${app} --plan\` (docs/runbooks/cert-ssh-cutover.md, step 1).`
}
