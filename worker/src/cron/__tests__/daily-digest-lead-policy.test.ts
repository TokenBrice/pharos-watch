import { deriveDepegSignal } from "@shared/lib/depeg-signals";
import { describe, it, expect } from "vitest";
import type { DigestEditorialCandidate, DigestInputData } from "@shared/types/digest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { makeDigestSnapshotFixture, type DigestSnapshotDate } from "../../test-helpers/__fixtures__/digest-snapshots";
import { makeAsset } from "../../test-helpers/__shared/fixtures";
import { currentPegObservation, makeCollectorCtx } from "./daily-digest.test-support";
import { collectActiveDepegs } from "../daily-digest/collectors-market";
import { buildEditorialCandidates, buildStoryClusters, compareEditorialCandidates } from "../daily-digest/editorial-candidates";
import { parseDigestModelResponse, validateDigestModelOutput, type DigestYieldFact } from "../daily-digest/response";
import { buildCriticalDailyLeadRequirements } from "../daily-digest/critical-lead-requirements";
import { buildChangeSummary } from "../daily-digest/digest-change-summary";
import { digestNeedsRevision, parseDigestAudit } from "../digest/heavy-review";
import type { CollectorContext } from "../daily-digest/collectors-shared";

const loadFixture = (date: DigestSnapshotDate) => makeDigestSnapshotFixture(date);
interface DepegEventSeed { stablecoinId: string; symbol: string; peakBps: number; startedAt: number; mcapUsd: number; currentPriceUsd?: number; pegReference?: number }

function seedsFromFixture(inputData: DigestInputData, keepPmUsdActive = false): DepegEventSeed[] {
  return inputData.topDepegs.map((d) => {
    const rawId = d.stablecoinId ?? d.symbol.toLowerCase();
    return {
      stablecoinId: keepPmUsdActive && rawId === "pmusd-precious-metals" ? "pmusd-fixture" : rawId,
      symbol: d.symbol, peakBps: Math.abs(d.peakBps ?? d.bps), startedAt: d.startedAt ?? 0, mcapUsd: d.mcapUsd, currentPriceUsd: d.currentPriceUsd,
    };
  });
}

async function replayCollector(seeds: DepegEventSeed[], nowSec: number) {
  const rows = seeds.map((s) => ({
    stablecoin_id: s.stablecoinId, symbol: s.symbol, peg_type: "peggedUSD", direction: "below",
    peak_deviation_bps: s.peakBps, started_at: s.startedAt, peak_price: null, peg_reference: s.pegReference ?? 1,
  }));
  const stablecoinAssetById = new Map(seeds.filter((s) => s.currentPriceUsd != null).map((s) => [s.stablecoinId, makeAsset({
    id: s.stablecoinId, symbol: s.symbol, price: s.currentPriceUsd, priceSource: "coingecko", priceObservedAt: nowSec, priceObservedAtMode: "upstream",
  })]));
  const ctx: CollectorContext = {
    db: mockD1([{ match: "depeg_events", rows }]), trackedStablecoinAssets: [], trackedStablecoinIds: new Set(seeds.map((s) => s.stablecoinId)),
    coreAggregateStablecoinAssets: [], coreAggregateStablecoinIds: new Set(), stablecoinAssetById,
    mcapById: new Map(seeds.map((s) => [s.stablecoinId, s.mcapUsd])),
    currentPegObservationById: new Map(seeds.map((s) => [s.stablecoinId, currentPegObservation(s.pegReference ?? 1, {
      currentDeviationBps: s.currentPriceUsd == null ? null : deriveDepegSignal(s.currentPriceUsd, s.pegReference ?? 1)?.bps ?? null,
    })])),
    stablecoinsCacheIsFresh: true, nowSec, todayTs: nowSec - (nowSec % 86_400), yesterdayTs: nowSec - (nowSec % 86_400) - 86_400,
  };
  const result = await collectActiveDepegs(ctx);
  expect(result.degradedReasons).toEqual([]);
  return result.value;
}

function generatedAt(inputData: DigestInputData): number {
  const value = (inputData.dataQuality as { generatedAt?: number } | undefined)?.generatedAt;
  expect(typeof value).toBe("number");
  return value as number;
}

