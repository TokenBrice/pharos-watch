import { describe, expect, it } from "vitest";
import { ApiFetchError } from "@/lib/api";
import { buildStablecoinDetailClientCoin } from "@/lib/stablecoin-detail-client-coin";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { ReserveResult } from "@shared/lib/reserve-templates";
import type {
  ReservePresentationMode,
  ReserveProvenanceView,
  ReserveSyncStateView,
  ReserveDisplayBadgeView,
} from "@shared/types/live-reserves";
import {
  buildReserveFetchNotice,
  buildReserveFootnoteModel,
  buildReserveCompositionNote,
  buildReserveProvenanceNotice,
  buildReserveFeedStatus,
  buildReserveSourceChip,
  compositionSlices,
  liveCompositionDiffers,
  lookThroughCompositionSlices,
  reserveSliceLabel,
  reviewedCompositionSlices,
  splitReserveCompositionRows,
  type ReserveCompositionSlice,
  formatReserveSnapshotLabel,
} from "../reserve-presentation";

// Notices carry only a tone: neutral is informational, watch is an active
// (amber) condition. Nothing in the reserve module is red.
const AMBER = "caution";
const NEUTRAL = "neutral";

function makeReserves(overrides: Partial<ReserveResult> & { mode: ReservePresentationMode }): ReserveResult {
  return {
    reserves: [{ name: "Cash & Bank Deposits", pct: 100, risk: "very-low" }],
    estimated: false,
    ...overrides,
  };
}

function makeProvenance(overrides: Partial<ReserveProvenanceView> = {}): ReserveProvenanceView {
  return {
    evidenceClass: "independent",
    sourceModel: "dynamic-mix",
    scoringEligible: true,
    ...overrides,
  };
}

function networkError(): TypeError {
  return new TypeError("Failed to fetch");
}

describe("buildReserveFetchNotice", () => {
  it("keeps non-age sync faults (even acknowledged ones) out of the reader chip across fallback and stale modes", () => {
    for (const mode of ["live-stale", "curated-fallback", "template-fallback", "unavailable"] as const) {
      const reserves = makeReserves({ mode, sync: {
        enabled: true, status: "error", stale: true, bootstrap: false, lastError: "source rejected",
        acknowledgedFeed: {
          stablecoinId: "yzusd-yuzu", adapterKey: "accountable", failureCategory: "unknown",
          warningCodes: [], errorPrefix: "source", owner: "ops", reason: "Await issuer update",
          reviewedAt: 1791244800, expiresAt: 1791849600,
          sources: [{ url: "https://example.com/report", evidenceDate: "2026-09-18" }],
        },
      } });
      // Operator signal (Telegram, /status); the footnote still names fallback/stale modes.
      expect(buildReserveFeedStatus(reserves, null)).toBeNull();
    }
  });

  it("live → amber refresh-delayed tone", () => {
    const notice = buildReserveFetchNotice(new Error("boom"), makeReserves({ mode: "live" }));
    expect(notice.title).toBe("Live reserve refresh delayed");
    expect(notice.tone).toBe(AMBER);
  });

  it("503 ApiFetchError with no fallback → neutral 'not yet available' (not amber)", () => {
    const notice = buildReserveFetchNotice(new ApiFetchError("/r", 503, null), null);
    expect(notice.title).toBe("Live reserve data not yet available");
    expect(notice.message).toContain("check back shortly");
    expect(notice.tone).toBe(NEUTRAL);
  });

  it("network error with no fallback → connection issue asking the reader to retry", () => {
    const notice = buildReserveFetchNotice(networkError(), null);
    expect(notice.title).toBe("Connection issue");
    expect(notice.message).toContain("check your connection");
    expect(notice.tone).toBe(AMBER);
  });

  it("generic error with no fallback → generic message, never the raw error text", () => {
    const notice = buildReserveFetchNotice(new Error("upstream exploded"), null);
    expect(notice.title).toBe("Live reserve feed unavailable");
    expect(notice.message).toBe("Unable to load reserve composition right now.");
    expect(notice.tone).toBe(AMBER);
  });

  it("mode precedence: live-stale wins even over a 503 error", () => {
    const notice = buildReserveFetchNotice(new ApiFetchError("/r", 503, null), makeReserves({ mode: "live-stale" }));
    expect(notice.title).toBe("Live reserve refresh delayed");
  });
});

