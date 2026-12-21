import { comparableDepegs, describeDigestDepeg } from "./digest-evidence";
import type {
  DigestEditorialCandidate,
  DigestEditorialCandidateArtifactRisk,
  DigestEditorialCandidateConfidence,
  DigestEditorialCandidateKind,
  DigestEditorialCandidateNovelty,
  DigestInputData,
  DigestRedemptionBackstopContext,
  DigestStoryCluster,
} from "@shared/types/digest";
import { formatCurrency } from "@shared/lib/format";
import { round1 } from "@shared/lib/math";
import { THREAT_BAND_ORDER } from "@shared/lib/classification";
import {
  getDepegEditorialImpactScore,
  getDepegMarketImpactScore,
  isCriticalDepegRisk,
} from "@shared/lib/digest-risk";
import { UNCORROBORATED_TVL_DROP_RATIO } from "@shared/lib/digest-liquidity-admission";
import { digestGaugeWeightFact, isMaterialDigestGaugeShare } from "@shared/lib/digest-mint-burn-admission";

const BAND_RANK: Record<string, number> = THREAT_BAND_ORDER;
const MINT_BURN_PRESSURE_IMPACT_CAP = 200;
const GAUGE_SHIFT_SWING_PTS = 15;
const GAUGE_SHIFT_LEVEL_THRESHOLD = 20;
const PSI_MATERIAL_DAILY_MOVE = 1.5;
const CHAIN_ROTATION_MACRO_MIN_USD = 50_000_000;

interface CoinIdentity {
  stablecoinId?: string;
  symbol: string;
}

function sameCoin(a: CoinIdentity, b: CoinIdentity): boolean {
  if (a.stablecoinId && b.stablecoinId) return a.stablecoinId === b.stablecoinId;
  return a.symbol.toUpperCase() === b.symbol.toUpperCase();
}

function candidateId(kind: DigestEditorialCandidateKind, parts: string[]): string {
  return [kind, ...parts]
    .join(":")
    .toLowerCase()
    .replace(/[^a-z0-9:.-]+/g, "-")
    .replace(/-+/g, "-");
}

export function activeDepegEditorialCandidateId(
  depeg: DigestInputData["topDepegs"][number],
): string {
  // Candidate IDs are persisted in digest metadata and lead history. They
  // identify the active coin-level policy signal, not the underlying event;
  // weekly event deduplication keeps its separate startedAt-based identity.
  return candidateId("depeg", [
    depeg.stablecoinId ?? depeg.symbol,
    "active",
  ]);
}

export function resolvedDepegEditorialCandidateId(
  depeg: NonNullable<DigestInputData["resolvedDepegs"]>[number],
): string {
  return candidateId("resolved-depeg", [
    depeg.stablecoinId ?? depeg.symbol,
    String(depeg.startedAt ?? depeg.peakBps),
  ]);
}

function addCandidate(
  candidates: DigestEditorialCandidate[],
  candidate: DigestEditorialCandidate,
): void {
  candidates.push({
    ...candidate,
    impactScore: Math.max(0, round1(candidate.impactScore)),
    symbols: [...new Set(candidate.symbols.map((symbol) => symbol.toUpperCase()))].slice(0, 4),
    headlineFacts: candidate.headlineFacts.filter(Boolean).slice(0, 4),
  });
}

function artifactRiskForSuppression(
  suppressReason: string | undefined,
  fallback: DigestEditorialCandidateArtifactRisk,
): DigestEditorialCandidateArtifactRisk {
  return suppressReason ? "high" : fallback;
}

function confidenceForData(
  degradedSources: readonly string[] | undefined,
  relevantSource: string,
): DigestEditorialCandidateConfidence {
  return degradedSources?.some((source) => source.includes(relevantSource)) ? "medium" : "high";
}

function sign(value: number): string {
  return value >= 0 ? "+" : "";
}

function depegSeverityBps(depeg: DigestInputData["topDepegs"][number]): number {
  return depeg.currentBps ?? depeg.bps;
}

function activeDepegNovelty(
  depeg: DigestInputData["topDepegs"][number],
  data: DigestInputData,
  previousData: DigestInputData | null,
): DigestEditorialCandidate["novelty"] {
  if (depeg.suppressReason) return "chronic";
  if (depeg.ageHours != null && depeg.ageHours <= 24) return "new";
  const previous = (previousData?.topDepegs ?? []).find((entry) =>
    sameCoin(
      { stablecoinId: depeg.stablecoinId, symbol: depeg.symbol },
      { stablecoinId: entry.stablecoinId, symbol: entry.symbol },
    ),
  );
  // Without a prior observation to diff against, a multi-day depeg is a
  // standing condition, not a developing story.
  if (!previous || !previousData || !comparableDepegs(depeg, previous, data, previousData)) return "chronic";
  const delta = Math.abs(depegSeverityBps(depeg)) - Math.abs(depegSeverityBps(previous));
  if (delta >= 100) return "worsening";
  if (delta <= -100) return "improving";
  return depeg.ageHours != null && depeg.ageHours >= 72 ? "chronic" : "recurring";
}

function addActiveDepegCandidates(
  candidates: DigestEditorialCandidate[],
  data: DigestInputData,
  previousData: DigestInputData | null,
): void {
  for (const depeg of data.topDepegs ?? []) {
    const severityBps = depegSeverityBps(depeg);
    const marketImpactScore = depeg.impactScore ?? getDepegMarketImpactScore(severityBps, depeg.mcapUsd);
    const impactScore = getDepegEditorialImpactScore(severityBps, depeg.mcapUsd);
    const isCritical = isCriticalDepegRisk({ bps: severityBps, mcapUsd: depeg.mcapUsd });
    const age = depeg.ageHours != null ? `${depeg.ageHours}h old` : "age unknown";
    const { severity, historicalPeak } = describeDigestDepeg(depeg);
    addCandidate(candidates, {
      id: activeDepegEditorialCandidateId(depeg),
      kind: "depeg",
      ...(depeg.stablecoinId ? { stablecoinId: depeg.stablecoinId } : {}),
      title: `${depeg.symbol} active ${severity}`,
      symbols: [depeg.symbol],
      impactScore,
      novelty: activeDepegNovelty(depeg, data, previousData),
      confidence: depeg.severityBasis === "peak-fallback" ? "medium" : "high",
      artifactRisk: artifactRiskForSuppression(depeg.suppressReason, depeg.mcapUsd < 50_000_000 ? "medium" : "low"),
      headlineFacts: [
        severity,
        depeg.currentPriceUsd != null ? `current price $${depeg.currentPriceUsd.toFixed(3)}` : "",
        historicalPeak ? `peak was ${historicalPeak}` : "",
        `${formatCurrency(depeg.mcapUsd)} market cap`,
        `${age}`,
        `market impact score ${marketImpactScore}`,
        isCritical ? "critical depeg override threshold met" : "",
      ],
      whyItMatters: "Active peg stress matters when deviation and market cap combine into real holder exposure.",
      ...(depeg.suppressReason ? { suppressReason: depeg.suppressReason } : {}),
    });
  }
}

