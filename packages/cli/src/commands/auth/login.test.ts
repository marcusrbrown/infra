import type {FetchFn} from '../../lib/vault/client'
import type {CallbackListener, CallbackResult, ListenerOptions} from './callback-listener'
import type {LoginDeps} from './login'

import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  fakeSessionStore,
  fakeStore,
  forbiddenFetch,
  refusal,
  type FakeSessionOptions,
  type RouteHandler,
} from '../../lib/vault/__fixtures__/fakes'
import {
  failRecordWrites,
  lockRecord,
  putRecord,
  recordText,
  unlockRecord,
} from '../../lib/vault/__fixtures__/session-record'
import {createBrowserOpener, loginAction, REDIRECT_URI, runLogin} from './login'

const NEW_TOKEN = 'hvs.freshly-issued-operator-token-0001'
const AUTH_URL = 'https://vault.example.test/dex/auth?client_id=openbao&state=state-abc&code_challenge=xyz'
const MFA_REQUIREMENT = {
  mfa_request_id: 'request-1',
  mfa_constraints: {oidc: {any: [{type: 'totp', id: 'method-1', uses_passcode: true}]}},
}
const ISSUED = {
  auth: {client_token: NEW_TOKEN, accessor: 'acc-1', policies: ['default', 'operator'], lease_duration: 3600},
}

interface Options {
  routes?: Record<string, RouteHandler>
  session?: FakeSessionOptions
  callback?: (url: string) => CallbackResult | undefined
  code?: string | undefined
  isTty?: boolean
  env?: Record<string, string>
  listenThrows?: boolean
  openReturns?: boolean
  /** What a revoke-self of a token issued in error answers. Default 204. */
  cleanupRevoke?: {status: number} | 'unreachable'
}

function harness(options: Options = {}) {
  const store = fakeStore({
    'POST auth/oidc/oidc/auth_url': {status: 200, body: {data: {auth_url: AUTH_URL}}},
    'GET auth/oidc/oidc/callback': {status: 200, body: {auth: {mfa_requirement: MFA_REQUIREMENT}}},
    'POST sys/mfa/validate': {status: 200, body: ISSUED},
    'POST auth/token/revoke-self': () => {
      if (options.cleanupRevoke === 'unreachable') throw new Error('connection reset')
      return options.cleanupRevoke ?? {status: 204}
    },
    ...options.routes,
  })
  const session = fakeSessionStore(options.session)
  const opened: string[] = []
  const prompts: string[] = []
  const listenerCalls: ListenerOptions[] = []
  const events: string[] = []
  const armed: string[] = []
  let closed = 0
  let resolveCallback: (result: CallbackResult) => void = () => {}
  const listen = (listenerOptions: ListenerOptions): CallbackListener => {
    listenerCalls.push(listenerOptions)
    if (options.listenThrows === true) throw new Error('EADDRINUSE')
    const pending = new Promise<CallbackResult>(resolve => {
      resolveCallback = resolve
    })
    return {
      port: listenerOptions.port,
      arm: state => {
        events.push('arm')
        armed.push(state)
      },
      wait: () => pending,
      close: () => {
        closed += 1
      },
    }
  }
  const deps: LoginDeps = {
    env: {VAULT_HOST: 'vault.example.test', ...options.env},
    fetch: store.fetch,
    session: session.store,
    isTty: options.isTty ?? true,
    listen,
    promptCode: async message => {
      prompts.push(message)
      return 'code' in options ? options.code : '123456'
    },
    openBrowser: async url => {
      events.push('open')
      opened.push(url)
      const answer = options.callback?.(url) ?? {
        kind: 'callback' as const,
        state: new URL(url).searchParams.get('state'),
        code: 'dex-code-1',
        error: null,
      }
      resolveCallback(answer)
      return options.openReturns ?? true
    },
    callbackTimeoutMs: 1000,
  }
  return {deps, store, session, opened, prompts, listenerCalls, events, armed, closed: () => closed}
}

