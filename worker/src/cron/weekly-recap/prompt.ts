import { buildEditorialPrompt } from "@shared/lib/editorial-style";
import { formatCurrency } from "@shared/lib/format";
import { round1 } from "@shared/lib/math";
import { ALLOWED_LEADS, ALLOWED_TONES, type DigestValidationProfile } from "../daily-digest/response";
import { buildSafetyMapCensusLines } from "../daily-digest/prompt";
import { SUPPLY_ACCOUNTING_RULES, USDAI_ACCOUNTING_NOTE } from "../daily-digest/prompt/policy";
import { WEEKLY_ROLLUP_EXPECTED_DAYS } from "../daily-digest/collectors-shared";
import { WEEKLY_BLACKLIST_QUERY_UNAVAILABLE, type WeeklyBlacklistObservation } from "./blacklist";
import type { WeeklyInputData } from "./types";

const USDAI_SYMBOLS = new Set(["USDAI", "SUSDAI"]);

function sanitizeLegacyHistoryText(value: string): string {
  return value
    .replace(/[\u2012-\u2015]/g, ",")
    .replace(/\bquietly\s+significant\b/gi, "gradually material");
}

function weeklyMentionsUsdAi(data: WeeklyInputData): boolean {
  const hasUsdAi = (symbol: string | undefined): boolean =>
    symbol != null && USDAI_SYMBOLS.has(symbol.toUpperCase());
  const signals = data.weeklySignals;
  return (
    signals.riskLeaderboard.some((entry) => entry.symbols.some(hasUsdAi))
    || signals.topDepegSignals.some((entry) => hasUsdAi(entry.symbol))
    || signals.topSupplySignals.some((entry) => hasUsdAi(entry.symbol))
    || signals.topDewsChanges.some((entry) => hasUsdAi(entry.symbol))
    || signals.topPressureSignals.some((entry) => hasUsdAi(entry.symbol))
    || signals.topGradeTransitions.some((entry) => hasUsdAi(entry.symbol))
    || signals.topYieldAnomalies.some((entry) => hasUsdAi(entry.symbol))
    || signals.topLiquidityShifts.some((entry) => hasUsdAi(entry.symbol))
  );
}

function formatSignalMcap(mcapUsd: number | null | undefined): string {
  if (mcapUsd == null || !Number.isFinite(mcapUsd) || mcapUsd <= 0) return "mcap unavailable";
  return `${formatCurrency(mcapUsd)} mcap`;
}

