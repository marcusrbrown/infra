import {certControlPersist, certModeActive, sshIdentityArgs} from '@marcusrbrown/infra-shared/server/ssh-cert-policy'

const textEncoder = new TextEncoder()

const PAYLOAD_HEADER = 'dashboard-deploy-payload v2\n'
const PAYLOAD_END = 'end\n'

export const REMOTE_RUNTIME_ROOT = '/run/dashboard-deploy' as const
export const REMOTE_LOCK_PATH = `${REMOTE_RUNTIME_ROOT}/lock` as const
export const REMOTE_LOCK_WAIT_SECONDS = 180 as const
export const REMOTE_TRANSACTION_TIMEOUT_SECONDS = 900 as const
export const REMOTE_TRANSACTION_KILL_AFTER_SECONDS = 15 as const
export const REMOTE_SSH_CONNECT_TIMEOUT_SECONDS = 10 as const
export const REMOTE_CALLER_DRAIN_MARGIN_SECONDS = 30 as const
export const REMOTE_CALLER_WATCHDOG_SECONDS = 960 as const
export const REMOTE_CALLER_KILL_GRACE_MS = 15_000 as const
export const REMOTE_CALLER_REAP_GRACE_MS = 5_000 as const
export const REMOTE_MIN_FREE_BYTES = 6 * 1024 * 1024 * 1024
export const REMOTE_COMMAND_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' as const
// The uid and gid the deploy gives the data directory and both PEM files. The dashboard process must run as
// exactly this pair, or it cannot read its GitHub App keys. Compose names the user (`user: node`), so the
// remote transaction proves the pair inside the running container after `compose up`.
export const DASHBOARD_RUNTIME_UID = 1000 as const
export const DASHBOARD_RUNTIME_GID = 1000 as const

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`
}

const remoteCommonSetupLines = [
  'set -euo pipefail',
  'umask 077',
  'readonly RUNTIME_ROOT="/run/dashboard-deploy"',
  'readonly LOCK_PATH="/run/dashboard-deploy/lock"',
  'readonly ROOT_OWNER="0:0"',
  'readonly CONTAINERD_ROOT="/var/lib/containerd"',
  `readonly MIN_FREE_BYTES="${REMOTE_MIN_FREE_BYTES}"`,
  'readonly DASHBOARD_ROOT="/opt/dashboard"',
  'readonly DASHBOARD_CONFIG_DIR="/opt/dashboard/config"',
  'readonly DASHBOARD_DATA_DIR="/opt/dashboard/data"',
  'readonly DASHBOARD_ENV_PATH="/opt/dashboard/.env"',
  'readonly DASHBOARD_COMPOSE_PATH="/opt/dashboard/docker-compose.yaml"',
  'readonly DASHBOARD_CADDYFILE_PATH="/opt/dashboard/config/Caddyfile"',
  'readonly DASHBOARD_APP_KEY_PATH="/opt/dashboard/config/github-app.pem"',
  'readonly DASHBOARD_FRO_BOT_APP_KEY_PATH="/opt/dashboard/config/fro-bot-app.pem"',
  'readonly DASHBOARD_LEGACY_OVERRIDE_PATH="/opt/dashboard/docker-compose.override.yaml"',
  'readonly MAX_TOTAL_BYTES=917504',
  'readonly MAX_ENV_BYTES=65536',
  'readonly MAX_COMPOSE_BYTES=524288',
  'readonly MAX_CADDYFILE_BYTES=65536',
  'readonly MAX_GITHUB_APP_KEY_BYTES=131072',
  'readonly MAX_FRO_BOT_APP_KEY_BYTES=131072',
  'readonly MAX_EXPECTED_DASHBOARD_DIGEST_BYTES=71',
  'stage=""',
  'publication_tmp=""',
  'prior_dashboard_digest=""',
  'dashboard_container_id=""',
  'transaction_stage="remote-transaction-started"',
  String.raw`mark_stage() { transaction_stage="$1"; printf "%s\n" "stage=$1"; }`,
  `
