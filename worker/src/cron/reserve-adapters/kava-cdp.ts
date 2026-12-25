import { z } from "zod";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { rethrowIfAborted, throwIfAborted } from "../../lib/abort";
import {
  fetchJsonWithRetry,
  isHttpJsonInput,
  notApplicableFreshnessMetadata,
  parseBoundedDecimals,
  requireJsonInput,
  reserveDegradedWarning,
  reserveFatalWarning,
  reserveInfoWarning,
  slicesFromValues,
  valueUsdFromBigIntPrice,
} from "./helpers";
import {
  KavaBlockSchema,
  parseFinitePositiveDecimal,
  validateKavaBlockHeader,
  type KavaBlockPayload,
} from "../../lib/kava-lcd";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";

const ADAPTER_KEY = "kava-cdp";
// Leave room for finalization inside the normal 20s adapter attempt.
const KAVA_LCD_TOTAL_TIMEOUT_MS = 18_000;
const KAVA_USDX_MARKET_ID = "usdx:usd";

// USDX is Kava-native: 6 decimals on both the bank supply (10,001,377.482335
// observed 2026-09-09) and the CDP principal ledger.
const USDX_DENOM = "usdx";
const USDX_DECIMALS = 6;

const KAVA_CDP_PROOF_KIND = "kava-cdp-module-totals";

const KavaAmountSchema = z.object({
  denom: z.string(),
  amount: z.string(),
});

const KavaCdpTotalsSchema = z.object({
  total_collateral: z.array(
    z.object({
      collateral_type: z.string(),
      amount: KavaAmountSchema,
    }),
  ),
});

const KavaCdpPrincipalSchema = z.object({
  total_principal: z.array(
    z.object({
      collateral_type: z.string(),
      amount: KavaAmountSchema,
    }),
  ),
});

const KavaCdpParamsSchema = z.object({
  params: z.object({
    collateral_params: z.array(
      z.object({
        denom: z.string(),
        type: z.string(),
        spot_market_id: z.string(),
        conversion_factor: z.string(),
        liquidation_ratio: z.string(),
      }),
    ),
  }),
});

const KavaPricefeedPricesSchema = z.object({
  prices: z.array(
    z.object({
      market_id: z.string(),
      price: z.string(),
    }),
  ),
});

const KavaBankSupplySchema = z.object({
  amount: KavaAmountSchema,
});

export type KavaCdpTotalsPayload = z.infer<typeof KavaCdpTotalsSchema>;
export type KavaCdpPrincipalPayload = z.infer<typeof KavaCdpPrincipalSchema>;
export type KavaCdpParamsPayload = z.infer<typeof KavaCdpParamsSchema>;
export type KavaPricefeedPricesPayload = z.infer<typeof KavaPricefeedPricesSchema>;
export type KavaBankSupplyPayload = z.infer<typeof KavaBankSupplySchema>;

export type { KavaBlockPayload } from "../../lib/kava-lcd";

// Reviewed per-denom slice identity for every collateral denom the Kava CDP
// module has ever admitted (2026-08-28 CDP inventory refresh). Risk tiers match
// the shared canonical reserve-asset taxonomy: stablecoins low, wrapped BTC/XRP
// medium, volatile native assets high, governance tokens very-high.
const COLLATERAL_DENOM_SLICE_META: Record<string, { name: string; risk: ReserveSlice["risk"] }> = {
  bnb: { name: "BNB", risk: "high" },
  btcb: { name: "BTCB", risk: "medium" },
  hbtc: { name: "HBTC", risk: "medium" },
  xrpb: { name: "XRPB", risk: "medium" },
  busd: { name: "BUSD", risk: "low" },
  "erc20/tether/usdt": { name: "USDT", risk: "low" },
  ukava: { name: "KAVA", risk: "high" },
  hard: { name: "HARD", risk: "very-high" },
  swp: { name: "SWP", risk: "very-high" },
};

/**
 * Denoms whose Kava oracle market is another asset's price. Kava prices HBTC as
 * bitcoin, but its only open market (Curve, under $5 of daily volume) quoted
 * 0.048 BTC on 2026-12-25. Neither figure supports a dollar total, so the book
 * keeps Kava's own weights and publishes no reserve total or ratio.
 */
const PROXY_PRICED_DENOMS: ReadonlySet<string> = new Set(["hbtc"]);

export interface KavaCdpState {
  collateral: KavaCdpTotalsPayload;
  principal: KavaCdpPrincipalPayload;
  params: KavaCdpParamsPayload;
  prices: KavaPricefeedPricesPayload;
  supply: KavaBankSupplyPayload;
  block: KavaBlockPayload;
  /** Attempt start time (Unix seconds) used to age-check the pinned block. */
  nowSec: number;
}

