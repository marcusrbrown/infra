import type {LocalDeployRunDeps} from './local-deploy-run'

import {describe, expect, it} from 'bun:test'

import {getGatewayLocalDeployPlan} from '../commands/gateway/deploy'
import {runInputsUnset} from '../commands/vault/inputs'
import {NO_CERT_HOSTS} from './cert-hosts-fixture'
import {runLocalDeploy} from './local-deploy-run'
import {fakeSessionStore} from './vault/__fixtures__/fakes'
import {fakeKv} from './vault/__fixtures__/kv'
import {loadInputManifest} from './vault/input-manifest'

// The store-backed rollback of operator push, end to end over a fake store and a fake host:
//   1. all four VAPID values are stored, next to unrelated gateway fields;
//   2. `vault inputs unset` removes the four and nothing else;
//   3. a plain store-backed deploy now stops (the host still has the push files);
//   4. `gateway deploy --local --disable-push` removes them;
//   5. a plain store-backed deploy resolves push as off, is not stopped, and every other field is as it was.
// The script is a fake host that follows the deploy script's contract (apps/gateway/src/deploy.ts, tested there): it stops a
// store-backed deploy with empty push inputs while the host holds the files, unless --disable-push, and it refuses
// --disable-push while any push input is set.

const manifest = loadInputManifest()
const VAPID = [
  'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
  'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
] as const
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nabc\ndef\n-----END RSA PRIVATE KEY-----\n'

function storedGatewayRecord(): Record<string, unknown> {
  const record: Record<string, unknown> = {}
  for (const input of Object.values(manifest.inputs)) {
    if (input.record !== 'gateway/deploy') continue
    record[input.name] = /(?:DOMAIN|_HOST)$/.test(input.name) ? 'gateway.example.test' : `store-value-of-${input.name}`
  }
  // Unrelated fields the rollback must not touch: a multiline secret, a non-string value, and a name the manifest lacks.
  record.GH_APP_PRIVATE_KEY = PEM
  record.COUNTER = 41
  record.NOT_IN_THE_MANIFEST = 'kept-as-is'
  record.GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY = 'BDecoyPublicKey'
  record.GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY = 'decoyPrivateKey'
  record.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT = 'https://dashboard.example.test/privacy'
  record.GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION = '1'
  return record
}

function allRecords(): Record<string, Record<string, unknown>> {
  const records: Record<string, Record<string, unknown>> = {}
  for (const input of Object.values(manifest.inputs)) {
    if (input.record === null || input.record === 'gateway/deploy') continue
    ;(records[input.record] ??= {})[input.name] = /(?:DOMAIN|_HOST)$/.test(input.name)
      ? `${input.name.toLowerCase().replaceAll('_', '-')}.example.test`
      : `store-value-of-${input.name}`
  }
  records['gateway/deploy'] = storedGatewayRecord()
  return records
}

interface Run {
  argv: string[]
  env: Record<string, string>
  exitCode: number
}

function scenario() {
  const kv = fakeKv({records: allRecords()})
  const host = {hasPushFiles: true}
  const runs: Run[] = []
  const deps: LocalDeployRunDeps = {
    env: {
      PATH: '/usr/bin:/bin',
      HOME: '/home/operator',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      VAULT_HOST: 'vault.example.test',
    },
    fetch: kv.fetch,
    session: fakeSessionStore().store,
    flags: NO_CERT_HOSTS,
    spawn: (argv, options) => {
      const env = options.env as Record<string, string>
      const storeBacked = argv.includes('--store-backed')
      const disablePush = argv.includes('--disable-push')
      const pushEmpty = VAPID.every(name => (env[name] ?? '') === '')
      let exitCode = 0
      if (disablePush && !pushEmpty) exitCode = 1
      else if (storeBacked && !disablePush && pushEmpty && host.hasPushFiles) exitCode = 1
      else host.hasPushFiles = !pushEmpty
      runs.push({argv, env, exitCode})
      return {exited: Promise.resolve(exitCode)}
    },
  }
  const unset = () =>
    runInputsUnset(
      {names: VAPID},
      {env: {VAULT_HOST: 'vault.example.test'}, fetch: kv.fetch, session: fakeSessionStore().store, manifest},
    )
  return {kv, host, runs, deps, unset}
}

