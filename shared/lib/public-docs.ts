import PUBLIC_DOC_SOURCE_FILES from "./public-doc-manifest.json";

export const DOC_GROUPS = ["methodology"] as const;
export type DocGroup = (typeof DOC_GROUPS)[number];

export interface PublicDocRelatedRoute {
  href: string;
  /** The route's own visible `<h1>`, so links to it use exact-match anchor text. */
  label: string;
}

export interface PublicDoc {
  /** Filename within /docs. Keep this to a single checked-in Markdown filename. */
  source: string;
  /** URL slug at /docs/<slug>/. */
  slug: string;
  /** Short human title for the index page. */
  title: string;
  /**
   * Visible `<h1>` when `title` alone would repeat the governed route's own
   * `<h1>` (SEO plan W3.4; `check-seo-static` bans the collision).
   */
  heading?: string;
  /** Optional search-phrased `<title>` (before the " | Pharos" suffix); defaults to "{title} Methodology". */
  seoTitle?: string;
  /** One-sentence summary for index pages, llms.txt, metadata, and markdown front matter. */
  summary: string;
  /** Group for index-page grouping and llms.txt ordering. */
  group: DocGroup;
  /** Optional live Pharos product surface governed by this specification. */
  relatedRoute?: PublicDocRelatedRoute;
}

