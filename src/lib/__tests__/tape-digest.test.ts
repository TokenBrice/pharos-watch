import { describe, it, expect } from "vitest";
import {
  digestPage,
  mergeDigestedPages,
  type DigestedDay,
} from "@/lib/tape-digest";
import type { TapeEvent, TapeEventSeverity } from "@shared/types/tape-event";
import { PSI_CONDITION_BANDS } from "@shared/lib/psi-policy";
import { collapseByCoinClass, collapseForCoinNews } from "@/lib/tape-collapse";
import { makeTapeEvent } from "@shared/test-utils/tape-event";
import { projectTapeEventForReader, projectTapeEventsForReader, formatTapeEventSummary, formatTapeEventTitle } from "../tape-derive";

const MS_PER_HOUR = 3_600_000;
// Pick `nowMs` deep inside a UTC day so the "today"/"yesterday" boundaries
// don't shift when we offset events by a few hours.
const NOW_MS = Date.UTC(2026, 4, 21, 12, 0, 0); // 2026-05-21 12:00:00Z
const TODAY_KEY = "2026-05-21";
const YESTERDAY_KEY = "2026-05-20";
const TWO_DAYS_AGO_KEY = "2026-05-19";

let idSeq = 0;
function makeEvent(
  ts: number,
  type: string,
  overrides: Partial<TapeEvent> = {},
): TapeEvent {
  idSeq += 1;
  return {
    id: `ev-${idSeq}`,
    type,
    severity: "info" as TapeEventSeverity,
    ts,
    endsAt: null,
    coinId: "usdc",
    issuerId: null,
    pegCurrency: null,
    chain: null,
    title: "",
    summary: "",
    payload: {},
    sourceTable: "test",
    sourceRowId: `row-${idSeq}`,
    transition: "snapshot",
    sourceUrl: null,
    methodologyVersion: null,
    ...overrides,
  };
}

/** Sort events ts desc (mirrors the API's ordering). */
function sortDesc(events: TapeEvent[]): TapeEvent[] {
  return [...events].sort((a, b) => b.ts - a.ts);
}

function digestByDayForTest(events: readonly TapeEvent[], nowMs: number): DigestedDay[] {
  return mergeDigestedPages([digestPage(events, nowMs)]);
}

describe("single-page digest", () => {
  it("buckets events by UTC day, newest day first", () => {
    const events = sortDesc([
      makeEvent(NOW_MS - MS_PER_HOUR, "depeg.opened"),
      makeEvent(NOW_MS - 25 * MS_PER_HOUR, "depeg.opened"),
      makeEvent(NOW_MS - 50 * MS_PER_HOUR, "depeg.opened"),
    ]);
    const days = digestByDayForTest(events, NOW_MS);
    expect(days.map((d) => d.dayKey)).toEqual([
      TODAY_KEY,
      YESTERDAY_KEY,
      TWO_DAYS_AGO_KEY,
    ]);
    expect(days[0]!.isToday).toBe(true);
    expect(days[1]!.isYesterday).toBe(true);
    expect(days[2]!.isToday).toBe(false);
    expect(days[2]!.isYesterday).toBe(false);
  });

  it("returns empty array for empty input", () => {
    expect(digestByDayForTest([], NOW_MS)).toEqual([]);
  });

  it("orders classes by max severity, then the class roster, never by volume", () => {
    const churn = (severity: TapeEventSeverity) => Array.from({ length: 5 }, (_, i) =>
      makeEvent(NOW_MS - 10 - i, "dews.escalated", { coinId: `c${i}`, severity }));
    const depeg = makeEvent(NOW_MS - 1, "depeg.opened", { severity: "warning" });
    const mint = makeEvent(NOW_MS - 2, "mint_burn.large_mint", { severity: "notice" });
    const order = (events: TapeEvent[]) => digestByDayForTest(sortDesc(events), NOW_MS)[0]!.classes.map((c) => c.classSlug);
    expect(order([...churn("warning"), depeg, mint])).toEqual(["depeg", "dews", "mint_burn"]);
    // A strictly higher severity still leads.
    expect(order([...churn("severe"), depeg, mint])).toEqual(["dews", "depeg", "mint_burn"]);
  });

  it("sets useDigestWrapper at the digest threshold", () => {
    const events = sortDesc([
      makeEvent(NOW_MS - 1, "depeg.opened", { coinId: "a" }),
      makeEvent(NOW_MS - 2, "depeg.opened", { coinId: "b" }),
      makeEvent(NOW_MS - 3, "depeg.opened", { coinId: "c" }),
    ]);
    const [today] = digestByDayForTest(events, NOW_MS);
    const depegClass = today!.classes.find((c) => c.classSlug === "depeg")!;
    expect(depegClass.rawCount).toBe(3);
    expect(depegClass.useDigestWrapper).toBe(true);
  });
});

