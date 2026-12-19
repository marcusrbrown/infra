# Operator tier. A token carries this policy only after the OIDC login and the TOTP code both succeed.
#
# What it leaves out on purpose:
#   - TOTP enrolment and destruction (admin-generate, admin-destroy). The first run enrols with the init root token, and
#     a recovered root token re-enrols.
#   - mount creation and the SSH CA key. Both are written once, by the first run, and later runs only read them.
#   - the root token, raw storage, init, seal, rekey and generate-root.
#   - deleting secrets, and any write outside the records `inputs.json` declares. A record is created or updated, never
#     deleted, and every update is a version-checked write (check-and-set).
#
# Known limit: this policy can rewrite itself (`sys/policies/acl/operator` below), because a later `infra vault
# configure` run has to be able to change it. So the omissions above are a barrier against a mistake and a record in the
# audit log, not against a holder of a live operator token who rewrites the policy first. Making that one path root-only
# is the stricter choice, and it costs a root recovery for every change to this file.

# ─── Declared secret reads: one block per app, never a wildcard over the mount ───

path "kv/data/broker/*" {
  capabilities = ["read"]
}

path "kv/data/cliproxy/*" {
  capabilities = ["read"]
}

path "kv/data/dashboard/*" {
  capabilities = ["read"]
}

path "kv/data/gateway/*" {
  capabilities = ["read"]
}

path "kv/data/keeweb/*" {
  capabilities = ["read"]
}

path "kv/data/traces/*" {
  capabilities = ["read"]
}

path "kv/data/umami/*" {
  capabilities = ["read"]
}

path "kv/data/vault/*" {
  capabilities = ["read"]
}

path "kv/data/vpn/*" {
  capabilities = ["read"]
}

# ─── Declared records: the exact paths `apps/vault/config/inputs.json` lists, and no others ───
#
# Each block repeats `read`. An exact path takes precedence over the glob above and does not add to it, so a block that
# granted only create and update would take the read away. configuration.test.ts and `vault configure` both check that
# these blocks and the manifest agree, in both directions.

path "kv/data/agent/provision" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/broker/deploy" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/broker/provision" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/cliproxy/deploy" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/cliproxy/provision" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/dashboard/deploy" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/dashboard/provision" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/gateway/deploy" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/gateway/provision" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/keeweb/deploy" {
  capabilities = ["create", "read", "update"]
}

# The dedicated Discord MCP credential, read by the launcher's own service token (policy `mcp-discord`). Not the gateway
# bot's token.
path "kv/data/mcp/discord" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/shared/cliproxy-management" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/shared/digitalocean" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/shared/gateway-vpc" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/traces/deploy" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/traces/provision" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/umami/deploy" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/umami/provision" {
  capabilities = ["create", "read", "update"]
}

# The VPN box's address: its own record, also readable by the status tier. Never part of config/hosts.
path "kv/data/vpn/address" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/vpn/deploy" {
  capabilities = ["create", "read", "update"]
}

path "kv/data/vpn/provision" {
  capabilities = ["create", "read", "update"]
}

# Names and versions only, never values.
path "kv/metadata/*" {
  capabilities = ["list", "read"]
}

# Non-secret host names. The configure command keeps them in step with apps/vault/config/hosts.json.
path "kv/data/config/hosts" {
  capabilities = ["create", "read", "update"]
}

# ─── Short-lived operator certificates ───

path "ssh/sign/operator" {
  capabilities = ["update"]
}

# ─── Audit: hash an accessor to search the log (infra auth reads), and read the device list ───

path "sys/audit-hash/*" {
  capabilities = ["update"]
}

path "sys/audit" {
  capabilities = ["read", "sudo"]
}

# ─── Status, snapshot and Discord launcher tokens: issued through their roles only ───

path "auth/token/create/status" {
  capabilities = ["update"]
}

path "auth/token/create/mcp-discord" {
  capabilities = ["update"]
}

path "auth/token/create/snapshot" {
  capabilities = ["update"]
}

path "auth/token/lookup-accessor" {
  capabilities = ["update"]
}

path "auth/token/revoke-accessor" {
  capabilities = ["update"]
}

