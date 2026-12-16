import type {goke} from 'goke'
import type {CertApp, CertHostFlags} from '../lib/cert-hosts'

import {CERT_APPS, CERT_HOSTS, certHostEnabled, HOST_ENV_VAR, VAULT_DEFAULT_HOST} from '../lib/cert-hosts'
import {buildKnownHostsArgs} from '../lib/known-hosts'
import {redactHost} from '../lib/redact'
import {openSshAccess, type SshAccessDeps} from '../lib/ssh-identity'
import {dailyInput} from '../lib/vault/daily-input'

declare const process: {
  env: Record<string, string | undefined>
  exitCode?: number
  stdin: {isTTY?: boolean | undefined}
}

/**
 * `infra ssh <app> -- <command...>`: one raw command on an app host, over a short-lived operator certificate.
 *
 * It exists so a runbook step that needs a command on the host (one the CLI has no subcommand for) has a supported path:
 * the host's `authorized_keys` holds the CI deploy key only, and the operator's way in is the certificate the store signs.
 * One Touch ID covers the host lookup and the certificate (the session is kept for the process). The host comes from the
 * store (`config/hosts`, or `vpn/address` for the VPN box), never from the shell. There is no fallback: a host whose
 * certificate flag is off, a refused session and a sealed store all stop the command before anything is sent, and the
 * key and certificate are removed when the command ends, however it ends.
 *
 * CLI-only: it runs arbitrary commands as root, so it is not an MCP tool.
 */

const SSH_APPS = CERT_APPS satisfies readonly CertApp[]

export type SshSpawnFn = (
  cmd: string[],
  opts: {env: Record<string, string>; stdin: 'inherit'; stdout: 'inherit'; stderr: 'inherit' | 'pipe'},
) => {exited: Promise<number>; stderr?: ReadableStream<Uint8Array> | undefined}

function defaultSpawn(cmd: string[], opts: Parameters<SshSpawnFn>[1]): ReturnType<SshSpawnFn> {
  return Bun.spawn(cmd, opts)
}

export interface SshCommandDeps {
  /** The environment, the store client, the host flags and the key generator. Default: the real ones. */
  access?: SshAccessDeps | undefined
  spawn?: SshSpawnFn | undefined
  /** Whether stdin is a terminal. Default: `process.stdin.isTTY`. */
  isTty?: boolean | undefined
  printErr?: ((message: string) => void) | undefined
}

const VALID_HOST_RE = /^[a-z\d][a-z\d.-]*$/i

function isSshApp(value: string): value is CertApp {
  return (SSH_APPS as readonly string[]).includes(value)
}

/** The host for `app`: the store, through the operator session. The vault's own name is public and has a default. */
async function resolveHost(app: CertApp, access: SshAccessDeps | undefined): Promise<string | undefined> {
  if (app === 'vault') return VAULT_DEFAULT_HOST
  const name = HOST_ENV_VAR[app]
  return dailyInput(
    {name, inputs: `deploy:${app}`, command: `ssh ${app}`},
    {...access?.client, ...(access?.env === undefined ? {} : {env: access.env})},
  )
}

/**
 * Runs `remote` on the host of `app`. Returns the exit code: the remote command's own, 255 for a connection that failed
 * (ssh's), and 1 for a refusal before anything was sent.
 */
