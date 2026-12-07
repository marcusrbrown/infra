import {describe, expect, it} from 'bun:test'

import {readOidcClientSecret, readRestoreUuid, readStackSecrets, validateStackSecrets} from './inputs'

const GOOD = {
  VAULT_DEX_GITHUB_CLIENT_ID: 'Iv1.testclientid0001',
  VAULT_DEX_GITHUB_CLIENT_SECRET: 'github-secret-value-0000000000000000',
  VAULT_OIDC_CLIENT_SECRET: 'oidc-secret-value-1111111111111111',
}

const message = (run: () => unknown): string => {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return ''
}

describe('readStackSecrets', () => {
  it('returns the three secrets, trimmed', () => {
    expect(readStackSecrets({...GOOD, VAULT_OIDC_CLIENT_SECRET: `  ${GOOD.VAULT_OIDC_CLIENT_SECRET}\n`})).toEqual({
      githubClientId: GOOD.VAULT_DEX_GITHUB_CLIENT_ID,
      githubClientSecret: GOOD.VAULT_DEX_GITHUB_CLIENT_SECRET,
      oidcClientSecret: GOOD.VAULT_OIDC_CLIENT_SECRET,
    })
  })

  it('accepts base64 padding: = is literal in a compose .env value, so it is a safe character', () => {
    const padded = 'YmFzZTY0LXBhZGRlZC1zZWNyZXQtMDAwMDAwMDA='
    expect(readStackSecrets({...GOOD, VAULT_OIDC_CLIENT_SECRET: padded}).oidcClientSecret).toBe(padded)
    expect(readStackSecrets({...GOOD, VAULT_OIDC_CLIENT_SECRET: `${padded}=`}).oidcClientSecret).toBe(`${padded}=`)
  })

  it('refuses what compose would interpolate or the shell would split, naming the input and never the value', () => {
    for (const bad of [
      'dollar$0000000000000000000000000',
      'new\nline0000000000000000000000',
      'has space 000000000000000000000',
      'quote"00000000000000000000000000',
      "single'0000000000000000000000000",
      'back`tick0000000000000000000000',
      'hash#0000000000000000000000000000',
      String.raw`back\slash00000000000000000000`,
    ]) {
      const text = message(() => readStackSecrets({...GOOD, VAULT_OIDC_CLIENT_SECRET: bad}))
      expect(text, JSON.stringify(bad)).toContain('VAULT_OIDC_CLIENT_SECRET')
      expect(text, JSON.stringify(bad)).not.toContain(bad)
    }
  })

  it('names a missing input, and enforces each length floor and ceiling', () => {
    expect(message(() => readStackSecrets({...GOOD, VAULT_DEX_GITHUB_CLIENT_ID: ''}))).toContain(
      'VAULT_DEX_GITHUB_CLIENT_ID is required',
    )
    expect(message(() => readStackSecrets({...GOOD, VAULT_OIDC_CLIENT_SECRET: 'short'}))).toContain(
      'VAULT_OIDC_CLIENT_SECRET must be 32 to 128 characters',
    )
    expect(message(() => readStackSecrets({...GOOD, VAULT_DEX_GITHUB_CLIENT_ID: 'x'.repeat(65)}))).toContain(
      'VAULT_DEX_GITHUB_CLIENT_ID must be 8 to 64 characters',
    )
  })
})

describe('validateStackSecrets', () => {
  const secrets = readStackSecrets(GOOD)

  it('returns values it accepts, unchanged', () => {
    expect(validateStackSecrets(secrets)).toEqual(secrets)
  })

  it('applies the same rules to values already read, and does not trim: what it checks is what is written', () => {
    expect(
      message(() => validateStackSecrets({...secrets, oidcClientSecret: `${secrets.oidcClientSecret}\n`})),
    ).toContain('VAULT_OIDC_CLIENT_SECRET')
    expect(message(() => validateStackSecrets({...secrets, githubClientSecret: 'dollar$00000000000000000'}))).toContain(
      'VAULT_DEX_GITHUB_CLIENT_SECRET',
    )
    expect(message(() => validateStackSecrets({...secrets, githubClientId: ''}))).toContain(
      'VAULT_DEX_GITHUB_CLIENT_ID is required',
    )
  })
})

describe('readOidcClientSecret', () => {
  it('returns the trimmed secret, and undefined when it is unset or blank', () => {
    expect(readOidcClientSecret({VAULT_OIDC_CLIENT_SECRET: `  ${GOOD.VAULT_OIDC_CLIENT_SECRET}\n`})).toBe(
      GOOD.VAULT_OIDC_CLIENT_SECRET,
    )
    expect(readOidcClientSecret({})).toBeUndefined()
    expect(readOidcClientSecret({VAULT_OIDC_CLIENT_SECRET: '  '})).toBeUndefined()
  })

  it('applies the same rules as the deploy, naming the input and never the value', () => {
    for (const bad of ['short', 'has space 000000000000000000000000000', 'dollar$00000000000000000000000000000']) {
      const text = message(() => readOidcClientSecret({VAULT_OIDC_CLIENT_SECRET: bad}))
      expect(text, bad).toContain('VAULT_OIDC_CLIENT_SECRET')
      expect(text, bad).not.toContain(bad)
    }
  })
})

describe('readRestoreUuid', () => {
  const UUID = '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'

  it('is undefined only when unset', () => {
    expect(readRestoreUuid({})).toBeUndefined()
    expect(readRestoreUuid({VAULT_RESTORE_UUID: undefined})).toBeUndefined()
  })

  it('refuses a variable that is set but empty or blank, rather than falling back to a first install', () => {
    for (const blank of ['', ' ', ' \n\t']) {
      expect(
        message(() => readRestoreUuid({VAULT_RESTORE_UUID: blank})),
        JSON.stringify(blank),
      ).toContain('VAULT_RESTORE_UUID')
    }
  })

  it('returns a filesystem UUID trimmed and lower-cased, as blkid prints it', () => {
    expect(readRestoreUuid({VAULT_RESTORE_UUID: `  ${UUID.toUpperCase()}\n`})).toBe(UUID)
  })

  it('refuses anything else, naming the input and never its value', () => {
    for (const bad of [
      'not-a-uuid',
      UUID.slice(1),
      `${UUID}0`,
      `${UUID}\nextra`,
      UUID.replaceAll('-', ''),
      'zzzzzzzz-4b5a-4c6d-8e7f-0123456789ab',
      `$(touch /tmp/x)${UUID}`,
    ]) {
      const text = message(() => readRestoreUuid({VAULT_RESTORE_UUID: bad}))
      expect(text, JSON.stringify(bad)).toContain('VAULT_RESTORE_UUID')
      expect(text, JSON.stringify(bad)).not.toContain(bad.trim().slice(0, 12))
    }
  })
})
