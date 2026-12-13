import {chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {createCapturedCtx, MockProcessExit} from '../lib/mcp-ctx-fixture'
import {fakeSessionStore, forbiddenFetch} from '../lib/vault/__fixtures__/fakes'
import {fakeKv, type FakeKvOptions} from '../lib/vault/__fixtures__/kv'
import {loadInputManifest} from '../lib/vault/input-manifest'
import {
  isProvisionCommand,
  PROVISION_SCRIPTS,
  runAction,
  runProvision,
  vaultKitNames,
  type ProvisionCommand,
  type RunDeps,
  type RunResult,
} from './run'

const manifest = loadInputManifest()

/** The refusal text of a run that stopped. Fails the test when the run did not stop. */
function failure(result: RunResult): string {
  if (result.ok) throw new Error('expected the run to stop, but it ran')
  return result.message
}

// Planted in the places a careless runner would read: a `.env` next to the script, and the shell that ran the CLI.
const DECOY = {
  DECOY_FROM_DOTENV: 'decoy-dotenv-value-1111',
  UMAMI_APP_SECRET_DOTENV: 'decoy-dotenv-umami-2222',
  // A name some commands do declare: only its value says whether the .env or the store supplied it.
  DIGITALOCEAN_ACCESS_TOKEN: 'decoy-do-token-from-dotenv-3333',
}
const SHELL_DECOY = {DECOY_FROM_SHELL: 'decoy-shell-value-4444', AWS_ACCESS_KEY_ID: 'decoy-shell-aws-5555'}

const PARENT_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: '/home/operator',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
  XDG_CONFIG_HOME: '/home/operator/.config',
  VAULT_HOST: 'vault.example.test',
  ...SHELL_DECOY,
}

interface Child {
  env: Record<string, string>
  args: string[]
  cwd: string
  exitCode: number
}

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'infra-run-'))
  for (const spec of Object.values(PROVISION_SCRIPTS)) {
    const path = join(root, spec.script)
    mkdirSync(dirname(path), {recursive: true})
    // The stub provision script: it reports its whole environment and arguments.
    writeFileSync(
      path,
      'console.log(JSON.stringify({env: process.env, args: process.argv.slice(2), cwd: process.cwd()}))\n',
    )
  }
  writeFileSync(
    join(root, '.env'),
    Object.entries(DECOY)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n'),
  )
})
afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

