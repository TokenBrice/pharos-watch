import { redemptionRouteId } from "@shared/lib/redemption-route-identity";
import { valuePhysicalCommodityDelivery } from "@shared/lib/physical-commodity-delivery";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { getReferenceMarket, isFxMarketClosed } from "@shared/lib/reference-market-hours";
import { heldCloseBenchmarkExtensionSec } from "@shared/lib/reference-admission";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { admitDirectMetalBenchmark, getPegReferenceEvidence, hasCurrentPegAdmission, isSameReferenceSession, EUR_VAULT_PAYOUT_REFERENCE_PREFIX } from "./reference-evidence";
import { PHYSICAL_TO_USD_EXIT_POLICY } from "@shared/lib/exit-route-scoring";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import { isDexExitPayoutConversion, resolvedExitRouteOutputAssetKeys } from "@shared/lib/exit-route-output";
import { isDexExitRouteCoverageComplete } from "@shared/lib/p4-exit-route-capability-policy";
import {
  getRedemptionBackstopConfig,
  resolveMoreConservativeRedemptionSettlement,
  resolveV9RedemptionRouteCostBpsAtNotional,
  validateRedemptionOutputIdentity,
  type RedemptionBackstopConfig,
  type RedemptionOutputIdentityIssue,
} from "@shared/lib/redemption-backstops";
import { isRedemptionSettlementFaster, resolveReviewedRedemptionSettlementDelay } from "@shared/lib/redemption-backstop-configs/settlement";
import { resolveReviewedRouteSuspension } from "@shared/lib/redemption-route-suspension";
import { V9_REVIEW_EVIDENCE_MAX_AGE_SEC } from "@shared/lib/safety-score-v9/evidence";
import { compareText, domainDigest, uniqueSorted } from "@shared/lib/safety-score-v9/primitives";
import { resolveRedemptionFiatReference, REDEMPTION_FIAT_REFERENCE_MAX_AGE_SEC } from "@shared/lib/redemption-fiat-reference";
import executionModelReviews from "@shared/data/safety-score-v9/exit-execution-model-reviews-v1.json";
import { ExitExecutionModelReviewSchema, exitRouteCostBpsAtBound, type ExitRouteObservation, type ExitRouteOutput } from "@shared/types/exit-route";
import { exitExecutionEurVaultReviewDigest, isHeldExitExecutionCertificate, selectBindingExitExecutionPriceLegFreshness } from "@shared/lib/safety-score-v9/exit-execution";
import { exitRawUsd, exitUsdBoundary } from "@shared/lib/safety-score-v9/exit-execution-units";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { canonicalV9ExecutionCostKey } from "@shared/types/safety-score-v9-fact-primitives";
import {
  getDexMeasuredExecutionFreshnessMaxSec,
  isDexMeasuredExecutionObservationHistoryMature,
} from "@shared/types/measured-execution";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import { allocationReviewClockSec as reviewAdmissionClockSec } from "@shared/types/safety-score-v9-allocation";
import {
  deriveSupplyModelExitRouteObservation,
  buildPhysicalToUsdExitObservation,
  REDEMPTION_SETTLEMENT_HORIZON_CEILING_SEC,
  usesPrimaryRedemptionReviewTerms,
} from "../redemption-exit-route-observations";
import type { SafetyScoreV9FactSetExtensionV2 } from "./fact-set-schema";
import type { SafetyScoreV9CompilerInput } from "./native-input";

type ExtensionAsset = SafetyScoreV9FactSetExtensionV2["assets"][number];
type RetainedRoute = ExtensionAsset["retainedRoutes"][number];
type RouteReview = ExtensionAsset["routeReviews"][number];
type RouteOutputReview = NonNullable<RouteReview["output"]>;
type RouteValuation = NonNullable<RouteOutputReview["valuation"]>;
type TrackedStablecoinValuation = Pick<
  RouteValuation,
  "basis" | "unitValueUsd" | "expectedUnitValueUsd" | "confidence" | "observedAtSec" | "sourceId" | "maxAgeSec"
>;
type RedemptionSettlementModel = RedemptionBackstopConfig["settlementModel"];
type ComposedDexExit = NonNullable<RedemptionBackstopConfig["v9ComposedDexExit"]>;

function canonicalExecutionCosts(
  observation: ExitRouteObservation,
  resolveCostBps: (point: {
    requestedNotionalUsd: number;
    maxCostBps: number;
  }) => number | null | undefined,
): RouteReview["executionCosts"] {
  const points = observation.capacityCurve ?? [
    {
      requestedNotionalUsd: observation.requestedNotionalUsd,
      maxCostBps: observation.maxCostBps,
      executableUsd: observation.executableUsd,
      completionRatio: observation.completionRatio,
    },
  ];
  // New measured points retain the defining quote's realized cost. Legacy
  // points omit it and keep the prior conservative request-bound behavior.
  return points
    .map((point) => ({
      requestedNotionalUsd: point.requestedNotionalUsd,
      maxCostBps: point.maxCostBps,
      // Stored measured points may carry fixed-point residue above the bound;
      // V9's strict cost checks read the admitted value as the bound.
      executionCostBps: point.executionCostBps != null
        ? exitRouteCostBpsAtBound(point.executionCostBps, point.maxCostBps)
        : resolveCostBps(point) ?? point.maxCostBps,
    }))
    .sort((left, right) =>
      compareText(canonicalV9ExecutionCostKey(left), canonicalV9ExecutionCostKey(right)),
    );
}

/**
 * Reviewed vault-share receipts that appear as exit-output identities without a
 * tracked Pharos id. An entry belongs here only when the receipt's vault fixes
 * its share:asset rate in code, so the receipt carries no NAV of its own and
 * redeems into exactly one unit of the vault's `asset()`. Its same-notional
 * value is then the underlying's own observed value, not a par assumption. A
 * receipt whose share price moves needs a measured NAV source instead.
 *
 * Katana Vault Bridge vbTokens are ERC-4626 vaults on Ethereum whose
 * `convertToShares`/`convertToAssets` are `pure` identity functions and which
 * are forbidden to charge deposit or withdrawal fees; produced yield is swept
 * to a separate yield recipient rather than accruing to the share. The Katana
 * balances are Agglayer bridge wrappers of those vaults (verified through the
 * bridge's `wrappedTokenToTokenInfo`), so they carry the same fixed rate.
 */
const REVIEWED_FIXED_RATE_RECEIPT_UNDERLYING: Readonly<Record<string, string>> = {
  // vbUSDC: ethereum 0x53e82abbb12638f09d9e624578ccb666217a765e (asset() = USDC),
  // bridged to katana 0x203a662b0bd271a6ed5a60edfbd04bfce608fd36.
  "asset:vbusdc": "usdc-circle",
  // vbUSDT: ethereum 0x6d4f9f9f8f0155509ecd6ac6c544ff27999845cc (asset() = USDT),
  // bridged to katana 0x2dca96907fde857dd3d816880a0df407eeb2d2f2.
  "asset:vbusdt": "usdt-tether",
};

function trackedStablecoinValuation(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  trackedAssetId: string,
  observedAtSec: number,
): TrackedStablecoinValuation | null {
  const peg = fixedInput.pegDataById[trackedAssetId];
  // Older captures date the admitted summary at the route or retained update clock.
  // An explicitly unavailable quote clock cannot renew that summary.
  const summaryClock = peg?.priceObservedAt === undefined ? peg?.priceUpdatedAt ?? observedAtSec : peg.priceObservedAt;
  const currency = peg?.pegCurrency ?? ACTIVE_META_BY_ID.get(trackedAssetId)?.flags.pegCurrency;
  const evidence = getReferenceMarket(currency) ? getPegReferenceEvidence(fixedInput, trackedAssetId) : undefined;
  const deviation = evidence ? evidence.admittedDeviationBps : peg?.currentDeviationBps;
  if (peg && !peg.currentPriceUnavailable && isObservedPrice(peg) &&
      deviation != null && summaryClock != null && Number.isSafeInteger(summaryClock) &&
      (!evidence || hasCurrentPegAdmission(currency!, evidence.referenceAdmission, peg.priceObservedAt, peg.pegReference?.source, fixedInput.clockSec)) &&
      summaryClock > 0 && summaryClock <= fixedInput.clockSec &&
      fixedInput.clockSec - summaryClock <= V9_REVIEW_EVIDENCE_MAX_AGE_SEC) {
    const expectedUnitValueUsd = expectedTrackedStablecoinUnitValueUsd(fixedInput, trackedAssetId);
    const unitValueUsd = expectedUnitValueUsd === null ? null :
      expectedUnitValueUsd * (1 + deviation / 10_000);
    if (unitValueUsd !== null && Number.isFinite(unitValueUsd) && unitValueUsd > 0) {
      return {
        basis: "price", unitValueUsd, expectedUnitValueUsd: expectedUnitValueUsd!, confidence: "medium",
        observedAtSec: summaryClock, sourceId: "report-cards-peg-summary",
        maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
      };
    }
  }
  const navPrice = fixedInput.navPriceById?.[trackedAssetId];
  if (navPrice && isObservedPrice({ priceSource: navPrice.sourceId }) &&
      Number.isFinite(navPrice.priceUsd) && navPrice.priceUsd > 0 &&
      navPrice.observedAtSec <= fixedInput.clockSec &&
      fixedInput.clockSec - navPrice.observedAtSec <= V9_REVIEW_EVIDENCE_MAX_AGE_SEC) {
    return {
      basis: "nav", unitValueUsd: navPrice.priceUsd, expectedUnitValueUsd: navPrice.priceUsd,
      confidence: navPrice.confidence, observedAtSec: navPrice.observedAtSec,
      sourceId: navPrice.sourceId, maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
    };
  }
  return null;
}

