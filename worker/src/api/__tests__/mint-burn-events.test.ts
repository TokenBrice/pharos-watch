import { readJsonResponse } from "../../test-helpers/__shared/auth";
import Ajv from "ajv";
import { afterEach, describe, it, expect } from "vitest";
import { MintBurnEventsResponseSchema } from "@shared/types/mint-burn";
import { buildOpenApiDocument } from "../../../../scripts/maintenance/generate-openapi-spec";
import { mockD1 as createMockD1, type MockTableConfig } from "@shared/test-utils/mock-d1";
import { makeMintBurnRow } from "../../test-helpers/__shared/fixtures";
import { registerStablecoinParameterContract } from "../../test-helpers/__shared/endpoint-contracts";
import { handleMintBurnEvents } from "../mint-burn-events";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { MINT_BURN_CONFIGS } from "../../lib/mint-burn-contracts";
import { isGrandfatheredMintBurnConfig } from "../../lib/mint-burn-publication";
import { ACTIVE_MINT_BURN_CONFIGS } from "../../lib/mint-burn-pipeline/flow-aggregate";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import { mintBurnScanFingerprint } from "../../lib/mint-burn-pipeline/scan-coverage";

function mockD1(tables: MockTableConfig[] = []) {
  return createMockD1([...tables,
    { match: "FROM mint_burn_admission", rows: [] },
    { match: "FROM mint_burn_publication_policy", rows: [] },
    { match: "pharos:mint-burn-scan-coverage:read", rows: [] },
    { match: "pharos:mint-burn-legacy-evidence", rows: [] },
  ]);
}

function eventResponse(db: D1Database, query = "") {
  return handleMintBurnEvents(db, new URL(`https://x/api/mint-burn-events?stablecoin=usdt-tether${query}`));
}

const { paths, components } = buildOpenApiDocument();
const media = paths["/api/mint-burn-events"].get.responses["200"].content["application/json"];
const validatePage = new Ajv().compile({ ...media.schema, components });

async function readPage(db: D1Database, query = "") {
  const raw = await readJsonResponse(await eventResponse(db, query), 200);
  expect(validatePage(raw), JSON.stringify(validatePage.errors)).toBe(true);
  const body = MintBurnEventsResponseSchema.parse(raw);
  expect(body).toEqual(raw);
  return body;
}

function oneEventDb(row = makeMintBurnRow()) {
  return mockD1([{ match: "COUNT", rows: [{ total: 1 }] }, { match: "mint_burn_events", rows: [row] }]);
}

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => fixtures.closeAll());

