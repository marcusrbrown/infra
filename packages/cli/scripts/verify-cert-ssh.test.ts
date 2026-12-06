import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {renderCaTrustScript} from '@marcusrbrown/infra-shared/server/ssh-ca-trust'
import {describe, expect, it} from 'bun:test'

import {
  main,
  parseArgs,
  planApply,
  planOperatorForward,
  planRestrictions,
  planStatus,
  runSteps,
  type Step,
  type StepRunner,
  type Target,
} from './verify-cert-ssh'

const CA_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test-ca'

const target: Target = {
  host: '203.0.113.7',
  hostType: 'umami',
  loginUser: 'root',
  knownHostsFile: '/work/known_hosts',
}

/** What a step would send to the host, flattened: the ssh argument that is the remote command, and stdin. */
const remoteCommands = (steps: Step[]): string[] =>
  steps.flatMap(step => (step.remote === undefined ? [] : [step.remote]))
const everything = (steps: Step[]): string =>
  steps.map(step => `${step.argv.join(' ')}\n${step.stdin ?? ''}`).join('\n')

describe('parseArgs', () => {
  it('reads a command, valued options and flags', () => {
    expect(parseArgs(['apply', '--host', 'h.example.test', '--plan', '--host-type', 'umami'])).toEqual({
      command: 'apply',
      options: {host: 'h.example.test', 'host-type': 'umami'},
      flags: ['plan'],
    })
  })

  it('refuses an unknown shape so a typo never runs a step', () => {
    expect(() => parseArgs(['apply', 'extra'])).toThrow('Unexpected argument')
    expect(() => parseArgs(['apply', '--host'])).toThrow('needs a value')
  })
})

