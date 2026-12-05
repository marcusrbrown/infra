// Test harness: the registered `vault configure` command, run the way `src/cli.ts` runs every command (goke, parse, run
// the matched command, exit on a thrown error), with the one thing a test cannot let it do replaced: the child process.
// The child "exits" with the code in CONFIGURE_STUB_EXIT, and nothing is spawned, prompted or sent anywhere.
import {goke} from 'goke'

import {registerVaultConfigure} from '../configure'

declare const process: {
  argv: string[]
  env: Record<string, string | undefined>
  exit: (code?: number) => never
}

const exitCode = Number(process.env.CONFIGURE_STUB_EXIT ?? '0')

const cli = goke('infra')
registerVaultConfigure(cli, () => ({
  env: {PATH: '/usr/bin', HOME: '/home/op', VAULT_HOST: 'vault.example.test', VAULT_OIDC_CLIENT_SECRET: 'x'.repeat(40)},
  repoRoot: () => '/work/infra',
  exists: () => true,
  isTty: true,
  prompt: async () => 'root-token-placeholder-0000000000',
  spawn: () => ({exited: Promise.resolve(exitCode)}),
  log: line => console.log(line),
}))
cli.help()

try {
  cli.parse(process.argv, {run: false})
  await cli.runMatchedCommand()
} catch (error) {
  if (error instanceof Error) console.error(error.message)
  process.exit(1)
}
