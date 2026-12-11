import type {
  DigestEditorialCandidate,
  DigestForwardLookOutcome,
  DigestInputData,
  DigestNextTrigger,
} from "@shared/types/digest";
import { formatCurrency } from "@shared/lib/format";
import { isMaterialDigestGaugeShare } from "@shared/lib/digest-mint-burn-admission";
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

/**
 * Apply lifecycle rules against the previous edition's triggers:
 * - Sticky condition: an already-armed trigger keeps its complete original
 *   condition, so daily metric drift or a direction reversal cannot move the
 *   goalpost or turn a pending condition into an unrelated hit.
 * - Re-arm on a hit or a confirmed replacement of the armed depeg incident.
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
  const previous = previousTriggers.get(trigger.id);
  if (!previous || (previous.supplyValuationPriceUsd == null) !== (trigger.supplyValuationPriceUsd == null)) return trigger;
  if (trigger.metric === "depeg-bps" && previousData) {
    // The public trigger ID follows the coin, but the threshold and TTL
    // belong to the incident. Missing evidence alone proves no replacement.
    const prior = findTriggerTarget(previousData.topDepegs, previous);
    const current = findTriggerTarget(evidence?.activeDepegs ?? data.topDepegs, trigger);
    if (prior?.stablecoinId && prior.stablecoinId === current?.stablecoinId &&
        prior.startedAt != null && current.startedAt != null && prior.startedAt !== current.startedAt) return trigger;
  }
  if (previous.thresholdValue != null && triggerHit(previous, data, previousData, evidence).status === "hit") {
    return trigger;
  }
  const repeatedCount = (previous.repeatedCount ?? 0) + 1;
  if (repeatedCount >= TRIGGER_MAX_EDITIONS) return null;
  // Render from the retained condition as a whole: a fresh comparator paired
  // with the old threshold can turn a reversal into an immediate false hit.
  return { ...previous, detail: triggerDetail(previous), repeatedCount };
}

type TriggerWithoutDetail = Omit<DigestNextTrigger, "detail">;

/** Reader-facing condition sentence, rendered from the trigger's own threshold. */
function triggerDetail(trigger: TriggerWithoutDetail): string {
  const symbol = trigger.symbol ?? "";
  const threshold = trigger.thresholdValue ?? 0;
  switch (trigger.metric) {
    case "yield-apy":
      return `If ${symbol}'s best APY falls back to ${threshold}%, the anomaly is cooling.`;
    case "liquidity-score":
      return `If ${symbol}'s DEX liquidity score ${trigger.comparator === "lte" ? "falls to" : "climbs to"} ${threshold}, the move has follow-through.`;
    case "depeg-bps":
      return `If ${symbol} reaches ${trigger.thresholdLabel}, the next digest should treat it as a stronger peg-stress signal.`;
    case "supply-1d-usd":
      return `If ${symbol} moves at least ${formatCurrency(threshold, 0)} in one day, the supply story graduates from drift to rotation.`;
    case "supply-7d-usd":
      return `If ${symbol}'s 7d supply move clears ${formatCurrency(threshold, 0)}, the market-structure story has follow-through.`;
    case "bank-run-gauge":
      return `If the Bank Run Gauge falls to ${trigger.thresholdLabel}, flow stress becomes the next lead candidate.`;
    case "dews-band":
      return `If ${symbol} remains ${trigger.thresholdLabel}, the risk signal survives the first-day band-change noise test.`;
    case "psi-score":
      return `If PSI falls to ${trigger.thresholdLabel}, tomorrow's story should shift from PSI band context to active deterioration.`;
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
      status: expired ? ("expired" as const) : result.status,
      detail: expired
        ? `${result.detail} Trigger expired after ${TRIGGER_MAX_EDITIONS} editions without firing.`
        : result.detail,
      sourceDate,
    };
  });
}

