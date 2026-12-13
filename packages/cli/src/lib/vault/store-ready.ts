import type {ClientDeps} from './client'

import {resolveVaultOrigin} from '../../commands/vault/host'
import {readVaultStatus} from '../../commands/vault/status'

declare const process: {
  env: Record<string, string | undefined>
}

/**
 * Asks the store's public endpoints whether it is up and unsealed, ahead of the operator session and so ahead of the
 * Touch ID prompt. A sealed, unreachable or unusable store stops the command with the next operator step and nothing sent:
 * no token is released and no record is read.
 *
 * It refuses under GitHub Actions: an operator command never takes its inputs from the store there.
 */
export type StoreReady = {ok: true; origin: string} | {ok: false; message: string}

export async function storeReady(deps: ClientDeps, command: string): Promise<StoreReady> {
  const env = deps.env ?? process.env
  if (env.GITHUB_ACTIONS === 'true') {
    return {
      ok: false,
      message: `\`infra ${command}\` is an operator command and does not run in GitHub Actions. Nothing was sent.`,
    }
  }
  let origin: string
  try {
    origin = resolveVaultOrigin(env)
  } catch (error) {
    return {ok: false, message: `${error instanceof Error ? error.message : String(error)} Nothing was sent.`}
  }
  const status = await readVaultStatus(origin, {
    ...(deps.fetch === undefined ? {} : {fetch: deps.fetch}),
    ...(deps.timeoutMs === undefined ? {} : {timeoutMs: deps.timeoutMs}),
  })
  switch (status.state) {
    case 'unreachable': {
      return {
        ok: false,
        message: 'The store could not be reached. Check it with `infra vault status`. Nothing was sent.',
      }
    }
    case 'sealed': {
      return {
        ok: false,
        message: 'The store is sealed. Unseal it with `infra vault unseal`, then run this again. Nothing was sent.',
      }
    }
    case 'uninitialized': {
      return {ok: false, message: 'The store is not initialised. Check it with `infra vault status`. Nothing was sent.'}
    }
    case 'unknown': {
      return {
        ok: false,
        message: 'The store did not answer as a running store. Check it with `infra vault status`. Nothing was sent.',
      }
    }
    case 'unsealed': {
      if (status.audit === 'blocked') {
        return {
          ok: false,
          message:
            "The store's audit device cannot write, so it refuses every request. Check it with `infra vault status`. Nothing was sent.",
        }
      }
      return {ok: true, origin}
    }
  }
}
