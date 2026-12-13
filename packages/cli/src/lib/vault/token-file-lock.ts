import {closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync} from 'node:fs'
import {dirname} from 'node:path'

declare const process: {pid: number; kill: (pid: number, signal: number) => void}

/**
 * A lock file beside a token file, so two `infra auth status-token` commands cannot change the same file together.
 *
 * Without it two `issue --replace` runs both read the same old accessor, each issues a token, one file is written, and the
 * other's token stays live with no file to name it. The lock is `<token file>.lock`, made with `O_EXCL` (`wx`) so exactly
 * one process creates it, and it holds the owner's pid.
 *
 * - A busy lock refuses at once, before any prompt or request, and says so.
 * - The owner removes its lock when the work ends, however it ends. A run that is killed leaves one behind.
 * - A leftover lock is NOT removed for the operator: two racers could both decide it is stale and both delete the other's
 *   new lock. The message names the path and the owner's pid, says whether that process is still running, and tells the
 *   operator the one command that clears it.
 */

export interface LockFs {
  openSync: typeof openSync
  writeSync: typeof writeSync
  closeSync: typeof closeSync
}

export interface LockDeps {
  /** Whether a process exists. Default: signal 0. A process owned by another user still exists. */
  isAlive?: ((pid: number) => boolean) | undefined
  /** Runs once before the first lock is taken. Tests use it to stand in for another command finishing in that window. */
  beforeAcquire?: (() => void) | undefined
  /** The file calls the lock makes, injectable so a failed write or close can be tested. */
  fs?: LockFs | undefined
}

export type Locked<T> = {ok: true; value: T} | {ok: false; message: string}

export const lockPathFor = (tokenFile: string): string => `${tokenFile}.lock`

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as {code?: string}).code === 'EPERM'
  }
}

function busyMessage(tokenFile: string, lock: string, deps: LockDeps): string {
  let owner: number | undefined
  try {
    const parsed = Number.parseInt(readFileSync(lock, 'utf8').trim(), 10)
    owner = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
  } catch {
    owner = undefined
  }
  if (owner !== undefined && (deps.isAlive ?? defaultIsAlive)(owner)) {
    return `Another \`infra auth status-token\` command (pid ${owner}) is running on ${tokenFile}: its lock ${lock} is held. Wait for it to finish, then run this again. Nothing was changed.`
  }
  const who = owner === undefined ? 'The process that made it' : `The process that made it (pid ${owner})`
  return `${tokenFile} has a lock left behind: ${lock}. ${who} is not running, so the lock is from a run that was killed. Check that no \`infra auth status-token\` command is running, then remove it with \`rm ${lock}\` and run this again. Nothing was changed.`
}

/** Takes the lock for each file in a fixed order (sorted), runs the work, and releases them all. */
export async function withTokenFileLocks<T>(
  tokenFiles: readonly string[],
  run: () => Promise<T>,
  deps: LockDeps = {},
): Promise<Locked<T>> {
  const io = deps.fs ?? {openSync, writeSync, closeSync}
  const held: string[] = []
  const release = (): void => {
    for (const lock of held.toReversed()) rmSync(lock, {force: true})
  }
  deps.beforeAcquire?.()
  for (const tokenFile of [...new Set(tokenFiles)].toSorted()) {
    const lock = lockPathFor(tokenFile)
    try {
      mkdirSync(dirname(tokenFile), {recursive: true, mode: 0o700})
      const fd = io.openSync(lock, 'wx', 0o600)
      // Owned from the moment `open` succeeds: a failed write or close must not leave a lock nobody holds.
      held.push(lock)
      try {
        io.writeSync(fd, `${process.pid}\n`)
      } finally {
        io.closeSync(fd)
      }
    } catch (error) {
      release()
      const code = (error as {code?: string}).code
      if (code === 'EEXIST') return {ok: false, message: busyMessage(tokenFile, lock, deps)}
      return {
        ok: false,
        message: `Could not take the lock ${lock} (${code ?? 'unknown error'}). Check that ${dirname(tokenFile)} can be written. Nothing was changed.`,
      }
    }
  }
  try {
    return {ok: true, value: await run()}
  } finally {
    release()
  }
}
