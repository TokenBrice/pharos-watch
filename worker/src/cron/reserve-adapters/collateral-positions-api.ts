import { z } from "zod";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../../lib/live-reserve-policy";
import { getFxReferenceTypeFromState, loadFxRateState } from "../../lib/fx-rate-state";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveInput, LiveReserveRedemptionOutputValuation, LiveReserveWarning } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { getCanonicalReserveAssetRisk } from "@shared/lib/reserve-asset-risk";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import { getCachedRequest } from "./request";
import {
  decimalNumberFromBigInt,
  fetchErc20Balance,
  fetchJsonWithRetry,
  fetchOnchainMulticall3,
  freshnessMetadataFromTimestamp,
  summarizeSourceTimestampsRequiringCoverage,
  normalizeSlices,
  parseBoundedDecimals,
  requireJsonInput,
  reserveDegradedWarning,
  sourceKeySlug,
  valueUsdFromBigIntPrice,
} from "./helpers";
import { decodeStrictAddressWord, decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { encodeAddress, encodeBalanceOfCallData, DECIMALS_SELECTOR } from "../../lib/evm-selectors";
import { rethrowIfAborted } from "../../lib/abort";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";

const BRIDGE_EUR_SELECTOR = "0x7439ae59";
const BRIDGE_DEURO_SELECTOR = "0xd395d24b";
const DEURO_IS_MINTER_SELECTOR = "0xaa271e1a";
const DEURO_OUTPUT_ASSET_KEY_BY_LABEL: Readonly<Record<string, string>> = {
  EURT: "asset:eurt",
  EURS: "eurs-stasis",
  VEUR: "asset:veur",
  EURC: "eurc-circle",
  EURR: "eurr-stablr",
  EUROP: "europ-schuman",
  EURI: "euri-banking-circle",
  EURE: "asset:eure-legacy-ethereum",
  EURA: "asset:eura",
};

const PositionDetailsEntrySchema = z.object({
  address: z.string(),
  name: z.string(),
  symbol: z.string(),
  decimals: z.number(),
  positions: z.array(z.object({
    closed: z.boolean().optional(),
    denied: z.boolean().optional(),
    start: z.number().optional(),
    // Keep amount fields lenient here so closed/denied rows are filtered first
    // and open rows preserve independent `unparseable-collateral-balance` (fatal)
    // vs `unparseable-minted-balance` (liability warning) behavior.
    collateralBalance: z.unknown().optional(),
    /** Frankencoin: minted ZCHF debt of this position, raw integer in zchfDecimals. */
    minted: z.unknown().optional(),
    /** Frankencoin: the ZCHF token this position mints. */
    zchf: z.string().nullish(),
    zchfDecimals: z.unknown().optional(),
    /** dEURO: outstanding principal (`Position.principal()`), raw integer in deuroDecimals. */
    principal: z.unknown().optional(),
    /** dEURO: outstanding interest (`Position.getInterest()`), raw integer in deuroDecimals. */
    interest: z.unknown().optional(),
    /** Position contract, which holds the collateral. */
    position: z.string().optional(),
    /** dEURO: the dEURO token this position mints. */
    deuro: z.string().nullish(),
    deuroDecimals: z.unknown().optional(),
  })),
});
type PositionDetailsEntry = z.output<typeof PositionDetailsEntrySchema>;

const PositionDetailsPayloadSchema = z.record(z.string(), PositionDetailsEntrySchema);
type PositionDetailsPayload = z.output<typeof PositionDetailsPayloadSchema>;

const PriceMappingPayloadSchema = z.record(z.string(), z.object({
  price: z.object({ usd: z.number().optional(), eur: z.number().optional() }).optional(),
  timestamp: z.number().optional(),
}));
type PriceMappingPayload = z.output<typeof PriceMappingPayloadSchema>;

type PositionsApiParams = LiveReserveAdapterParamsByKey["collateral-positions-api"];

interface ProtocolAssetConfig {
  risk: ReserveSlice["risk"];
  coinId?: string;
}

export type CollateralLiabilityPegKey = "peggedCHF" | "peggedEUR";

export interface CollateralLiabilityFxRate {
  rateUsd: number;
  fresh: boolean;
  sourceTimestamp?: number | null;
}

interface CollateralPositionsRedemptionOptions {
  sourceUrls?: string[];
  routeStatusReason?: string;
  basketWeights?: LiveReserveRedemptionOutputValuation["basketWeights"];
  telemetryDetails?: Record<string, unknown>;
  /** Block at which the position and bridge balances were read. */
  blockTimestamp?: number;
  /** Tokens held by StablecoinBridges, each backing the dEURO minted one for one against it. */
  bridgeHoldings?: { holdings: Array<{ label: string; usd: number }>; priceTimestamp: unknown };
  /** Live FX reference rates (`peggedCHF` / `peggedEUR`) used to value ZCHF/dEURO debt at par. */
  liabilityFxRates?: Partial<Record<CollateralLiabilityPegKey, CollateralLiabilityFxRate>>;
  /** Expected liability token contract address (Ethereum) for minted-token identity checks. */
  expectedLiabilityToken?: string;
}

interface BridgeBasketProbe {
  blockTimestamp: number;
  capacityEur: number;
  capacityUsd: number | null;
  eurUsdReference: number | null;
  basketWeights?: LiveReserveRedemptionOutputValuation["basketWeights"];
  outputValuation: LiveReserveRedemptionOutputValuation | null;
  /**
   * R1: a measured positive inventory that published no observed unit value
   * says why, so the withheld valuation reads as a named gap rather than an
   * omission.
   */
  outputValuationUnavailableReason: "output-tokens-unpriced" | "output-price-freshness" | "output-fx-unavailable" | null;
  bridgeInventories: Array<{
    label: string;
    bridgeAddress: string;
    tokenAddress: string;
    tokenDecimals: number;
    inventoryRaw: string;
    inventoryEur: number;
  }>;
}

/**
 * Protocol-specific assets used as collateral in Frankencoin / dEURO
 * that are too niche for the canonical risk map.
 */
const PROTOCOL_ASSET_CONFIG: Record<string, ProtocolAssetConfig> = {
  // Governance / participation shares
  FPS: { risk: "very-high" },
  WFPS: { risk: "very-high" },
  BOSS: { risk: "very-high" },
  // Stablecoins not in canonical map
  VCHF: { risk: "low" },
  CHFAU: { risk: "low" },
  YSYBOLD: { risk: "medium", coinId: "ybold-yearn" },
  // Wrapped BTC variants
  BBTC: { risk: "medium" },
  // Tokenized equities / RWA
  AAPLX: { risk: "high" },
  SPYON: { risk: "high" },
  GOOGLX: { risk: "high" },
  NVDAX: { risk: "high" },
  TSLAX: { risk: "high" },
  SPCXX: { risk: "high" },
  LENDS: { risk: "high" },
  REALU: { risk: "high" },
  DQTS: { risk: "high" },
  ESC: { risk: "high" },
  SGG: { risk: "high" },
  XAUH: { risk: "high" },
  WXAUH: { risk: "high" },
  // Asseto tokenized Partners Group infrastructure asset (DEC-20261228-26)
  "PGNGI+": { risk: "high" },
};

function getProtocolAssetConfig(symbol: string): ProtocolAssetConfig | null {
  return PROTOCOL_ASSET_CONFIG[symbol.toUpperCase()] ?? null;
}

function isKnownAsset(symbol: string): boolean {
  return getCanonicalReserveAssetRisk(symbol) !== null || getProtocolAssetConfig(symbol) !== null;
}

function inferRisk(symbol: string): ReserveSlice["risk"] {
  const canonicalRisk = getCanonicalReserveAssetRisk(symbol);
  if (canonicalRisk) return canonicalRisk;
  const protocolConfig = getProtocolAssetConfig(symbol);
  if (protocolConfig) return protocolConfig.risk;
  return "high";
}

function inferCoinId(symbol: string): string | undefined {
  const protocolCoinId = getProtocolAssetConfig(symbol)?.coinId;
  if (protocolCoinId) return protocolCoinId;
  const upper = symbol.toUpperCase();
  switch (upper) {
    case "USDC":
      return "usdc-circle";
    case "DAI":
      return "dai-makerdao";
    case "LUSD":
      return "lusd-liquity";
    case "ZCHF":
      return "zchf-frankencoin";
    case "CHFAU":
      return "chfau-allunity";
    case "PAXG":
      return "paxg-paxos";
    case "XAUT":
      return "xaut-tether";
    default:
      return undefined;
  }
}

function inferDepType(symbol: string): ReserveSlice["depType"] | undefined {
  // This adapter measures assets pledged to Frankencoin/dEURO loan positions
  // (Position.collateralBalance), never a serial claim on the collateral token.
  // The symbol table identifies that token; the position contract fixes its role.
  return inferCoinId(symbol) ? "collateral" : undefined;
}

function parseCollateralBalance(raw: unknown, decimals: number): bigint | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  if (parseBoundedDecimals(decimals) == null) return null;
  return BigInt(raw);
}

