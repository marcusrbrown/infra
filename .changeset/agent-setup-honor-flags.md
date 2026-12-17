---
'@marcusrbrown/infra': patch
---

Fix `infra agent setup` (and `cliproxy setup`) prompting for values already given on the command line, and add the three flags that remove the prompts that had no flag. On a terminal, `--providers` and `--model` were ignored and always asked for again; `--force` and `--ack-key-reuse` still stopped at the overwrite and key-reuse confirmations. Each flag now skips its own prompt: `--providers`, `--model`, `--repo`, `--harness`, `--key` (which also skips key creation and the key-name prompt), `--force` (overwrite confirmation) and `--ack-key-reuse` (key-reuse confirmation).

New flags:

- `--key-name NAME` names the new proxy key and skips the key-name prompt. It is refused together with `--key`, rejects an empty name as the prompt does, and is interactive-only (a run without a terminal cannot create a key).
- `--profile NAME` publishes that Systematic profile (`agent setup`, opencode harness) and skips the profile picker; `--profile none` skips the profile. The name must exist in the Systematic user config and pass the picker's checks (schema, allowed providers); this is verified before any GitHub or proxy call, except the provider check when `--providers` is not given, which runs once the providers are chosen and still before any write. Without a terminal, only `--profile none` is accepted; use `infra agent plugin systematic` to publish a profile.
- `-y, --yes` skips the "Proceed with GitHub secret and variable updates?" confirmation. The plan is still printed. It does not imply `--force` or `--ack-key-reuse`; those confirmations keep their own flags.

`--providers` and `--model` are now validated before any GitHub or proxy call in both modes. Without a terminal, a missing required flag still fails at once with a message naming it and never prompts.
