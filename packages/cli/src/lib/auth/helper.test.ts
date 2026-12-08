import type {HelperFailureKind, SpawnOptions, SpawnResult} from './helper'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename, join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'
import {
  createTouchIdHelper,
  HELPER_EXIT,
  helperBuildKey,
  isBunTestRun,
  isPresenceRefusal,
  needsLogin,
  resolveHelperSourcePath,
  TEST_HOOKS_FLAG,
  UNDER_BUN_TEST_ENV,
} from './helper'

// The helper never runs for real here: every process goes through an injected spawn.

const SOURCE = 'let answer = 42\n'
const TOKEN = 'hvs.CAESIExampleTokenValueNotReal'

interface Call {
  argv: string[]
  options: SpawnOptions
}

type Reply = Partial<SpawnResult> | Error

/**
 * A spawn that behaves like swiftc and codesign (swiftc writes the file named after `-o`) and answers helper
 * invocations from `onHelper`.
 */
function makeSpawn(onHelper: (call: Call) => Reply = () => ({})) {
  const calls: Call[] = []
  const spawn = async (argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> => {
    const call = {argv: [...argv], options}
    calls.push(call)
    const [program] = call.argv
    let reply: Reply = {}
    if (program === 'swiftc') {
      const output = call.argv[call.argv.indexOf('-o') + 1] ?? ''
      writeFileSync(output, 'fake helper binary')
    } else if (program !== 'codesign') {
      reply = onHelper(call)
    }
    if (reply instanceof Error) throw reply
    return {exitCode: 0, stdout: '', stderr: '', timedOut: false, ...reply}
  }
  return {spawn, calls, helperCalls: () => calls.filter(c => c.argv[0] !== 'swiftc' && c.argv[0] !== 'codesign')}
}

let cacheRoot: string

beforeEach(() => {
  cacheRoot = mkdtempSync(join(tmpdir(), 'infra-helper-test-'))
})

afterEach(() => {
  rmSync(cacheRoot, {recursive: true, force: true})
})

function newHelper(onHelper?: (call: Call) => Reply, extra: {source?: string; platform?: NodeJS.Platform} = {}) {
  const fake = makeSpawn(onHelper)
  const helper = createTouchIdHelper({
    platform: extra.platform ?? 'darwin',
    spawn: fake.spawn,
    cacheRoot,
    readSource: () => extra.source ?? SOURCE,
    env: {PATH: '/usr/bin', HOME: '/Users/op', USER: 'op', SECRET_THING: 'must-not-leak', INFRA_TEST_AUTH: 'approve'},
  })
  return {helper, ...fake}
}

describe('release', () => {
  it('returns the token only when the helper exits 0 and prints it', async () => {
    const {helper, helperCalls} = newHelper(() => ({stdout: TOKEN}))
    const outcome = await helper.release('infra gateway deploy')
    expect(outcome).toEqual({ok: true, token: TOKEN})
    expect(helperCalls()).toHaveLength(1)
  })

  it('treats exit 0 with an empty stdout as a failure, not a release', async () => {
    const {helper} = newHelper(() => ({stdout: ''}))
    const outcome = await helper.release('infra gateway deploy')
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.failure.kind).toBe('helper-error')
  })

  it('returns no token on any refusal, even if the helper printed something', async () => {
    const {helper} = newHelper(() => ({exitCode: HELPER_EXIT.denied, stdout: TOKEN}))
    const outcome = await helper.release('infra gateway deploy')
    expect(outcome.ok).toBe(false)
    expect(JSON.stringify(outcome)).not.toContain(TOKEN)
  })

  it('passes the reason as the --reason argument and the token never in argv', async () => {
    const {helper, helperCalls} = newHelper(() => ({stdout: TOKEN}))
    await helper.release('infra vpn deploy (lightsail)')
    const [call] = helperCalls()
    expect(call?.argv.slice(1)).toEqual(['release', '--reason', 'infra vpn deploy (lightsail)'])
  })

  it('refuses an empty or blank reason without starting the helper', async () => {
    const {helper, calls} = newHelper()
    for (const reason of ['', '   ', '\n']) {
      const outcome = await helper.release(reason)
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.failure.kind).toBe('usage')
    }
    expect(calls).toHaveLength(0)
  })
})

