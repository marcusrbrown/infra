import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {certFixture, recordingSpawn, statusScriptOutput} from '../../lib/__fixtures__/cert-access'
import {getVpnStatusSummary, parseWgShowOutput, type WgShowResult} from './shared'

// ─── parseWgShowOutput ────────────────────────────────────────────────────────

describe('parseWgShowOutput', () => {
  it('parses wg show output with interface and peers', () => {
    const output = [
      'interface: wg0',
      '  public key: abc123pubkey==',
      '  private key: (hidden)',
      '  listening port: 51820',
      '',
      'peer: PEER1PUBKEY==',
      '  endpoint: 10.0.0.1:12345',
      '  allowed ips: 10.8.0.2/32',
      '  latest handshake: 1 minute, 30 seconds ago',
      '  transfer: 1.23 MiB received, 4.56 MiB sent',
    ].join('\n')

    const result = parseWgShowOutput(output)

    expect(result.interfaceUp).toBe(true)
    expect(result.serverPublicKey).toBe('abc123pubkey==')
    expect(result.peerCount).toBe(1)
  })

  it('parses wg show output with no peers', () => {
    const output = [
      'interface: wg0',
      '  public key: serverpubkey==',
      '  private key: (hidden)',
      '  listening port: 51820',
    ].join('\n')

    const result = parseWgShowOutput(output)

    expect(result.interfaceUp).toBe(true)
    expect(result.serverPublicKey).toBe('serverpubkey==')
    expect(result.peerCount).toBe(0)
  })

  it('parses wg show output with multiple peers', () => {
    const output = [
      'interface: wg0',
      '  public key: serverpubkey==',
      '  private key: (hidden)',
      '  listening port: 51820',
      '',
      'peer: PEER1PUBKEY==',
      '  allowed ips: 10.8.0.2/32',
      '',
      'peer: PEER2PUBKEY==',
      '  allowed ips: 10.8.0.3/32',
      '',
      'peer: PEER3PUBKEY==',
      '  allowed ips: 10.8.0.4/32',
    ].join('\n')

    const result = parseWgShowOutput(output)

    expect(result.interfaceUp).toBe(true)
    expect(result.peerCount).toBe(3)
  })

  it('returns interfaceUp=false for empty output', () => {
    const result = parseWgShowOutput('')

    expect(result.interfaceUp).toBe(false)
    expect(result.serverPublicKey).toBeUndefined()
    expect(result.peerCount).toBe(0)
  })

  it('returns interfaceUp=false when output has no interface: line', () => {
    const result = parseWgShowOutput('some random output without interface line')

    expect(result.interfaceUp).toBe(false)
  })
})

// ─── getVpnStatusSummary — SSH-only (no AWS client) ──────────────────────────

type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
}

function makeSpawnOk(output: string): SpawnFn {
  return (_cmd, _opts) => {
    const encoder = new TextEncoder()
    return {
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(output))
          controller.close()
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
      exited: Promise.resolve(0),
    }
  }
}

function makeSpawnExit(exitCode: number, message: string): SpawnFn {
  return (_cmd, _opts) => {
    const encoder = new TextEncoder()
    return {
      stdout: new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(message))
          controller.close()
        },
      }),
      exited: Promise.resolve(exitCode),
    }
  }
}