function currentTrackedOutputPriceValuation(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  trackedAssetId: string,
): TrackedStablecoinValuation | null {
  // No quiet-history par fallback: newly priceable outputs require the exact
  // admitted observation and retain its independent current-price budget.
  const price = fixedInput.exitOutputPriceById?.[trackedAssetId];
  if (!price) return null;
  const expectedUnitValueUsd = price.admission === "guarded-nav" ? price.priceUsd :
    expectedTrackedStablecoinUnitValueUsd(fixedInput, trackedAssetId);
  if (expectedUnitValueUsd === null || !isObservedPrice({ priceSource: price.sourceId }) ||
      price.observedAtSec > fixedInput.clockSec ||
      fixedInput.clockSec - price.observedAtSec > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC) return null;
  return {
    basis: price.admission === "guarded-nav" ? "nav" : "price",
    unitValueUsd: price.priceUsd, expectedUnitValueUsd,
    confidence: price.confidence, observedAtSec: price.observedAtSec, sourceId: price.sourceId,
    maxAgeSec: DEPEG_PRIMARY_PRICE_MAX_AGE_SEC,
  };
}

export function expectedTrackedStablecoinUnitValueUsd(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  trackedAssetId: string,
): number | null {
  const navPrice = fixedInput.navPriceById?.[trackedAssetId];
  const outputPrice = fixedInput.exitOutputPriceById?.[trackedAssetId];
  if (navPrice && !isObservedPrice({ priceSource: navPrice.sourceId })) return null;
  const peg = fixedInput.pegDataById[trackedAssetId];
  const pegCurrency = peg?.pegCurrency ?? ACTIVE_META_BY_ID.get(trackedAssetId)?.flags.pegCurrency;
  const legacyUsdPeg =
    peg?.pegCurrency === undefined &&
    peg?.currentDeviationBps !== null &&
    peg?.currentDeviationBps !== undefined;
  const reference = peg?.pegReference;
  const evidence = getReferenceMarket(pegCurrency) ? getPegReferenceEvidence(fixedInput, trackedAssetId) : undefined;
  const scheduledUnitValueUsd = evidence && reference &&
    hasCurrentPegAdmission(pegCurrency!, evidence.referenceAdmission,
      peg?.priceObservedAt, reference.source, fixedInput.clockSec)
    ? reference.valueUsd : null;
  const commodityUnitValueUsd =
    (peg?.pegCurrency === "GOLD" || peg?.pegCurrency === "SILVER") &&
    reference && Number.isSafeInteger(reference.asOf) && reference.asOf > 0 &&
    reference.asOf <= fixedInput.clockSec &&
    fixedInput.clockSec - reference.asOf <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC
      ? reference.valueUsd : null;
  const expectedUnitValueUsd =
    navPrice?.priceUsd ??
    (evidence ? scheduledUnitValueUsd :
      peg?.pegCurrency === "USD" || legacyUsdPeg ? 1 :
      commodityUnitValueUsd ?? (peg?.pegCurrency ? resolveRedemptionFiatReference(peg.pegCurrency, fixedInput)?.valueUsd : null)) ??
    (outputPrice?.admission === "guarded-nav" ? outputPrice.priceUsd : null);
  return expectedUnitValueUsd !== null &&
    Number.isFinite(expectedUnitValueUsd) &&
    expectedUnitValueUsd > 0
    ? expectedUnitValueUsd
    : null;
}

function pinnedTrackedStablecoinValuation(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  observation: ExitRouteObservation,
  trackedAssetId: string,
  observedAtSec: number,
): TrackedStablecoinValuation | null {
  if (
    !isObservedPrice({ priceSource: observation.outputUnitValueSourceId }) ||
    observation.outputUnitValueUsd === undefined ||
    !observation.outputUnitValueSourceId ||
    observation.outputUnitValueObservedAt === undefined ||
    observation.outputUnitValueObservedAt > fixedInput.clockSec ||
    fixedInput.clockSec - observation.outputUnitValueObservedAt > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC ||
    ((observation.routeFamily === "dex-amm" || observation.routeFamily === "dex-orderbook") &&
      observation.outputUnitValueSourceId.startsWith("dex-amm-output-reference:") &&
      !observation.outputUnitValueSourceId.endsWith(":tracked-market")) ||
    observation.outputUnitValueObservedAt > observedAtSec + 60
  ) {
    return null;
  }

  // Exact DEX models carry a raw USD output price. Compare it with the asset's
  // own expected USD value; treating every tracked stablecoin as a $1 asset
  // would misvalue non-USD pegs. NAV products retain their observed NAV basis.
  const navPrice = fixedInput.navPriceById?.[trackedAssetId];
  const expectedUnitValueUsd = expectedTrackedStablecoinUnitValueUsd(fixedInput, trackedAssetId);
  if (
    expectedUnitValueUsd === null ||
    observation.outputUnitValueUsd / expectedUnitValueUsd > 2
  ) {
    return null;
  }

  return {
    basis: navPrice ? "nav" : "price",
    unitValueUsd: observation.outputUnitValueUsd,
    expectedUnitValueUsd,
    confidence: observation.confidence,
    observedAtSec: observation.outputUnitValueObservedAt,
    sourceId: observation.outputUnitValueSourceId,
    maxAgeSec: DEPEG_PRIMARY_PRICE_MAX_AGE_SEC,
  };
}

/**
 * Values one enumerated output identity. Untracked identities resolve only
 * through a reviewed fixed-rate receipt conversion; everything else stays
 * unpriced so its basket cannot be valued from the priced legs alone.
 */
function outputIdentityValuation(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetKey: string,
  observedAtSec: number,
): TrackedStablecoinValuation | null {
  const tracked = trackedStablecoinValuation(fixedInput, assetKey, observedAtSec) ??
    currentTrackedOutputPriceValuation(fixedInput, assetKey);
  if (tracked) return tracked;
  const underlyingAssetId = REVIEWED_FIXED_RATE_RECEIPT_UNDERLYING[assetKey];
  if (underlyingAssetId === undefined) return null;
  const underlying = trackedStablecoinValuation(fixedInput, underlyingAssetId, observedAtSec) ??
    currentTrackedOutputPriceValuation(fixedInput, underlyingAssetId);
  if (!underlying) return null;
  // The receipt redeems one-for-one into the underlying, so it takes the
  // underlying's observed value under the reviewed conversion's own identity.
  return { ...underlying, sourceId: "safety-score-v9-extension-fixed-rate-receipt" };
}

/** A tracked coin that an exit route pays out, without a price that could value it now. An untracked one has no price here at all. */
export function isUnpricedExitPayout(fixedInput: Readonly<SafetyScoreV9CompilerInput>, assetKey: string): boolean {
  return (ACTIVE_META_BY_ID.has(assetKey) || REVIEWED_FIXED_RATE_RECEIPT_UNDERLYING[assetKey] !== undefined) &&
    outputIdentityValuation(fixedInput, assetKey, fixedInput.clockSec) === null;
}

function metalDeliveryReference(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>, assetId: string, metal: "XAU" | "XAG",
) {
  if (fixedInput.directMetalReferences !== undefined) {
    return admitDirectMetalBenchmark(fixedInput.directMetalReferences, metal, fixedInput.clockSec);
  }
  const peg = fixedInput.pegDataById[assetId];
  const reference = peg?.pegReference;
  if (peg?.pegCurrency !== (metal === "XAU" ? "GOLD" : "SILVER") || !reference) return null;
  return {
    usdPerTroyOunce: reference.usdPerTroyOunce ?? NaN,
    observedAtSec: reference.asOf, source: reference.source, generation: undefined,
  };
}

