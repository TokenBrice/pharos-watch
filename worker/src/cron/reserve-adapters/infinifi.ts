import { z } from "zod";

import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import type { AdapterFn, AdapterContext } from "./types";
import { PAUSED_SELECTOR, encodeUint256 } from "../../lib/evm-selectors";
import { getPublicRpcUrl } from "../../lib/public-rpc-registry";
import { rethrowIfAborted } from "../../lib/abort";
import {
  buildRedemptionSnapshotMetadata,
  buildUnknownExposureWarning,
  catchAndWarn,
  decimalNumberFromBigInt,
  fetchJsonWithRetry,
  fetchOnchainMulticall3,
  normalizeSlices,
  parseTimestampLikeToUnixSeconds,
  reconcileRowsWithSourceTotal,
  requireJsonInputFromConfig,
  reserveInfoWarning,
  SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT,
  sourceKeySlug,
  unverifiedFreshnessMetadata,
  verifiedFreshnessMetadata,
} from "./helpers";
import { decodeStrictAddressWord, decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import {
  addressObservation,
  boolObservation,
  customObservation,
  executeEvmObservationPlan,
  indexMulticallData,
  uint256Observation,
} from "../../lib/reserve-observation/evm-observation-plan";
import { cefiPositionMeta, wrapperAssetMeta } from "./wrapper-assets";

const infiniFiFarmSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  assetsNormalized: z.number().finite().nonnegative(),
  type: z.enum(["LIQUID", "ILLIQUID", "PROTOCOL"]),
  underlyingAssetSymbol: z.string().min(1).optional(),
});

const infiniFiProtocolDataSchema = z.object({
  code: z.literal("OK"),
  data: z.object({
    stats: z.object({
      asset: z.object({
        totalTVLAssetNormalized: z.number().finite().nonnegative(),
        totalLiquidAssetNormalized: z.number().finite().nonnegative().optional(),
        totalIlliquidAssetNormalized: z.number().finite().nonnegative().optional(),
        pendingRedemptionsAssetNormalized: z.number().finite().nonnegative().optional(),
      }),
      staked: z.object({
        exchangeRateNormalized: z.number().finite().nonnegative().optional(),
      }).optional(),
      receipt: z.object({
        totalSupplyNormalized: z.number().finite().nonnegative().optional(),
      }).optional(),
    }),
    /** Pre-2026-08 payload shape; the live feed nests receipt under `stats`. */
    receipt: z.object({
      totalSupplyNormalized: z.number().finite().nonnegative().optional(),
    }).optional(),
    farms: z.array(infiniFiFarmSchema),
  }),
});

export type InfiniFiProtocolData = Omit<z.output<typeof infiniFiProtocolDataSchema>, "code"> & {
  code: string;
};

function readReceiptSupply(payload: InfiniFiProtocolData): number | undefined {
  return payload.data.stats.receipt?.totalSupplyNormalized ?? payload.data.receipt?.totalSupplyNormalized;
}

export interface InfiniFiRateHistoryResponse {
  code: string;
  data?: {
    dataPoints?: unknown;
  };
}

// Only the envelope is pinned here: resolveInfiniFiFreshness validates each
// point field-wise so one malformed point never discards a usable newest one.
const infiniFiRateHistorySchema = z.object({
  code: z.string(),
  data: z.object({ dataPoints: z.array(z.unknown()) }).optional(),
});

function parseInfiniFiRateHistory(raw: unknown): InfiniFiRateHistoryResponse {
  const parsed = infiniFiRateHistorySchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `infinifi rate-history probe failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`,
    );
  }
  return parsed.data;
}

interface FarmRiskConfig {
  risk: ReserveSlice["risk"];
  coinId?: string;
  depType?: ReserveSlice["depType"];
  blacklistable?: boolean;
}

