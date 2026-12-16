import type {goke} from 'goke'

import type {CertHostFlags} from '../../lib/cert-hosts'
import type {openLocalDeployIdentity} from '../../lib/local-deploy-identity'
import type {ClientDeps} from '../../lib/vault/client'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {z} from 'zod'
import {getScriptLocalDeployArgv} from '../../lib/local-deploy'
import {runLocalDeploy, type DeploySource} from '../../lib/local-deploy-run'
import {assertLocalOnlyFlags} from '../../lib/local-only-flags'
import {findRepoRoot} from '../../lib/repo-root'
import {loadInputManifest} from '../../lib/vault/input-manifest'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const REPO = 'marcusrbrown/infra'
// The router is the only way into the traces deploy: the store's role for traces accepts a run of `deploy-traces.yaml`
// through `deploy.yaml` as its caller, and the callee has no trigger of its own. A dispatch with `app=traces` runs only it.
const ROUTER_WORKFLOW = 'deploy.yaml'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy.yaml'
const REMOTE_DISPATCH = ['gh', 'workflow', 'run', ROUTER_WORKFLOW, '--repo', REPO, '-f', 'app=traces']

/**
 * The names a local deploy forwards to `apps/traces/src/deploy.ts`: the `traces` Environment secrets and variables, plus
 * the collector image. This is the CLI-side copy of the lists `apps/traces/src/deploy.ts` exports as
 * `TRACES_DEPLOY_SECRETS` and `TRACES_DEPLOY_VARS` (`packages/` never imports `apps/`); `deploy.test.ts` pins the two
 * together. Deliberately absent: any sender token, `TRACES_SNAPSHOT_DO_TOKEN` and `DIGITALOCEAN_ACCESS_TOKEN`.
 */
export const TRACES_LOCAL_DEPLOY_ENV = [
  'TRACES_SSH_KEY',
  'TRACES_HOST',
  'TRACES_POSTGRES_PASSWORD',
  'TRACES_CLICKHOUSE_PASSWORD',
  'TRACES_CLICKHOUSE_READER_PASSWORD',
  'TRACES_REDIS_PASSWORD',
  'TRACES_MINIO_PASSWORD',
  'TRACES_NEXTAUTH_SECRET',
  'TRACES_SALT',
  'TRACES_ENCRYPTION_KEY',
  'TRACES_GRAFANA_ADMIN_PASSWORD',
  'TRACES_GRAFANA_SECRET_KEY',
  'TRACES_DISCORD_WEBHOOK_URL',
  'TRACES_LANGFUSE_USER_EMAIL',
  'TRACES_LANGFUSE_USER_PASSWORD',
  'TRACES_LANGFUSE_PUBLIC_KEY',
  'TRACES_LANGFUSE_SECRET_KEY',
  'TRACES_LANGFUSE_BOOTSTRAP_PUBLIC_KEY',
  'TRACES_LANGFUSE_BOOTSTRAP_SECRET_KEY',
  'TRACES_DOMAIN',
  'TRACES_INGEST_OPEN',
  'TRACES_COLLECTOR_IMAGE',
] as const

export interface SpawnedDeploy {
  exited: Promise<number>
}

export interface DeployDeps {
  env: Record<string, string | undefined>
  which: (command: string) => string | null
  spawn: (command: string[], options: {env?: Record<string, string>}) => SpawnedDeploy
  exists: (path: string) => boolean
  repoRoot: () => string
  log: (line: string) => void
  /** The per-host certificate flags. Default: the repo's. Tests only. */
  identityFlags?: CertHostFlags | undefined
  /** Opens the run's SSH identity. Default: `openLocalDeployIdentity`. Tests only. */
  openIdentity?: typeof openLocalDeployIdentity | undefined
  /** The store client's seams (fetch, session store). Tests only. */
  client?: ClientDeps | undefined
  /** Where a local run's inputs come from, in place of the store. Tests only. */
  resolveSource?: (() => Promise<DeploySource>) | undefined
}

export interface DeployOptions {
  local: boolean
  dryRun: boolean
  /**
   * `TRACES_COLLECTOR_IMAGE` for this local run. The workflow builds and pushes the image, so the store never holds it:
   * a local run takes it from this flag and from nowhere else.
   */
  collectorImage?: string | undefined
}

export function defaultDeployDeps(): DeployDeps {
  return {
    env: process.env,
    which: command => Bun.which(command),
    spawn: (command, options) =>
      Bun.spawn(command, {
        ...(options.env === undefined ? {} : {env: options.env}),
        stdout: 'inherit',
        stderr: 'inherit',
      }),
    exists: existsSync,
    repoRoot: () => findRepoRoot(),
    log: line => {
      console.log(line)
    },
  }
}

export function resolveLocalDeployScriptPath(repoRoot: string): string {
  return join(repoRoot, 'apps', 'traces', 'src', 'deploy.ts')
}

/** `bun --env-file=/dev/null <script>`: a `.env` in the working directory never reaches the script (see lib/local-deploy). */
export function getLocalDeployCommand(deployScriptPath: string): string[] {
  return getScriptLocalDeployArgv(deployScriptPath)
}

/**
 * The environment a local deploy runs with: the process basics, an SSH context, and every deploy input that is set.
 * Nothing else crosses: no sender token, no snapshot token, no account-wide DigitalOcean token.
 */
