# CDP Shock-Coverage Refresh

Operational reference for the automated V9 CDP shock-coverage measurement.

CDP shock coverage is a score-bearing Safety Score fact with a **72-hour** policy freshness bound, ratified in `shared/data/safety-score-v9/methodology-policy-candidate-v1.json` under `semantic.backing.structural.cdp.stressMeasurementFreshness`. Past that inclusive bound the engine selects the reviewed legacy LCR instead; any resulting structural signal or rating change depends on the admitted mechanism facts, not a fixed per-asset score.

The [Shock Coverage Refresh](../../.github/workflows/shock-coverage-refresh.yml) workflow refreshes the canonical targets in `shared/data/safety-score-v9/shock-coverage-targets.json`.

## Cadence

`.github/workflows/shock-coverage-refresh.yml` measures at **03:41 UTC daily** (`41 3 * * *`), plus `workflow_dispatch` for a manual refresh from `main`. The `refresh` job requires `refs/heads/main` before checkout or credential use, so a feature-branch dispatch skips it; scheduled execution and main dispatch remain enabled. At the start of each run, `refresh` checks committed freshness against a 36h missed-day guard (`check-shock-coverage-freshness.ts --max-age-hours 36`) without aborting, proceeds to measure, attest, upload, and open any refresh PR, and fails at the end if the pre-run check detected a missed day or checker failure so `incident` alerts.

