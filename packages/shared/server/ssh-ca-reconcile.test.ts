import {describe, expect, it} from 'bun:test'

import {buildWorkspaceProbeScript} from './gateway-workspace-probe'
import {
  caTrustHandoff,
  collectRun,
  ensureCaTrust,
  fetchCaPublicKey,
  SSH_CA_PUBLIC_KEY_URL,
  type EnsureCaTrustOptions,
  type FetchLike,
  type RemoteRun,
} from './ssh-ca-reconcile'
import {renderCaTrustScript} from './ssh-ca-trust'

const CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl vault-ssh-ca'

const keyFetch =
  (body: string, status = 200): FetchLike =>
  async () =>
    new Response(body, {status})

interface Call {
  command: string
  stdin: string
}

function harness(
  answers: {exitCode?: number; stdout: string}[],
  options: Partial<EnsureCaTrustOptions> = {},
): {calls: Call[]; logs: string[]; options: EnsureCaTrustOptions} {
  const calls: Call[] = []
  const logs: string[] = []
  const queue = [...answers]
  const run: RemoteRun = async (command, stdin) => {
    calls.push({command, stdin})
    const next = queue.shift() ?? {exitCode: 255, stdout: ''}
    return {exitCode: next.exitCode ?? 0, stdout: next.stdout}
  }
  return {
    calls,
    logs,
    options: {
      hostType: 'umami',
      mode: 'install',
      run,
      fetch: keyFetch(`${CA_KEY}\n`),
      log: message => logs.push(message),
      ...options,
    },
  }
}

describe('fetchCaPublicKey', () => {
  it('reads one public key line from the store, without a token', async () => {
    const seen: {url: string; headers: unknown}[] = []
    const fetchFn: FetchLike = async (url, init) => {
      seen.push({url, headers: init?.headers})
      return new Response(`${CA_KEY}\n`)
    }
    expect(await fetchCaPublicKey(fetchFn)).toEqual({ok: true, key: CA_KEY})
    expect(seen).toEqual([{url: SSH_CA_PUBLIC_KEY_URL, headers: undefined}])
  })

  it('names the public store endpoint, and agrees with the app on the store name', async () => {
    const app: {VAULT_DEFAULT_HOST: string} = await import('../../../apps/vault/src/host')
    expect(SSH_CA_PUBLIC_KEY_URL).toBe(`https://${app.VAULT_DEFAULT_HOST}/v1/ssh/public_key`)
  })

  it.each([
    ['an error status', keyFetch('nope', 503)],
    ['an empty answer', keyFetch('')],
    ['JSON', keyFetch('{"data":{"public_key":"x"}}')],
    ['two lines', keyFetch(`${CA_KEY}\n${CA_KEY}\n`)],
    ['a line that is not a public key', keyFetch('ssh-ed25519 short')],
    [
      'a network error',
      async () => {
        throw new Error('connect ECONNREFUSED')
      },
    ],
  ] as [string, FetchLike][])('refuses %s', async (_name, fetchFn) => {
    const result = await fetchCaPublicKey(fetchFn)
    expect(result.ok).toBe(false)
  })
})

describe('ensureCaTrust: install', () => {
  it('sends the rendered script on stdin to `sh -s` and reports applied', async () => {
    const h = harness([{stdout: 'INFRA_CA_TRUST_APPLIED\n'}])
    expect(await ensureCaTrust(h.options)).toEqual({status: 'applied'})
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]?.command).toBe('sh -s')
    expect(h.calls[0]?.stdin).toBe(renderCaTrustScript({caPublicKey: CA_KEY, hostType: 'umami'}))
  })

  it('prints UNCHANGED for a second run that changes nothing', async () => {
    const h = harness([{stdout: 'INFRA_CA_TRUST_UNCHANGED\n'}])
    expect(await ensureCaTrust(h.options)).toEqual({status: 'unchanged'})
    expect(h.logs.join('\n')).toContain('UNCHANGED')
  })

  it('runs through sudo for a non-root login, with that login in the principals', async () => {
    const h = harness([{stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {hostType: 'vpn', loginUser: 'ubuntu', sudo: true})
    await ensureCaTrust(h.options)
    expect(h.calls[0]?.command).toBe('sudo -n sh -s')
    expect(h.calls[0]?.stdin).toContain('"$principals/ubuntu"')
  })

  it('gives the gateway script its workspace probe', async () => {
    const h = harness([{stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {hostType: 'gateway'})
    await ensureCaTrust(h.options)
    expect(h.calls[0]?.stdin).toBe(
      renderCaTrustScript({caPublicKey: CA_KEY, hostType: 'gateway', workspaceProbe: buildWorkspaceProbeScript()}),
    )
  })

  it('never touches authorized_keys, so the CI deploy key and the kit key keep working', async () => {
    const h = harness([{stdout: 'INFRA_CA_TRUST_APPLIED\n'}])
    await ensureCaTrust(h.options)
    expect(h.calls[0]?.stdin).not.toMatch(/authorized_keys/)
  })

  it('skips with no SSH at all when the store gives no key', async () => {
    const h = harness([], {fetch: keyFetch('', 503)})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'skipped', reason: 'ca-unavailable'})
    expect(h.calls).toHaveLength(0)
    expect(h.logs.join('\n')).toContain('The host was not changed')
  })

  it.each([
    ['INFRA_SSHD_INVALID', 1, 'sshd-invalid'],
    ['INFRA_SUDOERS_INVALID', 1, 'sudoers-invalid'],
    ['INFRA_NO_INCLUDE', 1, 'no-include'],
    ['INFRA_ACCOUNT_CONFLICT', 1, 'account-conflict'],
    ['INFRA_SSHD_RELOAD_FAILED', 1, 'reload-failed'],
    ['INFRA_LOCK_BUSY', 1, 'lock-busy'],
    ['INFRA_INSTALL_FAILED', 1, 'install-failed'],
  ])('fails on %s', async (sentinel, exitCode, outcome) => {
    const h = harness([{exitCode, stdout: `${sentinel}\n`}])
    await expect(ensureCaTrust(h.options)).rejects.toThrow(outcome)
  })

  it.each([
    ['ssh failing', {exitCode: 255, stdout: ''}],
    ['no sentinel', {exitCode: 0, stdout: 'hello\n'}],
    ['a sentinel with the wrong exit', {exitCode: 1, stdout: 'INFRA_CA_TRUST_APPLIED\n'}],
  ])('fails closed on %s', async (_name, answer) => {
    const h = harness([answer])
    await expect(ensureCaTrust(h.options)).rejects.toThrow('inconclusive')
  })
})

