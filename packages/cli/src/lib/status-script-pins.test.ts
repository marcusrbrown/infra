import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

import {statusSectionsFor} from '@marcusrbrown/infra-shared/server/status-script'
import {describe, expect, it} from 'bun:test'

import {REMOTE_COMMANDS} from '../commands/traces/remote'

/**
 * The status script repeats the commands the CLI's status readers send over SSH today, because a host runs the script
 * and the CLI parses what it prints. The two sides must not drift, so each repeated command is pinned to its source.
 */

const COMMANDS = resolve(import.meta.dir, '../commands')
const sourceOf = (path: string): string => readFileSync(resolve(COMMANDS, path), 'utf-8')
const section = (type: Parameters<typeof statusSectionsFor>[0], name: string): string => {
  const found = statusSectionsFor(type, {workspaceProbe: 'probe'}).find(entry => entry.name === name)
  if (found === undefined) throw new Error(`no ${type} section ${name}`)
  return found.command
}

describe('status script commands match what the CLI sends today', () => {
  it('traces: the compose state and the reporter detail are the traces remote commands, byte for byte', () => {
    expect(section('traces', 'compose')).toBe(REMOTE_COMMANDS.composePs)
    expect(section('traces', 'detail')).toBe(REMOTE_COMMANDS.reporterDetail)
  })

  it.each([
    ['gateway', 'gateway/status.ts', '../../../shared/server/gateway-workspace-probe.ts', '/opt/gateway/deploy'],
    ['umami', 'umami/status.ts', 'umami/status.ts', '/opt/umami'],
    ['dashboard', 'dashboard/status.ts', 'dashboard/status.ts', '/opt/dashboard'],
  ] as const)('%s: the compose project directory and command', (type, file, constantFile, directory) => {
    const source = sourceOf(file)
    expect(sourceOf(constantFile)).toContain(`COMPOSE_PROJECT_DIR = '${directory}'`)
    // eslint-disable-next-line no-template-curly-in-string -- the source text, not a template
    expect(source).toContain('docker compose --project-directory ${COMPOSE_PROJECT_DIR} ps --format json')
    expect(section(type, 'compose')).toBe(`docker compose --project-directory ${directory} ps --format json`)
  })

  it('cliproxy: the running image list', () => {
    expect(sourceOf('cliproxy/status.ts')).toContain(`docker ps --format '{{.Image}}'`)
    expect(section('cliproxy', 'containers')).toBe(`docker ps --format '{{.Image}}'`)
  })

  it('vpn: the same interface, reduced to the summary the status tier is allowed to see', () => {
    expect(sourceOf('vpn/shared.ts')).toContain("'sudo wg show wg0'")
    expect(section('vpn', 'wg')).toContain('wg show wg0')
    // The status script runs as root already, so it never needs sudo.
    expect(section('vpn', 'wg')).not.toContain('sudo')
  })

  it('broker and vault: the compose directory their deploys use', () => {
    expect(sourceOf('../../../../apps/broker/src/deploy.ts')).toContain("REMOTE_DIR = '/opt/broker'")
    expect(section('broker', 'compose')).toContain('--project-directory /opt/broker ')
    expect(section('vault', 'compose')).toContain('--project-directory /opt/vault ')
  })
})