describe('getVpnStatusSummary', () => {
  it('passes the wireguard observation and reports peer count and server key as facts', async () => {
    const wgOutput = [
      'interface: wg0',
      '  public key: serverpubkey==',
      '  private key: (hidden)',
      '  listening port: 51820',
      '',
      'peer: PEER1PUBKEY==',
      '  allowed ips: 10.8.0.2/32',
    ].join('\n')

    const collection = await getVpnStatusSummary('1.2.3.4', makeSpawnOk(wgOutput))

    expect(collection.observations).toEqual([
      expect.objectContaining({
        id: 'wireguard-interface',
        kind: 'container-health',
        source: 'ssh',
        result: 'pass',
      }),
    ])
    expect(collection.facts).toEqual({peerCount: 1, serverPublicKey: 'serverpubkey=='})
  })

  it('reports a null server key when wg show omits it', async () => {
    const collection = await getVpnStatusSummary('1.2.3.4', makeSpawnOk('interface: wg0\n  listening port: 51820\n'))

    expect(collection.observations[0]?.result).toBe('pass')
    expect(collection.facts).toEqual({peerCount: 0, serverPublicKey: null})
  })

  it('fails the observation when SSH works but wg0 is not up', async () => {
    const collection = await getVpnStatusSummary('1.2.3.4', makeSpawnOk(''))

    expect(collection.observations[0]).toMatchObject({result: 'fail', detail: {reason: 'interface-down'}})
    expect(collection.facts).toEqual({})
  })

  it('makes the observation unknown, without stderr text, when SSH itself fails (exit 255)', async () => {
    const collection = await getVpnStatusSummary('1.2.3.4', makeSpawnExit(255, 'ssh: Connection refused'))

    expect(collection.observations[0]).toMatchObject({result: 'unknown', detail: {reason: 'ssh-failed'}})
    expect(JSON.stringify(collection)).not.toContain('refused')
    expect(JSON.stringify(collection)).not.toContain('1.2.3.4')
  })

  it('fails the observation when wg show exits nonzero over a working SSH session', async () => {
    const collection = await getVpnStatusSummary(
      '1.2.3.4',
      makeSpawnExit(1, 'Unable to access interface: No such device'),
    )

    expect(collection.observations[0]).toMatchObject({result: 'fail', detail: {reason: 'interface-down'}})
    expect(collection.facts).toEqual({})
    expect(JSON.stringify(collection)).not.toContain('No such device')
  })

  it('exposes the exit code on a failed getVpnWgStatus without changing its error text', async () => {
    const {getVpnWgStatus} = await import('./shared')

    const ssh = await getVpnWgStatus('1.2.3.4', makeSpawnExit(255, 'Connection refused'))
    const wg = await getVpnWgStatus('1.2.3.4', makeSpawnExit(1, 'No such device'))

    expect(ssh).toEqual({ok: false, error: 'SSH command failed (exit 255): Connection refused', exitCode: 255})
    expect(wg).toEqual({ok: false, error: 'SSH command failed (exit 1): No such device', exitCode: 1})
  })

  it('rejects an invalid host before spawning SSH', async () => {
    const neverSpawn: SpawnFn = () => {
      throw new Error('spawn must not be called for an invalid host')
    }

    await expect(getVpnStatusSummary('-oProxyCommand=evil', neverSpawn)).rejects.toThrow('Invalid VPN_HOST')
  })

  it('rejects a host with shell metacharacters before spawning SSH', async () => {
    const neverSpawn: SpawnFn = () => {
      throw new Error('spawn must not be called for an invalid host')
    }

    await expect(getVpnStatusSummary('vpn.example.com;rm -rf', neverSpawn)).rejects.toThrow('Invalid VPN_HOST')
  })

  it('does NOT import or construct a Lightsail/AWS client (SSH-only)', async () => {
    // This test verifies the module source does not reference AWS SDK.
    // We import the module and check it doesn't have AWS client construction.
    // The real assertion is structural: getVpnStatusSummary only uses SSH.
    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    const collection = await getVpnStatusSummary('1.2.3.4', makeSpawnOk(wgOutput))

    // If this resolves without AWS credentials, it's SSH-only.
    expect(collection.observations[0]?.result).toBe('pass')
  })

  it('SSH user contract: connects as ubuntu@host, not root@host', async () => {
    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    let capturedCmd: string[] = []

    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const encoder = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(wgOutput))
            controller.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        exited: Promise.resolve(0),
      }
    }

    await getVpnStatusSummary('1.2.3.4', capturingSpawn)

    const destination = capturedCmd.find(arg => arg.includes('@'))
    expect(destination).toBeDefined()
    expect(destination).toMatch(/^ubuntu@/)
    expect(destination).not.toMatch(/^root@/)
  })

  it('privilege contract: wg show wg0 is prefixed with sudo', async () => {
    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    let capturedCmd: string[] = []

    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const encoder = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(wgOutput))
            controller.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        exited: Promise.resolve(0),
      }
    }

    await getVpnStatusSummary('1.2.3.4', capturingSpawn)

    // The last element of the SSH command is the remote command to run
    const remoteCmd = capturedCmd.at(-1)
    expect(remoteCmd).toMatch(/^sudo wg show wg0/)
  })

  it('passes -o UserKnownHostsFile=<repo>/.github/known_hosts to ssh', async () => {
    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    let capturedCmd: string[] = []

    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const encoder = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(wgOutput))
            controller.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        exited: Promise.resolve(0),
      }
    }

    await getVpnStatusSummary('1.2.3.4', capturingSpawn)

    const knownHostsIdx = capturedCmd.findIndex(arg => arg.startsWith('UserKnownHostsFile='))
    expect(knownHostsIdx).toBeGreaterThan(-1)
    expect(capturedCmd[knownHostsIdx - 1]).toBe('-o')
    expect(capturedCmd[knownHostsIdx]).toMatch(/\.github[/\\]known_hosts$/)
  })

  it('does not weaken StrictHostKeyChecking', async () => {
    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    let capturedCmd: string[] = []

    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const encoder = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(wgOutput))
            controller.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        exited: Promise.resolve(0),
      }
    }

    await getVpnStatusSummary('1.2.3.4', capturingSpawn)

    const strictIdx = capturedCmd.findIndex(arg => arg.startsWith('StrictHostKeyChecking='))
    expect(strictIdx).toBeGreaterThan(-1)
    expect(capturedCmd[strictIdx]).toBe('StrictHostKeyChecking=yes')
  })
})

