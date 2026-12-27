/// <reference types="bun" />

import {afterEach, beforeEach, describe, expect, it, mock} from 'bun:test'

import {fakeSessionStore} from '../../lib/vault/__fixtures__/fakes'
import {fakeKv} from '../../lib/vault/__fixtures__/kv'
import {runStorageSetup, runStorageTeardown, STORAGE_VARIABLE_NAMES, type StorageManifest} from './storage'

/**
 * `agent storage` and `agent storage teardown` take the operator's AWS credentials, and the provisioner child its inputs,
 * from the store (the `provision:agent` declared set), never from the shell or a `.env`. Missing inputs stop the command
 * before any GitHub or AWS change. Under GitHub Actions the injected environment is used as before.
 */

const manifest: StorageManifest = {
  owner: 'owner',
  repo: 'repo',
  repository_id: '12345',
  repository_owner_id: '67890',
  bucket: 'fro-bot-agent-state',
  bucket_region: 'us-east-1',
  expected_bucket_owner: '111122223333',
  s3_prefix: 'fro-bot-state',
  session_prefix: 'fro-bot-state/github/owner-repo/storage/',
  lock_key: 'fro-bot-state/github/owner-repo/coordination/lock',
  role_name: 'fro-bot-agent-storage-owner-repo',
  role_arn: 'arn:aws:iam::111122223333:role/fro-bot-agent-storage-owner-repo',
  policy_name: 'fro-bot-agent-storage-owner-repo',
  action_ref_verified: true,
  key_layout_version: 'fro-bot-agent-s3-layout/1',
}

const STORE = {
  AGENT_AWS_ACCESS_KEY_ID: 'AKIASTOREFIXTURE0001',
  AGENT_AWS_SECRET_ACCESS_KEY: 'store-secret-fixture-aaaaaaaaaaaaaaaaaaaa',
  AGENT_AWS_SESSION_TOKEN: 'store-session-fixture',
  AGENT_AWS_REGION: 'eu-west-1',
  AGENT_S3_BUCKET: 'fro-bot-agent-state',
  AGENT_S3_EXPECTED_BUCKET_OWNER: '111122223333',
  AGENT_S3_PREFIX: 'fro-bot-state',
  AGENT_S3_SESSION_PREFIX: 'storage',
  AGENT_S3_METADATA_ARTIFACTS_PREFIX: 'metadata',
  AGENT_WORKFLOW_NAME: 'fro-bot.yaml',
}
const DECOY = 'decoy-ambient-value-must-not-reach-anything'
const AMBIENT_NAMES = [
  'AGENT_AWS_ACCESS_KEY_ID',
  'AGENT_AWS_SECRET_ACCESS_KEY',
  'AGENT_AWS_SESSION_TOKEN',
  'AGENT_AWS_REGION',
  'AGENT_S3_BUCKET',
  'AGENT_REPOSITORY_OWNER',
  'AWS_ACCESS_KEY_ID',
] as const

let saved: Record<string, string | undefined>
beforeEach(() => {
  saved = Object.fromEntries(AMBIENT_NAMES.map(name => [name, process.env[name]]))
  // The shell carries decoys: the store, not the shell, is the source.
  for (const name of AMBIENT_NAMES) process.env[name] = DECOY
})
afterEach(() => {
  for (const name of AMBIENT_NAMES) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
})

const ok = (stdout: string) => ({stdout, stderr: '', exitCode: 0})

function storeDeps(records: Record<string, Record<string, unknown>> | undefined, env: Record<string, string> = {}) {
  const kv = fakeKv({records})
  const session = fakeSessionStore()
  return {
    kv,
    session,
    inputs: {
      env: {VAULT_HOST: 'vault.example.test', PATH: '/usr/bin', ...env},
      fetch: kv.fetch,
      session: session.store,
    },
  }
}

