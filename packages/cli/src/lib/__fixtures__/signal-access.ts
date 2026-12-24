import {openSshAccess} from '../ssh-identity'
import {certFixture} from './cert-access'

/**
 * Subprocess for `ssh-access.test.ts`: opens certificate access against the fake store and a fake key generator, prints
 * the key directory, then sends itself the signal named by `argv[2]` (`SIGHUP`, `SIGINT` or `SIGTERM`), or with `wait`
 * sends none and waits for the parent to close its terminal. The parent checks that the directory is gone and how the
 * process ended. Nothing here touches a real store, ssh or ssh-keygen.
 */
const signal = process.argv[2] === 'wait' ? undefined : (process.argv[2] as 'SIGHUP' | 'SIGINT' | 'SIGTERM')
const fixture = certFixture('gateway')
const outcome = await openSshAccess({app: 'gateway', tier: 'status', command: 'gateway status'}, fixture.access)
if (!outcome.ok || outcome.access.directory === undefined) {
  process.stderr.write('no certificate access\n')
  process.exit(2)
}
process.stdout.write(`${outcome.access.directory}\n`)
if (signal !== undefined) process.kill(process.pid, signal)
// Never reached when the signal ends the process; the parent's own timeout catches a hang.
await new Promise(resolve => setTimeout(resolve, 30_000))
