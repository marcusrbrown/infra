import type {SshAccess, SshAccessOutcome} from './ssh-identity'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {certIdentityArgs, SSH_CERT_DIR_ENV} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {CERT_APPS, certHostEnabled} from './cert-hosts'
import {certHostsOn, NO_CERT_HOSTS} from './cert-hosts-fixture'
import {
  localDeployUsesCertificate,
  openLocalDeployIdentity,
  type LocalDeployIdentityDeps,
} from './local-deploy-identity'

const ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/op',
  SSH_AUTH_SOCK: '/tmp/operator-agent',
  UMAMI_SSH_KEY: 'key-bytes',
  UMAMI_DOMAIN: 'h.example.test',
}

const on = certHostsOn

let sandbox = ''
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'local-identity-'))
})
afterEach(() => {
  rmSync(sandbox, {recursive: true, force: true})
})

async function run(argv: string[]): Promise<{exitCode: number; stdout: string; stderr: string}> {
  const child = Bun.spawn(argv, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox},
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {exitCode, stdout, stderr}
}

/** A throwaway CA signs a throwaway user key for principal `root`; the files land the way the CLI leaves them. */
async function signedIdentity(serial = 4242, name = 'identity'): Promise<{directory: string; ca: string}> {
  const authority = join(sandbox, `ca-${name}`)
  expect((await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'test-ca', '-f', authority])).exitCode).toBe(
    0,
  )
  const directory = join(sandbox, name)
  mkdirSync(directory, {mode: 0o700})
  const key = join(directory, 'id')
  expect((await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'infra-test', '-f', key])).exitCode).toBe(0)
  const signed = await run([
    'ssh-keygen',
    '-q',
    '-s',
    authority,
    '-I',
    'infra-test',
    '-z',
    String(serial),
    '-n',
    'root',
    '-V',
    '+5m',
    `${key}.pub`,
  ])
  expect(signed.exitCode).toBe(0)
  return {directory, ca: `${authority}.pub`}
}

function access(directory: string | undefined, events: string[]): SshAccess {
  return {
    mode: directory === undefined ? 'static' : 'certificate',
    user: 'root',
    args: [],
    identityArgs: [],
    env: {},
    ...(directory === undefined ? {} : {directory}),
    cleanup: () => {
      events.push('access-cleanup')
      if (directory !== undefined) rmSync(directory, {recursive: true, force: true})
    },
  }
}

function deps(
  events: string[],
  directory: string | undefined,
  overrides: Partial<LocalDeployIdentityDeps> = {},
): LocalDeployIdentityDeps {
  return {
    flags: on('umami'),
    describe: async () => ({serial: '999', keyId: 'infra-operator-test'}),
    log: line => events.push(`log:${line}`),
    open: async (app, command) => {
      events.push(`open:${app}:${command}`)
      return {ok: true, access: access(directory, events)} satisfies SshAccessOutcome
    },
    ...overrides,
  }
}

describe('a certificate identity, with the real ssh tools', () => {
  it('leaves a signed certificate that ssh reads as the only identity, with no agent', async () => {
    const {directory} = await signedIdentity()
    const events: string[] = []
    const identity = await openLocalDeployIdentity({app: 'umami', command: 'umami deploy'}, deps(events, directory))
    expect(identity.mode).toBe('certificate')

    const env = identity.apply(ENV)
    expect(env[SSH_CERT_DIR_ENV]).toBe(directory)
    expect(env).not.toHaveProperty('SSH_AUTH_SOCK')
    expect(env).not.toHaveProperty('UMAMI_SSH_KEY')

    // The certificate is the one the CA signed, for the principal the host maps.
    const listing = await run(['ssh-keygen', '-L', '-f', join(directory, 'id-cert.pub')])
    expect(listing.exitCode).toBe(0)
    expect(listing.stdout).toContain('user certificate')
    expect(listing.stdout).toMatch(/Principals:\s+root/)

    // What ssh would do with the arguments every deploy gets: this key, this certificate, nothing else, no agent.
    const effective = await run(['ssh', '-G', ...certIdentityArgs(directory), 'root@host.invalid'])
    expect(effective.exitCode).toBe(0)
    const lines = effective.stdout.split('\n')
    expect(lines).toContain(`identityfile ${join(directory, 'id')}`)
    expect(lines).toContain(`certificatefile ${join(directory, 'id-cert.pub')}`)
    expect(lines).toContain('identitiesonly yes')
    expect(lines).toContain('identityagent none')
    expect(lines.filter(line => line.startsWith('identityfile '))).toHaveLength(1)

    identity.cleanup()
    identity.cleanup()
    expect(existsSync(directory)).toBe(false)
    expect(events.filter(event => event === 'access-cleanup')).toHaveLength(1)
  })

  it('removes the key and certificate when the run ends in failure', async () => {
    const {directory} = await signedIdentity()
    const events: string[] = []
    const identity = await openLocalDeployIdentity({app: 'umami', command: 'umami deploy'}, deps(events, directory))
    try {
      throw new Error('the deploy failed')
    } catch {
      identity.cleanup()
    }
    expect(existsSync(join(directory, 'id'))).toBe(false)
    expect(existsSync(join(directory, 'id-cert.pub'))).toBe(false)
  })
})

