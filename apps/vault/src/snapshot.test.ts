import type {RemoteExec, RunResult} from './remote'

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
import {classifyFailedUnits, classifySnapshotMarker} from '@marcusrbrown/infra-shared/status/vault-snapshot-marker'
import {afterEach, beforeEach, describe, expect, it} from 'bun:test'

import {
  VAULT_APP_DIR,
  VAULT_MARKER_DIR,
  VAULT_SNAPSHOT_DIR,
  VAULT_SNAPSHOT_KEEP,
  VAULT_SNAPSHOT_SCRIPT,
  VAULT_SNAPSHOT_TOKEN_FILE,
  VAULT_SNAPSHOT_UNIT,
  VAULT_VOLUME_MOUNT,
} from './host'
import {
  installSnapshotTimer,
  loadSnapshotFiles,
  raftSnapshotScript,
  VAULT_FAILED_UNITS_FILE,
  VAULT_MARKER_FILE,
} from './snapshot'

const APP_ROOT = join(import.meta.dir, '..')
const TOKEN = 's.PLACEHOLDERsnapshottoken0000'

const VAULT_FILES = [
  VAULT_SNAPSHOT_SCRIPT,
  `/etc/systemd/system/${VAULT_SNAPSHOT_UNIT}.service`,
  `/etc/systemd/system/${VAULT_SNAPSHOT_UNIT}.timer`,
]

describe('the snapshot script: run against a stubbed curl in a temporary directory', () => {
  let dir: string
  let bin: string
  let paths: {sentinel: string; snapshotDir: string; markerFile: string; failedUnitsFile: string; tokenFile: string}
  let units: {output: string; exitCode: number}

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vault-snap-'))
    bin = join(dir, 'bin')
    mkdirSync(bin)
    mkdirSync(join(dir, 'snapshots'))
    mkdirSync(join(dir, 'marker'))
    paths = {
      sentinel: join(dir, 'sentinel'),
      snapshotDir: join(dir, 'snapshots'),
      markerFile: join(dir, 'marker', 'snapshot-marker'),
      failedUnitsFile: join(dir, 'marker', 'failed-units'),
      tokenFile: join(dir, 'token'),
    }
    writeFileSync(paths.sentinel, 'vault-volume-v1\n')
    writeFileSync(paths.tokenFile, `X-Vault-Token: ${TOKEN}\n`, {mode: 0o600})
    // The stub records its argv, then behaves as STUB_MODE says: write bytes, write nothing, or fail like `curl -f`.
    writeFileSync(
      join(bin, 'curl'),
      String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$STUB_LOG"
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--output" ]; then out="$2"; fi
  shift
done
case "$STUB_MODE" in
  ok) printf 'RAFT-SNAPSHOT-BYTES' > "$out" ;;
  empty) : > "$out" ;;
  fail) printf 'partial' > "$out"; exit 22 ;;
