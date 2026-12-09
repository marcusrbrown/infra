import type {SpawnOptions, SpawnResult} from '../auth/helper'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createTouchIdHelper} from '../auth/helper'
import {resetSharedSessionStore, sharedSessionStore} from '../auth/session-store'
import {certHostsOn} from '../cert-hosts-fixture'
import {openSshAccess} from '../ssh-identity'
import {fakeEnvelope, fakeStore} from './__fixtures__/fakes'
import {openSession} from './client'

/**
 * The default wiring: no test passes `session`, so every open goes through `sharedSessionStore()`, the one a command gets.
 * Only the process boundary is replaced. The real helper wrapper runs over a fake `spawn` (the same seam `helper.test.ts`
 * uses), so nothing here can reach the Keychain or Touch ID, and the wrapper's own refusal under `bun test` is not
 * bypassed.
 */

const SOURCE = 'let answer = 42\n'
const env = {VAULT_HOST: 'vault.example.test', PATH: '/usr/bin:/bin', HOME: '/home/op'}

let cacheRoot: string
beforeEach(() => {
  cacheRoot = mkdtempSync(join(tmpdir(), 'infra-wiring-test-'))
})
afterEach(() => {
  resetSharedSessionStore()
  rmSync(cacheRoot, {recursive: true, force: true})
})

/** swiftc and codesign are stubs; a helper verb is answered from the envelope. Every `release` is one Touch ID prompt. */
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
  const helper = createTouchIdHelper({platform: 'darwin', spawn, cacheRoot, readSource: () => SOURCE, env})
  resetSharedSessionStore(helper)
  return {prompts: () => verbs.filter(verb => verb === 'release').length, verbs}
}

describe('the default session wiring', () => {
  it('hands every caller the same store', () => {
    installFakeHelper()
    expect(sharedSessionStore()).toBe(sharedSessionStore())
  })

  it('asks for Touch ID once across repeated opens that pass no session', async () => {
    const helper = installFakeHelper()
    const store = fakeStore({})
    for (const command of ['a', 'b', 'c']) {
      const opened = await openSession({tier: 'operator', command}, {env, fetch: store.fetch})
      expect(opened.ok).toBe(true)
    }
    expect(helper.prompts()).toBe(1)
    expect(store.renewals).toHaveLength(1)
  })

  it('asks once across certificate sessions opened through openSshAccess with no injected session', async () => {
    const helper = installFakeHelper()
    const store = fakeStore({
      'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: 'ssh-ed25519-cert-v01@openssh.com AAAA'}}},
    })
    const keygen = async (path: string) => {
      writeFileSync(path, 'fake private key\n', {mode: 0o600})
      writeFileSync(
        `${path}.pub`,
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x\n',
      )
      return {ok: true}
    }
    for (let index = 0; index < 3; index += 1) {
      const opened = await openSshAccess(
        {app: 'umami', tier: 'operator', command: 'cert-cutover rotate-deploy-key'},
        {flags: certHostsOn('umami'), env, root: cacheRoot, keygen, client: {env, fetch: store.fetch}},
      )
      expect(opened.ok).toBe(true)
      if (opened.ok) opened.access.cleanup()
    }
    expect(store.calls.filter(call => call.path === 'ssh/sign/operator')).toHaveLength(3)
    expect(helper.prompts()).toBe(1)
  })

  it('prompts again after the store refuses the kept token', async () => {
    const helper = installFakeHelper()
    const store = fakeStore({'GET kv/data/config/hosts': {status: 403}})
    const opened = await openSession({tier: 'operator', command: 'a'}, {env, fetch: store.fetch})
    if (!opened.ok || opened.session.kind !== 'store') throw new Error('expected a store session')
    await opened.session.api('GET', 'kv/data/config/hosts')
    await openSession({tier: 'operator', command: 'a'}, {env, fetch: store.fetch})
    expect(helper.prompts()).toBe(2)
  })
})
