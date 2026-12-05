import {describe, expect, it} from 'bun:test'

import {fakeStore, unreachableFetch} from './__fixtures__/fakes'
import {createTransport} from './client'
import {signCertificate} from './ssh-cert'

const KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl infra-test`
const CERT = 'ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t'

function apiFor(fetch: Parameters<typeof createTransport>[0]['fetch']) {
  const request = createTransport({origin: 'https://vault.example.test', fetch})
  return (method: 'POST', path: string, body?: unknown) => request(method, path, {token: 'tok', body})
}

describe('signCertificate', () => {
  it('sends only the public key, and returns the certificate with a final newline', async () => {
    const store = fakeStore({
      'POST ssh/sign/status': {status: 200, body: {data: {signed_key: CERT, serial_number: '1'}}},
    })
    const result = await signCertificate(apiFor(store.fetch), 'status', KEY)
    expect(result).toEqual({ok: true, certificate: `${CERT}\n`})
    // No ttl, key_id, principals, extensions or critical options: the status policy denies every one of them.
    expect(store.calls[0]?.body).toEqual({public_key: KEY})
  })

  it('signs through the operator role the same way', async () => {
    const store = fakeStore({'POST ssh/sign/operator': {status: 200, body: {data: {signed_key: CERT}}}})
    expect((await signCertificate(apiFor(store.fetch), 'operator', KEY)).ok).toBe(true)
    expect(store.calls[0]?.path).toBe('ssh/sign/operator')
  })

  it('maps a refusal and a lost connection to distinct reasons', async () => {
    const denied = fakeStore({'POST ssh/sign/status': {status: 403}})
    expect(await signCertificate(apiFor(denied.fetch), 'status', KEY)).toEqual({ok: false, reason: 'denied'})
    expect(await signCertificate(apiFor(unreachableFetch), 'status', KEY)).toEqual({ok: false, reason: 'unreachable'})
  })

  it('refuses an answer that is not an ed25519 user certificate', async () => {
    const store = fakeStore({'POST ssh/sign/status': {status: 200, body: {data: {signed_key: 'ssh-rsa AAAA'}}}})
    expect(await signCertificate(apiFor(store.fetch), 'status', KEY)).toEqual({ok: false, reason: 'unexpected'})
  })

  it('refuses a public key that is not a single ed25519 line, before any request', async () => {
    const store = fakeStore({})
    for (const bad of ['', 'ssh-rsa AAAA', `${KEY}\nssh-ed25519 AAAA`, 'PRIVATE KEY']) {
      expect(await signCertificate(apiFor(store.fetch), 'status', bad)).toEqual({ok: false, reason: 'invalid-key'})
    }
    expect(store.calls).toEqual([])
  })
})
