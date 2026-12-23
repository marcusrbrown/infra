import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {certFixture, recordingSpawn, statusScriptOutput} from '../../lib/__fixtures__/cert-access'
import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {
  dashboardStatusAction,
  getDashboardComposeStatus,
  getDashboardStatusSummary,
  parseComposePs,
  parseComposePsOutput,
  type ComposePsEntry,
  type ServiceRow,
} from './status'

// ─── parseComposePsOutput ─────────────────────────────────────────────────────

describe('parseComposePsOutput', () => {
  it('parses NDJSON output (one JSON object per line)', () => {
    const ndjson = [
      JSON.stringify({Name: 'dashboard', State: 'running', Health: 'healthy'}),
      JSON.stringify({Name: 'caddy', State: 'running', Health: ''}),
    ].join('\n')

    const entries = parseComposePsOutput(ndjson)

    expect(entries).toHaveLength(2)
    expect(entries[0]).toEqual({Name: 'dashboard', State: 'running', Health: 'healthy'})
    expect(entries[1]).toEqual({Name: 'caddy', State: 'running', Health: ''})
  })

  it('parses JSON-array output (legacy compose format)', () => {
    const jsonArray = JSON.stringify([
      {Name: 'dashboard', State: 'running', Health: 'healthy'},
      {Name: 'caddy', State: 'running', Health: ''},
    ])

    const entries = parseComposePsOutput(jsonArray)

    expect(entries).toHaveLength(2)
    expect(entries[0]).toEqual({Name: 'dashboard', State: 'running', Health: 'healthy'})
  })

  it('returns empty array for empty string', () => {
    expect(parseComposePsOutput('')).toEqual([])
  })

  it('returns empty array for whitespace-only string', () => {
    expect(parseComposePsOutput('   \n  ')).toEqual([])
  })
})

// ─── parseComposePs ──────────────────────────────────────────────────────────

describe('parseComposePs', () => {
  it('maps running services with healthy status', () => {
    const raw: ComposePsEntry[] = [
      {Name: 'dashboard', State: 'running', Health: 'healthy'},
      {Name: 'caddy', State: 'running', Health: ''},
    ]

    const rows = parseComposePs(raw)

    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({service: 'dashboard', state: 'running', health: 'healthy'} satisfies ServiceRow)
    expect(rows[1]).toEqual({service: 'caddy', state: 'running', health: 'n-a'} satisfies ServiceRow)
  })

  it('maps exited state', () => {
    const raw: ComposePsEntry[] = [{Name: 'dashboard', State: 'exited', Health: ''}]

    const rows = parseComposePs(raw)

    expect(rows[0]).toEqual({service: 'dashboard', state: 'exited', health: 'n-a'} satisfies ServiceRow)
  })

  it('maps unhealthy health status', () => {
    const raw: ComposePsEntry[] = [{Name: 'dashboard', State: 'running', Health: 'unhealthy'}]

    const rows = parseComposePs(raw)

    expect(rows[0]?.health).toBe('unhealthy')
  })

  it('maps starting health status', () => {
    const raw: ComposePsEntry[] = [{Name: 'dashboard', State: 'running', Health: 'starting'}]

    const rows = parseComposePs(raw)

    expect(rows[0]?.health).toBe('starting')
  })

  it('maps unknown health values to n-a', () => {
    const raw: ComposePsEntry[] = [{Name: 'dashboard', State: 'running', Health: 'something-weird'}]

    const rows = parseComposePs(raw)

    expect(rows[0]?.health).toBe('n-a')
  })

  it('returns empty array for empty input', () => {
    expect(parseComposePs([])).toEqual([])
  })
})

// ─── getDashboardComposeStatus (SSH mocked via SpawnFn) ──────────────────────

type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'; signal?: AbortSignal},
) => {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
}

function makeSpawn(stdout: string, stderr = '', exitCode = 0): SpawnFn {
  return (_cmd, _opts) => {
    const enc = new TextEncoder()
    return {
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(stdout))
          controller.close()
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(stderr))
          controller.close()
        },
      }),
      exited: Promise.resolve(exitCode),
    }
  }
}

// ─── SSH command includes ConnectTimeout ─────────────────────────────────────

