import { formatIsoDate } from "@shared/lib/format";
import {
  findDigestSignalQuarantineBySymbol,
  findDigestSignalQuarantines,
  type DigestSignalClocks,
} from "@shared/lib/digest-signal-quarantine";
import { safetyScorePublicationIdentitiesAreComparable } from "@shared/lib/safety-score-publication";
import {
  DigestInputDataRowSchema,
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
import { buildEditorialCandidates } from "../digest/editorial/editorial-candidates";
import type { DailyDigestSourceRow, WeeklyParsedRow } from "./types";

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

export function parseDailyRows(
  dailyRows: DailyDigestSourceRow[],
  safetyContext: DigestSafetyContext | undefined,
  period: DigestEventPeriod | undefined,
): { parsed: WeeklyParsedRow[]; degradedSources: string[] } {
  const parsed: WeeklyParsedRow[] = [];
  const degradedSources = new Set<string>();
  for (const row of dailyRows) {
    try {
      // Validate the consumed envelope but retain the original legacy display fields.
      const persisted: unknown = JSON.parse(row.input_data);
      DigestInputDataRowSchema.parse(persisted);
      const rawInputData = persisted as DigestInputData;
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
