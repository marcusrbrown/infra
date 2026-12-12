---
'@marcusrbrown/infra': minor
---

New `infra vault inputs import | set | status`: the operator's own inputs (the keys, tokens and addresses that sat in the repo-root `.env`) move into the secret store, declared by a names-only manifest (`apps/vault/config/inputs.json`). `import` reads the `.env` by name and writes each input to its record create-only and resumable, reporting created, already present, conflict, absent at source and skipped by name; it never overwrites a value. `set <NAME>` takes one value at a hidden prompt and writes it with a version check, keeping the record's other fields. `status` shows coverage by record with the recovery source of what is missing. All three are operator-session commands, CLI-only, and print names and counts, never a value. The VPN address has its own record, readable by the status tier, and is refused in `config/hosts`. The operator policy gains create, read and update (no delete) on the declared records.
