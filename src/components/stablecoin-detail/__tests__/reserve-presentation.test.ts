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

const SEC = (iso: string) => Date.parse(iso) / 1000;
const networkError = () => new TypeError("Failed to fetch");

const makeReserves = (overrides: Partial<ReserveResult> = {}): ReserveResult => ({
  reserves: [{ name: "Cash & Bank Deposits", pct: 100, risk: "very-low" }],
  estimated: false, mode: "live",
  ...overrides,
});
const PROOF: ReserveDisplayBadgeView = { kind: "proof", label: "Proof" };
const makeProvenance = (overrides: Partial<ReserveProvenanceView> = {}): ReserveProvenanceView => ({
  evidenceClass: "independent", sourceModel: "dynamic-mix", scoringEligible: true, ...overrides,
});
const makeSync = (overrides: Partial<ReserveSyncStateView> = {}): ReserveSyncStateView => ({
  enabled: true, status: "ok", stale: false, bootstrap: false, ...overrides,
});

const STATIC_WARNING = "Upstream reserve source timestamp is 700000s old for static-validated (max 604800s)";
const DYNAMIC_WARNING = "Upstream reserve source timestamp is 5775332s old for dynamic-mix/independent (max 4000000s)";
const staleAgeSync = (warning: string, extra: Partial<ReserveSyncStateView> = {}) =>
  makeSync({ status: "degraded", stale: true, warnings: [warning], ...extra });
const footnoteText = (reserves: ReserveResult, backing = "rwa backed", asOf?: string) =>
  buildReserveFootnoteModel(reserves, true, backing, asOf)?.text;

const expectNoChip = (reserves: ReserveResult | null) => expect(buildReserveFeedStatus(reserves, null)).toBeNull();

describe("buildReserveFetchNotice", () => {
  it("keeps non-age sync faults (even acknowledged ones) out of the reader chip across fallback and stale modes", () => {
    for (const mode of ["live-stale", "curated-fallback", "template-fallback", "unavailable"] as const) {
      const reserves = makeReserves({ mode, sync: makeSync({
        status: "error", stale: true, lastError: "source rejected",
        acknowledgedFeed: {
          stablecoinId: "yzusd-yuzu", adapterKey: "accountable", failureCategory: "unknown", warningCodes: [], errorPrefix: "source",
          owner: "ops", reason: "Await issuer update", reviewedAt: 1791244800, expiresAt: 1791849600,
          sources: [{ url: "https://example.com/report", evidenceDate: "2026-09-18" }],
        },
      }) });
      expectNoChip(reserves);
    }
  });

  const unavailable = new ApiFetchError("/r", 503, null);
  const delayed = "Live reserve refresh delayed";
  it.each([
    ["live refresh", new Error("boom"), makeReserves(), { title: delayed, tone: "caution" }],
    ["503 without fallback", unavailable, null, {
      title: "Live reserve data not yet available", tone: "neutral", message: expect.stringContaining("check back shortly"),
    }],
    ["network error without fallback", networkError(), null, {
      title: "Connection issue", tone: "caution", message: expect.stringContaining("check your connection"),
    }],
    ["generic error without fallback", new Error("upstream exploded"), null, {
      title: "Live reserve feed unavailable", tone: "caution", message: "Unable to load reserve composition right now.",
    }],
    ["live-stale wins over 503", unavailable, makeReserves({ mode: "live-stale" }), { title: delayed }],
  ] as const)("%s", (_name, error, reserves, expected) => {
    expect(buildReserveFetchNotice(error, reserves)).toMatchObject(expected);
  });
});

