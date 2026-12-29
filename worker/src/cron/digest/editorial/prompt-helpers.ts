import type { DigestSafetyContext } from "@shared/types/digest";
import { DigestSafetyMapCaptureSchema, type DigestSafetyMapCapture } from "@shared/types/digest-safety-map-contract";
import { formatCurrency } from "@shared/lib/format";
import { MATERIAL_DIGEST_GAUGE_SHARE } from "@shared/lib/digest-mint-burn-admission";

export const SUPPLY_ACCOUNTING_RULES = [
  "SUPPLY ACCOUNTING.",
  "Token supply, protocol TVL, and vault NAV measure different things. A supply contraction or mint/burn event alone does not establish investor withdrawals, capital flight, lost backing, or a bank run. Describe the measured token change; attribute its cause only when independent evidence establishes it.",
  `The Bank Run Gauge is weighted by scored tracked-chain supply, not by net flow size or intensity. A coin below ${MATERIAL_DIGEST_GAUGE_SHARE * 100}% of scored weight is negligible: never link its flow to aggregate gauge movement, even by juxtaposition ('as the gauge fell'), and omit sub-1% weights from prose. Unknown weight share permits no attribution. Only quote exact gauge point contributions when the evidence provides them.`,
].join("\n");

export const USDAI_ACCOUNTING_NOTE =
  "USDai/sUSDai accounting note: USDai is a PYUSD-backed base token; sUSDai holds unallocated USDai and loan positions. Loan deployment can burn USDai to release PYUSD, and repayments can mint USDai again, so a USDai supply decline can reflect deployment rather than capital leaving USD.AI (do not assume deployment either without evidence). Never substitute protocol TVL for USDai supply or add all USDai supply to sUSDai NAV, which double-counts vault-held USDai.";

const USDAI_SYMBOLS = new Set(["USDAI", "SUSDAI"]);

export function isUsdAiSymbol(symbol: string | undefined): boolean {
  return symbol != null && USDAI_SYMBOLS.has(symbol.toUpperCase());
}

export function sanitizeLegacyHistoryText(value: string): string {
  return value
    .replace(/[\u2012-\u2015]/g, ",")
    .replace(/\bquietly\s+significant\b/gi, "gradually material");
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
