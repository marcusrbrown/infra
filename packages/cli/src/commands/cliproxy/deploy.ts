import type {goke} from 'goke'

import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {getScriptLocalDeployArgv} from '../../lib/local-deploy'
import {runLocalDeploy, type LocalDeployPlan} from '../../lib/local-deploy-run'
import {assertLocalOnlyFlags} from '../../lib/local-only-flags'
import {findRepoRoot} from '../../lib/repo-root'

const REPO = 'marcusrbrown/infra'
// The router is the only way into the cliproxy deploy: the store's role for cliproxy accepts a run of `deploy-cliproxy.yaml`
// through `deploy.yaml` as its caller, and the callee has no trigger of its own. A dispatch with `app=cliproxy` runs only it.
const ROUTER_WORKFLOW = 'deploy.yaml'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy.yaml'

/** The remote deploy: dispatch the router with the cliproxy target, so only the cliproxy job runs. */
export function getRemoteDispatchCommand(): string[] {
  return ['gh', 'workflow', 'run', ROUTER_WORKFLOW, '--repo', REPO, '-f', 'app=cliproxy']
}

type CliInstance = ReturnType<typeof goke>

export function resolveLocalDeployScriptPath(): string {
  return join(findRepoRoot(), 'apps', 'cliproxy', 'src', 'deploy.ts')
}

/** `bun --env-file=/dev/null <script>`: a `.env` in the working directory never reaches the script (see lib/local-deploy). */
export function getLocalDeployCommand(deployScriptPath: string, options: {forceConfig: boolean}): string[] {
  return getScriptLocalDeployArgv(deployScriptPath, options.forceConfig ? ['--force-config'] : [])
}

export function getLocalDeployEnv(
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
    CLIPROXY_DOMAIN: source.CLIPROXY_DOMAIN ?? '',
    CLIPROXY_MANAGEMENT_KEY: source.CLIPROXY_MANAGEMENT_KEY ?? '',
    CLIPROXY_OPENCODE_GO_KEY: source.CLIPROXY_OPENCODE_GO_KEY ?? '',
    CLIPROXY_API_KEY: source.CLIPROXY_API_KEY ?? '',
  }
}

/** The script is where it should be. The inputs and the SSH context are checked once the store has answered. */
export function validateLocalPreconditions(): {deployScriptPath: string} {
  const deployScriptPath = resolveLocalDeployScriptPath()
  if (!existsSync(deployScriptPath)) {
    throw new Error(`Local deploy script not found at expected path: ${deployScriptPath}`)
  }

  return {deployScriptPath}
}

/** The local deploy as `runLocalDeploy` runs it: the inputs `deploy:cliproxy` declares, from the store. */
export function getLocalDeployPlan(deployScriptPath: string, options: {forceConfig: boolean}): LocalDeployPlan {
  return {
    app: 'cliproxy',
    inputs: 'deploy:cliproxy',
    command: 'cliproxy deploy',
    argv: getLocalDeployCommand(deployScriptPath, options),
    buildEnv: getLocalDeployEnv,
  }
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
      'Deploy CLIProxyAPI. Default mode dispatches the GitHub Deploy router for cliproxy only (the job reads its inputs from the store), while --local runs apps/cliproxy/src/deploy.ts directly with Bun.',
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
          'Force upload config.yaml even if it exists on the server. Requires --local. WARNING: overwrites runtime API keys and settings.',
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
    .example('# Dispatch the Deploy router for cliproxy (default mode); the store must be unsealed')
    .example('infra cliproxy deploy')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra cliproxy deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra cliproxy deploy --local')
    .action(async options => {
      assertLocalOnlyFlags(options.local, [{flag: '--force-config', given: options.forceConfig}])
      if (options.local) {
        const {deployScriptPath} = validateLocalPreconditions()
        const command = getLocalDeployCommand(deployScriptPath, {forceConfig: options.forceConfig})

        if (options.dryRun) {
          console.log('Dry run: local CLIProxyAPI deploy')
          console.log(`- deploy script: ${deployScriptPath}`)
          console.log(`- command: ${command.join(' ')}`)
          if (options.forceConfig) {
            console.log('- WARNING: --force-config will overwrite server config.yaml (wipes API keys)')
          }
          console.log('- inputs: read from the store at run time (deploy:cliproxy); a dry run opens no session')
          console.log(
            '- OpenCode Go step: applied after oauth-model-alias when enabled in settings.json (requires both keys)',
          )
          return
        }

        await runLocalDeploy(getLocalDeployPlan(deployScriptPath, {forceConfig: options.forceConfig}))

        return
      }

      validateRemotePreconditions()

      if (options.dryRun) {
        console.log('Dry run: remote CLIProxyAPI deploy')
        console.log(`- command: ${getRemoteDispatchCommand().join(' ')}`)
        console.log(`- workflow URL: ${WORKFLOW_URL}`)
        return
      }

      const child = Bun.spawn(getRemoteDispatchCommand(), {
        stdout: 'inherit',
        stderr: 'inherit',
      })

      const exitCode = await child.exited
      if (exitCode !== 0) {
        throw new Error(`Failed to dispatch the Deploy router for cliproxy (exit code ${exitCode})`)
      }

      console.log(`Workflow triggered: ${WORKFLOW_URL}`)
      console.log('Approve the cliproxy environment deployment in GitHub Actions to continue.')
      console.log('The deploy reads its inputs from the store: it stops before any host change if the store is sealed.')
    })
}
