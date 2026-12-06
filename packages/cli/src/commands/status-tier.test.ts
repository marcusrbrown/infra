import {mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createCapturedCtx} from '../lib/mcp-ctx-fixture'
import {FAKE_ORIGIN} from '../lib/vault/__fixtures__/fakes'
import {statusTokenPath, writeStatusToken} from '../lib/vault/status-token-file'
import {makeStatusDependencies, withStatusEnv} from './__fixtures__/status-dependencies'
import {readStatusTokenWarning, unifiedStatusAction} from './status'

/**
 * The unified `status` command runs in the status tier: it holds the status token and nothing else. These tests are the
 * tier's two visible effects: the CLIProxyAPI management key is never read (those checks are `unknown`), and a status
 * token near the end of its life is reported.
 */

const NOW = new Date('2026-12-05T12:00:00Z')
const DAY = 86_400_000

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'status-tier-'))
  mkdirSync(join(home, 'infra-config'), {recursive: true})
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function writeToken(daysLeft: number, consumer = 'workstation'): void {
  writeStatusToken(
    statusTokenPath(home, consumer),
    {
      version: 1,
      consumer,
      origin: FAKE_ORIGIN,
      accessor: 'accessor-0001',
      token: 'hvs.status-token-for-tests-00000001',
      issuedAt: new Date(NOW.getTime() - (90 - daysLeft) * DAY).toISOString(),
      expiresAt: new Date(NOW.getTime() + daysLeft * DAY).toISOString(),
    },
    {replace: false},
  )
}

describe('readStatusTokenWarning', () => {
  it('warns with 14 days or less left', () => {
    writeToken(14)
    expect(readStatusTokenWarning(home, NOW)).toContain('status token')
    rmSync(statusTokenPath(home, 'workstation'))
    writeToken(1)
    expect(readStatusTokenWarning(home, NOW)).toContain('status token')
  })

  it('stays quiet with more than 14 days left', () => {
    writeToken(15)
    expect(readStatusTokenWarning(home, NOW)).toBeUndefined()
    rmSync(statusTokenPath(home, 'workstation'))
    writeToken(90)
    expect(readStatusTokenWarning(home, NOW)).toBeUndefined()
  })

  it('stays quiet when there is no token file or it is not usable: status needs none until a host uses certificates', () => {
    expect(readStatusTokenWarning(home, NOW)).toBeUndefined()
    writeToken(3)
    // Expired by the time it is read.
    expect(readStatusTokenWarning(home, new Date(NOW.getTime() + 10 * DAY))).toBeUndefined()
  })

  it('never contains the token', () => {
    writeToken(3)
    expect(readStatusTokenWarning(home, NOW)).not.toContain('hvs.')
  })
})

describe('unifiedStatusAction in the status tier', () => {
  it('prints the expiry warning on stderr, after the table, and leaves stdout alone', async () => {
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(() =>
      unifiedStatusAction(
        {},
        ctx,
        makeStatusDependencies({statusTokenWarning: () => 'The status token expires in 3 days.'}),
      ),
    )
    expect(captured.stderr).toEqual(['The status token expires in 3 days.'])
    expect(captured.stdout.join('\n')).not.toContain('expires')

    const quiet = createCapturedCtx()
    await withStatusEnv(() =>
      unifiedStatusAction({}, quiet.ctx, makeStatusDependencies({statusTokenWarning: () => undefined})),
    )
    expect(quiet.captured.stderr).toEqual([])
  })

  it('keeps --json one document on stdout, with the warning on stderr', async () => {
    const {ctx, captured} = createCapturedCtx()
    await withStatusEnv(() =>
      unifiedStatusAction({json: true}, ctx, makeStatusDependencies({statusTokenWarning: () => 'warn'})),
    )
    expect(captured.stdout).toHaveLength(1)
    expect(() => JSON.parse(captured.stdout[0] ?? '')).not.toThrow()
    expect(captured.stderr).toEqual(['warn'])
  })

  it('never reads CLIPROXY_MANAGEMENT_KEY: the management checks get no key, whatever the environment holds', async () => {
    const seen: string[] = []
    const saved = process.env.CLIPROXY_MANAGEMENT_KEY
    process.env.CLIPROXY_MANAGEMENT_KEY = 'management-key-from-env'
    try {
      const {ctx} = createCapturedCtx()
      await withStatusEnv(() =>
        unifiedStatusAction(
          {json: true},
          ctx,
          makeStatusDependencies({
            getCliproxyStatusSummary: async (_url, key) => {
              seen.push(key)
              return {observations: [], facts: {}}
            },
          }),
        ),
      )
    } finally {
      if (saved === undefined) delete process.env.CLIPROXY_MANAGEMENT_KEY
      else process.env.CLIPROXY_MANAGEMENT_KEY = saved
    }
    expect(seen).toEqual([''])
  })
})

describe('the status token warning follows the consumer', () => {
  const dependencies = () =>
    makeStatusDependencies({statusTokenHome: home, now: () => NOW, statusTokenWarning: undefined})

  it('a direct call reads the workstation token, and an mcp file alone says nothing', async () => {
    writeToken(3, 'mcp')
    const quiet = createCapturedCtx()
    await withStatusEnv(() => unifiedStatusAction({json: true}, quiet.ctx, dependencies()))
    expect(quiet.captured.stderr).toEqual([])

    writeToken(3, 'workstation')
    const warned = createCapturedCtx()
    await withStatusEnv(() => unifiedStatusAction({json: true}, warned.ctx, dependencies()))
    expect(warned.captured.stderr.join('\n')).toContain('status token')
  })

  it('an MCP call reads the mcp token, and a workstation file alone says nothing: it never falls back', async () => {
    writeToken(3, 'workstation')
    const quiet = createCapturedCtx()
    await withStatusEnv(() => unifiedStatusAction({json: true}, {...quiet.ctx, isMcpToolCall: true}, dependencies()))
    expect(quiet.captured.stderr).toEqual([])

    writeToken(3, 'mcp')
    const warned = createCapturedCtx()
    await withStatusEnv(() => unifiedStatusAction({json: true}, {...warned.ctx, isMcpToolCall: true}, dependencies()))
    expect(warned.captured.stderr.join('\n')).toContain('status token')
  })
})
