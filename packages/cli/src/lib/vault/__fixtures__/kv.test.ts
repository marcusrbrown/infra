import {describe, expect, it} from 'bun:test'

import {fakeKv} from './kv'

// The KV stand-in held to what a real OpenBao answered (`openbao/kv-cas.json`, made by `record-kv.ts` on a local
// store). Each recorded request is replayed against the stand-in in order, and the status, the errors, the version and
// the shape of the data must be the recorded ones. A change to the stand-in that the real store would not make fails here.
// Record again with `record-kv.ts` (its header says how) when the OpenBao pin moves.

interface Exchange {
  method: string
  path: string
  request?: {options?: {cas?: unknown}; data?: Record<string, unknown>}
  status: number
  body: {errors?: string[]; data?: Record<string, unknown>}
}

const recording = (await Bun.file(new URL('openbao/kv-cas.json', import.meta.url)).json()) as {
  openbao: string
  exchanges: Exchange[]
}

describe('the KV stand-in against a recorded OpenBao', () => {
  it('names the OpenBao it was recorded against and holds the cas cases the write API depends on', () => {
    expect(recording.openbao).toMatch(/^\d+\.\d+\.\d+$/)
    const statuses = recording.exchanges.map(exchange => `${exchange.method} ${exchange.status}`)
    expect(statuses).toEqual([
      'GET 404',
      'PUT 200',
      'PUT 400',
      'GET 200',
      'PUT 200',
      'PUT 400',
      'PUT 400',
      'PUT 400',
      'GET 404',
      'PUT 400',
      'PUT 403',
      'DELETE 403',
      'GET 200',
    ])
    const refusals = recording.exchanges
      .filter(exchange => exchange.status === 400)
      .map(exchange => exchange.body.errors)
    expect(refusals).toEqual([
      ['check-and-set parameter did not match the current version'],
      ['check-and-set parameter did not match the current version'],
      ['check-and-set parameter did not match the current version'],
      ['check-and-set parameter did not match the current version'],
      ['error parsing check-and-set parameter'],
    ])
  })

  it('answers every recorded request with the recorded status, errors, version and data shape', async () => {
    const kv = fakeKv({denied: ['umami/undeclared']})
    for (const [index, exchange] of recording.exchanges.entries()) {
      const url = `https://vault.example.test/v1/${exchange.path}`
      const response = await kv.fetch(url, {
        method: exchange.method,
        ...(exchange.request === undefined ? {} : {body: JSON.stringify(exchange.request)}),
      })
      const text = await response.text()
      const body = (text === '' ? {} : JSON.parse(text)) as Exchange['body']
      const label = `#${index} ${exchange.method} ${exchange.path}`
      expect([label, response.status]).toEqual([label, exchange.status])
      if (exchange.body.errors !== undefined) expect([label, body.errors]).toEqual([label, exchange.body.errors])
      const recorded = exchange.body.data
      if (recorded !== undefined) {
        const data = body.data ?? {}
        expect([label, Object.keys(data).toSorted()]).toEqual([label, Object.keys(recorded).toSorted()])
        if ('version' in recorded) expect([label, data.version]).toEqual([label, recorded.version])
        if ('data' in recorded) {
          expect([label, data.data]).toEqual([label, recorded.data])
          const metadata = data.metadata as Record<string, unknown>
          const recordedMetadata = recorded.metadata as Record<string, unknown>
          expect([label, Object.keys(metadata).toSorted()]).toEqual([label, Object.keys(recordedMetadata).toSorted()])
          expect([label, metadata.version]).toEqual([label, recordedMetadata.version])
        }
      }
    }
  })
})
