/**
 * OpenAPI field descriptions for SharedComponents.$defs — Shard 3/4.
 * Source-grounded from owning Zod schemas under `shared/types/` and `shared/contracts/`.
 */

export const SHARED_DEFS_PATH_PART_3: Record<string, string> = {
  // Shared_array_hf2b35bc5152c (ChainsResponse.chains[]) — disambiguate nested `id`, `name`, `source`
  "SharedComponents.$defs.Shared_array_hf2b35bc5152c.dominantStablecoin.id":
    "Canonical Pharos stablecoin ID of the largest stablecoin by supply on this chain.",
  "SharedComponents.$defs.Shared_array_hf2b35bc5152c.topStablecoins.id":
    "Canonical Pharos stablecoin ID of this ranked top stablecoin on the chain.",
  "SharedComponents.$defs.Shared_array_hf2b35bc5152c.chainEnvironmentEvidence.name":
    "Display name of the chain or rollup project in the L2BEAT registry.",
  "SharedComponents.$defs.Shared_array_hf2b35bc5152c.chainEnvironmentEvidence.snapshot.source":
    "Upstream L2BEAT snapshot source label (bundled static snapshot or live API feed).",
  "SharedComponents.$defs.Shared_array_hf2b35bc5152c.chainEnvironmentEvidence.snapshot.fetchedAt":
    "ISO 8601 timestamp string when the L2BEAT chain-environment snapshot was fetched.",

  // Shared_accessRestricted_dependencyConcentration_deploymentPlace_h62a2fa8f52e5 — non-null nested underlyingSafetyScore
  "SharedComponents.$defs.Shared_accessRestricted_dependencyConcentration_deploymentPlace_h62a2fa8f52e5.opportunityRisk.underlyingSafetyScore":
    "Paired Safety Score (0-100) of the underlying stablecoin before opportunity-level risk adjustments.",

  // Shared_capacityBasis_gates_holder_h4ea7ec8cd541 — disambiguate nested `reason` and `requestedRawInput`
  "SharedComponents.$defs.Shared_capacityBasis_gates_holder_h4ea7ec8cd541.points.reason":
    "Machine-readable explanation for a diagnostic or partial-fill execution point, or null on full certified fills.",
  "SharedComponents.$defs.Shared_capacityBasis_gates_holder_h4ea7ec8cd541.points.canonicalAttempt.reason":
    "Machine-readable failure or anomaly reason for the canonical diagnostic execution attempt, or null on clean completion.",
  "SharedComponents.$defs.Shared_capacityBasis_gates_holder_h4ea7ec8cd541.points.canonicalAttempt.requestedRawInput":
    "Unsigned integer string of raw base-unit input tokens requested in the canonical diagnostic execution attempt.",

  // Shared_backing_genius_geniusUnavailableReason_hab59333d8d01 (ComplianceApiRowSchema) — disambiguate nested `id` and `status`
  "SharedComponents.$defs.Shared_backing_genius_geniusUnavailableReason_hab59333d8d01.mica.references.id":
    "Stable lowercase kebab-case editorial link ID disambiguating MiCA references that share a URL.",
  "SharedComponents.$defs.Shared_backing_genius_geniusUnavailableReason_hab59333d8d01.mica.status":
    "EU MiCA regulatory status (`authorized`, `pending`, `transitional`, `non-compliant`, or `out-of-scope`).",

  // Shared_Union_h0a57e7af65df (DdrForecastReadinessSchema) — disambiguate nested `components[].score`
  "SharedComponents.$defs.Shared_Union_h0a57e7af65df.components.score":
    "Normalized readiness sub-score (0-1) contributed by this individual forecast-readiness component.",
};

