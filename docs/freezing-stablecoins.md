# Freezing a Tracked Stablecoin

Operator runbook for transitioning a tracked stablecoin into the `frozen` lifecycle phase. Frozen coins keep their detail page and historical data as a read-only archive but are excluded from every live aggregate and score recomputation, and no write-side cron collects new per-coin observations for them; `sync-stablecoins` still merges each captured frozen snapshot into the published `stablecoins` cache.

## When to freeze

Use the freeze procedure when a tracked stablecoin has effectively died — supply trending to zero, issuer abandonment, irrecoverable depeg, regulatory shutdown — and you want to preserve its historical data and detail page rather than erase it.

If the coin never launched on Pharos (no historical data), do not freeze: simply remove it.

## Pre-flight

1. Verify the coin is in `TRACKED_STABLECOINS` and currently `status: "active"` (or implicitly active — `status` omitted).
2. Confirm with the team that this is a freeze and not a temporary outage. Frozen is a one-way transition for v1.
3. Confirm you have a finalized obituary (cause of death, epitaph paragraph, source URL + label) before running the script.

## Procedure

### 1. Run the freeze script

```bash
PHAROS_API_KEY="$PHAROS_API_KEY" npx tsx scripts/maintenance/freeze-stablecoin.ts "$COIN_ID"
```

The script prints two artifacts:

- A new entry to append to `shared/data/stablecoins/frozen-snapshots.json`.
- A patch to apply to the coin's existing per-coin source file at `shared/data/stablecoins/coins/<id>.json`.

If `/api/stablecoins` no longer serves the coin, the snapshot is built from its newest `/api/supply-history` row (`range=all`) plus registry identity, labelled `supplySource: "supply-history"`, and `capturedAt` is that observation date rather than the run clock. Price is not observed there, so the row keeps `price: null` with `priceSource: "missing"` and the archive renders it unavailable, never `$0`.

### 2. Apply the JSON edits

- Append the snapshot entry to `frozen-snapshots.json`.
- In the coin's per-coin source file (`shared/data/stablecoins/coins/<id>.json`), set `status: "frozen"`, add `frozenAt: "YYYY-MM-DD"`, and add the `obituary` block. Replace the placeholder strings with finalized copy and review the generated `deathDate` (defaults to the freeze month, not the actual death date) and `peakMcap` (maximum over the last 1,825 days on the live path; the supply-history fallback uses the full retained history, so it can be a lifetime peak; omit it without reliable evidence). Follow [Cemetery and Compare](./cemetery-and-compare.md#curating-a-record).
- The cemetery row's `recordedAt` (the UTC date the record entered Pharos) is `frozenAt` unless `obituary.recordedAt` overrides it. Set `obituary.recordedAt` to the strict UTC `YYYY-MM-DD` on which the coin enters the cemetery only when `frozenAt` preserves an earlier historical freeze date. The row also takes the coin's `mechanismArchetype`, so keep that field.
- Keep the core tracked metadata fields intact (`id`, `name`, `symbol`, and `flags`). Frozen archive pages and cemetery exports still read the tracked metadata source; the freeze transition adds lifecycle fields rather than replacing the coin with a dead-stablecoin-only record.

The schema enforces the invariant: both `frozenAt` and `obituary` are required when `status === "frozen"`, and both fields are disallowed when `status` is anything else.

### 3. Remove from independent registries

Some worker subsystems maintain their own per-coin tables. Remove the frozen coin's entry from each:

