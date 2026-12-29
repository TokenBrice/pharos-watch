import { z } from "zod";
import { isRecord } from "@shared/lib/type-guards";
import { OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { CHAIN_META, normalizeChainId } from "@shared/types/chain-identity";
import { USER_AGENT } from "../../lib/constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  buildSupplementalCandidate,
  createOptionalSourceBudget,
  fetchProtocolJson,
  isNonEmptyString,
  OPTIONAL_PROTOCOL_API_BUDGET_MS,
  OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
  type SupplementalFamilyFetchResult,
} from "./optional-source-runtime";
import type { ResolvedYield, ResolvedYieldCandidate } from "./types";

const KongYboldVaultFields = {
  address: z.string(),
  asset: z.object({ address: z.string() }),
  meta: z.object({ isRetired: z.boolean() }),
};
const KongYboldResponseSchema = z.object({
  data: z.object({
    ybold: z.object(KongYboldVaultFields),
    staked: z.object({
      ...KongYboldVaultFields,
      tvl: z.object({ close: z.number() }),
      apy: z.object({ weeklyNet: z.number(), monthlyNet: z.number(), blockTime: z.string().regex(/^[0-9]+$/) }),
    }),
  }),
});

const YEARN_YBOLD_VAULT = "0x9f4330700a36b29952869fac9b33f45eedd8a3d8";
const YEARN_YSYBOLD_VAULT = "0x23346b04a7f55b8760e5860aa5a77383d63491cd";
const LIQUITY_BOLD_TOKEN = "0x6440f144b7e50d6a8439336510312d2f54beb01d";
const YEARN_YBOLD_MIN_TVL_USD = 100_000;
const YEARN_YBOLD_MAX_APY_PERCENT = 100;

/**
 * Yearn's first-party yBOLD numbers, read from its Kong API.
 *
 * yBOLD itself holds a flat 1.0 price-per-share: Yearn routes the Liquity V2
 * Stability Pool return to holders who stake yBOLD into `ysyBOLD`, so the
 * published yield is the staked vault's and unstaked yBOLD earns nothing.
 */
export async function fetchYearnYboldSource(signal?: AbortSignal): Promise<ResolvedYield> {
  const result = await fetchJsonWithRetry<unknown>(
    "https://kong.yearn.fi/api/gql",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify({
        query: `query($chainId: Int!, $ybold: String!, $staked: String!) {
  ybold: vault(chainId: $chainId, address: $ybold) { address asset { address } meta { isRetired } }
  staked: vault(chainId: $chainId, address: $staked) { address asset { address } tvl { close } apy { weeklyNet monthlyNet blockTime } meta { isRetired } }
}`,
        variables: { chainId: 1, ybold: YEARN_YBOLD_VAULT, staked: YEARN_YSYBOLD_VAULT },
      }),
      signal,
    },
    0,
    { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
  );
  if (!result?.response.ok) throw new Error(`Yearn Kong yBOLD request failed (${result?.response.status ?? "no response"})`);
  const payload = KongYboldResponseSchema.safeParse(result.body);
  if (!payload.success) throw new Error("Yearn Kong yBOLD response is malformed or incomplete");
  const { ybold, staked } = payload.data.data;
  if (
    ybold.address.toLowerCase() !== YEARN_YBOLD_VAULT || ybold.asset.address.toLowerCase() !== LIQUITY_BOLD_TOKEN
    || staked.address.toLowerCase() !== YEARN_YSYBOLD_VAULT || staked.asset.address.toLowerCase() !== YEARN_YBOLD_VAULT
  ) throw new Error("Yearn Kong yBOLD vault identity changed");
  if (ybold.meta.isRetired || staked.meta.isRetired) throw new Error("Yearn retired a yBOLD vault");

  const sourceTvlUsd = staked.tvl.close;
  if (sourceTvlUsd < YEARN_YBOLD_MIN_TVL_USD) throw new Error(`Yearn staked yBOLD TVL ${sourceTvlUsd} is below the publication floor`);
  const apy = staked.apy.weeklyNet * 100;
  if (apy < 0 || apy > YEARN_YBOLD_MAX_APY_PERCENT) throw new Error(`Yearn staked yBOLD 7-day return ${apy}% is outside the accepted range`);
  const providerApy30d = staked.apy.monthlyNet * 100;
  if (providerApy30d < 0 || providerApy30d > YEARN_YBOLD_MAX_APY_PERCENT) throw new Error(`Yearn staked yBOLD 30-day return ${providerApy30d}% is outside the accepted range`);
  const sourceFetchedAt = Math.floor(Date.now() / 1000);
  const sourceObservedAt = Number(staked.apy.blockTime);
  if (sourceObservedAt <= 0 || sourceObservedAt > sourceFetchedAt) throw new Error("Yearn staked yBOLD observation time is invalid");

  return {
    currentApy: apy,
    apyBase: apy,
    apyReward: null,
    providerApy30d,
    sourcePool: YEARN_YBOLD_VAULT,
    sourceTvlUsd,
    dataSource: "protocol-api",
    exchangeRate: null,
    sourceKey: OPTIONAL_YIELD_SOURCES.ybold.sourceKey,
    yieldSource: OPTIONAL_YIELD_SOURCES.ybold.yieldSource,
    yieldType: OPTIONAL_YIELD_SOURCES.ybold.yieldType,
    sourceObservedAt,
    sourceFetchedAt,
    comparisonAnchorObservedAt: null,
  };
}