function ghStub(events: string[]) {
  return mock(async (args: string[]) => {
    events.push(`gh ${args.slice(0, 3).join(' ')}`)
    if (args[0] === 'api') {
      if (args[1]?.includes('/actions/oidc/customization/sub')) {
        return ok(JSON.stringify({use_default: true, use_immutable_subject: false}))
      }
      return ok(
        JSON.stringify({
          id: Number(manifest.repository_id),
          name: manifest.repo,
          owner: {login: manifest.owner, id: Number(manifest.repository_owner_id)},
        }),
      )
    }
    if (args[0] === 'variable' && args[1] === 'list') {
      return ok(JSON.stringify([{name: STORAGE_VARIABLE_NAMES.bucket}]))
    }
    if (args[0] === 'secret' && args[1] === 'list') return ok('[]')
    if (args[1] === 'delete') return ok('')
    throw new Error(`unexpected gh command: ${args.join(' ')}`)
  })
}

function spawnRecorder() {
  const spawned: {argv: string[]; env: Record<string, string>}[] = []
  const spawn = ((argv: string[], options: {env: Record<string, string>}) => {
    spawned.push({argv, env: options.env})
    return {
      stdout: new Blob(['']).stream(),
      stderr: new Blob(['']).stream(),
      exited: Promise.resolve(0),
    }
  }) as unknown as typeof Bun.spawn
  return {spawned, spawn}
}

function wiringDeps(t: ReturnType<typeof storeDeps>, writes: string[]) {
  const awsEnvs: Record<string, string>[] = []
  return {
    awsEnvs,
    deps: {
      runGh: ghStub([]),
      readManifest: async () => JSON.stringify(manifest),
      verifyWorkflow: async () => {},
      applyGhValue: async (_kind: 'secret' | 'variable', name: string) => {
        writes.push(name)
      },
      runAwsCommand: (async (_args: string[], env: Record<string, string>) => {
        awsEnvs.push(env)
        return {stdout: '{}', stderr: '', exitCode: 1}
      }) as never,
      inputs: t.inputs,
    },
  }
}