- `worker/src/lib/mint-burn-contracts-data.ts` — remove from `MINT_BURN_CONFIG_SPECS` if present, remove the matching identity from `mint-burn-conservation-reviewed.json`, and regenerate its runtime projection. The conservation test rejects orphan sidecar entries; historical research and D1 rows remain.
- `shared/lib/blacklist-contract-specs.ts` — remove the coin's live deployments from `BLACKLIST_CONTRACT_SPECS` if present. Retain its identity in `BLACKLIST_RETIRED_LEDGER_SPECS` if it has archived ledger history.
- `worker/src/lib/yield-config/yield-config-pools.ts` — remove from `YIELD_POOL_MAP` if present; `yield-config.ts` derives/re-exports it.
- `worker/src/lib/yield-config/yield-config-variants.ts` — remove from `YIELD_VARIANT_MAP` if present. The yield registry runtime test covers pools, variants, on-chain sources and the manifest; a leftover variant entry makes the yield coverage audit report a permanent `variant-pool` missing-pool pin for a coin that can never resolve again.
- `shared/data/coverage-dispositions/redemption-coverage-dispositions.ts` — remove the coin's reviewed row. Reviewed dispositions are only valid for active unconfigured stablecoins, so `npm run check:stablecoin-data` blocks on a row whose coin is no longer active; the frozen lifecycle default classification takes over from there.
- `shared/lib/redemption-backstop-configs/` — remove the coin's route if it uses `capacityModel: { kind: "reserve-sync-metadata" }`: that route needs an unsuspended `liveReservesConfig`, which a frozen coin cannot keep (`npx tsx scripts/ci/check-redemption-backstops.ts`). Other route kinds stay as archive history; the live sync cohort excludes non-active IDs, so a frozen config is not published as a live redemption row.
- `worker/src/lib/stablecoin-publication-reviews.ts` — remove the coin's `STABLECOIN_PRICE_GAP_REVIEWS` row as part of the active→frozen transition; an inactive-ID review is invalid, not retained history. Run `worker/src/lib/__tests__/stablecoin-publication-coverage.test.ts` and `public-health-assessment.test.ts`.
- `worker/src/cron/sync-stablecoins/enrich-prices-coingecko-low-volume-pass.ts` — remove from `LOW_VOLUME_CG_FALLBACK_IDS` if present. Its adjacent `__tests__/enrich-prices-coingecko-low-volume-pass.test.ts` enforces active membership and the unchanged seven-day source-age policy.
- `src/lib/compare-pairs.ts` — remove from `STATIC_COMPARE_PAIRS` if any pair includes the coin (validated by `src/lib/compare-pages.ts`).
- Any per-coin sync cron (e.g. `sync-usds-status.ts`, `sync-kinesis-supply.ts`) — disable or remove.
- **Authoritative price providers and identity guards stay in place** (e.g. `worker/src/lib/authoritative-price-sources/`, `worker/src/lib/solomon-usdv-identity.ts`). Live candidates are gated on `ACTIVE_IDS`, so a frozen ID cannot run, and the guards that stop a frozen or aliased row from inheriting a successor's provider or DefiLlama price still apply. Record the freeze in `docs/process/pricing-pipeline-appendix.md` when the route is coin-specific; do not delete the provider as part of the freeze. A later dedicated cleanup may retire an unreachable coin-specific provider: delete its module and tests, mark its circuit key `scope: "retired"` in `shared/lib/circuit-sources.ts`, keep its pricing-source registry entry while frozen snapshots or history still name that source, and record the retirement in the appendix (AZND and legacy USDv, 2026-12-04). Identity guards stay.
- **`liveReservesConfig` block in the coin's own meta JSON.** If the frozen coin has a `liveReservesConfig` field on its `StablecoinMeta`, **delete that field**. Otherwise the live-reserves cron's `ACTIVE_STABLECOINS.filter(coin.liveReservesConfig)` would still include the coin once the registry filter widens (it is currently safe because `ACTIVE_STABLECOINS` excludes frozen, but removing the config eliminates ambiguity and matches the "no live data sources" intent of the freeze). Exception: keep a `suspended` binding that anchors a staged adapter review's `retainedBinding` (bnUSD(old)'s `sodax-sonic`); frozen coins never enter the live cohort.

`npm run check:frozen-invariants` enforces dead-registry disjointness and removal from mint/burn, blacklist and static compare registries; it also rejects quarantined and delisted IDs in the mint/burn and blacklist registries. The PR static-check plan runs it when catalog data (`shared/data/stablecoins/**`), `shared/lib/stablecoins/**`, the dead-coin registry, or the mint/burn, blacklist or compare registries change. Schema validation owns frozen fields; registry runtime tests own snapshot membership and lifecycle partitioning; `worker/src/cron/__tests__/yield-config-registry.test.ts` owns all curated yield registries. `liveReservesConfig` and bespoke per-coin crons still require manual review. Reviewed redemption dispositions are checked by `npm run check:stablecoin-data`.

### 3b. Add or verify the cemetery logo

`frozenToDeadShape()` uses the coin's canonical `data/logos.json` entry for frozen cemetery rows. Verify that entry points to an existing asset under `public/logos/` before freezing the coin.

```bash
rg '"<coin-id>"' data/logos.json
test -f "public/logos/<registered-logo-file>"
```

If the canonical logo is missing, register an existing asset in `data/logos.json`
or supply the fallback used by `frozenToDeadShape()`: `public/logos/<llamaId>-<symbol>.png`
for coins with a `llamaId`, otherwise `public/logos/cemetery/<symbol>.png`.
Verify the file exists: the register renders the path directly, while the plot
uses the generated atlas. The atlas generator fails on missing files; generate
and commit affected outputs only after registry and logo edits are complete.