const KongVaultSchema = z.object({
  address: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  yearn: z.boolean().nullable().optional(),
  asset: z.object({
    symbol: z.string().nullable().optional(),
    address: z.string().nullable().optional(),
  }).nullable().optional(),
  tvl: z.object({ close: z.number().nullable().optional() }).nullable().optional(),
  apy: z.object({
    net: z.number().nullable().optional(),
    blockTime: z.string().nullable().optional(),
  }).nullable().optional(),
  meta: z.object({
    category: z.string().nullable().optional(),
    isRetired: z.boolean().nullable().optional(),
  }).nullable().optional(),
});
const KongVaultsResponseSchema = z.object({
  data: z.object({ vaults: z.array(z.unknown()).nullable().optional() }).nullable().optional(),
  // Read by `hasGraphqlErrorTouchingField` to decide whether the vault list is complete.
  errors: z.unknown().optional(),
});

const BeefyVaultSchema = z.object({
  id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  assets: z.array(z.unknown()).nullable().optional(),
  status: z.string().nullable().optional(),
  chain: z.string().nullable().optional(),
  tokenAddress: z.string().nullable().optional(),
});
const BeefyVaultsSchema = z.array(z.unknown());
/** `/apy` and `/tvl` can carry non-numeric/unreferenced entries; active vaults validate their own lookups. */
const BeefyApySchema = z.record(z.string(), z.unknown());
const BeefyTvlSchema = z.record(z.string(), z.unknown());
type BeefyTvlPayload = z.infer<typeof BeefyTvlSchema>;

const BEEFY_CHAIN_ALIASES: Record<string, string> = {
  avax: "avalanche",
  one: "harmony",
  zkevm: "polygon-zkevm",
};

const KONG_MIN_TVL_USD = 100_000;
const BEEFY_MAX_APY = 0.5;
const BEEFY_MIN_TVL_USD = 100_000;

function resolveBeefyCanonicalChain(chain: string | null | undefined): string | null {
  if (!isNonEmptyString(chain)) return null;
  const alias = BEEFY_CHAIN_ALIASES[chain.toLowerCase()];
  return normalizeChainId(alias ?? chain);
}

function resolveBeefyTvl(tvlMap: BeefyTvlPayload, chain: string, vaultId: string): number | null {
  const evmChainId = CHAIN_META[chain]?.evmChainId;
  if (evmChainId != null) {
    const chainTvlMap = tvlMap[String(evmChainId)];
    if (isRecord(chainTvlMap)) {
      const value = chainTvlMap[vaultId];
      return typeof value === "number" ? value : null;
    }
  }

  const flatTvl = tvlMap[vaultId];
  return typeof flatTvl === "number" ? flatTvl : null;
}

