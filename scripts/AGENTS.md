# Scripts Agent Notes

Applies to scripts, excluding worker-bound tooling under worker/scripts.

## Read First

- `docs/scripts.md#operator-cli-contract`
- `docs/testing.md#smallest-adequate-check-per-area`

## Read When Relevant

- CI, release, or repository-policy changes: `docs/testing.md#ci-pipeline`, `docs/deployment-process.md#ci-deploy-sequence`, and `docs/scripts.md#pr-and-release-gates`.
- Generated outputs: `docs/scripts.md#build-and-generated-artifacts`.
- Credentials, remote operations, or mutation: `docs/scripts.md#operational-notes` and the script's owning runbook.

## Invariants

- New `process.argv` readers must use `parseStrictCliArgs` or receive an explicit policy exemption; `check:cli-args-policy` enforces enrollment.
- Registered outputs, dependency phases, lifecycle, and checkability belong to the artifact registry; do not hand-edit or normalize generated outputs.
- State-changing scripts preserve documented dry-run semantics: reads are allowed, filesystem or remote mutation is not.

## Entrypoints & Generation

- `scripts/ci/` contains merge/release guardrails; `scripts/maintenance/` contains generators, audits, and operator tooling; `scripts/build-data/` holds the registry, catalog and Safety Score generators.
- `scripts/lib/cli-args.mjs` owns strict parsing; `scripts/lib/automation-registry.mjs` owns generated-artifact routing.
- Use `npm run bootstrap:generated` for bootstrap-safe compile/serve inputs or `npm run bootstrap:generated:all` with full Git history to include history-derived inputs; regenerate affected tracked artifacts explicitly and use `npm run check:generated-artifacts` for freshness.

## Tests

- `scripts/__tests__/`, `scripts/maintenance/__tests__/`, `scripts/build-data/__tests__/`, and `scripts/test-utils/__tests__/`; their TypeScript coverage is selected by `tsconfig.test-typecheck.json`.

## Common Checks

- `npm run check:cli-args-policy`; `npm run check:script-entrypoints`; `npm run check:generated-artifacts`; `npm run typecheck:tests`.
