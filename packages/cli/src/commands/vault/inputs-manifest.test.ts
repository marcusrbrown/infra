import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {
  AGENT_AWS_ACCESS_KEY_ID,
  AGENT_AWS_REGION,
  AGENT_AWS_SECRET_ACCESS_KEY,
  AGENT_AWS_SESSION_TOKEN,
  AGENT_REPOSITORY_ID,
  AGENT_REPOSITORY_NAME,
  AGENT_REPOSITORY_OWNER,
  AGENT_REPOSITORY_OWNER_ID,
  AGENT_S3_BUCKET,
  AGENT_S3_EXPECTED_BUCKET_OWNER,
  AGENT_S3_METADATA_ARTIFACTS_PREFIX,
  AGENT_S3_PREFIX,
  AGENT_S3_SESSION_PREFIX,
  AGENT_WORKFLOW_NAME,
} from '../../../../../apps/agent/server/provision'
import {
  TRACES_DEPLOY_BUILD_INPUTS,
  TRACES_DEPLOY_SECRETS,
  TRACES_DEPLOY_VARS,
} from '../../../../../apps/traces/src/deploy'
import {VAULT_DEPLOY_SECRETS} from '../../../../../apps/vault/src/deploy'
import {findRepoRoot} from '../../lib/repo-root'
import {loadInputManifest} from '../../lib/vault/input-manifest'
import {DASHBOARD_LOCAL_DEPLOY_ENV} from '../dashboard/deploy'
import {DISCORD_RECORD_FIELDS} from '../mcp-launch'
import {TRACES_LOCAL_DEPLOY_ENV} from '../traces/deploy'
import {VAULT_CONFIGURE_ENV} from './configure'
import {VAULT_LOCAL_DEPLOY_ENV} from './deploy'

// The manifest (apps/vault/config/inputs.json) against what the code reads. Every name an operator command, a deploy or a
// provision script reads from its environment is either an input in the manifest or skipped in it by name, and every
// input the manifest says a command uses is one that command's source really reads. Where an app exports its input list
// the list is the authority; elsewhere the source is scanned for `env.NAME` reads. A new input that is not in the
// manifest fails here, and so does an entry the code no longer reads.

const root = findRepoRoot(import.meta.dir)
const manifest = loadInputManifest()

const source = (path: string): string => readFileSync(join(root, path), 'utf8')

