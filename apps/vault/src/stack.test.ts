import type {Runner, RunResult} from './remote'

import {resolve} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {
  VAULT_DATA_DIRS,
  VAULT_MARKER_DIR,
  VAULT_SENTINEL_CONTENT,
  VAULT_SENTINEL_PATH,
  VAULT_VOLUME_MOUNT,
} from './host'
import {createRemoteExec} from './remote'
import {
  buildEnvFile,
  classifySealStatus,
  composeUp,
  configPending,
  dataDirsScript,
  loadStackFiles,
  probeStoreState,
  syncStack,
  verifyDataDirs,
  verifyVolume,
} from './stack'

const INPUTS = {
  host: 'vault.example.test',
  githubClientId: 'Iv1.testclientid0001',
  githubClientSecret: 'github-secret-value-0000000000000000',
  oidcClientSecret: 'oidc-secret-value-1111111111111111',
}

const ok = (stdout: string): RunResult => ({exitCode: 0, stdout, stderr: ''})

function remote(answer: (script: string, stdin: string | undefined) => RunResult) {
  const calls: {command: string; stdin: string | undefined}[] = []
  const run: Runner = async (argv, options) => {
    const command = String(argv.at(-1))
    calls.push({command, stdin: options?.stdin})
    return answer(command, options?.stdin)
  }
  const exec = createRemoteExec(run, {
    host: '203.0.113.10',
    user: 'root',
    identityFile: undefined,
    controlPath: '/tmp/vt-cm-x/cm',
    knownHostsFile: undefined,
  })
  return {exec, calls}
}

const APP_ROOT = resolve(import.meta.dir, '..')

describe('buildEnvFile', () => {
  it('writes exactly the four names the compose file reads, one per line', () => {
    expect(buildEnvFile(INPUTS)).toBe(
      [
        'VAULT_HOST=vault.example.test',
        'GITHUB_CLIENT_ID=Iv1.testclientid0001',
        'GITHUB_CLIENT_SECRET=github-secret-value-0000000000000000',
        'OPENBAO_OIDC_CLIENT_SECRET=oidc-secret-value-1111111111111111',
        '',
      ].join('\n'),
    )
  })
})

describe('loadStackFiles', () => {
  it('carries the compose file, the three service configs and the .env, each to its place in the app directory', () => {
    const files = loadStackFiles(APP_ROOT, INPUTS)
    expect(files.map(file => file.path)).toEqual([
      '/opt/vault/docker-compose.yaml',
      '/opt/vault/config/openbao.hcl',
      '/opt/vault/config/dex.yaml',
      '/opt/vault/config/Caddyfile',
      '/opt/vault/.env',
    ])
  })

  it('reads the real files from the repository', () => {
    const files = loadStackFiles(APP_ROOT, INPUTS)
    expect(files.find(file => file.path.endsWith('openbao.hcl'))?.content).toContain('max_lease_ttl = "8760h"')
    expect(files.find(file => file.path.endsWith('docker-compose.yaml'))?.content).toContain('profiles: [edge]')
  })

  it('writes the .env readable by root only, and the rest world-readable (no secret in them)', () => {
    const files = loadStackFiles(APP_ROOT, INPUTS)
    for (const file of files) {
      expect(file.mode, file.path).toBe(file.path.endsWith('.env') ? '0600' : '0644')
    }
  })

  it('names the service a changed file affects', () => {
    const touches = Object.fromEntries(loadStackFiles(APP_ROOT, INPUTS).map(file => [file.path, file.touches]))
    expect(touches).toEqual({
      '/opt/vault/docker-compose.yaml': 'compose',
      '/opt/vault/config/openbao.hcl': 'openbao',
      '/opt/vault/config/dex.yaml': 'dex',
      '/opt/vault/config/Caddyfile': 'caddy',
      '/opt/vault/.env': 'compose',
    })
  })
})

