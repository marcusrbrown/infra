import {describe, expect, it} from 'bun:test'

import {EMPTY_ENV_FILE_FLAG, getAppLocalDeployCommand, getBunExecutable, getScriptLocalDeployArgv} from './local-deploy'
import {LOCAL_SENTINEL_NAME, RELEASE_INPUT_NAME, runStubDeploy, SENTINEL_NAME} from './local-deploy-fixture'

describe('the flag that keeps .env out', () => {
  it('is an explicit empty --env-file, not --no-env-file, which Bun before 1.3.3 ignores', () => {
    expect(EMPTY_ENV_FILE_FLAG).toBe('--env-file=/dev/null')
    expect(getAppLocalDeployCommand('apps/example').argv).not.toContain('--no-env-file')
    expect(getScriptLocalDeployArgv('/script.ts')).not.toContain('--no-env-file')
  })

  // Bun that ignores --no-env-file behaves like Bun with no flag at all: this is what an old Bun did with the flag.
  it('would leak if the flag were ignored, as the old --no-env-file was on Bun before 1.3.3', async () => {
    const report = await runStubDeploy(({scriptPath, dir}) => ({argv: ['bun', scriptPath], cwd: dir}), {})

    expect(report.env[SENTINEL_NAME]).toBe('leaked')
    expect(report.env[LOCAL_SENTINEL_NAME]).toBe('leaked')
  })
})

describe('the Bun that runs the deploy script', () => {
  it('is the Bun that runs the CLI, not the first bun on PATH', () => {
    expect(getBunExecutable()).toBe(process.execPath)
    expect(getAppLocalDeployCommand('apps/example').argv[0]).toBe(process.execPath)
    expect(getScriptLocalDeployArgv('/script.ts')[0]).toBe(process.execPath)
  })

  it('can be overridden for a test', () => {
    expect(getAppLocalDeployCommand('apps/example', [], '/opt/bun/bin/bun').argv[0]).toBe('/opt/bun/bin/bun')
    expect(getScriptLocalDeployArgv('/script.ts', [], '/opt/bun/bin/bun')[0]).toBe('/opt/bun/bin/bun')
  })

  // Mixed versions: an older Bun, here a fake that exits 0 without running anything, comes first on PATH.
  it('runs the app-directory command on the current Bun when another bun is first on PATH', async () => {
    const report = await runStubDeploy(
      ({dir}) => getAppLocalDeployCommand(dir, ['--force']),
      {EXAMPLE_INPUT: 'kept'},
      {
        fakeBunFirstOnPath: true,
      },
    )

    expect(report.fakeBunCalled).toBe(false)
    expect(report.ran).toBe(true)
    expect(report.args).toEqual(['--force'])
    expect(report.env.EXAMPLE_INPUT).toBe('kept')
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
  })

  it('runs the script-path command on the current Bun when another bun is first on PATH', async () => {
    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: getScriptLocalDeployArgv(scriptPath), cwd: dir}),
      {EXAMPLE_INPUT: 'kept'},
      {fakeBunFirstOnPath: true},
    )

    expect(report.fakeBunCalled).toBe(false)
    expect(report.ran).toBe(true)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
  })

  // Guards the fixture: a command that says plain `bun` is taken over by the fake, runs nothing, and still exits 0.
  it('detects a command that resolves bun from PATH', async () => {
    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: ['bun', EMPTY_ENV_FILE_FLAG, scriptPath], cwd: dir}),
      {},
      {fakeBunFirstOnPath: true},
    )

    expect(report.fakeBunCalled).toBe(true)
    expect(report.ran).toBe(false)
    expect(report.exitCode).toBe(0)
  })
})

describe('getAppLocalDeployCommand', () => {
  it('runs the entry point under --env-file=/dev/null from the app directory', () => {
    expect(getAppLocalDeployCommand('apps/example')).toEqual({
      argv: [process.execPath, '--env-file=/dev/null', 'run', 'src/deploy.ts'],
      cwd: 'apps/example',
    })
  })

  it('passes flags after the script name', () => {
    expect(getAppLocalDeployCommand('apps/example', ['--force']).argv.slice(-2)).toEqual(['src/deploy.ts', '--force'])
  })

  it('keeps a .env in the app directory away from the script', async () => {
    const report = await runStubDeploy(({dir}) => getAppLocalDeployCommand(dir, ['--force']), {EXAMPLE_INPUT: 'kept'})

    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
    expect(report.env[RELEASE_INPUT_NAME]).toBeUndefined()
    expect(report.env[LOCAL_SENTINEL_NAME]).toBeUndefined()
    expect(report.env.EXAMPLE_INPUT).toBe('kept')
    expect(report.args).toEqual(['--force'])
  })

  // Guards the fixture itself: the command this replaced must leak, or the assertions above prove nothing.
  it('detects the leak of the old command (bun run <package script> in the app directory)', async () => {
    const report = await runStubDeploy(({dir}) => ({argv: ['bun', 'run', '--cwd', dir, 'deploy']}), {})

    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBe('leaked')
    expect(report.env[RELEASE_INPUT_NAME]).toBe('2026.06.50')
  })
})

describe('getScriptLocalDeployArgv', () => {
  it('runs the script by path under --env-file=/dev/null', () => {
    expect(getScriptLocalDeployArgv('/repo/apps/example/src/deploy.ts', ['--force'])).toEqual([
      process.execPath,
      '--env-file=/dev/null',
      '/repo/apps/example/src/deploy.ts',
      '--force',
    ])
  })

  it('keeps a .env in the working directory away from the script', async () => {
    const report = await runStubDeploy(
      ({dir, scriptPath}) => ({argv: getScriptLocalDeployArgv(scriptPath), cwd: dir}),
      {
        EXAMPLE_INPUT: 'kept',
      },
    )

    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBeUndefined()
    expect(report.env[RELEASE_INPUT_NAME]).toBeUndefined()
    expect(report.env[LOCAL_SENTINEL_NAME]).toBeUndefined()
    expect(report.env.EXAMPLE_INPUT).toBe('kept')
  })

  it('detects the leak of the old command (bun <script path> in a directory with a .env)', async () => {
    const report = await runStubDeploy(({dir, scriptPath}) => ({argv: ['bun', scriptPath], cwd: dir}), {})

    expect(report.exitCode).toBe(0)
    expect(report.env[SENTINEL_NAME]).toBe('leaked')
  })
})
