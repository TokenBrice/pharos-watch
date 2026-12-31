import { SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC } from "@shared/lib/chains/public-observation-cutoff";
import { encodeAbiParameters, numberToHex, parseAbiParameters } from "viem/utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import type { CgPool } from "../../../lib/coingecko-onchain";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { createCgPoolValuer } from "../coingecko-pool-value";
import { upsertStagedPools } from "../persistence";
import { planStalePoolRefreshBatches, refreshStaleRegistryPools, STALE_POOL_REFRESH_POLICY, type StalePoolRefreshCandidate, type StalePoolRefreshDependencies } from "../refresh-stale-pools";
import { coinGeckoPool, stagedPool } from "./discovery.test-support";
import { createIndependentTokenPriceMemo, flushIndependentTokenPriceMemo, loadIndependentTokenPrices } from "../../dex-liquidity/independent-pool-value";
import { mergeStagedPools } from "../../dex-liquidity/staging-merge";
import { createKnownPoolIdentityIndex } from "../../../lib/dex-liquidity-pool-identity/pool-identity";
import { COINGECKO_FLOOR_CAPTURES, COINGECKO_VALUE_CAPTURES } from "../../dex-liquidity/__tests__/fixtures/pool-value-captures";
const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => { fixtures.closeAll(); vi.useRealTimers(); });
const NOW = 1_800_000_000;
const HOUR = 3600;
const USDC = {
ethereum: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
base: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
arc: "0x3600000000000000000000000000000000000000",
soneium: "0xba9986d2381edf1da03b0b9c1f8b00dc4aacc369",
ton: "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs",
ink: "0x2d270e6886d130d724215a266106e6832161eaed",
elysium: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
optimism: "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
polygon: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
solana: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
} as const;
const EURC_ETH = "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c";
const STABLECOINS = [{ id: "usdc-circle", contracts: Object.entries(USDC).map(([chain, address]) => ({ chain, address })) }, { id: "eurc-circle", contracts: [{ chain: "ethereum", address: EURC_ETH }] }];
const addr = (p: string, i: number) => `0x${p}${i.toString(16).padStart(40 - p.length, "0")}`;
const seed = (db: D1Database, rows: Array<Parameters<typeof stagedPool>[0]>) => upsertStagedPools(db, rows.map((row) => stagedPool({ stablecoinId: "usdc-circle", source: "cg_onchain", chain: "ethereum", ...row, discoveredAt: (row?.refreshedAt ?? NOW) - HOUR })));
const usdcPool = (chain: keyof typeof USDC, poolAddress: string, overrides: Parameters<typeof coinGeckoPool>[0] = {}): CgPool => coinGeckoPool({ address: poolAddress, network: "net", baseToken: USDC[chain], quoteToken: addr("ee", 1), basePrice: "1.0001", quotePrice: "0.9999", reserve: "2000000", volume: "750000", dex: "uniswap-v3", ...overrides }) as CgPool;
function makeDeps(respond: (n: string, xs: readonly string[]) => Promise<{ transportOk: boolean; schemaDegraded: boolean; pools: CgPool[] }>, o: { circuitAllowed?: boolean; circuitAfter?: "closed" | "open" } = {}) {
const closed = { state: "closed", consecutiveFailures: 0, lastFailureAt: null, openedAt: null };
return {
shouldAttemptFetch: vi.fn(async () => o.circuitAllowed ?? true),
recordOutcome: vi.fn(async () => ({ before: closed, after: { ...closed, state: o.circuitAfter ?? "closed" } })),
fetchCgPoolsByAddressesWithStatus: vi.fn(async (n: string, xs: readonly string[]) => respond(n, xs)),
sleepWithSignal: vi.fn(async () => undefined),
} as unknown as StalePoolRefreshDependencies & { recordOutcome: ReturnType<typeof vi.fn>; fetchCgPoolsByAddressesWithStatus: ReturnType<typeof vi.fn> };
}
const refreshFixturePools = (db: Parameters<typeof refreshStaleRegistryPools>[0]["db"], dependencies: ReturnType<typeof makeDeps>, nowSec = NOW) => refreshStaleRegistryPools({ db, cgApiKey: "key", stablecoins: STABLECOINS, nowSec, deadlineMs: Date.now() + 60_000, dependencies });
const ok = (pools: CgPool[], extra: Record<string, unknown> = {}) => ({ transportOk: true, schemaDegraded: false, pools, ...extra });
const failRes = () => ({ transportOk: false, schemaDegraded: false, pools: [] as CgPool[] });
const BACKOFF_KEY = "dex_stale_pool_refresh_backoff";
type SqliteLike = { prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): Record<string, unknown> | undefined; run(...args: unknown[]): unknown } };
const setKv = (s: SqliteLike, k: string, v: string) => s.prepare("INSERT OR REPLACE INTO kv_config (key, value) VALUES (?, ?)").run(k, v);
const getKv = (s: SqliteLike, k: string) => String(s.prepare("SELECT value FROM kv_config WHERE key = ?").get(k)!.value);
const registryRows = (s: SqliteLike) => s.prepare("SELECT pool_id, source, tvl_usd, volume_24h, refreshed_at FROM dex_pool_registry ORDER BY pool_id, source").all();
describe("refreshStaleRegistryPools", () => {
it.each([false, true])("does not back off locally rejected ids (mixed=%s)", async (mixed) => {
const { sqlite, db } = fixtures.open(), good = addr("aa", 1), bad = "bad/id"; await seed(db, ["bad-id", ...(mixed ? [good] : [])].map((id) => ({ poolId: `ethereum:${id}`, refreshedAt: NOW - 48 * HOUR })));
sqlite.prepare("UPDATE dex_pool_registry SET pool_id = ? WHERE pool_id = ?").run(`ethereum:${bad}`, "ethereum:bad-id"); const previous = JSON.stringify({ [`ethereum:${bad}`]: { misses: 1, at: NOW - 24 * HOUR, reason: "notReturned" } }); setKv(sqlite, BACKOFF_KEY, previous); const deps = makeDeps(async () => ok(mixed ? [usdcPool("ethereum", good)] : [], { rejectedAddresses: [bad] }));
const summary = await refreshFixturePools(db, deps); expect(summary).toMatchObject({ requests: Number(mixed), refreshed: Number(mixed), failures: { unaddressableId: 1, invalidRow: 0 } }); expect(deps.recordOutcome).toHaveBeenCalledTimes(Number(mixed)); expect(getKv(sqlite, BACKOFF_KEY)).toBe(previous);
});
it("does not refresh Scroll registry rows after the public cutoff, without deleting history or penalizing the provider", async () => {
  const { sqlite, db } = fixtures.open(), scrollPool = addr("aa", 1), ethPool = addr("aa", 2), nowSec = SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC;
  const previous = nowSec - 30 * HOUR;
  await seed(db, [
    { poolId: `scroll:${scrollPool}`, chain: "scroll", refreshedAt: previous },
    { poolId: `ethereum:${ethPool}`, refreshedAt: previous },
  ]);
  const stablecoins = [{ id: "usdc-circle", contracts: [{ chain: "ethereum", address: USDC.ethereum }, { chain: "scroll", address: addr("ab", 3) }] }];
  const deps = makeDeps(async () => ok([usdcPool("ethereum", ethPool)]));
  await refreshStaleRegistryPools({ db, cgApiKey: "key", stablecoins, nowSec, deadlineMs: Date.now() + 60_000, dependencies: deps });
  expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([network, addresses]) => [network, addresses])).toEqual([["eth", [ethPool]]]);
  expect(deps.recordOutcome).toHaveBeenCalledTimes(1);
  expect(registryRows(sqlite)).toContainEqual(expect.objectContaining({ pool_id: `scroll:${scrollPool}`, refreshed_at: previous }));
});
it("spends no CoinGecko request on a retired DL-only registry row", async () => {
  const { db } = fixtures.open();
  await seed(db, [{ poolId: `ethereum:${addr("aa", 6)}`, source: "dl", tvlUsd: 8e7, volume24h: null, refreshedAt: NOW - 30 * HOUR }]);
  const deps = makeDeps(async () => ok([]));
  expect(await refreshFixturePools(db, deps)).toMatchObject({ poolsDue: 0, requests: 0 });
  expect(deps.fetchCgPoolsByAddressesWithStatus).not.toHaveBeenCalled();
});
it("refreshes due CG-family and Slipstream pools stale-first by retained TVL", async () => {
const { sqlite, db } = fixtures.open(), p = (i: number) => addr("aa", i), b = (i: number) => addr("bb", i);
await seed(db, [
{ poolId: `ethereum:${p(1)}`, tvlUsd: 5e6, refreshedAt: NOW - 30 * HOUR },
{ poolId: `ethereum:${p(2)}`, tvlUsd: 5e7, refreshedAt: NOW - 21 * HOUR },
{ poolId: `ethereum:${p(3)}`, tvlUsd: 1e6, refreshedAt: NOW - 100 * HOUR, source: "gecko_terminal" },
{ poolId: `ethereum:${p(4)}`, tvlUsd: 9e7, refreshedAt: NOW - 2 * HOUR },
{ poolId: `ethereum:${p(5)}`, tvlUsd: 99e6, refreshedAt: NOW - 15 * 24 * HOUR },
{ poolId: `ethereum:${p(6)}`, tvlUsd: 8e7, refreshedAt: NOW - 30 * HOUR, source: "dexscreener" },
{ poolId: `base:${b(1)}`, chain: "base", source: "direct_api", poolType: "aerodrome-slipstream-1bp", tvlUsd: 2e7, refreshedAt: NOW - HOUR },
{ poolId: `base:${b(2)}`, chain: "base", source: "direct_api", poolType: "aerodrome-slipstream-5bp", tvlUsd: 3e7, refreshedAt: NOW - HOUR },
{ poolId: `base:${b(2)}`, chain: "base", tvlUsd: 3e7, refreshedAt: NOW - HOUR },
{ poolId: `base:${b(3)}`, chain: "base", source: "direct_api", poolType: "aerodrome-volatile", tvlUsd: 4e7, refreshedAt: NOW - HOUR },
{ poolId: `optimism:${b(4)}`, chain: "optimism", source: "direct_api", poolType: "velodrome-slipstream-5bp", tvlUsd: 3e6, refreshedAt: NOW - HOUR },
]);
const deps = makeDeps(async (n, xs) => ok(xs.map((a) => usdcPool(n === "base" ? "base" : "ethereum", a, { dex: "aerodrome-slipstream" })))); const summary = await refreshFixturePools(db, deps), rows = registryRows(sqlite);
expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([n, xs]) => [n, xs])).toEqual([["base", [b(1)]], ["eth", [p(1), p(3), p(2)]], ["eth", [p(6)]]]); expect(summary).toMatchObject({ outcome: "completed", poolsDue: 5, poolsSelected: 5, requests: 3, refreshed: 5, failed: 0, deferred: 0, unreadSelected: 1, unreadRefreshed: 1, unreadDeferred: 0, stalePoolsRemaining: 0, staleTvlRemaining: 0 });
expect(rows).toEqual(expect.arrayContaining([
{ pool_id: `base:${b(1)}`, source: "cg_onchain", tvl_usd: 2e6, volume_24h: 75e4, refreshed_at: NOW },
{ pool_id: `ethereum:${p(3)}`, source: "cg_onchain", tvl_usd: 2e6, volume_24h: 75e4, refreshed_at: NOW },
{ pool_id: `ethereum:${p(4)}`, source: "cg_onchain", tvl_usd: 9e7, volume_24h: 1e3, refreshed_at: NOW - 2 * HOUR },
{ pool_id: `ethereum:${p(5)}`, source: "cg_onchain", tvl_usd: 99e6, volume_24h: 1e3, refreshed_at: NOW - 15 * 24 * HOUR },
]));
for (const id of [`base:${b(3)}`, `optimism:${b(4)}`]) expect(rows).not.toContainEqual(expect.objectContaining({ pool_id: id, source: "cg_onchain" }));
});
it("keeps quotes over omissions in either flush order but honors newer low confidence", async () => {
const { db } = fixtures.open(); const q = { price: 2, confidence: 1, timestamp: Math.floor(Date.now() / 1000) - 60 };
const read = async (coins: object) => {
const memo = createIndependentTokenPriceMemo(); vi.stubGlobal("fetch", async () => Response.json({ coins })); return { memo, prices: await loadIndependentTokenPrices(db, new Set(["a", "b", "c"]), undefined, undefined, memo) };
};
try {
const a = await read({ a: q, c: q }), b = await read({ b: q, c: { ...q, timestamp: q.timestamp + 1, confidence: 0 } });
for (const { memo } of [a, b]) await flushIndependentTokenPriceMemo(db, memo);
expect([...(await read({})).prices.values()]).toEqual([2, 2, null]);
} finally { vi.unstubAllGlobals(); }
});
it("stores what the balances are worth at independent prices and withholds Tempo exchange pairs", async () => {
const { sqlite, db } = fixtures.open(); vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 });
const read = async (pricesUp: boolean) => {
await seed(db, COINGECKO_VALUE_CAPTURES.map(({ chain, pool }) => ({ poolId: `${chain}:${pool}`, chain, stablecoinId: "usdt-tether", tvlUsd: 5_000_000, refreshedAt: NOW - 30 * HOUR })));
vi.stubGlobal("fetch", vi.fn(async () => pricesUp ? Response.json({ coins: Object.fromEntries(COINGECKO_VALUE_CAPTURES.map(({ chain, other, price }) => [`${chain}:${other}`, { decimals: 18, symbol: "T", price, timestamp: NOW, confidence: 0.99 }])) }) : new Response("", { status: 404 })));
const { failures } = await refreshStaleRegistryPools({
db, cgApiKey: "key", nowSec: NOW, deadlineMs: Date.now() + 60_000,
stablecoins: [{ id: "usdt-tether", contracts: COINGECKO_VALUE_CAPTURES.map(({ chain, usdt }) => ({ chain, address: usdt })) }],
valuePools: createCgPoolValuer(db, async () => new Map([["usdt-tether", 1]]), new Map(COINGECKO_VALUE_CAPTURES.map(({ chain, usdt }) => [`${chain}:${usdt}`, "usdt-tether"]))),
dependencies: makeDeps(async (_network, [address]) => {
const row = COINGECKO_VALUE_CAPTURES.find(({ pool }) => pool === address)!; const pool = coinGeckoPool({ address, baseToken: row.usdt, quoteToken: row.other, reserve: row.reserve, volume: "0", dex: row.dex }); Object.assign(pool.attributes, { base_token_balance: row.balances[0], quote_token_balance: row.balances[1] }); return { transportOk: true, schemaDegraded: false, pools: [pool as CgPool] };
}),
});
vi.unstubAllGlobals(); return { transport: failures.transport, tempo: failures.sharedExchangeBalance, tvl: registryRows(sqlite).map((row) => Math.round((row as { tvl_usd: number }).tvl_usd)) };
};
expect(await read(false)).toEqual({ transport: 2, tempo: 1, tvl: [5_000_000, 5_000_000, 5_000_000] }); sqlite.exec("DELETE FROM kv_config"); expect(await read(true)).toEqual({ transport: 0, tempo: 1, tvl: [13_052_143, 137, 5_000_000] });
});
it("bounds an untraded pool by what its own contract holds on chain", async () => {
const savUsd = "0x06d47f3fb376649c3a9dafe069b3d6e35572219e", avUsd = "0x24de8771bc5ddb3362db529fc3358f2df3a0e346";
const pool = (address: string, dex = "traderjoe-v2-2-avalanche", volume = "0.0") => {
const row = coinGeckoPool({ address, baseToken: savUsd, quoteToken: avUsd, reserve: "1041916.8639", volume, dex }); Object.assign(row.attributes, { base_token_balance: "0.000002208904753698", quote_token_balance: "1000175.35837324" }); return row as CgPool;
};
const [drained, traded, shared] = [addr("b7", 1), addr("b7", 2), addr("b7", 3)] as const;
const value = async (held: readonly bigint[] | null, rate = 1.2265) => {
const { db } = fixtures.open();
const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => held == null ? new Response("", { status: 404 }) : Response.json({
jsonrpc: "2.0", id: (JSON.parse(String(init?.body)) as { id: number }).id,
result: encodeAbiParameters(parseAbiParameters("(bool success, bytes returnData)[]"), [held.flatMap((raw) => [raw, 18n]).map((word) => ({ success: true, returnData: numberToHex(word, { size: 32 }) }))]),
}));
vi.stubGlobal("fetch", fetchMock);
const valuer = createCgPoolValuer(db, async () => new Map([["avusd-avant", 1], ["savusd-avant", rate]]),
new Map([[`avalanche:${savUsd}`, "savusd-avant"], [`avalanche:${avUsd}`, "avusd-avant"]]),
new Map([["avalanche", { chainId: "avalanche", chainName: "Avalanche", type: "evm", explorerUrl: "", endpoints: [{ url: "https://rpc.test", operator: "public", keyed: false, position: "registry", stateHistory: "unknown", logsHistory: "unknown" }] }]]));
const values = await valuer("avalanche", [pool(drained, undefined, "1usd"), pool(traded, undefined, "750.5"), pool(shared, "fluid-avalanche")]);
const cached = async (baseTokenAddress: string) => (await valuer.readHeldBalances!("avalanche", [{ dexId: "traderjoe", poolAddress: drained, baseTokenAddress, quoteTokenAddress: savUsd, tvlUsd: 5e4, volume24hUsd: 0, baseTokenPriceUsd: 1, quoteTokenPriceUsd: 1, createdAt: null, poolName: "" }]))?.get(drained); const reversed = await cached(avUsd); let usd: number | null | undefined;
if (reversed) {
const row = coinGeckoPool({ address: drained, baseToken: avUsd, quoteToken: savUsd, volume: "0" }); Object.assign(row.attributes, { base_token_balance: "220000", quote_token_balance: "100" }); usd = (await valuer("avalanche", [row])).get(drained);
}
expect(await cached(traded)).toBeUndefined(); vi.unstubAllGlobals(); return { res: [drained, traded, shared].map((address) => values.get(address)), cached: reversed, usd, rpcCalls: fetchMock.mock.calls.length };
};
const first = await value([55_616_336_861_954_576_630n, 226_405_310_206_286_759_667n]); expect(first.res[0]).toBeCloseTo(226.4053, 3); expect(first.res.slice(1)).toEqual([1_041_916.8639, 1_041_916.8639]); expect(first.cached?.[0]).toBeCloseTo(226.4053, 3);
expect(first.rpcCalls).toBe(1); expect(await value([100n * 10n ** 18n, 200_000n * 10n ** 18n], 1)).toMatchObject({ usd: 200_100, rpcCalls: 1 }); expect((await value([0n, 600_000n * 10n ** 18n])).res[0]).toBe(600_000); expect((await value(null)).res[0]).toBeNull(); expect((await value([0n, 0n])).res[0]).toBeNull();
});
it("records a reserve below the floor and ignores a zero that either side's balance contradicts", async () => {
const { sqlite, db } = fixtures.open(); await seed(db, COINGECKO_FLOOR_CAPTURES.map(([chain, pool]) => ({ poolId: `${chain}:${pool}`, chain, tvlUsd: 5_000_000, refreshedAt: NOW - 30 * HOUR })));
const summary = await refreshStaleRegistryPools({
db, cgApiKey: "key", nowSec: NOW, deadlineMs: Date.now() + 60_000,
stablecoins: [{ id: "usdc-circle", contracts: COINGECKO_FLOOR_CAPTURES.map(([chain, , address]) => ({ chain, address })) }],
dependencies: makeDeps(async (_network, addresses) => ({ transportOk: true, schemaDegraded: false, pools: COINGECKO_FLOOR_CAPTURES.filter(([, address]) => addresses.includes(address)).map(([, address, baseToken, quoteToken, reserve, held, basePrice]) => {
const pool = coinGeckoPool({ address, baseToken, quoteToken, basePrice, volume: "0.0" }); Object.assign(pool.attributes, { reserve_in_usd: reserve, base_token_balance: held[0], quote_token_balance: held[1] }); return pool as CgPool;
}) })),
});
expect(summary).toMatchObject({ rowsWritten: 2, failures: { minTvl: 5 } }); expect(new Map(registryRows(sqlite).map((row) => Object.values(row as object)).map(([id, , tvl]) => [id, tvl]))).toEqual(new Map(COINGECKO_FLOOR_CAPTURES.map(([chain, pool], index) => [`${chain}:${pool}`, [0, 32.5283][index] ?? 5_000_000])));
});
it.each([undefined, "-1", "Infinity"])("keeps the last reserve without corroboration (%s)", async (balance) => {
const { sqlite, db } = fixtures.open(), address = addr("aa", 1); await seed(db, [{ poolId: `ethereum:${address}`, tvlUsd: 5e6, refreshedAt: NOW - 30 * HOUR }]); const pool = usdcPool("ethereum", address, { reserve: "123" }); Object.assign(pool.attributes, { base_token_balance: balance, quote_token_balance: "0" });
expect((await refreshFixturePools(db, makeDeps(async () => ok([pool])))).rowsWritten).toBe(0); expect(registryRows(sqlite)).toMatchObject([{ tvl_usd: 5e6 }]);
});
it("refreshes direct Aero, Soneium, and TON pools on CoinGecko networks and preserves TON underscore token IDs", async () => {
const { sqlite, db } = fixtures.open(), a = (i: number) => addr("ae", i), ton = "EQTonPoolAddress11111111111111111111111111111111";
await seed(db, [
{ poolId: `base:${a(1)}`, chain: "base", source: "direct_api", poolType: "aero-slipstream-1bp", tvlUsd: 2e7, refreshedAt: NOW - HOUR },
{ poolId: `base:${a(2)}`, chain: "base", source: "direct_api", poolType: "aero-stable", tvlUsd: 3e7, refreshedAt: NOW - HOUR },
{ poolId: `arc:${a(3)}`, chain: "arc", source: "direct_api", poolType: "aero-volatile", tvlUsd: 4e7, refreshedAt: NOW - HOUR },
{ poolId: `soneium:${a(6)}`, chain: "soneium", source: "gecko_terminal", tvlUsd: 15e6, refreshedAt: NOW - 48 * HOUR },
{ poolId: `ton:${ton}`, chain: "ton", source: "dexscreener", tvlUsd: 12e6, refreshedAt: NOW - 48 * HOUR },
{ poolId: `ink:${a(4)}`, chain: "ink", source: "direct_api", poolType: "aero-slipstream-1bp", tvlUsd: 1e7, refreshedAt: NOW - HOUR },
{ poolId: `elysium:${a(5)}`, chain: "elysium", source: "direct_api", poolType: "aero-slipstream-5bp", tvlUsd: 5e6, refreshedAt: NOW - HOUR },
// Only a fresh valid integer native window with nonnegative volume skips the CoinGecko read.
...([
[7, NOW - HOUR, 0, NOW - HOUR], [8, NOW - 23 * HOUR, 5, NOW - HOUR], [9, NOW - HOUR, null, NOW - HOUR],
[10, NOW + 2, 5, NOW - HOUR], [11, String(NOW - HOUR), 5, NOW - HOUR], [12, NOW - 10.5, 5, NOW - HOUR],
[13, NOW - HOUR + 1, 5, NOW - 2 * HOUR], [14, NOW - HOUR, -1, NOW - HOUR],
] as const).map(([i, end, volume24h, refreshedAt]) => ({ poolId: `base:${a(i)}`, chain: "base", source: "direct_api" as const, poolType: "aero-stable", tvlUsd: 1e6 - i, volume24h, rawJson: JSON.stringify({ aeroVolumeWindowEndSec: end }), refreshedAt })),
]);
const deps = makeDeps(async (net, addrs) => ({ transportOk: true, schemaDegraded: false, pools: addrs.map((address) => usdcPool(net as keyof typeof USDC, address, { network: net, dex: `aero-slipstream-${net}` })) }));
const summary = await refreshFixturePools(db, deps); expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([n, xs]) => [n, xs])).toEqual([["arc", [a(3)]], ["base", [a(2), a(1), a(8), a(9), a(10), a(11), a(12), a(13), a(14)]], ["soneium", [a(6)]], ["ink", [a(4)]], ["elysium", [a(5)]], ["ton", [ton]]]);
expect(summary).toMatchObject({ refreshed: 14, unreadSelected: 1, unreadRefreshed: 1, unreadDeferred: 0 }); expect(sqlite.prepare("SELECT base_token FROM dex_pool_registry WHERE pool_id = ? AND source = 'cg_onchain'").get(`ton:${ton}`)).toEqual({ base_token: USDC.ton });
});
it("rejects zero-volume unread/non-CG Solana refreshes while admitting positive-volume ones", async () => {
const { sqlite, db } = fixtures.open(), s1 = "OrcaDrainedPool111111111111111111111111111111", s2 = "MeteoraLivePool111111111111111111111111111111";
await seed(db, [{ poolId: `solana:${s1}`, chain: "solana", source: "dexscreener", protocol: "orca", tvlUsd: 5e4, volume24h: null, refreshedAt: NOW - 30 * HOUR }, { poolId: `solana:${s2}`, chain: "solana", source: "direct_api", protocol: "meteora", poolType: "meteora-dlmm", tvlUsd: 5e4, refreshedAt: NOW - 30 * HOUR }]);
const mk = (a: string, vol: string, buys: number) => {
const p = usdcPool("solana", a, { network: "solana", reserve: "50000", volume: vol, dex: "orca" }); return { ...p, attributes: { ...p.attributes, volume_usd: { h24: vol }, transactions: { h24: { buys, sells: 0 } } } } as CgPool;
};
const summary = await refreshFixturePools(db, makeDeps(async () => ok([mk(s1, "0.0", 0), mk(s2, "420", 2)]))); expect(summary).toMatchObject({ refreshed: 1, failed: 1, failures: expect.objectContaining({ unverifiedZero: 1 }) }); expect(sqlite.prepare("SELECT pool_id, volume_24h FROM dex_pool_registry WHERE source = 'cg_onchain'").all()).toEqual([{ pool_id: `solana:${s2}`, volume_24h: 420 }]);
});
it("unions fresh unread queue with F3 rows, ignores >2h entries, and caps unread reserve", async () => {
const { sqlite, db } = fixtures.open(), u = (i: number) => addr("d1", i);
await seed(db, [
{ poolId: `ethereum:${u(1)}`, tvlUsd: 1e5, refreshedAt: NOW - 48 * HOUR },
{ poolId: `ethereum:${u(2)}`, source: "dexscreener", tvlUsd: 5e4, refreshedAt: NOW - 30 * HOUR },
{ poolId: `ethereum:${u(3)}`, source: "direct_api", protocol: "pancakeswap", poolType: "pancakeswap-v3-5bp", tvlUsd: 6e4, refreshedAt: NOW - 70 * HOUR },
{ poolId: "solana:OrcaNullVolPool11111111111111111111111111111", chain: "solana", source: "direct_api", protocol: "orca", poolType: "orca-whirlpool", tvlUsd: 8e4, volume24h: null, refreshedAt: NOW - HOUR },
]);
sqlite.prepare("INSERT INTO kv_config (key, value) VALUES ('dex_unread_volume_candidates', ?)").run(JSON.stringify([{ poolId: `ethereum:${u(4)}`, chain: "ethereum", stablecoinIds: ["usdc-circle"], tvlUsd: 9e4, observedAt: NOW - HOUR }, { poolId: `ethereum:${u(5)}`, chain: "ethereum", stablecoinIds: ["usdc-circle"], tvlUsd: 9e5, observedAt: NOW - 3 * HOUR }]));
const policy = STALE_POOL_REFRESH_POLICY as { unreadMaxRequestsPerRun: number }, saved = policy.unreadMaxRequestsPerRun; policy.unreadMaxRequestsPerRun = 1;
try {
const deps = makeDeps(async (n, xs) => ({ transportOk: true, schemaDegraded: false, pools: xs.map((x) => usdcPool(n === "solana" ? "solana" : "ethereum", x)) })); const summary = await refreshFixturePools(db, deps);
expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([n, xs]) => [n, xs])).toEqual([["eth", [u(1)]], ["eth", [u(4), u(3), u(2)]]]); expect(summary).toMatchObject({ refreshed: 4, unreadSelected: 3, unreadRefreshed: 3, unreadDeferred: 1 });
} finally { policy.unreadMaxRequestsPerRun = saved; }
});
type Pair = readonly [number, number];
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7"; const F6_COINS = [...STABLECOINS, { id: "usdt-tether", contracts: ["ethereum", "base", "solana"].map((chain) => ({ chain, address: USDT })) }];
const f6Pool = (c: keyof typeof USDC, address: string, reserve: number, o: Parameters<typeof coinGeckoPool>[0] = {}) => {
const pool = usdcPool(c, address, { network: c, reserve: String(reserve), volume: "0.0", dex: c === "base" ? "aerodrome-slipstream" : "uniswap-v3", ...o }); Object.assign(pool.attributes, { volume_usd: { h24: "0.0" }, transactions: { h24: { buys: 0, sells: 0 } }, base_token_price_quote_token: "1.25", base_token_balance: "15000", quote_token_balance: "15000" }); return pool;
};
async function runF6(db: D1Database, pools: CgPool[], held: Record<string, Pair>, values: Record<string, number> = {}, references?: Parameters<typeof refreshStaleRegistryPools>[0]["references"]) {
const valuePools = Object.assign(async () => new Map(Object.entries(values)), { readHeldBalances: async (_c: string, ps: readonly { poolAddress: string }[]) => new Map(ps.flatMap(({ poolAddress: p }) => held[p] ? [[p, held[p]] as const] : [])) });
return refreshStaleRegistryPools({ db, cgApiKey: "key", stablecoins: F6_COINS, nowSec: NOW, deadlineMs: Date.now() + 60_000, references, valuePools, dependencies: makeDeps(async (_n, xs) => ok(pools.filter((p) => xs.includes(p.attributes.address)))) });
}
it("writes F6 zeros up to each coin's own balance and ends a pool only when all of it is worth under $1K", async () => {
const { sqlite, db } = fixtures.open(), z = (i: number) => addr("f2", i), sol = "6iB84C8S111111111111111111111111111111111111";
const cases: Array<[keyof typeof USDC, string, number, Pair | null, number?, string?]> = [
["ethereum", z(1), 2e5, [8e4, 8e4], 12e4], ["ethereum", z(2), 319_897, [28, 1e6], 319_897], ["ethereum", z(3), 8e4, [1e4, 1e4]],
["ethereum", z(4), 25_848, [1, 1e6]], ["ethereum", z(5), 5e4, null], ["ethereum", z(6), 5e5, [499_990, 10], 5e5, USDT],
["base", z(7), 5e4, null], ["base", z(8), 5e4, [2e4, 2e4]], ["base", z(9), 15e4, [6e4, 9e4], 15e4], ["base", z(10), 5e4, [100, 200], undefined, USDT],
["solana", sol, 93_447, null],
];
await seed(db, cases.flatMap(([chain, pool, tvlUsd, , , quote]) => ["usdc-circle", ...(quote ? ["usdt-tether"] : [])].map((stablecoinId) => ({ poolId: `${chain}:${pool}`, chain, stablecoinId, tvlUsd, rawJson: '{"identityReviewVersion":"cg-pool-v1"}', refreshedAt: NOW - 48 * HOUR }))));
const summary = await runF6(db, cases.map(([c, a, tvl, , , quoteToken]) => f6Pool(c, a, tvl, quoteToken ? { quoteToken } : {})), Object.fromEntries(cases.flatMap(([, a, , pair]) => pair ? [[a, pair]] : [])), Object.fromEntries(cases.flatMap(([, a, , , value]) => value ? [[a, value]] : [])));
expect(summary).toMatchObject({ refreshed: 5, failed: 6, failures: { incoherentPrice: 5, minTvl: 1 } }); const raw = { priceWithheldReason: "incoherent-price", tradeVerifiedZero: true }, marker = { identityReviewVersion: "cg-pool-v1" }, reviewed = { ...marker, ...raw };
expect(sqlite.prepare("SELECT pool_id, stablecoin_id, tvl_usd, volume_24h, price_usd, raw_json FROM dex_pool_registry WHERE refreshed_at = ? ORDER BY 1, 2").all(NOW).map((row) => Object.values(row as object)).map((row) => [...row.slice(0, 5), JSON.parse(row[5] ?? "null")])).toEqual([
[`base:${z(8)}`, "usdc-circle", 4e4, 0, null, raw], [`base:${z(9)}`, "usdc-circle", 12e4, 0, null, reviewed],
[`base:${z(10)}`, "usdc-circle", 300, null, null, marker], [`base:${z(10)}`, "usdt-tether", 300, null, null, marker],
[`ethereum:${z(1)}`, "usdc-circle", 12e4, 0, null, reviewed], [`ethereum:${z(3)}`, "usdc-circle", 2e4, 0, null, raw],
[`ethereum:${z(6)}`, "usdc-circle", 5e5, 0, null, reviewed],
]);
vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] }); const metrics: Parameters<typeof mergeStagedPools>[1] = new Map(); await mergeStagedPools(db, metrics, createKnownPoolIdentityIndex(), NOW, new Map());
// The one-sided pool stays for both coins; only the proven drain is gone.
expect(["usdc-circle", "usdt-tether"].map((id) => [6, 10].map((i) => metrics.get(id)?.pools.some((p) => p.poolId.endsWith(z(i))) ?? false))).toEqual([[true, false], [true, false]]);
});
it.each([["fresh", NOW - HOUR, 1], ["expired", NOW - 30 * 24 * HOUR, 0], ["future", NOW + HOUR, 0], ["missing", null, 0]] as const)("admits an F6 EURC zero only at a usable FX rate: %s", async (_label, at, refreshed) => {
const { db } = fixtures.open(), pool = addr("f3", 1); await seed(db, [{ poolId: `ethereum:${pool}`, stablecoinId: "eurc-circle", tvlUsd: 5e4, refreshedAt: NOW - 48 * HOUR }]);
expect(await runF6(db, [f6Pool("ethereum", pool, 5e4, { baseToken: EURC_ETH })], { [pool]: [1e4, 1e4] }, {}, { rates: { peggedEUR: 1.1 }, type: "fresh", updatedAt: at, updatedAtByPeg: { peggedEUR: at }, typeByPeg: { peggedEUR: "fresh" }, sourceModeByPeg: { peggedEUR: "live" } })).toMatchObject({ refreshed, rowsWritten: refreshed });
});
it("keeps the Solana zero guard for a coin whose sibling alone has a CoinGecko row", async () => {
const { sqlite, db } = fixtures.open(), pool = "MixedPool1111111111111111111111111111111111", row = { poolId: `solana:${pool}`, chain: "solana", tvlUsd: 5e4, refreshedAt: NOW - 48 * HOUR }; await seed(db, [row, { ...row, stablecoinId: "usdt-tether", source: "dexscreener", volume24h: null }]);
const answer = f6Pool("solana", pool, 5e4, { quoteToken: USDT }); Reflect.deleteProperty(answer.attributes, "base_token_price_quote_token"); expect(await runF6(db, [answer], {})).toMatchObject({ refreshed: 1, rowsWritten: 1 }); expect(sqlite.prepare("SELECT stablecoin_id FROM dex_pool_registry WHERE refreshed_at = ?").all(NOW)).toEqual([{ stablecoin_id: "usdc-circle" }]);
});
it("writes only admitted rows, reports each refusal by reason, and backs refused pools off", async () => {
const { sqlite, db } = fixtures.open(), q = (i: number) => addr("cc", i), unparseable = usdcPool("ethereum", q(6)); await seed(db, [1, 2, 3, 4, 5, 6].map((i) => ({ poolId: `ethereum:${q(i)}`, tvlUsd: i * 1e6, refreshedAt: NOW - 48 * HOUR })));
const respond = async () => ok([usdcPool("ethereum", q(1)), usdcPool("ethereum", q(2), { reserve: "0" }), { ...usdcPool("ethereum", q(3)), attributes: { ...usdcPool("ethereum", q(3)).attributes, base_token_price_quote_token: "1.2" } } as CgPool, usdcPool("ethereum", q(4), { basePrice: "1.6" }), { ...unparseable, relationships: { ...unparseable.relationships, dex: undefined } } as unknown as CgPool]);
const run = (nowSec: number, deps = makeDeps(respond)) => refreshFixturePools(db, deps, nowSec);
expect(await run(NOW)).toMatchObject({ refreshed: 1, failed: 5, backedOff: 0, stalePoolsRemaining: 5, staleTvlRemaining: 2e7, failures: { transport: 0, notReturned: 1, parseFailed: 1, poolIdMismatch: 0, untrackedToken: 0, blockedDex: 0, minTvl: 1, incoherentPrice: 1, implausiblePrice: 1, turnoverCeiling: 0, invalidRow: 0 } });
expect(sqlite.prepare("SELECT pool_id FROM dex_pool_registry WHERE refreshed_at = ?").all(NOW)).toEqual([{ pool_id: `ethereum:${q(1)}` }]); const idle = makeDeps(respond);
expect(await run(NOW + 2 * HOUR, idle)).toMatchObject({ outcome: "no-due-pools", poolsDue: 5, backedOff: 5, backedOffTvl: 2e7, requests: 0, failed: 0, stalePoolsRemaining: 5 }); expect(idle.fetchCgPoolsByAddressesWithStatus).not.toHaveBeenCalled();
expect(await run(NOW + STALE_POOL_REFRESH_POLICY.backoffBaseSec - HOUR)).toMatchObject({ requests: 1, failed: 5, backedOff: 0 }); const backoff = JSON.parse(getKv(sqlite, BACKOFF_KEY));
expect([backoff[`ethereum:${q(3)}`], Object.keys(backoff).length]).toEqual([{ misses: 2, at: NOW + STALE_POOL_REFRESH_POLICY.backoffBaseSec - HOUR, reason: "incoherentPrice" }, 5]); await expect(run(NOW + 2 * STALE_POOL_REFRESH_POLICY.backoffBaseSec)).resolves.toMatchObject({ requests: 1, backedOff: 5 });
});
it("retries a backed-off pool at once when another writer refreshed it after the miss, and never backs off transport failures", async () => {
const { sqlite, db } = fixtures.open(), t = (i: number) => addr("ce", i), entry = { misses: 3, at: NOW - 22 * HOUR, reason: "notReturned" }; await seed(db, [{ poolId: `ethereum:${t(1)}`, tvlUsd: 1e6, refreshedAt: NOW - 21 * HOUR }, { poolId: `ethereum:${t(2)}`, tvlUsd: 2e6, refreshedAt: NOW - 48 * HOUR }]);
setKv(sqlite, BACKOFF_KEY, JSON.stringify({ [`ethereum:${t(1)}`]: entry, [`ethereum:${t(2)}`]: entry })); const failing = makeDeps(async () => failRes()), summary = await refreshFixturePools(db, failing);
expect([failing.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([, xs]) => xs), JSON.parse(getKv(sqlite, BACKOFF_KEY))]).toEqual([[[t(1)]], { [`ethereum:${t(2)}`]: entry }]); expect(summary).toMatchObject({ poolsDue: 2, backedOff: 1, failed: 1, failures: expect.objectContaining({ transport: 1 }) });
});
it("keeps valid entries of a corrupt backoff row, attempts the rest, and rewrites the row as valid JSON", async () => {
const { sqlite, db } = fixtures.open(), m = (i: number) => addr("c1", i), valid = { misses: 1, at: NOW - HOUR, reason: "minTvl" }; await seed(db, [1, 2, 3, 4].map((i) => ({ poolId: `ethereum:${m(i)}`, tvlUsd: i * 1e6, refreshedAt: NOW - 48 * HOUR })));
setKv(sqlite, BACKOFF_KEY, JSON.stringify({ [`ethereum:${m(1)}`]: valid, [`ethereum:${m(2)}`]: { misses: 0, at: NOW - HOUR, reason: "minTvl" }, [`ethereum:${m(3)}`]: { misses: 1, at: NOW - HOUR, reason: "bogus" }, [`ethereum:${m(4)}`]: "not-an-entry" })); const notReturned = () => makeDeps(async () => ok([])), deps = notReturned();
await expect(refreshFixturePools(db, deps)).resolves.toMatchObject({ backedOff: 1, failed: 3 }); expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls[0]![1]).toEqual([m(4), m(3), m(2)]); const rewritten = JSON.parse(getKv(sqlite, BACKOFF_KEY)); expect([rewritten[`ethereum:${m(1)}`], rewritten[`ethereum:${m(4)}`]]).toEqual([valid, { misses: 1, at: NOW, reason: "notReturned" }]);
setKv(sqlite, BACKOFF_KEY, "{not json"); await expect(refreshFixturePools(db, notReturned())).resolves.toMatchObject({ backedOff: 0, failed: 4 }); expect(Object.keys(JSON.parse(getKv(sqlite, BACKOFF_KEY)))).toHaveLength(4);
});
it("prunes the lowest-TVL backoff entries when the state row would exceed its ceiling", async () => {
const { sqlite, db } = fixtures.open(), c = (i: number) => addr("cd", i), policy = STALE_POOL_REFRESH_POLICY as { backoffMaxRowBytes: number }, ceiling = policy.backoffMaxRowBytes; await seed(db, [1, 2, 3].map((i) => ({ poolId: `ethereum:${c(i)}`, tvlUsd: i * 1e6, refreshedAt: NOW - 48 * HOUR }))); policy.backoffMaxRowBytes = 250;
try { expect(await refreshFixturePools(db, makeDeps(async () => ok([])))).toMatchObject({ failed: 3, backoffPruned: 1 }); } finally { policy.backoffMaxRowBytes = ceiling; }
const row = getKv(sqlite, BACKOFF_KEY); expect(row.length).toBeLessThanOrEqual(250); expect(Object.keys(JSON.parse(row)).sort()).toEqual([`ethereum:${c(2)}`, `ethereum:${c(3)}`]);
});
it("drops attributions without a tracked deployment and never counts dropped rows or mismatched ids as refreshed", async () => {
const { sqlite, db } = fixtures.open(), u = (i: number) => addr("cf", i), solanaPool = "So1anaPooLAddressWithMixedCase1111111111111";
await seed(db, [
{ poolId: `ethereum:${u(1)}`, stablecoinId: "frozen-coin", tvlUsd: 9e6, refreshedAt: NOW - 48 * HOUR },
{ poolId: `ethereum:${u(2)}`, tvlUsd: 2e6, refreshedAt: NOW - 48 * HOUR },
{ poolId: `ethereum:${u(2)}`, stablecoinId: "frozen-coin", tvlUsd: 2e6, refreshedAt: NOW - 48 * HOUR },
{ poolId: `ethereum:${u(3)}`, tvlUsd: 1e6, refreshedAt: NOW - 48 * HOUR },
{ poolId: `solana:${solanaPool}`, chain: "solana", tvlUsd: 5e5, refreshedAt: NOW - 48 * HOUR },
]);
const deps = makeDeps(async (n, xs) => ok(n === "solana" ? [usdcPool("solana", solanaPool.toLowerCase())] : xs.map((a) => usdcPool("ethereum", a, a === u(3) ? { reserve: "20000000000" } : {})))); const summary = await refreshFixturePools(db, deps);
expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([n, xs]) => [n, xs])).toEqual([["eth", [u(2), u(3)]], ["solana", [solanaPool]]]); expect(summary).toMatchObject({ poolsDue: 3, untrackedPools: 1, refreshed: 1, failed: 2, failures: expect.objectContaining({ invalidRow: 1, poolIdMismatch: 1 }) });
expect(sqlite.prepare("SELECT pool_id, stablecoin_id FROM dex_pool_registry WHERE refreshed_at = ?").all(NOW)).toEqual([{ pool_id: `ethereum:${u(2)}`, stablecoin_id: "usdc-circle" }]);
});
it("never selects blocked DEX rows, so they spend no request and count as no stale TVL", async () => {
const { sqlite, db } = fixtures.open(), n = (i: number) => addr("ab", i); await seed(db, [{ poolId: `ethereum:${n(1)}`, protocol: "near-intents", dexId: "near-intents", tvlUsd: 12e7, refreshedAt: NOW - 48 * HOUR }, { poolId: `ethereum:${n(2)}`, tvlUsd: 3e6, refreshedAt: NOW - 48 * HOUR }]);
const deps = makeDeps(async (_n, xs) => ok(xs.map((a) => usdcPool("ethereum", a)))), summary = await refreshFixturePools(db, deps); expect([deps.fetchCgPoolsByAddressesWithStatus.mock.calls.map(([, xs]) => xs), sqlite.prepare("SELECT refreshed_at FROM dex_pool_registry WHERE pool_id = ?").all(`ethereum:${n(1)}`)]).toEqual([[[n(2)]], [{ refreshed_at: NOW - 48 * HOUR }]]);
expect(summary).toMatchObject({ poolsDue: 1, refreshed: 1, stalePoolsRemaining: 0, staleTvlRemaining: 0 });
});
it("stores a zero volume only when the provider also reports zero 24h trades", async () => {
const { sqlite, db } = fixtures.open(), z = (i: number) => addr("fa", i); await seed(db, [1, 2, 3, 4, 5, 6].map((i) => ({ poolId: `ethereum:${z(i)}`, tvlUsd: 5e6, refreshedAt: NOW - 48 * HOUR }))); const withAttr = (i: number, a: Record<string, unknown>) => { const p = usdcPool("ethereum", z(i)); return { ...p, attributes: { ...p.attributes, ...a } } as CgPool; };
await refreshFixturePools(db, makeDeps(async () => ok([
withAttr(1, { volume_usd: { h24: "0.0" }, transactions: { h24: { buys: 0, sells: 0 } } }),
withAttr(2, { volume_usd: { h24: "0.0" }, transactions: { h24: { buys: 3, sells: 1 } } }),
withAttr(3, { volume_usd: { h24: null }, transactions: { h24: { buys: null, sells: null } } }),
withAttr(4, { volume_usd: { h24: "0.0" } }),
withAttr(5, {}), withAttr(5, { address: z(5).toUpperCase() }),
usdcPool("ethereum", z(6), { quoteToken: USDC.ethereum }),
])));
expect(sqlite.prepare("SELECT pool_id, volume_24h, refreshed_at FROM dex_pool_registry ORDER BY pool_id").all()).toEqual([1, 2, 3, 4, 5, 6].map((i) => ({ pool_id: `ethereum:${z(i)}`, volume_24h: i > 4 ? 1_000 : i === 1 ? 0 : null, refreshed_at: i > 4 ? NOW - 48 * HOUR : NOW })));
});
it("stops at the run budget and leaves the lowest-TVL remainder due for the next run", async () => {
vi.useFakeTimers({ toFake: ["Date"], now: 1e6 }); const { db } = fixtures.open(), r = (i: number) => addr("dd", i); await seed(db, Array.from({ length: 31 }, (_, i) => ({ poolId: `ethereum:${r(i)}`, tvlUsd: (i + 1) * 1e5, refreshedAt: NOW - 30 * HOUR }))); const deps = makeDeps(async (_n, xs) => { vi.setSystemTime(Date.now() + 5e3); return ok(xs.map((a) => usdcPool("ethereum", a))); });
expect(await refreshStaleRegistryPools({ db, cgApiKey: "key", stablecoins: STABLECOINS, nowSec: NOW, dependencies: deps, deadlineMs: Date.now() + STALE_POOL_REFRESH_POLICY.requestTimeoutMs + 1e3 })).toMatchObject({ outcome: "stopped-budget", poolsDue: 31, poolsSelected: 31, requests: 1, refreshed: 30, deferred: 1, stalePoolsRemaining: 1, staleTvlRemaining: 1e5 });
expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls[0]![1]).toEqual(Array.from({ length: 30 }, (_, i) => r(30 - i))); expect(await refreshFixturePools(db, deps, NOW + 2 * HOUR)).toMatchObject({ outcome: "completed", poolsDue: 1, refreshed: 1, stalePoolsRemaining: 0 }); expect(deps.fetchCgPoolsByAddressesWithStatus.mock.calls[1]![1]).toEqual([r(0)]);
});
it("ends the pass after consecutive provider failures without throwing", async () => {
const { db } = fixtures.open(); await seed(db, ["ethereum", "base", "optimism", "polygon"].map((chain, i) => ({ poolId: `${chain}:${addr("ab", i)}`, chain, tvlUsd: 3e6 - i * 1e6 + 1e3, refreshedAt: NOW - 30 * HOUR })));
let calls = 0; const deps = makeDeps(async () => { if (++calls === 2) throw new DOMException("timed out", "TimeoutError"); return failRes(); }); expect(await refreshFixturePools(db, deps)).toMatchObject({ outcome: "stopped-provider-failures", requests: 3, refreshed: 0, failed: 3, deferred: 1, stalePoolsRemaining: 4 }); expect(deps.recordOutcome.mock.calls.map((call) => call[2])).toEqual([false, false, false]);
});
it("skips an open circuit and stops when a request trips it", async () => {
const { db } = fixtures.open(); await seed(db, [{ poolId: `ethereum:${addr("ef", 1)}`, tvlUsd: 2e6, refreshedAt: NOW - 30 * HOUR }, { poolId: `base:${addr("ef", 2)}`, chain: "base", tvlUsd: 1e6, refreshedAt: NOW - 30 * HOUR }]);
const closed = makeDeps(async () => failRes(), { circuitAllowed: false }); await expect(refreshFixturePools(db, closed)).resolves.toMatchObject({ outcome: "skipped-circuit-open", requests: 0, deferred: 2, staleTvlRemaining: 3e6 });
expect(closed.fetchCgPoolsByAddressesWithStatus).not.toHaveBeenCalled(); await expect(refreshFixturePools(db, makeDeps(async () => failRes(), { circuitAfter: "open" }))).resolves.toMatchObject({ outcome: "stopped-circuit-opened", requests: 1, failed: 1, deferred: 1 });
});
it("refreshes due registry pools and keeps saved backoff when the unread queue cannot be read", async () => {
const { sqlite, db } = fixtures.open(), t = (i: number) => addr("cf", i), saved = JSON.stringify({ [`ethereum:${t(9)}`]: { misses: 3, at: NOW - HOUR, reason: "notReturned" } }); await seed(db, [{ poolId: `ethereum:${t(1)}`, refreshedAt: NOW - 48 * HOUR }]); setKv(sqlite, BACKOFF_KEY, saved); const prepare = db.prepare.bind(db);
vi.spyOn(db, "prepare").mockImplementation((sql) => {
const statement = prepare(sql), bind = statement.bind.bind(statement); return Object.assign(statement, { bind: (...args: unknown[]) => { if (args.includes("dex_unread_volume_candidates")) throw new Error("queue down"); return bind(...args); } });
});
const summary = await refreshFixturePools(db, makeDeps(async () => ok([usdcPool("ethereum", t(1))]))); expect([summary, getKv(sqlite, BACKOFF_KEY)]).toMatchObject([{ outcome: "completed", refreshed: 1, unreadQueueError: "queue down" }, saved]);
});
it("reports a registry read failure as a failed pass instead of throwing", async () => {
const db = makeNoopD1({ prepare: () => ({ bind: () => ({ all: async () => { throw new Error("D1_ERROR: overloaded"); } }) }) }); await expect(refreshFixturePools(db, makeDeps(async () => { throw new Error("unreachable"); }))).resolves.toMatchObject({ outcome: "failed", error: "D1_ERROR: overloaded", requests: 0 });
});
});
describe("planStalePoolRefreshBatches", () => {
it("packs same-network pools in priority order and caps the request count", () => {
const c = (poolId: string, network: string): StalePoolRefreshCandidate => ({ poolId, network, chain: network, address: poolId, tvlUsd: 1, expired: true, stablecoinIds: ["usdc-circle"] }); expect(planStalePoolRefreshBatches([c("a1", "a"), c("b1", "b"), c("a2", "a"), c("a3", "a"), c("c1", "c")], 2, 2).map((b) => b.candidates.map((e) => e.poolId))).toEqual([["a1", "a2"], ["b1"]]);
expect(planStalePoolRefreshBatches(Array.from({ length: 3 }, () => c(":".repeat(200), "a")), 3).map((b) => b.candidates.length)).toEqual([2, 1]);
});
});
