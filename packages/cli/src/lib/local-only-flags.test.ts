import {join} from 'node:path'
import {describe, expect, it} from 'bun:test'

import {assertLocalOnlyFlags} from './local-only-flags'

describe('assertLocalOnlyFlags', () => {
  it('passes when --local is set, whatever the flags', () => {
    expect(() => assertLocalOnlyFlags(true, [{flag: '--kit-file', given: true}])).not.toThrow()
  })

  it('passes when no local-only flag was given', () => {
    expect(() => assertLocalOnlyFlags(false, [{flag: '--kit-file', given: false}])).not.toThrow()
  })

  it('names every flag that needs --local, never a value', () => {
    expect(() =>
      assertLocalOnlyFlags(false, [
        {flag: '--gateway-image-digest', given: true},
        {flag: '--workspace-image-digest', given: true},
        {flag: '--other', given: false},
      ]),
    ).toThrow('--gateway-image-digest, --workspace-image-digest')
    expect(() => assertLocalOnlyFlags(false, [{flag: '--kit-file', given: true}])).toThrow('--local')
  })
})

async function run(args: string[]): Promise<{exitCode: number; stderr: string; stdout: string}> {
  const proc = Bun.spawn([process.execPath, '--env-file=/dev/null', join(import.meta.dir, '..', 'cli.ts'), ...args], {
    env: {PATH: '/nonexistent', HOME: '/nonexistent', NO_COLOR: '1', INFRA_UNDER_BUN_TEST: '1'},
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

// The commands, run as the operator runs them. Every case stops before `gh` is looked for, before a store is asked and
// before any workflow is dispatched: the environment is empty and there is no network to reach.
describe('the deploy commands refuse a local-only flag without --local', () => {
  const DIGEST = `sha256:${'a'.repeat(64)}`

  it.each([
    ['gateway', ['gateway', 'deploy', '--gateway-image-digest', DIGEST], '--gateway-image-digest'],
    ['gateway', ['gateway', 'deploy', '--workspace-image-digest', DIGEST], '--workspace-image-digest'],
    [
      'traces',
      ['traces', 'deploy', '--collector-image', `ghcr.io/x/y/traces-collector@${DIGEST}`],
      '--collector-image',
    ],
    ['vault', ['vault', 'deploy', '--kit-file', '/nonexistent/kit.env'], '--kit-file'],
    ['vault', ['vault', 'deploy', '--kit-prompt'], '--kit-prompt'],
    ['vpn', ['vpn', 'deploy', '--force-server-key'], '--force-server-key'],
    ['cliproxy', ['cliproxy', 'deploy', '--force-config'], '--force-config'],
    ['cliproxy', ['cliproxy', 'deploy', '--force-config', '--dry-run'], '--force-config'],
    ['gateway', ['gateway', 'deploy', '--force-recreate'], '--force-recreate'],
    ['gateway', ['gateway', 'deploy', '--force-recreate', '--dry-run'], '--force-recreate'],
  ])('%s: %s', async (_app, args, flag) => {
    const result = await run(args)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(flag)
    expect(result.stderr).toContain('--local')
    // It never got as far as asking for gh or dispatching.
    expect(result.stderr).not.toContain('gh CLI is required')
    expect(result.stdout).not.toContain('Workflow triggered')
    expect(result.stdout).not.toContain('Dry run')
  })

  it.each([
    [[], 'infra vpn deploy --local --force-server-key'],
    // A suggestion that dropped --dry-run would turn a rehearsal into a real rotation.
    [['--dry-run'], 'infra vpn deploy --local --force-server-key --dry-run'],
  ])('vpn: the refusal of %p suggests exactly %s', async (extra, rerun) => {
    const result = await run(['vpn', 'deploy', '--force-server-key', ...extra])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('only applies to a local deploy')
    expect(result.stderr).toContain('Nothing was dispatched.')
    expect(/ Run: (.*)$/m.exec(result.stderr)?.[1]).toBe(rerun)
    expect(result.stderr).not.toContain('gh CLI is required')
    expect(result.stdout).not.toContain('Dry run')
  })

  it('a dry run is refused the same way', async () => {
    const result = await run(['vault', 'deploy', '--dry-run', '--kit-file', '/nonexistent/kit.env'])
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--kit-file')
  })
})
