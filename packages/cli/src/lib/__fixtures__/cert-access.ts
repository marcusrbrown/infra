import type {StatusHostType} from '@marcusrbrown/infra-shared/server/status-script'

import type {CertApp} from '../cert-hosts'
import type {KeygenFn, SshAccessDeps} from '../ssh-identity'

import {mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {statusSectionsFor} from '@marcusrbrown/infra-shared/server/status-script'

import {CERT_HOSTS} from '../cert-hosts'
import {FAKE_ORIGIN, fakeSessionStore, fakeStore} from '../vault/__fixtures__/fakes'
import {statusTokenPath, writeStatusToken} from '../vault/status-token-file'

/**
 * What a command-level test needs to run a host's certificate path: the access deps with the host's flag on, a fake
 * store that signs, a status token file (unless told not to), and a key generator that makes no real key. Nothing here
 * opens a socket, a prompt or ssh.
 */

export const CERT_NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000
const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-test'
export const CERT_ENV = {
  VAULT_HOST: 'vault.example.test',
  PATH: '/usr/bin:/bin',
  HOME: '/home/op',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
}

const keygen: KeygenFn = async path => {
  writeFileSync(path, 'PRIVATE\n', {mode: 0o600})
  writeFileSync(`${path}.pub`, `${PUBLIC_KEY}\n`)
  return {ok: true}
}

export interface CertFixtureOptions {
  /** No status token file: a status command must stop with guidance. */
  noToken?: boolean
  /** Days the status token has left. Default 60. */
  daysLeft?: number
  /** Extra environment the client sees (for example `GITHUB_ACTIONS`). */
  env?: Record<string, string>
  /** Turn the flag off, to prove the static path still holds. */
  flagOff?: boolean
  /** The `config/hosts` the fake store serves. Default: one host per app, under `*.hosts.example.test`. */
  hosts?: Record<string, string>
  /** The `vpn/address` record the fake store serves: its `VPN_HOST`, or `null` for a record that does not exist. */
  vpnAddress?: string | null
}

/** TEST-NET-3 (RFC 5737): never a real address. */
export const STORE_VPN_ADDRESS = '203.0.113.7'

export const STORE_HOSTS = {
  GATEWAY_HOST: 'gateway.hosts.example.test',
  UMAMI_DOMAIN: 'umami.hosts.example.test',
  DASHBOARD_DOMAIN: 'dashboard.hosts.example.test',
  TRACES_HOST: 'traces.hosts.example.test',
  CLIPROXY_DOMAIN: 'cliproxy.hosts.example.test',
} as const

export function certFixture(apps: CertApp | CertApp[], options: CertFixtureOptions = {}) {
  const base = mkdtempSync(join(tmpdir(), 'cert-fixture-'))
  const home = join(base, 'home')
  mkdirSync(home)
  const env = {...CERT_ENV, ...options.env}
  if (options.noToken !== true) {
    writeStatusToken(
      statusTokenPath(home, 'workstation'),
      {
        version: 1,
        consumer: 'workstation',
        origin: FAKE_ORIGIN,
        accessor: 'accessor-0001',
        token: 'hvs.status-token-for-tests-00000001',
        issuedAt: new Date(CERT_NOW.getTime() - 10 * DAY).toISOString(),
        expiresAt: new Date(CERT_NOW.getTime() + (options.daysLeft ?? 60) * DAY).toISOString(),
      },
      {replace: false},
    )
  }
  const store = fakeStore({
    'GET kv/data/config/hosts': {status: 200, body: {data: {data: options.hosts ?? STORE_HOSTS}}},
    'GET kv/data/vpn/address':
      options.vpnAddress === null
        ? {status: 404}
        : {status: 200, body: {data: {data: {VPN_HOST: options.vpnAddress ?? STORE_VPN_ADDRESS}}}},
    'POST ssh/sign/status': {
      status: 200,
      body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t'}},
    },
    'POST ssh/sign/operator': {
      status: 200,
      body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t'}},
    },
  })
  const session = fakeSessionStore()
  const flags = {...CERT_HOSTS}
  for (const app of Array.isArray(apps) ? apps : [apps]) flags[app] = options.flagOff !== true
  const access: SshAccessDeps = {
    flags,
    env,
    root: base,
    keygen,
    client: {env, fetch: store.fetch, session: session.store, home, now: () => CERT_NOW},
  }
  return {
    access,
    store,
    session,
    env,
    home,
    base,
    /** Anything left in the per-run root besides the home directory: a leaked key or certificate directory. */
    leftovers: (): string[] => readdirSync(base).filter(name => name !== 'home'),
    dispose: (): void => rmSync(base, {recursive: true, force: true}),
  }
}

/** The status script's output for a host type, with each declared section's body and exit code. */
export function statusScriptOutput(
  type: StatusHostType,
  bodies: Record<string, string | {body: string; exitCode: number}>,
): string {
  const lines = [`@@infra-status-begin 1 ${type}@@`]
  for (const section of statusSectionsFor(type, {workspaceProbe: 'x'})) {
    const entry = bodies[section.name] ?? ''
    const {body, exitCode} = typeof entry === 'string' ? {body: entry, exitCode: 0} : entry
    if (body !== '') lines.push(body.replace(/\n$/, ''))
    lines.push('', `@@infra-status-end ${section.name} ${exitCode}@@`)
  }
  return `${lines.join('\n')}\n`
}

/** A spawn that answers every ssh call with the given output, and records each call. */
export function recordingSpawn(stdout: string, exitCode = 0, stderr = '') {
  const calls: {argv: string[]; env: Record<string, string>; signal?: AbortSignal | undefined}[] = []
  const stream = (text: string): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    })
  const spawn = (argv: string[], options: {env: Record<string, string>; signal?: AbortSignal}) => {
    calls.push({argv, env: options.env, signal: options.signal})
    return {stdout: stream(stdout), stderr: stream(stderr), exited: Promise.resolve(exitCode)}
  }
  return {spawn, calls}
}