function addResolvedDepegCandidates(candidates: DigestEditorialCandidate[], data: DigestInputData): void {
  for (const depeg of data.resolvedDepegs ?? []) {
    const impactScore = depeg.impactScore ?? getDepegMarketImpactScore(depeg.peakBps, depeg.mcapUsd);
    addCandidate(candidates, {
      id: resolvedDepegEditorialCandidateId(depeg),
      kind: "resolved-depeg",
      ...(depeg.stablecoinId ? { stablecoinId: depeg.stablecoinId } : {}),
      title: `${depeg.symbol} recovered from ${depeg.peakBps} bps`,
      symbols: [depeg.symbol],
      impactScore,
      novelty: "improving",
      confidence: "high",
      artifactRisk: depeg.durationHours <= 0 ? "medium" : "low",
      headlineFacts: [
        `${depeg.peakBps} bps peak`,
        `${formatCurrency(depeg.mcapUsd)} market cap`,
        `${depeg.durationHours}h duration`,
      ],
      whyItMatters: "Fast recovery after a material deviation is useful recovery evidence, not just a scare headline.",
    });
  }
}

function addSupplyCandidates(candidates: DigestEditorialCandidate[], data: DigestInputData): void {
  for (const velocity of data.supplyVelocity ?? []) {
    const impactScore = Math.max(Math.abs(velocity.change1d), Math.abs(velocity.change7d) / 7) / 1_000_000;
    const novelty: DigestEditorialCandidateNovelty = velocity.signal === "reversed"
      ? "reversal"
      : velocity.signal === "decelerating"
        ? "decelerating"
        : "accelerating";
    addCandidate(candidates, {
      id: candidateId("supply", [velocity.stablecoinId ?? velocity.coin, velocity.signal]),
      kind: "supply",
      ...(velocity.stablecoinId ? { stablecoinId: velocity.stablecoinId } : {}),
      title: `${velocity.coin} supply ${velocity.signal}`,
      symbols: [velocity.coin],
      impactScore,
      novelty,
      confidence: confidenceForData(data.degradedSources, "supply"),
      artifactRisk: Math.abs(velocity.change1d) < 5_000_000 ? "medium" : "low",
      headlineFacts: [
        `${sign(velocity.change1d)}${formatCurrency(velocity.change1d)} in 1d`,
        `${sign(velocity.change7d)}${formatCurrency(velocity.change7d)} in 7d`,
        `${velocity.signal}`,
      ],
      whyItMatters: "Supply velocity measures changes in outstanding tokens; investor flows or protocol-internal allocation require separate evidence.",
    });
  }

  if (data.biggestSupplyChange) {
    const mover = data.biggestSupplyChange;
    addCandidate(candidates, {
      id: candidateId("market", [mover.id, "weekly-supply"]),
      kind: "market",
      stablecoinId: mover.id,
      title: `${mover.symbol} is the largest weekly supply mover`,
      symbols: [mover.symbol],
      impactScore: Math.abs(mover.changeUsd) / 1_000_000,
      novelty: "structural",
      confidence: "high",
      artifactRisk: Math.abs(mover.changeUsd) < 10_000_000 ? "medium" : "low",
      headlineFacts: [
        `${sign(mover.changeUsd)}${formatCurrency(mover.changeUsd)} in 7d`,
        `${formatCurrency(mover.currentMcap)} current market cap`,
      ],
      whyItMatters: "The largest weekly mover identifies a token-supply change, not necessarily a change in protocol assets or investor capital.",
    });
  }
}