describe("daily-digest lead policy (golden replay of the July 2026 USX era)", () => {
  const fixture = loadFixture("2026-07-18");
  const nowSec = generatedAt(fixture.inputData);

  it.each(["2026-07-17", "2026-07-18"] as const)("%s semantic fixture keeps competing signals and omits stagnant PSI", (date) => {
    const replay = loadFixture(date);
    const cands = buildEditorialCandidates(replay.inputData, replay.prevInputData);
    expect(cands.map((c) => c.id)).toEqual(expect.arrayContaining([...replay.expectedCompetingCandidateIds]));
    expect(cands.some((c) => c.kind === "psi")).toBe(false);
    expect(cands[0]?.id).toBe(replay.expectedLeadCandidateId);
    expect(cands.filter((c) => c.kind === "liquidity").map((c) => c.id)).toEqual(replay.expectedLiquidityOrder);
  });

  it("filters frozen coins, scores on live deviation, and keeps deep live depegs critical", async () => {
    const { topDepegs } = await replayCollector(seedsFromFixture(fixture.inputData), nowSec);
    const ids = topDepegs.map((d) => d.stablecoinId);
    expect(ids).not.toContain("usx-dforce");
    expect(ids).not.toContain("pmusd-precious-metals");
    const apx = topDepegs.find((d) => d.stablecoinId === "apxusd-apyx");
    expect(apx).toMatchObject({ currentBps: -1570, severityBasis: "current", bps: -3159 });
    expect(apx?.suppressReason).toBeUndefined();
    const withPm = await replayCollector(seedsFromFixture(fixture.inputData, true), nowSec);
    const pmusd = withPm.topDepegs.find((d) => d.stablecoinId === "pmusd-fixture");
    expect(pmusd?.currentBps).toBeLessThanOrEqual(-2500);
    expect(pmusd?.suppressReason).toBeUndefined();
  });

  it("never targets frozen coins and demotes chronic criticals to mention-only", async () => {
    const { topDepegs, activeDepegCount } = await replayCollector(seedsFromFixture(fixture.inputData), nowSec);
    const replayed: DigestInputData = { ...fixture.inputData, topDepegs, activeDepegCount };
    replayed.editorialCandidates = buildEditorialCandidates(replayed, fixture.prevInputData);
    const reqIds = (buildCriticalDailyLeadRequirements(replayed) ?? []).flatMap((r) => r.candidateIds);
    expect(reqIds).not.toContain("depeg:usx-dforce:active");
    expect(reqIds).not.toContain("depeg:usda-avalon:active");

    const cur = await replayCollector(seedsFromFixture(fixture.inputData, true), nowSec);
    const prev = await replayCollector(seedsFromFixture(fixture.prevInputData as DigestInputData, true), nowSec - 86_400);
    const chronicIn: DigestInputData = { ...fixture.inputData, topDepegs: cur.topDepegs };
    chronicIn.editorialCandidates = buildEditorialCandidates(chronicIn, fixture.prevInputData);
    const reqs = buildCriticalDailyLeadRequirements(chronicIn, {
      previousInputData: { ...(fixture.prevInputData as DigestInputData), topDepegs: prev.topDepegs },
      recentLeadSignalIds: ["depeg:pmusd-fixture:active", "depeg:pmusd-fixture:active"],
    });
    expect(reqs).toEqual([expect.objectContaining({ severity: "soft", candidateIds: [], mentionTokens: ["PMUSD"] })]);
  });

  it("hard-leads fresh crashes and re-escalations, demotes unchanged day-2 quota hits", async () => {
    const mk = (ageH: number, price: number): DepegEventSeed[] => [{ stablecoinId: "synthetic-crash", symbol: "CRSH", peakBps: 5100, startedAt: nowSec - ageH * 3_600, mcapUsd: 60e6, currentPriceUsd: price }];
    const fresh = await replayCollector(mk(1, 0.49), nowSec);
    const input: DigestInputData = { ...fixture.inputData, ...fresh };
    input.editorialCandidates = buildEditorialCandidates(input, null);
    expect(input.editorialCandidates.some((c) => c.kind === "psi")).toBe(false);
    expect(buildCriticalDailyLeadRequirements(input)?.[0]).toMatchObject({ severity: "hard", candidateIds: ["depeg:synthetic-crash:active"] });

    const streak = ["depeg:synthetic-crash:active", "depeg:synthetic-crash:active"];
    const cur = await replayCollector(mk(40, 0.42), nowSec);
    const prev = await replayCollector(mk(40, 0.49), nowSec - 86_400);
    const escIn: DigestInputData = { ...fixture.inputData, topDepegs: cur.topDepegs };
    escIn.editorialCandidates = buildEditorialCandidates(escIn, null);
    expect(buildCriticalDailyLeadRequirements(escIn, {
      previousInputData: { ...fixture.inputData, dataQuality: { ...fixture.inputData.dataQuality!, generatedAt: nowSec - 86_400 }, topDepegs: prev.topDepegs },
      recentLeadSignalIds: streak,
    })?.[0]?.severity).toBe("hard");
    expect(buildCriticalDailyLeadRequirements(escIn, {
      previousInputData: { ...fixture.inputData, topDepegs: cur.topDepegs }, recentLeadSignalIds: streak,
    })?.[0]).toMatchObject({ severity: "soft", mentionTokens: ["CRSH"] });
  });

  it("tracks same-symbol movements by ID, sets day-over-day novelty, and labels peak-fallback provenance", async () => {
    const dep = (stablecoinId: string, bps: number, priceObservedAt: number) => ({
      ...fixture.inputData.topDepegs[0], stablecoinId, symbol: "USDA", bps, currentBps: bps, severityBasis: "current" as const, pegReference: 1, startedAt: 1, priceObservedAt,
    });
    const prev = { ...fixture.inputData, dataQuality: { ...fixture.inputData.dataQuality!, generatedAt: nowSec - 86_400 }, topDepegs: [dep("usda-avalon", 3098, nowSec - 86_400), dep("usda-alpha-partner", 503, nowSec - 86_400)] };
    const cur = { ...fixture.inputData, topDepegs: [dep("usda-alpha-partner", 603, nowSec), dep("usda-avalon", 2898, nowSec)] };
    const sum = buildChangeSummary(cur, prev);
    expect(sum.improvedSignals.filter((c) => c.kind === "depeg")).toEqual([{ id: "change:depeg:usda-avalon:improved", label: "USDA depeg narrowed", kind: "depeg", symbols: ["USDA"], detail: "3098 bps to 2898 bps off peg." }]);
    expect(sum.worsenedSignals.filter((c) => c.kind === "depeg")).toEqual([{ id: "change:depeg:usda-alpha-partner:worsened", label: "USDA depeg widened", kind: "depeg", symbols: ["USDA"], detail: "503 bps to 603 bps off peg." }]);

    const cNow = await replayCollector(seedsFromFixture(fixture.inputData), nowSec);
    const cPrev = await replayCollector(seedsFromFixture(fixture.prevInputData as DigestInputData), nowSec - 86_400);
    const cands = buildEditorialCandidates({ ...fixture.inputData, topDepegs: cNow.topDepegs }, { ...(fixture.prevInputData as DigestInputData), topDepegs: cPrev.topDepegs });
    expect(cands.find((c) => c.id === "depeg:apxusd-apyx:active")?.novelty).toBe("worsening");
    expect(cands.find((c) => c.id === "depeg:usda-alpha-partner:active")?.novelty).not.toBe("worsening");

    const at = 1_788_000_000;
    const peakData: DigestInputData = {
      totalMcapUsd: 250e9, mcap7dDelta: 1e9, activeDepegCount: 1, biggestSupplyChange: null, stabilityIndex: null, yesterdayIndex: null,
      dataQuality: { generatedAt: at, stablecoinsCacheUpdatedAt: at, stablecoinsCacheAgeSec: 0, windows: { blacklistActivity: { label: "24h", start: at - 86_400, end: at }, mintBurnFlows: { label: "unavailable", start: null, end: null }, supplyVelocity: { label: "UTC", dates: [] }, psi: { label: "latest", sampleAt: null, dailySnapshotAt: null } } },
      topDepegs: [{ stablecoinId: "usdt-tether", symbol: "USDT", bps: -3000, direction: "below", mcapUsd: 1.5e9, startedAt: at - 36_000, ageHours: 10, impactScore: 4500, peakBps: 3000, severityBasis: "peak-fallback", quoteMode: "usd" }],
    };
    peakData.editorialCandidates = buildEditorialCandidates(peakData, null);
    const cand = peakData.editorialCandidates.find((e) => e.id === "depeg:usdt-tether:active");
    expect(cand?.confidence).toBe("medium");
    expect(cand?.suppressReason).toBeUndefined();
    expect(cand?.title).toContain("stored peak");
    expect(buildChangeSummary(peakData, null).newSignals.find((c) => c.id === "depeg:usdt-tether:active")?.label).toContain("stored peak");
    expect(buildChangeSummary(peakData, peakData).repeatedSignals.find((c) => c.id === "depeg:usdt-tether:active")?.label).toContain("stored peak");
  });

  it("pins the critical coin's own candidate when two coins share a symbol", async () => {
    const at = Math.floor(Date.now() / 1000);
    const ctx = makeCollectorCtx(mockD1([{ match: "FROM depeg_events", rows: [
      { stablecoin_id: "usda-alpha-partner", symbol: "USDA", peg_type: "peggedUSD", direction: "below", peak_deviation_bps: 5_120, started_at: at - 3 * 3_600, peak_price: null, peg_reference: 1 },
      { stablecoin_id: "usda-anzens", symbol: "USDA", peg_type: "peggedUSD", direction: "below", peak_deviation_bps: 2_140, started_at: at - 61 * 3_600, peak_price: null, peg_reference: 1 },
    ] }]));
    for (const a of [makeAsset({ id: "usda-alpha-partner", symbol: "USDA", price: 0.488, priceObservedAt: ctx.nowSec }), makeAsset({ id: "usda-anzens", symbol: "USDA", price: 0.786, priceObservedAt: ctx.nowSec })]) {
      ctx.trackedStablecoinIds = new Set([...ctx.trackedStablecoinIds, a.id]);
      ctx.stablecoinAssetById.set(a.id, a);
    }
    ctx.mcapById.set("usda-alpha-partner", 22.4e6); ctx.mcapById.set("usda-anzens", 104e6);
    const collected = await collectActiveDepegs(ctx);
    const input: DigestInputData = { ...fixture.inputData, activeDepegCount: collected.value.activeDepegCount, topDepegs: collected.value.topDepegs };
    input.editorialCandidates = buildEditorialCandidates(input, null);
    expect(input.editorialCandidates.filter((e) => e.kind === "depeg").map((e) => e.id)).toEqual(["depeg:usda-anzens:active", "depeg:usda-alpha-partner:active"]);
    expect(buildCriticalDailyLeadRequirements(input)?.[0]).toMatchObject({ severity: "hard", candidateIds: ["depeg:usda-alpha-partner:active"] });
  });
});