export const WEEKLY_SYSTEM_PROMPT = [
  buildEditorialPrompt("weekly"),
  "",
  "You write the weekly editorial recap for Pharos, a stablecoin analytics dashboard.",
  "",
  "You receive a week of daily digest data, pre-aggregated weekly signal leaderboards, and week-over-week delta summaries.",
  "Use the Weekly Risk Leaderboard and Weekly Signals block as the source of truth for the week's protagonists. Use the week-over-week deltas to frame where this week sits versus the previous one.",
  "Daily headlines show how the week felt in sequence; the signal leaderboard and deltas decide what mattered.",
  "Lead P1 ONLY with a corroborated or high-conviction unsuppressed item from the Weekly Risk Leaderboard; never pin an uncorroborated single-source yield or liquidity warning as P1. If the lead is a critical depeg, PSI becomes background context, not the lead.",
  "",
  "ARC FRAMING.",
  "Find the week's narrative arc: what started, what ended, what is building.",
  "A weekly recap that reads like seven daily digests stapled together has failed.",
  "Do not turn seven observations of the same chronic active depeg into seven events. Separate active observations from unique signals.",
  "Use observation clocks for depeg magnitudes. Stored lifetime peaks have unknown timing: never attribute them to an edition, recovery date, or the weekly period.",
  "Use event-period blacklist totals only when coverage is confirmed. Describe partial ledger results as observed records, and do not infer quiet activity from missing coverage.",
  "STANDING CONDITIONS get one line each at most and never the headline; NEW THIS WEEK signals are the story.",
  "Do not dramatize suppressed, stale, zero-dollar, tiny, or artifact-prone signals. If the week was genuinely calm, say so clearly.",
  "Synthesize causally: reuse at most two numbers verbatim from the daily copy. Daily headlines may establish chronology or sequence, but never factual evidence.",
  "",
  SUPPLY_ACCOUNTING_RULES,
  "",
  "NO DEFENSIVE BOILERPLATE.",
  "Avoid false causation by omitting causal verbs, NEVER by appending negative disclaimers. Keep trigger scorecards on the web hub, not inside editorial prose.",
  "",
  "WATCH LEVELS (OPTIONAL).",
  "When the weekly evidence points to a material upcoming boundary or inflection, close with one observable watch level framed in market and holder consequences. Never force a threshold ending or newsroom self-reference onto a settled week.",
  "",
  "SPICE BUDGET.",
  "A sharp sentence is optional and capped at one per recap: a named analogy, a historical parallel, or a concrete-stakes observation.",
  "One per recap. Do not force it.",
  "",
  "FORMATTING.",
  "No emojis, exclamation marks, or markdown code fences.",
  "",
  "STRUCTURE.",
  "The extended field is 4-6 paragraphs, 250-400 words total.",
  "P1: the week's headline from the top corroborated or high-conviction risk leader, with PSI's weekly arc and published band as context.",
  "P2: the dominant story, the thread that ran through multiple days.",
  "P3: the counter-narrative, what moved the opposite direction and why it matters.",
  "P4: supply and capital flows, weekly mcap movement, biggest movers, gauge trend, referring to week-over-week deltas when they change the story.",
  "P5-P6 (optional): a structural observation or an optional market watch level.",
  "",
  "Every paragraph must anchor its point in concrete weekly evidence (coins, figures, or verified dates), not vague narration. Reference individual daily headlines only to establish chronology or sequence.",
  "",
  "OUTPUT CONTRACT.",
  'Respond with valid JSON only: { "title": "3-8 word headline", "extended": "...", "text": "tweet-sized hook keeping title + text <= 255 chars", ',
  '  "meta": { "leadSignalId": "...", "lead": "one of allowed leads", "tone": "one of allowed tones", "coins": ["..."], "usedCandidateIds": [...] } }',
  `Allowed leads: ${ALLOWED_LEADS.join(", ")}.`,
  `Allowed tones: ${ALLOWED_TONES.join(", ")}.`,
].join("\n");

