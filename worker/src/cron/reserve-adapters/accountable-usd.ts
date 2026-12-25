import { coerceFiniteNumber, isRecord } from "@shared/lib/type-guards";
import { accountableInstant } from "../../lib/live-reserves/accountable-evidence";
import type { AccountableData, AccountableParams, AccountableReserves } from "./accountable-types";
import type { AdapterResult } from "./types";
import {
  buildDeploymentSnapshotMetadata,
  extractBucketEntries,
  extractNestedEntries,
  extractOptionalReserveScalar,
  extractProtocolOwnedUsd,
  validateMappedBucketValues,
} from "./accountable-buckets";
import {
  APYX_SOURCE_PROFILE,
  TOTAL_RESERVES_ABSOLUTE_TOLERANCE,
  buildCollateralizationReconciliationWarning,
  buildSignedBucketWarning,
  canonicalCollateralizationRatio,
  collateralizationBasisSuffix,
  findExposureSplitBracketReserveTotal,
  reconcileApyxExternalReserves,
  reconcileCollateralization,
  sumReconciledBuckets,
  validateBucketTotalAgainstReserves,
} from "./accountable-reconcile";
import {
  buildCoverageShortfallWarnings,
  buildUnknownExposureWarning,
  computeUnknownExposurePct,
  freshnessMetadataFromTimestamp,
  parseTimestampLikeToUnixSeconds,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
  sourceKeySlug,
} from "./helpers";

const TORI_PRIVATE_EQUITY_BUCKET = "Delta-Neutral Equity Arbitrage";
/** Relative tolerance (10 bps) for admitting Tori's zero equity-arbitrage bucket when
 *  remaining positive buckets reconcile to `total_reserves` across live on-chain/off-chain ticks. */
const TORI_PRIVATE_ZERO_RELATIVE_TOLERANCE = 0.001;