describe("buildReserveFootnoteModel", () => {
  it.each([
    [undefined, "the previous successful run"],
    [0, "1970-01-01 00:00 UTC"],
    [1_700_000_000, "2023-11-14 22:13 UTC"],
  ] as const)("preserves the represented checked time for liveAt %s", (liveAt, checked) => {
    const reserves = makeReserves({ liveAt });
    const expected = `Source date unavailable · Checked ${checked}`;
    expect(formatReserveSnapshotLabel(reserves)).toBe(expected);
    expect(footnoteText(reserves)).toBe(expected);
  });

  it.each([
    ["live → fresh label with references", makeReserves({ liveAt: 1_700_000_000, displayUrl: "https://src", evidenceUrls: ["https://e1", "https://e2"] }), true, { contains: "Checked", refs: [{ label: "Source", url: "https://src" }, { label: "Evidence", url: "https://e1" }, { label: "Evidence 2", url: "https://e2" }] }],
    ["live-stale keeps neutral dated label", makeReserves({ mode: "live-stale", liveAt: 1_700_000_000 }), true, { contains: " · Checked", excludes: "Stale" }],
    ["curated-fallback with live enabled → live-sync-unavailable", makeReserves({ mode: "curated-fallback", displayUrl: "https://src" }), true, { exact: "Live sync unavailable; showing curated reserve baseline", refs: [] }],
    ["template-fallback with live disabled + estimated → classification", makeReserves({ mode: "template-fallback", estimated: true }), false, { exact: "Estimated composition based on rwa backed classification" }],
  ] as const)("%s", (_name, reserves, liveEnabled, expected) => {
    const result = buildReserveFootnoteModel(reserves, liveEnabled, "rwa backed");
    if ("exact" in expected) expect(result?.text).toBe(expected.exact);
    if ("contains" in expected) expect(result?.text).toContain(expected.contains);
    if ("excludes" in expected) expect(result?.text).not.toContain(expected.excludes);
    if ("refs" in expected) expect(result?.references).toEqual(expected.refs);
  });
});

describe("buildReserveCompositionNote", () => {
  const compositionNote = (metadata?: ReserveResult["metadata"], mode: ReservePresentationMode = "live") =>
    buildReserveCompositionNote(makeReserves({ mode, metadata }));

  it("discloses only explicitly scoped live evidence, never retained unmarked or curated fallback evidence", () => {
    const metadata = { balanceSheetScope: "shared-sky-maker" as const, sharedBookAssetIds: ["dai-makerdao", "usds-sky"] };
    expect(compositionNote(metadata, "live-stale")).toMatch(/shared Sky\/Maker/);
    expect(compositionNote({}, "live-stale")).toBeNull();
    expect(compositionNote(metadata, "curated-fallback")).toBeNull();
  });

  it("returns null when no positive yield-basis share", () => {
    expect(compositionNote({ yieldBasisCollateralPct: 0 })).toBeNull();
    expect(compositionNote()).toBeNull();
  });

  it("labels a gross-asset denominator and its excluded financing debt", () => {
    const note = compositionNote({
      details: { compositionScope: "gross-assets", compositionDenominatorUsd: 4_308_294.317841 },
      totalLiabilitiesUsd: 2_462_439.015314,
    });
    expect(note).toBe("Composition shares are of gross assets ($4,308,294.32); $2,462,439.02 of protocol financing debt is excluded and shown separately.");
    expect(compositionNote({ details: { compositionScope: "whole-v3-myt-vaults" } }))
      .toMatch(/gross assets of the configured Alchemix V3 MYT vaults.*not backing attributed to the token alone/);
  });

  it("combines reference NAV with existing composition notes", () => {
    const note = compositionNote({ referenceNavUsd: 1.034963, yieldBasisCollateralPct: 33.456 });
    expect(note).toBe("Strategy reference NAV is $1.0350. Yield Basis positions account for 33.5% of this live reserve mix.");
    expect(note).not.toMatch(/per share/);
  });

  it("does not assert a per-share price for a producer's book-total reference NAV", () => {
    const note = compositionNote({ referenceNavUsd: 289_656_147.33 });
    expect(note).toBe("Strategy reference NAV is $289,656,147.3300.");
    expect(note).not.toMatch(/per share/);
  });
});