describe("buildReserveFootnoteModel", () => {
  it.each([
    [undefined, "the previous successful run"],
    [0, "1970-01-01 00:00 UTC"],
    [1_700_000_000, "2023-11-14 22:13 UTC"],
  ] as const)("preserves the represented checked time for liveAt %s", (liveAt, checked) => {
    const reserves = makeReserves({ mode: "live", liveAt });
    expect(formatReserveSnapshotLabel(reserves)).toBe(`Source date unavailable · Checked ${checked}`);
    expect(buildReserveFootnoteModel(reserves, true, "rwa backed")?.text)
      .toBe(`Source date unavailable · Checked ${checked}`);
  });

  it("live → fresh label, includes source + evidence references", () => {
    const result = buildReserveFootnoteModel(
      makeReserves({ mode: "live", liveAt: 1_700_000_000, displayUrl: "https://src", evidenceUrls: ["https://e1", "https://e2"] }),
      true,
      "rwa backed",
    );
    expect(result?.text).toContain("Checked");
    expect(result?.references).toEqual([
      { label: "Source", url: "https://src" },
      { label: "Evidence", url: "https://e1" },
      { label: "Evidence 2", url: "https://e2" },
    ]);
  });

  it("live-stale keeps a neutral dated label; the page banner owns staleness", () => {
    const result = buildReserveFootnoteModel(
      makeReserves({ mode: "live-stale", liveAt: 1_700_000_000 }),
      true,
      "rwa backed",
    );
    expect(result?.text).toContain(" · Checked");
    expect(result?.text).not.toContain("Stale");
  });

  it("curated-fallback with live enabled → live-sync-unavailable text, no references", () => {
    const result = buildReserveFootnoteModel(
      makeReserves({ mode: "curated-fallback", displayUrl: "https://src" }),
      true,
      "rwa backed",
    );
    expect(result?.text).toBe("Live sync unavailable; showing curated reserve baseline");
    expect(result?.references).toEqual([]);
  });

  it("template-fallback with live disabled + estimated → classification text", () => {
    const result = buildReserveFootnoteModel(
      makeReserves({ mode: "template-fallback", estimated: true }),
      false,
      "rwa backed",
    );
    expect(result?.text).toBe("Estimated composition based on rwa backed classification");
  });
});

describe("buildReserveCompositionNote", () => {
  it("discloses only explicitly scoped live evidence, never retained unmarked or curated fallback evidence", () => {
    const metadata = {
      balanceSheetScope: "shared-sky-maker" as const,
      sharedBookAssetIds: ["dai-makerdao", "usds-sky"],
    };
    expect(buildReserveCompositionNote(makeReserves({ mode: "live-stale", metadata }))).toMatch(/shared Sky\/Maker/);
    expect(buildReserveCompositionNote(makeReserves({ mode: "live-stale", metadata: {} }))).toBeNull();
    expect(buildReserveCompositionNote(makeReserves({ mode: "curated-fallback", metadata }))).toBeNull();
  });

  it("returns null when no positive yield-basis share", () => {
    expect(buildReserveCompositionNote(makeReserves({ mode: "live", metadata: { yieldBasisCollateralPct: 0 } }))).toBeNull();
    expect(buildReserveCompositionNote(makeReserves({ mode: "live" }))).toBeNull();
  });

  it("labels a gross-asset denominator and its excluded financing debt", () => {
    const note = buildReserveCompositionNote(makeReserves({ mode: "live", metadata: {
      details: { compositionScope: "gross-assets", compositionDenominatorUsd: 4_308_294.317841 },
      totalLiabilitiesUsd: 2_462_439.015314,
    } }));
    expect(note).toBe(
      "Composition shares are of gross assets ($4,308,294.32); $2,462,439.02 of protocol financing debt is excluded and shown separately.",
    );
    expect(buildReserveCompositionNote(makeReserves({ mode: "live", metadata: {
      details: { compositionScope: "whole-v3-myt-vaults" },
    } }))).toMatch(/gross assets of the configured Alchemix V3 MYT vaults.*not backing attributed to the token alone/);
  });

  it("combines reference NAV with existing composition notes", () => {
    const note = buildReserveCompositionNote(
      makeReserves({ mode: "live", metadata: { referenceNavUsd: 1.034963, yieldBasisCollateralPct: 33.456 } }),
    );
    expect(note).toBe(
      "Strategy reference NAV is $1.0350. Yield Basis positions account for 33.5% of this live reserve mix.",
    );
    expect(note).not.toMatch(/per share/);
  });

  it("does not assert a per-share price for a producer's book-total reference NAV", () => {
    const note = buildReserveCompositionNote(
      makeReserves({ mode: "live", metadata: { referenceNavUsd: 289_656_147.33 } }),
    );
    expect(note).toBe("Strategy reference NAV is $289,656,147.3300.");
    expect(note).not.toMatch(/per share/);
  });
});

