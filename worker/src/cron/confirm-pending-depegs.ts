import { nativePegQuoteRequest } from "./depeg-detection/hydration";
import type { FxRateState } from "../lib/fx-rate-state";
import { logWorkerEventArgs } from "../lib/structured-log";
import { PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible";
import { DEPEG_SUSTAINED_SINGLE_SOURCE_AT_PAR_POOL_MIN_TVL_USD, DEX_PROTOCOL_SOURCE_FRESHNESS_SEC, DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import type { PegAssetBase } from "@shared/types/price";
import { CIRCUIT_SOURCE } from "../lib/constants";
import { MAX_OPEN_DEPEG_EVENTS } from "../lib/depeg-threshold-policy";
import { POOL_CHALLENGE_MIN_TVL } from "../lib/price-depeg-voting-policy";
import { executeAtomicBatch } from "../lib/db";
import {
  loadDexPoolChallengers,
  loadDexPrices,
  logOpenDepegEventLimitReached,
  type DexVetoQuote,
} from "../lib/depeg-helpers";
import {
  normalizePendingDepegRow,
  buildPendingClosureHoldStatements,
  type PendingDepegRow,
} from "../lib/depeg-pending";
import { throwIfAborted } from "../lib/abort";
import { recordOutcomeSafe, shouldAttemptFetch } from "../lib/circuit-breaker";
import {
  createBinanceFetchSession,
  fetchBinancePricesForRun,
  type BinanceFetchSession,
} from "../lib/cex-tickers";
import { isSuccessfulOutcome } from "../lib/fetcher-result";
import {
  fetchCurrentNativePegQuotes,
  type NativePegQuoteSession,
} from "../lib/native-peg-quotes";
import type { PricingProviderAttemptDiagnostic } from "../lib/pricing-provider-diagnostics";
import {
  buildConfirmationPlan,
  SELECT_PENDING_CONFIRMATION_SQL,
} from "./pending-depeg-confirmation";
import { evaluatePromotionDecision } from "./pending-depeg-confirmation-decision";
import { collectConfirmationEvidence } from "./pending-depeg-confirmation-evidence";
import { loadReopenEscalationCandidate } from "./depeg-detection/escalation";
import { deriveDetectionPegRates } from "./depeg-detection/reference-policy";
import type { DepegStageResult } from "./depeg-detection/types";

/**
 * Process pending depeg records that require secondary confirmation.
 * Called after detectDepegEvents() in each sync cycle.
 *
 * For each pending record:
 * 1. Refresh peg/native/primary context and remove recovered, invalid, or
 *    superseded rows.
 * 2. Wait until the pending age clears the same-cycle minimum.
 * 3. Collect independent confirmation evidence from native peg quotes,
 *    CoinGecko/DefiLlama, DEX aggregate rows, CEX prices, and challenger pools.
 * 4. Apply the decision policy: promote when independent confirmation is
 *    strong enough, reject opposing evidence, expire rows past their dynamic
 *    limit, or leave mixed/insufficient evidence pending for the next cycle.
 */
export async function confirmPendingDepegs(
  db: D1Database,
  assets: PegAssetBase[],
  fxFallbackRates?: Record<string, number>,
  signal?: AbortSignal,
  coingeckoApiKey?: string | null,
  binanceSession?: BinanceFetchSession,
  nativePegSession?: NativePegQuoteSession,
  detectionFxState?: FxRateState | null,
): Promise<DepegStageResult & { providerDiagnostics: PricingProviderAttemptDiagnostic[] }> {
  throwIfAborted(signal);
  const providerDiagnostics: PricingProviderAttemptDiagnostic[] = [];
  const pending = await db
    .prepare(SELECT_PENDING_CONFIRMATION_SQL)
    .all<PendingDepegRow>();

  const rows = pending.results ?? [];
  if (rows.length === 0) return { status: "completed", providerDiagnostics };

  const now = Math.floor(Date.now() / 1000);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const nativePegQuotes = await fetchCurrentNativePegQuotes(
    rows.map((row) => nativePegQuoteRequest(row.stablecoin_id)),
    signal,
    coingeckoApiKey,
    undefined,
    nativePegSession,
  );

  throwIfAborted(signal);
  // Affirmative evidence keeps the 35-minute source budget. The sustained-onset veto also judges what it excludes.
  const excludedDexQuotes = new Map<string, DexVetoQuote[]>();
  const { dexPriceRows, dexPriceSources } = await loadDexPrices(
    db, now, DEX_PROTOCOL_SOURCE_FRESHNESS_SEC, undefined, excludedDexQuotes,
  );

  throwIfAborted(signal);
  const unreadableChallengerCoins = new Set<string>();
  const poolChallengers = await loadDexPoolChallengers(
    db,
    Math.min(POOL_CHALLENGE_MIN_TVL, DEPEG_SUSTAINED_SINGLE_SOURCE_AT_PAR_POOL_MIN_TVL_USD),
    DEX_FRESHNESS_SEC,
    now,
    unreadableChallengerCoins,
    excludedDexQuotes,
  );

  throwIfAborted(signal);
  const openEvents = await db
    .prepare("SELECT stablecoin_id FROM depeg_events WHERE ended_at IS NULL LIMIT ?")
    .bind(MAX_OPEN_DEPEG_EVENTS)
    .all<{ stablecoin_id: string }>();
  const openEventRows = openEvents.results ?? [];
  if (openEventRows.length >= MAX_OPEN_DEPEG_EVENTS) {
    logOpenDepegEventLimitReached("confirmation");
    return { status: "held", reason: "depeg-open-event-limit-reached", providerDiagnostics };
  }
  const openSet = new Set(openEventRows.map((r) => r.stablecoin_id));
  throwIfAborted(signal);
  const { rates: pegRates, sources: pegRateSources, counts: pegRateCounts } = await deriveDetectionPegRates(
    db, assets, PSI_ELIGIBLE_META_BY_ID, openSet, fxFallbackRates, detectionFxState, now,
  );

  let cexPrices: Map<string, number> | null = null;
  const cexAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.BINANCE_PRICES);
  if (cexAllowed) {
    throwIfAborted(signal);
    try {
      const outcome = await fetchBinancePricesForRun(
        db,
        binanceSession ?? createBinanceFetchSession(),
        signal,
        now,
      );
      const { prices, diagnostics } = outcome.value;
      for (const diagnostic of diagnostics) {
        providerDiagnostics.push({ ...diagnostic, stage: "depeg-confirmation" });
      }
      // An empty batch is a failed read, not an observed absence of CEX prices:
      // keep the null branch so evidence and the expiry limit see it.
      cexPrices = prices.size > 0 ? prices : null;
      await recordOutcomeSafe(db, CIRCUIT_SOURCE.BINANCE_PRICES, isSuccessfulOutcome(outcome));
    } catch (err) {
      if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
      await recordOutcomeSafe(db, CIRCUIT_SOURCE.BINANCE_PRICES, false);
      cexPrices = null;
    }
  }

  const coingeckoAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.COINGECKO_CONFIRM);

  let executedMutationCount = 0;

  const executeCandidateMutations = async (statements: D1PreparedStatement[]): Promise<void> => {
    if (statements.length === 0) return;
    throwIfAborted(signal);
    await executeAtomicBatch(db, statements, { signal });
    executedMutationCount += statements.length;
  };

  let openCount = openEventRows.length;
  for (const row of rows) {
    throwIfAborted(signal);
    if (openCount >= MAX_OPEN_DEPEG_EVENTS) {
      logOpenDepegEventLimitReached("confirmation");
      return { status: "held", reason: "depeg-open-event-limit-reached", providerDiagnostics };
    }
    const pendingState = normalizePendingDepegRow(row);
    const plan = buildConfirmationPlan({
      db,
      row,
      pendingState,
      asset: assetById.get(row.stablecoin_id),
      meta: PSI_ELIGIBLE_META_BY_ID.get(row.stablecoin_id),
      pegRates,
      pegRateSources,
      pegRateCounts,
      nativePegQuote: nativePegQuotes.get(row.stablecoin_id),
      openSet,
      challengerPools: poolChallengers.get(row.stablecoin_id),
      now,
    });

    if (plan.kind === "mutate") {
      await executeCandidateMutations(plan.statements);
      continue;
    }
    const heldAt = plan.kind === "wait" && plan.reason === "reference-market-closed" && !plan.legacyClosure ? now : null;
    const holdWrites = buildPendingClosureHoldStatements(db, row, heldAt);
    if (plan.kind === "wait") {
      await executeCandidateMutations(holdWrites);
      continue;
    }

    const evidence = plan.independentBasis ? plan.evidence : await collectConfirmationEvidence({
      ...plan,
      db,
      dexPriceRows,
      dexPriceSources,
      poolChallengers,
      unreadableChallengerCoins,
      excludedDexQuotes,
      cexAllowed,
      cexPrices,
      coingeckoAllowed,
      coingeckoApiKey,
      signal,
      now,
    });

    let reopenEscalationCandidate = null;
    if (plan.temporalSameDirectionConfirmed) {
      try {
        reopenEscalationCandidate = await loadReopenEscalationCandidate(db, {
          stablecoinId: row.stablecoin_id,
          direction: plan.pendingState.direction,
          startedAt: plan.eventStartedAt ?? plan.pendingState.firstSeenAt,
        });
      } catch (err) {
        logWorkerEventArgs(
          "handler",
          "warn",
          `[depeg-confirm] Failed to load reopen escalation carry-forward for ${row.stablecoin_id}; continuing promotion without carry-forward:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    const decision = evaluatePromotionDecision({
      db,
      plan,
      evidence,
      now,
      reopenEscalationCandidate,
    });
    await executeCandidateMutations([...holdWrites, ...decision.statements]);
    if (decision.promoted) {
      openCount++;
      openSet.add(row.stablecoin_id);
    }
  }

  if (executedMutationCount > 0) {
    logWorkerEventArgs("handler", "info", `[depeg-confirm] Executed ${executedMutationCount} pending depeg mutations`);
  }

  return { status: "completed", providerDiagnostics };
}
