import type {LocalDeployPlan, LocalDeployRunDeps} from './local-deploy-run'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {getLocalDeployPlan as getBrokerPlan} from '../commands/broker/deploy'
import {getLocalDeployPlan as getCliproxyPlan} from '../commands/cliproxy/deploy'
import {getDashboardLocalDeployPlan} from '../commands/dashboard/deploy'
import {getGatewayLocalDeployPlan} from '../commands/gateway/deploy'
import {getLocalDeployEnv as getTracesEnv} from '../commands/traces/deploy'
import {getUmamiLocalDeployPlan} from '../commands/umami/deploy'
import {getLocalDeployEnv as getVaultEnv} from '../commands/vault/deploy'
import {getVpnLocalDeployPlan} from '../commands/vpn/deploy'
import {resetSharedSessionStore} from './auth/session-store'
import {certHostsOn, NO_CERT_HOSTS} from './cert-hosts-fixture'
import {EMPTY_ENV_FILE_FLAG} from './local-deploy'
import {runLocalDeploy} from './local-deploy-run'
import {fakeSessionStore, fakeStore, fakeTouchIdHelper} from './vault/__fixtures__/fakes'
import {fakeKv, type FakeKvOptions} from './vault/__fixtures__/kv'
import {loadInputManifest} from './vault/input-manifest'

const manifest = loadInputManifest()

// Planted where a careless runner would look: a .env next to the script, and the shell that started the CLI.
const DOTENV = {DECOY_FROM_DOTENV: 'decoy-dotenv-1111', UMAMI_APP_SECRET: 'decoy-dotenv-umami-secret-2222'}
const SHELL = {
  DECOY_FROM_SHELL: 'decoy-shell-3333',
  CLIPROXY_MANAGEMENT_KEY: 'decoy-shell-management-key-4444',
  DISCORD_TOKEN: 'decoy-shell-discord-5555',
}
const PARENT = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: '/home/operator',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
  VAULT_HOST: 'vault.example.test',
  ...SHELL,
}
const BASE = ['PATH', 'HOME', 'SSH_AUTH_SOCK']

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'infra-local-deploy-run-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(
    join(dir, 'src', 'deploy.ts'),
    'console.log(JSON.stringify({env: process.env, args: process.argv.slice(2)}))\n',
  )
  writeFileSync(
    join(dir, '.env'),
    Object.entries(DOTENV)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
  )
})
afterEach(() => {
  resetSharedSessionStore()
  rmSync(dir, {recursive: true, force: true})
})

/** What the store holds for a name: it names itself, and a host name is shaped like one. */
function valueOf(name: string): string {
  // A boolean input holds exactly true or false.
  if (name === 'DASHBOARD_OPERATOR_PUSH_ENABLED') return 'false'
  return /(?:DOMAIN|_HOST)$/.test(name)
    ? `${name.toLowerCase().replaceAll('_', '-')}.example.test`
    : `store-value-of-${name}`
}

function fullStore(): FakeKvOptions['records'] {
  const records: Record<string, Record<string, unknown>> = {}
  for (const input of Object.values(manifest.inputs)) {
    if (input.record === null) continue
    ;(records[input.record] ??= {})[input.name] = valueOf(input.name)
  }
  return records
}

interface Seen {
  env: Record<string, string>
  args: string[]
}

/** The real child, under the plan's own flag (`--env-file=/dev/null`), run against a stub script and a decoy .env. */
function stubbed(plan: LocalDeployPlan): LocalDeployPlan {
  return {...plan, argv: [process.execPath, EMPTY_ENV_FILE_FLAG, join(dir, 'src', 'deploy.ts')], cwd: dir}
}

