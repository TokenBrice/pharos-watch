import { z } from "zod";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { USER_AGENT } from "../../lib/constants";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { fetchJsonWithSchema } from "../../lib/fetch-retry";
import { MIN_LENDING_POOL_APY, MIN_SAFETY_SCORE_FOR_YIELD } from "../../lib/yield-config/policy";
import { YIELD_VARIANT_MAP } from "../../lib/yield-config/yield-config-variants";
import { getComparisonAnchorStaleThresholdMs, STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import { buildOnChainSourceKey } from "../../lib/yield-utils";
import { isDeterministicApyWithinSanityBounds } from "../yield-helpers";
import { deriveOnChainRateObservation } from "./resolve-returns";
import { OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS, yieldTokenTvlUsd, type YieldPriceMap } from "./sources-rpc";
import type { ResolvedYield } from "./types";

const NATIVE_YIELD_FUTURE_SKEW_SEC = 5 * 60;
const XPR_INFO_HOSTS = [
  "https://proton.greymass.com",
  "https://api-xprnetwork-main.saltant.io",
] as const;
const XPR_HYPERION_HOSTS = [
  "https://api-xprnetwork-main.saltant.io",
  "https://proton.eosusa.io",
] as const;
const XPR_REQUEST_TIMEOUT_MS = 4_500;

async function read<T extends z.ZodType>(
  url: string,
  schema: T,
  signal: AbortSignal,
  body?: string,
  timeoutMs = OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
): Promise<z.infer<T>> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": USER_AGENT };
  if (body != null) headers["Content-Type"] = "application/json";
  const result = await fetchJsonWithSchema(url, schema, {
    signal, redirect: "manual", headers,
    ...(body == null ? {} : { method: "POST", body }),
  }, 0, { timeoutMs, maxResponseBytes: 32_768 });
  signal.throwIfAborted();
  if (!result?.success || result.response.status !== 200) throw new Error("native-yield:invalid-response");
  return result.body;
}

async function readFirstHost<T extends z.ZodType>(
  hosts: readonly string[],
  path: string,
  schema: T,
  signal: AbortSignal,
  timeoutMs = XPR_REQUEST_TIMEOUT_MS,
): Promise<{ host: string; data: z.infer<T>; failed: string[] }> {
  let lastError: unknown = new Error("native-yield:invalid-response");
  const failed: string[] = [];
  for (const host of hosts) {
    try {
      return { host, data: await read(`${host}${path}`, schema, signal, undefined, timeoutMs), failed };
    } catch (error) {
      if (signal.aborted) throw error;
      failed.push(host);
      lastError = error;
    }
  }
  throw lastError;
}

function requireFresh(observedAt: number, startSec: number, nowSec = Math.floor(Date.now() / 1000)): void {
  const upperBoundSec = Math.min(startSec + NATIVE_YIELD_FUTURE_SKEW_SEC, Math.max(startSec, nowSec));
  if (!Number.isSafeInteger(startSec) || !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      observedAt > upperBoundSec || (startSec - observedAt) * 1000 > STALE_THRESHOLD_MS) {
    throw new Error("native-yield:invalid-clock");
  }
}

function eligible(score: number | undefined): boolean {
  return score != null && Number.isFinite(score) && score >= MIN_SAFETY_SCORE_FOR_YIELD && score <= 100;
}

const xprTime = z.string().datetime({ local: true, precision: 3 }).transform((s) => Date.parse(s.endsWith("Z") ? s : s + "Z"));
const xprInfo = z.object({
  chain_id: z.literal("384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0"),
  last_irreversible_block_num: z.number().int().positive(),
  last_irreversible_block_time: xprTime,
});
const xmd = z.object({ sym: z.literal("6,XMD"), contract: z.literal("xmd.token") });
const quantity = z.object({
  contract: z.literal("xmd.token"),
  quantity: z.string().regex(/^(0|[1-9]\d{0,12})\.\d{6} XMD$/)
    .transform((s) => BigInt(s.slice(0, -4).replace(".", ""))),
});
const market = z.object({
  underlying_symbol: xmd,
  share_symbol: z.object({ sym: z.literal("6,LXMD"), contract: z.literal("shares.loan") }),
  stable_loans_enabled: z.literal(false),
  total_stable_borrows: quantity,
  total_variable_borrows: quantity,
  total_reserves: quantity,
  variable_accrual_time: xprTime,
  reserve_factor: z.number().min(0).max(1),
  variable_interest_model: z.object({
    base_rate_half_second: z.number().nonnegative(),
    slope_half_second: z.number().nonnegative(),
    jump_slope_half_second: z.number().nonnegative(),
    kink: z.number().gt(0).lt(1),
  }),
});

