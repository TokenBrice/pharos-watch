import type { DigestInputData, DigestSafetyContext } from "@shared/types/digest";
import { DigestSafetyMapCaptureSchema, type DigestSafetyMapCapture } from "@shared/types/digest-safety-map-contract";
import { formatCurrency } from "@shared/lib/format";
import { computeLeadStreak } from "@shared/lib/digest-lead-policy";
import { UNCORROBORATED_TVL_DROP_RATIO } from "@shared/lib/digest-liquidity-admission";
import { digestGaugeWeightFact } from "@shared/lib/digest-mint-burn-admission";
import { round1 } from "@shared/lib/math";
import { activeDepegEditorialCandidateId } from "./editorial-candidates";
import { describeDigestDepeg } from "./digest-evidence";
import { classifyRegime, DIGEST_WRITING_REGISTER } from "./prompt/regime";
import { USDAI_ACCOUNTING_NOTE } from "./prompt/policy";
import {
  formatDigestUsdPrice,
  formatExitContextSummary,
  pushDataQualityLines,
  pushStoryClusterLines,
  pushEditorialCandidateLines,
  pushMomentumLines,
  pushDigestIntelligenceLines,
} from "./prompt/data-fmt";

export { SYSTEM_PROMPT } from "./prompt/policy";

export interface DigestMeta {
  leadSignalId?: string;
  lead?: string;
  tone?: string;
  coins?: string[];
  usedCandidateIds?: string[];
  suppressedCandidateIds?: string[];
  editorialStyleVersion?: string;
  editorialStyleHash?: string;
}

const USDAI_SYMBOLS = new Set(["USDAI", "SUSDAI"]);

export function isUsdAiSymbol(symbol: string | undefined): boolean {
  return symbol != null && USDAI_SYMBOLS.has(symbol.toUpperCase());
}

export function sanitizeLegacyHistoryText(value: string): string {
  return value
    .replace(/[\u2012-\u2015]/g, ",")
    .replace(/\bquietly\s+significant\b/gi, "gradually material");
}