describe("buildReserveProvenanceNotice", () => {
  it("returns null without provenance or live mode", () => {
    expect(buildReserveProvenanceNotice(makeReserves())).toBeNull();
    expect(buildReserveProvenanceNotice(makeReserves({ mode: "curated-fallback", provenance: makeProvenance() }))).toBeNull();
  });

  it.each([
    ["curated-validated badge takes precedence", { provenance: makeProvenance(), displayBadge: { kind: "curated-validated" as const, label: "Curated" } }, { title: "Curated-validated reserve baseline", tone: "neutral" }],
    ["proof badge outranks independent provenance", { provenance: makeProvenance(), displayBadge: PROOF }, { title: "Reserve evidence", message: expect.stringContaining("does not advance the underlying evidence date") }],
    ["independent + scoring-eligible → independent disclosure", { provenance: makeProvenance() }, { title: "Independent live reserve disclosure", message: expect.stringContaining("independently measured") }],
    ["independent + not scoring-eligible + unverified freshness → caveat", { provenance: makeProvenance({ scoringEligible: false, freshnessMode: "unverified" }) }, { message: expect.stringContaining("freshness is not verified strongly enough") }],
    ["static-validated → live disclosure", { provenance: makeProvenance({ evidenceClass: "static-validated" }) }, { title: "Live reserve disclosure" }],
    ["weak-live-probe → proof-based view", { provenance: makeProvenance({ evidenceClass: "weak-live-probe" }) }, { title: "Proof-based reserve view" }],
  ] as const)("%s", (_name, overrides, expected) => {
    expect(buildReserveProvenanceNotice(makeReserves(overrides))).toMatchObject(expected);
  });
});

describe("buildReserveFeedStatus", () => {
  const skippedBootstrap = (evidence: Partial<ReserveSyncStateView> = {}) =>
    makeReserves({ mode: "curated-fallback", sync: makeSync({ status: "skipped", bootstrap: true, ...evidence }) });

  it("returns null for healthy ok sync without uncertain write", () => {
    expectNoChip(makeReserves({ sync: makeSync() }));
    expectNoChip(makeReserves());
    expectNoChip(null);
  });

  it("keeps non-age sync faults over a served book as operator signal, not a reader chip", () => {
    for (const reserves of [
      makeReserves({ sync: makeSync({ status: "ok", uncertainWrite: true }) }),
      makeReserves({ sync: makeSync({ status: "error", failureCategory: "upstream", lastError: "503 from adapter", uncertainWrite: true }) }),
      makeReserves({ mode: "curated-fallback", sync: makeSync({ status: "degraded", warnings: ["Upstream reserve source timestamp exceeds the accepted age"] }) }),
      makeReserves({ sync: makeSync({ status: "degraded", warnings: ["liquity-v2-branches unavailable or unclassified constituents: WETH (balance-unavailable)"] }) }),
    ]) expectNoChip(reserves);
  });

  it("a validation error that only reports source age is operator signal, not a reader chip", () => {
    const warning = "Redemption source timestamp is 1066290s old for dynamic-mix/independent (max 604800s)";
    expectNoChip(makeReserves({
      mode: "live-stale", liveAt: SEC("2026-10-04T12:00:00Z"), metadata: { sourceTimestamp: SEC("2026-09-24T00:00:00Z") },
      sync: makeSync({
        status: "error", stale: true, failureCategory: "validation",
        lastError: `Validation failed: ${warning}`, warnings: [warning],
      }),
    }));
  });

  it("keeps a published source-age freshness verdict out of the reader chip", () => {
    expectNoChip(makeReserves({
      mode: "live-stale",
      sync: staleAgeSync(STATIC_WARNING, {
        freshness: {
          stale: true, staleReasons: ["source-age"], assessedAt: 1_790_000_000, fetchedAt: 1_789_900_000,
          attemptId: null, fetchAgeSec: 100_000, fetchBudgetSec: 172_800, freshnessMode: "verified",
          sourceFreshnessInvalid: false, sourceTimestamp: SEC("2026-09-20T00:00:00Z"), sourceAgeSec: 691_200,
          sourceAgeBudgetSec: 345_600, sourceAgeBudgetCap: "adapter",
        },
      }),
    }));
  });

  it("never-attempted live adapter → neutral pending chip, not degraded", () => {
    const pending = skippedBootstrap();
    expect(buildReserveFeedStatus(pending, null)).toMatchObject({ label: "Live sync pending first run", tone: "neutral", reason: "bootstrap-pending" });
    expect(footnoteText(pending)).toBe("Live sync pending first run; showing curated reserve baseline");
  });

  it.each([
    { lastAttemptedAt: 1_700_000_000 },
    { lastError: "run-budget-exhausted" },
    { failureCategory: "circuit-open" },
    { warnings: ["Adapter returned a partial slice set"] },
  ])("skipped bootstrap with attempt or failure evidence %o leaves the chip to operators", (evidence) => {
    const reserves = skippedBootstrap(evidence);
    expectNoChip(reserves);
    expect(footnoteText(reserves)).toBe("Live sync unavailable; showing curated reserve baseline");
  });

  it("a failed fetch is retryable only when no reserve read is retained", () => {
    expect(buildReserveFeedStatus(makeReserves({ sync: makeSync({ status: "degraded", warnings: ["Adapter returned a partial slice set"] }) }), new Error("boom"))).toBeNull();
    expect(buildReserveFeedStatus(null, new Error("boom"))).toMatchObject({ label: "Live reserve feed unavailable", reason: "fetch-failed", retryable: true });
    expect(buildReserveFeedStatus(null, new ApiFetchError("/r", 503, null))?.reason).toBe("api-unavailable");
    expect(buildReserveFeedStatus(null, networkError())?.reason).toBe("network");
  });
});

