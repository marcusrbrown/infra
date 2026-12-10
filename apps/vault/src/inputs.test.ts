import {describe, expect, it} from 'bun:test'

import {
  readDropletName,
  readFirewallName,
  readOidcClientSecret,
  readRestoreUuid,
  readStackSecrets,
  rehearsalMode,
  validateDropletName,
  validateFirewallName,
  validateStackSecrets,
} from './inputs'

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

describe('the rehearsal name overrides (VAULT_DROPLET_NAME, VAULT_FIREWALL_NAME)', () => {
  const RESTORE = {VAULT_RESTORE_UUID: '0f8c1d2e-4b5a-4c6d-8e7f-0123456789ab'}
  const readers = [
    {variable: 'VAULT_DROPLET_NAME', read: readDropletName, fallback: 'vault'},
    {variable: 'VAULT_FIREWALL_NAME', read: readFirewallName, fallback: 'vault-fw'},
  ] as const

  it('default to the production names when unset, with or without a restore', () => {
    for (const {read, fallback} of readers) {
      expect(read({})).toBe(fallback)
      expect(read({...RESTORE})).toBe(fallback)
    }
  })

  it('take a rehearsal name, trimmed, only when VAULT_RESTORE_UUID is set', () => {
    for (const {variable, read} of readers) {
      expect(read({...RESTORE, [variable]: '  vault-rehearsal-20261209\n'})).toBe('vault-rehearsal-20261209')
      const text = message(() => read({[variable]: 'vault-rehearsal-20261209'}))
      expect(text, variable).toContain(variable)
      expect(text, variable).toContain('VAULT_RESTORE_UUID')
      expect(text, variable).not.toContain('rehearsal-20261209')
    }
  })

  it('refuse a variable that is set but empty or blank, with or without a restore', () => {
    for (const {variable, read} of readers) {
      for (const blank of ['', ' ', ' \n\t']) {
        expect(
          message(() => read({...RESTORE, [variable]: blank})),
          `${variable} ${JSON.stringify(blank)}`,
        ).toContain(variable)
        expect(
          message(() => read({[variable]: blank})),
          `${variable} ${JSON.stringify(blank)}`,
        ).toContain(variable)
      }
    }
  })

  it('refuse a name that equals a production name', () => {
    for (const {variable, read} of readers) {
      for (const production of ['vault', 'vault-fw']) {
        expect(
          message(() => read({...RESTORE, [variable]: production})),
          `${variable} ${production}`,
        ).toContain(variable)
      }
    }
  })

  it('refuse a name outside vault-<words>, without echoing it', () => {
    for (const {variable, read} of readers) {
      for (const bad of [
        'traces-rehearsal',
        'Vault-Rehearsal',
        'vault-',
        'vault--x',
        'vault-x-',
        'vault_x',
        'vault-x y',
        '-oProxyCommand=secret-looking-value',
        `vault-${'a'.repeat(60)}`,
      ]) {
        const text = message(() => read({...RESTORE, [variable]: bad}))
        expect(text, `${variable} ${bad}`).toContain(variable)
      }
      // The short names are substrings of the message's own pattern text; a long value must not appear in it.
      expect(message(() => read({...RESTORE, [variable]: '-oProxyCommand=secret-looking-value'}))).not.toContain(
        'secret-looking-value',
      )
    }
  })

  it('keep the droplet name out of the data-volume family; the firewall name is not restricted that way', () => {
    expect(message(() => readDropletName({...RESTORE, VAULT_DROPLET_NAME: 'vault-data-rehearsal'}))).toContain(
      'VAULT_DROPLET_NAME',
    )
    expect(readFirewallName({...RESTORE, VAULT_FIREWALL_NAME: 'vault-data-fw'})).toBe('vault-data-fw')
  })

  it('validate an input value the same way, and let a production name through only as the default', () => {
    expect(validateDropletName('vault', false)).toBe('vault')
    expect(validateFirewallName('vault-fw', false)).toBe('vault-fw')
    expect(validateDropletName('vault-rehearsal', true)).toBe('vault-rehearsal')
    expect(message(() => validateDropletName('vault-rehearsal', false))).toContain('VAULT_RESTORE_UUID')
    expect(message(() => validateFirewallName('vault-fw-rehearsal', false))).toContain('VAULT_RESTORE_UUID')
    expect(message(() => validateDropletName('vault-fw', true))).toContain('VAULT_DROPLET_NAME')
    expect(message(() => validateFirewallName('vault', true))).toContain('VAULT_FIREWALL_NAME')
  })
})

