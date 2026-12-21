import type {
  DigestEditorialCandidate,
  DigestForwardLookOutcome,
  DigestInputData,
  DigestNextTrigger,
} from "@shared/types/digest";
import { formatCurrency } from "@shared/lib/format";
import { isMaterialDigestGaugeShare } from "@shared/lib/digest-mint-burn-admission";
import { GAUGE_BAND_RANGES } from "@shared/lib/mint-burn-gauge-bands";
import { PSI_CONDITION_BANDS } from "@shared/lib/psi-policy";
import { selectMomentumCandidates } from "./editorial-candidates";
import {
  DEWS_BAND_RANK,
  formatScore,
  roundToStep,
  signedCurrency,
  toDateString,
  TRIGGER_LIMIT,
  unique,
  usableCandidates,
} from "./digest-intelligence-utils";
import { comparableDepegs, currentDepegBps, findTriggerTarget, type DigestEvidence } from "./digest-evidence";

// A trigger may live at most this many consecutive editions without firing
// before it expires and cedes its slot. The apxUSD-3,650 trigger once ran 20
// straight editions with a byte-identical "pending" outcome.
const TRIGGER_MAX_EDITIONS = 3;

function findPreviousTrigger(
  trigger: DigestNextTrigger,
  previousTriggers: ReadonlyMap<string, DigestNextTrigger>,
): DigestNextTrigger | undefined {
  const exact = previousTriggers.get(trigger.id);
  if (exact) return exact;
  if (!trigger.stablecoinId || !trigger.symbol) return undefined;
  const symbolUpper = trigger.symbol.toUpperCase();
  for (const prior of previousTriggers.values()) {
    if (prior.metric !== trigger.metric) continue;
    if (prior.symbol?.toUpperCase() !== symbolUpper) continue;
    if (prior.stablecoinId != null && prior.stablecoinId !== trigger.stablecoinId) continue;
    return prior;
  }
  return undefined;
}

/**
 * Apply lifecycle rules against the previous edition's triggers:
 * - Sticky condition: an already-armed pending/unavailable trigger keeps its
 *   complete original condition, so daily metric drift or a direction reversal
 *   cannot move the goalpost or turn a pending condition into an unrelated hit.
 * - Re-arm on a resolved outcome ("hit" OR "missed", preventing triple-counted
 *   misses on daily-evaluated metrics) or a confirmed replacement of the armed
 *   depeg incident.
 * - TTL: a trigger pending for TRIGGER_MAX_EDITIONS editions expires (dropped
 *   here; buildForwardLookOutcomes records the "expired" outcome).
 */
function applyTriggerLifecycle(
  trigger: DigestNextTrigger,
  data: DigestInputData,
  previousTriggers: ReadonlyMap<string, DigestNextTrigger>,
  previousData: DigestInputData | null,
  evidence?: DigestEvidence,
): DigestNextTrigger | null {
  const previous = findPreviousTrigger(trigger, previousTriggers);
  if (!previous || (previous.supplyValuationPriceUsd == null) !== (trigger.supplyValuationPriceUsd == null)) return trigger;
  if (trigger.metric === "depeg-bps" && previousData) {
    // The public trigger ID follows the coin, but the threshold and TTL
    // belong to the incident. A dated incident cannot inherit an undated threshold.
    const prior = findTriggerTarget(previousData.topDepegs, previous);
    const current = findTriggerTarget(evidence?.activeDepegs ?? data.topDepegs, trigger);
    if (prior?.stablecoinId && prior.stablecoinId === current?.stablecoinId &&
        current.startedAt != null && prior.startedAt !== current.startedAt) return trigger;
  }
  if (previous.thresholdValue != null) {
    const priorStatus = triggerHit(previous, data, previousData, evidence).status;
    if (priorStatus === "hit" || priorStatus === "missed") {
      return trigger;
    }
  }
  const repeatedCount = (previous.repeatedCount ?? 0) + 1;
  if (repeatedCount >= TRIGGER_MAX_EDITIONS) return null;
  // Render from the retained condition as a whole: a fresh comparator paired
  // with the old threshold can turn a reversal into an immediate false hit.
  return { ...previous, detail: triggerDetail(previous), repeatedCount };
}