describe('ensureCaTrust: reconcile (a deploy)', () => {
  it('leaves a host that does not trust the CA alone', async () => {
    const h = harness([{stdout: 'INFRA_CA_ABSENT\n'}], {mode: 'reconcile'})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'skipped', reason: 'not-installed'})
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]?.stdin).not.toContain('TrustedUserCAKeys')
  })

  it('updates a host that already trusts the CA', async () => {
    const h = harness([{stdout: 'INFRA_CA_PRESENT\n'}, {stdout: 'INFRA_CA_TRUST_UNCHANGED\n'}], {mode: 'reconcile'})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'unchanged'})
    expect(h.calls.map(call => call.command)).toEqual(['sh -s', 'sh -s'])
  })

  it('asks the probe before the store key matters to the host, and fetches the key first', async () => {
    const order: string[] = []
    const h = harness([{stdout: 'INFRA_CA_PRESENT\n'}, {stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {
      mode: 'reconcile',
      fetch: async () => {
        order.push('fetch')
        return new Response(CA_KEY)
      },
    })
    const run = h.options.run
    h.options.run = async (command, stdin) => {
      order.push('run')
      return run(command, stdin)
    }
    await ensureCaTrust(h.options)
    expect(order).toEqual(['fetch', 'run', 'run'])
  })

  it.each([
    ['ssh failing', {exitCode: 255, stdout: ''}],
    ['no answer', {exitCode: 0, stdout: ''}],
    ['an unknown answer', {exitCode: 0, stdout: 'INFRA_CA_MAYBE\n'}],
    ['a good answer with the wrong exit', {exitCode: 1, stdout: 'INFRA_CA_PRESENT\n'}],
  ])('fails closed when the probe gives %s, before anything changes', async (_name, answer) => {
    const h = harness([answer], {mode: 'reconcile'})
    await expect(ensureCaTrust(h.options)).rejects.toThrow('did not say whether')
    expect(h.calls).toHaveLength(1)
  })

  it('makes no SSH call when the store gives no key', async () => {
    const h = harness([], {mode: 'reconcile', fetch: keyFetch('', 500)})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'skipped', reason: 'ca-unavailable'})
    expect(h.calls).toHaveLength(0)
  })
})

describe('collectRun', () => {
  const stream = (text: string): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    })

  it('writes stdin, closes it, and returns the exit code and stdout', async () => {
    const written: Uint8Array[] = []
    let ended = false
    const result = await collectRun(
      {
        stdout: stream('INFRA_CA_TRUST_UNCHANGED\n'),
        stderr: stream('noise'),
        stdin: {
          write: data => written.push(data),
          end: () => {
            ended = true
          },
        },
        exited: Promise.resolve(0),
      },
      'the script',
    )
    expect(result).toEqual({exitCode: 0, stdout: 'INFRA_CA_TRUST_UNCHANGED\n'})
    expect(new TextDecoder().decode(written[0])).toBe('the script')
    expect(ended).toBe(true)
  })

  it('refuses a child with no stdin pipe', async () => {
    await expect(collectRun({stdout: stream(''), exited: Promise.resolve(0)}, 'x')).rejects.toThrow('no stdin pipe')
  })
})

describe('caTrustHandoff', () => {
  it('names the app and the runbook step, and runs nothing', () => {
    const line = caTrustHandoff('umami')
    expect(line).toContain('--app umami')
    expect(line).toContain('--plan')
    expect(line).toContain('docs/runbooks/cert-ssh-cutover.md')
  })
})
