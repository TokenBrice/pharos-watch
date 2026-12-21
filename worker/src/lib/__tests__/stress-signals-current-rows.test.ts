import { describe, expect, it, vi } from "vitest";
import { mockD1 as createMockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import { aggregateFlowCacheKey } from "../mint-burn-flow-cache-keys";
import { persistDewsResults } from "../dews/persistence";
import { computeDEWS } from "../dews";
import { makeDewsInput } from "./dews.test-support";
import { loadPreviousStressSignalCurrentRows as loadPrev, loadStressSignalCurrentRowForCoin as loadCoin, loadStressSignalCurrentRows as loadAll, loadPublishedStressSignalGeneration as loadGen, loadTelegramDewsCurrentRows as loadTg, type StressSignalCurrentRow } from "../stress-signals-current-rows";
import { buildDewsStablecoinIdsDigest as idsDigest } from "../dews-publication-pointer";
import { loadDewsSourceState } from "../dews/source-state";
import { computeAndStoreDEWS } from "../dews/service";

const nowSec = 1_778_400_000, at = nowSec - 60;
const sigJson = JSON.stringify({ supply: { value: 10, available: true } });
const ptr = (updatedAt: number, ids?: readonly string[], ov: Record<string, unknown> = {}) => ({
  key: "dews:published-generation", updated_at: updatedAt,
  value: JSON.stringify({ updatedAt, source: "compute-dews", publishStatus: "published", ...(ids === undefined ? {} : { coverageVersion: 2, expectedRowCount: ids.length, stablecoinIdsDigest: idsDigest(ids) }), ...ov }),
});
const row = (id: string, computed_at: number, score = 10): StressSignalCurrentRow & Record<string, unknown> => ({ stablecoin_id: id, score, band: "CALM", signals_json: sigJson, computed_at });
const mockD1 = (tables: MockTableConfig[]) => createMockD1(tables, { assertMatchesUsed: true });
const ptrTbl = (p: Record<string, unknown> | null, ex: Partial<MockTableConfig> = {}): MockTableConfig => ({ match: "FROM cache WHERE key = ?", matchBinds: ["dews:published-generation"], rows: p ? [p] : [], ...(p ? { first: p } : {}), ...ex });
const qTbl = (tag: string, rows: Record<string, unknown>[], ex: Partial<MockTableConfig> = {}): MockTableConfig => ({ match: `pharos:${tag}`, rows, ...ex });

describe("stress-signal current-row helpers", () => {
  it("withholds rejected first-run diagnostic rows from every current reader until acceptance", async () => {
    const { sqlite, db } = createLatestSchemaSqlite(), scored = computeDEWS(makeDewsInput())!;
    const persist = (clock: number, degradedSources: string[]) => persistDewsResults({ db, results: [{ ...scored, stablecoinId: "usdt-tether", score: 70 }], eligibleIds: new Set(["usdt-tether"]), degradedSources, nowSec: clock });
    try {
      await persist(at - 60, ["yield-rankings-freshness"]);
      expect(sqlite.prepare("SELECT score FROM stress_signals_latest WHERE stablecoin_id = ?").get("usdt-tether")).toEqual({ score: 70 });
      expect(sqlite.prepare("SELECT score FROM stress_signals WHERE stablecoin_id = ?").get("usdt-tether")).toEqual({ score: 70 });
      expect(sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("dews:published-generation")).toBeUndefined();
      expect((await loadAll(db, nowSec)).results).toEqual([]);
      expect(await loadCoin(db, "usdt-tether", nowSec)).toBeNull();
      expect(await loadTg(db, nowSec)).toEqual([]);
      expect(await loadPrev(db, nowSec)).toEqual([]);
      await persist(at, []);
      const expRow = expect.objectContaining({ stablecoin_id: "usdt-tether", score: 70, computed_at: at });
      expect((await loadAll(db, nowSec)).results).toEqual([expRow]);
      expect(await loadCoin(db, "usdt-tether", nowSec)).toMatchObject({ score: 70, computed_at: at });
      expect(await loadTg(db, nowSec)).toEqual([expRow]);
      expect(await loadPrev(db, nowSec)).toEqual([expect.objectContaining({ stablecoin_id: "usdt-tether", computed_at: at })]);
    } finally { sqlite.close(); }
  });

  it("loads one exact canonical generation from the publication pointer", async () => {
    const rows = [row("usdt-tether", at), row("usdc-circle", at)];
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether", "usdc-circle"])), qTbl("stress-signals:published-exact", rows.map((e) => ({ ...e })), { matchBinds: [at] })]);
    await expect(loadGen(db, nowSec)).resolves.toEqual({ status: "ok", computedAt: at, rows, exactCoverageVerified: true });
  });

  it("rejects a partial canonical generation instead of mixing staged rows", async () => {
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether", "usdc-circle"])), qTbl("stress-signals:published-exact", [{ ...row("usdc-circle", at) }], { matchBinds: [at] })]);
    await expect(loadGen(db, nowSec)).resolves.toEqual({ status: "unavailable", sourceStatus: "invalid", reason: "published generation coverage mismatch: rows=1/2" });
  });

  it("withholds current rows when the exact generation cannot be read", async () => {
    const failed = { throwError: new Error("D1 unavailable") };
    const onReadError = vi.fn();
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether"])),
      qTbl("stress-signals:published-exact-all", [], failed),
      qTbl("stress-signals:published-exact-one", [], failed)]);
    expect((await loadAll(db, nowSec, { onReadError })).results).toEqual([]);
    expect(await loadCoin(db, "usdt-tether", nowSec, { onReadError })).toBeNull();
    expect(onReadError).toHaveBeenCalledTimes(2);
  });

  it("does not read unbounded current rows when the publication pointer is invalid", async () => {
    expect((await loadAll(mockD1([ptrTbl(ptr(at, undefined, { publishStatus: "draft" }))]), nowSec)).results).toEqual([]);
  });

  it("does not read single-coin current rows when the publication pointer cannot be read", async () => {
    expect(await loadCoin(mockD1([ptrTbl(null, { throwError: new Error("D1 unavailable") })]), "usdt-tether", nowSec)).toBeNull();
  });

  it("fails closed when the exact published generation reads zero rows", async () => {
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether", "usdc-circle"])), qTbl("stress-signals:published-exact", [], { matchBinds: [at] })]);
    await expect(loadGen(db, nowSec)).resolves.toEqual({ status: "unavailable", sourceStatus: "missing", reason: `published generation ${at} has no rows` });
  });

  it("returns rows without exact-coverage proof for a legacy pointer", async () => {
    const rows = [row("usdt-tether", at)];
    const db = mockD1([ptrTbl(ptr(at)), qTbl("stress-signals:published-exact", rows.map((e) => ({ ...e })), { matchBinds: [at] })]);
    await expect(loadGen(db, nowSec)).resolves.toEqual({ status: "ok", computedAt: at, rows, exactCoverageVerified: false });
  });

  it("serves the telegram lane through its own exact published query set", async () => {
    const rows = [row("usdt-tether", at)];
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether"])), qTbl("telegram-dispatch:dews-published-exact", rows.map((e) => ({ ...e })), { matchBinds: [at] })]);
    expect(await loadTg(db, nowSec)).toEqual(rows);
  });

  it("serves previous stress rows through their own exact published query set", async () => {
    const rows = [row("usdt-tether", at)];
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether"])), qTbl("dews:previous-stress-published-exact", rows.map((e) => ({ ...e })), { matchBinds: [at] })]);
    expect(await loadPrev(db, nowSec)).toEqual(rows);
  });

  it("reports the pointer state when the publication pointer is missing", async () => {
    const loaded = await loadGen(mockD1([ptrTbl(null)]), nowSec);
    expect(loaded.status).toBe("unavailable"); expect(loaded.status === "unavailable" && loaded.reason).toContain("missing");
  });

  it("reports a bounded reason when the exact generation read throws", async () => {
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether"])), qTbl("stress-signals:published-exact", [], { matchBinds: [at], throwError: new Error("D1 exhausted") })]);
    await expect(loadGen(db, nowSec)).resolves.toEqual({ status: "unavailable", sourceStatus: "read-failed", reason: "generation-read-failed:D1 exhausted" });
  });

  it("rejects a same-count substituted identity in the exact canonical generation", async () => {
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether", "usdc-circle"])), qTbl("stress-signals:published-exact", [row("usdt-tether", at), row("substituted", at)], { matchBinds: [at] })]);
    await expect(loadGen(db, nowSec)).resolves.toMatchObject({ status: "unavailable" });
  });

  it.each(["read-failed", "future-clock"] as const)("reports the previous accepted generation as unavailable when the pointer is %s", async (state) => {
    const p = state === "future-clock" ? ptr(nowSec + 120, ["usdt-tether"]) : null;
    const db = mockD1([ptrTbl(p, state === "read-failed" ? { first: null, throwError: new Error("D1 read failed") } : {}), { match: "", rows: [], allowUnused: true }]);
    const failures: string[] = [];
    const loaded = await loadDewsSourceState({ db, nowSec, registerSourceFailure: (s) => failures.push(s), registerMalformedPersistedInput: () => {} });
    expect(failures).toEqual(["dex-liquidity", "mint-burn-hourly"]); expect(loaded.previousSignals.generationUnavailable).toBe(true);
  });

  it("publishes over an unreadable accepted-generation pointer instead of holding forever", async () => {
    const { sqlite, db } = createLatestSchemaSqlite(), clock = Math.floor(Date.now() / 1000), invAt = clock - 1800;
    const ins = sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)");
    ins.run(aggregateFlowCacheKey(24), JSON.stringify({ gauge: {}, coins: [], chains: [] }), clock - 60);
    ins.run("dews:published-generation", JSON.stringify({ updatedAt: invAt, source: "compute-dews", publishStatus: "published", coverageVersion: 1 }), invAt);
    ins.run("stablecoins", JSON.stringify({ peggedAssets: [{ id: "usdt-tether", symbol: "USDT", pegType: "peggedUSD", price: 1, priceConfidence: "high", circulating: { peggedUSD: 100_000_000 }, circulatingPrevDay: { peggedUSD: 99_000_000 }, circulatingPrevWeek: { peggedUSD: 98_000_000 } }] }), clock - 60);
    sqlite.prepare("INSERT INTO dex_liquidity (stablecoin_id, symbol, weighted_balance_ratio, avg_pool_stress, liquidity_score, total_tvl_usd, updated_at, methodology_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("usdt-tether", "USDT", 0.8, 20, 80, 5_000_000, clock - 60, "3.2");
    try {
      const res = await computeAndStoreDEWS(db), meta = JSON.parse(res.metadata ?? "{}") as Record<string, unknown>;
      expect(res.itemCount).toBeGreaterThan(0); expect(meta.publicationPointerWritten).toBe(true); expect(meta.degradedSources).not.toContain("stress-signals-published");
      await expect(loadGen(db, clock + 3600)).resolves.toMatchObject({ status: "ok" });
      expect(JSON.parse((sqlite.prepare("SELECT value FROM cache WHERE key = ?").get("dews:published-generation") as { value: string }).value)).toMatchObject({ source: "compute-dews", coverageVersion: 2 });
      expect(JSON.parse((sqlite.prepare("SELECT signals_json FROM stress_signal_publication_rows WHERE stablecoin_id = ?").get("usdt-tether") as { signals_json: string }).signals_json).signals.pool.smoothing).toBe("previous-unavailable");
    } finally { sqlite.close(); }
  });

  it("does not count an absent bootstrap pointer among missing dependencies", async () => {
    const failures: string[] = [];
    await loadDewsSourceState({ db: mockD1([ptrTbl(null), { match: "", rows: [], allowUnused: true }]), nowSec, registerSourceFailure: (s) => failures.push(s), registerMalformedPersistedInput: () => {} });
    expect(failures).toEqual(["dex-liquidity", "mint-burn-hourly"]);
  });

  it("fails closed on same-count wrong identities in the published generation", async () => {
    const db = mockD1([ptrTbl(ptr(at, ["usdt-tether", "usdc-circle"])), qTbl("stress-signals:published-exact-all", [row("usdt-tether", at), row("wrong-canonical", at)], { matchBinds: [at] })]);
    expect((await loadAll(db, nowSec)).results).toEqual([]);
  });
});