function parseAmountUnits(raw: string, label: string): bigint {
  try {
    const value = BigInt(raw);
    if (value < 0n) throw new Error("negative");
    return value;
  } catch {
    throw new Error(`${ADAPTER_KEY}: ${label} amount is not a non-negative integer string: ${raw.slice(0, 32)}`);
  }
}

interface CollateralParam {
  denom: string;
  spotMarketId: string;
  decimals: number;
}

interface PricedCollateralDenom {
  denom: string;
  name: string;
  risk: ReserveSlice["risk"];
  valueUsd: number;
  unreviewed?: true;
}

export function adaptKavaCdpState(state: KavaCdpState): AdapterResult {
  const warnings: LiveReserveWarning[] = [];

  const { header } = state.block.block;
  const blockPin = validateKavaBlockHeader(header, state.nowSec);
  if (blockPin == null) {
    throw new Error(`${ADAPTER_KEY}: latest block identity or freshness validation failed`);
  }
  const { blockHeight } = blockPin;

  const priceMap = new Map<string, number>();
  for (const market of state.prices.prices) {
    const price = parseFinitePositiveDecimal(market.price);
    if (price != null) priceMap.set(market.market_id, price);
  }
  const usdxPrice = priceMap.get(KAVA_USDX_MARKET_ID);
  if (usdxPrice == null) {
    throw new Error(`${ADAPTER_KEY}: USDX liability price market ${KAVA_USDX_MARKET_ID} is missing from the pricefeed`);
  }

  // ── Collateral params (spot market + denom decimals per type) ────────────
  const paramsByType = new Map<string, CollateralParam>();
  for (const row of state.params.params.collateral_params) {
    if (paramsByType.has(row.type)) {
      throw new Error(`${ADAPTER_KEY}: duplicate collateral param row for type ${row.type}`);
    }
    const decimals = parseBoundedDecimals(Number(row.conversion_factor));
    if (decimals == null) {
      throw new Error(`${ADAPTER_KEY}: collateral type ${row.type} has an invalid conversion_factor`);
    }
    paramsByType.set(row.type, { denom: row.denom, spotMarketId: row.spot_market_id, decimals });
  }

  // ── Principal (USDX debt per collateral type) ────────────────────────────
  const principalTokensByType = new Map<string, number>();
  let principalTokens = 0;
  for (const row of state.principal.total_principal) {
    if (principalTokensByType.has(row.collateral_type)) {
      throw new Error(`${ADAPTER_KEY}: duplicate principal row for type ${row.collateral_type}`);
    }
    if (row.amount.denom !== USDX_DENOM) {
      throw new Error(`${ADAPTER_KEY}: principal row for ${row.collateral_type} is denominated in ${row.amount.denom}, expected ${USDX_DENOM}`);
    }
    const tokens = Number(parseAmountUnits(row.amount.amount, `principal(${row.collateral_type})`)) / 10 ** USDX_DECIMALS;
    if (!Number.isFinite(tokens)) {
      throw new Error(`${ADAPTER_KEY}: principal for ${row.collateral_type} overflows the number range`);
    }
    principalTokensByType.set(row.collateral_type, tokens);
    principalTokens += tokens;
  }

  const pricedByDenom = new Map<string, PricedCollateralDenom>();
  const unpricedTypes: string[] = [];
  let unpricedPrincipalTokens = 0;
  const collateralTypes = new Set<string>();

  for (const row of state.collateral.total_collateral) {
    if (collateralTypes.has(row.collateral_type)) {
      throw new Error(`${ADAPTER_KEY}: duplicate collateral row for type ${row.collateral_type}`);
    }
    collateralTypes.add(row.collateral_type);
    const rawAmount = parseAmountUnits(row.amount.amount, `collateral(${row.collateral_type})`);
    const param = paramsByType.get(row.collateral_type);
    if (param == null) {
      if (rawAmount === 0n) continue;
      unpricedTypes.push(row.collateral_type);
      unpricedPrincipalTokens += principalTokensByType.get(row.collateral_type) ?? 0;
      continue;
    }
    if (row.amount.denom !== param.denom) {
      throw new Error(`${ADAPTER_KEY}: collateral row for ${row.collateral_type} is denominated in ${row.amount.denom}, expected ${param.denom}`);
    }
    if (rawAmount === 0n) continue;
    const price = priceMap.get(param.spotMarketId);
    const valueUsd = price == null ? Number.NaN : valueUsdFromBigIntPrice(rawAmount, param.decimals, price);
    if (!Number.isFinite(valueUsd) || valueUsd <= 0) {
      unpricedTypes.push(row.collateral_type);
      unpricedPrincipalTokens += principalTokensByType.get(row.collateral_type) ?? 0;
      continue;
    }
    const existing = pricedByDenom.get(param.denom);
    if (existing) {
      existing.valueUsd += valueUsd;
    } else {
      const meta = COLLATERAL_DENOM_SLICE_META[param.denom];
      if (!meta) {
        warnings.push(reserveInfoWarning(
          "unreviewed-collateral-denom",
          `${ADAPTER_KEY}: collateral denom ${param.denom} has no reviewed slice metadata; published with conservative risk`,
        ));
      }
      pricedByDenom.set(param.denom, {
        denom: param.denom,
        name: meta?.name ?? param.denom.split("/").pop()!.toUpperCase(),
        risk: meta?.risk ?? "high",
        valueUsd,
        ...(meta ? {} : { unreviewed: true as const }),
      });
    }
  }

  for (const [type, tokens] of principalTokensByType) {
    if (!collateralTypes.has(type) && tokens > 0) {
      unpricedTypes.push(type);
      unpricedPrincipalTokens += tokens;
    }
  }
  const totalCollateralUsd = [...pricedByDenom.values()].reduce((sum, row) => sum + row.valueUsd, 0);
  // A priced denom without reviewed slice metadata is valued but unclassified:
  // its conservative fallback bucket is still unknown exposure.
  const unreviewedCollateralUsd = [...pricedByDenom.values()]
    .reduce((sum, row) => sum + (row.unreviewed ? row.valueUsd : 0), 0);
  if (unpricedTypes.length > 0) {
    return {
      slices: [],
      warnings: [reserveFatalWarning("collateral-coverage-incomplete",
        `${ADAPTER_KEY}: collateral value unavailable for type(s): ${unpricedTypes.sort().join(", ")}`)],
      metadata: { details: {
        measuredCollateralUsd: totalCollateralUsd,
        measuredCollateral: [...pricedByDenom.values()],
        unpricedCollateralTypes: unpricedTypes,
        unpricedPrincipalTokens,
        unpricedPrincipalPct: principalTokens > 0 ? (unpricedPrincipalTokens / principalTokens) * 100 : undefined,
      } },
    };
  }
  if (!(totalCollateralUsd > 0)) {
    throw new Error(`${ADAPTER_KEY}: no priced collateral value could be measured`);
  }

  const supplyRow = state.supply.amount;
  if (supplyRow.denom !== USDX_DENOM) {
    throw new Error(`${ADAPTER_KEY}: bank supply row is denominated in ${supplyRow.denom}, expected ${USDX_DENOM}`);
  }
  const supplyTokens = Number(parseAmountUnits(supplyRow.amount, "supply")) / 10 ** USDX_DECIMALS;
  if (!Number.isFinite(supplyTokens) || supplyTokens <= 0) {
    throw new Error(`${ADAPTER_KEY}: bank supply is not a finite positive token count`);
  }

  // USDX trades below par (0.66 observed), so the liability is valued at the
  // live pricefeed price rather than assumed to be one dollar per USDX.
  const totalLiabilitiesUsd = principalTokens * usdxPrice;
  const collateralizationRatio = totalLiabilitiesUsd > 0 ? totalCollateralUsd / totalLiabilitiesUsd : undefined;
  const proxyPricedUsd = [...pricedByDenom.values()]
    .reduce((sum, row) => sum + (PROXY_PRICED_DENOMS.has(row.denom) ? row.valueUsd : 0), 0);
  if (proxyPricedUsd > 0) {
    warnings.push(reserveInfoWarning(
      "collateral-proxy-priced",
      `${ADAPTER_KEY}: Kava's oracle values ${(proxyPricedUsd / totalCollateralUsd * 100).toFixed(1)}% of collateral at another asset's price; reserve total and ratio withheld`,
    ));
  }
  // A withheld ratio cannot also support a coverage claim.
  if (proxyPricedUsd === 0 && collateralizationRatio != null && collateralizationRatio < 1) {
    warnings.push(reserveDegradedWarning(
      "reserve-undercollateralized",
      `${ADAPTER_KEY}: CDP collateral covers ${(collateralizationRatio * 100).toFixed(2)}% of market-valued USDX principal`,
    ));
  }

  const slices = slicesFromValues(
    [...pricedByDenom.values()].map((row) => ({
      sourceKey: `${ADAPTER_KEY}:${row.denom}`,
      name: row.name,
      value: row.valueUsd,
      risk: row.risk,
    })),
  );

  const details = {
    proofKind: KAVA_CDP_PROOF_KIND,
    chainId: header.chain_id,
    blockHeight,
    blockTimeIso: header.time,
    usdxPriceUsd: usdxPrice,
    principalUsdxTokens: principalTokens,
    ...(proxyPricedUsd > 0 ? { oracleValuedCollateralUsd: totalCollateralUsd, proxyPricedCollateralUsd: proxyPricedUsd } : {}),
    collateralTypes: [...collateralTypes].sort().map((type) => {
      const param = paramsByType.get(type);
      return {
        type,
        denom: param?.denom ?? null,
        marketId: param?.spotMarketId ?? null,
        priced: param != null && priceMap.has(param.spotMarketId),
      };
    }),
  };

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata(details),
      ...(proxyPricedUsd > 0
        ? { ratioUnavailableReason: "not-comparable" as const }
        : { totalReserveUsd: totalCollateralUsd, ...(collateralizationRatio !== undefined ? { collateralizationRatio } : {}) }),
      totalLiabilitiesUsd,
      supplyTokens,
      supplyUsd: supplyTokens * usdxPrice,
      // An unpriced collateral type fails the attempt above; priced denoms
      // without reviewed slice metadata are the only unknown exposure.
      unknownExposurePct: (unreviewedCollateralUsd / totalCollateralUsd) * 100,
    },
  };
}

