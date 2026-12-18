import type {FetchFn} from '../../lib/vault/client'
import type {CiExecDeps} from './exec'

import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {parseInputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {describe, expect, it} from 'bun:test'
import {goke, GokeProcessExit} from 'goke'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {fakeStore, unreachableFetch, type RouteHandler} from '../../lib/vault/__fixtures__/fakes'
import {loadInputManifest} from '../../lib/vault/input-manifest'
import {
  CI_APP_RUNTIME_ENV,
  CI_AUDIENCE,
  CI_RUNTIME_ENV,
  ciExecAction,
  escapeData,
  registerCiExec,
  runCiExec,
} from './exec'

const OIDC_URL = 'https://pipelines.actions.test/oidc/token?api-version=2.0'
const OIDC_BEARER = 'oidc-request-bearer-for-tests-0001'
const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature-for-tests-0001'
const VAULT_TOKEN = 'hvs.ci-service-token-for-tests-0001'
const ACCESSOR = 'accessor-for-tests-0001'

const SSH_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  'QyNTUxOQAAACD-umami-test-key-line-two',
  '-----END OPENSSH PRIVATE KEY-----',
  '',
].join('\n')

const DEPLOY_RECORD = {
  UMAMI_ADMIN_PASSWORD: 'admin-password-for-tests-0001',
  UMAMI_APP_SECRET: 'app-secret-for-tests-0002',
  UMAMI_DB_PASSWORD: 'db-password-for-tests-0003',
  UMAMI_SSH_KEY: SSH_KEY,
}
const HOSTS_RECORD = {UMAMI_DOMAIN: 'metrics.example.test', GATEWAY_HOST: 'gateway.example.test'}

const ENV = {
  GITHUB_ACTIONS: 'true',
  GITHUB_RUN_ID: '49574878664',
  GITHUB_RUN_ATTEMPT: '2',
  ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: OIDC_BEARER,
  PATH: '/usr/local/bin:/usr/bin',
  HOME: '/home/runner',
  // Names a careless runner would pass on: none of them may reach the child.
  GITHUB_TOKEN: 'ghs_decoy_token_for_tests_0001',
  UMAMI_APP_SECRET: 'decoy-from-the-runner-environment',
  AWS_SECRET_ACCESS_KEY: 'decoy-aws-secret-for-tests',
}

const kvReply = (fields: Record<string, unknown>): RouteHandler => ({
  status: 200,
  body: {data: {data: fields, metadata: {version: 3}}},
})

const LOGIN_REPLY: RouteHandler = {
  status: 200,
  body: {auth: {client_token: VAULT_TOKEN, accessor: ACCESSOR, policies: ['ci-umami'], lease_duration: 60}},
}

interface Harness {
  deps: CiExecDeps
  store: ReturnType<typeof fakeStore>
  /** Everything the command printed to stdout, in order. */
  out: string[]
  /** The order of the events that matter: requests to the store, the masks, the spawn. */
  events: string[]
  spawned: {argv: string[]; env: Record<string, string>}[]
  /** The origin of each request that went to the store, deduplicated. */
  origins: string[]
  oidcRequests: {url: string; authorization: string | null}[]
}

function harness(
  routes: Record<string, RouteHandler> = {},
  options: {env?: Record<string, string | undefined>; exitCode?: number; manifest?: CiExecDeps['manifest']} = {},
): Harness {
  const store = fakeStore({
    'POST auth/github-actions/login': LOGIN_REPLY,
    'GET kv/data/config/hosts': kvReply(HOSTS_RECORD),
    'GET kv/data/umami/deploy': kvReply(DEPLOY_RECORD),
    'POST auth/token/revoke-self': {status: 204},
    ...routes,
  })
  const out: string[] = []
  const events: string[] = []
  const spawned: Harness['spawned'] = []
  const oidcRequests: Harness['oidcRequests'] = []
  const origins: string[] = []
  const fetch: FetchFn = async (url, init) => {
    const text = String(url)
    if (text.startsWith('https://pipelines.actions.test/')) {
      oidcRequests.push({url: text, authorization: new Headers(init?.headers).get('authorization')})
      events.push('oidc')
      return new Response(JSON.stringify({value: JWT}), {status: 200})
    }
    const reply = await store.fetch(url, init)
    const parsed = new URL(text)
    if (!origins.includes(parsed.origin)) origins.push(parsed.origin)
    events.push(`${init?.method ?? 'GET'} ${parsed.pathname.replace(/^\/v1\//, '')}`)
    return reply
  }
  const deps: CiExecDeps = {
    env: {...ENV, ...options.env},
    fetch,
    ...(options.manifest === undefined ? {} : {manifest: options.manifest}),
    out: line => {
      out.push(line)
      events.push(line.startsWith('::add-mask::') ? 'mask' : 'out')
    },
    spawn: (argv, spawnOptions) => {
      spawned.push({argv, env: spawnOptions.env})
      events.push('spawn')
      return {exited: Promise.resolve(options.exitCode ?? 0)}
    },
  }
  return {deps, store, out, events, spawned, origins, oidcRequests}
}

const DEPLOY = ['bun', 'run', '--cwd', 'apps/umami', 'deploy']
const umami = (h: Harness, argv: readonly string[] = DEPLOY) => runCiExec({app: 'umami', argv}, h.deps)

/** Fails the test when the run did not stop, and returns what it said. */
async function stopped(h: Harness, argv: readonly string[] = DEPLOY): Promise<string> {
  const result = await umami(h, argv)
  if (result.ok) throw new Error('expected the run to stop, but it went on')
  return result.message
}

/** Every secret and credential this suite plants: none may be in anything printed or said. */
const FORBIDDEN = [
  JWT,
  OIDC_BEARER,
  VAULT_TOKEN,
  ...Object.values(DEPLOY_RECORD),
  ...SSH_KEY.split('\n').filter(line => line !== ''),
  HOSTS_RECORD.UMAMI_DOMAIN,
  ENV.GITHUB_TOKEN,
]

function expectNoSecret(text: string): void {
  for (const secret of FORBIDDEN) expect(text, secret).not.toContain(secret)
}

