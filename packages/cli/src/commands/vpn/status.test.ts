import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {certFixture, recordingSpawn, statusScriptOutput, STORE_VPN_ADDRESS} from '../../lib/__fixtures__/cert-access'
import {createCapturedCtx, expectCapturedToInclude, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {vpnStatusAction} from './status'

// ─── SpawnFn helpers ──────────────────────────────────────────────────────────

type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'},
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

function makeSpawnError(message: string): SpawnFn {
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
      exited: Promise.resolve(1),
    }
  }
}

// ─── vpnStatusAction ctx capture ─────────────────────────────────────────────

describe('vpnStatusAction — ctx capture', () => {
  let originalEnv: Record<string, string | undefined>

  beforeEach(() => {
    originalEnv = {VPN_HOST: process.env.VPN_HOST}
    process.env.VPN_HOST = '1.2.3.4'
  })

  afterEach(() => {
    if (originalEnv.VPN_HOST === undefined) {
      delete process.env.VPN_HOST
    } else {
      process.env.VPN_HOST = originalEnv.VPN_HOST
    }
  })

  it('routes "Status: OK" to ctx.console.log when wg0 is up', async () => {
    const {ctx, captured} = createCapturedCtx()

    const wgOutput = [
      'interface: wg0',
      '  public key: serverpubkey==',
      '  private key: (hidden)',
      '  listening port: 51820',
    ].join('\n')

    await vpnStatusAction({key: undefined}, ctx, makeSpawnOk(wgOutput))

    expect(expectCapturedToInclude(captured, 'Status: OK')).toBe(true)
  })

  it('routes "VPN status" header to ctx.console.log', async () => {
    const {ctx, captured} = createCapturedCtx()

    const wgOutput = 'interface: wg0\n  public key: key==\n  private key: (hidden)\n  listening port: 51820\n'

    await vpnStatusAction({key: undefined}, ctx, makeSpawnOk(wgOutput))

    expect(expectCapturedToInclude(captured, 'VPN status')).toBe(true)
  })

  it('surfaces the server public key in the output', async () => {
    const {ctx, captured} = createCapturedCtx()

    const wgOutput = 'interface: wg0\n  public key: MYPUBLICKEY==\n  private key: (hidden)\n  listening port: 51820\n'

    await vpnStatusAction({key: undefined}, ctx, makeSpawnOk(wgOutput))

    expect(expectCapturedToInclude(captured, 'MYPUBLICKEY==')).toBe(true)
  })

  it('routes error to ctx.console.error and calls ctx.process.exit(1) when SSH fails', async () => {
    const {ctx, captured} = createCapturedCtx()

    await expect(vpnStatusAction({key: undefined}, ctx, makeSpawnError('Connection refused'))).rejects.toBeInstanceOf(
      MockProcessExit,
    )

    expect(captured.stderr.join('').includes('Error')).toBe(true)
    expect(captured.exit?.code).toBe(1)
  })

  it('routes error to ctx.console.error and calls ctx.process.exit(1) when VPN_HOST is unset', async () => {
    delete process.env.VPN_HOST
    const {ctx, captured} = createCapturedCtx()

    await expect(vpnStatusAction({key: undefined}, ctx)).rejects.toBeInstanceOf(MockProcessExit)

    expect(captured.stderr.join('').includes('VPN_HOST')).toBe(true)
    expect(captured.exit?.code).toBe(1)
  })

  it('routes "Status: DEGRADED" to ctx.console.log and exits 1 when wg0 is down', async () => {
    const {ctx, captured} = createCapturedCtx()

    // wg show output without "interface:" line means interface is down
    await expect(
      vpnStatusAction({key: undefined}, ctx, makeSpawnOk('wg: The requested operation is not possible')),
    ).rejects.toBeInstanceOf(MockProcessExit)

    expect(expectCapturedToInclude(captured, 'DEGRADED')).toBe(true)
    expect(captured.exit?.code).toBe(1)
  })
})

