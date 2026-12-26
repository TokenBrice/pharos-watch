import {
  Coins,
  KeyRound,
  Landmark,
  LockKeyhole,
  Scale,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  TableProperties,
} from "lucide-react";
import { NAV_ITEMS } from "@/lib/nav-config";
import type { NavItem } from "@/lib/nav-config";
import {
  COMMAND_PALETTE_ENTITIES,
  COMMAND_PALETTE_STABLECOINS,
  type CommandPaletteEntitySearchItem,
} from "@/lib/command-palette-search-data";
import { ENTITY_ROLE_LABELS, formatJurisdictionName } from "@/lib/entities/labels";
import type { EntityRole } from "@shared/types/entities";
import { CASE_STUDY_CLIENT_LIST } from "@/lib/case-study-client-index";
import { BLOG_POSTS } from "@/data/blog";
import { buildStablecoinUrl, buildYieldWorkbenchUrl } from "@shared/lib/urls";
import { getActiveChainIds } from "@shared/lib/chains";
import { CHAIN_META } from "@shared/types/chain-identity";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { hasYieldWorkbenchCoverage } from "@/lib/yield-workbench-link";
import { PEG_TAXONOMY_PAGES } from "@/lib/peg-taxonomy";
import { buildStaticComparisonSlug, STATIC_COMPARE_PAIRS } from "@/lib/compare-links";
import { DOSSIER_SECTION_INTENT_TOKENS } from "@/lib/command-palette-verbs";
import { PUBLIC_DOCS } from "@shared/lib/public-docs";
import { MECHANISM_ARCHETYPE_VALUES } from "@shared/types/stablecoin-taxonomy";
import { MECHANISM_ARCHETYPE_LABELS, MECHANISM_ARCHETYPE_ONE_LINERS, DEPEG_AUDIT_DISPUTED_BADGE } from "@shared/lib/classification";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import depegEventSearchData from "@/generated/depeg-event-search-data.json";
import {
  fuzzyMatch,
  isBoundedTypoMatch,
  isExactStablecoinSymbolMatch,
  PAGE_LEAD_MIN_SCORE,
  pageLeadMatchScore,
  rankCommandPaletteResults,
  scoreKeywordTokenMatch,
  scorePageSearchMatch,
  scoreStablecoinSearchMatch,
  stablecoinProminenceBonus,
  TYPO_COIN_MATCH_SCORE,
  TYPO_PAGE_MATCH_SCORE,
} from "./command-palette-scoring";
import type {
  CommandPaletteActionDefinition,
  CommandPaletteGroup,
  CommandPaletteHistoryItem,
  CommandPaletteResultDescriptor,
  CommandPaletteSection,
  CommandPaletteSectionedItem,
  CommandPaletteStablecoinLiveMetadata,
} from "./command-palette-types";

// Re-export the split-out types and scoring helpers retained on this module's
// public surface. [audit Q-130]
export type { CommandPaletteSection, CommandPaletteActionId, CommandPaletteActionIcon, CommandPaletteActionDefinition, CommandPaletteGroup, CommandPaletteSectionedItem, CommandPaletteHistoryItem, CommandPaletteStablecoinHealth, CommandPaletteStablecoinLiveMetadata, CommandPaletteResultDescriptor, CommandPaletteResultKind } from "./command-palette-types";
export {
  rankCommandPaletteResults,
} from "./command-palette-scoring";

const COMMAND_PALETTE_EXTRA_PAGES: readonly NavItem[] = [
  {
    href: "/stablecoins/",
    label: "Stablecoins",
    icon: Coins,
    description: "Full tracked stablecoin directory with peg, backing, and risk filters",
  },
  {
    href: "/stablecoins/governance/",
    label: "Governance Taxonomy",
    icon: Scale,
    description: "Browse stablecoins by issuer and governance model",
  },
  {
    href: "/stablecoins/backing/",
    label: "Backing Taxonomy",
    icon: ShieldCheck,
    description: "Browse stablecoins by reserve and collateral design",
  },
  {
    href: "/stablecoins/infrastructure/",
    label: "Infrastructure Taxonomy",
    icon: Landmark,
    description: "Browse shared stablecoin infrastructure and deployment families",
  },
  {
    href: "/screener/picker/",
    label: "Guided Picker",
    icon: SlidersHorizontal,
    description: "Step-by-step stablecoin shortlist wizard for treasury, yield, or trading",
    keywords: "picker guided selector wizard shortlist recommend choose",
  },
  {
    href: "/safety-scores/map/",
    label: "Safety Score Map",
    icon: ShieldCheck,
    description: "Visual map of every rated stablecoin by safety grade and market cap",
    keywords: "map poster treemap visual grade",
  },
  {
    href: "/depeg/archive/",
    label: "Depeg Event Archive",
    icon: ScrollText,
    description: "Historical depeg archive of closed stablecoin events",
    keywords: "archive history past events incidents",
  },
  {
    href: "/privacy/",
    label: "Privacy",
    icon: LockKeyhole,
    description: "Privacy policy for Pharos web, API, and alert surfaces",
  },
  {
    href: "/api/reference/",
    label: "API Reference",
    icon: KeyRound,
    description: "Endpoint reference, authentication model, and public API access",
  },
  {
    href: "/methodology/pricing-pipeline-changelog/",
    label: "Pricing Pipeline Changelog",
    icon: ScrollText,
    description: "Version history for Pharos price source and consensus rules",
  },
  {
    href: "/methodology/scoring-changelog/",
    label: "Report Card Changelog",
    icon: TableProperties,
    description: "Version history for Safety Score and report-card scoring",
  },
] as const;

