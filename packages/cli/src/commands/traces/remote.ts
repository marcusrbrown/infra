// ─── Remote commands over SSH ─────────────────────────────────────────────────
//
// One place that builds every ssh argv the traces commands use, so the rules hold for all of them:
//   - the host is validated before it reaches an argv, and nothing else from the caller does
//   - host keys come from the pinned known_hosts file, with StrictHostKeyChecking=yes
//   - the argv is an array handed to the spawner, never a shell string on this side
//   - a remote command is a fixed string. Anything that varies (a file's contents) goes over stdin
//   - a remote probe prints a sentinel; success needs exit 0 and a recognised sentinel
//   - no remote command redirects to the null device, deletes outside the app directory and /tmp, or
//     redirects a descriptor to a device file
//   - one command, one connection. The host rate-limits new ssh connections (`ufw limit 22/tcp`: a source that
//     opens six within 30 seconds is refused for about 30 seconds), so a command that makes several calls runs
//     them all over one multiplexed connection (`withRemoteSession`). A command that is itself one long-lived
//     connection, `traces open` (in either form) and `traces logs`, stays on a plain one.

import type {SshAccess, SshAccessDeps} from '../../lib/ssh-identity'
import type {Tier} from '../../lib/vault/client'

import {mkdtempSync, rmSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'

import {CERT_HOSTS, certHostEnabled} from '../../lib/cert-hosts'
import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {redactHost} from '../../lib/redact'
import {buildIdentityArgs, NO_MULTIPLEX_ARGS, openSshAccess} from '../../lib/ssh-identity'
import {TRACES_APP_DIR, validateTracesHost} from './host'

declare const process: {
  env: Record<string, string | undefined>
}

// ─── Spawning ─────────────────────────────────────────────────────────────────

export interface SpawnOptions {
  env: Record<string, string>
  stdout: 'pipe' | 'inherit'
  stderr: 'pipe' | 'inherit'
  /** Bytes written to the child's stdin and then closed. Omitted: stdin is not connected. */
  stdin?: Uint8Array
  signal?: AbortSignal
}

export interface SpawnedChild {
  stdout: ReadableStream<Uint8Array> | null
  stderr: ReadableStream<Uint8Array> | null
  exited: Promise<number>
}

export type SpawnFn = (cmd: string[], opts: SpawnOptions) => SpawnedChild

export function defaultSpawn(cmd: string[], opts: SpawnOptions): SpawnedChild {
  const {stdin, ...rest} = opts
  return Bun.spawn(cmd, {...rest, ...(stdin === undefined ? {} : {stdin})}) as SpawnedChild
}

export function childEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    ...(process.env.SSH_AUTH_SOCK ? {SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK} : {}),
  }
}

// ─── ssh argv ─────────────────────────────────────────────────────────────────

const REMOTE_USER = 'root'

/** Options every ssh invocation carries. */
function baseSshArgs(): string[] {
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', ...buildKnownHostsArgs()]
}

/**
 * How long the master connection outlives the last call that used it. The master is closed explicitly when the
 * command ends, so this only matters when the command cannot get that far (the process is killed): then the
 * master and its socket go away this long after the last call. It must bridge the longest gap between two calls
 * of one command: a proof loop waits one second between attempts, and a route check can spend up to a 10 second
 * request timeout before the next call. 30 seconds covers both with margin and is short enough to leave nothing
 * behind that matters.
 */
export const CONTROL_PERSIST = '30s'

/**
 * A master whose peer stops answering is dropped after this many probes, this many seconds apart: a call over a dead
 * connection ends in about 45 seconds instead of waiting on TCP.
 */
export const SERVER_ALIVE_INTERVAL = 15
export const SERVER_ALIVE_COUNT_MAX = 3

/** The longest one remote call of a session may take before its caller's abort signal kills it. */
export const REMOTE_DEADLINE_MS = 120_000

/** The options that make a call share (or become) the master connection at `controlPath`. */
function controlArgs(controlPath: string): string[] {
  return [
    '-o',
    'ControlMaster=auto',
    '-o',
    `ControlPath=${controlPath}`,
    '-o',
    `ControlPersist=${CONTROL_PERSIST}`,
    '-o',
    `ServerAliveInterval=${SERVER_ALIVE_INTERVAL}`,
    '-o',
    `ServerAliveCountMax=${SERVER_ALIVE_COUNT_MAX}`,
  ]
}