/** Runs the real child under the real `bun --env-file=/dev/null`, capturing what the stub script saw. */
function realSpawn(captured: Child[]): NonNullable<RunDeps['spawn']> {
  return (argv, options) => {
    const proc = Bun.spawn(argv, {cwd: options.cwd, env: options.env, stdout: 'pipe', stderr: 'pipe'})
    const exited = (async () => {
      const [text, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      const parsed = JSON.parse(text) as {env: Record<string, string>; args: string[]; cwd: string}
      captured.push({...parsed, exitCode})
      return exitCode
    })()
    return {exited}
  }
}

/** Every manifest input that lives in a record, set to a value that names it. Undeclared fields sit in the same records. */
function fullStore(): FakeKvOptions['records'] {
  const records: Record<string, Record<string, unknown>> = {}
  for (const input of Object.values(manifest.inputs)) {
    if (input.record === null) continue
    ;(records[input.record] ??= {})[input.name] = `store-value-of-${input.name}`
  }
  return records
}

function harness(options: {records?: FakeKvOptions['records']; kv?: FakeKvOptions} = {}) {
  const kv = fakeKv({records: options.records ?? fullStore(), ...options.kv})
  const session = fakeSessionStore()
  const captured: Child[] = []
  const logs: string[] = []
  const deps: RunDeps = {
    env: PARENT_ENV,
    fetch: kv.fetch,
    session: session.store,
    repoRoot: () => root,
    spawn: realSpawn(captured),
    log: line => logs.push(line),
  }
  return {kv, session, captured, logs, deps}
}

const STORE_COMMANDS = Object.keys(PROVISION_SCRIPTS).filter(
  command => command !== 'provision:vault',
) as ProvisionCommand[]

function declaredFromStore(command: string): string[] {
  return inputsForCommand(manifest, command)
    .filter(input => input.record !== null)
    .map(input => input.name)
    .toSorted()
}

describe('run provision:<app> gives the script exactly its declared names', () => {
  it.each(STORE_COMMANDS)('%s: the declared names and the process basics, none of the decoys', async command => {
    const h = harness()
    const result = await runProvision({command, args: []}, h.deps)
    expect(result).toEqual({ok: true, exitCode: 0})

    const [child] = h.captured
    expect(child).toBeDefined()
    const names = Object.keys(child?.env ?? {})
    const declared0 = new Set(declaredFromStore(command))
    for (const name of declaredFromStore(command)) {
      expect(child?.env[name], name).toBe(`store-value-of-${name}`)
    }
    // Nothing from the .env, the shell or an undeclared field of a record the command reads.
    for (const name of [...Object.keys(DECOY), ...Object.keys(SHELL_DECOY)]) {
      if (!declared0.has(name)) expect(names, name).not.toContain(name)
    }
    for (const value of [...Object.values(DECOY), ...Object.values(SHELL_DECOY)]) {
      expect(Object.values(child?.env ?? {}), 'a decoy value').not.toContain(value)
    }
    const basics = new Set(['PATH', 'HOME', 'XDG_CONFIG_HOME', 'SSH_AUTH_SOCK'])
    const declared = new Set(declaredFromStore(command))
    const extra = names.filter(name => !declared.has(name) && !basics.has(name))
    // Bun may add its own variables to a child (BUN_*, PWD); none of them is a name the manifest or a decoy owns.
    expect(
      extra.filter(name => !/^(?:BUN_|PWD$|OLDPWD$|SHLVL$|_$)/.test(name)),
      `${command} extra names`,
    ).toEqual([])
    expect(child?.cwd).toBe(realpathSync(root))
  })

  it('passes the arguments after -- to the script', async () => {
    const h = harness()
    await runProvision({command: 'provision:agent', args: ['--profile', 'fro-bot-storage', '--plan']}, h.deps)
    expect(h.captured[0]?.args).toEqual(['--profile', 'fro-bot-storage', '--plan'])
  })

  it('gives a script that reaches droplets the agent and a script that does not, no agent', async () => {
    const droplet = harness()
    await runProvision({command: 'provision:umami', args: []}, droplet.deps)
    expect(droplet.captured[0]?.env.SSH_AUTH_SOCK).toBe('/tmp/agent.sock')
    expect(droplet.captured[0]?.env.XDG_CONFIG_HOME).toBe('/home/operator/.config')

    const agent = harness()
    await runProvision({command: 'provision:agent', args: []}, agent.deps)
    expect(agent.captured[0]?.env).not.toHaveProperty('SSH_AUTH_SOCK')
    expect(agent.captured[0]?.env).not.toHaveProperty('XDG_CONFIG_HOME')
  })

  it('asks for Touch ID once and reads each declared record once', async () => {
    const h = harness()
    await runProvision({command: 'provision:gateway', args: []}, h.deps)
    expect(h.session.calls.filter(call => call === 'release')).toHaveLength(1)
    expect(h.session.reasons).toEqual(['run provision:gateway'])
    const records = [
      ...new Set(inputsForCommand(manifest, 'provision:gateway').flatMap(i => (i.record ? [i.record] : []))),
    ]
    expect(h.kv.reads.toSorted()).toEqual(records.toSorted())
  })

  it('names the inputs it passes, never a value', async () => {
    const h = harness()
    await runProvision({command: 'provision:umami', args: []}, h.deps)
    const output = h.logs.join('\n')
    expect(output).toContain('UMAMI_SSH_KEY_NAME')
    expect(output).not.toContain('store-value-of-')
  })

  it('reports an optional input the store lacks and still runs', async () => {
    const records = fullStore() ?? {}
    delete records['umami/deploy']
    const h = harness({records})
    const result = await runProvision({command: 'provision:umami', args: []}, h.deps)
    expect(result.ok).toBe(true)
    expect(h.logs.join('\n')).toContain('UMAMI_SSH_KEY')
    expect(h.captured[0]?.env).not.toHaveProperty('UMAMI_SSH_KEY')
  })
})

async function stopped(h: ReturnType<typeof harness>, command = 'provision:umami') {
  const result = await runProvision({command, args: []}, h.deps)
  expect(h.captured).toEqual([])
  return result
}

describe('run provision:<app> stops before the script starts', () => {
  it('names a missing required input and never a value', async () => {
    const records = fullStore() ?? {}
    delete records['config/hosts']
    const h = harness({records})
    const result = await stopped(h)
    expect(result.ok).toBe(false)
    const message = failure(result)
    expect(message).toContain('UMAMI_DOMAIN')
    expect(message).toContain('Nothing was run')
    expect(message).not.toContain('store-value-of-')
    // Other records' values were read, and none of them is in the message.
    for (const value of Object.values(DECOY)) expect(message).not.toContain(value)
  })

  it('stops on a sealed store before the Touch ID prompt, naming the next step', async () => {
    const h = harness()
    h.kv.state.seal = 'sealed'
    const result = await stopped(h)
    expect(failure(result)).toContain('infra vault unseal')
    expect(h.session.calls).toEqual([])
  })

  it('stops on an unreachable store before the Touch ID prompt, naming the next step', async () => {
    const h = harness()
    h.kv.state.seal = 'unreachable'
    const result = await stopped(h)
    expect(failure(result)).toContain('infra vault status')
    expect(h.session.calls).toEqual([])
  })

  it('stops on a denied record, naming the record and the next step', async () => {
    const h = harness({kv: {denied: ['umami/deploy']}})
    const result = await stopped(h)
    expect(failure(result)).toContain('umami/deploy')
    expect(failure(result)).toContain('infra login')
  })

  it('stops when Touch ID is refused, with nothing read', async () => {
    const h = harness()
    const refused = fakeSessionStore({
      release: {ok: false, failure: {kind: 'cancelled', message: 'Touch ID was cancelled.'}},
    })
    const result = await stopped({...h, deps: {...h.deps, session: refused.store}})
    expect(result.ok).toBe(false)
    expect(h.kv.reads).toEqual([])
  })

  it('does not run under GitHub Actions and sends nothing', async () => {
    const h = harness()
    const guard = forbiddenFetch()
    const result = await stopped({
      ...h,
      deps: {...h.deps, env: {...PARENT_ENV, GITHUB_ACTIONS: 'true'}, fetch: guard.fetch},
    })
    expect(failure(result)).toContain('GitHub Actions')
    expect(guard.calls()).toBe(0)
  })

  it('refuses a command that is not a provision command', async () => {
    const h = harness()
    const result = await runProvision({command: 'deploy:umami', args: []}, h.deps)
    expect(failure(result)).toContain('provision:umami')
    expect(isProvisionCommand('deploy:umami')).toBe(false)
    expect(h.captured).toEqual([])
  })
})

function kitFile(text: string, mode = 0o600): string {
  const path = join(root, 'kit.env')
  writeFileSync(path, text, {mode})
  chmodSync(path, mode)
  return path
}

describe('provision:gateway takes no AWS credential', () => {
  // provision-droplet.ts never uses them (the lifecycle rule is an operator procedure that is not called from
  // provisioning), and they are the gateway's runtime S3 keys: they belong to deploy:gateway only.
  it('hands the child none of the gateway runtime AWS names, though the store holds them', async () => {
    const h = harness()
    await runProvision({command: 'provision:gateway', args: []}, h.deps)
    const names = Object.keys(h.captured[0]?.env ?? {})
    for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) {
      expect(names, name).not.toContain(name)
    }
    expect(inputsForCommand(manifest, 'deploy:gateway').map(input => input.name)).toContain('AWS_ACCESS_KEY_ID')
  })
})

