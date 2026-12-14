import { abbreviateNumberParts } from "@shared/lib/format";
import { CURRENCY_TAB_ENUMERATED_PEGS, type YieldPegFilter } from "@/lib/yield-view-config";
import type { PegCurrency } from "@shared/types/core";

/**
 * TVL filter thresholds are curated round numbers, so the abbreviated value is
 * rendered unrounded ("$1B+", "$250M+"); anything below a million keeps the
 * grouped integer form.
 */
export function formatTvlOption(value: number): string {
  const parts = abbreviateNumberParts(value);
  if (!parts) return "N/A";
  const { short, suffix } = parts;
  if (value > 0 && (suffix === "T" || suffix === "B" || suffix === "M")) return `$${short}${suffix}+`;
  return `$${value.toLocaleString()}+`;
}

export function matchesYieldSearch(
  row: { symbol: string; name: string },
  query: string,
  consolidatedVariants?: readonly { symbol: string; name: string }[],
): boolean {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return true;
  if (
    row.symbol.toLowerCase().includes(normalized) ||
    row.name.toLowerCase().includes(normalized)
  ) {
    return true;
  }
  return (consolidatedVariants ?? []).some(
    (variant) =>
      variant.symbol.toLowerCase().includes(normalized) ||
      variant.name.toLowerCase().includes(normalized),
  );
}

export function matchesYieldPeg(peg: PegCurrency | null, filter: YieldPegFilter): boolean {
  if (filter === "all") return true;
  if (!peg) return false;
  if (filter === "non-usd") return peg !== "USD";
  if (filter === "aud-cad") return peg === "AUD" || peg === "CAD";
  if (filter === "other") return !CURRENCY_TAB_ENUMERATED_PEGS.has(peg);
  return peg === filter;
}
