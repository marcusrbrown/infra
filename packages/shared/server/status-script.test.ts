import {Buffer} from 'node:buffer'
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {
  parseStatusSections,
  renderStatusScript,
  STATUS_HOST_TYPES,
  STATUS_SCRIPT_PATH,
  STATUS_USER,
  statusSectionsFor,
} from './status-script'

const WORKSPACE_PROBE = ['id=$(docker compose ps -q workspace)', 'echo "$id"', 'exit 0'].join('\n')

describe('statusSectionsFor', () => {
  it('declares the sections each host type reports, and nothing else', () => {
    const names = (type: (typeof STATUS_HOST_TYPES)[number]): string[] =>
      statusSectionsFor(type, {workspaceProbe: WORKSPACE_PROBE}).map(section => section.name)
    expect(names('gateway')).toEqual(['compose', 'workspace'])
    expect(names('umami')).toEqual(['compose'])
    expect(names('dashboard')).toEqual(['compose'])
    expect(names('cliproxy')).toEqual(['containers'])
    expect(names('vpn')).toEqual(['wg'])
    expect(names('traces')).toEqual(['compose', 'detail'])
    expect(names('broker')).toEqual(['compose'])
    expect(names('vault')).toEqual(['compose'])
  })

  it('refuses a gateway with no workspace probe: the section would be empty', () => {
    expect(() => statusSectionsFor('gateway')).toThrow(/workspaceProbe/)
  })

  it('only ever runs read-only commands: no secret read, no write, no shell from the client', () => {
    for (const type of STATUS_HOST_TYPES) {
      const text = statusSectionsFor(type, {workspaceProbe: WORKSPACE_PROBE})
        .map(section => section.command)
        .join('\n')
      expect(text).not.toMatch(/SSH_ORIGINAL_COMMAND|\beval\b|\$1|\$@|\.env|logs|cat \/|\brm\b|\bmv\b|\bchmod\b/)
    }
  })
})

