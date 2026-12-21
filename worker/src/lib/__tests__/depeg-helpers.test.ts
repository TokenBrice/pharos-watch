import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildInsertDepegEventStmt,
  collectDexProtocolCorroborations,
  createDexPriceSourceLoadTelemetry,
  loadDexPrices,
  rowPriceCoverage,
  serializeDepegPriceCoverage,
  rowToDepegEvent,
  type DepegRow,
  isExtremeMovePending,
  parsePendingReason,
  type DexPriceRow,
} from "../depeg-helpers";
import { makeNoopD1 } from "../../test-helpers/noop-d1";
import { getDexAggregateRejectionReason, isAffirmativeDexPriceRow, isTrustedDexPriceRow } from "../depeg-trust-policy";
import { DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { makeClockedCurveNavPayload } from "../../api/__tests__/p4-route-response.test-support";
import { createLatestSchemaSqlite, createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC } from "@shared/lib/depeg-closure";
import { buildUpsertPendingDepegStmt, normalizePendingDepegRow, type PendingDepegRow, type PendingDepegUpsertParams } from "../depeg-pending";
import { computePegScore } from "@shared/lib/peg-score";
import { mergeDepegSeconds, mergeUnknownDepegSeconds } from "@shared/lib/peg-utils";
import {
  latestDepegLedgerRun,
  loadDepegCensusRuns,
  loadLatestDepegLedgerRunAt,
} from "../depeg-ledger-clock";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@shared/types/cloudflare-runtime";
import { handleDepegEvents } from "../../api/depeg-events";
import { EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL } from "../depeg-event-projection";
import { DEPEG_EVENTS_COUNT_CACHE_KEY, prepareDepegEventsCountStatements } from "../depeg-events-count-cache";

describe("buildInsertDepegEventStmt + rowToDepegEvent provenance", () => {
  const baseDepegRow = {
    id: 1, stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below",
    peak_deviation_bps: -120, started_at: 100, ended_at: null, start_price: 0.988, peak_price: 0.985,
    recovery_price: null, peg_reference: 1, source: "live", close_reason: null, confirmation_sources: null, pending_reason: null,
  } satisfies DepegRow;

  it.each(["invalid-json", '{"intervals":[[200,100]]}', "null"])("treats malformed stored coverage as unknown: %s", (malformed) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const events = [
        { ...baseDepegRow, price_coverage_json: malformed },
        { ...baseDepegRow, id: 2, price_coverage_json: '{"intervals":[[100,200]]}', last_trusted_price_at: 200 },
      ].map(rowToDepegEvent);
      expect(events[0]!.priceCoverage).toMatchObject({ intervals: [], atParIntervals: [], lastTrustedObservationAt: null, gapStartedAt: null });
      expect(events[1]!.priceCoverage?.intervals).toEqual([[100, 200]]);
      expect(rowPriceCoverage({ ...baseDepegRow, price_coverage_json: malformed })).toBeNull();
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line))).some((r) => r.level === "warn" && r.metadata?.eventId === 1)).toBe(true);
    } finally { warn.mockRestore(); }
  });

  // Malformed stored coverage becomes unknown; only closed legacy rows without coverage retain recorded duration (R2).
  it("keeps a closed instrumented row's unreadable coverage unknown instead of crediting its duration", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const startedAt = 1_790_000_000, endedAt = startedAt + 48 * 3600;
    const row: DepegRow = { ...baseDepegRow, id: 7, started_at: startedAt, ended_at: endedAt, price_coverage_json: JSON.stringify({ intervals: [[startedAt, endedAt]] }), last_trusted_price_at: startedAt + 2 * 3600 };
    try {
      const event = rowToDepegEvent(row);
      expect(mergeDepegSeconds([event], startedAt, endedAt)).toBe(0);
      expect(mergeUnknownDepegSeconds([event], startedAt, endedAt)).toBe(endedAt - startedAt);
      expect(computePegScore([event], startedAt, endedAt).pegPct).toBeNull();
      const legacy = rowToDepegEvent({ ...row, id: 8, price_coverage_json: null, last_trusted_price_at: null });
      expect(mergeDepegSeconds([legacy], startedAt, endedAt)).toBe(endedAt - startedAt);
    } finally { warn.mockRestore(); }
  });

  it("keeps absent, empty and invalid admitted coverage distinct from inferred legacy duration", () => {
    const row = { ...baseDepegRow, ended_at: 300, peak_price: 0.988, peak_peg_reference: 1, peak_quote_domain: "usd" as const, recovery_price: 1.005, recovery_peg_reference: 1.004 };
    expect(rowToDepegEvent(row)).not.toHaveProperty("admittedCoverage");
    expect(rowToDepegEvent({ ...row, admitted_coverage_json: '[{"fromSec":104,"toSec":150}]', disposition: "admitted-coverage" }))
      .toMatchObject({ peakQuoteDomain: "usd", peakPegReference: 1, recoveryPegReference: 1.004, admittedCoverage: [{ fromSec: 104, toSec: 150 }], disposition: "admitted-coverage" });
    for (const json of ["[]", '[{"fromSec":90,"toSec":110}]', '[{"fromSec":303,"toSec":301}]']) {
      expect(rowToDepegEvent({ ...row, admitted_coverage_json: json }).admittedCoverage).toEqual([]);
    }
    expect(rowToDepegEvent({ ...row, disposition: "admitted-coverage" }).admittedCoverage).toEqual([]);
    expect(rowToDepegEvent({ ...row, disposition: "unrecognized" }).admittedCoverage).toEqual([]);
  });

  it("rejects invalid producer coverage on the write path", () => {
    expect(() => serializeDepegPriceCoverage({ intervals: [[200, 100]], lastTrustedObservationAt: 200, gapStartedAt: null })).toThrow();
  });

  it("rowToDepegEvent exposes confirmation_sources and pending_reason (null-safe)", () => {
    const event = rowToDepegEvent({ ...baseDepegRow, confirmation_sources: "Pool", pending_reason: "large-cap+low-confidence" });
    expect(event.confirmationSources).toBe("Pool");
    expect(event.pendingReason).toBe("large-cap+low-confidence");
    expect(event.closeReason).toBeNull();
    const legacy = rowToDepegEvent({ ...baseDepegRow, id: 2, close_reason: undefined });
    expect(legacy.confirmationSources).toBeNull();
    expect(legacy.pendingReason).toBeNull();
    expect(legacy.closeReason).toBeNull();
  });

  it("rowToDepegEvent exposes validated close_reason values", () => {
    const event = rowToDepegEvent({ ...baseDepegRow, ended_at: 200, recovery_price: 1, close_reason: "recovered-primary" });
    expect(event.closeReason).toBe("recovered-primary");
  });

  it.each([["direction", "sideways"], ["source", "manual"], ["close_reason", "unknown"]])("rejects invalid stored %s values instead of coercing them", (field, value) => {
    expect(() => rowToDepegEvent({ ...baseDepegRow, [field]: value })).toThrow(`[depeg-helpers] Invalid ${field} "${value}" for event 1`);
  });

  it("keeps storage-only escalation columns out of rowToDepegEvent", () => {
    const event = rowToDepegEvent({ ...baseDepegRow, peak_escalated_at: 1_700_000_500, peak_escalation_anchor_bps: 450, peak_escalation_candidate_at: 1_700_000_900, peak_escalation_candidate_seen_at: 1_700_000_900 });
    for (const k of ["peakEscalatedAt", "peakEscalationAnchorBps", "peakEscalationCandidateAt", "peakEscalationCandidateSeenAt"]) expect(event).not.toHaveProperty(k);
  });

  it("persists escalation only when carry-forward is supplied to the insert", async () => {
    const event = rowToDepegEvent(baseDepegRow);
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      await buildInsertDepegEventStmt(db, { ...event, startedAt: 1_700_000_000 }).run();
      await buildInsertDepegEventStmt(db, { ...event, stablecoinId: "usdc-circle", symbol: "USDC", startedAt: 1_700_000_100 }, null, { peakEscalatedAt: 1_700_000_050, peakEscalationAnchorBps: 520 }).run();
      expect(sqlite.prepare("SELECT stablecoin_id, peak_escalated_at, peak_escalation_anchor_bps, peak_escalation_candidate_at FROM depeg_events ORDER BY id").all()).toEqual([
        { stablecoin_id: "usdt-tether", peak_escalated_at: null, peak_escalation_anchor_bps: null, peak_escalation_candidate_at: null },
        { stablecoin_id: "usdc-circle", peak_escalated_at: 1_700_000_050, peak_escalation_anchor_bps: 520, peak_escalation_candidate_at: null },
      ]);
    } finally { sqlite.close(); }
  });
});

