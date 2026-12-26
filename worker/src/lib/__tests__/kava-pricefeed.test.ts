import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64ToBytes, bytesToBase64 } from "@shared/lib/base64";
import type { PeggedAsset } from "../pegged-asset";
import fixture from "./fixtures/kava-pricefeed-usdx.json";
import { fetchKavaUsdxPrice, kavaUsdxPricefeedProvider } from "../authoritative-price-sources/kava-pricefeed";
import { fetchAuthoritativeLivePriceOverrides } from "../authoritative-price-sources";
import { validatePrimaryPriceCandidate } from "../price-publish-policy";
import { buildPriceValidationContext } from "../price-validation";
import {
  fetchSusdSolayerNavPrice,
  parseSusdSolayerSunsetPayout,
  susdSolayerNavProvider,
} from "../authoritative-price-sources/susd-solayer";
import type { LivePriceContext } from "../authoritative-price-sources/helpers";

vi.mock("../fetch-retry", () => ({
  DEFAULT_FETCH_RETRY_MAX_RESPONSE_BYTES: 16 * 1024 * 1024,
  fetchJsonWithRetry: (...args: unknown[]) => fetchJsonWithRetryMock(...args),
}));

const fetchJsonWithRetryMock = vi.fn();

const NOW = new Date("2026-07-16T06:22:00.000Z");

const PRUNING_URLS = [
  "https://rpc.kava.io/header",
  "https://api.kava.io/kava/pricefeed/v1beta1/markets",
  "https://api.kava.io/kava/pricefeed/v1beta1/prices/usdx:usd",
  "https://api.kava.io/kava/pricefeed/v1beta1/rawprices/usdx:usd",
] as const;

const ARCHIVE_URLS = [
  "https://rpc.data.kava.io/header",
  "https://api.data.kava.io/kava/pricefeed/v1beta1/markets",
  "https://api.data.kava.io/kava/pricefeed/v1beta1/prices/usdx:usd",
  "https://api.data.kava.io/kava/pricefeed/v1beta1/rawprices/usdx:usd",
] as const;

interface FixtureOverrides {
  block?: unknown;
  markets?: unknown;
  aggregate?: unknown;
  raw?: unknown;
}

function ok(body: unknown, heightHeader?: string): { response: Response; body: unknown } {
  const headers = heightHeader ? { "x-cosmos-block-height": heightHeader } : undefined;
  return { response: new Response(null, { status: 200, headers }), body };
}

function fail(status: number): { response: Response; body: null } {
  return { response: new Response(null, { status }), body: null };
}

function blockHeightFrom(block: unknown): string {
  const rec = block as { result?: { header?: { height?: string } } } | undefined;
  return rec?.result?.header?.height ?? fixture.block.block.header.height;
}

function responseForFamily(url: string, overrides: FixtureOverrides, requestInit?: RequestInit): { response: Response; body: unknown } {
  if (url.endsWith("/header")) return ok(overrides.block ?? { result: structuredClone(fixture.block.block) });
  const reqHeaders = new Headers(requestInit?.headers);
  const pinnedHeight = reqHeaders.get("x-cosmos-block-height") ?? blockHeightFrom(overrides.block);
  if (url.endsWith("/markets")) return ok(overrides.markets ?? structuredClone(fixture.markets), pinnedHeight);
  if (url.endsWith("/prices/usdx:usd")) return ok(overrides.aggregate ?? structuredClone(fixture.aggregate), pinnedHeight);
  if (url.endsWith("/rawprices/usdx:usd")) return ok(overrides.raw ?? structuredClone(fixture.raw), pinnedHeight);
  throw new Error(`unexpected Kava URL: ${url}`);
}

function isPruningUrl(url: string): boolean {
  return url.startsWith("https://rpc.kava.io/") || url.startsWith("https://api.kava.io/");
}

function isArchiveUrl(url: string): boolean {
  return url.startsWith("https://rpc.data.kava.io/") || url.startsWith("https://api.data.kava.io/");
}

function installFixtureResponses(
  overrides: FixtureOverrides = {},
  perFamily?: {
    pruning?: FixtureOverrides;
    archive?: FixtureOverrides;
  },
): void {
  fetchJsonWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (isPruningUrl(url)) return responseForFamily(url, perFamily?.pruning ?? overrides, init);
    if (isArchiveUrl(url)) return responseForFamily(url, perFamily?.archive ?? overrides, init);
    throw new Error(`unexpected Kava URL: ${url}`);
  });
}