esac
`,
      {mode: 0o755},
    )
    chmodSync(join(bin, 'curl'), 0o755)
    units = {output: '', exitCode: 0}
    writeFileSync(
      join(bin, 'systemctl'),
      String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$STUB_SYSTEMCTL_LOG"
printf '%s' "$STUB_UNITS"
exit "$STUB_UNITS_EXIT"
`,
      {mode: 0o755},
    )
    // macOS has no `timeout`; the stub drops the duration and runs the command.
    writeFileSync(join(bin, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n', {mode: 0o755})
  })

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true})
  })

  async function run(
    mode: 'ok' | 'empty' | 'fail',
    keep = VAULT_SNAPSHOT_KEEP,
  ): Promise<{code: number; stderr: string}> {
    const script = join(dir, 'raft-snapshot')
    writeFileSync(script, raftSnapshotScript({...paths, keep}), {mode: 0o700})
    const proc = Bun.spawn(['/bin/bash', script], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        STUB_MODE: mode,
        STUB_LOG: join(dir, 'curl.log'),
        STUB_SYSTEMCTL_LOG: join(dir, 'systemctl.log'),
        STUB_UNITS: units.output,
        STUB_UNITS_EXIT: String(units.exitCode),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
    return {code, stderr}
  }

  const snapshots = (): string[] => readdirSync(paths.snapshotDir).toSorted()
  const curlLog = (): string => (existsSync(join(dir, 'curl.log')) ? readFileSync(join(dir, 'curl.log'), 'utf8') : '')

  it('writes the snapshot, then a fresh marker that holds one timestamp and nothing else', async () => {
    const result = await run('ok')

    expect(result.code).toBe(0)
    const files = snapshots()
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^raft-\d{8}T\d{6}Z\.snap$/)
    expect(readFileSync(join(paths.snapshotDir, files[0] ?? ''), 'utf8')).toBe('RAFT-SNAPSHOT-BYTES')
    const marker = readFileSync(paths.markerFile, 'utf8')
    expect(marker).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\n$/)
    expect(classifySnapshotMarker(marker, new Date()).status).toBe('fresh')
    expect(existsSync(`${paths.markerFile}.new`)).toBe(false)
  })

  // The lines `systemctl list-units --failed --plain --no-legend --no-pager` prints on systemd 255.
  const TWO_FAILED = 'bang.service loaded failed failed bang.service\nboom.service loaded failed failed boom.service\n'
  const OLD_COUNT = '2026-12-01T02:40:00Z 3\n'
  const failedUnits = (): string => readFileSync(paths.failedUnitsFile, 'utf8')

  it('writes the number of failed units, 0 included, readable by all and dated now', async () => {
    expect((await run('ok')).code).toBe(0)

    expect(failedUnits()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z 0\n$/)
    expect(classifyFailedUnits(failedUnits(), new Date())).toMatchObject({status: 'counted', count: 0})
    expect(statSync(paths.failedUnitsFile).mode % 0o1000).toBe(0o644)
    expect(existsSync(`${paths.failedUnitsFile}.new`)).toBe(false)
    expect(readFileSync(join(dir, 'systemctl.log'), 'utf8')).toBe(
      'list-units --failed --plain --no-legend --no-pager\n',
    )
  })

  it('counts each failed unit and never writes a unit name', async () => {
    units = {output: TWO_FAILED, exitCode: 0}
    const result = await run('ok')

    expect(result.code).toBe(0)
    expect(failedUnits()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z 2\n$/)
    expect(failedUnits()).not.toContain('service')
  })

  it('writes the count before the snapshot, so a failed snapshot or a missing token does not hide it', async () => {
    units = {output: TWO_FAILED, exitCode: 0}
    expect((await run('fail')).code).toBe(22)
    expect(failedUnits()).toEndWith(' 2\n')

    rmSync(paths.failedUnitsFile)
    rmSync(paths.tokenFile)
    expect((await run('ok')).code).toBe(1)
    expect(failedUnits()).toEndWith(' 2\n')
  })

  it('keeps the older count when the units cannot be listed, and takes the snapshot all the same', async () => {
    writeFileSync(paths.failedUnitsFile, OLD_COUNT)
    // Partial output and a non-zero exit, as a timeout or a lost bus would give: not a count, and never 0.
    for (const output of ['', 'bang.service loaded failed failed bang.service\n']) {
      units = {output, exitCode: 124}
      const result = await run('ok')

      expect(result.code).toBe(0)
      expect(result.stderr).toContain('failed unit count')
      expect(failedUnits()).toBe(OLD_COUNT)
    }
    expect(snapshots().length).toBeGreaterThan(0)
    expect(classifySnapshotMarker(readFileSync(paths.markerFile, 'utf8'), new Date()).status).toBe('fresh')
  })

  it('writes no count at all when the units cannot be listed and there is no older one', async () => {
    units = {output: '', exitCode: 1}
    expect((await run('ok')).code).toBe(0)

    expect(existsSync(paths.failedUnitsFile)).toBe(false)
  })

  it('takes the snapshot all the same when the count cannot be written', async () => {
    writeFileSync(paths.failedUnitsFile, OLD_COUNT)
    mkdirSync(`${paths.failedUnitsFile}.new`)
    const result = await run('ok')

    expect(result.code).toBe(0)
    expect(result.stderr).toContain('failed unit count')
    expect(failedUnits()).toBe(OLD_COUNT)
    expect(snapshots()).toHaveLength(1)
    expect(existsSync(paths.markerFile)).toBe(true)
  })

  it('leaves the old marker in place when curl fails, and leaves no partial file', async () => {
    writeFileSync(paths.markerFile, '2026-12-01T02:40:00Z\n')
    const result = await run('fail')

    expect(result.code).not.toBe(0)
    expect(readFileSync(paths.markerFile, 'utf8')).toBe('2026-12-01T02:40:00Z\n')
    expect(snapshots()).toEqual([])
  })

  it('refuses an empty snapshot and leaves the old marker in place', async () => {
    writeFileSync(paths.markerFile, '2026-12-01T02:40:00Z\n')
    const result = await run('empty')

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('empty')
    expect(readFileSync(paths.markerFile, 'utf8')).toBe('2026-12-01T02:40:00Z\n')
    expect(snapshots()).toEqual([])
  })

  it('does not call the store when the token file is missing or empty, and writes no marker', async () => {
    rmSync(paths.tokenFile)
    expect((await run('ok')).code).not.toBe(0)
    writeFileSync(paths.tokenFile, '')
    expect((await run('ok')).code).not.toBe(0)

    expect(curlLog()).toBe('')
    expect(existsSync(paths.markerFile)).toBe(false)
  })

  it('does nothing when the volume sentinel is missing', async () => {
    rmSync(paths.sentinel)

    expect((await run('ok')).code).not.toBe(0)
    expect(curlLog()).toBe('')
    expect(snapshots()).toEqual([])
    // Without the volume the marker directory is on the root disk: nothing is written there.
    expect(existsSync(paths.failedUnitsFile)).toBe(false)
  })

  it('hands the token to curl as a header file, never in argv', async () => {
    await run('ok')

    expect(curlLog()).toContain(`--header @${paths.tokenFile}`)
    expect(curlLog()).toContain('http://127.0.0.1:8200/v1/sys/storage/raft/snapshot')
    expect(curlLog()).not.toContain(TOKEN)
  })

  it('keeps only the newest snapshots, counting the new one', async () => {
    for (let day = 1; day <= 9; day += 1) {
      writeFileSync(join(paths.snapshotDir, `raft-2026120${day}T023000Z.snap`), 'old')
    }
    writeFileSync(join(paths.snapshotDir, 'unrelated.txt'), 'keep me')
    const result = await run('ok', 5)

    expect(result.code).toBe(0)
    const kept = snapshots().filter(name => name.endsWith('.snap'))
    expect(kept).toHaveLength(5)
    expect(kept).toContain('raft-20261209T023000Z.snap')
    expect(kept).not.toContain('raft-20261201T023000Z.snap')
    expect(snapshots()).toContain('unrelated.txt')
  })

  it('does not prune when the snapshot fails', async () => {
    for (let day = 1; day <= 9; day += 1) {
      writeFileSync(join(paths.snapshotDir, `raft-2026120${day}T023000Z.snap`), 'old')
    }
    await run('fail', 5)

    expect(snapshots()).toHaveLength(9)
  })
})

