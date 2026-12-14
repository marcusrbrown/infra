import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import type {goke} from 'goke'
import type {ActionCtx} from '../lib/action-ctx'
import type {OperatorInputsDeps} from '../lib/vault/operator-inputs'

import {existsSync} from 'node:fs'
import {join} from 'node:path'

import {EMPTY_ENV_FILE_FLAG, getBunExecutable} from '../lib/local-deploy'
import {findRepoRoot} from '../lib/repo-root'
import {loadInputManifest} from '../lib/vault/input-manifest'
import {kitNames, readOfflineKit, splitKitOptions, type KitDeps, type KitName} from '../lib/vault/offline-kit'
import {resolveOperatorInputs} from '../lib/vault/operator-inputs'
import {selectorEnv, takeRestoreSelectors} from '../lib/vault/restore-selectors'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * `infra run provision:<app>`: runs the app's provision script with exactly the inputs the manifest declares for it.
 *
 * It opens the operator session once (one Touch ID), reads the declared records, and starts the script with
 * `bun --env-file=/dev/null` and an explicit environment: the declared names that hold a value, plus the process basics the
 * script needs to run at all. `process.env` is never spread into the child and no `.env` is read, so a name that is not
 * declared cannot reach it, whatever sits in the working directory or the shell. A required name the store lacks stops the
 * run before the script starts, naming the input and never a value; a sealed, unreachable or refusing store stops it with
 * the next operator step.
 *
 * The vault's own provisioning never resolves from the store (the store may be the thing being rebuilt). It takes its
 * inputs from the offline kit instead: `--kit-file <path>` (a 0600 file you own) or `--kit-prompt` (each value at a hidden
 * prompt), one or the other, and it falls back to nothing. What it restores or rehearses is named by `--restore-uuid`,
 * `--data-volume`, `--droplet-name` and `--firewall-name` (`lib/vault/restore-selectors.ts`), never by the shell.
 *
 * CLI-only: it reads secrets and starts a script that changes live infrastructure.
 */

interface ProvisionSpec {
  /** The script, relative to the repository root. The root `provision:<app>` script ran the same file. */
  script: string
  /** The script reaches a droplet over ssh, so it needs the operator's agent. */
  ssh: boolean
  /** The script runs `doctl`, which finds its own authentication under HOME or XDG_CONFIG_HOME. */
  doctl: boolean
}

export const PROVISION_SCRIPTS = {
  'provision:agent': {script: 'apps/agent/server/provision.ts', ssh: false, doctl: false},
  'provision:broker': {script: 'apps/broker/server/provision-droplet.ts', ssh: true, doctl: true},
  'provision:cliproxy': {script: 'apps/cliproxy/server/provision-droplet.ts', ssh: true, doctl: true},
  'provision:dashboard': {script: 'apps/dashboard/server/provision-droplet.ts', ssh: true, doctl: true},
  'provision:gateway': {script: 'apps/gateway/server/provision-droplet.ts', ssh: true, doctl: true},
  'provision:traces': {script: 'apps/traces/server/provision.ts', ssh: true, doctl: true},
  'provision:umami': {script: 'apps/umami/server/provision-droplet.ts', ssh: true, doctl: true},
  'provision:vault': {script: 'apps/vault/server/provision.ts', ssh: true, doctl: true},
  'provision:vpn': {script: 'apps/vpn/server/provision.ts', ssh: true, doctl: false},
} as const satisfies Record<string, ProvisionSpec>

export type ProvisionCommand = keyof typeof PROVISION_SCRIPTS

const VAULT_PROVISION: ProvisionCommand = 'provision:vault'

export interface SpawnedProvision {
  exited: Promise<number>
}

export interface RunDeps extends OperatorInputsDeps, KitDeps {
  repoRoot?: (() => string) | undefined
  exists?: ((path: string) => boolean) | undefined
  spawn?: ((argv: string[], options: {cwd: string; env: Record<string, string>}) => SpawnedProvision) | undefined
  log?: ((line: string) => void) | undefined
  bun?: string | undefined
}

export interface RunRequest {
  command: string
  /** What follows `--`: the script's own arguments, and for the vault the kit options. */
  args: readonly string[]
}

export type RunResult = {ok: true; exitCode: number} | {ok: false; message: string}

const fail = (message: string): RunResult => ({ok: false, message})

export function isProvisionCommand(command: string): command is ProvisionCommand {
  return command in PROVISION_SCRIPTS
}

/** The names the vault's offline kit may carry for its provisioning: the manifest's four, and the two the script adds. */
export function vaultKitNames(manifest: InputManifest): KitName[] {
  return kitNames(manifest, VAULT_PROVISION, [
    {name: 'DIGITALOCEAN_ACCESS_TOKEN', required: true},
    {name: 'VAULT_HOST', required: false},
  ])
}

/** The process basics a provision script needs to run at all. They are not inputs and carry no secret. */
function baseEnv(spec: ProvisionSpec, parent: Record<string, string | undefined>): Record<string, string> {
  const names = ['PATH', 'HOME', ...(spec.doctl ? ['XDG_CONFIG_HOME'] : []), ...(spec.ssh ? ['SSH_AUTH_SOCK'] : [])]
  const env: Record<string, string> = {}
  for (const name of names) {
    const value = parent[name]
    if (value !== undefined && value !== '') env[name] = value
  }
  env.PATH ??= '/usr/bin:/bin'
  env.HOME ??= '/tmp'
  return env
}

