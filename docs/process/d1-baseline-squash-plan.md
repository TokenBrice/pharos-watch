# D1 Baseline Squash Policy

Use this procedure to consolidate the post-baseline tail in `worker/migrations/`. The migration files and `worker/migrations/MANIFEST.md` are the inventory source of truth.

## Scheduling Gate

The July 30, 2026 squash (S-03 / P4-01) consolidated 0001–0227. Review another squash when either condition is met:

- about 12 months have passed since the previous baseline; or
- more than 30 active migrations have accumulated after the baseline. `npm run check:migrations` fails above `MAX_ACTIVE_MIGRATION_TAIL` (70). The gap leaves room for about one busy month (37 files in October 2026, 32 in November) to rehearse and release the squash.

Run `npm run check:migrations` for the current active/retired inventory. Crossing a threshold starts scheduling and rehearsal; it does not authorize an unsupervised production change. Retiring a feature's tables or Time Travel expiry does not itself satisfy either condition; the [completed Telegram cleanup inventory](../../worker/migrations/MANIFEST.md) records the operated drop.

### Baseline scope for #2408

The #2408 baseline absorbs the [100 assigned files from 0228 through 0328](../../worker/migrations/MANIFEST.md#squashed-individual-migrations-absorbed-into-the-0000-baseline-by-2408). Sequence 0250 was never assigned. Keep `0329_d1_read_scan_indexes.sql` and `0330_public_snapshot_archive.sql` active in that order. Preserve every later migration as an active file. Any migration change invalidates the rehearsal and requires a fresh freeze, comparison and review.

The signed [cleanup allowance](../../worker/migrations/MANIFEST.md#baseline-0000) applies only to fresh replay. Require the single original `blacklist_sync_state` seed, including all its values, and no other business rows. Verify the PSI unique index rejects a duplicate clock. Check 0329's nullable digits-only column and four indexes and 0330's archive constraints after both tails run. Preserve both measured-execution row tables, their indexes and the cohort tables. Physical cleanup (#2569) and archive deletion are separate operations.

The [#2408 release checklist](https://github.com/TokenBrice/pharos-watch/pull/2698) owns the dated go/no-go decision, expiry checks, operator coverage and isolation from [#2403](https://github.com/TokenBrice/pharos-watch/issues/2403). If the December 27, 2026 window is missed, the fallback is Sunday January 3, 2027 (`DEC-20261224-1`). Missing both requires a new decision. Require enough time to complete the protected release, probes and a full tick within the agreed window. Preserve the 24-hour freeze after activation even if the release is interrupted.

## Preconditions

- Schedule a Sunday low-traffic window, normally 03:00-05:00 UTC.
- Announce a soft migration freeze. Incident fixes may proceed only with an explicit announcement and a new rehearsal after the fix lands.
- Privately record the verified pre-window D1 Time Travel bookmark, exact ledger, deployed public and heavy Worker versions and compatible rollback floor.
- Use named scratch D1 databases and the remote-target flag for rehearsal. Do not validate a production squash only against the local emulator.
- Use the July 30 squash commit `5ea2d360f` as a historical implementation reference, then re-check current Wrangler behavior before executing.
- Before switching any existing target (including previews and restores), record both inventories and their hashes. Check the exact `0000_baseline.sql` ledger row and every filename from the frozen incremental tree, including the absorbed range and retained tail. Require `wrangler d1 migrations list <database> --remote` to report zero pending against **both** trees. A proposed tree alone cannot detect missing absorbed files. Stop on any gap or unavailable proof for a separately reviewed adoption plan. Never insert ledger rows or replay the baseline to repair adoption.
- The deploy workflow runs `npm run check:remote-d1-baseline-ledger` before the shared-D1 apply. It stops on any absorbed manifest filename missing from the production ledger and skips the apply when no active file is pending; [CI Deploy Sequence](../deployment-process.md#ci-deploy-sequence) owns the enforcement details.

## Procedure

1. Use two distinct, fresh named remote D1 databases. Apply the incremental history through the last migration selected for absorption to the first one.
2. Before applying any retained files, export the resulting schema and required seed rows into a replacement `0000_baseline.sql`, following the existing idempotent baseline style. Omit objects already removed under Completed Destructive Cleanup Operations in `worker/migrations/MANIFEST.md`. Deferred queue membership alone does not authorize removal; any additional cleanup must first satisfy that item's rollout gates and be approved and recorded there.
3. Finish applying the entire retained tail to the first database. Apply the replacement baseline followed by the identical tail to the second database. Repeat the ledger-driven apply on both and require no pending SQL. Check baseline idempotence separately on a fresh disposable fixture.
4. Compare user schema SQL, column defaults, constraints, foreign keys, index definitions and uniqueness, triggers, views and complete seed contents. Require clean integrity and foreign-key checks. The only permitted differences are the recorded destructive-cleanup removals applied in step 2; any other difference blocks the squash.
5. Point a preview Worker at the second database. Run the preview smoke set and one full cron tick; verify the cron ledgers and status probes show no migration-name coupling.
6. Move every absorbed filename into a new squash block in `worker/migrations/MANIFEST.md`. Archive absorbed DML reviews outside the active `Reviewed Data Migrations` section. If no active reviewed DML remains, first update and test the checker to permit an empty review table in that case. Keep retired entries and historical filenames explicit, and leave only the new baseline plus the unsquashed tail on disk.
7. If step 2 removed any object the current tree still creates, regenerate the fresh-replay schema manifest with `npm run check:migrations -- --write-schema-manifest` and confirm the `worker/migrations/EXPECTED_SCHEMA.txt` diff contains only those recorded destructive-cleanup removals. Then run `npm run check:migrations` and the normal focused Worker checks. Land the baseline, `worker/migrations/EXPECTED_SCHEMA.txt` (when regenerated), the manifest, and the file removals as one logical commit.
8. During the production window, repeat the exact-filename ledger and pending-list preflight for every existing target before the normal migration/deploy path. Require zero production migration SQL and an unchanged ledger. Wrangler skips the replacement baseline only when its exact filename is already recorded, not because absorbed filenames were applied; the replacement baseline is for fresh databases.
9. Verify both Worker activations. Observe a full cron tick and the standard production probes, then keep the migration freeze through a 24-hour soak.

## Failure And Recovery

- A rehearsal mismatch is a hard stop. Fix the generated baseline or restore the original tree and repeat both scratch-database runs.
- If production attempts to execute migration SQL, stop before the Worker deploy and investigate ledger/filename drift.
- If only the Worker is faulty, redeploy the recorded compatible Worker versions. Preserve the schema and the original ledger. Never replay the incremental tree on a fresh database initialized from the replacement baseline. Do not restore D1 for a code-only failure.
- If production data or schema was unexpectedly mutated, use the pre-window Time Travel bookmark, restore the prior migration tree, and redeploy the previous Worker.
- Do not renumber unsquashed migrations or reuse retired filenames. `npm run check:migrations` rejects checked-in retired or squashed filenames, duplicate sequence prefixes, and any divergence between `worker/migrations/` and `worker/migrations/MANIFEST.md`; a renumbering mirrored into the manifest in the same commit passes the check and is caught only by review.