function addMintBurnCandidates(
  candidates: DigestEditorialCandidate[],
  data: DigestInputData,
  previousData: DigestInputData | null,
): void {
  const flows = data.mintBurnFlows;
  if (!flows) return;

  if (flows.flightToQuality.active) {
    addCandidate(candidates, {
      id: candidateId("mint-burn", ["flight-to-quality"]),
      kind: "mint-burn",
      title: "Flight-to-quality is active",
      symbols: (flows.topPressure ?? []).map((pressure) => pressure.symbol),
      impactScore: (Math.abs(flows.flightToQuality.safeNetUsd) + Math.abs(flows.flightToQuality.riskyNetUsd)) / 1_000_000,
      novelty: "new",
      confidence: "high",
      artifactRisk: "low",
      headlineFacts: [
        `${formatCurrency(flows.flightToQuality.safeNetUsd)} into safe havens`,
        `${formatCurrency(flows.flightToQuality.riskyNetUsd)} out of risky coins`,
        `Bank Run Gauge ${round1(flows.gaugeScore)} [${flows.gaugeBand}]`,
      ],
      whyItMatters: "Flow rotation reveals holder preference before market-cap totals fully settle.",
    });
  }

  const previousFlows = previousData?.mintBurnFlows;
  const gaugeDelta = previousFlows != null ? flows.gaugeScore - previousFlows.gaugeScore : null;
  const bandCrossed = previousFlows != null && previousFlows.gaugeBand !== flows.gaugeBand;
  const largeSwing = gaugeDelta != null && Math.abs(gaugeDelta) >= GAUGE_SHIFT_SWING_PTS;
  const extremeLevel = flows.gaugeScore <= -GAUGE_SHIFT_LEVEL_THRESHOLD || flows.gaugeScore >= GAUGE_SHIFT_LEVEL_THRESHOLD;
  if (bandCrossed || largeSwing || extremeLevel) {
    const contributorSymbols = (flows.topContributors ?? []).slice(0, 3).map((entry) => entry.symbol);
    const title = bandCrossed
      ? `Bank Run Gauge moved ${previousFlows.gaugeBand} to ${flows.gaugeBand}`
      : largeSwing
        ? `Bank Run Gauge swung ${sign(gaugeDelta!)}${round1(gaugeDelta!)} pts to ${round1(flows.gaugeScore)} [${flows.gaugeBand}]`
        : `Bank Run Gauge reads ${round1(flows.gaugeScore)} [${flows.gaugeBand}]`;
    const novelty: DigestEditorialCandidateNovelty = bandCrossed || largeSwing
      ? (gaugeDelta != null && gaugeDelta < 0 ? "worsening" : "improving")
      : (flows.gaugeScore <= -GAUGE_SHIFT_LEVEL_THRESHOLD ? "worsening" : "accelerating");
    const contributorSummary = flows.topContributors?.length
      ? `top contributors: ${flows.topContributors.slice(0, 3).map((entry) => `${entry.symbol} ${sign(entry.contributionPts)}${round1(entry.contributionPts)} pts`).join(", ")}`
      : "";
    addCandidate(candidates, {
      id: candidateId("mint-burn", ["gauge-shift"]),
      kind: "mint-burn",
      title,
      symbols: contributorSymbols,
      impactScore: Math.min(
        150,
        Math.abs(flows.gaugeScore) * 1.5 + (gaugeDelta != null ? Math.abs(gaugeDelta) * 2 : 0) + (bandCrossed ? 25 : 0),
      ),
      novelty,
      confidence: confidenceForData(data.degradedSources, "mint-burn"),
      artifactRisk: "low",
      headlineFacts: [
        `Bank Run Gauge ${round1(flows.gaugeScore)} [${flows.gaugeBand}]`,
        previousFlows ? `vs ${round1(previousFlows.gaugeScore)} [${previousFlows.gaugeBand}] yesterday (${sign(gaugeDelta!)}${round1(gaugeDelta!)} pts)` : "",
        contributorSummary,
        flows.usdtOutsideGauge ? "USDT sits outside the scored gauge cohort" : "",
      ],
      whyItMatters: "Broad Bank Run Gauge shifts measure market-wide redemption versus issuance pressure across the scored cohort.",
    });
  }

  for (const pressure of flows.topPressure ?? []) {
    const impactScore = Math.min(
      MINT_BURN_PRESSURE_IMPACT_CAP,
      (Math.abs(pressure.net24hUsd) / 1_000_000) * (Math.abs(pressure.intensity) / 100) * 0.5,
    );
    const baselineLabel = pressure.baselineDataDays != null && Number.isFinite(pressure.baselineDataDays)
      ? `${Math.round(pressure.baselineDataDays)}d daily avg`
      : "baseline daily avg";
    const paceFact = pressure.baselineMultiple != null && Number.isFinite(pressure.baselineMultiple)
      ? `gross flow ${round1(pressure.baselineMultiple)}x ${baselineLabel}`
      : `intensity ${Math.round(pressure.intensity)}`;
    addCandidate(candidates, {
      id: candidateId("mint-burn", [pressure.stablecoinId ?? pressure.symbol, "pressure"]),
      kind: "mint-burn",
      ...(pressure.stablecoinId ? { stablecoinId: pressure.stablecoinId } : {}),
      title: `${pressure.symbol} mint/burn pressure shifted`,
      symbols: [pressure.symbol],
      impactScore,
      novelty: pressure.intensity < 0 ? "worsening" : "accelerating",
      confidence: "high",
      artifactRisk: Math.abs(pressure.net24hUsd) < 5_000_000 ? "medium" : "low",
      headlineFacts: [
        paceFact,
        `net ${formatCurrency(pressure.net24hUsd)} over 24h`,
        digestGaugeWeightFact(pressure.gaugeWeightShare, pressure.gaugeContributionPts),
        ...(isMaterialDigestGaugeShare(pressure.gaugeWeightShare)
          ? [`Bank Run Gauge ${round1(flows.gaugeScore)} [${flows.gaugeBand}]`] : []),
      ],
      whyItMatters: "A large flow shift against the recent baseline can flag changing holder behavior.",
    });
  }
}

function addDewsCandidates(candidates: DigestEditorialCandidate[], data: DigestInputData): void {
  const dews = data.dewsStress;
  if (!dews) return;

  for (const change of dews.bandChanges ?? []) {
    const fromRank = BAND_RANK[change.from] ?? 0;
    const toRank = BAND_RANK[change.to] ?? 0;
    const worsened = toRank > fromRank;
    const mcapUsd = change.mcapUsd ?? 0;
    addCandidate(candidates, {
      id: candidateId("dews", [change.stablecoinId ?? change.symbol, change.from, change.to]),
      kind: "dews",
      ...(change.stablecoinId ? { stablecoinId: change.stablecoinId } : {}),
      title: `${change.symbol} moved ${change.from} to ${change.to}`,
      symbols: [change.symbol],
      // Per $1B of market cap, matching `getDepegMarketImpactScore`. On the old
      // per-$1M basis a single-rank move on a mega-cap scored ~6,710 and
      // outranked every real peg break on mcap alone — the same arithmetic that
      // handed edition #179's lead to a liquidity artifact. DEWS matters here
      // because its liquidity input reads the same `dex_liquidity` rows, so one
      // partial pool snapshot can move a band and buy the headline.
      impactScore: Math.max(1, Math.abs(toRank - fromRank) * mcapUsd / 1_000_000_000),
      novelty: worsened ? "worsening" : "improving",
      confidence: confidenceForData(data.degradedSources, "dews"),
      artifactRisk: mcapUsd > 0 && mcapUsd < 20_000_000 ? "medium" : "low",
      headlineFacts: [
        `${change.from} -> ${change.to}`,
        `score ${change.score}`,
        `driver: ${change.topDriver}`,
        mcapUsd > 0 ? `${formatCurrency(mcapUsd)} market cap` : "",
      ],
      whyItMatters: "A fresh DEWS band change is usually more editorially useful than a stale elevated score.",
    });
  }

  const elevatedMcap = dews.alertPlusMcapUsd;
  if (elevatedMcap != null && elevatedMcap > 0 && dews.alertPlusSupplyCoverage) {
    addCandidate(candidates, {
      id: candidateId("dews", ["alert-plus-breadth"]),
      kind: "dews",
      title: "ALERT+ stress has material market cap",
      symbols: (dews.elevatedCoins ?? []).map((coin) => coin.symbol),
      // Breadth frames the market; it should not outrank a specific coin's
      // peg break. Same per-$1B basis as every other mcap-scaled candidate.
      impactScore: elevatedMcap / 1_000_000_000,
      novelty: "structural",
      confidence: dews.alertPlusSupplyCoverage.complete ? confidenceForData(data.degradedSources, "dews") : "low",
      artifactRisk: elevatedMcap < 50_000_000 ? "medium" : "low",
      headlineFacts: [
        `${dews.bandCounts.alert} ALERT, ${dews.bandCounts.warning} WARNING, ${dews.bandCounts.danger} DANGER`,
        `${formatCurrency(elevatedMcap)} ALERT+ ${dews.alertPlusSupplyCoverage.complete ? "market cap" : "known supply subtotal (incomplete coverage)"}`,
      ],
      whyItMatters: "Stress breadth matters when elevated coins carry enough size to be more than background noise.",
      ...(elevatedMcap < 50_000_000 ? { suppressReason: "ALERT+ market cap is too small for a lead" } : {}),
    });
  }
}

