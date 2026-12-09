---
'@marcusrbrown/infra': patch
---

A command that needs the operator session now asks for Touch ID once, however many sessions it opens. Before, every session asked again: `cert-cutover.ts rotate-deploy-key` opened four and prompted four times. The released session is kept in the process's memory only (never a file or the environment), so the next command prompts again, with no grace window between commands. A refused or cancelled Touch ID is not kept. If the store refuses the kept token (HTTP 403), it is dropped and the error is reported, with no automatic retry or new prompt. The session is renewed once per process, and the recorded vault origin is still checked on every open.
