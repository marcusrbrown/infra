# Fixtures

`systematic-config.schema.json` is a vendored copy of Systematic's published config schema, fetched once from <https://fro.bot/systematic/schemas/v3/systematic-config.schema.json> (major `v3`, 2026-12-04). Tests read it from disk instead of the network. Refresh it by re-fetching that URL; a changed schema may change which profiles validate.

`systematic-profile.test.ts` builds its user-config fixtures inline with synthetic names and models. They never copy an operator's real config.
