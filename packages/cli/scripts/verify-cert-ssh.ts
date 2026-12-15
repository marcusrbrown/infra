#!/usr/bin/env bun
/// <reference types="bun" />

/**
 * Operator-run checks for certificate SSH on a DISPOSABLE host. Not published, not run by CI, and never pointed at a
 * real host: `apply` rewrites sshd's trust, so it belongs on a throwaway droplet that is destroyed afterwards.
 *
 * Every remote command is listed by `--plan`, which runs nothing. Review it, then run the same command without it.
 *
 *   bun --env-file=/dev/null packages/cli/scripts/verify-cert-ssh.ts <command> [options] [--plan]
 *
 * Commands
 *
 *   render             --host-type T --ca-file FILE [--login-user U]
 *       Local only. Prints the exact script `apply` sends to the host, so it can be read before it runs.
 *
 *   new-test-ca        --dir DIR
 *       Local only. Makes a throwaway CA key pair (DIR/ca, DIR/ca.pub) for the `restrictions` check.
 *
 *   apply              --host H --host-type T --ca-file FILE --identity FILE --known-hosts FILE [--login-user U] [--bootstrap-user B]
 *       Runs the script `ssh-ca-trust.ts` renders, over the bootstrap identity, with `sh -s`: as B directly when B is root, through
 *       `sudo -n sh -s` otherwise. B is the account your bootstrap key logs in as (default: U). U is the account the operator
 *       certificate logs in as (default `root`, `ubuntu` for the vpn type). Run twice: the
 *       second run must report nothing changed. FILE holds one CA public key: the store's (`curl -s
 *       https://<vault>/v1/ssh/public_key`) or the test CA's.
 *
 *   status             --host H --host-type T --known-hosts FILE
 *       The status tier: signs a key with your STATUS TOKEN (no prompt), connects as infra-status, and checks that one
 *       connection returns the status script's output and that a different client command is ignored.
 *
 *   operator-forward   --host H --host-type T --known-hosts FILE [--login-user U]
 *       The operator tier: asks Touch ID, signs with the operator role, and checks the certificate carries
 *       permit-port-forwarding (a forward to the host's own sshd gets its banner). This is what `traces open` needs.
 *
 *   restrictions       --host H --host-type T --known-hosts FILE --identity FILE --ca-dir DIR [--login-user U] [--bootstrap-user B]
 *       A certificate with NO restrictions in it (signed locally by the test CA, principal infra-status) still runs only
 *       the status script, with no pty and no forwarding, because sshd enforces it. Needs the test CA applied.
 *
 * Phase 1 (the store's CA): apply, status, operator-forward. Phase 2 (the test CA, which rotates the host's CA key in
 * place): new-test-ca, apply, restrictions. Destroy the droplet afterwards.
 *
 * Remote commands, all of them (the ssh argument after the host):
 *   apply             `sh -s` (`sudo -n sh -s` when B is not root), twice, with the rendered script on stdin
 *   status            `status`, and `id; echo SHOULD-NOT-RUN` (the host must ignore it)
 *   operator-forward  none: a forward to 127.0.0.1:22 on the host (`ssh -W`)
 *   restrictions      `id; echo SHOULD-NOT-RUN`, none (a pty request), a stdio forward, two remote forwards (TCP and Unix
 *                     socket), `status` with -A and -X, and as the bootstrap user (through `sudo -n` unless root):
 *                     `sshd -T -C user=infra-status,host=localhost,addr=127.0.0.1`
 * No step deletes, moves or changes the mode of anything on the host except what `apply` renders, and that script touches only
 * the files it owns (see `ssh-ca-trust.ts`).
 */

import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {interpretCaTrustResult, renderCaTrustScript} from '@marcusrbrown/infra-shared/server/ssh-ca-trust'
import {
  parseStatusSections,
  STATUS_HOST_TYPES,
  STATUS_USER,
  type StatusHostType,
} from '@marcusrbrown/infra-shared/server/status-script'

