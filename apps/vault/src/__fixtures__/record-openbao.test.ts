import {describe, expect, it} from 'bun:test'

import {RECORDED_SEED, scrub} from './record-openbao'

describe('scrub', () => {
  it('removes a token wherever it appears, including the `id` of a lookup', () => {
    const body = {
      auth: {client_token: 's.AAAAAAAAAAAAAAAAAAAAAAAA', accessor: 'ZZZZZZZZZZZZZZZZZZZZZZZZ'},
      data: {id: 's.BBBBBBBBBBBBBBBBBBBBBBBB', accessor: 'YYYYYYYYYYYYYYYYYYYYYYYY', policies: ['root']},
    }
    const text = JSON.stringify(scrub(body, 'auth/token/lookup-self'))
    expect(text).not.toMatch(/s\.[A-Za-z0-9]{20}/)
    expect(text).not.toContain('ZZZZZZZZ')
    expect(text).not.toContain('YYYYYYYY')
    expect(text).toContain('root')
  })

  it('keeps the accessor of a mount, which is not a credential', () => {
    expect(JSON.stringify(scrub({'oidc/': {accessor: 'auth_oidc_5288c738'}}, 'sys/auth'))).toContain(
      'auth_oidc_5288c738',
    )
  })

  it('replaces the TOTP seed in an otpauth URL and drops the barcode', () => {
    const scrubbed = scrub(
      {data: {url: 'otpauth://totp/infra:e?algorithm=SHA1&secret=REALSEEDREALSEED&period=30', barcode: 'iVBOR'}},
      'identity/mfa/method/totp/admin-generate',
    )
    const text = JSON.stringify(scrubbed)
    expect(text).not.toContain('REALSEED')
    expect(text).toContain(`secret=${RECORDED_SEED}`)
    expect(text).not.toContain('iVBOR')
  })

  it('removes the OIDC client secret', () => {
    expect(JSON.stringify(scrub({oidc_client_secret: 'hunter2-hunter2'}, 'auth/oidc/config'))).not.toContain('hunter2')
  })
})
