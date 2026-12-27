import { getClockedTradedNativeQuote, independenceKey, isIndependentDexObservation, isIndependentVenue, knownPoolVenue } from "./depeg-detection/reference-policy";
import { selectIndependentChallengerPools } from "../lib/dex-liquidity-price-lineage";
import { normalizePegType } from "@shared/lib/peg-rates";
import { DEPEG_DEX_PROTOCOL_CORROBORATION_MIN, DEPEG_SUSTAINED_SINGLE_SOURCE_AT_PAR_POOL_MIN_TVL_USD, DEX_FRESHNESS_SEC, DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD, DEX_PROTOCOL_SOURCE_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { matchesCuratedBinanceAsset } from "@shared/lib/pricing-provider-config";
import { CIRCUIT_SOURCE, USER_AGENT } from "../lib/constants";
import { divergingProtocolGroupsOutvote, POOL_CHALLENGE_HIGH_TVL_USD, POOL_CHALLENGE_MIN_TVL } from "../lib/price-depeg-voting-policy";
import { cgHeaders, cgSimplePricePath, cgUrl } from "../lib/coingecko";
import { recordOutcomeSafe } from "../lib/circuit-breaker";
import {
  collectDexProtocolCorroborations,
  dexPoolIndependentGroupKey,
  dexProtocolGroupKey,
  isNativeOriginPending,
  readDexPriceLineage,
  type DexPriceLineage,
  type DexVetoQuote,
} from "../lib/depeg-helpers";
import {
  chooseIndependentOffchainDepegConfirmer,
  getDexAggregateRejectionReason,
  isFreshDexPoolObservation,
  isTrustedDexPriceRow,
  type OffchainDepegConfirmerKey,
} from "../lib/depeg-trust-policy";
import {
  classifyDirectionalSignal,
  deriveDepegSignal,
  signalCrossesThreshold,
  type DepegSignal,
} from "@shared/lib/depeg-signals";
import type { PendingDepegState } from "../lib/depeg-pending";
import {
  classifyNativeQuoteImplausibility,
  type NativeQuoteImplausibility,
} from "../lib/native-quote-plausibility";
import { fetchJsonWithRetry } from "../lib/fetch-retry";
import { logWorkerEvent } from "../lib/structured-log";
import { CoinGeckoSimplePriceEntrySchema, CoinGeckoSimplePriceSchema } from "../lib/upstream-schemas";
import {
  addSource,
  addSources,
  buildDexConfirmationKeys,
  buildPoolConfirmationKey,
  buildPoolGroupKey,
  classifyConfirmationTimestamp,
  isOpposingConfirmationStatus,
  isNativeQuoteForPending,
  type CollectedConfirmationEvidence,
  type ConfirmationEvidenceInput,
  type ConfirmationTimestampStatus,
  type PoolConfirmation,
} from "./pending-depeg-confirmation";

type DirectionalSignalStatus = ReturnType<typeof classifyDirectionalSignal>;


type OffchainUnavailableReason =
  | "pre-onset"
  | "non-ok"
  | "empty-response"
  | "upstream-error"
  | "reference-observation-unadmitted"
  | `${ConfirmationTimestampStatus}-timestamp`;

type OffchainConfirmerResult =
  | { kind: "no-confirmer" }
  | { kind: "circuit-open"; sourceKey: OffchainDepegConfirmerKey }
  | {
      kind: "classified";
      sourceKey: OffchainDepegConfirmerKey;
      status: DirectionalSignalStatus;
      signal: DepegSignal | null;
      price: number;
    }
  | { kind: "unavailable"; sourceKey: OffchainDepegConfirmerKey; reason: OffchainUnavailableReason };

async function evaluateOffchainConfirmer(args: {
  voteFloorAt: number;
  inRunPrimary?: ConfirmationEvidenceInput["inRunPrimary"];
  db: D1Database;
  symbol: string;
  geckoId: string;
  pegReference: number;
  threshold: number;
  recoveryThreshold: number | undefined;
  allowsUsdObservation: ConfirmationEvidenceInput["allowsUsdObservation"];
  direction: PendingDepegState["direction"];
  agreeSources: string[] | undefined;
  priceSource: string | null | undefined;
  coingeckoAllowed: boolean;
  coingeckoApiKey: string | null | undefined;
  signal: AbortSignal | undefined;
  now: number;
}): Promise<OffchainConfirmerResult> {
  const {
    db,
    symbol,
    geckoId,
    pegReference,
    threshold,
    recoveryThreshold,
    allowsUsdObservation,
    direction,
    agreeSources,
    priceSource,
    coingeckoAllowed,
    coingeckoApiKey,
    signal,
    now,
  } = args;
  const confirmerKey = chooseIndependentOffchainDepegConfirmer({ agreeSources, priceSource });
  if (confirmerKey == null) {
    logWorkerEvent({
      scope: "lib",
      job: "confirm-pending-depegs",
      level: "info",
      event: "offchain-confirmer-unneeded",
      message: "Off-chain confirmation skipped because the primary agreement already includes the CoinGecko family",
      metadata: { symbol },
    });
    return { kind: "no-confirmer" };
  }

  const offchainLabel = "CoinGecko";
  const circuitKey = CIRCUIT_SOURCE.COINGECKO_CONFIRM;
  const primary = args.inRunPrimary;
  const reused = primary?.allPrices?.coingecko;
  if (reused != null) {
    const clock = primary?.observedAtBySource?.coingecko;
    if (!clock || primary?.observedAtModeBySource?.coingecko !== "upstream" ||
        classifyConfirmationTimestamp(clock, now) !== "fresh" ||
        (allowsUsdObservation && !allowsUsdObservation(reused, clock))) {
      return { kind: "unavailable", sourceKey: confirmerKey, reason: "reference-observation-unadmitted" };
    }
    if (clock < args.voteFloorAt) return { kind: "unavailable", sourceKey: confirmerKey, reason: "pre-onset" };
    const signal = deriveDepegSignal(reused, pegReference);
    return { kind: "classified", sourceKey: confirmerKey, price: reused, signal,
      status: classifyDirectionalSignal(signal, threshold, direction, recoveryThreshold) };
  }
  if (!coingeckoAllowed) {
    logWorkerEvent({
      scope: "lib",
      job: "confirm-pending-depegs",
      level: "info",
      event: "offchain-confirmer-circuit-open",
      message: "Off-chain confirmation skipped because the circuit is open",
      provider: offchainLabel,
      metadata: { symbol },
    });
    return { kind: "circuit-open", sourceKey: confirmerKey };
  }

  try {
    const offchainResult = await fetchJsonWithRetry<unknown>(
      cgUrl(cgSimplePricePath(`ids=${geckoId}&vs_currencies=usd&include_last_updated_at=true`), coingeckoApiKey ?? null),
      {
        headers: cgHeaders({ Accept: "application/json", "User-Agent": USER_AGENT }, coingeckoApiKey ?? null),
        signal,
      },
      1,
    );
    if (!offchainResult?.response.ok) {
      await recordOutcomeSafe(db, circuitKey, false);
      return { kind: "unavailable", sourceKey: confirmerKey, reason: "non-ok" };
    }

    const parsed = CoinGeckoSimplePriceSchema.safeParse(offchainResult.body);
    // The envelope is per-key: a malformed sibling quote must not hide this
    // asset's entry, and a malformed own entry stays unavailable.
    const entry = parsed.success
      ? CoinGeckoSimplePriceEntrySchema.safeParse(parsed.data[geckoId])
      : null;
    const offchainPrice = entry?.success ? entry.data.usd : undefined;
    const observedAt = entry?.success ? entry.data.last_updated_at : undefined;

    const timestampStatus = classifyConfirmationTimestamp(observedAt, now);
    if (offchainPrice && offchainPrice > 0 && timestampStatus === "fresh") {
      if (observedAt != null && observedAt < args.voteFloorAt) {
        return { kind: "unavailable", sourceKey: confirmerKey, reason: "pre-onset" };
      }
      if (allowsUsdObservation && !allowsUsdObservation(offchainPrice, observedAt)) {
        return { kind: "unavailable", sourceKey: confirmerKey, reason: "reference-observation-unadmitted" };
      }
      const offchainSignal = deriveDepegSignal(offchainPrice, pegReference);
      const status = classifyDirectionalSignal(offchainSignal, threshold, direction, recoveryThreshold);
      logWorkerEvent({
        scope: "lib",
        job: "confirm-pending-depegs",
        level: "info",
        event: "offchain-confirmer-checked",
        message: "Off-chain confirmation checked",
        provider: offchainLabel,
        status,
        metadata: {
          symbol,
          price: offchainPrice,
          deviationBps: offchainSignal?.absBps ?? "n/a",
          thresholdBps: threshold,
        },
      });
      await recordOutcomeSafe(db, circuitKey, true);
      return { kind: "classified", sourceKey: confirmerKey, status, signal: offchainSignal, price: offchainPrice };
    }
    if (offchainPrice && offchainPrice > 0) {
      logWorkerEvent({
        scope: "lib",
        job: "confirm-pending-depegs",
        level: "info",
        event: "offchain-confirmer-stale",
        message: "Off-chain confirmation skipped because the timestamp was not fresh",
        provider: offchainLabel,
        status: timestampStatus,
        metadata: { symbol, observedAt: observedAt ?? "missing" },
      });
      await recordOutcomeSafe(db, circuitKey, true);
      return {
        kind: "unavailable",
        sourceKey: confirmerKey,
        reason: `${timestampStatus}-timestamp` as OffchainUnavailableReason,
      };
    }
    await recordOutcomeSafe(db, circuitKey, true);
    return { kind: "unavailable", sourceKey: confirmerKey, reason: "empty-response" };
  } catch (err) {
    if (signal?.aborted) throw err instanceof Error ? err : new Error(String(err));
    await recordOutcomeSafe(db, circuitKey, false);
    logWorkerEvent({
      scope: "lib",
      job: "confirm-pending-depegs",
      level: "warn",
      event: "offchain-confirmer-fetch-failed",
      message: "Off-chain confirmation fetch failed",
      provider: offchainLabel,
      metadata: { symbol },
      error: err,
    });
    return { kind: "unavailable", sourceKey: confirmerKey, reason: "upstream-error" };
  }
}

export async function collectConfirmationEvidence(
  args: ConfirmationEvidenceInput,
): Promise<CollectedConfirmationEvidence> {
  const {
    db,
    row,
    pendingState,
    voteFloorAt,
    asset,
    meta,
    pegReference,
    threshold,
    recoveryThreshold,
    allowsUsdObservation,
    hasPendingOnsetSourceKeys,
    pendingSourceKeys,
    nativeSignal,
    nativePegQuote: suppliedNativePegQuote,
    nativeQuoteImplausibility: plannedNativeQuoteImplausibility,
    nativeSourceKey,
    dexPriceRows,
    dexPriceSources,
    poolChallengers,
    cexAllowed,
    cexPrices,
    coingeckoAllowed,
    coingeckoApiKey,
    signal,
    now,
  } = args;
  const evidence: CollectedConfirmationEvidence = {
    confirmingSources: [...args.evidence.confirmingSources],
    opposingSources: [...args.evidence.opposingSources],
    unavailableSources: [...args.evidence.unavailableSources],
    circuitOpenSources: [...args.evidence.circuitOpenSources],
    hardOpposingSources: [...args.evidence.hardOpposingSources],
    offchainStatus: args.evidence.offchainStatus,
    offchainSourceKey: args.evidence.offchainSourceKey,
    offchainPeakCandidate: args.evidence.offchainPeakCandidate,
    dexStatus: args.evidence.dexStatus,
    dexConfirmationVeto: args.evidence.dexConfirmationVeto,
    dexRowUnreadableAtFloor: args.evidence.dexRowUnreadableAtFloor,
    sustainedSingleSourceAtParPoolVeto: args.evidence.sustainedSingleSourceAtParPoolVeto,
    sustainedSingleSourceDexUnreadable: args.evidence.sustainedSingleSourceDexUnreadable,
    dexPeakCandidates: [...args.evidence.dexPeakCandidates],
    dexConfirmationKeys: [...args.evidence.dexConfirmationKeys],
    cexStatus: args.evidence.cexStatus,
    cexPeakCandidate: args.evidence.cexPeakCandidate,
    poolStatus: args.evidence.poolStatus,
    poolConfirmations: [...args.evidence.poolConfirmations],
  };

  const geckoId = meta?.geckoId;
  const isNativeOrigin = isNativeOriginPending(pendingState.reason);
  if (!isNativeOrigin) collectPoolVeto(args, evidence);
  if (args.executionSlotOnly) return evidence;
  const overlapsPendingVenue = (venue: string | undefined) =>
    pendingSourceKeys?.has(independenceKey(venue, row.stablecoin_id)) ?? false;
  const isIndependentConfirmer = (venue: string | undefined) =>
    isIndependentVenue(asset, venue) && !overlapsPendingVenue(venue);
  const isIndependentDexConfirmer = (sample: DexPriceLineage & { protocol?: string; sourceFamily?: string }) => {
    if (!isIndependentDexObservation(asset, sample)) return false;
    if (!pendingSourceKeys) return true;
    const lineage = readDexPriceLineage(sample);
    return !overlapsPendingVenue(sample.protocol) && !overlapsPendingVenue(sample.sourceFamily) &&
      !(lineage.upstreamKeys ?? lineage.pricePoolKeys)?.some((key) =>
        key.startsWith("venue:") ? overlapsPendingVenue(key.slice(6)) : pendingSourceKeys.has(key));
  };
  const tradedNative = isNativeQuoteForPending(row, suppliedNativePegQuote)
    ? getClockedTradedNativeQuote(suppliedNativePegQuote, now, voteFloorAt) : undefined;
  const nativePegQuote = tradedNative && isIndependentVenue(asset, tradedNative.derivation?.lineage.venue) &&
    (isNativeOrigin || !overlapsPendingVenue(tradedNative.derivation?.lineage.venue))
    ? tradedNative : undefined;
  const nativeQuoteImplausibility: NativeQuoteImplausibility | null =
    plannedNativeQuoteImplausibility ??
    (!isNativeOrigin && nativePegQuote
      ? classifyNativeQuoteImplausibility({
          price: nativePegQuote.price,
          stablecoinId: row.stablecoin_id,
          pegCurrency: nativePegQuote.pegCurrency,
          pegType: row.peg_type,
        })
      : null);
  if (nativeQuoteImplausibility != null) {
    // A withheld sample is unavailable evidence, not a confirmer, opposer or
    // recovery; the plan already recorded its machine-readable reason.
    addSource(evidence.unavailableSources, `${nativeSourceKey}:${nativeQuoteImplausibility.reason}`);
  } else if (nativeSignal != null && nativePegQuote != null && !isNativeOrigin) {
    evidence.offchainStatus = classifyDirectionalSignal(nativeSignal, threshold, pendingState.direction, recoveryThreshold);
    evidence.offchainSourceKey = nativeSourceKey;
    if (evidence.offchainStatus === "confirm") {
      const pegType = normalizePegType(row.peg_type);
      evidence.offchainPeakCandidate = { bps: nativeSignal.rawBps, price: nativePegQuote.price,
        quoteDomain: pegType === "peggedUSD" ? "usd" : `native:${pegType}`, pegReference: 1,
        receipt: { basis: "native-peg", observedAt: nativePegQuote.updatedAt, price: nativePegQuote.price,
          pegReference: 1, bps: nativeSignal.rawBps, venue: nativePegQuote.derivation?.lineage.venue } };

      addSource(evidence.confirmingSources, nativeSourceKey);
    } else if (isOpposingConfirmationStatus(evidence.offchainStatus)) {
      addSource(evidence.opposingSources, nativeSourceKey);
      addSource(evidence.hardOpposingSources, nativeSourceKey);
    }
    logWorkerEvent({
      scope: "lib",
      job: "confirm-pending-depegs",
      level: "info",
      event: "native-peg-confirmation-checked",
      message: "Native peg confirmation checked",
      status: evidence.offchainStatus,
      metadata: {
        symbol: row.symbol,
        pegCurrency: nativePegQuote?.pegCurrency ?? meta?.flags.pegCurrency ?? "native",
        price: nativePegQuote?.price ?? "n/a",
        deviationBps: nativeSignal.absBps,
        thresholdBps: threshold,
      },
    });
  } else if (geckoId && !isNativeOrigin && isIndependentConfirmer("coingecko")) {
    const result = await evaluateOffchainConfirmer({
      voteFloorAt,
      inRunPrimary: args.inRunPrimary,
      db,
      symbol: row.symbol,
      geckoId,
      pegReference,
      threshold,
      recoveryThreshold,
      allowsUsdObservation,
      direction: pendingState.direction,
      agreeSources: asset?.agreeSources,
      priceSource: asset?.priceSource,
      coingeckoAllowed,
      coingeckoApiKey,
      signal,
      now,
    });
    switch (result.kind) {
      case "no-confirmer":
        break;
      case "circuit-open":
        addSource(evidence.circuitOpenSources, result.sourceKey);
        break;
      case "unavailable":
        addSource(evidence.unavailableSources, `${result.sourceKey}:${result.reason}`);
        break;
      case "classified":
        // Soft CG cannot overturn a replacement backed by independent protocols.
        if (asset?.priceSource === "pool-tvl-weighted" && isOpposingConfirmationStatus(result.status) &&
            new Set(poolChallengers.get(row.stablecoin_id)?.filter((pool) =>
              pool.observedAt != null && pool.observedAt >= voteFloorAt &&
              isFreshDexPoolObservation(pool.observedAt, now) &&
              classifyDirectionalSignal(deriveDepegSignal(pool.price, pegReference), threshold,
                pendingState.direction, recoveryThreshold) === "confirm").map(dexPoolIndependentGroupKey)).size >= 2) break;
        evidence.offchainStatus = result.status;
        evidence.offchainSourceKey = result.sourceKey;
        if (result.status === "confirm") {
          evidence.offchainPeakCandidate = { bps: result.signal?.rawBps, price: result.price, quoteDomain: "usd", pegReference };
          addSource(evidence.confirmingSources, result.sourceKey);
        } else if (isOpposingConfirmationStatus(result.status)) {
          addSource(evidence.opposingSources, result.sourceKey);
        }
        break;
    }
  }

  const snapshot = dexPriceRows.get(row.stablecoin_id);
  const preOnset = snapshot?.aggregateObservedAt != null && snapshot.aggregateObservedAt < voteFloorAt;
  if (preOnset) addSource(evidence.unavailableSources, "dex:pre-onset");
  const dexRow = snapshot;
  if (!isNativeOrigin && dexRow != null && dexRow.source_total_tvl >= DEX_PRICE_CHECK_DEPEG_MIN_TVL_USD &&
      (!isTrustedDexPriceRow(dexRow, now, "depeg") || getDexAggregateRejectionReason(dexRow, now, "depeg") != null)) {
    evidence.dexRowUnreadableAtFloor = true;
  }
  if (isNativeOrigin) {
    addSource(evidence.unavailableSources, "dex:usd-native-origin");
  } else if (dexRow != null && isTrustedDexPriceRow(dexRow, now, "depeg")) {
    const aggregateRejectionReason = getDexAggregateRejectionReason(dexRow, now, "depeg") ??
      (!isIndependentDexConfirmer(dexRow) ? "independence-unverified" : null) ??
      (allowsUsdObservation && !allowsUsdObservation(dexRow.dex_price_usd, dexRow.aggregateObservedAt, DEX_FRESHNESS_SEC)
        ? "reference-observation-unadmitted" : null);
    const affirmative = !preOnset && aggregateRejectionReason == null;
    if (aggregateRejectionReason) addSource(evidence.unavailableSources, `dex:${aggregateRejectionReason}`);
    const dexSignal = deriveDepegSignal(dexRow.dex_price_usd, pegReference);
    const aggregateDexStatus = classifyDirectionalSignal(dexSignal, threshold, pendingState.direction, recoveryThreshold);
    const protocolSources = dexPriceSources.get(row.stablecoin_id)?.filter((source) =>
      // loadDexPrices copies the admitted per-protocol observation into updatedAt.
      (source.observedAt ?? source.updatedAt) >= voteFloorAt && isIndependentDexConfirmer(source) &&
      (!allowsUsdObservation || (isFreshDexPoolObservation(source.observedAt, now) &&
        allowsUsdObservation(source.price, source.observedAt, DEX_PROTOCOL_SOURCE_FRESHNESS_SEC))));
    const confirmGroups = collectDexProtocolCorroborations(
      protocolSources,
      pegReference,
      threshold,
      pendingState.direction,
      "confirm",
    );
    const recoverGroups = collectDexProtocolCorroborations(
      protocolSources,
      pegReference,
      recoveryThreshold ?? threshold,
      pendingState.direction,
      "recover",
    );
    const contradictGroups = collectDexProtocolCorroborations(
      protocolSources,
      pegReference,
      threshold,
      pendingState.direction,
      "contradict",
    );
    if (!affirmative && confirmGroups.length >= DEPEG_DEX_PROTOCOL_CORROBORATION_MIN) {
      evidence.dexConfirmationVeto = true;
    } else if (affirmative && aggregateDexStatus === "confirm" && confirmGroups.length >= DEPEG_DEX_PROTOCOL_CORROBORATION_MIN) {
      evidence.dexStatus = "confirm";
      evidence.dexConfirmationKeys = buildDexConfirmationKeys(confirmGroups.map((group) => group.key));
      addSources(evidence.confirmingSources, evidence.dexConfirmationKeys);
      evidence.dexPeakCandidates = [
        { bps: dexSignal?.rawBps, price: dexRow.dex_price_usd, quoteDomain: "usd", pegReference },
        ...confirmGroups.map((group) => ({ bps: group.signal.rawBps, price: group.source.price, quoteDomain: "usd" as const, pegReference })),
      ];
    } else if (affirmative && aggregateDexStatus === "recover" && recoverGroups.length >= DEPEG_DEX_PROTOCOL_CORROBORATION_MIN) {
      evidence.dexStatus = "recover";
      const keys = buildDexConfirmationKeys(recoverGroups.map((group) => group.key));
      addSources(evidence.opposingSources, keys);
      addSources(evidence.hardOpposingSources, recoverGroups.map((group) => `dex-family:${group.key}`));
    } else if (affirmative && aggregateDexStatus === "contradict" && contradictGroups.length >= DEPEG_DEX_PROTOCOL_CORROBORATION_MIN) {
      evidence.dexStatus = "contradict";
      const keys = buildDexConfirmationKeys(contradictGroups.map((group) => group.key));
      addSources(evidence.opposingSources, keys);
      addSources(evidence.hardOpposingSources, contradictGroups.map((group) => `dex-family:${group.key}`));
    }
    logWorkerEvent({
      scope: "lib",
      job: "confirm-pending-depegs",
      level: "info",
      event: "dex-confirmation-checked",
      message: "DEX confirmation checked",
      status: evidence.dexStatus,
      metadata: {
        symbol: row.symbol,
        price: dexRow.dex_price_usd,
        deviationBps: dexSignal?.absBps ?? "n/a",
        thresholdBps: threshold,
        aggregateStatus: aggregateDexStatus,
        aggregateRejectionReason,
        vetoOnly: evidence.dexConfirmationVeto === true,
        confirmGroupCount: confirmGroups.length,
        recoverGroupCount: recoverGroups.length,
        contradictGroupCount: contradictGroups.length,
      },
    });
  } else if (dexRow != null) {
    addSource(evidence.unavailableSources, "dex:aggregate-untrusted");
  } else {
    addSource(evidence.unavailableSources, "dex:aggregate");
  }

  const cexSymbol = row.symbol.toUpperCase();
  const configured = matchesCuratedBinanceAsset(cexSymbol, row.stablecoin_id);
  if (isNativeOrigin) {
    addSource(evidence.unavailableSources, "cex:usd-native-origin");
  } else if (!cexAllowed) {
    if (configured) addSource(evidence.circuitOpenSources, "cex:binance");
  } else if (cexPrices == null) {
    // A failed or suppressed batch only leaves this row's CEX family unread
    // when the batch would have covered the row's configured Binance pair.
    if (configured) addSource(evidence.unavailableSources, "cex:binance");
  } else {
    const cexPrice = configured ? cexPrices.get(cexSymbol) : undefined;
    // Fresh Binance batches use this run's local fetch clock. A reused price must carry its own clock.
    const cexAt = args.inRunPrimary?.allPrices?.binance != null ? args.inRunPrimary.observedAtBySource?.binance : now;
    if (cexAt != null && Number.isSafeInteger(cexAt) && cexAt >= voteFloorAt && cexAt <= now && cexPrice && cexPrice > 0 && !allowsUsdObservation && isIndependentConfirmer("binance")) {
      const cexSignal = deriveDepegSignal(cexPrice, pegReference);
      evidence.cexStatus = classifyDirectionalSignal(cexSignal, threshold, pendingState.direction, recoveryThreshold);
      if (evidence.cexStatus === "confirm" && !hasPendingOnsetSourceKeys) {
        evidence.cexStatus = "insufficient";
        addSource(evidence.unavailableSources, "cex:binance:onset-source-unverified");
      }
      if (evidence.cexStatus === "confirm") {
        evidence.cexPeakCandidate = { bps: cexSignal?.rawBps, price: cexPrice, quoteDomain: "usd", pegReference };
        addSource(evidence.confirmingSources, "cex:binance");
      } else if (isOpposingConfirmationStatus(evidence.cexStatus)) {
        addSource(evidence.opposingSources, "cex:binance");
        addSource(evidence.hardOpposingSources, "cex:binance");
      }
      logWorkerEvent({
        scope: "lib",
        job: "confirm-pending-depegs",
        level: "info",
        event: "cex-confirmation-checked",
        message: "CEX confirmation checked",
        provider: "binance",
        status: evidence.cexStatus,
        metadata: {
          symbol: row.symbol,
          price: cexPrice,
          deviationBps: cexSignal?.absBps ?? "n/a",
          thresholdBps: threshold,
        },
      });
    } else if (configured) {
      // The configured Binance pair was missing from a partial batch: the CEX
      // family was unreadable for this row, not observed at zero.
      addSource(evidence.unavailableSources, "cex:binance");
    }
  }

  const poolConfirmGroups = new Map<string, PoolConfirmation>();
  const poolContradictGroups = new Set<string>();
  const poolRecoverGroups = new Set<string>();
  const poolContradictFamilies = new Set<string>();
  const poolRecoverFamilies = new Set<string>();
  let poolHighTvlConfirm: PoolConfirmation | null = null;
  const allPools = poolChallengers.get(row.stablecoin_id);
  const pools = allPools?.filter((pool) => pool.tvlUsd >= POOL_CHALLENGE_MIN_TVL);
  if (isNativeOrigin) {
    addSource(evidence.unavailableSources, "pool:usd-native-origin");
  } else if (pools?.length) {
    const eligiblePools = pools.filter((pool) => {
      if (!knownPoolVenue(pool) || !isIndependentDexConfirmer(pool)) {
        addSource(evidence.unavailableSources, "pool:independence-unverified");
        return false;
      }
      if (pool.observedAt != null && pool.observedAt < voteFloorAt) {
        addSource(evidence.unavailableSources, "pool:pre-onset");
        return false;
      }
      if (!isFreshDexPoolObservation(pool.observedAt, now)) {
        addSource(evidence.unavailableSources, "pool:observation-clock-unusable");
        return false;
      }
      if (allowsUsdObservation && !allowsUsdObservation(pool.price, pool.observedAt, DEX_PROTOCOL_SOURCE_FRESHNESS_SEC)) {
        addSource(evidence.unavailableSources, "pool:reference-observation-unadmitted");
        return false;
      }
      return true;
    });
    for (const pool of selectIndependentChallengerPools(eligiblePools)) {
      const poolSignal = deriveDepegSignal(pool.price, pegReference);
      if (poolSignal == null) continue;
      const poolGroupKey = dexPoolIndependentGroupKey(pool);
      const currentPoolStatus = classifyDirectionalSignal(poolSignal, threshold, pendingState.direction, recoveryThreshold);
      if (currentPoolStatus === "confirm") {
        const existing = poolConfirmGroups.get(poolGroupKey);
        const candidate = { key: poolGroupKey, pool, signal: poolSignal };
        if (existing == null || poolSignal.absRawBps > existing.signal.absRawBps) {
          poolConfirmGroups.set(poolGroupKey, candidate);
        }
        if (pool.tvlUsd >= POOL_CHALLENGE_HIGH_TVL_USD) {
          if (poolHighTvlConfirm == null || pool.tvlUsd > poolHighTvlConfirm.pool.tvlUsd) {
            poolHighTvlConfirm = candidate;
          }
        }
        logWorkerEvent({
          scope: "lib",
          job: "confirm-pending-depegs",
          level: "info",
          event: "pool-confirmation-checked",
          message: "Pool confirmation checked",
          metadata: {
            symbol: row.symbol,
            price: pool.price,
            protocol: pool.protocol,
            chain: pool.chain,
            tvlUsd: pool.tvlUsd,
            tvlMillions: (pool.tvlUsd / 1e6).toFixed(1),
            deviationBps: poolSignal?.absBps ?? "n/a",
          },
        });
      } else if (currentPoolStatus === "contradict") {
        poolContradictGroups.add(poolGroupKey);
        poolContradictFamilies.add(dexProtocolGroupKey(pool));
      } else if (currentPoolStatus === "recover") {
        poolRecoverGroups.add(poolGroupKey);
        poolRecoverFamilies.add(dexProtocolGroupKey(pool));
      }
    }
    // 2026-09-24 (vchf-vnx): pool-only confirmation requires the confirming
    // protocol groups to outvote the groups that contradict the pending depeg
    // (opposite-direction or back inside the bar), mirroring the price-hardening
    // replacement rule. Two dormant diverging pools confirmed the VCHF depeg
    // while four live protocols sat at the reference rate.
    const poolConfirmOutvotes = divergingProtocolGroupsOutvote({
      divergingCount: poolConfirmGroups.size,
      corroboratingCount: poolRecoverGroups.size + poolContradictGroups.size,
    });
    const highTvlConfirmOutvotes = poolHighTvlConfirm != null &&
      poolConfirmGroups.size >= poolRecoverGroups.size + poolContradictGroups.size;
    if (highTvlConfirmOutvotes || poolConfirmOutvotes) {
      evidence.poolStatus = "confirm";
      addSources(
        evidence.confirmingSources,
        (poolHighTvlConfirm != null ? [poolHighTvlConfirm] : [...poolConfirmGroups.values()])
          .map((confirmation) => buildPoolConfirmationKey(confirmation.pool)),
      );
    } else if (poolContradictGroups.size > 0 && poolConfirmGroups.size === 0) {
      evidence.poolStatus = "contradict";
      const keys = [...poolContradictGroups].map(buildPoolGroupKey);
      addSources(evidence.opposingSources, keys);
      addSources(evidence.hardOpposingSources, [...poolContradictFamilies].map((family) => `dex-family:${family}`));
    } else if (poolRecoverGroups.size > 0 && poolConfirmGroups.size === 0 && poolContradictGroups.size === 0) {
      evidence.poolStatus = "recover";
      const keys = [...poolRecoverGroups].map(buildPoolGroupKey);
      addSources(evidence.opposingSources, keys);
      addSources(evidence.hardOpposingSources, [...poolRecoverFamilies].map((family) => `dex-family:${family}`));
    }
    logWorkerEvent({
      scope: "lib",
      job: "confirm-pending-depegs",
      level: "info",
      event: "pool-confirmation-summary",
      message: "Pool confirmation summary",
      status: evidence.poolStatus,
      metadata: {
        symbol: row.symbol,
        poolCount: pools.length,
        confirmGroupCount: poolConfirmGroups.size,
        highTvlConfirmation: poolHighTvlConfirm != null,
        contradictGroupCount: poolContradictGroups.size,
        recoverGroupCount: poolRecoverGroups.size,
        thresholdBps: threshold,
      },
    });
  } else {
    addSource(evidence.unavailableSources, "pool:challenger");
  }

  evidence.poolConfirmations =
    evidence.poolStatus !== "confirm" || evidence.dexStatus === "confirm"
      ? []
      : poolHighTvlConfirm != null
        ? [poolHighTvlConfirm]
        : [...poolConfirmGroups.values()];

  return evidence;
}

function collectPoolVeto(args: ConfirmationEvidenceInput, evidence: CollectedConfirmationEvidence) {
  const { row, pendingState, pegReference, threshold, voteFloorAt, allowsUsdObservation, dexPriceSources,
    unreadableChallengerCoins, excludedDexQuotes, now } = args;
  const allPools = args.poolChallengers.get(row.stablecoin_id);
  const dexRow = args.dexPriceRows.get(row.stablecoin_id);
  const preOnset = dexRow?.aggregateObservedAt != null && dexRow.aggregateObservedAt < voteFloorAt;
  const isAtParOrOpposing = (price: number): boolean => {
    if (!Number.isFinite(price) || price <= 0) return false;
    const sig = deriveDepegSignal(price, pegReference);
    return sig != null && (!signalCrossesThreshold(sig, threshold) || sig.direction !== pendingState.direction);
  };
  const vetoMinTvl = DEPEG_SUSTAINED_SINGLE_SOURCE_AT_PAR_POOL_MIN_TVL_USD;
  let atParVeto = false;
  let dexVetoUnreadable = unreadableChallengerCoins?.has(row.stablecoin_id) === true;

  // Separate "no >=$50K pool exists" from "known >=$50K pool is stale, clockless,
  // or malformed" (ADR-28): unreadable evidence for any known >=$50K pool blocks
  // sustained single-source promotion, while only clocked, non-dust pools inside
  // the hourly publication budget can actively veto as at-par.
  const vetoQuotes: DexVetoQuote[] = [
    ...(dexPriceSources.get(row.stablecoin_id) ?? []).map(({ price, tvl, observedAt }) => ({ price, tvlUsd: tvl, observedAt })),
    ...(allPools ?? []),
    ...(excludedDexQuotes?.get(row.stablecoin_id) ?? []),
  ];
  for (const { price, tvlUsd, observedAt } of vetoQuotes) {
    if (observedAt != null && observedAt > 0 && observedAt < voteFloorAt) continue;
    if (Number.isFinite(tvlUsd) && tvlUsd >= 0 && tvlUsd < vetoMinTvl) continue;
    if (
      !Number.isFinite(tvlUsd) || tvlUsd < 0 ||
      !Number.isFinite(price) || price <= 0 ||
      observedAt == null || !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      observedAt > now || now - observedAt > DEX_FRESHNESS_SEC ||
      (allowsUsdObservation && !allowsUsdObservation(price, observedAt, DEX_FRESHNESS_SEC))
    ) {
      dexVetoUnreadable = true;
    } else if (isAtParOrOpposing(price)) {
      atParVeto = true;
    }
  }

  if (dexRow != null && !preOnset) {
    if (!Number.isFinite(dexRow.source_total_tvl) || dexRow.source_total_tvl < 0) {
      dexVetoUnreadable = true;
    } else if (dexRow.source_total_tvl >= vetoMinTvl) {
      const pubFresh =
        Number.isSafeInteger(dexRow.updated_at) &&
        dexRow.updated_at > 0 &&
        dexRow.updated_at <= now &&
        now - dexRow.updated_at < DEX_FRESHNESS_SEC;
      const aggClock = dexRow.aggregateObservedAt;
      const aggFresh =
        dexRow.aggregateClockReason == null &&
        aggClock != null &&
        Number.isFinite(aggClock) &&
        aggClock > 0 &&
        aggClock <= now &&
        now - aggClock < DEX_FRESHNESS_SEC;
      const priceValid = Number.isFinite(dexRow.dex_price_usd) && dexRow.dex_price_usd > 0;
      const refAdmitted =
        !allowsUsdObservation ||
        (aggFresh && allowsUsdObservation(dexRow.dex_price_usd, aggClock, DEX_FRESHNESS_SEC));
      if (!pubFresh || !aggFresh || !priceValid || !refAdmitted) {
        dexVetoUnreadable = true;
      } else if (isAtParOrOpposing(dexRow.dex_price_usd)) {
        atParVeto = true;
      }
    }
  }

  if (atParVeto) {
    evidence.sustainedSingleSourceAtParPoolVeto = true;
  }
  if (dexVetoUnreadable) {
    evidence.sustainedSingleSourceDexUnreadable = true;
    if (args.sustainedSingleSourceOnsetEligible === true) {
      addSource(evidence.unavailableSources, "dex:sustained-veto-unreadable");
    }
  }
}
