import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import {
  expectAdapterWarning,
  evaluateAdapterSnapshotAdmission,
  expectWarningEffect,
  installAdapterNetwork,
  runAdapter,
  runAdapterWithFakeTimers,
  type AdapterNetwork,
  type AdapterNetworkSpec,
  expectValidAdapterOutput,
  expectWarnings,
  resolveAdapterCoin,
} from "./reserve-adapter.test-support";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { adaptYouvesTezosState, type YouvesTezosState } from "../youves-tezos";
import { fetchTzktBigmapKeys } from "../tzkt";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { createAdapterIoLimiter } from "../../../lib/reserve-observation/concurrency";
import type { AdapterContext } from "../types";
import { fetchHiveHbdProtocolSupply } from "../hive-hbd-protocol";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import zsd from "@shared/data/stablecoins/coins/zsd-zephyr-protocol.json";
import zys from "@shared/data/stablecoins/coins/zys-zephyr-protocol.json";
import { computeLiveReserveConfigFingerprint, getLiveReserveAdapterDefinition } from "@shared/lib/live-reserve-adapters";
import { evaluateLiveReserveAdmission } from "../../../lib/live-reserves/store-snapshot-state";
import { adaptZephyrScanner } from "../zephyr-scanner";
import { ZEPHYR_CAPTURE } from "./fixtures/numeric-corpus-fixtures";
import xmdReserves from "@shared/data/stablecoins/domains/reserves/xmd-metal-dollar.json";
import { buildReviewedReserveClassifications, type V9ExtensionRegistryMeta } from "../../../lib/safety-score-v9/extension";

const TZKT_ORIGIN = "https://api.tzkt.io";
const LEVEL = 14873956;
const HEAD_TIME_ISO = "2026-09-09T19:13:46Z";
const HEAD_TIME_SEC = Math.floor(Date.parse(HEAD_TIME_ISO) / 1000);

const UUSD_TOKEN = "KT1XRPEPXbZK25r3Htzp2o1x7xdMMmfocKNW";
const USDT_TOKEN = "KT1XnTn74bUtxHfDtBmm2bGZAQfhPbvKWR8o";
const TZBTC_TOKEN = "KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn";

// Captured 2026-09-09 from api.tzkt.io at the pinned level (vault sums
// reconciled against the engines' physical FA2 balances and per-vault KT1
// XTZ balances).
const ENGINES = [
  { address: "KT1DHndgk8ah1MLfciDnCV2zPJrVbnnAH9fd", vaults: 287297, balance: "630686217756", minted: "66073930427138008" },
  { address: "KT1FFE2LC5JpVakVjHm5mM36QVp2p3ZzH4hH", vaults: 7711, balance: "31859332915", minted: "2302624586144428" },
  { address: "KT1V9Rsc4ES3eeQTr4gEfJmNhVbeHrAZmMgC", vaults: 280575, balance: "161999584", minted: "34760119343917666" },
  { address: "KT1HxgqnVjGy7KsSUTEsQ6LgpD5iKSGu7QpA", vaults: 162771, balance: "1080190", minted: "78735584016815" },
  // Values of the two later engines: level 16379183, 2026-12-24.
  { address: "KT1TcCSR24TmDvwTfHkyWbwMB111gtNYxEcA", vaults: 395460, balance: "818575939568", minted: "56285952681488346" },
  { address: "KT1H2514Wb6G38fmgU3vpAwkWEpFC9sq7HPH", vaults: 410375, balance: "31", minted: "723113493036" },
  { address: "KT1F1JMgh6SfqBCK6T6o7ggRTdeTLw91KKks", vaults: 303307, balance: "10486199", minted: "271188589690215833" },
  { address: "KT1FzcHaNhmpdYPNTgfb8frYXx7B5pvVyowu", vaults: 75205, balance: "624746", minted: "9336429618949925" },
  { address: "KT1JmfujyCYTw5krfu9bSn7YbLYuz2VbNaje", vaults: 251389, balance: "13408639257002", minted: "594949419807311242" },
];

const SUPPLY_RAW = "1089426064492673845";
const SIRS_POOL = "KT1TxqZ8QtKvLu3V3JH7Gx58n7Co8pgtpQU5";

const PRICES = { xtz: 0.26451934257566284, tzbtc: 78594.36340735995, usdt: 0.9998506038138302, uusd: 0.998109515196378 };

function buildPayloadMap(): Map<string, unknown> {
  const map = new Map<string, unknown>();
  map.set(`${TZKT_ORIGIN}/v1/head`, { level: LEVEL, timestamp: HEAD_TIME_ISO });
  map.set(`${TZKT_ORIGIN}/v1/contracts/${UUSD_TOKEN}/storage?level=${LEVEL}`, { total_supply: 7709 });
  map.set(`${TZKT_ORIGIN}/v1/bigmaps/7709/keys?key=0&active=true&level=${LEVEL}`, [{ key: "0", value: SUPPLY_RAW }]);
  for (const engine of ENGINES) {
    map.set(`${TZKT_ORIGIN}/v1/contracts/${engine.address}/storage?level=${LEVEL}`, {
      token_contract: UUSD_TOKEN,
      token_id: "0",
      total_supply: engine.minted,
      vault_contexts: engine.vaults,
    });
    map.set(
      `${TZKT_ORIGIN}/v1/bigmaps/${engine.vaults}/keys?active=true&level=${LEVEL}&limit=10000&offset=0`,
      [{ key: "tz1VwoDxLBarwvM7KZXJRem1DZmefdYKpstk", value: { balance: engine.balance, minted: engine.minted } }],
    );
  }
  map.set(`${TZKT_ORIGIN}/v1/contracts/${SIRS_POOL}/storage?level=${LEVEL}`, {
    xtzPool: "2014899740444", tokenPool: "779087808", lqtTotal: "14226393",
    lqtAddress: "KT1AafHA1C1vk959wvHWBispY9Y2f3fxBUUo", tokenAddress: TZBTC_TOKEN,
  });
  return map;
}

