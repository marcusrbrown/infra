import {join} from 'node:path'

import {certHostEnabled, type CertApp, type CertHostFlags} from './cert-hosts'
import {openSshAccess, type SshAccessDeps, type SshAccessOutcome} from './ssh-identity'

/**
 * The SSH identity of an `infra <app> deploy --local` run.
 *
 * Every app's deploy script already takes its identity from `SSH_AUTH_SOCK` (local) or `<APP>_SSH_KEY` (CI). While the
 * host's certificate flag is off, nothing changes. While it is on, the run signs an operator certificate through
 * `openSshAccess` (Touch ID, the session from `infra login`), loads it into a throwaway `ssh-agent` that holds nothing
 * else, and hands the deploy that agent's socket and no key. The deploy scripts need no certificate code, and the
 * agent, key and certificate are gone when the run ends, whatever its outcome.
 *
 * An operator certificate lives 5 minutes. A deploy authenticates when it opens a connection, and the apps share one
 * connection, so a run that has to open a new one after that fails to authenticate and stops; it does not fall back to
 * a static key. `ssh-add -t` bounds the agent to the same minutes.
 */

export interface LocalDeployIdentity {
  /** The environment to run the deploy with: the given one, or one with the certificate agent in place of the static identity. */
  env: Record<string, string>
  /** Which kind of identity the run uses. */
  mode: 'static' | 'certificate'
  /** Stops the agent and removes the key and certificate. Safe to call twice. */
  cleanup: () => void
}

export interface AgentHandle {
  stop: () => void
}

export interface LocalDeployIdentityDeps {
  flags?: CertHostFlags | undefined
  open?: ((app: CertApp, command: string) => Promise<SshAccessOutcome>) | undefined
  /** Starts `ssh-agent` on `socket`. Resolves once the socket exists. */
  startAgent?: ((socket: string, env: Record<string, string>) => Promise<AgentHandle>) | undefined
  /** `ssh-add -t SECONDS <key>`; the certificate beside the key is loaded with it. Resolves true on success. */
  addIdentity?: ((keyFile: string, env: Record<string, string>) => Promise<boolean>) | undefined
  ssh?: SshAccessDeps | undefined
}

export const AGENT_LIFETIME_SECONDS = 600

async function defaultStartAgent(socket: string, env: Record<string, string>): Promise<AgentHandle> {
  const child = Bun.spawn(['ssh-agent', '-D', '-a', socket], {env, stdout: 'ignore', stderr: 'ignore'})
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await Bun.file(socket).exists()) return {stop: () => child.kill()}
    await Bun.sleep(100)
  }
  child.kill()
  throw new Error('ssh-agent did not start')
}

async function defaultAddIdentity(keyFile: string, env: Record<string, string>): Promise<boolean> {
  const child = Bun.spawn(['ssh-add', '-q', '-t', String(AGENT_LIFETIME_SECONDS), keyFile], {
    env,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  return (await child.exited) === 0
}

/**
 * Opens the identity for a local deploy. `env` is the deploy's own environment (it may hold `<APP>_SSH_KEY` and the
 * operator's `SSH_AUTH_SOCK`); the returned one has neither when a certificate is used.
 *
 * @throws {Error} when the flag is on and no certificate could be signed or loaded. The run never falls back to a static
 *   key: a host that has moved to certificates is not to be reached the old way by accident.
 */
export async function openLocalDeployIdentity(
  request: {app: CertApp; command: string; env: Record<string, string>},
  deps: LocalDeployIdentityDeps = {},
): Promise<LocalDeployIdentity> {
  const unchanged: LocalDeployIdentity = {env: request.env, mode: 'static', cleanup: () => undefined}
  if (!certHostEnabled(request.app, deps.flags)) return unchanged

  const open =
    deps.open ??
    ((app: CertApp, command: string) =>
      openSshAccess(
        {app, tier: 'operator', command, target: app},
        {...deps.ssh, ...(deps.flags ? {flags: deps.flags} : {})},
      ))
  const opened = await open(request.app, request.command)
  if (!opened.ok) throw new Error(opened.message)
  const {access} = opened
  if (access.mode !== 'certificate' || access.directory === undefined) {
    // Actions, or a flag read as off: the static identity is what the deploy was given.
    access.cleanup()
    return unchanged
  }

  const base = {PATH: request.env.PATH ?? '/usr/bin:/bin', HOME: request.env.HOME ?? '/tmp'}
  const socket = join(access.directory, 'agent')
  let agent: AgentHandle | undefined
  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    agent?.stop()
    access.cleanup()
  }
  try {
    agent = await (deps.startAgent ?? defaultStartAgent)(socket, base)
    const added = await (deps.addIdentity ?? defaultAddIdentity)(join(access.directory, 'id'), {
      ...base,
      SSH_AUTH_SOCK: socket,
    })
    if (!added) throw new Error('The operator certificate could not be loaded into a temporary ssh-agent.')
  } catch (error) {
    cleanup()
    throw error
  }

  const sshKeyName = `${request.app.toUpperCase()}_SSH_KEY`
  const env = Object.fromEntries(Object.entries(request.env).filter(([name]) => name !== sshKeyName))
  return {env: {...env, SSH_AUTH_SOCK: socket}, mode: 'certificate', cleanup}
}
