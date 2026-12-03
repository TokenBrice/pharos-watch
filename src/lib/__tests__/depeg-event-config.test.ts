import { describe, expect, it } from "vitest";
import {
  buildNoindexDepegEventSlugs,
  DEPEG_ARCHIVE_EPOCH_SECONDS,
  hasDedicatedDepegEventPage,
  isLowConfidenceDepegEvent,
  isSearchEligibleDepegEvent,
  selectIndexableDepegEvents,
  selectStaticDepegEventPages,
} from "@/lib/depeg-event-config";

const EPOCH = DEPEG_ARCHIVE_EPOCH_SECONDS;

describe("depeg event indexing policy", () => {
  it("keeps every post-epoch event — the archive is grow-only", () => {
    const events = Array.from({ length: 40 }, (_, index) => ({
      slug: `event-${String(index).padStart(2, "0")}`,
      startedAt: EPOCH + index,
    }));

    const selected = selectIndexableDepegEvents(events);

    expect(selected).toHaveLength(40);
    expect(selected[0].slug).toBe("event-39");
    expect(selected[selected.length - 1].slug).toBe("event-00");
  });

  it("excludes pre-epoch events unless pinned", () => {
    const selected = selectIndexableDepegEvents([
      { slug: "ancient-2024-01-01", startedAt: EPOCH - 86_400 },
      { slug: "recent-2026-05-01", startedAt: EPOCH + 86_400 },
    ]);

    expect(selected.map((event) => event.slug)).toEqual(["recent-2026-05-01"]);
  });

  it("keeps pinned events indexable when they predate the archive epoch", () => {
    const selected = selectIndexableDepegEvents([
      { slug: "usdc-2023-03-11", startedAt: 1_678_492_800 },
      { slug: "recent-2026-05-01", startedAt: EPOCH + 86_400 },
    ]);

    expect(selected.map((event) => event.slug)).toEqual([
      "recent-2026-05-01",
      "usdc-2023-03-11",
    ]);
  });

  it("uses absolute deviation magnitude for dedicated page eligibility", () => {
    expect(hasDedicatedDepegEventPage({ peakDeviationBps: 500 })).toBe(true);
    expect(hasDedicatedDepegEventPage({ peakDeviationBps: -500 })).toBe(true);
    expect(hasDedicatedDepegEventPage({ peakDeviationBps: -499 })).toBe(false);
  });

  it("keeps reviewed pre-epoch BRZ incidents citable without indexing their unverified peaks", () => {
    const rows = [89169, 89170, 89172, 89173, 89174].map(id => ({
      id, slug: `brz-${id}`, stablecoinId: "brz-transfero", startedAt: EPOCH - 86_400,
      endedAt: EPOCH - 82_800, peakDeviationBps: 500,
    }));
    const pages = selectStaticDepegEventPages(rows);
    expect(pages.map(({ id }) => id)).toEqual([89169, 89170, 89172, 89173]);
    expect([...buildNoindexDepegEventSlugs(pages)].sort()).toEqual(pages.map(({ slug }) => slug));
  });

  it("gates static pages on severity while preserving pinned editorials", () => {
    const selected = selectStaticDepegEventPages([
      { slug: "usdc-2023-03-11", startedAt: 1_678_492_800, peakDeviationBps: 1300 },
      { slug: "big-2026-03-01", startedAt: EPOCH + 100, peakDeviationBps: 600 },
      { slug: "small-2026-03-02", startedAt: EPOCH + 200, peakDeviationBps: 120 },
      { slug: "ancient-2025-06-01", startedAt: EPOCH - 100, peakDeviationBps: 900 },
    ]);

    expect(selected.map((event) => event.slug)).toEqual([
      "big-2026-03-01",
      "usdc-2023-03-11",
    ]);
  });
});

