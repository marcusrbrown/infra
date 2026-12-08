#!/usr/bin/env bun

import {chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {collectRun, ensureCaTrust, type CaTrustDeployOption} from '@marcusrbrown/infra-shared/server/ssh-ca-reconcile'
import {
  certControlPersist,
  certModeActive,
  SSH_CERT_DIR_ENV,
  sshIdentityArgs,
  useCertPolicy,
} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'
import {closeControlMaster, trackSshUse} from '@marcusrbrown/infra-shared/server/ssh-control'
import {parsePeersJson, readPeers, renderServerConfig, type Peer} from '@marcusrbrown/infra/vpn/peers'
import {validateVpnHost} from './host'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface DeployEnv {
  readonly [key: string]: string
  PATH: string
  HOME: string
  VPN_HOST: string
}

/** Minimal subset of Bun.Subprocess used by this script. */
export interface SpawnResult {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  stdin?: {write: (data: Uint8Array) => void; end: () => void}
  exited: Promise<number>
}

export interface SpawnOpts {
  env: DeployEnv
  stdout: 'pipe'
  stderr: 'pipe'
  stdin?: 'pipe'
}

/** Injectable spawn function — defaults to Bun.spawn. */
export type SpawnFn = (cmd: string[], opts: SpawnOpts) => SpawnResult

export interface ValidatedEnv {
  PATH: string
  HOME: string
  VPN_HOST: string
  SSH_AUTH_SOCK?: string
  VPN_SSH_KEY?: string
}

export interface DeployOpts {
  /**
   * Directory with the issued key and certificate of a certificate run (`INFRA_SSH_CERT_DIR`). Absent: the static
   * identity, as before.
   */
  sshCertDir?: string | undefined
  env?: Record<string, string>
  spawn?: SpawnFn
  /** Override the path to peers.json (for testing). */
  peersJsonPath?: string
  /** When true, regenerate the server key even if it already exists. */
  forceServerKey?: boolean
  /** When true, skip the wipe guard (allow deploying 0 peers even if live box has peers). */
  allowEmptyRoster?: boolean
  /**
   * Keeps the host's CA trust current once the deploy is done (see `ssh-ca-reconcile.ts`). Absent: trust is left alone.
   * The entry point passes it; a test that calls `deploy()` does not touch the network.
   */
  caTrust?: CaTrustDeployOption
}

// ─── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_REMOTE_USER = 'ubuntu'
const WG_CONFIG_PATH = '/etc/wireguard/wg0.conf'
const SERVER_KEY_PATH = '/etc/wireguard/server.key'
const SERVER_PUB_PATH = '/etc/wireguard/server.pub'
const SYSCTL_CONF_PATH = '/etc/sysctl.d/99-wg-forwarding.conf'
const SWAP_FILE_PATH = '/swapfile'
// 1 GiB: ~2.5x the nano's RAM and 5% of its 20 GB disk; larger only prolongs thrashing before the OOM killer acts.
const SWAP_FILE_SIZE = '1G'
const FSTAB_SWAP_LINE = `${SWAP_FILE_PATH} none swap sw 0 0`
const FWUPD_UNITS = ['fwupd-refresh.timer', 'fwupd-refresh.service', 'fwupd.service'] as const

// ─── Env validation ───────────────────────────────────────────────────────────

/**
 * Validates all required environment variables are present and well-formed.
 * Calls validateVpnHost on VPN_HOST before any SSH argv is constructed.
 *
 * @throws {Error} with a specific message naming the missing/invalid variable.
 * @returns A typed ValidatedEnv with all required fields guaranteed non-empty.
 */
export function validateEnv(env: Record<string, string>): ValidatedEnv {
  const path = env.PATH
  if (!path) {
    throw new Error('PATH is required for deploy')
  }

  const home = env.HOME
  if (!home) {
    throw new Error('HOME is required for deploy')
  }

  // SSH context: local mode needs SSH_AUTH_SOCK; CI mode needs VPN_SSH_KEY
  // A certificate run carries its identity in the issued key and certificate: it needs neither an agent nor a static key.
  if (!certModeActive() && !env.SSH_AUTH_SOCK && !env.VPN_SSH_KEY) {
    throw new Error('SSH context is required: set SSH_AUTH_SOCK (local mode) or VPN_SSH_KEY (CI mode)')
  }

  const host = env.VPN_HOST
  if (!host) {
    throw new Error('VPN_HOST is required for deploy')
  }

  // Validate host before any SSH argv construction — rejects `-`-prefixed and
  // shell-metacharacter values that SSH would interpret as flags or injection vectors.
  validateVpnHost(host)

  return {
    PATH: path,
    HOME: home,
    VPN_HOST: host,
    ...(env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: env.SSH_AUTH_SOCK} : {}),
    ...(env.VPN_SSH_KEY ? {VPN_SSH_KEY: env.VPN_SSH_KEY} : {}),
  }
}

