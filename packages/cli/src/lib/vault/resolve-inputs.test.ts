import {parseInputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {describe, expect, it} from 'bun:test'

import {fakeKv} from './__fixtures__/kv'
import {createTransport} from './client'
import {loadInputManifest} from './input-manifest'
import {resolveCommandInputs} from './resolve-inputs'

const manifest = parseInputManifest({
  version: 1,
  records: {
    'config/hosts': {readers: ['operator', 'status']},
    'shared/cliproxy-management': {readers: ['operator']},
    'umami/deploy': {readers: ['operator', 'ci:umami']},
    'umami/provision': {readers: ['operator']},
  },
  inputs: {
    UMAMI_DOMAIN: {record: 'config/hosts', requirement: 'derived', recovery: 'configure', uses: ['deploy:umami']},
    UMAMI_APP_SECRET: {record: 'umami/deploy', requirement: 'required', recovery: 'env-import', uses: ['deploy:umami']},
    UMAMI_SSH_KEY: {record: 'umami/deploy', requirement: 'optional', recovery: 'env-import', uses: ['deploy:umami']},
    CLIPROXY_MANAGEMENT_KEY: {
      record: 'shared/cliproxy-management',
      requirement: 'required',
      recovery: 'env-import',
      uses: ['deploy:umami', 'daily:cliproxy'],
    },
    UMAMI_SSH_KEY_NAME: {
      record: 'umami/provision',
      requirement: 'optional',
      recovery: 'env-import',
      uses: ['provision:umami'],
    },
    UMAMI_IMAGE: {record: null, requirement: 'derived', recovery: 'ci-only', uses: ['deploy:umami']},
  },
})

function apiFor(kv: ReturnType<typeof fakeKv>) {
  const request = createTransport({origin: 'https://vault.example.test', fetch: kv.fetch})
  return (method: 'GET' | 'PUT', path: string, body?: unknown) => request(method, path, {token: 'tok', body})
}

describe('resolveCommandInputs: one command, its declared names, one session', () => {
  it('reads each record the command declares once and returns exactly the declared names', async () => {
    const kv = fakeKv({
      records: {
        'config/hosts': {UMAMI_DOMAIN: 'metrics.example.test', GATEWAY_HOST: 'gateway.example.test'},
        'umami/deploy': {UMAMI_APP_SECRET: 's3', UMAMI_SSH_KEY: 'key', UNDECLARED: 'x'},
        'shared/cliproxy-management': {CLIPROXY_MANAGEMENT_KEY: 'mgmt'},
        'umami/provision': {UMAMI_SSH_KEY_NAME: 'decoy'},
      },
    })
    const result = await resolveCommandInputs(manifest, 'deploy:umami', apiFor(kv))
    expect(result).toEqual({
      ok: true,
      values: {
        CLIPROXY_MANAGEMENT_KEY: 'mgmt',
        UMAMI_APP_SECRET: 's3',
        UMAMI_DOMAIN: 'metrics.example.test',
        UMAMI_SSH_KEY: 'key',
      },
      missing: {required: [], optional: []},
      notFromStore: ['UMAMI_IMAGE'],
    })
    expect(kv.reads.toSorted()).toEqual(['config/hosts', 'shared/cliproxy-management', 'umami/deploy'])
  })

  it('names a missing required input and a missing optional one, never a value', async () => {
    const kv = fakeKv({records: {'config/hosts': {UMAMI_DOMAIN: 'metrics.example.test'}, 'umami/deploy': {X: 'y'}}})
    const result = await resolveCommandInputs(manifest, 'deploy:umami', apiFor(kv))
    expect(result).toMatchObject({
      ok: true,
      missing: {required: ['CLIPROXY_MANAGEMENT_KEY', 'UMAMI_APP_SECRET'], optional: ['UMAMI_SSH_KEY']},
    })
    expect(JSON.stringify(result)).not.toContain('"y"')
  })

  it('treats an empty field as missing', async () => {
    const kv = fakeKv({
      records: {'config/hosts': {UMAMI_DOMAIN: ''}, 'umami/deploy': {UMAMI_APP_SECRET: '  '}},
    })
    const result = await resolveCommandInputs(manifest, 'deploy:umami', apiFor(kv))
    expect(result).toMatchObject({
      ok: true,
      missing: {required: expect.arrayContaining(['UMAMI_APP_SECRET', 'UMAMI_DOMAIN'])},
    })
  })

  it('stops at a refused or unreachable store, naming the record and the next step', async () => {
    const denied = await resolveCommandInputs(manifest, 'deploy:umami', apiFor(fakeKv({denied: ['umami/deploy']})))
    expect(denied).toMatchObject({ok: false, reason: 'denied', record: 'umami/deploy'})
    expect((denied as {message: string}).message).toContain('infra login')

    const sealed = fakeKv()
    sealed.state.seal = 'sealed'
    const down = await resolveCommandInputs(manifest, 'deploy:umami', apiFor(sealed))
    expect(down).toMatchObject({ok: false, reason: 'unexpected'})
    expect((down as {message: string}).message).toContain('infra vault status')
  })

  it('resolves another command from the same manifest without touching the records it does not declare', async () => {
    const kv = fakeKv({records: {'umami/provision': {UMAMI_SSH_KEY_NAME: 'fro-bot-umami'}}})
    expect(await resolveCommandInputs(manifest, 'provision:umami', apiFor(kv))).toMatchObject({
      ok: true,
      values: {UMAMI_SSH_KEY_NAME: 'fro-bot-umami'},
    })
    expect(kv.reads).toEqual(['umami/provision'])
  })

  it('returns nothing, and reads nothing, for a command the manifest does not know', async () => {
    const kv = fakeKv()
    expect(await resolveCommandInputs(manifest, 'deploy:nowhere', apiFor(kv))).toEqual({
      ok: true,
      values: {},
      missing: {required: [], optional: []},
      notFromStore: [],
    })
    expect(kv.reads).toEqual([])
  })

  it('works on the checked-in manifest: gateway deploy needs the host, the shared VPC record and its own record', async () => {
    const kv = fakeKv()
    await resolveCommandInputs(loadInputManifest(), 'deploy:gateway', apiFor(kv))
    expect(kv.reads.toSorted()).toEqual(['config/hosts', 'gateway/deploy', 'shared/gateway-vpc'])
  })
})