describe("depeg event noindex tier", () => {
  const DAY = EPOCH + 30 * 86_400;
  const event = (slug: string, overrides: Partial<{ stablecoinId: string; startedAt: number; endedAt: number | null; peakDeviationBps: number; pendingReason: string | null }> = {}) => ({
    slug,
    stablecoinId: "coin-a",
    startedAt: DAY,
    endedAt: DAY + 3_600,
    peakDeviationBps: -600,
    pendingReason: null,
    ...overrides,
  });

  it("recognises low-confidence holds inside compound pending reasons", () => {
    expect(isLowConfidenceDepegEvent({ pendingReason: "confirmation-window+low-confidence" })).toBe(true);
    expect(isLowConfidenceDepegEvent({ pendingReason: "low-confidence" })).toBe(true);
    expect(isLowConfidenceDepegEvent({ pendingReason: "extreme-move+native-origin" })).toBe(false);
    expect(isLowConfidenceDepegEvent({ pendingReason: null })).toBe(false);
  });

  it("keeps the largest-peak event of a same-coin, same-day cluster and noindexes the rest", () => {
    const noindex = buildNoindexDepegEventSlugs([
      event("a-1", { startedAt: DAY + 60, peakDeviationBps: -700 }),
      event("a-2", { startedAt: DAY + 3_600, peakDeviationBps: 1_200 }),
      event("a-3", { startedAt: DAY + 7_200, peakDeviationBps: -800 }),
      event("a-next-day", { startedAt: DAY + 86_400, peakDeviationBps: -550 }),
      event("b-1", { stablecoinId: "coin-b", startedAt: DAY + 60, peakDeviationBps: -550 }),
    ]);

    expect([...noindex].sort()).toEqual(["a-1", "a-3"]);
  });

  it("noindexes low-confidence events only while they are still open", () => {
    const noindex = buildNoindexDepegEventSlugs([
      event("solo-open", { stablecoinId: "coin-c", endedAt: null, pendingReason: "low-confidence" }),
      event("solo-closed", { stablecoinId: "coin-d", pendingReason: "low-confidence" }),
      event("big-low", { peakDeviationBps: -2_000, endedAt: null, pendingReason: "confirmation-window+low-confidence" }),
      event("small-trusted", { startedAt: DAY + 60, peakDeviationBps: -600 }),
    ]);

    expect([...noindex].sort()).toEqual(["big-low", "solo-open"]);
  });

  it("leads an all-low-confidence cluster with its largest closed event", () => {
    const noindex = buildNoindexDepegEventSlugs([
      event("low-small", { startedAt: DAY + 60, peakDeviationBps: -600, pendingReason: "low-confidence" }),
      event("low-mid", { startedAt: DAY + 7_200, peakDeviationBps: -900, pendingReason: "low-confidence" }),
      event("low-big-open", { peakDeviationBps: -2_000, endedAt: null, pendingReason: "low-confidence" }),
    ]);

    expect([...noindex].sort()).toEqual(["low-big-open", "low-small"]);
  });

  it("indexes events of at least 200 bps either way, a linked case study, or search demand", () => {
    // MIM's 2026-06-08 downward peak passes on magnitude alone, not its impression listing.
    expect(isSearchEligibleDepegEvent({ slug: "mim-replay", peakDeviationBps: -9_201 })).toBe(true);
    expect(isSearchEligibleDepegEvent({ slug: "small", peakDeviationBps: -199 })).toBe(false);
    expect(isSearchEligibleDepegEvent({ slug: "small", peakDeviationBps: 199 }, new Set(["small"]))).toBe(true);
    expect([...buildNoindexDepegEventSlugs([event("tiny", { peakDeviationBps: 150 }), event("usdp-2026-05-06", { stablecoinId: "coin-b", peakDeviationBps: 150 })])]).toEqual(["tiny"]);
  });

  it("never noindexes a page with recent search impressions", () => {
    const noindex = buildNoindexDepegEventSlugs([
      event("kag-2026-06-14", { pendingReason: "low-confidence" }),
      event("usdp-2026-05-06", { peakDeviationBps: -550 }),
      event("bigger-sibling", { peakDeviationBps: -900 }),
    ]);

    expect([...noindex]).toEqual([]);
  });
});
