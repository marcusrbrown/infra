import {describe, expect, it} from 'bun:test'
import {VAULT_APP_DIR, VAULT_SNAPSHOT_TOKEN_FILE, VAULT_SNAPSHOT_UNIT} from '../../../../../apps/vault/src/host'
import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  fakeSessionStore,
  fakeStore,
  forbiddenFetch,
  type FakeSessionOptions,
  type RouteHandler,
} from '../../lib/vault/__fixtures__/fakes'
import {
  INSTALL_SCRIPT,
  RUN_SCRIPT,
  runSnapshotToken,
  SNAPSHOT_TOKEN_PATH,
  snapshotTokenAction,
  type SshRun,
} from './snapshot-token'

const NEW_TOKEN = 'hvs.new-snapshot-token-0000000001'
const SECONDS_360_DAYS = 360 * 86_400
const INSTALLED = 'INFRA_SNAPSHOT_TOKEN_INSTALLED'
const READBACK_OK = 'INFRA_SNAPSHOT_READBACK_OK'

type Remote = Awaited<ReturnType<SshRun>>
type Phase = 'install' | 'readback' | 'run'

interface SshCall {
  phase: Phase
  argv: string[]
  stdin: string
}

/** Which of the three remote scripts an ssh call carries, read from its sentinels. */
function phaseOf(script: string): Phase {
  if (script.includes(INSTALLED)) return 'install'
  if (script.includes(READBACK_OK)) return 'readback'
  return 'run'
}

const reply = (exitCode: number | null, ...lines: string[]): Remote => ({
  exitCode,
  stdout: lines.map(line => `${line}\n`).join(''),
  stderr: '',
})

const DEFAULT_REPLIES: Record<Phase, Remote> = {
  install: reply(0, 'INFRA_SNAPSHOT_PREVIOUS acc-old-0001', INSTALLED),
  readback: reply(0, 'INFRA_SNAPSHOT_ACCESSOR acc-new-0001', 'INFRA_SNAPSHOT_PREVIOUS acc-old-0001', READBACK_OK),
  run: reply(0, 'INFRA_SNAPSHOT_RAN'),
}

function harness(
  options: {
    routes?: Record<string, RouteHandler>
    session?: FakeSessionOptions
    replies?: Partial<Record<Phase, Remote>>
  } = {},
) {
  const store = fakeStore({
    'POST auth/token/create/snapshot': {
      status: 200,
      body: {auth: {client_token: NEW_TOKEN, accessor: 'acc-new-0001', lease_duration: SECONDS_360_DAYS}},
    },
    'POST auth/token/revoke-accessor': {status: 204},
    ...options.routes,
  })
  const session = fakeSessionStore(options.session)
  const sshCalls: SshCall[] = []
  const events: string[] = []
  const ssh: SshRun = async (argv, request) => {
    const phase = phaseOf(argv.at(-1) ?? '')
    sshCalls.push({phase, argv: [...argv], stdin: request.stdin})
    events.push(phase)
    return options.replies?.[phase] ?? DEFAULT_REPLIES[phase]
  }
  const fetch: typeof store.fetch = async (input, init) => {
    if (String(input).includes('revoke-accessor')) events.push('revoke')
    return store.fetch(input, init)
  }
  const revokes = (): string[] =>
    store.calls
      .filter(call => call.path === 'auth/token/revoke-accessor')
      .map(call => (call.body as {accessor: string}).accessor)
  return {
    store,
    session,
    sshCalls,
    events,
    revokes,
    phases: (): Phase[] => sshCalls.map(call => call.phase),
    deps: {env: {VAULT_HOST: 'vault.example.test'}, fetch, session: session.store, ssh},
  }
}

const failure = (result: Awaited<ReturnType<typeof runSnapshotToken>>): string => (result.ok ? '' : result.message)
const report = (result: Awaited<ReturnType<typeof runSnapshotToken>>): string =>
  result.ok ? result.lines.join('\n') : result.message

