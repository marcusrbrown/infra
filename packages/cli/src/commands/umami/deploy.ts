import type {goke} from 'goke'

import {z} from 'zod'

import {getAppLocalDeployCommand, type LocalDeployCommand} from '../../lib/local-deploy'
import {runLocalDeploy, type LocalDeployPlan} from '../../lib/local-deploy-run'

const REPO = 'marcusrbrown/infra'
// The router is the only way into the umami deploy: the store's role for umami accepts a run of `deploy-umami.yaml`
// through `deploy.yaml` as its caller, and the callee has no trigger of its own. A dispatch with `app=umami` runs only it.
const ROUTER_WORKFLOW = 'deploy.yaml'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy.yaml'

type CliInstance = ReturnType<typeof goke>

// ─── Env helpers ─────────────────────────────────────────────────────────────

export function getUmamiDeployEnv(
  source: Record<string, string | undefined>,
  options: {certificate?: boolean} = {},
): Record<string, string> {
  const path = source.PATH
  const home = source.HOME
  const sshAuthSock = source.SSH_AUTH_SOCK
  const sshKey = source.UMAMI_SSH_KEY

  if (!path) {
    throw new Error('PATH is required for local deploy')
  }

  if (!home) {
    throw new Error('HOME is required for local deploy')
  }

  // A certificate run carries its own identity: it needs neither an agent nor a static key.
  if (options.certificate !== true && !sshAuthSock && !sshKey) {
    throw new Error('Local deploy needs an SSH context: set SSH_AUTH_SOCK (ssh-agent) or UMAMI_SSH_KEY (key from env).')
  }

  return {
    PATH: path,
    HOME: home,
    ...(sshAuthSock ? {SSH_AUTH_SOCK: sshAuthSock} : {}),
    UMAMI_DOMAIN: source.UMAMI_DOMAIN ?? '',
    UMAMI_APP_SECRET: source.UMAMI_APP_SECRET ?? '',
    UMAMI_DB_PASSWORD: source.UMAMI_DB_PASSWORD ?? '',
    UMAMI_ADMIN_PASSWORD: source.UMAMI_ADMIN_PASSWORD ?? '',
    ...(sshKey ? {UMAMI_SSH_KEY: sshKey} : {}),
  }
}

/** `bun --env-file=/dev/null run src/deploy.ts` in `apps/umami`; a `.env` there never reaches the script (see lib/local-deploy). */
export function getUmamiLocalDeployCommand(appDir = 'apps/umami'): LocalDeployCommand {
  return getAppLocalDeployCommand(appDir)
}

/** The local deploy as `runLocalDeploy` runs it: the inputs `deploy:umami` declares, from the store. */
export function getUmamiLocalDeployPlan(appDir = 'apps/umami'): LocalDeployPlan {
  const {argv, cwd} = getUmamiLocalDeployCommand(appDir)
  return {
    app: 'umami',
    inputs: 'deploy:umami',
    command: 'umami deploy',
    argv,
    cwd,
    buildEnv: getUmamiDeployEnv,
  }
}

/** The remote deploy: dispatch the router with the umami target, so only the umami job runs. */
export function getUmamiRemoteDispatchCommand(): string[] {
  return ['gh', 'workflow', 'run', ROUTER_WORKFLOW, '--repo', REPO, '-f', 'app=umami']
}

export function validateUmamiRemotePreconditions(): void {
  if (!Bun.which('gh')) {
    throw new Error('gh CLI is required for remote deploy. Install gh and run `gh auth login`.')
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerUmamiDeploy(cli: CliInstance): void {
  cli
    .command(
      'umami deploy',
      'Deploy Umami analytics. Default mode dispatches the GitHub Deploy router for umami only (the job reads its inputs from the store), while --local runs apps/umami deploy directly with Bun, its inputs read from the store with your session.',
    )
    .option(
      '--local',
      z
        .boolean()
        .default(false)
        .describe('Run local deployment with Bun using apps/umami instead of triggering GitHub Actions.'),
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
    .example('# Dispatch the Deploy router for umami (default mode); the store must be unsealed')
    .example('infra umami deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra umami deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra umami deploy --local')
    .action(async options => {
      if (options.local) {
        const {argv: command, cwd} = getUmamiLocalDeployCommand()

        if (options.dryRun) {
          console.log('Dry run: local umami deploy')
          console.log(`- command: ${command.join(' ')}`)
          console.log(`- cwd: ${cwd}`)
          console.log('- inputs: read from the store at run time (deploy:umami); a dry run opens no session')
          return
        }

        await runLocalDeploy(getUmamiLocalDeployPlan())

        return
      }

      validateUmamiRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote umami deploy')
        console.log(`- command: ${getUmamiRemoteDispatchCommand().join(' ')}`)
        console.log(`- workflow URL: ${WORKFLOW_URL}`)
        return
      }

      const child = Bun.spawn(getUmamiRemoteDispatchCommand(), {
        stdout: 'inherit',
        stderr: 'inherit',
      })

      const exitCode = await child.exited
      if (exitCode !== 0) {
        throw new Error(`Failed to dispatch the Deploy router for umami (exit code ${exitCode})`)
      }

      console.log(`Workflow triggered: ${WORKFLOW_URL}`)
      console.log('Approve the umami environment deployment in GitHub Actions to continue.')
      console.log('The deploy reads its inputs from the store: it stops before any host change if the store is sealed.')
    })
}
