# Dependency Network Operations

## Scope and Commands

The [Dependency Map contract](../dependency-map.md#dependency-coverage-audit) owns graph semantics and curation. This runbook owns the weekly production audit and monthly queue drain. The map publishes serial/basket relationships from the accepted Safety Score V9 graph; authored relationships and current live reserves can differ from a held publication.

Run a read-only report against current production inputs:

```bash
npm run audit:coverage -- --domain=dependency-coverage --prod
```

Without `--prod`, the report covers the authored registry. The local gate is `npm run check:dependency-review-gaps`, included in `check:structural`; a static gate cannot prove production graph invariants when report cards are absent.

Capture the full production JSON and a readable report, then reconcile that JSON with its authored graph:

```bash
npm run audit:coverage -- --domain=dependency-coverage --prod --json --report .tmp/dependency-coverage/audit.json
node --import tsx --input-type=module <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
import { renderDependencyCoverageAuditMarkdown } from "./scripts/lib/dependency-coverage-audit.ts";
const audit = JSON.parse(readFileSync(".tmp/dependency-coverage/audit.json", "utf8"));
writeFileSync(".tmp/dependency-coverage/audit.md", renderDependencyCoverageAuditMarkdown(audit));
JS
npm run audit:dependency-reconcile -- --audit .tmp/dependency-coverage/audit.json --report .tmp/dependency-coverage/reconciliation.md
```

The reconcile entrypoint is `scripts/maintenance/reconcile-dependency-graph.ts`. It requires a non-static dependency-coverage JSON report with `reportCardGraph` present. `--format=json` selects machine-readable reconciliation output; `--help` describes its strict CLI. Markdown is rendered locally from the single JSON capture, so both reports describe the same captured publication generation and timestamp. Use that JSON as the reconciliation's exact input.

The reconciliation lists static-only edges, published-only edges and weight differences. Differences are advisory and exit successfully; malformed input or CLI usage fails the command. A difference alone does not prove a missing dependency: compare authored reserve/variant/manual claims, admitted live reserve mappings and the accepted graph before deciding.

Keep three identities separate: the accepted publication's `provenance.publication` (validated Safety Score identity, `asOfSec`, `updatedAt`, source generations/digests, and health), the audit's `generatedAt` capture clock and `provenance.checkoutRevision`, and reconciliation's `auditCheckoutRevision` / current `checkoutRevision`. `publicationComparisonStatus` describes the comparison, not a new publication. Legacy missing provenance remains unknown and malformed supplied provenance fails; a newer capture never renews an older held publication.

## Weekly Failure Versus Advisory Findings

`.github/workflows/weekly-validation.yml` runs the production audit. Structural failures fail that weekly job and raise an alert, feeding the review queue. **The weekly production audit never blocks releases.** Do not add it as a required release check or weaken a structural rule to make the weekly job green.

The weekly workflow captures audit JSON at `.tmp/dependency-coverage/audit.json` and evaluates that same path. After the domain selector is removed, audit arguments are forwarded verbatim to the dependency-coverage parser. Use `--json --report <path>` for audit JSON; `--format=json` and `--report=<path>` are not supported by that audit parser.

The production failure lane covers report-card self-edges, duplicate edges and strongly connected components; target-disposition issues; review gaps for dependency-producing adapter mappings; and authored linked-slice dependency-kind mismatches. Existing authored review/provenance and structural rules remain governed by `scripts/ci/check-dependency-review-gaps.ts` and the audit generator.

The job compares the captured publication's methodology version with the checkout. A mismatch produces the named `checkout-production-skew` status and a workflow warning. During skew, published self-edges, duplicate edges and strongly connected components still fail, as do duplicate registry entries or invalid review provenance. Checkout-sensitive target lifecycle/reference/scoreability issues, missing or stale adapter reviews and authored dependency-kind mismatches remain visible but do not fail the weekly job until the publication matches the checkout. Static checks are unchanged. Matching methodology versions do not prove identical registry contents; reconciliation remains advisory.

`coinIdWithoutDepTypeCount` is zero-tolerance in the static and weekly production gates, including during checkout-production skew. The published runtime counter and kind mismatches also fail the weekly gate when versions match; skew leaves those checkout-sensitive counters advisory. Unlinked slices, symbol leads, additive split-position groups and static-versus-published reconciliation remain advisory. An additive split is not automatically a duplicate. Artifacts live under `.tmp/dependency-coverage/`: `audit.json`, `audit.md`, and `reconciliation.md`.

When the weekly job fails:

1. Read the failed counters and full artifact rows; keep the production capture and its timestamps.
2. Separate a malformed/unavailable capture from actual structural findings. An unavailable capture does not establish zero gaps.
3. Add unresolved claim groups to the durable ledger and triage structural findings immediately.
4. Repair the producer, review registry or authored claim using primary evidence. Do not edit audit output, bypass target-card admission, or restore stale reserve weights to manufacture coverage.
5. After normal publication, repeat the production report and reconciliation. Observe the first relevant weekly run; deployment success alone does not prove graph health.

## Monthly Drain and Reviewed Ledger

Use the `dependency-coverage-drain` skill monthly and after coverage drops or weekly alerts. Use the `reserve-research` skill for source identity, backing, custody and provenance evidence. Drain adapter gaps, target dispositions, material unlinked slices, symbol leads, duplicate/split groups and unverifiable published edges in dependent market-cap order. Unknown market cap remains unavailable, never zero; report those items separately.

The durable ledger is [`dependency-coverage-reviewed-ledger.json`](../../shared/data/coverage-dispositions/dependency-coverage-reviewed-ledger.json). It mirrors the v1 reviewed-history envelope of the compacted current-state Safety Score ledger segment `.github/artifacts/safety-score-missing-data-reviewed-ledger/0000.json`: `schemaVersion`, decision-field inventory, allowed decisions and a `decisions` array. Dependency entries add status and explicit dependent/upstream identity. Audit regeneration must not overwrite or prune it.

The ledger retains open seed rows as append-only history alongside subsequent dated review decisions. The audit validates the [ledger schema](../../shared/types/dependency-coverage-review.ts) and selects the latest `reviewedAt` per `claimGroupId`. Dated decisions supersede seeds. The last append breaks same-day ties. JSON `reviewLedger` contains full status counts and current claims with dependent market cap and `edgePresent` for the audited graph (null without an upstream ID). Markdown samples unresolved claims. Graph matches alone never close a claim. Seed rows are an investigation index, not independently verified evidence, and author no edge or weight.

For every actual review, append a dated decision with:

- Stable `claimGroupId`, `taskIds` (including NC IDs where available), dependent/upstream IDs, queue `workType` and `resolutionMode`.
- `status`: `resolved`, `deferred`, or `rejected`; keep unreviewed items `open`.
- `decision`: `evidence-refreshed`, `retargeted`, `withheld`, `deferred`, or `rejected`.
- `reviewedAt` and reviewer, primary evidence URLs with access dates and measurement blocks/times, rationale, `changeRefs`, remaining `sentinels`, `factsClosed`, and a concrete `nextReviewTrigger`.

Resolve each claim from its latest dated decision; retain earlier entries as history. Reopening a claim adds a decision rather than deleting the prior outcome. Do not bump `reviewedAt` when regenerating an audit or scheduling a reminder. Report queue counts, oldest unresolved first-seen date, oldest reviewed deferral and concrete blockers after each drain.

**Curation rule:** leads never create edges. Require current claim identity plus a measured basket weight with the correct denominator, or reviewed serial/mechanism semantics. Symbol matches, LP debt, protocol-wide backing and settlement currency alone are insufficient. Unverified bridge/intermediary claims stay on the coverage list until escrow is proven; verified look-through retains annotation and provenance. Evidence-refreshed, retargeted and withheld outcomes must land through the normal registry/adapter/admission path, not ledger edits alone.

## Offline Scenario Workflow

This is a separate hypothetical lane, not Worker cron or canonical score publication. [ADR-36](../architecture.md#adr-36) owns placement and generation binding; [modeled scenarios](../dependency-map.md#offline-modeled-scenarios) owns reader behavior. The [storage and retention procedure](#scenario-artifact-storage-and-retention) below owns commands, credentials and payload lifecycle.

## Scenario artifact storage and retention

The `dependency-scenarios` job in `.github/workflows/data-refresh.yml` runs daily at 02:17 UTC, serializes non-canceling writers, and has a 30-minute job timeout; publish keeps its own 15-minute write deadline. `shared/types/dependency-scenarios.ts` owns its daily producer interval and two-day freshness budget; hooks derive their one-day stale/two-day refetch windows from that interval. A newer accepted Safety publication still marks the artifact `earlier-generation`, even within that age budget. `worker/scripts/compute-dependency-scenarios.ts` uses the existing `stablecoin-db` D1 database and publication-bound replay rows; no new Cloudflare resource, namespace, binding or secret is required.

For an authorized production refresh, dispatch the workflow on `main`:

```bash
gh workflow run data-refresh.yml --ref main -f target=dependency-scenarios
```

The workflow job runs in the protected `production` environment and uses `CLOUDFLARE_D1_WRITE_API_TOKEN` (account D1: Edit only; it falls back to `CLOUDFLARE_API_TOKEN` until provisioned) and `CLOUDFLARE_ACCOUNT_ID` for D1 access. Plan captures the accepted publication directly from D1; it needs no `PHAROS_API_KEY`. To reproduce its stages from the repository root, use an ignored output directory:

For local read-only D1 exports, a valid Wrangler OAuth session can be used with `CLOUDFLARE_API_TOKEN` unset if the token in `.env.local` lacks D1 scope. Never print credentials or substitute an invented token.

Clean checkouts must run `npm run bootstrap:generated` before the exact plan CLI. The workflow already requests `bootstrap-generated: "true"` from the shared setup action; the registered lifecycle supplies the generated report-card registry fingerprint, Worker catalog and evaluation-build manifest. Do not run plan against a partially bootstrapped import graph or hand-author generated fingerprints.

```bash
node --import tsx worker/scripts/compute-dependency-scenarios.ts --mode plan --out-dir agents/dependency-scenarios/manual
node --expose-gc --import tsx worker/scripts/compute-dependency-scenarios.ts --mode compute --out-dir agents/dependency-scenarios/manual --input agents/dependency-scenarios/manual/capture.json --publication agents/dependency-scenarios/manual/publication.json
node --import tsx worker/scripts/compute-dependency-scenarios.ts --mode publish --out-dir agents/dependency-scenarios/manual
```

`plan` reads the accepted `report-cards:v9` publication, its health, `report-cards:v9:accepted-replay-base:v1` plus `report-cards:v9:accepted-replay:v1`, and the optional private generation-bound provenance sidecar `report-cards:v9:publication-provenance:v1` in one D1 SELECT, then uses the normal storage decoders and public projection. This prevents HTTP cache lag or a concurrent publication from pairing different generations. The canonical publisher writes the replay rows and either upserts or deletes `report-cards:v9:publication-provenance:v1` atomically with the accepted publication (leaving existing provenance untouched on held runs), keeping stored and public report-card schemas unchanged. Plan rejects missing publication/health/base/delta rows, inconsistent retention clocks, a mismatched provenance sidecar, a base-input mismatch, or an accepted-publication mismatch rather than using mutable prepare-time inputs; when the provenance sidecar is present, plan writes `provenance.json`, and when absent (pre-cutover), clears any stale `provenance.json`. Immediately after deploying this storage change, wait for a successful canonical publication before running plan. `compute` requires replay publication/base-input/build identity, candidate/fact/result digests, the publication clock, and all captured published score/rating/partial-evidence baselines to match the raw replay; failures log the mismatching component keys and hashes. Published grades are reproduced, never copied: grade hysteresis is applied to a separate projection from the capture's checksummed `sourceAdmissionBaseline`, which must match every served grade and `gradeHold` exactly and supplies the artifact's published grades. `plan` fails `accepted-publication-replay-baseline-unavailable` on a capture without that field (v1/v2), never inferring one, and compute fails the same way if such a capture serves a held grade; explicit `null` is a genuine bootstrap. Plan also writes the exact two retained rows as `accepted.raw.json`. `--mode resolve-source --trusted-ref <ref>` freezes the ref, refuses a shallow history, and writes `source.json` naming the compatible evaluator commit: when `provenance.json` is present (populated from the build-time `--define __PHAROS_EVALUATOR_COMMIT_SHA__` and `CF_VERSION_METADATA.tag` = `sha-<commit>`), it verifies that `evaluatorCommitSha` is a valid 40-hex first-parent ancestor of `<ref>` (and that any committed manifest at that commit matches `evaluationBuildDigest`), and otherwise falls back to the newest first-parent commit whose committed evaluator manifest matches `evaluationBuildDigest`, parsed as data, never executed; missing post-cutover provenance fails `dependency-scenario-source-provenance-missing`, and absent, untrusted, unknown-domain or malformed matches fail. The scheduled workflow checks out full history, resolves against its own frozen `github.sha`, and exposes the commit, digest and registry ref as step outputs. It adds that commit as a detached worktree, installs it with its own `.nvmrc` and lockfile, bootstraps, and requires `generate:safety-score-v9-evaluation-build -- --check`, a clean `git diff`, and exact equality between the rebuilt `SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST` and the accepted `evaluationBuildDigest`. Without credentials, that checkout restores `accepted.raw.json` through its own `capture-report-cards-fixed-input.ts --accepted-cache-export` (registry fingerprint-verified) and runs `compute` into a separate directory with absolute paths (binding `evaluatorCommitSha` from `provenance.json` into `artifact.verified.sha256` when present while preserving pre-cutover stamp bytes when absent); a checkout whose readers cannot parse the capture fails. Only `artifact.json` and its stamp return; current Node and code then publish against plan's `publication.json` and optional `provenance.json`. The uploaded artifact adds `source.json` and still excludes captures and the publication. It runs three shocks per root for up to 15 publication-bound direct-exposure hubs, producing `artifact.json` and metrics including `acceptedPublicationVerified`, roots, scenarios, rows, and failures. Omitting `--publication` is a local replay only, not authorized publication evidence; use a fresh output directory without a retained `publication.json`, and do not run `publish` on it.

`compute` prepares one run-local immutable baseline with `createV9ContagionScenarioEvaluator()`: admitted facts plus compact score, grade, pillar and partial-evidence rows, never a retained full baseline trace set. Every hypothetical scenario still evaluates the entire cohort and clones its changed roots independently; scenario order cannot leak assumptions into later results. The nine-scenario resource probe uses the same path with unchanged 128 MiB publication / 256 MiB scenario old-space limits and 90-second matrix wall allowance.

If replay-delta serialization exceeds the codec ceilings or fails compression, canonical publication continues and logs `safety_score_v9_replay_capture_retention_failed`; neither retained replay row advances. Plan then rejects their earlier generation. Resolve the named serialization failure before expecting an offline refresh; never bypass the generation gate.

For a plan-mode report-card schema rejection, preserve the exact failing response bytes/hash, issue paths/card IDs, accepted publication/base-input/evaluation-build identities, and the verified active Worker release SHA/version alongside the workflow SHA. Reconcile `scoreTrace.evidenceResponsibility.facts` against the producer and schema from that release: the facts-summary issue can mean either witness-count mismatch or owner-obligation-summary mismatch; its A/B wording alone does not diagnose an A/B cause violation. Do not weaken refinements, discard facts, substitute an empty cohort, or diagnose from a newer unbound response. HTTP `503` capture failures are a different boundary and do not prove a schema defect. A repaired release still needs an ordinary scheduled plan → accepted-equivalent compute → immutable readback → marker run within the 172,800-second freshness budget.

Responsibility summaries must count the same canonical causal-root set emitted by the public facts. A source-less scoring witness that repeats one local root is an alias of that source obligation, not a new multi-root obligation. The public-response fixture pins both witnesses, the critical flag and strict schema rejection of an inconsistent summary. The repaired deterministic boundary is not proof of the exact historical failing subcondition.

Scenario bodies and current storage use schema 2 / `dependency-scenarios:v2:*`; the public `/api/dependency-scenarios/v1` route intentionally stays versioned independently. Current readers do not fall back to v1 cache rows. Legacy `dependency-scenarios:v1:*` removal is a separate destructive release after old-reader/rollback-floor closure, with exact key/byte/count/identity and restore proof, a durable R2 export retained indefinitely, and a recorded Time Travel bookmark. Never delete legacy rows as a workaround for plan failure or mutate the v2 marker manually.

The hosted workflow preserves the validated artifact for 14 days before publishing. `publish` requires the accepted-equivalence `artifact.verified.sha256` stamp binding publication generation, base-input generation, evaluation-build identity, methodology version and exact payload SHA-256 through canonical JSON. It rechecks those identities before remote writes, schema-validates the artifact, writes `dependency-scenarios:v2:artifact:<sha256>`, verifies exact payload readback, then advances and verifies `dependency-scenarios:v2:latest` as the commit marker. Readers resolve only that marker's payload; validation or immutable readback failure never advances latest. New plan/compute attempts invalidate old stamps, preventing local replay-only publication. Never advance the marker manually or edit artifact bytes to bypass equivalence.

Payloads at or below `DEPENDENCY_SCENARIO_CHUNK_BYTES` (32,000 UTF-8 bytes) retain their single cache-row representation. Larger payloads use ordered immutable `dependency_scenario_payload_chunks` rows keyed by content-addressed payload ID and zero-based chunk index, with byte length and SHA-256 per row. UTF-8 code points are never split. Even worst-case SQL quote escaping leaves each single-statement write below D1's 100,000-byte statement and 2,000,000-byte row limits. Writes are serial (one statement per call), with no oversized D1 batch or connection fan-out.

Chunk publication requires live reader activation proof, for both scheduled and manual CLI runs. Before staging any chunks and again before committing their manifest, the publisher validates the deploy-owned `worker-active-version:public` row and probes the uncached public scenario endpoint. It requires HTTP success, `X-Dependency-Scenario-Storage: d1-chunks-v1`, and `X-Dependency-Scenario-Reader-Version` equal to the marker's exact UUID; that header comes from `CF_VERSION_METADATA.id`, never the release tag. The marker must remain on that UUID around the probe and before latest advances. An absent/malformed marker, old reader, mismatched version or failed probe produces `dependency-scenarios-chunk-reader-unavailable` without advancing latest. Fitting single-row artifacts remain publishable without capability proof. The probe is read-only and cancels its body before the next connection; it does not renew scenario freshness.

All chunks are written first, then read back in index order. Count, contiguous indices, byte lengths, per-chunk hashes and the whole payload hash must agree before writing/readback of the `d1-chunks-v1` manifest at `dependency-scenarios:v2:artifact:<sha256>` and only then the existing latest marker. Conflicting immutable chunks are never overwritten. The Worker reassembles and verifies the complete set against the manifest and content-addressed key before artifact schema admission; missing/corrupt chunks yield `unavailable` with `artifact-read-failed`, never partial modeled data. Existing single-row v2 payloads remain readable.

After verified marker readback, `DEPENDENCY_SCENARIOS_RETAINED_ARTIFACT_COUNT` keeps the newest 24 manifests/bodies (about 24 days at daily cadence, fewer with extra manual refreshes) plus the marker target. The latest-target exclusion is inside the cache DELETE statement, protecting a marker that changes during pruning. Chunk retention runs next, deleting at most 500 rows per refresh whose D1 `created_at` is older than a 24-hour grace period, protecting every retained cache payload, latest/current payload, any set with a recent chunk, and every live `writing:<attempt-uuid>` marker. Each chunk publication writes/readbacks its own writing marker before chunks and removes only that attempt's marker on completion/failure. A 15-minute mutation deadline and bounded remote calls prevent an expired attempt from resuming writes after the grace period; crashed attempts become prunable after 24 hours. Finally, up to 50 expired writing markers are removed per refresh. Pruning failure remains a warning after verified publication, not a rollback or publication failure; the next successful publication retries it. Migration `0264_dependency_scenario_chunks.sql` adds only schema/clock/index objects, with no backfill or destructive historical cleanup.

Roll out `0264_dependency_scenario_chunks.sql` before the public Worker reader. The publication gate enforces reader activation before any chunk manifest can commit; observe the first successful chunk publication and uncached read afterward. Preserve the pre-window D1 Time Travel bookmark, migration ledger and Worker version. Worker rollback does **not** revert D1 schema, chunks or markers: a chunk-capable Worker is required to read a chunk manifest. Keep rollback inside the chunk-capable reader floor, or pause scenario refreshes and restore an explicitly verified retained single-row pointer before routing traffic to an old reader. An unproven reader stops new chunk publication but does not rewrite existing latest. Never fabricate a marker or delete chunks as rollback. Restore D1 only for unexpected data/schema mutation with the verified pre-window bookmark, not a code-only rollback.

After the workflow completes, read the uncached public endpoint:

```bash
curl --fail-with-body https://api.pharos.watch/api/dependency-scenarios/v1
```

Verify `artifact.sourcePublicationGenerationId`, base-input/build identity, `computedAtSec`, cohort, assumptions, and per-asset failures against the run's saved artifact. The response freshness names both source and currently accepted publication generations, `ageSec`, `budgetSec: 172800`, and a machine-readable reason for every non-current status:

- `current`: generations match and artifact age is within budget.
- `earlier-generation`: accepted generation has changed within budget. Numbers must be labelled with modeled generation and age, never represented as current.
- `stale`: age exceeds budget; modeled numbers are withheld.
- `unavailable`: artifact or accepted identity is missing/unreadable, artifact validation failed, or artifact clock is in the future; modeled numbers are withheld.

An accepted publication can rotate after a successful run; earlier-generation alone is not corruption. In Exposure mode, confirm the selected cohort root has the selector and assumptions, generation/age/budget labels, and Published → modeled view. NR and missing stored rows are not numeric changes. Canonical cards and journals remain independent.

On failure, retain workflow logs and the saved capture/publication/artifact when available. Capture mismatch or baseline disagreement rejects compute: obtain a fresh coherent plan and rerun rather than weakening the gate. Artifact validation or payload readback failure must not advance latest; inspect the failing D1 operation and rerun the normal workflow after repair. Marker readback failure requires inspecting the marker and its payload before claiming publication. Pruning failure only logs a warning after verified publication and retries on the next successful run; do not roll back good data for that warning. Missing commit data or accepted identity yields unavailable; repair the source/read path, never fabricate a generation. Scheduling delay may leave committed data earlier-generation or stale. Record the first actual production run and endpoint freshness separately from deployment success.

## Verification and Handoff

Follow [Testing: Smallest adequate check per area](../testing.md#smallest-adequate-check-per-area) for changed producers and registries. Run `npm run check:dependency-review-gaps` for local structural review, focused producer tests for behavior changes, then the production report and reconciliation against the new accepted publication. Record checks actually exercised, publication/supply clocks, outcomes, deferred prerequisites and remaining alert risk. The skill facade is maintained by `node scripts/maintenance/sync-agent-skills.mjs --write`; `npm run check:agent-skills` checks its frontmatter and mirrors.
