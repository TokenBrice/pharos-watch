import { z } from "zod";
import { base64ToBytes } from "@shared/lib/base64";
import type { PeggedAsset } from "../pegged-asset";
import { CIRCUIT_SOURCE } from "../constants";
import { fetchJsonWithRetry } from "../fetch-retry";
import { getRpcAuthHeaders, registryRpcUrls } from "../chain-registry";
import { throwIfAborted } from "../abort";
import { AUTHORITATIVE_MAX_BLOCK_AGE_SEC, PROTOCOL_REDEEM_SOURCE } from "./constants";
import {
  type CurrentPriceOverride,
  type LivePriceContext,
  type PriceSourceProvider,
} from "./helpers";

/**
 * Solayer sUSD (`susd-solayer`) has been in sunset since 2026-10-23. Its
 * program pays a fixed USDC amount per raw token, recorded in one SunsetInfo
 * account. The Token-2022 multiplier that wallets display is higher and no
 * longer describes what holders receive. The payout is a valuation per raw
 * token. A market parity check needs a separately observed price and reference
 * in the same unit.
 */
const SUSD_SOLAYER_ID = "susd-solayer";
const SUSD_PROGRAM = "s1aysqpEyZyijPybUV89oBGeooXrR22wMNLjnG2SWJA";
const SUSD_SUNSET_ACCOUNT = "EtKFLi9f8HnUpDbc9y8KeaA1dbYeYgUq34ruAJ9P2cZh";
// Discriminator (8), bump, active flag, then four little-endian u64s. Reviewed
// 2026-12-24 at slot 485368360 on two operators: 616,890.721093 raw sUSD at
// byte 10 and 707,958.346338 USDC at byte 26, both with 6 decimals. The burns
// and vault payouts of 2026-12-23 and 2026-12-24 match that ratio. The payout
// is USDC and is published at $1 per USDC.
const SUNSET_ACCOUNT_BYTES = 42;
/** First eight bytes of sha256("account:SunsetInfo"), read big-endian. */
const SUNSET_DISCRIMINATOR = 0xaef17d2dc1128119n;
const SUNSET_ACTIVE_OFFSET = 9;
const SUNSET_RAW_SUPPLY_OFFSET = 10;
const SUNSET_USDC_OFFSET = 26;

// A payout ratio outside this band is never published.
const SUSD_NAV_MIN_EXCHANGE_RATE = 0.5;
const SUSD_NAV_MAX_EXCHANGE_RATE = 10;

const SUSD_RPC_TIMEOUT_MS = 2_500;
const SUSD_SUNSET_RESPONSE_MAX_BYTES = 4_096;
const SUSD_BLOCK_TIME_MAX_BYTES = 4_096;
// Block-time freshness ceiling for the confirmed account read (same window the
// USDv Jupiter route uses for its Solana slot evidence).
const SUSD_OBSERVATION_MAX_AGE_SEC = AUTHORITATIVE_MAX_BLOCK_AGE_SEC;
const SUSD_MAX_FUTURE_SKEW_SEC = 60;

const SunsetAccountSchema = z.object({
  context: z.object({ slot: z.number().int().positive() }),
  value: z.object({
    owner: z.literal(SUSD_PROGRAM),
    data: z.tuple([z.string(), z.literal("base64")]),
  }),
});

/** Solana JSON-RPC envelope; `result` is admitted by each caller's own parser. */
const SolanaRpcEnvelopeSchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ code: z.number().optional() }).nullable().optional(),
});

/** USDC paid per raw sUSD from the pinned SunsetInfo account, or null on any drift. */
export function parseSusdSolayerSunsetPayout(payload: unknown): { slot: number; usdcPerRawToken: number } | null {
  const parsed = SunsetAccountSchema.safeParse(payload);
  if (!parsed.success) return null;
  const { context, value } = parsed.data;
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(value.data[0]);
  } catch {
    return null;
  }
  if (bytes.length !== SUNSET_ACCOUNT_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getBigUint64(0) !== SUNSET_DISCRIMINATOR || view.getUint8(SUNSET_ACTIVE_OFFSET) !== 1) return null;
  const rawSupply = Number(view.getBigUint64(SUNSET_RAW_SUPPLY_OFFSET, true));
  if (rawSupply === 0) return null;
  return { slot: context.slot, usdcPerRawToken: Number(view.getBigUint64(SUNSET_USDC_OFFSET, true)) / rawSupply };
}

export async function fetchSusdSolayerNavPrice(
  context: LivePriceContext,
  signal?: AbortSignal,
): Promise<CurrentPriceOverride | null> {
  const reject = (reason: string): null => {
    context.lastRejectionReason = `susd-nav:${reason}`;
    return null;
  };
  const configured = context.chainRpcs?.get("solana");
  const urls = [...new Set([...registryRpcUrls(configured), "https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"])];

  // Keep these reads serial with consumed bodies, preserving the cron trigger's
  // shared connection budget (docs/worker-and-api-limits.md).
  async function rpc(method: string, params: unknown[], maxResponseBytes: number): Promise<unknown> {
    for (const url of urls) {
      throwIfAborted(signal);
      const result = await fetchJsonWithRetry<unknown>(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getRpcAuthHeaders(url) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal,
        },
        0,
        { timeoutMs: SUSD_RPC_TIMEOUT_MS, maxResponseBytes },
      );
      if (!result?.response.ok) continue;
      const envelope = SolanaRpcEnvelopeSchema.safeParse(result.body);
      if (envelope.success && !envelope.data.error && envelope.data.result != null) return envelope.data.result;
    }
    return null;
  }

  const payout = parseSusdSolayerSunsetPayout(await rpc(
    "getAccountInfo",
    [SUSD_SUNSET_ACCOUNT, { encoding: "base64", commitment: "confirmed" }],
    SUSD_SUNSET_RESPONSE_MAX_BYTES,
  ));
  if (!payout) return reject("sunset-state");

  const blockTime = await rpc("getBlockTime", [payout.slot], SUSD_BLOCK_TIME_MAX_BYTES);
  if (typeof blockTime !== "number" || !Number.isInteger(blockTime) || blockTime <= 0) return reject("block-time");

  const nowSec = Math.floor(Date.now() / 1000);
  if (blockTime > nowSec + SUSD_MAX_FUTURE_SKEW_SEC) return reject("future-block");
  if (nowSec - blockTime > SUSD_OBSERVATION_MAX_AGE_SEC) return reject("stale-block");
  const price = payout.usdcPerRawToken;
  if (price < SUSD_NAV_MIN_EXCHANGE_RATE || price > SUSD_NAV_MAX_EXCHANGE_RATE) return reject("rate-band");

  return {
    price,
    source: PROTOCOL_REDEEM_SOURCE,
    confidence: "high",
    observedAt: blockTime,
    observedAtMode: "upstream",
  };
}

export const susdSolayerNavProvider: PriceSourceProvider = {
  source: PROTOCOL_REDEEM_SOURCE,
  liveCircuitSource: CIRCUIT_SOURCE.SUSD_SOLAYER_NAV,
  livePriority: 1,
  // Two serial body-consumed Solana RPC reads (sunset account + block time) must
  // fit inside the candidate deadline.
  liveTimeoutMs: 6_000,
  recordNullLiveResultAsCircuitFailure: true,
  matches(stablecoinId: string): boolean {
    return stablecoinId === SUSD_SOLAYER_ID;
  },
  async fetchLivePrice(
    _asset: PeggedAsset,
    context: LivePriceContext,
    signal?: AbortSignal,
  ): Promise<CurrentPriceOverride | null> {
    return fetchSusdSolayerNavPrice(context, signal);
  },
};
