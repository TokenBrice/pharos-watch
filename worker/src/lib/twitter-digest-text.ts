import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { logWorkerEventArgs } from "./structured-log";

const TRACKED_CASHTAG_SYMBOLS = [...new Set(WORKER_ACTIVE_STABLECOINS.map(({ symbol }) => symbol))];
const PROSE_SYMBOLS = new Set(["NET", "CASH", "MONEY", "BOLD", "DOC", "MAI", "AID", "BUCK"]);

function ambiguousSymbol(symbol: string): boolean {
  return symbol.length === 1 || PROSE_SYMBOLS.has(symbol.toUpperCase());
}

function parseDigestMetadata(value: unknown, allowNested = true): Record<string, unknown> | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const metadata = candidate as Record<string, unknown>;
  if (allowNested && metadata.meta !== undefined) {
    return parseDigestMetadata(metadata.meta, false) ?? metadata;
  }
  return metadata;
}

function trackedSymbol(value: string): string | null {
  const trimmed = value.trim();
  const normalized = (trimmed.startsWith("$") ? trimmed.slice(1) : trimmed).toUpperCase();
  if (!/^[A-Z]{1,6}$/.test(normalized)) return null;
  return TRACKED_CASHTAG_SYMBOLS.find((symbol) => symbol.toUpperCase() === normalized) ?? null;
}

function preferredCashtagSymbols(value: unknown): string[] {
  const metadata = parseDigestMetadata(value);
  if (!metadata) return [];
  const symbols: string[] = [];
  const leadSignalId = metadata.leadSignalId;
  if (typeof leadSignalId === "string") {
    for (const token of leadSignalId.split(/[^A-Za-z0-9]+/)) {
      const symbol = token ? trackedSymbol(token) : null;
      if (symbol && !symbols.some((existing) => existing.toUpperCase() === symbol.toUpperCase())) {
        symbols.push(symbol);
      }
    }
  }
  const coins = metadata.coins;
  if (Array.isArray(coins)) {
    for (const [index, coin] of coins.entries()) {
      if (typeof coin !== "string") continue;
      const symbol = trackedSymbol(coin);
      if (symbol && ambiguousSymbol(symbol) && (index !== 0 || leadSignalId)) continue;
      if (symbol && !symbols.some((existing) => existing.toUpperCase() === symbol.toUpperCase())) {
        symbols.push(symbol);
      }
    }
  }
  return symbols;
}

function injectCashtags(text: string, digestMetadata?: unknown): string {
  // Only the declared subject can earn a cashtag. Keep the registry spelling
  // and strip any other model-supplied ticker prefixes (never dollar amounts).
  const plain = text.replace(/\$(?=[A-Za-z])/g, "");
  const words = [...plain.matchAll(/\b[A-Za-z]{1,6}\b/g)];
  for (const symbol of preferredCashtagSymbols(digestMetadata)) {
    const match = words.find(({ 0: word, index }) =>
      word.toUpperCase() === symbol.toUpperCase()
      && !(word.length === 1 && plain[index + 1] === ".")
      && (!ambiguousSymbol(symbol) || word === symbol));
    if (match) return plain.slice(0, match.index) + `$${symbol}` + plain.slice(match.index + symbol.length);
  }
  return plain;
}

function truncateToFit(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  const cut = text.lastIndexOf(" ", maxLen - 1);
  return (cut > 0 ? text.slice(0, cut) : text.slice(0, maxLen - 1)) + "…";
}

export function renderDigestTweet(
  digestTitle: string,
  digestText: string,
  mapHook?: string | null,
  digestMetadata?: unknown,
) {
  const max = 270;
  const titlePrefix = digestTitle ? `${digestTitle.replace(/\$(?=[A-Za-z])/g, "")}\n\n` : "";
  let text = digestText;
  const tail = text.slice(digestTitle.length);
  if (digestTitle && text.toLowerCase().startsWith(digestTitle.toLowerCase())
    && (!tail || /^[\s:\u2013\u2014-]/.test(tail))) {
    text = tail.replace(/^[\s:\u2013\u2014-]+/, "").trim();
  }
  const tagged = injectCashtags(text, digestMetadata);
  const mapSuffix = mapHook && /^Map: \d{1,2} [A-Za-z]{3,4}$/.test(mapHook) ? `\n\n${mapHook}` : "";
  const available = max - titlePrefix.length - mapSuffix.length;
  const fittedText = truncateToFit(tagged, available);
  if (fittedText !== tagged) {
    logWorkerEventArgs("lib", "warn", `[twitter] Tweet truncated: ${tagged.length} chars -> ${fittedText.length} chars (limit ${available})`);
  }
  const copy = truncateToFit(`${titlePrefix}${fittedText}`, max - mapSuffix.length).trimEnd();
  return { text: copy + mapSuffix, modelEnd: copy.length };
}