function makeState(overrides: Partial<YouvesTezosState> = {}): YouvesTezosState {
  return {
    head: { level: LEVEL, timestamp: HEAD_TIME_ISO },
    supplyTokens: Number(BigInt(SUPPLY_RAW)) / 10 ** 12,
    engineMintedTokens: ENGINES.reduce((sum, engine) => sum + Number(BigInt(engine.minted)), 0) / 10 ** 12,
    engineRows: ENGINES.map((engine) => ({
      address: engine.address,
      generation: engine.address === "KT1JmfujyCYTw5krfu9bSn7YbLYuz2VbNaje" ? "current" as const : "legacy" as const,
      vaultCount: 1,
      collateralRaw: engine.balance,
      mintedRaw: engine.minted,
    })),
    collateralTokens: { xtz: 1_481_121.490239, tzbtc: 1.63079774, sirs: 11_110_976, usdt: Number(BigInt("13408639257002")) / 10 ** 6 },
    sirsPool: { xtz: 2_014_899.740444, tzbtc: 7.79087808, lpSupply: 14_226_393 },
    prices: { ...PRICES },
    ...overrides,
  };
}
const priceKeys = { xtz: "tezos:tezos", tzbtc: `tezos:${TZBTC_TOKEN.toLowerCase()}`, usdt: `tezos:${USDT_TOKEN.toLowerCase()}`, uusd: `tezos:${UUSD_TOKEN.toLowerCase()}` };
const DEFILLAMA_ENDPOINT = `https://coins.llama.fi/prices/current/${Object.values(priceKeys).sort().join(",")}`;

function installYouvesNetwork(
  payloads = buildPayloadMap(),
  prices: Partial<typeof PRICES> = PRICES,
  quoteOverrides: Partial<Record<keyof typeof PRICES, { timestamp?: number; confidence?: number }>> = {},
): AdapterNetwork {
  const json: Record<string, unknown> = Object.fromEntries(payloads);
  json[DEFILLAMA_ENDPOINT] = {
    coins: Object.fromEntries(
      (Object.keys(priceKeys) as (keyof typeof PRICES)[]).filter((key) => prices[key] != null)
        .map((key) => [priceKeys[key], { price: prices[key], timestamp: HEAD_TIME_SEC, confidence: 1,...quoteOverrides[key] }]),
    ),
  };
  return installAdapterNetwork({ json });
}


function expectedValues() {
  const xtzUsd = 1_481_121.490239 * PRICES.xtz;
  const tzbtcUsd = 1.63079774 * PRICES.tzbtc;
  const usdtUsd = 13408639.257002 * PRICES.usdt;
  const sirsUsd = (11_110_976 / 14_226_393) * (2_014_899.740444 * PRICES.xtz + 7.79087808 * PRICES.tzbtc);
  const total = xtzUsd + tzbtcUsd + usdtUsd + sirsUsd;
  const supply = Number(BigInt(SUPPLY_RAW)) / 1e12;
  return { xtzUsd, tzbtcUsd, usdtUsd, sirsUsd, total, supply, liabilities: supply };
}
describe("adaptYouvesTezosState", () => {
  it("publishes the four reviewed collateral slices with pinned-level metadata", () => {
    const result = adaptYouvesTezosState(makeState());
    const expected = expectedValues();

    expect(result.slices).toHaveLength(4);
    const bySourceKey = new Map(result.slices.map((slice) => [slice.sourceKey, slice]));
    for (const [key, name, risk, usd] of [
      ["usdt", "USDt (Tether on Tezos)", "low", expected.usdtUsd],
      ["sirs", "SIRS (XTZ/tzBTC LP tokens)", "high", expected.sirsUsd],
      ["xtz", "XTZ (Tezos)", "high", expected.xtzUsd],
      ["tzbtc", "tzBTC (wrapped Bitcoin)", "medium", expected.tzbtcUsd],
    ] as const) {
      const slice = bySourceKey.get(`youves-tezos:${key}`);
      expect(slice).toMatchObject({ name, risk });
      expect(slice!.pct).toBeCloseTo((usd / expected.total) * 100, 1);
    }
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 6);

    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      observedBlock: { chain: "tezos", number: LEVEL, timestamp: HEAD_TIME_SEC },
      totalReserveUsd: expect.closeTo(expected.total, 2),
      totalLiabilitiesUsd: expect.closeTo(expected.liabilities, 2),
      supplyTokens: expect.closeTo(expected.supply, 6),
      supplyUsd: expect.closeTo(expected.liabilities, 2),
      collateralizationRatio: expect.closeTo(expected.total / expected.liabilities, 6),
      details: expect.objectContaining({
        proofKind: "youves-tezos-vault-census",
        chainId: "tezos",
        level: LEVEL,
        levelTimestampIso: HEAD_TIME_ISO,
        liabilityValuation: "par",
        uusdMarketPriceUsd: PRICES.uusd,
      }),
    });
    const warnings = result.warnings ?? [];
    expect(warnings.find((warning) => warning.code === "xtz-vault-contract-custody")).toMatchObject({ severity: "info", effect: "info" });
    expect(warnings.filter((warning) => warning.effect === "degraded")).toEqual([]);
  });

  it("degrades when par-valued liability exceeds collateral regardless of uUSD market discount", () => {
    const result = adaptYouvesTezosState(makeState({ prices: { xtz: 0.0001, tzbtc: 0.001, usdt: 0.001, uusd: 0.5 } }));
    expect(result.metadata?.totalLiabilitiesUsd).toBeCloseTo(expectedValues().supply, 6);
    expect(result.metadata?.details?.uusdMarketPriceUsd).toBe(0.5);
    expect(result.warnings!.find((entry) => entry.code === "reserve-undercollateralized")).toMatchObject({ severity: "warning", effect: "degraded" });
  });
});