failure_detail_is_allowlisted() {
  case "$1" in
    "runtime root is unsafe"|"runtime root creation failed"|"runtime root is not a directory"|"runtime root is not canonical"|"runtime root stat failed"|"runtime root ownership or mode is unsafe"|"lock path is not a regular file"|"lock path creation failed"|"lock path stat failed"|"lock path ownership or mode is unsafe"|"staging directory creation failed"|"staging directory ownership failed"|"staging directory mode failed"|"staging directory is not canonical"|"malformed payload"|"unsupported payload protocol"|"missing payload field"|"malformed payload field header"|"malformed payload field length"|"duplicate payload field"|"unknown payload field"|"payload field exceeds size limit"|"empty payload field"|"payload exceeds total size limit"|"payload field read failed"|"payload field stat failed"|"truncated payload field"|"malformed payload terminator"|"trailing payload data"|"expected dashboard digest read failed"|"malformed expected dashboard digest"|"Docker root evidence unavailable"|"Docker root evidence malformed"|"Docker root path unavailable"|"containerd root path is unsafe"|"storage probe canonicalization failed"|"storage probe is not a directory"|"storage mount evidence unavailable"|"storage mount evidence malformed"|"storage mount identity malformed"|"storage free-byte evidence unavailable"|"storage free-byte evidence malformed"|"contradictory storage mount evidence"|"storage evidence is empty"|"Docker disk summary unavailable"|"Docker disk summary malformed"|"Docker disk summary size malformed"|"Docker disk summary reclaimable size malformed"|"Docker disk summary is empty"|"container image inventory unavailable"|"container image reference malformed"|"active Compose path is unsafe"|"active Compose image evidence unavailable"|"active Compose image evidence malformed"|"running dashboard inventory unavailable"|"running dashboard container identity malformed"|"running dashboard image identity unavailable"|"running dashboard image identity malformed"|"running dashboard digest evidence unavailable"|"running dashboard digest evidence malformed"|"running dashboard digest evidence is missing or ambiguous"|"running dashboard health evidence unavailable"|"running dashboard health evidence malformed"|"running dashboard identity is ambiguous"|"dashboard container identity is malformed"|"dashboard Compose labels unavailable"|"dashboard Compose labels are unexpected"|"dashboard data directory stat unavailable"|"dashboard data directory is unexpected"|"dashboard data directory is not canonical"|"dashboard mount evidence unavailable"|"dashboard mount evidence malformed"|"dashboard data mount is unexpected"|"running Caddy inventory unavailable"|"running Caddy container identity is malformed"|"running Caddy identity is ambiguous"|"Caddy Compose labels unavailable"|"Caddy Compose labels are unexpected"|"Caddy mount evidence unavailable"|"Caddy mount evidence malformed"|"Caddy volume mount is unexpected"|"Caddy volume identity is malformed"|"Caddy volume labels unavailable"|"Caddy volume labels are unexpected"|"Caddy volume mount is missing or ambiguous"|"unused-image prune failed"|"unused-image prune result malformed"|"staged image record creation failed"|"staged Compose image enumeration failed"|"staged Compose image identity is empty"|"staged Compose image identity is malformed"|"duplicate staged image identity"|"staged image record write failed"|"staged dashboard digest is unexpected"|"staged Compose image set is empty"|"staged dashboard image identity is missing or ambiguous"|"staged image record is malformed"|"staged image digest verification failed"|"post-prune free space is below the minimum"|"post-acquisition free space is below the minimum"|"post-convergence free space is below the minimum"|"dashboard root is unsafe"|"dashboard config is unsafe"|"dashboard root creation failed"|"dashboard config creation failed"|"dashboard root ownership failed"|"dashboard root is not canonical"|"dashboard config is not canonical"|"dashboard data is unsafe"|"dashboard data creation failed"|"dashboard data ownership failed"|"dashboard data mode failed"|"dashboard data is not canonical"|"legacy override removal failed"|"environment publication failed"|"Caddyfile publication failed"|"GitHub App key publication failed"|"Fro Bot App key publication failed"|"compose publication failed"|"unknown active file"|"dashboard directory change failed"|"dashboard convergence failed"|"dashboard container lookup failed"|"dashboard image lookup failed"|"dashboard image identity is missing"|"dashboard digest lookup failed"|"dashboard digest verification failed"|"dashboard health lookup failed"|"dashboard health verification failed"|"dashboard runtime uid lookup failed"|"dashboard runtime gid lookup failed"|"dashboard runtime user is malformed"|"Caddy convergence failed"|"active Compose dashboard digest verification failed"|"running dashboard container differs from Compose readback"|"running dashboard digest verification failed"|"running dashboard health verification failed"|"prior dashboard image is not locally inspectable") return 0 ;;
    *) return 1 ;;
  esac
}
`,
  String.raw`fail() { code="$1"; message="$2"; printf "%s\n" "failure=$code"; if failure_detail_is_allowlisted "$message"; then printf "%s\n" "detail=$message"; fi; printf "%s\n" "$message" >&2; exit 1; }`,
  'cleanup() { if [ -n "$publication_tmp" ] && [ -e "$publication_tmp" ] && [ ! -L "$publication_tmp" ]; then rm -f -- "$publication_tmp" >/dev/null 2>&1 || :; fi; if [ -n "$stage" ] && [ -d "$stage" ] && [ ! -L "$stage" ]; then rm -rf -- "$stage" >/dev/null 2>&1 || :; fi; }',
  'trap cleanup EXIT',
  'trap "exit 129" HUP',
  'trap "exit 130" INT',
  'trap "exit 143" TERM',
]

const remotePreLockLines = [
  String.raw`printf "%s\n" "stage=$transaction_stage"`,
  'if [ -L "$RUNTIME_ROOT" ] || { [ -e "$RUNTIME_ROOT" ] && [ ! -d "$RUNTIME_ROOT" ]; }; then fail "unsafe-path" "runtime root is unsafe"; fi',
  'if [ ! -e "$RUNTIME_ROOT" ]; then install -d -m 0700 -o 0 -g 0 "$RUNTIME_ROOT" >/dev/null 2>&1 || fail "unsafe-path" "runtime root creation failed"; fi',
  '[ -d "$RUNTIME_ROOT" ] && [ ! -L "$RUNTIME_ROOT" ] || fail "unsafe-path" "runtime root is not a directory"',
  '[ "$(realpath -e -- "$RUNTIME_ROOT" 2>/dev/null)" = "$RUNTIME_ROOT" ] || fail "unsafe-path" "runtime root is not canonical"',
  'root_stat="$(stat -c "%u:%g:%a:%F" -- "$RUNTIME_ROOT" 2>/dev/null)" || fail "unsafe-path" "runtime root stat failed"',
  '[ "$root_stat" = "0:0:700:directory" ] || fail "unsafe-path" "runtime root ownership or mode is unsafe"',
  'if [ -L "$LOCK_PATH" ] || { [ -e "$LOCK_PATH" ] && [ ! -f "$LOCK_PATH" ]; }; then fail "unsafe-path" "lock path is not a regular file"; fi',
  'if [ ! -e "$LOCK_PATH" ]; then install -m 0600 -o 0 -g 0 /dev/null "$LOCK_PATH" >/dev/null 2>&1 || fail "unsafe-path" "lock path creation failed"; fi',
  '[ -f "$LOCK_PATH" ] && [ ! -L "$LOCK_PATH" ] || fail "unsafe-path" "lock path is not a regular file"',
  'lock_stat="$(stat -c "%u:%g:%a" -- "$LOCK_PATH" 2>/dev/null)" || fail "unsafe-path" "lock path stat failed"',
  '[ "$lock_stat" = "$ROOT_OWNER:600" ] || fail "unsafe-path" "lock path ownership or mode is unsafe"',
  'true',
]

const remoteLockedBodyLines = [
  'mark_stage lock-acquired',
  'stage="$(mktemp -d -- "$RUNTIME_ROOT/attempt.XXXXXX" 2>/dev/null)" || fail "unsafe-path" "staging directory creation failed"',
  'chown 0:0 "$stage" >/dev/null 2>&1 || fail "unsafe-path" "staging directory ownership failed"',
  'chmod 0700 "$stage" >/dev/null 2>&1 || fail "unsafe-path" "staging directory mode failed"',
  '[ "$(realpath -e -- "$stage" 2>/dev/null)" = "$stage" ] || fail "unsafe-path" "staging directory is not canonical"',
  'read_line() { IFS= read -r line || fail "payload-malformed" "malformed payload"; }',
  'read_line',
  '[ "$line" = "dashboard-deploy-payload v2" ] || fail "payload-malformed" "unsupported payload protocol"',
  'payload_bytes=0',
  'seen_env=0; seen_compose=0; seen_caddyfile=0; seen_github_app_key=0; seen_fro_bot_app_key=0; seen_expected_dashboard_digest=0',
  'for field_number in 1 2 3 4 5 6; do',
  '  read_line',
  '  [ "$line" != "end" ] || fail "payload-malformed" "missing payload field"',
  '  [[ "$line" =~ ^field[[:space:]]([a-z_]+)[[:space:]]([0-9]+)$ ]] || fail "payload-malformed" "malformed payload field header"',
  `  field_name="$(printf '%s' "$line" | cut -d' ' -f2)"; field_length="$(printf '%s' "$line" | cut -d' ' -f3)"`,
  '  case "$field_length" in 0|[1-9]*) ;; *) fail "payload-malformed" "malformed payload field length" ;; esac',
  '  case "$field_name" in',
  '    env) [ "$seen_env" -eq 0 ] || fail "payload-malformed" "duplicate payload field"; seen_env=1; target="$stage/env"; field_limit="$MAX_ENV_BYTES" ;;',
  '    compose) [ "$seen_compose" -eq 0 ] || fail "payload-malformed" "duplicate payload field"; seen_compose=1; target="$stage/compose"; field_limit="$MAX_COMPOSE_BYTES" ;;',
  '    caddyfile) [ "$seen_caddyfile" -eq 0 ] || fail "payload-malformed" "duplicate payload field"; seen_caddyfile=1; target="$stage/caddyfile"; field_limit="$MAX_CADDYFILE_BYTES" ;;',
  '    github_app_key) [ "$seen_github_app_key" -eq 0 ] || fail "payload-malformed" "duplicate payload field"; seen_github_app_key=1; target="$stage/github-app.pem"; field_limit="$MAX_GITHUB_APP_KEY_BYTES" ;;',
  '    fro_bot_app_key) [ "$seen_fro_bot_app_key" -eq 0 ] || fail "payload-malformed" "duplicate payload field"; seen_fro_bot_app_key=1; target="$stage/fro-bot-app.pem"; field_limit="$MAX_FRO_BOT_APP_KEY_BYTES" ;;',
  '    expected_dashboard_digest) [ "$seen_expected_dashboard_digest" -eq 0 ] || fail "payload-malformed" "duplicate payload field"; seen_expected_dashboard_digest=1; target="$stage/expected-dashboard-digest"; field_limit="$MAX_EXPECTED_DASHBOARD_DIGEST_BYTES" ;;',
  '    *) fail "payload-malformed" "unknown payload field" ;;',
  '  esac',
  '  [ "$field_length" -le "$field_limit" ] || fail "payload-malformed" "payload field exceeds size limit"',
  '  [ "$field_length" -gt 0 ] || fail "payload-malformed" "empty payload field"',
  '  payload_bytes=$((payload_bytes + field_length))',
  '  [ "$payload_bytes" -le "$MAX_TOTAL_BYTES" ] || fail "payload-malformed" "payload exceeds total size limit"',
  '  dd of="$target" bs=1 count="$field_length" status=none 2>/dev/null || fail "payload-malformed" "payload field read failed"',
  '  actual_size="$(stat -c "%s" -- "$target" 2>/dev/null)" || fail "payload-malformed" "payload field stat failed"',
  '  [ "$actual_size" = "$field_length" ] || fail "payload-malformed" "truncated payload field"',
  'done',
  'read_line',
  '[ "$line" = "end" ] || fail "payload-malformed" "malformed payload terminator"',
  '[ "$seen_env" -eq 1 ] && [ "$seen_compose" -eq 1 ] && [ "$seen_caddyfile" -eq 1 ] && [ "$seen_github_app_key" -eq 1 ] && [ "$seen_fro_bot_app_key" -eq 1 ] && [ "$seen_expected_dashboard_digest" -eq 1 ] || fail "payload-malformed" "missing payload field"',
  'remaining_bytes="$(dd bs=1 count=1 status=none 2>/dev/null | wc -c)"',
  '[ "$remaining_bytes" -eq 0 ] || fail "payload-malformed" "trailing payload data"',
  'mark_stage payload-decoded',
  'expected_dashboard_digest="$(cat -- "$stage/expected-dashboard-digest" 2>/dev/null)" || fail "payload-malformed" "expected dashboard digest read failed"',
  '[[ "$expected_dashboard_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "payload-malformed" "malformed expected dashboard digest"',
  'validate_dashboard_path() {',
  '  path="$1"; label="$2"',
  '  if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then fail "unsafe-path" "$label path is unsafe"; fi',
  '  if [ -e "$path" ]; then',
  '    canonical_path="$(realpath -e -- "$path" 2>/dev/null)" || fail "unsafe-path" "$label path canonicalization failed"',
  '    [ "$canonical_path" = "$path" ] || fail "unsafe-path" "$label path is not canonical"',
  '    printf "%s\n" "evidence=active-path:$label:present"',
  '  else',
  '    printf "%s\n" "evidence=active-path:$label:absent"',
  '  fi',
  '}',
  'validate_safe_identity() { [[ "$1" =~ ^[A-Za-z0-9._/:@+=,-]+$ ]]; }',
  'decimal_bytes() {',
  '  blocks="$1"; block_size="$2"',
  '  [[ "$blocks" =~ ^(0|[1-9][0-9]*)$ ]] && [[ "$block_size" =~ ^(0|[1-9][0-9]*)$ ]] || return 1',
  // The shell parameter expansions are literal remote-program syntax, not JavaScript interpolation.
  // eslint-disable-next-line no-template-curly-in-string
  '  [ "${#blocks}" -le 18 ] && [ "${#block_size}" -le 18 ] || return 1',
  '  [ "$block_size" -gt 0 ] || return 1',
  '  (( blocks <= 9223372036854775807 / block_size )) || return 1',
  '  printf "%s\n" "$((blocks * block_size))"',
  '}',
  'human_bytes() {',
  '  value="$1"',
  '  [[ "$value" =~ ^([0-9]+)(\.[0-9]+)?(B|kB|MB|GB|TB|PB)$ ]] || return 1',
  // eslint-disable-next-line no-template-curly-in-string
  '  number="${BASH_REMATCH[1]}${BASH_REMATCH[2]:-}"',
  // eslint-disable-next-line no-template-curly-in-string
  '  case "${BASH_REMATCH[3]}" in',
  '    B) multiplier=1 ;; kB) multiplier=1000 ;; MB) multiplier=1000000 ;; GB) multiplier=1000000000 ;; TB) multiplier=1000000000000 ;; PB) multiplier=1000000000000000 ;;',
  '    *) return 1 ;;',
  '  esac',
  String.raw`  awk -v value="$number" -v multiplier="$multiplier" 'BEGIN { result = value * multiplier; if (result < 0 || result > 9223372036854775807) exit 1; printf "%.0f\n", result }'`,
  '}',
  `
declare -a storage_keys=() storage_paths=() storage_mounts=() storage_sources=() storage_fs_types=() storage_bytes=()
reset_storage_records() { storage_keys=(); storage_paths=(); storage_mounts=(); storage_sources=(); storage_fs_types=(); storage_bytes=(); }
capture_storage_records() {
  phase="$1"; current_storage_phase="$phase"; reset_storage_records
  docker_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)" || fail "storage-evidence-malformed" "Docker root evidence unavailable"
  [[ "$docker_root" =~ ^/[A-Za-z0-9._/+@=,-]+$ ]] || fail "storage-evidence-malformed" "Docker root evidence malformed"
  [ -d "$docker_root" ] || fail "storage-evidence-malformed" "Docker root path unavailable"
  probes=("$docker_root")
  if [ -e "$CONTAINERD_ROOT" ]; then
    [ -d "$CONTAINERD_ROOT" ] && [ ! -L "$CONTAINERD_ROOT" ] || fail "storage-evidence-malformed" "containerd root path is unsafe"
    probes+=("$CONTAINERD_ROOT")
  fi
  for probe in "\${probes[@]}"; do
    canonical_probe="$(realpath -e -- "$probe" 2>/dev/null)" || fail "storage-evidence-malformed" "storage probe canonicalization failed"
    [ -d "$canonical_probe" ] || fail "storage-evidence-malformed" "storage probe is not a directory"
    mount_info="$(findmnt --noheadings --raw --target "$canonical_probe" --output TARGET,SOURCE,FSTYPE 2>/dev/null)" || fail "storage-evidence-malformed" "storage mount evidence unavailable"
    [ -n "$mount_info" ] && [[ "$mount_info" != *$'\n'* ]] || fail "storage-evidence-malformed" "storage mount evidence malformed"
    IFS=' ' read -r mount_target source fs_type extra <<< "$mount_info"
    [ -n "$mount_target" ] && [ -n "$source" ] && [ -n "$fs_type" ] && [ -z "\${extra:-}" ] || fail "storage-evidence-malformed" "storage mount evidence malformed"
    validate_safe_identity "$mount_target" && validate_safe_identity "$source" && validate_safe_identity "$fs_type" || fail "storage-evidence-malformed" "storage mount identity malformed"
    key="$mount_target|$source|$fs_type"; found=-1
    for i in "\${!storage_keys[@]}"; do
      [ "\${storage_mounts[$i]}" = "$mount_target" ] && [ "\${storage_keys[$i]}" != "$key" ] && fail "storage-evidence-malformed" "contradictory storage mount evidence"
      if [ "\${storage_keys[$i]}" = "$key" ]; then found="$i"; break; fi
    done
    if [ "$found" -ge 0 ]; then
      storage_paths[$found]="\${storage_paths[$found]},$canonical_probe"
    else
      stat_info="$(stat -f -c "%a:%S" -- "$canonical_probe" 2>/dev/null)" || fail "storage-evidence-malformed" "storage free-byte evidence unavailable"
      IFS=':' read -r free_blocks block_size stat_extra <<< "$stat_info"
      [ -n "$free_blocks" ] && [ -n "$block_size" ] && [ -z "\${stat_extra:-}" ] || fail "storage-evidence-malformed" "storage free-byte evidence malformed"
      available_bytes="$(decimal_bytes "$free_blocks" "$block_size")" || fail "storage-evidence-malformed" "storage free-byte evidence malformed"
      storage_keys+=("$key"); storage_paths+=("$canonical_probe"); storage_mounts+=("$mount_target"); storage_sources+=("$source"); storage_fs_types+=("$fs_type"); storage_bytes+=("$available_bytes")
    fi
  done
  [ "\${#storage_keys[@]}" -gt 0 ] || fail "storage-evidence-malformed" "storage evidence is empty"
  storage_min_free="\${storage_bytes[0]}"
  for i in "\${!storage_bytes[@]}"; do
    [ "\${storage_bytes[$i]}" -lt "$storage_min_free" ] && storage_min_free="\${storage_bytes[$i]}"
    printf "%s\n" "evidence=storage:$phase:probe=\${storage_paths[$i]};mount=\${storage_mounts[$i]};source=\${storage_sources[$i]};fstype=\${storage_fs_types[$i]};free-bytes=\${storage_bytes[$i]}"
  done
}
`,
  `