function dataMentionsUsdAi(data: DigestInputData): boolean {
  return (
    data.topDepegs.some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.resolvedDepegs ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || isUsdAiSymbol(data.biggestSupplyChange?.symbol)
    || (data.supplyVelocity ?? []).some((entry) => isUsdAiSymbol(entry.coin))
    || (data.supplyChanges7d ?? []).some((entry) => isUsdAiSymbol(entry.coin))
    || (data.mintBurnFlows?.topPressure ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.mintBurnFlows?.topContributors ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.dewsStress?.bandChanges ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.dewsStress?.elevatedCoins ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.gradeTransitions ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.yieldAnomalies ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.liquidityShifts ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.blacklistActivity?.topEvents ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.safetyScores?.mentionedCoins ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
    || (data.redemptionBackstops ?? []).some((entry) => isUsdAiSymbol(entry.symbol))
  );
}

export function buildUserPrompt(
  data: DigestInputData,
  recentMeta: { meta: DigestMeta | null; rawText: string | null; title: string | null }[] = [],
  options: {
    leadRequirements?: readonly {
      candidateIds: readonly string[];
      severity: "hard" | "soft";
      reason: string;
      mentionTokens?: readonly string[];
    }[];
    regime?: ReturnType<typeof classifyRegime>;
    recentLeadSignalIds?: readonly (string | null | undefined)[];
  } = {},
): string {
  const regime = options.regime ?? classifyRegime(data);
  const lines: string[] = [`Writing register: ${DIGEST_WRITING_REGISTER[regime]}`];

  if (data.safetyContext?.status === "unavailable") {
    lines.push(
      `Editorial omission: a canonical input (${data.safetyContext.expectedModel.toUpperCase()}: ${data.safetyContext.reason}) is unavailable. Omit that topic entirely; do not mention the missing input or draw conclusions from it.`,
    );
  }

  if (dataMentionsUsdAi(data)) {
    lines.push("", USDAI_ACCOUNTING_NOTE);
  }

  pushDataQualityLines(lines, data);
  pushLeadRequirementLines(lines, options.leadRequirements);
  pushOngoingStoryLines(lines, data, options.recentLeadSignalIds);
  pushCauseContextLines(lines, data);
  pushStoryClusterLines(lines, data);
  pushEditorialCandidateLines(lines, data);
  pushMomentumLines(lines, data);
  pushDigestIntelligenceLines(lines, data, regime);

  // The 7-day percentage is measured against the coins that actually have a
  // prior-week baseline; without one there is no denominator to divide by.
  const mcap7dDelta = data.mcap7dDeltaCoverage?.coveredCoins === 0 ? null : data.mcap7dDelta;
  const mcap7dBaseline = mcap7dDelta == null ? NaN : (data.mcap7dDeltaCoverage?.coveredMcapUsd ?? data.totalMcapUsd) - mcap7dDelta;
  const mcap7dPct =
    mcap7dDelta != null && Number.isFinite(mcap7dBaseline) && mcap7dBaseline > 0
      ? `${((mcap7dDelta / mcap7dBaseline) * 100).toFixed(2)}%`
      : "n/a (no 7d baseline)";
  const mcap7dCoverage =
    data.mcap7dDeltaCoverage != null && data.mcap7dDeltaCoverage.coveredCoins < data.mcap7dDeltaCoverage.totalCoins
      ? ` [baseline covers ${data.mcap7dDeltaCoverage.coveredCoins} of ${data.mcap7dDeltaCoverage.totalCoins} core coins]`
      : "";
  lines.push(
    "",
    "Supporting evidence:",
    data.supplyCoverage?.observedCount === 0
      ? "Total stablecoin market cap: unavailable (supply-current-unavailable)"
      : data.supplyCoverage?.complete === true
        ? `Total stablecoin market cap: ${formatCurrency(data.totalMcapUsd)}`
        : `Known stablecoin market-cap subtotal: ${formatCurrency(data.totalMcapUsd)}; supply coverage ${data.supplyCoverage ? `${data.supplyCoverage.observedCount} observed, ${data.supplyCoverage.unavailableCount} unavailable${data.supplyCoverage.carriedCount ? `, ${data.supplyCoverage.carriedCount} carried` : ""}` : "unverified"}. Do not describe this as the complete market total.`,
    mcap7dDelta == null
      ? "7-day market cap change: unavailable (no-7d-comparison-pairs)"
      : `7-day market cap change: ${mcap7dDelta >= 0 ? "+" : ""}${formatCurrency(mcap7dDelta)} (${mcap7dPct})${mcap7dCoverage}`,
    `Currently active depegs (ongoing, not yet resolved): ${data.degradedSources?.includes("active-depegs-query") ? "unavailable (active-depegs-query)" : data.activeDepegCount ?? "unavailable (active-depegs-observation-missing)"}`,
    `Depegs resolved in last 24h: ${data.degradedSources?.includes("resolved-depegs-query") ? "unavailable (resolved-depegs-query)" : data.resolvedDepegCount ?? "unavailable (resolved-depegs-observation-missing)"}`,
  );

  if (data.supplyCoverage?.complete === true && data.totalMcapAth && data.totalMcapAth.value > 0) {
    const pctFromAth = ((Math.abs(data.totalMcapUsd - data.totalMcapAth.value) / data.totalMcapAth.value) * 100).toFixed(2);
    const comparison = data.totalMcapUsd === data.totalMcapAth.value
      ? "at"
      : `${pctFromAth}% ${data.totalMcapUsd < data.totalMcapAth.value ? "below" : "above"}`;
    lines.push(
      `Context: total mcap is ${comparison} its Digest-window ATH (${formatCurrency(data.totalMcapAth.value)} set ${data.totalMcapAth.daysAgo} days ago).`,
    );
  }

  if (data.topDepegs.length > 0) {
    lines.push("Active depegs by market impact (deviation × mcap):");
    lines.push(
      "  IMPORTANT: 'now' is the live deviation; quote THAT as the current state. 'peak' is the event's historical extreme; never present peak as today's deviation.",
    );
    for (const depeg of data.topDepegs) {
      const age = depeg.ageHours != null ? ` | age ${depeg.ageHours}h` : "";
      const suppression = depeg.suppressReason ? ` | suppress: ${depeg.suppressReason}` : "";
      const currentPrice = formatDigestUsdPrice(depeg.currentPriceUsd);
      const { severity, historicalPeak, fallback } = describeDigestDepeg(depeg);
      const peak = historicalPeak ? ` | peak ${historicalPeak}` : "";
      lines.push(
        `  ${depeg.symbol} | ${fallback ? "peak" : "now"} ${severity}${currentPrice ? ` | current ${currentPrice}` : ""}${peak} | ${formatCurrency(depeg.mcapUsd)} mcap | impact ${depeg.impactScore ?? "n/a"}${age}${suppression}`,
      );
    }
  }

  if (data.redemptionBackstops && data.redemptionBackstops.length > 0) {
    lines.push("", "Redemption Backstops & Exit Depth:");
    for (const backstop of data.redemptionBackstops) {
      const summary = formatExitContextSummary(backstop);
      if (summary) lines.push(`  ${backstop.symbol}: ${summary}`);
    }
  }

  if (data.stabilityIndex) {
    const { score, band, components } = data.stabilityIndex;
    const trendStr = components.trend == null ? "unavailable" : components.trend >= 0 ? `+${components.trend}` : `${components.trend}`;
    lines.push(
      `Pharos Stability Index: ${score} [${band}] (severity=${components.severity ?? "unavailable"}, breadth=${components.breadth ?? "unavailable"}, trend=${trendStr})`,
    );
    lines.push(
      "  (severity: weighted depeg impact 0-68; breadth: coin-count pressure 0-17; trend: 7d mcap momentum -5 to +5)",
    );
    if (data.yesterdayIndex) {
      lines.push(`Yesterday: ${data.yesterdayIndex.score} [${data.yesterdayIndex.band}]`);
    }
    if (data.historicalContext) {
      const { psiPrecedent, psiBandStreak, digestTrackingDays } = data.historicalContext;
      const trackingWindow = digestTrackingDays > 0 ? ` (Digest history: ${digestTrackingDays} days)` : "";
      if (psiPrecedent && psiPrecedent.lastSeenDaysAgo >= 2) {
        const precedentDate = new Date(psiPrecedent.lastSeenDate * 1000).toISOString().slice(0, 10);
        lines.push(
          `Context: last below ${score} on ${precedentDate}, ${psiPrecedent.lastSeenDaysAgo} days ago${trackingWindow}. Current ${band} streak: ${psiBandStreak} days.`,
        );
      } else if (!psiPrecedent && digestTrackingDays > 0) {
        lines.push(
          `Context: lowest since Digest tracking began${trackingWindow}. Current ${band} streak: ${psiBandStreak} days.`,
        );
      } else {
        lines.push(`Context: current ${band} streak: ${psiBandStreak} days.`);
      }
    }
  }

  if (data.psiContributors && data.psiContributors.length > 0) {
    lines.push("  PSI severity contributors (top coins driving the score):");
    for (const contributor of data.psiContributors) {
      lines.push(
        `    ${contributor.symbol}: ${contributor.bps} bps, mcap ${formatCurrency(contributor.mcapUsd)}, impact ${contributor.marketImpact}`,
      );
    }
  }

  if (data.crossDayTrends) {
    const { psiTrajectory, mcapTrajectory, gaugeTrajectory } = data.crossDayTrends;
    if (psiTrajectory.length >= 3) {
      const psiMissing = psiTrajectory.length < 7 ? ` (${7 - psiTrajectory.length} days missing)` : "";
      lines.push(
        `PSI 7-day trajectory: ${psiTrajectory.map((point) => `${point.date}: ${point.score} [${point.band}]`).join(" -> ")}${psiMissing}`,
      );
    }
    if (mcapTrajectory.length >= 3) {
      const mcapMissing = mcapTrajectory.length < 7 ? ` (${7 - mcapTrajectory.length} days missing)` : "";
      lines.push(
        `Market cap 7-day trajectory: ${mcapTrajectory.map((point) => `${point.date}: ${formatCurrency(point.mcapUsd)}`).join(" -> ")}${mcapMissing}`,
      );
    }
    if (gaugeTrajectory && gaugeTrajectory.length >= 3) {
      const gaugeMissing = gaugeTrajectory.length < 7 ? ` (${7 - gaugeTrajectory.length} days missing)` : "";
      lines.push(
        `Bank Run Gauge 7-day trajectory: ${gaugeTrajectory.map((point) => `${point.date}: ${round1(point.gaugeScore)}`).join(" -> ")}${gaugeMissing}`,
      );
    }
  }

  if (data.biggestSupplyChange) {
    const { symbol, changeUsd, currentMcap, quantityEvidence } = data.biggestSupplyChange;
    const direction = changeUsd >= 0 ? "increase" : "decrease";
    const quantity = quantityEvidence
      ? ` (${(quantityEvidence.current.quantity - quantityEvidence.weekAgo.quantity).toLocaleString("en-US")} tokens at ${formatCurrency(quantityEvidence.valuationPriceUsd)} per token)`
      : "";
    lines.push(
      `Biggest 7d supply ${direction}: ${symbol} ${changeUsd >= 0 ? "+" : ""}${formatCurrency(changeUsd)}${quantity} (now ${formatCurrency(currentMcap)} market cap)`,
    );
    if (data.historicalContext?.supplyMoverContext) {
      const context = data.historicalContext.supplyMoverContext;
      const athPct = ((Math.abs(currentMcap - context.allTimeHighMcap) / context.allTimeHighMcap) * 100).toFixed(0);
      const comparison = currentMcap === context.allTimeHighMcap
        ? "at"
        : `${athPct}% ${currentMcap < context.allTimeHighMcap ? "below" : "above"}`;
      const athDate = new Date(context.allTimeHighDate * 1000).toISOString().slice(0, 10);
      lines.push(
        `Context: ${symbol}'s largest single-week change was ${formatCurrency(context.largestWeeklyChange)} (${context.largestWeeklyChangeDaysAgo} days ago). Current mcap is ${comparison} ATH (${formatCurrency(context.allTimeHighMcap)} on ${athDate}).`,
      );
    }
  }

  if (data.chainSupplyRotation && data.chainSupplyRotation.length > 0) {
    lines.push("", "7-day Chain Supply Rotation (paired 7d cohort):");
    for (const chain of data.chainSupplyRotation) {
      const pct = chain.change7dPct != null ? ` (${chain.change7dPct >= 0 ? "+" : ""}${round1(chain.change7dPct)}%)` : "";
      const movers = chain.topMovers?.length
        ? ` | movers: ${chain.topMovers.map((mover) => `${mover.symbol} ${mover.change7dUsd >= 0 ? "+" : ""}${formatCurrency(mover.change7dUsd)}`).join(", ")}`
        : "";
      lines.push(
        `  ${chain.chainId}: ${chain.change7dUsd >= 0 ? "+" : ""}${formatCurrency(chain.change7dUsd)}${pct} (now ${formatCurrency(chain.currentMcapUsd)})${movers}`,
      );
    }
  }

  if (data.blacklistActivity && data.blacklistActivity.eventCount > 0 && data.blacklistActivity.editorialEligible !== false) {
    const {
      eventCount,
      totalAmountUsd,
      topEvents,
      freezeCount,
      destroyCount,
      freezeAmountUsd,
      destroyAmountUsd,
      freezeUnpricedCount,
      destroyUnpricedCount,
      byIssuerChain,
      median30dAmountUsd,
      median30dEventCount,
    } = data.blacklistActivity;
    const unpricedEventCount = data.blacklistActivity.unpricedEventCount ?? 0;
    const formatBucketAmount = (amountUsd: number | undefined, count: number | undefined, unpriced: number | undefined): string => {
      if (amountUsd == null) return "";
      if (unpriced != null && unpriced > 0) {
        if (count != null && unpriced >= count) return " (amount unknown)";
        return ` (at least ${formatCurrency(amountUsd)}; ${unpriced} unpriced)`;
      }
      return ` (${formatCurrency(amountUsd)})`;
    };
    const affected =
      unpricedEventCount > 0
        ? `at least ${formatCurrency(totalAmountUsd)} affected (${unpricedEventCount} event(s) with unknown amount)`
        : `${formatCurrency(totalAmountUsd)} affected`;
    lines.push("", `Blacklist activity (rolling last 24h): ${eventCount} events, ${affected}`);
    if (freezeCount != null || destroyCount != null) {
      const freezePart = `${freezeCount == null ? "unknown" : freezeCount} freezes${formatBucketAmount(freezeAmountUsd, freezeCount, freezeUnpricedCount)}`;
      const destroyPart = `${destroyCount == null ? "unknown" : destroyCount} destroys${formatBucketAmount(destroyAmountUsd, destroyCount, destroyUnpricedCount)}`;
      lines.push(`  Split: ${freezePart}; ${destroyPart}`);
    }
    if (median30dAmountUsd != null || median30dEventCount != null) {
      const medianParts: string[] = [];
      if (median30dAmountUsd != null) medianParts.push(`${formatCurrency(median30dAmountUsd)} daily amount`);
      if (median30dEventCount != null) medianParts.push(`${round1(median30dEventCount)} daily events`);
      lines.push(`  30d daily median: ${medianParts.join(", ")}`);
    }
    if (byIssuerChain && byIssuerChain.length > 0) {
      lines.push("  By issuer/chain:");
      for (const bucket of byIssuerChain) {
        const bucketAmount = bucket.unpricedEventCount && bucket.unpricedEventCount >= bucket.eventCount
          ? "amount unknown"
          : bucket.unpricedEventCount
            ? `at least ${formatCurrency(bucket.amountUsd)} (${bucket.unpricedEventCount} unpriced)`
            : formatCurrency(bucket.amountUsd);
        lines.push(
          `    ${bucket.symbol} on ${bucket.chain}: ${bucket.eventCount} events (${bucket.freezeCount} freezes, ${bucket.destroyCount} destroys), ${bucketAmount}`,
        );
      }
    }
    for (const event of topEvents) {
      const amount = event.amountUsd == null ? "amount unknown" : formatCurrency(event.amountUsd);
      lines.push(`  ${event.symbol} on ${event.chain}: ${event.type} (${amount})`);
    }
  }

  if (data.supplyVelocity && data.supplyVelocity.length > 0) {
    lines.push("", "Supply velocity (1d vs 7d):");
    for (const velocity of data.supplyVelocity) {
      const day1 = `${velocity.change1d >= 0 ? "+" : ""}${formatCurrency(velocity.change1d)} 1d`;
      const day7 = `${velocity.change7d >= 0 ? "+" : ""}${formatCurrency(velocity.change7d)} 7d`;
      const valuation = velocity.quantityEvidence
        ? ` | token-count changes valued at ${formatCurrency(velocity.quantityEvidence.valuationPriceUsd)} per token` : "";
      lines.push(`  ${velocity.coin} | ${day1} vs ${day7} | ${velocity.signal}${valuation}`);
    }
  }

  if (data.mintBurnFlows) {
    const {
      gaugeScore,
      gaugeBand,
      classificationReason,
      classificationSource,
      flightToQuality,
      scoredShareOfMarketPct,
      usdtOutsideGauge,
      topContributors,
      topPressure,
    } = data.mintBurnFlows;
    lines.push("", "Mint/Burn Flows (24h on-chain):");
    const scoredShare = scoredShareOfMarketPct != null && Number.isFinite(scoredShareOfMarketPct)
      ? ` (${round1(scoredShareOfMarketPct)}% of core mcap scored)`
      : "";
    lines.push(`  Bank Run Gauge: ${round1(gaugeScore)} [${gaugeBand}]${scoredShare}`);
    if (usdtOutsideGauge) {
      lines.push("  Cohort note: USDT sits outside the scored Bank Run Gauge cohort.");
    }
    if (classificationSource === "unavailable") {
      lines.push(`  Flight-to-Quality: unavailable${classificationReason ? ` (${classificationReason})` : ""}`);
    } else if (flightToQuality.active) {
      lines.push(
        `  Flight-to-Quality: ACTIVE, ${formatCurrency(flightToQuality.safeNetUsd)} into safe havens, ${formatCurrency(flightToQuality.riskyNetUsd)} out of risky coins`,
      );
    }
    if (topContributors && topContributors.length > 0) {
      lines.push("  Exact Bank Run Gauge point contributors (intensity × scored weight):");
      for (const contributor of topContributors) {
        const signedPts = `${contributor.contributionPts >= 0 ? "+" : ""}${round1(contributor.contributionPts)} pts`;
        lines.push(`    ${contributor.symbol}: ${signedPts} (net ${formatCurrency(contributor.net24hUsd)} over 24h)`);
      }
    }
    if (topPressure.length > 0) {
      lines.push("  Top pressure shifts vs recent baseline:");
      for (const pressure of topPressure) {
        const baselineLabel = pressure.baselineDataDays != null && Number.isFinite(pressure.baselineDataDays)
          ? `${Math.round(pressure.baselineDataDays)}d daily avg`
          : "baseline daily avg";
        const pace = pressure.baselineMultiple != null && Number.isFinite(pressure.baselineMultiple)
          ? `, gross flow ${round1(pressure.baselineMultiple)}x ${baselineLabel}`
          : "";
        lines.push(
          `    ${pressure.symbol}: ${Math.round(pressure.intensity)} (net ${formatCurrency(pressure.net24hUsd)} over 24h${pace}); ${digestGaugeWeightFact(pressure.gaugeWeightShare, pressure.gaugeContributionPts)}`,
        );
      }
    }
    if (data.mintBurnFlows.topChains && data.mintBurnFlows.topChains.length > 0) {
      lines.push("  Top chains by net flow:");
      for (const chain of data.mintBurnFlows.topChains) {
        lines.push(`    ${chain.chainId}: ${chain.netUsd >= 0 ? "+" : ""}${formatCurrency(chain.netUsd)} net`);
      }
    }
  }

  if (data.dewsStress) {
    const { bandCounts, yesterdayBandCounts, bandChanges, elevatedCoins, alertPlusMcapUsd, alertPlusSupplyCoverage, bandChangeCount, bandChangeCoverage } = data.dewsStress;
    lines.push("", "DEWS Stress Signals:");
    const versusYesterday =
      yesterdayBandCounts == null
        ? "unavailable"
        : `${yesterdayBandCounts.calm}/${yesterdayBandCounts.watch}/${yesterdayBandCounts.alert}/${yesterdayBandCounts.warning}/${yesterdayBandCounts.danger}`;
    lines.push(
      `  Band distribution: ${bandCounts.calm} CALM, ${bandCounts.watch} WATCH, ${bandCounts.alert} ALERT, ${bandCounts.warning} WARNING, ${bandCounts.danger} DANGER (vs yesterday: ${versusYesterday})`,
    );
    const uncompared = bandChangeCoverage?.unavailableCount ?? 0;
    lines.push(`  ${bandChangeCount != null && uncompared > 0 ? "Partial" : "Full"} band-change count (last 24h): ${bandChangeCount == null ? "unavailable" : `${bandChangeCount}${uncompared > 0 ? ` (coins without a reading 24h earlier: ${uncompared})` : ""}`}`);
    lines.push(alertPlusMcapUsd == null || !alertPlusSupplyCoverage
      ? "  Full ALERT+ supply: unavailable (full census missing)"
      : `  ALERT+ ${alertPlusSupplyCoverage.complete ? "supply" : "known supply subtotal"}: ${formatCurrency(alertPlusMcapUsd)} (${alertPlusSupplyCoverage.observedCount} observed, ${alertPlusSupplyCoverage.unavailableCount} unavailable)`);
    if (bandChanges.length > 0) {
      lines.push("  Top band changes (presentation only, last 24h):");
      for (const change of bandChanges) {
        lines.push(
          `    ${change.symbol}: ${change.from} -> ${change.to} (score ${change.score}, driven by ${change.topDriver})`,
        );
      }
    }
    if (elevatedCoins.length > 0) {
      lines.push("  Top elevated coins (presentation only, ALERT+):");
      for (const coin of elevatedCoins) {
        const driverStr = coin.topSignals?.length
          ? `driven by ${coin.topSignals.map((signal) => `${signal.name}=${signal.value}`).join(", ")}`
          : "";
        lines.push(
          `    ${coin.symbol} | ${coin.band} score ${coin.score} | ${formatCurrency(coin.mcapUsd)} mcap | ${driverStr}`,
        );
      }
    }
  }

  pushDailySafetyDeskLines(lines, data);

  if (data.safetyScores && data.safetyScores.model === "v9" && data.safetyScores.mentionedCoins.length > 0) {
    const { provenance } = data.safetyScores;
    lines.push(
      "",
      `Safety Scores (V9, methodology=${provenance.methodologyVersion}, build=${provenance.evaluationBuildDigest}, generation=${provenance.publicationGenerationId}):`,
    );
    for (const coin of data.safetyScores.mentionedCoins) {
      const cap = coin.bindingCap
        ? ` | binding cap=${coin.bindingCap.kind} <=${coin.bindingCap.limit} (${coin.bindingCap.reason})`
        : "";
      const reasons = coin.reasonCodes.length > 0 ? ` | reasons=${coin.reasonCodes.join(",")}` : "";
      lines.push(
        `  ${coin.symbol}: ${coin.grade} (${coin.score ?? "NR"}) | backing=${coin.pillars.backing.score}, exit=${coin.pillars.exit.score}, control=${coin.pillars.control.score}${cap}${reasons}`,
      );
    }
  }

  if (data.yieldAnomalies && data.yieldAnomalies.length > 0) {
    lines.push("", "Yield Anomalies:");
    for (const anomaly of data.yieldAnomalies) {
      const venue = anomaly.yieldSource ? ` | venue ${anomaly.yieldSource}` : "";
      const sourceTvl = anomaly.sourceTvlUsd != null ? ` | TVL ${formatCurrency(anomaly.sourceTvlUsd)}` : " | venue TVL unavailable";
      const split = anomaly.apyBase != null || anomaly.apyReward != null
        ? ` | base ${anomaly.apyBase != null ? `${round1(anomaly.apyBase)}%` : "n/a"} / reward ${anomaly.apyReward != null ? `${round1(anomaly.apyReward)}%` : "n/a"}`
        : "";
      const excess = anomaly.excessYield != null ? ` | excess ${round1(anomaly.excessYield)}%` : "";
      lines.push(
        `  ${anomaly.symbol} | ${round1(anomaly.currentApy)}% APY (${anomaly.apy7d != null ? `7d ${round1(anomaly.apy7d)}%, ` : ""}30d ${round1(anomaly.apy30d)}%)${venue}${sourceTvl}${split}${excess} | ${formatCurrency(anomaly.mcapUsd)} mcap | ${anomaly.warnings.join(", ")}`,
      );
    }
  }

  if (data.liquidityShifts && data.liquidityShifts.length > 0) {
    lines.push("", "DEX Liquidity Shifts (day-over-day):");
    lines.push(
      "  TVL Depth is a log-scale component at 30% weight, so large TVL moves compress into small",
      "  composite moves by design. `tvl-implies` is the composite move the TVL change alone accounts for.",
      "  Never frame a score that moved close to `tvl-implies` as the score failing to react.",
      "  A shift marked UNVERIFIED shed enough TVL in one day that a partial pool snapshot is as likely",
      "  as a real drain. Do not state its TVL figures as fact anywhere in the digest, lead or body,",
      "  unless an Editorial Candidate shows independent corroboration for that coin.",
    );
    for (const shift of data.liquidityShifts) {
      const dir = shift.scoreDelta > 0 ? "+" : "";
      const tvlMove = shift.tvlChangePct != null ? ` (${(shift.tvlChangePct * 100).toFixed(1)}%)` : "";
      const implied =
        shift.expectedScoreDeltaFromTvl != null
          ? `, tvl-implies ${shift.expectedScoreDeltaFromTvl > 0 ? "+" : ""}${shift.expectedScoreDeltaFromTvl.toFixed(1)} pts`
          : "";
      const unverified =
        shift.tvlChangePct != null && shift.tvlChangePct <= -UNCORROBORATED_TVL_DROP_RATIO ? " | UNVERIFIED" : "";
      lines.push(
        `  ${shift.symbol} | score ${shift.previousScore} -> ${shift.currentScore} (${dir}${shift.scoreDelta}${implied}) | ${formatCurrency(shift.mcapUsd)} mcap | TVL ${formatCurrency(shift.previousTvl)} -> ${formatCurrency(shift.currentTvl)}${tvlMove} | coverage ${shift.coverageClass}${unverified}`,
      );
    }
  }

  if (data.resolvedDepegs && data.resolvedDepegs.length > 0) {
    lines.push("", "Recently resolved depegs:");
    for (const resolved of data.resolvedDepegs) {
      lines.push(
        `  ${resolved.symbol} | ${resolved.peakBps} bps peak, ${resolved.durationHours}h duration | ${formatCurrency(resolved.mcapUsd)} mcap | recovered`,
      );
    }
  }

  const metaLines: string[] = [];
  const rawFallbacks: string[] = [];
  for (let i = 0; i < recentMeta.length; i++) {
    const entry = recentMeta[i];
    const meta = entry.meta;
    if (meta && Object.keys(meta).some((key) => key !== "editorialStyleVersion" && key !== "editorialStyleHash")) {
      const safeTitle = entry.title ? sanitizeLegacyHistoryText(entry.title) : "Untitled";
      metaLines.push(
        `  Day ${i + 1}: "${safeTitle}" | lead: ${meta.lead ?? "unknown"}, tone: ${meta.tone ?? "unknown"}, coins: ${(meta.coins ?? []).join(", ") || "none"}`,
      );
    } else if (entry.rawText) {
      rawFallbacks.push(`- "${sanitizeLegacyHistoryText(entry.rawText)}"`);
    }
  }
  if (metaLines.length > 0) {
    lines.push("", "Recent digest angles (do not re-lead an unchanged story; re-leading is allowed on escalation or reversal):", ...metaLines);
  }
  if (rawFallbacks.length > 0) {
    lines.push("", "RECENT DIGESTS: do NOT reuse phrasing, metaphors, or structure:", ...rawFallbacks);
  }

  return lines.join("\n");
}

export function buildSafetyMapCensusLines(
  capture: DigestSafetyMapCapture | undefined,
  safetyContext: DigestSafetyContext | undefined,
): string[] {
  if (safetyContext?.status !== "available") return [];
  const parsed = DigestSafetyMapCaptureSchema.safeParse(capture);
  if (!parsed.success || parsed.data.manifest.mapSummary.totalMcapUsd <= 0) return [];
  const map = parsed.data;
  const summary = map.manifest.mapSummary;
  const freshness = map.freshness === "current"
    ? `current; depicts ${map.manifest.date} UTC`
    : `carried-forward, age ${map.ageDays} day${map.ageDays === 1 ? "" : "s"}; depicts ${map.manifest.date} UTC`;
  const lines = [
    `  Safety Map census (${freshness}): ${formatCurrency(summary.totalMcapUsd, 1)} known mapped supply subtotal across ${summary.gradedCount} graded coins; ${summary.notRatedCount} not rated. Supply coverage: ${summary.supplyCoverage ? `${summary.supplyCoverage.observedCount} observed, ${summary.supplyCoverage.unavailableCount} unavailable` : "unverified legacy census"}.`,
  ];
  for (const tierName of ["A", "B", "C", "D", "F"] as const) {
    const tier = summary.tiers.find((candidate) => candidate.tier === tierName);
    if (!tier) return [];
    const leaders = tier.leaders.length > 0
      ? tier.leaders.map((leader) => `${leader.symbol} (${leader.score})`).join(", ")
      : "none listed";
    lines.push(
      `    ${tier.tier} tier: ${tier.count} coins, ${tier.sharePct.toFixed(1)}% of known mapped supply; leaders: ${leaders}.`,
    );
  }
  lines.push(
    "  Census rule: quote tier statistics only from this injected block; do not calculate or infer other tier figures. This census is stock, while grade movers are flow and the only evidence of tier crossings.",
  );
  return lines;
}

function pushDailySafetyDeskLines(lines: string[], data: DigestInputData): void {
  const censusLines = buildSafetyMapCensusLines(data.safetyMap, data.safetyContext);
  const transitions = data.safetyContext?.status === "available"
    ? (data.gradeTransitions ?? []).filter((transition) => transition.model === "v9")
    : [];
  // A failed 48h drain persists explicit incomplete accounting; it is not an
  // observed empty census and must not be rendered as "none recorded".
  const accounting = data.safetyContext?.status === "available" ? data.gradeTransitionAccounting : undefined;
  if (censusLines.length === 0 && transitions.length === 0 && accounting?.complete !== false) return;
  lines.push("", "Safety desk:", ...censusLines);
  if (transitions.length === 0) {
    if (accounting?.complete === false) {
      lines.push(`  Grade movers (last 48h): unavailable (${accounting.reason}). Do not infer tier crossings from the census.`);
    } else {
      lines.push("  Grade movers (last 48h): none recorded. Do not infer tier crossings from the census.");
    }
    return;
  }
  lines.push("  Grade movers (last 48h; sole per-coin mover source):");
  for (const transition of transitions) {
    const pillars = transition.currentPillars;
    const cap = transition.bindingCap
      ? ` | binding cap=${transition.bindingCap.kind} <=${transition.bindingCap.limit} (${transition.bindingCap.reason})`
      : "";
    const reasons = transition.reasonCodes.length > 0
      ? ` | reasons=${transition.reasonCodes.join(",")}`
      : "";
    lines.push(
      `    ${transition.symbol} | V9 ${transition.fromGrade} (${transition.fromScore ?? "NR"}) -> ${transition.toGrade} (${transition.toScore ?? "NR"}) | ${formatCurrency(transition.mcapUsd)} mcap | backing=${pillars.backing.score}, exit=${pillars.exit.score}, control=${pillars.control.score}${cap}${reasons}`,
    );
  }
}

function pushLeadRequirementLines(
  lines: string[],
  leadRequirements?: readonly {
    candidateIds: readonly string[];
    severity: "hard" | "soft";
    reason: string;
    mentionTokens?: readonly string[];
  }[],
): void {
  const hasHardLead = (leadRequirements ?? []).some(
    (requirement) => requirement.severity === "hard" && requirement.candidateIds.length > 0,
  );
  for (const requirement of leadRequirements ?? []) {
    if (requirement.severity === "hard" && requirement.candidateIds.length > 0) {
      lines.push(
        "",
        `REQUIRED LEAD TODAY: ${requirement.candidateIds.join(", ")}; ${requirement.reason}.`,
        "Declare this candidate id as meta.leadSignalId and open with its story in the title or first paragraph. This overrides variety preferences for the lead only.",
      );
    } else if (requirement.mentionTokens && requirement.mentionTokens.length > 0) {
      lines.push(
        "",
        `REQUIRED MENTION (not the lead): ${requirement.mentionTokens.join(", ")}; ${requirement.reason}.`,
        hasHardLead
          ? "Cover it in at most one sentence; do NOT lead with it."
          : "Cover it in at most one sentence; do NOT lead with it. Choose today's lead from the other top candidates.",
      );
    }
  }
}

function pushCauseContextLines(lines: string[], data: DigestInputData): void {
  if (!data.causeContext || data.causeContext.length === 0) return;
  lines.push("", "CAUSE CONTEXT (curated, primary-sourced; cite when covering the coin):");
  for (const entry of data.causeContext) {
    lines.push(`  ${entry.symbol} | ${entry.date} | ${entry.kind} | ${entry.label}`);
  }
  lines.push("  When a cause is documented here, the first mention of that coin should carry it; never invent causes beyond this list.");
}

function pushOngoingStoryLines(
  lines: string[],
  data: DigestInputData,
  recentLeadSignalIds?: readonly (string | null | undefined)[],
): void {
  if (!recentLeadSignalIds || recentLeadSignalIds.length === 0) return;
  const streakEntries: string[] = [];
  for (const depeg of data.topDepegs) {
    const candidateId = activeDepegEditorialCandidateId(depeg);
    const streak = computeLeadStreak(recentLeadSignalIds, candidateId);
    if (streak.inWindow === 0) continue;
    const severityBps = depeg.currentBps ?? depeg.bps;
    streakEntries.push(
      `  ${depeg.symbol}: led ${streak.consecutive} consecutive edition${streak.consecutive === 1 ? "" : "s"} (${streak.inWindow} of the last 7); ${depeg.currentBps == null ? "historical peak" : "now"} ${Math.abs(severityBps)} bps, day ${Math.round((depeg.ageHours ?? 0) / 24)}`,
    );
  }
  if (streakEntries.length === 0) return;
  lines.push(
    "",
    "ONGOING STORIES (lead-streak ledger; the reader has already seen these as headlines):",
    ...streakEntries,
    "  Do not re-lead an unchanged ongoing story. Day-counting is not news; only a material change re-qualifies it.",
  );
}
