import type { ReactNode } from "react";
import type { useRouter } from "next/navigation";
import {
  Moon,
  Sun,
  FileText,
  BookMarked,
  BookOpen,
  Copy,
  Newspaper,
  KeyRound,
  GitCompare,
  Terminal,
  Network,
  Globe2,
  Layers,
  Activity,
  PlayCircle,
  Wallet,
  Star,
  StarOff,
  Bell,
} from "lucide-react";
import {
  buildCommandPaletteResultDescriptors,
  buildPopularStablecoinDescriptors,
  type CommandPaletteActionIcon,
  type CommandPaletteActionId,
  type CommandPaletteResultDescriptor,
  type CommandPaletteResultKind,
  type CommandPaletteSectionedItem,
  type CommandPaletteStablecoinHealth,
  type CommandPaletteStablecoinLiveMetadata,
  type CommandPaletteHistoryItem,
} from "@/components/command-palette/command-palette-model";
import { buildCompareHrefFromCoinIds, buildPortfolioHrefFromCoinIds } from "@/lib/command-palette-verbs";
import { copyText } from "@/lib/clipboard";
import type { CommandPaletteVerbPreview } from "@/components/command-palette/command-palette-actions";

export interface CommandPaletteSearchResult extends CommandPaletteSectionedItem {
  id: string;
  label: string;
  sublabel?: string;
  /** Result kind from the descriptor; drives the `palette_selected` analytics payload. */
  kind?: CommandPaletteResultKind;
  logoUrl?: string;
  imagePath?: string;
  imageSquare?: boolean;
  imageDarkInvert?: boolean;
  icon?: ReactNode;
  /** Tracked coin behind a stablecoin or recent-coin row; the palette shows its highest exceptional state. */
  coinId?: string;
  /** Live USD market cap, shown right-aligned on stablecoin rows. */
  marketCap?: number;
  marketCapAsOf?: number;
  /** Static NAV classification, shown on stablecoin rows. */
  stablecoinHealth?: CommandPaletteStablecoinHealth;
  /** Render the sublabel in the mono face (tickers, dates - data, not prose). */
  mono?: boolean;
  /** True when selecting this row navigates to another route (suppresses opener refocus). */
  navigates?: boolean;
  onSelect: () => void;
  keywords?: string[];
}

interface BuildCommandPaletteSearchResultsOptions {
  query: string;
  history: readonly CommandPaletteHistoryItem[];
  isDark: boolean;
  watchlistCount: number;
  watchlistIds: readonly string[];
  pathname?: string | null;
  logos: Record<string, string> | undefined;
  router: ReturnType<typeof useRouter>;
  closePalette: () => void;
  addToHistory: (
    id: string,
    type: "stablecoin" | "page",
    label: string,
    sublabel: string | undefined,
    href: string,
  ) => void;
  addToWatchlist: (stablecoinId: string) => void;
  removeFromWatchlist: (stablecoinId: string) => void;
  toggleTheme: () => void;
  setQuery: (next: string) => void;
  stablecoinLiveMetadata: ReadonlyMap<string, CommandPaletteStablecoinLiveMetadata>;
  popularIds: readonly string[];
  verbPreview: CommandPaletteVerbPreview | null;
  runVerb: () => boolean;
}

function getActionIcon(icon: CommandPaletteActionIcon): ReactNode {
  switch (icon) {
    case "theme-light":
      return <Sun className="h-4 w-4" />;
    case "theme-dark":
      return <Moon className="h-4 w-4" />;
    case "copy":
      return <Copy className="h-4 w-4" />;
    case "digest":
      return <Newspaper className="h-4 w-4" />;
    case "methodology":
      return <BookOpen className="h-4 w-4" />;
    case "api-docs":
      return <KeyRound className="h-4 w-4" />;
    case "compare-watchlist":
      return <GitCompare className="h-4 w-4" />;
    case "portfolio-watchlist":
      return <Wallet className="h-4 w-4" />;
    case "watch":
      return <Star className="h-4 w-4" />;
    case "unwatch":
      return <StarOff className="h-4 w-4" />;
    case "alerts":
      return <Bell className="h-4 w-4" />;
    case "verb-hint":
      return <Terminal className="h-4 w-4" />;
    case "run-command":
      return <PlayCircle className="h-4 w-4" />;
  }
}