export interface SshArgv {
  argv: string[]
  /** Removes the temporary identity file, if one was written. */
  cleanup: () => void
  /** The child environment, when it is not the default one: a certificate connection never carries the agent. */
  env?: Record<string, string> | undefined
}

/**
 * `ssh ... root@host '<remote command>'`. The host is validated here, once, for every caller. With a
 * `controlPath` the call is multiplexed over that socket; without one it is a plain connection.
 */
export function buildRemoteArgv(
  host: string,
  remoteCommand: string,
  controlPath?: string,
  access?: SshAccess,
): SshArgv {
  validateTracesHost(host)
  // With a certificate the identity is the access's key and certificate, the user is its user, and the agent is out.
  const identity =
    access === undefined
      ? buildIdentityArgs(process.env.TRACES_SSH_KEY)
      : {
          // A call in a session names the session's own socket; a lone call passes no-multiplex.
          args: controlPath === undefined ? access.args : access.identityArgs,
          cleanup: () => undefined,
        }
  return {
    argv: [
      'ssh',
      ...baseSshArgs(),
      ...(controlPath === undefined ? [] : controlArgs(controlPath)),
      ...identity.args,
      `${access?.user ?? REMOTE_USER}@${host}`,
      remoteCommand,
    ],
    cleanup: identity.cleanup,
    ...(access === undefined ? {} : {env: access.env}),
  }
}

/**
 * `ssh -O exit` on the socket: asks the master to leave. It makes no connection, so it needs neither the identity
 * nor the host keys; the host only names the master to ssh. A missing master is an error the caller tolerates.
 */
export function buildCloseArgv(host: string, controlPath: string): string[] {
  validateTracesHost(host)
  return ['ssh', '-o', 'BatchMode=yes', '-o', `ControlPath=${controlPath}`, '-O', 'exit', `${REMOTE_USER}@${host}`]
}

export interface TunnelPorts {
  langfuse: number
  grafana: number
}

/** The mark `traces open --background` puts on its ssh, which is how `traces close` recognises it. */
export function backgroundTunnelTag(ports: TunnelPorts): string {
  return `infra-traces-tunnel-${ports.langfuse}-${ports.grafana}`
}

/** Whether a process's command line, as the words `ps` prints, is an ssh that carries the mark for these ports. */
export function isBackgroundTunnelCommand(words: readonly string[], ports: TunnelPorts): boolean {
  const [command = '', ...args] = words
  const tag = `Tag=${backgroundTunnelTag(ports)}`
  return basename(command) === 'ssh' && args.some((arg, at) => arg === tag && args[at - 1] === '-o')
}

/** The last word of a tunnel's command line: where it goes. */
export function tunnelDestination(host: string): string {
  return `${REMOTE_USER}@${host}`
}

/**
 * `ssh -N -L ...` forwarding exactly the two given loopback ports to the same loopback ports on the host.
 * No command runs on the host. Nothing is forwarded unless it is listed here.
 *
 * `background` adds `-f`, so ssh returns once it has authenticated and bound both ports and then runs in its own
 * session, and the tag. There is no control socket: once it runs, ssh takes no instructions from other processes.
 */
export function buildTunnelArgv(host: string, ports: TunnelPorts, access?: SshAccess, background = false): SshArgv {
  validateTracesHost(host)
  const identity =
    access === undefined ? buildIdentityArgs(process.env.TRACES_SSH_KEY) : {args: access.args, cleanup: () => undefined}
  const forward = (port: number): string => `127.0.0.1:${port}:127.0.0.1:${port}`
  return {
    argv: [
      'ssh',
      ...(background ? ['-f', '-o', `Tag=${backgroundTunnelTag(ports)}`] : []),
      // A certificate connection's arguments already refuse a shared connection; a static one says so here, because
      // the operator's ssh config may ask for one.
      ...(background && access === undefined ? NO_MULTIPLEX_ARGS : []),
      '-N',
      ...baseSshArgs(),
      '-o',
      'ExitOnForwardFailure=yes',
      // Nobody watches a background tunnel: a connection that stops answering (sleep, a network change) must end.
      '-o',
      `ServerAliveInterval=${background ? SERVER_ALIVE_INTERVAL : 30}`,
      ...(background ? ['-o', `ServerAliveCountMax=${SERVER_ALIVE_COUNT_MAX}`] : []),
      '-L',
      forward(ports.langfuse),
      '-L',
      forward(ports.grafana),
      ...identity.args,
      `${access?.user ?? REMOTE_USER}@${host}`,
    ],
    cleanup: identity.cleanup,
    ...(access === undefined ? {} : {env: access.env}),
  }
}