function hasGraphqlErrorTouchingField(errors: unknown, field: string): boolean {
  if (errors == null) return false;
  if (!Array.isArray(errors)) return true;
  return errors.some((error) => {
    const path = isRecord(error) ? error.path : undefined;
    return !Array.isArray(path) || path.length === 0 || path[0] === field;
  });
}

export async function fetchYearnKongSources(signal?: AbortSignal): Promise<SupplementalFamilyFetchResult> {
  const results: ResolvedYieldCandidate[] = [];
  const budget = createOptionalSourceBudget("Yearn Kong sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  let degraded = false;

  try {
    for (const chainId of [1, 10, 137, 8453, 42161]) {
      const seenAddresses = new Set<string>();
      if (budget.budgetController.signal.aborted) break;
      try {
        const result = await fetchJsonWithRetry<unknown>(
          "https://kong.yearn.fi/api/gql",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
            body: JSON.stringify({
              query: `query($chainId: Int!) {
  vaults(chainId: $chainId) {
    address name yearn
    asset { symbol address }
    tvl { close }
    apy { net blockTime }
    meta { category isRetired }
  }
}`,
              variables: { chainId },
            }),
            signal: budget.signal,
          },
          0,
          { timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS },
        );
        if (!result?.response.ok) {
          degraded = true;
          continue;
        }
        const payload = KongVaultsResponseSchema.safeParse(result.body);
        if (!payload.success) {
          degraded = true;
          continue;
        }
        const sourceFetchedAt = Math.floor(Date.now() / 1000);

        const body = payload.data;
        const vaults = body.data?.vaults;
        if (!Array.isArray(vaults)) {
          degraded = true;
          continue;
        }
        if (hasGraphqlErrorTouchingField(body.errors, "vaults")) degraded = true;

        for (const rawVault of vaults) {
          const parsedVault = KongVaultSchema.safeParse(rawVault);
          if (!parsedVault.success) continue;
          const vault = parsedVault.data;
          if (
            !isNonEmptyString(vault.address) ||
            !isNonEmptyString(vault.name) ||
            !isNonEmptyString(vault.asset?.symbol)
          ) {
            continue;
          }
          if (seenAddresses.has(vault.address.toLowerCase())) continue;
          if (vault.meta?.isRetired) continue;
          if (vault.meta?.category !== "Stablecoin") continue;

          const netApy = vault.apy?.net;
          if (typeof netApy !== "number" || !Number.isFinite(netApy) || netApy <= 0) continue;
          const blockTime = vault.apy?.blockTime;
          const blockSec = typeof blockTime === "string" && /^[0-9]+$/.test(blockTime) ? Number(blockTime) : NaN;
          const sourceObservedAt = Number.isSafeInteger(blockSec) && blockSec > 0 && blockSec <= sourceFetchedAt
            ? blockSec
            : null;

          const tvl = vault.tvl?.close;
          if (typeof tvl !== "number" || tvl < KONG_MIN_TVL_USD) continue;

          seenAddresses.add(vault.address.toLowerCase());
          const chain = normalizeChainId(chainId);
          if (!chain) continue;
          const normalizedAssetAddress = vault.asset?.address?.toLowerCase() ?? null;
          const isK3Sbold =
            chain === "ethereum" &&
            normalizedAssetAddress === "0x9f4330700a36b29952869fac9b33f45eedd8a3d8" &&
            vault.name.trim().toLowerCase() === "staked ybold";
          const sourcePrefix = vault.yearn ? "Yearn" : "Kong";
          const sourceNamespace = isK3Sbold ? "k3" : vault.yearn ? "yearn" : "kong";

          results.push(buildSupplementalCandidate(
            {
              stablecoinId: isK3Sbold ? "sbold-k3-capital" : undefined,
              symbol: vault.asset.symbol, chain, address: vault.asset?.address ?? null,
            },
            netApy * 100, vault.address, tvl,
            `protocol-api:${sourceNamespace}:${chain}:${vault.address.toLowerCase()}`,
            isK3Sbold ? "K3: sBOLD" : `${sourcePrefix}: ${vault.name}`,
            isK3Sbold ? "lending-vault" : "lending-opportunity", sourceFetchedAt, sourceObservedAt,
          ));
        }
      } catch (error) {
        if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
        if (budget.budgetController.signal.aborted) {
          logWorkerEvent({
            scope: "lib",
            job: "sync-yield-data",
            level: "warn",
            event: "yearn-kong-sources-budget-exhausted",
            message: "Yearn Kong sources budget exhausted; keeping partial results",
            metadata: { resultCount: results.length },
          });
          degraded = true;
          break;
        }
        logWorkerEvent({
          scope: "lib",
          job: "sync-yield-data",
          level: "warn",
          event: "yearn-kong-chain-failed",
          message: "Yearn Kong chain source failed",
          metadata: { chainId },
          error,
        });
        degraded = true;
      }
    }
    return { candidates: results, degraded };
  } finally {
    budget.cleanup();
  }
}

