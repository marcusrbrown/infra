---
'@marcusrbrown/infra': minor
---

Add `infra vault configure` to apply the secret store's configuration from code: the OIDC sign-in role bound to the numeric GitHub user ID, login MFA (TOTP), the operator, status and snapshot policies, the SSH CA roles, the status and snapshot token roles, and the non-secret host names. The first run (`--root`) reads the init root token at a hidden prompt, applies everything, enrols the operator's TOTP and shows the seed once on the terminal only, then revokes the root token and requires a 403 on a follow-up request. Later runs make no writes when nothing drifted, but need the operator session, which is not available yet. The command is not available over `infra mcp`. `--rotate-oidc-secret` writes a rotated OIDC client secret.
