import type {SpawnOptions, SpawnResult} from './auth/helper'
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createTouchIdHelper} from './auth/helper'
import {resetSharedSessionStore} from './auth/session-store'
import {certHostsOn} from './cert-hosts-fixture'
import {openLocalDeployIdentity} from './local-deploy-identity'
import {fakeEnvelope, fakeStore} from './vault/__fixtures__/fakes'

/**
 * The default wiring, as `umami deploy --local` runs it: no session is passed, so the preflight and the deploy both open
 * through `sharedSessionStore()`. Only the process boundary is replaced (the helper's `spawn`, the store's `fetch`, the
 * key generator), so nothing here reaches the Keychain, Touch ID or a host.
 */

const SOURCE = 'let answer = 42\n'
const env = {
  VAULT_HOST: 'vault.example.test',
  UMAMI_DOMAIN: 'h.example.test',
  PATH: '/usr/bin:/bin',
  HOME: '/home/op',
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'infra-identity-wiring-'))
})
afterEach(() => {
  resetSharedSessionStore()
  rmSync(root, {recursive: true, force: true})
})

function installFakeHelper() {
  const verbs: string[] = []
  const spawn = async (argv: readonly string[], _options: SpawnOptions): Promise<SpawnResult> => {
    const [program = ''] = argv
    if (program === 'swiftc') {
      writeFileSync(argv[argv.indexOf('-o') + 1] ?? '', 'fake helper binary')
      return {exitCode: 0, stdout: '', stderr: '', timedOut: false}
    }
    if (program === 'codesign') return {exitCode: 0, stdout: '', stderr: '', timedOut: false}
    const verb = argv[1] ?? ''
    verbs.push(verb)
    return {exitCode: 0, stdout: verb === 'release' ? fakeEnvelope() : '', stderr: '', timedOut: false}
  }
  const helper = createTouchIdHelper({platform: 'darwin', spawn, cacheRoot: root, readSource: () => SOURCE, env})
  resetSharedSessionStore(helper)
  return {prompts: () => verbs.filter(verb => verb === 'release').length}
}

const keygen = async (path: string) => {
  writeFileSync(path, 'fake private key\n', {mode: 0o600})
  writeFileSync(`${path}.pub`, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x\n')
  return {ok: true}
}

describe('a local deploy signs twice and asks for Touch ID once', () => {
  it('signs a separate certificate for the cursor preflight and for the deploy, with one prompt', async () => {
    const helper = installFakeHelper()
    const store = fakeStore({
      'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAA'}}},
    })
    const directories: string[] = []
    const serials = ['1001', '1002']
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      {
        flags: certHostsOn('umami'),
        env,
        ssh: {flags: certHostsOn('umami'), env, root, keygen, client: {env, fetch: store.fetch}},
        readCursor: async request => {
          if (request.access.directory !== undefined) directories.push(request.access.directory)
          return 's=0a1b2c;i=1f4'
        },
        describe: async () => ({serial: serials.shift() ?? '?', keyId: 'infra-operator-test'}),
        log: () => undefined,
      },
    )
    expect(store.calls.filter(call => call.path === 'ssh/sign/operator')).toHaveLength(2)
    expect(helper.prompts()).toBe(1)
    // The deploy's certificate is a different directory (and so a different signing, hence serial) from the preflight's.
    const deployDirectory = identity.apply({}).INFRA_SSH_CERT_DIR
    expect(directories).toHaveLength(1)
    expect(deployDirectory).toBeDefined()
    expect(directories[0]).not.toBe(deployDirectory)
    // `describe` is read once, on the deploy's certificate: the first serial it hands out is the deploy's.
    expect(identity.serial).toBe('1001')
    expect(existsSync(directories[0] ?? '')).toBe(false)
    identity.cleanup()
    expect(existsSync(deployDirectory ?? '')).toBe(false)
  })
})