describe('the snapshot script: rendered for the host', () => {
  const script = raftSnapshotScript()

  it('reads the host paths from host.ts', () => {
    expect(script).toContain(`snapshot_dir='${VAULT_SNAPSHOT_DIR}'`)
    expect(script).toContain(`marker='${VAULT_MARKER_FILE}'`)
    expect(script).toContain(`token_file='${VAULT_SNAPSHOT_TOKEN_FILE}'`)
    expect(script).toContain(`keep=${VAULT_SNAPSHOT_KEEP}`)
    expect(VAULT_MARKER_FILE).toBe(`${VAULT_MARKER_DIR}/snapshot-marker`)
    expect(script).toContain(`failed_units='${VAULT_FAILED_UNITS_FILE}'`)
    expect(VAULT_FAILED_UNITS_FILE).toBe(`${VAULT_MARKER_DIR}/failed-units`)
    expect(script).toContain('timeout 30 systemctl list-units --failed')
    expect(VAULT_MARKER_DIR.startsWith(`${VAULT_VOLUME_MOUNT}/`)).toBe(true)
  })

  it('stops on any error, writes private files, and takes the token from a file', () => {
    expect(script).toContain('set -euo pipefail')
    expect(script).toContain('umask 077')
    expect(script).toContain('--header "@$token_file"')
    expect(script).not.toMatch(/X-Vault-Token/)
  })

  it('rejects a path with a character the shell would read', () => {
    expect(() => raftSnapshotScript({snapshotDir: "/mnt/vault/x'; rm -rf /"})).toThrow('Unsafe remote path')
  })

  it('rejects a keep count that is not a small positive integer', () => {
    for (const keep of [0, -1, 1.5, 1000]) expect(() => raftSnapshotScript({keep})).toThrow('keep')
  })
})

describe('the snapshot units', () => {
  const read = (name: string): string => readFileSync(join(APP_ROOT, 'config', name), 'utf8')

  it('runs the installed script as a bounded root oneshot, with no install target', () => {
    const service = read(`${VAULT_SNAPSHOT_UNIT}.service`)

    expect(service).toContain('Type=oneshot')
    expect(service).toContain('User=root')
    expect(service).toContain(`ExecStart=${VAULT_SNAPSHOT_SCRIPT}`)
    expect(service).toMatch(/^TimeoutStartSec=\d+min$/m)
    expect(service).not.toContain('[Install]')
    expect(service).not.toMatch(/Restart=(always|on-failure)/)
  })

  it('fires daily in UTC with a bounded random delay, and starts the service', () => {
    const timer = read(`${VAULT_SNAPSHOT_UNIT}.timer`)

    expect(timer).toMatch(/^OnCalendar=\*-\*-\* \d{2}:\d{2}:00 UTC$/m)
    expect(timer).toContain('Persistent=true')
    expect(timer).toMatch(/^RandomizedDelaySec=\d+min$/m)
    expect(timer).toContain(`Unit=${VAULT_SNAPSHOT_UNIT}.service`)
    expect(timer).toContain('WantedBy=timers.target')
  })
})