// ─── Certificate access ───────────────────────────────────────────────────────────────────────

/** Which tier a call runs in, and what its Touch ID prompt says. The tier is `operator` unless a command says otherwise. */
export interface RemoteAccessOptions {
  /** The infra command, without `infra`. Names the prompt. Default `traces`. */
  command?: string | undefined
  tier?: Tier | undefined
  /** What it acts on. Never a secret. */
  target?: string | undefined
  /** The store client and certificate settings; tests inject their own. */
  access?: SshAccessDeps | undefined
}

export type AccessResolution = {ok: true; access: SshAccess | undefined} | {ok: false; message: string}

/**
 * The certificate access for one connection, or `undefined` for the static path: the traces flag is off, or this is
 * GitHub Actions. `directory` is where the key and certificate go; a session passes its own, so the key sits beside the
 * control socket and goes with it.
 */
async function resolveAccess(options: RemoteAccessOptions, directory?: string): Promise<AccessResolution> {
  if (!certHostEnabled('traces', options.access?.flags ?? CERT_HOSTS)) return {ok: true, access: undefined}
  // The host pins come first: with none, nothing is signed and no key is made.
  try {
    buildKnownHostsArgs()
  } catch (error) {
    return {ok: false, message: error instanceof Error ? error.message : String(error)}
  }
  const opened = await openSshAccess(
    {
      app: 'traces',
      tier: options.tier ?? 'operator',
      command: options.command ?? 'traces',
      ...(options.target === undefined ? {} : {target: options.target}),
    },
    {...options.access, ...(directory === undefined ? {} : {directory})},
  )
  if (!opened.ok) return {ok: false, message: opened.message}
  if (opened.access.mode === 'static') {
    opened.access.cleanup()
    return {ok: true, access: undefined}
  }
  return {ok: true, access: opened.access}
}

/** `buildRemoteArgv` for a command that runs attached to the terminal (`traces logs`): the certificate is resolved first. */
export async function prepareRemoteArgv(
  host: string,
  remoteCommand: string,
  options: RemoteAccessOptions = {},
): Promise<{ok: true; argv: SshArgv} | {ok: false; message: string}> {
  validateTracesHost(host)
  const resolved = await resolveAccess(options)
  if (!resolved.ok) return resolved
  const built = buildRemoteArgv(host, remoteCommand, undefined, resolved.access)
  return {ok: true, argv: withAccessCleanup(built, resolved.access)}
}

/** `buildTunnelArgv` for `traces open`. */
export async function prepareTunnelArgv(
  host: string,
  ports: TunnelPorts,
  options: RemoteAccessOptions & {background?: boolean} = {},
): Promise<{ok: true; argv: SshArgv} | {ok: false; message: string}> {
  validateTracesHost(host)
  const resolved = await resolveAccess(options)
  if (!resolved.ok) return resolved
  const built = buildTunnelArgv(host, ports, resolved.access, options.background)
  return {ok: true, argv: withAccessCleanup(built, resolved.access)}
}

function withAccessCleanup(built: SshArgv, access: SshAccess | undefined): SshArgv {
  if (access === undefined) return built
  return {
    ...built,
    cleanup: () => {
      built.cleanup()
      access.cleanup()
    },
  }
}

// ─── Running a remote command ─────────────────────────────────────────────────

export interface RemoteResult {
  exitCode: number
  stdout: string
  stderr: string
}

// ─── One connection per command ─────────────────────────────────────────────────────────────────

/** Short and under `/tmp`: a unix socket path is limited to about 104 bytes on macOS, and `os.tmpdir()` is long there. */
const CONTROL_ROOT = '/tmp'