function triggerForCandidate(
  candidate: DigestEditorialCandidate,
  data: DigestInputData,
): DigestNextTrigger | null {
  const symbol = candidate.symbols[0]?.toUpperCase();
  if (candidate.kind === "depeg" && symbol) {
    // Candidate ids embed the stablecoinId ("depeg:<id>:active"); prefer it so
    // same-symbol coins (the two USDAs) cannot cross-match.
    const candidateCoinId = candidate.id.split(":")[1];
    const depeg =
      data.topDepegs.find((entry) => entry.stablecoinId != null && entry.stablecoinId === candidateCoinId) ??
      data.topDepegs.find((entry) => entry.symbol.toUpperCase() === symbol);
    return depeg ? depegTrigger(depeg, data.dataQuality?.generatedAt, candidate.id) : null;
  }
  if (candidate.kind === "supply" && symbol) {
    const velocity = (data.supplyVelocity ?? []).find((entry) => entry.coin.toUpperCase() === symbol);
    return velocity ? supplyVelocityTrigger(velocity, candidate.id) : null;
  }
  if (candidate.kind === "market" && data.biggestSupplyChange) {
    return weeklySupplyTrigger(data.biggestSupplyChange, candidate.id);
  }
  if (candidate.kind === "mint-burn" && data.mintBurnFlows) {
    if (candidate.id !== "mint-burn:flight-to-quality") {
      const pressure = data.mintBurnFlows.topPressure.find((entry) => entry.symbol.toUpperCase() === symbol);
      if (!isMaterialDigestGaugeShare(pressure?.gaugeWeightShare)) return null;
    }
    return gaugeTrigger(data.mintBurnFlows.gaugeScore, candidate.id);
  }
  if (candidate.kind === "dews" && symbol) {
    const changed = data.dewsStress?.bandChanges.find((entry) => entry.symbol.toUpperCase() === symbol);
    const elevated = data.dewsStress?.elevatedCoins.find((entry) => entry.symbol.toUpperCase() === symbol);
    return changed || elevated
      ? dewsTrigger(symbol, changed?.to ?? elevated?.band ?? "ALERT", candidate.id)
      : null;
  }
  if (candidate.kind === "psi" && data.stabilityIndex) {
    return psiTrigger(data.stabilityIndex.score, candidate.id);
  }
  // Yield/liquidity candidates dominated the usable set during the July 2026
  // chronic era but had no evaluator, so triggers degenerated to the same
  // depeg+PSI pair for three straight weeks.
  if (candidate.kind === "yield" && symbol) {
    const anomaly = (data.yieldAnomalies ?? []).find((entry) => entry.symbol.toUpperCase() === symbol);
    return anomaly ? yieldTrigger(anomaly, candidate.id) : null;
  }
  if (candidate.kind === "liquidity" && symbol) {
    const shift = (data.liquidityShifts ?? []).find((entry) => entry.symbol.toUpperCase() === symbol);
    return shift ? liquidityTrigger(shift, candidate.id) : null;
  }
  return null;
}

function yieldTrigger(
  anomaly: NonNullable<DigestInputData["yieldAnomalies"]>[number],
  candidateId?: string,
): DigestNextTrigger {
  const symbol = anomaly.symbol.toUpperCase();
  const threshold = Math.round(anomaly.apy7d * 1.2 * 10) / 10;
  return withDetail({
    id: `trigger:yield:${symbol.toLowerCase()}`,
    label: `${symbol} yield anomaly cooling`,
    metric: "yield-apy",
    comparator: "lte",
    thresholdValue: threshold,
    thresholdLabel: `${threshold}% APY`,
    symbol,
    candidateId,
    rationale: "An APY back near its 7d average means the spike anomaly resolved rather than persisting.",
  });
}

function liquidityTrigger(
  shift: NonNullable<DigestInputData["liquidityShifts"]>[number],
  candidateId?: string,
): DigestNextTrigger {
  const symbol = shift.symbol.toUpperCase();
  const worsening = shift.scoreDelta < 0;
  const threshold = Math.round(worsening ? shift.currentScore - 8 : shift.currentScore + 8);
  return withDetail({
    id: `trigger:liquidity:${symbol.toLowerCase()}`,
    label: worsening ? `${symbol} liquidity decay continuing` : `${symbol} liquidity recovery continuing`,
    metric: "liquidity-score",
    comparator: worsening ? "lte" : "gte",
    thresholdValue: threshold,
    thresholdLabel: `liquidity score ${threshold}`,
    symbol,
    candidateId,
    rationale: worsening
      ? "A second 8-point drop confirms structural depth loss rather than a one-day rebalance."
      : "A second 8-point gain confirms depth genuinely returning.",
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
    rationale: "A wider deviation raises market-impact severity and lead priority.",
  });
}

