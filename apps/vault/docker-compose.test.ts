import {describe, expect, it} from 'bun:test'

import {OPENBAO_GID, OPENBAO_UID, VAULT_DATA_DIRS, VAULT_MARKER_DIR, VAULT_VOLUME_MOUNT} from './src/host'

// Reads the real compose file and the configs beside it. Image tags and digests are Renovate-managed, so these
// tests assert their format and never copy a value.

type Rec = Record<string, unknown>

function record(value: unknown, label: string): Rec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} is not a mapping`)
  return value as Rec
}

const composeText = await Bun.file(new URL('docker-compose.yaml', import.meta.url)).text()
const compose = record(Bun.YAML.parse(composeText), 'compose')
const services = record(compose.services, 'services')

function service(name: string): Rec {
  return record(services[name], `service ${name}`)
}

interface Mount {
  type: string
  source: string
  target: string
  readOnly: boolean
  createHostPath: unknown
}

function mounts(name: string): Mount[] {
  const raw = service(name).volumes
  return (Array.isArray(raw) ? raw : []).map((entry): Mount => {
    const mount = record(entry, `${name} volume`)
    const bind = mount.bind === undefined ? {} : record(mount.bind, `${name} bind`)
    return {
      type: String(mount.type),
      source: String(mount.source),
      target: String(mount.target),
      readOnly: mount.read_only === true,
      createHostPath: bind.create_host_path,
    }
  })
}

describe('vault docker compose: images', () => {
  it('pins every image by tag and sha256 digest', () => {
    for (const name of ['openbao', 'dex', 'caddy']) {
      expect(String(service(name).image), name).toMatch(/^[\w./-]+:[\w.-]+@sha256:[a-f0-9]{64}$/)
    }
  })

  it('runs OpenBao, Dex and Caddy, and nothing else', () => {
    expect(Object.keys(services).toSorted()).toEqual(['caddy', 'dex', 'openbao'])
  })

  it('takes the OpenBao and Dex images from their official registries', () => {
    expect(String(service('openbao').image)).toStartWith('ghcr.io/openbao/openbao:')
    expect(String(service('dex').image)).toStartWith('ghcr.io/dexidp/dex:')
  })
})

describe('vault docker compose: the 443 gate', () => {
  it('puts Caddy, the only public service, in the edge profile so it starts only after init', () => {
    expect(service('caddy').profiles).toEqual(['edge'])
    expect(service('openbao').profiles).toBeUndefined()
    expect(service('dex').profiles).toBeUndefined()
  })

  it('publishes 443 from Caddy and no other public port', () => {
    expect(service('caddy').ports).toEqual(['443:443'])
    expect(service('dex').ports).toBeUndefined()
    expect(service('dex').expose).toEqual(['5556'])
  })

  it('publishes OpenBao on the host loopback only', () => {
    expect(service('openbao').ports).toEqual(['127.0.0.1:8200:8200'])
  })

  it('has Caddy wait for both backends to be healthy', () => {
    expect(record(service('caddy').depends_on, 'depends_on')).toEqual({
      openbao: {condition: 'service_healthy'},
      dex: {condition: 'service_healthy'},
    })
  })

  it('lets OpenBao pass its health check while sealed or uninitialised', () => {
    const health = record(service('openbao').healthcheck, 'healthcheck')
    const test = JSON.stringify(health.test)
    expect(test).toContain('sealedcode=200')
    expect(test).toContain('uninitcode=200')
  })

  it('gives Caddy a network alias for the public name, so OpenBao reaches Dex at its issuer URL without leaving the host', () => {
    const networks = record(service('caddy').networks, 'caddy networks')
    expect(JSON.stringify(networks.default)).toContain(['$', '{VAULT_HOST}'].join(''))
  })
})

describe('vault docker compose: only service data lives on the volume', () => {
  it('bind-mounts the service data directories from the volume, and never creates a missing source', () => {
    const volumeBinds = ['openbao', 'dex', 'caddy'].flatMap(name =>
      mounts(name).filter(mount => mount.source.startsWith(`${VAULT_VOLUME_MOUNT}/`)),
    )
    expect(volumeBinds.map(mount => mount.source).toSorted()).toEqual(
      [
        VAULT_DATA_DIRS.openbaoFile.path,
        VAULT_DATA_DIRS.openbaoAudit.path,
        VAULT_DATA_DIRS.dex.path,
        VAULT_DATA_DIRS.caddyData.path,
        VAULT_DATA_DIRS.caddyConfig.path,
        VAULT_MARKER_DIR,
      ].toSorted(),
    )
    for (const mount of volumeBinds) {
      expect(mount.type, mount.source).toBe('bind')
      // A missing volume must stop the container, not let it write the store onto the root disk.
      expect(mount.createHostPath, mount.source).toBe(false)
    }
  })

  it('mounts the marker directory into Caddy only, read-only, where the Caddyfile serves it from', () => {
    const markerMounts = ['openbao', 'dex', 'caddy'].flatMap(name =>
      mounts(name)
        .filter(mount => mount.source === VAULT_MARKER_DIR)
        .map(mount => ({name, ...mount})),
    )

    expect(markerMounts).toHaveLength(1)
    expect(markerMounts[0]).toMatchObject({name: 'caddy', target: '/srv/marker', readOnly: true})
  })

  it('uses no named volume and declares no top-level volumes', () => {
    expect(compose.volumes).toBeUndefined()
    for (const name of Object.keys(services)) {
      for (const mount of mounts(name)) expect(mount.type, `${name} ${mount.target}`).toBe('bind')
    }
  })

  it('mounts every other source (the config files) read-only and from the app directory', () => {
    for (const name of Object.keys(services)) {
      for (const mount of mounts(name)) {
        if (mount.source.startsWith(`${VAULT_VOLUME_MOUNT}/`)) continue
        expect(mount.source, `${name} ${mount.target}`).toStartWith('./config/')
        expect(mount.readOnly, `${name} ${mount.target}`).toBe(true)
        expect(mount.createHostPath, `${name} ${mount.target}`).toBe(false)
      }
    }
  })

  it('does not relocate Docker state: nothing in the compose file or the app names a Docker data root or containerd root', () => {
    expect(composeText).not.toMatch(/data-root|containerd/i)
    expect(composeText).not.toContain('/var/lib/docker')
  })

  it('mounts the OpenBao Raft and audit directories at the paths the server config names', async () => {
    const hcl = await Bun.file(new URL('config/openbao.hcl', import.meta.url)).text()
    const byTarget = new Map(mounts('openbao').map(mount => [mount.target, mount.source]))
    expect(byTarget.get('/openbao/file')).toBe(VAULT_DATA_DIRS.openbaoFile.path)
    expect(byTarget.get('/openbao/logs')).toBe(VAULT_DATA_DIRS.openbaoAudit.path)
    expect(hcl).toContain('path    = "/openbao/file"')
    expect(hcl).toContain('file_path = "/openbao/logs/audit.log"')
  })
})

describe('vault docker compose: hardening', () => {
  it('runs OpenBao as the id the host directories are owned by, with no capabilities', () => {
    const openbao = service('openbao')
    expect(openbao.user).toBe(`${OPENBAO_UID}:${OPENBAO_GID}`)
    expect(openbao.cap_drop).toEqual(['ALL'])
    expect(openbao.security_opt).toEqual(['no-new-privileges:true'])
  })

  it('stops any service from gaining privileges', () => {
    for (const name of Object.keys(services)) {
      expect(service(name).security_opt, name).toEqual(['no-new-privileges:true'])
    }
  })

  it('restarts every service unless stopped, and bounds the container logs', () => {
    for (const name of Object.keys(services)) {
      expect(service(name).restart, name).toBe('unless-stopped')
      const logging = record(service(name).logging, `${name} logging`)
      expect(record(logging.options, `${name} logging options`)['max-size'], name).toBeDefined()
    }
  })
})

describe('vault docker compose: secrets', () => {
  it('names the secrets Dex reads and gives them no default', () => {
    const environment = record(service('dex').environment, 'dex environment')
    for (const name of ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'OPENBAO_OIDC_CLIENT_SECRET']) {
      expect(String(environment[name]), name).toMatch(/^\$\{[A-Z_]+:\?[^}]*\}$/)
    }
  })

  it('writes no secret value into the compose file', () => {
    expect(composeText).not.toMatch(/secret\s*[:=]\s*[a-z\d+/]{20,}/i)
  })

  it('leaves Dex sessions off: DEX_SESSIONS_ENABLED is set nowhere, in the environment or by an env file', () => {
    for (const name of Object.keys(services)) {
      const environment = service(name).environment
      expect(
        Object.keys(environment === undefined ? {} : record(environment, `${name} environment`)),
        name,
      ).not.toContain('DEX_SESSIONS_ENABLED')
      expect(service(name).env_file, name).toBeUndefined()
    }
  })
})
