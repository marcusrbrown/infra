#!/usr/bin/env bun

// Records what a REAL OpenBao answers to the KV v2 calls the write API makes, into `openbao/kv-cas.json`, so the
// stand-in in `kv.ts` can be held to it (`kv.test.ts`). Loopback only: it refuses any other address.
//
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts fresh   # needs Docker; an EMPTY store
//   . .context/vault-it/env
//   bun --env-file=/dev/null packages/cli/src/lib/vault/__fixtures__/record-kv.ts
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts down
//
// The recording holds paths, request options, statuses and answers (request IDs and timestamps replaced). The values written are made up ("1", "2"), and the
// token is never recorded. Timestamps are replaced with `<time>`.
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

import {loadConfiguration} from '../../../../../../apps/vault/src/configure'
import {createTransport, type VaultMethod} from '../client'

const addr = process.env.VAULT_INTEGRATION_ADDR ?? ''
const rootToken = process.env.VAULT_INTEGRATION_ROOT_TOKEN ?? ''
if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(addr) || rootToken === '') {
  console.error('record-kv.ts: set VAULT_INTEGRATION_ADDR (a loopback address) and VAULT_INTEGRATION_ROOT_TOKEN')
  process.exit(2)
}

const transport = createTransport({origin: addr})
const call = (token: string, method: VaultMethod, path: string, body?: unknown) =>
  transport(method, path, {token, body})

// The recording names the version of the store that answered it.
const health = await call(rootToken, 'GET', 'sys/health')
const version = health.kind === 'reply' ? (health.body as {version?: unknown} | null)?.version : undefined
if (typeof version !== 'string') {
  console.error('record-kv.ts: sys/health returned no version')
  process.exit(1)
}

const issued = await call(rootToken, 'POST', 'auth/token/create', {policies: ['operator'], ttl: '10m'})
const operator = (issued as {body: {auth: {client_token: string}}}).body.auth.client_token

const mounts = await call(rootToken, 'GET', 'sys/mounts')
if (!(mounts.kind === 'reply' && 'kv/' in ((mounts.body as {data?: object}).data ?? {}))) {
  await call(rootToken, 'POST', 'sys/mounts/kv', {type: 'kv', options: {version: '2'}})
}
await call(rootToken, 'PUT', 'sys/policies/acl/operator', {policy: loadConfiguration().policies.operator})

const scrub = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, item: unknown) => {
      if (key === 'request_id') return '<id>'
      return typeof item === 'string' && /^\d{4}-\d\d-\d\dT/.test(item) ? '<time>' : item
    }),
  )

interface Exchange {
  method: VaultMethod
  path: string
  request?: unknown
  status: number
  body: unknown
}
const exchanges: Exchange[] = []
async function step(method: VaultMethod, path: string, request?: unknown): Promise<void> {
  const reply = await call(operator, method, path, request)
  if (reply.kind !== 'reply') throw new Error(`unreachable at ${method} ${path}`)
  exchanges.push({
    method,
    path,
    ...(request === undefined ? {} : {request}),
    status: reply.status,
    body: scrub(reply.body),
  })
}

const PROVISION = 'kv/data/umami/provision'
const DEPLOY = 'kv/data/umami/deploy'
await step('GET', PROVISION)
await step('PUT', PROVISION, {options: {cas: 0}, data: {A: '1'}})
await step('PUT', PROVISION, {options: {cas: 0}, data: {A: '2'}})
await step('GET', PROVISION)
await step('PUT', PROVISION, {options: {cas: 1}, data: {A: '1', B: '2'}})
await step('PUT', PROVISION, {options: {cas: 1}, data: {A: 'x'}})
await step('PUT', PROVISION, {options: {cas: 99}, data: {A: 'x'}})
await step('PUT', DEPLOY, {options: {cas: 3}, data: {A: 'x'}})
await step('GET', DEPLOY)
await step('PUT', PROVISION, {options: {cas: 'x'}, data: {A: 'x'}})
await step('PUT', 'kv/data/umami/undeclared', {options: {cas: 0}, data: {A: 'x'}})
await step('DELETE', PROVISION)
await step('GET', PROVISION)

// Leave the store as it was found.
await call(rootToken, 'DELETE', 'kv/metadata/umami/provision')

writeFileSync(
  join(import.meta.dir, 'openbao', 'kv-cas.json'),
  `${JSON.stringify({openbao: version, exchanges}, undefined, 2)}\n`,
)
console.log(`recorded ${exchanges.length} exchanges`)