describe('vpnStatusAction over a certificate (flag on)', () => {
  const DECOY = '203.0.113.99'
  const wg = statusScriptOutput('vpn', {wg: 'interface: wg0\n  public key: serverpubkey==\npeer-count: 3\n'})
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env.VPN_HOST
    process.env.VPN_HOST = DECOY
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.VPN_HOST
    else process.env.VPN_HOST = saved
  })

  it('reads the address from vpn/address with the status token, ignores VPN_HOST, and never prints the address', async () => {
    const fixture = certFixture('vpn')
    try {
      const run = recordingSpawn(wg)
      const {ctx, captured} = createCapturedCtx()
      await vpnStatusAction({}, ctx, run.spawn, fixture.access)
      expect(run.calls).toHaveLength(1)
      expect(run.calls[0]?.argv).toContain(`infra-status@${STORE_VPN_ADDRESS}`)
      expect(fixture.store.calls.filter(call => call.path === 'kv/data/vpn/address')).toHaveLength(1)
      expect(fixture.store.calls.some(call => call.path === 'kv/data/config/hosts')).toBe(false)
      expect(fixture.session.calls).toEqual([])
      expect(expectCapturedToInclude(captured, 'Peers: 3')).toBe(true)
      expect(expectCapturedToInclude(captured, 'Status: OK')).toBe(true)
      expect([...captured.stdout, ...captured.stderr].join('\n')).not.toContain(STORE_VPN_ADDRESS)
    } finally {
      fixture.dispose()
    }
  })

  it('stops with a store message when the record is absent, and does not fall back to VPN_HOST', async () => {
    const fixture = certFixture('vpn', {vpnAddress: null})
    try {
      const run = recordingSpawn(wg)
      const {ctx, captured} = createCapturedCtx()
      await expect(vpnStatusAction({}, ctx, run.spawn, fixture.access)).rejects.toBeInstanceOf(MockProcessExit)
      expect(run.calls).toHaveLength(0)
      const message = captured.stderr.join('')
      expect(message).toContain('vpn/address')
      expect(message).not.toContain(DECOY)
      expect(captured.exit?.code).toBe(1)
    } finally {
      fixture.dispose()
    }
  })

  it('stops with the denial when the store refuses the record', async () => {
    const fixture = certFixture('vpn')
    fixture.store.set('GET kv/data/vpn/address', {status: 403})
    try {
      const run = recordingSpawn(wg)
      const {ctx, captured} = createCapturedCtx()
      await expect(vpnStatusAction({}, ctx, run.spawn, fixture.access)).rejects.toBeInstanceOf(MockProcessExit)
      expect(run.calls).toHaveLength(0)
      expect(captured.stderr.join('')).toContain('denied')
    } finally {
      fixture.dispose()
    }
  })

  it('stops with the token guidance when there is no status token, with no store request', async () => {
    const fixture = certFixture('vpn', {noToken: true})
    try {
      const run = recordingSpawn(wg)
      const {ctx, captured} = createCapturedCtx()
      await expect(vpnStatusAction({}, ctx, run.spawn, fixture.access)).rejects.toBeInstanceOf(MockProcessExit)
      expect(run.calls).toHaveLength(0)
      expect(fixture.store.calls).toEqual([])
      expect(captured.stderr.join('')).not.toContain(DECOY)
    } finally {
      fixture.dispose()
    }
  })

  it('uses the injected VPN_HOST under GitHub Actions, with no store read', async () => {
    const fixture = certFixture('vpn', {env: {GITHUB_ACTIONS: 'true'}})
    try {
      const run = recordingSpawn(wg)
      const {ctx} = createCapturedCtx()
      // The static path ssh is not under test here: the spawn answers the plain `wg show`.
      await vpnStatusAction({}, ctx, run.spawn, fixture.access).catch(() => undefined)
      expect(fixture.store.calls.some(call => call.path === 'kv/data/vpn/address')).toBe(false)
      expect(run.calls[0]?.argv).toContain(`ubuntu@${DECOY}`)
    } finally {
      fixture.dispose()
    }
  })

  it('--key names an env variable to use instead of the store', async () => {
    const fixture = certFixture('vpn')
    process.env.VPN_TEST_HOST = '203.0.113.50'
    try {
      const run = recordingSpawn(wg)
      const {ctx} = createCapturedCtx()
      await vpnStatusAction({key: 'VPN_TEST_HOST'}, ctx, run.spawn, fixture.access)
      expect(run.calls[0]?.argv).toContain('infra-status@203.0.113.50')
      expect(fixture.store.calls.some(call => call.path === 'kv/data/vpn/address')).toBe(false)
    } finally {
      delete process.env.VPN_TEST_HOST
      fixture.dispose()
    }
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('--key naming an %s variable stops naming the variable: no store read, no ssh', async (_label, value) => {
    const fixture = certFixture('vpn')
    if (value === undefined) delete process.env.VPN_TEST_HOST
    else process.env.VPN_TEST_HOST = value
    try {
      const run = recordingSpawn(wg)
      const {ctx, captured} = createCapturedCtx()
      await expect(vpnStatusAction({key: 'VPN_TEST_HOST'}, ctx, run.spawn, fixture.access)).rejects.toBeInstanceOf(
        MockProcessExit,
      )
      expect(run.calls).toHaveLength(0)
      expect(fixture.store.calls).toEqual([])
      expect(captured.stderr.join('')).toContain('VPN_TEST_HOST')
      expect(captured.stderr.join('')).not.toContain(DECOY)
      expect(captured.exit?.code).toBe(1)
    } finally {
      delete process.env.VPN_TEST_HOST
      fixture.dispose()
    }
  })
})
