import type {Exchange} from './__fixtures__/record-openbao'
import type {BaoApi} from './configure'

import {describe, expect, it} from 'bun:test'

import {RECORDED_SEED} from './__fixtures__/record-openbao'
import {applyConfiguration, loadConfiguration} from './configure'

// The apply, replayed against what a REAL OpenBao 2.7.3 answered when `record-openbao.ts` ran it on a local store
// (`__fixtures__/openbao/*.json`). The replay is strict and in order: a request that differs from the recorded one, in
// method or path, fails the test, because the answer that follows would belong to a different question.
//
// The fixtures hold what OpenBao answered, scrubbed of tokens and the seed. They were recorded against the files in
// apps/vault/config at the time: when those change, record again (the header of record-openbao.ts says how). The one
// exception is the text of a policy, which OpenBao stores and returns verbatim, so the replay serves the current text.

const config = loadConfiguration()

interface Recording {
  kind: 'root' | 'operator'
  host: string
  writes: string[]
  exchanges: Exchange[]
}

async function recording(name: string): Promise<Recording> {
  return (await Bun.file(new URL(`__fixtures__/openbao/${name}.json`, import.meta.url)).json()) as Recording
}

function replay(exchanges: readonly Exchange[]): {api: BaoApi; consumed: () => number} {
  let next = 0
  const api: BaoApi = async (method, path) => {
    const expected = exchanges[next]
    if (expected === undefined)
      throw new Error(`replay: unexpected request ${method} ${path} after the recording ended`)
    if (expected.method !== method || expected.path !== path) {
      throw new Error(
        `replay: request ${next} is ${method} ${path}, the recording has ${expected.method} ${expected.path}. Record again if the configuration changed on purpose.`,
      )
    }
    next += 1
    const policy = /^sys\/policies\/acl\/([^/]+)$/.exec(path)?.[1]
    if (policy !== undefined && expected.status === 200) {
      const body = structuredClone(expected.body) as {data: {policy: string}}
      body.data.policy = config.policies[policy] ?? body.data.policy
      return {status: 200, body}
    }
    return {status: expected.status, body: expected.body}
  }
  return {api, consumed: () => next}
}

async function run(name: string) {
  const recorded = await recording(name)
  const {api, consumed} = replay(recorded.exchanges)
  const shown: string[] = []
  const result = await applyConfiguration(
    config,
    {host: recorded.host, oidcClientSecret: 'replay-oidc-client-secret-0000000000'},
    recorded.kind,
    {api, log: () => {}, showEnrolment: enrolment => shown.push(enrolment.seed), enrolmentTerminal: true},
  )
  return {recorded, result, shown, consumed: consumed()}
}

describe('the apply, replayed against a recorded OpenBao 2.7.3', () => {
  it('the first root run: every request is the recorded one, with the recorded writes, one seed and a 403 at the end', async () => {
    const {recorded, result, shown, consumed} = await run('first-root-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual(recorded.writes)
    expect(result.writes).toHaveLength(18)
    expect(result.enrolled).toBe(true)
    expect(result.rootRevoked).toBe(true)
    expect(shown).toEqual([RECORDED_SEED])
  })

  it('the second run, with an operator token: no writes, read against the shapes OpenBao really returns', async () => {
    const {recorded, result, consumed} = await run('operator-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual([])
    expect(result.rootRevoked).toBe(false)
  })

  it('a recovered root token on a configured store: no writes, no new seed, and the token is revoked again', async () => {
    const {recorded, result, shown, consumed} = await run('recovered-root-run')
    expect(consumed).toBe(recorded.exchanges.length)
    expect(result.writes).toEqual([])
    expect(result.enrolled).toBe(false)
    expect(result.rootRevoked).toBe(true)
    expect(shown).toEqual([])
  })

  it('the recorded enrolment of an already enrolled entity is a 200 with no data and a warning, not an error', async () => {
    const recorded = await recording('recovered-root-run')
    const answer = recorded.exchanges.find(exchange => exchange.path === 'identity/mfa/method/totp/admin-generate')
    expect(answer?.status).toBe(200)
    expect((answer?.body as {data: unknown}).data).toBeNull()
    expect(JSON.stringify((answer?.body as {warnings: unknown}).warnings)).toMatch(/already has a secret/i)
  })
})
