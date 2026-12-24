import { encodeAbiParameters, numberToHex, parseAbiParameters } from "viem/utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { CgPool } from "../../../lib/coingecko-onchain";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { createCgPoolValuer } from "../coingecko-pool-value";
import { upsertStagedPools } from "../persistence";
import {
  planStalePoolRefreshBatches,
  refreshStaleRegistryPools,
  STALE_POOL_REFRESH_POLICY,
  type StalePoolRefreshCandidate,
  type StalePoolRefreshDependencies,
} from "../refresh-stale-pools";
import { coinGeckoPool, stagedPool } from "./discovery.test-support";
import { COINGECKO_FLOOR_CAPTURES, COINGECKO_VALUE_CAPTURES } from "../../dex-liquidity/__tests__/fixtures/pool-value-captures";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => { fixtures.closeAll(); vi.useRealTimers(); });

const NOW = 1_800_000_000;
const HOUR = 3600;
const USDC = {
  ethereum: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  base: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  ink: "0x2d270e6886d130d724215a266106e6832161eaed",
  elysium: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
  optimism: "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
  polygon: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
  solana: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
} as const;
const STABLECOINS = [{
  id: "usdc-circle",
  contracts: Object.entries(USDC).map(([chain, address]) => ({ chain, address })),
}];

function addr(prefix: string, index: number): string {
  return `0x${prefix}${index.toString(16).padStart(40 - prefix.length, "0")}`;
}

async function seed(db: D1Database, rows: Array<Parameters<typeof stagedPool>[0]>): Promise<void> {
  await upsertStagedPools(db, rows.map((row) => stagedPool({
    stablecoinId: "usdc-circle", source: "cg_onchain", chain: "ethereum", ...row,
    discoveredAt: (row?.refreshedAt ?? NOW) - HOUR,
  })));
}

/** A coherent CG pool with USDC as the base leg. */
function usdcPool(chain: keyof typeof USDC, poolAddress: string, overrides: Parameters<typeof coinGeckoPool>[0] = {}): CgPool {
  return coinGeckoPool({
    address: poolAddress, network: "net", baseToken: USDC[chain], quoteToken: addr("ee", 1),
    basePrice: "1.0001", quotePrice: "0.9999", reserve: "2000000", volume: "750000", dex: "uniswap-v3",
    ...overrides,
  }) as CgPool;
}

function makeDeps(
  respond: (network: string, addresses: readonly string[]) => Promise<{ transportOk: boolean; schemaDegraded: boolean; pools: CgPool[] }>,
  options: { circuitAllowed?: boolean; circuitAfter?: "closed" | "open" } = {},
) {
  const closed = { state: "closed", consecutiveFailures: 0, lastFailureAt: null, openedAt: null };
  const deps = {
    shouldAttemptFetch: vi.fn(async () => options.circuitAllowed ?? true),
    recordOutcome: vi.fn(async (_db: D1Database, _source: string, _success: boolean) =>
      ({ before: closed, after: { ...closed, state: options.circuitAfter ?? "closed" } })),
    fetchCgPoolsByAddressesWithStatus: vi.fn(async (network: string, addresses: readonly string[]) => respond(network, addresses)),
    sleepWithSignal: vi.fn(async () => undefined),
  };
  return deps as typeof deps & StalePoolRefreshDependencies;
}

function refreshFixturePools(db: Parameters<typeof refreshStaleRegistryPools>[0]["db"], deps: ReturnType<typeof makeDeps>, nowSec = NOW) {
  return refreshStaleRegistryPools({
    db, cgApiKey: "key", stablecoins: STABLECOINS, nowSec, deadlineMs: Date.now() + 60_000, dependencies: deps,
  });
}

function registryRows(sqlite: { prepare(sql: string): { all(): unknown[] } }) {
  return sqlite.prepare(
    "SELECT pool_id, source, tvl_usd, volume_24h, refreshed_at FROM dex_pool_registry ORDER BY pool_id, source",
  ).all();
}