const FARM_RISK_MAP: Record<string, FarmRiskConfig> = {
  "fasanara-mfone":          { risk: "high", ...cefiPositionMeta(), coinId: "mf-one-midas", depType: "collateral" },
  "jet-stream":              { risk: "high" },
  "fasanara-rwa-farm":       { risk: "high", ...cefiPositionMeta() },
  "fasanara-gdaf":           { risk: "high", ...cefiPositionMeta(), coinId: "mglobal-midas-fasanara", depType: "collateral" },
  "falconx-farm":            { risk: "high", ...cefiPositionMeta() },
  "morpho-v2-sentora-pyusd": { risk: "high", ...wrapperAssetMeta("pyusd") },
  "maple-farm-institutional": { risk: "high", ...cefiPositionMeta() },
  "maple-farm-syrup":        { risk: "high", ...wrapperAssetMeta("usdc") },
  "spark-sUSDC-refcode":     { risk: "low", ...wrapperAssetMeta("usdc") },
  "fluid-fUSDC":             { risk: "low", ...wrapperAssetMeta("usdc") },
  "aavev3":                  { risk: "low", ...wrapperAssetMeta("usdc") },
  "monad-aavev3":            { risk: "medium", ...wrapperAssetMeta("usdc") },
  "aavev3-horizon-usdc":     { risk: "low", ...wrapperAssetMeta("usdc") },
  "aavev3-rlusd-farm":       { risk: "low", ...wrapperAssetMeta("usdc") },
  "aave-v4-usdg":            { risk: "low" },
  "euler-sentora-usdc":      { risk: "low", ...wrapperAssetMeta("usdc") },
  "morpho-steakUSDCinfinifi": { risk: "medium", ...wrapperAssetMeta("usdc") },
  "morpho-v2-august-usdc":    { risk: "medium", ...wrapperAssetMeta("usdc") },
  "morpho-v2-rockawayx-usdc": { risk: "medium", ...wrapperAssetMeta("usdc") },
  "base-morpho-steakhouse-prime": { risk: "medium", ...wrapperAssetMeta("usdc") },
  "capfarm":                 { risk: "medium", coinId: "stcusd-cap", depType: "collateral" },
  SwapFarm:                  { risk: "low" },
  "tokemak-autoUSD":         { risk: "medium" },
  "tokemak-auto-infinifiUSD": { risk: "medium" },
  "gauntlet-alpha-farm":     { risk: "medium" },
  "reservoir-wsrUSD":        { risk: "medium" },
  "sGHO":                    { risk: "medium", coinId: "sgho-aave", depType: "collateral" },
  "liquid-cap":              { risk: "medium", coinId: "stcusd-cap", depType: "collateral" },
  "cowswap-fxSave":          { risk: "medium", coinId: "fxsave-f-x-protocol", depType: "collateral" },
  "pendle-v3-PT-apxUSD-18JUN2026": { risk: "high", coinId: "apxusd-apyx", depType: "collateral" },
  "pendle-v3-PT-apyUSD-18JUN2026": { risk: "high", coinId: "apyusd-apyx", depType: "collateral" },
  "pendle-v3-PT-reUSD-10DEC2026": { risk: "high", coinId: "reusd-re-protocol", depType: "collateral" },
  "new-silver-junior":       { risk: "high", ...cefiPositionMeta() },
  // Senior tranche of the same New Silver private residential-credit facility
  // as new-silver-junior; less loss-absorbing but the same off-chain lender.
  "new-silver-senior":       { risk: "high", ...cefiPositionMeta() },
  // "BASE Liquidity Farm" (Outland): USDC-denominated managed liquidity on
  // Base with no published strategy identity — reviewed 2026-08-27 at $3 of
  // exposure; stays high risk with no dependency link until the strategy is
  // publicly documented.
  "base-outland-farm":       { risk: "high" },
  "morpho-v2-sentora-prime": { risk: "high", coinId: "pyusd-paypal", depType: "collateral" },
  // STRCx is Backed Assets' tokenized wrapper of Strategy's STRC perpetual
  // preferred stock — an off-chain security held in centralized custody whose
  // quasi-peg has already broken twice (to ~$90 in Nov 2025 and ~$93 in Feb
  // 2026), dragging STRC-backed synthetics like apxUSD/sUSDat well below $1.
  "strcx":                   { risk: "high", ...cefiPositionMeta() },
  // Reviewed 2026-12-10 after these five farms (12.45% of reserves) degraded
  // the snapshot. agora-ausd is the LIQUID USDC->AUSD swap leg holding Agora
  // AUSD on Ethereum.
  "agora-ausd":              { risk: "low", ...wrapperAssetMeta("ausd") },
  // IPOR Fusion "Tokenized Stocks Yield" basis trade on Base: tokenized
  // equities in centralized custody carried in Aave plus a Hyperliquid short.
  "base-tau-tokenized":      { risk: "high", ...cefiPositionMeta() },
  // Credi (Phoenix Labs) off-chain UK B2B invoice and card-receivable credit
  // through an RWA escrow farm, the same class as new-silver-junior.
  "credi-vault":             { risk: "high", ...cefiPositionMeta() },
  // pAlpha, Pharos Network's (an unrelated L1 namesake) RWA vault: emerging
  // market consumer credit plus a T-bill fund behind an escrow with a lockup.
  "pharos-alpha":            { risk: "high", ...cefiPositionMeta() },
  // Yearn V3 allocator lending USDC to a Flex CDP market whose collateral is
  // infiniFi's own siUSD: reflexive, so no USDC link and high risk.
  "yearn-flex-usdc":         { risk: "high" },
  // Reviewed 2026-12-24 after these two farms (11.36% of reserves) degraded the
  // snapshot. The Mezzanine vault borrows stablecoins against OnRe ONyc on
  // Morpho and Kamino; its senior tranche is a leveraged claim, not ONyc itself,
  // so it carries no dependency link. The PT pays out in stcUSD at maturity.
  "mezzanine-onre-optimizer-senior": { risk: "high" },
  "pendle-v3-PT-stcUSD-18MAR2027": { risk: "high", coinId: "stcusd-cap", depType: "collateral" },
};

// The protocol /data payload exposes no timestamp of its own. The transparency
// dashboard's siUSD rate-history series is written by the same backend
// snapshotter on a 2-hour cadence; its latest point timestamps that snapshot,
// and matching its value against the live staked exchange rate ties the
// timestamp to the reserve state we are reporting. History values are rounded
// to 4 decimals, so ±5e-5 is the rounding envelope. The newest point can be up
// to ~2.4h behind the live rate (~1.6e-5 of yield per 2h cadence), so 6e-5
// degraded healthy runs; 8e-5 admits rounding plus one full snapshot cadence
// of drift while rejecting the multi-day drift (2.45d at the previous 5e-4) a
// monotone yield accumulator can accumulate unnoticed.
const INFINIFI_RATE_HISTORY_PATH = "/api/protocol/rate-history/siUSD?daysAgo=7";
const RATE_CROSS_CHECK_TOLERANCE = 8e-5;
const RATE_HISTORY_PROBE_TIMEOUT_MS = 6_000;