export function buildOutputReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  observation: ExitRouteObservation,
  sourceGenerationId: string,
  assetId: string,
): RouteOutputReview | null {
  const explicitFiatKey = observation.output.kind === "unresolved-asset" &&
    observation.output.assetKeys?.length === 1 ? observation.output.assetKeys[0] : undefined;
  const output: ExitRouteOutput = explicitFiatKey && /^fiat:[A-Z]{3}$/.test(explicitFiatKey) &&
    explicitFiatKey !== "fiat:USD" &&
    (observation.routeFamily === "issuer-redemption" ||
      (observation.routeFamily === "eventual-redemption" && observation.scope.kind === "issuer"))
    ? { kind: "fiat", currency: explicitFiatKey.slice(5) } : observation.output;
  if (observation.executionCertificate) {
    const certificate = observation.executionCertificate;
    const point = certificate.points.find((entry) => entry.requestedNotionalUsd === observation.requestedNotionalUsd &&
      entry.maxCostBps === observation.maxCostBps);
    if (!point || point.outputs.length === 0 || point.certification === "diagnostic") return null;
    const leg = point.outputs[0]!;
    // A held reading values its payout as it stood then; the reading's own age is the bound.
    const heldSec = isHeldExitExecutionCertificate(certificate, V9_CANDIDATE_POLICY_V1) ? certificate.sourceMaxAgeSec : 0;
    const clockSec = heldSec > 0 ? certificate.observedAtSec : fixedInput.clockSec;
    if (certificate.modelId === "erc4626-instant" && observation.routeFamily === "protocol-redemption" &&
        (observation.outputUnitValueUsd !== undefined || executionModelReviews.reviews.some((review) =>
          review.identity.assetId === assetId &&
          exitExecutionEurVaultReviewDigest(ExitExecutionModelReviewSchema.parse(review)) === certificate.reviewDigest))) {
      if (point.outputs.length !== 1) return null;
      const payout = { kind: "tracked-stablecoin" as const, assetKeys: [leg.assetKey], basketWeights: [] };
      const expected = observation.outputExpectedUnitValueUsd;
      const basisSource = observation.outputUnitValueSourceId;
      const basisAt = observation.outputUnitValueObservedAt;
      if (observation.outputUnitValueUsd !== leg.unitValueUsd ||
          expected === undefined || !basisSource?.startsWith(EUR_VAULT_PAYOUT_REFERENCE_PREFIX) || basisAt === undefined ||
          isFxMarketClosed(basisAt) || !isSameReferenceSession("EUR", basisAt, clockSec) ||
          clockSec - basisAt > certificate.priceMaxAgeSec) return { ...payout, valuation: null };
      return {
        ...payout,
        valuation: {
          basis: "price", referenceAssetKey: leg.assetKey, unitValueUsd: leg.unitValueUsd, expectedUnitValueUsd: expected,
          confidence: "medium", observedAtSec: Math.min(leg.observedAtSec, basisAt), sourceId: basisSource,
          sourceGenerationId: domainDigest("safety-score-v10.eur-vault-payout.v1", { leg, expected, basisSource, basisAt }),
          maxAgeSec: certificate.priceMaxAgeSec + heldSec, url: null, contentSha256: null,
        },
      };
    }
    const expectedValues = point.outputs.map((leg) => point.executableUsd === 0 && point.outputs.length === 1
      ? leg.expectedUnitValueUsd : exitUsdBoundary(exitRawUsd(BigInt(leg.rawUnits), leg.decimals, leg.expectedUnitValueUsd)));
    const expectedUsd = expectedValues.reduce((sum, value) => sum + value, 0);
    const actualUsd = point.executableUsd === 0 && point.outputs.length === 1 ? point.outputs[0]!.unitValueUsd :
      exitUsdBoundary(point.outputs.reduce((sum, leg) => sum + exitRawUsd(BigInt(leg.rawUnits), leg.decimals, leg.unitValueUsd), 0n));
    if (!Number.isFinite(expectedUsd) || !Number.isFinite(actualUsd) || expectedUsd <= 0 || actualUsd <= 0) return null;
    const assetKeys = [...new Set(point.outputs.map((leg) => leg.assetKey))].sort(compareText);
    const bindingOutputFreshness = selectBindingExitExecutionPriceLegFreshness(
      point.outputs,
      clockSec,
      certificate.priceMaxAgeSec,
      0,
      certificate.observedAtSec,
    );
    return {
      kind: output.kind === "fiat" ? "fiat" : assetKeys.length > 1 ? "basket" : "tracked-stablecoin",
      assetKeys,
      basketWeights: assetKeys.length > 1 ? assetKeys.map((assetKey) => ({
        assetKey, weight: point.outputs.reduce((sum, leg, index) => sum + (leg.assetKey === assetKey ? expectedValues[index]! : 0), 0) / expectedUsd,
      })) : [],
      valuation: {
        basis: "price", referenceAssetKey: assetKeys.join("+"),
        unitValueUsd: actualUsd / expectedUsd, expectedUnitValueUsd: 1,
        confidence: "medium", observedAtSec: bindingOutputFreshness.observedAtSec,
        sourceId: "exit-execution-output-legs", sourceGenerationId: certificate.observationGenerationId,
        maxAgeSec: bindingOutputFreshness.budgetSec + heldSec, url: null, contentSha256: null,
      },
    };
  }
  if (observation.physicalToUsd) {
    const trace = observation.physicalToUsd;
    const terms = getRedemptionBackstopConfig(assetId)?.physicalToUsd;
    const benchmark = terms && admitDirectMetalBenchmark(fixedInput.directMetalReferences, terms.metal, fixedInput.clockSec);
    if (trace.rejectionReason !== null || (fixedInput.directMetalReferences !== undefined &&
        (!benchmark || benchmark.observedAtSec !== trace.metalPriceObservedAtSec ||
          fixedInput.clockSec - benchmark.observedAtSec > trace.metalPriceMaxAgeSec))) return null;
    // All fees and spread belong to execution cost, not USD output retention.
    return {
      kind: "fiat", assetKeys: ["fiat:USD"], basketWeights: [],
      valuation: { basis: "price", referenceAssetKey: "fiat:USD",
        unitValueUsd: 1, expectedUnitValueUsd: 1, confidence: "medium",
        observedAtSec: trace.metalPriceObservedAtSec,
        sourceId: benchmark?.source ?? "physical-to-usd-modelled-endpoint", sourceGenerationId: benchmark?.generation ?? sourceGenerationId,
        maxAgeSec: trace.metalPriceMaxAgeSec,
        url: terms?.evidence[0]?.url ?? null,
        contentSha256: null },
    };
  }
  if (output.kind === "physical-commodity-delivery") {
    const config = getRedemptionBackstopConfig(assetId);
    const terms = config?.physicalCommodityDelivery;
    const reference = terms && metalDeliveryReference(fixedInput, assetId, terms.commodity);
    const reviewedAtSec = config?.reviewedAt ? Date.parse(config.reviewedAt) / 1000 : NaN;
    const reviewAdmissionSec = config?.reviewedAt ? reviewAdmissionClockSec(config.reviewedAt) : NaN;
    if (!Number.isFinite(reviewedAtSec) || reviewAdmissionSec > fixedInput.clockSec ||
        fixedInput.clockSec - reviewedAtSec > V9_REVIEW_EVIDENCE_MAX_AGE_SEC || !config?.docs?.length) return null;
    if (!terms || output.sameNotionalEligible !== false ||
        !reference || reference.observedAtSec > fixedInput.clockSec) return null;
    // A close benchmark keeps its closing age through a metal-market closure; widen both gate and valuation budget.
    const metalPriceMaxAgeSec = PHYSICAL_TO_USD_EXIT_POLICY.metalPriceMaxAgeSec +
      (heldCloseBenchmarkExtensionSec("metal", reference.observedAtSec, fixedInput.clockSec) ?? 0);
    if (fixedInput.clockSec - reference.observedAtSec > metalPriceMaxAgeSec) return null;
    const value = valuePhysicalCommodityDelivery(terms, reference.usdPerTroyOunce, observation.requestedNotionalUsd);
    if (!value) return null;
    return {
      kind: "physical-commodity-delivery",
      sameNotionalEligible: false,
      ...(value.unboundedDeliveryCap !== undefined ? { unboundedDeliveryCap: value.unboundedDeliveryCap } : {}),
      assetKeys: [`commodity:${terms.commodity.toLowerCase()}`],
      basketWeights: [],
      valuation: {
        basis: "commodity-delivery",
        referenceAssetKey: `commodity:${terms.commodity.toLowerCase()}`,
        unitValueUsd: value.unitValueUsd,
        expectedUnitValueUsd: value.expectedUnitValueUsd,
        confidence: "medium",
        observedAtSec: reference.observedAtSec,
        sourceId: `commodity-usd-per-troy-ounce:${reference.source}`,
        sourceGenerationId: reference.generation ?? sourceGenerationId,
        maxAgeSec: metalPriceMaxAgeSec,
        url: config?.docs?.[0]?.url ?? null,
        contentSha256: null,
      },
    };
  }
  // An unresolved basket is reviewable as a basket output once every
  // enumerated identity has a reviewed valuation path. It keeps the untracked
  // identities it was captured with, so the reviewed output stays the
  // conservative mixed basket rather than claiming a tracked-stablecoin output.
  const receiptBasketKeys =
    output.kind === "unresolved-basket" && output.assetKeys && output.assetKeys.length > 0
      ? [...new Set(output.assetKeys)].sort(compareText)
      : null;
  const reviewedKind: RouteOutputReview["kind"] | null =
    receiptBasketKeys !== null
      ? "basket"
      : output.kind === "tracked-stablecoin" || output.kind === "fiat" || output.kind === "collateral"
        ? output.kind
        : null;
  if (reviewedKind === null) return null;
  // Collateral outputs without enumerated asset keys are still USD-normalized
  // by the producer at observation time, so they take the same reviewed par
  // valuation as the enumerated collateral branch under a generic key.
  const assetKeys =
    receiptBasketKeys ??
    resolvedExitRouteOutputAssetKeys(output) ??
    (output.kind === "collateral" ? ["collateral:mixed"] : null);
  if (assetKeys === null) return null;
  const basketWeights = [...(output.basketWeights ?? [])]
    .flatMap((weight) =>
      weight.assetId && assetKeys.includes(weight.assetId) && weight.weight > 0
        ? [{ assetKey: weight.assetId, weight: weight.weight }]
        : [],
    )
    .sort((left, right) => compareText(left.assetKey, right.assetKey));
  const capturedWeightAssetKeys = [...(output.basketWeights ?? [])]
    .flatMap((weight) => (weight.assetId && assetKeys.includes(weight.assetId) ? [weight.assetId] : []));
  const hasCompleteCapturedWeights =
    capturedWeightAssetKeys.length === assetKeys.length &&
    new Set(capturedWeightAssetKeys).size === assetKeys.length &&
    assetKeys.every((assetKey) => capturedWeightAssetKeys.includes(assetKey)) &&
    Math.abs((output.basketWeights ?? []).reduce((sum, weight) => sum + weight.weight, 0) - 1) <= 0.000001;
  const pinnedExpectedUnitValueUsd = observation.outputExpectedUnitValueUsd ?? 1;
  const completePinnedBasket =
    (output.kind === "tracked-stablecoin" || receiptBasketKeys !== null) &&
    assetKeys.length > 1 &&
    hasCompleteCapturedWeights &&
    observation.outputUnitValueUsd !== undefined &&
    observation.outputUnitValueUsd / pinnedExpectedUnitValueUsd <= 2 &&
    observation.outputUnitValueSourceId !== undefined &&
    observation.outputUnitValueObservedAt !== undefined &&
    observation.outputUnitValueObservedAt <= fixedInput.clockSec &&
    fixedInput.clockSec - observation.outputUnitValueObservedAt <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC &&
    isObservedPrice({ priceSource: observation.outputUnitValueSourceId }) &&
    (observation.allInCostBps !== undefined || (observation.feeEvidence && observation.capacityValueBasis)) &&
    (output.kind !== "unresolved-basket" || observation.outputExpectedUnitValueUsd !== undefined) &&
    (observation.evidenceKind === "onchain-contract-state" ||
      observation.evidenceKind === "live-reserve-state") &&
    observation.confidence === "high";
  const observedAtSec = Math.min(observation.observedAt, fixedInput.clockSec);
  const shared = {
    sourceGenerationId,
    // Route output valuations are review-cadence evidence: they share the D11
    // 365-day window with the reviewed research classes, and the fact-set
    // already degrades a stale valuation to a stale output fact.
    maxAgeSec: V9_REVIEW_EVIDENCE_MAX_AGE_SEC,
    url: null,
    contentSha256: null,
  } as const;
  let valuation: RouteValuation | null = null;
  if (output.kind === "fiat") {
    const currency = output.currency ?? assetKeys[0]?.slice(5);
    if (currency !== "USD") {
      const carriesPinnedFiatFx = observation.outputUnitValueSourceId === `captured-fiat-fx-reference:${currency}`;
      const pinnedAt = observation.outputUnitValueObservedAt;
      const pinnedValue = observation.outputUnitValueUsd;
      if (carriesPinnedFiatFx && (pinnedAt === undefined || !Number.isSafeInteger(pinnedAt) || pinnedAt <= 0 ||
          pinnedAt > fixedInput.clockSec || fixedInput.clockSec - pinnedAt > REDEMPTION_FIAT_REFERENCE_MAX_AGE_SEC ||
          pinnedValue === undefined || !Number.isFinite(pinnedValue) || pinnedValue <= 0 ||
          pinnedValue !== observation.outputExpectedUnitValueUsd)) return null;
      const reference = carriesPinnedFiatFx
        ? { valueUsd: pinnedValue!, asOf: pinnedAt! }
        : currency ? resolveRedemptionFiatReference(currency, fixedInput) : null;
      if (!reference) return null;
      valuation = {
        basis: "price",
        referenceAssetKey: assetKeys[0]!,
        unitValueUsd: reference.valueUsd,
        expectedUnitValueUsd: reference.valueUsd,
        sourceId: "captured-fiat-fx-reference",
        observedAtSec: reference.asOf,
        confidence: "high",
        ...shared,
        maxAgeSec: REDEMPTION_FIAT_REFERENCE_MAX_AGE_SEC,
      };
    } else {
      valuation = {
        basis: "reviewed-par",
        referenceAssetKey: assetKeys[0]!,
        unitValueUsd: 1,
        expectedUnitValueUsd: 1,
        sourceId: "safety-score-v9-extension-fiat-par",
        observedAtSec,
        confidence: "high",
        ...shared,
      };
    }
  } else if (output.kind === "tracked-stablecoin" && assetKeys.length === 1) {
    const capturedValuation = trackedStablecoinValuation(fixedInput, assetKeys[0]!, observedAtSec);
    const carriesPinnedDexValuation =
      observation.outputUnitValueUsd !== undefined ||
      observation.outputUnitValueSourceId !== undefined ||
      observation.outputUnitValueObservedAt !== undefined;
    const existingTracked =
      observation.routeFamily === "dex-amm" || observation.routeFamily === "dex-orderbook"
        ? capturedValuation ??
          (carriesPinnedDexValuation
            ? pinnedTrackedStablecoinValuation(fixedInput, observation, assetKeys[0]!, observedAtSec)
            : null)
        : observation.outputUnitValueUsd !== undefined
          ? pinnedTrackedStablecoinValuation(
              fixedInput,
              observation,
              assetKeys[0]!,
              observedAtSec,
            ) ?? capturedValuation
          : capturedValuation;
    const tracked = existingTracked ?? currentTrackedOutputPriceValuation(fixedInput, assetKeys[0]!);
    if (tracked) {
      valuation = {
        referenceAssetKey: assetKeys[0]!,
        ...shared,
        ...tracked,
      };
    }
  } else if (receiptBasketKeys !== null || (output.kind === "tracked-stablecoin" && assetKeys.length > 1)) {
    // Prefer the weakest known component when every leg is priced. A live
    // producer may also pin a complete proportional basket and its aggregate
    // unit value; this is accepted only with source identity, source time,
    // exact weights, high-confidence live evidence, and the producer's all-in
    // cost check. Known component downside remains a conservative floor.
    const components = assetKeys.map((assetKey) => ({
      assetKey,
      tracked: outputIdentityValuation(fixedInput, assetKey, observedAtSec),
    }));
    const pricedComponents = components.filter(
      (component): component is typeof component & { tracked: NonNullable<typeof component.tracked> } =>
        component.tracked !== null,
    );
    const weakest =
      pricedComponents.length > 0
        ? pricedComponents.reduce((minimum, component) =>
            component.tracked.unitValueUsd / component.tracked.expectedUnitValueUsd <
              minimum.tracked.unitValueUsd / minimum.tracked.expectedUnitValueUsd
              ? component
              : minimum,
          )
        : null;
    const weakestKnownValuation = weakest
      ? {
          referenceAssetKey: weakest.assetKey,
          ...shared,
          ...weakest.tracked,
          confidence: "medium" as const,
        }
      : null;
    const fullyPricedValuation =
      weakestKnownValuation && components.every((component) => component.tracked !== null)
        ? weakestKnownValuation
        : null;
    const pinnedValuation = completePinnedBasket
      ? {
          basis: "price" as const,
          referenceAssetKey: `basket:${observation.routeId}`,
          unitValueUsd: observation.outputUnitValueUsd!,
          expectedUnitValueUsd: pinnedExpectedUnitValueUsd,
          sourceId: observation.outputUnitValueSourceId!,
          observedAtSec: observation.outputUnitValueObservedAt!,
          confidence: "high" as const,
          ...shared,
          maxAgeSec: DEPEG_PRIMARY_PRICE_MAX_AGE_SEC,
        }
      : null;
    if (weakestKnownValuation && pinnedValuation) {
      valuation =
        weakestKnownValuation.unitValueUsd / weakestKnownValuation.expectedUnitValueUsd <
          pinnedValuation.unitValueUsd / pinnedValuation.expectedUnitValueUsd
          ? weakestKnownValuation
          : pinnedValuation;
    } else {
      valuation = fullyPricedValuation ?? pinnedValuation;
    }
  } else if (output.kind === "collateral") {
    // The producer already values executable notional in USD at observation
    // time, so the collateral leg is USD-normalized with medium confidence.
    valuation = {
      basis: "price",
      referenceAssetKey: assetKeys[0]!,
      unitValueUsd: 1,
      expectedUnitValueUsd: 1,
      sourceId: "report-cards-dex-usd-normalized",
      observedAtSec,
      confidence: "medium",
      ...shared,
    };
  }
  // A basket promoted out of an unresolved capture must clear its whole
  // identity set. Without that it stays unresolved exactly as captured, so its
  // unresolved-output ownership attribution is unchanged.
  if (receiptBasketKeys !== null && valuation === null) return null;
  return {
    kind: reviewedKind,
    assetKeys,
    basketWeights,
    valuation,
  };
}

