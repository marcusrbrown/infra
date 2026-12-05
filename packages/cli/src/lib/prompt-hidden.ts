import * as clack from '@clack/prompts'

declare const process: {
  stdin: {isTTY?: boolean}
}

/**
 * A hidden prompt on the terminal, for a secret that must not echo or reach argv. With no terminal it answers
 * `undefined` and asks nothing. A cancel (Ctrl-C) is `undefined` too, never an exit: the caller closes what it holds
 * (an ssh session, say) before it stops.
 */
export async function promptHidden(message: string): Promise<string | undefined> {
  if (process.stdin.isTTY !== true) return undefined
  const value = await clack.password({message, mask: ''})
  return clack.isCancel(value) ? undefined : value
}
