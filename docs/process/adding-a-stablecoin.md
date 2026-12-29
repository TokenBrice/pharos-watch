# Adding a Stablecoin

Process for adding a tracked asset. Per-coin JSON under `shared/data/stablecoins/coins/*.json` plus research sidecars under `shared/data/stablecoins/domains/<domain>/*.json` are the source of truth, validated by `shared/lib/stablecoins/schema.ts`. Pre-launch entries are per-coin files with `status: "pre-launch"`. Eligibility and lifecycle follow [Stablecoin Listing Policy](../listing-policy.md); sidecar ownership follows [Stablecoin Research Sidecars](./stablecoin-research-sidecars.md). The [`stablecoin-addition-orchestrator`](../../.agents/skills/stablecoin-addition-orchestrator/SKILL.md) skill routes each phase to its specialist skill; skills scaffold research and never replace primary-source review.

> Completion gate: evaluate every phase. An addition changes the per-coin source, `canonical-order.json` and `listing-decisions.json`, adds a logo and summary or records the allowed gap, and passes Phase 4 generation and tests. Record yield, live reserves, redemption, mint/burn, Mint Authority, Safety Score scoreability and history backfill explicitly.

---

## Source Of Truth

An active non-NAV asset needs an independently supported peg unit. An unsupported OTHER reference stays ineligible for active promotion. Record VAR using the asset's variable reference.