// Hyperion "before" is inclusive. Require the index to cover the entire pin,
// including unchanged rows (e.g. deposit permissions can be months old).
async function xprRow<T extends z.ZodType>(
  info: z.infer<typeof xprInfo>,
  signal: AbortSignal,
  code: string,
  table: string,
  key: string,
  data: T,
  hosts: readonly string[],
) {
  const pin = info.last_irreversible_block_num;
  const path = "/v2/history/get_deltas" +
    `?code=${code}&scope=lending.loan&table=${table}&primary_key=${key}&before=${pin}&limit=1`;
  const { host, data: { deltas: [row] }, failed } = await readFirstHost(hosts, path, z.object({
    last_indexed_block: z.number().int().min(pin),
    deltas: z.tuple([z.object({
      code: z.literal(code), table: z.literal(table), scope: z.literal("lending.loan"),
      primary_key: z.literal(key), present: z.literal(1), data,
      block_num: z.number().int().positive().max(pin), timestamp: xprTime,
    })]),
  }), signal);
  if (!(row.timestamp <= info.last_irreversible_block_time)) throw new Error("xmd:unconfirmed-row");
  return { host, row, failed };
}

export async function fetchMetalXSource(
  startSec: number, signal: AbortSignal, prices: YieldPriceMap | undefined, safetyScore: number | undefined,
): Promise<ResolvedYield | null> {
  if (!eligible(safetyScore)) return null;
  const { data: info } = await readFirstHost(XPR_INFO_HOSTS, "/v1/chain/get_info", xprInfo, signal);
  requireFresh(Math.floor(info.last_irreversible_block_time / 1000), startSec);
  let hyperionHosts: readonly string[] = XPR_HYPERION_HOSTS;
  const updateHosts = (winner: string, failed: readonly string[]) => {
    const failedSet = new Set(failed);
    hyperionHosts = [winner, ...hyperionHosts.filter((h) => h !== winner && !failedSet.has(h))];
  };
  const marketRes = await xprRow(info, signal, "lending.loan", "markets", "1145919564", market, hyperionHosts);
  updateHosts(marketRes.host, marketRes.failed);
  const row = marketRes.row;
  const m = row.data;
  const sourceObservedAt = Math.floor(m.variable_accrual_time / 1000);
  requireFresh(sourceObservedAt, startSec);
  if (m.variable_accrual_time > row.timestamp || m.total_stable_borrows.quantity !== 0n) {
    throw new Error("xmd:unsupported-market");
  }
  const cashRes = await xprRow(info, signal, "xmd.token", "accounts", "4476248", z.object({
    amount: z.number().positive(), symbol: z.literal("XMD"),
  }), hyperionHosts);
  updateHosts(cashRes.host, cashRes.failed);
  const cash = cashRes.row;
  const units = Math.round(cash.data.amount * 1e6);
  if (!Number.isSafeInteger(units) || units / 1e6 !== cash.data.amount) throw new Error("xmd:cash-precision");
  const debt = m.total_variable_borrows.quantity;
  const liquidity = BigInt(units) + debt - m.total_reserves.quantity;
  if (liquidity <= debt) throw new Error("xmd:insufficient-cash");
  const sourceTvlUsd = yieldTokenTvlUsd(liquidity, 6, prices?.get("xmd-metal-dollar"));
  if (sourceTvlUsd == null) return null;

  // Metal X compounds variable borrow interest over a Gregorian year, then
  // applies utilization and the supplier fraction. Exclude LOAN incentives.
  const u = Number(debt) / Number(liquidity);
  const model = m.variable_interest_model;
  const rate = model.base_rate_half_second + (u < model.kink
    ? model.slope_half_second * u / model.kink
    : model.slope_half_second + model.jump_slope_half_second * (u - model.kink) / (1 - model.kink));
  const apy = 100 * u * (1 - m.reserve_factor) * Math.expm1(365.2425 * DAY_SECONDS * 2 * Math.log1p(rate));
  if (!isDeterministicApyWithinSanityBounds(apy) || apy < MIN_LENDING_POOL_APY) return null;
  await xprRow(info, signal, "lending.loan", "markets.enbl", "4476248", z.object({
    underlying_symbol: xmd, mint_enabled: z.literal(true), redeem_enabled: z.literal(true),
  }), hyperionHosts);
  return {
    dataSource: "onchain", chain: "xpr", sourceKey: buildOnChainSourceKey("xmd-metal-dollar"),
    yieldType: "lending-opportunity", yieldSource: "Metal X Lending (XMD, base only)", venueProtocol: "metal-x",
    sourceObservedAt, currentApy: apy, apyBase: apy, apyReward: null, exchangeRate: null,
    sourcePool: null, sourceTvlUsd, comparisonAnchorObservedAt: null,
  };
}

