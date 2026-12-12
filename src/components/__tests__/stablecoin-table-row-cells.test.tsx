import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { StablecoinTableRowCells } from "@/components/stablecoin-directory/stablecoin-table-row-cells";
import { RowSparkline } from "@/components/row-sparkline";
import type * as RowSparklineModule from "@/components/row-sparkline";
import { buildStablecoinTableRowModel } from "@/components/stablecoin-directory/stablecoin-table-row-model";
import type { StablecoinTableRowCellProps } from "@/components/stablecoin-directory/stablecoin-table-row-types";
import { makePegSummaryCoin } from "@/test-utils/peg-summary-fixtures";
import { makeChainGapGuard, makeStablecoin } from "@shared/test-utils/stablecoin";
import { buildV9SafetyTableMap } from "@/lib/safety-score-v9-consumers";
import { makeReportCardsV9Response } from "@/test/fixtures/safety-score-v9";
import { makeReportCardsV9PartialCard, makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { makeDexLiquidityData } from "@/test/fixtures/dex-liquidity";
import { getScoreColor } from "@/lib/severity-colors";
import { DIRECTION_TONE_CLASSES } from "@shared/lib/classification";

vi.mock("@/components/row-sparkline", async (importOriginal) => {
  const actual = await importOriginal<typeof RowSparklineModule>();
  return { ...actual, RowSparkline: vi.fn(actual.RowSparkline) };
});

function buildRow(): StablecoinTableRowCellProps {
  const coin = makeStablecoin({
    id: "usdc-circle",
    symbol: "USDC",
    price: 1.02,
    pegType: "peggedUSD",
  });
  const pegSummary = makePegSummaryCoin({
    id: coin.id,
    symbol: coin.symbol,
    currentDeviationBps: -50,
  });
  return {
    coin,
    rank: 1,
    density: "spacious",
    densityConfig: { rowHeight: 52, iconSize: 28 },
    variant: "default",
    isVisible: (column) => column === "peg",
    pegScores: new Map([[coin.id, pegSummary]]),
    dexLiquidity: undefined,
    reportCards: undefined,
    showPinnedControl: false,
    isPinned: false,
    onPrefetch: () => undefined,
  };
}

describe("StablecoinTableRowCells peg deviation", () => {
  it.each([
    makeReportCardsV9PipelineGapCard("control", "A"),
    makeReportCardsV9PartialCard("exit", "B", { grade: "A-" }),
  ])("preserves $ratingStatus when rendering actual mobile and desktop safety cells", (card) => {
    const row = buildRow();
    const response = makeReportCardsV9Response({ cards: [card] });
    const table = buildV9SafetyTableMap(response, response.safetyScoreIdentity);
    if (table.status !== "available") throw new Error(table.reason);
    row.reportCards = table.value;
    row.isVisible = (column) => column === "grade" || column === "name";
    const model = buildStablecoinTableRowModel({
      coin: row.coin, pegScores: row.pegScores, reportCards: row.reportCards,
      density: row.density, variant: "default",
    });
    const html = renderToStaticMarkup(<table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>);
    const [mobile, desktop] = html.split("</td>");
    expect(mobile).toContain(card.grade === null ? 'title="Pipeline gap · ' : 'title="Safety grade A- · ');
    expect(desktop).toContain(card.grade === null ? "data pipeline unavailable" : "awaiting curation");
    expect(html).not.toContain("Partial evidence:");
    if (card.grade === null) {
      expect(desktop).toContain("Pipeline gap");
      expect(html).not.toContain("Safety grade NR");
      expect(html).not.toContain("Pharos grade: F");
      expect(html).not.toContain("(0/100)");
    } else {
      expect(desktop).toContain(`Pharos grade: ${card.grade}`);
    }
  });
  it("renders the published bps instead of recomputing from a newer price", () => {
    const row = buildRow();
    const model = buildStablecoinTableRowModel({
      coin: row.coin,
      pegScores: row.pegScores,
      dexLiquidity: row.dexLiquidity,
      reportCards: row.reportCards,
      density: row.density,
      variant: row.variant ?? "default",
    });
    const html = renderToStaticMarkup(
      <table>
        <tbody>
          <tr>
            <StablecoinTableRowCells row={row} model={model} />
          </tr>
        </tbody>
      </table>,
    );

    expect(html).toContain("-50 bps");
    expect(html).not.toContain("+200 bps");
  });

  it.each([
    { note: "Reference market closed", compact: "Mkt closed" },
    { note: "Reference not yet updated", compact: "Ref stale" },
  ])("renders compact '$compact' in fixed Peg cell with title and sr-only '$note'", ({ note, compact }) => {
    const row = buildRow();
    const baseModel = buildStablecoinTableRowModel({
      coin: row.coin,
      pegScores: row.pegScores,
      density: "compact",
      variant: "figmaOverview",
    });
    const model = { ...baseModel, pegDeviationBps: null, absPegDeviationBps: null, referenceNote: note };
    const html = renderToStaticMarkup(
      <table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>,
    );

    expect(html).toContain(`title="${note}"`);
    expect(html).toContain(`<span aria-hidden="true">${compact}</span>`);
    expect(html).toContain(`<span class="sr-only">${note}</span>`);
    expect(html).not.toContain("truncate");
  });

  it("uses semantic sparkline tokens, eager logos when requested, and mobile risk/star targets on Overview", () => {
    vi.mocked(RowSparkline).mockClear();
    const row: StablecoinTableRowCellProps = {
      ...buildRow(),
      variant: "figmaOverview",
      showPinnedControl: true,
      onTogglePinned: () => undefined,
      eagerLogo: true,
      logos: { "xaut-tether": "/logos/xaut.png" },
      isVisible: (column) => ["name", "price", "change7d"].includes(column),
    };
    row.coin = makeStablecoin({
      id: "xaut-tether", symbol: "XAUT", name: "Tether Gold", pegType: "peggedGOLD", price: 3703.5202,
      circulating: { peggedGOLD: 118.69 },
      circulatingPrevWeek: { peggedGOLD: 100 },
      supplyChangeBaselines: {
        day: { observedAt: 1_700_000_000, circulatingUsd: 110, circulatingNative: null },
        week: { observedAt: 1_699_481_600, circulatingUsd: 100, circulatingNative: null },
      },
    });
    const model = buildStablecoinTableRowModel({
      coin: row.coin,
      density: "spacious",
      variant: "figmaOverview",
    });
    const html = renderToStaticMarkup(
      <table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>,
    );

    expect(vi.mocked(RowSparkline).mock.calls[0]?.[0]?.positiveColor).toBe("var(--state-positive-solid)");
    expect(html).toContain("$3703.5202");
    expect(html).toContain("↑ +18.69%");
    expect(html).toContain('loading="eager"');
    expect(html).toContain("size-11");
    expect(html).toContain('aria-label="Mobile risk summary"');
    expect(html).toContain("flex md:hidden");
  });
});

describe("StablecoinTableRowCells exceptional state", () => {
  it("names the top state by the symbol and in the link name", () => {
    const row: StablecoinTableRowCellProps = {
      ...buildRow(),
      isVisible: (column) => column === "name",
      coinState: { kind: "critical", notice: { type: "danger", title: "Chain halted" } },
    };
    const model = buildStablecoinTableRowModel({ coin: row.coin, density: row.density, variant: "default" });
    const html = renderToStaticMarkup(<table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>);
    expect(html).toContain('data-coin-state="critical"');
    expect(html).toContain("details, Critical notice: Chain halted");
  });
});

describe("StablecoinTableRowCells supply availability", () => {
  it("renders partial current supply but uses existing unavailable glyphs for changes without a sparkline", () => {
    const row = buildRow();
    row.coin = makeStablecoin({
      circulating: { peggedUSD: 50 },
      circulatingPrevDay: { peggedUSD: 100 }, circulatingPrevWeek: { peggedUSD: 100 },
      supplyChainGuard: makeChainGapGuard(true),
    });
    row.isVisible = (column) => ["mcap", "change24h", "change7d"].includes(column);
    const model = buildStablecoinTableRowModel({ coin: row.coin, density: row.density, variant: "default" });
    const html = renderToStaticMarkup(<table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>);
    expect(html).toContain("$50");
    expect(html.match(/>—<\/span>/g)).toHaveLength(2);
    expect(html).not.toContain("-50.00%");
    expect(html).not.toContain("<svg");
  });

  function renderSupply(circulating: Record<string, number>, prevDay: Record<string, number> = { peggedUSD: 100 }) {
    const row = buildRow();
    row.coin.circulating = circulating;
    Object.assign(row.coin, {
      supplyChangeBaselines: {
        day: { observedAt: 1_700_000_000, circulatingUsd: prevDay.peggedUSD },
        week: { observedAt: 1_699_481_600, circulatingUsd: 100 },
      },
    });
    row.isVisible = (column) => ["mcap", "change24h", "change7d"].includes(column);
    const model = buildStablecoinTableRowModel({
      coin: row.coin, density: row.density, variant: "default",
    });
    return renderToStaticMarkup(
      <table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>,
    );
  }

  it("renders unavailable supply without a numeric market cap, contraction, or sparkline", () => {
    const html = renderSupply({});
    expect(html).toContain("Supply unavailable");
    expect(html).not.toContain("$0");
    expect(html).not.toContain("-100");
    expect(html).not.toContain("<svg");
  });

  it("renders explicit zero as $0 and a real -100% contraction", () => {
    const html = renderSupply({ peggedUSD: 0 });
    expect(html).toContain("$0");
    expect(html).toContain("-100.00%");
    expect(html).not.toContain("Supply unavailable");
  });

  it.each([
    { label: "exact zero", current: 100, text: "0.00%", tone: null },
    { label: "tiny decline", current: 99.999, text: "0.00%", tone: null },
    { label: "tiny gain", current: 100.001, text: "0.00%", tone: null },
    { label: "material decline", current: 99, text: "↓ -1.00%", tone: DIRECTION_TONE_CLASSES.down },
    { label: "material gain", current: 101, text: "↑ +1.00%", tone: DIRECTION_TONE_CLASSES.up },
  ])("keys 24h/7d arrows and tone to the printed percentage for $label", ({ current, text, tone }) => {
    const html = renderSupply({ peggedUSD: current }, { peggedUSD: 100 });
    const cells = html.match(/<span class="[^"]*">(?:(?!<\/span>)[\s\S])*?%<\/span>/g) ?? [];
    expect(cells.length).toBeGreaterThanOrEqual(1);
    for (const cell of cells) {
      expect(cell).toContain(text);
      if (tone) expect(cell).toContain(tone);
      else {
        expect(cell).not.toMatch(/↑|↓|-0\.00%|\+0\.00%/);
        expect(cell).not.toContain(DIRECTION_TONE_CLASSES.up);
        expect(cell).not.toContain(DIRECTION_TONE_CLASSES.down);
      }
    }
  });

  it("names the dated USD-valued history as a market-cap sparkline", () => {
    vi.mocked(RowSparkline).mockClear();
    const html = renderSupply({ peggedEUR: 110 });
    expect(html).toContain("+10.00%");
    expect(vi.mocked(RowSparkline).mock.calls[0]?.[0]).toMatchObject({
      ariaLabel: "7-day USD market-cap trend", data: [100, 100, 110], decorative: true,
    });
    expect(html).toContain('aria-hidden="true"');
  });

  it("does not connect a supply sparkline across absent middle history", () => {
    const html = renderSupply({ peggedUSD: 150 }, {});
    expect(html).toContain("+50.00%");
    expect(html).not.toContain("<polyline");
    expect(html).not.toContain("<path");
  });
});

describe("StablecoinTableRowCells liquidity availability", () => {
  it.each([0, null, 75])("preserves liquidity score %s in mobile and desktop cells", (liquidityScore) => {
    const row = buildRow();
    row.isVisible = (column) => column === "name" || column === "liquidity";
    row.dexLiquidity = { [row.coin.id]: makeDexLiquidityData({ liquidityScore }) };
    const model = buildStablecoinTableRowModel({
      coin: row.coin, dexLiquidity: row.dexLiquidity, density: row.density, variant: "default",
    });
    const html = renderToStaticMarkup(
      <table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>,
    );
    const spans = [...html.matchAll(/<span class="([^"]+)">([^<]*)<\/span>/g)];
    const expectedValue = liquidityScore === null ? "—" : String(liquidityScore);
    const expectedClass = liquidityScore === null ? "text-muted-foreground" : getScoreColor(liquidityScore);
    // Mobile's compact Liq badge and the standalone desktop liquidity cell.
    const liquiditySpans = spans.filter(([, className, value]) =>
      value === expectedValue && className.includes(expectedClass),
    );
    expect(liquiditySpans.length).toBeGreaterThanOrEqual(2);
    expect(model.liquidityScore).toBe(liquidityScore);
  });

  it.each([
    { grade: "NR" as const, score: null, ratingStatus: "not-rated" as const },
    { grade: "A" as const, score: 84, ratingStatus: "rated" as const },
  ])("renders Not graded instead of $grade for tokenized funds in mobile and desktop grade cells", ({ grade, score, ratingStatus }) => {
    const fundCoin = makeStablecoin({ id: "buidl-blackrock", symbol: "BUIDL", name: "BlackRock BUIDL" });
    const row: StablecoinTableRowCellProps = {
      ...buildRow(),
      coin: fundCoin,
      isVisible: (column) => column === "name" || column === "grade",
      reportCards: {
        [fundCoin.id]: {
          id: fundCoin.id,
          grade,
          score,
          ratingStatus,
          partialEvidence: null,
          pillars: { backing: { score: null }, exit: { score: null }, control: { score: null } },
          evidence: { level: "nr" },
          weakestPillar: null,
          bindingCapReason: null,
          mint: null,
        } as unknown as NonNullable<StablecoinTableRowCellProps["reportCards"]>[string],
      },
    };
    const model = buildStablecoinTableRowModel({
      coin: row.coin, reportCards: row.reportCards, density: row.density, variant: "default",
    });
    const html = renderToStaticMarkup(
      <table><tbody><tr><StablecoinTableRowCells row={row} model={model} /></tr></tbody></table>,
    );
    const [mobile, desktop] = html.split("</td>");
    expect(mobile).toContain("Not graded");
    expect(desktop).toContain("Not graded");
    expect(desktop).not.toContain(`>${grade}<`);
    expect(desktop).not.toContain("Pharos grade:");
  });
});
