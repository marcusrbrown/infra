/**
 * Commands for `infra <app> deploy --local`.
 *
 * Bun loads `.env` (and `.env.local`, `.env.<NODE_ENV>`) from its working directory at start-up, and a nested
 * `bun run <script>` does so again in the child. So a `.env` next to the deploy script reaches it past the allowlisted
 * env the CLI builds (`get*DeployEnv`). Every local deploy therefore runs its entry point directly, with an explicit
 * empty env file, and the child sees only the env the CLI passes.
 *
 * Why `--env-file=/dev/null` and not `--no-env-file`: Bun before 1.3.3 silently ignores `--no-env-file` and still loads
 * `.env`. An explicit `--env-file` replaces the default files in every Bun that has the flag (1.0.12 and later, checked
 * on macOS and Linux up to 1.4.5), and the file may be empty. Bun before 1.0.12 rejects the flag, prints its help and
 * runs nothing. POSIX only: `/dev/null` has no Windows counterpart here, and local deploys need ssh anyway.
 */
export const EMPTY_ENV_FILE_FLAG = '--env-file=/dev/null'

/**
 * The Bun that runs the CLI, not the first `bun` on PATH. The two can differ (a project pin, a stale install, a shim
 * ahead of the one `bunx` started), and a `bun` older than 1.0.12 rejects `--env-file`, prints its help and exits 0
 * without running the deploy. The bundle always runs under Bun (its shebang is `#!/usr/bin/env bun` and it does not
 * start under Node), so `process.execPath` is a Bun binary that passed the `engines.bun` floor.
 */
export function getBunExecutable(): string {
  return process.execPath
}

export interface LocalDeployCommand {
  argv: string[]
  cwd: string
}

/**
 * Run `apps/<app>/src/deploy.ts` from the app directory. Replaces `bun run --cwd apps/<app> deploy`: the package
 * script's own `bun run` would load `apps/<app>/.env` again. `deploy.test.ts` of each app pins `src/deploy.ts` to the
 * package's `deploy` script.
 */
export function getAppLocalDeployCommand(
  appDir: string,
  args: readonly string[] = [],
  bun: string = getBunExecutable(),
): LocalDeployCommand {
  return {argv: [bun, EMPTY_ENV_FILE_FLAG, 'run', 'src/deploy.ts', ...args], cwd: appDir}
}

/**
 * Run a deploy script by absolute path and keep the caller's working directory. For the apps whose script resolves its
 * own files from `import.meta.dir`.
 */
export function getScriptLocalDeployArgv(
  deployScriptPath: string,
  args: readonly string[] = [],
  bun: string = getBunExecutable(),
): string[] {
  return [bun, EMPTY_ENV_FILE_FLAG, deployScriptPath, ...args]
}
