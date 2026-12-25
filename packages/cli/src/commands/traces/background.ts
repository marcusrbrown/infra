// ─── `traces open --background` ───────────────────────────────────────────────
//
// The tunnel is one `ssh -f` process that this command does not stay around to watch, and it has no control socket:
// nothing can ask it to run a command or add a forward. A later run, or `traces close`, finds it in the process list,
// at the moment it needs it: a process of this user, named ssh, carrying the tunnel's tag, that listens on both ports. Only one
// process can listen on them, so at most one matches, and nothing else is ever signalled. There is no pid file.

import type {SshAccessDeps} from '../../lib/ssh-identity'
import type {SpawnFn, TunnelPorts} from './remote'

import {connect} from 'node:net'

import {redactHost} from '../../lib/redact'
import {TUNNEL_PORTS, tunnelUrls, validateTracesHost} from './host'
import {childEnv, defaultSpawn, isBackgroundTunnelCommand, prepareTunnelArgv, tunnelDestination} from './remote'

declare const process: {
  pid: number
  getuid?: () => number
  kill: (pid: number, signal: string | number) => void
  on: (signal: string, listener: () => void) => void
  off: (signal: string, listener: () => void) => void
}

export interface BackgroundDeps {
  spawn?: SpawnFn | undefined
  print?: ((line: string) => void) | undefined
  printErr?: ((line: string) => void) | undefined
  access?: SshAccessDeps | undefined
  /** The local and host ports. Tests only: Langfuse's and Grafana's configured URLs fix the real ones. */
  ports?: TunnelPorts | undefined
  /** How long both ports have to answer once ssh is up. */
  readyTimeoutMs?: number | undefined
  /** Where `ps` and `lsof` are. Tests only. */
  tools?: Tools | undefined
}

export interface BackgroundResult {
  exitCode: number
}

const CLOSE_HINT = 'Close it with `infra traces close`.'
/** Signing in has happened by now: this bounds only ssh's own connect and authentication. */
const SSH_START_TIMEOUT_MS = 60_000
const READY_TIMEOUT_MS = 20_000
export const END_TIMEOUT_MS = 5000
const INTERRUPTS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const
/** Where `ps` and `lsof` are on macOS and Linux, whatever the caller's PATH says. */
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

export interface Tools {
  ps: string
  lsof: string
}

/** Both are needed to find the tunnel again, so a start without them is refused before it leaves a process. */
export function findTools(): Tools | undefined {
  const ps = Bun.which('ps', {PATH: SYSTEM_PATH})
  const lsof = Bun.which('lsof', {PATH: SYSTEM_PATH})
  return ps === null || lsof === null ? undefined : {ps, lsof}
}

export const NO_TOOLS = `\`ps\` and \`lsof\` are needed to find the background tunnel, and one is not in ${SYSTEM_PATH}.`

export interface Tagged {
  /** The tunnel: the tagged ssh that listens on both ports. */
  pid?: number | undefined
  /** Where the tunnel goes, as its command line says. */
  destination?: string | undefined
  /** Tagged ssh processes that do not. They are never signalled. */
  others: number[]
}

/** Runs `ps` or `lsof` and returns what it printed. */
function inspect(argv: string[]): {exitCode: number; stdout: string; stderr: string} {
  const result = Bun.spawnSync(argv, {env: {}, stdout: 'pipe', stderr: 'pipe', timeout: 10_000})
  return {exitCode: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString().trim()}
}