export function resolveInfiniFiFreshness(
  payload: InfiniFiProtocolData,
  rateHistory: InfiniFiRateHistoryResponse | null,
):
  | { sourceTimestamp: number; freshnessMode: "verified" }
  | { freshnessMode: "unverified"; details: { freshnessSource: string; freshnessReason: string } } {
  const points = rateHistory?.code === "OK" && Array.isArray(rateHistory.data?.dataPoints)
    ? rateHistory.data.dataPoints as unknown[]
    : [];
  let latest: { time: number; value: number } | null = null;
  let conflictingLatest = false;
  for (const point of points) {
    if (
      point != null
      && typeof point === "object"
      && "time" in point
      && "value" in point
      && typeof point.time === "number" && Number.isFinite(point.time)
      && typeof point.value === "number" && Number.isFinite(point.value)
    ) {
      const time = parseTimestampLikeToUnixSeconds(point.time);
      if (time == null) continue;
      if (latest == null || time > latest.time) {
        latest = { time, value: point.value };
        conflictingLatest = false;
      } else if (time === latest.time && point.value !== latest.value) {
        conflictingLatest = true;
      }
    }
  }
  if (latest == null) {
    return unverifiedFreshnessMetadata(
      "protocol-stats-api",
      "InfiniFi protocol stats payload does not expose a trustworthy source timestamp",
    );
  }
  if (conflictingLatest) {
    return unverifiedFreshnessMetadata(
      "protocol-stats-api",
      "InfiniFi siUSD rate-history newest timestamp has conflicting exchange rates",
    );
  }

  const liveRate = payload.data.stats.staked?.exchangeRateNormalized;
  if (
    typeof liveRate !== "number"
    || !Number.isFinite(liveRate)
    || Math.abs(liveRate - latest.value) > RATE_CROSS_CHECK_TOLERANCE
  ) {
    return unverifiedFreshnessMetadata(
      "protocol-stats-api",
      "InfiniFi siUSD rate-history freshness probe diverged from the live staked exchange rate",
    );
  }

  return verifiedFreshnessMetadata(latest.time);
}

export interface AdaptInfiniFiResult {
  slices: ReserveSlice[];
  /** Farm names not found in FARM_RISK_MAP (for operator awareness). */
  unknownFarms: string[];
  unknownExposurePct: number;
  sourceTotalGapPct: number;
  excludedProtocolFarms: string[];
  activeFarmCount: number;
  supplyUsd?: number;
  /** Fatal when the farm rows materially exceed the source TVL; the attempt must not publish. */
  rowsExceedTotalWarning?: LiveReserveWarning;
}

/** Convert raw InfiniFi protocol data to ReserveSlice[]. Pure function — no I/O. */
export function adaptInfiniFi(payload: InfiniFiProtocolData): AdaptInfiniFiResult {
  const tvl = payload.data.stats.asset.totalTVLAssetNormalized;
  if (!tvl || tvl <= 0) {
    return {
      slices: [],
      unknownFarms: [],
      unknownExposurePct: 0,
      sourceTotalGapPct: 0,
      excludedProtocolFarms: [],
      activeFarmCount: 0,
      ...(readReceiptSupply(payload) != null ? { supplyUsd: readReceiptSupply(payload) } : {}),
    };
  }

  const activeFarms = payload.data.farms.filter(
    (f) => f.type !== "PROTOCOL" && f.assetsNormalized > 0,
  );
  const excludedProtocolFarms = payload.data.farms.filter(
    (f) => f.type === "PROTOCOL" && f.assetsNormalized > 0,
  );
  const activeFarmTotal = activeFarms.reduce((sum, farm) => sum + farm.assetsNormalized, 0);
  // PROTOCOL farms sit inside the TVL without a row of their own, so every farm
  // row reconciles against it. Rows are schema-bound non-negative and zero rows
  // add nothing, so this sum is already the signed row sum.
  const { rowsExceedTotalWarning } = reconcileRowsWithSourceTotal({
    rowTotalUsd: excludedProtocolFarms.reduce((sum, farm) => sum + farm.assetsNormalized, activeFarmTotal),
    sourceTotalUsd: tvl,
    exceedsMessage: "InfiniFi farm rows exceed totalTVLAssetNormalized",
  });
  // The explicit gap is measured against the emitted active rows, so it carries
  // the PROTOCOL farm exposure. The active rows are a subset of the reconciled
  // rows, so clamping here only absorbs in-tolerance drift. A withheld attempt
  // shares its rows over their own sum, because the sync core rejects malformed
  // slices before it reads fatal warnings; those slices never publish.
  const sourceTotalGapUsd = rowsExceedTotalWarning ? 0 : Math.max(0, tvl - activeFarmTotal);
  const sourceTotalGapPct = (sourceTotalGapUsd / tvl) * 100;
  const shareBasisUsd = rowsExceedTotalWarning ? activeFarmTotal : tvl;

  const unknownFarms: string[] = [];
  let unknownExposurePct = 0;

  const rawSlices: ReserveSlice[] = [];

  for (const f of activeFarms) {
    const pct = (f.assetsNormalized / shareBasisUsd) * 100;
    const config = Object.hasOwn(FARM_RISK_MAP, f.name) ? FARM_RISK_MAP[f.name] : undefined;
    if (!config) {
      unknownFarms.push(f.name);
      unknownExposurePct += pct;
    }
    const risk: ReserveSlice["risk"] = config?.risk
      ?? (f.type === "LIQUID" ? "low" : "medium");
    rawSlices.push({
      sourceKey: `infinifi:${sourceKeySlug(f.name)}`,
      name: f.label,
      pct,
      risk,
      ...(config?.coinId ? { coinId: config.coinId } : {}),
      ...(config?.depType ? { depType: config.depType } : {}),
      ...(config?.blacklistable != null ? { blacklistable: config.blacklistable } : {}),
    } satisfies ReserveSlice);
  }

  if (sourceTotalGapPct > SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT) {
    // The published gap slice is unknown exposure except for the named
    // PROTOCOL farm rows it carries; count the unattributed remainder once.
    const excludedProtocolUsd = excludedProtocolFarms.reduce((sum, farm) => sum + farm.assetsNormalized, 0);
    unknownExposurePct += (Math.max(0, sourceTotalGapUsd - excludedProtocolUsd) / tvl) * 100;
    rawSlices.push({
      sourceKey: "infinifi:tvl-gap",
      name: excludedProtocolFarms.length > 0
        ? "InfiniFi protocol-level reserve positions"
        : "Unmapped InfiniFi TVL gap",
      pct: sourceTotalGapPct,
      risk: "high",
    });
  }

  return {
    slices: normalizeSlices(rawSlices, null),
    unknownFarms,
    unknownExposurePct,
    sourceTotalGapPct,
    excludedProtocolFarms: excludedProtocolFarms.map((farm) => farm.name).sort(),
    activeFarmCount: activeFarms.length,
    ...(readReceiptSupply(payload) != null ? { supplyUsd: readReceiptSupply(payload) } : {}),
    ...(rowsExceedTotalWarning ? { rowsExceedTotalWarning } : {}),
  };
}