capture_docker_df() {
  phase="$1"
  df_output="$(docker system df --format '{{.Type}}|{{.TotalCount}}|{{.Active}}|{{.Size}}|{{.Reclaimable}}' 2>/dev/null)" || fail "storage-evidence-malformed" "Docker disk summary unavailable"
  df_count=0
  while IFS= read -r df_line; do
    [ -n "$df_line" ] || continue
    IFS='|' read -r df_type df_total df_active df_size df_reclaimable df_extra <<< "$df_line"
    [ -n "$df_type" ] && [ -n "$df_total" ] && [ -n "$df_active" ] && [ -n "$df_size" ] && [ -n "$df_reclaimable" ] && [ -z "\${df_extra:-}" ] || fail "storage-evidence-malformed" "Docker disk summary malformed"
    df_type="\${df_type// /-}"
    [[ "$df_type" =~ ^[A-Za-z][A-Za-z-]*$ ]] && [[ "$df_total" =~ ^(0|[1-9][0-9]*)$ ]] && [[ "$df_active" =~ ^(0|[1-9][0-9]*)$ ]] || fail "storage-evidence-malformed" "Docker disk summary malformed"
    df_size_bytes="$(human_bytes "$df_size")" || fail "storage-evidence-malformed" "Docker disk summary size malformed"
    df_reclaimable="\${df_reclaimable%% *}"
    df_reclaimable_bytes="$(human_bytes "$df_reclaimable")" || fail "storage-evidence-malformed" "Docker disk summary reclaimable size malformed"
    printf "%s\n" "evidence=docker-df:$phase:type=$df_type;count=$df_total;active=$df_active;size-bytes=$df_size_bytes;reclaimable-bytes=$df_reclaimable_bytes"
    df_count=$((df_count + 1))
  done <<< "$df_output"
  [ "$df_count" -gt 0 ] || fail "storage-evidence-malformed" "Docker disk summary is empty"
}
`,
  `
declare -a protected_refs=() protected_counts=()
protected_container_count=0
capture_container_inventory() {
  phase="$1"; protected_refs=(); protected_counts=(); protected_container_count=0
  container_images="$(docker ps -a --no-trunc --format '{{.Image}}' 2>/dev/null)" || fail "storage-evidence-malformed" "container image inventory unavailable"
  while IFS= read -r image_ref; do
    [ -n "$image_ref" ] || continue
    [[ "$image_ref" =~ ^[a-z0-9][a-z0-9._/@:+-]*$ ]] || fail "storage-evidence-malformed" "container image reference malformed"
    protected_container_count=$((protected_container_count + 1)); found=-1
    for i in "\${!protected_refs[@]}"; do
      if [ "\${protected_refs[$i]}" = "$image_ref" ]; then found="$i"; break; fi
    done
    if [ "$found" -ge 0 ]; then
      protected_counts[$found]=$((protected_counts[$found] + 1))
    else
      protected_refs+=("$image_ref"); protected_counts+=(1)
    fi
  done <<< "$container_images"
  printf "%s\n" "evidence=container-inventory:$phase:count=$protected_container_count"
  for i in "\${!protected_refs[@]}"; do
    printf "%s\n" "evidence=protected-image:$phase:ref=\${protected_refs[$i]};count=\${protected_counts[$i]}"
  done
}
`,
  `
capture_active_state() {
  phase="$1"; active_compose_digest=""; running_dashboard_id=""; running_digest=""; running_health=""
  if [ -L "$DASHBOARD_COMPOSE_PATH" ]; then
    fail "unsafe-path" "active Compose path is unsafe"
  elif [ ! -e "$DASHBOARD_COMPOSE_PATH" ]; then
    printf "%s\n" "evidence=active-compose:$phase:absent"
  else
    [ -f "$DASHBOARD_COMPOSE_PATH" ] || fail "unsafe-path" "active Compose path is unsafe"
    active_compose_image="$(awk '$1 == "image:" && index($2, "ghcr.io/fro-bot/dashboard") == 1 { print $2 }' "$DASHBOARD_COMPOSE_PATH" 2>/dev/null)" || fail "storage-evidence-malformed" "active Compose image evidence unavailable"
    [[ "$active_compose_image" =~ ^ghcr[.]io/fro-bot/dashboard(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$ ]] || fail "storage-evidence-malformed" "active Compose image evidence malformed"
    active_compose_digest="\${active_compose_image##*@}"
    printf "%s\n" "evidence=active-compose:$phase:ref=$active_compose_image;digest=$active_compose_digest"
  fi
  running_dashboard_ids="$(docker ps --no-trunc --filter 'label=com.docker.compose.project=dashboard' --filter 'label=com.docker.compose.service=dashboard' --format '{{.ID}}' 2>/dev/null)" || fail "storage-evidence-malformed" "running dashboard inventory unavailable"
  running_dashboard_count=0
  running_dashboard_id=""
  while IFS= read -r candidate_id; do
    [ -n "$candidate_id" ] || continue
    [[ "$candidate_id" =~ ^[a-f0-9]{12,64}$ ]] || fail "storage-evidence-malformed" "running dashboard container identity malformed"
    running_dashboard_count=$((running_dashboard_count + 1))
    running_dashboard_id="$candidate_id"
  done <<< "$running_dashboard_ids"
  case "$running_dashboard_count" in
    0)
      printf "%s\n" "evidence=running-dashboard:$phase:absent"
      ;;
    1)
      dashboard_image_sha="$(docker inspect --format '{{.Image}}' "$running_dashboard_id" 2>/dev/null)" || fail "storage-evidence-malformed" "running dashboard image identity unavailable"
      [[ "$dashboard_image_sha" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "storage-evidence-malformed" "running dashboard image identity malformed"
      dashboard_repo_digests="$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$dashboard_image_sha" 2>/dev/null)" || fail "storage-evidence-malformed" "running dashboard digest evidence unavailable"
      dashboard_repo_digest_matches=0
      running_digest=""
      while IFS= read -r dashboard_repo_digest; do
        [ -n "$dashboard_repo_digest" ] || continue
        [[ "$dashboard_repo_digest" =~ ^[a-z0-9][a-z0-9._/:+-]*@sha256:[0-9a-f]{64}$ ]] || fail "storage-evidence-malformed" "running dashboard digest evidence malformed"
        if [ "\${dashboard_repo_digest%%@*}" = "ghcr.io/fro-bot/dashboard" ]; then
          dashboard_repo_digest_matches=$((dashboard_repo_digest_matches + 1))
          running_digest="\${dashboard_repo_digest##*@}"
        fi
      done <<< "$dashboard_repo_digests"
      [ "$dashboard_repo_digest_matches" -eq 1 ] || fail "storage-evidence-malformed" "running dashboard digest evidence is missing or ambiguous"
      running_health="$(docker inspect --format '{{.State.Health.Status}}' "$running_dashboard_id" 2>/dev/null)" || fail "storage-evidence-malformed" "running dashboard health evidence unavailable"
      [ -n "$running_health" ] || running_health=unknown
      [[ "$running_health" =~ ^(healthy|unhealthy|starting|unknown)$ ]] || fail "storage-evidence-malformed" "running dashboard health evidence malformed"
      printf "%s\n" "evidence=running-dashboard:$phase:digest=$running_digest;health=$running_health"
      ;;
    *)
      fail "storage-evidence-malformed" "running dashboard identity is ambiguous"
      ;;
  esac
}
`,
  String.raw`
