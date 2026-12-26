import { z } from "zod";
import { getLiveReserveAdapterValidationPolicy } from "@shared/lib/live-reserve-adapters";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, resolveLiveReserveSourceAgeBudget } from "@shared/lib/live-reserve-freshness";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import type { AdapterFn, AdapterResult } from "./types";
import {
  buildCoverageShortfallWarnings,
  decimalFromDigitString,
  requireJsonInputFromConfig,
  freshnessMetadataFromTimestamp,
  parseFiniteNumber,
  parsePositiveNumericLike,
  summarizeSourceTimestampsRequiringCoverage,
} from "./helpers";
import { parseJson } from "../../lib/json-parse";
import { sleepWithSignal, throwIfAborted } from "../../lib/abort";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../../lib/live-reserve-policy";
import { fetchTextWithRetry, getCachedRequest } from "./request";

const ZEPHYR_ATOM_DECIMALS = 12;
const ZEPHYR_PRICE_DECIMALS = 12;
const ZEPHYR_ZSD_ASSET_ID = "zsd-zephyr-protocol";
const ZEPHYR_ZYS_ASSET_ID = "zys-zephyr-protocol";
const ZEPHYR_SNAPSHOT_SOURCE =
  "https://zephyrprotocol.com/api/v1/reservesnapshots?limit=1&order=desc";

function buildZephyrReserveSlice(): ReserveSlice {
  return {
    name: "ZEPH protocol reserve",
    pct: 100,
    risk: "high",
    assetClass: "cryptoasset",
    issuerOrObligor: "Zephyr Protocol on-chain ZEPH reserve",
    riskFactors: [
      "smart-contract",
      "market",
      "liquidity",
      "concentration",
      "custody",
    ],
    liquidityHorizon: "unknown",
  };
}

function buildZephyrYieldReserveSlice(): ReserveSlice {
  return {
    name: "ZSD yield reserve backing ZYS shares",
    pct: 100,
    risk: "high",
    coinId: ZEPHYR_ZSD_ASSET_ID,
    depType: "wrapper",
    assetClass: "stablecoin",
    issuerOrObligor: "Zephyr Protocol on-chain ZSD yield reserve",
    riskFactors: [
      "counterparty",
      "smart-contract",
      "market",
      "liquidity",
      "concentration",
    ],
    liquidityHorizon: "unknown",
  };
}

interface ZephyrSnapshotResult {
  captured_at?: string;
  reserve_height?: number;
  previous_height?: number;
  hf_version?: number;
  on_chain?: {
    zeph_reserve_atoms?: string;
    zeph_reserve?: number;
    zsd_circ_atoms?: string;
    zsd_circ?: number;
    reserve_ratio?: number;
    reserve_ratio_ma?: number;
    zsd_yield_reserve_atoms?: string;
    zsd_yield_reserve?: number;
    zys_circ_atoms?: string;
    zys_circ?: number;
  };
  pricing_record?: {
    spot?: number;
    timestamp?: number;
    reserve_ratio?: number;
    reserve_ratio_ma?: number;
    yield_price?: number;
  };
  raw?: {
    assets?: string;
    liabilities?: string;
    zeph_reserve?: string;
    num_stables?: string;
    num_zyield?: string;
    zyield_reserve?: string;
    reserve_ratio?: string;
    reserve_ratio_ma?: string;
    pr?: {
      spot?: number;
      timestamp?: number;
      reserve_ratio?: number;
      reserve_ratio_ma?: number;
      yield_price?: number;
    };
  };
}

interface ZephyrSnapshotPayload {
  total?: number;
  limit?: number;
  order?: string;
  results?: ZephyrSnapshotResult[];
}

const ZephyrPricingRecordSchema = z.object({
  spot: z.number().optional(),
  timestamp: z.number().optional(),
  reserve_ratio: z.number().optional(),
  reserve_ratio_ma: z.number().optional(),
  yield_price: z.number().optional(),
});