describe("buildReserveProvenanceNotice", () => {
  it("returns null without provenance or live mode", () => {
    expect(buildReserveProvenanceNotice(makeReserves({ mode: "live" }))).toBeNull();
    expect(
      buildReserveProvenanceNotice(makeReserves({ mode: "curated-fallback", provenance: makeProvenance() })),
    ).toBeNull();
  });

  it("curated-validated badge takes precedence", () => {
    const notice = buildReserveProvenanceNotice(
      makeReserves({
        mode: "live",
        provenance: makeProvenance(),
        displayBadge: { kind: "curated-validated", label: "Curated" },
      }),
    );
    expect(notice?.title).toBe("Curated-validated reserve baseline");
    expect(notice?.tone).toBe("neutral");
  });

  it("proof badge outranks an independent provenance class", () => {
    const notice = buildReserveProvenanceNotice(
      makeReserves({
        mode: "live",
        provenance: makeProvenance({ evidenceClass: "independent", scoringEligible: true }),
        displayBadge: { kind: "proof", label: "Proof" },
      }),
    );
    // A dated proof must never be presented as an independent live feed.
    expect(notice?.title).toBe("Reserve evidence");
    expect(notice?.message).toContain("does not advance the underlying evidence date");
  });

  it("independent + scoring-eligible → independent disclosure", () => {
    const notice = buildReserveProvenanceNotice(
      makeReserves({ mode: "live", provenance: makeProvenance({ evidenceClass: "independent", scoringEligible: true }) }),
    );
    expect(notice?.title).toBe("Independent live reserve disclosure");
    expect(notice?.message).toContain("independently measured");
  });

  it("independent + not scoring-eligible + unverified freshness → freshness caveat", () => {
    const notice = buildReserveProvenanceNotice(
      makeReserves({
        mode: "live",
        provenance: makeProvenance({ scoringEligible: false, freshnessMode: "unverified" }),
      }),
    );
    expect(notice?.message).toContain("freshness is not verified strongly enough");
  });

  it("static-validated → live disclosure (not independent)", () => {
    const notice = buildReserveProvenanceNotice(
      makeReserves({ mode: "live", provenance: makeProvenance({ evidenceClass: "static-validated" }) }),
    );
    expect(notice?.title).toBe("Live reserve disclosure");
  });

  it("weak-live-probe → proof-based view", () => {
    const notice = buildReserveProvenanceNotice(
      makeReserves({ mode: "live", provenance: makeProvenance({ evidenceClass: "weak-live-probe" }) }),
    );
    expect(notice?.title).toBe("Proof-based reserve view");
  });
});

