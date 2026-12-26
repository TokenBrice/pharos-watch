import { logWorkerEventArgs } from "../lib/structured-log";
import type { CronResult } from "../lib/cron-logger";
import { CIRCUIT_SOURCE } from "../lib/constants";
import { shouldAttemptFetch, recordOutcome } from "../lib/circuit-breaker";
import type { ChainRpcConfig } from "../lib/chain-registry";
import { runCadenceBucketPublication } from "../lib/cadence-bucket";
import { getEcbFixingClocks, isFreshFxObservation, loadFxRateState, type FxRatesMeta } from "../lib/fx-rate-state";
import type { ChainlinkReferenceQuoteSnapshot } from "../lib/chainlink-feeds";
import {
  EXPECTED_FX_PEG_KEYS,
  isValidFxRate,
  PRIMARY_CURRENCY_TO_PEG,
  PRIMARY_FX_CURRENCIES,
  SECONDARY_FX_CURRENCY_TO_PEG,
} from "../lib/fx-config";
import { loadCommodityPeerMedianReference, resolveMetalReferenceRates, type MetalPegKey } from "../lib/fx-metals";
import {
  FxSyncRunState,
  persistFxSyncResult,
  prepareChainlinkOverlay,
  runChainlinkOverlay,
  runOpenExchangeRatesOverlay,
} from "./sync-fx-rates-helpers";
import {
  loadExchangeRateApiPayload,
  loadFrankfurterPayload,
  loadSecondaryCurrencyCandidate,
  type SecondaryCurrencyLoadResult,
} from "./sync-fx-rates-sources";


/**
 * Fetches live FX rates from the European Central Bank (via api.frankfurter.dev)
 * and stores them in D1 cache as fallback rates for thin peg groups.
 *
 * Format matches FALLBACK_RATES in peg-rates.ts: { peggedEUR: 1.08, ... }
 * where the value is "USD per 1 unit of the currency".
 *
 * CNH, RUB, UAH, ARS, KGS, NGN, XOF, VND, KES, GHS, COP, CLP, PEN, and AED
 * use the secondary currency API because Frankfurter/ECB does not publish them
 * all directly. CZK, PLN, and NZD use the primary Frankfurter/ECB business-daily path.
 * Supported Chainlink feeds overlay the reference cache for a curated subset
 * of fiat and commodity pegs when the on-chain quotes are fresh and plausible.
 * Triggered every 15 minutes, with scheduled deliveries grouped into one
 * generation-fenced 30-minute publication bucket.
 */
export interface SyncFxRatesOptions {
  scheduledAtSec?: number;
}

const FX_CADENCE_SEC = 30 * 60;
const FX_CADENCE_KEY = "sync-fx-rates:cadence";
const FX_STALE_CLAIM_SEC = 12 * 60;
const FX_SOURCE_TTL_SEC = {
  "secondary:jsdelivr": 6 * 3600,
  "secondary:pages.dev": 6 * 3600,
  "secondary:jsdelivr-versioned": 6 * 3600,
  metals: FX_CADENCE_SEC,
  chainlink: FX_CADENCE_SEC,
} as const;
const SECONDARY_ENDPOINT_SOURCE_KEYS = {
  jsdelivr: "secondary:jsdelivr",
  "pages.dev": "secondary:pages.dev",
  "jsdelivr-versioned": "secondary:jsdelivr-versioned",
} as const;

type FxSourceLastSuccess = Partial<Record<keyof typeof FX_SOURCE_TTL_SEC, number>>;

function isFxSourceDue(
  source: keyof typeof FX_SOURCE_TTL_SEC,
  lastSuccessAt: FxSourceLastSuccess,
  nowSec: number,
): boolean {
  const timestamp = lastSuccessAt[source];
  if (timestamp == null) return true;
  const ttl = FX_SOURCE_TTL_SEC[source];
  // Compare 30m cadence buckets for metals/Chainlink so 1s cron jitter never skips a slot.
  if (ttl === FX_CADENCE_SEC) {
    return Math.floor(nowSec / FX_CADENCE_SEC) > Math.floor(timestamp / FX_CADENCE_SEC);
  }
  return nowSec - timestamp >= ttl;
}

