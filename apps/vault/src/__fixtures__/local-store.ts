#!/usr/bin/env bun

// A disposable OpenBao for the integration tests: OpenBao 2.7.3, Dex and Caddy from the pins in
// apps/vault/docker-compose.yaml, with the real openbao.hcl and dex.yaml, on throwaway named volumes.
//
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts up      # fresh store, initialised (1/1) and unsealed
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts fresh   # down, then up: the suite needs an empty store
//   bun --env-file=/dev/null apps/vault/src/__fixtures__/local-store.ts down    # remove containers, volumes, network, files
//   . .context/vault-it/env && bun --env-file=/dev/null test apps/vault/src/configure.integration.test.ts
//
// Everything is local and made up: OpenBao is published on 127.0.0.1 only, Caddy on no port at all (OpenBao reaches Dex
// through it over the compose network, because the OIDC client config is checked against `https://<host>/dex`), and the
// TLS certificate comes from a CA this script makes and OpenBao trusts. The init root token and the unseal share are
// written to `.context/vault-it/init.json` (0600) and nowhere else; `env` holds the root token for the suite.
import {chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const APP_DIR = join(import.meta.dir, '..', '..')
const DIR = join(APP_DIR, '..', '..', '.context', 'vault-it')
const PROJECT = 'vaultit4'
const HOST = 'vault.localtest.example'
const PORT = process.env.VAULT_LOCAL_PORT ?? '18200'

async function run(argv: string[], options: {cwd?: string; stdin?: string} = {}): Promise<{code: number; out: string}> {
  const proc = Bun.spawn(argv, {
    ...(options.cwd === undefined ? {} : {cwd: options.cwd}),
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, , code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return {code, out}
}

const compose = (...args: string[]) =>
  run(['docker', 'compose', '--env-file', '/dev/null', '-p', PROJECT, '-f', join(DIR, 'compose.yaml'), ...args])

/** The image reference (tag and digest) the real stack pins. Read from there, never copied. */
export function pinnedImage(composeText: string, repository: string): string {
  const found = new RegExp(String.raw`image:\s*(${repository.replaceAll('/', String.raw`\/`)}[^\s]*)`).exec(
    composeText,
  )?.[1]
  if (found === undefined) throw new Error(`no ${repository} image in docker-compose.yaml`)
  return found
}

export function composeFile(images: {openbao: string; dex: string; caddy: string}): string {
  return `name: ${PROJECT}
services:
  openbao:
    image: ${images.openbao}
    command: [server, -config=/openbao/config/openbao.hcl]
    user: '100:1000'
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
    ports: ['127.0.0.1:${PORT}:8200']
    environment:
      BAO_ADDR: http://127.0.0.1:8200
      SSL_CERT_FILE: /certs/ca.crt
    volumes:
      - ./openbao.hcl:/openbao/config/openbao.hcl:ro
      - ./certs/ca.crt:/certs/ca.crt:ro
      - bao_file:/openbao/file
      - bao_logs:/openbao/logs
  dex:
    image: ${images.dex}
    command: [dex, serve, /etc/dex/dex.yaml]
    expose: ['5556']
    environment:
      DEX_ISSUER: https://${HOST}/dex
      GITHUB_CLIENT_ID: local-made-up-client-id
      GITHUB_CLIENT_SECRET: local-made-up-github-secret-000000
      OPENBAO_OIDC_CLIENT_SECRET: local-oidc-client-secret-for-tests-0000000000
    volumes:
      - ./dex.yaml:/etc/dex/dex.yaml:ro
      - dex_data:/var/dex
  caddy:
    image: ${images.caddy}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - ./certs:/certs:ro
    networks:
      default:
        aliases: [${HOST}]
volumes:
  bao_file:
  bao_logs:
  dex_data:
`
}

const CADDYFILE = `{
	auto_https disable_redirects
}

${HOST} {
	tls /certs/server.crt /certs/server.key
	handle /dex/* {
		reverse_proxy dex:5556
	}
	handle {
		respond "not found" 404
	}
}
`

async function must(step: string, result: Promise<{code: number; out: string}>): Promise<string> {
  const {code, out} = await result
  if (code !== 0) throw new Error(`${step} failed (exit ${code})`)
  return out
}

/**
 * Caddy reads the certificate from a bind mount made a moment ago, and the Docker VM's file sharing can show it stale
 * ("failed to find any PEM data in key input"). A restart reads it again. OpenBao checks Dex's issuer through Caddy, so
 * the store is not usable until Caddy runs.
 */
async function keepCaddyUp(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await Bun.sleep(2000)
    const states = await must('compose ps', compose('ps', '-a', '--format', '{{.Service}} {{.State}}'))
    if (states.split('\n').includes('caddy running')) return
    await must('restart caddy', compose('up', '-d', 'caddy'))
  }
  throw new Error('caddy does not stay up')
}

async function down(): Promise<void> {
  if (existsSync(join(DIR, 'compose.yaml'))) await compose('down', '-v', '--remove-orphans')
  rmSync(DIR, {recursive: true, force: true})
}

async function up(): Promise<void> {
  await down()
  mkdirSync(join(DIR, 'certs'), {recursive: true, mode: 0o700})
  const real = readFileSync(join(APP_DIR, 'docker-compose.yaml'), 'utf8')
  writeFileSync(
    join(DIR, 'compose.yaml'),
    composeFile({
      openbao: pinnedImage(real, 'ghcr.io/openbao/openbao'),
      dex: pinnedImage(real, 'ghcr.io/dexidp/dex'),
      caddy: pinnedImage(real, 'caddy'),
    }),
  )
  writeFileSync(join(DIR, 'Caddyfile'), CADDYFILE)
  writeFileSync(join(DIR, 'openbao.hcl'), readFileSync(join(APP_DIR, 'config', 'openbao.hcl')))
  writeFileSync(join(DIR, 'dex.yaml'), readFileSync(join(APP_DIR, 'config', 'dex.yaml')))

  const certs = join(DIR, 'certs')
  await must(
    'CA',
    run(
      [
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        'ca.key',
        '-out',
        'ca.crt',
        '-days',
        '2',
        '-subj',
        '/CN=vault-it-test-ca',
      ],
      {cwd: certs},
    ),
  )
  await must(
    'server key',
    run(
      [
        'openssl',
        'req',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        'server.key',
        '-out',
        'server.csr',
        '-subj',
        `/CN=${HOST}`,
      ],
      {cwd: certs},
    ),
  )
  writeFileSync(join(certs, 'san.cnf'), `subjectAltName=DNS:${HOST}\n`)
  await must(
    'server certificate',
    run(
      [
        'openssl',
        'x509',
        '-req',
        '-in',
        'server.csr',
        '-CA',
        'ca.crt',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-out',
        'server.crt',
        '-days',
        '2',
        '-extfile',
        'san.cnf',
      ],
      {cwd: certs},
    ),
  )
  // The containers read these as other users.
  for (const name of ['ca.crt', 'server.crt', 'server.key']) chmodSync(join(certs, name), 0o644)

  await must('compose up', compose('up', '-d'))
  await keepCaddyUp()
  const base = `http://127.0.0.1:${PORT}/v1`
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const reachable = await fetch(`${base}/sys/health`, {signal: AbortSignal.timeout(1000)}).then(
      () => true,
      () => false,
    )
    if (reachable) break
    await Bun.sleep(1000)
  }
  const init = await must(
    'init',
    compose('exec', '-T', 'openbao', 'bao', 'operator', 'init', '-key-shares=1', '-key-threshold=1', '-format=json'),
  )
  writeFileSync(join(DIR, 'init.json'), init, {mode: 0o600})
  const parsed = JSON.parse(init) as {unseal_keys_b64: string[]; root_token: string}
  const unseal = await fetch(`${base}/sys/unseal`, {
    method: 'PUT',
    body: JSON.stringify({key: parsed.unseal_keys_b64[0]}),
  })
  if (!unseal.ok) throw new Error(`unseal failed (HTTP ${unseal.status})`)
  await Bun.sleep(2000)
  writeFileSync(
    join(DIR, 'env'),
    `export VAULT_INTEGRATION_ADDR=http://127.0.0.1:${PORT}\nexport VAULT_INTEGRATION_HOST=${HOST}\nexport VAULT_INTEGRATION_ROOT_TOKEN=${parsed.root_token}\n`,
    {mode: 0o600},
  )
  process.stdout.write(
    `local store is up on 127.0.0.1:${PORT} (initialised 1/1, unsealed). Source .context/vault-it/env, then run the suite.\n`,
  )
}

if (import.meta.main) {
  const command = process.argv[2]
  const action = command === 'up' || command === 'fresh' ? up : command === 'down' ? down : undefined
  if (action === undefined) {
    console.error('usage: local-store.ts up | fresh | down')
    process.exit(2)
  }
  action().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'local store failed')
    process.exit(1)
  })
}