const ZephyrSnapshotPayloadSchema: z.ZodType<ZephyrSnapshotPayload> = z.object({
  total: z.number().optional(),
  limit: z.number().optional(),
  order: z.string().optional(),
  results: z.array(z.object({
    captured_at: z.string().optional(),
    reserve_height: z.number().optional(),
    previous_height: z.number().optional(),
    hf_version: z.number().optional(),
    on_chain: z.object({
      zeph_reserve_atoms: z.string().optional(),
      zeph_reserve: z.number().optional(),
      zsd_circ_atoms: z.string().optional(),
      zsd_circ: z.number().optional(),
      reserve_ratio: z.number().optional(),
      reserve_ratio_ma: z.number().optional(),
      zsd_yield_reserve_atoms: z.string().optional(),
      zsd_yield_reserve: z.number().optional(),
      zys_circ_atoms: z.string().optional(),
      zys_circ: z.number().optional(),
    }).optional(),
    pricing_record: ZephyrPricingRecordSchema.optional(),
    raw: z.object({
      assets: z.string().optional(),
      liabilities: z.string().optional(),
      zeph_reserve: z.string().optional(),
      num_stables: z.string().optional(),
      num_zyield: z.string().optional(),
      zyield_reserve: z.string().optional(),
      reserve_ratio: z.string().optional(),
      reserve_ratio_ma: z.string().optional(),
      pr: ZephyrPricingRecordSchema.optional(),
    }).optional(),
  })).optional(),
});

function positiveDecimalAtoms(value: unknown, decimals: number): number | null {
  const parsed = decimalFromDigitString(value, decimals);
  return parsed != null && parsed > 0 ? parsed : null;
}

function positiveFixedPoint(value: unknown, decimals: number): number | null {
  try {
    return parseFiniteNumber(value, { label: "zephyr-scanner fixed-point value", min: Number.MIN_VALUE })
      / 10 ** decimals;
  } catch {
    return null;
  }
}

function requirePositive(value: number | null | undefined, label: string): number {
  try {
    return parseFiniteNumber(value, { label: `zephyr-scanner missing positive ${label}`, min: Number.MIN_VALUE });
  } catch {
    throw new Error(`zephyr-scanner missing positive ${label}`);
  }
}

function buildWarnings(collateralizationRatio: number): LiveReserveWarning[] {
  return buildCoverageShortfallWarnings({
    code: "reserve-undercollateralized",
    message: (pct) => `Zephyr ZEPH reserve covers ${pct}% of ZSD supply`,
    coverageRatio: collateralizationRatio,
  });
}

function buildYieldReserveWarnings(collateralizationRatio: number): LiveReserveWarning[] {
  return buildCoverageShortfallWarnings({
    code: "reserve-undercollateralized",
    message: (pct) => `Zephyr ZEPH reserve covers ${pct}% of ZSD supply backing ZYS shares`,
    coverageRatio: collateralizationRatio,
  });
}

function assertRateReconciliation(
  reserveAmount: number,
  shareSupply: number,
  sharePrice: number,
): void {
  const impliedSharePrice = reserveAmount / shareSupply;
  const divergence = Math.abs(sharePrice - impliedSharePrice) / impliedSharePrice;
  if (!Number.isFinite(divergence) || divergence > 0.005) {
    throw new Error(
      `zephyr-scanner ZYS share-rate divergence ${(divergence * 100).toFixed(4)}% exceeds 0.5%`,
    );
  }
}

function buildYieldAdapterStatus(
  sourceTimestamp: number | null,
): Record<string, unknown> {
  return {
    asset: ZEPHYR_ZYS_ASSET_ID,
    source: ZEPHYR_SNAPSHOT_SOURCE,
    lastSuccessfulObservation: sourceTimestamp,
    sliceSumPct: 100,
    unresolvedBucketCount: 0,
    classificationResult: "complete",
  };
}

function decodeZephyrSnapshot(payload: ZephyrSnapshotPayload) {
  const snapshot = payload.results?.[0];
  if (!snapshot) {
    throw new Error("zephyr-scanner snapshot response did not include a latest result");
  }
  const observed = parsePositiveNumericLike(snapshot.on_chain?.reserve_ratio)
    ?? parsePositiveNumericLike(snapshot.raw?.reserve_ratio);
  const published = positiveFixedPoint(snapshot.pricing_record?.reserve_ratio, ZEPHYR_PRICE_DECIMALS);
  const raw = positiveFixedPoint(snapshot.raw?.pr?.reserve_ratio, ZEPHYR_PRICE_DECIMALS);
  return {
    snapshot,
    coverage: {
      observed,
      published,
      raw,
      ratio: observed ?? published ?? raw,
      timestamp: (observed != null
        ? snapshot.raw?.pr ?? snapshot.pricing_record
        : published != null ? snapshot.pricing_record : snapshot.raw?.pr)?.timestamp,
    },
  };
}