describe("triggers, lifecycle flags, cause context, and standing ledger", () => {
  const fixture18 = loadFixture("2026-07-18");

  it("builds evaluatable triggers for yield and liquidity candidates", async () => {
    const { buildNextTriggers } = await import("../daily-digest/digest-next-triggers");
    const input: DigestInputData = {
      ...fixture18.inputData,
      yieldAnomalies: [{ symbol: "USD1", currentApy: 25.6, apy7d: 9.1, apy30d: 8.4, warnings: ["spike"], mcapUsd: 2e9 }],
      liquidityShifts: [{ symbol: "USDF", currentScore: 44, previousScore: 60, scoreDelta: -16, currentTvl: 1e8, previousTvl: 2e8, mcapUsd: 1.4e9, tvlChangePct: -0.5, expectedScoreDeltaFromTvl: -3.2, coverageClass: "primary", coverageConfidence: 0.9 }],
      editorialCandidates: [
        { id: "yield:usd1", kind: "yield", title: "USD1 APY spike", symbols: ["USD1"], impactScore: 900, novelty: "new", confidence: "high", artifactRisk: "medium", headlineFacts: [], whyItMatters: "w" },
        { id: "liquidity:usdf", kind: "liquidity", title: "USDF depth loss", symbols: ["USDF"], impactScore: 800, novelty: "worsening", confidence: "medium", artifactRisk: "medium", headlineFacts: [], whyItMatters: "w" },
      ],
    };
    const triggers = buildNextTriggers(input, null);
    expect(triggers.find((t) => t.metric === "yield-apy")).toMatchObject({ symbol: "USD1", comparator: "lte" });
    expect(triggers.find((t) => t.metric === "liquidity-score")).toMatchObject({ symbol: "USDF", thresholdValue: 36 });
    for (const [apy7dAverage, thresholdValue] of [[20, 24], [null, undefined]] as const) {
      const anomaly = { ...input.yieldAnomalies![0]!, apy7d: 25.6, apy7dAverage };
      expect(buildNextTriggers({ ...input, yieldAnomalies: [anomaly] }, null).find((t) => t.metric === "yield-apy")?.thresholdValue).toBe(thresholdValue);
    }
  });

  it("classifies depeg lifecycle flags and builds cause context + standing ledger", async () => {
    const { classifyDepegLifecycle } = await import("../../lib/depeg-lifecycle");
    const { collectCauseContext, buildStandingConditions, formatStandingConditionsLine } = await import("../daily-digest/cause-context");
    const { topDepegs } = await replayCollector(seedsFromFixture(fixture18.inputData, true), generatedAt(fixture18.inputData));
    const rows = [
      ...topDepegs.map((d) => ({ stablecoinId: d.stablecoinId ?? d.symbol, symbol: d.symbol, ageHours: d.ageHours, currentBps: d.currentBps, mcapUsd: d.mcapUsd })),
      { stablecoinId: "chronic-fixture", symbol: "CHRONIC", ageHours: 40 * 24, currentBps: -100, mcapUsd: 50e6 },
    ];
    const byId = new Map(classifyDepegLifecycle(rows).map((f) => [f.stablecoinId, f.kind]));
    expect(byId.get("pmusd-fixture")).toBe("stalled-collapse");
    expect(byId.get("chronic-fixture")).toBe("chronic-shallow");
    expect(byId.has("usda-avalon")).toBe(false);
    expect(byId.has("apxusd-apyx")).toBe(false);
    expect(classifyDepegLifecycle([{ stablecoinId: "x", symbol: "X", ageHours: 960, currentBps: undefined, mcapUsd: 5e7 }])).toHaveLength(0);

    const svb = collectCauseContext([{ stablecoinId: "usdc-circle", symbol: "USDC", bps: -1300, mcapUsd: 4e10, startedAt: Math.floor(Date.UTC(2023, 2, 12) / 1000) }], 1_784_361_907);
    expect(svb?.some((e) => e.label.toLowerCase().includes("svb"))).toBe(true);
    expect(collectCauseContext([{ stablecoinId: "usdc-circle", symbol: "USDC", bps: -100, mcapUsd: 4e10, startedAt: 1_784_275_507 }], 1_784_361_907)?.some((e) => e.label.toLowerCase().includes("svb")) ?? false).toBe(false);
    const standing = buildStandingConditions(topDepegs);
    expect(standing?.every((r) => r.ageDays >= 2)).toBe(true);
    expect(formatStandingConditionsLine(standing)).toMatch(/^Standing: .*pmUSD d/);
    expect(formatStandingConditionsLine(undefined)).toBeNull();
  });
});

