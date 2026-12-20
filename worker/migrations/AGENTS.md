# D1 schema lineage

- Check the [baseline](MANIFEST.md#baseline-0000), [active tail](MANIFEST.md#individual-migrations-current-active-files), squashed and retired entries before choosing the next unused sequence. Never reuse numbers or filenames. Update the manifest alongside SQL.
- `worker/migrations/0000_baseline.sql` is for fresh databases only. Before applying the squashed tree to an existing database, verify the exact baseline filename in the ledger. If absent, stop for the [adoption plan](../../docs/process/d1-baseline-squash-plan.md#preconditions).
- Check [rollout safety](MANIFEST.md#rollout-safety) and applicable cleanup or rollback sections. For squash work start with the [scheduling gate](../../docs/process/d1-baseline-squash-plan.md#scheduling-gate).
- Run `npm run check:migrations`, `npm run check:sql-safety` and affected store and handler suites in `worker/src/lib/__tests__/` and `worker/src/api/__tests__/`.
