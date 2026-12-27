import { seedOpenEvent } from "./detect-depegs.test-support";
import { handleDepegEvents } from "../../api/depeg-events";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetchRetry } from "../../test-helpers/cron";
import { insertDexPrice, insertPendingDepeg as insertPending, makePendingDepegRow as makePendingRow } from "../../test-helpers/pending-depeg-fixtures";
import { makeAsset } from "../../test-helpers/__shared/fixtures";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { tradedPair } from "../depeg-detection/__tests__/reference-fixtures";
import { DEPEG_PENDING_MIN_AGE_SEC, DEX_FRESHNESS_SEC } from "@shared/lib/depeg-config";
import { MAX_OPEN_DEPEG_EVENTS } from "../../lib/depeg-threshold-policy";

vi.mock("../../lib/fetch-retry", () => mockFetchRetry({ fetchWithRetry: vi.fn(), passthroughNonResponse: true }));

const binanceOutcome = vi.hoisted(() => (kind: BinancePriceOutcome["kind"], status: number, prices: Array<[string, number]> = [], reason?: string): BinancePriceOutcome => ({
  kind, ...(reason ? { reason } : {}),
  value: { prices: new Map(prices), diagnostics: [{ source: "binance", stage: "primary", endpoint: "data-api.binance.vision/api/v3/ticker/price", status, ok: status === 200, success: prices.length > 0, ...(status === 200 ? { matchedCount: prices.length } : {}) }] },
}) as BinancePriceOutcome);
vi.mock("../../lib/cex-tickers", () => {
  const fetchBinancePricesDetailed = vi.fn(async () => binanceOutcome("no-data", 200));
  return { createBinanceFetchSession: vi.fn(() => ({})), fetchBinancePricesDetailed, fetchBinancePricesForRun: vi.fn(async () => fetchBinancePricesDetailed()) };
});
vi.mock("../../lib/circuit-breaker", () => ({ shouldAttemptFetch: vi.fn(async () => true), recordOutcomeSafe: vi.fn(async () => undefined) }));
vi.mock("../../lib/native-peg-quotes", () => ({
  fetchCurrentNativePegQuotes: vi.fn(async () => new Map()),
  normalizeSupportedPegCurrency: vi.fn((c: string | null | undefined) => { const n = c?.trim().toUpperCase(); return n && ["ARS", "BRL", "EUR", "JPY", "NGN"].includes(n) ? n : null; }),
}));

