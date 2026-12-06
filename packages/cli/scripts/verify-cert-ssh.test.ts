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
  bootstrapUser: 'root',
  knownHostsFile: '/work/known_hosts',
}

/** What a step would send to the host, flattened: the ssh argument that is the remote command, and stdin. */
const remoteCommands = (steps: Step[]): string[] =>
  steps.flatMap(step => (step.remote === undefined ? [] : [step.remote]))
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

  it('every step is its own connection: ControlMaster=no and ControlPath=none, so no existing master is used or left', () => {
    // The operator's ssh config can say `ControlMaster auto`. Without these a check can ride a master that an earlier
    // login opened with another key, and then the certificate under test is never presented.
    const steps = [
      ...all(),
      ...planApply({...target, bootstrapUser: 'ubuntu'}, {identityFile: '/work/id', caPublicKey: CA_KEY}),
    ]
    expect(steps.length).toBeGreaterThan(10)
    for (const step of steps) {
      const pairs = step.argv.flatMap((arg, index) => (step.argv[index - 1] === '-o' ? [arg] : []))
      expect(pairs.filter(arg => arg === 'ControlMaster=no')).toHaveLength(1)
      expect(pairs.filter(arg => arg === 'ControlPath=none')).toHaveLength(1)
      expect(step.argv.some(arg => arg.startsWith('ControlPersist'))).toBe(false)
    }
  })

  it('--plan shows the options on every step, the bootstrap apply included', async () => {
    const lines: string[] = []
    await runSteps(
      all(),
      async () => ({exitCode: 0, stdout: '', stderr: ''}),
      line => lines.push(line),
      {plan: true},
    )
    const locals = lines.filter(line => line.trim().startsWith('local:'))
    expect(locals.length).toBe(all().length)
    for (const line of locals) {
      expect(line).toContain('-o ControlMaster=no')
      expect(line).toContain('-o ControlPath=none')
    }
  })

  it('has no redirect to a device file, whatever the step, in anything sent to the host', () => {
    // `-F /dev/null` is a local ssh option that names the empty config. What is sent to the host is the remote command
    // and stdin, and neither may mention a device file.
    const sent = all()
      .map(step => `${step.remote ?? ''}\n${step.stdin ?? ''}`)
      .join('\n')
    expect(sent).not.toMatch(/\/dev\//)
    for (const step of all()) expect(step.argv.slice(1, 3)).toEqual(['-F', '/dev/null'])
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

describe('the bootstrap user is not the certificate login user', () => {
  const ubuntu: Target = {...target, hostType: 'vpn', loginUser: 'ubuntu', bootstrapUser: 'ubuntu'}
  const applyAsUbuntu = planApply(ubuntu, {identityFile: '/work/id', caPublicKey: CA_KEY})

  it('a bootstrap user that is not root runs apply through sudo -n, with the same script on stdin', () => {
    expect(remoteCommands(applyAsUbuntu)).toEqual(['sudo -n sh -s', 'sudo -n sh -s'])
    expect(applyAsUbuntu[0]?.argv.at(-2)).toBe('ubuntu@203.0.113.7')
    expect(applyAsUbuntu[0]?.argv.at(-1)).toBe('sudo -n sh -s')
    expect(applyAsUbuntu[0]?.stdin).toBe(applyAsUbuntu[1]?.stdin)
  })

  it('root runs apply with no sudo, as before', () => {
    expect(remoteCommands(planApply(target, {identityFile: '/work/id', caPublicKey: CA_KEY}))).toEqual([
      'sh -s',
      'sh -s',
    ])
  })

  it('the principals file is for the certificate login user, whatever the bootstrap user is', () => {
    const rootBootstrap = planApply({...ubuntu, bootstrapUser: 'root'}, {identityFile: '/work/id', caPublicKey: CA_KEY})
    expect(rootBootstrap[0]?.stdin).toBe(applyAsUbuntu[0]?.stdin)
    expect(rootBootstrap[0]?.argv.at(-2)).toBe('root@203.0.113.7')
    const other = planApply({...ubuntu, loginUser: 'deploy'}, {identityFile: '/work/id', caPublicKey: CA_KEY})
    expect(other[0]?.stdin).toContain('infra-principals')
    expect(other[0]?.stdin).not.toBe(applyAsUbuntu[0]?.stdin)
  })

  it('the effective-config check logs in as the bootstrap user and runs sshd through sudo -n', () => {
    const restrictions = planRestrictions(ubuntu, {
      identityFile: '/work/id',
      keyFile: '/work/k/id',
      certFile: '/work/k/id-cert.pub',
    })
    const effective = restrictions.find(step => step.name.startsWith('effective'))
    expect(effective?.argv.at(-2)).toBe('ubuntu@203.0.113.7')
    expect(effective?.remote).toBe('sudo -n sshd -T -C user=infra-status,host=localhost,addr=127.0.0.1')
    // And nothing else in the restrictions plan uses the bootstrap user or sudo.
    for (const step of restrictions.filter(entry => entry !== effective)) {
      expect(step.argv).not.toContain('ubuntu@203.0.113.7')
      expect(step.remote ?? '').not.toContain('sudo')
    }
  })

  it('the operator forward still logs in as the certificate login user', () => {
    const forward = planOperatorForward(ubuntu, {keyFile: '/work/k/id', certFile: '/work/k/id-cert.pub'})
    expect(forward[0]?.argv.at(-1)).toBe('ubuntu@203.0.113.7')
    const rootBoot = planOperatorForward(
      {...ubuntu, loginUser: 'root', bootstrapUser: 'ubuntu'},
      {keyFile: 'k', certFile: 'c'},
    )
    expect(rootBoot[0]?.argv.at(-1)).toBe('root@203.0.113.7')
  })

  it('--bootstrap-user is read from the arguments, and defaults to the host login user', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-bootstrap-'))
    try {
      const caFile = join(dir, 'ca.pub')
      writeFileSync(caFile, `${CA_KEY}\n`)
      const base = [
        'apply',
        '--host',
        '203.0.113.7',
        '--host-type',
        'vpn',
        '--ca-file',
        caFile,
        '--identity',
        '/work/id',
        '--known-hosts',
        '/work/kh',
        '--plan',
      ]
      const lines: string[] = []
      await main(base, line => lines.push(line))
      expect(lines.join('\n')).toContain('ubuntu@203.0.113.7 sudo -n sh -s')

      const explicit: string[] = []
      await main([...base, '--bootstrap-user', 'root'], line => explicit.push(line))
      expect(explicit.join('\n')).toContain('root@203.0.113.7 sh -s')
      expect(explicit.join('\n')).not.toContain('sudo')
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('refuses a bootstrap user that could be an ssh option or a path', async () => {
    for (const bad of ['-oProxyCommand=x', 'a/b', 'a b', '']) {
      await expect(
        main(
          [
            'apply',
            '--host',
            '203.0.113.7',
            '--host-type',
            'vpn',
            '--ca-file',
            '/x',
            '--identity',
            '/y',
            '--known-hosts',
            '/z',
            '--bootstrap-user',
            bad,
            '--plan',
          ],
          () => undefined,
        ),
      ).rejects.toThrow(/bootstrap-user|needs a value/)
    }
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
    // A connection that failed before the forward was asked for proves nothing about forwarding.
    for (const stderr of [
      '',
      'kex_exchange_identification: read: Connection reset by peer',
      'Connection closed by 203.0.113.7 port 22',
      'infra-status@203.0.113.7: Permission denied (publickey).',
      'Host key verification failed.',
    ]) {
      expect(stdio.check({exitCode: 255, stdout: '', stderr})).toContain('inconclusive')
    }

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
