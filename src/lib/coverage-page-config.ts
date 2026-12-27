import {
  Activity,
  ArrowUpDown,
  Droplets,
  KeyRound,
  Landmark,
  LifeBuoy,
  Network,
  Scale,
  ScrollText,
  ShieldBan,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import {
  COVERAGE_AUTHORITATIVE_ACCENT_CLASSES,
  COVERAGE_BAR_TEXT_ON_LIGHT_CLASS,
  COVERAGE_BREAKDOWN_TONE_CLASSES,
  COVERAGE_FEATURE_ACCENT_CLASSES,
  COVERAGE_GAP_BAR_CLASS,
  type CoverageBreakdownToneKey,
} from "@shared/lib/classification";
import type { UrlStateSchema } from "@/lib/url-state";
import type { CoverageFeatureKey } from "@/lib/coverage";
import { COVERAGE_FEATURES } from "@/lib/coverage-features";

export const FEATURE_ICON: Record<CoverageFeatureKey, typeof Activity> = {
  price: Activity,
  safety: ShieldCheck,
  dex: Droplets,
  reserves: Landmark,
  redemption: LifeBuoy,
  yield: TrendingUp,
  flows: ArrowUpDown,
  blacklist: ShieldBan,
  mica: Scale,
  genius: ScrollText,
  dependency: Network,
  mintAuthority: KeyRound,
};

export { COVERAGE_BAR_TEXT_ON_LIGHT_CLASS, COVERAGE_GAP_BAR_CLASS };

export const FEATURE_ACCENT_CLASSES: Record<
  CoverageFeatureKey,
  {
    countBar: string;
    chip: string;
  }
> = COVERAGE_FEATURE_ACCENT_CLASSES;

interface CoverageBreakdownVisual {
  chip: string;
  bar: string;
  barText?: string;
}

/** Per-feature breakdown visuals; each kind picks a recipe from `COVERAGE_BREAKDOWN_TONE_CLASSES`. */
const COVERAGE_BREAKDOWN_TONES: Partial<
  Record<CoverageFeatureKey, Record<string, CoverageBreakdownToneKey>>
> = {
  price: {
    tracked: "sky",
    "price-only": "blueFaintDim",
    "sources-5-plus": "emeraldSoft",
    "sources-3-4": "skyFaint",
    "sources-2": "amber",
    "sources-1": "orangeStrong",
    "sources-0": "rose",
    missing: "gap",
    "data-unavailable": "unavailable",
  },
  safety: {
    rated: "emerald",
    "not-graded": "slate",
    nr: "gap",
    "data-unavailable": "amberOutage",
  },
  dex: {
    primary: "emerald",
    mixed: "cyan",
    fallback: "amber",
    legacy: "violet",
    "data-unavailable": "unavailable",
  },
  reserves: {
    live: "emerald",
    "live-configured": "amberMuted",
    checking: "yellow",
    "curated-validated": "skyMuted",
    proof: "violetMuted",
    curated: "blueSoftMuted",
    estimated: "orangeMuted",
    "data-unavailable": "unavailable",
  },
  redemption: {
    "modeled-heuristic": "amberStrongMuted",
    "resolved-unscored": "violetStrongMuted",
    "configured-unrated": "orangeStrongMuted",
    impaired: "redStrongMuted",
    "offchain-issuer": "rose",
    "psm-swap": "sky",
    "queue-redeem": "violet",
    "collateral-redeem": "blue",
    "stablecoin-redeem": "emerald",
    "basket-redeem": "teal",
    "data-unavailable": "unavailable",
  },
  yield: {
    covered: "teal",
    uncovered: "gap",
    "data-unavailable": "unavailable",
  },
  flows: {
    full: "indigo",
    "partial-history": "skyMuted",
    tracked: "skyMuted",
    bootstrapping: "violetMuted",
    unknown: "amberDim",
    "data-unavailable": "unavailable",
  },
  blacklist: {
    live: "roseStrong",
    yes: "redStrong",
    upstream: "orangeStrong",
    possible: "amberStrong",
    no: "emeraldStrong",
    "data-unavailable": "unavailable",
  },
  mica: {
    authorized: "emerald",
    pending: "amber",
    transitional: "amberMuted",
    "non-compliant": "redHeavy",
    "out-of-scope": "gap",
    unassessed: "gap",
  },
  genius: {
    "ppsi-approved": "emerald",
    "state-qualified": "emeraldFaint",
    "official-application-pending": "amber",
    "issuer-announced-intent": "sky",
    "no-public-authorization-found": "gap",
    "not-applicable": "gap",
    unknown: "amberMuted",
    unassessed: "gap",
  },
  dependency: {
    both: "violet",
    dependent: "amberStrong",
    upstream: "frostBlue",
    "resolved-none": "emeraldFaint",
    gaps: "gap",
    "data-unavailable": "unavailable",
  },
  mintAuthority: {
    "no-privileged-mint": "emeraldFaint",
    "governed-mint": "skyFaint",
    "multisig-mint": "violetMuted",
    "issuer-or-backend-mint": "amber",
    "bridge-mint": "cyan",
    "inherited-authority": "slate",
    unknown: "gap",
    "score-hardened": "emerald",
    "score-governed": "blueSoft",
    "score-managed": "amber",
    "score-concentrated": "orangeStrong",
    "score-exposed": "redHeavy",
    "score-nr": "gap",
  },
};

export const COVERAGE_BREAKDOWN_VISUAL_CLASSES: Partial<
  Record<CoverageFeatureKey, Record<string, CoverageBreakdownVisual>>
> = Object.fromEntries(
  Object.entries(COVERAGE_BREAKDOWN_TONES).map(([feature, kinds]) => [
    feature,
    Object.fromEntries(Object.entries(kinds).map(([kind, spec]) => [kind, COVERAGE_BREAKDOWN_TONE_CLASSES[spec]])),
  ]),
);
export const AUTHORITATIVE_ACCENT = COVERAGE_AUTHORITATIVE_ACCENT_CLASSES;

export const FILTER_OPTIONS = [
  { key: "all", group: "tier", label: "All coins" },
  { key: "full-available", group: "tier", label: "Fully available" },
  { key: "full-headline", group: "tier", label: "Fully headline" },
  { key: "redemption", group: "feature", label: "Redemption" },
  { key: "yield", group: "feature", label: "Yield" },
  { key: "live-reserves", group: "feature", label: "Reserves" },
  { key: "flows", group: "feature", label: "Flows" },
  { key: "blacklist", group: "feature", label: "FreezeWatch" },
  { key: "mica", group: "feature", label: "MiCA" },
  { key: "genius", group: "feature", label: "GENIUS" },
  { key: "mint-authority", group: "feature", label: "Mint Auth" },
  { key: "missing-safety", group: "gap", label: "No Safety" },
  { key: "missing-dex", group: "gap", label: "No DEX" },
  { key: "missing-live-reserves", group: "gap", label: "No Reserves" },
  { key: "price-1-source", group: "gap", label: "1 price source" },
  { key: "price-2-sources", group: "gap", label: "2 price sources" },
  { key: "weak-price", group: "gap", label: "Weak price" },
  { key: "missing-flows", group: "gap", label: "No Flows" },
  { key: "missing-dependency", group: "gap", label: "No Dependency" },
  { key: "missing-mica", group: "gap", label: "No MiCA" },
  { key: "missing-genius", group: "gap", label: "No GENIUS" },
  { key: "missing-mint-authority", group: "gap", label: "No Mint Auth" },
] as const;

export type CoverageFilterKey = (typeof FILTER_OPTIONS)[number]["key"];

export function getCoverageMatrixFilterGroups() {
  return (["tier", "feature", "gap"] as const).map((group) =>
    FILTER_OPTIONS.filter((option) => option.group === group),
  );
}

export const WEAKEST_SORT_OPTIONS = [
  { key: "weakest-price", feature: "price", label: "Price" },
  { key: "weakest-safety", feature: "safety", label: "Safety" },
  { key: "weakest-dex", feature: "dex", label: "DEX" },
  { key: "weakest-reserves", feature: "reserves", label: "Reserves" },
  { key: "weakest-redemption", feature: "redemption", label: "Redemption" },
  { key: "weakest-yield", feature: "yield", label: "Yield" },
  { key: "weakest-flows", feature: "flows", label: "Flows" },
  { key: "weakest-dependency", feature: "dependency", label: "Dependency" },
  { key: "weakest-mica", feature: "mica", label: "MiCA" },
  { key: "weakest-genius", feature: "genius", label: "GENIUS" },
  { key: "weakest-mint-authority", feature: "mintAuthority", label: "Mint Auth" },
] as const satisfies readonly { key: string; feature: CoverageFeatureKey; label: string }[];

export const SORT_OPTIONS = [
  {
    group: "Overview",
    options: [
      { key: "market-cap", label: "Market cap" },
      { key: "name", label: "Alphabetical" },
      { key: "most-covered", label: "Most available" },
      { key: "least-covered", label: "Least available" },
      { key: "most-headline", label: "Most headline" },
      { key: "least-headline", label: "Weakest headline" },
    ],
  },
  {
    group: "Weakest feature first",
    options: WEAKEST_SORT_OPTIONS,
  },
] as const;

export type CoverageSortKey = (typeof SORT_OPTIONS)[number]["options"][number]["key"];

/** Canonical matrix filter triggered from each Feature Snapshot row's inspect action. */
export const COVERAGE_FEATURE_SNAPSHOT_FILTERS: Record<
  CoverageFeatureKey,
  { filter: CoverageFilterKey; label: string; ariaLabel: string }
> = {
  price: {
    filter: "weak-price",
    label: "Weak price",
    ariaLabel: "Weak price: filter matrix to coins with weak price coverage",
  },
  safety: {
    filter: "missing-safety",
    label: "No Safety",
    ariaLabel: "No Safety: filter matrix to coins missing a Safety Score",
  },
  dex: {
    filter: "missing-dex",
    label: "No DEX",
    ariaLabel: "No DEX: filter matrix to coins missing DEX coverage",
  },
  reserves: {
    filter: "live-reserves",
    label: "Score-grade",
    ariaLabel: "Score-grade: filter matrix to coins with score-grade live reserves",
  },
  redemption: {
    filter: "redemption",
    label: "Has redemption",
    ariaLabel: "Has redemption: filter matrix to coins with redemption coverage",
  },
  yield: {
    filter: "yield",
    label: "Has yield",
    ariaLabel: "Has yield: filter matrix to coins with yield coverage",
  },
  flows: {
    filter: "flows",
    label: "Has flows",
    ariaLabel: "Has flows: filter matrix to coins with mint/burn flow coverage",
  },
  blacklist: {
    filter: "blacklist",
    label: "FreezeWatch",
    ariaLabel: "FreezeWatch: filter matrix to FreezeWatch-tracked coins",
  },
  mica: {
    filter: "mica",
    label: "Has MiCA",
    ariaLabel: "Has MiCA: filter matrix to MiCA-assessed coins",
  },
  genius: {
    filter: "genius",
    label: "Has GENIUS",
    ariaLabel: "Has GENIUS: filter matrix to GENIUS-assessed coins",
  },
  dependency: {
    filter: "missing-dependency",
    label: "No Dep.",
    ariaLabel: "No Dep.: filter matrix to coins missing dependency coverage",
  },
  mintAuthority: {
    filter: "mint-authority",
    label: "Has Mint Auth",
    ariaLabel: "Has Mint Auth: filter matrix to coins with reviewed mint authority",
  },
};

interface CoverageMatrixUrlState {
  filter: CoverageFilterKey;
  sort: CoverageSortKey;
}

export const COVERAGE_MATRIX_URL_SCHEMA: UrlStateSchema<CoverageMatrixUrlState> = {
  filter: {
    kind: "enum",
    defaultValue: "all",
    allowedValues: FILTER_OPTIONS.map((option) => option.key),
  },
  sort: {
    kind: "enum",
    defaultValue: "market-cap",
    allowedValues: SORT_OPTIONS.flatMap((group) =>
      group.options.map((option) => option.key),
    ),
  },
};

export const MOBILE_PREVIEW_FEATURES: readonly CoverageFeatureKey[] = [
  "price",
  "safety",
  "dex",
  "reserves",
  "redemption",
  "flows",
] as const;

interface LegendItem {
  term: string;
  description: string;
}

// General legend entries that are not tied to a specific feature's resolver
// (cross-cutting status terms surfaced by multiple features).
const GENERAL_LEGEND_ITEMS: readonly LegendItem[] = [
  {
    term: "NR",
    description: "No current rating or observed row is available for that surface.",
  },
  {
    term: "Data n/a",
    description:
      "The backing feed failed or has not returned usable data, so the state is not counted as a coverage gap.",
  },
  {
    term: "—",
    description: "Pharos does not currently expose that feature for the asset.",
  },
];

export function getLegendGroups(): ReadonlyArray<{
  label: string;
  items: ReadonlyArray<LegendItem>;
}> {
  return [
    { label: "General", items: GENERAL_LEGEND_ITEMS },
    ...COVERAGE_FEATURES.map((feature) => ({ label: feature.legendLabel ?? feature.label, items: feature.legendItems })),
  ].filter((group) => group.items.length > 0);
}