const PUBLIC_DOC_METADATA: Readonly<Record<string, Omit<PublicDoc, "source">>> = {
  "classification.md": {
    slug: "classification",
    title: "Classification",
    summary:
      "Stablecoin classification methodology for peg currencies, backing models, governance labels, commodity pegs, lifecycle status, and taxonomy pages.",
    group: "methodology",
    relatedRoute: { href: "/coverage/", label: "Coverage Matrix" },
  },
  "listing-policy.md": {
    slug: "listing-policy",
    title: "Stablecoin Listing Policy",
    summary:
      "How Pharos admits, classifies, quarantines, delists, and preserves stablecoin records while separating catalog policy from runtime pricing failures.",
    group: "methodology",
    relatedRoute: { href: "/coverage/", label: "Coverage Matrix" },
  },
  "pricing-pipeline.md": {
    slug: "pricing-pipeline",
    title: "Pricing Pipeline",
    summary:
      "How Pharos computes stablecoin prices: source consensus, peg-aware validation, fallback enrichment, stale-data handling, and override policy.",
    group: "methodology",
  },
  "depeg-detection.md": {
    slug: "depeg-detection",
    title: "Depeg Detection",
    summary:
      "Depeg detection methodology covering two-stage confirmation, peg-score inputs, severity bands, event lifecycle, and recovery handling.",
    group: "methodology",
    relatedRoute: { href: "/depeg/", label: "Depeg Tracker" },
  },
  "dews.md": {
    slug: "dews",
    title: "DEWS",
    summary:
      "Depeg Early Warning System methodology: DEWS formula, stress sub-signals, bands, downgrade gates, and API response contract.",
    group: "methodology",
    relatedRoute: { href: "/depeg/", label: "Depeg Tracker" },
  },
  "blacklist-tracker.md": {
    slug: "blacklist-tracker",
    title: "Blacklist Tracker",
    summary:
      "Blacklist Tracker methodology for stablecoin freezes, releases, wipes, event coverage, frozen-balance valuation, and direct versus upstream exposure.",
    group: "methodology",
    relatedRoute: { href: "/freezewatch/", label: "FreezeWatch" },
  },
  "dex-liquidity.md": {
    slug: "dex-liquidity",
    title: "DEX Liquidity",
    heading: "DEX Liquidity Methodology",
    seoTitle: "DEX Liquidity Score Methodology for Stablecoins",
    summary:
      "DEX Liquidity Score methodology for stablecoins: pool discovery, depth scoring, durability, pair diversity, cross-validation, and risk bands.",
    group: "methodology",
    relatedRoute: { href: "/liquidity/", label: "DEX Liquidity" },
  },
  "stability-index.md": {
    slug: "stability-index",
    title: "Pharos Stability Index",
    heading: "Pharos Stability Index Specification",
    seoTitle: "Stablecoin Stability Index (PSI) Methodology",
    summary:
      "Pharos Stability Index methodology explaining the PSI formula, active universe, stress bands, storage model, API surface, and replay rules.",
    group: "methodology",
    relatedRoute: { href: "/stability-index/", label: "Pharos Stability Index" },
  },
  "report-cards.md": {
    slug: "report-cards",
    title: "Safety Scores Methodology",
    seoTitle: "Safety Scores Methodology: Report Card Reference",
    summary:
      "Stablecoin Safety Score and report-card methodology for Backing, Exit, Economic Control, peg behavior, dependency exposure, evidence constraints, and portfolios.",
    group: "methodology",
    relatedRoute: { href: "/safety-scores/", label: "Safety Scores" },
  },
  "redemption-backstops.md": {
    slug: "redemption-backstops",
    title: "Redemption Backstops",
    summary:
      "Redemption Backstops methodology for standalone route scoring, redemption terms, Exit pillar evidence, operational disclosures, and stored review evidence.",
    group: "methodology",
    relatedRoute: { href: "/safety-scores/", label: "Safety Scores" },
  },
  "chain-health.md": {
    slug: "chain-health",
    title: "Chain Health",
    summary:
      "Chain Health Score methodology for stablecoin networks: supply concentration, venue health, deployment coverage, risk factors, and score bands.",
    group: "methodology",
    relatedRoute: { href: "/chains/", label: "Chains" },
  },
  "mint-burn-flows.md": {
    slug: "mint-burn-flows",
    title: "Mint Burn Flows",
    heading: "Mint and Burn Flow Methodology",
    summary:
      "Mint and burn flow methodology covering issuance-chain ingestion, pressure scoring, Bank Run Gauge inputs, reconciliation, and backfills.",
    group: "methodology",
    relatedRoute: { href: "/flows/", label: "Mint/Burn Flows" },
  },
  "yield-intelligence.md": {
    slug: "yield-intelligence",
    title: "Yield Intelligence",
    heading: "Yield Intelligence Specification",
    seoTitle: "Stablecoin Yield Score: How APY Risk Is Rated",
    summary:
      "Yield Intelligence methodology for stablecoin APY resolution, Pharos Yield Score, source confidence, reward warnings, and risk-adjusted ranking.",
    group: "methodology",
    relatedRoute: { href: "/yield/", label: "Yield Intelligence" },
  },
  "shadow-stablecoins.md": {
    slug: "shadow-stablecoins",
    title: "PSI Historical Assets",
    summary:
      "Off-catalog PSI historical assets: authoritative continuity, monitoring eligibility, public listing exclusions and unavailable source history.",
    group: "methodology",
    relatedRoute: { href: "/stability-index/", label: "Pharos Stability Index" },
  },
} as const;

if (PUBLIC_DOC_SOURCE_FILES.length !== Object.keys(PUBLIC_DOC_METADATA).length ||
    PUBLIC_DOC_SOURCE_FILES.some((source) => !PUBLIC_DOC_METADATA[source])) {
  throw new Error("Public doc source and metadata manifests must have the same sources");
}

export const PUBLIC_DOCS: readonly PublicDoc[] = PUBLIC_DOC_SOURCE_FILES.map((source) => ({
  source,
  ...PUBLIC_DOC_METADATA[source],
}));

export const PUBLIC_DOC_BY_SLUG = new Map(PUBLIC_DOCS.map((doc) => [doc.slug, doc]));
const PUBLIC_DOC_BY_SOURCE = new Map(PUBLIC_DOCS.map((doc) => [doc.source, doc]));

function stripLeadingMarkdownH1(source: string): string {
  if (!source.startsWith("# ")) return source;
  const firstLineBreak = source.indexOf("\n");
  if (firstLineBreak === -1) return "";
  return source.slice(firstLineBreak + 1).replace(/^\r?\n/, "");
}

