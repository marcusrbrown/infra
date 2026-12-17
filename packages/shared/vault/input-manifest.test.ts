import {describe, expect, it} from 'bun:test'

import {
  checkManifestAgainstPolicies,
  inputsForCommand,
  inputsInRecord,
  parseInputManifest,
  policyPaths,
  type InputManifest,
} from './input-manifest'

const base = () => ({
  version: 1,
  records: {
    'config/hosts': {readers: ['operator', 'status']},
    'vpn/address': {readers: ['operator', 'status', 'ci:vpn']},
    'app/deploy': {readers: ['operator', 'ci:app']},
    'app/provision': {readers: ['operator']},
  },
  inputs: {
    APP_HOST: {record: 'config/hosts', requirement: 'derived', recovery: 'configure', uses: ['deploy:app']},
    VPN_HOST: {record: 'vpn/address', requirement: 'required', recovery: 'env-import', uses: ['deploy:vpn']},
    APP_KEY: {record: 'app/deploy', requirement: 'required', recovery: 'env-import', uses: ['deploy:app']},
    APP_TOKEN: {record: 'app/provision', requirement: 'optional', recovery: 're-entry', uses: ['provision:app']},
    APP_IMAGE: {record: null, requirement: 'derived', recovery: 'ci-only', uses: ['deploy:app']},
    KIT_SECRET: {
      record: null,
      requirement: 'required',
      recovery: 'offline-kit',
      uses: ['deploy:vault'],
    },
  },
  skipped: {NPM_TOKEN: {reason: 'unread'}},
})

type Raw = ReturnType<typeof base>

function parse(edit: (raw: Raw) => void): InputManifest {
  const raw = base()
  edit(raw)
  return parseInputManifest(raw)
}

