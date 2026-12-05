import type {ConfirmOutcome, HelperFailure, HelperFailureKind, ReleaseOutcome, TouchIdHelper} from './helper'
import type {PresenceRequest, SessionToken} from './session-store'
import {readFileSync} from 'node:fs'
import {join, relative, resolve} from 'node:path'
import {describe, expect, it} from 'bun:test'
import {createSessionStore, parseSessionToken, presenceReason} from './session-store'

const RAW_TOKEN = 'hvs.CAESIExampleTokenValueNotReal'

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
      return replies.release ?? {ok: true, token: RAW_TOKEN}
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

describe('release', () => {
  it('returns the token only after the helper released it, and passes the reason', async () => {
    const {helper, calls} = fakeHelper()
    const outcome = await createSessionStore(helper).release({command: 'gateway deploy', target: 'gateway'})
    expect(outcome).toEqual({ok: true, token: SESSION_TOKEN})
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

  it('refuses a release whose token is malformed, without echoing it', async () => {
    for (const bad of [`${RAW_TOKEN}\n`, 'two words', '\u0000']) {
      const {helper} = fakeHelper({release: {ok: true, token: bad}})
      const outcome = await createSessionStore(helper).release({command: 'x'})
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.failure.kind).toBe('helper-error')
      expect(JSON.stringify(outcome)).not.toContain(bad.trim() || 'never')
    }
  })

  it('keeps no copy: every release asks the helper again', async () => {
    const {helper, calls} = fakeHelper()
    const store = createSessionStore(helper)
    await store.release({command: 'a'})
    await store.release({command: 'b'})
    expect(calls.map(c => c.verb)).toEqual(['release', 'release'])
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
  it('stores the parsed token through the helper', async () => {
    const {helper, calls} = fakeHelper()
    expect(await createSessionStore(helper).save(SESSION_TOKEN)).toEqual({ok: true})
    expect(calls).toEqual([{verb: 'store', arg: RAW_TOKEN}])
  })

  it('reports a failed store, and the caller keeps the old session', async () => {
    const {helper} = fakeHelper({store: refusal('keychain-error')})
    const outcome = await createSessionStore(helper).save(SESSION_TOKEN)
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
