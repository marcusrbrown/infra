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
import {certHostsOn, NO_CERT_HOSTS} from './cert-hosts-fixture'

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
  ['gateway', options => getGatewayDeployEnv(process.env, options)],
  ['umami', options => getUmamiDeployEnv(process.env, options)],
  ['dashboard', options => getDashboardDeployEnv(process.env, options)],
  ['cliproxy', options => getCliproxyEnv(process.env, options)],
  ['broker', options => getBrokerEnv(process.env, options)],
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
    identityFlags: certHostsOn('vault'),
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

// The vault's own inputs: the offline kit stands in for the store, so no session and no request is made.
const KIT_TEXT = [
  'VAULT_SSH_KEY=static-key',
  'VAULT_DEX_GITHUB_CLIENT_ID=id',
  'VAULT_DEX_GITHUB_CLIENT_SECRET=secret',
].join('\n')
const FULL_KIT_TEXT = `${KIT_TEXT}\nVAULT_OIDC_CLIENT_SECRET=oidc`
const kitDeps = {readKitFile: () => ({ok: true as const, text: FULL_KIT_TEXT})}

describe('the vault and traces actions in certificate mode', () => {
  it('vault: the recovery deploy never opens a certificate identity, even with the flag on', async () => {
    const record = {opened: [] as string[], env: [] as Record<string, string>[]}
    const base = {PATH: '/usr/bin:/bin', HOME: '/home/op', VAULT_HOST: 'vault.example.test'}
    await expect(
      vaultDeployAction({local: true, dryRun: false, kitFile: '/kit'}, {...vaultDeps(record, base), kit: kitDeps}),
    ).resolves.toBeUndefined()
    // No store, no session: the kit's own key is the identity, and no certificate directory reaches the child.
    expect(record.opened).toEqual([])
    expect(record.env[0]?.INFRA_SSH_CERT_DIR).toBeUndefined()
    expect(record.env[0]?.VAULT_SSH_KEY).toBe('static-key')
  })

  it('vault: with the flag off, still refuses with no SSH context and no static key', async () => {
    const record = {opened: [] as string[], env: [] as Record<string, string>[]}
    const noKey = {
      readKitFile: () => ({ok: true as const, text: FULL_KIT_TEXT.replace('VAULT_SSH_KEY=static-key\n', '')}),
    }
    const deps = {
      ...vaultDeps(record, {PATH: '/usr/bin:/bin', HOME: '/home/op'}),
      identityFlags: NO_CERT_HOSTS,
      kit: noKey,
    }
    await expect(vaultDeployAction({local: true, dryRun: false, kitFile: '/kit'}, deps)).rejects.toThrow('SSH context')
    expect(record.opened).toEqual([])
  })

  it('traces: validates with no SSH_AUTH_SOCK and runs on the certificate', async () => {
    const opened: string[] = []
    const spawned: Record<string, string>[] = []
    const deps: TracesDeps = {
      env: {PATH: '/usr/bin:/bin', HOME: '/home/op'},
      which: () => '/usr/bin/gh',
      spawn: (_command, options) => {
        spawned.push(options.env ?? {})
        return {exited: Promise.resolve(0)}
      },
      exists: () => true,
      repoRoot: () => '/repo',
      log: () => undefined,
      identityFlags: certHostsOn('traces'),
      resolveSource: async () => ({PATH: '/usr/bin:/bin', HOME: '/home/op'}),
      openIdentity: async request => {
        opened.push(request.app)
        return {
          mode: 'certificate',
          apply: env => ({...env, INFRA_SSH_CERT_DIR: '/tmp/identity'}),
          cleanup: () => opened.push('cleanup'),
        }
      },
    }
    await tracesDeployAction({local: true, dryRun: false, collectorImage: 'ghcr.io/x/y@sha256:abc'}, deps)
    expect(opened).toEqual(['traces', 'cleanup'])
    expect(spawned[0]?.INFRA_SSH_CERT_DIR).toBe('/tmp/identity')
  })
})
