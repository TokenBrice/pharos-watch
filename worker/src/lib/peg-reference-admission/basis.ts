import { deriveDepegSignal } from "@shared/lib/depeg-signals";
import type { DexPoolChallenger } from "./types";
import {
  assessDetectionReference, assessIndependentPeerMove, benchmarkAdmission, isIndependentVenue,
  type getTradedNativeEvidence,
} from "./reference-policy";

type ReferenceInput = Parameters<typeof assessDetectionReference>[0];
type BasisInput = Omit<ReferenceInput, "meta"> & {
  meta?: ReferenceInput["meta"];
  native: ReturnType<typeof getTradedNativeEvidence>;
  /** Empty string means a native onset whose venue was not recorded. */
  nativeOriginVenue?: string;
  floorAt: number;
  threshold: number;
  recoveryThreshold?: number;
  directEligible: boolean;
  peerEligible: boolean;
  preferPeer: boolean;
  pools?: DexPoolChallenger[];
};

/** Admission is common to both phases. Event lifecycle and persistence stay with the caller. */
export function resolveDepegBasis(input: BasisInput) {
  const { asset, meta, native, nativeOriginVenue, threshold, now } = input;
  const reference = meta ? assessDetectionReference({ ...input, meta }) : null;
  const observationBoundary = Math.max(input.floorAt, reference?.boundary ?? 0);
  const usableNative = native && native.quote.updatedAt >= observationBoundary ? native : null;
  const independentNative = usableNative && nativeOriginVenue !== "" && isIndependentVenue(asset, usableNative.venue)
    ? usableNative : null;
  const benchmark = benchmarkAdmission(reference, input.signal, independentNative, threshold);
  const directAdmitted = benchmark != null && input.directEligible;
  const peerMove = reference && asset && input.peerEligible && (input.preferPeer || !directAdmitted)
    ? assessIndependentPeerMove({
      reference, asset, threshold, now, pools: input.pools, recoveryThreshold: input.recoveryThreshold,
      native: nativeOriginVenue === "" || nativeOriginVenue === usableNative?.venue ? null : usableNative,
      excludedVenue: nativeOriginVenue || undefined,
    }) : null;
  return { reference, observationBoundary, usableNative, independentNative, benchmark, directAdmitted, peerMove };
}

/** Reassess each USD witness on its own clock, retaining the primary peer cohort. */
export function admitsUsdQuote(
  input: Pick<BasisInput, "asset" | "meta" | "pegRates" | "pegRateSources" | "now" | "referenceContext" | "threshold"> & {
    basis: ReturnType<typeof resolveDepegBasis>;
    pegReference: number;
    hasQuoteUnit: boolean;
  },
  price: number, observedAt: number | null | undefined, quoteMaxAgeSec?: number,
): boolean {
  const { reference, independentNative, peerMove } = input.basis;
  if (peerMove || !input.hasQuoteUnit) return false;
  if (!reference || !input.meta) return true;
  const signal = deriveDepegSignal(price, input.pegReference);
  const verdict = assessDetectionReference({ ...input, meta: input.meta, signal,
    quoteObservedAt: observedAt ?? null, quoteMaxAgeSec, cohort: reference.peer });
  return benchmarkAdmission(verdict, signal, independentNative, input.threshold) != null;
}