describe("refreshStaleRegistryPools", () => {
  it.each([false, true])("does not back off locally rejected ids (mixed=%s)", async (mixed) => {
    const { sqlite, db } = fixtures.open(), good = addr("aa", 1), bad = "bad/id";
    await seed(db, ["bad-id", ...(mixed ? [good] : [])].map((id) => ({ poolId: `ethereum:${id}`, refreshedAt: NOW - 48 * HOUR })));
    sqlite.prepare("UPDATE dex_pool_registry SET pool_id = ? WHERE pool_id = ?").run(`ethereum:${bad}`, "ethereum:bad-id");
    const previous = JSON.stringify({ [`ethereum:${bad}`]: { misses: 1, at: NOW - 24 * HOUR, reason: "notReturned" } });
    sqlite.prepare("INSERT INTO kv_config (key, value) VALUES ('dex_stale_pool_refresh_backoff', ?)").run(previous);
    const deps = makeDeps(async () => ({ transportOk: true, schemaDegraded: false, rejectedAddresses: [bad], pools: mixed ? [usdcPool("ethereum", good)] : [] }));
    const summary = await refreshFixturePools(db, deps);
    expect(summary).toMatchObject({ requests: Number(mixed), refreshed: Number(mixed), failures: { unaddressableId: 1, invalidRow: 0 } });
    expect(deps.recordOutcome).toHaveBeenCalledTimes(Number(mixed));
    expect(sqlite.prepare("SELECT value FROM kv_config WHERE key = 'dex_stale_pool_refresh_backoff'").get()!.value).toBe(previous);
  });

  it("refreshes due CG-family and Slipstream pools stale-first by retained TVL", async () => {
    const { sqlite, db } = fixtures.open();
    const p = (index: number) => addr("aa", index);
    const b = (index: number) => addr("bb", index);
    await seed(db, [
      { poolId: `ethereum:${p(1)}`, tvlUsd: 5_000_000, refreshedAt: NOW - 30 * HOUR },
      { poolId: `ethereum:${p(2)}`, tvlUsd: 50_000_000, refreshedAt: NOW - 21 * HOUR },
      { poolId: `ethereum:${p(3)}`, tvlUsd: 1_000_000, refreshedAt: NOW - 100 * HOUR, source: "gecko_terminal" },
      { poolId: `ethereum:${p(4)}`, tvlUsd: 90_000_000, refreshedAt: NOW - 2 * HOUR },
      { poolId: `ethereum:${p(5)}`, tvlUsd: 99_000_000, refreshedAt: NOW - 15 * 24 * HOUR },
      { poolId: `ethereum:${p(6)}`, tvlUsd: 80_000_000, refreshedAt: NOW - 30 * HOUR, source: "dl" },
      { poolId: `base:${b(1)}`, chain: "base", source: "direct_api", poolType: "aerodrome-slipstream-1bp", tvlUsd: 20_000_000, refreshedAt: NOW - HOUR },
      { poolId: `base:${b(2)}`, chain: "base", source: "direct_api", poolType: "aerodrome-slipstream-5bp", tvlUsd: 30_000_000, refreshedAt: NOW - HOUR },
      { poolId: `base:${b(2)}`, chain: "base", tvlUsd: 30_000_000, refreshedAt: NOW - HOUR },
      { poolId: `base:${b(3)}`, chain: "base", source: "direct_api", poolType: "aerodrome-volatile", tvlUsd: 40_000_000, refreshedAt: NOW - HOUR },
      { poolId: `optimism:${b(4)}`, chain: "optimism", source: "direct_api", poolType: "velodrome-slipstream-5bp", tvlUsd: 3_000_000, refreshedAt: NOW - HOUR },
    ]);
    const chainByNetwork: Record<string, keyof typeof USDC> = { eth: "ethereum", base: "base" };
    const deps = makeDeps(async (network, addresses) => ({
      transportOk: true,
      schemaDegraded: false,
      pools: addresses.map((address) => usdcPool(chainByNetwork[network]!, address, { dex: "aerodrome-slipstream" })),
    }));

    const summary = await refreshFixturePools(db, deps);

    expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([network, addresses]) => [network, addresses])).toEqual([
      ["base", [b(1)]],
      ["eth", [p(1), p(3), p(2)]],
    ]);
    expect(summary).toMatchObject({
      outcome: "completed", poolsDue: 4, poolsSelected: 4, requests: 2, refreshed: 4, failed: 0, deferred: 0,
      stalePoolsRemaining: 0, staleTvlRemaining: 0,
    });
    const rows = registryRows(sqlite);
    expect(rows).toEqual(expect.arrayContaining([
      { pool_id: `base:${b(1)}`, source: "cg_onchain", tvl_usd: 2_000_000, volume_24h: 750_000, refreshed_at: NOW },
      { pool_id: `ethereum:${p(3)}`, source: "cg_onchain", tvl_usd: 2_000_000, volume_24h: 750_000, refreshed_at: NOW },
      { pool_id: `ethereum:${p(4)}`, source: "cg_onchain", tvl_usd: 90_000_000, volume_24h: 1_000, refreshed_at: NOW - 2 * HOUR },
      { pool_id: `ethereum:${p(5)}`, source: "cg_onchain", tvl_usd: 99_000_000, volume_24h: 1_000, refreshed_at: NOW - 15 * 24 * HOUR },
    ]));
    expect(rows).not.toContainEqual(expect.objectContaining({ pool_id: `base:${b(3)}`, source: "cg_onchain" }));
    expect(rows).not.toContainEqual(expect.objectContaining({ pool_id: `optimism:${b(4)}`, source: "cg_onchain" }));
  });

  it("stores what the balances are worth at independent prices and withholds Tempo exchange pairs", async () => {
    const { sqlite, db } = fixtures.open();
    const read = async (pricesUp: boolean) => {
      await seed(db, COINGECKO_VALUE_CAPTURES.map(({ chain, pool }) => ({
        poolId: `${chain}:${pool}`, chain, stablecoinId: "usdt-tether", tvlUsd: 5_000_000, refreshedAt: NOW - 30 * HOUR,
      })));
      vi.stubGlobal("fetch", vi.fn(async () => pricesUp ? Response.json({ coins: Object.fromEntries(COINGECKO_VALUE_CAPTURES.map(({ chain, other, price }) =>
        [`${chain}:${other}`, { decimals: 18, symbol: "T", price, timestamp: NOW, confidence: 0.99 }])) }) : new Response("", { status: 404 })));
      const { failures } = await refreshStaleRegistryPools({
        db, cgApiKey: "key", nowSec: NOW, deadlineMs: Date.now() + 60_000,
        stablecoins: [{ id: "usdt-tether", contracts: COINGECKO_VALUE_CAPTURES.map(({ chain, usdt }) => ({ chain, address: usdt })) }],
        valuePools: createCgPoolValuer(db, async () => new Map([["usdt-tether", 1]]),
          new Map(COINGECKO_VALUE_CAPTURES.map(({ chain, usdt }) => [`${chain}:${usdt}`, "usdt-tether"]))),
        dependencies: makeDeps(async (_network, [address]) => {
          const row = COINGECKO_VALUE_CAPTURES.find(({ pool }) => pool === address)!;
          const pool = coinGeckoPool({ address, baseToken: row.usdt, quoteToken: row.other, reserve: row.reserve, volume: "0", dex: row.dex });
          Object.assign(pool.attributes, { base_token_balance: row.balances[0], quote_token_balance: row.balances[1] });
          return { transportOk: true, schemaDegraded: false, pools: [pool as CgPool] };
        }),
      });
      vi.unstubAllGlobals();
      return { transport: failures.transport, tempo: failures.sharedExchangeBalance,
        tvl: registryRows(sqlite).map((row) => Math.round((row as { tvl_usd: number }).tvl_usd)) };
    };

    expect(await read(false)).toEqual({ transport: 2, tempo: 1, tvl: [5_000_000, 5_000_000, 5_000_000] });
    sqlite.exec("DELETE FROM kv_config");
    expect(await read(true)).toEqual({ transport: 0, tempo: 1, tvl: [13_052_143, 137, 5_000_000] });
  });

  it("bounds an untraded pool by what its own contract holds on chain", async () => {
    const savUsd = "0x06d47f3fb376649c3a9dafe069b3d6e35572219e", avUsd = "0x24de8771bc5ddb3362db529fc3358f2df3a0e346";
    // savUSD / avUSD on Trader Joe, block 103951160: CoinGecko still lists the balances from before the pool was drained.
    const pool = (address: string, dex = "traderjoe-v2-2-avalanche", volume = "0.0") => {
      const row = coinGeckoPool({ address, baseToken: savUsd, quoteToken: avUsd, reserve: "1041916.8639", volume, dex });
      Object.assign(row.attributes, { base_token_balance: "0.000002208904753698", quote_token_balance: "1000175.35837324" });
      return row as CgPool;
    };
    const [drained, traded, shared] = [addr("b7", 1), addr("b7", 2), addr("b7", 3)] as const;
    const value = async (held: readonly bigint[] | null) => {
      const { db } = fixtures.open();
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => held == null ? new Response("", { status: 404 }) : Response.json({
        jsonrpc: "2.0", id: (JSON.parse(String(init?.body)) as { id: number }).id,
        result: encodeAbiParameters(parseAbiParameters("(bool success, bytes returnData)[]"),
          [held.flatMap((raw) => [raw, 18n]).map((word) => ({ success: true, returnData: numberToHex(word, { size: 32 }) }))]),
      }));
      vi.stubGlobal("fetch", fetchMock);
      const values = await createCgPoolValuer(db, async () => new Map([["avusd-avant", 1], ["savusd-avant", 1.2265]]),
        new Map([[`avalanche:${savUsd}`, "savusd-avant"], [`avalanche:${avUsd}`, "avusd-avant"]]),
        new Map([["avalanche", { chainId: "avalanche", chainName: "Avalanche", type: "evm", explorerUrl: "", endpoints: [{ url: "https://rpc.test",
          operator: "public", keyed: false, position: "registry", stateHistory: "unknown", logsHistory: "unknown" }] }]]),
      )("avalanche", [pool(drained), pool(traded, undefined, "750.5"), pool(shared, "fluid-avalanche")]);
      vi.unstubAllGlobals();
      return [drained, traded, shared].map((address) => values.get(address));
    };

    const [bounded, ...untouched] = await value([55_616_336_861_954_576_630n, 226_405_310_206_286_759_667n]);
    expect(bounded).toBeCloseTo(226.4053, 3);
    expect(untouched).toEqual([1_041_916.8639, 1_041_916.8639]);
    // Half withdrawn: the tracked side alone would pass as 45% of the old value.
    expect((await value([0n, 600_000n * 10n ** 18n]))[0]).toBe(600_000);
    // Neither a failed read nor a double zero is evidence: the retained row stands.
    expect((await value(null))[0]).toBeNull();
    expect((await value([0n, 0n]))[0]).toBeNull();
  });

  it("records a reserve below the floor and ignores a zero that either side's balance contradicts", async () => {
    const { sqlite, db } = fixtures.open();
    await seed(db, COINGECKO_FLOOR_CAPTURES.map(([chain, pool]) => ({ poolId: `${chain}:${pool}`, chain, tvlUsd: 5_000_000, refreshedAt: NOW - 30 * HOUR })));
    const summary = await refreshStaleRegistryPools({
      db, cgApiKey: "key", nowSec: NOW, deadlineMs: Date.now() + 60_000,
      stablecoins: [{ id: "usdc-circle", contracts: COINGECKO_FLOOR_CAPTURES.map(([chain, , address]) => ({ chain, address })) }],
      dependencies: makeDeps(async (_network, addresses) => ({ transportOk: true, schemaDegraded: false, pools: COINGECKO_FLOOR_CAPTURES
        .filter(([, address]) => addresses.includes(address)).map(([, address, baseToken, quoteToken, reserve, held, basePrice]) => {
          const pool = coinGeckoPool({ address, baseToken, quoteToken, basePrice, volume: "0.0" });
          Object.assign(pool.attributes, { reserve_in_usd: reserve, base_token_balance: held[0], quote_token_balance: held[1] });
          return pool as CgPool;
        }) })),
    });
    expect(summary).toMatchObject({ rowsWritten: 2, failures: { minTvl: 5 } });
    expect(new Map(registryRows(sqlite).map((row) => Object.values(row as object)).map(([id, , tvl]) => [id, tvl])))
      .toEqual(new Map(COINGECKO_FLOOR_CAPTURES.map(([chain, pool], index) => [`${chain}:${pool}`, [0, 32.5283][index] ?? 5_000_000])));
  });

  it("refreshes direct Aero rows on CoinGecko networks and leaves Arc unsupported", async () => {
    const { db } = fixtures.open();
    const a = (index: number) => addr("ae", index);
    await seed(db, [
      { poolId: `base:${a(1)}`, chain: "base", source: "direct_api", poolType: "aero-slipstream-1bp", tvlUsd: 20_000_000, refreshedAt: NOW - HOUR },
      { poolId: `base:${a(2)}`, chain: "base", source: "direct_api", poolType: "aero-stable", tvlUsd: 30_000_000, refreshedAt: NOW - HOUR },
      { poolId: `arc:${a(3)}`, chain: "arc", source: "direct_api", poolType: "aero-volatile", tvlUsd: 40_000_000, refreshedAt: NOW - HOUR },
      { poolId: `ink:${a(4)}`, chain: "ink", source: "direct_api", poolType: "aero-slipstream-1bp", tvlUsd: 10_000_000, refreshedAt: NOW - HOUR },
      { poolId: `elysium:${a(5)}`, chain: "elysium", source: "direct_api", poolType: "aero-slipstream-5bp", tvlUsd: 5_000_000, refreshedAt: NOW - HOUR },
    ]);
    const deps = makeDeps(async (network, addresses) => ({
      transportOk: true,
      schemaDegraded: false,
      pools: addresses.map((address) => usdcPool(network === "ink" ? "ink" : network === "elysium" ? "elysium" : "base", address, { dex: `aero-slipstream-${network}` })),
    }));

    await refreshFixturePools(db, deps);

    expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([network, addresses]) => [network, addresses])).toEqual([
      ["base", [a(2), a(1)]],
      ["ink", [a(4)]],
      ["elysium", [a(5)]],
    ]);
  });

  it("writes only admitted rows, reports each refusal by reason, and backs refused pools off", async () => {
    const { sqlite, db } = fixtures.open();
    const q = (index: number) => addr("cc", index);
    await seed(db, [1, 2, 3, 4, 5, 6].map((index) => ({
      poolId: `ethereum:${q(index)}`, tvlUsd: index * 1_000_000, refreshedAt: NOW - 48 * HOUR,
    })));
    const unparseable = usdcPool("ethereum", q(6));
    const respond = async () => ({
      transportOk: true,
      schemaDegraded: false,
      pools: [
        usdcPool("ethereum", q(1)),
        usdcPool("ethereum", q(2), { reserve: "0" }),
        { ...usdcPool("ethereum", q(3)), attributes: { ...usdcPool("ethereum", q(3)).attributes, base_token_price_quote_token: "1.2" } } as CgPool,
        usdcPool("ethereum", q(4), { basePrice: "1.6" }),
        // q(5) is not returned by the provider; q(6) comes back without a DEX id.
        { ...unparseable, relationships: { ...unparseable.relationships, dex: undefined } } as unknown as CgPool,
      ],
    });
    const run = (nowSec: number, deps = makeDeps(respond)) => refreshFixturePools(db, deps, nowSec);

    const first = await run(NOW);

    expect(first).toMatchObject({
      refreshed: 1, failed: 5, backedOff: 0, stalePoolsRemaining: 5, staleTvlRemaining: 20_000_000,
      failures: {
        transport: 0, notReturned: 1, parseFailed: 1, poolIdMismatch: 0, untrackedToken: 0, blockedDex: 0,
        minTvl: 1, incoherentPrice: 1, implausiblePrice: 1, turnoverCeiling: 0, invalidRow: 0,
      },
    });
    expect(sqlite.prepare("SELECT pool_id FROM dex_pool_registry WHERE refreshed_at = ?").all(NOW))
      .toEqual([{ pool_id: `ethereum:${q(1)}` }]);

    // Refused pools stay due and stale, but spend no request and no failure until their retry time.
    const idle = makeDeps(respond);
    const next = await run(NOW + 2 * HOUR, idle);
    expect(next).toMatchObject({
      outcome: "no-due-pools", poolsDue: 5, backedOff: 5, backedOffTvl: 20_000_000, requests: 0, failed: 0,
      stalePoolsRemaining: 5,
    });
    expect(idle.fetchCgPoolsByAddressesWithStatus).not.toHaveBeenCalled();

    // First retry one backoff base later (minus half a tick of jitter slack); the delay then doubles.
    const retry = await run(NOW + STALE_POOL_REFRESH_POLICY.backoffBaseSec - HOUR);
    expect(retry).toMatchObject({ requests: 1, failed: 5, backedOff: 0 });
    const backoff = JSON.parse(String(sqlite.prepare("SELECT value FROM kv_config WHERE key = 'dex_stale_pool_refresh_backoff'").get()!.value));
    expect(backoff[`ethereum:${q(3)}`]).toEqual({
      misses: 2, at: NOW + STALE_POOL_REFRESH_POLICY.backoffBaseSec - HOUR, reason: "incoherentPrice",
    });
    expect(Object.keys(backoff)).toHaveLength(5);
    // Two backoff bases later the refused pools are still backed off; the one
    // request re-reads the admitted pool, due again past `dueAgeSec`.
    await expect(run(NOW + 2 * STALE_POOL_REFRESH_POLICY.backoffBaseSec)).resolves.toMatchObject({ requests: 1, backedOff: 5 });
  });

  it("retries a backed-off pool at once when another writer refreshed it after the miss, and never backs off transport failures", async () => {
    const { sqlite, db } = fixtures.open();
    const t = (index: number) => addr("ce", index);
    const missAt = NOW - 22 * HOUR;
    // Both pools missed three times; t(1) was then admitted by the cohort crawl and is due again.
    await seed(db, [
      { poolId: `ethereum:${t(1)}`, tvlUsd: 1_000_000, refreshedAt: NOW - 21 * HOUR },
      { poolId: `ethereum:${t(2)}`, tvlUsd: 2_000_000, refreshedAt: NOW - 48 * HOUR },
    ]);
    const entry = { misses: 3, at: missAt, reason: "notReturned" };
    sqlite.prepare("INSERT INTO kv_config (key, value) VALUES ('dex_stale_pool_refresh_backoff', ?)")
      .run(JSON.stringify({ [`ethereum:${t(1)}`]: entry, [`ethereum:${t(2)}`]: entry }));

    const failing = makeDeps(async () => ({ transportOk: false, schemaDegraded: false, pools: [] as CgPool[] }));
    const summary = await refreshFixturePools(db, failing);

    expect(failing.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([, addresses]) => addresses)).toEqual([[t(1)]]);
    expect(summary).toMatchObject({ poolsDue: 2, backedOff: 1, failed: 1, failures: expect.objectContaining({ transport: 1 }) });
    const backoff = JSON.parse(String(sqlite.prepare("SELECT value FROM kv_config WHERE key = 'dex_stale_pool_refresh_backoff'").get()!.value));
    expect(backoff).toEqual({ [`ethereum:${t(2)}`]: entry });
  });

  it("keeps valid entries of a corrupt backoff row, attempts the rest, and rewrites the row as valid JSON", async () => {
    const { sqlite, db } = fixtures.open();
    const m = (index: number) => addr("c1", index);
    await seed(db, [1, 2, 3, 4].map((index) => ({ poolId: `ethereum:${m(index)}`, tvlUsd: index * 1_000_000, refreshedAt: NOW - 48 * HOUR })));
    const readRow = () => String(sqlite.prepare("SELECT value FROM kv_config WHERE key = 'dex_stale_pool_refresh_backoff'").get()!.value);
    const valid = { misses: 1, at: NOW - HOUR, reason: "minTvl" };
    sqlite.prepare("INSERT INTO kv_config (key, value) VALUES ('dex_stale_pool_refresh_backoff', ?)").run(JSON.stringify({
      [`ethereum:${m(1)}`]: valid,
      [`ethereum:${m(2)}`]: { misses: 0, at: NOW - HOUR, reason: "minTvl" },
      [`ethereum:${m(3)}`]: { misses: 1, at: NOW - HOUR, reason: "bogus" },
      [`ethereum:${m(4)}`]: "not-an-entry",
    }));
    const notReturned = () => makeDeps(async () => ({ transportOk: true, schemaDegraded: false, pools: [] }));

    const deps = notReturned();
    await expect(refreshFixturePools(db, deps)).resolves.toMatchObject({ backedOff: 1, failed: 3 });
    expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls[0]![1]).toEqual([m(4), m(3), m(2)]);
    const rewritten = JSON.parse(readRow());
    expect(rewritten[`ethereum:${m(1)}`]).toEqual(valid);
    expect(rewritten[`ethereum:${m(4)}`]).toEqual({ misses: 1, at: NOW, reason: "notReturned" });

    // An unparseable row degrades to "no backoff": every due pool is attempted and the row is replaced.
    sqlite.prepare("UPDATE kv_config SET value = '{not json' WHERE key = 'dex_stale_pool_refresh_backoff'").run();
    const all = notReturned();
    await expect(refreshFixturePools(db, all)).resolves.toMatchObject({ backedOff: 0, failed: 4 });
    expect(Object.keys(JSON.parse(readRow()))).toHaveLength(4);
  });

  it("prunes the lowest-TVL backoff entries when the state row would exceed its ceiling", async () => {
    const { sqlite, db } = fixtures.open();
    const c = (index: number) => addr("cd", index);
    await seed(db, [1, 2, 3].map((index) => ({ poolId: `ethereum:${c(index)}`, tvlUsd: index * 1_000_000, refreshedAt: NOW - 48 * HOUR })));
    // Each entry serializes to ~106 bytes, so this ceiling fits two.
    const policy = STALE_POOL_REFRESH_POLICY as { backoffMaxRowBytes: number };
    const ceiling = policy.backoffMaxRowBytes;
    policy.backoffMaxRowBytes = 250;
    try {
      const summary = await refreshStaleRegistryPools({
        db, cgApiKey: "key", stablecoins: STABLECOINS, nowSec: NOW, deadlineMs: Date.now() + 60_000,
        dependencies: makeDeps(async () => ({ transportOk: true, schemaDegraded: false, pools: [] })),
      });
      expect(summary).toMatchObject({ failed: 3, backoffPruned: 1 });
    } finally {
      policy.backoffMaxRowBytes = ceiling;
    }
    const row = String(sqlite.prepare("SELECT value FROM kv_config WHERE key = 'dex_stale_pool_refresh_backoff'").get()!.value);
    expect(row.length).toBeLessThanOrEqual(250);
    expect(Object.keys(JSON.parse(row)).sort()).toEqual([`ethereum:${c(2)}`, `ethereum:${c(3)}`]);
  });

  it("drops attributions without a tracked deployment and never counts dropped rows or mismatched ids as refreshed", async () => {
    const { sqlite, db } = fixtures.open();
    const u = (index: number) => addr("cf", index);
    const solanaPool = "So1anaPooLAddressWithMixedCase1111111111111";
    await seed(db, [
      { poolId: `ethereum:${u(1)}`, stablecoinId: "frozen-coin", tvlUsd: 9_000_000, refreshedAt: NOW - 48 * HOUR },
      { poolId: `ethereum:${u(2)}`, tvlUsd: 2_000_000, refreshedAt: NOW - 48 * HOUR },
      { poolId: `ethereum:${u(2)}`, stablecoinId: "frozen-coin", tvlUsd: 2_000_000, refreshedAt: NOW - 48 * HOUR },
      { poolId: `ethereum:${u(3)}`, tvlUsd: 1_000_000, refreshedAt: NOW - 48 * HOUR },
      { poolId: `solana:${solanaPool}`, chain: "solana", tvlUsd: 500_000, refreshedAt: NOW - 48 * HOUR },
    ]);
    const deps = makeDeps(async (network, addresses) => ({
      transportOk: true,
      schemaDegraded: false,
      pools: network === "solana"
        ? [usdcPool("solana", solanaPool.toLowerCase())]
        : addresses.map((address) => usdcPool("ethereum", address, address === u(3) ? { reserve: "20000000000" } : {})),
    }));

    const summary = await refreshFixturePools(db, deps);

    expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([network, addresses]) => [network, addresses])).toEqual([
      ["eth", [u(2), u(3)]],
      ["solana", [solanaPool]],
    ]);
    expect(summary).toMatchObject({
      poolsDue: 3, untrackedPools: 1, refreshed: 1, failed: 2,
      failures: expect.objectContaining({ invalidRow: 1, poolIdMismatch: 1 }),
    });
    expect(sqlite.prepare("SELECT pool_id, stablecoin_id FROM dex_pool_registry WHERE refreshed_at = ?").all(NOW))
      .toEqual([{ pool_id: `ethereum:${u(2)}`, stablecoin_id: "usdc-circle" }]);
  });

  it("never selects blocked DEX rows, so they spend no request and count as no stale TVL", async () => {
    const { sqlite, db } = fixtures.open();
    const n = (index: number) => addr("ab", index);
    await seed(db, [
      { poolId: `ethereum:${n(1)}`, protocol: "near-intents", dexId: "near-intents", tvlUsd: 120_000_000, refreshedAt: NOW - 48 * HOUR },
      { poolId: `ethereum:${n(2)}`, tvlUsd: 3_000_000, refreshedAt: NOW - 48 * HOUR },
    ]);
    const deps = makeDeps(async (_network, addresses) => ({
      transportOk: true,
      schemaDegraded: false,
      pools: addresses.map((address) => usdcPool("ethereum", address)),
    }));

    const summary = await refreshFixturePools(db, deps);

    expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([, addresses]) => addresses)).toEqual([[n(2)]]);
    expect(summary).toMatchObject({ poolsDue: 1, refreshed: 1, stalePoolsRemaining: 0, staleTvlRemaining: 0 });
    expect(sqlite.prepare("SELECT refreshed_at FROM dex_pool_registry WHERE pool_id = ?").all(`ethereum:${n(1)}`))
      .toEqual([{ refreshed_at: NOW - 48 * HOUR }]);
  });

  it("stores a zero volume only when the provider also reports zero 24h trades", async () => {
    const { sqlite, db } = fixtures.open();
    const z = (index: number) => addr("fa", index);
    await seed(db, [1, 2, 3, 4].map((index) => ({ poolId: `ethereum:${z(index)}`, tvlUsd: 5_000_000, refreshedAt: NOW - 48 * HOUR })));
    const withAttributes = (index: number, attributes: Record<string, unknown>) => {
      const pool = usdcPool("ethereum", z(index));
      return { ...pool, attributes: { ...pool.attributes, ...attributes } } as CgPool;
    };
    const deps = makeDeps(async () => ({
      transportOk: true,
      schemaDegraded: false,
      pools: [
        withAttributes(1, { volume_usd: { h24: "0.0" }, transactions: { h24: { buys: 0, sells: 0 } } }),
        withAttributes(2, { volume_usd: { h24: "0.0" }, transactions: { h24: { buys: 3, sells: 1 } } }),
        withAttributes(3, { volume_usd: { h24: null }, transactions: { h24: { buys: null, sells: null } } }),
        withAttributes(4, { volume_usd: { h24: "0.0" } }),
      ],
    }));

    await refreshFixturePools(db, deps);

    expect(sqlite.prepare("SELECT pool_id, volume_24h, refreshed_at FROM dex_pool_registry ORDER BY pool_id").all()).toEqual([
      { pool_id: `ethereum:${z(1)}`, volume_24h: 0, refreshed_at: NOW },
      { pool_id: `ethereum:${z(2)}`, volume_24h: null, refreshed_at: NOW },
      { pool_id: `ethereum:${z(3)}`, volume_24h: null, refreshed_at: NOW },
      { pool_id: `ethereum:${z(4)}`, volume_24h: null, refreshed_at: NOW },
    ]);
  });

  it("stops at the run budget and leaves the lowest-TVL remainder due for the next run", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const { db } = fixtures.open();
    const r = (index: number) => addr("dd", index);
    await seed(db, Array.from({ length: 31 }, (_, index) => ({
      poolId: `ethereum:${r(index)}`, tvlUsd: (index + 1) * 100_000, refreshedAt: NOW - 30 * HOUR,
    })));
    const deps = makeDeps(async (_network, addresses) => {
      vi.setSystemTime(Date.now() + 5_000);
      return { transportOk: true, schemaDegraded: false, pools: addresses.map((address) => usdcPool("ethereum", address)) };
    });

    const first = await refreshStaleRegistryPools({
      db, cgApiKey: "key", stablecoins: STABLECOINS, nowSec: NOW, dependencies: deps,
      deadlineMs: Date.now() + STALE_POOL_REFRESH_POLICY.requestTimeoutMs + 1_000,
    });

    expect(first).toMatchObject({
      outcome: "stopped-budget", poolsDue: 31, poolsSelected: 31, requests: 1, refreshed: 30, deferred: 1,
      stalePoolsRemaining: 1, staleTvlRemaining: 100_000,
    });
    expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls[0]![1]).toEqual(
      Array.from({ length: 30 }, (_, index) => r(30 - index)),
    );

    const next = await refreshFixturePools(db, deps, NOW + 2 * HOUR);
    expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls[1]![1]).toEqual([r(0)]);
    expect(next).toMatchObject({ outcome: "completed", poolsDue: 1, refreshed: 1, stalePoolsRemaining: 0 });
  });

  it("ends the pass after consecutive provider failures without throwing", async () => {
    const { db } = fixtures.open();
    await seed(db, ["ethereum", "base", "optimism", "polygon"].map((chain, index) => ({
      poolId: `${chain}:${addr("ab", index)}`, chain, tvlUsd: 3_000_000 - index * 1_000_000 + 1_000, refreshedAt: NOW - 30 * HOUR,
    })));
    let calls = 0;
    const deps = makeDeps(async () => {
      calls += 1;
      if (calls === 2) throw new DOMException("timed out", "TimeoutError");
      return { transportOk: false, schemaDegraded: false, pools: [] };
    });

    const summary = await refreshFixturePools(db, deps);

    expect(summary).toMatchObject({
      outcome: "stopped-provider-failures", requests: 3, refreshed: 0, failed: 3, deferred: 1, stalePoolsRemaining: 4,
    });
    expect(deps.recordOutcome.mock.calls.map((call) => call[2])).toEqual([false, false, false]);
  });

  it("skips an open circuit and stops when a request trips it", async () => {
    const { db } = fixtures.open();
    await seed(db, [
      { poolId: `ethereum:${addr("ef", 1)}`, tvlUsd: 2_000_000, refreshedAt: NOW - 30 * HOUR },
      { poolId: `base:${addr("ef", 2)}`, chain: "base", tvlUsd: 1_000_000, refreshedAt: NOW - 30 * HOUR },
    ]);
    const failing = async () => ({ transportOk: false, schemaDegraded: false, pools: [] as CgPool[] });

    const closedCircuit = makeDeps(failing, { circuitAllowed: false });
    await expect(refreshFixturePools(db, closedCircuit)).resolves.toMatchObject({ outcome: "skipped-circuit-open", requests: 0, deferred: 2, staleTvlRemaining: 3_000_000 });
    expect(closedCircuit.fetchCgPoolsByAddressesWithStatus).not.toHaveBeenCalled();

    const tripping = makeDeps(failing, { circuitAfter: "open" });
    await expect(refreshFixturePools(db, tripping)).resolves.toMatchObject({ outcome: "stopped-circuit-opened", requests: 1, failed: 1, deferred: 1 });
  });

  it("reports a registry read failure as a failed pass instead of throwing", async () => {
    const db = makeNoopD1({
      prepare: () => ({ bind: () => ({ all: async () => { throw new Error("D1_ERROR: overloaded"); } }) }),
    });

    await expect(refreshStaleRegistryPools({
      db, cgApiKey: "key", stablecoins: STABLECOINS, nowSec: NOW, deadlineMs: Date.now() + 60_000, dependencies: makeDeps(async () => {
        throw new Error("unreachable");
      }),
    })).resolves.toMatchObject({ outcome: "failed", error: "D1_ERROR: overloaded", requests: 0 });
  });
});

describe("planStalePoolRefreshBatches", () => {
  it("packs same-network pools in priority order and caps the request count", () => {
    const candidate = (poolId: string, network: string): StalePoolRefreshCandidate => ({
      poolId, network, chain: network, address: poolId, tvlUsd: 1, expired: true, stablecoinIds: ["usdc-circle"],
    });
    const ordered = [candidate("a1", "a"), candidate("b1", "b"), candidate("a2", "a"), candidate("a3", "a"), candidate("c1", "c")];

    expect(planStalePoolRefreshBatches(ordered, 2, 2).map((batch) => batch.candidates.map((entry) => entry.poolId)))
      .toEqual([["a1", "a2"], ["b1"]]);
    expect(planStalePoolRefreshBatches(Array.from({ length: 3 }, () => candidate(":".repeat(200), "a")), 3)
      .map((batch) => batch.candidates.length)).toEqual([2, 1]);
  });
});
