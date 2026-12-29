import { REGISTRY_BY_LLAMA_ID } from "@shared/lib/stablecoin-id-registry";
import { WORKER_ACTIVE_META_BY_ID, WORKER_FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { FROZEN_SNAPSHOTS } from "@shared/lib/stablecoins/frozen-snapshots";
import type { FrozenSnapshot } from "@shared/lib/stablecoins/frozen-snapshots";
import { detectTrackedFxListFills } from "@shared/lib/pricing-list-fills";
import { detectDefiLlamaListFillDefaultPrices, isObservedPrice } from "@shared/lib/pricing-source-policy";
import { fetchTextWithRetry } from "../../lib/fetch-retry";
import { sleepWithSignal, throwIfAborted } from "../../lib/abort";
import { CIRCUIT_SOURCE, DEFILLAMA_BASE } from "../../lib/constants";
import { MIN_VALID_ASSET_COUNT } from "../../lib/stablecoin-intake-policy";
import { shouldAttemptFetch, recordOutcome } from "../../lib/circuit-breaker";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { DwellirNativeCapability } from "../../lib/dwellir-native";
import type { OnchainPartitionSummary } from "@shared/types/status/cron";
import { logWorkerEvent } from "../../lib/structured-log";
import type { CronProgressReporter } from "../../lib/cron-logger";
import type { PriceCacheEntry } from "../../lib/price-cache";
import type { PriceValidationReferences } from "../../lib/price-validation";
import { validatePublishedAssetPrice } from "../../lib/price-publish-policy";
import { reportStablecoinsStage, returnIfAborted } from "./runtime";
import { createCronResult } from "../../lib/cron-result";
import { isRecord } from "@shared/lib/type-guards";
import { isKinesisWrapperSupplyId, prefersReviewedNativeFiatSupply, reviewedMissingLegs } from "@shared/lib/onchain-supply-probe";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import type { PeggedAsset } from "./enrich-prices";
import { buildPreviousTrustedPriceLookup, createValidationContextResolver } from "./pricing";
import {
  admitPeggedAssetRows,
  applyTrackedAssetOverrides,
  type CanonicalDeduplicationResult,
  dedupeCanonicalAssets,
  filterStructurallyValidAssets,
  type IntakeQuarantinedRow,
  normalizeChainCirculating,
} from "./phase-helpers";
import {
  fetchCoinGeckoMarketData,
  fetchSupplementalTrackedTokens,
  type CoinGeckoMcapData,
} from "./supplemental-assets";
import type { CuratedSupplyReader } from "./fallback-intake";
import {
  reconcileTrackedSupplyGaps,
  type SupplyGapReconciliationResult,
} from "./supply-gap-reconciliation";
import { guardChainDropouts, hasChainDropoutBaseline, loadChainDropoutState, type SupplyChainGuardResult } from "./chain-dropout-guard";
import { addReviewedMissingLegs, missingLegStarted, settleMissingLegProvenance } from "./missing-legs";
import {
  clearPriceMetadata,
  validateAssetPricingSourceFreshness,
} from "./price-metadata";
import { loadFreshFxRates, type StablecoinsFxSelection } from "./fx-loader";
import { hydrateGeckoIdAliases, type CronResult } from "./payload-normalize";
import {
  loadPreviousStablecoinsById,
  loadReplayPriceCacheForTrustedContinuity,
  logTrackedCoverageRestore,
  mergeSupplementalLastKnownGood,
  pegMechanismFromBacking,
  restoreMissingTrackedAssets,
  withholdUnclockedCarriedSupply,
  type PreviousStablecoinsCacheState,
  type TrackedCoverageRestoreResult,
} from "./supply-restore";

interface StablecoinsIntakeMainResult extends StablecoinsFxSelection {
  kind: "main";
  assets: PeggedAsset[];
  rawAssetCount: number;
  droppedMalformedAssets: number;
  canonicalDeduplication: CanonicalDeduplicationResult;
  validationReferences: PriceValidationReferences | undefined;
  previousAssetsById: Map<string, PeggedAsset>;
  previousCacheState: PreviousStablecoinsCacheState;
  replayPriceCache: Map<string, PriceCacheEntry> | null;
  cgData: CoinGeckoMcapData;
  supplyGapReconciliation: SupplyGapReconciliationResult;
  supplyChainGuard: SupplyChainGuardResult;
  missingLegsNotStarted: string[];
  trackedCoverage: TrackedCoverageRestoreResult;
  exactParUsdListObservations: Map<string, number>;
}

interface StablecoinsIntakeFallbackResult {
  kind: "fallback";
  result: CronResult;
  errorMessage: string;
}

/** No guard baseline authority is readable: publishing could admit a rejected collapse (R2). */
interface StablecoinsIntakeWithheldResult {
  kind: "withheld";
  result: CronResult;
}

export type StablecoinsIntakeResult =
  | StablecoinsIntakeMainResult
  | StablecoinsIntakeFallbackResult
  | StablecoinsIntakeWithheldResult;

const DEFILLAMA_STABLECOINS_URL = `${DEFILLAMA_BASE}/stablecoins?includePrices=true`;
const DL_PARSE_MAX_ATTEMPTS = 3;
const DL_PARSE_RETRY_BASE_DELAY_MS = 500;
// Transport-level retries run on the first attempt only. The parse-retry loop
// below re-fetches on a corrupt body, so leaving `fetchTextWithRetry` at its
// 2-retry default on every pass allowed 3 x 3 = 9 sequential upstream requests
// in the worst case. That amplification, not ADR-4 (which bounds concurrent
// connections, not total requests), is why the total is capped at 3 + 1 + 1 = 5.
const DL_TRANSPORT_RETRIES_FIRST_ATTEMPT = 2;

/** Parsed-but-unvalidated DefiLlama body; `validateDefillamaEnvelope` proves its shape. */
type DefillamaStablecoinsPayload = unknown;

/** Maximum quarantined-row details carried in one structured log event. */
const MAX_LOGGED_QUARANTINE_ROWS = 25;

type DefillamaEnvelopeValidation =
  | { ok: true; rows: unknown[]; fxFallbackRates?: Record<string, number> }
  | { ok: false; reason: "payload-not-object" | "pegged-assets-not-array" };

/**
 * Global-schema check for the DefiLlama list body (DEC-03: the only whole-list failure at intake besides the
 * minimum-count floor). Non-finite FX fallback entries are dropped; a non-record FX map is ignored.
 */
function validateDefillamaEnvelope(payload: DefillamaStablecoinsPayload): DefillamaEnvelopeValidation {
  if (!isRecord(payload)) return { ok: false, reason: "payload-not-object" };
  if (!Array.isArray(payload.peggedAssets)) return { ok: false, reason: "pegged-assets-not-array" };
  const rawRates = payload.fxFallbackRates;
  const fxFallbackRates = isRecord(rawRates)
    ? Object.fromEntries(
        Object.entries(rawRates).filter((entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isFinite(entry[1])),
      )
    : undefined;
  return { ok: true, rows: payload.peggedAssets, ...(fxFallbackRates ? { fxFallbackRates } : {}) };
}

interface DefillamaFetchResult {
  /** `null` only when no body parsed; a parsed JSON `null` still arrives as `{ body: null }`. */
  payload: { body: DefillamaStablecoinsPayload } | null;
  attempts: number;
  lastError: "fetch-failed" | "parse-failed" | null;
  lastHttpStatus: number | null;
}

async function fetchDefillamaStablecoinsPayload(
  signal: AbortSignal | undefined,
): Promise<DefillamaFetchResult> {
  let lastError: DefillamaFetchResult["lastError"] = null;
  let lastHttpStatus: number | null = null;
  let attempts = 0;
  for (let attempt = 0; attempt < DL_PARSE_MAX_ATTEMPTS; attempt++) {
    throwIfAborted(signal);
    attempts = attempt + 1;
    const result = await fetchTextWithRetry(
      DEFILLAMA_STABLECOINS_URL,
      signal ? { signal } : undefined,
      attempt === 0 ? DL_TRANSPORT_RETRIES_FIRST_ATTEMPT : 0,
      { returnFinalResponse: true },
    );
    if (!result?.response.ok) {
      lastError = "fetch-failed";
      lastHttpStatus = result?.response.status ?? null;
      break;
    }
    try {
      const body: DefillamaStablecoinsPayload = JSON.parse(result.body);
      return {
        payload: { body },
        attempts,
        lastError: null,
        lastHttpStatus: result.response.status,
      };
    } catch (parseErr) {
      lastError = "parse-failed";
      lastHttpStatus = result.response.status;
      logWorkerEvent({
        scope: "lib",
        job: "sync-stablecoins",
        level: "warn",
        event: "defillama-response-parse-retry",
        message: "DL response body parse failed; retrying",
        metadata: { attempt: attempts, maxAttempts: DL_PARSE_MAX_ATTEMPTS },
        error: parseErr,
      });
      if (attempts < DL_PARSE_MAX_ATTEMPTS) {
        await sleepWithSignal(DL_PARSE_RETRY_BASE_DELAY_MS * attempts, signal);
      }
    }
  }
  return {
    payload: null,
    attempts,
    lastError,
    lastHttpStatus,
  };
}

/** Replace live aliases before admission. Downstream normalization mutates nested chain rows. */
export function mergeFrozenSnapshots(
  upstream: PeggedAsset[],
  snapshots: FrozenSnapshot[],
  syncStartSec: number,
): PeggedAsset[] {
  if (snapshots.length === 0) {
    return upstream;
  }
  const snapshotIds = new Set<string>();
  const additions: PeggedAsset[] = [];
  for (const snapshot of snapshots) {
    if (snapshotIds.has(snapshot.id)) continue;
    snapshotIds.add(snapshot.id);
    const row = structuredClone(snapshot.peggedAssetRow) as unknown as PeggedAsset;
    row.frozen = true;
    if (row.price != null) {
      if (row.priceObservedAt == null && row.priceUpdatedAt == null) {
        const capturedAtSec = Math.floor(Date.parse(snapshot.capturedAt) / 1_000);
        row.priceObservedAt = capturedAtSec;
        row.priceUpdatedAt = capturedAtSec;
        row.priceObservedAtMode = "unknown";
      }
      // Use the archived clock for expiry before live list admission drops clocks without upstream provenance.
      if (!validateAssetPricingSourceFreshness(row.id, {
        source: row.priceSource ?? "defillama",
        observedAt: row.priceObservedAt ?? row.priceUpdatedAt,
        observedAtMode: row.priceObservedAtMode,
        nowSec: syncStartSec,
      }).accepted) clearPriceMetadata(row);
    }
    additions.push(row);
  }
  const live = upstream.filter((asset) => {
    const id = String(asset.id);
    const mapped = REGISTRY_BY_LLAMA_ID.get(id);
    return !snapshotIds.has(id) && !(mapped && snapshotIds.has(mapped.id));
  });
  return [...live, ...additions];
}

export async function loadStablecoinsIntake(
  input: {
    db: D1Database;
    signal?: AbortSignal;
    syncStartSec: number;
    reportProgress?: CronProgressReporter;
    reportPartitionSummary?: (summary: OnchainPartitionSummary) => void;
    coingeckoApiKey?: string | null;
    chainRpcs?: Map<string, ChainRpcConfig>;
    dwellirNative?: DwellirNativeCapability;
    /** The same per-run reader `fallbackToCoingecko` uses, so the fallback never repeats a shared attempt. */
    readCuratedSupply?: CuratedSupplyReader;
    fallbackToCoingecko: (cgData: CoinGeckoMcapData) => Promise<CronResult>;
  },
): Promise<StablecoinsIntakeResult> {
  const { fxFallbackRates: freshFxFallbackRates, fxReferenceObservations, detectionFxState, validationReferences } = await loadFreshFxRates(input.db);
  const preFetchAbort = returnIfAborted(input.signal, "fetch-stablecoins-and-supplementals");
  if (preFetchAbort) return { kind: "withheld", result: preFetchAbort };
  await reportStablecoinsStage(input.reportProgress, "intake", "Loading DefiLlama stablecoin intake");
  const { previousAssetsById, cacheState: previousCacheState } = await loadPreviousStablecoinsById(input.db);
  const cgData = await fetchCoinGeckoMarketData(input.db, input.signal, input.coingeckoApiKey);

  const dlAllowed = await shouldAttemptFetch(input.db, CIRCUIT_SOURCE.DL_STABLECOINS);
  if (!dlAllowed) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "defillama-circuit-open",
      message: "DL stablecoins circuit open; using CG supply fallback",
    });
    return {
      kind: "fallback",
      result: await input.fallbackToCoingecko(cgData),
      errorMessage: "DefiLlama stablecoins circuit open and CoinGecko fallback was insufficient",
    };
  }

  const replayPriceCache = await loadReplayPriceCacheForTrustedContinuity(input.db, true).catch(() => null);
  const previousTrustedPrices = buildPreviousTrustedPriceLookup(previousAssetsById, input.syncStartSec, replayPriceCache ?? undefined);
  // The DL list read (one connection) overlaps the supplemental families, whose
  // pre-partition peak is three. The partition stage alone opens four (two
  // candidates x two legs), so it waits for the DL read to settle; this keeps
  // intake within the slot's four-connection declaration.
  const dlFetchPromise = fetchDefillamaStablecoinsPayload(input.signal);
  const dlFetchSettled = dlFetchPromise.then(() => undefined, () => undefined);
  const supplementalTokensPromise = fetchSupplementalTrackedTokens(
    cgData,
    input.signal,
    input.coingeckoApiKey,
    input.chainRpcs,
    freshFxFallbackRates,
    input.db,
    previousAssetsById,
    input.dwellirNative,
    input.reportPartitionSummary,
    input.syncStartSec,
    replayPriceCache,
    {
      validationReferences,
      previousTrustedPrices,
    },
    dlFetchSettled,
    ...(input.readCuratedSupply ? [input.readCuratedSupply] : []),
  );

  const [dlFetchResult, supplementalTokens] = await Promise.all([
    dlFetchPromise,
    supplementalTokensPromise,
  ]);
  const { goldTokens, silverTokens, fiatCgTokens } = supplementalTokens;

  if (!dlFetchResult.payload) {
    if (dlFetchResult.lastError === "parse-failed") {
      logWorkerEvent({
        scope: "lib",
        job: "sync-stablecoins",
        event: "defillama-response-parse-failed",
        message: "DL response body parse failed after retries",
        metadata: {
          attempts: dlFetchResult.attempts,
          lastHttpStatus: dlFetchResult.lastHttpStatus ?? "unknown",
        },
      });
    } else {
      logWorkerEvent({
        scope: "lib",
        job: "sync-stablecoins",
        event: "defillama-fetch-failed",
        message: "DefiLlama API error after retries",
        metadata: {
          attempts: dlFetchResult.attempts,
          lastHttpStatus: dlFetchResult.lastHttpStatus ?? "no response",
        },
      });
    }
    await recordOutcome(input.db, CIRCUIT_SOURCE.DL_STABLECOINS, false);
    return {
      kind: "fallback",
      result: await input.fallbackToCoingecko(cgData),
      errorMessage:
        dlFetchResult.lastError === "parse-failed"
          ? "DefiLlama response body parse failed"
          : "DefiLlama stablecoins API failed and CoinGecko fallback was insufficient",
    };
  }

  const envelope = validateDefillamaEnvelope(dlFetchResult.payload.body);
  if (!envelope.ok) {
    // A malformed envelope is a global schema failure: record the DL circuit outcome and take the
    // whole-list fallback instead of dereferencing an unknown shape (D01-5).
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      event: "defillama-envelope-invalid",
      message: "DefiLlama response envelope is structurally invalid; possible API contract change",
      metadata: { reason: envelope.reason },
    });
    await recordOutcome(input.db, CIRCUIT_SOURCE.DL_STABLECOINS, false);
    return {
      kind: "fallback",
      result: await input.fallbackToCoingecko(cgData),
      errorMessage: `DefiLlama payload envelope was invalid (${envelope.reason}) and fallback failed`,
    };
  }

  // Capture only the two consumed payload fields so the parsed payload wrapper
  // (and its raw unfiltered asset array) can be collected once the intake
  // pipeline replaces `assets` below, instead of staying pinned until return.
  const { rows: rawPeggedAssets, fxFallbackRates: dlFxFallbackRates } = envelope;
  const rawAssetCount = rawPeggedAssets.length;

  if (rawAssetCount < MIN_VALID_ASSET_COUNT) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      event: "unexpected-asset-count",
      message: "Unexpected asset count; skipping cache write",
      metadata: { assetCount: rawAssetCount, minimumAssetCount: MIN_VALID_ASSET_COUNT },
    });
    await recordOutcome(input.db, CIRCUIT_SOURCE.DL_STABLECOINS, false);
    return {
      kind: "fallback",
      result: await input.fallbackToCoingecko(cgData),
      errorMessage: `DefiLlama payload was structurally invalid (asset count=${rawAssetCount}) and fallback failed`,
    };
  }

  // Admit only object rows before the frozen merge (which reads `id`) and every later transform, so a null
  // or primitive provider row is quarantined per asset instead of crashing the whole run (DEC-03).
  const rowAdmission = admitPeggedAssetRows(rawPeggedAssets);
  // Only our own on-chain reads can attach a partition or a missing chain to a provider row.
  for (const row of rowAdmission.rows) {
    // Only the catalog can mark an asset frozen and exclude it from live validation.
    delete row.frozen;
    delete row.chainPartition;
    delete row.nativeChainPartition;
    delete row.supplyMissingLegs;
  }

  // A price the response repeats verbatim across many assets is DefiLlama's
  // fill for rows it cannot price, not an observation of any one of them. The
  // value set comes from this response (never a hardcoded constant) and is
  // marked on every row that carries it, so publication can require
  // independent corroboration.
  const fillDefaultPrices = detectDefiLlamaListFillDefaultPrices(rowAdmission.rows);

  // Run the transformation pipeline on a local variable. The steps below
  // reassign `assets` rather than mutating the raw array, and nothing
  // references the raw array (or the payload wrapper) past this point, so both
  // become collectible as soon as validation/dedupe produce replacement arrays.
  let assets = mergeFrozenSnapshots(rowAdmission.rows, FROZEN_SNAPSHOTS, input.syncStartSec);
  const injectedFrozenSnapshots = assets.filter((asset) => asset.frozen).length;
  if (injectedFrozenSnapshots > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "info",
      event: "frozen-snapshots-injected",
      message: "Injected frozen-snapshot rows",
      metadata: { injectedFrozenSnapshots },
    });
  }

  const structural = filterStructurallyValidAssets(assets);
  const { validAssets } = structural;
  const quarantinedRows: IntakeQuarantinedRow[] = [...rowAdmission.quarantined, ...structural.quarantined];
  const droppedMalformedAssets = quarantinedRows.length;
  const validLiveCount = validAssets.filter((asset) => !asset.frozen).length;
  if (validLiveCount < MIN_VALID_ASSET_COUNT) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      event: "insufficient-valid-assets",
      message: "Too few valid live assets; skipping cache write",
      metadata: { validAssetCount: validLiveCount, minimumAssetCount: MIN_VALID_ASSET_COUNT },
    });
    await recordOutcome(input.db, CIRCUIT_SOURCE.DL_STABLECOINS, false);
    return {
      kind: "fallback",
      result: await input.fallbackToCoingecko(cgData),
      errorMessage: `DefiLlama payload had too few live assets (valid=${validLiveCount}) and fallback failed`,
    };
  }
  if (quarantinedRows.length > 0 || structural.invalidHistoryIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "malformed-assets-dropped",
      message: "Quarantined malformed upstream rows; publishing valid peers",
      metadata: {
        droppedAssetCount: droppedMalformedAssets,
        quarantined: quarantinedRows.slice(0, MAX_LOGGED_QUARANTINE_ROWS),
        invalidHistoryIds: structural.invalidHistoryIds.slice(0, MAX_LOGGED_QUARANTINE_ROWS),
      },
    });
  }
  assets = validAssets;

  // Count only structurally admitted FX peers before replacing provider IDs.
  const fxFills = detectTrackedFxListFills(assets);
  if (fillDefaultPrices.size > 0 || fxFills.size > 0) {
    for (const asset of assets) {
      if (asset.frozen) continue;
      const price = asset.price;
      if (typeof price !== "number" || (!fillDefaultPrices.has(price) && !fxFills.has(asset))) continue;
      asset.priceListFillDefault = {
        value: price,
        upstreamSource: asset.priceSource ? asset.priceSource : null,
      };
    }
  }

  hydrateGeckoIdAliases(assets);
  normalizeChainCirculating(assets);

  for (const asset of assets) {
    const mapped = REGISTRY_BY_LLAMA_ID.get(String(asset.id));
    if (mapped) {
      asset.id = mapped.id;
      asset.pegMechanism = pegMechanismFromBacking(mapped.flags.backing, mapped.flags.pegCurrency);
    }
    if (WORKER_FROZEN_IDS.has(asset.id)) asset.frozen = true;
  }

  const canonicalDeduplication = dedupeCanonicalAssets(assets);
  if (canonicalDeduplication.duplicateRows > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "canonical-assets-deduped",
      message: "Deduped canonical duplicate rows",
      metadata: {
        duplicateRows: canonicalDeduplication.duplicateRows,
        affectedIds: canonicalDeduplication.affectedIds,
      },
    });
    assets = canonicalDeduplication.dedupedAssets;
  }
  const liveAssetCount = assets.filter((asset) => !asset.frozen).length;
  if (liveAssetCount < MIN_VALID_ASSET_COUNT) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      event: "insufficient-canonical-assets",
      message: "Too few live assets after canonical dedupe; skipping cache write",
      metadata: { assetCount: liveAssetCount, minimumAssetCount: MIN_VALID_ASSET_COUNT },
    });
    await recordOutcome(input.db, CIRCUIT_SOURCE.DL_STABLECOINS, false);
    return {
      kind: "fallback",
      result: await input.fallbackToCoingecko(cgData),
      errorMessage: `DefiLlama payload had ${liveAssetCount} unique canonical IDs for live assets and fallback failed`,
    };
  }

  const supplementalAssets = [...goldTokens, ...silverTokens, ...fiatCgTokens];
  // Reviewed non-commodity preferred-native stock (BUIDL and the #2169 non-USD checkpoints) is primary
  // even when DefiLlama lists the asset, including CoinGecko-detail coins with a live llamaId
  // (zarm-mento; usyc-hashnote if DefiLlama relists 237): a retained list row would otherwise
  // discard the clocked native packet as a duplicate. Skipped/failed reads follow restore/withhold.
  assets = assets.filter((asset) => {
    const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
    if (meta && prefersReviewedNativeFiatSupply(meta)) return false;
    return !isKinesisWrapperSupplyCutoverActive(asset.id, input.syncStartSec);
  });
  for (const asset of assets) {
    if (asset.frozen) continue;
    const clock = asset.supplyObservedAt;
    // Fetch and sync timestamps cannot establish when a list balance was observed.
    if (clock == null || !Number.isSafeInteger(clock) || clock <= 0 || clock > input.syncStartSec) {
      delete asset.supplyObservedAt;
    }
    delete asset.circulatingNative;
    delete asset.valuationPriceUsd;
    delete asset.valuationObservedAtSec;
  }
  const validationContexts = createValidationContextResolver();
  const listObservations = new Map(assets.filter((asset) => !asset.frozen).map((asset) => {
    const validatable = !asset.priceListFillDefault && isObservedPrice(asset) &&
      typeof asset.price === "number" && Number.isFinite(asset.price) && asset.price > 0;
    const decision = validatable
      ? validatePublishedAssetPrice({
        asset,
        validationContext: validationContexts.get(asset),
        validationReferences,
        previousTrustedPrice: previousTrustedPrices.get(asset.id),
      })
      : null;
    return [
      asset, {
        usd: getCirculatingRawOrNull(asset),
        price: decision?.accepted ? asset.price : null,
        priceObservedAt: asset.priceObservedAtMode === "upstream" ? asset.priceObservedAt : null,
        exactParOnlyRejected: asset.pegType === "peggedUSD" && decision != null && !decision.accepted &&
          decision.reason === "exact_par_list_price_requires_corroboration",
      },
    ];
  }));
  const supplementalResolution = mergeSupplementalLastKnownGood(
    supplementalAssets,
    previousAssetsById,
    new Set(assets.map((asset) => String(asset.id))),
    input.syncStartSec,
  );
  if (supplementalResolution.assets.length > 0) {
    assets = [...assets, ...supplementalResolution.assets];
  }
  if (supplementalResolution.restoredCount > 0 || supplementalResolution.skippedDuplicates > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "info",
      event: "supplemental-resolution",
      message: "Resolved supplemental assets",
      metadata: {
        restoredCount: supplementalResolution.restoredCount,
        skippedDuplicates: supplementalResolution.skippedDuplicates,
      },
    });
  }
  if (supplementalResolution.unclockedRestoreIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "supplemental-carry-forward-unclocked",
      message: "Supplemental supply carry refused: the prior observation names no clock; publishing unavailable supply",
      metadata: { unclockedRestoreIds: supplementalResolution.unclockedRestoreIds },
    });
  }
  if (supplementalResolution.expiredRestoreIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "supplemental-carry-forward-expired",
      message: "Supplemental supply carry-forward expired past the 7d ceiling; publishing without restored supply",
      metadata: { expiredRestoreIds: supplementalResolution.expiredRestoreIds },
    });
  }

  // Restore-or-degrade on tracked-id coverage: a DefiLlama list omission must
  // not silently drop a tracked coin from the published payload for a cycle.
  const trackedCoverage = restoreMissingTrackedAssets(
    assets,
    previousAssetsById,
    input.syncStartSec,
  );
  if (trackedCoverage.assets.length > 0) {
    assets = [...assets, ...trackedCoverage.assets];
  }
  logTrackedCoverageRestore(trackedCoverage);

  applyTrackedAssetOverrides(assets);

  const chainDropoutState = await loadChainDropoutState(input.db, input.signal);
  const hasGuardBaseline = (assetId: string, chainId: string) => hasChainDropoutBaseline(chainDropoutState.state, assetId, chainId);
  // The provider's history never held a reviewed missing chain, and the guard keeps no baseline for a small chain. Once
  // such a chain counts, an empty list row therefore carries the whole last publication or publishes no supply.
  const emptied = assets.filter((asset) => getCirculatingRawOrNull(asset) === 0 && reviewedMissingLegs(asset.id).some(({ chain }) =>
    missingLegStarted(chain, hasGuardBaseline(asset.id, chain), previousAssetsById.get(asset.id))));
  if (emptied.length > 0) {
    const carried = mergeSupplementalLastKnownGood(emptied.map((asset) => ({
      ...asset, circulating: {}, chainCirculating: {}, chains: [], supplyUnavailableReason: "supply-chain-dropout" as const,
    })), previousAssetsById, new Set(), input.syncStartSec);
    assets = [...assets.filter((asset) => !emptied.includes(asset)), ...carried.assets];
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "supply-missing-leg-empty-list-row",
      message: "Empty list row for a coin with a reviewed missing chain; carrying the last publication or withholding supply",
      metadata: { assetIds: emptied.map((asset) => asset.id), restoredCount: carried.restoredCount },
    });
  }
  const supplyGapReconciliation = await reconcileTrackedSupplyGaps(
    assets,
    input.signal,
    input.coingeckoApiKey,
    input.chainRpcs,
    freshFxFallbackRates,
    previousAssetsById,
    input.dwellirNative,
    input.syncStartSec,
  );
  if (supplyGapReconciliation.gapFillRejections.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "coingecko-gap-fill-rejected",
      message: "CoinGecko supply gap-fill failed DEC-01 limits; canonical DefiLlama supply kept",
      metadata: { rejections: supplyGapReconciliation.gapFillRejections },
    });
  }
  if (supplyGapReconciliation.totalReconciled > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "supply-gaps-reconciled",
      message: "Reconciled tracked supply gaps from gap repair",
      metadata: {
        totalReconciled: supplyGapReconciliation.totalReconciled,
        reconciledIds: supplyGapReconciliation.reconciledIds,
      },
    });
  }

  // Recovery from the last accepted publication is the only fallback for an unreadable guard state.
  // If that publication is unreadable too, a quarantined collapse whose prevDay has aged to zero is
  // indistinguishable from a first run, so this generation is withheld rather than bootstrapped.
  if (chainDropoutState.stateReadFailed && (previousCacheState.state === "error" || previousCacheState.state === "malformed")) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "error",
      event: "supply-chain-guard-baselines-unavailable",
      message: "Chain dropout state and previous publication are both unreadable; withholding publication",
      metadata: { previousCacheState: previousCacheState.state },
    });
    return {
      kind: "withheld",
      result: createCronResult({
        status: "degraded",
        itemCount: 0,
        metadata: { reason: "supply-chain-guard-baselines-unavailable", previousCacheState: previousCacheState.state },
      }),
    };
  }
  const { unreconciled: unreconciledAssets, notStarted: missingLegsNotStarted } = await addReviewedMissingLegs({
    assets,
    listObservations,
    previousAssetsById,
    hasGuardBaseline,
    now: input.syncStartSec,
    chainRpcs: input.chainRpcs,
    signal: input.signal,
  });
  const supplyChainGuard = await guardChainDropouts({
    assets,
    unreconciledAssets,
    now: input.syncStartSec,
    ...chainDropoutState,
    fxFallbackRates: freshFxFallbackRates,
    previousAssetsById,
    skipAssetIds: new Set(supplyGapReconciliation.reconciledIds),
    chainRpcs: input.chainRpcs,
    signal: input.signal,
  });

  settleMissingLegProvenance(assets, listObservations);

  // B2 final admission: a carried supply value is published only with the clock
  // of the read that produced it. Anything else is withheld, never re-dated.
  const unclockedCarriedIds = withholdUnclockedCarriedSupply(assets);
  if (unclockedCarriedIds.length > 0) {
    logWorkerEvent({
      scope: "lib",
      job: "sync-stablecoins",
      level: "warn",
      event: "supply-carry-forward-unclocked-withheld",
      message: "Withheld carried supply that names no observation clock; publishing unavailable supply",
      metadata: { withheldIds: unclockedCarriedIds },
    });
  }

  const exactParUsdListObservations = new Map<string, number>();
  for (const asset of assets) {
    const observation = listObservations.get(asset);
    // An immaterial chain gap leaves the provider amount complete (v6.78), so its token quantity stands too (v6.90).
    const guard = asset.supplyChainGuard;
    if (!observation || observation.usd == null || asset.supplyRestored || asset.supplyGapFill ||
      (guard && (guard.status !== "chains-unavailable" || guard.partialCoverage)) ||
      observation.usd !== getCirculatingRawOrNull(asset)) continue;
    if (isKinesisWrapperSupplyId(asset.id)) continue;
    const price = observation.price;
    const native = price != null && Number.isFinite(price) && price > 0 ? observation.usd / price : null;
    if (native == null || !Number.isFinite(native)) {
      asset.circulatingNative = null;
      asset.valuationPriceUsd = null;
      asset.valuationObservedAtSec = null;
      if (
        observation.exactParOnlyRejected &&
        asset.pegType === "peggedUSD" &&
        (asset.supplySource == null || asset.supplySource === "defillama")
      ) {
        exactParUsdListObservations.set(asset.id, observation.usd);
      }
      continue;
    }
    const priceClock = observation.priceObservedAt;
    asset.circulatingNative = native;
    asset.valuationPriceUsd = price;
    asset.valuationObservedAtSec = priceClock != null && Number.isSafeInteger(priceClock) &&
      priceClock > 0 && priceClock <= input.syncStartSec ? priceClock : null;
  }

  await reportStablecoinsStage(input.reportProgress, "intake", "Loaded DefiLlama stablecoin intake", {
    itemsDone: assets.length,
    itemsTotal: rawAssetCount,
    metadata: {
      rawAssetCount,
      droppedMalformedAssets,
      canonicalDuplicateRows: canonicalDeduplication.duplicateRows,
    },
  });

  return {
    kind: "main",
    assets,
    rawAssetCount,
    droppedMalformedAssets,
    canonicalDeduplication,
    fxFallbackRates: freshFxFallbackRates ?? dlFxFallbackRates,
    fxReferenceObservations, detectionFxState,
    validationReferences,
    previousAssetsById,
    previousCacheState,
    replayPriceCache,
    cgData,
    supplyGapReconciliation,
    supplyChainGuard,
    missingLegsNotStarted,
    trackedCoverage,
    exactParUsdListObservations,
  };
}