describe('vault snapshot-token: issue, install, retire the old one, then run', () => {
  it('issues the token through the snapshot role with a long, fixed, non-renewable lifetime and no default policy', async () => {
    const h = harness()
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(true)
    const create = h.store.calls.find(call => call.path === 'auth/token/create/snapshot')
    expect(create?.body).toMatchObject({
      policies: ['snapshot'],
      ttl: '8640h',
      explicit_max_ttl: '8640h',
      renewable: false,
      no_default_policy: true,
    })
  })

  it('sends the token over ssh stdin to the install call only, never in argv, and logs it nowhere', async () => {
    const h = harness()
    const result = await runSnapshotToken({}, h.deps)

    const install = h.sshCalls.find(call => call.phase === 'install')
    expect(install?.stdin).toBe(`acc-new-0001\n${NEW_TOKEN}\n`)
    for (const call of h.sshCalls) expect(call.argv.join(' ')).not.toContain(NEW_TOKEN)
    for (const call of h.sshCalls.filter(entry => entry.phase !== 'install')) expect(call.stdin).toBe('')
    expect(JSON.stringify(result)).not.toContain(NEW_TOKEN)
    expect(h.session.calls.join(' ')).not.toContain(NEW_TOKEN)
  })

  it('connects as root to the validated vault host with pinned host keys, a fixed script, and no TTY', async () => {
    const h = harness()
    await runSnapshotToken({}, h.deps)

    for (const call of h.sshCalls) {
      expect(call.argv[0]).toBe('ssh')
      expect(call.argv).toContain('StrictHostKeyChecking=yes')
      expect(call.argv).toContain('BatchMode=yes')
      expect(call.argv.some(entry => entry.startsWith('UserKnownHostsFile='))).toBe(true)
      // The pinned file is the only host-key source: the system known_hosts is switched off.
      expect(call.argv[call.argv.indexOf('GlobalKnownHostsFile=/dev/null') - 1]).toBe('-o')
      expect(call.argv.indexOf('GlobalKnownHostsFile=/dev/null')).toBeGreaterThan(0)
      expect(call.argv).toContain('root@vault.example.test')
      expect(call.argv.at(-1)).not.toContain(NEW_TOKEN)
    }
    const script = h.sshCalls[0]?.argv.at(-1) ?? ''
    expect(script).toContain(SNAPSHOT_TOKEN_PATH)
    expect(script).toContain('X-Vault-Token')
  })

  it('runs the install, then retires the previous token, then starts the snapshot, and nothing else', async () => {
    const h = harness()
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(true)
    expect(h.events).toEqual(['install', 'revoke', 'run'])
    expect(h.revokes()).toEqual(['acc-old-0001'])
    expect(report(result)).toContain('Revoked the previous host snapshot token')
    expect(report(result)).toContain('acc-new-0001')
    expect(report(result)).toContain('Ran the snapshot service once')
  })

  it('has no previous token to revoke on a first install', async () => {
    const h = harness({replies: {install: reply(0, 'INFRA_SNAPSHOT_PREVIOUS', INSTALLED)}})
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(true)
    expect(h.revokes()).toEqual([])
  })

  it('refuses a previous accessor the host reports in a shape the store never issues, and revokes nothing for it', async () => {
    const h = harness({replies: {install: reply(0, 'INFRA_SNAPSHOT_PREVIOUS ../etc/passwd', INSTALLED)}})
    const result = await runSnapshotToken({}, h.deps)

    expect(h.revokes()).toEqual([])
    expect(result.ok).toBe(false)
    expect(failure(result)).toContain('previous')
  })
})