describe("buildReserveFeedStatus", () => {
  function makeSync(overrides: Partial<ReserveSyncStateView> = {}): ReserveSyncStateView {
    return {
      enabled: true,
      status: "ok",
      stale: false,
      bootstrap: false,
      ...overrides,
    };
  }

  it("returns null for healthy ok sync without uncertain write", () => {
    expect(buildReserveFeedStatus(makeReserves({ mode: "live", sync: makeSync() }), null)).toBeNull();
    expect(buildReserveFeedStatus(makeReserves({ mode: "live" }), null)).toBeNull();
    expect(buildReserveFeedStatus(null, null)).toBeNull();
  });

  it("keeps non-age sync faults over a served book as operator signal, not a reader chip", () => {
    for (const reserves of [
      makeReserves({ mode: "live", sync: makeSync({ status: "ok", uncertainWrite: true }) }),
      makeReserves({
        mode: "live",
        sync: makeSync({ status: "error", failureCategory: "upstream", lastError: "503 from adapter", uncertainWrite: true }),
      }),
      makeReserves({
        mode: "curated-fallback",
        sync: makeSync({ status: "degraded", warnings: ["Upstream reserve source timestamp exceeds the accepted age"] }),
      }),
      makeReserves({
        mode: "live",
        sync: makeSync({
          status: "degraded",
          warnings: ["liquity-v2-branches unavailable or unclassified constituents: WETH (balance-unavailable)"],
        }),
      }),
    ]) {
      expect(buildReserveFeedStatus(reserves, null)).toBeNull();
    }
  });

  it("a validation error that only reports source age is operator signal, not a reader chip", () => {
    const status = buildReserveFeedStatus(
      makeReserves({
        mode: "live-stale",
        liveAt: Date.parse("2026-10-04T12:00:00Z") / 1000,
        metadata: { sourceTimestamp: Date.parse("2026-09-24T00:00:00Z") / 1000 },
        sync: makeSync({
          status: "error",
          stale: true,
          failureCategory: "validation",
          lastError: "Validation failed: Redemption source timestamp is 1066290s old for dynamic-mix/independent (max 604800s)",
          warnings: ["Redemption source timestamp is 1066290s old for dynamic-mix/independent (max 604800s)"],
        }),
      }),
      null,
    );
    expect(status).toBeNull();
  });

  it("keeps a published source-age freshness verdict out of the reader chip", () => {
    const status = buildReserveFeedStatus(
      makeReserves({
        mode: "live-stale",
        sync: makeSync({
          status: "degraded",
          stale: true,
          warnings: ["Upstream reserve source timestamp is 700000s old for static-validated (max 604800s)"],
          freshness: {
            stale: true, staleReasons: ["source-age"], assessedAt: 1_790_000_000, fetchedAt: 1_789_900_000,
            attemptId: null, fetchAgeSec: 100_000, fetchBudgetSec: 172_800,
            freshnessMode: "verified", sourceFreshnessInvalid: false,
            sourceTimestamp: Date.parse("2026-09-20T00:00:00Z") / 1000, sourceAgeSec: 691_200,
            sourceAgeBudgetSec: 345_600, sourceAgeBudgetCap: "adapter",
          },
        }),
      }),
      null,
    );
    expect(status).toBeNull();
  });

  it("never-attempted live adapter → neutral pending chip, not degraded", () => {
    const pending = makeReserves({
      mode: "curated-fallback",
      sync: makeSync({ status: "skipped", bootstrap: true }),
    });
    const status = buildReserveFeedStatus(pending, null);
    expect(status?.label).toBe("Live sync pending first run");
    expect(status?.tone).toBe("neutral");
    expect(status?.reason).toBe("bootstrap-pending");
    expect(buildReserveFootnoteModel(pending, true, "rwa backed")?.text)
      .toBe("Live sync pending first run; showing curated reserve baseline");
  });

  it.each([
    { lastAttemptedAt: 1_700_000_000 },
    { lastError: "run-budget-exhausted" },
    { failureCategory: "circuit-open" },
    { warnings: ["Adapter returned a partial slice set"] },
  ])("skipped bootstrap with attempt or failure evidence %o leaves the chip to operators", (evidence) => {
    const reserves = makeReserves({
      mode: "curated-fallback",
      sync: makeSync({ status: "skipped", bootstrap: true, ...evidence }),
    });
    expect(buildReserveFeedStatus(reserves, null)).toBeNull();
    expect(buildReserveFootnoteModel(reserves, true, "rwa backed")?.text)
      .toBe("Live sync unavailable; showing curated reserve baseline");
  });

  it("a failed fetch is retryable only when no reserve read is retained", () => {
    expect(buildReserveFeedStatus(
      makeReserves({ mode: "live", sync: makeSync({ status: "degraded", warnings: ["Adapter returned a partial slice set"] }) }),
      new Error("boom"),
    )).toBeNull();
    const status = buildReserveFeedStatus(null, new Error("boom"));
    expect(status?.label).toBe("Live reserve feed unavailable");
    expect(status?.reason).toBe("fetch-failed");
    expect(status?.retryable).toBe(true);
    expect(buildReserveFeedStatus(null, new ApiFetchError("/r", 503, null))?.reason).toBe("api-unavailable");
    expect(buildReserveFeedStatus(null, networkError())?.reason).toBe("network");
  });
});

describe("reserve source chip", () => {
  it("uses the adapter badge label, upgrading a weak live probe to Live proof", () => {
    const badge: ReserveDisplayBadgeView = { kind: "proof", label: "Proof" };
    expect(buildReserveSourceChip(makeReserves({
      mode: "live", displayBadge: badge, provenance: makeProvenance({ evidenceClass: "independent" }),
    }))?.label).toBe("Proof");
    expect(buildReserveSourceChip(makeReserves({
      mode: "live", displayBadge: badge, provenance: makeProvenance({ evidenceClass: "weak-live-probe" }),
    }))?.label).toBe("Live proof");
    expect(buildReserveSourceChip(makeReserves({ mode: "curated-fallback" }))).toBeNull();
  });
});

