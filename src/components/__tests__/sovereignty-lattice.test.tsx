// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SovereigntyLattice } from "@/components/freezewatch/sovereignty-lattice";
import { expectNoRole, expectNoText, expectRole, expectText, cleanupFrontendTest, installMatchMediaMock } from "@/test-utils/frontend";
import type { BlacklistSummaryResponse } from "@shared/types/blacklist";

const emptyCoverage: NonNullable<BlacklistSummaryResponse["coverage"]> = {
  supported: [], unsupportedDeferred: [],
  counts: { supportedConfigs: 0, unsupportedDeferredConfigs: 0, bySymbol: {}, byChain: {}, byProviderSource: {} },
};
const stats = { perCoinTotalEvents: {}, perCoinFrozenTotal: {} } as BlacklistSummaryResponse["stats"];

beforeEach(() => installMatchMediaMock());
afterEach(cleanupFrontendTest);

describe("SovereigntyLattice", () => {
  it.each([undefined, new Error("summary unavailable")])("does not claim no coverage from absent summary data (%s)", (error) => {
    const onRetry = vi.fn();
    render(<SovereigntyLattice coverage={undefined} stats={undefined} chains={[]} isLoading={false}
      error={error} onRetry={onRetry} onCellSelect={vi.fn()} />);
    expectRole("alert");
    expectNoText(/No live coverage configurations/);
    fireEvent.click(screen.getByRole("button", { name: "Retry watched contract coverage" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("keeps a pending summary out of both unavailable and empty-success states", () => {
    render(<SovereigntyLattice coverage={undefined} stats={undefined} chains={[]} isLoading
      onCellSelect={vi.fn()} />);
    expectNoRole("alert");
    expectNoText(/No live coverage configurations/);
  });

  it("shows the no-coverage statement for an observed successful empty configuration set", () => {
    render(<SovereigntyLattice coverage={emptyCoverage} stats={stats} chains={[]} isLoading={false}
      onCellSelect={vi.fn()} />);
    expectText(/No live coverage configurations/);
    expectNoRole("alert");
  });

  it("keeps a saved empty configuration set distinct from cold failure", () => {
    render(<SovereigntyLattice coverage={emptyCoverage} stats={stats} chains={[]} isLoading={false}
      error={new Error("refresh failed")} onCellSelect={vi.fn()} />);
    expectNoText(/refresh failed/);
    expectText(/No live coverage configurations/);
    expectNoRole("alert");
  });
});
