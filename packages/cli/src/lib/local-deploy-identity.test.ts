import type {SshAccess, SshAccessOutcome} from './ssh-identity'

import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {CERT_APPS, CERT_HOSTS, type CertHostFlags} from './cert-hosts'
import {AGENT_LIFETIME_SECONDS, openLocalDeployIdentity, type LocalDeployIdentityDeps} from './local-deploy-identity'

const ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/op',
  SSH_AUTH_SOCK: '/tmp/operator-agent',
  UMAMI_SSH_KEY: 'key-bytes',
  UMAMI_DOMAIN: 'h.example.test',
}

const on = (app: (typeof CERT_APPS)[number]): CertHostFlags => ({...CERT_HOSTS, [app]: true})

function access(mode: 'certificate' | 'static', events: string[]): SshAccess {
  return {
    mode,
    user: 'root',
    args: [],
    identityArgs: [],
    env: {},
    ...(mode === 'certificate' ? {directory: '/tmp/infra-x'} : {}),
    cleanup: () => events.push('access-cleanup'),
  }
}

function deps(
  events: string[],
  overrides: Partial<LocalDeployIdentityDeps> & {mode?: 'certificate' | 'static'} = {},
): LocalDeployIdentityDeps {
  return {
    flags: on('umami'),
    open: async (app, command) => {
      events.push(`open:${app}:${command}`)
      return {ok: true, access: access(overrides.mode ?? 'certificate', events)} satisfies SshAccessOutcome
    },
    startAgent: async socket => {
      events.push(`agent:${socket}`)
      return {stop: () => events.push('agent-stop')}
    },
    addIdentity: async (keyFile, env) => {
      events.push(`add:${keyFile}:${env.SSH_AUTH_SOCK}`)
      return true
    },
    ...overrides,
  }
}

describe('openLocalDeployIdentity', () => {
  it('with the flag off, changes nothing and asks the store for nothing', async () => {
    const events: string[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy', env: ENV},
      deps(events, {flags: CERT_HOSTS}),
    )
    expect(identity.mode).toBe('static')
    expect(identity.env).toBe(ENV)
    expect(events).toEqual([])
    identity.cleanup()
  })

  it('ships with every host on the static identity', () => {
    expect(Object.values(CERT_HOSTS).every(flag => !flag)).toBe(true)
  })

  it('with the flag on, signs a certificate, loads it into a throwaway agent, and hands the deploy that agent and no key', async () => {
    const events: string[] = []
    const identity = await openLocalDeployIdentity({app: 'umami', command: 'umami deploy', env: ENV}, deps(events))
    expect(identity.mode).toBe('certificate')
    expect(events).toEqual([
      'open:umami:umami deploy',
      'agent:/tmp/infra-x/agent',
      'add:/tmp/infra-x/id:/tmp/infra-x/agent',
    ])
    expect(identity.env.SSH_AUTH_SOCK).toBe('/tmp/infra-x/agent')
    expect(identity.env).not.toHaveProperty('UMAMI_SSH_KEY')
    expect(identity.env.UMAMI_DOMAIN).toBe('h.example.test')
    expect(identity.env.PATH).toBe('/usr/bin:/bin')
    identity.cleanup()
    identity.cleanup()
    expect(events.filter(event => event === 'agent-stop')).toHaveLength(1)
    expect(events.filter(event => event === 'access-cleanup')).toHaveLength(1)
  })

  it('leaves the caller environment as it was', async () => {
    const events: string[] = []
    const env = {...ENV}
    await openLocalDeployIdentity({app: 'umami', command: 'umami deploy', env}, deps(events))
    expect(env).toEqual(ENV)
  })

  it('removes only the named app key, the one that app deploy reads', async () => {
    const events: string[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy', env: {...ENV, GATEWAY_SSH_KEY: 'other'}},
      deps(events),
    )
    expect(identity.env.GATEWAY_SSH_KEY).toBe('other')
  })

  it('stops the run, never falling back to the static key, when no certificate can be signed', async () => {
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy', env: ENV},
        deps(events, {
          open: async () => ({ok: false, reason: 'denied', message: 'The store refused to sign. Run `infra login`.'}),
        }),
      ),
    ).rejects.toThrow('Run `infra login`')
    expect(events).toEqual([])
  })

  it('removes the key and certificate and stops the agent when the certificate cannot be loaded', async () => {
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy', env: ENV},
        deps(events, {addIdentity: async () => false}),
      ),
    ).rejects.toThrow('could not be loaded')
    expect(events).toContain('agent-stop')
    expect(events).toContain('access-cleanup')
  })

  it('removes the key and certificate when the agent does not start', async () => {
    const events: string[] = []
    await expect(
      openLocalDeployIdentity(
        {app: 'umami', command: 'umami deploy', env: ENV},
        deps(events, {
          startAgent: async () => {
            throw new Error('ssh-agent did not start')
          },
        }),
      ),
    ).rejects.toThrow('did not start')
    expect(events).toEqual(['open:umami:umami deploy', 'access-cleanup'])
  })

  it('keeps the static identity when the access is not a certificate (Actions), and cleans it up', async () => {
    const events: string[] = []
    const identity = await openLocalDeployIdentity(
      {app: 'umami', command: 'umami deploy', env: ENV},
      deps(events, {mode: 'static'}),
    )
    expect(identity.mode).toBe('static')
    expect(identity.env).toBe(ENV)
    expect(events).toContain('access-cleanup')
  })

  it('bounds the agent to the same minutes as a certificate, with room for a long deploy', () => {
    expect(AGENT_LIFETIME_SECONDS).toBeGreaterThanOrEqual(300)
    expect(AGENT_LIFETIME_SECONDS).toBeLessThanOrEqual(900)
  })

  it.each(CERT_APPS)('names the %s key variable the app deploy reads', async app => {
    const events: string[] = []
    const key = `${app.toUpperCase()}_SSH_KEY`
    const identity = await openLocalDeployIdentity(
      {app, command: `${app} deploy`, env: {...ENV, [key]: 'bytes'}},
      deps(events, {flags: on(app)}),
    )
    expect(identity.env).not.toHaveProperty(key)
  })
})

describe('every local deploy takes its identity from here', () => {
  it.each(CERT_APPS)('the %s deploy command opens its identity here and cleans up after the run', app => {
    const source = readFileSync(join(import.meta.dir, '..', 'commands', app, 'deploy.ts'), 'utf8')
    expect(source).toContain(`openLocalDeployIdentity({app: '${app}', command: '${app} deploy', env})`)
    expect(source).toContain('identity.cleanup()')
    expect(source).toContain('env: identity.env')
  })
})
