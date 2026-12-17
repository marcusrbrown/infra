---
'@marcusrbrown/infra': patch
---

Fix `infra agent setup` (and `cliproxy setup`) prompting for values already given on the command line. On a terminal, `--providers` and `--model` were ignored and always asked for again; `--force` and `--ack-key-reuse` still stopped at the overwrite and key-reuse confirmations. Each flag now skips its own prompt: `--providers`, `--model`, `--repo`, `--harness`, `--key` (which also skips key creation and the key-name prompt), `--force` (overwrite confirmation) and `--ack-key-reuse` (key-reuse confirmation). Prompts remain for values not given, the Systematic profile picker, the plan confirmation, and the overwrite and key-reuse confirmations when their flags are absent. `--providers` and `--model` are now validated before any GitHub or proxy call in both modes. Without a terminal, a missing required flag still fails at once with a message naming it and never prompts.