describe("reserve composition slices", () => {
  it("keeps contract identifiers off the visual, preferring the reviewed obligor", () => {
    expect(reserveSliceLabel("GhoDirectFacilitator GSM Arbitrum", "Aave DAO Arbitrum GHO Reserve and remote GSM"))
      .toBe("Aave DAO Arbitrum GHO Reserve and remote GSM");
    expect(reserveSliceLabel("CoreGhoDirectMinter", null)).toBe("Core Gho Direct Minter");
    expect(reserveSliceLabel("stataUSDT GSM", "Tether and Aave GHO Stability Module")).toBe("stataUSDT GSM");
  });

  it("leaves human names alone, including parenthetical expansions", () => {
    expect(reserveSliceLabel("cbBTC (Coinbase Wrapped BTC)", "Coinbase")).toBe("cbBTC (Coinbase Wrapped BTC)");
    expect(reserveSliceLabel("U.S. Treasury bills", "United States Treasury")).toBe("U.S. Treasury bills");
    expect(reserveSliceLabel("USDe staking vault shares", "Ethena")).toBe("USDe staking vault shares");
  });

  it("treats the live feed as the same composition only when both share and identity match per rank", () => {
    const slice = (label: string, pct: number): ReserveCompositionSlice => ({ key: label + pct, label, pct, risk: "low", detail: null });
    expect(liveCompositionDiffers([slice("T-bills", 60), slice("Cash", 40)], [slice("T-bills", 59.7), slice("Cash", 40.3)])).toBe(false);
    expect(liveCompositionDiffers([slice("T-bills", 60), slice("Cash", 40)], [slice("T-bills", 67.6), slice("Cash", 32.4)])).toBe(true);
    expect(liveCompositionDiffers([slice("ETH", 100)], [slice("T-bills", 60), slice("Cash", 40)])).toBe(true);
    // A parenthetical expansion does not change identity.
    expect(liveCompositionDiffers([slice("cbBTC (Coinbase Wrapped BTC)", 100)], [slice("cbBTC", 100)])).toBe(false);
  });

  it("detects swapped shares on the configured USD0 self-referential branches", () => {
    const coin = TRACKED_META_BY_ID.get("usd0-usual")!;
    const reviewed = reviewedCompositionSlices(buildStablecoinDetailClientCoin(coin).reserveQualitySummary!);
    const { branches } = parseLiveReserveAdapterParams("evm-branch-balances", coin.liveReservesConfig!.params);
    const live = coin.reserves!.map(row => ({ ...row }));
    const [first, second] = branches.filter(row => row.unclassifiedSelfReferential).map(branch => {
      const key = `evm-branch-balances:${branch.token.chain}:${branch.token.address.toLowerCase()}`;
      const row = live.find(row => row.sourceKey === key)!;
      row.name = `Self-referential claim (${branch.name})`;
      return row;
    });
    expect(liveCompositionDiffers(compositionSlices(live), reviewed)).toBe(false);
    [first.pct, second.pct] = [second.pct, first.pct];
    expect(liveCompositionDiffers(compositionSlices(live), reviewed)).toBe(true);
  });

  it("draws a look-through from the parent's positive slices by share, carrying each slice's asset class as its role", () => {
    const slices = lookThroughCompositionSlices({
      parentId: "parent-coin",
      parentSymbol: "PAR",
      parentReviewedAt: null,
      parentCompositionAsOf: null,
      parentSources: [],
      slices: [
        { key: "a:0", name: "Hedged basis book", pct: 18.7, risk: "medium", obligor: null, assetClassLabel: null },
        { key: "b:1", name: "CoreGhoDirectMinter", pct: 81.3, risk: "low", obligor: "Aave GHO facilitator", assetClassLabel: "Protocol position" },
        { key: "c:2", name: "Retired sleeve", pct: 0, risk: "high", obligor: null, assetClassLabel: null },
      ],
    });
    expect(slices.map((slice) => slice.pct)).toEqual([81.3, 18.7]);
    expect(slices[0]!.label).toBe("Aave GHO facilitator");
    expect(slices[0]!.role).toBe("Protocol position");
    // An unclassified slice carries no role rather than an invented one.
    expect(slices[1]!.role).toBeNull();
  });
});


