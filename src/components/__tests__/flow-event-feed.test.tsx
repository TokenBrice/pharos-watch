// @vitest-environment jsdom

import { expectNoLabel, expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FlowEventFeed } from "@/components/mint-burn/flow-event-feed";
import type { MintBurnEvent } from "@shared/types/mint-burn";

const { useMintBurnEventsMock } = vi.hoisted(() => ({
  useMintBurnEventsMock: vi.fn(),
}));

vi.mock("@/hooks/use-mint-burn-flows", () => ({
  useMintBurnEvents: useMintBurnEventsMock,
}));

afterEach(() => {
  useMintBurnEventsMock.mockReset();
});

function makeEvent(index: number): MintBurnEvent {
  return {
    id: `evt-${index}`, stablecoinId: "dai-makerdao", symbol: "DAI", chainId: "ethereum",
    direction: index % 2 === 0 ? "mint" : "burn", flowType: "standard", burnType: null, burnReviewReason: null,
    amount: 1_000 * (index + 1), amountUsd: 1_000 * (index + 1), priceUsed: 1, priceTimestamp: 1_700_000_000,
    priceSource: "test", counterparty: null, txHash: `0x${String(index).padStart(64, "0")}`,
    blockNumber: 21_000_000 + index, timestamp: 1_700_000_000 - index * 3_600, explorerTxUrl: `https://etherscan.io/tx/0x${index}`,
  };
}

function mockEvents(count: number, total = count, isError = false) {
  useMintBurnEventsMock.mockReturnValue({
    data: { events: Array.from({ length: count }, (_, i) => makeEvent(i)), total },
    isLoading: false,
    isError,
  });
}

function tableRowCount(): number {
  return screen.getByTestId("mint-burn-event-feed-table").querySelectorAll("tbody tr").length;
}

describe("FlowEventFeed row fold", () => {
  it("opens truncated to six rows and hides pagination while folded", () => {
    mockEvents(10, 240);

    render(<FlowEventFeed stablecoinId="dai-makerdao" limit={10} scope="counted" />);

    expect(tableRowCount()).toBe(6);
    expectRole("button", { name: "Show all 240 events" });
    expectNoLabel("Go to next page");
  });

  it("reveals the rest of the fetched page and its pagination when opened", () => {
    mockEvents(10, 240);

    render(<FlowEventFeed stablecoinId="dai-makerdao" limit={10} scope="counted" />);
    fireEvent.click(screen.getByRole("button", { name: "Show all 240 events" }));

    expect(tableRowCount()).toBe(10);
    expectRole("button", { name: "Show less" });
    expect(screen.getAllByLabelText("Go to next page").length).toBeGreaterThan(0);
  });

  it("renders neutral type chips with direction-toned signed amounts in one table at every width", () => {
    const roundtrip = { ...makeEvent(2), flowType: "atomic_roundtrip" as const };
    useMintBurnEventsMock.mockReturnValue({ data: { events: [makeEvent(0), makeEvent(1), roundtrip], total: 3 }, isLoading: false, isError: false });

    const { container } = render(<FlowEventFeed stablecoinId="dai-makerdao" limit={10} scope="all" />);

    const rows = screen.getByTestId("mint-burn-event-feed-table").querySelectorAll("tbody tr");
    expect(rows[0].textContent).toContain("Mint");
    expect(rows[0].textContent).toContain("+$1.00K");
    expect(rows[0].querySelector("td:nth-child(4)")?.className).toContain("text-emerald-700");
    expect(rows[1].textContent).toContain("Burn");
    expect(rows[1].textContent).toContain("−$2.00K");
    expect(rows[1].querySelector("td:nth-child(4)")?.className).toContain("text-red-700");
    // Not counted flow: the amount stays neutral.
    expect(rows[2].querySelector("td:nth-child(4)")?.className).toContain("text-foreground");
    // Type chips stay neutral; only the amounts carry direction.
    expect(container.querySelector("tbody td:nth-child(2) [class*='emerald'], tbody td:nth-child(2) [class*='red-']")).toBeNull();
    expect(container.querySelector("ol")).toBeNull();
  });

  it("explains an empty ledger without contradicting longer-window nets", () => {
    mockEvents(0);

    render(<FlowEventFeed stablecoinId="xaut-tether" limit={10} scope="counted" />);

    expectText(/No counted mint or burn events in the recent event ledger/);
    expectText(/30- and 90-day nets come from longer-kept hourly totals/);
    expectNoText(/recorded yet/);
  });

  it("keeps short feeds unfolded", () => {
    mockEvents(4);

    render(<FlowEventFeed stablecoinId="dai-makerdao" limit={10} scope="counted" />);

    expect(tableRowCount()).toBe(4);
    expectNoRole("button", { name: /Show all/ });
  });

  it("retains cached events on refetch error and clamps out-of-range pages when history shrinks", () => {
    useMintBurnEventsMock.mockImplementation((_id: string, opts?: { offset?: number }) =>
      (opts?.offset ?? 0) === 0
        ? { data: { events: Array.from({ length: 10 }, (_, i) => makeEvent(i)), total: 11 }, isLoading: false, isError: true }
        : { data: { events: [makeEvent(10)], total: 11 }, isLoading: false, isError: false });

    const { rerender } = render(<FlowEventFeed stablecoinId="dai-makerdao" limit={10} scope="counted" />);
    expect(tableRowCount()).toBe(6);
    expectNoText(/Mint and burn event data/);
    fireEvent.click(screen.getByRole("button", { name: "Show all 11 events" }));
    fireEvent.click(screen.getAllByLabelText("Go to next page")[0]!);
    expect(tableRowCount()).toBe(1);
    mockEvents(10, 10);
    rerender(<FlowEventFeed stablecoinId="dai-makerdao" limit={10} scope="counted" />);
    expect(useMintBurnEventsMock).toHaveBeenLastCalledWith("dai-makerdao", { scope: "counted", limit: 10, offset: 0 });
  });
});
