/**
 * Loaded before every `bun test` run (see `bunfig.toml` at the repository root and in `packages/cli`).
 *
 * It does two things, both so a test can never reach a real operator session:
 *
 * 1. It marks the process as a test run (`INFRA_UNDER_BUN_TEST=1`). The Touch ID helper's fail-safe reads the marker, and
 *    a test that starts the CLI in a child process passes it on, so the child refuses the real helper as well. The same
 *    marker keeps the operator session record out of the real `~/.config/infra` (`lib/vault/operator-session-record.ts`).
 * 2. It turns every `CERT_HOSTS` flag off. `CERT_HOSTS` is the shipped per-host certificate switch; a host with its flag
 *    on opens the operator session through the Touch ID helper and the store, so a test that read the default flags
 *    would depend on which hosts have been cut over, and on a Mac it would prompt the operator. A test that wants
 *    certificate mode asks for it with an injected `flags` (`{...CERT_HOSTS, gateway: true}`) and fakes the session;
 *    none reads the shipped values.
 *
 * Delete the flag half with `cert-hosts.ts` when the last static-key path goes.
 */
import type {CertApp} from './lib/cert-hosts'

import {UNDER_BUN_TEST_ENV} from './lib/auth/helper'
import {CERT_APPS, CERT_HOSTS} from './lib/cert-hosts'

process.env[UNDER_BUN_TEST_ENV] = '1'

const flags: Record<CertApp, boolean> = CERT_HOSTS
for (const app of CERT_APPS) flags[app] = false
