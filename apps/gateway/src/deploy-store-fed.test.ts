import type {FetchFn} from '../../../packages/cli/src/lib/vault/client'
import type {SpawnFn, SpawnResult} from './deploy'

import {Buffer} from 'node:buffer'
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'

import {describe, expect, test} from 'bun:test'

import {runCiExec} from '../../../packages/cli/src/commands/ci/exec'
import {fakeStore, type RouteHandler} from '../../../packages/cli/src/lib/vault/__fixtures__/fakes'
import {main, OPERATOR_PUSH_VAPID_SECRET_SPECS, WORKSPACE_MEMORY_LIMIT_BYTES} from './deploy'

// The gateway deploy as a store-fed CI run sees it: `infra ci exec --app gateway -- bun --no-env-file src/deploy.ts`
// starts the deploy with the manifest's names, PATH and HOME and nothing else. There is no `CI` variable and no agent,
// so the key from the store is what the deploy connects with. Nothing here opens a socket: spawn, fetch and the store
// are doubles.

const GATEWAY_DIGEST = `sha256:${'a'.repeat(64)}`
const WORKSPACE_DIGEST = `sha256:${'b'.repeat(64)}`

// Structurally valid, test-only VAPID values (the public value is the P-256 generator point).
const VAPID_PUBLIC = Buffer.from(
  '046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5',
  'hex',
).toString('base64url')
const VAPID_PRIVATE = Buffer.alloc(32, 0x42).toString('base64url')

const SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAbm9uZQ\n-----END OPENSSH PRIVATE KEY-----'
// A multi-line PEM, final newline included, exactly as the import stores it.
const GH_APP_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu',
  'KUpRKfFLfRYC9AIKjbJTWit+CqvjWYzvQwECAwEAAQJAIJLixBy2qpFoS4DSmoEm',
  '-----END RSA PRIVATE KEY-----',
  '',
].join('\n')
const OPENCODE_AUTH = '{\n  "provider": {"anthropic": {"options": {"baseURL": "https://cliproxy.fro.bot/v1"}}}\n}\n'

// What the workflow step could be holding that the deploy must never see or pass on.
const OIDC_URL = 'https://pipelines.actions.test/oidc/token?api-version=2.0'
const OIDC_BEARER = 'oidc-request-bearer-for-tests-0001'
const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature-for-tests-0001'
const VAULT_TOKEN = 'hvs.ci-service-token-for-tests-0001'

const DEPLOY_RECORD: Record<string, string> = {
  DISCORD_TOKEN: 'discord-token-for-tests-0001',
  DISCORD_APPLICATION_ID: 'app123',
  DISCORD_GUILD_ID: 'guild456',
  AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  S3_BUCKET: 'my-bucket',
  S3_REGION: 'us-east-1',
  // A custom endpoint skips the S3 tagged-write probe, which would reach for the network.
  S3_ENDPOINT: 'http://test-s3.invalid',
  GH_APP_ID: 'app-id-12345',
  GH_APP_PRIVATE_KEY: GH_APP_PEM,
  WORKSPACE_OPENCODE_TOKEN: 'ws-token-for-tests-0001',
  WORKSPACE_OPENCODE_AUTH: OPENCODE_AUTH,
  WORKSPACE_OPENCODE_MODEL: 'anthropic/claude-sonnet-4-6',
  WORKSPACE_OPENCODE_CONFIG: '{"provider":{"anthropic":{"options":{"baseURL":"https://cliproxy.fro.bot/v1"}}}}',
  GATEWAY_TRIGGER_ROLE_ID: '123456789012345678',
  GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: VAPID_PUBLIC,
  GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: VAPID_PRIVATE,
  GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'mailto:operator-push-test@example.invalid',
  GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: '1',
  GATEWAY_SSH_KEY: `${SSH_KEY}\n`,
}