export const SHARED_DEFS_PART_3: Record<string, Record<string, string>> = {
  // ChainsResponse.chains[] (ChainSummarySchema)
  Shared_array_hf2b35bc5152c: {
    id: "Canonical Pharos chain registry identifier (lowercase slug, e.g. `ethereum`, `arbitrum`, `tron`).",
    name: "Human-readable display name of the blockchain network (e.g. `Ethereum`, `Tron`).",
    logoPath: "Site-relative asset path to the chain network logo icon.",
    type: "Blockchain execution family classification (`evm`, `tron`, or `other`).",
    totalUsd: "Aggregate observed stablecoin circulating supply in USD attributed to this chain.",
    change24h: "24-hour signed change in chain stablecoin supply in USD, or null when baseline history is unavailable.",
    change24hPct: "24-hour fractional change in chain stablecoin supply as a signed ratio, or null when baseline is unavailable.",
    change7d: "7-day signed change in chain stablecoin supply in USD, or null when baseline history is unavailable.",
    change7dPct: "7-day fractional change in chain stablecoin supply as a signed ratio, or null when baseline is unavailable.",
    change30d: "30-day signed change in chain stablecoin supply in USD, or null when baseline history is unavailable.",
    change30dPct: "30-day fractional change in chain stablecoin supply as a signed ratio, or null when baseline is unavailable.",
    stablecoinCount: "Count of tracked stablecoins with positive observed circulating supply on this chain.",
    dominantStablecoin: "Summary of the single largest stablecoin by supply share on this chain.",
    symbol: "Ticker symbol of the stablecoin on this chain (e.g. `USDT`, `USDC`).",
    share: "Fraction (0-1) of this chain's total observed stablecoin supply held by the stablecoin.",
    topStablecoins: "Top stablecoins on this chain ranked by supply (up to 5 rows for positive-supply chains).",
    supplyUsd: "Observed circulating supply in USD of this stablecoin on the chain.",
    dominanceShare: "Chain supply divided by canonical global stablecoin total (`totalUsd / globalTotalUsd`), or null when global total is unavailable.",
    healthScore: "Composite Chain Health Score (0-100) combining concentration, quality, peg stability, backing diversity, and chain environment, or null when NR.",
    healthBand: "Qualitative Chain Health Score band (`robust`, `healthy`, `mixed`, `fragile`, `concentrated`), or null when unrated.",
    healthFactors: "Component factor sub-scores (0-100) feeding the Chain Health Score.",
    concentration: "Supply concentration health sub-score (0-100); higher scores reflect lower single-stablecoin dominance.",
    quality: "Supply-weighted Safety Score quality sub-score (0-100) across rated stablecoins on the chain, or null when unrated.",
    pegStability: "Supply-weighted peg proximity sub-score (0-100) over observed supply, or null (NR) when no peg evidence is observed.",
    backingDiversity: "Reserve backing diversity sub-score (0-100) across stablecoins deployed on the chain.",
    chainEnvironment: "Underlying blockchain infrastructure resilience sub-score (0-100) derived from L2BEAT or Pharos chain tier.",
    pegStabilityCoverage: "Peg-observation coverage accounting against the chain's full positive stablecoin supply.",
    status: "Peg-stability observation coverage status (`complete`, `partial`, or `unavailable`).",
    observedSupplyUsd: "Positive chain stablecoin supply in USD with both a usable market price and an admitted peg reference.",
    eligibleSupplyUsd: "Full positive chain stablecoin supply in USD forming the peg-stability coverage denominator.",
    coverage: "Fraction (0-1) of eligible chain stablecoin supply covered by observed peg-stability evidence.",
    noUsablePriceSupplyUsd: "Chain stablecoin supply in USD excluded from peg stability because no usable current market price was observed.",
    noPegReferenceSupplyUsd: "Chain stablecoin supply in USD excluded from peg stability because no authoritative peg reference was available.",
    neutralImputedSupplyUsd: "Chain supply in USD imputed at neutral-50 in retained pre-v1.6 payloads; zero for v1.6+ producers.",
    observedScore: "Supply-weighted peg proximity score (0-100) computed over observed supply only, or null when unobserved.",
    unavailableSupplyObservationCount: "Count of assets listing this chain whose current chain supply was unobserved and excluded from `totalUsd`.",
    chainEnvironmentEvidence: "Provenance evidence backing `healthFactors.chainEnvironment` from either L2BEAT or Pharos chain tiers.",
    source: "Chain-environment evidence provider discriminator (`l2beat` or `pharos-chain-tier`).",
    score: "Chain-environment resilience score (0-100) derived from the named evidence source.",
    projectId: "Unique L2BEAT project identifier for this rollup or Layer-2 network.",
    slug: "URL slug of the project in the L2BEAT directory.",
    stage: "L2BEAT decentralization maturity stage (`Stage 0`, `Stage 1`, `Stage 2`, `Not applicable`, or `Under review`).",
    isUnderReview: "True when L2BEAT currently flags the rollup's risk profile or stage as under review.",
    stageScore: "Numeric score component (0-100) mapped from the L2BEAT decentralization stage.",
    riskScore: "Numeric score component (0-100) aggregated from the five L2BEAT risk-rosette dimensions.",
    risks: "Five-axis L2BEAT risk-rosette assessment for this Layer-2 network.",
    sequencerFailure: "L2BEAT sequencer-failure risk assessment value and sentiment.",
    stateValidation: "L2BEAT state-validation (fraud or validity proof) risk assessment value and sentiment.",
    dataAvailability: "L2BEAT data-availability risk assessment value and sentiment.",
    exitWindow: "L2BEAT user exit-window upgrade-delay risk assessment value and sentiment.",
    proposerFailure: "L2BEAT proposer-failure liveness risk assessment value and sentiment.",
    snapshot: "Provenance metadata identifying the L2BEAT data snapshot used for this evaluation.",
    resilienceTier: "Pharos infrastructure resilience tier (`1`, `2`, or `3`) for chains scored without L2BEAT coverage.",
  },

  // YieldSourceRiskSchema (sourceRisk on YieldRanking, AltYieldSource, YieldHistoryPoint)
  Shared_accessRestricted_dependencyConcentration_deploymentPlace_h62a2fa8f52e5: {
    sourceRiskScore: "Composite yield-source structural risk score (0-100), or null when unassessed.",
    sourceRiskPenalty: "Risk penalty multiplier (>= 1.0) applied to PYS for venue, depth, or reward risk, or null when unassessed.",
    sourceDepthRatio: "Ratio of yield venue TVL to the stablecoin's total circulating supply (>= 0), or null when unavailable.",
    rewardShare: "Fraction (>= 0) of total APY coming from token incentive rewards rather than organic base yield, or null when unavailable.",
    sourceAgeSeconds: "Observed age of the yield source's tracked history in seconds (>= 0), or null when unavailable.",
    observationCount30d: "Count of retained yield observations for this source over the trailing 30 days, or null when unavailable.",
    sourceSwitchCount30d: "Count of best-source switches for this asset over the trailing 30 days, or null when unavailable.",
    deploymentPlace: "Yield deployment category (`native-wrapper`, `issuer-savings`, `lending-market`, `strategy-vault`, `structured-tranche`, `lp-or-dex`, `rwa-fund`, `reward-program`, `rate-derived`, or `price-derived`), or null.",
    venueProtocol: "Canonical slug or name of the underlying DeFi protocol hosting the yield venue, or null when native or unknown.",
    venueChain: "Canonical Pharos chain ID where the yield venue operates, or null when chain-agnostic or unknown.",
    venueRiskTier: "Reviewed venue smart-contract and operational risk tier (`low`, `medium`, `high`, or `unknown`), or null.",
    venueRiskScores: "Five-dimension venue risk rubric scores (1-5 scale per dimension), or null when unreviewed.",
    venueRiskWeighted: "Weighted composite venue risk score (1-5 scale), or null when unreviewed.",
    venueRiskConfidence: "Confidence level of the venue risk review (`verified`, `partial`, or `low`), or null when unreviewed.",
    dependencyConcentration: "Reviewed ecosystem dependency concentration warning (`ecosystem`, `severity`, `note`, `reviewedAt`), or null when absent.",
    trancheSide: "Structured-credit tranche seniority (`senior` or `junior`), or null for non-tranche yield sources.",
    trancheSafetyScore: "Effective Safety Score (0-100) adjusted for structured-tranche seniority and subordination, or null when inapplicable.",
    trancheSafetyPenalty: "Safety Score point deduction (0-100) applied for tranche subordination or market stress, or null when inapplicable.",
    underlyingSafetyScore: "Paired Safety Score (0-100) of the underlying deposit asset for a structured tranche, or null when inapplicable.",
    marketCoverageRatio: "Structured-tranche market junior-buffer coverage ratio (>= 0), or null when inapplicable or unavailable.",
    marketMinCoverageRatio: "Protocol-configured minimum healthy coverage ratio (>= 0) for the tranche market, or null when inapplicable.",
    marketUtilizationRatio: "Current borrowing or capital utilization ratio (>= 0) of the tranche market, or null when unavailable.",
    marketUtilizationLimitRatio: "Protocol-configured maximum utilization threshold (>= 0) for the tranche market, or null when inapplicable.",
    marketDrawdownRatio: "Current loss drawdown ratio (>= 0) on the tranche market, or null when inapplicable or unavailable.",
    marketTotalDrawdowns: "Cumulative count of historical drawdown events recorded on the tranche market, or null when inapplicable.",
    marketStatus: "Live health state of the structured-tranche market (`normal`, `protected`, `unhealthy`, or `critical`), or null.",
    marketTvlUsd: "Total value locked in USD across the entire structured-tranche market, or null when inapplicable or unavailable.",
    trancheTvlUsd: "Total value locked in USD within this specific senior or junior tranche, or null when inapplicable or unavailable.",
    trancheShareTokenAddress: "On-chain contract address of the tranche receipt/share token, or null when inapplicable or unavailable.",
    trancheDepositTokenAddress: "On-chain contract address of the underlying deposit token accepted by the tranche, or null when inapplicable.",
    withdrawalDelaySeconds: "Contractual or queue withdrawal lockup delay in seconds (>= 0), or null when instant or unknown.",
    kycRequired: "True when depositing into or withdrawing from the yield venue requires KYC verification, or null when unknown.",
    accessRestricted: "True when venue participation is gated by whitelisting or geographic/accredited-investor restrictions, or null when unknown.",
    investabilityFlags: "List of investability caveat tags (e.g. lockups, KYC, whitelist, or capacity limits) for this yield venue.",
    opportunityRisk: "Structured opportunity-level risk assessment separating underlying coin safety from external venue risk, or null.",
    opportunityClass: "External yield opportunity class (`lending`, `fixed-yield`, or `structured-tranche`).",
    opportunitySafetyScore: "Combined opportunity Safety Score (0-100) incorporating underlying coin and venue risk, or null when evidence is missing.",
    opportunitySafetyPenalty: "Safety Score point deduction (0-100) attributable to opportunity venue or structure risk, or null when uncomputed.",
    venueReviewed: "True when the external yield venue has a completed Pharos venue risk review.",
    missingCriticalEvidence: "Critical evidence items missing for opportunity scoring (`venue-review`, `market-size`, or `market-status`).",
  },

  // ExitExecutionPublicCertificateSchema (V9 public executionCertificate)
  Shared_capacityBasis_gates_holder_h4ea7ec8cd541: {
    modelId: "Reviewed Pharos exact-execution model identifier governing this exit-route certificate.",
    observationGenerationId: "Unique generation identifier of the runtime observation cycle that produced this execution certificate.",
    sourceMaxAgeSec: "Maximum permitted age in seconds for the underlying on-chain block or venue state under policy.",
    priceMaxAgeSec: "Maximum permitted age in seconds for pinned input and output asset valuations under policy.",
    holder: "Holder eligibility tier tested by the execution model (`any-holder`, `verified-customer`, or `whitelisted-primary`).",
    capacityBasis: "Proof method behind certified executable capacity (`transaction-simulation`, `exhaustive-book-walk`, `observed-prefix-book-walk`, `funded-claim`, or `documented-only`).",
    source: "Pinned blockchain block or venue orderbook snapshot state with completeness and truncation flags.",
    settlement: "Certified settlement endpoint and maximum completion SLA bound for executed exits.",
    endpoint: "Canonical settlement rail or output delivery endpoint identifier for this execution certificate.",
    maximumCompletionSec: "Proven upper bound in seconds to complete settlement for executed exits, or null when unproven.",
    scope: "Settlement bound applicability scope (`executed-input-only` when proven strictly for executed notional).",
    gates: "Evaluated operational pre-condition gates (pause state, whitelist, oracle health, or liquidity guards) at observation time.",
    gateId: "Stable identifier of the individual pre-condition gate evaluated for this execution model.",
    verdict: "Gate evaluation outcome (`passed`, `closed`, `unsupported`, or `unavailable`).",
    reason: "Machine-readable explanation for a non-passing gate verdict, or null when the gate passed.",
    points: "Exact-notional execution request proofs evaluated across the standardized exit-size grid.",
    requestedRawInput: "Unsigned integer string of raw base-unit input tokens requested at this execution grid point.",
    executedRawInput: "Unsigned integer string of raw base-unit input tokens actually executed within the cost bound.",
    executionCostBps: "Realized fee and slippage cost in basis points before output-asset valuation.",
    allInCostBps: "Total realized input-value loss in basis points combining execution cost and output-asset valuation.",
    certification: "Proof strength of this request point (`exact-complete`, `exact-lower-bound`, or `diagnostic`).",
    fees: "Explicit protocol or contract fees deducted during execution at this request point.",
    canonicalAttempt: "Diagnostic receipt from the original canonical execution attempt; never a capacity estimate.",
    outcome: "Canonical execution attempt outcome (`completed`, `accepted-but-unfunded`, `reverted`, or `inconsistent-receipt`).",
    block: "Pinned EVM block header (`number`, `hash`, `timestamp`) at which the canonical attempt was simulated.",
    shareBalanceBefore: "Unsigned integer string of caller share token balance in base units immediately before the attempt.",
    shareBalanceAfter: "Unsigned integer string of caller share token balance in base units immediately after the attempt.",
    totalSupplyBefore: "Unsigned integer string of vault or token total supply in base units before the attempt.",
    totalSupplyAfter: "Unsigned integer string of vault or token total supply in base units after the attempt.",
    returnedRawOutput: "Unsigned integer string of output token units returned by the contract call, or null if reverted.",
    receivedRawOutput: "Unsigned integer string of output token units actually credited to the recipient, or null if reverted.",
    outputs: "Pin-valued output asset legs delivered by executing this request point.",
    assetKey: "Canonical Pharos asset key identifying the delivered output asset.",
    rawUnits: "Unsigned integer string of raw base-unit output tokens delivered on this leg.",
    decimals: "Token decimal precision (0-36) converting `rawUnits` to whole asset units.",
    unitValueUsd: "Observed pinned USD value per whole unit of this output asset.",
    expectedUnitValueUsd: "Expected USD value per whole unit under the output asset's own peg or NAV reference.",
  },

  // ExitRouteObservationSchema (exitRouteObservations[])
  Shared_adapterProfileId_allInCostBps_ammExecutionEvidence_h81265e3b7f95: {
    routeId: "Stable unique identifier for this DEX pool or redemption exit route.",
    routeFamily: "V9 exit route family (`dex-amm`, `dex-orderbook`, `issuer-redemption`, `protocol-redemption`, or `eventual-redemption`).",
    scope: "Discriminated route scope identifying the chain contract, venue, issuer, or protocol behind this route.",
    settlementHorizonSec: "Effective settlement horizon in seconds required to realize exit proceeds on this route.",
    settlementBoundUnproven: "Present as true when the route is open but its settlement completion time bound is unproven (bounded evidence gap).",
    completionRatio: "Fraction (0-1) of `requestedNotionalUsd` executable within `maxCostBps` (`executableUsd / requestedNotionalUsd`).",
    output: "Delivered exit output asset specification, currency/commodity identity, and optional basket weights.",
    evidenceKind: "Evidence classification supporting the capacity estimate (e.g. `measured-executable-depth`, `reserve-based-amm-simulation`, `live-reserve-state`, `documented-terms`).",
    reserveModelId: "Identifier of the reserve simulator capability used for historical comparisons, when applicable.",
    adapterProfileId: "Reviewed runtime measured-execution adapter profile ID for DEX measured-executable-depth observations.",
    feeEvidence: "Reviewed fee disclosure qualifier when no exact same-notional cost bound exists (`undisclosed-reviewed` or `disclosed-unquantified`).",
    executionCostBps: "Fee and slippage execution cost in basis points before valuing the received output asset.",
    outputUnitValueUsd: "Pinned observed USD unit value of the received output asset at observation time.",
    outputExpectedUnitValueUsd: "Expected USD unit value under the output asset's own peg or NAV reference.",
    outputUnitValueSourceId: "Producer pricing source identifier backing `outputUnitValueUsd`.",
    outputUnitValueObservedAt: "Source observation timestamp in Unix seconds (UTC) of `outputUnitValueUsd`.",
    ammExecutionEvidence: "Pinned on-chain AMM block and token reference valuation evidence retained for exact Safety capture.",
    allInCostBps: "Total input-value loss in basis points combining execution cost and output-asset valuation.",
    modelConfidence: "Confidence tier in the route execution model (`high`, `medium`, or `low`), distinct from observation freshness.",
    confidence: "Overall observation confidence tier (`high`, `medium`, `low`, or `unknown`).",
    capacityEvidenceTier: "Capacity proof tier (`live-direct`, `live-queue-proxy`, `documented`, `heuristic`, or `unknown`).",
    scoreEligible: "True when this route observation meets all freshness, proof, and cost gates for Safety Score Exit scoring.",
    freshnessSeconds: "Elapsed age in seconds of the route observation relative to `freshnessBasisAt` or capture clock.",
    freshnessBasisAt: "Unix-second (UTC) timestamp of the oldest contributing market mark or reserve block behind `freshnessSeconds`.",
    commonModeKeys: "Failure-domain keys identifying shared infrastructure or issuer dependencies across exit routes (max 16).",
    capacityValueBasis: "Valuation basis of observed redemption inventory (`gross-input` or `valued-output`).",
    sharedResourceKey: "Canonical key naming a single physical inventory shared across routes so capacity is never double-counted.",
    capacityCurve: "Executable depth points across the standardized notional and cost-bound evaluation grid.",
    observationHistory: "Multi-cycle producer observation history and pointwise-minimum conservative capacity curve for measured DEX routes.",
    physicalToUsd: "Modelled physical-commodity-to-USD conversion trace for gold or silver redemption routes.",
    executionModelId: "Reviewed exact-execution model identifier when capacity is backed by an execution certificate.",
    executionCertificate: "Full cryptographically reviewed exact-execution certificate substantiating this route observation.",
  },

  // ComplianceApiRowSchema (ComplianceCoinResponse.coin & ComplianceListResponse.coins[])
  Shared_backing_genius_geniusUnavailableReason_hab59333d8d01: {
    id: "Canonical Pharos stablecoin ID (lowercase kebab-case, e.g. `usdc-circle`).",
    symbol: "Canonical stablecoin ticker symbol (e.g. `USDC`, `EURC`).",
    name: "Human-readable display name of the stablecoin.",
    status: "Pharos registry lifecycle status of the stablecoin (e.g. `active`, `pre-launch`, `frozen`, `retired`).",
    mica: "Reviewed EU Markets in Crypto-Assets (MiCA) compliance profile, or null when unreviewed.",
    tokenType: "EU MiCA token classification (`EMT` or `ART`), or null when out-of-scope or unreviewed.",
    significant: "True when EBA has designated the token as significant under MiCA, false when not significant, or null when unknown.",
    references: "Primary regulatory, statutory, and issuer disclosure source references substantiating this compliance profile.",
    label: "Human-readable title or citation label for the compliance source link.",
    url: "HTTPS URL to the primary regulatory filing, register entry, or issuer disclosure.",
    quoted: "True when `label` is a verbatim external document or headline title exempt from Pharos copy-editing rules.",
    micaUnavailableReason: "Machine-readable reason `mica` is null (`not-reviewed`), or null when a MiCA profile is present.",
    genius: "Reviewed U.S. GENIUS Act compliance and issuer-pathway profile, or null when unreviewed.",
    applicability: "Assessed U.S. GENIUS Act statutory scope (`apparent-payment-stablecoin`, `excluded-deposit`, `excluded-security`, `excluded-national-currency`, `non-payment-token`, or `unclear`).",
    authorizationStatus: "Observed U.S. GENIUS Act authorization status (`ppsi-approved`, `state-qualified`, `official-application-pending`, `issuer-announced-intent`, `no-public-authorization-found`, `not-applicable`, or `unknown`).",
    issuerPathway: "Assessed U.S. GENIUS Act issuer licensing pathway (`idi-subsidiary`, `federal-qualified-nonbank`, `state-qualified`, `foreign-registered`, `unknown`, or `not-applicable`).",
    notes: "Concise analyst compliance notes explaining nuances of the GENIUS Act assessment, or null when none.",
    sourceKind: "Source authority class (`federal-register`, `federal-regulator`, `state-regulator`, `foreign-regulator`, `statute`, `regulator-directory`, `issuer-filing`, `issuer-disclosure`, `auditor-report`, or `news`).",
    sourceDate: "ISO date (`YYYY-MM-DD`) when the cited GENIUS Act source document was published.",
    accessedAt: "ISO date (`YYYY-MM-DD`) when the reviewer accessed the cited GENIUS Act source URL.",
    geniusUnavailableReason: "Machine-readable reason `genius` is null (`not-reviewed`), or null when a GENIUS Act profile is present.",
  },

  // ExitExecutionCertificateSchema (executionCertificate inside ExitRouteObservationSchema)
  Shared_capacityBasis_failureDomainKeys_feeReferences_h21d5819cecd8: {
    modelId: "Reviewed Pharos exact-execution model identifier governing this certificate.",
    reviewDigest: "Lowercase SHA-256 hex digest pinning the reviewed execution-model specification and bytecode identities.",
    identity: "Reviewed execution target identity naming asset, chain deployment, endpoint, output keys, and implementation.",
    inputGenerationId: "Upstream input generation identifier consumed when constructing this execution certificate.",
    observationGenerationId: "Unique generation identifier of the runtime observation cycle that produced this certificate.",
    sourceMaxAgeSec: "Maximum permitted age in seconds of the pinned on-chain block or venue snapshot under policy.",
    priceMaxAgeSec: "Maximum permitted age in seconds of pinned input and output valuations under policy.",
    source: "Pinned blockchain block or venue orderbook snapshot state with completeness and truncation flags.",
    holder: "Holder eligibility tier verified by the execution model (`any-holder`, `verified-customer`, or `whitelisted-primary`).",
    prerequisites: "Reviewed operational prerequisites (e.g. KYC onboarding or whitelisting) required to use this execution path.",
    gates: "Evaluated operational pre-condition gates (pause status, caps, oracles, or allowances) at observation time.",
    inputReference: "Pinned valuation and decimal metadata for the input asset leg of this execution certificate.",
    feeReferences: "Pinned valuation and decimal metadata for fee assets deducted during execution.",
    points: "Exact-notional execution request proofs evaluated across the standardized exit-size grid.",
    capacityBasis: "Proof method behind certified executable capacity (`transaction-simulation`, `exhaustive-book-walk`, `observed-prefix-book-walk`, `funded-claim`, or `documented-only`).",
    settlement: "Certified settlement endpoint, maximum completion SLA bound in seconds, and evidence identifier.",
    resourceKeys: "Canonical resource keys identifying physical liquidity pools or redemption inventories consumed by this route.",
    failureDomainKeys: "Canonical failure-domain keys identifying shared infrastructure or issuer dependencies for this route.",
  },

  // LenderDeploymentObservationSchema (Morpho / MetaMorpho / VaultV2 lender-book deployment proof)
  Shared_chain_codeHashes_idleAssetsRaw_hc7e18c60ac85: {
    chain: "Canonical Pharos chain ID where the lender vault contract is deployed.",
    vault: "Canonical lowercased 40-hex EVM address of the observed lender vault contract.",
    kind: "Observed vault architecture class (`vault-v2`, `metamorpho-v1`, or `metamorpho-v1.1`).",
    pin: "Finalized on-chain block pin (`chain`, `number`, `hash`, `timestampSec`, `finality`) at which vault state was read.",
    loanToken: "Canonical lowercased EVM address of the vault's underlying ERC-20 loan asset.",
    loanDecimals: "Token decimal precision (0-36) of the vault's loan asset.",
    totalAssetsRaw: "Unsigned uint256 decimal string of vault `totalAssets()` in loan-token base units.",
    totalSupplyRaw: "Unsigned uint256 decimal string of vault `totalSupply()` in share-token base units.",
    idleAssetsRaw: "Unsigned uint256 decimal string of idle unallocated loan tokens held directly by the vault.",
    realAssetsRaw: "Unsigned uint256 decimal string of VaultV2 total real assets including undistributed buffer; VaultV2 only.",
    undistributedAssetsRaw: "Unsigned uint256 decimal string of VaultV2 undistributed interest buffer (`realAssetsRaw - totalAssetsRaw`); VaultV2 only.",
    reconciledAssetsRaw: "Unsigned uint256 decimal string summing `idleAssetsRaw` and every market's `includedAssetsRaw`.",
    reconciliationResidualRaw: "Signed integer decimal string of book reconciliation residual (`reconciled - bookTotal`); must be `0` when admitted.",
    codeHashes: "Map of observed contract identifiers to 32-byte hex EVM bytecode hashes verified at the pinned block.",
    selectorsRead: "Sorted unique list of EVM function selectors called while capturing this vault deployment.",
    markets: "Sorted list of Morpho Blue market positions owned by this vault deployment (max 128).",
  },

  // ChainDetailSchema (ChainsResponse.chainDetail)
  Shared_chainId_coins_totalUsd_h399d661b4b0f: {
    totalUsd: "Aggregate observed stablecoin circulating supply in USD on this chain, matching the corresponding `chains[]` row.",
    coins: "Full per-stablecoin supply breakdown rows for this chain.",
    id: "Canonical Pharos stablecoin ID for this coin on the chain.",
    name: "Human-readable display name of the stablecoin.",
    symbol: "Canonical ticker symbol of the stablecoin.",
    price: "Current observed market price in USD for this stablecoin, or null when unavailable.",
    supplyUsd: "Observed circulating supply in USD of this stablecoin on the chain.",
    chainShare: "Fraction (0-1) of this chain's total stablecoin supply represented by this coin.",
    change24h: "24-hour signed change in this coin's chain supply in USD, or null when baseline history is unavailable.",
    change24hPct: "24-hour fractional change in this coin's chain supply as a signed ratio, or null when baseline is unavailable.",
    change7d: "7-day signed change in this coin's chain supply in USD, or null when baseline history is unavailable.",
    change7dPct: "7-day fractional change in this coin's chain supply as a signed ratio, or null when baseline is unavailable.",
    change30d: "30-day signed change in this coin's chain supply in USD, or null when baseline history is unavailable.",
    change30dPct: "30-day fractional change in this coin's chain supply as a signed ratio, or null when baseline is unavailable.",
  },

  // SafetyScoreV9RoleDependencySchema[] (dependencies.roles)
  Shared_array_h56e664210812: {
    edgeKey: "Stable unique identifier of this directed economic-role dependency edge.",
    riskEventKey: "Canonical risk-event key grouping correlated propagation events on this role dependency.",
    upstreamAssetId: "Canonical Pharos stablecoin ID of the upstream asset supplying this economic role.",
    role: "Economic dependency role played by the upstream asset (e.g. redemption rail, oracle, wrapper, or collateral).",
    weight: "Normalized exposure weight (0-1) of this role dependency on the downstream asset.",
    targetPillar: "Downstream Safety Score pillar constrained by this role (`exit` or `control`), or null when not pillar-scoped.",
    inheritedDimensions: "Upstream scoring dimensions (`final`, `backing`, `exit`, `access`, `control`, `oracle-nav`) inherited across this edge.",
    unavailableDimensions: "Requested upstream dimensions unavailable at evaluation time due to pipeline or evidence gaps.",
    score: "Resolved upstream dimension score (0-100) carried across this role edge, or null when unavailable.",
    boundedUnknown: "True when unresolved upstream risk is priced as bounded uncertainty rather than measured adverse risk.",
    cycleBlocked: "True when dependency propagation along this edge was halted to break a cyclic dependency graph.",
    evidenceRefIds: "Sorted unique identifiers of primary evidence records substantiating this role dependency.",
    failureDomains: "Sorted unique shared failure-domain references (`kind` and `key`) inherited along this role edge.",
  },

  // YieldHistoryPointSchema (YieldHistoryResponse.current & history[])
  Shared_apy_apyBase_apyReward_h4397bab44ba0: {
    date: "Observation date as a Unix-second (UTC) timestamp or ISO date string (`YYYY-MM-DD`).",
    apy: "Total observed annualized percentage yield in percentage points (e.g. `5.25` for 5.25%).",
    exchangeRate: "Observed share-to-underlying exchange rate for NAV-accruing vaults, or null when inapplicable or unavailable.",
    warningSignalsStatus: "Present as `unreadable` when stored historical warning signals failed decoding and could not be verified.",
    isBest: "True when this source was the selected primary/best yield source for the asset at this point in time.",
    sourceSwitch: "True when the asset switched its selected best yield source on this observation.",
    sourceRisk: "Yield-source structural, venue, tranche, and opportunity risk snapshot at this point in time, or null.",
    pysAtPublish: "Pharos Yield Score (PYS) recorded when this historical snapshot was published, or null if NR.",
    safetyAtPublish: "Paired Safety Score (0-100) recorded when this historical snapshot was published, or null if unrated.",
    varianceAtPublish: "Trailing 30-day APY variance recorded at publish time, or null when unavailable.",
    pysInputsAtPublish: "Frozen input tuple (`schemaVersion`, `apy30d`, `safetyScore`, `varianceScore`, `benchmarkRate`, etc.) enabling exact PYS replay, or null.",
    pysReproducibility: "Replay verification verdict against stored inputs (`exact`, `not-scored`, `legacy-partial`, or `invalid`).",
  },

  // V9PublicationHoldReasonSchema (publicationHealth.reasons[])
  Shared_Union_h6cad44ba74e3: {
    code: "Machine-readable Safety Score V9 publication hold reason code (stale/unavailable upstream lane, `coverage-floor-failed`, `producer-failed-pipeline-gap`, or `assessment-failed`).",
    floorIds: "Non-empty list (max 8) of coverage-floor gate identifiers that failed and triggered the publication hold.",
    assetId: "Canonical Pharos stablecoin ID whose producer failure caused a pipeline-gap hold.",
    source: "Origin of the pipeline-gap failure (`parent-score`, `reason`, or `wrapper-local`).",
    reasonCode: "Canonical V9 reason code identifying the specific missing or failed producer input.",
    path: "Fact or attribution path (max 240 chars) pinpointing where the producer failure occurred.",
    effect: "Hold effect classification (`pipeline-gap`) distinguishing technical failures from Not Rated decisions.",
    detail: "Diagnostic failure message (max 240 chars) recorded when an `assessment-failed` hold triggered.",
  },

  // DdrForecastReadinessSchema (DdrV2ResponseRow.prediction.readiness)
  Shared_Union_h0a57e7af65df: {
    version: "Identifier of the DDR forecast-readiness rubric version that produced this assessment.",
    score: "Composite forecast-readiness score (0-1) weighted across all readiness components.",
    threshold: "Minimum readiness score threshold (0-1) required to authorize an early forecast lock.",
    strictEarlyLockReady: "True when readiness score and all hard component gates pass for strict early prediction lock.",
    reasons: "Human-readable diagnostic reasons summarizing why early lock is ready or deferred.",
    components: "Weighted component breakdown driving the composite DDR forecast-readiness score.",
    key: "Stable readiness component identifier (`input_coverage`, `resolution_signal`, `duration_support`, or `observation_maturity`).",
    label: "Human-readable display label for this forecast-readiness component.",
    weight: "Positive relative weight assigned to this component in the composite readiness score.",
    reason: "Human-readable explanation of this component's current readiness score.",
  },

  // ExitExecutionCanonicalAttemptSchema (canonicalAttempt in ExitExecutionRequestPointSchema)
  Shared_block_outcome_reason_hbe50ccfacb27: {
    outcome: "Canonical execution attempt outcome (`completed`, `accepted-but-unfunded`, `reverted`, or `inconsistent-receipt`).",
    block: "Pinned EVM block header (`number`, `hash`, `timestamp`) at which the canonical attempt was simulated.",
    requestedRawInput: "Unsigned integer string of raw base-unit input tokens requested in the canonical attempt.",
    shareBalanceBefore: "Unsigned integer string of caller share token balance in base units immediately before the attempt.",
    shareBalanceAfter: "Unsigned integer string of caller share token balance in base units immediately after the attempt.",
    totalSupplyBefore: "Unsigned integer string of vault or token total supply in base units before the attempt.",
    totalSupplyAfter: "Unsigned integer string of vault or token total supply in base units after the attempt.",
    returnedRawOutput: "Unsigned integer string of raw output token units returned by the contract call, or null if reverted.",
    receivedRawOutput: "Unsigned integer string of raw output token units credited to the recipient, or null if reverted.",
    revertData: "Hex-encoded EVM revert payload (`0x...`) captured when the attempt reverted, or null when not reverted.",
    reason: "Machine-readable failure or anomaly reason for the canonical attempt, or null on clean completion.",
  },

  // fluidDexPoolProvenance.uncappedZeroQuotes items
  Shared_amountInRaw_directZeroProof_h9c60a5c92904: {
    amountInRaw: "Exact input amount of the zero-output quote in raw token units.",
    directZeroProof: "Same-block direct pool `swapIn` call whose revert proves zero capacity.",
  },

  // ApiMetaEnvelopeSchema (_meta union across API responses)
  Shared_Union_h8244a5ae3351: {
    status: "Response freshness verdict (`fresh`, `degraded`, `stale`, or `unknown`) evaluated against producer age budgets.",
    warning: "Human-readable freshness or degradation warning message, or null when no warning applies.",
    dependencies: "Map of named upstream dependency keys to their independent freshness, generation, and status metadata, or null.",
    reason: "Machine-readable non-ok reason explaining why the response freshness status is `stale` or `unknown`.",
  },

  // ExitRouteObservationCoverageSchema (exitRouteObservationCoverage on DexLiquidityData & History)
  Shared_capabilityMatrixVersion_evidenceCounts_observationCount_h3b2440cb449c: {
    status: "Exit-route observation population state (`populated`, `unsupported`, or `unknown`).",
    capabilityMatrixVersion: "Version string of the DEX exit-route capability matrix used to classify retained pools.",
    retainedPoolCount: "Total count of retained DEX pools evaluated in the exit-route completeness denominator.",
    observationCount: "Count of retained pools that emitted an exit-route observation.",
    scoreEligibleObservationCount: "Count of emitted exit-route observations passing all score-eligibility gates.",
    scoreEligiblePoolCount: "Count of distinct retained pools backed by at least one score-eligible exit-route observation.",
    scoreEligibleCapabilityPoolCount: "Count of retained pools whose reviewed capability class can emit a score-eligible observation.",
    unsupportedPoolCount: "Count of retained pools intentionally excluded by fail-closed capability or transport gates.",
    evidenceCounts: "Map of exit-route evidence-kind keys to counts of observations produced under each evidence class.",
    unsupportedReasons: "Map of machine-readable capability-gate rejection reason codes to rejected pool counts.",
  },

  // ExitExecutionRequestPointSchema (points[] in ExitExecutionCertificateSchema)
  Shared_allInCostBps_canonicalAttempt_certification_h766f133b507b: {
    requestedRawInput: "Unsigned integer string of raw base-unit input tokens requested at this notional grid point.",
    executedRawInput: "Unsigned integer string of raw base-unit input tokens actually executed within `maxCostBps`.",
    executionCostBps: "Realized execution fee and slippage cost in basis points before output-asset valuation.",
    allInCostBps: "Total realized input-value loss in basis points combining execution cost and output-asset valuation.",
    fees: "Explicit protocol or contract fees deducted during execution at this request point (max 16).",
    outputs: "Pin-valued output asset legs delivered by executing this request point (max 32).",
    certification: "Proof certification level for this point (`exact-complete`, `exact-lower-bound`, or `diagnostic`).",
    reason: "Machine-readable reason for a diagnostic or partial execution result, or null on clean certified fills.",
    canonicalAttempt: "Diagnostic receipt from the original canonical execution attempt; never used as a capacity estimate.",
  },

  // ExitRouteObservationHistorySchema (observationHistory on ExitRouteObservationSchema)
  Shared_completeProducerCycleCount_consecutiveSuccessCount_conservativeCapacityCurve_h795e893adc0a: {
    completeProducerCycleCount: "Total number of completed producer cycles inside the rolling observation history window.",
    successfulObservationCount: "Count of cycles within the window that produced a valid, admitted route observation.",
    consecutiveSuccessCount: "Trailing streak of consecutive successful observations ending at `observationWindowEndedAt`.",
    observationWindowStartedAt: "Inclusive start timestamp in Unix seconds (UTC) of the rolling observation history window.",
    observationWindowEndedAt: "Inclusive end timestamp in Unix seconds (UTC) of the rolling observation history window.",
    latestOperationalFailureAt: "Unix-second (UTC) timestamp of the most recent failed producer cycle in the window, or null if none.",
    conservativeStatistic: "Aggregation statistic applied across history cycles (`pointwise-minimum`).",
    conservativeCapacityCurve: "Pointwise-minimum capacity curve across the observation history window used for conservative scoring.",
  },

  // SafetyScoreV9ScoreTraceCommonSchema.stages
  Shared_aggregatedQualityScore_baseAssetScore_deploymentAdjustedScore_hb7d15165ddb7: {
    weightedPillarMean: "Weighted arithmetic mean (0-100) of included quality pillars before headroom aggregation, or null when unrated.",
    aggregatedQualityScore: "Smooth-bounded-headroom aggregated quality score (0-100) before peg multiplier, or null when unrated.",
    pegMultiplier: "Historical peg-stability multiplier (0-1) scaling aggregated quality into `baseAssetScore`, or null when unrated.",
    baseAssetScore: "Score (0-100) after applying `pegMultiplier` to `aggregatedQualityScore` and before deployment risk adjustments, or null.",
    deploymentAdjustedScore: "Score (0-100) after subtracting deployment-risk adjustments from `baseAssetScore`, or null when unrated.",
    deploymentAdjustmentPoints: "Total deployment-risk point deduction (0-100) equal to `baseAssetScore - deploymentAdjustedScore`, or null.",
    preCapScore: "Score (0-100) after any asset-premium score adjustments and immediately before caps apply, or null when unrated.",
    publishedScore: "Final published Safety Score (0-100) after applying all binding caps and rounding, or null when NR or pipeline-gap.",
  },

  // V9OpenEvidenceByCardSchema[] (openEvidence.byCard)
  Shared_array_h81d4732c693e: {
    id: "Canonical Pharos stablecoin ID of the published card carrying these open-evidence counts.",
    openBucketQuestionsCarried: "Count of headline `open`-bucket evidence questions carried on this card (excluding issuer and documentation buckets).",
    inheritedOpenBucketQuestionsCarried: "Subset of `openBucketQuestionsCarried` whose root asset is an upstream parent rather than this card.",
    openBucketObligationsCarried: "Count of distinct evidence obligations behind this card's `open`-bucket questions.",
    documentationObligationsCarried: "Count of documentation-classified evidence obligations carried on this card across all buckets.",
    documentationOnlyLimited: "Sorted list of limited pillars whose witnesses are exclusively documentation gaps; omitted when plain limited.",
    issuerNondisclosureReviewedAtSec: "Earliest recorded Unix-second (UTC) issuer-nondisclosure review timestamp behind this card's issuer-bucket questions.",
  },

  // ConsumedReserveInputSchema (RedemptionBackstopsResponse.coins.*.reserveInput)
  Shared_attemptId_configFingerprint_contentSha256_h90a6861e034d: {
    generationId: "Canonical accepted reserve-generation identifier (`reserve:<slotStartedAt>:<queueHash>`).",
    attemptId: "Identifier of the specific reserve-sync attempt that produced this snapshot, or null when unrecorded.",
    freshness: "Independent reserve snapshot freshness view with fetch age, source age, and active staleness reasons.",
    redemptionCapacityEvidence: "Independently admitted on-chain redemption capacity scope; verifies capacity without attesting full reserve composition.",
    sourceTimestamp: "Unix-second (UTC) timestamp of the on-chain block or source state backing `redemptionCapacityEvidence`.",
    outputAssetKeys: "Non-empty list of canonical asset keys deliverable by the on-chain redemption scope.",
    undatedCapacityCapUsd: "Undated observed amount in USD that lowered the configured fallback capacity; expires with the fetch.",
  },

  // ReportCardsV9DetailResponseSchema.scope
  Shared_complete_expectedCount_kind_hafc8ac1dbd9a: {
    kind: "Detail closure scope identifier (`incident-and-dependent-input-closure`).",
    returnedCount: "Number of cards included in `neighborhood` for this detail closure.",
    expectedCount: "Total number of active cards in the full Safety Score V9 publication census.",
    returnedEdgeCount: "Number of dependency graph edges included in this detail projection.",
    totalEdgeCount: "Total number of dependency graph edges in the full V9 publication.",
    totalForeignGapCount: "Total length of the publication-level `foreignCauseGaps` table before detail-projection filtering.",
    complete: "True confirming that every dependency, common-mode member, and foreign gap needed for this coin is present.",
  },

  // SafetyScoreV9BoundedUncertaintyAttributionItemSchema[] (boundedUncertaintyAttribution.items)
  Shared_array_h375fb0b4787b: {
    source: "Origin of the bounded-uncertainty attribution item (`parent-score` or `reason`).",
    code: "Policy-bounded V9 reason code naming the unresolved evidence gap.",
    path: "Canonical fact or parent-prefixed attribution path locating the bounded-uncertainty input.",
    message: "Human-readable explanation of the bounded-uncertainty gap and its scoring effect.",
    responsibility: "Evidence responsibility owner accountable for closing this bounded-uncertainty gap.",
    cause: "Causal evidence class for bounded uncertainty (`C` for issuer-undisclosed or `U` for unresearched).",
  },

  // SafetyScoreV9BackingBreakdownSchema.components[].factors[]
  Shared_array_h1e92e2649bf5: {
    componentKey: "Stable identifier of this sub-factor contributing to a Backing breakdown component.",
    score: "Evaluated sub-factor score (0-100), or null when excluded as an A/B diagnostic.",
    normalizedWeight: "Normalized weight (0-1) of this sub-factor within its parent component; defaults to 0 when omitted.",
    cause: "Causal evidence class (`A`, `B`, `C`, `U`, or `D`) qualifying this sub-factor, or null when fully measured.",
    scoringDisposition: "Disposition governing how this sub-factor enters scoring (`included`, `bounded-uncertainty`, `excluded-pipeline`, `excluded-uncurated`, `measured-adverse`, or `not-applicable`).",
    effectiveScoringWeight: "Effective normalized scoring weight (0-1) after exclusions; defaults to 0 for excluded or not-applicable rows.",
  },

  // ExitExecutionOutputLegSchema (inputReference, feeReferences[], outputs[])
  Shared_assetKey_decimals_deployment_h34ab3d2e03a8: {
    assetKey: "Canonical Pharos asset key identifying the token or commodity on this execution leg.",
    deployment: "Chain-qualified deployment identifier (`<chain>:<address>`) of the token contract on this leg.",
    rawUnits: "Unsigned integer string of raw base-unit token quantities on this execution leg.",
    decimals: "Token decimal precision (0-36) converting `rawUnits` into whole asset units.",
    unitValueUsd: "Observed pinned USD value per whole unit of the asset on this leg.",
    expectedUnitValueUsd: "Expected USD value per whole unit under the asset's own peg or NAV reference.",
  },

  // MintBurnHourlyBucketSchema (MintBurnFlowsResponse.hourly[])
  Shared_burnVolumeUsd_classification_hourTs_he34ab9511ac6: {
    netFlowUsd: "Signed net mint-minus-burn USD flow for this UTC hour, or null when scan coverage or valuation is incomplete.",
    mintVolumeUsd: "Observed gross mint volume subtotal in USD for this UTC hour (exact only with complete scan and valuation proof).",
    burnVolumeUsd: "Observed gross effective burn volume subtotal in USD for this UTC hour (exact only with complete scan and valuation proof).",
    valuation: "USD valuation completeness (`complete`, `partial`, or `unknown`) for events counted in this UTC hour.",
    classification: "Mint/burn flow classification completeness and unresolved event counts for this UTC hour.",
    scanCoverage: "On-chain log scan completeness proof and provenance for this UTC hour.",
  },

  // DigestChangeSummarySchema (DailyDigestResponse.changeSummary & DigestSnapshotInputData.changeSummary)
  Shared_improvedSignals_newSignals_previousDate_hd296052c26d8: {
    previousDate: "UTC ISO date (`YYYY-MM-DD`) of the immediately preceding digest edition compared against, or null when none.",
    newSignals: "Market or coin risk signals appearing for the first time since the previous edition.",
    worsenedSignals: "Ongoing signals whose severity or magnitude deteriorated compared with the previous edition.",
    improvedSignals: "Ongoing signals whose severity or magnitude improved compared with the previous edition.",
    resolvedSignals: "Prior-edition signals that cleared or recovered before this edition.",
    repeatedSignals: "Standing signals continuing from the previous edition without material directional change.",
  },

  // MintBurnHourlyWindowSchema (MintBurnFlowsResponse.window)
  Shared_end_semantics_start_h3b6250b2a355: {
    start: "Inclusive window start timestamp in Unix seconds (UTC) aligned to a closed UTC hour boundary.",
    end: "Exclusive window end timestamp in Unix seconds (UTC) aligned to a closed UTC hour boundary.",
    semantics: "Hourly bucketing convention (`closed-utc-hours`) confirming only finalized UTC hours are included.",
    watermark: "Scan frontier watermark metadata proving how recently tracked chains were scanned.",
    timestamp: "Unix-second (UTC) scan frontier timestamp across tracked contracts, or null when unavailable.",
    unavailableReason: "Machine-readable reason the scan watermark is unusable (`scan-watermark-stale` or `scan-watermark-unavailable`), or null when healthy.",
  },

  // LenderBookPinSchema (pin inside LenderDeploymentObservationSchema)
  Shared_chain_finality_hash_h444c8a7f4116: {
    chain: "Canonical Pharos chain ID of the finalized block pin.",
    number: "Finalized on-chain block height at which the lender vault state was read.",
    hash: "32-byte hex block hash (`0x...`) uniquely pinning the finalized chain state.",
    timestampSec: "Block header timestamp in Unix seconds (UTC) for the finalized pinned block.",
    finality: "Block finality guarantee (`finalized`) required for lender-book evidence admission.",
  },

  // V9SameChainSystemTransportSchema (sameChainSystemTransport on chain-consensus authority)
  Shared_coreTokenId_evmToken_family_h18a4d3ae7387: {
    family: "Same-chain system transport family identifier (`hypercore-evm-spot`).",
    tokenIndex: "Non-negative integer HyperCore spot token index linked to this HyperEVM ERC-20 deployment.",
    coreTokenId: "16-byte lowercase hex HyperCore token identifier (`0x` + 32 hex chars).",
    evmToken: "Chain-qualified HyperEVM ERC-20 deployment identifier (`hyperevm:0x...`) paired with the HyperCore spot token.",
    systemAddress: "Deterministic 20-byte HyperEVM system escrow address (`0x20...`) encoding `tokenIndex`.",
  },

  // SelectedPegReferenceSchema (median branch of StablecoinListResponse.selectedPegReferences)
  Shared_contributors_generation_kind_h9395657a8a9d: {
    kind: "Selected peg-reference source discriminator (`median` when derived from peer stablecoin median quotes).",
    generation: "Generation identifier of the accepted pricing cohort from which this peer-median reference was derived.",
    pegKey: "Normalized peg group key (e.g. `peggedEUR`, `peggedGOLD`) valued by this peer-median reference.",
    usdPerUnit: "Selected peer-median peg reference value in USD per single unit of the target currency or commodity.",
    contributors: "Non-empty list of contributing peer asset quotes and observation provenance behind the median.",
  },

  // SafetyScoreV9EvidenceResponsibilityItemSchema (evidenceResponsibility.summaries[])
  Shared_criticalFactCount_documentationFactCount_factCount_hab5562731cad: {
    responsibility: "Canonical evidence responsibility owner bucket for limiting Safety Score facts.",
    factCount: "Count of distinct evidence obligations (or historical witnesses) attributed to this responsibility owner; defaults to 0.",
    criticalFactCount: "Subset of `factCount` representing critical limiting obligations under this owner; defaults to 0.",
    reasonCodes: "Sorted unique V9 reason codes observed among facts owned by this responsibility bucket.",
    documentationFactCount: "Count of documentation-classified facts within `factCount`; omitted when zero.",
  },

  // V9PartialEvidenceSchema (card.partialEvidence)
  Shared_Union_ha0d62a823a59: {
    reasonCode: "Machine-readable partial-evidence marker (`partial-evidence-pipeline-gap`) for A/B exclusions.",
    excludedPillars: "Sorted list of quality pillars (`backing`, `exit`, `control`) excluded from aggregation due to A/B gaps.",
    excludedComponentKeys: "Sorted unique identifiers of individual pillar components excluded due to A/B pipeline or curation gaps.",
    causes: "Sorted unique causal classes (`A` for pipeline gaps, `B` for uncurated public data) driving partial evidence.",
  },

  // DdrForecastReadinessBackstopSchema (DdrV2ResponseRow.prediction.backstop)
  Shared_Union_h2adc4ca43d99: {
    version: "Identifier of the DDR readiness-backstop policy version governing this fallback lock schedule.",
    delaySec: "Configured maximum deferral delay in seconds after onset before the readiness backstop triggers.",
    backstopAt: "Scheduled Unix-second (UTC) timestamp when the readiness backstop deadline is reached, or null when unset.",
    reached: "True once wall-clock evaluation has reached or passed `backstopAt`.",
  },

  // ChainsFreshnessMetaSchema (ChainsResponse._meta)
  Shared_ageSeconds_assessedAt_degradedBudgetSec_h5e8328c6f0c7: {
    status: "Freshness verdict (`fresh`, `degraded`, or `stale`) for the chains aggregate payload.",
    warning: "Human-readable freshness or partial-coverage warning message attached to the chains response.",
    dependencies: "Upstream dependency freshness metadata consumed while assembling the chains response.",
    reportCards: "Independent freshness, age budget, generation ID, and status metadata for the Safety Score report-cards dependency.",
  },

  // DdrFactorSchema (DdrResolution.factors[])
  Shared_code_kind_label_hd453a185242d: {
    code: "Stable DDR factor code (`K1`-`K6` for kill signals pushing toward terminal failure; `R1`-`R5` for recovery anchors).",
    kind: "Factor directional role (`kill` pushing toward terminal outcome, or `anchor` supporting repeg recovery).",
    severity: "Factor strength classification (`elevated` or `severe` for kill signals; `weak` or `strong` for recovery anchors).",
    label: "Concise human-readable explanation of the observed on-chain or structural evidence triggering this factor.",
  },

  // ResolveCoinIdentitySchema (ResolveResponse coin identity)
  Shared_geckoId_governance_id_h930a723bb682: {
    id: "Canonical Pharos stablecoin ID (lowercase kebab-case, e.g. `usdc-circle`).",
    symbol: "Canonical ticker symbol of the resolved stablecoin.",
    name: "Human-readable display name of the resolved stablecoin.",
    status: "Pharos registry lifecycle status of the resolved stablecoin (e.g. `active`, `pre-launch`, `frozen`, `retired`).",
  },

  // DdrV2NoCallPayloadSchema (DdrOfficialLockOutcome / noCall)
  Shared_eventAgeAtLockSec_lockedAt_missingReasons_h73431e587c5a: {
    lockedAt: "Unix-second (UTC) timestamp when the official DDR `no_call` outcome was permanently locked.",
    eventAgeAtLockSec: "Elapsed duration in seconds from depeg onset to `lockedAt` when the `no_call` lock occurred.",
    missingReasons: "Machine-readable list of missing or degraded inputs that prevented issuing a graded DDR forecast.",
    relatedContext: "Sealed contemporaneous market context (DEWS, liquidity, Safety Score, and supply changes) captured at lock time.",
  },

  // DexAmmExecutionModelSchema.solidlyState.capacityChecks[]
  Shared_executableUsd_rejectedAmountIn_rejectedAmountOut_h57b9cae2d2b3: {
    selectedAmountIn: "Unsigned integer string of raw input token units for the highest passing Solidly swap quote within cost bounds.",
    selectedAmountOut: "Unsigned integer string of raw output token units returned by the passing Solidly swap quote.",
    rejectedAmountIn: "Unsigned integer string of raw input token units for the first tested Solidly swap quote exceeding cost bounds.",
    rejectedAmountOut: "Unsigned integer string of raw output token units returned by the rejected Solidly swap quote.",
  },

  // DigestSafetyContextSchema available branch (safetyContext.oneOf[0])
  Shared_expectedModel_identity_publishedAt_hb93f281fb918: {
    status: "Safety Score context availability status (`available` on this branch when a matching publication was loaded).",
    expectedModel: "Safety Score scoring model version expected by this digest edition (`v8` or `v9`).",
    identity: "Exact Safety Score publication identity matching `expectedModel` used to generate this digest edition.",
    reason: "Always null on the `available` branch; populated with a failure reason only on the `unavailable` branch.",
  },

  // V9LocalAuthorityExposureSchema (card.localAuthorityExposure)
  Shared_coveredShare_moreCount_slices_h7ff71f5c542d: {
    worstQuality: "Lowest authority-quality score (0-100) across observed local deployment slices; display-only diagnostic.",
    coveredShare: "Fraction (0-1) of supply covered by observed local authority slices, or null when supply shares are unavailable.",
    slices: "Up to three worst-scoring local deployment authority slices (`deploymentLabel`, `share`, `quality`).",
    moreCount: "Count of additional local authority slices omitted beyond the top three shown in `slices`.",
  },

  // ReportCardsV9NeighborhoodCardSchema[] (ReportCardsV9DetailResponse.neighborhood)
  Shared_array_hb58d7dee6976: {
    id: "Canonical Pharos stablecoin ID of this card in the detail dependency neighborhood.",
    grade: "Published Safety Score V9 letter grade (e.g. `A`, `B+`, `NR`), or null on pipeline-gap.",
    pillars: "Compact V9 pillar summary (`backing`, `exit`, `control`) for this neighborhood card.",
  },

  // ExitRouteOutputSchema.basketWeights[]
  Shared_array_hd1016d724fed: {
    assetId: "Canonical Pharos stablecoin ID of this output basket constituent, when tracked in Pharos.",
    symbol: "Ticker symbol of this output basket constituent.",
    weight: "Normalized target share (0-1) of this constituent within the redemption output basket.",
  },

  // MintBurnScanWindowSchema (scanCoverage & coverage.windows.*)
  Shared_complete_provenance_unavailableReason_h49deaad288fa: {
    complete: "True when continuous on-chain log scanning is proven across the full window; false withholds exact totals.",
    unavailableReason: "Machine-readable scan failure reason (`scan-coverage-incomplete`) when `complete` is false, or null when complete.",
    provenance: "Scan coverage proof lineage (`durable-v2` for durable frontier proofs, or `legacy-pre-cutover` for historical rows).",
  },

  // ExitExecutionRequestPointSchema.fees[]
  Shared_assetKey_kind_rawUnits_h52e7c21a4831: {
    kind: "Fee category identifier naming the protocol, redemption, or transfer fee deducted during execution.",
    rawUnits: "Unsigned integer string of raw base-unit fee token amounts charged on this fee leg.",
    assetKey: "Canonical Pharos asset key identifying the token in which this fee is denominated.",
  },

  // SafetyScoreV9AggregationTraceSchema.pricedUnknownPillars[]
  Shared_cause_causeGapRefs_pillar_hd50d76234357: {
    pillar: "Quality pillar (`backing`, `exit`, or `control`) priced at a bounded-uncertainty floor rather than excluded.",
    score: "Bounded-uncertainty floor score (0-100) assigned to this unavailable pillar during aggregation.",
    cause: "Causal evidence class authorizing bounded-unknown pricing (`C` for issuer-undisclosed or `U` for unresearched).",
  },

  // ExitRouteCapacityPointSchema (capacityCurve[] & conservativeCapacityCurve[])
  Shared_allInCostBps_completionRatio_executableUsd_h9c3d4f2925bd: {
    completionRatio: "Fraction (0-1) of `requestedNotionalUsd` executable within `maxCostBps` (`executableUsd / requestedNotionalUsd`).",
    allInCostBps: "Explicit all-in redemption or exit cost in basis points evaluated against `maxCostBps`, even on rejected capacity.",
    executionCostBps: "Realized execution cost in basis points of the defining passing quote; absent on legacy or zero-capacity points.",
  },

  // YieldAlternateSourceSummarySchema (bestAlternateByApy & bestRiskAdjustedAlternate)
  Shared_apy30d_apy30dDelta_confidenceTier_h19e0090abf27: {
    apy30dDelta: "Signed spread in percentage points between this alternate source's `apy30d` and the primary selected source.",
    sourceRiskPenalty: "Source risk penalty multiplier (>= 1.0) applied to this alternate yield source, or null when unassessed.",
    riskAdjustedUtility: "Risk-adjusted utility score ranking this alternate source after safety and venue penalties, or null when uncomputed.",
  },

  // DexAmmExecutionModelSchema.solidlyState.quoteChecks[]
  Shared_amountIn_amountOut_tokenInIndex_haf51e5fe6af4: {
    tokenInIndex: "Zero-based index (`0` or `1`) of the input token in the two-token Solidly pool for this verification quote.",
    amountIn: "Unsigned integer string of raw input token base units submitted to the on-chain Solidly `getAmountOut` check.",
    amountOut: "Unsigned integer string of raw output token base units returned by the on-chain Solidly `getAmountOut` check.",
  },

  // SafetyScoreV9CardShape.weakestPillar
  Shared_Union_hfbfc006ba7b6: {
    pillar: "Name of the lowest-scoring included or priced-unknown quality pillar (`backing`, `exit`, or `control`).",
    score: "Numeric score (0-100) of the weakest quality pillar.",
  },

  // V9ControlAuthoritySchema.threshold
  Shared_Union_h5ff6c3a8cca9: {
    required: "Minimum number of cryptographic signer approvals (`M` in `M-of-N`) required to execute the control action.",
    total: "Total number of authorized signers (`N` in `M-of-N`) configured on the multisig or quorum.",
  },

  // SafetyScoreV9DocumentationEvidenceSchema.summaries[]
  Shared_array_h878046b7cd0a: {
    reason: "Canonical V9 documentation-gap reason code classifying these non-critical documentation facts.",
    factCount: "Count of documentation-classified evidence facts grouped under this documentation reason.",
  },

  // MintBurnScopeSchema (MintBurnFlowsResponse.scope & hourlyScope)
  Shared_chainIds_label_h5eff03ed1b0e: {
    chainIds: "Ordered list of canonical Pharos chain IDs included in this mint/burn flow scope.",
    label: "Human-readable display label summarizing the tracked chains covered by this flow scope.",
  },

  // DepegAdmittedCoverageSchema[] (DepegEventSchema.admittedCoverage[])
  Shared_fromSec_toSec_h0c29cca7bbcb: {
    fromSec: "Inclusive start timestamp in Unix seconds (UTC) of an admitted continuous observation interval within the depeg event.",
    toSec: "Exclusive end timestamp in Unix seconds (UTC) of an admitted continuous observation interval within the depeg event.",
  },

  // SafetyScoreV9GradeHoldSchema (card.gradeHold)
  Shared_heldFromGenerationId_rawGrade_h0c4a53be9bb0: {
    rawGrade: "Newly computed Safety Score V9 letter grade (`A+` through `F`) awaiting two-consecutive-publication confirmation.",
    heldFromGenerationId: "Accepted publication generation ID whose previous letter grade is temporarily retained during the hold.",
  },

  // ChainEnvironmentRiskValueSchema (L2BEAT risk-rosette item)
  Shared_sentiment_value_h878322c84279: {
    value: "Short L2BEAT risk-rosette summary label describing the mechanism or constraint.",
    sentiment: "L2BEAT qualitative risk rating (`good`, `warning`, `bad`, `UnderReview`, or `neutral`).",
  },

  // DexLiquidityDataSchema.weeklyExitRouteBaselines[]
  Shared_executableUsd_observedAt_routeId_h8da1f7a5c839: {
    routeId: "Stable exit-route identifier matching the comparable route in `exitRouteObservations` for 7-day baseline deltas.",
  },
};