const issuer = "SPN5AKG35QZSK2M8GAMR4AFX45659RJHDW353HSG";
// Clarity contract-principal argument for the issuer's .staking-reserve-v1.
const reservePrincipal = "0x06162a554e032dff998a8882a98229fd214c54e2516f127374616b696e672d726573657276652d7631";
const stacksBlock = z.object({
  canonical: z.literal(true), height: z.number().int().positive(), block_time: z.number().int().positive(),
  index_block_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
});
const clarityUint = z.string().regex(/^0x0701[0-9a-f]{32}$/).transform((s) => BigInt("0x" + s.slice(6)));

export async function fetchHermeticaStakingSource(
  startSec: number, signal: AbortSignal, prices: YieldPriceMap | undefined, safetyScore: number | undefined, db: D1Database,
): Promise<ResolvedYield | null> {
  if (!eligible(safetyScore)) return null;
  const id = "usdh-hermetica";
  const variant = YIELD_VARIANT_MAP[id];
  if (variant?.variantSymbol !== "sUSDh" || variant.variantChain !== "stacks" || !variant.yieldSource) {
    throw new Error("hermetica:variant-mismatch");
  }
  const block = await read("https://api.hiro.so/extended/v2/blocks/latest", stacksBlock, signal);
  const observedAt = block.block_time;
  requireFresh(observedAt, startSec);
  const tip = block.index_block_hash.slice(2);
  async function call<T extends z.ZodType>(path: string, result: T, args: string[] = []) {
    const url = `https://api.hiro.so/v2/contracts/call-read/${issuer}/${path}?tip=${tip}`;
    const response = await read(url, z.object({ okay: z.literal(true), result: z.string() }), signal,
      JSON.stringify({ sender: issuer, arguments: args }));
    return result.parse(response.result);
  }
  await call("hq-v1/check-is-enabled", z.literal("0x0703"));
  await call("staking-state-v1/get-staking-enabled", z.literal("0x03"));
  const rate = await call("staking-v1-1/get-usdh-per-susdh", clarityUint);
  const reserve = await call("usdh-token-v1/get-balance", clarityUint, [reservePrincipal]);
  const shares = await call("susdh-token-v1/get-total-supply", clarityUint);
  // The contract returns par when either leg is zero. Never seed that fallback.
  if (reserve <= 0n || shares <= 0n || rate <= 0n || rate !== reserve * 100_000_000n / shares) {
    throw new Error("hermetica:unreconciled-rate");
  }
  const sourceTvlUsd = yieldTokenTvlUsd(reserve, 8, prices?.get(id));

  const sourceKey = buildOnChainSourceKey(id);
  const maxAge = getComparisonAnchorStaleThresholdMs("onchain", sourceKey) / 1000;
  const cutoff = observedAt - 7 * DAY_SECONDS;
  const anchor = await runWithOverloadRetry(() => db.prepare(
    `SELECT exchange_rate, source_observed_at FROM yield_history
      WHERE stablecoin_id = ? AND source_key = ? AND data_source = 'onchain'
        AND publication_state = 'published' AND recorded_at >= ?
        AND source_observed_at BETWEEN ? AND ?
      ORDER BY source_observed_at DESC, recorded_at DESC, rowid DESC LIMIT 1`,
  ).bind(id, sourceKey, startSec - maxAge, startSec - maxAge, cutoff)
    .first<{ exchange_rate: number; source_observed_at: number }>(), 3, signal);
  signal.throwIfAborted();
  if (anchor && (!Number.isFinite(anchor.exchange_rate) || anchor.exchange_rate <= 0 ||
      !Number.isSafeInteger(anchor.source_observed_at) || anchor.source_observed_at < startSec - maxAge ||
      anchor.source_observed_at > cutoff)) throw new Error("hermetica:invalid-anchor");
  const { source } = deriveOnChainRateObservation({
    id, symbol: "USDh", rate: Number(rate) / 1e8, startSec: observedAt, nativePoolId: null, sourceTvlUsd,
    previousRate: anchor ? { exchangeRate: anchor.exchange_rate, recordedAt: anchor.source_observed_at } : undefined,
  });
  if (!source) throw new Error("hermetica:invalid-return");
  if (source.observationKind !== "anchor-only" && sourceTvlUsd == null) return null;
  return {
    ...source, chain: variant.variantChain, yieldSource: variant.yieldSource,
    yieldType: "lending-opportunity", venueProtocol: "hermetica",
  };
}