// ─── SSH helpers ──────────────────────────────────────────────────────────────

function sshCommand(host: string, command: string, keyPath?: string, controlPath?: string): string[] {
  return [
    'ssh',
    ...sshIdentityArgs(keyPath),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=yes',
    ...(controlPath
      ? [
          '-o',
          'ControlMaster=auto',
          '-o',
          `ControlPath=${controlPath}`,
          '-o',
          `ControlPersist=${certControlPersist('300')}`,
        ]
      : []),
    `${DEFAULT_REMOTE_USER}@${host}`,
    command,
  ]
}

function buildDeployEnv(env: Record<string, string>): DeployEnv {
  return {
    PATH: env.PATH ?? '/usr/bin:/bin',
    HOME: env.HOME ?? '/home/ubuntu',
    VPN_HOST: env.VPN_HOST ?? '',
    ...(env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: env.SSH_AUTH_SOCK} : {}),
  }
}

function defaultSpawn(cmd: string[], opts: SpawnOpts): SpawnResult {
  return Bun.spawn(cmd, opts)
}

async function runCommand(
  label: string,
  command: string[],
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
): Promise<{stdout: string; stderr: string}> {
  console.warn(`\u001B[1;34m==>\u001B[0m ${label}`)

  const proc = spawnFn(command, {env: deployEnv, stdout: 'pipe', stderr: 'pipe'})

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (stdout.trim()) {
    console.warn(stdout.trim())
  }

  if (exitCode !== 0) {
    console.error(`\u001B[1;31mFAILED:\u001B[0m ${label}`)
    if (stderr.trim()) {
      console.error(stderr.trim())
    }
    throw new Error(`Command failed with exit code ${exitCode}: ${command.join(' ')}`)
  }

  return {stdout, stderr}
}

/**
 * Writes content to a remote path via SSH stdin pipe.
 * Content is NEVER placed in the shell command argv — it flows through stdin only.
 */
async function writeRemoteFile(
  label: string,
  host: string,
  remotePath: string,
  content: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  console.warn(`\u001B[1;34m==>\u001B[0m ${label}`)

  // umask 077 ensures the file is created with 600 permissions.
  // sudo tee writes with root privileges; output is discarded (> /dev/null).
  // Content arrives via stdin — never in the shell command string.
  const proc = spawnFn(sshCommand(host, `umask 077; sudo tee '${remotePath}' > /dev/null`, keyPath, controlPath), {
    env: deployEnv,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'pipe',
  })

  if (!proc.stdin) {
    throw new Error(`Spawn did not provide stdin pipe for: ${label}`)
  }

  proc.stdin.write(new TextEncoder().encode(content))
  proc.stdin.end()

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (exitCode !== 0) {
    console.error(`\u001B[1;31mFAILED:\u001B[0m ${label}`)
    if (stderr.trim()) {
      console.error(stderr.trim())
    }
    throw new Error(`Command failed with exit code ${exitCode}: ${label}`)
  }

  if (stdout.trim()) {
    console.warn(stdout.trim())
  }
}

/**
 * Reads the server public key from the remote box.
 * Only server.pub is read back — the private key never leaves the box.
 */
