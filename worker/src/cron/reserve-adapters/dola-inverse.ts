import { z } from "zod";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { SUPPLY_PERIMETER_CHANGES } from "@shared/lib/supply-perimeter-changes";
import { hasUsableStablecoinsPayload, loadStablecoinsCache } from "../../lib/stablecoins-cache";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { getCanonicalReserveAssetRisk } from "@shared/lib/reserve-asset-risk";
import { DASHBOARD_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import { requireReserveRead } from "./redemption";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import {
  decimalNumberFromBigInt,
  fetchJsonAdapterInput,
  fetchJsonWithRetry,
  makeOnchainCallers,
  parseTimestampLikeToUnixSeconds,
  requireJsonInputFromConfig,
  reserveDegradedWarning,
  reserveInfoWarning,
  sameRunRenderClockFreshnessMetadata,
  slicesFromValues,
  sourceKeySlug,
  unverifiedFreshnessMetadata,
} from "./helpers";
import { accumulateBucketedExposure } from "./classification";
import { decodeStrictAddressWord } from "../../lib/evm-abi-codec";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import { encodeAddressCallData, encodeBalanceOfCallData } from "../../lib/evm-selectors";

const FirmMarketSchema = z.object({
  name: z.string(),
  underlying: z.object({ symbol: z.string(), isLP: z.boolean().optional() }),
  totalDebt: z.number(),
  borrowPaused: z.boolean().optional(),
  address: z.string().optional(),
  dolaLiquidity: z.number().optional(),
  hasNowInvalidFeed: z.boolean().optional(),
});
export type FirmMarket = z.output<typeof FirmMarketSchema>;

const FirmMarketsResponseSchema = z.object({
  markets: z.array(FirmMarketSchema),
  timestamp: z.union([z.number(), z.string()]),
});
type FirmMarketsResponse = z.output<typeof FirmMarketsResponseSchema>;

const FIRM_MARKETS_TIMEOUT_MS = 8_000;
const FIRM_MARKETS_TOTAL_TIMEOUT_MS = 16_000;

// Leave room inside the 20s adapter wall for a labelled per-fetch timeout.
async function readFirmMarkets(config: LiveReservesConfig, url: string, signal: AbortSignal, ctx?: AdapterContext) {
  const deadline = AbortSignal.timeout(FIRM_MARKETS_TOTAL_TIMEOUT_MS);
  let rawPayload: unknown;
  try {
    rawPayload = await fetchJsonAdapterInput<unknown>(
      config, "dola-inverse", AbortSignal.any([signal, deadline]), FIRM_MARKETS_TIMEOUT_MS, ctx,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    if (deadline.aborted) {
      throw new Error(`dola-inverse firm-markets fetch timed out after ${FIRM_MARKETS_TOTAL_TIMEOUT_MS}ms: ${url}`);
    }
    throw error;
  }
  const parsed = FirmMarketsResponseSchema.safeParse(rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `dola-inverse FiRM markets payload failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`,
    );
  }
  return parsed.data;
}

type DolaBucket = "stablecoin" | "eth-lst" | "btc" | "governance" | "sinvusd" | "other";

const STABLECOIN_ASSETS = new Set(["sUSDe", "sUSDS", "sSwanUSD", "DAI", "USDC", "USDT", "crvUSD", "scrvUSD", "FRAX", "PYUSD", "USR", "wstUSR", "reUSD", "ysyBOLD", "FraxPyUSD lp", "DOLA-FRAXBP"]);
const ETH_LST_ASSETS = new Set(["WETH", "wstETH", "stETH", "rETH", "weETH", "cbETH"]);
const BTC_ASSETS = new Set(["WBTC", "cbBTC", "tBTC"]);
const GOVERNANCE_ASSETS = new Set(["INV", "CRV", "CVX", "cvxCRV", "st-yCRV", "cvxFXS"]);
const TRACKED_STABLECOIN_ASSETS: Partial<Record<string, { coinId: string; risk: ReserveSlice["risk"] }>> = {
  sUSDe: { coinId: "susde-ethena", risk: "high" },
  sUSDS: { coinId: "susds-sky", risk: "low" },
  sSwanUSD: { coinId: "swanusd-swan", risk: "high" },
  DAI: { coinId: "dai-makerdao", risk: "low" },
  USDC: { coinId: "usdc-circle", risk: "low" },
  USDT: { coinId: "usdt-tether", risk: "low" },
  crvUSD: { coinId: "crvusd-curve", risk: "medium" },
  scrvUSD: { coinId: "scrvusd-curve", risk: "medium" },
  FRAX: { coinId: "frax-frax", risk: "low" },
  PYUSD: { coinId: "pyusd-paypal", risk: "low" },
  USR: { coinId: "usr-resolv", risk: "high" },
  reUSD: { coinId: "reusd-resupply", risk: "high" },
  ysyBOLD: { coinId: "ybold-yearn", risk: "medium" },
};
// Pendle principal tokens are fixed-maturity claims on the named Ethena asset,
// listed by FiRM as one collateral per maturity (`PT-USDe-28FEB27`). The PT stays
// its own slice identity; only the dependency binds the underlying. Any other PT
// is unreviewed collateral.
const PENDLE_PT_SYMBOL_PATTERN = /^PT-(s?USDe)-\d{2}[A-Z]{3}\d{2}$/;
const PENDLE_PT_UNDERLYINGS: Record<"USDe" | "sUSDe", { coinId: string; risk: ReserveSlice["risk"] }> = {
  USDe: { coinId: "usde-ethena", risk: "high" },
  sUSDe: { coinId: "susde-ethena", risk: "high" },
};

export function pendlePtUnderlying(symbol: string): "USDe" | "sUSDe" | null {
  const match = PENDLE_PT_SYMBOL_PATTERN.exec(symbol);
  return match ? (match[1] as "USDe" | "sUSDe") : null;
}

function getTrackedStablecoinAsset(symbol: string): { coinId: string; risk: ReserveSlice["risk"] } | undefined {
  if (Object.prototype.hasOwnProperty.call(TRACKED_STABLECOIN_ASSETS, symbol)) return TRACKED_STABLECOIN_ASSETS[symbol];
  const underlying = pendlePtUnderlying(symbol);
  return underlying ? PENDLE_PT_UNDERLYINGS[underlying] : undefined;
}

const KNOWN_ASSETS = new Set([...STABLECOIN_ASSETS, ...ETH_LST_ASSETS, ...BTC_ASSETS, ...GOVERNANCE_ASSETS, "sinvUSD"]);

function isKnownAsset(symbol: string): boolean {
  return KNOWN_ASSETS.has(symbol) || pendlePtUnderlying(symbol) != null;
}

export function bucketForAsset(symbol: string): DolaBucket {
  // sinvUSD wraps governance-token-backed invUSD; keep it out of the generic stable bucket.
  if (symbol === "sinvUSD") return "sinvusd";
  if (STABLECOIN_ASSETS.has(symbol) || pendlePtUnderlying(symbol)) return "stablecoin";
  if (ETH_LST_ASSETS.has(symbol)) return "eth-lst";
  if (BTC_ASSETS.has(symbol)) return "btc";
  if (GOVERNANCE_ASSETS.has(symbol)) return "governance";
  return "other";
}

/** Resolve the base asset symbol from compound names like "DOLA-sUSDe clp" or "yv-DOLA-sUSDS". */
export function resolveBaseSymbol(market: FirmMarket): string {
  const sym = market.underlying.symbol;

  // Yearn vault wrappers: "yv-DOLA-sUSDe" → "sUSDe", "yv-sDOLA-scrvUSD" → "scrvUSD",
  // "yv-reUSD-sDOLA" → "reUSD"
  if (sym.startsWith("yv-")) {
    const rest = sym.slice(3);
    if (rest.startsWith("DOLA-")) return rest.slice(5);
    if (rest.startsWith("sDOLA-")) return rest.slice(6);
    if (rest.endsWith("-sDOLA")) return rest.slice(0, -6);
    return rest;
  }

  // Curve LP tokens where DOLA or sDOLA is the self-referential leg:
  // "DOLA-sUSDe clp" → "sUSDe", "sDOLA-scrvUSD clp" → "scrvUSD", "reUSD-sDOLA clp" → "reUSD"
  if (sym.endsWith(" clp") || sym.endsWith(" lp")) {
    const base = sym.slice(0, sym.lastIndexOf(" "));
    const inner = base.startsWith("DOLA-")
      ? base.slice(5)
      : base.startsWith("sDOLA-")
        ? base.slice(6)
        : base.endsWith("-sDOLA")
          ? base.slice(0, -6)
          : "";
    if (inner) return inner;
  }

  // FraxPyUSD LP: "yv-DOLA-FraxPyUSD lp" already handled by yv-match above
  return sym;
}

/** LP-secured debt is not a measured holding of either pool constituent. */
function lpSymbol(market: FirmMarket): string | null {
  const symbol = market.underlying.symbol;
  if (!market.underlying.isLP && !/ (?:clp|lp)$/.test(symbol)
    && !/^yv-.*(?:DOLA-|sDOLA-|-(?:sDOLA|DOLA)$)/.test(symbol)) return null;
  return symbol.replace(/^yv-/, "").replace(/ (?:clp|lp)$/, "");
}

/**
 * What provider circulation already counts. DefiLlama PR #1036 removed unborrowed
 * FiRM liquidity from DOLA circulation at the reviewed perimeter cutover, so supply
 * observed from then on is already net of FiRM idle inventory and must not be netted
 * again. A missing perimeter record keeps the gross basis, whose stricter
 * reconciliation fails closed.
 */
export type DolaGrossClaimsBasis = "provider-gross-issuance" | "provider-net-of-firm-idle";

const DOLA_FIRM_IDLE_SUPPLY_CUTOVER_SEC = SUPPLY_PERIMETER_CHANGES.find((change) =>
  change.stablecoinId === "dola-inverse-finance"
  && change.evidenceUrl === "https://github.com/DefiLlama/peggedassets-server/pull/1036",
)?.changedAt ?? null;

export function dolaGrossClaimsBasis(supplyObservedAtSec: number | null | undefined): DolaGrossClaimsBasis {
  return DOLA_FIRM_IDLE_SUPPLY_CUTOVER_SEC != null && supplyObservedAtSec != null
    && supplyObservedAtSec >= DOLA_FIRM_IDLE_SUPPLY_CUTOVER_SEC
    ? "provider-net-of-firm-idle" : "provider-gross-issuance";
}

export function adaptFirmMarkets(
  payload: FirmMarketsResponse,
  grossClaimsDola?: number,
  frontierBadDebtBalance?: number | null,
  grossClaimsBasis: DolaGrossClaimsBasis = "provider-gross-issuance",
): AdapterResult {
  const sourceTimestamp = parseTimestampLikeToUnixSeconds(payload.timestamp);
  const {
    bucketTotals,
    totalValue: totalDebt,
    unknownValue: unknownDebt,
  } = accumulateBucketedExposure({
    items: payload.markets,
    getValue: (market) => market.totalDebt,
    getBucket: (market) => {
      if (lpSymbol(market) != null) return "lp";
      const symbol = resolveBaseSymbol(market);
      if (getTrackedStablecoinAsset(symbol)) return "stablecoin";
      return bucketForAsset(symbol);
    },
    isUnknown: (market) => lpSymbol(market) != null || !isKnownAsset(resolveBaseSymbol(market)),
  });
  const trackedStableValues = new Map<string, number>();
  const lpValues = new Map<string, number>();
  for (const market of payload.markets) {
    const value = market.totalDebt;
    if (!Number.isFinite(value) || value <= 0) continue;
    const lp = lpSymbol(market);
    if (lp != null) {
      lpValues.set(lp, (lpValues.get(lp) ?? 0) + value);
      continue;
    }
    const symbol = resolveBaseSymbol(market);
    if (!getTrackedStablecoinAsset(symbol)) continue;
    trackedStableValues.set(symbol, (trackedStableValues.get(symbol) ?? 0) + value);
  }
  const trackedStableTotal = Array.from(trackedStableValues.values()).reduce((sum, value) => sum + value, 0);
  // Own DOLA is not external backing. Remove exactly the same measured amount
  // from the gross claim map and liability denominator, including idle markets.
  // Missing inventory is not a zero balance and cannot authorize netting; a
  // complete inventory still gates reconciliation because it proves masked-feed
  // debt was repaired. Claims already net of FiRM idle are never netted twice.
  const inventoryComplete = payload.markets.length > 0 && payload.markets.every(
    (market) => Number.isFinite(market.dolaLiquidity) && market.dolaLiquidity! >= 0,
  );
  const firmIdleDola = inventoryComplete
    ? payload.markets.reduce((sum, market) => sum + market.dolaLiquidity!, 0) : null;
  const claimsNetOfFirmIdle = grossClaimsBasis === "provider-net-of-firm-idle";
  const inventoryReconciled = firmIdleDola != null && grossClaimsDola != null
    && grossClaimsDola - (claimsNetOfFirmIdle ? 0 : firmIdleDola) >= totalDebt;
  const nettedOwnDola = inventoryReconciled && !claimsNetOfFirmIdle ? firmIdleDola : 0;
  const netClaimsDola = grossClaimsDola != null ? grossClaimsDola - nettedOwnDola : null;
  const unattributedUsd = netClaimsDola != null ? Math.max(0, netClaimsDola - totalDebt) : 0;
  const frontierBadDebtUsd = frontierBadDebtBalance != null && Number.isFinite(frontierBadDebtBalance)
    && frontierBadDebtBalance >= 0 && netClaimsDola != null && frontierBadDebtBalance <= unattributedUsd
    ? frontierBadDebtBalance : null;
  const unclassifiedResidualUsd = unattributedUsd - (frontierBadDebtUsd ?? 0);

  const slices = slicesFromValues([
    {
      sourceKey: "dola-inverse:sinvusd",
      name: "sinvUSD collateral (sINV-backed stablecoin vault)",
      value: bucketTotals.get("sinvusd") ?? 0,
      risk: "high",
    },
    {
      sourceKey: "dola-inverse:unattributed",
      name: "Unresolved issuance and backing reconciliation residual",
      value: unclassifiedResidualUsd,
      risk: "high",
      assetClass: "other",
    },
    {
      sourceKey: "dola-inverse:frontier-bad-debt",
      name: "Verified Frontier bad debt",
      value: frontierBadDebtUsd ?? 0,
      risk: "very-high",
      assetClass: "private-credit",
      issuerOrObligor: "Inverse Finance deprecated Frontier lending protocol bad debt",
    },
    ...Array.from(lpValues, ([symbol, value]) => ({
      sourceKey: `dola-inverse:lp:${sourceKeySlug(symbol)}`,
      name: `${symbol} LP-secured debt (undecomposed)`,
      value,
      risk: "high" as const,
    })),
    ...Array.from(trackedStableValues, ([symbol, value]) => {
      const config = getTrackedStablecoinAsset(symbol)!;
      return {
        sourceKey: `dola-inverse:${symbol.toLowerCase()}`,
        name: pendlePtUnderlying(symbol) ? `${symbol} collateral (Pendle principal token)` : `${symbol} collateral`,
        value,
        risk: config.risk,
        coinId: config.coinId,
        depType: "collateral" as const,
      };
    }),
    {
      sourceKey: "dola-inverse:stablecoin",
      name: "Other stablecoin collateral",
      value: Math.max(0, (bucketTotals.get("stablecoin") ?? 0) - trackedStableTotal),
      risk: getCanonicalReserveAssetRisk("sUSDe") ?? "low",
    },
    {
      sourceKey: "dola-inverse:eth-lst",
      name: "ETH / Liquid staking (wstETH, WETH)",
      value: bucketTotals.get("eth-lst") ?? 0,
      risk: getCanonicalReserveAssetRisk("wstETH") ?? "low",
    },
    {
      sourceKey: "dola-inverse:btc",
      name: "BTC (WBTC, cbBTC)",
      value: bucketTotals.get("btc") ?? 0,
      risk: getCanonicalReserveAssetRisk("WBTC") ?? "medium",
    },
    {
      sourceKey: "dola-inverse:governance",
      name: "Governance tokens (INV, CRV, CVX)",
      value: bucketTotals.get("governance") ?? 0,
      risk: "very-high",
    },
    {
      sourceKey: "dola-inverse:other",
      name: "Other collateral",
      value: bucketTotals.get("other") ?? 0,
      risk: "high",
    },
  ]);
  const residual = slices.find(row => row.sourceKey === "dola-inverse:unattributed");
  if (residual) {
    residual.unclassifiedResidual = true;
    residual.residualReason = "insufficient-evidence";
  }

  const activeMarkets = payload.markets.filter((m) => m.totalDebt > 0).length;

  return {
    slices,
    metadata: {
      activeMarkets,
      totalMarkets: payload.markets.length,
      timestamp: sourceTimestamp,
      // The FiRM payload `timestamp` is the API's own response clock, so the
      // verified timestamp is stamped with that basis explicitly.
      ...(sourceTimestamp != null
        ? sameRunRenderClockFreshnessMetadata(sourceTimestamp)
        : unverifiedFreshnessMetadata(
            "firm-markets-api",
            "FiRM markets payload did not expose a trustworthy source timestamp",
          )),
      totalDebtDola: totalDebt,
      grossClaimsDola: grossClaimsDola ?? null,
      grossClaimsBasis,
      firmIdleDola,
      inventoryComplete,
      inventoryReconciled,
      nettedOwnDola,
      netClaimsDola,
      claimBasis: "DOLA face-value debt allocation; own-token inventory symmetrically excluded, not external collateral TVL",
      frontierBadDebtUsd,
      unclassifiedResidualUsd: netClaimsDola == null ? null : unclassifiedResidualUsd,
      unclassifiedResidualDisposition: "insufficient-evidence",
      unknownExposurePct: netClaimsDola != null
        ? (unknownDebt + unclassifiedResidualUsd) / Math.max(totalDebt, netClaimsDola) * 100
        : 100,
    },
  };
}

export function listUnexpectedDolaAssets(payload: FirmMarketsResponse): string[] {
  return Array.from(
    accumulateBucketedExposure({
      items: payload.markets,
      getValue: (market) => market.totalDebt,
      getBucket: (market) => bucketForAsset(resolveBaseSymbol(market)),
      isUnknown: (market) => lpSymbol(market) == null && !isKnownAsset(resolveBaseSymbol(market)),
      getUnknownKey: (market) => resolveBaseSymbol(market),
    }).unknownValuesByKey.keys(),
  );
}

// Inverse's DOLA/USDS Peg Stability Module. The original PSM
// 0x4dfd662622d766304cb539e66f893c4defa19398 (deployed 2025-08-10, drained
// 2025-12-10) is historical; this deployment is canonical since proposal 343
// executed 2025-12-20 (block 24051640), and the PSM Fed
// 0x67fc21332d24fc5250a3b7fc988191ad7f38f9cc `psm()` points to it. At block
// 26296822 it read supply() = 0, getTotalReserves() = 0 and sellFeeBps() = 20
// while holding 200,000 DOLA of buy inventory; sell() reverts while supply()
// is zero, so sell capacity arises only from prior USDS -> DOLA buys and a
// same-run read is the only honest capacity source for this route.
// https://etherscan.io/address/0x1d02f2841afa3cc20435a8c804c24deac5f30dfa
const INVERSE_PSM_ADDRESS = "0x1d02f2841afa3cc20435a8c804c24deac5f30dfa";
// Pinned identities the PSM's immutable/derived getters must still resolve to;
// any mismatch means the pinned route no longer describes this contract.
const INVERSE_PSM_VAULT_ADDRESS = "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd"; // sUSDS
const INVERSE_PSM_COLLATERAL_ADDRESS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f"; // USDS
const INVERSE_PSM_DOLA_ADDRESS = "0x865377367054516e17014ccded1e7d814edc9ce4"; // DOLA
const INVERSE_PSM_FED_ADDRESS = "0x67fc21332d24fc5250a3b7fc988191ad7f38f9cc"; // PSMFed
const INVERSE_PSM_DECIMALS = 18;
const INVERSE_PSM_BPS_DENOMINATOR = 10_000;
const INVERSE_PSM_DOC_URL =
  "https://docs.inverse.finance/inverse-finance/inverse-finance/products/peg-stability-module";

// supply() / vault() / collateral() / DOLA() / fed() / sellFeeBps()
const PSM_SUPPLY_SELECTOR = "0x047fc9aa";
const PSM_VAULT_SELECTOR = "0xfbfa77cf";
const PSM_COLLATERAL_SELECTOR = "0xd8dfeb45";
const PSM_DOLA_SELECTOR = "0x92c592d0";
const PSM_FED_SELECTOR = "0x53d06f94";
const PSM_SELL_FEE_BPS_SELECTOR = "0x23cbe1f3";
// ERC-4626 maxWithdraw(address) on the sUSDS vault
const VAULT_MAX_WITHDRAW_SELECTOR = "0xce96cb77";

/** `capacityUsd` is executable only with both raw legs; with one it is a ceiling. */
interface InversePsmProbe {
  capacityUsd: number;
  supplyRaw: string | null;
  vaultWithdrawableRaw: string | null;
}

/**
 * Same-run read of the PSM's DOLA -> USDS exit capacity. `sell()` decrements
 * `supply` before calling `vault.withdraw()`, so both legs bind: capacity is the
 * lower of the PSM's own accounted supply and what the sUSDS vault will actually
 * pay it. Distinguishes unreadable legs from changed identities,
 * so the caller withholds the whole redemption surface rather than publishing an
 * unproven route.
 */
async function probeInversePsm(signal: AbortSignal, ctx?: AdapterContext): Promise<InversePsmProbe | "blocked" | null> {
  const onchain = makeOnchainCallers({ chain: "ethereum" }, { signal, ctx });
  try {
    // Six reads would exceed the four-in-flight adapter fan-out bound; identity
    // words first, then the two capacity legs.
    const [vaultHex, collateralHex, dolaHex, fedHex] = await mapWithConcurrency(
      [PSM_VAULT_SELECTOR, PSM_COLLATERAL_SELECTOR, PSM_DOLA_SELECTOR, PSM_FED_SELECTOR],
      4,
      (selector) => onchain.raw(INVERSE_PSM_ADDRESS, selector),
    );
    throwIfAborted(signal);

    const vault = vaultHex ? decodeStrictAddressWord(vaultHex as `0x${string}`) : null;
    const collateral = collateralHex ? decodeStrictAddressWord(collateralHex as `0x${string}`) : null;
    const dola = dolaHex ? decodeStrictAddressWord(dolaHex as `0x${string}`) : null;
    const fed = fedHex ? decodeStrictAddressWord(fedHex as `0x${string}`) : null;
    if ((vault != null && vault !== INVERSE_PSM_VAULT_ADDRESS) ||
        (collateral != null && collateral !== INVERSE_PSM_COLLATERAL_ADDRESS) ||
        (dola != null && dola !== INVERSE_PSM_DOLA_ADDRESS) ||
        (fed != null && fed !== INVERSE_PSM_FED_ADDRESS)) return "blocked";
    if (!vault || !collateral || !dola || !fed) return null;

    const [supplyRaw, maxWithdrawRaw] = await Promise.all([
      onchain.uint256(INVERSE_PSM_ADDRESS, PSM_SUPPLY_SELECTOR),
      onchain.uint256(
        INVERSE_PSM_VAULT_ADDRESS,
        encodeAddressCallData(VAULT_MAX_WITHDRAW_SELECTOR, INVERSE_PSM_ADDRESS),
      ),
    ]);

    const partial = supplyRaw == null || maxWithdrawRaw == null;
    const bindingRaw = partial ? supplyRaw ?? maxWithdrawRaw : supplyRaw < maxWithdrawRaw ? supplyRaw : maxWithdrawRaw;
    if (bindingRaw == null) return null;
    if (partial && bindingRaw === 0n) return "blocked";
    const capacityUsd = decimalNumberFromBigInt(bindingRaw, INVERSE_PSM_DECIMALS);
    if (!Number.isFinite(capacityUsd) || capacityUsd < 0) return null;

    return {
      capacityUsd,
      supplyRaw: supplyRaw?.toString() ?? null,
      vaultWithdrawableRaw: maxWithdrawRaw?.toString() ?? null,
    };
  } catch (error) {
    rethrowIfAborted(error, signal);
    return null;
  }
}

/**
 * Same-run read of the DOLA -> USDS sell fee, in basis points. The getter is
 * already denominated in bps and is gov-settable, so a failed read falls back to
 * the reviewed cost model instead of publishing a fee this run could not observe.
 */
async function probeInversePsmSellFeeBps(signal: AbortSignal, ctx?: AdapterContext): Promise<number | null> {
  const onchain = makeOnchainCallers({ chain: "ethereum" }, { signal, ctx });
  try {
    const raw = await onchain.uint256(INVERSE_PSM_ADDRESS, PSM_SELL_FEE_BPS_SELECTOR);
    if (raw == null || raw < 0n || raw > BigInt(INVERSE_PSM_BPS_DENOMINATOR)) return null;
    return Number(raw);
  } catch (error) {
    rethrowIfAborted(error, signal);
    return null;
  }
}


const FRONTIER_REPAYMENTS_URL = "https://www.inverse.finance/api/transparency/repayments-v2?v=3";

const FrontierRepaymentsResponseSchema = z.object({
  timestamp: z.union([z.number(), z.string()]).optional(),
  lastBlock: z.number().optional(),
  badDebts: z.object({ DOLA: z.object({ frontierBadDebtBalance: z.number().optional() }).optional() }).optional(),
});
type FrontierRepaymentsResponse = z.output<typeof FrontierRepaymentsResponseSchema>;

async function readFrontierBadDebt(
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<FrontierRepaymentsResponse | null> {
  try {
    const rawPayload = await fetchJsonWithRetry<unknown>(
      FRONTIER_REPAYMENTS_URL, signal, 12_000, ctx, { maxRetries: 0 },
    );
    const parsed = FrontierRepaymentsResponseSchema.safeParse(rawPayload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(
        `dola-inverse Frontier repayments payload failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`,
      );
    }
    return parsed.data;
  } catch (error) {
    rethrowIfAborted(error, signal);
    return null;
  }
}

/** Invalid-feed API rows mask debt and omit inventory; repair both, never infer zero. */
async function readFirmInventory(
  payload: FirmMarketsResponse,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<{ payload: FirmMarketsResponse; maskedMarkets: number; repairedMarkets: number }> {
  const onchain = makeOnchainCallers({ chain: "ethereum" }, { signal, ctx });
  let maskedMarkets = 0;
  let repairedMarkets = 0;
  const markets: FirmMarket[] = [];
  for (const market of payload.markets) {
    if (!market.hasNowInvalidFeed) {
      markets.push(market);
      continue;
    }
    maskedMarkets++;
    let repaired: FirmMarket = { ...market, dolaLiquidity: undefined };
    if (market.address && /^0x[0-9a-fA-F]{40}$/.test(market.address)) {
      try {
        // Sequential after the existing FiRM/PSM requests have consumed bodies.
        const debt = await onchain.uint256(market.address, "0xfc7b9c18");
        const idle = await onchain.uint256(
          INVERSE_PSM_DOLA_ADDRESS, encodeBalanceOfCallData(market.address),
        );
        if (debt != null && idle != null && debt >= 0n && idle >= 0n) {
          const totalDebt = decimalNumberFromBigInt(debt, 18);
          const dolaLiquidity = decimalNumberFromBigInt(idle, 18);
          if (Number.isFinite(totalDebt) && Number.isFinite(dolaLiquidity)) {
            repaired = { ...market, totalDebt, dolaLiquidity };
            repairedMarkets++;
          }
        }
      } catch (error) {
        rethrowIfAborted(error, signal);
      }
    }
    markets.push(repaired);
  }
  return { payload: { ...payload, markets }, maskedMarkets, repairedMarkets };
}
export const fetchDolaInverseReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const primaryInput = requireJsonInputFromConfig(config, "dola-inverse");
  const [firm, psmRead, fee] = await Promise.allSettled([
    readFirmMarkets(config, primaryInput.url, signal, ctx),
    probeInversePsm(signal, ctx),
    probeInversePsmSellFeeBps(signal, ctx),
  ]);
  const probe = requireReserveRead(psmRead);
  const blocked = probe === "blocked" || probe?.capacityUsd === 0;
  const sellFeeBps = requireReserveRead(fee, blocked);
  const limits = { capacityUsd: probe === "blocked" ? undefined : probe?.capacityUsd, feeBps: sellFeeBps ?? undefined };
  const payload = requireReserveRead(firm, blocked, limits);
  // Finish consuming FiRM and RPC response bodies before adding another request
  // to the trigger-wide connection budget.
  const repayments = await readFrontierBadDebt(signal, ctx);
  const inventory = await readFirmInventory(payload, signal, ctx);
  const repaymentTimestamp = parseTimestampLikeToUnixSeconds(repayments?.timestamp);
  const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  const maxRepaymentAgeSec = config.scoring?.maxSourceAgeSec
    ?? DASHBOARD_SOURCE_MAX_AGE_SEC;
  const frontierBadDebtBalance = repaymentTimestamp != null && repaymentTimestamp <= nowSec
    && nowSec - repaymentTimestamp <= maxRepaymentAgeSec && Number.isSafeInteger(repayments?.lastBlock)
    && repayments!.lastBlock! > 0 ? repayments?.badDebts?.DOLA?.frontierBadDebtBalance : null;
  const cached = ctx?.db ? await loadStablecoinsCache(ctx.db, { mode: "lenient", contract: "critical-fields" }) : null;
  const supplyCoin = cached && hasUsableStablecoinsPayload(cached)
    && cached.updatedAt != null && (ctx?.nowSec ?? Math.floor(Date.now() / 1000)) - cached.updatedAt <= 7200
    ? cached.payload.peggedAssets.find((asset) => asset.id === coin.id)
    : undefined;
  const circulatingUsd = getCirculatingRawOrNull(supplyCoin);
  const supplyUsd = circulatingUsd !== null && circulatingUsd > 0 ? circulatingUsd : undefined;
  // Provider circulation is already USD-valued. Convert to DOLA face units
  // before subtracting token balances; do not alter public supply ingestion.
  const dolaPriceUsd = supplyCoin?.price;
  const grossClaimsDola = supplyUsd != null && dolaPriceUsd != null
    && Number.isFinite(dolaPriceUsd) && dolaPriceUsd > 0 ? supplyUsd / dolaPriceUsd : undefined;
  const adapted = adaptFirmMarkets(
    inventory.payload, grossClaimsDola, frontierBadDebtBalance, dolaGrossClaimsBasis(supplyCoin ? cached?.updatedAt : null),
  );
  const warnings: LiveReserveWarning[] = listUnexpectedDolaAssets(inventory.payload).map((asset) => reserveDegradedWarning(
    "unknown-asset",
    `DOLA FiRM asset bucketed into other: ${asset}`,
  ));
  if (supplyUsd == null) {
    warnings.push(reserveDegradedWarning("dola-supply-unavailable", "Fresh circulating supply unavailable; whole-token claims cannot be measured"));
  }
  if (supplyUsd != null && grossClaimsDola == null) {
    warnings.push(reserveDegradedWarning("dola-price-unavailable", "DOLA price unavailable; provider USD circulation cannot be reconciled to token-unit debt and inventory"));
  }
  if (!adapted.metadata?.inventoryComplete || (grossClaimsDola != null && !adapted.metadata?.inventoryReconciled)) {
    warnings.push(reserveDegradedWarning(
      "dola-inventory-unreconciled",
      adapted.metadata?.grossClaimsBasis === "provider-net-of-firm-idle"
        ? "FiRM inventory was incomplete or provider claims (already net of FiRM idle DOLA) did not cover FiRM debt; unresolved claims retained"
        : "Complete FiRM idle inventory did not reconcile to gross claims and debt; own-token netting withheld and unresolved claims retained",
    ));
  }
  if (supplyUsd != null && adapted.metadata?.frontierBadDebtUsd == null) {
    warnings.push(reserveInfoWarning(
      "dola-frontier-bad-debt-unavailable",
      "Frontier repayments did not yield a fresh finite balance within unresolved claims; the whole residual remains insufficient-evidence",
    ));
  }
  const psm = probe === "blocked" || probe?.supplyRaw == null || probe.vaultWithdrawableRaw == null ? null : probe;
  if (psm == null) {
    warnings.push(
      reserveInfoWarning(
        "dola-psm-unreadable",
        `Inverse PSM ${INVERSE_PSM_ADDRESS} did not return a matching vault()/collateral()/DOLA()/fed()/supply() set this run; redemption telemetry withheld`,
      ),
    );
  }

  return {
    ...(probe === "blocked" ? { redemptionHoldBlocked: true } : {}),
    ...(psm == null ? { redemptionHoldLimits: limits } : {}),
    ...adapted,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...adapted.metadata,
      ...(supplyUsd != null ? { supplyUsd } : {}),
      ...(grossClaimsDola != null ? { dolaPriceUsd } : {}),
      maskedFeedMarkets: inventory.maskedMarkets,
      repairedFeedMarkets: inventory.repairedMarkets,
      inventoryConservationScope: "All returned FiRM markets, including zero-debt markets; invalid-feed rows require same-run debt and DOLA balance repair. No independent Fed-globalSupply completeness witness or circular-LP net-solvency claim.",
      ...(adapted.metadata?.frontierBadDebtUsd != null
        ? { frontierBadDebtTimestamp: repaymentTimestamp, frontierBadDebtBlock: repayments?.lastBlock }
        : {}),
      ...(psm != null
        ? {
            psmSupplyRaw: psm.supplyRaw,
            psmVaultWithdrawableRaw: psm.vaultWithdrawableRaw,
            redemption: {
              capacityUsd: psm.capacityUsd,
              capacityKind: "live-direct" as const,
              freshnessKind: "same-run-onchain" as const,
              holderEligibility: "any-holder" as const,
              settlementDelaySec: 0,
              // The PSM exposes no pause surface and its Controller is a
              // permissive stub, so an empty PSM is not a paused one. Zero
              // measured capacity is no evidence of an open route either, so
              // openness is asserted only when the route can actually pay out.
              ...(psm.capacityUsd > 0
                ? {
                    routeStatus: "open" as const,
                    routeStatusSource: "onchain" as const,
                    routeStatusReason: `Inverse PSM ${INVERSE_PSM_ADDRESS} read in the same run: vault() is sUSDS, collateral() is USDS, supply() is ${psm.supplyRaw} and sUSDS maxWithdraw() is ${psm.vaultWithdrawableRaw} (18 decimals)`,
                  }
                : {}),
              ...(sellFeeBps != null ? { feeBps: sellFeeBps } : {}),
              sourceUrls: [primaryInput.url, INVERSE_PSM_DOC_URL],
            },
          }
        : {}),
    },
  };
};
