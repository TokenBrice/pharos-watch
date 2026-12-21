// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { YieldLeaderboardControls } from "@/components/yield/yield-leaderboard-controls";
import { makeYieldProvenance, makeYieldRanking } from "@shared/test-utils/yield-ranking-fixtures";
import { buildYieldViewModel, prepareYieldUniverse } from "@/lib/yield-view-model";

const rows = [
  makeYieldRanking({
    id: "usdc-circle",
    symbol: "USDC",
    name: "USD Coin",
    yieldType: "lending-opportunity",
    safetyScore: 82,
    sourceTvlUsd: 5_000_000,
    pharosYieldScore: 72,
    provenance: makeYieldProvenance({ confidenceTier: "curated", sourceSwitch: true }),
  }),
  makeYieldRanking({
    id: "usdt-tether",
    symbol: "USDT",
    name: "Tether USD",
    yieldType: "lending-opportunity",
    warningSignals: ["low-source-tvl"],
    safetyScore: 65,
    sourceTvlUsd: 50_000_000,
    pharosYieldScore: 58,
    provenance: makeYieldProvenance({ confidenceTier: "discovered" }),
  }),
];

function buildModel(params: Parameters<typeof buildYieldViewModel>[1] = {}, watchlistIds?: ReadonlySet<string>) {
  return buildYieldViewModel(prepareYieldUniverse(rows, watchlistIds ?? null), params);
}

function renderControls(overrides: Partial<React.ComponentProps<typeof YieldLeaderboardControls>> = {}) {
  const props: React.ComponentProps<typeof YieldLeaderboardControls> = {
    viewModel: buildModel(),
    hasExplicitFilterParams: false,
    onFilterChange: vi.fn(),
    onClearFilters: vi.fn(),
    onApplyPreset: vi.fn(),
    ...overrides,
  };
  return { ...render(<YieldLeaderboardControls {...props} />), props };
}