function supplyVelocityTrigger(
  velocity: NonNullable<DigestInputData["supplyVelocity"]>[number],
  candidateId?: string,
): DigestNextTrigger {
  const threshold = roundToStep(Math.max(Math.abs(velocity.change1d) * 1.25, 10_000_000), 5_000_000, "up");
  const symbol = velocity.coin.toUpperCase();
  return withDetail({
    id: `trigger:supply-1d:${symbol.toLowerCase()}`,
    ...(velocity.stablecoinId != null ? { stablecoinId: velocity.stablecoinId } : {}),
    label: `${symbol} 1d supply velocity`,
    metric: "supply-1d-usd",
    ...(velocity.quantityEvidence ? { supplyValuationPriceUsd: velocity.quantityEvidence.valuationPriceUsd } : {}),
    comparator: "abs-gte",
    thresholdValue: threshold,
    thresholdLabel: `${formatCurrency(threshold, 0)} 1d move`,
    symbol,
    candidateId,
    rationale: "A larger one-day supply move confirms whether the velocity signal is still building.",
  });
}

function weeklySupplyTrigger(
  mover: NonNullable<DigestInputData["biggestSupplyChange"]>,
  candidateId?: string,
): DigestNextTrigger {
  const threshold = roundToStep(Math.max(Math.abs(mover.changeUsd) * 1.1, 25_000_000), 10_000_000, "up");
  const symbol = mover.symbol.toUpperCase();
  return withDetail({
    id: `trigger:supply-7d:${symbol.toLowerCase()}`,
    stablecoinId: mover.id,
    label: `${symbol} weekly supply move`,
    metric: "supply-7d-usd",
    ...(mover.quantityEvidence ? { supplyValuationPriceUsd: mover.quantityEvidence.valuationPriceUsd } : {}),
    comparator: "abs-gte",
    thresholdValue: threshold,
    thresholdLabel: `${formatCurrency(threshold, 0)} 7d move`,
    symbol,
    candidateId,
    rationale: "The largest weekly mover stays editorially useful only if the move keeps scaling.",
  });
}

function gaugeTrigger(score: number, candidateId?: string): DigestNextTrigger {
  const threshold = score < 0 ? roundToStep(score - 5, 5, "down") : -10;
  return withDetail({
    id: "trigger:gauge",
    label: "Bank Run Gauge pressure",
    metric: "bank-run-gauge",
    comparator: "lte",
    thresholdValue: threshold,
    thresholdLabel: `${formatScore(threshold)} or lower`,
    candidateId,
    rationale: "A lower gauge reading would confirm holder pressure instead of one-day noise.",
  });
}

function dewsTrigger(symbol: string, band: string, candidateId?: string): DigestNextTrigger {
  const rank = Math.max(DEWS_BAND_RANK[band] ?? 2, DEWS_BAND_RANK.ALERT);
  const label = Object.entries(DEWS_BAND_RANK).find(([, value]) => value === rank)?.[0] ?? "ALERT";
  return withDetail({
    id: `trigger:dews:${symbol.toLowerCase()}`,
    label: `${symbol} DEWS severity`,
    metric: "dews-band",
    comparator: "band-gte",
    thresholdValue: rank,
    thresholdLabel: `${label} or worse`,
    symbol,
    candidateId,
    rationale: "A sustained or worsening DEWS band is stronger than a single transition.",
  });
}

function psiTrigger(score: number, candidateId?: string): DigestNextTrigger {
  const threshold = Math.max(0, Math.floor(score - 2));
  return withDetail({
    id: "trigger:psi-score",
    label: "PSI deterioration",
    metric: "psi-score",
    comparator: "lte",
    thresholdValue: threshold,
    thresholdLabel: `${threshold} or lower`,
    candidateId,
    rationale: "A two-point PSI drop is large enough to change how the PSI band frames the day.",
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
  return {
    status: score <= threshold ? "hit" as const : "missed" as const,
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
