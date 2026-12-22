---
'@marcusrbrown/infra': patch
---

`agent storage` no longer reports a reusable workflow as leaking the S3 keys for only declaring them: an `on.workflow_call.secrets` entry for `FRO_BOT_S3_ACCESS_KEY_ID` or `FRO_BOT_S3_SECRET_ACCESS_KEY` is accepted when it is empty or holds only `description` and `required: false`. A `required: true` declaration, any other field, AWS credential names declared there, and every other reference are still refused. The check now also catches a key secret or AWS credential name written in a different case.