function dexPhysicalResourceKeys(observation: ExitRouteObservation): string[] {
  const scope = observation.scope;
  if (scope.kind === "chain-contract") return [`pool:${scope.chain}:${scope.contractOrPoolId}`];
  if (scope.kind === "venue") return [`venue:${scope.venue}:${scope.protocol}`];
  if (scope.kind === "protocol") return [`protocol:${scope.protocol}${scope.chain ? `:${scope.chain}` : ""}`];
  return [`issuer:${scope.issuerId}`];
}

function dexCoverageClass(fixedInput: Readonly<SafetyScoreV9CompilerInput>, assetId: string): RouteReview["coverageClass"] {
  const coverage = fixedInput.dexLiqMap[assetId]?.exitRouteObservationCoverage;
  if (isDexExitRouteCoverageComplete(coverage)) {
    return "exact-complete";
  }
  return "exact-lower-bound";
}

function buildCertifiedRouteReview(fixedInput: Readonly<SafetyScoreV9CompilerInput>, assetId: string, observation: ExitRouteObservation): RouteReview {
  const certificate = observation.executionCertificate!;
  const point = certificate.points.find((entry) => entry.requestedNotionalUsd === observation.requestedNotionalUsd && entry.maxCostBps === observation.maxCostBps);
  const maximumSec = certificate.settlement.maximumCompletionSec;
  return {
    lane: observation.routeFamily === "dex-orderbook" || observation.routeFamily === "dex-amm" ? "dex" : "redemption",
    routeId: observation.routeId,
    holderAccess: certificate.holder === "any-holder" ? "permissionless" : certificate.holder === "verified-customer" ? "institutional-eligible" : "allowlisted",
    executionModel: certificate.capacityBasis.endsWith("book-walk") ? "market-depth" : "deterministic",
    executionCertainty: "conditional", modelConfidence: "medium",
    coverageClass: point?.certification ?? "diagnostic",
    capacityScoringHorizon: maximumSec === null ? "unknown" : maximumSec <= observation.settlementHorizonSec ? "immediate" : "queued",
    settlementModel: maximumSec === 0 ? "atomic" : maximumSec === null ? "unknown" : "bounded-delay",
    settlementSlaSec: maximumSec, queueDepthUsd: null, dailyLimitUsd: null, minRedeemUsd: null,
    physicalResourceKeys: [...new Set([...certificate.resourceKeys,
      `execution-endpoint:${certificate.identity.endpoint}`,
      ...(observation.sharedResourceKey ? [observation.sharedResourceKey] : []),
    ])].sort(compareText),
    failureDomains: certificate.failureDomainKeys.map((key) => ({ kind: "redemption-rail" as const, key })).sort((a, b) => compareText(a.key, b.key)),
    executionCosts: canonicalExecutionCosts(observation, () => null),
    output: buildOutputReview(fixedInput, observation, certificate.observationGenerationId, assetId),
  };
}

function buildDexRouteReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  observation: ExitRouteObservation,
  composedExit?: ComposedDexExit,
): RouteReview {
  if (observation.executionCertificate) return buildCertifiedRouteReview(fixedInput, assetId, observation);
  const observationHistory = observation.observationHistory;
  const matureMeasuredHistory =
    observation.evidenceKind === "measured-executable-depth" &&
    observation.confidence === "high" &&
    isDexMeasuredExecutionObservationHistoryMature(observationHistory) &&
    observationHistory != null &&
    fixedInput.clockSec - observationHistory.observationWindowEndedAt <=
      getDexMeasuredExecutionFreshnessMaxSec() &&
    observationHistory.observationWindowEndedAt <= fixedInput.clockSec + 60;
  return {
    lane: "dex",
    routeId: observation.routeId,
    holderAccess: "permissionless",
    executionModel: "market-depth",
    executionCertainty: "bounded",
    // A realized quote is still a single-cycle observation until the producer
    // repeats it. Operational LKG preserves a mature history because only
    // successful complete cycles enter the conservative statistic.
    modelConfidence: matureMeasuredHistory ? "high" : "medium",
    coverageClass: dexCoverageClass(fixedInput, assetId),
    capacityScoringHorizon: "immediate",
    settlementModel: "atomic",
    settlementSlaSec: 0,
    queueDepthUsd: null,
    dailyLimitUsd: null,
    minRedeemUsd: null,
    physicalResourceKeys: uniqueSorted([
      ...dexPhysicalResourceKeys(observation),
      ...(observation.sharedResourceKey ? [observation.sharedResourceKey] : []),
      ...(composedExit
        ? [`wrapper:${composedExit.chain}:${composedExit.wrapperContract.toLowerCase()}`]
        : []),
    ]),
    executionCosts: canonicalExecutionCosts(observation, () => null),
    output: buildOutputReview(fixedInput, observation, fixedInput.dexGenerationId, assetId),
    failureDomains: composedExit
      ? [
          {
            kind: "redemption-rail",
            key: `wrapper:${composedExit.chain}:${composedExit.wrapperContract.toLowerCase()}`,
          },
        ]
      : [],
  };
}

function composedDexRouteId(assetId: string, observation: ExitRouteObservation): string {
  return `composed:${assetId}:${observation.routeId}`;
}

function buildSafetyScoreV9ComposedDexRoutes(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
): RetainedRoute[] {
  const composedExit = getRedemptionBackstopConfig(assetId)?.v9ComposedDexExit;
  if (!composedExit) return [];
  const observations =
    fixedInput.dexLiqMap[composedExit.intermediateAssetId]?.exitRouteObservations ?? [];
  return observations
    .filter((observation) => observation.scoreEligible)
    .map((observation) => ({
      lane: "dex" as const,
      observation: {
        ...observation,
        routeId: composedDexRouteId(assetId, observation),
      },
      disposition: "observed" as const,
      rejection: null,
    }))
    .sort((left, right) => compareText(left.observation.routeId, right.observation.routeId));
}

export function redemptionHolderAccess(
  entry: Pick<RedemptionBackstopEntry, "accessModel" | "holderEligibility">,
): RouteReview["holderAccess"] {
  if (entry.accessModel === "permissionless-onchain") return "permissionless";
  if (entry.accessModel === "whitelisted-onchain" || entry.holderEligibility === "whitelisted-primary") {
    return "allowlisted";
  }
  if (entry.accessModel === "issuer-api") {
    if (entry.holderEligibility === "any-holder") return "retail-open";
    if (entry.holderEligibility === "verified-customer") return "institutional-eligible";
    if (entry.holderEligibility === "issuer-discretionary") return "issuer-only";
    return "unknown";
  }
  if (entry.accessModel === "manual") return "issuer-only";
  return "unknown";
}

export function redemptionExecutionModel(
  entry: Pick<RedemptionBackstopEntry, "queueEnabled" | "executionModel">,
): RouteReview["executionModel"] {
  if (entry.queueEnabled) return "queued";
  if (entry.executionModel === "deterministic-onchain" || entry.executionModel === "deterministic-basket") {
    return "deterministic";
  }
  if (entry.executionModel === "rules-based-nav") return "deterministic";
  if (entry.executionModel === "opaque") return "discretionary";
  return "unknown";
}

function redemptionExecutionCertainty(
  entry: RedemptionBackstopEntry,
  modelConfidence: RouteReview["modelConfidence"],
): RouteReview["executionCertainty"] {
  if (entry.executionModel === "opaque") return "discretionary";
  if (modelConfidence === "high") return "bounded";
  if (modelConfidence === "medium") return "conditional";
  return "discretionary";
}

