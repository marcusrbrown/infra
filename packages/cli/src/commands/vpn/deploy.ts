import type {goke} from 'goke'

import {z} from 'zod'

import {getAppLocalDeployCommand, type LocalDeployCommand} from '../../lib/local-deploy'
import {localDeployUsesCertificate, openLocalDeployIdentity} from '../../lib/local-deploy-identity'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
}

const REPO = 'marcusrbrown/infra'
const WORKFLOW_NAME = 'Deploy VPN'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy-vpn.yaml'

type CliInstance = ReturnType<typeof goke>

// ─── Env helpers ─────────────────────────────────────────────────────────────

export function getVpnDeployEnv(options: {certificate?: boolean} = {}): Record<string, string> {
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
    VPN_HOST: process.env.VPN_HOST ?? '',
  }
}

/** `bun --env-file=/dev/null run src/deploy.ts` in `apps/vpn`; a `.env` there never reaches the script (see lib/local-deploy). */
export function getVpnLocalDeployCommand(options: {forceServerKey: boolean}, appDir = 'apps/vpn'): LocalDeployCommand {
  return getAppLocalDeployCommand(appDir, options.forceServerKey ? ['--force-server-key'] : [])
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
      'Deploy the VPN. Default mode triggers the GitHub Deploy VPN workflow, while --local runs apps/vpn deploy directly with Bun.',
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
          'Force regeneration of the server WireGuard keypair. WARNING: invalidates all existing client configs.',
        ),
    )
    .example('# Trigger remote GitHub Actions deploy (default mode)')
    .example('infra vpn deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra vpn deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra vpn deploy --local')
    .action(async options => {
      if (options.local) {
        const {argv: command, cwd} = getVpnLocalDeployCommand({forceServerKey: options.forceServerKey})

        if (options.dryRun) {
          console.log('Dry run: local vpn deploy')
          console.log(`- command: ${command.join(' ')}`)
          console.log(`- cwd: ${cwd}`)
          return
        }

        const certificate = localDeployUsesCertificate('vpn')
        const env = getVpnDeployEnv({certificate})

        const identity = await openLocalDeployIdentity({app: 'vpn', command: 'vpn deploy'})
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

      validateVpnRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote vpn deploy')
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
      console.log('Approve the vpn environment deployment in GitHub Actions to continue.')
    })
}