/** The calls of one command share this: the socket they multiplex over, and the order that makes it exist. */
export interface RemoteSession {
  /** The master's socket, in a directory only this process can enter. */
  readonly controlPath: string
  /**
   * Run one call's work through the session. Until a call has connected, calls run one at a time, because the one
   * that connects becomes the master; the calls started beside it wait their turn. Once one has connected
   * (`connected(value)`, true by default), the waiting calls run together over its socket. Without this, calls
   * started at the same moment (`Promise.all`) would all find no master and each open a connection. A call that
   * throws, or whose value is not `connected`, has not connected: the next one tries, so a master that could not be
   * opened is not retried by every queued call at once.
   */
  run: <T>(host: string, call: () => Promise<T>, connected?: (value: T) => boolean) => Promise<T>
  /** Whether any call has been started, so a master may exist. */
  readonly used: () => boolean
  /** The host the calls went to, once there has been one. */
  readonly host: () => string | undefined
  /** Resolves once every call started through `run` has settled, whether it returned or threw. Never rejects. */
  readonly settled: () => Promise<void>
  /**
   * The session's certificate access, opened on the first call that needs it and shared by the rest, so a session
   * signs once and asks Touch ID once. `undefined` access is the static path. Opens nothing for a session that makes
   * no call. The key and certificate live in the session's directory, beside the control socket.
   */
  readonly access: () => Promise<AccessResolution>
  /** Removes the session's key and certificate. The directory itself is removed by `withRemoteSession`. */
  readonly releaseAccess: () => void
}

function createRemoteSession(controlPath: string, options: RemoteAccessOptions): RemoteSession {
  let started = false
  let resolved: Promise<AccessResolution> | undefined
  let sessionHost: string | undefined
  let masterUp = false
  // Whether a call is trying to become the master, and the calls waiting for it to finish.
  let probing = false
  let waiting: (() => void)[] = []
  const inFlight = new Set<Promise<void>>()

  /** Resolves when this call may go: as the one trying to connect (true), or freely over a master (false). */
  const takeTurn = async (): Promise<boolean> => {
    for (;;) {
      if (masterUp) return false
      if (!probing) {
        probing = true
        return true
      }
      await new Promise<void>(resolve => waiting.push(resolve))
    }
  }

  const runCall = async <T>(call: () => Promise<T>, connected: (value: T) => boolean): Promise<T> => {
    if (!(await takeTurn())) return call()
    try {
      const value = await call()
      if (connected(value)) masterUp = true
      return value
    } finally {
      probing = false
      const wake = waiting
      waiting = []
      for (const resolve of wake) resolve()
    }
  }

  return {
    controlPath,
    access: () => {
      resolved ??= resolveAccess(options, dirname(controlPath))
      return resolved
    },
    releaseAccess: () => {
      resolved?.then(
        result => {
          if (result.ok) result.access?.cleanup()
        },
        () => undefined,
      )
    },
    used: () => started,
    host: () => sessionHost,
    settled: async () => {
      while (inFlight.size > 0) await Promise.all([...inFlight])
    },
    run: (host, call, connected = () => true) => {
      if (sessionHost !== undefined && sessionHost !== host) {
        return Promise.reject(new Error('A remote session serves one host: a command made calls to two.'))
      }
      sessionHost = host
      started = true
      const result = runCall(call, connected)
      // Settled (returned or threw) and gone from the set: `settled()` waiting on this resolves after that.
      const done: Promise<void> = result
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          inFlight.delete(done)
        })
      inFlight.add(done)
      return result
    },
  }
}

/** The part of a command's dependencies that decides how ssh is reached. */
export interface RemoteDeps extends RemoteAccessOptions {
  spawn?: SpawnFn | undefined
  session?: RemoteSession | undefined
}

/**
 * Run `body` with one multiplexed ssh connection for every call it makes through the session. The master is
 * closed (`ssh -O exit`) and its directory removed when `body` ends, by returning or by throwing. Nothing in
 * `body` may end the process: `process.exit` skips this clean-up, so a caller exits after this returns.
 */
export async function withRemoteSession<T>(
  spawn: SpawnFn | undefined,
  body: (session: RemoteSession) => Promise<T>,
  access: RemoteAccessOptions = {},
): Promise<T> {
  const directory = mkdtempSync(join(CONTROL_ROOT, 'tr-'))
  const session = createRemoteSession(join(directory, 'cm'), access)
  try {
    return await body(session)
  } finally {
    try {
      // A body that failed early (a `Promise.all` that rejected) can leave calls running or queued. They use the
      // master and the directory, so neither goes until every one of them has settled.
      await session.settled()
      await closeMaster(session, spawn ?? defaultSpawn)
    } finally {
      session.releaseAccess()
      rmSync(directory, {recursive: true, force: true})
    }
  }
}