export function resolvePublicDocHref(
  href: string | undefined,
  { absolute = false }: { absolute?: boolean } = {},
): string | undefined {
  if (!href) return undefined;
  if (/^(https?:|mailto:|#|\/)/.test(href)) return href;

  const [target = "", hash = ""] = href.split("#");
  const normalized = target.replace(/^\.\//, "");
  if (!normalized.endsWith(".md")) return undefined;

  const doc = PUBLIC_DOC_BY_SOURCE.get(normalized);
  if (!doc) return undefined;

  const path = `/docs/${doc.slug}/${hash ? `#${hash}` : ""}`;
  return absolute ? `https://pharos.watch${path}` : path;
}

function rewritePublicDocLinks(markdown: string, { absolute = false }: { absolute?: boolean } = {}): string {
  return markdown.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (full, label: string, href: string) => {
    const resolved = resolvePublicDocHref(href, { absolute });
    if (resolved) return `[${label}](${resolved})`;
    if (/^(https?:|mailto:|#|\/)/.test(href)) return full;
    return label;
  });
}

/**
 * Internal-vocabulary redaction must not rewrite link destinations, inline
 * code spans or fenced blocks: those bytes are executable commands, URLs or
 * identifiers, and rewriting them produces broken links and examples.
 */
const REDACTION_PROTECTED_SEGMENT = /```[\s\S]*?```|`[^`\n]*`|https?:\/\/[^\s)<>]+/g;

function replaceOutsideProtectedSegments(text: string, transform: (segment: string) => string): string {
  let output = "";
  let cursor = 0;
  for (const match of text.matchAll(REDACTION_PROTECTED_SEGMENT)) {
    const index = match.index ?? 0;
    output += transform(text.slice(cursor, index));
    output += match[0];
    cursor = index + match[0].length;
  }
  return output + transform(text.slice(cursor));
}

function redactRunbookText(text: string): string {
  return replaceOutsideProtectedSegments(text, (segment) =>
    segment.replace(/\boperator\s+runbooks?\b|\brunbooks?\b/gi, (match) => {
      const noun = /s$/i.test(match) ? "procedures" : "procedure";
      return `${/^[A-Z]/.test(match) ? "Operator" : "operator"} ${noun}`;
    }),
  );
}

function skipFencePrefix(line: string, allowListMarker: boolean): number {
  let i = 0;
  while (i < line.length) {
    while (line[i] === " " || line[i] === "\t") i += 1;
    if (line[i] === ">") {
      i += 1;
      continue;
    }
    if (!allowListMarker) break;
    if ((line[i] === "-" || line[i] === "+" || line[i] === "*") && (line[i + 1] === " " || line[i + 1] === "\t")) {
      i += 2;
      continue;
    }
    let digits = i;
    while (digits < line.length && line[digits]! >= "0" && line[digits]! <= "9") digits += 1;
    if (digits > i && (line[digits] === "." || line[digits] === ")") && (line[digits + 1] === " " || line[digits + 1] === "\t")) {
      i = digits + 2;
      continue;
    }
    break;
  }
  return i;
}

function matchOpeningFence(text: string, lineStart: number): { char: "`" | "~"; len: number; lineEnd: number } | null {
  const nl = text.indexOf("\n", lineStart);
  const lineEnd = nl === -1 ? text.length : nl + 1;
  const line = text.slice(lineStart, nl === -1 ? text.length : nl).replace(/\r$/, "");
  const start = skipFencePrefix(line, true);
  const char = line[start];
  if (char !== "`" && char !== "~") return null;
  let end = start + 1;
  while (line[end] === char) end += 1;
  const len = end - start;
  if (len < 3) return null;
  if (char === "`" && line.slice(end).includes("`")) return null;
  return { char, len, lineEnd };
}

function findClosingFenceEnd(text: string, from: number, char: "`" | "~", minLen: number): number {
  let pos = from;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    const line = text.slice(pos, nl === -1 ? text.length : nl).replace(/\r$/, "");
    const start = skipFencePrefix(line, false);
    let end = start;
    while (line[end] === char) end += 1;
    if (end - start >= minLen && line.slice(end).trim() === "") return lineEnd;
    pos = lineEnd;
  }
  return text.length;
}

function findClosingBacktickRun(text: string, from: number, count: number): number {
  let i = from;
  while (i < text.length && text[i] !== "\n") {
    if (text[i] === "`") {
      let end = i + 1;
      while (text[end] === "`") end += 1;
      if (end - i === count) return end;
      i = end;
      continue;
    }
    i += 1;
  }
  return -1;
}

function stripMarkdownCommentsPass(markdown: string): string {
  let output = "";
  let cursor = 0;
  let chunkStart = 0;
  while (cursor < markdown.length) {
    if (cursor === 0 || markdown[cursor - 1] === "\n") {
      const fence = matchOpeningFence(markdown, cursor);
      if (fence) {
        cursor = findClosingFenceEnd(markdown, fence.lineEnd, fence.char, fence.len);
        continue;
      }
    }
    if (markdown[cursor] === "\\" && (markdown[cursor + 1] === "\\" || markdown[cursor + 1] === "`")) {
      cursor += 2;
      continue;
    }
    if (markdown[cursor] === "`") {
      let runEnd = cursor + 1;
      while (markdown[runEnd] === "`") runEnd += 1;
      const close = findClosingBacktickRun(markdown, runEnd, runEnd - cursor);
      cursor = close !== -1 ? close : runEnd;
      continue;
    }
    if (markdown.startsWith("<!--", cursor)) {
      output += markdown.slice(chunkStart, cursor);
      const close = markdown.indexOf("-->", cursor + 4);
      if (close === -1) return output;
      cursor = close + 3;
      chunkStart = cursor;
      continue;
    }
    cursor += 1;
  }
  return output + markdown.slice(chunkStart);
}

/**
 * HTML comments are authoring metadata (generated-block markers, generator
 * banners). The public renderers print one that sits inside a sentence or a
 * table cell as literal text, so published pages never receive them.
 */
export function stripMarkdownComments(markdown: string): string {
  // Removing a comment can join fragments into another opener; preserve code spans/fences outside comments.
  let previous: string;
  do {
    previous = markdown;
    markdown = stripMarkdownCommentsPass(markdown);
  } while (markdown !== previous);
  return markdown;
}

function redactPublicDocSource(markdown: string): string {
  const withoutComments = stripMarkdownComments(markdown);
  const withoutRunbookLinks = withoutComments.replace(
    /\[([^\]]+)\]\((?:\.\/)?runbooks\/[^)]+\)/gi,
    (_full, label: string) => redactRunbookText(label),
  );
  return replaceOutsideProtectedSegments(redactRunbookText(withoutRunbookLinks), (segment) =>
    segment
      .replace(/agents\/[^\s)`]+/g, "internal working notes")
      .replace(/AGENTS\.md/g, "agent instructions"),
  );
}

/** The one-line `> **Agent navigation**` blockquote routes agents through long docs; HTML readers skip it. */
function removeAgentNavigation(markdown: string): string {
  return markdown.replace(/^> \*\*Agent navigation\*\*.*$/m, "");
}

export function preparePublicDocMarkdown(
  markdown: string,
  {
    absoluteLinks = false,
    stripTitle = false,
    stripAgentNavigation = false,
  }: { absoluteLinks?: boolean; stripTitle?: boolean; stripAgentNavigation?: boolean } = {},
): string {
  const redacted = redactPublicDocSource(stripAgentNavigation ? removeAgentNavigation(markdown) : markdown);
  const withoutTitle = stripTitle ? stripLeadingMarkdownH1(redacted) : redacted;
  return rewritePublicDocLinks(withoutTitle, { absolute: absoluteLinks });
}
