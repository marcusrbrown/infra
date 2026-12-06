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