describe('parseInputManifest', () => {
  it('reads a well-formed manifest into records, inputs and skipped names', () => {
    const manifest = parseInputManifest(base())
    expect(Object.keys(manifest.records)).toHaveLength(4)
    expect(manifest.inputs.VPN_HOST?.record).toBe('vpn/address')
    expect(manifest.inputs.KIT_SECRET?.record).toBeNull()
    expect(manifest.skipped.NPM_TOKEN?.reason).toBe('unread')
  })

  it('selects the inputs of a record and of a command', () => {
    const manifest = parseInputManifest(base())
    expect(inputsInRecord(manifest, 'app/deploy').map(input => input.name)).toEqual(['APP_KEY'])
    expect(inputsForCommand(manifest, 'deploy:app').map(input => input.name)).toEqual([
      'APP_HOST',
      'APP_IMAGE',
      'APP_KEY',
    ])
  })

  it('refuses anything that is not a mapping, a version 1 file, or a known section', () => {
    expect(() => parseInputManifest(null)).toThrow('not a mapping')
    expect(() => parseInputManifest([])).toThrow('not a mapping')
    expect(() =>
      parse(raw => {
        ;(raw as {version: number}).version = 2
      }),
    ).toThrow('version 1')
  })

  it('refuses a bad input name, a bad record path and a path that leaves the mount', () => {
    expect(() =>
      parse(raw => {
        Object.assign(raw.inputs, {lower: raw.inputs.APP_KEY})
      }),
    ).toThrow('lower')
    expect(() =>
      parse(raw => {
        Object.assign(raw.records, {'../sys/seal': {readers: ['operator']}})
      }),
    ).toThrow('../sys/seal')
    expect(() =>
      parse(raw => {
        Object.assign(raw.records, {'app/..': {readers: ['operator']}})
      }),
    ).toThrow('app/..')
  })

  it('refuses an input whose record is not declared, and one with no record that is not offline-kit or ci-only', () => {
    expect(() =>
      parse(raw => {
        raw.inputs.APP_KEY.record = 'app/missing'
      }),
    ).toThrow('APP_KEY')
    expect(() =>
      parse(raw => {
        ;(raw.inputs.APP_KEY as {record: string | null}).record = null
      }),
    ).toThrow('APP_KEY')
    expect(() =>
      parse(raw => {
        ;(raw.inputs.KIT_SECRET as {record: string | null}).record = 'app/deploy'
      }),
    ).toThrow('KIT_SECRET')
  })

  it('keeps the VPN address out of config/hosts and gives it a record of its own', () => {
    expect(() =>
      parse(raw => {
        raw.inputs.VPN_HOST.record = 'config/hosts'
      }),
    ).toThrow('VPN_HOST')
    expect(() =>
      parse(raw => {
        raw.inputs.VPN_HOST.record = 'app/deploy'
      }),
    ).toThrow('VPN_HOST')
    expect(() =>
      parse(raw => {
        raw.inputs.APP_KEY.record = 'vpn/address'
      }),
    ).toThrow('vpn/address')
  })

  it('lets only the status tier read config/hosts and vpn/address, and nothing else', () => {
    expect(() =>
      parse(raw => {
        raw.records['app/deploy'].readers = ['operator', 'status']
      }),
    ).toThrow('status')
  })

  it('needs the operator among a record’s readers, forbids repeats, and keeps a provision record operator-only', () => {
    expect(() =>
      parse(raw => {
        raw.records['app/deploy'].readers = ['ci:app']
      }),
    ).toThrow('operator')
    expect(() =>
      parse(raw => {
        raw.records['app/deploy'].readers = ['operator', 'operator']
      }),
    ).toThrow('twice')
    expect(() =>
      parse(raw => {
        raw.records['app/provision'].readers = ['operator', 'ci:app']
      }),
    ).toThrow('app/provision')
    expect(() =>
      parse(raw => {
        raw.records['app/deploy'].readers = ['operator', 'someone']
      }),
    ).toThrow('someone')
  })

  it('refuses a provision record that a deploy command resolves from', () => {
    expect(() =>
      parse(raw => {
        raw.inputs.APP_TOKEN.uses = ['deploy:app']
      }),
    ).toThrow('APP_TOKEN')
  })

  it('never lets a store record serve the vault’s own commands: those come from the offline kit', () => {
    expect(() =>
      parse(raw => {
        raw.inputs.APP_KEY.uses = ['deploy:vault']
      }),
    ).toThrow('APP_KEY')
    expect(() =>
      parse(raw => {
        raw.inputs.APP_KEY.uses = ['provision:vault']
      }),
    ).toThrow('APP_KEY')
    // An input the store does serve may name a vault command as an offline-kit use.
    const manifest = parse(raw => {
      Object.assign(raw.inputs.APP_KEY, {offlineKit: ['provision:vault']})
    })
    expect(manifest.inputs.APP_KEY?.offlineKit).toEqual(['provision:vault'])
  })

  it('refuses an input that is also skipped, and a malformed command id', () => {
    expect(() =>
      parse(raw => {
        Object.assign(raw.skipped, {APP_KEY: {reason: 'unread'}})
      }),
    ).toThrow('APP_KEY')
    expect(() =>
      parse(raw => {
        raw.inputs.APP_KEY.uses = ['Deploy App']
      }),
    ).toThrow('APP_KEY')
  })

  it('takes a build command next to the deploy: its inputs are selected apart from the deploy’s', () => {
    const manifest = parse(raw => {
      Object.assign(raw.inputs, {
        APP_BUILD_SECRET: {
          record: 'app/deploy',
          requirement: 'required',
          recovery: 're-entry',
          uses: ['build:app'],
        },
      })
    })
    expect(inputsForCommand(manifest, 'build:app').map(input => input.name)).toEqual(['APP_BUILD_SECRET'])
    expect(inputsForCommand(manifest, 'deploy:app').map(input => input.name)).not.toContain('APP_BUILD_SECRET')
    expect(() =>
      parse(raw => {
        raw.inputs.APP_KEY.uses = ['compile:app']
      }),
    ).toThrow('<build|deploy|provision|daily|configure>:<app>')
  })

  it('refuses an unknown requirement, recovery or skipped reason', () => {
    expect(() =>
      parse(raw => {
        ;(raw.inputs.APP_KEY as {requirement: string}).requirement = 'maybe'
      }),
    ).toThrow('APP_KEY')
    expect(() =>
      parse(raw => {
        ;(raw.inputs.APP_KEY as {recovery: string}).recovery = 'psychic'
      }),
    ).toThrow('APP_KEY')
    expect(() =>
      parse(raw => {
        ;(raw.skipped.NPM_TOKEN as {reason: string}).reason = 'because'
      }),
    ).toThrow('NPM_TOKEN')
  })

  it('never carries a value: an extra field on an input is refused', () => {
    expect(() =>
      parse(raw => {
        Object.assign(raw.inputs.APP_KEY, {value: 'hunter2'})
      }),
    ).toThrow('APP_KEY')
  })
})

const OPERATOR = `
path "kv/data/config/hosts" {
  capabilities = ["create", "read", "update"]
}
path "kv/data/app/*" {
  capabilities = ["read"]
}
path "kv/data/app/deploy" {
  capabilities = ["create", "read", "update"]
}
path "kv/data/app/provision" {
  capabilities = ["create", "read", "update"]
}
path "kv/data/vpn/address" {
  capabilities = ["create", "read", "update"]
}
`
const STATUS = `
path "ssh/sign/status" {
  capabilities = ["update"]
}
path "kv/data/config/hosts" {
  capabilities = ["read"]
}
path "kv/data/vpn/address" {
  capabilities = ["read"]
}
`

describe('policyPaths', () => {
  it('lists each path block with its capabilities and skips comments', () => {
    expect(policyPaths(`# path "kv/data/x" {\n}\n${STATUS}`).map(entry => entry.path)).toEqual([
      'ssh/sign/status',
      'kv/data/config/hosts',
      'kv/data/vpn/address',
    ])
  })
})

