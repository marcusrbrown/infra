---
'@marcusrbrown/infra': patch
---

`gateway`, `umami`, `vpn`, `cliproxy`, `broker` and `traces` `deploy --local` no longer let Bun load a `.env` file into the deploy script. The deploy script now sees only the variables the CLI passes it, as `dashboard deploy --local` already did. The `gateway`, `umami` and `vpn` commands now run `src/deploy.ts` from the app directory instead of through the package `deploy` script, and their `--dry-run` output prints the working directory.
