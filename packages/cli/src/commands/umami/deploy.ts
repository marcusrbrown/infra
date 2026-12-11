import type {goke} from 'goke'

import {z} from 'zod'

import {getAppLocalDeployCommand, type LocalDeployCommand} from '../../lib/local-deploy'
import {localDeployUsesCertificate, openLocalDeployIdentity} from '../../lib/local-deploy-identity'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const REPO = 'marcusrbrown/infra'
const WORKFLOW_NAME = 'Deploy Umami'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy-umami.yaml'

type CliInstance = ReturnType<typeof goke>

// ─── Env helpers ─────────────────────────────────────────────────────────────

export function getUmamiDeployEnv(options: {certificate?: boolean} = {}): Record<string, string> {
  const path = process.env.PATH
  const home = process.env.HOME
  const sshAuthSock = process.env.SSH_AUTH_SOCK
  const sshKey = process.env.UMAMI_SSH_KEY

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
    UMAMI_DOMAIN: process.env.UMAMI_DOMAIN ?? '',
    UMAMI_APP_SECRET: process.env.UMAMI_APP_SECRET ?? '',
    UMAMI_DB_PASSWORD: process.env.UMAMI_DB_PASSWORD ?? '',
    UMAMI_ADMIN_PASSWORD: process.env.UMAMI_ADMIN_PASSWORD ?? '',
    ...(sshKey ? {UMAMI_SSH_KEY: sshKey} : {}),
  }
}

/** `bun --env-file=/dev/null run src/deploy.ts` in `apps/umami`; a `.env` there never reaches the script (see lib/local-deploy). */
export function getUmamiLocalDeployCommand(appDir = 'apps/umami'): LocalDeployCommand {
  return getAppLocalDeployCommand(appDir)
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
      'Deploy Umami analytics. Default mode triggers the GitHub Deploy Umami workflow, while --local runs apps/umami deploy directly with Bun.',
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
    .example('# Trigger remote GitHub Actions deploy (default mode)')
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
          return
        }

        const certificate = localDeployUsesCertificate('umami')
        const env = getUmamiDeployEnv({certificate})

        const identity = await openLocalDeployIdentity({app: 'umami', command: 'umami deploy'})
        try {
          const child = Bun.spawn(command, {
            cwd,
            env: identity.apply(env),
            stdout: 'inherit',
            stderr: 'inherit',
          })

          const exitCode = await child.exited
          if (exitCode !== 0) {
            throw new Error(`Local deploy failed with exit code ${exitCode}`)
          }
        } finally {
          identity.cleanup()
        }

        return
      }

      validateUmamiRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote umami deploy')
        console.log(`- command: gh workflow run "${WORKFLOW_NAME}" --repo ${REPO}`)
        console.log(`- workflow URL: ${WORKFLOW_URL}`)
        return
      }

      const child = Bun.spawn(['gh', 'workflow', 'run', WORKFLOW_NAME, '--repo', REPO], {
        stdout: 'inherit',
        stderr: 'inherit',
      })

      const exitCode = await child.exited
      if (exitCode !== 0) {
        throw new Error(`Failed to trigger "${WORKFLOW_NAME}" workflow (exit code ${exitCode})`)
      }

      console.log(`Workflow triggered: ${WORKFLOW_URL}`)
      console.log('Approve the umami environment deployment in GitHub Actions to continue.')
    })
}
