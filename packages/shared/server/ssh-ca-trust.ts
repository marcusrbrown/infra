/* eslint-disable no-template-curly-in-string -- the strings below are shell, and `${...}` is shell parameter expansion. */
import type {StatusHostType, StatusScriptOptions} from './status-script'

import {renderStatusScript, STATUS_SCRIPT_PATH, STATUS_USER} from './status-script'

/**
 * Makes a host trust certificates from the infra SSH CA, and gives it the restricted status account.
 *
 * `renderCaTrustScript` returns one POSIX shell script that a caller runs as root on the host (over SSH: `sh -s` with
 * the script on stdin). It installs, in this order:
 *
 *   1. the account `infra-status`: a system user with no home and no usable password
 *   2. the root-owned status script it runs (`ForceCommand`), and its one sudoers rule
 *   3. the CA public key, the two principal files and the sshd drop-in, behind an `sshd -t` gate
 *
 * Existing keys stay authorized: nothing here touches `authorized_keys`. Certificates work beside them until the host's
 * cutover removes the static keys.
 *
 * Rollback: before the script changes a managed file it copies the file to `<file>.previous` (or notes that it did not
 * exist). An `EXIT` trap, in force until `sshd -t`, the status account's effective settings (`sshd -T`) and the reload
 * have all passed, puts every recorded file back: the file it wrote is moved to `<file>.rejected` and the copy returns
 * with its owner and mode. That covers an `sshd -t` failure, a failed reload, an `install` that fails partway and a
 * signal. Nothing is deleted outright, and sshd is never reloaded onto a config it rejected. A probe that cannot
 * answer is a failure, never a pass.
 *
 * Pending marker (`PENDING_PATH`): created before the first change, removed only after a reload succeeds. A run that
 * finds it knows an earlier run never got sshd to load the files on disk (a failed reload, or a kill that no trap saw),
 * so it validates and reloads even when every file already matches, and it never reports UNCHANGED. A failed reload
 * keeps the marker while it restores the earlier files; a failed validation or install removes the marker it made.
 * The marker lists each file the run changed (`P <file>`: it has a `.previous` copy; `A <file>`: it was absent). A run
 * that finds a marker first puts those files back (a `.previous` copy returns, an absent file moves to `.rejected`),
 * runs `sshd -t`, reloads and clears the marker, and only then stages its own change.
 *
 * Lock (`LOCK_PATH`): a run takes an exclusive, non-blocking `flock` before it reads the pending marker and holds it to
 * the end. A second run that finds it held prints `INFRA_LOCK_BUSY` and exits 1 without touching the host.
 *
 * Owner and mode count as content: a file with the right bytes and the wrong mode or owner is reinstalled, and that is
 * a change. The account itself (`infra-status`) is not rolled back: it is inert without the drop-in.
 *
 * The script prints exactly one sentinel line; `interpretCaTrustResult` reads it and fails closed on anything else.
 */

export const CA_PUBLIC_KEY_PATH = '/etc/ssh/infra-ca.pub'
export const PRINCIPALS_DIR = '/etc/ssh/infra-principals'
export const CA_TRUST_DROPIN_PATH = '/etc/ssh/sshd_config.d/00-infra-ca-trust.conf'
export const SUDOERS_PATH = '/etc/sudoers.d/infra-status'
export const PENDING_PATH = '/etc/ssh/.infra-ca-trust.pending'
export const LOCK_PATH = '/run/infra-ca-trust.lock'
/**
 * The one principal the store's operator role signs (`allowed_users` and `default_user` in
 * `apps/vault/config/roles/ssh-operator.json`; a test pins them). A host's login account lists it in its principals
 * file, so the VPN box's `ubuntu` account accepts the same operator certificate `root` does elsewhere.
 */
export const OPERATOR_PRINCIPAL = 'root'

const MANAGED = 'Managed by marcusrbrown/infra (packages/shared/server/ssh-ca-trust.ts). Do not edit by hand.'

