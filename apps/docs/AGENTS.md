# apps/docs — Public docs site

Starlight site published to `https://mrbro.dev/infra/` by `.github/workflows/site.yaml`. It renders the repo's own markdown, Archify diagrams and a status view built from the `status-history` artifact. It is a private workspace, not a deploy package: no droplet, no SSH, no secrets. Day-2 operations are in `docs/runbooks/docs-site.md`.

## Layout

| Path | Role |
| --- | --- |
| `scripts/` | Build steps and their tests: `generate-content.ts`, `render-diagrams.ts`, `fetch-upstream-compose.ts`, `diagram-drift.ts`, `redaction-gate.ts`, `ip-classify.ts`, `verify-status-output.ts` |
| `diagrams/` | Archify specs, named `<name>.<type>.json`; nested folders flatten to `-` |
| `redaction/` | Gate data: vendored secret rules and notice, TLD list, `hostname-allowlist.json` |
| `fixtures/history/` | Committed history used by PR builds and local runs |
| `src/` | Astro pages, components, content collection config, `data/services.ts`, and the history reader and view in `lib/` |

Gitignored output: `src/content/docs/{architecture,guides,runbooks,solutions}`, `.diagrams/`, `public/diagrams/`, `src/generated/`, `dist/`.

## Build pipeline

`bun run --cwd apps/docs build` runs, in order:

1. `generate` copies rendered sources into `src/content/docs`, takes titles from the H1, and rewrites links to site routes or commit-pinned GitHub links.
2. `diagrams` renders each spec with Archify, publishes only the `*.html` files, and writes the manifest.
3. `redact:source` runs the gate on the source markdown.
4. `astro build` writes `dist`.
5. `redact:dist` runs the gate on every text file in `dist`, including the text inside gzipped Pagefind fragments, and fails on any symlink, because the Pages upload dereferences symlinks.
6. `verify:status` checks the built status pages against the history source.

### Redaction gate: known limits

The gate guards against accidental leaks, not crafted input. Three gaps are accepted by decision:

- **Inline-element splitting in hand-written MDX.** `8.8.<span>8.8</span>` is not rejoined, because the gate cannot tell a split token from adjacent text. Highlighter-generated spans are rejoined.
- **Bare hostnames on TLDs missing from `redaction/hostname-tlds.json`.** A hostname with a scheme is always checked; a bare one is checked only when its TLD is listed.
- **Multi-host connection strings.** Only the first host after the scheme is checked on any TLD; later hosts in a comma-separated list are checked only when their TLD is listed.

History comes from `STATUS_HISTORY_DIR`, or the fixture when it is unset. `STATUS_HISTORY_REQUIRED=1` makes an unset directory a build error, so a publishing build never falls back to the fixture. CI sets both on every non-PR run.

## Diagram drift check

`scripts/diagram-drift.test.ts` fails when a diagram disagrees with the repo on a structural fact: topology apps, compose services and volumes, the gateway's upstream compose plus override, workspace egress hosts, deploy jobs and gate environments, and runbook heading anchors. Its table maps every spec node to the facts it stands for, or marks it illustrative with a reason; facts a diagram leaves out are listed as not drawn with a reason. Egress hosts can't be listed as not drawn.

- A finding names the diagram, the node or fact, and the direction. Fix the spec, the table, or both, in the same PR.
- The gateway checks read the upstream compose for the pinned ref from `.cache/upstream-compose/`. Fetch it with `bun run fetch:upstream-compose` from the repo root; CI downloads it before `bun test`.
- Labels, card text, image digests and action pins are not checked. `status-snapshot` and `operator-path` are out of scope.

## Adding things

- **Diagram:** add `diagrams/<name>.<type>.json` and a table entry in `scripts/diagram-drift.test.ts`, then embed it with `<Diagram name="<name>" title="…" />`. Per-app specs live in `diagrams/apps/` and attach to the service page by name.
- **Rendered source:** add the path to `discoverSources` and `RENDERED_PATH_RE` in `scripts/generate-content.ts`, add the path to the `paths` filters in `site.yaml`, and cover it with a test.
- **Service:** add the app to the shared status contract, give it an entry in `src/data/services.ts` and an `apps/<name>.architecture.json` spec, and add its fixture history file.
- **Service that is not deployed yet:** add its id to `APPS_NOT_YET_DEPLOYED` in `packages/shared/status/history-schema.ts` (the list is empty today). The status snapshot then neither probes nor records the app, and the site ignores any sample the history already holds for it: its service page and its row on `/status/` say "Not yet deployed" and show no verdict, result or figure. `verify-status-output.ts` checks both. Take the app off the list after its deploy has succeeded, in a follow-up change: the snapshot and the Site publish do not wait for the gated deploy. That change removes the id and removes "Not yet deployed" from the app's entry in `src/data/services.ts`; the tripwire tests that pin the list (`history-schema.test.ts`, the real-list wiring tests) then fail on purpose and are updated with it. After it merges, dispatch `Status Snapshot`. Steps: `docs/runbooks/docs-site.md`.
- **Hostname:** a reasoned entry in `redaction/hostname-allowlist.json`, in the same PR as the text that needs it.

## Anti-patterns

- **Never exempt a gate finding by pattern.** Allowlist a real hostname with a reason and a narrow scope; reword anything else.
- **Never publish a `.delivery.json`.** Archify receipts stay in `.diagrams/`; only `*.html` is copied to `public/`.
- **Never render non-bounded history detail.** Status pages show only the closed result codes and the bounded reasons: `at_gate`, `newer_at_gate`, `running`, `none`, and the VPN probe's fixed codes (`timeout`, `refused`, `unreachable`, `dns`, `error`, `invalid-config`, `missing-config`). The vault's reachability may also show `sealed` and `uninitialized`. The VPN box address never reaches a sample, so it never reaches a page.
- **Never print a secret finding's match.** Report the pattern ID, file and line only.
- **Never deploy a directory the gate did not scan.** The Pages artifact is exactly `apps/docs/dist`.
- **Never let a pull request publish.** PR builds use the fixture and have no write permission.