function getKindIcon(kind: CommandPaletteResultDescriptor["kind"]): ReactNode {
  switch (kind) {
    case "chain":
      return <Network className="h-4 w-4" />;
    case "peg":
      return <Globe2 className="h-4 w-4" />;
    case "mechanism":
      return <Layers className="h-4 w-4" />;
    case "depeg-event":
      return <Activity className="h-4 w-4" />;
    case "comparison":
      return <GitCompare className="h-4 w-4" />;
    case "case-study":
      return <BookMarked className="h-4 w-4" />;
    case "doc":
      return <BookOpen className="h-4 w-4" />;
    case "blog-post":
      return <Newspaper className="h-4 w-4" />;
    case "verb-hint":
      return <Terminal className="h-4 w-4" />;
    case "verb-run":
      return <PlayCircle className="h-4 w-4" />;
    default:
      return null;
  }
}

function buildSearchResult(
  descriptor: CommandPaletteResultDescriptor,
  {
    logos,
    router,
    closePalette,
    addToHistory,
    addToWatchlist,
    removeFromWatchlist,
    toggleTheme,
    watchlistIds,
    setQuery,
  }: Pick<
    BuildCommandPaletteSearchResultsOptions,
    | "logos"
    | "router"
    | "closePalette"
    | "addToHistory"
    | "addToWatchlist"
    | "removeFromWatchlist"
    | "toggleTheme"
    | "watchlistIds"
    | "setQuery"
  >,
): CommandPaletteSearchResult {
  const selectAction = (actionId: CommandPaletteActionId, contextCoinId?: string) => {
    switch (actionId) {
      case "theme":
        toggleTheme();
        closePalette();
        return;
      case "copy-url":
        if (typeof window !== "undefined") void copyText(window.location.href);
        closePalette();
        return;
      case "open-digest":
        router.push("/digest/");
        closePalette();
        return;
      case "open-methodology":
        router.push("/methodology/");
        closePalette();
        return;
      case "open-api-docs":
        router.push("/api/reference/");
        closePalette();
        return;
      case "compare-watchlist": {
        if (watchlistIds.length < 2) return;
        router.push(buildCompareHrefFromCoinIds(watchlistIds));
        closePalette();
        return;
      }
      case "portfolio-watchlist": {
        if (watchlistIds.length === 0) return;
        router.push(buildPortfolioHrefFromCoinIds(watchlistIds));
        closePalette();
        return;
      }
      case "context-watch": {
        if (!contextCoinId) return;
        if (watchlistIds.includes(contextCoinId)) removeFromWatchlist(contextCoinId);
        else addToWatchlist(contextCoinId);
        closePalette();
        return;
      }
      case "context-portfolio": {
        if (!contextCoinId) return;
        router.push(buildPortfolioHrefFromCoinIds([contextCoinId]));
        closePalette();
        return;
      }
      case "context-compare": {
        if (!contextCoinId) return;
        router.push(buildCompareHrefFromCoinIds([contextCoinId]));
        closePalette();
        return;
      }
      case "context-alerts": {
        if (!contextCoinId) return;
        router.push(`/pharoswatchbot/?coin=${encodeURIComponent(contextCoinId)}`);
        closePalette();
        return;
      }
    }
  };

  const PageIcon = descriptor.pageIcon;
  const onSelect = () => {
    if (descriptor.kind === "verb-hint" && descriptor.prefill) {
      setQuery(descriptor.prefill);
      return;
    }
    if (descriptor.actionId) {
      selectAction(descriptor.actionId, descriptor.contextCoinId);
      return;
    }
    if (!descriptor.href) return;
    if (descriptor.external) {
      window.open(descriptor.href, "_blank", "noopener,noreferrer");
      closePalette();
      return;
    }
    if (descriptor.history) {
      addToHistory(
        descriptor.history.id,
        descriptor.history.type,
        descriptor.history.label,
        descriptor.history.sublabel,
        descriptor.history.href,
      );
    }
    router.push(descriptor.href);
    closePalette();
  };

  const kindIcon = getKindIcon(descriptor.kind);
  const navigates =
    (Boolean(descriptor.href) && !descriptor.external)
    || descriptor.actionId === "open-digest"
    || descriptor.actionId === "open-methodology"
    || descriptor.actionId === "open-api-docs"
    || (descriptor.actionId === "compare-watchlist" && watchlistIds.length >= 2)
    || (descriptor.actionId === "portfolio-watchlist" && watchlistIds.length > 0)
    || ((descriptor.actionId === "context-portfolio"
      || descriptor.actionId === "context-compare"
      || descriptor.actionId === "context-alerts") && Boolean(descriptor.contextCoinId));

  return {
    id: descriptor.id,
    label: descriptor.label,
    sublabel: descriptor.sublabel,
    section: descriptor.section,
    stablecoinMatchCount: descriptor.stablecoinMatchCount,
    lead: descriptor.lead,
    kind: descriptor.kind,
    logoUrl: descriptor.logoId ? logos?.[descriptor.logoId] : undefined,
    imagePath: descriptor.imagePath,
    imageSquare: descriptor.imageSquare,
    imageDarkInvert: descriptor.imageDarkInvert,
    icon: descriptor.actionIcon
      ? getActionIcon(descriptor.actionIcon)
      : PageIcon
        ? <PageIcon className="h-4 w-4" />
        : kindIcon
          ? kindIcon
          : descriptor.kind === "recent" && !descriptor.logoId
            ? <FileText className="h-4 w-4" />
            : undefined,
    coinId: descriptor.kind === "stablecoin" || descriptor.kind === "recent" ? descriptor.logoId : undefined,
    marketCap: descriptor.kind === "stablecoin" ? descriptor.marketCapUsd : undefined,
    marketCapAsOf: descriptor.kind === "stablecoin" ? descriptor.marketCapAsOf : undefined,
    stablecoinHealth: descriptor.kind === "stablecoin" ? descriptor.stablecoinHealth : undefined,
    mono: descriptor.kind === "stablecoin" || descriptor.kind === "stablecoin-yield" || descriptor.kind === "depeg-event",
    navigates,
    onSelect,
  };
}