const BASE = makeDigestSnapshotFixture("2026-07-18").inputData;
const DEWS_COUNTS = { bandCounts: { calm: 1, watch: 1, alert: 0, warning: 0, danger: 0 }, yesterdayBandCounts: { calm: 2, watch: 0, alert: 0, warning: 0, danger: 0 } };
const modelOutput = (digestTitle: string, digestText: string, digestMeta: string | null = null, digestExtended = "A.\n\nB.\n\nC.") =>
  ({ digestTitle, digestText, digestExtended, digestMeta, strippedDashCount: 0, usedRawTextFallback: false });
const quietShift = (overrides: Partial<NonNullable<DigestInputData["liquidityShifts"]>[number]> = {}, extra: Partial<DigestInputData> = {}): DigestInputData => ({
  ...BASE, topDepegs: [], supplyVelocity: [], mintBurnFlows: undefined, biggestSupplyChange: null,
  liquidityShifts: [{ symbol: "USDS", currentScore: 46, previousScore: 56, scoreDelta: -10, currentTvl: 13_720_000, previousTvl: 152e6, mcapUsd: 6.71e9, tvlChangePct: -0.91, expectedScoreDeltaFromTvl: -11, coverageClass: "primary", coverageConfidence: 0.9, ...overrides }],
  ...extra,
});