describe('agent storage teardown: the provisioner child gets its inputs from the store', () => {
  it('passes the store’s AGENT_* names to the child, and nothing from the ambient environment', async () => {
    const events: string[] = []
    const t = storeDeps({'agent/provision': STORE})
    const rec = spawnRecorder()
    await runStorageTeardown(
      'owner/repo',
      {manifest: '-'},
      {runGh: ghStub(events), readManifest: async () => JSON.stringify(manifest), inputs: t.inputs, spawn: rec.spawn},
    )
    expect(rec.spawned).toHaveLength(1)
    const [child] = rec.spawned
    expect(child?.argv.slice(0, 3)).toEqual([process.execPath, '--env-file=/dev/null', 'run'])
    expect(child?.env.AGENT_AWS_ACCESS_KEY_ID).toBe(STORE.AGENT_AWS_ACCESS_KEY_ID)
    expect(child?.env.AGENT_AWS_SECRET_ACCESS_KEY).toBe(STORE.AGENT_AWS_SECRET_ACCESS_KEY)
    expect(child?.env.AGENT_S3_BUCKET).toBe(STORE.AGENT_S3_BUCKET)
    expect(child?.env.AGENT_WORKFLOW_NAME).toBe(STORE.AGENT_WORKFLOW_NAME)
    // The repository identity is the verified manifest's, not the store's and not the shell's.
    expect(child?.env.AGENT_REPOSITORY_OWNER).toBe('owner')
    expect(child?.env.AGENT_REPOSITORY_NAME).toBe('repo')
    expect(child?.env.PATH).toBe('/usr/bin')
    expect(JSON.stringify(child)).not.toContain(DECOY)
    // One operator session for the whole command, named for it.
    expect(t.session.reasons).toEqual(['agent storage teardown'])
    expect(t.kv.reads).toEqual(['agent/provision'])
  })

  it('stops before any gh call or spawn when a required input is missing, and names it', async () => {
    const events: string[] = []
    const {AGENT_S3_BUCKET: _omitted, ...partial} = STORE
    const t = storeDeps({'agent/provision': partial})
    const rec = spawnRecorder()
    const runGh = ghStub(events)
    await expect(
      runStorageTeardown(
        'owner/repo',
        {manifest: '-'},
        {runGh, readManifest: async () => JSON.stringify(manifest), inputs: t.inputs, spawn: rec.spawn},
      ),
    ).rejects.toThrow(/AGENT_S3_BUCKET/)
    expect(runGh).not.toHaveBeenCalled()
    expect(rec.spawned).toEqual([])
  })

  it('a store that is sealed stops it the same way, with the next step', async () => {
    const t = storeDeps({'agent/provision': STORE})
    t.kv.state.seal = 'sealed'
    const runGh = ghStub([])
    await expect(
      runStorageTeardown(
        'owner/repo',
        {manifest: '-'},
        {runGh, readManifest: async () => JSON.stringify(manifest), inputs: t.inputs},
      ),
    ).rejects.toThrow(/infra vault unseal/)
    expect(runGh).not.toHaveBeenCalled()
  })

  it('--plan resolves too: the plan run reads the same inputs, and no variable is deleted', async () => {
    const events: string[] = []
    const t = storeDeps({'agent/provision': STORE})
    const rec = spawnRecorder()
    await runStorageTeardown(
      'owner/repo',
      {manifest: '-', plan: true},
      {
        runGh: ghStub(events),
        readManifest: async () => JSON.stringify(manifest),
        inputs: t.inputs,
        spawn: rec.spawn,
        log: () => {},
      },
    )
    expect(events.some(event => event.includes('delete'))).toBe(false)
    expect(rec.spawned[0]?.env.AGENT_AWS_ACCESS_KEY_ID).toBe(STORE.AGENT_AWS_ACCESS_KEY_ID)
    expect(rec.spawned[0]?.argv).toContain('--plan')
  })

  it('under GitHub Actions the injected environment is the source and the store is never read', async () => {
    const events: string[] = []
    const t = storeDeps(undefined, {GITHUB_ACTIONS: 'true', ...STORE})
    const rec = spawnRecorder()
    await runStorageTeardown(
      'owner/repo',
      {manifest: '-'},
      {runGh: ghStub(events), readManifest: async () => JSON.stringify(manifest), inputs: t.inputs, spawn: rec.spawn},
    )
    expect(t.kv.reads).toEqual([])
    expect(t.session.calls).toEqual([])
    expect(rec.spawned[0]?.env.AGENT_AWS_ACCESS_KEY_ID).toBe(STORE.AGENT_AWS_ACCESS_KEY_ID)
  })

  it('an injected provisioner boundary needs no store (the seam the other teardown tests use)', async () => {
    const runProvisioner = mock(async () => {})
    await runStorageTeardown(
      'owner/repo',
      {manifest: '-', workflowName: 'Fro Bot'},
      {runGh: ghStub([]), readManifest: async () => JSON.stringify(manifest), runProvisioner},
    )
    expect(runProvisioner).toHaveBeenCalledTimes(1)
  })
})

