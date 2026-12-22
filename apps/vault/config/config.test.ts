import {
  VAULT_FAILED_UNITS_PATH,
  VAULT_SNAPSHOT_MARKER_PATH,
} from '@marcusrbrown/infra-shared/status/vault-snapshot-marker'
import {describe, expect, it} from 'bun:test'

// The three service configs. Each assertion pins a finding of the sign-in proof of concept
// (docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md) so a later edit cannot undo it quietly.

type Rec = Record<string, unknown>

function record(value: unknown, label: string): Rec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} is not a mapping`)
  return value as Rec
}

const read = (name: string): Promise<string> => Bun.file(new URL(name, import.meta.url)).text()

/** The config text without full-line comments, so a comment that mentions a setting never satisfies a check. */
function stripComments(text: string): string {
  return text
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')
}

describe('openbao.hcl', () => {
  it('raises max_lease_ttl to 8760h so a 90-day status token can be created (finding 9)', async () => {
    expect(stripComments(await read('openbao.hcl'))).toMatch(/^max_lease_ttl\s*=\s*"8760h"$/m)
  })

  it('declares the audit device in the server config: the API cannot create one in 2.7.3 (finding 8)', async () => {
    const hcl = stripComments(await read('openbao.hcl'))
    expect(hcl).toMatch(/^audit "file" "file" \{$/m)
    expect(hcl).toContain('file_path = "/openbao/logs/audit.log"')
    expect(hcl).toMatch(/mode\s*=\s*"0600"/)
  })

  it('uses Raft storage on the bind-mounted data directory', async () => {
    const hcl = stripComments(await read('openbao.hcl'))
    expect(hcl).toMatch(/storage "raft" \{/)
    expect(hcl).toContain('path    = "/openbao/file"')
  })

  it('terminates TLS at Caddy, with the plain listener reachable only on the compose network and host loopback', async () => {
    const hcl = stripComments(await read('openbao.hcl'))
    expect(hcl).toMatch(/listener "tcp" \{[^}]*address\s*=\s*"0\.0\.0\.0:8200"[^}]*tls_disable\s*=\s*true/)
  })

  it('turns the UI off, and keeps the unauthenticated generate-root endpoints off', async () => {
    const hcl = stripComments(await read('openbao.hcl'))
    expect(hcl).toMatch(/^ui\s*=\s*false$/m)
    expect(hcl).not.toContain('disable_unauthed_generate_root_endpoints')
  })

  it('sets disable_mlock, because the container drops every capability', async () => {
    expect(stripComments(await read('openbao.hcl'))).toMatch(/^disable_mlock\s*=\s*true$/m)
  })

  it('names no seal key, root token or other secret', async () => {
    expect(stripComments(await read('openbao.hcl'))).not.toMatch(/root_token|unseal_key|\bseal\s+"|\bsecret\b/i)
  })
})

describe('dex.yaml', () => {
  it('always shows the approval screen (finding 16)', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    expect(record(dex.oauth2, 'oauth2').skipApprovalScreen).toBe(false)
  })

  it('configures no session store: sessions stay off, so consent is never remembered', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    expect(dex.sessions).toBeUndefined()
    expect(stripComments(await read('dex.yaml'))).not.toMatch(/sessions/i)
  })

  it('never requests offline_access, so Dex keeps no GitHub refresh token', async () => {
    expect(stripComments(await read('dex.yaml'))).not.toContain('offline_access')
  })

  it('has one static client, OpenBao, with its secret read from the environment', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    const clients = dex.staticClients as Rec[]
    expect(clients).toHaveLength(1)
    expect(clients[0]).toMatchObject({id: 'openbao', secretEnv: 'OPENBAO_OIDC_CLIENT_SECRET'})
    expect(clients[0]?.secret).toBeUndefined()
  })

  it('redirects only to the loopback listener `infra login` opens', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    const [client] = dex.staticClients as Rec[]
    const redirects = (client?.redirectURIs ?? []) as string[]
    expect(redirects).toHaveLength(1)
    for (const uri of redirects) expect(uri).toMatch(/^http:\/\/localhost:\d+\/oidc\/callback$/)
  })

  it('has one GitHub connector, with its credentials read from the environment and no org or team scope', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    const connectors = dex.connectors as Rec[]
    expect(connectors).toHaveLength(1)
    const [connector] = connectors
    expect(connector?.type).toBe('github')
    const config = record(connector?.config, 'connector config')
    expect(config.clientID).toBe('$GITHUB_CLIENT_ID')
    expect(config.clientSecret).toBe('$GITHUB_CLIENT_SECRET')
    expect(config.orgs).toBeUndefined()
    expect(config.teamNameField).toBeUndefined()
    expect(config.loadAllGroups).toBeUndefined()
    // The store binds to the numeric GitHub user ID, never the login name.
    expect(config.useLoginAsID).toBe(false)
  })

  it('keeps its data in SQLite on the bind-mounted directory', async () => {
    const dex = record(Bun.YAML.parse(await read('dex.yaml')), 'dex')
    const storage = record(dex.storage, 'storage')
    expect(storage.type).toBe('sqlite3')
    expect(record(storage.config, 'storage config').file).toStartWith('/var/dex/')
  })

  it('writes no secret value', async () => {
    const text = stripComments(await read('dex.yaml'))
    expect(text).not.toMatch(/clientSecret:\s*['"]?[a-z\d]{16,}/i)
  })
})

describe('Caddyfile', () => {
  it('serves the public name from the environment, on 443 only: no http:// site and no redirect listener', async () => {
    const caddy = stripComments(await read('Caddyfile'))
    expect(caddy).toContain('{$VAULT_HOST} {')
    expect(caddy).not.toContain('http://')
    expect(caddy).toContain('auto_https disable_redirects')
  })

  it('proxies Dex under /dex and the OpenBao API under /v1, and answers 404 to everything else', async () => {
    const caddy = stripComments(await read('Caddyfile'))
    expect(caddy).toMatch(/handle \/dex\/\* \{\s*reverse_proxy dex:5556\s*\}/)
    expect(caddy).toMatch(/handle \/v1\/\* \{\s*reverse_proxy openbao:8200\s*\}/)
    expect(caddy).toMatch(/handle \{\s*respond "not found" 404\s*\}/)
  })

  it('refuses the unauthenticated init endpoint, for any method, before anything is proxied under /v1', async () => {
    const caddy = stripComments(await read('Caddyfile'))
    expect(caddy).toMatch(/@init path \/v1\/sys\/init \/v1\/sys\/init\/\*/)
    expect(caddy).toMatch(/handle @init \{\s*respond "forbidden" 403\s*\}/)
    expect(caddy).not.toMatch(/@init method/)
    // The deny comes first: ahead of the /v1 proxy, and ahead of every other handle.
    const deny = caddy.indexOf('handle @init')
    expect(deny).toBeGreaterThan(-1)
    expect(deny).toBeLessThan(caddy.indexOf('handle /v1/*'))
    expect(deny).toBeLessThan(caddy.indexOf('handle /dex/*'))
    expect(deny).toBeLessThan(caddy.indexOf('reverse_proxy'))
  })

  it('serves the snapshot marker at /snapshot-marker, read-only, for GET and HEAD, from the mounted marker directory', async () => {
    const caddy = stripComments(await read('Caddyfile'))
    expect(caddy).toMatch(/@marker \{\s*path \/snapshot-marker\s*method GET HEAD\s*\}/)
    const block = /handle @marker \{([^}]*)\}/.exec(caddy)?.[1] ?? ''
    expect(block).toContain('root * /srv/marker')
    expect(block).toContain('file_server')
    expect(block).toContain('header Cache-Control "no-store"')
    // A directory listing would expose the directory.
    expect(block).not.toContain('browse')
    // Only the marker and failed-units routes read the file system.
    expect(caddy.match(/file_server/g)).toHaveLength(2)
    expect(VAULT_SNAPSHOT_MARKER_PATH).toBe('/snapshot-marker')
  })

  it('serves the failed-unit count at one exact path, handled exactly like the marker', async () => {
    const caddy = stripComments(await read('Caddyfile'))
    expect(VAULT_FAILED_UNITS_PATH).toBe('/failed-units')
    expect(caddy).toMatch(/@failedUnits \{\s*path \/failed-units\s*method GET HEAD\s*\}/)
    const marker = /handle @marker \{([^}]*)\}/.exec(caddy)?.[1]
    expect(marker).toBeDefined()
    expect(/handle @failedUnits \{([^}]*)\}/.exec(caddy)?.[1]).toBe(marker)
    expect(caddy.indexOf('handle @init')).toBeLessThan(caddy.indexOf('handle @failedUnits'))
  })

  it('keeps the init refusal first, ahead of the marker route and every proxy', async () => {
    const caddy = stripComments(await read('Caddyfile'))
    const deny = caddy.indexOf('handle @init')
    expect(deny).toBeGreaterThan(-1)
    expect(deny).toBeLessThan(caddy.indexOf('handle @marker'))
    expect(deny).toBeLessThan(caddy.indexOf('reverse_proxy'))
  })

  it('never exposes the Caddy admin API', async () => {
    expect(stripComments(await read('Caddyfile'))).not.toMatch(/admin\s+(?!off)/)
  })
})