describe("collectDexProtocolCorroborations", () => {
  const src = (protocol: string, price: number, extra: Record<string, unknown> = {}) => ({ protocol, chain: "ethereum", price, tvl: 2_000_000, updatedAt: 1, ...extra });

  it("counts DEX corroboration by source family instead of protocol labels", () => {
    const groups = collectDexProtocolCorroborations([src("curve", 0.96, { sourceFamily: "poisoned-provider" }), src("uniswap", 0.955, { sourceFamily: "poisoned-provider" }), src("balancer", 0.958, { sourceFamily: "independent-provider" })], 1, 200, "below", "confirm");
    expect(groups.map((g) => g.key).sort()).toEqual(["independent-provider", "poisoned-provider"]);
  });

  it("counts two families sharing a price-forming pool once, retaining the deeper raw price", () => {
    const pool = "ethereum:0x0000000000000000000000000000000000000001";
    const sources = ["curve", "uniswap"].map((sourceFamily, i) => src(sourceFamily, i ? 0.97996 : 0.97999, { sourceFamily, pricePoolKeys: [pool] }));
    expect(collectDexProtocolCorroborations(sources, 1, 100, "below", "confirm").map((item) => item.source.price)).toEqual([0.97996]);
  });

  it("admits recovery groups at the documented raw recovery-band boundary", () => {
    const groups = collectDexProtocolCorroborations(["curve", "uniswap-v3"].map((sourceFamily) => src(sourceFamily, 0.99503, { sourceFamily, tvl: 2_500_000 })), 1, 50, "below", "recover");
    expect(groups.map((g) => g.key).sort()).toEqual(["curve", "uniswap-v3"]);
  });

  it("does not treat source-family-free legacy protocol rows as independent", () => {
    const groups = collectDexProtocolCorroborations([src("curve", 0.96), src("uniswap", 0.955)], 1, 200, "below", "confirm");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe("unknown");
  });
});