describe('confirm', () => {
  it('returns no secret on success, whatever the helper printed', async () => {
    const {helper, helperCalls} = newHelper(() => ({stdout: TOKEN}))
    const outcome = await helper.confirm('infra login')
    expect(outcome).toEqual({ok: true})
    expect(helperCalls()[0]?.argv.slice(1)).toEqual(['confirm', '--reason', 'infra login'])
  })

  it('requires a reason', async () => {
    const {helper, calls} = newHelper()
    const outcome = await helper.confirm('')
    expect(outcome.ok).toBe(false)
    expect(calls).toHaveLength(0)
  })
})

describe('exit codes map to distinct refusals', () => {
  const cases: [number, HelperFailureKind][] = [
    [HELPER_EXIT.usage, 'usage'],
    [HELPER_EXIT.denied, 'denied'],
    [HELPER_EXIT.cancelled, 'cancelled'],
    [HELPER_EXIT.noBiometry, 'no-biometry'],
    [HELPER_EXIT.noGuiSession, 'no-gui-session'],
    [HELPER_EXIT.screenLocked, 'screen-locked'],
    [HELPER_EXIT.other, 'helper-error'],
    [HELPER_EXIT.notFound, 'no-session'],
    [HELPER_EXIT.keychain, 'keychain-error'],
    [HELPER_EXIT.notTrusted, 'not-trusted'],
  ]

  it('pins the exit codes the helper uses', () => {
    expect(HELPER_EXIT).toEqual({
      ok: 0,
      usage: 2,
      denied: 10,
      cancelled: 11,
      noBiometry: 12,
      noGuiSession: 13,
      screenLocked: 14,
      other: 19,
      notFound: 20,
      keychain: 21,
      notTrusted: 22,
    })
  })

  for (const [exitCode, kind] of cases) {
    it(`exit ${exitCode} is ${kind}, for release and confirm`, async () => {
      const {helper} = newHelper(() => ({exitCode, stderr: `infra-touchid-helper: ${kind}: detail\n`}))
      for (const outcome of [await helper.release('infra x'), await helper.confirm('infra x')]) {
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) {
          expect(outcome.failure.kind).toBe(kind)
          expect(outcome.failure.message.length).toBeGreaterThan(0)
        }
      }
    })
  }

  it('gives every refusal its own message', async () => {
    const messages = new Set<string>()
    for (const [exitCode] of cases) {
      const {helper} = newHelper(() => ({exitCode}))
      const outcome = await helper.confirm('infra x')
      if (!outcome.ok) messages.add(outcome.failure.message)
    }
    expect(messages.size).toBe(cases.length)
  })

  it('names the Mac desktop in the no-gui-session message', async () => {
    const {helper} = newHelper(() => ({exitCode: HELPER_EXIT.noGuiSession}))
    const outcome = await helper.confirm('infra x')
    expect(outcome.ok === false && outcome.failure.message).toContain('SSH')
  })

  it('classifies presence refusals and login-needed failures', async () => {
    const kindOf = async (exitCode: number) => {
      const {helper} = newHelper(() => ({exitCode}))
      const outcome = await helper.confirm('infra x')
      if (outcome.ok) throw new Error('expected a failure')
      return outcome.failure
    }
    for (const code of [10, 11, 12, 13, 14]) expect(isPresenceRefusal(await kindOf(code))).toBe(true)
    for (const code of [2, 19, 20, 21, 22]) expect(isPresenceRefusal(await kindOf(code))).toBe(false)
    expect(needsLogin(await kindOf(20))).toBe(true)
    expect(needsLogin(await kindOf(22))).toBe(true)
    expect(needsLogin(await kindOf(10))).toBe(false)
  })

  it('reports an unknown exit code, a signal and a timeout as distinct failures', async () => {
    const unknown = await newHelper(() => ({exitCode: 77})).helper.confirm('infra x')
    const signal = await newHelper(() => ({exitCode: null})).helper.confirm('infra x')
    const timeout = await newHelper(() => ({exitCode: null, timedOut: true})).helper.confirm('infra x')
    expect(unknown.ok === false && unknown.failure.kind).toBe('helper-error')
    expect(unknown.ok === false && unknown.failure.message).toContain('77')
    expect(signal.ok === false && signal.failure.kind).toBe('helper-error')
    expect(timeout.ok === false && timeout.failure.kind).toBe('timed-out')
  })

  it('reports a helper that cannot start', async () => {
    const {helper} = newHelper(() => new Error('spawn EACCES'))
    const outcome = await helper.confirm('infra x')
    expect(outcome.ok === false && outcome.failure.kind).toBe('helper-error')
  })
})

