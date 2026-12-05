# Status tier. Tokens are issued through the `status` token role with no default policy, so this is everything one can
# do. An empty list in denied_parameters denies the parameter whatever its value (a populated list, even `{}`, would
# only deny those values). The sshd account on each host restricts what a certificate can do as well; this policy
# keeps the certificate itself minimal.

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
