import type {goke} from 'goke'

import {z} from 'zod'

import {getAppLocalDeployCommand, type LocalDeployCommand} from '../../lib/local-deploy'
import {runLocalDeploy, type LocalDeployPlan} from '../../lib/local-deploy-run'
import {assertLocalOnlyFlags} from '../../lib/local-only-flags'

const REPO = 'marcusrbrown/infra'
// The router is the only way into the gateway deploy: the store's role for gateway accepts a run of `deploy-gateway.yaml`
// through `deploy.yaml` as its caller, and the callee has no trigger of its own. A dispatch with `app=gateway` runs only it.
const ROUTER_WORKFLOW = 'deploy.yaml'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy.yaml'

/** The remote deploy: dispatch the router with the gateway target, so only the gateway job runs. */
export function getGatewayRemoteDispatchCommand(): string[] {
  return ['gh', 'workflow', 'run', ROUTER_WORKFLOW, '--repo', REPO, '-f', 'app=gateway']
}

type CliInstance = ReturnType<typeof goke>

// ─── Env helpers ─────────────────────────────────────────────────────────────

export function getGatewayDeployEnv(
  source: Record<string, string | undefined>,
  options: {certificate?: boolean} = {},
): Record<string, string> {
  const path = source.PATH
  const home = source.HOME
  const sshAuthSock = source.SSH_AUTH_SOCK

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
    GATEWAY_HOST: source.GATEWAY_HOST ?? '',
    DISCORD_TOKEN: source.DISCORD_TOKEN ?? '',
    DISCORD_APPLICATION_ID: source.DISCORD_APPLICATION_ID ?? '',
    DISCORD_GUILD_ID: source.DISCORD_GUILD_ID ?? '',
    AWS_ACCESS_KEY_ID: source.AWS_ACCESS_KEY_ID ?? '',
    AWS_SECRET_ACCESS_KEY: source.AWS_SECRET_ACCESS_KEY ?? '',
    AWS_SESSION_TOKEN: source.AWS_SESSION_TOKEN ?? '',
    S3_BUCKET: source.S3_BUCKET ?? '',
    S3_REGION: source.S3_REGION ?? '',
    S3_ENDPOINT: source.S3_ENDPOINT ?? '',
    OBJECT_STORE_HOSTS: source.OBJECT_STORE_HOSTS ?? '',
    GH_APP_ID: source.GH_APP_ID ?? '',
    GH_APP_PRIVATE_KEY: source.GH_APP_PRIVATE_KEY ?? '',
    DISCORD_PRIVILEGED_INTENTS: source.DISCORD_PRIVILEGED_INTENTS ?? '',
    WORKSPACE_OPENCODE_TOKEN: source.WORKSPACE_OPENCODE_TOKEN ?? '',
    WORKSPACE_OPENCODE_AUTH: source.WORKSPACE_OPENCODE_AUTH ?? '',
    WORKSPACE_OPENCODE_URL: source.WORKSPACE_OPENCODE_URL ?? '',
    WORKSPACE_OPENCODE_MODEL: source.WORKSPACE_OPENCODE_MODEL ?? '',
    WORKSPACE_OPENCODE_CONFIG: source.WORKSPACE_OPENCODE_CONFIG ?? '',
    WORKSPACE_OPENCODE_READY_TIMEOUT_MS: source.WORKSPACE_OPENCODE_READY_TIMEOUT_MS ?? '',
    GATEWAY_TRIGGER_ROLE_ID: source.GATEWAY_TRIGGER_ROLE_ID ?? '',
    GATEWAY_WEBHOOK_SECRET: source.GATEWAY_WEBHOOK_SECRET ?? '',
    GATEWAY_PRESENCE_CHANNEL_ID: source.GATEWAY_PRESENCE_CHANNEL_ID ?? '',
    GATEWAY_OPERATOR_BIND_HOST: source.GATEWAY_OPERATOR_BIND_HOST ?? '',
    GATEWAY_OPERATOR_BIND_PORT: source.GATEWAY_OPERATOR_BIND_PORT ?? '',
    GATEWAY_OPERATOR_PUBLIC_ORIGIN: source.GATEWAY_OPERATOR_PUBLIC_ORIGIN ?? '',
    GATEWAY_OPERATOR_GITHUB_CLIENT_ID: source.GATEWAY_OPERATOR_GITHUB_CLIENT_ID ?? '',
    GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET: source.GATEWAY_OPERATOR_GITHUB_CLIENT_SECRET ?? '',
    GATEWAY_OPERATOR_CSRF_SECRET: source.GATEWAY_OPERATOR_CSRF_SECRET ?? '',
    GATEWAY_OPERATOR_ALLOWLIST: source.GATEWAY_OPERATOR_ALLOWLIST ?? '',
    GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS: source.GATEWAY_OPERATOR_OAUTH_ALLOWED_RETURN_PATHS ?? '',
    GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS: source.GATEWAY_OPERATOR_OAUTH_STATE_TTL_MS ?? '',
    GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS: source.GATEWAY_OPERATOR_OAUTH_MAX_OUTSTANDING_ATTEMPTS ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY: source.GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY: source.GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT: source.GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT ?? '',
    GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION: source.GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION ?? '',
    GATEWAY_BINDER_ALLOWLIST: source.GATEWAY_BINDER_ALLOWLIST ?? '',
    FRO_BOT_PAT: source.FRO_BOT_PAT ?? '',
    GATEWAY_VPC_IP: source.GATEWAY_VPC_IP ?? '',
    DASHBOARD_VPC_IP: source.DASHBOARD_VPC_IP ?? '',
    GATEWAY_IMAGE_DIGEST: source.GATEWAY_IMAGE_DIGEST ?? '',
    WORKSPACE_IMAGE_DIGEST: source.WORKSPACE_IMAGE_DIGEST ?? '',
  }
}