/** This user's ssh processes that carry the tag, split by whether they listen on both ports. */
export function findTunnel(tools: Tools, ports: TunnelPorts): Tagged {
  const listing = inspect([tools.ps, '-ww', '-U', String(process.getuid?.()), '-o', 'pid=,args='])
  if (listing.exitCode !== 0) throw new Error(`Could not list processes: ${listing.stderr}`)
  const tagged = listing.stdout.split('\n').flatMap(line => {
    const [pid, ...words] = line.trim().split(/\s+/)
    return isBackgroundTunnelCommand(words, ports) ? [{pid: Number(pid), destination: words.at(-1)}] : []
  })

  const found: Tagged = {others: []}
  for (const {pid, destination} of tagged) {
    const listeners = inspect([tools.lsof, '-w', '-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'])
    // lsof exits 1 and says nothing when the process listens on nothing, or has gone. Anything else, a timeout
    // included, is no answer, and must not read as "holds no ports".
    if (listeners.exitCode !== 0 && !(listeners.exitCode === 1 && listeners.stderr === '')) {
      const why = listeners.stderr || `lsof did not finish (exit ${listeners.exitCode})`
      throw new Error(`Could not read the ports of pid ${pid}: ${why}`)
    }
    const names = new Set(listeners.stdout.split('\n'))
    if ([ports.langfuse, ports.grafana].every(port => names.has(`n127.0.0.1:${port}`))) {
      Object.assign(found, {pid, destination})
    } else found.others.push(pid)
  }
  return found
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Ends the tunnel just found and waits for it to be gone, which frees the ports. */
export async function endTunnel(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
  const deadline = Date.now() + END_TIMEOUT_MS
  while (isRunning(pid)) {
    if (Date.now() > deadline) return false
    await Bun.sleep(50)
  }
  return true
}

/**
 * Whether a loopback port accepts a connection. With `request`, whether it also answers it in HTTP: ssh accepts on a
 * forwarded port whether or not the far side can be reached.
 */
async function reaches(
  port: number,
  host: string,
  timeoutMs: number,
  request?: string,
  interrupted?: AbortSignal,
): Promise<boolean> {
  const {promise, resolve} = Promise.withResolvers<boolean>()
  const socket = connect({host, port})
  let reply = ''
  const giveUp = (): void => resolve(false)
  const timer = setTimeout(giveUp, timeoutMs)
  interrupted?.addEventListener('abort', giveUp, {once: true})
  socket.once('connect', () => (request === undefined ? resolve(true) : socket.write(request)))
  socket.on('data', chunk => {
    reply += String(chunk)
    if (reply.length >= 5) resolve(reply.startsWith('HTTP/'))
  })
  socket.once('error', giveUp)
  socket.once('close', giveUp)
  try {
    return await promise
  } finally {
    clearTimeout(timer)
    interrupted?.removeEventListener('abort', giveUp)
    socket.destroy()
  }
}

/** Whether anything listens on the port, on either loopback address `localhost` can mean. */
async function portInUse(port: number): Promise<boolean> {
  return (await Promise.all(['127.0.0.1', '::1'].map(async host => reaches(port, host, 1000)))).includes(true)
}

const HTTP_REQUEST = 'HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'

async function forwards(port: number, deadline: number, interrupted: AbortSignal): Promise<boolean> {
  while (!interrupted.aborted && Date.now() < deadline) {
    const timeout = Math.min(deadline - Date.now(), 5000)
    if (await reaches(port, '127.0.0.1', timeout, HTTP_REQUEST, interrupted)) return true
    await Bun.sleep(200)
  }
  return false
}

/**
 * Open the tunnel and return once both ports answer through it. A start that fails, or that is interrupted, leaves
 * no ssh running.
 */
export async function openTracesTunnelInBackground(host: string, deps: BackgroundDeps = {}): Promise<BackgroundResult> {
  validateTracesHost(host)
  const print = deps.print ?? (line => console.log(line))
  const printErr = deps.printErr ?? (line => console.error(line))
  const ports = deps.ports ?? TUNNEL_PORTS
  const urls = tunnelUrls(ports)
  const fail = (message: string): BackgroundResult => {
    printErr(message)
    return {exitCode: 1}
  }
  const printUrls = (): void => {
    print(`Langfuse: ${urls.langfuse}`)
    print(`Grafana:  ${urls.grafana}`)
  }
  const alreadyOpen = ({destination}: Tagged): BackgroundResult => {
    // A tunnel to another host is not this one: its URLs would sign the operator in to the wrong stack.
    if (destination !== tunnelDestination(host)) {
      return fail(
        'A background tunnel to another host is open, so nothing was changed. Run `infra traces close` first.',
      )
    }
    print('The background tunnel is already open.')
    printUrls()
    print(CLOSE_HINT)
    return {exitCode: 0}
  }

  // Everything that can be refused without signing in is refused first.
  const tools = deps.tools ?? findTools()
  if (tools === undefined) return fail(NO_TOOLS)
  const running = findTunnel(tools, ports)
  if (running.pid !== undefined) return alreadyOpen(running)
  for (const port of [ports.langfuse, ports.grafana]) {
    if (await portInUse(port)) {
      return fail(
        `Port ${port} on this machine is already in use, so nothing was started. It may be an \`infra traces open\` in another terminal; \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` shows what holds it.`,
      )
    }
  }

  const prepared = await prepareTunnelArgv(host, ports, {
    command: 'traces open',
    access: deps.access,
    background: true,
  })
  if (!prepared.ok) return fail(prepared.message)

  // From here until the start is decided, an interrupt must also take the ssh that has already left this process.
  const interrupt = new AbortController()
  let interruptedBy: (typeof INTERRUPTS)[number] | undefined
  const listeners = INTERRUPTS.map(signal => {
    const listener = (): void => {
      interruptedBy ??= signal
      interrupt.abort()
    }
    process.on(signal, listener)
    return {signal, listener}
  })
  try {
    let started: {exitCode: number; stderr: string}
    const stuck = new AbortController()
    const timer = setTimeout(() => stuck.abort(), SSH_START_TIMEOUT_MS)
    try {
      const {argv, env = childEnv()} = prepared.argv
      const signal = AbortSignal.any([interrupt.signal, stuck.signal])
      const child = (deps.spawn ?? defaultSpawn)(argv, {env, stdout: 'pipe', stderr: 'pipe', signal})
      const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
      started = {exitCode, stderr: stderr.trim()}
    } finally {
      clearTimeout(timer)
      // ssh has authenticated or given up: either way the key and certificate have done their work.
      prepared.argv.cleanup()
    }
    let tunnel: Tagged
    try {
      tunnel = findTunnel(tools, ports)
    } catch (error) {
      if (started.exitCode !== 0) throw error
      const why = error instanceof Error ? error.message : String(error)
      return fail(`${why}. The tunnel may still be running: close it with \`infra traces close\`.`)
    }
    // Only an ssh that went to the background is ours to close: otherwise a tunnel found here is another run's.
    const ours = started.exitCode === 0 ? tunnel.pid : undefined
    if (interrupt.signal.aborted) {
      if (ours !== undefined) await endTunnel(ours)
      return {exitCode: 1}
    }
    if (started.exitCode !== 0) {
      // Another run may have opened it while this one was signing in; its ports are why this one failed.
      if (tunnel.pid !== undefined) return alreadyOpen(tunnel)
      const reason = redactHost(started.stderr, host) || 'ssh gave no reason'
      return fail(`The tunnel did not start (ssh exit ${started.exitCode}): ${reason}`)
    }
    if (ours === undefined) {
      return fail(
        `ssh started, but no tunnel holds both ports: the connection may have dropped at once. \`lsof -nP -iTCP:${ports.langfuse} -sTCP:LISTEN\` shows whether anything is left.`,
      )
    }

    const deadline = Date.now() + (deps.readyTimeoutMs ?? READY_TIMEOUT_MS)
    const answered = await Promise.all(
      [ports.langfuse, ports.grafana].map(port => forwards(port, deadline, interrupt.signal)),
    )
    if (answered.includes(false)) {
      const closed = await endTunnel(ours)
      if (interrupt.signal.aborted) return {exitCode: 1}
      const [port, name] = answered[0] === false ? [ports.langfuse, 'Langfuse'] : [ports.grafana, 'Grafana']
      const outcome = closed
        ? 'so the tunnel was closed. Check `infra traces status`. `infra traces open` without --background opens it without this check.'
        : 'but closing the tunnel was not confirmed: it may still be running. Run `infra traces close`, then check `infra traces status`.'
      return fail(`ssh connected, but nothing answered through port ${port} (${name}), ${outcome}`)
    }

    printUrls()
    print(
      'Tunnel open in the background. It stays open after this terminal closes, until you close it or the connection drops (sleep, a network change).',
    )
    print(CLOSE_HINT)
    return {exitCode: 0}
  } finally {
    for (const {signal, listener} of listeners) process.off(signal, listener)
    // End the way the signal would have ended this process.
    if (interruptedBy !== undefined) process.kill(process.pid, interruptedBy)
  }
}