describe("original DEX source observation admission", () => {
  const now = 1_700_000_000;
  const database = (row: Record<string, unknown>) => makeNoopD1({ prepare: () => ({ all: async () => ({ results: [row] }) }) });
  const dexRow = (overrides: Record<string, unknown>) => ({ stablecoin_id: "usdt-tether", updated_at: now, source_total_tvl: 4_000_000, dex_price_usd: 1, ...overrides });

  it.each([[null, "aggregate-clock-unavailable"], [0, "aggregate-clock-invalid"], [now + 30, "aggregate-clock-future"]] as const)("preserves rejection reason for aggregate clock %s", async (clock, reason) => {
    for (const payload of [[{ aggregateObservedAt: clock }], { aggregateObservedAt: clock, sources: [] }]) {
      const loaded = await loadDexPrices(database(dexRow({ price_sources_json: JSON.stringify(payload) })), now);
      const row = loaded.dexPriceRows.get("usdt-tether")!;
      expect(row).toMatchObject({ aggregateObservedAt: null, aggregateClockReason: reason });
      expect(getDexAggregateRejectionReason(row, now, "depeg")).toBe(reason);
      expect(isAffirmativeDexPriceRow(row, now, "depeg")).toBe(false);
      expect(loaded.dexPriceSources.size).toBe(0);
    }
  });
  it("preserves clocked Curve NAV pricePayload in loadDexPrices so veto lanes reject stale-mark rows at >=4500s", async () => {
    const stalePayload = makeClockedCurveNavPayload({ poolRatioObservedAt: now - 120, quoteMarkObservedAt: now - DEX_FRESHNESS_SEC, captureEvaluatedAtSec: now - 60, quotePublishedAtSec: now - 60 });
    const loaded = await loadDexPrices(database(dexRow({ stablecoin_id: "stusds-sky", updated_at: now - 60, source_total_tvl: 2_500_000, dex_price_usd: 1.07, price_sources_json: JSON.stringify(stalePayload) })), now);
    const row = loaded.dexPriceRows.get("stusds-sky")!;
    expect(row.pricePayload).toBeDefined();
    expect(isTrustedDexPriceRow(row, now, "depeg")).toBe(false);
    expect(isAffirmativeDexPriceRow(row, now, "depeg")).toBe(false);
    expect(getDexAggregateRejectionReason(row, now, "depeg")).toBe("aggregate-clock-stale");
    expect(loaded.dexPriceSources.has("stusds-sky")).toBe(false);
  });
  it.each(["confirm", "recover"] as const)("admits %s groups using their original clock, never a compatibility clock", async (mode) => {
    const observedAt = now - 60, price = mode === "confirm" ? 0.98 : 1;
    const sources = ["curve", "uniswap"].map((protocol) => ({ protocol, sourceFamily: protocol, chain: "ethereum", price, tvl: 2_000_000, observedAt, aggregateObservedAt: observedAt, updatedAt: now + 100 }));
    const loaded = await loadDexPrices(database(dexRow({ dex_price_usd: price, source_pool_count: 2, deviation_from_primary_bps: 0, price_sources_json: JSON.stringify(sources) })), now);
    const admitted = loaded.dexPriceSources.get("usdt-tether");
    expect(admitted?.map((s) => s.updatedAt)).toEqual([observedAt, observedAt]);
    expect(collectDexProtocolCorroborations(admitted, 1, 100, "below", mode)).toHaveLength(2);
  });
  it.each(["confirm", "recover"] as const)("admits %s at original-clock boundaries despite an expired run-start row", async (mode) => {
    const observedAt = now - 35 * 60, aggregateObservedAt = now - 75 * 60, price = mode === "confirm" ? 0.98 : 1;
    const sources = ["curve", "uniswap"].map((protocol) => ({ protocol, sourceFamily: protocol, chain: "ethereum", price, tvl: 2_000_000, observedAt, aggregateObservedAt, updatedAt: now }));
    const telemetry = { staleRows: [], malformedRows: [] };
    const loaded = await loadDexPrices(database(dexRow({ dex_price_usd: price, source_pool_count: 2, deviation_from_primary_bps: 0, updated_at: observedAt - 1, price_sources_json: JSON.stringify(sources) })), now, 35 * 60, telemetry);
    expect(telemetry.staleRows).toEqual([{ stablecoinId: "usdt-tether", updatedAt: observedAt - 1, ageSec: 35 * 60 + 1, maxAgeSec: 35 * 60 }]);
    expect(collectDexProtocolCorroborations(loaded.dexPriceSources.get("usdt-tether"), 1, 100, "below", mode)).toHaveLength(2);
    expect(loaded.dexPriceRows.get("usdt-tether")?.updated_at).toBe(observedAt - 1);
    expect(loaded.dexPriceRows.get("usdt-tether")?.aggregateObservedAt).toBe(aggregateObservedAt);
  });
  it.each([60, 21_600, null])("retains aggregate clock %s without surviving protocol lanes", async (age) => {
    const clock = age == null ? null : now - age;
    const loaded = await loadDexPrices(database(dexRow({ price_sources_json: JSON.stringify([0, 1].map((i) => ({ observedAt: now - 21_600, aggregateObservedAt: clock == null ? undefined : clock + i }))) })), now);
    expect(loaded.dexPriceRows.get("usdt-tether")?.aggregateObservedAt).toBe(clock);
    expect(loaded.dexPriceSources.size).toBe(0);
  });
});

describe("DEX source element admission", () => {
  it("quarantines a source list with a null element and still loads other assets", async () => {
    const now = 1_700_000_000, observedAt = now - 30;
    const validSources = ["curve", "uniswap"].map((protocol) => ({ protocol, chain: "ethereum", price: 1, tvl: 2_000_000, observedAt, aggregateObservedAt: observedAt }));
    const row = (stablecoin_id: string, price_sources_json: string) => ({ stablecoin_id, dex_price_usd: 1, source_total_tvl: 4_000_000, source_pool_count: 2, deviation_from_primary_bps: 0, updated_at: now, price_sources_json });
    const db = makeNoopD1({ prepare: () => ({ all: async () => ({ results: [row("usdt-tether", "[null]"), row("usdc-circle", JSON.stringify(validSources))] }) }) });
    const telemetry = createDexPriceSourceLoadTelemetry();
    const loaded = await loadDexPrices(db, now, 35 * 60, telemetry);
    expect([...loaded.dexPriceRows.keys()].sort()).toEqual(["usdc-circle", "usdt-tether"]);
    expect(loaded.dexPriceSources.get("usdt-tether")).toBeUndefined();
    expect(loaded.dexPriceSources.get("usdc-circle")).toHaveLength(2);
    expect(telemetry.malformedRows).toEqual([{ stablecoinId: "usdt-tether", updatedAt: now, reason: "invalid-shape" }]);
  });
});

describe("pending reason helpers", () => {
  it("parsePendingReason round-trips composite strings", () => {
    const parsed = parsePendingReason("large-cap+low-confidence");
    expect(parsed.has("large-cap")).toBe(true);
    expect(parsed.has("low-confidence")).toBe(true);
    expect(parsePendingReason(null).size).toBe(0);
    expect(parsePendingReason("garbage").size).toBe(0);
  });

  it("isExtremeMovePending detects composite reasons", () => {
    expect(isExtremeMovePending("extreme-move")).toBe(true);
    expect(isExtremeMovePending("extreme-move+large-cap")).toBe(true);
    expect(isExtremeMovePending("large-cap+low-confidence")).toBe(false);
    expect(isExtremeMovePending(null)).toBe(false);
  });
});