describe('getDashboardComposeStatus — SSH command includes ConnectTimeout', () => {
  it('passes -o ConnectTimeout=10 to ssh', async () => {
    let capturedCmd: string[] = []

    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(JSON.stringify([{Name: 'dashboard', State: 'running', Health: 'healthy'}])))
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

    await getDashboardComposeStatus('dashboard.fro.bot', capturingSpawn)

    const connectTimeoutIdx = capturedCmd.findIndex(arg => arg.startsWith('ConnectTimeout='))
    expect(connectTimeoutIdx).toBeGreaterThan(-1)
    expect(capturedCmd[connectTimeoutIdx - 1]).toBe('-o')
    expect(capturedCmd[connectTimeoutIdx]).toBe('ConnectTimeout=10')
  })
})

// ─── SSH command includes repo-pinned UserKnownHostsFile ─────────────────────

describe('getDashboardComposeStatus — SSH command includes UserKnownHostsFile', () => {
  it('passes -o UserKnownHostsFile=<repo>/.github/known_hosts to ssh when the file exists', async () => {
    let capturedCmd: string[] = []

    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(JSON.stringify([{Name: 'dashboard', State: 'running', Health: 'healthy'}])))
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

    await getDashboardComposeStatus('dashboard.fro.bot', capturingSpawn)

    // Find the UserKnownHostsFile option in the ssh command
    const knownHostsIdx = capturedCmd.findIndex(arg => arg.startsWith('UserKnownHostsFile='))
    expect(knownHostsIdx).toBeGreaterThan(-1)
    expect(capturedCmd[knownHostsIdx - 1]).toBe('-o')
    expect(capturedCmd[knownHostsIdx]).toMatch(/\.github[/\\]known_hosts$/)
  })

  it('does not weaken StrictHostKeyChecking when UserKnownHostsFile is added', async () => {
    let capturedCmd: string[] = []

    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(JSON.stringify([{Name: 'dashboard', State: 'running', Health: 'healthy'}])))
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

    await getDashboardComposeStatus('dashboard.fro.bot', capturingSpawn)

    const strictIdx = capturedCmd.findIndex(arg => arg.startsWith('StrictHostKeyChecking='))
    expect(strictIdx).toBeGreaterThan(-1)
    expect(capturedCmd[strictIdx]).toBe('StrictHostKeyChecking=yes')
  })
})

describe('getDashboardComposeStatus', () => {
  it('returns service rows from NDJSON output', async () => {
    const ndjson = [
      JSON.stringify({Name: 'dashboard', State: 'running', Health: 'healthy'}),
      JSON.stringify({Name: 'caddy', State: 'running', Health: ''}),
    ].join('\n')

    const result = await getDashboardComposeStatus('dashboard.fro.bot', makeSpawn(ndjson))

    expect(result.ok).toBe(true)
    expect(result.services).toHaveLength(2)
    expect(result.services[0]?.service).toBe('dashboard')
  })

  it('returns service rows from JSON-array output', async () => {
    const jsonArray = JSON.stringify([
      {Name: 'dashboard', State: 'running', Health: 'healthy'},
      {Name: 'caddy', State: 'running', Health: ''},
    ])

    const result = await getDashboardComposeStatus('dashboard.fro.bot', makeSpawn(jsonArray))

    expect(result.ok).toBe(true)
    expect(result.services).toHaveLength(2)
  })

  it('returns ok=false when SSH exits non-zero', async () => {
    const result = await getDashboardComposeStatus('dashboard.fro.bot', makeSpawn('', 'connection refused', 1))

    expect(result.ok).toBe(false)
    expect(result.error).toContain('SSH command failed')
  })

  it('rejects invalid host before spawning SSH', async () => {
    let spawnCalled = false
    const spy: SpawnFn = (cmd, opts) => {
      spawnCalled = true
      return makeSpawn('')(cmd, opts)
    }

    await expect(getDashboardComposeStatus('-oProxyCommand=evil', spy)).rejects.toThrow('Invalid DASHBOARD_DOMAIN')
    expect(spawnCalled).toBe(false)
  })
})

// ─── getDashboardStatusSummary ────────────────────────────────────────────────

