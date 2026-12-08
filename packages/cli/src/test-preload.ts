/**
 * Loaded before every `bun test` run (see `bunfig.toml`).
 *
 * `CERT_HOSTS` is the shipped per-host certificate switch. A host with its flag on opens the operator session through
 * the Touch ID helper and the store, so a test that reads the default flags would depend on which hosts have been cut
 * over, and on a Mac it would prompt the operator. Tests therefore always start from every flag off, whatever the
 * shipped file says. A test that wants certificate mode asks for it with an injected `flags` (`{...CERT_HOSTS,
 * gateway: true}`) and fakes the session; none reads the shipped values.
 *
 * Delete this file with `cert-hosts.ts` when the last static-key path goes.
 */
import type {CertApp} from './lib/cert-hosts'

import {CERT_APPS, CERT_HOSTS} from './lib/cert-hosts'

const flags: Record<CertApp, boolean> = CERT_HOSTS
for (const app of CERT_APPS) flags[app] = false
