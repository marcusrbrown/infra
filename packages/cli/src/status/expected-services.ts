/**
 * The services each compose stack must be running. `docker compose ps` lists only containers that are up, so a service
 * that exited or was never created has no row: a reader that judges only the listed rows reports it as healthy.
 *
 * The published CLI ships no `apps/`, so the names live here. `expected-services.test.ts` compares them with the
 * compose files, and for the gateway with the pinned upstream compose plus the generated override.
 */
export const EXPECTED_SERVICES = {
  gateway: ['gateway', 'workspace', 'mitmproxy'],
  umami: ['caddy', 'umami', 'db'],
  dashboard: ['caddy', 'dashboard'],
  traces: [
    'caddy',
    'collector',
    'langfuse-web',
    'langfuse-worker',
    'clickhouse',
    'minio',
    'redis',
    'postgres',
    'tempo',
    'prometheus',
    'grafana',
    'embedder',
    'health-reporter',
    'reader-gate',
    'grafana-mcp',
  ],
} as const satisfies Record<string, readonly string[]>

/** In the gateway stack only when announce or the operator listener is enabled. */
export const GATEWAY_OPTIONAL_SERVICE = 'caddy'

/** The fields of a `docker compose ps --format json` entry that say which service it is. */
export interface ListedContainer {
  Name?: string
  Service?: string
  Publishers?: readonly {PublishedPort?: number}[] | null
}

export interface MissingServiceRow {
  service: string
  state: 'missing'
  health: 'n-a'
}

const serviceOf = (entry: ListedContainer): string | undefined => entry.Service ?? entry.Name

/** A `missing` row for each expected service that has no listed container. */
export function missingServiceRows(
  entries: readonly ListedContainer[],
  expected: readonly string[],
): MissingServiceRow[] {
  const listed = new Set(entries.map(serviceOf))
  return expected.filter(service => !listed.has(service)).map(service => ({service, state: 'missing', health: 'n-a'}))
}

/**
 * Which services the listed gateway stack needs. The generated override publishes a port from the `gateway` service
 * only for the operator listener, and that listener is served through Caddy, so a published port makes Caddy required.
 * With none published, announce may or may not be on and nothing in the listing says which: Caddy is optional, and
 * `optionalAbsent` names it when it is not listed.
 */
export function gatewayServiceExpectation(entries: readonly ListedContainer[]): {
  required: readonly string[]
  optionalAbsent: string[]
} {
  const operatorPublished = entries.some(
    entry => serviceOf(entry) === 'gateway' && (entry.Publishers ?? []).some(port => (port.PublishedPort ?? 0) > 0),
  )
  if (operatorPublished) {
    return {required: [...EXPECTED_SERVICES.gateway, GATEWAY_OPTIONAL_SERVICE], optionalAbsent: []}
  }
  const listed = entries.some(entry => serviceOf(entry) === GATEWAY_OPTIONAL_SERVICE)
  return {required: EXPECTED_SERVICES.gateway, optionalAbsent: listed ? [] : [GATEWAY_OPTIONAL_SERVICE]}
}
