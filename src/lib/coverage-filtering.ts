import { SOURCE_DEPTH_TARGET } from "@shared/lib/price-source-depth";
import { COVERAGE_FEATURES, type CoverageRow } from "@/lib/coverage";
import { WEAKEST_SORT_OPTIONS, type CoverageFilterKey, type CoverageSortKey } from "@/lib/coverage-page-config";

const FULL_COVERAGE_COUNT = COVERAGE_FEATURES.length;

function normalizeSearch(search: string) {
  return search.trim().toLowerCase();
}

export function matchesCoverageFilter(row: CoverageRow, filter: CoverageFilterKey): boolean {
  switch (filter) {
    case "all":
      return true;
    case "mica":
      return row.statuses.mica.available;
    case "genius":
      return row.statuses.genius.available;
    case "mint-authority":
      return row.statuses.mintAuthority.available;
    case "missing-mica":
      return row.statuses.mica.kind !== "data-unavailable" && !row.statuses.mica.available;
    case "missing-genius":
      return row.statuses.genius.kind !== "data-unavailable" && !row.statuses.genius.available;
    case "missing-mint-authority":
      return row.statuses.mintAuthority.kind !== "data-unavailable" && !row.statuses.mintAuthority.available;
    case "redemption":
      return row.statuses.redemption.kind !== "none" && row.statuses.redemption.kind !== "data-unavailable";
    case "live-reserves":
      return row.statuses.reserves.kind === "live";
    case "yield":
      return row.statuses.yield.available;
    case "flows":
      return row.statuses.flows.available;
    case "blacklist":
      return row.statuses.blacklist.kind === "live";
    case "weak-price":
      return (
        row.statuses.price.kind === "tracked" &&
        row.statuses.price.sourceCount != null &&
        row.statuses.price.sourceCount < SOURCE_DEPTH_TARGET
      );
    case "price-1-source":
      return row.statuses.price.kind === "tracked" && row.statuses.price.sourceCount === 1;
    case "price-2-sources":
      return row.statuses.price.kind === "tracked" && row.statuses.price.sourceCount === 2;
    case "missing-safety":
      return (
        row.statuses.safety.kind !== "data-unavailable" &&
        row.statuses.safety.kind !== "not-graded" &&
        !row.statuses.safety.available
      );
    case "missing-dex":
      return row.statuses.dex.kind !== "data-unavailable" && !row.statuses.dex.available;
    case "missing-live-reserves":
      return !["data-unavailable", "checking", "live"].includes(row.statuses.reserves.kind);
    case "missing-flows":
      return row.statuses.flows.kind !== "data-unavailable" && !row.statuses.flows.available;
    case "missing-dependency":
      // No Dependency intentionally includes both gaps and unavailable data.
      return !row.statuses.dependency.available;
    case "full-available":
      return row.coverageCount === FULL_COVERAGE_COUNT;
    case "full-headline":
      return row.headlineCoverageCount === FULL_COVERAGE_COUNT;
  }
}

type SortKeySpec = {
  key: ((row: CoverageRow) => number) | keyof CoverageRow;
  direction: "asc" | "desc";
};

function readNumeric(row: CoverageRow, key: SortKeySpec["key"]): number {
  if (typeof key === "function") return key(row);
  return row[key] as number;
}

function compareByKeys(a: CoverageRow, b: CoverageRow, specs: SortKeySpec[]): number {
  for (const spec of specs) {
    const left = readNumeric(a, spec.key);
    const right = readNumeric(b, spec.key);
    if (left !== right) {
      return spec.direction === "asc" ? left - right : right - left;
    }
  }
  return 0;
}

const MARKET_CAP_DESC: SortKeySpec = { key: "marketCapUsd", direction: "desc" };

export function sortCoverageRows(rows: CoverageRow[], sort: CoverageSortKey): CoverageRow[] {
  const cloned = [...rows];
  if (sort === "name") {
    return cloned.sort((left, right) => left.name.localeCompare(right.name));
  }
  if (sort === "most-covered") {
    return cloned.sort((left, right) =>
      compareByKeys(left, right, [
        { key: "coverageCount", direction: "desc" },
        { key: "advancedCoverageCount", direction: "desc" },
        MARKET_CAP_DESC,
      ]),
    );
  }
  if (sort === "least-covered") {
    return cloned.sort((left, right) =>
      compareByKeys(left, right, [
        { key: "coverageCount", direction: "asc" },
        { key: "headlineCoverageCount", direction: "asc" },
        MARKET_CAP_DESC,
      ]),
    );
  }
  if (sort === "most-headline") {
    return cloned.sort((left, right) =>
      compareByKeys(left, right, [
        { key: "headlineCoverageCount", direction: "desc" },
        { key: "coverageCount", direction: "desc" },
        MARKET_CAP_DESC,
      ]),
    );
  }
  if (sort === "least-headline") {
    return cloned.sort((left, right) =>
      compareByKeys(left, right, [
        { key: "headlineCoverageCount", direction: "asc" },
        { key: "coverageCount", direction: "asc" },
        MARKET_CAP_DESC,
      ]),
    );
  }
  const featureSortKey = WEAKEST_SORT_OPTIONS.find((option) => option.key === sort)?.feature;
  if (featureSortKey) {
    return cloned.sort((left, right) =>
      compareByKeys(left, right, [
        { key: (row) => row.statuses[featureSortKey].sortRank, direction: "asc" },
        { key: "headlineCoverageCount", direction: "asc" },
        MARKET_CAP_DESC,
      ]),
    );
  }
  return cloned.sort((left, right) => {
    if (right.marketCapUsd !== left.marketCapUsd) {
      return right.marketCapUsd - left.marketCapUsd;
    }
    return left.name.localeCompare(right.name);
  });
}

export function filterCoverageRows(
  rows: CoverageRow[],
  filter: CoverageFilterKey,
  sort: CoverageSortKey,
  search: string,
): CoverageRow[] {
  const normalizedSearch = normalizeSearch(search);
  return sortCoverageRows(
    rows.filter((row) => {
      if (!matchesCoverageFilter(row, filter)) return false;
      if (!normalizedSearch) return true;
      return row.name.toLowerCase().includes(normalizedSearch) || row.symbol.toLowerCase().includes(normalizedSearch);
    }),
    sort,
  );
}

export function hasCoverageFilters(filter: CoverageFilterKey, search: string): boolean {
  return filter !== "all" || normalizeSearch(search).length > 0;
}
