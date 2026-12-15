#!/usr/bin/env bun

import type {BaoApi, Configuration} from '../configure'
// Records what a REAL, local OpenBao answers to the apply, as `openbao/*.json`, so the tests can replay it.
//
//   VAULT_RECORD_ADDR=http://127.0.0.1:8200 VAULT_RECORD_ROOT_TOKEN=... VAULT_RECORD_HOST=vault.example.test \
//     bun --env-file=/dev/null apps/vault/src/__fixtures__/record-openbao.ts
//
// The store must be fresh (initialised, unsealed, nothing configured) and on loopback. It records nine runs through the
// real code path: the first root run, a second run with an operator token, a root run on an already configured store (a
// recovered root token: no new seed), `--reenrol` (destroy, then a new seed), an operator run that brings the made-up
// `umami` CI role (`ci-role-run`), the same again (`ci-role-rerun`), the role leaving the files (`ci-role-removed-run`),
// the separate root revocation, and its rerun with the same token (already revoked). The store needs the local issuer
// stand-in of `local-store.ts` so the real `auth/github-actions` config can be written. Every exchange is written with
// its method, path, status and body, after `scrub`: tokens, accessors, the OIDC client secret, the TOTP seed and the
// barcode never reach a file. The request bodies are not kept.
import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

import {
  applyConfiguration,
  createBaoApi,
  loadConfiguration,
  revokeRootToken,
  RevokeTokenRejectedError,
} from '../configure'
import {sampleCiRole} from './ci-sample'

export interface Exchange {
  method: string
  path: string
  status: number
  body: unknown
}

/**
 * Which CI roles a run's configuration carries: none, or the made-up `umami` sample. The recordings were made against these
 * two sets, never against the real role files the repository ships (`config/roles/ci-*.json`).
 */
export type CiSet = 'none' | 'sample'

/**
 * `config` with exactly the CI roles of `ci`: none, or the sample (its policy is generated). The sample's claim values are
 * invented, and any role file the repository ships is dropped, so a recording does not change when a real role is added.
 */
export function withCiSet(config: Configuration, ci: CiSet): Configuration {
  if (ci === 'none') return {...config, ci: {...config.ci, roles: {}}}
  return {
    ...config,
    ci: {
      ...config.ci,
      roles: {umami: sampleCiRole('umami', config.ci.audience, config.inputs)},
    },
  }
}

/** The seed every replayed enrolment carries. It is a made-up value, long enough to look like one. */
export const RECORDED_SEED = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

const SECRET_KEYS = new Set(['client_token', 'token', 'barcode', 'oidc_client_secret'])

/** A token as OpenBao prints it (`s.` service, `b.` batch, or the `hvs.`/`sbr.` forms of other releases). */
const TOKEN_LIKE = /^(?:s|b|hvs|hvb|sbr|bbr)\.[\w-]{16,}$/

/**
 * Removes everything secret from a recorded body, and keeps its shape. `path` is the request path: a token lookup
 * carries the token itself as `id` and its accessor, while a mount's accessor is a name and stays.
 */
export function scrub(value: unknown, path: string): unknown {
  if (typeof value === 'string' && TOKEN_LIKE.test(value)) return 'scrubbed'
  if (Array.isArray(value)) return value.map(inner => scrub(inner, path))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, inner]) => {
        if (SECRET_KEYS.has(key)) return [key, 'scrubbed']
        if (key === 'accessor' && path.startsWith('auth/token/')) return [key, 'scrubbed']
        if (key === 'url' && typeof inner === 'string' && inner.startsWith('otpauth://')) {
          return [key, inner.replace(/secret=[^&]+/, `secret=${RECORDED_SEED}`)]
        }
        return [key, scrub(inner, path)]
      }),
    )
  }
  return value
}

function recording(api: BaoApi, into: Exchange[]): BaoApi {
  return async (method, path, body) => {
    const reply = await api(method, path, body)
    into.push({method, path, status: reply.status, body: scrub(reply.body, path)})
    return reply
  }
}