function carryForwardRates(
  state: FxSyncRunState,
  pegKeys: readonly string[],
): void {
  for (const pegKey of pegKeys) {
    if (!(pegKey in state.usableRates)) {
      state.ensureCachedRate(pegKey, "source TTL");
    }
  }
}

export async function syncFxRates(
  db: D1Database,
  signal?: AbortSignal,
  openExchangeRatesKey?: string,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null, etherscanApiKey?: string | null,
  options: SyncFxRatesOptions = {},
): Promise<CronResult> {
  const syncStartSec = Math.floor(Date.now() / 1000);
  const scheduledAtSec = options.scheduledAtSec ?? syncStartSec;
  return runCadenceBucketPublication(db, {
    key: FX_CADENCE_KEY,
    cadenceSec: FX_CADENCE_SEC,
    staleClaimAfterSec: FX_STALE_CLAIM_SEC,
    scheduledAtSec,
    startedAtSec: syncStartSec,
    job: "sync-fx-rates",
    releaseFailureEvent: "sync_fx_rates.cadence_claim_release_failed",
    releaseFailureMessage: "Failed to release FX cadence claim after publication failure",
    publication: () => runFxRatePublication(
      db,
      syncStartSec,
      signal,
      openExchangeRatesKey,
      chainRpcs,
      drpcApiKey,
      etherscanApiKey,
    ),
  });
}

