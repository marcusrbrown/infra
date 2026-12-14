import {parseInputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {fakeSessionStore, forbiddenFetch, sessionToken} from '../../lib/vault/__fixtures__/fakes'
import {fakeKv, type FakeKvOptions} from '../../lib/vault/__fixtures__/kv'
import {
  runInputsImport,
  runInputsSet,
  runInputsStatus,
  runInputsUnset,
  vaultInputsImportAction,
  vaultInputsSetAction,
  vaultInputsStatusAction,
  type InputsDeps,
  type InputsResult,
} from './inputs'

// A small manifest with every kind of input: a host name the import adds, one `vault configure` owns, the VPN address,
// the shared records, a provision record, and inputs the store never holds.
const manifest = parseInputManifest({
  version: 1,
  records: {
    'config/hosts': {readers: ['operator', 'status']},
    'vpn/address': {readers: ['operator', 'status', 'ci:vpn']},
    'shared/cliproxy-management': {readers: ['operator', 'ci:broker']},
    'shared/gateway-vpc': {readers: ['operator', 'ci:gateway']},
    'umami/deploy': {readers: ['operator', 'ci:umami']},
    'umami/provision': {readers: ['operator']},
    'dashboard/deploy': {readers: ['operator', 'ci:dashboard']},
    'gateway/deploy': {readers: ['operator', 'ci:gateway']},
  },
  inputs: {
    GATEWAY_HOST: {record: 'config/hosts', requirement: 'derived', recovery: 'configure', uses: ['deploy:gateway']},
    BROKER_HOST: {record: 'config/hosts', requirement: 'required', recovery: 'env-import', uses: ['deploy:broker']},
    VPN_HOST: {record: 'vpn/address', requirement: 'required', recovery: 'env-import', uses: ['deploy:vpn']},
    CLIPROXY_MANAGEMENT_KEY: {
      record: 'shared/cliproxy-management',
      requirement: 'required',
      recovery: 'env-import',
      uses: ['deploy:broker'],
    },
    GATEWAY_VPC_IP: {
      record: 'shared/gateway-vpc',
      requirement: 'optional',
      recovery: 're-entry',
      uses: ['deploy:gateway'],
    },
    UMAMI_APP_SECRET: {record: 'umami/deploy', requirement: 'required', recovery: 'env-import', uses: ['deploy:umami']},
    UMAMI_DB_PASSWORD: {
      record: 'umami/deploy',
      requirement: 'required',
      recovery: 'env-import',
      uses: ['deploy:umami'],
    },
    UMAMI_SSH_KEY_NAME: {
      record: 'umami/provision',
      requirement: 'optional',
      recovery: 'env-import',
      uses: ['provision:umami'],
    },
    DASHBOARD_OPERATOR_PUSH_ENABLED: {
      record: 'dashboard/deploy',
      requirement: 'required',
      recovery: 're-entry',
      uses: ['deploy:dashboard'],
    },
    DISCORD_TOKEN: {record: 'gateway/deploy', requirement: 'required', recovery: 're-entry', uses: ['deploy:gateway']},
    GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: {
      record: 'gateway/deploy',
      requirement: 'optional',
      recovery: 'host-file',
      uses: ['deploy:gateway'],
    },
    GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: {
      record: 'gateway/deploy',
      requirement: 'optional',
      recovery: 'host-file',
      uses: ['deploy:gateway'],
    },
    GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: {
      record: 'gateway/deploy',
      requirement: 'optional',
      recovery: 'host-file',
      uses: ['deploy:gateway'],
    },
    GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: {
      record: 'gateway/deploy',
      requirement: 'optional',
      recovery: 'host-file',
      uses: ['deploy:gateway'],
    },
    VAULT_SSH_KEY: {record: null, requirement: 'required', recovery: 'offline-kit', uses: ['deploy:vault']},
    VPN_PEERS: {record: null, requirement: 'optional', recovery: 'ci-only', uses: ['deploy:vpn']},
  },
  skipped: {
    BRAVE_API_KEY: {reason: 'unread'},
    NPM_TOKEN: {reason: 'unread'},
    REMOTE_USER: {reason: 'per-run-override'},
  },
})

// Every value below is a decoy: no output may carry one.
const V = {
  BROKER_HOST: 'broker.decoy.test',
  VPN_HOST: '203.0.113.77',
  CLIPROXY_MANAGEMENT_KEY: 'decoy-management-key-aaaa',
  UMAMI_APP_SECRET: 'decoy-umami-app-secret-bbbb',
  UMAMI_DB_PASSWORD: 'decoy-umami-db-password-cccc',
  UMAMI_SSH_KEY_NAME: 'decoy-ssh-key-name',
  BRAVE_API_KEY: 'decoy-brave-key-dddd',
  NPM_TOKEN: 'decoy-npm-token-eeee',
  VPN_PEERS: '[{"decoy":"peers"}]',
  VAULT_SSH_KEY: 'decoy-vault-ssh-key-ffff',
  GATEWAY_HOST: 'gateway.decoy.test',
  UNRELATED: 'decoy-unrelated-gggg',
}
const dotenv = (names: readonly (keyof typeof V)[] = Object.keys(V) as (keyof typeof V)[]): string =>
  names.map(name => `${name}=${V[name]}`).join('\n')

interface Options {
  kv?: FakeKvOptions
  env?: string | undefined
  prompt?: string | undefined
  extraEnv?: Record<string, string>
}

function harness(options: Options = {}) {
  const kv = fakeKv(options.kv)
  const session = fakeSessionStore()
  const read: string[] = []
  const prompts: string[] = []
  const env = 'env' in options ? options.env : dotenv()
  const deps: InputsDeps = {
    env: {VAULT_HOST: 'vault.example.test', ...options.extraEnv},
    fetch: kv.fetch,
    session: session.store,
    manifest,
    repoRoot: () => '/checkout',
    readEnvFile: path => {
      read.push(path)
      return env
    },
    prompt: async message => {
      prompts.push(message)
      return options.prompt
    },
  }
  return {kv, session, deps, read, prompts}
}

const text = (result: InputsResult): string =>
  result.ok ? result.lines.join('\n') : [...(result.lines ?? []), result.message].join('\n')

function expectNoDecoy(output: string): void {
  for (const value of Object.values(V)) expect(output).not.toContain(value)
}

describe('inputs import', () => {
  it('writes each name to its manifest record and prints names and counts only', async () => {
    const h = harness()
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(true)
    const output = text(result)
    expectNoDecoy(output)

    expect(h.kv.get('umami/deploy')?.data).toEqual({
      UMAMI_APP_SECRET: V.UMAMI_APP_SECRET,
      UMAMI_DB_PASSWORD: V.UMAMI_DB_PASSWORD,
    })
    expect(h.kv.get('umami/provision')?.data).toEqual({UMAMI_SSH_KEY_NAME: V.UMAMI_SSH_KEY_NAME})
    // Host names go to config/hosts, the VPN address to its own record, the shared input to its shared record.
    expect(h.kv.get('config/hosts')?.data).toEqual({BROKER_HOST: V.BROKER_HOST})
    expect(h.kv.get('vpn/address')?.data).toEqual({VPN_HOST: V.VPN_HOST})
    expect(h.kv.get('shared/cliproxy-management')?.data).toEqual({CLIPROXY_MANAGEMENT_KEY: V.CLIPROXY_MANAGEMENT_KEY})
    // Nothing was written that the manifest does not list: no decoy, no other record.
    expect([...h.kv.records.keys()].toSorted()).toEqual([
      'config/hosts',
      'shared/cliproxy-management',
      'umami/deploy',
      'umami/provision',
      'vpn/address',
    ])
    // Names and counts, by category.
    expect(output).toMatch(/created \(6\)/)
    for (const name of ['BROKER_HOST', 'VPN_HOST', 'CLIPROXY_MANAGEMENT_KEY', 'UMAMI_APP_SECRET']) {
      expect(output).toContain(name)
    }
    // An unlisted name is reported by name, never imported and never shown with its value.
    expect(output).toContain('not in the manifest (1): UNRELATED')
  })

  it('writes every record create-only or with the version it read, never blind', async () => {
    const h = harness({kv: {records: {'config/hosts': {GATEWAY_HOST: 'gateway.example.test'}}}})
    await runInputsImport({}, h.deps)
    expect(h.kv.writes.every(write => write.cas !== undefined)).toBe(true)
    expect(h.kv.writes.find(write => write.path === 'config/hosts')).toEqual({
      path: 'config/hosts',
      cas: 1,
      fields: ['GATEWAY_HOST', 'BROKER_HOST'],
    })
    expect(h.kv.writes.find(write => write.path === 'umami/deploy')?.cas).toBe(0)
    // The host name `vault configure` wrote is kept.
    expect(h.kv.get('config/hosts')?.data).toEqual({GATEWAY_HOST: 'gateway.example.test', BROKER_HOST: V.BROKER_HOST})
  })

  it('reports the six unread keys, the offline kit, the ci-only and the configure-owned names as skipped, by name', async () => {
    const result = await runInputsImport({}, harness().deps)
    const output = text(result)
    const skipped = output.slice(output.indexOf('skipped'))
    for (const name of [
      'BRAVE_API_KEY',
      'NPM_TOKEN',
      'REMOTE_USER',
      'VAULT_SSH_KEY',
      'VPN_PEERS',
      'GATEWAY_HOST',
      'GATEWAY_VPC_IP',
    ]) {
      expect(skipped, name).toContain(name)
    }
    expectNoDecoy(output)
  })

  it('reports an existing value as already present, a different one as conflict, and does not overwrite it', async () => {
    const h = harness({
      kv: {
        records: {'umami/deploy': {UMAMI_APP_SECRET: V.UMAMI_APP_SECRET, UMAMI_DB_PASSWORD: 'rotated-in-the-store'}},
      },
    })
    const output = text(await runInputsImport({}, h.deps))
    expect(output).toMatch(/already present \(\d+\)[^\n]*UMAMI_APP_SECRET/)
    expect(output).toMatch(/conflict \(1\)[^\n]*UMAMI_DB_PASSWORD/)
    expect(output).toContain('infra vault inputs set')
    expect(h.kv.get('umami/deploy')?.data).toEqual({
      UMAMI_APP_SECRET: V.UMAMI_APP_SECRET,
      UMAMI_DB_PASSWORD: 'rotated-in-the-store',
    })
    expect(h.kv.writes.some(write => write.path === 'umami/deploy')).toBe(false)
    expectNoDecoy(output)
    expect(output).not.toContain('rotated-in-the-store')
  })

  describe('a conflict is a failure', () => {
    const conflicting = () =>
      harness({
        kv: {
          records: {'umami/deploy': {UMAMI_APP_SECRET: V.UMAMI_APP_SECRET, UMAMI_DB_PASSWORD: 'rotated-in-the-store'}},
        },
      })

    it('is not ok: the message lists the conflicting names, says the stored values were left, and shows no value', async () => {
      const h = conflicting()
      const result = await runInputsImport({}, h.deps)
      expect(result.ok).toBe(false)
      const message = result.ok ? '' : result.message
      expect(message).toContain('UMAMI_DB_PASSWORD')
      expect(message).toMatch(/left unchanged|unchanged/)
      expect(message).toContain('infra vault inputs set')
      expect(message).not.toContain('rotated-in-the-store')
      expectNoDecoy(message)
      // The report still lists everything that was done, so nothing is hidden by the failure.
      const lines = (result.ok ? [] : (result.lines ?? [])).join('\n')
      expect(lines).toMatch(/conflict \(1\)[^\n]*UMAMI_DB_PASSWORD/)
      expect(h.kv.get('umami/deploy')?.data.UMAMI_DB_PASSWORD).toBe('rotated-in-the-store')
    })

    it('the action prints the report, then the message, and exits 1', async () => {
      const h = conflicting()
      const {ctx, captured} = createCapturedCtx()
      await expect(vaultInputsImportAction({}, ctx, h.deps)).rejects.toThrow(MockProcessExit)
      expect(captured.exit).toEqual({code: 1})
      expect(captured.stdout.join('\n')).toMatch(/conflict \(1\)/)
      expect(captured.stderr.join('\n')).toContain('UMAMI_DB_PASSWORD')
    })

    it('a clean import, and a second one over it, still succeed', async () => {
      const h = harness()
      expect((await runInputsImport({}, h.deps)).ok).toBe(true)
      expect((await runInputsImport({}, h.deps)).ok).toBe(true)
    })

    it('a dry run reports no conflict and succeeds', async () => {
      const h = conflicting()
      expect((await runInputsImport({dryRun: true}, h.deps)).ok).toBe(true)
    })
  })

  it('changes nothing the second time', async () => {
    const h = harness()
    await runInputsImport({}, h.deps)
    const before = structuredClone([...h.kv.records.entries()])
    const writes = h.kv.writes.length
    const second = text(await runInputsImport({}, h.deps))
    expect(h.kv.writes).toHaveLength(writes)
    expect([...h.kv.records.entries()]).toEqual(before)
    expect(second).toMatch(/already present \(6\)/)
    expect(second).not.toMatch(/created \(/)
  })

  it('reads back after a lost write response and does not write the record twice', async () => {
    const h = harness()
    h.kv.state.loseResponses = 1
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(true)
    expect(text(result)).toMatch(/created \(6\)/)
    // Five records, five writes: the one whose answer was lost is not sent again.
    expect(h.kv.writes).toHaveLength(5)
    expect(h.kv.get('config/hosts')?.version).toBe(1)
  })

  it('writes again from a fresh read when a request never arrived', async () => {
    const h = harness()
    h.kv.state.loseRequests = 1
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(true)
    expect(text(result)).toMatch(/created \(6\)/)
    expect(h.kv.writes).toHaveLength(5)
  })

  it('names an input absent at the source, and says whether it is required, and never a value', async () => {
    const h = harness({env: dotenv(['UMAMI_APP_SECRET', 'VPN_HOST'])})
    const result = await runInputsImport({}, h.deps)
    const output = text(result)
    expect(output).toMatch(/absent at source \(\d+\)/)
    expect(output).toContain('CLIPROXY_MANAGEMENT_KEY (required)')
    expect(output).toContain('UMAMI_SSH_KEY_NAME (optional)')
    expect(output).toContain('BROKER_HOST (required)')
    expectNoDecoy(output)
    expect(h.kv.get('umami/deploy')?.data).toEqual({UMAMI_APP_SECRET: V.UMAMI_APP_SECRET})
  })

  it('treats a blank value as absent', async () => {
    const h = harness({env: 'UMAMI_APP_SECRET=\nUMAMI_DB_PASSWORD=   \n'})
    const result = await runInputsImport({}, h.deps)
    expect(text(result)).toContain('UMAMI_APP_SECRET (required)')
    expect(h.session.calls).toEqual([])
    expect(h.kv.writes).toEqual([])
  })

  it('refuses the VPN address in config/hosts: a host name field that holds an address is not written', async () => {
    const h = harness({env: 'BROKER_HOST=198.51.100.20\nVPN_HOST=203.0.113.77\n'})
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(false)
    const output = text(result)
    expect(output).toMatch(/refused[^\n]*BROKER_HOST/)
    expect(output).not.toContain('198.51.100.20')
    expect(output).not.toContain('203.0.113.77')
    expect(h.kv.get('config/hosts')).toBeUndefined()
    // The address that belongs in its own record is still written there.
    expect(h.kv.get('vpn/address')?.data).toEqual({VPN_HOST: '203.0.113.77'})
  })

  it('opens one operator session for the whole run, named for the command', async () => {
    const h = harness()
    await runInputsImport({}, h.deps)
    expect(h.session.calls).toEqual(['release'])
    expect(h.session.reasons).toEqual(['vault inputs import'])
  })

  it('stops before the session and any write when the store is sealed, and names the next step', async () => {
    const h = harness()
    h.kv.state.seal = 'sealed'
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('infra vault unseal')
    expect(h.session.calls).toEqual([])
    expect(h.kv.writes).toEqual([])
  })

  it('stops before the session when the store cannot be reached, naming `infra vault status`', async () => {
    const h = harness()
    h.kv.state.seal = 'unreachable'
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('infra vault status')
    expect(h.session.calls).toEqual([])
  })

  it('stops before any write when one record is denied, even if the others could be written', async () => {
    const h = harness({kv: {denied: ['umami/provision']}})
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(false)
    const output = text(result)
    expect(output).toContain('umami/provision')
    expect(output).toContain('infra login')
    expect(output).toMatch(/Nothing was written/)
    expect(h.kv.writes).toEqual([])
    expectNoDecoy(output)
  })

  it('stops when the session is gone, with nothing sent', async () => {
    const h = harness()
    const session = fakeSessionStore({
      release: {ok: false, failure: {kind: 'no-session', message: 'No session. Run `infra login`.'}},
    })
    const result = await runInputsImport({}, {...h.deps, session: session.store})
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('infra login')
    expect(h.kv.writes).toEqual([])
  })

  it('does not run in GitHub Actions: there is no operator session there, and no store request is made', async () => {
    const h = harness({extraEnv: {GITHUB_ACTIONS: 'true'}})
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('GitHub Actions')
    expect(h.kv.writes).toEqual([])
  })

  it('names the missing .env and sends nothing', async () => {
    const h = harness({env: undefined})
    const result = await runInputsImport({}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('/checkout/.env')
    expect(text(result)).toContain('infra vault inputs set')
    expect(h.session.calls).toEqual([])
  })

  it('reads the .env at the repository root and nothing else', async () => {
    const h = harness()
    await runInputsImport({}, h.deps)
    expect(h.read).toEqual(['/checkout/.env'])
  })

  it('stops on an unknown outcome and says to run it again, which is safe', async () => {
    const h = harness()
    h.kv.state.loseResponses = 99
    let calls = 0
    const fetch = h.deps.fetch
    const flaky: InputsDeps['fetch'] = async (url, init) => {
      calls += 1
      // Past the preflight and the access pass, the store drops out for good.
      if (calls > 12) throw new Error('connection refused')
      return fetch?.(url, init) ?? new Response(null, {status: 500})
    }
    const result = await runInputsImport({}, {...h.deps, fetch: flaky})
    expect(result.ok).toBe(false)
    expect(text(result)).toMatch(/run (it|this) again/i)
    expectNoDecoy(text(result))
  })

  it('names what the .env holds that the manifest does not account for, so nothing is lost when the file is deleted', async () => {
    const h = harness()
    const dry = text(await runInputsImport({dryRun: true}, h.deps))
    expect(dry).toContain('not in the manifest (1): UNRELATED')
    expectNoDecoy(dry)
    const real = text(await runInputsImport({}, h.deps))
    expect(real).toContain('not in the manifest (1): UNRELATED')
    expectNoDecoy(real)
    // A file whose every name is accounted for says nothing about it.
    const clean = harness({env: dotenv(['BROKER_HOST', 'VPN_HOST'])})
    expect(text(await runInputsImport({dryRun: true}, clean.deps))).not.toContain('not in the manifest')
  })

  it('--dry-run lists what would be written, by record and name, and contacts nothing', async () => {
    const h = harness()
    const forbidden = forbiddenFetch()
    const result = await runInputsImport({dryRun: true}, {...h.deps, fetch: forbidden.fetch})
    expect(result.ok).toBe(true)
    const output = text(result)
    expect(output).toContain('Dry run')
    expect(output).toContain('umami/deploy: UMAMI_APP_SECRET, UMAMI_DB_PASSWORD')
    expect(output).toContain('vpn/address: VPN_HOST')
    expectNoDecoy(output)
    expect(forbidden.calls()).toBe(0)
    expect(h.session.calls).toEqual([])
  })
})

describe('inputs set --stdin', () => {
  const PEM = `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAx\n0123456789abcdef\n-----END RSA PRIVATE KEY-----\n`
  const piped = (text: string, isTTY = false) => ({isTTY, read: async () => text})
  const withStdin = (
    stdin: ReturnType<typeof piped>,
    records: FakeKvOptions['records'] = {'umami/deploy': {UMAMI_APP_SECRET: 'old'}},
  ) => {
    const h = harness({kv: {records}, prompt: 'must-not-be-used'})
    return {...h, deps: {...h.deps, stdin}}
  }

  it('stores a multiline PEM byte for byte, trailing newline and all, through the write and the read-back', async () => {
    const h = withStdin(piped(PEM))
    h.kv.state.loseResponses = 1
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kv.get('umami/deploy')?.data.UMAMI_APP_SECRET).toBe(PEM)
    // The answer was lost, so the read-back is what confirmed it, and it compared the exact bytes.
    expect(text(result)).toContain('a read back confirmed it')
    expect(h.kv.writes).toHaveLength(1)
  })

  it('keeps a value with no trailing newline as it is, and does not add one', async () => {
    const h = withStdin(piped('value-without-newline'))
    await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, h.deps)
    expect(h.kv.get('umami/deploy')?.data.UMAMI_APP_SECRET).toBe('value-without-newline')
  })

  it('keeps every trailing newline it was given (the hidden prompt strips them; --stdin does not)', async () => {
    const h = withStdin(piped('line\n\n'))
    await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, h.deps)
    expect(h.kv.get('umami/deploy')?.data.UMAMI_APP_SECRET).toBe('line\n\n')
  })

  it('never asks for the hidden prompt', async () => {
    const h = withStdin(piped(PEM))
    await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, h.deps)
    expect(h.prompts).toEqual([])
  })

  it('refuses an empty value, before the store is contacted', async () => {
    const h = withStdin(piped(''))
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('empty')
    expect(h.kv.writes).toEqual([])
    expect(h.session.calls).toEqual([])
  })

  it('refuses a terminal, telling the operator to pipe, and reads nothing', async () => {
    let read = false
    const h = withStdin({
      isTTY: true,
      read: async () => {
        read = true
        return 'typed'
      },
    })
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('pipe')
    expect(read).toBe(false)
    expect(h.kv.writes).toEqual([])
    expect(h.session.calls).toEqual([])
  })

  it('never shows the value, in the result or the error, and never puts it in argv', async () => {
    const h = withStdin(piped(PEM))
    const ok = await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, h.deps)
    expect(text(ok)).not.toContain('MIIEowIBAAKCAQEAx')
    // A denied record fails the write: the message names the record and never the value.
    const secret = 'denied-write-value-zzzz'
    const refused = withStdin(piped(secret))
    const denied = harness({kv: {records: {'umami/deploy': {UMAMI_APP_SECRET: 'old'}}, denied: ['umami/deploy']}})
    const bad = await runInputsSet({name: 'UMAMI_APP_SECRET', stdin: true}, {...denied.deps, stdin: piped(secret)})
    expect(bad.ok).toBe(false)
    expect(text(bad)).not.toContain(secret)
    expect(refused.kv.writes).toEqual([])
  })

  it('is refused for a name that cannot be set, before stdin is read', async () => {
    let read = false
    const h = withStdin({
      isTTY: false,
      read: async () => {
        read = true
        return 'v'
      },
    })
    const result = await runInputsSet({name: 'VAULT_SSH_KEY', stdin: true}, h.deps)
    expect(result.ok).toBe(false)
    expect(read).toBe(false)
  })

  it('a boolean input is checked on the exact bytes: a newline makes it invalid', async () => {
    const h = withStdin(piped('true\n'), {'dashboard/deploy': {DASHBOARD_DOMAIN: 'd.example.test'}})
    const result = await runInputsSet({name: 'DASHBOARD_OPERATOR_PUSH_ENABLED', stdin: true}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('printf')
    const exact = withStdin(piped('true'), {'dashboard/deploy': {DASHBOARD_DOMAIN: 'd.example.test'}})
    expect((await runInputsSet({name: 'DASHBOARD_OPERATOR_PUSH_ENABLED', stdin: true}, exact.deps)).ok).toBe(true)
  })

  it('the default prompt path is unchanged: it strips the terminal line ending', async () => {
    const h = harness({prompt: 'typed-value\n', kv: {records: {'umami/deploy': {UMAMI_APP_SECRET: 'old'}}}})
    await runInputsSet({name: 'UMAMI_APP_SECRET'}, h.deps)
    expect(h.kv.get('umami/deploy')?.data.UMAMI_APP_SECRET).toBe('typed-value')
  })
})