describe('run provision:vault never resolves from the store', () => {
  const KIT = {
    VAULT_SSH_KEY: 'kit-ssh-key-aaaa',
    VAULT_DEX_GITHUB_CLIENT_ID: 'kit-dex-id-bbbb',
    VAULT_DEX_GITHUB_CLIENT_SECRET: 'kit-dex-secret-cccc',
    VAULT_OIDC_CLIENT_SECRET: 'kit-oidc-secret-dddd',
    DIGITALOCEAN_ACCESS_TOKEN: 'kit-do-token-eeee',
  }
  const kitText = (entries: Record<string, string> = KIT): string =>
    Object.entries(entries)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n')

  function kitHarness() {
    const guard = forbiddenFetch()
    const session = fakeSessionStore()
    const captured: Child[] = []
    const prompts: string[] = []
    const deps: RunDeps = {
      env: PARENT_ENV,
      fetch: guard.fetch,
      session: session.store,
      repoRoot: () => root,
      spawn: realSpawn(captured),
      log: () => undefined,
      prompt: async message => {
        prompts.push(message)
        const name = /^(\w+) from/.exec(message)?.[1] ?? ''
        return (KIT as Record<string, string>)[name] ?? ''
      },
    }
    return {guard, session, captured, prompts, deps}
  }

  it('runs from a 0600 kit file with no store, no session and no .env', async () => {
    const h = kitHarness()
    const result = await runProvision({command: 'provision:vault', args: ['--kit-file', kitFile(kitText())]}, h.deps)
    expect(result).toEqual({ok: true, exitCode: 0})

    expect(h.guard.calls()).toBe(0)
    expect(h.session.calls).toEqual([])
    const env = h.captured[0]?.env ?? {}
    for (const [name, value] of Object.entries(KIT)) expect(env[name], name).toBe(value)
    // The kit names no host, so it is the fixed public name: the shell's VAULT_HOST (a decoy here) never redirects it.
    expect(env.VAULT_HOST).toBe('vault.fro.bot')
    for (const name of [...Object.keys(DECOY), ...Object.keys(SHELL_DECOY)]) {
      // The decoy .env also names DIGITALOCEAN_ACCESS_TOKEN: the kit's value wins and the .env's never appears.
      if (name === 'DIGITALOCEAN_ACCESS_TOKEN') expect(env[name]).toBe(KIT.DIGITALOCEAN_ACCESS_TOKEN)
      else expect(Object.keys(env), name).not.toContain(name)
    }
    expect(h.captured[0]?.args).toEqual([])
  })

  it('forwards the script arguments that are not kit options', async () => {
    const h = kitHarness()
    await runProvision({command: 'provision:vault', args: ['--check-exists', '--kit-file', kitFile(kitText())]}, h.deps)
    expect(h.captured[0]?.args).toEqual(['--check-exists'])
  })

  it('takes each input at a hidden prompt with --kit-prompt', async () => {
    const h = kitHarness()
    const result = await runProvision({command: 'provision:vault', args: ['--kit-prompt']}, h.deps)
    expect(result).toEqual({ok: true, exitCode: 0})
    expect(h.prompts.length).toBe(vaultKitNames(manifest).length)
    expect(h.captured[0]?.env.VAULT_SSH_KEY).toBe(KIT.VAULT_SSH_KEY)
    expect(h.guard.calls()).toBe(0)
  })

  it('has no fallback: no kit option means nothing runs, and neither the store nor .env is tried', async () => {
    const h = kitHarness()
    const result = await runProvision({command: 'provision:vault', args: []}, h.deps)
    expect(failure(result)).toContain('--kit-file')
    expect(h.captured).toEqual([])
    expect(h.guard.calls()).toBe(0)
    expect(h.session.calls).toEqual([])
  })

  it('refuses both options at once', async () => {
    const h = kitHarness()
    const result = await runProvision(
      {command: 'provision:vault', args: ['--kit-prompt', '--kit-file', kitFile(kitText())]},
      h.deps,
    )
    expect(failure(result)).toContain('alternatives')
    expect(h.captured).toEqual([])
  })

  it('refuses a kit file other users can read, and names the fix', async () => {
    const h = kitHarness()
    const result = await runProvision(
      {command: 'provision:vault', args: ['--kit-file', kitFile(kitText(), 0o644)]},
      h.deps,
    )
    expect(failure(result)).toContain('chmod 600')
    expect(failure(result)).not.toContain(KIT.VAULT_SSH_KEY)
    expect(h.captured).toEqual([])
  })

  it('refuses a kit file that names something the vault does not take, by name', async () => {
    const h = kitHarness()
    const path = kitFile(kitText({...KIT, CLIPROXY_MANAGEMENT_KEY: 'kit-extra-ffff'}))
    const result = await runProvision({command: 'provision:vault', args: ['--kit-file', path]}, h.deps)
    expect(failure(result)).toContain('CLIPROXY_MANAGEMENT_KEY')
    expect(failure(result)).not.toContain('kit-extra-ffff')
    expect(h.captured).toEqual([])
  })

  it('names a missing required kit input and never a value', async () => {
    const h = kitHarness()
    const {VAULT_OIDC_CLIENT_SECRET: _omitted, ...partial} = KIT
    const result = await runProvision(
      {command: 'provision:vault', args: ['--kit-file', kitFile(kitText(partial))]},
      h.deps,
    )
    expect(failure(result)).toContain('VAULT_OIDC_CLIENT_SECRET')
    expect(failure(result)).not.toContain(KIT.VAULT_SSH_KEY)
    expect(h.captured).toEqual([])
  })

  describe('the restore and rehearsal selectors', () => {
    const UUID = '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'
    const REHEARSAL = [
      '--restore-uuid',
      UUID,
      '--data-volume',
      'vault-data-rehearsal-a1',
      '--droplet-name',
      'vault-rehearsal-a1',
      '--firewall-name',
      'vault-fw-rehearsal-a1',
    ]
    // The shell holds decoys for the same four names: the command never reads them.
    const DECOYS = {
      VAULT_RESTORE_UUID: '11111111-2222-3333-4444-555555555555',
      VAULT_DATA_VOLUME: 'vault-data-decoy',
      VAULT_DROPLET_NAME: 'vault-decoy',
      VAULT_FIREWALL_NAME: 'vault-fw-decoy',
    }

    it('reach the child from the flags, and are not passed on as script arguments', async () => {
      const h = kitHarness()
      const args = ['--kit-file', kitFile(kitText()), ...REHEARSAL, '--check']
      const result = await runProvision({command: 'provision:vault', args}, h.deps)
      expect(result).toEqual({ok: true, exitCode: 0})
      const child = h.captured[0]
      expect(child?.env).toMatchObject({
        VAULT_RESTORE_UUID: UUID,
        VAULT_DATA_VOLUME: 'vault-data-rehearsal-a1',
        VAULT_DROPLET_NAME: 'vault-rehearsal-a1',
        VAULT_FIREWALL_NAME: 'vault-fw-rehearsal-a1',
      })
      expect(child?.args).toEqual(['--check'])
    })

    it('never come from the parent environment', async () => {
      const h = kitHarness()
      const deps = {...h.deps, env: {...PARENT_ENV, ...DECOYS}}
      await runProvision({command: 'provision:vault', args: ['--kit-file', kitFile(kitText())]}, deps)
      const names = Object.keys(h.captured[0]?.env ?? {})
      for (const name of Object.keys(DECOYS)) expect(names, name).not.toContain(name)
    })

    it('an ordinary restore passes the UUID alone', async () => {
      const h = kitHarness()
      await runProvision(
        {command: 'provision:vault', args: ['--kit-file', kitFile(kitText()), '--restore-uuid', UUID]},
        {...h.deps, env: {...PARENT_ENV, ...DECOYS}},
      )
      const env = h.captured[0]?.env ?? {}
      expect(env.VAULT_RESTORE_UUID).toBe(UUID)
      for (const name of ['VAULT_DATA_VOLUME', 'VAULT_DROPLET_NAME', 'VAULT_FIREWALL_NAME']) {
        expect(Object.keys(env), name).not.toContain(name)
      }
    })

    it.each([
      [
        'a rehearsal missing its firewall name',
        ['--restore-uuid', UUID, '--droplet-name', 'vault-rehearsal-a1', '--data-volume', 'vault-data-rehearsal-a1'],
      ],
      ['a droplet name with no restore', ['--droplet-name', 'vault-rehearsal-a1']],
      ['a data volume other than the default with no restore', ['--data-volume', 'vault-data-restore-2026']],
      ['a malformed UUID', ['--restore-uuid', 'not-a-uuid']],
    ])('refuses %s before reading the kit or spawning anything', async (_label, selectorArgs) => {
      const h = kitHarness()
      const result = await runProvision(
        {command: 'provision:vault', args: ['--kit-file', kitFile(kitText()), ...selectorArgs]},
        h.deps,
      )
      expect(result.ok).toBe(false)
      expect(h.captured).toEqual([])
      expect(h.guard.calls()).toBe(0)
    })

    it('are not accepted by the store-backed provision commands', async () => {
      const h = harness()
      const result = await runProvision({command: 'provision:umami', args: ['--restore-uuid', UUID]}, h.deps)
      // They are the vault's alone: for another script they are just arguments, and never become environment.
      expect(result.ok).toBe(true)
      expect(Object.keys(h.captured[0]?.env ?? {})).not.toContain('VAULT_RESTORE_UUID')
    })
  })

  it('declares the manifest names for the vault as offline-kit only', () => {
    const names = inputsForCommand(manifest, 'provision:vault')
    expect(names.length).toBeGreaterThan(0)
    for (const input of names) {
      expect(input.record, input.name).toBeNull()
      expect(input.recovery, input.name).toBe('offline-kit')
    }
  })
})