interface PositionLiability {
  raw: bigint;
  decimals: number;
  /** Minted-token address identifying the liability; absent leaves coverage incomplete. */
  token: string | undefined;
  /** Fiat FX reference peg key (`peggedCHF` for ZCHF, `peggedEUR` for dEURO). */
  pegKey: CollateralLiabilityPegKey;
}

/**
 * Reads one open position's outstanding minted-token liability. Frankencoin
 * rows carry `minted` in `zchfDecimals`. dEURO rows carry `principal` and
 * `interest` in `deuroDecimals`: the API reads `Position.principal()` and
 * `Position.getInterest()` live, and their sum is `Position.getDebt()`, the
 * full debt the position owes. The API reports `interest: "0"` when its own
 * interest read fails, which the payload cannot distinguish from zero accrual.
 * The protocol is chosen from which field family the row carries; a row with
 * both or neither family is unparseable rather than combined across different
 * debt semantics.
 */
function parsePositionLiability(position: PositionDetailsEntry["positions"][number]): PositionLiability | null {
  const hasDeuroFields = position.deuro !== undefined || position.deuroDecimals !== undefined ||
    position.principal !== undefined || position.interest !== undefined;
  const hasZchfFields = position.zchf !== undefined || position.zchfDecimals !== undefined ||
    position.minted !== undefined;
  if (hasDeuroFields === hasZchfFields) return null;
  if (hasDeuroFields) {
    const decimals = typeof position.deuroDecimals === "number" ? parseBoundedDecimals(position.deuroDecimals) : null;
    if (decimals == null) return null;
    const principal = parseCollateralBalance(position.principal, decimals);
    const interest = parseCollateralBalance(position.interest, decimals);
    if (principal == null || interest == null) return null;
    return { raw: principal + interest, decimals, token: position.deuro ?? undefined, pegKey: "peggedEUR" };
  }
  const decimals = typeof position.zchfDecimals === "number" ? parseBoundedDecimals(position.zchfDecimals) : null;
  const minted = decimals == null ? null : parseCollateralBalance(position.minted, decimals);
  if (decimals == null || minted == null) return null;
  return { raw: minted, decimals, token: position.zchf ?? undefined, pegKey: "peggedCHF" };
}

