import {chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

/** What the stub deploy script saw: its whole environment and the arguments after the script name. */
export interface StubDeployReport {
  env: Record<string, string>
  args: string[]
  exitCode: number
  stderr: string
  /** The stub script ran and printed its report. False when a different program stood in for it. */
  ran: boolean
  /** The fake `bun` that `fakeBunFirstOnPath` puts first on PATH was started. */
  fakeBunCalled: boolean
}

export interface StubDeployLayout {
  /** A directory holding `src/deploy.ts` (the stub), a `.env` with sentinels, and the old `deploy` package script. */
  dir: string
  scriptPath: string
}

export const SENTINEL_NAME = 'SENTINEL'
export const LOCAL_SENTINEL_NAME = 'SENTINEL_LOCAL'
export const RELEASE_INPUT_NAME = 'DEPLOY_VERSION'

/**
 * Run a command built by the code under test against a stub deploy script in a temp directory. The directory also holds
 * a `.env` with `SENTINEL` and `DEPLOY_VERSION`, a `.env.local` with `SENTINEL_LOCAL`, and the package script the old commands ran, so the same fixture
 * exercises the old and the new command. The child gets only PATH, HOME and `allowlisted`, as a real local deploy does.
 * With `fakeBunFirstOnPath` a `bun` that records a marker and exits 0 comes first on PATH, like an older Bun ahead of
 * the one that runs the CLI.
 */
export async function runStubDeploy(
  build: (layout: StubDeployLayout) => {argv: string[]; cwd?: string},
  allowlisted: Record<string, string>,
  options: {fakeBunFirstOnPath?: boolean} = {},
): Promise<StubDeployReport> {
  const dir = mkdtempSync(join(tmpdir(), 'local-deploy-'))
  try {
    const scriptPath = join(dir, 'src', 'deploy.ts')
    mkdirSync(join(dir, 'src'))
    writeFileSync(scriptPath, 'console.log(JSON.stringify({env: process.env, args: process.argv.slice(2)}))\n')
    writeFileSync(join(dir, '.env'), `${SENTINEL_NAME}=leaked\n${RELEASE_INPUT_NAME}=2026.06.50\n`)
    writeFileSync(join(dir, '.env.local'), `${LOCAL_SENTINEL_NAME}=leaked\n`)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({scripts: {deploy: 'bun run src/deploy.ts'}}))

    const fakeBin = join(dir, 'fake-bin')
    const marker = join(dir, 'fake-bun-called')
    if (options.fakeBunFirstOnPath) {
      mkdirSync(fakeBin)
      writeFileSync(join(fakeBin, 'bun'), `#!/bin/sh\necho called > '${marker}'\nexit 0\n`)
      chmodSync(join(fakeBin, 'bun'), 0o755)
    }
    const path = [...(options.fakeBunFirstOnPath ? [fakeBin] : []), process.env.PATH ?? ''].join(':')

    const {argv, cwd} = build({dir, scriptPath})
    const proc = Bun.spawn(argv, {
      ...(cwd === undefined ? {} : {cwd}),
      env: {PATH: path, HOME: process.env.HOME ?? '', ...allowlisted},
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const fakeBunCalled = existsSync(marker)
    if (exitCode !== 0 || !stdout.startsWith('{')) {
      return {env: {}, args: [], exitCode, stderr, ran: false, fakeBunCalled}
    }

    const parsed = JSON.parse(stdout) as {env: Record<string, string>; args: string[]}
    return {env: parsed.env, args: parsed.args, exitCode, stderr, ran: true, fakeBunCalled}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}