/** The drop-in. The `Match` block comes last: sshd ends it at the end of the file, and nothing may follow it. */
export function renderSshdDropIn(): string {
  return [
    `# ${MANAGED}`,
    '# Certificates signed by the infra SSH CA are accepted, for the principal named in a per-account file.',
    `TrustedUserCAKeys ${CA_PUBLIC_KEY_PATH}`,
    `AuthorizedPrincipalsFile ${PRINCIPALS_DIR}/%u`,
    '',
    '# The status account can run one root-owned script and nothing else, whatever its certificate says.',
    `Match User ${STATUS_USER}`,
    '    AuthenticationMethods publickey',
    '    AuthorizedKeysFile none',
    '    DisableForwarding yes',
    '    PermitTTY no',
    '    PermitUserRC no',
    `    ForceCommand sudo -n ${STATUS_SCRIPT_PATH}`,
    '',
  ].join('\n')
}

/** One rule, no arguments (`""`), for the one script. */
export function renderSudoers(): string {
  return `${STATUS_USER} ALL=(root) NOPASSWD: ${STATUS_SCRIPT_PATH} ""\n`
}

/** What `sshd -T` must report for the status account, one exact line each. */
const EXPECTED_STATUS_SETTINGS = [
  'disableforwarding yes',
  'permittty no',
  'authenticationmethods publickey',
  `forcecommand sudo -n ${STATUS_SCRIPT_PATH}`,
] as const

export interface CaTrustOptions {
  /** The CA public key: one OpenSSH public key line. */
  caPublicKey: string
  hostType: StatusHostType
  /** The account the operator logs in as: `root`, or `ubuntu` on the VPN box. Its principals file lists the operator principal. Default `root`. */
  loginUser?: string | undefined
  /** Needed for the gateway host type (see `StatusScriptOptions`). */
  workspaceProbe?: StatusScriptOptions['workspaceProbe']
  /**
   * A directory every absolute path is placed under. Empty on a real host. Tests run the script against a sandbox
   * directory with it.
   */
  prefix?: string | undefined
  /** `user:group` the managed files must have. Default `root:root`; tests run as someone else. */
  owner?: string | undefined
}

const CA_KEY_LINE =
  /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z\d+/]{40,}={0,2}(?: [\u0020-\u007E]{1,128})?$/
/** True when `text` is one OpenSSH public key line. */
export function isCaKeyLine(text: string): boolean {
  return CA_KEY_LINE.test(text)
}
const LOGIN_USER = /^[a-z_][a-z\d_-]{0,31}$/
const PREFIX = /^(?:\/[\w.+-]+)*$/
const OWNER = /^[a-z_][\w-]{0,31}:[a-z_][\w-]{0,31}$/

/** A heredoc body must not contain its own delimiter on a line by itself. */
function heredoc(target: string, delimiter: string, content: string): string {
  if (content.split('\n').includes(delimiter)) {
    throw new Error(`Content for ${target} contains the heredoc delimiter ${delimiter}.`)
  }
  const body = content.endsWith('\n') ? content : `${content}\n`
  return `cat > "$tmp/${target}" <<'${delimiter}'\n${body}${delimiter}`
}

const sh = (value: string): string => `'${value}'`

