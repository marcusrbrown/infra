import type {TouchIdHelper} from './helper'
import {copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterAll, beforeAll, describe, expect, it} from 'bun:test'
import {createTouchIdHelper, HELPER_EXIT} from './helper'

/**
 * Runs the real Swift helper against a TEMPORARY keychain, with a test build in which an environment variable
 * stands in for the Touch ID verdict. It never prompts, never reads the user's keychains and never touches the
 * production build's verbs: the production binary is only built and inspected.
 *
 * macOS only. Everywhere else, and wherever the Command Line Tools are missing, the suite is skipped with a reason.
 */

function tool(argv: string[]): boolean {
  try {
    return Bun.spawnSync(argv, {stdout: 'ignore', stderr: 'ignore'}).exitCode === 0
  } catch {
    return false
  }
}

const SKIP_REASON =
  process.platform === 'darwin'
    ? tool(['xcrun', '--find', 'swiftc'])
      ? Bun.which('codesign') === null || Bun.which('security') === null
        ? 'codesign or security is not available'
        : ''
      : 'swiftc is not available (install the Xcode Command Line Tools)'
    : 'the Touch ID helper builds and runs on macOS only'

if (SKIP_REASON !== '') console.warn(`Skipping the keychain tests: ${SKIP_REASON}.`)

interface Run {
  exitCode: number
  stdout: string
  stderr: string
}