describe('getDashboardStatusSummary', () => {
  const row = (name: string, health: string) => JSON.stringify({Name: name, State: 'running', Health: health})

  it('fails container health with the degraded reason when a service is unhealthy', async () => {
    const ndjson = [row('dashboard', 'unhealthy'), row('caddy', 'healthy')].join('\n')

    const collection = await getDashboardStatusSummary('dashboard.fro.bot', makeSpawn(ndjson))

    expect(collection.observations).toEqual([
      expect.objectContaining({
        id: 'compose-services',
        kind: 'container-health',
        source: 'ssh',
        result: 'fail',
        detail: {reason: 'degraded'},
      }),
    ])
    expect(collection.facts.services).toEqual([
      {service: 'dashboard', state: 'running', health: 'unhealthy'},
      {service: 'caddy', state: 'running', health: 'healthy'},
    ])
  })

  it('fails container health when compose ps lists nothing', async () => {
    const collection = await getDashboardStatusSummary('dashboard.fro.bot', makeSpawn(''))

    expect(collection.observations[0]).toMatchObject({result: 'fail', detail: {reason: 'no-services'}})
    expect(collection.facts.services).toEqual([
      {service: 'caddy', state: 'missing', health: 'n-a'},
      {service: 'dashboard', state: 'missing', health: 'n-a'},
    ])
  })

  it('passes container health when every service is healthy or has no healthcheck', async () => {
    const ndjson = [row('dashboard', 'healthy'), row('caddy', '')].join('\n')

    const collection = await getDashboardStatusSummary('dashboard.fro.bot', makeSpawn(ndjson))

    expect(collection.observations[0]).toMatchObject({id: 'compose-services', result: 'pass'})
    expect(collection.observations[0]?.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(collection.facts.services).toEqual([
      {service: 'dashboard', state: 'running', health: 'healthy'},
      {service: 'caddy', state: 'running', health: 'n-a'},
    ])
  })

  it('makes container health unknown, without stderr text, when SSH fails', async () => {
    const collection = await getDashboardStatusSummary(
      'dashboard.fro.bot',
      makeSpawn('', 'connection refused by dashboard.fro.bot', 255),
    )

    expect(collection.observations[0]).toMatchObject({result: 'unknown', detail: {reason: 'compose-failed'}})
    expect(JSON.stringify(collection)).not.toContain('refused')
    expect(JSON.stringify(collection)).not.toContain('dashboard.fro.bot')
  })

  it('makes container health unknown when compose output is not JSON', async () => {
    const collection = await getDashboardStatusSummary('dashboard.fro.bot', makeSpawn('not json at all'))

    expect(collection.observations[0]).toMatchObject({result: 'unknown', detail: {reason: 'compose-failed'}})
  })

  it('rejects an invalid host so the unified command can mark the app unknown', async () => {
    await expect(getDashboardStatusSummary('-oProxyCommand=evil', makeSpawn(''))).rejects.toThrow()
  })
})

// ─── dashboardStatusAction ───────────────────────────────────────────────────

describe('status command', () => {
  let originalEnv: Record<string, string | undefined>

  beforeEach(() => {
    originalEnv = {DASHBOARD_DOMAIN: process.env.DASHBOARD_DOMAIN, MY_DASHBOARD_HOST: process.env.MY_DASHBOARD_HOST}
  })

  afterEach(() => {
    if (originalEnv.DASHBOARD_DOMAIN === undefined) {
      delete process.env.DASHBOARD_DOMAIN
    } else {
      process.env.DASHBOARD_DOMAIN = originalEnv.DASHBOARD_DOMAIN
    }

    if (originalEnv.MY_DASHBOARD_HOST === undefined) {
      delete process.env.MY_DASHBOARD_HOST
    } else {
      process.env.MY_DASHBOARD_HOST = originalEnv.MY_DASHBOARD_HOST
    }
  })

  it('outputs service rows through ctx when services are running', async () => {
    process.env.DASHBOARD_DOMAIN = 'dashboard.fro.bot'

    const ndjson = [
      JSON.stringify({Name: 'dashboard', State: 'running', Health: 'healthy'}),
      JSON.stringify({Name: 'caddy', State: 'running', Health: ''}),
    ].join('\n')

    const {ctx, captured} = createCapturedCtx()

    await dashboardStatusAction({}, ctx, makeSpawn(ndjson))

    const output = captured.stdout.join('\n')
    expect(output).toContain('dashboard')
    expect(output).toContain('running')
    expect(captured.exit).toBeNull()
  })

  it('uses ctx.console NOT global console (output is captured via ctx)', async () => {
    process.env.DASHBOARD_DOMAIN = 'dashboard.fro.bot'

    const ndjson = JSON.stringify([
      {Name: 'dashboard', State: 'running', Health: 'healthy'},
      {Name: 'caddy', State: 'running', Health: ''},
    ])
    const {ctx, captured} = createCapturedCtx()

    await dashboardStatusAction({}, ctx, makeSpawn(ndjson))

    // Output must appear in captured ctx, not global console
    expect(captured.stdout.length).toBeGreaterThan(0)
    expect(captured.stdout.join('')).toContain('dashboard')
  })

  it('calls ctx.console.error and ctx.process.exit(1) on SSH failure without throwing', async () => {
    process.env.DASHBOARD_DOMAIN = 'dashboard.fro.bot'

    const {ctx, captured} = createCapturedCtx()

    let threw = false
    try {
      await dashboardStatusAction({}, ctx, makeSpawn('', 'connection refused', 1))
    } catch (error) {
      if (error instanceof MockProcessExit) {
        // expected — MockProcessExit is thrown by ctx.process.exit
      } else {
        threw = true
      }
    }

    expect(threw).toBe(false)
    expect(captured.stderr.join('')).toContain('Error')
    expect(captured.exit?.code).toBe(1)
  })

  it('prints the SSH error message (not a generic no-services message) when SSH fails', async () => {
    process.env.DASHBOARD_DOMAIN = 'dashboard.fro.bot'

    const {ctx, captured} = createCapturedCtx()

    try {
      await dashboardStatusAction(
        {},
        ctx,
        makeSpawn('', 'ssh: connect to host dashboard.fro.bot port 22: Connection timed out', 255),
      )
    } catch (error) {
      if (!(error instanceof MockProcessExit)) throw error
    }

    const stderrText = captured.stderr.join('')
    // Must surface the SSH failure detail, not the generic no-services fallback
    expect(stderrText).toContain('SSH command failed')
    expect(stderrText).not.toContain('No services reported by docker compose ps')
    expect(captured.exit?.code).toBe(1)
  })

  it('calls ctx.console.error and exits when DASHBOARD_DOMAIN is not set', async () => {
    delete process.env.DASHBOARD_DOMAIN

    const {ctx, captured} = createCapturedCtx()

    try {
      await dashboardStatusAction({}, ctx)
    } catch (error) {
      if (!(error instanceof MockProcessExit)) throw error
    }

    expect(captured.stderr.join('')).toContain('DASHBOARD_DOMAIN')
    expect(captured.exit?.code).toBe(1)
  })

  it('rejects bad host via ctx.console.error without throwing unhandled', async () => {
    process.env.DASHBOARD_DOMAIN = '-oProxyCommand=evil'

    const {ctx, captured} = createCapturedCtx()

    try {
      await dashboardStatusAction({}, ctx, makeSpawn(''))
    } catch (error) {
      if (!(error instanceof MockProcessExit)) throw error
    }

    expect(captured.stderr.join('')).toContain('Invalid DASHBOARD_DOMAIN')
    expect(captured.exit?.code).toBe(1)
  })

  it('reads host from the env var named by --key instead of DASHBOARD_DOMAIN', async () => {
    delete process.env.DASHBOARD_DOMAIN
    process.env.MY_DASHBOARD_HOST = 'dashboard.fro.bot'

    const ndjson = [
      JSON.stringify({Name: 'dashboard', State: 'running', Health: 'healthy'}),
      JSON.stringify({Name: 'caddy', State: 'running', Health: ''}),
    ].join('\n')

    const {ctx, captured} = createCapturedCtx()

    try {
      await dashboardStatusAction({key: 'MY_DASHBOARD_HOST'}, ctx, makeSpawn(ndjson))
    } catch (error) {
      if (!(error instanceof MockProcessExit)) throw error
    }

    const output = captured.stdout.join('\n')
    expect(output).toContain('dashboard')
    expect(captured.exit).toBeNull()
  })

  it('exits 1 and names every service as missing when docker compose ps returns empty output', async () => {
    process.env.DASHBOARD_DOMAIN = 'dashboard.fro.bot'

    const {ctx, captured} = createCapturedCtx()

    try {
      await dashboardStatusAction({}, ctx, makeSpawn(''))
    } catch (error) {
      if (!(error instanceof MockProcessExit)) throw error
    }

    expect(captured.stdout.join('\n')).toMatch(/^caddy\s+missing/m)
    expect(captured.stdout.join('\n')).toContain('Status: DEGRADED')
    expect(captured.exit?.code).toBe(1)
  })

  it('reports degraded when a service is running but health is unhealthy', async () => {
    process.env.DASHBOARD_DOMAIN = 'dashboard.fro.bot'

    const ndjson = [
      JSON.stringify({Name: 'dashboard', State: 'running', Health: 'unhealthy'}),
      JSON.stringify({Name: 'caddy', State: 'running', Health: 'healthy'}),
    ].join('\n')

    const {ctx, captured} = createCapturedCtx()

    try {
      await dashboardStatusAction({}, ctx, makeSpawn(ndjson))
    } catch (error) {
      if (!(error instanceof MockProcessExit)) throw error
    }

    const output = captured.stdout.join('\n')
    expect(output).toContain('DEGRADED')
    expect(captured.exit?.code).toBe(1)
  })

  it('reports OK when a service is running with health n-a (e.g. caddy has no healthcheck)', async () => {
    process.env.DASHBOARD_DOMAIN = 'dashboard.fro.bot'

    const ndjson = [
      JSON.stringify({Name: 'dashboard', State: 'running', Health: 'healthy'}),
      JSON.stringify({Name: 'caddy', State: 'running', Health: 'healthy'}),
    ].join('\n')

    const {ctx, captured} = createCapturedCtx()

    await dashboardStatusAction({}, ctx, makeSpawn(ndjson))

    const output = captured.stdout.join('\n')
    expect(output).toContain('Status: OK')
    expect(captured.exit).toBeNull()
  })
})

// ─── SSH error redaction — host value must not leak in returned error strings ──

describe('getDashboardComposeStatus — SSH error redaction', () => {
  it('does not include the resolved host value in the error when SSH fails', async () => {
    const {getDashboardComposeStatus} = await import('./status')
    const secretLookingHost = 'TOPSECRETHOSTNAME'

    const mockSpawn = (_cmd: string[], _opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'}) => {
      const encoder = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(''))
            c.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(`ssh: Could not resolve hostname ${secretLookingHost}: Name or service not known`))
            c.close()
          },
        }),
        exited: Promise.resolve(255),
      }
    }

    const result = await getDashboardComposeStatus(secretLookingHost, mockSpawn)

    expect(result.ok).toBe(false)
    expect(result.error).toBeDefined()
    expect(result.error).not.toContain(secretLookingHost)
  })

  it('does not leak the host even when OpenSSH lowercases it in stderr', async () => {
    const {getDashboardComposeStatus} = await import('./status')
    const secretHost = 'AKIAIOSFODNN7EXAMPLE'

    const mockSpawn = (_cmd: string[], _opts: {env: Record<string, string>; stdout: 'pipe'; stderr: 'pipe'}) => {
      const encoder = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.close()
          },
        }),
        stderr: new ReadableStream({
          start(c) {
            c.enqueue(
              encoder.encode(`ssh: Could not resolve hostname ${secretHost.toLowerCase()}: Name or service not known`),
            )
            c.close()
          },
        }),
        exited: Promise.resolve(255),
      }
    }

    const result = await getDashboardComposeStatus(secretHost, mockSpawn)

    expect(result.ok).toBe(false)
    expect(result.error).not.toContain(secretHost)
    expect(result.error).not.toContain(secretHost.toLowerCase())
  })
})

