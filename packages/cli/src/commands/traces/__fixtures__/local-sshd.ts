import type {BackgroundDeps} from '../background'
import type {SpawnFn} from '../remote'

import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {connect, createServer} from 'node:net'
import {userInfo} from 'node:os'
import {join} from 'node:path'

import {certFixture} from '../../../lib/__fixtures__/cert-access'

/**
 * A real OpenSSH server on loopback that trusts a test CA, so the background tunnel is exercised with the real `ssh`,
 * a real key pair and a real certificate. The only changes made to the argv the code builds are the ones a test host
 * needs: the port, the login user, the known_hosts file, and where each forward lands on the "remote" side (which is
 * this machine, so it cannot be the same port as the local one).
 */

export const SSHD_PATH = Bun.which('sshd', {PATH: '/usr/sbin:/usr/local/sbin:/usr/bin:/sbin'})

const USER = userInfo().username

export interface LocalSshd {
  directory: string
  port: number
  knownHosts: string
  /** The CA the server trusts. */
  ca: string
  /** A CA it does not. */
  otherCa: string
  pid: number
  stop: () => Promise<void>
}

export function run(cmd: string[]): {exitCode: number; stdout: string; stderr: string} {
  const result = Bun.spawnSync(cmd, {stdout: 'pipe', stderr: 'pipe'})
  return {exitCode: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString()}
}

function keygen(path: string): void {
  const result = run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', path])
  if (result.exitCode !== 0) throw new Error(`ssh-keygen: ${result.stderr}`)
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

export async function accepts(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({host, port})
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

export async function waitFor(condition: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(50)
  }
}

export async function startLocalSshd(): Promise<LocalSshd> {
  if (SSHD_PATH === null) throw new Error('sshd is not installed')
  const directory = mkdtempSync('/tmp/bgs-')
  const hostKey = join(directory, 'host_key')
  const ca = join(directory, 'ca')
  const otherCa = join(directory, 'other_ca')
  for (const path of [hostKey, ca, otherCa]) keygen(path)
  const port = await freePort()
  const config = join(directory, 'sshd_config')
  writeFileSync(
    config,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `TrustedUserCAKeys ${ca}.pub`,
      'AuthorizedKeysFile none',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      'StrictModes no',
      `PidFile ${join(directory, 'sshd.pid')}`,
      '',
    ].join('\n'),
  )
  const child = Bun.spawn([SSHD_PATH, '-D', '-e', '-f', config], {stdout: 'ignore', stderr: 'ignore'})
  await waitFor(async () => accepts(port), 'sshd')
  const knownHosts = join(directory, 'known_hosts')
  writeFileSync(knownHosts, `[127.0.0.1]:${port} ${readFileSync(`${hostKey}.pub`, 'utf8')}`)
  return {
    directory,
    port,
    knownHosts,
    ca,
    otherCa,
    pid: child.pid,
    stop: async () => {
      child.kill()
      await child.exited
      rmSync(directory, {recursive: true, force: true})
    },
  }
}

export interface TunnelWorld {
  sshdPort: number
  knownHosts: string
  ca: string
  /** The local ports the tunnel binds. */
  ports: {langfuse: number; grafana: number}
  /** Where each forward lands on the far side. */
  services: {langfuse: number; grafana: number}
  /** Make the store refuse to release the session, as a cancelled Touch ID does. */
  refuseSignIn?: boolean
  readyTimeoutMs?: number
  /** An ssh config that ssh reads as the operator's own, in place of none. */
  userConfig?: string
}

export function redirectingSpawn(world: TunnelWorld): SpawnFn {
  const targets = new Map([
    [world.ports.langfuse, world.services.langfuse],
    [world.ports.grafana, world.services.grafana],
  ])
  return (argv, options) => {
    let command = argv
    if (argv[0] === 'ssh' && !argv.includes('-O')) {
      const rewritten = argv.slice(1).map((arg, index) => {
        if (argv[index] !== '-L') return arg
        const local = Number(arg.split(':')[1])
        return `127.0.0.1:${local}:127.0.0.1:${targets.get(local)}`
      })
      if (world.userConfig !== undefined) rewritten[rewritten.indexOf('-F') + 1] = world.userConfig
      command = [
        'ssh',
        '-o',
        `Port=${world.sshdPort}`,
        '-o',
        `User=${USER}`,
        '-o',
        `UserKnownHostsFile=${world.knownHosts}`,
        ...rewritten,
      ]
    }
    const {stdin, ...rest} = options
    return Bun.spawn(command, {...rest, ...(stdin === undefined ? {} : {stdin})}) as ReturnType<SpawnFn>
  }
}

/** The command's dependencies for a world: a real key and certificate, signed by the world's CA. */
export function worldDeps(world: TunnelWorld) {
  const fixture = certFixture('traces')
  fixture.store.set('POST ssh/sign/operator', call => {
    const publicKey = join(fixture.base, 'sign.pub')
    writeFileSync(publicKey, `${(call.body as {public_key: string}).public_key}\n`)
    const signed = run(['ssh-keygen', '-q', '-s', world.ca, '-I', 'test', '-n', USER, '-V', '+5m', publicKey])
    const certificate = join(fixture.base, 'sign-cert.pub')
    if (signed.exitCode !== 0 || !existsSync(certificate)) return {status: 500}
    const signedKey = readFileSync(certificate, 'utf8').trim()
    rmSync(publicKey)
    rmSync(certificate)
    return {status: 200, body: {data: {signed_key: signedKey}}}
  })
  if (world.refuseSignIn === true) {
    fixture.session.store.release = async () => ({
      ok: false,
      failure: {kind: 'cancelled', message: 'Touch ID was cancelled.'},
    })
  }
  const out: string[] = []
  const err: string[] = []
  const deps: BackgroundDeps = {
    spawn: redirectingSpawn(world),
    access: {...fixture.access, keygen: undefined},
    ports: world.ports,
    readyTimeoutMs: world.readyTimeoutMs ?? 10_000,
    print: line => out.push(line),
    printErr: line => err.push(line),
  }
  return {deps, fixture, out, err}
}
