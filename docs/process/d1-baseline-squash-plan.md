# D1 Baseline Squash Policy

Use this procedure to consolidate the post-baseline tail in `worker/migrations/`. The migration files and `worker/migrations/MANIFEST.md` are the inventory source of truth; this document intentionally does not duplicate their current counts or range.

## Scheduling Gate

The latest squash (`0000_baseline.sql`, #2408) consolidated migrations 0001–0328 in its isolated Sunday release window (earliest 2026-12-20); the previous squash (S-03 / P4-01) landed on 2026-07-30 and consolidated 0001–0227. Review another squash when either condition is met:

- about 12 months have passed since the previous baseline; or
- more than 80 active migrations have accumulated after the baseline.

Run `npm run check:migrations` for the current active/retired inventory. Crossing a threshold starts scheduling and rehearsal; it does not authorize an unsupervised production change. Retiring a feature's tables or Time Travel expiry does not itself satisfy either condition; the [completed Telegram cleanup inventory](../../worker/migrations/MANIFEST.md) records the operated drop and defers baseline cleanup.

## Preconditions

- Schedule a Sunday low-traffic window, normally 03:00-05:00 UTC.
- Announce a soft migration freeze. Incident fixes may proceed only with an explicit announcement and a new rehearsal after the fix lands.
- Record the current D1 Time Travel bookmark and deployed Worker version.
- Use named scratch D1 databases and the remote-target flag for rehearsal. Do not validate a production squash only against the local emulator.
- Use the latest squash commit (#2408; the previous one is `5ea2d360f`) as the implementation reference, then re-check current Wrangler behavior before executing.
- For every existing target (including preview databases and Time Travel restores), run a two-part preflight before switching trees or applying migrations: (1) against the frozen pre-squash inventory through 0328, verify zero pending migrations (every absorbed migration 0228–0328 already applied; stop for reconciliation on any gap, because a target missing absorbed tail migrations would silently pass the squashed tree's pending list with zero pending); and (2) read `SELECT name FROM d1_migrations WHERE name = '0000_baseline.sql';` and run `wrangler d1 migrations list <database> --remote` against the proposed tree, requiring the exact replacement-baseline filename in the ledger and no pending baseline. Absorbed migration names do not satisfy the baseline prerequisite. If either check fails, stop for a separately reviewed baseline-adoption plan; do not insert a ledger row or replay the baseline as an improvised fix.
- The deploy workflow runs `npm run check:remote-d1-baseline-ledger` immediately before the shared-D1 apply; [CI Deploy Sequence](../deployment-process.md#ci-deploy-sequence) owns the enforcement details.

## Procedure

1. Apply the complete current migration tree to a fresh rehearsal D1 database.
2. Export the resulting schema and required seed rows into a replacement `0000_baseline.sql`, following the existing idempotent baseline style. Omit objects already removed under Completed Destructive Cleanup Operations in `worker/migrations/MANIFEST.md`. Deferred queue membership alone does not authorize removal; any additional cleanup must first satisfy that item's rollout gates and be approved and recorded there.
3. Apply the proposed squashed tree to a second fresh D1 database.
4. Compare `sqlite_master`, index lists, trigger definitions, and seeded row counts between both scratch databases. The only permitted differences are the recorded destructive-cleanup removals applied in step 2; any other difference blocks the squash.
5. Point a preview Worker at the second database. Run the preview smoke set and one full cron tick; verify the cron ledgers and status probes show no migration-name coupling.
6. Move every absorbed filename into a new squash block in `worker/migrations/MANIFEST.md`. Archive absorbed DML reviews outside the active `Reviewed Data Migrations` section. If no active reviewed DML remains, first update and test the checker to permit an empty review table in that case. Keep retired entries and historical filenames explicit, and leave only the new baseline plus the unsquashed tail on disk.
7. If step 2 removed any object the current tree still creates, regenerate the fresh-replay schema manifest with `npm run check:migrations -- --write-schema-manifest` and confirm the `worker/migrations/EXPECTED_SCHEMA.txt` diff contains only those recorded destructive-cleanup removals. Then run `npm run check:migrations` and the normal focused Worker checks. Land the baseline, `worker/migrations/EXPECTED_SCHEMA.txt` (when regenerated), the manifest, and the file removals as one logical commit.
8. During the production window, repeat the exact-filename ledger and pending-list preflight for every existing target before the normal migration/deploy path. Verify zero migration SQL attributable to the squash. Wrangler skips the replacement baseline only when its exact filename is already recorded, not because absorbed filenames were applied; the replacement baseline is for fresh databases.
9. Observe a full cron tick and the standard production probes, then keep the migration freeze through a 24-hour soak.

## Failure And Recovery

- A rehearsal mismatch is a hard stop. Fix the generated baseline or restore the original tree and repeat both scratch-database runs.
- If production attempts to execute migration SQL, stop before the Worker deploy and investigate ledger/filename drift.
- If only the Worker is faulty, redeploy the previous Worker version. Do not restore D1 for a code-only failure.
- If production data or schema was unexpectedly mutated, use the pre-window Time Travel bookmark, restore the prior migration tree, and redeploy the previous Worker.
- Do not renumber unsquashed migrations or reuse retired filenames. `npm run check:migrations` rejects checked-in retired or squashed filenames, duplicate sequence prefixes, and any divergence between `worker/migrations/` and `worker/migrations/MANIFEST.md`; a renumbering mirrored into the manifest in the same commit passes the check and is caught only by review.