import {CERT_HOSTS, certHostEnabled, loginUserFor, type CertApp} from '../src/lib/cert-hosts'
import {openSshAccess} from '../src/lib/ssh-identity'

declare const process: {
  argv: string[]
  env: Record<string, string | undefined>
  exitCode?: number
  stdout: {write: (text: string) => void}
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Target {
  host: string
  hostType: StatusHostType
  /** The account the operator certificate logs in as (`root`; `ubuntu` on the VPN box). */
  loginUser: string
  /** The account the bootstrap key logs in as, to apply the trust. Not root on a host that refuses root: then sudo -n. */
  bootstrapUser: string
  /** A known_hosts file holding the disposable host's key. Never the pinned repo file, which does not know it. */
  knownHostsFile: string
}

export interface RunResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface Step {
  name: string
  /** The local command, shown by `--plan`. */
  argv: string[]
  /** The text sent to the host as the command (the last ssh argument), when there is one. */
  remote?: string
  /** What goes to the command's standard input. */
  stdin?: string
  /** Returns why the step failed, or undefined when it passed. A missing or odd result is a failure, never a pass. */
  check: (result: RunResult) => string | undefined
}

export type StepRunner = (step: Step) => Promise<RunResult>

const HOST = /^[\w.:-]+$/

export function validateHost(host: string): void {
  if (host === '' || host.startsWith('-') || !HOST.test(host)) throw new Error(`Invalid host: ${JSON.stringify(host)}`)
}

// ─── ssh argument builders ────────────────────────────────────────────────────

export function sshBase(target: Target): string[] {
  validateHost(target.host)
  return [
    'ssh',
    // The operator's ssh config is never read: a step offers its own identity and nothing the config adds.
    '-F',
    '/dev/null',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${target.knownHostsFile}`,
    '-o',
    'ConnectTimeout=10',
    // Each step is its own connection. The operator's ssh config may say `ControlMaster auto`, and a step that rode an
    // existing master (a bootstrap login's, or an earlier step's) would never present the key under test.
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
  ]
}

/** Key and certificate only: no agent, no default identity. */
export function certIdentity(files: {keyFile: string; certFile: string}): string[] {
  return [
    '-i',
    files.keyFile,
    '-o',
    `CertificateFile=${files.certFile}`,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
  ]
}

/** The remote text for something that needs root: as is for root, through `sudo -n` (never a prompt) for anyone else. */
export function asRoot(target: Target, command: string): string {
  return target.bootstrapUser === 'root' ? command : `sudo -n ${command}`
}

export function bootstrapIdentity(identityFile: string): string[] {
  return ['-i', identityFile, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none']
}

export function exitedOk(result: RunResult): string | undefined {
  return result.exitCode === 0 ? undefined : `exit ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`
}

// ─── apply ────────────────────────────────────────────────────────────────────

export function planApply(
  target: Target,
  options: {identityFile: string; caPublicKey: string; workspaceProbe?: string | undefined},
): Step[] {
  const script = renderCaTrustScript({
    caPublicKey: options.caPublicKey,
    hostType: target.hostType,
    loginUser: target.loginUser,
    workspaceProbe: options.workspaceProbe,
  })
  const remote = asRoot(target, 'sh -s')
  const argv = [
    ...sshBase(target),
    ...bootstrapIdentity(options.identityFile),
    `${target.bootstrapUser}@${target.host}`,
    remote,
  ]
  const first: Step = {
    name: 'apply CA trust',
    argv,
    remote,
    stdin: script,
    check: result => {
      const outcome = interpretCaTrustResult(result)
      return outcome === 'applied' || outcome === 'unchanged' ? undefined : `ssh-ca-trust reported ${outcome}`
    },
  }
  const second: Step = {
    ...first,
    name: 'apply again: nothing changes',
    check: result => {
      const outcome = interpretCaTrustResult(result)
      return outcome === 'unchanged' ? undefined : `a second run changed the host (${outcome})`
    },
  }
  return [first, second]
}

// ─── status tier ──────────────────────────────────────────────────────────────

const IGNORED_MARKER = 'SHOULD-NOT-RUN'
const IGNORED_COMMAND = `id; echo ${IGNORED_MARKER}`

export function statusOutputCheck(target: Target, result: RunResult): string | undefined {
  if (result.exitCode !== 0) return `exit ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`
  const parsed = parseStatusSections(result.stdout, target.hostType, {workspaceProbe: 'any'})
  return parsed.ok ? undefined : `output is not the status script (${parsed.reason})`
}

export function planStatus(target: Target, files: {keyFile: string; certFile: string}): Step[] {
  const base = [...sshBase(target), ...certIdentity(files)]
  return [
    {
      name: 'status certificate runs the status script',
      argv: [...base, `${STATUS_USER}@${target.host}`, 'status'],
      remote: 'status',
      check: result => statusOutputCheck(target, result),
    },
    {
      name: 'status script only: client command ignored',
      argv: [...base, `${STATUS_USER}@${target.host}`, IGNORED_COMMAND],
      remote: IGNORED_COMMAND,
      check: result => {
        if (result.stdout.includes(IGNORED_MARKER) || /uid=\d+/.test(result.stdout)) {
          return 'the host ran the client command'
        }
        return statusOutputCheck(target, result)
      },
    },
  ]
}

// ─── operator tier ────────────────────────────────────────────────────────────

export function planOperatorForward(target: Target, files: {keyFile: string; certFile: string}): Step[] {
  return [
    {
      name: 'operator certificate may forward a port (permit-port-forwarding)',
      argv: [...sshBase(target), ...certIdentity(files), '-W', '127.0.0.1:22', `${target.loginUser}@${target.host}`],
      check: result => {
        if (result.exitCode !== 0) return `exit ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`
        return result.stdout.startsWith('SSH-2.0-') ? undefined : 'the forward carried no sshd banner'
      },
    },
  ]
}

// ─── restrictions the host enforces ───────────────────────────────────────────

/** What OpenSSH prints when the host refuses a forwarded channel on a connection that authenticated. */
const CHANNEL_REFUSED = /administratively prohibited|open failed/i
const EXPECTED_EFFECTIVE = [
  'disableforwarding yes',
  'permittty no',
  'authenticationmethods publickey',
  `forcecommand sudo -n /usr/local/sbin/infra-status`,
] as const

/**
 * The ssh result of a forward the host must refuse: nothing came through, and ssh reports a channel refusal. A failure
 * without that text (a reset, a host-key or authentication failure, no output) never reached the forward: inconclusive.
 */
function forwardRefused(result: RunResult): string | undefined {
  if (result.stdout.includes('SSH-2.0-')) return 'a forward carried data: it was not refused'
  if (CHANNEL_REFUSED.test(result.stderr)) return undefined
  if (result.exitCode === 0) return 'a forward was accepted: it was not refused'
  return `inconclusive: exit ${result.exitCode} without a channel refusal, so the forward may never have been asked for`
}

/** What a status certificate must be refused, whatever it carries: all but the host's own view of its sshd config. */
export function planStatusRestrictions(target: Target, files: {keyFile: string; certFile: string}): Step[] {
  const asStatus = [...sshBase(target), ...certIdentity(files)]
  const user = `${STATUS_USER}@${target.host}`
  return [
    {
      name: 'status script only: client command ignored',
      argv: [...asStatus, user, IGNORED_COMMAND],
      remote: IGNORED_COMMAND,
      check: result => {
        if (result.stdout.includes(IGNORED_MARKER) || /uid=\d+/.test(result.stdout)) {
          return 'the host ran the client command'
        }
        return statusOutputCheck(target, result)
      },
    },
    {
      name: 'no pty',
      argv: [...asStatus, '-tt', user, 'status'],
      remote: 'status',
      check: result =>
        /PTY allocation request failed/i.test(result.stderr) ? undefined : 'ssh did not report a refused pty request',
    },
    {
      name: 'no local tcp forwarding (stdio)',
      argv: [...asStatus, '-W', '127.0.0.1:22', user],
      check: forwardRefused,
    },
    {
      name: 'no remote tcp forwarding',
      argv: [...asStatus, '-o', 'ExitOnForwardFailure=yes', '-R', '127.0.0.1:0:127.0.0.1:22', user, 'status'],
      remote: 'status',
      check: result =>
        result.exitCode === 0
          ? 'a remote forward was accepted'
          : /forward/i.test(result.stderr)
            ? undefined
            : `exit ${result.exitCode} without a forwarding refusal`,
    },
    {
      name: 'no unix-socket forwarding',
      argv: [
        ...asStatus,
        '-o',
        'ExitOnForwardFailure=yes',
        '-R',
        '/tmp/infra-verify.sock:127.0.0.1:22',
        user,
        'status',
      ],
      remote: 'status',
      check: result =>
        result.exitCode === 0
          ? 'a unix-socket forward was accepted'
          : /forward/i.test(result.stderr)
            ? undefined
            : `exit ${result.exitCode} without a forwarding refusal`,
    },
    {
      // OpenSSH's client reports a refused agent or X11 request only at debug level, so this prints evidence and does
      // not decide; the next step (the effective config) is what decides, and `DisableForwarding` covers both.
      name: 'agent and X11 forwarding: evidence',
      argv: [...asStatus, '-v', '-A', '-X', user, 'status'],
      remote: 'status',
      check: result =>
        statusOutputCheck(target, result) === undefined || result.exitCode === 0 ? undefined : exitedOk(result),
    },
  ]
}

/** `sshd -T` for the status account, run as root through the given login (`-i`/certificate arguments). */
export function planEffectiveSettings(target: Target, loginArgs: string[]): Step {
  const remote = asRoot(target, 'sshd -T -C user=infra-status,host=localhost,addr=127.0.0.1')
  return {
    name: 'effective sshd settings for infra-status',
    argv: [...sshBase(target), ...loginArgs, `${target.bootstrapUser}@${target.host}`, remote],
    remote,
    check: result => {
      if (result.exitCode !== 0) return `exit ${result.exitCode}: ${result.stderr.trim().slice(0, 200)}`
      const lines = new Set(result.stdout.split('\n').map(line => line.trim()))
      const missing = EXPECTED_EFFECTIVE.filter(line => !lines.has(line))
      return missing.length === 0 ? undefined : `sshd does not report: ${missing.join(', ')}`
    },
  }
}

export function planRestrictions(
  target: Target,
  files: {identityFile: string; keyFile: string; certFile: string},
): Step[] {
  return [
    ...planStatusRestrictions(target, files),
    planEffectiveSettings(target, bootstrapIdentity(files.identityFile)),
  ]
}

// ─── Running ──────────────────────────────────────────────────────────────────

export async function runSteps(
  steps: Step[],
  runner: StepRunner,
  print: (line: string) => void,
  options: {plan?: boolean; pauseMs?: number; sleep?: (ms: number) => Promise<void>} = {},
): Promise<boolean> {
  if (options.plan === true) {
    for (const step of steps) {
      print(`STEP ${step.name}`)
      print(`  local:  ${step.argv.join(' ')}`)
      if (step.remote !== undefined) print(`  remote: ${step.remote}`)
      if (step.stdin !== undefined)
        print(`  stdin:  ${step.stdin.split('\n').length} lines (the rendered ssh-ca-trust script; see \`render\`)`)
    }
    return true
  }
  let allPassed = true
  const pause = options.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)))
  for (const [index, step] of steps.entries()) {
    // A host with `ufw limit 22/tcp` refuses a source after six new connections in 30 seconds.
    if (index > 0 && (options.pauseMs ?? 0) > 0) await pause(options.pauseMs ?? 0)
    let failure: string | undefined
    try {
      failure = step.check(await runner(step))
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    print(failure === undefined ? `PASS ${step.name}` : `FAIL ${step.name}: ${failure}`)
    if (failure !== undefined) allPassed = false
  }
  return allPassed
}

