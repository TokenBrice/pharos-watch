# Entity Registry & Loan-Collateral Exposure

Exact-match identity registry (`shared/data/entities/`) and non-scoring borrow-market collateral (`shared/data/loan-collateral-exposure/`).

## Entity Registry

- `corporate-groups.json`: parent groups, lowercase `brandTokens`, ring-fencing notes (UI rollups only; never merged in failure domains).
- `entities.json`: canonical entities (`id`, `kind`, `legalName`, `displayName`, `jurisdiction`, `regulatoryPerimeter`, `roles`, `distinctFromIds`, `sources`).
- `aliases.json`: exact surface-scoped bindings with `exposureLayer` (`direct`, `look-through-issuer`, `borrower-collateral`) and `confidence` (`verified`, `probable`).
- `non-entity-dispositions.json`: `undisclosed`, `non-custodian-curator`, `onchain-self-custody`, `multi-party-unsplit`, `generic-category`.
- `entities.client.generated.json`: compiled by `scripts/build-data/build-entity-registry.ts`, including shared oracle feeds (`feed:<chain>:<address>`).

## Ring-Fencing & ADR-28

Checked by `npm run check:entity-registry` (`scripts/ci/check-entity-registry.ts`):
- **RF-1:** Unique `(surface, normalize(raw), coinId)`; no alias/disposition collision.
- **RF-2:** Unscoped `legal-entity` aliases require exact legal names (not `brandTokens`); shorthands use `scopeCoinIds` or dispositions. `distinctFromIds` is symmetric within multi-entity groups; `group:banking-circle` is disjoint from `group:circle`.
- **Multi-party:** Multi-entity strings use `multi-party-unsplit` with `relatedEntityIds`.
- **Layers/ADR-28:** Only `direct` enters custodian maps; scoring requires `verified` + `direct`. `classifyCustodyShare` keeps `sharePct: null` when unmeasured (`wholeBookSingleProvider: true` only when `providerSharePct >= 99.5` or `totalProvidersCount === 1 && knownUnknownExposurePct === 0`).

## Non-Scoring Loan-Collateral

`morpho-vaults.json`, `aave-euler-markets.json`, and `pendle-tranches.json` compile via `scripts/build-data/build-loan-collateral-exposure.ts` into `index.generated.json` (`non-scoring-informational`; `sharePct: null` when unpinned). `loan-collateral-firewall` in `scripts/lib/runtime-reachability-policies.mts` blocks V9/dependency-graph imports.