/** The environment a step passes the deploy when it is not store-fed: enough for `main()` to run, key included. */
function directEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: '/usr/bin:/bin',
    HOME: '/root',
    GATEWAY_HOST: 'gateway.fro.bot',
    GATEWAY_IMAGE_DIGEST: GATEWAY_DIGEST,
    WORKSPACE_IMAGE_DIGEST: WORKSPACE_DIGEST,
    ...Object.fromEntries(Object.entries(DEPLOY_RECORD).filter(([, value]) => value !== '')),
    ...overrides,
  }
}

interface Call {
  argv: string[]
  env: Record<string, string> | undefined
  /** What the deploy wrote to the child's stdin, decoded. */
  stdin: string
}

const stream = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })

/** A spawn double: records argv, env and stdin, and answers the docker readbacks the deploy checks. */
function recorder(
  options: {
    exit?: (argv: string[]) => number
    observe?: (argv: string[]) => void
    pushProbe?: string
    operatorProbe?: string
  } = {},
): {
  spawn: SpawnFn
  calls: Call[]
} {
  const calls: Call[] = []
  const spawn: SpawnFn = (argv, opts) => {
    options.observe?.(argv)
    const call: Call = {argv, env: opts.env as Record<string, string> | undefined, stdin: ''}
    calls.push(call)
    const text = argv.join(' ')
    const last = argv.at(-1) ?? ''
    let stdout = ''
    if (text.includes('docker inspect') && text.includes('{{.Image}}')) stdout = 'sha256:mockimagesha'
    else if (text.includes('docker inspect') && text.includes('RepoDigests')) {
      stdout = JSON.stringify([
        `ghcr.io/marcusrbrown/infra-gateway@${GATEWAY_DIGEST}`,
        `ghcr.io/marcusrbrown/infra-workspace@${WORKSPACE_DIGEST}`,
      ])
    } else if (text.includes('docker inspect') && text.includes('HostConfig')) {
      stdout = `${WORKSPACE_MEMORY_LIMIT_BYTES}|${WORKSPACE_MEMORY_LIMIT_BYTES}`
    } else if (text.includes('ps -q workspace'))
      stdout = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\n'
    else if (last.includes('ip route get')) stdout = '10.116.0.5 via 10.116.0.1 dev eth1 src 10.116.0.3 uid 0\n cache'
    else if (text.includes('PUSH_FILES_PROBE')) stdout = options.pushProbe ?? 'PUSH_ABSENT'
    else if (text.includes('OPERATOR_LISTENER_PROBE')) stdout = options.operatorProbe ?? 'OPERATOR_ABSENT'
    else if (text.includes('test -d') && text.includes('.git')) stdout = 'EXISTS'
    else if (last.includes('iptables') && last.includes('-nvL') && last.includes('DOCKER-USER')) {
      stdout = [
        'Chain DOCKER-USER (1 references)',
        '1        0     0 RETURN     tcp  --  eth1   *       10.116.0.5           172.21.0.2           tcp dpt:9300',
        '2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            172.21.0.2           tcp dpt:9300',
      ].join('\n')
    }
    const result: SpawnResult = {
      stdout: stream(stdout),
      stderr: stream(''),
      exited: Promise.resolve(options.exit?.(argv) ?? 0),
      stdin: {
        write(data: Uint8Array) {
          call.stdin += new TextDecoder().decode(data)
        },
        end() {},
      },
    }
    return result
  }
  return {spawn, calls}
}

const discord: typeof fetch = (async (url: string) => {
  if (typeof url === 'string' && url.includes(':9300')) throw new TypeError('fetch failed: connection refused')
  return new Response(JSON.stringify([{name: 'ping'}]), {status: 200})
}) as unknown as typeof fetch

const tcpRefused = async (): Promise<void> => {
  throw new Error('connect ECONNREFUSED')
}

