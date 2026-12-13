import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'
import type {ClientDeps} from './client'

import {sharedSessionStore} from '../auth/session-store'
import {openSession} from './client'
import {loadInputManifest} from './input-manifest'
import {resolveCommandInputs} from './resolve-inputs'
import {storeReady} from './store-ready'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * What an operator command gets its inputs from, in one place.
 *
 * Locally a command opens the operator session once (one Touch ID, kept for the process by the shared session store, so a
 * certificate signed later in the same command asks for no second one), reads the records its manifest command declares,
 * and works from exactly those names. It never reads `process.env` for an input and never a `.env`: a name the store does
 * not hold stays missing and is reported by name. A store that is sealed, unreachable or refusing stops the command before
 * the prompt or before any read, with the next operator step.
 *
 * Under GitHub Actions nothing changes in this plan: the environment Actions injected is the source, untouched, and no
 * store request or helper call is made.
 */

export interface OperatorInputsRequest {
  /** The manifest's name for the command: `deploy:umami`, `provision:umami`, `daily:cliproxy`. */
  inputs: string
  /** The infra command, without `infra`. It names the Touch ID prompt: `umami deploy`. */
  command: string
  /** What it acts on. Never a secret. */
  target?: string | undefined
  /**
   * Only these declared names. A daily command that needs one secret (the management key) reads that name's record and
   * stops only on that name, not on every other input the manifest lists under the command.
   */
  only?: readonly string[] | undefined
}

export interface OperatorInputsDeps extends ClientDeps {
  manifest?: InputManifest | undefined
}

export type OperatorInputs =
  | {
      ok: true
      source: 'store'
      /** The declared names the store holds, and their values. Never log this object. */
      values: Record<string, string>
      /** Declared optional names the store has no value for. Required ones stop the command, so none appear here. */
      missingOptional: string[]
      /** Declared names the store never holds (a workflow or the offline kit): the caller supplies them itself. */
      notFromStore: string[]
    }
  | {ok: true; source: 'actions'; env: Record<string, string | undefined>}
  | {ok: false; message: string}

/** The command that fills a missing input, by its recovery source. */
export function recoveryStep(recovery: string, name: string): string {
  if (recovery === 'env-import') return ` — \`infra vault inputs import\`, or \`infra vault inputs set ${name}\``
  if (recovery === 'configure') return ' — `vault configure`'
  if (recovery === 'host-file' || recovery === 'github-variable') {
    return ` — \`infra vault inputs recover\` (from its host or GitHub), or \`infra vault inputs set ${name}\``
  }
  return ` — \`infra vault inputs set ${name}\``
}

function narrow(manifest: InputManifest, only: readonly string[] | undefined): InputManifest {
  if (only === undefined) return manifest
  const kept = new Set(only)
  const unknown = only.filter(name => !(name in manifest.inputs))
  if (unknown.length > 0) throw new Error(`The manifest has no input named ${unknown.join(', ')}.`)
  return {...manifest, inputs: Object.fromEntries(Object.entries(manifest.inputs).filter(([name]) => kept.has(name)))}
}

export async function resolveOperatorInputs(
  request: OperatorInputsRequest,
  deps: OperatorInputsDeps = {},
): Promise<OperatorInputs> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true') return {ok: true, source: 'actions', env}

  const whole = deps.manifest ?? loadInputManifest()
  const manifest = narrow(whole, request.only)
  const ready = await storeReady(deps, request.command)
  if (!ready.ok) return {ok: false, message: ready.message}

  const opened = await openSession(
    {tier: 'operator', command: request.command, ...(request.target === undefined ? {} : {target: request.target})},
    {...deps, session: deps.session ?? sharedSessionStore()},
  )
  if (!opened.ok) return {ok: false, message: opened.message}
  if (opened.session.kind !== 'store') {
    return {
      ok: false,
      message: `\`infra ${request.command}\` is an operator command and does not run in GitHub Actions.`,
    }
  }

  const resolved = await resolveCommandInputs(manifest, request.inputs, opened.session.api)
  if (!resolved.ok) return {ok: false, message: resolved.message}

  if (resolved.missing.required.length > 0) {
    const lines = resolved.missing.required.map(name => {
      const input = manifest.inputs[name]
      return `  ${name}${input === undefined ? '' : ` (recovery: ${input.recovery}${recoveryStep(input.recovery, name)})`}`
    })
    return {
      ok: false,
      message: `The store does not hold ${resolved.missing.required.length} required input(s) for ${request.inputs}:\n${lines.join('\n')}\nSee \`infra vault inputs status\`. Nothing was run.`,
    }
  }
  return {
    ok: true,
    source: 'store',
    values: resolved.values,
    missingOptional: resolved.missing.optional,
    notFromStore: resolved.notFromStore,
  }
}

/** The names of the process environment a deploy or provision child needs to run at all. They are not inputs. */
export const BASE_ENV_NAMES = ['PATH', 'HOME', 'SSH_AUTH_SOCK'] as const

/**
 * The source a `get*DeployEnv` builder reads: from the store, only the process basics and the declared names (each
 * builder then forwards what it lists); under Actions, the environment as it is.
 */
export function deploySource(
  inputs: Extract<OperatorInputs, {ok: true}>,
  parent: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  if (inputs.source === 'actions') return inputs.env
  const base: Record<string, string> = {}
  for (const name of BASE_ENV_NAMES) {
    const value = parent[name]
    if (value !== undefined && value !== '') base[name] = value
  }
  return {...base, ...inputs.values}
}