export function getLocalDeployEnv(
  source: Record<string, string | undefined>,
  options: {certificate?: boolean} = {},
): Record<string, string> {
  const path = source.PATH
  const home = source.HOME
  const sshAuthSock = source.SSH_AUTH_SOCK
  const sshKey = source.TRACES_SSH_KEY

  if (!path) {
    throw new Error('PATH is required for local deploy')
  }

  if (!home) {
    throw new Error('HOME is required for local deploy')
  }

  // A certificate run carries its own identity: it needs neither an agent nor a static key.
  if (options.certificate !== true && !sshAuthSock && !sshKey) {
    throw new Error(
      'Local deploy needs an SSH context: set SSH_AUTH_SOCK (ssh-agent) or TRACES_SSH_KEY (key from env).',
    )
  }

  if (!source.TRACES_COLLECTOR_IMAGE) {
    throw new Error(
      'TRACES_COLLECTOR_IMAGE is required for local deploy. Build and push the collector image to GHCR first, then pass it with --collector-image ghcr.io/<owner>/<repo>/traces-collector@sha256:<digest>.',
    )
  }

  const forwarded: Record<string, string> = {}
  for (const name of TRACES_LOCAL_DEPLOY_ENV) {
    const value = source[name]
    if (value !== undefined) forwarded[name] = value
  }

  return {
    PATH: path,
    HOME: home,
    ...(sshAuthSock ? {SSH_AUTH_SOCK: sshAuthSock} : {}),
    ...forwarded,
  }
}

export function validateRemotePreconditions(which: DeployDeps['which']): void {
  if (!which('gh')) {
    throw new Error('gh CLI is required for remote deploy. Install gh and run `gh auth login`.')
  }
}

/** Remote (default): dispatch the workflow. Local: run the deploy script with the operator's own SSH context. */
export async function tracesDeployAction(options: DeployOptions, deps: DeployDeps): Promise<void> {
  assertLocalOnlyFlags(options.local, [{flag: '--collector-image', given: options.collectorImage !== undefined}])
  if (options.local) {
    const deployScriptPath = resolveLocalDeployScriptPath(deps.repoRoot())
    if (!deps.exists(deployScriptPath)) {
      throw new Error(`Local deploy script not found at expected path: ${deployScriptPath}`)
    }

    const command = getLocalDeployCommand(deployScriptPath)

    if (options.dryRun) {
      deps.log('Dry run: local traces deploy')
      deps.log(`- deploy script: ${deployScriptPath}`)
      deps.log(`- command: ${command.join(' ')}`)
      // Names only: a value is never printed, and a dry run opens no session.
      const declared = inputsForCommand(loadInputManifest(), 'deploy:traces').map(input => input.name)
      deps.log(`- inputs: read from the store at run time (deploy:traces): ${declared.join(', ')}`)
      return
    }

    await runLocalDeploy(
      {
        app: 'traces',
        inputs: 'deploy:traces',
        command: 'traces deploy',
        argv: command,
        buildEnv: getLocalDeployEnv,
        ...(options.collectorImage === undefined ? {} : {extra: {TRACES_COLLECTOR_IMAGE: options.collectorImage}}),
      },
      {
        ...deps.client,
        env: deps.env,
        flags: deps.identityFlags,
        openIdentity: deps.openIdentity,
        resolveSource: deps.resolveSource,
        spawn: (argv, spawnOptions) => deps.spawn(argv, {env: spawnOptions.env}),
      },
    )

    return
  }

  validateRemotePreconditions(deps.which)

  if (options.dryRun) {
    deps.log('Dry run: remote traces deploy')
    deps.log(`- command: ${REMOTE_DISPATCH.join(' ')}`)
    deps.log(`- workflow URL: ${WORKFLOW_URL}`)
    return
  }

  const exitCode = await deps.spawn([...REMOTE_DISPATCH], {}).exited
  if (exitCode !== 0) {
    throw new Error(`Failed to dispatch the Deploy router for traces (exit code ${exitCode})`)
  }

  deps.log(`Workflow triggered: ${WORKFLOW_URL}`)
  deps.log('Approve the traces environment deployment in GitHub Actions to continue.')
  deps.log('The deploy reads its inputs from the store: it stops before any host change if the store is sealed.')
}

export function registerTracesDeploy(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'traces deploy',
      'Deploy the trace collection stack. Default mode dispatches the GitHub Deploy router for traces only (the job reads its inputs from the store), while --local runs apps/traces/src/deploy.ts directly with Bun, its inputs read from the store with your session.',
    )
    .option(
      '--local',
      z
        .boolean()
        .default(false)
        .describe(
          'Run local deployment with Bun using apps/traces/src/deploy.ts instead of triggering GitHub Actions.',
        ),
    )
    .option(
      '--dry-run',
      z
        .boolean()
        .default(false)
        .describe(
          'Validate deploy prerequisites and print planned actions without executing local deploy or dispatching workflow.',
        ),
    )
    .option(
      '--collector-image <image>',
      z
        .string()
        .optional()
        .describe(
          'TRACES_COLLECTOR_IMAGE for this local run (ghcr.io/<owner>/<repo>/traces-collector@sha256:<digest>). The workflow builds the image, so the store does not hold it. Local mode only.',
        ),
    )
    .example('# Dispatch the Deploy router for traces (default mode); the store must be unsealed')
    .example('infra traces deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra traces deploy --local --dry-run')
    .example(
      '# Run local deploy over a store certificate (infra login first; one Touch ID), deploy inputs in the environment',
    )
    .example('infra traces deploy --local')
    .action(async options => {
      try {
        await tracesDeployAction(
          {local: options.local, dryRun: options.dryRun, collectorImage: options.collectorImage},
          defaultDeployDeps(),
        )
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
}