describe('the certificate serial a local deploy prints', () => {
  it('reads the serial and key ID from the signed certificate, prints them, and keeps them on the identity', async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, directory, {describe: undefined, now: () => new Date('2026-12-09T17:04:05.678Z')}),
    )
    expect(identity.serial).toBe('4242')
    const line = events.find(event => event.startsWith('log:'))
    expect(line).toContain('serial 4242')
    expect(line).toContain('infra-test')
    expect(line).toContain('cert-cutover.ts logins --app umami --serial 4242 --since 2026-12-09T17:04:05Z')
    expect(line).toContain('started 2026-12-09T17:04:05Z')
    // Non-secret: nothing of the key or the certificate body is printed.
    expect(line).not.toContain('AAAA')
    identity.cleanup()
  })

  it('two signings of the same CA are told apart by serial', async () => {
    const [first, second] = [await signedIdentity(11, 'one'), await signedIdentity(12, 'two')]
    const read = async (directory: string) =>
      (
        await openLocalDeployIdentity(
          {app: 'umami', command: 'umami deploy'},
          deps([], directory, {describe: undefined}),
        )
      ).serial
    expect([await read(first.directory), await read(second.directory)]).toEqual(['11', '12'])
  })

  it('stops the run and removes the key when the serial cannot be read: the proof would have nothing to match', async () => {
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy'},
        deps(events, '/tmp/infra-x', {
          describe: async () => {
            throw new Error('no serial')
          },
        }),
      ),
    ).rejects.toThrow('no serial')
    expect(events).toContain('access-cleanup')
  })

  it('prints nothing for a static run', async () => {
    const events: string[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, undefined, {flags: NO_CERT_HOSTS}),
    )
    expect(identity.serial).toBeUndefined()
    expect(events.filter(event => event.startsWith('log:'))).toEqual([])
  })
})

describe('openLocalDeployIdentity', () => {
  it('with the flag off, changes nothing and asks the store for nothing', async () => {
    const events: string[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, undefined, {flags: NO_CERT_HOSTS}),
    )
    expect(identity.mode).toBe('static')
    expect(identity.apply(ENV)).toBe(ENV)
    expect(events).toEqual([])
    identity.cleanup()
  })

  it('reads the repo flags by default, whichever hosts they turn on', () => {
    for (const app of CERT_APPS) expect(localDeployUsesCertificate(app)).toBe(certHostEnabled(app))
  })

  it('reads the flag without opening anything, so a dry run can validate the right inputs', () => {
    expect(localDeployUsesCertificate('umami', on('umami'))).toBe(true)
    expect(localDeployUsesCertificate('gateway', on('umami'))).toBe(false)
  })

  it('hands the deploy the issued directory in place of a static key and an agent, and leaves the caller env alone', async () => {
    const events: string[] = []
    const env = {...ENV, GATEWAY_SSH_KEY: 'other'}
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, '/tmp/infra-x'),
    )
    const applied = identity.apply(env)
    expect(applied[SSH_CERT_DIR_ENV]).toBe('/tmp/infra-x')
    expect(applied).not.toHaveProperty('UMAMI_SSH_KEY')
    expect(applied).not.toHaveProperty('SSH_AUTH_SOCK')
    expect(applied.GATEWAY_SSH_KEY).toBe('other')
    expect(applied.UMAMI_DOMAIN).toBe('h.example.test')
    expect(env).toEqual({...ENV, GATEWAY_SSH_KEY: 'other'})
  })

  it('stops the run, never falling back to the static key, when no certificate can be signed', async () => {
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy'},
        deps(events, undefined, {
          open: async () => ({ok: false, reason: 'denied', message: 'The store refused to sign. Run `infra login`.'}),
        }),
      ),
    ).rejects.toThrow('Run `infra login`')
    expect(events).toEqual([])
  })

  it('keeps the static identity when the access is not a certificate (Actions), and cleans it up', async () => {
    const events: string[] = []
    const identity = await openLocalDeployIdentity({app: 'umami', command: 'umami deploy'}, deps(events, undefined))
    expect(identity.mode).toBe('static')
    expect(identity.apply(ENV)).toBe(ENV)
    expect(events).toContain('access-cleanup')
  })

  it.each(CERT_APPS)('names the %s key variable the app deploy reads', async app => {
    const events: string[] = []
    const key = `${app.toUpperCase()}_SSH_KEY`
    const identity = await openLocalDeployIdentity(
      {app, command: `${app} deploy`},
      deps(events, '/tmp/infra-x', {flags: on(app)}),
    )
    expect(identity.apply({...ENV, [key]: 'bytes'})).not.toHaveProperty(key)
  })
})

describe('every local deploy takes its identity from here', () => {
  it.each(CERT_APPS)(
    'the %s deploy command validates inputs for the right mode, opens its identity, and cleans up',
    app => {
      const source = readFileSync(join(import.meta.dir, '..', 'commands', app, 'deploy.ts'), 'utf8')
      expect(source).toMatch(
        new RegExp(String.raw`openLocalDeployIdentity\)?\(\{app: '${app}', command: '${app} deploy'\}`),
      )
      expect(source).toContain('identity.cleanup()')
      expect(source).toContain('identity.apply(')
      expect(source).toContain(`localDeployUsesCertificate('${app}'`)
    },
  )

  it('no deploy command starts an ssh-agent or loads a key into one', () => {
    for (const app of CERT_APPS) {
      const source = readFileSync(join(import.meta.dir, '..', 'commands', app, 'deploy.ts'), 'utf8')
      expect(source).not.toMatch(/ssh-add|spawn\(\[?'ssh-agent'/)
    }
    expect(readFileSync(join(import.meta.dir, 'local-deploy-identity.ts'), 'utf8')).not.toMatch(/ssh-agent|ssh-add/)
  })
})