describe("YieldLeaderboardControls", () => {
  it("does not render the Watching chip when the watchlist is empty", () => {
    renderControls();
    expect(screen.queryByRole("button", { name: /^Watching\d+$/ })).toBeNull();
  });

  it("shows the watchlist count and toggles the filter when clicked", () => {
    const { props } = renderControls({ viewModel: buildModel({}, new Set(["usdc-circle", "usdt-tether"])) });
    const chip = screen.getByRole("button", { name: /^Watching\d+$/ });
    expect(chip.hasAttribute("disabled")).toBe(false);
    expect(chip.textContent).toContain("2");
    expect([chip.getAttribute("data-active"), chip.getAttribute("aria-pressed")]).toEqual(["false", "false"]);
    fireEvent.click(chip);
    expect(props.onFilterChange).toHaveBeenCalledWith("watchlist", "only");
  });

  it("counts only watched coins that have a published yield row", () => {
    renderControls({ viewModel: buildModel({}, new Set(["usdc-circle", "not-ranked-coin"])) });
    expect(screen.getByRole("button", { name: /^Watching1$/ }).textContent).toContain("1");
  });

  it("does not render the Watching chip when no watched coin has a yield row", () => {
    renderControls({ viewModel: buildModel({}, new Set(["not-ranked-coin"])) });
    expect(screen.queryByRole("button", { name: /^Watching\d+$/ })).toBeNull();
  });

  it("counts and applies the watchlist-attention preset so its chip cannot open an empty view", () => {
    const watchlistIds = new Set(["usdt-tether"]);
    const { props } = renderControls({ viewModel: buildModel({}, watchlistIds) });
    const presetRows = buildModel({ attention: "watchlist", warnings: "all" }, watchlistIds).visibleRows.length;
    expect(presetRows).toBe(1);
    expect(buildModel({ attention: "watchlist" }, watchlistIds).visibleRows.length).toBe(0);

    const chip = screen.getByRole("button", { name: /^Needs attention\d+$/ });
    expect(chip.textContent).toContain(String(presetRows));
    expect([chip.getAttribute("data-active"), chip.getAttribute("aria-pressed")]).toEqual(["false", "false"]);
    expect(screen.queryByRole("button", { name: /^Watching needs attention\d+$/ })).toBeNull();
    fireEvent.click(chip);
    expect(props.onApplyPreset).toHaveBeenCalledWith("watchlist-warnings");
  });

  it("renders the attention preset chip as active and clears it through the same preset", () => {
    const { props } = renderControls({
      viewModel: buildModel({ attention: "watchlist", risk: "any" }, new Set(["usdc-circle"])),
      hasExplicitFilterParams: true,
    });
    const chip = screen.getByRole("button", { name: /^Needs attention\d+$/ });
    expect([chip.getAttribute("data-active"), chip.getAttribute("aria-pressed")]).toEqual(["true", "true"]);
    expect(screen.getByText("Starred rows with warnings or source changes")).toBeTruthy();
    fireEvent.click(chip);
    expect(props.onApplyPreset).toHaveBeenCalledWith("watchlist-warnings");
  });

  it("renders the Watching chip as active and toggles back to all when already filtering", () => {
    const { props } = renderControls({
      viewModel: buildModel({ watchlist: "only" }, new Set(["usdc-circle"])),
      hasExplicitFilterParams: true,
    });
    const chip = screen.getByRole("button", { name: /^Watching\d+$/ });
    expect([chip.getAttribute("data-active"), chip.getAttribute("aria-pressed")]).toEqual(["true", "true"]);
    expect(screen.getByText("Watching only")).toBeTruthy();
    fireEvent.click(chip);
    expect(props.onFilterChange).toHaveBeenCalledWith("watchlist", "all");
  });

  it("hides Reset on the implicit landing band while keeping the active filter pills", () => {
    renderControls();
    expect(screen.getByText("Filters (2 active)")).toBeTruthy();
    expect(screen.getByText("No warnings")).toBeTruthy();
    expect(screen.getByText("50+ safety")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();
  });

  it("renders Reset for an explicit URL filter and clears it", () => {
    const { props } = renderControls({
      viewModel: buildModel({ risk: "any", minSafety: "80" }),
      hasExplicitFilterParams: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(props.onClearFilters).toHaveBeenCalledOnce();
  });

  it("preserves trailing spaces while typing multi-word search queries (V07-B07)", () => {
    const { props, rerender } = renderControls();
    const input = screen.getByLabelText("Search yield opportunities") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Tether " } });
    expect(props.onFilterChange).toHaveBeenCalledWith("q", "Tether ");
    // Parent URL normalization trims `q` to "Tether"; local draft must preserve the typed space.
    rerender(<YieldLeaderboardControls {...props} viewModel={buildModel({ q: "Tether" })} hasExplicitFilterParams />);
    expect(input.value).toBe("Tether ");
  });

  describe("yield-type cohort tab strip", () => {
    const cohortRows = [
      makeYieldRanking({ id: "usdc-aave", symbol: "USDC", name: "USD Coin", yieldType: "lending-opportunity" }),
      makeYieldRanking({ id: "usdt-aave", symbol: "USDT", name: "Tether USD", yieldType: "lending-opportunity" }),
      makeYieldRanking({ id: "dai-aave", symbol: "DAI", name: "Dai Stablecoin", yieldType: "lending-opportunity" }),
      makeYieldRanking({ id: "susde-ethena", symbol: "sUSDe", name: "Staked USDe", yieldType: "rebase" }),
      makeYieldRanking({ id: "susds-sky", symbol: "sUSDS", name: "Sky Savings", yieldType: "rebase" }),
      makeYieldRanking({ id: "scrvusd-curve", symbol: "scrvUSD", name: "Savings crvUSD", yieldType: "fee-sharing" }),
    ];

    it("invokes onFilterChange with the yield type when a tab is clicked", () => {
      const { props } = renderControls({ viewModel: buildYieldViewModel(prepareYieldUniverse(cohortRows, null), {}) });
      const group = screen.getByRole("group", { name: "Filter by yield type" });
      const rebaseTab = Array.from(group.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"))
        .find((button) => button.textContent?.startsWith("Rebase"));
      expect(rebaseTab).toBeTruthy();
      fireEvent.click(rebaseTab!);
      expect(props.onFilterChange).toHaveBeenCalledWith("yieldType", "rebase");
    });
  });

  it("clears the watchlist filter from the active-filter pill", () => {
    const { props } = renderControls({
      viewModel: buildModel({ watchlist: "only" }, new Set(["usdc-circle"])),
      hasExplicitFilterParams: true,
    });
    fireEvent.click(screen.getByRole("button", { name: /Watching only/ }));
    expect(props.onFilterChange).toHaveBeenCalledWith("watchlist", "all");
  });

  it("toggles Include tokenized funds and displays the fund count", () => {
    const withFund = [...rows, makeYieldRanking({ id: "buidl-blackrock", symbol: "BUIDL", name: "BUIDL", safetyScore: 80 })];
    const { props, rerender } = renderControls({ viewModel: buildYieldViewModel(prepareYieldUniverse(withFund, null), {}) });
    const toggle = screen.getByRole("button", { name: /Include tokenized funds/i });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.textContent).toContain("1");
    fireEvent.click(toggle);
    expect(props.onFilterChange).toHaveBeenCalledWith("includeFunds", "true");

    rerender(
      <YieldLeaderboardControls
        {...props}
        viewModel={buildYieldViewModel(prepareYieldUniverse(withFund, null), { includeFunds: "true" })}
        hasExplicitFilterParams
      />,
    );
    const activeToggle = screen.getByRole("button", { name: /Include tokenized funds/i });
    expect(activeToggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(activeToggle);
    expect(props.onFilterChange).toHaveBeenCalledWith("includeFunds", "all");
  });
});