describe('checkManifestAgainstPolicies', () => {
  const manifest = parseInputManifest(base())

  it('is quiet when the operator can create, read and update each record and the status tier can read its two', () => {
    expect(checkManifestAgainstPolicies(manifest, {operator: OPERATOR, status: STATUS})).toEqual([])
  })

  it('names a record no policy grants', () => {
    const problems = checkManifestAgainstPolicies(manifest, {
      operator: OPERATOR.replace(/path "kv\/data\/app\/provision" \{[^}]*\}/, ''),
      status: STATUS,
    })
    expect(problems).toEqual([expect.stringContaining('app/provision')])
  })

  it('needs read beside create and update on the exact path: an exact path replaces the glob, it does not add to it', () => {
    const problems = checkManifestAgainstPolicies(manifest, {
      operator: OPERATOR.replace(
        '"create", "read", "update"]\n}\npath "kv/data/app/provision"',
        '"create", "update"]\n}\npath "kv/data/app/provision"',
      ),
      status: STATUS,
    })
    expect(problems.join('\n')).toContain('app/deploy')
    expect(problems.join('\n')).toContain('read')
  })

  it('refuses delete, deny and sudo on a record', () => {
    for (const bad of ['"delete"', '"deny"', '"sudo"']) {
      const operator = OPERATOR.replace(
        '"kv/data/app/deploy" {\n  capabilities = ["create", "read", "update"]',
        `"kv/data/app/deploy" {\n  capabilities = ["create", "read", "update", ${bad}]`,
      )
      expect(checkManifestAgainstPolicies(manifest, {operator, status: STATUS}).join('\n')).toContain('app/deploy')
    }
  })

  it('needs the status tier to read exactly the records that name it, and to read nothing else under kv', () => {
    const missing = checkManifestAgainstPolicies(manifest, {
      operator: OPERATOR,
      status: STATUS.replace(/path "kv\/data\/vpn\/address" \{[^}]*\}/, ''),
    })
    expect(missing.join('\n')).toContain('vpn/address')

    const extra = checkManifestAgainstPolicies(manifest, {
      operator: OPERATOR,
      status: `${STATUS}\npath "kv/data/app/deploy" {\n  capabilities = ["read"]\n}\n`,
    })
    expect(extra.join('\n')).toContain('app/deploy')

    const writable = checkManifestAgainstPolicies(manifest, {
      operator: OPERATOR,
      status: STATUS.replace(
        '["read"]\n}\npath "kv/data/vpn/address"',
        '["read", "update"]\n}\npath "kv/data/vpn/address"',
      ),
    })
    expect(writable.join('\n')).toContain('config/hosts')
  })

  it('refuses a write grant on a path no record declares', () => {
    const problems = checkManifestAgainstPolicies(manifest, {
      operator: `${OPERATOR}\npath "kv/data/app/stray" {\n  capabilities = ["create", "read", "update"]\n}\n`,
      status: STATUS,
    })
    expect(problems.join('\n')).toContain('app/stray')
  })
})

describe('checkManifestAgainstPolicies: a service reader', () => {
  const withService = () =>
    parse(raw => {
      Object.assign(raw.records, {'svc/cred': {readers: ['operator', 'service:svc']}})
      Object.assign(raw.inputs, {
        SVC_TOKEN: {record: 'svc/cred', requirement: 'required', recovery: 're-entry', uses: ['daily:svc']},
      })
    })
  const operator = `${OPERATOR}\npath "kv/data/svc/cred" {\n  capabilities = ["create", "read", "update"]\n}\n`
  const SERVICE = 'path "kv/data/svc/cred" {\n  capabilities = ["read"]\n}\n'

  it('is quiet when the service policy reads exactly that record', () => {
    expect(checkManifestAgainstPolicies(withService(), {operator, status: STATUS, services: {svc: SERVICE}})).toEqual(
      [],
    )
  })

  it('names a service reader that has no policy at all', () => {
    const problems = checkManifestAgainstPolicies(withService(), {operator, status: STATUS})
    expect(problems.join('\n')).toContain('service svc')
    expect(problems.join('\n')).toContain('svc/cred')
  })

  it('needs read and nothing more on the record', () => {
    const problems = checkManifestAgainstPolicies(withService(), {
      operator,
      status: STATUS,
      services: {svc: SERVICE.replace('["read"]', '["read", "update"]')},
    })
    expect(problems.join('\n')).toContain('svc/cred')
  })

  it('refuses a service policy that reads any other kv path, or reaches outside kv', () => {
    const stray = checkManifestAgainstPolicies(withService(), {
      operator,
      status: STATUS,
      services: {svc: `${SERVICE}\npath "kv/data/app/deploy" {\n  capabilities = ["read"]\n}\n`},
    })
    expect(stray.join('\n')).toContain('app/deploy')
    const outside = checkManifestAgainstPolicies(withService(), {
      operator,
      status: STATUS,
      services: {svc: `${SERVICE}\npath "ssh/sign/operator" {\n  capabilities = ["update"]\n}\n`},
    })
    expect(outside.join('\n')).toContain('ssh/sign/operator')
  })

  it('refuses a policy for a service no record names', () => {
    const problems = checkManifestAgainstPolicies(parseInputManifest(base()), {
      operator: OPERATOR,
      status: STATUS,
      services: {ghost: SERVICE},
    })
    expect(problems.join('\n')).toContain('ghost')
  })
})