type TriggerWithoutDetail = Omit<DigestNextTrigger, "detail">;

/** Reader-facing condition sentence stating market/holder consequences. */
function triggerDetail(trigger: TriggerWithoutDetail): string {
  const symbol = trigger.symbol ?? "";
  const threshold = trigger.thresholdValue ?? 0;
  switch (trigger.metric) {
    case "yield-apy":
      return `If ${symbol}'s best APY falls to ${threshold}% or below, the excess-yield premium is compressing toward its 7-day baseline.`;
    case "liquidity-score":
      return `If ${symbol}'s DEX liquidity score ${trigger.comparator === "lte" ? "falls to" : "climbs to"} ${threshold}, secondary-market exit depth is ${trigger.comparator === "lte" ? "eroding further for holders" : "recovering across active pools"}.`;
    case "depeg-bps":
      return `If ${symbol} reaches ${trigger.thresholdLabel}, secondary-market peg deviation widens further for holders.`;
    case "supply-1d-usd":
      return `If ${symbol} moves at least ${formatCurrency(threshold, 0)} in one day, circulating float is shifting at rotation scale rather than routine drift.`;
    case "supply-7d-usd":
      return `If ${symbol}'s 7-day supply move clears ${formatCurrency(threshold, 0)}, weekly market-share reallocation across issuers is accelerating.`;
    case "bank-run-gauge":
      if (trigger.comparator === "gte") {
        return `If the Bank Run Gauge reaches ${trigger.thresholdLabel}, net issuance across scored issuers confirms broad inflow momentum.`;
      }
      if (trigger.comparator === "lte") {
        return `If the Bank Run Gauge falls to ${trigger.thresholdLabel}, redemption pressure deepens further inside CRISIS territory across scored issuers.`;
      }
      return `If the Bank Run Gauge drops ${trigger.thresholdLabel}, redemption pressure across the scored cohort crosses into a weaker gauge band.`;
    case "dews-band":
      return `If ${symbol} escalates to ${trigger.thresholdLabel}, early-warning liquidity and peg stress have entered a higher risk tier.`;
    case "psi-score":
      return `If PSI reaches ${trigger.thresholdLabel}, systemic peg stability steps down a published condition band.`;
  }
}

function withDetail(trigger: TriggerWithoutDetail): DigestNextTrigger {
  return { ...trigger, detail: triggerDetail(trigger) };
}

export function buildNextTriggers(
  data: DigestInputData,
  previousData: DigestInputData | null = null,
  evidence?: DigestEvidence,
): DigestNextTrigger[] {
  const triggers: DigestNextTrigger[] = [];
  const previousTriggers = new Map((previousData?.nextTriggers ?? []).map((trigger) => [trigger.id, trigger]));
  const candidates = data.editorialCandidates ?? [];
  const momentum = selectMomentumCandidates(candidates);
  const preferredCandidates = unique([...usableCandidates(data).slice(0, 2), ...momentum]);

  const pushWithLifecycle = (trigger: DigestNextTrigger | null): void => {
    if (!trigger || triggers.some((existing) => existing.id === trigger.id)) return;
    const rows: readonly { stablecoinId: string; symbol: string }[] | undefined = trigger.metric === "dews-band" ? evidence?.dews
      : trigger.metric === "yield-apy" ? evidence?.yields
      : trigger.metric === "liquidity-score" ? evidence?.liquidity : undefined;
    const target = rows ? findTriggerTarget(rows, trigger) : undefined;
    const identified = target ? { ...trigger, stablecoinId: target.stablecoinId } : trigger;
    const lively = applyTriggerLifecycle(identified, data, previousTriggers, previousData, evidence);
    if (lively) triggers.push(lively);
  };

  for (const candidate of preferredCandidates) {
    if (triggers.length >= TRIGGER_LIMIT) break;
    pushWithLifecycle(triggerForCandidate(candidate, data));
  }

  if (triggers.length < TRIGGER_LIMIT) {
    const topDepeg = data.topDepegs.find((depeg) => !depeg.suppressReason);
    pushWithLifecycle(topDepeg ? depegTrigger(topDepeg, data.dataQuality?.generatedAt) : null);
  }

  if (triggers.length < TRIGGER_LIMIT && data.stabilityIndex) {
    pushWithLifecycle(psiTrigger(data.stabilityIndex.score));
  }

  return triggers.slice(0, TRIGGER_LIMIT);
}

