import type {InputManifest} from '@marcusrbrown/infra-shared/vault/input-manifest'

import {readFileSync, statSync} from 'node:fs'
import {parseEnv} from 'node:util'
import {inputsForCommand} from '@marcusrbrown/infra-shared/vault/input-manifest'

import {validateVaultHost, VAULT_DEFAULT_HOST} from '../../commands/vault/host'
import {promptHidden} from '../prompt-hidden'

declare const process: {
  env: Record<string, string | undefined>
  getuid?: () => number
}

/**
 * The vault's own inputs, from the offline kit.
 *
 * The store may be the thing being rebuilt, so the vault's provisioning and its recovery deploy never resolve from it, and
 * they fall back to nothing: not the store, not `.env`, not `process.env`. The operator names a source explicitly, by file
 * (a regular file you own that nobody else can read, one `NAME=value` per line) or by hidden prompt, one or the other. A
 * name the command does not take is refused, and a message here names inputs and never a value.
 */

export interface KitName {
  name: string
  required: boolean
}

/** The names a vault command takes from the kit: the manifest's own for it, plus any the script reads beyond them. */
export function kitNames(manifest: InputManifest, command: string, extra: readonly KitName[] = []): KitName[] {
  const declared = inputsForCommand(manifest, command).map(input => ({
    name: input.name,
    // The SSH key is the kit's way in when the operator has no agent. With an agent, or a certificate, the script needs none,
    // and it says so itself when it has no identity at all.
    required: input.requirement !== 'optional' && input.name !== 'VAULT_SSH_KEY',
  }))
  const seen = new Set(declared.map(entry => entry.name))
  return [...declared, ...extra.filter(entry => !seen.has(entry.name))]
}

export interface KitOptions {
  file: string | undefined
  prompt: boolean
  /** The arguments that were not kit options. */
  rest: string[]
}

/** Takes `--kit-file <path>` and `--kit-prompt` out of an argument list. */
export function splitKitOptions(args: readonly string[]): KitOptions | {error: string} {
  const rest: string[] = []
  let file: string | undefined
  let prompt = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg === '--kit-prompt') prompt = true
    else if (arg === '--kit-file') {
      const value = args[index + 1]
      if (value === undefined || value.startsWith('-')) return {error: '--kit-file needs the path of the kit file.'}
      file = value
      index += 1
    } else if (arg.startsWith('--kit-file=')) file = arg.slice('--kit-file='.length)
    else rest.push(arg)
  }
  return {file, prompt, rest}
}

export const KIT_GUIDANCE =
  "The vault's own commands never take their inputs from the store or from `.env`: they take them from the offline kit. Pass `--kit-file <path>` (a file only you can read, one NAME=value per line) or `--kit-prompt` (each value at a hidden prompt)."

export interface KitDeps {
  env?: Record<string, string | undefined> | undefined
  /** A hidden prompt. `undefined` is no terminal, or a cancel. */
  prompt?: ((message: string) => Promise<string | undefined>) | undefined
  /** The text of the kit file after the 0600 and ownership checks, or the reason it was refused. */
  readKitFile?: ((path: string) => {ok: true; text: string} | {ok: false; message: string}) | undefined
}

/** The kit file: a regular file you own that nobody else can read. Its text is returned for parsing, never logged. */
export function defaultReadKitFile(path: string): {ok: true; text: string} | {ok: false; message: string} {
  let stats
  try {
    stats = statSync(path)
  } catch {
    return {ok: false, message: `The kit file ${path} does not exist or cannot be read.`}
  }
  if (!stats.isFile()) return {ok: false, message: `The kit file ${path} is not a regular file.`}
  if ((stats.mode & 0o077) !== 0) {
    return {
      ok: false,
      message: `The kit file ${path} is readable by others. Run \`chmod 600\` on it, then run this again.`,
    }
  }
  const uid = process.getuid?.()
  if (uid !== undefined && stats.uid !== uid) {
    return {ok: false, message: `The kit file ${path} is not owned by you.`}
  }
  return {ok: true, text: readFileSync(path, 'utf8')}
}

export type KitResult = {ok: true; values: Record<string, string>} | {ok: false; message: string}

/**
 * The kit's values by name. `VAULT_HOST`, when the command takes it, is the kit's own or the fixed public name
 * (`vault.fro.bot`), validated. The parent environment is never consulted.
 */
export async function readOfflineKit(
  names: readonly KitName[],
  kit: KitOptions,
  deps: KitDeps = {},
): Promise<KitResult> {
  if (kit.file === undefined && !kit.prompt) return {ok: false, message: `${KIT_GUIDANCE} Nothing was run.`}
  if (kit.file !== undefined && kit.prompt) {
    return {ok: false, message: '--kit-file and --kit-prompt are alternatives: pass one. Nothing was run.'}
  }
  const values: Record<string, string> = {}

  if (kit.file === undefined) {
    for (const {name, required} of names) {
      const answer = await (deps.prompt ?? promptHidden)(
        `${name} from the offline kit (hidden${required ? '' : '; empty to skip'})`,
      )
      if (answer === undefined) {
        return {
          ok: false,
          message:
            'No value was entered: this needs a terminal for the hidden prompt, and a cancel enters nothing. Nothing was run.',
        }
      }
      const value = answer.replace(/[\r\n]+$/, '')
      if (value !== '') values[name] = value
    }
  } else {
    const read = (deps.readKitFile ?? defaultReadKitFile)(kit.file)
    if (!read.ok) return {ok: false, message: `${read.message} Nothing was run.`}
    const parsed = parseEnv(read.text)
    const known = new Set(names.map(entry => entry.name))
    const unknown = Object.keys(parsed).filter(name => !known.has(name))
    if (unknown.length > 0) {
      return {
        ok: false,
        message: `The kit file holds names this command does not take: ${unknown.join(', ')}. Remove them. Nothing was run.`,
      }
    }
    for (const {name} of names) {
      const value = parsed[name]
      if (value !== undefined && value.trim() !== '') values[name] = value
    }
  }

  if (names.some(entry => entry.name === 'VAULT_HOST')) {
    // The store's name is an address, not a secret, but a vault command run from a kit must not be redirected by the shell
    // it was started from: the kit names it, or it is the fixed public name. Never the environment.
    if (values.VAULT_HOST === undefined) values.VAULT_HOST = VAULT_DEFAULT_HOST
    try {
      validateVaultHost(values.VAULT_HOST)
    } catch {
      return {
        ok: false,
        message:
          'The offline kit’s VAULT_HOST is not a valid DNS name (lower-case letters, digits, dots and hyphens, at least two labels). Nothing was run.',
      }
    }
  }

  const missing = names.filter(entry => entry.required && values[entry.name] === undefined).map(entry => entry.name)
  if (missing.length > 0) {
    return {
      ok: false,
      message: `The offline kit does not supply ${missing.length} required input(s): ${missing.join(', ')}. Nothing was run.`,
    }
  }
  return {ok: true, values}
}
