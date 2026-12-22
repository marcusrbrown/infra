#!/usr/bin/env bun

/**
 * Provisions the vault droplet: a 1 GiB droplet, a small attached volume that holds the service data directories, and
 * a cloud firewall that admits SSH and, only after the store is initialised, 443.
 *
 * Every `doctl` and `ssh` call goes through an injected `Runner`, so tests assert on the exact argv and stdin and
 * nothing in a test reaches DigitalOcean or a host.
 *
 * Order (each step is safe to repeat; a rerun continues where a stopped run left off):
 *   1. droplet, volume (proved attached), firewall with port 22 only
 *   2. DNS preflight: `VAULT_HOST` must already resolve to the droplet
 *   3. SSH: pin the host keys, then stop until the operator confirms their fingerprints against the provider console.
 *      Everything after this point runs with `StrictHostKeyChecking=yes` against the pinned keys, because the next
 *      steps carry the unseal share and the root token over this connection
 *   4. harden the host, set up the volume and its data directories, write the stack, start OpenBao and Dex (no Caddy)
 *   5. read the store state on the loopback:
 *        uninitialised  → prove 443 is closed, `bao operator init` with one share over loopback SSH, print the share
 *                         and the root token once, open 443 in the cloud firewall, start Caddy (the `edge` profile)
 *        initialised, 443 open   → already provisioned: nothing changes
 *        initialised, 443 closed → refuse, and change nothing. Init did not happen in this run, so nothing about the
 *                                  store can be trusted, but the volume holds an initialised store: it is to be
 *                                  preserved and inspected, never rebuilt on this evidence alone
 *
 * Before OpenBao starts, a running Caddy is stopped and removed and nothing may publish 443 (step 4): a rerun must
 * never initialise a store behind a public route. The offline kit goes to a terminal only (the sink is opened before
 * init), so a run with output redirected to a file or a pipe stops before it initialises anything.
 *
 * Restore mode (`VAULT_RESTORE_UUID` set, from the offline kit) replaces steps 4 and 5: the volume must already exist and
 * is never created or formatted. After the host keys are confirmed, the volume's filesystem UUID is read and must match
 * before anything is mounted or started, no other vault volume may be attached to the droplet or shown on the host, and
 * `/mnt/vault` must be backed by the selected device (a clone shares the original's UUID, so this is checked by device).
 * Only OpenBao starts, and a store that is not initialised is stopped and refused. Nothing is initialised, no kit is
 * shown, 443 is never added and Caddy never starts. Before any SSH, `vault-fw` must be attached and no attached firewall
 * may admit 443. A non-default `VAULT_DATA_VOLUME` needs restore mode.
 *
 * The 443 gate is the cloud firewall plus the `edge` compose profile. UFW cannot hold it: Docker-published ports
 * bypass UFW, and Caddy cannot get a certificate while 443 is closed (PoC findings 12 and A7).
 *
 * The store is left sealed. Unsealing takes the share, which provisioning prints and never sends anywhere.
 */

import type {WaitForSshOptions} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import type {ManagedFile, RemoteDeps, RemoteExec, Runner, RunResult} from '../src/remote'
import type {StackInputs, StoreState} from '../src/stack'

import {chmodSync, closeSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import process from 'node:process'
import {createInterface} from 'node:readline/promises'
import {
  getSshFingerprint,
  hostKeysPinned,
  materializeIdentityFile,
  pinHostKeys,
  sleep,
  SSH_SCAN_PAUSE_MS,
  validateDoctl,
  waitForSsh,
} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import {caTrustHandoff} from '@marcusrbrown/infra-shared/server/ssh-ca-reconcile'
import {sshIdentityArgs} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'

import {
  validateVaultHost,
  VAULT_APP_DIR,
  VAULT_DATA_DIRS,
  VAULT_DROPLET_NAME,
  VAULT_FIREWALL_NAME,
  VAULT_SENTINEL_CONTENT,
  VAULT_SENTINEL_PATH,
  VAULT_VOLUME_MOUNT,
  VAULT_VOLUME_NAME,
} from '../src/host'
import {
  readDataVolumeName,
  readDropletName,
  readFirewallName,
  readRestoreUuid,
  readStackSecrets,
  rehearsalMode,
  validateDataVolumeName,
  validateDropletName,
  validateFirewallName,
  validateRestoreUuid,
  validateStackSecrets,
} from '../src/inputs'
import {
  applyManagedFile,
  bashCommand,
  makeControlDir,
  nonEmptyLines,
  runStep,
  safePath,
  withRemote,
} from '../src/remote'
import {
  composeUp,
  createDataDirs,
  loadStackFiles,
  probeStoreState,
  stopEdge,
  stopServices,
  syncStack,
  verifyVolume,
} from '../src/stack'

export const DROPLET_IMAGE = 'docker-20-04'
/** Peak OpenBao RSS in the proof of concept was 136 MiB, and the whole stack stayed under 25% of 2 GiB. */
export const DROPLET_SIZE = 's-1vcpu-1gb'
export const DROPLET_REGION = 'nyc1'
/** Raft, the audit trail, Dex's SQLite and Caddy's certificates. The proof of concept used 1.8 MiB. */
export const VOLUME_SIZE = '5GiB'
/** A new volume can be missing from `volume list` for a few seconds after `volume create` returns. */
export const VOLUME_LIST_ATTEMPTS = 12
export const VOLUME_LIST_INTERVAL_MS = 5000
export const DEFAULT_SSH_KEY_NAME = 'fro-bot-vault'
export const SSH_PORT = 22
export const INGRESS_PORT = 443

const APP_ROOT = resolve(import.meta.dir, '..')

/**
 * What a rebuild means, in a message that asks for one: this run knows the store held nothing before it (it initialised
 * the store itself, or it formatted the volume).
 */
const REBUILD =
  'Rebuild the droplet and its volume (the store holds no data yet), then run provisioning again. Nothing was revealed and 443 stays closed.'

// ─── Dependencies ─────────────────────────────────────────────────────────────

export interface ProvisionDeps extends RemoteDeps {
  getSshFingerprint: (keyName: string) => Promise<string>
  waitForSsh: (host: string, user: string, opts?: WaitForSshOptions) => Promise<void>
  pinHostKeys: typeof pinHostKeys
  hostKeysPinned: typeof hostKeysPinned
  /** The text of the pinned known_hosts file. */
  readKnownHosts: (path: string) => string
  /** An empty known_hosts file in a new 0700 directory, for a rehearsal's pins. The caller names its path to the operator. */
  makeKnownHostsFile: () => string
  /**
   * Shows the fingerprints of the pinned keys and asks whether they match the provider console. `false` stops the run.
   * The default needs a terminal: with none it answers `false`.
   */
  confirmHostKey: (fingerprints: string) => Promise<boolean>
  /** The addresses a name resolves to. A name that does not resolve may throw or return nothing. */
  lookupHost: (host: string) => Promise<string[]>
  sleep: (ms: number) => Promise<void>
  log: (message: string) => void
  /**
   * The one channel the unseal share and the root token leave through: the operator's terminal. Never `log`, never a
   * file, never a child process, never a redirected stdout. Opened before init, so a run with no terminal stops before
   * it initialises anything. `undefined` means there is no terminal that can show the kit.
   */
  openRevealSink: () => RevealSink | undefined
}

export interface RevealSink {
  write: (text: string) => void
  close: () => void
}

export interface RevealEnv {
  stdinIsTty: boolean
  stdoutIsTty: boolean
  writeStdout: (text: string) => void
  /** The controlling terminal (`/dev/tty`), or nothing when the process has none. */
  openTty: () => RevealSink | undefined
}

/**
 * Stdout when both stdin and stdout are terminals; otherwise the controlling terminal; otherwise nothing. A redirected
 * stdout (a file, a pipe, a CI log) never receives the kit.
 */
export function chooseRevealSink(env: RevealEnv): RevealSink | undefined {
  if (env.stdinIsTty && env.stdoutIsTty) return {write: env.writeStdout, close: () => {}}
  return env.openTty()
}

function openControllingTerminal(): RevealSink | undefined {
  try {
    const fd = openSync('/dev/tty', 'w')
    return {
      write: text => {
        writeSync(fd, text)
      },
      close: () => {
        closeSync(fd)
      },
    }
  } catch {
    return undefined
  }
}

/**
 * The environment a child gets. `doctl` needs its token and its config directory; `ssh` needs the agent. Neither gets
 * the store secrets the provisioning process holds, and ssh never gets the account token.
 */
export function childEnv(command: string, env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const names =
    command === 'doctl'
      ? ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'DIGITALOCEAN_ACCESS_TOKEN']
      : ['PATH', 'HOME', 'SSH_AUTH_SOCK']
  const child: Record<string, string> = {}
  for (const name of names) {
    const value = env[name]
    if (value !== undefined && value !== '') child[name] = value
  }
  if (child.PATH === undefined) child.PATH = '/usr/bin:/bin'
  if (child.HOME === undefined) child.HOME = '/tmp'
  return child
}