Nominal spacing between scheduled attempts is 24h against the 36h budget the post-measurement freshness check enforces, leaving 12h total block-age, scheduling and merge headroom. This is not a guaranteed successful-run SLA: a missed daily attempt requires prompt manual remediation. The freshness clock runs on the **pinned block timestamp**, not on merge time, so merge latency spends the same budget as scheduler latency; auto-merge (see [Merge path](#merge-path)) keeps that spend bounded by the required checks.

## What the workflow does

| Stage                     | Command                                                                     | Failure meaning                                          |
| ------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------- |
| Pre-run freshness guard   | `scripts/ci/check-shock-coverage-freshness.ts --max-age-hours 36`           | Committed measurements were already past 36h (missed daily attempt) or checker failed; recorded and surfaced after the refresh completes |
| Measure all targets       | `measure-cdp-shock-coverage.ts` (all canonical targets sequentially)        | No RPC endpoint served a complete position snapshot for a target |
| Attest journal replays    | `generate-safety-score-v9-shock-coverage-attestations.ts`                   | A journal did not replay byte-identically offline        |
| Regenerate registry       | `generate-safety-score-v9-shock-coverage-registry.ts`                       | Journal/registry projection is inconsistent              |
| Verify self-consistency   | both generators with `--check`                                              | A generated artifact is stale after its own run          |
| Assert scoring freshness  | `scripts/ci/check-shock-coverage-freshness.ts`                              | A target is missing, incomplete, unattested, or past the 36h refresh budget the check enforces (half the 72h policy bound) |
| Run shock-coupled tests   | `vitest` over the registry, extension-shock, and fact-set suites            | The refreshed data would fail the PR gate — the PR would be unmergeable |

`refresh` executes measurement, attestation, registry regeneration, consistency checks, freshness enforcement, and shock-coupled tests sequentially in one job before creating a branch, commit, or PR, so a partial measurement cannot create a partial PR.

Measurement writes each journal and its committed `<journal>.summary.json` projection together. Both generators discover through summaries, not raw bodies; the collector carries each parsed source into registry admission without reopening it. A summary written only during R2 upload would leave fresh measurements invisible and fail freshness checks. Both `shared/data/safety-score-v9/shock-coverage-measurements-v1.json` and `shared/data/safety-score-v9/shock-coverage-runtime.generated.json` are gitignored `compile-input` projections materialized by `npm run bootstrap:generated` (and `npm run bootstrap:generated:worker`) from the committed summaries and replay attestations, so refresh PRs commit only the updated summaries and `shock-coverage-replay-attestations-v1.json`.

### Replay attestations are load-bearing

`shared/lib/safety-score-v9/archetypes/cdp.ts` rejects any measurement where `exactReplayPassed` is false or `replayVerification` is null, with reason `stress-measurement-exact-replay-not-passed`. A journal committed without a matching attestation therefore scores exactly as if it were missing.

`generate-safety-score-v9-shock-coverage-attestations.ts` reuses passing attestations matching both journal path and SHA-256. It verifies the hash of any local raw journal and requires that journal for replay on a cache miss. A summary alone without a matching attestation aborts the run. Any divergence throws without writing. Re-running it with `--check` verifies the attestations file is current.

Each attestation entry carries its own `attestedAt` — the date that journal was actually byte-replayed. Cached entries keep their original date on later runs, and the registry projects the per-entry date, so a refresh only adds rows for newly attested journals and never rewrites historical `replayVerification` metadata. The file-level `attestedAt` only records the latest replay run.

## Merge path

`main` is a protected branch with `enforce_admins: true` and force-pushes disabled, so the workflow **cannot** push measurements directly. It pushes to `automated/shock-coverage-refresh` and opens (or force-updates) a pull request against `main`, the same automated-PR pattern the other refresh workflows use.

The workflow **arms squash auto-merge only for newly created PRs** through `open-automated-refresh-pr.ts --auto-merge` (`gh pr merge --squash --auto`). Updating an existing open PR force-updates its branch but does not re-arm auto-merge. Required checks remain the merge gate; a refresh parked on review can cross the 72h policy bound. Journals must replay byte-identically before a PR exists, but replay proves determinism, not RPC truthfulness. Automatic refresh merging is a deliberate freshness-over-review trade, not approval to bypass branch protection.

### Token

The PR step uses `SHOCK_COVERAGE_GITHUB_TOKEN`, falling back to the existing `OG_REFRESH_GITHUB_TOKEN`. A bot or PAT token is required so the automated PR triggers normal `pull_request` checks; the default `GITHUB_TOKEN` would not. The workflow fails with an explicit error when neither secret is set.

The measurement itself needs **no** credential. `shared/data/safety-score-v9/shock-coverage-targets.json` owns each target's public Ethereum or Base `rpcs` list. `scripts/lib/mechanism-measurement/shock-targets.ts` loads that canonical roster; edit the JSON roster, not the loader, to change endpoints. Measurements use per-endpoint failover.

## Manual refresh

```bash
npx tsx scripts/maintenance/measure-cdp-shock-coverage.ts
npx tsx scripts/maintenance/generate-safety-score-v9-shock-coverage-attestations.ts
npx tsx scripts/maintenance/generate-safety-score-v9-shock-coverage-registry.ts
node --import tsx scripts/lib/mechanism-measurement/upload.ts
npx tsx scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts --manifest-only
```

Measuring the same head block twice is idempotent: the measure script keeps the existing journal and verifies the new measurement matches it, rather than overwriting.

Target getter descriptors and family calls author canonical signatures, not
duplicate selectors; replay still rejects any signature, selector, calldata or
request-order mismatch against the original capture, so never regenerate captures
to accommodate a changed signature.

To byte-replay a journal, supply its original path even when only the companion summary is committed; [Replay and expiry](./safety-score-v9-readiness.md#replay-and-expiry) owns the resolution order and fail-closed behaviour. Simulation equality and code-pin checks remain mandatory:

```bash
npx tsx scripts/maintenance/measure-cdp-shock-coverage.ts --replay <journal-path>
```


## Capture storage and expiry

Capture storage, retention, and fail-closed replay are owned by [Mechanism Capture Storage and Replay](./safety-score-v9-readiness.md): see [Mechanism capture storage](./safety-score-v9-readiness.md#mechanism-capture-storage) and [Replay and expiry](./safety-score-v9-readiness.md#replay-and-expiry).

## Related

- [Report cards](../report-cards.md)
