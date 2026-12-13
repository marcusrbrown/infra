import {describe, expect, it} from 'bun:test'

import {readOfflineKit, type KitName} from './offline-kit'

const NAMES: KitName[] = [
  {name: 'VAULT_OIDC_CLIENT_SECRET', required: true},
  {name: 'VAULT_HOST', required: false},
]
const kitFile = (text: string) => ({readKitFile: () => ({ok: true as const, text})})

describe('the offline kit and VAULT_HOST', () => {
  it('uses the fixed public name when the kit omits it, whatever the parent environment holds', async () => {
    const result = await readOfflineKit(
      NAMES,
      {file: '/kit', prompt: false, rest: []},
      {...kitFile('VAULT_OIDC_CLIENT_SECRET=s\n'), env: {VAULT_HOST: 'decoy.example.test'}},
    )
    expect(result).toEqual({ok: true, values: {VAULT_OIDC_CLIENT_SECRET: 's', VAULT_HOST: 'vault.fro.bot'}})
  })

  it('takes the kit’s own VAULT_HOST when it names one, validated', async () => {
    const good = await readOfflineKit(
      NAMES,
      {file: '/kit', prompt: false, rest: []},
      kitFile('VAULT_OIDC_CLIENT_SECRET=s\nVAULT_HOST=vault.example.test\n'),
    )
    expect(good).toMatchObject({ok: true, values: {VAULT_HOST: 'vault.example.test'}})

    const bad = await readOfflineKit(
      NAMES,
      {file: '/kit', prompt: false, rest: []},
      kitFile('VAULT_OIDC_CLIENT_SECRET=s\nVAULT_HOST=-oProxyCommand=evil\n'),
    )
    expect(bad).toMatchObject({ok: false, message: expect.stringContaining('VAULT_HOST')})
    expect(String(bad.ok ? '' : bad.message).includes('evil')).toBe(false)
  })

  it('also defaults a prompted kit to the fixed name', async () => {
    const result = await readOfflineKit(
      NAMES,
      {file: undefined, prompt: true, rest: []},
      {
        prompt: async message => (message.startsWith('VAULT_OIDC') ? 'secret' : ''),
        env: {VAULT_HOST: 'decoy.example.test'},
      },
    )
    expect(result).toMatchObject({ok: true, values: {VAULT_HOST: 'vault.fro.bot'}})
  })
})
