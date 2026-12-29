import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { isRecord } from "@shared/lib/type-guards";
import { normalizeChainId } from "@shared/types/chain-identity";
import { FetchRequestNotStartedError, throwIfAborted } from "../../lib/abort";
import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { mapWithConcurrency } from "../../lib/concurrency";
import { USER_AGENT } from "../../lib/constants";
import { fetchWithRetry } from "../../lib/fetch-retry";
import { resolveMorphoRateLimitBackoff } from "../../lib/morpho-rate-limit";
import { cancelResponseBodyQuietly, readResponseJsonWithinLimitWithSignal } from "../../lib/response-body";
import { logWorkerEvent } from "../../lib/structured-log";
import { MIN_LENDING_POOL_TVL_USD } from "../../lib/yield-config/policy";
import { STALE_THRESHOLD_MS } from "../../lib/yield-ranking-helpers";
import { isDeterministicApyWithinSanityBounds } from "../yield-helpers";
import { buildMorphoFilters, resolveMorphoTrackedAsset } from "./optional-source-identity";
import {
  buildSupplementalCandidate,
  createOptionalSourceBudget,
  isNonEmptyString,
  OPTIONAL_PROTOCOL_API_BUDGET_MS,
  OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
  type SupplementalFamilyFetchResult,
  type SupplementalRateLimitBackoff,
} from "./optional-source-runtime";
import {
  MORPHO_PRICE_FUTURE_SKEW_SEC,
  MORPHO_REST_BASE_URL,
  MORPHO_REST_CONCURRENCY,
  MORPHO_REST_LIST_LIMIT,
  MORPHO_REST_LIST_MAX_PAGES,
  MORPHO_REST_LIST_MAX_RESPONSE_BYTES,
  MORPHO_REST_MAX_RESPONSE_BYTES,
  parseMorphoRestLatestApyPoint,
  parseMorphoRestStateTotalAssets,
  parseMorphoRestTokenPrice,
  parseMorphoUnixTimestamp,
} from "./sources-morpho-rest";
import type { ResolvedYieldCandidate } from "./types";

type MorphoSupplementalFetchOutcome =
  | { kind: "ok"; body: Record<string, unknown> }
  | { kind: "rate-limited"; rateLimited: SupplementalRateLimitBackoff }
  | { kind: "http-error" }
  | { kind: "malformed" };

interface TrackedMorphoVault {
  version: "v1" | "v2";
  chainId: number;
  chain: string;
  vaultAddress: string;
  vaultAddressLower: string;
  name: string;
  assetAddress: string;
  assetAddressLower: string;
  assetSelector: string;
  stablecoinId: string;
  symbol: string;
  decimals: number;
}