export function buildForwardLookOutcomes(
  data: DigestInputData,
  previousData: DigestInputData | null,
  evidence?: DigestEvidence,
): DigestForwardLookOutcome[] {
  const triggers = previousData?.nextTriggers ?? [];
  if (triggers.length === 0) return [];
  const sourceDate = toDateString(previousData?.dataQuality?.generatedAt);
  return triggers.slice(0, TRIGGER_LIMIT).map((trigger) => {
    const result = triggerHit(trigger, data, previousData, evidence);
    // A trigger that has sat pending for its whole TTL records "expired"
    // instead of another identical pending line; buildNextTriggers drops it.
    const expired = result.status === "pending" && (trigger.repeatedCount ?? 0) >= TRIGGER_MAX_EDITIONS - 1;
    return {
      id: `outcome:${trigger.id}`,
      triggerId: trigger.id,
      label: trigger.label,
      metric: trigger.metric,
      status: expired ? ("expired" as const) : result.status,
      detail: expired
        ? `${result.detail} Trigger expired after ${TRIGGER_MAX_EDITIONS} editions without firing.`
        : result.detail,
      sourceDate,
    };
  });
}

function matchByIdOrSymbol<T extends { stablecoinId?: string; symbol: string }>(
  rows: readonly T[] | undefined,
  candidate: DigestEditorialCandidate,
  symbol: string | undefined,
): T | undefined {
  if (!rows || rows.length === 0) return undefined;
  const candidateCoinId = candidate.stablecoinId ?? candidate.id.split(":")[1];
  if (candidateCoinId) {
    const byId = rows.find((entry) => entry.stablecoinId != null && entry.stablecoinId === candidateCoinId);
    if (byId) return byId;
  }
  if (!symbol) return undefined;
  const matches = rows.filter((entry) => entry.symbol.toUpperCase() === symbol);
  return matches.length === 1 ? matches[0] : matches[0];
}

function triggerForCandidate(
  candidate: DigestEditorialCandidate,
  data: DigestInputData,
): DigestNextTrigger | null {
  const symbol = candidate.symbols[0]?.toUpperCase();
  if (candidate.kind === "depeg" && symbol) {
    const depeg = matchByIdOrSymbol(data.topDepegs, candidate, symbol);
    return depeg ? depegTrigger(depeg, data.dataQuality?.generatedAt, candidate.id) : null;
  }
  if (candidate.kind === "supply" && symbol) {
    const candidateCoinId = candidate.stablecoinId ?? candidate.id.split(":")[1];
    const velocity =
      (candidateCoinId
        ? (data.supplyVelocity ?? []).find((entry) => entry.stablecoinId != null && entry.stablecoinId === candidateCoinId)
        : undefined)
      ?? (data.supplyVelocity ?? []).find((entry) => entry.coin.toUpperCase() === symbol);
    return velocity ? supplyVelocityTrigger(velocity, candidate.id) : null;
  }
  if (candidate.kind === "market" && data.biggestSupplyChange) {
    return weeklySupplyTrigger(data.biggestSupplyChange, candidate.id);
  }
  if (candidate.kind === "mint-burn" && data.mintBurnFlows) {
    if (candidate.id !== "mint-burn:flight-to-quality" && candidate.id !== "mint-burn:gauge-shift") {
      const pressure = matchByIdOrSymbol(data.mintBurnFlows.topPressure, candidate, symbol);
      if (!isMaterialDigestGaugeShare(pressure?.gaugeWeightShare)) return null;
    }
    return gaugeTrigger(data.mintBurnFlows.gaugeScore, candidate.id);
  }
  if (candidate.kind === "dews" && symbol) {
    const changed = matchByIdOrSymbol(data.dewsStress?.bandChanges, candidate, symbol);
    const elevated = matchByIdOrSymbol(data.dewsStress?.elevatedCoins, candidate, symbol);
    const matched = changed ?? elevated;
    if (!matched) return null;
    return dewsTrigger(
      symbol,
      changed?.to ?? elevated?.band ?? "WATCH",
      candidate.id,
      matched.stablecoinId ?? candidate.stablecoinId,
    );
  }
  if (candidate.kind === "psi" && data.stabilityIndex) {
    return psiTrigger(data.stabilityIndex.score, candidate.id);
  }
  if (candidate.kind === "yield" && symbol) {
    const anomaly = matchByIdOrSymbol(data.yieldAnomalies, candidate, symbol);
    return anomaly ? yieldTrigger(anomaly, candidate.id) : null;
  }
  if (candidate.kind === "liquidity" && symbol) {
    const shift = matchByIdOrSymbol(data.liquidityShifts, candidate, symbol);
    return shift ? liquidityTrigger(shift, candidate.id) : null;
  }
  return null;
}

