import { formatCurrency, formatIsoDate } from "@shared/lib/format";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import {
  getDepegEditorialImpactScore,
  getDepegMarketImpactScore,
  isCriticalDepegRisk,
} from "@shared/lib/digest-risk";
import { selectInvestmentWarningSignals } from "@shared/lib/yield-warning-signals";
import { DigestSupplyQuantityEvidenceSchema, type DigestEventPeriod, type DigestEditorialCandidate, type DigestInputData } from "@shared/types/digest";
import { SafetyScorePublicationIdentitySchema } from "@shared/types/safety-score-publication";
import { currentDepegBps } from "../digest/editorial/digest-evidence";
import { yieldExposureRank, yieldImpactScore } from "../digest/editorial/yield-exposure";
import {
  activeDepegEditorialCandidateId,
  buildBlacklistActivityCandidate,
  resolvedDepegEditorialCandidateId,
} from "../digest/editorial/editorial-candidates";
import type { WeeklyBlacklistActivity } from "./blacklist";
import type {
  SpikeDepeg,
  WeeklyDepegSignal,
  WeeklyInputData,
  WeeklyParsedRow,
  WeeklyRiskKind,
  WeeklyRiskLeaderboardSignal,
  WeeklySpikeMetrics,
} from "./types";

/**
 * File-local helper: collapse the `flatMap → sort desc → slice` shape used
 * for every weekly signal leaderboard. The `project` callback receives the
 * full parsed row (not just `inputData`) so projections can include the
 * day's date alongside per-row signal fields.
 */