/**
 * The positions that count for collateral, debt and pinned balances alike. A proposed position cannot mint before its veto
 * period ends, so it backs nothing yet; one that reports debt counts, also when that debt cannot be read in full.
 */
function isActivePosition(position: PositionDetailsEntry["positions"][number], nowSec: number): boolean {
  if (position.closed || position.denied) return false;
  if (position.start === undefined || position.start <= nowSec) return true;
  const liability = parsePositionLiability(position);
  return liability ? liability.raw > 0n : [position.minted, position.principal, position.interest].some((debt) => debt !== undefined);
}

export function adaptCollateralPositions(
  details: PositionDetailsPayload,
  prices: PriceMappingPayload,
  otherThresholdPct = 2,
  immediateRedeemableUsd?: number | null,
  redemptionOptions: CollateralPositionsRedemptionOptions = {},
  nowSec = Math.floor(Date.now() / 1000),
): AdapterResult {
  const warnings: LiveReserveWarning[] = [];
  const values: Array<{
    name: string;
    usd: number;
    risk: ReserveSlice["risk"];
    sourceKey: string;
    coinId?: string;
    depType?: ReserveSlice["depType"];
    unknown?: boolean;
  }> = [];
  const missingPriceSymbols = new Set<string>();
  let unknownExposureUsd = 0;
  let activePositionCount = 0;
  const priceTimestamps: unknown[] = [];

  for (const entry of Object.values(details)) {
    let totalBalance = 0n;
    for (const [positionIndex, position] of entry.positions.entries()) {
      if (!isActivePosition(position, nowSec)) continue;
      const balance = parseCollateralBalance(position.collateralBalance, entry.decimals);
      if (balance == null) {
        throw new Error(
          `collateral-positions-api unparseable-collateral-balance: ${entry.symbol} position ${positionIndex}`,
        );
      }
      totalBalance += balance;
      if (balance > 0n) activePositionCount += 1;
    }

    if (totalBalance <= 0n) continue;

    const priceInfo = prices[entry.address.toLowerCase()];
    const usdPrice = priceInfo?.price?.usd;
    if (typeof usdPrice !== "number" || !Number.isFinite(usdPrice) || usdPrice <= 0) {
      missingPriceSymbols.add(entry.symbol);
      continue;
    }

    const usdValue = valueUsdFromBigIntPrice(totalBalance, entry.decimals, usdPrice);
    if (!Number.isFinite(usdValue)) {
      throw new Error(`collateral-positions-api invalid-collateral-valuation: ${entry.symbol}`);
    }
    priceTimestamps.push(priceInfo?.timestamp);
    // Anyone can open a position with one unit of a token. Under half a millionth of a dollar it is worth zero, but only at
    // a price that is dated like the others.
    if (usdValue === 0) continue;

    const risk = inferRisk(entry.symbol);
    const unknown = !isKnownAsset(entry.symbol);
    if (unknown) {
      warnings.push(reserveDegradedWarning(
        "unknown-asset",
        `Unmapped collateral symbol: ${entry.symbol} (inferred risk: ${risk})`,
      ));
      unknownExposureUsd += usdValue;
    }

    values.push({
      name: `${entry.symbol}${entry.name && entry.name !== entry.symbol ? ` (${entry.name})` : ""}`,
      usd: usdValue,
      risk,
      sourceKey: `collateral-positions-api:${sourceKeySlug(entry.symbol)}`,
      coinId: inferCoinId(entry.symbol),
      depType: inferDepType(entry.symbol),
      ...(unknown ? { unknown: true } : {}),
    });
  }

  if (missingPriceSymbols.size > 0) {
    throw new Error(
      `collateral-positions-api missing USD price(s) for active collateral: ${Array.from(missingPriceSymbols).join(", ")}`,
    );
  }

  let bridgeUsd = 0;
  for (const { label, usd } of redemptionOptions.bridgeHoldings?.holdings ?? []) {
    if (usd <= 0) continue;
    const assetKey = DEURO_OUTPUT_ASSET_KEY_BY_LABEL[label]!;
    bridgeUsd += usd;
    values.push({
      name: `${label} held by the ${label} bridge`,
      usd,
      risk: "low",
      sourceKey: `collateral-positions-api:bridge:${label.toLowerCase()}`,
      ...(assetKey.startsWith("asset:") ? {} : { coinId: assetKey, depType: "collateral" as const }),
    });
  }
  if (bridgeUsd > 0) priceTimestamps.push(redemptionOptions.bridgeHoldings!.priceTimestamp);
  // Balances read at a pinned block are no newer than that block.
  if (redemptionOptions.blockTimestamp !== undefined) priceTimestamps.push(redemptionOptions.blockTimestamp);

  const total = values.reduce((acc, value) => acc + value.usd, 0);
  if (!Number.isFinite(total)) throw new Error("collateral-positions-api invalid-collateral-total");
  if (total <= 0) return { slices: [] };

  // Liability side: each open position's outstanding ZCHF/dEURO debt, valued at
  // CHF/EUR FX reference par rather than the minted token's thin DEX quote (the
  // API's token market price stays diagnostic). Failing closed when the live FX
  // reference rate is missing or stale withholds the ratio rather than distorting
  // it with secondary-market premiums or discounts. Bridge holdings back an equal
  // amount of bridge-minted supply, so they count once on each side.
  let mintedUsd = bridgeUsd;
  let mintedCoverageComplete = true;
  let hasPositivePositionDebt = false;
  let liabilityFxAvailable = true;
  let debtPricesFresh = true;
  let missingLiabilityPegKey: CollateralLiabilityPegKey | undefined;
  let usedLiabilityFx: { pegKey: CollateralLiabilityPegKey; rateUsd: number; sourceTimestamp: number | null } | undefined;
  let liabilityMarketPriceUsd: number | undefined;
  const expectedTokenLower = redemptionOptions.expectedLiabilityToken?.toLowerCase();
  for (const entry of Object.values(details)) {
    for (const [positionIndex, position] of entry.positions.entries()) {
      if (!isActivePosition(position, nowSec)) continue;
      const liability = parsePositionLiability(position);
      if (liability == null) {
        mintedCoverageComplete = false;
        warnings.push(reserveDegradedWarning(
          "unparseable-minted-balance",
          `Unparseable ${entry.symbol} minted liability at position ${positionIndex}`,
        ));
        continue;
      }
      if (liability.raw <= 0n) continue;
      hasPositivePositionDebt = true;
      const tokenLower = liability.token?.toLowerCase();
      if (!tokenLower || (expectedTokenLower && tokenLower !== expectedTokenLower)) {
        mintedCoverageComplete = false;
        continue;
      }
      const marketPrice = prices[tokenLower]?.price?.usd;
      if (liabilityMarketPriceUsd == null && typeof marketPrice === "number" && Number.isFinite(marketPrice) && marketPrice > 0) {
        liabilityMarketPriceUsd = marketPrice;
      }
      const fx = redemptionOptions.liabilityFxRates?.[liability.pegKey];
      if (!fx || typeof fx.rateUsd !== "number" || !Number.isFinite(fx.rateUsd) || fx.rateUsd <= 0) {
        liabilityFxAvailable = false;
        missingLiabilityPegKey ??= liability.pegKey;
        continue;
      }
      if (!fx.fresh) {
        debtPricesFresh = false;
      }
      usedLiabilityFx ??= {
        pegKey: liability.pegKey,
        rateUsd: fx.rateUsd,
        sourceTimestamp: fx.sourceTimestamp ?? null,
      };
      const usd = valueUsdFromBigIntPrice(liability.raw, liability.decimals, fx.rateUsd);
      if (Number.isFinite(usd) && usd >= 0) {
        mintedUsd += usd;
      } else {
        mintedCoverageComplete = false;
      }
    }
  }
  if (!mintedCoverageComplete) {
    warnings.push(reserveDegradedWarning(
      "liability-coverage-incomplete",
      "One or more open positions lack a valid minted amount, debt decimals, or liability token identity",
    ));
  }
  if (hasPositivePositionDebt && !liabilityFxAvailable) {
    warnings.push(reserveDegradedWarning(
      "liability-fx-unavailable",
      `Live FX reference rate (${missingLiabilityPegKey}) unavailable for par liability valuation; collateralization ratio withheld`,
    ));
  } else if (hasPositivePositionDebt && !debtPricesFresh) {
    warnings.push(reserveDegradedWarning(
      "liability-price-freshness",
      `Live FX reference rate (${usedLiabilityFx?.pegKey ?? "FX"}) is stale or ahead of clock; collateralization ratio withheld`,
    ));
  }

  const knownValues = values.filter((value) => !value.unknown);
  const unknownValues = values.filter((value) => value.unknown);
  const major = knownValues.filter((value) => (value.usd / total) * 100 >= otherThresholdPct);
  const minor = knownValues.filter((value) => (value.usd / total) * 100 < otherThresholdPct);

  const slices = major.map((value) => ({
    sourceKey: value.sourceKey,
    name: value.name,
    pct: (value.usd / total) * 100,
    risk: value.risk,
    ...(value.coinId ? { coinId: value.coinId } : {}),
    ...(value.depType ? { depType: value.depType } : {}),
  }));

  if (minor.length > 0) {
    const otherUsd = minor.reduce((acc, value) => acc + value.usd, 0);
    const highestRisk = minor.some((value) => value.risk === "very-high")
      ? "very-high"
      : minor.some((value) => value.risk === "high")
        ? "high"
        : "medium";
    slices.push({
      sourceKey: "collateral-positions-api:other",
      name: "Other collateral",
      pct: (otherUsd / total) * 100,
      risk: highestRisk,
    });
  }

  if (unknownValues.length > 0) {
    slices.push({
      sourceKey: "collateral-positions-api:unknown",
      name: "Unknown assets",
      pct: (unknownExposureUsd / total) * 100,
      risk: "high",
    });
  }

  const timestampSummary = summarizeSourceTimestampsRequiringCoverage(priceTimestamps);
  // The oldest clock dates the mix, so a newer impossible one must be caught here.
  const collateralClockAhead = (timestampSummary.latestSourceTimestamp ?? 0) > nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC;
  if (collateralClockAhead) {
    warnings.push(reserveDegradedWarning(
      "collateral-price-clock-ahead", `A collateral price is dated more than ${MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC}s ahead`,
    ));
  }
  if (timestampSummary.untimestampedCount > 0) {
    warnings.push(reserveDegradedWarning("price-timestamp-coverage", "Only part of the active collateral price basket has source timestamps"));
  }
  const freshnessMeta = freshnessMetadataFromTimestamp(
    timestampSummary.untimestampedCount === 0 ? timestampSummary.sourceTimestamp : null,
    "position-price-timestamps",
    "One or more active collateral prices lack a valid source timestamp",
  );
  const liabilityDetails = hasPositivePositionDebt
    ? {
        liabilityValuation: "fx-reference-par" as const,
        ...(usedLiabilityFx
          ? {
              liabilityFxPegKey: usedLiabilityFx.pegKey,
              liabilityFxRateUsd: usedLiabilityFx.rateUsd,
              ...(usedLiabilityFx.sourceTimestamp != null
                ? { liabilityFxSourceTimestamp: usedLiabilityFx.sourceTimestamp }
                : {}),
            }
          : {}),
        ...(liabilityMarketPriceUsd != null ? { liabilityMarketPriceUsd } : {}),
      }
    : undefined;
  return {
    slices: normalizeSlices(slices),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      assetCount: values.length,
      collateralAssetCount: Object.keys(details).length,
      activePositionCount,
      missingPriceCount: missingPriceSymbols.size,
      unknownAssetCount: unknownValues.length,
      unknownExposurePct: total > 0 ? (unknownExposureUsd / total) * 100 : 0,
      totalReserveUsd: total,
      mintedCoverageComplete,
      debtPricesFresh,
      ...(mintedUsd > 0 && mintedCoverageComplete && liabilityFxAvailable && debtPricesFresh && !collateralClockAhead
        ? {
            totalLiabilitiesUsd: mintedUsd,
            collateralizationRatio: total / mintedUsd,
          }
        : {}),
      ...(immediateRedeemableUsd != null || redemptionOptions.basketWeights
        ? {
            redemption: {
              ...(immediateRedeemableUsd != null ? { capacityUsd: immediateRedeemableUsd } : {}),
              ...(redemptionOptions.basketWeights ? { basketWeights: redemptionOptions.basketWeights } : {}),
              capacityKind: "live-direct-bounded" as const,
              freshnessKind: "same-run-onchain" as const,
              routeStatus: "unknown" as const,
              routeStatusSource: "static-config" as const,
              ...(redemptionOptions.routeStatusReason
                ? { routeStatusReason: redemptionOptions.routeStatusReason }
                : {}),
              holderEligibility: "any-holder" as const,
              settlementDelaySec: 0,
              ...(redemptionOptions.sourceUrls ? { sourceUrls: redemptionOptions.sourceUrls } : {}),
              ...(redemptionOptions.telemetryDetails ?? {}),
            },
          }
        : {}),
      ...freshnessMeta,
      ...(liabilityDetails
        ? { details: { ...("details" in freshnessMeta ? freshnessMeta.details : {}), ...liabilityDetails } }
        : {}),
    },
  };
}