describe('infra ci exec: a missing declared name stops the command before the child runs', () => {
  it('names the missing input, never a value, and the child never starts', async () => {
    const {UMAMI_DB_PASSWORD: _gone, ...rest} = DEPLOY_RECORD
    const h = harness({'GET kv/data/umami/deploy': kvReply(rest)})
    const message = await stopped(h)
    expect(message).toContain('UMAMI_DB_PASSWORD')
    expect(message).toContain('umami/deploy')
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
    // The values that were read are masked anyway, and nothing else the run printed names one.
    expect(h.out.filter(line => line.startsWith('::add-mask::')).length).toBeGreaterThan(0)
    expectNoSecret(h.out.filter(line => !line.startsWith('::add-mask::')).join('\n'))
    // The token is ended all the same.
    expect(h.store.calls.map(call => `${call.method} ${call.path}`)).toContain('POST auth/token/revoke-self')
  })

  it('treats a blank value as missing, and names every missing input', async () => {
    const h = harness({
      'GET kv/data/umami/deploy': kvReply({...DEPLOY_RECORD, UMAMI_APP_SECRET: '   ', UMAMI_DB_PASSWORD: ''}),
    })
    const message = await stopped(h)
    expect(message).toContain('UMAMI_APP_SECRET')
    expect(message).toContain('UMAMI_DB_PASSWORD')
    expect(h.spawned).toEqual([])
  })

  it('names the host record when the domain is missing', async () => {
    const h = harness({'GET kv/data/config/hosts': kvReply({GATEWAY_HOST: 'gateway.example.test'})})
    const message = await stopped(h)
    expect(message).toContain('UMAMI_DOMAIN')
    expect(message).toContain('config/hosts')
    expect(h.spawned).toEqual([])
  })

  // The manifest keeps the SSH key optional for a workstation (an ssh-agent or a store certificate stands in for it); the
  // CI child has neither, so on this path a deploy that declares `<APP>_SSH_KEY` cannot go on without it.
  it('stops before the child when the store holds no <APP>_SSH_KEY: the CI child has no agent and no certificate', async () => {
    const {UMAMI_SSH_KEY: _key, ...rest} = DEPLOY_RECORD
    const h = harness({'GET kv/data/umami/deploy': kvReply(rest)})
    const message = await stopped(h)
    expect(message).toContain('UMAMI_SSH_KEY')
    expect(message).toContain('umami/deploy')
    expect(message).toContain('rotate-deploy-key')
    expect(message).toContain('rotate-deploy-key --app umami')
    expect(message).toContain('--github-copy')
    expect(message).not.toContain('--to-store')
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
    // The values that were read are still masked, and the token is still ended.
    expect(h.out.filter(line => line.startsWith('::add-mask::')).length).toBeGreaterThan(0)
    expect(h.store.calls.map(call => call.path)).toContain('auth/token/revoke-self')
  })

  it('treats a blank <APP>_SSH_KEY as missing', async () => {
    const h = harness({'GET kv/data/umami/deploy': kvReply({...DEPLOY_RECORD, UMAMI_SSH_KEY: '  \n'})})
    expect(await stopped(h)).toContain('UMAMI_SSH_KEY')
    expect(h.spawned).toEqual([])
  })

  it('still goes on without any other optional input the store lacks, and says so by name', async () => {
    const manifest = parseInputManifest({
      version: 1,
      records: {'umami/deploy': {readers: ['operator', 'ci:umami']}},
      inputs: {
        UMAMI_APP_SECRET: {
          record: 'umami/deploy',
          requirement: 'required',
          recovery: 'env-import',
          uses: ['deploy:umami'],
        },
        UMAMI_SSH_KEY: {
          record: 'umami/deploy',
          requirement: 'required',
          recovery: 'env-import',
          uses: ['deploy:umami'],
        },
        UMAMI_RETENTION_DAYS: {
          record: 'umami/deploy',
          requirement: 'optional',
          recovery: 'env-import',
          uses: ['deploy:umami'],
        },
      },
    })
    const h = harness(
      {'GET kv/data/umami/deploy': kvReply({UMAMI_APP_SECRET: 'a-secret-for-tests-0009', UMAMI_SSH_KEY: SSH_KEY})},
      {manifest},
    )
    expect((await umami(h)).ok).toBe(true)
    expect(Object.keys(h.spawned[0]?.env ?? {})).not.toContain('UMAMI_RETENTION_DAYS')
    expect(h.out.join('\n')).toContain('UMAMI_RETENTION_DAYS')
  })
})