export function buildCommandPaletteSearchResults({
  query,
  history,
  isDark,
  watchlistCount,
  watchlistIds,
  pathname,
  logos,
  router,
  closePalette,
  addToHistory,
  addToWatchlist,
  removeFromWatchlist,
  toggleTheme,
  setQuery,
  stablecoinLiveMetadata,
  popularIds,
  verbPreview,
  runVerb,
}: BuildCommandPaletteSearchResultsOptions): CommandPaletteSearchResult[] {
  const ctx = {
    logos,
    router,
    closePalette,
    addToHistory,
    addToWatchlist,
    removeFromWatchlist,
    toggleTheme,
    watchlistIds,
    setQuery,
  };

  const built = buildCommandPaletteResultDescriptors({
    query,
    history,
    isDark,
    watchlistCount,
    watchlistIds,
    pathname,
    stablecoinLiveMetadata,
  }).map((descriptor) => buildSearchResult(descriptor, ctx));

  const popular = query.trim()
    ? []
    : buildPopularStablecoinDescriptors(popularIds, stablecoinLiveMetadata).map((descriptor) =>
        buildSearchResult(descriptor, ctx),
      );

  if (verbPreview) {
    const verbRow: CommandPaletteSearchResult = {
      id: "verb-run",
      label: verbPreview.label,
      sublabel: verbPreview.sublabel,
      section: "Run command",
      kind: "verb-run",
      icon: <PlayCircle className="h-4 w-4" />,
      navigates: verbPreview.runnable && !/^(?:pin|unpin|watchlist)\b/i.test(query.trim()),
      onSelect: () => {
        if (verbPreview.runnable) runVerb();
      },
    };
    return [verbRow, ...popular, ...built];
  }

  return [...popular, ...built];
}