/** `bun --env-file=/dev/null run src/deploy.ts` in `apps/gateway`; a `.env` there never reaches the script (see lib/local-deploy). */
const PUSH_VAPID_INPUTS = [
  'GATEWAY_OPERATOR_PUSH_VAPID_PUBLIC_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_PRIVATE_KEY',
  'GATEWAY_OPERATOR_PUSH_VAPID_SUBJECT',
  'GATEWAY_OPERATOR_PUSH_VAPID_KEY_VERSION',
] as const

const OPERATOR_LISTENER_INPUTS = [
  'GATEWAY_OPERATOR_BIND_HOST',
  'GATEWAY_OPERATOR_BIND_PORT',
  'GATEWAY_OPERATOR_PUBLIC_ORIGIN',
] as const

export function getGatewayLocalDeployCommand(
  options: {forceRecreate: boolean; storeBacked?: boolean; disablePush?: boolean; disableOperator?: boolean},
  appDir = 'apps/gateway',
): LocalDeployCommand {
  return getAppLocalDeployCommand(appDir, [
    ...(options.forceRecreate ? ['--force-recreate'] : []),
    // Marks a run whose inputs came from the store, so the script stops before it removes push files that were simply never
    // stored (and the same for an operator listener the host runs). The workflow step passes it too; `--disable-push` and
    // `--disable-operator` are local only.
    ...(options.storeBacked === true ? ['--store-backed'] : []),
    ...(options.disablePush === true ? ['--disable-push'] : []),
    ...(options.disableOperator === true ? ['--disable-operator'] : []),
  ])
}

/**
 * The local deploy as `runLocalDeploy` runs it: the inputs `deploy:gateway` declares, from the store, and the two image
 * digests the caller passed by flag (the store never holds them). `disablePush` is a deliberate rollback of operator push and
 * needs the four push inputs empty.
 */