export async function runProvision(request: RunRequest, deps: RunDeps = {}): Promise<RunResult> {
  const {command} = request
  if (!isProvisionCommand(command)) {
    return fail(
      `\`infra run\` takes ${Object.keys(PROVISION_SCRIPTS).join(', ')}; got ${JSON.stringify(command)}. Nothing was run.`,
    )
  }
  const spec: ProvisionSpec = PROVISION_SCRIPTS[command]
  const manifest = deps.manifest ?? loadInputManifest()
  const parent = deps.env ?? process.env
  // stdout belongs to the script (`provision:agent -- … > handoff.json` must stay one JSON document), so every
  // notice this command prints itself goes to stderr.
  const log = deps.log ?? ((line: string) => console.error(line))

  let root: string
  try {
    root = (deps.repoRoot ?? findRepoRoot)()
  } catch {
    return fail('`infra run` starts a script from a marcusrbrown/infra checkout, and this is not one. Nothing was run.')
  }
  const script = join(root, spec.script)
  if (!(deps.exists ?? existsSync)(script)) return fail(`The provision script ${script} is not there. Nothing was run.`)

  let scriptArgs = [...request.args]
  let values: Record<string, string>
  let origin: string
  if (command === VAULT_PROVISION) {
    const kit = splitKitOptions(request.args)
    if ('error' in kit) return fail(`${kit.error} Nothing was run.`)
    // What to restore or rehearse is named by flags, checked as one set before anything is read or spawned. The parent
    // environment is never read for these names.
    const taken = takeRestoreSelectors(kit.rest)
    if (!taken.ok) return fail(taken.message)
    scriptArgs = taken.rest
    const read = await readOfflineKit(vaultKitNames(manifest), kit, {...deps, env: parent})
    if (!read.ok) return fail(read.message)
    values = {...read.values, ...selectorEnv(taken.selectors)}
    origin = `the offline kit (${kit.file === undefined ? 'hidden prompts' : 'a 0600 file'})`
  } else {
    const inputs = await resolveOperatorInputs({inputs: command, command: `run ${command}`}, {...deps, manifest})
    if (!inputs.ok) return fail(inputs.message)
    if (inputs.source !== 'store') {
      return fail(
        `\`infra run ${command}\` is an operator command and does not run in GitHub Actions. Nothing was run.`,
      )
    }
    values = inputs.values
    origin = 'the store'
    if (inputs.missingOptional.length > 0) {
      log(`Not in the store (optional, so the script uses its default): ${inputs.missingOptional.join(', ')}`)
    }
  }

  const env = {...baseEnv(spec, parent), ...values}
  log(
    `${command}: ${Object.keys(values).length} input(s) from ${origin}, by name: ${Object.keys(values).toSorted().join(', ')}`,
  )

  const argv = [deps.bun ?? getBunExecutable(), EMPTY_ENV_FILE_FLAG, script, ...scriptArgs]
  const spawn =
    deps.spawn ??
    ((argvToRun: string[], options: {cwd: string; env: Record<string, string>}) =>
      Bun.spawn(argvToRun, {
        cwd: options.cwd,
        env: options.env,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      }))
  const exitCode = await spawn(argv, {cwd: root, env}).exited
  return {ok: true, exitCode}
}

export async function runAction(
  command: string,
  args: readonly string[],
  ctx: ActionCtx,
  deps: RunDeps = {},
): Promise<void> {
  const result = await runProvision({command, args}, deps)
  if (!result.ok) {
    ctx.console.error(result.message)
    ctx.process.exit(1)
    return
  }
  if (result.exitCode !== 0) {
    ctx.console.error(`${command} exited with code ${result.exitCode}.`)
    ctx.process.exit(result.exitCode)
  }
}

export function registerRun(cli: ReturnType<typeof goke>): void {
  cli
    .command(
      'run <command>',
      "Run an app's provision script with exactly the inputs the manifest declares for it. Opens the operator session once (one Touch ID), reads the declared records and starts the script under `bun --env-file=/dev/null` with those names and the process basics only: no `.env`, no `process.env` spread. A missing required input stops the run before the script starts and is named, never its value. The vault's provisioning never takes the store: pass `--kit-file <path>` (a 0600 file) or `--kit-prompt` after `--`, and name a restore or rehearsal with `--restore-uuid`, `--data-volume`, `--droplet-name` and `--firewall-name`. Arguments after `--` go to the script. The command's own notices go to stderr, so the script's stdout can be redirected to a file.",
    )
    .example('infra run provision:umami')
    .example('infra run provision:agent -- --profile single-workflow --repo OWNER/REPO > handoff.json')
    .example('infra run provision:vault -- --kit-file ~/offline-kit/vault.env')
    .example('infra run provision:vault -- --kit-file ~/offline-kit/vault.env --restore-uuid <filesystem UUID>')
    .action((command, options, ctx) => runAction(command, options['--'] ?? [], ctx))
}