function adaptSnapshot({ snapshot, coverage }: ReturnType<typeof decodeZephyrSnapshot>): AdapterResult {
  const reserveAssetAmount = positiveDecimalAtoms(snapshot.on_chain?.zeph_reserve_atoms, ZEPHYR_ATOM_DECIMALS)
    ?? positiveDecimalAtoms(snapshot.raw?.zeph_reserve, ZEPHYR_ATOM_DECIMALS)
    ?? parsePositiveNumericLike(snapshot.on_chain?.zeph_reserve);
  const publishedSpot = positiveFixedPoint(snapshot.pricing_record?.spot, ZEPHYR_PRICE_DECIMALS);
  const reserveAssetPriceUsd = publishedSpot
    ?? positiveFixedPoint(snapshot.raw?.pr?.spot, ZEPHYR_PRICE_DECIMALS);
  const rawAssets = positiveDecimalAtoms(snapshot.raw?.assets, ZEPHYR_ATOM_DECIMALS);
  const totalReserveUsd = rawAssets
    ?? (reserveAssetAmount != null && reserveAssetPriceUsd != null ? reserveAssetAmount * reserveAssetPriceUsd : null);
  const supplyUsd = positiveDecimalAtoms(snapshot.raw?.liabilities, ZEPHYR_ATOM_DECIMALS)
    ?? positiveDecimalAtoms(snapshot.raw?.num_stables, ZEPHYR_ATOM_DECIMALS)
    ?? positiveDecimalAtoms(snapshot.on_chain?.zsd_circ_atoms, ZEPHYR_ATOM_DECIMALS)
    ?? parsePositiveNumericLike(snapshot.on_chain?.zsd_circ);
  const collateralizationRatio = coverage.ratio
    ?? (totalReserveUsd != null && supplyUsd != null ? totalReserveUsd / supplyUsd : null);
  // Amounts belong to this captured height; raw USD assets and normalized
  // coverage also incorporate its pricing record, not the capture clock.
  const materialClocks: unknown[] = [snapshot.captured_at];
  if (reserveAssetPriceUsd != null) {
    materialClocks.push((publishedSpot != null ? snapshot.pricing_record : snapshot.raw?.pr)?.timestamp);
  }
  if (rawAssets != null || coverage.observed != null) {
    materialClocks.push((snapshot.raw?.pr ?? snapshot.pricing_record)?.timestamp);
  }
  if (coverage.observed == null && collateralizationRatio != null && (
    coverage.published != null || coverage.raw != null
  )) {
    materialClocks.push(coverage.timestamp);
  }
  const clocks = summarizeSourceTimestampsRequiringCoverage(materialClocks);
  const sourceTimestamp = clocks.untimestampedCount === 0 ? clocks.sourceTimestamp : null;
  const freshness = freshnessMetadataFromTimestamp(
    sourceTimestamp,
    "zephyr-scanner-reserve-snapshot",
    "Zephyr reserve snapshot omitted a material amount or pricing clock",
  );

  const requiredTotalReserveUsd = requirePositive(totalReserveUsd, "total reserve USD");
  const requiredSupplyUsd = requirePositive(supplyUsd, "ZSD supply USD");
  const requiredRatio = requirePositive(collateralizationRatio, "collateralization ratio");

  return {
    slices: [buildZephyrReserveSlice()],
    ...(buildWarnings(requiredRatio).length > 0 ? { warnings: buildWarnings(requiredRatio) } : {}),
    metadata: {
      ...freshness,
      ...(clocks.latestSourceTimestamp != null ? { newestSourceTimestamp: clocks.latestSourceTimestamp } : {}),
      totalReserveUsd: requiredTotalReserveUsd,
      supplyUsd: requiredSupplyUsd,
      collateralizationRatio: requiredRatio,
      reserveAssetAmount,
      reserveAssetPriceUsd,
      reserveRatioMovingAverage:
        parsePositiveNumericLike(snapshot.on_chain?.reserve_ratio_ma)
        ?? parsePositiveNumericLike(snapshot.raw?.reserve_ratio_ma)
        ?? positiveFixedPoint(snapshot.pricing_record?.reserve_ratio_ma, ZEPHYR_PRICE_DECIMALS)
        ?? positiveFixedPoint(snapshot.raw?.pr?.reserve_ratio_ma, ZEPHYR_PRICE_DECIMALS),
      zsdYieldReserve:
        parsePositiveNumericLike(snapshot.on_chain?.zsd_yield_reserve)
        ?? positiveDecimalAtoms(snapshot.on_chain?.zsd_yield_reserve_atoms, ZEPHYR_ATOM_DECIMALS)
        ?? positiveDecimalAtoms(snapshot.raw?.zyield_reserve, ZEPHYR_ATOM_DECIMALS),
      reserveHeight: snapshot.reserve_height,
      previousHeight: snapshot.previous_height,
      hardForkVersion: snapshot.hf_version,
      details: {
        ...("details" in freshness ? freshness.details : {}),
        capturedAt: snapshot.captured_at,
        proofKind: "zephyr-scanner-reserve-snapshot",
        reserveSourceLabel: "Zephyr Scanner reserve snapshot",
      },
    },
  };
}

