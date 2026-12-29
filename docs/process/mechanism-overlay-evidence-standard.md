# Mechanism-overlay evidence standard

> **Agent navigation** — Start with [Evidence classes](#evidence-classes) and [Component applicability states](#component-applicability-states). Grep the matching heading for scoped reports · metric applicability · process requirements · native-family admission · mixed allocation · bounded reserve facts instead of reading wholesale.

Status: canonical. Ratified by the owner on 2026-07-27 (wave-7 decision D3); extended to the
`commodity-claim` archetype by methodology v9.14. This is the owner-approved evidence standard
referenced by the compiler-bounded overlay gate in
`worker/src/lib/safety-score-v9/extension-mechanism.ts`. Until this document existed, curated
overlay claims on fiat-cash and tbill mechanism components were procedurally forbidden; they
are now admissible only under the rules below.

## Scope

- Curated component claims in `shared/data/safety-score-v9/mechanism-review-overlays-v1.json`
  for the **fiat-cash** components (`claimAndSegregation`, `custodyContinuity`,
  `assuranceAndReconciliation`), **tbill** components (`fundClaimAndSeniority`,
  `navValuation`, `durationAndLiquidity`, `lossRecoveryDesign`), and **commodity-claim**
  components (`titleAndAllocation`, `custodyContinuity`, `assuranceAndReconciliation`,
  `physicalRedemption`). These components are compiler-bounded by design, except
  `assuranceAndReconciliation` (fiat-cash, commodity-claim) and `lossRecoveryDesign`
  (tbill), which the compiler grades from `proofOfReserves.latestReport`. A curated
  overlay claim overrides that conservatism — or that restated report quality — and is
  therefore held to the strictest sourcing bar in the scoring system.
- For `commodity-claim`, the curated `physicalRedemption` component is also the single source
  of the asset's `physical-redemption` mechanism-exit fact: a `measured` component projects a
  `supported` exit fact at the same quality, an `unavailable` component projects an
  `issuer-undisclosed` exit fact, and a `not-applicable` component projects nothing — a
  structurally absent redemption right is not evidence that an exit route exists. As of v10.53
  (2026-11-24 physical-delivery ruling), Exit retains `physical-redemption` as a reviewed
  non-dollar redemption witness (`hasExitSubject`), marks same-notional USD capacity on
  physical-commodity delivery routes `not-applicable` (`v9.exit.physical-delivery-capacity`) with
  zero dollar credit, and no longer uses `physical-redemption` facts to explain a missing
  same-notional USD runtime route or raise `exit:mechanism-profile:physical-redemption` (`U`).
- Component and metric applicability on cdp, synthetic-delta-neutral and rwa-credit-fund
  overlays supports `measured`, `not-applicable` and `unavailable`; wave-7 decision D2
  ratified sdn/rwa, and V10 extends sourced unavailable metrics to cdp.
- Native `ucits-trs-fund`, `shared-reserve`, and `protocol-position` reviews in active
  methodology V10 use the [native-family contract](#native-family-admission-and-grading)
  below. Every component remains applicable; no generic PoR or audit metadata auto-grades
  these families.

fxSAVE illustrates the local-versus-dossier boundary: local ERC-4626 accounting is not parent solvency, liquidation or stressed-recovery proof, and attaching metadata grants no additional score credit. Preserve the separate original citations, hashes and block clocks for the standalone local capture and reviewed dossier evidence; the [capture README](../../shared/data/safety-score-v9/mechanism-measurements/README.md#local-wrapper-evidence) owns their details.

## Evidence classes

A curated quality claim must be supported by at least one **primary** source pinned in the
overlay's `sources` array. Quality grades map to evidence strength; when the evidence class
for a grade is not met, claim the lower grade or leave the component uncurated (bounded).

| Grade | Minimum evidence |
|---|---|
| `strong` | Independent, named attestor or auditor; dated reserve-to-liability (or NAV) reconciliation at monthly-or-better cadence; the legal claim/segregation structure documented in enforceable filings (prospectus, trust deed, regulatory register) — all three, each pinned. |
| `adequate` | A dated independent attestation, regulatory filing, or independently operated oracle feed (Chronicle-class) covering the specific component; cadence quarterly-or-better; no unresolved contradiction with issuer statements. |
| `limited` | Issuer-published structured data (API, dashboard with itemized figures) corroborated by at least one verifiable external anchor: an on-chain read, a regulatory register entry, or a named third-party service agreement. |
| `weak` / `failed` | Documented evidence of the deficiency itself (a measured shortfall, a lapsed attestation, an adverse event), pinned like any other claim. Never grade `weak` merely because evidence is missing — absence of evidence keeps the component bounded, it is not a measured weakness. |

## Scoped reports and bounded observations

Scoped financial engagements retain exact deployment/book/exclusion identities and a matched historical denominator. Financial-assurance fragments require an admitted current economic partition plus a complete verified current-book/exclusion join; remaining share keeps bounded-unknown quality and issuer-undisclosed responsibility. Report units never substitute for current USD liabilities, and scoped reconciliation never silently upgrades whole-token reconciliation or recovery design.

Without that current partition and book join, exact coverage is diagnostic and preserves exactly the legacy report treatment, including the authored legacy reconciliation label, recovery and overlay treatment. A null current-liability share does not withdraw legacy credit. The only exception without a partition is an admitted verified current report envelope explicitly excluding nonzero or unknown-amount liabilities that are affirmatively still owed, with exclusion sources accessed no later than the scope review. Such evidence may remove overbroad legacy credit; merely omitting catalog deployment refs (including escrow-backed representations) may not.

Portfolio, on-chain and standing-structure envelopes have independent clocks and never grant financial assurance, reconciliation or seasoning; a code-security audit is not a financial engagement. Standing feeder identity establishes only a conservative whole-holder instrument, not current holdings, NAV or legal priority. Bounded on-chain observations may identify exact reviewed reserve/escrow contracts and native technical subjects such as `gnosis:native:xdai`, independently of holder `contracts[]` and financial-coverage liability refs. These identities grant no financial, supply or assurance credit; reserve contracts cannot be reused as financial liabilities.

Authored and live observations of the same scope are revisions, not additional
reserves. A fresh admissible live revision supersedes authored evidence with the
same scope ID, kind, liability book and exact deployment set; otherwise admissible
authored evidence remains authoritative. Expired observations do not participate.
Each scope emits one admission and only the selected revision's provenance.
Duplicate scope identities within a source and conflicting identities across
non-expired sources still fail closed; financial-report overlaps retain their
existing double-count protections. A rejected non-expired observation is diagnostic
only when no admissible revision is available, and grants no evidence or credit.

Full independent and operational financial assurance require complete applicable scope; overlays cannot bypass that gate. Exact authoring and producer contracts live in [Stablecoin Data](../stablecoin-data.md#registry-editing-entry) and [Live Reserves](../live-reserves.md#snapshot-admission-gates).

Owner-adopted v10.28 `publishedResidualCategory: true` is an explicit reviewed assertion of an issuer-published named measured category, not a name/producer heuristic. Require its exact source key, issuer category, amount and complete same-close book denominator under admitted full-composition provenance. Static admission preserves the marker; live relief requires a full-composition key/name/percentage match, never classification-only review. Do not mark invented balancing rows, missing censuses, unvalued positions or inferred coverage. Aggregate eligible shares must be ≤1%, without upward epsilon or relief by splitting. Original clocks, identities, references, full weights and scoped C/U pillar pricing remain; only the evidence-limiting reason changes. No classification, assurance, liquidity or reserve credit is granted. Other admission, uncertainty and withhold gates remain; “non-limiting” never means unpriced or fully disclosed reserves.


## Explicitly insufficient (never admit these)

Wave-6 packet research produced the canonical negative examples; they remain the test:

- A regulatory license or registration alone (BMA licensing is not reconciliation evidence —
  `fusd-finchain`).
- Announced or in-preparation attestations ("public attestations are being prepared" —
  `gbpe-monerium`).
- Issuer dashboards without an itemized, dated reconciliation or any external anchor
  (`usdu-usdu-finance`).
- Marketing pages, blog posts, or press releases, except as corroboration of a primary
  filing they link to.
- Any source that cannot be pinned (login-walled, undated, or mutable without archive).

## Component applicability states

- `measured` — the component has a sourced quality claim that meets the evidence class for
  that quality. Omitting applicability on a quality claim has the same meaning.
- `not-applicable` — the component structurally does not apply to the mechanism. Requires a
  rationale and a pinned primary source demonstrating the structural absence. It is not a
  shortcut for a disclosure that could exist but was not found.
- `unavailable` — the component applies, but the reviewed disclosure location does not
  publish enough evidence to assign a quality. Requires a rationale naming the missing
  disclosure and a `sourceUrl` matching the overlay's `sources` array. The component remains
  bounded-unknown, its penalty is retained, and responsibility re-attributes to
  issuer-undisclosed. This is a sourced nondisclosure disposition, not a quality claim or an
  evidence closure.
  - **Do not use `unavailable` on the auto-known assurance component without checking
    `proofOfReserves.latestReport` first.** `assuranceAndReconciliation` (fiat-cash,
    commodity-claim) and `lossRecoveryDesign` (tbill) are the one case where the compiler
    fallback (`assuranceFact()` in `worker/src/lib/safety-score-v9/extension-mechanism.ts`)
    can already be `known` rather than bounded. `expandOverlayReview` prioritizes curated
    entries over that fallback, but `buildSafetyScoreV9MechanismReview` subsequently enforces
    admitted report scope and technical on-chain-observation bounds. Outside those gates,
    a curated `unavailable` row can demote a known fallback to bounded-unknown.
    When `proofOfReserves.latestReport` supplies both period end and publication date, known
    assurance method and scope, and genuinely supports the report's own grade, leave
    the component out of `components` entirely rather than curating it unavailable.
    An uncertain dated review reference is not assurance evidence. The regression guard is
    `shared/types/__tests__/safety-score-v9-overlays.test.ts`, not the build.

## Metric applicability states (cdp / sdn / rwa)

- `measured` — a numeric value with a pinned source. Default when applicability is absent.
- `not-applicable` — the metric structurally does not apply to this mechanism (for example
  a maturity ladder on a demand-deposit claim). Requires a rationale AND a pinned source
  demonstrating the structural absence. Skips the linked structural penalty signal.
- `unavailable` — the metric applies but the issuer publishes no measurable value. Requires
  a rationale naming what was searched and a pinned source for where the disclosure should
  live. The linked conservative structural signal may keep firing, but it remains
  issuer-undisclosed rather than measured-adverse: an absent value is never converted into
  a measured finding. Use this state honestly — it records nondisclosure, it does not clear
  it.
- CDP `unavailable` requires a null value, nonempty rationale and cited evidence. It
  creates neither numeric adverse signals nor favorable credit. Applicable components
  without authenticated quality stay bounded-unknown with their policy charge and
  evidence trace; independently evidenced component quality remains intact.

Owner ruling 12 removes measured adversity from unauthenticated BUCK liquidation and
dormant FXD funded-backing claims. suiUSDe's July upstream measurements are analogous
context, not direct coverage; these scope corrections do not refresh evidence dates.

## Measured collateralization

The optional collateralization measurement is a sourced reserve-to-liability
pin, not a reserve-composition or surplus-credit claim. The compiler carries
its source URL, evidence references, and `measuredAt` (the measurement's own
`measuredAt` when authored, otherwise the overlay's evidence-pin `reviewedAt`
date or exact UTC instant); it uses the existing
`evidenceExpiry.mechanismOverlayMaxAgeSec` budget and the same admission rule as
the overlay. An undated or unevidenced measurement is unknown and produces
neither a haircut nor credit. An admitted ratio below one scales Backing and its
ceiling, and keeps doing so past that budget until a newer measurement replaces
it (#2785); ratios at or above one grant no credit.

Every authored measurement requires a stable `measurementId` identifying the
measured subject and immutable pin (for an on-chain census: asset, chain, block).
A serial wrapper that
inherits already-haircut parent Backing carries the application identity,
date, evidence references, originating asset, and immediate inheritance parent
in its Backing trace; the same pin is never multiplied again. A distinct
wrapper-local shortfall remains chargeable. Copy the parent's `measurementId`
unchanged when asserting the same measurement, even when an overlay review is
re-pinned or its rationale is reworded; only a genuinely different measurement
receives a new identity.

A recorded `collateralizationRatio` more than 0.005 below 1 needs one of two records:
a measurement whose ratio is at most 0.005 above it, or a `ratioBelowOneReason` with a
source, a rationale and `downToRatio`, the lowest ratio the reason explains.
`npm run check:safety-score-v9-data` enforces this for recorded ratios (and optionally
checks CDP collateralization drift via `--live-ratios` / `--as-of`). The weekly
[curation sweep](./safety-score-curation-expiry-sweep.md) applies the same rule to live
reserve ratios, flags CDP collateralization drift (live divergence, unrecorded live
ratios, or stale static ratios), and lists the coins that fail. There an expired overlay or measurement no
longer counts, so a haircut Backing still applies is listed for renewal. Stale or other
unadmitted snapshots are listed apart. Unreadable ratios fail the sweep.

## Process requirements

The runtime-neutral `shared/lib/safety-score-v9/mechanism-fields.ts` descriptor owns
component field/key pairs and required metric keys for overlay expansion and simple-family
evaluation. Its schema-coverage test guards completeness; production does not inspect Zod
internals. Compiler fallbacks share those fields, retaining explicit assurance, maturity and
physical-redemption exceptions. Specialized CDP, synthetic, algorithmic and RWA evaluators
remain separate; a descriptor grants no quality or applicability credit.

- Every overlay entry carries `reviewedAt` (the evidence pin as strict `YYYY-MM-DD`
  or `YYYY-MM-DDTHH:MM:SSZ`, optionally with 1–3 fractional-second digits), descriptive
  source labels, and notes stating what was measured, at what timestamp/block, and why each
  grade was assigned.
- When metrics are read again without a new review, `metricsMeasuredAt` records the date of
  that reading and coin pages print it with the metrics. Admission and expiry keep `reviewedAt`.
- A `risk-absorption` variant's loss exposure is the book it funds or insures, so its
  collateralization and liquidation components review that book: collateral, safety
  parameters, current liquidation callability, obligor concentration. `not-applicable` is
  admissible only when no such book exists, never because the book's contracts sit outside
  the wrapper (stUSDS look-through, 2026-11-25). Weak/failed grades still need pinned
  evidence of the deficiency.
- A changed component may carry its own `review` with `reviewedAt`, `reviewer`,
  `rationale` and primary `sources`. Its sources must also occur in the overlay
  source list (and its applicability source, if any, in its own review). That
  component uses its own admission/expiry gate and evidence reference; never
  replace the global date to renew untouched metrics, measurements or siblings.
  A component-only review does not extend an expired whole overlay's admission.
- A current explicit component review governs its own evidence clock after the
  report-scope and technical-observation gates have been applied. A separate older
  `latestReport` remains diagnostic research history; it is not co-bound as a
  required current source that can expire the newer component. This does not
  renew the report or bypass scoped financial-assurance admission.
- Future and same-day-unadmitted components retain no quality credit. Any already
  registered historical evidence stays referenced through diagnostic gap history,
  separately from current fact references and causal proof. Expiry retains stale
  history and the ordinary bounded gap; none of these transitions may orphan an
  evidence row or turn an asset-local admission gap into a global schema failure.
- Date-only overlay claims become score-bearing only after the reviewed UTC day has elapsed.
  During that day the admission gap is method-owned; clocks before the review date receive
  neither the future overlay nor its disposition.
- An exact UTC timestamp is admitted at that instant (`clockSec >= admissionInstant`),
  including earlier on the capture's UTC day; a later instant remains future evidence.
  Only uppercase `T`/`Z` UTC timestamps with seconds and optional milliseconds are accepted;
  offsets, missing seconds and impossible calendar dates are rejected.
  Curate the actual evidence pin, never substitute the capture clock to gain admission.
  Existing date-only reviews are not converted and keep their next-midnight admission.
- Curated overlay claims expire 365 days after their own review start
  (`evidenceExpiry.mechanismOverlayMaxAgeSec`): UTC day start for date-only values,
  the exact instant for timestamp values, not the delayed admission instant.
  At expiry components re-bound to the conservative compiler path until re-pinned.
- Metric-applicability and non-measured component `sourceUrl`s must match an entry in the
  overlay's `sources` array (validator-enforced).
- Overlays are identity-bound: every batch lands through a replay on the pinned production
  envelope with an attributed mover list before push. Unexplained movers stop the batch.
- Adverse-pinned assets take no overlay edits without an explicit owner ruling.
- Fabricating, extrapolating, or averaging a metric to satisfy schema completeness is
  prohibited; the `unavailable` state exists precisely so honesty and schema validity never
  conflict.

## Native-family admission and grading

`MECHANISM_ARCHETYPE_VALUES` owns family vocabulary; strict review schemas in
`shared/types/safety-score-v9-backing.ts` own the component contract. A native family requires
an exact-token `mechanismArchetype` and a resolved, sourced `mechanismArchetypeReview` naming
the current holder claim, deployment and model. The compiler admits that review only after
its UTC day and before the existing mechanism-overlay expiry boundary. A label, a similarly
named token, an issuer fallback configuration, or a retired deployment never establishes
identity: a missing, unresolved, mismatched or noncurrent claim remains `missing-archetype`/NR.
After identity is established, absent protection or unreconciled quantitative detail is
bounded, not a new unsupported-family blocker.

| Family | Required component fields |
|---|---|
| `ucits-trs-fund` | `fundClaimAndSegregation`, `navAndReconciliation`, `portfolioHedge`, `counterpartyAndCollateral`, `custodyContinuity`, `defaultRecovery` |
| `shared-reserve` | `holderClaim`, `liabilityConservation`, `reserveCustody`, `encumbranceAndAllocation`, `defaultRecovery` |
| `protocol-position` | `holderClaim`, `liabilityConservation`, `positionCustody`, `encumbranceAndAllocation`, `defaultRecovery` |

The claim component is serial: a missing or unsupported exact claim cannot earn a rating.
A documented operational claim can be limited while enforceable legal priority is unknown;
it is not a statutory fiat claim or proof of segregation. Every unproved component remains
a required fact with null quality priced by `unknownQuality("backing", cause)` (C35/U50).
Unvalued circular positions, residual modules, contingent derivatives and unknown liabilities
are charged in conservation/NAV and allocation/collateral components; absence never becomes
zero economic exposure. Issuer nondisclosure keeps `issuer-undisclosed` attribution and its
charge. Explicit `unavailable` rows name the missing fact and source searched; `not-applicable`
and position metrics are rejected for these families.

Grade the lowest fully established rung for the **whole named component**, using the evidence
classes above:

- **Claim:** limited needs the current exact-token operational claim in primary code/terms
  plus deployment or external corroboration. Adequate additionally needs enforceable fund,
  holder-right and segregation terms for the protections claimed. Strong needs complete
  independent reconciliation and enforceable legal prerequisites, not merely UCITS status.
- **Conservation/NAV:** limited needs dated itemized assets and matching liabilities/share
  classes, a reproducible valuation basis and an external anchor. Adequate requires independent
  component-scoped reconciliation at quarterly-or-better cadence; strong requires monthly
  signed complete reconciliation and enforceable protections. Unknown residual scope,
  exclusions, liability denominator or accounting timestamp keeps the component bounded.
- **UCITS hedge:** limited needs current identity-bound physical and signed derivative
  inventory plus the filed portfolio-wide TRS strategy. Adequate additionally reconciles
  every covered and uncovered sleeve with independently verified valuation; strong meets
  complete monthly independent/legal prerequisites. Gross holdings, notional, signed MTM
  and cash are different concepts: never normalize absolute swap marks into reserve weights.
- **UCITS counterparty/collateral:** limited needs dated exact counterparties and posted/
  received collateral exposure with an external anchor. Adequate adds independently verified
  current netting, collateral and reuse scope; strong adds complete independent reconciliation
  and enforceable protections. A rating or daily-unwind promise alone is insufficient.
- **Custody:** limited needs itemized current immediate holders/custodians with chain or filing
  anchors. Adequate adds evidenced segregation and continuity/replacement protections;
  strong meets complete independent/legal prerequisites. A Safe identifies location, not
  signer independence or insolvency priority. Protocol positions price receipt/vault/manager
  continuity locally; underlying stablecoin reserve quality remains upstream.
- **Allocation/encumbrance:** limited needs current complete inventory, liabilities and
  documented allocation/encumbrance rights. Adequate/strong add independent reconciliation
  and enforceable protections at their respective cadences. Unknown pool membership, other
  creditors, residual modules, reuse or external recovery stays bounded.
- **Recovery:** limited needs the exact current loss/withdrawal/default procedure and scoped
  priority from primary code/terms plus an external anchor. Adequate adds enforceable priority,
  funded resources and independent verification; strong meets monthly complete independent/
  legal prerequisites. Happy-path quotes, bridge withdrawals, ERC-4626 conversion and daily
  swap unwind alone do not establish stressed recovery.
- **Weak/failed:** require demonstrated deficiency, never unsuccessful research. Existing
  structural machinery prices proven failure; unknowns retain unresolved ownership.

The numeric authority is only `semantic.backing.archetypes` in the methodology policy JSON,
including component weights, serial and structural keys. Its required
`allowCompleteLiveParentMechanismBypass` is false for these families and true for existing
families: complete live parent quality can price the reserve group but cannot erase the
native family's local mechanism components. Serial adverse parent limits, current measured
collateralization shortfalls, withholding, supply and controls remain unchanged.

Mento reserve-backed currencies all use one shared-reserve rubric, including USDm/EURm with
their current V3 FPMM claim rather than deprecated V2 pools. CDP-backed GBPm/CHFm/JPYm remain
CDPs. Shared pool liabilities include noncatalog PHPm/NGNm where applicable; reserve assets
are not counted once per liability. EURSAFO's exact SAFO EUR share-class fund interest is
not Treasury backing; a zero-unmapped fund-share feed does not close hedge or recovery gaps.
USDB/USDU operational position claims do not prove fiat ownership; external swaps do not
value endogenous modules or grant favorable oracle tiers. USDR remains unresolved absent
current exact-token claim evidence.

This capability uses existing reserve envelopes and curated dated overlays (`metrics: {}`).
It introduces no position producer, circular netting, look-through allocation feed, reserve
percentage/supply override or oracle-tier change. Future position packets would need exact
identity, observation clocks/blocks, complete census, valuation provenance, nullable assets/
liabilities/encumbrances with explicit reasons and separate signed derivative legs; no such
packet or producer is admitted here. Later data authoring must be a uniform Mento cohort
cutover, not an AUDm/CADm-only restoration; token-specific grades may differ under one rule.

This is a future position-feed admission specification, not a disabled producer or flag. Before any packet/admission, each coin must resolve its own exact-token backing evidence: JPYm's retained FPMM conversion target is not current CDP-backing proof, and any present exit-diagnostic role needs independent evidence; CHFm's CDP identity and contracts are identified in its own reviewed overlay, but whole-liability reconciliation and stress-executable offset coverage remain unasserted. Neither coin may copy the other's ruling or invent CDP metrics. Preserve existing bounded reviews while external evidence questions remain open. A future same-date whole-pool packet must count shared liabilities (including PHPm/NGNm) once, cover every shared-reserve coin uniformly, and establish valuation, encumbrance and current claim identity before prospective movers and accepted-capture equality.

## Mixed allocation and legal-layer scope

`shared/types/safety-score-v9-allocation.ts` owns the strict `scopeKind` union:
`whole-allocation` retains legacy whole-book date semantics; `per-dimension` carries exact
scoped claims and cannot satisfy the whole-book branch merely by omitting an uncertain field.
Each claim records `claimKey`, `dimension`, `layer`, exact `target`, `coverage`, `disposition`,
dimension-specific `statement`, rationale, `reviewedAt`, `observedAtSec`, `expiresAtSec`,
sources and source-bound observations. Scoped reviews use exact UTC ISO timestamps or
conservative date-only end-of-day admission and never admit future observations.

Contract targets name chain/address, immutable code or exact proxy implementation, block,
observation time/source and the complete reachable target set. Legal reserve-leg targets name
nullable `sourceKey`/`providerOrEntity`, conditional or whole-book applicability and conditions.
Conditional coverage keeps `shareFraction: null` absent a measurement. Whole-dimension proof
requires the accepted-reserve-envelope denominator, complete nonoverlapping `reserveSourceKeys`
and `shareFraction: 1`; identifying a legal provider alone does not establish full-book coverage.
Compiler-owned `allocationScopeIdentityReview.registeredDeploymentKeys` comes from the supplied
registry contract roster; implementation observations must bind those registered deployments.
An idle-custody N/A additionally requires source-bound `idleCustodyProof` naming the
`burn-parent-mint-parent` mechanism, `upstreamAssetId`, `parentTokenAddress`, `burnSourceUrl`
and `mintSourceUrl`, matched to the actual serial dependency and its parent's exact same-chain
registered token.

The compiler no longer emits private `allocationScopeFacts` or derives required
contract/entity/holder layers from verified reserve/custody facts. Authored per-dimension
claims remain schema-validated evidence records: their source evidence is published under
`allocation-scope:<claimKey>` component evidence, but they grant no allocation grade,
synthesized `integration-missing` diagnostic, fallback-risk effect or issuer-nondisclosure
charge. Reviewed adverse and `issuer-undisclosed` claims remain adverse in the authored
review data; they produce no compiler charge.
Burn-parent/mint-parent idle-token custody absence is a contract-only N/A, not legal segregation
or bankruptcy protection. Parent claims must match a real dependency edge and remain adverse-only
diagnostics: they never grant supervision, holder rights, favorable parent Backing, cap relief
or supply changes. Per-coin allocation evidence remains authored review data, not a deferred
compiler fact.

## Bounded reserve maturity and liquidity facts

Active methodology V10 admits bounded reserve facts through `ReserveBoundedFactSchema` and the
asset-keyed `reserve-bound-facts/<id>.json` registry shards (compiled into `reserve-bound-facts-v1.json`), or the same
payload on a live reserve slice's `boundedFacts`. These are independent scoped
facts, not reserve composition, dependency weights, supply or Exit capacity.
Keep the original category intact; use an exact source/exposure key or a named
sub-instrument. A sub-instrument without a same-snapshot `coveredShare` is diagnostic
only. Every fact pins its primary URLs, publisher, assertion, content digest and
own `asOfSec`; reviewed research additionally names reviewer/date/confidence,
while a producer names observer/source/run/timestamp/confidence without a fake review.

- Contractual maturity maxima require a legally binding instrument claim covering
  all instruments in their exact scope. Calendar months use the longest Gregorian
  calendar duration, not a 30-day conversion. Observed maxima never become covenants,
  WAM/WAL or fund-share expiry: reconcile a dated gross-value roster to its gross
  denominator, use the worst residual tenor, cap informational credit at the policy
  quality selector, and retain the uncovered factor. Already matured instruments
  are not assumed paid. Observations contradicting a covenant withhold its positive
  credit and retain a machine-readable rejection.
- Exhaustive enforceable eligibility envelopes constrain a worst-feasible allocation,
  satisfying minima before filling permitted capacity in ascending quality order.
  Non-exhaustive marketing lists and infeasible constraints grant nothing. Eligibility
  does not create composition: missing-composition gaps, issuer-undisclosed responsibility,
  unknown concentration and all original ceilings remain.
- Current availability requires a reproducible native-asset numerator and positive
  same-snapshot denominator. Reject numerator above denominator; never clamp.
  The evidenced fraction resolves only the unknown liquidity factor at the policy's
  `limited` current-availability quality. It is neither stressed realization nor an
  executable USD exit. Positive independently scoped bounds are not summed where
  coverage could overlap; adverse information and known whole-scope classifications
  continue to bind.
- Structural maturity absence requires the governing instrument and complete scope;
  an open-ended subholding cannot clear the whole-mechanism WAM signal. Stressed
  realization facts separately identify collateral, gross coverage, stress scenario,
  haircut budget, execution conditions, settlement asset and elapsed bound.
  Collateral transfer, ordinary T+1 targets and gated redemptions are not stressed
  final USD settlement. Partial stress coverage never sets the entire horizon.

Admission uses the fact's own snapshot, never its fresh review to renew an old
portfolio. Hard constraints use `reviewedReserveClassificationMaxAgeSec`; portfolio
observations use composition maximum age plus reporting grace; current availability
uses `currentLiquidFractionMaxAgeSec` (10,800 seconds), further restricted by the
producer/run budgets. Date-only reviews must have fully elapsed. Live observations
must match `boundedFactsGeneration` exactly. Compiled `reserveBoundFacts` retain
independent status, evidence references, source generation, resolved freshness budget
and rejection reason. Contradictory same-scope/same-generation records quarantine the
asset; historical captures without new facts retain their original scores.

Origin's producer emits same-pin idle USDC / total vault USDC on the existing keyed
row, without increasing its idle-only redemption capacity. No separate itemized
collateral observer is shipped: external strategy figures (Ethereum/Base/Hyper
analytics) must not join the Ethereum vault denominator without same-generation
reconciliation.

Authoring procedure: pin governing identity/scope and assertion; obtain the complete
same-date gross coverage or leave it null; choose the factual kind (never reinterpret
an observation as a covenant); record the true source/review clocks; compile and inspect
the independent admission diagnostics; replay against an unchanged capture and review
directional factor changes, unknown tails, original ceilings and public evidence references.
Issuer non-disclosure keeps its charge. Registry entries and coin data require a separate
reviewed authoring pass; this capability does not manufacture evidence closure.

## Incident reviews and lane closure (v10.38)

A curated negative incident review is a separate claim kind from a mechanism-overlay
quality claim: it resolves a control's `incidentState`, not a component quality. Its
authoring contract stays in
incident-review authoring and sharded registry rules (`shared/lib/safety-score-v9/reviewed-registry.ts`);
this section tracks current closure rules; authored identity admission began in v10.38.

- `conclusion: "no-known-incident"` asserts **no known control-domain incident on the
  named scope inside the stated window**: compromise of a key, signer, verifier or admin;
  unauthorized or unbacked mint, release or burn; theft or escrow drain; stuck or lost
  supply; an unauthorized upgrade, peer or verification-config change; or a pause or
  suspension still current at `reviewedAt`. Operational availability, peg, wrapper and
  reserve events are disclosed in the review's findings and sources; they never carry the
  conclusion and never become a positive incident row.
- Identity is authored, never a compiler digest. Admitted scopes are the authored control
  tuple (`routeId` with one `controlId`, or a sorted `controlIds` contributor set, or
  `controlId: "*"` for the route-level fact that carries no authored ids), the asset-local
  mint form (`controlId` without a route), and the unchanged deployment scope. A `"*"`
  review never matches a fact with authored ids, an aggregate never matches a different
  contributor set, and an authored review never falls back to a digest key.
- The runtime registry keys a row by `(assetId, reviewId)`. A provider-wide review is
  authored once per provider and fanned out at build time to one row per covered asset
  while keeping its `reviewId`; every authored lane must survive the fan-out.
- Since v10.43, a global-scope bridge fact may use the incident join only on its own
  native or explicitly issuer-operated route. Global mint/oracle controls, global
  third-party routes and sibling lanes gain no closure. Lane eligibility, reviewed closure
  status and release approval are recorded in the [v10.43 changelog](../../shared/data/methodology-changelogs/safety-score/v10.json);
  `lane-screening-emitter-inventory-v1.json` owns the catalog count.
  Fresh mover measurement and the first accepted production
  cycle remain separate acceptance requirements; screening coverage grants no closure
  authority.
- Each eligible lane's closure needs current provider reviews per authored provider key (or the
  issuer surface for `rail: "issuer-operated"`), a current issuer surface naming the lane,
  descriptor/fact contributor parity and the newest v2 certificate for
  `(subjectDeploymentKey, screeningSetId)`: `no-material-admin-event`, contiguous coverage
  and a window end within `laneIncidentCertificateMaxAgeSec`. Missing/v1 certificates close nothing.
- A route that no authored control names is a lane with contributor `*`. A descriptor
  emitter on another EVM chain (`chain`, a governed contract) stays out of the lane's
  screening set and certificate. Every reviewed lane on that chain whose descriptor screens it
  under the same pin must then hold a clean, current admitted certificate, and one of those
  descriptors must screen every reviewed family; `incidentCoverage.crossChainCertificateIds`
  names the certificates.
- Certificate identifiers are never authored. `laneScreeningRefs` and `coveredControls`
  are removed shapes; `npm run check:incident-review-keys` rejects either, rejects an
  `asset:<id>` route on an issuer row, and rejects a provider renewal that drops an incident
  another current review of the same provider discloses.
- `providerIncidents` is required (empty = searched, none found). OQ-1 checks current same-key
  disclosures from earliest witness start through evaluation, including non-covering reviews
  and post-window exposure. Exemptions aggregate per `incidentKey` only from covering reviews:
  deployment after finite exposure or pinned exposure-time config excluding compromised-only
  verification. That config proof is one read plus an interval config-change log, or (owner
  ruling 2026-11-01, issue #1778) at least three bracketing reads of distinct blocks (number
  and hash) inside the exposure, each excluding compromised-only verification, plus exactly one
  disclosed change for each consecutive pair of reads whose configuration differs. Since
  v10.45 the LayerZero provider review brackets thBILL's four OFT lanes against the KelpDAO
  LayerZero Labs DVN exposure, 2026-03-06 to 2026-05-20 (owner ruling 2026-11-15). No
  observed exploit/current config is an exemption; only verifier compromise permits
  exemptions. Other classes cannot name covered lanes.
  Unreadable foreign reviews never quarantine the local asset: affected provider lanes stay
  unknown with `bridge.diagnostics.incidentClosureFailures` code
  `provider-incident-disclosures-unreadable`, naming lane, provider and foreign assets.
- `incidentCoverage` on a compiled fact is derived provenance written by the router
  (`provider-screening`: provider review ids, the issuer-surface review id, the screening
  set, the certificate id and the contributor ids), never authored input.
- A review is admitted only when the evaluation clock is at or after both `reviewedAt` and
  `windowEndSec`, and no more than 365 days past either (the policy's reviewed-research
  budget). A date-only `reviewedAt` is admitted after its UTC day ends; a timestamp is
  admitted at its instant. Retirement keeps the row's provenance but removes it from
  routing and evidence.