function yieldCorroboration(data: DigestInputData, target: CoinIdentity): string | undefined {
  if ((data.topDepegs ?? []).some((depeg) =>
    !depeg.suppressReason && sameCoin({ stablecoinId: depeg.stablecoinId, symbol: depeg.symbol }, target),
  )) {
    return "active depeg";
  }
  const pressure = (data.mintBurnFlows?.topPressure ?? []).find((entry) =>
    sameCoin({ stablecoinId: entry.stablecoinId, symbol: entry.symbol }, target),
  );
  if (pressure) return `mint/burn pressure (${formatCurrency(pressure.net24hUsd)} 24h net)`;
  const velocity = (data.supplyVelocity ?? []).find((entry) =>
    sameCoin({ stablecoinId: entry.stablecoinId, symbol: entry.coin }, target),
  );
  if (velocity) return `supply ${velocity.signal}`;
  if (data.biggestSupplyChange && sameCoin({ stablecoinId: data.biggestSupplyChange.id, symbol: data.biggestSupplyChange.symbol }, target)) {
    return "largest weekly supply mover";
  }
  return undefined;
}

function yieldNovelty(
  anomaly: NonNullable<DigestInputData["yieldAnomalies"]>[number],
  previousData: DigestInputData | null,
): DigestEditorialCandidateNovelty {
  const previous = (previousData?.yieldAnomalies ?? []).find((entry) =>
    sameCoin(
      { stablecoinId: anomaly.stablecoinId, symbol: anomaly.symbol },
      { stablecoinId: entry.stablecoinId, symbol: entry.symbol },
    ),
  );
  if (!previous) return "new";
  const apyDelta = Math.abs(anomaly.currentApy - previous.currentApy);
  const sameWarnings = anomaly.warnings.length === previous.warnings.length
    && anomaly.warnings.every((warning) => previous.warnings.includes(warning));
  return apyDelta < 0.5 && sameWarnings ? "chronic" : "recurring";
}

function addRiskCandidates(
  candidates: DigestEditorialCandidate[],
  data: DigestInputData,
  previousData: DigestInputData | null,
): void {
  for (const transition of data.gradeTransitions ?? []) {
    // A not-rated card publishes a null score. Treating that as a zero-point
    // baseline fabricates the delta, direction and impact; without both scores
    // the transition is a neutral grade change with no measured size.
    const scoreDelta = transition.fromScore != null && transition.toScore != null
      ? transition.toScore - transition.fromScore
      : null;
    const downgraded = scoreDelta != null ? scoreDelta < 0 : null;
    addCandidate(candidates, {
      id: candidateId("grade", [transition.symbol, transition.fromGrade, transition.toGrade]),
      kind: "grade",
      title: scoreDelta == null
        ? `${transition.symbol} grade ${transition.fromGrade} -> ${transition.toGrade}`
        : `${transition.symbol} grade ${downgraded ? "fell" : "rose"} to ${transition.toGrade}`,
      symbols: [transition.symbol],
      impactScore: scoreDelta == null ? 0 : Math.abs(scoreDelta) * transition.mcapUsd / 1_000_000_000,
      novelty: scoreDelta == null ? "structural" : downgraded ? "worsening" : "improving",
      confidence: confidenceForData(data.degradedSources, "grade"),
      artifactRisk: transition.mcapUsd < 20_000_000 ? "medium" : "low",
      headlineFacts: [
        scoreDelta == null
          ? `${transition.fromGrade} -> ${transition.toGrade} (no measured score baseline)`
          : `${transition.fromGrade} (${transition.fromScore}) -> ${transition.toGrade} (${transition.toScore})`,
        `${formatCurrency(transition.mcapUsd)} market cap`,
      ],
      whyItMatters: "A report-card move summarizes a material change in the active model's reviewed safety evidence.",
    });
  }

  for (const anomaly of data.yieldAnomalies ?? []) {
    const highApy = anomaly.currentApy >= 100;
    const target: CoinIdentity = { stablecoinId: anomaly.stablecoinId, symbol: anomaly.symbol };
    const corroboration = yieldCorroboration(data, target);
    const effectiveSizeUsd = Math.min(anomaly.mcapUsd, anomaly.sourceTvlUsd ?? anomaly.mcapUsd);
    const impactScore = (effectiveSizeUsd / 1_000_000_000)
      * Math.max(1, Math.abs(anomaly.currentApy - anomaly.apy30d))
      + anomaly.warnings.length * 5;
    const suppressReason = corroboration
      ? undefined
      : highApy
        ? "very high APY warning; uncorroborated single-source yield flag"
        : "uncorroborated single-source yield flag";
    const poolContext = anomaly.sourceTvlUsd != null
      ? `${anomaly.yieldSource ? `${anomaly.yieldSource} ` : ""}pool TVL ${formatCurrency(anomaly.sourceTvlUsd)}`
      : `${formatCurrency(anomaly.mcapUsd)} market cap`;
    addCandidate(candidates, {
      id: candidateId("yield", [anomaly.stablecoinId ?? anomaly.symbol]),
      kind: "yield",
      ...(anomaly.stablecoinId ? { stablecoinId: anomaly.stablecoinId } : {}),
      title: `${anomaly.symbol} yield warning`,
      symbols: [anomaly.symbol],
      impactScore,
      novelty: yieldNovelty(anomaly, previousData),
      confidence: confidenceForData(data.degradedSources, "yield"),
      artifactRisk: artifactRiskForSuppression(suppressReason, highApy ? "medium" : "low"),
      headlineFacts: [
        `${round1(anomaly.currentApy)}% APY (7d ${round1(anomaly.apy7d)}%, 30d ${round1(anomaly.apy30d)}%)`,
        anomaly.warnings.join(", "),
        poolContext,
        corroboration ? `corroborated by ${corroboration}` : "",
      ],
      whyItMatters: "Yield warnings can flag incentives or data issues, so they need independent corroboration before leading.",
      ...(suppressReason ? { suppressReason } : {}),
    });
  }
}

