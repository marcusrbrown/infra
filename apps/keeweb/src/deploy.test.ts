import {existsSync, readFileSync, statSync} from 'node:fs'
import {mkdtemp, readdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {deploy} from './deploy'

const KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  'a-keeweb-test-key-line-two-0001',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n')

const ENV = {PATH: '/usr/local/bin:/usr/bin', HOME: '/home/runner', KEEWEB_SSH_KEY: KEY}

let tempRoot = ''

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'keeweb-deploy-test-'))
})

afterEach(async () => {
  await rm(tempRoot, {recursive: true, force: true})
})

interface Seen {
  argv: string[]
  env: Record<string, string>
  keyFile: string
  mode: number
  dirMode: number
  content: string
}

/** A spawn that records what the child could see, while it runs. */
function recorder(exitCode = 0) {
  const seen: Seen[] = []
  const spawn = async (argv: string[], options: {env: Record<string, string>}): Promise<number> => {
    const keyFile = options.env.KEEWEB_SSH_KEY_FILE ?? ''
    seen.push({
      argv,
      env: options.env,
      keyFile,
      mode: statSync(keyFile).mode & 0o777,
      dirMode: statSync(dirname(keyFile)).mode & 0o777,
      content: readFileSync(keyFile, 'utf8'),
    })
    return exitCode
  }
  return {seen, spawn}
}

describe('keeweb deploy.ts: the CI deploy entry', () => {
  it('writes the key to a 0600 file in a private directory and runs deploy.sh with only that path', async () => {
    const run = recorder()
    await deploy([], {env: ENV, spawn: run.spawn, tempRoot, script: '/repo/apps/keeweb/deploy.sh'})
    expect(run.seen).toHaveLength(1)
    const [child] = run.seen
    expect(child?.argv).toEqual(['bash', '/repo/apps/keeweb/deploy.sh'])
    expect(child?.mode).toBe(0o600)
    expect(child?.dirMode).toBe(0o700)
    expect(child?.content).toBe(`${KEY}\n`)
    expect(child?.keyFile.startsWith(tempRoot)).toBe(true)
    // The child sees the file's path and PATH/HOME, and not the key itself.
    expect(child?.env).toEqual({PATH: ENV.PATH, HOME: ENV.HOME, KEEWEB_SSH_KEY_FILE: child?.keyFile ?? ''})
    expect(JSON.stringify(child?.argv)).not.toContain('PRIVATE KEY')
  })

  it('passes --nginx through to deploy.sh, and nothing else', async () => {
    const run = recorder()
    await deploy(['--nginx'], {env: ENV, spawn: run.spawn, tempRoot, script: 'deploy.sh'})
    expect(run.seen[0]?.argv).toEqual(['bash', 'deploy.sh', '--nginx'])
  })

  it('keeps a key that already ends in a newline as it is', async () => {
    const run = recorder()
    await deploy([], {env: {...ENV, KEEWEB_SSH_KEY: `${KEY}\n`}, spawn: run.spawn, tempRoot})
    expect(run.seen[0]?.content).toBe(`${KEY}\n`)
  })

  it('removes the key file and its directory after a deploy that succeeds', async () => {
    const run = recorder()
    await deploy([], {env: ENV, spawn: run.spawn, tempRoot})
    expect(existsSync(run.seen[0]?.keyFile ?? '')).toBe(false)
    expect(await readdir(tempRoot)).toEqual([])
  })

  it('removes the key file when deploy.sh fails, and says the exit code and never the key', async () => {
    const run = recorder(23)
    const failure = await deploy([], {env: ENV, spawn: run.spawn, tempRoot}).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    expect(String((failure as Error).message)).toContain('23')
    expect(String((failure as Error).message)).not.toContain('PRIVATE KEY')
    expect(existsSync(run.seen[0]?.keyFile ?? '')).toBe(false)
    expect(await readdir(tempRoot)).toEqual([])
  })

  it('removes the key file when the child cannot be started', async () => {
    let keyFile = ''
    const failure = await deploy([], {
      env: ENV,
      tempRoot,
      spawn: async (_argv, options) => {
        keyFile = options.env.KEEWEB_SSH_KEY_FILE ?? ''
        throw new Error(`spawn failed with ${JSON.stringify(options.env)}`)
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    // The cause is dropped on purpose: a spawn error can quote the environment it was given.
    expect(String((failure as Error).message)).not.toContain('PRIVATE KEY')
    expect(keyFile).not.toBe('')
    expect(existsSync(keyFile)).toBe(false)
    expect(await readdir(tempRoot)).toEqual([])
  })

  it('stops before it makes anything when the key is missing or blank, naming the input', async () => {
    for (const KEEWEB_SSH_KEY of [undefined, '', '  \n']) {
      const run = recorder()
      const failure = await deploy([], {env: {...ENV, KEEWEB_SSH_KEY}, spawn: run.spawn, tempRoot}).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(String((failure as Error).message), String(KEEWEB_SSH_KEY)).toContain('KEEWEB_SSH_KEY')
      expect(run.seen).toEqual([])
      expect(await readdir(tempRoot)).toEqual([])
    }
  })

  it('refuses an argument deploy.sh does not take, before it makes anything', async () => {
    const run = recorder()
    const failure = await deploy(['--force'], {env: ENV, spawn: run.spawn, tempRoot}).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(String((failure as Error).message)).toContain('--nginx')
    expect(run.seen).toEqual([])
    expect(await readdir(tempRoot)).toEqual([])
  })
})