/** Legal eventual entitlement is not an observed executable capacity bound. */
export function hasUsableRedemptionCapacityObservation(
  entry: RedemptionBackstopEntry,
  observation: ExitRouteObservation,
  clockSec: number,
): boolean {
  // Older bridge captures mix nominal FX bounds and already-priced proceeds.
  // Keep their output review, but never guess which dollars the curve measures.
  if (entry.stablecoinId === "deuro-deuro" && !observation.executionModelId && observation.capacityValueBasis === undefined) return false;
  if (observation.capacityValueBasis === "valued-output" && (
    !observation.outputUnitValueUsd || !observation.outputExpectedUnitValueUsd ||
    !observation.outputUnitValueSourceId || !isObservedPrice({ priceSource: observation.outputUnitValueSourceId }) ||
    !observation.outputUnitValueObservedAt || observation.outputUnitValueObservedAt > clockSec ||
    clockSec - observation.outputUnitValueObservedAt > DEPEG_PRIMARY_PRICE_MAX_AGE_SEC
  )) return false;
  if (observation.evidenceKind !== "documented-terms") return true;
  if (observation.routeFamily === "eventual-redemption" && entry.capacitySemantics === "eventual-only") return false;
  const terms = getRedemptionBackstopConfig(entry.stablecoinId)?.v9RouteReviewTerms;
  return !(usesPrimaryRedemptionReviewTerms(entry.stablecoinId, observation) &&
    terms?.scoringDisposition === "bounded-terms-gap" &&
    terms.missingScoringFields?.includes("capacity") &&
    terms.reviewedAt !== undefined && reviewAdmissionClockSec(terms.reviewedAt) <= clockSec);
}

function redemptionCoverageClass(
  entry: RedemptionBackstopEntry,
  observation: ExitRouteObservation,
  clockSec: number,
): RouteReview["coverageClass"] {
  if (!hasUsableRedemptionCapacityObservation(entry, observation, clockSec)) return "diagnostic";
  const requiresExecutableEvidence = entry.sourceMode === "dynamic" &&
    (entry.capacityKind === "live-direct" || entry.capacityKind === "live-direct-bounded") &&
    (entry.settlementModel === "atomic" || entry.settlementModel === "immediate");
  // Executed current state establishes openness; a status-source label does
  // not. Concrete closure is vetoed separately by the fact compiler.
  const executableEvidence = (observation.evidenceKind === "onchain-contract-state" ||
    observation.evidenceKind === "live-reserve-state" &&
      (entry.capacityKind === "live-direct" || entry.capacityKind === "live-direct-bounded")) &&
    observation.output.kind !== "unknown" &&
    (observation.capacityCurve ?? [observation]).some((point) => point.executableUsd > 0);
  return requiresExecutableEvidence && !executableEvidence ? "diagnostic" : "exact-lower-bound";
}

function primaryRedemptionResourceKeys(
  assetId: string,
  observation: ExitRouteObservation,
): string[] {
  if (!usesPrimaryRedemptionReviewTerms(assetId, observation) || observation.scope.kind !== "protocol") return [];
  const outputAssetKeys = resolvedExitRouteOutputAssetKeys(observation.output);
  if (outputAssetKeys === null) return [];
  const outputs = outputAssetKeys.slice().sort(compareText);
  // Review dates govern certificate admission. The same physical vault still
  // limits modeled confidence and shared capacity outside that window.
  return executionModelReviews.reviews.flatMap((review) =>
    review.modelId === "erc4626-instant" && review.producer.kind === "erc4626-instant" &&
      review.identity.assetId === assetId && review.identity.endpoint === review.identity.deployment &&
      review.identity.outputAssetKeys.length === outputs.length &&
      [...review.identity.outputAssetKeys].sort(compareText).every((key, index) => key === outputs[index])
      ? [`execution-endpoint:${review.identity.endpoint}`] : []);
}

function redemptionReviewTerms(entry: RedemptionBackstopEntry, clockSec: number, outputIdentityMatches = true): {
  settlementModel: RedemptionSettlementModel;
  settlementDelaySec: number | undefined;
  settlementHorizonSec: number;
  overridesCapturedSettlementHorizon: boolean;
  minRedeemUsd: number | null;
} {
  const config = getRedemptionBackstopConfig(entry.stablecoinId);
  const reviewed = config?.v9RouteReviewTerms;
  const capturedBaseSettlementModel = outputIdentityMatches && (reviewed?.settlementModel !== undefined || reviewed?.businessDayTerms !== undefined)
    ? config?.settlementModel ?? entry.settlementModel
    : entry.settlementModel;
  // Reviewed completion terms supersede persisted scalar guesses. A rejected
  // scalar/calendar source must not revive its generated SLA from the row.
  const capturedBaseSettlementDelaySec = reviewed?.businessDayTerms !== undefined ||
      reviewed?.settlementDelaySec !== undefined
    ? undefined
    : entry.settlementModel === capturedBaseSettlementModel
      ? entry.settlementDelaySec
      : undefined;
  const reviewedSettlementDelaySec = resolveReviewedRedemptionSettlementDelay(reviewed, clockSec);
  const reviewedSettlementModel = reviewed?.settlementModel ?? entry.settlementModel;
  const capturedSettlementHorizonSec = Math.max(
    REDEMPTION_SETTLEMENT_HORIZON_CEILING_SEC[capturedBaseSettlementModel],
    capturedBaseSettlementDelaySec ?? 0,
  );
  // A numeric SLA can improve the score even when the coarse model label is
  // unchanged, so direction is checked against both the model and the exact
  // captured horizon.
  const reviewedSettlementIsFaster =
    isRedemptionSettlementFaster(reviewedSettlementModel, capturedBaseSettlementModel) ||
    (reviewedSettlementDelaySec !== undefined &&
      reviewedSettlementDelaySec < capturedSettlementHorizonSec);
  const reviewedAtSec = reviewed?.reviewedAt
    ? Date.parse(reviewed.reviewedAt) / 1_000
    : Number.NaN;
  const reviewAdmissionSec = reviewed?.reviewedAt ? reviewAdmissionClockSec(reviewed.reviewedAt) : NaN;
  const reviewedSettlementEvidenceIsCurrent =
    reviewedSettlementDelaySec !== undefined &&
    (reviewed?.docs?.length ?? 0) > 0 &&
    Number.isFinite(reviewedAtSec) &&
    reviewAdmissionSec <= clockSec &&
    clockSec - reviewedAtSec <= V9_REVIEW_EVIDENCE_MAX_AGE_SEC;
  // Score-improving settlement research shares V9's existing reviewed-evidence
  // expiry window. Conservative overlays remain admissible without evidence.
  const admitsReviewedFasterSettlement =
    outputIdentityMatches && reviewedSettlementIsFaster && reviewedSettlementEvidenceIsCurrent;
  const reviewedFasterSettlementDelaySec = admitsReviewedFasterSettlement
    ? reviewedSettlementDelaySec
    : undefined;
  const settlementModel = reviewedSettlementIsFaster
    ? admitsReviewedFasterSettlement
      ? reviewedSettlementModel
      : reviewed?.settlementModel
        ? resolveMoreConservativeRedemptionSettlement(capturedBaseSettlementModel, reviewed.settlementModel)
        : capturedBaseSettlementModel
    : reviewedSettlementModel;
  // An expired or uncited faster SLA must not survive here: the reviewed model
  // can equal the captured model (e.g. `days` 14d -> a cited `days` 2d), so
  // without the direction guard an inadmissible improvement would leak straight
  // back in and never expire. A conservative reviewed SLA is always safe.
  const settlementDelaySec = reviewedFasterSettlementDelaySec !== undefined
    ? reviewedFasterSettlementDelaySec
    : outputIdentityMatches &&
        !reviewedSettlementIsFaster &&
        settlementModel === reviewedSettlementModel &&
        reviewedSettlementDelaySec !== undefined
      ? reviewedSettlementDelaySec
      : reviewed?.businessDayTerms !== undefined || reviewed?.settlementDelaySec !== undefined
        ? undefined
        : settlementModel === capturedBaseSettlementModel
          ? capturedBaseSettlementDelaySec
          : settlementModel === entry.settlementModel
            ? entry.settlementDelaySec
            : undefined;
  const minimums = [entry.minRedeemUsd, reviewed?.minRedeemUsd].filter(
    (value): value is number => value != null,
  );
  return {
    settlementModel,
    settlementDelaySec,
    settlementHorizonSec: reviewedFasterSettlementDelaySec !== undefined
      ? reviewedFasterSettlementDelaySec
      : Math.max(
          REDEMPTION_SETTLEMENT_HORIZON_CEILING_SEC[settlementModel],
          settlementDelaySec ?? 0,
        ),
    overridesCapturedSettlementHorizon: reviewedFasterSettlementDelaySec !== undefined,
    minRedeemUsd: minimums.length > 0 ? Math.max(...minimums) : null,
  };
}