async function runFxRatePublication(
  db: D1Database,
  syncStartSec: number,
  signal?: AbortSignal,
  openExchangeRatesKey?: string,
  chainRpcs?: Map<string, ChainRpcConfig>,
  drpcApiKey?: string | null,
  etherscanApiKey?: string | null,
): Promise<CronResult> {

  const runBestEffort = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      logWorkerEventArgs("handler", "warn", `[sync-fx-rates] Best-effort step failed (${label}):`, err);
    }
  };

  try {
    const prevState = await loadFxRateState(db);
    const sourceLastSuccessAtBySource = { ...prevState?.sourceLastSuccessAtBySource };
    let fallbackSecondaryCandidate: SecondaryCurrencyLoadResult | null = null;
    let exchangeRateApiRead: ReturnType<typeof loadExchangeRateApiPayload> | undefined;
    const loadExchangeRateApi = () => exchangeRateApiRead ??= loadExchangeRateApiPayload(signal, syncStartSec);
    const loadSecondaryForFallback = async () => {
      const candidate = await loadSecondaryCurrencyCandidate(signal, { nowSec: syncStartSec });
      fallbackSecondaryCandidate = candidate;
      return candidate;
    };
    const recordFallbackSecondarySuccess = () => {
      for (const endpoint of fallbackSecondaryCandidate?.successfulEndpoints ?? []) {
        sourceLastSuccessAtBySource[SECONDARY_ENDPOINT_SOURCE_KEYS[endpoint]] = syncStartSec;
      }
    };
    const primaryMappings = Object.entries(PRIMARY_CURRENCY_TO_PEG);
    const secondaryMappings = Object.entries(SECONDARY_FX_CURRENCY_TO_PEG);
    const syncState = new FxSyncRunState({
      prevState,
      syncStartSec,
      expectedPegKeys: EXPECTED_FX_PEG_KEYS,
      initialSources: {
        frankfurter: "ok",
        fawazahmed0: "fallback",
        exchangeRateApi: "unavailable",
        "gold-api.com": "error",
        "commodity-peer-median": "unavailable",
        chainlink: "unavailable",
        openExchangeRates: "unavailable",
      },
      validateRate: (pegKey, rate, prevRate) => isValidFxRate(pegKey, rate, prevRate, "[sync-fx-rates]"),
    });
    const commodityPeerMedian = await loadCommodityPeerMedianReference(db, syncStartSec);

    const frankfurterAllowed = await shouldAttemptFetch(db, CIRCUIT_SOURCE.FX_FRANKFURTER);
    const frankfurterRead = frankfurterAllowed
      ? await loadFrankfurterPayload(PRIMARY_FX_CURRENCIES, signal, syncStartSec)
      : { ok: false as const, kind: "unavailable" as const, statusCode: null };
    const frankfurterResult = frankfurterRead.ok && !getEcbFixingClocks(frankfurterRead.data.date, syncStartSec)
      ? { ok: false as const, kind: "invalid-payload" as const, issues: "invalid-ecb-fixing-clock" }
      : frankfurterRead;

    if (frankfurterAllowed && !frankfurterResult.ok) {
      await runBestEffort("recordOutcome:fx-frankfurter-failure", async () => {
        await recordOutcome(db, CIRCUIT_SOURCE.FX_FRANKFURTER, false);
      });
    }
    if (!frankfurterResult.ok && frankfurterResult.kind === "unavailable") {
      const cachedRateCount = Object.keys(syncState.prevRates).length;
      const liveFallback = await syncState.tryLiveFullSetFallback("error", {
        loadSecondaryCurrencyCandidate: loadSecondaryForFallback,
        loadExchangeRateApiPayload: loadExchangeRateApi,
        primaryMappings,
        secondaryMappings,
      });
      recordFallbackSecondarySuccess();
      if (liveFallback === "partial") {
        syncState.degrade("partial-live-fallback-coverage");
      }
      if (liveFallback !== "full" && cachedRateCount > 0) {
        logWorkerEventArgs("handler", "warn",
          `[sync-fx-rates] Frankfurter API unavailable (${frankfurterResult.statusCode ?? "no response"}), using ${cachedRateCount} cached rates`,
        );
        syncState.enterCachedFallback("error");
      }
      if (liveFallback !== "full" && syncState.mode !== "cached-fallback") {
        throw new Error(`Frankfurter API returned ${frankfurterResult.statusCode ?? "no response"} without complete fallback coverage`);
      }
    }
    if (syncState.mode !== "cached-fallback") {
      if (frankfurterResult.ok) {
        await runBestEffort("recordOutcome:fx-frankfurter-success", async () => {
          await recordOutcome(db, CIRCUIT_SOURCE.FX_FRANKFURTER, true);
        });
        syncState.applyFrankfurterRates(
          frankfurterResult.data.rates,
          frankfurterResult.data.date,
          PRIMARY_CURRENCY_TO_PEG,
        );

        const dueSecondaryEndpoints = (Object.keys(SECONDARY_ENDPOINT_SOURCE_KEYS) as Array<
          keyof typeof SECONDARY_ENDPOINT_SOURCE_KEYS
        >).filter((endpoint) => isFxSourceDue(
          SECONDARY_ENDPOINT_SOURCE_KEYS[endpoint],
          sourceLastSuccessAtBySource,
          syncStartSec,
        ));
        if (dueSecondaryEndpoints.length === 0) {
          carryForwardRates(syncState, Object.values(SECONDARY_FX_CURRENCY_TO_PEG));
          syncState.sources.fawazahmed0 = prevState?.sources?.fawazahmed0 ?? "cached";
        } else {
          try {
            const secondaryCandidate = await loadSecondaryCurrencyCandidate(signal, {
              endpoints: dueSecondaryEndpoints,
              nowSec: syncStartSec,
            });
            if (secondaryCandidate) {
              syncState.applySecondaryRates(secondaryCandidate, secondaryMappings);
              for (const endpoint of secondaryCandidate.successfulEndpoints ?? [secondaryCandidate.endpoint]) {
                sourceLastSuccessAtBySource[SECONDARY_ENDPOINT_SOURCE_KEYS[endpoint]] = syncStartSec;
              }
              syncState.sources.fawazahmed0 = Object.values(SECONDARY_FX_CURRENCY_TO_PEG).every(
                (pegKey) => pegKey in syncState.usableRates,
              )
                ? "ok"
                : "partial";
            } else {
              syncState.sources.fawazahmed0 = "error";
            }
            carryForwardRates(syncState, Object.values(SECONDARY_FX_CURRENCY_TO_PEG));
          } catch (e) {
            logWorkerEventArgs("handler", "warn", "[sync-fx-rates] Secondary FX API failed:", e);
            syncState.sources.fawazahmed0 = "error";
            carryForwardRates(syncState, Object.values(SECONDARY_FX_CURRENCY_TO_PEG));
          }
        }
      } else if (frankfurterResult.kind === "invalid-payload") {
        syncState.validationIssues = frankfurterResult.issues;
        const cachedRateCount = Object.keys(syncState.prevRates).length;
        const liveFallback = await syncState.tryLiveFullSetFallback("invalid-payload", {
          loadSecondaryCurrencyCandidate: loadSecondaryForFallback,
          loadExchangeRateApiPayload: loadExchangeRateApi,
          primaryMappings,
          secondaryMappings,
        });
        recordFallbackSecondarySuccess();
        if (liveFallback === "full") {
          logWorkerEventArgs("handler", "warn", "[sync-fx-rates] Invalid Frankfurter payload, using live FX fallback");
        } else if (cachedRateCount > 0) {
          if (liveFallback === "partial") {
            syncState.degrade("partial-live-fallback-coverage");
          }
          logWorkerEventArgs("handler", "warn", `[sync-fx-rates] Invalid frankfurter payload, using ${cachedRateCount} cached rates`);
          syncState.enterCachedFallback("invalid-payload");
        } else {
          throw new Error(`Frankfurter API payload validation failed: ${frankfurterResult.issues}`);
        }
      }
    }

    if (openExchangeRatesKey) {
      const status = await runOpenExchangeRatesOverlay(
        db,
        syncState,
        openExchangeRatesKey,
        signal,
        runBestEffort,
      );
      syncState.sources.openExchangeRates = status === "skipped" ? prevState?.sources?.openExchangeRates ?? "cached" : status;
      if (status === "ok" || status === "partial") {
        sourceLastSuccessAtBySource.openExchangeRates = syncStartSec;
      }
      if (syncState.hasRegimeCandidates()) {
        syncState.confirmRegimeChanges(await loadExchangeRateApi(), [...primaryMappings, ...secondaryMappings]);
      }
    }

    if (!frankfurterResult.ok) {
      syncState.ensureCadenceValidRate("peggedRUB", "RUB");
      if (!("peggedCNH" in syncState.usableRates)) {
        syncState.ensureCachedRate("peggedCNH", "CNH");
      }
    }

    const metalsDue = isFxSourceDue("metals", sourceLastSuccessAtBySource, syncStartSec);
    const chainlinkDue = isFxSourceDue("chainlink", sourceLastSuccessAtBySource, syncStartSec);
    let chainlinkPrepared: ChainlinkReferenceQuoteSnapshot | "unavailable" | undefined;
    if (metalsDue) {
      syncState.advanceEffectiveNow(Math.floor(Date.now() / 1000));
      // Fetch Chainlink first so a fresh metal round can corroborate a spot
      // move that exceeds the prior-value delta bound against a non-fresh
      // incumbent; the same snapshot is applied after metals below.
      if (chainlinkDue) {
        chainlinkPrepared = await prepareChainlinkOverlay(
          db,
          syncState,
          signal,
          chainRpcs,
          drpcApiKey,
          etherscanApiKey,
          runBestEffort,
        );
      }
      const freshChainlinkRates: Partial<Record<MetalPegKey, number>> = {};
      if (chainlinkPrepared && chainlinkPrepared !== "unavailable") {
        for (const pegKey of ["peggedGOLD", "peggedSILVER"] as const) {
          const quote = chainlinkPrepared.quotes.get(pegKey);
          if (quote && isFreshFxObservation(quote.updatedAt, "live", syncState.effectiveNowSec, { pegKey, cadence: "intraday" })) {
            freshChainlinkRates[pegKey] = quote.price;
          }
        }
      }
      const prevMetalRateIsFresh = (pegKey: MetalPegKey): boolean => isFreshFxObservation(
        prevState?.sourceUpdatedAtByPeg[pegKey] ?? null,
        prevState?.sourceModeByPeg[pegKey],
        syncState.effectiveNowSec,
        {
          pegKey,
          cadence: prevState?.sourceCadenceByPeg[pegKey],
          sourceDate: prevState?.sourceDateByPeg?.[pegKey] ?? null,
        },
      );
      const metals = await resolveMetalReferenceRates({
        prevRates: syncState.prevRates,
        prevRateIsFresh: prevMetalRateIsFresh,
        commodityPeerMedian,
        freshChainlinkRates,
        syncStartSec: syncState.effectiveNowSec,
        signal,
        validateRate: (pegKey, rate, prevRate) => isValidFxRate(pegKey, rate, prevRate, "[sync-fx-rates]"),
      });
      syncState.advanceEffectiveNow(Math.floor(Date.now() / 1000));
      syncState.applyResolvedMetals(metals);
      syncState.sources["gold-api.com"] = metals.sources["gold-api.com"];
      syncState.sources["commodity-peer-median"] = metals.sources["commodity-peer-median"];
      if (metals.sources["gold-api.com"] !== "error") {
        sourceLastSuccessAtBySource.metals = syncState.effectiveNowSec;
      }
    } else {
      carryForwardRates(syncState, ["peggedGOLD", "peggedSILVER"]);
      syncState.sources["gold-api.com"] = prevState?.sources?.["gold-api.com"] ?? "cached";
      syncState.sources["commodity-peer-median"] = prevState?.sources?.["commodity-peer-median"] ?? "cached";
    }

    if (chainlinkDue) {
      syncState.advanceEffectiveNow(Math.floor(Date.now() / 1000));
      syncState.sources.chainlink = await runChainlinkOverlay(
        db,
        syncState,
        signal,
        chainRpcs,
        drpcApiKey,
        etherscanApiKey,
        runBestEffort,
        chainlinkPrepared,
      );
      syncState.advanceEffectiveNow(Math.floor(Date.now() / 1000));
      if (syncState.sources.chainlink === "ok" || syncState.sources.chainlink === "partial") {
        sourceLastSuccessAtBySource.chainlink = syncState.effectiveNowSec;
      }
    } else {
      syncState.sources.chainlink = prevState?.sources?.chainlink ?? "cached";
    }
    const finishSec = Math.max(syncStartSec, Math.floor(Date.now() / 1000));
    syncState.advanceEffectiveNow(finishSec);
    syncState.enforcePublicationOrder();
    syncState.maybeRecoverFromCachedFallback();

    const missing = syncState.getMissingPegKeys();
    if (Object.keys(syncState.usableRates).length === 0) {
      await syncState.flushCronEvents(db);
      throw new Error("sync-fx-rates produced zero usable rates");
    }
    if (missing.length > 0) {
      syncState.degrade("incomplete-expected-fx-coverage");
      logWorkerEventArgs("handler", "warn", `[sync-fx-rates] Missing rates for: ${missing.join(", ")}`);
    }

    const meta: FxRatesMeta = {
      ...syncState.buildPersistedMeta(),
      sourceLastSuccessAtBySource,
    };
    return persistFxSyncResult(db, syncState, meta, meta.usableSyncAt, Object.values(SECONDARY_FX_CURRENCY_TO_PEG));
  } catch (err) {
    logWorkerEventArgs("handler", "error", `[sync-fx-rates] Failed:`, err);
    throw err instanceof Error ? err : new Error(String(err));
  }
}
