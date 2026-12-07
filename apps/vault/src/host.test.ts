import {describe, expect, it} from 'bun:test'

import {
  OPENBAO_GID,
  OPENBAO_UID,
  validateVaultHost,
  VAULT_APP_DIR,
  VAULT_DATA_DIRS,
  VAULT_DEFAULT_HOST,
  VAULT_MARKER_DATA_DIR,
  VAULT_MARKER_DIR,
  VAULT_SENTINEL_PATH,
  VAULT_VOLUME_MOUNT,
} from './host'

describe('validateVaultHost', () => {
  it('accepts a lower-case DNS name', () => {
    expect(validateVaultHost('vault.fro.bot')).toBe('vault.fro.bot')
    expect(validateVaultHost(VAULT_DEFAULT_HOST)).toBe(VAULT_DEFAULT_HOST)
  })

  it('rejects an empty value', () => {
    expect(() => validateVaultHost('')).toThrow('empty')
  })

  it('rejects a value ssh would read as an option, without echoing it', () => {
    const hostile = '-oProxyCommand=touch-pwned'
    let message = ''
    try {
      validateVaultHost(hostile)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('VAULT_HOST')
    expect(message).not.toContain('ProxyCommand')
  })

  it('rejects characters outside the hostname alphabet', () => {
    for (const bad of ['vault fro.bot', 'vault.fro.bot;ls', 'vault_fro.bot', 'vault.fro.bot/path', 'Vault.fro.bot']) {
      expect(() => validateVaultHost(bad), bad).toThrow('VAULT_HOST')
    }
  })

  it('rejects a bare label and an IPv4 address: Caddy and Dex need a DNS name', () => {
    expect(() => validateVaultHost('localhost')).toThrow('VAULT_HOST')
    expect(() => validateVaultHost('203.0.113.7')).toThrow('VAULT_HOST')
  })

  it('rejects a name longer than DNS allows', () => {
    expect(() => validateVaultHost(`${'a'.repeat(250)}.bot`)).toThrow('VAULT_HOST')
  })
})

describe('host layout', () => {
  it('keeps every service data directory, and the sentinel, under the volume mount', () => {
    expect(VAULT_SENTINEL_PATH.startsWith(`${VAULT_VOLUME_MOUNT}/`)).toBe(true)
    for (const dir of Object.values(VAULT_DATA_DIRS)) {
      expect(dir.path.startsWith(`${VAULT_VOLUME_MOUNT}/`), dir.path).toBe(true)
    }
  })

  it('keeps the app directory (compose file, configs, .env) on the root disk, not the volume', () => {
    expect(VAULT_APP_DIR.startsWith(`${VAULT_VOLUME_MOUNT}/`)).toBe(false)
    expect(VAULT_APP_DIR).not.toBe(VAULT_VOLUME_MOUNT)
  })

  it('owns the OpenBao directories by the id its image runs as', () => {
    expect(VAULT_DATA_DIRS.openbaoFile).toMatchObject({uid: OPENBAO_UID, gid: OPENBAO_GID})
    expect(VAULT_DATA_DIRS.openbaoAudit).toMatchObject({uid: OPENBAO_UID, gid: OPENBAO_GID})
  })

  it('describes the marker directory once: root-owned, world-readable, on the volume', () => {
    expect(VAULT_MARKER_DATA_DIR).toEqual({path: VAULT_MARKER_DIR, uid: 0, gid: 0, mode: '0755'})
    expect(VAULT_MARKER_DIR.startsWith(`${VAULT_VOLUME_MOUNT}/`)).toBe(true)
  })

  it('keeps the audit trail and the store data on separate directories, owner-only', () => {
    expect(VAULT_DATA_DIRS.openbaoAudit.path).not.toBe(VAULT_DATA_DIRS.openbaoFile.path)
    for (const dir of Object.values(VAULT_DATA_DIRS)) expect(dir.mode, dir.path).toBe('0700')
  })
})