export function redemptionSettlement(
  settlementModel: RedemptionSettlementModel,
  settlementDelaySec: number | undefined,
): {
  settlementModel: RouteReview["settlementModel"];
  settlementSlaSec: number | null;
} {
  switch (settlementModel) {
    case "atomic":
      return { settlementModel: "atomic", settlementSlaSec: settlementDelaySec ?? 0 };
    case "immediate":
      return { settlementModel: "bounded-delay", settlementSlaSec: settlementDelaySec ?? 3_600 };
    case "same-day":
      return { settlementModel: "same-day", settlementSlaSec: settlementDelaySec ?? 86_400 };
    case "days":
      return { settlementModel: "bounded-delay", settlementSlaSec: settlementDelaySec ?? null };
    case "queued":
      return { settlementModel: "queued", settlementSlaSec: settlementDelaySec ?? null };
  }
}

/** Keep null distinguishable from a reviewed fee exactly at the request ceiling. */
export function resolveUnquotedRedemptionCostBps(
  entry: RedemptionBackstopEntry,
  requestedNotionalUsd: number,
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
): number | null {
  const config = getRedemptionBackstopConfig(entry.stablecoinId);
  return config
    ? resolveV9RedemptionRouteCostBpsAtNotional(config, requestedNotionalUsd, entry.feeBps, fixedInput)
    : entry.feeBps !== null && Number.isFinite(entry.feeBps) ? entry.feeBps : null;
}

function redemptionExecutionCosts(
  entry: RedemptionBackstopEntry,
  observation: ExitRouteObservation,
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
): RouteReview["executionCosts"] {
  const config = getRedemptionBackstopConfig(entry.stablecoinId);
  if (config?.v9RouteCostTerms?.publishedFeeSchedule &&
      observation.evidenceKind === "documented-terms" &&
      usesPrimaryRedemptionReviewTerms(entry.stablecoinId, observation)) {
    // A bound is not the old sampled rate. Re-evaluate every request, including
    // above-budget bounds; expired terms remain unquantified below.
    return canonicalExecutionCosts({
      ...observation,
      executionCostBps: undefined,
      capacityCurve: observation.capacityCurve?.map((point) => ({ ...point, executionCostBps: undefined })),
    }, (point) => resolveV9RedemptionRouteCostBpsAtNotional(config, point.requestedNotionalUsd, null, fixedInput));
  }
  if (hasUnquantifiedDocumentedRedemptionCost(config, observation)) {
    return canonicalExecutionCosts({
      ...observation,
      executionCostBps: undefined,
      capacityCurve: observation.capacityCurve?.map((point) => ({ ...point, executionCostBps: undefined })),
    }, () => null);
  }
  return canonicalExecutionCosts(
    observation,
    (point) =>
      point.requestedNotionalUsd === observation.requestedNotionalUsd &&
        point.maxCostBps === observation.maxCostBps && observation.executionCostBps !== undefined
        ? observation.executionCostBps
        : resolveUnquotedRedemptionCostBps(entry, point.requestedNotionalUsd, fixedInput),
  );
}

function hasUnquantifiedDocumentedRedemptionCost(
  config: RedemptionBackstopConfig | null,
  observation: ExitRouteObservation,
): boolean {
  // A frozen documented row cannot establish a bound that the current review
  // explicitly leaves unquantified. A settlement-only gap cannot certify an
  // unrelated numeric fee fallback; measured execution has separate evidence.
  return observation.evidenceKind === "documented-terms" &&
    config?.costModel.kind === "dynamic-or-unclear" &&
    config.costModel.feeBpsMax == null &&
    config.costModel.feeComponents === undefined &&
    config.v9RouteCostTerms === undefined;
}

function matchesStaticConfigOutputIdentity(
  staticConfig: RedemptionBackstopConfig | null,
  stablecoinId: string,
  output: ExitRouteObservation["output"],
  outputIdentityIssues: readonly RedemptionOutputIdentityIssue[],
): boolean {
  if (!staticConfig) return true;
  if (staticConfig.outputAssets?.length) {
    if (staticConfig.outputAssetType === "stable-single" || staticConfig.outputAssetType === "stable-basket") {
      return output.kind === "tracked-stablecoin" && outputIdentityIssues.length === 0;
    }
    if (staticConfig.outputAssetType === "bluechip-collateral" || staticConfig.outputAssetType === "mixed-collateral") {
      if (staticConfig.routeFamily === "offchain-issuer" && staticConfig.outputAssetType === "bluechip-collateral") {
        return output.kind === "unresolved-asset" && outputIdentityIssues.length === 0;
      }
      return output.kind === "collateral" && outputIdentityIssues.length === 0;
    }
    return outputIdentityIssues.length === 0;
  }
  if (staticConfig.unresolvedOutputAssetKeys?.length) {
    if (staticConfig.unresolvedOutputDisposition === "issuer-undisclosed") {
      return output.kind === "unresolved-asset" && outputIdentityIssues.length === 0;
    }
    if (staticConfig.outputAssetType === "stable-basket") {
      return output.kind === "unresolved-basket" && outputIdentityIssues.length === 0;
    }
    const fiatKey = staticConfig.unresolvedOutputAssetKeys.length === 1
      ? staticConfig.unresolvedOutputAssetKeys[0]
      : undefined;
    if (
      staticConfig.routeFamily === "offchain-issuer" &&
      staticConfig.outputAssetType !== "physical-commodity-delivery" &&
      fiatKey &&
      /^fiat:[A-Z]{3}$/.test(fiatKey) &&
      fiatKey !== "fiat:USD"
    ) {
      return output.kind === "fiat" && output.currency === fiatKey.slice(5);
    }
    return output.kind === "unresolved-asset" && outputIdentityIssues.length === 0;
  }
  if (
    staticConfig.unresolvedOutputDisposition !== "issuer-undisclosed" &&
    staticConfig.routeFamily !== "offchain-issuer" &&
    staticConfig.outputAssetType === "stable-single"
  ) {
    const variantParent = ACTIVE_META_BY_ID.get(stablecoinId)?.variantOf;
    if (variantParent) {
      return (
        output.kind === "tracked-stablecoin" &&
        output.trackedAssetIds?.length === 1 &&
        output.trackedAssetIds[0] === variantParent
      );
    }
  }
  return true;
}