// The redemption route is Gateway.redeem() -> RedeemController.redeem(). The
// controller's own USDC balance is dust (~$0.0007) because BeforeRedeemHook
// unwinds farms into it inside the same transaction. The hook walks its own
// farms(i) list, which is shorter than the issuer's LIQUID label: on 2026-12-24
// the RockawayX vault (LIQUID, 2.0M) was not in it. So capacity is the
// controller's liquidity plus the liquidity() of each listed, unpaused farm.
export const INFINIFI_GATEWAY = "0x3f04b65ddbd87f9ce0a2e7eb24d80e7fb87625b5";
export const INFINIFI_RECEIPT_TOKEN = "0x48f9e38f3070ad8945dfeae3fa70987722e3d89c"; // iUSD
const INFINIFI_ASSET_TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"; // USDC
export const INFINIFI_RECEIPT_DECIMALS = 18;
const INFINIFI_ASSET_DECIMALS = 6;
const ROUTE_PROBE_TIMEOUT_MS = 10_000;

const GATEWAY_REDEEM_CONTROLLER_CALLDATA =
  "0xbf40fac10000000000000000000000000000000000000000000000000000000000000020"
  + "000000000000000000000000000000000000000000000000000000000000001072656465656d436f6e74726f6c6c657200000000000000000000000000000000";
export const GATEWAY_YIELD_SHARING_CALLDATA =
  "0xbf40fac10000000000000000000000000000000000000000000000000000000000000020"
  + "000000000000000000000000000000000000000000000000000000000000000c7969656c6453686172696e670000000000000000000000000000000000000000";
export const GATEWAY_RECEIPT_TOKEN_CALLDATA =
  "0xbf40fac10000000000000000000000000000000000000000000000000000000000000020"
  + "000000000000000000000000000000000000000000000000000000000000000c72656365697074546f6b656e0000000000000000000000000000000000000000";
export const GATEWAY_STAKED_TOKEN_CALLDATA =
  "0xbf40fac10000000000000000000000000000000000000000000000000000000000000020"
  + "000000000000000000000000000000000000000000000000000000000000000b7374616b6564546f6b656e000000000000000000000000000000000000000000";
export const GATEWAY_ENTRY_POINT_ROLE_CALLDATA =
  "0x91d14854" // hasRole(bytes32,address)
  + "276ea66e969b021a947c47a128f4d53c55387336443ef7a5391a75f0d2e48d25" // keccak256("ENTRY_POINT")
  + INFINIFI_GATEWAY.slice(2).padStart(64, "0");