export function getGatewayLocalDeployPlan(
  options: {forceRecreate: boolean; disablePush?: boolean; disableOperator?: boolean},
  extra: Record<string, string> = {},
  appDir = 'apps/gateway',
): LocalDeployPlan {
  const {argv, cwd} = getGatewayLocalDeployCommand({...options, storeBacked: true}, appDir)
  return {
    app: 'gateway',
    inputs: 'deploy:gateway',
    command: 'gateway deploy',
    argv,
    cwd,
    buildEnv: (source, buildOptions) => {
      if (options.disablePush === true && PUSH_VAPID_INPUTS.some(name => (source[name] ?? '') !== '')) {
        throw new Error(
          '--disable-push confirms a deliberate rollback, but the store still holds at least one operator push VAPID input. A rollback has none: unset all four first, or leave --disable-push off to deploy with them. Nothing was changed.',
        )
      }
      if (options.disableOperator === true && OPERATOR_LISTENER_INPUTS.some(name => (source[name] ?? '') !== '')) {
        throw new Error(
          '--disable-operator confirms a deliberate rollback, but the store still holds at least one operator listener input. A rollback has none: unset the three listener inputs (and the four operator auth inputs) first, or leave --disable-operator off to deploy with them. Nothing was changed.',
        )
      }
      return getGatewayDeployEnv(source, buildOptions)
    },
    extra,
  }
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
      'Deploy the gateway. Default mode dispatches the GitHub Deploy router for gateway only (the job reads its inputs from the store), while --local runs apps/gateway deploy directly with Bun, its inputs read from the store with your session.',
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
    .option('--force-recreate', z.boolean().default(false).describe('Force recreate containers. Requires --local.'))
    .option(
      '--disable-push',
      z
        .boolean()
        .default(false)
        .describe(
          'Confirm a deliberate rollback of operator push: the four VAPID inputs are empty, and the deploy removes the host push files instead of stopping over them. Local mode only; refused if any VAPID input is set.',
        ),
    )
    .option(
      '--disable-operator',
      z
        .boolean()
        .default(false)
        .describe(
          'Confirm a deliberate rollback of the operator listener: its three inputs (and the four auth inputs) are empty, and the deploy turns the listener off instead of stopping over a host that runs it. Local mode only; refused if any listener input is set.',
        ),
    )
    .option(
      '--gateway-image-digest <digest>',
      z
        .string()
        .optional()
        .describe(
          'GATEWAY_IMAGE_DIGEST for this local run (sha256:<64 hex>). A workflow builds the image, so the store does not hold it. Local mode only.',
        ),
    )
    .option(
      '--workspace-image-digest <digest>',
      z
        .string()
        .optional()
        .describe(
          'WORKSPACE_IMAGE_DIGEST for this local run (sha256:<64 hex>). A workflow builds the image, so the store does not hold it. Local mode only.',
        ),
    )
    .example('# Dispatch the Deploy router for gateway (default mode); the store must be unsealed')
    .example('infra gateway deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra gateway deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra gateway deploy --local')
    .action(async options => {
      assertLocalOnlyFlags(options.local, [
        {flag: '--force-recreate', given: options.forceRecreate},
        {flag: '--gateway-image-digest', given: options.gatewayImageDigest !== undefined},
        {flag: '--workspace-image-digest', given: options.workspaceImageDigest !== undefined},
        {flag: '--disable-push', given: options.disablePush},
        {flag: '--disable-operator', given: options.disableOperator},
      ])
      if (options.local) {
        const {argv: command, cwd} = getGatewayLocalDeployCommand({
          forceRecreate: options.forceRecreate,
          storeBacked: true,
          disablePush: options.disablePush,
          disableOperator: options.disableOperator,
        })

        if (options.dryRun) {
          console.log('Dry run: local gateway deploy')
          console.log(`- command: ${command.join(' ')}`)
          console.log(`- cwd: ${cwd}`)
          console.log('- inputs: read from the store at run time (deploy:gateway); a dry run opens no session')
          return
        }

        // The two image digests exist only in the workflow that builds the images, so the store never holds them: a local
        // run takes them from these flags and from nowhere else.
        const extra: Record<string, string> = {}
        if (options.gatewayImageDigest !== undefined) extra.GATEWAY_IMAGE_DIGEST = options.gatewayImageDigest
        if (options.workspaceImageDigest !== undefined) extra.WORKSPACE_IMAGE_DIGEST = options.workspaceImageDigest

        await runLocalDeploy(
          getGatewayLocalDeployPlan(
            {
              forceRecreate: options.forceRecreate,
              disablePush: options.disablePush,
              disableOperator: options.disableOperator,
            },
            extra,
          ),
        )

        return
      }

      validateGatewayRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote gateway deploy')
        console.log(`- command: ${getGatewayRemoteDispatchCommand().join(' ')}`)
        console.log(`- workflow URL: ${WORKFLOW_URL}`)
        return
      }

      const child = Bun.spawn(getGatewayRemoteDispatchCommand(), {
        stdout: 'inherit',
        stderr: 'inherit',
      })

      const exitCode = await child.exited
      if (exitCode !== 0) {
        throw new Error(`Failed to dispatch the Deploy router for gateway (exit code ${exitCode})`)
      }

      console.log(`Workflow triggered: ${WORKFLOW_URL}`)
      console.log('Approve the gateway environment deployment in GitHub Actions to continue.')
      console.log('The deploy reads its inputs from the store: it stops before any host change if the store is sealed.')
    })
}