function insertEvent(sqlite: ReturnType<typeof fixtures.open>["sqlite"], row: Record<string, string | number | null>) {
  const keys = Object.keys(row);
  sqlite.prepare(`INSERT INTO mint_burn_events (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

function eventDb(rows: Parameters<typeof makeMintBurnRow>[0][]) {
  const { sqlite, db } = fixtures.open();
  for (const row of rows) insertEvent(sqlite, makeMintBurnRow(row));
  return db;
}

describe("handleMintBurnEvents", () => {
  const row = makeMintBurnRow();

  it.each(["all", "counted"])("keeps %s event totals and pagination inside admitted enabled scope", async (scope) => {
    const incumbent = MINT_BURN_CONFIGS.find((config) => config.stablecoinId === "usdt-tether")!;
    const pending = { ...incumbent, chain: { ...incumbent.chain, chainId: "synthetic-pending" } };
    MINT_BURN_CONFIGS.push(pending);
    ACTIVE_MINT_BURN_CONFIGS.push(pending);
    try {
      const db = eventDb([
        { id: "pending", chain_id: pending.chain.chainId, timestamp: 100 },
        { id: "admitted", timestamp: 99 },
        { id: "dust", timestamp: 101, amount_usd: 1e12, below_display_threshold: 1 },
      ]);
      const page = () => readPage(db, `&scope=${scope}&limit=1`);
      expect(await page()).toMatchObject({ events: [{ id: "admitted" }], total: 1, totalExact: true, nextCursor: null });
      await db.prepare("INSERT INTO mint_burn_publication_policy (id, disabled_keys, updated_at) VALUES (1, ?, ?)")
        .bind(JSON.stringify([mintBurnConfigKey(incumbent)]), 100).run();
      expect(await page()).toMatchObject({ events: [], total: 0, totalExact: true, nextCursor: null });
    } finally {
      MINT_BURN_CONFIGS.splice(MINT_BURN_CONFIGS.indexOf(pending), 1);
      ACTIVE_MINT_BURN_CONFIGS.splice(ACTIVE_MINT_BURN_CONFIGS.indexOf(pending), 1);
    }
  });

  it.each(["pending", "accepted", "invalidated"])("publishes proof-backed counted events only after acceptance (%s)", async (lifecycle) => {
    const { sqlite, db } = fixtures.open();
    sqlite.prepare(`INSERT INTO mint_burn_supply_proofs
      (proof_id, config_key, config_fingerprint, from_block, to_block, status, evidence_json, checked_at, lifecycle)
      VALUES ('proof', 'config', 'fingerprint', 1, 1, 'proven', '{}', 1, ?)`).run(lifecycle);
    insertEvent(sqlite, { ...makeMintBurnRow({ direction: "burn" }), supply_proof_id: "proof" });
    for (const scope of ["all", "counted"]) {
      const body = await readPage(db, `&scope=${scope}`);
      expect(body.events).toHaveLength(lifecycle === "accepted" ? 1 : 0);
      expect(body.total).toBe(lifecycle === "accepted" ? 1 : 0);
    }
  });

  it("maps snake_case to camelCase", async () => {
    const [event] = (await readPage(oneEventDb(row))).events;
    for (const field of ["stablecoinId", "chainId", "amountUsd", "priceUsed", "priceTimestamp", "priceSource",
      "flowType", "burnType", "burnReviewReason", "txHash", "blockNumber", "explorerTxUrl"]) expect(event).toHaveProperty(field);
    expect(event).not.toHaveProperty("stablecoin_id");
  });

  it.each(["direction=delete", "chain=base", "burnType=foo", "scope=debug"])("rejects invalid %s", async (query) => {
    expect((await eventResponse(mockD1(), `&${query}`)).status).toBe(400);
  });

  it("accepts Arbitrum as the canonical USDai mint/burn chain", async () => {
    const db = oneEventDb(makeMintBurnRow({ stablecoin_id: "usdai-usd-ai", chain_id: "arbitrum", symbol: "USDai" }));

    const res = await handleMintBurnEvents(
      db,
      new URL("https://x/api/mint-burn-events?stablecoin=usdai-usd-ai&chain=arbitrum"),
    );

    expect(res.status).toBe(200);
    const countQuery = db.getHistory().find((entry) => entry.sql.includes("COUNT(*) as total"));
    expect(countQuery?.sql).toContain("chain_id IN");
    expect(countQuery?.binds).toContain("arbitrum");
  });

  it("keeps Tron events pending until admission, then filters them and preserves the explorer URL", async () => {
    const explorerTxUrl = `https://tronscan.org/#/transaction/${"a".repeat(64)}`;
    const db = eventDb([
      { id: "usdt-ethereum", chain_id: "ethereum" },
      { id: "usdt-tron", chain_id: "tron", explorer_tx_url: explorerTxUrl },
    ]);
    expect(await readPage(db, "&chain=tron")).toMatchObject({ total: 0, events: [] });
    const config = MINT_BURN_CONFIGS.find((config) => config.chain.chainId === "tron")!;
    const now = Math.floor(Date.now() / 1000);
    await db.prepare(`INSERT INTO mint_burn_admission
      (config_key, config_fingerprint, admitted_at, baseline_from, baseline_to) VALUES (?, ?, ?, ?, ?)`)
      .bind(mintBurnConfigKey(config), mintBurnScanFingerprint(config), now, now - 90 * 86400, now).run();
    expect(await readPage(db, "&chain=tron")).toMatchObject({
      total: 1,
      events: [{ id: "usdt-tron", chainId: "tron", explorerTxUrl }],
    });
  });

  it.each([
    { name: "accepts valid bridge_burn filter", row: makeMintBurnRow({ direction: "burn", burn_type: "bridge_burn" }),
      query: "&burnType=bridge_burn", field: "burnType", value: "bridge_burn" },
    { name: "maps flowType from snake_case and preserves atomic roundtrip rows",
      row: makeMintBurnRow({ direction: "burn", flow_type: "atomic_roundtrip", burn_type: "effective_burn" }),
      query: "", field: "flowType", value: "atomic_roundtrip" },
    { name: "preserves bridge_transfer flow types for bridge noise rows",
      row: makeMintBurnRow({ direction: "mint", flow_type: "bridge_transfer" }), query: "", field: "flowType", value: "bridge_transfer" },
  ])("$name", async ({ row, query, field, value }) => {
    expect((await readPage(oneEventDb(row), query)).events[0]).toHaveProperty(field, value);
  });

  it.each([
    ["scope=counted", ["priced", "unpriced", "effective"]],
    ["minAmount=1000000", ["priced", "atomic", "bridge", "effective", "mint-review"]],
    ["scope=counted&minAmount=1000000", ["priced", "effective"]],
  ])("keeps count and selection aligned for %s", async (query, expected) => {
    const db = eventDb([
      { id: "priced", amount_usd: 1_000_000 },
      { id: "unpriced", amount: 9_000_000, amount_usd: null },
      { id: "atomic", amount_usd: 2_000_000, flow_type: "atomic_roundtrip" },
      { id: "bridge", amount_usd: 2_000_000, direction: "burn", burn_type: "bridge_burn" },
      { id: "effective", amount_usd: 2_000_000, direction: "burn", burn_type: "effective_burn" },
      { id: "small", amount_usd: 999_999, flow_type: "bridge_transfer" },
      { id: "mint-review", amount_usd: 2_000_000, burn_type: "review_required" },
    ]);
    const body = await readPage(db, `&${query}`);
    expect(body.events.map((event) => event.id).sort()).toEqual([...expected].sort());
    expect(body.total).toBe(expected.length);
  });

  it.each([
    ["rejects malformed minAmount with 400", "minAmount=oops", "Invalid minAmount: must be a number"],
    ["rejects out-of-range limit values instead of clamping them", "limit=999", "Invalid limit: must be between 1 and 500"],
    ["rejects offsets above the endpoint cap", "offset=25001", "Invalid offset: must be between 0 and 25000"],
  ])("%s", async (_name, query, error) => {
    const db = mockD1([]);
    const res = await eventResponse(db, `&${query}`);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error });
  });

  it("can skip exact total counts for cursor-style callers", async () => {
    const db = mockD1([{ match: "mint_burn_events", rows: [row] }]);
    const body = await readPage(db, "&includeTotal=false");
    expect(body).toMatchObject({ events: [{ id: row.id }], total: 1, totalExact: false, nextCursor: null });
    expect(db.getHistory().some((entry) => entry.sql.includes("COUNT(*) as total"))).toBe(false);
  });

  it("round-trips tied cursor pages and exact or lower-bound totals through Zod and OpenAPI", async () => {
    const db = eventDb([
      { id: "mb-a", timestamp: 1_700_000_003, block_number: 103 },
      { id: "mb-b", timestamp: 1_700_000_003, block_number: 103 },
      { id: "mb-c", timestamp: 1_700_000_003, block_number: 102 },
      { id: "mb-d", timestamp: 1_700_000_002, block_number: 101 },
    ]);
    const ids = ["mb-b", "mb-a", "mb-c", "mb-d"];
    for (const totalExact of [true, false]) {
      const params = new URLSearchParams({ limit: "1" });
      if (!totalExact) params.set("includeTotal", "false");
      for (const [page, id] of ids.entries()) {
        const body = await readPage(db, `&${params}`);
        const last = page === ids.length - 1;
        expect(body).toMatchObject({
          events: [{ id }], totalExact, total: totalExact ? ids.length : last ? 1 : 2,
          nextCursor: last ? null : expect.any(String),
        });
        if (body.nextCursor) params.set("cursor", body.nextCursor);
      }
    }
  });

  it("uses sync-mint-burn cron timestamp for freshness metadata", async () => {
    const now = Math.floor(Date.now() / 1000);
    const db = mockD1([
      { match: "COUNT", rows: [{ total: 1 }] },
      { match: "mint_burn_events", rows: [makeMintBurnRow({ timestamp: now - 10 * 86400 })] },
      { match: "cron_runs", rows: [], first: { started_at: now - 20 } },
    ]);
    const res = await eventResponse(db);
    expect(res.headers.has("X-Data-Age")).toBe(true);
    const age = Number(res.headers.get("X-Data-Age"));
    expect(age).toBeLessThan(120);
  });

  it("dates an extended-only coin from the extended lane, never the critical sibling", async () => {
    const { sqlite, db } = fixtures.open();
    const now = Math.floor(Date.now() / 1000);
    const currentHour = Math.floor(now / 3600) * 3600;
    const extendedOutputAt = now - 3 * 86400;
    // PYUSD is configured only for the extended lane, so only that lane can
    // insert its rows; its scan proof is three days old while the critical
    // lane's proof is current.
    const insertProof = sqlite.prepare(`INSERT INTO mint_burn_scan_coverage
      (config_key, config_fingerprint, chain_id, from_block, to_block,
       from_timestamp, to_timestamp, finality_tag, finalized_block, accepted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'finalized', ?, ?)`);
    for (const config of MINT_BURN_CONFIGS.filter(isGrandfatheredMintBurnConfig)) {
      const proofEnd = config.tier === "extended" ? currentHour - 3 * 86400 : currentHour;
      const toBlock = config.startBlock + 1_000_000;
      insertProof.run(
        mintBurnConfigKey(config), mintBurnScanFingerprint(config), config.chain.chainId,
        config.startBlock, toBlock, proofEnd - 90 * 86400, proofEnd, toBlock, proofEnd,
      );
    }
    const event = makeMintBurnRow({
      id: "pyusd-extended-only", stablecoin_id: "pyusd-paypal", symbol: "PYUSD", timestamp: extendedOutputAt,
    });
    insertEvent(sqlite, event);
    const insertRun = sqlite.prepare(
      "INSERT INTO cron_runs (job, started_at, duration_ms, status, item_count, metadata) VALUES (?,?,?,?,?,?)",
    );
    insertRun.run("sync-mint-burn", now - 60, 1_000, "ok", 2, "{}");
    insertRun.run("sync-mint-burn-extended", extendedOutputAt, 1_000, "ok", 2, "{}");

    const response = await handleMintBurnEvents(db, new URL("https://x/api/mint-burn-events?stablecoin=pyusd-paypal"));
    const body = (await response.json()) as { events: Array<{ id: string }> };
    expect(body.events.map((entry) => entry.id)).toEqual(["pyusd-extended-only"]);

    // ADR-30/R3: the freshness verdict names the generation for the served rows.
    const ageHeader = response.headers.get("X-Data-Age");
    const age = ageHeader === "unavailable" ? Number.POSITIVE_INFINITY : Number(ageHeader);
    expect(age).toBeGreaterThanOrEqual(3 * 86400 - 60);
    expect(response.headers.get("Warning")).toMatch(/^110 /);
    expect(response.headers.get("Cache-Control") ?? "").toContain("no-store");
  });
});

registerStablecoinParameterContract({
  name: "mint/burn events",
  path: "/api/mint-burn-events",
  invoke: handleMintBurnEvents,
  missingParameterError: "Missing required parameter: stablecoin",
});
