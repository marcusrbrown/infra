import type {goke} from 'goke'

import {z} from 'zod'

import {getAppLocalDeployCommand, type LocalDeployCommand} from '../../lib/local-deploy'
import {runLocalDeploy, type LocalDeployPlan} from '../../lib/local-deploy-run'

const REPO = 'marcusrbrown/infra'
// The router is the only way into the dashboard deploy: the store's role for dashboard accepts a run of
// `deploy-dashboard.yaml` through `deploy.yaml` as its caller, and the callee has no trigger of its own. A dispatch with
// `app=dashboard` runs only it, and the router hands `version` and `digest` to the dashboard alone.
const ROUTER_WORKFLOW = 'deploy.yaml'
const WORKFLOW_URL = 'https://github.com/marcusrbrown/infra/actions/workflows/deploy.yaml'

// Mirrors the workflow's validate-inputs step regexes exactly.
const CALVER_RE = /^\d{4}\.\d{2}\.\d+$/
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/

type CliInstance = ReturnType<typeof goke>

// ─── Validation helpers ───────────────────────────────────────────────────────

function validateReleaseFlags(options: {imageVersion?: string; digest?: string; local: boolean}): void {
  const {imageVersion, digest, local} = options

  if (local && (imageVersion !== undefined || digest !== undefined)) {
    throw new Error(
      '--image-version and --digest are remote-only flags and cannot be used with --local. ' +
        'Remove --local to dispatch the GitHub Actions workflow with release flags.',
    )
  }

  if (imageVersion !== undefined && !CALVER_RE.test(imageVersion)) {
    throw new Error(
      `Invalid version ${JSON.stringify(imageVersion)}: must match YYYY.MM.N (e.g. 2026.06.47). ` +
        "Rejected: 'latest', semver, and injection strings are not accepted.",
    )
  }

  if (digest !== undefined && imageVersion === undefined) {
    throw new Error(
      '--digest requires --image-version. Either omit all release flags (no-version fallback) or provide --image-version (+ optional --digest).',
    )
  }

  if (digest !== undefined && !DIGEST_RE.test(digest)) {
    throw new Error(
      `Invalid digest ${JSON.stringify(digest)}: must match sha256:<64 hex chars> (e.g. sha256:abc...def). ` +
        'Rejected: malformed digests are not accepted.',
    )
  }
}

// ─── Remote argv builder ──────────────────────────────────────────────────────

function buildRemoteArgv(options: {imageVersion?: string; digest?: string}): string[] {
  const argv = ['gh', 'workflow', 'run', ROUTER_WORKFLOW, '--repo', REPO, '-f', 'app=dashboard']
  if (options.imageVersion !== undefined) {
    argv.push('-f', `version=${options.imageVersion}`)
  }
  if (options.digest !== undefined) {
    argv.push('-f', `digest=${options.digest}`)
  }
  return argv
}