describe('store and clear', () => {
  it('sends the token on stdin and never in argv or the environment', async () => {
    const {helper, helperCalls} = newHelper()
    const outcome = await helper.store(TOKEN)
    expect(outcome).toEqual({ok: true})
    const [call] = helperCalls()
    expect(call?.argv.slice(1)).toEqual(['store'])
    expect(call?.options.stdin).toBe(TOKEN)
    expect(JSON.stringify(call?.argv)).not.toContain(TOKEN)
    expect(JSON.stringify(call?.options.env)).not.toContain(TOKEN)
  })

  it('refuses an empty token without starting the helper', async () => {
    const {helper, calls} = newHelper()
    const outcome = await helper.store('  ')
    expect(outcome.ok === false && outcome.failure.kind).toBe('usage')
    expect(calls).toHaveLength(0)
  })

  it('maps a keychain failure on store and surfaces the helper line', async () => {
    const {helper} = newHelper(() => ({
      exitCode: HELPER_EXIT.keychain,
      stderr: 'infra-touchid-helper: keychain-error: SecItemAdd failed (-25308)\n',
    }))
    const outcome = await helper.store(TOKEN)
    expect(outcome.ok === false && outcome.failure.kind).toBe('keychain-error')
    expect(outcome.ok === false && outcome.failure.message).toContain('-25308')
  })

  it('clear takes no arguments', async () => {
    const {helper, helperCalls} = newHelper()
    expect(await helper.clear()).toEqual({ok: true})
    expect(helperCalls()[0]?.argv.slice(1)).toEqual(['clear'])
  })
})

describe('child environment', () => {
  it('is hermetic and passes the SSH signals through for the helper to see', async () => {
    const fake = makeSpawn(() => ({stdout: TOKEN}))
    const helper = createTouchIdHelper({
      platform: 'darwin',
      spawn: fake.spawn,
      cacheRoot,
      readSource: () => SOURCE,
      env: {
        PATH: '/usr/bin',
        HOME: '/Users/op',
        USER: 'op',
        SSH_CONNECTION: '10.0.0.1 5000 10.0.0.2 22',
        SSH_AUTH_SOCK: '/tmp/agent',
        DIGITALOCEAN_ACCESS_TOKEN: 'leak-me-not',
        INFRA_TEST_AUTH: 'approve',
      },
    })
    await helper.release('infra x')
    const env = fake.helperCalls()[0]?.options.env
    expect(env).toEqual({HOME: '/Users/op', USER: 'op', SSH_CONNECTION: '10.0.0.1 5000 10.0.0.2 22'})
  })

  it('carries the override environment only on the test variant', async () => {
    const fake = makeSpawn(() => ({stdout: TOKEN}))
    const helper = createTouchIdHelper({
      platform: 'darwin',
      spawn: fake.spawn,
      cacheRoot,
      readSource: () => SOURCE,
      env: {HOME: '/Users/op'},
      variant: 'test',
      testEnv: {INFRA_TEST_AUTH: 'approve', INFRA_TEST_KEYCHAIN: '/tmp/kc'},
    })
    await helper.release('infra x')
    expect(fake.helperCalls()[0]?.options.env).toEqual({
      HOME: '/Users/op',
      INFRA_TEST_AUTH: 'approve',
      INFRA_TEST_KEYCHAIN: '/tmp/kc',
    })
  })
})

