import type {goke} from 'goke'

import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {getScriptLocalDeployArgv} from '../../lib/local-deploy'
import {localDeployUsesCertificate, openLocalDeployIdentity} from '../../lib/local-deploy-identity'
import {findRepoRoot} from '../../lib/repo-root'

const REPO = 'marcusrbrown/infra'
const WORKFLOW_NAME = 'Deploy CLIProxy'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy-cliproxy.yaml'

type CliInstance = ReturnType<typeof goke>

export function resolveLocalDeployScriptPath(): string {
  return join(findRepoRoot(), 'apps', 'cliproxy', 'src', 'deploy.ts')
}

/** `bun --env-file=/dev/null <script>`: a `.env` in the working directory never reaches the script (see lib/local-deploy). */
export function getLocalDeployCommand(deployScriptPath: string, options: {forceConfig: boolean}): string[] {
  return getScriptLocalDeployArgv(deployScriptPath, options.forceConfig ? ['--force-config'] : [])
}

export function getLocalDeployEnv(options: {certificate?: boolean} = {}): Record<string, string> {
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
    CLIPROXY_DOMAIN: process.env.CLIPROXY_DOMAIN ?? '',
    CLIPROXY_MANAGEMENT_KEY: process.env.CLIPROXY_MANAGEMENT_KEY ?? '',
    CLIPROXY_OPENCODE_GO_KEY: process.env.CLIPROXY_OPENCODE_GO_KEY ?? '',
    CLIPROXY_API_KEY: process.env.CLIPROXY_API_KEY ?? '',
  }
}

export function validateLocalPreconditions(options: {certificate?: boolean} = {}): {deployScriptPath: string} {
  const deployScriptPath = resolveLocalDeployScriptPath()
  if (!existsSync(deployScriptPath)) {
    throw new Error(`Local deploy script not found at expected path: ${deployScriptPath}`)
  }

  getLocalDeployEnv(options)

  return {deployScriptPath}
}

export function validateRemotePreconditions(): void {
  if (!Bun.which('gh')) {
    throw new Error('gh CLI is required for remote deploy. Install gh and run `gh auth login`.')
  }
}

export function registerCliproxyDeploy(cli: CliInstance): void {
  cli
    .command(
      'cliproxy deploy',
      'Deploy CLIProxyAPI. Default mode triggers the GitHub Deploy CLIProxy workflow, while --local runs apps/cliproxy/src/deploy.ts directly with Bun.',
    )
    .option(
      '--local',
      z
        .boolean()
        .default(false)
        .describe(
          'Run local deployment with Bun using apps/cliproxy/src/deploy.ts instead of triggering GitHub Actions.',
        ),
    )
    .option(
      '--force-config',
      z
        .boolean()
        .default(false)
        .describe(
          'Force upload config.yaml even if it exists on the server. WARNING: overwrites runtime API keys and settings.',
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
    .example('# Trigger remote GitHub Actions deploy (default mode)')
    .example('infra cliproxy deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra cliproxy deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra cliproxy deploy --local')
    .action(async options => {
      if (options.local) {
        const certificate = localDeployUsesCertificate('cliproxy')
        const {deployScriptPath} = validateLocalPreconditions({certificate})
        const env = getLocalDeployEnv({certificate})
        const command = getLocalDeployCommand(deployScriptPath, {forceConfig: options.forceConfig})

        if (options.dryRun) {
          console.log('Dry run: local CLIProxyAPI deploy')
          console.log(`- deploy script: ${deployScriptPath}`)
          console.log(`- command: ${command.join(' ')}`)
          if (options.forceConfig) {
            console.log('- WARNING: --force-config will overwrite server config.yaml (wipes API keys)')
          }
          console.log(`- CLIPROXY_DOMAIN=${env.CLIPROXY_DOMAIN || '(unset)'}`)
          // Presence only: the keys themselves are never printed.
          console.log(`- CLIPROXY_OPENCODE_GO_KEY: ${env.CLIPROXY_OPENCODE_GO_KEY ? 'set' : '(unset)'}`)
          console.log(`- CLIPROXY_API_KEY: ${env.CLIPROXY_API_KEY ? 'set' : '(unset)'}`)
          console.log(
            '- OpenCode Go step: applied after oauth-model-alias when enabled in settings.json (requires both keys)',
          )
          return
        }

        const identity = await openLocalDeployIdentity({app: 'cliproxy', command: 'cliproxy deploy'})
        try {
          const child = Bun.spawn(command, {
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

      validateRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote CLIProxyAPI deploy')
        console.log(`- command: gh workflow run ${WORKFLOW_NAME} --repo ${REPO}`)
        console.log(`- workflow URL: ${WORKFLOW_URL}`)
        return
      }

      const child = Bun.spawn(['gh', 'workflow', 'run', WORKFLOW_NAME, '--repo', REPO], {
        stdout: 'inherit',
        stderr: 'inherit',
      })

      const exitCode = await child.exited
      if (exitCode !== 0) {
        throw new Error(`Failed to trigger ${WORKFLOW_NAME} workflow (exit code ${exitCode})`)
      }

      console.log(`Workflow triggered: ${WORKFLOW_URL}`)
      console.log('Approve the cliproxy environment deployment in GitHub Actions to continue.')
    })
}