describe("fetchYouvesTezosReserves", () => {
  const runYouves = (network: AdapterNetwork | AdapterNetworkSpec) =>
    runAdapter("youves-tezos", "uusd-youves", { network, nowSec: HEAD_TIME_SEC });

  it("reads head, storages, bigmaps and the SIRS pool through the shared network boundary", async () => {
    const network = installYouvesNetwork();
    const run = await runYouves(network);
    const { result } = run;

    expect(result.metadata).toMatchObject({ freshnessMode: "not-applicable" });
    expect(result.slices).toHaveLength(4);
    expect(network.requests.filter(({ url }) => url.startsWith(TZKT_ORIGIN)).length).toBe(22);
    expect(network.requests.some(({ url }) => url.startsWith("https://coins.llama.fi/prices/current/"))).toBe(true);
    expect((result.warnings ?? []).filter((warning) => warning.effect === "degraded")).toEqual([]);
    expect(evaluateAdapterSnapshotAdmission(run, HEAD_TIME_SEC).eligible).toBe(true);
  });

  it("fails closed when an engine's token contract is not the uUSD token", async () => {
    const payloads = buildPayloadMap();
    const firstEngineUrl = `${TZKT_ORIGIN}/v1/contracts/${ENGINES[0]!.address}/storage?level=${LEVEL}`;
    payloads.set(firstEngineUrl, { token_contract: "KT1other", total_supply: ENGINES[0]!.minted, vault_contexts: ENGINES[0]!.vaults });

    await expect(runYouves(installYouvesNetwork(payloads))).rejects.toThrow("token_contract is KT1other");
    payloads.set(firstEngineUrl, { token_contract: UUSD_TOKEN, token_id: "2", total_supply: ENGINES[0]!.minted, vault_contexts: ENGINES[0]!.vaults });
    await expect(runYouves(installYouvesNetwork(payloads))).rejects.toThrow("mints token 2, not uUSD");
  });

  describe.each(["xtz", "tzbtc", "usdt"] as const)("%s valuation quality", (asset) => {
    it("fails closed when the quote is missing", async () => {
      const prices: Partial<typeof PRICES> = { ...PRICES };
      delete prices[asset];
      await expect(runYouves(installYouvesNetwork(buildPayloadMap(), prices))).rejects.toThrow(`no qualified DefiLlama price for ${asset}`);
    });

    it.each([
      { label: "stale", timestamp: HEAD_TIME_SEC - 86401, confidence: 1 },
      { label: "missing clock", timestamp: undefined, confidence: 1 },
      { label: "low confidence", timestamp: HEAD_TIME_SEC, confidence: 0.79 },
      { label: "missing confidence", timestamp: HEAD_TIME_SEC, confidence: undefined },
      { label: "future clock", timestamp: HEAD_TIME_SEC + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, confidence: 1 },
    ])("retains $label quote degradation and rejects independent admission", async ({ timestamp, confidence }) => {
      const run = await runYouves(installYouvesNetwork(buildPayloadMap(), PRICES, { [asset]: { timestamp, confidence } }));
      expectWarningEffect(run.result, "defillama-quote-quality", "degraded");
      expectWarningEffect(run.result, "xtz-vault-contract-custody", "info");
      expect(run.result.metadata?.totalReserveUsd).toBeCloseTo(expectedValues().total, 2);
      expect(run.result.metadata?.observedBlock).toMatchObject({ timestamp: HEAD_TIME_SEC });
      const admission = evaluateAdapterSnapshotAdmission(run, HEAD_TIME_SEC);
      expect(admission.eligible).toBe(false);
      expect(admission.reasons).toEqual(["degraded-snapshot"]);
    });
  });

  it("keeps uUSD market quote diagnostic without failing or degrading admission", async () => {
    const prices: Partial<typeof PRICES> = { ...PRICES };
    delete prices.uusd;
    const run = await runYouves(installYouvesNetwork(buildPayloadMap(), prices));
    expect(run.result.metadata?.totalLiabilitiesUsd).toBeCloseTo(expectedValues().supply, 6);
    expect(run.result.metadata?.details?.uusdMarketPriceUsd).toBeNull();
    expect(evaluateAdapterSnapshotAdmission(run, HEAD_TIME_SEC).eligible).toBe(true);
  });

  it("fails closed when token supply is below the engine minted sum", async () => {
    const payloads = buildPayloadMap();
    payloads.set(`${TZKT_ORIGIN}/v1/bigmaps/7709/keys?key=0&active=true&level=${LEVEL}`, [{ key: "0", value: "1" }]);

    await expect(runYouves(installYouvesNetwork(payloads))).rejects.toThrow("below the sum of engine total_supply");
  });

  it("fails closed when the SIRS pool token pair does not match the reviewed pair", async () => {
    const payloads = buildPayloadMap();
    payloads.set(`${TZKT_ORIGIN}/v1/contracts/${SIRS_POOL}/storage?level=${LEVEL}`, {
      lqtAddress: "KT1otherA", tokenAddress: "KT1otherB", xtzPool: "1", tokenPool: "1", lqtTotal: "1",
    });

    await expect(runYouves(installYouvesNetwork(payloads))).rejects.toThrow("SIRS pool token addresses do not match");
  });

  it("propagates a TzKT failure", async () => {
    await expect(runAdapterWithFakeTimers(() => runYouves({ json: { [`${TZKT_ORIGIN}/v1/head`]: { status: 503, body: "upstream unavailable" } } }))).rejects.toThrow("503");
  });
});

describe("TzKT complete bigmap census", () => {
  const valid = { key: "vault", value: { balance: "100" } };
  const readKeys = () => fetchTzktBigmapKeys(TZKT_ORIGIN, 42, 100, new AbortController().signal);
  const firstUrl = `${TZKT_ORIGIN}/v1/bigmaps/42/keys?active=true&level=100&limit=10000&offset=0`;
  const nextUrl = firstUrl.replace("offset=0", "offset=10000");

  for (const size of [2, 10_000]) {
    it.each([null, 7, "bad", {}, { key: "missing-value" }, { value: {} }, { key: "array-value", value: [] }])(
      `rejects malformed member %j on a ${size === 2 ? "final" : "nonfinal"} page`, async (malformed) => {
        const page: unknown[] = Array.from({ length: size }, () => valid);
        page[1] = malformed;
        const network = installAdapterNetwork({ json: { [firstUrl]: page } });
        await expect(readKeys()).rejects.toThrow(/bigmap 42 row 1/);
        expect(network.requests).toHaveLength(1);
      },
    );
  }
  it("preserves valid pinned pagination", async () => {
    const network = installAdapterNetwork({ json: { [firstUrl]: Array.from({ length: 10_000 }, () => valid), [nextUrl]: [valid] } });
    const result = await readKeys();
    expect(result).toHaveLength(10_001);
    expect(network.requests.map((request) => request.url)).toEqual([firstUrl, nextUrl]);
  });
  it("reports absolute row indices on later pages", async () => {
    installAdapterNetwork({ json: { [firstUrl]: Array.from({ length: 10_000 }, () => valid), [nextUrl]: [null] } });
    await expect(readKeys()).rejects.toThrow(/bigmap 42 row 10000/);
  });
});

