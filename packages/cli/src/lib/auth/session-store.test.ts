import type {ConfirmOutcome, HelperFailure, HelperFailureKind, ReleaseOutcome, TouchIdHelper} from './helper'
import type {PresenceRequest, SessionToken} from './session-store'
import {readFileSync} from 'node:fs'
import {join, relative, resolve} from 'node:path'
import {describe, expect, it} from 'bun:test'
import {needsLogin} from './helper'
import {createSessionStore, parseSessionToken, presenceReason, sharedSessionStore} from './session-store'

const RAW_TOKEN = 'hvs.CAESIExampleTokenValueNotReal'
const ORIGIN = 'https://vault.fro.bot'
/** The Keychain value: a versioned envelope, so the session carries the vault that issued it. */
const ENVELOPE = `{"v":1,"origin":"${ORIGIN}","token":"${RAW_TOKEN}"}`

function mustParse(raw: string): SessionToken {
  const token = parseSessionToken(raw)
  if (token === undefined) throw new Error('fixture token must parse')
  return token
}

const SESSION_TOKEN = mustParse(RAW_TOKEN)

/** The reason as plain text, so a test compares strings. */
function reasonOf(request: PresenceRequest): string {
  return presenceReason(request)
}

function refusal(kind: HelperFailureKind): {ok: false; failure: HelperFailure} {
  return {ok: false, failure: {kind, message: `refused: ${kind}`}}
}

interface Recorded {
  verb: 'store' | 'release' | 'confirm' | 'clear'
  arg?: string
}

/** A helper double. It records every call so a test can prove what was and was not asked. */
function fakeHelper(replies: {release?: ReleaseOutcome; confirm?: ConfirmOutcome; store?: ConfirmOutcome} = {}) {
  const calls: Recorded[] = []
  const helper: TouchIdHelper = {
    async ensureBuilt() {
      return {ok: true, path: '/fake/helper', built: false}
    },
    async store(token) {
      calls.push({verb: 'store', arg: token})
      return replies.store ?? {ok: true}
    },
    async release(reason) {
      calls.push({verb: 'release', arg: reason})
      return replies.release ?? {ok: true, token: ENVELOPE}
    },
    async confirm(reason) {
      calls.push({verb: 'confirm', arg: reason})
      return replies.confirm ?? {ok: true}
    },
    async clear() {
      calls.push({verb: 'clear'})
      return {ok: true}
    },
  }
  return {helper, calls}
}

describe('parseSessionToken', () => {
  it('accepts a normal token', () => {
    expect(String(parseSessionToken(RAW_TOKEN))).toBe(RAW_TOKEN)
    expect(String(parseSessionToken('s.AbCdEf0123'))).toBe('s.AbCdEf0123')
  })

  it('rejects an empty token, whitespace, control characters and non-ASCII', () => {
    for (const raw of ['', ' ', 'hvs.a b', 'hvs.a\nb', 'hvs.a\tb', 'hvs.a\u0000b', 'hvs.é', 'tok\u202Een']) {
      expect(parseSessionToken(raw)).toBeUndefined()
    }
  })

  it('rejects a token above the helper limit', () => {
    expect(parseSessionToken('a'.repeat(8192))).toBeDefined()
    expect(parseSessionToken('a'.repeat(8193))).toBeUndefined()
  })

  it('does not trim: a trailing newline is a rejection, not a quiet fix', () => {
    expect(parseSessionToken(`${RAW_TOKEN}\n`)).toBeUndefined()
  })
})