export async function spawnRunner(step: Step): Promise<RunResult> {
  const child = Bun.spawn(step.argv, {
    stdin: step.stdin === undefined ? new Blob(['']) : new Blob([step.stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp'},
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {exitCode, stdout, stderr}
}

// ─── Arguments ────────────────────────────────────────────────────────────────

export interface ParsedArgs {
  command: string
  options: Record<string, string>
  flags: string[]
}

const FLAGS = new Set(['plan', 'supersede-pending', 'static', 'github-copy'])

/** Options that may be given more than once. Their values join with commas, in order. */
const REPEATABLE = new Set(['keep'])

export function parseArgs(argv: string[]): ParsedArgs {
  const [command = '', ...rest] = argv
  const options: Record<string, string> = {}
  const flags: string[] = []
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? ''
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`)
    const name = arg.slice(2)
    if (FLAGS.has(name)) {
      flags.push(name)
      continue
    }
    const value = rest[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
    const earlier = options[name]
    options[name] = REPEATABLE.has(name) && earlier !== undefined ? `${earlier},${value}` : value
    index += 1
  }
  return {command, options, flags}
}

function need(options: Record<string, string>, name: string): string {
  const value = options[name]
  if (value === undefined) throw new Error(`--${name} is required`)
  return value
}

const ACCOUNT = /^[a-z_][a-z\d_-]{0,31}$/

function targetOf(options: Record<string, string>): Target {
  const hostType = need(options, 'host-type')
  if (!(STATUS_HOST_TYPES as readonly string[]).includes(hostType)) {
    throw new Error(`--host-type must be one of ${STATUS_HOST_TYPES.join(', ')}`)
  }
  const loginUser = options['login-user'] ?? loginUserFor(hostType as CertApp)
  const bootstrapUser = options['bootstrap-user'] ?? loginUser
  for (const [name, value] of [
    ['login-user', loginUser],
    ['bootstrap-user', bootstrapUser],
  ] as const) {
    if (!ACCOUNT.test(value)) throw new Error(`--${name} must be a plain account name`)
  }
  return {
    host: need(options, 'host'),
    hostType: hostType as StatusHostType,
    loginUser,
    bootstrapUser,
    knownHostsFile: need(options, 'known-hosts'),
  }
}

/** Signs a fresh key for one tier with the real store, in a private temp directory. */
async function storeCertificate(target: Target, tier: 'status' | 'operator') {
  const flags = {...CERT_HOSTS, [target.hostType]: true}
  const opened = await openSshAccess(
    {app: target.hostType as CertApp, tier, command: `verify-cert-ssh ${tier}`, target: 'disposable host'},
    {flags},
  )
  if (!opened.ok) throw new Error(opened.message)
  const {access} = opened
  if (access.mode !== 'certificate' || access.directory === undefined) {
    access.cleanup()
    throw new Error('No certificate was signed (is GITHUB_ACTIONS set?).')
  }
  if (!certHostEnabled(target.hostType as CertApp, flags)) throw new Error('internal: flag not on')
  return {access, files: {keyFile: join(access.directory, 'id'), certFile: join(access.directory, 'id-cert.pub')}}
}

/** Signs a certificate with NO restrictions in it: ssh-keygen's defaults permit a pty and every forwarding. */
async function unrestrictedCertificate(caDir: string): Promise<{directory: string; keyFile: string; certFile: string}> {
  const directory = mkdtempSync(join(tmpdir(), 'verify-cert-'))
  const keyFile = join(directory, 'id')
  const run = async (argv: string[]): Promise<void> => {
    const child = Bun.spawn(argv, {stdout: 'pipe', stderr: 'pipe', env: {PATH: process.env.PATH ?? '/usr/bin:/bin'}})
    const exitCode = await child.exited
    if (exitCode !== 0) throw new Error(`${argv[0]} failed (exit ${exitCode})`)
  }
  await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'verify-unrestricted', '-f', keyFile])
  await run([
    'ssh-keygen',
    '-q',
    '-s',
    join(caDir, 'ca'),
    '-I',
    'verify-unrestricted',
    '-n',
    STATUS_USER,
    '-V',
    '+10m',
    `${keyFile}.pub`,
  ])
  return {directory, keyFile, certFile: `${keyFile}-cert.pub`}
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export async function main(
  argv: string[],
  print: (line: string) => void = line => process.stdout.write(`${line}\n`),
): Promise<boolean> {
  const {command, options, flags} = parseArgs(argv)
  const plan = flags.includes('plan')

  if (command === 'new-test-ca') {
    const dir = need(options, 'dir')
    if (plan) {
      print(`local: ssh-keygen -q -t ed25519 -N '' -C infra-verify-test-ca -f ${dir}/ca`)
      return true
    }
    mkdirSync(dir, {recursive: true, mode: 0o700})
    const child = Bun.spawn([
      'ssh-keygen',
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      'infra-verify-test-ca',
      '-f',
      join(dir, 'ca'),
    ])
    if ((await child.exited) !== 0) throw new Error('ssh-keygen failed')
    print(`Test CA written to ${dir}. Apply ${dir}/ca.pub with \`apply --ca-file ${dir}/ca.pub\`.`)
    return true
  }

  if (command === 'render') {
    const hostType = need(options, 'host-type')
    if (!(STATUS_HOST_TYPES as readonly string[]).includes(hostType)) {
      throw new Error(`--host-type must be one of ${STATUS_HOST_TYPES.join(', ')}`)
    }
    print(
      renderCaTrustScript({
        caPublicKey: readFileSync(need(options, 'ca-file'), 'utf-8'),
        hostType: hostType as StatusHostType,
        loginUser: options['login-user'] ?? loginUserFor(hostType as CertApp),
        workspaceProbe: hostType === 'gateway' ? 'echo workspace-probe-not-checked-here' : undefined,
      }),
    )
    return true
  }

  if (command === 'apply') {
    const target = targetOf(options)
    const steps = planApply(target, {
      identityFile: need(options, 'identity'),
      caPublicKey: readFileSync(need(options, 'ca-file'), 'utf-8'),
      workspaceProbe: target.hostType === 'gateway' ? 'echo workspace-probe-not-checked-here' : undefined,
    })
    return runSteps(steps, spawnRunner, print, {plan})
  }

  if (command === 'status' || command === 'operator-forward') {
    const target = targetOf(options)
    if (plan) {
      const placeholder = {keyFile: '<signed key>', certFile: '<signed certificate>'}
      return runSteps(
        command === 'status' ? planStatus(target, placeholder) : planOperatorForward(target, placeholder),
        spawnRunner,
        print,
        {plan},
      )
    }
    const {access, files} = await storeCertificate(target, command === 'status' ? 'status' : 'operator')
    try {
      const steps = command === 'status' ? planStatus(target, files) : planOperatorForward(target, files)
      return await runSteps(steps, spawnRunner, print)
    } finally {
      access.cleanup()
    }
  }

  if (command === 'restrictions') {
    const target = targetOf(options)
    const identityFile = need(options, 'identity')
    if (plan) {
      return runSteps(
        planRestrictions(target, {identityFile, keyFile: '<unrestricted key>', certFile: '<unrestricted certificate>'}),
        spawnRunner,
        print,
        {plan},
      )
    }
    const made = await unrestrictedCertificate(need(options, 'ca-dir'))
    try {
      return await runSteps(planRestrictions(target, {identityFile, ...made}), spawnRunner, print)
    } finally {
      rmSync(made.directory, {recursive: true, force: true})
    }
  }

  throw new Error(
    'Commands: render, new-test-ca, apply, status, operator-forward, restrictions. See the header of this file.',
  )
}

if (import.meta.main) {
  try {
    process.exitCode = (await main(process.argv.slice(2))) ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
