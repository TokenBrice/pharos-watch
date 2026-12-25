import { z } from "zod";
import { unixNowSec } from "@shared/lib/time-constants";
import { fetchJsonWithSchema } from "../../lib/fetch-retry";
import { HIVE_MARKET_POLICY } from "../../lib/hive-market-price";
import type { ResolvedYield } from "./types";

const HiveSavingsResponse = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(1),
  error: z.never().optional(),
  result: z.object({
    head_block_number: z.int().positive(),
    head_block_id: z.string().regex(/^[0-9a-f]{40}$/),
    time: z.iso.datetime({ local: true, precision: 0 }),
    hbd_interest_rate: z.int().min(0).max(10_000),
  }),
});

async function readSavingsHead(url: string, signal?: AbortSignal) {
  const response = await fetchJsonWithSchema(url, HiveSavingsResponse, {
    method: "POST", redirect: "manual", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "condenser_api.get_dynamic_global_properties", params: [] }),
  }, 0, { timeoutMs: HIVE_MARKET_POLICY.rpcTimeoutMs, maxResponseBytes: 32 * 1024 });
  if (!response?.success || !response.response.ok) return null;
  const { head_block_number: height, head_block_id: id, time, hbd_interest_rate: bps } = response.body.result;
  const observedAt = Date.parse(`${time}Z`) / 1000;
  if (!Number.isFinite(observedAt) || parseInt(id.slice(0, 8), 16) !== height) return null;
  return { height, id, observedAt, bps };
}

export async function fetchHiveHbdSavingsSource(
  { sourceKey, yieldSource, yieldType }: Required<Pick<ResolvedYield, "sourceKey" | "yieldSource" | "yieldType">>,
  signal?: AbortSignal,
): Promise<ResolvedYield | null> {
  const first = await readSavingsHead("https://api.hive.blog", signal);
  if (!first) return null;
  const second = await readSavingsHead("https://api.openhive.network", signal);
  if (!second || first.bps !== second.bps) return null;

  // At most two consecutive three-second slots. A fork at equal height,
  // a missed slot or an inconsistent clock withholds the observation.
  const blocks = second.height - first.height;
  if (Math.abs(blocks) > 2 || second.observedAt - first.observedAt !== blocks * 3 ||
      (blocks === 0 && first.id !== second.id)) return null;
  const now = unixNowSec();
  const sourceObservedAt = Math.min(first.observedAt, second.observedAt);
  if (now - sourceObservedAt > HIVE_MARKET_POLICY.headMaxAgeSec ||
      Math.max(first.observedAt, second.observedAt) - now > HIVE_MARKET_POLICY.headFutureSkewSec) return null;

  // Savings interest is credited on an eligible balance update after 30 days.
  // Report variable simple APR without assuming monthly claims or reinvestment.
  const apr = first.bps / 100;
  return {
    sourceKey, yieldSource, yieldType, currentApy: apr, apyBase: apr, apyReward: null,
    sourcePool: null, sourceTvlUsd: null, dataSource: "onchain", exchangeRate: null,
    sourceObservedAt, comparisonAnchorObservedAt: null,
    venueProtocol: "hive",
    sourceRisk: { withdrawalDelaySeconds: 259200 },
  };
}
