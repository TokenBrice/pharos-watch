import type { DigestInputData, DigestRiskSignal } from "@shared/types/digest";
import { getDepegMarketImpactScore, isCriticalDepegRisk } from "@shared/lib/digest-risk";
import { isRecord } from "@shared/lib/type-guards";

// Keep in sync with ACTIVE_DEPEGS_DEGRADED_SOURCE in worker/src/cron/digest/editorial/digest-input-quality.ts
// (worker/src/api cannot import from worker/src/cron).
const ACTIVE_DEPEGS_DEGRADED_SOURCE = "active-depegs-query";

type DailyDigestLike = Pick<DigestInputData, "activeDepegCount" | "topDepegs" | "degradedSources">;

function isDailyDigestLike(value: unknown): value is DailyDigestLike {
  return isRecord(value) && Array.isArray(value.topDepegs);
}

type DepegRiskInput = {
  stablecoinId?: unknown;
  symbol?: unknown;
  bps: number;
  mcapUsd: number;
  impactScore?: number | null;
  currentBps?: number | null;
  severityBasis?: unknown;
  peakBasis?: unknown;
  suppressReason?: unknown;
};

// Respect severityBasis when present ("peak-fallback" uses stored peak bps);
// otherwise prefer live currentBps when present, falling back to stored peak.
function depegSignalBps(depeg: DepegRiskInput): number {
  if (depeg.severityBasis === "peak-fallback") return depeg.bps;
  return typeof depeg.currentBps === "number" && Number.isFinite(depeg.currentBps)
    ? depeg.currentBps
    : depeg.bps;
}

function isSuppressedDepeg(depeg: DepegRiskInput): boolean {
  return typeof depeg.suppressReason === "string" && depeg.suppressReason.length > 0;
}

function depegImpactScore(depeg: DepegRiskInput): number {
  const { impactScore } = depeg;
  return typeof impactScore === "number" && Number.isFinite(impactScore)
    ? impactScore
    : getDepegMarketImpactScore(depegSignalBps(depeg), depeg.mcapUsd);
}

function compareDepegRisk(a: DepegRiskInput, b: DepegRiskInput): number {
  const suppressionDelta = Number(isSuppressedDepeg(a)) - Number(isSuppressedDepeg(b));
  if (suppressionDelta !== 0) return suppressionDelta;
  const criticalDelta =
    Number(isCriticalDepegRisk({ bps: depegSignalBps(b), mcapUsd: b.mcapUsd })) -
    Number(isCriticalDepegRisk({ bps: depegSignalBps(a), mcapUsd: a.mcapUsd }));
  return criticalDelta || depegImpactScore(b) - depegImpactScore(a) || Math.abs(depegSignalBps(b)) - Math.abs(depegSignalBps(a));
}

type CandidateRiskSignal = {
  signal: DigestRiskSignal;
  suppressed: boolean;
};

function compareDigestRiskCandidate(a: CandidateRiskSignal, b: CandidateRiskSignal): number {
  return compareDepegRisk(
    { bps: a.signal.bps, mcapUsd: a.signal.mcapUsd ?? 0, suppressReason: a.suppressed ? "suppressed" : undefined },
    { bps: b.signal.bps, mcapUsd: b.signal.mcapUsd ?? 0, suppressReason: b.suppressed ? "suppressed" : undefined },
  );
}

function selectTopDepegCandidate(input: DailyDigestLike, date?: string | null): CandidateRiskSignal | null {
  if (Array.isArray(input.degradedSources) && input.degradedSources.includes(ACTIVE_DEPEGS_DEGRADED_SOURCE)) {
    return null;
  }
  if (input.activeDepegCount === 0) return null;

  // Archived rows are persisted JSON, not validated input: an absent mcap or
  // deviation makes every comparison NaN-false and the "top" depeg becomes
  // whichever entry the sort happened to visit first.
  const top = input.topDepegs
    .filter((depeg): depeg is DigestInputData["topDepegs"][number] => (
      isRecord(depeg)
      && Number.isFinite(depegSignalBps(depeg as DepegRiskInput))
      && typeof depeg.mcapUsd === "number"
      && Number.isFinite(depeg.mcapUsd)
      && typeof depeg.symbol === "string"
      && depeg.symbol.length > 0
    ))
    .sort(compareDepegRisk)[0];
  if (!top) return null;
  const signalBps = depegSignalBps(top);
  const rawCount = (input as { activeDepegCount?: unknown }).activeDepegCount;
  const activeCountProp = rawCount === undefined
    ? {}
    : {
        activeCount:
          typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0
            ? rawCount
            : null,
      };
  return {
    suppressed: isSuppressedDepeg(top),
    signal: {
      kind: "depeg",
      ...(typeof top.stablecoinId === "string" && top.stablecoinId.length > 0 ? { stablecoinId: top.stablecoinId } : {}),
      symbol: top.symbol,
      bps: signalBps,
      mcapUsd: top.mcapUsd,
      severity: isCriticalDepegRisk({ bps: signalBps, mcapUsd: top.mcapUsd }) ? "critical" : "watch",
      ...(top.severityBasis === "current" || top.severityBasis === "peak-fallback"
        ? { severityBasis: top.severityBasis }
        : {}),
      ...(top.peakBasis === "peer-relative" ? { peakBasis: "peer-relative" as const } : {}),
      ...activeCountProp,
      date: date ?? null,
    },
  };
}

export function selectDigestRiskSignal(input: unknown): DigestRiskSignal | null {
  if (!input || !isRecord(input)) return null;

  if (isDailyDigestLike(input)) {
    return selectTopDepegCandidate(input)?.signal ?? null;
  }

  if (Array.isArray(input.dailyDigests)) {
    const candidates = input.dailyDigests
      .map((entry) => {
        if (!isRecord(entry)) return null;
        const dailyInput = entry.inputData;
        if (!isDailyDigestLike(dailyInput)) return null;
        const date = typeof entry.date === "string" ? entry.date : null;
        return selectTopDepegCandidate(dailyInput, date);
      })
      .filter((entry): entry is CandidateRiskSignal => entry !== null)
      .sort(compareDigestRiskCandidate);
    return candidates[0]?.signal ?? null;
  }

  return null;
}