describe('runLogin', () => {
  it('confirms first, signs in through the browser and the code, and stores the token only through the helper', async () => {
    const h = harness()
    const result = await runLogin(h.deps)
    expect(result.ok).toBe(true)
    expect(h.session.calls).toEqual(['confirm', 'save'])
    expect(h.session.reasons).toEqual(['login'])
    expect(h.session.saved).toEqual([NEW_TOKEN])
    expect(h.store.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST auth/oidc/oidc/auth_url',
      'GET auth/oidc/oidc/callback',
      'POST sys/mfa/validate',
    ])
    const [start, callback, validate] = h.store.calls
    expect(start?.body).toMatchObject({role: 'operator', redirect_uri: REDIRECT_URI})
    const nonce = (start?.body as {client_nonce: string}).client_nonce
    expect(nonce).toMatch(/^[\da-f-]{36}$/)
    const query = new URLSearchParams(callback?.query)
    expect(query.get('state')).toBe('state-abc')
    expect(query.get('code')).toBe('dex-code-1')
    expect(query.get('client_nonce')).toBe(nonce)
    expect(validate?.body).toEqual({mfa_request_id: 'request-1', mfa_payload: {'method-1': ['123456']}})
    expect(h.opened).toEqual([AUTH_URL])
    expect(h.closed()).toBe(1)
    expect(JSON.stringify(result)).not.toContain(NEW_TOKEN)
  })

  it('listens on the loopback port the role allows, before it asks the store for anything', async () => {
    const h = harness({session: {confirm: refusal('denied')}})
    await runLogin(h.deps)
    expect(h.listenerCalls).toEqual([])
    const ok = harness()
    await runLogin(ok.deps)
    expect(ok.listenerCalls).toEqual([{port: 8250, path: '/oidc/callback', timeoutMs: 1000}])
    expect(REDIRECT_URI).toBe('http://localhost:8250/oidc/callback')
  })

  it('makes no network call and opens no browser when the confirmation is denied', async () => {
    const network = forbiddenFetch()
    const h = harness({session: {confirm: refusal('denied', 'Touch ID did not recognise the fingerprint.')}})
    const result = await runLogin({...h.deps, fetch: network.fetch})
    expect(result).toMatchObject({ok: false})
    expect(result.ok === false && result.message).toContain('Touch ID did not recognise')
    expect(network.calls()).toBe(0)
    expect(h.opened).toEqual([])
    expect(h.session.calls).toEqual(['confirm'])
  })

  it.each([['cancelled'], ['no-gui-session'], ['screen-locked'], ['no-biometry']] as const)(
    'stops at a %s refusal with no network call',
    async kind => {
      const network = forbiddenFetch()
      const h = harness({session: {confirm: refusal(kind)}})
      expect((await runLogin({...h.deps, fetch: network.fetch})).ok).toBe(false)
      expect(network.calls()).toBe(0)
      expect(h.opened).toEqual([])
    },
  )

  it('needs a terminal for the code, and asks for nothing without one', async () => {
    const network = forbiddenFetch()
    const h = harness({isTty: false})
    const result = await runLogin({...h.deps, fetch: network.fetch})
    expect(result.ok === false && result.message).toContain('terminal')
    expect(h.session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('does not run in GitHub Actions', async () => {
    const network = forbiddenFetch()
    const h = harness({env: {GITHUB_ACTIONS: 'true'}})
    const result = await runLogin({...h.deps, fetch: network.fetch})
    expect(result.ok === false && result.message).toContain('GitHub Actions')
    expect(h.session.calls).toEqual([])
    expect(network.calls()).toBe(0)
  })

  it('stops with no request when the loopback port is taken', async () => {
    const network = forbiddenFetch()
    const h = harness({listenThrows: true})
    const result = await runLogin({...h.deps, fetch: network.fetch})
    expect(result.ok === false && result.message).toContain('8250')
    expect(network.calls()).toBe(0)
    expect(h.opened).toEqual([])
  })

  it('opens no browser when the store gives no sign-in URL or one for another host', async () => {
    for (const authUrl of [
      '',
      'http://vault.example.test/dex/auth?state=s',
      'https://evil.example.test/auth?state=s',
      'file:///etc/passwd',
      'https://vault.example.test/dex/auth',
    ]) {
      const h = harness({routes: {'POST auth/oidc/oidc/auth_url': {status: 200, body: {data: {auth_url: authUrl}}}}})
      const result = await runLogin(h.deps)
      expect(result.ok, authUrl).toBe(false)
      expect(h.opened, authUrl).toEqual([])
      expect(h.session.calls, authUrl).toEqual(['confirm'])
      expect(h.closed()).toBe(1)
    }
  })

  it('reports a refusal to start the sign-in', async () => {
    const h = harness({routes: {'POST auth/oidc/oidc/auth_url': {status: 400, body: {errors: ['bad redirect']}}}})
    const result = await runLogin(h.deps)
    expect(result.ok === false && result.message).toContain('HTTP 400')
    expect(h.opened).toEqual([])
  })

  it('refuses a callback whose state is not the one it was given, and never calls the store with it', async () => {
    const h = harness({callback: () => ({kind: 'callback', state: 'someone-elses', code: 'c', error: null})})
    const result = await runLogin(h.deps)
    expect(result.ok === false && result.message).toContain('state')
    expect(h.store.calls.map(call => call.path)).toEqual(['auth/oidc/oidc/auth_url'])
    expect(h.session.calls).toEqual(['confirm'])
  })

  it('stops on a browser cancel without calling the store, and leaves the old session', async () => {
    const h = harness({callback: () => ({kind: 'callback', state: 'state-abc', code: null, error: 'access_denied'})})
    const result = await runLogin(h.deps)
    expect(result.ok === false && result.message).toContain('access_denied')
    expect(h.store.calls.map(call => call.path)).toEqual(['auth/oidc/oidc/auth_url'])
    expect(h.session.calls).toEqual(['confirm'])
  })

  it('stops when the browser never comes back', async () => {
    const h = harness({callback: () => ({kind: 'timeout'})})
    const result = await runLogin(h.deps)
    expect(result.ok === false && result.message).toContain('Timed out')
    expect(h.session.calls).toEqual(['confirm'])
  })

  it('leaves no new session when the role refuses the GitHub account', async () => {
    const h = harness({
      routes: {
        'GET auth/oidc/oidc/callback': {
          status: 400,
          body: {errors: ['claim "/federated_claims/user_id" does not match any associated bound claim values']},
        },
      },
    })
    const result = await runLogin(h.deps)
    expect(result.ok === false && result.message).toContain('HTTP 400')
    expect(result.ok === false && result.message).not.toContain('federated_claims')
    expect(h.prompts).toEqual([])
    expect(h.session.calls).toEqual(['confirm'])
  })

  it('issues no token and writes nothing for a wrong code, and says to wait for the next code', async () => {
    const h = harness({
      routes: {'POST sys/mfa/validate': {status: 403, body: {errors: ['failed to satisfy enforcement']}}},
    })
    const result = await runLogin(h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.message).toContain('30-second')
    expect(h.session.calls).toEqual(['confirm'])
    expect(h.session.saved).toEqual([])
  })

  it('refuses a code that was already used in the same window the same way', async () => {
    let attempts = 0
    const h = harness({
      routes: {
        'POST sys/mfa/validate': () => {
          attempts += 1
          return attempts === 1 ? {status: 200, body: ISSUED} : {status: 403, body: {errors: ['code already used']}}
        },
      },
    })
    expect((await runLogin(h.deps)).ok).toBe(true)
    const again = harness({routes: {'POST sys/mfa/validate': {status: 403, body: {errors: ['code already used']}}}})
    const second = await runLogin(again.deps)
    expect(second.ok === false && second.message).toContain('next code')
    expect(again.session.calls).toEqual(['confirm'])
  })

  it.each([[undefined], [''], ['   '], ['12345'], ['1234567'], ['12 456'], ['abcdef']] as const)(
    'sends no code and stores nothing for the entry %j',
    async entry => {
      const h = harness({code: entry})
      const result = await runLogin(h.deps)
      expect(result.ok).toBe(false)
      expect(h.store.calls.map(call => call.path)).not.toContain('sys/mfa/validate')
      expect(h.session.calls).toEqual(['confirm'])
    },
  )

  it('treats the empty client_token the real store sends with an MFA requirement as no token', async () => {
    const h = harness({
      routes: {
        'GET auth/oidc/oidc/callback': {
          status: 200,
          body: {auth: {client_token: '', accessor: '', policies: null, mfa_requirement: MFA_REQUIREMENT}},
        },
      },
    })
    const result = await runLogin(h.deps)
    expect(result.ok).toBe(true)
    expect(h.session.saved).toEqual([NEW_TOKEN])
    expect(h.store.calls.map(call => call.path)).not.toContain('auth/token/revoke-self')
  })

  it('refuses a token the callback issues without the code step, and revokes it', async () => {
    const h = harness({routes: {'GET auth/oidc/oidc/callback': {status: 200, body: ISSUED}}})
    const result = await runLogin(h.deps)
    expect(result.ok === false && result.message).toContain('without')
    expect(h.session.calls).toEqual(['confirm'])
    const revoke = h.store.calls.find(call => call.path === 'auth/token/revoke-self')
    expect(revoke?.token).toBe(NEW_TOKEN)
  })

  it('revokes the new token and keeps the old session when the Keychain refuses to store it', async () => {
    const h = harness({session: {save: refusal('keychain-error', 'The Keychain refused the request.')}})
    const result = await runLogin(h.deps)
    expect(result.ok === false && result.message).toContain('Keychain')
    expect(h.session.calls).toEqual(['confirm', 'save'])
    expect(h.store.calls.find(call => call.path === 'auth/token/revoke-self')?.token).toBe(NEW_TOKEN)
  })

  it('records the origin that issued the session next to the token, and writes nothing else', async () => {
    const h = harness()
    const result = await runLogin(h.deps)
    expect(result.ok).toBe(true)
    expect(h.session.saved).toEqual([NEW_TOKEN])
    expect(h.session.savedOrigins).toEqual(['https://vault.example.test'])
  })

  it('records the origin of the host the sign-in went to, not a default', async () => {
    const h = harness({
      env: {VAULT_HOST: 'vault.other.test'},
      routes: {
        'POST auth/oidc/oidc/auth_url': {
          status: 200,
          body: {data: {auth_url: 'https://vault.other.test/dex/auth?client_id=openbao&state=state-abc'}},
        },
      },
    })
    await runLogin({
      ...h.deps,
      fetch: (url, init) => h.store.fetch(String(url).replace('vault.other.test', 'vault.example.test'), init),
    })
    expect(h.session.savedOrigins).toEqual(['https://vault.other.test'])
  })

  it('records no origin when no token is stored', async () => {
    const h = harness({code: ''})
    await runLogin(h.deps)
    expect(h.session.savedOrigins).toEqual([])
  })

  it('arms the listener with the sign-in state before the browser opens, so only that callback counts', async () => {
    const h = harness()
    await runLogin(h.deps)
    expect(h.armed).toEqual(['state-abc'])
    expect(h.events.indexOf('arm')).toBeLessThan(h.events.indexOf('open'))
  })

  describe('a token issued in error is ended, and the message says so only when that was confirmed', () => {
    const withoutCodeStep = {'GET auth/oidc/oidc/callback': {status: 200, body: ISSUED}}

    it('says "revoked" after a confirmed revoke (callback token issued without the code step)', async () => {
      const h = harness({routes: withoutCodeStep})
      const result = await runLogin(h.deps)
      expect(result.ok === false && result.message).toContain('The token was revoked and not stored')
      expect(result.ok === false && result.message).not.toContain('unconfirmed')
    })

    it.each([[{status: 500}], [{status: 403}], ['unreachable']] as const)(
      'says "revoke unconfirmed" with the accessor when the cleanup revoke answers %j (token issued without the code step)',
      async cleanupRevoke => {
        const h = harness({routes: withoutCodeStep, cleanupRevoke})
        const result = await runLogin(h.deps)
        const message = result.ok ? '' : result.message
        expect(message).toContain('revoke unconfirmed')
        expect(message).toContain('acc-1')
        expect(message).toContain('infra auth revoke-all')
        expect(message).not.toContain('was revoked')
        expect(message).not.toContain(NEW_TOKEN)
      },
    )

    it('says "revoked" after a confirmed revoke when the Keychain refused the token', async () => {
      const h = harness({session: {save: refusal('keychain-error', 'The Keychain refused the request.')}})
      const result = await runLogin(h.deps)
      expect(result.ok === false && result.message).toContain('The new token was revoked')
    })

    it.each([[{status: 500}], ['unreachable']] as const)(
      'says "revoke unconfirmed" with the accessor when the cleanup revoke answers %j (Keychain refused)',
      async cleanupRevoke => {
        const h = harness({
          session: {save: refusal('keychain-error', 'The Keychain refused the request.')},
          cleanupRevoke,
        })
        const result = await runLogin(h.deps)
        const message = result.ok ? '' : result.message
        expect(message).toContain('revoke unconfirmed')
        expect(message).toContain('acc-1')
        expect(message).not.toContain('The new token was revoked')
        expect(message).toContain('Your previous session is unchanged')
      },
    )

    it('says "revoke unconfirmed" when the store issued a token this CLI cannot hold and the revoke fails', async () => {
      const h = harness({
        routes: {
          'POST sys/mfa/validate': {
            status: 200,
            body: {auth: {client_token: 'has a space', accessor: 'acc-9', policies: ['operator']}},
          },
        },
        cleanupRevoke: {status: 500},
      })
      const result = await runLogin(h.deps)
      expect(result.ok === false && result.message).toContain('revoke unconfirmed')
      expect(result.ok === false && result.message).toContain('acc-9')
      expect(h.session.saved).toEqual([])
    })

    it('names no accessor when the store sent none, and still does not claim a revoke', async () => {
      const h = harness({
        routes: {'GET auth/oidc/oidc/callback': {status: 200, body: {auth: {client_token: NEW_TOKEN}}}},
        cleanupRevoke: {status: 500},
      })
      const result = await runLogin(h.deps)
      expect(result.ok === false && result.message).toContain('revoke unconfirmed')
      expect(result.ok === false && result.message).toContain('accessor unknown')
    })
  })

  it('reports an unreachable store', async () => {
    const h = harness()
    const unreachable: FetchFn = async () => {
      throw new Error('down')
    }
    const result = await runLogin({...h.deps, fetch: unreachable})
    expect(result.ok === false && result.message).toContain('could not be reached')
  })

  it('closes the listener on every outcome', async () => {
    for (const options of [
      {},
      {code: ''},
      {callback: () => ({kind: 'timeout'}) as CallbackResult},
      {routes: {'POST auth/oidc/oidc/auth_url': {status: 500}}},
    ] satisfies Options[]) {
      const h = harness(options)
      await runLogin(h.deps)
      expect(h.closed()).toBe(1)
    }
  })
})

describe('loginAction', () => {
  it('prints a summary with no token and returns normally on success', async () => {
    const h = harness()
    const {ctx, captured} = createCapturedCtx()
    await loginAction({}, ctx, h.deps)
    const output = [...captured.stdout, ...captured.stderr].join('\n')
    expect(output).toContain('Signed in')
    expect(output).toContain('operator')
    expect(output).not.toContain(NEW_TOKEN)
    expect(output).toContain(AUTH_URL)
    expect(captured.exit).toBeNull()
  })

  it('prints the failure and exits 1', async () => {
    const h = harness({session: {confirm: refusal('denied')}})
    const {ctx, captured} = createCapturedCtx()
    await expect(loginAction({}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.stderr.join('\n')).toContain('helper says denied')
  })
})

function opener(env: Record<string, string | undefined>, found = true) {
  const spawned: {command: string[]; env: Record<string, string>}[] = []
  const open = createBrowserOpener({
    env,
    which: () => (found ? '/usr/bin/open' : null),
    spawn: (command, options) => {
      spawned.push({command, env: options.env})
    },
    opener: 'open',
  })
  return {open, spawned}
}

describe('createBrowserOpener: the opener runs with a minimal environment', () => {
  const secrets = {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/op',
    LANG: 'en_US.UTF-8',
    VAULT_OIDC_CLIENT_SECRET: 'secret-client-value',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    GITHUB_TOKEN: 'ghp_secret',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    DIGITALOCEAN_ACCESS_TOKEN: 'do-secret',
  }

  it('passes PATH, HOME and LANG and nothing else', async () => {
    const {open, spawned} = opener(secrets)
    expect(await open('https://vault.example.test/dex/auth?state=s')).toBe(true)
    expect(spawned).toEqual([
      {
        command: ['open', 'https://vault.example.test/dex/auth?state=s'],
        env: {PATH: '/usr/bin:/bin', HOME: '/Users/op', LANG: 'en_US.UTF-8'},
      },
    ])
  })

  it('leaves LANG out when it is not set, and passes no empty variable', async () => {
    const {open, spawned} = opener({PATH: '/usr/bin', HOME: '/Users/op', LANG: undefined, VAULT_HOST: 'x'})
    await open('https://vault.example.test/')
    expect(spawned[0]?.env).toEqual({PATH: '/usr/bin', HOME: '/Users/op'})
    expect(Object.keys(spawned[0]?.env ?? {})).not.toContain('LANG')
  })

  it('reports no launcher when the opener is not found, and spawns nothing', async () => {
    const {open, spawned} = opener(secrets, false)
    expect(await open('https://vault.example.test/')).toBe(false)
    expect(spawned).toEqual([])
  })
})

describe('login and the local session record', () => {
  const start = new Date('2026-12-05T12:00:00.000Z')
  const at = (seconds: number): string => new Date(start.getTime() + seconds * 1000).toISOString()
  const expiry = (seconds: number) => ({version: 1, origin: 'https://vault.example.test', expiresAt: at(seconds)})
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'login-record-'))
  })
  afterEach(() => {
    unlockRecord(home)
    rmSync(home, {recursive: true, force: true})
  })

  const written = (): unknown => JSON.parse(recordText(home) ?? 'null')
  const signIn = (options: Options = {}) => {
    const h = harness(options)
    return {...h, deps: {...h.deps, home, now: () => start}}
  }

  it('records the expiry once the session is saved, over an expired record, with nothing secret in it', async () => {
    putRecord(home, at(-3600))
    expect((await runLogin(signIn().deps)).ok).toBe(true)
    expect(written()).toEqual(expiry(3600))
  })

  it('leaves the record when the new session could not be saved', async () => {
    putRecord(home, at(-3600))
    expect((await runLogin(signIn({session: {save: refusal('keychain-error')}}).deps)).ok).toBe(false)
    expect(written()).toEqual(expiry(-3600))
  })

  it('counts the expiry from before the code is checked, not from the reply or the Keychain save', async () => {
    let elapsed = 0
    const h = signIn({
      routes: {
        'POST sys/mfa/validate': () => {
          elapsed += 30
          return {status: 200, body: ISSUED}
        },
      },
    })
    const save = h.session.store.save
    h.session.store.save = async (token, origin) => {
      elapsed += 60
      return save(token, origin)
    }
    const result = await runLogin({
      ...h.deps,
      now: () => new Date(start.getTime() + elapsed * 1000),
      // Typing the code takes a while too: the clock starts after it.
      promptCode: async () => {
        elapsed += 100
        return '123456'
      },
    })
    expect(result.ok).toBe(true)
    expect(written()).toEqual(expiry(100 + 3600))
  })

  it('answers the same whether or not the record could be written', async () => {
    const baseline = await runLogin(signIn().deps)

    putRecord(home, at(-3600))
    const rename = failRecordWrites()
    try {
      expect(await runLogin(signIn().deps)).toEqual(baseline)
    } finally {
      rename.mockRestore()
    }
    expect(recordText(home)).toBeUndefined()

    putRecord(home, at(-3600))
    lockRecord(home)
    expect(await runLogin(signIn().deps)).toEqual(baseline)
    expect(written()).toEqual(expiry(-3600))
  })

  it('removes the earlier record when the store names no lifetime', async () => {
    putRecord(home, at(-3600))
    const h = signIn({
      routes: {'POST sys/mfa/validate': {status: 200, body: {auth: {client_token: NEW_TOKEN, accessor: 'acc-1'}}}},
    })
    expect((await runLogin(h.deps)).ok).toBe(true)
    expect(recordText(home)).toBeUndefined()
  })
})