const ordinary = () => getGatewayLocalDeployPlan({forceRecreate: false})
const rollback = () => getGatewayLocalDeployPlan({forceRecreate: false, disablePush: true})

describe('the store-backed rollback of operator push', () => {
  it('unset, then --disable-push, then an ordinary redeploy that resolves push as off and is not stopped', async () => {
    const s = scenario()
    const before = structuredClone(s.kv.get('gateway/deploy')?.data)

    // 1. Control: with the four stored, an ordinary deploy carries them and keeps the host's files.
    await runLocalDeploy(ordinary(), s.deps)
    expect(VAPID.map(name => s.runs[0]?.env[name])).toEqual([
      'BDecoyPublicKey',
      'decoyPrivateKey',
      'https://dashboard.example.test/privacy',
      '1',
    ])
    expect(s.host.hasPushFiles).toBe(true)

    // 2. Unset the four. Nothing else in the record moves.
    const result = await s.unset()
    expect(result.ok).toBe(true)
    const after = s.kv.get('gateway/deploy')?.data ?? {}
    expect(Object.keys(after).filter(name => (VAPID as readonly string[]).includes(name))).toEqual([])
    const unrelated = Object.fromEntries(
      Object.entries(before ?? {}).filter(([name]) => !(VAPID as readonly string[]).includes(name)),
    )
    expect(after).toEqual(unrelated)
    expect(JSON.stringify(after)).toBe(JSON.stringify(unrelated))
    expect(after.GH_APP_PRIVATE_KEY).toBe(PEM)
    expect(after.COUNTER).toBe(41)

    // 3. An ordinary deploy now resolves push as off, and the host still has the files: it stops, and removes nothing.
    await expect(runLocalDeploy(ordinary(), s.deps)).rejects.toThrow('exit code 1')
    expect(VAPID.map(name => s.runs.at(-1)?.env[name])).toEqual(['', '', '', ''])
    expect(s.host.hasPushFiles).toBe(true)

    // 4. The deliberate rollback removes them.
    await runLocalDeploy(rollback(), s.deps)
    expect(s.runs.at(-1)?.argv.slice(-2)).toEqual(['--store-backed', '--disable-push'])
    expect(s.host.hasPushFiles).toBe(false)

    // 5. An ordinary redeploy is not stopped, push is off, and the record is still exactly what the unset left.
    await runLocalDeploy(ordinary(), s.deps)
    const last = s.runs.at(-1)
    expect(last?.exitCode).toBe(0)
    expect(last?.argv).toContain('--store-backed')
    expect(last?.argv).not.toContain('--disable-push')
    expect(VAPID.map(name => last?.env[name])).toEqual(['', '', '', ''])
    expect(s.kv.get('gateway/deploy')?.data).toEqual(unrelated)
    expect(JSON.stringify(s.kv.get('gateway/deploy')?.data)).toBe(JSON.stringify(unrelated))
    // The rest of the deploy's inputs still arrive as stored.
    expect(last?.env.GH_APP_PRIVATE_KEY).toBe(PEM)
  })

  it('--disable-push before the unset is refused before the child starts, while the store still holds a value', async () => {
    const s = scenario()
    await expect(runLocalDeploy(rollback(), s.deps)).rejects.toThrow('--disable-push')
    expect(s.runs).toEqual([])
    expect(s.host.hasPushFiles).toBe(true)
  })

  it('unsetting twice is safe: the second reports every input already absent and writes nothing', async () => {
    const s = scenario()
    await s.unset()
    const writes = s.kv.writes.length
    const again = await s.unset()
    expect(again.ok).toBe(true)
    expect(again.ok ? again.lines.join('\n') : '').toContain('already absent')
    expect(s.kv.writes).toHaveLength(writes)
  })
})