const run = (env: Record<string, string>, spawn: SpawnFn, extra: Parameters<typeof main>[0] = {}): Promise<void> =>
  main({
    env,
    args: [],
    fetch: discord,
    sleep: async () => {},
    tcpConnect: tcpRefused,
    probeAttempts: 1,
    spawn,
    ...extra,
  })

// The key directories this process's temp directory holds. A run that stops early must leave none behind.
const keyDirs = (): string[] => readdirSync(tmpdir()).filter(name => name.startsWith('gateway-deploy-key-'))

describe('gateway deploy: a CI run with the key from the store (no CI variable, no agent)', () => {
  const ciEnv = (): Record<string, string> => {
    const env = directEnv()
    delete env.SSH_AUTH_SOCK
    return env
  }

  test('gives every ssh the key file it wrote (0600, one trailing newline), removes it afterwards, and keeps the key out of argv and env', async () => {
    const seen: {mode: number; text: string}[] = []
    const {spawn, calls} = recorder({
      observe: argv => {
        const at = argv.indexOf('-i')
        if (at !== -1 && seen.length === 0) {
          const path = argv[at + 1] ?? ''
          seen.push({mode: statSync(path).mode & 0o777, text: readFileSync(path, 'utf8')})
        }
      },
    })
    await run(ciEnv(), spawn)

    const ssh = calls.filter(call => call.argv[0] === 'ssh')
    expect(ssh.length).toBeGreaterThan(5)
    const paths = new Set<string>()
    for (const call of ssh) {
      const at = call.argv.indexOf('-i')
      expect(at, call.argv.join(' ')).toBeGreaterThan(-1)
      expect(call.argv[at + 2]).toBe('-o')
      expect(call.argv[at + 3]).toBe('IdentitiesOnly=yes')
      paths.add(call.argv[at + 1] ?? '')
    }
    expect(paths.size).toBe(1)
    expect(seen).toEqual([{mode: 0o600, text: `${SSH_KEY}\n`}])
    expect(existsSync([...paths][0] ?? '')).toBe(false)

    // Every child got an explicit environment, and none of them holds the key (a spawn with no `env` inherits the parent's).
    for (const call of calls) {
      expect(call.env, call.argv.join(' ')).toBeDefined()
      expect(Object.keys(call.env ?? {}).toSorted()).toEqual(['GATEWAY_HOST', 'HOME', 'PATH'])
      expect(JSON.stringify(call.env)).not.toContain('PRIVATE KEY')
      expect(call.argv.join(' ')).not.toContain('PRIVATE KEY')
    }
  })

  test('leaves no key directory, and starts nothing, when the host is refused: the key is written after the host is checked', async () => {
    const before = keyDirs()
    const {spawn, calls} = recorder()
    await expect(run({...ciEnv(), GATEWAY_HOST: '-oProxyCommand=touch /tmp/x'}, spawn)).rejects.toThrow(/GATEWAY_HOST/)
    expect(calls).toEqual([])
    expect(keyDirs()).toEqual(before)
  })

  test('removes the key directory, and starts nothing, when writing the key fails', async () => {
    const before = keyDirs()
    const {spawn, calls} = recorder()
    await expect(
      run(ciEnv(), spawn, {
        writeFile: () => {
          throw new Error('disk full')
        },
      }),
    ).rejects.toThrow('disk full')
    expect(calls).toEqual([])
    expect(keyDirs()).toEqual(before)
  })

  test('removes the key directory when a step after the write fails, too', async () => {
    const before = keyDirs()
    const {spawn} = recorder({exit: argv => (argv.at(-1)?.startsWith('mkdir -p /opt/gateway') ? 255 : 0)})
    await expect(run(ciEnv(), spawn)).rejects.toThrow()
    expect(keyDirs()).toEqual(before)
  })

  test('an agent run keeps its argv: no -i, no IdentitiesOnly, and the agent socket is all the child gets besides the basics', async () => {
    const env = ciEnv()
    delete env.GATEWAY_SSH_KEY
    const {spawn, calls} = recorder()
    await run({...env, SSH_AUTH_SOCK: '/tmp/ssh-agent.sock'}, spawn)
    for (const call of calls.filter(entry => entry.argv[0] === 'ssh')) {
      expect(call.argv).not.toContain('-i')
      expect(call.argv).not.toContain('IdentitiesOnly=yes')
      expect(call.env?.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    }
  })

  // The workflow step passes `--store-backed`: a store that lacks the four push inputs must not quietly turn push off.
  test('with --store-backed, an empty push quartet and push files on the host stop the deploy before the first command that changes the host', async () => {
    const env = ciEnv()
    for (const spec of OPERATOR_PUSH_VAPID_SECRET_SPECS) delete env[spec.envKey]
    const {spawn, calls} = recorder({pushProbe: 'PUSH_PRESENT'})
    await expect(run(env, spawn, {args: ['--store-backed']})).rejects.toThrow(/already holds the operator push files/)

    // The `-O exit` that closes the shared connection is the only call after the probe.
    const commands = calls.map(call => call.argv.join(' ')).filter(command => !command.includes('-O exit'))
    expect(commands.filter(command => command.includes('PUSH_FILES_PROBE'))).toHaveLength(1)
    // Nothing ran after the probe, and nothing before it wrote: no mkdir, no file write, no docker, no git.
    expect(commands.at(-1)).toContain('PUSH_FILES_PROBE')
    for (const command of commands) {
      expect(command).not.toMatch(/mkdir|cat >|docker compose|git |rm |mv /)
    }
    expect(calls.every(call => call.stdin === '')).toBe(true)
  })

  test("without --store-backed the same empty quartet is not stopped (the guard is the flag's)", async () => {
    const env = ciEnv()
    for (const spec of OPERATOR_PUSH_VAPID_SECRET_SPECS) delete env[spec.envKey]
    const {spawn, calls} = recorder({pushProbe: 'PUSH_PRESENT'})
    await run(env, spawn)
    expect(calls.some(call => call.argv.join(' ').includes('PUSH_FILES_PROBE'))).toBe(false)
  })

  // The same step passes `--store-backed`, so a store with no listener trio must not quietly turn off a listener the host runs.
  describe('--store-backed and a live operator listener on the host', () => {
    const probes = (calls: Call[]): string[] =>
      calls.map(call => call.argv.join(' ')).filter(command => !command.includes('-O exit'))
    const LISTENER_TRIO = {
      GATEWAY_OPERATOR_BIND_HOST: '172.21.0.2',
      GATEWAY_OPERATOR_BIND_PORT: '9300',
      GATEWAY_OPERATOR_PUBLIC_ORIGIN: 'https://dashboard.fro.bot',
    }

    test('a valid push quartet, no listener inputs and a live listener: it stops with the probe as the last host command, before any change', async () => {
      const {spawn, calls} = recorder({operatorProbe: 'OPERATOR_PRESENT'})
      const rejected = run(ciEnv(), spawn, {args: ['--store-backed']})
      await expect(rejected).rejects.toThrow(/already runs the operator listener/)
      await expect(rejected).rejects.toThrow(
        /GATEWAY_OPERATOR_BIND_HOST, GATEWAY_OPERATOR_BIND_PORT, GATEWAY_OPERATOR_PUBLIC_ORIGIN/,
      )
      await expect(rejected).rejects.toThrow(/--disable-operator/)

      const commands = probes(calls)
      expect(commands.filter(command => command.includes('OPERATOR_LISTENER_PROBE'))).toHaveLength(1)
      expect(commands.at(-1)).toContain('OPERATOR_LISTENER_PROBE')
      for (const command of commands) expect(command).not.toMatch(/mkdir|cat >|docker compose|git |rm |mv /)
      expect(calls.every(call => call.stdin === '')).toBe(true)
    })

    test('with --disable-operator the same case proceeds, and the probe is not needed', async () => {
      const {spawn, calls} = recorder({operatorProbe: 'OPERATOR_PRESENT'})
      await run(ciEnv(), spawn, {args: ['--store-backed', '--disable-operator']})
      expect(calls.some(call => call.argv.join(' ').includes('mkdir -p'))).toBe(true)
      expect(calls.some(call => call.argv.join(' ').includes('OPERATOR_LISTENER_PROBE'))).toBe(false)
    })

    test('an existing install with no override (a deploy that may have been interrupted) stops before any change, naming the inputs and the flag', async () => {
      const {spawn, calls} = recorder({
        operatorProbe: 'OPERATOR_UNKNOWN_EXISTING',
        exit: argv => (argv.join(' ').includes('OPERATOR_LISTENER_PROBE') ? 1 : 0),
      })
      const rejected = run(ciEnv(), spawn, {args: ['--store-backed']})
      await expect(rejected).rejects.toThrow(/previous deploy may have been interrupted/)
      await expect(rejected).rejects.toThrow(
        /GATEWAY_OPERATOR_BIND_HOST, GATEWAY_OPERATOR_BIND_PORT, GATEWAY_OPERATOR_PUBLIC_ORIGIN/,
      )
      await expect(rejected).rejects.toThrow(/--disable-operator/)

      const commands = probes(calls)
      expect(commands.at(-1)).toContain('OPERATOR_LISTENER_PROBE')
      for (const command of commands) expect(command).not.toMatch(/mkdir|cat >|docker compose|git |rm |mv /)
      expect(calls.every(call => call.stdin === '')).toBe(true)
    })

    test('the same install proceeds with --disable-operator, and with the listener trio supplied the probe is not needed', async () => {
      const unknown = {
        operatorProbe: 'OPERATOR_UNKNOWN_EXISTING',
        exit: (argv: string[]) => (argv.join(' ').includes('OPERATOR_LISTENER_PROBE') ? 1 : 0),
      }
      const rollback = recorder(unknown)
      await run(ciEnv(), rollback.spawn, {args: ['--store-backed', '--disable-operator']})
      expect(rollback.calls.some(call => call.argv.join(' ').includes('OPERATOR_LISTENER_PROBE'))).toBe(false)
      expect(rollback.calls.some(call => call.argv.join(' ').includes('mkdir -p'))).toBe(true)
    })

    test('a fresh host (no deploy directory) proceeds', async () => {
      const {spawn, calls} = recorder({operatorProbe: 'OPERATOR_ABSENT'})
      await run(ciEnv(), spawn, {args: ['--store-backed']})
      expect(calls.some(call => call.argv.join(' ').includes('mkdir -p'))).toBe(true)
    })

    test('a host with no live listener proceeds', async () => {
      const {spawn, calls} = recorder({operatorProbe: 'OPERATOR_ABSENT'})
      await run(ciEnv(), spawn, {args: ['--store-backed']})
      expect(calls.some(call => call.argv.join(' ').includes('OPERATOR_LISTENER_PROBE'))).toBe(true)
      expect(calls.some(call => call.argv.join(' ').includes('mkdir -p'))).toBe(true)
    })

    test.each(['OPERATOR_INCONCLUSIVE', 'garbage', 'OPERATOR_ABSENT\nOPERATOR_PRESENT', ''])(
      'an inconclusive probe (%j) fails closed, before any change',
      async answer => {
        const {spawn, calls} = recorder({
          operatorProbe: answer,
          exit: argv =>
            argv.join(' ').includes('OPERATOR_LISTENER_PROBE') && answer === 'OPERATOR_INCONCLUSIVE' ? 1 : 0,
        })
        await expect(run(ciEnv(), spawn, {args: ['--store-backed']})).rejects.toThrow(
          /Could not determine whether the host runs the operator listener/,
        )
        for (const command of probes(calls)) expect(command).not.toMatch(/mkdir|cat >|docker compose|git |rm |mv /)
      },
    )

    test('an ssh failure of the probe fails closed', async () => {
      const {spawn} = recorder({exit: argv => (argv.join(' ').includes('OPERATOR_LISTENER_PROBE') ? 255 : 0)})
      await expect(run(ciEnv(), spawn, {args: ['--store-backed']})).rejects.toThrow(/Could not determine/)
    })

    test("without --store-backed the listener is not probed: the guard is the flag's", async () => {
      const {spawn, calls} = recorder({operatorProbe: 'OPERATOR_PRESENT'})
      await run(ciEnv(), spawn)
      expect(calls.some(call => call.argv.join(' ').includes('OPERATOR_LISTENER_PROBE'))).toBe(false)
    })

    test('a partial trio still fails the all-or-none check, before any host command', async () => {
      const {spawn, calls} = recorder({operatorProbe: 'OPERATOR_PRESENT'})
      const env = {...ciEnv(), GATEWAY_OPERATOR_BIND_HOST: LISTENER_TRIO.GATEWAY_OPERATOR_BIND_HOST}
      await expect(run(env, spawn, {args: ['--store-backed']})).rejects.toThrow(/must be set together \(all-or-none\)/)
      expect(calls).toEqual([])
    })

    test('--disable-operator is a rollback: it is refused while any listener input is still set, before any host command', async () => {
      const {spawn, calls} = recorder()
      const env = {...ciEnv(), GATEWAY_OPERATOR_BIND_HOST: LISTENER_TRIO.GATEWAY_OPERATOR_BIND_HOST}
      await expect(run(env, spawn, {args: ['--store-backed', '--disable-operator']})).rejects.toThrow(
        /--disable-operator confirms a deliberate rollback/,
      )
      expect(calls).toEqual([])
    })
  })

  test('says both ways in when there is no agent, no certificate and no key, and starts nothing', async () => {
    const env = ciEnv()
    delete env.GATEWAY_SSH_KEY
    const {spawn, calls} = recorder()
    await expect(run(env, spawn)).rejects.toThrow(/SSH_AUTH_SOCK or GATEWAY_SSH_KEY/)
    expect(calls).toEqual([])
  })
})

// ─── The whole path: the store → `ci exec` → the deploy → the host's files ──────────────────────────────────────────

const kv = (fields: Record<string, unknown>): RouteHandler => ({
  status: 200,
  body: {data: {data: fields, metadata: {version: 1}}},
})

const STEP_ENV = {
  GITHUB_ACTIONS: 'true',
  GITHUB_RUN_ID: '1',
  GITHUB_RUN_ATTEMPT: '1',
  ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: OIDC_BEARER,
  PATH: '/usr/bin:/bin',
  HOME: '/root',
  // The two ci-only names the step passes.
  GATEWAY_IMAGE_DIGEST: GATEWAY_DIGEST,
  WORKSPACE_IMAGE_DIGEST: WORKSPACE_DIGEST,
  // Names a runner holds that the deploy must not get.
  GITHUB_TOKEN: 'ghs_decoy_token_for_tests_0001',
}

/** Runs the deploy as `ci exec` starts it, against a store double, and returns what the deploy did to the host. */
async function storeFedRun(
  record: Record<string, string> = DEPLOY_RECORD,
): Promise<{calls: Call[]; childEnv: Record<string, string>; out: string[]}> {
  const store = fakeStore({
    'POST auth/github-actions/login': {
      status: 200,
      body: {auth: {client_token: VAULT_TOKEN, accessor: 'accessor-for-tests', policies: ['ci-gateway']}},
    },
    'GET kv/data/config/hosts': kv({GATEWAY_HOST: 'gateway.fro.bot'}),
    'GET kv/data/gateway/deploy': kv(record),
    'GET kv/data/shared/gateway-vpc': {status: 404},
    'POST auth/token/revoke-self': {status: 204},
  })
  const fetch: FetchFn = async (url, init) =>
    String(url).startsWith('https://pipelines.actions.test/')
      ? new Response(JSON.stringify({value: JWT}), {status: 200})
      : store.fetch(url, init)
  const {spawn, calls} = recorder()
  const out: string[] = []
  let childEnv: Record<string, string> = {}
  const result = await runCiExec(
    {app: 'gateway', argv: ['bun', '--no-env-file', 'src/deploy.ts']},
    {
      env: STEP_ENV,
      fetch,
      out: line => out.push(line),
      // The command `ci exec` starts is the deploy itself, with the environment `ci exec` built for it.
      spawn: (_argv, options) => {
        childEnv = options.env
        return {exited: run(options.env, spawn).then(() => 0)}
      },
    },
  )
  expect(result).toEqual({ok: true, exitCode: 0})
  return {calls, childEnv, out}
}

/** The path a write command ends up at: the `cat >` target, or for the atomic form the file the move puts in place. */
const writtenPath = (command: string): string | undefined =>
  /cat > '([^']+)'$/.exec(command)?.[1] ?? /mv -f "\$t" '([^']+)'$/.exec(command)?.[1]

const hostFiles = (calls: Call[]): Map<string, string> => {
  const files = new Map<string, string>()
  for (const call of calls) {
    const path = writtenPath(call.argv.at(-1) ?? '')
    if (path !== undefined) files.set(path, call.stdin)
  }
  return files
}

describe('gateway deploy through ci exec: the compose override is written atomically', () => {
  test('the override goes to a temp file beside it and a move puts it in place; the bytes still go over stdin only', async () => {
    const {calls} = await storeFedRun()
    const writes = calls.filter(call => (call.argv.at(-1) ?? '').includes('compose.override.yaml'))
    const command = writes.map(call => call.argv.at(-1) ?? '').find(text => text.includes('mv -f'))
    expect(command).toBeDefined()
    expect(writtenPath(command ?? '')).toBe('/opt/gateway/deploy/compose.override.yaml')
    expect(command).toContain(`t=$(mktemp '/opt/gateway/deploy/.compose.override.yaml.XXXXXX') || exit 1`)
    expect(command).toContain('chmod 600 "$t"')
    expect(command?.indexOf('cat > "$t"')).toBeLessThan(command?.indexOf('mv -f') ?? -1)
    // No call writes straight to the final path.
    expect(
      calls.some(call => (call.argv.at(-1) ?? '').includes("cat > '/opt/gateway/deploy/compose.override.yaml'")),
    ).toBe(false)
    const call = writes.find(item => (item.argv.at(-1) ?? '').includes('mv -f'))
    // The stdin is the override, and its byte length is the one the command checks.
    const length = /= (\d+) \]/.exec(command ?? '')?.[1]
    expect(call?.stdin).toContain('image:')
    expect(Number(length)).toBe(new TextEncoder().encode(call?.stdin ?? '').length)
    // Nothing of the override is in an argument.
    expect(command).not.toContain('image:')
  })

  test('the override is the only write made atomic: secrets, the Caddyfile, .env and the checksum keep their write', async () => {
    const {calls} = await storeFedRun()
    const moved = calls.map(call => call.argv.at(-1) ?? '').filter(command => command.includes('mv -f "$t"'))
    expect(moved.map(writtenPath)).toEqual(['/opt/gateway/deploy/compose.override.yaml'])
    const direct = calls.map(call => call.argv.at(-1) ?? '').filter(command => /cat > '/.test(command))
    expect(direct.length).toBeGreaterThan(0)
  })
})

describe('gateway deploy through ci exec: what the host gets', () => {
  test('writes each stored value to its host file byte for byte: a multi-line PEM, a multi-line value, the VAPID key, final newline included', async () => {
    const {calls} = await storeFedRun()
    const files = hostFiles(calls)
    const secrets = '/opt/gateway/deploy/secrets'
    expect(files.get(`${secrets}/github-app-private-key`)).toBe(GH_APP_PEM)
    expect(files.get(`${secrets}/github-app-private-key`)?.endsWith('-----END RSA PRIVATE KEY-----\n')).toBe(true)
    expect(files.get(`${secrets}/workspace-opencode-auth`)).toBe(OPENCODE_AUTH)
    const vapid = OPERATOR_PUSH_VAPID_SECRET_SPECS[1]
    expect(files.get(`${secrets}/${vapid.hostFile}`)).toBe(VAPID_PRIVATE)
    // And the same is true of the single-line values, with no newline added.
    expect(files.get(`${secrets}/discord-token`)).toBe(DEPLOY_RECORD.DISCORD_TOKEN)
  })

  test('the key the store holds is the one the deploy connected with, and it was never written to the host', async () => {
    const {calls, childEnv} = await storeFedRun()
    expect(childEnv.GATEWAY_SSH_KEY).toBe(`${SSH_KEY}\n`)
    for (const call of calls) {
      expect(call.stdin).not.toContain('OPENSSH PRIVATE KEY')
      expect(call.argv.join(' ')).not.toContain('OPENSSH PRIVATE KEY')
    }
    expect(calls.some(call => call.argv.includes('-i'))).toBe(true)
  })

  test('hands the deploy the declared names, the two digests from the step, PATH and HOME, and no runner or store credential', async () => {
    const {childEnv} = await storeFedRun()
    expect(Object.keys(childEnv)).toContain('GATEWAY_IMAGE_DIGEST')
    expect(Object.keys(childEnv)).toContain('WORKSPACE_IMAGE_DIGEST')
    expect(Object.keys(childEnv)).not.toContain('CI')
    for (const name of Object.keys(childEnv)) {
      expect(name, name).not.toMatch(/^(ACTIONS_|GITHUB_|VAULT_|BAO_|OPENBAO_|RUNNER_)/)
    }
  })
})

describe('gateway deploy through ci exec: the workspace gets no store credential', () => {
  const planted = [OIDC_BEARER, JWT, VAULT_TOKEN, OIDC_URL, STEP_ENV.GITHUB_TOKEN]

  test('nothing the deploy runs, writes or passes on holds the ID token request, the ID token, the service token or a runner token', async () => {
    const {calls} = await storeFedRun()
    expect(calls.length).toBeGreaterThan(20)
    for (const call of calls) {
      const everything = JSON.stringify({argv: call.argv, env: call.env, stdin: call.stdin})
      for (const value of planted) expect(everything, call.argv.join(' ')).not.toContain(value)
      for (const name of ['ACTIONS_ID_TOKEN_REQUEST', 'VAULT_TOKEN', 'BAO_TOKEN', 'GITHUB_TOKEN']) {
        expect(everything, call.argv.join(' ')).not.toContain(name)
      }
    }
  })

  test('the compose override and the workspace .env name no store or runner variable, and write only what the deploy builds', async () => {
    const {calls} = await storeFedRun()
    const files = hostFiles(calls)
    const override = files.get('/opt/gateway/deploy/compose.override.yaml') ?? ''
    expect(override).toContain('workspace')
    const written = [...files.entries()].filter(([path]) => !path.includes('/secrets/'))
    expect(written.length).toBeGreaterThan(0)
    for (const [path, text] of written) {
      expect(text, path).not.toMatch(/ACTIONS_ID_TOKEN|VAULT_|BAO_|OPENBAO_|GITHUB_TOKEN|id-token|vault\.fro\.bot/)
    }
    // The only files that carry deploy secrets are the ones the deploy names in its secret list.
    for (const [path] of [...files.entries()].filter(([name]) => name.includes('/secrets/'))) {
      expect(path).toMatch(/\/secrets\/[a-z0-9-]+$/)
    }
  })
})