verify_persistent_state() {
  expected_dashboard_container_id="$1"
  [[ "$expected_dashboard_container_id" =~ ^[a-f0-9]{12,64}$ ]] || fail "convergence-failed" "dashboard container identity is malformed"
  dashboard_labels="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}' "$expected_dashboard_container_id" 2>/dev/null)" || fail "convergence-failed" "dashboard Compose labels unavailable"
  [ "$dashboard_labels" = "dashboard|dashboard" ] || fail "convergence-failed" "dashboard Compose labels are unexpected"
  data_stat="$(stat -c "%u:%g:%a:%F" -- "$DASHBOARD_DATA_DIR" 2>/dev/null)" || fail "convergence-failed" "dashboard data directory stat unavailable"
  [ "$data_stat" = "1000:1000:700:directory" ] || fail "convergence-failed" "dashboard data directory is unexpected"
  [ "$(realpath -e -- "$DASHBOARD_DATA_DIR" 2>/dev/null)" = "$DASHBOARD_DATA_DIR" ] || fail "convergence-failed" "dashboard data directory is not canonical"
  dashboard_mounts="$(docker inspect --format '{{range .Mounts}}{{printf "%s|%s|%s|%t\n" .Type .Source .Destination .RW}}{{end}}' "$expected_dashboard_container_id" 2>/dev/null)" || fail "convergence-failed" "dashboard mount evidence unavailable"
  dashboard_data_mount_matches=0
  while IFS= read -r dashboard_mount; do
    [ -n "$dashboard_mount" ] || continue
    IFS='|' read -r mount_type mount_source mount_destination mount_rw mount_extra <<< "$dashboard_mount"
    [ -n "$mount_type" ] && [ -n "$mount_source" ] && [ -n "$mount_destination" ] && [ -n "$mount_rw" ] && [ -z "$mount_extra" ] || fail "convergence-failed" "dashboard mount evidence malformed"
    if [ "$mount_type" = "bind" ] && [ "$mount_source" = "$DASHBOARD_DATA_DIR" ] && [ "$mount_destination" = "/data" ] && [ "$mount_rw" = "true" ]; then
      dashboard_data_mount_matches=$((dashboard_data_mount_matches + 1))
    fi
  done <<< "$dashboard_mounts"
  [ "$dashboard_data_mount_matches" -eq 1 ] || fail "convergence-failed" "dashboard data mount is unexpected"
  caddy_ids="$(docker ps --no-trunc --filter 'label=com.docker.compose.project=dashboard' --filter 'label=com.docker.compose.service=caddy' --format '{{.ID}}' 2>/dev/null)" || fail "convergence-failed" "running Caddy inventory unavailable"
  caddy_count=0; caddy_container_id=""
  while IFS= read -r candidate_id; do
    [ -n "$candidate_id" ] || continue
    [[ "$candidate_id" =~ ^[a-f0-9]{12,64}$ ]] || fail "convergence-failed" "running Caddy container identity is malformed"
    caddy_count=$((caddy_count + 1)); caddy_container_id="$candidate_id"
  done <<< "$caddy_ids"
  [ "$caddy_count" -eq 1 ] || fail "convergence-failed" "running Caddy identity is ambiguous"
  caddy_labels="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}' "$caddy_container_id" 2>/dev/null)" || fail "convergence-failed" "Caddy Compose labels unavailable"
  [ "$caddy_labels" = "dashboard|caddy" ] || fail "convergence-failed" "Caddy Compose labels are unexpected"
  caddy_mounts="$(docker inspect --format '{{range .Mounts}}{{printf "%s|%s|%s|%t\n" .Type .Name .Destination .RW}}{{end}}' "$caddy_container_id" 2>/dev/null)" || fail "convergence-failed" "Caddy mount evidence unavailable"
  verify_caddy_volume_mount() {
    expected_destination="$1"; expected_volume="$2"; matching_mounts=0
    while IFS= read -r caddy_mount; do
      [ -n "$caddy_mount" ] || continue
      IFS='|' read -r mount_type mount_name mount_destination mount_rw mount_extra <<< "$caddy_mount"
      [ -n "$mount_type" ] && [ -n "$mount_destination" ] && [ -n "$mount_rw" ] && [ -z "$mount_extra" ] || fail "convergence-failed" "Caddy mount evidence malformed"
      if [ "$mount_destination" = "$expected_destination" ]; then
        [ "$mount_type" = "volume" ] && [ "$mount_rw" = "true" ] && [ -n "$mount_name" ] || fail "convergence-failed" "Caddy volume mount is unexpected"
        validate_safe_identity "$mount_name" || fail "convergence-failed" "Caddy volume identity is malformed"
        volume_labels="$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}|{{index .Labels "com.docker.compose.volume"}}' "$mount_name" 2>/dev/null)" || fail "convergence-failed" "Caddy volume labels unavailable"
        [ "$volume_labels" = "dashboard|$expected_volume" ] || fail "convergence-failed" "Caddy volume labels are unexpected"
        matching_mounts=$((matching_mounts + 1))
      fi
    done <<< "$caddy_mounts"
    [ "$matching_mounts" -eq 1 ] || fail "convergence-failed" "Caddy volume mount is missing or ambiguous"
  }
  verify_caddy_volume_mount /data caddy_data
  verify_caddy_volume_mount /config caddy_config
  printf "%s\n" "evidence=persistent-state:dashboard-data=/data,bind,writable,canonical,uidgid=1000:1000,mode=0700;caddy-data=/data,volume,writable,labels=dashboard/caddy_data;caddy-config=/config,volume,writable,labels=dashboard/caddy_config"
}
`,
  // The deploy chowns the data directory and both PEMs to ${DASHBOARD_RUNTIME_UID}:${DASHBOARD_RUNTIME_GID}, but compose names the
  // user (`user: node`). A service that cannot read a secret may run on defaults and still pass its healthcheck, so
  // prove the pair inside the recreated container. The observed pair is printed only after it matches a strict
  // digits-only shape, so remote output never reaches the failure detail unvalidated.
  String.raw`
verify_dashboard_runtime_user() {
  runtime_uid="$(docker compose exec -T dashboard id -u 2>/dev/null)" || fail "convergence-failed" "dashboard runtime uid lookup failed"
  runtime_gid="$(docker compose exec -T dashboard id -g 2>/dev/null)" || fail "convergence-failed" "dashboard runtime gid lookup failed"
  [[ "$runtime_uid" =~ ^(0|[1-9][0-9]{0,9})$ ]] && [[ "$runtime_gid" =~ ^(0|[1-9][0-9]{0,9})$ ]] || fail "convergence-failed" "dashboard runtime user is malformed"
  if [ "$runtime_uid" != "${DASHBOARD_RUNTIME_UID}" ] || [ "$runtime_gid" != "${DASHBOARD_RUNTIME_GID}" ]; then
    printf "%s\n" "failure=convergence-failed"
    printf "%s\n" "detail=dashboard runtime user is $runtime_uid:$runtime_gid, expected ${DASHBOARD_RUNTIME_UID}:${DASHBOARD_RUNTIME_GID}"
    printf "%s\n" "dashboard runtime user is $runtime_uid:$runtime_gid" >&2
    exit 1
  fi
  printf "%s\n" "evidence=runtime-user:uid=$runtime_uid;gid=$runtime_gid"
}
`,
  `
capture_prune() {
  prune_output="$(docker image prune -af 2>/dev/null)" || fail "prune-failed" "unused-image prune failed"
  reclaimed_text=""; eligible_images=0
  while IFS= read -r prune_line; do
    case "$prune_line" in
      "Total reclaimed space: "*) reclaimed_text="\${prune_line#Total reclaimed space: }" ;;
      "deleted: "*) eligible_images=$((eligible_images + 1)) ;;
      ""|"Deleted Images:"|"untagged: "*) ;;
      *) ;;
    esac
  done <<< "$prune_output"
  [ -n "$reclaimed_text" ] || fail "prune-failed" "unused-image prune result malformed"
  reclaimed_text="\${reclaimed_text%% *}"
  reclaimed_bytes="$(human_bytes "$reclaimed_text")" || fail "prune-failed" "unused-image prune result malformed"
  printf "%s\n" "evidence=prune:reclaimed-bytes=$reclaimed_bytes;eligible-images=$eligible_images;protected-containers=$protected_container_count"
}
`,
  String.raw`
verify_repo_digest_output() {
  repo_digest_output="$1"; expected_repository="$2"; expected_digest="$3"
  expected_repo_digest="$expected_repository@$expected_digest"; repo_digest_matches=0
  while IFS= read -r repo_digest; do
    [ -n "$repo_digest" ] || continue
    [[ "$repo_digest" =~ ^[a-z0-9][a-z0-9._/:+-]*@sha256:[0-9a-f]{64}$ ]] || return 1
    [ "$repo_digest" = "$expected_repo_digest" ] && repo_digest_matches=$((repo_digest_matches + 1))
  done <<< "$repo_digest_output"
  [ "$repo_digest_matches" -eq 1 ]
}
verify_image_exact() {
  expected_repository="$1"; expected_digest="$2"
  canonical_image_ref="$expected_repository@$expected_digest"
  image_repo_digests="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$canonical_image_ref" 2>/dev/null)" || return 1
  verify_repo_digest_output "$image_repo_digests" "$expected_repository" "$expected_digest"
}
validate_final_file_path() {
  path="$1"; label="$2"
  if [ -L "$path" ] || { [ -e "$path" ] && [ ! -f "$path" ]; }; then fail "unsafe-path" "$label final path is unsafe"; fi
  if [ -e "$path" ]; then
    canonical_path="$(realpath -e -- "$path" 2>/dev/null)" || fail "unsafe-path" "$label final path canonicalization failed"
    [ "$canonical_path" = "$path" ] || fail "unsafe-path" "$label final path is not canonical"
  fi
}
validate_parent_directory() {
  path="$1"; label="$2"
  [ -e "$path" ] || return 0
  [ -d "$path" ] && [ ! -L "$path" ] || fail "unsafe-path" "$label parent directory is unsafe"
  canonical_path="$(realpath -e -- "$path" 2>/dev/null)" || fail "unsafe-path" "$label parent directory canonicalization failed"
  [ "$canonical_path" = "$path" ] || fail "unsafe-path" "$label parent directory is not canonical"
  parent_stat="$(stat -c "%u:%g:%a:%F" -- "$path" 2>/dev/null)" || fail "unsafe-path" "$label parent directory stat failed"
  IFS=':' read -r parent_uid parent_gid parent_mode parent_type parent_extra <<< "$parent_stat"
  [ "$parent_uid:$parent_gid" = "$ROOT_OWNER" ] || fail "unsafe-path" "$label parent directory ownership is unsafe"
  [[ "$parent_mode" =~ ^[0-7]{3,4}$ ]] || fail "unsafe-path" "$label parent directory mode is malformed"
  (( (8#$parent_mode & 8#22) == 0 )) || fail "unsafe-path" "$label parent directory is writable by group or world"
}
publish_active_file() {
  source_path="$1"; destination_path="$2"; label="$3"; destination_parent="$(dirname "$destination_path")"
  validate_parent_directory "$destination_parent" "$label"
  validate_final_file_path "$destination_path" "$label"
  publication_tmp="$(mktemp -- "$destination_parent/.dashboard-deploy.XXXXXX" 2>/dev/null)" || fail "unsafe-path" "$label temporary file creation failed"
  case "$label" in
    env) install -m 0600 -o 0 -g 0 "$source_path" "$publication_tmp" >/dev/null 2>&1 || fail "unsafe-path" "environment publication failed" ;;
    caddyfile) install -m 0644 -o 0 -g 0 "$source_path" "$publication_tmp" >/dev/null 2>&1 || fail "unsafe-path" "Caddyfile publication failed" ;;
    pem) install -m 0600 -o 1000 -g 1000 "$source_path" "$publication_tmp" >/dev/null 2>&1 || fail "unsafe-path" "GitHub App key publication failed" ;;
    fro-bot-pem) install -m 0600 -o 1000 -g 1000 "$source_path" "$publication_tmp" >/dev/null 2>&1 || fail "unsafe-path" "Fro Bot App key publication failed" ;;
    compose) install -m 0644 -o 0 -g 0 "$source_path" "$publication_tmp" >/dev/null 2>&1 || fail "unsafe-path" "compose publication failed" ;;
    *) fail "unsafe-path" "unknown active file" ;;
  esac
  [ -f "$publication_tmp" ] && [ ! -L "$publication_tmp" ] || fail "unsafe-path" "$label temporary file is unsafe"
  mv -f "$publication_tmp" "$destination_path" >/dev/null 2>&1 || fail "unsafe-path" "$label replacement failed"
  publication_tmp=""
  validate_final_file_path "$destination_path" "$label"
  case "$label" in
    env) expected_stat="0:0:600:regular file" ;;
    caddyfile|compose) expected_stat="0:0:644:regular file" ;;
    pem|fro-bot-pem) expected_stat="1000:1000:600:regular file" ;;
    *) fail "unsafe-path" "unknown active file" ;;
  esac
  actual_stat="$(stat -c "%u:%g:%a:%F" -- "$destination_path" 2>/dev/null)" || fail "unsafe-path" "$label readback failed"
  [ "$actual_stat" = "$expected_stat" ] || fail "unsafe-path" "$label ownership or mode is unsafe"
  printf "%s\n" "evidence=active-state:published=$label"
}
`,
  'validate_dashboard_path "$DASHBOARD_ROOT" root',
  'validate_dashboard_path "$DASHBOARD_CONFIG_DIR" config',
  'validate_dashboard_path "$DASHBOARD_DATA_DIR" data',
  'mark_stage baseline-evidence',
  'capture_storage_records baseline',
  'capture_docker_df baseline',
  'capture_container_inventory baseline',
  'capture_active_state baseline',
  'prior_dashboard_digest="$running_digest"',
  'mark_stage prune-started',
  'capture_prune',
  'mark_stage prune-complete',
  'mark_stage post-prune-capacity',
  'capture_storage_records post-prune',
  'capture_docker_df post-prune',
  'capture_container_inventory post-prune',
  'capture_active_state post-prune',
  '[ "$storage_min_free" -ge "$MIN_FREE_BYTES" ] || fail "low-headroom" "post-prune free space is below the minimum"',
  'printf "%s\n" "evidence=capacity:post-prune:free-bytes=$storage_min_free"',
  String.raw`