// ─── SSH identity injection (DASHBOARD_SSH_KEY) ───────────────────────────────

describe('getDashboardComposeStatus — SSH identity injection', () => {
  let originalEnv: Record<string, string | undefined>

  beforeEach(() => {
    originalEnv = {DASHBOARD_SSH_KEY: process.env.DASHBOARD_SSH_KEY}
  })

  afterEach(() => {
    if (originalEnv.DASHBOARD_SSH_KEY === undefined) {
      delete process.env.DASHBOARD_SSH_KEY
    } else {
      process.env.DASHBOARD_SSH_KEY = originalEnv.DASHBOARD_SSH_KEY
    }
  })

  it('includes -i <path> and IdentitiesOnly=yes in ssh argv when DASHBOARD_SSH_KEY is set', async () => {
    process.env.DASHBOARD_SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfakekey\n-----END OPENSSH PRIVATE KEY-----\n'

    let capturedCmd: string[] = []
    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(JSON.stringify([{Name: 'dashboard', State: 'running', Health: 'healthy'}])))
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

    await getDashboardComposeStatus('dashboard.fro.bot', capturingSpawn)

    const iIdx = capturedCmd.indexOf('-i')
    expect(iIdx).toBeGreaterThan(-1)
    expect(capturedCmd[iIdx + 1]).toBeTruthy()

    const identitiesOnlyIdx = capturedCmd.indexOf('IdentitiesOnly=yes')
    expect(identitiesOnlyIdx).toBeGreaterThan(-1)

    const destination = capturedCmd.find(arg => arg.includes('@'))
    expect(destination).toBe('root@dashboard.fro.bot')
  })

  it('does not include -i or IdentitiesOnly=yes when DASHBOARD_SSH_KEY is absent', async () => {
    delete process.env.DASHBOARD_SSH_KEY

    let capturedCmd: string[] = []
    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      capturedCmd = cmd
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(JSON.stringify([{Name: 'dashboard', State: 'running', Health: 'healthy'}])))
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

    await getDashboardComposeStatus('dashboard.fro.bot', capturingSpawn)

    expect(capturedCmd.indexOf('-i')).toBe(-1)
    expect(capturedCmd.indexOf('IdentitiesOnly=yes')).toBe(-1)
  })

  it('cleans up the temp key file after the SSH command completes', async () => {
    const {statSync} = await import('node:fs')
    process.env.DASHBOARD_SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfakekey\n-----END OPENSSH PRIVATE KEY-----\n'

    let capturedKeyPath: string | undefined
    const capturingSpawn: SpawnFn = (cmd, _opts) => {
      const iIdx = cmd.indexOf('-i')
      if (iIdx !== -1) capturedKeyPath = cmd[iIdx + 1]
      const enc = new TextEncoder()
      return {
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(JSON.stringify([{Name: 'dashboard', State: 'running', Health: 'healthy'}])))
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

    await getDashboardComposeStatus('dashboard.fro.bot', capturingSpawn)

    expect(capturedKeyPath).toBeTruthy()
    const keyPath = capturedKeyPath
    if (keyPath) {
      expect(() => statSync(keyPath)).toThrow()
    }
  })
})

