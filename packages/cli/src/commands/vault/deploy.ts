import type {goke} from 'goke'

import type {CertHostFlags} from '../../lib/cert-hosts'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {getScriptLocalDeployArgv} from '../../lib/local-deploy'
import {localDeployUsesCertificate, openLocalDeployIdentity} from '../../lib/local-deploy-identity'
import {findRepoRoot} from '../../lib/repo-root'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const REPO = 'marcusrbrown/infra'
const WORKFLOW_NAME = 'Deploy Vault'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy-vault.yaml'

/**
 * The names a local deploy forwards to `apps/vault/src/deploy.ts`: the `vault` Environment secrets. This is the
 * CLI-side copy of the lists `apps/vault/src/deploy.ts` exports as `VAULT_DEPLOY_SECRETS` and `VAULT_DEPLOY_VARS`
 * (`packages/` never imports `apps/`); `deploy.test.ts` pins the two together. Deliberately absent: the root token, the
 * unseal share, any snapshot token and `DIGITALOCEAN_ACCESS_TOKEN`.
 */
export const VAULT_LOCAL_DEPLOY_ENV = [
  'VAULT_SSH_KEY',
  'VAULT_HOST',
  'VAULT_DEX_GITHUB_CLIENT_ID',
  'VAULT_DEX_GITHUB_CLIENT_SECRET',
  'VAULT_OIDC_CLIENT_SECRET',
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
}

export interface DeployOptions {
  local: boolean
  dryRun: boolean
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
  return join(repoRoot, 'apps', 'vault', 'src', 'deploy.ts')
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
  const sshKey = source.VAULT_SSH_KEY

  if (!path) {
    throw new Error('PATH is required for local deploy')
  }

  if (!home) {
    throw new Error('HOME is required for local deploy')
  }

  // A certificate run carries its own identity: it needs neither an agent nor a static key.
  if (options.certificate !== true && !sshAuthSock && !sshKey) {
    throw new Error('Local deploy needs an SSH context: set SSH_AUTH_SOCK (ssh-agent) or VAULT_SSH_KEY (key from env).')
  }

  const forwarded: Record<string, string> = {}
  for (const name of VAULT_LOCAL_DEPLOY_ENV) {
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
export async function vaultDeployAction(options: DeployOptions, deps: DeployDeps): Promise<void> {
  if (options.local) {
    const deployScriptPath = resolveLocalDeployScriptPath(deps.repoRoot())
    if (!deps.exists(deployScriptPath)) {
      throw new Error(`Local deploy script not found at expected path: ${deployScriptPath}`)
    }

    const certificate = localDeployUsesCertificate('vault', deps.identityFlags)
    const env = getLocalDeployEnv(deps.env, {certificate})
    const command = getLocalDeployCommand(deployScriptPath)

    if (options.dryRun) {
      deps.log('Dry run: local vault deploy')
      deps.log(`- deploy script: ${deployScriptPath}`)
      deps.log(`- command: ${command.join(' ')}`)
      // Names only: a value is never printed.
      deps.log(`- inputs set: ${VAULT_LOCAL_DEPLOY_ENV.filter(name => name in env).join(', ')}`)
      return
    }

    const identity = await (deps.openIdentity ?? openLocalDeployIdentity)({app: 'vault', command: 'vault deploy'})
    try {
      const exitCode = await deps.spawn(command, {env: identity.apply(env)}).exited
      if (exitCode !== 0) {
        throw new Error(`Local deploy failed with exit code ${exitCode}`)
      }
    } finally {
      identity.cleanup()
    }

    return
  }

  validateRemotePreconditions(deps.which)

  if (options.dryRun) {
    deps.log('Dry run: remote vault deploy')
    deps.log(`- command: gh workflow run "${WORKFLOW_NAME}" --repo ${REPO}`)
    deps.log(`- workflow URL: ${WORKFLOW_URL}`)
    return
  }

  const exitCode = await deps.spawn(['gh', 'workflow', 'run', WORKFLOW_NAME, '--repo', REPO], {}).exited
  if (exitCode !== 0) {
    throw new Error(`Failed to trigger "${WORKFLOW_NAME}" workflow (exit code ${exitCode})`)
  }

  deps.log(`Workflow triggered: ${WORKFLOW_URL}`)
  deps.log('Approve the vault environment deployment in GitHub Actions to continue.')
}

export function registerVaultDeploy(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'vault deploy',
      'Deploy the secret store stack. Default mode triggers the GitHub Deploy Vault workflow, while --local runs apps/vault/src/deploy.ts directly with Bun.',
    )
    .option(
      '--local',
      z
        .boolean()
        .default(false)
        .describe('Run local deployment with Bun using apps/vault/src/deploy.ts instead of triggering GitHub Actions.'),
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
    .example('# Trigger remote GitHub Actions deploy (default mode)')
    .example('infra vault deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra vault deploy --local --dry-run')
    .example(
      '# Run local deploy over a store certificate (infra login first; one Touch ID), deploy inputs in the environment',
    )
    .example('infra vault deploy --local')
    .action(async options => {
      try {
        await vaultDeployAction({local: options.local, dryRun: options.dryRun}, defaultDeployDeps())
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
}