describe("normalizePendingDepegRow", () => {
  it("falls back cleanly for legacy rows without additive state columns", () => {
    const normalized = normalizePendingDepegRow({
      id: 1, stablecoin_id: "usdt-tether", symbol: "USDT", peg_type: "peggedUSD", direction: "below",
      first_seen_bps: -220, first_seen_at: 1_700_000_000, first_price: 0.978,
      last_seen_bps: null, last_seen_at: null, last_price: null, peak_seen_bps: null, peak_price: null,
      peg_reference: 1, reason: "large-cap", updated_at: null,
    });
    expect(normalized).toMatchObject({ direction: "below", firstSeenBps: -220, firstSeenAt: 1_700_000_000, firstPrice: 0.978, lastSeenBps: -220, lastSeenAt: 1_700_000_000, lastPrice: 0.978, peakSeenBps: -220, peakPrice: 0.978 });
  });
});

describe("buildUpsertPendingDepegStmt", () => {
  it("withholds a pending peak reference after an old writer changes the price and FX basis", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    await buildUpsertPendingDepegStmt(db, { stablecoinId: "eurc-circle", symbol: "EURC", pegType: "peggedEUR", direction: "below", bps: -200, seenAt: 1_700_000_000, price: 1.078, pegReference: 1.10, reason: "confirmation-window" }).run();
    const read = () => normalizePendingDepegRow(sqlite.prepare("SELECT * FROM depeg_pending").get() as unknown as PendingDepegRow);
    expect(read().peakPegReference).toBe(1.10);
    sqlite.prepare("UPDATE depeg_pending SET peak_price = ?, peak_seen_bps = -400").run(1.12 * 0.96);
    expect(read().peakPegReference).toBeNull();
    sqlite.close();
  });

  const upsertPending = (db: D1Database, overrides: Partial<PendingDepegUpsertParams>) =>
    buildUpsertPendingDepegStmt(db, { stablecoinId: "usdt-tether", symbol: "USDT", pegType: "peggedUSD", direction: "below", bps: -200, seenAt: 1_700_000_000, price: 0.98, pegReference: 1, reason: "large-cap", ...overrides }).run();

  it("refreshes a same-direction pending row at a deeper raw price with equal rounded peak bps", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    await upsertPending(db, { rawBps: -200.00000000000017 });
    await upsertPending(db, { bps: -350, rawBps: -350.01, seenAt: 1_700_000_899, price: 0.964999 });
    sqlite.exec("UPDATE depeg_pending SET first_seen_bps = -200.5, last_seen_bps = -350.01, peak_seen_bps = -350.01");
    expect(normalizePendingDepegRow(sqlite.prepare("SELECT * FROM depeg_pending").get() as unknown as PendingDepegRow)).toMatchObject({ firstSeenBps: -200, lastSeenBps: -350, peakSeenBps: -350 });
    await upsertPending(db, { bps: -350, rawBps: -350.02, seenAt: 1_700_000_900, price: 0.964998 });
    expect(sqlite.prepare("SELECT * FROM depeg_pending").get()).toMatchObject({ direction: "below", first_seen_bps: -200, first_seen_at: 1_700_000_000, first_price: 0.98, last_seen_bps: -350, last_seen_at: 1_700_000_900, last_price: 0.964998, peak_seen_bps: -350, peak_price: 0.964998 });
    sqlite.close();
  });

  it("keeps the pending onset through the gap tolerance and resets it beyond the tolerance", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    await upsertPending(db, {});
    await upsertPending(db, { seenAt: 1_700_000_900, bps: -350, price: 0.965 });
    const tol = DEPEG_MAX_CONTINUOUS_OBSERVATION_GAP_SEC, withinA = 1_700_000_900 + tol - 1, withinB = withinA + tol, afterGapAt = withinB + tol + 1;
    for (const seenAt of [withinA, withinB]) await upsertPending(db, { bps: -300, seenAt, price: 0.97 });
    expect(sqlite.prepare("SELECT first_seen_at, last_seen_at FROM depeg_pending WHERE stablecoin_id = ?").get("usdt-tether")).toEqual({ first_seen_at: 1_700_000_000, last_seen_at: withinB });
    await upsertPending(db, { bps: -280, seenAt: afterGapAt, price: 0.972 });
    expect(sqlite.prepare("SELECT first_seen_at, last_seen_at, peak_seen_bps FROM depeg_pending WHERE stablecoin_id = ?").get("usdt-tether")).toEqual({ first_seen_at: afterGapAt, last_seen_at: afterGapAt, peak_seen_bps: -280 });
    sqlite.close();
  });

  it("resets the pending onset and peak after an opposite-direction observation", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    await upsertPending(db, {});
    const flippedAt = 1_700_000_001;
    await upsertPending(db, { direction: "above", bps: 180, seenAt: flippedAt, price: 1.018, reason: "low-confidence" });
    expect(sqlite.prepare("SELECT * FROM depeg_pending").get()).toMatchObject({ direction: "above", first_seen_bps: 180, first_seen_at: flippedAt, first_price: 1.018, last_seen_bps: 180, last_seen_at: flippedAt, last_price: 1.018, peak_seen_bps: 180, peak_price: 1.018, reason: "low-confidence" });
    sqlite.close();
  });

  it("resets same-direction candidates when their quote domain changes in either direction", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    const observations = [
      { price: 0.0125104, pegReference: 0.012274, bps: 193, reason: "confirmation-window" },
      { price: 1.01847, pegReference: 1, bps: 185, reason: "confirmation-window+native-origin" },
      { price: 0.01252, pegReference: 0.012274, bps: 200, reason: "confirmation-window" },
    ];
    try {
      for (const [index, o] of observations.entries()) {
        const seenAt = 1_700_000_000 + index * 900;
        await buildUpsertPendingDepegStmt(db, { stablecoinId: "a7a5-old-vector", symbol: "A7A5", pegType: "peggedRUB", direction: "above", seenAt, ...o }).run();
        expect(sqlite.prepare("SELECT * FROM depeg_pending WHERE stablecoin_id = ?").get("a7a5-old-vector"))
          .toMatchObject({ first_seen_at: seenAt, first_seen_bps: o.bps, first_price: o.price, last_price: o.price, peak_seen_bps: o.bps, peak_price: o.price, peg_reference: o.pegReference, reason: o.reason });
      }
    } finally { sqlite.close(); }
  });
  it("resets native candidates when their fiat currency identity changes", async () => {
    const { sqlite, db } = createLatestSchemaSqlite();
    try {
      const initial = { stablecoinId: "changing-peg", symbol: "PEG", pegType: "peggedREAL", direction: "below" as const, bps: -500, seenAt: 1_700_000_000, price: 0.95, pegReference: 1, reason: "confirmation-window+native-origin" };
      await buildUpsertPendingDepegStmt(db, initial).run();
      await buildUpsertPendingDepegStmt(db, { ...initial, pegType: "peggedEUR", bps: -200, price: 0.98, seenAt: initial.seenAt + 900 }).run();
      expect(sqlite.prepare("SELECT peg_type, first_seen_at, first_price, peak_seen_bps, peak_price FROM depeg_pending").get())
        .toEqual({ peg_type: "peggedEUR", first_seen_at: initial.seenAt + 900, first_price: 0.98, peak_seen_bps: -200, peak_price: 0.98 });
    } finally { sqlite.close(); }
  });
});