function parsePayload<T>(schema: z.ZodType<T>, payload: unknown, label: string): T {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new Error(`${ADAPTER_KEY}: ${label} response failed schema validation`);
  }
  return result.data;
}

async function fetchKavaCdpReservesFromInput(
  totalCollateralUrl: string,
  nowSec: number,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const lcdBase = new URL(totalCollateralUrl).origin;
  const readLcd = (url: string) => {
    throwIfAborted(signal);
    return fetchJsonWithRetry(url, signal, 12_000, ctx, { redirect: "manual" });
  };

  // Sequential reads keep the attempt inside the orchestrator's shared
  // connection budget; every fetch runs through the adapter I/O limiter and
  // binds all six module/block reads to one LCD origin.
  const collateral = parsePayload(
    KavaCdpTotalsSchema,
    await readLcd(totalCollateralUrl),
    "totalCollateral",
  );
  const principal = parsePayload(
    KavaCdpPrincipalSchema,
    await readLcd(`${lcdBase}/kava/cdp/v1beta1/totalPrincipal`),
    "totalPrincipal",
  );
  const params = parsePayload(
    KavaCdpParamsSchema,
    await readLcd(`${lcdBase}/kava/cdp/v1beta1/params`),
    "cdp params",
  );
  const prices = parsePayload(
    KavaPricefeedPricesSchema,
    await readLcd(`${lcdBase}/kava/pricefeed/v1beta1/prices`),
    "pricefeed prices",
  );
  const supply = parsePayload(
    KavaBankSupplySchema,
    await readLcd(`${lcdBase}/cosmos/bank/v1beta1/supply/by_denom?denom=${USDX_DENOM}`),
    "bank supply",
  );
  const block = parsePayload(
    KavaBlockSchema,
    await readLcd(`${lcdBase}/cosmos/base/tendermint/v1beta1/blocks/latest`),
    "latest block",
  );

  return adaptKavaCdpState({ collateral, principal, params, prices, supply, block, nowSec });
}

export const fetchKavaCdpReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const input = requireJsonInput(config.inputs.primary, ADAPTER_KEY);
  const candidateUrls = [
    input.url,
    ...(config.inputs.fallbacks ?? []).filter(isHttpJsonInput).map((fallback) => fallback.url),
  ];

  const timeoutMs = Math.min(KAVA_LCD_TOTAL_TIMEOUT_MS, (ctx?.attemptDeadlineMs ?? Infinity) - Date.now());
  const timeoutReason = "kava-cdp LCD deadline exceeded";
  throwIfAborted(signal);
  if (timeoutMs <= 0) throw new Error(timeoutReason);
  const deadline = createTimeoutSignal({ timeoutMs, timeoutReason, parentSignal: signal });
  const lcdContext = { ...ctx, abortSignal: deadline.signal };
  try {
    let lastError: unknown = null;
    for (const totalCollateralUrl of candidateUrls) {
      const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1_000);
      try {
        const result = await fetchKavaCdpReservesFromInput(totalCollateralUrl, nowSec, deadline.signal, lcdContext);
        throwIfAborted(deadline.signal);
        return result;
      } catch (error) {
        rethrowIfAborted(error, deadline.signal);
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  } finally {
    deadline.dispose();
  }
};