export function createProvisionRunner(env: Readonly<Record<string, string | undefined>>): Runner {
  return async (argv, options) => {
    const [command = ''] = argv
    const proc = Bun.spawn([...argv], {
      env: childEnv(command, env),
      stdin: options?.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return {exitCode, stdout, stderr}
  }
}

/**
 * `pinHostKeys` pins every key type the host offers (ed25519, ecdsa and rsa, as for the other droplets), and ssh may
 * connect with any of them, so the operator checks all of them.
 */
export function hostKeyInstructions(): string {
  return [
    'Compare every pinned key with the DigitalOcean console: open the droplet, Access, Launch Droplet Console, then run',
    '  for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
    'Every key type listed above must match its console fingerprint. The keys were scanned over the network, so a mismatch means someone sits between you and the droplet.',
  ].join('\n')
}

async function promptConfirm(fingerprints: string): Promise<boolean> {
  if (process.stdin.isTTY !== true) return false
  console.log('\nPinned host keys:')
  console.log(fingerprints)
  console.log(`\n${hostKeyInstructions()}`)
  const rl = createInterface({input: process.stdin, output: process.stdout})
  try {
    return (await rl.question('Type "yes" if every fingerprint matches: ')).trim() === 'yes'
  } finally {
    rl.close()
  }
}

/** A new 0700 directory holding an empty 0600 `known_hosts`. Nothing removes it: the runbook's teardown does. */
export function makeKnownHostsFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'vault-rehearsal-'))
  chmodSync(directory, 0o700)
  const file = join(directory, 'known_hosts')
  writeFileSync(file, '', {mode: 0o600})
  return file
}

export function defaultDeps(env: Readonly<Record<string, string | undefined>> = process.env): ProvisionDeps {
  return {
    run: createProvisionRunner(env),
    materializeIdentity: materializeIdentityFile,
    makeControlDir,
    getSshFingerprint: keyName =>
      getSshFingerprint(keyName, {envVarName: 'VAULT_SSH_KEY_NAME', defaultKeyName: DEFAULT_SSH_KEY_NAME}),
    waitForSsh,
    pinHostKeys,
    hostKeysPinned,
    readKnownHosts: path => readFileSync(path, 'utf8'),
    makeKnownHostsFile,
    confirmHostKey: promptConfirm,
    lookupHost: async host => (await Bun.dns.lookup(host)).map(answer => answer.address),
    sleep,
    log: message => console.log(message),
    openRevealSink: () =>
      chooseRevealSink({
        stdinIsTty: process.stdin.isTTY === true,
        stdoutIsTty: process.stdout.isTTY === true,
        writeStdout: text => {
          process.stdout.write(text)
        },
        openTty: openControllingTerminal,
      }),
  }
}

// ─── Arguments and environment ────────────────────────────────────────────────

export type ProvisionMode = {kind: 'provision'} | {kind: 'check-exists'}

/**
 * Parses provisioning arguments. Unknown flags are rejected so an automated caller never gets a default mutating run
 * after a typo. There is no `--force`: every step is safe to repeat, and the init gate decides what a rerun may do.
 */
export function parseProvisionArgs(args: string[]): ProvisionMode {
  const unknown = args.filter(arg => arg !== '--check-exists')
  if (unknown.length > 0) {
    throw new Error(`Unknown provision argument(s): ${unknown.join(', ')}. Supported: --check-exists`)
  }
  return args.includes('--check-exists') ? {kind: 'check-exists'} : {kind: 'provision'}
}

/** The names the provisioning process reads. Returns those that are missing. */
export function validateRequiredEnv(env: Partial<Record<string, string>>): string[] {
  const required = [
    'DIGITALOCEAN_ACCESS_TOKEN',
    'VAULT_HOST',
    'VAULT_DEX_GITHUB_CLIENT_ID',
    'VAULT_DEX_GITHUB_CLIENT_SECRET',
    'VAULT_OIDC_CLIENT_SECRET',
  ]
  return required.filter(key => !env[key])
}

// ─── doctl ────────────────────────────────────────────────────────────────────

function excerpt(text: string): string {
  return text.trim().slice(0, 300)
}

async function doctl(run: Runner, args: readonly string[]): Promise<string> {
  const result = await run(['doctl', ...args])
  if (result.exitCode !== 0) {
    throw new Error(
      `doctl ${args.slice(0, 3).join(' ')} failed (exit ${result.exitCode}): ${excerpt(result.stderr) || excerpt(result.stdout)}`,
    )
  }
  return result.stdout.trim()
}

export interface DropletExistenceState {
  name: string
  exists: boolean
}

/** Non-mutating state probe for agents/CI. Only lists droplets. */
export async function checkDropletExistence(run: Runner, name = VAULT_DROPLET_NAME): Promise<DropletExistenceState> {
  const names = nonEmptyLines(await doctl(run, ['compute', 'droplet', 'list', '--format', 'Name', '--no-header']))
  return {name, exists: names.includes(name)}
}

async function getDropletId(run: Runner, name: string): Promise<string> {
  const id = await doctl(run, ['compute', 'droplet', 'get', name, '--format', 'ID', '--no-header'])
  if (!/^\d+$/.test(id)) {
    throw new Error(`Could not resolve the droplet ID for "${name}"`)
  }
  return id
}

async function getDropletIp(
  run: Runner,
  deps: Pick<ProvisionDeps, 'sleep'>,
  name: string,
  attempts = 20,
): Promise<string> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const ip = await doctl(run, ['compute', 'droplet', 'get', name, '--format', 'PublicIPv4', '--no-header'])
    if (ip) return ip
    await deps.sleep(5000)
  }
  throw new Error('Timed out waiting for droplet IPv4 address')
}

// ─── Volume ───────────────────────────────────────────────────────────────────

export interface VolumeRow {
  id: string
  name: string
  description: string
  dropletIds: string[]
}

/**
 * Reads `doctl compute volume list --output json`: an array of the API's volume objects. Anything that is not an
 * array of volumes with a string `id` and `name` fails closed.
 */
export function parseVolumeRows(raw: string): VolumeRow[] {
  const text = raw.trim()
  if (text === '') return []
  const bad = (): Error => new Error('Unrecognised volume listing from doctl (expected a JSON array of volumes)')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw bad()
  }
  if (parsed === null) return []
  if (!Array.isArray(parsed)) throw bad()
  return parsed.map((entry: unknown): VolumeRow => {
    if (typeof entry !== 'object' || entry === null) throw bad()
    const {id, name, description, droplet_ids: dropletIds} = entry as Record<string, unknown>
    if (typeof id !== 'string' || typeof name !== 'string') throw bad()
    return {
      id,
      name,
      description: typeof description === 'string' ? description : '',
      dropletIds: Array.isArray(dropletIds) ? dropletIds.map(String) : [],
    }
  })
}

/** The volume family the backup job selects from: `vault-data`, or `vault-data-<suffix>`. */
function isVolumeFamily(name: string): boolean {
  return name === VAULT_VOLUME_NAME || name.startsWith(`${VAULT_VOLUME_NAME}-`)
}

async function listVolumes(run: Runner): Promise<VolumeRow[]> {
  return parseVolumeRows(
    await doctl(run, ['compute', 'volume', 'list', '--region', DROPLET_REGION, '--output', 'json']),
  )
}

/**
 * Lists volumes until `settled` accepts the listing, or `VOLUME_LIST_ATTEMPTS` listings have not satisfied it, and
 * returns the last listing. DigitalOcean's listing can lag a change for a few seconds. The pause comes between
 * listings only.
 */