describe('every step: the host, the keys and the remote text', () => {
  const all = (): Step[] => [
    ...planApply(target, {identityFile: '/work/id', caPublicKey: CA_KEY, workspaceProbe: 'probe'}),
    ...planStatus(target, {keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'}),
    ...planRestrictions(target, {
      identityFile: '/work/id',
      keyFile: '/work/k/id',
      certFile: '/work/k/id-cert.pub',
    }),
    ...planOperatorForward(target, {keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'}),
  ]

  it('pins the host key from the given file and never weakens it', () => {
    for (const step of all()) {
      if (step.argv[0] !== 'ssh') continue
      expect(step.argv).toContain('StrictHostKeyChecking=yes')
      expect(step.argv).toContain('UserKnownHostsFile=/work/known_hosts')
      expect(step.argv).toContain('BatchMode=yes')
      expect(step.argv.join(' ')).not.toMatch(/StrictHostKeyChecking=(no|accept-new)/)
    }
  })

  it('has no redirect to a device file, whatever the step, in anything sent to the host', () => {
    expect(everything(all())).not.toMatch(/\/dev\//)
  })

  it('sends no deletion, move, permission change or write from a check step', () => {
    const checks = [
      ...planStatus(target, {keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'}),
      ...planRestrictions(target, {identityFile: '/work/id', keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'}),
      ...planOperatorForward(target, {keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'}),
    ]
    for (const command of remoteCommands(checks)) {
      expect(command).not.toMatch(/\b(rm|mv|chmod|chown|tee|cp)\b|>/)
    }
  })

  it('refuses a host that could be read as an ssh option', () => {
    for (const bad of ['-oProxyCommand=x', 'a b', 'a;b', '']) {
      expect(() => planStatus({...target, host: bad}, {keyFile: 'k', certFile: 'c'})).toThrow('Invalid host')
    }
  })
})

describe('planApply', () => {
  const steps = planApply(target, {identityFile: '/work/id', caPublicKey: CA_KEY, workspaceProbe: 'probe'})

  it('is one remote command, `sh -s`, run twice: the second run must change nothing', () => {
    expect(remoteCommands(steps)).toEqual(['sh -s', 'sh -s'])
    expect(steps.map(step => step.name)).toEqual(['apply CA trust', 'apply again: nothing changes'])
  })

  it('sends exactly the script ssh-ca-trust.ts renders, on stdin and never in the argv', () => {
    const script = renderCaTrustScript({
      caPublicKey: CA_KEY,
      hostType: 'umami',
      loginUser: 'root',
      workspaceProbe: 'probe',
    })
    for (const step of steps) {
      expect(step.stdin).toBe(script)
      expect(step.argv.join(' ')).not.toContain('INFRA_EOF')
    }
  })

  it('uses the bootstrap identity only, with the agent off', () => {
    expect(steps[0]?.argv).toEqual(
      expect.arrayContaining(['-i', '/work/id', 'IdentitiesOnly=yes', 'IdentityAgent=none']),
    )
    expect(steps[0]?.argv.at(-2)).toBe('root@203.0.113.7')
  })

  const run = (step: Step | undefined, exitCode: number, stdout: string) =>
    step?.check({exitCode, stdout, stderr: ''}) as string | undefined

  it('passes on applied, then on unchanged, and fails on anything else', () => {
    expect(run(steps[0], 0, 'INFRA_CA_TRUST_APPLIED\n')).toBeUndefined()
    expect(run(steps[0], 0, 'INFRA_CA_TRUST_UNCHANGED\n')).toBeUndefined()
    expect(run(steps[1], 0, 'INFRA_CA_TRUST_UNCHANGED\n')).toBeUndefined()
    expect(run(steps[1], 0, 'INFRA_CA_TRUST_APPLIED\n')).toContain('changed')
    expect(run(steps[0], 1, 'INFRA_SSHD_INVALID\n')).toContain('sshd-invalid')
    expect(run(steps[0], 255, '')).toContain('inconclusive')
  })
})

describe('planStatus', () => {
  const steps = planStatus(target, {keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'})

  it('connects as infra-status with the certificate and no agent, and sends one fixed word', () => {
    expect(steps[0]?.argv.at(-2)).toBe('infra-status@203.0.113.7')
    expect(steps[0]?.remote).toBe('status')
    expect(steps[0]?.argv).toEqual(
      expect.arrayContaining(['CertificateFile=/work/k/id-cert.pub', 'IdentitiesOnly=yes', 'IdentityAgent=none']),
    )
  })

  it('passes only on the status script header for this host type', () => {
    const ok = '@@infra-status-begin 1 umami@@\n\n@@infra-status-end compose 1@@\n'
    expect(steps[0]?.check({exitCode: 0, stdout: ok, stderr: ''})).toBeUndefined()
    expect(steps[0]?.check({exitCode: 255, stdout: '', stderr: 'Permission denied'})).toContain('exit 255')
    expect(steps[0]?.check({exitCode: 0, stdout: 'Welcome to Ubuntu\n', stderr: ''})).toContain('not the status script')
  })

  it('shows that a different command is ignored: the marker never runs', () => {
    expect(steps[1]?.remote).toContain('SHOULD-NOT-RUN')
    const ran = '@@infra-status-begin 1 umami@@\n\n@@infra-status-end compose 1@@\nSHOULD-NOT-RUN\n'
    expect(steps[1]?.check({exitCode: 0, stdout: ran, stderr: ''})).toContain('ran the client command')
    const ignored = '@@infra-status-begin 1 umami@@\n\n@@infra-status-end compose 1@@\n'
    expect(steps[1]?.check({exitCode: 0, stdout: ignored, stderr: ''})).toBeUndefined()
  })
})

describe('planRestrictions', () => {
  const steps = planRestrictions(target, {
    identityFile: '/work/id',
    keyFile: '/work/k/id',
    certFile: '/work/k/id-cert.pub',
  })
  const byName = (name: string): Step => {
    const step = steps.find(entry => entry.name.startsWith(name))
    if (step === undefined) throw new Error(`no step ${name}`)
    return step
  }

  it('names every restriction the plan lists: command, pty, tcp, stdio and unix-socket forwarding, and the effective config', () => {
    expect(steps.map(step => step.name)).toEqual([
      'status script only: client command ignored',
      'no pty',
      'no local tcp forwarding (stdio)',
      'no remote tcp forwarding',
      'no unix-socket forwarding',
      'agent and X11 forwarding: evidence',
      'effective sshd settings for infra-status',
    ])
  })

  it('no pty: passes only when ssh says the request failed', () => {
    const step = byName('no pty')
    expect(step.argv).toContain('-tt')
    expect(step.check({exitCode: 0, stdout: '', stderr: 'PTY allocation request failed on channel 0'})).toBeUndefined()
    expect(step.check({exitCode: 0, stdout: '', stderr: ''})).toContain('pty')
  })

  it('no forwarding: passes only on a refusal, and fails when a banner or a bound forward comes back', () => {
    const stdio = byName('no local tcp')
    expect(stdio.argv).toContain('-W')
    expect(
      stdio.check({exitCode: 255, stdout: '', stderr: 'channel 0: open failed: administratively prohibited'}),
    ).toBeUndefined()
    expect(stdio.check({exitCode: 0, stdout: 'SSH-2.0-OpenSSH_9.6\n', stderr: ''})).toContain('forward')

    const remote = byName('no remote tcp')
    expect(remote.argv).toEqual(expect.arrayContaining(['ExitOnForwardFailure=yes']))
    expect(remote.check({exitCode: 255, stdout: '', stderr: 'Error: remote port forwarding failed'})).toBeUndefined()
    expect(remote.check({exitCode: 0, stdout: '', stderr: ''})).toContain('forward')

    const unix = byName('no unix-socket')
    expect(unix.check({exitCode: 255, stdout: '', stderr: 'Error: remote port forwarding failed'})).toBeUndefined()
    expect(unix.check({exitCode: 0, stdout: '', stderr: ''})).toContain('forward')
  })

  it('the effective-config step is the only one that logs in as root, with the bootstrap identity', () => {
    const rooted = steps.filter(step => step.argv.some(arg => arg.startsWith('root@')))
    expect(rooted.map(step => step.name)).toEqual(['effective sshd settings for infra-status'])
    const step = rooted[0]
    expect(step?.remote).toBe('sshd -T -C user=infra-status,host=localhost,addr=127.0.0.1')
    const good =
      'disableforwarding yes\npermittty no\nauthenticationmethods publickey\nforcecommand sudo -n /usr/local/sbin/infra-status\n'
    expect(step?.check({exitCode: 0, stdout: good, stderr: ''})).toBeUndefined()
    expect(step?.check({exitCode: 0, stdout: good.replace('permittty no', 'permittty yes'), stderr: ''})).toContain(
      'permittty no',
    )
  })

  it('every step but the effective-config one connects as infra-status with the unrestricted certificate', () => {
    for (const step of steps.filter(entry => !entry.name.startsWith('effective'))) {
      expect(step.argv).toContain('infra-status@203.0.113.7')
      expect(step.argv).toContain('CertificateFile=/work/k/id-cert.pub')
    }
  })
})

describe('planOperatorForward', () => {
  const steps = planOperatorForward(target, {keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'})

  it('logs in as the host login user with the operator certificate and forwards one loopback port to sshd', () => {
    expect(steps[0]?.argv.at(-1)).toBe('root@203.0.113.7')
    expect(steps[0]?.argv).toContain('-W')
    expect(steps[0]?.argv).toContain('127.0.0.1:22')
    expect(steps[0]?.check({exitCode: 0, stdout: 'SSH-2.0-OpenSSH_9.6\n', stderr: ''})).toBeUndefined()
    expect(steps[0]?.check({exitCode: 255, stdout: '', stderr: 'administratively prohibited'})).toContain('exit 255')
  })

  it('uses ubuntu for a vpn host', () => {
    const vpn = planOperatorForward({...target, hostType: 'vpn', loginUser: 'ubuntu'}, {keyFile: 'k', certFile: 'c'})
    expect(vpn[0]?.argv.at(-1)).toBe('ubuntu@203.0.113.7')
  })
})

describe('runSteps', () => {
  const step = (name: string, failure?: string): Step => ({
    name,
    argv: ['true'],
    check: () => failure,
  })

  it('runs every step, reports each, and fails if any step fails', async () => {
    const runner: StepRunner = async () => ({exitCode: 0, stdout: '', stderr: ''})
    const lines: string[] = []
    const ok = await runSteps([step('a'), step('b', 'broken'), step('c')], runner, line => lines.push(line))
    expect(ok).toBe(false)
    expect(lines).toEqual(['PASS a', 'FAIL b: broken', 'PASS c'])
  })

  it('treats a runner that throws as a failed step, never a pass', async () => {
    const runner: StepRunner = async () => {
      throw new Error('spawn ssh ENOENT')
    }
    const lines: string[] = []
    expect(await runSteps([step('a')], runner, line => lines.push(line))).toBe(false)
    expect(lines).toEqual(['FAIL a: spawn ssh ENOENT'])
  })

  it('--plan lists the steps and runs nothing', async () => {
    let ran = false
    const runner: StepRunner = async () => {
      ran = true
      return {exitCode: 0, stdout: '', stderr: ''}
    }
    const lines: string[] = []
    const ok = await runSteps(
      [{...step('a'), remote: 'status', argv: ['ssh', 'x@h', 'status']}],
      runner,
      line => lines.push(line),
      {
        plan: true,
      },
    )
    expect(ok).toBe(true)
    expect(ran).toBe(false)
    expect(lines.join('\n')).toContain('a')
    expect(lines.join('\n')).toContain('ssh x@h status')
  })
})

describe('main: render', () => {
  it('prints the exact script apply sends, and touches nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-render-'))
    try {
      const caFile = join(dir, 'ca.pub')
      writeFileSync(caFile, `${CA_KEY}\n`)
      const lines: string[] = []
      await main(['render', '--host-type', 'vpn', '--ca-file', caFile], line => lines.push(line))
      expect(lines.join('\n')).toBe(
        renderCaTrustScript({caPublicKey: CA_KEY, hostType: 'vpn', loginUser: 'ubuntu', workspaceProbe: undefined}),
      )
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('refuses an unknown host type', async () => {
    await expect(main(['render', '--host-type', 'nope', '--ca-file', '/x'], () => undefined)).rejects.toThrow(
      '--host-type',
    )
  })
})
