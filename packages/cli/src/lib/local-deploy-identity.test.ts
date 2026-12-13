import type {SshAccess, SshAccessOutcome} from './ssh-identity'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {certIdentityArgs, SSH_CERT_DIR_ENV} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {CERT_APPS, certHostEnabled, HOST_ENV_VAR} from './cert-hosts'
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
  // Some CI sandboxes give the generated private files broader modes than OpenSSH accepts.
  chmodSync(authority, 0o600)
  const directory = join(sandbox, name)
  mkdirSync(directory, {mode: 0o700})
  const key = join(directory, 'id')
  expect((await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'infra-test', '-f', key])).exitCode).toBe(0)
  chmodSync(key, 0o600)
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

const CURSOR = 's=0a1b2c;i=1f4;b=9e8d7c;m=3c2b1a;t=5f3e;x=77aa'

function deps(
  events: string[],
  directory: string | undefined,
  overrides: Partial<LocalDeployIdentityDeps> = {},
): LocalDeployIdentityDeps {
  let opens = 0
  return {
    flags: on('umami'),
    env: {UMAMI_DOMAIN: 'h.example.test'},
    readCursor: async () => CURSOR,
    describe: async () => ({serial: '999', keyId: 'infra-operator-test'}),
    log: line => events.push(`log:${line}`),
    // The first open is the cursor preflight's own certificate; the second is the deploy's.
    open: async (app, command) => {
      events.push(`open:${app}:${command}`)
      const preflight = opens === 0
      opens += 1
      const where = directory === undefined || !preflight ? directory : mkdtempSync(join(tmpdir(), 'infra-preflight-'))
      return {ok: true, access: access(where, events)} satisfies SshAccessOutcome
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
    // The preflight's certificate and the deploy's, each removed once.
    expect(events.filter(event => event === 'access-cleanup')).toHaveLength(2)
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
      deps(events, directory, {describe: undefined}),
    )
    expect(identity.serial).toBe('4242')
    const line = events.find(event => event.startsWith('log:'))
    expect(line).toContain('serial 4242')
    expect(line).toContain('infra-test')
    // The position is the host's own journal cursor, quoted for the shell: no time, so no clock is trusted.
    expect(line).toContain(`cert-cutover.ts logins --app umami --serial 4242 --after-cursor '${CURSOR}'`)
    expect(line).toContain(`journal cursor ${CURSOR}`)
    // C reads no .env: an app whose host is set only there needs --host. The hint never carries the host itself.
    expect(line).toContain('add "--host <the same host>" if this app\'s host comes from .env')
    expect(line).not.toContain('h.example.test')
    expect(line).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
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

describe('the cursor preflight signs its own certificate', () => {
  it('opens two identities: the preflight reads the cursor and is removed, then the deploy gets its own', async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    const preflightDirectories: (string | undefined)[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, directory, {
        readCursor: async request => {
          events.push('read-cursor')
          preflightDirectories.push(request.access.directory)
          return CURSOR
        },
      }),
    )
    // Two signings; the preflight is cleaned before the deploy's identity is opened, and before the line is printed.
    const order = events.filter(
      event => event.startsWith('open:') || event === 'read-cursor' || event === 'access-cleanup',
    )
    expect(order).toEqual(['open:umami:umami deploy', 'read-cursor', 'access-cleanup', 'open:umami:umami deploy'])
    const env = identity.apply({})
    const deployDirectory = env[SSH_CERT_DIR_ENV]
    expect(deployDirectory).toBe(directory)
    expect(preflightDirectories).toHaveLength(1)
    expect(preflightDirectories[0]).not.toBe(deployDirectory)
    expect(existsSync(preflightDirectories[0] ?? '')).toBe(false)
    expect(events.findIndex(event => event.startsWith('log:'))).toBeGreaterThan(
      events.lastIndexOf('access-cleanup') - 1,
    )
    identity.cleanup()
  })

  it("prints the serial of the certificate the deploy uses, not the preflight's", async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    const described: string[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, directory, {
        describe: async file => {
          described.push(file)
          return {serial: '4242', keyId: 'infra-test'}
        },
      }),
    )
    expect(described).toEqual([join(directory, 'id-cert.pub')])
    expect(identity.serial).toBe('4242')
    expect(events.find(event => event.startsWith('log:'))).toContain('serial 4242')
    identity.cleanup()
  })

  it('a preflight that fails removes its certificate and signs no second one', async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy'},
        deps(events, directory, {
          readCursor: async () => {
            throw new Error('connection refused')
          },
        }),
      ),
    ).rejects.toThrow('journal position')
    expect(events.filter(event => event.startsWith('open:'))).toHaveLength(1)
    expect(events.filter(event => event === 'access-cleanup')).toHaveLength(1)
    expect(existsSync(directory)).toBe(true)
  })

  it('a deploy certificate that cannot be signed stops the run after the preflight, with nothing left behind', async () => {
    const events: string[] = []
    let opens = 0
    const dirs: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy'},
        {
          ...deps(events, undefined),
          open: async () => {
            opens += 1
            if (opens === 2) return {ok: false, reason: 'denied', message: 'The store refused to sign.'}
            const dir = mkdtempSync(join(tmpdir(), 'infra-preflight-'))
            dirs.push(dir)
            return {ok: true, access: access(dir, events)}
          },
        },
      ),
    ).rejects.toThrow('refused to sign')
    expect(dirs.every(dir => !existsSync(dir))).toBe(true)
  })
})