function normalizePaletteHref(href: string): string {
  if (href === "/") return href;
  return href.replace(/\/+$/, "");
}

function dedupeCommandPalettePages(pages: readonly NavItem[]): NavItem[] {
  const seen = new Set<string>();
  return pages.filter((page) => {
    const key = normalizePaletteHref(page.href);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const COMMAND_PALETTE_PAGES = dedupeCommandPalettePages([
  ...NAV_ITEMS,
  ...COMMAND_PALETTE_EXTRA_PAGES,
]);
const COMMAND_PALETTE_SECTION_ORDER: readonly CommandPaletteSection[] = [
  "Run command",
  "This coin",
  "Recent",
  "Popular",
  "Stablecoins",
  "Pages",
  "Entities",
  "Chains",
  "Peg currencies",
  "Comparisons",
  "Case studies",
  "Mechanism archetypes",
  "Recent depegs",
  "Docs",
  "Blog",
  "Actions",
  "Try a command",
] as const;

/** Bounded DOM and keyboard-traversal contract for every palette section. */
const SECTION_RESULT_CAP = 5;

interface PaletteChain {
  id: string;
  name: string;
  logoPath: string;
  darkInvert: boolean;
}

interface PaletteMechanism {
  id: string;
  label: string;
  oneLiner: string;
}

const PALETTE_CHAINS: readonly PaletteChain[] = getActiveChainIds().map((id) => {
  const meta = CHAIN_META[id];
  return {
    id,
    name: meta?.name ?? id,
    logoPath: meta?.logoPath ?? "",
    darkInvert: meta?.darkInvert ?? false,
  };
});

const PALETTE_MECHANISMS: readonly PaletteMechanism[] = MECHANISM_ARCHETYPE_VALUES.map((id) => ({
  id,
  label: MECHANISM_ARCHETYPE_LABELS[id],
  oneLiner: MECHANISM_ARCHETYPE_ONE_LINERS[id],
}));

interface PaletteComparison {
  id: string;
  label: string;
  /** Lowercased symbols for substring containment checks. */
  leftSymbolLower: string;
  rightSymbolLower: string;
  href: string;
}

const PALETTE_COMPARISONS: readonly PaletteComparison[] = STATIC_COMPARE_PAIRS.map(([leftId, rightId]) => {
  const leftSymbol = CLIENT_TRACKED_META_BY_ID.get(leftId)?.symbol ?? leftId;
  const rightSymbol = CLIENT_TRACKED_META_BY_ID.get(rightId)?.symbol ?? rightId;
  return {
    id: `${leftId}-vs-${rightId}`,
    label: `${leftSymbol} vs ${rightSymbol}`,
    leftSymbolLower: leftSymbol.toLowerCase(),
    rightSymbolLower: rightSymbol.toLowerCase(),
    href: `/compare/${buildStaticComparisonSlug(leftId, rightId)}/`,
  };
});

const VERB_HINTS: ReadonlyArray<{ id: string; label: string; prefill: string }> = [
  { id: "verb-hint-compare", label: "compare USDT USDC USDe", prefill: "compare USDT USDC USDe" },
  { id: "verb-hint-portfolio", label: "portfolio USDC usds-sky DAI", prefill: "portfolio USDC usds-sky DAI" },
  { id: "verb-hint-reserves", label: "USDC reserves", prefill: "USDC reserves" },
  { id: "verb-hint-screen", label: "screen safety>=80 dews<20", prefill: "screen safety>=80 dews<20" },
];

const STABLECOIN_BY_ID = new Map<string, (typeof COMMAND_PALETTE_STABLECOINS)[number]>(
  COMMAND_PALETTE_STABLECOINS.map((coin) => [coin[0], coin]),
);

/**
 * Extract the tracked stablecoin id when the palette is opened on a
 * `/stablecoin/[id]/...` dossier route. Returns null everywhere else.
 */
export function extractStablecoinIdFromPathname(pathname: string | null | undefined): string | null {
  if (!pathname) return null;
  const match = /^\/stablecoin\/([^/]+)/.exec(pathname);
  if (!match) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return STABLECOIN_BY_ID.has(decoded) ? decoded : null;
}

const ENTITY_DISPLAY_NAME_WEIGHTS = { exact: 120, prefix: 90, wordPrefix: 50, contains: 20 } as const;
const ENTITY_LEGAL_NAME_WEIGHTS = { exact: 110, prefix: 80, wordPrefix: 45, contains: 18 } as const;
const ENTITY_ID_WEIGHTS = { exact: 100, prefix: 70, wordPrefix: 35, contains: 15 } as const;
const ENTITY_ROLE_WEIGHTS = { exact: 40, prefix: 30, wordPrefix: 25, contains: 10 } as const;
const ENTITY_JURISDICTION_WEIGHTS = { exact: 30, prefix: 24, wordPrefix: 20, contains: 8 } as const;
const TYPO_ENTITY_MATCH_SCORE = 15;

function normalizeEntitySearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isEntityWordBoundaryMatch(targetNormalized: string, queryNormalized: string): boolean {
  let idx = targetNormalized.indexOf(queryNormalized);
  while (idx !== -1) {
    if (idx === 0 || targetNormalized[idx - 1] === " ") return true;
    idx = targetNormalized.indexOf(queryNormalized, idx + 1);
  }
  return false;
}

function scoreEntityTextField(
  queryNormalized: string,
  queryCompact: string,
  targetRaw: string,
  weights: { exact: number; prefix: number; wordPrefix: number; contains: number },
): number {
  const targetNormalized = normalizeEntitySearchText(targetRaw);
  if (!queryNormalized || !targetNormalized) return 0;
  if (targetNormalized === queryNormalized) return weights.exact;
  if (targetNormalized.startsWith(queryNormalized)) return weights.prefix;
  if (isEntityWordBoundaryMatch(targetNormalized, queryNormalized)) return weights.wordPrefix;
  if (targetNormalized.includes(queryNormalized)) return weights.contains;
  if (queryCompact.length >= 4) {
    const targetCompact = targetNormalized.replace(/\s+/g, "");
    if (targetCompact === queryCompact) return weights.exact;
    if (targetCompact.startsWith(queryCompact)) return weights.prefix;
    if (queryCompact.length >= 5 && targetCompact.includes(queryCompact)) return weights.contains;
  }
  return 0;
}

function formatPaletteEntityRoleLabel(role: string): string {
  return ENTITY_ROLE_LABELS[role as EntityRole] ?? role;
}

function formatPaletteEntityJurisdiction(jurisdiction: string): string {
  if (jurisdiction === "multi-chain") return "Multi-chain";
  if (jurisdiction === "unknown") return "Unknown";
  return jurisdiction;
}

function scoreEntitySingleTerm(
  queryNormalized: string,
  queryCompact: string,
  entity: CommandPaletteEntitySearchItem,
): number {
  const [id, displayName, legalName, roles, jurisdiction] = entity;
  let best = Math.max(
    scoreEntityTextField(queryNormalized, queryCompact, displayName, ENTITY_DISPLAY_NAME_WEIGHTS),
    scoreEntityTextField(queryNormalized, queryCompact, legalName, ENTITY_LEGAL_NAME_WEIGHTS),
    scoreEntityTextField(queryNormalized, queryCompact, id, ENTITY_ID_WEIGHTS),
    scoreEntityTextField(queryNormalized, queryCompact, jurisdiction, ENTITY_JURISDICTION_WEIGHTS),
    scoreEntityTextField(queryNormalized, queryCompact, formatJurisdictionName(jurisdiction), ENTITY_JURISDICTION_WEIGHTS),
  );
  for (const role of roles) {
    best = Math.max(
      best,
      scoreEntityTextField(queryNormalized, queryCompact, role, ENTITY_ROLE_WEIGHTS),
      scoreEntityTextField(queryNormalized, queryCompact, formatPaletteEntityRoleLabel(role), ENTITY_ROLE_WEIGHTS),
    );
  }
  return best;
}

function scoreEntitySearchMatch(query: string, entity: CommandPaletteEntitySearchItem): number {
  const normalizedQuery = normalizeEntitySearchText(query);
  if (!normalizedQuery) return 0;
  const compactQuery = normalizedQuery.replace(/\s+/g, "");
  const fullScore = scoreEntitySingleTerm(normalizedQuery, compactQuery, entity);
  const tokens = normalizedQuery.split(" ").filter(Boolean);
  if (tokens.length <= 1) return fullScore;

  let tokenScoreSum = 0;
  for (const token of tokens) {
    const tokenScore = scoreEntitySingleTerm(token, token, entity);
    if (tokenScore <= 0) return fullScore;
    tokenScoreSum += tokenScore;
  }
  return Math.max(fullScore, Math.round(tokenScoreSum / tokens.length));
}

function isEntityTokenTypoMatch(token: string, entity: CommandPaletteEntitySearchItem): boolean {
  if (token.length < 4) return false;
  const [id, displayName, legalName, roles, jurisdiction] = entity;
  const candidates = [
    displayName,
    legalName,
    id,
    jurisdiction,
    formatJurisdictionName(jurisdiction),
    ...roles,
    ...roles.map(formatPaletteEntityRoleLabel),
  ];
  for (const candidate of candidates) {
    const normalized = normalizeEntitySearchText(candidate);
    if (!normalized) continue;
    if (normalized.length >= 4 && isBoundedTypoMatch(token, normalized)) return true;
    for (const word of normalized.split(" ")) {
      if (word.length >= 4 && isBoundedTypoMatch(token, word)) return true;
    }
  }
  return false;
}

function scoreEntityTypoMatch(query: string, entity: CommandPaletteEntitySearchItem): number {
  const normalizedQuery = normalizeEntitySearchText(query);
  if (!normalizedQuery) return 0;
  const tokens = normalizedQuery.split(" ").filter(Boolean);
  if (tokens.length === 0) return 0;

  let usedTypo = false;
  for (const token of tokens) {
    if (scoreEntitySingleTerm(token, token, entity) > 0) continue;
    if (isEntityTokenTypoMatch(token, entity)) {
      usedTypo = true;
      continue;
    }
    return 0;
  }
  return usedTypo ? TYPO_ENTITY_MATCH_SCORE : 0;
}

function stablecoinLifecycleLabel(status: string | undefined, frozenAt?: string): string | null {
  if (status === "pre-launch") return "Pre-launch";
  if (status === "quarantined") return "Quarantined";
  if (status === "delisted") return "Delisted";
  if (status === "frozen") return `Frozen${frozenAt ? ` ${frozenAt}` : ""}`;
  return null;
}

function projectStablecoinLiveMetadata(
  stablecoinId: string,
  liveMetadata?: ReadonlyMap<string, CommandPaletteStablecoinLiveMetadata>,
): Pick<CommandPaletteResultDescriptor, "marketCapUsd" | "marketCapAsOf" | "stablecoinHealth"> {
  const live = liveMetadata?.get(stablecoinId);
  return {
    marketCapUsd: live?.marketCapUsd,
    marketCapAsOf: live?.marketCapAsOf,
    stablecoinHealth: live?.health,
  };
}

/**
 * Build descriptors for the empty-state "Popular" jump list from a caller-
 * supplied, ordered list of coin ids (the palette ranks these live by market
 * cap). Unknown ids are skipped. Kept pure: the id ordering is the component's
 * concern, the static name/symbol projection is this module's.
 */
export function buildPopularStablecoinDescriptors(
  ids: readonly string[],
  liveMetadata?: ReadonlyMap<string, CommandPaletteStablecoinLiveMetadata>,
): CommandPaletteResultDescriptor[] {
  const out: CommandPaletteResultDescriptor[] = [];
  for (const id of ids) {
    if (out.length >= SECTION_RESULT_CAP) break;
    const coin = STABLECOIN_BY_ID.get(id);
    if (!coin) continue;
    const [coinId, name, symbol, status, frozenAt] = coin;
    const href = buildStablecoinUrl(coinId);
    const lifecycleLabel = stablecoinLifecycleLabel(status, frozenAt);
    out.push({
      id: `popular-${coinId}`,
      label: name,
      sublabel: lifecycleLabel ? `${symbol} · ${lifecycleLabel}` : symbol,
      section: "Popular",
      kind: "stablecoin",
      logoId: coinId,
      ...projectStablecoinLiveMetadata(coinId, liveMetadata),
      href,
      history: { id: coinId, type: "stablecoin", label: name, sublabel: symbol, href },
    });
  }
  return out;
}

function buildCommandPaletteActionDefinitions(
  isDark: boolean,
  options?: { watchlistCount?: number },
): CommandPaletteActionDefinition[] {
  const watchlistCount = options?.watchlistCount ?? 0;
  const actions: CommandPaletteActionDefinition[] = [
    {
      id: "action-theme",
      actionId: "theme",
      label: isDark ? "Switch to light mode" : "Switch to dark mode",
      sublabel: "Toggle dark/light theme",
      keywords: "toggle dark light mode theme",
      icon: isDark ? "theme-light" : "theme-dark",
    },
    {
      id: "action-copy-url",
      actionId: "copy-url",
      label: "Copy current URL",
      sublabel: "Copies the current page URL to your clipboard",
      keywords: "copy url link share clipboard",
      icon: "copy",
    },
  ];

  if (watchlistCount >= 1) {
    actions.push({
      id: "action-portfolio-watchlist",
      actionId: "portfolio-watchlist",
      label: `Open watchlist in Portfolio (${watchlistCount})`,
      sublabel: "Load your starred stablecoins into /portfolio",
      keywords: "portfolio watchlist pinned starred holdings book",
      icon: "portfolio-watchlist",
    });
  }

  if (watchlistCount >= 2) {
    actions.push({
      id: "action-compare-watchlist",
      actionId: "compare-watchlist",
      label: `Compare watchlist (${watchlistCount})`,
      sublabel: "Open /compare with your starred stablecoins",
      keywords: "compare watchlist pinned starred top coins",
      icon: "compare-watchlist",
    });
  }

  actions.push(
    {
      id: "action-open-digest",
      actionId: "open-digest",
      label: "Open today's digest",
      sublabel: "Daily editorial recap of the stablecoin market",
      keywords: "digest daily editorial newsletter summary",
      icon: "digest",
    },
    {
      id: "action-open-methodology",
      actionId: "open-methodology",
      label: "Open methodology",
      sublabel: "Reference manual for formulas, thresholds, and changelogs",
      keywords: "methodology reference formulas",
      icon: "methodology",
    },
    {
      id: "action-open-api-docs",
      actionId: "open-api-docs",
      label: "Open API reference",
      sublabel: "Auth model, key requirement, and full endpoint reference",
      keywords: "api docs endpoint reference keys",
      icon: "api-docs",
    },
  );

  return actions;
}

/**
 * Sections strong enough to float above the Stablecoins block. Peg currency
 * pages lead above Pages when both qualify: "euro" should open the EUR peg
 * page, not the broader Non-USD hub that also keyword-matches.
 */
const LEAD_PROMOTABLE_SECTIONS: readonly CommandPaletteSection[] = ["Peg currencies", "Pages"];

function resolveSectionRenderOrder(leadSections: ReadonlySet<CommandPaletteSection>): readonly CommandPaletteSection[] {
  const promoted = LEAD_PROMOTABLE_SECTIONS.filter((section) => leadSections.has(section));
  if (promoted.length === 0) return COMMAND_PALETTE_SECTION_ORDER;
  const order: CommandPaletteSection[] = [];
  for (const section of COMMAND_PALETTE_SECTION_ORDER) {
    if (section === "Stablecoins" || promoted.includes(section)) continue;
    order.push(section);
    if (section === "Popular") order.push(...promoted, "Stablecoins");
  }
  return order;
}

export function groupCommandPaletteResults<TItem extends CommandPaletteSectionedItem>(
  results: TItem[],
): CommandPaletteGroup<TItem>[] {
  const leadSections = new Set<CommandPaletteSection>();
  for (const result of results) {
    if (result.lead) leadSections.add(result.section);
  }
  const groups: CommandPaletteGroup<TItem>[] = [];
  for (const section of resolveSectionRenderOrder(leadSections)) {
    const items = results.filter((result) => result.section === section);
    if (items.length > 0) {
      groups.push({ section, items });
    }
  }
  return groups;
}

function buildRouteContextActionDefinitions(
  coinId: string,
  isWatched: boolean,
): CommandPaletteActionDefinition[] {
  const coin = STABLECOIN_BY_ID.get(coinId);
  if (!coin) return [];
  const [, name, symbol] = coin;
  return [
    {
      id: `context-watch-${coinId}`,
      actionId: "context-watch",
      label: isWatched ? `Unwatch ${symbol}` : `Watch ${symbol}`,
      sublabel: isWatched ? `Remove ${name} from your watchlist` : `Star ${name} in your watchlist`,
      keywords: `watch unwatch star pin watchlist ${symbol.toLowerCase()} ${name.toLowerCase()}`,
      icon: isWatched ? "unwatch" : "watch",
    },
    {
      id: `context-portfolio-${coinId}`,
      actionId: "context-portfolio",
      label: `Add ${symbol} to Portfolio`,
      sublabel: `Open /portfolio with ${symbol} preloaded`,
      keywords: `portfolio add holdings book ${symbol.toLowerCase()} ${name.toLowerCase()}`,
      icon: "portfolio-watchlist",
    },
    {
      id: `context-compare-${coinId}`,
      actionId: "context-compare",
      label: `Compare ${symbol}`,
      sublabel: `Open /compare with ${symbol} selected`,
      keywords: `compare vs versus peer ${symbol.toLowerCase()} ${name.toLowerCase()}`,
      icon: "compare-watchlist",
    },
    {
      id: `context-alerts-${coinId}`,
      actionId: "context-alerts",
      label: `Alerts for ${symbol}`,
      sublabel: "Configure Telegram DEWS, depeg, and grade alerts",
      keywords: `alerts telegram bot subscribe notify ${symbol.toLowerCase()} ${name.toLowerCase()}`,
      icon: "alerts",
    },
  ];
}

export function buildCommandPaletteResultDescriptors({
  query,
  history,
  isDark,
  watchlistCount = 0,
  watchlistIds = [],
  pathname,
  stablecoinLiveMetadata,
}: {
  query: string;
  history: readonly CommandPaletteHistoryItem[];
  isDark: boolean;
  watchlistCount?: number;
  watchlistIds?: readonly string[];
  pathname?: string | null;
  stablecoinLiveMetadata?: ReadonlyMap<string, CommandPaletteStablecoinLiveMetadata>;
}): CommandPaletteResultDescriptor[] {
  const q = query.trim();
  const items: CommandPaletteResultDescriptor[] = [];

  const contextCoinId = extractStablecoinIdFromPathname(pathname);
  if (contextCoinId) {
    const isWatched = watchlistIds.includes(contextCoinId);
    for (const action of buildRouteContextActionDefinitions(contextCoinId, isWatched)) {
      if (!q || fuzzyMatch(q, action.label) || fuzzyMatch(q, action.keywords)) {
        items.push({
          id: action.id,
          label: action.label,
          sublabel: action.sublabel,
          section: "This coin",
          kind: "action",
          actionIcon: action.icon,
          actionId: action.actionId,
          contextCoinId,
        });
      }
    }
  }

  if (!q && history.length > 0) {
    for (const item of history.slice(0, SECTION_RESULT_CAP)) {
      items.push({
        id: `recent-${item.id}`,
        label: item.label,
        sublabel: item.sublabel,
        section: "Recent",
        kind: "recent",
        logoId: item.type === "stablecoin" ? item.id : undefined,
        href: item.href,
      });
    }
  }

  if (q) {
    // Strip section and yield intents when looking up a coin.
    const queryTokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hasYieldIntent = queryTokens.some((token) => token === "yield" || token === "apy");
    const contentTokens = queryTokens.filter(
      (token) => token !== "yield" && token !== "apy" && !DOSSIER_SECTION_INTENT_TOKENS.has(token),
    );
    const coinQuery = contentTokens.join(" ") || q;

    const matched: Array<{
      coin: (typeof COMMAND_PALETTE_STABLECOINS)[number];
      score: number;
      status: string;
      exactSymbol: boolean;
    }> = [];

    for (const [index, coin] of COMMAND_PALETTE_STABLECOINS.entries()) {
      const status = coin[3];
      const base = scoreStablecoinSearchMatch(coinQuery, coin);
      if (base <= 0) continue;
      matched.push({
        coin,
        score: base + stablecoinProminenceBonus(coin[0], index, stablecoinLiveMetadata),
        status: status ?? "active",
        exactSymbol: isExactStablecoinSymbolMatch(coinQuery, coin),
      });
    }

    // An unmatched qualifier ("usdc svb") must not hide an exact ticker or
    // registry ID. Keep every issuer of a shared ticker, including archives.
    if (matched.length === 0 && contentTokens.length > 1) {
      const tokens = new Set(contentTokens);
      for (const [index, coin] of COMMAND_PALETTE_STABLECOINS.entries()) {
        const [id, , symbol, status] = coin;
        const exactSymbol = tokens.has(symbol.toLowerCase());
        if (!exactSymbol && !tokens.has(id.toLowerCase())) continue;
        matched.push({
          coin,
          score: stablecoinProminenceBonus(id, index, stablecoinLiveMetadata),
          status: status ?? "active",
          exactSymbol,
        });
      }
    }

    // Keep the full phrase for ordinary page searches like "safety scores".
    const searchQuery = matched.length > 0 ? coinQuery : q;
    const pageMatches: Array<{ page: NavItem; score: number; leadScore: number }> = [];
    for (const page of COMMAND_PALETTE_PAGES) {
      const score = scorePageSearchMatch(searchQuery, page);
      if (score > 0) {
        pageMatches.push({ page, score, leadScore: pageLeadMatchScore(searchQuery, page) });
      }
    }

    // Bounded typo pass: only when strict matching came up thin, look for
    // single-edit coin symbols and page labels/keyword tokens ("usdcc" → USDC).
    // Typo hits score at the ordinary `contains` tier, never above real matches.
    if (matched.length + pageMatches.length < 3) {
      const matchedCoinIds = new Set(matched.map((entry) => entry.coin[0]));
      for (const [index, coin] of COMMAND_PALETTE_STABLECOINS.entries()) {
        if (matchedCoinIds.has(coin[0])) continue;
        if (!isBoundedTypoMatch(coinQuery, coin[2])) continue;
        matched.push({
          coin,
          score: TYPO_COIN_MATCH_SCORE + stablecoinProminenceBonus(coin[0], index, stablecoinLiveMetadata),
          status: coin[3] ?? "active",
          exactSymbol: false,
        });
      }
      const matchedPageHrefs = new Set(pageMatches.map((entry) => entry.page.href));
      for (const page of COMMAND_PALETTE_PAGES) {
        if (matchedPageHrefs.has(page.href)) continue;
        const labelWords = page.label.toLowerCase().split(/\s+/);
        const keywordTokens = page.keywords?.toLowerCase().split(/\s+/) ?? [];
        const typoHit =
          isBoundedTypoMatch(searchQuery, page.label)
          || labelWords.some((word) => isBoundedTypoMatch(searchQuery, word))
          || keywordTokens.some((token) => isBoundedTypoMatch(searchQuery, token));
        if (typoHit) {
          pageMatches.push({ page, score: TYPO_PAGE_MATCH_SCORE, leadScore: 0 });
        }
      }
    }

    // An exact coin-symbol match always outranks any page/peg lead, so ticker
    // lookups ("usdc", "eurc") keep the coin as the first result.
    const hasExactSymbolCoin = matched.some((entry) => entry.exactSymbol);
    const pagesLead = !hasExactSymbolCoin;

    pageMatches.sort((a, b) => b.score - a.score);

    let stablecoinRowsEmitted = 0;
    let yieldRowsEmitted = 0;
    for (const { coin } of rankCommandPaletteResults(matched)) {
      if (stablecoinRowsEmitted >= SECTION_RESULT_CAP) break;
      const [id, name, symbol, status, frozenAt] = coin;
      const href = buildStablecoinUrl(id);
      const lifecycleLabel = stablecoinLifecycleLabel(status, frozenAt);
      items.push({
        id: `coin-${id}`,
        label: name,
        sublabel: lifecycleLabel ? `${symbol} · ${lifecycleLabel}` : symbol,
        section: "Stablecoins",
        kind: "stablecoin",
        stablecoinMatchCount: matched.length,
        logoId: id,
        ...projectStablecoinLiveMetadata(id, stablecoinLiveMetadata),
        href,
        history: { id, type: "stablecoin", label: name, sublabel: symbol, href },
      });
      stablecoinRowsEmitted += 1;
      if (
        hasYieldIntent
        && yieldRowsEmitted < 3
        && stablecoinRowsEmitted < SECTION_RESULT_CAP
        && hasYieldWorkbenchCoverage(id)
      ) {
        yieldRowsEmitted += 1;
        const yieldHref = buildYieldWorkbenchUrl(id);
        items.push({
          id: `coin-yield-${id}`,
          label: `${name} · Yield`,
          sublabel: `${symbol} · per-source APY history and warnings`,
          section: "Stablecoins",
          kind: "stablecoin-yield",
          logoId: id,
          ...projectStablecoinLiveMetadata(id, stablecoinLiveMetadata),
          href: yieldHref,
          history: { id: `coin-yield-${id}`, type: "page", label: name, sublabel: "Yield", href: yieldHref },
        });
        stablecoinRowsEmitted += 1;
      }
    }

    for (const { page, leadScore } of pageMatches.slice(0, SECTION_RESULT_CAP)) {
      items.push({
        id: `page-${page.href}`,
        label: page.label,
        sublabel: page.description,
        section: "Pages",
        kind: "page",
        lead: pagesLead && leadScore >= PAGE_LEAD_MIN_SCORE,
        href: page.href,
        external: page.external,
        pageIcon: page.icon,
        history: {
          id: page.href,
          type: "page",
          label: page.label,
          sublabel: page.description,
          href: page.href,
        },
      });
    }

    const entityQuery = contentTokens.join(" ") || q;
    const entityMatches: Array<{ entity: CommandPaletteEntitySearchItem; score: number }> = [];
    for (const entity of COMMAND_PALETTE_ENTITIES) {
      const score = scoreEntitySearchMatch(entityQuery, entity);
      if (score > 0) {
        entityMatches.push({ entity, score });
      }
    }
    if (entityMatches.length === 0 && !hasExactSymbolCoin && matched.length + pageMatches.length < 3) {
      for (const entity of COMMAND_PALETTE_ENTITIES) {
        const score = scoreEntityTypoMatch(entityQuery, entity);
        if (score > 0) {
          entityMatches.push({ entity, score });
        }
      }
    }
    entityMatches.sort((a, b) =>
      b.score - a.score
      || b.entity[5] - a.entity[5]
      || a.entity[1].localeCompare(b.entity[1]),
    );

    for (const { entity } of entityMatches.slice(0, SECTION_RESULT_CAP)) {
      const [id, displayName, , roles, jurisdiction, activeDirectCoinCount] = entity;
      const primaryRole = roles[0] ?? "infrastructure";
      const href = `/entities/${id}/`;
      const sublabel = `${formatPaletteEntityRoleLabel(primaryRole)} · ${formatPaletteEntityJurisdiction(jurisdiction)}${activeDirectCoinCount === 0 ? " · Registry only" : ""}`;
      items.push({
        id: `entity-${id}`,
        label: displayName,
        sublabel,
        section: "Entities",
        kind: "entity",
        entityMatchCount: entityMatches.length,
        href,
        history: {
          id: `entity-${id}`,
          type: "page",
          label: displayName,
          sublabel,
          href,
        },
      });
    }

    function appendMatches<T>(
      corpus: readonly T[],
      matches: (entry: T) => boolean,
      describe: (entry: T) => CommandPaletteResultDescriptor & { href: string },
      historySublabel: string | ((entry: T) => string),
    ) {
      let count = 0;
      for (const entry of corpus) {
        if (count >= SECTION_RESULT_CAP) break;
        if (!matches(entry)) continue;
        const result = describe(entry);
        result.history ??= {
          id: result.id,
          type: "page",
          label: result.label,
          sublabel: typeof historySublabel === "string" ? historySublabel : historySublabel(entry),
          href: result.href,
        };
        items.push(result);
        count += 1;
      }
    }

    appendMatches(PALETTE_CHAINS,
      (chain) => fuzzyMatch(searchQuery, chain.name) || fuzzyMatch(searchQuery, chain.id),
      (chain) => ({
        id: `chain-${chain.id}`,
        label: chain.name,
        sublabel: "Chain profile",
        section: "Chains",
        kind: "chain",
        imagePath: chain.logoPath || undefined,
        imageSquare: true,
        imageDarkInvert: chain.darkInvert,
        href: `/chains/${chain.id}/`,
      }), "Chain profile");

    // Exact/word-prefix peg hits lead unless a coin matched its exact symbol.
    appendMatches(PEG_TAXONOMY_PAGES,
      (peg) => fuzzyMatch(searchQuery, peg.shortLabel) || fuzzyMatch(searchQuery, peg.value) || fuzzyMatch(searchQuery, peg.slug),
      (peg) => ({
        id: `peg-${peg.slug}`,
        label: peg.title,
        sublabel: `${peg.coins.length} tracked stablecoin${peg.coins.length === 1 ? "" : "s"}`,
        section: "Peg currencies",
        kind: "peg",
        lead: !hasExactSymbolCoin && [peg.shortLabel, peg.value, peg.slug].some((field) => {
          const target = field.toLowerCase();
          const queryLower = searchQuery.toLowerCase();
          return target === queryLower || target.split(/\s+/).some((word) => word.startsWith(queryLower));
        }),
        href: peg.href,
      }), (peg) => peg.shortLabel);

    const queryLower = searchQuery.toLowerCase();
    const hasVsToken = queryTokens.includes("vs") || queryTokens.includes("versus") || queryTokens.includes("vs.");
    appendMatches(PALETTE_COMPARISONS,
      (pair) => {
        const leftHit = queryLower.includes(pair.leftSymbolLower);
        const rightHit = queryLower.includes(pair.rightSymbolLower);
        return (leftHit && rightHit) || (hasVsToken && (leftHit || rightHit));
      },
      (pair) => ({
        id: `comparison-${pair.id}`,
        label: pair.label,
        sublabel: "Static comparison page",
        section: "Comparisons",
        kind: "comparison",
        href: pair.href,
      }), "Comparison");

    appendMatches(CASE_STUDY_CLIENT_LIST,
      (study) => queryTokens.every((token) =>
        scorePageSearchMatch(token, { label: study.title, keywords: study.keywords }) > 0
        || study.coinSymbols.some((symbol) => scoreKeywordTokenMatch(token, symbol) > 0),
      ),
      (study) => ({
        id: `case-study-${study.slug}`,
        label: study.title,
        sublabel: `Case study${study.year ? ` · ${study.year}` : ""}`,
        section: "Case studies",
        kind: "case-study",
        href: `/learn/case-studies/${study.slug}/`,
      }), "Case study");

    appendMatches(PALETTE_MECHANISMS,
      (mech) => fuzzyMatch(searchQuery, mech.label) || fuzzyMatch(searchQuery, mech.id) || fuzzyMatch(searchQuery, mech.oneLiner),
      (mech) => ({
        id: `mechanism-${mech.id}`,
        label: mech.label,
        sublabel: "Mechanism archetype explainer",
        section: "Mechanism archetypes",
        kind: "mechanism",
        href: `/learn/mechanisms/${mech.id}/`,
      }), "Mechanism archetype");

    // Recent depegs retain their distinct dated history label.
    appendMatches(depegEventSearchData,
      (event) => fuzzyMatch(searchQuery, event.symbol) || fuzzyMatch(searchQuery, event.stablecoinId) || fuzzyMatch(searchQuery, event.slug),
      (event) => {
        const href = `/depeg/${event.slug}/`;
        const dateLabel = event.startedAt ? new Date(event.startedAt * 1000).toISOString().slice(0, 10) : "";
        // A reviewed dispute keeps the archive's badge on the palette row.
        const disputed = isDisputedAuditVerdict((event as { auditVerdict?: Parameters<typeof isDisputedAuditVerdict>[0] }).auditVerdict) ? ` · ${DEPEG_AUDIT_DISPUTED_BADGE.label}` : "";
        return {
          id: `depeg-${event.slug}`,
          label: `${event.symbol} ${event.direction === "below" ? "below" : "above"} ${event.pegType}`,
          sublabel: dateLabel
            ? `${dateLabel} · peak ${event.peakDeviationBps}bps${disputed}`
            : `peak ${event.peakDeviationBps}bps${disputed}`,
          section: "Recent depegs",
          kind: "depeg-event",
          logoId: event.stablecoinId,
          href,
          history: {
            id: `depeg-${event.slug}`, type: "page",
            label: `${event.symbol} ${dateLabel}`.trim(), sublabel: "Depeg event", href,
          },
        };
      }, "Depeg event");

    // Public docs (the markdown bodies stay out of the bundle)
    appendMatches(PUBLIC_DOCS,
      (doc) => scorePageSearchMatch(searchQuery, { label: doc.title, description: doc.summary }) > 0,
      (doc) => ({
        id: `doc-${doc.slug}`,
        label: doc.title,
        sublabel: doc.summary,
        section: "Docs",
        kind: "doc",
        href: `/docs/${doc.slug}/`,
      }), "Docs");

    appendMatches(BLOG_POSTS,
      (post) => scorePageSearchMatch(searchQuery, { label: post.title, description: post.description }) > 0,
      (post) => ({
        id: `blog-${post.slug}`,
        label: post.title,
        sublabel: post.description,
        section: "Blog",
        kind: "blog-post",
        href: `/blog/${post.slug}/`,
      }), "Blog");
  }

  let actionRowsEmitted = 0;
  for (const action of buildCommandPaletteActionDefinitions(isDark, { watchlistCount })) {
    if (
      actionRowsEmitted < SECTION_RESULT_CAP
      && (!q || fuzzyMatch(q, action.label) || fuzzyMatch(q, action.keywords))
    ) {
      items.push({
        id: action.id,
        label: action.label,
        sublabel: action.sublabel,
        section: "Actions",
        kind: "action",
        actionIcon: action.icon,
        actionId: action.actionId,
      });
      actionRowsEmitted += 1;
    }
  }

  // Empty-state verb hints. Surfaced as a quiet "Try a command" block beneath
  // the recents so the verb grammar is discoverable.
  if (!q) {
    for (const hint of VERB_HINTS) {
      items.push({
        id: hint.id,
        label: hint.label,
        sublabel: "Press Enter to prefill",
        section: "Try a command",
        kind: "verb-hint",
        actionIcon: "verb-hint",
        prefill: hint.prefill,
      });
    }
  }

  return items;
}
