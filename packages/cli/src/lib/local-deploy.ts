/**
 * Commands for `infra <app> deploy --local`.
 *
 * Bun loads `.env` from its working directory at start-up, and a nested `bun run <script>` does so again in the child.
 * So a `.env` next to the deploy script reaches it past the allowlisted env the CLI builds (`get*DeployEnv`). Every local
 * deploy therefore runs its entry point directly under `--no-env-file`, and the child sees only the env the CLI passes.
 */

export interface LocalDeployCommand {
  argv: string[]
  cwd: string
}

/**
 * Run `apps/<app>/src/deploy.ts` from the app directory. Replaces `bun run --cwd apps/<app> deploy`: the package
 * script's own `bun run` would load `apps/<app>/.env` again. `deploy.test.ts` of each app pins `src/deploy.ts` to the
 * package's `deploy` script.
 */
export function getAppLocalDeployCommand(appDir: string, args: readonly string[] = []): LocalDeployCommand {
  return {argv: ['bun', '--no-env-file', 'run', 'src/deploy.ts', ...args], cwd: appDir}
}

/**
 * Run a deploy script by absolute path and keep the caller's working directory. For the apps whose script resolves its
 * own files from `import.meta.dir`.
 */
export function getScriptLocalDeployArgv(deployScriptPath: string, args: readonly string[] = []): string[] {
  return ['bun', '--no-env-file', deployScriptPath, ...args]
}
