import {parseInputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {describe, expect, it} from 'bun:test'

import {fakeSessionStore, forbiddenFetch} from './__fixtures__/fakes'
import {fakeKv, type FakeKvOptions} from './__fixtures__/kv'
import {deploySource, recoveryStep, resolveOperatorInputs, type OperatorInputsDeps} from './operator-inputs'

const manifest = parseInputManifest({
  version: 1,
  records: {
    'config/hosts': {readers: ['operator', 'status']},
    'shared/cliproxy-management': {readers: ['operator']},
    'umami/deploy': {readers: ['operator', 'ci:umami']},
  },
  inputs: {
    UMAMI_DOMAIN: {record: 'config/hosts', requirement: 'derived', recovery: 'configure', uses: ['deploy:umami']},
    UMAMI_APP_SECRET: {record: 'umami/deploy', requirement: 'required', recovery: 'env-import', uses: ['deploy:umami']},
    UMAMI_SSH_KEY: {record: 'umami/deploy', requirement: 'optional', recovery: 'env-import', uses: ['deploy:umami']},
    CLIPROXY_MANAGEMENT_KEY: {
      record: 'shared/cliproxy-management',
      requirement: 'required',
      recovery: 'env-import',
      uses: ['daily:cliproxy'],
    },
    UMAMI_IMAGE: {record: null, requirement: 'optional', recovery: 'ci-only', uses: ['deploy:umami']},
  },
})

const PARENT = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/op',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
  VAULT_HOST: 'vault.example.test',
}

function harness(records: FakeKvOptions['records'], kv: Omit<FakeKvOptions, 'records'> = {}) {
  const store = fakeKv({records, ...kv})
  const session = fakeSessionStore()
  const deps: OperatorInputsDeps = {env: PARENT, fetch: store.fetch, session: session.store, manifest}
  return {store, session, deps}
}

const UMAMI = {
  'config/hosts': {UMAMI_DOMAIN: 'metrics.example.test', OTHER_HOST: 'decoy-other-host'},
  'umami/deploy': {UMAMI_APP_SECRET: 's3cret', UNDECLARED: 'decoy-undeclared'},
}

describe('resolveOperatorInputs', () => {
  it('opens the session once, reads the declared records, and returns the declared names only', async () => {
    const h = harness(UMAMI)
    const result = await resolveOperatorInputs(
      {inputs: 'deploy:umami', command: 'umami deploy', target: 'umami'},
      h.deps,
    )
    expect(result).toEqual({
      ok: true,
      source: 'store',
      values: {UMAMI_DOMAIN: 'metrics.example.test', UMAMI_APP_SECRET: 's3cret'},
      missingOptional: ['UMAMI_SSH_KEY'],
      notFromStore: ['UMAMI_IMAGE'],
    })
    expect(h.session.calls.filter(call => call === 'release')).toHaveLength(1)
    expect(h.session.reasons).toEqual(['umami deploy on umami'])
  })

  it('names a missing required input with its recovery step, and never a value', async () => {
    const h = harness({'config/hosts': {UMAMI_DOMAIN: 'metrics.example.test'}, 'umami/deploy': {UNDECLARED: 'decoy-v'}})
    const result = await resolveOperatorInputs({inputs: 'deploy:umami', command: 'umami deploy'}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('UMAMI_APP_SECRET')
    expect(message).toContain('infra vault inputs import')
    expect(message).toContain('Nothing was run')
    expect(message).not.toContain('decoy-v')
    expect(message).not.toContain('metrics.example.test')
  })

  it.each([
    ['sealed', 'infra vault unseal'],
    ['unreachable', 'infra vault status'],
  ] as const)('a %s store stops before the Touch ID prompt, naming the next step', async (state, step) => {
    const h = harness(UMAMI)
    h.store.state.seal = state
    const result = await resolveOperatorInputs({inputs: 'deploy:umami', command: 'umami deploy'}, h.deps)
    expect(result.ok ? '' : result.message).toContain(step)
    expect(h.session.calls).toEqual([])
    expect(h.store.reads).toEqual([])
  })

  it('a denied record stops, names the record and says to log in', async () => {
    const h = harness(UMAMI, {denied: ['umami/deploy']})
    const result = await resolveOperatorInputs({inputs: 'deploy:umami', command: 'umami deploy'}, h.deps)
    const message = result.ok ? '' : result.message
    expect(message).toContain('umami/deploy')
    expect(message).toContain('infra login')
  })

  it('under GitHub Actions hands back the injected environment untouched and makes no request', async () => {
    const guard = forbiddenFetch()
    const session = fakeSessionStore()
    const env = {...PARENT, GITHUB_ACTIONS: 'true', UMAMI_APP_SECRET: 'injected'}
    const result = await resolveOperatorInputs(
      {inputs: 'deploy:umami', command: 'umami deploy'},
      {env, fetch: guard.fetch, session: session.store, manifest},
    )
    expect(result).toEqual({ok: true, source: 'actions', env})
    expect(guard.calls()).toBe(0)
    expect(session.calls).toEqual([])
  })

  it('never reads process.env for an input: a decoy in the parent environment stays out', async () => {
    const h = harness(UMAMI)
    const result = await resolveOperatorInputs(
      {inputs: 'deploy:umami', command: 'umami deploy'},
      {...h.deps, env: {...PARENT, UMAMI_SSH_KEY: 'decoy-shell-key', UMAMI_APP_SECRET: 'decoy-shell-secret'}},
    )
    expect(result.ok && result.source === 'store' ? result.values : {}).toEqual({
      UMAMI_DOMAIN: 'metrics.example.test',
      UMAMI_APP_SECRET: 's3cret',
    })
  })
})

describe('deploySource', () => {
  it('is the process basics plus the declared values, and nothing else from the environment', async () => {
    const h = harness(UMAMI)
    const result = await resolveOperatorInputs({inputs: 'deploy:umami', command: 'umami deploy'}, h.deps)
    if (!result.ok) throw new Error('expected inputs')
    expect(deploySource(result, {...PARENT, DECOY: 'decoy-x'})).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/op',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      UMAMI_DOMAIN: 'metrics.example.test',
      UMAMI_APP_SECRET: 's3cret',
    })
  })
})

describe('recoveryStep', () => {
  it('names the command that fills an input, by where it is recovered from', () => {
    expect(recoveryStep('env-import', 'X')).toContain('infra vault inputs import')
    expect(recoveryStep('configure', 'X')).toContain('vault configure')
    expect(recoveryStep('host-file', 'X')).toContain('infra vault inputs recover')
    expect(recoveryStep('host-file', 'X')).toContain('infra vault inputs set X')
    expect(recoveryStep('github-variable', 'X')).toContain('infra vault inputs recover')
    expect(recoveryStep('github-variable', 'X')).toContain('infra vault inputs set X')
    expect(recoveryStep('re-entry', 'X')).toContain('infra vault inputs set X')
  })
})
