/**
 * The status tier's remote side: one fixed, root-owned script per host type, and the reader for its output.
 *
 * sshd runs the script for the `infra-status` account whatever command the client sends (`ForceCommand`), so the
 * script never reads the client's command or arguments. It prints a header, then each section's output followed by
 * the exit code of that section's command, in a fixed order. A client parses what it needs from the sections and
 * treats anything it cannot read as `unknown`.
 *
 * It emits only what today's status commands read over SSH: compose service states, a `wg show` summary (the server
 * key and a peer count, never a peer), the running image names, the trace stack's health verdict and the gateway's workspace memory block.
 *
 * Section command text is repeated from the CLI's status commands (`packages/` modules cannot import each other's
 * apps). A CLI test pins each command to the constant it repeats.
 */

export const STATUS_USER = 'infra-status'
/** Root-owned. The sudoers rule and `ForceCommand` name exactly this path. */
export const STATUS_SCRIPT_PATH = '/usr/local/sbin/infra-status'

export const STATUS_HOST_TYPES = [
  'gateway',
  'umami',
  'dashboard',
  'cliproxy',
  'vpn',
  'traces',
  'broker',
  'vault',
] as const
export type StatusHostType = (typeof STATUS_HOST_TYPES)[number]

/** Bumped when the output layout changes; a client reads only the version it knows. */
const FORMAT_VERSION = 1

export interface StatusSection {
  /** `[a-z][a-z0-9-]*`. */
  name: string
  /** Shell run in a subshell, as root. */
  command: string
}

export interface StatusScriptOptions {
  /**
   * The gateway workspace probe script (`buildWorkspaceProbeScript()` in `gateway-workspace-probe.ts`). It is a multi-line script, so the
   * caller supplies it rather than this module copying it.
   */
  workspaceProbe?: string | undefined
  /** The remote deadline for the gateway workspace probe, in whole seconds. Default 10. */
  workspaceTimeoutSeconds?: number | undefined
}

const DEFAULT_WORKSPACE_TIMEOUT_SECONDS = 10

/**
 * The probe runs under `timeout`: a stalled probe ends with a non-zero exit (124, or 137 after the grace), which the
 * section's end marker carries, so the compose result before it survives and the client reads the workspace as unknown.
 * The probe text goes through `sh -c` in single quotes, so nothing in it can end the quoting.
 */
function withDeadline(probe: string, seconds: number | undefined): string {
  const limit = seconds ?? DEFAULT_WORKSPACE_TIMEOUT_SECONDS
  if (!Number.isInteger(limit) || limit < 1 || limit > 120) {
    throw new Error('workspaceTimeoutSeconds must be a whole number of seconds from 1 to 120.')
  }
  return `timeout -k 2 ${limit} sh -c '${probe.replaceAll("'", String.raw`'\''`)}'`
}

/** The compose project directory on each host, as the matching deploy lays it out. */
const COMPOSE_DIRS = {
  gateway: '/opt/gateway/deploy',
  umami: '/opt/umami',
  dashboard: '/opt/dashboard',
  traces: '/mnt/traces/app',
  broker: '/opt/broker',
  vault: '/opt/vault',
} as const satisfies Partial<Record<StatusHostType, string>>

const composePs = (type: keyof typeof COMPOSE_DIRS): string =>
  `docker compose --project-directory ${COMPOSE_DIRS[type]} ps --format json`

const TRACES_DETAIL_SENTINEL = 'TRACES_DETAIL_END'

