/**
 * Closing the shared ssh master at the end of a deploy.
 *
 * Every deploy keeps one master connection (ControlPersist) so its ssh and scp calls share a login, and then removes the
 * directory that holds the socket. Removing the socket does not stop the master: it stays up, authenticated, until its
 * idle time runs out (15 minutes in a certificate run). `ssh -O exit` on the same ControlPath ends it, and opens no
 * connection of its own.
 */

const SAFE_TARGET = /^[A-Z\d][\w.-]*$/i

/** `ssh -O exit` through `controlPath`, as the user and host the deploy connected to (the path's `%r`, `%h` and `%p` need them). */
export function controlMasterExitCommand(options: {
  controlPath: string
  user: string
  host: string
  /** The identity options the deploy's other commands carry (`sshIdentityArgs`): none for a static run on the agent. */
  identityArgs?: readonly string[]
}): string[] {
  if (!SAFE_TARGET.test(options.user) || !SAFE_TARGET.test(options.host)) {
    throw new Error('Invalid ssh target for closing the control master')
  }
  return [
    'ssh',
    // The same identity and config policy as every other command of the deploy; the socket on the command line wins
    // over any ControlPath a config names.
    ...(options.identityArgs ?? []),
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `ControlPath=${options.controlPath}`,
    '-O',
    'exit',
    `${options.user}@${options.host}`,
  ]
}

/**
 * Ends the master. `run` starts the command with the app's own spawn and waits for it. It is sent even when no step got as
 * far as connecting: with no master behind the socket ssh fails at once, on this machine, and opens no connection. Its
 * failure is ignored: the master also exits on its own after its idle time.
 */
export async function closeControlMaster(options: {
  controlPath: string | undefined
  user: string
  host: string
  identityArgs?: readonly string[]
  run: (argv: string[]) => Promise<unknown>
}): Promise<void> {
  if (options.controlPath === undefined) return
  try {
    await options.run(
      controlMasterExitCommand({
        controlPath: options.controlPath,
        user: options.user,
        host: options.host,
        ...(options.identityArgs === undefined ? {} : {identityArgs: options.identityArgs}),
      }),
    )
  } catch {
    // Nothing to close, or it is already gone.
  }
}

/**
 * Wraps a deploy's spawn so the deploy can tell whether it ever started an ssh or scp. A deploy that stopped before its
 * first connection has no master to end, and must not start an ssh just to say so.
 */
export function trackSshUse<F extends (command: string[], ...rest: never[]) => unknown>(
  spawn: F,
): {spawn: F; used: () => boolean} {
  let used = false
  const tracked = (command: string[], ...rest: never[]): unknown => {
    if (command[0] === 'ssh' || command[0] === 'scp') used = true
    return spawn(command, ...rest)
  }
  return {spawn: tracked as F, used: () => used}
}