import { fetchBinancePricesDetailed, type BinancePriceOutcome } from "../../lib/cex-tickers";
import { shouldAttemptFetch } from "../../lib/circuit-breaker";
import { fetchWithRetry } from "../../lib/fetch-retry";
import { fetchCurrentNativePegQuotes } from "../../lib/native-peg-quotes";
import { makePeggedAsset } from "../sync-stablecoins/__tests__/_fixtures";
import { detectDepegEvents } from "../detect-depegs";
import { applyConsensusResults, createValidationContextResolver } from "../sync-stablecoins/pricing";
import { getTokenReferenceUsdPrice } from "../../lib/dex-api-token-pricing";
import { classifyPrimaryDepegTrust } from "@shared/lib/depeg-primary-trust";
import { admittedDepegRecoveryAt } from "../../lib/tape-projectors/depeg";
import { confirmPendingDepegs } from "../confirm-pending-depegs";
import { decideDepegAsset } from "../depeg-detection/decision-engine";
import { buildUpsertPendingDepegStmt } from "../../lib/depeg-pending";
import { ensureCanonicalIncidents } from "../../lib/depeg-resolver-incident-store";
import { sealPublicFixture, type SqliteD1 } from "../../lib/__tests__/depeg-resolver-ddrv2-store.test-support";
import { PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible";

const NOW_SEC = 1_700_000_000, sqliteFixtures = createLatestSchemaFixtureTracker(), openFixture = sqliteFixtures.open;
function seeded(overrides?: Parameters<typeof makePendingRow>[0]) {
  const { db, sqlite } = openFixture(), pending = makePendingRow(overrides);
  insertPending(sqlite, pending);
  return { db, sqlite, pending };
}
const insertOpenEvent = (s: DatabaseSync, stablecoin_id: string, symbol: string) => seedOpenEvent(s, {
  id: null, stablecoin_id, symbol, peak_deviation_bps: 100, start_price: .99, peak_price: .99,
});
function seedChallenger(s: DatabaseSync, id: string, at: number, row?: [string, string, string, string, number, number | string]) {
  s.prepare("INSERT INTO dex_price_challenger_publications_v2 (publication_id, generation_id, snapshot_at, published_at, sealed) VALUES (1, 'liq', ?, ?, 1)").run(at, at);
  if (row) s.prepare("INSERT INTO dex_price_challenger_payloads_v2 (publication_id, stablecoin_id, pool_id, chain, protocol, source_family, price_usd, tvl_usd, price_observed_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, ...row, at);
  s.prepare("INSERT INTO dex_price_challenger_heads_v2 (stablecoin_id, publication_id, has_rows) VALUES (?, 1, ?)").run(id, Number(!!row));
}
const insertPoolChallenger = (s: DatabaseSync, id: string, price: number, tvl: number) =>
  seedChallenger(s, id, NOW_SEC - 60, [id + ":curve", "Ethereum", "curve", "curve", price, tvl]);
const makeLowConfidenceAsset = (p: ReturnType<typeof makePendingRow>, price: number, geckoId = "tether") => makeAsset({ id: p.stablecoin_id, symbol: p.symbol, geckoId, price, priceSource: "coingecko", priceConfidence: "low", agreeSources: ["coingecko"], priceObservedAt: NOW_SEC - 30, priceUpdatedAt: NOW_SEC - 30, priceSyncedAt: NOW_SEC - 30 });
const dex = (price: number, protocol = "curve", tvl = 3e6) => ({ price, tvl, protocol, sourceFamily: protocol, chain: "ethereum" });
const twoDex = (s: DatabaseSync, id: string, sym: string, price: number, at?: number) =>
  insertDexPrice(s, id, sym, price, [dex(price), dex(price - .001, "uniswap", 2e6)], at);
const oneDex = (s: DatabaseSync, id: string, sym: string, price: number) => { insertDexPrice(s, id, sym, price, [dex(price)]); insertPoolChallenger(s, id, price, 3e6); };
const countOf = (s: DatabaseSync, tbl: string) => s.prepare(`SELECT COUNT(*) AS count FROM ${tbl}`).get();
const pendAsset = (p: ReturnType<typeof makePendingRow>, extra: Parameters<typeof makeAsset>[0] = {}) => makeAsset({ id: p.stablecoin_id, symbol: p.symbol, ...extra });
const disableFetch = () => vi.mocked(shouldAttemptFetch).mockResolvedValue(false);
const highPair = { priceSource: "pyth+binance", agreeSources: ["pyth", "binance"], priceConfidence: "high" as const, priceObservedAtMode: "upstream" as const };
const NULL_ESC = { peak_escalated_at: null, peak_escalation_anchor_bps: null, peak_escalation_candidate_at: null };
const lifecycle = (s: DatabaseSync, { stablecoin_id: id, id: pid }: { stablecoin_id: string; id: number }) => ({
  pending: s.prepare("SELECT id FROM depeg_pending WHERE id = ?").get(pid) as { id: number } | undefined,
  events: s.prepare("SELECT * FROM depeg_events WHERE stablecoin_id = ? ORDER BY id").all(id) as Array<Record<string, unknown>>,
  outcomes: s.prepare("SELECT * FROM depeg_pending_outcomes WHERE pending_id = ? ORDER BY id").all(pid) as Array<Record<string, unknown>>,
});
const setClock = (t = NOW_SEC) => vi.spyOn(Date, "now").mockReturnValue(t * 1000);
beforeEach(() => { setClock(); });
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.mocked(fetchWithRetry).mockReset(); vi.mocked(fetchCurrentNativePegQuotes).mockReset().mockResolvedValue(new Map()); vi.mocked(shouldAttemptFetch).mockReset().mockResolvedValue(true); vi.mocked(fetchBinancePricesDetailed).mockReset().mockResolvedValue(binanceOutcome("no-data", 200)); sqliteFixtures.closeAll(); });

