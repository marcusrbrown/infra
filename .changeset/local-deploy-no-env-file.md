---
'@marcusrbrown/infra': patch
---

`gateway`, `umami`, `vpn`, `cliproxy`, `broker` and `traces` `deploy --local` no longer let Bun load a `.env` file into the deploy script. The deploy script now sees only the variables the CLI passes it, as `dashboard deploy --local` already did. The commands pass `--env-file=/dev/null` to the deploy script's Bun, which works on every Bun the CLI supports, instead of `--no-env-file`, which Bun before 1.3.3 ignores. `dashboard deploy --local` now does the same. The `gateway`, `umami` and `vpn` commands now run `src/deploy.ts` from the app directory instead of through the package `deploy` script, and their `--dry-run` output prints the working directory. The minimum Bun is now 1.0.31; the bundle did not start on 1.0.30 and earlier. The deploy script now runs on the same Bun that runs the CLI instead of the first `bun` on PATH.
