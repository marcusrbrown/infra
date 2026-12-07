import {Buffer} from 'node:buffer'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout} from 'bun:test'

import {fakeSessionStore, fakeStore} from '../../lib/vault/__fixtures__/fakes'
import {
  renderInstallScript,
  renderReadbackScript,
  renderRunScript,
  runSnapshotToken,
  type HostPaths,
  type SshRun,
} from './snapshot-token'

// Each test runs the real scripts in a real shell with stub commands, as `ssh-ca-trust.test.ts` does. A slow run is not a failure.
setDefaultTimeout(30_000)

const NEW_TOKEN = 'hvs.new-snapshot-token-0000000001'
const NEW_ACCESSOR = 'acc-new-0001'
const OLD_TOKEN = 'hvs.old-snapshot-token-0000000001'
const OLD_ACCESSOR = 'acc-old-0001'
const SECONDS_360_DAYS = 360 * 86_400

/** `dash` is the shell of the Debian and Ubuntu hosts, and the command runs the scripts under bash. */
const SHELLS = ['sh', ...(Bun.which('dash') === null ? [] : ['dash'])]

interface Sandbox {
  base: string
  bin: string
  dir: string
  paths: HostPaths
}

let sandbox: Sandbox

// `flock` is not on every dev machine (macOS has none), so a stub stands in. It is a mkdir lock whose holder is the
// calling shell, taken over once that process is gone, as the kernel frees a flock when its holder dies. `-n` fails at
// once and `-w N` polls for N seconds. `lock-busy`: a `-n` call fails, as if another run held the lock when it asked. `lock-busy-w`:
// a waiting call fails, as if the lock never freed up. `wait-cap`: a waiting call gives up after that many seconds. `hold-curl`: the snapshot
// call signals `curl-started`, then blocks until `release` exists.
// `fail-curl`: the snapshot endpoint rejects the token. `empty-curl`: it answers with no body. `only-token`: it accepts
// only the token that text names. `fail-mv` and `kill-in-mv`: the commit rename fails, or kills the script outright
// (SIGKILL: no trap runs). `fail-systemctl`: the snapshot service fails.
const STUBS: Record<string, string> = {
  flock: `#!/bin/sh
echo "flock $*" >> "$SANDBOX_LOG"
wait=0
if [ "$1" = -w ]; then wait=$2; fi
if [ "$1" = -n ] && [ -e "$SANDBOX_CTL/lock-busy" ]; then exit 1; fi
if [ "$1" = -w ] && [ -e "$SANDBOX_CTL/lock-busy-w" ]; then exit 1; fi
if [ -e "$SANDBOX_CTL/wait-cap" ]; then
  cap=$(cat "$SANDBOX_CTL/wait-cap")
  if [ "$wait" -gt "$cap" ]; then wait=$cap; fi
fi
lock="$SANDBOX_CTL/lockdir"
tries=$((wait * 20))
while :; do
  if mkdir "$lock" 2>/dev/null; then echo "$PPID" > "$lock/pid"; exit 0; fi
  holder=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$lock"; continue; fi
  if [ "$tries" -le 0 ]; then exit 1; fi
  tries=$((tries - 1))
  sleep 0.05
done
`,
  curl: `#!/bin/sh
header=''; out=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --header) header="\${2#@}"; shift ;;
    --output) out="$2"; shift ;;
  esac
  shift
done
echo "curl header=$header" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/hold-curl" ]; then
  : > "$SANDBOX_CTL/curl-started"
  while [ ! -e "$SANDBOX_CTL/release" ]; do sleep 0.05; done
fi
if [ -e "$SANDBOX_CTL/term-in-curl" ]; then kill -TERM "$PPID"; sleep 1; exit 1; fi
if [ -e "$SANDBOX_CTL/fail-curl" ]; then exit 22; fi
if [ -e "$SANDBOX_CTL/only-token" ] && ! grep -qF -- "$(cat "$SANDBOX_CTL/only-token")" "$header"; then exit 22; fi
if [ -e "$SANDBOX_CTL/empty-curl" ]; then : > "$out"; exit 0; fi
echo snapshot-bytes > "$out"
exit 0
`,
  // A real `sync` flushes the whole machine and dominates the run time.
  sync: `#!/bin/sh
echo "sync" >> "$SANDBOX_LOG"
exit 0
`,
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/fail-systemctl" ]; then exit 1; fi
exit 0
`,
  mv: `#!/bin/sh
echo "mv $*" >> "$SANDBOX_LOG"
if [ -e "$SANDBOX_CTL/kill-in-mv" ]; then kill -KILL "$PPID"; sleep 1; exit 1; fi
if [ -e "$SANDBOX_CTL/fail-mv" ]; then exit 1; fi
exec /bin/mv "$@"
`,
}

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'snapshot-token-'))
  const bin = join(base, 'bin')
  const dir = join(base, 'opt-vault')
  for (const path of [bin, dir, join(base, 'ctl'), join(base, 'run')]) mkdirSync(path, {recursive: true})
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  sandbox = {base, bin, dir, paths: {tokenFile: join(dir, 'snapshot-token'), lockFile: join(base, 'run', 'token.lock')}}
})

afterEach(() => {
  rmSync(sandbox.base, {recursive: true, force: true})
})

const ctl = (name: string, content = ''): void => writeFileSync(join(sandbox.base, 'ctl', name), content)
const log = (): string[] => {
  const path = join(sandbox.base, 'calls.log')
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
}
const tokenFile = (): string => readFileSync(sandbox.paths.tokenFile, 'utf8')
const leftovers = (): string[] => readdirSync(sandbox.dir).filter(name => name !== 'snapshot-token')

function seedOldToken(): string {
  const content = `X-Vault-Token: ${OLD_TOKEN}\nX-Infra-Accessor: ${OLD_ACCESSOR}\n`
  writeFileSync(sandbox.paths.tokenFile, content, {mode: 0o600})
  return content
}

interface Ran {
  exitCode: number | null
  stdout: string
  stderr: string
}

function childEnv(): Record<string, string> {
  return {
    PATH: `${sandbox.bin}:/usr/bin:/bin`,
    HOME: sandbox.base,
    TMPDIR: sandbox.base,
    SANDBOX_CTL: join(sandbox.base, 'ctl'),
    SANDBOX_LOG: join(sandbox.base, 'calls.log'),
  }
}

async function execute(argv: readonly string[], stdin: string): Promise<Ran> {
  const child = Bun.spawn([...argv], {
    stdin: Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: childEnv(),
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {exitCode, stdout, stderr}
}

async function waitFor(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !done(); attempt += 1) await Bun.sleep(50)
  expect(done()).toBe(true)
}

const lastLine = (stdout: string): string | undefined => stdout.trim().split('\n').at(-1)

describe.each(SHELLS)('the install script under %s', shell => {
  const install = (input = `${NEW_ACCESSOR}\n${NEW_TOKEN}\n`): Promise<Ran> =>
    execute([shell, '-c', renderInstallScript(sandbox.paths)], input)

  it('installs a first token: one 0600 header file with the token and its accessor, then reports it', async () => {
    const result = await install()

    expect(result.exitCode).toBe(0)
    expect(lastLine(result.stdout)).toBe('INFRA_SNAPSHOT_TOKEN_INSTALLED')
    expect(result.stdout).toContain('INFRA_SNAPSHOT_PREVIOUS')
    expect(tokenFile()).toBe(`X-Vault-Token: ${NEW_TOKEN}\nX-Infra-Accessor: ${NEW_ACCESSOR}\n`)
    expect(statSync(sandbox.paths.tokenFile).mode & 0o777).toBe(0o600)
    expect(leftovers()).toEqual([])
  })

  it('takes the lock without waiting, proves the token from the staged file, and never touches the snapshot service', async () => {
    ctl('only-token', NEW_TOKEN)
    await install()

    const calls = log()
    expect(calls[0]).toMatch(/^flock -n \d+$/)
    const curl = calls.find(line => line.startsWith('curl'))
    expect(curl).toBeDefined()
    // The check reads a staged file in the token's directory, not the installed path.
    expect(curl).toContain(`header=${sandbox.dir}/`)
    expect(curl).not.toContain(`header=${sandbox.paths.tokenFile}`)
    expect(calls.some(line => line.startsWith('systemctl'))).toBe(false)
    expect(calls.findIndex(line => line.startsWith('curl'))).toBeLessThan(
      calls.findIndex(line => line.startsWith('mv')),
    )
  })

  it('replaces an installed token in one rename and records the accessor it replaced', async () => {
    seedOldToken()
    const result = await install()

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(`INFRA_SNAPSHOT_PREVIOUS ${OLD_ACCESSOR}`)
    expect(tokenFile()).toBe(
      `X-Vault-Token: ${NEW_TOKEN}\nX-Infra-Accessor: ${NEW_ACCESSOR}\nX-Infra-Previous-Accessor: ${OLD_ACCESSOR}\n`,
    )
    expect(log().filter(line => line.startsWith('mv'))).toHaveLength(1)
    expect(leftovers()).toEqual([])
  })

  it('leaves the old token installed when the endpoint rejects the new one', async () => {
    const before = seedOldToken()
    ctl('fail-curl')
    const result = await install()

    expect(result.exitCode).toBe(1)
    expect(lastLine(result.stdout)).toBe('INFRA_SNAPSHOT_VERIFY_FAILED')
    expect(tokenFile()).toBe(before)
    expect(leftovers()).toEqual([])
  })

  it('leaves the old token installed when the endpoint answers with an empty body', async () => {
    const before = seedOldToken()
    ctl('empty-curl')
    const result = await install()

    expect(result.exitCode).toBe(1)
    expect(lastLine(result.stdout)).toBe('INFRA_SNAPSHOT_VERIFY_FAILED')
    expect(tokenFile()).toBe(before)
  })

  it('leaves the old token installed, and no staged file, when the script fails after the stage and before the commit', async () => {
    const before = seedOldToken()
    ctl('fail-mv')
    const result = await install()

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).not.toContain('INFRA_SNAPSHOT_TOKEN_INSTALLED')
    expect(tokenFile()).toBe(before)
    expect(leftovers()).toEqual([])
  })

  it('leaves the old token installed when the script is killed at the commit, and a rerun clears what was staged', async () => {
    const before = seedOldToken()
    ctl('kill-in-mv')
    const killed = await install()

    expect(killed.stdout).not.toContain('INFRA_SNAPSHOT_TOKEN_INSTALLED')
    expect(tokenFile()).toBe(before)
    expect(leftovers().length).toBeGreaterThan(0)

    rmSync(join(sandbox.base, 'ctl', 'kill-in-mv'))
    const rerun = await install()
    expect(rerun.exitCode).toBe(0)
    expect(tokenFile()).toContain(`X-Infra-Accessor: ${NEW_ACCESSOR}`)
    expect(leftovers()).toEqual([])
  })

  it('stops at once when another run holds the lock, and changes nothing', async () => {
    const before = seedOldToken()
    ctl('lock-busy')
    const result = await install()

    expect(result.exitCode).toBe(75)
    expect(lastLine(result.stdout)).toBe('INFRA_SNAPSHOT_LOCK_BUSY')
    expect(tokenFile()).toBe(before)
    expect(log().some(line => line.startsWith('curl'))).toBe(false)
    expect(leftovers()).toEqual([])
  })

  it('leaves the old token installed, and no staged file, when the session ends with a signal during the check', async () => {
    const before = seedOldToken()
    ctl('term-in-curl')
    const result = await install()

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).not.toContain('INFRA_SNAPSHOT_TOKEN_INSTALLED')
    expect(tokenFile()).toBe(before)
    expect(leftovers()).toEqual([])
  })

  it('refuses an accessor or token that is not the shape the store issues, and writes nothing', async () => {
    for (const input of [`bad accessor\n${NEW_TOKEN}\n`, `${NEW_ACCESSOR}\nshort\n`, '', `${NEW_ACCESSOR}\n`]) {
      const result = await install(input)
      expect(result.exitCode, JSON.stringify(input)).not.toBe(0)
      expect(existsSync(sandbox.paths.tokenFile), JSON.stringify(input)).toBe(false)
      expect(leftovers(), JSON.stringify(input)).toEqual([])
    }
  })

  it('does not put the token in its output', async () => {
    ctl('fail-curl')
    const failed = await install()
    expect(failed.stdout + failed.stderr).not.toContain(NEW_TOKEN)
    rmSync(join(sandbox.base, 'ctl', 'fail-curl'))
    const installed = await install()
    expect(installed.stdout + installed.stderr).not.toContain(NEW_TOKEN)
  })
})

describe.each(SHELLS)('the read-back script under %s', shell => {
  const readback = (): Promise<Ran> => execute([shell, '-c', renderReadbackScript(sandbox.paths)], '')

  it('prints the installed accessor and the previous one, and never the token', async () => {
    writeFileSync(
      sandbox.paths.tokenFile,
      `X-Vault-Token: ${NEW_TOKEN}\nX-Infra-Accessor: ${NEW_ACCESSOR}\nX-Infra-Previous-Accessor: ${OLD_ACCESSOR}\n`,
      {mode: 0o600},
    )
    const result = await readback()

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      `INFRA_SNAPSHOT_ACCESSOR ${NEW_ACCESSOR}`,
      `INFRA_SNAPSHOT_PREVIOUS ${OLD_ACCESSOR}`,
      'INFRA_SNAPSHOT_READBACK_OK',
    ])
    expect(result.stdout + result.stderr).not.toContain(NEW_TOKEN)
  })

  it('waits for an install that holds the lock, then reports the accessor that install committed', async () => {
    seedOldToken()
    ctl('hold-curl')
    const installing = execute([shell, '-c', renderInstallScript(sandbox.paths)], `${NEW_ACCESSOR}\n${NEW_TOKEN}\n`)
    await waitFor(() => existsSync(join(sandbox.base, 'ctl', 'curl-started')))

    const reading = readback()
    expect(await Promise.race([reading.then(() => 'finished'), Bun.sleep(500).then(() => 'waiting')])).toBe('waiting')

    ctl('release')
    const [installed, read] = await Promise.all([installing, reading])
    expect(installed.exitCode).toBe(0)
    expect(read.exitCode).toBe(0)
    expect(read.stdout.trim().split('\n')).toEqual([
      `INFRA_SNAPSHOT_ACCESSOR ${NEW_ACCESSOR}`,
      `INFRA_SNAPSHOT_PREVIOUS ${OLD_ACCESSOR}`,
      'INFRA_SNAPSHOT_READBACK_OK',
    ])
  })

  it('prints a distinct sentinel and no accessor when the lock does not free up in time', async () => {
    seedOldToken()
    ctl('hold-curl')
    ctl('wait-cap', '1')
    const installing = execute([shell, '-c', renderInstallScript(sandbox.paths)], `${NEW_ACCESSOR}\n${NEW_TOKEN}\n`)
    await waitFor(() => existsSync(join(sandbox.base, 'ctl', 'curl-started')))

    const read = await readback()
    expect(read.exitCode).toBe(75)
    expect(lastLine(read.stdout)).toBe('INFRA_SNAPSHOT_READBACK_LOCK_TIMEOUT')
    expect(read.stdout).not.toContain('INFRA_SNAPSHOT_ACCESSOR')
    expect(read.stdout).not.toContain('INFRA_SNAPSHOT_READBACK_OK')

    ctl('release')
    expect((await installing).exitCode).toBe(0)
  })

  it('waits longer than the install can take: its curl limit plus the commit', () => {
    const verify = Number(/--max-time (\d+)/.exec(renderInstallScript(sandbox.paths))?.[1])
    const wait = Number(/flock -w (\d+) 9/.exec(renderReadbackScript(sandbox.paths))?.[1])
    expect(verify).toBeGreaterThan(0)
    expect(wait).toBeGreaterThan(verify)
  })

  it('reads the installed file, never a staged one an install killed outright left behind', async () => {
    seedOldToken()
    ctl('kill-in-mv')
    await execute([shell, '-c', renderInstallScript(sandbox.paths)], `${NEW_ACCESSOR}\n${NEW_TOKEN}\n`)
    expect(leftovers().length).toBeGreaterThan(0)

    const read = await readback()
    expect(read.exitCode).toBe(0)
    expect(read.stdout).toContain(`INFRA_SNAPSHOT_ACCESSOR ${OLD_ACCESSOR}`)
    expect(read.stdout).not.toContain(NEW_ACCESSOR)
  })

  it('says none when no token is installed', async () => {
    const result = await readback()

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual(['INFRA_SNAPSHOT_NONE', 'INFRA_SNAPSHOT_READBACK_OK'])
  })

  it('fails when the installed file names no accessor', async () => {
    writeFileSync(sandbox.paths.tokenFile, `X-Vault-Token: ${OLD_TOKEN}\n`, {mode: 0o600})
    const result = await readback()

    expect(result.exitCode).toBe(1)
    expect(result.stdout).not.toContain('INFRA_SNAPSHOT_READBACK_OK')
    expect(result.stdout + result.stderr).not.toContain(OLD_TOKEN)
  })
})

describe.each(SHELLS)('the run script under %s', shell => {
  it('starts the snapshot service and reports it, or reports the failure with a nonzero exit', async () => {
    const ran = await execute([shell, '-c', renderRunScript()], '')
    expect(ran.exitCode).toBe(0)
    expect(lastLine(ran.stdout)).toBe('INFRA_SNAPSHOT_RAN')
    expect(log()).toContain('systemctl start vault-raft-snapshot.service')

    ctl('fail-systemctl')
    const failed = await execute([shell, '-c', renderRunScript()], '')
    expect(failed.exitCode).toBe(1)
    expect(lastLine(failed.stdout)).toBe('INFRA_SNAPSHOT_RUN_FAILED')
  })
})

// ─── The command against the real scripts ───────────────────────────────────────────────────────────────────────

interface Loop {
  /** Applied after the real script ran: what the caller of ssh sees. */
  after?: (phase: 'install' | 'readback' | 'run', real: Ran) => Ran
}

function sandboxSsh(loop: Loop = {}): SshRun {
  return async (argv, request) => {
    const remote = argv.at(-1) ?? ''
    const phase = remote.includes('INFRA_SNAPSHOT_TOKEN_INSTALLED')
      ? 'install'
      : remote.includes('INFRA_SNAPSHOT_READBACK_OK')
        ? 'readback'
        : 'run'
    const real = await execute(['sh', '-c', remote], request.stdin)
    return loop.after?.(phase, real) ?? real
  }
}

const LOST: Ran = {exitCode: 255, stdout: '', stderr: 'client_loop: send disconnect: Broken pipe'}

function command(loop: Loop = {}) {
  const store = fakeStore({
    'POST auth/token/create/snapshot': {
      status: 200,
      body: {auth: {client_token: NEW_TOKEN, accessor: NEW_ACCESSOR, lease_duration: SECONDS_360_DAYS}},
    },
    'POST auth/token/revoke-accessor': {status: 204},
  })
  const session = fakeSessionStore()
  const revokes = (): string[] =>
    store.calls
      .filter(call => call.path === 'auth/token/revoke-accessor')
      .map(call => (call.body as {accessor: string}).accessor)
  const run = () =>
    runSnapshotToken(
      {},
      {
        env: {VAULT_HOST: 'vault.example.test'},
        fetch: store.fetch,
        session: session.store,
        ssh: sandboxSsh(loop),
        hostPaths: sandbox.paths,
      },
    )
  return {run, revokes}
}

const text = (result: Awaited<ReturnType<typeof runSnapshotToken>>): string =>
  result.ok ? result.lines.join('\n') : result.message

describe('vault snapshot-token against the real scripts', () => {
  it('installs, retires the old token, then starts the snapshot', async () => {
    seedOldToken()
    const h = command()
    const result = await h.run()

    expect(result.ok).toBe(true)
    expect(tokenFile()).toContain(`X-Infra-Accessor: ${NEW_ACCESSOR}`)
    expect(h.revokes()).toEqual([OLD_ACCESSOR])
    const calls = log()
    expect(calls.findIndex(line => line.startsWith('mv'))).toBeLessThan(
      calls.findIndex(line => line.startsWith('systemctl')),
    )
  })

  it('reads back after a response lost once the token was committed, revokes the old token and not the new one', async () => {
    seedOldToken()
    const h = command({after: (phase, real) => (phase === 'install' ? LOST : real)})
    const result = await h.run()

    expect(result.ok).toBe(true)
    expect(tokenFile()).toContain(`X-Infra-Accessor: ${NEW_ACCESSOR}`)
    expect(h.revokes()).toEqual([OLD_ACCESSOR])
    expect(log().some(line => line.startsWith('systemctl'))).toBe(true)
  })

  it('revokes only the new token when the install fails after the stage, and the old token stays installed', async () => {
    const before = seedOldToken()
    ctl('fail-mv')
    const h = command()
    const result = await h.run()

    expect(result.ok).toBe(false)
    expect(tokenFile()).toBe(before)
    expect(h.revokes()).toEqual([NEW_ACCESSOR])
    expect(text(result)).toContain(`previous token (accessor ${OLD_ACCESSOR}) is still installed`)
    expect(log().some(line => line.startsWith('systemctl'))).toBe(false)
  })

  it('revokes only the new token when the lock is busy', async () => {
    const before = seedOldToken()
    ctl('lock-busy')
    const h = command()
    const result = await h.run()

    expect(result.ok).toBe(false)
    expect(tokenFile()).toBe(before)
    expect(h.revokes()).toEqual([NEW_ACCESSOR])
    expect(text(result)).toContain('INFRA_SNAPSHOT_LOCK_BUSY')
  })

  it('revokes nothing when the response is lost and the read-back is lost too', async () => {
    seedOldToken()
    const h = command({after: (phase, real) => (phase === 'run' ? real : LOST)})
    const result = await h.run()

    expect(result.ok).toBe(false)
    expect(h.revokes()).toEqual([])
    expect(text(result)).toContain('could not be confirmed')
  })

  it('revokes nothing when the response is lost and the read-back times out on the lock', async () => {
    seedOldToken()
    ctl('lock-busy-w')
    const h = command({after: (phase, real) => (phase === 'install' ? LOST : real)})
    const result = await h.run()

    expect(result.ok).toBe(false)
    expect(h.revokes()).toEqual([])
    expect(text(result)).toContain('INFRA_SNAPSHOT_READBACK_LOCK_TIMEOUT')
    expect(text(result)).toContain('could not be confirmed')
    expect(log().some(line => line.startsWith('systemctl'))).toBe(false)
  })

  it('exits nonzero when the first snapshot run fails: the new token is installed and the old one is revoked', async () => {
    seedOldToken()
    ctl('fail-systemctl')
    const h = command()
    const result = await h.run()

    expect(result.ok).toBe(false)
    expect(tokenFile()).toContain(`X-Infra-Accessor: ${NEW_ACCESSOR}`)
    expect(h.revokes()).toEqual([OLD_ACCESSOR])
    expect(text(result)).toContain('new token IS installed')
    expect(text(result)).toContain('Revoked the previous host snapshot token')
  })
})