describe('agent storage wiring: the AWS readback credentials come from the store', () => {
  it('uses the store’s AGENT_AWS_* for the readback and none of the shell’s', async () => {
    const writes: string[] = []
    const t = storeDeps({'agent/provision': STORE})
    const w = wiringDeps(t, writes)
    // The readback itself fails here (a stub answers exit 1): what matters is the environment it was given.
    await expect(runStorageSetup('owner/repo', {manifest: '-'}, w.deps)).rejects.toThrow()
    expect(w.awsEnvs.length).toBeGreaterThan(0)
    for (const env of w.awsEnvs) {
      expect(env.AWS_ACCESS_KEY_ID).toBe(STORE.AGENT_AWS_ACCESS_KEY_ID)
      expect(env.AWS_SECRET_ACCESS_KEY).toBe(STORE.AGENT_AWS_SECRET_ACCESS_KEY)
      expect(env.AWS_SESSION_TOKEN).toBe(STORE.AGENT_AWS_SESSION_TOKEN)
      expect(env.AWS_REGION).toBe('eu-west-1')
      expect(env.PATH).toBe('/usr/bin')
      expect(JSON.stringify(env)).not.toContain(DECOY)
    }
    expect(writes).toEqual([])
    expect(t.session.reasons).toEqual(['agent storage'])
    // Wiring needs the credentials only: it does not read the provisioner's whole record's required names.
    expect(t.kv.reads).toEqual(['agent/provision'])
  })

  it('stops before any GitHub write, naming the missing credential', async () => {
    const writes: string[] = []
    const {AGENT_AWS_SECRET_ACCESS_KEY: _omitted, ...partial} = STORE
    const t = storeDeps({'agent/provision': partial})
    const w = wiringDeps(t, writes)
    await expect(runStorageSetup('owner/repo', {manifest: '-'}, w.deps)).rejects.toThrow(/AGENT_AWS_SECRET_ACCESS_KEY/)
    expect(w.awsEnvs).toEqual([])
    expect(writes).toEqual([])
  })

  it('wiring does not require the provisioner-only names (a store with only the AWS credentials is enough)', async () => {
    const writes: string[] = []
    const t = storeDeps({
      'agent/provision': {
        AGENT_AWS_ACCESS_KEY_ID: STORE.AGENT_AWS_ACCESS_KEY_ID,
        AGENT_AWS_SECRET_ACCESS_KEY: STORE.AGENT_AWS_SECRET_ACCESS_KEY,
      },
    })
    const w = wiringDeps(t, writes)
    await expect(runStorageSetup('owner/repo', {manifest: '-'}, w.deps)).rejects.toThrow(
      expect.not.stringMatching(/store does not hold/),
    )
    expect(w.awsEnvs.length).toBeGreaterThan(0)
  })

  it('under GitHub Actions the injected environment is the source and the store is never read', async () => {
    const writes: string[] = []
    const t = storeDeps(undefined, {GITHUB_ACTIONS: 'true', ...STORE})
    const w = wiringDeps(t, writes)
    await expect(runStorageSetup('owner/repo', {manifest: '-'}, w.deps)).rejects.toThrow()
    expect(t.kv.reads).toEqual([])
    expect(w.awsEnvs[0]?.AWS_ACCESS_KEY_ID).toBe(STORE.AGENT_AWS_ACCESS_KEY_ID)
  })
})

