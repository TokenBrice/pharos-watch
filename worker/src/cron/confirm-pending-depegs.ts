import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { matchesCuratedBinanceAsset } from "@shared/lib/pricing-provider-config";
import { collectOnDemandConfirmationEvidence, createConfirmationBudget, type InRunDepegEvidence } from "./pending-depeg-ondemand";
import { nativePegQuoteRequest } from "./depeg-detection/hydration";
import type { FxRateState } from "../lib/fx-rate-state";
import { logWorkerEventArgs } from "../lib/structured-log";
import { PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible";
import { DEPEG_PRIMARY_PRICE_MAX_AGE_SEC } from "@shared/lib/depeg-config";
import {
  DEPEG_PENDING_SLOT_MIN_SEC,
  DEPEG_EVENT_MIN_SUPPLY_USD,
  DEPEG_SUSTAINED_SINGLE_SOURCE_AT_PAR_POOL_MIN_TVL_USD,
  DEX_PROTOCOL_SOURCE_FRESHNESS_SEC,
  DEX_FRESHNESS_SEC,
} from "@shared/lib/depeg-operational-config";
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
import { detectionPrice, deriveDetectionPegRates } from "../lib/peg-reference-admission/reference-policy";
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
  inRunEvidence?: InRunDepegEvidence,
): Promise<DepegStageResult & { providerDiagnostics: PricingProviderAttemptDiagnostic[] }> {
  throwIfAborted(signal);
  const providerDiagnostics: PricingProviderAttemptDiagnostic[] = [];
  const pending = await db
    .prepare(SELECT_PENDING_CONFIRMATION_SQL)
    .all<PendingDepegRow>();

  const rows = pending.results ?? [];
  if (rows.length === 0) return { status: "completed", providerDiagnostics };

  const now = Math.floor(Date.now() / 1000);
  if (inRunEvidence?.primaryPriceResults) {
    assets = assets.map((asset) => detectionPrice(asset, inRunEvidence.primaryPriceResults?.get(asset.id), now));
  }
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const nativePegQuotes = await fetchCurrentNativePegQuotes(
    rows.map((row) => nativePegQuoteRequest(row.stablecoin_id)),
    signal,
    coingeckoApiKey,
    { diagnostics: providerDiagnostics, stage: "depeg-confirmation" },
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
    .prepare("SELECT stablecoin_id FROM depeg_events WHERE ended_at IS NULL")
    .all<{ stablecoin_id: string }>();
  const openEventRows = openEvents.results ?? [];
  const openSet = new Set(openEventRows.map((r) => r.stablecoin_id));
  throwIfAborted(signal);
  const { rates: pegRates, sources: pegRateSources, counts: pegRateCounts, referenceContext } = await deriveDetectionPegRates(
    db, assets, PSI_ELIGIBLE_META_BY_ID, openSet, fxFallbackRates, detectionFxState, now,
  );

  let cexPrices: Map<string, number> | null = null;
  const cexAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.BINANCE_PRICES);
  const needsBinance = rows.some((row) => now - row.first_seen_at >= DEPEG_PENDING_SLOT_MIN_SEC &&
    (!inRunEvidence || (matchesCuratedBinanceAsset(row.symbol, row.stablecoin_id) &&
      inRunEvidence.primaryPriceResults?.get(row.stablecoin_id)?.allPrices?.binance == null)));
  if (cexAllowed && needsBinance && openEventRows.length < MAX_OPEN_DEPEG_EVENTS) {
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

  if (inRunEvidence) {
    for (const row of rows) {
      const mark = inRunEvidence.primaryPriceResults?.get(row.stablecoin_id)?.allPrices?.binance;
      if (mark && matchesCuratedBinanceAsset(row.symbol, row.stablecoin_id)) {
        (cexPrices ??= new Map()).set(row.symbol.toUpperCase(), mark);
      }
    }
  }
  const coingeckoAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.COINGECKO_CONFIRM);

  let executedMutationCount = 0;

  const executeCandidateMutations = async (statements: D1PreparedStatement[]) => {
    if (statements.length === 0) return 0;
    throwIfAborted(signal);
    const changes = await executeAtomicBatch(db, statements, { signal });
    executedMutationCount += statements.length;
    return changes;
  };

  let openCount = openEventRows.length;
  const budget = createConfirmationBudget();
  const priority = (row: PendingDepegRow) => {
    const supply = getCirculatingRawOrNull(assetById.get(row.stablecoin_id));
    return supply == null ? -1 : Math.abs(row.last_seen_bps ?? row.first_seen_bps) * supply;
  };
  rows.sort((a, b) => priority(b) - priority(a));
  const failures: unknown[] = [];
  for (const row of rows) {
    throwIfAborted(signal);
    try {
      const current = assetById.get(row.stablecoin_id);
      const withheld = inRunEvidence?.withheldSevereQuotes?.get(row.stablecoin_id);
      const asset = current && row.pending_class === "withheld-severe" && withheld &&
          (current.price == null || current.priceSource === "cached") &&
          withheld.observedAtMode === "upstream" && withheld.observedAt != null &&
          withheld.observedAt <= now && now - withheld.observedAt <= DEPEG_PRIMARY_PRICE_MAX_AGE_SEC &&
          withheld.price === row.last_price
        ? { ...current, price: withheld.price, priceSource: withheld.source, priceConfidence: "low" as const,
            priceObservedAtMode: withheld.observedAtMode, priceObservedAt: withheld.observedAt,
            agreeSources: [withheld.source], ...(withheld.upstreamKeys && { upstreamKeys: [...withheld.upstreamKeys] }) }
        : current;
      const pendingState = normalizePendingDepegRow(row);
      const plan = buildConfirmationPlan({
        db,
        row,
        pendingState,
        asset,
        recordExecutionSlot: !!inRunEvidence && asset?.priceSource?.split("+").includes("coingecko"),
        meta: PSI_ELIGIBLE_META_BY_ID.get(row.stablecoin_id),
        pegRates,
        pegRateSources,
        pegRateCounts,
        referenceContext,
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

      if (openCount >= MAX_OPEN_DEPEG_EVENTS) {
        await executeCandidateMutations(holdWrites);
        continue;
      }
      const evidence = plan.independentBasis ? plan.evidence : await collectConfirmationEvidence({
        ...plan,
        inRunPrimary: inRunEvidence?.primaryPriceResults?.get(row.stablecoin_id),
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

      const supply = getCirculatingRawOrNull(plan.asset);
      const receipts = supply != null && supply >= DEPEG_EVENT_MIN_SUPPLY_USD
        ? await collectOnDemandConfirmationEvidence(db, plan, evidence, inRunEvidence ?? {}, budget, now, signal)
        : [];

      if (plan.executionSlotOnly) {
        await executeCandidateMutations(receipts);
        continue;
      }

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
      const changes = await executeCandidateMutations([...holdWrites,
        ...(decision.statements.length ? decision.statements : receipts)]);
      if (decision.promoted && changes >= decision.statements.length) {
        openCount++;
        openSet.add(row.stablecoin_id);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      logWorkerEventArgs("handler", "error", `[depeg-confirm] Failed pending row ${row.id}`, error);
      failures.push(error);
    }
  }
  // Report the degraded stage only after all independent rows have settled.
  if (failures.length) throw failures[0];
  if (openCount >= MAX_OPEN_DEPEG_EVENTS) {
    logOpenDepegEventLimitReached("confirmation");
    return { status: "held", reason: "depeg-open-event-limit-reached", providerDiagnostics };
  }

  if (executedMutationCount > 0) {
    logWorkerEventArgs("handler", "info", `[depeg-confirm] Executed ${executedMutationCount} pending depeg mutations`);
  }

  return { status: "completed", providerDiagnostics };
}
