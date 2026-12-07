import {describe, expect, it} from 'bun:test'

import {closeControlMaster, controlMasterExitCommand, trackSshUse} from './ssh-control'

describe('controlMasterExitCommand', () => {
  it('names the same socket and opens no connection of its own', () => {
    expect(controlMasterExitCommand({controlPath: '/tmp/x/cm-%r@%h:%p', user: 'root', host: 'h.example.test'})).toEqual(
      [
        'ssh',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ControlPath=/tmp/x/cm-%r@%h:%p',
        '-O',
        'exit',
        'root@h.example.test',
      ],
    )
    // With identity options (a certificate run) they come first, as in every other command.
    expect(
      controlMasterExitCommand({
        controlPath: '/tmp/x/cm',
        user: 'root',
        host: 'h.example.test',
        identityArgs: ['-F', '/dev/null'],
      }).slice(0, 3),
    ).toEqual(['ssh', '-F', '/dev/null'])
  })

  it('refuses a host or user that ssh could read as an option', () => {
    expect(() => controlMasterExitCommand({controlPath: '/tmp/x/cm', user: 'root', host: '-oProxyCommand=x'})).toThrow()
    expect(() => controlMasterExitCommand({controlPath: '/tmp/x/cm', user: '-x', host: 'h.example.test'})).toThrow()
  })
})

describe('closeControlMaster', () => {
  it('sends -O exit through the socket, and never throws when there is no master to close', async () => {
    const ran: string[][] = []
    const controlPath = '/tmp/dir/cm-%r@%h:%p'
    await closeControlMaster({
      controlPath,
      user: 'root',
      host: 'h.example.test',
      run: async argv => {
        ran.push(argv)
      },
    })
    expect(ran).toEqual([controlMasterExitCommand({controlPath, user: 'root', host: 'h.example.test'})])
    await closeControlMaster({
      controlPath,
      user: 'root',
      host: 'h.example.test',
      run: async () => {
        throw new Error('no master')
      },
    })
  })

  it('does nothing without a control path', async () => {
    const ran: string[][] = []
    await closeControlMaster({
      controlPath: undefined,
      user: 'root',
      host: 'h.example.test',
      run: async argv => {
        ran.push(argv)
      },
    })
    expect(ran).toEqual([])
  })
})

describe('trackSshUse', () => {
  const record = () => {
    const seen: string[][] = []
    const spawn = (command: string[], options?: {env: string}) => {
      seen.push(command)
      return {command, options}
    }
    return {seen, spawn}
  }

  it('passes every command and its options through and returns what the spawn returned', () => {
    const {seen, spawn} = record()
    const tracker = trackSshUse(spawn)
    expect(tracker.spawn(['bun', 'build'], {env: 'x'})).toEqual({command: ['bun', 'build'], options: {env: 'x'}})
    expect(seen).toEqual([['bun', 'build']])
  })

  it('says whether an ssh or scp was started, and only then', () => {
    const {spawn} = record()
    const tracker = trackSshUse(spawn)
    expect(tracker.used()).toBe(false)
    tracker.spawn(['bun', 'build'])
    tracker.spawn(['docker', 'buildx', 'imagetools', 'inspect', 'ssh'])
    expect(tracker.used()).toBe(false)
    tracker.spawn(['scp', 'a', 'b'])
    expect(tracker.used()).toBe(true)
  })

  it('counts ssh as used even when the spawn throws, since the connection may have been opened', () => {
    const tracker = trackSshUse((_command: string[]): never => {
      throw new Error('spawn failed')
    })
    expect(() => tracker.spawn(['ssh', 'h'])).toThrow('spawn failed')
    expect(tracker.used()).toBe(true)
  })
})
