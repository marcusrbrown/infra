---
'@marcusrbrown/infra': patch
---

A command that needs the operator session now asks for Touch ID once, however many sessions it opens. Before, every session asked again: `cert-cutover.ts rotate-deploy-key` opened four and prompted four times. The released session is kept in the process's memory only (never a file or the environment), so the next command prompts again, with no grace window between commands. A refused or cancelled Touch ID is not kept. If the store refuses the kept token (HTTP 403), it is dropped and the error is reported, with no automatic retry or new prompt. The session is renewed once per process, and the recorded vault origin is still checked on every open.

A `clear` or `save` that finishes while a Touch ID release is still pending now ends that release: its token is not kept, and its callers are told to run the command again. A failed session renewal is retried by a later open in the same process, with no new prompt, and a 403 from the renewal drops the kept session.

A `save` that finishes between a release and the renewal after it now fails that open with "run the command again" before anything is sent, instead of renewing the old token and filing the result under the new session.