function yieldTrigger(
  anomaly: NonNullable<DigestInputData["yieldAnomalies"]>[number],
  candidateId?: string,
): DigestNextTrigger | null {
  const symbol = anomaly.symbol.toUpperCase();
  const threshold = Math.round(anomaly.apy7d * 1.2 * 10) / 10;
  // Never arm a pre-satisfied cooling trigger when APY is already at or below 1.2x its 7d average.
  if (!(anomaly.apy7d > 0) || !(anomaly.currentApy > threshold)) return null;
  return withDetail({
    id: `trigger:yield:${(anomaly.stablecoinId ?? symbol).toLowerCase()}`,
    ...(anomaly.stablecoinId != null ? { stablecoinId: anomaly.stablecoinId } : {}),
    label: `${symbol} yield anomaly cooling`,
    metric: "yield-apy",
    comparator: "lte",
    thresholdValue: threshold,
    thresholdLabel: `${threshold}% APY`,
    symbol,
    candidateId,
    rationale: "A return toward the 7-day APY baseline indicates rate or incentive dislocation is normalizing.",
  });
}

function liquidityTrigger(
  shift: NonNullable<DigestInputData["liquidityShifts"]>[number],
  candidateId?: string,
): DigestNextTrigger | null {
  const symbol = shift.symbol.toUpperCase();
  const worsening = shift.scoreDelta < 0;
  const rawThreshold = Math.round(worsening ? shift.currentScore - 8 : shift.currentScore + 8);
  const threshold = Math.max(0, Math.min(100, rawThreshold));
  if (worsening ? threshold >= shift.currentScore : threshold <= shift.currentScore) return null;
  return withDetail({
    id: `trigger:liquidity:${(shift.stablecoinId ?? symbol).toLowerCase()}`,
    ...(shift.stablecoinId != null ? { stablecoinId: shift.stablecoinId } : {}),
    label: worsening ? `${symbol} liquidity decay continuing` : `${symbol} liquidity recovery continuing`,
    metric: "liquidity-score",
    comparator: worsening ? "lte" : "gte",
    thresholdValue: threshold,
    thresholdLabel: `liquidity score ${threshold}`,
    symbol,
    candidateId,
    rationale: worsening
      ? "A further 8-point drop confirms sustained secondary-market exit-depth erosion rather than a one-day rebalance."
      : "A further 8-point gain confirms secondary-market exit depth is genuinely rebuilding.",
  });
}

function depegTrigger(
  depeg: DigestInputData["topDepegs"][number],
  generatedAt: number | undefined,
  candidateId?: string,
): DigestNextTrigger | null {
  const absBps = currentDepegBps(depeg, generatedAt);
  if (absBps == null) return null;
  const threshold = roundToStep(Math.max(absBps + 25, absBps * 1.15), 25, "up");
  const symbol = depeg.symbol.toUpperCase();
  return withDetail({
    id: `trigger:depeg:${(depeg.stablecoinId ?? symbol).toLowerCase()}`,
    ...(depeg.stablecoinId != null ? { stablecoinId: depeg.stablecoinId } : {}),
    label: `${symbol} depeg widening`,
    metric: "depeg-bps",
    comparator: "abs-gte",
    thresholdValue: threshold,
    thresholdLabel: `${threshold} bps off peg`,
    symbol,
    candidateId,
    rationale: "A wider peg deviation increases execution and mark-to-market risk for holders exiting in secondary markets.",
  });
}