describe('build on first use', () => {
  it('compiles with swiftc, signs ad hoc, caches under the source hash, and reuses the cache', async () => {
    const {helper, calls, helperCalls} = newHelper(() => ({stdout: TOKEN}))

    expect((await helper.release('infra x')).ok).toBe(true)
    const swiftc = calls.find(c => c.argv[0] === 'swiftc')
    const codesign = calls.find(c => c.argv[0] === 'codesign')
    expect(swiftc).toBeDefined()
    expect(swiftc?.argv).toContain('-framework')
    expect(swiftc?.argv).toContain('LocalAuthentication')
    expect(codesign?.argv.slice(0, 4)).toEqual(['codesign', '--force', '--sign', '-'])

    const key = helperBuildKey(SOURCE, 'production')
    const binary = join(cacheRoot, key, 'infra-touchid-helper')
    expect(existsSync(binary)).toBe(true)
    expect(helperCalls()[0]?.argv[0]).toBe(binary)
    // No staging directory is left behind.
    expect(readdirSync(cacheRoot)).toEqual([key])

    // A second call (and a second wrapper over the same cache) builds nothing.
    await helper.release('infra x')
    const second = newHelper(() => ({stdout: TOKEN}))
    expect((await second.helper.release('infra x')).ok).toBe(true)
    expect(calls.filter(c => c.argv[0] === 'swiftc')).toHaveLength(1)
    expect(second.calls.filter(c => c.argv[0] === 'swiftc')).toHaveLength(0)
  })

  it('builds the compiled text, from a staging copy', async () => {
    const seen: string[] = []
    const fake = makeSpawn()
    const spawn = async (argv: readonly string[], options: SpawnOptions) => {
      if (argv[0] === 'swiftc') seen.push(readFileSync(String(argv.find(a => a.endsWith('main.swift'))), 'utf8'))
      return fake.spawn(argv, options)
    }
    const helper = createTouchIdHelper({platform: 'darwin', spawn, cacheRoot, readSource: () => SOURCE, env: {}})
    await helper.ensureBuilt()
    expect(seen).toEqual([SOURCE])
  })

  it('rebuilds into a new directory when the source changes and never touches the old build', async () => {
    const first = newHelper(() => ({stdout: TOKEN}), {source: 'let v = 1\n'})
    await first.helper.release('infra x')
    const oldKey = helperBuildKey('let v = 1\n', 'production')
    const oldBinary = join(cacheRoot, oldKey, 'infra-touchid-helper')
    const before = readFileSync(oldBinary)

    const second = newHelper(() => ({stdout: TOKEN}), {source: 'let v = 2\n'})
    await second.helper.release('infra x')
    const newKey = helperBuildKey('let v = 2\n', 'production')

    expect(newKey).not.toBe(oldKey)
    expect(second.calls.filter(c => c.argv[0] === 'swiftc')).toHaveLength(1)
    expect(second.helperCalls()[0]?.argv[0]).toBe(join(cacheRoot, newKey, 'infra-touchid-helper'))
    expect(existsSync(oldBinary)).toBe(true)
    expect(readFileSync(oldBinary).equals(before)).toBe(true)
    expect(readdirSync(cacheRoot).toSorted()).toEqual([newKey, oldKey].toSorted())
  })

  it('gives a failed compile a clear Command Line Tools message and runs no helper verb', async () => {
    const calls: string[][] = []
    const helper = createTouchIdHelper({
      platform: 'darwin',
      cacheRoot,
      readSource: () => SOURCE,
      env: {},
      spawn: async argv => {
        calls.push([...argv])
        return {exitCode: 1, stdout: '', stderr: 'xcode-select: note: no developer tools were found', timedOut: false}
      },
    })
    const outcome = await helper.release('infra x')
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.failure.kind).toBe('build-failed')
      expect(outcome.failure.message).toContain('xcode-select --install')
      expect(outcome.failure.message).toContain('no developer tools')
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[0]).toBe('swiftc')
    // Nothing half-built stays in the cache.
    expect(readdirSync(cacheRoot)).toEqual([])
  })

  it('gives a missing swiftc the same message', async () => {
    const helper = createTouchIdHelper({
      platform: 'darwin',
      cacheRoot,
      readSource: () => SOURCE,
      env: {},
      spawn: async () => {
        throw new Error('ENOENT: swiftc')
      },
    })
    const outcome = await helper.ensureBuilt()
    expect(outcome.ok === false && outcome.failure.kind).toBe('build-failed')
    expect(outcome.ok === false && outcome.failure.message).toContain('Command Line Tools')
    expect(readdirSync(cacheRoot)).toEqual([])
  })

  it('retries a failed build on the next call', async () => {
    let attempts = 0
    const fake = makeSpawn()
    const helper = createTouchIdHelper({
      platform: 'darwin',
      cacheRoot,
      readSource: () => SOURCE,
      env: {},
      spawn: async (argv, options) => {
        if (argv[0] === 'swiftc' && attempts++ === 0) return {exitCode: 1, stdout: '', stderr: 'boom', timedOut: false}
        return fake.spawn(argv, options)
      },
    })
    expect((await helper.ensureBuilt()).ok).toBe(false)
    expect((await helper.ensureBuilt()).ok).toBe(true)
  })

  it('fails with a source-missing message when the source cannot be read', async () => {
    const calls: string[] = []
    const helper = createTouchIdHelper({
      platform: 'darwin',
      cacheRoot,
      readSource: () => {
        throw new Error('ENOENT')
      },
      env: {},
      spawn: async argv => {
        calls.push(String(argv[0]))
        return {exitCode: 0, stdout: '', stderr: '', timedOut: false}
      },
    })
    const outcome = await helper.ensureBuilt()
    expect(outcome.ok === false && outcome.failure.kind).toBe('build-failed')
    expect(calls).toEqual([])
  })

  it('refuses everywhere except macOS before spawning anything', async () => {
    const {helper, calls} = newHelper(undefined, {platform: 'linux'})
    for (const outcome of [
      await helper.release('infra x'),
      await helper.confirm('infra x'),
      await helper.store(TOKEN),
    ]) {
      expect(outcome.ok === false && outcome.failure.kind).toBe('unsupported-platform')
    }
    expect(calls).toHaveLength(0)
    expect(existsSync(cacheRoot) && readdirSync(cacheRoot)).toEqual([])
  })
})

