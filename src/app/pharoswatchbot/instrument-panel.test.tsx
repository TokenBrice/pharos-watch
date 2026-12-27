// @vitest-environment jsdom

import { expectNoRole, expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { InstrumentPanel, TelegramSocialProofChip } from "./instrument-panel";
import { useTelegramPulse } from "@/hooks/api-hooks";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import { FRESHNESS_RATIOS } from "@shared/lib/status-thresholds";
import { TELEGRAM_METRIC_SEMANTICS } from "@shared/lib/telegram-metrics";
import type { TelegramPulse } from "@shared/types/status";
import { TelegramPulseSchema } from "@shared/types/status/telegram";

vi.mock("@/hooks/api-hooks", () => ({
  useTelegramPulse: vi.fn(),
}));

// The lifecycle data contract is UTC; run this suite west of UTC so a
// viewer-local tick would visibly name the previous day.
const originalTimezone = vi.hoisted(() => {
  const original = process.env.TZ;
  process.env.TZ = "America/New_York";
  return original;
});

const chartMock = vi.hoisted(() => ({ ready: false }));

vi.mock("@/hooks/use-chart-container-ready", () => ({
  useChartContainerReady: () => ({
    ref: vi.fn(),
    ready: chartMock.ready,
    width: 720,
    height: 260,
  }),
}));

// Real useCountUp, settled instantly: it keeps its preceding display when the target becomes null.
vi.mock("@/hooks/use-prefers-reduced-motion", () => ({
  usePrefersReducedMotion: () => true,
}));

const mockUseTelegramPulse = vi.mocked(useTelegramPulse);

const pulse: TelegramPulse = {
  activeWatchers: 1842,
  coinSubscriptions: 5621,
  explicitCoinSubscriptions: 5000,
  presetImpliedCoinSubscriptions: 621,
  activePresetFollowers: 81,
  newWatchersToday: 12,
  churnedWatchersToday: 3,
  reactivatedWatchersToday: 5,
  historySource: "snapshot",
  topCoins: ["USDT", "USDC", "USDe", "DAI", "USD1"],
  watcherHistory: [
    {
      date: "2026-04-01",
      timestamp: 1_775_001_600_000,
      snapshotAt: 1_775_002_000,
      newWatchers: 12,
      activeWatchers: 1700,
    },
    {
      date: "2026-04-02",
      timestamp: 1_775_088_000_000,
      snapshotAt: 1_775_088_400,
      newWatchers: 142,
      activeWatchers: 1842,
    },
  ],
  pendingDeliveries: 7,
  currentSnapshotAt: 1_771_856_400,
  lifecycleHistoryUpdatedAt: 1_775_002_000,
  lifecycleHistoryEverySeconds: 900,
  quality: { status: "complete", unavailableFields: [] },
  privacy: {
    exactActiveWatchers: true,
    lowCardinalityThreshold: 5,
    suppressedFields: ["pendingDeliveries"],
  },
  updatedAt: 1_771_856_400,
  updatedEverySeconds: 300,
};

function mockPulse(data: TelegramPulse | undefined, overrides: { isLoading?: boolean; isError?: boolean } = {}) {
  mockUseTelegramPulse.mockReturnValue({
    data,
    isLoading: overrides.isLoading ?? false,
    isError: overrides.isError ?? false,
    error: overrides.isError ? new Error("Offline") : null,
    dataUpdatedAt: data ? Date.now() : 0,
  } as ReturnType<typeof useTelegramPulse>);
}

const PULSE_INTERVAL_MS = FRONTEND_API_QUERY_DESCRIPTORS.telegramPulse.producerIntervalMs;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(pulse.currentSnapshotAt * 1000 + 60_000);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  chartMock.ready = false;
});

afterAll(() => {
  process.env.TZ = originalTimezone;
});

function beam(): string | null {
  return screen.getByText(TELEGRAM_METRIC_SEMANTICS.activeWatchers.label).closest("[aria-label='Live Telegram adoption metrics']")
    ?.querySelector("span[aria-hidden='true']")?.textContent ?? null;
}