describe('infra ci exec: the run', () => {
  it('starts the child with exactly the five declared names and the runtime allowlist', async () => {
    const h = harness()
    const result = await umami(h)
    expect(result).toEqual({ok: true, exitCode: 0})
    expect(h.spawned).toHaveLength(1)
    expect(h.spawned[0]?.argv).toEqual(DEPLOY)
    expect(h.spawned[0]?.env).toEqual({
      PATH: ENV.PATH,
      HOME: ENV.HOME,
      UMAMI_ADMIN_PASSWORD: DEPLOY_RECORD.UMAMI_ADMIN_PASSWORD,
      UMAMI_APP_SECRET: DEPLOY_RECORD.UMAMI_APP_SECRET,
      UMAMI_DB_PASSWORD: DEPLOY_RECORD.UMAMI_DB_PASSWORD,
      UMAMI_DOMAIN: HOSTS_RECORD.UMAMI_DOMAIN,
      UMAMI_SSH_KEY: SSH_KEY,
    })
    // The store's value wins over the runner's, and nothing else of the runner's reaches the child.
    expect(Object.keys(h.spawned[0]?.env ?? {})).not.toContain('GITHUB_TOKEN')
    expect(Object.keys(h.spawned[0]?.env ?? {})).not.toContain('AWS_SECRET_ACCESS_KEY')
    expect(Object.keys(h.spawned[0]?.env ?? {})).not.toContain('ACTIONS_ID_TOKEN_REQUEST_TOKEN')
    expect(Object.keys(h.spawned[0]?.env ?? {})).not.toContain('ACTIONS_ID_TOKEN_REQUEST_URL')
  })

  it('pins the runtime allowlist: PATH and HOME, which the umami deploy reads, and no GITHUB_* name', () => {
    expect([...CI_RUNTIME_ENV]).toEqual(['PATH', 'HOME'])
  })

  it('adds the names one app reads from the step, to that app only: the dashboard release inputs and its step-output file', async () => {
    expect(CI_APP_RUNTIME_ENV).toEqual({
      dashboard: ['DEPLOY_VERSION', 'DEPLOY_DIGEST', 'GITHUB_OUTPUT'],
      // `build.ts` fails closed when `CI` is set and the Dropbox secret is empty: the flag has to reach the build.
      keeweb: ['CI'],
    })
    const manifest = parseInputManifest({
      version: 1,
      records: {'dashboard/deploy': {readers: ['operator', 'ci:dashboard']}},
      inputs: {
        DASHBOARD_COOKIE_KEY: {
          record: 'dashboard/deploy',
          requirement: 'required',
          recovery: 'host-file',
          uses: ['deploy:dashboard'],
        },
      },
    })
    const step = {
      DEPLOY_VERSION: '2026.12.2',
      DEPLOY_DIGEST: `sha256:${'a'.repeat(64)}`,
      GITHUB_OUTPUT: '/home/runner/work/_temp/_runner_file_commands/set_output_1',
      GITHUB_ENV: '/home/runner/work/_temp/_runner_file_commands/set_env_1',
    }
    const routes = {'GET kv/data/dashboard/deploy': kvReply({DASHBOARD_COOKIE_KEY: 'cookie-key-for-tests-0001'})}
    const dashboard = harness(routes, {manifest, env: step})
    expect((await runCiExec({app: 'dashboard', argv: DEPLOY}, dashboard.deps)).ok).toBe(true)
    expect(dashboard.spawned[0]?.env).toEqual({
      PATH: ENV.PATH,
      HOME: ENV.HOME,
      DASHBOARD_COOKIE_KEY: 'cookie-key-for-tests-0001',
      DEPLOY_VERSION: step.DEPLOY_VERSION,
      DEPLOY_DIGEST: step.DEPLOY_DIGEST,
      GITHUB_OUTPUT: step.GITHUB_OUTPUT,
    })
    // A step that sets none of them passes none, and another app never gets them.
    const bare = harness(routes, {manifest})
    await runCiExec({app: 'dashboard', argv: DEPLOY}, bare.deps)
    expect(Object.keys(bare.spawned[0]?.env ?? {}).toSorted()).toEqual(['DASHBOARD_COOKIE_KEY', 'HOME', 'PATH'])
    const other = harness({}, {env: step})
    await umami(other)
    for (const name of Object.keys(step)) expect(Object.keys(other.spawned[0]?.env ?? {})).not.toContain(name)
  })

  it('masks every line of every value, and every trimmed line, before anything else is printed or started', async () => {
    const h = harness()
    await umami(h)
    const masks = h.out.filter(line => line.startsWith('::add-mask::')).map(line => line.slice('::add-mask::'.length))
    for (const value of [...Object.values(DEPLOY_RECORD), HOSTS_RECORD.UMAMI_DOMAIN]) {
      for (const line of value.split('\n').filter(entry => entry.trim() !== '')) {
        expect(masks, line).toContain(escapeData(line))
      }
    }
    // The first output is a mask, and no mask comes after the first line that is not one, or after the child starts.
    const firstOther = h.events.indexOf('out')
    const lastMask = h.events.lastIndexOf('mask')
    expect(h.events.indexOf('mask')).toBeGreaterThanOrEqual(0)
    expect(lastMask).toBeLessThan(firstOther)
    expect(lastMask).toBeLessThan(h.events.indexOf('spawn'))
    // Never a mask for an empty or whitespace line: that would hide every blank in the log.
    expect(masks.filter(line => line.trim() === '')).toEqual([])
  })

  it('escapes the characters a workflow command cannot carry: percent, carriage return, line feed', async () => {
    const tricky = 'pass%word-for-tests\r\nsecond%0Aline-for-tests\rthird-line-for-tests'
    const h = harness({'GET kv/data/umami/deploy': kvReply({...DEPLOY_RECORD, UMAMI_ADMIN_PASSWORD: tricky})})
    await umami(h)
    const masks = h.out.filter(line => line.startsWith('::add-mask::'))
    expect(masks).toContain('::add-mask::pass%25word-for-tests')
    expect(masks).toContain('::add-mask::second%250Aline-for-tests')
    expect(masks).toContain('::add-mask::third-line-for-tests')
    // The command is one line each: nothing a value held ends a line early.
    for (const line of h.out) expect(line).not.toMatch(/[\r\n]/)
    expect(escapeData('a%b\rc\nd')).toBe('a%25b%0Dc%0Ad')
  })

  it('prints the raw token accessor, the role and the run, and never the token or either credential', async () => {
    const h = harness()
    await umami(h)
    const text = h.out.join('\n')
    expect(text).toContain(ACCESSOR)
    expect(text).toContain('role umami')
    expect(text).toContain('run 49574878664')
    expect(text).toContain('attempt 2')
    expect(text).not.toContain(VAULT_TOKEN)
    expect(text).not.toContain(JWT)
    expect(text).not.toContain(OIDC_BEARER)
    // The names the child was given are in the log, never their values.
    expect(text).toContain('UMAMI_APP_SECRET')
    for (const value of Object.values(DEPLOY_RECORD))
      expect(text.replaceAll(/^::add-mask::.*$/gm, '')).not.toContain(value)
  })

  it('asks GitHub for a token for the one audience of the store, over https, with the request bearer', async () => {
    const h = harness()
    await umami(h)
    expect(h.oidcRequests).toHaveLength(1)
    const url = new URL(h.oidcRequests[0]?.url ?? '')
    expect(url.searchParams.get('audience')).toBe(CI_AUDIENCE)
    expect(url.searchParams.get('api-version')).toBe('2.0')
    expect(h.oidcRequests[0]?.authorization).toBe(`bearer ${OIDC_BEARER}`)
  })

  it('uses the audience of the checked-in mount file', async () => {
    const file = JSON.parse(
      await Bun.file(new URL('../../../../../apps/vault/config/auth/github-actions.json', import.meta.url)).text(),
    ) as {
      audience: string
    }
    expect(CI_AUDIENCE).toBe(file.audience)
  })

  it('logs in to auth/github-actions with the role named for the app and the JWT, to the vault of the audience only', async () => {
    const h = await (async () => {
      const made = harness()
      // VAULT_HOST is the operator's setting: a JWT is a bearer credential for the audience, so it goes there only.
      made.deps.env = {...made.deps.env, VAULT_HOST: 'evil.example.test'}
      return made
    })()
    await umami(h)
    expect(h.origins).toEqual(['https://vault.fro.bot'])
    const login = h.store.calls.find(call => call.path === 'auth/github-actions/login')
    expect(login?.method).toBe('POST')
    expect(login?.body).toEqual({role: 'umami', jwt: JWT})
    expect(login?.token).toBeUndefined()
  })

  it('reads each record once, with the service token, and revokes it before the child starts', async () => {
    const h = harness()
    await umami(h)
    expect(h.events.filter(event => event !== 'out' && event !== 'mask')).toEqual([
      'oidc',
      'POST auth/github-actions/login',
      'GET kv/data/config/hosts',
      'GET kv/data/umami/deploy',
      'POST auth/token/revoke-self',
      'spawn',
    ])
    // Three uses: two reads and revoke-self. A fourth request would be refused by the store.
    expect(h.store.calls.filter(call => call.path !== 'auth/github-actions/login')).toHaveLength(3)
    for (const call of h.store.calls.filter(entry => entry.path !== 'auth/github-actions/login')) {
      expect(call.token).toBe(VAULT_TOKEN)
    }
  })

  it('passes the child exit code on, and the token is already gone when the child fails', async () => {
    const h = harness({}, {exitCode: 7})
    expect(await umami(h)).toEqual({ok: true, exitCode: 7})
    expect(h.events).toContain('POST auth/token/revoke-self')
  })

  // A token that may still be alive is a credential nobody ended: the run stops before the deploy rather than carry it
  // through a deploy. The reads were made, so their masks are printed first, and the accessor names the token.
  it('stops before the child when the store refuses the revoke, naming the accessor, with the masks printed first', async () => {
    const h = harness({'POST auth/token/revoke-self': {status: 403}})
    const message = await stopped(h)
    expect(message).toContain('revoke')
    expect(message).toContain('HTTP 403')
    expect(message).toContain(ACCESSOR)
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
    expect(h.events).not.toContain('spawn')
    expect(h.out.filter(line => line.startsWith('::add-mask::')).length).toBeGreaterThan(0)
    expect(h.events.indexOf('mask')).toBeLessThan(h.events.indexOf('out'))
    expectNoSecret(h.out.filter(line => !line.startsWith('::add-mask::')).join('\n'))
    expect(h.out.join('\n')).toContain(ACCESSOR)
  })

  it('stops before the child when the revoke cannot reach the store, with the accessor and no value', async () => {
    const h = harness()
    const inner = h.deps.fetch
    h.deps.fetch = (url, init) =>
      String(url).endsWith('/auth/token/revoke-self')
        ? unreachableFetch(url, init)
        : (inner?.(url, init) as Promise<Response>)
    const message = await stopped(h)
    expect(message).toContain('revoke')
    expect(message).toContain('could not be reached')
    expect(message).toContain(ACCESSOR)
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
    expect(h.out.filter(line => line.startsWith('::add-mask::')).length).toBeGreaterThan(0)
  })

  it('goes on after a revoke answered 200 or 204, and on no other answer', async () => {
    for (const status of [200, 204]) {
      const h = harness({'POST auth/token/revoke-self': {status}})
      expect((await umami(h)).ok, String(status)).toBe(true)
      expect(h.spawned).toHaveLength(1)
    }
    for (const status of [202, 400, 500, 503]) {
      const h = harness({'POST auth/token/revoke-self': {status}})
      expect((await umami(h)).ok, String(status)).toBe(false)
      expect(h.spawned, String(status)).toEqual([])
    }
  })

  it('names the failed revoke along with a failed read, and starts nothing', async () => {
    const h = harness({
      'GET kv/data/umami/deploy': {status: 403, body: {errors: ['permission denied']}},
      'POST auth/token/revoke-self': {status: 403},
    })
    const message = await stopped(h)
    expect(message).toContain('umami/deploy')
    expect(message).toContain(ACCESSOR)
    expect(message).toContain('revoke')
    expect(h.spawned).toEqual([])
  })

  it('writes nothing for a later step: no GITHUB_ENV, no outputs, no summary', async () => {
    const dir = await import('node:fs').then(fs => fs.mkdtempSync(`${process.env.TMPDIR ?? '/tmp'}/ci-exec-`))
    const files = {GITHUB_ENV: `${dir}/env`, GITHUB_OUTPUT: `${dir}/output`, GITHUB_STEP_SUMMARY: `${dir}/summary`}
    const h = harness({}, {env: files})
    await umami(h)
    for (const path of Object.values(files)) expect(await Bun.file(path).exists()).toBe(false)
    // And the child does not inherit where they are.
    for (const name of Object.keys(files)) expect(Object.keys(h.spawned[0]?.env ?? {})).not.toContain(name)
  })
})