describe('renderStatusScript', () => {
  it('ignores the client command: the script never reads SSH_ORIGINAL_COMMAND or its arguments', () => {
    for (const type of STATUS_HOST_TYPES) {
      const script = renderStatusScript(type, {workspaceProbe: WORKSPACE_PROBE})
      expect(script.startsWith('#!/bin/sh\n')).toBe(true)
      expect(script).not.toContain('SSH_ORIGINAL_COMMAND')
      expect(script).not.toMatch(/"\$[@*1-9]"|\$\{[@*1-9]/)
    }
  })

  it('writes a header, then each section followed by its exit code, in declared order', () => {
    const script = renderStatusScript('traces')
    const header = script.indexOf('@@infra-status-begin 1 traces@@')
    const compose = script.indexOf('@@infra-status-end compose')
    const detail = script.indexOf('@@infra-status-end detail')
    expect(header).toBeGreaterThan(0)
    expect(compose).toBeGreaterThan(header)
    expect(detail).toBeGreaterThan(compose)
    expect(script).toContain('docker compose --project-directory /mnt/traces/app ps --all --format json')
    expect(script).toContain('http://127.0.0.1:8081/detail')
  })

  it('embeds the gateway workspace probe inside the section, as given', () => {
    const script = renderStatusScript('gateway', {workspaceProbe: WORKSPACE_PROBE})
    expect(script).toContain(WORKSPACE_PROBE)
    expect(script).toContain('docker compose --project-directory /opt/gateway/deploy ps --format json')
  })

  it('has no redirect to a device file and no deletion, move or permission change', () => {
    for (const type of STATUS_HOST_TYPES) {
      const script = renderStatusScript(type, {workspaceProbe: WORKSPACE_PROBE})
      expect(script).not.toMatch(/\/dev\//)
      expect(script).not.toMatch(/\b(rm|mv|chmod|chown|tee)\b/)
    }
  })

  it('names the account and the root-owned path the trust script uses', () => {
    expect(STATUS_USER).toBe('infra-status')
    expect(STATUS_SCRIPT_PATH).toBe('/usr/local/sbin/infra-status')
  })
})

describe('parseStatusSections', () => {
  it('reads each section body and its exit code', () => {
    const output = [
      '@@infra-status-begin 1 vpn@@',
      'interface: wg0',
      '  public key: abc',
      '',
      '@@infra-status-end wg 0@@',
      '',
    ].join('\n')
    const parsed = parseStatusSections(output, 'vpn')
    expect(parsed).toEqual({
      ok: true,
      sections: new Map([['wg', {exitCode: 0, stdout: 'interface: wg0\n  public key: abc\n'}]]),
    })
  })

  it('keeps a failed section apart: the exit code is the command`s, not the script`s', () => {
    const output = ['@@infra-status-begin 1 umami@@', '@@infra-status-end compose 1@@', ''].join('\n')
    const parsed = parseStatusSections(output, 'umami')
    expect(parsed.ok && parsed.sections.get('compose')).toEqual({exitCode: 1, stdout: ''})
  })

  it('fails closed on output that is not a status script', () => {
    expect(parseStatusSections('', 'vpn')).toEqual({ok: false, reason: 'no-header'})
    expect(parseStatusSections('root@host: Permission denied', 'vpn')).toEqual({ok: false, reason: 'no-header'})
  })

  it('fails closed on a header for another host type or version', () => {
    expect(parseStatusSections('@@infra-status-begin 1 gateway@@\n', 'vpn')).toEqual({ok: false, reason: 'wrong-host'})
    expect(parseStatusSections('@@infra-status-begin 2 vpn@@\n', 'vpn')).toEqual({ok: false, reason: 'no-header'})
  })

  it('fails closed when a section has no end marker, so a cut-off connection is never a result', () => {
    const output = ['@@infra-status-begin 1 traces@@', 'partial', ''].join('\n')
    expect(parseStatusSections(output, 'traces')).toEqual({ok: false, reason: 'truncated'})
  })

  it('fails closed when any declared section is missing', () => {
    const output = ['@@infra-status-begin 1 traces@@', 'x', '@@infra-status-end compose 0@@', ''].join('\n')
    expect(parseStatusSections(output, 'traces')).toEqual({ok: false, reason: 'missing-section'})
  })

  it('fails closed on a section that ends twice', () => {
    const output = [
      '@@infra-status-begin 1 umami@@',
      '@@infra-status-end compose 0@@',
      '@@infra-status-end compose 0@@',
      '',
    ].join('\n')
    expect(parseStatusSections(output, 'umami')).toEqual({ok: false, reason: 'malformed'})
  })

  it('round-trips with the rendered script: the same section names come back', () => {
    const type = 'traces'
    const names = statusSectionsFor(type).map(section => section.name)
    const output = [
      '@@infra-status-begin 1 traces@@',
      ...names.flatMap(name => [`body of ${name}`, `@@infra-status-end ${name} 0@@`]),
    ].join('\n')
    const parsed = parseStatusSections(output, type)
    expect(parsed.ok && [...parsed.sections.keys()]).toEqual(names)
  })
})

describe('the vpn section', () => {
  // The status tier sees the interface, the server public key and a peer count. Peer keys, endpoints and tunnel
  // addresses stay out of it: the CLI lists those only in the operator tier (`vpn client list`).
  it('prints a summary of wg show and none of the peer details', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wg-stub-'))
    try {
      writeFileSync(
        join(dir, 'wg'),
        [
          '#!/bin/sh',
          "cat <<'EOF'",
          'interface: wg0',
          '  public key: SERVERPUBKEY=',
          '  private key: (hidden)',
          '  listening port: 51820',
          '',
          'peer: PEERONEKEY=',
          '  endpoint: 203.0.113.9:40000',
          '  allowed ips: 10.8.0.2/32',
          '',
          'peer: PEERTWOKEY=',
          '  endpoint: 203.0.113.10:40001',
          '  allowed ips: 10.8.0.3/32',
          'EOF',
          '',
        ].join('\n'),
      )
      chmodSync(join(dir, 'wg'), 0o755)
      const command = statusSectionsFor('vpn')[0]?.command ?? ''
      const run = Bun.spawnSync(['sh', '-c', command], {env: {PATH: `${dir}:/usr/bin:/bin`}})
      const text = run.stdout.toString()
      expect(run.exitCode).toBe(0)
      expect(text).toContain('interface: wg0')
      expect(text).toContain('public key: SERVERPUBKEY=')
      expect(text).toContain('peer-count: 2')
      expect(text).not.toMatch(/PEER|endpoint|allowed ips|203\.0\.113|10\.8\.|private key|listening/)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('fails the section when wg fails, so the client sees an interface that is down, not an empty summary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wg-stub-'))
    try {
      writeFileSync(join(dir, 'wg'), '#!/bin/sh\nexit 1\n')
      chmodSync(join(dir, 'wg'), 0o755)
      const command = statusSectionsFor('vpn')[0]?.command ?? ''
      const run = Bun.spawnSync(['sh', '-c', command], {env: {PATH: `${dir}:/usr/bin:/bin`}})
      expect(run.exitCode).not.toBe(0)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })
})

describe('the gateway workspace section has its own remote deadline', () => {
  const hasTimeout = Bun.which('timeout') !== null

  it('is wrapped in timeout(1), 10 seconds by default, and the probe text is carried through intact', () => {
    const probe = `echo "it's fine"\nexit 0`
    const command =
      statusSectionsFor('gateway', {workspaceProbe: probe}).find(s => s.name === 'workspace')?.command ?? ''
    expect(command).toMatch(/^timeout -k 2 10 sh -c '/)
    expect(command).toContain(String.raw`echo "it'\''s fine"`)
  })

  it('takes the deadline from an option', () => {
    const command =
      statusSectionsFor('gateway', {workspaceProbe: 'true', workspaceTimeoutSeconds: 3}).find(
        s => s.name === 'workspace',
      )?.command ?? ''
    expect(command).toMatch(/^timeout -k 2 3 sh -c /)
  })

  it('refuses a deadline that is not a small positive integer', () => {
    for (const bad of [0, -1, 1.5, 3600, Number.NaN]) {
      expect(() => statusSectionsFor('gateway', {workspaceProbe: 'true', workspaceTimeoutSeconds: bad})).toThrow(
        /workspaceTimeoutSeconds/,
      )
    }
  })

  it.skipIf(!hasTimeout)(
    'a stalled probe ends at the deadline with a failure marker, and the compose result survives',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'ws-stall-'))
      try {
        writeFileSync(join(dir, 'docker'), '#!/bin/sh\necho \'{"Name":"gateway","State":"running"}\'\n')
        chmodSync(join(dir, 'docker'), 0o755)
        const script = renderStatusScript('gateway', {workspaceProbe: 'sleep 30', workspaceTimeoutSeconds: 1}).replace(
          /^PATH=.*$/m,
          `PATH=${dir}:${dirname(Bun.which('timeout') ?? '/usr/bin/timeout')}:/usr/bin:/bin`,
        )
        const started = Date.now()
        const run = Bun.spawnSync(['sh', '-s'], {
          stdin: Buffer.from(script),
          env: {PATH: `${dir}:${process.env.PATH ?? '/usr/bin:/bin'}`},
        })
        expect(Date.now() - started).toBeLessThan(8000)
        const parsed = parseStatusSections(run.stdout.toString(), 'gateway', {workspaceProbe: 'x'})
        expect(parsed.ok).toBe(true)
        if (!parsed.ok) return
        expect(parsed.sections.get('compose')).toEqual({exitCode: 0, stdout: '{"Name":"gateway","State":"running"}\n'})
        expect(parsed.sections.get('workspace')?.exitCode).toBe(124)
      } finally {
        rmSync(dir, {recursive: true, force: true})
      }
    },
  )
})
