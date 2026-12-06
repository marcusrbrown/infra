import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {certFixture} from '../../lib/__fixtures__/cert-access'
import {createCapturedCtx} from '../../lib/mcp-ctx-fixture'
import {recordingSpawn} from './__fixtures__/remote-fixture'
import {tracesIngestHoldAction, tracesIngestOpenAction, tracesIngestStatusAction} from './ingest'
import {tracesReaderAddAction, tracesReaderListAction, tracesReaderRevokeAction} from './reader'
import {
  tracesReaderBackendGrafanaAction,
  tracesReaderBackendLangfuseAction,
  tracesReaderBackendStatusAction,
} from './reader-backend'
import {tracesSenderAddAction, tracesSenderListAction, tracesSenderRevokeAction} from './sender'

/**
 * Every traces command that reaches the host as the operator names itself in the Touch ID prompt, so the operator can
 * see which command is asking. Each call below fails fast on a spawner that answers 1; only the prompt is under test.
 */

let fixture: ReturnType<typeof certFixture>
let savedHost: string | undefined
beforeEach(() => {
  fixture = certFixture('traces')
  savedHost = process.env.TRACES_HOST
  process.env.TRACES_HOST = 'traces.example.invalid'
})
afterEach(() => {
  fixture.dispose()
  if (savedHost === undefined) delete process.env.TRACES_HOST
  else process.env.TRACES_HOST = savedHost
})

const failing = () => recordingSpawn(() => ({exitCode: 1}))

type Runner = (deps: {spawn: ReturnType<typeof failing>['spawn']; access: typeof fixture.access}) => Promise<void>
const ctxOf = () => createCapturedCtx().ctx

const cases: [string, Runner][] = [
  ['traces ingest hold', deps => tracesIngestHoldAction({}, ctxOf(), deps)],
  ['traces ingest open', deps => tracesIngestOpenAction({}, ctxOf(), deps)],
  ['traces ingest status', deps => tracesIngestStatusAction({}, ctxOf(), deps)],
  ['traces reader add', deps => tracesReaderAddAction('consumer', {}, ctxOf(), deps)],
  ['traces reader list', deps => tracesReaderListAction({}, ctxOf(), deps)],
  ['traces reader revoke', deps => tracesReaderRevokeAction(undefined, undefined, {all: true}, ctxOf(), deps)],
  [
    'traces reader backend langfuse',
    deps => tracesReaderBackendLangfuseAction({confirmOldRevoked: true}, ctxOf(), deps),
  ],
  ['traces reader backend grafana', deps => tracesReaderBackendGrafanaAction({}, ctxOf(), deps)],
  ['traces reader backend status', deps => tracesReaderBackendStatusAction({}, ctxOf(), deps)],
  ['traces sender add', deps => tracesSenderAddAction('workstation', {print: true}, ctxOf(), deps)],
  ['traces sender list', deps => tracesSenderListAction({}, ctxOf(), deps)],
  ['traces sender revoke', deps => tracesSenderRevokeAction(undefined, undefined, {all: true}, ctxOf(), deps)],
]

describe.each(cases)('%s with the traces flag on', (command, run) => {
  it('asks Touch ID once and names itself, and removes the key', async () => {
    const {spawn} = failing()
    try {
      await run({spawn, access: fixture.access})
    } catch {
      // The actions end the process on failure; only the prompt is under test.
    }
    expect(fixture.session.reasons).toEqual([command])
    expect(fixture.store.calls.map(call => call.path)).toEqual(['ssh/sign/operator'])
    expect(fixture.leftovers()).toEqual([])
  })
})