/**
 * Independent same-coin, same-direction evidence that a liquidity move is a
 * market event and not a measurement change. DEX liquidity is a single-source
 * signal: every pool number comes from the same ingestion path, so a partial
 * upstream inventory moves score and TVL together and looks exactly like a
 * real drain. Edition #179 led on a $6.71B coin's uncorroborated 91% TVL
 * collapse that never happened.
 *
 * DEWS is deliberately excluded: its liquidity signal reads the same
 * `dex_liquidity` rows, so a band move can be the artifact agreeing with
 * itself. Only pipelines with independent inputs count — peg prices,
 * mint/burn transfer flows, and supply history — and a mint/expansion never
 * corroborates a DEX liquidity drain.
 */
function liquidityCorroboration(
  data: DigestInputData,
  shift: NonNullable<DigestInputData["liquidityShifts"]>[number],
): string | undefined {
  const target: CoinIdentity = { stablecoinId: shift.stablecoinId, symbol: shift.symbol };
  const isDrop = shift.scoreDelta < 0 || (shift.tvlChangePct != null && shift.tvlChangePct < 0);

  if (isDrop && (data.topDepegs ?? []).some((depeg) =>
    !depeg.suppressReason && sameCoin({ stablecoinId: depeg.stablecoinId, symbol: depeg.symbol }, target),
  )) {
    return "active depeg";
  }

  const pressure = (data.mintBurnFlows?.topPressure ?? []).find((entry) =>
    sameCoin({ stablecoinId: entry.stablecoinId, symbol: entry.symbol }, target),
  );
  if (pressure) {
    const sameDirection = isDrop
      ? pressure.net24hUsd < 0 || (pressure.net24hUsd === 0 && pressure.intensity < 0)
      : pressure.net24hUsd > 0 || (pressure.net24hUsd === 0 && pressure.intensity > 0);
    if (sameDirection) return `mint/burn pressure ${Math.round(pressure.intensity)}`;
  }

  const velocity = (data.supplyVelocity ?? []).find((entry) =>
    sameCoin({ stablecoinId: entry.stablecoinId, symbol: entry.coin }, target),
  );
  if (velocity && (isDrop ? velocity.change1d < 0 : velocity.change1d > 0)) {
    return `supply ${velocity.signal}`;
  }

  const mover = data.biggestSupplyChange;
  if (
    mover
    && sameCoin({ stablecoinId: mover.id, symbol: mover.symbol }, target)
    && (isDrop ? mover.changeUsd < 0 : mover.changeUsd > 0)
  ) {
    return "largest supply mover";
  }

  return undefined;
}

function addLiquidityAndBlacklistCandidates(candidates: DigestEditorialCandidate[], data: DigestInputData): void {
  for (const shift of data.liquidityShifts ?? []) {
    const tinyTvl = shift.currentTvl < 100_000 || shift.previousTvl < 100_000;
    const corroboration = liquidityCorroboration(data, shift);
    const tvlMovePct = shift.tvlChangePct != null ? Math.round(shift.tvlChangePct * 100) : null;
    // A cliff this deep is either a partial pool snapshot or a genuine crisis,
    // and magnitude alone cannot tell them apart. This is the only layer that
    // can: it sees prices, flows, and supply. Edition #179's 91% USDS drop had
    // none of them.
    const cliff = shift.tvlChangePct != null && shift.tvlChangePct <= -UNCORROBORATED_TVL_DROP_RATIO;
    const suppressReason = tinyTvl
      ? "liquidity TVL too thin, likely artifact-prone"
      : corroboration
        ? undefined
        : cliff
          ? "unverified single-source DEX TVL collapse, no independent pipeline confirms it"
          : "single-source liquidity move with no independent depeg, flow, or supply corroboration";
    addCandidate(candidates, {
      id: candidateId("liquidity", [shift.stablecoinId ?? shift.symbol]),
      kind: "liquidity",
      ...(shift.stablecoinId ? { stablecoinId: shift.stablecoinId } : {}),
      title: `${shift.symbol} DEX liquidity score moved ${shift.scoreDelta > 0 ? "up" : "down"}`,
      symbols: [shift.symbol],
      // Scored per $1B of market cap, matching `getDepegMarketImpactScore`.
      // The old `|scoreDelta| * mcap / 1e6` put liquidity on a 1000x inflated
      // scale against every depeg, so an 8-point move on a mega-cap outranked
      // real peg breaks and only a suppressReason could stop it leading.
      impactScore: Math.abs(shift.scoreDelta) * shift.mcapUsd / 1_000_000_000,
      novelty: shift.scoreDelta > 0 ? "improving" : "worsening",
      confidence: shift.coverageClass === "primary" ? "high" : "medium",
      artifactRisk: artifactRiskForSuppression(suppressReason, "medium"),
      headlineFacts: [
        `score ${shift.previousScore} -> ${shift.currentScore}`,
        tvlMovePct != null
          ? `TVL ${formatCurrency(shift.previousTvl)} -> ${formatCurrency(shift.currentTvl)} (${sign(tvlMovePct)}${tvlMovePct}%)`
          : `TVL ${formatCurrency(shift.previousTvl)} -> ${formatCurrency(shift.currentTvl)}`,
        `${formatCurrency(shift.mcapUsd)} market cap`,
        corroboration ? `corroborated by ${corroboration}` : `coverage ${shift.coverageClass}, no corroborating signal`,
      ],
      whyItMatters: "Liquidity score changes matter when exit capacity changed alongside meaningful market cap.",
      ...(suppressReason ? { suppressReason } : {}),
    });
  }

  const blacklist = buildBlacklistActivityCandidate(data.blacklistActivity, data.degradedSources);
  if (blacklist) addCandidate(candidates, blacklist);
}

