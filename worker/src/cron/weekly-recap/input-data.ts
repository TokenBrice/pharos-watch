import { z } from "zod";
import { DigestSnapshotResponseSchema, DigestSupplyQuantityEvidenceSchema } from "@shared/types/digest";
import { getLatestSupplyPerimeterChange } from "@shared/lib/supply-perimeter-changes";
import { CORE_STABLECOIN_AGGREGATE_UNIVERSE } from "@shared/lib/stablecoins/aggregate-universe";
import { formatCurrency, formatIsoDate } from "@shared/lib/format";
import { DAY_SECONDS, HOUR_SECONDS } from "@shared/lib/time-constants";
import { isRecord } from "@shared/lib/type-guards";
import { getDepegEditorialImpactScore, getDepegMarketImpactScore, isCriticalDepegRisk } from "@shared/lib/digest-risk";
import { selectInvestmentWarningSignals } from "@shared/lib/yield-warning-signals";
import {
  findDigestSignalQuarantineBySymbol,
  findDigestSignalQuarantines,
  type DigestSignalClocks,
} from "@shared/lib/digest-signal-quarantine";
import { safetyScorePublicationIdentitiesAreComparable } from "@shared/lib/safety-score-publication";
import {
  DigestSafetyContextSchema,
  DigestGradeTransitionAccountingSchema,
  type DigestEventPeriod,
  type DigestEditorialCandidate,
  type DigestInputData,
  type DigestSafetyContext,
} from "@shared/types/digest";
import {
  SafetyScorePublicationIdentitySchema,
  type SafetyScorePublicationIdentity,
} from "@shared/types/safety-score-publication";
import { logMalformedJsonPath } from "../../lib/json-decode-observability";
import { isWatchdogCriticalDigestDegradedSource } from "../digest-input-quality";
import { rollupDigestInputs, type RollupSummary } from "../daily-digest/collectors-shared";
import { currentDepegBps } from "../daily-digest/digest-evidence";
import { yieldExposureRank, yieldImpactScore } from "../daily-digest/yield-exposure";
import {
  activeDepegEditorialCandidateId,
  buildBlacklistActivityCandidate,
  buildEditorialCandidates,
  resolvedDepegEditorialCandidateId,
} from "../daily-digest/editorial-candidates";
import {
  summarizeWeeklyBlacklistActivity,
  WEEKLY_BLACKLIST_QUERY_UNAVAILABLE,
  WEEKLY_BLACKLIST_UNPRICED,
  type WeeklyBlacklistActivity,
} from "./blacklist";
import type {
  DailyDigestSourceRow,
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

function canonicalDailyCandidates(row: WeeklyParsedRow, previous?: WeeklyParsedRow): DigestEditorialCandidate[] {
  const inputData: DigestInputData = {
    ...row.inputData,
    mcap7dDelta: row.inputData.mcap7dDeltaCoverage?.coveredCoins === 0 ? null : row.inputData.mcap7dDelta ?? null,
    activeDepegCount: row.inputData.activeDepegCount ?? null,
    topDepegs: row.inputData.topDepegs ?? [],
    biggestSupplyChange: row.inputData.biggestSupplyChange ?? null,
    mintBurnFlows:
      row.inputData.mintBurnFlows?.flightToQuality && Array.isArray(row.inputData.mintBurnFlows.topPressure)
        ? row.inputData.mintBurnFlows
        : undefined,
    blacklistActivity:
      typeof row.inputData.blacklistActivity?.totalAmountUsd === "number" &&
      Array.isArray(row.inputData.blacklistActivity.topEvents)
        ? row.inputData.blacklistActivity
        : undefined,
    stabilityIndex:
      row.inputData.stabilityIndex?.components ? row.inputData.stabilityIndex : null,
  };
  return row.inputData.editorialCandidates ?? buildEditorialCandidates(
    inputData,
    previous?.inputData ?? null,
  );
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
function rankWeeklyRiskSignals(params: {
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

function removeCandidateIds(ids: string[] | undefined, quarantinedIds: ReadonlySet<string>): string[] | undefined {
  return ids?.filter((id) => !quarantinedIds.has(id));
}

interface QuarantineSelection {
  stablecoinIds: Set<string>;
  symbols: Set<string>;
  /** Signal kinds the retracted claim can surface through. */
  candidateKind: DigestEditorialCandidate["kind"];
  signalKind: "liquidity" | "mint-burn";
}

function removeQuarantinedSignals(
  inputData: DigestInputData,
  selections: readonly QuarantineSelection[],
): DigestInputData {
  const hits = (kind: string, symbols: readonly string[]): boolean =>
    selections.some((selection) =>
      selection.signalKind === kind && symbols.some((symbol) => selection.symbols.has(symbol.toUpperCase())));
  const candidateIsQuarantined = (candidate: DigestEditorialCandidate): boolean =>
    selections.some((selection) =>
      candidate.kind === selection.candidateKind &&
      candidate.symbols.some((symbol) => selection.symbols.has(symbol.toUpperCase())));
  const quarantinedCandidateIds = new Set(
    (inputData.editorialCandidates ?? []).filter(candidateIsQuarantined).map((candidate) => candidate.id),
  );
  for (const selection of selections) {
    for (const symbol of selection.symbols) {
      quarantinedCandidateIds.add(selection.signalKind === "liquidity"
        ? `liquidity:${symbol.toLowerCase()}`
        : `mint-burn:${symbol.toLowerCase()}:pressure`);
    }
  }
  const keepSignal = (signal: { kind: string; symbols: string[] }): boolean => !hits(signal.kind, signal.symbols);
  const keepTrigger = (trigger: NonNullable<DigestInputData["nextTriggers"]>[number]): boolean => {
    if (trigger.candidateId && quarantinedCandidateIds.has(trigger.candidateId)) return false;
    return !(trigger.metric === "liquidity-score" && trigger.symbol != null && hits("liquidity", [trigger.symbol]));
  };

  const changeSummary = inputData.changeSummary
    ? {
        ...inputData.changeSummary,
        newSignals: inputData.changeSummary.newSignals.filter(keepSignal),
        worsenedSignals: inputData.changeSummary.worsenedSignals.filter(keepSignal),
        improvedSignals: inputData.changeSummary.improvedSignals.filter(keepSignal),
        resolvedSignals: inputData.changeSummary.resolvedSignals.filter(keepSignal),
        repeatedSignals: inputData.changeSummary.repeatedSignals.filter(keepSignal),
      }
    : undefined;
  const editorialAudit = inputData.editorialAudit
    ? {
        ...inputData.editorialAudit,
        topCandidateIds: removeCandidateIds(inputData.editorialAudit.topCandidateIds, quarantinedCandidateIds) ?? [],
        usableCandidateIds: removeCandidateIds(inputData.editorialAudit.usableCandidateIds, quarantinedCandidateIds) ?? [],
        suppressedCandidateIds: removeCandidateIds(inputData.editorialAudit.suppressedCandidateIds, quarantinedCandidateIds) ?? [],
        momentumCandidateIds: removeCandidateIds(inputData.editorialAudit.momentumCandidateIds, quarantinedCandidateIds) ?? [],
        requiredLeadCandidateIds: removeCandidateIds(inputData.editorialAudit.requiredLeadCandidateIds, quarantinedCandidateIds),
        usedCandidateIds: removeCandidateIds(inputData.editorialAudit.usedCandidateIds, quarantinedCandidateIds),
        modelSuppressedCandidateIds: removeCandidateIds(inputData.editorialAudit.modelSuppressedCandidateIds, quarantinedCandidateIds),
        ...(inputData.editorialAudit.leadCandidateId && quarantinedCandidateIds.has(inputData.editorialAudit.leadCandidateId)
          ? { leadCandidateId: null, leadCandidateTitle: null }
          : {}),
      }
    : undefined;
  const flowSymbols = selections.find((selection) => selection.signalKind === "mint-burn")?.symbols;

  return {
    ...inputData,
    ...(inputData.liquidityShifts
      ? { liquidityShifts: inputData.liquidityShifts.filter((shift) => !hits("liquidity", [shift.symbol])) }
      : {}),
    ...(flowSymbols && inputData.mintBurnFlows
      ? {
          mintBurnFlows: {
            ...inputData.mintBurnFlows,
            topPressure: inputData.mintBurnFlows.topPressure.filter(
              (pressure) => !flowSymbols.has(pressure.symbol.toUpperCase()),
            ),
          },
        }
      : {}),
    editorialCandidates: inputData.editorialCandidates?.filter((candidate) => !candidateIsQuarantined(candidate)),
    ...(changeSummary ? { changeSummary } : {}),
    nextTriggers: inputData.nextTriggers?.filter(keepTrigger),
    ...(editorialAudit ? { editorialAudit } : {}),
  };
}

function quarantineRetractedSignals(
  inputData: DigestInputData,
  clocks: DigestSignalClocks,
): { inputData: DigestInputData; quarantines: { family: "liquidity" | "flow"; stablecoinId: string }[] } {
  const liquidity: QuarantineSelection = {
    stablecoinIds: new Set(), symbols: new Set(), candidateKind: "liquidity", signalKind: "liquidity",
  };
  for (const shift of inputData.liquidityShifts ?? []) {
    const quarantine = findDigestSignalQuarantineBySymbol(shift.symbol, "liquidity", clocks.ingestion);
    if (quarantine) {
      liquidity.symbols.add(shift.symbol.toUpperCase());
      liquidity.stablecoinIds.add(quarantine.stablecoinId);
    }
  }
  // Matched on the edition clock before any pressure lookup, so candidate-only
  // and copy-only rows are quarantined even when no topPressure row survives.
  const flow: QuarantineSelection = {
    stablecoinIds: new Set(), symbols: new Set(), candidateKind: "mint-burn", signalKind: "mint-burn",
  };
  for (const quarantine of findDigestSignalQuarantines("flow", clocks)) {
    flow.stablecoinIds.add(quarantine.stablecoinId);
    for (const symbol of quarantine.symbols) flow.symbols.add(symbol.toUpperCase());
  }
  const selections = [liquidity, flow].filter((selection) => selection.symbols.size > 0);
  if (selections.length === 0) return { inputData, quarantines: [] };
  return {
    inputData: removeQuarantinedSignals(inputData, selections),
    quarantines: [
      ...[...liquidity.stablecoinIds].map((stablecoinId) => ({ family: "liquidity" as const, stablecoinId })),
      ...[...flow.stablecoinIds].map((stablecoinId) => ({ family: "flow" as const, stablecoinId })),
    ],
  };
}

function isOptionalArrayOf<T>(value: unknown, check: (entry: unknown) => entry is T): boolean {
  return value === undefined || (Array.isArray(value) && value.every(check));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

const isSymbolRecord = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && typeof value.symbol === "string";

function isEditorialCandidateRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
    && typeof value.id === "string"
    && typeof value.kind === "string"
    && typeof value.title === "string"
    && typeof value.impactScore === "number"
    && Number.isFinite(value.impactScore)
    && isStringArray(value.symbols)
    && isStringArray(value.headlineFacts);
}

/**
 * The snapshot API's persisted-input contract for the fields this rollup sums.
 * Display-only blocks stay open so a legacy row is not quarantined over fields
 * the weekly never reads.
 */
const PersistedDigestInputSchema = DigestSnapshotResponseSchema.shape.inputData.unwrap().pick({
  totalMcapUsd: true,
  supplyCoverage: true,
  degradedSources: true,
  dataNotes: true,
});
/** Cross-day sums add these: a string or fraction would concatenate or invent counts. */
const PersistedCountSchema = z.number().int().nonnegative().nullable().optional();

/**
 * A persisted `daily_digest.input_data` row: the shared snapshot schema, strict
 * counts, and the consumed collections that schema leaves open. Validated inside
 * the per-row error boundary so a malformed row is quarantined, not aggregated.
 */
function isValidDigestInputDataEnvelope(value: unknown): value is DigestInputData {
  if (!PersistedDigestInputSchema.safeParse(value).success || !isRecord(value)) return false;
  if (![value.activeDepegCount, value.resolvedDepegCount].every((count) => PersistedCountSchema.safeParse(count).success)) {
    return false;
  }
  const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const nested = (field: unknown, key: string, check: (entry: unknown) => entry is Record<string, unknown>) =>
    field == null || (isRecord(field) && isOptionalArrayOf(field[key], check));
  const psiValid = value.stabilityIndex == null || (
    isRecord(value.stabilityIndex)
    && isFiniteNum(value.stabilityIndex.score)
    && value.stabilityIndex.score >= 0
    && value.stabilityIndex.score <= 100
    && typeof value.stabilityIndex.band === "string"
  );
  const biggestValid = value.biggestSupplyChange == null || (
    isRecord(value.biggestSupplyChange)
    && typeof value.biggestSupplyChange.symbol === "string"
    && isFiniteNum(value.biggestSupplyChange.changeUsd)
    && isFiniteNum(value.biggestSupplyChange.currentMcap)
  );
  const outcomesValid = isOptionalArrayOf(
    value.forwardLookOutcomes,
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && typeof entry.triggerId === "string" && typeof entry.status === "string",
  );
  const depegsValid = isOptionalArrayOf(
    value.topDepegs,
    (entry): entry is Record<string, unknown> =>
      isSymbolRecord(entry) && isFiniteNum(entry.bps) && isFiniteNum(entry.mcapUsd)
      && (entry.currentPriceUsd == null || isFiniteNum(entry.currentPriceUsd)),
  );
  const resolvedValid = isOptionalArrayOf(
    value.resolvedDepegs,
    (entry): entry is Record<string, unknown> =>
      isSymbolRecord(entry) && isFiniteNum(entry.peakBps) && isFiniteNum(entry.mcapUsd) && isFiniteNum(entry.durationHours),
  );
  const signalKeysValid = value.depegSignalKeys == null || (
    isRecord(value.depegSignalKeys)
    && (value.depegSignalKeys.active == null || isStringArray(value.depegSignalKeys.active))
    && (value.depegSignalKeys.resolved == null || isStringArray(value.depegSignalKeys.resolved))
  );
  const gaugeScoreValid = value.mintBurnFlows == null || (
    isRecord(value.mintBurnFlows)
    && (value.mintBurnFlows.gaugeScore == null
      || (isFiniteNum(value.mintBurnFlows.gaugeScore) && value.mintBurnFlows.gaugeScore >= -100 && value.mintBurnFlows.gaugeScore <= 100))
  );
  const supplyChangesValid = isOptionalArrayOf(
    value.supplyChanges7d,
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && typeof entry.coin === "string" && isFiniteNum(entry.change7d),
  );
  const velocityValid = isOptionalArrayOf(
    value.supplyVelocity,
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && typeof entry.coin === "string" && isFiniteNum(entry.change1d) && isFiniteNum(entry.change7d) && typeof entry.signal === "string",
  );
  const yieldsValid = isOptionalArrayOf(
    value.yieldAnomalies,
    (entry): entry is Record<string, unknown> =>
      isSymbolRecord(entry) && [entry.currentApy, entry.apy30d].every(isFiniteNum) && (entry.apy7d == null || isFiniteNum(entry.apy7d))
      && isFiniteNum(entry.mcapUsd) && entry.mcapUsd >= 0 && isStringArray(entry.warnings)
      && (entry.sourceTvlUsd == null || (isFiniteNum(entry.sourceTvlUsd) && entry.sourceTvlUsd >= 0))
      && (entry.yieldSource == null || typeof entry.yieldSource === "string")
      && (entry.stablecoinId === undefined || typeof entry.stablecoinId === "string"),
  );
  const liquidityValid = isOptionalArrayOf(
    value.liquidityShifts,
    (entry): entry is Record<string, unknown> =>
      isSymbolRecord(entry) && isFiniteNum(entry.scoreDelta) && isFiniteNum(entry.mcapUsd),
  );
  const dewsValid = value.dewsStress == null || (
    isRecord(value.dewsStress)
    && isOptionalArrayOf(value.dewsStress.bandChanges, isSymbolRecord)
    && isOptionalArrayOf(
      value.dewsStress.elevatedCoins,
      (entry): entry is Record<string, unknown> =>
        isSymbolRecord(entry) && isFiniteNum(entry.score) && isFiniteNum(entry.mcapUsd),
    )
    // Candidate reconstruction reads elevatedCoins, bandChanges, and bandCounts
    // when alertPlusMcapUsd + alertPlusSupplyCoverage are present; require real arrays.
    && (value.dewsStress.alertPlusMcapUsd == null || value.dewsStress.alertPlusSupplyCoverage == null || (
      isRecord(value.dewsStress.bandCounts)
      && Array.isArray(value.dewsStress.elevatedCoins)
      && Array.isArray(value.dewsStress.bandChanges)
    ))
    && PersistedCountSchema.safeParse(value.dewsStress.bandChangeCount).success
  );
  return psiValid
    && biggestValid
    && outcomesValid
    && depegsValid
    && resolvedValid
    && signalKeysValid
    && gaugeScoreValid
    && supplyChangesValid
    && velocityValid
    && yieldsValid
    && liquidityValid
    && dewsValid
    && isOptionalArrayOf(value.editorialCandidates, isEditorialCandidateRecord)
    && isOptionalArrayOf(value.gradeTransitions, isRecord)
    && (value.dataQuality == null || isRecord(value.dataQuality))
    && nested(value.blacklistActivity, "topEvents", isRecord)
    && isOptionalArrayOf(value.standingConditions, (entry): entry is Record<string, unknown> =>
      isSymbolRecord(entry) && isFiniteNum(entry.ageDays))
    && nested(value.mintBurnFlows, "topContributors", (entry): entry is Record<string, unknown> =>
      isSymbolRecord(entry) && isFiniteNum(entry.contributionPts))
    && nested(value.mintBurnFlows, "topPressure", (entry): entry is Record<string, unknown> =>
      isSymbolRecord(entry) && isFiniteNum(entry.intensity) && isFiniteNum(entry.net24hUsd))
    && (value.editorialAudit == null || (isRecord(value.editorialAudit)
      && ["topCandidateIds", "usableCandidateIds", "suppressedCandidateIds", "momentumCandidateIds"]
        .every((key) => isStringArray((value.editorialAudit as Record<string, unknown>)[key]))
      && ["requiredLeadCandidateIds", "usedCandidateIds", "modelSuppressedCandidateIds"]
        .every((key) => {
          const ids = (value.editorialAudit as Record<string, unknown>)[key];
          return ids == null || isStringArray(ids);
        })));
}

const DigestInputDataRowSchema = z.custom<DigestInputData>(isValidDigestInputDataEnvelope);

function parseDailyRows(
  dailyRows: DailyDigestSourceRow[],
  safetyContext: DigestSafetyContext | undefined,
  period: DigestEventPeriod | undefined,
): { parsed: WeeklyParsedRow[]; degradedSources: string[] } {
  const parsed: WeeklyParsedRow[] = [];
  const degradedSources = new Set<string>();
  for (const row of dailyRows) {
    try {
      const rawInputData = DigestInputDataRowSchema.parse(JSON.parse(row.input_data) as unknown);
      const quarantined = quarantineRetractedSignals(rawInputData, {
        ingestion: rawInputData.dataQuality?.generatedAt ?? row.generated_at,
        edition: row.generated_at,
      });
      const date = formatIsoDate(row.generated_at);
      for (const { family, stablecoinId } of quarantined.quarantines) {
        degradedSources.add(family === "liquidity"
          ? `liquidity-shift-quarantined-signal:${stablecoinId}:${date}`
          : `mint-burn-pressure-quarantined-signal:${stablecoinId}:${date}`);
      }
      const admitted = sanitizeSafetyForWeekly({
        date,
        generatedAt: row.generated_at,
        title: quarantined.quarantines.length > 0 ? "" : row.digest_title ?? "Untitled",
        text: quarantined.quarantines.length > 0 ? "" : row.digest_text,
        inputData: quarantined.inputData,
      }, safetyContext, period);
      admitted.inputData.editorialCandidates = canonicalDailyCandidates(admitted, parsed.at(-1));
      parsed.push(admitted);
    } catch (error) {
      degradedSources.add(`weekly-daily-row-malformed:${formatIsoDate(row.generated_at)}`);
      logMalformedJsonPath(
        {
          scope: "cron",
          owner: "weekly-recap",
          context: "daily_digest.input_data",
          reason: "json-parse-failed",
          source: "daily_digest",
          updatedAt: row.generated_at,
        },
        error,
      );
    }
  }
  return { parsed, degradedSources: [...degradedSources] };
}

function parsePersistedSafetyIdentity(value: unknown): SafetyScorePublicationIdentity | null {
  if (!value || typeof value !== "object") return null;
  const { publishedAt: _publishedAt, ...candidate } = value as Record<string, unknown>;
  return SafetyScorePublicationIdentitySchema.safeParse(candidate).data ?? null;
}

function parseAuthoredSafetyIdentity(inputData: DigestInputData): SafetyScorePublicationIdentity | null {
  const explicitContext = DigestSafetyContextSchema.safeParse(inputData.safetyContext).data;
  if (explicitContext) {
    return explicitContext.status === "available" ? explicitContext.identity : null;
  }
  return parsePersistedSafetyIdentity(inputData.safetyScores?.provenance);
}

function sanitizeSafetyForWeekly(
  row: WeeklyParsedRow,
  safetyContext: DigestSafetyContext | undefined,
  period: DigestEventPeriod | undefined,
): WeeklyParsedRow {
  const activeIdentity = safetyContext?.status === "available" ? safetyContext.identity : null;
  const inputData = { ...row.inputData };
  if (safetyContext?.status === "unavailable") {
    // Both weekly rollups must see failed canonical evidence before counting
    // the transitions removed below; unavailable is not an observed zero.
    inputData.degradedSources = [
      ...new Set([
        ...(inputData.degradedSources ?? []),
        `safety-canonical-snapshot:${safetyContext.reason}`,
      ]),
    ];
  }
  const authoredIdentity = parseAuthoredSafetyIdentity(inputData);
  const copyIsComparable =
    activeIdentity != null &&
    authoredIdentity != null &&
    safetyScorePublicationIdentitiesAreComparable(authoredIdentity, activeIdentity);
  const safetyIdentity = parsePersistedSafetyIdentity(inputData.safetyScores?.provenance);
  if (
    !activeIdentity ||
    !safetyIdentity ||
    !safetyScorePublicationIdentitiesAreComparable(safetyIdentity, activeIdentity)
  ) {
    delete inputData.safetyScores;
  }
  const accounting = DigestGradeTransitionAccountingSchema.safeParse(inputData.gradeTransitionAccounting).data;
  if (!accounting?.complete || !activeIdentity ||
      !safetyScorePublicationIdentitiesAreComparable(accounting.safetyScoreIdentity, activeIdentity)) {
    delete inputData.gradeTransitionAccounting;
  } else {
    inputData.gradeTransitionAccounting = accounting;
  }
  inputData.gradeTransitions = (inputData.gradeTransitions ?? []).filter((transition) => {
    const transitionIdentity = SafetyScorePublicationIdentitySchema.safeParse(
      transition.safetyScoreIdentity,
    ).data;
    if (
      !activeIdentity ||
      !transitionIdentity ||
      !safetyScorePublicationIdentitiesAreComparable(transitionIdentity, activeIdentity) ||
      !period || !Number.isFinite(transition.recordedAt) ||
      transition.recordedAt < period.start || transition.recordedAt >= period.end
    ) {
      return false;
    }
    return true;
  });
  if (inputData.gradeTransitions.length === 0) delete inputData.gradeTransitions;
  // The Safety Map census is Safety-derived stock evidence: it may only enter
  // the weekly prompt when its authored identity is comparable with the
  // active publication, never attributed to the active Safety source.
  if (!copyIsComparable) delete inputData.safetyMap;
  return {
    ...row,
    title: copyIsComparable ? row.title : "",
    text: copyIsComparable ? row.text : "",
    inputData,
  };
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

function collectWeeklyTopSignals(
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

function buildWeeklySpikeMetrics(parsed: WeeklyParsedRow[], allDepegObservations: WeeklyDepegSignal[]): WeeklySpikeMetrics {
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

function buildWeeklyWowDeltas(
  current: RollupSummary,
  priorParsed: WeeklyParsedRow[],
  priorPeriod: DigestEventPeriod | undefined,
): WeeklyInputData["weekOverWeekDeltas"] {
  if (priorParsed.length < 5) return null;
  const prior = rollupDigestInputs(priorParsed.map((d) => d.inputData), undefined, priorPeriod);
  return {
    mcap: {
      current: current.mcapEnd,
      prior: prior.mcapEnd,
      deltaPct: current.mcapEnd != null && prior.mcapEnd != null && prior.mcapEnd > 0
        ? ((current.mcapEnd - prior.mcapEnd) / prior.mcapEnd) * 100 : null,
    },
    psi: {
      current: current.psiMid,
      prior: prior.psiMid,
      delta: current.psiMid != null && prior.psiMid != null ? current.psiMid - prior.psiMid : null,
      ...(current.psiMid == null || prior.psiMid == null ? { unavailableReason: "psi-observations-missing" } : {}),
    },
    psiDominantBand: { current: current.psiDominantBand, prior: prior.psiDominantBand },
    activeDepegObservations: { current: current.activeDepegObs, prior: prior.activeDepegObs },
    uniqueDepegSignals: { current: current.uniqueDepegSignals, prior: prior.uniqueDepegSignals },
    gradeTransitions: { current: current.gradeTransitions, prior: prior.gradeTransitions },
    gauge: { current: current.gaugeMid, prior: prior.gaugeMid },
    dataCoverage: { currentDays: current.days, priorDays: prior.days, currentPsiDays: current.psiObservationDays, priorPsiDays: prior.psiObservationDays },
  };
}

export function buildWeeklyInputData(
  currentDailyRows: DailyDigestSourceRow[],
  priorDailyRows: DailyDigestSourceRow[] = [],
  safetyContext?: DigestSafetyContext,
  gradeTransitionPeriods?: WeeklyInputData["gradeTransitionPeriods"],
  eventPeriods?: WeeklyInputData["eventPeriods"],
  blacklist?: { current: WeeklyBlacklistActivity | null; prior: WeeklyBlacklistActivity | null },
): WeeklyInputData | null {
  const currentParsed = parseDailyRows(currentDailyRows, safetyContext, gradeTransitionPeriods?.current);
  const prior = parseDailyRows(priorDailyRows, safetyContext, gradeTransitionPeriods?.prior);
  const parsed = currentParsed.parsed;
  const priorParsed = prior.parsed;
  if (parsed.length < 5) return null;

  const psiScores = parsed.map((d) => d.inputData.stabilityIndex?.score).filter((s): s is number => s != null);
  const coreMarketInputs = parsed.filter((day) => day.inputData.aggregateUniverse === CORE_STABLECOIN_AGGREGATE_UNIVERSE);
  const perimeterChangedAt = getLatestSupplyPerimeterChange(parsed[0].generatedAt, parsed[parsed.length - 1].generatedAt);
  const marketInputs = (coreMarketInputs.length > 0 ? coreMarketInputs : parsed)
    .filter((day) => perimeterChangedAt == null || day.generatedAt >= perimeterChangedAt);
  const marketCoverageComplete = marketInputs.every((day) =>
    day.inputData.supplyCoverage?.complete === true && Number.isFinite(day.inputData.totalMcapUsd));
  const mcaps = marketCoverageComplete ? marketInputs.map((day) => day.inputData.totalMcapUsd) : [];
  // A weekly change needs two comparable observations; one complete day has no
  // comparison pair and is not a flat week.
  const mcapRangeAvailable = marketCoverageComplete && mcaps.length >= 2;
  const gauges = parsed.map((d) => d.inputData.mintBurnFlows?.gaugeScore).filter((g): g is number => g != null);

  if (psiScores.length === 0) return null;

  const current = rollupDigestInputs(parsed.map((d) => d.inputData), undefined, gradeTransitionPeriods?.current);
  const dominantBand = current.psiDominantBand;

  const depegPeriod = eventPeriods?.current ?? {
    start: Math.floor(Date.parse(`${parsed[0].date}T00:00:00Z`) / 1_000),
    end: parsed[parsed.length - 1].generatedAt + 1,
  };
  const { allDepegObservations, rankedDepegSignals, ...topSignalsResult } = collectWeeklyTopSignals(parsed, depegPeriod);
  const {
    topDepegSignals,
    topSupplySignals,
    topDewsChanges,
    maxAlertPlusMcapUsd,
    totalDewsBandChanges,
    topPressureSignals,
    topGradeTransitions,
    topYieldAnomalies,
    topLiquidityShifts,
  } = topSignalsResult;

  const spikeMetrics = buildWeeklySpikeMetrics(parsed, allDepegObservations);

  const riskSignals = rankWeeklyRiskSignals({
    parsed,
    depegs: rankedDepegSignals,
    blacklist: blacklist?.current ?? null,
  });

  const weekOverWeekDeltas = buildWeeklyWowDeltas(current, priorParsed, gradeTransitionPeriods?.prior);
  if (weekOverWeekDeltas && getLatestSupplyPerimeterChange(priorParsed[priorParsed.length - 1].generatedAt, parsed[parsed.length - 1].generatedAt) != null) {
    weekOverWeekDeltas.mcap = { current: current.mcapEnd, prior: null, deltaPct: null };
  }
  // Forward-look accountability: publishing the hit rate creates pressure
  // toward falsifiable near-term triggers (the corpus ran at ~4% hits).
  // Each settled evaluation counts once per source edition; a still-open
  // trigger counts as pending only from the latest edition, not once per day.
  const outcomeCounts = { hit: 0, missed: 0, pending: 0, expired: 0, unavailable: 0 };
  const latest = parsed[parsed.length - 1];
  const seenOutcomes = new Set<string>();
  for (const day of parsed) {
    for (const outcome of day.inputData.forwardLookOutcomes ?? []) {
      const key = `${outcome.triggerId}|${outcome.sourceDate ?? day.date}`;
      if (!(outcome.status in outcomeCounts) || seenOutcomes.has(key)) continue;
      if (outcome.status === "pending" && day !== latest) continue;
      seenOutcomes.add(key);
      outcomeCounts[outcome.status] += 1;
    }
  }
  const forwardLookScoreboard =
    outcomeCounts.hit + outcomeCounts.missed + outcomeCounts.pending + outcomeCounts.expired + outcomeCounts.unavailable > 0
      ? outcomeCounts
      : null;
  // Only current-window reads can support a "this week" claim; prior-window
  // degradation stays in the persisted union as provenance of the comparison.
  const degradedSourcesThisWeek = [
    ...currentParsed.degradedSources,
    ...parsed.flatMap((day) => day.inputData.degradedSources ?? []),
    ...(blacklist?.current === null ? [WEEKLY_BLACKLIST_QUERY_UNAVAILABLE] : []),
    ...(blacklist?.current?.coverage.reason === "weekly-blacklist-coverage-query" ? [blacklist.current.coverage.reason] : []),
  ];
  const degradedSources = [
    ...degradedSourcesThisWeek,
    ...prior.degradedSources,
    ...priorParsed.flatMap((day) => day.inputData.degradedSources ?? []),
    ...(blacklist?.prior === null ? [WEEKLY_BLACKLIST_QUERY_UNAVAILABLE] : []),
    ...(blacklist?.prior?.coverage.reason === "weekly-blacklist-coverage-query" ? [blacklist.prior.coverage.reason] : []),
  ];
  const currentBlacklist = summarizeWeeklyBlacklistActivity(blacklist?.current);
  const blacklistCountReason = currentBlacklist
    ? currentBlacklist.coverage.reason
    : blacklist ? WEEKLY_BLACKLIST_QUERY_UNAVAILABLE : "weekly-blacklist-event-period-unavailable";
  const blacklistUsdReason = blacklistCountReason ??
    ((currentBlacklist?.unpricedEventCount ?? 0) > 0 ? WEEKLY_BLACKLIST_UNPRICED : null);

  return {
    weekStartDate: parsed[0].date,
    weekEndDate: parsed[parsed.length - 1].date,
    periodType: "trailing-daily-editions",
    ...(eventPeriods ? { eventPeriods } : {}),
    ...(gradeTransitionPeriods ? { gradeTransitionPeriods } : {}),
    ...(safetyContext ? { safetyContext } : {}),
    ...(degradedSources.length > 0 ? { degradedSources: [...new Set(degradedSources)] } : {}),
    ...(degradedSourcesThisWeek.length > 0
      ? { degradedSourcesThisWeek: [...new Set(degradedSourcesThisWeek)] }
      : {}),
    ...(degradedSourcesThisWeek.some(isWatchdogCriticalDigestDegradedSource)
      ? { criticalDegradedSourcesThisWeek: [...new Set(degradedSourcesThisWeek.filter(isWatchdogCriticalDigestDegradedSource))] }
      : {}),
    dailyDigests: parsed,
    psiRange: {
      min: Math.min(...psiScores),
      max: Math.max(...psiScores),
      start: parsed[0]?.inputData.stabilityIndex?.score ?? null,
      end: parsed[parsed.length - 1]?.inputData.stabilityIndex?.score ?? null,
      observationDays: current.psiObservationDays,
      dominantBand,
    },
    mcapRange: {
      start: mcapRangeAvailable ? mcaps[0] : null,
      end: mcapRangeAvailable ? mcaps[mcaps.length - 1] : null,
      netChange: mcapRangeAvailable ? mcaps[mcaps.length - 1] - mcaps[0] : null,
      pctChange: mcapRangeAvailable && mcaps[0] > 0
        ? ((mcaps[mcaps.length - 1] - mcaps[0]) / mcaps[0]) * 100
        : null,
      ...(!marketCoverageComplete
        ? { unavailableReason: "supply-coverage-incomplete" }
        : !mcapRangeAvailable ? { unavailableReason: "insufficient-market-observations" } : {}),
    },
    activeDepegObservationsThisWeek: current.activeDepegObs,
    uniqueDepegSignalsThisWeek: current.uniqueDepegSignals,
    totalBlacklistEventsThisWeek: blacklistCountReason == null ? currentBlacklist?.eventCount ?? null : null,
    totalBlacklistAmountUsd: blacklistUsdReason == null ? currentBlacklist?.knownAmountUsd ?? null : null,
    blacklistUnpricedEventCount: blacklistCountReason == null ? currentBlacklist?.unpricedEventCount ?? null : null,
    ...(blacklist ? { blacklistLedgerObservations: {
      current: currentBlacklist,
      prior: summarizeWeeklyBlacklistActivity(blacklist.prior),
    } } : {}),
    metricUnavailableReasons: {
      ...current.unavailableReasons,
      ...(blacklistCountReason == null ? {} : { blacklistEvents: [blacklistCountReason] }),
      ...(blacklistUsdReason == null ? {} : { blacklistUsd: [blacklistUsdReason] }),
    },
    gradeTransitionCount: current.gradeTransitions,
    gaugeRange: gauges.length >= 3 ? { min: Math.min(...gauges), max: Math.max(...gauges) } : null,
    spikeMetrics,
    weeklySignals: {
      riskLeaderboard: riskSignals.slice(0, 7),
      blockedLeads: riskSignals.filter((signal) => signal.suppressReason || signal.corroborated === false)
        .map(({ id, kind, symbols }) => ({ id, kind, symbols })),
      topDepegSignals,
      topSupplySignals,
      topDewsChanges,
      maxAlertPlusMcapUsd,
      totalDewsBandChanges,
      topPressureSignals,
      topBlacklistEvents: blacklist?.current?.topEvents ?? [],
      topGradeTransitions,
      topYieldAnomalies,
      topLiquidityShifts,
    },
    forwardLookScoreboard,
    weekOverWeekDeltas,
  };
}
