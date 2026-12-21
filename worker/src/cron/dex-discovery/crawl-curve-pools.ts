import { z } from "zod";
import { CURVE_LITE_DEPLOYMENTS, CURVE_NATIVE_DISCOVERY_CHAINS } from "@shared/lib/dex-deployment-coverage";
import { canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { isRecord } from "@shared/lib/type-guards";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { mapWithConcurrency } from "../../lib/concurrency";
import { fetchDexDiscoveryJsonEndpoint } from "./fetch-json-endpoint";
import { shouldAttemptFetch, recordOutcomeSafe } from "../../lib/circuit-breaker";
import {
  curvePoolsApiUrl,
  DEX_LIQUIDITY_POOL_MIN_TVL_USD,
} from "../dex-liquidity/constants";
import { curveApiCoinBalance, curveApiTotalBalance } from "../dex-liquidity/curve-api-balances";
import { DISCOVERY_STAGE_TIMEOUT_MS, buildStageSignal, type CrawlStageContext } from "./staged-pool";
import { makeDexDeploymentProviderCheck, type DexDeploymentProviderCheck } from "./types";

const CURVE_DISCOVERY_FETCH_CONCURRENCY = 1;
// Ethereum's full census exceeds 4 MiB. Serialize the larger bounded reads so
// the aggregate response-byte budget stays at 8 MiB across active requests.
const CURVE_DISCOVERY_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface CurvePoolsStageResult {
  providerChecks: DexDeploymentProviderCheck[];
}

interface CurveTokenCensus {
  observedPoolCount: number;
  incomplete: boolean;
}

/**
 * Compact per-chain Curve census index (canonical token -> answer), shared by
 * every coin of one discovery run so a chain census is fetched and scanned
 * once. Only a parsed census is cached; a failed or malformed read is not, so
 * the next coin retries it instead of inheriting a failure or an empty answer.
 */
export type CurveCensusRunCache = Map<string, ReadonlyMap<string, CurveTokenCensus>>;

const CurveCensusCoinSchema = z.object({
  address: z.string(),
  symbol: z.string().nullable().optional(),
  poolBalance: z.union([z.string(), z.number()]).nullable().optional(),
  decimals: z.union([z.string(), z.number()]).nullable().optional(),
  usdPrice: z.number().nullable().optional(),
});

const CurveCensusActivePoolSchema = z.object({
  usdTotal: z.number().nullable().optional(),
  coins: z.array(CurveCensusCoinSchema).nullable().optional(),
});

const CurveCensusPayloadSchema = z.object({
  data: z.object({ poolData: z.array(z.unknown()).nullable().optional() }).nullable().optional(),
});

function indexCurveCensus(chain: string, poolData: readonly unknown[]): Map<string, CurveTokenCensus> | null {
  const index = new Map<string, CurveTokenCensus>();
  const lite = CURVE_LITE_DEPLOYMENTS.has(chain);
  for (const rawPool of poolData) {
    if (!isRecord(rawPool)) return null;
    // Skip broken/deprecated pools before active-pool coin validation.
    if (rawPool.isBroken === true) continue;
    const parsed = CurveCensusActivePoolSchema.safeParse(rawPool);
    if (!parsed.success) return null;
    const pool = parsed.data;
    if (!pool.coins) continue;
    const usdTotal = pool.usdTotal ?? Number.NaN;
    const eligible = Number.isFinite(usdTotal) && usdTotal >= DEX_LIQUIDITY_POOL_MIN_TVL_USD;
    // A sub-floor partial valuation cannot rule out an eligible pool for this token.
    const incomplete = !eligible && lite && (!Number.isFinite(usdTotal) || usdTotal < 0 ||
      !Number.isFinite(curveApiTotalBalance(pool.coins.map((coin) => curveApiCoinBalance({
        address: coin.address,
        symbol: coin.symbol ?? "",
        poolBalance: coin.poolBalance == null ? "" : String(coin.poolBalance),
        decimals: coin.decimals == null ? "" : String(coin.decimals),
        usdPrice: coin.usdPrice ?? Number.NaN,
      })))));
    for (const token of new Set(pool.coins.map((coin) => canonicalExitRouteScopedId(chain, coin.address)))) {
      const entry = index.get(token) ?? { observedPoolCount: 0, incomplete: false };
      if (eligible) entry.observedPoolCount++;
      else if (incomplete) entry.incomplete = true;
      index.set(token, entry);
    }
  }
  return index;
}

export async function crawlCurvePoolsStage(input: {
  db?: D1Database;
  coinTargets: ContractDeployment[];
  context: CrawlStageContext;
  censusCache?: CurveCensusRunCache;
}): Promise<CurvePoolsStageResult> {
  const censusCache: CurveCensusRunCache = input.censusCache ?? new Map<string, ReadonlyMap<string, CurveTokenCensus>>();
  const targetsByChain = new Map<string, ContractDeployment[]>();
  for (const target of input.coinTargets) {
    if (!CURVE_NATIVE_DISCOVERY_CHAINS.has(target.chain)) continue;
    const targets = targetsByChain.get(target.chain) ?? [];
    targets.push(target);
    targetsByChain.set(target.chain, targets);
  }
  if (targetsByChain.size === 0 || input.context.timeExceeded()) return { providerChecks: [] };

  const checks = await mapWithConcurrency(
    [...targetsByChain],
    CURVE_DISCOVERY_FETCH_CONCURRENCY,
    async ([chain, targets]): Promise<DexDeploymentProviderCheck[]> => {
      const failed = (retryable: boolean) => targets.map((target) =>
        makeDexDeploymentProviderCheck(target, "curve", "failure", { retryable }));
      try {
        let census = censusCache.get(chain);
        if (!census) {
          if (input.db && !await shouldAttemptFetch(input.db, CIRCUIT_SOURCE.CURVE_LIQUIDITY_API)) return [];
          const result = await fetchDexDiscoveryJsonEndpoint({
            url: curvePoolsApiUrl(chain),
            signal: buildStageSignal(input.context.signal, input.context.deadlineMs, DISCOVERY_STAGE_TIMEOUT_MS.curve),
            maxRetries: 1, timeoutMs: DISCOVERY_STAGE_TIMEOUT_MS.curve, maxResponseBytes: CURVE_DISCOVERY_MAX_RESPONSE_BYTES,
          });
          input.context.signal?.throwIfAborted();
          const payload = result.kind === "success" ? CurveCensusPayloadSchema.safeParse(result.body) : null;
          const poolData = payload?.success ? payload.data.data?.poolData : null;
          const indexed = poolData && indexCurveCensus(chain, poolData);
          if (input.db) await recordOutcomeSafe(input.db, CIRCUIT_SOURCE.CURVE_LIQUIDITY_API, indexed != null);
          if (!indexed) return failed(result.kind === "success" || result.retryable === true);
          census = indexed;
          censusCache.set(chain, census);
        }
        const index = census;
        return targets.map(({ address }) => {
          const { observedPoolCount, incomplete } = index.get(canonicalExitRouteScopedId(chain, address)) ??
            { observedPoolCount: 0, incomplete: false };
          return makeDexDeploymentProviderCheck({ chain, address }, "curve", incomplete ? "degraded" : "success", {
            observedPoolCount: incomplete && observedPoolCount === 0 ? undefined : observedPoolCount,
          });
        });
      } catch (err) {
        if (input.context.signal?.aborted) throw err;
        return failed(true);
      }
    },
    { signal: input.context.signal },
  );
  return { providerChecks: checks.flat() };
}