const ASSET_TOKEN_SELECTOR = "0x1083f761"; // assetToken()
const BEFORE_REDEEM_HOOK_SELECTOR = "0xce25b2c6"; // beforeRedeemHook()
const QUEUE_LENGTH_SELECTOR = "0xab91c7b0"; // queueLength()
const TOTAL_ENQUEUED_REDEMPTIONS_SELECTOR = "0x3f3b03ca"; // totalEnqueuedRedemptions()
const TOTAL_PENDING_CLAIMS_SELECTOR = "0x70bf2381"; // totalPendingClaims()
const LIQUIDITY_SELECTOR = "0x1a686502"; // liquidity()
const HOOK_FARMS_SELECTOR = "0x7da470ea"; // farms(uint256)
const HOOK_FARM_REGISTRY_SELECTOR = "0x87418e4a"; // farmRegistry()
const IS_FARM_SELECTOR = "0x637012c7"; // isFarm(address)
/** farms(i) has no length getter and reverts past its end; four were listed on 2026-12-24. */
const HOOK_FARM_SLOTS = 16;
const RECEIPT_TO_ASSET_SELECTOR = "0xf308cf65"; // receiptToAsset(uint256)
export const CORE_SELECTOR = "0xf2f4eb26"; // core()
export const YIELD_SHARING_SELECTOR = "0xad0b93bd"; // yieldSharing()
export const UNACCRUED_YIELD_SELECTOR = "0xf843336c"; // unaccruedYield()

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface InfiniFiRouteProbe {
  redeemController: string;
  yieldSharing: string;
  beforeRedeemHook: string | null;
  gatewayPaused: boolean;
  controllerPaused: boolean;
  yieldSharingPaused: boolean;
  hookPaused: boolean | null;
  /** Gateway.redeem() reverts with PendingLossesUnapplied when unaccruedYield() < 0. */
  hasUnaccruedLosses: boolean;
  queueLength: number;
  /** Enqueued iUSD converted at the controller's live receipt/asset ratio. */
  queuedUsd: number;
  /** Already-funded claims the controller holds for earlier redeemers. */
  pendingClaimsUsd: number;
  controllerLiquidityUsd: number;
  /** USDC the hook can unwind in one redemption; zero while it is paused or unset. */
  hookFarmLiquidityUsd: number;
}

/** int256 word -> bigint. unaccruedYield() is signed and negative closes the route. */
export function decodeInt256Word(raw: string | null | undefined): bigint | null {
  const unsigned = decodeUint256Word(raw);
  if (unsigned == null) return null;
  return unsigned >= 1n << 255n ? unsigned - (1n << 256n) : unsigned;
}

/**
 * Sums what beforeRedeem() can move: listed farms that are registered, unpaused
 * and hold USDC. Any unreadable slot or farm fails the whole probe.
 */
async function readHookFarmLiquidityUsd(
  hook: string,
  registry: string,
  read: (calls: Parameters<typeof fetchOnchainMulticall3>[0]["calls"]) => ReturnType<typeof fetchOnchainMulticall3>,
): Promise<number> {
  const slots = await read(Array.from({ length: HOOK_FARM_SLOTS }, (_, index) => ({
    label: `farm-${index}`, contract: hook, data: `${HOOK_FARMS_SELECTOR}${encodeUint256(BigInt(index))}`,
  })));
  // An all-reverting list looks the same as an unsupported getter, so it is
  // unreadable, never an empty list worth zero.
  const end = slots?.findIndex((row) => !row.success) ?? -1;
  if (slots == null || end <= 0 || slots.slice(end).some((row) => row.success)) {
    throw new Error("infinifi hook farm list is unreadable or longer than expected");
  }
  const farms = new Set(slots.slice(0, end).map((row) => {
    const farm = decodeStrictAddressWord(row.returnData);
    if (farm == null) throw new Error("infinifi hook farm address is malformed");
    return farm;
  }));
  const rows = await read([...farms].flatMap((farm) => [
    { label: `${farm}:listed`, contract: registry, data: `${IS_FARM_SELECTOR}${farm.slice(2).padStart(64, "0")}` },
    { label: `${farm}:paused`, contract: farm, data: PAUSED_SELECTOR },
    { label: `${farm}:asset`, contract: farm, data: ASSET_TOKEN_SELECTOR },
    { label: `${farm}:liquidity`, contract: farm, data: LIQUIDITY_SELECTOR },
  ]));
  const readFarm = indexMulticallData("infinifi", rows);
  let total = 0n;
  for (const farm of farms) {
    const word = (field: string) => readFarm(`${farm}:${field}`);
    const listed = decodeStrictBoolWord(word("listed"));
    const paused = decodeStrictBoolWord(word("paused"));
    const liquidity = decodeUint256Word(word("liquidity"));
    const asset = decodeStrictAddressWord(word("asset"));
    if (listed == null || paused == null || liquidity == null || asset == null) {
      throw new Error(`infinifi hook farm ${farm} is unreadable`);
    }
    if (listed && !paused && asset === INFINIFI_ASSET_TOKEN) total += liquidity;
  }
  return decimalNumberFromBigInt(total, INFINIFI_ASSET_DECIMALS);
}

/**
 * Same-run read of the iUSD redemption route. Every read is resolved from the
 * Gateway's own address registry rather than pinned, and the run is dropped
 * unless the registry still points at the tracked iUSD and USDC — a migrated
 * gateway reports nothing rather than stale gate state.
 */