describe("InstrumentPanel", () => {
  it("shows the live adoption board in full — nothing folded away", () => {
    mockPulse(pulse);
    render(<InstrumentPanel />);

    expectRole("heading", { name: "Live adoption" });
    expectText("Complete telemetry");
    // Dominant watcher figure with its live count (also shown as the latest
    // daily snapshot in the lifecycle header).
    expectText(TELEGRAM_METRIC_SEMANTICS.activeWatchers.label);
    expect(screen.getAllByText("1,842").length).toBeGreaterThan(0);
    // Follows with the explicit/preset split.
    expectText(TELEGRAM_METRIC_SEMANTICS.coinFollows.label);
    expectText(/5,000 explicit · 621 preset-implied/);
    expectText(/81 chats using presets/);
    // Lifecycle today.
    expectText("New today");
    expectText("Reactivated today");
    expectText("Churned today");
    // Most-followed coins and the lifecycle chart stay on the surface — the old
    // board folded them behind a details element.
    expectText("Most followed");
    expectText("USDe");
    expectRole("figure", { name: /lifecycle chart with 2 daily points/i });
    expectNoText("Adoption history");
    expectNoText(/watcher load scenarios|modeled workloads|fixed capacity limit/i);
    expect(screen.getByRole("link", { name: "status page" }).getAttribute("href")).toMatch(/^\/status\/?$/);
  });

  it("labels legacy pulse quality unknown instead of complete", () => {
    mockPulse(TelegramPulseSchema.parse({ ...pulse, quality: undefined }));
    render(<InstrumentPanel />);

    const badge = screen.getByText("Unknown telemetry");
    expect(badge.className).toContain("bg-amber-500/10");
    expect(badge.className).not.toContain("bg-emerald-500/10");
    expectNoText("Complete telemetry");
  });

  it("keeps operational Mini App and delivery counts off the public board", () => {
    mockPulse(pulse);
    render(<InstrumentPanel />);

    expectNoText("Mini App today");
    expectNoText("Sessions today");
    expectNoText("Mutations today");
    expectNoText("Denied today");
    expectNoText("Queued deliveries");
    expectNoText("7");
  });

  it("reserves the empty ranking claim for successfully empty telemetry", () => {
    mockPulse({ ...pulse, topCoins: [] });
    render(<InstrumentPanel />);
    expectText("No ranked follows yet.");
    expectNoText("Follow rankings are temporarily unavailable.");
  });

  it.each([{ topCoins: [] }, { topCoins: ["USDT"] }])("prioritizes unavailable rankings over returned rows $topCoins", ({ topCoins }) => {
    mockPulse({ ...pulse, topCoins, quality: { status: "partial", unavailableFields: ["topCoins"] } });
    render(<InstrumentPanel />);
    expectText("Follow rankings are temporarily unavailable.");
    expectNoText("No ranked follows yet.");
    expectNoText("USDT");
  });

  it.each([{ watcherHistory: [] }, { watcherHistory: pulse.watcherHistory }])("prioritizes unavailable history over returned rows", ({ watcherHistory }) => {
    mockPulse({ ...pulse, watcherHistory, quality: { status: "partial", unavailableFields: ["watcherHistory"] } });
    render(<InstrumentPanel />);
    expectText("Watcher history is temporarily unavailable.");
    expectNoText(/Historical watcher points will appear/i);
    expectNoRole("figure", { name: /lifecycle chart/i });
    expectNoText(/latest daily snapshot/i);
  });

  it("keeps the lifecycle placeholder only when no history points are available", () => {
    mockPulse({ ...pulse, watcherHistory: [], lifecycleHistoryUpdatedAt: null });
    render(<InstrumentPanel />);

    expectText(/Historical watcher points will appear/i);
    expectNoRole("figure", { name: /lifecycle chart/i });
  });

  it("renders generic partial telemetry state without exposing operator errors", () => {
    mockPulse({
      ...pulse,
      explicitCoinSubscriptions: undefined,
      presetImpliedCoinSubscriptions: undefined,
      quality: { status: "partial", unavailableFields: ["topCoins"], errors: { topCoins: "D1 unavailable" } },
    });
    render(<InstrumentPanel />);

    expectText("Partial telemetry");
    expectText(/Some public Telegram telemetry is temporarily unavailable/i);
    expectText(TELEGRAM_METRIC_SEMANTICS.coinFollows.label);
    expectText("5,621");
    expectNoText(/explicit.*preset-implied/i);
    expectNoText(/D1 unavailable/i);
  });

  it("retains a complete snapshot through a failed refetch and recovers", () => {
    mockPulse(pulse);
    const { rerender } = render(<InstrumentPanel />);
    expectText("1,842 active watchers");

    mockPulse(pulse, { isError: true });
    rerender(<InstrumentPanel />);
    expectNoRole("status", { name: "Telegram adoption metrics unavailable" });
    expectText("1,842 active watchers");
    expectText("5,621");
    expectText("Complete telemetry");
    expectRole("figure", { name: /lifecycle chart with 2 daily points/i });
    // The original snapshot date stays; a mild failed refresh is operator signal (ADR-42).
    const snapshotLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
      .format(new Date(pulse.currentSnapshotAt * 1000));
    expectText(snapshotLabel);
    expectNoText("Showing an older snapshot");

    mockPulse({ ...pulse, activeWatchers: 2_000, watcherHistory: [] });
    rerender(<InstrumentPanel />);
    expectText("2,000 active watchers");
  });

  it("never resurrects prior scalars after a partial snapshot, through failed refetch and recovery", () => {
    const base = { ...pulse, watcherHistory: [] };
    mockPulse(base);
    const { rerender } = render(<InstrumentPanel />);
    expect(beam()).toBe("1,842");
    expectText("5,621");

    const partial = {
      ...base,
      coinSubscriptions: null,
      quality: { status: "partial" as const, unavailableFields: ["activeWatchers", "coinSubscriptions"] },
    };
    mockPulse(partial);
    rerender(<InstrumentPanel />);
    expect(beam()).toBe("—");
    expectNoText(/active watchers$/);
    expectNoText("5,621");
    expectNoText("1,842");

    mockPulse(partial, { isError: true });
    rerender(<InstrumentPanel />);
    expect(beam()).toBe("—");
    expectNoText(/active watchers$/);
    expectNoText("5,621");
    expectText("Partial telemetry");

    mockPulse({ ...base, activeWatchers: 0, coinSubscriptions: 0 });
    rerender(<InstrumentPanel />);
    expect(beam()).toBe("0");
    expectText("0 active watchers");
  });

  it.each([
    { budgets: 2, notice: false },
    { budgets: FRESHNESS_RATIOS.DEGRADED + 1, notice: true },
  ])("warns on a retained snapshot only past its stale band ($budgets intervals)", ({ budgets, notice }) => {
    vi.setSystemTime(pulse.currentSnapshotAt * 1000 + budgets * PULSE_INTERVAL_MS);
    mockPulse(pulse, { isError: true });
    render(<InstrumentPanel />);
    expectText("1,842 active watchers");
    expect(screen.queryByText("Showing an older snapshot") !== null).toBe(notice);
  });

  it("labels daily lifecycle ticks with the same UTC day as the tooltip and payload", () => {
    chartMock.ready = true;
    const history = [
      { date: "2026-10-24", offsetDays: 0 },
      { date: "2026-10-31", offsetDays: 7 },
    ].map(({ date, offsetDays }) => ({
      date,
      timestamp: Date.parse("2026-10-24T00:00:00Z") + offsetDays * 86_400_000,
      snapshotAt: Date.parse("2026-10-24T00:05:00Z") / 1000 + offsetDays * 86_400,
      newWatchers: 10,
      activeWatchers: 1800 + offsetDays,
    }));
    mockPulse({ ...pulse, watcherHistory: history });
    const { container } = render(<InstrumentPanel />);

    const ticks = [...container.querySelectorAll("text")].map((node) => node.textContent);
    expect(ticks).toContain("Oct 31");
    expect(ticks).not.toContain("Oct 30");
  });

  it("renders a loading state and an honest unavailable state", () => {
    mockPulse(undefined, { isLoading: true });
    const { unmount } = render(<InstrumentPanel />);
    const loading = screen.getByRole("status", { name: "Loading Telegram adoption metrics" });
    expect(loading.getAttribute("aria-live")).toBe("polite");
    expect(loading.getAttribute("aria-busy")).toBe("true");
    unmount();

    mockPulse(undefined, { isError: true });
    render(<InstrumentPanel />);
    const unavailable = screen.getByRole("status", { name: "Telegram adoption metrics unavailable" });
    expect(unavailable.getAttribute("aria-live")).toBe("polite");
    expect(unavailable.getAttribute("aria-busy")).toBe("false");
    expectText(/temporarily unavailable/i);
  });

  it("suppresses zero daily lifecycle deltas and renders the inline social-proof chip", () => {
    mockPulse({
      ...pulse,
      newWatchersToday: 0,
      reactivatedWatchersToday: 0,
      churnedWatchersToday: 4,
    });
    const { unmount } = render(<InstrumentPanel />);
    expectNoText("New today");
    expectNoText("Reactivated today");
    expectText("Churned today");
    unmount();

    render(<TelegramSocialProofChip />);
    const chip = screen.getByRole("link", { name: /1,842 active watchers/ });
    expect(chip.getAttribute("href")).toBe("#panel");
    expect(chip.textContent).toContain("5,621 follows");
  });
});
