---
'@marcusrbrown/infra': minor
---

New command `agent plugin systematic` publishes a named Systematic routing profile from your `~/.config/opencode/systematic.jsonc` as each repository's `FRO_BOT_SYSTEMATIC_CONFIG` variable, so Fro Bot runs route subagents to the profile's models. A committed mapping file (`apps/agent/systematic-profiles.json`) chooses each repository's profile; `--repo` with `--profile` covers a repository outside it. The command checks every payload against Systematic's published config schema, the provider allowlist (`--providers`, default `anthropic,openai`) and model-id format before the first write, writes only on a difference, reads each value back, and reports whether each `fro-bot/agent` step passes `systematic-config` from the variable. `--plan` reports without writing. It never edits a repository's workflows. Interactive `agent setup` now offers the same profile for the repository being set up.

The minimum Bun is now 1.3.6, the first release with `Bun.JSONC`, which the command uses to read your config.
