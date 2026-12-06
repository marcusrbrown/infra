import {describe, expect, it} from 'bun:test'
import {
  VAULT_APP_DIR,
  VAULT_SNAPSHOT_TOKEN_ACCESSOR_FILE,
  VAULT_SNAPSHOT_TOKEN_FILE,
  VAULT_SNAPSHOT_UNIT,
} from '../../../../../apps/vault/src/host'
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
  runSnapshotToken,
  SNAPSHOT_TOKEN_ACCESSOR_PATH,
  SNAPSHOT_TOKEN_PATH,
  snapshotTokenAction,
  type SshRun,
} from './snapshot-token'

const NEW_TOKEN = 'hvs.new-snapshot-token-0000000001'
const SECONDS_360_DAYS = 360 * 86_400
const INSTALLED = 'INFRA_SNAPSHOT_TOKEN_INSTALLED'

interface SshCall {
  argv: string[]
  stdin: string
}

function harness(
  options: {
    routes?: Record<string, RouteHandler>
    session?: FakeSessionOptions
    ssh?: (call: SshCall) => Awaited<ReturnType<SshRun>>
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
  const ssh: SshRun = async (argv, request) => {
    const call = {argv: [...argv], stdin: request.stdin}
    sshCalls.push(call)
    return (
      options.ssh?.(call) ?? {
        exitCode: 0,
        stdout: `INFRA_SNAPSHOT_PREVIOUS acc-old-0001\nINFRA_SNAPSHOT_RAN\n${INSTALLED}\n`,
        stderr: '',
      }
    )
  }
  return {
    store,
    session,
    sshCalls,
    deps: {env: {VAULT_HOST: 'vault.example.test'}, fetch: store.fetch, session: session.store, ssh},
  }
}

describe('vault snapshot-token: issue, install, verify, retire the old one', () => {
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

  it('installs the token over ssh stdin and never in argv, and logs it nowhere', async () => {
    const h = harness()
    const result = await runSnapshotToken({}, h.deps)

    expect(h.sshCalls).toHaveLength(1)
    const call = h.sshCalls[0]
    expect(call?.stdin).toBe(`acc-new-0001\n${NEW_TOKEN}\n`)
    expect(call?.argv.join(' ')).not.toContain(NEW_TOKEN)
    expect(JSON.stringify(result)).not.toContain(NEW_TOKEN)
    expect(h.session.calls.join(' ')).not.toContain(NEW_TOKEN)
  })

  it('connects as root to the validated vault host with pinned host keys, a fixed script, and no TTY', async () => {
    const h = harness()
    await runSnapshotToken({}, h.deps)

    const argv = h.sshCalls[0]?.argv ?? []
    expect(argv[0]).toBe('ssh')
    expect(argv).toContain('StrictHostKeyChecking=yes')
    expect(argv).toContain('BatchMode=yes')
    expect(argv.some(entry => entry.startsWith('UserKnownHostsFile='))).toBe(true)
    expect(argv).toContain('root@vault.example.test')
    const script = argv.at(-1) ?? ''
    expect(script).toContain(SNAPSHOT_TOKEN_PATH)
    expect(script).toContain(SNAPSHOT_TOKEN_ACCESSOR_PATH)
    expect(script).toContain('X-Vault-Token')
    expect(script).not.toContain(NEW_TOKEN)
  })

  it('verifies the new token against the snapshot endpoint on the host before it replaces the old one', async () => {
    const h = harness()
    await runSnapshotToken({}, h.deps)

    const script = h.sshCalls[0]?.argv.at(-1) ?? ''
    expect(script.indexOf('--header "@$new"')).toBeGreaterThan(-1)
    expect(script.indexOf('--header "@$new"')).toBeLessThan(script.indexOf('mv -f "$new" "$t"'))
    expect(script).toContain('systemctl start vault-raft-snapshot.service')
  })

  it('revokes the previous host token after the new one is installed, and says so', async () => {
    const h = harness()
    const result = await runSnapshotToken({}, h.deps)

    const revokes = h.store.calls.filter(call => call.path === 'auth/token/revoke-accessor')
    expect(revokes.map(call => (call.body as {accessor: string}).accessor)).toEqual(['acc-old-0001'])
    expect(result.ok && result.lines.join('\n')).toContain('Revoked the previous host snapshot token')
    expect(result.ok && result.lines.join('\n')).toContain('acc-new-0001')
  })

  it('has no previous token to revoke on a first install', async () => {
    const h = harness({
      ssh: () => ({exitCode: 0, stdout: `INFRA_SNAPSHOT_PREVIOUS \nINFRA_SNAPSHOT_RAN\n${INSTALLED}\n`, stderr: ''}),
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(true)
    expect(h.store.calls.filter(call => call.path === 'auth/token/revoke-accessor')).toHaveLength(0)
  })

  it('reports a snapshot run that failed after the install as a warning, with the token still installed', async () => {
    const h = harness({
      ssh: () => ({
        exitCode: 0,
        stdout: `INFRA_SNAPSHOT_PREVIOUS \nINFRA_SNAPSHOT_RUN_FAILED\n${INSTALLED}\n`,
        stderr: '',
      }),
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(true)
    expect(result.ok && result.lines.join('\n')).toContain('journalctl -u vault-raft-snapshot')
  })

  it('revokes the new token and keeps the old one when the host rejects the install', async () => {
    const h = harness({ssh: () => ({exitCode: 1, stdout: 'INFRA_SNAPSHOT_VERIFY_FAILED\n', stderr: 'curl: (22) 403'})})
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    const revokes = h.store.calls.filter(call => call.path === 'auth/token/revoke-accessor')
    expect(revokes.map(call => (call.body as {accessor: string}).accessor)).toEqual(['acc-new-0001'])
    expect(!result.ok && result.message).toContain('The new token was revoked')
    expect(!result.ok && result.message).toContain('previous token is unchanged')
  })

  it('does not trust a zero exit without the installed sentinel', async () => {
    const h = harness({ssh: () => ({exitCode: 0, stdout: 'INFRA_SNAPSHOT_PREVIOUS acc-old-0001\n', stderr: ''})})
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(h.store.calls.filter(call => call.path === 'auth/token/revoke-accessor')).toHaveLength(1)
    expect(
      h.store.calls.some(call => (call.body as {accessor?: string} | undefined)?.accessor === 'acc-old-0001'),
    ).toBe(false)
  })

  it('names the new accessor when it cannot revoke it after a failed install', async () => {
    const h = harness({
      ssh: () => ({exitCode: 255, stdout: '', stderr: 'ssh: connect to host failed'}),
      routes: {'POST auth/token/revoke-accessor': {status: 500}},
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('acc-new-0001')
    expect(!result.ok && result.message).toContain('may still be valid')
  })

  it('keeps the old token and reports it when the previous token cannot be revoked', async () => {
    const h = harness({
      routes: {
        'POST auth/token/revoke-accessor': (call): {status: number} =>
          (call.body as {accessor: string}).accessor === 'acc-old-0001' ? {status: 500} : {status: 204},
      },
    })
    const result = await runSnapshotToken({}, h.deps)

    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('acc-old-0001')
    expect(!result.ok && result.message).toContain('The new token is installed and verified')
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
    expect(h.store.calls.filter(call => call.path === 'auth/token/revoke-accessor')).toHaveLength(1)
  })
})

describe('vault snapshot-token: the host contract', () => {
  it('writes where the timer reads, as apps/vault/src/host.ts says', () => {
    expect(SNAPSHOT_TOKEN_PATH).toBe(VAULT_SNAPSHOT_TOKEN_FILE)
    expect(SNAPSHOT_TOKEN_ACCESSOR_PATH).toBe(VAULT_SNAPSHOT_TOKEN_ACCESSOR_FILE)
    expect(SNAPSHOT_TOKEN_PATH.startsWith(`${VAULT_APP_DIR}/`)).toBe(true)
    expect(INSTALL_SCRIPT).toContain(`systemctl start ${VAULT_SNAPSHOT_UNIT}.service`)
  })

  it('writes a curl header file with the token, which is what the timer script passes to curl --header', () => {
    expect(INSTALL_SCRIPT).toContain(String.raw`printf 'X-Vault-Token: %s\n' "$token" > "$new"`)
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

    const bad = harness({ssh: () => ({exitCode: 1, stdout: '', stderr: 'nope'})})
    const failed = createCapturedCtx()
    await expect(snapshotTokenAction({}, failed.ctx, bad.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(failed.captured.exit).toEqual({code: 1})
  })
})