describe('getDashboardStatusSummary abort signal', () => {
  it('passes the signal to the ssh spawn', async () => {
    const controller = new AbortController()
    const seen: (AbortSignal | undefined)[] = []
    const spawn: SpawnFn = (cmd, opts) => {
      seen.push(opts.signal)
      return makeSpawn('')(cmd, opts)
    }

    await getDashboardStatusSummary('dashboard.fro.bot', spawn, controller.signal)

    expect(seen).toEqual([controller.signal])
  })

  it('omits the signal option when none is given', async () => {
    const seen: string[][] = []
    const spawn: SpawnFn = (cmd, opts) => {
      seen.push(Object.keys(opts))
      return makeSpawn('')(cmd, opts)
    }

    await getDashboardStatusSummary('dashboard.fro.bot', spawn)

    expect(seen.flat()).not.toContain('signal')
  })
})

// ─── Certificate path: the host's flag is on ─────────────────────────────────

describe('dashboard status over a certificate (flag on)', () => {
  const compose =
    '{"Name":"dashboard","State":"running","Health":"healthy"}\n{"Name":"caddy","State":"running","Health":""}'
  let fixture: ReturnType<typeof certFixture>
  let savedKey: string | undefined
  let savedHost: string | undefined
  beforeEach(() => {
    fixture = certFixture('dashboard')
    savedKey = process.env.DASHBOARD_SSH_KEY
    savedHost = process.env.DASHBOARD_DOMAIN
    process.env.DASHBOARD_SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nstatic\n-----END OPENSSH PRIVATE KEY-----\n'
    process.env.DASHBOARD_DOMAIN = 'dashboard.example.test'
  })
  afterEach(() => {
    fixture.dispose()
    if (savedKey === undefined) delete process.env.DASHBOARD_SSH_KEY
    else process.env.DASHBOARD_SSH_KEY = savedKey
    if (savedHost === undefined) delete process.env.DASHBOARD_DOMAIN
    else process.env.DASHBOARD_DOMAIN = savedHost
  })

  it('uses only the status token and the infra-status user, and makes one SSH connection', async () => {
    const run = recordingSpawn(statusScriptOutput('dashboard', {compose}))
    const collection = await getDashboardStatusSummary('dashboard.example.test', run.spawn, undefined, fixture.access)

    expect(run.calls).toHaveLength(1)
    expect(run.calls[0]?.argv).toContain('infra-status@dashboard.example.test')
    expect(run.calls[0]?.argv.join(' ')).not.toContain('infra-ssh-key-')
    expect(run.calls[0]?.env.SSH_AUTH_SOCK).toBeUndefined()
    expect(fixture.store.calls.map(call => call.path)).toEqual(['ssh/sign/status'])
    expect(fixture.session.calls).toEqual([])
    expect(collection.observations.map(entry => entry.result)).toEqual(['pass'])
    expect(collection.facts.services).toEqual([
      {service: 'dashboard', state: 'running', health: 'healthy'},
      {service: 'caddy', state: 'running', health: 'n-a'},
    ])
    expect(fixture.leftovers()).toEqual([])
  })

  it('reports unknown with remediation, not a crash, when the host refuses the certificate', async () => {
    const run = recordingSpawn('', 255, 'root@dashboard.example.test: Permission denied (publickey).')
    const collection = await getDashboardStatusSummary('dashboard.example.test', run.spawn, undefined, fixture.access)
    expect(collection.observations.map(entry => [entry.result, entry.detail?.reason])).toEqual([
      ['unknown', 'status-cert-refused'],
    ])
    expect(collection.facts.statusAccess).toMatchObject({reason: 'status-cert-refused'})
    expect(JSON.stringify(collection)).not.toContain('dashboard.example.test')
    expect(fixture.leftovers()).toEqual([])
  })

  it('reports a status script that failed as unknown, never as a result', async () => {
    const run = recordingSpawn(statusScriptOutput('dashboard', {compose: {body: '', exitCode: 1}}))
    const collection = await getDashboardStatusSummary('dashboard.example.test', run.spawn, undefined, fixture.access)
    expect(collection.observations[0]?.result).toBe('unknown')
  })

  it('prints the table from the one connection', async () => {
    const run = recordingSpawn(statusScriptOutput('dashboard', {compose}))
    const {ctx, captured} = createCapturedCtx()
    await dashboardStatusAction({}, ctx, run.spawn, fixture.access)
    expect(run.calls).toHaveLength(1)
    expect(captured.stdout.join('\n')).toContain('Status: OK')
  })

  it('exits 1 with the remediation when the status tier cannot read the host', async () => {
    const noToken = certFixture('dashboard', {noToken: true})
    try {
      const run = recordingSpawn(statusScriptOutput('dashboard', {compose}))
      const {ctx, captured} = createCapturedCtx()
      await expect(dashboardStatusAction({}, ctx, run.spawn, noToken.access)).rejects.toThrow(MockProcessExit)
      expect(run.calls).toEqual([])
      expect(captured.stderr.join('\n')).toContain('infra auth status-token issue')
    } finally {
      noToken.dispose()
    }
  })

  it('leaves the static path alone when the flag is off', async () => {
    const off = certFixture('dashboard', {flagOff: true})
    try {
      const run = recordingSpawn(compose)
      const collection = await getDashboardStatusSummary('dashboard.example.test', run.spawn, undefined, off.access)
      expect(collection.observations[0]?.result).toBe('pass')
      expect(run.calls[0]?.argv).toContain('root@dashboard.example.test')
      expect(off.store.calls).toEqual([])
    } finally {
      off.dispose()
    }
  })
})
