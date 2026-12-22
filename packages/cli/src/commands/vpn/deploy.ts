import type {goke} from 'goke'

import {z} from 'zod'

import {getAppLocalDeployCommand, type LocalDeployCommand} from '../../lib/local-deploy'
import {runLocalDeploy, type LocalDeployPlan} from '../../lib/local-deploy-run'
import {assertLocalOnlyFlags} from '../../lib/local-only-flags'

const REPO = 'marcusrbrown/infra'
// The router is the only way into the vpn deploy: the store's role for vpn accepts a run of `deploy-vpn.yaml` through
// `deploy.yaml` as its caller, and the callee has no trigger of its own. A dispatch with `app=vpn` runs only it.
const ROUTER_WORKFLOW = 'deploy.yaml'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy.yaml'

type CliInstance = ReturnType<typeof goke>

// ─── Env helpers ─────────────────────────────────────────────────────────────

export function getVpnDeployEnv(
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
    VPN_HOST: source.VPN_HOST ?? '',
  }
}

/** `bun --env-file=/dev/null run src/deploy.ts` in `apps/vpn`; a `.env` there never reaches the script (see lib/local-deploy). */
export function getVpnLocalDeployCommand(options: {forceServerKey: boolean}, appDir = 'apps/vpn'): LocalDeployCommand {
  return getAppLocalDeployCommand(appDir, options.forceServerKey ? ['--force-server-key'] : [])
}

/** The local deploy as `runLocalDeploy` runs it: the inputs `deploy:vpn` declares, from the store. */
export function getVpnLocalDeployPlan(options: {forceServerKey: boolean}, appDir = 'apps/vpn'): LocalDeployPlan {
  const {argv, cwd} = getVpnLocalDeployCommand(options, appDir)
  return {app: 'vpn', inputs: 'deploy:vpn', command: 'vpn deploy', argv, cwd, buildEnv: getVpnDeployEnv}
}

/** The remote deploy: dispatch the router with the vpn target, so only the vpn job runs. */
export function getVpnRemoteDispatchCommand(): string[] {
  return ['gh', 'workflow', 'run', ROUTER_WORKFLOW, '--repo', REPO, '-f', 'app=vpn']
}

export function validateVpnRemotePreconditions(): void {
  if (!Bun.which('gh')) {
    throw new Error('gh CLI is required for remote deploy. Install gh and run `gh auth login`.')
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerVpnDeploy(cli: CliInstance): void {
  cli
    .command(
      'vpn deploy',
      'Deploy the VPN. Default mode dispatches the GitHub Deploy router for vpn only (the job reads its inputs from the store), while --local runs apps/vpn deploy directly with Bun, its inputs read from the store with your session.',
    )
    .option(
      '--local',
      z
        .boolean()
        .default(false)
        .describe('Run local deployment with Bun using apps/vpn instead of triggering GitHub Actions.'),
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
      '--force-server-key',
      z
        .boolean()
        .default(false)
        .describe(
          'Force regeneration of the server WireGuard keypair. Requires --local. WARNING: invalidates all existing client configs.',
        ),
    )
    .example('# Dispatch the Deploy router for vpn (default mode); the store must be unsealed')
    .example('infra vpn deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra vpn deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra vpn deploy --local')
    .action(async options => {
      assertLocalOnlyFlags(
        options.local,
        [{flag: '--force-server-key', given: options.forceServerKey}],
        // A dry run stays a dry run: without the flag, the suggested command would rotate the key.
        `infra vpn deploy --local --force-server-key${options.dryRun ? ' --dry-run' : ''}`,
      )
      if (options.local) {
        const {argv: command, cwd} = getVpnLocalDeployCommand({forceServerKey: options.forceServerKey})

        if (options.dryRun) {
          console.log('Dry run: local vpn deploy')
          console.log(`- command: ${command.join(' ')}`)
          console.log(`- cwd: ${cwd}`)
          console.log('- inputs: read from the store at run time (deploy:vpn); a dry run opens no session')
          return
        }

        await runLocalDeploy(getVpnLocalDeployPlan({forceServerKey: options.forceServerKey}))

        return
      }

      validateVpnRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote vpn deploy')
        console.log(`- command: ${getVpnRemoteDispatchCommand().join(' ')}`)
        console.log(`- workflow URL: ${WORKFLOW_URL}`)
        return
      }

      const child = Bun.spawn(getVpnRemoteDispatchCommand(), {
        stdout: 'inherit',
        stderr: 'inherit',
      })

      const exitCode = await child.exited
      if (exitCode !== 0) {
        throw new Error(`Failed to dispatch the Deploy router for vpn (exit code ${exitCode})`)
      }

      console.log(`Workflow triggered: ${WORKFLOW_URL}`)
      console.log('Approve the vpn environment deployment in GitHub Actions to continue.')
      console.log('The deploy reads its inputs from the store: it stops before any host change if the store is sealed.')
    })
}