async function probeInfiniFiRedeemRoute(
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<InfiniFiRouteProbe | "blocked" | null> {
  let blocked = false;
  function rejectIdentity(reason: string) {
    blocked = true;
    return reason;
  }
  const chain = "ethereum";
  const rpcUrl = getPublicRpcUrl(chain);
  if (!rpcUrl) return null;
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(ROUTE_PROBE_TIMEOUT_MS)]);
  const read = async (calls: Parameters<typeof fetchOnchainMulticall3>[0]["calls"]) => {
    const rows = await fetchOnchainMulticall3({
      calls,
      chain,
      signal: probeSignal,
      ctx,
      rpcUrl,
      timeoutMs: ROUTE_PROBE_TIMEOUT_MS,
    });
    // Guard against the observation plan aborting on a different missing field.
    for (const { label, success, returnData } of rows ?? []) {
      if (!success) continue;
      const address = decodeStrictAddressWord(returnData);
      blocked ||= (label.endsWith(":paused") && decodeStrictBoolWord(returnData) === true) ||
        (label === "gateway:receipt-token" && address != null && address !== INFINIFI_RECEIPT_TOKEN) ||
        (label === "rc:asset-token" && address != null && address !== INFINIFI_ASSET_TOKEN) ||
        (["gateway:redeem-controller", "gateway:yield-sharing"].includes(label) && address === ZERO_ADDRESS) ||
        (["rc:liquidity", "rc:receipt-to-asset"].includes(label) && decodeUint256Word(returnData) === 0n);
    }
    return rows;
  };

  try {
    const gateway = await executeEvmObservationPlan({
      adapterKey: "infinifi-redemption-gateway",
      fields: [
        boolObservation({ label: "gateway:paused", contract: INFINIFI_GATEWAY, data: PAUSED_SELECTOR }),
        addressObservation({
          label: "gateway:redeem-controller",
          contract: INFINIFI_GATEWAY,
          data: GATEWAY_REDEEM_CONTROLLER_CALLDATA,
          verify: (value) => value === ZERO_ADDRESS ? rejectIdentity("redeem controller is the zero address") : null,
        }),
        addressObservation({
          label: "gateway:yield-sharing",
          contract: INFINIFI_GATEWAY,
          data: GATEWAY_YIELD_SHARING_CALLDATA,
          verify: (value) => value === ZERO_ADDRESS ? rejectIdentity("yield sharing is the zero address") : null,
        }),
        addressObservation({
          label: "gateway:receipt-token",
          contract: INFINIFI_GATEWAY,
          data: GATEWAY_RECEIPT_TOKEN_CALLDATA,
          verify: (value) => value === INFINIFI_RECEIPT_TOKEN ? null : rejectIdentity("receipt-token identity drifted"),
        }),
      ] as const,
      read,
    });
    const gatewayPaused = gateway.values["gateway:paused"];
    blocked ||= gatewayPaused;
    const redeemController = gateway.values["gateway:redeem-controller"];
    const yieldSharing = gateway.values["gateway:yield-sharing"];

    const controller = await executeEvmObservationPlan({
      adapterKey: "infinifi-redemption-controller",
      fields: [
        boolObservation({ label: "rc:paused", contract: redeemController, data: PAUSED_SELECTOR }),
        addressObservation({
          label: "rc:asset-token",
          contract: redeemController,
          data: ASSET_TOKEN_SELECTOR,
          verify: (value) => value === INFINIFI_ASSET_TOKEN ? null : rejectIdentity("asset-token identity drifted"),
        }),
        addressObservation({ label: "rc:hook", contract: redeemController, data: BEFORE_REDEEM_HOOK_SELECTOR }),
        uint256Observation({ label: "rc:queue-length", contract: redeemController, data: QUEUE_LENGTH_SELECTOR }),
        uint256Observation({ label: "rc:enqueued", contract: redeemController, data: TOTAL_ENQUEUED_REDEMPTIONS_SELECTOR }),
        uint256Observation({ label: "rc:pending-claims", contract: redeemController, data: TOTAL_PENDING_CLAIMS_SELECTOR }),
        uint256Observation({ label: "rc:liquidity", contract: redeemController, data: LIQUIDITY_SELECTOR }),
        uint256Observation({
          label: "rc:receipt-to-asset",
          contract: redeemController,
          data: `${RECEIPT_TO_ASSET_SELECTOR}${encodeUint256(10n ** BigInt(INFINIFI_RECEIPT_DECIMALS))}`,
          verify: (value) => value > 0n ? null : rejectIdentity("receipt-to-asset rate is not positive"),
        }),
        boolObservation({ label: "ys:paused", contract: yieldSharing, data: PAUSED_SELECTOR }),
        customObservation({
          label: "ys:unaccrued-yield",
          contract: yieldSharing,
          data: UNACCRUED_YIELD_SELECTOR,
          decode: (raw, label) => {
            const value = decodeInt256Word(raw);
            if (value == null) throw new Error(`${label} returned malformed int256 data`);
            return value;
          },
        }),
      ] as const,
      read,
    });

    const controllerPaused = controller.values["rc:paused"];
    const yieldSharingPaused = controller.values["ys:paused"];
    const unaccruedYield = controller.values["ys:unaccrued-yield"];
    const queueLengthRaw = controller.values["rc:queue-length"];
    const enqueuedRaw = controller.values["rc:enqueued"];
    const pendingClaimsRaw = controller.values["rc:pending-claims"];
    const liquidityRaw = controller.values["rc:liquidity"];
    const receiptToAssetRaw = controller.values["rc:receipt-to-asset"];

    // The hook is optional in the controller. A paused hook moves nothing, so
    // redeem() pays only the controller's dust and queues the rest.
    blocked ||= controllerPaused || yieldSharingPaused || unaccruedYield < 0n || queueLengthRaw > 0n;
    const hook = controller.values["rc:hook"];
    let hookPaused: boolean | null = null;
    let hookFarmLiquidityUsd = 0;
    if (hook !== ZERO_ADDRESS) {
      const hookObservation = await executeEvmObservationPlan({
        adapterKey: "infinifi-redemption-hook",
        fields: [
          boolObservation({ label: "hook:paused", contract: hook, data: PAUSED_SELECTOR }),
          addressObservation({ label: "hook:registry", contract: hook, data: HOOK_FARM_REGISTRY_SELECTOR }),
        ] as const,
        read,
      });
      hookPaused = hookObservation.values["hook:paused"];
      if (!hookPaused) hookFarmLiquidityUsd = await readHookFarmLiquidityUsd(hook, hookObservation.values["hook:registry"], read);
    }

    return {
      redeemController,
      yieldSharing,
      beforeRedeemHook: hook === ZERO_ADDRESS ? null : hook,
      gatewayPaused,
      controllerPaused,
      yieldSharingPaused,
      hookPaused,
      hasUnaccruedLosses: unaccruedYield < 0n,
      queueLength: Number(queueLengthRaw),
      queuedUsd: decimalNumberFromBigInt(
        (enqueuedRaw * receiptToAssetRaw) / 10n ** BigInt(INFINIFI_RECEIPT_DECIMALS),
        INFINIFI_ASSET_DECIMALS,
      ),
      pendingClaimsUsd: decimalNumberFromBigInt(pendingClaimsRaw, INFINIFI_ASSET_DECIMALS),
      controllerLiquidityUsd: decimalNumberFromBigInt(liquidityRaw, INFINIFI_ASSET_DECIMALS),
      hookFarmLiquidityUsd,
    };
  } catch (error) {
    if (
      probeSignal.aborted
      && !signal.aborted
      && probeSignal.reason instanceof DOMException
      && probeSignal.reason.name === "TimeoutError"
    ) {
      return blocked ? "blocked" : null;
    }
    rethrowIfAborted(error, signal);
    return blocked ? "blocked" : null;
  }
}

