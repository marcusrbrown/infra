import type {CertApp, CertHostFlags} from './cert-hosts'
import type {LocalDeployIdentity, LocalDeployIdentityDeps} from './local-deploy-identity'
import type {OperatorInputsDeps} from './vault/operator-inputs'

import {localDeployUsesCertificate, openLocalDeployIdentity} from './local-deploy-identity'
import {deploySource, resolveOperatorInputs} from './vault/operator-inputs'

/**
 * `infra <app> deploy --local`, from the inputs to the child.
 *
 * Locally the inputs come from the store: the command opens the operator session once, reads the records its manifest
 * command (`deploy:<app>`) declares, builds the child's environment from exactly that source, and, when the host's
 * certificate flag is on, signs the certificate over the same session, so one Touch ID covers the reads and the signing.
 * The certificate preflight takes its host from the same source. A store that is sealed, unreachable or refusing, or a
 * required input it lacks, stops the run before the certificate is signed and before anything is sent to a host.
 *
 * Under GitHub Actions the source is the environment Actions injected, as before.
 */

export type DeploySource = Record<string, string | undefined>

export interface LocalDeployPlan {
  app: CertApp
  /** The manifest's name for this command: `deploy:umami`. */
  inputs: string
  /** The infra command, without `infra`: `umami deploy`. It names the Touch ID prompt. */
  command: string
  argv: string[]
  cwd?: string | undefined
  /** The child's environment, built from the resolved source. Throws on a missing process basic or SSH context. */
  buildEnv: (source: DeploySource, options: {certificate: boolean}) => Record<string, string>
  /**
   * Inputs the store never holds (an image digest a workflow builds) that the caller passed by flag for this run. They
   * join the source after the store's names and never come from the environment.
   */
  extra?: Record<string, string> | undefined
  /**
   * The run's SSH identity is an offline kit's (the vault's recovery deploy): no certificate is signed, no session is
   * opened and no store is called, whatever the host's certificate flag says. The script takes the kit key or the agent
   * itself (`--offline-kit`). Every other deploy keeps the certificate path, which fails closed.
   */
  offlineIdentity?: boolean | undefined
}

export interface SpawnedLocalDeploy {
  exited: Promise<number>
}

export interface LocalDeployRunDeps extends OperatorInputsDeps {
  /** The per-host certificate flags. Default: the repo's. Tests only. */
  flags?: CertHostFlags | undefined
  /** Opens the run's SSH identity. Default: `openLocalDeployIdentity`. Tests only. */
  openIdentity?: typeof openLocalDeployIdentity | undefined
  /** Dependencies of the identity (the session store, the ssh runner). Tests only. */
  identity?: LocalDeployIdentityDeps | undefined
  spawn?: ((argv: string[], options: {cwd?: string; env: Record<string, string>}) => SpawnedLocalDeploy) | undefined
  /**
   * Where the run's inputs come from, in place of the store. The vault's recovery deploy passes the offline kit's, and a
   * test passes a fixed source. Never set for a store-backed run.
   */
  resolveSource?: (() => Promise<DeploySource>) | undefined
}

function defaultSpawn(argv: string[], options: {cwd?: string; env: Record<string, string>}): SpawnedLocalDeploy {
  return Bun.spawn(argv, {
    ...(options.cwd === undefined ? {} : {cwd: options.cwd}),
    env: options.env,
    stdout: 'inherit',
    stderr: 'inherit',
  })
}

/**
 * The source for a run, from the store (or the Actions environment), plus the flags' extras. Throws a sentence that names
 * the next operator step and never a value.
 */
export async function resolveDeploySource(
  plan: Pick<LocalDeployPlan, 'app' | 'inputs' | 'command' | 'extra'>,
  deps: OperatorInputsDeps,
): Promise<DeploySource> {
  const inputs = await resolveOperatorInputs({inputs: plan.inputs, command: plan.command, target: plan.app}, deps)
  if (!inputs.ok) throw new Error(inputs.message)
  return {...deploySource(inputs, deps.env), ...plan.extra}
}

/** Runs the local deploy over an already resolved source (the vault's recovery form passes the offline kit's). */
export async function runLocalDeployFrom(
  plan: LocalDeployPlan,
  source: DeploySource,
  deps: LocalDeployRunDeps = {},
): Promise<void> {
  const offline = plan.offlineIdentity === true
  const certificate = !offline && localDeployUsesCertificate(plan.app, deps.flags)
  const env = plan.buildEnv(source, {certificate})
  const unchanged: LocalDeployIdentity = {mode: 'static', apply: identityEnv => identityEnv, cleanup: () => undefined}
  const identity = await (offline ? async () => unchanged : (deps.openIdentity ?? openLocalDeployIdentity))(
    {app: plan.app, command: plan.command},
    {
      ...(deps.flags === undefined ? {} : {flags: deps.flags}),
      ...deps.identity,
      // The host the certificate preflight reads the journal of comes from the resolved source, not process.env.
      env: source,
    },
  )
  try {
    const exitCode = await (deps.spawn ?? defaultSpawn)(plan.argv, {
      ...(plan.cwd === undefined ? {} : {cwd: plan.cwd}),
      env: identity.apply(env),
    }).exited
    if (exitCode !== 0) throw new Error(`Local deploy failed with exit code ${exitCode}`)
  } finally {
    identity.cleanup()
  }
}

export async function runLocalDeploy(plan: LocalDeployPlan, deps: LocalDeployRunDeps = {}): Promise<void> {
  const source = deps.resolveSource === undefined ? await resolveDeploySource(plan, deps) : await deps.resolveSource()
  await runLocalDeployFrom(plan, {...source, ...plan.extra}, deps)
}
