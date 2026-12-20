# Stablecoin data

Use [source files](../../../docs/stablecoin-data.md#source-files) for generated inventory, [domain ownership](../../../docs/process/stablecoin-research-sidecars.md#domain-ownership) for research migrations and [guardrails](../../../docs/process/adding-a-stablecoin.md#guardrails) for listing and admission. Consult `docs/shadow-stablecoins.md` for PSI exclusions.

- Edit base metadata in `shared/data/stablecoins/coins/` and research in `shared/data/stablecoins/domains/`. Match IDs. Keep coupled fields together under the sole owner in `shared/lib/stablecoins/schema.ts`.
- Require backing and governance. Schema defaults USD peg and false yieldBearing, rwa and navToken flags may be explicit or omitted.
- Align `shared/data/stablecoins/canonical-order.json` with the catalog. Verify contracts against sources. Derive dependencies from reserves wherever possible. Supply sourced `dependencyReview` for manual relationships.
- Active notices need asOf, labeled sources, unique titles, editorial copy budgets and no raw URLs in messages. Use chains only for chain-specific cutoffs. Require a strict deployed subset except for history. Never scope danger, paused or depeg by chain.
- Follow [editing rules](../../../docs/stablecoin-data.md#editing-rules). Run `npm run check:stablecoin-data` and `npm run check:editorial-content`.
