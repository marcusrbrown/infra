import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it, spyOn} from 'bun:test'
import {goke} from 'goke'

import {fakeSessionStore, forbiddenFetch, refusal} from '../../lib/vault/__fixtures__/fakes'
import {registerKeewebOpen} from '../keeweb/open'
import {operatorTokenSource} from '../vault/configure'
import {runReads} from './reads'
import {runRevokeAll} from './revoke-all'
import {runStatusTokenIssue, runStatusTokenList, runStatusTokenRevoke} from './status-token'

// With no session and no status token, a command fails before any network call and says how to sign in, while a
// command that needs no secret (`keeweb open`) still works.

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'no-session-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

describe('a command with no session and no status token', () => {
  it('stops every operator-tier command before any network call, with `infra login` guidance', async () => {
    const network = forbiddenFetch()
    const session = fakeSessionStore({
      release: refusal('no-session', 'No operator session is stored. Run `infra login`.'),
    })
    const deps = {env: {VAULT_HOST: 'vault.example.test'}, fetch: network.fetch, session: session.store, home}
    const results = [
      await runRevokeAll(deps),
      await runStatusTokenIssue({consumer: 'workstation'}, deps),
      await runStatusTokenList({}, deps),
      await runStatusTokenRevoke({accessor: 'acc-0000000001'}, deps),
      await runReads(
        {accessor: 'acc-0000000001', policies: []},
        {...deps, remote: {run: async () => ({exitCode: 0, stdout: '', stderr: ''})}},
      ),
      await operatorTokenSource(deps)(),
    ]
    for (const result of results) {
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).toContain('infra login')
    }
    expect(network.calls()).toBe(0)
  })
})

describe('keeweb open (AE1)', () => {
  it('still opens the browser: it needs no session, no helper and no store', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      throw new Error('keeweb open must make no network call')
    }) as unknown as typeof fetch)
    const whichSpy = spyOn(Bun, 'which').mockImplementation(() => '/usr/bin/open')
    const spawnSpy = spyOn(Bun, 'spawn').mockImplementation((() => ({})) as unknown as typeof Bun.spawn)
    const logSpy = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const cli = goke('infra')
      registerKeewebOpen(cli)
      cli.parse(['bun', 'infra', 'keeweb', 'open'], {run: false})
      await cli.runMatchedCommand()
      expect(spawnSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
      whichSpy.mockRestore()
      spawnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})