describe('agent storage teardown: the workflow name is settled before any change (fro-bot-storage)', () => {
  const FULL_STORE = {...STORE}
  delete (FULL_STORE as Record<string, string>).AGENT_WORKFLOW_NAME
  const oidc = (extra: Record<string, unknown> = {}) => JSON.stringify({...manifest, ...extra})
  const single = JSON.stringify({
    ...manifest,
    profile: 'single-workflow',
    user_name: 'fro-bot-agent-storage-owner-repo',
    user_arn: 'arn:aws:iam::111122223333:user/fro-bot-agent-storage-owner-repo',
  })
  const deletions = (events: string[]) => events.filter(event => event.includes(' delete'))

  async function run(
    raw: string,
    options: {workflowName?: string; storeRecord?: Record<string, string>; plan?: boolean} = {},
  ) {
    const events: string[] = []
    const t = storeDeps({'agent/provision': options.storeRecord ?? FULL_STORE})
    const rec = spawnRecorder()
    const outcome = await runStorageTeardown(
      'owner/repo',
      {
        manifest: '-',
        ...(options.workflowName === undefined ? {} : {workflowName: options.workflowName}),
        ...(options.plan ? {plan: true} : {}),
      },
      {
        runGh: ghStub(events),
        readManifest: async () => raw,
        inputs: t.inputs,
        spawn: rec.spawn,
        log: () => {},
      },
    ).then(
      () => ({ok: true as const}),
      (error: unknown) => ({ok: false as const, message: error instanceof Error ? error.message : String(error)}),
    )
    return {events, rec, outcome, t}
  }

  it('every required store input present but no workflow name: no gh call at all, no provisioner, and it says what to pass', async () => {
    const r = await run(oidc())
    expect(r.outcome.ok).toBe(false)
    const message = r.outcome.ok ? '' : r.outcome.message
    expect(message).toContain('--workflow-name')
    expect(message).toContain('Nothing was changed')
    expect(r.events).toEqual([])
    expect(deletions(r.events)).toEqual([])
    expect(r.rec.spawned).toEqual([])
  })

  it('the same refusal for --plan, which the provisioner also needs the name for', async () => {
    const r = await run(oidc(), {plan: true})
    expect(r.outcome.ok).toBe(false)
    expect(r.rec.spawned).toEqual([])
    expect(r.events).toEqual([])
  })

  it('an invalid name is refused by the shared rule before anything, with the reason', async () => {
    for (const bad of ['Fro*', '-x', ' padded ', '']) {
      const r = await run(oidc(), {workflowName: bad})
      expect(r.outcome.ok, bad).toBe(false)
      expect(r.outcome.ok ? '' : r.outcome.message).toMatch(/--workflow-name .*(must|empty)/)
      expect(r.events, bad).toEqual([])
      expect(r.rec.spawned, bad).toEqual([])
    }
  })

  it('--workflow-name is forwarded to the child as --workflow-name, after the verified identity', async () => {
    const r = await run(oidc(), {workflowName: 'Fro Bot'})
    expect(r.outcome.ok, r.outcome.ok ? '' : r.outcome.message).toBe(true)
    const [child] = r.rec.spawned
    const at = child?.argv.indexOf('--workflow-name') ?? -1
    expect(at).toBeGreaterThan(-1)
    expect(child?.argv[at + 1]).toBe('Fro Bot')
    expect(deletions(r.events).length).toBeGreaterThan(0)
  })

  it('order: the flag, then the manifest’s workflow_name, then the store', async () => {
    const forwarded = (r: Awaited<ReturnType<typeof run>>) => {
      const argv = r.rec.spawned[0]?.argv ?? []
      return argv[argv.indexOf('--workflow-name') + 1]
    }
    const all = await run(oidc({workflow_name: 'Manifest Name'}), {
      workflowName: 'Flag Name',
      storeRecord: {...FULL_STORE, AGENT_WORKFLOW_NAME: 'Store Name'},
    })
    expect(forwarded(all)).toBe('Flag Name')
    const noFlag = await run(oidc({workflow_name: 'Manifest Name'}), {
      storeRecord: {...FULL_STORE, AGENT_WORKFLOW_NAME: 'Store Name'},
    })
    expect(forwarded(noFlag)).toBe('Manifest Name')
    const storeOnly = await run(oidc(), {storeRecord: {...FULL_STORE, AGENT_WORKFLOW_NAME: 'Store Name'}})
    expect(forwarded(storeOnly)).toBe('Store Name')
  })

  it('a stored name that breaks the rule stops it before any change too', async () => {
    const r = await run(oidc(), {storeRecord: {...FULL_STORE, AGENT_WORKFLOW_NAME: 'bad*name'}})
    expect(r.outcome.ok).toBe(false)
    expect(r.events).toEqual([])
    expect(r.rec.spawned).toEqual([])
  })

  it('a single-workflow teardown needs no name and forwards none', async () => {
    const r = await run(single)
    expect(r.outcome.ok, r.outcome.ok ? '' : r.outcome.message).toBe(true)
    expect(r.rec.spawned[0]?.argv).not.toContain('--workflow-name')
  })
})