describe('syncStack', () => {
  it('writes each file once over stdin, never putting a secret in argv', async () => {
    const {exec, calls} = remote(() => ok('VAULT_FILE_UNCHANGED\n'))
    await syncStack(exec, loadStackFiles(APP_ROOT, INPUTS))

    expect(calls).toHaveLength(5)
    const envCall = calls.find(call => call.command.includes('/opt/vault/.env'))
    expect(envCall?.stdin).toContain('GITHUB_CLIENT_SECRET=github-secret-value-0000000000000000')
    for (const call of calls) {
      expect(call.command).not.toContain('github-secret-value')
      expect(call.command).not.toContain('oidc-secret-value')
    }
  })

  it('returns the files that changed, as the services they touch', async () => {
    const {exec} = remote(command =>
      ok(
        command.includes('config/dex.yaml') || command.includes('.env')
          ? 'VAULT_FILE_CHANGED\n'
          : 'VAULT_FILE_UNCHANGED\n',
      ),
    )
    expect((await syncStack(exec, loadStackFiles(APP_ROOT, INPUTS))).toSorted()).toEqual(['compose', 'dex'])
  })

  it('returns nothing when nothing changed', async () => {
    const {exec} = remote(() => ok('VAULT_FILE_UNCHANGED\n'))
    expect(await syncStack(exec, loadStackFiles(APP_ROOT, INPUTS))).toEqual([])
  })

  it('stops at the first write the host does not confirm', async () => {
    const {exec, calls} = remote(() => ok('garbage\n'))
    await expect(syncStack(exec, loadStackFiles(APP_ROOT, INPUTS))).rejects.toThrow('unrecognised answer')
    expect(calls).toHaveLength(1)
  })
})

describe('composeUp', () => {
  it('starts OpenBao and Dex without the edge profile, so nothing public starts', async () => {
    const {exec, calls} = remote(() => ok('VAULT_COMPOSE_UP\n'))
    await composeUp(exec, {edge: false})
    expect(calls[0]?.command).toContain('docker compose up -d --wait --wait-timeout 90')
    expect(calls[0]?.command).not.toContain('--profile')
  })

  it('adds the edge profile only when asked, which is what starts Caddy', async () => {
    const {exec, calls} = remote(() => ok('VAULT_COMPOSE_UP\n'))
    await composeUp(exec, {edge: true})
    expect(calls[0]?.command).toContain('docker compose --profile edge up -d --wait')
  })

  it('recreates only the named service, without its dependencies, so OpenBao is never restarted by accident', async () => {
    const {exec, calls} = remote(() => ok('VAULT_COMPOSE_UP\n'))
    await composeUp(exec, {edge: true, recreate: 'caddy'})
    expect(calls[0]?.command).toContain('up -d --wait --wait-timeout 90 --force-recreate --no-deps caddy')
  })

  it('runs under a remote deadline longer than the compose wait, so a hung compose cannot hold the session', async () => {
    const {exec, calls} = remote(() => ok('VAULT_COMPOSE_UP\n'))
    await composeUp(exec, {edge: false})
    expect(calls[0]?.command).toContain('timeout 300 docker compose up -d --wait --wait-timeout 90')
  })

  it('runs from the app directory and fails closed on a missing sentinel or a non-zero exit', async () => {
    const {exec, calls} = remote(() => ok('compose said something else\n'))
    await expect(composeUp(exec, {edge: false})).rejects.toThrow('unrecognised answer')
    expect(calls[0]?.command).toContain('cd /opt/vault')

    const failing = remote(() => ({exitCode: 1, stdout: '', stderr: 'service dex is unhealthy'}))
    await expect(composeUp(failing.exec, {edge: false})).rejects.toThrow('exit 1')
  })
})

/** What the host prints: the body OpenBao answered, then the sentinel. */
const sealStatusAnswer = (body: string): RunResult => ok(`${body}\nVAULT_STATE_BODY\n`)