/** Ask the master to exit. Only when a call went out, and a master that is already gone is not an error. */
async function closeMaster(session: RemoteSession, spawn: SpawnFn): Promise<void> {
  const host = session.host()
  if (!session.used() || host === undefined) return
  try {
    const child = spawn(buildCloseArgv(host, session.controlPath), {
      env: childEnv(),
      stdout: 'pipe',
      stderr: 'pipe',
      signal: AbortSignal.timeout(5000),
    })
    await Promise.all([
      child.stdout === null ? Promise.resolve('') : new Response(child.stdout).text(),
      child.stderr === null ? Promise.resolve('') : new Response(child.stderr).text(),
      child.exited,
    ])
  } catch {
    // The master also exits by itself, ControlPersist after the last call.
  }
}

/** What ssh itself exits with when it could not connect or lost the connection, so no master came of the call. */
const SSH_FAILURE = 255

export interface RunRemoteOptions extends RemoteDeps {
  signal?: AbortSignal | undefined
  /** Contents handed to the remote command on stdin. */
  stdin?: string | undefined
}

/**
 * Run one fixed remote command. Standard error comes back with the host name removed, so an error shown to
 * an MCP consumer or a log cannot carry a misdirected secret. With a `session` the call multiplexes over the
 * session's connection.
 */
export async function runRemote(
  host: string,
  remoteCommand: string,
  options: RunRemoteOptions = {},
): Promise<RemoteResult> {
  const {session} = options
  const execute = async (): Promise<RemoteResult> => {
    // Validate before opening access: a bad host must not leave a signed key and certificate behind.
    validateTracesHost(host)
    // A session shares one access across its calls. A call with no session opens its own and removes it after.
    const resolved = session === undefined ? await resolveAccess(options) : await session.access()
    if (!resolved.ok) {
      // Nothing was sent. Exit 255 is what ssh itself gives for a connection that could not be made.
      return {exitCode: SSH_FAILURE, stdout: '', stderr: resolved.message}
    }
    const {access} = resolved
    const {argv, cleanup, env} = buildRemoteArgv(host, remoteCommand, session?.controlPath, access)
    const spawn = options.spawn ?? defaultSpawn
    try {
      const child = spawn(argv, {
        env: env ?? childEnv(),
        stdout: 'pipe',
        stderr: 'pipe',
        ...(options.stdin === undefined ? {} : {stdin: new TextEncoder().encode(options.stdin)}),
        ...(options.signal === undefined ? {} : {signal: options.signal}),
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout === null ? Promise.resolve('') : new Response(child.stdout).text(),
        child.stderr === null ? Promise.resolve('') : new Response(child.stderr).text(),
        child.exited,
      ])
      return {exitCode, stdout, stderr: redactHost(stderr.trim(), host)}
    } finally {
      cleanup()
      if (session === undefined) access?.cleanup()
    }
  }
  return session === undefined ? execute() : session.run(host, execute, result => result.exitCode !== SSH_FAILURE)
}

/**
 * Run a command attached to this terminal, for `traces logs` and the tunnel. Each is one long-lived connection
 * of its own, so it stays on a plain connection: a tunnel through a shared master would die with the master.
 */
export async function runAttached(argv: SshArgv, spawn: SpawnFn = defaultSpawn): Promise<number> {
  try {
    const child = spawn(argv.argv, {env: argv.env ?? childEnv(), stdout: 'inherit', stderr: 'inherit'})
    return await child.exited
  } finally {
    argv.cleanup()
  }
}

/** True when a probe's output has a line that is exactly the sentinel, and the command exited 0. */
export function hasSentinel(result: RemoteResult, sentinel: string): boolean {
  return result.exitCode === 0 && result.stdout.split('\n').some(line => line.trim() === sentinel)
}

// ─── Fixed remote commands ────────────────────────────────────────────────────

const COMPOSE = `docker compose --project-directory ${TRACES_APP_DIR}`

export const DETAIL_SENTINEL = 'TRACES_DETAIL_END'

// The host's deploy and ingest-state files. Repeated from `apps/traces/src/host.ts` (`packages/` never imports
// `apps/`); a test pins each value to that file.

/** Written by a deploy before its first change and removed as its last step. A failed deploy leaves it. */
export const TRACES_DEPLOY_MARKER = `${TRACES_APP_DIR}/.deploy-in-progress`

/** Restarts a failed deploy left undone. */
export const TRACES_PENDING_RESTARTS = `${TRACES_APP_DIR}/.pending-restarts`

