---
'@marcusrbrown/infra': patch
---

The `fro-bot-storage` (OIDC) workflow verifier now requires `s3-sse-encryption: AES256` on the `fro-bot/agent` step, and the pasteable workflow snippet includes it. The action defaults to `aws:kms` on AWS S3, which does not match the bucket's SSE-S3 default.