async function expectHeaderFailover() {
  await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
  expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
    "https://rpc.kava.io/header",
    "https://rpc.data.kava.io/header",
  ]);
}

describe("Kava USDX pricefeed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    fetchJsonWithRetryMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("accepts the exact USDX market from the pruning host family first", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses();

    await expect(fetchKavaUsdxPrice()).resolves.toEqual({
      price: 0.66,
      observedAt: Math.floor(Date.parse(fixture.block.block.header.time) / 1_000),
      blockHeight: 21658182,
      activeOracleCount: 1,
      newestExpiry: Math.floor(Date.parse(fixture.raw.raw_prices[0]!.expiry) / 1_000),
      dispersionBps: 0,
    });

    expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([...PRUNING_URLS]);
    for (const [, , retries, options] of fetchJsonWithRetryMock.mock.calls) {
      expect(retries).toBe(0);
      expect(options).toMatchObject({ timeoutMs: 2_200, maxResponseBytes: 256 * 1024 });
    }
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(infoSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "kava_pricefeed_served",
      metadata: { hostFamily: "pruning", blockHeight: 21658182 },
    });
  });

  it("returns a high-confidence upstream authoritative override for USDX", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses();

    const override = await kavaUsdxPricefeedProvider.fetchLivePrice?.(
      { id: "usdx-kava", name: "Kava USDX", symbol: "USDX" } as PeggedAsset,
      { assetsById: new Map() },
    );

    expect(kavaUsdxPricefeedProvider).toMatchObject({
      source: "kava-pricefeed",
      liveCircuitSource: "kava-pricefeed",
      recordNullLiveResultAsCircuitFailure: true,
    });
    expect(override).toMatchObject({
      price: 0.66,
      source: "kava-pricefeed",
      confidence: "high",
      observedAt: Math.floor(Date.parse(fixture.block.block.header.time) / 1_000),
      observedAtMode: "upstream",
      metadata: {
        kavaPricefeed: {
          marketId: "usdx:usd",
          blockHeight: 21658182,
          activeOracleCount: 1,
          dispersionBps: 0,
        },
      },
    });
    expect(kavaUsdxPricefeedProvider.matches("usdx-kava")).toBe(true);
    expect(kavaUsdxPricefeedProvider.matches("usdx-hex-trust")).toBe(false);
  });

  it("is wired into the authoritative provider registry for USDX", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses();

    const overrides = await fetchAuthoritativeLivePriceOverrides([
      {
        id: "usdx-kava",
        name: "Kava USDX",
        symbol: "USDX",
        price: null,
      },
    ]);

    expect(overrides.get("usdx-kava")).toMatchObject({
      price: 0.66,
      source: "kava-pricefeed",
      confidence: "high",
    });
  });

  it("admits the current USDX downside through normal fixed-peg publication policy", () => {
    expect(
      validatePrimaryPriceCandidate({
        price: 0.66,
        source: "kava-pricefeed",
        confidence: "high",
        agreeSources: ["kava-pricefeed"],
        validationContext: buildPriceValidationContext({
          stablecoinId: "usdx-kava",
          pegType: "peggedUSD",
        }),
      }),
    ).toMatchObject({ accepted: true });
  });

  it.each<[string, () => FixtureOverrides]>([
    ["wrong aggregate market identity", () => ({
      aggregate: { price: { market_id: "usdt:usd", price: "0.660000000000000000" } },
    })],
    ["wrong raw market identity", () => ({
      raw: { raw_prices: [{ ...fixture.raw.raw_prices[0], market_id: "usdt:usd" }] },
    })],
    ["year-only expiry", () => ({ raw: { raw_prices: [{ ...fixture.raw.raw_prices[0], expiry: "2027" }] } })],
    ["unauthorized oracle", () => ({
      raw: { raw_prices: [{ ...fixture.raw.raw_prices[0], oracle_address: "kava1unauthorized" }] },
    })],
    ["inactive market", () => ({
      markets: { markets: [{ ...fixture.markets.markets[0], active: false }] },
    })],
    ["expiry before the replay-safe cache window", () => ({
      raw: { raw_prices: [{ ...fixture.raw.raw_prices[0], expiry: "2026-07-16T06:30:00Z" }] },
    })],
    ["excessive active-oracle dispersion", () => ({
      raw: { raw_prices: [
        { ...fixture.raw.raw_prices[0] },
        { ...fixture.raw.raw_prices[0], oracle_address: fixture.markets.markets[0]!.oracles[1]!, price: "1.100000000000000000" },
      ] },
    })],
    ["aggregate disagreement", () => ({
      aggregate: { price: { market_id: "usdx:usd", price: "0.800000000000000000" } },
    })],
    ["markets schema drift", () => ({ markets: { markets: "unavailable" } })],
    ["non-positive aggregate price", () => ({
      aggregate: { price: { market_id: "usdx:usd", price: "0.000000000000000000" } },
    })],
  ])("fails closed for %s", async (_scenario, makeOverrides) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installFixtureResponses(makeOverrides());
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
  });

  it("fails closed when the Kava block is stale, from another chain, or malformed on every family", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const block of [
      { result: { header: { ...fixture.block.block.header, time: "2026-07-16T06:10:00Z" } } },
      { result: { header: { ...fixture.block.block.header, chain_id: "not-kava" } } },
      { result: { header: { ...fixture.block.block.header, time: "2026-07-16T07:22:00Z" } } },
      { result: { header: { ...fixture.block.block.header, height: "1e6" } } },
      { result: { header: { ...fixture.block.block.header, height: "height-unknown" } } },
      { result: { header: { chain_id: "kava_2222-10" } } },
    ]) {
      fetchJsonWithRetryMock.mockReset();
      installFixtureResponses({ block });
      await expectHeaderFailover();
    }
  });

  it("fails closed on endpoint schema drift and HTTP failure across every family", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installFixtureResponses({ aggregate: { price: { market_id: "usdx:usd", price: 0.66 } } });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();

    fetchJsonWithRetryMock.mockReset();
    fetchJsonWithRetryMock.mockResolvedValue(fail(503));
    await expectHeaderFailover();
  });

  it.each(PRUNING_URLS.map((url, index) => [url, index] as const))(
    "fails over cleanly to the archive host family from /header when pruning %s returns HTTP 502 without mixing families",
    async (failedUrl, failIndex) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const archiveBlock = {
        result: { header: { ...fixture.block.block.header, height: "21658999" } },
      };
      const archiveAggregate = { price: { market_id: "usdx:usd", price: "0.670000000000000000" } };
      const archiveRaw = {
        raw_prices: [{ ...fixture.raw.raw_prices[0], price: "0.670000000000000000" }],
      };
      installFixtureResponses({}, {
        pruning: {},
        archive: { block: archiveBlock, aggregate: archiveAggregate, raw: archiveRaw },
      });
      const baseImpl = fetchJsonWithRetryMock.getMockImplementation()!;
      fetchJsonWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) =>
        url === failedUrl ? fail(502) : baseImpl(url, init),
      );

      await expect(fetchKavaUsdxPrice()).resolves.toMatchObject({
        price: 0.67,
        blockHeight: 21658999,
      });

      expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
        ...PRUNING_URLS.slice(0, failIndex + 1),
        ...ARCHIVE_URLS,
      ]);
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(infoSpy.mock.calls[0]?.[0]))).toMatchObject({
        event: "kava_pricefeed_served",
        metadata: { hostFamily: "archive", blockHeight: 21658999 },
      });
    },
  );

  it("fails over to archive when pruning serves a stale block header and never mixes hosts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    installFixtureResponses({}, {
      pruning: {
        block: { result: { header: { ...fixture.block.block.header, time: "2026-07-16T06:10:00Z" } } },
      },
      archive: {},
    });

    await expect(fetchKavaUsdxPrice()).resolves.toMatchObject({
      price: 0.66,
      blockHeight: 21658182,
    });
    expect(fetchJsonWithRetryMock.mock.calls.map(([url]) => url)).toEqual([
      "https://rpc.kava.io/header",
      ...ARCHIVE_URLS,
    ]);
    expect(JSON.parse(String(infoSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "kava_pricefeed_served",
      metadata: { hostFamily: "archive" },
    });
  });

  it("pins x-cosmos-block-height and rejects mismatched LCD response height", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installFixtureResponses();
    const baseImpl = fetchJsonWithRetryMock.getMockImplementation()!;
    fetchJsonWithRetryMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/prices/usdx:usd")) {
        expect(new Headers(init?.headers).get("x-cosmos-block-height")).toBe("21658182");
        return ok(structuredClone(fixture.aggregate), "21658183");
      }
      return baseImpl(url, init);
    });
    await expect(fetchKavaUsdxPrice()).resolves.toBeNull();
  });

  it("fails closed returning null when both pruning and archive families return HTTP 502", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fetchJsonWithRetryMock.mockResolvedValue(fail(502));

    await expectHeaderFailover();
  });
});