function realSpawn(seen: Seen[]): NonNullable<LocalDeployRunDeps['spawn']> {
  return (argv, options) => {
    const proc = Bun.spawn(argv, {cwd: options.cwd, env: options.env, stdout: 'pipe', stderr: 'pipe'})
    const exited = (async () => {
      const [text, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      seen.push(JSON.parse(text) as Seen)
      return exitCode
    })()
    return {exited}
  }
}

const PLANS: [string, () => LocalDeployPlan][] = [
  ['umami', () => getUmamiLocalDeployPlan()],
  ['gateway', () => getGatewayLocalDeployPlan({forceRecreate: false})],
  ['dashboard', () => getDashboardLocalDeployPlan()],
  ['vpn', () => getVpnLocalDeployPlan({forceServerKey: false})],
  ['broker', () => getBrokerPlan('/repo/apps/broker/src/deploy.ts')],
  ['cliproxy', () => getCliproxyPlan('/repo/apps/cliproxy/src/deploy.ts', {forceConfig: false})],
]

function harness(records: FakeKvOptions['records'] = fullStore(), kv: Omit<FakeKvOptions, 'records'> = {}) {
  const store = fakeKv({records, ...kv})
  const session = fakeSessionStore()
  const seen: Seen[] = []
  const deps: LocalDeployRunDeps = {
    env: PARENT,
    fetch: store.fetch,
    session: session.store,
    flags: NO_CERT_HOSTS,
    spawn: realSpawn(seen),
  }
  return {store, session, seen, deps}
}

// Declared names a local run does not hand the child, and why. Anything else the manifest declares, the builder forwards.
const NOT_TAKEN_LOCALLY: Record<string, string[] | undefined> = {
  // The static key is read only in CI (`CI=true`); a local run signs in with the agent or a certificate.
  gateway: ['GATEWAY_SSH_KEY', 'S3_PREFIX'],
  // The deploy script reads VPN_SSH_KEY only in CI mode; locally it needs the agent.
  vpn: ['VPN_SSH_KEY'],
  // The deploy writes the key to a file only in a CI run (no agent, no certificate); locally it needs the agent or a certificate.
  broker: ['BROKER_SSH_KEY'],
  cliproxy: ['CLIPROXY_SSH_KEY'],
}

describe('deploy:<app> --local gives the child exactly its declared names', () => {
  it.each(PLANS)('%s: the declared names and the process basics, none of the decoys', async (app, build) => {
    const plan = build()
    const h = harness()
    await runLocalDeploy(stubbed(plan), h.deps)

    const [child] = h.seen
    expect(child).toBeDefined()
    const declared = inputsForCommand(manifest, plan.inputs)
    const declaredNames = new Set(declared.map(input => input.name))
    const names = Object.keys(child?.env ?? {}).filter(name => !/^(?:BUN_|PWD$|OLDPWD$|SHLVL$|_$)/.test(name))

    // Everything the child sees is a process basic or a name the manifest declares for this command.
    for (const name of names)
      expect(BASE.includes(name) || declaredNames.has(name), `${name} is not declared`).toBe(true)
    // Every declared name that lives in the store arrives with the store's value, never a decoy's, and none goes missing:
    // only the documented exceptions (a name the script reads in CI only) are allowed to stay out of the child.
    for (const input of declared) {
      if (input.record === null || NOT_TAKEN_LOCALLY[app]?.includes(input.name)) continue
      expect(child?.env[input.name], `${input.name} did not reach the child`).toBe(valueOf(input.name))
    }
    for (const decoy of [...Object.values(DOTENV), ...Object.values(SHELL)]) {
      expect(Object.values(child?.env ?? {}), 'a decoy value').not.toContain(decoy)
    }
    expect(names).not.toContain('DECOY_FROM_DOTENV')
    expect(names).not.toContain('DECOY_FROM_SHELL')
  })

  it.each(PLANS)('%s: reads each declared record once and asks for Touch ID once', async (_app, build) => {
    const plan = build()
    const h = harness()
    await runLocalDeploy(stubbed(plan), h.deps)
    const records = new Set(
      inputsForCommand(manifest, plan.inputs).flatMap(input => (input.record ? [input.record] : [])),
    )
    expect(h.store.reads.toSorted()).toEqual([...records].toSorted())
    expect(h.session.calls.filter(call => call === 'release')).toHaveLength(1)
  })
})

describe('the builders and the manifest agree', () => {
  it.each(PLANS)('%s: the child takes only names its manifest command declares', (_app, build) => {
    const plan = build()
    const declared = new Set(inputsForCommand(manifest, plan.inputs).map(input => input.name))
    const source: Record<string, string> = {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/a'}
    for (const name of declared) source[name] = valueOf(name)
    const forwarded = Object.keys(plan.buildEnv(source, {certificate: false})).filter(name => !BASE.includes(name))
    expect(
      forwarded.filter(name => !declared.has(name)),
      'forwarded but not declared',
    ).toEqual([])
  })

  it.each(PLANS)('%s: every declared name the store holds is one the child takes', (app, build) => {
    const plan = build()
    const declared = inputsForCommand(manifest, plan.inputs).filter(input => input.record !== null)
    const source: Record<string, string> = {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/a'}
    for (const input of declared) source[input.name] = valueOf(input.name)
    const forwarded = new Set(Object.keys(plan.buildEnv(source, {certificate: false})))
    const dropped = declared.map(input => input.name).filter(name => !forwarded.has(name))
    expect(
      dropped.filter(name => !NOT_TAKEN_LOCALLY[app]?.includes(name)),
      'declared but dropped',
    ).toEqual([])
  })
})

describe('traces and vault agree with the manifest too', () => {
  const basics = {PATH: '/usr/bin', HOME: '/home/op', SSH_AUTH_SOCK: '/tmp/a'}

  it('traces forwards exactly the names deploy:traces declares', () => {
    const declared = inputsForCommand(manifest, 'deploy:traces').map(input => input.name)
    const source: Record<string, string> = {...basics}
    for (const name of declared) source[name] = `value-of-${name}`
    const forwarded = Object.keys(getTracesEnv(source)).filter(name => !BASE.includes(name))
    expect(forwarded.toSorted()).toEqual(declared.toSorted())
  })

  it('vault forwards the names deploy:vault declares, and the store name', () => {
    const declared = inputsForCommand(manifest, 'deploy:vault').map(input => input.name)
    const source: Record<string, string> = {...basics, VAULT_HOST: 'vault.example.test'}
    for (const name of declared) source[name] = `value-of-${name}`
    const forwarded = Object.keys(getVaultEnv(source)).filter(name => !BASE.includes(name))
    expect(forwarded.toSorted()).toEqual([...declared, 'VAULT_HOST'].toSorted())
  })
})

describe('a local deploy that cannot start stops before any remote action', () => {
  it.each([
    ['sealed', 'infra vault unseal'],
    ['unreachable', 'infra vault status'],
  ] as const)('a %s store stops before Touch ID and the child, naming the next step', async (state, step) => {
    const h = harness()
    h.store.state.seal = state
    await expect(runLocalDeploy(stubbed(getUmamiLocalDeployPlan()), h.deps)).rejects.toThrow(step)
    expect(h.session.calls).toEqual([])
    expect(h.seen).toEqual([])
  })

  it('a denied record stops before the child, naming the record and `infra login`', async () => {
    const h = harness(fullStore(), {denied: ['umami/deploy']})
    const run = runLocalDeploy(stubbed(getUmamiLocalDeployPlan()), h.deps)
    await expect(run).rejects.toThrow('umami/deploy')
    await expect(run).rejects.toThrow('infra login')
    expect(h.seen).toEqual([])
  })

  it('a missing required input is named, not its value, and nothing is spawned', async () => {
    const records = fullStore() ?? {}
    delete (records['umami/deploy'] ?? {}).UMAMI_APP_SECRET
    const h = harness(records)
    const run = runLocalDeploy(stubbed(getUmamiLocalDeployPlan()), h.deps)
    await expect(run).rejects.toThrow('UMAMI_APP_SECRET')
    await expect(run).rejects.not.toThrow('store-value-of-')
    expect(h.seen).toEqual([])
  })

  it('a dashboard deploy with the push setting unset stops before the child, naming it', async () => {
    const records = fullStore() ?? {}
    delete (records['dashboard/deploy'] ?? {}).DASHBOARD_OPERATOR_PUSH_ENABLED
    const h = harness(records)
    const run = runLocalDeploy(stubbed(getDashboardLocalDeployPlan()), h.deps)
    await expect(run).rejects.toThrow('DASHBOARD_OPERATOR_PUSH_ENABLED')
    await expect(run).rejects.toThrow('infra vault inputs set')
    expect(h.seen).toEqual([])
  })

  it.each(['TRUE', 'yes', '1', ' true'])(
    'a stored dashboard push setting of %p stops before the child',
    async value => {
      const records = fullStore() ?? {}
      ;(records['dashboard/deploy'] ?? {}).DASHBOARD_OPERATOR_PUSH_ENABLED = value
      const h = harness(records)
      await expect(runLocalDeploy(stubbed(getDashboardLocalDeployPlan()), h.deps)).rejects.toThrow(
        'DASHBOARD_OPERATOR_PUSH_ENABLED',
      )
      expect(h.seen).toEqual([])
    },
  )

  it('under GitHub Actions the injected environment is the source and the store is never touched', async () => {
    const h = harness()
    const injected = {...PARENT, GITHUB_ACTIONS: 'true', UMAMI_DOMAIN: 'ci.example.test', UMAMI_APP_SECRET: 'ci-secret'}
    await runLocalDeploy(stubbed(getUmamiLocalDeployPlan()), {...h.deps, env: injected})
    expect(h.store.reads).toEqual([])
    expect(h.session.calls).toEqual([])
    expect(h.seen[0]?.env.UMAMI_APP_SECRET).toBe('ci-secret')
    expect(h.seen[0]?.env.UMAMI_DOMAIN).toBe('ci.example.test')
  })
})

describe('one Touch ID covers the record reads and the certificate signing', () => {
  it('reads the records and signs the preflight and deploy certificates over one release', async () => {
    const helper = fakeTouchIdHelper()
    resetSharedSessionStore(helper.helper)
    const kv = fakeKv({records: fullStore()})
    const signing = fakeStore({
      'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAA'}}},
    })
    // One transport for the store: the KV answers records, the other fake answers signing.
    const fetch: NonNullable<LocalDeployRunDeps['fetch']> = async (url, init) =>
      String(url).includes('/ssh/sign/') ? signing.fetch(url, init) : kv.fetch(url, init)
    const seen: Seen[] = []
    const serials = ['2001', '2002']
    const flags = certHostsOn('umami')
    const keygen = async (path: string) => {
      writeFileSync(path, 'fake private key\n', {mode: 0o600})
      writeFileSync(
        `${path}.pub`,
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x\n',
      )
      return {ok: true}
    }
    const hosts: string[] = []
    await runLocalDeploy(stubbed(getUmamiLocalDeployPlan()), {
      env: PARENT,
      fetch,
      flags,
      spawn: realSpawn(seen),
      identity: {
        ssh: {flags, env: PARENT, root: dir, keygen, client: {env: PARENT, fetch}},
        readCursor: async request => {
          hosts.push(request.host)
          return 's=0a;i=1'
        },
        describe: async () => ({serial: serials.shift() ?? '?', keyId: 'infra-operator-test'}),
        log: () => undefined,
      },
    })

    // One Touch ID for the reads and both certificates.
    expect(helper.releases).toHaveLength(1)
    expect(kv.reads.length).toBeGreaterThan(0)
    expect(signing.calls.filter(call => call.path === 'ssh/sign/operator')).toHaveLength(2)
    // The preflight's host is the one the store holds for the app, not the environment's.
    expect(hosts).toEqual([valueOf('UMAMI_DOMAIN')])
    expect(seen[0]?.env.INFRA_SSH_CERT_DIR).toBeDefined()
    // The certificate run carries no static key and no agent.
    expect(Object.keys(seen[0]?.env ?? {})).not.toContain('SSH_AUTH_SOCK')
  })
})