describe('installing the snapshot timer', () => {
  interface Call {
    script: string
    stdin: string | undefined
  }

  function fakeExec(changed: ReadonlySet<string> = new Set(VAULT_FILES)) {
    const calls: Call[] = []
    const exec: RemoteExec = async (command, stdin): Promise<RunResult> => {
      calls.push({script: command, stdin})
      const file = /# vault-step:file:(\S+)/.exec(command)?.[1]
      if (file !== undefined) {
        return {
          exitCode: 0,
          stdout: `${changed.has(file) ? 'VAULT_FILE_CHANGED' : 'VAULT_FILE_UNCHANGED'}\n`,
          stderr: '',
        }
      }
      if (command.includes('# vault-step:snapshot-dirs'))
        return {exitCode: 0, stdout: 'VAULT_SNAPSHOT_DIRS_OK\n', stderr: ''}
      if (command.includes('# vault-step:snapshot-timer'))
        return {exitCode: 0, stdout: 'VAULT_SNAPSHOT_TIMER_ACTIVE\n', stderr: ''}
      throw new Error(`unexpected call: ${command}`)
    }
    return {exec, calls}
  }

  it('creates the directories, then installs the script and both units with their modes, then enables the timer', async () => {
    const {exec, calls} = fakeExec()
    await installSnapshotTimer(exec, APP_ROOT)

    const steps = calls.map(call => /# vault-step:(\S+)/.exec(call.script)?.[1])
    expect(steps).toEqual([
      'snapshot-dirs',
      `file:${VAULT_SNAPSHOT_SCRIPT}`,
      `file:/etc/systemd/system/${VAULT_SNAPSHOT_UNIT}.service`,
      `file:/etc/systemd/system/${VAULT_SNAPSHOT_UNIT}.timer`,
      'snapshot-timer',
    ])
    const dirs = calls[0]?.script ?? ''
    expect(dirs).toContain(`install -d -m 0700 -o 0 -g 0 ${VAULT_SNAPSHOT_DIR}`)
    expect(dirs).toContain(`install -d -m 0755 -o 0 -g 0 ${VAULT_MARKER_DIR}`)
    // Modes and owners are enforced by the managed-file script.
    expect(calls[1]?.script).toContain('install -D -m 0700 -o 0 -g 0')
    expect(calls[2]?.script).toContain('install -D -m 0644 -o 0 -g 0')
    expect(calls[3]?.script).toContain('install -D -m 0644 -o 0 -g 0')
    expect(calls[2]?.script).toContain('systemctl daemon-reload')
    expect(calls[3]?.script).toContain('systemctl daemon-reload')
    expect(calls[4]?.script).toContain(`systemctl enable --now ${VAULT_SNAPSHOT_UNIT}.timer`)
    // File contents travel over stdin.
    expect(calls[1]?.stdin).toBe(raftSnapshotScript())
    expect(calls[3]?.stdin).toContain('OnCalendar=')
  })

  it('carries no token, and installs no token file', async () => {
    const {exec, calls} = fakeExec()
    await installSnapshotTimer(exec, APP_ROOT)

    for (const call of calls) {
      expect(call.script).not.toContain(VAULT_SNAPSHOT_TOKEN_FILE)
      expect(call.stdin ?? '').not.toContain('X-Vault-Token')
    }
  })

  it('fails closed when the timer does not report active', async () => {
    const exec: RemoteExec = async command => {
      if (command.includes('# vault-step:snapshot-timer'))
        return {exitCode: 1, stdout: 'VAULT_SNAPSHOT_TIMER_INACTIVE\n', stderr: ''}
      return {
        exitCode: 0,
        stdout: command.includes('# vault-step:file:') ? 'VAULT_FILE_UNCHANGED\n' : 'VAULT_SNAPSHOT_DIRS_OK\n',
        stderr: '',
      }
    }

    await expect(installSnapshotTimer(exec, APP_ROOT)).rejects.toThrow('timer')
  })

  it('loads the script and the two units from the app directory', () => {
    const files = loadSnapshotFiles(APP_ROOT)

    expect(files.map(file => file.path)).toEqual(VAULT_FILES)
    expect(files.map(file => file.mode)).toEqual(['0700', '0644', '0644'])
    expect(VAULT_APP_DIR).toBe('/opt/vault')
  })
})