describe('presenceReason', () => {
  it('names the command and the target', () => {
    expect(reasonOf({command: 'gateway deploy', target: 'gateway'})).toBe('run infra gateway deploy on gateway')
  })

  it('names only the command when there is no target', () => {
    expect(reasonOf({command: 'login'})).toBe('run infra login')
  })

  it('removes control, line-break and bidirectional characters so the prompt cannot be spoofed', () => {
    const reason = reasonOf({command: 'vpn\ndeploy\u0007', target: 'a\u202Eb\u200Bc\r\nd'})
    expect(reason).toBe('run infra vpndeploy on abcd')
    expect(reason).not.toMatch(/[\p{Cc}\p{Cf}]/u)
  })

  it('collapses runs of spaces', () => {
    expect(reasonOf({command: 'vpn   deploy', target: '  box   one '})).toBe('run infra vpn deploy on box one')
  })

  it('caps the length at what the helper shows', () => {
    const reason = reasonOf({command: 'x'.repeat(500), target: 'y'.repeat(500)})
    expect([...reason].length).toBeLessThanOrEqual(160)
    expect(reason.endsWith('…')).toBe(true)
  })

  it('refuses a blank command, because the reason is mandatory', () => {
    expect(() => presenceReason({command: ''})).toThrow()
    expect(() => presenceReason({command: ' \n\u0007 '})).toThrow()
  })

  it('ignores a blank target', () => {
    expect(reasonOf({command: 'login', target: '  '})).toBe('run infra login')
  })
})

/** A helper whose releases wait until the test resolves them, so a clear or a save can finish in between. */
function deferredHelper(storeReply: ConfirmOutcome = {ok: true}, clearReply: ConfirmOutcome = {ok: true}) {
  const waiting: ((outcome: ReleaseOutcome) => void)[] = []
  const reasons: string[] = []
  const helper: TouchIdHelper = {
    async ensureBuilt() {
      return {ok: true, path: '/fake/helper', built: false}
    },
    async store() {
      return storeReply
    },
    release(reason) {
      reasons.push(reason)
      return new Promise<ReleaseOutcome>(resolve => waiting.push(resolve))
    },
    async confirm() {
      return {ok: true}
    },
    async clear() {
      return clearReply
    },
  }
  return {helper, reasons, answer: (index: number, outcome: ReleaseOutcome) => waiting[index]?.(outcome)}
}