describe("reserve source chip", () => {
  it("distinguishes a weak feed check from independent proof", () => {
    const proofLabel = (evidenceClass: ReserveProvenanceView["evidenceClass"]) =>
      buildReserveSourceChip(makeReserves({ displayBadge: PROOF, provenance: makeProvenance({ evidenceClass }) }))?.label;
    expect(proofLabel("independent")).toBe("Proof");
    expect(proofLabel("weak-live-probe")).toBe("Limited feed");
    expect(buildReserveSourceChip(makeReserves({ mode: "curated-fallback" }))).toBeNull();
  });
});

describe("reserve composition slices", () => {
  it("keeps contract identifiers off the visual, preferring the reviewed obligor", () => {
    expect(reserveSliceLabel("GhoDirectFacilitator GSM Arbitrum", "Aave DAO Arbitrum GHO Reserve and remote GSM")).toBe("Aave DAO Arbitrum GHO Reserve and remote GSM");
    expect(reserveSliceLabel("CoreGhoDirectMinter", null)).toBe("Core Gho Direct Minter");
    expect(reserveSliceLabel("stataUSDT GSM", "Tether and Aave GHO Stability Module")).toBe("stataUSDT GSM");
  });

  it("leaves human names alone, including parenthetical expansions", () => {
    for (const [name, obligor] of [
      ["cbBTC (Coinbase Wrapped BTC)", "Coinbase"],
      ["U.S. Treasury bills", "United States Treasury"],
      ["USDe staking vault shares", "Ethena"],
    ] as const) expect(reserveSliceLabel(name, obligor)).toBe(name);
  });

  it("treats the live feed as the same composition only when both share and identity match per rank", () => {
    const slice = (label: string, pct: number): ReserveCompositionSlice => ({ key: label + pct, label, pct, risk: "low", detail: null });
    const basket = [slice("T-bills", 60), slice("Cash", 40)];
    expect(liveCompositionDiffers(basket, [slice("T-bills", 59.7), slice("Cash", 40.3)])).toBe(false);
    expect(liveCompositionDiffers(basket, [slice("T-bills", 67.6), slice("Cash", 32.4)])).toBe(true);
    expect(liveCompositionDiffers([slice("ETH", 100)], basket)).toBe(true);
    expect(liveCompositionDiffers([slice("cbBTC (Coinbase Wrapped BTC)", 100)], [slice("cbBTC", 100)])).toBe(false);
  });

  it("detects swapped shares on the configured USD0 self-referential branches", () => {
    const coin = TRACKED_META_BY_ID.get("usd0-usual")!;
    const reviewed = reviewedCompositionSlices(buildStablecoinDetailClientCoin(coin).reserveQualitySummary!);
    const { branches } = parseLiveReserveAdapterParams("evm-branch-balances", coin.liveReservesConfig!.params);
    const live = coin.reserves!.map((r) => ({ ...r }));
    const [first, second] = branches.filter((r) => r.unclassifiedSelfReferential).map((branch) => {
      const key = `evm-branch-balances:${branch.token.chain}:${branch.token.address.toLowerCase()}`;
      const row = live.find((r) => r.sourceKey === key)!;
      row.name = `Self-referential claim (${branch.name})`;
      return row;
    });
    expect(liveCompositionDiffers(compositionSlices(live), reviewed)).toBe(false);
    [first.pct, second.pct] = [second.pct, first.pct];
    expect(liveCompositionDiffers(compositionSlices(live), reviewed)).toBe(true);
  });

  it("draws a look-through from the parent's positive slices by share, carrying each slice's asset class as its role", () => {
    const slices = lookThroughCompositionSlices({
      parentId: "parent-coin", parentSymbol: "PAR", parentReviewedAt: null, parentCompositionAsOf: null, parentSources: [],
      slices: [
        { key: "a:0", name: "Hedged basis book", pct: 18.7, risk: "medium", obligor: null, assetClassLabel: null },
        { key: "b:1", name: "CoreGhoDirectMinter", pct: 81.3, risk: "low", obligor: "Aave GHO facilitator", assetClassLabel: "Protocol position" },
        { key: "c:2", name: "Retired sleeve", pct: 0, risk: "high", obligor: null, assetClassLabel: null },
      ],
    });
    expect(slices.map((s) => s.pct)).toEqual([81.3, 18.7]);
    expect([slices[0]!.label, slices[0]!.role, slices[1]!.role]).toEqual(["Aave GHO facilitator", "Protocol position", null]);
  });
});