describe("crisis replay", () => {
  async function stageOne(age: number) {
    const { db, sqlite } = openFixture();
    disableFetch();
    for (const at of [NOW_SEC - age, NOW_SEC]) {
      setClock(at);
      await detectDepegEvents(db, [makeAsset({ ...highPair, price: .97, priceObservedAt: at })]);
    }
    return { db, sqlite };
  }
  it.each([60, 780, 899])("handles recovery and supersession at %is", async age => {
    const { db, sqlite } = await stageOne(age);
    const confirm = () => confirmPendingDepegs(db, [makeAsset({ ...highPair, priceObservedAt: NOW_SEC })]);
    await confirm();
    if (age === 60) {
      expect(countOf(sqlite, "depeg_pending")).toEqual({ count: 1 });
      insertOpenEvent(sqlite, "usdt-tether", "USDT");
      await confirm();
    }
    expect(sqlite.prepare("SELECT outcome FROM depeg_pending_outcomes").all()).toEqual([{ outcome: age === 60 ? "superseded" : "recovered" }]);
  });
  it("rejects invalid pending immediately", async () => {
    const { db, sqlite } = seeded({ peg_reference: 0, first_seen_at: NOW_SEC - 60 });
    await confirmPendingDepegs(db, []);
    expect(sqlite.prepare("SELECT outcome FROM depeg_pending_outcomes").get()).toEqual({ outcome: "rejected" });
  });
  it("resets both ways across quarantine", async () => {
    const { db, sqlite } = openFixture();
    for (const [i, price] of [.30, .97, .30].entries()) {
      const at = NOW_SEC + i * 900, held = price < .5;
      setClock(at);
      sqlite.exec("UPDATE depeg_pending SET confirmation_evidence_json='{}'");
      const asset = makeAsset({ price: held ? null : price, priceSource: "coingecko", priceConfidence: "single-source", priceObservedAt: at });
      await detectDepegEvents(db, [asset], undefined, undefined, undefined, undefined, undefined, new Map([[asset.id, {
        price, source: "coingecko", observedAt: at, observedAtMode: "upstream", reason: "severe_downside_requires_corroboration",
      }]]));
      expect(sqlite.prepare("SELECT * FROM depeg_pending").get()).toMatchObject({
        first_seen_at: at, first_price: price, peak_price: price, confirmation_evidence_json: null,
      });
      const page = await handleDepegEvents(db, new URL("https://test/api/depeg-events?includePending=true"));
      expect(await page.json()).toMatchObject({ pending: held ? [] : [{ firstSeenAt: at, firstSeenBps: -300, peakSeenBps: -300 }] });
    }
  });
  it("excludes an earlier primary from the independently confirmed peak", async () => {
    const { db, sqlite } = await stageOne(960);
    insertPoolChallenger(sqlite, "usdt-tether", .981, 5e6);
    await confirmPendingDepegs(db, [makeAsset({ ...highPair, price: .93, priceObservedAt: NOW_SEC - 961 })]);
    expect(sqlite.prepare("SELECT *,json_extract(peer_basis_json,'$.peak.observedAt') AS peak_at FROM depeg_events").get()).toMatchObject({
      peak_price: .97, peak_deviation_bps: -300, peak_at: NOW_SEC - 960, last_trusted_price_at: NOW_SEC,
    });
  });
  it("preserves HBD primary onset across an hourly DEX tick", async () => {
    const { db, sqlite } = openFixture(), id = "hbd-hive", symbol = "HBD", first = NOW_SEC - 86400;
    insertOpenEvent(sqlite, id, symbol);
    sqlite.prepare(`UPDATE depeg_events SET started_at=?, recovery_primary_first_seen_at=?,
      recovery_primary_last_seen_at=?, recovery_primary_observed_at=?`).run(first-60, first, NOW_SEC-1800, NOW_SEC-1800);
    twoDex(sqlite, id, symbol, 1, NOW_SEC - 900);
    for (const now of [NOW_SEC-900, NOW_SEC]) {
      setClock(now);
      await detectDepegEvents(db, [makeAsset({ id, symbol, price: 1, priceConfidence: "single-source",
        priceSource: "coingecko", priceObservedAt: now, priceObservedAtMode: "upstream" })]);
    }
    const row = await db.prepare("SELECT * FROM depeg_events").first<Parameters<typeof admittedDepegRecoveryAt>[0]>();
    expect(row).toMatchObject({ ended_at: NOW_SEC, recovery_evidence_tier: "sustained-primary" });
    expect(admittedDepegRecoveryAt(row!)).toBe(first);
  });
  it.each([
    ["usdc-circle", "USDC", "2023-03-11", .88, "high"],
    ["ust-terra", "UST", "2022-05-10", .4, "single-source"],
    ["usdr-real-usd-2023-10", "USDR", "2023-10-11", .75, "low"],
  ] as const)("%s opens on slot two", async (id, symbol, date, price, confidence) => {
    const { db, sqlite } = openFixture(), held = new Map();
    disableFetch();
    const lookup = PSI_ELIGIBLE_META_BY_ID.get.bind(PSI_ELIGIBLE_META_BY_ID);
    if (symbol === "USDR") vi.spyOn(PSI_ELIGIBLE_META_BY_ID, "get").mockImplementation(key =>
      key === id ? { ...lookup("ust-terra")!, id, symbol } : lookup(key));
    if (symbol === "USDC") expect(getTokenReferenceUsdPrice({ symbol, address: "0x1", decimals: 6 },
      "ethereum", new Map([["ethereum:0x1", id]]), new Map())).toBeNull();
    const severe = price < .5, agreeSources = severe ? ["coingecko"] : ["coingecko", "kraken"];
    for (const offset of [0, 870]) {
      const now = Date.parse(date) / 1000 + offset, observedAt = now - 30;
      setClock(now);
      const asset = makePeggedAsset({ id, symbol, price: .999, priceSource: "defillama",
        circulating: { peggedUSD: 1e9 } });
      const quote = { price, confidence, agreeSources, source: agreeSources.join("+"), observedAt,
        observedAtMode: "upstream" as const, selectedSource: agreeSources.at(-1), candidateSources: agreeSources,
        cgPrice: price, dlPrice: null };
      applyConsensusResults({ assets: [asset], syncStartSec: now, reason: "primary", withheldSevereQuotes: held,
        primaryPriceResults: new Map([[id, quote]]), validationContexts: createValidationContextResolver(),
        previousTrustedPrices: new Map([[id, { ...quote, price: 1 }]]) });
      expect(asset.price).toBe(severe ? null : price);
      if (confidence === "high") expect(classifyPrimaryDepegTrust(asset, now)).toBe("authoritative");
      await detectDepegEvents(db, [asset], undefined, undefined, undefined, undefined, undefined, held);
      if (severe) expect(sqlite.prepare("SELECT pending_class FROM depeg_pending").get()).toEqual({ pending_class: "withheld-severe" });
      if (offset && confidence !== "high") twoDex(sqlite, id, symbol, price, observedAt);
      await confirmPendingDepegs(db, [asset], undefined, undefined, undefined, undefined, undefined, undefined, { withheldSevereQuotes: held });
      expect(sqlite.prepare("SELECT stablecoin_id, start_price FROM depeg_events").all())
        .toEqual(offset ? [{ stablecoin_id: id, start_price: price }] : []);
    }
  });
});