describe('the override names read the restore UUID with the same parser as provisioning', () => {
  it('refuse a blank or malformed VAULT_RESTORE_UUID before honouring a name', () => {
    for (const uuid of ['', ' ', 'nope', '0f8c1d2e-4b5a-4c6d-8e7f-0123456789a']) {
      for (const read of [readDropletName, readFirewallName]) {
        const variable = read === readDropletName ? 'VAULT_DROPLET_NAME' : 'VAULT_FIREWALL_NAME'
        const text = message(() => read({VAULT_RESTORE_UUID: uuid, [variable]: 'vault-rehearsal-20261209'}))
        expect(text, `${variable} ${JSON.stringify(uuid)}`).toContain('VAULT_RESTORE_UUID')
      }
    }
  })

  it('accept an upper-case UUID, as provisioning does', () => {
    expect(
      readDropletName({
        VAULT_RESTORE_UUID: '0F8C1D2E-4B5A-4C6D-8E7F-0123456789AB',
        VAULT_DROPLET_NAME: 'vault-rehearsal-20261209',
      }),
    ).toBe('vault-rehearsal-20261209')
  })
})

describe('rehearsalMode', () => {
  const PROD = {dropletName: 'vault', firewallName: 'vault-fw', volumeName: 'vault-data'}
  const ALL = {
    dropletName: 'vault-rehearsal-1',
    firewallName: 'vault-fw-rehearsal-1',
    volumeName: 'vault-data-rehearsal-1',
  }

  it('is off for a first install and for an ordinary restore, whatever the volume is named', () => {
    expect(rehearsalMode(PROD, false)).toBe(false)
    expect(rehearsalMode(PROD, true)).toBe(false)
    expect(rehearsalMode({...PROD, volumeName: 'vault-data-restore-20261206'}, true)).toBe(false)
  })

  it('needs the reserved volume prefix in rehearsal mode, and refuses it everywhere else', () => {
    const volume = (volumeName: string, names = ALL): string =>
      message(() => rehearsalMode({...names, volumeName}, true))
    // Rehearsal mode: a production rollback name, or the prefix without a word after it, is not a rehearsal volume.
    for (const bad of [
      'vault-data-restore-20261206',
      'vault-data-other',
      'vault-data-rehearsal',
      'vault-data-rehearsal-',
    ]) {
      const text = volume(bad)
      expect(text, bad).toContain('VAULT_DATA_VOLUME')
      expect(text, bad).toContain('vault-data-rehearsal-')
    }
    expect(volume('vault-data-rehearsal-20261209')).toBe('')
    // Not rehearsal mode (no droplet or firewall name): the prefix is refused, and the message names what is missing.
    for (const restore of [true, false]) {
      const text = message(() => rehearsalMode({...PROD, volumeName: 'vault-data-rehearsal-20261209'}, restore))
      expect(text, String(restore)).toContain('VAULT_DROPLET_NAME')
      expect(text, String(restore)).toContain('VAULT_FIREWALL_NAME')
    }
    expect(message(() => rehearsalMode({...PROD, volumeName: 'vault-data-restore-20261206'}, true))).toBe('')
  })

  it('is on when a restore carries a droplet or a firewall name, and then needs all three', () => {
    expect(rehearsalMode(ALL, true)).toBe(true)
    const refusal = (names: typeof PROD): string => message(() => rehearsalMode(names, true))
    expect(refusal({...ALL, firewallName: 'vault-fw'})).toContain('VAULT_FIREWALL_NAME')
    expect(refusal({...ALL, dropletName: 'vault'})).toContain('VAULT_DROPLET_NAME')
    expect(refusal({...ALL, volumeName: 'vault-data'})).toContain('VAULT_DATA_VOLUME')
    const all = refusal({...PROD, dropletName: ALL.dropletName})
    expect(all).toContain('VAULT_FIREWALL_NAME')
    expect(all).toContain('VAULT_DATA_VOLUME')
    expect(all).not.toContain('VAULT_DROPLET_NAME')
    expect(refusal({...PROD, firewallName: ALL.firewallName})).toContain('VAULT_DROPLET_NAME')
  })
})
