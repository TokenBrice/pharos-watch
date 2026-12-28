# Stablecoin data

Use [source files](../../../docs/stablecoin-data.md#source-files) for generated inventory, [domain ownership](../../../docs/process/stablecoin-research-sidecars.md#domain-ownership) for research migrations and [guardrails](../../../docs/process/adding-a-stablecoin.md#guardrails) for listing and admission. Consult `docs/shadow-stablecoins.md` for PSI exclusions.

- Edit base metadata in `shared/data/stablecoins/coins/` and research in `shared/data/stablecoins/domains/`. Match IDs. Keep coupled fields together under the sole owner in `shared/lib/stablecoins/schema.ts`.
- Require backing and governance. Schema defaults USD peg and false yieldBearing, rwa and navToken flags may be explicit or omitted.
- Align `shared/data/stablecoins/canonical-order.json` with the catalog. Verify contracts against sources. Derive dependencies from reserves wherever possible. Supply sourced `dependencyReview` for manual relationships.
- Active notices cover only active incidents, pauses, wind-downs, or recent/upcoming holder-actionable events (never static product/ToS copy, Pharos accounting footnotes, or resolved history). Require asOf, labeled sources, unique titles, copy budgets and no raw URLs in messages. Use chains for chain-specific cutoffs (strict deployed subset except history; never danger, paused or depeg) and set chainPagesOnly: true for <0.1%-supply chains so they show on /chains/ only.
- Follow [editing rules](../../../docs/stablecoin-data.md#editing-rules). Run `npm run check:stablecoin-data` and `npm run check:editorial-content`.