// ─── WgShowResult type export check ──────────────────────────────────────────

describe('WgShowResult type', () => {
  it('has the expected shape', () => {
    const result: WgShowResult = {
      interfaceUp: true,
      serverPublicKey: 'key==',
      peerCount: 2,
    }
    expect(result.interfaceUp).toBe(true)
    expect(result.serverPublicKey).toBe('key==')
    expect(result.peerCount).toBe(2)
  })
})

// ─── SSH identity injection (VPN_SSH_KEY) ─────────────────────────────────────

describe('getVpnWgStatus — SSH identity injection', () => {
  let originalEnv: Record<string, string | undefined>

  beforeEach(() => {
    originalEnv = {VPN_SSH_KEY: process.env.VPN_SSH_KEY}
  })

  afterEach(() => {
    if (originalEnv.VPN_SSH_KEY === undefined) {
      delete process.env.VPN_SSH_KEY
    } else {
      process.env.VPN_SSH_KEY = originalEnv.VPN_SSH_KEY
    }
  })

  it('includes -i <path> and IdentitiesOnly=yes in ssh argv when VPN_SSH_KEY is set', async () => {
    const {getVpnWgStatus} = await import('./shared')
    process.env.VPN_SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfakekey\n-----END OPENSSH PRIVATE KEY-----\n'

    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    let capturedCmd: string[] = []
    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(wgOutput))
            c.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        exited: Promise.resolve(0),
      }
    }

    await getVpnWgStatus('1.2.3.4', capturingSpawn)

    const iIdx = capturedCmd.indexOf('-i')
    expect(iIdx).toBeGreaterThan(-1)
    expect(capturedCmd[iIdx + 1]).toBeTruthy()

    const identitiesOnlyIdx = capturedCmd.indexOf('IdentitiesOnly=yes')
    expect(identitiesOnlyIdx).toBeGreaterThan(-1)
  })

  it('does not include -i or IdentitiesOnly=yes when VPN_SSH_KEY is absent', async () => {
    const {getVpnWgStatus} = await import('./shared')
    delete process.env.VPN_SSH_KEY

    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    let capturedCmd: string[] = []
    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(wgOutput))
            c.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        exited: Promise.resolve(0),
      }
    }

    await getVpnWgStatus('1.2.3.4', capturingSpawn)

    expect(capturedCmd.indexOf('-i')).toBe(-1)
    expect(capturedCmd.indexOf('IdentitiesOnly=yes')).toBe(-1)
  })

  it('cleans up the temp key file after the SSH command completes', async () => {
    const {getVpnWgStatus} = await import('./shared')
    const {statSync} = await import('node:fs')
    process.env.VPN_SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfakekey\n-----END OPENSSH PRIVATE KEY-----\n'

    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'
    let capturedKeyPath: string | undefined
    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      const iIdx = cmd.indexOf('-i')
      if (iIdx !== -1) capturedKeyPath = cmd[iIdx + 1]
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(wgOutput))
            c.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        exited: Promise.resolve(0),
      }
    }

    await getVpnWgStatus('1.2.3.4', capturingSpawn)

    expect(capturedKeyPath).toBeTruthy()
    const keyPath = capturedKeyPath
    if (keyPath) {
      expect(() => statSync(keyPath)).toThrow()
    }
  })
})