export function buildBlacklistActivityCandidate(
  activity: DigestInputData["blacklistActivity"],
  degradedSources?: readonly string[],
): DigestEditorialCandidate | null {
  if (activity && activity.eventCount > 0 && activity.editorialEligible !== false) {
    const total = activity.totalAmountUsd;
    const count = activity.eventCount;
    const unpricedEventCount = activity.unpricedEventCount ?? 0;
    // An unpriced event is not a zero-dollar event: suppression and the top
    // artifact risk stay reserved for a fully-priced zero total.
    const zeroValue = total <= 0 && unpricedEventCount === 0;
    const freezeDestroyDetail = activity.freezeCount != null || activity.destroyCount != null
      ? `${activity.freezeCount ?? 0} freezes, ${activity.destroyCount ?? 0} destroys`
      : null;
    return {
      id: candidateId("blacklist", ["last-24h"]),
      kind: "blacklist",
      title: "Blacklist activity changed",
      symbols: (activity.topEvents ?? []).map((event) => event.symbol),
      impactScore: total / 1_000_000 + count,
      novelty: "new",
      confidence: confidenceForData(degradedSources, "blacklist"),
      artifactRisk: zeroValue ? "high" : unpricedEventCount > 0 || total < 1_000_000 ? "medium" : "low",
      headlineFacts: [
        `${count} events${freezeDestroyDetail ? ` (${freezeDestroyDetail})` : ""}`,
        unpricedEventCount > 0
          ? `at least ${formatCurrency(total)} affected, ${unpricedEventCount} with unknown amount`
          : `${formatCurrency(total)} affected`,
        ...(activity.topEvents ?? []).slice(0, 2).map((event) => `${event.symbol} ${event.type} on ${event.chain}: ${event.amountUsd == null ? "amount unknown" : formatCurrency(event.amountUsd)}`),
      ],
      whyItMatters: "Issuer enforcement becomes market-relevant when value, issuer, or chain concentration changes.",
      ...(zeroValue ? { suppressReason: "zero-dollar blacklist activity, do not dramatize without a pattern change" } : {}),
    };
  }
  return null;
}

function addPsiCandidate(candidates: DigestEditorialCandidate[], data: DigestInputData): void {
  const psi = data.stabilityIndex;
  if (!psi || psi.components.severity == null || psi.components.breadth == null) return;

  const bandChanged = data.yesterdayIndex != null && data.yesterdayIndex.band !== psi.band;
  const dailyDelta = data.yesterdayIndex != null ? psi.score - data.yesterdayIndex.score : null;
  const materialMove = dailyDelta != null && Math.abs(dailyDelta) >= PSI_MATERIAL_DAILY_MOVE;
  const trackingLow = data.historicalContext != null
    && data.historicalContext.psiPrecedent === null
    && data.historicalContext.digestTrackingDays > 0;

  // Stagnant PSI frames the prompt as context, not as a rank-#1 lead candidate.
  if (!bandChanged && !materialMove && !trackingLow) return;

  const alertPlusMcap = data.dewsStress?.alertPlusMcapUsd;
  const novelty: DigestEditorialCandidateNovelty = bandChanged || materialMove
    ? (dailyDelta != null && dailyDelta < 0 ? "worsening" : "improving")
    : "worsening";
  addCandidate(candidates, {
    id: candidateId("psi", [psi.band]),
    kind: "psi",
    title: bandChanged
      ? `PSI moved ${data.yesterdayIndex!.band} to ${psi.band} (${psi.score})`
      : `PSI reads ${psi.score} [${psi.band}]`,
    symbols: [],
    impactScore: Math.max(
      1,
      psi.components.severity * 25
        + psi.components.breadth * 10
        + (dailyDelta != null ? Math.abs(dailyDelta) * 5 : 0)
        + (bandChanged ? 25 : 0)
        + (alertPlusMcap != null ? alertPlusMcap / 1_000_000_000 : 0),
    ),
    novelty,
    confidence: "high",
    artifactRisk: "low",
    headlineFacts: [
      `PSI ${psi.score} [${psi.band}]${dailyDelta != null ? ` (${sign(dailyDelta)}${round1(dailyDelta)} vs yesterday)` : ""}`,
      `severity ${psi.components.severity}`,
      `breadth ${psi.components.breadth}`,
      trackingLow
        ? `lowest in ${data.historicalContext!.digestTrackingDays} days of Digest tracking`
        : data.historicalContext
          ? `${data.historicalContext.psiBandStreak} day ${psi.band} streak`
          : "",
    ],
    whyItMatters: "A PSI band transition, daily swing, or tracking low signals a shift in market-wide peg stability.",
  });
}

const ARTIFACT_RISK_RANK: Record<DigestEditorialCandidateArtifactRisk, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

const CONFIDENCE_RANK: Record<DigestEditorialCandidateConfidence, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * Total editorial order: unsuppressed first, then artifact risk
 * (none < low < medium < high), descending impact, and ascending stable ID.
 * Risk tiers apply at every impact gap and to every kind, including
 * single-source liquidity/yield. Pair-dependent windows can form cycles.
 * Suppression and critical-lead requirements remain separate authorities.
 */
