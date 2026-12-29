import { readPriceSources, type PriceSourceQuote } from "@shared/lib/price-source-depth";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type {
  CoverageBreakdownItem,
  CoverageRow,
  CoverageStatus,
} from "@/lib/coverage-types";
import {
  breakdownItem,
  createDataUnavailableStatus,
  createBreakdownCounter,
  createPresetStatus,
  DATA_UNAVAILABLE_KIND,
  defineCoverageFeature,
  statusKindsFromPresets,
  type CoverageLegendItem,
  type CoverageStatusPreset,
} from "./shared";

const PRICE_STATUS_PRESETS = {
  tracked: {
    kind: "tracked",
    label: "Tracked",
    tone: "emerald",
    available: true,
    sortRank: 3,
    detail: "Live peg monitoring, peg score coverage, and depeg-event history are available.",
  },
  "price-only": {
    kind: "price-only",
    label: "Price only",
    tone: "sky",
    available: true,
    sortRank: 2,
    detail: "NAV-priced token. Price tracking is available, but peg/depeg logic is not applicable.",
  },
  missing: {
    kind: "missing",
    label: "Missing",
    tone: "rose",
    available: false,
    sortRank: 0,
    detail: "No peg-summary row is currently available for this asset.",
  },
} satisfies Record<string, CoverageStatusPreset>;

function resolvePrice(
  coin: Pick<StablecoinMeta, "flags">,
  hasPegCoverage: boolean,
  quote: PriceSourceQuote = {},
  dataAvailable = true,
): CoverageStatus {
  if (!dataAvailable) {
    return createDataUnavailableStatus("Price and depeg");
  }

  if (quote.currentPriceUnavailable) {
    const status = createPresetStatus(PRICE_STATUS_PRESETS.missing);
    status.detail = "No observed market price is available for this asset.";
    return status;
  }

  if (coin.flags.navToken) {
    return createPresetStatus(PRICE_STATUS_PRESETS["price-only"]);
  }

  if (hasPegCoverage) {
    const status = createPresetStatus(PRICE_STATUS_PRESETS.tracked);
    const { names, checks } = readPriceSources(quote);
    if (names) {
      status.sourceCount = names.length;
      status.sourceNames = names;
    }
    if (checks.length) {
      status.marketCheckAgreement = new Map(checks.map(({ source, agrees }) => [source, agrees]));
      status.marketCheckNames = [...status.marketCheckAgreement.keys()].filter((key) => !quote.consensusSources?.includes(key));
    }
    if (quote.priceConfidence) status.priceConfidence = quote.priceConfidence;
    return status;
  }

  return createPresetStatus(PRICE_STATUS_PRESETS.missing);
}

/**
 * One observed-depth population for the Price row and the Source-target tile:
 * a row counts when its price depth is observed (Tracked with a reported
 * `sourceCount`) or Missing (uncovered, separate from explicit zero). NAV
 * price-only and Data n/a rows stay outside both denominators.
 */
export function countsTowardPriceDepth(row: CoverageRow): boolean {
  const status = row.statuses.price;
  return (
    status.kind !== DATA_UNAVAILABLE_KIND &&
    status.kind !== "price-only" &&
    (status.sourceCount != null || status.kind === "missing")
  );
}

function formatPrice(
  rows: readonly CoverageRow[],
  breakdownMap: ReadonlyMap<string, number>,
): CoverageBreakdownItem[] {
  const get = createBreakdownCounter(breakdownMap);
  const items: CoverageBreakdownItem[] = [
    breakdownItem("tracked", "tracked", get("tracked")),
    breakdownItem("price-only", "price-only", get("price-only")),
  ];
  const unavailable = get(DATA_UNAVAILABLE_KIND);
  if (unavailable > 0) {
    items.push(breakdownItem(DATA_UNAVAILABLE_KIND, "data n/a", unavailable));
  }

  // Only a fully observed set of Tracked rows can be partitioned by depth.
  // The denominator breakdown already excludes omitted candidate arrays.
  const counts = rows.flatMap(({ statuses: { price } }) =>
    price.kind === "tracked" && price.sourceCount != null ? [price.sourceCount] : [],
  );
  if (counts.length === get("tracked")) {
    const depth = (min: number, max = min) => counts.filter((n) => n >= min && n <= max).length;
    items.push(
      breakdownItem("sources-5-plus", "5+ sources", depth(5, Infinity)),
      breakdownItem("sources-3-4", "3–4 sources", depth(3, 4)),
      breakdownItem("sources-2", "2 sources", depth(2)),
      breakdownItem("sources-1", "1 source", depth(1)),
      breakdownItem("sources-0", "0 sources", depth(0)),
    );
  }
  items.push(breakdownItem("missing", "Missing", get("missing")));
  return items.filter((item) => item.count > 0);
}

const PRICE_LEGEND: readonly CoverageLegendItem[] = [
  {
    term: "Tracked",
    description: "Price and depeg monitoring are available. Each source counts once across price candidates and market checks.",
    kinds: ["tracked"],
  },
  {
    term: "Price only",
    description: "NAV-priced asset with price coverage, but no peg or depeg tracking.",
    kinds: ["price-only"],
  },
  {
    term: "Missing",
    description: "No observed market price is currently available for this asset.",
    kinds: ["missing"],
  },
] as const;

export const coverageFeature = defineCoverageFeature({
  statusKinds: [...statusKindsFromPresets(PRICE_STATUS_PRESETS), DATA_UNAVAILABLE_KIND],
  legendItems: PRICE_LEGEND,
  breakdownTones: {
    tracked: "sky",
    "price-only": "blueFaintDim",
    "sources-5-plus": "emeraldSoft",
    "sources-3-4": "skyFaint",
    "sources-2": "amber",
    "sources-1": "orangeStrong",
    "sources-0": "rose",
    missing: "gap",
    [DATA_UNAVAILABLE_KIND]: "unavailable",
  },
  resolve: resolvePrice,
  formatBreakdown: formatPrice,
});
