# Canonical Entity Registry & Loan-Collateral Exposure

Exact-match identity registry (`shared/data/entities/`) plus non-scoring borrow-market collateral (`shared/data/loan-collateral-exposure/`).

## Entity Registry

- `corporate-groups.json`: parent groups, lowercase `brandTokens`, ring-fencing notes (UI rollups only; never merged in failure domains).
- `entities.json`: canonical entities (`id`, `kind`, `legalName`, `displayName`, `jurisdiction`, `regulatoryPerimeter`, `roles`, `distinctFromIds`, `sources`).
- `aliases.json`: exact, surface-scoped bindings with `exposureLayer` (`direct`, `look-through-issuer`, `borrower-collateral`) and `confidence` (`verified`, `probable`).
- `non-entity-dispositions.json`: `undisclosed`, `non-custodian-curator`, `onchain-self-custody`, `multi-party-unsplit`, `generic-category`.
- `entities.client.generated.json`: built by `scripts/build-data/build-entity-registry.ts`, including shared oracle feeds (`feed:<chain>:<address>`).

## Ring-Fencing & ADR-28 Rules

Checked by `npm run check:entity-registry` (`scripts/ci/check-entity-registry.ts`):

- **RF-1:** Unique `(surface, normalize(raw), coinId)` key; no alias/disposition collision.
- **RF-2:** Unscoped `legal-entity` aliases require exact registered legal names (never `brandTokens`); shorthands need `scopeCoinIds` or `non-entity-dispositions.json`. `distinctFromIds` is mandatory and symmetric in multi-entity groups; `group:banking-circle` is disjoint from `group:circle`.
- **Multi-party:** Two distinct entities in one raw string belong in `non-entity-dispositions.json` as `multi-party-unsplit` with `relatedEntityIds`.
- **Layers & scoring:** Only `exposureLayer: "direct"` enters direct custodian maps; scoring resolvers return only `confidence: "verified"` direct bindings.
- **ADR-28:** `classifyCustodyShare` keeps `sharePct: null` when unmeasured and sets `wholeBookSingleProvider: true` only when `providerSharePct >= 99.5` or `totalProvidersCount === 1 && knownUnknownExposurePct === 0`.

## Non-Scoring Loan-Collateral Exposure

`morpho-vaults.json`, `aave-euler-markets.json`, and `pendle-tranches.json` compile via `scripts/build-data/build-loan-collateral-exposure.ts` into `index.generated.json` (`scoringRole: "non-scoring-informational"`, reusing `lender-collateral-classes-v1.json`, `sharePct: null` when unpinned or `eligible-menu-only`). `loan-collateral-firewall` in `scripts/lib/runtime-reachability-policies.mts` blocks Safety Score v9 and dependency-graph derivation from reaching `shared/lib/loan-collateral-exposure/` or `shared/data/loan-collateral-exposure/`.