/** Reads of `env.NAME`, `process.env.NAME`, `source.NAME` (a builder's resolved source), `env['NAME']` and a helper called as `read(env, 'NAME')`, in code (comments removed). */
function envReads(path: string): Set<string> {
  const code = source(path)
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(line => !/^\s*(?:\/\/|\*)/.test(line))
    .join('\n')
  const names = new Set<string>()
  for (const match of code.matchAll(
    /\b(?:env|source)\.([A-Z][A-Z\d_]{2,})\b|\b(?:env|source)\[['"]([A-Z][A-Z\d_]+)['"]\]/g,
  )) {
    names.add(match[1] ?? match[2] ?? '')
  }
  for (const match of code.matchAll(/\b\w+\(env, '([A-Z][A-Z\d_]+)'/g)) names.add(match[1] ?? '')
  // A daily command's own secret, asked of the store by name: `dailyInput({name: 'CLIPROXY_API_KEY', ...})`.
  for (const match of code.matchAll(/\bname: '([A-Z][A-Z\d_]+)',\s*inputs: 'daily:/g)) names.add(match[1] ?? '')
  return names
}

/** What no manifest lists: the process basics, what Actions and workflows provide, and a template placeholder. */
const AMBIENT =
  /^(?:PATH|HOME|SSH_AUTH_SOCK|XDG_CONFIG_HOME|LANG|GITHUB_[A-Z_]+|GH_TOKEN|DEPLOY_DIGEST|DEPLOY_VERSION|X+)$/

const union = (...sets: Iterable<string>[]): Set<string> => new Set(sets.flatMap(set => [...set]))

const AGENT_NAMES = [
  AGENT_AWS_ACCESS_KEY_ID,
  AGENT_AWS_REGION,
  AGENT_AWS_SECRET_ACCESS_KEY,
  AGENT_AWS_SESSION_TOKEN,
  AGENT_REPOSITORY_ID,
  AGENT_REPOSITORY_NAME,
  AGENT_REPOSITORY_OWNER,
  AGENT_REPOSITORY_OWNER_ID,
  AGENT_S3_BUCKET,
  AGENT_S3_EXPECTED_BUCKET_OWNER,
  AGENT_S3_METADATA_ARTIFACTS_PREFIX,
  AGENT_S3_PREFIX,
  AGENT_S3_SESSION_PREFIX,
  AGENT_WORKFLOW_NAME,
]

const cli = (path: string): string => `packages/cli/src/commands/${path}`
const reads = (...paths: string[]): Set<string> => union(...paths.map(envReads))

/** command id → every name that command's source reads. */
const SOURCES: Record<string, Set<string>> = {
  'deploy:broker': reads(cli('broker/deploy.ts'), 'apps/broker/src/deploy.ts'),
  'deploy:cliproxy': reads(cli('cliproxy/deploy.ts'), 'apps/cliproxy/src/deploy.ts'),
  'deploy:umami': reads(cli('umami/deploy.ts'), 'apps/umami/src/deploy.ts'),
  'deploy:vpn': reads(cli('vpn/deploy.ts'), 'apps/vpn/src/deploy.ts'),
  'deploy:gateway': reads(cli('gateway/deploy.ts'), 'apps/gateway/src/deploy.ts'),
  'deploy:dashboard': union(DASHBOARD_LOCAL_DEPLOY_ENV, reads('apps/dashboard/src/deploy.ts')),
  'deploy:traces': union(
    TRACES_LOCAL_DEPLOY_ENV,
    TRACES_DEPLOY_SECRETS,
    TRACES_DEPLOY_VARS,
    TRACES_DEPLOY_BUILD_INPUTS,
  ),
  'deploy:vault': union(VAULT_LOCAL_DEPLOY_ENV, VAULT_DEPLOY_SECRETS),
  'configure:vault': new Set(VAULT_CONFIGURE_ENV),
  // The CI deploy's two steps read the store apart: the build's secret, then the deploy's key (apps/keeweb/src/*.ts).
  'build:keeweb': reads('apps/keeweb/src/build.ts'),
  'deploy:keeweb': reads(cli('keeweb/deploy.ts'), 'apps/keeweb/src/deploy.ts'),
  'provision:broker': reads('apps/broker/server/provision-droplet.ts'),
  'provision:cliproxy': reads('apps/cliproxy/server/provision-droplet.ts'),
  'provision:dashboard': union(reads('apps/dashboard/server/provision-droplet.ts'), ['DIGITALOCEAN_ACCESS_TOKEN']),
  'provision:gateway': union(reads('apps/gateway/server/provision-droplet.ts'), ['DIGITALOCEAN_ACCESS_TOKEN']),
  'provision:traces': union(reads('apps/traces/server/provision.ts'), ['DIGITALOCEAN_ACCESS_TOKEN']),
  'provision:umami': union(reads('apps/umami/server/provision-droplet.ts'), ['DIGITALOCEAN_ACCESS_TOKEN']),
  'provision:vpn': reads('apps/vpn/server/provision.ts'),
  'provision:vault': union(
    VAULT_DEPLOY_SECRETS,
    ['DIGITALOCEAN_ACCESS_TOKEN'],
    reads('apps/vault/server/provision.ts', 'apps/vault/src/inputs.ts'),
  ),
  'provision:agent': new Set(AGENT_NAMES),
  'daily:broker': reads(cli('broker/status.ts'), cli('broker/logs.ts')),
  'daily:cliproxy': reads(
    'packages/cli/src/commands/agent/setup-core/management.ts',
    cli('cliproxy/keys.ts'),
    cli('cliproxy/config.ts'),
    cli('cliproxy/models.ts'),
    cli('cliproxy/status.ts'),
    cli('cliproxy/reset-quota.ts'),
    cli('cliproxy/monitor.ts'),
    cli('cliproxy/login.ts'),
    cli('cliproxy/open.ts'),
  ),
  'daily:dashboard': reads(cli('dashboard/status.ts'), cli('dashboard/logs.ts')),
  // The Discord MCP launcher reads these two fields of its own record with its own service token, never the operator's.
  'daily:mcp-discord': new Set(DISCORD_RECORD_FIELDS),
  'daily:gateway': reads(cli('gateway/status.ts'), cli('gateway/restore.ts')),
  'daily:status': reads(cli('status.ts'), 'packages/cli/src/status/public-probes.ts'),
  'daily:traces': reads(cli('traces/remote.ts'), cli('traces/host.ts')),
  'daily:umami': reads(cli('umami/status.ts')),
  'daily:vpn': reads(cli('vpn/client.ts'), cli('vpn/shared.ts')),
}

/** Names a source reads from `process.env` only to forward or default them: classified by name in `skipped`. */
const ALL_READS = union(...Object.values(SOURCES))

describe('the manifest against the names the code reads', () => {
  it('lists every name an operator command, deploy or provision script reads, or skips it by name', () => {
    const unclassified = [...ALL_READS]
      .filter(name => !AMBIENT.test(name) && !(name in manifest.inputs) && !(name in manifest.skipped))
      .toSorted()
    expect(unclassified, 'a name the code reads that inputs.json neither lists nor skips').toEqual([])
  })

  it('names, for every command it lists an input under, an input that command’s source really reads', () => {
    const wrong: string[] = []
    for (const input of Object.values(manifest.inputs)) {
      for (const command of [...input.uses, ...input.offlineKit]) {
        const names = SOURCES[command]
        if (names === undefined) wrong.push(`${input.name}: no source is scanned for ${command}`)
        else if (!names.has(input.name)) wrong.push(`${input.name}: ${command} does not read it`)
      }
    }
    expect(wrong).toEqual([])
  })

  it('gives each exported input list a manifest entry that names the command', () => {
    const lists: [string, readonly string[]][] = [
      ['deploy:traces', [...TRACES_DEPLOY_SECRETS, ...TRACES_DEPLOY_VARS, ...TRACES_DEPLOY_BUILD_INPUTS]],
      ['deploy:traces', TRACES_LOCAL_DEPLOY_ENV],
      ['deploy:dashboard', DASHBOARD_LOCAL_DEPLOY_ENV],
      ['deploy:vault', [...VAULT_DEPLOY_SECRETS, ...VAULT_LOCAL_DEPLOY_ENV]],
      ['configure:vault', VAULT_CONFIGURE_ENV],
      ['provision:agent', AGENT_NAMES],
    ]
    const missing: string[] = []
    for (const [command, names] of lists) {
      for (const name of names) {
        const input = manifest.inputs[name]
        if (input === undefined) missing.push(`${name} (${command}) is not in the manifest`)
        else if (!input.uses.includes(command) && !input.offlineKit.includes(command)) {
          missing.push(`${name} is in the ${command} list but the manifest does not name that command`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('keeps the vault’s own inputs on the offline kit: no store record, never resolved for a vault command', () => {
    for (const name of [...VAULT_DEPLOY_SECRETS, ...VAULT_LOCAL_DEPLOY_ENV, ...VAULT_CONFIGURE_ENV]) {
      const input = manifest.inputs[name]
      expect(input, name).toBeDefined()
      // An input with a store record may be read by a vault command only from the offline kit, never resolved from the store.
      if (input?.record !== null)
        expect(
          input?.uses.filter(use => use.endsWith(':vault')),
          name,
        ).toEqual([])
    }
    // VAULT_HOST is a public name with a default; the other four are the kit's alone.
    for (const name of [
      'VAULT_SSH_KEY',
      'VAULT_DEX_GITHUB_CLIENT_ID',
      'VAULT_DEX_GITHUB_CLIENT_SECRET',
      'VAULT_OIDC_CLIENT_SECRET',
    ]) {
      expect([manifest.inputs[name]?.record, manifest.inputs[name]?.recovery], name).toEqual([null, 'offline-kit'])
    }
  })

  it('puts an input that a deploy reads in a deploy record, so a CI role never needs a provision record', () => {
    for (const input of Object.values(manifest.inputs)) {
      if (input.uses.some(use => use.startsWith('deploy:'))) {
        expect(input.record?.endsWith('/provision'), input.name).not.toBe(true)
      }
    }
  })

  it('has nothing under skipped that the manifest also lists, and nothing skipped that no code reads except the six unread keys', () => {
    for (const [name, entry] of Object.entries(manifest.skipped)) {
      if (entry.reason === 'unread') expect(ALL_READS.has(name), `${name} is read by code`).toBe(false)
      else expect(ALL_READS.has(name), `${name} is not read by any scanned source`).toBe(true)
    }
  })
})
