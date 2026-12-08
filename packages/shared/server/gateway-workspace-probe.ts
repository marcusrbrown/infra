/**
 * The gateway workspace memory probe: one remote script that prints delimited sections. The CLI parses its output
 * (`packages/cli/src/commands/gateway/workspace-memory.ts`), and the gateway's status script runs it on the host, which
 * the CA trust install (and so the gateway deploy) renders. The script lives here so both can reach it.
 */

export const COMPOSE_PROJECT_DIR = '/opt/gateway/deploy'

const MIB = 1024 * 1024

/**
 * The supervisor `/readyz` probe is skipped when the workspace is this close to its memory limit,
 * so the probe itself can't push the container into an OOM kill.
 */
export const READYZ_PROBE_HEADROOM_BYTES = 64 * MIB

export const SECTION_MARKERS = {
  id: '@@ws-id@@',
  inspect: '@@ws-inspect@@',
  cgroup: '@@ws-cgroup@@',
  readyz: '@@ws-readyz@@',
} as const

// Printed in the readyz section when the script decides not to run the probe.
export const READYZ_SKIPPED_SENTINEL = '@@ws-readyz-skipped@@'

const READYZ_URL = 'http://127.0.0.1:9100/readyz'

/** Prints the body whatever the HTTP status: a 503 covers starting, degraded and down. */
export function buildReadyzProbeSnippet(url: string = READYZ_URL): string {
  return `fetch("${url}",{signal:AbortSignal.timeout(3000)}).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>{})`
}

/**
 * Single remote script printing delimited sections. The container is always addressed by the ID that
 * `docker compose ps -q workspace` resolves, never by a literal container name.
 */
export function buildWorkspaceProbeScript(): string {
  return [
    `id=$(docker compose --project-directory ${COMPOSE_PROJECT_DIR} ps -q workspace)`,
    `echo ${SECTION_MARKERS.id}`,
    'echo "$id"',
    `echo ${SECTION_MARKERS.inspect}`,
    `docker inspect --format '{{.HostConfig.Memory}} {{.State.OOMKilled}} {{.RestartCount}} {{.State.StartedAt}}' "$id"`,
    `echo ${SECTION_MARKERS.cgroup}`,
    'docker exec "$id" cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.events',
    `echo ${SECTION_MARKERS.readyz}`,
    `limit=$(docker inspect --format '{{.HostConfig.Memory}}' "$id")`,
    'cur=$(docker exec "$id" cat /sys/fs/cgroup/memory.current)',
    // Fail closed: run the exec only when both reads are digit strings and headroom is strictly above the margin.
    'run=no',
    `case "$limit" in ''|*[!0-9]*) ;; *)`,
    `  case "$cur" in ''|*[!0-9]*) ;; *)`,
    `    if [ "$limit" -gt 0 ] && [ $(( limit - cur )) -gt ${READYZ_PROBE_HEADROOM_BYTES} ]; then run=yes; fi ;;`,
    '  esac ;;',
    'esac',
    'if [ "$run" = yes ]; then',
    `  docker exec "$id" node -e '${buildReadyzProbeSnippet()}'`,
    'else',
    `  echo ${READYZ_SKIPPED_SENTINEL}`,
    'fi',
    'exit 0',
  ].join('\n')
}