export function statusSectionsFor(type: StatusHostType, options: StatusScriptOptions = {}): StatusSection[] {
  switch (type) {
    case 'gateway': {
      if (options.workspaceProbe === undefined || options.workspaceProbe.trim() === '') {
        throw new Error('The gateway status script needs the workspaceProbe script.')
      }
      return [
        {name: 'compose', command: composePs('gateway')},
        {name: 'workspace', command: withDeadline(options.workspaceProbe, options.workspaceTimeoutSeconds)},
      ]
    }
    case 'umami':
    case 'dashboard':
    case 'broker':
    case 'vault': {
      return [{name: 'compose', command: composePs(type)}]
    }
    case 'cliproxy': {
      return [{name: 'containers', command: `docker ps --format '{{.Image}}'`}]
    }
    case 'vpn': {
      // A summary, not `wg show wg0`: peer keys, endpoints and tunnel addresses stay in the operator tier.
      return [
        {
          name: 'wg',
          command: [
            'summary=$(wg show wg0) || exit 1',
            'echo "interface: wg0"',
            String.raw`printf '%s\n' "$summary" | grep '^  public key: ' || true`,
            String.raw`echo "peer-count: $(printf '%s\n' "$summary" | grep -c '^peer:' || true)"`,
          ].join('\n'),
        },
      ]
    }
    case 'traces': {
      return [
        {name: 'compose', command: `docker compose --project-directory ${COMPOSE_DIRS.traces} ps --all --format json`},
        {
          name: 'detail',
          command: `docker compose --project-directory ${COMPOSE_DIRS.traces} exec -T health-reporter wget -q -O - http://127.0.0.1:8081/detail && echo && echo ${TRACES_DETAIL_SENTINEL}`,
        },
      ]
    }
  }
}

const BEGIN = (type: StatusHostType): string => `@@infra-status-begin ${FORMAT_VERSION} ${type}@@`
const endMarker = (name: string): string => `@@infra-status-end ${name} `

/** The script file's contents. */
export function renderStatusScript(type: StatusHostType, options: StatusScriptOptions = {}): string {
  const blocks = statusSectionsFor(type, options).map(section =>
    [
      '(',
      section.command,
      ')',
      'rc=$?',
      // The blank line keeps the marker on its own line when the command's output has no final newline.
      'echo',
      `echo "${endMarker(section.name)}$rc@@"`,
    ].join('\n'),
  )
  return [
    '#!/bin/sh',
    '# Managed by marcusrbrown/infra (packages/shared/server/status-script.ts). Root-owned.',
    '# Run through sudo by sshd for the status account. The client command is ignored on purpose.',
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'export PATH',
    `echo '${BEGIN(type)}'`,
    ...blocks,
    '',
  ].join('\n')
}

export type StatusParseFailure = 'no-header' | 'wrong-host' | 'truncated' | 'malformed' | 'missing-section'

export interface SectionOutput {
  exitCode: number
  stdout: string
}

export type StatusSections = {ok: true; sections: Map<string, SectionOutput>} | {ok: false; reason: StatusParseFailure}

const HEADER = /^@@infra-status-begin (\d+) ([a-z]+)@@$/
const END = /^@@infra-status-end ([a-z][a-z\d-]*) (\d{1,3})@@$/

/**
 * Reads the script's output for a host of the given type. It fails closed: output that is not this script's, is for
 * another host type, ends early, repeats a section or lacks a declared one is never a result.
 */
export function parseStatusSections(
  output: string,
  type: StatusHostType,
  options: StatusScriptOptions = {},
): StatusSections {
  const lines = output.split('\n')
  const first = lines.findIndex(line => line.trim() !== '')
  const header = first === -1 ? null : HEADER.exec(lines[first]?.trim() ?? '')
  if (header === null || Number(header[1]) !== FORMAT_VERSION) return {ok: false, reason: 'no-header'}
  if (header[2] !== type) return {ok: false, reason: 'wrong-host'}

  const sections = new Map<string, SectionOutput>()
  let body: string[] = []
  for (const line of lines.slice(first + 1)) {
    const end = END.exec(line.trim())
    if (end === null) {
      body.push(line)
      continue
    }
    const name = end[1] ?? ''
    if (sections.has(name)) return {ok: false, reason: 'malformed'}
    // The script adds one blank line before each marker.
    if (body.at(-1) === '') body = body.slice(0, -1)
    sections.set(name, {exitCode: Number(end[2]), stdout: body.length === 0 ? '' : `${body.join('\n')}\n`})
    body = []
  }
  // Text after the last marker means the script was cut off; so does no marker at all.
  if (body.some(line => line.trim() !== '') || sections.size === 0) return {ok: false, reason: 'truncated'}

  const declared = statusSectionsFor(type, {workspaceProbe: options.workspaceProbe ?? 'declared'})
  for (const section of declared) {
    if (!sections.has(section.name)) return {ok: false, reason: 'missing-section'}
  }
  return {ok: true, sections}
}