path "auth/token/accessors" {
  capabilities = ["list", "sudo"]
}

# ─── Revoke-all: every CI token first, then every token the OIDC mount ever issued ───
#
# The GitHub Actions prefix goes before the OIDC one: the OIDC prefix revokes the caller too, so it is the last step.

path "sys/leases/revoke-prefix/auth/github-actions" {
  capabilities = ["update", "sudo"]
}

path "sys/leases/revoke-prefix/auth/github-actions/*" {
  capabilities = ["update", "sudo"]
}

path "sys/leases/revoke-prefix/auth/oidc" {
  capabilities = ["update", "sudo"]
}

path "sys/leases/revoke-prefix/auth/oidc/*" {
  capabilities = ["update", "sudo"]
}

# ─── Admin paths `infra vault configure` needs to converge the store on a later run ───

path "sys/auth" {
  capabilities = ["read"]
}

path "sys/mounts" {
  capabilities = ["read"]
}

path "sys/policies/acl/operator" {
  capabilities = ["create", "read", "update"]
}

path "sys/policies/acl/status" {
  capabilities = ["create", "read", "update"]
}

path "sys/policies/acl/snapshot" {
  capabilities = ["create", "read", "update"]
}

path "sys/policies/acl/mcp-discord" {
  capabilities = ["create", "read", "update"]
}

path "auth/oidc/config" {
  capabilities = ["create", "read", "update"]
}

path "auth/oidc/role/operator" {
  capabilities = ["create", "read", "update"]
}

# ─── GitHub Actions sign-in: the mount's config, the CI roles and their policies ───
#
# The mount itself is created by a root apply only (`sys/auth/*` is not here). A role is created, updated and, for the
# kill switch, deleted; the roles' own tokens read declared records through the `ci-<app>` policies, never through this one.

path "auth/github-actions/config" {
  capabilities = ["create", "read", "update"]
}

path "auth/github-actions/role" {
  capabilities = ["list"]
}

# The CEL role inventory of the same mount: listed (names only, never read or written) so the kill switch and every
# apply can prove there is none. A CEL role logs in through the same endpoint and no operator command deletes it.
path "auth/github-actions/cel/role" {
  capabilities = ["list"]
}

path "auth/github-actions/role/*" {
  capabilities = ["create", "read", "update", "delete"]
}

# `delete` here is for the CI policies only: a removed role takes its policy with it (the apply and the kill switch), so a
# role made again starts from none. The operator, status and snapshot policies above have no delete.
path "sys/policies/acl/ci-*" {
  capabilities = ["create", "delete", "read", "update"]
}

# The list of policy names, to find a `ci-*` policy that no role file names. Names only: reading a policy is per path.
path "sys/policies/acl" {
  capabilities = ["list"]
}

# Break-glass: disabling the mount revokes its tokens and deletes its config. Putting it back needs a root apply.
path "sys/auth/github-actions" {
  capabilities = ["delete", "sudo"]
}

path "identity/mfa/method/totp" {
  capabilities = ["create", "list", "update"]
}

path "identity/mfa/method/totp/*" {
  capabilities = ["read", "update"]
}

# `identity/mfa/method/totp/*` also matches these two. The more specific path wins, so they are denied outright.
path "identity/mfa/method/totp/admin-generate" {
  capabilities = ["deny"]
}

path "identity/mfa/method/totp/admin-destroy" {
  capabilities = ["deny"]
}

path "identity/mfa/login-enforcement/oidc-operator" {
  capabilities = ["create", "read", "update"]
}

path "identity/entity/name/operator" {
  capabilities = ["read"]
}

path "identity/lookup/entity" {
  capabilities = ["update"]
}

path "ssh/config/ca" {
  capabilities = ["read"]
}

path "ssh/roles/operator" {
  capabilities = ["create", "read", "update"]
}

path "ssh/roles/status" {
  capabilities = ["create", "read", "update"]
}

path "auth/token/roles/status" {
  capabilities = ["create", "read", "update"]
}

path "auth/token/roles/snapshot" {
  capabilities = ["create", "read", "update"]
}

path "auth/token/roles/mcp-discord" {
  capabilities = ["create", "read", "update"]
}