export function renderCaTrustScript(options: CaTrustOptions): string {
  const loginUser = options.loginUser ?? 'root'
  if (!LOGIN_USER.test(loginUser) || loginUser === STATUS_USER) {
    throw new Error(`Invalid login user for the operator principal: ${JSON.stringify(loginUser)}`)
  }
  const caKey = options.caPublicKey.trim()
  if (!CA_KEY_LINE.test(caKey)) {
    throw new Error('The CA public key must be one OpenSSH public key line.')
  }
  const prefix = options.prefix ?? ''
  if (!PREFIX.test(prefix)) throw new Error(`Invalid path prefix: ${JSON.stringify(prefix)}`)
  const owner = options.owner ?? 'root:root'
  if (!OWNER.test(owner)) throw new Error(`Invalid owner: ${JSON.stringify(owner)}`)

  const statusScript = renderStatusScript(options.hostType, {workspaceProbe: options.workspaceProbe})
  const expected = EXPECTED_STATUS_SETTINGS.map(
    line => String.raw`  printf '%s\n' "$effective" | grep -qxF ${sh(line)} || ok=0`,
  )

  return [
    'set -eu',
    'umask 022',
    `P=${sh(prefix)}`,
    `ca="$P${CA_PUBLIC_KEY_PATH}"`,
    `principals="$P${PRINCIPALS_DIR}"`,
    `dropin="$P${CA_TRUST_DROPIN_PATH}"`,
    `status_script="$P${STATUS_SCRIPT_PATH}"`,
    `sudoers="$P${SUDOERS_PATH}"`,
    `pending="$P${PENDING_PATH}"`,
    `lock="$P${LOCK_PATH}"`,
    `owner=${sh(owner)}`,
    'owner_user=${owner%%:*}',
    'owner_group=${owner##*:}',
    'tmp=$(mktemp -d "${TMPDIR:-/tmp}/infra-ca-trust.XXXXXX")',
    'recorded=""',
    'changed=0',
    'sshd_changed=0',
    'committed=0',
    'reported=0',
    '# Until the host lock is held, the pending marker belongs to whoever holds it: this run must not remove it.',
    'keep_pending=1',
    'pre_pending=0',
    '',
    '# Puts every recorded file back: the file written moves to .rejected, its earlier copy returns (owner and mode kept).',
    'restore_all() {',
    '  for f in $recorded; do',
    '    if [ -e "$f" ]; then mv -f "$f" "$f.rejected"; fi',
    '    if [ -e "$f.previous" ]; then mv -f "$f.previous" "$f"; fi',
    '  done',
    '  recorded=""',
    '}',
    '',
    '# Runs on every exit. Until `committed`, a failure puts everything back and says so, whatever failed.',
    'finish() {',
    '  rc=$?',
    '  trap - EXIT HUP INT TERM',
    '  if [ "$committed" != 1 ]; then',
    '    restore_all || true',
    '    if [ "$keep_pending" != 1 ] && [ "$pre_pending" != 1 ]; then rm -f "$pending"; fi',
    '    if [ "$rc" != 0 ] && [ "$reported" != 1 ]; then echo INFRA_INSTALL_FAILED; fi',
    '  fi',
    '  rm -rf "$tmp"',
    '  exit "$rc"',
    '}',
    'trap finish EXIT',
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    '',
    'refuse() {',
    '  reported=1',
    '  echo "$1"',
    '  exit 1',
    '}',
    '',
    '# --- One run at a time. The lock is held to the end of the script, through validation, reload and rollback. ---',
    'mkdir -p "$P/run"',
    'exec 9>"$lock"',
    'if ! flock -n 9; then',
    '  refuse INFRA_LOCK_BUSY',
    'fi',
    'keep_pending=0',
    'if [ -e "$pending" ]; then pre_pending=1; fi',
    '',
    '# --- An earlier run that never finished: put its files back, check and reload that config, then start clean ---',
    '# Every listed file goes back to its .previous copy, or aside to .rejected when it was absent. A marker with nothing',
    '# left to put back leaves the check and reload to the gate below.',
    'recovered=0',
    'if [ "$pre_pending" = 1 ]; then',
    '  while read -r state f; do',
    '    case "$state" in',
    '      P)',
    '        if [ -e "$f.previous" ]; then',
    '          if [ -e "$f" ]; then mv -f "$f" "$f.rejected"; fi',
    '          mv -f "$f.previous" "$f"',
    '          recovered=1',
    '        fi ;;',
    '      A)',
    '        if [ -e "$f" ]; then mv -f "$f" "$f.rejected"; recovered=1; fi ;;',
    '    esac',
    '  done < "$pending"',
    '  if [ "$recovered" = 1 ]; then',
    '    if ! sshd -t; then',
    '      refuse INFRA_SSHD_INVALID',
    '    fi',
    '    if ! systemctl reload ssh && ! systemctl reload sshd; then',
    '      refuse INFRA_SSHD_RELOAD_FAILED',
    '    fi',
    '    rm -f "$pending"',
    '    pre_pending=0',
    '    changed=1',
    '  else',
    '    : > "$pending"',
    '  fi',
    'fi',
    '',
    '# --- Stage every file and check what can be checked before anything changes ---',
    heredoc('ca', 'INFRA_EOF_CA', `${caKey}\n`),
    heredoc('principal-login', 'INFRA_EOF_LOGIN', `${OPERATOR_PRINCIPAL}\n`),
    heredoc('principal-status', 'INFRA_EOF_STATUS_PRINCIPAL', `${STATUS_USER}\n`),
    heredoc('dropin', 'INFRA_EOF_DROPIN', renderSshdDropIn()),
    heredoc('status-script', 'INFRA_EOF_STATUS_SCRIPT', statusScript),
    heredoc('sudoers', 'INFRA_EOF_SUDOERS', renderSudoers()),
    '',
    String.raw`if ! grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' "$P/etc/ssh/sshd_config"; then`,
    '  refuse INFRA_NO_INCLUDE',
    'fi',
    'if ! visudo -cf "$tmp/sudoers"; then',
    '  refuse INFRA_SUDOERS_INVALID',
    'fi',
    '',
    '# --- The account: made once, and never an account this script did not make ---',
    `existing=$(getent passwd ${STATUS_USER} || true)`,
    'if [ -n "$existing" ]; then',
    '  shell=${existing##*:}',
    '  rest=${existing%:*}',
    '  home=${rest##*:}',
    '  if [ "$home" != /nonexistent ] || [ "$shell" != /bin/sh ]; then',
    '    refuse INFRA_ACCOUNT_CONFLICT',
    '  fi',
    'else',
    `  useradd --system --no-create-home --home-dir /nonexistent --shell /bin/sh --user-group ${STATUS_USER}`,
    'fi',
    // `*` allows key logins; the `!` useradd leaves is a locked account, which some sshd configurations refuse.
    `pw=$(getent shadow ${STATUS_USER} | cut -d: -f2 || true)`,
    `if [ "$pw" != '*' ]; then usermod -p '*' ${STATUS_USER}; fi`,
    '',
    'mkdir -p "$principals" "$P/etc/ssh/sshd_config.d" "$P/etc/sudoers.d" "$P/usr/local/sbin"',
    '',
    '# record FILE: before the first change to FILE, keep it as FILE.previous (or note it did not exist) and list it in the',
    '# pending marker (`P FILE`: has a .previous copy, `A FILE`: was absent), so a run that dies half way is never mistaken',
    '# for a finished one and the next run can put the file back.',
    'record() {',
    '  f=$1',
    '  case " $recorded " in *" $f "*) return 0 ;; esac',
    '  if [ -e "$f" ]; then cp -p "$f" "$f.previous"; state=P; else rm -f "$f.previous"; state=A; fi',
    String.raw`  printf '%s %s\n' "$state" "$f" >> "$pending"`,
    '  recorded="$recorded $f"',
    '}',
    '',
    '# meta_ok FILE MODE: the file has the owner and the mode it must have.',
    'meta_ok() {',
    '  [ -n "$(find "$1" -maxdepth 0 -perm "$2" -user "$owner_user" -group "$owner_group" -print)" ]',
    '}',
    '',
    '# place SRC DST MODE KIND: install SRC at DST unless DST already has its bytes, owner and mode. KIND `sshd` marks a',
    '# file sshd reads, which needs the sshd -t gate and a reload.',
    'place() {',
    '  src=$1',
    '  dst=$2',
    '  mode=$3',
    '  kind=$4',
    '  if [ -e "$dst" ] && cmp -s "$src" "$dst" && meta_ok "$dst" "$mode"; then return 0; fi',
    '  record "$dst"',
    '  install -m "$mode" "$src" "$dst"',
    '  chown "$owner" "$dst"',
    '  changed=1',
    '  if [ "$kind" = sshd ]; then sshd_changed=1; fi',
    '}',
    '',
    '# --- Files sshd does not read, or that cannot lock anyone out ---',
    'place "$tmp/status-script" "$status_script" 0755 other',
    'place "$tmp/sudoers" "$sudoers" 0440 other',
    '',
    '# --- Files sshd reads ---',
    'place "$tmp/ca" "$ca" 0644 sshd',
    `place "$tmp/principal-login" "$principals/${loginUser}" 0644 sshd`,
    `place "$tmp/principal-status" "$principals/${STATUS_USER}" 0644 sshd`,
    'place "$tmp/dropin" "$dropin" 0644 sshd',
    '',
    '# --- The gate. It runs when sshd-facing files changed, or when an earlier run never finished. ---',
    'if [ "$sshd_changed" = 1 ] || [ "$pre_pending" = 1 ]; then',
    '  ok=1',
    '  sshd -t || ok=0',
    '  if [ "$ok" = 1 ]; then',
    `    effective=$(sshd -T -C user=${STATUS_USER},host=localhost,addr=127.0.0.1 || true)`,
    ...expected,
    '  fi',
    '  if [ "$ok" != 1 ]; then',
    '    restore_all',
    '    reported=1',
    '    echo INFRA_SSHD_INVALID',
    '    sshd -t || echo INFRA_SSHD_STILL_INVALID',
    '    exit 1',
    '  fi',
    '  # From here sshd may load the new files at any moment, so a signal must not start a rollback: ignore them until the end.',
    "  trap '' HUP INT TERM",
    '  if ! systemctl reload ssh && ! systemctl reload sshd; then',
    '    keep_pending=1',
    '    restore_all',
    '    reported=1',
    '    echo INFRA_SSHD_RELOAD_FAILED',
    '    exit 1',
    '  fi',
    '  changed=1',
    'fi',
    '',
    '# --- Committed: sshd has loaded what is on disk. ---',
    '# Commit first, then tidy up. After this point the trap restores nothing, and a tidy-up that fails is not a failure:',
    '# a leftover marker only makes the next run reload again, and a leftover .previous is overwritten by the next change.',
    'committed=1',
    'set +e',
    'rm -f "$pending"',
    'for f in $recorded; do rm -f "$f.previous"; done',
    'set -e',
    '',
    'if [ "$changed" = 1 ]; then echo INFRA_CA_TRUST_APPLIED; else echo INFRA_CA_TRUST_UNCHANGED; fi',
    '',
  ].join('\n')
}