/** `flock` file taken by every script that reads-then-writes the ingest state and recreates Caddy. */
export const TRACES_INGEST_LOCK = `${TRACES_APP_DIR}/.ingest.lock`

/** Printed, with exit 1 and nothing changed, when the ingest lock was not free within 30 seconds. */
export const LOCK_BUSY_SENTINEL = 'TRACES_INGEST_LOCK_BUSY'

/** Printed (exit 0) by the open script when a deploy is running or did not finish. Nothing was changed. */
export const OPEN_REFUSED_SENTINEL = 'TRACES_INGEST_OPEN_REFUSED'

export const DEPLOY_FINISHED_SENTINEL = 'TRACES_DEPLOY=finished'
export const DEPLOY_UNFINISHED_SENTINEL = 'TRACES_DEPLOY=unfinished'

const DEPLOY_UNFINISHED_TEST = `[ -e ${TRACES_DEPLOY_MARKER} ] || [ -e ${TRACES_PENDING_RESTARTS} ]`

/**
 * The ingest lock, taken before anything is read or written and held until the script exits. Descriptor 9 holds
 * the lock file open and `flock -w 30` takes the lock on it, so the lock is released by the shell ending, however
 * it ends. A lock not free in 30 seconds prints the busy sentinel, exits 1 and has changed nothing. The only
 * thing ever redirected to is the lock file: a regular file under the app directory.
 */
const LOCK_INGEST = [
  `l=${TRACES_INGEST_LOCK}`,
  'exec 9>>"$l"',
  `flock -w 30 9 || { echo ${LOCK_BUSY_SENTINEL}; exit 1; }`,
]

export const REMOTE_COMMANDS = {
  composePs: `${COMPOSE} ps --all --format json`,
  /** The reporter's loopback listener, reached by exec because nothing publishes it. */
  reporterDetail: `${COMPOSE} exec -T health-reporter wget -q -O - http://127.0.0.1:8081/detail && echo && echo ${DETAIL_SENTINEL}`,
  logs: (service: string, tail: number): string => `${COMPOSE} logs --no-color --tail=${tail} ${service}`,
  /** The ingest state as the host's `.env` says it. Prints `TRACES_INGEST_STATE=<state>` or fails. */
  readIngestState: `test -f ${TRACES_APP_DIR}/.env && s=$(sed -n 's/^TRACES_INGEST_STATE=//p' ${TRACES_APP_DIR}/.env | tail -n 1) && echo "TRACES_INGEST_STATE=\${s:-off}"`,
  /**
   * Whether a deploy is running or did not finish: the marker or the pending-restarts file exists. Prints
   * `TRACES_DEPLOY=unfinished` or `TRACES_DEPLOY=finished`. Reads only; takes no lock.
   */
  readDeployState: `if ${DEPLOY_UNFINISHED_TEST}; then echo ${DEPLOY_UNFINISHED_SENTINEL}; else echo ${DEPLOY_FINISHED_SENTINEL}; fi`,
  /**
   * Replace the TRACES_INGEST_STATE line of `.env` with the line on stdin, atomically, and recreate only
   * the Caddy container, which reads the state when it starts. Prints the sentinel only after both steps.
   *
   * It runs under `flock -w 30` on the ingest lock, so no other transition (a deploy's hold, another command)
   * interleaves. Only opening is restricted: inside that same locked script, opening prints
   * `TRACES_INGEST_OPEN_REFUSED` and changes nothing when the deploy marker or the pending-restarts file
   * exists, so there is no gap between the check and the write. Holding is never refused.
   */
  writeIngestState: (state: IngestState): string =>
    [
      'set -e',
      `cd ${TRACES_APP_DIR}`,
      ...LOCK_INGEST,
      ...(state === 'open' ? [`if ${DEPLOY_UNFINISHED_TEST}; then echo ${OPEN_REFUSED_SENTINEL}; exit 0; fi`] : []),
      'test -f .env',
      't=$(mktemp ./.env.XXXXXX)',
      `{ grep -v '^TRACES_INGEST_STATE=' .env || true; cat; } > "$t"`,
      'chmod 600 "$t"',
      'mv "$t" .env',
      `${COMPOSE} up -d --force-recreate --no-deps caddy`,
      `echo TRACES_INGEST_STATE_SET=${state}`,
    ].join('; '),
} as const

export type IngestState = 'off' | 'held' | 'open'

export function ingestStateSentinel(state: IngestState): string {
  return `TRACES_INGEST_STATE_SET=${state}`
}