describe('production build excludes the test hooks', () => {
  it('compiles production without the hook flag and the test variant with it', async () => {
    const production = newHelper()
    await production.helper.ensureBuilt()
    const productionSwiftc = production.calls.find(c => c.argv[0] === 'swiftc')?.argv ?? []
    expect(productionSwiftc).not.toContain('-D')
    expect(productionSwiftc.join(' ')).not.toContain(TEST_HOOKS_FLAG)

    const testRoot = join(cacheRoot, 'test-variant')
    mkdirSync(testRoot)
    const fake = makeSpawn()
    const testHelper = createTouchIdHelper({
      platform: 'darwin',
      spawn: fake.spawn,
      cacheRoot: testRoot,
      readSource: () => SOURCE,
      env: {},
      variant: 'test',
      testEnv: {},
    })
    await testHelper.ensureBuilt()
    const testSwiftc = fake.calls.find(c => c.argv[0] === 'swiftc')?.argv ?? []
    expect(testSwiftc.join(' ')).toContain(`-D ${TEST_HOOKS_FLAG}`)
  })

  it('keeps the two variants apart in the cache and under different names', () => {
    expect(helperBuildKey(SOURCE, 'production')).not.toBe(helperBuildKey(SOURCE, 'test'))
  })

  it('builds the production variant by default, under the production name', async () => {
    const {helper, calls} = newHelper()
    await helper.ensureBuilt()
    const argv = calls.find(c => c.argv[0] === 'swiftc')?.argv ?? []
    expect(basename(argv[argv.indexOf('-o') + 1] ?? '')).toBe('infra-touchid-helper')
  })
})

describe('the shipped Swift source', () => {
  const sourcePath = resolveHelperSourcePath()

  it('is found in the repo checkout', () => {
    expect(sourcePath).toBeDefined()
    expect(sourcePath?.endsWith(join('native', 'touchid-helper', 'main.swift'))).toBe(true)
  })

  const source = sourcePath === undefined ? '' : readFileSync(sourcePath, 'utf8')

  it('mentions the test-hook names only inside guarded regions', () => {
    let guarded = false
    const offenders: string[] = []
    for (const [index, line] of source.split('\n').entries()) {
      const trimmed = line.trim()
      if (trimmed === `#if ${TEST_HOOKS_FLAG}`) {
        guarded = true
      } else if (guarded && (trimmed === '#endif' || trimmed === '#else')) {
        guarded = false
      } else if (!guarded && line.includes('INFRA_TEST')) {
        offenders.push(`${index + 1}: ${trimmed}`)
      } else if (trimmed.startsWith('#if') && guarded) {
        offenders.push(`${index + 1}: nested conditional inside the guarded region`)
      }
    }
    expect(guarded).toBe(false)
    expect(offenders).toEqual([])
  })

  it('declares the exit codes the wrapper maps', () => {
    const declared = new Map<string, number>()
    for (const match of source.matchAll(/^\s*case (\w+) = (\d+)\s*(?:\/\/.*)?$/gm)) {
      declared.set(match[1] ?? '', Number(match[2]))
    }
    const swiftNames: Record<string, keyof typeof HELPER_EXIT> = {
      usage: 'usage',
      denied: 'denied',
      cancelled: 'cancelled',
      noBiometry: 'noBiometry',
      noGUI: 'noGuiSession',
      screenLocked: 'screenLocked',
      other: 'other',
      notFound: 'notFound',
      keychain: 'keychain',
      notTrusted: 'notTrusted',
    }
    for (const [swiftName, tsName] of Object.entries(swiftNames)) {
      expect(declared.get(swiftName)).toBe(HELPER_EXIT[tsName])
    }
  })

  it('checks the caller security session for graphic access', () => {
    expect(source).toContain('SessionGetInfo(callerSecuritySession')
    expect(source).toContain('.sessionHasGraphicAccess')
    expect(source).toContain('SSH_CONNECTION')
  })

  it('runs the presence refusals before the prompt in both prompting verbs', () => {
    for (const verb of ['release', 'confirm']) {
      const start = source.indexOf(`case "${verb}":`)
      const body = source.slice(start, source.indexOf('case "', start + 1))
      expect(start).toBeGreaterThan(-1)
      expect(body.indexOf('requirePresenceAllowed()')).toBeGreaterThan(-1)
      expect(body.indexOf('requirePresenceAllowed()')).toBeLessThan(body.indexOf('requireTouch(reason:'))
    }
  })

  it('has no password fallback', () => {
    expect(source).toContain('localizedFallbackTitle = ""')
    expect(source).not.toContain('deviceOwnerAuthentication,')
    expect(source).not.toContain('.deviceOwnerAuthentication)')
  })
})