/**
 * A closed gate anywhere on the path makes redeem() revert. With every gate
 * open the route still degrades once the queue is non-empty: the controller
 * enqueues a new redeemer outright instead of paying from liquidity.
 */
function resolveInfiniFiRouteStatus(
  probe: InfiniFiRouteProbe,
): { routeStatus: "open" | "degraded" | "paused"; routeStatusReason: string } {
  const closedGates = [
    ...(probe.gatewayPaused ? ["Gateway paused()"] : []),
    ...(probe.controllerPaused ? ["RedeemController paused()"] : []),
    ...(probe.yieldSharingPaused ? ["YieldSharing paused()"] : []),
    ...(probe.hookPaused ? ["BeforeRedeemHook paused()"] : []),
    ...(probe.hasUnaccruedLosses ? ["YieldSharing unaccruedYield() below zero"] : []),
  ];
  if (closedGates.length > 0) {
    return {
      routeStatus: "paused",
      routeStatusReason: `InfiniFi redemption is closed this run: ${closedGates.join(", ")}`,
    };
  }
  const openGates =
    "Gateway, RedeemController, YieldSharing and BeforeRedeemHook all read unpaused with non-negative unaccruedYield()";
  return probe.queueLength > 0
    ? {
        routeStatus: "degraded",
        routeStatusReason:
          `${openGates}, but queueLength() is ${probe.queueLength}: RedeemController enqueues new redemptions `
          + "instead of settling them from liquidity until the queue is funded",
      }
    : {
        routeStatus: "open",
        routeStatusReason: `${openGates}, and queueLength() is zero so redemptions settle from hook-unwound liquidity`,
      };
}

const INFINIFI_GATEWAY_DOC_URL = "https://docs.infinifi.xyz/dev-docs/gateway";
const INFINIFI_REDEEM_CONTROLLER_DOC_URL = "https://docs.infinifi.xyz/dev-docs/funding/redeem-controller";

