# Repository scripts

Read [CLI contracts](../docs/scripts.md#operator-cli-contract) and [focused checks](../docs/testing.md#smallest-adequate-check-per-area). For remote operations, credentials or mutations also read [operational notes](../docs/scripts.md#operational-notes) and the owning runbook.

- Put merge and release guards in `scripts/ci/`, operator tooling in `scripts/maintenance/` and catalog or scoring generators in `scripts/build-data/`.
- All argv readers default to strict parsing. List only shared parser paths and justified exemptions in `scripts/lib/cli-argv-policy.mjs`. Use `parseStrictCliArgs`, effect-free help and `runDirectCli` from `scripts/lib/cli-args.mjs` unless explicitly exempt. Dry runs may read but must never mutate local or remote state.
- Register outputs, dependency phases, lifecycle and checks in `scripts/lib/automation-registry.mjs`. Use `npm run bootstrap:generated` for compile inputs or `npm run bootstrap:generated:all` with full history. Never edit generated files.
- Run owning suites and `npm run typecheck:tests`. Verify entrypoints with `npm run check:cli-args-policy` and `npm run check:script-entrypoints`.
