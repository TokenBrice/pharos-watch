/**
 * Command-palette type declarations.
 *
 * Split out of `command-palette-model.ts` so the section/action/result shapes
 * can be imported without pulling in the static data tables, lucide icons, or
 * scoring math. `command-palette-model.ts` re-exports these for existing
 * importers.
 */
import type { NavItem } from "@/lib/nav-config";

export type CommandPaletteSection =
  | "Run command"
  | "This coin"
  | "Recent"
  | "Popular"
  | "Stablecoins"
  | "Pages"
  | "Entities"
  | "Chains"
  | "Peg currencies"
  | "Comparisons"
  | "Case studies"
  | "Mechanism archetypes"
  | "Recent depegs"
  | "Docs"
  | "Blog"
  | "Actions"
  | "Try a command";
export type CommandPaletteActionId =
  | "theme"
  | "copy-url"
  | "open-digest"
  | "open-methodology"
  | "open-api-docs"
  | "compare-watchlist"
  | "portfolio-watchlist"
  | "context-watch"
  | "context-portfolio"
  | "context-compare"
  | "context-alerts";
export type CommandPaletteActionIcon =
  | "theme-light"
  | "theme-dark"
  | "copy"
  | "digest"
  | "methodology"
  | "api-docs"
  | "compare-watchlist"
  | "portfolio-watchlist"
  | "watch"
  | "unwatch"
  | "alerts"
  | "verb-hint"
  | "run-command";

export interface CommandPaletteActionDefinition {
  id: string;
  actionId: CommandPaletteActionId;
  label: string;
  sublabel: string;
  keywords: string;
  icon: CommandPaletteActionIcon;
}

export interface CommandPaletteGroup<TItem> {
  section: string;
  items: TItem[];
}

export interface CommandPaletteSectionedItem {
  section: CommandPaletteSection;
  /** Unique registry matches before the row cap and any yield shortcuts. */
  stablecoinMatchCount?: number;
  /** Unique entity matches before the row cap. */
  entityMatchCount?: number;
  /**
   * Set when this item's section earned the top-of-results position for the
   * current query (strong label/keyword page hit, or an exact peg-name hit).
   * Promoted sections render above the Stablecoins block.
   */
  lead?: boolean;
}

export interface CommandPaletteHistoryItem {
  id: string;
  type: "stablecoin" | "page";
  label: string;
  sublabel?: string;
  href: string;
}

export type CommandPaletteResultKind =
  | "recent"
  | "stablecoin"
  | "stablecoin-yield"
  | "page"
  | "entity"
  | "action"
  | "chain"
  | "peg"
  | "mechanism"
  | "depeg-event"
  | "comparison"
  | "case-study"
  | "doc"
  | "blog-post"
  | "verb-hint"
  | "verb-run";

/** Static NAV classification; peg and incident state come from the coin-state ladder. */
export type CommandPaletteStablecoinHealth = { kind: "nav" };

export interface CommandPaletteStablecoinLiveMetadata {
  marketCapUsd?: number;
  /** Producer Unix seconds; present only for a retained, not current, cap. */
  marketCapAsOf?: number;
  health?: CommandPaletteStablecoinHealth;
}

export interface CommandPaletteResultDescriptor extends CommandPaletteSectionedItem {
  id: string;
  label: string;
  sublabel?: string;
  kind: CommandPaletteResultKind;
  logoId?: string;
  /** Static image path (e.g. chain logo) when not driven by the logos hook. */
  imagePath?: string;
  /** Render the static image as a square thumbnail instead of a circle. */
  imageSquare?: boolean;
  /** Apply CSS invert in dark mode (used for chain logos with darkInvert). */
  imageDarkInvert?: boolean;
  marketCapUsd?: number;
  marketCapAsOf?: number;
  stablecoinHealth?: CommandPaletteStablecoinHealth;
  href?: string;
  external?: boolean;
  pageIcon?: NavItem["icon"];
  actionIcon?: CommandPaletteActionIcon;
  actionId?: CommandPaletteActionId;
  /** Target coin id for route-contextual dossier actions. */
  contextCoinId?: string;
  /** For verb-hint rows: the literal text the palette input should be set to. */
  prefill?: string;
  history?: {
    id: string;
    type: "stablecoin" | "page";
    label: string;
    sublabel?: string;
    href: string;
  };
}
