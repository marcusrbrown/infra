import {SSH_CERT_DIR_ENV} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'

import {certHostEnabled, type CertApp, type CertHostFlags} from './cert-hosts'
import {openSshAccess, type SshAccessDeps, type SshAccessOutcome} from './ssh-identity'

/**
 * The SSH identity of an `infra <app> deploy --local` run.
 *
 * While the host's certificate flag is off, nothing changes: the deploy gets the operator's agent or `<APP>_SSH_KEY`.
 * While it is on, the run signs an operator certificate through `openSshAccess` (Touch ID, the session from `infra
 * login`) and hands the deploy the directory that holds the issued key and certificate, in `INFRA_SSH_CERT_DIR`, with
 * the static key and the agent left out of its environment. The deploy's own ssh and scp then run with `-F /dev/null`,
 * that key and certificate, `IdentitiesOnly=yes` and `IdentityAgent=none` (`packages/shared/server/ssh-cert-policy.ts`),
 * so no agent, default identity, user config or static-key control master can carry the run. The key and certificate are
 * removed when the run ends, whatever its outcome.
 *
 * An operator certificate lives 5 minutes. A deploy authenticates when it opens a connection, and each app's deploy
 * shares one control socket, so a run that has to open a new connection after that fails to authenticate and stops; it
 * does not fall back to a static key.
 */

export interface LocalDeployIdentity {
  /** Which kind of identity the run uses. */
  mode: 'static' | 'certificate'
  /** The environment to run the deploy with: unchanged for a static identity; the issued directory for a certificate. */
  apply: (env: Record<string, string>) => Record<string, string>
  /** Removes the key and certificate. Safe to call twice. */
  cleanup: () => void
}

export interface LocalDeployIdentityDeps {
  flags?: CertHostFlags | undefined
  open?: ((app: CertApp, command: string) => Promise<SshAccessOutcome>) | undefined
  ssh?: SshAccessDeps | undefined
}

/** Whether this host's local deploy runs on a certificate. Read before any input is validated; it opens nothing. */
export function localDeployUsesCertificate(app: CertApp, flags?: CertHostFlags): boolean {
  return certHostEnabled(app, flags)
}

/**
 * Opens the identity for a local deploy.
 *
 * @throws {Error} when the flag is on and no certificate could be signed. The run never falls back to a static key: a
 *   host that has moved to certificates is not to be reached the old way by accident.
 */
export async function openLocalDeployIdentity(
  request: {app: CertApp; command: string},
  deps: LocalDeployIdentityDeps = {},
): Promise<LocalDeployIdentity> {
  const unchanged: LocalDeployIdentity = {mode: 'static', apply: env => env, cleanup: () => undefined}
  if (!localDeployUsesCertificate(request.app, deps.flags)) return unchanged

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

  const {directory} = access
  const keyName = `${request.app.toUpperCase()}_SSH_KEY`
  let cleaned = false
  return {
    mode: 'certificate',
    apply: env => {
      const kept = Object.entries(env).filter(([name]) => name !== keyName && name !== 'SSH_AUTH_SOCK')
      return {...Object.fromEntries(kept), [SSH_CERT_DIR_ENV]: directory}
    },
    cleanup: () => {
      if (cleaned) return
      cleaned = true
      access.cleanup()
    },
  }
}