describe('the cutoff a local deploy reads from the host before it deploys', () => {
  const run = (events: string[], overrides: Partial<LocalDeployIdentityDeps> = {}) =>
    openLocalDeployIdentity({app: 'umami', command: 'umami deploy'}, deps(events, undefined, overrides))

  it('is read over the operator certificate just signed, before the identity is handed to the deploy', async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    const seen: {host: string; user: string}[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, directory, {
        readCursor: async request => {
          events.push('read-cursor')
          seen.push({host: request.host, user: request.access.user})
          return CURSOR
        },
      }),
    )
    expect(seen).toEqual([{host: 'h.example.test', user: 'root'}])
    expect(events.indexOf('read-cursor')).toBeLessThan(events.findIndex(event => event.startsWith('log:')))
    identity.cleanup()
  })

  it('runs ssh with the issued identity only, the pinned host keys and the journal script, as the login user', async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    const commands: {argv: string[]; env: Record<string, string>}[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy'},
      deps(events, directory, {
        readCursor: undefined,
        pins: () => ['-o', 'UserKnownHostsFile=/repo/known_hosts'],
        run: async (argv, env) => {
          commands.push({argv, env})
          return {exitCode: 0, stdout: `INFRA_CURSOR ${CURSOR}\nINFRA_CURSOR_DONE\n`}
        },
        ssh: {env: {PATH: '/usr/bin:/bin', HOME: '/h', SSH_AUTH_SOCK: '/agent'}},
      }),
    )
    expect(identity.mode).toBe('certificate')
    const [command] = commands
    expect(command?.argv[0]).toBe('ssh')
    expect(command?.argv).toContain('UserKnownHostsFile=/repo/known_hosts')
    expect(command?.argv).toContain('StrictHostKeyChecking=yes')
    expect(command?.argv).toContain('GlobalKnownHostsFile=/dev/null')
    expect(command?.argv).toContain('BatchMode=yes')
    expect(command?.argv.at(-2)).toBe('root@h.example.test')
    expect(command?.argv.at(-1)).toContain('journalctl')
    // No agent reaches it.
    expect(command?.env).not.toHaveProperty('SSH_AUTH_SOCK')
    identity.cleanup()
  })

  it('goes through sudo for a login that is not root (the VPN box)', async () => {
    const commands: string[][] = []
    const events: string[] = []
    const base = deps(events, undefined)
    const vpnAccess: SshAccess = {
      ...access(undefined, events),
      mode: 'certificate',
      user: 'ubuntu',
      directory: '/tmp/x',
    }
    const identity = await openLocalDeployIdentity(
      {app: 'vpn', command: 'vpn deploy'},
      {
        ...base,
        flags: on('vpn'),
        env: {VPN_HOST: '203.0.113.9'},
        readCursor: undefined,
        pins: () => [],
        open: async () => ({ok: true, access: vpnAccess}),
        run: async argv => {
          commands.push(argv)
          return {exitCode: 0, stdout: `INFRA_CURSOR ${CURSOR}\nINFRA_CURSOR_DONE\n`}
        },
      },
    )
    expect(commands[0]?.at(-2)).toBe('ubuntu@203.0.113.9')
    expect(commands[0]?.at(-1)).toStartWith('sudo -n sh -c')
    identity.cleanup()
  })

  it.each([
    ['the host answers nothing', async () => ({exitCode: 255, stdout: ''})],
    ['the host answers no cursor', async () => ({exitCode: 0, stdout: 'INFRA_CURSOR_DONE\n'})],
    [
      'the host answers a cursor a shell would read',
      async () => ({exitCode: 0, stdout: 'INFRA_CURSOR s=1;$(id)\nINFRA_CURSOR_DONE\n'}),
    ],
  ])('refuses before the deploy when %s, and removes the key', async (_name, answer) => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy'},
        deps(events, directory, {readCursor: undefined, pins: () => [], run: answer}),
      ),
    ).rejects.toThrow('journal position')
    expect(events).toContain('access-cleanup')
    expect(events.some(event => event.startsWith('log:'))).toBe(false)
  })

  it('refuses when the reading itself fails, and never falls back to the workstation clock', async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy'},
        deps(events, directory, {
          readCursor: async () => {
            throw new Error('connection refused')
          },
        }),
      ),
    ).rejects.toThrow('journal position')
    expect(events).toContain('access-cleanup')
    expect(events.some(event => event.startsWith('log:'))).toBe(false)
  })

  it('refuses when the app has no host to read from, naming the variable', async () => {
    const {directory} = await signedIdentity(4242)
    const events: string[] = []
    await expect(
      openLocalDeployIdentity({app: 'umami', command: 'umami deploy'}, deps(events, directory, {env: {}})),
    ).rejects.toThrow('UMAMI_DOMAIN')
    expect(events).toContain('access-cleanup')
  })

  it('refuses a host ssh could read as an option', async () => {
    const events: string[] = []
    await expect(
      run(events, {
        env: {UMAMI_DOMAIN: '-oProxyCommand=x'},
        open: async () => ({ok: true, access: {...access('/tmp/x', events)}}),
      }),
    ).rejects.toThrow('host')
  })

  it('the vault defaults to its public name when VAULT_HOST is unset', async () => {
    const events: string[] = []
    const seen: string[] = []
    const base = deps(events, undefined)
    const certAccess: SshAccess = {...access('/tmp/x', events), mode: 'certificate'}
    await openLocalDeployIdentity(
      {app: 'vault', command: 'vault deploy'},
      {
        ...base,
        flags: on('vault'),
        env: {},
        open: async () => ({ok: true, access: certAccess}),
        readCursor: async request => {
          seen.push(request.host)
          return CURSOR
        },
      },
    )
    expect(seen).toEqual(['vault.fro.bot'])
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
      deps(events, '/tmp/infra-x', {flags: on(app), env: {[HOST_ENV_VAR[app]]: 'h.example.test'}}),
    )
    expect(identity.apply({...ENV, [key]: 'bytes'})).not.toHaveProperty(key)
  })
})

