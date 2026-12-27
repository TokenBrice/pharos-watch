// @vitest-environment jsdom

import { expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { PriceTransparencyCard } from "@/components/stablecoin-detail/price-transparency-card";
import { resolvePriceTransparencySourceStatus as status } from "@/components/stablecoin-detail/price-transparency-status";

type CardProps = React.ComponentProps<typeof PriceTransparencyCard>;
const cg = "coingecko";
function quote(overrides: Partial<CardProps["coinData"]> = {}): CardProps["coinData"] {
  const at = Math.floor(Date.now() / 1000) - 60;
  return {
    price: 1, pegType: "peggedUSD", priceSource: cg, priceConfidence: "high",
    priceUpdatedAt: at, priceObservedAt: at, priceObservedAtMode: "upstream", ...overrides,
  };
}

const cardEl = (props: Partial<CardProps> = {}) => (
  <PriceTransparencyCard coinData={quote()} consensusSources={[cg]} agreeSources={[cg]} {...props} />
);
const renderCard = (props: Partial<CardProps> = {}) => render(cardEl(props));

afterEach(() => vi.restoreAllMocks());

describe("source status", () => {
  it("marks absent sources", () => {
    expect(status("redstone", ["binance"], ["binance", "coingecko"], false)).toBe("no-data");
  });

  it("excludes protocol overrides", () => {
    expect(status("binance", ["binance"], ["binance"], true)).toBe("not-applicable");
  });
});

describe("PriceTransparencyCard", () => {
  it.each([false, true])("hydrates against a later clock (compact=%s)", async (compact) => {
    const savedAt = Date.parse("2026-10-10T12:00:00Z");
    const now = vi.spyOn(Date, "now").mockReturnValue(savedAt);
    const element = cardEl({ compact });
    const container = document.createElement("div");
    container.innerHTML = renderToString(element);
    now.mockReturnValue(savedAt + 3600_000);
    const errors: unknown[] = [];
    const root = hydrateRoot(container, element, { onRecoverableError: (error) => errors.push(error) });
    try {
      await waitFor(() => expect(container.textContent).toContain("1h"));
      expect(errors).toEqual([]);
    } finally {
      await act(() => root.unmount());
    }
  });

  it("explains current pricing", () => {
    renderCard();
    const triggers = screen.getAllByRole("button", { name: "Explain Price Transparency" });
    expectNoRole("button", { name: "Explain Peg Score" });
    act(() => { triggers.at(-1)!.click(); });
    expectText("The current USD price, its confidence and the sources checked. Market checks do not set the price.");
    expectNoText(/time-at-peg/);
  });

  it("links the pricing methodology", () => {
    renderCard();
    const links = screen.getAllByRole("link", { name: "View methodology" }).map((a) => a.getAttribute("href"));
    expect(links).toContainEqual(expect.stringMatching(/^\/methodology\/?#pricing-pipeline-methodology$/));
    expect(links.join()).not.toMatch(/pegscore/);
  });

  it("keeps the compact title plain", () => {
    renderCard({ compact: true });
    expectNoRole("button", { name: "Explain Price Transparency" });
  });

  it.each([false, true])("names the USD basis for a non-USD peg in compact=%s", (compact) => {
    renderCard({ coinData: quote({ pegType: "peggedEUR", price: 1.1187 }), compact });
    expectText(/USD 1\.1187/);
    expectNoText(/\$1\.1187/);
  });

  it.each([false, true])("separates nominal par from observations in compact=%s", (compact) => {
    renderCard({
      coinData: quote({
        priceSource: "protocol-par", priceObservedAtMode: "nominal_reference",
        nominalPriceReference: { price: 1, source: "protocol-par", mode: "nominal_reference" },
      }),
      compact,
    });
    expectText("N/A");
    expectText("Observed price unavailable now");
    expectText(/Nominal par reference:.*1\.0000/);
    expectNoText(/^high$/i);
    expectNoText(/Updated|1m|1 min/);
    expectNoText("Protocol Redemption");
    expectNoText("Used");
  });

  it("pairs a discount with nominal par", () => {
    renderCard({
      coinData: quote({
        price: 0.95,
        nominalPriceReference: { price: 1, source: "protocol-par", mode: "nominal_reference" },
      }),
    });
    expectText("$0.9500");
    expectText("High confidence");
    expectText(/Nominal par reference:.*1\.0000/);
  });

  it("groups named venues by role", () => {
    renderCard({
      coinData: quote({ priceSource: "coingecko+kraken+bitstamp+jupiter" }),
      consensusSources: [cg, "kraken", "bitstamp", "jupiter"],
      agreeSources: [cg, "kraken", "bitstamp"],
    });
    expectText("Set by 3 agreeing sources");
    expectText("4 sources checked");
    expectNoText(/3\+\/3/);
    const used = screen.getByRole("list", { name: "Used for price" });
    expect(within(used).getByText("Kraken")).toBeTruthy();
    expect(within(used).getByText("Bitstamp")).toBeTruthy();
    const checked = screen.getByRole("list", { name: "Also checked" });
    expect(within(checked).getByText("Jupiter")).toBeTruthy();
    expect(within(checked).queryByText("Kraken")).toBeNull();
    expectText(/other tracked sources? had no feed for this coin\./);
  });

  const at = Date.parse("2026-11-13T19:00:00Z") / 1000;
  const clock = { observedAt: at, checkedAt: at + 30, freshnessBudgetSec: 60 };
  const jupiter = { ...clock, kind: "jupiter", source: "jupiter", priceUsd: 1.19, agrees: true, mint: "1".repeat(32), blockId: 1, liquidityUsd: 1e6 } as const;

  it("counts a non-voting check", () => {
    renderCard({ coinData: quote({ price: 1.19, priceChecks: [jupiter], priceConfidence: "single-source", priceObservedAt: at }) });
    for (const text of ["2 sources checked · target 3", "Set by CoinGecko", "Single-source price", "Market checks at update"]) expectText(text);
  });

  it("names the source shortfall", () => {
    renderCard({ coinData: quote({ priceSource: "coingecko+kraken" }), consensusSources: [cg, "kraken"], agreeSources: [cg, "kraken"] });
    expectText("2 sources checked · target 3");
  });

  it.each([false, true])("compares in CHF without adding votes (compact=%s)", (compact) => {
    renderCard({
      coinData: quote({ pegType: "peggedCHF", price: 1.189, priceConfidence: "single-source", priceObservedAt: at, priceChecks: [
        jupiter,
        { ...clock, kind: "chainlink-heartbeat", source: "chainlink-market", priceUsd: 1.188, agrees: true,
          deviationBps: 100, heartbeatSec: 3600, chain: "base", proxyAddress: "0x" + "1".repeat(40) },
        { ...clock, kind: "dex-execution", source: "uniswap-v3-dex", priceUsd: 1.1662, agrees: false,
          poolKey: "ethereum:0x" + "1".repeat(40), blockNumber: 1, blockHash: "0x" + "a".repeat(64), blockTimestamp: at + 1,
          generationId: "g", quoteAssetId: "usdc-circle", quoteSource: "bitstamp", quoteObservedAt: at, feeTierPips: 3000 },
      ] }),
      dexPriceCheck: { agrees: true, dexPrice: 1.1866, dexDeviationBps: -20, sourcePools: 5, sourceTvl: 3_390_000, observedAtSec: at },
      pegCurrency: "CHF", pegRef: 1.19, compact,
    });
    for (const text of [
      "CHF 0.9992", "USD 1.1890", "CHF 0.9971", "Jupiter", "Solana price feed", "CHF 1.0000", "Within 0.5%", "Uniswap V3",
      "Ethereum · USDC/USD via Bitstamp · 0.3% fee tier", "CHF 0.9800", "Outside 0.5%", "Set by CoinGecko", "4 sources checked", "Within 1%",
    ]) expectText(text);
    expect(screen.getAllByText("2026-11-13 19:00:00 UTC")).toHaveLength(3);
  });

  it.each([
    { pegCurrency: "GOLD", expected: "$3,844.03" },
    { pegCurrency: undefined, expected: "USD 3,844.03" },
  ])("keeps cents above 1K ($expected)", ({ pegCurrency, expected }) => {
    renderCard({ coinData: quote({ pegType: "peggedGOLD", price: 3844.0331 }), pegCurrency, pegRef: 3850, compact: true });
    expectText(expected);
    expectNoText(/3844\.0331/);
  });

  it("keeps the DEX comparison out of rail depth", () => {
    const { container } = renderCard({
      coinData: quote({ priceSource: "coingecko+kraken+uniswap-v3-dex" }),
      consensusSources: [cg, "kraken", "uniswap-v3-dex"],
      agreeSources: [cg, "kraken"],
      dexPriceCheck: { agrees: true, dexPrice: 0.9992, dexDeviationBps: 8.1, sourcePools: 12, sourceTvl: 22_320_000 },
      compact: true,
    });
    expectRole("heading", { name: "Price Transparency" });
    expectNoText("DEX prices");
    for (const text of [
      "$1.0000", "High confidence", "3 sources checked", "DEX check", "Agrees",
      "DEX price is within 0.5% of the primary price.", "$0.9992", /12 DEX price sources/,
      "0.08% from reference", "CoinGecko", "Kraken", "Uniswap V3",
    ]) expectText(text);
    for (const logo of [cg, "kraken", "uniswap-v3"]) {
      expect(container.querySelector(`img[src*="${logo}.png"]`)).toBeTruthy();
    }
  });

  describe("DEX check verdict", () => {
    it.each([
      ["2026-10-30T20:50:00Z", "2026-10-30T21:05:00Z", "Reference market closed"],
      ["2026-10-30T21:05:00Z", "2026-10-30T20:50:00Z", /from reference/],
      ["2026-10-30T20:50:00Z", null, /from reference/],
    ] as const)("uses the DEX observation clock (%s primary, %s DEX)", (primary, dex, expected) => {
      renderCard({
        coinData: quote({ pegType: "peggedGOLD", price: 3500, priceObservedAt: Date.parse(primary) / 1000 }),
        dexPriceCheck: { agrees: false, dexPrice: 3430, dexDeviationBps: -200, sourcePools: 3, sourceTvl: 8_000_000, observedAtSec: dex == null ? undefined : Date.parse(dex) / 1000 },
      });
      expectText(expected);
      expectText("Disagrees");
    });

    it.each([[false, 1], [true, 1], [false, 2], [true, 2]] as const)("labels observations and TVL (%s, %i)", (compact, sourcePools) => {
      renderCard({ dexPriceCheck: { agrees: true, dexPrice: 1, dexDeviationBps: 0, sourcePools, sourceTvl: 2_500_000 }, compact });
      const summary = screen.getByText(`${sourcePools} DEX price ${sourcePools === 1 ? "source" : "sources"}`, { exact: false }).parentElement!;
      expect(summary.textContent).toContain("TVL");
      expect(summary.textContent).toContain("2.5");
      expectNoText(/\b\d+ pools?\b/);
    });

    const navCheck = { agrees: true, dexPrice: 1.2513, dexDeviationBps: -1, sourcePools: 9, sourceTvl: 40_000_000 };

    it.each([[false, true], [true, true], [false, false], [true, false]])("uses published verdict (%s, %s)", (compact, agrees) => {
      renderCard({ coinData: quote({ price: 1.2514 }), dexPriceCheck: { ...navCheck, agrees }, compact });
      expect(screen.queryByText("Agrees") !== null).toBe(agrees);
      expect(screen.queryByText("Disagrees") !== null).toBe(!agrees);
      expectText(/0\.5% of the primary price|primary price by more than 0\.5%/);
      expectText("$1.2513");
    });

    it.each([
      { label: "no published check", coinData: quote(), check: null },
      { label: "an unobserved price", coinData: quote({ priceSource: "protocol-par", priceObservedAtMode: "nominal_reference" }), check: navCheck },
    ])("shows no agree/disagree verdict with $label", ({ coinData, check }) => {
      renderCard({ coinData, dexPriceCheck: check });
      expectNoText("Agrees");
      expectNoText("Disagrees");
    });
  });
});
