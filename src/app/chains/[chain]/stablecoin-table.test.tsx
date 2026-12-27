// @vitest-environment jsdom

import { expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { RatioSchema } from "@shared/types/ratio";
import { makeCoin } from "@/hooks/__tests__/chain-profile-fixtures";
import { StablecoinTable } from "./stablecoin-table";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

const push = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

vi.mock("@/components/stablecoin-logo", () => ({
  StablecoinLogo: ({ name }: { name: string }) => <span>{name}</span>,
}));

function renderCoins(coins = [makeCoin()], backingFilter: "crypto-backed" | null = null) {
  render(<StablecoinTable coins={coins} backingFilter={backingFilter} />);
}

describe("Chain detail StablecoinTable", () => {
  it("renders the filtered table with its caption and coin supply values", () => {
    renderCoins([
      makeCoin(),
      makeCoin({
        id: "dai-maker",
        name: "DAI",
        symbol: "DAI",
        supplyUsd: 400_000_000,
        chainShare: RatioSchema.parse(0.4),
        backing: "crypto-backed",
      }),
    ], "crypto-backed");

    expectRole("table");
    for (const text of ["Stablecoins deployed on this chain", "$500.0M", "$400.0M"]) expectText(text);
    expect(screen.getByText("All Stablecoins").textContent).toContain("Crypto");
  });

  it("keeps native table semantics and one identity link per row", () => {
    push.mockClear();
    renderCoins();
    const link = screen.getByRole("link", { name: /USD Coin \(USDC\).*on chain/i });
    const row = link.closest("tr")!;
    expect(link.getAttribute("href")).toBe("/stablecoin/usdc-circle/");
    expect(screen.getByRole("link")).toBe(link);
    expect(screen.getAllByRole("row")).toContain(row);
    expect(screen.getAllByRole("columnheader")).toHaveLength(6);
    expect(screen.getAllByRole("cell")).toHaveLength(6);
    expect(row.getAttribute("tabindex")).toBeNull();
    fireEvent.click(row.cells[0]);
    expect(push).toHaveBeenCalledExactlyOnceWith("/stablecoin/usdc-circle/");
  });

  it("prints a nonzero share below 0.05% as <0.1%, not 0.0%", () => {
    renderCoins([makeCoin({
      id: "trusd-tori",
      name: "trUSD",
      symbol: "trUSD",
      supplyUsd: 71_571_257.67,
      chainShare: RatioSchema.parse(0.0004967482853156454),
    })]);

    for (const text of ["<0.1%", "$71.6M"]) expectText(text);
    expectNoText("0.0%");
  });

  it("prints a positive sub-dollar supply as <$1, not $0", () => {
    renderCoins([makeCoin({ id: "pyusd-paypal", name: "PYUSD", symbol: "PYUSD", supplyUsd: 0.2309, chainShare: RatioSchema.parse(0.0001) })]);

    expectNoText("$0");
    expectText("<$1");
    expectRole("link", { name: /<\$1 on chain/ });
  });

  it("chips only a coin's highest exceptional state", () => {
    const paused = { kind: "paused" as const, notice: { type: "warning" as const, title: "Mint paused", kind: "paused" as const } };
    render(<StablecoinTable coins={[makeCoin(), makeCoin({ id: "dai-maker", name: "DAI", symbol: "DAI" })]} backingFilter={null}
      coinStates={new Map([["usdc-circle", [paused, { kind: "dews" as const, band: "ALERT" as const }]]])} />);
    const chips = document.querySelectorAll("[data-coin-state]");
    expect([...chips].map((chip) => chip.getAttribute("data-coin-state"))).toEqual(["paused"]);
    expect(chips[0].closest("tr")?.textContent).toContain("USD Coin");
  });

  it("filters chain stablecoins via search input and triage presets", () => {
    renderCoins([
      makeCoin({ id: "usdc-circle", name: "USD Coin", symbol: "USDC", chainShare: RatioSchema.parse(0.4), change7dPct: RatioSchema.parse(0.05) }),
      makeCoin({ id: "dai-maker", name: "DAI", symbol: "DAI", chainShare: RatioSchema.parse(0.02), change7dPct: RatioSchema.parse(-0.04) }),
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Top share (5%+)" }));
    expectRole("link", { name: /USD Coin \(USDC\)/ });
    expectNoRole("link", { name: /DAI \(DAI\)/ });

    fireEvent.click(screen.getByRole("button", { name: "Shrinking 7d" }));
    expectRole("link", { name: /DAI \(DAI\)/ });
    expectNoRole("link", { name: /USD Coin \(USDC\)/ });

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Search stablecoins on this chain" }), { target: { value: "usdc" } });
    expectRole("link", { name: /USD Coin \(USDC\)/ });
    expectNoRole("link", { name: /DAI \(DAI\)/ });
  });
});