function supplyVelocityTrigger(
  velocity: NonNullable<DigestInputData["supplyVelocity"]>[number],
  candidateId?: string,
): DigestNextTrigger {
  const threshold = roundToStep(Math.max(Math.abs(velocity.change1d) * 1.25, 10_000_000), 5_000_000, "up");
  const symbol = velocity.coin.toUpperCase();
  return withDetail({
    id: `trigger:supply-1d:${(velocity.stablecoinId ?? symbol).toLowerCase()}`,
    ...(velocity.stablecoinId != null ? { stablecoinId: velocity.stablecoinId } : {}),
    label: `${symbol} 1d supply velocity`,
    metric: "supply-1d-usd",
    ...(velocity.quantityEvidence ? { supplyValuationPriceUsd: velocity.quantityEvidence.valuationPriceUsd } : {}),
    comparator: "abs-gte",
    thresholdValue: threshold,
    thresholdLabel: `${formatCurrency(threshold, 0)} 1d move`,
    symbol,
    candidateId,
    rationale: "A larger single-day supply swing indicates sustained issuance or contraction rather than routine float noise.",
  });
}

function weeklySupplyTrigger(
  mover: NonNullable<DigestInputData["biggestSupplyChange"]>,
  candidateId?: string,
): DigestNextTrigger {
  const threshold = roundToStep(Math.max(Math.abs(mover.changeUsd) * 1.1, 25_000_000), 10_000_000, "up");
  const symbol = mover.symbol.toUpperCase();
  return withDetail({
    id: `trigger:supply-7d:${(mover.id ?? symbol).toLowerCase()}`,
    stablecoinId: mover.id,
    label: `${symbol} weekly supply move`,
    metric: "supply-7d-usd",
    ...(mover.quantityEvidence ? { supplyValuationPriceUsd: mover.quantityEvidence.valuationPriceUsd } : {}),
    comparator: "abs-gte",
    thresholdValue: threshold,
    thresholdLabel: `${formatCurrency(threshold, 0)} 7d move`,
    symbol,
    candidateId,
    rationale: "Continued weekly expansion or contraction confirms durable float reallocation across issuers.",
  });
}

function gaugeTrigger(score: number, candidateId?: string): DigestNextTrigger | null {
  if (!Number.isFinite(score)) return null;
  const bandMin = (band: (typeof GAUGE_BAND_RANGES)[number]["band"]): number =>
    GAUGE_BAND_RANGES.find((range) => range.band === band)!.min;
  const surgeMin = bandMin("SURGE"); // 70
  const confidentMin = bandMin("CONFIDENT"); // 40
  const healthyMin = bandMin("HEALTHY"); // 10
  const neutralMin = bandMin("NEUTRAL"); // -10
  const cautiousMin = bandMin("CAUTIOUS"); // -40
  const stressMin = bandMin("STRESS"); // -70

  let comparator: "lt" | "lte" | "gte" = "lt";
  let threshold: number;
  let thresholdLabel: string;
  let label = "Bank Run Gauge pressure";
  let rationale = "Crossing the published gauge band boundary marks a shift toward broader redemption pressure across scored issuers.";

  if (score >= surgeMin) {
    comparator = "lt";
    threshold = confidentMin;
    thresholdLabel = `below +${confidentMin} (exits CONFIDENT)`;
    label = "Bank Run Gauge cooling";
    rationale = "Falling below the CONFIDENT boundary would mark peak mint momentum easing across scored issuers.";
  } else if (score >= confidentMin) {
    comparator = "gte";
    threshold = surgeMin;
    thresholdLabel = `+${surgeMin} or higher (SURGE)`;
    label = "Bank Run Gauge inflow surge";
    rationale = "Crossing into SURGE confirms broad issuance acceleration across the scored cohort.";
  } else if (score >= healthyMin) {
    comparator = "gte";
    threshold = confidentMin;
    thresholdLabel = `+${confidentMin} or higher (CONFIDENT)`;
    label = "Bank Run Gauge inflow momentum";
    rationale = "Crossing into CONFIDENT confirms sustained net mint demand across scored issuers.";
  } else if (score >= 5) {
    comparator = "gte";
    threshold = healthyMin;
    thresholdLabel = `+${healthyMin} or higher (HEALTHY)`;
    label = "Bank Run Gauge inflow momentum";
    rationale = "Crossing into HEALTHY confirms broad mint inflows across the scored cohort.";
  } else if (score >= neutralMin) {
    comparator = "lt";
    threshold = neutralMin;
    thresholdLabel = `below ${neutralMin} (enters CAUTIOUS)`;
  } else if (score >= cautiousMin) {
    comparator = "lt";
    threshold = cautiousMin;
    thresholdLabel = `below ${cautiousMin} (enters STRESS)`;
  } else if (score >= stressMin) {
    comparator = "lt";
    threshold = stressMin;
    thresholdLabel = `below ${stressMin} (enters CRISIS)`;
  } else {
    if (score <= -100) return null;
    comparator = "lte";
    threshold = Math.max(-100, roundToStep(score - 10, 5, "down"));
    thresholdLabel = `${formatScore(threshold)} or lower`;
    rationale = "Falling further inside CRISIS reflects intensifying net redemption pressure across scored issuers.";
  }

  return withDetail({
    id: "trigger:gauge",
    label,
    metric: "bank-run-gauge",
    comparator,
    thresholdValue: threshold,
    thresholdLabel,
    candidateId,
    rationale,
  });
}

