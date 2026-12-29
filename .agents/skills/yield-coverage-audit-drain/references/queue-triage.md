# Yield Coverage Queue Triage

Load only when the snapshot has queue items or due reviews. The kind column mirrors `YieldCoverageAuditQueueItemKind` in `shared/types/status/yield-liquidity.ts`; the source file wins, and a kind not listed here is triaged from its emitter in `worker/src/cron/yield-coverage-audit/detectors.ts`.

## Triage By Kind

| Kind or surface | Decide |
| --- | --- |
| `venue-risk-config-missing` | Author a reviewed `YIELD_RISK_CONFIG` entry from source evidence; never guess sub-scores. |
| `stale-venue-risk-score` | Re-review the venue. `findStaleVenueRiskScores` covers both `YIELD_RISK_CONFIG` and `YIELD_DEPENDENCY_CONCENTRATION`; refresh sub-scores and `reviewedAt` together. Run `npm run calibrate:yield-venue-risk` when recalibrating. |
| `manifest-missing`, `ranking-missing` | Classify as source gap, publication gate, safety gate, stale benchmark or intentional gap before touching config. |
| `supplementalInventory.findings` | Diagnose stale, missing, degraded or empty supplemental family snapshots via [Yield Health remediation](../../../../docs/runbooks/yield-health.md#remediation) and [Supplemental Snapshot](../../../../docs/runbooks/yield-supplemental-snapshot.md). |
| `anchorHygiene` | Inspect stale source observations, stale comparison anchors, or stuck `anchor-only` seed streaks past maturation grace windows. |
| `quarantine-ready-to-restore` (historical) | Follow [retired-reader boundaries](../../../../docs/yield-intelligence.md#tier-1-on-chain-reads) and the remediation runbook before interpreting retained items. |
| `reviewDueAdapters` | Classify every due `YIELD_ADAPTER_LIFECYCLE` review in this cycle per [Adapter lifecycle states](../../../../docs/yield-intelligence-operations.md#adapter-lifecycle-states): update the typed reason note and move `nextReviewAt`. No past-due date survives a drain. |
| Exclusions | Re-review due temporary holds in `YIELD_OPPORTUNITY_EXCLUSIONS` per [Dated opportunity exclusions](../../../../docs/yield-intelligence-operations.md#dated-opportunity-exclusions). Verify each terminal hold’s `reopenTrigger`. Reopen review only and keep publication blocked until recovery is verified and the registry changes. |

Retired protocol-native sources are owned by [Tier 2.5](../../../../docs/yield-intelligence.md#tier-25-protocol-native-yield-apis); do not re-add one from a queue row. Legacy DefiLlama pool queue kinds (`stale-auto-lending-override`, `native-exact-pool`, `lending-allowlist`, `source-family-adapter`, `unmatched-high-tvl-pool`, `missing-protocol`) are retired with live DefiLlama Yields ingestion and only appear in retained legacy reports.

## Verify Source Identity

1. Inspect the protocol's own on-chain contract, oracle feed, or official first-party API endpoint.
2. Match the candidate to local stablecoin metadata by contract address, wrapper mapping, chain alias and symbol. A symbol-only match is acceptable only when address data is unavailable and no same-symbol collision exists.
3. Use existing Pharos chain IDs from `shared/types/chain-identity.ts`; never invent a chain identifier.
4. Reviewing or adding an on-chain reader follows [Pinned On-Chain Evidence](../../../../docs/process/pinned-onchain-evidence.md).

## Authored Config Targets

Edit the authored source, never a derived export.

| Change | Authored in | Derived, do not edit |
| --- | --- | --- |
| On-chain / Chainlink NAV / rate-derived source | `ON_CHAIN_RATE_CONFIGS`, `CHAINLINK_NAV_YIELD_CONFIGS`, `RATE_DERIVED_CONFIGS` in `worker/src/lib/yield-config/yield-config-rate-sources.ts` | `YIELD_ADAPTER_MANIFEST` |
| Supplemental protocol-native family | `SUPPLEMENTAL_SOURCE_FAMILY_REGISTRY` in `worker/src/lib/yield-config/family-registry.ts` and `worker/src/cron/yield-sync/sources-supplemental*.ts` | |
| Venue display label & URL | `LENDING_PROTOCOLS` in `worker/src/lib/yield-config/yield-config-lending-venues.ts` | `LENDING_PROTOCOL_ALLOWLIST`, `LENDING_PROTOCOL_LABELS` in `yield-config-lending-protocols.ts` |
| Venue risk | `YIELD_RISK_CONFIG` or `YIELD_DEPENDENCY_CONCENTRATION` in `shared/lib/yield-source-risk-registry.ts`, with the matching key in `shared/data/yield-source-risk-evidence.json` in the same change (the registry test enforces key lockstep) | |
| Adapter lifecycle | `YIELD_ADAPTER_LIFECYCLE` in `worker/src/lib/yield-config/yield-config-rate-sources.ts` | Legacy string map |
| Dated hold | `YIELD_OPPORTUNITY_EXCLUSIONS` in `worker/src/lib/yield-config/yield-opportunity-exclusions.ts` | |
| Benchmark-derived asset | Benchmark fetcher, cache schema, benchmark type, rate-derived config, tests, and the docs source roster | |

## Reject Or Defer

Promote only when identity, source, APY/TVL and publication gates all pass. Reject or defer when:

- The market is multi-exposure, below floor, reward-only with no base yield, or same-symbol but the wrong asset.
- The product page shows an APY but exposes no stable public machine-readable endpoint or on-chain contract.
- The source is gated by login or session headers, legal accreditation, or undisclosed off-chain reporting.
- A native module exists without a verified adapter path: record the candidate and a next review date instead of speculative code.

Every deferral names the condition or date that reopens it.