export async function fetchBeefySources(signal?: AbortSignal): Promise<SupplementalFamilyFetchResult> {
  const budget = createOptionalSourceBudget("Beefy sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  try {
    const [apyRes, vaultsRes, tvlRes] = await Promise.all([
      fetchProtocolJson("https://api.beefy.finance/apy", budget.signal),
      fetchProtocolJson("https://api.beefy.finance/vaults", budget.signal),
      fetchProtocolJson("https://api.beefy.finance/tvl", budget.signal),
    ]);
    if (!apyRes?.response.ok || !vaultsRes?.response.ok || !tvlRes?.response.ok) {
      return { candidates: [], degraded: true };
    }
    const apyPayload = BeefyApySchema.safeParse(apyRes.body);
    const vaultsPayload = BeefyVaultsSchema.safeParse(vaultsRes.body);
    const tvlPayload = BeefyTvlSchema.safeParse(tvlRes.body);
    if (!apyPayload.success || !vaultsPayload.success || !tvlPayload.success) {
      return { candidates: [], degraded: true };
    }
    const sourceFetchedAt = Math.floor(Date.now() / 1000);

    const apyMap = apyPayload.data;
    const vaults = vaultsPayload.data;
    const tvlMap = tvlPayload.data;

    const results: ResolvedYieldCandidate[] = [];
    for (const rawVault of vaults) {
      const parsedVault = BeefyVaultSchema.safeParse(rawVault);
      if (!parsedVault.success) continue;
      const vault = parsedVault.data;
      if (!isNonEmptyString(vault.id)) continue;
      if (vault.status !== "active") continue;
      if (!Array.isArray(vault.assets) || vault.assets.length !== 1 || !isNonEmptyString(vault.assets[0])) continue;
      const chain = resolveBeefyCanonicalChain(vault.chain);
      if (!chain) continue;
      if (!isNonEmptyString(vault.tokenAddress)) continue;

      const apy = apyMap[vault.id];
      if (typeof apy !== "number" || !Number.isFinite(apy) || apy <= 0 || apy > BEEFY_MAX_APY) continue;
      const tvl = resolveBeefyTvl(tvlMap, chain, vault.id);
      if (typeof tvl !== "number" || !Number.isFinite(tvl) || tvl < BEEFY_MIN_TVL_USD) continue;

      // `/apy` is a total (compounded) APY with no base/reward breakdown, so
      // both components stay unknown rather than asserting a zero reward share.
      results.push(buildSupplementalCandidate(
        { symbol: vault.assets[0], chain, address: vault.tokenAddress },
        apy * 100, vault.id, tvl,
        `protocol-api:beefy:${chain}:${vault.id}`,
        `Beefy: ${vault.name || vault.id}`, "lending-opportunity", sourceFetchedAt, null, null,
      ));
    }
    return { candidates: results, degraded: false };
  } catch (error) {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    if (budget.budgetController.signal.aborted) {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-data",
        level: "warn",
        event: "beefy-sources-budget-exhausted",
        message: "Beefy sources budget exhausted; continuing without this source family",
      });
      return { candidates: [], degraded: true };
    }
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-data",
      level: "warn",
      event: "beefy-sources-failed",
      message: "Beefy sources failed",
      error,
    });
    return { candidates: [], degraded: true };
  } finally {
    budget.cleanup();
  }
}