const NOW_SEC = 1_800_000_000;
const PRIMARY_URL = "https://api.openhive.network";
const FALLBACK_URL = "https://api.deathwing.me";
const PRIMARY_HEAD_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function hiveTime(timestamp: number): string {
  return new Date(timestamp * 1_000).toISOString().slice(0, 19);
}

function baseDgp(headBlockId: string = PRIMARY_HEAD_ID, time = hiveTime(NOW_SEC - 30)) {
  return {
    head_block_number: 109_000_000,
    head_block_id: headBlockId,
    time,
    last_irreversible_block_num: 109_000_000,
    current_supply: "574627161.588 HIVE",
    current_hbd_supply: "32267082.665 HBD",
    virtual_supply: "1381304228.213 HIVE",
    hbd_start_percent: 2_000,
    hbd_stop_percent: 2_000,
    hbd_print_rate: 0,
  };
}

function baseFeed() {
  return { current_median_history: { base: "0.040 HBD", quote: "1.000 HIVE" }, market_median_history: { base: "0.040 HBD", quote: "1.000 HIVE" } };
}

function baseAccount() {
  return { name: "hive.fund", hbd_balance: "23191525.049 HBD", savings_hbd_balance: "0.000 HBD" };
}

interface NodeFixture {
  dgpBefore: Record<string, unknown>;
  dgpAfter: Record<string, unknown>;
  feed: Record<string, unknown>;
  account: Record<string, unknown>;
}

function fixture(dgp: Record<string, unknown> = baseDgp()): NodeFixture {
  return { dgpBefore: dgp, dgpAfter: { ...dgp }, feed: baseFeed(), account: baseAccount() };
}

