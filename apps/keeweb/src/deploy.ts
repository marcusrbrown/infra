#!/usr/bin/env bun

/**
 * The KeeWeb CI deploy: `infra ci exec --app keeweb -- bun --no-env-file src/deploy.ts [--nginx]`.
 *
 * `ci exec` has read `KEEWEB_SSH_KEY` from the store and hands it here as an environment variable. `deploy.sh` is a shell
 * script (one of the two approved) that runs ssh, rsync and scp, and it reads the key from a file: this entry writes the
 * key to a 0600 file in a private directory, runs the script with only that file's path, and removes the file whatever
 * the script did. The key never reaches an argument list, and the script's environment holds the path and PATH and HOME,
 * nothing else.
 */

import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

const SCRIPT = resolve(import.meta.dir, '..', 'deploy.sh')
const KEY_FILE_ENV = 'KEEWEB_SSH_KEY_FILE'
const USAGE = 'Usage: bun src/deploy.ts [--nginx]'

export interface DeployOpts {
  /** Default `process.env`. */
  env?: Record<string, string | undefined>
  /** Runs the command and returns its exit code. `env` is the whole of what the command sees. */
  spawn?: (argv: string[], options: {env: Record<string, string>}) => Promise<number>
  /** Where the private directory is made. Default the OS temporary directory. */
  tempRoot?: string
  /** The script to run. Default `apps/keeweb/deploy.sh`. */
  script?: string
}

const defaultSpawn: NonNullable<DeployOpts['spawn']> = async (argv, options) =>
  Bun.spawn(argv, {env: options.env, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit'}).exited

export async function deploy(args: readonly string[] = [], opts: DeployOpts = {}): Promise<void> {
  const env = opts.env ?? process.env
  const spawn = opts.spawn ?? defaultSpawn

  if (args.some(arg => arg !== '--nginx') || args.length > 1) {
    throw new Error(`deploy.ts takes --nginx or nothing. ${USAGE}`)
  }
  const key = env.KEEWEB_SSH_KEY
  if (key === undefined || key.trim() === '') {
    throw new Error('KEEWEB_SSH_KEY is not set: the CI deploy has no agent and no certificate. Nothing was run.')
  }

  const dir = mkdtempSync(join(opts.tempRoot ?? tmpdir(), 'keeweb-deploy-'))
  try {
    const keyFile = join(dir, 'id')
    writeFileSync(keyFile, key.endsWith('\n') ? key : `${key}\n`, {mode: 0o600})
    // In case a umask narrowed the mode the file was made with.
    chmodSync(keyFile, 0o600)

    let exitCode: number
    try {
      exitCode = await spawn(['bash', opts.script ?? SCRIPT, ...args], {
        env: {
          PATH: env.PATH ?? '/usr/bin:/bin',
          HOME: env.HOME ?? '/tmp',
          [KEY_FILE_ENV]: keyFile,
        },
      })
    } catch {
      // The cause is dropped on purpose: a spawn error can quote the environment it was given.
      throw new Error('deploy.sh could not be started.')
    }
    if (exitCode !== 0) throw new Error(`deploy.sh failed with exit code ${exitCode}`)
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

if (import.meta.main) {
  deploy(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'The KeeWeb deploy failed.')
    process.exit(1)
  })
}
