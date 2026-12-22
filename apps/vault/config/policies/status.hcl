# Status tier. Tokens are issued through the `status` token role with no default policy, so this is everything one can
# do. An empty list in denied_parameters denies the parameter for any value sent (a populated list, even `{}`, would
# only deny those values). A null `ttl` counts as not sent, so the role's TTL applies; a null for the other four is
# still denied. The sshd account on each host restricts what a certificate can do as well; this policy keeps the
# certificate itself minimal.

path "ssh/sign/status" {
  capabilities = ["update"]
  denied_parameters = {
    "critical_options" = []
    "extensions"       = []
    "valid_principals" = []
    "ttl"              = []
    "key_id"           = []
  }
}

# Host names, not secrets.
path "kv/data/config/hosts" {
  capabilities = ["read"]
}

# The VPN box's address: `vpn status` and `infra status` SSH to it. It is in its own record, never in config/hosts and
# never in a tracked file. The status tier reads it and nothing else under kv.
path "kv/data/vpn/address" {
  capabilities = ["read"]
}