async function run(argv: string[], options: {env?: Record<string, string>; stdin?: string} = {}): Promise<Run> {
  const proc = Bun.spawn(argv, {
    env: options.env ?? {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? ''},
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return {exitCode, stdout, stderr}
}

async function searchList(): Promise<string[]> {
  const {stdout} = await run(['security', 'list-keychains', '-d', 'user'])
  return stdout
    .split('\n')
    .map(line => line.trim().replaceAll('"', ''))
    .filter(line => line !== '')
}

/** The Keychain item name of a helper build: a hash of its own bytes. Pinned here and in main.swift. */
function serviceNameOf(binary: string): string {
  const hash = new Bun.CryptoHasher('sha256').update(readFileSync(binary)).digest('hex')
  return `infra-session-${hash.slice(0, 16)}`
}

const READER_SOURCE = String.raw`
import Foundation
import Security
SecKeychainSetUserInteractionAllowed(false)
var kc: SecKeychain?
SecKeychainOpen(CommandLine.arguments[1], &kc)
let service = CommandLine.arguments[2]
let base: [String: Any] = [
  kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
  kSecAttrAccount as String: "operator", kSecMatchSearchList as String: [kc!],
]
var query = base
query[kSecReturnData as String] = true
query[kSecMatchLimit as String] = kSecMatchLimitOne
var result: CFTypeRef?
let status = SecItemCopyMatching(query as CFDictionary, &result)
print(status == errSecSuccess ? "READ-OK" : "read status=\(status)")
print("delete status=\(SecItemDelete(base as CFDictionary))")
`

/**
 * Creates items the way another application would: an ACL trusting only the planter, plus any extra paths.
 *   planter add <keychain> <service> <value> [trusted path...]   planter read|delete <keychain> <service>
 */
const PLANTER_SOURCE = String.raw`
import Foundation
import Security
SecKeychainSetUserInteractionAllowed(false)
let args = CommandLine.arguments
var kc: SecKeychain?
SecKeychainOpen(args[2], &kc)
let base: [String: Any] = [
  kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: args[3],
  kSecAttrAccount as String: "operator", kSecMatchSearchList as String: [kc!],
]
switch args[1] {
case "add":
  var apps: [SecTrustedApplication] = []
  for path in [nil] + args.dropFirst(5).map({ Optional($0) }) {
    var app: SecTrustedApplication?
    SecTrustedApplicationCreateFromPath(path, &app)
    apps.append(app!)
  }
  var access: SecAccess?
  SecAccessCreate("planted" as CFString, apps as CFArray, &access)
  var query = base
  query[kSecMatchSearchList as String] = nil
  query[kSecUseKeychain as String] = kc!
  query[kSecValueData as String] = Data(args[4].utf8)
  query[kSecAttrAccess as String] = access!
  exit(SecItemAdd(query as CFDictionary, nil) == errSecSuccess ? 0 : 1)
case "read":
  var query = base
  query[kSecReturnData as String] = true
  var result: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &result)
  print(status == errSecSuccess ? String(data: result as! Data, encoding: .utf8)! : "status=\(status)")
default:
  print("delete status=\(SecItemDelete(base as CFDictionary))")
}
`

describe.skipIf(SKIP_REASON !== '')(`Touch ID helper against a temporary keychain (${SKIP_REASON || 'macOS'})`, () => {
  const TOKEN = 'hvs.keychain-test-token-not-real'
  let work = ''
  let keychain = ''
  let otherKeychain = ''
  let testBinary = ''
  let productionBinary = ''
  let originalSearchList: string[] = []

  function wrapper(testEnv: Record<string, string> = {}): TouchIdHelper {
    return createTouchIdHelper({
      variant: 'test',
      cacheRoot: join(work, 'cache'),
      env: {PATH: process.env.PATH, HOME: process.env.HOME},
      testEnv: {INFRA_TEST_KEYCHAIN: keychain, INFRA_TEST_PREFLIGHT: 'ok', ...testEnv},
    })
  }

  function rawEnv(testEnv: Record<string, string> = {}): Record<string, string> {
    return {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '',
      INFRA_TEST_KEYCHAIN: keychain,
      INFRA_TEST_PREFLIGHT: 'ok',
      ...testEnv,
    }
  }

  /** The item's access-control section from `security dump-keychain`, which never decrypts the value. */
  async function aclOf(service: string): Promise<string> {
    const {stdout} = await run(['security', 'dump-keychain', '-a', keychain])
    const block = stdout.split(/^keychain: /m).find(candidate => candidate.includes(`"svce"<blob>="${service}"`))
    if (block === undefined) throw new Error(`no item named ${service}`)
    return block.slice(block.indexOf('access:'))
  }

  /** Attributes only: asks the system whether an item of that name exists, and never decrypts it. */
  async function itemExists(service: string): Promise<boolean> {
    return (await run(['security', 'find-generic-password', '-s', service, keychain])).exitCode === 0
  }

  /** Builds and ad-hoc signs the planter once. */
  async function buildPlanter(): Promise<string> {
    const binary = join(work, 'planter')
    if (existsSync(binary)) return binary
    const source = join(work, 'planter.swift')
    writeFileSync(source, PLANTER_SOURCE)
    const env = {PATH: process.env.PATH ?? '/usr/bin', HOME: process.env.HOME ?? ''}
    const compiled = await run(['swiftc', '-suppress-warnings', '-O', source, '-o', binary, '-framework', 'Security'], {
      env,
    })
    if (compiled.exitCode !== 0) throw new Error(compiled.stderr)
    const signed = await run(['codesign', '--force', '--sign', '-', '--identifier', 'dev.mrbrown.test-planter', binary])
    if (signed.exitCode !== 0) throw new Error(signed.stderr)
    return binary
  }

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'infra-kc-'))
    originalSearchList = await searchList()
    keychain = join(work, 'helper-test.keychain-db')
    otherKeychain = join(work, 'helper-test-other.keychain-db')
    for (const file of [keychain, otherKeychain]) {
      for (const argv of [
        ['security', 'create-keychain', '-p', 'testpw', file],
        ['security', 'set-keychain-settings', '-t', '3600', file],
        ['security', 'unlock-keychain', '-p', 'testpw', file],
      ]) {
        const result = await run(argv)
        if (result.exitCode !== 0) throw new Error(`${argv[1]} failed: ${result.stderr}`)
      }
    }
    // `create-keychain` adds the file to the user's search list. The helper opens it by path, so put the list back now.
    await run(['security', 'list-keychains', '-d', 'user', '-s', ...originalSearchList])

    const test = await wrapper().ensureBuilt()
    if (!test.ok) throw new Error(test.failure.message)
    testBinary = test.path
    const production = await createTouchIdHelper({cacheRoot: join(work, 'cache')}).ensureBuilt()
    if (!production.ok) throw new Error(production.failure.message)
    productionBinary = production.path
  }, 240_000)

  afterAll(async () => {
    for (const file of [keychain, otherKeychain]) {
      if (file !== '') await run(['security', 'delete-keychain', file])
    }
    if (originalSearchList.length > 0) {
      await run(['security', 'list-keychains', '-d', 'user', '-s', ...originalSearchList])
    }
    if (work !== '') rmSync(work, {recursive: true, force: true})
  })

  it('leaves the user keychain search list as it was and never lists the temporary keychain', async () => {
    expect(await searchList()).toEqual(originalSearchList)
  })

  describe('production build', () => {
    it('is ad-hoc signed', async () => {
      const {stderr} = await run(['codesign', '-dvv', productionBinary])
      expect(stderr).toContain('Signature=adhoc')
      expect(stderr).toContain('Identifier=dev.mrbrown.infra-touchid-helper')
    })

    it('compiles out every test hook, which the test build keeps', () => {
      const hooks = [
        'INFRA_TEST_AUTH',
        'INFRA_TEST_KEYCHAIN',
        'INFRA_TEST_PREFLIGHT',
        'INFRA_TEST_FAIL_WRITE',
        'INFRA_TEST_REMOVE_BEFORE_WRITE',
      ]
      const production = readFileSync(productionBinary).toString('latin1')
      const test = readFileSync(testBinary).toString('latin1')
      for (const name of hooks) {
        expect(production).not.toContain(name)
        expect(test).toContain(name)
      }
      expect(production).not.toContain('write forced to fail')
      expect(production).not.toContain('test build')
      // The graphic-access check is linked into the one that ships.
      expect(production).toContain('SessionGetInfo')
    })

    it('has no preflight verb', () => {
      const production = readFileSync(productionBinary).toString('latin1')
      expect(production).not.toContain('preflight takes no arguments')
      expect(readFileSync(testBinary).toString('latin1')).toContain('preflight takes no arguments')
    })
  })

  describe('store and release', () => {
    it('round-trips the exact token bytes after an approved prompt, with no trailing newline', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      expect(await approved.store(TOKEN)).toEqual({ok: true})
      expect(await approved.release('run infra keychain test')).toEqual({ok: true, token: TOKEN})
    })

    it('replaces the stored session on a second store', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await approved.store('hvs.first')
      await approved.store('hvs.second')
      expect(await approved.release('run infra keychain test')).toEqual({ok: true, token: 'hvs.second'})
      await approved.store(TOKEN)
    })

    it('keeps the old session when the replacement write fails', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await approved.store('hvs.old')
      const failing = wrapper({INFRA_TEST_AUTH: 'approve', INFRA_TEST_FAIL_WRITE: '1'})
      const outcome = await failing.store('hvs.new')
      expect(outcome.ok === false && outcome.failure.kind).toBe('keychain-error')
      expect(await approved.release('run infra keychain test')).toEqual({ok: true, token: 'hvs.old'})
      await approved.store(TOKEN)
    })

    it('a failed first write leaves no session', async () => {
      await wrapper().clear()
      const failing = wrapper({INFRA_TEST_AUTH: 'approve', INFRA_TEST_FAIL_WRITE: '1'})
      expect((await failing.store('hvs.new')).ok).toBe(false)
      const outcome = await failing.release('run infra keychain test')
      expect(outcome.ok === false && outcome.failure.kind).toBe('no-session')
    })

    it('updates in place without changing the ACL', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await wrapper().clear()
      await approved.store('hvs.first')
      const service = serviceNameOf(testBinary)
      const before = await aclOf(service)
      // Exactly one trusted application, the helper itself.
      expect(before).toContain('applications (1):')
      expect(before).toContain(testBinary)

      await approved.store('hvs.second')
      await approved.store('hvs.third')
      expect(await aclOf(service)).toBe(before)
      expect(await approved.release('run infra keychain test')).toEqual({ok: true, token: 'hvs.third'})
      await approved.store(TOKEN)
    })

    it('refuses to overwrite an item whose ACL does not trust this build', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await approved.clear()
      const service = serviceNameOf(testBinary)
      // An item of the same name that another binary created, with an ACL that trusts only that binary.
      const planter = await buildPlanter()
      expect((await run([planter, 'add', keychain, service, 'foreign-value'])).exitCode).toBe(0)
      const before = await aclOf(service)

      const raw = await run([testBinary, 'store'], {env: rawEnv(), stdin: 'hvs.intruder'})
      expect(raw.exitCode).toBe(HELPER_EXIT.notTrusted)
      const outcome = await approved.store('hvs.intruder')
      expect(outcome.ok === false && outcome.failure.kind).toBe('not-trusted')

      // Neither the value nor the ACL changed.
      expect((await run([planter, 'read', keychain, service])).stdout.trim()).toBe('foreign-value')
      expect(await aclOf(service)).toBe(before)
      await run([planter, 'delete', keychain, service])
      await approved.clear()
    })

    it('refuses an item that trusts this build and another application', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await approved.clear()
      const service = serviceNameOf(testBinary)
      const planter = await buildPlanter()
      expect((await run([planter, 'add', keychain, service, 'shared-value', testBinary])).exitCode).toBe(0)
      const outcome = await approved.store('hvs.intruder')
      expect(outcome.ok === false && outcome.failure.kind).toBe('not-trusted')
      expect((await run([planter, 'read', keychain, service])).stdout.trim()).toBe('shared-value')
      await run([planter, 'delete', keychain, service])
    })

    describe('a replacement write only ever updates the item that was inspected', () => {
      const ours = 'hvs.ours'
      const planted = 'planted-value'

      // The same item name in two keychains, as a default search list can hold it: one the helper made and one
      // another binary planted. `order` is the search order the helper sees.
      async function plantTwoMatches(order: 'ours-first' | 'planted-first') {
        const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
        const service = serviceNameOf(testBinary)
        const planter = await buildPlanter()
        await run([planter, 'delete', otherKeychain, service])
        await approved.clear()
        await approved.store(ours)
        expect((await run([planter, 'add', otherKeychain, service, planted])).exitCode).toBe(0)
        const both = order === 'ours-first' ? `${keychain}:${otherKeychain}` : `${otherKeychain}:${keychain}`
        return {approved, service, planter, both}
      }

      for (const order of ['ours-first', 'planted-first'] as const) {
        it(`refuses with exit 22 and changes neither item (${order})`, async () => {
          const {approved, service, planter, both} = await plantTwoMatches(order)
          const aclBefore = await aclOf(service)
          const raw = await run([testBinary, 'store'], {
            env: rawEnv({INFRA_TEST_KEYCHAIN: both}),
            stdin: 'hvs.intruder',
          })
          expect(raw.exitCode).toBe(HELPER_EXIT.notTrusted)

          expect((await run([planter, 'read', otherKeychain, service])).stdout.trim()).toBe(planted)
          expect(await approved.release('run infra keychain test')).toEqual({ok: true, token: ours})
          expect(await aclOf(service)).toBe(aclBefore)
          await run([planter, 'delete', otherKeychain, service])
        })
      }
    })

    it('fails closed, with no add, when the inspected item disappears before the write', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await approved.clear()
      await approved.store('hvs.old')
      const racing = wrapper({INFRA_TEST_AUTH: 'approve', INFRA_TEST_REMOVE_BEFORE_WRITE: '1'})
      const outcome = await racing.store('hvs.new')
      expect(outcome.ok).toBe(false)
      const after = await approved.release('run infra keychain test')
      expect(after.ok === false && after.failure.kind).toBe('no-session')
      await approved.store(TOKEN)
    })

    it('releases nothing when the prompt is denied or cancelled', async () => {
      await wrapper({INFRA_TEST_AUTH: 'approve'}).store(TOKEN)
      const denied = await wrapper({INFRA_TEST_AUTH: 'deny'}).release('run infra keychain test')
      const cancelled = await wrapper({INFRA_TEST_AUTH: 'cancel'}).release('run infra keychain test')
      expect(denied.ok === false && denied.failure.kind).toBe('denied')
      expect(cancelled.ok === false && cancelled.failure.kind).toBe('cancelled')

      const raw = await run([testBinary, 'release', '--reason', 'x'], {env: rawEnv({INFRA_TEST_AUTH: 'deny'})})
      expect(raw.exitCode).toBe(HELPER_EXIT.denied)
      expect(raw.stdout).toBe('')
    })

    it('confirm releases nothing', async () => {
      const raw = await run([testBinary, 'confirm', '--reason', 'run infra login'], {
        env: rawEnv({INFRA_TEST_AUTH: 'approve'}),
      })
      expect(raw.exitCode).toBe(0)
      expect(raw.stdout).toBe('')
      const denied = await wrapper({INFRA_TEST_AUTH: 'deny'}).confirm('run infra login')
      expect(denied.ok === false && denied.failure.kind).toBe('denied')
    })
  })

  describe('arguments', () => {
    it('requires a reason for release and confirm', async () => {
      for (const argv of [
        ['release'],
        ['confirm'],
        ['release', '--reason'],
        ['release', '--reason', ''],
        ['confirm', '--reason', '   '],
        ['confirm', '--reason', '\u0007'],
        ['release', '--reason', 'x', 'extra'],
        ['release', 'x'],
      ]) {
        const result = await run([testBinary, ...argv], {env: rawEnv({INFRA_TEST_AUTH: 'approve'})})
        expect(result.exitCode).toBe(HELPER_EXIT.usage)
        expect(result.stdout).toBe('')
      }
    })

    it('rejects no verb, an unknown verb and stray arguments', async () => {
      for (const argv of [[], ['frobnicate'], ['store', 'x'], ['clear', 'x']]) {
        const result = await run([testBinary, ...argv], {env: rawEnv(), stdin: TOKEN})
        expect(result.exitCode).toBe(HELPER_EXIT.usage)
      }
    })

    it('rejects an empty token on stdin', async () => {
      const result = await run([testBinary, 'store'], {env: rawEnv(), stdin: ''})
      expect(result.exitCode).toBe(HELPER_EXIT.usage)
    })
  })

  describe('refusals come before any prompt', () => {
    // INFRA_TEST_AUTH is deliberately unset in these. If the helper consulted the verdict first, it would exit 2.
    const refusals = [
      ['no-gui-session', HELPER_EXIT.noGuiSession],
      ['screen-locked', HELPER_EXIT.screenLocked],
      ['no-biometry', HELPER_EXIT.noBiometry],
    ] as const

    for (const [forced, exitCode] of refusals) {
      it(`${forced}: release and confirm exit ${exitCode} with no output, ahead of the verdict`, async () => {
        const helper = wrapper({INFRA_TEST_PREFLIGHT: forced})
        await wrapper({INFRA_TEST_AUTH: 'approve'}).store(TOKEN)
        for (const verb of ['release', 'confirm']) {
          const raw = await run([testBinary, verb, '--reason', 'run infra x'], {
            env: rawEnv({INFRA_TEST_PREFLIGHT: forced}),
          })
          expect(raw.exitCode).toBe(exitCode)
          expect(raw.stdout).toBe('')
        }
        const release = await helper.release('run infra x')
        const confirm = await helper.confirm('run infra x')
        expect(release.ok === false && release.failure.kind).toBe(forced)
        expect(confirm.ok === false && confirm.failure.kind).toBe(forced)
      })
    }

    it('treats an SSH connection variable as a refusal, from the real check', async () => {
      const result = await run([testBinary, 'preflight'], {env: rawEnv({SSH_CONNECTION: '10.0.0.1 5000 10.0.0.2 22'})})
      expect(result.exitCode).toBe(HELPER_EXIT.noGuiSession)
      expect(result.stderr).toContain('no-gui-session')
    })

    it('reports the real preflight without prompting or touching the keychain', async () => {
      const result = await run([testBinary, 'preflight'], {env: {PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? ''}})
      // Whatever this machine and session allow: one presence code, and never a prompt or a keychain error.
      expect([0, HELPER_EXIT.noBiometry, HELPER_EXIT.noGuiSession, HELPER_EXIT.screenLocked]).toContain(result.exitCode)
      expect(result.stdout).toBe('')
    })

    it('rejects an unknown forced preflight value', async () => {
      const result = await run([testBinary, 'confirm', '--reason', 'x'], {env: rawEnv({INFRA_TEST_PREFLIGHT: 'maybe'})})
      expect(result.exitCode).toBe(HELPER_EXIT.usage)
    })
  })

  describe('no session', () => {
    it('release with nothing stored reports no-session without reaching the prompt', async () => {
      await wrapper().clear()
      // No verdict is set: reaching the prompt would exit 2.
      const raw = await run([testBinary, 'release', '--reason', 'run infra x'], {env: rawEnv()})
      expect(raw.exitCode).toBe(HELPER_EXIT.notFound)
      expect(raw.stdout).toBe('')
      const outcome = await wrapper({INFRA_TEST_AUTH: 'approve'}).release('run infra x')
      expect(outcome.ok === false && outcome.failure.kind).toBe('no-session')
    })

    it('clear is idempotent and removes the session', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await approved.store(TOKEN)
      expect(await approved.clear()).toEqual({ok: true})
      expect(await approved.clear()).toEqual({ok: true})
      const outcome = await approved.release('run infra x')
      expect(outcome.ok === false && outcome.failure.kind).toBe('no-session')
    })
  })

  it('a test build refuses every keychain verb without an explicit temporary keychain', async () => {
    // confirm is left out on purpose: it never reads or writes the keychain.
    for (const argv of [['store'], ['clear'], ['release', '--reason', 'x']]) {
      const env = {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME ?? '',
        INFRA_TEST_AUTH: 'approve',
        INFRA_TEST_PREFLIGHT: 'ok',
      }
      const result = await run([testBinary, ...argv], {env, stdin: TOKEN})
      expect(result.exitCode).toBe(HELPER_EXIT.usage)
      expect(result.stderr).toContain('INFRA_TEST_KEYCHAIN')
    }
  })

  describe('a rebuilt helper', () => {
    it('names its item after a hash of its own bytes', async () => {
      await wrapper({INFRA_TEST_AUTH: 'approve'}).store(TOKEN)
      expect(await itemExists(serviceNameOf(testBinary))).toBe(true)
    })

    it('starts with no session, and never reads, replaces or deletes the old build’s item', async () => {
      const approved = wrapper({INFRA_TEST_AUTH: 'approve'})
      await approved.store(TOKEN)
      const oldService = serviceNameOf(testBinary)

      // A different build: same code, another signature identifier, so other bytes and another cdhash.
      const rebuilt = join(work, 'rebuilt-helper')
      copyFileSync(testBinary, rebuilt)
      expect(
        (await run(['codesign', '--force', '--sign', '-', '--identifier', 'dev.mrbrown.rebuilt', rebuilt])).exitCode,
      ).toBe(0)
      const newService = serviceNameOf(rebuilt)
      expect(newService).not.toBe(oldService)

      const env = rawEnv({INFRA_TEST_AUTH: 'approve'})
      // It sees no session, because the item name differs.
      const release = await run([rebuilt, 'release', '--reason', 'run infra x'], {env})
      expect(release.exitCode).toBe(HELPER_EXIT.notFound)
      expect(release.stdout).toBe('')

      // Its own clear and store never touch the old item.
      expect((await run([rebuilt, 'clear'], {env})).exitCode).toBe(0)
      expect(await itemExists(oldService)).toBe(true)
      expect((await run([rebuilt, 'store'], {env, stdin: 'hvs.rebuilt'})).exitCode).toBe(0)
      expect(await itemExists(newService)).toBe(true)
      expect(await itemExists(oldService)).toBe(true)

      // Each build still reads only its own.
      expect((await run([rebuilt, 'release', '--reason', 'x'], {env})).stdout).toBe('hvs.rebuilt')
      expect(await approved.release('run infra x')).toEqual({ok: true, token: TOKEN})
      await run([rebuilt, 'clear'], {env})
    })

    it('shows why the name carries the hash: another signed binary can neither read nor delete the item', async () => {
      await wrapper({INFRA_TEST_AUTH: 'approve'}).store(TOKEN)
      const source = join(work, 'reader.swift')
      const reader = join(work, 'reader')
      writeFileSync(source, READER_SOURCE)
      const compiled = await run(
        ['swiftc', '-suppress-warnings', '-O', source, '-o', reader, '-framework', 'Security'],
        {
          env: {PATH: process.env.PATH ?? '/usr/bin', HOME: process.env.HOME ?? ''},
        },
      )
      expect(compiled.exitCode).toBe(0)
      expect(
        (await run(['codesign', '--force', '--sign', '-', '--identifier', 'dev.mrbrown.test-reader', reader])).exitCode,
      ).toBe(0)

      const outcome = await run([reader, keychain, serviceNameOf(testBinary)])
      expect(outcome.stdout).not.toContain('READ-OK')
      expect(outcome.stdout).not.toContain(TOKEN)
      expect(outcome.stdout).toMatch(/read status=-\d+/)
      expect(outcome.stdout).toMatch(/delete status=-\d+/)
      // The delete attempt did not remove it.
      expect(await itemExists(serviceNameOf(testBinary))).toBe(true)
      expect(await wrapper({INFRA_TEST_AUTH: 'approve'}).release('run infra x')).toEqual({ok: true, token: TOKEN})
    })
  })
})