function adaptYieldSnapshot({ snapshot, coverage }: ReturnType<typeof decodeZephyrSnapshot>): AdapterResult {
  const reserveAmount = positiveDecimalAtoms(
    snapshot.on_chain?.zsd_yield_reserve_atoms,
    ZEPHYR_ATOM_DECIMALS,
  )
    ?? positiveDecimalAtoms(snapshot.raw?.zyield_reserve, ZEPHYR_ATOM_DECIMALS)
    ?? parsePositiveNumericLike(snapshot.on_chain?.zsd_yield_reserve);
  const shareSupply = positiveDecimalAtoms(
    snapshot.on_chain?.zys_circ_atoms,
    ZEPHYR_ATOM_DECIMALS,
  )
    ?? positiveDecimalAtoms(snapshot.raw?.num_zyield, ZEPHYR_ATOM_DECIMALS)
    ?? parsePositiveNumericLike(snapshot.on_chain?.zys_circ);
  const publishedYieldPrice = positiveFixedPoint(snapshot.pricing_record?.yield_price, ZEPHYR_PRICE_DECIMALS);
  const publishedSharePrice = publishedYieldPrice
    ?? positiveFixedPoint(snapshot.raw?.pr?.yield_price, ZEPHYR_PRICE_DECIMALS);
  const requiredReserveAmount = requirePositive(reserveAmount, "ZSD yield reserve");
  const requiredShareSupply = requirePositive(shareSupply, "ZYS circulation");
  const sharePriceZsd = publishedSharePrice
    ?? requiredReserveAmount / requiredShareSupply;
  assertRateReconciliation(
    requiredReserveAmount,
    requiredShareSupply,
    sharePriceZsd,
  );

  const liabilityAmountZsd = requiredShareSupply * sharePriceZsd;
  const collateralizationRatio = requirePositive(coverage.ratio, "ZSD ZEPH reserve coverage ratio");
  const materialClocks: unknown[] = [
    snapshot.captured_at,
    coverage.timestamp,
  ];
  if (publishedSharePrice != null) {
    materialClocks.push((publishedYieldPrice != null ? snapshot.pricing_record : snapshot.raw?.pr)?.timestamp);
  }
  const clocks = summarizeSourceTimestampsRequiringCoverage(materialClocks);
  const sourceTimestamp = clocks.untimestampedCount === 0 ? clocks.sourceTimestamp : null;
  const freshness = freshnessMetadataFromTimestamp(
    sourceTimestamp,
    "zephyr-scanner-yield-reserve-snapshot",
    "Zephyr yield-reserve snapshot omitted a material amount, price or coverage clock",
  );
  const warnings = buildYieldReserveWarnings(collateralizationRatio);

  return {
    slices: [buildZephyrYieldReserveSlice()],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...freshness,
      ...(clocks.latestSourceTimestamp != null ? { newestSourceTimestamp: clocks.latestSourceTimestamp } : {}),
      reserveAmountZsd: requiredReserveAmount,
      liabilityAmountZsd,
      zysCirculating: requiredShareSupply,
      sharePriceZsd,
      collateralizationRatio,
      reserveHeight: snapshot.reserve_height,
      previousHeight: snapshot.previous_height,
      hardForkVersion: snapshot.hf_version,
      details: {
        ...("details" in freshness ? freshness.details : {}),
        capturedAt: snapshot.captured_at,
        proofKind: "zephyr-scanner-yield-reserve-snapshot",
        reserveSourceLabel: "Zephyr Scanner ZSD yield reserve snapshot",
        reserveAssetId: ZEPHYR_ZSD_ASSET_ID,
        reserveAssetAmountZsd: requiredReserveAmount,
        zysCirculating: requiredShareSupply,
        sharePriceZsd,
        adapterStatus: buildYieldAdapterStatus(sourceTimestamp),
      },
    },
  };
}