describe('inputs set: a boolean input', () => {
  it.each(['TRUE', 'yes', '1', 'true '])('refuses %p before anything is written, never echoing it', async value => {
    const h = harness({prompt: value, kv: {records: {'dashboard/deploy': {DASHBOARD_DOMAIN: 'd.example.test'}}}})
    const result = await runInputsSet({name: 'DASHBOARD_OPERATOR_PUSH_ENABLED'}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('true or false')
    expect(message.includes(`"${value}"`)).toBe(false)
    expect(h.kv.writes).toEqual([])
  })

  it.each(['true', 'false'])('stores %p', async value => {
    const h = harness({prompt: value, kv: {records: {'dashboard/deploy': {DASHBOARD_DOMAIN: 'd.example.test'}}}})
    expect((await runInputsSet({name: 'DASHBOARD_OPERATOR_PUSH_ENABLED'}, h.deps)).ok).toBe(true)
    expect(h.kv.get('dashboard/deploy')?.data.DASHBOARD_OPERATOR_PUSH_ENABLED).toBe(value)
  })
})

describe('inputs set', () => {
  const NEW_VALUE = 'brand-new-secret-value-zzzz'

  it('updates one field with a version check and keeps the record’s other fields', async () => {
    const h = harness({
      prompt: NEW_VALUE,
      kv: {records: {'umami/deploy': {UMAMI_APP_SECRET: 'old', UMAMI_DB_PASSWORD: 'keep-me', EXTRA: 7}}},
    })
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET'}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kv.get('umami/deploy')?.data).toEqual({
      UMAMI_APP_SECRET: NEW_VALUE,
      UMAMI_DB_PASSWORD: 'keep-me',
      EXTRA: 7,
    })
    expect(h.kv.writes).toEqual([
      {path: 'umami/deploy', cas: 1, fields: ['UMAMI_APP_SECRET', 'UMAMI_DB_PASSWORD', 'EXTRA']},
    ])
    const output = text(result)
    expect(output).toContain('UMAMI_APP_SECRET')
    expect(output).toContain('umami/deploy')
    expect(output).not.toContain(NEW_VALUE)
    // Which command picks the change up.
    expect(output).toContain('deploy:umami')
  })

  it('asks for the value at a hidden prompt that names the input, never a value from argv', async () => {
    const h = harness({prompt: NEW_VALUE})
    await runInputsSet({name: 'UMAMI_APP_SECRET'}, h.deps)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('UMAMI_APP_SECRET')
    expect(h.prompts[0]).not.toContain(NEW_VALUE)
  })

  it('creates the record when it is not there yet', async () => {
    const h = harness({prompt: '10.116.0.2'})
    const result = await runInputsSet({name: 'GATEWAY_VPC_IP'}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kv.get('shared/gateway-vpc')?.data).toEqual({GATEWAY_VPC_IP: '10.116.0.2'})
    expect(h.kv.writes).toEqual([{path: 'shared/gateway-vpc', cas: 0, fields: ['GATEWAY_VPC_IP']}])
  })

  it('puts the VPN address in its own record', async () => {
    const h = harness({prompt: '203.0.113.9'})
    const result = await runInputsSet({name: 'VPN_HOST'}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kv.get('vpn/address')?.data).toEqual({VPN_HOST: '203.0.113.9'})
    expect(h.kv.get('config/hosts')).toBeUndefined()
  })

  it('refuses an address as a host name in config/hosts', async () => {
    const h = harness({prompt: '203.0.113.9'})
    const result = await runInputsSet({name: 'BROKER_HOST'}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('BROKER_HOST')
    expect(text(result)).not.toContain('203.0.113.9')
    expect(h.kv.writes).toEqual([])
  })

  it('reports a conflict when the record moved, keeps the other writer’s change, and does not retry', async () => {
    const h = harness({prompt: NEW_VALUE, kv: {records: {'umami/deploy': {UMAMI_APP_SECRET: 'old'}}}})
    h.kv.state.beforeWrite = path => h.kv.put(path, {UMAMI_DB_PASSWORD: 'theirs'})
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET'}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toMatch(/changed|moved/)
    expect(text(result)).toContain('again')
    expect(h.kv.get('umami/deploy')?.data).toEqual({UMAMI_APP_SECRET: 'old', UMAMI_DB_PASSWORD: 'theirs'})
    expect(h.kv.writes).toHaveLength(1)
  })

  it('confirms a write whose answer was lost by reading it back', async () => {
    const h = harness({prompt: NEW_VALUE, kv: {records: {'umami/deploy': {UMAMI_APP_SECRET: 'old'}}}})
    h.kv.state.loseResponses = 1
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET'}, h.deps)
    expect(result.ok).toBe(true)
    expect(text(result)).toContain('read back')
    expect(h.kv.writes).toHaveLength(1)
  })

  it('refuses a name the store never holds, saying where it comes from instead', async () => {
    for (const [name, hint] of [
      ['VAULT_SSH_KEY', 'offline kit'],
      ['VPN_PEERS', 'GitHub'],
      ['GATEWAY_HOST', 'vault configure'],
      ['BRAVE_API_KEY', 'no code reads'],
      ['SOMETHING_ELSE', 'not in apps/vault/config/inputs.json'],
    ] as const) {
      const h = harness({prompt: NEW_VALUE})
      const result = await runInputsSet({name}, h.deps)
      expect(result.ok, name).toBe(false)
      expect(text(result), name).toContain(hint)
      expect(h.prompts, name).toEqual([])
      expect(h.session.calls, name).toEqual([])
    }
  })

  it('refuses a lower-case or malformed name before anything else', async () => {
    const h = harness({prompt: NEW_VALUE})
    expect((await runInputsSet({name: 'umami_app_secret'}, h.deps)).ok).toBe(false)
    expect(h.prompts).toEqual([])
  })

  it('needs a terminal for the prompt, and an empty value writes nothing', async () => {
    const noTerminal = harness({prompt: undefined})
    const refused = await runInputsSet({name: 'UMAMI_APP_SECRET'}, noTerminal.deps)
    expect(refused.ok).toBe(false)
    expect(text(refused)).toMatch(/terminal|no value/i)
    expect(noTerminal.session.calls).toEqual([])

    const empty = harness({prompt: ''})
    expect((await runInputsSet({name: 'UMAMI_APP_SECRET'}, empty.deps)).ok).toBe(false)
    expect(empty.kv.writes).toEqual([])
    expect(empty.session.calls).toEqual([])
  })

  it('stops before the prompt when the store is sealed or unreachable', async () => {
    const sealed = harness({prompt: NEW_VALUE})
    sealed.kv.state.seal = 'sealed'
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET'}, sealed.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('infra vault unseal')
    expect(sealed.prompts).toEqual([])
    expect(sealed.session.calls).toEqual([])
  })

  it('names the next step when the store refuses the record', async () => {
    const h = harness({prompt: NEW_VALUE, kv: {denied: ['umami/deploy']}})
    const result = await runInputsSet({name: 'UMAMI_APP_SECRET'}, h.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('infra login')
    expect(text(result)).not.toContain(NEW_VALUE)
  })

  it('strips the terminal’s trailing newline and nothing else from the value', async () => {
    const h = harness({prompt: ' spaced value \r\n'})
    await runInputsSet({name: 'UMAMI_APP_SECRET'}, h.deps)
    expect(h.kv.get('umami/deploy')?.data.UMAMI_APP_SECRET).toBe(' spaced value ')
  })
})

describe('inputs status', () => {
  it('lists names and coverage by record, with the recovery source for what is missing, and no value', async () => {
    const h = harness({
      kv: {
        records: {
          'umami/deploy': {UMAMI_APP_SECRET: V.UMAMI_APP_SECRET},
          'config/hosts': {GATEWAY_HOST: V.GATEWAY_HOST},
        },
      },
    })
    const result = await runInputsStatus({}, h.deps)
    expect(result.ok).toBe(true)
    const output = text(result)
    expect(output).toMatch(/umami\/deploy[^\n]*1 of 2/)
    expect(output).toMatch(/UMAMI_DB_PASSWORD[^\n]*required[^\n]*env-import/)
    expect(output).toMatch(/vpn\/address[^\n]*0 of 1/)
    expect(output).toMatch(/GATEWAY_VPC_IP[^\n]*re-entry/)
    expect(output).toContain('infra vault inputs set')
    expect(output).toMatch(/offline-kit[^\n]*VAULT_SSH_KEY/)
    expectNoDecoy(output)
    expect(output).not.toContain('gateway.decoy.test')
    // A read-only command: no write, one session.
    expect(h.kv.writes).toEqual([])
    expect(h.session.reasons).toEqual(['vault inputs status'])
  })

  it('lists the dashboard push setting as a missing required input until it is set', async () => {
    const h = harness({kv: {records: {'dashboard/deploy': {DASHBOARD_DOMAIN: 'dashboard.example.test'}}}})
    const result = await runInputsStatus({json: true}, h.deps)
    const body = JSON.parse(result.ok ? result.lines.join('\n') : '{}') as {
      records: {record: string; missing: {name: string; requirement: string}[]}[]
    }
    const dashboard = body.records.find(entry => entry.record === 'dashboard/deploy')
    expect(dashboard?.missing).toContainEqual(
      expect.objectContaining({name: 'DASHBOARD_OPERATOR_PUSH_ENABLED', requirement: 'required'}),
    )
    const set = harness({
      kv: {
        records: {'dashboard/deploy': {DASHBOARD_DOMAIN: 'd.example.test', DASHBOARD_OPERATOR_PUSH_ENABLED: 'true'}},
      },
    })
    const after = JSON.parse(
      (await runInputsStatus({json: true}, set.deps).then(r => (r.ok ? r.lines.join('\n') : '{}'))) as string,
    ) as typeof body
    expect(
      after.records.find(entry => entry.record === 'dashboard/deploy')?.missing.map(entry => entry.name),
    ).not.toContain('DASHBOARD_OPERATOR_PUSH_ENABLED')
  })

  it('counts a record that does not exist as all missing', async () => {
    const result = await runInputsStatus({}, harness().deps)
    expect(text(result)).toMatch(/shared\/cliproxy-management[^\n]*0 of 1/)
  })

  it('emits names only as JSON', async () => {
    const h = harness({kv: {records: {'umami/deploy': {UMAMI_APP_SECRET: V.UMAMI_APP_SECRET}}}})
    const result = await runInputsStatus({json: true}, h.deps)
    expect(result.ok).toBe(true)
    const parsed = JSON.parse(text(result)) as {
      records: {record: string; present: string[]; missing: {name: string; requirement: string; recovery: string}[]}[]
      neverStored: Record<string, string[]>
    }
    const umami = parsed.records.find(entry => entry.record === 'umami/deploy')
    expect(umami?.present).toEqual(['UMAMI_APP_SECRET'])
    expect(umami?.missing).toEqual([{name: 'UMAMI_DB_PASSWORD', requirement: 'required', recovery: 'env-import'}])
    expect(parsed.neverStored['offline-kit']).toEqual(['VAULT_SSH_KEY'])
    expectNoDecoy(text(result))
  })

  it('stops with the next step when a record is denied, and when the store is sealed', async () => {
    const denied = await runInputsStatus({}, harness({kv: {denied: ['vpn/address']}}).deps)
    expect(denied.ok).toBe(false)
    expect(text(denied)).toContain('vpn/address')
    expect(text(denied)).toContain('infra login')

    const sealed = harness()
    sealed.kv.state.seal = 'sealed'
    const result = await runInputsStatus({}, sealed.deps)
    expect(result.ok).toBe(false)
    expect(text(result)).toContain('infra vault unseal')
    expect(sealed.session.calls).toEqual([])
  })
})

describe('a session issued by another vault is never sent to this one', () => {
  const OTHER = 'https://other.example.test'

  function foreign() {
    const h = harness({prompt: 'a-new-value'})
    const withToken: string[] = []
    const kvFetch = h.deps.fetch
    const watching: NonNullable<InputsDeps['fetch']> = async (url, init) => {
      if (new Headers(init?.headers).has('x-vault-token')) withToken.push(String(url))
      return kvFetch?.(url, init) ?? new Response(null, {status: 500})
    }
    const session = fakeSessionStore({release: {ok: true, token: sessionToken(), origin: OTHER}})
    return {h, withToken, deps: {...h.deps, fetch: watching, session: session.store}}
  }

  it('import, set and status stop on the origin check, with no request that carries the token', async () => {
    for (const run of [
      (deps: InputsDeps) => runInputsImport({}, deps),
      (deps: InputsDeps) => runInputsSet({name: 'UMAMI_APP_SECRET'}, deps),
      (deps: InputsDeps) => runInputsStatus({}, deps),
    ]) {
      const {h, withToken, deps} = foreign()
      const result = await run(deps)
      expect(result.ok).toBe(false)
      expect(text(result)).toContain(
        `session was issued by ${OTHER}, but VAULT_HOST resolves to https://vault.example.test`,
      )
      expect(withToken).toEqual([])
      expect(h.kv.writes).toEqual([])
    }
  })
})

describe('the actions', () => {
  it('print lines to stdout and exit nonzero, with the message on stderr, when a run fails', async () => {
    const {ctx, captured} = createCapturedCtx()
    const h = harness()
    h.kv.state.seal = 'sealed'
    await expect(vaultInputsImportAction({}, ctx, h.deps)).rejects.toBeInstanceOf(MockProcessExit)
    expect(captured.exit).toEqual({code: 1})
    expect(captured.stderr.join('\n')).toContain('infra vault unseal')
  })

  it('print the report and do not exit on success', async () => {
    const {ctx, captured} = createCapturedCtx()
    await vaultInputsImportAction({}, ctx, harness().deps)
    expect(captured.exit).toBeNull()
    expectNoDecoy(captured.stdout.join('\n'))

    const set = createCapturedCtx()
    await vaultInputsSetAction({name: 'UMAMI_APP_SECRET'}, set.ctx, harness({prompt: 'a-new-value'}).deps)
    expect(set.captured.exit).toBeNull()

    const status = createCapturedCtx()
    await vaultInputsStatusAction({}, status.ctx, harness().deps)
    expect(status.captured.exit).toBeNull()
    expect(status.captured.stdout.join('\n')).toContain('umami/deploy')
  })
})

describe('inputs set: a record that moves while the answer is lost', () => {
  it('reports a conflict naming the record and the field, never a value, and overwrites nothing', async () => {
    const kv = fakeKv({records: {'cliproxy/deploy': {CLIPROXY_API_KEY: 'old-secret'}}})
    kv.state.loseRequests = 1
    const moving: typeof kv.fetch = async (url, init) => {
      try {
        return await kv.fetch(url, init)
      } catch (error) {
        kv.put('cliproxy/deploy', {CLIPROXY_API_KEY: 'theirs-secret'})
        throw error
      }
    }
    const result = await runInputsSet(
      {name: 'CLIPROXY_API_KEY'},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: moving,
        session: fakeSessionStore().store,
        prompt: async () => 'new-secret',
      },
    )
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('cliproxy/deploy')
    expect(message).toContain('CLIPROXY_API_KEY')
    for (const value of ['old-secret', 'theirs-secret', 'new-secret']) expect(message).not.toContain(value)
    expect(kv.get('cliproxy/deploy')?.data).toEqual({CLIPROXY_API_KEY: 'theirs-secret'})
  })
})