describe("liquidity lead gating and total order", () => {
  it("gates uncorroborated moves, rejects DEWS self-corroboration, accepts same-direction evidence, and blocks suppressed leads", () => {
    expect(buildEditorialCandidates(quietShift()).find((e) => e.id === "liquidity:usds")).toMatchObject({ artifactRisk: "high", suppressReason: expect.stringContaining("unverified single-source DEX TVL collapse") });
    expect(buildEditorialCandidates(quietShift({ currentTvl: 130e6, tvlChangePct: -0.14 })).find((e) => e.id === "liquidity:usds")?.suppressReason).toContain("no independent depeg, flow, or supply corroboration");
    const withDews = quietShift({}, { dewsStress: { ...DEWS_COUNTS, bandChanges: [{ symbol: "USDS", from: "CALM", to: "WATCH", score: 40, topDriver: "liq" }], elevatedCoins: [] } });
    expect(buildEditorialCandidates(withDews).find((e) => e.id === "liquidity:usds")?.suppressReason).toContain("no independent");
    const withDepeg = quietShift({}, { topDepegs: [{ symbol: "USDS", bps: -420, mcapUsd: 6.71e9, stablecoinId: "usds-sky", currentBps: -420 }] });
    const liqDep = buildEditorialCandidates(withDepeg).find((e) => e.id === "liquidity:usds");
    expect(liqDep?.suppressReason).toBeUndefined();
    expect(liqDep?.headlineFacts).toEqual(expect.arrayContaining([expect.stringContaining("corroborated by active depeg")]));
    const withSup = quietShift({}, { topDepegs: BASE.topDepegs, supplyVelocity: [{ coin: "USDS", change1d: -120e6, change7d: -400e6, signal: "accelerating" }], dewsStress: { ...DEWS_COUNTS, bandChanges: [{ symbol: "USDS", from: "CALM", to: "WATCH", score: 40, topDriver: "liq", mcapUsd: 6.71e9 }], elevatedCoins: [] } });
    const cands = buildEditorialCandidates(withSup);
    const liq = cands.find((e) => e.id === "liquidity:usds")!, dews = cands.find((e) => e.kind === "dews")!, dep = cands.find((e) => e.kind === "depeg" && !e.suppressReason)!;
    expect(liq.suppressReason).toBeUndefined();
    expect(dews.impactScore).toBeLessThan(10);
    expect(liq.impactScore).toBeLessThan(100);
    expect(dep.impactScore).toBeGreaterThan(liq.impactScore);
    expect(cands.indexOf(dep)).toBeLessThan(cands.indexOf(liq));

    const blocked = validateDigestModelOutput(modelOutput("USDS Pool Empties", "$USDS bled 91%.", JSON.stringify({ leadSignalId: "liquidity:usds" })), { kind: "daily", suppressedCandidateIds: ["liquidity:usds"] });
    expect(blocked).toContainEqual(expect.objectContaining({ code: "suppressed-lead", severity: "hard" }));
  });

  it.each([
    ["USDS Rate Peaks At 43.74%, Then Eases", "Quiet day.", "blocked-yield-headline"],
    ["USDS Supply Falls 3%", "$USDS, a $4.5B coin, saw its yield hit 43.7%.", "yield-sized-by-market-cap"],
    ["USDS Supply Falls 3%", "A $107M vault on the $4.52B $USDS saw its yield hit 43.7%.", null],
    ["USDS Supply Falls 3%", "USDS pays 43% on $4.52B.", "yield-sized-by-market-cap"],
    ["USDS Supply Falls 3%", "USDS offers 43.7% at Vault on $4.52 billion, with $900M at Other.", "yield-sized-by-market-cap"],
    ["USDS Supply Falls 3%", "USDS fell 3% to $4.52B.", null],
  ])("checks who earns a venue's rate: %s / %s", (digestTitle, digestText, code) => {
    const found = validateDigestModelOutput(modelOutput(digestTitle, digestText),
      { kind: "weekly", blockedYieldSymbols: ["USDS"], yieldFacts: [
        // Three editions of the same week; each claim binds to the reading it names.
        [111e6, 43.2, "Vault"], [107e6, 43.7, "Vault"], [900e6, 12, "Other"],
      ].map(([sourceTvlUsd, currentApy, yieldSource]) => ({ symbol: "USDS", mcapUsd: 4.52e9, sourceTvlUsd, currentApy, yieldSource }) as DigestYieldFact) })
      .filter((issue) => /yield/.test(issue.code));
    expect(found.map((issue) => [issue.code, issue.severity])).toEqual(code ? [[code, "hard"]] : []);
  });

  const cand = (id: string, artifactRisk: DigestEditorialCandidate["artifactRisk"], impactScore: number, extra: Partial<DigestEditorialCandidate> = {}): DigestEditorialCandidate =>
    ({ id, kind: "supply", title: id, symbols: [], artifactRisk, impactScore, novelty: "new", confidence: "high", headlineFacts: [], whyItMatters: id, ...extra });
  const perms = <T,>(vs: T[]): T[][] => vs.length <= 1 ? [vs] : vs.flatMap((v, i) => perms(vs.filter((_, j) => j !== i)).map((r) => [v, ...r]));

  it("satisfies total order across risk tiers, suppression, and supply permutations", () => {
    const cycle = [cand("a", "low", 30), cand("b", "medium", 50), cand("c", "high", 70)];
    for (const ord of perms(cycle)) expect(ord.sort(compareEditorialCandidates).map((e) => e.id)).toEqual(["a", "b", "c"]);
    const all = [cand("suppressed", "none", 1e4, { suppressReason: "u" }), cand("high", "high", 1e4), cand("medium", "medium", 1e4, { kind: "liquidity" }), cand("low", "low", 1e4, { kind: "yield" }), cand("z", "none", 20), cand("a", "none", 20), cand("impact", "none", 21)];
    expect(all.sort(compareEditorialCandidates).map((e) => e.id)).toEqual(["impact", "a", "z", "low", "medium", "high", "suppressed"]);
    for (const a of all) {
      expect(compareEditorialCandidates(a, a)).toBe(0);
      for (const b of all) {
        expect(Math.sign(compareEditorialCandidates(a, b)) + Math.sign(compareEditorialCandidates(b, a))).toBe(0);
        for (const c of all) if (compareEditorialCandidates(a, b) <= 0 && compareEditorialCandidates(b, c) <= 0) expect(compareEditorialCandidates(a, c)).toBeLessThanOrEqual(0);
      }
    }
    const sv = [{ coin: "Z", change1d: 30e6, change7d: 0, signal: "accelerating" as const }, { coin: "A", change1d: 30e6, change7d: 0, signal: "accelerating" as const }, { coin: "B", change1d: 50e6, change7d: 0, signal: "accelerating" as const }];
    const exp = buildEditorialCandidates({ ...BASE, supplyVelocity: sv }).map((e) => e.id);
    for (const p of perms(sv)) expect(buildEditorialCandidates({ ...BASE, supplyVelocity: p }).map((e) => e.id)).toEqual(exp);
  });
});