export type CaTrustOutcome =
  | 'applied'
  | 'unchanged'
  | 'sshd-invalid'
  | 'sudoers-invalid'
  | 'no-include'
  | 'account-conflict'
  | 'reload-failed'
  | 'lock-busy'
  | 'install-failed'
  | 'inconclusive'

const FAILURES: Record<string, CaTrustOutcome> = {
  INFRA_SSHD_INVALID: 'sshd-invalid',
  INFRA_SUDOERS_INVALID: 'sudoers-invalid',
  INFRA_NO_INCLUDE: 'no-include',
  INFRA_ACCOUNT_CONFLICT: 'account-conflict',
  INFRA_SSHD_RELOAD_FAILED: 'reload-failed',
  INFRA_LOCK_BUSY: 'lock-busy',
  INFRA_INSTALL_FAILED: 'install-failed',
}

/**
 * Reads the script's result. Success is exit 0 and an exact sentinel line; a refusal is exit 1 and its exact sentinel
 * line. Anything else (no sentinel, a sentinel with the wrong exit, ssh failing with 255) is `inconclusive`, and a
 * caller treats it as a failure.
 */
export function interpretCaTrustResult(result: {exitCode: number; stdout: string}): CaTrustOutcome {
  const lines = new Set(result.stdout.split('\n').map(line => line.trim()))
  if (result.exitCode === 0) {
    if (lines.has('INFRA_CA_TRUST_APPLIED')) return 'applied'
    if (lines.has('INFRA_CA_TRUST_UNCHANGED')) return 'unchanged'
    return 'inconclusive'
  }
  if (result.exitCode === 1) {
    for (const [sentinel, outcome] of Object.entries(FAILURES)) {
      if (lines.has(sentinel)) return outcome
    }
  }
  return 'inconclusive'
}