describe('the root package.json wrappers', () => {
  const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..')
  const rootScripts = (
    JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {scripts: Record<string, string>}
  ).scripts
  const CLI = 'bun --env-file=/dev/null packages/cli/src/cli.ts'

  it.each(Object.keys(PROVISION_SCRIPTS))('%s delegates to `infra run` under an empty env file', command => {
    expect(rootScripts[command]).toBe(`${CLI} run ${command} --`)
  })

  it.each(Object.keys(PROVISION_SCRIPTS))('%s runs the script the app package has always run', command => {
    const app = command.split(':')[1] ?? ''
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'apps', app, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(pkg.scripts.provision).toBe(
      `bun run ${PROVISION_SCRIPTS[command as ProvisionCommand].script.replace(`apps/${app}/`, '')}`,
    )
  })

  it.each(['broker', 'cliproxy', 'dashboard', 'gateway', 'traces', 'umami', 'vault', 'vpn'])(
    'deploy:%s delegates to the local deploy of the CLI under an empty env file',
    app => {
      expect(rootScripts[`deploy:${app}`]).toBe(`${CLI} ${app} deploy --local`)
    },
  )

  it('leaves no wrapper that runs an app script directly, where Bun would load the root .env', () => {
    for (const [name, script] of Object.entries(rootScripts)) {
      if (!/^(?:deploy|provision):/.test(name)) continue
      expect(script, name).toContain('--env-file=/dev/null')
      expect(script, name).not.toMatch(/\bbun run apps\//)
    }
  })

  it('has a wrapper for every provision command the table runs, and for no other', () => {
    expect(
      Object.keys(rootScripts)
        .filter(name => name.startsWith('provision:'))
        .toSorted(),
    ).toEqual(Object.keys(PROVISION_SCRIPTS).toSorted())
  })
})

describe('the provision script table', () => {
  it('has one entry per provision command the manifest declares, and no other', () => {
    const declared = new Set<string>()
    for (const input of Object.values(manifest.inputs)) {
      for (const use of input.uses) if (use.startsWith('provision:')) declared.add(use)
    }
    expect([...declared].toSorted()).toEqual(Object.keys(PROVISION_SCRIPTS).toSorted())
  })
})

async function cli(args: string[]): Promise<{exitCode: number; stderr: string; stdout: string}> {
  const proc = Bun.spawn([process.execPath, '--env-file=/dev/null', join(import.meta.dir, '..', 'cli.ts'), ...args], {
    // No VAULT_HOST and no network is needed: every case here stops before the store is asked.
    env: {PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root, NO_COLOR: '1'},
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return {exitCode, stderr, stdout}
}

describe('the CLI entry point passes what follows -- to the command', () => {
  it('refuses a command that is not a provision command', async () => {
    const result = await cli(['run', 'deploy:umami', '--'])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('provision:umami')
  })

  it('hands the vault its kit options after -- and stops with no kit', async () => {
    const none = await cli(['run', 'provision:vault', '--'])
    expect(none.exitCode).toBe(1)
    expect(none.stderr).toContain('--kit-file')

    const missing = await cli(['run', 'provision:vault', '--', '--kit-file', join(root, 'absent.env')])
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain('does not exist')
  })
})

describe('runAction', () => {
  it('reports a stop on stderr and exits 1', async () => {
    const h = harness()
    h.kv.state.seal = 'sealed'
    const {ctx, captured} = createCapturedCtx()
    await expect(runAction('provision:umami', [], ctx, h.deps)).rejects.toThrow(MockProcessExit)
    expect(captured.stderr.join('\n')).toContain('sealed')
    expect(captured.exit?.code).toBe(1)
  })

  it("exits with the script's own code", async () => {
    const h = harness()
    const {ctx, captured} = createCapturedCtx()
    const exiting: RunDeps = {...h.deps, spawn: () => ({exited: Promise.resolve(3)})}
    await expect(runAction('provision:umami', [], ctx, exiting)).rejects.toThrow(MockProcessExit)
    expect(captured.exit?.code).toBe(3)
  })
})