describe('inputs unset', () => {
  const VAPID = [
    'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
    'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
  ]
  const GATEWAY_RECORD = {
    DISCORD_TOKEN: 'decoy-discord-token-1111',
    EXTRA: 7,
    GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: 'decoy-vapid-public-2222',
    GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: 'decoy-vapid-private-3333',
    GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: 'https://dashboard.example.test/privacy',
    GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: '1',
  }
  const gateway = () => harness({kv: {records: {'gateway/deploy': {...GATEWAY_RECORD}}}})

  it('removes the four VAPID inputs together, keeps every other field byte for byte, and shows no value', async () => {
    const h = gateway()
    const result = await runInputsUnset({names: VAPID}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kv.get('gateway/deploy')?.data).toEqual({DISCORD_TOKEN: GATEWAY_RECORD.DISCORD_TOKEN, EXTRA: 7})
    expect(h.kv.writes).toEqual([{path: 'gateway/deploy', cas: 1, fields: ['DISCORD_TOKEN', 'EXTRA']}])
    const output = text(result)
    for (const name of VAPID) expect(output).toContain(`${name}: removed`)
    for (const value of Object.values(GATEWAY_RECORD)) expect(output).not.toContain(String(value))
    expect(h.session.reasons).toEqual(['vault inputs unset'])
  })

  it('refuses a partial gateway VAPID set, naming the ones left out, before the store is contacted', async () => {
    for (const subset of [[VAPID[0] ?? ''], VAPID.slice(0, 3), [VAPID[3] ?? '', 'DISCORD_TOKEN']]) {
      const h = gateway()
      const result = await runInputsUnset({names: subset}, h.deps)
      expect(result.ok).toBe(false)
      const message = result.ok ? '' : result.message
      expect(message).toContain('all four')
      for (const name of VAPID.filter(name => !subset.includes(name))) expect(message).toContain(name)
      expect(h.kv.writes).toEqual([])
      expect(h.session.calls).toEqual([])
    }
  })

  it('refuses an unknown name, one the store never holds, and a malformed one, before the store is contacted', async () => {
    for (const name of [
      'NOT_A_REAL_INPUT',
      'VAULT_SSH_KEY',
      'VPN_PEERS',
      'GATEWAY_HOST',
      'lower_case',
      'BRAVE_API_KEY',
    ]) {
      const h = gateway()
      const result = await runInputsUnset({names: [name]}, h.deps)
      expect(result.ok, name).toBe(false)
      expect(h.kv.writes).toEqual([])
      expect(h.session.calls).toEqual([])
    }
  })

  it('one bad name stops the whole command: nothing is removed', async () => {
    const h = gateway()
    const result = await runInputsUnset({names: ['DISCORD_TOKEN', 'NOT_A_REAL_INPUT']}, h.deps)
    expect(result.ok).toBe(false)
    expect(h.kv.writes).toEqual([])
    expect(h.kv.get('gateway/deploy')?.data.DISCORD_TOKEN).toBe(GATEWAY_RECORD.DISCORD_TOKEN)
  })

  it('refuses no names', async () => {
    const result = await runInputsUnset({names: []}, gateway().deps)
    expect(result.ok).toBe(false)
  })

  it('a field that is already absent is reported as absent, not an error, and nothing is written', async () => {
    const h = harness({kv: {records: {'gateway/deploy': {DISCORD_TOKEN: 'decoy-discord-token-1111'}}}})
    const result = await runInputsUnset({names: VAPID}, h.deps)
    expect(result.ok).toBe(true)
    for (const name of VAPID) expect(text(result)).toContain(`${name}: already absent`)
    expect(h.kv.writes).toEqual([])
  })

  it('a record that is not in the store is every name absent, and is not created', async () => {
    const h = harness()
    const result = await runInputsUnset({names: ['DISCORD_TOKEN']}, h.deps)
    expect(result.ok).toBe(true)
    expect(text(result)).toContain('DISCORD_TOKEN: already absent')
    expect(h.kv.get('gateway/deploy')).toBeUndefined()
  })

  it('names across two records are handled one record at a time, each read once, in one session', async () => {
    const h = harness({
      kv: {
        records: {
          'gateway/deploy': {...GATEWAY_RECORD},
          'umami/deploy': {UMAMI_APP_SECRET: 'decoy-a', UMAMI_DB_PASSWORD: 'decoy-b'},
        },
      },
    })
    const result = await runInputsUnset({names: ['UMAMI_APP_SECRET', 'DISCORD_TOKEN']}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kv.get('umami/deploy')?.data).toEqual({UMAMI_DB_PASSWORD: 'decoy-b'})
    expect(Object.keys(h.kv.get('gateway/deploy')?.data ?? {})).not.toContain('DISCORD_TOKEN')
    expect(h.kv.reads.filter(path => path === 'umami/deploy')).toHaveLength(1)
    expect(h.session.reasons).toEqual(['vault inputs unset'])
  })

  it('says when a record is left empty, and that it is kept', async () => {
    const h = harness({kv: {records: {'umami/deploy': {UMAMI_APP_SECRET: 'decoy-a'}}}})
    const result = await runInputsUnset({names: ['UMAMI_APP_SECRET']}, h.deps)
    expect(result.ok).toBe(true)
    expect(text(result)).toMatch(/umami\/deploy[^\n]*no field[^\n]*kept/)
    expect(h.kv.get('umami/deploy')).toEqual({version: 2, data: {}})
  })

  it('a lost reply is confirmed by the read-back, and the output says so', async () => {
    const h = gateway()
    h.kv.state.loseResponses = 1
    const result = await runInputsUnset({names: VAPID}, h.deps)
    expect(result.ok).toBe(true)
    expect(text(result)).toContain('a read back confirmed it')
    expect(h.kv.writes).toHaveLength(1)
  })

  it('a record that moves is a conflict naming the record and fields, with no value, and nothing is overwritten', async () => {
    const h = gateway()
    h.kv.state.beforeWrite = path => h.kv.put(path, {...GATEWAY_RECORD, THEIRS: 'decoy-theirs-4444'})
    const result = await runInputsUnset({names: VAPID}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).toContain('gateway/deploy')
    for (const name of VAPID) expect(message).toContain(name)
    for (const value of [...Object.values(GATEWAY_RECORD), 'decoy-theirs-4444'])
      expect(message).not.toContain(String(value))
    expect(h.kv.get('gateway/deploy')?.data.GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY).toBe('decoy-vapid-public-2222')
  })

  it('a sealed store stops before the session', async () => {
    const h = gateway()
    h.kv.state.seal = 'sealed'
    const result = await runInputsUnset({names: VAPID}, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.message).toContain('infra vault unseal')
    expect(h.session.calls).toEqual([])
  })
})

