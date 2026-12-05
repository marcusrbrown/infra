import {describe, expect, it} from 'bun:test'

import {fakeStore, unreachableFetch} from './__fixtures__/fakes'
import {isInvalidAccessor, revokeAccessor, revokeConfirmed} from './accessors'
import {createTransport, type VaultMethod} from './client'

const GONE_BODY = {errors: ['1 error occurred:\n\t* invalid accessor\n\n']}

describe('revokeConfirmed', () => {
  it.each([[200], [201], [202], [204]])('treats HTTP %d as confirmed', status => {
    expect(revokeConfirmed({kind: 'reply', status, body: null})).toEqual({confirmed: true, state: 'revoked'})
  })

  it('treats a 400 that says "invalid accessor" as already gone, which is confirmed', () => {
    expect(revokeConfirmed({kind: 'reply', status: 400, body: GONE_BODY})).toEqual({confirmed: true, state: 'gone'})
  })

  it.each([
    ['a 400 with another error', {kind: 'reply', status: 400, body: {errors: ['something else']}}],
    ['a 400 with no body', {kind: 'reply', status: 400, body: null}],
    ['a 404', {kind: 'reply', status: 404, body: GONE_BODY}],
    ['a 403', {kind: 'reply', status: 403, body: null}],
    ['a 500', {kind: 'reply', status: 500, body: null}],
    ['an unreachable store', {kind: 'unreachable'}],
  ] as const)('does not confirm %s', (_name, reply) => {
    expect(revokeConfirmed(reply).confirmed).toBe(false)
  })

  it('does not confirm an invalid-accessor body on a status other than 400', () => {
    expect(revokeConfirmed({kind: 'reply', status: 500, body: GONE_BODY}).confirmed).toBe(false)
  })
})

describe('isInvalidAccessor', () => {
  it('reads only the errors list', () => {
    expect(isInvalidAccessor(GONE_BODY)).toBe(true)
    expect(isInvalidAccessor({errors: []})).toBe(false)
    expect(isInvalidAccessor({data: {note: 'invalid accessor'}})).toBe(false)
    expect(isInvalidAccessor(null)).toBe(false)
    expect(isInvalidAccessor('invalid accessor')).toBe(false)
  })
})

describe('revokeAccessor', () => {
  it('posts the accessor and applies the rule', async () => {
    const store = fakeStore({'POST auth/token/revoke-accessor': {status: 400, body: GONE_BODY}})
    const request = createTransport({origin: 'https://vault.example.test', fetch: store.fetch})
    const api = (method: VaultMethod, path: string, body?: unknown) => request(method, path, {token: 't', body})
    expect(await revokeAccessor(api, 'acc-1')).toEqual({confirmed: true, state: 'gone'})
    expect(store.calls[0]).toMatchObject({path: 'auth/token/revoke-accessor', body: {accessor: 'acc-1'}})
  })

  it('does not confirm when the store cannot be reached', async () => {
    const request = createTransport({origin: 'https://vault.example.test', fetch: unreachableFetch})
    const api = (method: VaultMethod, path: string, body?: unknown) => request(method, path, {token: 't', body})
    expect((await revokeAccessor(api, 'acc-1')).confirmed).toBe(false)
  })
})