function dewsTrigger(
  symbol: string,
  band: string,
  candidateId?: string,
  stablecoinId?: string,
): DigestNextTrigger | null {
  const currentRank = DEWS_BAND_RANK[band];
  if (currentRank == null || currentRank >= DEWS_BAND_RANK.DANGER) return null;
  // Always target the next worse published threat band so an already-ALERT coin
  // never arms a tautological stasis hit.
  const nextRank = currentRank + 1;
  const nextBand = Object.entries(DEWS_BAND_RANK).find(([, value]) => value === nextRank)?.[0] ?? "ALERT";
  const thresholdLabel = nextRank === DEWS_BAND_RANK.DANGER ? "DANGER" : `${nextBand} or worse`;
  return withDetail({
    id: `trigger:dews:${(stablecoinId ?? symbol).toLowerCase()}`,
    ...(stablecoinId != null ? { stablecoinId } : {}),
    label: `${symbol} DEWS escalation`,
    metric: "dews-band",
    comparator: "band-gte",
    thresholdValue: nextRank,
    thresholdLabel,
    symbol,
    candidateId,
    rationale: "Escalating into a higher DEWS threat band signals worsening liquidity, pool-balance, or peg stress.",
  });
}

function psiTrigger(score: number, candidateId?: string): DigestNextTrigger | null {
  if (!Number.isFinite(score)) return null;
  // Anchor to the next lower published PSI condition-band boundary (e.g. < 90
  // exits BEDROCK, < 75 enters TREMOR) rather than arbitrary fixed offsets.
  const currentBandIndex = PSI_CONDITION_BANDS.findIndex((entry) => score >= entry.min);
  const resolvedIndex = currentBandIndex === -1 ? PSI_CONDITION_BANDS.length - 1 : currentBandIndex;
  const currentBand = PSI_CONDITION_BANDS[resolvedIndex];
  const nextWorseBand = PSI_CONDITION_BANDS[resolvedIndex + 1];

  let threshold: number;
  let thresholdLabel: string;
  if (currentBand && nextWorseBand && currentBand.min > 0) {
    threshold = Number((currentBand.min - 0.1).toFixed(1));
    thresholdLabel = currentBand.band === "BEDROCK"
      ? `below ${currentBand.min} (exits BEDROCK)`
      : `below ${currentBand.min} (enters ${nextWorseBand.band})`;
  } else {
    threshold = Math.max(0, Math.floor(score - 5));
    if (threshold >= score) return null;
    thresholdLabel = `${threshold} or lower`;
  }

  return withDetail({
    id: "trigger:psi-score",
    label: "PSI band boundary",
    metric: "psi-score",
    comparator: "lte",
    thresholdValue: threshold,
    thresholdLabel,
    candidateId,
    rationale: "Crossing a published PSI condition-band boundary reflects broader market-wide peg stress.",
  });
}

