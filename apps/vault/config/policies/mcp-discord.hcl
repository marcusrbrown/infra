# Discord MCP launcher. Tokens are issued through the `mcp-discord` token role with no default policy, so this is
# everything one can do: read the one record that holds the dedicated Discord MCP credential. It cannot read any other
# record (the gateway bot's token included), sign a certificate, or issue or look up a token.
#
# The launcher (`infra mcp-launch discord`) reads this record with its own token and hands the container only the two
# Discord names. Revoking the token blocks the next launch, not a bot that is already running: containment is stopping
# the container and revoking the Discord credential itself.

path "kv/data/mcp/discord" {
  capabilities = ["read"]
}