describe("freeze class summary", () => {
  function recap(entries: Array<[string, number | null]>) {
    return digestByDayForTest(entries.map(([type, amountUsdAtEvent], index) => makeEvent(
      NOW_MS - index, type, { payload: { amountUsdAtEvent, address: "0xabc" } },
    )), NOW_MS)[0]!.classes[0]!.summary;
  }

  it("keeps frozen, released and destroyed gross amounts separate", () => {
    const summary = recap([["freeze.blocked", 10], ["freeze.unblocked", 20], ["freeze.destroyed", 30]]);
    expect(summary).toContain("$10 frozen");
    expect(summary).toContain("$20 released");
    expect(summary).toContain("$30 destroyed");
    expect(summary).not.toContain("$60");
  });

  it("does not net a same-address freeze then wipe into current exposure", () => {
    const summary = recap([["freeze.blocked", 10], ["freeze.destroyed", 10]]);
    expect(summary).toContain("$10 frozen");
    expect(summary).toContain("$10 destroyed");
  });

  it.each([["freeze.unblocked", "released"], ["freeze.destroyed", "destroyed"]])(
    "labels action-only %s groups without inventing a frozen total", (type, label) => {
      const summary = recap([[type, 20]]);
      expect(summary).toContain(`$20 ${label}`);
      expect(summary).not.toContain("frozen");
    },
  );

  it("marks partial and wholly unavailable valuations without converting missing to zero", () => {
    const summary = recap([["freeze.blocked", 10], ["freeze.blocked", null], ["freeze.unblocked", null]]);
    expect(summary).toContain("$10 frozen (valuation incomplete: 1 unpriced)");
    expect(summary).toContain("USD unavailable released (valuation incomplete: 1 unpriced)");
    expect(summary).not.toContain("$0");
    expect(recap([["freeze.blocked", 0]])).toContain("$0 frozen");
  });
});

describe("PSI class summary", () => {
  it("selects the final canonical band as worst regardless of feed ordering", () => {
    const events = PSI_CONDITION_BANDS.toReversed().map(({ band }, index) => makeEvent(
      NOW_MS - index, "psi.band.shifted_down", { payload: { newBand: band } },
    ));
    expect(digestByDayForTest(events, NOW_MS)[0]!.classes[0]!.summary)
      .toBe(`worst band ${PSI_CONDITION_BANDS.at(-1)!.band}`);
  });

  it("retains unknown-only labels but prefers a known band over an unknown one", () => {
    const unknown = makeEvent(NOW_MS, "psi.band.shifted_down", { payload: { newBand: "UNKNOWN" } });
    const known = makeEvent(NOW_MS - 1, "psi.band.shifted_down", { payload: { newBand: PSI_CONDITION_BANDS[0].band } });
    expect(digestByDayForTest([unknown], NOW_MS)[0]!.classes[0]!.summary).toBe("worst band UNKNOWN");
    expect(digestByDayForTest([unknown, known], NOW_MS)[0]!.classes[0]!.summary)
      .toBe(`worst band ${PSI_CONDITION_BANDS[0].band}`);
  });
});

describe("yield class summary", () => {
  it("reports the worst PYS drop from projector-style positive deltas", () => {
    const events = sortDesc([
      makeEvent(NOW_MS - 1, "yield.warning_emitted", { coinId: "usdt" }),
      makeEvent(NOW_MS - 2, "yield.pys_dropped", {
        coinId: "usdt",
        payload: { delta: 12 },
      }),
      makeEvent(NOW_MS - 3, "yield.pys_dropped", {
        coinId: "usdt",
        payload: { delta: 25 },
      }),
    ]);

    const [today] = digestByDayForTest(events, NOW_MS);
    const yieldClass = today!.classes.find((c) => c.classSlug === "yield")!;

    expect(yieldClass.summary).toBe("1 warning · 2 PYS drops · worst -25 pts · usdt ×3");
  });

  it("keeps rendering legacy signed negative PYS deltas as drops", () => {
    const events = sortDesc([
      makeEvent(NOW_MS - 1, "yield.pys_dropped", {
        coinId: "usdt",
        payload: { delta: -18 },
      }),
    ]);

    const [today] = digestByDayForTest(events, NOW_MS);
    const yieldClass = today!.classes.find((c) => c.classSlug === "yield")!;

    expect(yieldClass.summary).toBe("1 PYS drop · worst -18 pts · usdt");
  });
});