### 4. Validate

Run generation once, after all source and logo changes. Bootstrap refreshes registry
projections and fingerprints; the dataset and logo atlas are maintenance-only and
must be generated explicitly. Commit affected tracked outputs; never edit them by hand.

```bash
npm run bootstrap:generated
npx --no-install tsx scripts/maintenance/generate-cemetery-dataset.ts
npm run logos:cemetery-atlas
npm run build:og-cemetery
npm run check:generated-artifacts
npm run check:stablecoin-data
npm run check:frozen-invariants
npm run lint
npm test -- --run
cd worker && npx tsc --noEmit && cd ..
npm run prebuild  # refreshes build artifacts, including live detail snapshots
```

### 5. Update docs

- Record the change in that week's entry under `src/data/changelogs/` once the Monday–Sunday week is complete (Sunday or later); see [Changelog publishing](./process/blog-publishing.md#changelog).
- Confirm the count of "tracked stablecoins" in `/about` and any docs is current. `/about` reads through `src/lib/stablecoin-static-data.ts`; `npm run bootstrap:generated` materializes its compile-input projection from the validated registry.
- **Per-domain methodology version constants are NOT bumped.** Frozen status is a lifecycle policy, not a scoring change. If the freeze is tied to a specific methodology revision (rare), bump that constant in a separate commit with its own changelog entry.

### 5b. Leave the AI summary alone

`data/ai-summaries.json` contains the editorial summary rendered on each detail page. **Do not regenerate** the frozen coin's summary — the model has no signal of the freeze beyond what we feed it, and rewriting risks losing nuance. The obituary lives in registry meta and renders via the `<FrozenStateBanner>` component independently of the AI summary. Do NOT run the `write-ai-summaries` skill on a frozen coin.

### 6. Commit

Commit/push according to [Pre-push readiness](./testing.md#pre-push-readiness) and current repo release guidance, including the protected-main PR path for an authorized release. The checks above do not replace readiness. For a freeze release PR, use title `feat(stablecoin): freeze <symbol> (<coin-id>)` and include a brief obituary in the PR body.

### 7. Post-deploy verification (within 24h)

- Visit `/cemetery/#<id>`: confirm the coin's register row opens, its autopsy reads "Tracked archive: frozen detail page" with an "Archived data →" link to `/stablecoin/<id>/`, and the key-facts "Latest record added" date reflects its `recordedAt` when it is the newest record. On the plot map, confirm its grave stands in its cause's section and death year with a bronze plaque and its logo on the medallion.
- Visit `/stablecoin/<id>/` — confirm the frozen banner below the hero (within the identity zone), and the "Data frozen on YYYY-MM-DD" footer above each chart section.
- Inspect Worker logs — confirm no cron INSERTs or UPDATEs a per-coin row for the coin's id; the archived row in the `stablecoins` cache is expected.
- With a valid prior frozen-ID snapshot, confirm the next daily Telegram digest includes **Newly Frozen Stablecoins** for the coin (`frozenDetected` in appendix metadata). An absent or invalid baseline is seeded silently, not replayed. The cemetery appendix diffs `DEAD_STABLECOINS` only and stays silent on a freeze.
- Inspect the canonical `/stablecoin/<id>/` metadata and its generated `/og/v2/` PNG: the dossier must identify the frozen historical record and freeze date, not active monitoring. The retired `https://api.pharos.watch/api/og/stablecoin/<id>` is not the canonical preview: it answers a permanent redirect to the dossier image frozen when the legacy cards were retired ([OG Images](./og-images.md#8-dynamic-worker-cards-apiog)).

## Known behaviors (not bugs)

- **Pinned stablecoins drop the coin silently.** Users who pinned the coin lose it from their pinned list.
- **Live-comparison URL** `/compare/?coins=<id>,...` keeps the coin (its column header carries a `Frozen` badge tooltipped `Frozen on <date>`), but live metric cells fall back to the shared `—` placeholder tooltipped `No comparable data available`; no cell-level tooltip explains the freeze.
- **Rolling-window metrics** (24h flows, 7d depeg counts, etc.) gradually decay to zero or null past their window once ingestion stops.
- **No report card.** A frozen coin leaves `ACTIVE_STABLECOINS`, so the next V9 publication carries no card for it and the detail page renders without a grade. There is no all-F stub and no `isDefunct` flag — neither exists in the V9 card contract. This is an intentional v1 simplification; a future v2 could read the last-real card from D1 if richer history is wanted.