function rpcResult(id: number, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

type HiveHook = (
  request: Request,
  body: unknown,
  node: NodeFixture,
) => unknown | Promise<unknown>;

function hiveNetwork(
  overrides: Partial<Record<"primary" | "fallback", Partial<NodeFixture>>> = {},
  hook?: HiveHook,
): AdapterNetworkSpec {
  const fixtures: Record<"primary" | "fallback", NodeFixture> = {
    primary: { ...fixture(), ...overrides.primary },
    fallback: { ...fixture(baseDgp(PRIMARY_HEAD_ID)), ...overrides.fallback },
  };

  const respond = async (request: Request): Promise<unknown> => {
    const url = request.url.replace(/\/+$/, "");
    const node = url === PRIMARY_URL ? fixtures.primary : fixtures.fallback;
    const body = await request.clone().json();
    const override = await hook?.(request, body, node);
    if (override !== undefined) return override;
    if (Array.isArray(body)) {
      const [feedRequest, accountRequest] = body as Array<{ id: number }>;
      return [rpcResult(feedRequest.id, node.feed), rpcResult(accountRequest.id, [node.account])];
    }
    const rpc = body as { id: number };
    return rpcResult(rpc.id, rpc.id === 1 ? node.dgpBefore : node.dgpAfter);
  };

  return { json: { [PRIMARY_URL]: respond, [FALLBACK_URL]: respond } };
}

async function fetchFixture(
  network: AdapterNetworkSpec | AdapterNetwork = hiveNetwork(),
  config: Partial<LiveReservesConfig> = {},
  ctx?: Partial<AdapterContext>,
) {
  return runAdapter("hive-hbd-protocol", "hbd-hive", { network, config, nowSec: NOW_SEC, ctx });
}


describe("hive-hbd-protocol adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads native circulating supply as total HBD minus liquid treasury, retaining treasury savings", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1_000);
    const account = { ...baseAccount(), savings_hbd_balance: "1000000.000 HBD" };
    let active = 0, peak = 0;
    const network = installAdapterNetwork(hiveNetwork({ primary: { account }, fallback: { account } }, async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
    }));
    const config = ACTIVE_META_BY_ID.get("hbd-hive")!.liveReservesConfig!;
    const supply = await fetchHiveHbdProtocolSupply(config, new AbortController().signal);
    expect(supply).toEqual({ supply: 9_075_557.616, observedAt: NOW_SEC - 30 });
    expect([network.requests.length, peak]).toEqual([6, 2]);
    peak = 0; // A caller's limiter bounds the supply read.
    await fetchHiveHbdProtocolSupply(config, new AbortController().signal, { ioLimiter: createAdapterIoLimiter(1) });
    expect(peak).toBe(1);
  });

  it("accepts a bracketed two-node agreement and emits the reviewed protocol slice", async () => {
    const { result, network } = await fetchFixture();
    expect(result.slices).toEqual([expect.objectContaining({ name: "Hive protocol HIVE conversion mechanism (endogenous HIVE value)", pct: 100, risk: "high" })]);
    expect(result.slices[0]).not.toHaveProperty("coinId");
    expect(result.metadata).toMatchObject({ freshnessMode: "not-applicable", details: { treasuryAccount: "hive.fund", thresholdState: "print-stop", protocolDebtRatioPct: expect.closeTo(28.31, 2) } });
    for (const key of ["sourceTimestamp", "collateralizationRatio", "totalReserveUsd", "supplyUsd", "redemption"]) expect(result.metadata).not.toHaveProperty(key);
    expectAdapterWarning(result, "hbd-print-stop-active", "info");
    expect(network.requests).toHaveLength(6);
  });

  it("retains the peer through transport failures and still requires both nodes", async () => {
    let calls = 0;
    const network = hiveNetwork({}, (req) => (req.url.startsWith(PRIMARY_URL) && ++calls <= 3 ? { status: 429, headers: { "Retry-After": "1" } } : undefined));
    const { result, network: observed } = await runAdapterWithFakeTimers(() => fetchFixture(network));
    expect(result.metadata?.details).toMatchObject({ sourceNodes: [PRIMARY_URL, FALLBACK_URL] });
    expect([observed.requests.length, calls]).toEqual([9, 6]);
    await expect(fetchFixture(hiveNetwork({}, (req) => (req.url.startsWith(PRIMARY_URL) ? { status: 403 } : undefined)))).rejects.toThrow("HTTP 403");
  });

  it("rejects disagreement in a material feed input", async () => {
    await expect(fetchFixture(hiveNetwork({ fallback: { feed: { ...baseFeed(), current_median_history: { base: "0.041 HBD", quote: "1.000 HIVE" } } } }))).rejects.toThrow(/ratioBps: primary=2831, fallback=2781/);
  });

  it("rejects a changing head across the material read bracket", async () => {
    await expect(fetchFixture(hiveNetwork({ primary: { dgpAfter: baseDgp("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") } }))).rejects.toThrow("crossed a changing Hive head");
  });

  it.each([PRIMARY_URL, `${PRIMARY_URL}/`, "https://API.OPENHIVE.NETWORK./other-rpc"])("rejects duplicate node hosts before fetching: %s", async (url) => {
    await expect(fetchFixture(undefined, { inputs: { primary: { kind: "http-json", url: PRIMARY_URL }, fallbacks: [{ kind: "http-json", url }] } })).rejects.toThrow("two distinct Hive node hosts");
  });

  it("retains the coherent peer through the harness network and I/O limiter after head progression", async () => {
    let active = 0, maxActive = 0;
    const completedBrackets: string[] = [];
    const network = installAdapterNetwork(hiveNetwork({}, async (request, body) => {
      maxActive = Math.max(maxActive, ++active);
      await Promise.resolve();
      const url = request.url.replace(/\/+$/, "");
      let payload: unknown;
      if (!Array.isArray(body) && (body as { id: number }).id === 4) {
        if (url === PRIMARY_URL && completedBrackets.length < 2) payload = rpcResult(4, baseDgp("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"));
        completedBrackets.push(url);
      }
      active -= 1;
      return payload;
    }));
    const { result } = await fetchFixture(network, {}, { ioLimiter: createAdapterIoLimiter(2) });
    expect(result.metadata?.details).toMatchObject({ sourceNodes: [PRIMARY_URL, FALLBACK_URL] });
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(active).toBe(0);
  });

  it("accepts adjacent heads with equal derived material quantities", async () => {
    const adjacent = { ...baseDgp("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", hiveTime(NOW_SEC - 27)), head_block_number: 109_000_001, last_irreversible_block_num: 108_999_999 };
    const { result, network } = await fetchFixture(hiveNetwork({ fallback: { dgpBefore: adjacent, dgpAfter: adjacent } }));
    expect(result.metadata?.details).toMatchObject({ protocolDebtRatioBps: 2831 });
    expect(network.requests).toHaveLength(6);
  });

  it("resamples only the lagging node until it converges beyond one retry", async () => {
    let fallbackSamples = 0;
    const network = hiveNetwork({}, async (request, body) => {
      if (request.url.replace(/\/+$/, "") === FALLBACK_URL && !Array.isArray(body)) {
        const rpc = body as { id: number };
        if (rpc.id === 1) fallbackSamples += 1;
        return rpcResult(rpc.id, { ...baseDgp(), head_block_number: 109_000_000 - Math.max(0, 7 - fallbackSamples), last_irreversible_block_num: 108_999_990 });
      }
    });
    const { result } = await fetchFixture(network);
    expect(result.metadata?.details).toMatchObject({ protocolDebtRatioBps: 2831 });
    expect(fallbackSamples).toBe(4);
  });

  it("does not reset the 19-second budget when resampling", async () => {
    vi.useFakeTimers();
    let reads = 0;
    const network = hiveNetwork({}, async (request, body) => {
      if (++reads > 6) {
        request.signal.throwIfAborted();
        return new Promise((_, reject) => { request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }); });
      }
      if (!Array.isArray(body) && (body as { id: number }).id === 4) {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return rpcResult(4, baseDgp("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"));
      }
    });
    const pending = expect(fetchFixture(network)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(19_000);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects malformed feed payloads", async () => {
    await expect(fetchFixture(hiveNetwork({ primary: { feed: { current_median_history: { base: "0.040 HIVE", quote: "1.000 HBD" } } } }))).rejects.toThrow("invalid HBD asset format");
  });

  it("rejects stale DGP head time", async () => {
    const stale = baseDgp(PRIMARY_HEAD_ID, hiveTime(NOW_SEC - 1_801));
    await expect(fetchFixture(hiveNetwork({ primary: { dgpBefore: stale, dgpAfter: stale }, fallback: { dgpBefore: stale, dgpAfter: stale } }))).rejects.toThrow("head time is stale");
  });

  it("rejects treasury arithmetic that would make counted debt negative", async () => {
    const account = { ...baseAccount(), hbd_balance: "40000000.000 HBD" };
    await expect(fetchFixture(hiveNetwork({ primary: { account }, fallback: { account } }))).rejects.toThrow("treasury HBD exceeds current HBD supply");
  });

  it("keeps hard-limit state visible as degraded without clamping the ratio", async () => {
    const feed = { ...baseFeed(), current_median_history: { base: "0.030 HBD", quote: "1.000 HIVE" } };
    const { result } = await fetchFixture(hiveNetwork({ primary: { feed }, fallback: { feed } }));
    expect(result.metadata?.details).toMatchObject({ thresholdState: "hard-limit", protocolDebtRatioPct: expect.any(Number) });
    expectAdapterWarning(result, "hbd-hard-limit-reached", "degraded");
  });
});

