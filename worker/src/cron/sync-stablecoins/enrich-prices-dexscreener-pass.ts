import type { PriceCorroborationObservation } from "./price-corroboration-observations";
import { DS_CHAIN_MAP } from "@shared/lib/chains";
import { resolveChainId } from "@shared/types/chain-identity";
import { median } from "@shared/lib/stats";
import { shareRateQuoteChain } from "@shared/lib/onchain-supply-probe";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { abortError, throwIfAborted } from "../../lib/abort";
import { CIRCUIT_SOURCE } from "../../lib/constants";
import { DEXSCREENER_MIN_LIQUIDITY_USD } from "../../lib/dex-cron-constants";
import {
  isProviderCircuitAllowed,
  recoverProviderOnNoCandidates,
  recordProviderOutcomeSafe,
} from "../../lib/pricing-provider-lifecycle";
import { fetchDsTokenPoolsWithStatus, getDsTrackedTokenPriceUsd, getDsTrackedTokenSide, getDsTrackedTokenSymbol } from "../../lib/dexscreener";
import { applyResolvedPrice, type PeggedAsset } from "./enrich-prices-shared";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import {
  collectMissingPriceCandidates,
  type EnrichPassResult,
  isUsableFallbackPrice,
} from "./enrich-prices-pass-common";
import {
  endpointLabel,
  errorClassFor,
  errorMessageFor,
  type PricingProviderAttemptDiagnostic,
} from "../../lib/pricing-provider-diagnostics";
import { logWorkerEvent } from "../../lib/structured-log";

const DEXSCREENER_BATCH_SIZE = 30;
const DEXSCREENER_MAX_REQUESTS = 1;
const DEXSCREENER_REQUEST_TIMEOUT_MS = 5_000;
const DEXSCREENER_MAX_RETRIES = 0;
const DEXSCREENER_PASS_BUDGET_MS = 45_000;
export const DEXSCREENER_ROTATION_INTERVAL_MS = 60 * 60 * 1_000;
const DEXSCREENER_PASS_TIMEOUT_ERROR = new DOMException(
  `DexScreener pass timed out after ${DEXSCREENER_PASS_BUDGET_MS}ms`,
  "TimeoutError",
);

export interface DexScreenerTarget {
  chain: string;
  address: string;
  expectedSymbol?: string;
}

export type DexScreenerTargetOutcome = {
  assetId: string;
  chain: string;
  target: string;
  candidateAt: number;
} & ({ result: "empty"; rejectionClass: string } | { result: "resolved"; observedAt?: number; recentActivity?: PriceCorroborationObservation["recentActivity"] });

export interface DexScreenerPassResult extends EnrichPassResult {
  targetOutcomes?: DexScreenerTargetOutcome[];
}

export interface RankedDexScreenerCandidate {
  asset: PeggedAsset;
  index: number;
  exactTargets: DexScreenerTarget[];
  missingGenerations: number;
}

export interface DexScreenerBatchTarget {
  entry: RankedDexScreenerCandidate;
  target: DexScreenerTarget;
}

function rotateValues<T>(values: readonly T[], offset: number): T[] {
  if (values.length <= 1) return [...values];
  const normalizedOffset = ((offset % values.length) + values.length) % values.length;
  return [...values.slice(normalizedOffset), ...values.slice(0, normalizedOffset)];
}