export function adaptUsdDashboard(
  data: AccountableData,
  reserves: AccountableReserves,
  params: AccountableParams,
  coinId?: string,
): AdapterResult {
  const layout = params.layout ?? "reserves-types";
  const bucket = params.bucket ?? "type";
  const breakdownBucket = layout === "asset-breakdown" ? "asset-breakdown" : bucket;
  const venues = layout === "asset-breakdown" ? [] : extractBucketEntries(reserves, bucket);
  const breakdown = layout === "asset-breakdown"
    ? extractNestedEntries(Object.entries(data.assetBreakdown ?? {}).map(([name, value]) => ({ name, value })), data, params)
    : extractNestedEntries(venues, data, params)
      // A nested zero is an observed one: its siblings already reconcile to the venue total.
      .filter(({ name, value }) => value !== 0 || venues.some((venue) => venue.name === name));
  const nestedHoldings = layout === "asset-breakdown" && Object.keys(params.riskMap ?? {}).some((key) => key.includes("/"));
  if (breakdown.length === 0) {
    throw new Error(
      layout === "asset-breakdown"
        ? "Accountable asset-breakdown layout returned no asset categories"
        : `Unsupported Accountable bucket: ${bucket}`,
    );
  }

  const { riskMap = {}, renameMap = {}, sourceKeyMap = {}, coinIdMap = {}, depTypeMap = {} } = params;
  const totalReservesExcludeBuckets = new Set(params.totalReservesExcludeBuckets ?? []);
  if (params.accountingMode && (layout !== APYX_SOURCE_PROFILE.layout || bucket !== APYX_SOURCE_PROFILE.bucket || totalReservesExcludeBuckets.size > 0)) {
    throw new Error("Accountable Apyx accounting requires an unmodified reserves_split");
  }
  const collateralizationRatio = coerceFiniteNumber(data.collateralization);
  if (collateralizationRatio == null || collateralizationRatio < 0) {
    throw new Error(`Accountable dashboard returned invalid collateralization: ${String(data.collateralization)}`);
  }
  const selfIssuedAccounting = params.accountingMode
    ? reconcileApyxExternalReserves(reserves, breakdown, collateralizationRatio)
    : null;
  const ownClaimNames = new Set<string>(selfIssuedAccounting?.excludedSelfClaims.map((row) => row.name) ?? []);
  const signedBuckets = breakdown.filter((entry) => entry.value < 0);
  // Signed net gaps cannot be added to positive slice weights without double counting.
  const maxUnattributedResidualShare = bucket === "exposure_split" && signedBuckets.length === 0
    ? params.maxUnattributedResidualShare : undefined;
  const reconciledBreakdown = breakdown.filter((entry) => !(totalReservesExcludeBuckets.has(entry.name) || ownClaimNames.has(entry.name)));
  const positiveBreakdown = reconciledBreakdown.filter((entry) => entry.value > 0);
  const mapped = positiveBreakdown.filter(({ name }) => name in riskMap);
  const totalReserves = extractOptionalReserveScalar(reserves.total_reserves, "total_reserves", {
    requirePositive: true,
  });
  const toriEquity = coinId === "trusd-tori" && layout === "asset-breakdown"
    ? data.assetBreakdown?.[TORI_PRIVATE_EQUITY_BUCKET] : undefined;
  const privateEquity = isRecord(toriEquity) && isRecord(toriEquity[TORI_PRIVATE_EQUITY_BUCKET])
    ? toriEquity[TORI_PRIVATE_EQUITY_BUCKET] : toriEquity;
  const toriPrivateZeroValue = privateEquity === 0 || (
    isRecord(privateEquity) && privateEquity.value === 0 &&
    (privateEquity.status == null || privateEquity.status === "private")
  );
  const toriZeroTolerance = totalReserves == null
    ? 0
    : Math.max(TOTAL_RESERVES_ABSOLUTE_TOLERANCE, totalReserves * TORI_PRIVATE_ZERO_RELATIVE_TOLERANCE);
  const verifiedPrivateZero = TORI_PRIVATE_EQUITY_BUCKET in riskMap &&
    toriPrivateZeroValue &&
    breakdown.some(({ name, value }) => name === TORI_PRIVATE_EQUITY_BUCKET && value === 0) &&
    totalReserves != null && signedBuckets.length === 0 &&
    positiveBreakdown.length > 0 && mapped.length > 0 &&
    Math.abs(sumReconciledBuckets(positiveBreakdown) - totalReserves) <= toriZeroTolerance;
  validateMappedBucketValues(
    breakdown.filter(({ name }) => name in riskMap && !ownClaimNames.has(name)),
    breakdownBucket,
    verifiedPrivateZero ? TORI_PRIVATE_EQUITY_BUCKET : undefined,
  );
  const totalSupply = extractOptionalReserveScalar(reserves.total_supply, "total_supply", {
    requirePositive: true,
  });
  const protocolOwnedUsd = extractProtocolOwnedUsd(reserves);
  const isExposureSplit = breakdownBucket === "exposure_split";
  const exposureSplitSourceTimestamp = isExposureSplit
    ? accountableInstant(reserves.exposure_split_ts)
    : null;
  if (isExposureSplit && exposureSplitSourceTimestamp == null) {
    throw new Error(`Accountable exposure_split_ts is invalid: ${String(reserves.exposure_split_ts)}`);
  }
  const exposureSplitTimelineTotal = exposureSplitSourceTimestamp != null
    ? findExposureSplitBracketReserveTotal(
        reserves,
        exposureSplitSourceTimestamp,
        accountableInstant(data.ts),
        sumReconciledBuckets(breakdown, totalReservesExcludeBuckets),
        maxUnattributedResidualShare,
        maxUnattributedResidualShare != null ? reconciledBreakdown.map((entry) => entry.value) : undefined,
      )
    : null;
  const bookTotal = exposureSplitTimelineTotal?.totalReserves ?? totalReserves;
  if (bookTotal == null) throw new Error(`Accountable ${breakdownBucket} is missing total_reserves for reconciliation`);
  const reconciliationResidual = validateBucketTotalAgainstReserves(
    breakdown,
    bookTotal,
    breakdownBucket,
    { excludeBuckets: totalReservesExcludeBuckets, hasSignedBuckets: signedBuckets.length > 0, maxUnattributedResidualShare },
  );
  const unattributedBackingUsd = reconciliationResidual != null && reconciliationResidual < 0 ? -reconciliationResidual : 0;
  const unattributedBackingShare = unattributedBackingUsd > 0
    ? unattributedBackingUsd / bookTotal : 0;
  const undercoverageWarning = unattributedBackingUsd > 0
    ? reserveDegradedWarning("exposure-split-undercovered", `Accountable exposure_split has unattributed backing share ${unattributedBackingShare}`)
    : null;
  const unknown = positiveBreakdown.filter(({ name }) => !(name in riskMap));
  const totalValue = positiveBreakdown.reduce((sum, entry) => sum + entry.value, 0);
  const unknownValue = unknown.reduce((sum, entry) => sum + entry.value, 0);
  const unknownExposurePct = unattributedBackingUsd > 0
    ? computeUnknownExposurePct(unknownValue + unattributedBackingUsd, bookTotal)
    : computeUnknownExposurePct(unknownValue, totalValue);
  const signedBucketWarning = signedBuckets.length > 0
    ? buildSignedBucketWarning(signedBuckets, totalValue, reconciliationResidual)
    : null;
  const derivedReconciliation = reconcileCollateralization(
    collateralizationRatio,
    totalReserves,
    totalSupply,
    protocolOwnedUsd,
  );
  const reconciliation = selfIssuedAccounting
    ? { ...derivedReconciliation, basis: "net-of-protocol-owned" as const }
    : derivedReconciliation;
  const canonicalRatio = canonicalCollateralizationRatio(reconciliation);
  const basisSuffix = collateralizationBasisSuffix(reconciliation);
  const collateralizationWarnings = canonicalRatio == null
    ? []
    : buildCoverageShortfallWarnings({
        code: "reserve-undercollateralized",
        message: (pct) => `Accountable dashboard reports ${pct}% collateralization${basisSuffix}`,
        coverageRatio: canonicalRatio,
      });
  const reconciliationWarning = buildCollateralizationReconciliationWarning(reconciliation);
  const protocolOwnedDenominator = totalReserves ?? totalValue;
  const protocolOwnedPct = protocolOwnedUsd == null
    ? 0
    : computeUnknownExposurePct(protocolOwnedUsd, protocolOwnedDenominator);
  const protocolOwnedWarning = protocolOwnedPct > 0 && !selfIssuedAccounting
    ? buildUnknownExposureWarning({ adapterKey: "accountable", code: "protocol-owned-bucket",
    message:
      `Accountable reserves include ${protocolOwnedUsd!.toFixed(2)} USD of issuer-held inventory and protocol-owned liquidity that is not itemized third-party backing`,
    unknownExposurePct: protocolOwnedPct, })
    : null;

  const slices = slicesFromValues(
    [
      ...mapped.map(({ name, value }) => ({
        ...(sourceKeyMap[name] ? { sourceKey: sourceKeyMap[name] } : {}),
        name: renameMap[name] ?? name,
        value,
        risk: riskMap[name]!,
        ...(coinIdMap[name] ? { coinId: coinIdMap[name] } : {}),
        ...(depTypeMap[name] ? { depType: depTypeMap[name] } : {}),
      })),
      ...(unattributedBackingUsd > 0
        ? [{ name: "Unattributed backing", value: unattributedBackingUsd, risk: "very-high" as const }]
        : []),
      ...(nestedHoldings
        ? unknown.map(({ name, value }) => ({
            sourceKey: `accountable:asset-breakdown:${sourceKeySlug(name)}`,
            name,
            value,
            risk: "high" as const,
          }))
        : unknownValue > 0
          ? [{
              name: "Unknown / unmapped Accountable buckets",
              value: unknownValue,
              risk: "high" as const,
            }]
          : []),
    ],
  );

  if (unattributedBackingUsd > 0) {
    const residual = slices.find((slice) => slice.name === "Unattributed backing")!;
    residual.unclassifiedResidual = true;
    residual.residualReason = "insufficient-evidence";
  }

  const sourceTimestamp = exposureSplitSourceTimestamp ?? parseTimestampLikeToUnixSeconds(data.ts);

  return {
    slices,
    ...((unknownExposurePct > 0
      || signedBucketWarning
      || undercoverageWarning
      || protocolOwnedWarning
      || reconciliationWarning
      || collateralizationWarnings.length > 0)
      ? {
          warnings: [
            ...(unknownExposurePct > 0 && (unattributedBackingUsd === 0 || unknownValue > 0)
              ? [nestedHoldings
                ? reserveInfoWarning("unmapped-nested-holding", `Accountable holdings remain unlinked: ${unknown.map((entry) => entry.name).sort().join(", ")}`)
                : buildUnknownExposureWarning({ adapterKey: "accountable", code: "unmapped-bucket",
                    message: `Accountable bucket mapping is missing: ${unknown.map((entry) => entry.name).sort().join(", ")}`,
                    unknownExposurePct, })]
              : []),
            ...(signedBucketWarning ? [signedBucketWarning] : []),
            ...(undercoverageWarning ? [undercoverageWarning] : []),
            ...(protocolOwnedWarning ? [protocolOwnedWarning] : []),
            ...(reconciliationWarning ? [reconciliationWarning] : []),
            ...collateralizationWarnings,
          ],
        }
      : {}),
    metadata: {
      bucket: breakdownBucket,
      layout,
      breakdownCount: breakdown.length,
      mappedBucketCount: mapped.length,
      ...(unknown.length > 0 ? { unknownBucketCount: unknown.length } : {}),
      ...(unknown.length > 0 ? { unknownBucketNames: unknown.map((entry) => entry.name).sort() } : {}),
      ...(unknownExposurePct > 0 ? { unknownExposurePct } : {}),
      collateralization: data.collateralization,
      ...(canonicalRatio != null
        ? { collateralizationRatio: canonicalRatio }
        : { reportedCollateralizationRatio: collateralizationRatio }),
      collateralizationBasis: reconciliation.basis,
      ...(selfIssuedAccounting ? { selfIssuedAccounting } : {}),
      collateralizationReconciliation: reconciliation,
      interval: reserves.interval,
      verifiability: reserves.verifiability,
      totalReserves,
      accountableBookBasis: isExposureSplit ? "timeline-scalar" : "headline-scalar",
      ...(verifiedPrivateZero ? { privateZeroMappedBucket: TORI_PRIVATE_EQUITY_BUCKET } : {}),
      ...(unattributedBackingUsd > 0 ? { unattributedBackingUsd, unattributedBackingShare } : {}),
      ...(exposureSplitSourceTimestamp != null
        ? {
            newestSourceTimestamp: Math.max(exposureSplitSourceTimestamp, exposureSplitTimelineTotal!.timestamp),
            exposureSplitTimestamp: reserves.exposure_split_ts,
            exposureSplitTimelineTimestamp: exposureSplitTimelineTotal!.timestamp,
            exposureSplitTimelineTotalReserves: exposureSplitTimelineTotal!.totalReserves,
          }
        : {}),
      ...(totalSupply != null ? { supplyUsd: totalSupply } : {}),
      ...(protocolOwnedUsd != null
        ? { protocolOwnedUsd, protocolOwnedPctOfReserves: protocolOwnedPct }
        : {}),
      ...(layout === "reserves-types" && bucket === "deployment"
        ? {
            deploymentSnapshot: buildDeploymentSnapshotMetadata(
              breakdown,
              data.ts,
              totalReserves,
            ),
          }
        : {}),
      ...(totalReservesExcludeBuckets.size > 0
        ? { totalReservesExcludedBuckets: Array.from(totalReservesExcludeBuckets).sort() }
        : {}),
      ...(signedBuckets.length > 0
        ? {
            signedBucketCount: signedBuckets.length,
            signedBucketNames: signedBuckets.map((entry) => entry.name).sort(),
            signedBucketValue: signedBuckets.reduce((sum, entry) => sum + entry.value, 0),
            ...(reconciliationResidual != null ? { signedBucketTotalResidual: reconciliationResidual } : {}),
          }
        : {}),
      dashboardTimestamp: data.ts,
      ...freshnessMetadataFromTimestamp(
        sourceTimestamp,
        "accountable-dashboard",
        "Accountable dashboard payload does not expose a readable upstream timestamp",
      ),
    },
  };
}
