import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {fakeSessionStore} from '../lib/vault/__fixtures__/fakes'
import {fakeKv, type FakeKvOptions} from '../lib/vault/__fixtures__/kv'
import {loadInputManifest} from '../lib/vault/input-manifest'
import {PROVISION_SCRIPTS, runProvision, type ProvisionCommand, type RunDeps} from './run'

const manifest = loadInputManifest()
const PROVISIONER = join(import.meta.dir, '../../../../apps/agent/server/provision.ts')

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'infra-run-stdout-'))
  for (const spec of Object.values(PROVISION_SCRIPTS)) {
    const path = join(root, spec.script)
    mkdirSync(dirname(path), {recursive: true})
    writeFileSync(path, 'console.log(JSON.stringify({stub: true}))\n')
  }
})
afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

/** Every manifest input that lives in a record, except the named ones, set to a value that names it. */
function storeWithout(skip: readonly string[] = []): FakeKvOptions['records'] {
  const records: Record<string, Record<string, unknown>> = {}
  for (const input of Object.values(manifest.inputs)) {
    if (input.record === null || skip.includes(input.name)) continue
    ;(records[input.record] ??= {})[input.name] = `store-value-of-${input.name}`
  }
  return records
}

/** Captures what the wrapper itself writes to stdout and stderr while `run` executes. */
async function captureWrapperOutput<T>(run: () => Promise<T>): Promise<{result: T; stdout: string; stderr: string}> {
  const stdout: string[] = []
  const stderr: string[] = []
  const original = {
    log: console.log,
    info: console.info,
    error: console.error,
    warn: console.warn,
    write: process.stdout.write.bind(process.stdout),
  }
  console.log = (...parts: unknown[]) => {
    stdout.push(`${parts.join(' ')}\n`)
  }
  console.info = (...parts: unknown[]) => {
    stdout.push(`${parts.join(' ')}\n`)
  }
  console.error = (...parts: unknown[]) => {
    stderr.push(`${parts.join(' ')}\n`)
  }
  console.warn = (...parts: unknown[]) => {
    stderr.push(`${parts.join(' ')}\n`)
  }
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
    return true
  }) as typeof process.stdout.write
  try {
    const result = await run()
    return {result, stdout: stdout.join(''), stderr: stderr.join('')}
  } finally {
    console.log = original.log
    console.info = original.info
    console.error = original.error
    console.warn = original.warn
    process.stdout.write = original.write
  }
}

function pipedSpawn(childStdout: string[]): NonNullable<RunDeps['spawn']> {
  return (argv, options) => {
    const proc = Bun.spawn(argv, {cwd: options.cwd, env: options.env, stdout: 'pipe', stderr: 'pipe'})
    const exited = (async () => {
      const [text, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      childStdout.push(text)
      return exitCode
    })()
    return {exited}
  }
}

describe('infra run keeps stdout for the script', () => {
  const COMMANDS = Object.keys(PROVISION_SCRIPTS).filter(command => command !== 'provision:vault') as ProvisionCommand[]

  it.each(COMMANDS)('%s: its own notices go to stderr, none to stdout', async command => {
    const kv = fakeKv({records: storeWithout()})
    const childStdout: string[] = []
    const deps: RunDeps = {
      env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/home/operator', VAULT_HOST: 'vault.example.test'},
      fetch: kv.fetch,
      session: fakeSessionStore().store,
      repoRoot: () => root,
      spawn: pipedSpawn(childStdout),
    }
    const {result, stdout, stderr} = await captureWrapperOutput(() => runProvision({command, args: []}, deps))
    expect(result).toEqual({ok: true, exitCode: 0})
    expect(stdout).toBe('')
    expect(stderr).toContain(`${command}:`)
    expect(childStdout.join('')).toBe('{"stub":true}\n')
  })

  it('reports an optional input the store lacks on stderr too', async () => {
    const kv = fakeKv({records: storeWithout(['AGENT_REPOSITORY_ID'])})
    const deps: RunDeps = {
      env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/home/operator', VAULT_HOST: 'vault.example.test'},
      fetch: kv.fetch,
      session: fakeSessionStore().store,
      repoRoot: () => root,
      spawn: pipedSpawn([]),
    }
    const {stdout, stderr} = await captureWrapperOutput(() =>
      runProvision({command: 'provision:agent', args: []}, deps),
    )
    expect(stdout).toBe('')
    expect(stderr).toContain('AGENT_REPOSITORY_ID')
  })
})

describe('provision:agent with --repo writes a JSON-only handoff to stdout', () => {
  it('forwards --repo, resolves the identity with gh and leaves stdout as exactly one manifest', async () => {
    const bin = join(root, 'bin')
    mkdirSync(bin, {recursive: true})
    const ghLog = join(root, 'gh-args.txt')
    const gh = join(bin, 'gh')
    writeFileSync(
      gh,
      `#!/bin/sh\necho "$@" >> '${ghLog}'\nprintf '%s' '{"id":987654,"name":"Widget","owner":{"id":4242,"login":"Acme"}}'\n`,
    )
    chmodSync(gh, 0o755)

    // The stub provisioner runs the real flag handling and prints one manifest, as the real script does.
    writeFileSync(
      join(root, PROVISION_SCRIPTS['provision:agent'].script),
      `import {applyRepositoryFlags} from ${JSON.stringify(PROVISIONER)}
const env = await applyRepositoryFlags(process.argv.slice(2), process.env, {log: line => console.error(line)})
console.log(
  JSON.stringify({
    profile: 'single-workflow',
    owner: env.AGENT_REPOSITORY_OWNER,
    repo: env.AGENT_REPOSITORY_NAME,
    repository_id: env.AGENT_REPOSITORY_ID,
    repository_owner_id: env.AGENT_REPOSITORY_OWNER_ID,
    argv: process.argv.slice(2),
  }),
)
`,
    )

    const absent = [
      'AGENT_REPOSITORY_OWNER',
      'AGENT_REPOSITORY_NAME',
      'AGENT_REPOSITORY_ID',
      'AGENT_REPOSITORY_OWNER_ID',
    ]
    const kv = fakeKv({records: storeWithout(absent)})
    const childStdout: string[] = []
    const deps: RunDeps = {
      env: {
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: '/home/operator',
        VAULT_HOST: 'vault.example.test',
      },
      fetch: kv.fetch,
      session: fakeSessionStore().store,
      repoRoot: () => root,
      spawn: pipedSpawn(childStdout),
    }
    const args = ['--profile', 'single-workflow', '--repo', 'acme/widget', '--plan']
    const {result, stdout, stderr} = await captureWrapperOutput(() =>
      runProvision({command: 'provision:agent', args}, deps),
    )
    expect(result).toEqual({ok: true, exitCode: 0})

    // `bun run provision:agent -- … > handoff.json` is the wrapper's stdout followed by the script's stdout.
    const handoff = stdout + childStdout.join('')
    const manifestLines = handoff.split('\n').filter(line => line.trim() !== '')
    expect(manifestLines).toHaveLength(1)
    expect(JSON.parse(handoff)).toEqual({
      profile: 'single-workflow',
      owner: 'Acme',
      repo: 'Widget',
      repository_id: '987654',
      repository_owner_id: '4242',
      argv: args,
    })
    expect(readFileSync(ghLog, 'utf8').trim()).toBe('api repos/acme/widget')
    expect(stderr).toContain('provision:agent:')
  }, 30_000)
})
