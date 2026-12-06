import { z } from "zod";
import { CURVE_LITE_DEPLOYMENTS, CURVE_NATIVE_DISCOVERY_CHAINS } from "@shared/lib/dex-deployment-coverage";
import { canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import { USER_AGENT } from "../../lib/constants";
import { mapWithConcurrency } from "../../lib/concurrency";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import {
  curvePoolsApiUrl,
  DEX_LIQUIDITY_POOL_MIN_TVL_USD,
} from "../dex-liquidity/constants";
import { curveApiCoinBalance, curveApiTotalBalance } from "../dex-liquidity/curve-api-balances";
import type { CurvePool } from "../dex-liquidity/types";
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

// The census index dereferences `coins[].address` (identifier.trim()) and leaves
// `usdTotal` and every balance field to Number.isFinite and curveApiCoinBalance's
// fail-closed parsers, so only the address shape is asserted here; the live row
// carries many more keys than CurvePool declares and a non-string address would
// otherwise throw past the per-chain census and fail the whole chain.
const CurveCensusCoinSchema = z.custom<CurvePool["coins"][number]>((coin) =>
  coin != null && typeof coin === "object" && "address" in coin && typeof coin.address === "string");
const CurveCensusPoolSchema = z.custom<CurvePool>((pool) =>
  pool != null && typeof pool === "object" &&
  (!("coins" in pool) || pool.coins == null ||
    (Array.isArray(pool.coins) && pool.coins.every((coin: unknown) => CurveCensusCoinSchema.safeParse(coin).success))));
const CurveCensusPayloadSchema = z.object({
  data: z.object({ poolData: z.array(CurveCensusPoolSchema) }).optional(),
});

function indexCurveCensus(chain: string, poolData: readonly CurvePool[]): Map<string, CurveTokenCensus> {
  const index = new Map<string, CurveTokenCensus>();
  const lite = CURVE_LITE_DEPLOYMENTS.has(chain);
  for (const pool of poolData) {
    if (pool.isBroken === true || !pool.coins) continue;
    const eligible = Number.isFinite(pool.usdTotal) && pool.usdTotal >= DEX_LIQUIDITY_POOL_MIN_TVL_USD;
    // A sub-floor partial valuation cannot rule out an eligible pool for this token.
    const incomplete = !eligible && lite && (!Number.isFinite(pool.usdTotal) || pool.usdTotal < 0 ||
      !Number.isFinite(curveApiTotalBalance(pool.coins.map(curveApiCoinBalance))));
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
  coinTargets: ContractDeployment[];
  context: CrawlStageContext;
  censusCache?: CurveCensusRunCache;
}): Promise<CurvePoolsStageResult> {
  const censusCache: CurveCensusRunCache = input.censusCache ?? new Map<string, ReadonlyMap<string, CurveTokenCensus>>();
  const targetsByChain = new Map<string, ContractDeployment[]>();
  for (const target of input.coinTargets) {
    // Only chains where Curve is a registered discovery provider. This set is
    // also the source of the liquidity stage's Curve fetch list, so a check
    // produced here is always attributable to a named census provider.
    if (!CURVE_NATIVE_DISCOVERY_CHAINS.has(target.chain)) continue;
    const targets = targetsByChain.get(target.chain) ?? [];
    targets.push(target);
    targetsByChain.set(target.chain, targets);
  }
  if (targetsByChain.size === 0 || input.context.timeExceeded()) return { providerChecks: [] };

  const fetchCurveCensus = async (chain: string): Promise<Map<string, CurveTokenCensus> | null> => {
    const result = await fetchJsonWithRetry<unknown>(
      curvePoolsApiUrl(chain),
      {
        headers: { "User-Agent": USER_AGENT },
        signal: buildStageSignal(input.context.signal, input.context.deadlineMs, DISCOVERY_STAGE_TIMEOUT_MS.curve),
      },
      1,
      {
        timeoutMs: DISCOVERY_STAGE_TIMEOUT_MS.curve,
        maxResponseBytes: CURVE_DISCOVERY_MAX_RESPONSE_BYTES,
      },
    );
    const payload = result ? CurveCensusPayloadSchema.safeParse(result.body) : null;
    if (!payload?.success) return null;
    const poolData = payload.data.data?.poolData;
    return poolData ? indexCurveCensus(chain, poolData) : null;
  };

  const checks = await mapWithConcurrency(
    [...targetsByChain],
    CURVE_DISCOVERY_FETCH_CONCURRENCY,
    async ([chain, targets]): Promise<DexDeploymentProviderCheck[]> => {
      const failed = () => targets.map(({ address }): DexDeploymentProviderCheck => ({
        chain,
        address,
        provider: "curve",
        status: "failure",
        retryable: true,
      }));
      try {
        const census = censusCache.get(chain) ?? await fetchCurveCensus(chain);
        if (!census) return failed();
        censusCache.set(chain, census);
        return targets.map(({ address }) => {
          const { observedPoolCount, incomplete } = census.get(canonicalExitRouteScopedId(chain, address)) ??
            { observedPoolCount: 0, incomplete: false };
          return makeDexDeploymentProviderCheck({ chain, address }, "curve", incomplete ? "degraded" : "success", {
            observedPoolCount: incomplete && observedPoolCount === 0 ? undefined : observedPoolCount,
          });
        });
      } catch (err) {
        if (input.context.signal?.aborted) throw err;
        return failed();
      }
    },
    { signal: input.context.signal },
  );
  return { providerChecks: checks.flat() };
}