describe('classifySealStatus', () => {
  it('reads a sealed, an unsealed and an uninitialised store', () => {
    expect(classifySealStatus('{"initialized":true,"sealed":true,"t":1,"n":1,"progress":0}')).toBe('sealed')
    expect(classifySealStatus('{"initialized":true,"sealed":false}')).toBe('unsealed')
    expect(classifySealStatus('{"type":"shamir","initialized":false,"sealed":true}')).toBe('uninitialized')
  })

  it('reads a pretty-printed body and surrounding whitespace', () => {
    expect(classifySealStatus('\n{\n  "initialized": true,\n  "sealed": true\n}\n')).toBe('sealed')
  })

  it('answers unknown, so a caller fails closed, for anything it cannot prove', () => {
    for (const body of [
      // sealed or unsealed only when the store says it is initialised
      '{"sealed":true}',
      '{"sealed":false}',
      // missing fields
      '{"initialized":true}',
      '{"initialized":false}',
      '{}',
      // not booleans
      '{"initialized":"true","sealed":true}',
      '{"initialized":true,"sealed":"false"}',
      '{"initialized":1,"sealed":0}',
      '{"initialized":null,"sealed":null}',
      // contradictory: an uninitialised store cannot be unsealed
      '{"initialized":false,"sealed":false}',
      // not an object, or not JSON
      '[]',
      'null',
      '"initialized"',
      'true',
      '',
      'not json',
      '<html>502 Bad Gateway</html>',
      '{"initialized": true, "sealed": true',
    ]) {
      expect(classifySealStatus(body), JSON.stringify(body)).toBe('unknown')
    }
  })
})

describe('probeStoreState', () => {
  it('maps the answers the host can give', async () => {
    for (const [body, state] of [
      ['{"initialized":false,"sealed":true}', 'uninitialized'],
      ['{"initialized":true,"sealed":true}', 'sealed'],
      ['{"initialized":true,"sealed":false}', 'unsealed'],
    ] as const) {
      const {exec} = remote(() => sealStatusAnswer(body))
      expect(await probeStoreState(exec), body).toBe(state)
    }
  })

  it('reads OpenBao on the droplet loopback over plain HTTP, and prints the body for the caller to classify', async () => {
    const {exec, calls} = remote(() => sealStatusAnswer('{"initialized":true,"sealed":true}'))
    await probeStoreState(exec)
    const script = calls[0]?.command ?? ''
    expect(script).toContain('http://127.0.0.1:8200/v1/sys/seal-status')
    expect(script).toContain('curl -fsS')
  })

  it('fails closed on a body that does not prove a state, including a sealed store that is not initialised-true', async () => {
    for (const body of [
      '{"sealed":true}',
      '{"initialized":"yes","sealed":true}',
      'not json',
      '',
      '{"initialized":false}',
    ]) {
      const {exec} = remote(() => sealStatusAnswer(body))
      await expect(probeStoreState(exec), JSON.stringify(body)).rejects.toThrow('unrecognised store state')
    }
  })

  it('fails closed, naming the exit code, when the host cannot answer', async () => {
    const {exec} = remote(() => ({exitCode: 7, stdout: '', stderr: 'curl: (7) Failed to connect'}))
    await expect(probeStoreState(exec)).rejects.toThrow(/exit 7/)
  })

  it('fails closed when the host does not end with its sentinel', async () => {
    const {exec} = remote(() => ok('{"initialized":true,"sealed":true}\n'))
    await expect(probeStoreState(exec)).rejects.toThrow('unrecognised answer')
  })

  it('never echoes the body in the error', async () => {
    const {exec} = remote(() => sealStatusAnswer('secret-looking-body'))
    const error = await probeStoreState(exec).catch((error_: unknown) => String(error_))
    expect(error).not.toContain('secret-looking-body')
  })
})