describe("dated reserve disclosures", () => {
  const CHECKED_SEP = SEC("2026-09-27T12:14:32Z");
  const SRC_SEP = SEC("2026-09-26T00:00:00Z");
  const CHECKED_EARLY = SEC("2026-09-05T12:14:32Z");
  const SRC_JUN = SEC("2026-06-30T15:59:00Z");
  const liveModes = ["live", "live-stale"] as const;
  const reviewedConfig = (dates: { compositionAsOf?: string | number } = {}) =>
    ({ sourceTimestamp: SRC_SEP, details: { compositionSource: "reviewed-config", ...dates } });
  const datedReserves = (mode: ReservePresentationMode, overrides: Partial<ReserveResult> = {}) =>
    makeReserves({ mode, liveAt: CHECKED_SEP, metadata: { sourceTimestamp: SRC_SEP }, ...overrides });

  it.each(liveModes)("keeps reviewed composition separate from totals and source-age clocks in %s mode", (mode) => {
    const reserves = datedReserves(mode, {
      metadata: reviewedConfig({ compositionAsOf: "2026-06-30" }),
      sync: staleAgeSync(STATIC_WARNING),
    });
    const composition = footnoteText(reserves);
    expect(composition).toContain("Composition as of 2026-06-30 · Checked 2026-09-27 12:14 UTC");
    expect(composition).not.toContain("2026-09-26");
    const totals = formatReserveSnapshotLabel(reserves);
    expect(totals).toContain("Source as of 2026-09-26 · Checked 2026-09-27 12:14 UTC");
    expect(totals).not.toContain("2026-06-30");
    expectNoChip(reserves);
  });

  describe.each(liveModes)("undated composition in %s mode", (mode) => {
    it.each([
      ["accepts a matching XAUT review date", { metadata: reviewedConfig() }, "commodity backed",
        "Composition as of 2026-06-30 · Checked 2026-09-27 12:14 UTC"],
      ["withholds a legacy Tether date without new metadata", { source: "tether-transparency" }, "rwa backed",
        expect.stringContaining("Composition date unavailable")],
    ] as const)("%s", (_name, overrides, backing, withReview) => {
      const reserves = datedReserves(mode, overrides);
      expect(footnoteText(reserves, backing)).toContain("Composition date unavailable · Checked 2026-09-27 12:14 UTC");
      expect(formatReserveSnapshotLabel(reserves)).toContain("Source as of 2026-09-26");
      expect(footnoteText(reserves, backing, "2026-06-30")).toEqual(withReview);
    });
  });

  it.each(["2026-02-30", "2026-13-01", "2026-6-30", 20260630])(
    "rejects invalid reviewed composition date %s without borrowing the totals clock",
    (compositionAsOf) => {
      const reserves = makeReserves({ metadata: reviewedConfig({ compositionAsOf }) });
      expect(footnoteText(reserves)).toContain("Composition date unavailable · Checked");
    },
  );

  it("separates old report evidence from successful collection", () => {
    const reserves = makeReserves({
      mode: "live-stale", liveAt: CHECKED_EARLY,
      metadata: { sourceTimestamp: SRC_JUN, details: { assurance: { reportDate: "2026-06-30" } } },
      sync: staleAgeSync(DYNAMIC_WARNING),
    });
    const footnote = footnoteText(reserves);
    expect(footnote).toContain("Report as of 2026-06-30 · Checked 2026-09-05 12:14 UTC");
    expect(footnote).not.toContain("Stale");
    expectNoChip(reserves);
    expectNoChip({ ...reserves, sync: { ...reserves.sync!, status: "error", lastError: "HTTP 503" } });
  });

  it("prefers the report date over the source timestamp", () => {
    const label = footnoteText(makeReserves({
      liveAt: CHECKED_EARLY,
      metadata: { sourceTimestamp: SEC("2026-08-31T00:00:00Z"), details: { assurance: { reportDate: "2026-06-30" } } },
    }));
    expect(label).toContain("Report as of 2026-06-30");
    expect(label).not.toContain("Source as of");
    expect(label).not.toContain("2026-08-31");
  });

  it("falls back to the source date when no report date is attested", () => {
    const label = footnoteText(makeReserves({ liveAt: CHECKED_EARLY, metadata: { sourceTimestamp: SRC_JUN } }));
    expect(label).toBe("Source as of 2026-06-30 · Checked 2026-09-05 12:14 UTC");
    expect(label).not.toContain("Report as of");
    expect(label).not.toContain("Source date unavailable");
  });

  it.each([
    ["an uncertain write", { uncertainWrite: true } as const],
    ["a recorded last error", { lastError: "HTTP 503" } as const],
  ])("leaves a stale-age warning mixed with %s to the shared page health banner", (_label, extra) => {
    const reserves = makeReserves({
      mode: "live-stale",
      sync: staleAgeSync(DYNAMIC_WARNING, extra),
    });
    expectNoChip(reserves);
  });
});

describe("splitReserveCompositionRows", () => {
  const slice = (key: string, pct: number, risk: "very-low" | "low" | "high" = "very-low") =>
    ({ key, label: key, pct, risk, detail: null, role: null });

  it("lists a short basket whole, one bar segment per slice", () => {
    const slices = [slice("a", 60), slice("b", 40, "low")];
    expect(splitReserveCompositionRows(slices)).toEqual({
      shown: slices, rest: [], restPct: 0,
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
    expect(segments.reduce((sum, s) => sum + s.pct, 0)).toBeCloseTo(slices.reduce((sum, s) => sum + s.pct, 0), 10);
  });
});
