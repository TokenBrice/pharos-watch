import type { DigestInputData, DigestRiskTapeItem } from "@shared/types/digest";
import type { PsiConditionBand } from "@shared/types/stability-constants";
import { formatCurrency } from "@shared/lib/format";
import { isCriticalDepegRisk } from "@shared/lib/digest-risk";
import { formatScore, signedCurrency } from "../digest/editorial/digest-intelligence-utils";
import { ACTIVE_DEPEGS_DEGRADED_SOURCE } from "../digest/editorial/digest-input-quality";

const PSI_TONE = {
  BEDROCK: "positive",
  STEADY: "neutral",
  TREMOR: "warning",
  FRACTURE: "critical",
  CRISIS: "critical",
  MELTDOWN: "critical",
} as const satisfies Record<PsiConditionBand, DigestRiskTapeItem["tone"]>;

export function getGaugeRiskTapeTone(score: number): "warning" | "positive" | "neutral" {
  return score < -20 ? "warning" : score > 20 ? "positive" : "neutral";
}

function formatSignedBps(bps: number): string {
  return `${bps >= 0 ? "+" : ""}${bps} bps`;
}

export function buildRiskTape(data: DigestInputData): DigestRiskTapeItem[] {
  const items: DigestRiskTapeItem[] = [];

  if (data.stabilityIndex) {
    const band = data.stabilityIndex.band;
    items.push({
      id: "risk-tape:psi",
      label: "PSI",
      value: `${formatScore(data.stabilityIndex.score)} ${band}`,
      tone: PSI_TONE[band as PsiConditionBand] ?? "neutral",
      detail: `Severity ${formatScore(data.stabilityIndex.components.severity)}, breadth ${formatScore(data.stabilityIndex.components.breadth)}.`,
    });
  }

  const depegsUnavailable = data.activeDepegCount == null
    || (data.degradedSources?.includes(ACTIVE_DEPEGS_DEGRADED_SOURCE) ?? false);
  const hasActiveDepegs = !depegsUnavailable && data.activeDepegCount != null && data.activeDepegCount > 0;
  const topDepeg = hasActiveDepegs
    ? data.topDepegs.find((depeg) => !depeg.suppressReason) ?? data.topDepegs[0]
    : undefined;
  const topDepegBps = topDepeg ? topDepeg.currentBps ?? topDepeg.bps : null;
  items.push({
    id: "risk-tape:depegs",
    label: "Depegs",
    value:
      topDepeg && topDepegBps != null
        ? `${topDepeg.symbol} ${formatSignedBps(topDepegBps)}${topDepeg.currentBps == null ? " historical peak" : ""}`
        : depegsUnavailable
          ? "Unavailable"
          : hasActiveDepegs ? `${data.activeDepegCount} active` : "None active",
    tone: topDepeg && topDepegBps != null
      ? (isCriticalDepegRisk({ bps: topDepegBps, mcapUsd: topDepeg.mcapUsd }) ? "critical" : "warning")
      : depegsUnavailable
        ? "neutral"
        : hasActiveDepegs ? "warning" : "positive",
    detail: topDepeg
      ? `${data.activeDepegCount} active; ${formatCurrency(topDepeg.mcapUsd, 0)} mcap on top signal.`
      : depegsUnavailable
        ? "Active depegs could not be read for this edition."
        : hasActiveDepegs
          ? `${data.activeDepegCount} active; severity and supply unavailable.`
          : "No active peg breaks in the digest input.",
  });

  if (data.mintBurnFlows) {
    const { classificationReason, classificationSource, flightToQuality, gaugeBand, gaugeScore } = data.mintBurnFlows;
    items.push({
      id: "risk-tape:gauge",
      label: "Gauge",
      value: `${formatScore(gaugeScore)} ${gaugeBand}`,
      tone: getGaugeRiskTapeTone(gaugeScore),
      detail:
        classificationSource === "unavailable"
          ? `Flight-to-quality classification unavailable${classificationReason ? ` (${classificationReason})` : ""}.`
          : flightToQuality.active
            ? "Flight-to-quality is active."
            : "No flight-to-quality flag.",
    });
  }

  if (data.dewsStress) {
    const alertPlus =
      data.dewsStress.bandCounts.alert + data.dewsStress.bandCounts.warning + data.dewsStress.bandCounts.danger;
    const { bandChangeCount, alertPlusMcapUsd, alertPlusSupplyCoverage } = data.dewsStress;
    const changes = bandChangeCount == null
      ? "Band-change count unavailable."
      : `${bandChangeCount} band change${bandChangeCount === 1 ? "" : "s"} in the last 24h.`;
    const supply = alertPlusMcapUsd == null || !alertPlusSupplyCoverage
      ? "ALERT+ supply unavailable."
      : alertPlusSupplyCoverage.complete
        ? `${formatCurrency(alertPlusMcapUsd, 0)} ALERT+ supply.`
        : `${formatCurrency(alertPlusMcapUsd, 0)} ALERT+ known supply subtotal (${alertPlusSupplyCoverage.observedCount} observed, ${alertPlusSupplyCoverage.unavailableCount} unavailable).`;
    items.push({
      id: "risk-tape:dews",
      label: "DEWS",
      value: `${alertPlus} ALERT+`,
      tone: data.dewsStress.bandCounts.danger > 0 ? "critical" : alertPlus > 0 ? "warning" : "positive",
      detail: `${changes} ${supply}`,
    });
  }

  if (data.biggestSupplyChange) {
    const changeUsd = data.biggestSupplyChange.changeUsd;
    items.push({
      id: "risk-tape:supply",
      label: "Supply",
      value: `${data.biggestSupplyChange.symbol} ${signedCurrency(changeUsd)}`,
      tone: changeUsd < 0
        ? (Math.abs(changeUsd) >= 100_000_000 ? "warning" : "neutral")
        : (changeUsd >= 100_000_000 ? "positive" : "neutral"),
      detail: "Largest 7d supply mover.",
    });
  }

  return items.slice(0, 5);
}