const fixtures = createLatestSchemaFixtureTracker();

const NOW = 1_775_900_000;

function censusJson(): string {
  return JSON.stringify({
    scope: "psi-non-nav-before-supply-floor",
    evaluatedAt: NOW - 4_500,
    eligibleCount: 100,
    observedCount: 98,
    unavailableCount: 2,
    belowFloorCount: 0,
    reasonCounts: { "asset-absent": 2 },
  });
}

describe("depeg ledger clock", () => {
  afterEach(() => {
    fixtures.closeAll();
  });

  it("keeps the newest completed census visible past the recent-run read window", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(
      `INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata)
       VALUES ('sync-stablecoins', ?, 1000, 'ok', 0, ?)`,
    );
    for (let run = 1; run <= 4; run++) {
      insert.run(
        NOW - run * 900,
        JSON.stringify({
          capabilities: { depegPipeline: false },
          quality: { depegObservationUnavailableReason: "depeg-detection-held" },
        }),
      );
    }
    const completedAt = NOW - 5 * 900;
    insert.run(
      completedAt,
      JSON.stringify({
        capabilities: { depegPipeline: true },
        quality: { depegObservation: JSON.parse(censusJson()) },
      }),
    );

    expect(latestDepegLedgerRun(await loadDepegCensusRuns(db))).toBeNull();
    expect(await loadLatestDepegLedgerRunAt(db)).toBe(completedAt);
  });

  it("ignores completed runs whose census is absent or malformed", async () => {
    const { db, sqlite } = fixtures.open();
    const insert = sqlite.prepare(
      `INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata)
       VALUES ('sync-stablecoins', ?, 1000, 'ok', 0, ?)`,
    );
    insert.run(
      NOW - 60,
      JSON.stringify({ capabilities: { depegPipeline: true }, quality: { depegObservation: null } }),
    );
    insert.run(
      NOW - 900,
      JSON.stringify({ capabilities: { depegPipeline: true }, quality: { depegObservation: { scope: "wrong" } } }),
    );
    const completedAt = NOW - 1_800;
    insert.run(
      completedAt,
      JSON.stringify({
        capabilities: { depegPipeline: true },
        quality: { depegObservation: JSON.parse(censusJson()) },
      }),
    );

    expect(await loadLatestDepegLedgerRunAt(db)).toBe(completedAt);
  });
});

interface Fixture {
  sqlite: DatabaseSync;
  db: D1Database;
}
const firstIncident = `ddr2:${"a".repeat(32)}`;
const aliasIncident = `ddr2:${"b".repeat(32)}`;

function insertEvent({ sqlite }: Fixture, id: number, stablecoinId = "usdt-tether", endedAt: number | null = null) {
  sqlite.prepare(`INSERT INTO depeg_events
    (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peg_reference)
    VALUES (?, ?, 'USDT', 'peggedUSD', 'below', 200, ?, ?, 0.98, 1)`)
    .run(id, stablecoinId, 1_700_000_000 + id, endedAt);
}

function insertProvenance({ sqlite }: Fixture, eventId: number, auditVerdict: string | null) {
  sqlite.prepare(`INSERT INTO depeg_event_provenance
    (event_id, source_kind, audit_verdict, created_at, updated_at)
    VALUES (?, 'live', ?, 1700000000, 1700000000)`).run(eventId, auditVerdict);
}

function insertLink({ sqlite }: Fixture, incidentKey: string, eventId: number) {
  sqlite.prepare(`INSERT INTO depeg_resolver_incident_event_links (incident_key, event_id, relation, linked_at)
    VALUES (?, ?, 'observed', 1700000100)`).run(incidentKey, eventId);
}

function insertIncident(fixture: Fixture, incidentKey: string, eventId: number) {
  insertLink(fixture, incidentKey, eventId);
  fixture.sqlite.prepare(`INSERT INTO depeg_resolver_incidents
    (incident_key, stablecoin_id, peg_currency, direction, first_event_id, current_event_id,
     first_started_at, current_started_at, first_observed_peak_bucket_bps, source_fingerprint, created_at, updated_at)
    VALUES (?, 'usdt-tether', 'USD', 'below', ?, ?, ?, ?, 200, ?, 1700000100, 1700000100)`)
    .run(incidentKey, eventId, eventId, 1_700_000_000 + eventId, 1_700_000_000 + eventId, "a".repeat(64));
}

async function readCount({ db }: Fixture, stablecoinId: string | null = null, active = false) {
  const results = await db.batch<{ total: number }>(prepareDepegEventsCountStatements(db, stablecoinId, active));
  return results[1]!.results[0]!.total;
}

function cacheRow({ sqlite }: Fixture) {
  return sqlite.prepare("SELECT value, updated_at FROM cache WHERE key = ?").get(DEPEG_EVENTS_COUNT_CACHE_KEY);
}

async function expectLegacyCounts(fixture: Fixture) {
  for (const stablecoinId of [null, "usdt-tether", "usdc-circle", "absent"]) {
    for (const active of [false, true]) {
      const conditions = [EXCLUDE_SUPERSEDED_ACTIVE_INCIDENT_EVENTS_SQL];
      if (stablecoinId) conditions.push("stablecoin_id = ?");
      if (active) conditions.push("ended_at IS NULL");
      const expected = fixture.sqlite.prepare(`SELECT COUNT(*) AS total FROM depeg_events_with_provenance
        WHERE ${conditions.join(" AND ")}`)
        .get(...(stablecoinId ? [stablecoinId] : [])) as { total: number };
      expect(await readCount(fixture, stablecoinId, active)).toBe(expected.total);
    }
  }
}

