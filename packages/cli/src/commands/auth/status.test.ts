import type {AuthStatusDeps} from './status'
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'

import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {UNDER_BUN_TEST_ENV} from '../../lib/auth/helper'
import {resetSharedSessionStore} from '../../lib/auth/session-store'
import {createCapturedCtx, MockProcessExit} from '../../lib/mcp-ctx-fixture'
import {fakeTouchIdHelper, forbiddenFetch} from '../../lib/vault/__fixtures__/fakes'
import {sessionRecordPath, writeSessionRecord} from '../../lib/vault/operator-session-record'
import {authStatusAction} from './status'

const ORIGIN = 'https://vault.example.test'
const NOW = new Date('2026-12-05T12:00:00.000Z')
const at = (seconds: number): string => new Date(NOW.getTime() + seconds * 1000).toISOString()

let home: string
let path: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'auth-status-'))
  path = sessionRecordPath(home) ?? ''
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function record(expiresIn: number): void {
  writeSessionRecord(home, {origin: ORIGIN, signedInAt: at(-600), expiresAt: at(expiresIn)})
}

function writeRaw(text: string): void {
  mkdirSync(dirname(path), {recursive: true})
  writeFileSync(path, text)
  chmodSync(path, 0o600)
}

function run(options: {json?: boolean} = {}, deps: AuthStatusDeps = {}) {
  const {ctx, captured} = createCapturedCtx()
  let exit = 0
  try {
    authStatusAction(options, ctx, {env: {VAULT_HOST: 'vault.example.test'}, home, now: () => NOW, ...deps})
  } catch (error) {
    if (!(error instanceof MockProcessExit)) throw error
    exit = error.code
  }
  return {exit, text: captured.stdout.join('\n'), stderr: captured.stderr}
}

const json = (deps: AuthStatusDeps = {}) => {
  const result = run({json: true}, deps)
  return {exit: result.exit, body: JSON.parse(result.text) as Record<string, unknown>}
}

const envelope = {schemaVersion: 1, generatedAt: NOW.toISOString()}

describe('infra auth status', () => {
  it('reports active with the expiry and minutes left, and exits 0', () => {
    record(42 * 60)
    const result = run()
    expect(result.exit).toBe(0)
    expect(result.text).toBe(
      [
        'Operator session: active',
        `Expires: ${at(42 * 60)} (42 minutes left)`,
        "Any command that uses the operator session extends it, up to the store's maximum lifetime.",
      ].join('\n'),
    )
    expect(json()).toEqual({
      exit: 0,
      body: {
        ...envelope,
        state: 'active',
        origin: ORIGIN,
        signedInAt: at(-600),
        expiresAt: at(42 * 60),
        minutesLeft: 42,
      },
    })
  })

  it('says 1 minute, not 1 minutes', () => {
    record(30)
    expect(run().text).toContain('(1 minute left)')
  })

  it('reports expired, from the expiry instant on, and exits 2', () => {
    record(0)
    const result = run()
    expect(result.exit).toBe(2)
    expect(result.text).toBe(['Operator session: expired', `Expired: ${at(0)}`, 'Run `infra login`.'].join('\n'))
    expect(result.stderr).toEqual([])
    expect(json()).toEqual({
      exit: 2,
      body: {...envelope, state: 'expired', origin: ORIGIN, signedInAt: at(-600), expiresAt: at(0)},
    })
  })

  it('reports signed out with no record, says login creates one, and exits 3', () => {
    const result = run()
    expect(result.exit).toBe(3)
    expect(result.text).toBe(
      [
        'Operator session: signed out',
        'There is no local session record. `infra login` creates one (a session from before this version has none).',
      ].join('\n'),
    )
    expect(json()).toEqual({exit: 3, body: {...envelope, state: 'signed-out'}})
  })

  it.each([
    ['invalid', () => writeRaw('{"token":"hvs.must-not-be-echoed"'), 'is not a session record'],
    [
      'insecure-mode',
      () => {
        record(3600)
        chmodSync(path, 0o644)
      },
      'can be read or written by other users',
    ],
    [
      'unreadable',
      () => {
        record(3600)
        chmodSync(path, 0o000)
      },
      'could not be read',
    ],
  ])('reports unknown (%s), never active, and exits 4', (reason, arrange, sentence) => {
    arrange()
    const result = run()
    expect(result.exit).toBe(4)
    expect(result.text).toContain('Operator session: unknown')
    expect(result.text).toContain(path)
    expect(result.text).toContain(sentence)
    expect(result.text).toContain('infra login')
    expect(result.text).not.toContain('must-not-be-echoed')
    expect(json()).toEqual({exit: 4, body: {...envelope, state: 'unknown', reason}})
  })

  it('reports unknown for a record of another vault, or a VAULT_HOST that does not resolve', () => {
    record(3600)
    for (const host of ['other.example.test', '-oProxyCommand=x']) {
      const result = run({}, {env: {VAULT_HOST: host}})
      expect(result.exit).toBe(4)
      expect(result.text).toContain('another vault than VAULT_HOST resolves to')
      expect(json({env: {VAULT_HOST: host}}).body).toEqual({...envelope, state: 'unknown', reason: 'other-vault'})
    }
  })

  it('does not read the record in GitHub Actions', () => {
    record(3600)
    const result = run({}, {env: {GITHUB_ACTIONS: 'true', VAULT_HOST: 'vault.example.test'}})
    expect(result).toMatchObject({exit: 3})
    expect(result.text).toContain('No operator session exists in GitHub Actions.')
  })

  it('returns every state as a normal result when it runs as an MCP tool', () => {
    for (const arrange of [() => {}, () => record(3600), () => record(-1), () => writeRaw('{')]) {
      arrange()
      expect(run({}, {mcp: true}).exit).toBe(0)
      expect(json({mcp: true}).exit).toBe(0)
    }
  })

  it('asks for no Touch ID and makes no request', () => {
    const touch = fakeTouchIdHelper()
    const network = forbiddenFetch()
    const original = globalThis.fetch
    resetSharedSessionStore(touch.helper)
    globalThis.fetch = Object.assign(network.fetch, {preconnect: original.preconnect})
    try {
      record(3600)
      run()
      run({json: true})
    } finally {
      globalThis.fetch = original
      resetSharedSessionStore()
    }
    expect(touch.releases).toEqual([])
    expect(network.calls()).toBe(0)
  })
})

describe('infra auth status from the shell', () => {
  const cli = resolve(import.meta.dir, '../../cli.ts')

  function shell(): {code: number; stdout: string} {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', 'run', cli, 'auth', 'status', '--json'], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        VAULT_HOST: 'vault.example.test',
        [UNDER_BUN_TEST_ENV]: '1',
      },
    })
    return {code: child.exitCode, stdout: child.stdout.toString()}
  }

  it('exits 0 only when active, so `infra auth status && ...` works', () => {
    expect(shell().code).toBe(3)
    const now = Date.now()
    const iso = (seconds: number) => new Date(now + seconds * 1000).toISOString()
    writeSessionRecord(home, {origin: ORIGIN, signedInAt: iso(-7200), expiresAt: iso(-3600)})
    expect(shell().code).toBe(2)
    writeSessionRecord(home, {origin: ORIGIN, signedInAt: iso(0), expiresAt: iso(3600)})
    const active = shell()
    expect(active.code).toBe(0)
    expect(JSON.parse(active.stdout)).toMatchObject({schemaVersion: 1, state: 'active'})
  })
})
