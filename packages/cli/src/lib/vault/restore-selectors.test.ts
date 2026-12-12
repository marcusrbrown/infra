import {describe, expect, it} from 'bun:test'

import {
  rehearsalMode,
  validateDataVolumeName,
  validateDropletName,
  validateFirewallName,
  validateRestoreUuid,
} from '../../../../../apps/vault/src/inputs'
import {selectorEnv, takeRestoreSelectors} from './restore-selectors'

const UUID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'
const accepts = (args: string[]) => {
  const result = takeRestoreSelectors(args)
  return result.ok
}

describe('takeRestoreSelectors', () => {
  it('takes nothing from an argument list with no selector', () => {
    expect(takeRestoreSelectors(['--check'])).toEqual({ok: true, selectors: {}, rest: ['--check']})
  })

  it('maps the four flags to the four names the script reads, and leaves the other arguments alone', () => {
    const result = takeRestoreSelectors([
      '--check',
      '--restore-uuid',
      UUID.toUpperCase(),
      '--data-volume=vault-data-rehearsal-a1',
      '--droplet-name',
      'vault-rehearsal-a1',
      '--firewall-name',
      'vault-fw-rehearsal-a1',
    ])
    expect(result).toMatchObject({ok: true, rest: ['--check']})
    if (!result.ok) throw new Error('expected selectors')
    expect(selectorEnv(result.selectors)).toEqual({
      VAULT_RESTORE_UUID: UUID,
      VAULT_DATA_VOLUME: 'vault-data-rehearsal-a1',
      VAULT_DROPLET_NAME: 'vault-rehearsal-a1',
      VAULT_FIREWALL_NAME: 'vault-fw-rehearsal-a1',
    })
  })

  it('an ordinary restore needs the UUID alone, and may name a rollback volume', () => {
    expect(accepts(['--restore-uuid', UUID])).toBe(true)
    expect(accepts(['--restore-uuid', UUID, '--data-volume', 'vault-data-restore-2026'])).toBe(true)
    expect(accepts(['--restore-uuid', UUID, '--data-volume', 'vault-data'])).toBe(true)
  })

  describe('refuses before anything is spawned', () => {
    const REHEARSAL = [
      '--restore-uuid',
      UUID,
      '--data-volume',
      'vault-data-rehearsal-a1',
      '--droplet-name',
      'vault-rehearsal-a1',
      '--firewall-name',
      'vault-fw-rehearsal-a1',
    ]
    const without = (flag: string): string[] => {
      const index = REHEARSAL.indexOf(flag)
      return [...REHEARSAL.slice(0, index), ...REHEARSAL.slice(index + 2)]
    }

    it('accepts the complete rehearsal set', () => {
      expect(accepts(REHEARSAL)).toBe(true)
    })

    it.each(['--restore-uuid', '--data-volume', '--droplet-name', '--firewall-name'])(
      'a rehearsal set missing %s',
      flag => {
        const result = takeRestoreSelectors(without(flag))
        expect(result.ok).toBe(false)
        expect(String(result.ok ? '' : result.message)).toContain(flag)
      },
    )

    it('a droplet or firewall name alone, with no restore', () => {
      expect(accepts(['--droplet-name', 'vault-rehearsal-a1'])).toBe(false)
      expect(accepts(['--firewall-name', 'vault-fw-rehearsal-a1'])).toBe(false)
    })

    it('a data volume other than the default without --restore-uuid', () => {
      const result = takeRestoreSelectors(['--data-volume', 'vault-data-restore-2026'])
      expect(result).toMatchObject({ok: false, message: expect.stringContaining('--restore-uuid')})
    })

    it('a rehearsal volume without the droplet and firewall names', () => {
      expect(accepts(['--restore-uuid', UUID, '--data-volume', 'vault-data-rehearsal-a1'])).toBe(false)
    })

    it('a rehearsal with a volume that has no rehearsal prefix', () => {
      const args = [...without('--data-volume'), '--data-volume', 'vault-data-restore-2026']
      expect(accepts(args)).toBe(false)
    })

    it.each([
      ['a production droplet name', ['--droplet-name', 'vault']],
      ['a production firewall name', ['--firewall-name', 'vault-fw']],
      ['a droplet in the vault-data family', ['--droplet-name', 'vault-data-x']],
      ['an unsafe droplet name', ['--droplet-name', '-oProxyCommand=x']],
      ['an unsafe volume name', ['--data-volume', 'vault-data;rm']],
    ])('%s', (_label, extra) => {
      expect(accepts(['--restore-uuid', UUID, ...extra])).toBe(false)
    })

    it('a malformed UUID, a missing value and a repeated flag, never echoing the value', () => {
      const bad = takeRestoreSelectors(['--restore-uuid', 'not-a-uuid-secret'])
      expect(bad.ok).toBe(false)
      expect(String(bad.ok ? '' : bad.message).includes('not-a-uuid-secret')).toBe(false)
      expect(accepts(['--restore-uuid'])).toBe(false)
      expect(accepts(['--restore-uuid', UUID, '--restore-uuid', UUID])).toBe(false)
    })
  })

  // The CLI cannot import apps/, so these rules are a copy. They must agree with the ones provision.ts applies.
  describe('agrees with the rules provision.ts applies', () => {
    const throws = (fn: () => unknown): boolean => {
      try {
        fn()
        return false
      } catch {
        return true
      }
    }
    it.each([UUID, UUID.toUpperCase(), 'zzzz', '', `${UUID}0`])('UUID %#', value => {
      const mine = takeRestoreSelectors(['--restore-uuid', value])
      expect(mine.ok).toBe(!throws(() => validateRestoreUuid(value.trim().toLowerCase())) && value !== '')
    })
    it.each(['vault-data', 'vault-data-restore-2026', 'vault-data-rehearsal-a1', 'vault-datax', 'vault-data-A', 'x'])(
      'volume %s',
      value => {
        const mine = takeRestoreSelectors(['--restore-uuid', UUID, '--data-volume', value, ...rehearsalNamesFor(value)])
        const theirs = !throws(() => validateDataVolumeName(value))
        expect(mine.ok).toBe(theirs && rehearsalAgrees(value))
      },
    )
    it.each(['vault', 'vault-fw', 'vault-rehearsal-a1', 'vault-data-x', 'vault-', 'Vault-x', 'vault-a-b'])(
      'droplet %s',
      value => {
        const mine = takeRestoreSelectors([
          '--restore-uuid',
          UUID,
          '--droplet-name',
          value,
          '--firewall-name',
          'vault-fw-rehearsal-a1',
          '--data-volume',
          'vault-data-rehearsal-a1',
        ])
        const theirs = !throws(() => validateDropletName(value, true)) && value !== 'vault' && value !== 'vault-fw'
        expect(mine.ok).toBe(theirs)
      },
    )
    it.each(['vault', 'vault-fw', 'vault-fw-rehearsal-a1', 'vault-data-x', 'vault-a-b', 'fw'])('firewall %s', value => {
      const mine = takeRestoreSelectors([
        '--restore-uuid',
        UUID,
        '--droplet-name',
        'vault-rehearsal-a1',
        '--firewall-name',
        value,
        '--data-volume',
        'vault-data-rehearsal-a1',
      ])
      const theirs = !throws(() => validateFirewallName(value, true)) && value !== 'vault' && value !== 'vault-fw'
      expect(mine.ok).toBe(theirs)
    })
    it('the rehearsal rule is the one rehearsalMode applies', () => {
      for (const [dropletName, firewallName, volumeName] of [
        ['vault', 'vault-fw', 'vault-data'],
        ['vault-r', 'vault-fw', 'vault-data'],
        ['vault-r', 'vault-fw-r', 'vault-data'],
        ['vault-r', 'vault-fw-r', 'vault-data-restore-1'],
        ['vault-r', 'vault-fw-r', 'vault-data-rehearsal-1'],
        ['vault', 'vault-fw', 'vault-data-rehearsal-1'],
      ] as const) {
        const theirs = !throws(() => rehearsalMode({dropletName, firewallName, volumeName}, true))
        const args = ['--restore-uuid', UUID, '--data-volume', volumeName]
        if (dropletName !== 'vault') args.push('--droplet-name', dropletName)
        if (firewallName !== 'vault-fw') args.push('--firewall-name', firewallName)
        expect(accepts(args), `${dropletName} ${firewallName} ${volumeName}`).toBe(theirs)
      }
    })
  })
})

function rehearsalNamesFor(volume: string): string[] {
  return volume.startsWith('vault-data-rehearsal-')
    ? ['--droplet-name', 'vault-rehearsal-a1', '--firewall-name', 'vault-fw-rehearsal-a1']
    : []
}
function rehearsalAgrees(volume: string): boolean {
  return volume !== ''
}