export async function runSsh(app: string, remote: readonly string[], deps: SshCommandDeps = {}): Promise<number> {
  const err = deps.printErr ?? ((message: string) => console.error(message))
  const env = deps.access?.env ?? process.env
  const flags: CertHostFlags = deps.access?.flags ?? CERT_HOSTS

  if (!isSshApp(app)) {
    err(`Unknown app ${JSON.stringify(app)}. \`infra ssh\` takes one of: ${SSH_APPS.join(', ')}. Nothing was sent.`)
    return 1
  }
  // An empty command (none, or only blanks once joined) would open a login shell, which is not what a pipeline or a runbook
  // step means. Checked before the store is read.
  if (remote.join(' ').trim() === '') {
    err(`Give the command to run after the app: \`infra ssh ${app} -- <command...>\`. Nothing was sent.`)
    return 1
  }
  if (env.GITHUB_ACTIONS === 'true') {
    err('`infra ssh` is an operator command and does not run in GitHub Actions. Nothing was sent.')
    return 1
  }
  // No static-key fallback: with the flag off, `openSshAccess` would hand back the agent, which is not a way in this
  // command offers.
  if (!certHostEnabled(app, flags)) {
    err(
      `The ${app} host's certificate flag is off, and \`infra ssh\` connects with a certificate only. Nothing was sent.`,
    )
    return 1
  }

  // The host pins first: with none, nothing is read, signed or generated.
  const knownHostsArgs = buildKnownHostsArgs()

  let host: string | undefined
  try {
    host = await resolveHost(app, deps.access)
  } catch (error) {
    err(error instanceof Error ? error.message : String(error))
    return 1
  }
  if (host === undefined || host === '') {
    err(
      app === 'vpn'
        ? 'The VPN address is not in the store (vpn/address). Store it with `infra vault inputs set VPN_HOST`. Nothing was sent.'
        : `The ${HOST_ENV_VAR[app]} host is not in the store (config/hosts). Check \`infra vault inputs status\`. Nothing was sent.`,
    )
    return 1
  }
  // A host that starts with `-` would be an ssh option (`-oProxyCommand=...`).
  if (!VALID_HOST_RE.test(host)) {
    err(`The ${app} host from the store is not a valid hostname or address. Nothing was sent.`)
    return 1
  }

  const opened = await openSshAccess({app, tier: 'operator', command: `ssh ${app}`, target: app}, deps.access)
  if (!opened.ok) {
    err(opened.message)
    return 1
  }
  const ssh = opened.access
  try {
    if (ssh.mode !== 'certificate') {
      err('`infra ssh` connects with a certificate only, and none was issued. Nothing was sent.')
      return 1
    }
    if (ssh.warning !== undefined) err(ssh.warning)

    const tty = deps.isTty ?? process.stdin.isTTY === true
    const argv = [
      'ssh',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      ...knownHostsArgs,
      // A certificate connection trusts the repo pin alone: the system known_hosts files do not count.
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      // A terminal only when there is one: a piped or heredoc stdin must reach the remote command as bytes.
      ...(tty ? ['-t'] : []),
      ...ssh.args,
      // OpenSSH keeps parsing options after the destination, so a remote command that starts with `-` would be read as a
      // local option (`-oProxyCommand=...`). `--` ends them, after every option of ours.
      '--',
      `${ssh.user}@${host}`,
      // ssh joins these with spaces and the remote shell parses the result: quote a command with pipes, redirects or
      // quotes as one argument.
      ...remote,
    ]
    // The VPN address is a secret of its own: ssh's stderr can quote it (a refused connection), so it is read whole and
    // written after the address is replaced.
    const redact = app === 'vpn'
    const child = (deps.spawn ?? defaultSpawn)(argv, {
      env: ssh.env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: redact ? 'pipe' : 'inherit',
    })
    let diagnostic = ''
    const [, code] = await Promise.all([
      redact && child.stderr !== undefined
        ? new Response(child.stderr).text().then(
            text => {
              diagnostic = text
            },
            () => undefined,
          )
        : undefined,
      child.exited,
    ])
    const safe = redactHost(diagnostic, host)
    if (safe !== '') err(safe)
    return code
  } finally {
    ssh.cleanup()
  }
}

export function registerSsh(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'ssh <app> [...command]',
      "Run one command on an app host over an operator certificate. One Touch ID signs a short-lived key; the host comes from the store (config/hosts, or vpn/address for the VPN box); the pinned known_hosts file is the only host-key source; there is no static-key fallback, and the key and certificate are removed when the command ends. Put the command after `--`. stdin, stdout and stderr stream through (a terminal is allocated only when stdin is one), and the exit code is the remote command's. ssh joins the arguments with spaces and the remote shell parses them: quote a command with pipes, redirects or quotes as one argument. Needs an unsealed store and `infra login`; when the store is down, use the DigitalOcean Recovery Console. CLI-only: not an MCP tool.",
    )
    .example('infra ssh traces -- systemctl is-active docker containerd')
    .example("infra ssh traces -- 'docker compose --project-directory /mnt/traces/app ps'")
    .example("infra ssh gateway -- 'cd /opt/gateway/deploy && docker compose ps'")
    .action(async (app, command, options) => {
      const code = await runSsh(app, [...(command ?? []), ...(options['--'] ?? [])])
      if (code !== 0) process.exitCode = code
    })
}