async function pollVolumeListing(
  run: Runner,
  deps: Pick<ProvisionDeps, 'sleep'>,
  settled: (rows: VolumeRow[]) => boolean,
): Promise<VolumeRow[]> {
  let rows: VolumeRow[] = []
  for (let attempt = 1; attempt <= VOLUME_LIST_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await deps.sleep(VOLUME_LIST_INTERVAL_MS)
    rows = await listVolumes(run)
    if (settled(rows)) break
  }
  return rows
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Any failure of an attach: after the call was made, nothing proves whether it happened. The message tells the
 * operator to look before doing anything, and not to run provisioning again until they know.
 */
export class VolumeStateUnknownError extends Error {
  override readonly name = 'VolumeStateUnknownError'
  constructor(volume: VolumeRow, dropletId: string, cause: unknown) {
    super(
      `Could not confirm the attach of volume "${volume.name}" on droplet ${dropletId} (${causeOf(cause)}). Its state is unknown: the change may or may not have taken effect. Check \`doctl compute volume list\` and the droplet's attached volumes before doing anything else, and do not run provisioning again until you know.`,
      {cause},
    )
  }
}

async function attachVolume(
  run: Runner,
  deps: Pick<ProvisionDeps, 'sleep'>,
  volume: VolumeRow,
  dropletId: string,
): Promise<void> {
  const attached = (rows: VolumeRow[]): boolean =>
    rows.find(row => row.id === volume.id)?.dropletIds.includes(dropletId) === true
  try {
    await doctl(run, ['compute', 'volume-action', 'attach', volume.id, dropletId, '--wait'])
    if (!attached(await pollVolumeListing(run, deps, attached))) {
      throw new Error(`the listing did not show it attached after ${VOLUME_LIST_ATTEMPTS} reads`)
    }
  } catch (error) {
    throw new VolumeStateUnknownError(volume, dropletId, error)
  }
}

// ─── Cloud firewall ───────────────────────────────────────────────────────────

const ANY_ADDRESS = 'address:0.0.0.0/0,address:::/0'

/** One rule per port with both address families, the same shape DigitalOcean prints back. */
export function inboundRule(port: number): string {
  return `protocol:tcp,ports:${port},${ANY_ADDRESS}`
}

/** Inbound: 22 only. DigitalOcean firewalls are default-deny, so 443 is closed until `openIngress` adds it. */
export const FIREWALL_INBOUND_RULES = [inboundRule(SSH_PORT)]

// Outbound is default-deny too, so allow it (image pulls, ACME, DNS, GitHub for Dex).
export const FIREWALL_OUTBOUND_RULES = [
  'protocol:tcp,ports:all,address:0.0.0.0/0,address:::/0',
  'protocol:udp,ports:all,address:0.0.0.0/0,address:::/0',
  'protocol:icmp,address:0.0.0.0/0,address:::/0',
]

export interface FirewallRule {
  protocol: string
  /** Empty for ICMP. */
  ports: string
}

/** Parses the `InboundRules` column. A token that is not a rule is an error: unknown means exposed. */
export function parseInboundRules(raw: string): FirewallRule[] {
  const rules: FirewallRule[] = []
  for (const token of raw.trim().split(/\s+/).filter(Boolean)) {
    const fields = new Map<string, string>()
    for (const part of token.split(',')) {
      const separator = part.indexOf(':')
      if (separator > 0 && !fields.has(part.slice(0, separator))) {
        fields.set(part.slice(0, separator), part.slice(separator + 1))
      }
    }
    const protocol = fields.get('protocol')
    if (!protocol) {
      throw new Error(`Unrecognised firewall rule in the read-back: "${token.slice(0, 80)}"`)
    }
    rules.push({protocol, ports: fields.get('ports') ?? ''})
  }
  return rules
}

/** True when a rule's port field can admit the port. `all`, `0` and an empty field mean every port. */
export function rulePortsCover(rule: FirewallRule, port: number): boolean {
  if (rule.protocol === 'icmp') return false
  const {ports} = rule
  if (ports === '' || ports === 'all' || ports === '0') return true
  const range = /^(\d+)-(\d+)$/.exec(ports)
  if (range) return Number(range[1]) <= port && port <= Number(range[2])
  return Number(ports) === port
}

const admitsIngress = (rules: FirewallRule[]): boolean => rules.some(rule => rulePortsCover(rule, INGRESS_PORT))

async function findFirewallId(run: Runner, name: string): Promise<string | undefined> {
  for (const line of nonEmptyLines(
    await doctl(run, ['compute', 'firewall', 'list', '--format', 'ID,Name', '--no-header']),
  )) {
    const [id, ...fields] = line.split(/\s+/)
    if (id && fields.join(' ') === name) return id
  }
  return undefined
}

async function listAttachedFirewallIds(run: Runner, dropletId: string): Promise<string[]> {
  return nonEmptyLines(
    await doctl(run, ['compute', 'firewall', 'list-by-droplet', dropletId, '--format', 'ID', '--no-header']),
  )
}

async function readInboundRules(run: Runner, firewallId: string): Promise<FirewallRule[]> {
  return parseInboundRules(
    await doctl(run, ['compute', 'firewall', 'get', firewallId, '--format', 'InboundRules', '--no-header']),
  )
}

/** Restore mode, before an existing firewall is attached: it must admit no 443 and must show its SSH rule. */
async function requireCandidateClosed(
  run: Runner,
  firewallId: string,
  firewallName: string,
  rehearsal: boolean,
): Promise<void> {
  const label = rehearsal ? `rehearsal firewall ${firewallName}` : firewallName
  const rules = await readInboundRules(run, firewallId)
  if (admitsIngress(rules)) {
    throw new Error(
      rehearsal
        ? `Restore refused: ${label} (${firewallId}) admits ${INGRESS_PORT}, so it was not attached and nothing was started. A rehearsal never opens it: delete the rehearsal firewall by ID (the runbook's Restore, Rehearsal, teardown) and run provisioning again; change no other firewall.`
        : `Restore refused: ${label} (${firewallId}) admits ${INGRESS_PORT}, so it was not attached and nothing was started. Remove the rule and read the firewall back (the runbook's Restore, step 1), then run provisioning again.`,
    )
  }
  if (!rules.some(rule => rule.protocol === 'tcp' && rule.ports === String(SSH_PORT))) {
    throw new Error(
      `Restore refused: ${label} (${firewallId}) shows no SSH rule in the read-back, so it was not attached and its rules are not confirmed.`,
    )
  }
}

/**
 * Creates the firewall with port 22 only and attaches it, or attaches the existing one. An existing firewall's rules
 * are left as they are here: `closeIngress` and `openIngress` are the only steps that change port 443.
 */
export async function ensureFirewall(
  run: Runner,
  dropletId: string,
  log: ProvisionDeps['log'],
  name = VAULT_FIREWALL_NAME,
  restore?: {rehearsal: boolean},
): Promise<string> {
  const existing = await findFirewallId(run, name)
  if (existing) {
    if (!(await listAttachedFirewallIds(run, dropletId)).includes(existing)) {
      // A restore reads the candidate's rules first: attaching a firewall that admits 443 would open the copy before the
      // refusal. The read-back of every attached firewall still runs after (`requireClosedFirewall`).
      if (restore !== undefined) await requireCandidateClosed(run, existing, name, restore.rehearsal)
      await doctl(run, ['compute', 'firewall', 'add-droplets', existing, '--droplet-ids', dropletId])
    }
    log(`Cloud firewall ${name} already exists; rules left as they are`)
    return existing
  }

  await doctl(run, [
    'compute',
    'firewall',
    'create',
    '--name',
    name,
    '--inbound-rules',
    FIREWALL_INBOUND_RULES.join(' '),
    '--outbound-rules',
    FIREWALL_OUTBOUND_RULES.join(' '),
    '--droplet-ids',
    dropletId,
  ])
  const created = await findFirewallId(run, name)
  if (!created) throw new Error(`Firewall ${name} not found after creation`)
  return created
}

/** True when any firewall attached to the droplet admits 443. An empty listing reads as false: restore mode uses `requireClosedFirewall`. */
async function ingressAdmitted(run: Runner, dropletId: string): Promise<boolean> {
  for (const id of await listAttachedFirewallIds(run, dropletId)) {
    if (admitsIngress(await readInboundRules(run, id))) return true
  }
  return false
}

/**
 * Restore mode's proof that 443 is closed. It needs evidence: the listing of firewalls attached to the droplet must show
 * `vault-fw` (an empty or missing listing proves nothing), `vault-fw` must read back with its SSH rule, and no attached
 * firewall may admit 443. Anything else stops the restore before any SSH.
 */
export async function requireClosedFirewall(
  run: Runner,
  dropletId: string,
  firewallId: string,
  firewallName = VAULT_FIREWALL_NAME,
  rehearsal = false,
): Promise<void> {
  const label = rehearsal ? `rehearsal firewall ${firewallName}` : firewallName
  const attached = await listAttachedFirewallIds(run, dropletId)
  if (!attached.includes(firewallId)) {
    throw new Error(
      rehearsal
        ? `Restore refused: ${label} (${firewallId}) is not among the firewalls attached to rehearsal droplet ${dropletId} (${attached.length === 0 ? 'none listed' : attached.join(', ')}), so 443 cannot be confirmed closed. Attach it to the rehearsal droplet only and read it back, or delete the rehearsal droplet and firewall by ID (the runbook's Restore, Rehearsal), then run provisioning again.`
        : `Restore refused: ${label} (${firewallId}) is not among the firewalls attached to droplet ${dropletId} (${attached.length === 0 ? 'none listed' : attached.join(', ')}), so 443 cannot be confirmed closed. Attach it and read the firewall back (the runbook's Restore, step 1), then run provisioning again.`,
    )
  }
  for (const id of attached) {
    const rules = await readInboundRules(run, id)
    if (admitsIngress(rules)) {
      throw new Error(
        rehearsal
          ? `Restore refused: firewall ${id} attached to the rehearsal droplet admits ${INGRESS_PORT}. A rehearsal never opens it and does not start while it is open. Delete the rehearsal droplet and firewall by ID (the runbook's Restore, Rehearsal) and start again; change no other firewall.`
          : `Restore refused: firewall ${id} attached to the droplet admits ${INGRESS_PORT}. A restore never opens it and does not start while it is open: remove the rule and read the firewall back (the runbook's Restore, step 1), then run provisioning again.`,
      )
    }
    if (id === firewallId && !rules.some(rule => rule.protocol === 'tcp' && rule.ports === String(SSH_PORT))) {
      throw new Error(
        `Restore refused: ${label} (${id}) shows no SSH rule in the read-back, so its rules are not confirmed.`,
      )
    }
  }
}

/**
 * Removes 443 and proves it, before the store is initialised. A firewall left from an earlier droplet can still carry
 * the rule. The update call succeeding proves nothing: the proof is that every firewall attached to the droplet reads
 * back without a rule that admits 443, and that SSH is still admitted.
 */
export async function closeIngress(run: Runner, dropletId: string, firewallId: string): Promise<void> {
  if (admitsIngress(await readInboundRules(run, firewallId))) {
    await doctl(run, ['compute', 'firewall', 'remove-rules', firewallId, '--inbound-rules', inboundRule(INGRESS_PORT)])
  }

  const attached = await listAttachedFirewallIds(run, dropletId)
  if (!attached.includes(firewallId)) {
    throw new Error(`Firewall ${firewallId} is not attached to droplet ${dropletId}; cannot confirm 443 is closed`)
  }
  for (const id of attached) {
    const rules = await readInboundRules(run, id)
    if (admitsIngress(rules)) {
      throw new Error(
        `Firewall ${id} still admits port(s) ${INGRESS_PORT} after the removal. 443 is not confirmed closed; nothing was initialised.`,
      )
    }
    if (id === firewallId && !rules.some(rule => rule.protocol === 'tcp' && rule.ports === String(SSH_PORT))) {
      throw new Error(`Firewall ${id} no longer shows an SSH rule in the read-back; refusing to continue`)
    }
  }
}

/** Adds 443 after init, and proves the read-back shows it. */
export async function openIngress(run: Runner, dropletId: string, firewallId: string): Promise<void> {
  await doctl(run, ['compute', 'firewall', 'add-rules', firewallId, '--inbound-rules', inboundRule(INGRESS_PORT)])
  if (!admitsIngress(await readInboundRules(run, firewallId))) {
    throw new Error(`Firewall ${firewallId} does not show port ${INGRESS_PORT} after the add call`)
  }
  if (!(await listAttachedFirewallIds(run, dropletId)).includes(firewallId)) {
    throw new Error(`Firewall ${firewallId} is not attached to droplet ${dropletId}`)
  }
}

// ─── Host hardening ───────────────────────────────────────────────────────────

const MANAGED_MARKER = 'managed by marcusrbrown/infra apps/vault/server/provision.ts'

const SYSCTL_PATH = '/etc/sysctl.d/60-vault-hardening.conf'
const LIMITS_PATH = '/etc/security/limits.d/60-vault-nocore.conf'
const COREDUMP_PATH = '/etc/systemd/coredump.conf.d/60-vault.conf'
// Sorts before 50-cloud-init.conf: the first value read wins in sshd_config.
const SSHD_PATH = '/etc/ssh/sshd_config.d/00-vault-hardening.conf'
const JOURNALD_PATH = '/etc/systemd/journald.conf.d/60-vault.conf'
const LOGROTATE_PATH = '/etc/logrotate.d/vault-audit'

export const JOURNAL_MAX_USE = '200M'

/**
 * Host files. Core dumps are off and swap is off because the host holds unseal material in memory. The audit trail is
 * rotated weekly and OpenBao is told to reopen it (SIGHUP) afterwards: never `copytruncate`, which can drop records
 * between the copy and the truncate. `create` names no owner, so the new file copies the old one's: logrotate 3.19
 * rejects a numeric gid that names no group on the host, and skips the whole section.
 */
export function hardeningFiles(): ManagedFile[] {
  return [
    {
      path: SYSCTL_PATH,
      mode: '0644',
      content: `# ${MANAGED_MARKER}\nkernel.core_pattern=|/bin/false\nfs.suid_dumpable=0\n`,
      afterChange: `sysctl -p ${SYSCTL_PATH}`,
    },
    {path: LIMITS_PATH, mode: '0644', content: `# ${MANAGED_MARKER}\n* hard core 0\nroot hard core 0\n`},
    {
      path: COREDUMP_PATH,
      mode: '0644',
      content: `# ${MANAGED_MARKER}\n[Coredump]\nStorage=none\nProcessSizeMax=0\n`,
    },
    {
      path: SSHD_PATH,
      mode: '0644',
      content: `# ${MANAGED_MARKER}\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n`,
      // A config that fails validation is moved aside (still not deleted) so a reboot cannot lock the host out.
      afterChange: `if sshd -t; then systemctl reload ssh; else mv -f ${SSHD_PATH} ${SSHD_PATH}.rejected; echo VAULT_SSHD_INVALID; exit 1; fi`,
    },
    {
      path: JOURNALD_PATH,
      mode: '0644',
      content: `# ${MANAGED_MARKER}\n[Journal]\nSystemMaxUse=${JOURNAL_MAX_USE}\nRuntimeMaxUse=64M\n`,
      afterChange: `systemctl restart systemd-journald; journalctl --vacuum-size=${JOURNAL_MAX_USE}`,
    },
    {
      path: LOGROTATE_PATH,
      mode: '0644',
      content: `# ${MANAGED_MARKER}
${VAULT_DATA_DIRS.openbaoAudit.path}/audit.log {
    weekly
    rotate 52
    missingok
    notifempty
    dateext
    create 0600
    postrotate
        cd ${VAULT_APP_DIR} && docker compose kill -s HUP openbao
    endscript
}
`,
    },
  ]
}

const SWAP_SENTINELS = ['VAULT_SWAP_CHANGED', 'VAULT_SWAP_UNCHANGED'] as const

export const SWAP_SCRIPT = `set -eu
# vault-step:swap
changed=0
if [ -n "$(swapon --noheadings --show=NAME)" ]; then swapoff -a; changed=1; fi
if grep -Eq '^[^#].*[[:space:]]swap[[:space:]]' /etc/fstab; then
  sed -i -E '/^[^#].*[[:space:]]swap[[:space:]]/ s/^/#/' /etc/fstab
  changed=1
fi
if [ "$changed" = 1 ]; then echo VAULT_SWAP_CHANGED; else echo VAULT_SWAP_UNCHANGED; fi`

/** Returns the names of the steps that changed something. */
export async function applyHardening(exec: RemoteExec): Promise<string[]> {
  const changed: string[] = []
  if ((await runStep(exec, 'disable swap', SWAP_SCRIPT, SWAP_SENTINELS)) === 'VAULT_SWAP_CHANGED') {
    changed.push('swap')
  }
  for (const file of hardeningFiles()) {
    if (await applyManagedFile(exec, file)) changed.push(file.path)
  }
  return changed
}

// ─── Volume: device, filesystem, mount, sentinel ──────────────────────────────

/** DigitalOcean links an attached volume here, by volume name. */
export function volumeDevicePath(volumeName: string): string {
  if (!/^[a-z\d][a-z\d-]*$/.test(volumeName)) {
    throw new Error(`Unsafe volume name: ${volumeName}`)
  }
  return `/dev/disk/by-id/scsi-0DO_Volume_${volumeName}`
}

/** Mounted by filesystem UUID. `nofail` and a short device timeout let the host finish booting when the volume is missing. */
export const MOUNT_OPTIONS = 'defaults,nofail,noatime,x-systemd.device-timeout=15s'

const FS_PROBE_SENTINELS = ['VAULT_FS_NONE', 'VAULT_FS_EXT4'] as const

/**
 * Reads the signature of `$dev` and sets `fs` to its filesystem type, or to nothing for a device with no signature at
 * all. A format step runs only on that second answer, so anything else stops the step before it. `blkid(8)` (util-linux,
 * low-level probing) answers:
 *   exit 0  something was found. `-s TYPE` filters the output, not the exit status, so an empty type means a signature
 *           that is no filesystem (a partition table, RAID): not blank
 *   exit 2  nothing could be identified. It also covers a device that cannot be read, so the read is proved
 *   exit 4  usage or other errors (an I/O error)
 *   exit 8  an ambivalent result (colliding signatures)
 * and any other status (a missing binary, a kill) is a failure as well.
 */
export const SIGNATURE_PROBE = `rc=0
fs=$(blkid -p -o value -s TYPE "$dev") || rc=$?
if [ "$rc" = 0 ]; then
  if [ -z "$fs" ]; then echo VAULT_FS_AMBIGUOUS; exit 1; fi
elif [ "$rc" = 2 ]; then
  fs=''
  if [ "$(head -c 4096 "$dev" | wc -c | tr -d ' ')" != 4096 ]; then echo VAULT_DEVICE_UNREADABLE; exit 1; fi
else
  echo VAULT_BLKID_FAILED; exit 1
fi`

export function fsProbeScript(device: string): string {
  const dev = safePath(device)
  return `set -eu
# vault-step:fs-probe
dev=${dev}
for i in $(seq 1 30); do if [ -b "$dev" ]; then break; fi; sleep 2; done
if [ ! -b "$dev" ]; then echo VAULT_DEVICE_MISSING; exit 1; fi
${SIGNATURE_PROBE}
if [ -z "$fs" ]; then echo VAULT_FS_NONE; elif [ "$fs" = ext4 ]; then echo VAULT_FS_EXT4; else echo VAULT_FS_OTHER; exit 1; fi`
}

/** Formats only a device with no signature at all; re-checks inside the same command. */
export function mkfsScript(device: string): string {
  const dev = safePath(device)
  return `set -eu
# vault-step:mkfs
dev=${dev}
${SIGNATURE_PROBE}
if [ -n "$fs" ]; then echo VAULT_MKFS_REFUSED; exit 1; fi
mkfs.ext4 -q -L ${VAULT_VOLUME_NAME} "$dev"
echo VAULT_MKFS_DONE`
}

const MOUNT_SENTINELS = ['VAULT_MOUNT_PRESENT', 'VAULT_MOUNT_DONE'] as const

export function mountScript(device: string): string {
  const dev = safePath(device)
  const mnt = safePath(VAULT_VOLUME_MOUNT)
  return String.raw`set -eu
# vault-step:mount
dev=${dev}
mnt=${mnt}
uuid=$(blkid -p -o value -s UUID "$dev")
if [ -z "$uuid" ]; then echo VAULT_NO_UUID; exit 1; fi
mkdir -p "$mnt"
line="UUID=$uuid $mnt ext4 ${MOUNT_OPTIONS} 0 2"
existing=$(grep -E "^[^#].*[[:space:]]$mnt[[:space:]]" /etc/fstab || true)
if [ -z "$existing" ]; then
  printf '%s\n' "$line" >> /etc/fstab
  systemctl daemon-reload
elif [ "$existing" != "$line" ]; then
  echo VAULT_FSTAB_CONFLICT
  exit 1
fi
state=VAULT_MOUNT_PRESENT
if ! mountpoint -q "$mnt"; then mount "$mnt"; state=VAULT_MOUNT_DONE; fi
if [ "$(findmnt -n -o UUID --mountpoint "$mnt")" != "$uuid" ]; then echo VAULT_MOUNT_WRONG_VOLUME; exit 1; fi
echo "$state"`
}

const SENTINEL_SENTINELS = ['VAULT_SENTINEL_PRESENT', 'VAULT_SENTINEL_CREATED'] as const

/** Writes the sentinel on a mounted volume, never over an unrecognised one. */
export function sentinelScript(): string {
  const mnt = safePath(VAULT_VOLUME_MOUNT)
  const file = safePath(VAULT_SENTINEL_PATH)
  return String.raw`set -eu
# vault-step:sentinel
if ! mountpoint -q ${mnt}; then echo VAULT_NOT_MOUNTED; exit 1; fi
if [ -e ${file} ]; then
  if [ "$(cat ${file})" = ${VAULT_SENTINEL_CONTENT} ]; then echo VAULT_SENTINEL_PRESENT; else echo VAULT_SENTINEL_UNRECOGNISED; exit 1; fi
else
  printf '%s\n' ${VAULT_SENTINEL_CONTENT} > ${file}
  sync
  echo VAULT_SENTINEL_CREATED
fi`
}

export interface VolumeSetupResult {
  formatted: boolean
  changed: string[]
}

/** Formats once, mounts by UUID, writes the sentinel and creates the data directories. */
export async function setupVolume(exec: RemoteExec, volumeName: string): Promise<VolumeSetupResult> {
  const device = volumeDevicePath(volumeName)
  const changed: string[] = []
  let formatted = false

  const fs = await runStep(exec, 'probe volume filesystem', fsProbeScript(device), FS_PROBE_SENTINELS)
  if (fs === 'VAULT_FS_NONE') {
    await runStep(exec, 'format volume', mkfsScript(device), ['VAULT_MKFS_DONE'])
    formatted = true
    changed.push('mkfs')
  }
  if ((await runStep(exec, 'mount volume', mountScript(device), MOUNT_SENTINELS)) === 'VAULT_MOUNT_DONE') {
    changed.push('mount')
  }
  if ((await runStep(exec, 'write sentinel', sentinelScript(), SENTINEL_SENTINELS)) === 'VAULT_SENTINEL_CREATED') {
    changed.push('sentinel')
  }
  await createDataDirs(exec)
  return {formatted, changed}
}

// ─── Restore mode ─────────────────────────────────────────────────────────────

/**
 * Runs with `dev` set. Requires an ext4 filesystem whose UUID is the expected one, and nothing else: a blank device, any
 * other filesystem, an unreadable or empty UUID and a different UUID each stop with their own sentinel. It never formats.
 */
export function restoreCheckScript(uuid: string): string {
  return `${SIGNATURE_PROBE}
if [ -z "$fs" ]; then echo VAULT_FS_NONE; exit 1; fi
if [ "$fs" != ext4 ]; then echo VAULT_FS_OTHER; exit 1; fi
found=$(blkid -p -o value -s UUID "$dev") || { echo VAULT_UUID_UNREADABLE; exit 1; }
if [ -z "$found" ]; then echo VAULT_UUID_UNREADABLE; exit 1; fi
if [ "$found" = ${validateRestoreUuid(uuid)} ]; then echo VAULT_UUID_MATCH; else echo VAULT_UUID_MISMATCH; exit 1; fi`
}

/**
 * Runs with `dev` set. Requires exactly one vault volume device beside it in the same directory (a partition entry is not
 * a device). A snapshot clone has the original's filesystem UUID, so a droplet that still carries the original cannot be
 * told apart by UUID: two devices stop the run whatever their UUIDs are.
 */
export function restoreVolumeCountScript(): string {
  return `count=0
for d in "$(dirname "$dev")"/scsi-0DO_Volume_${VAULT_VOLUME_NAME}*; do
  [ -e "$d" ] || continue
  case "$d" in *-part[0-9]*) continue ;; esac
  count=$((count + 1))
done
if [ "$count" != 1 ]; then echo VAULT_VOLUME_COUNT; exit 1; fi`
}

export function restoreProbeScript(device: string, uuid: string): string {
  return `set -eu
# vault-step:restore-probe
dev=${safePath(device)}
for i in $(seq 1 30); do if [ -b "$dev" ]; then break; fi; sleep 2; done
if [ ! -b "$dev" ]; then echo VAULT_DEVICE_MISSING; exit 1; fi
${restoreVolumeCountScript()}
${restoreCheckScript(uuid)}`
}

/**
 * Compares the device behind `/mnt/vault` with the selected volume, by the block device each resolves to (`readlink -f`),
 * never by UUID. `guard` runs before the mount: nothing mounted, or the selected device mounted, passes; another device
 * stops the run. `verify` runs after it and requires the selected device. A source or device that cannot be resolved
 * fails closed.
 */
export function restoreMountScript(device: string, phase: 'guard' | 'verify'): string {
  const absent = phase === 'guard' ? 'echo VAULT_MOUNT_ABSENT; exit 0' : 'echo VAULT_NOT_MOUNTED; exit 1'
  const same = phase === 'guard' ? 'VAULT_MOUNT_SAME_DEVICE' : 'VAULT_MOUNT_VERIFIED'
  return `set -eu
# vault-step:restore-mount-${phase}
dev=${safePath(device)}
mnt=${safePath(VAULT_VOLUME_MOUNT)}
if ! mountpoint -q "$mnt"; then ${absent}; fi
src=$(findmnt -n -o SOURCE --mountpoint "$mnt") || src=''
want=$(readlink -f "$dev") || want=''
have=''
if [ -n "$src" ]; then have=$(readlink -f "$src") || have=''; fi
if [ -z "$want" ] || [ -z "$have" ]; then echo VAULT_MOUNT_SOURCE_UNKNOWN; exit 1; fi
if [ "$have" = "$want" ]; then echo ${same}; else echo VAULT_MOUNT_OTHER_DEVICE; exit 1; fi`
}

const RESTORE_REFUSALS: Record<string, string> = {
  VAULT_UUID_MISMATCH:
    "the volume's filesystem UUID is not VAULT_RESTORE_UUID, so it is not the volume this restore expects",
  VAULT_UUID_UNREADABLE: "the volume's filesystem UUID could not be read",
  VAULT_FS_NONE: 'the volume has no filesystem (it is blank); a restore never formats a volume',
  VAULT_FS_OTHER: 'the volume holds a filesystem other than ext4',
  VAULT_DEVICE_MISSING: 'the volume device did not appear on the host',
  VAULT_FS_AMBIGUOUS: 'the volume has an ambiguous filesystem signature',
  VAULT_DEVICE_UNREADABLE: 'the volume device could not be read',
  VAULT_BLKID_FAILED: 'blkid failed on the volume',
  VAULT_VOLUME_COUNT:
    'the host does not show exactly one vault volume device (more than one, or none); the original disk may still be attached',
  VAULT_NOT_MOUNTED: 'the volume is not mounted at the vault mount point',
  VAULT_MOUNT_OTHER_DEVICE: 'the vault mount point is backed by a device other than the selected volume',
  VAULT_MOUNT_SOURCE_UNKNOWN: 'the device behind the vault mount point could not be resolved',
}

/** Runs one restore check on the host. Exit 0 and an accepted sentinel as the last line, or the restore stops. */
async function runRestoreCheck(exec: RemoteExec, script: string, accepted: readonly string[]): Promise<void> {
  const result = await exec(bashCommand(script))
  const last = nonEmptyLines(result.stdout).at(-1)
  if (result.exitCode === 0 && last !== undefined && accepted.includes(last)) return
  const reason =
    (last === undefined ? undefined : RESTORE_REFUSALS[last]) ??
    `the host's answer did not prove the volume (exit ${result.exitCode})`
  throw new Error(`Restore refused: ${reason}. Nothing was started.`)
}

/**
 * Brings a restored store up on the host and stops: the volume is proved first, only OpenBao starts, and a store that
 * is not initialised is stopped and refused. It never formats, never initialises, never starts Caddy.
 */
async function provisionRestored(
  exec: RemoteExec,
  options: {host: string; input: ProvisionInput; volumeName: string; restoreUuid: string; log: ProvisionDeps['log']},
): Promise<void> {
  const {host, input, volumeName, restoreUuid, log} = options
  log('Restore mode: proving the volume before anything starts')
  const device = volumeDevicePath(volumeName)
  await runRestoreCheck(exec, restoreProbeScript(device, restoreUuid), ['VAULT_UUID_MATCH'])
  await runRestoreCheck(exec, restoreMountScript(device, 'guard'), ['VAULT_MOUNT_ABSENT', 'VAULT_MOUNT_SAME_DEVICE'])
  await runStep(exec, 'mount volume', mountScript(device), MOUNT_SENTINELS)
  await runRestoreCheck(exec, restoreMountScript(device, 'verify'), ['VAULT_MOUNT_VERIFIED'])
  await verifyVolume(exec)
  await createDataDirs(exec)
  await checkDocker(exec)

  log('Writing the stack and starting OpenBao')
  await syncStack(exec, loadStackFiles(APP_ROOT, {host, ...input.stack}))
  await stopEdge(exec)
  await composeUp(exec, {edge: false, only: 'openbao'})

  let state: StoreState
  try {
    state = await probeStoreState(exec)
  } catch (error) {
    await stopServices(exec)
    throw error
  }
  if (state === 'uninitialized') {
    await stopServices(exec)
    throw new Error(
      'Restore refused: the store on this volume is not initialised, so this is not a restored store. The services were stopped; 443 stays closed and nothing was initialised.',
    )
  }
  await composeUp(exec, {edge: false})
  log(`OpenBao and Dex are up (the store is ${state}). Caddy is down and 443 is closed.`)
}

// ─── Docker ───────────────────────────────────────────────────────────────────

/** The droplet image ships Docker and the compose plugin. Docker's state stays on the root disk: nothing is moved. */
export async function checkDocker(exec: RemoteExec): Promise<void> {
  await runStep(
    exec,
    'check Docker',
    `set -eu
# vault-step:docker-check
docker --version
docker compose version
echo VAULT_DOCKER_OK`,
    ['VAULT_DOCKER_OK'],
  )
}

// ─── Init ─────────────────────────────────────────────────────────────────────

export const INIT_SCRIPT = `set -eu
# vault-step:init
cd ${VAULT_APP_DIR}
docker compose exec -T openbao bao operator init -key-shares=1 -key-threshold=1 -format=json`

export interface InitResult {
  share: string
  rootToken: string
}

/**
 * Reads `bao operator init -format=json`. It needs exit 0, one unseal share and a root token. Anything else, including
 * a second share, is an unexpected init: the error says to rebuild and never quotes the output.
 */
export function parseInitOutput(result: RunResult): InitResult {
  const fail = (reason: string): Error =>
    new Error(`The init did not come back as expected (${reason}). Do not trust this droplet. ${REBUILD}`)
  if (result.exitCode !== 0) throw fail(`exit ${result.exitCode}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw fail('unreadable output')
  }
  if (typeof parsed !== 'object' || parsed === null) throw fail('unreadable output')
  const {unseal_keys_b64: shares, root_token: rootToken} = parsed as Record<string, unknown>
  if (!Array.isArray(shares) || shares.length !== 1) throw fail('not exactly one unseal share')
  const [share] = shares as unknown[]
  if (typeof share !== 'string' || share === '') throw fail('the unseal share is not a string')
  if (typeof rootToken !== 'string' || rootToken === '') throw fail('no root token')
  return {share, rootToken}
}

const NO_TERMINAL =
  'The offline kit (the unseal share and the root token) can only be shown on a terminal, and this run has none: standard input and output are not both terminals, and /dev/tty cannot be opened. Nothing was initialised and 443 stays closed. Run provisioning from an interactive terminal, without redirecting its output.'

/**
 * The store is initialised and 443 is closed, and this run did not initialise it. The volume holds a store, so the
 * message never says to rebuild unless this run formatted the volume itself (the one provenance provisioning knows).
 */
export function initialisedButClosed(formattedThisRun: boolean): string {
  const head =
    'The store is already initialised, but 443 is closed, so this run did not initialise it and cannot vouch for it. 443 stays closed and nothing was changed.'
  if (formattedThisRun) return `${head} ${REBUILD}`
  return `${head} The volume holds an initialised store: do not rebuild or delete it. Inspect it first (over SSH, in /opt/vault: docker compose exec openbao bao status). If an earlier run of this script stopped after init and you still hold its unseal share, unseal it over the loopback and open 443 deliberately: add the 443 rule to the cloud firewall, then start Caddy with docker compose --profile edge up -d. Rebuild the droplet and volume only if you know this volume is disposable.`
}

function kitText(init: InitResult): string {
  return [
    '',
    '════════════════════════════════════════════════════════════════════',
    ' OFFLINE KIT: shown once. Never logged, never written to a file.',
    '',
    `   Unseal share: ${init.share}`,
    `   Root token:   ${init.rootToken}`,
    '',
    ' Save both now, in the offline kit. The root token is for the first',
    ' configuration only; it is revoked afterwards.',
    '════════════════════════════════════════════════════════════════════',
    '',
  ].join('\n')
}

// ─── Host keys ────────────────────────────────────────────────────────────────

/** The key lines `pinHostKeys` wrote under `marker`: they run to the next comment that is not a key-scan banner. */
export function pinnedBlock(text: string, marker: string): string {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.trim() === marker)
  if (start === -1) throw new Error('The pinned host keys were not found in known_hosts after pinning')
  const keys: string[] = []
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('#')) {
      if (/^#\s+\S+:\d+\s+SSH-/.test(trimmed)) continue
      break
    }
    keys.push(trimmed)
  }
  return `${keys.join('\n')}\n`
}

async function pinnedFingerprints(deps: ProvisionDeps, knownHostsPath: string, marker: string): Promise<string> {
  const block = pinnedBlock(deps.readKnownHosts(knownHostsPath), marker)
  const result = await deps.run(['ssh-keygen', '-lf', '-'], {stdin: block})
  if (result.exitCode !== 0 || result.stdout.trim() === '') {
    throw new Error('Could not read the fingerprints of the pinned host keys')
  }
  return result.stdout.trim()
}

// ─── Waiting for SSH, by address ──────────────────────────────────────────────

/**
 * Waits until the droplet's sshd answers, for a rehearsal that reaches the copy by address. `-F /dev/null` keeps any ssh
 * config out of it, and no host key is read or written: this connection only proves sshd answers (it runs `echo ready`),
 * and sends nothing secret. The keys are pinned and compared with the provider console right after.
 */
export async function waitForSshIsolated(
  deps: Pick<ProvisionDeps, 'run' | 'sleep'>,
  host: string,
  user: string,
  identityFile: string | undefined,
  attempts = 24,
): Promise<void> {
  const argv = [
    'ssh',
    '-F',
    '/dev/null',
    ...sshIdentityArgs(identityFile),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'UserKnownHostsFile=/dev/null',
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    `${user}@${host}`,
    'echo ready',
  ]
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if ((await deps.run(argv)).exitCode === 0) return
    await deps.sleep(5000)
  }
  throw new Error('Timed out waiting for SSH connectivity to the rehearsal droplet')
}

// ─── DNS ──────────────────────────────────────────────────────────────────────

export class DnsNotReadyError extends Error {
  override readonly name = 'DnsNotReadyError'
  constructor(host: string, ip: string) {
    super(
      `DNS is not ready: ${host} does not resolve to ${ip}. Create an A record ${host} -> ${ip}, wait for it to resolve, then run provisioning again (every step is safe to repeat). The host keys are pinned by name, so the name must work before any SSH.`,
    )
  }
}

async function requireDns(host: string, ip: string, deps: ProvisionDeps): Promise<void> {
  let addresses: string[] = []
  try {
    addresses = await deps.lookupHost(host)
  } catch {
    addresses = []
  }
  if (!addresses.includes(ip)) throw new DnsNotReadyError(host, ip)
}

// ─── Orchestration ────────────────────────────────────────────────────────────

export interface ProvisionInput {
  host: string
  privateKey: string | undefined
  knownHostsPath: string
  sshKeyName: string
  remoteUser: string
  /** The droplet's name: `vault`, or a `vault-<words>` name for a rehearsal restore that runs beside production. */
  dropletName: string
  /** The cloud firewall's name: `vault-fw`, or a `vault-<words>` name for a rehearsal restore. */
  firewallName: string
  /** The DigitalOcean volume to attach: `vault-data`, or a `vault-data-*` name when a restore keeps the original. */
  volumeName: string
  /**
   * The filesystem UUID the kit records for the volume. When set, provisioning restores: it attaches an existing volume,
   * proves its UUID before anything starts, never formats or initialises, and never opens 443 or starts Caddy.
   */
  restoreUuid: string | undefined
  /** The Dex and OIDC secrets the stack's `.env` carries. The host name is `host`. */
  stack: Omit<StackInputs, 'host'>
}

/** Create or repair. Order is in the file header. */
export async function runProvision(input: ProvisionInput, deps: ProvisionDeps): Promise<void> {
  // Before any cloud call: the secrets go into the host `.env`, and a value the deploy would refuse must stop here.
  validateStackSecrets(input.stack)
  const volumeName = validateDataVolumeName(input.volumeName)
  const restoreUuid = input.restoreUuid === undefined ? undefined : validateRestoreUuid(input.restoreUuid)
  if (volumeName !== VAULT_VOLUME_NAME && restoreUuid === undefined) {
    throw new Error(
      `VAULT_DATA_VOLUME names a volume other than ${VAULT_VOLUME_NAME}, which only makes sense for a restore. Set VAULT_RESTORE_UUID (the filesystem UUID from the offline kit), or unset VAULT_DATA_VOLUME. Nothing was created.`,
    )
  }
  const dropletName = validateDropletName(input.dropletName, restoreUuid !== undefined)
  const firewallName = validateFirewallName(input.firewallName, restoreUuid !== undefined)
  // Before any cloud call: a half-set rehearsal would attach production's firewall or volume name.
  const rehearsal = rehearsalMode({dropletName, firewallName, volumeName}, restoreUuid !== undefined)
  const host = validateVaultHost(input.host)
  const {run, log} = deps

  const {exists} = await checkDropletExistence(run, dropletName)
  if (exists) {
    log(`Droplet "${dropletName}" already exists; continuing (every step is safe to repeat)`)
  } else {
    const fingerprint = await deps.getSshFingerprint(input.sshKeyName)
    // No --enable-backups: the volume is snapshotted instead.
    await doctl(run, [
      'compute',
      'droplet',
      'create',
      dropletName,
      '--image',
      DROPLET_IMAGE,
      '--size',
      DROPLET_SIZE,
      '--region',
      DROPLET_REGION,
      '--ssh-keys',
      fingerprint,
      '--wait',
    ])
  }

  const dropletId = await getDropletId(run, dropletName)

  const volumes = await listVolumes(run)
  let volume = volumes.find(row => row.name === volumeName)
  if (!volume && restoreUuid !== undefined) {
    throw new Error(
      `Restore refused: volume "${volumeName}" does not exist. Create it from the snapshot first (the runbook's ${rehearsal ? 'Restore, Rehearsal' : 'Restore, step 1'}); a restore never creates a blank volume.`,
    )
  }
  if (!volume) {
    await doctl(run, ['compute', 'volume', 'create', volumeName, '--region', DROPLET_REGION, '--size', VOLUME_SIZE])
    const rows = await pollVolumeListing(run, deps, listing => listing.some(row => row.name === volumeName))
    volume = rows.find(row => row.name === volumeName)
    if (!volume) throw new Error(`Volume "${volumeName}" not found after creation`)
  }
  if (volume.dropletIds.length > 0 && !volume.dropletIds.includes(dropletId)) {
    throw new Error(`Volume "${volumeName}" is attached to another droplet (${volume.dropletIds.join(', ')})`)
  }
  if (restoreUuid !== undefined) {
    // A snapshot clone has the original's filesystem UUID, and the host mounts by UUID: a droplet that still carries the
    // original could mount it instead. The cloud listing is the first check; the host's devices are the second.
    const carried = volumes.filter(
      row => row.id !== volume.id && isVolumeFamily(row.name) && row.dropletIds.includes(dropletId),
    )
    if (carried.length > 0) {
      const names = [volume.name, ...carried.map(row => row.name)].join(', ')
      throw new Error(
        rehearsal
          ? `Restore refused: more than one vault volume is attached to rehearsal droplet ${dropletId} (${names}). The restored volume has the original's filesystem UUID, so the host could mount the original. Delete the rehearsal droplet by ID and start again (the runbook's Restore, Rehearsal).`
          : `Restore refused: more than one vault volume is attached to droplet ${dropletId} (${names}). The restored volume has the original's filesystem UUID, so the host could mount the original. Retire the old droplet first and let provisioning create a fresh one (the runbook's Restore, step 1).`,
      )
    }
  }
  if (!volume.dropletIds.includes(dropletId)) {
    await attachVolume(run, deps, volume, dropletId)
  }

  const firewallId = await ensureFirewall(
    run,
    dropletId,
    log,
    firewallName,
    restoreUuid === undefined ? undefined : {rehearsal},
  )
  if (restoreUuid !== undefined) await requireClosedFirewall(run, dropletId, firewallId, firewallName, rehearsal)

  const dropletIp = await getDropletIp(run, deps, dropletName)
  // A rehearsal never touches the public name: the copy is reached by the address doctl reports, and its keys go in a
  // temporary file, so neither DNS nor .github/known_hosts is involved.
  if (!rehearsal) await requireDns(host, dropletIp, deps)
  const knownHostsPath = rehearsal ? deps.makeKnownHostsFile() : input.knownHostsPath
  if (rehearsal) {
    log(
      `Rehearsal: connecting to ${dropletIp} by address. Host keys are pinned in ${knownHostsPath}, not in .github/known_hosts.`,
    )
  }

  await withRemote(
    deps,
    {privateKey: input.privateKey, remoteUser: input.remoteUser, knownHostsFile: knownHostsPath, isolated: rehearsal},
    dropletIp,
    async (exec, target) => {
      await (rehearsal
        ? waitForSshIsolated(deps, dropletIp, input.remoteUser, target.identityFile)
        : deps.waitForSsh(dropletIp, input.remoteUser, {identityFile: target.identityFile}))

      const marker = rehearsal ? `# vault rehearsal droplet (${dropletIp})` : `# vault droplet (${dropletIp} / ${host})`
      const willScan = !deps.hostKeysPinned(knownHostsPath, marker)
      await deps.pinHostKeys(rehearsal ? dropletIp : host, dropletIp, knownHostsPath, {
        marker,
        pauseBeforeScanMs: SSH_SCAN_PAUSE_MS,
        ...(rehearsal ? {ipOnly: true} : {}),
      })
      // The scans just spent the connection budget; the control master must not open in the same window.
      if (willScan) await deps.sleep(SSH_SCAN_PAUSE_MS)

      // Every run: a run that pinned and then stopped must not skip the comparison on its rerun.
      const fingerprints = await pinnedFingerprints(deps, knownHostsPath, marker)
      if (!(await deps.confirmHostKey(fingerprints))) {
        throw new Error(
          rehearsal
            ? `The pinned host key was not confirmed against the provider console. Nothing was changed on the host. Delete ${knownHostsPath} (and its directory) and run provisioning again after comparing.`
            : 'The pinned host key was not confirmed against the provider console. Nothing was changed on the host. Remove the vault block from .github/known_hosts and run provisioning again after comparing.',
        )
      }

      log('Hardening the host (swap, core dumps, SSH passwords, journal, audit rotation)')
      const hardened = await applyHardening(exec)

      if (restoreUuid !== undefined) {
        await provisionRestored(exec, {host, input, volumeName, restoreUuid, log})
        return
      }

      log('Preparing the volume and the data directories')
      const volumeResult = await setupVolume(exec, volumeName)

      await checkDocker(exec)

      log('Writing the stack and starting OpenBao and Dex')
      await syncStack(exec, loadStackFiles(APP_ROOT, {host, ...input.stack}))
      // A rerun may find the store uninitialised behind a public route: Caddy goes down before OpenBao is touched.
      await stopEdge(exec)
      await composeUp(exec, {edge: false})

      const changes = [...hardened, ...volumeResult.changed]
      log(changes.length === 0 ? 'Host already prepared; nothing changed' : `Changed: ${changes.join(', ')}`)

      const state = await probeStoreState(exec)
      if (state === 'uninitialized') {
        // Before anything changes: the kit has one chance to reach the operator, and only a terminal may carry it.
        const sink = deps.openRevealSink()
        if (sink === undefined) throw new Error(NO_TERMINAL)
        try {
          await closeIngress(run, dropletId, firewallId)

          log('Initialising the store on the loopback (one share, threshold one)')
          const init = parseInitOutput(await exec(bashCommand(INIT_SCRIPT)))
          sink.write(kitText(init))
        } finally {
          sink.close()
        }

        await openIngress(run, dropletId, firewallId)
        log('443 is open in the cloud firewall; starting Caddy')
        await composeUp(exec, {edge: true})
        return
      }

      if (!(await ingressAdmitted(run, dropletId))) {
        throw new Error(initialisedButClosed(volumeResult.formatted))
      }
      log('The store is already provisioned (initialised, 443 open); nothing to do')
      await composeUp(exec, {edge: true})
    },
  )

  if (rehearsal) {
    printRehearsalMessage({dropletIp, dropletName, volumeName, knownHostsPath, log})
    return
  }
  if (restoreUuid !== undefined) {
    printRestoreMessage({dropletIp, volumeName, log})
    return
  }
  printOperatorSetupMessage({dropletIp, host, firewallName, firewallId, volumeName, log})
}

/** The end of a restore: what is up, what is closed, and the runbook step that comes next. */
export function printRestoreMessage(args: {
  dropletIp: string
  volumeName: string
  log: (message: string) => void
}): void {
  const {dropletIp, volumeName, log} = args
  log('\n\u001B[1;32m✓\u001B[0m Restore provisioning finished\n')
  log(`Droplet IP: ${dropletIp}`)
  log(`Volume: ${volumeName}, filesystem UUID checked against VAULT_RESTORE_UUID before anything started`)
  log('OpenBao and Dex are up. Caddy is down, 443 is closed, nothing was initialised and no kit was shown.')
  log(
    '\nNext: docs/runbooks/vault.md, Restore, step 3 (deploy from the checkout with `bun run deploy:vault`, then open the access path). Commit the updated .github/known_hosts only if the host key changed on purpose.',
  )
}

/** The end of a rehearsal: the address and the temporary known_hosts the checks use, and where the runbook goes on. */
export function printRehearsalMessage(args: {
  dropletIp: string
  dropletName: string
  volumeName: string
  knownHostsPath: string
  log: (message: string) => void
}): void {
  const {dropletIp, dropletName, volumeName, knownHostsPath, log} = args
  log('\n\u001B[1;32m✓\u001B[0m Rehearsal provisioning finished\n')
  log(`Rehearsal droplet: ${dropletName}, IP ${dropletIp} (reach it by this address only)`)
  log(`Pinned host keys: ${knownHostsPath} (temporary; the runbook's teardown deletes it)`)
  log(`Volume: ${volumeName}, filesystem UUID checked against VAULT_RESTORE_UUID before anything started`)
  log('OpenBao and Dex are up. Caddy is down, 443 is closed, nothing was initialised and no kit was shown.')
  log(
    '\nNext: docs/runbooks/vault.md, Restore, Rehearsal. No production resource was touched and .github/known_hosts is unchanged.',
  )
}

export function printOperatorSetupMessage(args: {
  dropletIp: string
  host: string
  firewallName?: string
  firewallId: string
  volumeName: string
  log: (message: string) => void
}): void {
  const {dropletIp, host, firewallName = VAULT_FIREWALL_NAME, firewallId, volumeName, log} = args
  log('\n\u001B[1;32m✓\u001B[0m Vault droplet provisioned\n')
  log(`Droplet IP: ${dropletIp}`)
  log(`Volume: ${volumeName} (${VOLUME_SIZE}, mounted at ${VAULT_VOLUME_MOUNT})`)
  log(`Cloud firewall: ${firewallName} (${firewallId}), inbound 22, and 443 once the store is initialised`)
  log('\nThe store is sealed. Put the unseal share and the root token in the offline kit, then unseal with:')
  log('  bunx @marcusrbrown/infra vault unseal')
  log(
    `\nBefore triggering a CI deploy, in the \u001B[1mvault\u001B[0m GitHub Environment (main-only, with a reviewer) set:\n`,
  )
  log(
    '  VAULT_SSH_KEY, VAULT_HOST, VAULT_DEX_GITHUB_CLIENT_ID, VAULT_DEX_GITHUB_CLIENT_SECRET, VAULT_OIDC_CLIENT_SECRET',
  )
  log(`  (VAULT_HOST is ${host}.)`)
  log('\nCommit the updated .github/known_hosts and packages/cli/src/resources/known_hosts (byte-identical) first.')
  log(caTrustHandoff('vault'))
}

// ─── Main ─────────────────────────────────────────────────────────────────────

/** Reads and validates every input. The secrets go through the same reader as the deploy's, so both accept the same set. */
export function buildProvisionInput(env: Partial<Record<string, string>>): ProvisionInput {
  return {
    host: validateVaultHost(env.VAULT_HOST ?? ''),
    privateKey: env.VAULT_SSH_KEY,
    knownHostsPath: resolve(APP_ROOT, '..', '..', '.github', 'known_hosts'),
    sshKeyName: env.VAULT_SSH_KEY_NAME ?? DEFAULT_SSH_KEY_NAME,
    remoteUser: env.REMOTE_USER ?? 'root',
    dropletName: readDropletName(env),
    firewallName: readFirewallName(env),
    volumeName: readDataVolumeName(env),
    restoreUuid: readRestoreUuid(env),
    stack: readStackSecrets(env),
  }
}

export async function main(
  argv = process.argv.slice(2),
  env: Partial<Record<string, string>> = process.env,
): Promise<void> {
  const mode = parseProvisionArgs(argv)
  const deps = defaultDeps(env)

  await validateDoctl({checkAuth: true})

  if (mode.kind === 'check-exists') {
    console.log(JSON.stringify(await checkDropletExistence(deps.run, readDropletName(env))))
    return
  }

  const missing = validateRequiredEnv(env)
  if (missing.length > 0) {
    console.error(`\u001B[1;31mError:\u001B[0m Missing required environment variables: ${missing.join(', ')}`)
    console.error('Set them before running this script.')
    process.exit(1)
  }

  await runProvision(buildProvisionInput(env), deps)
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
