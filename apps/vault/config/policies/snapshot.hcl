# Host-local snapshot timer. Nothing else.
path "sys/storage/raft/snapshot" {
  capabilities = ["read"]
}
