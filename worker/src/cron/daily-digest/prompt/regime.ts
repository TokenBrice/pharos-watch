import type { DigestInputData } from "@shared/types/digest";
import type { PsiConditionBand } from "@shared/types/stability-constants";
import { DEWS_BAND_RANK } from "../../digest/editorial/digest-intelligence-utils";
import { REGIME_CRITICAL_DEGRADED_SOURCES } from "../../digest/editorial/digest-input-quality";
import type { DigestEvidence } from "../../digest/editorial/digest-evidence";

type DigestRegime = "CRISIS" | "TENSION" | "WATCHFUL" | "CALM";

const MATERIAL_DEWS_WATCHFUL_MIN_MCAP_USD = 20_000_000;

/**
 * The only regime vocabulary the model sees. Regime labels are internal and
 * leaked into copy ("the regime at TENSION" beside a Bedrock PSI); CRISIS and
 * CALM also name public PSI and DEWS bands. Market state belongs to PSI.
 */
export const DIGEST_WRITING_REGISTER = {
  CRISIS: "urgent",
  TENSION: "focused",
  WATCHFUL: "observant",
  CALM: "quiet",
} as const satisfies Record<DigestRegime, string>;

const PSI_REGIME = {
  BEDROCK: "CALM",
  STEADY: "CALM",
  TREMOR: "CRISIS",
  FRACTURE: "CRISIS",
  CRISIS: "CRISIS",
  MELTDOWN: "CRISIS",
} as const satisfies Record<PsiConditionBand, DigestRegime>;

/** Shared numeric gauge decisions used by classification and partial admission. */
export function classifyGaugeRegime(score: number): DigestRegime {
  if (score < -50) return "CRISIS";
  if (score < -20) return "TENSION";
  if (score < -10) return "WATCHFUL";
  return "CALM";
}

function collectWorsenedDepegs(data: DigestInputData): { ids: Set<string>; symbols: Set<string> } {
  const ids = new Set<string>();
  const symbols = new Set<string>();
  // Read all uncapped editorial candidates first so a 4th worsening depeg is
  // never dropped by changeSummary's 3-item presentation slice.
  for (const candidate of data.editorialCandidates ?? []) {
    if (candidate.kind !== "depeg" || candidate.novelty !== "worsening") continue;
    if (candidate.stablecoinId) ids.add(candidate.stablecoinId);
    for (const symbol of candidate.symbols) symbols.add(symbol.toUpperCase());
  }
  for (const change of data.changeSummary?.worsenedSignals ?? []) {
    if (change.kind !== "depeg") continue;
    const parts = change.id.split(":");
    if (parts.length >= 3 && parts[2]) ids.add(parts[2]);
    for (const symbol of change.symbols) symbols.add(symbol.toUpperCase());
  }
  return { ids, symbols };
}

