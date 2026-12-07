import {describe, expect, it} from 'bun:test'

import {buildWorkspaceProbeScript} from './gateway-workspace-probe'
import {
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

  it('asks for the key without following a redirect, and the fetch carries a timeout signal', async () => {
    let init: RequestInit | undefined
    await fetchCaPublicKey(async (_url, request) => {
      init = request
      return new Response(`${CA_KEY}\n`)
    })
    expect(init?.redirect).toBe('manual')
    expect(init?.signal).toBeDefined()
  })

  it.each([301, 302, 303, 307, 308])(
    'never takes a key from a %i redirect, even one whose body is a key line',
    async status => {
      const result = await fetchCaPublicKey(
        async () => new Response(`${CA_KEY}\n`, {status, headers: {location: 'https://elsewhere.example.test/key'}}),
      )
      expect(result.ok).toBe(false)
      expect(!result.ok && result.reason).toContain(String(status))
    },
  )

  it('refuses a response that was redirected, whatever its status', async () => {
    const redirected = new Response(`${CA_KEY}\n`, {status: 200})
    Object.defineProperty(redirected, 'redirected', {value: true})
    const result = await fetchCaPublicKey(async () => redirected)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.reason).toContain('redirect')
  })

  it('a redirect makes a deploy skip the host with no SSH, like a store that is down', async () => {
    const h = harness([], {
      fetch: async () => new Response('', {status: 302, headers: {location: 'https://elsewhere.example.test/key'}}),
    })
    expect(await ensureCaTrust(h.options)).toEqual({status: 'skipped', reason: 'ca-unavailable'})
    expect(h.calls).toHaveLength(0)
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

const probe = (key: boolean, dropin: boolean, pending: boolean, done = true): string =>
  `${[
    `INFRA_CA_KEY_${key ? 'PRESENT' : 'ABSENT'}`,
    `INFRA_CA_DROPIN_${dropin ? 'PRESENT' : 'ABSENT'}`,
    `INFRA_CA_PENDING_${pending ? 'PRESENT' : 'ABSENT'}`,
    ...(done ? ['INFRA_CA_PROBE_DONE'] : []),
  ].join('\n')}\n`

describe('ensureCaTrust: reconcile (a deploy)', () => {
  it('probes the CA key, the sshd drop-in and the pending marker, and changes nothing while probing', async () => {
    const h = harness([{stdout: probe(false, false, false)}], {mode: 'reconcile'})
    await ensureCaTrust(h.options)
    const script = h.calls[0]?.stdin ?? ''
    expect(script).toContain('/etc/ssh/infra-ca.pub')
    expect(script).toContain('/etc/ssh/sshd_config.d/00-infra-ca-trust.conf')
    expect(script).toContain('/etc/ssh/.infra-ca-trust.pending')
    expect(script).not.toMatch(/\b(rm|mv|cp|tee|chmod|systemctl|sed -i)\b|>>?\s*\//)
  })

  it('neither file and no pending marker: not installed, so the deploy leaves the host alone', async () => {
    const h = harness([{stdout: probe(false, false, false)}], {mode: 'reconcile'})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'skipped', reason: 'not-installed'})
    expect(h.calls).toHaveLength(1)
    expect(h.logs.join('\n')).toContain('not installed')
  })

  it('key and drop-in both present: reconciles', async () => {
    const h = harness([{stdout: probe(true, true, false)}, {stdout: 'INFRA_CA_TRUST_UNCHANGED\n'}], {mode: 'reconcile'})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'unchanged'})
    expect(h.calls.map(call => call.command)).toEqual(['sh -s', 'sh -s'])
    expect(h.calls[1]?.stdin).toContain('TrustedUserCAKeys')
  })

  it('the drop-in without the key is a half install: repairs it by applying with the store key, and says so', async () => {
    const h = harness([{stdout: probe(false, true, false)}, {stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {mode: 'reconcile'})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'applied'})
    expect(h.calls).toHaveLength(2)
    expect(h.calls[1]?.stdin).toContain(CA_KEY)
    expect(h.logs.join('\n')).toContain('repair')
  })

  it('the key without the drop-in is also a half install: repaired the same way', async () => {
    const h = harness([{stdout: probe(true, false, false)}, {stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {mode: 'reconcile'})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'applied'})
    expect(h.logs.join('\n')).toContain('repair')
  })

  it('a pending marker with nothing else: a failed install left it, so the trust script recovers it', async () => {
    const h = harness([{stdout: probe(false, false, true)}, {stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {mode: 'reconcile'})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'applied'})
    expect(h.calls).toHaveLength(2)
    expect(h.logs.join('\n')).toContain('pending')
  })

  it('a pending marker on an installed host: the script recovers it, and a failed recovery fails the run', async () => {
    const ok = harness([{stdout: probe(true, true, true)}, {stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {mode: 'reconcile'})
    expect(await ensureCaTrust(ok.options)).toEqual({status: 'applied'})
    const bad = harness([{stdout: probe(true, true, true)}, {exitCode: 1, stdout: 'INFRA_SSHD_RELOAD_FAILED\n'}], {
      mode: 'reconcile',
    })
    await expect(ensureCaTrust(bad.options)).rejects.toThrow('reload-failed')
  })

  it.each([
    ['ssh failing', {exitCode: 255, stdout: ''}],
    ['no answer', {exitCode: 0, stdout: ''}],
    ['the old one-word answer', {exitCode: 0, stdout: 'INFRA_CA_PRESENT\n'}],
    ['a good answer with the wrong exit', {exitCode: 1, stdout: probe(true, true, false)}],
    ['an answer cut off before its end sentinel', {exitCode: 0, stdout: probe(true, true, false, false)}],
    ['no pending line', {exitCode: 0, stdout: 'INFRA_CA_KEY_PRESENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PROBE_DONE\n'}],
    [
      'a contradictory line',
      {
        exitCode: 0,
        stdout:
          'INFRA_CA_KEY_PRESENT\nINFRA_CA_KEY_ABSENT\nINFRA_CA_DROPIN_PRESENT\nINFRA_CA_PENDING_ABSENT\nINFRA_CA_PROBE_DONE\n',
      },
    ],
  ])('fails closed when the probe gives %s, before anything changes', async (_name, answer) => {
    const h = harness([answer], {mode: 'reconcile'})
    await expect(ensureCaTrust(h.options)).rejects.toThrow('did not say')
    expect(h.calls).toHaveLength(1)
  })

  it('fetches the key before it asks the host anything', async () => {
    const order: string[] = []
    const h = harness([{stdout: probe(true, true, false)}, {stdout: 'INFRA_CA_TRUST_APPLIED\n'}], {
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

  it('makes no SSH call when the store gives no key', async () => {
    const h = harness([], {mode: 'reconcile', fetch: keyFetch('', 500)})
    expect(await ensureCaTrust(h.options)).toEqual({status: 'skipped', reason: 'ca-unavailable'})
    expect(h.calls).toHaveLength(0)
  })
})