async function readRemoteServerPub(
  host: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<string> {
  const {stdout} = await runCommand(
    'Reading server public key (server.pub)',
    sshCommand(host, `sudo cat '${SERVER_PUB_PATH}'`, keyPath, controlPath),
    deployEnv,
    spawnFn,
  )
  return stdout.trim()
}

/**
 * Ensures the server WireGuard keypair exists on the box.
 *
 * Mechanism (atomic, preserved):
 *   ssh "umask 077; test -f /etc/wireguard/server.key || (wg genkey | tee /etc/wireguard/server.key | wg pubkey > /etc/wireguard/server.pub)"
 *
 * The `test -f ... || (...)` guard means:
 *   - If server.key already exists: the genkey pipeline is skipped entirely.
 *   - If server.key is absent: genkey runs atomically, writing both key files.
 *
 * The server PRIVATE key is NEVER read back to the local process.
 * Only server.pub is subsequently read (see readRemoteServerPub).
 */
async function ensureServerKey(
  host: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  const cmd =
    `sudo sh -c 'umask 077; test -f ${SERVER_KEY_PATH} || ` +
    `(wg genkey | tee ${SERVER_KEY_PATH} | wg pubkey > ${SERVER_PUB_PATH})'`

  await runCommand(
    'Ensuring server keypair (atomic, preserved)',
    sshCommand(host, cmd, keyPath, controlPath),
    deployEnv,
    spawnFn,
  )
}

/**
 * Force-regenerates the server WireGuard keypair on the box.
 * Used only when --force-server-key is passed.
 *
 * WARNING: Regenerating the server key invalidates all existing client configs.
 * All clients must receive a new server public key and reconnect.
 */
async function forceRegenerateServerKey(
  host: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  console.warn(
    '\u001B[1;33m[warn]\u001B[0m --force-server-key: regenerating server keypair — all clients will need to reconnect',
  )

  // No `test -f` guard — unconditionally regenerate.
  // The private key is written to the box only; never transmitted locally.
  const cmd = `sudo sh -c 'umask 077; wg genkey | tee ${SERVER_KEY_PATH} | wg pubkey > ${SERVER_PUB_PATH}'`

  await runCommand('Force-regenerating server keypair', sshCommand(host, cmd, keyPath, controlPath), deployEnv, spawnFn)
}

/**
 * Detects the WAN interface on the remote box by parsing `ip route show default`.
 * Extracts the token after `dev` from the default route line.
 *
 * Fails closed with a clear error if detection returns empty — never silently
 * falls back to a hardcoded interface name.
 */
async function detectWanInterface(
  host: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<string> {
  const {stdout} = await runCommand(
    'Detecting WAN interface (ip route show default)',
    sshCommand(host, 'ip route show default', keyPath, controlPath),
    deployEnv,
    spawnFn,
  )

  // Parse the token after `dev` from the default route output.
  // Example: "default via 172.26.0.1 dev ens5 proto dhcp src 172.26.14.2 metric 100"
  const match = stdout.match(/\bdev\s+(\S+)/)
  const iface = match?.[1]?.trim() ?? ''

  if (!iface) {
    throw new Error(
      'Failed to detect WAN interface: `ip route show default` returned no default route with a `dev` field. ' +
        'Cannot determine the correct interface for NAT MASQUERADE.',
    )
  }

  return iface
}

/**
 * Renders wg0.conf SERVER-SIDE via SSH stdin.
 *
 * Security mechanism (the private key never leaves the box):
 *
 *   1. Locally: call renderServerConfig('__SERVER_PRIVATE_KEY__', peers, {wanInterface})
 *      to produce the full wg0.conf text with a literal placeholder for the private key.
 *   2. Ship the rendered config (with placeholder) via SSH stdin to a temp file on the box.
 *   3. Box-side: awk reads /etc/wireguard/server.key locally, substitutes the placeholder,
 *      and writes the result atomically to /etc/wireguard/wg0.conf with mode 0600.
 *
 *   The server PRIVATE key is NEVER transmitted to the local process.
 *   Only the placeholder config crosses SSH stdin — never argv.
 *   The substitution happens entirely server-side.
 *
 * Box-side substitution command (awk — safe for base64 keys containing `/` and `+`):
 *   awk 'BEGIN{getline key < "/etc/wireguard/server.key"} \
 *        {gsub("__SERVER_PRIVATE_KEY__", key); print}' \
 *        /tmp/wg0.conf.tmp > /etc/wireguard/wg0.conf \
 *   && chmod 600 /etc/wireguard/wg0.conf \
 *   && rm -f /tmp/wg0.conf.tmp
 *
 * @param host - The remote VPN box hostname or IP.
 * @param peers - The parsed peer list (public keys + tunnel IPs — non-secret).
 * @param wanInterface - WAN interface for NAT masquerade (default: eth0).
 * @param deployEnv - The deploy environment variables.
 * @param spawnFn - Injectable spawn function.
 * @param keyPath - Optional path to the SSH identity file (CI mode).
 * @param controlPath - Optional SSH ControlPath for multiplexing.
 */
async function renderWgConfServerSide(
  host: string,
  peers: Peer[],
  wanInterface = 'eth0',
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  console.warn(`\u001B[1;34m==>\u001B[0m Rendering wg0.conf server-side (private key stays on box)`)

  // Render the config locally with a placeholder for the server private key.
  // The real key NEVER leaves the box — only the placeholder config is shipped.
  const PLACEHOLDER = '__SERVER_PRIVATE_KEY__'
  const configWithPlaceholder = renderServerConfig(PLACEHOLDER, peers, {wanInterface})

  // Temp path on the box for the placeholder config.
  const tmpConfPath = `${WG_CONFIG_PATH}.tmp`

  // Step 1: Ship the placeholder config to a temp file on the box via stdin.
  await writeRemoteFile(
    'Shipping placeholder wg0.conf to box (private key placeholder — not the real key)',
    host,
    tmpConfPath,
    configWithPlaceholder,
    deployEnv,
    spawnFn,
    keyPath,
    controlPath,
  )

  // Step 2: Box-side substitution — awk reads server.key locally and replaces the placeholder.
  // awk is safe for base64 keys (which contain `/` and `+`) because gsub() does not use
  // regex delimiters for the replacement string. The key is read via getline from the
  // box's local filesystem — it never appears in argv or crosses SSH.
  //
  // Atomic write: awk writes to a temp file, then mv replaces wg0.conf atomically.
  // mv is atomic on the same filesystem — prevents a partial write if SSH drops mid-command.
  // Guard: test -s verifies server.key is non-empty before substitution (fail closed).
  const newConfPath = `${WG_CONFIG_PATH}.new`
  // Wrap the entire substitution pipeline under sudo sh -c so awk can read
  // the root-owned server.key and mv into /etc/wireguard (root-owned dir).
  const substituteCmd =
    `sudo sh -c 'test -s ${SERVER_KEY_PATH} && ` +
    `awk '"'"'BEGIN{getline key < "${SERVER_KEY_PATH}"} ` +
    `{gsub("${PLACEHOLDER}", key); print}'"'"' ` +
    `${tmpConfPath} > ${newConfPath} ` +
    `&& chmod 600 ${newConfPath} ` +
    `&& mv ${newConfPath} ${WG_CONFIG_PATH} ` +
    `&& rm -f ${tmpConfPath}'`

  await runCommand(
    'Substituting server key placeholder in wg0.conf (server-side, key never leaves box)',
    sshCommand(host, substituteCmd, keyPath, controlPath),
    deployEnv,
    spawnFn,
  )
}

/**
 * Runs a read-only remote probe that must answer with exactly one of `sentinels` and exit 0.
 * Anything else (non-zero exit, empty or unrecognised output) is inconclusive and throws —
 * a failed probe is never read as proof of a particular remote state.
 */
async function probeRemote<Sentinel extends string>(
  what: string,
  command: string,
  sentinels: readonly Sentinel[],
  host: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<Sentinel> {
  console.warn(`\u001B[1;34m==>\u001B[0m Probing ${what}`)

  const proc = spawnFn(sshCommand(host, command, keyPath, controlPath), {
    env: deployEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  const answer = stdout.trim()
  const recognised = sentinels.find(sentinel => sentinel === answer)
  if (exitCode !== 0 || recognised === undefined) {
    const stderrDetail = stderr.trim() === '' ? 'none' : stderr.trim()
    throw new Error(
      `Memory hardening: could not determine ${what} — '${command}' exited ${exitCode} with output ` +
        `${JSON.stringify(answer)} (expected one of ${sentinels.join(', ')}). stderr: ${stderrDetail}. ` +
        'Refusing to change the box on an inconclusive probe.',
    )
  }

  return recognised
}

// `swapon` failing must abort rather than read as an empty list, hence the explicit `|| exit 1`.
// Our swap file being active wins over any other active swap: it is the one this step owns and persists.
const SWAP_PROBE_COMMAND =
  'active=$(swapon --noheadings --show=NAME) || exit 1; ours=0; set -f; ' +
  `for name in $active; do [ "$name" = ${SWAP_FILE_PATH} ] && ours=1; done; ` +
  'if [ "$ours" = 1 ]; then echo SWAP_OURS; elif [ -n "$active" ]; then echo SWAP_OTHER; else echo SWAP_NONE; fi'

// grep exits 1 for "no match" and >1 for errors; only 0 and 1 are answers.
const FSTAB_PROBE_COMMAND =
  `grep -Eq '^[[:space:]]*${SWAP_FILE_PATH}[[:space:]]' /etc/fstab; rc=$?; ` +
  'case $rc in 0) echo FSTAB_PRESENT;; 1) echo FSTAB_ABSENT;; *) exit $rc;; esac'

// Masking works for units that do not exist; stop is best-effort, the confirmed `masked` state is what counts.
const MASK_FWUPD_COMMAND =
  `sudo systemctl mask ${FWUPD_UNITS.join(' ')} && ` +
  `{ sudo systemctl stop ${FWUPD_UNITS.join(' ')} || true; } && ` +
  `for unit in ${FWUPD_UNITS.join(' ')}; do [ "$(systemctl is-enabled "$unit")" = masked ] || exit 1; done && ` +
  'echo FWUPD_MASKED'

/**
 * Masks the fwupd refresh timer and fwupd services and ensures a persistent swap file.
 *
 * Both probes run before the first change. The swap file is only created when no swap is active. Its fstab entry
 * is appended on any deploy that finds /swapfile active or creates it and finds no /swapfile entry in /etc/fstab,
 * so a run interrupted after activation self-heals. When only other swap is active, nothing is changed. Touches
 * nothing under /etc/wireguard or the network.
 */
async function hardenMemory(
  host: string,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  const swapState = await probeRemote(
    'whether swap is active (swapon --show)',
    SWAP_PROBE_COMMAND,
    ['SWAP_NONE', 'SWAP_OURS', 'SWAP_OTHER'],
    host,
    deployEnv,
    spawnFn,
    keyPath,
    controlPath,
  )

  const fstabState =
    swapState === 'SWAP_OTHER'
      ? undefined
      : await probeRemote(
          `whether /etc/fstab has a ${SWAP_FILE_PATH} entry`,
          FSTAB_PROBE_COMMAND,
          ['FSTAB_PRESENT', 'FSTAB_ABSENT'],
          host,
          deployEnv,
          spawnFn,
          keyPath,
          controlPath,
        )

  const fwupdMask = await runCommand(
    'Masking fwupd refresh timer and fwupd services',
    sshCommand(host, MASK_FWUPD_COMMAND, keyPath, controlPath),
    deployEnv,
    spawnFn,
  )
  if (fwupdMask.stdout.trim() !== 'FWUPD_MASKED') {
    throw new Error(
      `Memory hardening: masking fwupd was not confirmed — expected FWUPD_MASKED, got ${JSON.stringify(fwupdMask.stdout.trim())}.`,
    )
  }

  if (swapState === 'SWAP_OTHER') {
    console.warn('\u001B[1;32m✓\u001B[0m unrelated swap already active, leaving it alone')
    return
  }

  const steps: [label: string, command: string][] = []
  if (swapState === 'SWAP_NONE') {
    steps.push(
      [
        `Allocating ${SWAP_FILE_SIZE} swap file at ${SWAP_FILE_PATH}`,
        // No swap is active, so a leftover file from an interrupted run is safe to replace.
        `sudo sh -c 'rm -f ${SWAP_FILE_PATH} && fallocate -l ${SWAP_FILE_SIZE} ${SWAP_FILE_PATH}'`,
      ],
      [
        'Restricting swap file to root, mode 0600',
        `sudo sh -c 'chown root:root ${SWAP_FILE_PATH} && chmod 600 ${SWAP_FILE_PATH}'`,
      ],
      ['Formatting swap file', `sudo mkswap ${SWAP_FILE_PATH}`],
      ['Activating swap file', `sudo swapon ${SWAP_FILE_PATH}`],
    )
  }
  // Last, and for both NONE and OURS: persistence is reconciled even when an earlier run stopped after swapon.
  if (fstabState === 'FSTAB_ABSENT') {
    steps.push(['Persisting swap file in /etc/fstab', `sudo sh -c 'echo "${FSTAB_SWAP_LINE}" >> /etc/fstab'`])
  }

  for (const [label, command] of steps) {
    await runCommand(label, sshCommand(host, command, keyPath, controlPath), deployEnv, spawnFn)
  }
}

/**
 * Parses `wg show wg0` output and returns the peer count.
 * Counts lines starting with "peer:" in the output.
 */
function parseWgShowPeerCount(output: string): number {
  return output.split('\n').filter(line => line.trim().startsWith('peer:')).length
}

/**
 * Health gate: verifies the WireGuard interface is up and has the expected peer count.
 * Uses `wg show wg0` — freshness check, not just `systemctl is-active`.
 */
async function healthGate(
  host: string,
  expectedPeerCount: number,
  deployEnv: DeployEnv,
  spawnFn: SpawnFn,
  keyPath?: string,
  controlPath?: string,
): Promise<void> {
  const proc = spawnFn(sshCommand(host, 'sudo wg show wg0', keyPath, controlPath), {
    env: deployEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited

  if (exitCode !== 0) {
    const detail = stderr.trim() || stdout.trim() || 'no output'
    throw new Error(
      `health gate failed: wg show wg0 exited ${exitCode} — WireGuard interface may be down. Detail: ${detail}`,
    )
  }

  if (!stdout.includes('interface:')) {
    throw new Error(
      `health gate failed: wg show wg0 output does not contain "interface:" — interface may not be up.\n${stdout}`,
    )
  }

  const actualPeerCount = parseWgShowPeerCount(stdout)
  if (actualPeerCount !== expectedPeerCount) {
    throw new Error(
      `health gate failed: peer count mismatch — expected ${expectedPeerCount}, got ${actualPeerCount}.\n${stdout}`,
    )
  }

  console.warn(`\u001B[1;32m✓\u001B[0m health gate passed: wg0 up, ${actualPeerCount} peer(s)`)
}

// ─── Main deploy orchestrator ─────────────────────────────────────────────────

/**
 * Deploys the WireGuard VPN configuration to the remote box.
 *
 * Security invariant: the server PRIVATE key never leaves the box.
 *   - The atomic ensure command writes server.key on the box only.
 *   - Only server.pub is read back to the local process.
 *   - wg0.conf is rendered SERVER-SIDE: a shell script (shipped via SSH stdin)
 *     reads /etc/wireguard/server.key locally on the box and assembles the config.
 *   - peers.json (non-secret: public keys + tunnel IPs only) is the only data
 *     that crosses SSH stdin. The server private key is never transmitted.
 *
 * Order of operations:
 *   1. Validate env (throws before any SSH on failure)
 *   2. Materialize SSH key (CI mode only)
 *   2b. Harden memory: probe swap, mask fwupd, create a swap file if none is active (after the
 *       wipe guard, before any WireGuard change)
 *   3. Ensure server keypair (atomic, preserved unless --force-server-key)
 *   4. Read back server.pub (public key only)
 *   5. Render wg0.conf server-side (peers via stdin, key stays on box)
 *   6. Write wg-forwarding.conf to /etc/sysctl.d/ via stdin
 *   7. sysctl --system (apply ip_forward)
 *   8. systemctl enable --now wg-quick@wg0
 *   9. systemctl restart wg-quick@wg0 (pick up new config)
 *  10. Health gate: wg show wg0 (interface up + expected peer count)
 */
export async function deploy(opts: DeployOpts = {}): Promise<void> {
  const restoreCertPolicy = useCertPolicy(opts.sshCertDir ?? process.env[SSH_CERT_DIR_ENV])
  try {
    await runDeploy(opts)
  } finally {
    restoreCertPolicy()
  }
}

async function runDeploy(opts: DeployOpts): Promise<void> {
  const env = opts.env ?? (process.env as Record<string, string>)
  const rawSpawn = opts.spawn ?? defaultSpawn
  // Tells the closing step whether any ssh ran: a deploy that stopped before its first connection has no master to end.
  const sshUse = trackSshUse(rawSpawn)
  const spawnFn = sshUse.spawn
  const forceServerKey = opts.forceServerKey ?? false
  const peersJsonPath = opts.peersJsonPath ?? resolve(import.meta.dir, '..', 'config', 'peers.json')

  // Phase 1: Validate env — throws before any SSH on failure
  // validateEnv also calls validateVpnHost, so invalid hosts are caught here.
  const validated = validateEnv(env)
  const host = validated.VPN_HOST

  // Read and validate peers — used for wg0.conf rendering and health gate peer count.
  //
  // Source precedence:
  //   1. VPN_PEERS env var (set in CI via GitHub Environment secret) — if set and non-empty,
  //      parse the roster from it. A malformed value is fatal (fail closed — no file fallback).
  //   2. Local peers.json file (local deploys, file absent = valid empty-roster state).
  let peers: Peer[]
  let peerCount: number
  const vpnPeersEnv = env.VPN_PEERS
  if (vpnPeersEnv !== undefined && vpnPeersEnv !== '') {
    // Env var is set: parse and validate — any error is fatal (fail closed, no file fallback)
    let raw: unknown
    try {
      raw = JSON.parse(vpnPeersEnv)
      const peersFile = parsePeersJson(raw)
      peers = peersFile.peers
      peerCount = peers.length
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `VPN_PEERS is set but contains invalid or malformed data: ${detail}\n` +
          'Fix the secret value in the vpn GitHub Environment. ' +
          'Note: unsetting VPN_PEERS in CI deploys an empty roster (now blocked by the wipe guard unless VPN_ALLOW_EMPTY_ROSTER=1 is set).',
      )
    }
  } else if (existsSync(peersJsonPath)) {
    // File exists: parse and validate — any error is fatal (corrupt data must not deploy 0 peers)
    const peersFile = await readPeers(peersJsonPath)
    peers = peersFile.peers
    peerCount = peers.length
  } else {
    // File absent: valid initial state — no peers yet
    peers = []
    peerCount = 0
  }

  const deployEnv = buildDeployEnv(env)

  // Wipe guard flag — evaluated before SSH (no key needed for the flag check itself)
  const allowEmptyRoster = opts.allowEmptyRoster === true || env.VPN_ALLOW_EMPTY_ROSTER === '1'

  // Phase 2: Materialize SSH key (CI mode only)
  let keyPath: string | undefined
  let tmpDir: string | undefined
  let closePath: string | undefined

  try {
    // Always create a tmpdir — used for ControlPath socket in both CI and local mode.
    tmpDir = mkdtempSync(join(tmpdir(), 'vpn-deploy-'))

    if (validated.VPN_SSH_KEY) {
      // Materialize the SSH key to a 0600 temp file.
      // Ensures trailing newline — GitHub Actions strips trailing whitespace from secrets;
      // OpenSSH rejects PEM keys without a trailing newline.
      keyPath = join(tmpDir, 'id')
      const keyContent = validated.VPN_SSH_KEY.endsWith('\n') ? validated.VPN_SSH_KEY : `${validated.VPN_SSH_KEY}\n`
      writeFileSync(keyPath, keyContent, {mode: 0o600})
      chmodSync(keyPath, 0o600)
    }

    // ControlPath socket lives inside tmpDir
    const controlPath = join(tmpDir, 'cm-%r@%h:%p')
    closePath = controlPath

    // Wipe guard: if the incoming roster has 0 peers, query the live box peer count before
    // applying config. If the live box has peers and we're about to deploy 0, abort — this
    // would silently disconnect every client and the health gate would pass (expected 0 == actual 0).
    // The probe IS the safety mechanism, so it fails closed: a non-zero exit or empty/no-output
    // probe result aborts the deploy rather than being treated as proof of zero live peers.
    //
    // Override: VPN_ALLOW_EMPTY_ROSTER=1 (or opts.allowEmptyRoster) skips the guard.
    // First-boot bootstrap (live=0, incoming=0) proceeds normally.
    if (peerCount === 0 && !allowEmptyRoster) {
      // Query live peer count via `wg show wg0 dump` — first line is the server, peers follow.
      const dumpResult = spawnFn(sshCommand(host, 'sudo wg show wg0 dump', keyPath, controlPath), {
        env: deployEnv,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const dumpStdout = await new Response(dumpResult.stdout).text()
      const dumpStderr = await new Response(dumpResult.stderr).text()
      const dumpExit = await dumpResult.exited

      if (dumpExit !== 0) {
        const trimmedStderr = dumpStderr.trim()
        const stderrSuffix = trimmedStderr === '' ? '' : ` stderr: ${trimmedStderr}`
        throw new Error(
          `Wipe guard: could not determine the live peer count — 'sudo wg show wg0 dump' exited ${dumpExit}. ` +
            `Refusing to apply an empty roster without proof the live box has zero peers.${stderrSuffix}`,
        )
      }

      // Count peer lines: all lines after the first (server) line
      const dumpLines = dumpStdout
        .trim()
        .split('\n')
        .filter(l => l.trim() !== '')

      if (dumpLines.length === 0) {
        throw new Error(
          "Wipe guard: 'sudo wg show wg0 dump' exited 0 but produced no output. " +
            'A configured interface always emits at least the server line, so this means the probe ' +
            'did not actually observe wg0 — not that there are zero peers. Refusing to apply an empty roster.',
        )
      }

      const livePeerCount = dumpLines.length > 1 ? dumpLines.length - 1 : 0

      if (livePeerCount > 0) {
        throw new Error(
          `Wipe guard: the incoming roster is empty (0 peers) but the live box has ${livePeerCount} peer(s). ` +
            'Deploying an empty roster would disconnect all clients. ' +
            'To fix: re-sync the roster secret with:\n' +
            '  gh secret set VPN_PEERS --env vpn --repo marcusrbrown/infra < apps/vpn/config/peers.json\n' +
            'To intentionally remove all peers, set VPN_ALLOW_EMPTY_ROSTER=1.',
        )
      }
    }

    // Phase 2b: Memory hardening. First mutation of the deploy: runs after the wipe guard (so a refused
    // roster changes nothing) and before any WireGuard change (so a failure here leaves WireGuard as it was).
    await hardenMemory(host, deployEnv, spawnFn, keyPath, controlPath)

    // Phase 3: Ensure server keypair (atomic, preserved)
    if (forceServerKey) {
      await forceRegenerateServerKey(host, deployEnv, spawnFn, keyPath, controlPath)
    } else {
      await ensureServerKey(host, deployEnv, spawnFn, keyPath, controlPath)
    }

    // Phase 4: Read back ONLY server.pub (private key stays on box)
    const serverPubKey = await readRemoteServerPub(host, deployEnv, spawnFn, keyPath, controlPath)
    console.warn(`\u001B[1;32m✓\u001B[0m Server public key: ${serverPubKey}`)

    // Phase 5: Detect WAN interface on the box, then render wg0.conf server-side.
    // Detection runs `ip route show default` over SSH and parses the `dev <iface>` token.
    // Fails closed with a clear error if the default route has no `dev` field.
    const wanInterface = await detectWanInterface(host, deployEnv, spawnFn, keyPath, controlPath)

    // renderServerConfig is called locally with a placeholder key — the real key stays on the box.
    // The placeholder config is shipped via stdin; box-side awk substitutes the real key.
    await renderWgConfServerSide(host, peers, wanInterface, deployEnv, spawnFn, keyPath, controlPath)

    // Phase 6: Write ip_forward sysctl config via stdin
    const forwardingConf = 'net.ipv4.ip_forward = 1\n'
    await writeRemoteFile(
      'Writing /etc/sysctl.d/99-wg-forwarding.conf',
      host,
      SYSCTL_CONF_PATH,
      forwardingConf,
      deployEnv,
      spawnFn,
      keyPath,
      controlPath,
    )

    // Phase 7: Apply sysctl settings
    await runCommand(
      'Applying sysctl settings (ip_forward)',
      sshCommand(host, 'sudo sysctl --system', keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    // Phase 8: Enable and start wg-quick@wg0
    await runCommand(
      'Enabling wg-quick@wg0',
      sshCommand(host, 'sudo systemctl enable --now wg-quick@wg0', keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    // Phase 9: Restart to pick up new config
    await runCommand(
      'Restarting wg-quick@wg0 (pick up new config)',
      sshCommand(host, 'sudo systemctl restart wg-quick@wg0', keyPath, controlPath),
      deployEnv,
      spawnFn,
    )

    // Phase 10: Health gate — wg show wg0 (freshness, not just systemctl is-active)
    await healthGate(host, peerCount, deployEnv, spawnFn, keyPath, controlPath)

    // Last, so a trust problem never keeps the box from serving; it still fails the run. The login is `ubuntu`, so the
    // script runs through sudo, and the operator principal lands in ubuntu's principals file.
    if (opts.caTrust) {
      await ensureCaTrust({
        hostType: 'vpn',
        loginUser: DEFAULT_REMOTE_USER,
        sudo: true,
        mode: 'reconcile',
        fetch: opts.caTrust.fetch,
        log: message => console.warn(message),
        run: (command, stdin) =>
          collectRun(
            spawnFn(sshCommand(host, command, keyPath, controlPath), {
              env: deployEnv,
              stdout: 'pipe',
              stderr: 'pipe',
              stdin: 'pipe',
            }),
            stdin,
          ),
      })
    }

    console.warn('\u001B[1;32m✓\u001B[0m Deploy complete.')
  } finally {
    // End the shared master before its directory goes: removing the socket would leave it logged in until it idles out.
    await closeControlMaster({
      controlPath: sshUse.used() ? closePath : undefined,
      user: DEFAULT_REMOTE_USER,
      host,
      identityArgs: sshIdentityArgs(keyPath),
      run: async argv => {
        const proc = rawSpawn(argv, {env: deployEnv, stdout: 'pipe', stderr: 'pipe'})
        await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      },
    })
    // Clean up the tmp dir regardless of success or failure
    if (tmpDir) {
      try {
        rmSync(tmpDir, {recursive: true, force: true})
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

if (import.meta.main) {
  const forceServerKey = process.argv.includes('--force-server-key')
  deploy({forceServerKey, caTrust: {fetch: (url, init) => globalThis.fetch(url, init)}}).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