function buildRedemptionRouteReview(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  entry: RedemptionBackstopEntry,
  observation: ExitRouteObservation,
): RouteReview {
  const staticConfig = getRedemptionBackstopConfig(entry.stablecoinId);
  const routeSuspension = resolveReviewedRouteSuspension(staticConfig, observation.routeId, fixedInput.clockSec);
  if (observation.executionCertificate && !routeSuspension) return buildCertifiedRouteReview(fixedInput, entry.stablecoinId, observation);
  const unresolvedOutputDispositionReviewedAtSec = staticConfig?.reviewedAt
    ? reviewAdmissionClockSec(staticConfig.reviewedAt)
    : Number.NaN;
  const unresolvedOutputDispositionAdmitted =
    staticConfig?.unresolvedOutputDisposition !== undefined &&
    Number.isFinite(unresolvedOutputDispositionReviewedAtSec) &&
    unresolvedOutputDispositionReviewedAtSec <= fixedInput.clockSec;
  const unresolvedOutputResponsibility =
    !unresolvedOutputDispositionAdmitted
      ? null
      : staticConfig?.unresolvedOutputDisposition === "issuer-undisclosed"
        ? ("issuer-undisclosed" as const)
        : ("producer-failed" as const);
  const scope = observation.scope;
  const modelConfidence = observation.modelConfidence ?? entry.modelConfidence;
  const outputIdentityIssues = validateRedemptionOutputIdentity(entry.stablecoinId, observation.output);
  const outputIdentityMatches = matchesStaticConfigOutputIdentity(
    staticConfig,
    entry.stablecoinId,
    observation.output,
    outputIdentityIssues,
  );
  const reviewedTerms = redemptionReviewTerms(entry, fixedInput.clockSec, outputIdentityMatches);
  const physicalResourceKeys = uniqueSorted([
    ...(observation.sharedResourceKey ? [observation.sharedResourceKey] : []),
    ...primaryRedemptionResourceKeys(entry.stablecoinId, observation),
    ...(scope.kind === "issuer"
      ? [`issuer:${scope.issuerId}`]
      : scope.kind === "protocol"
        ? [`protocol:${scope.protocol}${scope.chain ? `:${scope.chain}` : ""}`]
        : dexPhysicalResourceKeys(observation)),
  ]);
  const outputReview =
    outputIdentityIssues.every((issue) => issue.code === "output-identity-mismatch")
      ? buildOutputReview(fixedInput, observation, fixedInput.redemptionGenerationId, entry.stablecoinId)
      : null;

  return {
    lane: "redemption",
    routeId: observation.routeId,
    ...(routeSuspension ? { routeSuspension } : {}),
    // A current complete published schedule supersedes a captured unknown label,
    // never a measured exact certificate or separately reviewed physical rail.
    ...(staticConfig?.v9RouteCostTerms?.publishedFeeSchedule &&
      observation.evidenceKind === "documented-terms" &&
      usesPrimaryRedemptionReviewTerms(entry.stablecoinId, observation)
      ? { feeEvidence: (observation.capacityCurve ?? [observation]).every((point) =>
          resolveV9RedemptionRouteCostBpsAtNotional(staticConfig, point.requestedNotionalUsd, null, fixedInput) !== null)
          ? null : "disclosed-unquantified" as const }
      : hasUnquantifiedDocumentedRedemptionCost(staticConfig, observation) ||
      ((staticConfig?.v9RouteCostTerms?.feeComponents ?? staticConfig?.costModel.feeComponents) !== undefined &&
        observation.executionCostBps === undefined &&
        !observation.capacityCurve?.some((point) => point.executionCostBps !== undefined) &&
        resolveV9RedemptionRouteCostBpsAtNotional(staticConfig!, observation.requestedNotionalUsd, entry.feeBps, fixedInput) === null)
      ? { feeEvidence: staticConfig?.costModel.feeComponents !== undefined ||
          staticConfig?.v9RouteCostTerms?.feeComponents !== undefined || staticConfig?.costModel.confidence === "formula"
          ? "disclosed-unquantified" as const : "undisclosed-reviewed" as const }
      : observation.feeEvidence === "undisclosed-reviewed" &&
    entry.feeConfidence === "formula" &&
    (entry.feeModelKind === "formula" || entry.feeModelKind === "documented-variable")
      ? { feeEvidence: "disclosed-unquantified" as const }
      : {}),
    holderAccess: redemptionHolderAccess(entry),
    executionModel: redemptionExecutionModel(entry),
    executionCertainty: redemptionExecutionCertainty(entry, modelConfidence),
    modelConfidence,
    coverageClass: routeSuspension ? "diagnostic" : redemptionCoverageClass(entry, observation, fixedInput.clockSec),
    capacityScoringHorizon: entry.capacityProfile?.scoringHorizon ?? "unknown",
    ...redemptionSettlement(reviewedTerms.settlementModel, reviewedTerms.settlementDelaySec),
    ...(reviewedTerms.settlementDelaySec !== undefined &&
      usesPrimaryRedemptionReviewTerms(entry.stablecoinId, observation) &&
      resolveReviewedRedemptionSettlementDelay(staticConfig?.v9RouteReviewTerms, fixedInput.clockSec) !== undefined
      ? { settlementBoundUnproven: false } : {}),
    settlementHorizonSec: reviewedTerms.overridesCapturedSettlementHorizon
      ? reviewedTerms.settlementHorizonSec
      : Math.max(observation.settlementHorizonSec, reviewedTerms.settlementHorizonSec),
    queueDepthUsd: entry.queueDepthUsd ?? null,
    dailyLimitUsd: entry.dailyLimitUsd ?? null,
    minRedeemUsd: reviewedTerms.minRedeemUsd,
    executionCosts: redemptionExecutionCosts(entry, observation, fixedInput),
    physicalResourceKeys: routeSuspension ? [] : physicalResourceKeys,
    output: outputReview,
    ...(unresolvedOutputResponsibility === null ? {} : { unresolvedOutputResponsibility }),
    failureDomains: [],
  };
}

function buildPhysicalRouteReview(fixedInput: Readonly<SafetyScoreV9CompilerInput>, assetId: string, observation: ExitRouteObservation): RouteReview {
  const trace = observation.physicalToUsd!;
  return {
    lane: "redemption", routeId: observation.routeId, holderAccess: "verified-customer-neutral",
    executionModel: "deterministic", executionCertainty: trace.modelConfidence === "low" ? "discretionary" : "conditional",
    modelConfidence: trace.modelConfidence,
    coverageClass: trace.rejectionReason === null ? "modelled-terms-lower-bound" : "diagnostic",
    capacityScoringHorizon: "eventual", settlementModel: "bounded-delay",
    settlementSlaSec: trace.maximumSettlementSec, settlementHorizonSec: observation.settlementHorizonSec,
    queueDepthUsd: null, dailyLimitUsd: null, minRedeemUsd: trace.minimumUsd,
    executionCosts: canonicalExecutionCosts(observation, () => observation.maxCostBps),
    physicalResourceKeys: [`issuer:${assetId}`], failureDomains: [],
    output: buildOutputReview(fixedInput, observation, fixedInput.redemptionGenerationId, assetId),
  };
}

/**
 * Projects the exact captured DEX and redemption observations into reviewed v9
 * route semantics. Every semantic value is carried or conservatively bounded
 * from the capturing producer's own reviewed model; nothing is upgraded past
 * what the observation source states.
 */
export function buildSafetyScoreV9RouteReviews(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
  metaById: Parameters<typeof isDexExitPayoutConversion>[2] = ACTIVE_META_BY_ID,
): RouteReview[] {
  const reviews: RouteReview[] = [];
  // Alternatives retain their own admission; Exit selection and capacity
  // aggregation enforce physical-resource exclusion only among combined routes.
  const dexObservations = [...(fixedInput.dexLiqMap[assetId]?.exitRouteObservations ?? [])].sort((left, right) =>
    compareText(left.routeId, right.routeId),
  );
  for (const observation of dexObservations) {
    reviews.push(buildDexRouteReview(fixedInput, assetId, observation));
  }
  const composedExit = getRedemptionBackstopConfig(assetId)?.v9ComposedDexExit;
  if (composedExit) {
    for (const retained of buildSafetyScoreV9ComposedDexRoutes(fixedInput, assetId)) {
      reviews.push(buildDexRouteReview(fixedInput, assetId, retained.observation, composedExit));
    }
  }
  for (const review of reviews) {
    if (review.output && isDexExitPayoutConversion(assetId, review.output.assetKeys, metaById)) {
      review.retainsInputExposure = true;
    }
  }
  const redemption = fixedInput.redemptionBackstopMap[assetId];
  const retainedRedemption = buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput, assetId);
  for (const retained of retainedRedemption.filter((route) => route.observation.physicalToUsd)) {
    reviews.push(buildPhysicalRouteReview(fixedInput, assetId, retained.observation));
  }
  for (const observation of redemption?.capacityProfile?.exitRouteObservations ?? []) {
    reviews.push(buildRedemptionRouteReview(fixedInput, redemption!, observation));
  }
  for (const retained of retainedRedemption.filter((route) => !route.observation.physicalToUsd)) {
    reviews.push(buildRedemptionRouteReview(fixedInput, redemption!, retained.observation));
  }
  return reviews.sort((left, right) => compareText(`${left.lane}:${left.routeId}`, `${right.lane}:${right.routeId}`));
}

/**
 * Derives same-notional route evidence for captured full-supply redemption
 * rows that predate the producer emitting observations itself. The derivation
 * is the producer's own (shared function over the published row), so a later
 * capture that carries the observation natively replaces this retained route
 * byte-for-byte and the derivation no-ops.
 */
export function buildSafetyScoreV9RetainedRedemptionRoutes(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
): RetainedRoute[] {
  const redemption = fixedInput.redemptionBackstopMap[assetId];
  const retained: RetainedRoute[] = [];
  const config = getRedemptionBackstopConfig(assetId);
  if (config?.physicalToUsd) {
    const metal = metalDeliveryReference(fixedInput, assetId, config.physicalToUsd.metal);
    const observation = buildPhysicalToUsdExitObservation({
      assetId, config, clockSec: fixedInput.clockSec,
      supplyUsd: getCirculatingRawOrNull(fixedInput.aggregateCirculatingById?.[assetId] ?? {}),
      reference: metal ?? { usdPerTroyOunce: NaN, observedAtSec: 0 },
      // The separately reviewed physical channel is not the suspended legacy exchange.
      routeOpen: redemption?.routeStatus === "open" || (redemption?.routeStatus === "suspended" &&
        resolveReviewedRouteSuspension(config, redemptionRouteId(assetId, config.routeFamily), fixedInput.clockSec) !== undefined),
    });
    if (observation) retained.push({ lane: "redemption", observation, disposition: "observed", rejection: null });
  }
  if (redemption && (redemption.capacityProfile?.exitRouteObservations?.length ?? 0) === 0) {
    const observation = deriveSupplyModelExitRouteObservation(redemption, fixedInput.clockSec, fixedInput);
    if (observation) retained.push({ lane: "redemption", observation, disposition: "observed", rejection: null });
  }
  return retained;
}

export function buildSafetyScoreV9RetainedRoutes(
  fixedInput: Readonly<SafetyScoreV9CompilerInput>,
  assetId: string,
): RetainedRoute[] {
  return [
    ...buildSafetyScoreV9ComposedDexRoutes(fixedInput, assetId),
    ...buildSafetyScoreV9RetainedRedemptionRoutes(fixedInput, assetId),
  ].sort((left, right) =>
    compareText(
      `${left.lane}:${left.observation.routeId}`,
      `${right.lane}:${right.observation.routeId}`,
    ),
  );
}