async function expectInvalidation(fixture: Fixture, mutate: () => void) {
  await readCount(fixture);
  expect(cacheRow(fixture)).toBeDefined();
  mutate();
  expect(cacheRow(fixture)).toBeUndefined();
  await expectLegacyCounts(fixture);
}

describe("depeg event count publication cache", () => {
  afterEach(() => fixtures.closeAll());

  it("matches uncached global/stablecoin/active totals and reuses one summary across pages", async () => {
    const fixture = fixtures.open();
    insertEvent(fixture, 1);
    insertEvent(fixture, 2, "usdt-tether", 1_700_000_020);
    insertEvent(fixture, 3, "usdc-circle");
    await expectLegacyCounts(fixture);
    const cached = cacheRow(fixture);
    // A hit must not replace/rewrite its generation; the outer NOT EXISTS gate
    // prevents evaluating the grouped-history aggregate on this path.
    fixture.sqlite.exec(`CREATE TRIGGER reject_count_cache_rewrite BEFORE INSERT ON cache
      WHEN NEW.key = 'depeg-events:counts:v1'
      BEGIN SELECT RAISE(ABORT, 'count cache was rewritten'); END;`);
    for (const query of ["limit=1", "stablecoin=usdt-tether&active=true", "offset=1&limit=1"]) {
      const response = await handleDepegEvents(fixture.db, new URL(`https://x/api/depeg-events?${query}`));
      expect(response.status).toBe(200);
      const body = await response.json() as { total: number; totalExact: boolean };
      expect(body.total).toBe(query.includes("stablecoin=") ? 1 : 3);
      expect(body.totalExact).toBe(true);
      expect(cacheRow(fixture)).toEqual(cached);
    }
  });

  it("counts every pageable verdict, including disputed and false-positive provenance", async () => {
    const fixture = fixtures.open();
    for (const id of [1, 2, 3, 4, 5]) insertEvent(fixture, id);
    insertProvenance(fixture, 1, "disputed");
    insertProvenance(fixture, 2, "false_positive");
    insertProvenance(fixture, 3, "confirmed");
    insertProvenance(fixture, 4, null);
    // Pre-vocabulary legacy rows are not rewritten; an unknown non-null verdict
    // makes no claim and keeps counting (R2).
    fixture.sqlite.exec("DROP TRIGGER trg_depeg_provenance_audit_verdict_insert_guard");
    insertProvenance(fixture, 5, "legacy_unknown");
    await expectLegacyCounts(fixture);
    expect(await readCount(fixture)).toBe(5);
    expect(await readCount(fixture, "usdt-tether")).toBe(5);
    expect(await readCount(fixture, "usdt-tether", true)).toBe(5);
  });

  it("keeps cached page membership unchanged after a verdict becomes disputed", async () => {
    const fixture = fixtures.open();
    insertEvent(fixture, 1);
    insertEvent(fixture, 2);
    insertProvenance(fixture, 2, "confirmed");
    expect(await readCount(fixture)).toBe(2);
    const cached = cacheRow(fixture);
    expect(cached).toBeDefined();
    fixture.sqlite.prepare("UPDATE depeg_event_provenance SET audit_verdict = 'disputed' WHERE event_id = 2").run();
    // Verdicts change neither page membership nor the cached total.
    expect(cacheRow(fixture)).toEqual(cached);
    expect(await readCount(fixture)).toBe(2);
    expect(await readCount(fixture, "usdt-tether")).toBe(2);
  });

  it("keeps an empty publication exact and invalidates on new events, closure, reclassification and deletes", async () => {
    const fixture = fixtures.open();
    expect(await readCount(fixture)).toBe(0);
    await expectInvalidation(fixture, () => insertEvent(fixture, 1));
    expect(await readCount(fixture)).toBe(1);
    await expectInvalidation(fixture, () => fixture.sqlite.exec("UPDATE depeg_events SET ended_at = 1700000200 WHERE id = 1"));
    await expectInvalidation(fixture, () => fixture.sqlite.exec("UPDATE depeg_events SET ended_at = NULL WHERE id = 1"));
    await expectInvalidation(fixture, () => fixture.sqlite.exec("UPDATE depeg_events SET stablecoin_id = 'usdc-circle' WHERE id = 1"));
    await expectInvalidation(fixture, () => fixture.sqlite.exec("UPDATE depeg_events SET id = 5 WHERE id = 1"));
    await expectInvalidation(fixture, () => fixture.sqlite.exec("DELETE FROM depeg_events WHERE id = 5"));
    expect(await readCount(fixture)).toBe(0);
  });

  it("does not invalidate on peak observations or closed-to-closed timestamp corrections", async () => {
    const fixture = fixtures.open();
    insertEvent(fixture, 1, "usdt-tether", 1_700_000_020);
    await readCount(fixture);
    const cached = cacheRow(fixture);
    fixture.sqlite.exec("UPDATE depeg_events SET peak_deviation_bps = 300, ended_at = 1700000300 WHERE id = 1");
    expect(cacheRow(fixture)).toEqual(cached);
    await expectLegacyCounts(fixture);
  });

  it("invalidates on incident insert/delete, linked repairs, current pointers and supersession", async () => {
    const fixture = fixtures.open();
    for (const id of [1, 2, 3]) insertEvent(fixture, id);
    insertLink(fixture, firstIncident, 1);
    await expectInvalidation(fixture, () => fixture.sqlite.prepare(`INSERT INTO depeg_resolver_incidents
      (incident_key, stablecoin_id, peg_currency, direction, first_event_id, current_event_id,
       first_started_at, current_started_at, first_observed_peak_bucket_bps, source_fingerprint, created_at, updated_at)
      VALUES (?, 'usdt-tether', 'USD', 'below', 1, 1, 1700000001, 1700000001, 200, ?, 1700000100, 1700000100)`)
      .run(firstIncident, "a".repeat(64)));
    await expectInvalidation(fixture, () => insertLink(fixture, firstIncident, 2));
    expect(await readCount(fixture)).toBe(2);
    await expectInvalidation(fixture, () => fixture.sqlite.prepare(`UPDATE depeg_resolver_incidents
      SET current_event_id = 2, current_started_at = 1700000002 WHERE incident_key = ?`).run(firstIncident));
    fixture.sqlite.exec("UPDATE depeg_events SET started_at = 1700001000 WHERE id = 2");
    const response = await handleDepegEvents(fixture.db, new URL("https://x/api/depeg-events?limit=1"));
    const body = await response.json() as { events: Array<{ id: number }>; total: number; nextCursor: string };
    expect(body.total).toBe(2);
    expect(body.events.map((event) => event.id)).toEqual([3]);
    const continuation = await handleDepegEvents(fixture.db, new URL(`https://x/api/depeg-events?limit=1&cursor=${body.nextCursor}`));
    expect(await continuation.json()).toMatchObject({
      total: 2, events: [{ id: 2, startedAt: 1_700_000_001, constituentEventCount: 2 }], nextCursor: null,
    });
    insertIncident(fixture, aliasIncident, 3);
    await expectInvalidation(fixture, () => fixture.sqlite.prepare(`UPDATE depeg_resolver_incidents
      SET incident_state = 'superseded', superseded_by_incident_key = ? WHERE incident_key = ?`)
      .run(firstIncident, aliasIncident));
    await expectInvalidation(fixture, () => fixture.sqlite.prepare(`UPDATE depeg_resolver_incidents
      SET superseded_by_incident_key = NULL WHERE incident_key = ?`).run(aliasIncident));
    await expectInvalidation(fixture, () => fixture.sqlite.prepare(`UPDATE depeg_resolver_incidents
      SET incident_state = 'merged' WHERE incident_key = ?`).run(firstIncident));
    await expectInvalidation(fixture, () => fixture.sqlite.prepare(
      "DELETE FROM depeg_resolver_incidents WHERE incident_key = ?",
    ).run(aliasIncident));
  });

  it("preserves cache on rolled-back writes and retains append-only link guards", async () => {
    const fixture = fixtures.open();
    insertEvent(fixture, 1);
    insertIncident(fixture, firstIncident, 1);
    await readCount(fixture);
    const cached = cacheRow(fixture);
    fixture.sqlite.exec("BEGIN");
    insertEvent(fixture, 2);
    expect(cacheRow(fixture)).toBeUndefined();
    fixture.sqlite.exec("ROLLBACK");
    expect(cacheRow(fixture)).toEqual(cached);
    expect(() => fixture.sqlite.exec("DELETE FROM depeg_resolver_incident_event_links")).toThrow("append-only");
    expect(() => fixture.sqlite.exec("UPDATE depeg_resolver_incident_event_links SET event_id = 2")).toThrow("append-only");
    expect(cacheRow(fixture)).toEqual(cached);
  });
});