async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  throwIfAborted(signal);

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([operation, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const ADDRESS_CHAIN_ALIASES: Record<string, string> = {
  avax: "avalanche",
};

function resolveDexTargetChain(rawChain: string): string | null {
  const normalized = rawChain.trim().toLowerCase();
  return resolveChainId(ADDRESS_CHAIN_ALIASES[normalized] ?? normalized);
}

export function buildDexScreenerTargets(asset: PeggedAsset): DexScreenerTarget[] {
  // Vaults with a share price per chain: only the reviewed contract the asset price quotes may price it.
  const quoteChain = shareRateQuoteChain(String(asset.id));
  const rawAddress = quoteChain ? undefined : asset.address?.trim();

  const targets: DexScreenerTarget[] = [];
  const seen = new Set<string>();
  const pushTarget = (chain: string | null, address: string, expectedSymbol?: string) => {
    if (!chain || !DS_CHAIN_MAP[chain]) return;
    const trimmedAddress = address.trim();
    const normalizedAddress = trimmedAddress.startsWith("0x") ? trimmedAddress.toLowerCase() : trimmedAddress;
    if (!normalizedAddress) return;
    const normalizedExpectedSymbol = expectedSymbol?.trim();
    const key = `${chain}:${normalizedAddress}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({
      chain,
      address: normalizedAddress,
      ...(normalizedExpectedSymbol ? { expectedSymbol: normalizedExpectedSymbol } : {}),
    });
  };

  if (rawAddress?.includes(":")) {
    const [rawChain, ...rest] = rawAddress.split(":");
    pushTarget(resolveDexTargetChain(rawChain), rest.join(":").trim());
    return targets;
  }

  if (rawAddress) {
    for (const rawChain of asset.chains ?? []) {
      pushTarget(resolveChainId(rawChain), rawAddress);
    }

    if (targets.length === 0) {
      pushTarget(rawAddress.startsWith("0x") ? "ethereum" : "solana", rawAddress);
    }
    return targets;
  }

  const meta = WORKER_ACTIVE_META_BY_ID.get(String(asset.id));
  const deployments = [...(meta?.contracts ?? []), ...(meta?.tradedContracts ?? [])];
  for (const deployment of deployments) {
    const address = deployment.address?.trim();
    if (!address || (quoteChain && deployment.chain !== quoteChain)) continue;
    pushTarget(resolveChainId(deployment.chain), address, asset.symbol);
  }

  return targets;
}

function selectDexScreenerBatch(
  candidates: RankedDexScreenerCandidate[],
  rotationCycle: number,
  originalMissingPriceIds?: ReadonlySet<string>,
): DexScreenerBatchTarget[] {
  const targetsByChain = new Map<string, DexScreenerBatchTarget[]>();
  const maxTargetCount = Math.max(...candidates.map((entry) => entry.exactTargets.length));

  // Preserve the existing deployment-round ordering inside each chain: every
  // asset's first deployment is considered before any second deployment.
  for (let targetIndex = 0; targetIndex < maxTargetCount; targetIndex += 1) {
    for (const entry of candidates) {
      const target = entry.exactTargets[targetIndex];
      if (!target) continue;
      const chainTargets = targetsByChain.get(target.chain) ?? [];
      chainTargets.push({ entry, target });
      targetsByChain.set(target.chain, chainTargets);
    }
  }

  const allChainGroups = [...targetsByChain.entries()]
    .sort(([leftChain], [rightChain]) => leftChain.localeCompare(rightChain))
    .map(([, targets]) => targets);
  const missingChainGroups = originalMissingPriceIds?.size
    ? allChainGroups.filter((targets) => targets.some(({ entry }) => originalMissingPriceIds.has(entry.asset.id)))
    : [];
  const chainGroups = missingChainGroups.length > 0 ? missingChainGroups : allChainGroups;
  if (chainGroups.length === 0) return [];

  // DexScreener batches cannot cross chains. Rotate the selected chain each
  // hour, matching the corroboration cadence, then rotate within that chain so a persistent
  // gap on one network cannot starve candidates on another.
  const chainIndex = ((rotationCycle % chainGroups.length) + chainGroups.length) % chainGroups.length;
  const chainTargets = chainGroups[chainIndex];
  const chainVisit = Math.floor(rotationCycle / chainGroups.length);
  const missingTargets = chainTargets.filter(({ entry }) => originalMissingPriceIds?.has(entry.asset.id));
  const otherTargets = chainTargets.filter(({ entry }) => !originalMissingPriceIds?.has(entry.asset.id));
  const selected: DexScreenerBatchTarget[] = [];
  // Keep rotation within each priority tier; recovery consumes the same single
  // request, while already-priced probes use only its spare capacity.
  for (const targets of [missingTargets, otherTargets]) {
    const capacity = DEXSCREENER_BATCH_SIZE - selected.length;
    if (capacity === 0) break;
    const offset = targets.length > capacity ? (chainVisit * capacity) % targets.length : 0;
    selected.push(...rotateValues(targets, offset).slice(0, capacity));
  }
  return selected;
}


function resolveDexScreenerAddressPrice(
  asset: PeggedAsset,
  target: DexScreenerTarget,
  pairs: Awaited<ReturnType<typeof fetchDsTokenPoolsWithStatus>>["pairs"],
  fxRates: Record<string, number> | undefined,
): { price: number | null; rejectionClass: string | null } {
  const matched = pairs.filter((pair) => getDsTrackedTokenSide(pair, target.address, target.chain) !== null);
  if (matched.length === 0) return { price: null, rejectionClass: pairs.length === 0 ? "empty-response" : "identity-mismatch" };
  const liquid = matched.filter((pair) => Number.isFinite(pair.liquidity?.usd) &&
    pair.liquidity!.usd >= DEXSCREENER_MIN_LIQUIDITY_USD);
  if (liquid.length === 0) return { price: null, rejectionClass: "missing-liquidity" };
  const symbolMatched = liquid.filter((pair) => !target.expectedSymbol ||
    getDsTrackedTokenSymbol(pair, target.address, target.chain)?.toUpperCase() === target.expectedSymbol.toUpperCase());
  if (symbolMatched.length === 0) return { price: null, rejectionClass: "symbol-mismatch" };
  // The five-minute volume bucket shows recent trading. It supplies no
  // timestamp for the price itself, so keep the market observation clock null.
  const traded = symbolMatched.filter((pair) => Number.isFinite(pair.volume?.m5) && pair.volume!.m5 > 0);
  if (traded.length === 0) return { price: null, rejectionClass: "missing-recent-trade-evidence" };
  const prices = traded
    .map((pair) => getDsTrackedTokenPriceUsd(pair, target.address, target.chain).priceUsd)
    .filter((price): price is number => typeof price === "number" && Number.isFinite(price) && price > 0);

  const price = median(prices);
  if (price == null) return { price: null, rejectionClass: "invalid-price" };

  return isUsableFallbackPrice(asset, price, fxRates)
    ? { price, rejectionClass: null } : { price: null, rejectionClass: "price-rejected" };
}

function dexScreenerFailureKind(result: Awaited<ReturnType<typeof fetchDsTokenPoolsWithStatus>>): string {
  if (result.hardRefusal) return "rate-limited";
  if (result.status != null && result.status >= 400) return "http-error";
  if (result.error?.includes("schema changed")) return "invalid-shape";
  if (result.error?.includes("no valid pair rows")) return "invalid-pairs";
  if (result.error?.includes("JSON parse failed")) return "malformed-json";
  if (result.error?.includes("Fetch failed")) return "no-response";
  return "upstream-error";
}

export async function runDexScreenerPass(
  assets: PeggedAsset[],
  fxRates: Record<string, number> | undefined,
  db: D1Database | undefined,
  signal?: AbortSignal,
  previousMissingGenerationsById?: ReadonlyMap<string, number>,
  /**
   * Wall clock driving the chain-rotation cycle. Production leaves it
   * undefined and reads the real clock; a caller that needs a reproducible
   * pick (a test, a replay) pins it. Without this the chain a run selects
   * depends on the hour it happens to execute in, so an assertion on
   * which deployment leads passes locally and fails in CI — which is why the
   * pinned URL in `enrich-prices-fallback-cmc.test.ts` had to be
   * weakened to a prefix at `ebe1340c7`.
   */
  nowMs?: number,
  originalMissingPriceIds?: ReadonlySet<string>,
  exactBatch?: DexScreenerBatchTarget[],
): Promise<DexScreenerPassResult> {
  let resolved = 0;
  const diagnostics: PricingProviderAttemptDiagnostic[] = [];
  const targetOutcomes: DexScreenerTargetOutcome[] = [];

  const stillMissing = collectMissingPriceCandidates(assets);
  if (stillMissing.length === 0) {
    return { resolved, failures: [] };
  }

  if (stillMissing.length > DEXSCREENER_BATCH_SIZE) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "dexscreener-targets-capped",
      message: "Assets still missing prices; capping DexScreener to one address batch",
      provider: "dexscreener",
      metadata: { missingAssetCount: stillMissing.length, batchSize: DEXSCREENER_BATCH_SIZE },
    });
  }

  // Priority order: assets that have gone unpriced across the most prior
  // generations first (so a persistent gap never starves under the request
  // cap), then the existing circulating-desc + id tiebreak.
  const rankedDexCandidates: RankedDexScreenerCandidate[] = [...stillMissing]
    .map((entry) => ({
      ...entry,
      exactTargets: buildDexScreenerTargets(entry.asset),
      missingGenerations: previousMissingGenerationsById?.get(entry.asset.id) ?? 0,
    }))
    .sort((left, right) => {
      if (right.missingGenerations !== left.missingGenerations) {
        return right.missingGenerations - left.missingGenerations;
      }

      const leftCirculating = getCirculatingRawOrNull(left.asset);
      const rightCirculating = getCirculatingRawOrNull(right.asset);
      if (rightCirculating !== leftCirculating) {
        if (leftCirculating === null) return 1;
        if (rightCirculating === null) return -1;
        return rightCirculating - leftCirculating;
      }

      return left.asset.id.localeCompare(right.asset.id);
    });

  const rotationCycle = Math.floor((nowMs ?? Date.now()) / DEXSCREENER_ROTATION_INTERVAL_MS);
  const dexCandidates = rankedDexCandidates;

  const exactCandidateCount = dexCandidates.filter((entry) => entry.exactTargets.length > 0).length;

  if (exactCandidateCount === 0) {
    await recoverProviderOnNoCandidates({
      db,
      circuitSource: CIRCUIT_SOURCE.DEXSCREENER_PRICES,
      diagnostic: {
        source: "dexscreener-exact",
        stage: "no-candidates",
        endpoint: "api.dexscreener.com/tokens/v1",
      },
      diagnostics,
    });
    return diagnostics.length > 0 ? { resolved, failures: [], diagnostics } : { resolved, failures: [] };
  }

  const dexscreenerAllowed = await isProviderCircuitAllowed({
    db,
    circuitSource: CIRCUIT_SOURCE.DEXSCREENER_PRICES,
    diagnostic: {
      source: "dexscreener-exact",
      stage: "fallback",
      endpoint: "api.dexscreener.com/tokens/v1",
      candidateCount: exactCandidateCount,
    },
    diagnostics,
    errorMessage: "DexScreener exact circuit open",
  });
  let dexExactAttempts = 0;
  let dexExactSuccessfulCalls = 0;

  if (dexscreenerAllowed) {
    const passTimeout = createTimeoutSignal({
      timeoutMs: DEXSCREENER_PASS_BUDGET_MS,
      timeoutReason: DEXSCREENER_PASS_TIMEOUT_ERROR,
      parentSignal: signal,
    });
    const dexBudgetDeadlineMs = Date.now() + DEXSCREENER_PASS_BUDGET_MS;
    const batch = exactBatch ?? selectDexScreenerBatch(dexCandidates, rotationCycle, originalMissingPriceIds);

    try {
      throwIfAborted(passTimeout.signal);
      const exactRemainingBudgetMs = dexBudgetDeadlineMs - Date.now();
      if (batch.length > 0 && exactRemainingBudgetMs > 0) {
        const batchChain = batch[0].target.chain;
        const batchAddressPath = [...new Set(batch.map(({ target }) => target.address))].join(",");
        dexExactAttempts = 1;
        let lookupFailureRecorded = false;
        const pushExactFailure = (errorClass: string, errorMessage: string, status: number | null = null) => {
          lookupFailureRecorded = true;
          diagnostics.push({
            source: "dexscreener-exact",
            stage: "fallback",
            endpoint: endpointLabel(`https://api.dexscreener.com/tokens/v1/${batchChain}/${batchAddressPath}`),
            status,
            ok: false,
            success: false,
            candidateCount: batch.length,
            errorClass,
            errorMessage,
          });
        };

        let lookupResult: Awaited<ReturnType<typeof fetchDsTokenPoolsWithStatus>>;
        try {
          const requestTimeout = createTimeoutSignal({
            timeoutMs: Math.min(DEXSCREENER_REQUEST_TIMEOUT_MS, exactRemainingBudgetMs),
            timeoutReason: new DOMException(
              `DexScreener exact lookup timed out after ${Math.min(DEXSCREENER_REQUEST_TIMEOUT_MS, exactRemainingBudgetMs)}ms`,
              "TimeoutError",
            ),
            parentSignal: passTimeout.signal,
          });
          try {
            lookupResult = await abortable(
              fetchDsTokenPoolsWithStatus(
                batchChain,
                batchAddressPath,
                requestTimeout.signal,
                Math.min(DEXSCREENER_REQUEST_TIMEOUT_MS, exactRemainingBudgetMs),
                DEXSCREENER_MAX_RETRIES,
              ),
              requestTimeout.signal,
            );
          } finally {
            requestTimeout.dispose();
          }
        } catch (error) {
          if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
          logWorkerEvent({
            scope: "lib",
            job: "sync-stablecoins",
            level: "warn",
            event: "dexscreener-exact-batch-threw",
            message: "DexScreener exact batch lookup threw",
            provider: "dexscreener",
            metadata: { chain: batchChain, targetCount: batch.length },
            error,
          });
          pushExactFailure(errorClassFor(error), errorMessageFor(error));
          lookupResult = {
            ok: false,
            pairs: [],
            error: errorMessageFor(error),
          };
        }

        const { pairs } = lookupResult;
        const answered = lookupResult.ok || (lookupResult.status === 404 && !lookupResult.hardRefusal);
        if (answered) {
          dexExactSuccessfulCalls = 1;
        } else if (!lookupFailureRecorded) {
          logWorkerEvent({
            scope: "lib",
            job: "sync-stablecoins",
            level: "warn",
            event: "dexscreener-exact-batch-failed",
            message: "DexScreener exact batch lookup failed",
            provider: "dexscreener",
            metadata: { chain: batchChain, targetCount: batch.length,
              status: lookupResult.status ?? null, contentType: lookupResult.contentType?.slice(0, 80) ?? null,
              hardRefusal: lookupResult.hardRefusal === true, errorClass: dexScreenerFailureKind(lookupResult) },
          });
          pushExactFailure(
            dexScreenerFailureKind(lookupResult),
            lookupResult.error
              ? `DexScreener exact lookup returned no usable response: ${lookupResult.error}`
              : "DexScreener exact lookup returned no usable response",
            lookupResult.status ?? null,
          );
        }

        if (answered) {
          const resolvedAssetIds = new Set<string>();
          const assetAttempts: NonNullable<PricingProviderAttemptDiagnostic["assetAttempts"]> = [];
          for (const { entry, target } of batch) {
            if (resolvedAssetIds.has(entry.asset.id)) continue;
            const { price: exactPrice, rejectionClass } = resolveDexScreenerAddressPrice(entry.asset, target, pairs, fxRates);
            if (exactPrice == null) {
              targetOutcomes.push({ assetId: entry.asset.id, chain: target.chain, target: target.address,
                result: "empty", rejectionClass: rejectionClass!, candidateAt: Math.floor(Date.now() / 1000) });
              continue;
            }

            applyResolvedPrice(assets[entry.index], exactPrice, "dexscreener-exact", "fallback", null, "unknown");
            resolved += 1;
            resolvedAssetIds.add(entry.asset.id);
            const collectedAt = Math.floor(Date.now() / 1000);
            targetOutcomes.push({ assetId: entry.asset.id, chain: target.chain, target: target.address,
              result: "resolved", candidateAt: collectedAt, recentActivity: { evidence: "positive-volume-m5", collectedAt } });
          }
          assetAttempts.push(...targetOutcomes.map((outcome) => outcome.result === "empty"
            ? { assetId: outcome.assetId, adapter: "dexscreener-exact", source: "dexscreener-exact",
                chain: outcome.chain, target: outcome.target, state: "attempted" as const, result: "empty" as const,
                rejectionClass: outcome.rejectionClass, candidateAt: outcome.candidateAt, replaySafe: false }
            : { assetId: outcome.assetId, adapter: "dexscreener-exact", source: "dexscreener-exact",
                chain: outcome.chain, target: outcome.target, state: "attempted" as const, result: "resolved" as const,
                candidateAt: outcome.candidateAt, observedAt: outcome.observedAt, replaySafe: false }));
          diagnostics.push({ source: "dexscreener-exact", stage: "fallback",
            endpoint: endpointLabel(`https://api.dexscreener.com/tokens/v1/${batchChain}/${batchAddressPath}`),
            status: lookupResult.status ?? null, ok: true, success: true,
            candidateCount: batch.length, responseRowCount: pairs.length, resolvedCount: resolvedAssetIds.size, assetAttempts });
        }
      } else if (batch.length > 0) {
        logWorkerEvent({
          scope: "lib",
          job: "sync-stablecoins",
          level: "warn",
          event: "dexscreener-pass-budget-exhausted",
          message: "DexScreener pass budget exhausted",
          provider: "dexscreener",
          metadata: { attemptedRequests: dexExactAttempts, maxRequests: DEXSCREENER_MAX_REQUESTS },
        });
      }
    } catch (error) {
      if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
      if (!passTimeout.isTimedOut()) throw error instanceof Error ? error : new Error(String(error));
      logWorkerEvent({
        scope: "lib",
        job: "sync-stablecoins",
        level: "warn",
        event: "dexscreener-pass-timed-out",
        message: "DexScreener pass timed out",
        provider: "dexscreener",
        metadata: { attemptedRequests: dexExactAttempts, maxRequests: DEXSCREENER_MAX_REQUESTS },
      });
    } finally {
      passTimeout.dispose();
    }

    await recordProviderOutcomeSafe({
      db,
      circuitSource: CIRCUIT_SOURCE.DEXSCREENER_PRICES,
      attempted: dexExactAttempts,
      successful: dexExactSuccessfulCalls,
    });
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "info",
      event: "dexscreener-pass-complete",
      message: "DexScreener pass complete",
      provider: "dexscreener",
      metadata: {
        successfulExactCalls: dexExactSuccessfulCalls,
        attemptedExactCalls: dexExactAttempts,
        resolvedAssetCount: resolved,
      },
    });
  } else {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "dexscreener-exact-circuit-open",
      message: "DexScreener exact circuit open; skipping pass 4",
      provider: "dexscreener",
    });
  }

  return { resolved, failures: [], diagnostics, targetOutcomes };
}