describe('release', () => {
  it('returns the token only after the helper released it, and passes the reason', async () => {
    const {helper, calls} = fakeHelper()
    const outcome = await createSessionStore(helper).release({command: 'gateway deploy', target: 'gateway'})
    expect(outcome).toEqual({ok: true, token: SESSION_TOKEN, origin: ORIGIN, generation: 0})
    expect(calls).toEqual([{verb: 'release', arg: 'run infra gateway deploy on gateway'}])
  })

  it('passes each refusal through unchanged and returns no token', async () => {
    const kinds: HelperFailureKind[] = [
      'denied',
      'cancelled',
      'no-biometry',
      'no-gui-session',
      'screen-locked',
      'no-session',
      'not-trusted',
      'keychain-error',
      'build-failed',
    ]
    for (const kind of kinds) {
      const {helper} = fakeHelper({release: refusal(kind)})
      const outcome = await createSessionStore(helper).release({command: 'x'})
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.failure.kind).toBe(kind)
      expect(JSON.stringify(outcome)).not.toContain(RAW_TOKEN)
    }
  })

  const wrap = (fields: Record<string, unknown>) => JSON.stringify({v: 1, origin: ORIGIN, token: RAW_TOKEN, ...fields})

  it.each([
    ['a token with a trailing newline', wrap({token: `${RAW_TOKEN}\n`})],
    ['a token with a space', wrap({token: 'two words'})],
    ['a token with a control character', wrap({token: '\u0000'})],
    ['an empty token', wrap({token: ''})],
    ['a token that is not a string', wrap({token: 7})],
    ['no token', JSON.stringify({v: 1, origin: ORIGIN})],
    ['no origin', JSON.stringify({v: 1, token: RAW_TOKEN})],
    ['no version', JSON.stringify({origin: ORIGIN, token: RAW_TOKEN})],
    ['another version', wrap({v: 2})],
    ['a string version', wrap({v: '1'})],
    ['an extra field', wrap({extra: true})],
    ['plain HTTP', wrap({origin: 'http://vault.fro.bot'})],
    ['an origin with a path', wrap({origin: `${ORIGIN}/v1`})],
    ['an origin with a port', wrap({origin: `${ORIGIN}:8200`})],
    ['an origin with credentials', wrap({origin: 'https://user@vault.fro.bot'})],
    ['an upper-case origin', wrap({origin: 'https://VAULT.fro.bot'})],
    ['an IP origin', wrap({origin: 'https://10.0.0.1'})],
    ['an origin that is not a string', wrap({origin: 7})],
    ['JSON that is not an object', '"just a string"'],
    ['JSON null', 'null'],
    ['an array', JSON.stringify([1, ORIGIN, RAW_TOKEN])],
    ['text that is not JSON', 'not json at all'],
    ['a bare token from before origins were recorded', RAW_TOKEN],
  ])('refuses a stored item with %s, without echoing it, with `infra login` guidance', async (_name, stored) => {
    const {helper} = fakeHelper({release: {ok: true, token: stored}})
    const outcome = await createSessionStore(helper).release({command: 'x'})
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.failure.kind).toBe('session-unusable')
    expect(needsLogin(outcome.failure)).toBe(true)
    expect(outcome.failure.message).toContain('infra login')
    expect(JSON.stringify(outcome)).not.toContain(RAW_TOKEN)
  })

  it('asks the helper once per store: later releases return the same session without a prompt', async () => {
    const {helper, calls} = fakeHelper()
    const store = createSessionStore(helper)
    const first = await store.release({command: 'a', target: 'x'})
    const second = await store.release({command: 'b', target: 'y'})
    expect(calls.map(c => c.verb)).toEqual(['release'])
    expect(calls[0]?.arg).toBe('run infra a on x')
    expect(second).toEqual(first)
    expect(second).toEqual({ok: true, token: SESSION_TOKEN, origin: ORIGIN, generation: 0})
  })

  it('shares one prompt between releases that start together', async () => {
    const {helper, calls} = fakeHelper()
    const store = createSessionStore(helper)
    const outcomes = await Promise.all([store.release({command: 'a'}), store.release({command: 'b'})])
    expect(calls.map(c => c.verb)).toEqual(['release'])
    expect(outcomes.every(outcome => outcome.ok)).toBe(true)
  })

  it('does not share a session between store instances: each one stands for its own process and prompts', async () => {
    const {helper, calls} = fakeHelper()
    await createSessionStore(helper).release({command: 'a'})
    await createSessionStore(helper).release({command: 'a'})
    expect(calls.map(c => c.verb)).toEqual(['release', 'release'])
  })

  it.each([
    'denied',
    'cancelled',
    'no-biometry',
    'no-gui-session',
    'screen-locked',
    'no-session',
    'not-trusted',
  ] as const)(
    'does not cache a %s refusal: the next release asks again, and a success after it is then cached',
    async kind => {
      const calls: string[] = []
      const replies: ReleaseOutcome[] = [refusal(kind), {ok: true, token: ENVELOPE}]
      const {helper} = fakeHelper()
      const counting: TouchIdHelper = {
        ...helper,
        async release(reason) {
          calls.push(reason)
          return replies.shift() ?? {ok: true, token: ENVELOPE}
        },
      }
      const store = createSessionStore(counting)
      const refused = await store.release({command: 'a'})
      expect(refused.ok).toBe(false)
      expect((await store.release({command: 'a'})).ok).toBe(true)
      expect((await store.release({command: 'a'})).ok).toBe(true)
      expect(calls).toHaveLength(2)
    },
  )

  it('does not cache a stored item it cannot read', async () => {
    const {helper, calls} = fakeHelper({release: {ok: true, token: 'not json at all'}})
    const store = createSessionStore(helper)
    expect((await store.release({command: 'a'})).ok).toBe(false)
    expect((await store.release({command: 'a'})).ok).toBe(false)
    expect(calls.map(c => c.verb)).toEqual(['release', 'release'])
  })

  it('forgets the session when the caller says the store refused it, so the next release asks again', async () => {
    const {helper, calls} = fakeHelper()
    const store = createSessionStore(helper)
    await store.release({command: 'a'})
    store.invalidate(SESSION_TOKEN)
    await store.release({command: 'a'})
    await store.release({command: 'a'})
    expect(calls.map(c => c.verb)).toEqual(['release', 'release'])
  })

  it('keeps the session when the refused token is another one', async () => {
    const {helper, calls} = fakeHelper()
    const store = createSessionStore(helper)
    await store.release({command: 'a'})
    store.invalidate(mustParse('hvs.some-other-token'))
    await store.release({command: 'a'})
    expect(calls.map(c => c.verb)).toEqual(['release'])
  })

  it('forgets the session when a new one is saved or the item is cleared', async () => {
    const {helper, calls} = fakeHelper()
    const store = createSessionStore(helper)
    await store.release({command: 'a'})
    await store.save(SESSION_TOKEN, ORIGIN)
    await store.release({command: 'a'})
    await store.clear()
    await store.release({command: 'a'})
    expect(calls.map(c => c.verb)).toEqual(['release', 'store', 'release', 'clear', 'release'])
  })

  it('does not forget the session when a save or a clear fails: the Keychain item is as it was', async () => {
    const {helper, calls} = fakeHelper({store: refusal('keychain-error')})
    const store = createSessionStore(helper)
    await store.release({command: 'a'})
    await store.save(SESSION_TOKEN, ORIGIN)
    await store.release({command: 'a'})
    expect(calls.map(c => c.verb)).toEqual(['release', 'store'])
  })

  it('keeps the session in memory only: no file is opened and the environment is not changed', async () => {
    const before = JSON.stringify(process.env)
    const {helper} = fakeHelper()
    const store = createSessionStore(helper)
    await store.release({command: 'a'})
    await store.release({command: 'a'})
    expect(JSON.stringify(process.env)).toBe(before)
    const source = readFileSync(join(import.meta.dir, 'session-store.ts'), 'utf8')
    expect(source).not.toMatch(/node:fs|node:os|Bun\.(write|file)|writeFile|appendFile|process\.env|\.env\b/)
  })

  describe('a release still running when the session changes', () => {
    const NEW_TOKEN = 'hvs.the-session-after-the-change'
    const NEW_ENVELOPE = `{"v":1,"origin":"${ORIGIN}","token":"${NEW_TOKEN}"}`

    const changes = {
      clear: (store: ReturnType<typeof createSessionStore>) => store.clear(),
      save: (store: ReturnType<typeof createSessionStore>) => store.save(mustParse(NEW_TOKEN), ORIGIN),
    }

    it.each(['clear', 'save'] as const)(
      'does not bring back the old session after a %s: the late release fails and the next one prompts again',
      async change => {
        const {helper, reasons, answer} = deferredHelper()
        const store = createSessionStore(helper)
        const late = store.release({command: 'a'})
        await changes[change](store)
        answer(0, {ok: true, token: ENVELOPE})
        const outcome = await late
        // The late caller is refused, not handed a token for a session that was cleared or replaced.
        expect(outcome.ok).toBe(false)
        expect(!outcome.ok && outcome.failure.kind).toBe('session-changed')
        expect(JSON.stringify(outcome)).not.toContain(RAW_TOKEN)
        const next = store.release({command: 'a'})
        answer(1, {ok: true, token: NEW_ENVELOPE})
        expect(await next).toMatchObject({ok: true, token: NEW_TOKEN})
        expect(reasons).toHaveLength(2)
        // The new session is the one kept.
        expect(await store.release({command: 'a'})).toMatchObject({ok: true, token: NEW_TOKEN})
        expect(reasons).toHaveLength(2)
      },
    )

    it.each(['clear', 'save'] as const)(
      'does not let a release that starts after a %s join the one in flight',
      async change => {
        const {helper, reasons, answer} = deferredHelper()
        const store = createSessionStore(helper)
        const late = store.release({command: 'a'})
        await changes[change](store)
        const fresh = store.release({command: 'a'})
        expect(reasons).toHaveLength(2)
        answer(0, {ok: true, token: ENVELOPE})
        answer(1, {ok: true, token: NEW_ENVELOPE})
        expect((await late).ok).toBe(false)
        expect(await fresh).toMatchObject({ok: true, token: NEW_TOKEN})
        expect(await store.release({command: 'a'})).toMatchObject({ok: true, token: NEW_TOKEN})
      },
    )

    it('refuses every caller that had joined the release in flight, after one prompt', async () => {
      const {helper, reasons, answer} = deferredHelper()
      const store = createSessionStore(helper)
      const both = [store.release({command: 'a'}), store.release({command: 'b'})]
      await store.clear()
      answer(0, {ok: true, token: ENVELOPE})
      const outcomes = await Promise.all(both)
      expect(reasons).toHaveLength(1)
      expect(outcomes.map(outcome => !outcome.ok && outcome.failure.kind)).toEqual([
        'session-changed',
        'session-changed',
      ])
    })

    it.each([
      ['a clear', (store: ReturnType<typeof createSessionStore>) => store.clear(), refusal('keychain-error'), 'clear'],
      [
        'a save',
        (store: ReturnType<typeof createSessionStore>) => store.save(SESSION_TOKEN, ORIGIN),
        refusal('keychain-error'),
        'store',
      ],
    ] as const)(
      'keeps the release when %s fails: the Keychain item is as it was',
      async (_name, change, reply, verb) => {
        const {helper, answer} = deferredHelper(
          verb === 'store' ? reply : {ok: true},
          verb === 'clear' ? reply : {ok: true},
        )
        const store = createSessionStore(helper)
        const pending = store.release({command: 'a'})
        await change(store)
        answer(0, {ok: true, token: ENVELOPE})
        expect(await pending).toEqual({ok: true, token: SESSION_TOKEN, origin: ORIGIN, generation: 0})
        expect(await store.release({command: 'a'})).toEqual({
          ok: true,
          token: SESSION_TOKEN,
          origin: ORIGIN,
          generation: 0,
        })
      },
    )
  })

  describe('the generation a release carries', () => {
    it('is the generation that issued the token, for the prompt and for every later release of it', async () => {
      const {helper} = fakeHelper()
      const store = createSessionStore(helper)
      const first = await store.release({command: 'a'})
      const again = await store.release({command: 'a'})
      expect(first.ok && first.generation).toBe(store.generation())
      expect(again.ok && again.generation).toBe(store.generation())
    })

    it('moves with the session: a release after a clear carries the newer generation', async () => {
      const {helper} = fakeHelper()
      const store = createSessionStore(helper)
      const before = await store.release({command: 'a'})
      await store.clear()
      const after = await store.release({command: 'a'})
      expect(before.ok && after.ok && after.generation).toBe(before.ok ? before.generation + 1 : -1)
    })

    it('is the one the release started under, so a caller can see the session has since changed', async () => {
      const {helper} = fakeHelper()
      const store = createSessionStore(helper)
      const kept = await store.release({command: 'a'})
      await store.save(SESSION_TOKEN, ORIGIN)
      expect(kept.ok && kept.generation !== store.generation()).toBe(true)
    })
  })

  describe('generation', () => {
    it('advances when the kept session ends and only then', async () => {
      const {helper} = fakeHelper()
      const store = createSessionStore(helper)
      const start = store.generation()
      await store.release({command: 'a'})
      expect(store.generation()).toBe(start)
      store.invalidate(mustParse('hvs.some-other-token'))
      expect(store.generation()).toBe(start)
      store.invalidate(SESSION_TOKEN)
      expect(store.generation()).toBe(start + 1)
      await store.save(SESSION_TOKEN, ORIGIN)
      expect(store.generation()).toBe(start + 2)
      await store.clear()
      expect(store.generation()).toBe(start + 3)
    })

    it('does not advance when a save or a clear fails', async () => {
      const {helper} = fakeHelper({store: refusal('keychain-error')})
      const store = createSessionStore(helper)
      const start = store.generation()
      await store.save(SESSION_TOKEN, ORIGIN)
      expect(store.generation()).toBe(start)
    })
  })

  it('hands out one shared store for the process', () => {
    expect(sharedSessionStore()).toBe(sharedSessionStore())
  })

  it('does not call the helper when the command is blank', async () => {
    const {helper, calls} = fakeHelper()
    await expect(createSessionStore(helper).release({command: ''})).rejects.toThrow()
    expect(calls).toEqual([])
  })
})