describe('configPending', () => {
  const facts = (started: string, mtime: string): RunResult =>
    ok(`started=${started}\nmtime=${mtime}\nVAULT_CONFIG_FACTS\n`)

  it('is true when the config file is newer than the running container, to the millisecond', async () => {
    // 1796378400.124 s is 2026-12-04T10:00:00.124Z
    const {exec} = remote(() => facts('2026-12-04T10:00:00.123456789Z', '1796378400.124'))
    expect(await configPending(exec, 'dex')).toBe(true)
  })

  it('is false when the container started after the file was installed', async () => {
    const {exec} = remote(() => facts('2026-12-04T10:00:00.125000000Z', '1796378400.124'))
    expect(await configPending(exec, 'dex')).toBe(false)
  })

  it('is false when the service is not running: a start reads the installed file', async () => {
    const {exec} = remote(() => ok('VAULT_CONFIG_NOT_RUNNING\n'))
    expect(await configPending(exec, 'caddy')).toBe(false)
  })

  it('fails closed on facts it cannot read', async () => {
    for (const answer of [
      facts('not a time', '1796378400.124'),
      facts('2026-12-04T10:00:00Z', 'x'),
      ok('VAULT_CONFIG_FACTS\n'),
      ok('nonsense\n'),
      {exitCode: 1, stdout: '', stderr: 'no such container'},
    ]) {
      const {exec} = remote(() => answer)
      await expect(configPending(exec, 'dex')).rejects.toThrow()
    }
  })

  it("reads the container's start and the installed file's modification time, for the service's own file", async () => {
    const expected = {
      openbao: '/opt/vault/config/openbao.hcl',
      dex: '/opt/vault/config/dex.yaml',
      caddy: '/opt/vault/config/Caddyfile',
    } as const
    for (const [service, path] of Object.entries(expected)) {
      const {exec, calls} = remote(() => ok('VAULT_CONFIG_NOT_RUNNING\n'))
      await configPending(exec, service as keyof typeof expected)
      const script = calls[0]?.command ?? ''
      expect(script).toContain(`# vault-step:config-state:${service}`)
      expect(script).toContain(`--profile edge ps -q ${service}`)
      expect(script).toContain('.State.StartedAt')
      expect(script).toContain(`stat -c %.3Y ${path}`)
      expect(script).not.toMatch(/--force-recreate|restart|compose up/)
    }
  })
})

describe('the volume and its directories', () => {
  it('verifies the mount and the sentinel before anything else touches the host', async () => {
    const {exec, calls} = remote(() => ok('VAULT_VOLUME_OK\n'))
    await verifyVolume(exec)
    expect(calls[0]?.command).toContain(`mountpoint -q ${VAULT_VOLUME_MOUNT}`)
    expect(calls[0]?.command).toContain(VAULT_SENTINEL_PATH)
    expect(calls[0]?.command).toContain(VAULT_SENTINEL_CONTENT)
  })

  it('stops when the volume is not recognised', async () => {
    const {exec} = remote(() => ({exitCode: 1, stdout: 'VAULT_NOT_MOUNTED\n', stderr: ''}))
    await expect(verifyVolume(exec)).rejects.toThrow('exit 1')
  })

  it('creates each data directory with its owner and mode, parents first, and nothing outside the volume', () => {
    const script = dataDirsScript()
    for (const dir of Object.values(VAULT_DATA_DIRS)) {
      expect(script).toContain(`install -d -m ${dir.mode} -o ${dir.uid} -g ${dir.gid} ${dir.path}`)
    }
    expect(script.indexOf(`-g 0 ${VAULT_VOLUME_MOUNT}/openbao\n`)).toBeLessThan(
      script.indexOf(VAULT_DATA_DIRS.openbaoFile.path),
    )
    expect(script).toContain(`mountpoint -q ${VAULT_VOLUME_MOUNT}`)
    expect(script).not.toMatch(/\brm\b/)
  })

  it('creates the marker directory Caddy bind-mounts, root-owned and world-readable, so a fresh volume starts the edge', () => {
    expect(dataDirsScript()).toContain(`install -d -m 0755 -o 0 -g 0 ${VAULT_MARKER_DIR}`)
  })

  it('verifies each data directory by owner and mode, without creating one', async () => {
    const {exec, calls} = remote(() => ok('VAULT_DIRS_OK\n'))
    await verifyDataDirs(exec)
    const script = calls[0]?.command ?? ''
    for (const dir of Object.values(VAULT_DATA_DIRS)) {
      expect(script).toContain(dir.path)
      expect(script).toContain(`${dir.uid}:${dir.gid}:${dir.mode.slice(1)}`)
    }
    expect(script).not.toContain('install')
    expect(script).not.toContain('mkdir')
  })
})
