import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {fakeSessionStore, fakeStore, sessionToken, type RecordedCall} from '../../lib/vault/__fixtures__/fakes'
import {operatorTokenSource} from '../vault/configure'
import {runReads} from './reads'
import {runRevokeAll} from './revoke-all'
import {runStatusTokenIssue, runStatusTokenList, runStatusTokenRevoke} from './status-token'

/**
 * Every command that sends the operator session to the store compares the origin recorded with the session to the
 * vault `VAULT_HOST` resolves to, before it sends anything. Here the Keychain item says another vault issued it.
 * Nothing may reach the store: not the command's own request, and not the renewal that follows a release.
 */

const OTHER = 'https://other.example.test'
const HERE = 'https://vault.example.test'
const GUIDANCE = `session was issued by ${OTHER}, but VAULT_HOST resolves to ${HERE}: log in again, or unset VAULT_HOST`

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'origin-binding-'))
})
afterEach(() => {
  rmSync(home, {recursive: true, force: true})
})

function foreign() {
  const store = fakeStore({})
  const session = fakeSessionStore({release: {ok: true, token: sessionToken(), origin: OTHER}})
  const deps = {env: {VAULT_HOST: 'vault.example.test'}, fetch: store.fetch, session: session.store, home}
  const sent = (): RecordedCall[] => [...store.calls, ...store.renewals]
  return {store, session, deps, sent}
}

describe('a session issued by another vault is never sent to this one', () => {
  it('auth revoke-all', async () => {
    const h = foreign()
    const result = await runRevokeAll(h.deps)
    expect(result.ok).toBe(false)
    expect(result.message).toContain(GUIDANCE)
    expect(h.sent()).toEqual([])
    // Nothing was revoked, so the Keychain item must stay for the run that does reach the right vault.
    expect(h.session.calls).toEqual(['release'])
  })

  it('auth status-token issue', async () => {
    const h = foreign()
    const result = await runStatusTokenIssue({consumer: 'workstation', replace: false}, h.deps)
    expect(result.ok === false && result.message).toContain(GUIDANCE)
    expect(h.sent()).toEqual([])
  })

  it('auth status-token list', async () => {
    const h = foreign()
    const result = await runStatusTokenList({json: false}, h.deps)
    expect(result.ok === false && result.message).toContain(GUIDANCE)
    expect(h.sent()).toEqual([])
  })

  it('auth status-token revoke, by accessor', async () => {
    const h = foreign()
    const result = await runStatusTokenRevoke({accessor: 'acc-1'}, h.deps)
    expect(result.ok === false && result.message).toContain(GUIDANCE)
    expect(h.sent()).toEqual([])
  })

  it('auth reads', async () => {
    const h = foreign()
    let ssh = 0
    const result = await runReads(
      {accessor: 'accessor-0000000000', policies: []},
      {
        ...h.deps,
        remote: {
          run: async () => {
            ssh += 1
            return {exitCode: 1, stdout: '', stderr: ''}
          },
        },
      },
    )
    expect(result.ok === false && result.message).toContain(GUIDANCE)
    expect(h.sent()).toEqual([])
    expect(ssh).toBe(0)
  })

  it('vault configure (the operator token source)', async () => {
    const h = foreign()
    const result = await operatorTokenSource(h.deps)()
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain(GUIDANCE)
    expect(h.sent()).toEqual([])
  })
})