describe("dated reserve disclosures", () => {
  it.each(["live", "live-stale"] as const)("keeps reviewed composition separate from totals and source-age clocks in %s mode", (mode) => {
    const reserves = makeReserves({
      mode,
      liveAt: Date.parse("2026-09-27T12:14:32Z") / 1000,
      metadata: {
        sourceTimestamp: Date.parse("2026-09-26T00:00:00Z") / 1000,
        details: { compositionSource: "reviewed-config", compositionAsOf: "2026-06-30" },
      },
      sync: {
        enabled: true, status: "degraded", stale: true, bootstrap: false,
        warnings: ["Upstream reserve source timestamp is 700000s old for static-validated (max 604800s)"],
      },
    });
    const stale = "";
    const composition = buildReserveFootnoteModel(reserves, true, "rwa backed")?.text;
    expect(composition).toContain(`Composition as of 2026-06-30${stale} · Checked 2026-09-27 12:14 UTC`);
    expect(composition).not.toContain("2026-09-26");
    const totals = formatReserveSnapshotLabel(reserves);
    expect(totals).toContain(`Source as of 2026-09-26${stale} · Checked 2026-09-27 12:14 UTC`);
    expect(totals).not.toContain("2026-06-30");
    expect(buildReserveFeedStatus(reserves, null)).toBeNull();
  });

  it.each(["live", "live-stale"] as const)("withholds an undated XAUT reviewed-config composition clock in %s mode", (mode) => {
    const reserves = makeReserves({
      mode,
      liveAt: Date.parse("2026-09-27T12:14:32Z") / 1000,
      metadata: {
        sourceTimestamp: Date.parse("2026-09-26T00:00:00Z") / 1000,
        details: { compositionSource: "reviewed-config" },
      },
    });
    const stale = "";
    expect(buildReserveFootnoteModel(reserves, true, "commodity backed")?.text)
      .toContain(`Composition date unavailable${stale} · Checked 2026-09-27 12:14 UTC`);
    expect(formatReserveSnapshotLabel(reserves)).toContain("Source as of 2026-09-26");
    // Replaying the reviewed basket, it takes the review's composition date, never the totals clock.
    expect(buildReserveFootnoteModel(reserves, true, "commodity backed", "2026-06-30")?.text)
      .toBe("Composition as of 2026-06-30 · Checked 2026-09-27 12:14 UTC");
  });

  it.each(["live", "live-stale"] as const)("withholds retained legacy Tether composition dates without new metadata in %s mode", (mode) => {
    const reserves = makeReserves({
      mode,
      source: "tether-transparency",
      liveAt: Date.parse("2026-09-27T12:14:32Z") / 1000,
      metadata: { sourceTimestamp: Date.parse("2026-09-26T00:00:00Z") / 1000 },
    });
    const stale = "";
    expect(buildReserveFootnoteModel(reserves, true, "rwa backed")?.text)
      .toContain(`Composition date unavailable${stale} · Checked 2026-09-27 12:14 UTC`);
    expect(buildReserveFootnoteModel(reserves, true, "rwa backed", "2026-06-30")?.text)
      .toContain("Composition date unavailable");
    expect(formatReserveSnapshotLabel(reserves)).toContain("Source as of 2026-09-26");
  });

  it.each(["2026-02-30", "2026-13-01", "2026-6-30", 20260630])(
    "rejects invalid reviewed composition date %s without borrowing the totals clock",
    (compositionAsOf) => {
      const reserves = makeReserves({
        mode: "live",
        metadata: {
          sourceTimestamp: Date.parse("2026-09-26T00:00:00Z") / 1000,
          details: { compositionSource: "reviewed-config", compositionAsOf },
        },
      });
      expect(buildReserveFootnoteModel(reserves, true, "rwa backed")?.text)
        .toContain("Composition date unavailable · Checked");
    },
  );

  it("separates old report evidence from successful collection", () => {
    const reserves = makeReserves({
      mode: "live-stale", liveAt: Date.parse("2026-09-05T12:14:32Z") / 1000,
      metadata: { sourceTimestamp: Date.parse("2026-06-30T15:59:00Z") / 1000,
        details: { assurance: { reportDate: "2026-06-30" } } },
      sync: { enabled: true, status: "degraded", stale: true, bootstrap: false,
        warnings: ["Upstream reserve source timestamp is 5775332s old for dynamic-mix/independent (max 4000000s)"] },
    });
    const footnote = buildReserveFootnoteModel(reserves, true, "rwa backed");
    expect(footnote?.text).toContain("Report as of 2026-06-30 · Checked 2026-09-05 12:14 UTC");
    expect(footnote?.text).not.toContain("Stale");
    expect(buildReserveFeedStatus(reserves, null)).toBeNull();
    expect(buildReserveFeedStatus({ ...reserves, sync: { ...reserves.sync!, status: "error", lastError: "HTTP 503" } }, null))
      .toBeNull();
  });

  it("prefers the report date over the source timestamp", () => {
    const label = buildReserveFootnoteModel(
      makeReserves({
        mode: "live",
        liveAt: Date.parse("2026-09-05T12:14:32Z") / 1000,
        metadata: {
          sourceTimestamp: Date.parse("2026-08-31T00:00:00Z") / 1000,
          details: { assurance: { reportDate: "2026-06-30" } },
        },
      }),
      true,
      "rwa backed",
    )?.text;
    expect(label).toContain("Report as of 2026-06-30");
    expect(label).not.toContain("Source as of");
    expect(label).not.toContain("2026-08-31");
  });

  it("falls back to the source date when no report date is attested", () => {
    const label = buildReserveFootnoteModel(
      makeReserves({
        mode: "live",
        liveAt: Date.parse("2026-09-05T12:14:32Z") / 1000,
        metadata: { sourceTimestamp: Date.parse("2026-06-30T15:59:00Z") / 1000 },
      }),
      true,
      "rwa backed",
    )?.text;
    expect(label).toBe("Source as of 2026-06-30 · Checked 2026-09-05 12:14 UTC");
    expect(label).not.toContain("Report as of");
    expect(label).not.toContain("Source date unavailable");
  });

  it.each([
    ["an uncertain write", { uncertainWrite: true } as const],
    ["a recorded last error", { lastError: "HTTP 503" } as const],
  ])("leaves a stale-age warning mixed with %s to the shared page health banner", (_label, extra) => {
    const status = buildReserveFeedStatus(
      makeReserves({
        mode: "live-stale",
        sync: {
          enabled: true, status: "degraded", stale: true, bootstrap: false,
          warnings: ["Upstream reserve source timestamp is 5775332s old for dynamic-mix/independent (max 4000000s)"],
          ...extra,
        },
      }),
      null,
    );
    expect(status).toBeNull();
  });
});