describe('the fail-safe against running the real helper under bun test', () => {
  const verbs = {
    store: (helper: ReturnType<typeof createTouchIdHelper>) => helper.store(TOKEN),
    release: (helper: ReturnType<typeof createTouchIdHelper>) => helper.release('infra x'),
    confirm: (helper: ReturnType<typeof createTouchIdHelper>) => helper.confirm('infra x'),
    clear: (helper: ReturnType<typeof createTouchIdHelper>) => helper.clear(),
  }

  for (const [verb, call] of Object.entries(verbs)) {
    it(`refuses ${verb} with the real spawn, builds nothing and starts nothing`, async () => {
      const helper = createTouchIdHelper({platform: 'darwin', cacheRoot, readSource: () => SOURCE, env: {}})
      await expect(call(helper)).rejects.toThrow('not run under bun test')
      expect(readdirSync(cacheRoot)).toEqual([])
    })
  }

  it('lets an injected spawn through, because it cannot reach the real helper', async () => {
    const {helper} = newHelper(() => ({stdout: TOKEN}))
    expect(await helper.release('infra x')).toEqual({ok: true, token: TOKEN})
  })

  it('detects a test run by the marker or by a test entry point, and not otherwise', () => {
    expect(isBunTestRun({[UNDER_BUN_TEST_ENV]: '1'}, '/repo/dist/cli.js')).toBe(true)
    expect(isBunTestRun({[UNDER_BUN_TEST_ENV]: '1', NODE_ENV: 'production'}, '/repo/src/cli.ts')).toBe(true)
    expect(isBunTestRun({NODE_ENV: 'production'}, '/repo/src/foo.test.ts')).toBe(true)
    expect(isBunTestRun({}, '/repo/src/foo.spec.mjs')).toBe(true)
    expect(isBunTestRun({}, '/repo/dist/cli.js')).toBe(false)
    expect(isBunTestRun({NODE_ENV: 'production'}, '/repo/src/cli.ts')).toBe(false)
  })

  it('does not take NODE_ENV=test for a test run: a real CLI entry with it and no marker is not one', () => {
    expect(isBunTestRun({NODE_ENV: 'test'}, '/repo/dist/cli.js')).toBe(false)
    expect(isBunTestRun({NODE_ENV: 'test'}, '/repo/packages/cli/src/cli.ts')).toBe(false)
    // Only the exact marker value counts, so a stray variable cannot switch the real CLI off.
    expect(isBunTestRun({[UNDER_BUN_TEST_ENV]: ''}, '/repo/dist/cli.js')).toBe(false)
    expect(isBunTestRun({[UNDER_BUN_TEST_ENV]: '0'}, '/repo/dist/cli.js')).toBe(false)
  })

  it('has the preload set the marker for this process, so test children inherit it', () => {
    expect(process.env[UNDER_BUN_TEST_ENV]).toBe('1')
  })
})
