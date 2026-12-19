# Safety Score V9 Equivalence Harness

> **Agent navigation** — Grep the heading you need instead of reading wholesale: When to use it · Why the replay is a fair test · Prerequisites · (a) Export a production capture · [Historical release and data separation](#historical-release-and-data-separation) · [Local D1 and offline-object exercise](#local-d1-and-offline-object-exercise) · (b) Replay a capture at a given commit · (c) Diff a baseline replay against a candidate replay · (d) Pre-activation sweep · (e) Post-deploy first-cycle check · Triaging a non-empty diff · Artifact hygiene · [Optional worked-example diagnostics](#worked-example) · Related.

Operational procedure for proving that a code change either leaves published Safety Score V9 output unchanged or moves only a reviewed, declared set of grades.

The harness freezes one production compiler input, replays it through the V9 pipeline at two commits, and diffs the two replay artifacts. A refactor that is genuinely score-neutral produces an empty diff; anything else names the asset and the field that moved.

Every later task that says "verified against the harness runbook" means the procedure on this page.

## When to use it

| Situation                                                     | Gate                                      | Expected result                                  |
| ------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------ |
| Score-neutral refactor, dedup, or extraction                   | `--assert-empty`                          | `EMPTY DIFF — normalized score-output equality`   |
| Intentional score change with stable grades and rating statuses | `--assert-grade-stable`                  | Drift entries reported, zero grade/status changes |
| Intentional release with reviewed grade/status changes          | `safety-score-v9:movers --assert-declared` | Every grade/status change declared in the observed direction |
| Before activating a score-neutral candidate stack in production | Pre-activation sweep                    | Both captures empty at both commits               |
| Immediately after a score-neutral cutover deploy               | Post-deploy check                         | Replay at the pre-cutover commit matches the live publication |

`npm run safety-score-v9:anchor-gate -- --replay <path>` is a calibration sniff check, not the production-acceptance gate. Its contract supports minimum-grade anchors (including publication-clock time boxes), archetype-set dominance and maximum-grade adverse pins; thresholds come from the supplied policy. Retired pair comparisons and numeric-score pins are not supported. Any future rule of either form needs explicit approval and its own acceptance tests. Gate-only simplifications must preserve the complete verdict JSON on the same pinned replay and clock; they do not change scoring methodology or release thresholds.

Pinned shared-file edits require the same proof even when the changed export is API-only. For example, preserving an empty median as null in `shared/lib/peg-utils.ts` still rotates evaluation-build identity: regenerate the manifest mechanically with the source change and require normalized equality on both accepted base-plus-enrichment captures at their own frozen scoring clocks. An API or UI regression test is not an evaluator-equivalence receipt.

Curve route-default and composite-descriptor normalization uses the corrected expanded route catalog as its fixed parity baseline, including declaration order and own optional-key presence. Pair that full route/policy comparison with identical mocked pinned-block calldata and observation clocks; it does not replace the authorized manifest regeneration or either accepted base-plus-enrichment `--assert-empty` replay. No route activation or methodology-version bump follows from this representation-only change.

Removing a test-only export from pinned `shared/lib/peg-score.ts` is likewise a neutral evaluator release, not a scoring-formula change. Migrate missing-history, NAV-admission and four-year-window tests to the actual scorer/caller, then include the source deletion in the authorized bundled manifest refresh with both accepted-capture `--assert-empty` proofs, pre-activation sweep and first-cycle check. No methodology-version bump follows from the dead-export removal alone.

Accepted-baseline schema consolidation in `publication-assessment.ts` is also pinned evaluator work, not a build-neutral projection-only edit. Preserve exact serialized baseline/lender strings and all admission refinements, regenerate the manifest in the authorized release train, and require `--assert-empty` for both accepted captures at their fixed clocks; schema-derived type consolidation alone does not establish equivalence.

Withdrawing retained fatal reserve evidence is an intentional admission change, not a neutral refactor. Declare affected reserve-backed assets and dependent Backing inputs by mechanism before candidate replay; clean captures must remain equivalent apart from other declared changes. Frozen inputs may already contain the previously admitted reserve projection, so an empty replay alone cannot exercise the store repair: pair it with the focused legacy-decoding, scoring-map and accepted-seal regressions.

Measured-history expiry is an intentional source-admission change. Declare assets whose DEX constituents expire at the fixed consumer clock before comparing candidates: removing an expired minimum can raise retained capacity, while losing eligible successes can reduce maturity and route eligibility. Do not classify expiry as a new execution failure or zero. Frozen Safety inputs already contain producer-summarized route history, so identical-byte replay alone cannot exercise this producer repair; pair the accepted-capture comparisons with history, persistence, join and actual scoring-clock regressions, and compare producer summaries at the same clock. Preserve publication ceilings and original quote clocks in that comparison.

Selected-redemption-payout corrections are intentional Exit movers, not score-equivalence fixes. Before candidate inspection, declare token-endpoint valuation/dependency changes and payout-authoritative impairment separately: single outputs can move to full impairment, reserve-only incidents can cease to bind, and unweighted baskets keep identity with unknown share. Compare both accepted captures at their original clocks without rederiving captured redemption rows; pair that replay with real-config producer/output-review and weighted/unweighted availability regressions because frozen rows may predate the producer repair. Preserve missing token prices and route terms rather than forcing fiat-par equivalence, and inspect the next admitted producer generation separately.

Measured EVM hash binding is an intentional admission cutover: declare withdrawal of number-only profiles and unavailable hash reads before candidate inspection, including any resulting route/maturity/Exit changes. Retained source hashes and clocks cannot be fabricated to force equivalence. Pair both frozen-capture comparisons with same-height/different-hash quote-plan, verifier/fetch and retained-JSON admission regressions. Frozen inputs cannot prove provider EIP-1898 support or CryptoSwap executed-refusal acquisition; bounded configured-endpoint preflight and the first productive measured/CryptoSwap generations remain separate activation requirements. Outer kill-probe failure is operational, not new semantic failure or measured zero.

Measured-target FX withdrawal is an intentional admission change. Before candidate inspection, declare targets whose non-USD fallback lacks fresh, non-future per-peg evidence, including legacy source-stage references without retained source policy. Pair both accepted-capture replays at their original clocks with price-validation and all affected measured-family inventory regressions: frozen Safety rows already contain upstream USD valuations and cannot alone exercise target construction. Preserve fresh daily-cadence controls, independently admitted market/NAV references and carried-spot fences. Combine fatal-reserve, payout, history, hash/probe and FX admission changes in one coordinated methodology activation; build identity alone proves neither expected movers nor the next productive producer generation.

## Why the replay is a fair test

`prepare-safety-score-v9-input` writes the publication-exact compiler input to the private D1 cache row `report-cards:fixed-input:exact` on the hourly `:16` tick of the `16,46` charts slot (a one-hour producer cycle). `compute-safety-score-v9` reads that row at `:22` and publishes `report-cards:v9`.

Two properties make the replay equal to production:

- The producer compiles the publication with `publishedAtSec = fixedInput.clockSec` in `worker/src/lib/safety-score-v9/publication-runner.ts`, which `worker/src/cron/compute-safety-score-v9.ts` invokes. Replaying with `--published-at <capture clockSec>` therefore reproduces the exact publication clock, not an approximation; use the symbol rather than a brittle source line as the maintenance anchor.
- Compilation is offline, with no network, D1, or wall-clock reads. Evaluation-build identity pins the candidate's runtime closure from captured fixed-input normalization through extension construction, fact-set compilation, evaluation and projection, including executable admission schemas and reviewed score-input data. Reviewed `.json` inputs hash their stable parsed value (domain `v2`): whitespace/key order never rotate identity, values, dates, array order and null/absent/zero do, and malformed or unsafe JSON fails; TypeScript, including data-directory modules, stays byte-hashed. Capture-only network observers/producers and build-time generators are outside that closure; admitted capture output remains exact-input/fact-digest-bound. SHA-addressed capture acquisition may read R2 and cache verified bytes locally. Capture-time replay freezes registry and input clocks, not checkout compiler/evaluator, policy or non-transfer overlays. Determinism is not historical production equivalence; frozen V3 parsing likewise preserves format/bytes, not historical evaluator output.

The prepare-time `report-cards:fixed-input:exact` row excludes compute-time supply attribution, both reserve and supply evidence journals, peg provenance, and transfer materiality. Base-only replay is not accepted-publication equivalence. Export accepted base plus enrichment using `--accepted-cache-export`, or dependency-scenario `--mode plan` from [the offline scenario runbook](../runbooks/dependency-network.md#offline-scenario-workflow). Both verify retained content identities and retention clocks: `--accepted-cache-export` ties the retained clock to the base capture clock; plan ties it to the live publication clock and fails as `accepted-publication-replay-retention-clock-mismatch` on disagreement. Preserve both journals' cause, responsibility and rejection metadata even though excluded from the base digest; null transfer enrichment never permits loading current observations.

Private peg provenance uses the historical `verifiedOnlyDiagnostic` field as a legacy-backfill-excluded scenario, not an all-verified score or a numerical upper bound. Low-provenance and unprovenanced live events remain included; only `legacy-backfill-unprovenanced` is omitted. Preserve exact seed/generation/clock binding and inclusive-result equality; the scenario never replaces the score-bearing inclusive peg row or exposes private event bytes.

`worker/scripts/diff-safety-score-v9-replays.ts` drops two separately-owned key families at every depth — `VOLATILE_KEYS` (per-run publication identity and capture timing) and `VERSION_ACTIVATION_KEYS` (pinned-build and methodology-identity digests plus `policyVersion`, which move only on a deliberate version activation) — and matches per-asset cards by `id`, so a reordered or resized card array reports real drift instead of an index shift.

Comparators reject missing card arrays, empty/duplicate IDs and inconsistent score/grade/status projections before normalization. Full replay artifacts additionally undergo pure schema, asset-set, generation, fact/result-digest and identity-coherence validation in `worker/scripts/lib/safety-score-v9-replay-validation.ts`. That layer does not compile or pin either artifact's policy/build to the current checkout.

Internal replay diagnostic shape is not public/scoring identity: newly produced dumps omit unused local Backing policy/trace stamps and Exit horizon-winner summaries. Retained old dumps remain immutable and readable; compare public cards and canonical compact/evaluated-set identities rather than requiring raw diagnostic JSON byte equality across that cleanup.

The movers CLI lives at `worker/scripts/diff-safety-score-v9-movers.ts` behind the unchanged `safety-score-v9:movers` alias. Full-artifact validation parses the retained capture through its native v4 or legacy v3 schema before deriving the matching base-input digest; the compiler's narrower common projection is not an artifact admission contract.

For weekly retrospective production-history review, use the separate [Safety Score movement ledger](../scripts.md#safety-score-movement-ledger). It reads 120-day change-only compact publication rows and accepted/held attempt lineage, reports missing baselines, and labels identity boundaries as non-comparable rather than causal proof. It is not the `safety-score-v9:movers` frozen-input gate and does not substitute for replay/equivalence or exact accepted-publication reproduction; no pre-deployment journal history is backfilled.

Exact reproduction is a separate intended-revision operation: use a trusted checkout at the recorded source SHA, recorded policy/build, verified frozen registry, capture input/clock, expected output and accepted enrichment (both journals and explicit null transfer materiality). `reproduceSafetyScoreV9Replay` requires that context and verifies rebuilt pipeline equality. A normalized empty diff is not bit-identical artifact equality or expected-activation proof; independently check intended release identities.

> **Any redemption row-shape change is a payload identity event and needs a baseline re-cut.**
> The redemption payload fingerprint hashes the *whole* stored row, not a V9-relevant projection of it.
> Adding, renaming, or removing a stored field on a redemption row therefore rotates the
> fingerprint even when no value the evaluator reads has changed; object-key order is canonicalized. A changed payload stops
> matching. Treat it like a registry edit: cut a fresh baseline capture on the new shape and diff
> against that, rather than reading the resulting drift as a scoring result or reaching for
> `--allow-registry-mismatch`. A declared-but-inert passthrough field is not exempt: inertness is a
> property of the evaluator, and the fingerprint is taken before the evaluator runs.

## Prerequisites

- A Wrangler session authorized for the production Cloudflare account with D1 read on `stablecoin-db`: interactive `npx wrangler login`, or `CLOUDFLARE_API_TOKEN` in the environment. An expired session fails the export with:

  ```
  ✘ [ERROR] Not logged in. Your auth token has expired and could not be refreshed, and the
  environment is non-interactive. Run `wrangler login` in an interactive terminal or set a
  CLOUDFLARE_API_TOKEN.
  ```

  Do not improvise a credential. Re-authenticate in an interactive terminal, or stop and report the export as blocked.

- `jq`.
- `PHAROS_API_KEY` (ignored root `.env.local`) for the post-deploy step; `GET /api/report-cards/v9` requires `X-API-Key`.
- A working directory: `mkdir -p agents/v9-captures`. `agents/` is gitignored — see [Artifact hygiene](#artifact-hygiene).

## (a) Export a production capture

### Accepted publication, including enrichment

Read both retained rows in **one SELECT** from `worker/`. Publication storage writes them atomically, so a single query cannot pair the base from one publication with the delta from another:

```sh
date_stamp="$(date -u +%Y%m%d-%H%M)"
cd worker
npx --no-install wrangler d1 execute stablecoin-db --remote --json \
  --command "SELECT key, value, updated_at FROM cache
             WHERE key IN ('report-cards:v9:accepted-replay-base:v1',
                           'report-cards:v9:accepted-replay:v1')" \
  > "../agents/v9-captures/accepted-${date_stamp}.raw.json"
cd ..
npm run report-cards:capture-fixed-input -- \
  --accepted-cache-export "agents/v9-captures/accepted-${date_stamp}.raw.json" \
  --output "agents/v9-captures/accepted-${date_stamp}.json"
```

The capture CLI requires one successful query result, exactly one row per retained key, equal retention timestamps, the retained base's scoring clock, checksum-valid envelopes, matching base/publication generations and matching pipeline-gap identity. It exports `kind:"safety-score-v9-accepted-publication-capture"` with the restored fixed input, retained `publicationGenerationId`, raw transfer generation (including rejected observations), and a fingerprint-verified registry snapshot. Supply and journal projections are restored verbatim; partial transfer packets stay partial. This is restoration, not a new supply producer or a change to methodology.

If the local registry no longer matches production, pass `--registry-ref <capture-time-git-sha>` to capture; do not substitute today's registry or combine a current delta with an older base. Replay consumes the embedded registry snapshot for accepted captures as it does for registry captures. Historical accepted captures without an embedded snapshot remain supported with the existing explicit registry-ref/current-curation replay modes. As with every replay, current evaluator/policy and non-transfer overlays still come from the checkout: accepted bytes do not alone prove equality to a historical production score.

`--registry-ref` resolves only trusted local Git commits and archives that commit's package import map, catalog sources, generator and reviewed transfer rows into an isolated scratch package. Catalog generation and `#pharos-full-catalog` resolution both stay inside that archive even when the caller's current catalog differs. The reconstructed registry must still match the capture's fingerprint; an unavailable commit, invalid archive or mismatched registry fails closed rather than falling back to today's catalog.

The trusted registry archive is written to a temporary file and extracted from disk, not buffered through a fixed-size child-process stdout limit. Extraction, catalog generation and fingerprint admission still fail closed, and the temporary package is removed on success or failure.

```sh
clock_sec="$(jq -r '.fixedInput.clockSec' "agents/v9-captures/accepted-${date_stamp}.json")"
npm run safety-score-v9:replay -- \
  --input "agents/v9-captures/accepted-${date_stamp}.json" \
  --published-at "$clock_sec" \
  --output "agents/v9-captures/accepted-${date_stamp}.replay.json"
```

`--accepted-cache-export` is mutually exclusive with `--exact-cache-export` and `--normalized-only`; neither a single prepare-time envelope nor a base-only normalized export can claim accepted-publication enrichment.

### Historical release and data separation

Archiving is **best effort** after the accepted publication commits, so coverage can have permanent gaps, and an index row is not proof that the object is still retrievable: export fails on missing objects, checksum/byte-count mismatch or identity drift. A gap means the row selected by a boundary query is the latest known archived input, not necessarily the immediately preceding accepted production publication. Archive coverage, retention, lifecycle and gap-evidence accounting are owned by [the accepted capture archive](../report-cards.md#accepted-capture-archive-and-historical-replay) and [the archive CLI contract](../scripts.md#safety-score-historical-capture-archive).

To measure a release against historical data, take the **exact UTC deployment instant from its deployment record**, resolve the last **archived** publication strictly before it, export its paired inputs and accepted publication, restore the capture, and replay on the candidate checkout. A calendar date alone selects midnight and is not the boundary of an intraday release:

```sh
mkdir -p agents/v9-captures/historical
# Replace this example with the exact deployment timestamp from the deployment record.
release_time="2026-10-08T12:00:00Z"
# Audit retained accepted-attempt gaps around the deployment before claiming complete coverage.
npx tsx worker/scripts/export-safety-score-capture-archive.ts list \
  --from 2026-10-07 --to 2026-10-09 --gaps \
  > agents/v9-captures/historical/coverage.json
npx tsx worker/scripts/export-safety-score-capture-archive.ts boundary \
  --before-time "$release_time" > agents/v9-captures/historical/index.json
generation="$(jq -r .generation_id agents/v9-captures/historical/index.json)"
npx tsx worker/scripts/export-safety-score-capture-archive.ts export \
  --generation "$generation" \
  --output agents/v9-captures/historical/accepted.raw.json \
  --cards-output agents/v9-captures/historical/accepted.cards.json
npm run report-cards:capture-fixed-input -- \
  --accepted-cache-export agents/v9-captures/historical/accepted.raw.json \
  --output agents/v9-captures/historical/capture.json
# If registry admission fails, rerun capture with --registry-ref <trusted-capture-time-sha>.
# Do not bypass the fingerprint check or substitute the current registry.
clock_sec="$(jq -r .fixedInput.clockSec agents/v9-captures/historical/capture.json)"
npm run safety-score-v9:replay -- \
  --input agents/v9-captures/historical/capture.json --published-at "$clock_sec" \
  --output agents/v9-captures/historical/candidate.replay.json

# The diff CLI expects pipeline.candidate on BOTH sides. Accepted cards are a
# publication, not a full replay: compare the same explicit projection.
jq '{pipeline:{candidate:.}}' agents/v9-captures/historical/accepted.cards.json \
  > agents/v9-captures/historical/accepted.projection.json
jq '{pipeline:{candidate:.pipeline.candidate}}' agents/v9-captures/historical/candidate.replay.json \
  > agents/v9-captures/historical/candidate.projection.json
npm run safety-score-v9:diff -- \
  --baseline agents/v9-captures/historical/accepted.projection.json \
  --candidate agents/v9-captures/historical/candidate.projection.json
```

`--before-time` accepts nonnegative integer Unix seconds or a validated ISO-8601 timestamp ending in `Z` (seconds with optional millisecond precision), and compares publication clocks strictly before that instant. Existing `--before YYYY-MM-DD` retains its UTC-midnight semantics. The `--before build:<digest>`, `policy:<digest>` and `methodology:<version>` selectors are **retrospective**: they find the predecessor of an already archived transition into an identity, not an unpublished future release boundary. Permanent archive gaps mean the selected row is the latest known archived input, not necessarily the immediately preceding accepted production publication.

This is the **release delta on the archived input**, including checkout evaluator/policy and non-transfer overlays. The comparator reports normalized candidate-output drift, not bit-identical bytes, a complete full-replay diff, or proof that a particular code edit caused each change. Identity keys are normalized separately; check the intended candidate build/policy identities independently. The archive contains exact accepted output, but not a source commit or the complete historical checkout. To check historical equivalence, run the same capture under a trusted checkout matching the recorded methodology/policy/build and its capture-time curation, project that replay identically, then diff against `accepted.projection.json` with `--assert-empty`. Resolve the matching source revision from deployment/release records; never infer it from a digest or claim a current-build replay reproduces an older build.

For **data deltas**, select consecutive archived generations with unchanged methodology, policy digest and evaluation-build digest (`list --from ... --to ...` exposes those identities), export both accepted cards, wrap each as `{pipeline:{candidate:<publication>}}`, and diff them. This reports observed same-identity publication movement, including data/operational effects; it does not establish independent causal attribution, and missing archive rows prevent a claim of consecutive production coverage. Replaying both captures under one candidate build similarly measures its response to those two inputs without mixing in a build boundary. Do not compare a pre-release capture with a post-release capture and call the entire difference a release effect.

#### Local D1 and offline-object exercise

The exporter supports `--local` for its index and `--source-dir` for exact object bytes, so the same real archived generation can be exercised without production writes. First obtain `historical/index.json` with the remote `boundary` command above (or save a selected real index row from `list`). From the repository root, with read-capable R2 measurement credentials in the environment, download its object and prepare a **local-only** index fixture:

```sh
node --import tsx --input-type=module <<'NODE'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createR2MeasurementsClient } from './scripts/lib/r2-measurements-client.ts';
import { sqlString } from './scripts/lib/remote-d1.ts';
import { SafetyScoreCaptureArchiveIndexSchema } from './worker/scripts/lib/safety-score-capture-archive.ts';
import { archiveObjectKey } from './worker/src/lib/safety-score-v9/capture-archive-contract.ts';
const row = SafetyScoreCaptureArchiveIndexSchema.parse(JSON.parse(readFileSync('agents/v9-captures/historical/index.json', 'utf8')));
if (row.r2_key !== archiveObjectKey(row)) throw new Error('archive key mismatch');
const bytes = await createR2MeasurementsClient().get(row.r2_key);
if (bytes === null) throw new Error('archived R2 object unavailable');
const path = resolve('agents/v9-captures/historical/objects', row.r2_key);
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, bytes);
const columns = ['generation_id', 'published_at', 'methodology_version', 'policy_digest',
  'evaluation_build_digest', 'r2_key', 'object_sha256', 'object_bytes', 'archived_at'];
const values = columns.map(name => typeof row[name] === 'number' ? String(row[name]) : sqlString(row[name]));
writeFileSync('agents/v9-captures/historical/local-index.sql',
  `INSERT OR REPLACE INTO safety_score_capture_archive (${columns.join(',')}) VALUES (${values.join(',')});\n`);
NODE

# Only on a fresh LOCAL fixture, initialize the baseline (includes 0263) and tail.
# Skip initialization if the local archive table already exists. For an existing
# older database, first verify the frozen inventory per the baseline preflight.
(cd worker && npx wrangler d1 migrations apply stablecoin-db --local)
(cd worker && npx wrangler d1 execute stablecoin-db --local \
  --file ../agents/v9-captures/historical/local-index.sql)
generation="$(jq -r .generation_id agents/v9-captures/historical/index.json)"
npx tsx worker/scripts/export-safety-score-capture-archive.ts export \
  --local --source-dir agents/v9-captures/historical/objects \
  --generation "$generation" \
  --output agents/v9-captures/historical/accepted.raw.json \
  --cards-output agents/v9-captures/historical/accepted.cards.json
```

Continue with the `report-cards:capture-fixed-input`, replay, projection and diff commands above. The local exercise consumes the same recorded checksums/identities and verifies the same bytes; it is not a deployment or a remote migration. The source directory preserves the complete R2 key under its root, not just the generation filename. A pruned/missing real row or object is an unavailable historical input, not permission to fabricate a fixture and describe it as production evidence.


### Prepare-time base only

Run from `worker/` so Wrangler resolves `wrangler.toml`. First confirm the row exists and note its age, so you know which producer cycle you are about to freeze:

```sh
cd worker
npx --no-install wrangler d1 execute stablecoin-db --remote --json \
  --command "SELECT key, updated_at, length(value) AS value_bytes
             FROM cache WHERE key = 'report-cards:fixed-input:exact'"
cd ..
```

Then export the row itself, stamping the file with the UTC time of the capture:

```sh
date_stamp="$(date -u +%Y%m%d-%H%M)"
cd worker
npx --no-install wrangler d1 execute stablecoin-db --remote --json \
  --command "SELECT value FROM cache WHERE key = 'report-cards:fixed-input:exact'" \
  > "../agents/v9-captures/capture-${date_stamp}.raw.json"
cd ..
```

`--json` suppresses the Wrangler banner and emits a parseable array of result sets. The row is a compressed `gzip-base64` envelope that the producer refuses to store above 1,900,000 bytes, so this is a large but single-row read.

Strip the SQL wrapper. Either form is a valid replay input:

```sh
# Preferred: verify the envelope checksum, generation, capture kind, and schema,
# then write a registry-bound capture wrapper containing the normalized fixed input.
npm run report-cards:capture-fixed-input -- \
  --exact-cache-export "agents/v9-captures/capture-${date_stamp}.raw.json" \
  --output "agents/v9-captures/capture-${date_stamp}.json"

# Alternative: keep the compressed envelope verbatim. The replay CLI re-verifies
# it through the same production parser.
jq -r '(if type == "array" then .[0] else . end).results[0].value' \
  "agents/v9-captures/capture-${date_stamp}.raw.json" \
  > "agents/v9-captures/capture-${date_stamp}.envelope.json"
```

Read the capture's scoring clock — every replay of this capture uses it verbatim:

```sh
# From the normalized capture
jq -r '(.fixedInput // .).clockSec' "agents/v9-captures/capture-${date_stamp}.json"

# From the compressed envelope
jq -r .payload "agents/v9-captures/capture-${date_stamp}.envelope.json" \
  | base64 -d | gunzip | jq -r .clockSec
```

Also record the capture's identity — `sourceGeneration` is present on both the envelope and the normalized capture, and the normalized capture additionally carries the content-derived `baseInputGenerationId`:

```sh
jq -r '(.fixedInput // .) | {sourceGeneration, baseInputGenerationId, clockSec}' \
  "agents/v9-captures/capture-${date_stamp}.json"
```

Two captures sharing a `sourceGeneration` are the same producer cycle and do not count as two samples.

## (b) Replay a capture at a given commit

Check out the commit you want to measure, then:

```sh
clock_sec="$(jq -r '(.fixedInput // .).clockSec' agents/v9-captures/capture-20260807-1500.json)"
commit="$(git rev-parse --short HEAD)"
npm run safety-score-v9:replay -- \
  --input agents/v9-captures/capture-20260807-1500.json \
  --output "agents/v9-captures/replay-${commit}-20260807-1500.json" \
  --published-at "${clock_sec}"
```

Name every artifact `replay-<commit>-<capture stamp>.json`. The commit is what the diff attributes drift to; a replay whose provenance is unclear is not evidence.

The replay writes canonical byte-stable JSON. The published response lives at `pipeline.candidate`; its `cards` array carries one card per asset.

Asset-local extension or fact failures do not abort a replay: the asset is quarantined to producer-failed NR, exactly as the producer would publish it, and named in `pipeline.quarantines` with its code and `<field path>: <reason>` message; its dependents appear in `pipeline.quarantineAffectedAssetIds`. Check both before diffing. A quarantine in a replay of an older capture against newer curation — for example a review dated after the capture clock — is a replay artifact, not a regression, and must be read like the future-dated reserve reviews that the replay CLI refuses without `--allow-future-reviews`.

### Capture-time registry replay

Prepare-time `report-cards:capture-fixed-input --exact-cache-export` exports wrap the normalized input as
`{kind:"safety-score-v9-registry-capture", fixedInput, registrySnapshot}`.
Accepted exports use `{kind:"safety-score-v9-accepted-publication-capture", publicationGenerationId, fixedInput, transferMaterialityGeneration, registrySnapshot}`.
A v3 delta also carries the required-nullable checksummed `sourceAdmissionBaseline` (the prior accepted baseline grade hysteresis consumed; unique sorted IDs, clock no later than the capture); a v4 delta adds the required-nullable `laneScreening` block recording the exact lane certificates and descriptors the publication consumed; readers accept v1–v4 and writers emit v4 (v3 baseline: Safety 10.35; v4 lane screening: Safety 10.39).
The snapshot contains the full active/frozen/dead registry identity projection,
its recomputed fingerprint, and separately digest-bound transfer reviews.
Keeping full registry rows rather than a flag-only projection lets replay
recompute the original fingerprint, not merely trust a claimed identity.
This is an operator export format; the production D1 envelope is unchanged.

For an older capture with only a fingerprint, supply a trusted local commit:

```sh
npm run safety-score-v9:replay -- \
  --input agents/v9-captures/capture-20260904-1100.json \
  --output agents/v9-captures/replay-registry-20260904.json \
  --published-at 1788509806 \
  --registry-ref 83ee5baede53181d2fc07fd43a7acd103f0f562f
```

`--registry-ref` accepts a 7–40-character lowercase hexadecimal commit SHA.
The loader exports that commit's `shared/` and catalog-generation scripts to
ignored scratch under `agents/v9-captures/registry-scratch/`, rebuilds its
catalog, computes the registry fingerprint with the generator's shared
algorithm, and removes the temporary tree even on failure. It never fetches
Git history. Only use trusted local commits: their catalog loader executes.
The same flag on `report-cards:capture-fixed-input` embeds that verified registry.
Without the flag, export verifies the local registry before embedding it;
a mismatch requires the correct ref, never an invented snapshot.

Replay uses an embedded snapshot automatically. If both it and a ref are
present, registry fingerprints and transfer-review digests must agree.
Malformed snapshots, missing refs, and capture/snapshot mismatches fail closed.
The NAV validator and baseline extension use snapshot classifications and
metadata, never today's classifications. No NAV rows are discarded.
Every ordinary replay preserves captured redemption observations and base generation.
Only `--rederive-current-redemption` requests the current-producer scenario for
undisclosed-reviewed fee rows and rows whose captured observation carries
`feeEvidence: "undisclosed-reviewed"`; it reseals changed bytes and records the source generation.
The option is rejected with accepted captures, embedded registry wrappers or `--registry-ref`.

The registry fingerprint does **not** identify every V9 overlay or the evaluator.
Transfer reviews are loaded from the same ref and separately digest-bound to
avoid future-dated live reviews; policy, other V9 overlays, and evaluation-build
identity remain checkout-owned. Retain the original publication and evaluator
revision for a production-result comparison. See the recovered capture mapping
and digest limitations in [Mechanism Capture Storage and Replay](./safety-score-v9-readiness.md#recovered-capture-time-registries).

`--normalized-only` retains the plain normalized export for current-curation
workflows such as the expiry sweep. It cannot be combined with `--registry-ref`.

### `--allow-registry-mismatch`

A capture records the registry fingerprint of the tree it was taken from, and the replay refuses to score it against a different registry. That refusal is what makes an ordinary replay a clean code-only measurement, so it must stay on by default. A frozen capture stops replaying after any change to the fully merged stablecoin registries—including base files, domain sidecars, lifecycle/listing inputs, or the dead registry—that rotates the fingerprint. `--allow-registry-mismatch` is the operator's explicit acceptance of that mismatch: the replay proceeds against the local registry rows and adopts the capture's registry identity so the pipeline's internal identity checks stay coherent. The resulting diff no longer isolates the code change — it measures **code and curation together**, and it must be partitioned by attribution (which drift entries belong to a methodology change, which to each curation commit, which to neither) before any of it is read as an equivalence result. An entry that lands in no attribution class is a finding, not noise. The flag is replay-only; the production publication path never sets it and its fingerprint check is unchanged.

With a registry-bound wrapper, `--allow-registry-mismatch` explicitly selects the
local registry instead of the embedded snapshot (snapshot integrity remains checked).
It remains a code-plus-current-curation comparison with existing NAV validation,
but does not implicitly rederive redemption. To request that scenario, use a plain
normalized capture with `--allow-registry-mismatch --rederive-current-redemption`.
Combining mismatch with `--registry-ref` is rejected.

## (c) Diff a baseline replay against a candidate replay

```sh
npm run safety-score-v9:diff -- \
  --baseline agents/v9-captures/replay-<baseline-commit>-<stamp>.json \
  --candidate agents/v9-captures/replay-<candidate-commit>-<stamp>.json \
  --assert-empty
```

| Mode                    | Passes when                                    | Stdout                                        | Exit |
| ----------------------- | ---------------------------------------------- | --------------------------------------------- | ---- |
| `--assert-empty`        | Every field matches after identity-key removal | `EMPTY DIFF — normalized score-output equality (activation identity checked separately)` | 0 |
| `--assert-empty`        | Anything moved                                 | `DIFF: N entries` plus up to 50 entries (stderr) | 1  |
| `--assert-grade-stable` | No card changes grade or rating status         | `drift entries: N; grade flips: 0`             | 0    |
| `--assert-grade-stable` | A card changed grade/status, disappeared, or appeared | the same counts, plus one `FLIP <id>` line per card (stderr) | 1 |
| neither flag            | Empty diff                                     | the full JSON diff and diagnostic attribution   | 0; non-empty diff exits 1 |

The diff assertions are mutually exclusive. Use `--assert-empty` for score-neutral work and `--assert-grade-stable` for intentional score drift with unchanged grades, rating statuses, and card census.

### Expected-movers gate for an intentional multi-grade release

When a reviewed release intentionally changes grades, neither diff assertion is the right contract. Run the same baseline and candidate replays, then compare their card sets with the mover gate:

```sh
npm run safety-score-v9:movers -- \
  --before agents/v9-captures/replay-<baseline-commit>-<stamp>.json \
  --after agents/v9-captures/replay-<candidate-commit>-<stamp>.json \
  --manifest agents/v9-captures/expected-movers-<stamp>.json \
  --json agents/v9-captures/movers-<stamp>.json \
  --markdown \
  --assert-declared
```

The manifest declares grade/availability transitions, not score targets. `from`/`to` may be `NR` or null; optional `ratingStatusFrom`/`ratingStatusTo` must agree with them:

```json
{
  "movers": [
    {
      "id": "<asset-id>",
      "from": "<baseline-grade>",
      "to": "<candidate-grade>",
      "reason": "<reviewed causal reason>",
      "workstream": "<release workstream>"
    }
  ]
}
```

`--assert-declared` fails on undeclared grade/status changes or directions inconsistent with `from`/`to` and any explicit rating-status declaration. Same-grade score moves, pillar/cap changes, appeared/disappeared assets and declared-but-absent transitions remain review findings; they do not fail this gate automatically and must be resolved before release.

Manifest IDs must be unique/nonempty, grade/status transitions supported/coherent, and rationale/workstream nonempty. Malformed declarations fail before mapping; this does not strengthen `--assert-declared` into an exact-manifest/census gate. Manually close absent declarations, appeared/disappeared assets and same-grade findings.

Use this mode only after the expected set is derived from reviewed behavior and before looking at the candidate output. Do not turn an unexpected flip into a declaration merely to make the gate green. Multi-grade releases keep the same capture identity, fixed-clock replay, two-capture sampling, and artifact-hygiene rules as the equivalence harness; replace the empty-diff assertion with the declared-movers gate for each capture.

### Monotonicity guard (`--assert-monotone`) and standing nightly sweep

`safety-score-v9:movers` enforces an anti-monotonicity-inversion gate via `--assert-monotone`, which is also implied automatically by `--assert-declared` with no opt-out flag:

```sh
npm run safety-score-v9:movers -- \
  --before agents/v9-captures/replay-<baseline-commit>-<stamp>.json \
  --after agents/v9-captures/replay-<candidate-commit>-<stamp>.json \
  --assert-monotone
```

- **Fail-closed preconditions (exit `2`):** Both replay artifacts must share an identical `pipeline.fixedInput` (`baseInputGenerationId`, `clockSec`, and payload/source fingerprints) and include `pipeline.evaluatedSet.assets`. Missing evaluation traces or mismatched captures fail immediately with exit code `2`.
- **Scoped violation detection (exit `1`):** Any asset whose published `score` rises, `preCapScore` rises, or `ratingStatus` elevates (`pipeline-gap`/`not-rated` → `rated`) is checked across five scoped channels — rising pillar (evaluated strictly against that pillar's own witnesses so unrelated-pillar weakening does not false-fail a legitimate rise), dropped deployment adjustment alongside weakening, removed/loosened binding cap alongside weakening, rating-status elevation on weakening, and parent-propagated rises across the dependency DAG — using six witness codes (`observation-state-regressed`, `unknown-priced-weight-increased`, `evidence-inventory-shrunk`, `deployment-adjustment-dropped-on-weakening`, `cap-removed-on-weakening`, `unknown-credit-raised`).
- **Strict waivers:** Rare, owner-approved exceptions must be declared in `monotonicityWaivers` inside `--manifest` with an exact non-wildcard asset `id`, `workstream`, `reason` (≥ 20 chars), `ownerApprovalRef`, non-empty `witnessCodes` covering every emitted witness code on that asset, and `expiresOn` (calendar-validated `YYYY-MM-DD` via `ReviewDateSchema`, checked against each capture clock). Expired or unused waivers fail the gate; pass repeatable `--before`/`--after` pairs in one invocation to verify a shared manifest across multiple captures (a waiver counts as used if any capture pair in the run triggers it, while single-pair runs remain strictly per-pair).
- **Standing nightly sweep:** `npm run safety-score-v9:check-monotonicity` runs in Nightly Validation (`v9-monotonicity` job, wired into `nightly-red`) offline over the full active registry with synthetic multi-chain bridge shares, verifying zero score rises, zero `preCapScore` rises, zero new quarantines, and zero monotonicity violations under whole-profile bridge expiry (`reviewedAt = "2020-01-01"`), whole-profile bridge retirement tombstones, per-route retirement across every reviewed `external-lock-mint` route, and a deterministic binding (`≥ 10%` share) active-bridge-incident lapse/retirement pass, plus separate oracle profile and applicability lapses that also check Control under binding caps, a common-mode evidence addition and reorder check, and a negative self-test proving `--assert-monotone` catches counterfactual removed-evidence rises and exit-2 preconditions. Pass `--capture <path>` to run the same sweep against a real production capture. `--extended` additionally runs three advisory evidence-loss sweeps that report score/preCap rises without failing the command: live-reserve row removal with a realistic fallback census (advisory pending curated-vs-live reserve calibration), `exit-execution-route-removal` (meaningful with `--capture`), and `ECONOMIC_PARTITION_V1` chain-row drop, keeping the offline extended monotonicity baseline visible without breaking the nightly job; the nightly job does not pass `--extended`.

### Full local-registry mover comparison

Use this for an intentional code-plus-curation release such as the v10.43
global-native incident join. An ordinary accepted-capture replay uses its embedded
registry and can silently omit newly authored route metadata from the comparison.
The candidate must pass `--allow-registry-mismatch` to evaluate the complete local
registry. Keep captured redemption and enrichment; do not pass
`--rederive-current-redemption`, `--registry-ref` or a cohort filter.

Run from the candidate checkout. `baseline_tree` must name an existing clean
checkout of the exact production revision whose build/policy matches the capture;
record both revisions and retain the uncommitted candidate diff if applicable.
The plan command below reads production without computing/publishing scenarios.

```sh
baseline_tree=/absolute/path/to/reviewed-production-checkout
candidate_tree="$PWD"
date_stamp="$(date -u +%Y%m%d-%H%M)"
release_dir="$candidate_tree/agents/v9-captures/v10.43-$date_stamp"
mkdir -p "$release_dir"
( set -a; . ./.env.local; set +a
  node --import tsx worker/scripts/compute-dependency-scenarios.ts \
    --mode plan --out-dir "$release_dir" )
clock_sec="$(jq -r '.fixedInput.clockSec' "$release_dir/capture.json")"
jq '.fixedInput | {sourceGeneration, baseInputGenerationId, clockSec}' \
  "$release_dir/capture.json" > "$release_dir/capture-identity.json"
( cd "$baseline_tree"
  npm run safety-score-v9:replay -- \
    --input "$release_dir/capture.json" --published-at "$clock_sec" \
    --output "$release_dir/baseline.replay.json" )
jq '{pipeline:{candidate:{cards:.cards}}}' "$release_dir/publication.json" \
  > "$release_dir/accepted-cards.json"
# Restore publication-time grade hysteresis and match the default-wire export.
( cd "$baseline_tree"
  node --import tsx --input-type=module - \
    "$release_dir/baseline.replay.json" "$release_dir/baseline-cards.json" <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
import { applySafetyScoreV9GradeHysteresis } from "./shared/lib/safety-score-v9/grade-hysteresis.ts";
import { projectKeyedExitBreakdown } from "./worker/src/lib/report-cards-v9-projection.ts";
import { resolveV9PublicWitnessTexts } from "./shared/types/safety-score-v9-public-witness-texts.ts";
const [inputPath, outputPath] = process.argv.slice(2);
const replay = JSON.parse(readFileSync(inputPath, "utf8"));
if (replay.sourceAdmissionBaseline === undefined) throw new Error("accepted-publication-replay-baseline-unavailable");
const candidate = applySafetyScoreV9GradeHysteresis(replay.pipeline.candidate, replay.sourceAdmissionBaseline);
const cards = candidate.cards.map(projectKeyedExitBreakdown).map(({ reserveCompositionAdmission: _diagnostic, ...card }) => resolveV9PublicWitnessTexts(card));
writeFileSync(outputPath, JSON.stringify({ pipeline: { candidate: { cards } } }));
NODE
)
npm run safety-score-v9:diff -- \
  --baseline "$release_dir/accepted-cards.json" \
  --candidate "$release_dir/baseline-cards.json" --assert-empty
# Stop on a reproduction mismatch; verify build/policy/registry identity separately.
# Before candidate replay, author the prospective reviewed expected-movers.json here.
npm run safety-score-v9:replay -- \
  --input "$release_dir/capture.json" --published-at "$clock_sec" \
  --allow-registry-mismatch --output "$release_dir/candidate-local.replay.json"
# Intentional drift makes this diff exit 1; retain and review its complete output.
npm run safety-score-v9:diff -- \
  --baseline "$release_dir/baseline.replay.json" \
  --candidate "$release_dir/candidate-local.replay.json" \
  > "$release_dir/full.diff.json"
npm run safety-score-v9:movers -- \
  --before "$release_dir/baseline.replay.json" \
  --after "$release_dir/candidate-local.replay.json" \
  --manifest "$release_dir/expected-movers.json" \
  --json "$release_dir/movers.json" --markdown --assert-declared \
  > "$release_dir/movers.md"
```

Inspect every mover, quarantine, appeared/disappeared card, declared-but-absent
transition and same-grade score/pillar/cap change. Attribute code and curation
separately; unknown drift stops release. Judge movers against the reviewed
v10.43 expectations ([V9 history](../report-cards.md#history)).
Downward score movement occurs only where the resolved status binds.
Repeat the complete sequence on a second independent capture at least 90 minutes
later, with a different `sourceGeneration`. Hold the release for owner review,
scope-rule review and witness-removal probes; after approval, section (e)'s first
accepted-cycle equivalence remains separate production acceptance.

## (d) Pre-activation sweep

One capture proves the candidate stack reproduces one market state. It does not prove the change is neutral across the input variation the producer actually sees, so activation requires **two captures taken a few production cycles apart**.

1. Export capture **A** (step a).
2. Wait at least three producer cycles — the input job commits once per hour on the `:16` tick (the `:46` chart tick only catches up), so **≥ 3 hours** — and export capture **B**. Confirm `sourceGeneration` differs between the two captures.
3. Replay each capture at baseline `main` and at the candidate stack head (four replays, each with its own capture's `clockSec`):

   ```sh
   git checkout main
   # replay A -> replay-<main>-A.json ; replay B -> replay-<main>-B.json
   git checkout <candidate-head>
   # replay A -> replay-<cand>-A.json ; replay B -> replay-<cand>-B.json
   ```

4. Run both diffs. Both must be empty:

   ```sh
   npm run safety-score-v9:diff -- --baseline agents/v9-captures/replay-<main>-A.json \
     --candidate agents/v9-captures/replay-<cand>-A.json --assert-empty
   npm run safety-score-v9:diff -- --baseline agents/v9-captures/replay-<main>-B.json \
     --candidate agents/v9-captures/replay-<cand>-B.json --assert-empty
   ```

A single empty diff is not authorization to activate. Two empty diffs across two independent production cycles are the sweep; anything less is an untested cutover.

## (e) Post-deploy first-cycle check

A green deploy proves Worker activation, not that the newly-live code republishes the same numbers. Close that gap on the **first** post-cutover publication.

Choose the checks by the reviewed release contract. A neutral release uses the pre-cutover comparison below. When a neutral release activates reserve admission diagnostics, also run exact-code steps 1–4 for the same first accepted generation. A release with intentional movers uses exact-code equivalence and the separate mover attribution in step 5.

### Neutral release: pre-cutover comparison

1. Wait for the first complete producer pair after the cutover Worker version is live: `prepare-safety-score-v9-input` normally runs at `:16`, followed by `compute-safety-score-v9` at `:22`. Check for conditional preparation at `:46` and recovery at `:52` when identifying the first accepted generation.
2. Export the accepted post-cutover capture, including enrichment (step a, `--accepted-cache-export`), and fetch its publication:

   ```sh
   # Subshell so the sourced credentials do not outlive the fetch.
   ( set -a; . ./.env.local; set +a
     curl -sf "https://api.pharos.watch/api/report-cards/v9" \
       -H "X-API-Key: ${PHAROS_API_KEY}" \
       -o agents/v9-captures/live-v9-<stamp>.json )
   ```

   Confirm the matching generation: the publication's `safetyScoreIdentity.baseInputGenerationId` must equal the accepted capture's `fixedInput.baseInputGenerationId`, and its publication generation must match the capture's `publicationGenerationId`. If production advances, take a fresh pair rather than diffing across generations.

3. Replay the post-cutover capture at the **pre-cutover** commit (step b).
4. Project the served publication to the card array the diff CLI keys on. For the replay, restore publication-time grade hysteresis from its retained accepted baseline, project the keyed Exit breakdown, omit `reserveCompositionAdmission`, and resolve witness texts to match the default API response. Run the helpers from the **pre-cutover** checkout.

   ```sh
   jq '{pipeline:{candidate:{cards:.cards}}}' \
     agents/v9-captures/live-v9-<stamp>.json > agents/v9-captures/live-cards-<stamp>.json
   node --import tsx --input-type=module - \
     agents/v9-captures/replay-<pre-cutover-commit>-<stamp>.json \
     agents/v9-captures/replay-cards-<stamp>.json <<'NODE'
   import { readFileSync, writeFileSync } from "node:fs";
   import { applySafetyScoreV9GradeHysteresis } from "./shared/lib/safety-score-v9/grade-hysteresis.ts";
   import { projectKeyedExitBreakdown } from "./worker/src/lib/report-cards-v9-projection.ts";
   import { resolveV9PublicWitnessTexts } from "./shared/types/safety-score-v9-public-witness-texts.ts";
   const [inputPath, outputPath] = process.argv.slice(2);
   const replay = JSON.parse(readFileSync(inputPath, "utf8"));
   if (replay.sourceAdmissionBaseline === undefined) throw new Error("accepted-publication-replay-baseline-unavailable");
   const candidate = applySafetyScoreV9GradeHysteresis(replay.pipeline.candidate, replay.sourceAdmissionBaseline);
   const cards = candidate.cards.map(projectKeyedExitBreakdown).map(({ reserveCompositionAdmission: _diagnostic, ...card }) => resolveV9PublicWitnessTexts(card));
   writeFileSync(outputPath, JSON.stringify({ pipeline: { candidate: { cards } } }));
   NODE

   npm run safety-score-v9:diff -- \
     --baseline agents/v9-captures/replay-cards-<stamp>.json \
     --candidate agents/v9-captures/live-cards-<stamp>.json \
     --assert-empty
   ```

Expect bit-identical numbers. An empty diff means the code now live republished exactly what the pre-cutover code would have produced from the same input. A non-empty diff is a production regression, not a harness artifact: treat it as a rollback decision, not a triage backlog item.

### Exact deployed code: accepted-publication equivalence

Require an empty diff between replay at the **exact deployed code** and its accepted live publication. For releases with intentional movers, step 5 evaluates the pre-cutover comparison against the reviewed mover declarations.

1. Retain the first complete producer pair starting after actual Worker activation: `prepare-safety-score-v9-input` normally runs at `:16`, then `compute-safety-score-v9` at `:22`. Check conditional `:46` preparation and `:52` recovery against the generation IDs. Materializing an already accepted publication does not count as a new acceptance. Record their Worker version, execution outcomes, and generation/publication metadata. Require the first accepted publication from that pair; a held, skipped, deferred, or failed cycle is not acceptance, and a later success does not erase it.
2. At the exact deployed tree, export the accepted publication and its retained **base plus compute-time enrichment delta**, not the mutable prepare-time capture from step (a):

   ```sh
   # Read-only plan; credentials remain scoped to the subshell.
   ( set -a; . ./.env.local; set +a
     node --import tsx worker/scripts/compute-dependency-scenarios.ts \
       --mode plan \
       --out-dir agents/v9-captures/post-deploy-<stamp> )
   ```

   This saves `publication.json`, `capture.json` and the exact rows as `accepted.raw.json` from `report-cards:v9:accepted-replay-base:v1` and `report-cards:v9:accepted-replay:v1`; see the [accepted-capture contract](../runbooks/dependency-network.md#offline-scenario-workflow). Plan requires both rows, a retained `sourceAdmissionBaseline` (v3 or v4), matching base/delta/live-publication generations, and retained clocks that agree with the live publication; a mismatch fails as `accepted-publication-replay-retention-clock-mismatch`. Export promptly: only one accepted generation is retained. Match the capture's publication and fixed-input base generations to the live identity and recorded first pair. If production advances, obtain a fresh pair but preserve first-cycle evidence and report that cycle's equivalence as unproven; never label later output the first publication. Do not run scenario compute/publish merely to obtain this check.

   `publication.json` uses the default-wire card projection. Fetch the default and opted-in API responses while that generation is still live. Verify both identities against the export and check default-wire compatibility separately from replay equivalence.

   ```sh
   ( set -e; set -a; . ./.env.local; set +a
     curl -fsS 'https://api.pharos.watch/api/report-cards/v9' \
       -H "X-API-Key: ${PHAROS_API_KEY}" \
       -o agents/v9-captures/post-deploy-<stamp>/default-wire.json
     curl -fsS 'https://api.pharos.watch/api/report-cards/v9?reserveAdmission=diagnostics' \
       -H "X-API-Key: ${PHAROS_API_KEY}" \
       -o agents/v9-captures/post-deploy-<stamp>/opted-in-wire.json )

   jq -es '
     (.[0].safetyScoreIdentity == .[1].safetyScoreIdentity) and
     (.[0].safetyScoreIdentity == .[2].safetyScoreIdentity) and
     (.[1].cards | all(has("reserveCompositionAdmission") | not)) and
     (.[0].cards == .[1].cards) and
     (.[1].cards == (.[2].cards | map(del(.reserveCompositionAdmission))))
   ' agents/v9-captures/post-deploy-<stamp>/{publication,default-wire,opted-in-wire}.json
   ```
3. Verify exact deployed-code/live identity **outside the normalized-card diff**, which deliberately removes activation and digest fields. Require public `methodology.version` and `safetyScoreIdentity.methodologyVersion` to equal the deployed release version, and require `safetyScoreIdentity.evaluationBuildDigest`, `methodology.policy.id`, and `methodology.policy.semanticDigest` (mirrored by `safetyScoreIdentity.policyId` / `policyDigest`) to equal the exact deployed tree's reviewed build and policy identities. Record the registry fingerprint, complete `sourceGenerations`, `publicationGenerationId`, `baseInputGenerationId`, `factSetDigest`, `resultDigest`, `asOfSec`, `publishedAtSec`, `source.candidateId`, and top-level `updatedAt`; correlate them with the accepted capture and the first pair. Use refreshed identities if review fixes changed the final deployed tree, not obsolete review-head digests.
4. Replay that accepted capture at the **exact deployed commit**, preserving enrichment and transfer materiality and using `capture.json.fixedInput.clockSec` verbatim:

   ```sh
   npm run safety-score-v9:replay -- \
     --input agents/v9-captures/post-deploy-<stamp>/capture.json \
     --output agents/v9-captures/post-deploy-<stamp>/replay-deployed.json \
     --published-at <captured-clockSec>
   ```

   Require replay candidate `publicationGenerationId`, `baseInputGenerationId`, `evaluationBuildDigest`, `candidateId`, `factSetDigest`, `resultDigest`, and `publishedAtSec` to equal the accepted live counterparts (the candidate/fact/result digests are also exposed under `source`, and the publication clock under `updatedAt`). Project the opted-in response and replay to cards. Use the **exact deployed** checkout to restore publication-time grade hysteresis, apply the keyed API’s Exit projection and resolve replay witness texts. Keep reserve-admission diagnostics for this opted-in comparison. Require an empty normalized diff.

   ```sh
   jq '{pipeline:{candidate:{cards:.cards}}}' \
     agents/v9-captures/post-deploy-<stamp>/opted-in-wire.json \
     > agents/v9-captures/post-deploy-<stamp>/live-cards.json
   node --import tsx --input-type=module - \
     agents/v9-captures/post-deploy-<stamp>/replay-deployed.json \
     agents/v9-captures/post-deploy-<stamp>/replay-cards.json <<'NODE'
   import { readFileSync, writeFileSync } from "node:fs";
   import { applySafetyScoreV9GradeHysteresis } from "./shared/lib/safety-score-v9/grade-hysteresis.ts";
   import { projectKeyedExitBreakdown } from "./worker/src/lib/report-cards-v9-projection.ts";
   import { resolveV9PublicWitnessTexts } from "./shared/types/safety-score-v9-public-witness-texts.ts";
   const [inputPath, outputPath] = process.argv.slice(2);
   const replay = JSON.parse(readFileSync(inputPath, "utf8"));
   if (replay.sourceAdmissionBaseline === undefined) throw new Error("accepted-publication-replay-baseline-unavailable");
   const candidate = applySafetyScoreV9GradeHysteresis(replay.pipeline.candidate, replay.sourceAdmissionBaseline);
   writeFileSync(outputPath, JSON.stringify({ pipeline: { candidate: { cards: candidate.cards.map(projectKeyedExitBreakdown).map(resolveV9PublicWitnessTexts) } } }));
   NODE
   npm run safety-score-v9:diff -- \
     --baseline agents/v9-captures/post-deploy-<stamp>/replay-cards.json \
     --candidate agents/v9-captures/post-deploy-<stamp>/live-cards.json \
     --assert-empty
   ```

   Any same-code identity or normalized-card mismatch is a production regression and a rollback decision, not an expected methodology mover.
5. For intentional movers, replay the accepted capture at the pre-cutover and deployed code/curation attribution boundaries, using the same captured clock and explicit registry handling for each tree (step b). Apply the reviewed [expected-movers gate](#expected-movers-gate-for-an-intentional-multi-grade-release).

   ```sh
   npm run safety-score-v9:movers -- \
     --before agents/v9-captures/post-deploy-<stamp>/replay-pre-cutover.json \
     --after agents/v9-captures/post-deploy-<stamp>/replay-deployed.json \
     --manifest agents/v9-captures/expected-movers-<stamp>.json \
     --assert-declared
   ```

   Freeze declarations from reviewed methodology and attribution before inspecting live output; never declare an unexpected mover to turn the gate green. Resolve declared-but-absent moves and explain differences caused by the captured clock or market state rather than requiring historical capture totals forever. Report accepted-publication equivalence and reviewed mover attribution as separate results; neither substitutes for the other.

## Triaging a non-empty diff

Work in this order:

1. **Is it real drift?** Every entry names an `assetId` (or `null` for aggregates and the dependency graph) plus the exact field path. A handful of entries on one pillar is a scoring change; hundreds across every asset is usually an input or identity problem.
2. **Is the diff pinned to one capture?** Re-run the same capture at the baseline commit twice. Two replays of one capture at one commit are byte-identical by construction — if they are not, the change introduced nondeterminism (a wall-clock read, an unstable sort, or map-iteration order), which is itself the bug.
3. **Is a volatile field leaking?** If the entries are publication identity or capture timing rather than scores, the field belongs in `VOLATILE_KEYS` (per-run) or `VERSION_ACTIVATION_KEYS` (version activation) — whichever matches why it moved — in `worker/scripts/diff-safety-score-v9-replays.ts`. Add the key there, then re-run `worker/scripts/__tests__/diff-safety-score-v9-replays.test.ts`. Add keys only for values that legitimately differ between two replays of the same scored output — never to silence a score that moved.

## Artifact hygiene

Captures contain no secrets. They hold market and registry facts the producer already compiled: supply, DEX liquidity, redemption backstops, reserves, peg provenance, and their fingerprints. No API keys, tokens, or credentials enter the envelope.

They still stay untracked. All harness artifacts live under `agents/v9-captures/`, and `/agents/` is gitignored — the directory is scratch working space, not a committed corpus. Captures are multi-megabyte point-in-time snapshots that go stale within one hourly producer cycle; committing them would add weight to the repository and invite reviewers to trust a frozen artifact as current data. Re-export instead of reusing an old capture.

## Worked example

This optional diagnostic checks replay/diff wiring without production credentials; it is not a release preflight or production-equivalence gate. The executable cases in `worker/scripts/__tests__/diff-safety-score-v9-replays.test.ts` own matching artifacts, score drift, same-grade movement and grade flips. Run that focused test when diagnosing the CLI.

For replay wiring, the committed `worker/src/lib/__tests__/fixtures/safety-score-v9-rateable-mini-capture.json.gz` is a frozen two-asset pipeline fixture. Any fixture-only future-review override must never carry into a production capture. Acceptance uses [production capture/replay/diff](#when-to-use-it), the two-capture activation gate and the [post-deploy first-cycle check](#e-post-deploy-first-cycle-check).

## Related

- [`docs/scripts.md`](../scripts.md) — CLI reference for capture, replay, diff, mover gates, and the historical movement ledger/archive.
- [`docs/worker-infrastructure.md`](../worker-infrastructure.md) — cron cadence and freshness bounds for the V9 producer jobs.
- [`docs/report-cards.md`](../report-cards.md) — the private cache keys behind the V9 publication.
- [`docs/data-flow-map.md`](../data-flow-map.md) — where `report-cards:fixed-input:exact` sits in the pipeline.
