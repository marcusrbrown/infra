# OpenBao 2.7.3 single-node server. Findings are in
# docs/solutions/best-practices/openbao-dex-signin-poc-2026-12-04.md.

ui = false

# Required with integrated (Raft) storage in a container that drops every capability, so it could not mlock anyway.
# The host has no swap (provisioning turns it off), so memory never reaches the disk.
disable_mlock = true

# The status token's 90-day explicit max TTL (and the snapshot token's) must not exceed this ceiling. The default is
# 768h, and OpenBao warns that token creation against such a role would fail.
max_lease_ttl = "8760h"

# Single node: these only have to be well-formed. Operators and Caddy never use them.
api_addr     = "http://127.0.0.1:8200"
cluster_addr = "http://127.0.0.1:8201"

storage "raft" {
  path    = "/openbao/file"
  node_id = "vault-1"
}

# Container-internal. The compose file publishes 8200 on the host's loopback only, and Caddy reaches it over the compose
# network. TLS terminates at Caddy.
listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = true
}

# Audit is declarative. OpenBao 2.7.3 refuses `sys/audit/<path>` over the API unless `unsafe_allow_api_audit_creation`
# is set (it is not), so the store configuration (a later unit) only verifies that this device exists. If the file is
# unwritable, OpenBao blocks requests: accepted, and `infra vault status` reports it. The host rotates the file
# (logrotate sends SIGHUP) and the volume snapshot includes it.
audit "file" "file" {
  description = "Audit log on the store volume"
  options {
    file_path = "/openbao/logs/audit.log"
    mode      = "0600"
  }
}