function topSignals<TOut>(
  parsed: ReadonlyArray<WeeklyParsedRow>,
  project: (row: WeeklyParsedRow) => TOut[],
  sortKey: (out: TOut) => number,
  limit = 7,
  uniqueKey?: (out: TOut) => string,
): TOut[] {
  const sorted = parsed
    .flatMap(project)
    .sort((a, b) => sortKey(b) - sortKey(a));
  if (!uniqueKey) return sorted.slice(0, limit);
  const seen = new Set<string>();
  return sorted
    .filter((row) => {
      const key = uniqueKey(row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}

function weeklySignalId(kind: WeeklyRiskKind, parts: readonly string[]): string {
  return ["weekly", kind, ...parts]
    .join(":")
    .toLowerCase()
    .replace(/[^a-z0-9:.-]+/g, "-")
    .replace(/-+/g, "-");
}

function toSpikeDepeg(signal: WeeklyDepegSignal | undefined): SpikeDepeg | null {
  if (signal?.observedAt == null) return null;
  return {
    id: signal.id,
    date: formatIsoDate(signal.observedAt),
    observedAt: signal.observedAt,
    severityBasis: signal.severityBasis,
    symbol: signal.symbol,
    bps: signal.bps,
    mcapUsd: signal.mcapUsd,
    impactScore: signal.impactScore,
    kind: signal.kind,
    critical: signal.critical,
  };
}

function findDailyDepegCandidate(
  candidates: readonly DigestEditorialCandidate[],
  kind: "depeg" | "resolved-depeg",
  expectedId: string,
  symbol: string,
): DigestEditorialCandidate | undefined {
  const exact = candidates.find((candidate) => candidate.kind === kind && candidate.id === expectedId);
  if (exact) return exact;

  // Compatibility for daily rows persisted before event-stable candidate ids.
  const sameSymbol = candidates.filter((candidate) =>
    candidate.kind === kind && candidate.symbols.includes(symbol.toUpperCase()),
  );
  return sameSymbol.length === 1 ? sameSymbol[0] : undefined;
}

function weeklyRiskKind(candidate: DigestEditorialCandidate): WeeklyRiskKind | null {
  if (candidate.kind === "resolved-depeg") return "depeg";
  if (
    candidate.kind === "depeg" ||
    candidate.kind === "dews" ||
    candidate.kind === "mint-burn" ||
    candidate.kind === "blacklist" ||
    candidate.kind === "grade" ||
    candidate.kind === "yield" ||
    candidate.kind === "liquidity" ||
    candidate.kind === "supply"
  ) {
    return candidate.kind;
  }
  return null;
}

function collectCanonicalWeeklyRiskCandidates(parsed: WeeklyParsedRow[]): WeeklyRiskLeaderboardSignal[] {
  const representativeByIdentity = new Map<string, WeeklyRiskLeaderboardSignal>();

  parsed.forEach((row) => {
    const keep = (weekly: WeeklyRiskLeaderboardSignal) => {
      const existing = representativeByIdentity.get(weekly.id);
      if (!existing || (existing.suppressReason && !weekly.suppressReason)
        || (Boolean(existing.suppressReason) === Boolean(weekly.suppressReason) && weekly.severityScore > existing.severityScore)) {
        representativeByIdentity.set(weekly.id, weekly);
      }
    };
    for (const candidate of row.inputData.editorialCandidates ?? []) {
      const kind = weeklyRiskKind(candidate);
      // Grades come only from period-admitted transitions below: a cached
      // candidate can name a move recorded outside this week's period.
      if (kind == null || kind === "depeg" || kind === "blacklist" || kind === "grade") continue;
      // Older editions scored a venue's rate on the coin's whole market cap.
      const anomaly = kind === "yield" ? row.inputData.yieldAnomalies?.find((entry) =>
        candidate.stablecoinId && entry.stablecoinId ? entry.stablecoinId === candidate.stablecoinId
          : candidate.symbols.includes(entry.symbol)) : undefined;
      const impactScore = anomaly ? yieldImpactScore(anomaly) : candidate.impactScore;
      keep({
        id: `weekly:${candidate.id}`,
        kind,
        label: `${row.date} ${candidate.title}: ${candidate.headlineFacts.join("; ")}`,
        symbols: candidate.symbols,
        date: row.date,
        impactScore,
        severityScore: impactScore,
        artifactRisk: candidate.artifactRisk,
        ...(kind === "yield" || kind === "liquidity"
          ? { corroborated: candidate.headlineFacts.some((fact) => fact.startsWith("corroborated by")) }
          : {}),
        ...(candidate.suppressReason ? { suppressReason: candidate.suppressReason } : {}),
      });
    }
    for (const transition of row.inputData.gradeTransitions ?? []) {
      const delta = transition.fromScore != null && transition.toScore != null ? transition.toScore - transition.fromScore : null;
      const impactScore = delta == null ? 0 : Math.abs(delta) * transition.mcapUsd / 1_000_000_000;
      keep({
        id: weeklySignalId("grade", [transition.symbol, transition.fromGrade, transition.toGrade]),
        kind: "grade",
        label: `${formatIsoDate(transition.recordedAt)} ${transition.symbol} grade ${transition.fromGrade} -> ${transition.toGrade}: ${formatCurrency(transition.mcapUsd)} market cap`,
        symbols: [transition.symbol],
        date: formatIsoDate(transition.recordedAt),
        impactScore,
        severityScore: impactScore,
        artifactRisk: transition.mcapUsd < 20_000_000 ? "medium" : "low",
      });
    }
  });

  return [...representativeByIdentity.values()];
}

const ARTIFACT_RISK_TIER = { none: 0, low: 0, medium: 1, high: 2 } as const;

/** Every admitted signal in rank order; callers cut the display slice after reading the lead gate from it. */
export function rankWeeklyRiskSignals(params: {
  parsed: WeeklyParsedRow[];
  depegs: WeeklyDepegSignal[];
  blacklist: WeeklyBlacklistActivity | null;
}): WeeklyRiskLeaderboardSignal[] {
  const rows = collectCanonicalWeeklyRiskCandidates(params.parsed);
  const blacklist = buildBlacklistActivityCandidate(params.blacklist ?? undefined);
  if (blacklist) {
    rows.push({
      id: "weekly:blacklist:event-period",
      kind: "blacklist",
      label: `Recorded blacklist activity${params.blacklist?.coverage.reason != null ? " (period coverage unconfirmed)" : ""}: ${blacklist.headlineFacts.join("; ")}`,
      symbols: [...new Set(blacklist.symbols)].slice(0, 4),
      impactScore: blacklist.impactScore,
      severityScore: blacklist.impactScore,
      artifactRisk: blacklist.artifactRisk,
      ...(blacklist.suppressReason ? { suppressReason: blacklist.suppressReason } : {}),
    });
  }

  for (const depeg of params.depegs) {
    rows.push({
      id: depeg.id,
      kind: "depeg",
      label: `${depeg.symbol}: ${depeg.label}, ${formatCurrency(depeg.mcapUsd)} mcap`,
      symbols: [depeg.symbol],
      date: depeg.date,
      impactScore: depeg.impactScore,
      severityScore: depeg.severityScore,
      critical: depeg.critical,
      artifactRisk: depeg.artifactRisk,
      ...(depeg.eventAt != null ? { eventAt: depeg.eventAt } : {}),
      ...(depeg.carriedOver ? { carriedOver: true } : {}),
      ...(depeg.suppressReason ? { suppressReason: depeg.suppressReason } : {}),
    });
  }

  // A same-coin signal from another family is the weekly independent corroboration.
  for (const row of rows) {
    if (row.corroborated !== false) continue;
    row.corroborated = rows.some((other) =>
      other.kind !== "yield" && other.kind !== "liquidity" && other.symbols.some((symbol) => row.symbols.includes(symbol)));
  }
  return rows
    .sort((a, b) => {
      const suppressionDelta = Number(Boolean(a.suppressReason)) - Number(Boolean(b.suppressReason));
      // Only criticals that are NEW this week outrank everything; a chronic
      // critical carried over from prior weeks competes on decayed severity
      // (the "Four Names Share The Critical Shelf" fix).
      const freshCritical = (row: WeeklyRiskLeaderboardSignal): boolean =>
        Boolean(row.critical) && !row.carriedOver && (row.kind !== "depeg" || row.eventAt != null);
      const criticalDelta = Number(freshCritical(b)) - Number(freshCritical(a));
      // An uncorroborated single-source yield/liquidity flag never tops the week.
      const gateDelta = Number(a.corroborated === false) - Number(b.corroborated === false);
      const riskDelta = ARTIFACT_RISK_TIER[a.artifactRisk ?? "none"] - ARTIFACT_RISK_TIER[b.artifactRisk ?? "none"];
      return suppressionDelta || criticalDelta || gateDelta || riskDelta ||
        b.severityScore - a.severityScore || b.impactScore - a.impactScore;
    });
}

interface WeeklyTopSignals extends Omit<WeeklyInputData["weeklySignals"], "riskLeaderboard" | "blockedLeads" | "topBlacklistEvents"> {
  allDepegObservations: WeeklyDepegSignal[];
  rankedDepegSignals: WeeklyDepegSignal[];
}

/**
 * An active depeg is a standing condition only when its start predates the
 * declared event period. Legacy rows without `startedAt` fall back to the
 * age persisted with that edition; with neither, freshness is unknown and the
 * event is not demoted to carried-over.
 */
function depegStartedBeforeWindow(
  depeg: DigestInputData["topDepegs"][number],
  row: WeeklyParsedRow,
  weekWindowStartSec: number,
): boolean {
  let estimatedStartSec: number | null = null;
  const capturedAt = row.inputData.dataQuality?.generatedAt ?? row.generatedAt;
  const onsetAt = depeg.incidentStartedAt ?? depeg.startedAt;
  if (onsetAt != null) {
    estimatedStartSec = onsetAt;
  } else if (depeg.ageHours != null) {
    estimatedStartSec = capturedAt - depeg.ageHours * HOUR_SECONDS;
  } else {
    const standing = row.inputData.standingConditions?.find((entry) =>
      depeg.stablecoinId != null ? entry.stablecoinId === depeg.stablecoinId : entry.symbol === depeg.symbol);
    if (standing != null) estimatedStartSec = capturedAt - standing.ageDays * DAY_SECONDS;
  }
  return estimatedStartSec != null && estimatedStartSec < weekWindowStartSec;
}

export function collectWeeklyTopSignals(
  parsed: WeeklyParsedRow[],
  eventPeriod: DigestEventPeriod,
): WeeklyTopSignals {
  const allDepegObservations: WeeklyDepegSignal[] = parsed.flatMap((d) => {
    const dailyCandidates = d.inputData.editorialCandidates ?? [];
    const capturedAt = d.inputData.dataQuality?.generatedAt ?? d.generatedAt;
    return [
      ...(d.inputData.topDepegs ?? []).flatMap((depeg) => {
        const startedAt = depeg.startedAt;
        const onsetAt = depeg.incidentStartedAt ?? startedAt;
        if (startedAt != null && (startedAt >= eventPeriod.end || startedAt > capturedAt)) return [];
        const eventAt = onsetAt != null && Number.isSafeInteger(onsetAt) && onsetAt >= eventPeriod.start && onsetAt < eventPeriod.end
          ? onsetAt : undefined;
        const quoteAt = depeg.priceObservedAt;
        const observedAt = quoteAt != null && Number.isSafeInteger(quoteAt) &&
          quoteAt > 0 && quoteAt <= d.generatedAt && quoteAt >= eventPeriod.start && quoteAt < eventPeriod.end &&
          (startedAt == null || quoteAt >= startedAt) &&
          currentDepegBps(depeg, capturedAt) != null ? quoteAt : undefined;
        const severityBps = observedAt != null ? depeg.currentBps! : depeg.bps;
        if (!Number.isFinite(severityBps)) return [];
        const canonicalCandidate = findDailyDepegCandidate(
          dailyCandidates,
          "depeg",
          activeDepegEditorialCandidateId(depeg),
          depeg.symbol,
        );
        const impactScore = (observedAt != null || (depeg.currentBps == null && eventAt != null)
          ? canonicalCandidate?.impactScore : null)
          ?? getDepegEditorialImpactScore(severityBps, depeg.mcapUsd);
        const carriedOver = depegStartedBeforeWindow(depeg, d, eventPeriod.start);
        const severityScore = impactScore * (carriedOver ? 0.5 : 1);
        const eventIdentity = `${depeg.stablecoinId ?? depeg.symbol.toUpperCase()}:${depeg.startedAt ?? "active"}`;
        const targetRef = observedAt == null && depeg.peakBasis === "peer-relative" ? "peer median" : "peg";
        const magnitude = `${Math.abs(severityBps)} bps ${severityBps >= 0 ? "above" : "below"} ${targetRef}`;
        const basis = observedAt != null
          ? `active, ${magnitude} observed at ${new Date(observedAt * 1000).toISOString()}`
          : `active${eventAt != null ? ` since ${formatIsoDate(eventAt)}` : ""}, stored lifetime peak ${magnitude} (peak time unknown)`;
        return [{
          id: weeklySignalId("depeg", [eventIdentity]),
          eventIdentity,
          artifactRisk: canonicalCandidate?.artifactRisk,
          symbol: depeg.symbol,
          label: `${basis}${carriedOver ? " (carried over from before this week)" : ""}`,
          impactScore,
          severityScore,
          mcapUsd: depeg.mcapUsd,
          bps: Math.abs(severityBps),
          ...(observedAt != null ? { date: formatIsoDate(observedAt), observedAt } : {}),
          ...(eventAt != null ? { eventAt } : {}),
          severityBasis: observedAt != null ? "current" as const : "peak-fallback" as const,
          kind: "active" as const,
          critical: (observedAt != null || (eventAt != null && capturedAt <= eventPeriod.end)) &&
            isCriticalDepegRisk({ bps: severityBps, mcapUsd: depeg.mcapUsd }),
          carriedOver,
          suppressReason: depeg.suppressReason,
        }];
      }),
      ...(d.inputData.resolvedDepegs ?? []).flatMap((depeg) => {
        const recoveredAt = depeg.endedAt;
        if (!Number.isFinite(depeg.peakBps) || (recoveredAt != null &&
          (!Number.isSafeInteger(recoveredAt) || recoveredAt < eventPeriod.start ||
            recoveredAt >= eventPeriod.end || recoveredAt > capturedAt))) return [];
        const canonicalCandidate = findDailyDepegCandidate(
          dailyCandidates,
          "resolved-depeg",
          resolvedDepegEditorialCandidateId(depeg),
          depeg.symbol,
        );
        const impactScore = canonicalCandidate?.impactScore
          ?? depeg.impactScore
          ?? getDepegMarketImpactScore(depeg.peakBps, depeg.mcapUsd);
        const eventIdentity = `${depeg.stablecoinId ?? depeg.symbol.toUpperCase()}:${depeg.startedAt ?? `resolved:${depeg.endedAt ?? d.date}`}`;
        return [{
          id: weeklySignalId("depeg", [eventIdentity]),
          eventIdentity,
          artifactRisk: canonicalCandidate?.artifactRisk,
          symbol: depeg.symbol,
          label: `resolved after ${depeg.durationHours}h${recoveredAt == null ? "" : ` on ${formatIsoDate(recoveredAt)}`}; stored lifetime peak ${Math.abs(depeg.peakBps)} bps (peak time unknown)`,
          impactScore,
          severityScore: impactScore,
          mcapUsd: depeg.mcapUsd,
          bps: Math.abs(depeg.peakBps),
          ...(recoveredAt != null ? { date: formatIsoDate(recoveredAt), eventAt: recoveredAt } : {}),
          severityBasis: "peak-fallback" as const,
          kind: "resolved" as const,
          critical: recoveredAt != null && depeg.startedAt != null && depeg.startedAt >= eventPeriod.start &&
            depeg.startedAt <= recoveredAt && isCriticalDepegRisk({ bps: depeg.peakBps, mcapUsd: depeg.mcapUsd }),
        }];
      }),
    ];
  });
  const rankedDepegs = (observations: WeeklyDepegSignal[]) => observations
    .sort((a, b) =>
      Number(Boolean(a.suppressReason)) - Number(Boolean(b.suppressReason))
      || Number(b.critical && !b.carriedOver) - Number(a.critical && !a.carriedOver) || b.severityScore - a.severityScore || b.impactScore - a.impactScore)
    .filter((signal, index, sorted) =>
      sorted.findIndex((candidate) => candidate.eventIdentity === signal.eventIdentity) === index);
  const rankedDepegSignals = rankedDepegs(allDepegObservations.filter((signal) =>
    signal.observedAt != null || signal.eventAt != null));
  const topDepegSignals = [
    ...rankedDepegs(allDepegObservations.filter((signal) => signal.severityBasis === "current")).slice(0, 7),
    ...rankedDepegs(allDepegObservations.filter((signal) => signal.severityBasis === "peak-fallback")).slice(0, 7),
  ];
  const topSupplySignals = topSignals(
    parsed,
    (d) => {
      const supplyLabel = (raw: unknown) => {
        if (raw === undefined) return "legacy USD-value change";
        const evidence = DigestSupplyQuantityEvidenceSchema.safeParse(raw).data;
        return evidence ? `token-count change at ${evidence.valuationPriceUsd} USD per token` : null;
      };
      const rows: WeeklyInputData["weeklySignals"]["topSupplySignals"] = [];
      const mover = d.inputData.biggestSupplyChange;
      const moverBasis = supplyLabel(mover?.quantityEvidence);
      if (mover && moverBasis != null) {
        rows.push({ ...(mover.id ? { stablecoinId: mover.id } : {}), symbol: mover.symbol,
          label: `${d.date} largest weekly mover (${moverBasis})`, amountUsd: mover.changeUsd });
      }
      for (const velocity of d.inputData.supplyVelocity ?? []) {
        const basis = supplyLabel(velocity.quantityEvidence);
        if (basis == null) continue;
        rows.push({ ...(velocity.stablecoinId ? { stablecoinId: velocity.stablecoinId } : {}), symbol: velocity.coin,
          label: `${d.date} ${velocity.signal} (${basis})`, amountUsd: velocity.change1d });
      }
      return rows;
    },
    (row) => Math.abs(row.amountUsd),
    7,
    // One row per coin: seven daily reprints of one mover are not seven signals.
    (row) => row.stablecoinId ?? row.symbol.toUpperCase(),
  );
  // DEWS orders observed market caps first (descending), then unavailable ones;
  // score breaks ties. An unavailable cap stays null rather than an invented $0.
  const topDewsChanges = parsed
    .flatMap((d) =>
      (d.inputData.dewsStress?.bandChanges ?? []).map((change) => ({
        symbol: change.symbol,
        from: change.from,
        to: change.to,
        score: change.score,
        mcapUsd: change.mcapUsd ?? null,
        driver: change.topDriver,
      })),
    )
    .sort((a, b) => {
      if (a.mcapUsd !== b.mcapUsd) {
        if (a.mcapUsd === null) return 1;
        if (b.mcapUsd === null) return -1;
        return b.mcapUsd - a.mcapUsd;
      }
      return b.score - a.score;
    })
    .slice(0, 7);
  const fullAlertPlusMcaps = parsed.map(({ inputData }) => {
    const dews = inputData.dewsStress;
    return dews?.alertPlusSupplyCoverage?.complete === true ? dews.alertPlusMcapUsd : null;
  });
  const maxAlertPlusMcapUsd = fullAlertPlusMcaps.every((value): value is number => value != null)
    ? Math.max(...fullAlertPlusMcaps)
    : null;
  const bandChangeCounts = parsed.map(({ inputData }) => inputData.dewsStress?.bandChangeCount);
  const totalDewsBandChanges = bandChangeCounts.every((value): value is number => value != null)
    ? bandChangeCounts.reduce((sum, count) => sum + count, 0)
    : null;
  const topPressureSignals = topSignals(
    parsed,
    (d) =>
      (d.inputData.mintBurnFlows?.topPressure ?? []).map((pressure) => ({
        symbol: pressure.symbol,
        intensity: pressure.intensity,
        net24hUsd: pressure.net24hUsd,
        date: d.date,
      })),
    (row) => Math.abs(row.intensity),
  );
  const topGradeTransitions = topSignals(
    parsed,
    (d) =>
      (d.inputData.gradeTransitions ?? [])
        .map((transition) => ({
          historyId: transition.historyId,
          recordedAt: transition.recordedAt,
          model: transition.model,
          safetyScoreIdentity: transition.safetyScoreIdentity,
          ...(transition.stablecoinId ? { stablecoinId: transition.stablecoinId } : {}),
          symbol: transition.symbol,
          fromGrade: transition.fromGrade,
          toGrade: transition.toGrade,
          mcapUsd: transition.mcapUsd,
          date: formatIsoDate(transition.recordedAt),
        }))
        .filter(
          (transition) =>
            typeof transition.historyId === "string" &&
            typeof transition.recordedAt === "number" &&
            (transition.model === "v8" || transition.model === "v9") &&
            SafetyScorePublicationIdentitySchema.safeParse(transition.safetyScoreIdentity).success &&
            typeof transition.symbol === "string" &&
            typeof transition.fromGrade === "string" &&
            typeof transition.toGrade === "string" &&
            typeof transition.mcapUsd === "number" &&
            Number.isFinite(transition.mcapUsd),
        ),
    (row) => row.mcapUsd,
    7,
    (row) => row.historyId,
  );
  const topYieldAnomalies = topSignals(
    parsed,
    (d) =>
      (d.inputData.yieldAnomalies ?? []).flatMap((anomaly) => {
        // Archived rows may still carry operational advisories; filter before ranking.
        const warnings = selectInvestmentWarningSignals(anomaly.warnings);
        return warnings.length === 0 ? [] : [{
          symbol: anomaly.symbol,
          apy: anomaly.currentApy,
          warnings,
          mcapUsd: anomaly.mcapUsd,
          yieldSource: anomaly.yieldSource ?? null,
          sourceTvlUsd: anomaly.sourceTvlUsd ?? null,
          date: d.date,
        }];
      }),
    (row) => yieldExposureRank(row),
  );
  const topLiquidityShifts = topSignals(
    parsed,
    (d) =>
      (d.inputData.liquidityShifts ?? []).map((shift) => ({
        symbol: shift.symbol,
        scoreDelta: shift.scoreDelta,
        mcapUsd: shift.mcapUsd,
        date: d.date,
      })),
    (row) => Math.abs(row.scoreDelta) * row.mcapUsd,
  );

  return {
    allDepegObservations,
    rankedDepegSignals,
    topDepegSignals,
    topSupplySignals,
    topDewsChanges,
    maxAlertPlusMcapUsd,
    totalDewsBandChanges,
    topPressureSignals,
    topGradeTransitions,
    topYieldAnomalies,
    topLiquidityShifts,
  };
}

/**
 * The daily collector persists only its display slices (top active magnitudes,
 * filtered top recovered rows) while the same rows carry the uncapped census.
 * A weekly depeg maximum is therefore a slice maximum unless each edition
 * persisted a magnitude for every event it observed; return the weakest such
 * edition per kind so the prompt can disclose the shown/total bound (ADR-34).
 */
function collectDepegObservationBounds(parsed: WeeklyParsedRow[]): WeeklySpikeMetrics["depegObservationBounds"] {
  const bounds: WeeklySpikeMetrics["depegObservationBounds"] = [];
  for (const kind of ["active", "resolved"] as const) {
    let weakest: WeeklySpikeMetrics["depegObservationBounds"][number] | null = null;
    for (const day of parsed) {
      const total = kind === "active" ? day.inputData.activeDepegCount : day.inputData.resolvedDepegCount;
      if (total == null) continue;
      const shown = kind === "active"
        ? day.inputData.topDepegs?.length ?? 0
        : day.inputData.resolvedDepegs?.length ?? 0;
      if (shown >= total) continue;
      if (weakest == null || total - shown > weakest.total - weakest.shown) {
        weakest = { kind, shown, total, date: day.date };
      }
    }
    if (weakest) bounds.push(weakest);
  }
  return bounds;
}

export function buildWeeklySpikeMetrics(parsed: WeeklyParsedRow[], allDepegObservations: WeeklyDepegSignal[]): WeeklySpikeMetrics {
  const psiObservations = parsed
    .map((d) =>
      d.inputData.stabilityIndex
        ? { date: d.date, score: d.inputData.stabilityIndex.score, band: d.inputData.stabilityIndex.band }
        : null,
    )
    .filter((entry): entry is { date: string; score: number; band: string } => entry !== null);
  const gaugeObservations = parsed
    .map((d) =>
      d.inputData.mintBurnFlows?.gaugeScore != null
        ? { date: d.date, score: d.inputData.mintBurnFlows.gaugeScore }
        : null,
    )
    .filter((entry): entry is { date: string; score: number } => entry !== null);
  // The factual weekly maximum uses raw market impact (|bps| x mcap), never the
  // editorial ranking score with its novelty bonuses.
  const observed = allDepegObservations
    .filter((signal) => signal.observedAt != null)
    .map((signal) => ({ ...signal, impactScore: getDepegMarketImpactScore(signal.bps, signal.mcapUsd) }));
  const { maxDepegByBps, maxDepegByImpact } = observed.reduce<{
    maxDepegByBps: WeeklyDepegSignal | undefined;
    maxDepegByImpact: WeeklyDepegSignal | undefined;
  }>(
    (acc, s) => ({
      maxDepegByBps:
        acc.maxDepegByBps == null ||
        s.bps > acc.maxDepegByBps.bps ||
        (s.bps === acc.maxDepegByBps.bps && s.impactScore > acc.maxDepegByBps.impactScore)
          ? s
          : acc.maxDepegByBps,
      maxDepegByImpact:
        acc.maxDepegByImpact == null ||
        s.impactScore > acc.maxDepegByImpact.impactScore ||
        (s.impactScore === acc.maxDepegByImpact.impactScore && s.bps > acc.maxDepegByImpact.bps)
          ? s
          : acc.maxDepegByImpact,
    }),
    { maxDepegByBps: undefined, maxDepegByImpact: undefined },
  );
  const minByScore = <T extends { score: number }>(observations: T[]): T | null =>
    observations.reduce<T | null>(
      (best, observation) => (best == null || observation.score < best.score ? observation : best),
      null,
    );
  return {
    minPsi: minByScore(psiObservations),
    minGauge: minByScore(gaugeObservations),
    maxDepeg: toSpikeDepeg(maxDepegByBps),
    maxDepegImpact: toSpikeDepeg(maxDepegByImpact),
    depegObservationBounds: collectDepegObservationBounds(parsed),
  };
}