export function classifyRegime(data: DigestInputData, evidence?: DigestEvidence): DigestRegime {
  const band = data.stabilityIndex?.band ?? "BEDROCK";
  const psiRegime = PSI_REGIME[band as PsiConditionBand];
  // Chronic standing conditions must not pin the regime: a depeg older than a
  // week only contributes tension when it actually worsened since yesterday.
  const worsenedDepegs = collectWorsenedDepegs(data);
  const activeDepegs = evidence?.activeDepegs ?? data.topDepegs;
  let activeDepegImpact = 0;
  let freshUnsuppressedActiveDepegs = 0;
  for (const depeg of activeDepegs) {
    const rawImpact = depeg.impactScore ?? Math.abs(depeg.currentBps ?? depeg.bps) * depeg.mcapUsd / 1_000_000_000;
    // A non-finite impact silently defuses every threshold below, making
    // CRISIS/TENSION unreachable: drop it instead of comparing against NaN.
    const impact = Number.isFinite(rawImpact) ? rawImpact : 0;
    const suppressedAndBelowOverride = Boolean(depeg.suppressReason) && impact < 5_000;
    const isWorsened = depeg.stablecoinId != null ? worsenedDepegs.ids.has(depeg.stablecoinId)
      : worsenedDepegs.symbols.has(depeg.symbol.toUpperCase())
        && activeDepegs.filter((row) => row.symbol.toUpperCase() === depeg.symbol.toUpperCase()).length === 1;
    const chronicUnchanged = (depeg.ageHours ?? 0) >= 168 && !isWorsened;
    if (!suppressedAndBelowOverride && !chronicUnchanged) {
      activeDepegImpact += impact;
    }
    if (!depeg.suppressReason && !chronicUnchanged) {
      freshUnsuppressedActiveDepegs += 1;
    }
  }

  const gaugeScore = data.mintBurnFlows?.gaugeScore;
  const gaugeRegime = gaugeScore == null ? null : classifyGaugeRegime(gaugeScore);
  const gaugeWorseningCrossing =
    (data.editorialCandidates ?? []).some((candidate) =>
      candidate.id === "mint-burn:gauge-shift" && !candidate.suppressReason && candidate.novelty === "worsening",
    )
    || (data.changeSummary?.worsenedSignals ?? []).some((change) => change.kind === "gauge");
  // An unavailable classification is a fail-closed placeholder, not an
  // observed inactive read: the same record renders as "unavailable" in the
  // prompt and risk tape, so it cannot certify the optimistic end here.
  const ftqUnavailable = data.mintBurnFlows?.classificationSource === "unavailable";
  const ftqActive = data.mintBurnFlows?.flightToQuality.active ?? false;
  const alertPlus = (data.dewsStress?.bandCounts.alert ?? 0)
    + (data.dewsStress?.bandCounts.warning ?? 0)
    + (data.dewsStress?.bandCounts.danger ?? 0);
  const alertPlusMcap = data.dewsStress?.alertPlusMcapUsd;

  const materialWorseningDewsMove = (data.dewsStress?.bandChanges ?? []).some((change) => {
    const fromRank = DEWS_BAND_RANK[change.from] ?? 0;
    const toRank = DEWS_BAND_RANK[change.to] ?? 0;
    return toRank > fromRank && (change.mcapUsd == null || change.mcapUsd >= MATERIAL_DEWS_WATCHFUL_MIN_MCAP_USD);
  });
  const uninspectedDewsBandChanges = data.dewsStress != null
    && data.dewsStress.bandChangeCount != null
    && data.dewsStress.bandChangeCount > data.dewsStress.bandChanges.length;

  if (psiRegime === "CRISIS" || ftqActive || gaugeRegime === "CRISIS" || activeDepegImpact >= 50_000) {
    return "CRISIS";
  }
  if (
    activeDepegImpact >= 1_000
    || gaugeRegime === "TENSION"
    || (alertPlusMcap != null && (alertPlusMcap > 1_000_000_000 || (alertPlus >= 3 && alertPlusMcap > 100_000_000)))
  ) {
    return "TENSION";
  }
  if (
    materialWorseningDewsMove
    || uninspectedDewsBandChanges
    || freshUnsuppressedActiveDepegs >= 1
    || gaugeRegime === "WATCHFUL"
    || gaugeWorseningCrossing
  ) {
    return "WATCHFUL";
  }
  // A capped legacy list or incomplete supply cannot establish a calm census.
  if (data.dewsStress && (data.dewsStress.bandChangeCount == null
    || data.dewsStress.alertPlusMcapUsd == null
    || data.dewsStress.alertPlusSupplyCoverage?.complete !== true)) {
    return "WATCHFUL";
  }
  // Unsized incidents remain observed; withholding their detail is not calm.
  // `topDepegs` is both size-filtered and display-capped, so any counted event
  // missing from the inspected active list means detail was withheld.
  if (data.activeDepegCount == null || data.activeDepegCount > activeDepegs.length) {
    return "WATCHFUL";
  }
  // A regime-critical collector that could not read did not observe calm:
  // an unavailable input never publishes the optimistic end of the scale.
  const inputsUnavailable = ftqUnavailable || REGIME_CRITICAL_DEGRADED_SOURCES.some(
    (source) => data.degradedSources?.includes(source) ?? false,
  );
  return inputsUnavailable ? "WATCHFUL" : "CALM";
}