describe("confirmPendingDepegs", () => {
  it.each([
    { scenario: "withholds confirmation after a Binance onset quote", sources: ["kraken", "binance", "kraken"], events: [] },
    { scenario: "confirms after independent Kraken onset quotes", sources: ["kraken", "kraken", "kraken"], events: [{ peak_deviation_bps: -200 }] },
  ])("Binance $scenario", async ({ sources, events }) => {
    vi.mocked(fetchBinancePricesDetailed).mockResolvedValue({ ...binanceOutcome("ok", 200, [["USDT", 0.98]]), value: { prices: new Map([["USDT", 0.98]]), diagnostics: [] } });
    const id = "usdt-tether";
    const quote = (now: number, source: string, price = 0.98) => makeAsset({
      id, symbol: "USDT", price, priceSource: source, agreeSources: [source], circulating: { peggedUSD: 1e8 },
      priceConfidence: "single-source", priceObservedAtMode: "upstream", priceObservedAt: now, priceUpdatedAt: now,
    });
    const { db, sqlite } = openFixture();
    for (const [i, source] of sources.entries()) {
      const now = NOW_SEC - 2700 + i * 900;
      const cmd = decideDepegAsset({ now, asset: quote(now, source), meta: PSI_ELIGIBLE_META_BY_ID.get(id), pegRates: { peggedUSD: 1 }, pegRateSources: { peggedUSD: "median" }, pegRateCounts: { peggedUSD: 1 } })
        .commands.find((c) => c.type === "upsert-pending");
      if (!cmd) throw new Error("Expected a qualifying pending observation");
      await buildUpsertPendingDepegStmt(db, cmd.payload).run();
    }
    await confirmPendingDepegs(db, [quote(NOW_SEC, "coingecko", 1)]);
    expect(sqlite.prepare("SELECT peak_deviation_bps FROM depeg_events").all()).toEqual(events);
  });

  it.each([
    { id: "ust-terra", age: 1800, outcome: "promoted" },
    { id: "iron-iron-finance", age: 1800, outcome: "promoted" },
    { id: "ust-terra", age: 7 * 86400, outcome: "expired" },
    { id: "unknown-historical-id", age: 7 * 86400, outcome: "expired" },
  ])("records $outcome for $id after $age seconds", async ({ id, age, outcome }) => {
    disableFetch();
    const { sqlite, db } = openFixture();
    const firstSeen = NOW_SEC - age;
    const lastSeen = firstSeen + 1800;
    const row = makePendingRow({ stablecoin_id: id, symbol: "HIST", first_seen_at: firstSeen, last_seen_at: lastSeen, updated_at: lastSeen });
    insertPending(sqlite, row);
    await confirmPendingDepegs(db, [makeAsset({
      ...highPair, id, price: 0.98, circulating: { peggedUSD: 10e6 }, priceUpdatedAt: lastSeen, priceObservedAt: lastSeen,
    })]);
    const result = lifecycle(sqlite, row);
    expect(result.outcomes).toMatchObject([{ outcome }]);
    expect(result.pending).toBeUndefined();
    expect(result.events).toHaveLength(outcome === "promoted" ? 1 : 0);
  });

  it("leaves the second confirmed candidate pending at capacity", async () => {
    disableFetch();
    const { sqlite, db } = openFixture();
    for (let i = 1; i < MAX_OPEN_DEPEG_EVENTS; i++) insertOpenEvent(sqlite, `open-${i}`, `O${i}`);
    const assets = ["ust-terra", "iron-iron-finance"].map((id, i) => {
      insertPending(sqlite, makePendingRow({ id: i + 1, stablecoin_id: id, first_seen_at: NOW_SEC - 1800, last_seen_at: NOW_SEC }));
      return makeAsset({ ...highPair, id, price: 0.98, circulating: { peggedUSD: 10e6 }, priceObservedAt: NOW_SEC });
    });
    expect((await confirmPendingDepegs(db, assets)).status).toBe("held");
    expect(countOf(sqlite, "depeg_events")).toEqual({ count: MAX_OPEN_DEPEG_EVENTS });
    expect(countOf(sqlite, "depeg_pending")).toEqual({ count: 1 });
  });

  it("returns early when there are no pending rows", async () => {
    const { sqlite, db } = openFixture();
    await expect(confirmPendingDepegs(db, [])).resolves.toEqual({ status: "completed", providerDiagnostics: [] });
    expect(countOf(sqlite, "depeg_pending")).toEqual({ count: 0 });
    expect(countOf(sqlite, "depeg_pending_outcomes")).toEqual({ count: 0 });
  });

  it("holds confirmation when open-event hydration reaches its limit", async () => {
    const { sqlite, db, pending } = seeded();
    for (let i = 0; i < MAX_OPEN_DEPEG_EVENTS; i++) insertOpenEvent(sqlite, `open-${i}`, `OPEN${i}`);
    const before = sqlite.prepare("SELECT total_changes() AS count").get();
    await expect(confirmPendingDepegs(db, [pendAsset(pending, { geckoId: undefined })]))
      .resolves.toEqual({ status: "held", reason: "depeg-open-event-limit-reached", providerDiagnostics: [] });
    expect(sqlite.prepare("SELECT total_changes() AS count").get()).toEqual(before);
    expect(countOf(sqlite, "depeg_pending")).toEqual({ count: 1 });
    expect(countOf(sqlite, "depeg_pending_outcomes")).toEqual({ count: 0 });
  });

  it("leaves a too-young pending row untouched for the next confirmation cycle", async () => {
    const { sqlite, db, pending } = seeded({ id: 12, first_seen_at: NOW_SEC - DEPEG_PENDING_MIN_AGE_SEC + 60, last_seen_at: NOW_SEC - 30 });
    await expect(confirmPendingDepegs(db, [pendAsset(pending, { geckoId: "tether", price: 0.94 })]))
      .resolves.toMatchObject({ status: "completed" });
    expect(lifecycle(sqlite, pending)).toEqual({ pending: { id: pending.id }, events: [], outcomes: [] });
  });

  it("keeps pending after a confirmation provider failure", async () => {
    const { sqlite, db, pending } = seeded({ id: 91 });
    vi.mocked(fetchWithRetry).mockRejectedValueOnce(new Error("timeout"));
    await confirmPendingDepegs(db, [pendAsset(pending, { geckoId: "tether", price: 0.94 })]);
    expect(lifecycle(sqlite, pending)).toEqual({ pending: { id: pending.id }, events: [], outcomes: [] });
  });

  it("promotes with independent DEX confirmations even when Binance throws", async () => {
    const { sqlite, db, pending } = seeded({ id: 10, first_seen_bps: -220, first_price: 0.978 }); twoDex(sqlite, pending.stablecoin_id, pending.symbol, 0.97);
    vi.mocked(fetchBinancePricesDetailed).mockRejectedValueOnce(new Error("Binance transport failed"));
    await confirmPendingDepegs(db, [pendAsset(pending, { geckoId: undefined, price: 0.97, priceSource: "defillama", priceConfidence: "low", priceObservedAt: NOW_SEC - 30, priceUpdatedAt: NOW_SEC - 30, priceSyncedAt: NOW_SEC - 30 })]);
    const state = lifecycle(sqlite, pending);
    expect(state.pending).toBeUndefined(); expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({ stablecoin_id: pending.stablecoin_id, source: "live", pending_reason: "large-cap" });
    expect(String(state.events[0]?.confirmation_sources)).toContain("dex:curve+dex:uniswap");
    expect(state.outcomes).toHaveLength(1);
    expect(state.outcomes[0]).toMatchObject({ pending_id: pending.id, outcome: "promoted", final_decision_reason: expect.stringContaining("confirmed-by:temporal:15m+dex:curve+dex:uniswap") });
  });

  it("clears a native-domain BRZ candidate from a fresh traded pair", async () => {
    const { sqlite, db, pending } = seeded({ id: 21, stablecoin_id: "brz-transfero", symbol: "BRZ", peg_type: "peggedREAL", direction: "above", first_seen_bps: 180, first_price: 1.018, last_price: 1.018, peak_price: 1.018, peg_reference: 1, reason: "large-cap+native-origin" });
    sqlite.prepare("UPDATE depeg_pending SET peer_basis_json = ? WHERE id = ?").run(JSON.stringify({ onset: { basis: "native-peg", observedAt: pending.first_seen_at, venue: "bitso", price: pending.first_price, bps: pending.first_seen_bps, pegReference: 1 } }), pending.id);
    vi.mocked(fetchCurrentNativePegQuotes).mockResolvedValue(new Map([[pending.stablecoin_id, { stablecoinId: pending.stablecoin_id, geckoId: "brz", pegCurrency: "BRL", price: 0.995, updatedAt: NOW_SEC - 60, derivation: tradedPair }]]));
    await confirmPendingDepegs(db, [pendAsset(pending, { geckoId: "brz", pegType: "peggedREAL", price: 0.190587 })]);
    const state = lifecycle(sqlite, pending);
    expect(state.pending).toBeUndefined(); expect(state.events).toHaveLength(0);
    expect(state.outcomes[0]).toMatchObject({ outcome: "recovered", final_decision_reason: "native-peg-recovered" });
  });

  it("treats Binance all-host 403 blocks as non-outage circuit outcomes", async () => {
    const { sqlite, db, pending } = seeded({ id: 24 });
    vi.mocked(fetchBinancePricesDetailed).mockResolvedValueOnce({ kind: "blocked", value: { prices: new Map(), diagnostics: [{ source: "binance", stage: "primary", endpoint: "data-api.binance.vision/api/v3/ticker/price", status: 403, ok: false, success: false }, { source: "binance", stage: "primary", endpoint: "api.binance.com/api/v3/ticker/price", status: 403, ok: false, success: false }] } });
    const result = await confirmPendingDepegs(db, [pendAsset(pending, { geckoId: undefined, price: 0.98 })]);
    expect(result.providerDiagnostics).toHaveLength(2);
    expect(countOf(sqlite, "depeg_pending")).toEqual({ count: 1 });
  });

  it.each([
    ["failed batch", 41, binanceOutcome("upstream-error", 503, [], "HTTP 503")],
    ["partial batch missing the configured pair", 43, binanceOutcome("ok", 200, [["USDC", 1]])],
  ] as const)("records Binance as unavailable in the outcome ledger for a %s", async (_scenario, id, outcome) => {
    const { sqlite, db, pending } = seeded({ id });
    twoDex(sqlite, pending.stablecoin_id, pending.symbol, 0.998);
    vi.mocked(fetchBinancePricesDetailed).mockResolvedValueOnce(outcome);
    await confirmPendingDepegs(db, [makeLowConfidenceAsset(pending, 0.998)]);
    const state = lifecycle(sqlite, pending);
    expect(state.pending).toBeUndefined();
    expect(state.outcomes).toHaveLength(1);
    expect(state.outcomes[0]).toMatchObject({ outcome: "rejected", final_decision_reason: "secondary-evidence-opposes" });
    expect(String(state.outcomes[0]?.unavailable_sources).split("+")).toContain("cex:binance");
    expect(String(state.outcomes[0]?.confirming_sources)).not.toContain("cex:binance");
  });

  it("does not expire a base-expired row while the Binance batch failed", async () => {
    const { sqlite, db, pending } = seeded({ id: 42, first_seen_at: NOW_SEC - 3_600, last_seen_at: NOW_SEC - 120 });
    oneDex(sqlite, pending.stablecoin_id, pending.symbol, 0.978);
    vi.mocked(fetchBinancePricesDetailed).mockResolvedValueOnce(binanceOutcome("upstream-error", 503, [], "HTTP 503"));
    await confirmPendingDepegs(db, [makeLowConfidenceAsset(pending, 0.978)]);
    const state = lifecycle(sqlite, pending);
    expect(state.pending).toEqual({ id: pending.id });
    expect(state.outcomes).toEqual([]);
  });

  it.each([binanceOutcome("upstream-error", 503, [], "HTTP 503"), binanceOutcome("blocked", 403)])(
    "expires a pending row without a Binance market when Binance is $kind",
    async (outcome) => {
      const { sqlite, db, pending } = seeded({ id: 44, stablecoin_id: "dai-makerdao", symbol: "DAI", first_seen_at: NOW_SEC - 3_600, last_seen_at: NOW_SEC - 120 });
      oneDex(sqlite, pending.stablecoin_id, pending.symbol, 0.978);
      vi.mocked(fetchBinancePricesDetailed).mockResolvedValueOnce(outcome);
      await confirmPendingDepegs(db, [makeLowConfidenceAsset(pending, 0.978, "dai")]);
      const state = lifecycle(sqlite, pending);
      expect(state.pending).toBeUndefined();
      expect(state.outcomes).toHaveLength(1);
      expect(state.outcomes[0]).toMatchObject({ outcome: "expired", final_decision_reason: "expired-after:3600s;limit:2700s" });
      expect(String(state.outcomes[0]?.unavailable_sources ?? "")).not.toContain("cex:binance");
    },
  );

  it("rethrows abort-related failures from secondary fetches", async () => {
    const { sqlite, db, pending } = seeded({ id: 30 });
    const controller = new AbortController();
    vi.mocked(fetchWithRetry).mockImplementationOnce(async () => { controller.abort(new Error("stop now")); throw new Error("network aborted"); });
    await expect(confirmPendingDepegs(db, [pendAsset(pending, { geckoId: "tether", price: 0.94 })], undefined, controller.signal)).rejects.toThrow("network aborted");
    expect(countOf(sqlite, "depeg_pending_outcomes")).toEqual({ count: 0 });
  });

  const promote = async (sqlite: DatabaseSync, db: D1Database, id: number, price = 0.978, bps = -220) => {
    const p = makePendingRow({ id, first_seen_at: NOW_SEC - 1_200, last_seen_at: NOW_SEC - 30, first_seen_bps: bps, last_seen_bps: bps, peak_seen_bps: bps, first_price: price, last_price: price, peak_price: price });
    insertPending(sqlite, p);
    twoDex(sqlite, "usdt-tether", "USDT", price);
    await confirmPendingDepegs(db, [makeLowConfidenceAsset(p, price)]);
    return sqlite.prepare("SELECT peak_escalated_at, peak_escalation_anchor_bps, peak_escalation_candidate_at FROM depeg_events WHERE ended_at IS NULL").get();
  };
  const seedPred = (sqlite: DatabaseSync, dir: string, start: number, end: number | null, disp: string | null, cov: string | null, escAt: number) =>
    sqlite.prepare("INSERT INTO depeg_events (id, stablecoin_id, symbol, peg_type, direction, peak_deviation_bps, started_at, ended_at, start_price, peak_price, recovery_price, peg_reference, source, disposition, admitted_coverage_json, peak_escalated_at, peak_escalation_anchor_bps) VALUES (1, 'usdt-tether', 'USDT', 'peggedUSD', ?, -400, ?, ?, 0.96, 0.96, 0.999, 1, 'live', ?, ?, ?, 480)").run(dir, start, end, disp, cov, escAt);

  it.each(["full-schema", "partial-schema"] as const)("carries forward escalation on full schema and fails closed on partial schema (%s)", async (schema) => {
    const { sqlite, db } = openFixture();
    const escAt = NOW_SEC - 2 * 86_400;
    seedPred(sqlite, "below", NOW_SEC - 40 * 86_400, NOW_SEC - 4_800, null, null, escAt);
    if (schema === "partial-schema") sqlite.exec("DROP TABLE depeg_resolver_public_predictions; DROP TABLE depeg_resolver_incidents;");
    expect(await promote(sqlite, db, 501)).toEqual(schema === "full-schema" ? { peak_escalated_at: escAt, peak_escalation_anchor_bps: 480, peak_escalation_candidate_at: null } : NULL_ESC);
  });

  it.each([
    [">6h gap", 6 * 3_600 + 60, "below", false, null], ["opposite direction", 1_800, "above", false, null],
    ["disputed predecessor", 1_800, "below", true, null], ["sealed split", 1_800, "below", false, "split"],
    ["sealed non-numeric peak", 1_800, "below", false, "bad-peak"], ["sealed missing peak", 1_800, "below", false, "missing-peak"],
    ["sealed boolean peak", 1_800, "below", false, "bool-peak"],
  ] as const)("withholds escalation carry-forward on promotion for %s", async (_l, gapSec, dir, disputed, sealed) => {
    const { sqlite, db } = openFixture();
    const prevEnd = NOW_SEC - 1_200 - gapSec;
    const prevStart = NOW_SEC - 40 * 86_400;
    seedPred(sqlite, dir, prevStart, sealed ? null : prevEnd, disputed ? "repaired" : null, disputed ? "[]" : null, NOW_SEC - 2 * 86_400);
    if (sealed) {
      const [inc] = await ensureCanonicalIncidents(db, [{
        eventId: 1, stablecoinId: "usdt-tether", pegCurrency: "USD", direction: "below", startedAt: prevStart, endedAt: null,
        peakDeviationBps: -400, source: "live", publicTrackedAtFirstSeen: true, registrySnapshot: { id: "usdt-tether", symbol: "USDT" },
      }], { nowSec: prevStart + 86_400, predictionPolicyVersion: "sticky-24h-v1", ddrV2EffectiveAt: prevStart - 1, createdBy: "vitest" });
      await sealPublicFixture(Object.assign(db, { sqlite, close: () => {} }) as SqliteD1, inc!.incidentKey, "prediction", {
        payload: { eventId: 1, stablecoinId: "usdt-tether", symbol: "USDT", name: "Tether", pegCurrency: "USD", direction: "below", startedAt: prevStart, lockTimePeakDeviationBps: -200, eligibleAt: prevStart + 86_400, lockedAt: prevStart + 86_400, eventAgeAtLockSec: 86_400 },
      });
      if (sealed !== "split") {
        sqlite.exec("DROP TRIGGER trg_ddr_public_predictions_no_update");
        const json = sealed === "bad-peak" ? '{"frozen":{"sourceRow":{"peakDeviationBps":"bad"}}}' : sealed === "bool-peak" ? '{"frozen":{"sourceRow":{"peakDeviationBps":true}}}' : "{}";
        sqlite.prepare("UPDATE depeg_resolver_public_predictions SET sealed_payload_json = ? WHERE event_id = 1").run(json);
      }
      sqlite.prepare("UPDATE depeg_events SET ended_at = ? WHERE id = 1").run(prevEnd);
    }
    expect(await promote(sqlite, db, 502, sealed === "split" ? 0.88 : 0.978, sealed === "split" ? -1_200 : -220)).toEqual(NULL_ESC);
  });

  it("logs a warning and still promotes without carry-forward when loading reopen escalation fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sqlite, db } = openFixture();
    const origPrepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("prev.peak_escalation_anchor_bps")) throw new Error("D1 read timeout");
      return origPrepare(sql);
    });
    expect(await promote(sqlite, db, 503)).toEqual(NULL_ESC);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[depeg-confirm] Failed to load reopen escalation carry-forward"));
  });

  it.each(["bad-tvl", "stale-head", "stale-legacy", "null-chal", "empty-head"] as const)(
    "blocks sustained single-source promotion through unreadable challenger veto (%s)",
    async (mode) => {
      disableFetch();
      const { sqlite, db } = openFixture(), since = NOW_SEC - 86_460, fresh = NOW_SEC - 60, stale = NOW_SEC - DEX_FRESHNESS_SEC - 60;
      const basis = JSON.stringify({ sustainedSingleSource: { sinceSeenAt: since, sinceObservedAt: since, lastSeenAt: fresh, lastObservedAt: fresh, minAbsBps: 266 } });
      const seed = (id: string, sym: string, pid: number) => {
        insertPending(sqlite, makePendingRow({ id: pid, stablecoin_id: id, symbol: sym, first_seen_at: since, last_seen_at: fresh, first_seen_bps: -266, last_seen_bps: -266, peak_seen_bps: -266, first_price: 0.9734, last_price: 0.9734, peak_price: 0.9734, reason: "confirmation-window+low-confidence" }));
        sqlite.prepare("UPDATE depeg_pending SET peer_basis_json = ? WHERE id = ?").run(basis, pid);
        return makeAsset({ id, symbol: sym, price: 0.9734, priceSource: "coingecko", agreeSources: ["coingecko"], priceConfidence: "single-source", priceObservedAtMode: "upstream", priceObservedAt: fresh, priceUpdatedAt: fresh, circulating: { peggedUSD: 74e6 } });
      };
      const assets = [seed("usdt-tether", "USDT", 601)];
      const putV2 = (at: number, pool?: string, tvl: number | string = 80_000) =>
        seedChallenger(sqlite, "usdt-tether", at, pool ? [pool, "Base", "curve", "direct_api", 1, tvl] : undefined);
      const putLiq = (top: string | null, chal: string | null, at: number) => sqlite.prepare("INSERT INTO dex_liquidity (stablecoin_id, symbol, total_tvl_usd, pool_count, top_pools_json, challenger_pools_json, updated_at) VALUES ('usdt-tether', 'USDT', 80000, 1, ?, ?, ?)").run(top, chal, at);
      if (mode === "bad-tvl") putV2(fresh, "p1", "bad");
      else if (mode === "empty-head") putV2(fresh);
      else if (mode === "stale-head") { putV2(stale, "eth:curve"); putLiq(null, JSON.stringify([{ poolId: "base:aero", chain: "Base", protocol: "aero", priceUsd: 0.97, tvlUsd: 80_000, priceObservedAt: fresh }]), fresh); }
      else if (mode === "stale-legacy") putLiq(JSON.stringify([{ poolId: "eth:curve", chain: "Ethereum", project: "curve", price: 1, tvlUsd: 80_000, priceObservedAt: stale }]), null, stale);
      else { assets.push(seed("dai-makerdao", "DAI", 602)); putLiq(null, "[null]", fresh); }
      await confirmPendingDepegs(db, assets);
      expect(lifecycle(sqlite, { stablecoin_id: "usdt-tether", id: 601 }).events).toHaveLength(mode === "empty-head" ? 1 : 0);
      if (mode === "null-chal") expect(lifecycle(sqlite, { stablecoin_id: "dai-makerdao", id: 602 }).events).toHaveLength(1);
    },
  );
});