function formatArgv(argv: string[]): string {
  return argv.map(arg => (/^[\w./:=@-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(' ')
}

// ─── Env helpers ─────────────────────────────────────────────────────────────

/**
 * The names a local deploy forwards to `apps/dashboard/src/deploy.ts`, besides PATH, HOME and SSH_AUTH_SOCK: the
 * `dashboard` Environment secrets and variables the workflow's Deploy step passes. Only names that are set cross.
 * Deliberately absent: `DEPLOY_VERSION` and `DEPLOY_DIGEST` (release inputs are remote-only; `--local` rejects them, so
 * an ambient value must not turn a local deploy into a versioned one) and every unrelated ambient variable.
 * `deploy.test.ts` checks this list against the names `apps/dashboard/src/deploy.ts` reads.
 */
export const DASHBOARD_LOCAL_DEPLOY_ENV = [
  'DASHBOARD_SSH_KEY',
  'DASHBOARD_DOMAIN',
  'DASHBOARD_GITHUB_APP_ID',
  'DASHBOARD_GITHUB_APP_KEY',
  'DASHBOARD_FRO_BOT_APP_ID',
  'DASHBOARD_FRO_BOT_APP_KEY',
  'DASHBOARD_OAUTH_CLIENT_ID',
  'DASHBOARD_OAUTH_CLIENT_SECRET',
  'DASHBOARD_OPERATOR_LOGIN',
  'DASHBOARD_COOKIE_KEY',
  'DASHBOARD_OPERATOR_PUSH_ENABLED',
  'GATEWAY_VPC_IP',
] as const

export function getDashboardDeployEnv(
  source: Record<string, string | undefined>,
  options: {certificate?: boolean} = {},
): Record<string, string> {
  const path = source.PATH
  const home = source.HOME
  const sshAuthSock = source.SSH_AUTH_SOCK
  const sshKey = source.DASHBOARD_SSH_KEY

  if (!path) {
    throw new Error('PATH is required for local deploy')
  }

  if (!home) {
    throw new Error('HOME is required for local deploy')
  }

  // A certificate run carries its own identity: it needs neither an agent nor a static key.
  if (options.certificate !== true && !sshAuthSock && !sshKey) {
    throw new Error(
      'Local deploy needs an SSH context: set SSH_AUTH_SOCK (ssh-agent) or DASHBOARD_SSH_KEY (key from env).',
    )
  }

  // A local deploy takes the push setting from the store, where it is required: exactly `true` or `false`. Anything else
  // stops here, before any remote action, and the value is not shown.
  const push = source.DASHBOARD_OPERATOR_PUSH_ENABLED
  if (push !== undefined && push !== 'true' && push !== 'false') {
    throw new Error(
      'DASHBOARD_OPERATOR_PUSH_ENABLED must be exactly true or false. Set it with `infra vault inputs set DASHBOARD_OPERATOR_PUSH_ENABLED`.',
    )
  }

  // Forward only names that are set: validateEnv in deploy.ts treats an empty string as set-but-invalid for the
  // required credentials, and uses presence to pick the SSH context.
  const forwarded: Record<string, string> = {}
  for (const name of DASHBOARD_LOCAL_DEPLOY_ENV) {
    const value = source[name]
    if (value !== undefined) {
      forwarded[name] = value
    }
  }

  return {
    PATH: path,
    HOME: home,
    ...(sshAuthSock ? {SSH_AUTH_SOCK: sshAuthSock} : {}),
    ...forwarded,
  }
}

/**
 * The command and working directory of a local deploy. The entry point runs directly under an empty `--env-file`: Bun
 * loads `.env` from its working directory, and a nested `bun run <script>` would do so again in the child, so a `.env`
 * (including a `DEPLOY_VERSION`) would reach the deploy script past the allowlist in `getDashboardDeployEnv`. See
 * `lib/local-deploy` for why the flag is not `--no-env-file`.
 */
export function getDashboardLocalDeployCommand(appDir = 'apps/dashboard'): LocalDeployCommand {
  return getAppLocalDeployCommand(appDir)
}

/** The local deploy as `runLocalDeploy` runs it: the inputs `deploy:dashboard` declares, from the store. */
export function getDashboardLocalDeployPlan(appDir = 'apps/dashboard'): LocalDeployPlan {
  const {argv, cwd} = getDashboardLocalDeployCommand(appDir)
  return {
    app: 'dashboard',
    inputs: 'deploy:dashboard',
    command: 'dashboard deploy',
    argv,
    cwd,
    buildEnv: getDashboardDeployEnv,
  }
}

export function validateDashboardRemotePreconditions(): void {
  if (!Bun.which('gh')) {
    throw new Error('gh CLI is required for remote deploy. Install gh and run `gh auth login`.')
  }
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerDashboardDeploy(cli: CliInstance): void {
  cli
    .command(
      'dashboard deploy',
      'Deploy the dashboard. Default mode dispatches the GitHub Deploy router for dashboard only (the job reads its inputs from the store), while --local runs apps/dashboard deploy directly with Bun, its inputs read from the store with your session.',
    )
    .option(
      '--local',
      z
        .boolean()
        .default(false)
        .describe('Run local deployment with Bun using apps/dashboard instead of triggering GitHub Actions.'),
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
      '--image-version <version>',
      z
        .string()
        .optional()
        .describe(
          'CalVer version to deploy (e.g. 2026.06.47). Remote-only. Triggers the versioned release path and requires dashboard environment approval. Must match YYYY.MM.N. Forwarded as -f version=<value> to the Deploy router.',
        ),
    )
    .option(
      '--digest <digest>',
      z
        .string()
        .optional()
        .describe(
          'Expected sha256 digest (e.g. sha256:abc...def). Remote-only. Requires --image-version. When set, the workflow fails if GHCR resolves the tag to a different digest. Must match sha256:<64 hex chars>.',
        ),
    )
    .example('# Trigger remote GitHub Actions deploy (default mode)')
    .example('infra dashboard deploy')
    .example('# Deploy a specific CalVer release via GitHub Actions')
    .example('infra dashboard deploy --image-version 2026.06.47')
    .example('# Deploy a specific release with digest cross-check')
    .example('infra dashboard deploy --image-version 2026.06.47 --digest sha256:<64 hex>')
    .example('# Validate local deploy preconditions and planned command')
    .example('infra dashboard deploy --local --dry-run')
    .example('# Run local deploy over a store certificate (infra login first; one Touch ID)')
    .example('infra dashboard deploy --local')
    .action(async options => {
      validateReleaseFlags({imageVersion: options.imageVersion, digest: options.digest, local: options.local})

      if (options.local) {
        const {argv: command, cwd} = getDashboardLocalDeployCommand()

        if (options.dryRun) {
          console.log('Dry run: local dashboard deploy')
          console.log(`- command: ${command.join(' ')}`)
          console.log(`- cwd: ${cwd}`)
          console.log('- inputs: read from the store at run time (deploy:dashboard); a dry run opens no session')
          return
        }

        await runLocalDeploy(getDashboardLocalDeployPlan())

        return
      }

      validateDashboardRemotePreconditions()

      const remoteArgv = buildRemoteArgv({imageVersion: options.imageVersion, digest: options.digest})

      if (options.dryRun) {
        console.log('Dry run: remote dashboard deploy')
        console.log(`- command: ${formatArgv(remoteArgv)}`)
        console.log(`- workflow URL: ${WORKFLOW_URL}`)
        return
      }

      const child = Bun.spawn(remoteArgv, {
        stdout: 'inherit',
        stderr: 'inherit',
      })

      const exitCode = await child.exited
      if (exitCode !== 0) {
        throw new Error(`Failed to dispatch the Deploy router for dashboard (exit code ${exitCode})`)
      }

      console.log(`Workflow triggered: ${WORKFLOW_URL}`)
      console.log('Approve the dashboard environment deployment in GitHub Actions to continue.')
      console.log('The deploy reads its inputs from the store: it stops before any host change if the store is sealed.')
    })
}
