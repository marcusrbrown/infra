import type {Runner, RunResult} from './remote'

import {resolve} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {VAULT_DATA_DIRS, VAULT_SENTINEL_CONTENT, VAULT_SENTINEL_PATH, VAULT_VOLUME_MOUNT} from './host'
import {createRemoteExec} from './remote'
import {
  buildEnvFile,
  composeUp,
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

  it('runs from the app directory and fails closed on a missing sentinel or a non-zero exit', async () => {
    const {exec, calls} = remote(() => ok('compose said something else\n'))
    await expect(composeUp(exec, {edge: false})).rejects.toThrow('unrecognised answer')
    expect(calls[0]?.command).toContain('cd /opt/vault')

    const failing = remote(() => ({exitCode: 1, stdout: '', stderr: 'service dex is unhealthy'}))
    await expect(composeUp(failing.exec, {edge: false})).rejects.toThrow('exit 1')
  })
})

describe('probeStoreState', () => {
  it('maps the three answers the host can give', async () => {
    for (const [sentinel, state] of [
      ['VAULT_STATE_UNINITIALIZED', 'uninitialized'],
      ['VAULT_STATE_SEALED', 'sealed'],
      ['VAULT_STATE_UNSEALED', 'unsealed'],
    ] as const) {
      const {exec} = remote(() => ok(`${sentinel}\n`))
      expect(await probeStoreState(exec)).toBe(state)
    }
  })

  it('reads OpenBao on the droplet loopback over plain HTTP, and decides the order of the checks in the script', async () => {
    const {exec, calls} = remote(() => ok('VAULT_STATE_SEALED\n'))
    await probeStoreState(exec)
    const script = calls[0]?.command ?? ''
    expect(script).toContain('http://127.0.0.1:8200/v1/sys/seal-status')
    // An uninitialised store also reports sealed, so the initialised check must come first.
    expect(script.indexOf('VAULT_STATE_UNINITIALIZED')).toBeLessThan(script.indexOf('VAULT_STATE_SEALED'))
  })

  it('fails closed, naming the exit code, when the host cannot answer', async () => {
    const {exec} = remote(() => ({exitCode: 7, stdout: '', stderr: 'curl: (7) Failed to connect'}))
    await expect(probeStoreState(exec)).rejects.toThrow(/exit 7/)
  })

  it('fails closed on an inconclusive answer', async () => {
    const {exec} = remote(() => ok('VAULT_STATE_UNKNOWN\n'))
    await expect(probeStoreState(exec)).rejects.toThrow('unrecognised answer')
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