export function buildWeeklyPrompt(
  data: WeeklyInputData,
  recentWeeklyMeta: { meta: Record<string, unknown> | null; title: string | null; rawText?: string | null }[] = [],
): string {
  const safetyIdentity =
    data.safetyContext?.status === "available"
      ? data.safetyContext.identity
      : null;
  const safetyContextAvailable = safetyIdentity != null;
  // A total the window could not fully observe is published as unavailable,
  // never as the sum of however many editions happened to be readable.
  // Canonical safety failure uses its named reason; observed quiet weeks keep zero.
  const partialCoverage = `N/A (${data.dailyDigests.length} of ${WEEKLY_ROLLUP_EXPECTED_DAYS} daily editions)`;
  const unavailable = (metric: keyof NonNullable<WeeklyInputData["metricUnavailableReasons"]>) => {
    const reasons = data.metricUnavailableReasons?.[metric];
    return reasons?.length ? `N/A (${reasons.join(", ")})` : partialCoverage;
  };
  const blacklistValue = data.totalBlacklistAmountUsd == null
    ? unavailable("blacklistUsd")
    : formatCurrency(data.totalBlacklistAmountUsd);
  const lines: string[] = [
    `Weekly recap: trailing daily editions from ${data.weekStartDate} to ${data.weekEndDate}`,
    "",
    ...(weeklyMentionsUsdAi(data) ? [USDAI_ACCOUNTING_NOTE, ""] : []),
    `PSI range: ${data.psiRange.min} to ${data.psiRange.max} (start: ${data.psiRange.start ?? "unavailable"}, end: ${data.psiRange.end ?? "unavailable"}; ${data.psiRange.observationDays} of ${data.dailyDigests.length} editions observed)`,
    `Dominant band: ${data.psiRange.dominantBand ?? "unavailable (fewer than 3 PSI observations)"}`,
    data.mcapRange.start == null || data.mcapRange.end == null
      ? `Market cap: N/A (${data.mcapRange.unavailableReason ?? "supply-coverage-incomplete"})`
      : `Market cap: ${formatCurrency(data.mcapRange.start)} -> ${formatCurrency(data.mcapRange.end)} (${data.mcapRange.pctChange == null ? "N/A" : `${data.mcapRange.pctChange >= 0 ? "+" : ""}${data.mcapRange.pctChange.toFixed(2)}%`})`,
    `Active depeg observations across daily editions: ${data.activeDepegObservationsThisWeek ?? unavailable("activeDepegObs")}`,
    `Unique depeg signals reconstructed from daily inputs: ${data.uniqueDepegSignalsThisWeek ?? unavailable("uniqueDepegSignals")}`,
    `Total blacklist events: ${data.totalBlacklistEventsThisWeek ?? unavailable("blacklistEvents")}. Total affected amount: ${blacklistValue}.`,
    `${safetyContextAvailable ? "Grade transitions" : "Risk transitions"}: ${data.gradeTransitionCount ?? unavailable("gradeTransitions")}`,
  ];
  const bounds = (period: { start: number; end: number }) =>
    `[${new Date(period.start * 1000).toISOString()}, ${new Date(period.end * 1000).toISOString()})`;
  const knownBlacklistAmount = (observation: WeeklyBlacklistObservation) => observation.knownAmountUsd == null
    ? "known amount unavailable"
    : `${formatCurrency(observation.knownAmountUsd)} known subtotal`;
  const currentBlacklist = data.blacklistLedgerObservations?.current;
  if (currentBlacklist && (currentBlacklist.coverage.reason != null || currentBlacklist.unpricedEventCount > 0)) {
    lines.push(`Current-period ledger observations: ${currentBlacklist.eventCount} recorded events, ${knownBlacklistAmount(currentBlacklist)} (${currentBlacklist.unpricedEventCount} recorded events unpriced).`);
  }
  if (data.eventPeriods) {
    const { current, prior } = data.eventPeriods;
    lines.push(`Depeg and blacklist event periods: current ${bounds(current)} and prior ${bounds(prior)}. Each recorded blacklist event counts once in its period.`);
    const priorBlacklist = data.blacklistLedgerObservations?.prior;
    const priorReason = priorBlacklist ? priorBlacklist.coverage.reason : WEEKLY_BLACKLIST_QUERY_UNAVAILABLE;
    if (priorReason != null) {
      lines.push(`Prior-period blacklist totals: N/A (${priorReason}).`);
      if (priorBlacklist) {
        lines.push(`Prior-period ledger observations: ${priorBlacklist.eventCount} recorded events, ${knownBlacklistAmount(priorBlacklist)} (${priorBlacklist.unpricedEventCount} recorded events unpriced).`);
      }
    } else if (priorBlacklist) {
      const amount = priorBlacklist.unpricedEventCount === 0 && priorBlacklist.knownAmountUsd != null
        ? `${formatCurrency(priorBlacklist.knownAmountUsd)} affected`
        : `total affected amount unavailable (${knownBlacklistAmount(priorBlacklist)}, ${priorBlacklist.unpricedEventCount} unpriced events)`;
      lines.push(`Prior-period blacklist totals: ${priorBlacklist.eventCount} events, ${amount}.`);
    }
  }
  if (data.gradeTransitionPeriods) {
    const { current, prior } = data.gradeTransitionPeriods;
    lines.push(`Organic transition event periods: current ${bounds(current)}; prior ${bounds(prior)}. Count each history identity once in its event period, not once per daily capture.`);
  }

  // A failed read is not an observed absence (ADR-29/R2); name what degraded so
  // the model cannot turn missing evidence into a calm claim. Prior-window
  // degradation is persisted provenance, not evidence about this week's reads.
  if (data.degradedSourcesThisWeek?.length) {
    lines.push(
      "",
      `Degraded inputs this week: ${data.degradedSourcesThisWeek.join(", ")}. Do not treat a missing signal from these sources as an observed absence.`,
    );
  }

  if (safetyContextAvailable) {
    const identity = safetyIdentity;
    lines.push(
      `Safety source: ${identity.model.toUpperCase()} methodology=${identity.methodologyVersion}, build=${identity.evaluationBuildDigest}, generation=${identity.publicationGenerationId}${identity.model === "v9" ? `, policy=${identity.policyId}:${identity.policyDigest}` : ""}`,
    );
  } else if (data.safetyContext?.status === "unavailable") {
    lines.push(
      `Editorial omission: a canonical input (${data.safetyContext.expectedModel.toUpperCase()}: ${data.safetyContext.reason}) is unavailable. Omit that topic entirely; do not mention the missing input or draw conclusions from it.`,
    );
  }

  const safetyCensusLines: string[] = [];
  const newestDailyDigests = [...data.dailyDigests].sort((left, right) => right.date.localeCompare(left.date));
  for (const digest of safetyContextAvailable ? newestDailyDigests : []) {
    const candidateLines = buildSafetyMapCensusLines(digest.inputData.safetyMap, digest.inputData.safetyContext);
    if (candidateLines.length === 0) continue;
    safetyCensusLines.push(...candidateLines);
    break;
  }
  const gradeMovers = safetyContextAvailable ? data.weeklySignals.topGradeTransitions : [];
  if (safetyCensusLines.length > 0 || gradeMovers.length > 0) {
    lines.push("", "Safety desk:", ...safetyCensusLines);
    if (gradeMovers.length === 0) {
      if (data.gradeTransitionCount == null) {
        lines.push(`  Grade movers this week: ${unavailable("gradeTransitions")}. Do not infer tier crossings from the census.`);
      } else {
        lines.push("  Grade movers this week: none recorded. Do not infer tier crossings from the census.");
      }
    } else {
      lines.push("  Grade movers this week (sole per-coin mover source):");
      for (const transition of gradeMovers) {
        lines.push(
          `    ${transition.date} ${transition.symbol}: ${transition.model.toUpperCase()} ${transition.fromGrade} -> ${transition.toGrade}, ${formatSignalMcap(transition.mcapUsd)}`,
        );
      }
    }
  }

  if (data.gaugeRange) {
    lines.push(`Bank Run Gauge range: ${round1(data.gaugeRange.min)} to ${round1(data.gaugeRange.max)}`);
  }

  lines.push("", "Weekly spike metrics (do not let averages erase these):");
  if (data.spikeMetrics.minPsi) {
    lines.push(
      `  Worst PSI day: ${data.spikeMetrics.minPsi.date}, ${data.spikeMetrics.minPsi.score} [${data.spikeMetrics.minPsi.band}]`,
    );
  }
  if (data.spikeMetrics.minGauge) {
    lines.push(
      `  Lowest Bank Run Gauge day: ${data.spikeMetrics.minGauge.date}, ${round1(data.spikeMetrics.minGauge.score)}`,
    );
  }
  // A maximum over the daily display slices must name the census it omitted,
  // never present the slice maximum as the observed population (ADR-34).
  const formatDepegMagnitudeBound = (bounds: typeof data.spikeMetrics.depegObservationBounds) => bounds.length > 0
    ? ` (persisted rows for ${bounds
        .map((bound) => `${bound.shown} of ${bound.total} ${bound.kind === "active" ? "active" : "recovered"} depeg events on ${bound.date}`)
        .join("; ")})`
    : "";
  const depegMagnitudeBound = formatDepegMagnitudeBound(
    data.spikeMetrics.depegObservationBounds.filter((bound) => bound.kind === "active"),
  );
  if (data.spikeMetrics.maxDepeg) {
    lines.push(
      `  Worst depeg by bps: ${data.spikeMetrics.maxDepeg.date} ${data.spikeMetrics.maxDepeg.symbol}, ${data.spikeMetrics.maxDepeg.bps} bps, ${formatSignalMcap(data.spikeMetrics.maxDepeg.mcapUsd)} (among timed observations in the event period)${depegMagnitudeBound}`,
    );
  }
  if (data.spikeMetrics.maxDepegImpact) {
    lines.push(
      `  Largest depeg market impact: ${data.spikeMetrics.maxDepegImpact.date} ${data.spikeMetrics.maxDepegImpact.symbol}, impact ${data.spikeMetrics.maxDepegImpact.impactScore}, ${data.spikeMetrics.maxDepegImpact.bps} bps (among timed observations in the event period)${depegMagnitudeBound}`,
    );
  }

  if (data.weekOverWeekDeltas) {
    const d = data.weekOverWeekDeltas;
    lines.push("", "Week-over-week deltas (this week vs prior week):");
    lines.push(
      `  mcap: current ${d.mcap.current == null ? "n/a" : formatCurrency(d.mcap.current)} / prior ${d.mcap.prior == null ? "n/a" : formatCurrency(d.mcap.prior)} / delta ${d.mcap.deltaPct == null ? "n/a" : `${d.mcap.deltaPct >= 0 ? "+" : ""}${d.mcap.deltaPct.toFixed(2)}%`}`,
    );
    lines.push(
      `  PSI midpoint: current ${d.psi.current?.toFixed(1) ?? "unavailable"} / prior ${d.psi.prior?.toFixed(1) ?? "unavailable"} / delta ${d.psi.delta == null ? `unavailable (${d.psi.unavailableReason ?? "psi-observations-missing"})` : `${d.psi.delta >= 0 ? "+" : ""}${d.psi.delta.toFixed(1)}`}`,
    );
    lines.push(`  PSI dominant band: current ${d.psiDominantBand.current ?? "unavailable"} / prior ${d.psiDominantBand.prior ?? "unavailable"}`);
    lines.push(
      `  Active depeg observations: current ${d.activeDepegObservations.current ?? "n/a"} / prior ${d.activeDepegObservations.prior ?? "n/a"}`,
    );
    lines.push(
      `  Unique depeg signals: current ${d.uniqueDepegSignals.current ?? "n/a"} / prior ${d.uniqueDepegSignals.prior ?? "n/a"}`,
    );
    lines.push(
      `  ${safetyContextAvailable ? "Grade transitions" : "Risk transitions"}: current ${d.gradeTransitions.current ?? "n/a"} / prior ${d.gradeTransitions.prior ?? "n/a"}`,
    );
    if (d.gauge.current != null && d.gauge.prior != null) {
      lines.push(
        `  Bank Run Gauge midpoint: current ${d.gauge.current.toFixed(1)} / prior ${d.gauge.prior.toFixed(1)}`,
      );
    }
    lines.push(`  Data coverage: ${d.dataCoverage.currentDays}d current, ${d.dataCoverage.priorDays}d prior`);
    lines.push(`  PSI observation coverage: ${d.dataCoverage.currentPsiDays}d current, ${d.dataCoverage.priorPsiDays}d prior`);
  } else {
    lines.push("", "Week-over-week deltas: unavailable (insufficient prior-week history).");
  }

  lines.push("", "Weekly Risk Leaderboard (P1 lead must be a corroborated or high-conviction unsuppressed item):");
  if (data.weeklySignals.riskLeaderboard.length > 0) {
    const freshSignals = data.weeklySignals.riskLeaderboard.filter((signal) =>
      !signal.carriedOver && (signal.kind !== "depeg" || signal.eventAt != null));
    const standingSignals = data.weeklySignals.riskLeaderboard.filter((signal) => signal.carriedOver);
    const undeterminedOnset = data.weeklySignals.riskLeaderboard.filter((signal) =>
      signal.kind === "depeg" && !signal.carriedOver && signal.eventAt == null);
    const renderSignal = (signal: (typeof data.weeklySignals.riskLeaderboard)[number]): void => {
      const critical = signal.critical ? " | critical" : "";
      const suppression = signal.suppressReason ? ` | suppress: ${signal.suppressReason}` : "";
      lines.push(
        `  ${signal.id} | ${signal.kind} | severity=${round1(signal.severityScore)} | impact=${round1(signal.impactScore)}${critical}${suppression}`,
      );
      lines.push(`    ${signal.label}`);
    };
    if (freshSignals.length > 0) {
      lines.push("  NEW THIS WEEK:");
      freshSignals.forEach(renderSignal);
    }
    if (standingSignals.length > 0) {
      lines.push("  STANDING CONDITIONS (carried over from prior weeks; one line each at most, never the headline):");
      standingSignals.forEach(renderSignal);
    }
    if (undeterminedOnset.length > 0) {
      lines.push("  CURRENT OBSERVATIONS WITH UNKNOWN ONSET:");
      undeterminedOnset.forEach(renderSignal);
    }
  } else if (data.degradedSourcesThisWeek?.length) {
    lines.push(
      "  Risk leaderboard unavailable: this week's inputs were degraded (see Degraded inputs), so the absence of ranked signals is unverified; do not describe the week as calm.",
    );
  } else if (data.weeklySignals.topDepegSignals.length > 0) {
    lines.push("  No ranked signals from timed weekly evidence. See the undated lifetime peaks below for incident context.");
  } else {
    lines.push("  No material risk signals reconstructed from daily inputs.");
  }

  lines.push("", "Weekly Signals (synthesize from this, do not merely recap daily copy):");
  const renderDepeg = (signal: (typeof data.weeklySignals.topDepegSignals)[number]): string => {
    const suppression = signal.suppressReason ? ` | suppress: ${signal.suppressReason}` : "";
    const critical = signal.critical ? " | critical" : "";
    return `    ${signal.symbol}: ${signal.label}, ${formatSignalMcap(signal.mcapUsd)}, impact ${signal.impactScore}, severity ${signal.severityScore}${critical}${suppression}`;
  };
  const timedDepegs = data.weeklySignals.topDepegSignals.filter((signal) => signal.severityBasis === "current");
  const undatedPeaks = data.weeklySignals.topDepegSignals.filter((signal) => signal.severityBasis === "peak-fallback");
  if (timedDepegs.length > 0) {
    lines.push(`  Top depeg signals by absolute market impact${depegMagnitudeBound}:`, ...timedDepegs.map(renderDepeg));
  }
  if (undatedPeaks.length > 0) {
    const contextBound = formatDepegMagnitudeBound(data.spikeMetrics.depegObservationBounds);
    lines.push(`  Undated lifetime depeg peaks (incident context; peak times unavailable)${contextBound}:`, ...undatedPeaks.map(renderDepeg));
  }
  if (data.weeklySignals.topSupplySignals.length > 0) {
    lines.push("  Top supply/velocity signals:");
    for (const signal of data.weeklySignals.topSupplySignals) {
      lines.push(
        `    ${signal.symbol}: ${signal.label}, ${signal.amountUsd >= 0 ? "+" : ""}${formatCurrency(signal.amountUsd)}`,
      );
    }
  }
  const { maxAlertPlusMcapUsd, totalDewsBandChanges } = data.weeklySignals;
  lines.push(`  DEWS: max ALERT+ mcap ${maxAlertPlusMcapUsd == null ? "unavailable (full census or supply coverage missing)" : formatCurrency(maxAlertPlusMcapUsd)}; band-change observations ${totalDewsBandChanges == null ? "unavailable (full census missing)" : totalDewsBandChanges}`);
  for (const change of data.weeklySignals.topDewsChanges) {
    lines.push(
      `    ${change.symbol}: ${change.from} -> ${change.to}, score ${change.score}, ${change.mcapUsd == null ? "mcap unavailable (supply-unavailable)" : `${formatCurrency(change.mcapUsd)} mcap`}, driver ${change.driver}`,
    );
  }
  if (data.weeklySignals.topPressureSignals.length > 0) {
    lines.push("  Mint/burn pressure extremes:");
    for (const pressure of data.weeklySignals.topPressureSignals) {
      lines.push(
        `    ${pressure.date} ${pressure.symbol}: intensity ${Math.round(pressure.intensity)}, net ${formatCurrency(pressure.net24hUsd)}`,
      );
    }
  }
  if (data.weeklySignals.topBlacklistEvents.length > 0) {
    lines.push("  Top recorded blacklist events:");
    for (const event of data.weeklySignals.topBlacklistEvents) {
      lines.push(
        `    ${event.date} ${event.symbol} on ${event.chain}: ${event.type}, ${event.amountUsd == null ? "amount unknown" : formatCurrency(event.amountUsd)}`,
      );
    }
  }
  if (data.weeklySignals.topYieldAnomalies.length > 0) {
    lines.push("  Yield anomalies needing corroboration (do not make an uncorroborated yield warning P1):");
    for (const anomaly of data.weeklySignals.topYieldAnomalies) {
      lines.push(
        `    ${anomaly.date} ${anomaly.symbol}: ${round1(anomaly.apy)}% APY, ${formatSignalMcap(anomaly.mcapUsd)}, ${anomaly.warnings.join(", ")}`,
      );
    }
  }
  if (data.weeklySignals.topLiquidityShifts.length > 0) {
    lines.push("  Liquidity shifts:");
    for (const shift of data.weeklySignals.topLiquidityShifts) {
      lines.push(
        `    ${shift.date} ${shift.symbol}: score delta ${shift.scoreDelta > 0 ? "+" : ""}${shift.scoreDelta}, ${formatSignalMcap(shift.mcapUsd)}`,
      );
    }
  }

  const compatibleHeadlines = data.dailyDigests.filter((digest) => digest.title.trim().length > 0);
  const compatibleSummaries = data.dailyDigests.filter((digest) => digest.text.trim().length > 0);
  lines.push("", "Identity-compatible daily digest headlines:");
  for (const d of compatibleHeadlines) {
    const psi = d.inputData.stabilityIndex;
    const supplyCoverage = d.inputData.supplyCoverage;
    const mcapUnavailable = supplyCoverage?.observedCount === 0
      || !Number.isFinite(d.inputData.totalMcapUsd)
      || (d.inputData.totalMcapUsd <= 0 && supplyCoverage?.complete !== true);
    const mcapText = mcapUnavailable
      ? "mcap unavailable"
      : supplyCoverage?.complete === false
        ? `known mcap subtotal ${formatCurrency(d.inputData.totalMcapUsd)}`
        : `mcap ${formatCurrency(d.inputData.totalMcapUsd)}`;
    lines.push(
      `  ${d.date}: "${sanitizeLegacyHistoryText(d.title)}"; PSI ${psi?.score ?? "?"} [${psi?.band ?? "?"}], ${mcapText}`,
    );
  }
  if (compatibleHeadlines.length === 0) {
    lines.push("  None; use the structured weekly signals only.");
  }

  lines.push("", "Identity-compatible daily digest summaries:");
  for (const d of compatibleSummaries) {
    lines.push(`  ${d.date}: ${sanitizeLegacyHistoryText(d.text)}`);
  }
  if (compatibleSummaries.length === 0) {
    lines.push("  None; use the structured weekly signals only.");
  }

  if (recentWeeklyMeta.length > 0) {
    lines.push("", "Recent weekly recap angles (do not repeat the same frame):");
    for (let i = 0; i < recentWeeklyMeta.length; i++) {
      const entry = recentWeeklyMeta[i];
      const lead = typeof entry.meta?.lead === "string" ? entry.meta.lead : "unknown";
      const tone = typeof entry.meta?.tone === "string" ? entry.meta.tone : "unknown";
      lines.push(`  Week -${i + 1}: "${sanitizeLegacyHistoryText(entry.title ?? "Untitled")}" | lead=${lead} | tone=${tone}`);
    }
  }

  return lines.join("\n");
}

export function buildWeeklyLeadRequirements(data: WeeklyInputData): DigestValidationProfile["leadRequirements"] {
  // Only a critical that is NEW this week may hard-pin the weekly lead; a
  // carried-over chronic critical already headlined prior recaps.
  const topCritical = data.weeklySignals.riskLeaderboard.find(
    (signal) => !signal.suppressReason && signal.critical && !signal.carriedOver &&
      (signal.kind !== "depeg" || signal.eventAt != null),
  );
  if (!topCritical) return undefined;
  return [
    {
      candidateIds: [topCritical.id],
      severity: "hard",
      mentionTokens: topCritical.symbols,
      reason: `weekly risk leaderboard critical ${topCritical.kind} must drive the lead`,
    },
  ];
}
