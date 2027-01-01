---
'@marcusrbrown/infra': patch
---

`cliproxy monitor` no longer calls the OpenCode Go route unavailable for `privacy-noncompliant`. The Discord alert and the issue say that the proxy is serving a model our privacy rules no longer allow, and that a cliproxy deploy removes it. New Go monitor issues are titled "CLIProxy OpenCode Go route alert".
