---
'@marcusrbrown/infra': patch
---

`cliproxy monitor` no longer calls the OpenCode Go route unavailable for `privacy-noncompliant`. The Discord alert and the issue say that the proxy is serving a model the privacy snapshot does not allow, that a cliproxy deploy removes it, and what to do if that deploy stops because no Go model is eligible. Every Go outage alert links the runbook and its GitHub issue. New Go monitor issues are titled "CLIProxy OpenCode Go route alert".