describe("overhaul ranking, clustering, lead-shadowing, validators, and heavy review", () => {
  it("fixes yield scale/suppression/novelty, mint-burn scoring/gauge-shift, same-direction DEX check, and story clusters", () => {
    const y = { stablecoinId: "usds-sky", symbol: "USDS", currentApy: 20, apy7d: 10, apy30d: 10, warnings: ["spike"], mcapUsd: 6e9, sourceTvlUsd: 50e6, yieldSource: "Curve" };
    const input: DigestInputData = {
      ...BASE, topDepegs: [{ stablecoinId: "usdt-tether", symbol: "USDT", bps: -300, mcapUsd: 1e9, severityBasis: "peak-fallback" }],
      biggestSupplyChange: null, supplyVelocity: [], stabilityIndex: { score: 88, band: "STEADY", components: { severity: 4, breadth: 2, trend: -1 } }, yesterdayIndex: { score: 90.5, band: "BEDROCK" },
      yieldAnomalies: [y],
      liquidityShifts: [{ stablecoinId: "usds-sky", symbol: "USDS", currentScore: 46, previousScore: 56, scoreDelta: -10, currentTvl: 10e6, previousTvl: 100e6, mcapUsd: 6e9, tvlChangePct: -0.9, expectedScoreDeltaFromTvl: -10, coverageClass: "primary", coverageConfidence: 0.9 }],
      mintBurnFlows: { gaugeScore: -25, gaugeBand: "CAUTIOUS", flightToQuality: { active: false, safeNetUsd: 0, riskyNetUsd: 0 }, topPressure: [{ stablecoinId: "usds-sky", symbol: "USDS", intensity: 100, net24hUsd: 20e6, gaugeWeightShare: 0.05 }] },
      dewsStress: { ...DEWS_COUNTS, bandChanges: [{ stablecoinId: "usds-sky", symbol: "USDS", from: "CALM", to: "WATCH", score: 40, topDriver: "liq", mcapUsd: 6e9 }], elevatedCoins: [] },
      redemptionBackstops: [{ stablecoinId: "usds-sky", symbol: "USDS", effectiveExitScore: 72, immediateCapacityUsd: 50e6, immediateCapacityRatio: 0.08, slippage1mBps: 18 }],
      chainSupplyRotation: [{ chainId: "ethereum", currentMcapUsd: 100e9, change7dUsd: 250e6, change7dPct: 0.25 }],
    };
    const cands = buildEditorialCandidates(input, { ...input, yieldAnomalies: [y] });
    expect(cands.find((c) => c.id === "depeg:usdt-tether:active")?.confidence).toBe("medium");
    expect(cands.find((c) => c.id === "mint-burn:gauge-shift")).toBeDefined();
    expect(cands.find((c) => c.id === "psi:steady")?.artifactRisk).toBe("low");
    expect(cands.find((c) => c.id === "liquidity:usds-sky")?.suppressReason).toContain("unverified");
    const yieldCand = cands.find((c) => c.id === "yield:usds-sky");
    expect(yieldCand).toMatchObject({ novelty: "chronic", impactScore: 5.5 });
    expect(yieldCand?.suppressReason).toBeUndefined();
    expect(buildEditorialCandidates({ ...input, yieldAnomalies: [{ ...y, sourceTvlUsd: null }] }).find((c) => c.kind === "yield"))
      .toMatchObject({ impactScore: 0, headlineFacts: expect.arrayContaining(["venue TVL unavailable"]) });
    expect(buildEditorialCandidates({ ...input, mintBurnFlows: undefined }, null).find((c) => c.id === "yield:usds-sky")).toMatchObject({ suppressReason: "uncorroborated single-source yield flag", novelty: "new" });
    expect(buildEditorialCandidates({ ...input, mintBurnFlows: { ...input.mintBurnFlows!, topPressure: [{ stablecoinId: "usg", symbol: "USG", intensity: -100, net24hUsd: -100_000 }] } }).find((c) => c.id === "mint-burn:usg:pressure")!.impactScore).toBeLessThan(1);
    const clusters = buildStoryClusters(input, cands);
    expect(clusters.find((c) => c.id === "story:coin:usds-sky")).toMatchObject({ corroboratingPipelines: expect.arrayContaining(["mint-burn", "dews-liquidity", "yield"]), exitContext: { slippage1mBps: 18 } });
    expect(clusters.find((c) => c.id === "story:macro:market-state")?.corroboratingPipelines).toEqual(expect.arrayContaining(["psi", "mint-burn", "chain-rotation"]));
  });

  it("prevents chronic criticals from shadowing fresh criticals and rejects buried hard leads", () => {
    const input: DigestInputData = { ...BASE, topDepegs: [
      { stablecoinId: "big-chronic", symbol: "BIGC", bps: -3000, currentBps: -3000, mcapUsd: 200e6, ageHours: 240, impactScore: 600, severityBasis: "current" },
      { stablecoinId: "fresh-crash", symbol: "NEWC", bps: -3000, currentBps: -3000, mcapUsd: 60e6, ageHours: 4, impactScore: 180, severityBasis: "current" },
    ] };
    input.editorialCandidates = buildEditorialCandidates(input, null);
    const reqs = buildCriticalDailyLeadRequirements(input, { recentLeadSignalIds: ["depeg:big-chronic:active", "depeg:big-chronic:active"] });
    expect(reqs?.[0]).toMatchObject({ severity: "hard", candidateIds: ["depeg:fresh-crash:active"], mentionTokens: ["NEWC"] });
    expect(validateDigestModelOutput(modelOutput("Quiet Supply", "Supply drifted.", JSON.stringify({ leadSignalId: "depeg:fresh-crash:active" }), "USDC added $10M.\n\nUSDT held.\n\nNEWC sits 3000 bps below peg."), { kind: "daily", leadRequirements: reqs })).toContainEqual(expect.objectContaining({ code: "required-lead-buried", severity: "hard" }));
  });

  it("hardens prefix stripping, coin symbols, rounding/movement lints, disclaimer lint, and heavy review", () => {
    const parsed = parseDigestModelResponse(JSON.stringify({ title: "A7A5 tops $1", text: "A7A5 tops $1.01 on thin books.", extended: "apxUSD widened at $0.96 from 300 to 400 bps.\n\nNo contribution data assigns tomorrow's lead to U.\n\nPSI stayed 91 BEDROCK.", meta: { coins: ["U", "apxUSD"] } }));
    expect(parsed.digestText).toBe("A7A5 tops $1.01 on thin books.");
    expect(JSON.parse(parsed.digestMeta!).coins).toEqual(["U", "APXUSD"]);
    const issues = validateDigestModelOutput(parsed, { kind: "daily", depegFacts: [{ symbol: "apxUSD", currentPriceUsd: 0.96, currentBps: -400 }], prevDepegFacts: [{ symbol: "apxUSD", currentBps: -300 }] });
    expect(issues.map((i) => i.code)).not.toContain("missing-forward-look");
    expect(issues.map((i) => i.code)).not.toContain("unverifiable-movement-claim");
    expect(issues).toContainEqual(expect.objectContaining({ code: "defensive-disclaimer", severity: "soft" }));
    expect(validateDigestModelOutput(modelOutput("USDC Slip", "USDC trades at $0.995, 120 bps below peg while PSI reads 91 BEDROCK."), { kind: "daily", depegFacts: [{ symbol: "USDC", currentPriceUsd: 0.995, currentBps: -50 }] })).toContainEqual(expect.objectContaining({ code: "price-bps-observation-mismatch", severity: "hard" }));
    expect(validateDigestModelOutput(modelOutput("apxUSD Move", "apxUSD narrowed from 300 to 400 bps."), { kind: "daily", depegFacts: [{ symbol: "apxUSD", currentBps: -400 }], prevDepegFacts: [{ symbol: "apxUSD", currentBps: -300 }] })).toContainEqual(expect.objectContaining({ code: "unverifiable-movement-claim", severity: "hard" }));
    const cleanAudit = parseDigestAudit('```json\n{"claims":[{"claim":"x","verdict":"supported"}],"editorial":[{"issue":"nit"}]}\n```')!;
    expect(digestNeedsRevision(cleanAudit, [{ code: "repeated-tone", severity: "soft", message: "s" }])).toBe(false);
    expect(digestNeedsRevision(cleanAudit, [{ code: "tweet-too-long", severity: "hard", message: "h" }])).toBe(true);
    expect(digestNeedsRevision({ claims: [{ claim: "x", verdict: "misleading", evidence: "", fix: "" }], editorial: [] }, [])).toBe(true);
  });
});
