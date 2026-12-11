import type {goke} from 'goke'

import {z} from 'zod'

import {getAppLocalDeployCommand, type LocalDeployCommand} from '../../lib/local-deploy'
import {localDeployUsesCertificate, openLocalDeployIdentity} from '../../lib/local-deploy-identity'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const REPO = 'marcusrbrown/infra'
const WORKFLOW_NAME = 'Deploy Gateway'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy-gateway.yaml'

type CliInstance = ReturnType<typeof goke>

// ─── Env helpers ─────────────────────────────────────────────────────────────

export function getGatewayDeployEnv(options: {certificate?: boolean} = {}): Record<string, string> {
  const path = process.env.PATH
  const home = process.env.HOME
  const sshAuthSock = process.env.SSH_AUTH_SOCK

  if (!path) {
    throw new Error('PATH is required for local deploy')
  }

  if (!home) {
    throw new Error('HOME is required for local deploy')
  }

  // A certificate run carries its own identity: it needs neither an agent nor a static key.
  if (options.certificate !== true && !sshAuthSock) {
    throw new Error('SSH_AUTH_SOCK is required for local deploy. Start ssh-agent and load your deploy key first.')
  }

  return {
    PATH: path,
    HOME: home,
    ...(sshAuthSock ? {SSH_AUTH_SOCK: sshAuthSock} : {}),
    GATEWAY_HOST: process.env.GATEWAY_HOST ?? '',
    DISCORD_TOKEN: process.env.DISCORD_TOKEN ?? '',
    DISCORD_APPLICATION_ID: process.env.DISCORD_APPLICATION_ID ?? '',
    DISCORD_GUILD_ID: process.env.DISCORD_GUILD_ID ?? '',
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ?? '',
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? '',
    AWS_SESSION_TOKEN: process.env.AWS_SESSION_TOKEN ?? '',
    S3_BUCKET: process.env.S3_BUCKET ?? '',
    S3_REGION: process.env.S3_REGION ?? '',
    S3_ENDPOINT: process.env.S3_ENDPOINT ?? '',
    OBJECT_STORE_HOSTS: process.env.OBJECT_STORE_HOSTS ?? '',
    GH_APP_ID: process.env.GH_APP_ID ?? '',
    GH_APP_PRIVATE_KEY: process.env.GH_APP_PRIVATE_KEY ?? '',
    DISCORD_PRIVILEGED_INTENTS: process.env.DISCORD_PRIVILEGED_INTENTS ?? '',
    WORKSPACE_OPENCODE_TOKEN: process.env.WORKSPACE_OPENCODE_TOKEN ?? '',
    WORKSPACE_OPENCODE_AUTH: process.env.WORKSPACE_OPENCODE_AUTH ?? '',
    WORKSPACE_OPENCODE_URL: process.env.WORKSPACE_OPENCODE_URL ?? '',
    WORKSPACE_OPENCODE_MODEL: process.env.WORKSPACE_OPENCODE_MODEL ?? '',
    WORKSPACE_OPENCODE_CONFIG: process.env.WORKSPACE_OPENCODE_CONFIG ?? '',
    GATEWAY_TRIGGER_ROLE_ID: process.env.GATEWAY_TRIGGER_ROLE_ID ?? '',
    GATEWAY_WEBHOOK_SECRET: process.env.GATEWAY_WEBHOOK_SECRET ?? '',
    GATEWAY_PRESENCE_CHANNEL_ID: process.env.GATEWAY_PRESENCE_CHANNEL_ID ?? '',
    GATEWAY_OPERATOR_BIND_HOST: process.env.GATEWAY_OPERATOR_BIND_HOST ?? '',
    GATEWAY_OPERATOR_BIND_PORT: process.env.GATEWAY_OPERATOR_BIND_PORT ?? '',
    GATEWAY_OPERATOR_PUBLIC_ORIGIN: process.env.GATEWAY_OPERATOR_PUBLIC_ORIGIN ?? '',
    GATEWAY_OPERATOR_GITHUB_CLIENT_ID: process.env.GATEWAY_OPERATOR_GITHUB_CLIENT_ID ?? '',
    GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: process.env.GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET ?? '',
    GATEWAY_OPERATOR_CSRF_SECRET: process.env.GATEWAY_OPERATOR_CSRF_SECRET ?? '',
    GATEWAY_OPERATOR_ALLOWLIST: process.env.GATEWAY_OPERATOR_ALLOWLIST ?? '',
    GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS: process.env.GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS ?? '',
    GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS: process.env.GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS ?? '',
    GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS: process.env.GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: process.env.GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: process.env.GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: process.env.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: process.env.GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION ?? '',
    GATEWAY_BINDER_ALLOWLIST: process.env.GATEWAY_BINDER_ALLOWLIST ?? '',
    GATEWAY_VPC_IP: process.env.GATEWAY_VPC_IP ?? '',
    DASHBOARD_VPC_IP: process.env.DASHBOARD_VPC_IP ?? '',
    GATEWAY_IMAGE_DIGEST: process.env.GATEWAY_IMAGE_DIGEST ?? '',
    WORKSPACE_IMAGE_DIGEST: process.env.WORKSPACE_IMAGE_DIGEST ?? '',
  }
}

/** `bun --env-file=/dev/null run src/deploy.ts` in `apps/gateway`; a `.env` there never reaches the script (see lib/local-deploy). */
export function getGatewayLocalDeployCommand(
  options: {forceRecreate: boolean},
  appDir = 'apps/gateway',
): LocalDeployCommand {
  return getAppLocalDeployCommand(appDir, options.forceRecreate ? ['--force-recreate'] : [])
}

export function validateGatewayRemotePreconditions(): void {
  if (!Bun.which('gh')) {
    throw new Error('gh CLI is required for remote deploy. Install gh and run `gh auth login`.')
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerGatewayDeploy(cli: CliInstance): void {
  cli
    .command(
      'gateway deploy',
      'Deploy the gateway. Default mode triggers the GitHub Deploy Gateway workflow, while --local runs apps/gateway deploy directly with Bun.',
    )
    .option(
      '--local',
      z
        .boolean()
        .default(false)
        .describe('Run local deployment with Bun using apps/gateway instead of triggering GitHub Actions.'),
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
      '--force-recreate',
      z.boolean().default(false).describe('Force recreate containers. Forwarded only in local mode.'),
    )
    .example('# Trigger remote GitHub Actions deploy (default mode)')
    .example('infra gateway deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra gateway deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra gateway deploy --local')
    .action(async options => {
      if (options.local) {
        const {argv: command, cwd} = getGatewayLocalDeployCommand({forceRecreate: options.forceRecreate})

        if (options.dryRun) {
          console.log('Dry run: local gateway deploy')
          console.log(`- command: ${command.join(' ')}`)
          console.log(`- cwd: ${cwd}`)
          return
        }

        const certificate = localDeployUsesCertificate('gateway')
        const env = getGatewayDeployEnv({certificate})

        const identity = await openLocalDeployIdentity({app: 'gateway', command: 'gateway deploy'})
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

      validateGatewayRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote gateway deploy')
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
      console.log('Approve the gateway environment deployment in GitHub Actions to continue.')
    })
}
