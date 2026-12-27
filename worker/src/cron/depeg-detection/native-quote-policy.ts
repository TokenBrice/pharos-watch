import { isNativePegEvent } from "@shared/lib/depeg-quote-domain";
import type { DepegPrimaryTrust, PegAssetBase } from "@shared/types/price";
import {
  signalCrossesThreshold,
  signalIsWithinThreshold,
  signalsShareDirection,
  type DepegDirection,
  type DepegSignal,
} from "@shared/lib/depeg-signals";
import type { DepegAssetDecision, DepegDetectionRow, DepegPersistenceCommand } from "./types";

interface NativeQuotePolicyContext {
  trackedCoinId: string;
  now: number;
  asset: PegAssetBase;
  bps: number;
  absBps: number;
  rawAbsBps: number;
  direction: DepegDirection;
  threshold: number;
  nativeThreshold?: number;
  recoveryThreshold: number;
  nativeSignal: DepegSignal | null;
  nativePegPrice: number | null;
  nativePegCurrency: string | undefined;
}


export function recoveryPriceForEvent(event: DepegDetectionRow, price: number): number | null {
  return isNativePegEvent(event) ? null : price;
}

export function resolvePeakUpdateCommand(params: {
  existing: DepegDetectionRow;
  nativeObservation?: boolean;
  nativeSignal: DepegSignal | null;
  nativePegPrice: number | null;
  primarySignal: DepegSignal;
  primaryPrice: number;
  primaryTrust: DepegPrimaryTrust;
  dexSupportsDirection: boolean;
}): Extract<DepegPersistenceCommand, { type: "update-peak" }> | null {
  const nativeEvent = params.nativeObservation ?? isNativePegEvent(params.existing);
  const signal = nativeEvent ? params.nativeSignal : params.primarySignal;
  const price = nativeEvent ? params.nativePegPrice : params.primaryPrice;
  const canUpdate = nativeEvent
    ? signal != null && signal.direction === params.existing.direction && price != null
    : params.primaryTrust === "authoritative" || params.dexSupportsDirection;
  if (!canUpdate || !signal || signal.absBps <= Math.abs(params.existing.peak_deviation_bps)) return null;
  return {
    type: "update-peak",
    id: params.existing.id,
    peakDeviationBps: signal.bps,
    peakPrice: price,
  };
}

type DirectRecovery =
  | { closeReason: "recovered-primary"; recoveryPrice: number }
  | { closeReason: "recovered-native"; recoveryPrice: number | null };

export function resolveDirectRecovery(params: {
  existing: DepegDetectionRow;
  nativeSignal: DepegSignal | null;
  nativePegPrice: number | null;
  primarySignal: DepegSignal;
  primaryPrice: number;
  recoveryThreshold: number;
  primarySupportsRecovery: boolean;
  primaryRecoveryContradicted: boolean;
}): DirectRecovery | null {
  const nativeEvent = isNativePegEvent(params.existing);
  if (nativeEvent) {
    if (
      params.nativePegPrice == null ||
      !signalIsWithinThreshold(params.nativeSignal, params.recoveryThreshold)
    ) return null;
    return {
      recoveryPrice: params.nativePegPrice,
      closeReason: "recovered-native",
    };
  }
  if (params.primaryRecoveryContradicted) return null;
  if (params.primarySupportsRecovery && signalIsWithinThreshold(params.primarySignal, params.recoveryThreshold)) {
    return {
      recoveryPrice: params.primaryPrice,
      closeReason: "recovered-primary",
    };
  }
  if (params.nativePegPrice != null && signalIsWithinThreshold(params.nativeSignal, params.recoveryThreshold)) {
    return { recoveryPrice: null, closeReason: "recovered-native" };
  }
  return null;
}

function emptyDecision(trackedCoinId: string): DepegAssetDecision {
  return { trackedCoinId, seenEventIds: [], commands: [], diagnostics: [] };
}

function suppressionMessage(ctx: NativeQuotePolicyContext): string {
  return `[depeg] Suppressed live depeg mutation for ${ctx.asset.symbol}: ` +
    `primary=${ctx.bps}bps but ${ctx.nativePegCurrency} quote=${ctx.nativeSignal?.bps ?? "n/a"}bps`;
}

export function recovering(row: DepegDetectionRow): boolean {
  return row.recovery_primary_first_seen_at != null || row.recovery_primary_last_seen_at != null ||
    row.recovery_first_seen_at != null || row.recovery_last_seen_at != null;
}

export function applyNativeQuoteVeto(
  ctx: NativeQuotePolicyContext,
  existing: DepegDetectionRow | undefined,
): DepegAssetDecision | null {
  const nativeSupportsPrimaryDirection =
    ctx.nativeSignal != null &&
    signalCrossesThreshold(ctx.nativeSignal, ctx.nativeThreshold ?? ctx.threshold) &&
    signalsShareDirection(ctx.nativeSignal, ctx.direction);
  const nativeShowsRecovery = signalIsWithinThreshold(ctx.nativeSignal, ctx.recoveryThreshold);
  const nativeSupportsExistingDirection =
    existing != null &&
    ctx.nativeSignal != null &&
    signalCrossesThreshold(ctx.nativeSignal, ctx.nativeThreshold ?? ctx.threshold) &&
    signalsShareDirection(ctx.nativeSignal, existing.direction as DepegDirection);

  if (ctx.rawAbsBps >= ctx.threshold && ctx.nativeSignal != null && !nativeSupportsPrimaryDirection) {
    const decision = emptyDecision(ctx.trackedCoinId);
    if (nativeShowsRecovery && !existing) {
      decision.diagnostics.push({ level: "warn", message: suppressionMessage(ctx) });
      return decision;
    }

    if (nativeShowsRecovery) return null;

    if (existing) {
      decision.seenEventIds.push(existing.id);
      if (recovering(existing)) {
        decision.commands.push({ type: "clear-recovery", id: existing.id });
      }
    }
    decision.diagnostics.push({ level: "warn", message: suppressionMessage(ctx) });
    return decision;
  }

  if (ctx.rawAbsBps < ctx.threshold && existing && nativeSupportsExistingDirection) {
    const decision = emptyDecision(ctx.trackedCoinId);
    decision.seenEventIds.push(existing.id);
    if (recovering(existing)) {
      decision.commands.push({ type: "clear-recovery", id: existing.id });
    }
    decision.diagnostics.push({
      level: "warn",
      message: `[depeg] Kept ${ctx.asset.symbol} open despite primary recovery: ` +
        `primary=${ctx.bps}bps but ${ctx.nativePegCurrency} quote=${ctx.nativeSignal?.bps ?? "n/a"}bps`,
    });
    return decision;
  }

  return null;
}
