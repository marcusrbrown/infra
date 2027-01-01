# Shared Ops Helpers

Shared TypeScript utilities for DigitalOcean droplet provisioning, CLIProxyAPI management-API requests, OpenCode Go exposure policy, documentation validation, and public status history. Used by `apps/cliproxy`, `apps/gateway`, `apps/broker`, `apps/vpn`, `apps/umami`, `apps/dashboard`, `apps/traces`, `apps/docs`, `apps/vault`, `apps/agent`, and `packages/cli`.

## CONTENTS

| File | Description |
| --- | --- |
| `agent/key-layout.ts`, `agent/storage-policy.ts`, `agent/workflow-name.ts` | S3 key layout, access policy and workflow naming shared by the provisioner and CLI |
| `vault/input-manifest.ts` | Parses and validates the input manifest shared by vault configuration and the CLI |
| `status/vault-snapshot-marker.ts` | Snapshot marker path and freshness threshold |
| `server/ssh-ca-trust.ts`, `server/ssh-ca-reconcile.ts`, `server/ssh-cert-policy.ts`, `server/ssh-control.ts` | SSH CA trust, certificate policy and connection control |
| `server/status-script.ts`, `server/gateway-workspace-probe.ts` | Remote status checks and gateway workspace observations |
| `server/droplet-helpers.ts` | Shared helpers: `ssh`, `scp`, `run`, `runCapture`, `sleep`, `validateDoctl`, `dropletExists`, `getSshFingerprint`, `getDropletIpWithWait`, `waitForSsh`, `pinHostKeys` |
| `cliproxy/management.ts` | Management HTTP/auth helpers, OAuth model-alias parsing/apply/readback/equality, and OpenAI-compatibility types, normalization, readback, guarded PUT, disable PATCH, and equality helpers (`OpenAICompatEntry`, `ManagementHttpError`, `normalizeOpenAICompatEntry`, `readBackOpenAICompat`, `applyOpenAICompat`, `patchOpenAICompatDisabled`, `setEqualOpenAICompatEntry`, `setEqualOpenAICompat`) |
| `opencode-go/eligibility.ts` | Fail-closed OpenCode Go exposure policy shared by the deploy, monitor, and privacy refresh script; validates the reviewed snapshot and settings |
| `opencode-go/parse-privacy-table.ts` | Parses the upstream docs page `console/go.mdx` into one record per Privacy row (no model ids); fails closed on anything it cannot map: whole-sentence footnote forms, exact or reviewed labels (`parsePrivacyDocsWithOrphans` returns a footnote that names no row unread; `parsePrivacyDocs` throws on it), no prose that names a model; also reads the Usage limits notice `Not available in <places>.` for the region limit |
| `opencode-go/model-names.ts` | Name normalisation, the reviewed docs-name alias map and the length cap for upstream text in error messages; shared by the parser and the join |
| `opencode-go/live-models.ts` | Strict parser for the live Go models list (`go.training`, `go.zdr`, `go.limited_regions`); a present but malformed `go` throws; an entry with no `go` is set aside (`noPrivacy`); no entry has `go`, or more than half of the entries lack it, throws |
| `opencode-go/build-snapshot.ts` | Pure join of the docs rows and the live models into a snapshot, most restrictive source wins; reviewed alias map; reports where the sources differ and which models only one source knows (left out, not an entry); a footnote with no row must exactly name a live model, which is then left out, or the build throws. Fixtures and colocated tests cover both source formats |
| `opencode-go/privacy-snapshot.json`, `opencode-go/settings.json` | Reviewed model privacy terms and tracked enablement/probe settings; exported workspace assets |
| `docs/frontmatter.ts` | Docs frontmatter parser and validators (`parseFrontmatter`, `validateDoc`, `validateSolution`, `validatePlan`, `validateBrainstorm`); used by `packages/cli/src/docs-frontmatter.test.ts` and `apps/docs` |
| `status/history-schema.ts` | Public status history contract: `APP_IDS`, sample/meta/app-file Zod schemas, `OBSERVATION_KINDS_BY_ID`; written by `packages/cli/src/status/history.ts`, read by `apps/docs` |

## USAGE

Import directly from the workspace path:

```ts
import {ssh, run, validateDoctl} from '@marcusrbrown/infra-shared/server/droplet-helpers'
import {managementHeaders, requestJson} from '@marcusrbrown/infra-shared/cliproxy/management'
import {validateDoc} from '@marcusrbrown/infra-shared/docs/frontmatter'
```

## NOTES

- This package is `private: true` — it is never published to npm.
- Tests are colocated under `agent/`, `cliproxy/`, `opencode-go/`, `server/`, `status/`, and `vault/`. The frontmatter tests live in `packages/cli/src/docs-frontmatter.test.ts`.
- `getSshFingerprint(name)` matches by key name (not first-key). Callers must pass the key name explicitly.
- `validateDoctl({checkAuth: true})` runs `doctl account get`; the no-arg form only checks PATH.
- `pinHostKeys` requires an explicit `opts.marker` for idempotency — callers control the marker string.
- OpenAI-compatibility helpers operate on `/v0/management/openai-compatibility`, never the whole config document. `readBackOpenAICompat` rejects a missing wrapper field; `applyOpenAICompat` rejects an empty list but replaces the entire section otherwise, so callers must enforce section ownership and verify readback. See [the management-API guard guidance](../../docs/solutions/best-practices/cliproxy-management-api-field-apply-2026-06-20.md).