describe('every local deploy takes its identity from here', () => {
  it.each(CERT_APPS)('the %s deploy command runs through runLocalDeploy with its own app, inputs and command', app => {
    const source = readFileSync(join(import.meta.dir, '..', 'commands', app, 'deploy.ts'), 'utf8')
    expect(source).toContain('runLocalDeploy(')
    expect(source).toContain(`app: '${app}',`)
    expect(source).toContain(`inputs: 'deploy:${app}',`)
    expect(source).toContain(`command: '${app} deploy',`)
  })

  it('runLocalDeploy checks the certificate mode, opens the identity from the resolved source, and cleans up', () => {
    const source = readFileSync(join(import.meta.dir, 'local-deploy-run.ts'), 'utf8')
    expect(source).toContain('deps.openIdentity ?? openLocalDeployIdentity')
    expect(source).toContain('{app: plan.app, command: plan.command}')
    // Only the vault recovery deploy opts out, with an offline kit's identity: no certificate, no session, no store.
    expect(source).toContain('plan.offlineIdentity === true')
    expect(source).toContain('identity.cleanup()')
    expect(source).toContain('identity.apply(')
    expect(source).toContain('localDeployUsesCertificate(plan.app, deps.flags)')
    // The host the preflight reads comes from the resolved source, never from process.env.
    expect(source).toContain('env: source')
    expect(source).not.toMatch(/process\.env\[|process\.env\.[A-Z]/)
  })

  it('no deploy command starts an ssh-agent or loads a key into one', () => {
    for (const app of CERT_APPS) {
      const source = readFileSync(join(import.meta.dir, '..', 'commands', app, 'deploy.ts'), 'utf8')
      expect(source).not.toMatch(/ssh-add|spawn\(\[?'ssh-agent'/)
    }
    expect(readFileSync(join(import.meta.dir, 'local-deploy-identity.ts'), 'utf8')).not.toMatch(/ssh-agent|ssh-add/)
  })
})