export function adaptZephyrScanner(
  payload: ZephyrSnapshotPayload,
  assetId: string = ZEPHYR_ZSD_ASSET_ID,
): AdapterResult {
  const hasResults = payload.results != null && payload.results.length > 0;
  if (assetId === ZEPHYR_ZYS_ASSET_ID) {
    if (hasResults) {
      return adaptYieldSnapshot(decodeZephyrSnapshot(payload));
    }
    throw new Error("zephyr-scanner payload did not include a valid ZYS snapshot");
  }
  if (assetId !== ZEPHYR_ZSD_ASSET_ID) {
    throw new Error(`zephyr-scanner does not support asset ${assetId}`);
  }
  if (hasResults) {
    return adaptSnapshot(decodeZephyrSnapshot(payload));
  }
  throw new Error("zephyr-scanner payload did not include a valid snapshot");
}

export const fetchZephyrScannerReserves: AdapterFn = async (coin, config, signal, ctx) => {
  throwIfAborted(signal);
  const { url } = requireJsonInputFromConfig(config, "zephyr-scanner");
  // Response validation bypasses the transport cache. Share only the final
  // response and its verdict, never the intermediate stale body, across ZSD/ZYS.
  const { body, stale, retried } = await getCachedRequest(`zephyr-scanner:${url}`, async () => {
    let stale = false;
    const read = (retry: boolean) => fetchTextWithRetry(url, signal, 12_000, ctx, {
      headers: { Accept: "application/json", ...(retry ? { "Cache-Control": "no-cache" } : {}) },
      ...(retry ? { maxRetries: 0 } : {}),
      validateResponse: (response) => {
        const flag = response.headers.get("x-stale")?.trim().toLowerCase();
        stale = flag === "1" || flag === "true";
      },
    });
    let body = await read(false);
    const retried = stale;
    if (retried) {
      await sleepWithSignal(2_000, signal);
      body = await read(true);
    }
    return {
      value: { body: stale ? "" : body, stale, retried },
      cacheBytes: stale ? 64 : 2 * body.length + 64, basis: "declared-estimate",
    };
  }, ctx, false, signal);
  throwIfAborted(signal);
  if (stale) throw new Error("zephyr-scanner upstream reported x-stale");
  const payload = parseJson(body);
  if (!payload.ok) throw new Error("zephyr-scanner JSON parse failed");
  const parsed = ZephyrSnapshotPayloadSchema.safeParse(payload.value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`zephyr-scanner payload failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`);
  }
  const result = adaptZephyrScanner(parsed.data, coin.id);
  if (retried) {
    const timestamp = result.metadata?.sourceTimestamp;
    const newest = result.metadata?.newestSourceTimestamp;
    const now = ctx?.nowSec ?? Math.floor(Date.now() / 1_000);
    const { sourceAgeBudgetSec } = resolveLiveReserveSourceAgeBudget(
      config.scoring?.maxSourceAgeSec, getLiveReserveAdapterValidationPolicy(config.adapter)?.maxSourceAgeSec, LIVE_RESERVE_FRESHNESS_SEC,
    );
    if (timestamp == null || now - timestamp > sourceAgeBudgetSec
      || typeof newest !== "number" || newest > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
      throw new Error("zephyr-scanner retry failed source clock validation");
    }
  }
  return result;
};