required_images_file="$stage/required-images"
: > "$required_images_file" || fail "acquisition-mismatch" "staged image record creation failed"
staged_images_output="$(docker compose --project-directory "$stage" --file "$stage/compose" --env-file "$stage/env" config --images 2>/dev/null)" || fail "acquisition-mismatch" "staged Compose image enumeration failed"
staged_image_count=0; dashboard_image_count=0
while IFS= read -r staged_image; do
  [ -n "$staged_image" ] || fail "acquisition-mismatch" "staged Compose image identity is empty"
  [[ "$staged_image" =~ ^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$ ]] || fail "acquisition-mismatch" "staged Compose image identity is malformed"
  image_name="$(printf '%s\n' "$staged_image" | cut -d@ -f1)"
  staged_digest="$(printf '%s\n' "$staged_image" | cut -d@ -f2)"
  staged_repository="$(printf '%s\n' "$image_name" | sed -E 's/:[A-Za-z0-9._-]+$//')"
  staged_identity="$staged_repository@$staged_digest"
  if grep -Fqx -- "$staged_identity" "$required_images_file"; then fail "acquisition-mismatch" "duplicate staged image identity"; fi
  printf '%s\t%s\t%s\n' "$staged_repository" "$staged_digest" "$staged_image" >> "$required_images_file" || fail "acquisition-mismatch" "staged image record write failed"
  staged_image_count=$((staged_image_count + 1))
  if [ "$staged_repository" = "ghcr.io/fro-bot/dashboard" ]; then
    dashboard_image_count=$((dashboard_image_count + 1))
    [ "$staged_digest" = "$expected_dashboard_digest" ] || fail "acquisition-mismatch" "staged dashboard digest is unexpected"
  fi
done <<< "$staged_images_output"
[ "$staged_image_count" -gt 0 ] || fail "acquisition-mismatch" "staged Compose image set is empty"
[ "$dashboard_image_count" -eq 1 ] || fail "acquisition-mismatch" "staged dashboard image identity is missing or ambiguous"
mark_stage image-acquisition
all_images_cached=1
while IFS="$(printf '\t')" read -r expected_repository expected_digest image_ref; do
  [ -n "$image_ref" ] || fail "acquisition-mismatch" "staged image record is malformed"
  if ! verify_image_exact "$expected_repository" "$expected_digest"; then all_images_cached=0; fi
done < "$required_images_file"
if [ "$all_images_cached" -eq 1 ]; then
  printf '%s\n' 'evidence=acquisition:mode=cache'
elif docker compose --project-directory "$stage" --file "$stage/compose" --env-file "$stage/env" pull >/dev/null 2>&1; then
  printf '%s\n' 'evidence=acquisition:mode=pull'
else
  printf '%s\n' 'evidence=acquisition:mode=cache-fallback'
fi
while IFS="$(printf '\t')" read -r expected_repository expected_digest image_ref; do
  [ -n "$image_ref" ] || fail "acquisition-mismatch" "staged image record is malformed"
  verify_image_exact "$expected_repository" "$expected_digest" || fail "acquisition-mismatch" "staged image digest verification failed"
  printf '%s\n' "evidence=image-verified:$expected_repository@$expected_digest"