describe('an unconfirmed write never claims that nothing changed', () => {
  const VAPID = [
    'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
    'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
    'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
  ]
  const record = () => ({
    DISCORD_TOKEN: 'decoy-discord-token-1111',
    ...Object.fromEntries(VAPID.map(name => [name, `decoy-${name.toLowerCase()}-2222`])),
  })

  /** The write's answer is lost, and every read of the record after it fails too. */
  function lostAnswerAndReadBack() {
    const h = harness({kv: {records: {'gateway/deploy': record()}}, prompt: 'decoy-new-value-3333'})
    h.kv.state.loseResponses = 1
    let written = false
    const inner = h.deps.fetch
    if (inner === undefined) throw new Error('harness gives a fetch')
    const failing: typeof inner = async (url, init) => {
      if (init?.method === 'PUT' && String(url).includes('/kv/data/')) written = true
      else if (written && String(url).includes('/kv/data/')) throw new Error('connection refused')
      return inner(url, init)
    }
    return {...h, deps: {...h.deps, fetch: failing}}
  }

  /** Both attempts to write are lost before they reach the store. */
  function bothWritesLost() {
    const h = harness({kv: {records: {'gateway/deploy': record()}}, prompt: 'decoy-new-value-3333'})
    h.kv.state.loseRequests = 2
    return h
  }

  it.each([
    ['the answer and the read-back are both lost', lostAnswerAndReadBack],
    ['both attempts are lost', bothWritesLost],
  ])(
    'unset, when %s: unknown outcome, the record and field names, how to check, and no "Nothing was removed"',
    async (_name, make) => {
      const h = make()
      const result = await runInputsUnset({names: VAPID}, h.deps)
      expect(result.ok).toBe(false)
      const message = result.ok ? '' : result.message
      expect(message).not.toContain('Nothing was removed')
      expect(message).not.toMatch(/nothing was (removed|changed|written)/i)
      expect(message).toMatch(/not known whether/)
      expect(message).toMatch(/may or may not/)
      expect(message).toContain('gateway/deploy')
      for (const name of VAPID) expect(message).toContain(name)
      expect(message).toContain('infra vault inputs status')
      expect(message).toContain('infra vault inputs unset')
      // Names only.
      expect(text(result)).not.toContain('decoy-')
    },
  )

  it('unset: where nothing was removed is proven, it still says so (a refusal, and a conflict the store refused)', async () => {
    const denied = harness({kv: {records: {'gateway/deploy': record()}, denied: ['gateway/deploy']}})
    const refused = await runInputsUnset({names: VAPID}, denied.deps)
    expect(refused.ok ? '' : refused.message).toContain('Nothing was removed')

    const moved = harness({kv: {records: {'gateway/deploy': record()}}})
    moved.kv.state.beforeWrite = path => moved.kv.put(path, {...record(), THEIRS: 'decoy-theirs-4444'})
    const conflict = await runInputsUnset({names: VAPID}, moved.deps)
    expect(conflict.ok ? '' : conflict.message).toContain('nothing was removed from it')
  })

  it('set, when the answer and the read-back are both lost: unknown outcome, the record and name, no "Nothing was"', async () => {
    const h = lostAnswerAndReadBack()
    const result = await runInputsSet({name: 'DISCORD_TOKEN'}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).not.toMatch(/nothing was/i)
    expect(message).toMatch(/not known whether/)
    expect(message).toContain('gateway/deploy')
    expect(message).toContain('DISCORD_TOKEN')
    expect(message).toContain('infra vault inputs status')
    expect(text(result)).not.toContain('decoy-new-value-3333')
  })

  it('set, when the outcome is unknown: running it again is another rotation, not a read-back, and status shows presence only', async () => {
    const h = lostAnswerAndReadBack()
    const result = await runInputsSet({name: 'DISCORD_TOKEN'}, h.deps)
    const message = result.ok ? '' : result.message
    expect(message).not.toMatch(/\bsafe\b/i)
    expect(message).toMatch(/another rotation/)
    expect(message).toMatch(/overwrite a change made in between/)
    expect(message).toMatch(/not a read-back/)
    expect(message).toMatch(/shows only that a field is present, not which value is stored/)
    expect(text(result)).not.toContain('decoy-new-value-3333')
  })

  it('set, when both attempts are lost: the same, and still no value', async () => {
    const h = bothWritesLost()
    const result = await runInputsSet({name: 'DISCORD_TOKEN'}, h.deps)
    expect(result.ok).toBe(false)
    const message = result.ok ? '' : result.message
    expect(message).not.toMatch(/nothing was/i)
    expect(message).toMatch(/not known whether/)
    expect(text(result)).not.toContain('decoy-new-value-3333')
  })
})