function triggerHit(
  trigger: DigestNextTrigger,
  data: DigestInputData,
  previousData: DigestInputData | null,
  evidence?: DigestEvidence,
): Pick<DigestForwardLookOutcome, "status" | "detail"> {
  const threshold = trigger.thresholdValue;
  if (threshold == null) return { status: "pending", detail: "Trigger had no numeric threshold to evaluate." };
  if (trigger.metric === "depeg-bps" && trigger.symbol) return depegOutcome(trigger, data, threshold, previousData, evidence);
  if (trigger.metric === "supply-1d-usd" && trigger.symbol) return supply1dOutcome(trigger, data, threshold);
  if (trigger.metric === "supply-7d-usd" && trigger.symbol) return supply7dOutcome(trigger, data, threshold);
  if (trigger.metric === "bank-run-gauge") return gaugeOutcome(trigger, data, threshold);
  if (trigger.metric === "dews-band" && trigger.symbol) return dewsOutcome(trigger, threshold, evidence);
  if (trigger.metric === "psi-score") return psiOutcome(trigger, data, threshold);
  if (trigger.metric === "yield-apy" && trigger.symbol) return yieldOutcome(trigger, threshold, evidence);
  if (trigger.metric === "liquidity-score" && trigger.symbol) return liquidityOutcome(trigger, threshold, evidence);
  return { status: "pending", detail: "No evaluator exists for this trigger." };
}

function yieldOutcome(trigger: DigestNextTrigger, threshold: number, evidence?: DigestEvidence) {
  const anomaly = findTriggerTarget(evidence?.yields ?? [], trigger);
  if (!anomaly) {
    return { status: "unavailable" as const, detail: `${trigger.symbol} has no eligible current yield observation.` };
  }
  return {
    status: anomaly.currentApy <= threshold ? ("hit" as const) : ("pending" as const),
    detail: `${trigger.symbol} best APY is ${anomaly.currentApy}% versus ${trigger.thresholdLabel}.`,
  };
}

function liquidityOutcome(trigger: DigestNextTrigger, threshold: number, evidence?: DigestEvidence) {
  const shift = findTriggerTarget(evidence?.liquidity ?? [], trigger);
  if (!shift) {
    return {
      status: "unavailable" as const,
      detail: `${trigger.symbol} has no admitted comparable liquidity observation.`,
    };
  }
  const hit = trigger.comparator === "lte" ? shift.currentScore <= threshold : shift.currentScore >= threshold;
  return {
    status: hit ? ("hit" as const) : ("pending" as const),
    detail: `${trigger.symbol} liquidity score is ${shift.currentScore} versus ${trigger.thresholdLabel}.`,
  };
}

function depegOutcome(trigger: DigestNextTrigger, data: DigestInputData, threshold: number, previousData: DigestInputData | null, evidence?: DigestEvidence) {
  const depeg = findTriggerTarget(evidence?.activeDepegs ?? data.topDepegs, trigger);
  const previous = previousData ? findTriggerTarget(previousData.topDepegs, trigger) : undefined;
  if (!depeg) {
    const recovery = findTriggerTarget(evidence?.recoveredDepegs ?? [], trigger);
    if (recovery && previous?.startedAt != null && recovery.startedAt === previous.startedAt) {
      return { status: "missed" as const, detail: `${trigger.symbol} has a positively classified recovery closure.` };
    }
    return { status: "unavailable" as const, detail: `${trigger.symbol} has no current observation or matching recovery closure.` };
  }
  if (!previous || !previousData || !comparableDepegs(depeg, previous, data, previousData)) {
    return { status: "unavailable" as const, detail: `${trigger.symbol} lacks two fresh same-basis current observations; stored peak is historical context only.` };
  }
  const absBps = currentDepegBps(depeg, data.dataQuality?.generatedAt)!;
  return {
    status: absBps >= threshold ? "hit" as const : "pending" as const,
    detail: `${trigger.symbol} is now ${absBps} bps off peg versus ${trigger.thresholdLabel}.`,
  };
}

function supplyObservation<T extends { stablecoinId?: string; coin: string }>(
  rows: readonly T[],
  trigger: DigestNextTrigger,
): T | undefined {
  if (trigger.stablecoinId) return rows.find((row) => row.stablecoinId === trigger.stablecoinId);
  const matches = rows.filter((row) => row.coin.toUpperCase() === trigger.symbol?.toUpperCase());
  return matches.length === 1 ? matches[0] : undefined;
}

