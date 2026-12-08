import type {CertHostFlags} from './cert-hosts'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {getLocalDeployEnv as getBrokerEnv} from '../commands/broker/deploy'
import {getLocalDeployEnv as getCliproxyEnv} from '../commands/cliproxy/deploy'
import {getDashboardDeployEnv} from '../commands/dashboard/deploy'
import {getGatewayDeployEnv} from '../commands/gateway/deploy'
import {
  getLocalDeployEnv as getTracesEnv,
  tracesDeployAction,
  type DeployDeps as TracesDeps,
} from '../commands/traces/deploy'
import {getUmamiDeployEnv} from '../commands/umami/deploy'
import {
  getLocalDeployEnv as getVaultEnv,
  vaultDeployAction,
  type DeployDeps as VaultDeps,
} from '../commands/vault/deploy'
import {CERT_HOSTS} from './cert-hosts'

const saved = {...process.env}
beforeEach(() => {
  for (const name of Object.keys(process.env)) delete process.env[name]
  process.env.PATH = '/usr/bin:/bin'
  process.env.HOME = '/home/op'
})
afterEach(() => {
  for (const name of Object.keys(process.env)) delete process.env[name]
  Object.assign(process.env, saved)
})

const BUILDERS: [string, (options?: {certificate?: boolean}) => Record<string, string>][] = [
  ['gateway', options => getGatewayDeployEnv(options)],
  ['umami', options => getUmamiDeployEnv(options)],
  ['dashboard', options => getDashboardDeployEnv(options)],
  ['cliproxy', options => getCliproxyEnv(options)],
  ['broker', options => getBrokerEnv(options)],
]

describe('the static path still needs an SSH context', () => {
  it.each(BUILDERS)('%s refuses to start with no agent and no key', (_app, build) => {
    expect(() => build()).toThrow(/SSH_AUTH_SOCK/)
    expect(() => build({certificate: false})).toThrow(/SSH_AUTH_SOCK/)
  })
})

describe('a certificate run needs neither an agent nor a static key', () => {
  it.each(BUILDERS)('%s builds its environment with no SSH_AUTH_SOCK', (_app, build) => {
    const env = build({certificate: true})
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env).not.toHaveProperty('SSH_AUTH_SOCK')
  })

  it('traces and vault build theirs the same way', () => {
    const source = {PATH: '/usr/bin:/bin', HOME: '/home/op', TRACES_COLLECTOR_IMAGE: 'ghcr.io/x/y@sha256:abc'}
    expect(() => getTracesEnv(source)).toThrow(/SSH_AUTH_SOCK/)
    expect(getTracesEnv(source, {certificate: true})).not.toHaveProperty('SSH_AUTH_SOCK')
    expect(() => getVaultEnv(source)).toThrow(/SSH_AUTH_SOCK/)
    expect(getVaultEnv(source, {certificate: true})).not.toHaveProperty('SSH_AUTH_SOCK')
  })
})

const flagsOn = (app: 'vault' | 'traces'): CertHostFlags => ({...CERT_HOSTS, [app]: true})

function vaultDeps(
  identity: {opened: string[]; env: Record<string, string>[]},
  base: Record<string, string>,
): VaultDeps {
  return {
    env: base,
    which: () => '/usr/bin/gh',
    spawn: (_command, options) => {
      identity.env.push(options.env ?? {})
      return {exited: Promise.resolve(0)}
    },
    exists: () => true,
    repoRoot: () => '/repo',
    log: () => undefined,
    identityFlags: flagsOn('vault'),
    openIdentity: async request => {
      identity.opened.push(request.app)
      return {
        mode: 'certificate',
        apply: env => ({...env, INFRA_SSH_CERT_DIR: '/tmp/identity'}),
        cleanup: () => identity.opened.push('cleanup'),
      }
    },
  }
}

describe('the vault and traces actions in certificate mode', () => {
  it('vault: validates with no SSH_AUTH_SOCK, opens the identity after the dry run, and runs on the certificate', async () => {
    const record = {opened: [] as string[], env: [] as Record<string, string>[]}
    const base = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/op',
      VAULT_HOST: 'vault.example.test',
      VAULT_SSH_KEY: 'static-key',
    }
    await vaultDeployAction({local: true, dryRun: true}, vaultDeps(record, base))
    expect(record.opened).toEqual([])
    await vaultDeployAction({local: true, dryRun: false}, vaultDeps(record, base))
    expect(record.opened).toEqual(['vault', 'cleanup'])
    expect(record.env[0]?.INFRA_SSH_CERT_DIR).toBe('/tmp/identity')
  })

  it('vault: with the flag off, still refuses with no SSH context', async () => {
    const record = {opened: [] as string[], env: [] as Record<string, string>[]}
    const deps = {...vaultDeps(record, {PATH: '/usr/bin:/bin', HOME: '/home/op'}), identityFlags: CERT_HOSTS}
    await expect(vaultDeployAction({local: true, dryRun: false}, deps)).rejects.toThrow('SSH context')
    expect(record.opened).toEqual([])
  })

  it('traces: validates with no SSH_AUTH_SOCK and runs on the certificate', async () => {
    const opened: string[] = []
    const spawned: Record<string, string>[] = []
    const deps: TracesDeps = {
      env: {PATH: '/usr/bin:/bin', HOME: '/home/op', TRACES_COLLECTOR_IMAGE: 'ghcr.io/x/y@sha256:abc'},
      which: () => '/usr/bin/gh',
      spawn: (_command, options) => {
        spawned.push(options.env ?? {})
        return {exited: Promise.resolve(0)}
      },
      exists: () => true,
      repoRoot: () => '/repo',
      log: () => undefined,
      identityFlags: flagsOn('traces'),
      openIdentity: async request => {
        opened.push(request.app)
        return {
          mode: 'certificate',
          apply: env => ({...env, INFRA_SSH_CERT_DIR: '/tmp/identity'}),
          cleanup: () => opened.push('cleanup'),
        }
      },
    }
    await tracesDeployAction({local: true, dryRun: false}, deps)
    expect(opened).toEqual(['traces', 'cleanup'])
    expect(spawned[0]?.INFRA_SSH_CERT_DIR).toBe('/tmp/identity')
  })
})
