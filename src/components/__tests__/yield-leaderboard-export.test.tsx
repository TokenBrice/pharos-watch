// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { YieldLeaderboard } from "@/components/yield/yield-leaderboard";
import {
  makeYieldViewModelRow,
  YIELD_TEST_PROVENANCE,
} from "@/components/__tests__/yield-test-support";
import type { YieldViewModelRow } from "@/lib/yield-view-model";
import type { YieldSourceDisplayClock } from "@/lib/yield-source-presentation";

const { downloadCsvWithPreambleMock } = vi.hoisted(() => ({
  downloadCsvWithPreambleMock: vi.fn(),
}));

vi.mock("@/lib/exports/csv", () => ({ downloadCsvWithPreamble: downloadCsvWithPreambleMock }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: React.ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>{children}</button>
  ),
}));
vi.mock("@/hooks/api-hooks", () => ({ useYieldRankings: () => ({ data: undefined, dataUpdatedAt: 0 }) }));
vi.mock("@/hooks/use-yield-compare-selection", () => ({
  useYieldCompareSelection: () => ({ ids: [], has: () => false, toggle: vi.fn(), clear: vi.fn(), canAdd: true }),
}));
vi.mock("@/hooks/use-prefetch-stablecoin", () => ({ usePrefetchStablecoin: () => vi.fn() }));
vi.mock("@/hooks/use-sorted-paginated-table", () => ({
  useSortedPaginatedTable: (rows: unknown[]) => ({
    sortKey: "pys", sortDirection: "desc", toggleSort: vi.fn(), sortedRows: rows, effectivePage: 1, totalPages: 1,
    paginatedRows: [], pageStartIndex: 0, rangeStart: rows.length > 0 ? 1 : 0, rangeEnd: rows.length,
    totalRows: rows.length, onPreviousPage: vi.fn(), onNextPage: vi.fn(),
  }),
}));
vi.mock("@/components/yield/yield-instrument-board", () => ({ YieldInstrumentBoard: () => null }));
vi.mock("@/components/yield/yield-source-sheet", () => ({ YieldSourceSheet: () => null }));
vi.mock("@/components/yield/yield-compare-tray", () => ({ YieldCompareTray: () => null }));
vi.mock("@/components/yield/yield-compare-drawer", () => ({ YieldCompareDrawer: () => null }));
vi.mock("@/components/table-pagination", () => ({ TablePagination: () => null }));

afterEach(() => {
  downloadCsvWithPreambleMock.mockClear();
});

/** Renders the board with `rows`, clicks export and returns the CSV call ([data, columns, , preamble]). */
function exportRows(rows: YieldViewModelRow[], sourceClock?: YieldSourceDisplayClock) {
  render(
    <YieldLeaderboard
      rows={rows}
      logos={{}}
      riskFreeRate={3.5}
      medianApy={4}
      scalingFactor={1}
      updatedAt={1_778_908_800}
      {...(sourceClock ? { sourceClock } : {})}
      filterSummary={{
        visibleCount: rows.length,
        totalCount: rows.length,
        comparisonLabel: "",
        activeFilters: [],
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
  return downloadCsvWithPreambleMock.mock.calls[0]!;
}

describe("YieldLeaderboard export", () => {
  it("preserves default-safety provenance verbatim", () => {
    const row = makeYieldViewModelRow({
      provenance: {
        ...YIELD_TEST_PROVENANCE,
        safetyProvenance: "default-safety",
      },
    });

    const [data, columns] = exportRows([row]);
    expect(downloadCsvWithPreambleMock).toHaveBeenCalledTimes(1);

    const safetyProvenance = (columns as Array<{
      header: string;
      accessor: (entry: unknown) => unknown;
    }>).find((column) => column.header === "Safety provenance");

    expect(safetyProvenance?.accessor((data as unknown[])[0])).toBe("default-safety");
  });

  it("records the source assessment clock beside the publication as-of date", () => {
    const [, , , preamble] = exportRows([makeYieldViewModelRow({})], { assessedAt: 1_778_908_803 });
    expect(preamble.asOfISO).toBe(new Date(1_778_908_800 * 1000).toISOString());
    expect(preamble.sourceGenerations).toEqual({ sourceAssessed: new Date(1_778_908_803 * 1000).toISOString() });
    expect([screen.getByRole("button", { name: "Download NDJSON" }), screen.getByRole("button", { name: "Copy as Markdown" })]).toBeTruthy();
  });

  it("omits the source assessment clock when it is unknown", () => {
    const [, , , preamble] = exportRows([makeYieldViewModelRow({})]);
    expect(preamble).not.toHaveProperty("sourceGenerations");
  });

  it("exports the published view rank instead of the current sort position", () => {
    const rows = [
      makeYieldViewModelRow({ id: "b", symbol: "B", viewRank: 2, rankLabel: "#2" }),
      makeYieldViewModelRow({ id: "a", symbol: "A", viewRank: 1, rankLabel: "#1" }),
    ];

    const [data, columns] = exportRows(rows);
    const rank = (columns as Array<{
      header: string;
      accessor: (entry: unknown) => unknown;
    }>).find((column) => column.header === "Rank")!;

    expect(rank.accessor((data as unknown[])[0])).toBe(2);
    expect(rank.accessor((data as unknown[])[1])).toBe(1);
  });
});
