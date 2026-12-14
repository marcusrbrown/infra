import type {CiSet, Exchange} from './record-openbao'

import {describe, expect, it} from 'bun:test'

import {applyConfiguration, loadConfiguration, revokeRootToken} from '../configure'
import {FakeOpenBao} from './fake-openbao'
import {withCiSet} from './record-openbao'

// The stand-in must answer the apply's questions the way the real OpenBao 2.7.3 did when it was recorded
// (`openbao/*.json`): the same sequence of requests with the same statuses, and, for the answers whose shape the apply
// reads, the same set of fields. Without this the stand-in drifts, and every other test passes against a store that
// does not exist.

interface Recording {
  kind: 'root' | 'operator'
  host: string
  exchanges: Exchange[]
}

const recording = async (name: string): Promise<Recording> =>
  (await Bun.file(new URL(`openbao/${name}.json`, import.meta.url)).json()) as Recording

const config = loadConfiguration()

/** Paths whose answers carry fields the apply compares or reads, so their field sets must match. */
const SHAPED = [
  /^auth\/oidc\/config$/,
  /^auth\/oidc\/role\/operator$/,
  /^auth\/github-actions\/config$/,
  /^auth\/github-actions\/role\/:name$/,
  /^identity\/mfa\/method\/totp(?:\/:id)?$/,
  /^identity\/mfa\/login-enforcement\/oidc-operator$/,
  /^identity\/entity(?:\/name\/operator)?$/,
  /^identity\/lookup\/entity$/,
  /^identity\/entity-alias$/,
  /^identity\/mfa\/method\/totp\/admin-generate$/,
  /^ssh\/config\/ca$/,
  /^ssh\/roles\/(?:operator|status)$/,
  /^auth\/token\/roles\/(?:status|snapshot)$/,
  /^auth\/token\/lookup-self$/,
  /^kv\/data\/config\/hosts$/,
]

const normalise = (path: string): string =>
  path
    .replace(/^(identity\/mfa\/method\/totp)\/[\da-f-]{36}$/, '$1/:id')
    .replace(/^(auth\/github-actions\/role)\/[^/]+$/, '$1/:name')

const fieldsOf = (body: unknown): string[] | null => {
  const data = (body as {data?: unknown} | null)?.data
  return typeof data === 'object' && data !== null ? Object.keys(data).toSorted() : null
}

const warnsOf = (body: unknown): number => {
  const warnings = (body as {warnings?: unknown} | null)?.warnings
  return Array.isArray(warnings) ? warnings.length : 0
}

interface Seen {
  method: string
  path: string
  status: number
  body: unknown
}

function watched(fake: FakeOpenBao): {api: FakeOpenBao['api']; seen: Seen[]} {
  const seen: Seen[] = []
  const api: FakeOpenBao['api'] = async (method, path, body) => {
    const reply = await fake.api(method, path, body)
    seen.push({method, path, status: reply.status, body: reply.body})
    return reply
  }
  return {api, seen}
}

async function applyOn(
  fake: FakeOpenBao,
  kind: 'root' | 'operator',
  reenrol = false,
  ci: CiSet = 'none',
): Promise<Seen[]> {
  const {api, seen} = watched(fake)
  fake.issue(kind)
  await applyConfiguration(
    withCiSet(config, ci),
    {host: 'vault.localtest.example', oidcClientSecret: 'x'.repeat(40), reenrol},
    kind,
    {
      api,
      log: () => {},
      showEnrolment: () => {},
      enrolmentTerminal: true,
    },
  )
  return seen
}

function expectSameAnswers(seen: Seen[], recorded: Exchange[]): void {
  expect(seen.map(entry => `${entry.method} ${normalise(entry.path)} ${entry.status}`)).toEqual(
    recorded.map(entry => `${entry.method} ${normalise(entry.path)} ${entry.status}`),
  )
  seen.forEach((entry, index) => {
    const real = recorded[index]
    if (real === undefined || !SHAPED.some(pattern => pattern.test(normalise(entry.path)))) return
    const where = `${entry.method} ${entry.path}`
    expect(fieldsOf(entry.body), where).toEqual(fieldsOf(real.body))
    expect(warnsOf(entry.body), `${where} warnings`).toBe(warnsOf(real.body))
  })
}

describe('the stand-in answers like the recorded OpenBao 2.7.3', () => {
  it('on the first root run, a fresh store', async () => {
    expectSameAnswers(await applyOn(new FakeOpenBao(), 'root'), (await recording('first-root-run')).exchanges)
  })

  it('on an operator run against a configured store', async () => {
    const fake = new FakeOpenBao()
    await applyOn(fake, 'root')
    expectSameAnswers(await applyOn(fake, 'operator'), (await recording('operator-run')).exchanges)
  })

  it('on a recovered root token against a configured store', async () => {
    const fake = new FakeOpenBao()
    await applyOn(fake, 'root')
    expectSameAnswers(await applyOn(fake, 'root'), (await recording('recovered-root-run')).exchanges)
  })

  it('on --reenrol against a configured store', async () => {
    const fake = new FakeOpenBao()
    await applyOn(fake, 'root')
    expectSameAnswers(await applyOn(fake, 'root', true), (await recording('reenrol-run')).exchanges)
  })

  it('on an operator run that brings a CI role, reads it back unchanged, and then deletes it', async () => {
    const fake = new FakeOpenBao()
    await applyOn(fake, 'root')
    expectSameAnswers(await applyOn(fake, 'operator', false, 'sample'), (await recording('ci-role-run')).exchanges)
    expectSameAnswers(await applyOn(fake, 'operator', false, 'sample'), (await recording('ci-role-rerun')).exchanges)
    expectSameAnswers(await applyOn(fake, 'operator'), (await recording('ci-role-removed-run')).exchanges)
  })

  it('on a rerun of the root revocation with the same token, which the store now answers 403 for', async () => {
    const fake = new FakeOpenBao()
    await applyOn(fake, 'root')
    fake.issue('root')
    await revokeRootToken(fake.api, () => {})
    const {api, seen} = watched(fake)
    await expect(revokeRootToken(api, () => {})).rejects.toThrow('the supplied token was rejected (HTTP 403)')
    expectSameAnswers(seen, (await recording('revoke-root-rerun')).exchanges)
  })

  it('on the separate root revocation', async () => {
    const fake = new FakeOpenBao()
    await applyOn(fake, 'root')
    const {api, seen} = watched(fake)
    fake.issue('root')
    await revokeRootToken(api, () => {})
    expectSameAnswers(seen, (await recording('revoke-root-run')).exchanges)
  })
})