done < "$required_images_file"
mark_stage post-acquisition-capacity
capture_storage_records post-acquisition
printf '%s\n' "evidence=capacity:post-acquisition:free-bytes=$storage_min_free"
[ "$storage_min_free" -ge "$MIN_FREE_BYTES" ] || fail "low-headroom" "post-acquisition free space is below the minimum"
`,
  'validate_final_file_path "$DASHBOARD_ENV_PATH" env',
  'validate_final_file_path "$DASHBOARD_CADDYFILE_PATH" caddyfile',
  'validate_final_file_path "$DASHBOARD_APP_KEY_PATH" pem',
  'validate_final_file_path "$DASHBOARD_FRO_BOT_APP_KEY_PATH" fro-bot-pem',
  'validate_final_file_path "$DASHBOARD_COMPOSE_PATH" compose',
  'validate_final_file_path "$DASHBOARD_LEGACY_OVERRIDE_PATH" legacy-override',
  'validate_parent_directory "$(dirname "$DASHBOARD_ROOT")" dashboard-parent',
  'validate_parent_directory "$DASHBOARD_ROOT" root',
  'validate_parent_directory "$DASHBOARD_CONFIG_DIR" config',
  'mark_stage active-state-mutation',
  'if [ -L "$DASHBOARD_ROOT" ] || { [ -e "$DASHBOARD_ROOT" ] && [ ! -d "$DASHBOARD_ROOT" ]; }; then fail "unsafe-path" "dashboard root is unsafe"; fi',
  'if [ -L "$DASHBOARD_CONFIG_DIR" ] || { [ -e "$DASHBOARD_CONFIG_DIR" ] && [ ! -d "$DASHBOARD_CONFIG_DIR" ]; }; then fail "unsafe-path" "dashboard config is unsafe"; fi',
  'install -d -m 0755 -o 0 -g 0 "$DASHBOARD_ROOT" >/dev/null 2>&1 || fail "unsafe-path" "dashboard root creation failed"',
  'install -d -m 0755 -o 0 -g 0 "$DASHBOARD_CONFIG_DIR" >/dev/null 2>&1 || fail "unsafe-path" "dashboard config creation failed"',
  'chown 0:0 "$DASHBOARD_ROOT" "$DASHBOARD_CONFIG_DIR" >/dev/null 2>&1 || fail "unsafe-path" "dashboard root ownership failed"',
  '[ "$(realpath -e "$DASHBOARD_ROOT" 2>/dev/null)" = "$DASHBOARD_ROOT" ] || fail "unsafe-path" "dashboard root is not canonical"',
  '[ "$(realpath -e "$DASHBOARD_CONFIG_DIR" 2>/dev/null)" = "$DASHBOARD_CONFIG_DIR" ] || fail "unsafe-path" "dashboard config is not canonical"',
  'if [ -L "$DASHBOARD_DATA_DIR" ] || { [ -e "$DASHBOARD_DATA_DIR" ] && [ ! -d "$DASHBOARD_DATA_DIR" ]; }; then fail "unsafe-path" "dashboard data is unsafe"; fi',
  'install -d -m 0700 -o 1000 -g 1000 "$DASHBOARD_DATA_DIR" >/dev/null 2>&1 || fail "unsafe-path" "dashboard data creation failed"',
  'chown -R 1000:1000 "$DASHBOARD_DATA_DIR" >/dev/null 2>&1 || fail "unsafe-path" "dashboard data ownership failed"',
  'chmod 0700 "$DASHBOARD_DATA_DIR" >/dev/null 2>&1 || fail "unsafe-path" "dashboard data mode failed"',
  '[ -d "$DASHBOARD_DATA_DIR" ] && [ ! -L "$DASHBOARD_DATA_DIR" ] && [ "$(realpath -e "$DASHBOARD_DATA_DIR" 2>/dev/null)" = "$DASHBOARD_DATA_DIR" ] || fail "unsafe-path" "dashboard data is not canonical"',
  'publish_active_file "$stage/env" "$DASHBOARD_ENV_PATH" env',
  'publish_active_file "$stage/caddyfile" "$DASHBOARD_CADDYFILE_PATH" caddyfile',
  'publish_active_file "$stage/github-app.pem" "$DASHBOARD_APP_KEY_PATH" pem',
  'publish_active_file "$stage/fro-bot-app.pem" "$DASHBOARD_FRO_BOT_APP_KEY_PATH" fro-bot-pem',
  'publish_active_file "$stage/compose" "$DASHBOARD_COMPOSE_PATH" compose',
  'rm -f -- "$DASHBOARD_LEGACY_OVERRIDE_PATH" >/dev/null 2>&1 || fail "unsafe-path" "legacy override removal failed"',
  'mark_stage active-state-written',
  'cd "$DASHBOARD_ROOT" || fail "convergence-failed" "dashboard directory change failed"',
  // Each PEM is replaced atomically and a single-file bind mount keeps the old inode, so the container is always recreated to pick up the published keys.
  'docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 dashboard >/dev/null 2>&1 || fail "convergence-failed" "dashboard convergence failed"',
  'dashboard_container_id="$(docker compose ps --no-trunc -q dashboard 2>/dev/null)" || fail "convergence-failed" "dashboard container lookup failed"',
  '[[ "$dashboard_container_id" =~ ^[a-f0-9]{12,64}$ ]] || fail "convergence-failed" "dashboard container identity is malformed"',
  'dashboard_image_sha="$(docker inspect --format \'{{.Image}}\' "$dashboard_container_id" 2>/dev/null)" || fail "convergence-failed" "dashboard image lookup failed"',
  '[ -n "$dashboard_image_sha" ] || fail "convergence-failed" "dashboard image identity is missing"',
  'dashboard_repo_digests="$(docker inspect --format \'{{range .RepoDigests}}{{println .}}{{end}}\' "$dashboard_image_sha" 2>/dev/null)" || fail "convergence-failed" "dashboard digest lookup failed"',
  'verify_repo_digest_output "$dashboard_repo_digests" ghcr.io/fro-bot/dashboard "$expected_dashboard_digest" || fail "convergence-failed" "dashboard digest verification failed"',
  'printf "%s\n" "evidence=runtime-digest:$expected_dashboard_digest"',
  'running_health="$(docker inspect --format \'{{.State.Health.Status}}\' "$dashboard_container_id" 2>/dev/null)" || fail "convergence-failed" "dashboard health lookup failed"',
  '[ "$running_health" = healthy ] || fail "convergence-failed" "dashboard health verification failed"',
  'printf "%s\n" "evidence=health:$running_health"',
  'verify_dashboard_runtime_user',
  'docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 caddy >/dev/null 2>&1 || fail "convergence-failed" "Caddy convergence failed"',
  'mark_stage runtime-converged',
  'mark_stage post-convergence-evidence',
  'capture_storage_records post-convergence',
  'printf "%s\n" "evidence=capacity:post-convergence:free-bytes=$storage_min_free"',
  '[ "$storage_min_free" -ge "$MIN_FREE_BYTES" ] || fail "low-headroom" "post-convergence free space is below the minimum"',
  'capture_docker_df post-convergence',
  'capture_container_inventory post-convergence',
  'capture_active_state post-convergence',
  '[ "$active_compose_digest" = "$expected_dashboard_digest" ] || fail "convergence-failed" "active Compose dashboard digest verification failed"',
  '[ "$running_dashboard_id" = "$dashboard_container_id" ] || fail "convergence-failed" "running dashboard container differs from Compose readback"',
  '[ "$running_digest" = "$expected_dashboard_digest" ] || fail "convergence-failed" "running dashboard digest verification failed"',
  '[ "$running_health" = healthy ] || fail "convergence-failed" "running dashboard health verification failed"',
  'verify_persistent_state "$dashboard_container_id"',
  String.raw`if [ -n "$prior_dashboard_digest" ]; then verify_image_exact ghcr.io/fro-bot/dashboard "$prior_dashboard_digest" || fail "convergence-failed" "prior dashboard image is not locally inspectable"; printf "%s\n" "evidence=prior-dashboard:post-convergence:digest=$prior_dashboard_digest;local-inspectable=true"; else printf "%s\n" 'evidence=prior-dashboard:post-convergence:absent'; fi`,
  'mark_stage complete',
]

const remoteLockedChildProgram = [...remoteCommonSetupLines, ...remoteLockedBodyLines].join('\n')

export const REMOTE_TRANSACTION_TEST_PROGRAM = [
  ...remoteCommonSetupLines,
  ...remotePreLockLines,
  ...remoteLockedBodyLines,
].join('\n')
export const REMOTE_TRANSACTION_PROGRAM = [
  ...remoteCommonSetupLines,
  ...remotePreLockLines,
  'set +e',
  `flock -w ${REMOTE_LOCK_WAIT_SECONDS} -E 75 "$LOCK_PATH" /bin/bash -c ${shellQuote(remoteLockedChildProgram)}`,
  'flock_exit=$?',
  'set -e',
  String.raw`if [ "$flock_exit" -eq 75 ]; then mark_stage lock-contention; printf "%s\n" "failure=lock-contention"; exit 75; fi`,
  'exit "$flock_exit"',
].join('\n')

export const REMOTE_PAYLOAD_PROTOCOL_VERSION = 2 as const

export const REMOTE_PAYLOAD_FIELD_LIMITS = {
  env: 64 * 1024,
  compose: 512 * 1024,
  caddyfile: 64 * 1024,
  github_app_key: 128 * 1024,
  fro_bot_app_key: 128 * 1024,
  expected_dashboard_digest: 71,
} as const

export const REMOTE_PAYLOAD_MAX_BYTES = 917504

export interface RemoteSshCommandOptions {
  host: string
  keyPath?: string
  remoteTimeoutSeconds?: number
  remoteKillAfterSeconds?: number
}

export interface RemoteProcess {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  stdin?: {
    write: (data: Uint8Array) => void | Promise<void>
    end: () => void | Promise<void>
  }
  exited: Promise<number>
  kill: (signal: 'SIGTERM' | 'SIGKILL') => void
}

export interface RemoteSpawnOptions {
  env: Readonly<Record<string, string>>
  stdout: 'pipe'
  stderr: 'pipe'
  stdin: 'pipe'
}

export type RemoteSpawnFn = (command: string[], options: RemoteSpawnOptions) => RemoteProcess

export interface RemoteTransactionOptions {
  host: string
  payload: RemoteDeployPayload
  /** Environment for the local SSH client process; passed through unchanged. */
  env: Readonly<Record<string, string>>
  spawn: RemoteSpawnFn
  keyPath?: string
  remoteTimeoutSeconds?: number
  remoteKillAfterSeconds?: number
  /** Caller-side watchdog duration. Production defaults to the remote deadline plus margin. */
  callerWatchdogMs?: number
  /** Grace period between caller-side TERM and KILL escalation. */
  callerKillGraceMs?: number
  /** Bounded grace period to reap the SSH process after SIGKILL. */
  callerReapGraceMs?: number
  /** Injectable timer seam for deterministic lifecycle tests. */
  setTimeoutFn?: (callback: () => void, delayMs: number) => unknown
  /** Injectable timer cleanup seam paired with setTimeoutFn. */
  clearTimeoutFn?: (handle: unknown) => void
}

export type RemoteTransactionStage =
  | 'starting'
  | 'remote-transaction-started'
  | 'lock-contention'
  | 'lock-acquired'
  | 'payload-decoded'
  | 'baseline-evidence'
  | 'prune-started'
  | 'prune-complete'
  | 'post-prune-capacity'
  | 'post-acquisition-capacity'
  | 'active-state-mutation'
  | 'image-acquisition'
  | 'active-state-written'
  | 'runtime-converged'
  | 'post-convergence-evidence'
  | 'complete'

export interface RemoteTransactionResult {
  stage: RemoteTransactionStage
  evidence: readonly string[]
}

export type RemoteFailureCode =
  | 'storage-evidence-malformed'
  | 'prune-failed'
  | 'low-headroom'
  | 'acquisition-mismatch'
  | 'unsafe-path'
  | 'convergence-failed'
  | 'payload-malformed'
  | 'lock-contention'
  | 'transaction-failed'
  | 'transaction-timeout'

const ALLOWED_FAILURE_CODES = new Set<RemoteFailureCode>([
  'storage-evidence-malformed',
  'prune-failed',
  'low-headroom',
  'acquisition-mismatch',
  'unsafe-path',
  'convergence-failed',
  'payload-malformed',
  'lock-contention',
  'transaction-failed',
  'transaction-timeout',
])

export class RemoteTransactionError extends Error {
  readonly stage: RemoteTransactionStage
  readonly exitCode?: number
  readonly reason: string
  readonly failureCode?: RemoteFailureCode

  constructor(stage: RemoteTransactionStage, reason: string, exitCode?: number, failureCode?: RemoteFailureCode) {
    const exitSuffix = exitCode === undefined ? '' : ` (exit code ${exitCode})`
    const codeSuffix = failureCode === undefined ? '' : ` [${failureCode}]`
    super(`Remote dashboard deploy failed at ${stage}${exitSuffix}${codeSuffix}: ${reason}`)
    this.name = 'RemoteTransactionError'
    this.stage = stage
    this.exitCode = exitCode
    this.reason = failureCode === undefined ? reason : `${failureCode}: ${reason}`
    this.failureCode = failureCode
  }
}

const HOST_RE = /^[a-z0-9][a-z0-9.-]*$/i

const validateDeadlineValue = (value: number, label: string): void => {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${label}`)
}

const validateTimeoutConfiguration = (
  options: RemoteTransactionOptions,
): {
  remoteTimeoutSeconds: number
  remoteKillAfterSeconds: number
  watchdogMs: number
  killGraceMs: number
  reapGraceMs: number
} => {
  const remoteTimeoutSeconds = options.remoteTimeoutSeconds ?? REMOTE_TRANSACTION_TIMEOUT_SECONDS
  const remoteKillAfterSeconds = options.remoteKillAfterSeconds ?? REMOTE_TRANSACTION_KILL_AFTER_SECONDS
  const watchdogMs = options.callerWatchdogMs ?? REMOTE_CALLER_WATCHDOG_SECONDS * 1000
  const killGraceMs = options.callerKillGraceMs ?? REMOTE_CALLER_KILL_GRACE_MS
  const reapGraceMs = options.callerReapGraceMs ?? REMOTE_CALLER_REAP_GRACE_MS

  validateDeadlineValue(remoteTimeoutSeconds, 'remote timeout')
  validateDeadlineValue(remoteKillAfterSeconds, 'remote kill-after')
  validateDeadlineValue(watchdogMs, 'caller watchdog')
  validateDeadlineValue(killGraceMs, 'caller kill grace')
  validateDeadlineValue(reapGraceMs, 'caller reap grace')

  const minimumWatchdogMs =
    (REMOTE_SSH_CONNECT_TIMEOUT_SECONDS +
      remoteTimeoutSeconds +
      remoteKillAfterSeconds +
      REMOTE_CALLER_DRAIN_MARGIN_SECONDS) *
    1000
  if (watchdogMs <= minimumWatchdogMs) {
    throw new Error(
      `Invalid caller watchdog: must exceed ${minimumWatchdogMs}ms for SSH connect, remote timeout, kill-after, and drain margin`,
    )
  }

  return {remoteTimeoutSeconds, remoteKillAfterSeconds, watchdogMs, killGraceMs, reapGraceMs}
}

let certControlPath: string | undefined

/**
 * Routes every ssh of a certificate run through one master socket (a private path the caller made), and returns what
 * undoes it. An operator certificate lives 5 minutes and a transaction can run 16, so a command that had to log in again
 * after the first 5 minutes would fail; the master is opened first with `buildCertMasterCommand` and every later command
 * reuses it.
 */
export function useCertControlPath(path: string | undefined): () => void {
  const previous = certControlPath
  certControlPath = path
  return () => {
    certControlPath = previous
  }
}

/** A certificate run shares the one master when there is one, and otherwise is one connection per command: no master, whatever else is configured. */
const certTransportArgs = (): string[] => {
  if (!certModeActive()) return []
  return certControlPath === undefined
    ? ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']
    : [
        '-o',
        'ControlMaster=auto',
        '-o',
        `ControlPath=${certControlPath}`,
        // Only matters if the master has gone and this command has to start one: it then outlives the idle gaps too.
        '-o',
        `ControlPersist=${certControlPersist('15m')}`,
      ]
}

/** Opens the authenticated master and returns once it is up (`-N -f`): the one login of a certificate run. */
export function buildCertMasterCommand(options: {host: string; keyPath?: string; controlPath: string}): string[] {
  if (!HOST_RE.test(options.host)) {
    throw new Error('Invalid dashboard deploy host')
  }
  return [
    'ssh',
    ...sshIdentityArgs(options.keyPath),
    '-o',
    'ControlMaster=yes',
    '-o',
    `ControlPath=${options.controlPath}`,
    '-o',
    `ControlPersist=${certControlPersist('15m')}`,
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${REMOTE_SSH_CONNECT_TIMEOUT_SECONDS}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'StrictHostKeyChecking=yes',
    '-N',
    '-f',
    `root@${options.host}`,
  ]
}