export async function fetchMorphoVaultSources(
  signal?: AbortSignal,
  reviewedV2Vaults?: ReadonlyMap<string, string>,
): Promise<SupplementalFamilyFetchResult> {
  const budget = createOptionalSourceBudget("Morpho vault sources", OPTIONAL_PROTOCOL_API_BUDGET_MS, signal);
  const rateLimitController = new AbortController();
  const requestSignal = AbortSignal.any([budget.signal, rateLimitController.signal]);
  let sharedRateLimited: SupplementalRateLimitBackoff | null = null;

  const fetchMorphoSupplementalRestJson = async (
    path: string,
    maxResponseBytes: number,
    apiVersion: "v0" | "v1" = "v0",
  ): Promise<MorphoSupplementalFetchOutcome> => {
    if (sharedRateLimited) return { kind: "rate-limited", rateLimited: sharedRateLimited };
    throwIfAborted(budget.budgetController.signal);
    if (signal?.aborted) throwIfAborted(signal);
    try {
      const response = await fetchWithRetry(
        `${MORPHO_REST_BASE_URL}/${apiVersion}${path}`,
        {
          headers: { Accept: "application/json", "User-Agent": USER_AGENT },
          signal: requestSignal,
        },
        1,
        {
          timeoutMs: OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS,
          deadlineMs: budget.deadlineMs,
          passthroughStatuses: [429],
          waitOnPassthrough429: false,
          beforeRequest: () => sharedRateLimited == null,
        },
      );
      if (sharedRateLimited) {
        if (response) await cancelResponseBodyQuietly(response);
        return { kind: "rate-limited", rateLimited: sharedRateLimited };
      }
      if (!response) return { kind: "http-error" };
      if (response.status === 429) {
        const rateLimited = resolveMorphoRateLimitBackoff(response, Date.now());
        await cancelResponseBodyQuietly(response);
        if (!sharedRateLimited) {
          sharedRateLimited = rateLimited;
          rateLimitController.abort(new Error("Morpho REST API rate limited"));
        }
        return { kind: "rate-limited", rateLimited };
      }
      if (response.status !== 200) {
        await cancelResponseBodyQuietly(response);
        return { kind: "http-error" };
      }
      const remainingMs = budget.deadlineMs - Date.now();
      if (remainingMs <= 0) {
        await cancelResponseBodyQuietly(response);
        throw new FetchRequestNotStartedError("deadline-exceeded", 1);
      }
      const bodyTimeout = createTimeoutSignal({
        timeoutMs: Math.min(OPTIONAL_PROTOCOL_REQUEST_TIMEOUT_MS, remainingMs),
        timeoutReason: new DOMException("Morpho REST response body timed out", "TimeoutError"),
        parentSignal: requestSignal,
      });
      try {
        const body = await readResponseJsonWithinLimitWithSignal<unknown>(
          response,
          maxResponseBytes,
          bodyTimeout.signal,
        );
        if (!isRecord(body)) return { kind: "malformed" };
        return { kind: "ok", body };
      } finally {
        bodyTimeout.dispose();
      }
    } catch (error) {
      if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
      if (sharedRateLimited) return { kind: "rate-limited", rateLimited: sharedRateLimited };
      if (budget.budgetController.signal.aborted || error instanceof FetchRequestNotStartedError) {
        throw error instanceof Error ? error : new Error(String(error));
      }
      return { kind: "malformed" };
    }
  };

  try {
    const filters = buildMorphoFilters();
    if (filters.assetsByChainAddress.size === 0) return { candidates: [], degraded: false };
    const startSec = Math.floor(Date.now() / 1000);

    // Stage 1: exhaust each directory serially before any token or vault reads.
    const trackedVaults: TrackedMorphoVault[] = [];
    const seenVaultKeys = new Set<string>();
    for (const version of ["v1", "v2"] as const) {
      if (version === "v2" && !reviewedV2Vaults?.size) continue;
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let pageCount = 0;
      while (true) {
        throwIfAborted(budget.budgetController.signal);
        if (pageCount >= MORPHO_REST_LIST_MAX_PAGES) {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        const path = cursor
          ? `/vaults-${version}?limit=${MORPHO_REST_LIST_LIMIT}&cursor=${encodeURIComponent(cursor)}`
          : `/vaults-${version}?limit=${MORPHO_REST_LIST_LIMIT}`;
        const outcome = await fetchMorphoSupplementalRestJson(path, MORPHO_REST_LIST_MAX_RESPONSE_BYTES);
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok" || !Array.isArray(outcome.body.data)) {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        pageCount += 1;

        for (const item of outcome.body.data) {
          if (!isRecord(item)) continue;
          if (typeof item.chain_id !== "number" || !Number.isSafeInteger(item.chain_id) || item.chain_id <= 0) {
            continue;
          }
          const chain = normalizeChainId(item.chain_id);
          if (!chain) continue;
          if (!isNonEmptyString(item.vault_address)) continue;
          const vaultAddressLower = canonicalEvmAddress(item.vault_address, { allowZero: false });
          if (!vaultAddressLower) continue;
          const dedupeKey = `${item.chain_id}:${vaultAddressLower}`;
          const expectedId = reviewedV2Vaults?.get(dedupeKey);
          if (version === "v2" && !expectedId) continue;
          const assetAddressLower = canonicalEvmAddress(item.asset_address, { allowZero: false });
          const trackedAsset = resolveMorphoTrackedAsset(filters, chain, assetAddressLower);
          if (expectedId && (version !== "v2" || trackedAsset?.stablecoinId !== expectedId ||
              !isNonEmptyString(item.name) || seenVaultKeys.has(dedupeKey))) {
            return { candidates: [], degraded: true, degradedReason: "morpho-vault-identity-mismatch" };
          }
          if (!trackedAsset || !assetAddressLower || !isNonEmptyString(item.asset_address) ||
              !isNonEmptyString(item.name) || seenVaultKeys.has(dedupeKey)) continue;
          seenVaultKeys.add(dedupeKey);
          trackedVaults.push({
            version,
            chainId: item.chain_id,
            chain,
            vaultAddress: item.vault_address,
            vaultAddressLower,
            name: item.name,
            assetAddress: item.asset_address,
            assetAddressLower,
            assetSelector: `${item.chain_id}:${assetAddressLower}`,
            stablecoinId: trackedAsset.stablecoinId,
            symbol: trackedAsset.symbol,
            decimals: trackedAsset.decimals,
          });
        }

        const nextCursor = outcome.body.cursor;
        if (nextCursor === undefined || nextCursor === null || nextCursor === "") break;
        if (typeof nextCursor !== "string" || seenCursors.has(nextCursor)) {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    }

    if (trackedVaults.length === 0) return { candidates: [], degraded: false };

    // Stage 2: deduplicated underlying token USD prices (missing price degrades family).
    const uniqueAssets = new Map<string, { chainId: number; assetAddressLower: string }>();
    for (const vault of trackedVaults) {
      if (!uniqueAssets.has(vault.assetSelector)) {
        uniqueAssets.set(vault.assetSelector, {
          chainId: vault.chainId,
          assetAddressLower: vault.assetAddressLower,
        });
      }
    }
    const assetList = [...uniqueAssets.entries()];
    const priceByAssetSelector = new Map<string, number>();
    for (let offset = 0; offset < assetList.length; offset += MORPHO_REST_CONCURRENCY) {
      throwIfAborted(budget.budgetController.signal);
      const chunk = assetList.slice(offset, offset + MORPHO_REST_CONCURRENCY);
      const responses = await mapWithConcurrency(
        chunk,
        MORPHO_REST_CONCURRENCY,
        async ([selector, asset]) => ({
          selector,
          asset,
          outcome: await fetchMorphoSupplementalRestJson(`/tokens/${selector}/price`, MORPHO_REST_MAX_RESPONSE_BYTES),
          fetchedAt: Math.floor(Date.now() / 1000),
        }),
        { signal: budget.signal },
      );
      if (sharedRateLimited) {
        return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
      }
      for (const { selector, asset, outcome, fetchedAt } of responses) {
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok") {
          return { candidates: [], degraded: true, degradedReason: "morpho-token-price-unavailable" };
        }
        let priceUsd: number | null;
        try {
          priceUsd = parseMorphoRestTokenPrice(
            outcome.body,
            asset.chainId,
            asset.assetAddressLower,
            startSec,
            fetchedAt,
          );
        } catch {
          return { candidates: [], degraded: true, degradedReason: "morpho-token-price-unavailable" };
        }
        if (priceUsd == null) {
          return { candidates: [], degraded: true, degradedReason: "morpho-token-price-unavailable" };
        }
        priceByAssetSelector.set(selector, priceUsd);
      }
    }

    // Stage 3: vault state reads and $100k TVL pre-filter.
    const eligibleVaults: Array<TrackedMorphoVault & { sourceTvlUsd: number }> = [];
    for (let offset = 0; offset < trackedVaults.length; offset += MORPHO_REST_CONCURRENCY) {
      throwIfAborted(budget.budgetController.signal);
      const chunk = trackedVaults.slice(offset, offset + MORPHO_REST_CONCURRENCY);
      const responses = await mapWithConcurrency(
        chunk,
        MORPHO_REST_CONCURRENCY,
        async (vault) => ({
          vault,
          outcome: await fetchMorphoSupplementalRestJson(
            `/vaults-${vault.version}/${vault.chainId}:${vault.vaultAddressLower}/state`,
            MORPHO_REST_MAX_RESPONSE_BYTES,
            vault.version === "v2" ? "v1" : "v0",
          ),
        }),
        { signal: budget.signal },
      );
      if (sharedRateLimited) {
        return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
      }
      for (const { vault, outcome } of responses) {
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok") {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        let totalAssetsRaw: bigint | null;
        try {
          totalAssetsRaw = parseMorphoRestStateTotalAssets(
            outcome.body,
            vault.chainId,
            vault.vaultAddressLower,
          );
        } catch {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        if (totalAssetsRaw == null) continue;
        if (vault.version === "v2") {
          const state = outcome.body.data;
          const accruedAt = isRecord(state) ? parseMorphoUnixTimestamp(state.last_accrual_timestamp) : null;
          if (accruedAt == null || accruedAt > Math.floor(Date.now() / 1000) + MORPHO_PRICE_FUTURE_SKEW_SEC ||
              (startSec - accruedAt) * 1000 > STALE_THRESHOLD_MS) continue;
        }
        const totalAssets = finiteDecimalNumberFromBigInt(totalAssetsRaw, vault.decimals);
        const assetPriceUsd = priceByAssetSelector.get(vault.assetSelector)!;
        const sourceTvlUsd = totalAssets != null ? totalAssets * assetPriceUsd : null;
        if (sourceTvlUsd == null || !Number.isFinite(sourceTvlUsd) || sourceTvlUsd < MIN_LENDING_POOL_TVL_USD) {
          continue;
        }
        eligibleVaults.push({ ...vault, sourceTvlUsd });
      }
    }

    // Both versions use the clocked seven-day post-fee native APY, including
    // losses. Never substitute apy_excluding_loss or add external incentives.
    const results: ResolvedYieldCandidate[] = [];
    for (let offset = 0; offset < eligibleVaults.length; offset += MORPHO_REST_CONCURRENCY) {
      throwIfAborted(budget.budgetController.signal);
      const chunk = eligibleVaults.slice(offset, offset + MORPHO_REST_CONCURRENCY);
      const responses = await mapWithConcurrency(
        chunk,
        MORPHO_REST_CONCURRENCY,
        async (vault) => ({
          vault,
          outcome: await fetchMorphoSupplementalRestJson(
            `/vaults-${vault.version}/${vault.chainId}:${vault.vaultAddressLower}/apy/history?lookback=seven_days`,
            MORPHO_REST_MAX_RESPONSE_BYTES,
          ),
          apyCheckedAt: Math.floor(Date.now() / 1000),
        }),
        { signal: budget.signal },
      );
      if (sharedRateLimited) {
        return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
      }
      for (const { vault, outcome, apyCheckedAt } of responses) {
        if (outcome.kind === "rate-limited") {
          return { candidates: [], degraded: true, rateLimited: outcome.rateLimited };
        }
        if (outcome.kind !== "ok") {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        let latestApy: { netApy: number; sourceObservedAt: number } | null;
        try {
          latestApy = parseMorphoRestLatestApyPoint(
            outcome.body,
            vault.chainId,
            vault.vaultAddressLower,
            startSec,
            apyCheckedAt,
          );
        } catch {
          return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
        }
        if (latestApy == null) continue;
        const currentApy = latestApy.netApy * 100;
        if (currentApy <= 0 || !isDeterministicApyWithinSanityBounds(currentApy)) continue;

        results.push(buildSupplementalCandidate(
          {
            stablecoinId: vault.stablecoinId,
            symbol: vault.symbol,
            chain: vault.chain,
            address: vault.assetAddress,
          },
          currentApy,
          vault.vaultAddress,
          vault.sourceTvlUsd,
          `protocol-api:morpho-vault:${vault.chain}:${vault.vaultAddressLower}${vault.version === "v2" ? ":v2" : ""}`,
          `Morpho: ${vault.name}`,
          "lending-opportunity",
          apyCheckedAt,
          latestApy.sourceObservedAt,
        ));
      }
    }

    return { candidates: results, degraded: budget.budgetController.signal.aborted };
  } catch (error) {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    if (sharedRateLimited) {
      return { candidates: [], degraded: true, rateLimited: sharedRateLimited };
    }
    if (budget.budgetController.signal.aborted || error instanceof FetchRequestNotStartedError) {
      logWorkerEvent({
        scope: "lib",
        job: "sync-yield-supplemental",
        level: "warn",
        event: "morpho-sources-budget-exhausted",
        message: "Morpho vault sources budget exhausted; continuing without this source family",
      });
      return { candidates: [], degraded: true, degradedReason: "morpho-budget-exhausted" };
    }
    logWorkerEvent({
      scope: "lib",
      job: "sync-yield-supplemental",
      level: "warn",
      event: "morpho-sources-failed",
      message: "Morpho vault sources failed",
      error,
    });
    return { candidates: [], degraded: true, degradedReason: "morpho-fetch-failed" };
  } finally {
    budget.cleanup();
  }
}