export function compareEditorialCandidates(a: DigestEditorialCandidate, b: DigestEditorialCandidate): number {
  const suppressionDelta = Number(Boolean(a.suppressReason)) - Number(Boolean(b.suppressReason));
  if (suppressionDelta !== 0) return suppressionDelta;
  const riskDelta = ARTIFACT_RISK_RANK[a.artifactRisk] - ARTIFACT_RISK_RANK[b.artifactRisk];
  if (riskDelta !== 0) return riskDelta;
  const impactDelta = b.impactScore - a.impactScore;
  if (impactDelta !== 0) return impactDelta;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const MOMENTUM_NOVELTIES = new Set<DigestEditorialCandidateNovelty>(["new", "accelerating", "reversal"]);

export function selectMomentumCandidates(candidates: DigestEditorialCandidate[]): DigestEditorialCandidate[] {
  return candidates
    .filter((c) => !c.suppressReason && c.artifactRisk !== "high" && MOMENTUM_NOVELTIES.has(c.novelty))
    .slice(0, 4);
}

/**
 * Map a candidate kind to its independent measurement pipeline. DEWS and DEX
 * liquidity intentionally share `"dews-liquidity"` because both read the same
 * `dex_liquidity` rows and must never double-count as independent corroboration.
 */
function candidatePipeline(candidate: DigestEditorialCandidate): string {
  switch (candidate.kind) {
    case "depeg":
    case "resolved-depeg":
      return "peg";
    case "supply":
    case "market":
      return "supply";
    case "mint-burn":
      return "mint-burn";
    case "dews":
    case "liquidity":
      return "dews-liquidity";
    case "grade":
      return "safety";
    case "yield":
      return "yield";
    case "blacklist":
      return "blacklist";
    case "psi":
      return "psi";
  }
}

function isMacroCandidate(candidate: DigestEditorialCandidate): boolean {
  return candidate.kind === "psi"
    || candidate.id === "mint-burn:gauge-shift"
    || candidate.id === "mint-burn:flight-to-quality"
    || candidate.id === "dews:alert-plus-breadth";
}

function buildUniqueSymbolToIdMap(
  data: DigestInputData,
  candidates: readonly DigestEditorialCandidate[],
): Map<string, string> {
  const idsBySymbol = new Map<string, Set<string>>();
  const record = (symbol: string | undefined, id: string | undefined): void => {
    if (!symbol || !id) return;
    const key = symbol.toUpperCase();
    const bucket = idsBySymbol.get(key) ?? new Set<string>();
    bucket.add(id);
    idsBySymbol.set(key, bucket);
  };
  for (const candidate of candidates) {
    if (candidate.stablecoinId && candidate.symbols[0]) record(candidate.symbols[0], candidate.stablecoinId);
  }
  for (const depeg of data.topDepegs) record(depeg.symbol, depeg.stablecoinId);
  for (const backstop of data.redemptionBackstops ?? []) record(backstop.symbol, backstop.stablecoinId);
  if (data.biggestSupplyChange) record(data.biggestSupplyChange.symbol, data.biggestSupplyChange.id);
  const uniqueMap = new Map<string, string>();
  for (const [symbol, ids] of idsBySymbol) {
    if (ids.size === 1) uniqueMap.set(symbol, [...ids][0]);
  }
  return uniqueMap;
}

function findRedemptionBackstop(
  backstops: readonly DigestRedemptionBackstopContext[] | undefined,
  stablecoinId: string | undefined,
  symbol: string | undefined,
): DigestRedemptionBackstopContext | undefined {
  if (!backstops || backstops.length === 0) return undefined;
  if (stablecoinId) {
    const byId = backstops.find((entry) => entry.stablecoinId === stablecoinId);
    if (byId) return byId;
  }
  if (!symbol) return undefined;
  const matches = backstops.filter((entry) => entry.symbol.toUpperCase() === symbol.toUpperCase());
  return matches.length === 1 ? matches[0] : undefined;
}

function compareStoryClusters(a: DigestStoryCluster, b: DigestStoryCluster): number {
  const suppressionDelta = Number(Boolean(a.suppressReason)) - Number(Boolean(b.suppressReason));
  if (suppressionDelta !== 0) return suppressionDelta;
  const riskDelta = ARTIFACT_RISK_RANK[a.artifactRisk] - ARTIFACT_RISK_RANK[b.artifactRisk];
  if (riskDelta !== 0) return riskDelta;
  const impactDelta = b.impactScore - a.impactScore;
  if (impactDelta !== 0) return impactDelta;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function scoreCluster(members: readonly DigestEditorialCandidate[], pipelineCount: number): number {
  const sorted = [...members].sort((a, b) => b.impactScore - a.impactScore);
  const base = (sorted[0]?.impactScore ?? 0)
    + sorted.slice(1).reduce((sum, entry) => sum + entry.impactScore * 0.25, 0);
  const extraPipelines = Math.max(0, pipelineCount - 1);
  return round1(Math.max(0, base * (1 + extraPipelines * 0.2) + extraPipelines * 15));
}

function mergeArtifactRisk(
  members: readonly DigestEditorialCandidate[],
  pipelineCount: number,
): DigestEditorialCandidateArtifactRisk {
  let best = members[0]?.artifactRisk ?? "medium";
  for (const member of members.slice(1)) {
    if (ARTIFACT_RISK_RANK[member.artifactRisk] < ARTIFACT_RISK_RANK[best]) {
      best = member.artifactRisk;
    }
  }
  if (pipelineCount >= 2 && best === "medium") return "low";
  return best;
}

function mergeConfidence(members: readonly DigestEditorialCandidate[]): DigestEditorialCandidateConfidence {
  let best = members[0]?.confidence ?? "medium";
  for (const member of members.slice(1)) {
    if (CONFIDENCE_RANK[member.confidence] < CONFIDENCE_RANK[best]) {
      best = member.confidence;
    }
  }
  return best;
}

/**
 * Join unsuppressed editorial candidates into coherent multi-signal stories
 * before lead selection: per-coin clusters join peg, supply, flow, DEWS/DEX,
 * safety, yield, and attached redemption-backstop exit context; macro clusters
 * join PSI, Bank Run Gauge shifts, FTQ, DEWS breadth, and 7d chain rotation.
 */
export function buildStoryClusters(
  data: DigestInputData,
  candidates: readonly DigestEditorialCandidate[],
): DigestStoryCluster[] {
  const usable = candidates.filter((candidate) => !candidate.suppressReason);
  const uniqueSymbolToId = buildUniqueSymbolToIdMap(data, usable);
  const coinGroups = new Map<string, { stablecoinId?: string; symbol: string; members: DigestEditorialCandidate[] }>();
  const macroMembers: DigestEditorialCandidate[] = [];
  const standaloneClusters: DigestStoryCluster[] = [];

  for (const candidate of usable) {
    if (isMacroCandidate(candidate)) {
      macroMembers.push(candidate);
      continue;
    }
    if (candidate.kind === "blacklist") {
      standaloneClusters.push({
        id: "story:macro:blacklist",
        kind: "macro",
        symbols: candidate.symbols,
        title: candidate.title,
        impactScore: candidate.impactScore,
        corroboratingPipelines: [candidatePipeline(candidate)],
        artifactRisk: candidate.artifactRisk,
        novelty: candidate.novelty,
        confidence: candidate.confidence,
        headlineFacts: candidate.headlineFacts,
        whyItMatters: candidate.whyItMatters,
        memberCandidateIds: [candidate.id],
      });
      continue;
    }

    const primarySymbol = candidate.symbols[0]?.toUpperCase();
    const resolvedId = candidate.stablecoinId ?? (primarySymbol ? uniqueSymbolToId.get(primarySymbol) : undefined);
    const groupKey = resolvedId ? `id:${resolvedId}` : primarySymbol ? `sym:${primarySymbol}` : `cand:${candidate.id}`;
    const existing = coinGroups.get(groupKey);
    if (existing) {
      existing.members.push(candidate);
      if (!existing.stablecoinId && resolvedId) existing.stablecoinId = resolvedId;
    } else {
      coinGroups.set(groupKey, {
        stablecoinId: resolvedId,
        symbol: primarySymbol ?? candidate.id,
        members: [candidate],
      });
    }
  }

  const clusters: DigestStoryCluster[] = [...standaloneClusters];

  for (const group of coinGroups.values()) {
    const ordered = [...group.members].sort(compareEditorialCandidates);
    const primary = ordered[0];
    const pipelines = [...new Set(ordered.map(candidatePipeline))];
    const symbols = [...new Set(ordered.flatMap((entry) => entry.symbols))].slice(0, 4);
    const facts = [...new Set(ordered.flatMap((entry) => entry.headlineFacts))].slice(0, 6);
    const exitContext = findRedemptionBackstop(data.redemptionBackstops, group.stablecoinId, symbols[0]);
    const clusterKey = (group.stablecoinId ?? group.symbol).toLowerCase().replace(/[^a-z0-9:.-]+/g, "-");
    clusters.push({
      id: `story:coin:${clusterKey}`,
      kind: "coin",
      ...(group.stablecoinId ? { stablecoinId: group.stablecoinId } : {}),
      symbols,
      title: pipelines.length >= 2 ? `${primary.title} (${pipelines.length} signals)` : primary.title,
      impactScore: scoreCluster(ordered, pipelines.length),
      corroboratingPipelines: pipelines,
      artifactRisk: mergeArtifactRisk(ordered, pipelines.length),
      novelty: primary.novelty,
      confidence: mergeConfidence(ordered),
      headlineFacts: facts,
      whyItMatters: primary.whyItMatters,
      memberCandidateIds: ordered.map((entry) => entry.id),
      ...(exitContext ? { exitContext } : {}),
    });
  }

  const materialRotations = (data.chainSupplyRotation ?? [])
    .filter((entry) => Math.abs(entry.change7dUsd) >= CHAIN_ROTATION_MACRO_MIN_USD)
    .sort((a, b) => Math.abs(b.change7dUsd) - Math.abs(a.change7dUsd))
    .slice(0, 2);

  if (macroMembers.length > 0 || materialRotations.length > 0) {
    const ordered = [...macroMembers].sort(compareEditorialCandidates);
    const pipelines = [...new Set([
      ...ordered.map(candidatePipeline),
      ...(materialRotations.length > 0 ? ["chain-rotation"] : []),
    ])];
    const rotationFacts = materialRotations.map((entry) => {
      const pct = entry.change7dPct != null ? ` (${sign(entry.change7dPct)}${round1(entry.change7dPct)}%)` : "";
      return `${entry.chainId} 7d supply ${sign(entry.change7dUsd)}${formatCurrency(entry.change7dUsd)}${pct}`;
    });
    const rotationSymbols = materialRotations.flatMap((entry) => (entry.topMovers ?? []).map((mover) => mover.symbol.toUpperCase()));
    const primary = ordered[0];
    const symbols = [...new Set([...ordered.flatMap((entry) => entry.symbols), ...rotationSymbols])].slice(0, 4);
    const facts = [...new Set([...ordered.flatMap((entry) => entry.headlineFacts), ...rotationFacts])].slice(0, 6);
    const rotationImpact = materialRotations.reduce((sum, entry) => sum + Math.abs(entry.change7dUsd) / 5_000_000, 0);
    const impactScore = ordered.length > 0
      ? scoreCluster(ordered, pipelines.length) + round1(Math.min(40, rotationImpact * 0.25))
      : round1(Math.min(100, rotationImpact));
    clusters.push({
      id: "story:macro:market-state",
      kind: "macro",
      symbols,
      title: primary
        ? (pipelines.length >= 2 ? `${primary.title} (${pipelines.length} macro signals)` : primary.title)
        : `7d chain supply rotation led by ${materialRotations[0].chainId}`,
      impactScore,
      corroboratingPipelines: pipelines,
      artifactRisk: ordered.length > 0 ? mergeArtifactRisk(ordered, pipelines.length) : "low",
      novelty: primary?.novelty ?? "structural",
      confidence: ordered.length > 0 ? mergeConfidence(ordered) : "high",
      headlineFacts: facts,
      whyItMatters: primary?.whyItMatters ?? "Multi-chain supply rotation tracks where stablecoin liquidity is concentrating or leaving.",
      memberCandidateIds: ordered.map((entry) => entry.id),
    });
  }

  return clusters.sort(compareStoryClusters);
}

export function buildEditorialCandidates(
  data: DigestInputData,
  previousData: DigestInputData | null = null,
): DigestEditorialCandidate[] {
  const candidates: DigestEditorialCandidate[] = [];

  addActiveDepegCandidates(candidates, data, previousData);
  addResolvedDepegCandidates(candidates, data);
  addSupplyCandidates(candidates, data);
  addMintBurnCandidates(candidates, data, previousData);
  addDewsCandidates(candidates, data);
  addRiskCandidates(candidates, data, previousData);
  addLiquidityAndBlacklistCandidates(candidates, data);
  addPsiCandidate(candidates, data);

  return candidates.sort(compareEditorialCandidates);
}