const required = (name: string): string => {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

async function main(): Promise<void> {
  const addr = required('VAULT_RECORD_ADDR')
  const host = required('VAULT_RECORD_HOST')
  const parent = createBaoApi({origin: addr, token: required('VAULT_RECORD_ROOT_TOKEN')})
  const config = loadConfiguration()
  const child = async (policies: string[]): Promise<string> => {
    const reply = await parent('POST', 'auth/token/create', {policies, ttl: '1h'})
    const token = (reply.body as {auth?: {client_token?: string}} | null)?.auth?.client_token
    if (token === undefined) throw new Error(`could not issue a token (HTTP ${reply.status})`)
    return token
  }

  const outDir = join(import.meta.dir, 'openbao')
  mkdirSync(outDir, {recursive: true})
  const secret = 'recorded-oidc-client-secret-0000000000'
  interface Run {
    name: string
    kind: 'root' | 'operator'
    action: 'apply' | 'revoke-root'
    reenrol: boolean
    ci?: CiSet
    token: () => Promise<string>
  }
  let revoked: Promise<string> | undefined
  const revokedToken = (): Promise<string> => (revoked ??= child(['root']))
  const runs: Run[] = [
    {name: 'first-root-run', kind: 'root', action: 'apply', reenrol: false, token: () => child(['root'])},
    {name: 'operator-run', kind: 'operator', action: 'apply', reenrol: false, token: () => child(['operator'])},
    {name: 'recovered-root-run', kind: 'root', action: 'apply', reenrol: false, token: () => child(['root'])},
    {name: 'reenrol-run', kind: 'root', action: 'apply', reenrol: true, token: () => child(['root'])},
    // A CI role arrives (operator run: policy then role), is read back unchanged, and is then removed from the files.
    {
      name: 'ci-role-run',
      kind: 'operator',
      action: 'apply',
      reenrol: false,
      ci: 'sample',
      token: () => child(['operator']),
    },
    {
      name: 'ci-role-rerun',
      kind: 'operator',
      action: 'apply',
      reenrol: false,
      ci: 'sample',
      token: () => child(['operator']),
    },
    {name: 'ci-role-removed-run', kind: 'operator', action: 'apply', reenrol: false, token: () => child(['operator'])},
    {name: 'revoke-root-run', kind: 'root', action: 'revoke-root', reenrol: false, token: revokedToken},
    // The same token again: a rerun after an unknown outcome finds it already revoked.
    {name: 'revoke-root-rerun', kind: 'root', action: 'revoke-root', reenrol: false, token: revokedToken},
  ]
  for (const run of runs) {
    const exchanges: Exchange[] = []
    const api = recording(createBaoApi({origin: addr, token: await run.token()}), exchanges)
    let writes: string[] = []
    if (run.action === 'revoke-root') {
      // The rerun's token is already revoked: the lookup is a 403 and the call throws, after the exchange is recorded.
      await revokeRootToken(api, () => {}).catch((error: unknown) => {
        if (!(error instanceof RevokeTokenRejectedError)) throw error
      })
    } else {
      const result = await applyConfiguration(
        withCiSet(config, run.ci ?? 'none'),
        {host, oidcClientSecret: secret, reenrol: run.reenrol},
        run.kind,
        {
          api,
          log: () => {},
          showEnrolment: () => {},
          enrolmentTerminal: true,
        },
      )
      writes = result.writes
    }
    writeFileSync(
      join(outDir, `${run.name}.json`),
      `${JSON.stringify({kind: run.kind, action: run.action, reenrol: run.reenrol, ci: run.ci ?? 'none', host, writes, exchanges}, null, 2)}\n`,
    )
    process.stdout.write(`${run.name}: ${exchanges.length} exchanges, ${writes.length} writes\n`)
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'record failed')
    process.exit(1)
  })
}