describe("Solayer sUSD sunset payout", () => {
  // SunsetInfo account at Solana slot 485368360, identical on two RPC operators.
  const BLOCK_TIME_SEC = 1798108829;
  const PAYOUT = 707_958.346338 / 616_890.721093;
  const account = () => ({
    context: { slot: 485368360 },
    value: { owner: "s1aysqpEyZyijPybUV89oBGeooXrR22wMNLjnG2SWJA", data: ["rvF9LcESgRn8AUVjjaGPAAAAs9mh2ZoAAABiEpvVpAAAAJm18xwRAAAA", "base64"] },
  });
  const withBytes = (edit: (bytes: Uint8Array) => Uint8Array) => {
    const base = account();
    return { ...base, value: { ...base.value, data: [bytesToBase64(edit(base64ToBytes(base.value.data[0]))), "base64"] } };
  };

  function installResponses(overrides: { account?: unknown; blockTime?: number } = {}): void {
    fetchJsonWithRetryMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body));
      const result = method === "getAccountInfo" ? overrides.account ?? account() : overrides.blockTime ?? BLOCK_TIME_SEC;
      return { response: new Response(null, { status: 200 }), body: { result } };
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BLOCK_TIME_SEC * 1000);
    fetchJsonWithRetryMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["another owner", { ...account(), value: { ...account().value, owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" } }],
    ["a missing account", { ...account(), value: null }],
    ["a shorter account", withBytes((bytes) => bytes.slice(0, 41))],
    ["a zero raw supply", withBytes((bytes) => bytes.fill(0, 10, 18))],
    ["another account type", withBytes((bytes) => bytes.fill(0, 0, 8))],
    ["an inactive sunset", withBytes((bytes) => bytes.fill(0, 9, 10))],
    ["unreadable data", { ...account(), value: { ...account().value, data: ["%", "base64"] } }],
  ])("fails closed for %s", (_kind, payload) => {
    expect(parseSusdSolayerSunsetPayout(payload)).toBeNull();
  });

  it("publishes the fixed payout at the observed block time", async () => {
    installResponses();
    await expect(fetchSusdSolayerNavPrice({ assetsById: new Map() })).resolves.toEqual({
      price: PAYOUT, source: "protocol-redeem", confidence: "high", observedAt: BLOCK_TIME_SEC, observedAtMode: "upstream",
    });
    expect(PAYOUT).toBeCloseTo(1.147624, 6);
    expect(fetchJsonWithRetryMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toMatchObject([
      { method: "getAccountInfo", params: ["EtKFLi9f8HnUpDbc9y8KeaA1dbYeYgUq34ruAJ9P2cZh", { encoding: "base64" }] },
      { method: "getBlockTime", params: [485368360] },
    ]);
  });

  it.each([
    ["sunset-state", { account: { ...account(), value: null } }],
    ["stale-block", { blockTime: BLOCK_TIME_SEC - 301 }],
    ["future-block", { blockTime: BLOCK_TIME_SEC + 3_600 }],
    ["rate-band", { account: withBytes((bytes) => bytes.fill(0, 26, 34)) }],
  ])("withholds the price with susd-nav:%s", async (reason, overrides) => {
    installResponses(overrides);
    const context: LivePriceContext = { assetsById: new Map() };
    await expect(fetchSusdSolayerNavPrice(context)).resolves.toBeNull();
    expect(context.lastRejectionReason).toBe(`susd-nav:${reason}`);
  });

  it("withholds the price when no RPC endpoint answers", async () => {
    const context: LivePriceContext = { assetsById: new Map() };
    await expect(fetchSusdSolayerNavPrice(context)).resolves.toBeNull();
    expect(context.lastRejectionReason).toBe("susd-nav:sunset-state");
  });

  it("is wired into the provider registry and passes the fixed-peg publication policy", async () => {
    installResponses();
    const overrides = await fetchAuthoritativeLivePriceOverrides([
      { id: "susd-solayer", name: "Solayer USD", symbol: "sUSD", price: null } as PeggedAsset,
    ]);
    expect(overrides.get("susd-solayer")).toMatchObject({ price: PAYOUT, source: "protocol-redeem", confidence: "high" });
    expect(susdSolayerNavProvider.matches("susd-synthetix")).toBe(false);
    expect(validatePrimaryPriceCandidate({
      price: PAYOUT, source: "protocol-redeem", confidence: "high", agreeSources: ["protocol-redeem"],
      validationContext: buildPriceValidationContext({ stablecoinId: "susd-solayer", pegType: "peggedUSD" }),
    })).toMatchObject({ accepted: true });
  });
});
