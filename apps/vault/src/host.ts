// ─── Vault host validation and host layout ────────────────────────────────────
//
// Validates VAULT_HOST values before they reach an ssh argv, a Caddyfile or a Dex issuer URL. A value starting with
// `-` would be read by ssh as an option (`-oProxyCommand=` runs a local command), so the check runs before anything
// else is built from the value.
//
// The constants below are the single description of where the store lives on its host. Provisioning builds the host to
// match them and the deploy checks them. The CLI never imports from `apps/`, so `packages/cli/src/commands/vault/host.ts`
// keeps copies of the few it needs, and a test there pins each copy to this file.

/** A lower-case DNS name with at least two labels. */
const VALID_HOST_RE = /^(?=.{4,253}$)[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

/** The public name of the store. Provisioning and deploy read it from `VAULT_HOST`; this is the default for `vault status`. */
export const VAULT_DEFAULT_HOST = 'vault.fro.bot'

/**
 * Validates a candidate VAULT_HOST against a strict DNS-name allowlist.
 *
 * Caddy needs a name to get a certificate for and Dex needs one in its issuer URL, so a bare label and an IPv4 address
 * are rejected along with anything outside `[a-z0-9.-]`. The rejected value is never echoed: it may be a misdirected
 * secret.
 *
 * @throws {Error} when the value is empty or not a valid DNS name.
 * @returns The validated host (unchanged).
 */
export function validateVaultHost(host: string): string {
  if (!host) {
    throw new Error('Invalid VAULT_HOST: value is empty')
  }

  if (!VALID_HOST_RE.test(host) || IPV4_RE.test(host)) {
    throw new Error(
      `Invalid VAULT_HOST: value is not a valid DNS name (lower-case letters, digits, dots and hyphens, at least two labels)`,
    )
  }

  return host
}

// ─── Host layout ──────────────────────────────────────────────────────────────

/** Droplet name, and the name the workflows and the CLI use to find the host. */
export const VAULT_DROPLET_NAME = 'vault'

/**
 * DigitalOcean volume name and filesystem label. A restore may attach `vault-data-<suffix>` instead (`VAULT_DATA_VOLUME`);
 * the label stays this. The backup job snapshots the volume of this name family that is attached to the droplet.
 */
export const VAULT_VOLUME_NAME = 'vault-data'

/** Mount point of the volume. */
export const VAULT_VOLUME_MOUNT = '/mnt/vault'

/** Sentinel file on the volume. A deploy refuses to touch the host unless the volume is mounted and carries it. */
export const VAULT_SENTINEL_PATH = `${VAULT_VOLUME_MOUNT}/.vault-volume`

/** The first line of the sentinel file. A file with any other content is not recognised. */
export const VAULT_SENTINEL_CONTENT = 'vault-volume-v1'

/** The app directory on the droplet's root disk: compose file, service configs and `.env`. Holds no store data. */
export const VAULT_APP_DIR = '/opt/vault'

/**
 * The uid and gid the OpenBao image's `openbao` user runs as. The compose file pins `user` to them, and the host
 * directories are owned by them. The image creates the user with `addgroup openbao && adduser -S -G openbao openbao`
 * (Alpine: system user 100, first free group 1000), the same ids its UBI variant sets explicitly.
 */
export const OPENBAO_UID = 100
export const OPENBAO_GID = 1000

/** The uid and gid of the `dex` user the Dex image declares (`addgroup -g 1001 ... adduser -u 1001`, `USER dex:dex`). */
export const DEX_UID = 1001
export const DEX_GID = 1001

export interface DataDir {
  path: string
  uid: number
  gid: number
  mode: string
}

/**
 * The service data directories. Each is bind-mounted into its container, and nothing else lives on the volume:
 * Docker's own state (data root, images, container metadata) stays on the root disk. With the data root on the volume
 * a restore brings back container metadata without the images, and compose fails on a new droplet until the restored
 * state is moved aside (PoC finding 3).
 */
export const VAULT_DATA_DIRS = {
  openbaoFile: {path: `${VAULT_VOLUME_MOUNT}/openbao/file`, uid: OPENBAO_UID, gid: OPENBAO_GID, mode: '0700'},
  openbaoAudit: {path: `${VAULT_VOLUME_MOUNT}/openbao/logs`, uid: OPENBAO_UID, gid: OPENBAO_GID, mode: '0700'},
  dex: {path: `${VAULT_VOLUME_MOUNT}/dex`, uid: DEX_UID, gid: DEX_GID, mode: '0700'},
  // Caddy's image runs as root and creates its own files, so root owns these.
  caddyData: {path: `${VAULT_VOLUME_MOUNT}/caddy/data`, uid: 0, gid: 0, mode: '0700'},
  caddyConfig: {path: `${VAULT_VOLUME_MOUNT}/caddy/config`, uid: 0, gid: 0, mode: '0700'},
} as const satisfies Record<string, DataDir>

/**
 * Where the snapshot timer writes. Both live on the volume. The snapshot directory is root-only and created by the
 * deploy. The marker directory is mounted read-only into Caddy, which serves `snapshot-marker` from it, and Caddy's
 * bind mount creates no missing source: provisioning and the deploy both create it from `VAULT_MARKER_DATA_DIR`. It is
 * not in `VAULT_DATA_DIRS`, so a host provisioned before the timer existed still passes the deploy's data-directory check.
 */
export const VAULT_SNAPSHOT_DIR = `${VAULT_VOLUME_MOUNT}/snapshots`
export const VAULT_MARKER_DIR = `${VAULT_VOLUME_MOUNT}/marker`
export const VAULT_MARKER_DATA_DIR = {path: VAULT_MARKER_DIR, uid: 0, gid: 0, mode: '0755'} as const satisfies DataDir

/** How many Raft snapshots stay on the volume. The oldest beyond this count go after each successful snapshot. */
export const VAULT_SNAPSHOT_KEEP = 7

/**
 * The snapshot-only token the timer reads, as a curl header file (`X-Vault-Token: <token>`), root-owned, mode 0600, on
 * the root disk. It lives only on this host. The same file names the token's accessor (`X-Infra-Accessor`) and the one it
 * replaced (`X-Infra-Previous-Accessor`), so token and accessor change in one rename. An accessor is not secret:
 * reissuing uses it to revoke the old token.
 */
export const VAULT_SNAPSHOT_TOKEN_FILE = `${VAULT_APP_DIR}/snapshot-token`

/** The script the snapshot service runs, rendered by `snapshot.ts` and installed by the deploy. */
export const VAULT_SNAPSHOT_SCRIPT = `${VAULT_APP_DIR}/raft-snapshot`

/** The systemd units, installed from `config/` by the deploy. */
export const VAULT_SNAPSHOT_UNIT = 'vault-raft-snapshot'

/** The compose services. `caddy` is in the `edge` profile and starts only after init. */
export const VAULT_SERVICES = ['openbao', 'dex', 'caddy'] as const

export type VaultService = (typeof VAULT_SERVICES)[number]

/** The compose profile that holds the one public service. */
export const EDGE_PROFILE = 'edge'

/** OpenBao on the droplet's loopback: where provisioning and the deploy reach it, over SSH. */
export const VAULT_LOOPBACK_URL = 'http://127.0.0.1:8200'

/** Cloud firewall name. Created with port 22 only; port 443 is added after init. */
export const VAULT_FIREWALL_NAME = 'vault-fw'
