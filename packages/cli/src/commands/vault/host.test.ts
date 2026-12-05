import {describe, expect, it} from 'bun:test'

import {resolveVaultHost, resolveVaultOrigin, validateVaultHost, VAULT_DEFAULT_HOST} from './host'

describe('validateVaultHost', () => {
  it('accepts a lower-case DNS name and returns it unchanged', () => {
    expect(validateVaultHost('vault.fro.bot')).toBe('vault.fro.bot')
  })

  it('rejects an empty value, a value ssh or a URL would misread, and an address, without echoing it', () => {
    for (const bad of [
      '',
      '-oProxyCommand=x',
      'vault.fro.bot/x',
      'vault.fro.bot:8200',
      'a b.c',
      'localhost',
      '10.0.0.1',
    ]) {
      let message = ''
      try {
        validateVaultHost(bad)
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message, bad).toContain('VAULT_HOST')
      if (bad !== '') expect(message, bad).not.toContain(bad)
    }
  })
})

describe('resolveVaultHost and resolveVaultOrigin', () => {
  it('default to the public name', () => {
    expect(resolveVaultHost({})).toBe(VAULT_DEFAULT_HOST)
    expect(resolveVaultOrigin({})).toBe(`https://${VAULT_DEFAULT_HOST}`)
  })

  it('take VAULT_HOST when it is set, and treat an empty value as unset', () => {
    expect(resolveVaultOrigin({VAULT_HOST: 'vault.example.test'})).toBe('https://vault.example.test')
    expect(resolveVaultOrigin({VAULT_HOST: '  '})).toBe(`https://${VAULT_DEFAULT_HOST}`)
  })

  it('refuse an invalid VAULT_HOST instead of falling back to the default', () => {
    expect(() => resolveVaultOrigin({VAULT_HOST: '-oProxyCommand=x'})).toThrow('VAULT_HOST')
  })

  it('always builds an https origin', () => {
    expect(resolveVaultOrigin({VAULT_HOST: 'vault.example.test'})).toStartWith('https://')
  })
})

describe('the copy of apps/vault/src/host.ts', () => {
  it('agrees with the app on the default name and on what a valid host is', async () => {
    const app: {
      VAULT_DEFAULT_HOST: string
      validateVaultHost: (host: string) => string
    } = await import('../../../../../apps/vault/src/host')

    expect(VAULT_DEFAULT_HOST).toBe(app.VAULT_DEFAULT_HOST)
    const corpus = [
      'vault.fro.bot',
      'a.b',
      'vault-1.fro.bot',
      '',
      '-x.fro.bot',
      'vault',
      '1.2.3.4',
      'Vault.fro.bot',
      'vault_x.fro.bot',
      `${'a'.repeat(250)}.bot`,
      'vault.fro.bot.',
    ]
    for (const candidate of corpus) {
      const cli = (() => {
        try {
          return validateVaultHost(candidate)
        } catch {
          return undefined
        }
      })()
      const appResult = (() => {
        try {
          return app.validateVaultHost(candidate)
        } catch {
          return undefined
        }
      })()
      expect(cli, JSON.stringify(candidate)).toBe(appResult)
    }
  })
})