describe('vault snapshot-token: a snapshot run that fails after the install', () => {
  it('exits nonzero, says the new token IS installed, and says the previous token was revoked', async () => {
    const h = harness({replies: {run: reply(1, 'INFRA_SNAPSHOT_RUN_FAILED')}})
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(failure(result)).toContain('new token IS installed')
    expect(failure(result)).toContain('acc-new-0001')
    expect(failure(result)).toContain('Revoked the previous host snapshot token')
    expect(failure(result)).toContain('journalctl -u vault-raft-snapshot')
    expect(h.revokes()).toEqual(['acc-old-0001'])
  })

  it('does not take a zero exit without the run sentinel as a successful snapshot', async () => {
    const h = harness({replies: {run: reply(0)}})
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(failure(result)).toContain('new token IS installed')
  })

  it('exits nonzero through the action', async () => {
    const h = harness({replies: {run: reply(1, 'INFRA_SNAPSHOT_RUN_FAILED')}})
    const failed = createCapturedCtx()
    await expect(snapshotTokenAction({}, failed.ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(failed.captured.exit).toEqual({code: 1})
  })
})

describe('vault snapshot-token: the previous token cannot be revoked', () => {
  it('still starts the snapshot, then exits nonzero naming the accessor, with the new token installed', async () => {
    const h = harness({
      routes: {
        'POST auth/token/revoke-accessor': (call): {status: number} =>
          (call.body as {accessor: string}).accessor === 'acc-old-0001' ? {status: 500} : {status: 204},
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.phases()).toEqual(['install', 'run'])
    expect(failure(result)).toContain('acc-old-0001')
    expect(failure(result)).toContain('may still be valid')
    expect(failure(result)).toContain('new token IS installed')
  })
})

describe('vault snapshot-token: an install that did not report success', () => {
  it('reads back, and revokes only the new token, when the host rejected the install and the old token is still there', async () => {
    const h = harness({
      replies: {
        install: {exitCode: 1, stdout: 'INFRA_SNAPSHOT_VERIFY_FAILED\n', stderr: 'curl: (22) 403'},
        readback: reply(0, 'INFRA_SNAPSHOT_ACCESSOR acc-old-0001', READBACK_OK),
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.phases()).toEqual(['install', 'readback'])
    expect(h.revokes()).toEqual(['acc-new-0001'])
    expect(failure(result)).toContain('INFRA_SNAPSHOT_VERIFY_FAILED')
    expect(failure(result)).toContain('The new token was revoked')
    expect(failure(result)).toContain('previous token (accessor acc-old-0001) is still installed')
  })

  it('says no token is installed when the host had none, and revokes the new one', async () => {
    const h = harness({
      replies: {
        install: reply(75, 'INFRA_SNAPSHOT_LOCK_BUSY'),
        readback: reply(0, 'INFRA_SNAPSHOT_NONE', READBACK_OK),
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.revokes()).toEqual(['acc-new-0001'])
    expect(failure(result)).toContain('INFRA_SNAPSHOT_LOCK_BUSY')
    expect(failure(result)).toContain('no token is installed')
  })

  it('does not trust a zero exit without the installed sentinel: it reads back instead', async () => {
    const h = harness({
      replies: {
        install: reply(0, 'INFRA_SNAPSHOT_PREVIOUS acc-old-0001'),
        readback: reply(0, 'INFRA_SNAPSHOT_ACCESSOR acc-old-0001', READBACK_OK),
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.phases()).toEqual(['install', 'readback'])
    expect(h.revokes()).toEqual(['acc-new-0001'])
  })

  it('names the new accessor when it cannot revoke it', async () => {
    const h = harness({
      replies: {
        install: {exitCode: 255, stdout: '', stderr: 'ssh: connect to host failed'},
        readback: reply(0, 'INFRA_SNAPSHOT_ACCESSOR acc-old-0001', READBACK_OK),
      },
      routes: {'POST auth/token/revoke-accessor': {status: 500}},
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(failure(result)).toContain('acc-new-0001')
    expect(failure(result)).toContain('may still be valid')
  })

  it('treats a lost response after the commit as an install: the read-back shows the new token, so it revokes the old one and runs the snapshot', async () => {
    const h = harness({replies: {install: {exitCode: 255, stdout: '', stderr: 'client_loop: send disconnect'}}})
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(true)
    expect(h.phases()).toEqual(['install', 'readback', 'run'])
    expect(h.revokes()).toEqual(['acc-old-0001'])
    expect(report(result)).toContain('read-back')
    expect(report(result)).toContain('Ran the snapshot service once')
  })

  it('revokes nothing, exits nonzero, and reports an unknown state with recovery steps when the read-back fails too', async () => {
    const h = harness({
      replies: {
        install: {exitCode: 255, stdout: '', stderr: 'ssh: connect to host failed'},
        readback: {exitCode: 255, stdout: '', stderr: 'ssh: connect to host failed'},
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.revokes()).toEqual([])
    expect(h.phases()).toEqual(['install', 'readback'])
    const message = failure(result)
    expect(message).toContain('could not be confirmed')
    expect(message).toContain('acc-new-0001')
    expect(message).toContain('infra vault snapshot-token')
    expect(message).toContain(`grep '^X-Infra' ${SNAPSHOT_TOKEN_PATH}`)
    expect(message).not.toContain(NEW_TOKEN)
  })

  it('treats a read-back that timed out on the host lock as an unknown state: nothing revoked, recovery steps given', async () => {
    const h = harness({
      replies: {
        install: {exitCode: 255, stdout: '', stderr: 'client_loop: send disconnect'},
        readback: reply(75, 'INFRA_SNAPSHOT_READBACK_LOCK_TIMEOUT'),
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.revokes()).toEqual([])
    expect(h.phases()).toEqual(['install', 'readback'])
    const message = failure(result)
    expect(message).toContain('INFRA_SNAPSHOT_READBACK_LOCK_TIMEOUT')
    expect(message).toContain('could not be confirmed')
    expect(message).toContain('infra vault snapshot-token')
    expect(message).toContain(`grep '^X-Infra' ${SNAPSHOT_TOKEN_PATH}`)
  })

  it('fails closed on a read-back that exits 0 without its sentinel, and revokes nothing', async () => {
    const h = harness({
      replies: {
        install: {exitCode: 255, stdout: '', stderr: ''},
        readback: reply(0, 'INFRA_SNAPSHOT_ACCESSOR acc-new-0001'),
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.revokes()).toEqual([])
    expect(failure(result)).toContain('could not be confirmed')
  })

  it('fails closed on a read-back that names no accessor and does not say none', async () => {
    const h = harness({
      replies: {install: {exitCode: 255, stdout: '', stderr: ''}, readback: reply(0, READBACK_OK)},
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.revokes()).toEqual([])
  })

  it('refuses a token whose lifetime the store shortened, and revokes it before any ssh', async () => {
    const h = harness({
      routes: {
        'POST auth/token/create/snapshot': {
          status: 200,
          body: {auth: {client_token: NEW_TOKEN, accessor: 'acc-new-0001', lease_duration: 3600}},
        },
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.sshCalls).toHaveLength(0)
    expect(h.revokes()).toHaveLength(1)
  })
})

describe('vault snapshot-token: the host contract', () => {
  it('writes where the timer reads, as apps/vault/src/host.ts says', () => {
    expect(SNAPSHOT_TOKEN_PATH).toBe(VAULT_SNAPSHOT_TOKEN_FILE)
    expect(SNAPSHOT_TOKEN_PATH.startsWith(`${VAULT_APP_DIR}/`)).toBe(true)
    expect(RUN_SCRIPT).toContain(`systemctl start ${VAULT_SNAPSHOT_UNIT}.service`)
  })

  it('writes a curl header file with the token, which is what the timer script passes to curl --header', () => {
    expect(INSTALL_SCRIPT).toContain(String.raw`printf 'X-Vault-Token: %s\n' "$token"`)
  })

  it('never starts the snapshot service from the install script', () => {
    expect(INSTALL_SCRIPT).not.toContain('systemctl')
    expect(INSTALL_SCRIPT.indexOf(INSTALLED)).toBeGreaterThan(-1)
  })
})

describe('vault snapshot-token: what stops it before anything is sent', () => {
  it('needs the operator session', async () => {
    const h = harness({session: {release: {ok: false, failure: {kind: 'no-session', message: 'no session'}}}})
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.sshCalls).toHaveLength(0)
    expect(h.store.calls).toHaveLength(0)
  })

  it('refuses a vault host that is not a valid name, without a request', async () => {
    const guard = forbiddenFetch()
    const h = harness()
    const result = await runSnapshotToken({}, {...h.deps, env: {VAULT_HOST: '-oProxyCommand=x'}, fetch: guard.fetch})

    expect(result.ok).toBe(false)
    expect(guard.calls()).toBe(0)
    expect(h.sshCalls).toHaveLength(0)
  })

  it('accepts --address as the connect address only, keeping the pinned name for host-key checks', async () => {
    const h = harness()
    const result = await runSnapshotToken({address: '203.0.113.10'}, h.deps)

    expect(result.ok).toBe(true)
    const argv = h.sshCalls[0]?.argv ?? []
    expect(argv).toContain('HostName=203.0.113.10')
    expect(argv).toContain('root@vault.example.test')
  })

  it('checks the host key against the pinned name on every call when --address is given, and adds no alias without it', async () => {
    const withAddress = harness({replies: {install: {exitCode: 255, stdout: '', stderr: 'lost'}}})
    await runSnapshotToken({address: '203.0.113.10'}, withAddress.deps)
    expect(withAddress.phases()).toEqual(['install', 'readback', 'run'])
    for (const call of withAddress.sshCalls) {
      expect(call.argv, call.phase).toContain('HostName=203.0.113.10')
      expect(call.argv, call.phase).toContain('HostKeyAlias=vault.example.test')
      expect(
        call.argv.filter(entry => entry.startsWith('HostKeyAlias=')),
        call.phase,
      ).toHaveLength(1)
    }

    const without = harness()
    await runSnapshotToken({}, without.deps)
    for (const call of without.sshCalls) {
      expect(
        call.argv.some(entry => entry.startsWith('HostKeyAlias=')),
        call.phase,
      ).toBe(false)
      expect(
        call.argv.some(entry => entry.startsWith('HostName=')),
        call.phase,
      ).toBe(false)
    }
  })

  it('refuses an --address that ssh would read as an option or that is not an address', async () => {
    for (const address of ['-oProxyCommand=x', 'vault host', '999.1.1.1', '1.2.3', '']) {
      const h = harness()
      const result = await runSnapshotToken({address}, h.deps)

      expect(result.ok, address).toBe(false)
      expect(h.store.calls, address).toHaveLength(0)
      expect(h.sshCalls, address).toHaveLength(0)
    }
  })
})

describe('vault snapshot-token: the action', () => {
  it('prints the accessor lines and exits 0 on success, and exits 1 with the message on failure', async () => {
    const good = harness()
    const out = createCapturedCtx()
    await snapshotTokenAction({}, out.ctx, good.deps)
    expect(out.captured.stdout.join('\n')).toContain('acc-new-0001')
    expect(out.captured.stdout.join('\n')).not.toContain(NEW_TOKEN)

    const bad = harness({
      replies: {
        install: {exitCode: 1, stdout: '', stderr: 'nope'},
        readback: reply(0, 'INFRA_SNAPSHOT_ACCESSOR acc-old-0001', READBACK_OK),
      },
    })
    const failed = createCapturedCtx()
    await expect(snapshotTokenAction({}, failed.ctx, bad.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(failed.captured.exit).toEqual({code: 1})
  })
})