/** Fetch + adapt infiniFi protocol data. Uses fetchWithRetry for resilience. */
export const fetchInfiniFiReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const primaryInput = requireJsonInputFromConfig(config, "infinifi");

  const url = primaryInput.url;
  const rawPayload = await fetchJsonWithRetry<unknown>(url, signal, 12_000, ctx);
  const parsedPayload = infiniFiProtocolDataSchema.safeParse(rawPayload);
  if (!parsedPayload.success) {
    throw new Error(`infinifi API payload failed schema validation: ${parsedPayload.error.message}`);
  }
  const payload = parsedPayload.data;
  const adapted = adaptInfiniFi(payload);
  const warnings: LiveReserveWarning[] = adapted.unknownFarms.length > 0
    ? [buildUnknownExposureWarning({ adapterKey: "infinifi", code: "unknown-position",
    message: `Unmapped reserve positions: ${adapted.unknownFarms.sort().join(", ")}`,
    unknownExposurePct: adapted.unknownExposurePct, })]
    : [];
  if (adapted.rowsExceedTotalWarning) warnings.push(adapted.rowsExceedTotalWarning);
  if (adapted.sourceTotalGapPct > SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT) {
    warnings.push(buildUnknownExposureWarning({ adapterKey: "infinifi", code: "source-total-gap",
    message: adapted.excludedProtocolFarms.length > 0
      ? `InfiniFi PROTOCOL farm exposure excluded from mapped farm rows: ${adapted.excludedProtocolFarms.join(", ")}`
      : "InfiniFi total TVL exceeds mapped active farm assets",
    unknownExposurePct: adapted.sourceTotalGapPct,  }));
  }

  // The freshness probe is optional context: bound it to a hard 6s overall
  // budget (including retries) so a slow probe can never push the attempt past
  // the orchestrator's 20s wall and cost us an otherwise-good snapshot.
  const rateHistoryUrl = new URL(INFINIFI_RATE_HISTORY_PATH, url).toString();
  const [rateHistory, probe] = await Promise.all([
    catchAndWarn(
      fetchJsonWithRetry<unknown>(
        rateHistoryUrl,
        AbortSignal.any([signal, AbortSignal.timeout(RATE_HISTORY_PROBE_TIMEOUT_MS)]),
        RATE_HISTORY_PROBE_TIMEOUT_MS,
        ctx,
      ).then(parseInfiniFiRateHistory),
      "freshness-probe-failed",
      "InfiniFi siUSD rate-history freshness probe",
      warnings,
    ),
    probeInfiniFiRedeemRoute(signal, ctx),
  ]);
  const freshness = resolveInfiniFiFreshness(payload, rateHistory);
  const routeProbe = probe === "blocked" ? null : probe;
  const route = routeProbe == null ? null : resolveInfiniFiRouteStatus(routeProbe);
  // A nonempty queue enqueues new redemptions behind it, so nothing settles
  // immediately for a new redeemer until the queue is funded.
  const capacityUsd = routeProbe == null || route == null
    ? null
    : route.routeStatus === "open" ? routeProbe.controllerLiquidityUsd + routeProbe.hookFarmLiquidityUsd : 0;
  if (routeProbe == null) {
    warnings.push(reserveInfoWarning(
      "infinifi-redemption-route-unreadable",
      "InfiniFi redemption gates and queue state were unreadable this run; redemption telemetry withheld",
    ));
  }

  const totalReserveUsd = payload.data.stats.asset.totalTVLAssetNormalized;
  const illiquidReserveUsd = payload.data.stats.asset.totalIlliquidAssetNormalized;

  return {
    slices: adapted.slices,
    ...(probe === "blocked" ? { redemptionHoldBlocked: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      farmCount: payload.data.farms.length,
      activeFarmCount: adapted.activeFarmCount,
      unknownFarmCount: adapted.unknownFarms.length,
      unknownExposurePct: adapted.unknownExposurePct,
      // Proves capacity was read from the hook's own farms, not from the farm
      // rows; the redemption reader requires it before excusing unknown exposure.
      ...(routeProbe != null ? { hookFarmLiquidityUsd: routeProbe.hookFarmLiquidityUsd } : {}),
      sourceTotalGapPct: adapted.sourceTotalGapPct,
      ...(adapted.excludedProtocolFarms.length > 0 ? { excludedProtocolFarms: adapted.excludedProtocolFarms } : {}),
      ...freshness,
      totalReserveUsd,
      ...(illiquidReserveUsd != null ? { illiquidReserveUsd } : {}),
      pendingRedemptionsUsd:
        payload.data.stats.asset.pendingRedemptionsAssetNormalized,
      ...(adapted.supplyUsd != null ? { supplyUsd: adapted.supplyUsd } : {}),
      ...(routeProbe != null && route != null && capacityUsd != null
        ? {
            ...buildRedemptionSnapshotMetadata({
              // The bound is what the BeforeRedeemHook can unwind in this
              // redemption. No redemption was simulated, so this stays a proxy
              // the same-run gate reads validate, never a live-direct capacity.
              capacityUsd,
              ...(adapted.supplyUsd != null && adapted.supplyUsd > 0
                ? { capacityRatioOfSupply: capacityUsd / adapted.supplyUsd }
                : {}),
              capacityKind: "live-queue",
              ...(freshness.freshnessMode === "verified"
                ? { freshnessKind: "verified-source-timestamp" as const, sourceTimestamp: freshness.sourceTimestamp }
                : { freshnessKind: "same-run-api" as const }),
              ...route,
              routeStatusSource: "onchain",
              routeObserved: true,
              ...(route.routeStatus === "open" ? { settlementDelaySec: 0 } : {}),
              queueDepthUsd: routeProbe.queuedUsd,
              sourceUrls: [url, INFINIFI_GATEWAY_DOC_URL, INFINIFI_REDEEM_CONTROLLER_DOC_URL],
            }),
            details: {
              ...(freshness.freshnessMode === "unverified" ? freshness.details : {}),
              redeemRoute: {
                proofKind: "infinifi-gateway-registry-gates-and-queue",
                gateway: INFINIFI_GATEWAY,
                redeemController: routeProbe.redeemController,
                yieldSharing: routeProbe.yieldSharing,
                beforeRedeemHook: routeProbe.beforeRedeemHook,
                queueLength: routeProbe.queueLength,
                queuedUsd: routeProbe.queuedUsd,
                pendingClaimsUsd: routeProbe.pendingClaimsUsd,
                controllerLiquidityUsd: routeProbe.controllerLiquidityUsd,
                hookFarmLiquidityUsd: routeProbe.hookFarmLiquidityUsd,
              },
            },
          }
        : {}),
    },
  };
};