async function fetchBridgeBasketImmediateRedeemableUsd(
  basket: NonNullable<PositionsApiParams["redemptionBridgeBasket"]>,
  details: PositionDetailsPayload,
  prices: PriceMappingPayload,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<BridgeBasketProbe | null> {
  const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  // Re-read open positions beside the bridges: the API payload carries no block.
  const openPositions = Object.values(details).flatMap((entry) => entry.positions
    .filter((position) => isActivePosition(position, nowSec))
    .map((position) => ({ token: entry.address, position })));
  const positionCalls = openPositions.map(({ token, position }, index) => ({
    label: `position:${index}`,
    contract: token,
    data: position.position ? encodeBalanceOfCallData(position.position) : "0x",
  }));
  const calls = basket.bridges.flatMap((bridge, index) => {
    const label = `bridge:${index}`;
    return [
      { label: `${label}:underlying`, contract: bridge.bridgeAddress, data: BRIDGE_EUR_SELECTOR },
      { label: `${label}:deuro`, contract: bridge.bridgeAddress, data: BRIDGE_DEURO_SELECTOR },
      { label: `${label}:decimals`, contract: bridge.tokenAddress, data: DECIMALS_SELECTOR },
      {
        label: `${label}:inventory`,
        contract: bridge.tokenAddress,
        data: encodeBalanceOfCallData(bridge.bridgeAddress),
      },
      {
        label: `${label}:minter`,
        contract: basket.dEuroAddress,
        data: `${DEURO_IS_MINTER_SELECTOR}${encodeAddress(bridge.bridgeAddress)}`,
      },
    ];
  });

  try {
    const rpc = {
      chain: basket.chain, signal, rpcUrl: basket.rpcUrl, fallbackRpcUrl: basket.fallbackRpcUrl, timeoutMs: 12_000,
    };
    const plan = await pinnedBlockPlan({ ...rpc, ctx });
    const blockTimestamp = plan.observedBlock.timestamp;
    if (nowSec - blockTimestamp > LIVE_RESERVE_FRESHNESS_SEC || blockTimestamp > nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) return null;
    const results = await fetchOnchainMulticall3({ ...rpc, ctx: plan.ctx, calls: [...calls, ...positionCalls] });
    if (!results || results.some((result) => !result.success)) return null;

    const byLabel = new Map(results.map((result) => [result.label, result.returnData]));
    const collateralBalances = positionCalls.map(({ label }) => decodeUint256Word(byLabel.get(label)));
    if (collateralBalances.some((balance) => balance == null)) return null;
    // A failed probe must leave the API's balances, because its block date is lost with it.
    const admitBalances = () => openPositions.forEach(({ position }, index) => {
      position.collateralBalance = collateralBalances[index]!.toString();
    });
    const bridgeInventories: BridgeBasketProbe["bridgeInventories"] = [];
    let capacityEur = 0;

    for (const [index, bridge] of basket.bridges.entries()) {
      const label = `bridge:${index}`;
      const underlying = decodeStrictAddressWord(byLabel.get(`${label}:underlying`));
      const dEuro = decodeStrictAddressWord(byLabel.get(`${label}:deuro`));
      const decimals = decodeUint256Word(byLabel.get(`${label}:decimals`));
      const inventoryRaw = decodeUint256Word(byLabel.get(`${label}:inventory`));
      const isMinter = decodeStrictBoolWord(byLabel.get(`${label}:minter`));
      if (
        underlying !== bridge.tokenAddress.toLowerCase()
        || dEuro !== basket.dEuroAddress.toLowerCase()
        || decimals !== BigInt(bridge.tokenDecimals)
        || inventoryRaw == null
        || isMinter !== true
      ) {
        return null;
      }

      const inventoryEur = decimalNumberFromBigInt(inventoryRaw, bridge.tokenDecimals);
      if (!Number.isFinite(inventoryEur) || inventoryEur < 0) return null;
      capacityEur += inventoryEur;
      bridgeInventories.push({
        label: bridge.label,
        bridgeAddress: bridge.bridgeAddress,
        tokenAddress: bridge.tokenAddress,
        tokenDecimals: bridge.tokenDecimals,
        inventoryRaw: inventoryRaw.toString(),
        inventoryEur,
      });
    }

    // Face amounts are observed on-chain. Keep every bridge, including empty
    // ones, even when the price feed cannot value the positive inventory.
    const basketWeights = capacityEur > 0 ? bridgeInventories.map((inventory) => ({
      assetId: DEURO_OUTPUT_ASSET_KEY_BY_LABEL[inventory.label]!,
      weight: inventory.inventoryEur / capacityEur,
    })) : undefined;
    if (basketWeights?.some(({ assetId }) => !assetId)) return null;

    const fx = prices[basket.eurUsdPriceAddress.toLowerCase()]?.price;
    const eurUsdReference = fx?.usd != null && fx?.eur != null && fx.usd > 0 && fx.eur > 0
      ? fx.usd / fx.eur
      : null;
    if (eurUsdReference == null || !Number.isFinite(eurUsdReference) || eurUsdReference <= 0) {
      admitBalances();
      return {
        blockTimestamp, capacityEur, capacityUsd: capacityEur === 0 ? 0 : null, eurUsdReference: null,
        basketWeights, bridgeInventories, outputValuation: null,
        outputValuationUnavailableReason: basketWeights ? "output-fx-unavailable" : null,
      };
    }

    // R1: the observed basket unit value must come from pricing each weighted
    // output token, never from the EUR/USD reference. That reference is the peg
    // *expectation* for a Euro stablecoin; reusing it as the observed value
    // pins observed === expected, so the output haircut is always zero and an
    // impaired member is scored at par. When any member is unpriced the whole
    // valuation is withheld with a named reason instead (the priced legs alone
    // cannot value the basket).
    const weightedInventories = bridgeInventories.filter((inventory) => inventory.inventoryEur > 0);
    const outputUsdPrices = weightedInventories.map(
      (inventory) => prices[inventory.tokenAddress.toLowerCase()]?.price?.usd,
    );
    const outputsPriced = outputUsdPrices.every(
      (usdPrice) => typeof usdPrice === "number" && Number.isFinite(usdPrice) && usdPrice > 0,
    );
    const valuationTimestamps = summarizeSourceTimestampsRequiringCoverage([
      prices[basket.eurUsdPriceAddress.toLowerCase()]?.timestamp,
      ...weightedInventories.map((inventory) => prices[inventory.tokenAddress.toLowerCase()]?.timestamp),
    ]);
    const pricesFresh = valuationTimestamps.untimestampedCount === 0
      && valuationTimestamps.sourceTimestamp != null
      && valuationTimestamps.latestSourceTimestamp != null
      && nowSec - valuationTimestamps.sourceTimestamp <= LIVE_RESERVE_FRESHNESS_SEC
      && valuationTimestamps.latestSourceTimestamp <= nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC;
    const observedUnitValueUsd =
      capacityEur > 0 && outputsPriced && pricesFresh
        ? weightedInventories.reduce(
            (sum, inventory, index) =>
              sum + (inventory.inventoryEur / capacityEur) * outputUsdPrices[index]!,
            0,
          )
        : null;
    // Prefer the market value of the measured inventory; only a basket that
    // cannot be priced falls back to the nominal FX conversion of its face
    // amount, and that fallback never carries an observed valuation.
    const capacityUsd = capacityEur * (observedUnitValueUsd ?? eurUsdReference);
    if (!Number.isFinite(capacityUsd) || capacityUsd < 0) return null;
    const outputValuation =
      observedUnitValueUsd != null && basketWeights
        ? {
            sourceId: `collateral-positions-api:deuro-bridge-basket:${basket.eurUsdPriceAddress.toLowerCase()}`,
            observedAt: Math.min(blockTimestamp, valuationTimestamps.sourceTimestamp!),
            unitValueUsd: observedUnitValueUsd,
            expectedUnitValueUsd: eurUsdReference,
            basketWeights,
          }
        : null;
    admitBalances();
    return {
      blockTimestamp,
      capacityEur,
      capacityUsd,
      eurUsdReference,
      basketWeights,
      outputValuation,
      outputValuationUnavailableReason:
        capacityEur > 0 && outputValuation == null
          ? outputsPriced ? "output-price-freshness" : "output-tokens-unpriced"
          : null,
      bridgeInventories,
    };
  } catch (error) {
    rethrowIfAborted(error, signal);
    return null;
  }
}

async function fetchBridgeImmediateRedeemableUsd(
  bridge: NonNullable<PositionsApiParams["redemptionBridge"]>,
  prices: PriceMappingPayload,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<{ usd: number; timestamp?: number } | null> {
  const onchainInput: LiveReserveInput = {
    kind: "onchain-evm",
    chain: bridge.chain,
    rpcMode: bridge.rpcMode,
  };

  const balance = await fetchErc20Balance(
    onchainInput,
    bridge.tokenAddress,
    bridge.holder,
    signal,
    ctx,
    bridge.rpcUrl,
    bridge.fallbackRpcUrl,
  );

  if (balance == null) return null;
  if (balance === 0n) return { usd: 0 };

  const priceInfo = prices[(bridge.priceAddress ?? bridge.tokenAddress).toLowerCase()];
  const usdPrice = priceInfo?.price?.usd;
  if (typeof usdPrice !== "number" || usdPrice <= 0) return null;

  const { sourceTimestamp } = summarizeSourceTimestampsRequiringCoverage([priceInfo?.timestamp]);
  const now = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  if (sourceTimestamp == null || now - sourceTimestamp > LIVE_RESERVE_FRESHNESS_SEC
    || sourceTimestamp > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) return null;
  const usdValue = valueUsdFromBigIntPrice(balance, bridge.tokenDecimals, usdPrice);
  return Number.isFinite(usdValue) && usdValue > 0 ? { usd: usdValue, timestamp: sourceTimestamp } : null;
}

async function loadCollateralLiabilityFxRates(
  pegCurrency: string | undefined,
  nowSec: number,
  ctx?: AdapterContext,
): Promise<Partial<Record<CollateralLiabilityPegKey, CollateralLiabilityFxRate>> | undefined> {
  if (!ctx?.db || (pegCurrency !== "CHF" && pegCurrency !== "EUR")) return undefined;
  const pegKey: CollateralLiabilityPegKey = pegCurrency === "CHF" ? "peggedCHF" : "peggedEUR";
  const fxState = await getCachedRequest("collateral-positions-api:fx-rate-state", async () => {
    const value = await loadFxRateState(ctx.db!);
    return { value, cacheBytes: value ? 1_024 : 0, basis: "declared-estimate" as const };
  }, ctx);
  const rate = fxState?.rates[pegKey];
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return undefined;
  const refType = getFxReferenceTypeFromState(fxState, pegKey, LIVE_RESERVE_FRESHNESS_SEC, nowSec);
  const sourceTimestamp = fxState?.sourceUpdatedAtByPeg[pegKey] ?? null;
  const fresh = refType === "fresh" && (sourceTimestamp == null || sourceTimestamp <= nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC);
  return { [pegKey]: { rateUsd: rate, fresh, sourceTimestamp } };
}

export const fetchCollateralPositionsApiReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireJsonInput(config.inputs.primary, "collateral-positions-api");
  const params = parseLiveReserveAdapterParams("collateral-positions-api", config.params);
  const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1000);

  const timeout = 12_000;
  const [rawDetails, rawPrices, liabilityFxRates] = await Promise.all([
    fetchJsonWithRetry<unknown>(input.url, signal, timeout, ctx),
    fetchJsonWithRetry<unknown>(params.pricesUrl, signal, timeout, ctx),
    loadCollateralLiabilityFxRates(coin.flags.pegCurrency, nowSec, ctx),
  ]);
  const details = PositionDetailsPayloadSchema.safeParse(rawDetails);
  if (!details.success) {
    throw new Error(`collateral-positions-api positions payload failed schema validation: ${details.error.issues[0]?.message}`);
  }
  const prices = PriceMappingPayloadSchema.safeParse(rawPrices);
  if (!prices.success) {
    throw new Error(`collateral-positions-api prices payload failed schema validation: ${prices.error.issues[0]?.message}`);
  }

  const immediateRedeemableUsd = params.redemptionBridge
    ? await fetchBridgeImmediateRedeemableUsd(params.redemptionBridge, prices.data, signal, ctx)
    : null;
  const bridgeBasketProbe = params.redemptionBridgeBasket
    ? await fetchBridgeBasketImmediateRedeemableUsd(params.redemptionBridgeBasket, details.data, prices.data, signal, ctx)
    : null;
  const { bridgeInventories, eurUsdReference } = bridgeBasketProbe ?? {};
  const fxTimestamp = summarizeSourceTimestampsRequiringCoverage([
    prices.data[params.redemptionBridgeBasket?.eurUsdPriceAddress.toLowerCase() ?? ""]?.timestamp,
  ]).sourceTimestamp;
  const fxClockValid = fxTimestamp != null &&
    fxTimestamp <= nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC;
  // Bridge tokens are euro stablecoins taken at face value, so face times EUR/USD values them.
  const bridgeHoldings = params.redemptionBridgeBasket && bridgeInventories && eurUsdReference != null && fxClockValid
    ? {
        holdings: bridgeInventories.map(({ label, inventoryEur }) => ({ label, usd: inventoryEur * eurUsdReference })),
        priceTimestamp: fxTimestamp,
      }
    : undefined;
  const redemptionCapacityUsd = bridgeBasketProbe?.capacityUsd ?? immediateRedeemableUsd?.usd;
  const expectedLiabilityToken = params.redemptionBridgeBasket?.dEuroAddress
    ?? coin.contracts?.find((contract) => contract.chain === "ethereum")?.address;
  const liabilityOptions = {
    ...(liabilityFxRates ? { liabilityFxRates } : {}),
    ...(expectedLiabilityToken ? { expectedLiabilityToken } : {}),
  };

  const result = adaptCollateralPositions(
    details.data,
    prices.data,
    params.otherThresholdPct ?? 2,
    redemptionCapacityUsd,
    params.redemptionBridgeBasket && bridgeBasketProbe
      ? {
          ...liabilityOptions,
          blockTimestamp: bridgeBasketProbe.blockTimestamp,
          bridgeHoldings,
          sourceUrls: params.redemptionBridgeBasket.sourceUrls,
          basketWeights: bridgeBasketProbe.basketWeights,
          routeStatusReason: bridgeBasketProbe.capacityEur > 0
            ? `All ${bridgeBasketProbe.bridgeInventories.length} configured StablecoinBridge identities passed; summed idle inventory is ${bridgeBasketProbe.capacityEur} EUR`
            : `All ${bridgeBasketProbe.bridgeInventories.length} configured StablecoinBridge identities passed, but summed idle inventory is zero`,
          telemetryDetails: {
            executionChain: params.redemptionBridgeBasket.chain,
            capacityValueBasis: bridgeBasketProbe.outputValuation ? "valued-output" : "gross-input",
            capacityEur: bridgeBasketProbe.capacityEur,
            eurUsdReference: bridgeBasketProbe.eurUsdReference,
            eurUsdReferenceSource: params.redemptionBridgeBasket.eurUsdPriceAddress,
            ...(bridgeBasketProbe.outputValuation
              ? { outputValuation: bridgeBasketProbe.outputValuation }
              : bridgeBasketProbe.outputValuationUnavailableReason
              ? { outputValuationUnavailableReason: bridgeBasketProbe.outputValuationUnavailableReason }
              : {}),
            bridgeInventories: bridgeBasketProbe.bridgeInventories,
          },
        }
      : params.redemptionBridge
      ? {
          ...liabilityOptions,
          sourceUrls: [input.url, params.pricesUrl],
          telemetryDetails: immediateRedeemableUsd?.timestamp != null
            ? { freshnessKind: "verified-source-timestamp", sourceTimestamp: immediateRedeemableUsd.timestamp }
            : {},
        }
      : liabilityOptions,
    nowSec,
  );
  return params.redemptionBridgeBasket && !bridgeHoldings
    ? {
        ...result,
        warnings: [...(result.warnings ?? []), reserveDegradedWarning(
          "bridge-holdings-unavailable",
          "Bridge holdings could not be read or valued; the mix covers loan positions only",
        )],
      }
    : result;
};