describe('confirm', () => {
  it('asks the helper to confirm and releases nothing', async () => {
    const {helper, calls} = fakeHelper()
    const outcome = await createSessionStore(helper).confirm({command: 'login'})
    expect(outcome).toEqual({ok: true})
    expect(calls).toEqual([{verb: 'confirm', arg: 'run infra login'}])
  })

  it('passes a refusal through', async () => {
    const {helper} = fakeHelper({confirm: refusal('no-gui-session')})
    const outcome = await createSessionStore(helper).confirm({command: 'login'})
    expect(outcome.ok === false && outcome.failure.kind).toBe('no-gui-session')
  })
})

describe('save and clear', () => {
  it('stores the parsed token and its origin through the helper as one versioned envelope', async () => {
    const {helper, calls} = fakeHelper()
    expect(await createSessionStore(helper).save(SESSION_TOKEN, ORIGIN)).toEqual({ok: true})
    expect(calls).toEqual([{verb: 'store', arg: ENVELOPE}])
  })

  it('writes an envelope that is printable ASCII with no spaces and fits the helper limit, and reads back as written', async () => {
    const {helper, calls} = fakeHelper()
    await createSessionStore(helper).save(SESSION_TOKEN, ORIGIN)
    const stored = calls[0]?.arg ?? ''
    expect(stored).toMatch(/^[\u0021-\u007E]+$/)
    expect(stored.length).toBeLessThanOrEqual(8192)
    const {helper: reading} = fakeHelper({release: {ok: true, token: stored}})
    expect(await createSessionStore(reading).release({command: 'x'})).toEqual({
      ok: true,
      token: SESSION_TOKEN,
      origin: ORIGIN,
      generation: 0,
    })
  })

  it('round-trips a token that contains a quote and a backslash', async () => {
    const token = mustParse(String.raw`hvs.a"b\c`)
    const {helper, calls} = fakeHelper()
    await createSessionStore(helper).save(token, ORIGIN)
    const {helper: reading} = fakeHelper({release: {ok: true, token: calls[0]?.arg ?? ''}})
    expect(await createSessionStore(reading).release({command: 'x'})).toMatchObject({ok: true, token})
  })

  it('refuses a session that does not fit the helper limit, without calling the helper', async () => {
    const {helper, calls} = fakeHelper()
    const outcome = await createSessionStore(helper).save(mustParse('a'.repeat(8192)), ORIGIN)
    expect(outcome.ok === false && outcome.failure.kind).toBe('usage')
    expect(calls).toEqual([])
  })

  it.each(['http://vault.fro.bot', 'https://vault.fro.bot/v1', 'vault.fro.bot', '', 'https://VAULT.fro.bot'])(
    'refuses to record the origin %j, without calling the helper',
    async origin => {
      const {helper, calls} = fakeHelper()
      const outcome = await createSessionStore(helper).save(SESSION_TOKEN, origin)
      expect(outcome.ok === false && outcome.failure.kind).toBe('usage')
      expect(calls).toEqual([])
    },
  )

  it('reports a failed store, and the caller keeps the old session', async () => {
    const {helper} = fakeHelper({store: refusal('keychain-error')})
    const outcome = await createSessionStore(helper).save(SESSION_TOKEN, ORIGIN)
    expect(outcome.ok === false && outcome.failure.kind).toBe('keychain-error')
  })

  it('clear delegates', async () => {
    const {helper, calls} = fakeHelper()
    expect(await createSessionStore(helper).clear()).toEqual({ok: true})
    expect(calls).toEqual([{verb: 'clear'}])
  })
})

describe('the helper is the only way to the stored session', () => {
  const ROOT = resolve(import.meta.dir, '..', '..', '..', '..', '..')
  const SCAN_DIRS = ['packages/cli/src', 'packages/cli/scripts', 'packages/shared', 'apps']

  function sourceFiles(): string[] {
    const files: string[] = []
    for (const dir of SCAN_DIRS) {
      for (const file of new Bun.Glob('**/*.ts').scanSync({cwd: join(ROOT, dir), absolute: true})) {
        if (file.includes('node_modules') || /\.test\.ts$/.test(file)) continue
        files.push(file)
      }
    }
    return files
  }

  it('no non-test source reads the Keychain directly', () => {
    const offenders = sourceFiles()
      .filter(file =>
        /find-generic-password|dump-keychain|SecItemCopyMatching|infra-session-/.test(readFileSync(file, 'utf8')),
      )
      .map(file => relative(ROOT, file))
    expect(offenders).toEqual([])
  })
})
