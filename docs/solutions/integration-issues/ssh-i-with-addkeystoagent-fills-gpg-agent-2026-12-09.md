---
title: ssh -i with AddKeysToAgent yes copies infra keys into gpg-agent and raises passphrase prompts
date: 2026-12-09
category: docs/solutions/integration-issues
module: packages/cli
problem_type: integration_issue
component: tooling
symptoms:
  - "infra traces open raised a pinentry-mac passphrase prompt"
  - "gpg-agent held 16 keys, most of them infra deploy keys"
root_cause: config_error
resolution_type: environment_setup
severity: low
related_components:
  - packages/cli/src/lib/ssh-identity.ts
  - packages/shared/server/droplet-helpers.ts
tags: [ssh, gpg-agent, pinentry, addkeystoagent, ssh-agent, operator-workstation]
---

# ssh -i with AddKeysToAgent yes copies infra keys into gpg-agent and raises passphrase prompts

## Problem

On a workstation whose ssh-agent is gpg-agent and whose `~/.ssh/config` sets `AddKeysToAgent yes`, every static-key infra command copies its deploy key into gpg-agent. gpg-agent stores each key under a passphrase it asks for when the key is added, and asks for it again to unlock the key after every agent restart.

## Symptoms

- `infra traces open` raised a pinentry-mac dialog asking for a passphrase, although the key in the repo `.env` has none.
- The agent had accumulated 16 keys, which also feeds the [too many authentication failures](ssh-agent-too-many-authentication-failures-2026-06-13.md) problem.

## What Didn't Work

- Looking for a passphrase on the deploy key itself: `ssh-keygen -y -P ''` reads it without one. The passphrase gpg-agent wants is the one it asked for when it stored its own copy.

## Solution

The static path passes the `.env` key with `-i` (`buildIdentityArgs` in `packages/cli/src/lib/ssh-identity.ts`). With `AddKeysToAgent yes`, ssh adds that key to whatever agent `SSH_AUTH_SOCK` names.

1. Stop the copying first: move `AddKeysToAgent yes` out of `Host *` in `~/.ssh/config` and into the `Host` blocks that need it. Cleaning the agent while it is still on brings the copies back on the next static-key connection.
2. Then disable the copies: list them with `gpg-connect-agent 'keyinfo --ssh-list --ssh-fpr=sha256' /bye`, match each fingerprint against the deploy key it should be (`ssh-keygen -lf` of the key), and prefix that keygrip with `!` in `sshcontrol` in the active GnuPG home (`gpgconf --list-dirs homedir`; it is not always `~/.config/gnupg`). Delete one (`gpg-connect-agent 'DELETE_KEY --force <keygrip>' /bye`) only after that match, because the deletion cannot be undone.

Not done: adding `-o AddKeysToAgent=no -o IdentityAgent=none` wherever `-i` is passed would stop the copying for every operator. Each host drops the static path at its certificate cutover, so this goes away host by host.

## Why This Works

With auto-add off and the copies disabled, ssh signs with the `-i` file directly. gpg-agent has nothing to unlock, so pinentry does not run for these keys.

## Prevention

- An operator whose agent is gpg-agent can scope `AddKeysToAgent yes` to the hosts that need it instead of `Host *`.
- Prefer certificate SSH for a host: certificates use `IdentityAgent=none` and are never added to an agent.

## Related Issues

- [SSH agent: too many authentication failures](ssh-agent-too-many-authentication-failures-2026-06-13.md)
- [Tests that read a shipped default flag reach real Touch ID](../test-failures/shipped-default-flags-leak-real-touch-id-into-tests-2026-12-08.md)
