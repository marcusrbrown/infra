import type {goke} from 'goke'

import {z} from 'zod'

import {CERT_HOSTS, certHostEnabled} from '../../lib/cert-hosts'
import {buildKnownHostsArgs} from '../../lib/known-hosts'
import {openSshAccess, type SshAccessDeps} from '../../lib/ssh-identity'
import {validateCliproxyHost} from './host'

const DEFAULT_HOST = 'cliproxy.fro.bot'
const DEFAULT_REMOTE_USER = 'root'

const PROVIDER_FLAGS = {
  claude: '--claude-login',
  codex: '--codex-device-login',
} as const satisfies Record<string, string>

const SUPPORTED_PROVIDERS_DISPLAY = Object.keys(PROVIDER_FLAGS).join(', ')

export type SpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdin: 'inherit'; stdout: 'inherit'; stderr: 'inherit'},
) => {exited: Promise<number>}

export interface LoginOptions {
  host?: string
}

export function resolveHost(input?: string): string {
  const host = input ?? process.env.CLIPROXY_DOMAIN ?? DEFAULT_HOST

  if (!host) {
    throw new Error('CLIPROXY_DOMAIN is required. Pass --host or set CLIPROXY_DOMAIN.')
  }

  return host
}

export function requireSshAuthSock(): string {
  const sshAuthSock = process.env.SSH_AUTH_SOCK
  if (!sshAuthSock) {
    throw new Error('SSH_AUTH_SOCK is required. Start ssh-agent and load your SSH key before running cliproxy login.')
  }

  return sshAuthSock
}

export async function cliproxyLoginAction(
  provider: string,
  options: LoginOptions,
  spawnFn: SpawnFn = Bun.spawn,
  access?: SshAccessDeps,
): Promise<void> {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_FLAGS, provider)) {
    throw new Error(`Unsupported provider "${provider}". Supported: ${SUPPORTED_PROVIDERS_DISPLAY}.`)
  }
  const providerFlag = PROVIDER_FLAGS[provider as keyof typeof PROVIDER_FLAGS]

  if (!process.stdin.isTTY) {
    throw new Error('cliproxy login requires an interactive terminal. Run from a shell with TTY attached.')
  }

  const host = validateCliproxyHost(resolveHost(options.host))
  // A certificate connection verifies the host against the repo pins whatever `--host` says. They come first: with none,
  // nothing is signed and no key is made.
  const knownHostsArgs = certHostEnabled('cliproxy', access?.flags ?? CERT_HOSTS) ? buildKnownHostsArgs() : []
  // The operator tier: with the host's certificate flag on, this is where Touch ID is asked, and no agent is needed.
  const opened = await openSshAccess(
    {app: 'cliproxy', tier: 'operator', command: 'cliproxy login', target: provider},
    access,
  )
  if (!opened.ok) throw new Error(opened.message)
  const ssh = opened.access
  const certificate = ssh.mode === 'certificate'
  try {
    await runLogin(provider, providerFlag, host, spawnFn, ssh, certificate, knownHostsArgs)
  } finally {
    ssh.cleanup()
  }
}

async function runLogin(
  provider: string,
  providerFlag: string,
  host: string,
  spawnFn: SpawnFn,
  ssh: {args: string[]; user: string; env: Record<string, string>},
  certificate: boolean,
  knownHostsArgs: string[],
): Promise<void> {
  const sshAuthSock = certificate ? undefined : requireSshAuthSock()
  const path = process.env.PATH
  const home = process.env.HOME

  if (!path) {
    throw new Error('PATH is required to invoke ssh')
  }

  if (!home) {
    throw new Error('HOME is required to invoke ssh')
  }

  if (provider === 'codex') {
    console.log()
    console.log('  Verify the URL')
    console.log('  ─────────────')
    console.log("  Codex login uses OpenAI's device-code flow. The droplet will print a code")
    console.log('  and a URL. Before entering the code, verify the URL points to openai.com —')
    console.log('  only complete the flow on the official OpenAI domain.')
    console.log()
  }

  const remoteCommand = `cd /opt/cliproxy && docker compose exec cli-proxy-api /CLIProxyAPI/CLIProxyAPI --no-browser ${providerFlag}`

  const child = spawnFn(
    [
      'ssh',
      '-tt',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      ...(certificate ? ['-o', 'StrictHostKeyChecking=yes', ...knownHostsArgs, ...ssh.args] : []),
      `${certificate ? ssh.user : DEFAULT_REMOTE_USER}@${host}`,
      remoteCommand,
    ],
    {
      env: certificate ? ssh.env : {PATH: path, HOME: home, SSH_AUTH_SOCK: sshAuthSock ?? ''},
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )

  const exitCode = await child.exited
  if (exitCode !== 0) {
    if (provider === 'codex') {
      throw new Error(
        `Remote login command failed with exit code ${exitCode}. ` +
          `The most likely cause is that the droplet's CLIProxyAPI binary predates --codex-device-login support (requires v6.10.9+). ` +
          `See docs/runbooks/cliproxy-provider-version-skew.md for diagnosis and remediation steps.`,
      )
    }

    throw new Error(`Remote login command failed with exit code ${exitCode}`)
  }

  console.log('If an OAuth URL was printed above, open it in your browser to complete login.')
}

export function registerCliproxyLogin(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'cliproxy login <provider>',
      `Run provider login on the remote CLIProxyAPI host. Supported providers: ${SUPPORTED_PROVIDERS_DISPLAY}.`,
    )
    .option(
      '--host [host]',
      z
        .string()
        .describe('CLIProxyAPI droplet host for SSH execution. Falls back to CLIPROXY_DOMAIN or cliproxy.fro.bot.'),
    )
    .example('# Start Claude login flow on remote CLIProxyAPI instance')
    .example('infra cliproxy login claude')
    .example('# Start ChatGPT Pro login flow via device-code')
    .example('infra cliproxy login codex')
    .action((provider, options) => cliproxyLoginAction(provider, options))
}