/** `ssh -O exit` through the master's socket: it opens no connection of its own. */
export function buildCertMasterExitCommand(options: {host: string; keyPath?: string; controlPath: string}): string[] {
  if (!HOST_RE.test(options.host)) {
    throw new Error('Invalid dashboard deploy host')
  }
  return [
    'ssh',
    ...sshIdentityArgs(options.keyPath),
    '-o',
    `ControlPath=${options.controlPath}`,
    '-o',
    'StrictHostKeyChecking=yes',
    '-O',
    'exit',
    `root@${options.host}`,
  ]
}

export function buildRemoteSshCommand(options: RemoteSshCommandOptions): string[] {
  if (!HOST_RE.test(options.host)) {
    throw new Error('Invalid dashboard deploy host')
  }

  const remoteTimeoutSeconds = options.remoteTimeoutSeconds ?? REMOTE_TRANSACTION_TIMEOUT_SECONDS
  const remoteKillAfterSeconds = options.remoteKillAfterSeconds ?? REMOTE_TRANSACTION_KILL_AFTER_SECONDS
  validateDeadlineValue(remoteTimeoutSeconds, 'remote timeout')
  validateDeadlineValue(remoteKillAfterSeconds, 'remote kill-after')
  const remoteTimeoutInvocation = `/usr/bin/timeout --signal=TERM --kill-after=${remoteKillAfterSeconds}s ${remoteTimeoutSeconds}s /usr/bin/env -i PATH=${REMOTE_COMMAND_PATH} HOME=/root DOCKER_CONTEXT=default DOCKER_HOST=unix:///var/run/docker.sock /bin/bash -c ${shellQuote(REMOTE_TRANSACTION_PROGRAM)}`
  // GNU timeout reports 124 for its normal deadline and 137 after kill-after. It cannot
  // distinguish a child that independently exits 137, so the fixed wrapper conservatively
  // reserves both statuses for transaction-timeout.
  const remoteProgram = String.raw`set +e; ${remoteTimeoutInvocation}; timeout_exit=$?; set -e; if [ "$timeout_exit" -eq 124 ] || [ "$timeout_exit" -eq 137 ]; then printf "%s\n" "failure=transaction-timeout"; exit 124; fi; exit "$timeout_exit"`

  return [
    'ssh',
    ...sshIdentityArgs(options.keyPath),
    ...certTransportArgs(),
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${REMOTE_SSH_CONNECT_TIMEOUT_SECONDS}`,
    '-o',
    'StrictHostKeyChecking=yes',
    `root@${options.host}`,
    remoteProgram,
  ]
}

/**
 * One plain command on the host, as root: the same host-key and batch settings as the transaction, plus a liveness
 * check (three missed 15-second probes end the connection). It carries the CA trust reconcile, which sends its script
 * on stdin. One connection per call.
 */
export function buildPlainSshCommand(options: {host: string; keyPath?: string; command: string}): string[] {
  if (!HOST_RE.test(options.host)) {
    throw new Error('Invalid dashboard deploy host')
  }
  return [
    'ssh',
    ...sshIdentityArgs(options.keyPath),
    ...certTransportArgs(),
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${REMOTE_SSH_CONNECT_TIMEOUT_SECONDS}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'StrictHostKeyChecking=yes',
    `root@${options.host}`,
    options.command,
  ]
}

const settle = async <T>(promise: Promise<T>): Promise<{value?: T; error?: unknown}> => {
  try {
    return {value: await promise}
  } catch (error) {
    return {error}
  }
}

const readOutput = async (
  stream: ReadableStream<Uint8Array>,
  onChunk?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<string> => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let output = ''
  let abortListener: (() => void) | undefined
  let cancelled = false

  try {
    const cancellation = signal
      ? new Promise<void>(resolve => {
          abortListener = () => {
            cancelled = true
            reader.cancel().catch(() => undefined)
            resolve()
          }
          if (signal.aborted) abortListener()
          else signal.addEventListener('abort', abortListener, {once: true})
        })
      : undefined

    while (true) {
      const result = cancellation
        ? await Promise.race([reader.read(), cancellation.then(() => ({done: true as const, value: undefined}))])
        : await reader.read()
      if (result.done) break
      const chunk = decoder.decode(result.value, {stream: true})
      output += chunk
      onChunk?.(chunk)
    }
  } finally {
    if (abortListener && signal) signal.removeEventListener('abort', abortListener)
    if (cancelled) reader.cancel().catch(() => undefined)
    try {
      reader.releaseLock()
    } catch {
      // The stream implementation may already have released the reader during cancellation.
    }
  }
  const finalChunk = decoder.decode()
  if (finalChunk) {
    output += finalChunk
    onChunk?.(finalChunk)
  }
  return output
}

const ALLOWED_STAGES = new Set<string>([
  'remote-transaction-started',
  'lock-contention',
  'lock-acquired',
  'payload-decoded',
  'baseline-evidence',
  'prune-started',
  'prune-complete',
  'post-prune-capacity',
  'post-acquisition-capacity',
  'active-state-mutation',
  'image-acquisition',
  'active-state-written',
  'runtime-converged',
  'post-convergence-evidence',
  'complete',
])

const stageFromOutput = (stdout: string): RemoteTransactionStage => {
  let stage: RemoteTransactionStage = 'starting'
  for (const line of stdout.split('\n')) {
    const candidate = line.startsWith('stage=') ? line.slice('stage='.length) : ''
    if (ALLOWED_STAGES.has(candidate)) stage = candidate as RemoteTransactionStage
  }
  return stage
}

const failureCodeFromOutput = (stdout: string): RemoteFailureCode | undefined => {
  let failureCode: RemoteFailureCode | undefined
  for (const line of stdout.split('\n')) {
    if (!/^failure=[a-z0-9]+(?:-[a-z0-9]+)+$/.test(line)) continue
    const candidate = line.slice('failure='.length) as RemoteFailureCode
    if (ALLOWED_FAILURE_CODES.has(candidate)) failureCode = candidate
  }
  return failureCode
}

const failureDetailFromOutput = (stdout: string): string | undefined => {
  let failureDetail: string | undefined
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('detail=') || line.length === 'detail='.length) continue
    failureDetail = line.slice('detail='.length)
  }
  return failureDetail
}

const isAllowedEvidenceLine = (line: string): boolean => {
  const candidate = line.startsWith('stage=') ? line.slice('stage='.length) : ''
  if (ALLOWED_STAGES.has(candidate)) return true
  if (/^evidence=active-path:(?:root|config|data):(?:absent|present)$/.test(line)) return true
  if (
    /^evidence=storage:(?:baseline|post-prune|post-acquisition|post-convergence):probe=[\w./:@+=,-]+;mount=[\w./:@+=,-]+;source=[\w./:@+=,-]+;fstype=[\w./:@+=,-]+;free-bytes=\d+$/.test(
      line,
    )
  ) {
    return true
  }
  if (
    /^evidence=docker-df:(?:baseline|post-prune|post-acquisition|post-convergence):type=[A-Za-z][A-Za-z-]*;count=\d+;active=\d+;size-bytes=\d+;reclaimable-bytes=\d+$/.test(
      line,
    )
  ) {
    return true
  }
  if (/^evidence=container-inventory:(?:baseline|post-prune|post-acquisition|post-convergence):count=\d+$/.test(line))
    return true
  if (
    /^evidence=protected-image:(?:baseline|post-prune|post-acquisition|post-convergence):ref=[a-z0-9][a-z0-9._/@:+-]*;count=\d+$/.test(
      line,
    )
  )
    return true
  if (
    /^evidence=active-compose:(?:baseline|post-prune|post-acquisition|post-convergence):(?:absent|ref=ghcr\.io\/fro-bot\/dashboard(?::[\w.-]+)?@sha256:[a-f0-9]{64};digest=sha256:[a-f0-9]{64})$/.test(
      line,
    )
  ) {
    return true
  }
  if (
    /^evidence=running-dashboard:(?:baseline|post-prune|post-acquisition|post-convergence):(?:absent|unavailable|digest=sha256:[a-f0-9]{64};health=(?:healthy|unhealthy|starting|unknown))$/.test(
      line,
    )
  ) {
    return true
  }
  if (/^evidence=capacity:(?:post-prune|post-acquisition|post-convergence):free-bytes=\d+$/.test(line)) return true
  if (/^evidence=acquisition:mode=(?:cache|pull|cache-fallback)$/.test(line)) return true
  if (/^evidence=image-verified:[a-z0-9][a-z0-9._/:+-]*@sha256:[a-f0-9]{64}$/.test(line)) return true
  if (/^evidence=active-state:published=(?:env|caddyfile|pem|fro-bot-pem|compose)$/.test(line)) return true
  if (/^evidence=runtime-digest:sha256:[a-f0-9]{64}$/.test(line)) return true
  if (
    /^evidence=persistent-state:dashboard-data=\/data,bind,writable,canonical,uidgid=1000:1000,mode=0700;caddy-data=\/data,volume,writable,labels=dashboard\/caddy_data;caddy-config=\/config,volume,writable,labels=dashboard\/caddy_config$/.test(
      line,
    )
  )
    return true
  if (
    /^evidence=prior-dashboard:post-convergence:(?:absent|digest=sha256:[a-f0-9]{64};local-inspectable=true)$/.test(
      line,
    )
  )
    return true
  if (
    /^evidence=prune:(?:reclaimed-bytes|eligible-images|protected-containers)=\d+(?:;(?:reclaimed-bytes|eligible-images|protected-containers)=\d+)*$/.test(
      line,
    )
  ) {
    return true
  }
  if (/^evidence=runtime-user:uid=\d+;gid=\d+$/.test(line)) return true
  return /^evidence=health:(?:healthy|unhealthy|unknown)$/.test(line)
}

const waitForSettledWithin = async (
  promise: Promise<unknown>,
  timeoutMs: number,
  schedule: (callback: () => void, delayMs: number) => unknown,
  clear: (handle: unknown) => void,
): Promise<boolean> => {
  let timer: unknown
  return new Promise<boolean>(resolve => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clear(timer)
      resolve(value)
    }
    promise.then(
      () => finish(true),
      () => finish(true),
    )
    timer = schedule(() => finish(false), timeoutMs)
  }).finally(() => {
    if (timer !== undefined) clear(timer)
  })
}

export async function runRemoteTransaction(options: RemoteTransactionOptions): Promise<RemoteTransactionResult> {
  const {watchdogMs, killGraceMs, reapGraceMs} = validateTimeoutConfiguration(options)
  const payload = encodeRemotePayload(options.payload)
  const command = buildRemoteSshCommand(options)
  const process = options.spawn(command, {env: options.env, stdout: 'pipe', stderr: 'pipe', stdin: 'pipe'})
  let currentStage: RemoteTransactionStage = 'starting'
  let stdoutSnapshot = ''
  const readerAbortController = new AbortController()
  const schedule = options.setTimeoutFn ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
  const clear = options.clearTimeoutFn ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const stdoutPromise = settle(
    readOutput(
      process.stdout,
      chunk => {
        stdoutSnapshot += chunk
        currentStage = stageFromOutput(stdoutSnapshot)
      },
      readerAbortController.signal,
    ),
  )
  const stderrPromise = settle(readOutput(process.stderr, undefined, readerAbortController.signal))
  const exitPromise = settle(process.exited)

  const lifecyclePromise = (async () => {
    let inputFailure: 'stdin-write' | 'stdin-close' | 'stdin-missing' | undefined
    const stdin = process.stdin
    if (stdin) {
      const writeResult = await Promise.race([
        (async () => {
          try {
            await stdin.write(payload)
            return {kind: 'write' as const, error: undefined}
          } catch (error) {
            return {kind: 'write' as const, error}
          }
        })(),
        exitPromise.then(result => ({kind: 'exit' as const, result})),
      ])

      if (writeResult.kind === 'exit' || writeResult.error) inputFailure = 'stdin-write'

      if (!inputFailure) {
        const closeResult = await Promise.race([
          (async () => {
            try {
              await stdin.end()
              return {kind: 'close' as const, error: undefined}
            } catch (error) {
              return {kind: 'close' as const, error}
            }
          })(),
          exitPromise.then(result => ({kind: 'exit' as const, result})),
        ])

        if (closeResult.kind === 'exit' || closeResult.error) inputFailure = 'stdin-close'
      }
    } else {
      inputFailure = 'stdin-missing'
    }

    const [stdoutResult, stderrResult, exitResult] = await Promise.all([stdoutPromise, stderrPromise, exitPromise])
    return {inputFailure, stdoutResult, stderrResult, exitResult}
  })()

  let watchdogTimer: unknown
  const watchdogPromise = new Promise<{timedOut: true}>(resolve => {
    watchdogTimer = schedule(() => resolve({timedOut: true}), watchdogMs)
  })

  const cancelWatchdog = (): void => {
    if (watchdogTimer !== undefined) {
      clear(watchdogTimer)
      watchdogTimer = undefined
    }
  }

  const outcome = await Promise.race([
    exitPromise.then(result => ({timedOut: false as const, result})),
    watchdogPromise,
  ])
  try {
    cancelWatchdog()
    if (outcome.timedOut) {
      readerAbortController.abort()
      try {
        process.kill('SIGTERM')
      } catch {
        // The process may have exited between the watchdog firing and escalation.
      }
      const exitedAfterTerm = await waitForSettledWithin(exitPromise, killGraceMs, schedule, clear)
      if (!exitedAfterTerm) {
        try {
          process.kill('SIGKILL')
        } catch {
          // Best effort; the bounded reap wait below still returns deterministically.
        }
        await waitForSettledWithin(exitPromise, reapGraceMs, schedule, clear)
      }
      const [stdoutSettled, stderrSettled] = await Promise.all([
        waitForSettledWithin(stdoutPromise, reapGraceMs, schedule, clear),
        waitForSettledWithin(stderrPromise, reapGraceMs, schedule, clear),
      ])
      if (stdoutSettled && stderrSettled) await Promise.all([stdoutPromise, stderrPromise])
      throw new RemoteTransactionError(
        currentStage,
        `caller watchdog timeout after ${watchdogMs}ms`,
        undefined,
        'transaction-timeout',
      )
    }

    const {stdoutResult, stderrResult, exitResult, inputFailure} = await lifecyclePromise
    const stdout = stdoutResult.value ?? ''
    const stage = stageFromOutput(stdout)
    const failureCode = failureCodeFromOutput(stdout)
    const failureDetail = failureDetailFromOutput(stdout)
    const exitCode = exitResult.value
    if (exitCode === 124) {
      throw new RemoteTransactionError(stage, 'transaction timeout', exitCode, 'transaction-timeout')
    }
    if (exitCode !== undefined && exitCode !== 0) {
      throw new RemoteTransactionError(
        stage,
        failureDetail ?? 'remote process exited unsuccessfully',
        exitCode,
        failureCode,
      )
    }
    if (inputFailure) throw new RemoteTransactionError(stage, inputFailure, exitCode, failureCode)
    if (stdoutResult.error || stderrResult.error)
      throw new RemoteTransactionError(stage, 'output drain failed', exitCode, failureCode)
    if (exitResult.error)
      throw new RemoteTransactionError(stage, 'remote process did not report an exit status', exitCode, failureCode)
    if (stage !== 'complete')
      throw new RemoteTransactionError(stage, 'completion marker missing', exitCode, failureCode)

    return {stage, evidence: stdout.split('\n').filter(isAllowedEvidenceLine)}
  } finally {
    cancelWatchdog()
  }
}

export interface RemoteDeployPayload {
  env: string
  compose: string
  caddyfile: string
  githubAppKey: string
  froBotAppKey: string
  expectedDashboardDigest: string
}

type PayloadField = keyof typeof REMOTE_PAYLOAD_FIELD_LIMITS

const PAYLOAD_FIELDS: readonly [PayloadField, keyof RemoteDeployPayload][] = [
  ['env', 'env'],
  ['compose', 'compose'],
  ['caddyfile', 'caddyfile'],
  ['github_app_key', 'githubAppKey'],
  ['fro_bot_app_key', 'froBotAppKey'],
  ['expected_dashboard_digest', 'expectedDashboardDigest'],
]

const DASHBOARD_DIGEST_RE = /^sha256:[0-9a-f]{64}$/

const decodeUtf8 = (bytes: Uint8Array, context: string): string => {
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes)
  } catch {
    throw new Error(`Malformed remote deploy payload: invalid UTF-8 in ${context}`)
  }
}

const assertPayloadField = (field: PayloadField, value: string): Uint8Array => {
  if (value.length === 0) {
    throw new Error(`Malformed remote deploy payload: empty ${field} field`)
  }

  if (value.includes('\0')) {
    throw new Error(`Malformed remote deploy payload: NUL byte in ${field} field`)
  }

  const bytes = textEncoder.encode(value)
  const limit = REMOTE_PAYLOAD_FIELD_LIMITS[field]
  if (bytes.byteLength > limit) {
    throw new Error(`Remote deploy payload ${field} field exceeds its size limit`)
  }

  return bytes
}

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  const length = parts.reduce((total, part) => total + part.byteLength, 0)
  const result = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }
  return result
}

export function encodeRemotePayload(payload: RemoteDeployPayload): Uint8Array {
  const parts: Uint8Array[] = [textEncoder.encode(PAYLOAD_HEADER)]

  for (const [wireField, payloadField] of PAYLOAD_FIELDS) {
    const value = payload[payloadField]
    if (payloadField === 'expectedDashboardDigest' && !DASHBOARD_DIGEST_RE.test(value)) {
      throw new Error('Malformed remote deploy payload: invalid expected dashboard digest')
    }
    const bytes = assertPayloadField(wireField, value)
    parts.push(textEncoder.encode(`field ${wireField} ${bytes.byteLength}\n`), bytes)
  }

  parts.push(textEncoder.encode(PAYLOAD_END))
  const encoded = concatBytes(parts)
  if (encoded.byteLength > REMOTE_PAYLOAD_MAX_BYTES) {
    throw new Error('Remote deploy payload exceeds its total size limit')
  }

  return encoded
}

class PayloadReader {
  readonly #bytes: Uint8Array
  #offset = 0

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes
  }

  get offset(): number {
    return this.#offset
  }

  readLine(context: string): string {
    const lineEnd = this.#bytes.indexOf(10, this.#offset)
    if (lineEnd === -1) {
      throw new Error(`Malformed remote deploy payload: missing ${context} terminator`)
    }

    const line = decodeUtf8(this.#bytes.subarray(this.#offset, lineEnd), context)
    this.#offset = lineEnd + 1
    return line
  }

  readBytes(length: number, field: PayloadField): string {
    const end = this.#offset + length
    if (end > this.#bytes.byteLength) {
      throw new Error(`Malformed remote deploy payload: truncated ${field} field`)
    }

    const value = decodeUtf8(this.#bytes.subarray(this.#offset, end), `${field} field`)
    this.#offset = end
    if (value.length === 0) {
      throw new Error(`Malformed remote deploy payload: empty ${field} field`)
    }
    if (value.includes('\0')) {
      throw new Error(`Malformed remote deploy payload: NUL byte in ${field} field`)
    }
    return value
  }
}

export function decodeRemotePayload(encoded: Uint8Array): RemoteDeployPayload {
  if (encoded.byteLength > REMOTE_PAYLOAD_MAX_BYTES) {
    throw new Error('Remote deploy payload exceeds its total size limit')
  }

  const reader = new PayloadReader(encoded)
  if (reader.readLine('protocol header') !== PAYLOAD_HEADER.slice(0, -1)) {
    throw new Error('Malformed remote deploy payload: unsupported protocol version')
  }

  const values: Partial<RemoteDeployPayload> = {}
  const seen = new Set<PayloadField>()

  while (true) {
    const line = reader.readLine('field header')
    if (line === 'end') break

    const match = /^field ([a-z_]+) (\d+)$/.exec(line)
    if (!match) {
      throw new Error('Malformed remote deploy payload: invalid field header')
    }

    const wireField = match[1] as PayloadField
    if (!Object.prototype.hasOwnProperty.call(REMOTE_PAYLOAD_FIELD_LIMITS, wireField)) {
      throw new Error('Malformed remote deploy payload: unknown field')
    }
    if (seen.has(wireField)) {
      throw new Error('Malformed remote deploy payload: duplicate field')
    }

    const lengthText = match[2]
    if (!lengthText) {
      throw new Error('Malformed remote deploy payload: invalid field length')
    }
    if (lengthText !== '0' && lengthText.startsWith('0')) {
      throw new Error('Malformed remote deploy payload: invalid field length')
    }
    const length = Number(lengthText)
    if (!Number.isSafeInteger(length) || length > REMOTE_PAYLOAD_FIELD_LIMITS[wireField]) {
      throw new Error(`Remote deploy payload ${wireField} field exceeds its size limit`)
    }

    seen.add(wireField)
    const payloadField = PAYLOAD_FIELDS.find(([name]) => name === wireField)?.[1]
    if (!payloadField) {
      throw new Error('Malformed remote deploy payload: unknown field')
    }
    values[payloadField] = reader.readBytes(length, wireField)
  }

  if (seen.size !== PAYLOAD_FIELDS.length) {
    throw new Error('Malformed remote deploy payload: missing field')
  }
  if (reader.offset !== encoded.byteLength) {
    throw new Error('Malformed remote deploy payload: trailing data')
  }

  const expectedDashboardDigest = values.expectedDashboardDigest as string
  if (!DASHBOARD_DIGEST_RE.test(expectedDashboardDigest)) {
    throw new Error('Malformed remote deploy payload: invalid expected dashboard digest')
  }

  return {
    env: values.env as string,
    compose: values.compose as string,
    caddyfile: values.caddyfile as string,
    githubAppKey: values.githubAppKey as string,
    froBotAppKey: values.froBotAppKey as string,
    expectedDashboardDigest,
  }
}