const DEX_PRICE_NOW = 1_700_000_000;
const MAX_AGE = 2_100;
const aggregate = (id: string, updatedAt = DEX_PRICE_NOW): DexPriceRow => ({
  stablecoin_id: id,
  dex_price_usd: 0.98,
  deviation_from_primary_bps: -200,
  source_pool_count: 2,
  source_total_tvl: 1_300_000,
  updated_at: updatedAt,
});
const source = (updatedAt?: number) => ({
  protocol: "fluid", sourceFamily: "fluid", chain: "ethereum", price: 0.98, tvl: 500_000,
  aggregateObservedAt: DEX_PRICE_NOW,
  ...(updatedAt === undefined ? {} : { observedAt: updatedAt, updatedAt }),
});
function database(rows: Array<DexPriceRow & { price_sources_json: string | null }>) {
  const all = vi.fn(async () => ({ results: rows }));
  const db = makeNoopD1({ prepare: vi.fn(() => ({ all })) });
  return { db, all };
}

describe("loadDexPrices", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("loads both existing map shapes from one union SELECT", async () => {
    const row = aggregate("usdc");
    const sources = [source(DEX_PRICE_NOW), { ...source(DEX_PRICE_NOW), protocol: "balancer", sourceFamily: "balancer" }];
    const { db, all } = database([{ ...row, price_sources_json: JSON.stringify(sources) }]);
    const result = await loadDexPrices(db, DEX_PRICE_NOW);
    expect(result.dexPriceRows).toEqual(new Map([["usdc", { ...row, aggregateObservedAt: DEX_PRICE_NOW }]]));
    expect(result.dexPriceSources).toEqual(new Map([["usdc", sources.map((entry) => ({ ...entry, updatedAt: DEX_PRICE_NOW }))]]));
    expect(db.prepare).toHaveBeenCalledOnce();
    expect(db.prepare).toHaveBeenCalledWith("SELECT stablecoin_id, dex_price_usd, deviation_from_primary_bps, source_pool_count, source_total_tvl, updated_at, price_sources_json FROM dex_prices");
    expect(all).toHaveBeenCalledOnce();
  });

  it("rejects six-hour source clocks even when the aggregate and compatibility clocks are fresh", async () => {
    const clocked = { ...source(DEX_PRICE_NOW), observedAt: DEX_PRICE_NOW - 6 * 3600 };
    const { db } = database([{ ...aggregate("usdc"), price_sources_json: JSON.stringify([clocked]) }]);
    const result = await loadDexPrices(db, DEX_PRICE_NOW);
    expect(result.dexPriceRows.get("usdc")).toEqual({ ...aggregate("usdc"), aggregateObservedAt: DEX_PRICE_NOW });
    expect(result.dexPriceSources.has("usdc")).toBe(false);
  });

  it.each([[DEX_PRICE_NOW - 60, DEX_PRICE_NOW - 120], [DEX_PRICE_NOW - 21_600, DEX_PRICE_NOW - 60]])(
    "retains oldest aggregate clock before rejecting stale protocol lanes: %s, %s", async (a, b) => {
      const { db } = database([{ ...aggregate("usdc"), price_sources_json: JSON.stringify([a, b].map((aggregateObservedAt) => ({
        ...source(DEX_PRICE_NOW - MAX_AGE - 1), aggregateObservedAt,
      }))) }]);
      const result = await loadDexPrices(db, DEX_PRICE_NOW);
      expect(result.dexPriceRows.get("usdc")?.aggregateObservedAt).toBe(Math.min(a, b));
      expect(result.dexPriceSources.size).toBe(0);
    },
  );

  it("requires original source and aggregate clocks instead of legacy publication fallbacks", async () => {
    const { db } = database([{ ...aggregate("usdc"), price_sources_json: JSON.stringify([
      source(), { ...source(), updatedAt: DEX_PRICE_NOW },
      { ...source(DEX_PRICE_NOW), aggregateObservedAt: undefined },
      { ...source(DEX_PRICE_NOW), aggregateObservedAt: DEX_PRICE_NOW - 6 * 3600 },
    ]) }]);
    const result = await loadDexPrices(db, DEX_PRICE_NOW);
    expect(result.dexPriceSources.size).toBe(0);
  });

  it("uses the separate source and aggregate budgets at their inclusive boundaries", async () => {
    const clocked = { ...source(DEX_PRICE_NOW - MAX_AGE), aggregateObservedAt: DEX_PRICE_NOW - 4_500 };
    const { db } = database([{ ...aggregate("usdc"), price_sources_json: JSON.stringify([
      clocked, { ...clocked, aggregateObservedAt: DEX_PRICE_NOW - 4_501 },
      { ...clocked, aggregateObservedAt: DEX_PRICE_NOW + 1 },
    ]) }]);
    expect((await loadDexPrices(db, DEX_PRICE_NOW)).dexPriceSources.get("usdc")).toEqual([clocked]);
  });

  it("returns both empty maps only for a missing table", async () => {
    const all = vi.fn().mockRejectedValue(new Error("no such table: dex_prices"));
    const db = makeNoopD1({ prepare: vi.fn(() => ({ all })) });
    await expect(loadDexPrices(db, DEX_PRICE_NOW)).resolves.toEqual({ dexPriceRows: new Map(), dexPriceSources: new Map() });
    expect(all).toHaveBeenCalledOnce();
  });

  it("logs and rethrows unexpected D1 failures unchanged", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("D1 storage operation unavailable");
    const db = makeNoopD1({ prepare: vi.fn(() => ({ all: vi.fn().mockRejectedValue(failure) })) });
    await expect(loadDexPrices(db, DEX_PRICE_NOW)).rejects.toBe(failure);
    expect(errorSpy).toHaveBeenCalled();
  });

  it("excludes NULL source JSON before freshness and decode telemetry without dropping aggregate rows", async () => {
    const { db } = database([{ ...aggregate("usdc", DEX_PRICE_NOW - MAX_AGE - 1), price_sources_json: null }]);
    const telemetry = createDexPriceSourceLoadTelemetry();
    const result = await loadDexPrices(db, DEX_PRICE_NOW, MAX_AGE, telemetry);
    expect(result.dexPriceRows).toEqual(new Map([["usdc", { ...aggregate("usdc", DEX_PRICE_NOW - MAX_AGE - 1), aggregateObservedAt: null }]]));
    expect(result.dexPriceSources.size).toBe(0);
    expect(telemetry).toEqual({ staleRows: [], malformedRows: [] });
  });

  it("logs malformed JSON and invalid shapes while preserving aggregate rows", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db } = database([
      { ...aggregate("parse", DEX_PRICE_NOW - MAX_AGE - 1), price_sources_json: "{bad-json" },
      { ...aggregate("shape"), price_sources_json: "{}" },
      { ...aggregate("empty"), price_sources_json: "[]" },
    ]);
    const telemetry = createDexPriceSourceLoadTelemetry();
    const result = await loadDexPrices(db, DEX_PRICE_NOW, MAX_AGE, telemetry);
    expect([...result.dexPriceRows.values()].map((row) => row.aggregateObservedAt)).toEqual([null, null, null]);
    expect(result.dexPriceRows.size).toBe(3);
    expect(result.dexPriceSources.size).toBe(0);
    expect(telemetry.malformedRows).toEqual([
      { stablecoinId: "parse", updatedAt: DEX_PRICE_NOW - MAX_AGE - 1, reason: "json-parse-failed" },
      { stablecoinId: "shape", updatedAt: DEX_PRICE_NOW, reason: "invalid-shape" },
    ]);
    expect(telemetry.staleRows).toEqual([{
      stablecoinId: "parse", updatedAt: DEX_PRICE_NOW - MAX_AGE - 1, ageSec: MAX_AGE + 1, maxAgeSec: MAX_AGE,
    }]);
    expect(warnSpy.mock.calls.filter(([message]) => String(message).includes("owner=depeg-helpers")
      && String(message).includes("context=dex_prices.price_sources_json"))).toHaveLength(2);
  });

  it("uses the explicit pre-await source clock and reports row age without skipping decode", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(DEX_PRICE_NOW * 1000);
    const boundary = DEX_PRICE_NOW - MAX_AGE;
    const rows = [
      { ...aggregate("boundary", boundary), price_sources_json: JSON.stringify([source(boundary), source(), source(0), source(-1), source(DEX_PRICE_NOW - MAX_AGE - 1), source(DEX_PRICE_NOW + 1)]) },
      { ...aggregate("stale", boundary - 1), price_sources_json: JSON.stringify([source(boundary)]) },
      { ...aggregate("future-row", DEX_PRICE_NOW + 1), price_sources_json: JSON.stringify([source(), source(DEX_PRICE_NOW)]) },
    ];
    const { db, all } = database(rows);
    all.mockImplementation(async () => {
      clock.mockReturnValue((DEX_PRICE_NOW + 60) * 1000);
      return { results: rows };
    });
    const telemetry = createDexPriceSourceLoadTelemetry();
    const result = await loadDexPrices(db, DEX_PRICE_NOW, MAX_AGE, telemetry);
    expect(result.dexPriceRows.size).toBe(3);
    expect(result.dexPriceSources.get("boundary")).toEqual([source(boundary)]);
    expect(result.dexPriceSources.get("stale")).toEqual([source(boundary)]);
    expect(result.dexPriceSources.get("future-row")).toEqual([source(DEX_PRICE_NOW)]);
    expect(telemetry).toEqual({
      staleRows: [{ stablecoinId: "stale", updatedAt: boundary - 1, ageSec: MAX_AGE + 1, maxAgeSec: MAX_AGE }],
      malformedRows: [],
    });
    expect(clock).not.toHaveBeenCalled();
  });
});
