import {describe, expect, it} from 'bun:test'

import {EMPTY_ENV_FILE_FLAG, getAppLocalDeployCommand, getScriptLocalDeployArgv} from './local-deploy'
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

describe('getAppLocalDeployCommand', () => {
  it('runs the entry point under --env-file=/dev/null from the app directory', () => {
    expect(getAppLocalDeployCommand('apps/example')).toEqual({
      argv: ['bun', '--env-file=/dev/null', 'run', 'src/deploy.ts'],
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
      'bun',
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