describe("adaptZephyrScanner", () => {
  const snapshot = ZEPHYR_CAPTURE.results[0];
  const captured_at = "2026-10-19T12:00:00Z";
  const yieldReserve = { zsd_yield_reserve: 200, zys_circ: 100 };
  const yieldPrice = 2_000_000_000_000;

  const url = zsd.liveReservesConfig.inputs.primary.url;
  const stale = { json: ZEPHYR_CAPTURE, headers: { "x-stale": "1" } };
  const nowSec = snapshot.pricing_record.timestamp;
  const fresh = { results: [{ ...snapshot, on_chain: { ...snapshot.on_chain, zys_circ: 100 } }] };
  it("shares the fresh retry with ZYS after ZSD while adapting each coin independently", async () => {
    const times: number[] = [];
    const network = installAdapterNetwork({ json: { [url]: () => times.push(Date.now()) === 1 ? stale : fresh } });
    const options = { network, nowSec, ctx: { requestCache: new Map() } };
    await runAdapterWithFakeTimers(() => runAdapter("zephyr-scanner", zsd.id, options));
    const { result } = await runAdapter("zephyr-scanner", zys.id, options);
    expect(result.slices[0].coinId).toBe(zsd.id);
    expect(times).toEqual([times[0], times[0] + 2_000]);
  });

  it.each([["1", "x-stale"], [" TRUE ", "x-stale"], ["0", "source clock"]])("rejects a stale retry (%s)", async (flag, error) => {
    const read = vi.fn().mockReturnValueOnce(stale).mockReturnValue({ json: ZEPHYR_CAPTURE, headers: { "x-stale": flag } });
    const requestCache = new Map();
    await expect(runAdapterWithFakeTimers(() => runAdapter("zephyr-scanner", zsd.id, {
      ctx: { requestCache }, network: { json: { [url]: read } }, nowSec: flag === "0" ? nowSec + 7 * 86_400 : nowSec,
    }))).rejects.toThrow(error);
    expect(read).toHaveBeenCalledTimes(2);
    if (flag !== "0") expect(await requestCache.get(`zephyr-scanner:${url}`)).toMatchObject({ body: "", stale: true });
  });

  it.each([0, 1])("isolates cancellation of concurrent reader %i during retry", async (index) => {
    const controllers = [new AbortController(), new AbortController()];
    const read = vi.fn().mockReturnValueOnce(stale).mockReturnValueOnce(stale).mockReturnValue(fresh);
    const options = { network: installAdapterNetwork({ json: { [url]: read } }), nowSec, ctx: { requestCache: new Map() } };
    const outcomes = await runAdapterWithFakeTimers(() => {
      setTimeout(() => controllers[index].abort(new Error("cancelled")), 100);
      return Promise.allSettled([zsd.id, zys.id].map((id, i) =>
        runAdapter("zephyr-scanner", id, { ...options, signal: controllers[i].signal })));
    });
    expect(outcomes[index]).toMatchObject({ status: "rejected", reason: new Error("cancelled") });
    expect(outcomes[1 - index].status).toBe("fulfilled");
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([zsd.id, zys.id])("rejects a future capture or price on %s retry", async (id) => {
    const future = nowSec + 86_400;
    for (const [capture, timestamp] of [[nowSec, future], [future, nowSec]]) {
      const row = { ...fresh.results[0], captured_at: new Date(capture * 1000).toISOString(), pricing_record: { ...snapshot.pricing_record, timestamp } };
      const payload = { results: [row] };
      expect(adaptZephyrScanner(payload, id).metadata).toMatchObject({ sourceTimestamp: nowSec, newestSourceTimestamp: future });
      const read = vi.fn().mockReturnValueOnce(stale).mockReturnValue(payload);
      await expect(runAdapterWithFakeTimers(() => runAdapter("zephyr-scanner", id, { network: { json: { [url]: read } }, nowSec })))
        .rejects.toThrow("retry failed source clock validation");
    }
  });

  it("aborts the stale wait without another fetch", async () => {
    const controller = new AbortController();
    const read = vi.fn(() => { setTimeout(() => controller.abort(new Error("cancelled")), 100); return stale; });
    await runAdapterWithFakeTimers(async () => {
      const start = Date.now();
      await expect(runAdapter("zephyr-scanner", zsd.id, { network: { json: { [url]: read } }, signal: controller.signal }))
        .rejects.toThrow("cancelled");
      expect(Date.now() - start).toBe(100);
    });
    expect(read).toHaveBeenCalledOnce();
  });

  it("bounds reserve freshness by the used price, not a newer capture", () => {
    const result = adaptZephyrScanner({ results: [{...snapshot, captured_at }] });
    expect(result.metadata?.sourceTimestamp).toBe(1710000000);
    expect(result.metadata?.details).toMatchObject({ capturedAt: captured_at });
  });

  it("does not borrow an unused alternative price clock", () => {
    const result = adaptZephyrScanner({ results: [{
      captured_at,
      on_chain: { zeph_reserve: 100, zsd_circ: 50 },
      pricing_record: { spot: 1_000_000_000_000 },
      raw: { pr: { spot: 2_000_000_000_000, timestamp: 1_792_411_200 } },
    }] });
    expect(result.metadata).toMatchObject({ totalReserveUsd: 100, collateralizationRatio: 2, freshnessMode: "unverified", details: { freshnessReason: expect.any(String) } });
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
  });

  it("ignores stale clocks on unused alternatives", () => {
    const timestamp = 1_792_411_200;
    const result = adaptZephyrScanner({ results: [{
      captured_at: new Date(timestamp * 1000).toISOString(),
      on_chain: { zeph_reserve: 100, zsd_circ: 50 },
      pricing_record: { spot: 1_000_000_000_000, timestamp },
      raw: { pr: { spot: 2_000_000_000_000, timestamp: 1710000000 } },
    }] });
    expect(result.metadata?.sourceTimestamp).toBe(timestamp);
  });

  it.each([undefined, 1710000000])("requires the used ZYS coverage price clock (%s)", (timestamp) => {
    const result = adaptZephyrScanner({ results: [{
      captured_at,
      on_chain: { ...yieldReserve, reserve_ratio: 2 },
      pricing_record: { yield_price: yieldPrice, timestamp: 1_792_411_200 },
      raw: { pr: { timestamp } },
    }] }, "zys-zephyr-protocol");
    expect(result.metadata?.freshnessMode).toBe(timestamp == null ? "unverified" : "verified");
    expect(result.metadata?.sourceTimestamp).toBe(timestamp);
    expect(result.metadata?.details).toMatchObject({ capturedAt: captured_at });
  });

  it("requires a capture clock for amounts even when the price is dated", () => {
    const result = adaptZephyrScanner({ results: [{ ...snapshot, captured_at: undefined }] });
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
  });

  it("does not date raw USD assets with a different selected spot clock", () => {
    const result = adaptZephyrScanner({ results: [{...snapshot, raw: { ...snapshot.raw, pr: { timestamp: 1700000000 } } }] });
    expect(result.metadata?.sourceTimestamp).toBe(1700000000);
  });

  it("requires the selected ZYS share-price clock independently of coverage", () => {
    const result = adaptZephyrScanner({ results: [{
      captured_at,
      on_chain: yieldReserve,
      pricing_record: { yield_price: yieldPrice },
      raw: { pr: { reserve_ratio: 2_000_000_000_000, timestamp: 1_792_411_200 } },
    }] }, "zys-zephyr-protocol");
    expect(result.metadata?.freshnessMode).toBe("unverified");
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
  });

  it.each([zsd, zys])("rejects retained capture-dated v1/v2 packets for $id", (coin) => {
    const config = coin.liveReservesConfig as LiveReservesConfig;
    expect(config.version).toBe(3);
    expect(getLiveReserveAdapterDefinition("zephyr-scanner")?.configValidation.allowedVersions).toEqual([3]);
    const snapshot = {
      stablecoinId: coin.id, source: config.adapter, fetchedAt: 1_778_000_000,
      slices: [{ name: "Zephyr reserve", pct: 100, risk: "high" as const }],
      metadata: { freshnessMode: "verified" as const, sourceTimestamp: 1_778_000_000 },
      warnings: [], warningCount: 0,
      adapterSourceModel: "single-bucket" as const, adapterEvidenceClass: "weak-live-probe" as const,
      configFingerprint: computeLiveReserveConfigFingerprint(config),
    };
    const sync = { lastSuccessAt: snapshot.fetchedAt, lastSuccessAttemptId: null };
    for (const version of [1, 2]) {
      expect(evaluateLiveReserveAdmission({
        ...snapshot, configFingerprint: computeLiveReserveConfigFingerprint({ ...config, version }),
      }, sync, { liveReservesConfig: config }, snapshot.fetchedAt).reasons).toContain("config-mismatch");
    }
    expect(evaluateLiveReserveAdmission(snapshot, sync, { liveReservesConfig: config }, snapshot.fetchedAt).reasons).not.toContain("config-mismatch");
  });

  it("degrades undercollateralized snapshots", () => {
    const result = adaptZephyrScanner({ results: [{
      captured_at: "2024-03-09T16:00:00.000Z",
      on_chain: { zeph_reserve: 100, zsd_circ: 200, reserve_ratio: 0.5 },
      pricing_record: { spot: 1_000_000_000_000 },
    }] });
    expect(result.metadata?.collateralizationRatio).toBe(0.5);
    expect(result.warnings?.[0]).toMatchObject({ code: "reserve-undercollateralized", effect: "degraded" });
  });

  it("maps the ZYS yield reserve to the exact tracked ZSD dependency", () => {
    const reserve = "355777179070495244";
    const shares = "183232761929264165";
    const result = adaptZephyrScanner({ results: [{
      captured_at: "2026-07-19T23:46:28.729Z",
      reserve_height: 822991,
      on_chain: { zsd_yield_reserve_atoms: reserve, zys_circ_atoms: shares, reserve_ratio: 4.38861 },
      pricing_record: { timestamp: 1784504312, yield_price: 1941667180000 },
      raw: { num_zyield: shares, zyield_reserve: reserve },
    }] }, "zys-zephyr-protocol");

    expect(result.slices).toEqual([
      expect.objectContaining({ name: "ZSD yield reserve backing ZYS shares", pct: 100, coinId: "zsd-zephyr-protocol", depType: "wrapper", assetClass: "stablecoin" }),
    ]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "verified",
      sourceTimestamp: 1784504312,
      reserveAmountZsd: 355_777.17907049524,
      liabilityAmountZsd: 355_777.04013880575,
      zysCirculating: 183_232.76192926418,
      sharePriceZsd: 1.94166718,
      collateralizationRatio: 4.38861,
      details: {
        reserveAssetId: "zsd-zephyr-protocol",
        zysCirculating: 183_232.76192926418,
        sharePriceZsd: 1.94166718,
        adapterStatus: { asset: "zys-zephyr-protocol", sliceSumPct: 100, unresolvedBucketCount: 0, classificationResult: "complete" },
      },
    });
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expect(result.metadata).not.toHaveProperty("supplyUsd");

    expectValidAdapterOutput("zephyr-scanner", result, {
      subjectId: "zys-zephyr-protocol",
      knownStablecoinIds: new Set(["zsd-zephyr-protocol", "zys-zephyr-protocol"]),
      now: 1784505000,
    });
  });

  it("rejects a ZYS snapshot whose published share rate does not reconcile", () => {
    expect(() => adaptZephyrScanner({ results: [{
      captured_at: "2026-07-19T23:46:28.729Z",
      on_chain: yieldReserve,
      pricing_record: { yield_price: 1_000_000_000_000 },
    }] }, "zys-zephyr-protocol")).toThrow(/share-rate divergence/);
  });
});

const ADAPTER = "xpr-account-balances";
const COIN = "xmd-metal-dollar";
const PRIMARY = "https://proton.greymass.com";
const FALLBACK = "https://proton.eosusa.io";
const CHAIN_ID = "384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0";
const HEAD_ID = "17fe903fa43705791a284d80ef039e7e4a740a27971ee66d4b0fdaf2bf8b7503";

interface InstallOptions {
  supply?: string;
  mpd?: string;
  balances?: string[];
  headBlockNum?: number;
  headBlockId?: string;
  omitHeadBlockId?: boolean;
  status?: number;
}

function xprNetwork(
  baseUrl: string,
  {
    supply = "3070109.941917 XMD",
    mpd = "100000.000000 MPD",
    balances = ["0.000005 XPAX", "2966476.041224 XUSDC", "0.000000 XBUSD", "0.000000 XTUSD", "0.000000 XUSDT", "3635.920021 XPYUSD"],
    headBlockNum = 402_559_039,
    headBlockId = HEAD_ID,
    omitHeadBlockId = false,
    status,
  }: InstallOptions = {},
): AdapterNetworkSpec {
  if (status !== undefined) {
    const failure = { status, body: "upstream unavailable" };
    return { json: { [`${baseUrl}/v1/chain/get_info`]: failure, [`${baseUrl}/v1/chain/get_currency_stats`]: failure, [`${baseUrl}/v1/chain/get_currency_balance`]: failure } };
  }
  return {
    json: {
      [`${baseUrl}/v1/chain/get_info`]: {
        chain_id: CHAIN_ID,
        head_block_num: headBlockNum,
        ...(omitHeadBlockId ? {} : { head_block_id: headBlockId }),
        head_block_time: "2026-09-09T15:59:18.500",
      },
      [`${baseUrl}/v1/chain/get_currency_stats`]: { XMD: { supply, max_supply: "0.000000 XMD", issuer: "xmd.treasury" } },
      [`${baseUrl}/v1/chain/get_currency_balance`]: async (request: Request) =>
        (await request.clone().json() as { code: string }).code === "mpd.token" ? [mpd] : balances,
    },
  };
}

const TWO_NODE_INPUTS = { primary: { kind: "http-json" as const, url: PRIMARY }, fallbacks: [{ kind: "http-json" as const, url: FALLBACK }] };

describe("fetchXprAccountBalancesReserves", () => {
  it("measures XUSDC, MPD and XPYUSD against supply with keyed metadata", async () => {
    const { result } = await runAdapter(ADAPTER, COIN, { network: xprNetwork(PRIMARY) });

    expect(result.slices).toMatchObject([
      { name: xmdReserves.reserves[0]!.name, sourceKey: `xpr:${CHAIN_ID}:xtokens:xusdc`, risk: "low", pct: expect.closeTo(96.62, 0.01) },
      { name: xmdReserves.reserves[1]!.name, sourceKey: `xpr:${CHAIN_ID}:mpd.token:mpd`, risk: "high", pct: expect.closeTo(3.26, 0.01) },
      { name: xmdReserves.reserves[2]!.name, sourceKey: `xpr:${CHAIN_ID}:xtokens:xpyusd`, risk: "low", pct: expect.closeTo(0.12, 0.01) },
    ]);
    const live = result.slices[2]!;
    const meta = xmdReserves as V9ExtensionRegistryMeta;
    const clock = Date.UTC(2026, 10, 6) / 1000;
    const classify = (row = live) => buildReviewedReserveClassifications([row], meta, clock)[0]!;
    expect(classify()).toMatchObject({ issuerOrObligorKey: xmdReserves.reserves[2]!.issuerOrObligor, trackedAssetId: null, liquidityHorizon: "unknown" });
    expect(classify({ ...live, sourceKey: "xpr:other:xtokens:xpyusd" }).issuerOrObligorKey).toBeNull();
    expect(result.slices.every(row => !row.coinId)).toBe(true);
    expect(xmdReserves.reserves.map(row => row.pct)).toEqual([96.220617, 3.779383, 0]);

    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable", supplyTokens: expect.closeTo(3_070_109.941917, 4),
      totalReserveUsd: expect.closeTo(2_970_111.961245, 4),
      collateralizationRatio: expect.closeTo(0.9674, 4), unknownExposurePct: expect.closeTo(3.26, 2),
      details: { headBlockNum: 402_559_039, headBlockId: HEAD_ID, headBlockTime: "2026-09-09T15:59:18.500", treasuryAccount: "xmd.treasury" },
    });
    expectWarnings(result, ["bridge-wrapper-unverified", "xpr-unmeasured-treasury"]);
  });

  it("names unpriced MPD only up to its own quantity", async () => {
    const { result } = await runAdapter(ADAPTER, COIN, { network: xprNetwork(PRIMARY, { mpd: "40000.000000 MPD" }) });

    expect(result.slices).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: `xpr:${CHAIN_ID}:mpd.token:mpd`, assetClass: "other", pct: expect.closeTo(1.3, 2) }),
      expect.objectContaining({ name: "Unmeasured xmd.treasury holdings", risk: "high", pct: expect.closeTo(1.95, 2) }),
    ]));
    expect(result.metadata).toMatchObject({ collateralizationRatio: expect.closeTo(0.9674, 4), unknownExposurePct: expect.closeTo(3.26, 2) });
  });

  it("rejects missing head block identity", async () => {
    const { config } = resolveAdapterCoin(ADAPTER, COIN);
    const nodes = [config.inputs.primary, ...(config.inputs.fallbacks ?? [])].filter((input) => input.kind === "http-json").map((input) => input.url);
    await expect(runAdapter(ADAPTER, COIN, {
      network: { json: Object.fromEntries(nodes.flatMap((url) => Object.entries(xprNetwork(url, { omitHeadBlockId: true }).json ?? {}))) },
      validate: false,
    })).rejects.toThrow("head_block_id");
  });

  it("fails over and rethrows the last error when all nodes fail", async () => {
    // Finish the lazy import before advancing retry timers, even when shuffled first.
    await import("../xpr-account-balances");
    const failOver = (fallback: InstallOptions) => runAdapterWithFakeTimers(() => runAdapter(ADAPTER, COIN, {
      network: { json: {...xprNetwork(PRIMARY, { status: 503 }).json!,...xprNetwork(FALLBACK, fallback).json! } },
      config: { inputs: TWO_NODE_INPUTS },
    }));
    const { result } = await failOver({ headBlockNum: 402_559_846, headBlockId: "17fe921dc85be25c", balances: ["2966476.041224 XUSDC", "3635.920021 XPYUSD"] });
    expect(result.metadata?.details).toMatchObject({ headBlockNum: 402_559_846 });
    expect(result.slices).toHaveLength(3);

    await expect(failOver({ status: 503 })).rejects.toThrow("503");
  });

  it("cancels without probing fallbacks", async () => {
    const controller = new AbortController();
    controller.abort(new Error("xpr adapter cancelled"));
    const network = installAdapterNetwork({ json: {...xprNetwork(PRIMARY).json!,...xprNetwork(FALLBACK).json! } });

    await expect(runAdapter(ADAPTER, COIN, { network, signal: controller.signal, config: { inputs: TWO_NODE_INPUTS } })).rejects.toThrow("xpr adapter cancelled");
    expect(network.requests.every((request) => !request.url.startsWith(FALLBACK))).toBe(true);
  });
});