describe("digestPage", () => {
  it("carries raw events on each PageDigestedDay", () => {
    const events = sortDesc([
      makeEvent(NOW_MS - 1, "depeg.opened"),
      makeEvent(NOW_MS - 2, "depeg.opened"),
    ]);
    const [day] = digestPage(events, NOW_MS);
    expect(day!.events).toHaveLength(2);
    expect(day!.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
  });
});

function asPlain(days: DigestedDay[]): DigestedDay[] {
  // mergeDigestedPages output omits `events`; ensure direct shape comparison
  // ignores any incidental extra fields on the page-typed input.
  return days.map((d) => ({
    dayKey: d.dayKey,
    isToday: d.isToday,
    isYesterday: d.isYesterday,
    totalCount: d.totalCount,
    classes: d.classes,
  }));
}

describe("mergeDigestedPages", () => {
  it("merges multiple seams across 3+ pages", () => {
    const page1 = sortDesc([
      makeEvent(NOW_MS - 1, "depeg.opened", { coinId: "usdc" }),
    ]);
    const page2 = sortDesc([
      // seam with page1 (same UTC day = today)
      makeEvent(NOW_MS - 2, "depeg.opened", { coinId: "usdc" }),
      // and starts yesterday too
      makeEvent(NOW_MS - 25 * MS_PER_HOUR, "depeg.opened", { coinId: "dai" }),
    ]);
    const page3 = sortDesc([
      // seam with page2 (same UTC day = yesterday)
      makeEvent(NOW_MS - 26 * MS_PER_HOUR, "depeg.opened", { coinId: "dai" }),
      makeEvent(NOW_MS - 50 * MS_PER_HOUR, "depeg.opened", { coinId: "usdt" }),
    ]);

    const merged = mergeDigestedPages([
      digestPage(page1, NOW_MS),
      digestPage(page2, NOW_MS),
      digestPage(page3, NOW_MS),
    ]);
    const direct = digestByDayForTest([...page1, ...page2, ...page3], NOW_MS);
    expect(asPlain(merged)).toEqual(asPlain(direct));

    expect(merged.map((d) => d.dayKey)).toEqual([
      TODAY_KEY,
      YESTERDAY_KEY,
      TWO_DAYS_AGO_KEY,
    ]);

    const today = merged.find((d) => d.dayKey === TODAY_KEY)!;
    expect(today.totalCount).toBe(2);
    const yesterday = merged.find((d) => d.dayKey === YESTERDAY_KEY)!;
    expect(yesterday.totalCount).toBe(2);

    // Yesterday's DAI events are split across page2/page3 — collapse should
    // count 2 for DAI.
    const yDepeg = yesterday.classes.find((c) => c.classSlug === "depeg")!;
    const daiEntry = yDepeg.collapsed.find((c) => c.event.coinId === "dai")!;
    expect(daiEntry.count).toBe(2);
  });

  it("handles empty pages", () => {
    const page1 = sortDesc([makeEvent(NOW_MS - 1, "depeg.opened")]);

    const merged = mergeDigestedPages([
      digestPage([], NOW_MS),
      digestPage(page1, NOW_MS),
      digestPage([], NOW_MS),
    ]);
    const direct = digestByDayForTest(page1, NOW_MS);

    expect(asPlain(merged)).toEqual(asPlain(direct));
  });

  it("returns empty array when all pages are empty", () => {
    expect(mergeDigestedPages([])).toEqual([]);
    expect(mergeDigestedPages([digestPage([], NOW_MS)])).toEqual([]);
    expect(
      mergeDigestedPages([digestPage([], NOW_MS), digestPage([], NOW_MS)]),
    ).toEqual([]);
  });

  it("preserves per-coin-class collapse across page seams", () => {
    // Three USDC depeg events split across two pages on the same day.
    const page1 = sortDesc([
      makeEvent(NOW_MS - 1, "depeg.opened", { coinId: "usdc" }),
      makeEvent(NOW_MS - 2, "depeg.opened", { coinId: "usdc" }),
    ]);
    const page2 = sortDesc([
      makeEvent(NOW_MS - 3, "depeg.opened", { coinId: "usdc" }),
      makeEvent(NOW_MS - 4, "depeg.opened", { coinId: "dai" }),
    ]);
    const merged = mergeDigestedPages([
      digestPage(page1, NOW_MS),
      digestPage(page2, NOW_MS),
    ]);
    const [today] = merged;
    expect(today!.dayKey).toBe(TODAY_KEY);
    const depeg = today!.classes.find((c) => c.classSlug === "depeg")!;

    expect(depeg.collapsed).toHaveLength(2);
    const usdc = depeg.collapsed.find((c) => c.event.coinId === "usdc")!;
    const dai = depeg.collapsed.find((c) => c.event.coinId === "dai")!;
    expect(usdc.count).toBe(3);
    expect(dai.count).toBe(1);
    expect(depeg.rawCount).toBe(4);
    expect(depeg.useDigestWrapper).toBe(true);
  });

  it("recomputes class-level severity across seams", () => {
    // page1's `depeg` events are all info; page2 adds a critical event for
    // the same UTC day. Merged maxSeverity must be critical.
    const page1 = sortDesc([
      makeEvent(NOW_MS - 1, "depeg.opened", { severity: "info" }),
    ]);
    const page2 = sortDesc([
      makeEvent(NOW_MS - 2, "depeg.opened", { severity: "critical" }),
    ]);
    const merged = mergeDigestedPages([
      digestPage(page1, NOW_MS),
      digestPage(page2, NOW_MS),
    ]);
    const depeg = merged[0]!.classes.find((c) => c.classSlug === "depeg")!;
    expect(depeg.maxSeverity).toBe("critical");
  });
});

describe("Tape collapse", () => {
  let idSeq = 0;

  function makeEvent(overrides: Partial<TapeEvent> = {}): TapeEvent {
    idSeq += 1;
    return {
      id: `evt-${idSeq}`,
      type: "depeg.peak_worsened",
      severity: "warning" as TapeEventSeverity,
      ts: Date.UTC(2026, 0, 15, 12, 0, 0) - idSeq,
      endsAt: null,
      coinId: "usdxl-last",
      issuerId: null,
      pegCurrency: "USD",
      chain: null,
      title: "USDXL depeg peak worsened",
      summary: "USDXL drift worsened.",
      payload: {},
      sourceTable: "depeg_events",
      sourceRowId: `row-${idSeq}`,
      transition: "updated",
      sourceUrl: "/stablecoin/usdxl-last/#peg-history",
      methodologyVersion: null,
      ...overrides,
    };
  }

  describe("collapseByCoinClass", () => {
    it("collapses repeated same-coin same-type events", () => {
      const collapsed = collapseByCoinClass([
        makeEvent({ id: "evt-3", sourceRowId: "3" }),
        makeEvent({ id: "evt-2", sourceRowId: "2" }),
        makeEvent({ id: "evt-1", sourceRowId: "1" }),
      ]);

      expect(collapsed).toHaveLength(1);
      expect(collapsed[0]).toMatchObject({ event: expect.objectContaining({ id: "evt-3" }), count: 3 });
    });

    it("keeps distinct same-coin class transitions visible", () => {
      const collapsed = collapseByCoinClass([
        makeEvent({ id: "evt-resolved", type: "depeg.resolved", severity: "info", transition: "resolved" }),
        makeEvent({ id: "evt-opened", type: "depeg.opened", severity: "critical", transition: "opened" }),
        makeEvent({ id: "evt-peak", type: "depeg.peak_worsened", severity: "warning", transition: "updated" }),
      ]);

      expect(collapsed.map((entry) => entry.event.id)).toEqual(["evt-resolved", "evt-opened", "evt-peak"]);
      expect(collapsed.every((entry) => entry.count === 1)).toBe(true);
    });

    it("keeps same-type severity changes visible", () => {
      const collapsed = collapseByCoinClass([
        makeEvent({ id: "evt-warning", severity: "warning" }),
        makeEvent({ id: "evt-critical", severity: "critical" }),
      ]);

      expect(collapsed.map((entry) => entry.event.id)).toEqual(["evt-warning", "evt-critical"]);
    });

    it("keeps null-coin freeze subtypes and stablecoins distinct on the same chain", () => {
      const blockedUsdt = makeEvent({
        type: "freeze.blocked",
        severity: "notice",
        coinId: null,
        chain: "Ethereum",
        payload: { stablecoin: "USDT" },
        transition: "snapshot",
      });
      const destroyedUsdc = makeEvent({
        type: "freeze.destroyed",
        severity: "critical",
        coinId: null,
        chain: "Ethereum",
        payload: { stablecoin: "USDC" },
        transition: "snapshot",
      });

      const collapsed = collapseByCoinClass([blockedUsdt, destroyedUsdc]);

      expect(collapsed).toHaveLength(2);
      expect(collapsed.map((entry) => entry.key)).toEqual([
        "chain:Ethereum:freeze:stablecoin:USDT|type:freeze.blocked|severity:notice|transition:snapshot",
        "chain:Ethereum:freeze:stablecoin:USDC|type:freeze.destroyed|severity:critical|transition:snapshot",
      ]);
      expect(collapsed.map((entry) => entry.count)).toEqual([1, 1]);
    });

    it("still collapses repeated null-coin events for the same chain, subtype, stablecoin, and transition", () => {
      const first = makeEvent({
        type: "freeze.blocked",
        coinId: null,
        chain: "Ethereum",
        payload: { stablecoin: "USDT" },
        transition: "snapshot",
      });
      const second = makeEvent({
        type: "freeze.blocked",
        coinId: null,
        chain: "Ethereum",
        payload: { stablecoin: "USDT" },
        transition: "snapshot",
      });

      const collapsed = collapseByCoinClass([first, second]);

      expect(collapsed).toHaveLength(1);
      expect(collapsed[0]!.key).toBe(
        "chain:Ethereum:freeze:stablecoin:USDT|type:freeze.blocked|severity:warning|transition:snapshot",
      );
      expect(collapsed[0]!.count).toBe(2);
      expect(collapsed[0]!.event).toBe(first);
    });
  });

  function lowBand(direction: "up" | "down", overrides: Partial<TapeEvent> = {}): TapeEvent {
    return makeEvent({
      type: direction === "up" ? "dews.escalated" : "dews.deescalated",
      severity: direction === "up" ? "warning" : "info",
      coinId: "usde-ethena",
      transition: "updated",
      payload: direction === "up" ? { prevBand: "CALM", newBand: "WATCH" } : { prevBand: "WATCH", newBand: "CALM" },
      ...overrides,
    });
  }

  describe("collapseForCoinNews", () => {
    it("groups five same-coin reversals into one entry with directional counts and range", () => {
      const events = [
        lowBand("up", { id: "r5", ts: 5_000 }),
        lowBand("down", { id: "r4", ts: 4_000 }),
        lowBand("up", { id: "r3", ts: 3_000 }),
        lowBand("down", { id: "r2", ts: 2_000 }),
        lowBand("up", { id: "r1", ts: 1_000 }),
        makeEvent({ id: "other", ts: 500 }),
      ];
      const entries = collapseForCoinNews(events);

      expect(entries.map((entry) => entry.event.id)).toEqual(["r5", "other"]);
      expect(entries[0]!.event).toBe(events[0]);
      expect(entries[0]!.lowBand).toEqual({ calmToWatch: 3, watchToCalm: 2, oldestTs: 1_000, loadedEventCount: 6 });
      expect(entries[1]!.lowBand).toBeUndefined();
    });

    it("keeps separate coins in separate groups", () => {
      const entries = collapseForCoinNews([
        lowBand("up", { id: "a2" }),
        lowBand("up", { id: "b2", coinId: "usdc-circle" }),
        lowBand("down", { id: "a1" }),
        lowBand("down", { id: "b1", coinId: "usdc-circle" }),
      ]);

      expect(entries.map((entry) => [entry.event.id, entry.lowBand?.calmToWatch, entry.lowBand?.watchToCalm])).toEqual([
        ["a2", 1, 1],
        ["b2", 1, 1],
      ]);
    });

    it("renders a singleton as an ordinary entry and accepts empty input", () => {
      expect(collapseForCoinNews([])).toEqual([]);
      const entries = collapseForCoinNews([lowBand("up", { id: "only" }), makeEvent({ id: "other" })]);
      expect(entries.map((entry) => entry.event.id)).toEqual(["only", "other"]);
      expect(entries.every((entry) => entry.lowBand === undefined)).toBe(true);
    });

    it("keeps malformed, mismatched and serious transitions individual and in order", () => {
      const events = [
        lowBand("up", { id: "low-3" }),
        makeEvent({ id: "serious", type: "dews.escalated", payload: { prevBand: "WATCH", newBand: "ALERT" } }),
        lowBand("up", { id: "missing-payload", payload: {} }),
        lowBand("up", { id: "wrong-type", type: "dews.deescalated" }),
        lowBand("down", { id: "no-coin", coinId: null }),
        lowBand("down", { id: "low-2" }),
        makeEvent({ id: "serious-down", type: "dews.deescalated", payload: { prevBand: "ALERT", newBand: "WATCH" } }),
        lowBand("up", { id: "low-1" }),
      ];
      const entries = collapseForCoinNews(events);

      expect(entries.map((entry) => entry.event.id)).toEqual([
        "low-3",
        "serious",
        "missing-payload",
        "wrong-type",
        "no-coin",
        "serious-down",
      ]);
      expect(entries[0]!.lowBand).toMatchObject({ calmToWatch: 2, watchToCalm: 1 });
      expect(entries.slice(1).every((entry) => entry.lowBand === undefined)).toBe(true);
    });

    it("does not mutate input events", () => {
      const events = [lowBand("up"), lowBand("down")];
      const snapshot = structuredClone(events);
      collapseForCoinNews(events);
      expect(events).toEqual(snapshot);
    });

    it("collapses before the caller caps entries so older stories surface", () => {
      const reversals = Array.from({ length: 52 }, (_, i) => lowBand(i % 2 === 0 ? "up" : "down", { id: `r${i}` }));
      const others = Array.from({ length: 4 }, (_, i) => makeEvent({ id: `o${i}`, type: `score.upgraded`, transition: "updated" }));
      const visible = collapseForCoinNews([...reversals, ...others]).slice(0, 5);

      expect(visible.map((entry) => entry.event.id)).toEqual(["r0", "o0", "o1", "o2", "o3"]);
      expect(visible[0]!.lowBand).toMatchObject({ calmToWatch: 26, watchToCalm: 26, loadedEventCount: 56 });
    });
  });
});

function yieldWarning(newSignals: unknown, overrides = {}) {
  const label = Array.isArray(newSignals) ? newSignals.join(", ") : "";
  return makeTapeEvent({
    id: "evt-yield",
    type: "yield.warning_emitted",
    coinId: "usde-ethena",
    title: `USDe yield warning: ${label}`,
    summary: `New yield warning signal${Array.isArray(newSignals) && newSignals.length > 1 ? "s" : ""} (${label}) detected on selected source.`,
    payload: { signals: newSignals, prevSignals: [], newSignals, sourceKey: "ethena" },
    ...overrides,
  });
}

describe("projectTapeEventForReader", () => {
  it.each(["aging", "data-stale", "data-freshness-unknown", "reference-benchmark-degraded", "benchmark-degraded", "benchmark-stale"])(
    "omits an operational-only event (%s)", (signal) => {
      expect(projectTapeEventForReader(yieldWarning([signal]))).toBeNull();
    });

  it("rebuilds a mixed event from its investment signals and preserves identity", () => {
    const raw = yieldWarning(["yield-spike", "aging"]);
    const projected = projectTapeEventForReader(raw)!;
    expect(projected.id).toBe(raw.id);
    expect(projected.ts).toBe(raw.ts);
    expect(projected.payload.newSignals).toEqual(["yield-spike"]);
    expect(projected.payload.signals).toEqual(["yield-spike"]);
    expect(projected.title).toBe("USDe yield warning: yield-spike");
    expect(projected.summary).toBe("New yield warning signal (yield-spike) detected on selected source.");
    expect(formatTapeEventTitle(projected)).toBe("USDe yield warning: Yield spike");
    expect(formatTapeEventSummary(projected)).not.toMatch(/aging|Aging/);
    expect(raw.payload.newSignals).toEqual(["yield-spike", "aging"]);
  });

  it("returns the same object when nothing is operational", () => {
    const raw = yieldWarning(["yield-spike", "safety-unrated"]);
    expect(projectTapeEventForReader(raw)).toBe(raw);
  });

  it.each([undefined, null, [], [1, "aging"], "aging"])("shows neutral detail for malformed signals %j", (bad) => {
    const projected = projectTapeEventForReader(yieldWarning(bad, { title: "USDe yield warning: aging", summary: "New yield warning signal (aging) detected." }))!;
    expect(projected.summary).toBe("Signal details unavailable.");
    expect(`${projected.title} ${projected.summary}`).not.toMatch(/aging/);
  });

  it("passes other event types through and filters lists in order", () => {
    const depeg = makeTapeEvent({ id: "d" });
    const out = projectTapeEventsForReader([depeg, yieldWarning(["aging"]), yieldWarning(["yield-spike"], { id: "y2" })]);
    expect(out.map((e) => e.id)).toEqual(["d", "y2"]);
  });
});