describe('infra ci exec: every failure stops before the child, names the cause, and prints no value', () => {
  it('refuses outside GitHub Actions, before any request', async () => {
    const h = harness({}, {env: {GITHUB_ACTIONS: undefined}})
    const message = await stopped(h)
    expect(message).toContain('GitHub Actions')
    expect(h.store.calls).toEqual([])
    expect(h.oidcRequests).toEqual([])
    expect(h.spawned).toEqual([])
  })

  it('refuses when GITHUB_ACTIONS is anything but the exact string true', async () => {
    const h = harness({}, {env: {GITHUB_ACTIONS: '1'}})
    await stopped(h)
    expect(h.oidcRequests).toEqual([])
  })

  it('says the job needs id-token: write when GitHub gave it no token request', async () => {
    const h = harness({}, {env: {ACTIONS_ID_TOKEN_REQUEST_URL: undefined, ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined}})
    const message = await stopped(h)
    expect(message).toContain('id-token: write')
    expect(h.store.calls).toEqual([])
    expect(h.spawned).toEqual([])
  })

  it('refuses a token request URL that is not https: the bearer would travel in the clear', async () => {
    const h = harness({}, {env: {ACTIONS_ID_TOKEN_REQUEST_URL: 'http://pipelines.actions.test/oidc?x=1'}})
    const message = await stopped(h)
    expect(message).toContain('https')
    expect(h.oidcRequests).toEqual([])
    expectNoSecret(message)
  })

  it('stops when GitHub answers no token, and when the request runs out of time', async () => {
    for (const fetch of [
      async () => new Response('{}', {status: 200}),
      async () => new Response('no', {status: 403}),
      async () => {
        throw new DOMException('The operation timed out', 'TimeoutError')
      },
    ] as FetchFn[]) {
      const h = harness()
      h.deps.fetch = fetch
      const message = await stopped(h)
      expect(message).toContain('ID token')
      expectNoSecret(message)
      expect(h.spawned).toEqual([])
    }
  })

  it('stops on a sealed store, saying so, and the child never starts', async () => {
    const h = harness({'POST auth/github-actions/login': {status: 503, body: {errors: ['Vault is sealed']}}})
    const message = await stopped(h)
    expect(message).toContain('sealed')
    expect(message).toContain('infra vault unseal')
    expect(message).toContain('nothing falls back to a GitHub secret')
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
    // No token was issued, so none is revoked.
    expect(h.store.calls.map(call => call.path)).toEqual(['auth/github-actions/login'])
  })

  it('stops on an unreachable store', async () => {
    const h = harness()
    const inner = h.deps.fetch
    h.deps.fetch = (url, init) =>
      String(url).includes('/v1/') ? unreachableFetch(url, init) : (inner?.(url, init) as Promise<Response>)
    const message = await stopped(h)
    expect(message).toContain('could not be reached')
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
  })

  it('stops on a refused login, naming the role and the claims it checks, never a claim value', async () => {
    const h = harness({
      'POST auth/github-actions/login': {status: 400, body: {errors: ['claim "environment" does not match']}},
    })
    const message = await stopped(h)
    expect(message).toContain('refused the login')
    expect(message).toContain('role umami')
    expect(message).toContain('HTTP 400')
    expect(message).not.toContain('does not match')
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
  })

  it('stops on a login that answers no token', async () => {
    const h = harness({'POST auth/github-actions/login': {status: 200, body: {auth: {}}}})
    const message = await stopped(h)
    expect(message).toContain('no token')
    expect(h.spawned).toEqual([])
  })

  it('stops on a refused read, ends the token, and prints the accessor so the run can be traced', async () => {
    const h = harness({'GET kv/data/umami/deploy': {status: 403, body: {errors: ['permission denied']}}})
    const message = await stopped(h)
    expect(message).toContain('umami/deploy')
    expect(message).toContain('refused')
    expectNoSecret(message)
    expect(h.spawned).toEqual([])
    expect(h.out.join('\n')).toContain(ACCESSOR)
    expect(h.store.calls.map(call => call.path)).toContain('auth/token/revoke-self')
  })

  it('stops on an unreachable read and on an unexpected answer', async () => {
    for (const reply of [{status: 500}, {status: 503}] as const) {
      const h = harness({'GET kv/data/umami/deploy': reply})
      const message = await stopped(h)
      expect(message).toContain('umami/deploy')
      expect(h.spawned).toEqual([])
    }
  })

  it('stops, with the store never asked, when a declared name that is not from the store is missing from the step', async () => {
    const manifest = parseInputManifest({
      version: 1,
      records: {
        'config/hosts': {readers: ['operator', 'status', 'ci:umami']},
        'umami/deploy': {readers: ['operator', 'ci:umami']},
      },
      inputs: {
        UMAMI_APP_SECRET: {
          record: 'umami/deploy',
          requirement: 'required',
          recovery: 'env-import',
          uses: ['deploy:umami'],
        },
        UMAMI_IMAGE: {record: null, requirement: 'required', recovery: 'ci-only', uses: ['deploy:umami']},
      },
    })
    const h = harness({}, {manifest})
    const message = await stopped(h)
    expect(message).toContain('UMAMI_IMAGE')
    expect(message).toContain('step')
    expect(h.store.calls).toEqual([])
    expect(h.oidcRequests).toEqual([])
    expect(h.spawned).toEqual([])
  })

  it('passes a declared name that is not from the store through from the step, and no other', async () => {
    const manifest = parseInputManifest({
      version: 1,
      records: {'umami/deploy': {readers: ['operator', 'ci:umami']}},
      inputs: {
        UMAMI_APP_SECRET: {
          record: 'umami/deploy',
          requirement: 'required',
          recovery: 'env-import',
          uses: ['deploy:umami'],
        },
        UMAMI_IMAGE: {record: null, requirement: 'required', recovery: 'ci-only', uses: ['deploy:umami']},
      },
    })
    const h = harness({}, {manifest, env: {UMAMI_IMAGE: 'ghcr.io/example/umami@sha256:abc'}})
    expect((await umami(h)).ok).toBe(true)
    expect(h.spawned[0]?.env).toEqual({
      PATH: ENV.PATH,
      HOME: ENV.HOME,
      UMAMI_APP_SECRET: DEPLOY_RECORD.UMAMI_APP_SECRET,
      UMAMI_IMAGE: 'ghcr.io/example/umami@sha256:abc',
    })
    // A derived value is not a store value: it is not masked, so the log still says which image went out.
    expect(h.out.some(line => line.startsWith('::add-mask::ghcr.io'))).toBe(false)
  })

  it('refuses an app whose declared records its role cannot read, before any request', async () => {
    // A manifest in which `ci:umami` is not a reader of the host names: the umami role could not read them.
    const real = loadInputManifest()
    const hosts = real.records['config/hosts']
    const manifest = {
      ...real,
      records: {
        ...real.records,
        'config/hosts': {...hosts, readers: (hosts?.readers ?? []).filter(r => r !== 'ci:umami')},
      },
    }
    const h = harness({}, {manifest})
    const result = await runCiExec({app: 'umami', argv: DEPLOY}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('config/hosts')
    expect(message).toContain('ci:umami')
    expect(h.store.calls).toEqual([])
    expect(h.oidcRequests).toEqual([])
  })

  it('refuses an app with no declared deploy inputs, a bad app name, and an empty command', async () => {
    for (const app of ['nosuchapp', 'Umami', '', 'umami/../vpn']) {
      const h = harness()
      const result = await runCiExec({app, argv: DEPLOY}, h.deps)
      expect(result.ok, app).toBe(false)
      expect(h.store.calls, app).toEqual([])
      expect(h.oidcRequests, app).toEqual([])
    }
    const h = harness()
    const message = await stopped(h, [])
    expect(message).toContain('command')
    expect(h.store.calls).toEqual([])
  })

  it('reports a child that cannot start without quoting what the spawn error said', async () => {
    const h = harness()
    h.deps.spawn = () => {
      throw new Error(`spawn failed with env ${DEPLOY_RECORD.UMAMI_APP_SECRET}`)
    }
    const message = await stopped(h)
    expect(message).toContain('could not be started')
    expectNoSecret(message)
  })

  it('never prints a value in any failure: every scenario above, searched for every planted secret', async () => {
    const scenarios: Harness[] = [
      harness({'POST auth/github-actions/login': {status: 503}}),
      harness({'GET kv/data/umami/deploy': {status: 403}}),
      harness({'GET kv/data/umami/deploy': kvReply({UMAMI_APP_SECRET: DEPLOY_RECORD.UMAMI_APP_SECRET})}),
    ]
    for (const h of scenarios) {
      const message = await stopped(h)
      expectNoSecret(message)
      // Masks are the one place a value is named, and only on a run that went on.
      expectNoSecret(h.out.filter(line => !line.startsWith('::add-mask::')).join('\n'))
    }
  })
})

// ─── the build command: a second step of one app's job, with its own login (same job identity) and its own declared names ───

const KEEWEB_RECORD = {DROPBOX_APP_SECRET: 'dropbox-secret-for-tests-0001', KEEWEB_SSH_KEY: SSH_KEY}

// The checked-in manifest (apps/vault/config/inputs.json), not a fixture: the shipped requirements are what the job meets.
function keewebHarness(record: Record<string, unknown> = KEEWEB_RECORD) {
  return harness(
    {'GET kv/data/keeweb/deploy': kvReply(record)},
    {env: {CI: 'true', GITHUB_ENV: '/home/runner/_temp/set_env_1'}},
  )
}

const BUILD = ['bun', '--no-env-file', 'src/build.ts']

describe('infra ci exec: the build command', () => {
  it('hands a build step’s child only the names declared for build:<app>, and not the SSH key (an environment filter)', async () => {
    const h = keewebHarness()
    const result = await runCiExec({app: 'keeweb', command: 'build', argv: BUILD}, h.deps)
    expect(result).toEqual({ok: true, exitCode: 0})
    expect(h.spawned[0]?.argv).toEqual(BUILD)
    expect(h.spawned[0]?.env).toEqual({
      PATH: ENV.PATH,
      HOME: ENV.HOME,
      CI: 'true',
      DROPBOX_APP_SECRET: KEEWEB_RECORD.DROPBOX_APP_SECRET,
    })
    expect(h.out.join('\n')).toContain('ci exec: build:keeweb: 1 input(s) from the store, by name: DROPBOX_APP_SECRET')
    expect(h.out.join('\n')).not.toContain('KEEWEB_SSH_KEY')
    // The whole record is read with the same job identity, but only the declared names are masked and handed to the child.
    for (const line of SSH_KEY.split('\n').filter(entry => entry !== '')) {
      expect(h.out, line).not.toContain(`::add-mask::${line}`)
    }
  })

  it('gives the deploy step the SSH key and not the build’s secret, with the same login role', async () => {
    const h = keewebHarness()
    expect(await runCiExec({app: 'keeweb', argv: ['bun', 'src/deploy.ts']}, h.deps)).toEqual({ok: true, exitCode: 0})
    expect(h.spawned[0]?.env).toEqual({PATH: ENV.PATH, HOME: ENV.HOME, CI: 'true', KEEWEB_SSH_KEY: SSH_KEY})
    expect(h.out.join('\n')).toContain('ci exec: logged in to the store as role keeweb')
    expect(h.out.join('\n')).toContain('ci exec: deploy:keeweb: 1 input(s) from the store')
    // `deploy` is the default kind: naming it changes nothing.
    const named = keewebHarness()
    await runCiExec({app: 'keeweb', command: 'deploy', argv: ['bun', 'src/deploy.ts']}, named.deps)
    expect(named.spawned[0]?.env).toEqual(h.spawned[0]?.env)
  })

  it('opens one login and spends one read and one revoke-self per step: the role’s two uses cover each', async () => {
    for (const command of ['build', 'deploy'] as const) {
      const h = keewebHarness()
      await runCiExec({app: 'keeweb', command, argv: BUILD}, h.deps)
      expect(
        h.store.calls.map(call => `${call.method} ${call.path}`),
        command,
      ).toEqual(['POST auth/github-actions/login', 'GET kv/data/keeweb/deploy', 'POST auth/token/revoke-self'])
    }
  })

  it('does not ask a build for the SSH key, and still asks a deploy for it, naming the record', async () => {
    const {KEEWEB_SSH_KEY: _key, ...withoutKey} = KEEWEB_RECORD
    const build = keewebHarness(withoutKey)
    expect((await runCiExec({app: 'keeweb', command: 'build', argv: BUILD}, build.deps)).ok).toBe(true)
    expect(build.spawned).toHaveLength(1)

    const deploy = keewebHarness(withoutKey)
    const result = await runCiExec({app: 'keeweb', command: 'deploy', argv: BUILD}, deploy.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('KEEWEB_SSH_KEY')
    expect(result.ok ? '' : result.message).toContain('keeweb/deploy')
    expect(deploy.spawned).toEqual([])
  })

  it('keeps KEEWEB_SSH_KEY required in the shipped manifest, for the deploy and not the build', () => {
    const manifest = loadInputManifest()
    expect(manifest.inputs.KEEWEB_SSH_KEY).toMatchObject({requirement: 'required', uses: ['deploy:keeweb']})
    expect(manifest.inputs.DROPBOX_APP_SECRET).toMatchObject({requirement: 'required', uses: ['build:keeweb']})
  })

  // `rotate-deploy-key` signs for the apps that have a store certificate; the Mail-in-a-Box host has none, so for keeweb
  // the advice would send the operator to a command that cannot rotate this key. The shipped manifest keeps the key
  // required, so the production path reaches this message through the required-input check, not an optional-key branch.
  describe.each([
    ['missing', undefined],
    ['blank', ' \n'],
  ])('a %s KEEWEB_SSH_KEY, against the checked-in manifest', (_label, value) => {
    const record =
      value === undefined
        ? {DROPBOX_APP_SECRET: KEEWEB_RECORD.DROPBOX_APP_SECRET}
        : {...KEEWEB_RECORD, KEEWEB_SSH_KEY: value}

    it('names the manual runbook section and vault inputs set, never rotate-deploy-key or --github-copy', async () => {
      const h = keewebHarness(record)
      const result = await runCiExec({app: 'keeweb', argv: ['bun', 'src/deploy.ts']}, h.deps)
      const message = result.ok ? '' : result.message
      expect(result.ok).toBe(false)
      expect(message).toContain('KEEWEB_SSH_KEY')
      expect(message).toContain('keeweb/deploy')
      expect(message).toContain('KeeWeb deploy key')
      expect(message).toContain('docs/runbooks/vault.md')
      expect(message).toContain('vault inputs set KEEWEB_SSH_KEY --stdin')
      expect(message).not.toContain('rotate-deploy-key')
      expect(message).not.toContain('--github-copy')
      expect(message).not.toContain('infra vault inputs set <NAME>')
      expectNoSecret(message)
      expect(h.spawned).toEqual([])
      // The token is still ended, and the message is about the deploy: nothing started.
      expect(h.store.calls.map(call => call.path)).toContain('auth/token/revoke-self')
    })
  })

  it('leaves the generic required-input message for another app\u2019s missing required input, and the umami key message unchanged', async () => {
    const generic = harness({'GET kv/data/umami/deploy': kvReply({...DEPLOY_RECORD, UMAMI_DB_PASSWORD: ''})})
    const message = await stopped(generic)
    expect(message).toContain('infra vault inputs set <NAME>')
    expect(message).not.toContain('KeeWeb deploy key')
    const {UMAMI_SSH_KEY: _key, ...rest} = DEPLOY_RECORD
    const umamiKey = await stopped(harness({'GET kv/data/umami/deploy': kvReply(rest)}))
    expect(umamiKey).toContain('rotate-deploy-key --app umami')
    expect(umamiKey).not.toContain('KeeWeb deploy key')
  })

  it('stops a build whose secret is missing, by name, with the child never started', async () => {
    const h = keewebHarness({KEEWEB_SSH_KEY: SSH_KEY})
    const result = await runCiExec({app: 'keeweb', command: 'build', argv: BUILD}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('DROPBOX_APP_SECRET')
    expect(result.ok ? '' : result.message).toContain('build:keeweb')
    expect(h.spawned).toEqual([])
  })

  it('refuses an unknown command kind before any request, naming the two it takes', async () => {
    for (const command of ['provision', 'daily', 'Build', '']) {
      const h = keewebHarness()
      const result = await runCiExec({app: 'keeweb', command, argv: BUILD}, h.deps)
      expect(result.ok, command).toBe(false)
      const message = result.ok ? '' : result.message
      expect(message, command).toContain('build')
      expect(message, command).toContain('deploy')
      expect(message, command).toContain('Nothing was run')
      expect(h.store.calls, command).toEqual([])
      expect(h.oidcRequests, command).toEqual([])
    }
  })

  it('refuses a build for an app whose manifest declares none, before any request', async () => {
    const h = harness()
    const result = await runCiExec({app: 'umami', command: 'build', argv: BUILD}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('no inputs for build:umami')
    expect(h.store.calls).toEqual([])
  })

  it('passes the CI flag to keeweb only: no other app’s child sees it', async () => {
    const h = harness({}, {env: {CI: 'true'}})
    await umami(h)
    expect(Object.keys(h.spawned[0]?.env ?? {})).not.toContain('CI')
  })
})

describe('infra ci exec: the action', () => {
  it('exits with the child code, and prints a failure to stderr with exit 1', async () => {
    const failing = createCapturedCtx()
    const h = harness({'POST auth/github-actions/login': {status: 503}})
    await expect(ciExecAction({app: 'umami', argv: DEPLOY}, failing.ctx, h.deps)).rejects.toThrow(MockProcessExit)
    expect(failing.captured.exit).toEqual({code: 1})
    expect(failing.captured.stderr.join('')).toContain('sealed')

    const child = createCapturedCtx()
    const ran = harness({}, {exitCode: 3})
    await expect(ciExecAction({app: 'umami', argv: DEPLOY}, child.ctx, ran.deps)).rejects.toThrow(MockProcessExit)
    expect(child.captured.exit).toEqual({code: 3})
  })

  it('requires --app', async () => {
    const {ctx, captured} = createCapturedCtx()
    const h = harness()
    await expect(ciExecAction({app: undefined, argv: DEPLOY}, ctx, h.deps)).rejects.toThrow(MockProcessExit)
    expect(captured.stderr.join('')).toContain('--app')
    expect(h.store.calls).toEqual([])
  })
})

describe('infra ci exec: the checked-in manifest', () => {
  it('declares the five umami names for deploy:umami, from records the ci:umami reader can read', () => {
    const manifest = loadInputManifest()
    const declared = Object.values(manifest.inputs)
      .filter(input => input.uses.includes('deploy:umami'))
      .map(input => input.name)
      .toSorted()
    expect(declared).toEqual([
      'UMAMI_ADMIN_PASSWORD',
      'UMAMI_APP_SECRET',
      'UMAMI_DB_PASSWORD',
      'UMAMI_DOMAIN',
      'UMAMI_SSH_KEY',
    ])
  })
})

// The workflow's exact argv, through the registered goke command. The unit tests above call `runCiExec` directly, so
// a flag the parser swallowed (`--cwd` after `--`, `--app` before it) would pass them and break the deploy.
const WORKFLOW_ARGV = ['ci', 'exec', '--app', 'umami', '--', 'bun', 'run', '--cwd', 'apps/umami', 'deploy']

async function parsed(argv: string[]) {
  const seen: {app: string | undefined; argv: readonly string[]}[] = []
  const cli = goke('infra', {stdout: {write: () => {}}, stderr: {write: () => {}}, exit: () => {}})
  registerCiExec(cli, async request => {
    seen.push({app: request.app, argv: [...request.argv]})
  })
  cli.parse(['bun', 'infra', ...argv], {run: false})
  try {
    await cli.runMatchedCommand()
  } catch (error) {
    if (!(error instanceof GokeProcessExit)) throw error
  }
  return seen
}

describe('infra ci exec: the registered command, with the workflow argv', () => {
  it('hands the app and the child argv to the action intact, flags after -- included', async () => {
    expect(await parsed(WORKFLOW_ARGV)).toEqual([{app: 'umami', argv: ['bun', 'run', '--cwd', 'apps/umami', 'deploy']}])
  })

  it('hands --command to the action: build or deploy, before the --', async () => {
    const seen: unknown[] = []
    const cli = goke('infra', {stdout: {write: () => {}}, stderr: {write: () => {}}, exit: () => {}})
    registerCiExec(cli, async request => {
      seen.push(request)
    })
    cli.parse(['bun', 'infra', 'ci', 'exec', '--app', 'keeweb', '--command', 'build', '--', 'bun', 'src/build.ts'], {
      run: false,
    })
    await cli.runMatchedCommand()
    expect(seen).toEqual([{app: 'keeweb', command: 'build', argv: ['bun', 'src/build.ts']}])
  })

  it('keeps a child flag that looks like ours: --app after -- belongs to the child', async () => {
    expect(await parsed(['ci', 'exec', '--app', 'umami', '--', 'sh', '-c', 'echo hi', '--app', 'other'])).toEqual([
      {app: 'umami', argv: ['sh', '-c', 'echo hi', '--app', 'other']},
    ])
  })

  it('runs through the real entry point, with no network: a step with no ID token request stops on the id-token message, after the manifest accepted app and argv', async () => {
    const proc = Bun.spawn(
      [process.execPath, '--env-file=/dev/null', join(import.meta.dir, '..', '..', 'cli.ts'), ...WORKFLOW_ARGV],
      {
        // No ACTIONS_ID_TOKEN_REQUEST_*: the run stops before any request, so nothing here can reach a network.
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/tmp',
          GITHUB_ACTIONS: 'true',
          NO_COLOR: '1',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode).toBe(1)
    expect(stderr).toContain('id-token: write')
    expect(stderr).not.toContain('--app <app> is required')
    expect(stderr).not.toContain('Give the command to run')
    expect(stderr).not.toContain('declares no inputs')
    expect(stdout).toBe('')
  })
})

// The deploy chain reads no `.env`. `ci exec` hands the child an explicit environment, but Bun still loads a `.env` from the
// child's working directory into it unless the child command says not to, and a file there would add names the store
// never declared. The workflow's command carries `--no-env-file`; this runs the real spawn path to see that it holds.
const REPORT = 'report.json'

/** A temp working directory with a sentinel `.env` and a child script that writes what it can see into REPORT. */
function sandbox() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ci-exec-env-')))
  mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, '.env'), 'ENV_SENTINEL=leaked\nUMAMI_DB_PASSWORD=from-the-dotenv\n')
  writeFileSync(
    join(dir, 'child.ts'),
    [
      "import {writeFileSync} from 'node:fs'",
      'writeFileSync(process.argv[2] ?? "", JSON.stringify({',
      '  sentinel: process.env.ENV_SENTINEL ?? null,',
      '  dbPassword: process.env.UMAMI_DB_PASSWORD ?? null,',
      '  appSecret: process.env.UMAMI_APP_SECRET ?? null,',
      '}))',
      '',
    ].join('\n'),
  )
  return dir
}

async function runChild(bunArgs: string[]) {
  const dir = sandbox()
  const before = process.cwd()
  try {
    process.chdir(dir)
    const h = harness()
    // The real spawn: no injected `spawn`, so `Bun.spawn` runs the child in this directory.
    delete h.deps.spawn
    const result = await runCiExec(
      {app: 'umami', argv: [process.execPath, ...bunArgs, join(dir, 'child.ts'), join(dir, REPORT)]},
      h.deps,
    )
    const report = JSON.parse(readFileSync(join(dir, REPORT), 'utf8')) as Record<string, string | null>
    return {result, report}
  } finally {
    process.chdir(before)
    rmSync(dir, {recursive: true, force: true})
  }
}

describe('infra ci exec: a .env beside the child never reaches it', () => {
  it('is absent from a child run with --no-env-file: only the declared names are there', async () => {
    const {result, report} = await runChild(['--no-env-file'])
    expect(result).toEqual({ok: true, exitCode: 0})
    expect(report.sentinel).toBeNull()
    // The declared value, not the one the .env would have overwritten it with.
    expect(report.dbPassword).toBe(DEPLOY_RECORD.UMAMI_DB_PASSWORD)
    expect(report.appSecret).toBe(DEPLOY_RECORD.UMAMI_APP_SECRET)
  })

  it('is present without it, so the check above can fail: Bun loads a .env beside the child', async () => {
    const {report} = await runChild([])
    expect(report.sentinel).toBe('leaked')
  })
})