describe("splitReserveCompositionRows", () => {
  const slice = (key: string, pct: number, risk: "very-low" | "low" | "high" = "very-low") =>
    ({ key, label: key, pct, risk, detail: null, role: null });

  it("lists a short basket whole, one bar segment per slice", () => {
    const slices = [slice("a", 60), slice("b", 40, "low")];
    expect(splitReserveCompositionRows(slices)).toEqual({
      shown: slices,
      rest: [],
      restPct: 0,
      segments: [{ key: "a", pct: 60, risk: "very-low" }, { key: "b", pct: 40, risk: "low" }],
    });
  });

  it("folds slices past the eighth and merges them per risk tier in the bar, never into a mixed-risk Other", () => {
    const slices = [
      slice("a", 30), slice("b", 20), slice("c", 15), slice("d", 10), slice("e", 8), slice("f", 7), slice("g", 4), slice("h", 2),
      slice("i", 1.5, "high"), slice("j", 1.2), slice("k", 0.8, "high"), slice("l", 0.3, "low"),
    ];
    const { shown, rest, restPct, segments } = splitReserveCompositionRows(slices);
    expect(shown.map((s) => s.key)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(rest.map((s) => s.key)).toEqual(["i", "j", "k", "l"]);
    expect(restPct).toBeCloseTo(3.8, 10);
    expect(segments.slice(8)).toEqual([
      { key: "rest:high", pct: 2.3, risk: "high" },
      { key: "rest:very-low", pct: 1.2, risk: "very-low" },
      { key: "rest:low", pct: 0.3, risk: "low" },
    ]);
    // Authored totals are preserved, never normalized to 100.
    expect(segments.reduce((sum, s) => sum + s.pct, 0)).toBeCloseTo(slices.reduce((sum, s) => sum + s.pct, 0), 10);
  });
});
