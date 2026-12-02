import { DEAD_STABLECOINS } from "@shared/lib/dead-stablecoins";
import { CLIENT_ACTIVE_STABLECOINS, CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { parseTermMarkup, type TermMarkupSegment } from "@/lib/term-markup";

/**
 * First-mention coin links for editorial prose (weekly digests, blog posts).
 *
 * Only an unambiguous ticker links: a symbol shared by two tracked records
 * (the same rule as `hasCollidingSymbol` in `page-metadata.ts`) or by a
 * cemetery record never links, so "USDN" in a Neutrino retrospective cannot
 * resolve to a different live coin. Generic tokens (peg codes, short tickers,
 * dictionary words and generic acronyms, all-lowercase symbols) are skipped
 * because they read as ordinary words. Every tracked and cemetery symbol is
 * matched whole, longest first, before eligibility is decided, and `.`/`-`/`_`
 * joined to a letter or digit never end a token, so `USDC.m`, `USDC.e`,
 * `L-BOLD` or `KPK_USDC_Prime` never link (or spend) a partial `USDC`/`BOLD`.
 */

export interface CoinMention {
  id: string;
  symbol: string;
  name: string;
  href: string;
}

type CoinTextPart = { type: "text"; text: string } | { type: "coin"; coin: CoinMention; text: string };
export type CoinMentionPart = TermMarkupSegment | CoinTextPart;

const GENERIC_TOKENS = new Set([
  "API", "BTC", "CEX", "DEX", "ETF", "ETH", "PSI", "TVL", "DEWS", "MICA", "GENIUS",
  "AID", "BOLD", "BREAD", "CDP", "DOC", "HBD", "MAI", "MONEY", "SBC", "STT", "TBILL", "USG",
]);
/** A token never starts or ends inside a word, a `$`/`+`/`₮` suffix, or a `.`/`-` joined to a letter or digit. */
const TOKEN_START = "(?<![A-Za-z0-9$+_\u20AE]|[A-Za-z0-9][.-])";
const TOKEN_END = "(?![A-Za-z0-9$+_\u20AE]|[.-][A-Za-z0-9])";

function normalizeSymbol(symbol: string): string {
  return symbol.trim().toLowerCase();
}

function symbolsOf(coins: readonly { symbol: string }[]): string[] {
  return coins.map((coin) => coin.symbol.trim());
}

let mentionIndex: { bySymbol: ReadonlyMap<string, CoinMention>; pattern: RegExp | null } | null = null;

function getMentionIndex() {
  if (mentionIndex) return mentionIndex;
  const symbolCounts = new Map<string, number>();
  for (const symbol of [...CLIENT_TRACKED_STABLECOINS.map((coin) => coin.symbol), ...DEAD_STABLECOINS.map((coin) => coin.symbol)]) {
    const key = normalizeSymbol(symbol);
    symbolCounts.set(key, (symbolCounts.get(key) ?? 0) + 1);
  }
  const pegCodes = new Set(CLIENT_TRACKED_STABLECOINS.map((coin) => coin.flags.pegCurrency.toUpperCase()));
  const bySymbol = new Map<string, CoinMention>();
  for (const coin of CLIENT_ACTIVE_STABLECOINS) {
    const symbol = coin.symbol.trim();
    if (symbol.length < 3 || !/[A-Z]/.test(symbol) || !/^[A-Za-z0-9+.]+$/.test(symbol)) continue;
    if (GENERIC_TOKENS.has(symbol.toUpperCase()) || pegCodes.has(symbol.toUpperCase())) continue;
    if ((symbolCounts.get(normalizeSymbol(symbol)) ?? 0) !== 1) continue;
    bySymbol.set(symbol, { id: coin.id, symbol, name: coin.name, href: buildStablecoinUrl(coin.id) });
  }
  // Every registered symbol competes, longest first, so a compound (`USDC.m`)
  // is consumed whole and then skipped rather than linking its `USDC` prefix.
  const alternatives = [...new Set([...symbolsOf(CLIENT_TRACKED_STABLECOINS), ...symbolsOf(DEAD_STABLECOINS)])]
    .filter((symbol) => symbol.length > 0)
    .sort((left, right) => right.length - left.length || left.localeCompare(right))
    .map((symbol) => symbol.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"));
  mentionIndex = {
    bySymbol,
    pattern: bySymbol.size > 0
      // eslint-disable-next-line security/detect-non-literal-regexp -- registry symbols, fully escaped.
      ? new RegExp(`${TOKEN_START}(?:${alternatives.join("|")})${TOKEN_END}`, "g")
      : null,
  };
  return mentionIndex;
}

/**
 * Splits plain text into text and coin parts, linking each coin only the first
 * time it appears across every call that shares `seen`.
 */
export function splitCoinMentions(text: string, seen: Set<string>): CoinTextPart[] {
  const { bySymbol, pattern } = getMentionIndex();
  if (!pattern) return [{ type: "text", text }];
  const parts: CoinTextPart[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const coin = bySymbol.get(match[0]);
    if (!coin || seen.has(coin.id)) continue;
    seen.add(coin.id);
    if (match.index > lastIndex) parts.push({ type: "text", text: text.slice(lastIndex, match.index) });
    parts.push({ type: "coin", coin, text: match[0] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) parts.push({ type: "text", text: text.slice(lastIndex) });
  return parts;
}

/** Term markup first (glossary terms never link a coin), then first coin mentions in the remaining text. */
export function parseCoinMentionText(text: string, seen: Set<string>): CoinMentionPart[] {
  return parseTermMarkup(text).flatMap<CoinMentionPart>((segment) => (segment.type === "term" ? [segment] : splitCoinMentions(segment.text, seen)));
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const SKIPPED_TAGS = new Set(["a", "code", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "th", "script", "style"]);
const PROFILE_HREF = /^(?:https:\/\/pharos\.watch)?\/stablecoin\/([^/?#]+)\/?(?:[?#]|$)/;

/**
 * Rehype plugin: links the first prose mention of each unambiguous active coin
 * to its profile. Headings, code, table headers and existing links are left
 * alone, and a coin the author already links anywhere in the document is
 * never linked again.
 */
export function rehypeCoinMentions() {
  return (tree: HastNode) => {
    const seen = new Set<string>();
    const collectLinked = (node: HastNode) => {
      const href = node.tagName === "a" ? node.properties?.href : undefined;
      const linked = typeof href === "string" ? PROFILE_HREF.exec(href)?.[1] : undefined;
      if (linked) seen.add(linked);
      node.children?.forEach(collectLinked);
    };
    collectLinked(tree);
    const visit = (node: HastNode) => {
      if (!node.children || (node.tagName && SKIPPED_TAGS.has(node.tagName))) return;
      node.children = node.children.flatMap((child): HastNode[] => {
        if (child.type !== "text" || !child.value) {
          visit(child);
          return [child];
        }
        return splitCoinMentions(child.value, seen).map((part) =>
          part.type === "text"
            ? { type: "text", value: part.text }
            : {
              type: "element",
              tagName: "a",
              properties: { href: part.coin.href, title: part.coin.name },
              children: [{ type: "text", value: part.text }],
            });
      });
    };
    visit(tree);
  };
}