[Stablecoin Data Registry](../stablecoin-data.md#source-files) owns the source-file table, generated projections and the regeneration entry point (`npm run bootstrap:generated`). Two static files are addition-specific: `data/logos.json` (logo map) and `data/ai-summaries.json` (editorial summaries). Each Phase 5 branch links its owning doc.

---

## Guardrails

- Use canonical lowercase `ticker-issuer` IDs and per-coin JSON assets, never executable TypeScript arrays, deleted category shards or hand-edited generated aggregates.
- Author domain-owned research only in its sidecar and keep those fields out of the base file. Do not create sidecars for unrelated scalar metadata.
- New `data/logos.json` and `data/ai-summaries.json` keys use canonical IDs.
- No manual supply overrides: DefiLlama first, then the reviewed fail-closed fallbacks in [Supply Snapshot](../supply-snapshot.md#supply-data-source).
- `infrastructures` is project taxonomy and `dependencies` is the asset graph. Keep `reserves[]` curated even with `liveReservesConfig`; it drives dependency inference and fallbacks.
- Use only chain IDs from `shared/types/chain-identity.ts`.
- A new upstream source, adapter family or methodology surface updates the verified docs and the about page in the same change.

---

## Phase 0 - Decide What You Are Adding

### 0a. Active vs pre-launch

`status` omitted or `"active"` joins `ACTIVE_STABLECOINS` and runtime processing. `status: "pre-launch"` appears on `/upcoming/` with the pre-launch detail variant and gets no worker coverage until activation; it also collects `announcedDate`, `expectedLaunchDate`, `launchPhase`, `launchPhaseDetail`, `milestones`, `featuredContent` and `dateHistory` when dates moved.

#### Launched, awaiting data

A pre-launch asset publicly issued on-chain that fails the [Phase 1a runtime gate](#1a-hard-runtime-data-gate-for-active-assets) keeps `status: "pre-launch"` with `launchPhase: "launched"`. Pilots, closed-loop platforms and private betas stay in an earlier phase. The schema then requires `launchDate`, a milestone with a primary `sourceUrl` dated on or after it, and `listingStatusReview` with `changedAt` (entry day, not before `launchDate`), a `reason` naming the missing price or supply lane or scope question, and `reviewBy` at most `LAUNCHED_PHASE_MAX_DWELL_DAYS` (60) days later.

The row stays out of aggregates and scoring; surfaces say price and supply are unavailable, not zero, and `/upcoming/` lists it under "Launched – not yet tracked". Past `reviewBy`, `check:stablecoin-data` warns; resolve per [Lifecycle Policy](../listing-policy.md#lifecycle-policy). Promotion runs every Phase 1a, 4 and 7 step and drops `launchPhase: "launched"` and its review.

#### 72-hour pre-launch stub lane

A credible primary-source issuer, regulator or bank announcement of an in-scope stablecoin gets a pre-launch stub within 72 hours. The stub passes Phase 1 eligibility, gets canonical order and a listing class, and clears Phase 4 and Phase 7; only research depth is deferred. Minimum content:

- `id`, `name`, `symbol`, `status: "pre-launch"`, `flags` (`backing`, `governance`, non-USD `pegCurrency`) and a `oneLiner` limited to what the announcement supports.
- The announcement as primary source, in `links` and as the milestone `sourceUrl`; secondary reporting alone does not open the lane.
- One dated milestone (`announcement`, or `regulatory` for a licence) and `announcedDate`; phase and dates only when stated.
- `blacklistabilityReview` in `domains/risk-review/<id>.json`, with a `sourceFreeRationale` tied to the announced issuer model when no holder-control source exists.

Maintainer decision (2026-11-14): discovery runs daily over announcements and unmatched Search Console queries and opens at most one stub-only PR, because each stub rotates the Safety Score manifest. A compliant primary-source stub needs no per-coin approval. Secondary-only candidates are reported for a maintainer decision. Deeper research follows [`pre-launch-update`](../../.agents/skills/pre-launch-update/SKILL.md); promotion never skips Phase 1a.

### 0b. Plan the per-coin file and canonical order

Plan exactly one `coins/<id>.json`. Edit only after Phase 1 and a Phase 2 packet unless the entry is already approved; `check:stablecoin-data` fails if a legacy category shard reappears. Every tracked asset, pre-launch included, needs a deliberate position in `canonical-order.json` by market cap and strategy, not append order.

---

## Phase 1 - Eligibility Check

Track assets pegged to fiat, a commodity or a macro reference that are price-stable or appreciate from a stable base Pharos models, with some observable supply. About $5M circulating is a soft threshold; smaller assets need a strategic reason. Exclude free-floating NAV or fund shares, assets that are not meaningfully stable and anything needing bespoke supply overrides. Active backing follows the actual collateral base (`rwa-backed` or `crypto-backed`); `algorithmic` backing survives only for off-catalog PSI continuity.

### 1a. Hard runtime data gate for active assets

Active additions and promotions need a fetchable current price **and** a fetchable circulating or market-cap path before editing; pre-launch entries are exempt until promotion. Record one accepted path:

- **DefiLlama:** `llamaId` identifies this asset and exposes price; positive list `circulating` passes `getCirculatingRawOrNull()`. It is already USD; never multiply by price.
- **Supplemental fiat:** `detailProvider: "coingecko"` with positive observed price from a verified `geckoId` or the supported single-contract resolver, plus positive fresh `usd_market_cap` or a path admitted by `hasRuntimeOnchainSupplyPath()` in `shared/lib/onchain-supply-probe.ts`.
- **Commodity:** verified `geckoId` price and positive `commodityOunces` on every active GOLD/SILVER token, with supply from fresh CoinGecko market cap, fresh silver circulating supply × price, a reviewed curated aggregate, or a gold slug in `shared/lib/commodity-protocols.ts` with usable `mcap`.
- **Explicit exception:** a maintained source-specific price integration (such as Zephyr Scanner) plus independent supply integration; a price allowlist alone fails.

Static metadata, routes or canonical order prove nothing. If either half fails, keep pre-launch or watchlist material. Runtime price gaps after admission belong to [Active-price gap duration bands](../status-dashboard.md#active-price-gap-duration-bands) and `STATUS_MISSING_PRICE_THRESHOLDS`; persistent unpriceability needs re-sourcing or a catalog decision.

---

## Phase 2 - Build The Research Packet

Research manually or through the orchestrator's specialists, and verify every output against official sources.

### Addition/evidence handoff packet

Keep one compact packet per asset in the task handoff or ignored `agents/` scratch. It is handoff data, not a registry or schema; link source-owned fields instead of copying inventories or thresholds.

| Packet field | Required handoff |
| --- | --- |
| ID/lifecycle | Canonical ID, addition / pre-launch draft / promotion, base file, canonical-order position, listing decision. |
| Identity/deployments | `llamaId`, `geckoId` and routing IDs; per deployment the chain, exact identity, decimals, evidence and conflicts. |
| Sources/admission | Source URL or code path, retrieval time, observation date (unknown when absent), pinned block/hash/time, source-owned freshness and admission verdicts, separate price and supply evidence, and the Phase 1a `PASS`/`FAIL` or exemption. |
| Issuance ownership | Per deployment: native issuance, bridge or wrapped representation, or unknown, using [sidecar ownership](./stablecoin-research-sidecars.md#domain-ownership) route identities. Unknown is not reviewed absence. |
| Authorized writers | Paths, permitted fields, writer and explicit apply authorization or research-only boundary, including separate Mint Authority and Bridge Risk owners. A packet never grants write authority. |
| Reviewed gaps | Each branch as added, reviewed not applicable, or intentional gap with reason and scope; unchecked evidence is not a reviewed negative. |
| Changed sources/outputs | Proposed versus actual source paths; expected versus actually regenerated artifacts. |
| Admission receipt | For a listing or promotion: receipt path, mode and binding (`prospectiveInputId` or `captureId`), registry fingerprint, own versus inherited open questions. Not for stubs. |
| Verification | Exercised commands and reads with observed results, versus unexercised checks, backfills or post-deploy observations. |

Fill evidence and authorization before Phase 4; Phase 1a still applies **before editing**. Specialists return their packet portion and land only authorized source edits, never shared generation or catalog-wide checks. The orchestrator or coordinating agent owns one [Phase 7 generation/check pass](#phase-7---validate) after every edit lands; a standalone approved specialist edit owns it alone. Research-only work never applies data, and later edits require refreshed proof.

### What to collect

Always research identity, target file, lifecycle, flags, collateral, peg mechanism, links, contracts and reserves. `StablecoinMetaStructuralSchema` in `shared/types/stablecoin-meta-schemas.ts` owns shapes and the [registry editing rules](../stablecoin-data.md#editing-rules) own semantics. Evaluate optional metadata against the real mechanism; defaults never replace research or Phase 3.5. Answer up front:

- `llamaId`, `geckoId`, any CMC fallback slug and the Phase 1a path with expected `priceSource` and `supplySource`. An on-chain supply fallback needs exactly one supported deployment or a curated exception, with verified decimals.
- Oracle or hard-price sources, reserve APIs or proofs, redemption routes, token-level versus wrapper yield, and Ethereum mint/burn relevance.
- The L2BEAT project for each contract chain, as chain-route context only.
- Native liability deployments versus representations, every native mint controller, and bridge controls reviewed separately.
- Infrastructure cohort membership.

Verify addresses on official docs and explorers; store EVM addresses lowercase and others natively; use `x.com`; prefer specific collateral wording; reuse `LIVE_RESERVE_ADAPTER_KEYS` from `shared/types/live-reserves.ts`.

---

## Phase 3 - Classify It Correctly

Read enum values from `shared/types/stablecoin-meta-schemas.ts`, `shared/types/core.ts`, `shared/types/live-reserves.ts` and `shared/lib/stablecoins/schema.ts`; never copy inventories here. `npm run check:stablecoin-data` decides validity. Easy mistakes:

- `flags.backing` is the actual reserve base; `structured-tranche` is only for tranche wrappers. `flags.governance` is coarse taxonomy and `governanceQuality` is descriptive, not a Safety Score input.
- Every coin needs a `blacklistabilityReview` with sources or `sourceFreeRationale` under the [FreezeWatch decision procedure](../blacklist-tracker.md#freezewatch-decision-procedure); never infer holder control from governance or mint authority.
- `mintAuthority` feeds V9 Economic Control and needs reviewed primary-source evidence. Active variants need an explicit review, normally `wrapped-or-variant-inherited` with `inheritedFrom` equal to `variantOf`.
- Variant, peg-reference and `bridgeRouteRisk` rules live in [Editing Rules](../stablecoin-data.md#editing-rules); L2BEAT Interop matches are leads only. `tradedContracts` holds market-traded non-canonical variants.
- [Infrastructure Tagging](../classification.md#infrastructure-tagging) owns cohorts. `dependencies[]` roles are `wrapper`, `mechanism` and `collateral`; host chains are not dependencies. Prefer `reserves[].coinId` with explicit `depType`; manual-only edges need a sourced `dependencyReview` and may overlap a reserve edge only with a distinct `economicRole` at equal weight.
- Reserve slices are reviewed current percentages. `coinId` requires `depType` and vice versa. Unlinkable stablecoin-looking slices need a `reserveReview.nonLinkDispositions` row; `ownLiability: true` belongs only on a verified `self-reserve` slice of the subject coin. The `reserve-research` skill owns the detail.

### Hero verdict, mechanism archetype, and attestor-tier surfacing

These optional fields drive the hero verdict, mechanism schematic and attestor badge. Optionality is not a waiver; apply Phase 3.5.

- **`oneLiner`** (≤160 chars, also the meta description): issuer, backing and redemption in present tense; synthetics name hedge and yield source; frozen coins use past tense and the event. Drifting amounts trigger a generic metadata fallback ([Metadata](../stablecoin-detail-seo-and-variants.md#metadata)).
- **`brand`** (≤20 chars): the searched issuer short name, only when `name` omits it or is too long.
- **`mechanismArchetype`**: `fiat-cash` (centralized cash and short bills; Mento-class FX inventory is `shared-reserve`, per [Native mechanism families](../classification.md#native-mechanism-families)), `tbill`, `cdp`, `synthetic-delta-neutral`, `algorithmic` (reflexive peg, independent of backing), `rwa-credit-fund` (apply [listing-class precedence](../listing-policy.md#listing-classes) separately) or `commodity-claim`. Variants usually inherit.
- **`proofOfReserves`**: `attestorTier` (`big4`, `regional`, `niche`, `self`, `none` when no attestation was established, `undisclosed` when unnamed or unretrievable; omit only without any attestor concept), `cadence`, free-text `attestorJurisdiction` and `attestorLicense`, and an optional `latestReport` whose refinements reject impossible dates and unreconciled liability scopes.

### When to override resilience/decentralization fields

Override default inference for non-Ethereum primaries, third-party bridge deployments, wrappers, centralized custody around on-chain systems, sanction-linked or CEX-held collateral, and regulated issuers that deserve `regulated-entity`.

---

## Phase 3.5 - Editorial Coverage Gate

Before writing the JSON, fill each field or record the gap. The orchestrator routes back to this table.

| Field | Required when | Acceptable waiver |
| --- | --- | --- |
| `oneLiner` | every active or pre-launch coin | none; frozen coins use the past-tense rewrite |
| `mechanismArchetype` | every active coin (a divergent variant needs `archetypeOverride: true` and a `resolved` review) | sourced `mechanismArchetypeReview` with `disposition: "unresolved"`, checked by `npm run audit:coverage -- --domain=mechanism-archetype` |
| `proofOfReserves.attestorTier` | `type === "independent-audit"` | none; unknown is `undisclosed` with the reason in `provider` |
| `mintAuthority` decision | high-value additions or promotions (top-60 rank, ≥ $50M, or obvious issuer mint control) | intentional-gap note naming the unresolved control or source |
| `data/ai-summaries.json` entry | every active coin | skip reason in Phase 5 notes |

`src/lib/__tests__/term-markup.test.ts` rejects unknown glossary slugs and raw markers in summaries. `check:stablecoin-data` validates authored Mint Authority profiles and variant reviews but does not yet require profiles on every high-value direct coin. The annotation corpus is not CI-gated; the `annotations-refresh` skill drains its queue.

---

## Phase 4 - Edit The Registry

Put scalar metadata in the per-coin JSON, `reserves` in `domains/reserves/<id>.json`, the `blacklistabilityReview` in `domains/risk-review/<id>.json` and Mint Authority in `domains/mint-authority/<id>.json` under the [ownership contract](../stablecoin-data.md#mint-authority-and-bridge-risk-ownership). `StablecoinMetaSourceAssetSchema` owns the authored shape. A valid base row is not enough: the listing decision, risk review, Phase 3.5 decisions and observed Phase 1a PASS are also required, and copied examples are not reviews. Add the `canonical-order.json` and `listing-decisions.json` entries, record the Phase 1a path in the packet, and hand completed edits to the single Phase 7 pass. Build, tests and artifact gates fail on **every** addition until these three groups match:

### 4a. Generated client projections

Never hand-edit `src/lib/stablecoin-static-data.ts` or `src/lib/command-palette-search-data.ts`. They re-export gitignored `src/generated/` modules from the `stablecoin-client-projections` artifact, which derives counts, peg coverage, active IDs, homepage profiles and palette tuples in canonical order.

### 4b. Hardcoded catalog snapshots in tests

Update tripwires; never weaken them. `shared/lib/__tests__/stablecoins.test.ts` lists `variantOf` children; `scripts/__tests__/bridge-route-coverage-audit.test.ts` needs reviewed route rows; `src/lib/__tests__/reserve-coinid-validation.test.ts` takes a reasoned `REVIEWED_WARNING_IDS` entry only when a reserve name contains a tracked ticker without an honest `coinId`.

### 4c. Registry-derived artifacts that are checked in

`GENERATED_ARTIFACT_REGISTRY` in `scripts/lib/automation-registry.mjs` owns the inventory and commands; bootstrap runs every safe unit. Catalog edits rotate the Safety Score evaluation-build manifest and may change `llms.txt`. Cemetery units are selected but stay byte-identical for live additions. Regenerate affected tracked units explicitly and commit them with their sources.

---

## Phase 5 - Evaluate Downstream Coverage Branches

Record each branch as added, not applicable or intentional gap with a reason: logo and summary, live reserves, yield, redemption, mint/burn, Mint Authority, blacklistability, bridge routes, price and discovery, Safety Score scoreability and backfill. A recent launch also records a sourced `launch` row in `agents/annotation-candidates.md` (lookback in `scripts/maintenance/build-annotation-candidates.ts`); intake never publishes.

| Branch | Owner and rule |
| --- | --- |
| Logo, summary | Phase 6. |
| Live reserves | [Adding a live-reserve adapter](../live-reserves.md#adding-a-new-adapter) and the [metadata contract](../live-reserves.md#metadata-contract); reuse adapters, add mapped dependency dispositions, otherwise keep curated reserves and record the gap. |
| Yield | If `flags.yieldBearing`, reviewed `yieldConfig` under [Source Configuration](../yield-intelligence-operations.md#source-configuration); move yield ownership to a canonical savings wrapper when one is tracked; unsupported sources become typed gaps. |
| Redemption | [Redemption Backstops](../redemption-backstops.md); weak evidence means a recorded gap and softened `pegMechanism` and summary claims. |
| Mint/burn | [Mint/Burn Flow Tracker](../mint-burn-flows.md) for config, adapters, start block, dust and bridge detection; the shortcut fits only plain Transfer events. |
| Price, discovery | `cmcSlug`, `protocolSlug`, `tradedContracts` and `pegReferenceId` where they apply. |

### 5f. Mint Authority review

Answer whether durable native supply can be created by privileged minters, admins, facilitators, backend signers, governance, timelocks, Safes or custodians, or only by user and protocol mechanics; representations and cross-chain machinery belong to Bridge Risk. High-value additions record a reviewed profile or an intentional gap; without data the card shows `NR`, never safe. Every new profile authors `mintAuthority.headline`: one sentence of at most 25 words without raw identifiers, enforced by `findSummaryBudgetViolations` in `shared/lib/summary-budget.ts`, with the narrative in `summary`.

Research mint paths, proxy, admin and cap powers, Safe thresholds, modules and guards, key custody and incidents from primary sources and pinned reads; a failed read proves nothing. Apply the owner's [scope](../mint-authority-scoring.md#current-v9-scope), [posture derivation](../mint-authority-scoring.md#mint-posture-derivation-and-quality-ladder-932), [D29](../mint-authority-scoring.md#governed-unbounded-issuance-1002), [D30](../mint-authority-scoring.md#minority-veto-issuance-1003), [H](../mint-authority-scoring.md#operationally-governed-issuance-1005), [D32](../mint-authority-scoring.md#uniform-voting-control-1005) and [D33](../mint-authority-scoring.md#availability-invariant-mint-fallback-1006) rules without copying them; only complete, fresh, source-bound certification admits a process rung. Multi-deployment assets complete the [native-versus-Bridge Risk review](../stablecoin-data.md#mint-authority-and-bridge-risk-ownership). Never invent issuance, duplicate bridge capability, borrow a sibling's qualification, target a grade or refresh dates cosmetically. Then run `npm run audit:mint-authority-review` and `npm run audit:mint-bridge-ownership`; they check breadth and ownership, not facts. The `mint-authority-research` skill owns the walkthrough.

### 5i. Safety Score V9 scoreability

A bare new coin publishes as `NR`, not a low score. Missing mechanism evidence needs a reviewed overlay in `shared/data/safety-score-v9/mechanism-review-overlays-v1.json` under the [Mechanism Overlay Evidence Standard](./mechanism-overlay-evidence-standard.md), or a recorded gap separate from Mint Authority; mint facts flow through `adaptMintReview`. Overlays are identity-bound and land through a pinned production replay whose movers are all attributed. Expect the `safety-score-v9-evaluation-build` manifest to read stale until regenerated and committed.

### 5j. Safety Score admission receipt (new-asset evidence packet)

A binary gate for an added active coin file or a `"pre-launch"` -> active move; close the questions or use the owner override. Every added coin file, stubs included, is also checked against both capacity caps. `scripts/ci/check-new-asset-evidence-packet.ts` never re-derives counting, which `shared/lib/safety-score-v9/open-questions.ts` and `projectV9CardOpenEvidence` own; caps live in `shared/lib/safety-score-v9-capacity-limits.ts`. Unreadable statuses fail `check:stablecoin-data` instead.

Commit one `schemaVersion: 3` receipt per gated asset at `.github/artifacts/new-asset-evidence-packet/<id>.json`; `NewAssetAdmissionReceiptSchema` is the field authority and historical v1 and v2 receipts stay parseable. `receiptMode` is `prospective-offline` (default for unshipped coins: binds `prospectiveInputId`, `admissionClockSec`, `evaluatedCohortIds`, `absentRuntimeLanes` and the Phase 1a `supplyObservation`, with runtime lanes explicitly unavailable, never verified-empty) or `production-capture` (binds `captureId` and `captureClockSec` from a `safety-score-v9:replay` artifact; required when a parent collapses to `pipeline-gap` offline). Both carry the projected `card`, one `questions[]` row per carried question, the post-change `registryFingerprint` and `SAFETY_SCORE_V9_EVALUATION_BUILD_DIGEST`; regenerate after the last coin, overlay or scorer edit.

The gate fails when:

- active or catalog cardinality exceeds `SAFETY_SCORE_V9_ACTIVE_MAX_ASSETS` (450) or `SAFETY_SCORE_V9_CATALOG_MAX_ASSETS` (640), or a count is unverifiable;
- the receipt is missing, invalid, mismatched, v1 or v2, or stale on build digest or fingerprint;
- an offline receipt's clock is in the future, older than `NEW_ASSET_ADMISSION_CLOCK_MAX_AGE_SEC` (7 days), predates the cohort's latest curated review or precedes the supply observation; the candidate or a cohort parent is quarantined or `pipeline-gap`; or `--verify` recomputation disagrees;
- own open questions (`bucket: "open"`, `inherited: false`) exceed `NEW_ASSET_OPEN_QUESTION_LIMIT` (6); inherited questions count at their root;
- an own question carries a non-documentation `missing-mint-authority` datum (inherited ones warn).

The `new-asset-gate-override` owner label (`--override`) bypasses only the open-question count, is marked on the pass line and needs a reviewer-note reason. Emit receipts only with `npm run safety-score-v9:admit-receipt` (offline `--asset` and `--supply-observations`, optional `--clock`, `--verify`; capture mode `--from-replay` after an `npm run safety-score-v9:replay` with `--admit-asset` on the newest [prepare-time base export](./safety-score-equivalence-harness.md#prepare-time-base-only)); [Capture-Time Replay](../scripts.md#safety-score-capture-time-replay) owns the CLI. Check with `npm run check:new-asset-evidence-packet -- --base=origin/main` (`--json`; exit `0` admitted, `1` violation, `2` usage).

---

## Phase 6 - Static Assets And Editorial Copy

### 6a. Logos

Add `public/logos/<id>.<ext>` and a canonical-ID `data/logos.json` entry such as `"ausd-acme": "/logos/ausd-acme.png"`; local entries win over provider images. Ship a real logo or record the skip. Compact derivatives for oversized logos (over 64px and over 2500 bytes) and `src/lib/logo-variants.generated.json` are gitignored build outputs: `npm run bootstrap:generated` writes the variant map (`--map-only`), `npm run generated:post-refresh` / `npm run prebuild` / `npm run dev` render the WebPs automatically, and `npm run logos:compact -- --check` verifies the full render locally.

### 6b. Editorial summary

Add a canonical-ID `data/ai-summaries.json` entry with `title`, `text` and `updatedAt`, factual and specific in the coin-summary register of `docs/editorial-style.md`. It renders on detail pages and `/upcoming/` teasers. Use the `write-ai-summaries` skill.

### 6c. Notices

Add `notices` only for user-facing caveats under the [registry editing rules](../stablecoin-data.md#editing-rules), backfilling `asOf` and `sources` before promoting or re-admitting a coin that has them. Stateful `kind` values: `paused` (activity stopped now, optional wind-down `deadline`), `deadline` (holders must act by a date), `depeg` (curated peg behaviour a live incident supersedes; never structural caveats) and `history` (resolved, never an alarm). Placement follows the [coin-state ladder](../design-language.md#coin-exceptional-state); `check:editorial-content` enforces the notice register.

### 6d. Historical annotation corpus (optional)

Curate events the live tape cannot recover into `shared/data/annotations/coins/<id>.json`, registered in `shared/data/annotations/curated-annotations.ts`, following the `annotations-refresh` skill. The chart overlay stays retired; never invent dates.

---

## Phase 7 - Validate

After every authorized edit lands, the coordinator confirms the packet's changes landed, canonical order and listing class exist, active assets have a Phase 1a path, logos and summaries exist or have skip reasons, high-value coins have a Mint Authority profile or gap, a listing or promotion has a fresh Phase 5j receipt, Phase 4b snapshots are updated, and every Phase 5 branch has a note. Every per-coin or per-chain map the addition touches must be registry-derived or covered by a registry-iterating test (rule R5, [ADR-32](../architecture.md#adr-32)); a "keep in sync" comment is not a mechanism.

```bash
npm run bootstrap:generated
node --import tsx scripts/maintenance/generate-llms-txt.ts
npm run check:stablecoin-data
npx vitest run shared/lib/__tests__/stablecoins.test.ts
npm run typecheck:worker
npm run check:generated-artifacts -- --only=stablecoin-client-projections
npm run check:new-asset-evidence-packet -- --base=origin/main
```

Record actually changed outputs and observed results; deferred post-deploy checks are not exercised. Use the [smallest adequate checks](../testing.md#smallest-adequate-check-per-area) per branch (`npm run audit:coverage -- --domain=<domain>`, `npm run check:dependency-review-gaps`, `npm run check:verified-doc-links`) and `npm run build` only for rendering changes. `npm run check:pr` is optional under [Pre-push readiness](../testing.md#pre-push-readiness); the protected `PR gate` decides readiness. New providers or methodology paths update `docs/architecture.md`, `docs/api-reference.md`, `docs/testing.md`, `docs/worker-and-api-limits.md`, the area doc, `/methodology` and its changelog, and the about page.

---

## Phase 8 - Push, Merge, Deploy, Then Backfill

Backfill only after Phase 7, the protected-main PR gate, a GitHub merge and the production deploy; [deployment-process.md](../deployment-process.md) owns that sequence and needs release authorization. Skip pre-launch backfills. `backfill-supply-history` dispatches by metadata (commodities use CoinGecko market caps or reviewed EVM `totalSupply()` replay, never backward projection); `backfill-cg-prices` repairs missing market prices and inserts missing supply rows only for coins whose reviewed supply authority is CoinGecko (never DefiLlama or reviewed on-chain/native supply plans). Always target `--query 'stablecoin=<id>'` and read [One-Shot Backfills](../runbooks/one-shot-backfills.md) for credentials first.

```bash
node --import tsx worker/scripts/one-shot-backfill.ts backfill-supply-history --query 'stablecoin=ausd-acme' --execute
```

## Phase 9 - Post-Deploy Verification

- [ ] The coin appears on detail and its listing view (pre-launch: `/upcoming/`), with logo and summary, without runtime errors
- [ ] `/coverage/` and any `infrastructures[]` hub reflect it
- [ ] After the next lanes: reserves, redemption, yield and mint/burn APIs include configured coverage
- [ ] A new `mintAuthority` profile shows on detail, `/coverage/`, the homepage table and `/screener/`
- [ ] A backfillable asset's market-cap chart is no longer empty

---

## Source Reference

[Stablecoin Data Registry](../stablecoin-data.md) owns the catalog, sidecars, projections and validation commands; Phase 3 schemas own enum values.