function supplyTriggerAmount(
  trigger: DigestNextTrigger,
  evidence: NonNullable<DigestInputData["biggestSupplyChange"]>["quantityEvidence"],
  legacyAmount: number | undefined,
  baseline: "dayAgo" | "weekAgo",
): number | null {
  const price = trigger.supplyValuationPriceUsd;
  if (price == null) return evidence == null ? legacyAmount ?? null : null;
  const checkpoint = evidence?.[baseline];
  if (!evidence || !checkpoint) return null;
  const amount = (evidence.current.quantity - checkpoint.quantity) * price;
  return Number.isFinite(amount) ? amount : null;
}

function supply1dOutcome(trigger: DigestNextTrigger, data: DigestInputData, threshold: number) {
  const velocity = supplyObservation(data.supplyVelocity ?? [], trigger);
  const amount = supplyTriggerAmount(trigger, velocity?.quantityEvidence, velocity?.change1d, "dayAgo");
  if (amount == null) return { status: "unavailable" as const, detail: `${trigger.symbol} has no current supply-velocity observation.` };
  return {
    status: Math.abs(amount) >= threshold ? "hit" as const : "missed" as const,
    detail: `${trigger.symbol} moved ${signedCurrency(amount)} over 1d versus ${trigger.thresholdLabel}.`,
  };
}

function supply7dOutcome(trigger: DigestNextTrigger, data: DigestInputData, threshold: number) {
  const symbol = trigger.symbol?.toUpperCase();
  const biggestChange = data.biggestSupplyChange;
  const biggestWeeklyChange = biggestChange
    && (trigger.stablecoinId != null
      ? biggestChange.id === trigger.stablecoinId
      : biggestChange.symbol.toUpperCase() === symbol)
    ? { coin: biggestChange.symbol, change7d: biggestChange.changeUsd, quantityEvidence: biggestChange.quantityEvidence }
    : null;
  const weeklyChange = supplyObservation(data.supplyChanges7d ?? [], trigger)
    ?? biggestWeeklyChange
    ?? supplyObservation(data.supplyVelocity ?? [], trigger);
  const amount = supplyTriggerAmount(trigger, weeklyChange?.quantityEvidence, weeklyChange?.change7d, "weekAgo");
  if (amount == null) return { status: "unavailable" as const, detail: `${trigger.symbol} has no current weekly supply observation.` };
  return {
    status: Math.abs(amount) >= threshold ? "hit" as const : "missed" as const,
    detail: `${trigger.symbol} moved ${signedCurrency(amount)} over 7d versus ${trigger.thresholdLabel}.`,
  };
}

function gaugeOutcome(trigger: DigestNextTrigger, data: DigestInputData, threshold: number) {
  const score = data.mintBurnFlows?.gaugeScore;
  if (score == null) return { status: "unavailable" as const, detail: "Bank Run Gauge is unavailable in the current input." };
  const hit = trigger.comparator === "gte"
    ? score >= threshold
    : trigger.comparator === "lt"
      ? score < threshold
      : score <= threshold;
  return {
    status: hit ? "hit" as const : "missed" as const,
    detail: `Bank Run Gauge is ${formatScore(score)} versus ${trigger.thresholdLabel}.`,
  };
}

function dewsOutcome(trigger: DigestNextTrigger, threshold: number, evidence?: DigestEvidence) {
  const coin = findTriggerTarget(evidence?.dews ?? [], trigger);
  const band = coin?.band;
  if (!band) return { status: "unavailable" as const, detail: `${trigger.symbol} has no current canonical DEWS observation.` };
  return {
    status: (DEWS_BAND_RANK[band] ?? 0) >= threshold ? "hit" as const : "missed" as const,
    detail: `${trigger.symbol} is ${band} versus ${trigger.thresholdLabel}.`,
  };
}

function psiOutcome(trigger: DigestNextTrigger, data: DigestInputData, threshold: number) {
  const score = data.stabilityIndex?.score;
  if (score == null) return { status: "unavailable" as const, detail: "PSI is unavailable in the current input." };
  return {
    status: score <= threshold ? "hit" as const : "missed" as const,
    detail: `PSI is ${formatScore(score)} versus ${trigger.thresholdLabel}.`,
  };
}
