---
'@marcusrbrown/infra': patch
---

`dashboard deploy --local` now passes only PATH, HOME, SSH_AUTH_SOCK and the named dashboard deploy inputs to the deploy script instead of your whole environment, and no longer lets Bun load a `.env` file into the deploy script. The `broker status --key` and `broker logs --key` help text now says which variables each command reads.
