# PSI Historical Assets

A small off-catalog metadata set preserves historical PSI and monitoring continuity. The PSI historical-asset registry (`PSI_HISTORICAL_ASSETS`, `PSI_HISTORICAL_IDS`, and `PSI_HISTORICAL_META_BY_ID`) is separate from the tracked stablecoin catalog. These are authoritative historical assets, not a shadow computation awaiting promotion. This document retains its existing URL.

---

## Purpose

PSI historical assets preserve important collapse events in systems that would otherwise undercount past systemic stress after an asset leaves the tracked dashboard.

The PSI-eligible monitoring set combines active tracked assets with the historical set (`PSI_ELIGIBLE_STABLECOINS` / `PSI_ELIGIBLE_META_BY_ID`), excluding every non-active tracked entry. Depeg detection and supply backfill use this monitoring universe. DEWS additionally excludes NAV tokens. Daily supply snapshots separately compose active tracked assets plus historical PSI IDs and snapshot only non-restored observations actually present in the cache.

Two scope details do not follow from that rule:

- `CORE_PSI_ELIGIBLE_IDS` (core-aggregate active + historical assets) is narrower than `PSI_ELIGIBLE_META_BY_ID`; live PSI uses this narrower set. Historical replay and recompute use dated v1/v2 core membership windows plus historical assets, retaining former members until their applicable exits. Each day's denominator sums available market caps for that day's eligible assets.
- Canonical ID resolution includes historical assets for PSI-inclusive internal lookups, while public readable resolution excludes them. DDR first-seen membership excludes both UST and IRON (`policyUniverseIncluded=false`); historical terminal-validation examples do not enroll them in public forecasting.

---

## Current Inventory

The current historical-asset metadata retains canonical IDs, provider IDs, and the historical `algorithmic` backing enum unchanged:

- UST's DefiLlama ID and legacy `ust-terra-classic` canonicalization preserve supply/depeg joins in replay and live grouping.
- IRON has no DefiLlama stablecoin ID; peak-collapse supply coverage is not established by its metadata. Any manual historical insert requires sourced, dated, bounded evidence and provenance; neither missing source data nor an approximate peak comment authorizes fabricated supply.

---

## Public UI Boundary

PSI historical assets are not part of public tracked metadata used for counts, filters or table inclusion:

- `ACTIVE_STABLECOIN_COUNT` remains the technical live-listing count, while `CORE_AGGREGATE_STABLECOIN_COUNT` drives market-aggregate copy; both static projections are kept in sync with their shared registries by tests
- the main stablecoin directory uses the active catalog projection as its default inclusion set
- taxonomy/filter pages derive their selectable universe from tracked metadata, not historical metadata

Operational consequence:

- raw cache-backed surfaces can contain a historical asset if upstream sync emits it
- public list/table UX filters those assets out by tracked ID
- public DEWS and radar alerts can render these assets for historical continuity; that does not promote them into the catalog or Bank-Run-Gauge universe

---

## Maintenance

Adding, removing or publicly listing a PSI historical asset is an intentional maintainer decision requiring PSI, depeg, and supply-history continuity checks before removal. Metadata eligibility does not imply available observations, complete supply history or catalog promotion.