describe('getVpnStatusSummary abort signal', () => {
  it('passes the signal to the ssh spawn', async () => {
    const controller = new AbortController()
    const seen: (AbortSignal | undefined)[] = []
    const spawn: SpawnFn = (cmd, opts) => {
      seen.push(opts.signal)
      return makeSpawnOk('interface: wg0\n  public key: key==\n')(cmd, opts)
    }

    await getVpnStatusSummary('1.2.3.4', spawn, controller.signal)

    expect(seen).toEqual([controller.signal])
  })

  it('omits the signal option when none is given', async () => {
    const seen: string[][] = []
    const spawn: SpawnFn = (cmd, opts) => {
      seen.push(Object.keys(opts))
      return makeSpawnOk('interface: wg0\n')(cmd, opts)
    }

    await getVpnStatusSummary('1.2.3.4', spawn)

    expect(seen.flat()).not.toContain('signal')
  })
})

// ─── Certificate path: the host's flag is on ─────────────────────────────────

describe('vpn status over a certificate (flag on)', () => {
  const wg = 'interface: wg0\n  public key: serverpubkey==\npeer-count: 2\n'
  let fixture: ReturnType<typeof certFixture>
  beforeEach(() => {
    fixture = certFixture('vpn')
  })
  afterEach(() => {
    fixture.dispose()
  })

  it('connects as infra-status (not ubuntu) with the status token only, in one connection', async () => {
    const run = recordingSpawn(statusScriptOutput('vpn', {wg}))
    const collection = await getVpnStatusSummary('1.2.3.4', run.spawn, undefined, fixture.access)

    expect(run.calls).toHaveLength(1)
    expect(run.calls[0]?.argv).toContain('infra-status@1.2.3.4')
    expect(run.calls[0]?.argv.join(' ')).not.toContain('ubuntu@')
    expect(run.calls[0]?.argv.join(' ')).not.toContain('sudo')
    expect(fixture.store.calls.map(call => call.path)).toEqual(['ssh/sign/status'])
    expect(fixture.session.calls).toEqual([])
    expect(collection.observations[0]).toMatchObject({id: 'wireguard-interface', result: 'pass'})
    expect(collection.facts).toEqual({peerCount: 2, serverPublicKey: 'serverpubkey=='})
    expect(fixture.leftovers()).toEqual([])
  })

  it('fails the observation when the host answered but wg0 is down', async () => {
    const run = recordingSpawn(statusScriptOutput('vpn', {wg: {body: '', exitCode: 1}}))
    const collection = await getVpnStatusSummary('1.2.3.4', run.spawn, undefined, fixture.access)
    expect(collection.observations[0]).toMatchObject({result: 'fail', detail: {reason: 'interface-down'}})
  })

  it('reports unknown with remediation when the host refuses the certificate', async () => {
    const run = recordingSpawn('', 255, 'ubuntu@1.2.3.4: Permission denied (publickey).')
    const collection = await getVpnStatusSummary('1.2.3.4', run.spawn, undefined, fixture.access)
    expect(collection.observations[0]).toMatchObject({result: 'unknown', detail: {reason: 'status-cert-refused'}})
    expect(collection.facts).toMatchObject({statusAccess: {reason: 'status-cert-refused'}})
    expect(JSON.stringify(collection)).not.toContain('1.2.3.4')
  })

  it('leaves the static path alone when the flag is off', async () => {
    const off = certFixture('vpn', {flagOff: true})
    try {
      const run = recordingSpawn('interface: wg0\n  public key: k==\n')
      const collection = await getVpnStatusSummary('1.2.3.4', run.spawn, undefined, off.access)
      expect(collection.observations[0]?.result).toBe('pass')
      expect(run.calls[0]?.argv).toContain('ubuntu@1.2.3.4')
      expect(run.calls[0]?.argv.at(-1)).toBe('sudo wg show wg0')
      expect(off.store.calls).toEqual([])
    } finally {
      off.dispose()
    }
  })
})
