import {
  CLIENT_TRACKED_META_BY_ID,
  CLIENT_TRACKED_STABLECOINS,
} from "@shared/lib/stablecoins/client-registry";
import {
  formatDepegEventTitleForSubject,
  type DepegEventDisplayInput,
} from "./depeg-event-display";

const SHARED_TRACKED_SYMBOLS: ReadonlySet<string> = (() => {
  const counts = new Map<string, number>();
  for (const coin of CLIENT_TRACKED_STABLECOINS) {
    const key = coin.symbol.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key));
})();

function stripLeadingOrTrailingSymbol(name: string, symbolLower: string): string {
  const lower = name.toLowerCase();
  if (lower.startsWith(`${symbolLower} `)) {
    return name.slice(symbolLower.length).trim();
  }
  if (lower.endsWith(` ${symbolLower}`)) {
    return name.slice(0, name.length - symbolLower.length).trim();
  }
  return name;
}

/**
 * Returns a concise issuer/coin-name qualifier when a depeg event's ticker is
 * shared by more than one tracked coin (e.g. USDX, USDA, msUSD, reUSD).
 */
function resolveSharedTickerQualifier(
  event: Pick<DepegEventDisplayInput, "stablecoinId" | "symbol">,
): string | null {
  const symbolLower = event.symbol.trim().toLowerCase();
  if (!SHARED_TRACKED_SYMBOLS.has(symbolLower)) return null;

  const coin = CLIENT_TRACKED_META_BY_ID.get(event.stablecoinId);
  if (coin) {
    const trimmedName = coin.name.trim();
    if (trimmedName.toLowerCase() !== symbolLower) {
      const stripped = stripLeadingOrTrailingSymbol(trimmedName, symbolLower);
      return stripped || trimmedName;
    }
  }

  const slugPrefix = `${symbolLower}-`;
  const slugTail = event.stablecoinId.toLowerCase().startsWith(slugPrefix)
    ? event.stablecoinId.slice(slugPrefix.length)
    : event.stablecoinId;
  const derived = slugTail
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
  return derived || null;
}

/**
 * Search-snippet <title>: fits "<title> | Pharos" in 70 characters, dropping
 * the figure before its qualifier. Disambiguates shared tickers with an
 * issuer/coin-name qualifier so same-symbol events stay distinct in SERPs.
 */
export function buildDepegEventMetaTitle(event: DepegEventDisplayInput, includeTime: boolean): string {
  const sharedQualifier = resolveSharedTickerQualifier(event);
  const subject = sharedQualifier ? `${event.symbol} (${sharedQualifier})` : event.symbol;
  return formatDepegEventTitleForSubject(event, subject, includeTime);
}
